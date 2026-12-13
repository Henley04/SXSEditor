'use strict';

/**
 * Worker 侧崩溃安全日志。
 *
 * 为什么需要它：SVS 推理跑在 worker_threads 里，`console.log` 最终写的是进程
 * stdout。进程一旦被原生崩溃（0xC0000005 / GPU device removed / __fastfail）
 * 带走，stdout 的缓冲**整体丢弃**，主进程的 logger 也只挂了主/渲染进程 ——
 * 结果就是日志永远停在崩溃前主进程的最后一句，看起来"什么都没报"。
 *
 * 这里改用 `fs.writeSync` 直写文件：每一次写入在崩溃前都已进入内核页缓存，
 * 进程被杀也不丢。于是崩溃后能读到"最后一条面包屑"，也就是确切的执行位置。
 *
 * 约束：
 *  - 任何写日志的动作都不允许抛错（日志不能把业务搞崩）。
 *  - 只同步写，不做异步队列、不做缓冲。
 *  - 高频位置（扩散步进 / vocoder 分块）用 throttle，避免拖慢推理。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

let _fd = null;
let _logPath = null;
let _installed = false;
let _bytes = 0;
let _truncated = false;
let _t0 = Date.now();
const _throttle = new Map();
const _originalConsole = {};

// 上限保护：TRT/OpenVINO 的 verbose 日志可能非常长，同步写盘不能无限增长。
const MAX_BYTES = 64 * 1024 * 1024;

function _fmtTime(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}.${p(date.getMilliseconds(), 3)}`;
}

function _resolveDefaultPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const explicit = process.env.SXS_WORKER_LOG_PATH;
  if (explicit) return explicit;
  const userData = globalThis.__SXS_USER_DATA_DIR__;
  const dir = userData ? path.join(userData, 'logs') : os.tmpdir();
  return path.join(dir, `worker-${stamp}.log`);
}

/** 单次同步写。绝不抛错。 */
function _write(line) {
  if (_fd === null) return;
  try {
    const payload = Buffer.from(`${line}\n`, 'utf8');
    if (_bytes + payload.length > MAX_BYTES) {
      if (!_truncated) {
        _truncated = true;
        fs.writeSync(_fd, `[workerCrashLog] 已达 ${MAX_BYTES / 1048576}MB 上限，后续写入被丢弃\n`);
      }
      return;
    }
    fs.writeSync(_fd, payload);
    _bytes += payload.length;
  } catch (_) {
    // 磁盘满 / 句柄失效：静默放弃，不影响推理
  }
}

function _memTag() {
  try {
    const m = process.memoryUsage();
    return `rss=${Math.round(m.rss / 1048576)}M heap=${Math.round(m.heapUsed / 1048576)}M`;
  } catch (_) {
    return 'rss=?';
  }
}

function _serialize(data) {
  if (data === undefined || data === null) return '';
  if (typeof data === 'string') return ` ${data}`;
  try {
    const s = JSON.stringify(data);
    return s && s.length > 800 ? ` ${s.slice(0, 800)}...` : ` ${s}`;
  } catch (_) {
    return ' [unserializable]';
  }
}

/** 面包屑：崩溃后看到的就是这些行里最后一条。 */
function step(label, data) {
  _write(`[${_fmtTime()}] +${Date.now() - _t0}ms ${_memTag()} | ${label}${_serialize(data)}`);
}

/**
 * 节流面包屑：同一 key 在 windowMs 内只写一次（末尾会补一条 forced 收尾）。
 * 用于扩散步进这类每秒几十次的循环。
 */
function stepThrottled(key, label, data, windowMs = 200) {
  const now = Date.now();
  const last = _throttle.get(key) || 0;
  if (now - last < windowMs) return false;
  _throttle.set(key, now);
  step(label, data);
  return true;
}

/** 阶段进入/离开：成对写，便于看出是哪一段没走完。 */
function stage(name, phase, data) {
  step(`[stage] ${name} ${phase}`, data);
}

/** 即时提示（不参与节流，用于关键状态变化）。 */
function note(label, data) {
  step(label, data);
}

function _installConsoleTee() {
  if (!isConsoleTeeEnabled()) return;
  const levels = ['log', 'info', 'warn', 'error', 'debug'];
  for (const level of levels) {
    if (typeof console[level] !== 'function') continue;
    _originalConsole[level] = console[level].bind(console);
    console[level] = (...args) => {
      try {
        _write(`[${_fmtTime()}] [console.${level}] ${args.map(a => {
          if (typeof a === 'string') return a;
          if (a instanceof Error) return a.stack || a.message;
          try { return JSON.stringify(a); } catch (_) { return String(a); }
        }).join(' ')}`);
      } catch (_) { /* 忽略 */ }
      // 保持原有行为：仍然写 stdout，开发时终端照旧可见
      return _originalConsole[level](...args);
    };
  }
}

function _installProcessHooks() {
  process.on('uncaughtException', (err) => {
    _write(`[${_fmtTime()}] +${Date.now() - _t0}ms ${_memTag()} | !!! uncaughtException: ${err && (err.stack || err.message) || err}`);
    // 不吞：交给 Node 默认行为（打印 + 退出），日志只负责留档
    if (_originalConsole.error) _originalConsole.error('[workerCrashLog] uncaughtException:', err);
    process.exitCode = process.exitCode || 1;
  });
  process.on('unhandledRejection', (reason) => {
    const text = reason && (reason.stack || reason.message) || String(reason);
    _write(`[${_fmtTime()}] +${Date.now() - _t0}ms ${_memTag()} | !!! unhandledRejection: ${text}`);
  });
  process.on('exit', (code) => {
    _write(`[${_fmtTime()}] +${Date.now() - _t0}ms ${_memTag()} | worker exit code=${code}`);
    try { if (_fd !== null) fs.closeSync(_fd); } catch (_) {}
    _fd = null;
  });
}

/**
 * 安装。必须在其他模块 require 之前调用（越早越能抓到早期崩溃）。
 *
 * @param {object} [options]
 * @param {string} [options.logPath] 主进程下发的目标文件；缺省时按 userData/tmpdir 推导
 * @param {boolean} [options.enabled] 传 false 可完全关闭（SXS_WORKER_LOG=0 同样生效）
 * @returns {string|null} 实际写入的文件路径
 */
function install(options = {}) {
  if (_installed) return _logPath;
  if (options.enabled === false || process.env.SXS_WORKER_LOG === '0') {
    _installed = true;
    return null;
  }
  _installed = true;
  _t0 = Date.now();
  _logPath = options.logPath || _resolveDefaultPath();

  try {
    fs.mkdirSync(path.dirname(_logPath), { recursive: true });
    _fd = fs.openSync(_logPath, 'a');
  } catch (_) {
    _fd = null;
    return null;
  }

  let threadId = '?';
  try { threadId = require('node:worker_threads').threadId; } catch (_) {}

  _write(`==================== worker log ====================`);
  _write(`[${_fmtTime()}] pid=${process.pid} thread=${threadId} node=${process.version} platform=${process.platform}/${process.arch}`);
  // 诊断开关落盘：A/B 时一眼就能确认变量是否真的传进了 worker。
  const diagKeys = ['SXS_SERIAL_ENCODERS', 'SXS_WORKER_LOG_TEE', 'SXS_WORKER_LOG_RUN'];
  _write(`[${_fmtTime()}] env=${diagKeys.map(k => `${k}=${process.env[k] === undefined ? '-' : process.env[k]}`).join(' ')}`);
  const snap = globalThis.__SXS_SETTINGS_SNAPSHOT__ || null;
  if (snap) {
    const keys = ['winmlEnabled', 'nativeInferenceBackend', 'inferenceProvider', 'deviceMode', 'modelPrecision',
      'previewDiffSteps', 'exportDiffSteps', 'previewDiffStepChunkEnabled', 'previewDiffStepChunkFrames',
      'vocoderChunkMode', 'vocoderChunkFrames', 'vocoderType', 'vocoderOverlapFrames'];
    const picked = {};
    for (const k of keys) if (snap[k] !== undefined) picked[k] = snap[k];
    _write(`[${_fmtTime()}] settings=${JSON.stringify(picked)}`);
  }
  const eps = globalThis.__SXS_WINML_EPS__;
  if (Array.isArray(eps)) {
    _write(`[${_fmtTime()}] winmlEps=${JSON.stringify(eps.map(e => e && e.name))}`);
  }

  _installConsoleTee();
  _installProcessHooks();
  return _logPath;
}

/**
 * 是否把 worker 的 console 输出同时写盘。
 *
 * 排查"时序敏感"的竞态时，逐行同步写会改变原有的调度窗口，反而把 bug 藏起来；
 * 用 SXS_WORKER_LOG_TEE=0 关掉 tee，只保留 step/stage 面包屑，时序最接近原状。
 */
function isConsoleTeeEnabled() {
  return process.env.SXS_WORKER_LOG_TEE !== '0';
}

function getLogPath() {
  return _logPath;
}

function isInstalled() {
  return _installed;
}

module.exports = { install, step, stepThrottled, stage, note, getLogPath, isInstalled, isConsoleTeeEnabled };
