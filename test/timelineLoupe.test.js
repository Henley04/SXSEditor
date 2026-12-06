const { expect } = require('chai');
const {
  computeLoupeViewport,
  computeLoupePlacement,
  isTimelineHeaderAt,
  computeTimelinePanScroll,
  computeLoupePanFocus,
  computeTimelineEdgeScroll,
  computeLoupePlayheadBeat,
  findFragmentForPointer,
  findFragmentAtPoint,
  findFragmentAtX,
  showTimelineLoupe,
  hideTimelineLoupe,
  invalidateTimelineLoupeCache,
} = require('../src/renderer/timelineLoupe.js');

const originalRequestAnimationFrame = global.requestAnimationFrame;
const originalCancelAnimationFrame = global.cancelAnimationFrame;
global.requestAnimationFrame = window.requestAnimationFrame.bind(window);
global.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);

// 还原时不能把全局 rAF 写回 undefined：本文件加载时 originalRequestAnimationFrame
// 本就是 undefined（setup.js 只设 global.window，不设全局 rAF），after() 若照原样
// 还原，后续测试文件（如 fragmentPlaybackSession）的异步续体会因
// "requestAnimationFrame is not a function" 崩溃。undefined 时干脆不还原。
function restoreGlobalRaf() {
  if (originalRequestAnimationFrame !== undefined) global.requestAnimationFrame = originalRequestAnimationFrame;
  if (originalCancelAnimationFrame !== undefined) global.cancelAnimationFrame = originalCancelAnimationFrame;
}

function nextFrame() {
  return new Promise(resolve => requestAnimationFrame(resolve));
}

function fragment(overrides = {}) {
  return {
    id: 'f1',
    singerId: 's1',
    name: 'Test fragment',
    startTime: 4,
    duration: 16,
    color: '#5b8def',
    notes: [
      { start: 0, duration: 1, pitch: 60 },
      { start: 7.5, duration: 0.5, pitch: 72 },
    ],
    ...overrides,
  };
}

function options(overrides = {}) {
  return {
    fragment: fragment(),
    focusBeat: 8,
    mode: 'seek',
    activeEdge: null,
    playheadSeconds: 4,
    anchorX: 600,
    anchorY: 300,
    bounds: { top: 100, bottom: 500 },
    bpm: 120,
    timeSignature: [4, 4],
    projectStart: 2,
    ...overrides,
  };
}

describe('主时间轴 MIDI 放大镜', () => {
  beforeEach(() => {
    hideTimelineLoupe();
    invalidateTimelineLoupeCache();
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  });

  after(() => {
    hideTimelineLoupe();
    invalidateTimelineLoupeCache();
    document.querySelector('.timeline-loupe')?.remove();
    restoreGlobalRaf();
  });

  it('放大镜与进度条拖动共用同一个表头命中区域', () => {
    expect(isTimelineHeaderAt(0)).to.equal(true);
    expect(isTimelineHeaderAt(12)).to.equal(true);
    expect(isTimelineHeaderAt(24)).to.equal(true);
    expect(isTimelineHeaderAt(25)).to.equal(false);
    expect(isTimelineHeaderAt(-1)).to.equal(false);

    const fragments = [fragment()];
    const singers = [{ id: 's1', type: 'singer' }];
    expect(findFragmentForPointer(fragments, singers, 161, 12, 40)).to.equal(fragments[0]);
    expect(findFragmentForPointer(fragments, singers, 161, 40, 40)).to.equal(fragments[0]);
  });

  it('普通右键只平移放大镜焦点，Shift 右键保持主时间轴平移', () => {
    expect(computeLoupePanFocus(8, 2, 1, 16, 3, 40)).to.equal(null);
    expect(computeLoupePanFocus(8, 40, 0, 16, 3, 40)).to.equal(9);
    expect(computeLoupePanFocus(8, 80, 0, 16, 3, 40)).to.equal(10);
    expect(computeLoupePanFocus(8, 80, 0, 16, 3, 80)).to.equal(9);
    expect(computeLoupePanFocus(1, -100, 0, 16, 3, 40)).to.equal(0);
    expect(computeLoupePanFocus(15, 100, 0, 16, 3, 40)).to.equal(16);
    expect(computeTimelinePanScroll(100, 50, 200, 200, 250, 220, 3)).to.deep.equal({ x: 50, y: 30 });
  });

  it('放大镜视野跟随主时间轴缩放', () => {
    expect(computeLoupeViewport(fragment(), 8, 4)).to.deep.equal({ start: 6, end: 10, duration: 16 });
    expect(computeLoupeViewport(fragment(), 8, 32)).to.deep.equal({ start: 0, end: 16, duration: 16 });
  });

  it('边缘自动滚动与进度条使用相同的方向和速度规则', () => {
    expect(computeTimelineEdgeScroll(400, 100, 700)).to.deep.equal({ dir: 0, speed: 0 });
    const left = computeTimelineEdgeScroll(110, 100, 700);
    const right = computeTimelineEdgeScroll(690, 100, 700);
    expect(left.dir).to.equal(-1);
    expect(left.speed).to.be.greaterThan(0);
    expect(right.dir).to.equal(1);
    expect(right.speed).to.be.greaterThan(0);
    expect(computeTimelineEdgeScroll(50, 100, 700).speed).to.equal(1500);
  });

  it('播放头只减一次分片起点，避免非零起始分片偏移', () => {
    expect(computeLoupePlayheadBeat(4, 4, 120)).to.equal(4);
    expect(computeLoupePlayheadBeat(2, 4, 120)).to.equal(0);
    expect(computeLoupePlayheadBeat(6, 4, 120)).to.equal(8);
  });

  it('右键拖动平移视角，点击阈值内不滚动', () => {
    expect(computeTimelinePanScroll(100, 50, 200, 200, 202, 201, 3)).to.equal(null);
    expect(computeTimelinePanScroll(100, 50, 200, 200, 250, 220, 3)).to.deep.equal({ x: 50, y: 30 });
    expect(computeTimelinePanScroll(10, 0, 200, 200, 250, 220, 3)).to.deep.equal({ x: 0, y: 0 });
  });

  it('按缩放后的坐标命中分片音符区域', () => {
    const fragments = [fragment()];
    const singers = [{ id: 's1', type: 'singer' }];
    expect(findFragmentAtPoint(fragments, singers, 161, 40, 40)).to.equal(fragments[0]);
    expect(findFragmentAtPoint(fragments, singers, 161, 40, 80)).to.equal(null);
    expect(findFragmentAtPoint(fragments, singers, 161, 27, 40)).to.equal(null);
    expect(findFragmentAtPoint(fragments, singers, 161, 95, 40)).to.equal(null);
  });

  it('表头悬停可跨轨道查找该位置的分片', () => {
    const fragments = [fragment()];
    const singers = [{ id: 'accompaniment', type: 'accompaniment' }, { id: 's1', type: 'singer' }];
    expect(findFragmentAtX(fragments, singers, 161, 40)).to.equal(fragments[0]);
    expect(findFragmentAtX(fragments, singers, 10, 40)).to.equal(null);
  });

  it('短分片完整显示，长分片在两端不越界', () => {
    const short = fragment({ duration: 4 });
    expect(computeLoupeViewport(short, 2)).to.deep.equal({ start: 0, end: 4, duration: 4 });
    expect(computeLoupeViewport(fragment(), 0)).to.deep.equal({ start: 0, end: 8, duration: 16 });
    expect(computeLoupeViewport(fragment(), 16)).to.deep.equal({ start: 8, end: 16, duration: 16 });
    expect(computeLoupeViewport(fragment(), 8)).to.deep.equal({ start: 4, end: 12, duration: 16 });
  });

  it('悬停放大镜位于表头下方，拖动放大镜避开指针', () => {
    const bounds = { top: 100, bottom: 500 };
    const inspect = computeLoupePlacement(20, 110, bounds, 'inspect');
    expect(inspect.left).to.equal(8);
    expect(inspect.top).to.equal(136);

    const above = computeLoupePlacement(600, 450, bounds, 'seek', 'above');
    expect(above.top + above.height).to.be.at.most(450 - 12);
    const below = computeLoupePlacement(600, 150, bounds, 'seek', 'above');
    expect(below.top).to.be.at.least(150 + 12);
    expect(computeLoupePlacement(1190, 300, bounds, 'seek').left).to.equal(832);
  });

  it('绘制分片边界、MIDI 音符与播放头', async () => {
    showTimelineLoupe(options({ activeEdge: 'left' }));
    await nextFrame();
    const root = document.querySelector('.timeline-loupe');
    const ctx = global.__canvasContextOf(root.querySelector('canvas'));
    expect(root.style.display).to.equal('block');
    expect(ctx.__ops('drawImage')).to.have.length(1);
    expect(ctx.__ops('fillRect').length).to.be.at.least(2);
    expect(ctx.__ops('fillText').some(call => call.args[0] === 'Test fragment')).to.equal(true);
    expect(ctx.__calls.some(call => call.op === 'moveTo' && call.args[0] === 10 && call.args[1] === 24)).to.equal(true);
  });

  it('MIDI 裁剪使用分片本地拍位置', async () => {
    showTimelineLoupe(options({ focusBeat: 0, playheadSeconds: null }));
    await nextFrame();
    const root = document.querySelector('.timeline-loupe');
    const ctx = global.__canvasContextOf(root.querySelector('canvas'));
    const draw = ctx.__ops('drawImage').slice(-1)[0].args;
    expect(draw[1]).to.equal(0);
    expect(draw[3]).to.equal(draw[0].width / 2);
  });

  it('非零起始分片的播放头绘制在正确拍位置', async () => {
    showTimelineLoupe(options({ focusBeat: 4, playheadSeconds: 3.75 }));
    await nextFrame();
    const root = document.querySelector('.timeline-loupe');
    const ctx = global.__canvasContextOf(root.querySelector('canvas'));
    expect(ctx.__calls.some(call => call.op === 'moveTo' && call.args[0] === 158.75 && call.args[1] === 24)).to.equal(true);
  });

  it('连续移动只裁剪重绘，不重建音符图或 canvas', async () => {
    const originalCreateElement = document.createElement.bind(document);
    let canvasAllocations = 0;
    document.createElement = (tag, ...rest) => {
      if (String(tag).toLowerCase() === 'canvas') canvasAllocations++;
      return originalCreateElement(tag, ...rest);
    };
    try {
      const current = options();
      showTimelineLoupe(current);
      await nextFrame();
      const root = document.querySelector('.timeline-loupe');
      const canvas = root.querySelector('canvas');
      const ctx = global.__canvasContextOf(canvas);
      const width = canvas.width;
      canvasAllocations = 0;
      ctx.__reset();
      for (let beat = 1; beat < 16; beat++) {
        showTimelineLoupe({ ...current, focusBeat: beat });
        await nextFrame();
      }
      expect(canvasAllocations).to.equal(0);
      expect(canvas.width).to.equal(width);
      expect(ctx.__ops('drawImage')).to.have.length(15);
    } finally {
      document.createElement = originalCreateElement;
    }
  });

  it('音符内容变化后重建缓存', async () => {
    showTimelineLoupe(options());
    await nextFrame();
    const root = document.querySelector('.timeline-loupe');
    const canvas = root.querySelector('canvas');
    const ctx = global.__canvasContextOf(canvas);
    const oldAtlas = ctx.__ops('drawImage')[0].args[0];
    const changed = fragment({ notes: [{ start: 1, duration: 2, pitch: 67 }] });
    showTimelineLoupe(options({ fragment: changed }));
    await nextFrame();
    const newAtlas = ctx.__ops('drawImage').slice(-1)[0].args[0];
    expect(newAtlas).not.to.equal(oldAtlas);

    changed.notes.push({ start: 3, duration: 0.5, pitch: 69 });
    showTimelineLoupe(options({ fragment: changed, focusBeat: 4 }));
    await nextFrame();
    expect(ctx.__ops('drawImage').slice(-1)[0].args[0]).not.to.equal(newAtlas);
  });

  it('隐藏时取消尚未执行的绘制', async () => {
    showTimelineLoupe(options());
    hideTimelineLoupe();
    await nextFrame();
    expect(document.querySelector('.timeline-loupe').style.display).to.equal('none');
  });
});

describe('放大镜右键拖动焦点演进（连续 mousemove 集成）', () => {
  let dom;
  let state;
  let trackManager;
  let fragmentCanvas;
  let savedDom;

  before(() => {
    ({ dom, state, trackManager } = require('../src/renderer/state.js'));
    // 后续测试文件仍依赖 dom 的原始引用（例如 btnPlay 默认为空），用完必须还原。
    savedDom = { ...dom };
    // eventHandlers.js 在模块加载时给一批 dom 节点挂监听，先备齐节点再 require。
    const inputIds = [
      'bpmInput', 'timeSigNum', 'timeSigDen', 'btnAddSinger', 'btnExport',
      'btnExportLrc', 'btnImportAccompaniment', 'btnLoad', 'btnOpenSingerMarket',
      'btnPause', 'btnPlay', 'btnRetake', 'btnStop',
    ];
    document.body.innerHTML = inputIds.map(id => `<input id="${id}">`).join('')
      + '<div id="singer-list"></div>'
      + '<div id="fragment-canvas-container">'
      + '<canvas id="fragment-canvas"></canvas><canvas id="fragment-playhead-canvas"></canvas></div>';
    for (const id of inputIds) dom[id] = document.getElementById(id);
    dom.singerListEl = document.getElementById('singer-list');
    dom.fragmentContainer = document.getElementById('fragment-canvas-container');
    fragmentCanvas = dom.fragmentCanvas = document.getElementById('fragment-canvas');
    dom.fragmentPlayheadCanvas = document.getElementById('fragment-playhead-canvas');
    // 指针落在视口中部，避开边缘自动滚动区，让用例只验证鼠标位移语义。
    const rect = { left: 0, top: 0, right: 1200, bottom: 460, width: 1200, height: 460 };
    dom.fragmentContainer.getBoundingClientRect = () => rect;
    fragmentCanvas.getBoundingClientRect = () => rect;
    global.requestAnimationFrame = window.requestAnimationFrame.bind(window);
    global.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
    require('../src/renderer/eventHandlers.js');
  });

  after(() => {
    // 还原全局 dom 引用与注入的节点，避免污染同一进程里的后续测试文件。
    Object.assign(dom, savedDom);
    document.body.innerHTML = '';
  });

  beforeEach(() => {
    trackManager.clearAll();
    const singer = trackManager.addSinger({ name: 'S', type: 'singer' });
    trackManager.addFragment({
      singerId: singer.id, startTime: 0, duration: 16, name: 'F',
      notes: [{ start: 0, duration: 2, pitch: 60 }],
    });
    state.project = { bpm: 120, timeSignature: [4, 4] };
    state.fragmentZoomX = 1;
    state.fragmentScrollX = 0;
    state.fragmentScrollY = 0;
    state.isPlaying = false;
  });

  afterEach(() => {
    // 右键松手终止拖拽并停掉边缘滚动 rAF，避免遗留定时器污染后续用例。
    fire('mouseup', 0, 0);
    hideTimelineLoupe();
  });

  function fire(type, clientX, clientY) {
    fragmentCanvas.dispatchEvent(new window.MouseEvent(type, {
      button: 2, clientX, clientY, bubbles: true,
    }));
  }

  it('连续 mousemove 让焦点线性跟随鼠标，不平方级累加', () => {
    // 起点 clientX=120 → 画布 x=120，beatWidth=40，分片起点 0 → 初始焦点 3。
    fire('mousedown', 120, 10);
    expect(state.dragState.type).to.equal('pan');
    expect(state.dragState.panMode).to.equal('loupe');
    expect(state.dragState.loupeFocusBeat).to.equal(3);

    // 累计位移 10 / 20 / 40 / 80px → 焦点 3.25 / 3.5 / 4 / 5。
    // 旧实现每帧把上一帧焦点当基准，结果会是 3.25 / 3.75 / 4.75 / 6.75。
    for (const [clientX, expected] of [[130, 3.25], [140, 3.5], [160, 4], [200, 5]]) {
      fire('mousemove', clientX, 10);
      expect(state.dragState.loupeFocusBeat).to.be.closeTo(expected, 1e-9);
    }
  });

  it('边缘滚动贡献与鼠标位移叠加，不被下一帧 mousemove 覆盖', () => {
    fire('mousedown', 120, 10);
    // 模拟边缘滚动累计向右滚动 40px（等价于焦点右移 1 拍）。
    state.dragState.loupeEdgeScrollDelta = 40;
    fire('mousemove', 130, 10);
    // 3 + (10 + 40) / 40 = 4.25
    expect(state.dragState.loupeFocusBeat).to.be.closeTo(4.25, 1e-9);
    // 下一帧鼠标继续右移 10px，边缘滚动贡献仍在（固定基准未被覆盖）。
    fire('mousemove', 140, 10);
    expect(state.dragState.loupeFocusBeat).to.be.closeTo(4.5, 1e-9);
  });

  it('Shift 右键仍走主时间轴平移，不写放大镜焦点', () => {
    fragmentCanvas.dispatchEvent(new window.MouseEvent('mousedown', {
      button: 2, shiftKey: true, clientX: 120, clientY: 10, bubbles: true,
    }));
    expect(state.dragState.panMode).to.equal('timeline');
    state.fragmentScrollX = 100;
    fragmentCanvas.dispatchEvent(new window.MouseEvent('mousemove', {
      button: 2, shiftKey: true, clientX: 170, clientY: 10, bubbles: true,
    }));
    // 固定 originalScrollX=0 + 累计位移 50 → scrollX=0（clamp），与放大镜焦点无关。
    expect(state.fragmentScrollX).to.equal(0);
    expect(state.dragState.loupeFocusBeat).to.equal(3);
  });
});
