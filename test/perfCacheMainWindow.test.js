'use strict';
/**
 * 主窗口播放管线去重（性能）—— 行为等价的回归网。
 *
 * 这次优化的全部内容都是"同一份输入只算一遍"，因此测试要钉死的是**等价性**，
 * 而不是"变快了":
 *   1. 签名串必须与优化前逐字符一致（下面照抄了改动前的 computeFragmentSignature
 *      作为黄金实现，对一组含边界情况的工程逐条比对）；
 *   2. 预处理缓存必须在任何一个输入变化时失效 —— 包括**原地修改**的
 *      音符/音高曲线/后处理（这正是"不能按对象引用做键"的原因）；
 *   3. 播放用 AudioBuffer 缓存必须在源 PCM 换掉、或 AudioContext 重建后失效，
 *      否则会拿一份不可用/过期的 buffer 去 schedule。
 *
 * 缓存本身省掉了多少次调用由 getFragmentPrepCacheStats() 的命中计数验证。
 */
const { expect } = require('chai');

const sig = require('../src/renderer/audioSignature.js');
const { state, trackManager } = require('../src/renderer/state.js');
const {
  startSharedPlayback,
  stopPlayback,
  resetPlaybackForProject,
} = require('../src/renderer/audioPlayback.js');
const { clearTrackGains, registerTrackGain, getOrCreateTrackGain } = require('../src/renderer/trackGainMixer.js');
const { computeActiveClippedNotes } = require('../src/shared/activeNotes.js');
const { hashNumberArray } = require('../src/shared/hashSignature.js');
const { buildFragmentPitchCurveF0 } = require('../src/renderer/f0Utils.js');
const { buildMelPostprocessPayload } = require('../src/shared/postprocessCurves.js');
const { fragmentPitchMode, hasF0PostprocessEffect } = require('../src/shared/pitchControl.js');
const { SAMPLE_RATE, SVS_HOP_SIZE } = require('../src/renderer/constants.js');

const BPM = 120;

// ---------------------------------------------------------------------------
// 黄金实现：改动前 audioSignature.computeFragmentSignature 的原样逻辑。
// 它只依赖当前模块仍然导出的那些纯函数，因此可以独立复算一遍用于比对。
// ---------------------------------------------------------------------------
function legacyFragmentSignature(fragment, singer, bpm) {
  if (!fragment) return 'nofrag';
  const notes = computeActiveClippedNotes(fragment, fragment.notes || []);
  const notesHash = sig.hashNotes(notes);

  const pitchMode = fragmentPitchMode(fragment, hasF0PostprocessEffect);
  let f0Hash = 0;
  if (notes.length > 0 && pitchMode !== 'score') {
    try {
      const f0 = buildFragmentPitchCurveF0(fragment, notes, bpm);
      f0Hash = f0 ? hashNumberArray(f0) : 0;
    } catch (_e) {
      f0Hash = -1;
    }
  }

  let ppKey = 'off';
  try {
    const mp = buildMelPostprocessPayload(fragment.postprocess || null, notes, bpm, SAMPLE_RATE, SVS_HOP_SIZE);
    if (mp) {
      ppKey = [
        mp.frames || 0,
        Number.isFinite(Number(mp.startBeat)) ? Number(mp.startBeat).toFixed(4) : 'x',
        Number(mp.bpm) || 'x',
        hashNumberArray(mp.sigmaT || []),
        hashNumberArray(mp.sigmaF || []),
        hashNumberArray(mp.blend || []),
        hashNumberArray(mp.boundaries || []),
      ].join(':');
    }
  } catch (_e) {
    ppKey = 'err';
  }

  return [
    fragment.id || 'noid',
    singer ? sig.singerVoiceSignature(singer) : 'nos',
    fragment.startTime,
    fragment.duration,
    notesHash,
    pitchMode,
    f0Hash,
    ppKey,
  ].join('~');
}

function legacyProjectSignature({ fragments, singers, bpm, autoShift = false, inferenceOpts = null }) {
  const singerMap = new Map((singers || []).map((s) => [s.id, s]));
  const list = (fragments || [])
    .filter((f) => f && f.notes && f.notes.length > 0)
    .filter((f) => singerMap.get(f.singerId)?.type !== 'accompaniment')
    .toSorted((a, b) => (a.startTime - b.startTime) || String(a.id).localeCompare(String(b.id)));
  const parts = [String(bpm), legacyOptionsKey(autoShift, inferenceOpts)];
  for (const f of list) parts.push(legacyFragmentSignature(f, singerMap.get(f.singerId) || null, bpm));
  return parts.join('|');
}

function legacyOptionsKey(autoShift, opts) {
  const o = opts || {};
  const keyframes = o.cfgScheduleKeyframes ? JSON.stringify(o.cfgScheduleKeyframes) : '';
  return [
    autoShift ? 1 : 0,
    o.nSteps ?? '',
    o.cfg ?? '',
    o.cfgRescale ?? '',
    o.diffStepChunk ? 1 : 0,
    o.diffStepChunkFrames ?? '',
    o.diffStepOverlapFrames ?? '',
    o.cfgScheduleMode ?? '',
    o.cfgStrengthStart ?? '',
    keyframes,
    o.dynamicThresholdEnabled ? 1 : 0,
    o.dynamicThresholdPercentile ?? '',
    o.modelPrecision ?? '',
  ].join(',');
}

/**
 * 覆盖所有"进签名的字段"的工程样本：手绘曲线（含锚点强度/平滑）、自动层、
 * 颤音、音素调整、频谱后处理、未激活重叠音符、超出分片时长的尾巴、score 模式、
 * 乱的数组顺序、无 pitchCurve / 无 postprocess 的旧工程。
 */
function buildMatrix() {
  const singerA = {
    id: 'singer-a',
    backend: { type: 'sxs' },
    wavBuffer: new Uint8Array([1, 2, 3, 4, 5]),
    midiNotes: [{ start: 0, duration: 1, pitch: 60, lyric: 'a' }],
    f0Data: new Float64Array([220, 0, 233.08]),
    singerData: { text: 'a b', f0: '220.0 233.1', trimOffsetSec: 0.02 },
  };
  const singerB = {
    id: 'singer-b',
    backend: { type: 'plugin', pluginId: 'p1', kindId: 'k1', voiceId: 'v1', params: { b: 2, a: 1 } },
    wavBuffer: null,
    midiNotes: [],
    f0Data: null,
  };
  const accTrack = { id: 'acc', type: 'accompaniment', mime: 'audio/wav' };
  const singers = [singerA, singerB, accTrack];

  const curve = {
    enabled: true,
    anchorPoints: [
      { time: 0, value: 62, strength: 100, smoothness: 30 },
      { time: 2, value: 58, strength: 50, smoothness: 60 },
    ],
    brushSegments: [],
    auto: { enabled: false },
  };
  const postprocess = {
    smooth: { enabled: true, params: { medianWindow: 5, sgWindow: 7, sgOrder: 3, glideMs: 90, overshoot: 0 } },
    spectral: {
      enabled: true,
      params: {
        specBlend: { keyframes: [{ time: 0, value: 0.4 }, { time: 1.5, value: 0.9, smoothness: 50 }] },
        specSmoothT: { keyframes: [{ time: 0, value: 2 }] },
        specSmoothF: { keyframes: [{ time: 0, value: 0.5 }] },
      },
    },
  };

  return {
    singers,
    fragments: [
      {
        id: 'f-manual',
        singerId: 'singer-a',
        startTime: 0,
        duration: 4,
        pitchMode: 'manual',
        pitchCurve: curve,
        postprocess,
        notes: [
          { id: 'n1', start: 0, duration: 1, pitch: 60, lyric: 'a' },
          { id: 'n2', start: 1, duration: 1, pitch: 62, lyric: 'b' },
          // 与 n2 同区间（未激活）→ 被过滤掉，改动它不应改签名
          { id: 'n3', start: 1.2, duration: 0.5, pitch: 64, lyric: 'c' },
          { id: 'n4', start: 3.5, duration: 2, pitch: 67, lyric: 'd' }, // 超出分片时长 → 被裁剪
        ],
      },
      {
        id: 'f-vibrato',
        singerId: 'singer-a',
        startTime: 4,
        duration: 4,
        pitchMode: 'auto',
        pitchCurve: { enabled: true, anchorPoints: [], brushSegments: [], auto: { enabled: true } },
        postprocess: null,
        notes: [
          { id: 'v1', start: 0, duration: 2, pitch: 69, lyric: 'la', vibrato: { enabled: true, depth: 30, rate: 5.5, start: 0.2, length: 1, fadeIn: 0.3 } },
          {
            id: 'v2',
            start: 2,
            duration: 2,
            pitch: 71,
            lyric: 'li',
            phonemeAdjustments: [{ durationRatio: 1.2, offsetRatio: -0.1, volumePoints: [{ t: 0.5, v: 0.8 }] }],
          },
        ],
      },
      {
        id: 'f-score',
        singerId: 'singer-b',
        startTime: 2,
        duration: 8,
        pitchMode: 'score',
        pitchCurve: curve, // 显式 score：曲线内容被忽略，签名不该跟着变
        postprocess,
        notes: [{ id: 's1', start: 0, duration: 8, pitch: 55, lyric: 'o', noteType: 3, isSlur: true }],
      },
      {
        id: 'f-legacy',
        singerId: 'singer-b',
        startTime: 0.5,
        duration: 2,
        notes: [{ id: 'l1', start: 0, duration: 2, pitch: 48, lyric: 'u' }], // 无 pitchCurve / 无 postprocess
      },
      {
        id: 'f-acc',
        singerId: 'acc',
        startTime: 0,
        duration: 4,
        notes: [{ id: 'a1', start: 0, duration: 4, pitch: 60, lyric: 'x' }],
      },
      {
        id: 'f-empty',
        singerId: 'singer-a',
        startTime: 9,
        duration: 1,
        notes: [],
      },
    ],
  };
}

function optsOf(extra = {}) {
  return {
    modelPrecision: 'fp32',
    nSteps: 32,
    cfg: 3,
    cfgRescale: 0.75,
    diffStepChunk: true,
    diffStepChunkFrames: 500,
    diffStepOverlapFrames: 50,
    cfgScheduleMode: 'constant',
    cfgStrengthStart: null,
    cfgScheduleKeyframes: null,
    dynamicThresholdEnabled: false,
    dynamicThresholdPercentile: 0.995,
    ...extra,
  };
}

describe('主窗口播放去重 — 签名与"改动前实现"逐字符等价', () => {
  it('混合工程：手绘/自动/score/旧工程/伴奏/空分片 + 后处理，签名串完全相同', () => {
    const { fragments, singers } = buildMatrix();
    const expected = legacyProjectSignature({
      fragments, singers, bpm: BPM, autoShift: true, inferenceOpts: optsOf(),
    });
    const actual = sig.computeProjectSignature({
      fragments, singers, bpm: BPM, autoShift: true, inferenceOpts: optsOf(),
    });
    expect(actual).to.equal(expected);
  });

  it('未激活重叠音符 / 超出分片时长的尾巴：与旧实现一样不改变签名', () => {
    const { fragments, singers } = buildMatrix();
    const before = sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() });
    // 改隐藏音符（n3）与超出尾巴（n4）：clippedNotes 不变 → 签名必须不变
    fragments[0].notes[2].pitch = 72;
    fragments[0].notes[3].duration = 5;
    const after = sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() });
    expect(after).to.equal(before);
  });

  it('score 模式：曲线内容坏掉也不影响签名（旧实现压根不求值 F0）', () => {
    const { fragments, singers } = buildMatrix();
    const before = sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() });
    // 破坏 score 分片的曲线（不会抛错，但求值结果不同）：签名里 f0 一项必须仍是 0
    fragments[2].pitchCurve = { enabled: true, anchorPoints: [{ time: 0, value: 40 }], brushSegments: [] };
    const after = sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() });
    expect(after).to.equal(before);
  });

  it('音素调整 / 颤音 / 连音标记：签名随内容变化（确保缓存不会把变化吞掉）', () => {
    const { fragments, singers } = buildMatrix();
    const base = sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() });
    fragments[1].notes[1].phonemeAdjustments[0].durationRatio = 1.5;
    expect(sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() })).to.not.equal(base);
  });
});

describe('主窗口播放去重 — 预处理缓存的命中与失效', () => {
  it('同一份输入重复求签名：第二次全部命中缓存，字符串不变', () => {
    const { fragments, singers } = buildMatrix();
    const first = sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() });
    const s1 = sig.getFragmentPrepCacheStats();
    const second = sig.computeProjectSignature({ fragments, singers, bpm: BPM, inferenceOpts: optsOf() });
    const s2 = sig.getFragmentPrepCacheStats();

    expect(second).to.equal(first);
    // 第二次调用里的每个可缓存分片都命中（4 个有音符的非伴奏分片）
    expect(s2.hits - s1.hits).to.equal(4);
    expect(s2.misses).to.equal(s1.misses);
  });

  it('原地修改音符（不改数组引用）必须失效 —— 这是不能按引用做键的原因', () => {
    const { fragments } = buildMatrix();
    const frag = fragments[0];
    const notesRef = frag.notes;
    const key1 = sig.prepareFragmentForSynthesis(frag, BPM);
    frag.notes[0].pitch = 61; // 原地改
    expect(frag.notes).to.equal(notesRef);
    const key2 = sig.prepareFragmentForSynthesis(frag, BPM);
    expect(key2).to.not.equal(key1);
    expect(key2.notesHash).to.not.equal(key1.notesHash);
  });

  it('原地修改音高曲线 / 后处理 / 分片时长 / bpm 都必须失效', () => {
    const make = () => buildMatrix().fragments[0];
    const cases = [
      [(f) => { f.pitchCurve.anchorPoints[1].strength = 0; }, BPM],
      [(f) => { f.postprocess.spectral.params.specBlend.keyframes[0].value = 0.9; }, BPM],
      [(f) => { f.duration = 6; }, BPM],
      [(_f) => { /* 不改输入，只换 bpm */ }, 100],
    ];
    for (const [mutate, bpm] of cases) {
      const f = make();
      const before = sig.prepareFragmentForSynthesis(f, BPM);
      mutate(f);
      const after = sig.prepareFragmentForSynthesis(f, bpm);
      expect(after, '输入变了就必须重新求值').to.not.equal(before);
    }
  });

  it('预处理结果与直接调用真源函数逐值相等（不是另一份实现）', () => {
    const { fragments } = buildMatrix();
    for (const frag of fragments) {
      const prepared = sig.prepareFragmentForSynthesis(frag, BPM);
      const notes = computeActiveClippedNotes(frag, frag.notes || []);
      expect(prepared.clippedNotes).to.deep.equal(notes);
      expect(prepared.notesHash).to.equal(sig.hashNotes(notes));
      expect(prepared.pitchMode).to.equal(fragmentPitchMode(frag, hasF0PostprocessEffect));

      const f0 = notes.length > 0 ? buildFragmentPitchCurveF0(frag, notes, BPM) : null;
      if (prepared.f0Error) {
        expect(prepared.pitchCurveF0).to.equal(null);
      } else if (f0) {
        expect(Array.from(prepared.pitchCurveF0)).to.deep.equal(Array.from(f0));
      } else {
        expect(prepared.pitchCurveF0).to.equal(null);
      }

      const mel = buildMelPostprocessPayload(frag.postprocess || null, notes, BPM, SAMPLE_RATE, SVS_HOP_SIZE);
      if (!mel) {
        expect(prepared.melPostprocess).to.equal(null);
      } else {
        expect(prepared.melPostprocess.frames).to.equal(mel.frames);
        expect(Array.from(prepared.melPostprocess.sigmaT)).to.deep.equal(Array.from(mel.sigmaT));
        expect(Array.from(prepared.melPostprocess.sigmaF)).to.deep.equal(Array.from(mel.sigmaF));
        expect(Array.from(prepared.melPostprocess.blend)).to.deep.equal(Array.from(mel.blend));
        expect(Array.from(prepared.melPostprocess.boundaries)).to.deep.equal(Array.from(mel.boundaries));
      }
    }
  });

  it('不可序列化的输入（循环引用）不缓存，但仍返回正确结果', () => {
    const frag = buildMatrix().fragments[0];
    frag.pitchCurve = { enabled: true, anchorPoints: [], brushSegments: [] };
    frag.postprocess = { cyclic: null };
    frag.postprocess.cyclic = frag.postprocess;
    const before = sig.getFragmentPrepCacheStats().size;
    const a = sig.prepareFragmentForSynthesis(frag, BPM);
    const after = sig.getFragmentPrepCacheStats().size;
    expect(after).to.equal(before); // 没进缓存
    expect(a.notesHash).to.equal(sig.hashNotes(computeActiveClippedNotes(frag, frag.notes)));
  });
});

// ---------------------------------------------------------------------------
// 播放用 AudioBuffer 缓存
// ---------------------------------------------------------------------------
function installRecordingAudioContext() {
  const created = { sources: [], buffers: [], contexts: 0 };
  class FakeBuffer {
    constructor(ch, len, rate) {
      this.numberOfChannels = ch;
      this.length = len;
      this.sampleRate = rate;
      this.duration = len / rate;
      this._data = Array.from({ length: ch }, () => new Float32Array(len));
      created.buffers.push(this);
    }
    getChannelData(i) { return this._data[i]; }
  }
  class FakeGain {
    constructor() {
      this.gain = { value: 1, cancelScheduledValues() {}, setTargetAtTime(v) { this.value = v; } };
      this.context = ctx;
    }
    connect(dest) { return dest; }
    disconnect() {}
  }
  class FakeSource {
    constructor() {
      this.onended = null;
      this.buffer = null;
      this.startArgs = null;
      created.sources.push(this);
    }
    connect(dest) { return dest; }
    start(when, offset, dur) { this.startArgs = { when, offset: offset || 0, dur }; }
    stop() {}
  }
  const ctx = {
    state: 'running',
    currentTime: 0,
    sampleRate: SAMPLE_RATE,
    destination: { id: 'destination' },
    outputLatency: 0,
    baseLatency: 0,
    createGain() { return new FakeGain(); },
    createBuffer(ch, len, rate) { return new FakeBuffer(ch, len, rate); },
    createBufferSource() { return new FakeSource(); },
    resume() { return Promise.resolve(); },
  };
  created.contexts++;
  global.window.AudioContext = function () { return ctx; };
  global.AudioContext = global.window.AudioContext;
  state.audioContext = null;
  state.gainNode = null;
  return created;
}

describe('主窗口播放去重 — AudioBuffer 复用', () => {
  let created;

  before(() => {
    if (!global.requestAnimationFrame) {
      global.requestAnimationFrame = (cb) => global.window.requestAnimationFrame(cb);
      global.cancelAnimationFrame = (id) => global.window.cancelAnimationFrame(id);
    }
  });

  beforeEach(() => {
    created = installRecordingAudioContext();
    clearTrackGains();
    trackManager.clearAll();
    state.project = { bpm: BPM };
    state.isPlaying = false;
    state.playbackPauseOffset = 0;
    state.playheadRaf = null;
    state.trackSources = [];
    state.streamingSources = [];
    state.currentAudioData = null;
    state.currentAudioSignature = null;
    state.currentAudioChannels = null;
    state.currentAudioBuffer = null;
    state.trackSegments = [];
    state.trackSegmentsReady = false;
    global.window.electronAPI = { audioStop: async () => ({ success: true }) };
  });

  afterEach(() => {
    stopPlayback();
    clearTrackGains();
    resetPlaybackForProject();
  });

  it('同一份分轨 PCM：暂停后重新起播不再重建 AudioBuffer', () => {
    const track = trackManager.addSinger({ name: 's1', type: 'singer' });
    const audio = new Float32Array(24000);
    audio[10] = 0.5;
    state.trackSegments = [{ trackId: track.id, startSample: 0, audio }];
    state.trackSegmentsReady = true;
    state.currentAudioData = new Float32Array(24000);

    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(1);
    const buffer = created.buffers[0];
    expect(buffer.getChannelData(0)[10]).to.equal(0.5);

    // 暂停 → 再播：stopAudioSource 会重走一遍，但 PCM 没变 → 复用同一个 buffer
    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(1);
    expect(created.sources[created.sources.length - 1].buffer).to.equal(buffer);
  });

  it('分轨 PCM 被换掉（新一轮合成）→ 缓存失效，按新内容重建', () => {
    const track = trackManager.addSinger({ name: 's1', type: 'singer' });
    state.trackSegments = [{ trackId: track.id, startSample: 0, audio: new Float32Array(24000) }];
    state.trackSegmentsReady = true;
    state.currentAudioData = new Float32Array(24000);
    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(1);

    const fresh = new Float32Array(24000);
    fresh[7] = 0.25;
    state.trackSegments = [{ trackId: track.id, startSample: 0, audio: fresh }];
    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(2);
    expect(created.buffers[1].getChannelData(0)[7]).to.equal(0.25);
  });

  it('AudioContext 重建后不复用旧 buffer（旧 buffer 属于已关闭的 context）', () => {
    state.currentAudioChannels = [new Float32Array(24000)];
    state.currentAudioData = new Float32Array(24000);
    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(1);

    // 模拟设备重建：新 context 对象（旧 ctx 已关闭）
    created = installRecordingAudioContext();
    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(1);
  });

  it('整段混音（无分轨）同样复用：暂停恢复只建一次 buffer', () => {
    const left = new Float32Array(24000);
    left[3] = 0.75;
    state.currentAudioChannels = [left, new Float32Array(24000)];
    state.currentAudioData = left;
    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(1);
    expect(created.buffers[0].numberOfChannels).to.equal(2);
    expect(created.buffers[0].getChannelData(0)[3]).to.equal(0.75);

    startSharedPlayback(0);
    expect(created.buffers.length).to.equal(1);
  });
});

describe('主窗口播放去重 — 轨道增益的初始可听性按需求值', () => {
  beforeEach(() => { clearTrackGains(); });
  afterEach(() => { clearTrackGains(); });

  it('节点已存在时完全不调用可听性求值函数（流式 chunk 每一块都走这条路）', () => {
    const node = { gain: { value: 1 }, connect() { return this; }, context: { currentTime: 0 } };
    registerTrackGain('t1', node, 1, true);
    let calls = 0;
    const got = getOrCreateTrackGain('t1', () => { throw new Error('不应创建新节点'); }, 1, () => {
      calls++;
      return false;
    });
    expect(got).to.equal(node);
    expect(calls).to.equal(0);
  });

  it('真的需要建节点时才求值，并用它的结果写初值（静音轨不漏音）', () => {
    let calls = 0;
    let node = null;
    const got = getOrCreateTrackGain('t2', () => {
      node = { gain: { value: 1 }, connect() { return this; }, context: { currentTime: 0 } };
      return node;
    }, 1, () => {
      calls++;
      return false;
    });
    expect(got).to.equal(node);
    expect(calls).to.equal(1);
    expect(node.gain.value).to.equal(0);
  });

  it('惰性函数抛错时节点不会被创建（与"先算再建"的旧语义一致）', () => {
    let createdNode = false;
    expect(() => getOrCreateTrackGain('t3', () => {
      createdNode = true;
      return { gain: { value: 1 }, connect() { return this; } };
    }, 1, () => { throw new Error('audibility boom'); })).to.throw('audibility boom');
    expect(createdNode).to.equal(false);
  });
});
