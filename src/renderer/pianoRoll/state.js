/**
 * 主窗口钢琴卷帘的运行时状态与布局常量。
 *
 * 说明：这是**UI 状态**（滚动、缩放、选择、拖拽中的手势），不是工程数据。
 * 工程数据仍然只有一份真源：`editor/trackManager.js` 里的 fragment.notes。
 * 本模块只缓存一个 `notesIndex`（复用 fragmentEditor/notesIndex.js，O(log n)
 * 命中与重叠判定），当 `fragment.notes` 的数组引用变化时自动重建。
 */

import { createNotesIndex, markDirty } from '../../fragmentEditor/notesIndex.js';

/** 布局常量：键盘列宽、标尺高、两块面板的最小高度（与 CSS 保持一致）。 */
export const PR_LAYOUT = Object.freeze({
  keyboardWidth: 56,
  rulerHeight: 22,
  minTimelineHeight: 132,
  minRollHeight: 150,
});

/** 缩放/吸附的取值范围（与 HTML 里的 range/select 对齐）。 */
export const PR_LIMITS = Object.freeze({
  minBeatWidth: 10,
  maxBeatWidth: 90,
  // 行高下限 14：12 及以下时音符条只有 ~10px，歌词字号被迫压到 9px，
  // 实测在 1080p / 125% 与 4K 上都无法辨认。上限 32 给 Alt+滚轮放大留余量。
  minRowHeight: 14,
  maxRowHeight: 32,
});

/** 默认音高行高（CSS 像素）。CSS px 是与 DPI 无关的逻辑单位，故以此为准。 */
export const PR_DEFAULT_ROW_HEIGHT = 18;

/** 持久化键：只存用户偏好，不存工程内容。 */
export const PR_PREF_KEYS = Object.freeze({
  zoom: 'sxs.pianoRoll.beatWidth',
  rowHeight: 'sxs.pianoRoll.rowHeight',
  snap: 'sxs.pianoRoll.snap',
  timelineHeight: 'sxs.pianoRoll.timelineHeight',
});

export const pr = {
  initialized: false,
  /** @type {null | {timeline:HTMLElement, splitter:HTMLElement, panel:HTMLElement, container:HTMLElement, canvas:HTMLCanvasElement, overlay:HTMLCanvasElement, empty:HTMLElement, fragName:HTMLElement, fragMeta:HTMLElement, fragDot:HTMLElement, snapSelect:HTMLSelectElement, zoomInput:HTMLInputElement, quantizeBtn:HTMLElement, fitBtn:HTMLElement, a11yStatus:HTMLElement}} */
  dom: null,
  width: 0,
  height: 0,
  dpr: 1,
  scrollX: 0,
  scrollY: 0,
  beatWidth: 30,
  rowHeight: 18,
  snap: 0.25,
  /** @type {Set<number>} 选中音符 id */
  selected: new Set(),
  activeFragmentId: null,
  /** @type {null | object} 进行中的手势 */
  drag: null,
  hoverId: null,
  playheadSeconds: null,
  playheadPaused: true,
  index: null,
  indexRef: null,
  follow: null,
  /** 用户滚轮/缩放后的跟随抑制截止时刻（performance.now 毫秒） */
  suppressFollowUntil: 0,
  /** @type {null | {x0:number, y0:number, x1:number, y1:number}} 框选矩形（屏幕坐标） */
  marquee: null,
  inlineInput: null,
  inlineNoteId: null,
  lastFitFragmentId: null,
  /**
   * 音符内容的"代数"：原地改过任何音符（起点/长度/音高/歌词/增删）就 +1。
   *
   * 为什么需要它：主画布的跳过重绘判据（见 index.js 的 renderPianoRoll）要回答
   * "内容变没变"，而 notes 数组常被原地改写 —— 每帧重扫上千音符算内容指纹，
   * 等于把省下来的重绘时间又还回去。卷帘里每一处原地改动本来就已经收敛到
   * touchNotesIndex / resetNotesIndex（命中与重叠判定依赖的同一套调用，漏了
   * 索引也会坏），在这里顺带记一笔代数即可，零额外遍历。
   * 绕过这两个函数的原地改动（例如歌词就地输入）必须自己调 touchNotesContent()，
   * 否则门控会把"内容已变"当成"没变"而漏一次重绘。
   */
  notesVersion: 0,
  /**
   * 主画布 + 头部上一次真正重绘时的脏键快照（结构见 index.js 的 _pianoRollDirtyKey）。
   * 为 null = 还没画过，下一次判键必然不等 → 全量画一遍。
   */
  renderKey: null,
};

/**
 * 取得当前分片的音符索引；数组引用变化（工程加载、撤销、编辑器回写、
 * 我们自己提交后的新数组）都会重建。
 */
export function getNotesIndexFor(fragment) {
  const notes = fragment && Array.isArray(fragment.notes) ? fragment.notes : [];
  if (pr.index && pr.indexRef === notes) return pr.index;
  pr.index = createNotesIndex(notes);
  pr.indexRef = notes;
  return pr.index;
}

/** 原地改动过 note.start/duration/pitch 之后必须调用，否则命中测试用的是旧排序。 */
export function touchNotesIndex() {
  if (pr.index) markDirty(pr.index);
  touchNotesContent();
}

export function resetNotesIndex() {
  pr.index = null;
  pr.indexRef = null;
  touchNotesContent();
}

/**
 * 声明"音符内容变了"（只递增代数，不碰索引）。
 *
 * 正常路径不必直接调：索引失效函数已经代劳。只有改了音符却不影响命中排序、
 * 因而无需 markDirty 的场合（歌词就地输入）才显式调一次 —— 重绘门控看的是
 * 内容而不是排序，漏了这一句，改完歌词画面还是旧字。
 */
export function touchNotesContent() {
  pr.notesVersion++;
}

/** localStorage 读取（隐私模式/配额异常时静默回落）。 */
export function readPref(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw == null || raw === '') return fallback;
    const num = Number(raw);
    return Number.isFinite(num) ? num : fallback;
  } catch (_err) {
    return fallback;
  }
}

export function writePref(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch (_err) {
    /* 存不上不影响功能 */
  }
}
