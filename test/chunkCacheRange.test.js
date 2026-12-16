const { expect } = require('chai');
const { OnnxSVSPipeline } = require('../src/inference/pipeline/index');
const { MEL_DIM, COND_DIM, HOP_SIZE } = require('../src/inference/pipeline/constants');


/**
 * 分块缓存「内容寻址 + 范围覆盖 + 链式失效」契约测试。
 *
 * 只借用 pipeline 的原型方法（不构造实例，避免加载模型/词典）：
 *   _computeCondBlocks / _condBlocksEqual / _chunkCachePut / _chunkCacheFind
 */
function makeStub() {
  const stub = Object.create(OnnxSVSPipeline.prototype);
  stub._chunkCacheMap = null;
  stub._chunkCacheBytes = 0;
  stub._chunkCacheMaxEntries = 128;
  stub._chunkCacheMaxBytes = 384 * 1024 * 1024;
  return stub;
}

function makeCond(totalFrames, ptFrameCount = 0, fill = 0.1) {
  const cond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM);
  cond.fill(fill);
  return cond;
}

function makeEntry({ sig, tier, xtStart, xtEnd, melStart, melEnd, blockHashes, mpKey = 'mp1' }) {
  const mel = new Float32Array((xtEnd - xtStart) * MEL_DIM).fill(0.5);
  const audio = new Float32Array((melEnd - melStart) * HOP_SIZE).fill(0.25);
  return { sig, tier, xtStart, xtEnd, melStart, melEnd, mel, audio, mpKey, blockHashes };
}

function makeQuery({ sig, tier, contextStart, commitStart, chunkEnd, blockHashes }) {
  return { sig, tier, contextStart, commitStart, chunkEnd, blockHashes };
}

describe('chunk cache — 范围覆盖与链式失效', () => {
  const totalFrames = 600;
  const sig = 'stream-v5|opt|32|3|0.75|euler|||fp32|default';

  it('同几何下，大区间条目可覆盖小区间请求（中途停止后续播 / 首块 250 与稳态 500）', () => {
    const stub = makeStub();
    const cond = makeCond(totalFrames);
    const blocks = stub._computeCondBlocks(cond, 0, totalFrames);

    // 同一 tier（同 chunkFrames）：条目覆盖 [0,600)，请求只 [0,100)
    stub._chunkCachePut(makeEntry({
      sig, tier: 500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks,
    }));

    const q = makeQuery({ sig, tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
    const hit = stub._chunkCacheFind(q);
    expect(hit, '同 tier 下大区间应覆盖小区间').to.not.equal(null);
    expect(hit.xtStart).to.equal(0);
    expect(hit.xtEnd).to.equal(600);
  });

  it('跨档不复用：几何已进 sig，tier 必须严格相等', () => {
    const stub = makeStub();
    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
    // 导出档（1500）条目
    stub._chunkCachePut(makeEntry({
      sig, tier: 1500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks,
    }));
    // 预览档（500）请求：即便区间被完整覆盖也不得命中
    // —— 1500/500 的联合窗口不同，产物不等价于"以 500 为目标长度生成的结果"；
    //    也不该让预览的首音延迟优化被上一轮导出的缓存掩盖。
    const q = makeQuery({ sig, tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
    expect(stub._chunkCacheFind(q), '跨档不得命中').to.equal(null);
  });

  it('低档条目不能冒充高档请求（tier 500 不服务 tier 1500）', () => {
    const stub = makeStub();
    const cond = makeCond(totalFrames);
    const blocks = stub._computeCondBlocks(cond, 0, totalFrames);
    stub._chunkCachePut(makeEntry({
      sig, tier: 500, xtStart: 0, xtEnd: 100, melStart: 0, melEnd: 100, blockHashes: blocks,
    }));
    const q = makeQuery({ sig, tier: 1500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
    expect(stub._chunkCacheFind(q)).to.equal(null);
  });

  it('改中间音符：之前的块继续命中，之后的块失效', () => {
    const stub = makeStub();
    const condBefore = makeCond(totalFrames);
    const blocksBefore = stub._computeCondBlocks(condBefore, 0, totalFrames);
    stub._chunkCachePut(makeEntry({
      sig, tier: 500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocksBefore,
    }));

    // 模拟编辑：只改第 4 块（帧 200~250）之后的 cond
    const condAfter = makeCond(totalFrames);
    for (let i = (200) * COND_DIM; i < condAfter.length; i++) condAfter[i] = 0.9;
    const blocksAfter = stub._computeCondBlocks(condAfter, 0, totalFrames);

    // 前缀哈希：第 0~3 块完全相同 → 帧 [0,200) 的请求仍应命中
    expect(blocksAfter[3], '编辑点之前的块哈希必须不变').to.equal(blocksBefore[3]);
    const early = makeQuery({ sig, tier: 500, contextStart: 50, commitStart: 100, chunkEnd: 200, blockHashes: blocksAfter });
    expect(stub._chunkCacheFind(early), '编辑点之前的窗口应命中').to.not.equal(null);

    // 编辑点之后的窗口必须失效
    const late = makeQuery({ sig, tier: 500, contextStart: 250, commitStart: 300, chunkEnd: 400, blockHashes: blocksAfter });
    expect(stub._chunkCacheFind(late), '编辑点之后的窗口必须失效').to.equal(null);
  });

  it('选项变化（sig 不同）一律不命中', () => {
    const stub = makeStub();
    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
    stub._chunkCachePut(makeEntry({
      sig, tier: 1500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks,
    }));
    const q = makeQuery({
      sig: 'stream-v5|opt|48|3|0.75|euler|||fp32|default',
      tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks,
    });
    expect(stub._chunkCacheFind(q)).to.equal(null);
  });

  it('多条命中时取覆盖面最小的条目', () => {
    const stub = makeStub();
    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
    stub._chunkCachePut(makeEntry({ sig, tier: 1500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks }));
    stub._chunkCachePut(makeEntry({ sig, tier: 500, xtStart: 0, xtEnd: 200, melStart: 0, melEnd: 200, blockHashes: blocks }));

    const q = makeQuery({ sig, tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
    const hit = stub._chunkCacheFind(q);
    expect(hit.xtEnd - hit.xtStart).to.equal(200);
  });

  it('音频切片偏移：条目音频覆盖 [melStart, melEnd) 且长度 = (melEnd-melStart)*HOP', () => {
    const stub = makeStub();
    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
    stub._chunkCachePut(makeEntry({ sig, tier: 500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks }));

    const q = makeQuery({ sig, tier: 500, contextStart: 150, commitStart: 200, chunkEnd: 300, blockHashes: blocks });
    const hit = stub._chunkCacheFind(q);
    expect(hit).to.not.equal(null);
    const audioOff = (q.commitStart - hit.melStart) * HOP_SIZE;
    const audioLen = (q.chunkEnd - q.commitStart) * HOP_SIZE;
    expect(audioOff).to.equal(200 * HOP_SIZE);
    expect(hit.audio.subarray(audioOff, audioOff + audioLen).length).to.equal(100 * HOP_SIZE);
  });

  it('seed / Q-Drift 变化必须改变 sig（否则换种子会命中旧块）', () => {
    const stub = makeStub();
    stub._currentSamplerName = 'euler';
    stub._currentCfgScheduleOpts = null;
    stub._currentDynamicThresholdOpts = null;
    stub.modelPrecision = 'fp32';
    stub.vocoderType = 'default';
    stub._currentQDriftEnabled = false;
    stub._diffusion = { getNoiseSeed: () => 1 };

    const spec = { chunkStart: 100, commitStart: 200, chunkEnd: 300 };
    const p = { optionPart: '_opt', chunkTier: 500, condBlocks: null };
    const sigSeed1 = stub._makeChunkCacheQuery(p, spec, 32, 3, 0.75).sig;

    stub._diffusion = { getNoiseSeed: () => 2 };
    const sigSeed2 = stub._makeChunkCacheQuery(p, spec, 32, 3, 0.75).sig;
    expect(sigSeed2, '换 seed 必须换 sig').to.not.equal(sigSeed1);

    stub._diffusion = { getNoiseSeed: () => 1 };
    stub._currentQDriftEnabled = true;
    const sigQd = stub._makeChunkCacheQuery(p, spec, 32, 3, 0.75).sig;
    expect(sigQd, '开关 Q-Drift 必须换 sig').to.not.equal(sigSeed1);
  });

  it('就地更新条目时同步字节账（含 blockHashes），不产生漂移', () => {
    const stub = makeStub();
    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
    stub._chunkCachePut(makeEntry({
      sig, tier: 500, xtStart: 0, xtEnd: 100, melStart: 0, melEnd: 100, blockHashes: blocks,
    }));
    const before = stub._chunkCacheBytes;
    const entry = stub._chunkCacheMap.values().next().value;
    expect(before).to.equal(entry.audio.byteLength + entry.mel.byteLength + blocks.byteLength);

    const newAudio = new Float32Array(100 * HOP_SIZE * 2); // 音频变长
    stub._updateChunkCacheEntry(entry, { audio: newAudio, mpKey: 'mp2' });
    expect(entry.size).to.equal(newAudio.byteLength + entry.mel.byteLength + blocks.byteLength);
    expect(stub._chunkCacheBytes, '字节账必须与条目实际大小一致')
      .to.equal(entry.size);
  });

  it('_condBlocksEqual 逐块比较双通道，任一道不同即未命中', () => {
    const stub = makeStub();
    // 6 个块 × 2 通道（lane A 在前，lane B 在后）
    const laneA = [1, 2, 3, 4, 5, 6];
    const laneB = [11, 12, 13, 14, 15, 16];
    const a = Int32Array.from([...laneA, ...laneB]);
    const bA = Int32Array.from([...laneA.slice(0, 5), 99, ...laneB]);          // 块 5 的 lane A 变
    const bB = Int32Array.from([...laneA, ...laneB.slice(0, 3), 99, ...laneB.slice(4)]); // 块 3 的 lane B 变

    expect(stub._condBlocksEqual(a, bA, 0, 100)).to.equal(true);    // 块 0..1
    expect(stub._condBlocksEqual(a, bA, 0, 250)).to.equal(true);    // 块 0..4
    expect(stub._condBlocksEqual(a, bA, 0, 300)).to.equal(false);   // 块 0..5（块 5 变）
    expect(stub._condBlocksEqual(a, bA, 250, 300)).to.equal(false); // 仅块 5
    expect(stub._condBlocksEqual(a, bB, 150, 200)).to.equal(false); // 仅 lane B 块 3 变
    expect(stub._condBlocksEqual(a, bB, 0, 150)).to.equal(true);    // 块 0..2 未变
  });
});
