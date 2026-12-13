'use strict';
/**
 * 钢琴键层缓存 — 垂直滚动时键位必须跟着 scrollY 走。
 *
 * 回归背景：缓存位图按「量化到整数个键高」的 scrollY 绘制，但首版把**原始**
 * scrollY 记成了 blit 基准，且 drawImage 的源/目标偏移相等（线性映射恒等），
 * 内容根本不位移：音符行随滚动移动，左侧键列却停在上一档，错开最多半个键高；
 * 位图又没有留边距，边缘还会随滚动露出空白条。
 *
 * 断言只看记录型上下文：键层画布上每次 render 只有一条 drawImage（整张位图
 * 贴到某个 y），位图里每个键标签的 y 可直接读出，两者相加就是键在屏幕上的位置。
 */
const { expect } = require('chai');
const { HEADER_HEIGHT, NOTE_HEIGHT } = require('../src/fragmentEditor/constants.js');

const W = 900;
const H = 520;
// C4：标签唯一，便于在位图的 fillText 记录里定位；640 恰是量化档边界
// （640 = 40 × NOTE_HEIGHT），且此时 C4 落在视口内。
const PROBE_PITCH = 60;
const PROBE_LABEL = 'C4';
const BASE_SCROLL_Y = 640;

// canvasRenderer 在模块加载期直接取 #piano-roll / #piano-keys 的上下文。
// 其他测试文件（staticCacheScroll 等）在 before 里建画布，单独跑会崩；本文件
// 必须在全量跑前（字母序 p 之前没有建画布的）和单独跑时都能加载，所以顶层就确保存在。
for (const id of ['piano-roll', 'piano-keys']) {
  if (!document.getElementById(id)) {
    const c = document.createElement('canvas');
    c.id = id;
    document.body.appendChild(c);
  }
}

const state = require('../src/fragmentEditor/state.js');
const cr = require('../src/fragmentEditor/canvasRenderer');
// 只动本文件需要的那一点 DOM，并在 after 里原样恢复：全量跑时 mocha 先加载全部
// 用例文件、按序执行，别的测试模块绑定着同一个文档里的节点，整体替换
// document.body 会让那些绑定节点脱离文档。
let savedRaf;
let wrap = null;
let addedWrap = null;
let displacedRoll = null;
let prevWidthDesc;
let prevHeightDesc;

function installDom() {
  const bound = cr.canvas;
  wrap = document.getElementById('piano-roll-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'piano-roll-wrap';
    addedWrap = wrap;
    document.body.appendChild(wrap);
  }
  prevWidthDesc = Object.getOwnPropertyDescriptor(wrap, 'clientWidth');
  prevHeightDesc = Object.getOwnPropertyDescriptor(wrap, 'clientHeight');
  Object.defineProperty(wrap, 'clientWidth', { value: W, configurable: true });
  Object.defineProperty(wrap, 'clientHeight', { value: H, configurable: true });

  if (bound.parentElement !== wrap) {
    // canvasRenderer 在模块加载时绑定了一个 canvas 节点；它可能被别的测试文件
    // 换出文档，此时文档里会有另一个 #piano-roll。把绑定节点换回来，
    // render() 才不会因 detached 提前返回。
    const live = document.getElementById('piano-roll');
    if (live && live !== bound) {
      displacedRoll = live;
      live.replaceWith(bound);
    } else {
      wrap.appendChild(bound);
    }
  }
}

function restoreDom() {
  restoreSize('clientWidth', prevWidthDesc);
  restoreSize('clientHeight', prevHeightDesc);
  if (displacedRoll) cr.canvas.replaceWith(displacedRoll);
  if (addedWrap) addedWrap.remove();
}

function restoreSize(prop, desc) {
  if (desc) Object.defineProperty(wrap, prop, desc);
  else delete wrap[prop];
}

function installSyncRaf() {
  savedRaf = global.requestAnimationFrame;
  global.requestAnimationFrame = (cb) => { cb(0); return 0; };
}
function restoreRaf() {
  // 原值可能是 undefined（setup.js 不设全局 rAF）：照原样还原会让后续测试文件的
  // 异步续体崩在 requestAnimationFrame is not a function，此时保留本文件的同步桩。
  if (savedRaf !== undefined) global.requestAnimationFrame = savedRaf;
}

/** 键标签（label 中心）在 scrollY 下应处的屏幕 y。 */
function liveLabelY(scrollY) {
  return HEADER_HEIGHT + (127 - PROBE_PITCH) * NOTE_HEIGHT - scrollY + NOTE_HEIGHT / 2;
}

/** 最近一次键层 blit：返回位图、目标 y 与目标高度（3/5/9 参 drawImage 都认）。 */
function lastKeysBlit() {
  const ops = cr.pianoKeysCtx.__ops('drawImage');
  if (!ops.length) return null;
  const args = ops[ops.length - 1].args;
  const nine = args.length >= 9;
  return {
    bitmap: args[0],
    destY: nine ? args[6] : args[2],
    destH: nine ? args[8] : args[4],
  };
}

/**
 * 位图里某个键标签的 y（记录坐标，translate 前）；没画则返回 null。
 * mock 记录的是逻辑坐标（fillText 的 y 参数），真实位图坐标要加上
 * PIANO_KEYS_CACHE_MARGIN（位图第 MARGIN 行对应屏幕 y=0）。
 */
function bitmapLabelY(bitmap, label) {
  const ops = bitmap.getContext('2d').__ops('fillText');
  // 取**最后一次**绘制，而不是 find() 的第一条：位图 canvas 在多个用例间复用，
  // 记录型上下文会累积历史绘制；跨量化档重建时，位图里同一标签会以不同 y
  // 再画一遍，第一条属于旧基准，拿它断言只会测到上一帧的内容。
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i].args[0] === label) return ops[i].args[2];
  }
  return null;
}

/** 渲染一帧并返回这一帧的键层 blit。 */
function renderAt(scrollY) {
  cr.pianoKeysCtx.__reset();
  state.setScrollY(scrollY);
  cr.render();
  const blit = lastKeysBlit();
  expect(blit, `scrollY=${scrollY} 应 blit 一张离屏键层`).to.not.equal(null);
  return blit;
}

describe('钢琴键层缓存 — 垂直滚动时键位跟随 scrollY', () => {
  before(() => {
    // 模块已在顶层 require；这里只需把绑定的 canvas 放进受控尺寸的容器。
    installDom();
    cr.invalidateLayoutCache();
    installSyncRaf();
  });
  after(() => { restoreRaf(); restoreDom(); });
  beforeEach(() => {
    cr.invalidateLayoutCache();
    state.setNotes([]);
    state.setCurrentProject({ bpm: 120, timeSignature: [4, 4] });
    state.setCurrentFragment({ id: 1, duration: 256 });
    state.setZoomX(1);
    state.setScrollX(0);
    state.setScrollY(0);
    cr.invalidateStaticCache();
    cr.invalidatePianoKeysCache();
    cr.ctx.__reset();
    cr.pianoKeysCtx.__reset();
  });

  it('同一量化档内滚动：不重建位图，整张位图随 scrollY 平移', () => {
    const first = renderAt(BASE_SCROLL_Y);
    const bitmapCtx = first.bitmap.getContext('2d');
    bitmapCtx.__reset();

    for (const scrollY of [641, 643, 645, 647]) {
      const blit = renderAt(scrollY);
      expect(blit.bitmap, `scrollY=${scrollY} 同档内不应换位图`).to.equal(first.bitmap);
      expect(bitmapCtx.__ops('strokeRect').length, `scrollY=${scrollY} 同档内不应重画键位`).to.equal(0);
      // 滚动 +Δ → 内容上移 Δ
      expect(blit.destY - first.destY, `scrollY=${scrollY} 位图应随滚动平移`)
        .to.be.closeTo(-(scrollY - BASE_SCROLL_Y), 1e-9);
    }
  });

  it('键位与音符行对齐：同档内与跨档重建后都落在公式给出的位置', () => {
    // 640→647 同档；648 跨档（round(40.5)=41）；656/700 为整档与远离基准
    for (const scrollY of [640, 645, 647, 648, 656, 700]) {
      const blit = renderAt(scrollY);
      const labelY = bitmapLabelY(blit.bitmap, PROBE_LABEL);
      expect(labelY, `scrollY=${scrollY} 位图里应有 ${PROBE_LABEL} 标签`).to.be.a('number');
      // 屏幕 y = destY + 记录坐标 + MARGIN（位图第 MARGIN 行对应屏幕 y=0）；
      // 平移量对齐到整设备像素（dpr=1），所以与精确位置最多差 0.5px。
      expect(blit.destY + labelY + cr.PIANO_KEYS_CACHE_MARGIN, `scrollY=${scrollY} 键位错位`)
        .to.be.closeTo(liveLabelY(scrollY), 0.5 + 1e-9);
    }
  });

  it('整档滚动时键位精确对齐', () => {
    for (const scrollY of [624, 640, 656, 672]) {
      const blit = renderAt(scrollY);
      const labelY = bitmapLabelY(blit.bitmap, PROBE_LABEL);
      expect(labelY).to.be.a('number');
      expect(blit.destY + labelY + cr.PIANO_KEYS_CACHE_MARGIN, `scrollY=${scrollY}`).to.be.closeTo(liveLabelY(scrollY), 1e-9);
    }
  });

  it('位图始终盖满键列：逐像素滚动也不露边缘空白', () => {
    for (let scrollY = 630; scrollY <= 672; scrollY += 1) {
      const blit = renderAt(scrollY);
      expect(blit.destY, `scrollY=${scrollY} 顶部不得露出位图外`).to.be.at.most(0);
      expect(blit.destY + blit.destH, `scrollY=${scrollY} 底部不得露出位图外`).to.be.at.least(H);
    }
  });

  it('键列顶底两端（音域边界）同样盖满', () => {
    // 顶部：scrollY≈0 时最高键贴着表头；底部：scrollY≈1552 时最低键贴着画布底
    // （内容高 24 + 128×16 = 2072，视口 520）
    for (const scrollY of [0, 1, 3, 8, 1544, 1552, 1559]) {
      const blit = renderAt(scrollY);
      expect(blit.destY, `scrollY=${scrollY}`).to.be.at.most(0);
      expect(blit.destY + blit.destH, `scrollY=${scrollY}`).to.be.at.least(H);
    }
  });
});
