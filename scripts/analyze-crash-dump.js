#!/usr/bin/env node
/**
 * 解析 Electron/Crashpad 生成的 Windows minidump，定位原生崩溃点。
 *
 * 背景：`electron-forge start` 只会打印 "exited with code 3221225477"
 * （0xC0000005 = ACCESS_VIOLATION），JS 层拿不到任何栈。真正的现场在
 * %APPDATA%/<app>/dumps/reports/*.dmp 里，本脚本直接把关键信息读出来。
 *
 * 用法：
 *   node scripts/analyze-crash-dump.js                # 分析最新的 dmp
 *   node scripts/analyze-crash-dump.js <path.dmp>     # 分析指定 dmp
 *   node scripts/analyze-crash-dump.js --all          # 列出全部 dmp 的摘要
 *
 * 输出：异常码、出错地址、命中的模块（含偏移）、崩溃线程、相关原生模块清单。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

// ---- MINIDUMP 常量 ---------------------------------------------------------
const MINIDUMP_SIGNATURE = 0x504d444d; // 'MDMP'
const STREAM_THREAD_LIST = 3;
const STREAM_MODULE_LIST = 4;
const STREAM_MEMORY_LIST = 5;
const STREAM_EXCEPTION = 6;
const STREAM_SYSTEM_INFO = 7;
const STREAM_MISC_INFO = 15;
const STREAM_THREAD_NAMES = 24;

const EXCEPTION_CODES = {
  0xc0000005: 'ACCESS_VIOLATION（非法内存访问 / 野指针 / 栈溢出）',
  0xc000001d: 'ILLEGAL_INSTRUCTION（CPU 不支持该指令）',
  0xc0000094: 'INTEGER_DIVIDE_BY_ZERO',
  0xc00000fd: 'STACK_OVERFLOW',
  0xc0000374: 'HEAP_CORRUPTION',
  0xc0000409: 'STACK_BUFFER_OVERRUN / __fastfail',
  0xc0000602: 'FAIL_FAST_EXCEPTION（abort / 断言）',
  0x80000003: 'BREAKPOINT',
  0xc0000135: 'DLL_NOT_FOUND（缺依赖库）',
  0xc0000139: 'ENTRYPOINT_NOT_FOUND（DLL 版本不匹配）',
};

// ---- 解析 -----------------------------------------------------------------
function parseDump(file) {
  const buf = fs.readFileSync(file);

  const signature = buf.readUInt32LE(0);
  if (signature !== MINIDUMP_SIGNATURE) {
    throw new Error(`不是有效的 minidump（signature=0x${signature.toString(16)}）: ${file}`);
  }

  const numberOfStreams = buf.readUInt32LE(8);
  const directoryRva = buf.readUInt32LE(12);

  const streams = new Map();
  for (let i = 0; i < numberOfStreams; i++) {
    const off = directoryRva + i * 12;
    const type = buf.readUInt32LE(off);
    const size = buf.readUInt32LE(off + 4);
    const rva = buf.readUInt32LE(off + 8);
    if (!streams.has(type)) streams.set(type, []);
    streams.get(type).push({ size, rva });
  }

  const readMinidumpString = (rva) => {
    const bytes = buf.readUInt32LE(rva);
    return buf.toString('utf16le', rva + 4, rva + 4 + bytes);
  };

  // 模块表
  const modules = [];
  const moduleStream = streams.get(STREAM_MODULE_LIST)?.[0];
  if (moduleStream) {
    const count = buf.readUInt32LE(moduleStream.rva);
    for (let i = 0; i < count; i++) {
      const off = moduleStream.rva + 4 + i * 108;
      const base = Number(buf.readBigUInt64LE(off));
      const size = buf.readUInt32LE(off + 8);
      const nameRva = buf.readUInt32LE(off + 20);
      modules.push({ base, size, name: readMinidumpString(nameRva) });
    }
  }

  // 异常流
  let exception = null;
  const excStream = streams.get(STREAM_EXCEPTION)?.[0];
  if (excStream) {
    const rva = excStream.rva;
    const threadId = buf.readUInt32LE(rva);
    const code = buf.readUInt32LE(rva + 8);
    const address = Number(buf.readBigUInt64LE(rva + 24));
    const numberOfParameters = buf.readUInt32LE(rva + 32);
    const parameters = [];
    for (let i = 0; i < Math.min(numberOfParameters, 15); i++) {
      parameters.push(Number(buf.readBigUInt64LE(rva + 40 + i * 8)));
    }
    exception = { threadId, code, address, parameters };
  }

  // 线程名：MINIDUMP_THREAD_NAME { ULONG32 ThreadId; RVA64 RvaOfThreadName }，结构体按 8 对齐、步长 16
  const threadNames = new Map();
  const tnStream = streams.get(STREAM_THREAD_NAMES)?.[0];
  if (tnStream) {
    const count = buf.readUInt32LE(tnStream.rva);
    for (let i = 0; i < count; i++) {
      const off = tnStream.rva + 4 + i * 16;
      const tid = buf.readUInt32LE(off);
      const nameRva = Number(buf.readBigUInt64LE(off + 8));
      if (nameRva > 0 && nameRva + 4 <= buf.length) {
        threadNames.set(tid, readMinidumpString(nameRva));
      }
    }
  }

  // 系统信息：MINIDUMP_SYSTEM_INFO —— 版本号在 +8/+12/+16
  let systemInfo = null;
  const sysStream = streams.get(STREAM_SYSTEM_INFO)?.[0];
  if (sysStream) {
    const arch = buf.readUInt16LE(sysStream.rva);
    const archName = { 0: 'x86', 5: 'ARM', 9: 'x64', 12: 'ARM64' }[arch] || `unknown(${arch})`;
    const major = buf.readUInt32LE(sysStream.rva + 8);
    const minor = buf.readUInt32LE(sysStream.rva + 12);
    const build = buf.readUInt32LE(sysStream.rva + 16);
    systemInfo = { arch: archName, version: `${major}.${minor}.${build}` };
  }

  // 进程信息：MINIDUMP_MISC_INFO { SizeOfInfo, Flags1, ProcessId, ProcessCreateTime, ... }
  let processInfo = null;
  const miscStream = streams.get(STREAM_MISC_INFO)?.[0];
  if (miscStream && miscStream.size >= 16) {
    const processId = buf.readUInt32LE(miscStream.rva + 8);
    const createTime = buf.readUInt32LE(miscStream.rva + 12);
    processInfo = { processId, createTime };
  }

  return { file, buf, modules, exception, threadNames, systemInfo, processInfo, streams: [...streams.keys()], streamMap: streams };
}

/**
 * 从崩溃线程的栈内存里扫描落在模块地址区间内的返回地址，
 * 得到一条近似的调用链（没有 PDB 时只能给出 模块+偏移）。
 */
function scanStack(dump, maxBytes = 128 * 1024) {
  const { buf } = dump;
  const excStream = dump.streamMap.get(STREAM_EXCEPTION)?.[0];
  const memStream = dump.streamMap.get(STREAM_MEMORY_LIST)?.[0];
  if (!excStream || !memStream || !dump.exception) return [];

  // MINIDUMP_EXCEPTION_STREAM = ThreadId(4) + align(4) + ExceptionRecord(152) + ThreadContext(8)
  const contextDescriptorRva = excStream.rva + 160;
  const contextRva = buf.readUInt32LE(contextDescriptorRva + 4);
  if (!contextRva) return [];
  const rsp = Number(buf.readBigUInt64LE(contextRva + 0x98));

  // 找到包含 RSP 的内存块
  const count = buf.readUInt32LE(memStream.rva);
  let range = null;
  for (let i = 0; i < count; i++) {
    const off = memStream.rva + 4 + i * 16;
    const start = Number(buf.readBigUInt64LE(off));
    const size = buf.readUInt32LE(off + 8);
    const rva = buf.readUInt32LE(off + 12);
    if (rsp >= start && rsp < start + size) {
      range = { start, size, rva };
      break;
    }
  }
  if (!range) return [];

  const end = Math.min(range.size, maxBytes);
  const frames = [];
  const seen = new Set();
  for (let offset = 0; offset + 8 <= end; offset += 8) {
    const value = Number(buf.readBigUInt64LE(range.rva + offset));
    const hit = findModule(dump.modules, value);
    if (!hit) continue;
    // 只保留可能是代码的返回地址（排除模块头部/数据段噪声）
    const key = `${hit.name}+0x${(value - hit.base).toString(16)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    frames.push({ module: hit.name, offset: value - hit.base, stackOffset: rsp + offset });
    if (frames.length >= 40) break;
  }
  return frames;
}

// ---- 呈现 -----------------------------------------------------------------
const INTERESTING_MODULE = /onnx|provider|tensorrt|nvrtc|cuda|cudnn|openvino|directml|dml|ort_|dynwinrt|electron|node\.node|\.node$/i;

function findModule(modules, address) {
  // 模块表按地址有序时可用二分；这里模块不多，线性即可
  for (const m of modules) {
    if (address >= m.base && address < m.base + m.size) return m;
  }
  return null;
}

function shortName(fullPath) {
  return path.basename(fullPath.replace(/\\\\\?\\/, ''));
}

function report(dump) {
  const lines = [];
  lines.push('');
  lines.push(`Dump     : ${dump.file}`);
  lines.push(`文件大小 : ${(fs.statSync(dump.file).size / 1048576).toFixed(1)} MB`);
  if (dump.systemInfo) {
    lines.push(`系统     : Windows ${dump.systemInfo.version} (${dump.systemInfo.arch})`);
  }
  if (dump.processInfo) {
    lines.push(`进程 PID : ${dump.processInfo.processId}`);
  }
  lines.push(`模块数量 : ${dump.modules.length}`);

  if (!dump.exception) {
    lines.push('');
    lines.push('未找到异常流（可能是主动 dump 或 dump 被裁剪）');
  } else {
    const e = dump.exception;
    const desc = EXCEPTION_CODES[e.code] || '未知异常码';
    lines.push('');
    lines.push('================ 崩溃点 ================');
    lines.push(`异常码   : 0x${e.code.toString(16).toUpperCase()}  ${desc}`);
    if (typeof e.code === 'number' && (e.code >>> 0) === 0xc0000005) {
      const isWrite = e.parameters[0] === 1;
      lines.push(`访问类型 : ${isWrite ? 'WRITE' : 'READ'}  @ 0x${(e.parameters[1] || 0).toString(16)}` +
        ((e.parameters[1] || 0) > 0x7ffffffffff ? '   ← 野指针（不是正常可映射地址）' : ''));
    }
    lines.push(`出错地址 : 0x${e.address.toString(16)}`);
    lines.push(`崩溃线程 : ${e.threadId}${dump.threadNames.has(e.threadId) ? ` (${dump.threadNames.get(e.threadId)})` : ''}`);

    const hit = findModule(dump.modules, e.address);
    if (hit) {
      lines.push(`命中模块 : ${hit.name}`);
      lines.push(`模块基址 : 0x${hit.base.toString(16)}  +0x${(e.address - hit.base).toString(16)}`);
      lines.push('');
      lines.push('→ 原生崩溃发生在该 DLL 内部，JS 层的 try/catch 无法捕获，');
      lines.push('  需要在 .map / PDB 里查 +0x' + (e.address - hit.base).toString(16) + ' 对应的函数。');
    } else {
      lines.push('命中模块 : 未在模块表中找到（地址可能位于 JIT 页或已卸载模块）');
    }
  }

  const interesting = dump.modules
    .filter((m) => INTERESTING_MODULE.test(m.name) && !/system32\\devdisp|apphelp/i.test(m.name))
    .map((m) => `  - ${shortName(m.name)}  @0x${m.base.toString(16)}  ${(m.size / 1048576).toFixed(1)}MB`);

  if (interesting.length) {
    lines.push('');
    lines.push('================ 相关原生模块 ================');
    lines.push(...interesting);
  }

  if (dump.threadNames.size) {
    const named = [...dump.threadNames.entries()].filter(([, name]) => name.trim()).slice(0, 15);
    if (named.length) {
      lines.push('');
      lines.push('================ 线程名（前 15）================');
      lines.push(...named.map(([tid, name]) => `  ${tid}  ${name}`));
    }
  }

  if (dump.stackFrames && dump.stackFrames.length) {
    lines.push('');
    lines.push('================ 栈上疑似帧（启发式扫描，非精确回溯）================');
    for (const f of dump.stackFrames.slice(0, 20)) {
      lines.push(`  ${shortName(f.module)} +0x${f.offset.toString(16)}`);
    }
    lines.push('  注：顺序为栈内地址顺序，靠近顶部的通常更接近出错点。');
  }

  lines.push('');
  return lines.join('\n');
}

function listDumps() {
  const candidates = [];
  const appData = process.env.APPDATA;
  const dirs = [];
  if (appData) {
    // %APPDATA%/<productName>/dumps/reports
    for (const entry of fs.readdirSync(appData, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const reports = path.join(appData, entry.name, 'dumps', 'reports');
      if (fs.existsSync(reports)) dirs.push(reports);
    }
  }
  if (!dirs.length) dirs.push(path.resolve(__dirname, '..', 'dumps', 'reports'));
  for (const dir of dirs) {
    for (const f of fs.readdirSync(dir)) {
      if (f.toLowerCase().endsWith('.dmp')) candidates.push(path.join(dir, f));
    }
  }
  return candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}

function main() {
  const args = process.argv.slice(2);
  let targets;

  if (args.includes('--all')) {
    targets = listDumps();
    if (!targets.length) {
      console.error('未找到任何 .dmp 文件');
      process.exitCode = 1;
      return;
    }
  } else if (args.length && !args[0].startsWith('--')) {
    targets = [path.resolve(args[0])];
  } else {
    const all = listDumps();
    if (!all.length) {
      console.error('未找到任何 .dmp 文件；用 `--all` 可扫描 %APPDATA% 下所有应用');
      process.exitCode = 1;
      return;
    }
    targets = [all[0]];
    console.log(`（未指定文件，使用最新 dump：${path.basename(targets[0])}）`);
  }

  for (const t of targets) {
    try {
      const dump = parseDump(t);
      if (args.includes('--stack')) {
        dump.stackFrames = scanStack(dump);
      }
      console.log(report(dump));
    } catch (err) {
      console.error(`解析失败 ${t}: ${err.message}`);
      process.exitCode = 1;
    }
  }
}

if (require.main === module) main();

module.exports = { parseDump, findModule, listDumps };
