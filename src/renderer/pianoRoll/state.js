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
}

export function resetNotesIndex() {
  pr.index = null;
  pr.indexRef = null;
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
