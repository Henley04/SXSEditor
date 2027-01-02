'use strict';
/**
 * 主窗口流式播放：从任意播放头位置起播（seek / 暂停续播）的回归测试。
 *
 * 旧实现在 `playAll()` 里把 `canStreamPlayback` 绑死为 `playbackPauseOffset === 0`：
 * 只要用户拖过播放头或中途暂停，本轮会话的后续播放全部退化成"等整轮推理返回
 * 再整段播放"（即使起点落在已经推理好的绿色区间）。这里锁住三件事：
 *   1. 起点非 0 也注册 chunk 监听并按时起播，不等待整轮 Promise 返回；
 *   2. 起点之前/跨越起点的 chunk 正确跳过或裁头，时间轴从起点开始走；
 *   3. 伴奏与流式人声按同一条起点偏移对齐；暂停后续播仍走流式。
 */
const { expect } = require('chai');

if (!global.requestAnimationFrame) {
  global.requestAnimationFrame = (cb) => global.window.requestAnimationFrame(cb);
  global.cancelAnimationFrame = (id) => global.window.cancelAnimationFrame(id);
}
global.Node = global.window.Node;

const { state, dom, trackManager } = require('../src/renderer/state.js');
const ap = require('../src/renderer/audioPlayback.js');
const { TRANSPORT, getTransportState, setTransport } = require('../src/renderer/transport.js');
const { setPreviewStatus } = require('../src/shared/previewStatus.js');
const { clearTrackGains } = require('../src/renderer/trackGainMixer.js');
const { resetFollowForTest } = require('../src/renderer/timelineRenderer.js');

const SR = 24000;
const LEAD = ap.STREAM_START_LEAD_SEC;

function installFakeAudioContext() {
  const starts = [];
  let sourceSerial = 0;
  class FakeGain {
    constructor() { this.gain = { value: 1, setValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} }; }
    connect(dest) { return dest; }
    disconnect() {}
  }
  class FakeBuffer {
    constructor(channels, length, rate) {
      this.length = length;
      this.sampleRate = rate || SR;
      this.duration = length / (rate || SR);
      this._data = new Float32Array(length);
    }
    getChannelData() { return this._data; }
  }
  class FakeSource {
    constructor() { this.onended = null; this.buffer = null; this.id = ++sourceSerial; }
    connect(dest) { return dest; }
    disconnect() {}
    start(when, offset) {
      starts.push({
        when,
        offset: offset || 0,
        dur: this.buffer ? this.buffer.duration : 0,
        id: this.id,
      });
    }
    stop() {}
  }
  class FakeCtx {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.sampleRate = SR;
      this.destination = {};
      this.outputLatency = 0;
      this.baseLatency = 0;
    }
    createGain() { return new FakeGain(); }
    createBuffer(channels, length, rate) { return new FakeBuffer(channels, length, rate); }
    createBufferSource() { return new FakeSource(); }
    suspend() { return Promise.resolve(); }
    resume() { return Promise.resolve(); }
  }
  const ctx = new FakeCtx();
  global.window.AudioContext = function () { return ctx; };
  global.AudioContext = global.window.AudioContext;
  state.audioContext = null;
  state.gainNode = null;
  return { ctx, starts };
}

/** 可延迟的 synthesizeMultiStreaming：每轮调用一个独立 promise + chunk handler。 */
function installDeferredMultiApi() {
  const calls = {
    cancel: 0,
    synth: 0,
    handlers: new Map(),
    pending: new Map(),
    lastSynthesisId: null,
  };
  global.window.electronAPI = {
    getSettings: async () => ({}),
    audioStop: async () => ({ success: true }),
    cancelSVSSynthesis: async () => {
      calls.cancel++;
      for (const [id, entry] of calls.pending) {
        calls.pending.delete(id);
        const err = new Error('Synthesis cancelled');
        err.code = 'SYNTHESIS_CANCELLED';
        entry.reject(err);
      }
      return { success: true };
    },
    initSVSPipeline: async () => ({ success: true }),
    onSVSProgress: () => () => {},
    onSVSLoadProgress: () => () => {},
    onSVSChunkAudio: (cb, synthesisId) => {
      calls.handlers.set(synthesisId, cb);
      return () => calls.handlers.delete(synthesisId);
    },
    synthesizeMultiStreaming: ({ synthesisId }) => {
      calls.synth++;
      calls.lastSynthesisId = synthesisId;
      return new Promise((resolve, reject) => {
        calls.pending.set(synthesisId, { resolve, reject });
      });
    },
  };
  return calls;
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error('timeout waiting for ' + label);
}

function emitChunk(calls, synthesisId, { startSec, durSec, isLast = false, streamLast = false, streamKey = 'default', trackId = 's-v' }) {
  const handler = calls.handlers.get(synthesisId);
  if (!handler) throw new Error('no chunk handler for ' + synthesisId);
  const samples = Math.max(1, Math.round(durSec * SR));
  const sampleOffset = Math.round(startSec * SR);
  return handler({
    audio: new Float32Array(samples).fill(0.1),
    sampleOffset,
    sampleEnd: sampleOffset + samples,
    trackId,
    streamKey,
    streamLast,
    isLast,
  });
}

function resolveCall(calls, synthesisId, totalSec) {
  const entry = calls.pending.get(synthesisId);
  if (!entry) throw new Error('no pending synth for ' + synthesisId);
  calls.pending.delete(synthesisId);
  const audio = new Float32Array(Math.round(totalSec * SR)).fill(0.1);
  entry.resolve({ audio, segments: [{ trackId: 's-v', startSample: 0, audio }] });
}

function addSingerFragment({ durationBeats = 40, noteDurationBeats = 40 } = {}) {
  const singer = trackManager.addSinger({ id: 's-v', name: 's-v', type: 'singer' });
  trackManager.addFragment({
    id: 'f-v',
    singerId: singer.id,
    startTime: 0,
    duration: durationBeats,
    notes: [{ id: 'n-v', start: 0, duration: noteDurationBeats, pitch: 60, lyric: 'a' }],
  });
  return singer;
}

function addAccompaniment(seconds) {
  const acc = trackManager.addSinger({ id: 'acc', name: 'acc', type: 'accompaniment' });
  acc.audioChannels = [new Float32Array(SR * seconds)];
  acc.audioSampleRate = SR;
  acc.accompanimentStartTime = 0;
  acc.accompanimentVolume = 1;
  return acc;
}

function resetState() {
  try { ap.stopPlayback(); } catch (_) {}
  trackManager.clearAll();
  clearTrackGains();
  state.isSynthesizing = false;
  state.synthesisCancelled = false;
  state.isPlaying = false;
  state.playbackPauseOffset = 0;
  state.currentAudioData = null;
  state.currentAudioSignature = null;
  state.currentAudioChannels = null;
  state.currentAudioBuffer = null;
  state.currentAudioSource = null;
  state.trackSegments = [];
  state.trackSegmentsReady = false;
  state.streamingSources = [];
  state.streamingFinished = false;
  state.trackSources = [];
  state.playheadRaf = null;
  state.exclusivePlaybackRaf = null;
  state.pipelineInitialized = true;
  state.pipelineInitPromise = null;
  state.audioSettings = {};
  state.audioContext = null;
  state.gainNode = null;
  state.useExclusiveMode = false;
  state.project = { bpm: 120, timeSignature: [4, 4] };
  dom.autoShiftCheck = { checked: false };
  setPreviewStatus('idle');
  setTransport(TRANSPORT.IDLE);
  resetFollowForTest();
}

describe('renderer streaming from seek offset', () => {
  let ctxRef;

  beforeEach(() => {
    resetState();
    ctxRef = installFakeAudioContext();
  });

  afterEach(() => {
    try { ap.stopPlayback(); } catch (_) {}
    resetFollowForTest();
    resetState();
  });

  it('offset > 0 仍注册 chunk 监听并在推理未完成时起播（不等整轮返回）', async () => {
    addSingerFragment({ durationBeats: 40, noteDurationBeats: 40 }); // 20s
    addAccompaniment(20);
    const calls = installDeferredMultiApi();
    state.playbackPauseOffset = 5;

    const pending = ap.playAll();
    await waitFor(() => calls.handlers.size > 0 && calls.pending.size > 0, 'handler');
    const sid = calls.lastSynthesisId;

    // 起点之前的块只更新流账本，不建立播放、不产生 source
    await emitChunk(calls, sid, { startSec: 0, durSec: 2 });
    expect(state.isPlaying, '起点之前的块不得起播').to.equal(false);
    expect(ctxRef.starts.length, '起点之前的块不得创建/调度 source').to.equal(0);

    // 与起点相交的块（4–6s，起点 5s）：裁掉头部 1s，从时间轴 5s 起播
    await emitChunk(calls, sid, { startSec: 4, durSec: 2 });
    expect(state.isPlaying, '覆盖起点的块到达即起播（此时 synth promise 仍未 resolve）').to.equal(true);
    expect(getTransportState()).to.equal(TRANSPORT.PLAYING);
    expect(calls.pending.has(sid), '整轮推理尚未完成').to.equal(true);

    const vocals = ctxRef.starts.filter((x) => Math.abs(x.dur - 2) < 1e-6);
    expect(vocals.length).to.equal(1);
    expect(vocals[0].when, '起点 5s 对应 now + LEAD').to.be.closeTo(LEAD, 1e-6);
    expect(vocals[0].offset, '裁掉起点之前的 1s').to.be.closeTo(1, 1e-6);

    // 时间轴从 5s 开始走
    ctxRef.ctx.currentTime = LEAD;
    expect(ap.getCurrentPlaybackSeconds(), '起播位置应是播放头 5s').to.be.closeTo(5, 0.02);

    // 伴奏应从起点偏移 5s 切入，并与时间轴 5s 对齐
    const accStarts = ctxRef.starts.filter((x) => Math.abs(x.dur - 20) < 1e-6);
    expect(accStarts.length).to.equal(1);
    expect(accStarts[0].when, '伴奏与时间轴 5s 对齐').to.be.closeTo(LEAD, 1e-6);
    expect(accStarts[0].offset, '伴奏从 5s 内容偏移切入').to.be.closeTo(5, 1e-6);

    resolveCall(calls, sid, 20);
    await pending;
    ap.stopPlayback();
  });

  it('首个可用块在起点之后时，按其时间轴位置（而非立刻）调度', async () => {
    addSingerFragment({ durationBeats: 40, noteDurationBeats: 40 });
    const calls = installDeferredMultiApi();
    state.playbackPauseOffset = 5;

    const pending = ap.playAll();
    await waitFor(() => calls.handlers.size > 0 && calls.pending.size > 0, 'handler');
    const sid = calls.lastSynthesisId;

    await emitChunk(calls, sid, { startSec: 6, durSec: 2 });
    expect(state.isPlaying).to.equal(true);
    const vocals = ctxRef.starts.filter((x) => Math.abs(x.dur - 2) < 1e-6);
    expect(vocals.length).to.equal(1);
    // 时间轴 6s 对应 ctx 时刻 = (now + LEAD - 5) + 6 = now + LEAD + 1
    expect(vocals[0].when).to.be.closeTo(LEAD + 1, 1e-6);
    expect(vocals[0].offset).to.equal(0);

    ctxRef.ctx.currentTime = LEAD;
    expect(ap.getCurrentPlaybackSeconds()).to.be.closeTo(5, 0.02);
    ctxRef.ctx.currentTime = LEAD + 1;
    expect(ap.getCurrentPlaybackSeconds()).to.be.closeTo(6, 0.02);

    resolveCall(calls, sid, 20);
    await pending;
    ap.stopPlayback();
  });

  it('暂停后续播：取消旧推理并从暂停位置重新走流式起播', async () => {
    addSingerFragment({ durationBeats: 40, noteDurationBeats: 40 });
    const calls = installDeferredMultiApi();
    state.playbackPauseOffset = 0;

    const first = ap.playAll();
    await waitFor(() => calls.handlers.size > 0 && calls.pending.size > 0, 'handler1');
    const sid1 = calls.lastSynthesisId;
    await emitChunk(calls, sid1, { startSec: 0, durSec: 2 });
    expect(state.isPlaying).to.equal(true);

    // 播到约 1s 时暂停
    ctxRef.ctx.currentTime = LEAD + 1;
    ap.pausePlayback();
    expect(state.isPlaying).to.equal(false);
    expect(state.playbackPauseOffset).to.be.closeTo(1, 0.02);

    // 继续播放：旧推理仍在跑 → playAll 取消旧会话并从 1s 重新流式起播
    const second = ap.playFromCursor();
    await waitFor(() => calls.cancel >= 1 && calls.handlers.size >= 1 && calls.pending.size >= 1, 'second synth');
    // 等第二轮 handler 注册完成
    await waitFor(() => calls.lastSynthesisId && calls.lastSynthesisId !== sid1, 'second id');
    const sid2 = calls.lastSynthesisId;
    await first; // 旧会话已被取消并退出

    await emitChunk(calls, sid2, { startSec: 0, durSec: 2 });
    expect(state.isPlaying, '续播必须重新流式起播，而不是等整轮推理').to.equal(true);
    expect(getTransportState()).to.equal(TRANSPORT.PLAYING);
    expect(calls.pending.has(sid2), '第二轮推理仍未完成').to.equal(true);
    const vocals = ctxRef.starts.filter((x) => Math.abs(x.dur - 2) < 1e-6);
    // 上一轮在 0s 调度的块 + 新一轮从 ~1s 起播的块
    const lastVocal = vocals[vocals.length - 1];
    expect(lastVocal.offset, '从暂停位置 ~1s 裁头起播').to.be.closeTo(state.playbackPauseOffset, 0.05);

    resolveCall(calls, sid2, 20);
    await second;
    ap.stopPlayback();
  });

  it('起点落在最后人声之后（伴奏尾奏）：伴奏立即起播，不等整轮推理', async () => {
    addSingerFragment({ durationBeats: 4, noteDurationBeats: 4 }); // 2s 人声
    addAccompaniment(8);
    const calls = installDeferredMultiApi();
    state.playbackPauseOffset = 4;

    const pending = ap.playAll();
    await waitFor(() => calls.handlers.size > 0 && calls.pending.size > 0, 'handler');
    const sid = calls.lastSynthesisId;

    // 第一块（0–2s）整块在起点之前：跳过人声块，但伴奏时间轴必须立即拉起
    await emitChunk(calls, sid, { startSec: 0, durSec: 2, isLast: true, streamLast: true });
    expect(state.isPlaying, '尾奏起点不应等待整轮推理').to.equal(true);
    expect(getTransportState()).to.equal(TRANSPORT.PLAYING);
    const accStarts = ctxRef.starts.filter((x) => Math.abs(x.dur - 8) < 1e-6);
    expect(accStarts.length).to.equal(1);
    expect(accStarts[0].when).to.be.closeTo(LEAD, 1e-6);
    expect(accStarts[0].offset).to.be.closeTo(4, 1e-6);
    expect(ctxRef.starts.filter((x) => Math.abs(x.dur - 2) < 1e-6).length, '起点前的人声块不得调度').to.equal(0);

    ctxRef.ctx.currentTime = LEAD;
    expect(ap.getCurrentPlaybackSeconds()).to.be.closeTo(4, 0.02);

    resolveCall(calls, sid, 8);
    await pending;
    ap.stopPlayback();
  });

  it('起播前（首个 chunk 未到）拖动播放头：采用最新位置而非旧起点', async () => {
    addSingerFragment({ durationBeats: 40, noteDurationBeats: 40 });
    const calls = installDeferredMultiApi();
    state.playbackPauseOffset = 0;
    const pending = ap.playAll();
    await waitFor(() => calls.handlers.size > 0 && calls.pending.size > 0, 'handler');
    const sid = calls.lastSynthesisId;

    // 模拟首个 chunk 到达前用户把播放头拖到 5s
    state.playbackPauseOffset = 5;
    await emitChunk(calls, sid, { startSec: 0, durSec: 2 });
    expect(state.isPlaying, '旧起点之前的块不得起播').to.equal(false);
    expect(ctxRef.starts.length).to.equal(0);

    await emitChunk(calls, sid, { startSec: 4, durSec: 2 });
    expect(state.isPlaying).to.equal(true);
    const vocals = ctxRef.starts.filter((x) => Math.abs(x.dur - 2) < 1e-6);
    expect(vocals.length).to.equal(1);
    expect(vocals[0].when).to.be.closeTo(LEAD, 1e-6);
    expect(vocals[0].offset).to.be.closeTo(1, 1e-6);

    resolveCall(calls, sid, 20);
    await pending;
    ap.stopPlayback();
  });

  it('起点在开头（offset=0）行为保持不变', async () => {
    addSingerFragment({ durationBeats: 40, noteDurationBeats: 40 });
    const calls = installDeferredMultiApi();
    state.playbackPauseOffset = 0;
    const pending = ap.playAll();
    await waitFor(() => calls.handlers.size > 0 && calls.pending.size > 0, 'handler');
    const sid = calls.lastSynthesisId;
    await emitChunk(calls, sid, { startSec: 0, durSec: 2 });
    expect(state.isPlaying).to.equal(true);
    const vocals = ctxRef.starts.filter((x) => Math.abs(x.dur - 2) < 1e-6);
    expect(vocals[0].when).to.be.closeTo(LEAD, 1e-6);
    expect(vocals[0].offset).to.equal(0);
    resolveCall(calls, sid, 20);
    await pending;
    ap.stopPlayback();
  });
});
