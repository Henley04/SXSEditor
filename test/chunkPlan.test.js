const { expect } = require('chai');
const {
  planOverlapChunks,
  extractTokenStarts,
  extractRestMids,
  normalizeCandidates,
  BOUNDARY_TIERS,
} = require('../src/inference/pipeline/chunkPlan');

/**
 * 统一分块规划器契约测试。
 *
 * 这些断言锁住的是"为什么这么切"的判据，而不只是数量：
 *   1. 边界吸附到乐句/音符/音素起点（绝不落在持续音内部）；
 *   2. committed 区间首尾相接、无重复、无空隙、完整覆盖；
 *   3. 上文（context）长度 = overlap，且不参与生成；
 *   4. 各种退化输入（overlap ≥ chunk、搜索区塌缩、无候选）都不死循环。
 */
describe('chunkPlan — 统一分块规划', () => {
  // 90 BPM：1 拍 = 0.667s = 33.33 帧（50fps）
  const FPS = 50;
  const SPB = 60 / 90;
  const beatToFrame = (b) => Math.round(b * SPB * FPS);

  // 刻意让音符起点不落在 chunk 步长上
  const notes = [];
  {
    let b = 0;
    for (let i = 0; i < 60; i++) {
      const dur = i % 6 === 5 ? 2.6 : 0.9;
      notes.push({ start: b, duration: dur, pitch: 62 + (i % 5), lyric: 'la' });
      b += dur;
    }
  }
  const totalFrames = beatToFrame(notes[notes.length - 1].start + notes[notes.length - 1].duration);
  const noteOnsetFrames = notes.map(n => beatToFrame(n.start));
  const phraseOnsetFrames = [0];

  function assertComplete(plan, total) {
    let prevEnd = 0;
    for (const s of plan.specs) {
      expect(s.commitStart, 'committed 区间必须首尾相接').to.equal(prevEnd);
      expect(s.chunkEnd).to.be.greaterThan(s.commitStart);
      expect(s.contextFrames).to.equal(s.commitStart - s.chunkStart);
      expect(s.commitFrames).to.equal(s.chunkEnd - s.commitStart);
      prevEnd = s.chunkEnd;
    }
    expect(prevEnd, '末块必须覆盖到 totalFrames').to.equal(total);
    expect(plan.specs[plan.specs.length - 1].isLast).to.equal(true);
  }

  it('短于 chunkFrames 时不切分（返回 null）', () => {
    expect(planOverlapChunks({ totalFrames: 100, chunkFrames: 200, overlapFrames: 50 })).to.equal(null);
    expect(planOverlapChunks({ totalFrames: 0, chunkFrames: 200 })).to.equal(null);
    expect(planOverlapChunks({ totalFrames: NaN, chunkFrames: 200 })).to.equal(null);
  });

  it('提供候选时，边界全部落在音符起点（不切持续音内部）', () => {
    const plan = planOverlapChunks({
      totalFrames,
      chunkFrames: 500,
      overlapFrames: 50,
      planCtx: { noteOnsetFrames, phraseOnsetFrames },
    });
    expect(plan.specs.length).to.be.greaterThan(1);
    const onsetSet = new Set(noteOnsetFrames);
    for (let i = 0; i < plan.specs.length - 1; i++) {
      const spec = plan.specs[i];
      if (spec.boundaryTier === BOUNDARY_TIERS.fallback) {
        // 只有"最后一个长音覆盖了整个候选窗"时才允许退化为固定步长，
        // 且必须发生在时间轴末尾附近 —— 否则说明吸附失效。
        expect(spec.chunkEnd, 'fallback 只应出现在末尾长音区').to.be.greaterThan(totalFrames - 600);
        continue;
      }
      expect(onsetSet.has(spec.chunkEnd), `boundary ${spec.chunkEnd} 应在音符起点上`).to.equal(true);
    }
    assertComplete(plan, totalFrames);
  });

  it('无候选时退化为固定步长（仍保证完整覆盖）', () => {
    const plan = planOverlapChunks({ totalFrames, chunkFrames: 500, overlapFrames: 50, planCtx: null });
    expect(plan.specs.length).to.be.greaterThan(1);
    for (const s of plan.specs) expect(s.boundaryTier).to.equal(BOUNDARY_TIERS.fallback);
    assertComplete(plan, totalFrames);
  });

  it('乐句起点优先于普通音符起点', () => {
    // 只给一个乐句起点，它离目标边界很远，但仍应被优先选中
    const plan = planOverlapChunks({
      totalFrames: 1200,
      chunkFrames: 500,
      overlapFrames: 50,
      planCtx: { phraseOnsetFrames: [520], noteOnsetFrames: [400, 460, 540, 600, 700] },
    });
    expect(plan.specs[0].chunkEnd).to.equal(520);
    expect(plan.specs[0].boundaryTier).to.equal(BOUNDARY_TIERS.phrase);
  });

  it('context 长度等于 overlap，且首块 context=0', () => {
    const plan = planOverlapChunks({
      totalFrames,
      chunkFrames: 500,
      overlapFrames: 50,
      planCtx: { noteOnsetFrames },
    });
    expect(plan.specs[0].contextFrames).to.equal(0);
    for (let i = 1; i < plan.specs.length; i++) {
      expect(plan.specs[i].contextFrames).to.equal(50);
    }
  });

  it('overlap ≥ chunk 时被钳制，且 chunkStart 严格递增（不死循环）', () => {
    const dangerous = [[100, 80], [100, 90], [150, 120], [200, 150], [250, 190], [250, 200]];
    for (const [chunk, overlap] of dangerous) {
      const plan = planOverlapChunks({ totalFrames: 2000, chunkFrames: chunk, overlapFrames: overlap });
      expect(plan, `chunk=${chunk} overlap=${overlap}`).to.not.equal(null);
      for (let i = 0; i < plan.specs.length - 1; i++) {
        expect(plan.specs[i + 1].chunkStart).to.be.greaterThan(plan.specs[i].chunkStart);
      }
      assertComplete(plan, 2000);
    }
  });

  it('chunkFrames < 50 时被夹到 50', () => {
    const plan = planOverlapChunks({ totalFrames: 400, chunkFrames: 10, overlapFrames: 5 });
    expect(plan).to.not.equal(null);
    for (const s of plan.specs) expect(s.currentChunkFrames).to.be.at.most(50 + plan.overlap);
    assertComplete(plan, 400);
  });

  it('firstChunkFrames 只缩短首块，稳态不受影响', () => {
    const plan = planOverlapChunks({
      totalFrames: 2000,
      chunkFrames: 500,
      overlapFrames: 50,
      firstChunkFrames: 250,
      planCtx: { noteOnsetFrames },
    });
    expect(plan.specs[0].commitFrames).to.be.at.most(Math.round(250 * 1.15));
    expect(plan.specs[0].commitFrames).to.be.at.least(Math.round(250 * 0.85));
    // 稳态块必须回到 chunkFrames 量级（不再受首块影响）
    for (let i = 1; i < plan.specs.length - 1; i++) {
      expect(plan.specs[i].commitFrames).to.be.at.least(Math.round(500 * 0.85));
    }
    assertComplete(plan, 2000);
  });

  it('上文起点吸附到音符起点，长度落在 [下限, 上限]', () => {
    const plan = planOverlapChunks({
      totalFrames,
      chunkFrames: 500,
      overlapFrames: 50,
      contextMaxFrames: 100,
      planCtx: { noteOnsetFrames, phraseOnsetFrames },
    });
    const onsetSet = new Set(noteOnsetFrames);
    for (let i = 1; i < plan.specs.length; i++) {
      const s = plan.specs[i];
      expect(s.contextFrames).to.be.at.least(50);
      expect(s.contextFrames).to.be.at.most(100);
      // 起点要么是音符起点，要么是没有候选时的 commitStart-50 回退
      const isOnset = onsetSet.has(s.chunkStart);
      const isFallback = s.contextFrames === 50;
      expect(isOnset || isFallback, 'contextStart ' + s.chunkStart + ' 应吸附音符起点或回退 50 帧').to.equal(true);
    }
    assertComplete(plan, totalFrames);
  });

  it('缺少某一级候选时，tier 仍报真实档位（不得错标成 phrase）', () => {
    // 只有音符起点、没有乐句起点：候选数组只有一组，旧实现用下标当 tier
    // 会把 note 报成 phrase，日志与断言跟着错。
    const plan = planOverlapChunks({
      totalFrames: 1200,
      chunkFrames: 500,
      overlapFrames: 50,
      planCtx: { noteOnsetFrames: [400, 460, 520, 600, 700] },
    });
    expect(plan.specs[0].boundaryTier).to.equal(BOUNDARY_TIERS.note);
  });

  it('只有休止中点时 tier 报 rest', () => {
    const plan = planOverlapChunks({
      totalFrames: 1200,
      chunkFrames: 500,
      overlapFrames: 50,
      planCtx: { restRanges: [{ start: 480, end: 520 }] },
    });
    expect(plan.specs[0].boundaryTier).to.equal(BOUNDARY_TIERS.rest);
  });

  it('extractTokenStarts：音素变化处即边界', () => {
    const mel2token = Int32Array.from([0, 0, 0, 1, 1, 2, 2, 2, 2]);
    expect(Array.from(extractTokenStarts(mel2token, 9))).to.deep.equal([3, 5]);
  });

  it('extractRestMids：只收 ≥2 帧的休止中点', () => {
    const mids = extractRestMids([{ start: 0, end: 1 }, { start: 10, end: 20 }]);
    expect(Array.from(mids)).to.deep.equal([15]);
  });

  it('normalizeCandidates：去重、升序、裁掉越界帧', () => {
    const out = normalizeCandidates([5, 5, 1, 0, -3, 99, 3.4], 50);
    expect(Array.from(out)).to.deep.equal([1, 3, 5]);
  });
});
