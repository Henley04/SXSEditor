/**
 * shared/postprocessCurves 纯模块（分片编辑器与主窗口共用）。
 *
 * 关键回归点：
 *   - normalizePostprocessState 必须夹紧默认值与锚点值（防越界 σ 进管线）
 *   - mel 载荷必须携带 startBeat/bpm（多段/多 region/单音符 padding 的时间对齐依据）
 *   - 主窗口与编辑器共用同一采样数学（同一 state 进来，结果必须一致）
 */
const { expect } = require('chai');
const {
  normalizePostprocessState,
  buildF0PostprocessParams,
  buildMelPostprocessPayload,
  hasF0PostprocessEffect,
  hasSpectralPostprocessEffect,
  serializePostprocessForSignature,
  sampleParamAt,
} = require('../src/shared/postprocessCurves.js');
// 独立参考实现用到的叶子模块（不复用被测函数，避免"自己证明自己"）
const { sortAnchors, buildEffectiveValues, evalSortedCurve } = require('../src/fragmentEditor/automationCurve.js');
const { POSTPROCESS_PARAMS, clampParamValue } = require('../src/fragmentEditor/postprocessParams.js');

describe('shared/postprocessCurves', () => {
  describe('normalizePostprocessState', () => {
    it('无输入 → 全默认（所有处理关闭）', () => {
      const state = normalizePostprocessState(null);
      expect(state.defaults.f0Smooth).to.equal(0);
      expect(state.defaults.specSmoothT).to.equal(0);
      expect(Object.keys(state.curves)).to.have.length(7);
    });

    it('默认值与锚点值全部夹紧到注册表值域', () => {
      const state = normalizePostprocessState({
        defaults: { f0Smooth: 250, specSmoothT: 999, f0Median: 4, f0GlideMs: -5 },
        curves: {
          specBlend: { keyframes: [{ time: 1, value: 1e9, strength: 50, smoothness: 30 }] },
          f0Smooth: { keyframes: [{ time: 0, value: -20 }] },
        },
      });
      expect(state.defaults.f0Smooth).to.equal(100);
      expect(state.defaults.specSmoothT).to.equal(6);
      expect(state.defaults.f0Median).to.equal(5); // 奇数量化：4 → 5
      expect(state.defaults.f0GlideMs).to.equal(0);
      expect(state.curves.specBlend.keyframes[0].value).to.equal(100);
      expect(state.curves.f0Smooth.keyframes[0].value).to.equal(0);
    });

    it('部分参数缺失时不影响其余参数（旧工程逐参数合并）', () => {
      const state = normalizePostprocessState({ defaults: { f0Smooth: 40 } });
      expect(state.defaults.f0Smooth).to.equal(40);
      expect(state.defaults.specBlend).to.equal(0);
      expect(state.curves.specBlend.keyframes).to.deep.equal([]);
    });
  });

  describe('效果判定 / 采样', () => {
    it('默认值或锚点任一非关闭即视为生效', () => {
      expect(hasF0PostprocessEffect(normalizePostprocessState(null))).to.equal(false);
      expect(hasSpectralPostprocessEffect(normalizePostprocessState(null))).to.equal(false);
      const on = normalizePostprocessState({ defaults: { specSmoothT: 0.8 } });
      expect(hasSpectralPostprocessEffect(on)).to.equal(true);
    });

    it('曲线锚点按拍插值，区间外保持端点值', () => {
      const state = normalizePostprocessState({
        curves: { f0Smooth: { keyframes: [
          { time: 0, value: 0 },
          { time: 4, value: 80 },
        ] } },
      });
      expect(sampleParamAt(state, null, 'f0Smooth', 2)).to.be.closeTo(40, 1e-6);
      expect(sampleParamAt(state, null, 'f0Smooth', 99)).to.be.closeTo(80, 1e-6);
      expect(sampleParamAt(state, null, 'f0Smooth', -5)).to.be.closeTo(0, 1e-6);
    });
  });

  describe('buildF0PostprocessParams', () => {
    it('未启用时 active=false，启用时逐帧取值', () => {
      const idle = buildF0PostprocessParams(normalizePostprocessState(null), 100, 120, 24000, 480);
      expect(idle.active).to.equal(false);

      const state = normalizePostprocessState({ defaults: { f0Smooth: 50, f0Median: 5 } });
      const params = buildF0PostprocessParams(state, 100, 120, 24000, 480);
      expect(params.active).to.equal(true);
      expect(params.smooth).to.have.length(100);
      expect(params.smooth[0]).to.equal(50);
      expect(params.median[0]).to.equal(5);
    });
  });

  describe('buildMelPostprocessPayload', () => {
    const notes = [
      { id: 1, start: 2, duration: 2, pitch: 60, lyric: 'a' },
      { id: 2, start: 4, duration: 2, pitch: 62, lyric: 'b' },
    ];

    it('未启用 → null', () => {
      expect(buildMelPostprocessPayload(normalizePostprocessState(null), notes, 120, 24000, 480)).to.equal(null);
    });

    it('载荷携带 startBeat/bpm（管线 re-base 对齐的依据）', () => {
      const state = normalizePostprocessState({ defaults: { specSmoothT: 1.2, specBlend: 50 } });
      const payload = buildMelPostprocessPayload(state, notes, 120, 24000, 480);
      expect(payload).to.be.an('object');
      expect(payload.startBeat).to.equal(2);
      expect(payload.bpm).to.equal(120);
      expect(payload.frames).to.be.closeTo(101, 1);
      expect(Array.from(payload.boundaries)).to.deep.equal([50]);
    });
  });

describe('serializePostprocessForSignature', () => {
    it('曲线变化 → 签名变化（改曲线必须触发重新合成）', () => {
      const before = serializePostprocessForSignature(normalizePostprocessState(null));
      const after = serializePostprocessForSignature(normalizePostprocessState({
        curves: { specBlend: { keyframes: [{ time: 1, value: 80 }] } },
      }));
      expect(after).to.not.equal(before);
    });
  });
});

// ---------------------------------------------------------------------------
// 曲线缓存（记忆化）的行为回归
//
// 模块内部对「排序锚点 + eff」与「整个 mel 载荷」各有一层固定槽位缓存，键是
// O(锚点数) 的内容指纹而不是对象引用 —— 因为编辑器拖拽是**原地修改**（改
// keyframes[i].time/value），对象身份不变、内容变了。下面钉死的是缓存最容易
// 出错的两种失效：①该失效没失效（拿旧结果，音频错）；②不该失效却失效（只是
// 多算，性能回退）。第①类用"原地改一个字段后结果必须跟着变"覆盖，第②类用
// "改与载荷无关的字段后数值不变"覆盖。
// ---------------------------------------------------------------------------

/** 独立参考实现：只用叶子模块（automationCurve + postprocessParams）重算载荷。 */
function referenceMelPayload(state, notes, bpm, sampleRate, hopSize) {
  const fps = sampleRate / hopSize;
  const defaults = (state && state.defaults) || {};
  const curves = (state && state.curves) || {};
  const params = {};
  for (const id of ['specSmoothT', 'specSmoothF', 'specBlend']) {
    const curve = curves[id];
    const sorted = sortAnchors(curve && Array.isArray(curve.keyframes) ? curve.keyframes : []);
    params[id] = { sorted, eff: buildEffectiveValues(sorted) };
  }
  const valueAt = (id, beat) => {
    const { sorted, eff } = params[id];
    if (sorted.length > 0) {
      const v = evalSortedCurve(sorted, eff, Math.max(0, beat));
      if (v !== null) return clampParamValue(id, v);
    }
    const raw = defaults[id];
    return clampParamValue(id, raw === undefined ? POSTPROCESS_PARAMS[id].def : raw);
  };
  let firstBeat = Infinity;
  let lastBeat = 0;
  for (const n of notes) {
    if (n.start < firstBeat) firstBeat = n.start;
    if (n.start + n.duration > lastBeat) lastBeat = n.start + n.duration;
  }
  const frames = Math.max(1, Math.ceil((((lastBeat - firstBeat) / bpm) * 60) * fps) + 1);
  const out = {
    frames,
    startBeat: firstBeat,
    bpm,
    sigmaT: new Float32Array(frames),
    sigmaF: new Float32Array(frames),
    blend: new Float32Array(frames),
  };
  for (let i = 0; i < frames; i++) {
    const beat = firstBeat + (i / fps) * (bpm / 60);
    out.sigmaT[i] = valueAt('specSmoothT', beat);
    out.sigmaF[i] = valueAt('specSmoothF', beat);
    out.blend[i] = valueAt('specBlend', beat);
  }
  out.boundaries = Uint32Array.from(
    [...new Set(notes
      .map((n) => Math.round(((n.start - firstBeat) / bpm) * 60 * fps))
      .filter((f) => f > 0 && f < frames))]
      .sort((a, b) => a - b),
  );
  return out;
}

describe('shared/postprocessCurves 缓存失效键', () => {
  const notesOf = () => [{ start: 0, duration: 2 }, { start: 2, duration: 2 }];
  const mk = () => ({
    defaults: { specBlend: 20, specSmoothF: 0.5 },
    curves: {
      specSmoothT: { keyframes: [{ time: 0, value: 0 }, { time: 2, value: 2 }] },
      specBlend: { keyframes: [] },
    },
  });

  it('原地改锚点 value → 载荷必须跟着变（引用做键会漏掉这种改法）', () => {
    const state = mk();
    const p1 = buildMelPostprocessPayload(state, notesOf(), 120, 24000, 480);
    expect(p1.sigmaT[100]).to.equal(2); // 拍 4（曲线末锚点之后 = 端点值）
    state.curves.specSmoothT.keyframes[1].value = 4; // 拖拽：原地改
    const p2 = buildMelPostprocessPayload(state, notesOf(), 120, 24000, 480);
    expect(p2.sigmaT[100]).to.equal(4);
    expect(p2.sigmaT[0]).to.equal(p1.sigmaT[0]);
  });

  it('原地改锚点 time → 载荷必须跟着变', () => {
    const state = mk();
    const p1 = buildMelPostprocessPayload(state, notesOf(), 120, 24000, 480);
    expect(p1.sigmaT[50]).to.equal(2); // 拍 2 = 帧 50，正好在锚点上
    state.curves.specSmoothT.keyframes[1].time = 4;
    const p2 = buildMelPostprocessPayload(state, notesOf(), 120, 24000, 480);
    expect(p2.sigmaT[50]).to.be.closeTo(1, 1e-6); // 拍 2 = 线性中点
  });

  it('原地改锚点 strength / smoothness → 载荷必须跟着变', () => {
    const state = {
      defaults: {},
      curves: {
        specSmoothT: { keyframes: [
          { time: 0, value: 0, strength: 100, smoothness: 0 },
          { time: 2, value: 6, strength: 100, smoothness: 0 },
          { time: 4, value: 0, strength: 100, smoothness: 0 },
        ] },
      },
    };
    const n = [{ start: 0, duration: 4 }];
    const p1 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    expect(p1.sigmaT[50]).to.be.closeTo(6, 1e-6); // 强度 100：曲线经过锚点
    state.curves.specSmoothT.keyframes[1].strength = 0; // 强度 0：退化为邻居连线
    const p2 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    expect(p2.sigmaT[50]).to.be.closeTo(0, 1e-6);
    state.curves.specSmoothT.keyframes[1].strength = 100;
    state.curves.specSmoothT.keyframes[0].smoothness = 100; // 缓动改成 smoothstep
    const p3 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    // 段内 1/4 处（帧 12 = 拍 0.48）线性与 smoothstep 差得最明显；
    // 中点（帧 25）两者都等于 3，看不出差别，所以拿 1/4 处比。
    const st = (t) => t * t * (3 - 2 * t);
    expect(p1.sigmaT[12]).to.be.closeTo(6 * 0.24, 1e-6); // 线性
    expect(p3.sigmaT[12]).to.be.closeTo(6 * st(0.24), 1e-6); // smoothstep(0.24)
    expect(p3.sigmaT[12]).to.not.be.closeTo(p1.sigmaT[12], 1e-3);
  });

  it('原地改默认值 → 载荷必须跟着变', () => {
    const state = mk();
    const p1 = buildMelPostprocessPayload(state, notesOf(), 120, 24000, 480);
    expect(p1.blend[0]).to.equal(20); // specBlend 无锚点 → 默认值
    state.defaults.specBlend = 60;
    const p2 = buildMelPostprocessPayload(state, notesOf(), 120, 24000, 480);
    expect(p2.blend[0]).to.equal(60);
    expect(p2.blend[100]).to.equal(60);
  });

  it('音符原地改 start / duration → frames 与 boundaries 必须跟着变', () => {
    const state = mk();
    const notes = notesOf();
    const p1 = buildMelPostprocessPayload(state, notes, 120, 24000, 480);
    expect(p1.frames).to.equal(101); // 拍 0..4 = 2s = 100 帧 + 1
    expect(Array.from(p1.boundaries)).to.deep.equal([50]);
    notes[1].start = 3; // 拖音符
    notes[1].duration = 3;
    const p2 = buildMelPostprocessPayload(state, notes, 120, 24000, 480);
    expect(p2.frames).to.equal(151); // 拍 0..6 = 3s = 150 帧 + 1
    expect(Array.from(p2.boundaries)).to.deep.equal([75]);
    expect(p2.startBeat).to.equal(0);
  });

  it('新增 / 删除锚点（数组长度变化）→ 载荷必须跟着变', () => {
    const state = mk();
    const n = notesOf();
    const p1 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    expect(p1.sigmaT[100]).to.equal(2); // 拍 4：末锚点之后 = 端点值
    state.curves.specSmoothT.keyframes.push({ time: 4, value: 5.5 }); // 加一个末锚点
    const p2 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    expect(p2.sigmaT[100]).to.equal(5.5);
    expect(p1.sigmaT[100]).to.equal(2);
    state.curves.specSmoothT.keyframes.pop(); // 删掉它
    const p3 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    expect(p3.sigmaT[100]).to.equal(2);
  });

  it('与独立参考实现逐元素一致（多组 state / 重复时间 / 强度 / 平滑）', () => {
    const notes = [{ start: 1.5, duration: 1 }, { start: 2.5, duration: 0.5 }, { start: 2.5, duration: 3 }];
    const states = [];
    // ① 全默认（无锚点，走常量填充分支）
    states.push({ defaults: { specSmoothT: 1.2, specBlend: 50 }, curves: {} });
    // ② 稀疏锚点 + 缺省字段
    states.push({
      defaults: {},
      curves: {
        specSmoothT: { keyframes: [{ time: 2, value: 3 }, { time: 5, value: 1 }] },
        specSmoothF: { keyframes: [{ time: 0, value: 0.6 }] },
      },
    });
    // ③ 密集锚点：重复时间 + 强度 + 平滑 + 越界值 + 负时间
    states.push({
      defaults: { specBlend: 30 },
      curves: {
        specSmoothT: { keyframes: [
          { time: -1, value: 9 },
          { time: 0, value: 0.5, strength: 100, smoothness: 0 },
          { time: 2, value: 4.5, strength: 0, smoothness: 100 },
          { time: 2, value: 5, strength: 50, smoothness: 60 },
          { time: 4.5, value: 12, strength: 20, smoothness: 40 },
        ] },
        specSmoothF: { keyframes: [{ time: 1, value: 2.5, strength: 10 }, { time: 3, value: 0.1 }] },
        specBlend: { keyframes: [{ time: 3.5, value: 100 }, { time: 5, value: 0 }] },
      },
    });
    for (const [bpm, sr, hop] of [[120, 24000, 480], [90.5, 24000, 480], [60, 44100, 512]]) {
      for (let si = 0; si < states.length; si++) {
        const actual = buildMelPostprocessPayload(states[si], notes, bpm, sr, hop);
        const expected = referenceMelPayload(states[si], notes, bpm, sr, hop);
        const label = `state${si} bpm=${bpm} sr=${sr} hop=${hop}`;
        expect(actual.frames, label).to.equal(expected.frames);
        expect(actual.startBeat, label).to.equal(expected.startBeat);
        expect(actual.bpm, label).to.equal(bpm);
        for (let i = 0; i < expected.frames; i++) {
          expect(actual.sigmaT[i], `${label} sigmaT[${i}]`).to.be.closeTo(expected.sigmaT[i], 1e-6);
          expect(actual.sigmaF[i], `${label} sigmaF[${i}]`).to.be.closeTo(expected.sigmaF[i], 1e-6);
          expect(actual.blend[i], `${label} blend[${i}]`).to.be.closeTo(expected.blend[i], 1e-6);
        }
        expect(Array.from(actual.boundaries), label).to.deep.equal(Array.from(expected.boundaries));
      }
    }
  });

  it('改与载荷无关的字段（F0 参数 / 音符 pitch、歌词、id）不改变数值', () => {
    const state = mk();
    const notes = [{ id: 'n1', start: 0, duration: 2, pitch: 60, lyric: 'a' }];
    const p1 = buildMelPostprocessPayload(state, notes, 120, 24000, 480);
    state.defaults.f0Smooth = 80; // F0 组参数（不进 mel 载荷键）
    state.curves.f0Smooth = { keyframes: [{ time: 0, value: 100 }] };
    notes[0].pitch = 72;
    notes[0].lyric = 'z';
    notes[0].id = 'n9';
    const p2 = buildMelPostprocessPayload(state, notes, 120, 24000, 480);
    expect(Array.from(p2.sigmaT)).to.deep.equal(Array.from(p1.sigmaT));
    expect(Array.from(p2.blend)).to.deep.equal(Array.from(p1.blend));
    expect(Array.from(p2.boundaries)).to.deep.equal(Array.from(p1.boundaries));
    expect(p2.frames).to.equal(p1.frames);
  });

  it('F0 逐帧参数同样不因缓存而改变（含无锚点常量参数）', () => {
    const state = {
      defaults: { f0Smooth: 50, f0Median: 5 },
      curves: { f0Glide: { keyframes: [{ time: 0, value: 0 }, { time: 4, value: 100 }] } },
    };
    const a = buildF0PostprocessParams(state, 101, 120, 24000, 480);
    const b = buildF0PostprocessParams(state, 101, 120, 24000, 480);
    expect(Array.from(b.smooth)).to.deep.equal(Array.from(a.smooth));
    expect(Array.from(b.median)).to.deep.equal(Array.from(a.median));
    expect(Array.from(b.glide)).to.deep.equal(Array.from(a.glide));
    expect(Array.from(b.glideMs)).to.deep.equal(Array.from(a.glideMs));
    expect(a.glide[0]).to.equal(0);
    expect(a.glide[100]).to.equal(100); // 帧 100 = 拍 4，正好在末锚点上
    state.curves.f0Glide.keyframes[1].value = 40; // 原地改 → 必须失效
    const c = buildF0PostprocessParams(state, 101, 120, 24000, 480);
    expect(c.glide[100]).to.equal(40);
  });

  it('state 里出现无法散列的值（对象）时不抛错，且不交给缓存', () => {
    const state = {
      defaults: { specBlend: 20 },
      // strength 是对象：clampStrength(Number({})) → NaN → 100（与旧行为一致）
      curves: { specSmoothT: { keyframes: [{ time: 0, value: 1, strength: {} }, { time: 2, value: 3 }] } },
    };
    const n = [{ start: 0, duration: 4 }];
    const p1 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    const p2 = buildMelPostprocessPayload(state, n, 120, 24000, 480);
    expect(Array.from(p1.sigmaT)).to.deep.equal(Array.from(p2.sigmaT));
    expect(p1.sigmaT[100]).to.equal(3); // 拍 4：末锚点之后 = 端点值
  });
});
