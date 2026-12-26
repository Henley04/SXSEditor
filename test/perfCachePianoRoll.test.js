'use strict';
/**
 * 钢琴卷帘（主窗口）脏键门控 —— 主时间轴动一下不该把卷帘整块重画。
 *
 * 回归背景：renderFragmentTimeline 末尾无条件调 renderPianoRoll（"卷帘不自己挂
 * 监听"的设计前提），而卷帘有**独立的**滚动/缩放。于是主时间轴横向滚动、Ctrl+
 * 滚轮缩放、分页跟随每帧都会把键盘、网格、全部可见音符、标尺整块重画一遍 ——
 * 画面根本没变，纯粹白烧帧预算。
 *
 * 修复：卷帘入口按脏键判断（notes 引用 + notesVersion 代数 + 几何 + 选集 +
 * 主题 + 语言 + 拍号 + 容器尺寸/DPR），键不变就跳过 chrome + canvas，但
 * **overlay 必须照旧每帧重画**（播放头画在那一层）。
 *
 * 本文件锁住三件事：
 *   · 输入不变时主画布一条绘制指令都不发，overlay 照旧有绘制；
 *   · 每一个会改变主画布/头部的输入都确实把键顶翻（逐项列出，漏一项就是 bug）；
 *   · 播放头更新只刷 overlay，绝不依赖主画布重绘。
 *
 * 判据用"记录型上下文"（见 test/setup.js）：主画布每次全量重绘以一次
 * clearRect 开头，overlay 每次也以 clearRect 开头，因此 clearRect 计数就是
 * "这一帧到底画没画"的直接读数。
 */
const { expect } = require('chai');

const W = 1200;
const H = 420;

function installDom() {
  savedBodyNodes = Array.from(document.body.childNodes);
  document.body.innerHTML = `
    <div id="workspace">
      <div id="workspace-row">
        <div id="singer-list"></div>
        <div id="fragment-canvas-container">
          <canvas id="fragment-canvas"></canvas>
          <canvas id="fragment-playhead-canvas"></canvas>
        </div>
      </div>
      <div id="timeline-splitter"></div>
      <div id="piano-roll-panel">
        <div id="piano-roll-header">
          <span id="pr-frag-dot"></span>
          <b id="pr-frag-name"></b>
          <span id="pr-frag-meta"></span>
        </div>
        <div id="piano-roll-container">
          <canvas id="piano-roll"></canvas>
          <canvas id="piano-roll-overlay"></canvas>
          <p id="pr-a11y-status"></p>
          <div id="pr-empty"></div>
        </div>
      </div>
    </div>
  `;
  // initPianoRoll 一次取齐所有节点，缺一个就整体不初始化（非主窗口页面的入口守卫）。
  // #fragment-timeline 是分隔条拖拽的锚点，这里只需要存在。
  const timeline = document.createElement('div');
  timeline.id = 'fragment-timeline';
  document.getElementById('workspace-row').appendChild(timeline);

  const container = document.getElementById('piano-roll-container');
  Object.defineProperty(container, 'clientWidth', { value: W, configurable: true });
  Object.defineProperty(container, 'clientHeight', { value: H, configurable: true });
  return container;
}

const { state, trackManager, dom } = require('../src/renderer/state.js');
const pianoRoll = require('../src/renderer/pianoRoll/index.js');
const { stopPlayheadAnimation, stopExclusivePlayback } = require('../src/renderer/audioPlayback.js');
const { PR_LAYOUT, pr, touchNotesIndex, touchNotesContent } = require('../src/renderer/pianoRoll/state.js');
const { invalidateCanvasThemeCache } = require('../src/themes/canvasTheme.js');

const { initPianoRoll, renderPianoRoll, drawPianoRollPlayhead } = pianoRoll;

let container = null;
// 本文件会把 body 换成一整套主窗口节点。换掉之前先把原有子节点按**引用**存好，
// 结束后原样换回：别的测试文件在 require 期就把 canvas 绑进了模块，innerHTML
// 重建出来的新节点不是它们手里的那一个，detached 检查会让后续用例全部画不出东西。
let savedBodyNodes = null;

/** 主画布 / overlay 的"画过几次"读数（每次全量绘制一次 clearRect）。 */
function canvasPaints() {
  return document.getElementById('piano-roll').getContext('2d').__ops('clearRect').length;
}
function overlayPaints() {
  return document.getElementById('piano-roll-overlay').getContext('2d').__ops('clearRect').length;
}
function resetCounters() {
  document.getElementById('piano-roll').getContext('2d').__reset();
  document.getElementById('piano-roll-overlay').getContext('2d').__reset();
  if (dom.fragmentCanvas) dom.fragmentCanvas.getContext('2d').__reset();
}

function seedNotes() {
  const notes = [];
  for (let i = 0; i < 40; i++) {
    notes.push({ id: i + 1, start: i * 0.5, duration: 0.45, pitch: 60 + (i % 12), lyric: 'la' });
  }
  return notes;
}

let singer = null;
let fragment = null;

/** 恢复成已知状态，并保证从"全量画一次"起算。 */
function resetAll() {
  trackManager.clearAll();
  singer = trackManager.addSinger({ name: 'S', type: 'singer' });
  fragment = trackManager.addFragment({
    singerId: singer.id,
    startTime: 8,
    duration: 32,
    name: '分片A',
    notes: seedNotes(),
  });
  state.project.bpm = 120;
  state.project.timeSignature = [4, 4];
  state.selectedFragmentId = fragment.id;
  pr.selected.clear();
  pr.hoverId = null;
  pr.marquee = null;
  pr.playheadSeconds = null;
  pr.playheadPaused = true;
  pr.scrollX = 0;
  pr.scrollY = 0;
  pr.beatWidth = 30;
  pr.rowHeight = 18;
  pr.renderKey = null; // 键清空 = 下一次必然全量画一遍（用例起点）
  renderPianoRoll();
  resetCounters();
}

describe('钢琴卷帘脏键 — 跳过重绘但不跳过播放头', () => {
  before(() => {
    // 用户偏好从 localStorage 恢复；先清掉，免得上一个用例文件留下的缩放值
    // 改变本文件的期望几何（走位对不上会让断言变成"碰巧过"）。
    window.localStorage.clear();
    container = installDom();
    initPianoRoll();
  });

  beforeEach(() => {
    resetAll();
  });

  after(() => {
    // 本文件只画卷帘，但 initPianoRoll 与时间轴模块会把 audioPlayback 的
    // 循环/可见性监听一起带起来。不拆干净，后面的 playhead 用例会看到
    // 重复注册的恢复路径（setHidden(false) 一次排队两帧）。
    state.isPlaying = false;
    state.playheadRaf = null;
    stopExclusivePlayback();
    stopPlayheadAnimation();
    // initPianoRoll 会装 autoRelayout（它挂 document 级 visibilitychange，
    // 恢复可见时 schedule 一帧 rAF）。不卸载，后面的 playhead 用例把
    // setHidden(false) 一次派发改成两帧，断言就从 1 变 2。
    if (Array.isArray(state._ipcCleanups)) {
      for (const cleanup of state._ipcCleanups) {
        try { cleanup(); } catch (_) { /* 单个清理失败不影响其余 */ }
      }
      state._ipcCleanups = [];
    }
    window.dispatchEvent(new window.Event('beforeunload'));
    if (savedBodyNodes) {
      document.body.replaceChildren(...savedBodyNodes);
      savedBodyNodes = null;
    }
    // pr.dom 仍指着本文件创建的那批节点；清掉初始化标记，后续若有人重新
    // initPianoRoll，会重新量测/绑定，而不是继续往已摘除的画布上画。
    pr.initialized = false;
    pr.dom = null;
  });

  describe('输入不变：主画布零指令，overlay 照旧', () => {
    it('同一状态再渲染一次：主画布一条绘图指令都不发', () => {
      renderPianoRoll();
      expect(canvasPaints(), '主画布不该被清屏重画').to.equal(0);
      const canvas = document.getElementById('piano-roll');
      expect(canvas.getContext('2d').__calls.length, '主画布不该有任何绘制指令').to.equal(0);
    });

    it('overlay 每帧照旧重画（播放头不能跟着卡住）', () => {
      renderPianoRoll();
      expect(overlayPaints()).to.equal(1);
      renderPianoRoll();
      expect(overlayPaints()).to.equal(2);
    });

    it('头部文案在键命中时不被重写（黑盒探针：写入哨兵值看它是否被覆盖）', () => {
      renderPianoRoll(); // 键命中 → 头部跳过
      pr.dom.fragMeta.textContent = 'SENTINEL';
      pr.dom.fragName.textContent = 'SENTINEL';
      renderPianoRoll();
      expect(pr.dom.fragMeta.textContent, '键命中时头部不该重写').to.equal('SENTINEL');
      expect(pr.dom.fragName.textContent).to.equal('SENTINEL');

      // 换一个会改变头部的输入（分片名） → 头部必须重写
      fragment.name = '分片B';
      renderPianoRoll();
      expect(pr.dom.fragName.textContent).to.equal('分片B');
      expect(pr.dom.fragMeta.textContent).to.not.equal('SENTINEL');
    });
  });

  describe('主时间轴的滚动/缩放与卷帘无关', () => {
    it('只改主时间轴的 scrollX / zoomX：卷帘主画布不重画', () => {
      state.fragmentScrollX = 900;
      state.fragmentZoomX = 2.5;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(0);
      state.fragmentZoomX = 0.5;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(0);
    });

    it('整条时间轴重绘（renderFragmentTimeline）也不会顺带重画卷帘', () => {
      // 与 gridCacheScroll.test.js 同一套最小 DOM：时间轴自身也要画得出来，才谈得上
      // "它画它的，卷帘不跟着画"。
      dom.singerListEl = document.getElementById('singer-list');
      dom.fragmentContainer = document.getElementById('fragment-canvas-container');
      dom.fragmentCanvas = document.getElementById('fragment-canvas');
      dom.fragmentPlayheadCanvas = document.getElementById('fragment-playhead-canvas');
const { renderFragmentTimeline } = require('../src/renderer/timelineRenderer.js');

      renderFragmentTimeline();
      expect(canvasPaints(), '时间轴重绘不该把卷帘整块重画').to.equal(0);

      state.fragmentScrollX = 600; // 主时间轴横向滚动
      renderFragmentTimeline();
      expect(canvasPaints(), '横向滚动时卷帘内容没变，不该重画').to.equal(0);
      expect(overlayPaints(), 'overlay 仍每帧重画').to.be.greaterThan(0);
    });
  });

  describe('会改变画面的每一个输入都必须顶翻键', () => {
    it('卷帘自己的横向滚动', () => {
      pr.scrollX = 120;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('卷帘自己的纵向滚动', () => {
      pr.scrollY = 40;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('卷帘自己的横向缩放（beatWidth）', () => {
      pr.beatWidth = 44;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('卷帘自己的行高（rowHeight）', () => {
      pr.rowHeight = 24;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('选中集合内容变化', () => {
      pr.selected.add(3);
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

it('选中集合内容相同（清空后重新选中同一批）不重画', () => {
      pr.selected.add(3);
      pr.selected.add(9);
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);

      // 清空后重新选中同一批：成员相同就是同一幅画
      pr.selected.clear();
      pr.selected.add(3);
      pr.selected.add(9);
      resetCounters();
      renderPianoRoll();
      expect(canvasPaints(), '成员相同就是同一幅画，不该重画').to.equal(0);
    });

    it('音符被删掉后，选中集合里的死 id 仍会被剪掉（剪枝没被门控跳过）', () => {
      pr.selected.add(3);
      pr.selected.add(9);
      renderPianoRoll();
      expect(pr.selected.size).to.equal(2);

      // 模拟"音符被删/被外部改写"：换新数组（撤销、编辑器回写都是这条路径）
      fragment.notes = fragment.notes.filter((n) => n.id !== 3);
      resetCounters();
      renderPianoRoll();
      expect(canvasPaints(), '内容变了必须重画').to.equal(1);
      expect([...pr.selected], '死 id 必须被剪掉').to.deep.equal([9]);
    });

    it('音符原地改动（拖动/改长度/量化后 touchNotesIndex）', () => {
      fragment.notes[0].start = 0.25;
      touchNotesIndex();
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('歌词就地输入后 touchNotesContent（不经索引，必须手动声明）', () => {
      fragment.notes[1].lyric = '新的字';
      touchNotesContent();
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('音符换成新数组（撤销/重做、编辑器回写、MCP 改写）', () => {
      fragment.notes = fragment.notes.map((n) => ({ ...n }));
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('音符条数变化（头部"共 N 个音符"）', () => {
      // 只 push 不碰索引/代数：专测"长度"这一路独立信号（外部工具直接塞数组时
      // 未必经过卷帘的编辑入口）。
      fragment.notes.push({ id: 999, start: 30, duration: 1, pitch: 64, lyric: 'la' });
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('分片几何 / 颜色 / 名字（网格、分片范围遮罩、音符配色、头部）', () => {
      fragment.startTime = 12;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);

      resetCounters();
      fragment.duration = 48;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);

      resetCounters();
      fragment.color = '#ff8800';
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);

      resetCounters();
      fragment.name = '改过名';
      renderPianoRoll();
      expect(canvasPaints(), '名字只影响头部，仍要走一次（键是 chrome+canvas 合用的）').to.equal(1);
    });

    it('主题切换（canvasTheme 缓存失效 → 配色对象换新）', () => {
      document.documentElement.style.setProperty('--bg-panel', '#123456');
      invalidateCanvasThemeCache();
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
      document.documentElement.style.removeProperty('--bg-panel');
      invalidateCanvasThemeCache();
    });

    it('DPR 变化（画布位图尺寸必须跟着重建）', () => {
      const original = window.devicePixelRatio;
      Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
      // 位图尺寸同步（CSS 像素 × dpr）
      expect(document.getElementById('piano-roll').width).to.equal(Math.round(W * 2));
      Object.defineProperty(window, 'devicePixelRatio', { value: original, configurable: true });
    });

    it('容器尺寸变化（画布尺寸与可见拍数/音高范围都变）', () => {
      Object.defineProperty(container, 'clientWidth', { value: W - 200, configurable: true });
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
      expect(document.getElementById('piano-roll').width).to.equal(W - 200);

      resetCounters();
      Object.defineProperty(container, 'clientWidth', { value: W, configurable: true });
      renderPianoRoll();
      expect(canvasPaints(), '变回来同样要重画（尺寸是键的一部分）').to.equal(1);
    });

    it('拍号变化（纵向网格疏密、小节号、头部"第 X-Y 小节"）', () => {
      state.project.timeSignature = [6, 8];
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
    });

    it('9/8 网格与标尺对齐，缩小时只隐藏普通拍线', () => {
      state.project.timeSignature = [9, 8];
      for (const width of [30, 10]) {
        resetCounters();
        pr.beatWidth = width;
        pr.scrollX = 27;
        renderPianoRoll();
        const ctx = pr.dom.canvas.getContext('2d');
        const xAt = beat => PR_LAYOUT.keyboardWidth + beat * width - pr.scrollX;
        const xs = ctx.__ops('moveTo').filter(({ args }) => args[1] === PR_LAYOUT.rulerHeight)
          .map(({ args }) => args[0]);
        const label = ctx.__ops('fillText').find(({ args }) => args[0] === '2');
        expect(label.args[1]).to.equal(xAt(4.5) + 5);
        expect(xs).to.include(xAt(4.5) + 0.5);
        expect(xs.filter(x => x === xAt(9) + 0.5)).to.have.length(1);
        expect(xs.includes(xAt(4) + 0.5)).to.equal(width === 30);
      }
    });

    it('分片切换 / 清空选择', () => {
      const other = trackManager.addFragment({
        singerId: singer.id,
        startTime: 40,
        duration: 16,
        name: '分片C',
        notes: [{ id: 1, start: 0, duration: 2, pitch: 62, lyric: 'la' }],
      });
      state.selectedFragmentId = other.id;
      renderPianoRoll();
      expect(canvasPaints()).to.equal(1);
      expect(pr.dom.fragName.textContent).to.equal('分片C');

      resetCounters();
      state.selectedFragmentId = null;
      renderPianoRoll();
      expect(canvasPaints(), '没有选中分片时也要重画（画空面板底座）').to.equal(1);
      expect(pr.dom.empty.hidden).to.equal(false);
    });
  });

  describe('播放头：只刷 overlay，不依赖主画布重绘', () => {
    it('drawPianoRollPlayhead 每帧更新位置，主画布不被碰', () => {
      drawPianoRollPlayhead(4.2, { isPaused: false });
      expect(canvasPaints(), '播放头更新不该重画主画布').to.equal(0);
      expect(overlayPaints()).to.equal(1);
      expect(pr.playheadSeconds).to.equal(4.2);
      expect(pr.playheadPaused).to.equal(false);

      // 连续多帧都要画（否则播放中播放头会停在第一帧）
      for (let i = 0; i < 5; i++) drawPianoRollPlayhead(4.3 + i * 0.05, { isPaused: false });
      expect(overlayPaints(), '每帧一次 overlay 重画').to.equal(6);
      expect(canvasPaints()).to.equal(0);
    });

    it('同一帧里"主画布跳过 + 播放头更新"两条都不丢', () => {
      renderPianoRoll(); // 键命中，只刷 overlay
      drawPianoRollPlayhead(2.0, { isPaused: false });
      expect(canvasPaints()).to.equal(0);
      expect(overlayPaints()).to.equal(2);
    });
  });
});
