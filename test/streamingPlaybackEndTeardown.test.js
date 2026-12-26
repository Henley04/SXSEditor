'use strict';
/**
 * 流式播放自然结束的收尾契约（P1）与非法 bpm 的边界兜底（P2）。
 *
 * 背景：`startPlayheadAnimation()` 的"播放头越过内容末尾"兜底分支原本只调
 * `_finishNaturally()`。位置是对的，但绕过了 `_finishStreamingPlayback()` 的四件
 * 收尾工作 —— 清分轨/伴奏增益表、丢弃 `state.streamingSources`、复位
 * `_streamingVocalEndSec` / `_streamingAccEndSec`、`_scheduler.deactivate()`。
 * 由于 `_scheduler` 只在 `_createScheduler()` 里赋值、从不置回 null，而
 * `getPlaybackContentEndSeconds()` 只看 `_streamingActive` 决定是否计入流式前沿，
 * `_streamingActive` 一旦残留为 true，下一轮播放就会把上一首的 `bufferEndSec`
 * 当成内容末尾（播放头不收尾，或停在上一首歌的时长处），看门狗也会一直空转。
 *
 * 另外这条路径必须停在"统一内容末尾"（含长于人声的伴奏 outro），而不是人声末端。
 *
 * P2：`projectManager` 用 `obj.project.bpm ?? 120` 载入工程，`??` 不挡 0，
 * bpm=0 时节拍→秒换算得到 Infinity，结束判定永不成立。
 *
 * 测试策略：真跑一遍 `playAll()` 的分块流式路径（`synthesizeMultiStreaming` 用
 * 假 IPC 顶掉），手动泵 rAF 帧，断言收尾后的可观测状态。
 */
const { expect } = require('chai');
const sinon = require('sinon');

// jsdom 的 rAF 挂在 window 上；本文件把它换成手动泵帧的队列。
if (!global.requestAnimationFrame) {
  global.requestAnimationFrame = (cb) => global.window.requestAnimationFrame(cb);
  global.cancelAnimationFrame = (id) => global.window.cancelAnimationFrame(id);
}

const { state, dom, trackManager } = require('../src/renderer/state.js');
const { clearTrackGains, hasLiveTracks } = require('../src/renderer/trackGainMixer.js');
const { StreamingScheduler } = require('../src/shared/streamingScheduler.js');
const ap = require('../src/renderer/audioPlayback.js');
const { TRANSPORT, setTransport } = require('../src/renderer/transport.js');
const { resetFollowForTest } = require('../src/renderer/timelineRenderer.js');

const SR = 24000;

/** 手动泵帧的 rAF：返回队列，测试自己决定跑第几帧。 */
let savedFrameApi = null;
function installManualRaf() {
  const queue = [];
  const raf = (cb) => { queue.push(cb); return queue.length; };
  const caf = () => {};
  if (!savedFrameApi) {
    savedFrameApi = {
      globalRaf: global.requestAnimationFrame,
      globalCaf: global.cancelAnimationFrame,
      winRaf: global.window.requestAnimationFrame,
      winCaf: global.window.cancelAnimationFrame,
    };
  }
  global.requestAnimationFrame = raf;
  global.cancelAnimationFrame = caf;
  global.window.requestAnimationFrame = raf;
  global.window.cancelAnimationFrame = caf;
  return queue;
}

// 队列没人泵帧时，后续测试文件里的 requestAnimationFrame 回调会永久挂起。
function uninstallManualRaf() {
  if (!savedFrameApi) return;
  global.requestAnimationFrame = savedFrameApi.globalRaf;
  global.cancelAnimationFrame = savedFrameApi.globalCaf;
  global.window.requestAnimationFrame = savedFrameApi.winRaf;
  global.window.cancelAnimationFrame = savedFrameApi.winCaf;
  savedFrameApi = null;
}

/** 可控制 currentTime 的最小 WebAudio 替身。 */
function installFakeAudioContext() {
  const ctx = {
    state: 'running',
    currentTime: 0,
    sampleRate: SR,
    destination: {},
    outputLatency: 0,
    baseLatency: 0,
    createGain() {
      return {
        gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime(v) { this.value = v; }, setValueAtTime() {} },
        connect(dest) { return dest; },
        disconnect() {},
      };
    },
    createBuffer(channels, length, rate) {
      const data = new Float32Array(length);
      return {
        numberOfChannels: channels,
        length,
        sampleRate: rate || SR,
        duration: length / (rate || SR),
        getChannelData: () => data,
      };
    },
    createBufferSource() {
      return {
        buffer: null,
        onended: null,
        connect(dest) { return dest; },
        disconnect() {},
        start() {},
        stop() {},
      };
    },
    resume() { return Promise.resolve(); },
    suspend() { return Promise.resolve(); },
  };
  global.window.AudioContext = function () { return ctx; };
  global.AudioContext = global.window.AudioContext;
  state.audioContext = null;
  state.gainNode = null;
  return ctx;
}

/** 人声 0–2s（4 拍 @120bpm）+ 伴奏 0–6s：伴奏 outro 比人声长 4s。 */
function addVocalAndLongAccompaniment() {
  const singer = trackManager.addSinger({ id: 's-end', name: 's-end', type: 'singer' });
  trackManager.addFragment({
    id: 'f-end',
    singerId: singer.id,
    startTime: 0,
    duration: 4,
    notes: [{ id: 'n-end', start: 0, duration: 2, pitch: 60, lyric: 'a' }],
  });
  const acc = trackManager.addSinger({ id: 'acc-end', name: 'acc-end', type: 'accompaniment' });
  acc.audioChannels = [new Float32Array(SR * 6)];
  acc.audioSampleRate = SR;
  acc.accompanimentStartTime = 0;
  acc.accompanimentVolume = 1;
  return { singer, acc };
}

/**
 * 顶掉主进程：`synthesizeMultiStreaming` 先按 0–2s 推一个 isLast chunk（触发
 * 首 chunk 分支 → 建立播放基准、调度伴奏、启动 rAF），再返回整段混音。
 */
function installStreamingElectronApi(vocalSamples) {
  const calls = { chunks: 0 };
  global.window.electronAPI = {
    getSettings: async () => ({}),
    audioStop: async () => ({ success: true }),
    initSVSPipeline: async () => ({ success: true }),
    onSVSProgress: () => () => {},
    onSVSLoadProgress: () => () => {},
    onSVSChunkAudio: (cb) => { calls.handler = cb; return () => {}; },
    synthesizeMultiStreaming: async () => {
      calls.chunks++;
      await calls.handler({
        audio: new Float32Array(vocalSamples).fill(0.1),
        sampleOffset: 0,
        sampleEnd: vocalSamples,
        trackId: 's-end',
        streamKey: 'default',
        streamLast: true,
        isLast: true,
      });
      return {
        audio: new Float32Array(vocalSamples),
        segments: [{ trackId: 's-end', startSample: 0, audio: new Float32Array(vocalSamples) }],
      };
    },
  };
  return calls;
}

/**
 * 可延迟收尾的流式假 IPC：`emit()` 手动推一个 chunk，`resolve()` 才让推理返回。
 * 用来构造"推理还没完成、只交付了一部分"的中间态。
 */
function installDeferredStreamingApi(vocalSamples) {
  let handler = null;
  let resolveSynth = null;
  const synth = new Promise((r) => { resolveSynth = r; });
  global.window.electronAPI = {
    getSettings: async () => ({}),
    audioStop: async () => ({ success: true }),
    cancelSVSSynthesis: async () => ({ success: true }),
    initSVSPipeline: async () => ({ success: true }),
    onSVSProgress: () => () => {},
    onSVSLoadProgress: () => () => {},
    onSVSChunkAudio: (cb) => { handler = cb; return () => {}; },
    synthesizeMultiStreaming: () => synth,
  };
  let cursor = 0;
  return {
    handlerReady: () => !!handler,
    emit: async (samples, isLast = false) => {
      for (let i = 0; i < 500 && !handler; i++) await new Promise((r) => setTimeout(r, 1));
      await handler({
        audio: new Float32Array(samples).fill(0.1),
        sampleOffset: cursor,
        sampleEnd: cursor + samples,
        trackId: 's-end',
        streamKey: 'default',
        streamLast: isLast,
        isLast,
      });
      cursor += samples;
    },
    resolve: () => resolveSynth({
      audio: new Float32Array(vocalSamples),
      segments: [{ trackId: 's-end', startSample: 0, audio: new Float32Array(vocalSamples) }],
    }),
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
  state.currentAudioSource = null;
  state.trackSegments = [];
  state.trackSegmentsReady = false;
  state.streamingSources = [];
  state.streamingFinished = false;
  state.trackSources = [];
  state.playheadRaf = null;
  state.pipelineInitialized = true;
  state.pipelineInitPromise = null;
  state.audioSettings = {};
  state.audioContext = null;
  state.gainNode = null;
  state.useExclusiveMode = false;
  // P2 用例会把 bpm 改成 0：这里必须复位，否则用例之间互相污染（顺序依赖）。
  state.project = { bpm: 120, timeSignature: [4, 4] };
  dom.autoShiftCheck = { checked: false };
}

describe('流式播放自然结束的收尾与 bpm 兜底', () => {
  let queue;
  let ctx;
  let deactivateSpy;

  beforeEach(() => {
    resetState();
    setTransport(TRANSPORT.IDLE);
    clearTrackGains();
    queue = installManualRaf();
    ctx = installFakeAudioContext();
    // 每个用例都要重新挂钩：scheduler 实例由 playAll 内部创建，只能拦原型方法。
    deactivateSpy = sinon.spy(StreamingScheduler.prototype, 'deactivate');
  });

  afterEach(() => {
    try { ap.stopPlayback(); } catch (_) { /* ignore */ }
    sinon.restore();
    uninstallManualRaf();
    resetState();
    clearTrackGains();
    setTransport(TRANSPORT.IDLE);
    resetFollowForTest();
  });

  /** 跑一轮流式播放直到"推理完成、播放头仍在走"的状态。 */
  async function startStreamingSession() {
    addVocalAndLongAccompaniment();
    installStreamingElectronApi(SR * 2);
    await ap.playAll();
    // 首 chunk 已建立基准（playbackStartTime = ctx.currentTime + 0.05）
    expect(state.isPlaying, '流式播放应已启动').to.be.true;
    expect(hasLiveTracks(), '播放中分轨增益表必须非空').to.be.true;
    expect(state.streamingSources.length, '流式 source 应仍在册').to.be.greaterThan(0);
  }

  it('P1: 播放头越过统一末尾时走完整收尾（清增益表、丢 source、停看门狗）', async () => {
    await startStreamingSession();

    // 播到伴奏 outro 之后、但仍在旧代码 0.5s 容差窗口之内（内容末尾 6s，人声只
    // 到 2s）：这正是修复前后行为分岔的那一帧。
    ctx.currentTime = 6 + ap.STREAM_START_LEAD_SEC + 0.05;
    queue[queue.length - 1]();

    expect(state.isPlaying, '越过内容末尾应停止播放').to.be.false;
    expect(state.playbackPauseOffset, '应停在统一末尾 6s，不是人声末端 2s').to.be.closeTo(6, 0.01);
    expect(state.streamingSources.length, '收尾必须丢弃流式 source').to.equal(0);
    expect(hasLiveTracks(), '收尾必须清空分轨/伴奏增益表（否则滑块"有值但无声"）').to.be.false;
    expect(deactivateSpy.called, '收尾必须停用 scheduler（否则看门狗永久空转）').to.be.true;
    expect(getTransportStateForTest(), 'transport 应回到 IDLE').to.equal(TRANSPORT.IDLE);
  });

  it('P1: 收尾后不再把上一轮的流式前沿算进内容末尾', async () => {
    await startStreamingSession();
    ctx.currentTime = 6 + ap.STREAM_START_LEAD_SEC + 0.05;
    queue[queue.length - 1]();

    const afterEnd = ap.getPlaybackContentEndSeconds();
    // 人声 2s + 伴奏 6s → 统一末尾仍是 6s；若 _streamingActive 残留，这里会把
    // 上一轮的 bufferEndSec / _streamingAccEndSec 继续计入（值相同则更难发现，
    // 因此同时断言"改短工程后边界会跟着变"）。
    expect(afterEnd, '收尾后边界不应被流式前沿放大').to.be.closeTo(6, 0.01);

    trackManager.getSingers()
      .filter((s) => s.type === 'accompaniment')
      .forEach((s) => { s.audioChannels = [new Float32Array(SR * 3)]; });
    state.trackSegments = [{ trackId: 's-end', startSample: 0, audio: new Float32Array(SR * 2) }];
    state.trackSegmentsReady = true;
    state.currentAudioData = new Float32Array(SR * 2);
    expect(ap.getPlaybackContentEndSeconds(), '伴奏改短后边界必须跟着缩短')
      .to.be.closeTo(3, 0.01);
  });

  it('首块迟到：整体平移共享时间基准（不裁头、不与后续块重叠）', async () => {
    const ctx = installFakeAudioContext();
    // 记录所有 source.start(when, offset)
    const starts = [];
    const origCreate = ctx.createBufferSource.bind(ctx);
    ctx.createBufferSource = () => {
      const src = origCreate();
      const origStart = src.start.bind(src);
      src.start = (when, offset) => {
        starts.push({ when, offset: offset || 0, dur: src.buffer ? src.buffer.duration : 0 });
        origStart(when, offset);
      };
      return src;
    };

    addVocalAndLongAccompaniment();
    const api = installDeferredStreamingApi(SR * 2);

    // 在"基准已设定、首块尚未调度"的窗口里把墙钟推进 300ms，模拟主线程长任务。
    // 基准=now+0.12，推进 0.30 → 首块计划时刻已过 0.18s。
    const origAddSource = StreamingScheduler.prototype.addSource;
    let advanced = false;
    const stub = sinon.stub(StreamingScheduler.prototype, 'addSource').callsFake(function () {
      if (!advanced) {
        advanced = true;
        ctx.currentTime += 0.30;
      }
      return origAddSource.call(this);
    });

    const playPromise = ap.playAll();
    await api.handlerReady();
    await api.emit(SR);            // 首块：0–1s
    await api.emit(SR, true);      // 次块：1–2s
    await api.resolve();
    await playPromise;
    stub.restore();

    // 只取人声 chunk（1s），伴奏是 6s
    const vocals = starts.filter((x) => Math.abs(x.dur - 1) < 1e-6);
    expect(vocals.length, '应有两块人声').to.be.at.least(2);
    // 首块必须从 offset 0 起播（不裁掉起振）
    expect(vocals[0].offset).to.be.closeTo(0, 1e-9);
    // 关键不变量：两块之间的间隔 = 一个 chunk 的时长（1s）。
    // 若只把 lateSec 置 0 而不平移基准，次块仍按旧基准 → 间隔会短 δ（重叠 δ）。
    expect(vocals[1].when - vocals[0].when).to.be.closeTo(1.0, 0.02);
  });

  it('P1: 推理未完成时，"已交付前沿"不是播放末尾——只有越过计划末端才收尾', async () => {
    // 40 拍 @120bpm = 20s 人声，但只交付前 2s，推理仍未返回。
    const singer = trackManager.addSinger({ id: 's-end', name: 's-end', type: 'singer' });
    trackManager.addFragment({
      id: 'f-end',
      singerId: singer.id,
      startTime: 0,
      duration: 40,
      notes: [{ id: 'n-end', start: 0, duration: 40, pitch: 60, lyric: 'a' }],
    });
    const api = installDeferredStreamingApi(SR * 20);
    const running = ap.playAll();
    await api.emit(SR * 2, false);
    expect(state.isPlaying, '流式播放已启动').to.be.true;

    // 越过已交付前沿（2s）但仍在计划末端（20s）之前：必须走 underrun 等待，
    // 绝不能收尾——否则推理一慢，播放在中途就"结束"了（删掉那条 +0.5s 容差之后，
    // 这条不变量全靠"内容末尾取计划末端"来保证）。
    ctx.currentTime = 3.0;
    queue[queue.length - 1]();
    expect(state.streamingFinished, '已交付前沿不是播放末尾').to.be.false;
    expect(state.isPlaying, '越过已交付前沿仍在播放').to.be.true;
    expect(ap.getPlaybackContentEndSeconds(), '内容末尾 = 计划人声末端 20s').to.be.closeTo(20, 0.05);

    api.resolve();
    await running;
  });

  it('P1: Stop 必须丢掉尚未成形的流式前沿', async () => {
    // 40 拍 = 20s 人声，流式会话刚建立、首 chunk 还没发声。pause/stop/seek 的
    // 清理块原本都写在 `streamingSources.length > 0` 里面，于是 _streamingActive
    // 与 _streamingVocalEndSec 原样残留；而 getPlaybackContentEndSeconds() 只看
    // _streamingActive 决定是否计入流式末端，内容末尾会被一轮从未出声的会话抬到
    // 20s —— seek 上限、结束判定、MCP playback.get 的 duration 全都跟着错。
    const singer = trackManager.addSinger({ id: 's-end', name: 's-end', type: 'singer' });
    trackManager.addFragment({
      id: 'f-end',
      singerId: singer.id,
      startTime: 0,
      duration: 40,
      notes: [{ id: 'n-end', start: 0, duration: 40, pitch: 60, lyric: 'a' }],
    });
    const api = installDeferredStreamingApi(SR * 20);
    const running = ap.playAll();
    for (let i = 0; i < 1500 && !api.handlerReady(); i++) await new Promise((r) => setTimeout(r, 1));
    expect(ap.getPlaybackContentEndSeconds(), '停止前应已计入本轮计划末端').to.be.closeTo(20, 0.05);

    ap.stopPlayback();
    expect(ap.getPlaybackContentEndSeconds(), 'Stop 必须丢掉未成形的流式前沿')
      .to.be.closeTo(0, 0.01);

    api.resolve();
    await running;
    expect(ap.getPlaybackContentEndSeconds(), '被取消的会话不得把前沿捡回来')
      .to.be.closeTo(0, 0.01);
  });

  it('P1: 顺序合成路径不得继承上一轮流式会话的前沿（playAll 起点的复位）', async () => {
    // 完整走一遍用户路径：长工程流式播放 → Stop → 换成 2 拍（=1s）的短工程、
    // 关闭分块重播。顺序合成路径自己不建 scheduler，只能靠 playAll 起点的复位
    // 丢弃上一轮的流式末端。
    const singer = trackManager.addSinger({ id: 's-end', name: 's-end', type: 'singer' });
    trackManager.addFragment({
      id: 'f-end',
      singerId: singer.id,
      startTime: 0,
      duration: 40,
      notes: [{ id: 'n-end', start: 0, duration: 40, pitch: 60, lyric: 'a' }],
    });
    const api = installDeferredStreamingApi(SR * 20);
    const first = ap.playAll();
    await api.emit(SR * 2, false);
    expect(ap.getPlaybackContentEndSeconds(), '第一轮内容末尾 20s').to.be.closeTo(20, 0.05);
    ap.stopPlayback();
    api.resolve();
    await first;

    trackManager.clearAll();
    const s2 = trackManager.addSinger({ id: 's-seq', name: 's-seq', type: 'singer' });
    trackManager.addFragment({
      id: 'f-seq',
      singerId: s2.id,
      startTime: 0,
      duration: 2,
      notes: [{ id: 'n-seq', start: 0, duration: 2, pitch: 60, lyric: 'a' }],
    });
    global.window.electronAPI.getSettings = async () => ({ previewDiffStepChunkEnabled: false });
    global.window.electronAPI.synthesizeSVS = async () => new Float32Array(SR * 1).fill(0.1);
    state.playbackPauseOffset = 0;
    await ap.playAll();
    expect(ap.getPlaybackContentEndSeconds(), '顺序路径必须丢弃上一首的流式前沿')
      .to.be.closeTo(1, 0.05);
  });

  it('playAll 将 VOL 快照发给流式混音，顺序播放在首音符补零后施加相同包络', async () => {
    const singer = trackManager.addSinger({ id: 's-end', type: 'singer' });
    const volume = { keyframes: [{ time: 0, value: 0, smoothness: 50 }, { time: 2, value: 1 }] };
    trackManager.addFragment({
      id: 'vol', singerId: singer.id, startTime: 2, duration: 2, envelopes: { volume },
      notes: [{ id: 'n', start: 0.5, duration: 1, pitch: 60, lyric: 'a' }],
    });
    installStreamingElectronApi(SR * 2);
    const stream = sinon.spy(global.window.electronAPI, 'synthesizeMultiStreaming');
    await ap.playAll();
    const [request] = stream.firstCall.args[0].fragments;
    expect(request.volumeEnvelope.keyframes[0]).to.deep.equal(volume.keyframes[0]);
    expect(request.volumeEnvelope.keyframes[0]).not.to.equal(volume.keyframes[0]);
    expect(request.options).not.to.have.property('volumeEnvelope');
    ap.stopPlayback();

    const raw = new Float32Array(SR / 2).fill(0.5);
    global.window.electronAPI.getSettings = async () => ({ previewDiffStepChunkEnabled: false });
    global.window.electronAPI.synthesizeSVS = async () => raw;
    await ap.playAll();
    expect(state.currentAudioData[30000]).to.be.closeTo(0.5 * 0.203125, 1e-6);
    expect(state.trackSegments[0].audio[6000]).to.equal(state.currentAudioData[30000]);
    expect(raw[0]).to.equal(0.5);
  });

  it('P2: bpm=0 的工程（文件可写入）内容末尾仍为有限值且能正常收尾', async () => {
    state.project = { bpm: 0 };
    addVocalAndLongAccompaniment();
    installStreamingElectronApi(SR * 2);
    await ap.playAll();

    const end = ap.getPlaybackContentEndSeconds();
    expect(Number.isFinite(end), '非法 bpm 不得把内容末尾变成 Infinity').to.be.true;
    expect(end, 'bpm 兜底为 120 → 4 拍人声 = 2s，伴奏 outro 6s').to.be.closeTo(6, 0.01);

    ctx.currentTime = 6 + ap.STREAM_START_LEAD_SEC + 0.05;
    queue[queue.length - 1]();
    expect(state.isPlaying, 'bpm=0 时播放头也必须能收尾').to.be.false;
  });
});

function getTransportStateForTest() {
  // 单独 require 以避免顶部循环依赖噪音
  return require('../src/renderer/transport.js').getTransportState();
}
