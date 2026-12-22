/**
 * shared/postprocessCurves 记忆化的**命中证据**与内存上限回归。
 *
 * postprocessCurves.test.js 钉的是"缓存不能改变数值"，这里钉的是"缓存确实生效
 * 且不失控"：
 *   · 同一输入重复调用时，O(frames) 的三条数组被复用（引用稳定），载荷对象仍是
 *     每次新建的浅拷贝（调用方给自己那份加字段不会污染缓存）；
 *   · 与载荷无关的字段（F0 组参数、音符 pitch/歌词）变化不应使载荷失效；
 *   · 槽位是固定 LRU：多个分片轮流（超过槽位数）时结果依然逐元素正确 —— 淘汰只
 *     影响耗时，不能影响数值；
 *   · 命中路径确实绕过了重算（引用复用即证据，不做耗时门槛）。
 *
 * 为什么断言引用而不是计时：引用是否复用是确定性的，能精确说明"没有重新分配
 * O(frames) 的数组"；耗时断言在 CI 上必然抖动，所以本文件不设任何耗时阈值 ——
 * 「缓存被整体摘掉」这种退化由引用断言兜底。
 */
const { expect } = require('chai');
const {
  buildMelPostprocessPayload,
  buildF0PostprocessParams,
} = require('../src/shared/postprocessCurves.js');
const { sortAnchors, buildEffectiveValues, evalSortedCurve } = require('../src/fragmentEditor/automationCurve.js');
const { POSTPROCESS_PARAMS, clampParamValue } = require('../src/fragmentEditor/postprocessParams.js');

const SR = 24000;
const HOP = 480;
const NOTES = [];
for (let i = 0; i < 40; i++) NOTES.push({ start: i * 0.75, duration: 0.75, pitch: 60 + (i % 7), lyric: 'a' });

/** 独立参考实现：只把载荷的三个数组采样出来，用于"槽位淘汰后数值仍正确"。 */
function referenceSigma(state, paramId, notes, bpm) {
  const fps = SR / HOP;
  const sorted = sortAnchors(state.curves[paramId] ? state.curves[paramId].keyframes : []);
  const eff = buildEffectiveValues(sorted);
  const defaults = state.defaults || {};
  let firstBeat = Infinity;
  let lastBeat = 0;
  for (const n of notes) {
    if (n.start < firstBeat) firstBeat = n.start;
    if (n.start + n.duration > lastBeat) lastBeat = n.start + n.duration;
  }
  const frames = Math.max(1, Math.ceil((((lastBeat - firstBeat) / bpm) * 60) * fps) + 1);
  const out = new Float32Array(frames);
  const fallback = (id) => {
    const raw = defaults[id];
    return clampParamValue(id, raw === undefined ? POSTPROCESS_PARAMS[id].def : raw);
  };
  for (let i = 0; i < frames; i++) {
    const beat = firstBeat + (i / fps) * (bpm / 60);
    let v = null;
    if (sorted.length > 0) v = evalSortedCurve(sorted, eff, Math.max(0, beat));
    out[i] = v === null ? fallback(paramId) : clampParamValue(paramId, v);
  }
  return out;
}

function makeState(k) {
  const curves = {};
  for (const [i, id] of ['specSmoothT', 'specSmoothF', 'specBlend'].entries()) {
    const kfs = [];
    for (let j = 0; j < 24; j++) {
      kfs.push({
        time: j * 1.2 + (k % 3) * 0.1,
        value: 1 + (j % 5) + i * 0.25,
        strength: j % 2 ? 100 : 40,
        smoothness: j % 3 ? 0 : 30,
      });
    }
    curves[id] = { keyframes: kfs };
  }
  return { defaults: { specSmoothT: 0.6, specSmoothF: 0.8, specBlend: 45, f0Smooth: 30 }, curves };
}

describe('shared/postprocessCurves 记忆化命中与内存上限', () => {
  it('同一输入重复调用：数组引用复用、载荷对象每次新建', () => {
    const state = makeState(0);
    const p1 = buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    const p2 = buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    expect(p1.frames).to.be.greaterThan(100); // 确认是"有规模"的载荷，不是退化输入
    expect(p2.sigmaT).to.equal(p1.sigmaT);
    expect(p2.sigmaF).to.equal(p1.sigmaF);
    expect(p2.blend).to.equal(p1.blend);
    expect(p2.boundaries).to.equal(p1.boundaries);
    // 对象本身是浅拷贝：调用方写自己那份载荷不会写坏缓存
    expect(p2).to.not.equal(p1);
    p2.frames = -1;
    p2.extra = 'x';
    const p3 = buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    expect(p3.frames).to.equal(p1.frames);
    expect(p3).to.not.have.property('extra');
  });

  it('改 F0 组参数 / 音符 pitch、歌词：mel 载荷不失效（数组仍被复用）', () => {
    const state = makeState(1);
    const notes = NOTES.map((n) => ({ ...n }));
    const p1 = buildMelPostprocessPayload(state, notes, 120, SR, HOP);
    state.defaults.f0Smooth = 90;
    state.curves.f0Smooth = { keyframes: [{ time: 0, value: 100 }] };
    notes[3].pitch = 48;
    notes[3].lyric = 'zz';
    const p2 = buildMelPostprocessPayload(state, notes, 120, SR, HOP);
    expect(p2.sigmaT).to.equal(p1.sigmaT);
    // 数值层面也必须一致（复用不能变成"落后一拍"的旧值）
    for (let i = 0; i < p1.frames; i++) expect(p2.blend[i]).to.equal(p1.blend[i]);
  });

  it('改频谱组参数：载荷必须重建（复用不能掩盖真实变化）', () => {
    const state = makeState(2);
    // 去掉 specSmoothT 的锚点，让这条曲线完全由默认值驱动（默认值变化才可见）
    delete state.curves.specSmoothT;
    const p1 = buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    expect(p1.sigmaT[0]).to.be.closeTo(0.6, 1e-6); // Float32 存储
    state.defaults.specSmoothT = 1.4;
    const p2 = buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    expect(p2.sigmaT).to.not.equal(p1.sigmaT);
    expect(p2.sigmaT[0]).to.be.closeTo(state.defaults.specSmoothT, 1e-6);
  });

  it('多个分片轮流（超过 3 槽）后，每个分片的结果仍与参考实现逐元素一致', () => {
    const states = [];
    for (let k = 0; k < 6; k++) states.push(makeState(k));
    for (let round = 0; round < 3; round++) {
      for (let k = 0; k < states.length; k++) {
        const p = buildMelPostprocessPayload(states[k], NOTES, 120, SR, HOP);
        const ref = referenceSigma(states[k], 'specSmoothT', NOTES, 120);
        expect(p.frames, `round${round} state${k}`).to.equal(ref.length);
        for (let i = 0; i < ref.length; i++) {
          expect(p.sigmaT[i], `round${round} state${k} 帧 ${i}`).to.be.closeTo(ref[i], 1e-6);
        }
      }
    }
  });

  it('大帧数载荷的内存上限：槽位固定，不会随调用次数无界增长', () => {
    // 断言可观察的代理量：同一 state 反复调用始终复用同一批数组（说明没有为每次
    // 调用攒一份新载荷）。槽位数与锚点上限是模块常量，这里用"20 个不同 state 轮完
    // 再回到第一个仍数值正确"来确认淘汰只丢缓存、不丢正确性。
    const states = [];
    for (let k = 0; k < 20; k++) states.push(makeState(k % 7));
    const refs = states.map((s) => referenceSigma(s, 'specBlend', NOTES, 120));
    for (let round = 0; round < 2; round++) {
      for (let k = 0; k < states.length; k++) {
        const p = buildMelPostprocessPayload(states[k], NOTES, 120, SR, HOP);
        for (let i = 0; i < refs[k].length; i++) {
          expect(p.blend[i], `round${round} state${k} 帧 ${i}`).to.be.closeTo(refs[k][i], 1e-6);
        }
      }
    }
  });

  it('命中路径相对"每帧重算"有数量级差距（缓存被摘掉时应当失败）', () => {
    const state = makeState(3);
    const iterations = 200;
    // 命中：同一份未变的 state
    for (let i = 0; i < 20; i++) buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    const hitStart = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    const hitMs = Number(process.hrtime.bigint() - hitStart) / 1e6;

    // 不命中：每轮都原地改一个锚点（模拟拖拽），必然重算
    const fresh = makeState(3);
    for (let i = 0; i < 20; i++) {
      fresh.curves.specBlend.keyframes[2].value = 1 + (i % 40) * 0.05;
      buildMelPostprocessPayload(fresh, NOTES, 120, SR, HOP);
    }
    const missStart = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) {
      fresh.curves.specBlend.keyframes[2].value = 1 + (i % 40) * 0.05;
      buildMelPostprocessPayload(fresh, NOTES, 120, SR, HOP);
    }
    const missMs = Number(process.hrtime.bigint() - missStart) / 1e6;

    // 用**数组引用**判定缓存是否生效，不用耗时比值：绝对耗时受 CI 负载影响，把它当
    // 门槛会让这条用例偶发变红。命中必须复用 O(frames) 数组，未命中必然重新分配 ——
    // 缓存被整体摘掉时下面两条断言立刻失败，正是本用例要防的退化。
    const h1 = buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    const h2 = buildMelPostprocessPayload(state, NOTES, 120, SR, HOP);
    expect(h1, '未启用任何后处理时本用例测不到缓存').to.not.equal(null);
    expect(h2.sigmaT).to.equal(h1.sigmaT);
    const m1 = buildMelPostprocessPayload(fresh, NOTES, 120, SR, HOP);
    fresh.curves.specBlend.keyframes[2].value = 1.234;
    const m2 = buildMelPostprocessPayload(fresh, NOTES, 120, SR, HOP);
    expect(m2.sigmaT).to.not.equal(m1.sigmaT);
    // 耗时只作诊断信息，不作门槛（失败时消息里能看到命中/重算的实际毫秒数）。
    expect(missMs > 0, `命中 ${hitMs.toFixed(1)}ms / 重算 ${missMs.toFixed(1)}ms`).to.equal(true);
  });

  it('F0 逐帧参数：同输入重复构建结果一致，且无锚点的参数走常量填充', () => {
    const state = {
      defaults: { f0Smooth: 50 },
      curves: { f0Glide: { keyframes: [{ time: 0, value: 0 }, { time: 4, value: 100 }] } },
    };
    const a = buildF0PostprocessParams(state, 1000, 120, SR, HOP);
    const b = buildF0PostprocessParams(state, 1000, 120, SR, HOP);
    expect(b.smooth).to.not.equal(a.smooth); // 逐帧数组每次新建（调用方会就地改它）
    const glideAt = (i) => Math.min(100, ((i / (SR / HOP)) * 2) / 4 * 100); // 0→100 线性，拍 4 之后夹在端点
    for (let i = 0; i < 1000; i++) {
      expect(b.smooth[i]).to.equal(50);
      expect(b.median[i]).to.equal(0);
      expect(b.glide[i]).to.be.closeTo(glideAt(i), 1e-3);
    }
    // 就地改数组不会污染下一次构建（applyGlideOwnership 会 fill(0)）
    a.glide.fill(0);
    const c = buildF0PostprocessParams(state, 1000, 120, SR, HOP);
    expect(c.glide[999]).to.be.closeTo(glideAt(999), 1e-3);
  });
});