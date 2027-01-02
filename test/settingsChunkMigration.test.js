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
let normalizeSettings = null;
let ALLOWED_SETTINGS_KEYS = null;
try {
  ({ migrateChunkGeometry, normalizeSettings, ALLOWED_SETTINGS_KEYS } = require('../src/main/settings.js'));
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

describe('FCSinger 本地 ONNX 设置', function () {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

  before(function () {
    if (typeof normalizeSettings !== 'function') this.skip();
  });

  it('移除旧的 fcsingerHome 路径设置，并迁移丢弃历史值', () => {
    expect(ALLOWED_SETTINGS_KEYS).to.not.include('fcsingerHome');
    expect(normalizeSettings({ fcsingerHome: 'D:\\FCSinger-Inference' })).to.not.have.property('fcsingerHome');
  });

  it('设置页不再提供路径输入框，提供 FCSinger/FCSinger2 推理选项', () => {
    const html = src('src/settings.html');
    expect(html).to.not.match(/id="fcsingerHome"/);
    expect(html).to.not.match(/id="fcsingerHomeGroup"/);
    expect(html).to.match(/<option value="fcsinger"/);
    expect(html).to.match(/<option value="fcsinger2"/);
    for (const dict of ['src/i18n/zh-CN.js', 'src/i18n/en.js']) {
      const js = src(dict);
      for (const key of ['inferenceProviderFCSinger:', 'inferenceProviderFCSinger2:', 'inferenceProviderHintFCSinger:', 'inferenceProviderHintFCSinger2:']) {
        expect(js, `${dict} missing ${key}`).to.include(key);
      }
      expect(js).to.not.include('fcsingerHome:');
    }
  });
});
