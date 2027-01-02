const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ownsWholeBuffer } = require('../shared/pcmTransfer');

function findWorkerScript() {
  const candidates = [
    path.join(__dirname, '..', 'inference', 'svsWorker.js'),
    path.join(__dirname, 'inference', 'svsWorker.js'),
  ];
  return candidates.find(p => { try { return fs.existsSync(p); } catch (_) { return false; } });
}

// 保留最近多少份 worker 日志（每次 spawn 一份，够回溯几次崩溃即可）。
const WORKER_LOG_KEEP = 20;

/**
 * 为本次 worker 分配一个崩溃安全日志文件。
 *
 * 为什么由主进程决定路径：worker 线程与本进程同 pid，且崩溃后没人替它落盘，
 * 主进程需要在 `exit` 时读这个文件把尾巴贴进正式日志，所以路径必须双方都知道。
 */
function prepareWorkerLogPath(userDataDir) {
  let dir;
  if (typeof userDataDir === 'string' && userDataDir) dir = path.join(userDataDir, 'logs');
  else dir = path.join(require('node:os').tmpdir(), 'sxseditor-worker-logs');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    return null;
  }
  // 上次的 worker 日志若没有正常收尾（缺 "worker exit code="），说明上一轮是
  // 进程级异常退出（原生崩溃会连带杀掉主进程，没人有机会打印尾巴）。在启动时
  // 主动把那份日志的最后几条面包屑贴出来，省去用户翻目录。
  try {
    const prev = fs.readdirSync(dir)
      .filter(f => f.startsWith('worker-') && f.endsWith('.log'))
      .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0];
    if (prev) {
      const prevPath = path.join(dir, prev.f);
      const size = fs.statSync(prevPath).size;
      const readBytes = Math.min(size, 8192);
      const fd = fs.openSync(prevPath, 'r');
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, Math.max(0, size - readBytes));
      fs.closeSync(fd);
      const text = buf.toString('utf8');
      if (text.length > 0 && !/worker exit code=/.test(text)) {
        const tail = text.split(/\r?\n/).filter(Boolean).slice(-6);
        console.warn(`[SvsWorkerClient] 检测到上一轮 worker 日志未正常收尾（疑似进程级崩溃）：${prevPath}`);
        for (const line of tail) console.warn(`[SvsWorkerClient] | ${line}`);
      }
    }
  } catch (_) {}
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const logPath = path.join(dir, `worker-${stamp}-${process.pid}.log`);
  // 清理旧文件（只动本目录下的 worker-*.log）
  try {
    const olds = fs.readdirSync(dir)
      .filter(f => f.startsWith('worker-') && f.endsWith('.log'))
      .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(WORKER_LOG_KEEP);
    for (const { f } of olds) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
  } catch (_) {}
  return logPath;
}

/** 崩溃后把 worker 日志尾部贴进主日志（主日志才会被用户看到/上报）。 */
function dumpWorkerLogTail(logPath, exitCode) {
  if (!logPath) return;
  let text;
  try {
    const size = fs.statSync(logPath).size;
    const readBytes = Math.min(size, 65536);
    const fd = fs.openSync(logPath, 'r');
    const buf = Buffer.alloc(readBytes);
    fs.readSync(fd, buf, 0, readBytes, Math.max(0, size - readBytes));
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch (_) {
    return;
  }
  const lines = text.split(/\r?\n/).filter(Boolean).slice(-80);
  console.error(`[SvsWorkerClient] ===== worker 退出 code=${exitCode}，日志尾部（${logPath}）=====`);
  for (const line of lines) console.error(`[SvsWorkerClient] | ${line}`);
  console.error('[SvsWorkerClient] ===== 以上为崩溃前最后写入的面包屑 =====');
}

class SvsWorkerClient {
  constructor(workerData) {
    this.workerData = workerData;
    this.worker = null;
    this.readyPromise = null;
    this.nextId = 0;
    this.pending = new Map();
    this.activeSynthId = null;
    // 真正的"正在运行"合成 id：由 worker 首次 progress / chunk 事件确认。
    // activeSynthId 只是最后提交的请求，排队时它并不是当前执行者。
    this.runningSynthId = null;
    this.initialized = false;
    this.sessionEPs = {};
    this.loadedModels = new Set();
    this.hardwareInfo = null;
    this.diffStepIsQDIT = false;
    this.diffStepLegacyInt8Incompatible = false;
    this.workerLogPath = null;
    this._disposing = false;
  }

  _applyState(state) {
    if (!state) return;
    this.initialized = !!state.initialized;
    this.sessionEPs = state.sessionEPs || {};
    this.loadedModels = new Set(state.loadedModels || []);
    this.hardwareInfo = state.hardwareInfo || null;
    this.diffStepIsQDIT = !!state.diffStepIsQDIT;
    this.diffStepLegacyInt8Incompatible = !!state.diffStepLegacyInt8Incompatible;
  }

  async _ensureWorker() {
    if (this.worker && this.readyPromise) { await this.readyPromise; return; }
    const script = findWorkerScript();
    if (!script) throw new Error('svsWorker.js not found');
    const ready = Promise.withResolvers();
    const readyResolve = ready.resolve;
    const readyReject = ready.reject;
    this.readyPromise = ready.promise;
    // 崩溃安全日志路径：worker 同步直写此文件，主进程在异常退出时把尾巴贴进主日志。
    const workerLogPath = prepareWorkerLogPath(this.workerData && this.workerData.userDataDir);
    this.workerLogPath = workerLogPath;
    if (workerLogPath) console.log(`[SvsWorkerClient] worker crash log: ${workerLogPath}`);
    const workerData = workerLogPath
      ? { ...this.workerData, workerLogPath }
      : this.workerData;
    // _workerCtor 仅作为测试替身注入点（生产环境为 node:worker_threads 的 Worker）。
    const WorkerCtor = this._workerCtor || Worker;
    const worker = new WorkerCtor(script, { workerData });
    this.worker = worker;
    worker.on('message', msg => {
      if (msg.type === 'ready') { readyResolve(); return; }
      const pending = this.pending.get(msg.id);
      if (msg.type === 'event') {
        // 首个事件证明这个请求已经真正开始跑（而不是还在队列里排队）。
        if (pending && pending.command !== 'init' && pending.command !== 'loadModel'
          && pending.command !== 'status' && pending.command !== 'dispose') {
          this.runningSynthId = msg.id;
        }
        if (msg.event === 'progress') pending?.onProgress?.(msg.data);
        if (msg.event === 'chunk-audio') pending?.onChunkAudio?.(msg.data);
        // worker 侧传的是 {startSec, endSec} 对象；调用方（svsIpc）按两个位置参数接收。
        if (msg.event === 'inferred-range') pending?.onInferredRange?.(msg.data?.startSec, msg.data?.endSec);
        return;
      }
      if (!pending) return;
      this.pending.delete(msg.id);
      if (this.runningSynthId === msg.id) this.runningSynthId = null;
      this._applyState(msg.state);
      if (msg.type === 'result') pending.resolve(msg.result);
      else {
        const err = new Error(msg.error?.message || 'SVS worker failed');
        if (msg.error?.code) err.code = msg.error.code;
        if (msg.error?.stack) err.stack = msg.error.stack;
        pending.reject(err);
      }
    });
    const fail = err => {
      readyReject(err);
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
      this.worker = null;
      this.readyPromise = null;
      this.initialized = false;
    };
    worker.once('error', fail);
    worker.once('exit', code => {
      // 原生崩溃（0xC0000005 等）在这里表现为非零退出码；主动 dispose/terminate
      // 也会走到这里，用 _disposing 区分，避免正常关闭时刷一屏日志。
      if (!this._disposing) dumpWorkerLogTail(this.workerLogPath, code);
      if (code !== 0) fail(new Error(`SVS worker exited with code ${code}`));
    });
    await this.readyPromise;
  }

  // 收集本次调用可移交的 ArrayBuffer（参考音频 WAV）。仅移交独占整个
  // backing store 的视图/ArrayBuffer：Node Buffer 的小尺寸分配可能来自
  // 共享内存池，移交会连带夺走整个池；IPC 反序列化得到的类型化数组始终
  // 独占等长 buffer。这些载荷每次合成只消费一次，移交后不影响调用方重试
  //（重试是一次新的 IPC 调用，渲染进程会重新克隆一份）。
  _collectSynthTransfers(args) {
    const seen = new Set();
    const add = (v) => {
      if (!v) return;
      if (v instanceof ArrayBuffer) {
        seen.add(v);
      } else if (ownsWholeBuffer(v)) {
        seen.add(v.buffer);
      }
    };
    add(args.options && args.options.refAudioWavBuffer);
    for (const f of args.fragments || []) {
      add(f.options && f.options.refAudioWavBuffer);
    }
    return [...seen];
  }

  async _call(command, args = {}, callbacks = {}) {
    await this._ensureWorker();
    const id = ++this.nextId;
    // 记录合成类命令的请求 ID，用于协同式取消
    if (command === 'synthesize' || command === 'synthesizeMultiStreaming') {
      this.activeSynthId = id;
    }
    return new Promise((resolve, reject) => {
      // 记录 command：取消时只拒绝合成类请求，不能误伤 init / loadModel / status。
      this.pending.set(id, { resolve, reject, command, ...callbacks });
      const transferList = (command === 'synthesize' || command === 'synthesizeMultiStreaming')
        ? this._collectSynthTransfers(args) : [];
      this.worker.postMessage({ id, command, args }, transferList);
    });
  }

  init(language) { return this._call('init', { language }); }
  synthesize(notes, bpm, options = {}) {
    const { onProgress, onChunkAudio, onInferredRange, refF0Extractor: _refF0Extractor, ...serializable } = options;
    return this._call('synthesize', { notes, bpm, language: options.language, options: {
      ...serializable, __progress: !!onProgress, __chunkAudio: !!onChunkAudio, __inferredRange: !!onInferredRange,
    } }, { onProgress, onChunkAudio, onInferredRange });
  }
  synthesizeMultiStreaming(fragments, bpm, options = {}) {
    const { onProgress, onChunkAudio, onInferredRange, ...serializable } = options;
    const cleanFragments = (fragments || []).map(f => ({
      ...f, options: f.options ? Object.fromEntries(Object.entries(f.options).filter(([, v]) => typeof v !== 'function')) : f.options,
    }));
    return this._call('synthesizeMultiStreaming', { fragments: cleanFragments, bpm, language: options.language, options: {
      ...serializable, __progress: !!onProgress, __chunkAudio: !!onChunkAudio, __inferredRange: !!onInferredRange,
    } }, { onProgress, onChunkAudio, onInferredRange });
  }
  resolveLyricToPhonemes(lyric) { return this._call('resolvePhonemes', { lyrics: [lyric] }).then(r => r[0]); }
  resolvePhonemes(lyrics, language) { return this._call('resolvePhonemes', { lyrics, language }); }
  swapLanguageModels(language) { return this._call('swapLanguageModels', { language }); }
  swapVocoder(value) { return this._call('swapVocoder', { value }); }
  swapSifiganPrecision(value) { return this._call('swapSifiganPrecision', { value }); }
  loadModel(key) { return this._call('loadModel', { key }); }
  unloadModel(key) { this.loadedModels.delete(key); return this._call('unloadModel', { key }); }
  ensureAllModelsLoaded() { return this._call('ensureAllModelsLoaded'); }
  clearSynthCache() { return this._call('clearSynthCache'); }
  setJapaneseVocalization(value) { return this._call('setJapaneseVocalization', { value }); }
  isModelLoaded(key) { return this.loadedModels.has(key); }
  getHardwareInfo() { return this.hardwareInfo; }
  async cancelActiveSynthesis() {
    if (!this.worker) return;
    const targetId = this.runningSynthId ?? this.activeSynthId;
    const err = new Error('Synthesis cancelled');
    err.code = 'SYNTHESIS_CANCELLED';
    // 只拒绝合成类请求：init / loadModel / status / dispose 的 promise 必须
    // 继续等待 worker 回执，否则初始化中的会话会被"取消"打成半初始化状态。
    const cancelledIds = [];
    for (const [id, entry] of this.pending) {
      if (entry.command === 'synthesize' || entry.command === 'synthesizeMultiStreaming') {
        entry.reject(err);
        cancelledIds.push(id);
      }
    }
    for (const id of cancelledIds) this.pending.delete(id);
    console.log(`[SvsWorkerClient] cancelActiveSynthesis: running=${targetId ?? '-'} rejectedSynth=${cancelledIds.length} keptPending=${this.pending.size}`);
    this.activeSynthId = null;
    this.runningSynthId = null;
    // 协作式取消：向 worker 发送 cancel 命令，让它通过 abort 信号的检查点
    //（diffusion 每步/每块之间）安全退出并抛出 SYNTHESIS_CANCELLED。
    // worker 线程保持存活，避免 worker.terminate() 强杀 GPU 推理导致 D3D device
    // hung → 主进程原生崩溃。
    //
    // 对每个被拒绝的合成请求都发一次 cancel：worker 端对未知 id 会预登记
    // （pendingCancelledIds），请求真正开始排队执行时立刻 abort。只对
    // targetId 发会漏掉仍在排队、或 activeSynthId 已过期的情况。
    const cancelTargets = cancelledIds.length > 0 ? cancelledIds : [targetId];
    for (const id of cancelTargets) {
      try {
        this.worker.postMessage({
          id: `cancel-${id ?? Date.now()}`,
          command: 'cancel',
          args: { requestId: id ?? undefined },
        });
      } catch (_) {}
    }
  }

  async dispose() {
    if (!this.worker) return;
    this._disposing = true;
    try { await this._call('dispose'); } catch (_) {}
    const worker = this.worker;
    this.worker = null;
    this.readyPromise = null;
    this.initialized = false;
    try { await worker.terminate(); } catch (_) {}
  }
}

module.exports = { SvsWorkerClient, findWorkerScript };
