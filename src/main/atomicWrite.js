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
 * 这条链路上踩过的两类坑，都由本模块兜住：
 *
 *   1. 同一目标被两笔写盘同时推进（渲染层只串行自己的队列，MCP 导出、另一个
 *      窗口的写入不经过那个队列）时，第二笔会把第一笔刚落盘的文件再改名成
 *      .bak —— 于是 .bak 是**刚保存内容的副本**而不是上一版；交错中若第二笔
 *      的 rename 失败，回滚还会把 .bak 吃掉。所以写入与清理一律按目标路径
 *      串行（_withPathLock），同一时刻只可能有一笔在动这个文件。
 *
 *   2. 进程在 unlink 排队前退出、或闪退卡在两次 rename 之间，工程旁边会留下
 *      .bak 与 .tmp-*。这些残留由 cleanupWriteArtifacts 在工程成功打开后清掉
 *      —— 打开成功即证明主文件完好，此时兜底副本才真正失去意义。
 */
const fs = require('node:fs');
const path = require('node:path');

/**
 * 按目标路径排队的写入/清理链。
 *
 * 键用 resolve 后的路径（Windows 上再折叠大小写）：同一文件的大小写/相对路径
 * 变体必须排进同一条队列，否则锁等于没锁。
 * @type {Map<string, Promise<void>>}
 */
const _pathChains = new Map();

function _lockKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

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
  return run;
}

/**
 * @param {string} filePath 目标路径
 * @param {string|Buffer|Uint8Array} data
 */
async function writeFileAtomic(filePath, data) {
  return _withPathLock(filePath, () => _writeFileAtomicLocked(filePath, data));
}

async function _writeFileAtomicLocked(filePath, data) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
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
  } finally {
    // 必须等它删完再返回：不 await 的话，保存失败后进程紧接着退出时这个
    // unlink 可能永远排不上，工程旁边就多出一个 .tmp-* 残留。
    // rename 成功时临时文件已被消费，这里的 ENOENT 是预期情况。
    try { await fs.promises.unlink(tmpPath); } catch (_) { /* 已被消费或本来就没建成 */ }
  }
}

/**
 * 清掉某个目标文件的写盘残留：`.bak` 与历史会话崩溃时留下的 `.tmp-*`。
 *
 * 调用时机是"工程已经成功打开"—— 主文件被完整读出并解析通过，说明它不是
 * 半截文件，旁边的兜底副本就没有保留价值了。反过来，**目标文件不在就什么都不删**：
 * 那正是"原文件已改名成 .bak、临时文件还没就位"的崩溃窗口，.bak/.tmp 是仅存的
 * 完整内容，删掉等于把用户的工程删了。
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
    await fs.promises.unlink(`${filePath}.bak`);
    removed += 1;
  } catch (_) { /* 没有 .bak 是常态 */ }

  // .tmp-* 的名字里带 pid 与时间戳，只能扫目录。前缀匹配按平台折叠大小写：
  // Windows 上两次会话给出的路径大小写经常不同，精确匹配会漏掉旧残留。
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const fold = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
  const prefix = `${fold(base)}.tmp-`;
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (_) {
    return { removed };
  }
  for (const name of names) {
    if (!fold(name).startsWith(prefix)) continue;
    try {
      await fs.promises.unlink(path.join(dir, name));
      removed += 1;
    } catch (_) { /* 被并发进程消费掉就跳过 */ }
  }
  return { removed };
}

module.exports = { writeFileAtomic, cleanupWriteArtifacts };
