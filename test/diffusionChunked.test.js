const { expect } = require('chai');
const { Diffusion } = require('../src/inference/pipeline/diffusion');
const { MEL_DIM, COND_DIM } = require('../src/inference/pipeline/constants');

/**
 * runDiffusionLoopChunked 分块推理回归测试。
 *
 * 验证：
 * 1. 分块数量正确（totalFrames > chunkFrames 时分块，<= 时不分块）
 * 2. 推理调用次数 = chunks × steps × (cfgStrength > 0 ? 2 : 1)
 * 3. 输出长度 = totalFrames × MEL_DIM
 * 4. 重叠区交叉淡入淡出不产生 NaN
 * 5. 边界条件：chunkFrames >= totalFrames 时回退整段推理
 */
describe('Diffusion.runDiffusionLoopChunked - 分块扩散推理测试', () => {
  let diffusion;
  let runCalls;

  beforeEach(() => {
    diffusion = new Diffusion();
    runCalls = [];
  });

  // 构造 mock sessions：记录每次 diffStep.run 的输入 seqLen，返回对应长度的 flow_pred。
  // flow_pred 填充 0.01（非零），使扩散更新产生有限值。
  function makeSessions(fillValue = 0.01) {
    return {
      diffStep: {
        inputMetadata: [
          { name: 'xt_input', type: 'float32', shape: [1, -1, MEL_DIM] },
          { name: 't', type: 'float32', shape: [1] },
          { name: 'cond', type: 'float32', shape: [1, -1, COND_DIM] },
          { name: 'xt_mask', type: 'float32', shape: [1, -1] },
        ],
        async run(inputs) {
          const batch = inputs.xt_input.dims[0];
          const seqLen = inputs.xt_input.dims[1];
          runCalls.push({ seqLen });
          const data = new Float32Array(batch * seqLen * MEL_DIM);
          data.fill(fillValue);
          return {
            flow_pred: {
              type: 'float32',
              data,
              dims: [batch, seqLen, MEL_DIM],
              dispose() {},
            },
          };
        },
      },
    };
  }

  it('chunkFrames >= totalFrames 时回退整段推理（单次循环）', async () => {
    const totalFrames = 100;
    const ptFrameCount = 10;
    const chunkFrames = 200; // > totalFrames
    const overlapFrames = 20;
    const totalSteps = 2;
    const cfgStrength = 0; // 1 run/step

    const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
    const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
    const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

    await diffusion.runDiffusionLoopChunked(
      makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
      combinedCond, totalSteps, cfgStrength, 0.75, false,
      () => {}, 0, 100, false, chunkFrames, overlapFrames
    );

    // 回退到整段：1 chunk × 2 steps × 1 run (cfg=0) = 2 runs
    expect(runCalls).to.have.lengthOf(2);
    // 输出长度不变
    expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
  });

  it('committed 链断裂时立即抛错（不把噪声当上下文）', async () => {
    const xt = diffusion.randomNoise(200, MEL_DIM);
    const ctx = {
      sessions: makeSessions(),
      xt,
      ptMelData: new Float32Array(10 * MEL_DIM).fill(0.1),
      ptFrameCount: 10,
      combinedCond: new Float32Array((10 + 200) * COND_DIM).fill(0.1),
      totalSteps: 1,
      cfgStrength: 0,
      cfgRescale: 0.75,
      isFP16: false,
      useStaticShapes: false,
      overlap: 20,
      // 已提交 100 帧，但本块要从 150 开始 → 中间 50 帧从未生成
      committedFrames: 100,
    };
    let err = null;
    try {
      await diffusion._runSingleDiffusionChunk(
        ctx, { chunkStart: 130, commitStart: 150, chunkEnd: 200, isFirst: false }, () => {}, 0, 50
      );
    } catch (e) { err = e; }
    expect(err, '必须抛错而不是静默用噪声当上下文').to.not.equal(null);
    expect(err.message).to.contain('committed');
  });

  it('totalFrames = 2 * chunkFrames 时产生 2 个分块（chunkFrames 是提交长度）', async () => {
    const totalFrames = 200;
    const ptFrameCount = 10;
    const chunkFrames = 100;
    const overlapFrames = 20;
    const totalSteps = 2;
    const cfgStrength = 0;

    const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
    const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
    const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

    await diffusion.runDiffusionLoopChunked(
      makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
      combinedCond, totalSteps, cfgStrength, 0.75, false,
      () => {}, 0, 100, false, chunkFrames, overlapFrames
    );

    // 新契约：chunkFrames 是**每块提交**的帧数（不含上文），提交区间首尾相接。
    // chunk 0: commit [0,100), chunk 1: commit [100,200) → 2 chunks
    // 2 chunks × 2 steps × 1 run (cfg=0) = 4 runs
    expect(runCalls).to.have.lengthOf(4);
    expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
    // 输出不应包含 NaN
    let nanCount = 0;
    for (let i = 0; i < xt.data.length; i++) {
      if (Number.isNaN(xt.data[i])) nanCount++;
    }
    expect(nanCount).to.equal(0);
  });

  it('CFG > 0 时每 step 2 次推理（batch=1 分离 cond/uncond 调用）', async () => {
    const totalFrames = 250;
    const ptFrameCount = 10;
    const chunkFrames = 100;
    const overlapFrames = 20;
    const totalSteps = 2;
    const cfgStrength = 3.0; // CFG on → batch=1 model: 2 separate runs/step

    const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
    const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
    const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

    await diffusion.runDiffusionLoopChunked(
      makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
      combinedCond, totalSteps, cfgStrength, 0.75, false,
      () => {}, 0, 100, false, chunkFrames, overlapFrames
    );

    // chunk 0: [0,100), chunk 1: [80,180), chunk 2: [160,250) → 3 chunks
    // batch=1 model: 3 chunks × 2 steps × 2 runs (cond + uncond) = 12 runs
    expect(runCalls).to.have.lengthOf(12);
    expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
  });

  it('overlapFrames = 0 时不重叠（直接覆盖）', async () => {
    const totalFrames = 200;
    const ptFrameCount = 10;
    const chunkFrames = 100;
    const overlapFrames = 0;
    const totalSteps = 1;
    const cfgStrength = 0;

    const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
    const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
    const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

    await diffusion.runDiffusionLoopChunked(
      makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
      combinedCond, totalSteps, cfgStrength, 0.75, false,
      () => {}, 0, 100, false, chunkFrames, overlapFrames
    );

    // chunk 0: [0,100), chunk 1: [100,200) → 2 chunks, no overlap
    expect(runCalls).to.have.lengthOf(2);
    expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
  });

  it('末尾 chunk 不足 chunkFrames 时正确截断', async () => {
    const totalFrames = 250;
    const ptFrameCount = 10;
    const chunkFrames = 100;
    const overlapFrames = 20;
    const totalSteps = 1;
    const cfgStrength = 0;

    const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
    const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
    const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

    await diffusion.runDiffusionLoopChunked(
      makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
      combinedCond, totalSteps, cfgStrength, 0.75, false,
      () => {}, 0, 100, false, chunkFrames, overlapFrames
    );

    // commit: [0,100), [100,200), [200,250) → 3 chunks，末块只提交 50 帧
    expect(runCalls).to.have.lengthOf(3);
    // seqLen = ptFrameCount + 上文 + 本块提交帧数；首块无上文
    expect(runCalls[0].seqLen).to.equal(ptFrameCount + 100);
    expect(runCalls[1].seqLen).to.equal(ptFrameCount + overlapFrames + 100);
    expect(runCalls[2].seqLen).to.equal(ptFrameCount + overlapFrames + 50); // 末尾截断
    expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
  });

  it('overlap >= chunkFrames 时自动收敛为 chunkFrames/2', async () => {
    const totalFrames = 300;
    const ptFrameCount = 10;
    const chunkFrames = 100;
    const overlapFrames = 150; // > chunkFrames, 应被限制为 50
    const totalSteps = 1;
    const cfgStrength = 0;

    const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
    const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
    const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

    await diffusion.runDiffusionLoopChunked(
      makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
      combinedCond, totalSteps, cfgStrength, 0.75, false,
      () => {}, 0, 100, false, chunkFrames, overlapFrames
    );

    // overlap 收敛为 50；提交区间不受影响：commit [0,100), [100,200), [200,300) → 3 chunks
    expect(runCalls).to.have.lengthOf(3);
    // 首块无上文；后续块 seqLen = pt + 50 + 100
    expect(runCalls[0].seqLen).to.equal(ptFrameCount + 100);
    expect(runCalls[1].seqLen).to.equal(ptFrameCount + 50 + 100);
    expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
    let nanCount = 0;
    for (let i = 0; i < xt.data.length; i++) {
      if (Number.isNaN(xt.data[i])) nanCount++;
    }
    expect(nanCount).to.equal(0);
  });

  describe('onChunkMel 流式回调', () => {
    it('回调推送的 committed 帧区间连续且覆盖全部帧', async () => {
      const totalFrames = 250;
      const ptFrameCount = 10;
      const chunkFrames = 100;
      const overlapFrames = 20;
      const totalSteps = 1;
      const cfgStrength = 0;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const melCallbacks = [];
      const onChunkMel = async (info) => {
        melCallbacks.push({ ...info });
      };

      await diffusion.runDiffusionLoopChunked(
        makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
        combinedCond, totalSteps, cfgStrength, 0.75, false,
        () => {}, 0, 100, false, chunkFrames, overlapFrames, onChunkMel
      );

      // 3 chunks → 3 回调
      expect(melCallbacks).to.have.lengthOf(3);
      // 第一个回调：frameStart=0
      expect(melCallbacks[0].frameStart).to.equal(0);
      // 帧区间连续：前一个 frameEnd = 后一个 frameStart
      for (let i = 1; i < melCallbacks.length; i++) {
        expect(melCallbacks[i].frameStart).to.equal(melCallbacks[i - 1].frameEnd);
      }
      // 最后一个回调覆盖到 totalFrames
      expect(melCallbacks[melCallbacks.length - 1].frameEnd).to.equal(totalFrames);
      // 最后一个回调 isLast=true，其余 false
      expect(melCallbacks[melCallbacks.length - 1].isLast).to.equal(true);
      for (let i = 0; i < melCallbacks.length - 1; i++) {
        expect(melCallbacks[i].isLast).to.equal(false);
      }
      // 每个 melData 长度 = (frameEnd - frameStart) * MEL_DIM
      for (const cb of melCallbacks) {
        expect(cb.melData.length).to.equal((cb.frameEnd - cb.frameStart) * MEL_DIM);
      }
    });

    it('回调的 melData 与 xt.data 对应区间一致', async () => {
      const totalFrames = 200;
      const ptFrameCount = 10;
      const chunkFrames = 100;
      const overlapFrames = 20;
      const totalSteps = 1;
      const cfgStrength = 0;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const melCallbacks = [];
      const onChunkMel = async (info) => {
        melCallbacks.push({ ...info, melData: new Float32Array(info.melData) });
      };

      await diffusion.runDiffusionLoopChunked(
        makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
        combinedCond, totalSteps, cfgStrength, 0.75, false,
        () => {}, 0, 100, false, chunkFrames, overlapFrames, onChunkMel
      );

      // 验证 melData 与 xt.data 对应区间一致
      for (const cb of melCallbacks) {
        for (let f = 0; f < cb.frameEnd - cb.frameStart; f++) {
          for (let d = 0; d < MEL_DIM; d++) {
            const expected = xt.data[(cb.frameStart + f) * MEL_DIM + d];
            const actual = cb.melData[f * MEL_DIM + d];
            expect(actual).to.be.closeTo(expected, 1e-6);
          }
        }
      }
    });

    it('无 onChunkMel 时跳过回调（不影响推理）', async () => {
      const totalFrames = 200;
      const ptFrameCount = 10;
      const chunkFrames = 100;
      const overlapFrames = 20;
      const totalSteps = 1;
      const cfgStrength = 0;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      // 不传 onChunkMel（undefined）
      await diffusion.runDiffusionLoopChunked(
        makeSessions(), xt, totalFrames, ptMelData, ptFrameCount,
        combinedCond, totalSteps, cfgStrength, 0.75, false,
        () => {}, 0, 100, false, chunkFrames, overlapFrames
      );

      // 2 chunks × 1 step × 1 run = 2 runs（提交区间 [0,100) + [100,200)）
      expect(runCalls).to.have.lengthOf(2);
    });
  });
});
