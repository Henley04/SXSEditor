/**
 * 分片编辑器性能优化（消除重复计算）的回归网。
 *
 * 本文件钉住的都是"缓存不能改变语义"这条底线，而不是"缓存命中得快"：
 *   1. getClippedNotes()（canvasRenderer）记忆化后，结果必须与共享真源
 *      shared/activeNotes.computeActiveClippedNotes 逐音符等价 —— 包括**原地**
 *      改 start/duration/pitch 却不 bump notesVersion 的拖拽路径；
 *   2. 跨越分片末端的音符是被 clipNotesToDuration 浅拷贝的，浅拷贝会把 lyric
 *      等字段冻结在拷贝那一刻，缓存必须能察觉"被拷贝后又改了歌词"；
 *   3. buildPitchCurveF0Data() 的 postprocess:false / true 两个变体各自记忆化、
 *      互不串味，且原地改音符内容后立即重算；
 *   4. computeFragmentAudioSignature() 的四个分量缓存（F0 数组 / WAV 缓冲 /
 *      后处理曲线 / 歌手 prompt）在输入变化时必须照旧让签名变 —— 否则
 *      "改了内容却播旧音频 / 不触发自动推理"会静默复发。
 */
const { expect } = require('chai');

// 与 test/fragmentCacheKeyParity.test.js 相同的最小 DOM 面：
// audioPlayback 读 #autoShiftCheck，canvasRenderer 在模块加载期取 canvas 上下文。
if (!global.window) {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost' });
  global.window = dom.window;
  global.document = dom.window.document;
}
if (!document.getElementById('autoShiftCheck')) {
  const el = document.createElement('input');
  el.type = 'checkbox';
  el.id = 'autoShiftCheck';
  document.body.appendChild(el);
}
for (const id of ['piano-roll', 'piano-keys', 'param-roll', 'velocity-roll', 'pitch-roll']) {
  if (!document.getElementById(id)) {
    const c = document.createElement('canvas');
    c.id = id;
    document.body.appendChild(c);
  }
}

const state = require('../src/fragmentEditor/state.js');
const cr = require('../src/fragmentEditor/canvasRenderer.js');
const { computeFragmentAudioSignature } = require('../src/fragmentEditor/audioPlayback.js');
const { computeActiveClippedNotes } = require('../src/shared/activeNotes.js');
const { createDefaultPostprocessState } = require('../src/fragmentEditor/postprocessParams.js');

// 本文件会把 fragmentEditor 的全局状态写到「有音符 + 有限时长」的样子。
// 后续用例（pitchCurveBisect 等）只重置音符/曲线，不重置当前分片；留着
// duration=8 会让 getClippedNotes 把 60 拍长的随机音符裁掉，二分参考实现
// 与真实实现从此对不上。整文件跑完把分片时长清零（0 = 不裁剪）。
after(() => {
  state.setNotes([]);
  state.setPitchCurve({ enabled: true, anchorPoints: [], brushSegments: [] });
  state.setCurrentFragment({ id: 'perf-cleanup', duration: 0 });
  cr.invalidateNoteAnalysisCache();
});

/** 用"id@start+duration"把结果压成可比对的一行，顺带把顺序固定住。 */
function fingerprint(notes) {
  return notes.map((n) => `${n.id}@${n.start}+${n.duration}`).join(',');
}

function freshClipped(notes) {
  return computeActiveClippedNotes(state.getCurrentFragment(), notes);
}

beforeEach(() => {
  state.setSampleRate(24000);
  state.setCurrentProject({ bpm: 120 });
  state.setCurrentFragment({ id: 'frag-perf', duration: 8, singerId: 's1' });
  state.setPitchCurve({ enabled: true, anchorPoints: [], brushSegments: [] });
  state.setPostprocess(createDefaultPostprocessState());
  state.setWavFileBuffer(null);
  state.setSingerAnnotation(null);
  state.setNotes([]);
  state.invalidatePitchCurveCache();
  cr.invalidateNoteAnalysisCache();
});

describe('getClippedNotes 记忆化后语义不变', () => {
  it('inactive 过滤 + 裁剪 + 排序与共享真源逐音符等价', () => {
    const notes = [
      { id: 1, start: 0, duration: 2, pitch: 60, lyric: 'a' },
      // 与 1 时间重叠（跨音高）→ 未激活被过滤掉
      { id: 2, start: 1, duration: 2, pitch: 62, lyric: 'b' },
      { id: 3, start: 5, duration: 1, pitch: 64, lyric: 'c' },
    ];
    state.setNotes(notes);
    const got = cr.getClippedNotes();
    expect(fingerprint(got)).to.equal(fingerprint(freshClipped(notes)));
    expect(got.map((n) => n.id)).to.deep.equal([1, 3]);
  });

  it('原地改 start（拖拽路径，不 bump notesVersion）后结果立即跟上', () => {
    const notes = [
      { id: 1, start: 0, duration: 2, pitch: 60, lyric: 'a' },
      { id: 2, start: 4, duration: 2, pitch: 62, lyric: 'b' },
    ];
    state.setNotes(notes);
    expect(cr.getClippedNotes().map((n) => n.id)).to.deep.equal([1, 2]);

    // 只改字段、不碰版本号：这正是 eventHandlers.applyNoteDrag 每帧做的事
    notes[0].start = 6;
    const after = cr.getClippedNotes();
    expect(fingerprint(after)).to.equal(fingerprint(freshClipped(notes)));
    expect(after.map((n) => n.id), '排序必须跟着 start 变').to.deep.equal([2, 1]);
  });

  it('跨越分片末端的浅拷贝跟着源音符其余字段一起更新', () => {
    state.setCurrentFragment({ id: 'frag-perf', duration: 4, singerId: 's1' });
    const notes = [{ id: 1, start: 3, duration: 3, pitch: 60, lyric: 'a' }];
    state.setNotes(notes);
    const first = cr.getClippedNotes();
    expect(first[0].duration, '越界音符被裁剪到分片末端').to.be.closeTo(1, 1e-9);

    // 浅拷贝冻结了 lyric；只改几何指纹察觉不到这一笔，必须靠"整条音符进键"
    notes[0].lyric = 'zz';
    const second = cr.getClippedNotes();
    expect(second[0].duration).to.be.closeTo(1, 1e-9);
    expect(second[0].lyric).to.equal('zz');
  });

  it('内容未变时命中同一条数组；setNotes 换成等价的新对象后必须重算', () => {
    const notes = [
      { id: 1, start: 0, duration: 2, pitch: 60, lyric: 'a' },
      { id: 2, start: 2, duration: 2, pitch: 62, lyric: 'b' },
    ];
    state.setNotes(notes);
    const first = cr.getClippedNotes();
    expect(cr.getClippedNotes()).to.equal(first);

    // 同内容、同 id、同位置，但是另一批对象（分片重新载入就是这个形态）
    const cloned = notes.map((n) => ({ ...n }));
    state.setNotes(cloned);
    const second = cr.getClippedNotes();
    expect(second).to.not.equal(first);
    expect(fingerprint(second)).to.equal(fingerprint(first));
    expect(second[0]).to.not.equal(first[0], '不许把上一批元素留在结果里');
  });
});

describe('buildPitchCurveF0Data 记忆化：两种变体各记各的', () => {
  const NOTES = [
    { id: 1, start: 0, duration: 4, pitch: 60, lyric: 'a' },
    { id: 2, start: 4, duration: 4, pitch: 62, lyric: 'b' },
  ];

  it('postprocess:false / true 分开命中，且互不串味', () => {
    state.setPitchCurve({
      enabled: true,
      anchorPoints: [{ time: 0, pitch: 62, strength: 100, smoothness: 0 }],
      brushSegments: [],
    });
    state.invalidatePitchCurveCache();
    state.setNotes(NOTES);

    const raw1 = cr.buildPitchCurveF0Data({ postprocess: false });
    const pp1 = cr.buildPitchCurveF0Data();
    expect(raw1).to.be.instanceOf(Float32Array);
    expect(pp1).to.be.instanceOf(Float32Array);
    expect(raw1).to.not.equal(pp1);
    expect(raw1.length).to.equal(pp1.length);

    expect(cr.buildPitchCurveF0Data({ postprocess: false })).to.equal(raw1);
    expect(cr.buildPitchCurveF0Data()).to.equal(pp1);
  });

  it('原地改音符 pitch（不 bump 版本）后 F0 内容立即变化', () => {
    // vibrato.enabled 让"有信息量的曲线内容"成立，同时没有手绘锚点，
    // 于是逐帧音高直接取 note.pitch，能验证缓存没有回到旧值。
    const notes = [{
      id: 1, start: 0, duration: 4, pitch: 60, lyric: 'a',
      vibrato: { enabled: true, depth: 0, rate: 5, start: 0.2, length: 0.6, fadeIn: 0.2 },
    }];
    state.setNotes(notes);
    state.invalidatePitchCurveCache();

    const a = cr.buildPitchCurveF0Data({ postprocess: false });
    expect(a).to.not.equal(null);
    expect(a[0]).to.be.closeTo(440 * Math.pow(2, (60 - 69) / 12), 1);

    notes[0].pitch = 72;
    const b = cr.buildPitchCurveF0Data({ postprocess: false });
    expect(b).to.not.equal(a);
    expect(b[0]).to.be.closeTo(440 * Math.pow(2, (72 - 69) / 12), 1);
  });

  it('音色（后处理）版本只让"带后处理"的变体重算', () => {
    const pp = createDefaultPostprocessState();
    pp.defaults.f0Median = 3; // 让 F0 后处理确实参与求值
    state.setPostprocess(pp);
    state.setPitchCurve({
      enabled: true,
      anchorPoints: [{ time: 0, pitch: 62, strength: 100, smoothness: 0 }],
      brushSegments: [],
    });
    state.invalidatePitchCurveCache();
    state.setNotes(NOTES);

    const rawA = cr.buildPitchCurveF0Data({ postprocess: false });
    const ppA = cr.buildPitchCurveF0Data();
    state.invalidateTimbreCache();
    const rawB = cr.buildPitchCurveF0Data({ postprocess: false });
    const ppB = cr.buildPitchCurveF0Data();

    expect(rawB, '后处理不参与的变体不该被音色版本连带失效').to.equal(rawA);
    expect(ppB, '后处理参与的变体必须重算').to.not.equal(ppA);
  });
});

describe('computeFragmentAudioSignature 的分量缓存不得让"内容变了签名不变"', () => {
  const NOTES = [
    { id: 1, start: 0, duration: 4, pitch: 60, lyric: 'la' },
    { id: 2, start: 4, duration: 4, pitch: 62, lyric: 'la' },
  ];

  function seedSignatureScene() {
    state.setPipelineInitialized(true);
    state.setTrackBackend({ type: 'sxs' });
    state.setFragmentAudioSettings({ modelPrecision: 'fp32', previewSampler: 'euler' });
    state.setCurrentProject({ bpm: 120 });
    state.setCurrentFragment({ id: 'frag1', duration: 8, singerId: 's1' });
    state.setWavFileBuffer(null);
    state.setSingerAnnotation(null);
    state.setPostprocess(createDefaultPostprocessState());
    state.setPitchCurve({
      enabled: true,
      anchorPoints: [
        { time: 0, pitch: 62, strength: 100, smoothness: 0 },
        { time: 8, pitch: 64, strength: 100, smoothness: 0 },
      ],
      brushSegments: [],
    });
    state.invalidatePitchCurveCache();
    state.setNotes(NOTES.map((n) => ({ ...n })));
  }

  it('相同输入重复调用签名稳定（缓存不能引入抖动）', () => {
    seedSignatureScene();
    const base = computeFragmentAudioSignature();
    expect(computeFragmentAudioSignature()).to.equal(base);
    expect(computeFragmentAudioSignature()).to.equal(base);
  });

  it('原地改歌词 / 音高（不 bump notesVersion）签名必须变', () => {
    seedSignatureScene();
    const base = computeFragmentAudioSignature();
    const notes = state.getNotes();
    notes[0].lyric = 'zz';
    const afterLyric = computeFragmentAudioSignature();
    expect(afterLyric, '改歌词必须重推').to.not.equal(base);
    notes[0].pitch = 67;
    expect(computeFragmentAudioSignature(), '改音高必须重推').to.not.equal(afterLyric);
  });

  it('参考 WAV：内容相同签名相同，内容不同必须变（含 ArrayBuffer 形态）', () => {
    seedSignatureScene();
    const without = computeFragmentAudioSignature();

    state.setWavFileBuffer(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const withA = computeFragmentAudioSignature();
    expect(withA).to.not.equal(without);

    // 新对象、同内容 → 只能靠内容哈希，签名必须一致
    state.setWavFileBuffer(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(computeFragmentAudioSignature()).to.equal(withA);

    // 换 ArrayBuffer 形态的同内容缓冲 → 仍然一致
    state.setWavFileBuffer(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
    expect(computeFragmentAudioSignature()).to.equal(withA);

    state.setWavFileBuffer(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 9]));
    expect(computeFragmentAudioSignature(), '改参考音频必须重推').to.not.equal(withA);
  });

  it('后处理曲线与歌手标注变化都必须让签名变', () => {
    seedSignatureScene();
    const base = computeFragmentAudioSignature();

    const pp = createDefaultPostprocessState();
    pp.defaults.f0Median = 3;
    state.setPostprocess(pp); // timbreVersion++
    const withPp = computeFragmentAudioSignature();
    expect(withPp, '开 F0 后处理必须重推').to.not.equal(base);

    // 与拖拽锚点同口径：原地改锚点 + invalidateTimbreCache()
    pp.curves.f0Median.keyframes.push({ time: 0, value: 3, strength: 100, smoothness: 0 });
    state.invalidateTimbreCache();
    const withAnchor = computeFragmentAudioSignature();
    expect(withAnchor, '改后处理锚点必须重推').to.not.equal(withPp);

    state.setSingerAnnotation({
      singerData: {
        text: 'la', phoneme: 'l a', note_pitch: '60', duration: '1',
        note_type: '1', f0: '0', trimOffsetSec: 0, time: '0,1',
      },
      midiNotes: null,
      f0Data: null,
    });
    expect(computeFragmentAudioSignature(), '换歌手标注必须重推').to.not.equal(withAnchor);
  });
});