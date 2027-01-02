/**
 * 主窗口「重新合成」（AI Retake）回归：
 *
 * 背景（用户报告）：点「重新合成」按钮没有效果——听不到新的一版，瞬间返回同一段音频。
 * 根因：renderer 的 `computePlaybackSignature()` 已经带上了 `retakeNonce`（所以渲染层
 * 不会复用 currentAudioData），但 `playAll()` 里逐字段构造的推理 options 漏掉了
 * `retakeNonce`，主进程的整轮/分块/mel 缓存键完全没变 → 直接命中旧缓存返回原音频。
 *
 * 本文件用假 IPC 驱动真实的 renderer/audioPlayback.js，断言两条合成路径
 * （流式 synthesizeMultiStreaming / 顺序 synthesizeSVS）下发的 options 都带
 * retakeNonce，且两次 Retake 的 nonce 不同（缓存键必须失配）。
 */
const { expect } = require('chai');

if (!global.requestAnimationFrame) {
  global.requestAnimationFrame = (cb) => global.window.requestAnimationFrame(cb);
  global.cancelAnimationFrame = (id) => global.window.cancelAnimationFrame(id);
}
global.Node = global.window.Node;

const { state, dom, trackManager } = require('../src/renderer/state.js');
const { resynthesizePlayback, stopPlayback } = require('../src/renderer/audioPlayback.js');
const { setPreviewStatus } = require('../src/shared/previewStatus.js');
const { TRANSPORT, setTransport } = require('../src/renderer/transport.js');

/** jsdom 没有 WebAudio；只提供流式 chunk 排程用到的最小接口。 */
function installFakeAudioContext() {
  class FakeGain {
    constructor() { this.gain = { value: 1, setValueAtTime() {}, setTargetAtTime() {} }; }
    connect() { return this; }
    disconnect() {}
  }
  class FakeBuffer {
    constructor(length) { this.length = length; this.duration = length / 24000; this._data = new Float32Array(length); }
    getChannelData() { return this._data; }
  }
  class FakeSource {
    constructor() { this.onended = null; }
    connect() { return this; }
    start() {}
    stop() {}
  }
  class FakeCtx {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.sampleRate = 24000;
      this.destination = {};
      this.outputLatency = 0;
      this.baseLatency = 0;
    }
    createGain() { return new FakeGain(); }
    createBuffer(channels, length) { return new FakeBuffer(length); }
    createBufferSource() { return new FakeSource(); }
    suspend() { return Promise.resolve(); }
    resume() { return Promise.resolve(); }
  }
  global.window.AudioContext = function () { return new FakeCtx(); };
}

function installElectronApi(overrides = {}) {
  global.window.electronAPI = {
    cancelSVSSynthesis: async () => ({ success: true }),
    getSettings: async () => ({}),
    audioStop: async () => ({ success: true }),
    audioPlay: async () => ({ success: true }),
    onAudioEnded: () => () => {},
    initSVSPipeline: async () => ({ success: true }),
    onSVSProgress: () => () => {},
    onSVSLoadProgress: () => () => {},
    onSVSChunkAudio: () => () => {},
    synthesizeMultiStreaming: async () => new Float32Array(0),
    synthesizeSVS: async () => new Float32Array(0),
    ...overrides,
  };
}

function resetState() {
  trackManager.clearAll();
  state.isSynthesizing = false;
  state.synthesisCancelled = false;
  state.isPlaying = false;
  state.playbackPauseOffset = 0;
  state.currentAudioData = null;
  state.currentAudioSignature = null;
  state.currentAudioChannels = null;
  state.currentAudioBuffer = null;
  state.trackSegments = [];
  state.trackSegmentsReady = false;
  state.streamingSources = [];
  state.streamingFinished = false;
  state.playheadRaf = null;
  state.pipelineInitialized = true;
  state.pipelineInitPromise = null;
  state.audioSettings = {};
  state.audioContext = null;
  state.gainNode = null;
  state.useExclusiveMode = false;
  setPreviewStatus('idle');
  dom.autoShiftCheck = { checked: false };
}

function addOneFragment() {
  const singer = trackManager.addSinger({ id: 's-rt', type: 'singer' });
  trackManager.addFragment({
    id: 'f-rt',
    singerId: singer.id,
    startTime: 0,
    duration: 4,
    notes: [{ id: 'n-rt', start: 0, duration: 2, pitch: 60, lyric: 'a' }],
  });
}

describe('主窗口「重新合成」— retakeNonce 必须透传到主进程缓存键', () => {
  beforeEach(() => {
    resetState();
    setTransport(TRANSPORT.IDLE);
  });

  afterEach(() => {
    try { stopPlayback(); } catch (_) { /* ignore */ }
    resetState();
    setTransport(TRANSPORT.IDLE);
  });

  it('流式路径：synthesizeMultiStreaming 的分片 options 带 retakeNonce，两次 Retake 不同', async () => {
    let captured = null;
    let chunkCb = null;
    installElectronApi({
      getSettings: async () => ({ previewDiffStepChunkEnabled: true }),
      onSVSChunkAudio: (cb) => { chunkCb = cb; return () => {}; },
      synthesizeMultiStreaming: async (payload) => {
        captured = payload;
        const audio = new Float32Array(24000).fill(0.1);
        if (chunkCb) {
          await chunkCb({
            audio, sampleOffset: 0, sampleEnd: audio.length,
            trackId: 's-rt', streamKey: 'default', streamLast: true, isLast: true,
          });
        }
        return { audio, segments: [{ trackId: 's-rt', startSample: 0, audio }] };
      },
    });
    addOneFragment();
    installFakeAudioContext();

    await resynthesizePlayback();
    stopPlayback();
    expect(captured, '流式路径应调用 synthesizeMultiStreaming').to.be.ok;
    const nonce1 = captured.fragments[0].options.retakeNonce;
    expect(nonce1, '分片 options 必须携带 retakeNonce，否则主进程命中旧缓存').to.be.a('number').and.greaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await resynthesizePlayback();
    stopPlayback();
    const nonce2 = captured.fragments[0].options.retakeNonce;
    expect(nonce2, '每次 Retake 都必须换新 nonce，让缓存键失配').to.be.a('number').and.greaterThan(nonce1);
  });

  it('顺序路径：synthesizeSVS 的 options 带 retakeNonce', async () => {
    let captured = null;
    installElectronApi({
      getSettings: async () => ({ previewDiffStepChunkEnabled: false, audioOutputMode: 'exclusive', modelPrecision: 'fp32' }),
      synthesizeSVS: async (payload) => {
        captured = payload;
        return new Float32Array(24000).fill(0.1);
      },
    });
    addOneFragment();

    await resynthesizePlayback();
    stopPlayback();
    expect(captured, '顺序路径应调用 synthesizeSVS').to.be.ok;
    expect(captured.options.retakeNonce, '顺序路径 options 必须携带 retakeNonce').to.be.a('number').and.greaterThan(0);
  });
});
