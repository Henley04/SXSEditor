'use strict';
/**
 * 伴奏波形条带缓存回归：页内平移 / 播放头分页跟随 / 拖动伴奏StartTime期间不得重建波形。
 *
 * 现场（用户报告）：伴奏轨道的波形绘制对性能影响很大。根因是每帧重绘时都对
 * 视口内每个像素列重算峰值并 stroke 一条几千段的竖线路径 —— 而播放头分页跟随
 * 动画会连续 ~18 帧改写 scrollX（与 gridCacheScroll 同一现场），右键平移和
 * 拖动伴奏块更是每帧一次 renderFragmentTimeline。
 *
 * 修复：波形改为离屏条带缓存，按**块内坐标**锚定 + 按视口量化分页（覆盖 2 个
 * 视口宽）：波形竖线只取决于「块内像素列 → 样本区间」映射，与块的世界位置
 * accX 无关，所以拖动 StartTime 不改键；页内平移只做一次带偏移的 drawImage；
 * 跨页 / 缩放（accWidth 变）/ 音频重载 / 峰值表建完才重建。这里锁住：
 *   · 页内小步滚动（跟随动画的典型步长）不触发条带重建，只有 blit；
 *   · 拖动伴奏StartTime（accX 变化）页内不重建；
 *   · blit 的目标/源几何正确（dy = 行内块顶，dh = FRAGMENT_HEIGHT，源 x 随块内锚点）；
 *   · 跨页重建一次后新页内继续命中；缩放变化（accWidth 变）重建；
 *   · 音频缓冲引用变化（重载音频）重建。
 */
const { expect } = require('chai');

const { state, dom, trackManager } = require('../src/renderer/state.js');
const {
  renderFragmentTimeline,
  invalidateGridCache,
  invalidateWaveformStrips,
} = require('../src/renderer/timelineRenderer.js');

function installDom() {
  document.body.innerHTML = `
    <div id="singer-list"></div>
    <div id="fragment-canvas-container">
      <canvas id="fragment-canvas"></canvas>
      <canvas id="fragment-playhead-canvas"></canvas>
    </div>
  `;
  const container = document.getElementById('fragment-canvas-container');
  Object.defineProperty(container, 'clientWidth', { value: 1200, configurable: true });
  Object.defineProperty(container, 'clientHeight', { value: 460, configurable: true });
  dom.singerListEl = document.getElementById('singer-list');
  dom.fragmentContainer = container;
  dom.fragmentCanvas = document.getElementById('fragment-canvas');
  dom.fragmentPlayheadCanvas = document.getElementById('fragment-playhead-canvas');
}

function seedProject() {
  trackManager.clearAll();
  const singer = trackManager.addSinger({ name: 'Acc', type: 'accompaniment' });
  // 10s@48kHz 的单声道缓冲。audioDuration 决定块宽（60s @120bpm = 120 拍 = 4800px），
  // 与缓冲长度无需一致：samplesPerPixel 只依赖 buf.length / accWidth。
  singer.audioBuffer = new Float32Array(480000);
  for (let i = 0; i < singer.audioBuffer.length; i++) {
    singer.audioBuffer[i] = Math.sin(i / 97) * 0.5;
  }
  singer.audioDuration = 60;
  state.project.bpm = 120;
  state.project.timeSignature = [4, 4];
  state.fragmentZoomX = 1;
  state.fragmentScrollX = 0;
  state.fragmentScrollY = 0;
  invalidateGridCache();
  invalidateWaveformStrips();
  return singer;
}

function mainCtx() { return dom.fragmentCanvas.getContext('2d'); }

/** 主画布最近一次 drawImage blit 的离屏条带（伴奏 blit 在网格 blit 之后）。 */
function lastBlittedStrip() {
  const ops = mainCtx().__ops('drawImage');
  if (!ops.length) return null;
  return ops[ops.length - 1].args[0];
}

/** 条带离屏 canvas 自上次以来的 stroke 次数（>0 表示发生了重建）。 */
function stripStrokeCount() {
  const strip = lastBlittedStrip();
  if (!strip || !strip.getContext) return 0;
  return strip.getContext('2d').__ops('stroke').length;
}

describe('伴奏波形条带缓存 — 平移/跟随/拖动期间不重建', () => {
  beforeEach(() => {
    installDom();
    seedProject();
    state.isPlaying = false;
  });

  it('首次渲染：波形 blit 一张离屏条带，目标几何正确', () => {
    renderFragmentTimeline();
    const strip = lastBlittedStrip();
    expect(strip, '应 blit 一张离屏波形条带').to.not.equal(null);
    // 9 参数形式的 blit：末尾 (dx, dy, dw, dh)。单行伴奏：块顶 = HEADER+4，
    // 块高 = FRAGMENT_HEIGHT。
    const blit = mainCtx().__ops('drawImage').slice(-1)[0];
    expect(blit.args.length).to.equal(9);
    expect(blit.args[6]).to.equal(24 + 4);   // dy = fragY
    expect(blit.args[8]).to.equal(60);       // dh = FRAGMENT_HEIGHT
    // 竖线只画进条带一次（重建恰好一次）
    expect(stripStrokeCount(), '首次渲染条带应重建一次').to.equal(1);
  });

  it('页内小步滚动：条带不重建，只有带偏移的 drawImage', () => {
    renderFragmentTimeline();
    const strip = lastBlittedStrip();
    strip.getContext('2d').__reset();

    // 跟随动画的典型步长：视口 1200px，页内 100→260px 小步前进
    for (let x = 100; x <= 260; x += 20) {
      state.fragmentScrollX = x;
      renderFragmentTimeline();
    }
    expect(stripStrokeCount(), '页内滚动不应重建波形条带').to.equal(0);
    // 每帧仍有 blit（网格 + 波形各一次）
    expect(mainCtx().__ops('drawImage').length).to.be.at.least(2);
  });

  it('跨页重建一次后新页内继续命中，blit 源 x 随块内锚点', () => {
    state.fragmentScrollX = 0;
    renderFragmentTimeline();
    const strip = lastBlittedStrip();
    strip.getContext('2d').__reset();
    // 跳到下一页（>1200）：块内锚点变化，条带必须重建
    state.fragmentScrollX = 1300;
    renderFragmentTimeline();
    expect(stripStrokeCount(), '跨页应重建一次').to.equal(1);
    lastBlittedStrip().getContext('2d').__reset();

    // 新页内小步滚动不再重建
    for (let x = 1320; x <= 1500; x += 30) {
      state.fragmentScrollX = x;
      renderFragmentTimeline();
    }
    expect(stripStrokeCount(), '新页内不应重复重建').to.equal(0);

    // blit 几何（accX=0、accWidth=4800、视口 1200、scrollX=1500）：
    // rel=1500 → 块内锚点 1200；可见块内区间 [1499, 2701]，源 x = (bx0−锚点)×dpr。
    const blit = mainCtx().__ops('drawImage').slice(-1)[0];
    const dpr = global.window.devicePixelRatio || 1;
    expect(blit.args[5]).to.equal(1499);                            // dx = accX + bx0
    expect(blit.args[1]).to.be.closeTo((1499 - 1200) * dpr, 0.001); // srcX
  });

  it('拖动伴奏StartTime（accX 变化）页内不重建', () => {
    // 先把块拖到视口内：StartTime=100 拍 → accX=4000；scrollX=4200 → rel=200（页 0）
    const singer = trackManager.getSingers()[0];
    singer.accompanimentStartTime = 100;
    state.fragmentScrollX = 4200;
    renderFragmentTimeline();
    expect(stripStrokeCount(), '拖动后首帧应重建一次').to.equal(1);
    lastBlittedStrip().getContext('2d').__reset();

    // 拖动 StartTime 只平移块（accX 变化、rel 变化但不跨块内页边界）→ 键不变
    for (let start = 101; start <= 104; start++) {
      trackManager.updateSinger(singer.id, { accompanimentStartTime: start });
      renderFragmentTimeline();
    }
    expect(stripStrokeCount(), '拖动 StartTime 不应重建条带').to.equal(0);
    // 每帧仍有 blit，且目标随 accX 平移（最后一帧 accX = 104*40 = 4160）
    const blit = mainCtx().__ops('drawImage').slice(-1)[0];
    expect(blit.args[5]).to.be.at.least(4160 - 1); // dx = accX + bx0 ≥ accX - 1

    // 继续左拖跨过块内页边界（rel 从 40 扫过 0 变负）：只补一次重建，随后继续命中
    for (let start = 105; start <= 110; start++) {
      trackManager.updateSinger(singer.id, { accompanimentStartTime: start });
      renderFragmentTimeline();
    }
    expect(stripStrokeCount(), '跨块内页界只重建一次').to.equal(1);
  });

  it('缩放变化（accWidth 变，键变化）触发重建', () => {
    renderFragmentTimeline();
    lastBlittedStrip().getContext('2d').__reset();
    state.fragmentZoomX = 2; // beatWidth 40→80，块宽 accWidth 加倍
    renderFragmentTimeline();
    expect(stripStrokeCount(), '缩放后应重建条带').to.equal(1);
  });

  it('音频缓冲引用变化（重载音频）触发重建', () => {
    renderFragmentTimeline();
    lastBlittedStrip().getContext('2d').__reset();
    const singers = trackManager.getSingers();
    singers[0].audioBuffer = new Float32Array(480000);
    renderFragmentTimeline();
    expect(stripStrokeCount(), '换音频后应重建条带').to.equal(1);
  });
});
