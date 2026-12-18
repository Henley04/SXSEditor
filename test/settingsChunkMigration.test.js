const { expect } = require('chai');

/**
 * 分块几何迁移（v1 → v2）。
 *
 * v1 的 `diffStepChunkFrames` 是窗口总长（含 overlap），v2 是每块提交帧数。
 * 若沿用旧值，块间隔会放大约 11%，且设置里的数字与实际音频长度不再对应。
 *
 * settings.js 在模块加载时需要 electron.app，这里只取纯函数；若不可用则跳过。
 */
let migrateChunkGeometry = null;
try {
  ({ migrateChunkGeometry } = require('../src/main/settings.js'));
} catch (_) {
  migrateChunkGeometry = null;
}

describe('设置迁移 — 分块几何 v1 → v2', function () {
  before(function () {
    if (typeof migrateChunkGeometry !== 'function') this.skip();
  });

  it('旧值 500 / overlap 50 → 450（保持提交长度大致不变）', () => {
    const s = migrateChunkGeometry({ previewDiffStepChunkFrames: 500, previewDiffStepOverlapFrames: 50 });
    expect(s.previewDiffStepChunkFrames).to.equal(450);
    expect(s.chunkGeometryVersion).to.equal(2);
  });

  it('幂等：已迁移过的设置不会被再减一次', () => {
    const once = migrateChunkGeometry({ previewDiffStepChunkFrames: 500, previewDiffStepOverlapFrames: 50 });
    const twice = migrateChunkGeometry({ ...once });
    expect(twice.previewDiffStepChunkFrames).to.equal(450);
  });

  it('没有历史值时不写入块大小，只打版本号', () => {
    const s = migrateChunkGeometry({});
    expect(s).to.not.have.property('previewDiffStepChunkFrames');
    expect(s.chunkGeometryVersion).to.equal(2);
  });

  it('不低于下限 100', () => {
    const s = migrateChunkGeometry({ previewDiffStepChunkFrames: 120, previewDiffStepOverlapFrames: 100 });
    expect(s.previewDiffStepChunkFrames).to.equal(100);
  });
});
