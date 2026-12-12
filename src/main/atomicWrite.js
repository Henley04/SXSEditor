'use strict';
/**
 * 原子写盘与写盘残留清理。
 *
 * 为什么单独一个模块：写工程文件有两条路径（宿主自己的 .sxsproj、插件的
 * codec.write），但"不能留下半截文件"这件事对两者是同一个要求。复制一份实现
 * 迟早会漂移 —— 比如一边补了 fsync、另一边没有。
 *
 * 做法：写同目录临时文件 → 原文件改名为 .bak → 临时文件 rename 覆盖。
 * 崩溃发生在任何一步，磁盘上要么是旧文件、要么是 .bak，不会是半个 JSON。
 *
 * 这条链路上踩过的坑，都由本模块兜住：
 *
 *   1. 同一目标被两笔写盘同时推进（渲染层只串行自己的队列，MCP 导出、另一个
 *      窗口的写入不经过那个队列）时，第二笔会把第一笔刚落盘的文件再改名成
 *      .bak —— 于是 .bak 是**刚保存内容的副本**而不是上一版；交错中若第二笔
 *      的 rename 失败，回滚还会把 .bak 吃掉。所以写入与清理一律按目标路径
 *      串行（_withPathLock），同一时刻只可能有一笔在动这个文件。
 *
 *   2. 进程在 unlink 排队前退出、或闪退卡在两次 rename 之间，工程旁边会留下
 *      .tmp-*。这是失败路径的垃圾，工程成功打开后可清。
 *
 *   3. .bak 不能一律按"主文件能打开"来删 —— 能解析不等于内容正确。保存写坏
 *      （JSON 合法、语义错）后重开时，用户可能正想拿 .bak 对比。只有逐字节
 *      等于主文件的 .bak 才是竞态产生的垃圾副本，内容不同的保留作上一版。
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

/**
 * 按目标路径排队的写入/清理链。
 * @type {Map<string, Promise<void>>}
 */
const _pathChains = new Map();

/**
 * 大小写折叠：Windows / macOS 默认文件系统大小写不敏感，同一文件的大小写
 * 变体必须落到同一条队列。在大小写敏感的卷上折叠只是把两把无关的锁合成
 * 一把（降低并发度），不会破坏正确性。
 */
function _foldKeyString(key, platform = process.platform) {
  return platform === 'win32' || platform === 'darwin' ? key.toLowerCase() : key;
}

/**
 * 稳定锁键：realpath 父目录 + 文件名。
 *
 * 不能直接 realpath 目标文件 —— 首次保存时它还不存在，realpath 会失败并
 * 回退到"链接路径"，等文件建好后同一路径又解析成真实路径，前后两把锁。
 * 父目录几乎总是存在，用它的 realpath 能同时吃掉软链 / junction /
 * OneDrive 重定向，且首次保存与后续保存得到同一个键。
 */
function _lockKey(filePath) {
  const normalized = path.resolve(filePath);
  const dir = path.dirname(normalized);
  const base = path.basename(normalized);
  let canonicalDir;
  try {
    canonicalDir = fs.realpathSync.native(dir);
  } catch (_) {
    canonicalDir = dir;
  }
  return _foldKeyString(path.join(canonicalDir, base));
}

/**
 * 单笔操作卡住时的诊断阈值。只告警，绝不超时放行 —— 放行等于允许两笔写盘
 * 并发，正是本模块要修的问题。串行化的代价就是坏盘上同一路径会一起排队。
 */
const STALL_WARN_MS = 60_000;

/**
 * 把 fn 排到该目标路径的队尾。队列里的上一环无论成败都继续往后走，
 * fn 自己的成败原样返回给调用方。
 *
 * @template T
 * @param {string} filePath
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function _withPathLock(filePath, fn) {
  const key = _lockKey(filePath);
  const prev = _pathChains.get(key) || Promise.resolve();
  const run = prev.then(fn);
  // 队列本身永不 reject：失败只属于发起方那一次调用
  const tail = run.then(() => {}, () => {});
  _pathChains.set(key, tail);
  tail.then(() => {
    // 空闲后摘掉，避免长期运行的进程里这张表按路径数无限增长
    if (_pathChains.get(key) === tail) _pathChains.delete(key);
  });
  const timer = setTimeout(() => {
    console.warn(`[atomicWrite] 写盘队列等待超过 ${STALL_WARN_MS}ms，目标可能位于无响应磁盘: ${filePath}`);
  }, STALL_WARN_MS);
  timer.unref?.();
  tail.then(() => clearTimeout(timer), () => clearTimeout(timer));
  return run;
}

/**
 * 原子写盘。
 * @param {string} filePath 目标路径
 * @param {string|Buffer|Uint8Array} data
 * @param {{backup?: boolean}} [options] backup:false 表示成功落盘后不保留上一版；
 *   只给可再生成的产物用（导出音频、字幕、插件旁挂文件），工程文件不要用。
 */
async function writeFileAtomic(filePath, data, options = {}) {
  return _withPathLock(filePath, () => _writeFileAtomicLocked(filePath, data, options));
}

async function _writeFileAtomicLocked(filePath, data, options) {
  // 随机后缀让 tmp 名在"跨进程 / 同毫秒 / 未来绕过锁"时也不会撞名
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const bakPath = `${filePath}.bak`;
  try {
    await fs.promises.writeFile(tmpPath, data);
    // 首次保存时原文件不存在，ENOENT 是正常情况，不是失败
    let hadOriginal = false;
    try {
      await fs.promises.rename(filePath, bakPath);
      hadOriginal = true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    try {
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      if (hadOriginal) {
        try { await fs.promises.rename(bakPath, filePath); } catch (_) { /* 回滚尽力而为 */ }
      }
      throw err;
    }
    // 可再生成的产物不需要上一版：成功后丢掉兜底副本，否则每次重导出都会在
    // 用户目录里多留一份整份大小的 .bak（WAV 尤其明显）。
    if (options.backup === false) {
      try { await fs.promises.unlink(bakPath); } catch (_) { /* 本就没有原文件 */ }
    }
  } finally {
    // 必须等它删完再返回：不 await 的话，保存失败后进程紧接着退出时这个
    // unlink 可能永远排不上，工程旁边就多出一个 .tmp-* 残留。
    // rename 成功时临时文件已被消费，这里的 ENOENT 是预期情况。
    try { await fs.promises.unlink(tmpPath); } catch (_) { /* 已被消费或本来就没建成 */ }
  }
}

/**
 * 两个文件是否逐字节相同。先比 size，再分块读 —— 工程可能内嵌音频，不能
 * 把整份读进内存。
 */
async function _sameContent(aPath, bPath, aSize) {
  let bStat;
  try {
    bStat = await fs.promises.stat(bPath);
  } catch (_) {
    return false;
  }
  if (!bStat.isFile() || bStat.size !== aSize) return false;

  const chunk = 256 * 1024;
  const a = await fs.promises.open(aPath, 'r');
  const b = await fs.promises.open(bPath, 'r');
  try {
    const bufA = Buffer.allocUnsafe(chunk);
    const bufB = Buffer.allocUnsafe(chunk);
    for (let pos = 0; pos < aSize; pos += chunk) {
      const want = Math.min(chunk, aSize - pos);
      const [ra, rb] = await Promise.all([
        a.read(bufA, 0, want, pos),
        b.read(bufB, 0, want, pos),
      ]);
      if (ra.bytesRead !== want || rb.bytesRead !== want) return false;
      if (!bufA.subarray(0, want).equals(bufB.subarray(0, want))) return false;
    }
    return true;
  } finally {
    await a.close();
    await b.close();
  }
}

/**
 * 清掉某个目标文件的写盘残留：与主文件相同的 `.bak` 副本，以及历史会话
 * 崩溃留下的 `.tmp-*`。
 *
 * 调用时机是"工程已经成功打开"。反过来，**目标文件不在就什么都不删**：
 * 那正是"原文件已改名成 .bak、临时文件还没就位"的崩溃窗口，.bak/.tmp 是
 * 仅存的完整内容，删掉等于把用户的工程删了。
 *
 * @param {string} filePath 目标路径
 * @returns {Promise<{removed: number}>} 实际删除的残留数量
 */
async function cleanupWriteArtifacts(filePath) {
  return _withPathLock(filePath, () => _cleanupWriteArtifactsLocked(filePath));
}

async function _cleanupWriteArtifactsLocked(filePath) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (_) {
    // 目标缺失/不可读：残留可能正是它仅存的副本，原样保留
    return { removed: 0 };
  }
  if (!stat.isFile()) return { removed: 0 };

  let removed = 0;
  try {
    // 只有"与主文件逐字节相同"的 .bak 才是竞态产生的垃圾副本；内容不同
    // 说明它是真正的上一版，保留给用户回捞。
    if (await _sameContent(filePath, `${filePath}.bak`, stat.size)) {
      await fs.promises.unlink(`${filePath}.bak`);
      removed += 1;
    }
  } catch (_) { /* 没有 .bak、读不到、删不掉都是常态 */ }

  // .tmp-* 的名字里带 pid、时间戳与随机后缀，只能扫目录。前缀按平台折叠
  // 大小写：Windows / macOS 上两次会话给出的路径大小写经常不同。
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const prefix = `${_foldKeyString(base)}.tmp-`;
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (_) {
    return { removed };
  }
  for (const name of names) {
    if (!_foldKeyString(name).startsWith(prefix)) continue;
    try {
      await fs.promises.unlink(path.join(dir, name));
      removed += 1;
    } catch (_) { /* 被并发进程消费掉就跳过 */ }
  }
  return { removed };
}

module.exports = { writeFileAtomic, cleanupWriteArtifacts, _lockKey, _foldKeyString };
