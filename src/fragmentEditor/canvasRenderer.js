import { getCanvasColors, invalidateCanvasThemeCache } from '../themes/canvasTheme.js';
// F2/F3：参与合成的音符集合统一走 shared 真源（过滤未激活重叠 + 裁剪 + 排序）。
// 之前本文件自己实现一遍、主窗口再实现一遍，两处对 inactive 与排序的处理不一致。
import { computeActiveClippedNotes, computeInactiveNoteIds } from '../shared/activeNotes.js';
// 自动/手动统一求值（与主窗口 f0Utils 共用同一引擎）
import {
  createPitchResolver,
  resolvePitchRanges,
  buildAutoCurve,
  coverageAt,
  saltFromKey,
  findNoteAtBeat as findNoteAtBeatShared,
} from '../shared/autoPitchCurve.js';
import { normalizePitchCurve } from '../shared/pitchCurveState.js';
import { evaluatePitchCurveFrames } from '../shared/pitchCurveEval.js';
import { resolvePitchMode } from '../shared/pitchControl.js';
import { readPhonemeField } from '../shared/pluginPhonemes.js';
import { beatsPerMeasureOf, forEachGridLine } from '../shared/timeSignature.js';
import { createPlayheadFollower, PLAYHEAD_FOLLOW_DEFAULTS } from '../shared/playheadFollow.js';
import { setPreviewRangeMapper, refreshPreviewRangeLayout } from '../shared/previewStatus.js';
// U3: canvas 内容对读屏不可见 —— 渲染时把一句状态摘要写进 aria-live 容器。
import { announce } from '../utils/a11yAnnounce.js';
import { t } from '../i18n/index.js';
import {
  PIANO_KEY_WIDTH, NOTE_HEIGHT, BEAT_WIDTH, HEADER_HEIGHT, PARAM_CURVE_HEIGHT,
  BLACK_KEYS, PITCH_CURVE_SAMPLE_INTERVAL,
  PHONEME_COLORS,
} from './constants.js';
import {
  createNotesIndex,
  ensureSorted as ensureNotesSorted,
  markDirty as markNotesDirty,
  hasOverlapAtPitch,
  clampPosition as clampPositionIdx,
  findNoteAtBeat,
  notesInRange,
} from './notesIndex.js';
import {
  getScrollX, getScrollY, getZoomX, setScrollX,
  getCurrentParamMode,
  getNotes,
  getSnapGrid,
  getSelectedNoteIds,
  getSelectedAnchorIndices,
  getPitchCurve,
  getPitchMode,
  getPitchDragAnchorIdx,
  getCurrentBrushStroke,
  getIsBoxSelecting,
  getBoxSelectStart, getBoxSelectEnd,
  getFragmentIsPlaying,
  getFragmentCurrentTime,
  getFragmentPlayStartPosition,
  getCurrentProject,
  getSelectedPhonemeNoteId,
  getSelectedPhonemeIndex,
  getHoveredNoteId,
  getActiveNoteId,
  getActiveAnchorIdx,
  getNotesVersion,
  getActiveInlineInput,
  getActiveInlineEditNote,
  getPitchCurveVersion,
  getSortedAnchorPointsCache, setSortedAnchorPointsCache,
  getSortedAnchorPointsCacheVersion, setSortedAnchorPointsCacheVersion,
  invalidatePitchCurveCache,
  getCurrentFragment,
  getEnvelopes,
  getNextNoteId, setNextNoteId,
  getBrushSmoothing,
  getPhonemeCache,
  getProjectExtSchema,
  getSampleRate,
  getPostprocess,
  getParamPanelCollapsed,
  getParamPanelMode,
  getDragMode,
  getKanjiGroups,
  getActiveTimbreParam,
  getSelectedTimbreAnchors,
  getTimbreDragAnchorIdx,
  getAnchorDragHud,
  getTimbreVersion,
} from './state.js';
import { buildEffectiveValues, evalSortedCurve as _evalSortedCurve, buildPitchCurveSampleTimes } from './automationCurve.js';
import { collectCurves, sampleCurve, applyCurveSpec } from '../shared/pluginCurve.js';
import {
  hasF0PostprocessEffect,
  getTimbreValueAt,
  getTimbreDefault,
  getTimbreKeyframes,
} from './postprocessAccess.js';
import { POSTPROCESS_PARAMS, formatParamValue, paramUnitText } from './postprocessParams.js';

const canvas = document.getElementById('piano-roll');
const ctx = canvas.getContext('2d');
const pianoKeysCanvas = document.getElementById('piano-keys');
const pianoKeysCtx = pianoKeysCanvas.getContext('2d');

export { canvas, ctx, pianoKeysCanvas, pianoKeysCtx };

function isParamAreaVisible() {
  if (getParamPanelCollapsed()) return false;
  const mode = getParamPanelMode();
  return mode === 'VOL' || mode === 'PAN' || mode === 'Phoneme' || mode === 'Timbre';
}

export function dpr() {
  return window.devicePixelRatio || 1;
}

/**
 * 缓存的 parent clientHeight，在 _doRender 顶部读取一次，供 pitchToY/yToPitch 等
 * helper 在同一帧内复用，避免每个音符绘制时重复触发 layout（性能审查 #1 高优先级）。
 * _renderInFlight > 0 时使用缓存值，否则回退到实时 DOM 读取（用于渲染外的 hit-test 等）。
 */
let _cachedParentHeight = 0;
let _cachedParentWidth = 0;
let _renderInFlight = 0;
// 布局缓存是否有效。仅在容器尺寸可能变化的入口（resizeCanvases / 重布局）
// 失效，其余时间复用缓存值，避免 hit-test（mousemove 高频路径）反复触发
// 同步 layout 读取。
let _layoutCacheValid = false;
// inline 歌词编辑框相对容器的偏移缓存：updateInlineInputPosition 每帧调用，
// 旧实现每帧读两次 getBoundingClientRect。位置只在布局变化时改变。
let _inlineGeomCache = null;

function _getParentHeight() {
  if (_layoutCacheValid && _cachedParentHeight > 0) return _cachedParentHeight;
  _cachedParentHeight = canvas.parentElement.clientHeight;
  _layoutCacheValid = true;
  return _cachedParentHeight;
}

/**
 * 失效 parent clientHeight 缓存。容器尺寸可能变化时必须调用
 * （窗口/面板/检查器拖宽、DevTools 开关、主题切换等）。
 */
export function invalidateLayoutCache() {
  _layoutCacheValid = false;
  _cachedParentHeight = 0;
  _cachedParentWidth = 0;
  _inlineGeomCache = null;
}

/**
 * 供渲染期内的子绘制函数（renderPitchCurve / renderPianoKeys …）读取视口宽度，
 * 命中缓存时完全不触发同步 layout。
 */
function _getParentWidth() {
  if (_layoutCacheValid && _cachedParentWidth > 0) return _cachedParentWidth;
  const w = canvas.parentElement.clientWidth;
  _cachedParentWidth = w;
  return w;
}

/**
 * 供渲染循环之外的热路径（wheel / drag）读取容器高度，
 * 命中缓存时完全不触发同步 layout。
 */
export function getParentHeightCached() {
  return _getParentHeight();
}

// ==================== 播放头分页跟随 ====================
// 逻辑本体在 shared/playheadFollow.js（与主窗口时间轴同一套），这里只做窗口侧接线：
// 提供 scrollX 读写、滚动上限、视口宽度，并在跟随改写了滚动位置时重绘。
//
// 与主窗口的差别仅在坐标：钢琴卷帘的 timeToX() 返回的是**视口**坐标（已减 scrollX），
// 跟随器要的是世界坐标，所以这里直接用 beat × beatWidth 算。
let _follow = null;
// 最近一次渲染的视口宽度（px）：clientWidth 是同步 layout 读取，播放循环里每帧
// 读一次会平白多一次强制重排。渲染时记下来，跟随只读缓存。
let _lastViewportWidth = 0;

export function getPlayheadViewportWidth() {
  if (_lastViewportWidth > 0) return _lastViewportWidth;
  return _getParentWidth();
}

/** 内容右端（拍）：分片时长与最后一个音符末端取大者 —— 播放头不会超过它。 */
function _contentEndBeat() {
  const fragment = getCurrentFragment();
  let end = fragment && Number.isFinite(fragment.duration) ? fragment.duration : 0;
  for (const n of getNotes()) {
    const noteEnd = n.start + n.duration;
    if (noteEnd > end) end = noteEnd;
  }
  return end;
}

/**
 * 滚动上限：让"内容末端"正好停在锚点（左侧 1/5）处。
 * 再往右自动滚动就只剩空白；而播放头 ≤ 内容末端，所以它永远能落到锚点，
 * 不会在末尾被上限挡住、停在屏幕右侧。
 */
function _maxScrollXForFollow() {
  const w = getPlayheadViewportWidth();
  if (!(w > 0)) return 0;
  const contentPx = _contentEndBeat() * BEAT_WIDTH * getZoomX();
  return Math.max(0, contentPx - w * PLAYHEAD_FOLLOW_DEFAULTS.anchorRatio);
}

function _ensureFollow() {
  if (_follow) return _follow;
  _follow = createPlayheadFollower({
    getScrollX: () => getScrollX(),
    setScrollX: (v) => setScrollX(v),
    getMaxScrollX: _maxScrollXForFollow,
  });
  return _follow;
}

function _playheadWorldX(currentTimeSec) {
  const project = getCurrentProject();
  const bpm = project ? project.bpm : 120;
  return (currentTimeSec / 60) * bpm * BEAT_WIDTH * getZoomX();
}

/**
 * 播放循环每帧调用：按需把视口分页前移，让播放头始终落在可见范围内。
 * 必须在 render() 之前调用（播放头与内容用同一个 scrollX 画）。
 *
 * @param {number} currentTimeSec 当前播放位置（秒，与画布播放头同源）
 * @returns {boolean} 是否改写了滚动位置（改了会排一帧重绘）
 */
export function tickPlayheadFollow(currentTimeSec) {
  if (!Number.isFinite(currentTimeSec)) return false;
  const w = getPlayheadViewportWidth();
  if (!(w > 0)) return false;
  const changed = _ensureFollow().tick(_playheadWorldX(currentTimeSec), w);
  if (changed) render();
  return changed;
}

/** 起播 / seek：清掉在途动画；reveal=true 时若播放头在视口外会立即回填到 1/5。 */
export function resetPlayheadFollow(options) {
  _ensureFollow().reset(options);
}

/** 暂停/停止：在途动画直接落到终点（停在半程会像"卡住"）。 */
export function settlePlayheadFollow() {
  if (!_follow) return false;
  const changed = _follow.settle();
  if (changed) render();
  return changed;
}

/** 任意用户操作（点击/按键）：清零 3s 空闲计时。 */
export function markPlayheadFollowActivity() {
  _ensureFollow().markActivity();
}

/** 用户直接操作视口（滚轮/缩放/画布拖拽）：清零计时并立即终止在途动画。 */
export function markPlayheadFollowViewportGesture() {
  _ensureFollow().markViewportGesture();
}

/** 指针按住状态（拖拽期间禁止跟随）。 */
export function setPlayheadFollowPointerDown(down) {
  _ensureFollow().setPointerDown(down);
}

/** 兜底解除按住状态（不动空闲计时）。 */
export function clearPlayheadFollowPointerDown() {
  if (_follow) _follow.clearPointerDown();
}

/** 诊断/测试用。 */
export function getPlayheadFollowSnapshot() {
  return _follow ? _follow.snapshot() : null;
}

export function timeToX(beats) {
  return beats * BEAT_WIDTH * getZoomX() - getScrollX();
}

// 预览细线（#preview-line）的已推理区间与钢琴卷帘时间轴共用同一套 秒→视口 x
// 映射（含 zoom 与横向滚动）；bpm 与画布一致取当前工程值。
setPreviewRangeMapper((seconds) => {
  const project = getCurrentProject();
  const bpm = project && Number.isFinite(project.bpm) && project.bpm > 0 ? project.bpm : 120;
  return timeToX((seconds * bpm) / 60);
});

export function xToTime(x) {
  return (x + getScrollX()) / (BEAT_WIDTH * getZoomX());
}

export function pitchToY(pitch) {
  const pianoAreaTop = HEADER_HEIGHT;
  const maxPitch = 127;
  return pianoAreaTop + (maxPitch - pitch) * NOTE_HEIGHT - getScrollY();
}

export function yToPitch(y) {
  const pianoAreaTop = HEADER_HEIGHT;
  const showParamArea = isParamAreaVisible();
  const pianoAreaBottom = _getParentHeight() - (showParamArea ? PARAM_CURVE_HEIGHT : 0);
  if (y >= pianoAreaBottom) return 0;
  if (y <= pianoAreaTop) return 127;
  const maxPitch = 127;
  // 必须与 note 的实际绘制矩形对齐：note 画在 [Y0, Y0 + NOTE_HEIGHT)，
  // 其中 Y0 = pitchToY(pitch)。此处连续值为 pitch - t（t∈[0,1)），
  // 用 ceil 才能让整个像素行都命中该 note；原先的 Math.round 把命中区
  // 整体上移了半行，导致"点击位置与预期位置不一致"（点下半行会选中/新建
  // 到下一格的音高）。
  const p = Math.ceil(maxPitch - (y + getScrollY() - pianoAreaTop) / NOTE_HEIGHT);
  return p < 0 ? 0 : (p > 127 ? 127 : p);
}

export function yToPitchContinuous(y) {
  const pianoAreaTop = HEADER_HEIGHT;
  const showParamArea = isParamAreaVisible();
  const pianoAreaBottom = _getParentHeight() - (showParamArea ? PARAM_CURVE_HEIGHT : 0);
  if (y >= pianoAreaBottom) return 0;
  if (y <= pianoAreaTop) return 127;
  const maxPitch = 127;
  return maxPitch - (y + getScrollY() - pianoAreaTop) / NOTE_HEIGHT;
}

export function snapBeats(beats) {
  const grid = getSnapGrid();
  return Math.round(beats / grid) * grid;
}

// --- Notes index (sorted array + pitch-bucketed binary search) -------------
// Module-level cache wrapping the live notes array from state. The cache is
// rebuilt automatically when getNotes() returns a new array reference;
// ensureSorted() re-validates only when notesVersion changed (see
// notesIndex.ensureSorted) — in-place mutations that don't bump the version
// must call _markNotesIndexDirty().
let _notesIdx = null;

/**
 * Get (or rebuild) the notes index for the current state.notes array.
 * @returns {object} notes index
 */
function _getNotesIdx() {
  const notes = getNotes();
  if (!_notesIdx || _notesIdx.notes !== notes) {
    _notesIdx = createNotesIndex(notes);
  } else {
    ensureNotesSorted(_notesIdx, getNotesVersion());
  }
  return _notesIdx;
}

/**
 * 就地修改 note.start/pitch/duration 但不想 bump notesVersion（例如拖拽过程中
 * 每帧都会变）时调用：只标记索引失效，避免整条 inactive/oob 缓存链路跟着失效。
 */
export function _markNotesIndexDirty() {
  if (_notesIdx) markNotesDirty(_notesIdx);
}

/**
 * Public accessor for the cached notes index (used by eventHandlers for
 * batched multi-drag overlap checks via computeMultiDragResult).
 */
export function _getCanvasRendererNotesIndex() {
  return _getNotesIdx();
}

/**
 * Reset the cached notes index. Call after setNotes() replaces the array
 * reference, or whenever notes are mutated in a way that changes ordering
 * (markDirty/_markNotesIndexDirty covers the in-place case, this drops the
 * whole cache).
 */
export function _resetNotesIndex() {
  _notesIdx = null;
}

// ---- 缓存：id -> note ----
// 实现已抽到 ./noteLookup.js（仅依赖 state.js），供 canvasRenderer /
// eventHandlers / kanjiGroupUtils 共用，避免彼此循环依赖。
import { getNoteById, getNoteMap } from './noteLookup.js';

export { getNoteById, getNoteMap };

/**
 * Half-width of the trailing resize hot zone, expressed in BEATS (not pixels).
 *
 * The target pixel width scales with the current snap grid so the hot zone
 * is always a sensible fraction of one grid cell:
 *   targetPx = clamp(halfGridPx, 4, 12)
 * where halfGridPx = (snapGrid * pxPerBeat) / 2.
 *
 * Why scale with grid: at fine grids (1/32) the cell is small, so the hot
 * zone shrinks toward 4px (still grabbable); at coarse grids (1/4) the cell
 * is large, so the hot zone grows toward 12px (easier to grab, but capped
 * so it doesn't swallow the whole note). The [4, 12] clamp is now actually
 * reachable — at zoomX=1, BEAT_WIDTH=80, grid=1/4 → halfGridPx=10 (mid);
 * grid=1/32 → halfGridPx=1.25 → clamped to 4; zoomX=4, grid=1/4 →
 * halfGridPx=40 → clamped to 12.
 *
 * Returns beats so the hot zone scales naturally with zoomX.
 */
// 交互性：resize 热区的像素下限。4px 在高 DPI 屏上只有 2 个 CSS 像素，
// 缩得越小越抓不住 —— 手指/鼠标都点不中音符边缘，用户只会觉得"这软件反应迟钝"。
// 实测 6px 是"能稳定命中"的下限，且与触摸目标 44px 的建议不冲突（这里是边缘窄条，
// 不是独立控件）。
const MIN_RESIZE_HOT_ZONE_PX = 6;
const MAX_RESIZE_HOT_ZONE_PX = 12;

function _resizeHotZoneBeats() {
  const pxPerBeat = BEAT_WIDTH * getZoomX();
  if (pxPerBeat <= 0) return 0.06;
  const gridPx = getSnapGrid() * pxPerBeat;
  const targetPx = gridPx / 2;
  const clampedPx = Math.max(MIN_RESIZE_HOT_ZONE_PX, Math.min(MAX_RESIZE_HOT_ZONE_PX, targetPx));
  // 再兜一层：转换回"拍"之后换算成像素，如果缩放小到连下限都表达不出来
  // （pxPerBeat 极大时 clampedPx/pxPerBeat 可能被浮点吃掉），就按 6px 直接算。
  const beats = clampedPx / pxPerBeat;
  return (beats * pxPerBeat >= MIN_RESIZE_HOT_ZONE_PX - 0.5) ? beats : MIN_RESIZE_HOT_ZONE_PX / pxPerBeat;
}

export function findNoteAt(x, y) {
  const notes = getNotes();
  if (notes.length === 0) return null;
  const pitch = yToPitch(y);
  if (pitch <= 0 || pitch > 127) return null;
  const xTime = xToTime(x);
  const idx = _getNotesIdx();
  const r = findNoteAtBeat(idx, xTime, pitch, _resizeHotZoneBeats());
  if (!r) return null;
  const note = r.note;
  const nx = Math.round(timeToX(note.start));
  const ny = Math.round(pitchToY(note.pitch));
  const nw = Math.round(note.duration * BEAT_WIDTH * getZoomX());
  const nh = Math.round(NOTE_HEIGHT);
  return { note, nx, ny, nw, nh, onResizeEdge: r.onResizeEdge };
}

/**
 * 计算播放头当前的 X 坐标（用于 hit-test）。
 * 播放中使用 currentTime，未播放时使用 playStartPosition。
 */
export function getPlayheadX() {
  const currentProject = getCurrentProject();
  const bpm = currentProject ? currentProject.bpm : 120;
  const isPlaying = getFragmentIsPlaying();
  const timeToShow = isPlaying ? getFragmentCurrentTime() : getFragmentPlayStartPosition();
  const beat = (timeToShow / 60) * bpm;
  return timeToX(beat);
}

/**
 * Hit-test for playhead: checks if a point is on the playhead line or its triangle handle.
 * The hit zone is a vertical band of PLAYHEAD_HIT_WIDTH px centered on the playhead X,
 * spanning from HEADER_HEIGHT down to the canvas bottom.
 */
export const PLAYHEAD_HIT_WIDTH = 10;

export function findPlayheadAt(x, y, h) {
  const playheadX = getPlayheadX();
  // 0 位置也允许命中：排除 timeToShow<=0 会让停在开头的播放头抓不住手柄，
  // 只能点顶部标尺（getPlayheadX 在 0 处仍是合法命中区）。
  if (y < HEADER_HEIGHT - 8 || y > h) return false;
  return Math.abs(x - playheadX) <= PLAYHEAD_HIT_WIDTH / 2;
}

/**
 * Hit-test for kanji group brackets/labels.
 * Returns the group object if the point (x, y) is on a group's bracket line
 * or kanji label, otherwise null.
 */
export function findKanjiGroupAt(x, y) {
  const groups = getKanjiGroups();
  if (!groups || groups.length === 0) return null;
  const zoomX = getZoomX();
  const scrollX = getScrollX();
  const beatToPixel = BEAT_WIDTH * zoomX;

  for (const group of groups) {
    const groupNotes = [];
    for (const id of group.noteIds) {
      const n = getNoteById(id);
      if (n) groupNotes.push(n);
    }
    if (groupNotes.length === 0) continue;
    // 单次遍历求出时间跨度与最高音（等价于先排序再取首尾，但避免排序与多次遍历）
    let minStart = Infinity;
    let maxEnd = -Infinity;
    let yMin = Infinity;
    for (const n of groupNotes) {
      if (n.start < minStart) minStart = n.start;
      const end = n.start + n.duration;
      if (end > maxEnd) maxEnd = end;
      const y = pitchToY(n.pitch);
      if (y < yMin) yMin = y;
    }
    const x1 = minStart * beatToPixel - scrollX;
    const x2 = maxEnd * beatToPixel - scrollX;
    const lineY = yMin - 10;
    // Hit area: 6px tall band around the line + kanji label area
    const labelW = 20;
    const midX = (x1 + x2) / 2;
    if (y >= lineY - 8 && y <= lineY + 8) {
      // On the line itself (including label area)
      if (x >= x1 && x <= x2) {
        return { group, rightClickedNoteId: null };
      }
    }
    // Also check a wider area around the label text
    if (x >= midX - labelW && x <= midX + labelW && y >= lineY - 10 && y <= lineY + 10) {
      return { group, rightClickedNoteId: null };
    }
  }
  return null;
}

/**
 * Draw kanji group brackets and labels above kana notes.
 * For each group: a horizontal line from the first kana to the last kana,
 * with the kanji character displayed in the middle.
 */
function _drawKanjiGroups(ctx, c) {
  const groups = getKanjiGroups();
  if (!groups || groups.length === 0) return;
  const zoomX = getZoomX();
  const scrollX = getScrollX();
  const beatToPixel = BEAT_WIDTH * zoomX;

  ctx.save();
  // 与 CSS 像素坐标（x1/x2 来自 beatToPixel/scrollX）同一单位：canvas.width
  // 是设备像素，dpr>1 时会让剔除形同虚设（本文件其余剔除都用 w/h）。
  // 走布局缓存而不是 canvas.clientWidth：后者是同步 layout 读取。
  const canvasW = _getParentWidth();
  for (const group of groups) {
    // 复用 O(1) 的 id -> note 索引，避免每次绘制做 O(n) 线性查找
    const groupNotes = [];
    for (const id of group.noteIds) {
      const n = getNoteById(id);
      if (n) groupNotes.push(n);
    }
    if (groupNotes.length < 2) continue;  // Single-note groups don't need a bracket
    // 单次遍历求 min(start) / max(end) / min(y)，替代 sort + Math.min(...map)
    let minStart = Infinity;
    let maxEnd = -Infinity;
    let yMin = Infinity;
    for (const n of groupNotes) {
      if (n.start < minStart) minStart = n.start;
      const end = n.start + n.duration;
      if (end > maxEnd) maxEnd = end;
      const y = pitchToY(n.pitch);
      if (y < yMin) yMin = y;
    }
    const x1 = minStart * beatToPixel - scrollX;
    const x2 = maxEnd * beatToPixel - scrollX;
    const lineY = yMin - 10;

    // Skip if entirely off-screen
    if (x2 < 0 || x1 > canvasW) continue;

    // Draw bracket: horizontal line with small vertical ticks at each end
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x1, lineY);
    ctx.lineTo(x2, lineY);
    // Left tick
    ctx.moveTo(x1, lineY);
    ctx.lineTo(x1, lineY + 4);
    // Right tick
    ctx.moveTo(x2, lineY);
    ctx.lineTo(x2, lineY + 4);
    ctx.stroke();

    // Draw kanji label in the middle
    const midX = (x1 + x2) / 2;
    ctx.font = 'bold 12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const textW = ctx.measureText(group.kanji).width + 8;
    const textH = 14;
    // Background pill
    ctx.fillStyle = c.bgElevated;
    ctx.fillRect(midX - textW / 2, lineY - textH / 2, textW, textH);
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = 1;
    ctx.strokeRect(midX - textW / 2, lineY - textH / 2, textW, textH);
    // Kanji text
    ctx.fillStyle = c.accent;
    ctx.fillText(group.kanji, midX, lineY);
  }
  ctx.restore();
}

export function _getParamCurveAreaTop() {
  return _getParentHeight() - PARAM_CURVE_HEIGHT;
}

export function _getParamCurveAreaBottom() {
  return _getParentHeight();
}

export function _getParamCurveYRange() {
  const mode = getParamPanelMode();
  if (mode === 'Phoneme') return { min: 0, max: 1 };
  if (mode === 'Timbre') {
    // 每个音色 / 后处理参数有各自的量纲（%、帧、ms、σ），因此取值域随当前参数切换。
    const def = POSTPROCESS_PARAMS[getActiveTimbreParam()];
    return def ? { min: def.min, max: def.max } : { min: 0, max: 1 };
  }
  switch (mode) {
    case 'VOL': return { min: 0, max: 1 };
    case 'PAN': return { min: -1, max: 1 };
    default: return { min: 0, max: 1 };
  }
}

/** 画布 y 坐标 → 参数值（VOL/PAN/Timbre 三条 lane 共用）。 */
export function _paramYToValue(y) {
  const areaTop = _getParamCurveAreaTop();
  const areaHeight = _getParamCurveAreaBottom() - areaTop;
  const { min, max } = _getParamCurveYRange();
  const ratio = areaHeight > 0 ? (y - areaTop) / areaHeight : 0;
  const value = min + (1 - ratio) * (max - min);
  return Math.max(min, Math.min(max, value));
}

export function _valueToParamY(value) {
  const areaTop = _getParamCurveAreaTop();
  const areaBottom = _getParamCurveAreaBottom();
  const areaHeight = areaBottom - areaTop;
  const { min, max } = _getParamCurveYRange();
  const normalized = (value - min) / (max - min);
  return areaTop + (1 - normalized) * areaHeight;
}

export function _interpolateEnvelope(envelope, time) {
  const kfs = envelope.keyframes;
  const len = kfs.length;
  if (len === 0) return 0.5;
  if (len === 1) return kfs[0].value;
  if (time <= kfs[0].time) return kfs[0].value;
  if (time >= kfs[len - 1].time) return kfs[len - 1].value;
  // Binary search for the segment
  let lo = 0, hi = len - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >>> 1;
    if (kfs[mid].time <= time) lo = mid;
    else hi = mid;
  }
  const t = (time - kfs[lo].time) / (kfs[lo + 1].time - kfs[lo].time);
  const smoothness = kfs[lo].smoothness / 100;
  const smoothT = smoothness > 0 ? t * t * (3 - 2 * t) : t;
  return kfs[lo].value + (kfs[lo + 1].value - kfs[lo].value) * smoothT;
}

// ---- 缓存：getClippedNotes（参与合成的音符集合）----
//
// 为什么需要：computeActiveClippedNotes 每次调用都要重跑 computeInactiveNoteIds
// （"同一时间点只允许一个音符发声"的重叠检测，最坏 O(n²)）+ filter + clip + sort。
// 一次播放/预览里 audioPlayback 就调它 8 次（签名、预览载荷的 mel 载荷、下发管线
// 的 notes、导出、后台推理前后…），playbackSession / uiControls / eventHandlers
// 还各有几处 —— 数千音符的分片上单次可达数十毫秒，重复调用纯属白算。
//
// 失效键（必须覆盖这次计算的全部输入，缺一条就会把旧结果当成新结果用）：
//   · notes 数组**引用**：setNotes() 会换成新数组，元素也可能是新克隆出来的等价
//     对象 —— "元素还是不是同一批活引用"只能靠引用区分，光比内容会把旧元素
//     留在返回值里。
//   · notes 数组**内容指纹**：长度 + 逐元素 (id, start, duration) 的 64 位混合哈希。
//     刻意不用 notesVersion：拖拽 move/resize 是**原地**改 start/duration 且只调
//     _markNotesIndexDirty()、不 bump notesVersion（见 eventHandlers.applyNoteDrag
//     的注释），版本号对这类变化完全不敏感。而 id/start/duration 恰好是
//     computeInactiveNoteIds、clipNotesToDuration 与排序比较器的全部输入。
//   · 分片时长 fragment.duration：决定裁剪边界，漏掉会把 4 拍分片的裁剪结果
//     复用到 8 拍分片上。
//   · 跨越分片末端的音符的**整条 JSON**：clipNotesToDuration 对它们做浅拷贝
//     （duration 改写成 fragDuration - start），浅拷贝把 lyric/pitch/fadeIn 等
//     其余字段冻结在拷贝那一刻；只靠上面的几何指纹察觉不到"被拷贝后又改了歌词"。
//     这类音符通常 0~2 个，序列化成本可忽略。
// 其余元素都是 notes 里的活引用，字段永远是最新值，不需要进键。
//
// 返回值约定：与 computeActiveClippedNotes 同源，只读。命中缓存时返回同一条数组
// （元素对象也相同），调用方不得原地改 —— 现有调用方全部只读（拼载荷 / 逐音符
// 读字段 / 交给 IPC 结构化克隆）。
let _clippedNotesCache = { notesRef: null, key: null, result: null };

// 指纹用共享缓冲：每次调用只改内容，不分配新 TypedArray（本函数在轮询里很热）。
const _fpF64 = new Float64Array(1);
const _fpU32 = new Uint32Array(_fpF64.buffer);

/**
 * 把一条音符整条序列化进失效键（只用于跨分片末端的音符，通常 0~2 条）。
 *
 * try/catch 是必要的：算缓存键绝不能变成渲染路径上的新崩溃点 —— 插件可以把
 * 任意对象挂到 note 上（循环引用、BigInt、会抛错的 getter 都不受本模块控制）。
 * 序列化失败就退化成"每次都不同"，等于这条分片永不命中：结果永远按最新内容
 * 重算，只是白算，绝不会返回旧值。
 */
let _jsonKeyFailureSeq = 0;
function _noteJsonForKey(n) {
  try {
    return JSON.stringify(n);
  } catch (_) {
    _jsonKeyFailureSeq += 1;
    return `!unserializable:${_jsonKeyFailureSeq}`;
  }
}

/**
 * getClippedNotes 的失效键。
 *
 * 用两个 32 位累加器凑 64 位：单 32 位哈希在长期编辑里碰撞概率不再可忽略，
 * 而碰撞的后果是"渲染/合成用了错的音符集合"（静默错音），代价远高于多一次 imul。
 *
 * @param {Array} notes
 * @param {number} fragDuration 分片时长（拍）；0 = 不裁剪
 * @returns {string}
 */
function _clippedNotesKey(notes, fragDuration) {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9e3779b9 | 0;
  // 浮点按 IEEE754 位模式入哈希：位运算是整数语义，直接 `h ^ start` 会把
  // 1e-7 级的拍位置差异抹平成同一个值（历史签名踩过同类坑）。
  const mix = (x) => {
    _fpF64[0] = x;
    h1 = Math.imul(h1 ^ _fpU32[0], 0x01000193);
    h2 = Math.imul(h2 ^ _fpU32[1], 0x85ebca6b);
  };
  const mixString = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
  };

  mix(fragDuration);
  mix(notes.length);
  // 只有跨越分片末端的音符才需要整条序列化，正常分片下这里是空数组。
  let frozen = '';
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const id = n.id;
    if (typeof id === 'number') mix(id);
    else mixString(id === undefined || id === null ? '' : String(id));
    mix(n.start);
    mix(n.duration);
    // 超集判定：只要可能越过分片末端就把整条音符拼进键（宁可多失效，不可漏失效）。
    // 真正的拷贝条件还要看 edgeTolerance，见 shared/activeNotes.clipNotesToDuration。
    if (fragDuration > 0 && n.start + n.duration > fragDuration) {
      frozen += `${frozen ? '\u0001' : ''}${_noteJsonForKey(n)}`;
    }
  }
  return `${h1}:${h2}|${frozen}`;
}

export function getClippedNotes() {
  const currentFragment = getCurrentFragment();
  const notes = getNotes();
  const fragDuration = currentFragment && currentFragment.duration ? currentFragment.duration : 0;
  // 每帧都可能被问（400ms 轮询 / 一次预览 8 次）：先算键再比对，未改动的编辑器
  // 只花一次 O(n) 指纹（几千音符 = 几万次 imul，微秒级），省掉 O(n²) 重叠检测。
  const key = _clippedNotesKey(notes, fragDuration);
  const cached = _clippedNotesCache;
  if (cached.notesRef === notes && cached.key === key) return cached.result;
  // F2/F3：过滤未激活重叠 note → 裁剪到分片时长 → 按 start 升序。
  // 排序是必须的：buildPitchCurveF0Data 曾用 clippedNotes 末元素当"最晚音符"，
  // 而新建音符是 push 到数组末尾的，乱序时 F0 会被截断（实测丢 3 秒的音高 conditioning）。
  // inactive 过滤的判定序仍按"原始数组顺序"（先插入者激活），见 shared/activeNotes.js。
  // 这里刻意调共享真源（而不是拿 getCachedInactiveNoteIds 自己拼一遍）：那个缓存
  // 按 notesVersion 失效，拖拽中原地改 start 时它返回的是旧集合，拼出来的结果
  // 会与"每次重算"的旧行为不一致。宁可失效时多跑一次 O(n²)，也不改变语义。
  const result = computeActiveClippedNotes(currentFragment, notes);
  _clippedNotesCache = { notesRef: notes, key, result };
  return result;
}

/**
 * 构建送往模型的 F0 曲线。
 * @param {{postprocess?:boolean}} [options]
 *   postprocess: false 时跳过 F0 后处理链（中值/SG/贝塞尔）。
 *   用途：computeFragmentAudioSignature 只需要一个"输入变了"的哈希 ——
 *   后处理链的结果已由 ppHash（曲线序列化）单独覆盖，无需在 400ms 轮询里
 *   反复跑整条滤波（长分片实测每次 7–15ms）。
 */
/**
 * 该分片是否含"有信息量"的音高曲线内容。
 *
 * 与 buildPitchCurveF0Data() 里那条 `!hasCustom && !smoothingActive && !autoOn`
 * 必须等价 —— 这条判断同时决定"发不发曲线"和"是不是 score 模式"，
 * 两处分叉会让编辑器与主窗口对同一个分片给出不同结论。
 */
export function hasPitchCurveContent() {
  const pitchCurve = normalizePitchCurve(getPitchCurve());
  if (pitchCurve.enabled === false) return true; // 显式关掉 = 用户的选择，按 manual 平直处理
  if (isPitchCurveCustomized()) return true;
  if (pitchCurve.auto && pitchCurve.auto.enabled) return true;
  return hasF0PostprocessEffect();
}

/** 本次合成是否走 score（不向模型提供 F0 条件）。 */
export function isScorePitchMode() {
  return resolvePitchMode(getPitchMode(), hasPitchCurveContent()) === 'score';
}

// ---- 缓存：buildPitchCurveF0Data（逐帧 F0）----
//
// 为什么需要：audioPlayback 每次播放/后台推理至少要问这条曲线两遍 —— 签名用
// {postprocess:false} 变体，下发给管线的 options 用带后处理的变体；400ms 自动推理
// 轮询每拍还要再问一次。求值是全量逐帧的纯函数，长分片实测 7–15ms/次（n=2000 音符
// 在这台机器上 15ms），轮询里的重复求值就是纯白烧。
//
// **两个变体不能互相顶替**：postprocess:false 是"不做滤波的原始帧"，true 是
// "原始帧 → 中值/SG/贝塞尔"的结果，数值本来就不一样（只有后处理关闭时才恰好相等）。
// 所以按变体分槽缓存，消除的是"同一种输入被反复求值"（轮询 / 重播 / 导出 / 后台
// 推理 / 实际 F0 叠画），而不是把一次预览里的两次求值合并成一次 —— 真要合并，得让
// shared/pitchCurveEval 暴露"原始帧 → 后处理"两段接口，属跨文件改造，不在本次
// 分片编辑器（3 个文件）的写入范围内。逐次调用的真实收益见交付报告。
//
// 失效键（两个变体 postprocess:false / true 各占一格，互不串味）：
//   · pitchCurveVersion：曲线 / 自动层 / baked 段的每条改动路径都走
//     invalidatePitchCurveCache()（note.vibrato / fade 的改动也走它，见
//     eventHandlers._restoreNoteEffects）。
//   · 音符内容指纹（_notesForF0Key）：长度 + 每音符 (id, start, duration, pitch,
//     vibrato{...}, lyric)。不用 notesVersion 是因为拖拽原地改 start/pitch 不 bump
//     版本号；必须含 lyric 是因为求值内部 resolvePitchRanges() 按歌词语言决定
//     音域（日语 48–84），改歌词会改变自动颤音/抖动的音域钳制。
//   · bpm / sampleRate / 分片 (id, duration, singerId)：duration 是 durationBeats
//     上限，id/singerId 派生 seedSalt（多轨抖动的去相关盐）。
//   · pitchMode：'score' 时本函数直接返回 null，不缓存但在键里区分也无害。
//   · 后处理：只有"后处理确实参与求值"（applyPostprocess && hasF0PostprocessEffect）
//     时才把 timbreVersion 进键 —— 否则改音色不该连带重算 F0。
// 返回值只读（下游只有 hashNumberArray、逐帧读、以及交给 IPC 结构化克隆），
// 因此命中时复用同一实例，不做副本。
const _f0DataCache = new Map(); // 'raw' | 'pp' -> { key, data }

const _f0F64 = new Float64Array(1);
const _f0U32 = new Uint32Array(_f0F64.buffer);

/**
 * buildPitchCurveF0Data 的音符内容指纹：F0 求值真正会从音符上读到的字段。
 * 浮点一律按位模式入哈希（整数位运算会把 1e-6 级差异抹平）。
 * @param {Array} notes 已裁剪排序的音符（getClippedNotes 的返回值）
 * @returns {string}
 */
function _notesForF0Key(notes) {
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9e3779b9 | 0;
  const mix = (x) => {
    _f0F64[0] = x;
    h1 = Math.imul(h1 ^ _f0U32[0], 0x01000193);
    h2 = Math.imul(h2 ^ _f0U32[1], 0x85ebca6b);
  };
  mix(notes.length);
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const id = n.id;
    if (typeof id === 'number') mix(id);
    else {
      const s = id === undefined || id === null ? '' : String(id);
      for (let k = 0; k < s.length; k++) {
        h1 = Math.imul(h1 ^ s.charCodeAt(k), 0x01000193);
        h2 = Math.imul(h2 ^ (s.charCodeAt(k) + k), 0x85ebca6b);
      }
    }
    mix(n.start);
    mix(n.duration);
    mix(n.pitch);
    // 手动颤音参与逐帧叠加。vibrato 存在与否本身也要进键 —— delete note.vibrato
    // 同样改变输出；未启用时一并混进去只是多一次无害的失效。
    const v = n.vibrato;
    if (v) {
      mix(1);
      mix(v.enabled ? 1 : 0);
      mix(v.depth);
      mix(v.rate);
      mix(v.start);
      mix(v.length);
      mix(v.fadeIn);
    } else {
      mix(0);
    }
    // 歌词：只经 resolvePitchRanges() 的语言判定影响音域，但改歌词又很常见，
    // 逐字符混进去比"先判语言再混标志位"更省一次遍历，也不会漏。
    const lyric = n.lyric;
    if (lyric) {
      for (let k = 0; k < lyric.length; k++) {
        const c = lyric.charCodeAt(k);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + k), 0x85ebca6b);
      }
    }
    mix(0xffff); // 字段分隔，避免"前一个音符歌词尾部"与"后一个音符起点"混同
  }
  return `${h1}:${h2}`;
}

export function buildPitchCurveF0Data(options = {}) {
  const applyPostprocess = options.postprocess !== false;
  const pitchCurve = getPitchCurve();
  const notes = getNotes();
  if (!pitchCurve.enabled || notes.length === 0) return null;
  // score 模式：曲线不参与条件，交给 diffusion 自己生成 F0。
  // 返回 null 让管线走 score 分支（f0Ids 全 0），而不是被预处理填成平直。
  if (isScorePitchMode()) return null;

  const pcNorm = normalizePitchCurve(pitchCurve);
  const autoOn = !!(pcNorm.auto && pcNorm.auto.enabled);
  const hasCustom = isPitchCurveCustomized();
  // F0 后处理（中值 / Savitzky-Golay / 贝塞尔过渡）即使没有手绘音高曲线也必须生效，
  // 否则用户在"音色"lane 里开的平滑只对改过音高的分片有效。
  const smoothingActive = applyPostprocess && hasF0PostprocessEffect();
  // 自动层：没有任何手动内容时也必须产出 F0（"开了 auto 就有曲线"）
  if (!hasCustom && !smoothingActive && !autoOn) return null;

  const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
  const currentFragment = getCurrentFragment();
  const clippedNotes = getClippedNotes();
  if (clippedNotes.length === 0) return null;

  const sampleRate = getSampleRate();
  const slot = applyPostprocess ? 'pp' : 'raw';
  // 键的每一段都对应上面清单里的一个输入；拼成字符串比对，多一次短字符串比较
  // 换掉整条 7–15ms 的求值。
  const key = `${getPitchCurveVersion()}|${_notesForF0Key(clippedNotes)}|${bpm}|${sampleRate}`
    + `|${currentFragment ? `${currentFragment.id}:${currentFragment.duration}:${currentFragment.singerId}` : ''}`
    + `|${getPitchMode()}|${smoothingActive ? getTimbreVersion() : 'off'}`;
  const cached = _f0DataCache.get(slot);
  if (cached && cached.key === key) return cached.data;

  // 逐帧求值统一走 shared/pitchCurveEval（与主窗口 buildFragmentPitchCurveF0
  // 同一个真源）：曲线层 → 手动颤音 → 后处理 → 后置抖动/自动颤音，音符外 0。
  const data = evaluatePitchCurveFrames({
    pitchCurve: pcNorm,
    notes: clippedNotes,
    bpm,
    postprocess: smoothingActive ? getPostprocess() : null,
    seedSalt: saltFromKey(currentFragment ? (currentFragment.id !== undefined
      ? currentFragment.id : currentFragment.singerId) : 0),
    sampleRate,
    hopSize: 480,
    durationBeats: currentFragment ? currentFragment.duration : Infinity,
  });
  // 单槽 per 变体：编辑器只会在这两种变体之间来回问，不需要多槽 LRU。
  _f0DataCache.set(slot, { key, data });
  return data;
}

// 懒 memoize：钢琴键画布每帧对每个可见键调用一次，旧实现每键拼接两个字符串。
const _noteNameCache = new Array(128);
export function midiToNoteName(midi) {
  let name = _noteNameCache[midi];
  if (name === undefined) {
    const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const octave = Math.floor(midi / 12) - 1;
    name = `${names[midi % 12]}${octave}`;
    _noteNameCache[midi] = name;
  }
  return name;
}

export function isCJK(char) {
  const code = char.codePointAt(0) || 0;
  return (
    (code >= 0x4E00 && code <= 0x9FFF) ||
    (code >= 0x3400 && code <= 0x4DBF) ||
    (code >= 0x20000 && code <= 0x2A6DF) ||
    (code >= 0x3040 && code <= 0x309F) ||
    (code >= 0x30A0 && code <= 0x30FF) ||
    (code >= 0xAC00 && code <= 0xD7AF)
  );
}

export function tokenizeLyric(text) {
  if (!text || text.trim().length === 0) return [];
  const cleaned = text.trim();
  const tokens = [];
  let i = 0;
  while (i < cleaned.length) {
    const char = cleaned[i];
    if (/\s/.test(char)) { i++; continue; }
    if (isCJK(char)) { tokens.push(char); i++; continue; }
    let word = '';
    while (i < cleaned.length && !/\s/.test(cleaned[i]) && !isCJK(cleaned[i])) {
      word += cleaned[i];
      i++;
    }
    if (word) tokens.push(word);
  }
  return tokens;
}

export function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function clonePitchCurveState() {
  const pitchCurve = getPitchCurve();
  return {
    enabled: pitchCurve.enabled,
    // 自动层与派生段都是可编辑状态，必须进撤销快照 —— 否则"拖动自动曲线"
    // 与"改自动参数"无法撤销
    auto: pitchCurve.auto ? deepClone(pitchCurve.auto) : undefined,
    anchorPoints: deepClone(pitchCurve.anchorPoints),
    brushSegments: deepClone(pitchCurve.brushSegments),
    bakedSegments: deepClone(pitchCurve.bakedSegments || []),
  };
}

export function applyPitchCurveSnapshot(snapshot) {
  const pitchCurve = getPitchCurve();
  pitchCurve.enabled = snapshot.enabled;
  if (snapshot.auto !== undefined) pitchCurve.auto = deepClone(snapshot.auto);
  pitchCurve.anchorPoints = deepClone(snapshot.anchorPoints);
  pitchCurve.brushSegments = deepClone(snapshot.brushSegments);
  pitchCurve.bakedSegments = deepClone(snapshot.bakedSegments || []);
  invalidatePitchCurveCache();
}

export function cloneEnvelopeState(envKey) {
  const envelopes = getEnvelopes();
  return deepClone(envelopes[envKey].keyframes);
}

export function applyEnvelopeSnapshot(envKey, snapshot) {
  const envelopes = getEnvelopes();
  envelopes[envKey].keyframes = deepClone(snapshot);
}

export function genNoteId() {
  const id = getNextNoteId();
  setNextNoteId(id + 1);
  return id;
}

export function hasNoteOverlap(excludeId, pitch, start, end) {
  const idx = _getNotesIdx();
  return hasOverlapAtPitch(idx, excludeId !== null ? new Set([excludeId]) : null, pitch, start, end);
}

/**
 * 多选拖动专用重叠检测：排除所有选中的 notes。
 * 在多选拖动场景中，选中 notes 会一起移动，相对位置保持不变，
 * 因此检测新位置与未选中 notes 的重叠时需要排除所有选中 notes。
 * 否则横向移动时当前 note 的新位置会与相邻选中 notes 的旧位置发生"假重叠"，
 * 导致拖动被错误 blocked（"卡住"现象）。
 * @param {Set<number>} excludeIds - 所有选中 notes 的 id 集合
 * @param {number} pitch
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
export function hasNoteOverlapMulti(excludeIds, pitch, start, end) {
  const idx = _getNotesIdx();
  return hasOverlapAtPitch(idx, excludeIds, pitch, start, end);
}

/**
 * 计算未激活（被遮挡）的 note id 集合。
 * 规则：同一时间点只能有一个 note 被激活，按 start 升序（相同 start 时
 * duration 降序）决定激活的 note。后面的 note 如果与前面任意已激活 note
 * 时间重叠（跨 pitch），则标记为未激活。
 *
 * 保留原插入序语义：按 notes 数组顺序（而非排序后顺序）判定激活。
 * 后面的 note 如果与前面任意已激活 note 时间重叠（跨 pitch），则标记为
 * 未激活。这与同 start 多 note 时"先插入者激活"的历史行为一致；如果
 * 改用排序后顺序（start 升序、同 start 时 duration 降序），则同 start
 * 多 note 会变成"更长者激活"，是用户可见的行为变化，故此处不委托给
 * notesIndex.computeInactiveNoteIds（其按排序序处理）。
 * @param {Array} notes
 * @returns {Set<number>} 未激活的 note id 集合
 */
export function getInactiveNoteIds(notes) {
  // 判定逻辑已抽到 shared/activeNotes.js（主窗口也要用同一套），
  // 这里保留导出与"按原始插入序判定"的历史语义。
  return computeInactiveNoteIds(notes);
}

// ---- 缓存：getInactiveNoteIds / getOutOfPitchRangeNotes ----
// 这两个计算每帧（非拖拽时）都会调用，getInactiveNoteIds 是 O(n²)。
// 用 notes 引用 + notesVersion 作为缓存键：notes 数组替换或其元素被修改时
// state.js 会自增 notesVersion，从而失效缓存。
let _inactiveCache = { notesRef: null, version: -1, result: null };
let _oobCache = { notesRef: null, version: -1, result: null };

// generateAutoPitchPoints / 激活 note 排序数组的缓存。
// 这两个派生量在 renderPitchCurve 的采样循环里会被 getPitchAtTime 高频调用：
// 未缓存时每次都要跑 O(n²) getInactiveNoteIds + O(n log n) sort，长分段下
// steps(可达数万) × n² 直接卡死主线程。用 notesRef + notesVersion 作键，
// 与 getCachedInactiveNoteIds 同样的失效约定（notes 变化时 bumpNotesVersion）。
let _autoPitchPointsCache = { notesRef: null, version: -1, result: null };
let _activeSortedNotesCache = { notesRef: null, version: -1, result: null };

export function getCachedInactiveNoteIds(notes) {
  const v = getNotesVersion();
  if (_inactiveCache.notesRef !== notes || _inactiveCache.version !== v) {
    _inactiveCache = { notesRef: notes, version: v, result: getInactiveNoteIds(notes) };
  }
  return _inactiveCache.result;
}

export function getCachedOutOfPitchRangeNotes(notes) {
  const v = getNotesVersion();
  if (_oobCache.notesRef !== notes || _oobCache.version !== v) {
    _oobCache = { notesRef: notes, version: v, result: getOutOfPitchRangeNotes(notes) };
  }
  return _oobCache.result;
}

export function invalidateNoteAnalysisCache() {
  _inactiveCache = { notesRef: null, version: -1, result: null };
  _oobCache = { notesRef: null, version: -1, result: null };
  _autoPitchPointsCache = { notesRef: null, version: -1, result: null };
  _activeSortedNotesCache = { notesRef: null, version: -1, result: null };
  // 上面几个按 notesVersion 失效的缓存被显式重置时，派生自它们的裁剪集合与
  // 逐帧 F0 也一并丢掉：调用方（切分片 / 测试重建场景）的意图是"全部重算"，
  // 留着旧结果会让"显式失效"变成半个谎。
  _clippedNotesCache = { notesRef: null, key: null, result: null };
  _f0DataCache.clear();
}

// 各语言模型的训练音高范围（MIDI 半音）。与 index.js 的 _clampAutoShift /
// _clampJpPitchRange 保持一致。
// - 基础模型（多语言）: [28, 88]（E1-E6，vocoder f0 有效范围）
//   注意: SiFiGAN vocoder 上限收紧到 84（C6），在合成时由 _clampAutoShift 处理，
//         UI 使用更宽的 [28, 88] 作为基础模型范围（vocoder 限制是运行时设置，
//         不属于语言训练范围）。
// - 日语模型（JP LoRA）: [48, 84]（C3-C6，JSUT/PJS/GTSinger 训练分布）
//   超出此范围时合成会无条件自动移调（_clampJpPitchRange 在 autoShift 和
//   手动 pitchShift 两条路径都生效）。
export const PITCH_RANGES = {
  base: { min: 28, max: 88, label: '基础模型' },
  ja:   { min: 48, max: 84, label: '日语模型' },
};

/**
 * 检测 notes 会使用的模型语言。
 * 与 src/main/languageDetection.js 的 resolveLanguage 保持一致：
 * - 纯日文（无英文）→ 'ja'（JP LoRA 模型）
 * - 含英文或无日文 → null（base 多语言模型）
 * 因 renderer 使用 ES module 无法直接 require CommonJS，故在此重新实现。
 * @param {Array} notes
 * @returns {'ja' | null}
 */
function _resolveModelLanguage(notes) {
  if (!notes || !Array.isArray(notes)) return null;
  let hasJapanese = false;
  for (const note of notes) {
    const lyric = note.lyric || '';
    if (!lyric) continue;
    if (lyric.startsWith('jp_') || lyric.includes('jp_') || /[ぁ-ゟァ-ヿ]/.test(lyric)) {
      hasJapanese = true;
      continue;
    }
    const norm = lyric.replace(/[<>]/g, '').toUpperCase();
    if (norm === 'SP' || norm === 'AP') continue;
    if (/[a-zA-Z]/.test(lyric)) return null; // 含英文 → base 模型
  }
  return hasJapanese ? 'ja' : null;
}

/**
 * 计算超出当前模型训练音高范围的 note id 集合。
 * 根据 notes 的语言自动选择 base ([28,88]) 或 JP ([48,84]) 范围。
 * 休止符（pitch <= 0）不标记。
 * @param {Array} notes
 * @returns {{ outOfRangeIds: Set<number>, language: ('ja'|null), range: {min, max, label} }}
 */
export function getOutOfPitchRangeNotes(notes) {
  const language = _resolveModelLanguage(notes);
  const range = language === 'ja' ? PITCH_RANGES.ja : PITCH_RANGES.base;
  const outOfRangeIds = new Set();
  for (const n of notes) {
    if (n.pitch == null) continue;
    if (n.pitch <= 0) continue; // 休止符不标记
    if (n.pitch < range.min || n.pitch > range.max) {
      outOfRangeIds.add(n.id);
    }
  }
  return { outOfRangeIds, language, range };
}

// 将 MIDI pitch 转为音名（用于提示文本）。
function _pitchToName(pitch) {
  const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const octave = Math.floor(pitch / 12) - 1;
  return NAMES[pitch % 12] + octave;
}

export function clampNotePosition(noteId, pitch, start, duration) {
  const idx = _getNotesIdx();
  return clampPositionIdx(idx, noteId, pitch, start, duration);
}

export function generateAutoPitchPoints() {
  const notes = getNotes();
  if (notes.length === 0) return [];
  // 缓存命中：该函数在 renderPitchCurve 采样循环中被 getPitchAtTime 高频调用，
  // 未缓存时每次都重新执行 O(n²) inactive 检测 + O(n log n) 排序，是长分段卡死的主因。
  const v = getNotesVersion();
  if (_autoPitchPointsCache.notesRef === notes && _autoPitchPointsCache.version === v) {
    return _autoPitchPointsCache.result;
  }
  // 未激活的重叠 note 不作为音高曲线锚点
  const inactiveIds = getCachedInactiveNoteIds(notes);
  const activeNotes = inactiveIds.size > 0 ? notes.filter(n => !inactiveIds.has(n.id)) : notes;
  const sortedNotes = activeNotes.toSorted((a, b) => a.start - b.start);
  const points = [];
  for (let i = 0; i < sortedNotes.length; i++) {
    const note = sortedNotes[i];
    // 起始点和末端都标记 breakAfter: true，避免在 note 内部做线性插值产生 Midi 音高平线。
    // 只有锚点/笔刷覆盖的时段才返回具体音高；未覆盖的中间帧返回 null，由 vocoder 回退到 noteFreq。
    points.push({ time: note.start, pitch: note.pitch, breakAfter: true });
    points.push({ time: note.start + note.duration, pitch: note.pitch, breakAfter: true });
  }
  // 返回值仅被只读消费（drawAutoPoints / getPitchAtTime 查找），可安全缓存同一引用。
  _autoPitchPointsCache = { notesRef: notes, version: v, result: points };
  return points;
}

export function isPitchCurveCustomized() {
  const pitchCurve = getPitchCurve();
  if (pitchCurve.anchorPoints.length > 0 || pitchCurve.brushSegments.length > 0) return true;
  // 派生段（拖动自动曲线 / F0 导入产生）同样是手动资产，必须计入"已自定义"
  if (Array.isArray(pitchCurve.bakedSegments) && pitchCurve.bakedSegments.length > 0) return true;
  // 启用了颤音的 note 也算作"已自定义"，确保 buildPitchCurveF0Data 会生成 F0
  const notes = getNotes();
  for (let i = 0; i < notes.length; i++) {
    if (notes[i].vibrato && notes[i].vibrato.enabled) return true;
  }
  return false;
}

/**
 * 默认颤音参数。首次启用颤音或加载旧项目时使用。
 * depth: 80 cents（半音的 80%），rate: 5.5Hz（典型人声颤音频率），
 * start: 0.2（音符长度 20% 处开始），length: 0.8（持续 80% 音符长度），
 * fadeIn: 0.3（颤音前 30% 渐入）。
 */
export const DEFAULT_VIBRATO = {
  enabled: false,
  depth: 80,
  rate: 5.5,
  start: 0.2,
  length: 0.8,
  fadeIn: 0.3,
};

/** 确保 note 上有完整的 vibrato 字段（向后兼容旧项目）。 */
export function ensureVibrato(note) {
  if (!note.vibrato || typeof note.vibrato !== 'object') {
    note.vibrato = { ...DEFAULT_VIBRATO };
  } else {
    const v = note.vibrato;
    if (typeof v.depth !== 'number') v.depth = DEFAULT_VIBRATO.depth;
    if (typeof v.rate !== 'number') v.rate = DEFAULT_VIBRATO.rate;
    if (typeof v.start !== 'number') v.start = DEFAULT_VIBRATO.start;
    if (typeof v.length !== 'number') v.length = DEFAULT_VIBRATO.length;
    if (typeof v.fadeIn !== 'number') v.fadeIn = DEFAULT_VIBRATO.fadeIn;
    if (typeof v.enabled !== 'boolean') v.enabled = false;
  }
  return note.vibrato;
}

/**
 * 返回激活 note 的排序数组（按 start 升序，相同 start 取较长者）。
 * 缓存以避免 _findActiveNoteAtTime 在采样循环里每次重新 filter+sort。
 * 注意：排序规则与 generateAutoPitchPoints 不同（后者仅按 start），故独立缓存。
 */
function _getActiveSortedNotes() {
  const notes = getNotes();
  if (notes.length === 0) return notes;
  const v = getNotesVersion();
  if (_activeSortedNotesCache.notesRef === notes && _activeSortedNotesCache.version === v) {
    return _activeSortedNotesCache.result;
  }
  const inactiveIds = getCachedInactiveNoteIds(notes);
  const sorted = inactiveIds.size > 0
    ? notes.filter(n => !inactiveIds.has(n.id))
    : notes.slice();
  sorted.sort((a, b) => a.start - b.start || b.duration - a.duration);
  _activeSortedNotesCache = { notesRef: notes, version: v, result: sorted };
  return sorted;
}

/** 查找包含给定 beat 时间且处于激活状态的 note（用于颤音叠加）。
 *  激活 notes 两两不重叠（getInactiveNoteIds 的构造保证），且已按 start
 *  升序排列，因此可以二分查找，取代原先的 O(n) 线性扫描 —— 该函数在
 *  renderPitchCurve 的采样循环里每步调用两次，长分段下是主要瓶颈。 */
function _findActiveNoteAtTime(time) {
  const sorted = _getActiveSortedNotes();
  if (sorted.length === 0) return null;
  let lo = 0;
  let hi = sorted.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].start <= time) { idx = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (idx < 0) return null;
  const n = sorted[idx];
  return time < n.start + n.duration ? n : null;
}

// 未激活 note 的时间区间（排序后）缓存，用于锚点可见性判断的二分查找，
// 替代原先 O(anchors × notes) 的双重循环。
let _inactiveIntervalsCache = { notesRef: null, version: -1, result: null };

function _getInactiveIntervals(notes, inactiveNoteIds) {
  const v = getNotesVersion();
  if (_inactiveIntervalsCache.notesRef === notes && _inactiveIntervalsCache.version === v) {
    return _inactiveIntervalsCache.result;
  }
  const intervals = [];
  if (inactiveNoteIds && inactiveNoteIds.size > 0) {
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (inactiveNoteIds.has(n.id)) intervals.push({ start: n.start, end: n.start + n.duration });
    }
  }
  // 合并重叠区间 → 得到一组互不相交的升序区间，二分查找即可精确判定。
  intervals.sort((a, b) => a.start - b.start);
  const merged = [];
  for (let i = 0; i < intervals.length; i++) {
    const iv = intervals[i];
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end) {
      if (iv.end > last.end) last.end = iv.end;
    } else {
      merged.push({ start: iv.start, end: iv.end });
    }
  }
  _inactiveIntervalsCache = { notesRef: notes, version: v, result: merged };
  return merged;
}

/** 判断 beat 时间是否落在某个未激活 note 的时段内。O(log n)。 */
function _isTimeInInactive(intervals, time) {
  if (!intervals || intervals.length === 0) return false;
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (intervals[mid].start <= time) {
      if (time < intervals[mid].end) return true;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return false;
}

/**
 * 计算指定 note 在 beat 时间 time 处的颤音音高偏移（MIDI 单位）。
 * 颤音区域 = [start * duration, (start + length) * duration]。
 * 渐入段内通过线性包络从 0 升至 1。
 * 相位基于颤音起始点的秒数（保证每次从 0 相位上升）。
 */
export function computeVibratoOffset(note, time) {
  const v = note.vibrato;
  if (!v || !v.enabled) return 0;
  const dur = note.duration;
  if (dur <= 0) return 0;
  const vibStartBeat = note.start + v.start * dur;
  const vibLenBeat = v.length * dur;
  if (vibLenBeat <= 0) return 0;
  const vibEndBeat = vibStartBeat + vibLenBeat;
  if (time < vibStartBeat || time > vibEndBeat) return 0;
  const pos = (time - vibStartBeat) / vibLenBeat; // 0..1
  let env = 1;
  if (v.fadeIn > 0 && pos < v.fadeIn) {
    env = pos / v.fadeIn;
  }
  const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
  // 以颤音起始点为 0 相位，sin 在 0 处为 0、上升段，避免相位跳变
  const vibTimeSec = ((time - vibStartBeat) / bpm) * 60;
  const depthInMidi = v.depth / 100; // cents → semitones → MIDI
  return depthInMidi * Math.sin(2 * Math.PI * v.rate * vibTimeSec) * env;
}

export function getSortedAnchorPoints() {
  const pitchCurve = getPitchCurve();
  if (getSortedAnchorPointsCacheVersion() !== getPitchCurveVersion()) {
    setSortedAnchorPointsCache(pitchCurve.anchorPoints.toSorted((a, b) => a.time - b.time));
    setSortedAnchorPointsCacheVersion(getPitchCurveVersion());
  }
  return getSortedAnchorPointsCache();
}

// 音高锚点的"强度生效后数值"缓存。渲染与 F0 构建都会逐帧调用 getPitchAtTime，
// 不能每次重算（O(锚点数)）；所有修改路径都会 invalidatePitchCurveCache() 自增版本。
let _effectivePitchCache = null;
function _getEffectivePitchValues(sorted) {
  const version = getPitchCurveVersion();
  if (_effectivePitchCache && _effectivePitchCache.version === version &&
      _effectivePitchCache.len === sorted.length) {
    return _effectivePitchCache.eff;
  }
  const eff = buildEffectiveValues(sorted, 'pitch');
  _effectivePitchCache = { version, len: sorted.length, eff };
  return eff;
}

/**
 * 在按 time 升序排列的点数组中，二分查找包含 time 的区间左端索引。
 * 语义等价于线性 `for(i) if (time>=pts[i].time && time<=pts[i+1].time) return i`：
 * 返回第一个满足该条件的 i；不在 [pts[0].time, pts[last].time] 范围或长度<2 时返回 -1。
 * 将原 O(n) 线性扫描降为 O(log n)，在 renderPitchCurve 的采样循环（长分段可达数万步）
 * 中显著降低单次开销。重复 time 时与线性取同一区间（首个包含 time 的区间）。
 */
function _bisectSegmentIndex(pts, time) {
  const n = pts.length;
  if (n < 2) return -1;
  if (time < pts[0].time || time > pts[n - 1].time) return -1;
  // 第一个 pts[j].time >= time（必然存在，因 time <= pts[last].time）
  let lo = 0, hi = n - 1, j = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].time >= time) { j = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  // j === 0 表示 time === pts[0].time，线性会匹配区间 [0,1]（t=0），这里返回 0
  return j === 0 ? 0 : j - 1;
}

/**
 * 自动/手动统一求值器的缓存。
 *
 * getPitchAtTime 在渲染循环里每帧被调用数千次（采样点 + 拖拽），必须避免
 * 每次重新排序锚点、重算强度有效值。缓存键 = notesVersion + pitchCurveVersion
 * + 分片时长 + BPM —— 任一变化都会重建（notes 被替换时 state 会自增 version）。
 */
const _pitchResolverCache = new Map();

/** 使统一求值器缓存失效（备注：key 已覆盖版本，这里供显式场景调用）。 */
export function invalidatePitchResolver() {
  _pitchResolverCache.clear();
}

/**
 * @param {boolean} [includeJitter] 抖动是否计入曲线层（渲染计入；F0 构建在
 *   jitterStage='post' 时不计入，改在滤波之后叠加）
 * @param {boolean} [includeVibrato] 自动颤音是否计入曲线层（渲染计入；F0 构建
 *   不计入，改在滤波之后叠加 —— 见设计方案 §6.3）
 */
function _getPitchResolver(includeJitter = true, includeVibrato = true) {
  const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
  const frag = getCurrentFragment();
  const flags = `${includeJitter ? 1 : 0}${includeVibrato ? 1 : 0}`;
  const key = `${getNotesVersion()}|${getPitchCurveVersion()}|${frag ? frag.duration : 0}|${bpm}|${flags}`;
  const cached = _pitchResolverCache.get(key);
  if (cached) return cached;
  // 只在缓存失效时做过滤/排序（getClippedNotes 本身也有 inactive 缓存）
  const clipped = getClippedNotes();
  // 归一化兜底：旧工程没有 auto 字段 → auto.enabled=false，行为与旧版一致
  const pc = normalizePitchCurve(getPitchCurve());
  const resolver = createPitchResolver({
    pitchCurve: pc,
    auto: pc.auto,
    sortedNotes: clipped,
    bpm,
    ranges: resolvePitchRanges(clipped),
    seedSalt: saltFromKey(frag ? (frag.id !== undefined ? frag.id : frag.singerId) : 0),
    includeJitter,
    includeVibrato,
  });
  // 只保留最近 4 个变体，避免长会话里无限增长
  if (_pitchResolverCache.size > 4) _pitchResolverCache.clear();
  _pitchResolverCache.set(key, resolver);
  return resolver;
}

/**
 * 某时刻的曲线层音高 + 该时刻的激活音符。
 *
 * 单次求值内只做一次 `_findActiveNoteAtTime`：旧实现先为回退取一次、又为
 * 颤音取一次（采样循环里每帧上千次，二分成本翻倍）。绘制侧需要同时判断
 * "是否有音高"与"是否在音符内"时直接用返回值，避免再查一次。
 *
 * 返回值是**模块内共享的可复用对象**：调用方必须在当次求值内立即消费
 * （现有调用点均为即时解构/取属性），不得跨调用保存引用。这样采样循环
 * 里每帧数千次的调用不再产生临时对象，减轻 GC 压力。
 *
 * @param {number} time
 * @param {{pitch:number|null, note:object|null}} out
 * @returns {{pitch:number|null, note:object|null}}
 */
function _evalPitchState(time, out) {
  const pitchCurve = getPitchCurve();
  if (!pitchCurve.enabled) {
    out.pitch = null;
    out.note = null;
    return out;
  }

  const resolver = _getPitchResolver();
  let basePitch = resolver.pitchAt(time);
  const note = _findActiveNoteAtTime(time);

  // 回退：作用域外且自动层关闭时，曲线层没有值 → 用激活音符的音高。
  // 这是旧行为（v2.0.2 的 getPitchAtTime 同样在锚点/笔刷都未覆盖时回落到
  // note.pitch），保留它以免"auto 关闭"时渲染与 F0 构建出现 null。
  if (basePitch === null && note) basePitch = note.pitch;

  // 颤音叠加：在锚点/笔刷/自动音高之上加正弦调制。
  // 兼容性说明：
  //   - 若 note 有自定义锚点/笔刷，颤音在它们算出的音高上叠加（保留滑音等表现）。
  //   - 若 note 没有自定义曲线，颤音在 note.pitch 上叠加，并把 basePitch 从 null 提升为
  //     note.pitch，让 buildPitchCurveF0Data 能为该帧生成 F0（否则该帧 F0=0 静音）。
  if (note && note.vibrato && note.vibrato.enabled) {
    if (basePitch === null) basePitch = note.pitch;
    basePitch += computeVibratoOffset(note, time);
  }

  out.pitch = basePitch;
  out.note = note;
  return out;
}

const _pitchStateScratch = { pitch: null, note: null };

function _getPitchStateAtTime(time) {
  return _evalPitchState(time, _pitchStateScratch);
}

export function getPitchAtTime(time) {
  return _evalPitchState(time, _pitchStateScratch).pitch;
}

/** 供渲染层判断某时刻是否处于手动作用域（决定自动曲线画白还是画灰）。 */
export function getManualCoverage() {
  return _getPitchResolver().coverage;
}

/** 供渲染层取当前生效的 auto 配置（已归一化）。 */
export function getResolvedAuto() {
  return _getPitchResolver().autoCfg;
}

/**
 * 批量：把选中的锚点/派生段整体移调 N 个半音（只影响手动资产）。
 * 自动层由音符派生，不需要也不应该被移调 —— 这正是"逐音符编辑曲线不跟随"
 * 反过来的那一半：用户显式移调手动内容时，必须能一次改完。
 *
 * @param {number} semitones
 * @param {number[]} [anchorIndices] 缺省 = 全部锚点
 * @returns {number} 实际移动的锚点数
 */
export function transposePitchCurve(semitones, anchorIndices) {
  const shift = Number(semitones);
  if (!Number.isFinite(shift) || shift === 0) return 0;
  const pc = getPitchCurve();
  // 目标集语义：显式给了索引 = 用户在做"选区操作"，只动这些锚点，
  // 派生段不跟着动（否则"我只选了两个点"会把整段导入曲线一起移调）。
  // 没给索引 = 整体移调，锚点与派生段一起走。
  const hasSelection = Array.isArray(anchorIndices) && anchorIndices.length > 0;
  const idxs = hasSelection ? anchorIndices : pc.anchorPoints.map((_, i) => i);
  let moved = 0;
  for (const i of idxs) {
    const ap = pc.anchorPoints[i];
    if (!ap) continue;
    ap.pitch = Math.max(0, Math.min(127, ap.pitch + shift));
    moved++;
  }
  if (!hasSelection) {
    for (const seg of pc.bakedSegments || []) {
      for (const pt of seg.points) pt.pitch = Math.max(0, Math.min(127, pt.pitch + shift));
    }
  }
  if (moved > 0) invalidatePitchCurveCache();
  return moved;
}

/**
 * 批量：抽稀手动锚点（RDP，以"时间 × 音分"为平面）。
 *
 * 场景：从音频导入或长时间手绘后，几百个锚点里真正定义形状的只有十几个。
 * 抽稀后曲线听感基本不变，但用户可以整体拖动/移调/改强度了。
 *
 * 只处理 `anchorPoints`；派生段（bakedSegments）是"某段自动曲线的快照"，
 * 抽稀它会永久损失保真度，不做。
 *
 * @param {number} [toleranceCents=8] 容差（音分）：偏离直线小于它的点被合并
 * @returns {{kept:number, removed:number}}
 */
export function simplifyPitchCurve(toleranceCents = 8) {
  const pc = getPitchCurve();
  const pts = pc.anchorPoints;
  if (!Array.isArray(pts) || pts.length < 3) return { kept: pts ? pts.length : 0, removed: 0 };

  // 按时间排序后再抽稀（抽稀是几何操作，乱序输入没有意义），最后按原顺序回填
  const order = pts.map((ap, i) => ({ ap, i })).sort((a, b) => a.ap.time - b.ap.time);
  const tol = Math.max(0.5, Number(toleranceCents) || 8) / 100;
  const keep = new Uint8Array(order.length);
  keep[0] = 1;
  keep[order.length - 1] = 1;
  const stack = [[0, order.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const t0 = order[a].ap.time;
    const p0 = order[a].ap.pitch;
    const dt = order[b].ap.time - t0;
    const dp = order[b].ap.pitch - p0;
    let maxDev = -1;
    let maxIdx = -1;
    for (let i = a + 1; i < b; i++) {
      const t = order[i].ap.time;
      const p = order[i].ap.pitch;
      const proj = dt > 0 ? p0 + (dp * (t - t0)) / dt : p0;
      const dev = Math.abs(p - proj);
      if (dev > maxDev) { maxDev = dev; maxIdx = i; }
    }
    if (maxDev > tol && maxIdx > 0) {
      keep[maxIdx] = 1;
      stack.push([a, maxIdx]);
      stack.push([maxIdx, b]);
    }
  }

  const removedSet = new Set();
  for (let i = 0; i < order.length; i++) if (!keep[i]) removedSet.add(order[i].i);
  if (removedSet.size === 0) return { kept: pts.length, removed: 0 };

  pc.anchorPoints = pts.filter((_, i) => !removedSet.has(i));
  invalidatePitchCurveCache();
  return { kept: pc.anchorPoints.length, removed: removedSet.size };
}

/**
 * 批量：平滑手动锚点（邻域三点加权，首尾不动）。
 *
 * 与"平滑度 smoothness"不是一回事：smoothness 是**段内缓动**（形状参数），
 * 这里改的是锚点**数值**本身。用途是把手绘的锯齿抖动画顺，或把导入的
 * 毛刺锚点压平 —— 之前只能一个一个拖。
 *
 * @param {number} [strength=50] 0..100，越大越接近邻域均值
 * @param {number[]} [indices] 只平滑这些锚点（缺省全部；需按时间相邻才合理）
 * @returns {number} 改动的锚点数
 */
export function smoothPitchCurve(strength = 50, indices) {
  const pc = getPitchCurve();
  const pts = pc.anchorPoints;
  if (!Array.isArray(pts) || pts.length < 3) return 0;
  const w = Math.max(0, Math.min(100, Number(strength) || 50)) / 100;
  if (w <= 0) return 0;

  const targets = Array.isArray(indices) && indices.length > 0 ? new Set(indices) : null;
  const order = pts.map((ap, i) => i).sort((a, b) => pts[a].time - pts[b].time);
  // 先算出全部新值再回写，避免"边平滑边读已被改过的邻居"（顺序依赖）
  const next = new Map();
  for (let k = 1; k < order.length - 1; k++) {
    const i = order[k];
    if (targets && !targets.has(i)) continue;
    const prev = pts[order[k - 1]].pitch;
    const cur = pts[i].pitch;
    const nxt = pts[order[k + 1]].pitch;
    const target = (prev + 2 * cur + nxt) / 4;
    next.set(i, cur + (target - cur) * w);
  }
  for (const [i, v] of next) pts[i].pitch = Math.max(0, Math.min(127, v));
  if (next.size > 0) invalidatePitchCurveCache();
  return next.size;
}

/**
 * 批量：把手动锚点/派生段吸附到最近的半音（"贴合到准音"）。
 * @param {number} [grid=1] 量化步长（半音）
 * @returns {number} 实际改动的点数
 */
export function quantizePitchCurve(grid = 1) {
  const step = Number(grid) > 0 ? Number(grid) : 1;
  const pc = getPitchCurve();
  let changed = 0;
  for (const ap of pc.anchorPoints) {
    const q = Math.round(ap.pitch / step) * step;
    if (Math.abs(q - ap.pitch) > 1e-6) { ap.pitch = q; changed++; }
  }
  for (const seg of pc.bakedSegments || []) {
    for (const pt of seg.points) {
      const q = Math.round(pt.pitch / step) * step;
      if (Math.abs(q - pt.pitch) > 1e-6) { pt.pitch = q; changed++; }
    }
  }
  if (changed > 0) {
    invalidatePitchCurveCache();
  }
  return changed;
}

// 注意：批量操作函数故意**不**在这里触发自动保存。本模块不 import projectIO
// （避免渲染模块与 I/O 模块互相牵制），保存由调用方（eventHandlers 的批量执行器）
// 在提交 history 之后统一 scheduleAutoSave()。上轮这里曾用
// `typeof scheduleAutoSave === 'function'` 兜底，但本模块从未声明过该标识符，
// 判断恒为 false —— 批量操作改了数据却不保存，属于静默失效。

/**
 * 命中测试：点是否落在"自动曲线"上（用于拖动派生）。
 * 只在 auto 生效、且该时刻**不在手动作用域内**时命中 —— 作用域内画的是灰线，
 * 点它应该去操作已有的手动锚点，而不是再派生一份。
 *
 * @returns {{time:number, pitch:number}|null}
 */
export function hitAutoCurveAt(x, y) {
  const autoCfg = getResolvedAuto();
  if (!autoCfg || !autoCfg.enabled) return null;
  const time = xToTime(x);
  if (coverageAt(getManualCoverage(), time)) return null;
  const pitch = getPitchAtTime(time);
  if (pitch === null) return null;
  if (Math.abs(y - pitchToY(pitch)) > 6) return null;
  return { time, pitch };
}

/**
 * 以当前自动曲线为模板创建一个派生段（拖动自动曲线的第一步）。
 *
 * 语义（设计方案 §3.3）：派生段是"当时的自动曲线"的**快照副本**，
 * 生成后即为手动资产；原自动曲线不会被删除（它是参数化派生量），
 * 只是在该段区间内转为灰色参考显示。
 *
 * @param {number} beat 光标所在拍
 * @param {{stepBeats?:number}} [opts]
 * @returns {object|null} bakedSegment
 */
export function createBakedSegmentAt(beat, opts = {}) {
  const notes = getClippedNotes();
  const note = findNoteAtBeatShared(notes, beat);
  if (!note) return null;
  const start = note.start;
  const end = note.start + note.duration;
  const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
  const autoCfg = getResolvedAuto();
  const pts = buildAutoCurve(
    { sortedNotes: notes, auto: autoCfg, bpm, ranges: resolvePitchRanges(notes) },
    start, end, opts.stepBeats ?? 0.05,
  );
  if (pts.length < 2) return null;
  return {
    id: `bk_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e4)}`,
    start,
    end,
    origin: 'auto-drag',
    autoPreset: autoCfg ? autoCfg.preset : null,
    points: pts.map((p) => ({ time: p.time, pitch: p.pitch, strength: 100, smoothness: 0 })),
  };
}

export function findAnchorPointAt(x, y) {
  const pitchCurve = getPitchCurve();
  if (pitchCurve.anchorPoints.length === 0) return -1;
  // O(log n + k) lookup: binary search the sorted anchors by time around the
  // click x, then distance-check only the few candidates in the 8px window.
  const sorted = getSortedAnchorPoints();
  // Build object -> original-index map once (O(n)) so the candidate loop
  // below is O(1) per lookup instead of O(n) via indexOf. Previously each
  // candidate did pitchCurve.anchorPoints.indexOf(ap), making the inner loop
  // O(k * n) when several anchors fall in the 8px window.
  const origIndex = new Map();
  for (let i = 0; i < pitchCurve.anchorPoints.length; i++) {
    origIndex.set(pitchCurve.anchorPoints[i], i);
  }
  const zoomX = getZoomX();
  const beatToPixel = BEAT_WIDTH * zoomX;
  if (beatToPixel <= 0) {
    // Degenerate zoom — fall back to linear scan.
    for (let i = 0; i < pitchCurve.anchorPoints.length; i++) {
      const ap = pitchCurve.anchorPoints[i];
      const px = timeToX(ap.time);
      const py = pitchToY(ap.pitch);
      const dist = Math.sqrt((x - px) ** 2 + (y - py) ** 2);
      if (dist <= 8) return i;
    }
    return -1;
  }
  const clickBeat = (x + getScrollX()) / beatToPixel;
  const windowBeats = 8 / beatToPixel; // 8px in beats
  // Binary search first index with time >= clickBeat - windowBeats.
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid].time < clickBeat - windowBeats) lo = mid + 1;
    else hi = mid;
  }
  // Scan forward until time > clickBeat + windowBeats.
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = lo; i < sorted.length; i++) {
    const ap = sorted[i];
    if (ap.time > clickBeat + windowBeats) break;
    const px = timeToX(ap.time);
    const py = pitchToY(ap.pitch);
    const dist = Math.sqrt((x - px) ** 2 + (y - py) ** 2);
    if (dist <= 8 && dist < bestDist) {
      bestDist = dist;
      bestIdx = origIndex.get(ap);
    }
  }
  return bestIdx;
}

export function smoothBrushPoints(points, smoothing) {
  if (points.length < 3 || smoothing <= 0) return points;
  const windowSize = Math.max(1, Math.round(smoothing / 8));
  const sigma = Math.max(0.5, windowSize / 2);
  const result = points.map(p => ({ ...p }));
  for (let i = 0; i < result.length; i++) {
    let sumPitch = 0;
    let weightSum = 0;
    for (let j = -windowSize; j <= windowSize; j++) {
      const idx = i + j;
      if (idx >= 0 && idx < points.length) {
        const weight = Math.exp(-(j * j) / (2 * sigma * sigma));
        sumPitch += points[idx].pitch * weight;
        weightSum += weight;
      }
    }
    result[i].pitch = sumPitch / weightSum;
  }
  return result;
}

export function downsampleBrushPoints(points, interval) {
  if (points.length < 2) return points;
  const result = [points[0]];
  let lastTime = points[0].time;
  for (let i = 1; i < points.length; i++) {
    if (points[i].time - lastTime >= interval) {
      result.push(points[i]);
      lastTime = points[i].time;
    }
  }
  if (result[result.length - 1] !== points[points.length - 1]) {
    result.push(points[points.length - 1]);
  }
  return result;
}

export function convertBrushStrokeToAnchorPoints(stroke) {
  const pitchCurve = getPitchCurve();
  const brushSmoothing = getBrushSmoothing();
  if (!stroke || stroke.points.length < 2) return;

  const smoothed = smoothBrushPoints(stroke.points, brushSmoothing);
  const downsampled = downsampleBrushPoints(smoothed, 0.08);

  const strokeStart = stroke.points[0].time;
  const strokeEnd = stroke.points[stroke.points.length - 1].time;

  pitchCurve.anchorPoints = pitchCurve.anchorPoints.filter(ap =>
    ap.time < strokeStart - 0.01 || ap.time > strokeEnd + 0.01
  );

  pitchCurve.brushSegments = pitchCurve.brushSegments.filter(seg => {
    if (seg.points.length < 2) return true;
    const segStart = seg.points[0].time;
    const segEnd = seg.points[seg.points.length - 1].time;
    return segEnd < strokeStart - 0.01 || segStart > strokeEnd + 0.01;
  });

  for (const pt of downsampled) {
    pitchCurve.anchorPoints.push({
      time: pt.time,
      pitch: pt.pitch,
      smoothness: brushSmoothing,
    });
  }

  pitchCurve.anchorPoints.sort((a, b) => a.time - b.time);
  invalidatePitchCurveCache();
}

export function convertExistingBrushSegmentsToAnchorPoints() {
  const pitchCurve = getPitchCurve();
  const brushSmoothing = getBrushSmoothing();
  for (const seg of pitchCurve.brushSegments) {
    if (seg.points.length < 2) continue;
    const smoothed = smoothBrushPoints(seg.points, brushSmoothing);
    const downsampled = downsampleBrushPoints(smoothed, 0.08);
    for (const pt of downsampled) {
      pitchCurve.anchorPoints.push({
        time: pt.time,
        pitch: pt.pitch,
        smoothness: brushSmoothing,
      });
    }
  }
  pitchCurve.brushSegments = [];
  pitchCurve.anchorPoints.sort((a, b) => a.time - b.time);
  invalidatePitchCurveCache();
}

export function findNoteAtTime(time) {
  const notes = getNotes();
  for (const note of notes) {
    if (time >= note.start && time <= note.start + note.duration) {
      return note;
    }
  }
  return null;
}

export function resolvePhonemes(lyric) {
  const phonemeCache = getPhonemeCache();
  if (!lyric || lyric.trim().length === 0) return [{ name: '<SP>', display: 'SP' }];
  const trimmed = lyric.trim();
  if (trimmed === '<SP>') return [{ name: '<SP>', display: 'SP' }];
  if (trimmed === '<AP>') return [{ name: '<AP>', display: 'AP' }];
  if (phonemeCache.has(trimmed)) return phonemeCache.get(trimmed);
  return [{ name: trimmed, display: trimmed }];
}

const PHONEME_CACHE_MAX = 2000;

export function trimPhonemeCache() {
  const phonemeCache = getPhonemeCache();
  if (phonemeCache.size > PHONEME_CACHE_MAX) {
    const keys = [...phonemeCache.keys()];
    for (let i = 0; i < keys.length - PHONEME_CACHE_MAX + 200; i++) {
      phonemeCache.delete(keys[i]);
    }
  }
}

export async function resolvePhonemesFromPipeline() {
  const notes = getNotes();
  const phonemeCache = getPhonemeCache();
  const uniqueLyrics = [...new Set(notes.map(n => (n.lyric || '').trim()).filter(l => l.length > 0))];
  const toResolve = uniqueLyrics.filter(l => !phonemeCache.has(l));
  if (toResolve.length === 0) return;
  try {
    if (window.electronAPI?.resolvePhonemes) {
      const results = await window.electronAPI.resolvePhonemes(toResolve);
      let changed = false;
      for (let i = 0; i < toResolve.length; i++) {
        const lyric = toResolve[i];
        const phonemes = results[i];
        const isFallback = phonemes.length === 1 && phonemes[0].name === lyric;
        if (!isFallback) {
          phonemeCache.set(lyric, phonemes);
          changed = true;
        }
      }
      trimPhonemeCache();
      invalidatePhonemeAdjustmentsCache();
      if (changed) render();
    }
  } catch (err) {
    console.warn('Phoneme parse failed:', err);
  }
}

/**
 * Default volume envelope for a phoneme, tailored to its phonetic class.
 *
 * Phonetic classes and their envelope shapes:
 *   - Vowels: smooth fade-in/out with sustained peak. Vowels are the sonority
 *     peak of a syllable and should be loud throughout, with gentle edges to
 *     avoid clicks at phoneme boundaries.
 *   - Stops (P/B/T/D/K/G): sharp attack (burst release) then quick decay.
 *     Stops have a brief transient at onset followed by silence/aspiration;
 *     the envelope captures this with a fast rise to t=0.05 and decay by t=0.3.
 *   - Fricatives (S/Z/SH/F/V/HH/...): gradual attack, sustained plateau.
 *     Fricatives require airflow buildup and sustain noise throughout.
 *   - Affricates (CH/JH): stop burst + fricative sustain, so sharp attack
 *     with a longer sustained tail than pure stops.
 *   - Nasals (M/N/NG): soft attack, sustained murmur, soft release. Nasals
 *     have lower intensity than oral sounds, so peak is 0.9 instead of 1.0.
 *   - Approximants (L/R/W/Y): smooth, sustained, no sharp transients.
 *
 * For non-English phonemes (zh_, yue_, jp_) we return the default envelope
 * since their phonetic class isn't easily classified by ARPAbet categories.
 * The default is also used as a fallback for unrecognized phonemes.
 *
 * @param {string} phonemeName - Full phoneme name (e.g., 'en_AA1', 'jp_a', 'yue_gaa1')
 * @returns {Array<{t:number, v:number}>} Volume envelope keyframes
 */
// 音素类别表提升为模块常量：原先每次调用 getVolumeEnvelopeForPhoneme 都要
// 新建 6 个 Set（每个 Set 还要插入十几个字符串），而该函数在音素面板渲染时
// 对每个音素每帧调用一次 —— 长分段下是几十万次无谓分配。
const ARPABET_VOWELS = new Set([
  'AA', 'AE', 'AH', 'AO', 'AW', 'AY', 'EH', 'ER', 'EY',
  'IH', 'IY', 'OW', 'OY', 'UH', 'UW',
]);
const ARPABET_STOPS = new Set(['P', 'B', 'T', 'D', 'K', 'G']);
const ARPABET_FRICATIVES = new Set(['S', 'Z', 'SH', 'ZH', 'F', 'V', 'TH', 'DH', 'HH']);
const ARPABET_AFFRICATES = new Set(['CH', 'JH']);
const ARPABET_NASALS = new Set(['M', 'N', 'NG']);
const ARPABET_APPROXIMANTS = new Set(['L', 'R', 'W', 'Y']);

// 包络模板表（只读）。返回值每次都要复制一份，因为调用方会原地修改
// volumePoints 里的 v（音素音量拖拽），共享同一数组会串改。
const ENVELOPE_TEMPLATES = {
  default: [{ t: 0, v: 0.3 }, { t: 0.1, v: 1.0 }, { t: 0.85, v: 1.0 }, { t: 1.0, v: 0.3 }],
  vowel: [{ t: 0, v: 0.4 }, { t: 0.15, v: 1.0 }, { t: 0.8, v: 1.0 }, { t: 1.0, v: 0.4 }],
  stop: [{ t: 0, v: 0.0 }, { t: 0.05, v: 1.0 }, { t: 0.3, v: 0.5 }, { t: 1.0, v: 0.3 }],
  fricative: [{ t: 0, v: 0.2 }, { t: 0.2, v: 1.0 }, { t: 0.8, v: 1.0 }, { t: 1.0, v: 0.3 }],
  affricate: [{ t: 0, v: 0.0 }, { t: 0.05, v: 1.0 }, { t: 0.7, v: 1.0 }, { t: 1.0, v: 0.3 }],
  nasal: [{ t: 0, v: 0.2 }, { t: 0.2, v: 0.9 }, { t: 0.8, v: 0.9 }, { t: 1.0, v: 0.3 }],
  approximant: [{ t: 0, v: 0.3 }, { t: 0.15, v: 0.95 }, { t: 0.85, v: 0.95 }, { t: 1.0, v: 0.3 }],
};

// 按音素名缓存最终包络数组（只读模板），复制成本远低于重新分类。
const _envelopeCache = new Map();

function _cloneEnvelope(tpl) {
  const out = new Array(tpl.length);
  for (let i = 0; i < tpl.length; i++) out[i] = { t: tpl[i].t, v: tpl[i].v };
  return out;
}

function _resolveEnvelopeTemplate(base) {
  const stressless = base.replace(/[012]$/, '');
  if (ARPABET_VOWELS.has(stressless)) return ENVELOPE_TEMPLATES.vowel;
  if (ARPABET_STOPS.has(base)) return ENVELOPE_TEMPLATES.stop;
  if (ARPABET_FRICATIVES.has(base)) return ENVELOPE_TEMPLATES.fricative;
  if (ARPABET_AFFRICATES.has(base)) return ENVELOPE_TEMPLATES.affricate;
  if (ARPABET_NASALS.has(base)) return ENVELOPE_TEMPLATES.nasal;
  if (ARPABET_APPROXIMANTS.has(base)) return ENVELOPE_TEMPLATES.approximant;
  return ENVELOPE_TEMPLATES.default;
}

export function getVolumeEnvelopeForPhoneme(phonemeName) {
  if (!phonemeName) return _cloneEnvelope(ENVELOPE_TEMPLATES.default);

  let tpl = _envelopeCache.get(phonemeName);
  if (tpl) return _cloneEnvelope(tpl);

  // Extract base phoneme (strip language prefix)
  let base = phonemeName;
  if (base.startsWith('en_')) {
    base = base.slice(3);
  } else {
    // zh_, yue_, jp_ phonemes and special tokens use the default envelope
    tpl = ENVELOPE_TEMPLATES.default;
    _envelopeCache.set(phonemeName, tpl);
    return _cloneEnvelope(tpl);
  }

  tpl = _resolveEnvelopeTemplate(base);
  _envelopeCache.set(phonemeName, tpl);
  return _cloneEnvelope(tpl);
}

// getPhonemeAdjustments 的备忘录：音素面板每帧对每个可见 note 调用一次，
// 未自定义时要重建 weights 数组 + reduce + 逐音素生成包络。用 note 对象
// 作 WeakMap 键 + 轻量签名（歌词 / 已保存 adjustments 的长度与首音素）做
// 失效判断，把每帧重复计算降到近乎零。
const _phonemeAdjCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
let _phonemeAdjEpoch = 0;

/** 音素解析结果变化后调用（resolvePhonemesFromPipeline 完成时）。 */
export function invalidatePhonemeAdjustmentsCache() {
  _phonemeAdjEpoch++;
}

export function getPhonemeAdjustments(note) {
  const adj = note.phonemeAdjustments;
  const sig = (note.lyric || '') + '|' +
    (adj && adj.length ? adj.length + ':' + (adj[0].name || '') : '-') + '|' + _phonemeAdjEpoch;
  if (_phonemeAdjCache) {
    const hit = _phonemeAdjCache.get(note);
    if (hit && hit.sig === sig) return hit.value;
  }

  const value = _computePhonemeAdjustments(note);
  if (_phonemeAdjCache) _phonemeAdjCache.set(note, { sig, value });
  return value;
}

function _computePhonemeAdjustments(note) {
  const phonemes = resolvePhonemes(note.lyric);
  // resolvePhonemes 缓存未命中时返回 fallback [{name: lyric, display: lyric}]（单一音素）。
  // 日语等"一字符多音素"歌词（如"か"→jp_k,jp_a）在异步解析完成前会拿到 fallback，
  // 此时若覆盖已保存的 adjustments 会丢失用户调好的边界比例。检测到 fallback 时
  // 保留已有 adjustments，等 resolvePhonemesFromPipeline 完成后重新 render 对齐。
  const trimmedLyric = (note.lyric || '').trim();
  const isFallback = phonemes.length === 1 && phonemes[0].name === trimmedLyric;
  if (note.phonemeAdjustments && note.phonemeAdjustments.length > 0) {
    const cached = note.phonemeAdjustments;
    if (cached.length === phonemes.length && cached[0].name === phonemes[0].name) {
      for (let i = 0; i < phonemes.length; i++) {
        cached[i].display = phonemes[i].display;
      }
      return cached;
    }
    // fallback 期间不要覆盖已保存的 adjustments
    if (isFallback) {
      return cached;
    }
  }
  // 纯读取：仅计算默认 adjustments 供显示用，不写回 note.phonemeAdjustments。
  // 写回默认值会让合成缓存键（audioSegmentation.computeSynthCacheKey 把
  // phonemeAdjustments 纳入哈希）从 K1(无 adjustments) 变为 K2(默认值)，
  // 导致打开音素菜单后再次播放触发不必要的二次推理。用户实际拖拽/锁定音素时，
  // 由 handlePhonemeMouseDown 显式提交保存，自定义音素排列仍可正常生效。
  //
  // 默认 durationRatio 按 phoneme.weight 比例分配：
  //   - weight 恒为 1（main 进程 resolveLyricToPhonemes 统一附带）
  //   - 推理侧 preprocessing._allocateEqual 也是音符内每音素等分，
  //     两者一致；此前用 en_phoneme_durations.json 朗读统计表加权，
  //     默认边界会画成"辅音比元音长"，与渲染结果不符。
  // 其他（中文/未解析 fallback）：weight 缺失，回退到平均分布
  const weights = phonemes.map(ph => (typeof ph.weight === 'number' && ph.weight > 0) ? ph.weight : 0);
  const weightSum = weights.reduce((s, v) => s + v, 0);
  const hasWeights = weightSum > 0;
  const adjustments = phonemes.map((ph, i) => ({
    id: i,
    name: ph.name,
    display: ph.display,
    offsetRatio: 0,
    durationRatio: hasWeights ? weights[i] / weightSum : 1 / phonemes.length,
    volumePoints: getVolumeEnvelopeForPhoneme(ph.name),
    locked: i === 0,
  }));
  return adjustments;
}

export function getVolumeAtTime(volumePoints, t) {
  if (!volumePoints || volumePoints.length === 0) return 1;
  if (t <= volumePoints[0].t) return volumePoints[0].v;
  if (t >= volumePoints[volumePoints.length - 1].t) return volumePoints[volumePoints.length - 1].v;
  for (let i = 0; i < volumePoints.length - 1; i++) {
    if (t >= volumePoints[i].t && t <= volumePoints[i + 1].t) {
      const ratio = (t - volumePoints[i].t) / (volumePoints[i + 1].t - volumePoints[i].t);
      return volumePoints[i].v + ratio * (volumePoints[i + 1].v - volumePoints[i].v);
    }
  }
  return 1;
}

export function getPhonemeStartX(adj, adjustments) {
  let x = 0;
  for (const a of adjustments) {
    if (a === adj) return x;
    x += a.durationRatio;
  }
  return 0;
}

export function normalizePhonemeRatios(adjustments) {
  const total = adjustments.reduce((s, a) => s + a.durationRatio, 0);
  if (total > 0) {
    for (const a of adjustments) {
      a.durationRatio = a.durationRatio / total;
    }
  }
  return adjustments;
}

export function getVisibleDuration() {
  const w = canvas.clientWidth;
  const visibleBeats = w / (BEAT_WIDTH * getZoomX());
  const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
  const beatsPerSecond = bpm / 60;
  return visibleBeats / beatsPerSecond;
}

// 上一次实际写入 canvas 的尺寸。写 canvas.width/height 会**清空后备缓冲**，
// 在清空与下一次 rAF 绘制之间就是一张空白画布 —— 如果 resizeCanvases 被反复
// 调用（窗口拖拽缩放、ResizeObserver 抖动），每帧都会闪一下。因此只在尺寸/
// dpr 真正变化时才写，并且在写入后立刻同步重绘，不留空白帧。
let _lastCanvasMetrics = null;

export function resizeCanvases() {
  const containerEl = document.getElementById('piano-roll-container');
  const keysContainerEl = document.getElementById('piano-keys-container');
  if (!containerEl || !keysContainerEl) return;
  const containerRect = containerEl.getBoundingClientRect();
  const keysContainerRect = keysContainerEl.getBoundingClientRect();
  const h = keysContainerRect.height;
  const w = containerRect.width;

  // 窗口最小化 / 隐藏时尺寸为 0：不要写 0×0 后备缓冲（恢复时会先闪一帧空白），
  // 等尺寸回来由 ResizeObserver 再次触发。
  if (!(w > 0) || !(h > 0)) return;

  const dprVal = dpr();
  const pxW = Math.max(1, Math.round(w * dprVal));
  const pxH = Math.max(1, Math.round(h * dprVal));
  const metricsChanged = !_lastCanvasMetrics ||
    _lastCanvasMetrics.w !== w ||
    _lastCanvasMetrics.h !== h ||
    _lastCanvasMetrics.dpr !== dprVal ||
    _lastCanvasMetrics.pxW !== pxW ||
    _lastCanvasMetrics.pxH !== pxH;

  if (metricsChanged) {
    _lastCanvasMetrics = { w, h, dpr: dprVal, pxW, pxH };
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    canvas.width = pxW;
    canvas.height = pxH;

    pianoKeysCanvas.style.width = `${PIANO_KEY_WIDTH}px`;
    pianoKeysCanvas.style.height = `${h}px`;
    pianoKeysCanvas.width = Math.max(1, Math.round(PIANO_KEY_WIDTH * dprVal));
    pianoKeysCanvas.height = pxH;

    pianoKeysCtx.setTransform(dprVal, 0, 0, dprVal, 0, 0);
    ctx.setTransform(dprVal, 0, 0, dprVal, 0, 0);
    // 后备缓冲刚被重写：键层缓存的像素尺寸已失效，强制重画。
    _pianoKeysCacheDirty = true;
  }

  // 容器尺寸已变化：失效 parent 高度缓存与 canvas rect 缓存，
  // 否则 hit-test / wheel 仍按旧尺寸计算，出现点击与绘制错位。
  invalidateLayoutCache();
  _staticCacheDirty = true;

  if (metricsChanged) {
    // 同步补一帧，避免"改了后备缓冲但还没画"的那一帧露白。
    _renderRafPendingCancel();
    _doRender();
  } else {
    render();
  }
}

/** 取消已排队但尚未执行的 rAF 绘制（同步绘制后它就多余了）。 */
function _renderRafPendingCancel() {
  if (_renderRaf) {
    cancelAnimationFrame(_renderRaf);
    _renderRaf = 0;
  }
}

export function computeInitialScrollY() {
  const notes = getNotes();
  const showParamArea = isParamAreaVisible();
  const pianoAreaHeight = canvas.parentElement.clientHeight - (showParamArea ? PARAM_CURVE_HEIGHT : 0) - HEADER_HEIGHT;
  const centerY = HEADER_HEIGHT + pianoAreaHeight / 2;

  let targetPitch;
  if (notes.length > 0) {
    let minPitch = 127, maxPitch = 0;
    for (const n of notes) {
      if (n.pitch < minPitch) minPitch = n.pitch;
      if (n.pitch > maxPitch) maxPitch = n.pitch;
    }
    targetPitch = (minPitch + maxPitch) / 2;
  } else {
    targetPitch = 127 / 2;
  }

  return HEADER_HEIGHT + (127 - targetPitch) * NOTE_HEIGHT - centerY;
}

/** 外部音素带的固定高度。18px 刚好够放一行 8px 文字 + 上下留白。 */
const EXT_PHONEME_BAND_HEIGHT = 18;
/** 外部带与宿主音素条之间的间隔。 */
const EXT_PHONEME_BAND_GAP = 3;

/**
 * 音素面板的纵向分区。
 *
 * 抽出来给渲染和命中检测共用：两处各算一遍是"点在带子上却选中了宿主音素"
 * 这类 bug 的老来源。返回的 `barTop/barBottom` 是宿主音素条的范围，
 * `extTop/extBottom` 是外部音素带（没有外部音素时退化成零高度）。
 *
 * @param {number} areaTop
 * @param {number} areaBottom
 */
export function getPhonemeBarLayout(areaTop, areaBottom) {
  const barPadding = 6;
  const labelH = 16;
  const withExt = hasExternalPhonemes();
  const extBottom = areaBottom - barPadding;
  const extTop = withExt ? extBottom - EXT_PHONEME_BAND_HEIGHT : extBottom;
  const barBottom = withExt ? extTop - EXT_PHONEME_BAND_GAP : extBottom;
  return {
    barTop: areaTop + labelH,
    barBottom,
    extTop,
    extBottom,
    hasExt: withExt,
  };
}

// "这一分片里有没有外部音素"决定了面板要不要留出那条带子。逐帧扫全部 notes
// 太浪费（长分片 5000 条），用 notes 版本号 + schema 引用做失效条件：
// 两者都没变就说明扫描结果还成立。
let _extScanCache = { notes: null, version: -1, schema: null, has: false };

/** 当前分片是否存在"插件声明了音素"的音符。 */
export function hasExternalPhonemes() {
  const notes = getNotes();
  const version = getNotesVersion();
  const schema = getProjectExtSchema();
  const c = _extScanCache;
  if (c.notes === notes && c.version === version && c.schema === schema) return c.has;
  let has = false;
  if (schema) {
    for (const n of notes) {
      if (n && n.ext && readPhonemeField(n.ext, schema, 'note')) { has = true; break; }
    }
  }
  _extScanCache = { notes, version, schema, has };
  return has;
}

// 单个 note 的外部音素备忘录。键是 note 对象本身：note.ext 被替换（重新加载、
// 撤销恢复）时引用会变，自然失效；schema 只在工程级变化，一并比对。
const _extPhonemeCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

/**
 * 取一条 note 的**外部**音素（插件给的、宿主只读呈现的那一份）。
 *
 * 与 `getPhonemeAdjustments` 是两个世界：那个是宿主按歌词推导、可编辑、参与合成；
 * 这个是别人家的坐标系，只用来对照显示。
 *
 * @returns {{pluginId:string, phonemes:object[], editable:boolean, truncated:boolean}|null}
 */
export function getExternalPhonemes(note) {
  const schema = getProjectExtSchema();
  if (!schema || !note || !note.ext) return null;
  if (_extPhonemeCache) {
    const hit = _extPhonemeCache.get(note);
    if (hit && hit.ext === note.ext && hit.schema === schema) return hit.value;
  }
  const value = readPhonemeField(note.ext, schema, 'note');
  if (_extPhonemeCache) _extPhonemeCache.set(note, { ext: note.ext, schema, value });
  return value;
}

/**
 * 画外部音素带。
 *
 * 视觉上刻意与宿主音素条分开：宿主条是彩色半透明 + 音量包络曲线，
 * 外部带是灰底小方块、没有曲线、没有选中态 —— 用户一眼能看出"这条不是我能改的"。
 * 宿主不认识的名字（不在 `en_/jp_/zh_/yue_` 命名空间）额外画虚线边框。
 */
function _drawExternalPhonemeBand(ctx, w, c, layout, visibleNotes) {
  const { extTop, extBottom } = layout;
  if (extBottom - extTop < 6) return;
  const bandH = extBottom - extTop;

  ctx.fillStyle = c.bgElevated;
  ctx.fillRect(0, extTop, w, bandH);
  ctx.strokeStyle = c.gridLineMinor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, extTop + 0.5);
  ctx.lineTo(w, extTop + 0.5);
  ctx.stroke();

  let anyLabel = null;
  // 8px 单元格标签的截断估算：每字符宽度用 'M' 测一次（等宽近似），
  // 替代原实现在 while 循环里对每个候选后缀反复 measureText + 拼串。
  // 略保守（偏早截断），宁可少画一两个字符也不压到邻居上。
  ctx.font = '8px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const charW = ctx.measureText('M').width || 5;

  for (const note of visibleNotes) {
    const ext = getExternalPhonemes(note);
    if (!ext) continue;
    const noteStartX = timeToX(note.start);
    const noteWidth = note.duration * BEAT_WIDTH * getZoomX();
    if (noteWidth < 8 || noteStartX + noteWidth < 0 || noteStartX > w) continue;

    const list = ext.phonemes;
    const cellW = noteWidth / list.length;
    const top = extTop + 2;
    const h = bandH - 4;

    for (let i = 0; i < list.length; i++) {
      const ph = list[i];
      const x = noteStartX + i * cellW;
      const cw = cellW;
      // 视口裁剪：整格在画布外就不画（长分片 + 小缩放时省下大量 fill）
      if (x + cw < 0 || x > w) continue;

      if (ph.host) {
        // 宿主认识的：浅灰实心块
        ctx.fillStyle = c.fgDisabled;
        ctx.globalAlpha = 0.22;
        ctx.fillRect(x + 0.5, top, Math.max(1, cw - 1), h);
        ctx.globalAlpha = 1.0;
      } else {
        // 宿主不认识的：只有虚线框，明显更"虚"
        ctx.strokeStyle = c.fgDisabled;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.strokeRect(x + 0.5, top + 0.5, Math.max(1, cw - 1), h - 1);
        ctx.setLineDash([]);
      }

      if (cw > 14) {
        ctx.fillStyle = c.fgMuted;
        // 单格放不下就截断加省略号 —— 小缩放时宁可看不全，也不要压到邻居上
        let label = ph.display || ph.name;
        const maxW = cw - 4;
        const maxChars = Math.max(1, Math.floor((maxW - charW) / charW));
        if (label.length > maxChars) label = `${label.slice(0, maxChars)}…`;
        ctx.fillText(label, x + cw / 2, top + h / 2);
      }
    }

    if (!anyLabel) anyLabel = ext.pluginId;
  }

  // 带子右端标注来源。只在有外部音素时出现，避免空带子还挂个说明。
  if (anyLabel) {
    const text = `外部 · ${anyLabel}`;
    ctx.font = '9px sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = c.bgElevated;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(w - tw - 8, extTop + 1, tw + 8, bandH - 2);
    ctx.globalAlpha = 1.0;
    ctx.fillStyle = c.fgMuted;
    ctx.fillText(text, w - 4, extTop + bandH / 2);
  }
}

function renderPhonemeEditor(ctx, w, h, areaTop, areaBottom, c) {
  const layout = getPhonemeBarLayout(areaTop, areaBottom);
  const barTop = layout.barTop;
  const barBottom = layout.barBottom;
  const barHeight = barBottom - barTop;

  ctx.fillStyle = c.bgElevated;
  ctx.fillRect(0, areaTop, w, areaBottom - areaTop);

  ctx.strokeStyle = c.borderStrong;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, areaTop);
  ctx.lineTo(w, areaTop);
  ctx.stroke();

  // 标题左对齐：右侧让给"外部音素 · 来源"的说明（见 _drawExternalPhonemeBand）。
  ctx.fillStyle = c.fgDisabled;
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('Phoneme', 4, areaTop + 12);
  if (layout.hasExt) {
    ctx.textAlign = 'right';
    ctx.font = '9px sans-serif';
    ctx.fillStyle = c.fgMuted;
    ctx.fillText('外部音素只读', w - 4, areaTop + 12);
  }

  for (let v = 0; v <= 1; v += 0.25) {
    const y = barBottom - barHeight * v;
    ctx.strokeStyle = v === 0.5 ? c.gridLineMajor : c.gridLineMinor;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const notes = getNotes();
  const selectedNoteIds = getSelectedNoteIds();
  const selectedPhonemeNoteId = getSelectedPhonemeNoteId();
  const selectedPhonemeIndex = getSelectedPhonemeIndex();
  const inactiveNoteIds = getCachedInactiveNoteIds(notes);

  // 视口内 note 收集到复用缓冲：避免每帧分配过滤数组；zoom/scroll 在循环外
  // 取值一次（音高曲线主路径同款优化，此处此前漏做）。
  const zoomX = getZoomX();
  const notePixelW = BEAT_WIDTH * zoomX;
  const scrollX = getScrollX();
  const visible = _phonemeVisibleNotes;
  visible.length = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    // 未激活的重叠 note 不显示音素
    if (inactiveNoteIds.has(note.id)) continue;
    const nx = note.start * notePixelW - scrollX;
    const nw = note.duration * notePixelW;
    if (nx + nw >= 0 && nx <= w) visible.push(note);
  }

  for (const note of visible) {
    const adjustments = getPhonemeAdjustments(note);
    if (!adjustments || adjustments.length === 0) continue;

    const noteStartX = timeToX(note.start);
    const noteEndX = timeToX(note.start + note.duration);
    const noteWidth = noteEndX - noteStartX;
    if (noteWidth < 4) continue;

    const isSelected = selectedNoteIds.has(note.id);

    ctx.fillStyle = c.bgPanel;
    ctx.fillRect(noteStartX, barTop, noteWidth, barHeight);
    ctx.strokeStyle = isSelected ? c.accent : c.gridLineMajor;
    ctx.lineWidth = 1;
    ctx.strokeRect(noteStartX, barTop, noteWidth, barHeight);

    let x = noteStartX;
    for (let i = 0; i < adjustments.length; i++) {
      const adj = adjustments[i];
      const phWidth = noteWidth * adj.durationRatio;
      const phEnd = x + phWidth;
      // 视口裁剪：完全在可视区外的音素不必采样包络。
      if (phEnd < 0 || x > w) { x = phEnd; continue; }
      const color = PHONEME_COLORS[i % PHONEME_COLORS.length];
      const isPhSelected = selectedPhonemeNoteId === note.id && selectedPhonemeIndex === i;
      const pts = adj.volumePoints || [{ t: 0, v: 1 }, { t: 1, v: 1 }];

      ctx.fillStyle = color;
      ctx.globalAlpha = isPhSelected ? 0.2 : 0.1;
      ctx.fillRect(x + 1, barTop, phWidth - 2, barHeight);
      ctx.globalAlpha = 1.0;

      if (isPhSelected) {
        ctx.strokeStyle = c.fgPrimary;
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, barTop, phWidth - 2, barHeight);
      }

      // 音量包络：只采样一次并复用同一条 path 做 fill + stroke。
      // 原先填充和描边各采样 51 个点（每点一次 getVolumeAtTime），等于把
      // 包络算了两边 —— 长分段 + 多音素时是音素面板最大的热点。
      // 采样数按像素宽度自适应：窄音素用少量点即可，视觉无差异。
      const steps = phWidth < 24 ? 8 : (phWidth < 64 ? 20 : 40);
      const innerW = phWidth - 2;
      const innerX = x + 1;
      ctx.beginPath();
      ctx.moveTo(innerX, barBottom);
      for (let s = 0; s <= steps; s++) {
        const r = s / steps;
        const px = innerX + r * innerW;
        const v = getVolumeAtTime(pts, r);
        const py = barBottom - barHeight * Math.max(0, Math.min(1, v));
        ctx.lineTo(px, py);
      }
      ctx.lineTo(x + phWidth - 1, barBottom);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.globalAlpha = isPhSelected ? 0.6 : 0.35;
      ctx.fill();
      ctx.globalAlpha = 1.0;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();

      if (isPhSelected) {
        for (let p = 0; p < pts.length; p++) {
          const pt = pts[p];
          const px = x + 1 + pt.t * (phWidth - 2);
          const py = barBottom - barHeight * Math.max(0, Math.min(1, pt.v));
          ctx.fillStyle = c.fgPrimary;
          ctx.beginPath();
          ctx.arc(px, py, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }

      if (phWidth > 20) {
        ctx.fillStyle = c.fgPrimary;
        ctx.font = '9px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const label = adj.display || adj.name || '';
        ctx.fillText(label, x + phWidth / 2, barTop + 10);
      }

      if (adj.locked) {
        ctx.fillStyle = c.warning;
        ctx.font = 'bold 9px sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText('L', x + 3, barTop + 2);
      }

      if (i > 0) {
        ctx.strokeStyle = isPhSelected ? c.fgPrimary : c.fgMuted;
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 2]);
        ctx.beginPath();
        ctx.moveTo(x, barTop);
        ctx.lineTo(x, barBottom);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = isPhSelected ? c.fgPrimary : c.fgSecondary;
        ctx.beginPath();
        ctx.arc(x, barTop + barHeight / 2, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }

      x = phEnd;
    }
  }

  // 外部音素带画在宿主音素条之下：同一 x 轴对齐，用户能逐音对照，
  // 但视觉上是两条互不从属的东西（一条能改、一条只能看）。
  if (layout.hasExt) _drawExternalPhonemeBand(ctx, w, c, layout, visible);
}

// 钢琴键层的离屏缓存（与静态网格层同一套路）。
//
// 键层只依赖 (h, dpr, scrollY, 主题色)：播放/悬停/横向滚动每帧全量重绘它
// 是纯浪费（~50 次 font 赋值 + ~150 次 draw call/帧）。键与 scrollY 是线性
// 关系（pitchToY = HEADER + (127-p)*NOTE_HEIGHT - scrollY），所以缓存按
// NOTE_HEIGHT 整数倍量化 scrollY：页内滚动直接命中，跨页时重画并以亚 NOTE_HEIGHT
// 像素的偏移 blit，误差不可见。
const PIANO_KEY_FONT = '600 11px -apple-system, "Segoe UI", sans-serif';
let _pianoKeysCacheCanvas = null;
let _pianoKeysCacheCtx = null;
let _pianoKeysCacheKey = '';
let _pianoKeysCacheDirty = true;
// 位图对应的 scrollY 基准（已量化到整数个键高）。blit 的平移量必须从它起算，
// 所以这里存的是量化值而不是原始 scrollY。
let _pianoKeysCacheScrollY = 0;
// 位图上下各多留的边距（CSS px）。blit 平移量最大半个键高，平移后露出的边缘
// 条带必须已有内容，否则滚动时会闪出空白条；一个键高足够盖住。
// 导出仅供测试断言使用（mock 上下文记录的是平移前的逻辑坐标）。
export const PIANO_KEYS_CACHE_MARGIN = NOTE_HEIGHT;

function _pianoKeysCacheKeyOf(h, dprVal, scrollY, c) {
  return `${h}|${dprVal}|${Math.round(scrollY / NOTE_HEIGHT)}|${c.bgPanel}|${c.pianoBlackKey}|${c.pianoWhiteKey}|${c.pianoKeyBorder}`;
}

function _renderPianoKeysToCache(c, h, dprVal) {
  const cacheH = h + PIANO_KEYS_CACHE_MARGIN * 2;
  const pxW = Math.max(1, Math.round(PIANO_KEY_WIDTH * dprVal));
  const pxH = Math.max(1, Math.round(cacheH * dprVal));
  if (!_pianoKeysCacheCanvas || _pianoKeysCacheCanvas.width !== pxW || _pianoKeysCacheCanvas.height !== pxH) {
    _pianoKeysCacheCanvas = document.createElement('canvas');
    _pianoKeysCacheCanvas.width = pxW;
    _pianoKeysCacheCanvas.height = pxH;
    _pianoKeysCacheCtx = _pianoKeysCacheCanvas.getContext('2d');
  }
  const kctx = _pianoKeysCacheCtx;
  if (!kctx) return false;
  kctx.setTransform(dprVal, 0, 0, dprVal, 0, 0);
  kctx.clearRect(0, 0, PIANO_KEY_WIDTH, cacheH);
  kctx.fillStyle = c.bgPanel;
  kctx.fillRect(0, 0, PIANO_KEY_WIDTH, cacheH);

  // 键位按量化基准计算（renderPianoKeys 在重建前已写入）；位图第 MARGIN 行
  // 对应屏幕 y=0，所以画之前整体下移 MARGIN，把上下边距留出来。
  const scrollY = _pianoKeysCacheScrollY;
  // yToPitch 会把越界的 y 钳到 0/127，边距里的键问不出来：音域各扩一个键，
  // 再由下面的 y 剔除决定哪些真的落在位图内。
  const startP = Math.max(0, Math.floor(yToPitch(h)) - 1);
  const endP = Math.min(127, Math.ceil(yToPitch(HEADER_HEIGHT)) + 1);
  // 文本样式只在标签分支用到，提出循环赋值一次（原实现每键重置 3 项）。
  kctx.textAlign = 'right';
  kctx.textBaseline = 'middle';

  kctx.save();
  kctx.translate(0, PIANO_KEYS_CACHE_MARGIN);
  for (let p = startP; p <= endP; p++) {
    const y = HEADER_HEIGHT + (127 - p) * NOTE_HEIGHT - scrollY;
    if (y + NOTE_HEIGHT < -PIANO_KEYS_CACHE_MARGIN || y > h + PIANO_KEYS_CACHE_MARGIN) continue;
    const isBlack = BLACK_KEYS.has(p % 12);

    kctx.fillStyle = isBlack ? c.pianoBlackKey : c.pianoWhiteKey;
    kctx.fillRect(0, y, PIANO_KEY_WIDTH, NOTE_HEIGHT);

    kctx.strokeStyle = c.pianoKeyBorder;
    kctx.lineWidth = 0.5;
    kctx.strokeRect(0, y, PIANO_KEY_WIDTH, NOTE_HEIGHT);

    if (NOTE_HEIGHT >= 10) {
      // 走查里"顶部 F#9 出现两次"其实是读错了 10px 下的 "#"：
      // 黑键标签用 #cccccc 画在黑键上、白键标签用 #2a2a3d 画在白键上，
      // 缩放后 "#" 先糊掉，F#9 就退化成 F9，与下一行的 F9 看着一模一样。
      // 这里抬高对比度并把字号提到 11px（键高 16px 仍装得下），
      // 数据本身没有重复——midiToNoteName 是按 midi % 12 取名的。
      kctx.fillStyle = isBlack ? '#f2f3f7' : '#1d1f2b';
      kctx.font = PIANO_KEY_FONT;
      kctx.fillText(midiToNoteName(p), PIANO_KEY_WIDTH - 4, y + NOTE_HEIGHT / 2);
    }
  }
  kctx.restore();
  return true;
}

function renderPianoKeys(c) {
  // 用缓存高度，避免每帧额外一次同步 layout 读取
  const h = _getParentHeight();
  const dprVal = dpr();
  const scrollY = getScrollY();
  const cacheKey = _pianoKeysCacheKeyOf(h, dprVal, scrollY, c);
  if (_pianoKeysCacheDirty || _pianoKeysCacheKey !== cacheKey) {
    // 必须存**量化后**的基准：位图是按它画的，blit 的平移量也要从它起算。
    // 存原始 scrollY 会让位图内容与基准错开（最多半个键高）。
    _pianoKeysCacheScrollY = Math.round(scrollY / NOTE_HEIGHT) * NOTE_HEIGHT;
    if (!_renderPianoKeysToCache(c, h, dprVal)) return;
    _pianoKeysCacheKey = cacheKey;
    _pianoKeysCacheDirty = false;
  }
  // 命中缓存：键层随 scrollY 线性平移。位图第 MARGIN 行是「量化基准」下的
  // 屏幕 y=0，所以整张位图贴到 y =（基准 − 实际 scrollY）− MARGIN。
  // 源矩形不偏移：9 参 drawImage 的源/目标偏移相等时映射是恒等的，
  // 内容并不会动 —— 必须靠目标位置本身来平移。
  // 平移量对齐到整设备像素：半像素 blit 会被双线性重采样，标签和键缝会糊。
  // 代价是与音符行最多差半个设备像素，远小于一个键高，肉眼不可辨。
  const dy = Math.round((_pianoKeysCacheScrollY - scrollY) * dprVal) / dprVal
    - PIANO_KEYS_CACHE_MARGIN;
  pianoKeysCtx.clearRect(0, 0, PIANO_KEY_WIDTH, h);
  pianoKeysCtx.drawImage(
    _pianoKeysCacheCanvas, 0, 0, _pianoKeysCacheCanvas.width, _pianoKeysCacheCanvas.height,
    0, dy, PIANO_KEY_WIDTH, h + PIANO_KEYS_CACHE_MARGIN * 2,
  );
}

// 音高曲线采样时刻的跨帧缓存。
// renderPitchCurve 在播放 / 悬停 / 滚动时每帧执行，而采样网格只由可见窗、
// 画布宽度与曲线版本决定；不缓存时每帧都要重排 + 去重（锚点多时为数万点）。
// 缩放会改变可见窗 → 自然 miss；minAnchorSpacing 把锚点并入量压到像素级，
// 保证 miss 的那一帧也不会被 F0 导入的密集锚点拖慢。
//
// 契约（必须遵守）：每一条修改锚点/笔刷/bakedSegments 的路径都要让
// getPitchCurveVersion() 递增（state.js 的 bumpPitchCurveVersion 已覆盖
// revision 变更、undo/redo、粘贴、导入等入口）。否则缓存键不变，画布会
// 继续用旧采样点渲染出"改了却没反应"的假象。新增修改路径时先确认这一点。
let _pitchSampleTimesCache = null;

function _getPitchCurveSampleTimes(startBeat, endBeat, w, pitchCurve) {
  const key = `${startBeat}|${endBeat}|${w}|${getPitchCurveVersion()}`;
  if (_pitchSampleTimesCache && _pitchSampleTimesCache.key === key) {
    return _pitchSampleTimesCache.times;
  }
  const beatsPerPixel = Math.max(1e-9, (endBeat - startBeat) / Math.max(1, w));
  const times = buildPitchCurveSampleTimes({
    startBeat,
    endBeat,
    width: w,
    interval: PITCH_CURVE_SAMPLE_INTERVAL,
    sortedAnchors: getSortedAnchorPoints(),
    bakedSegments: pitchCurve.bakedSegments || [],
    // 半像素内的多个锚点在画布上是同一竖线，只保留第一个即可。
    minAnchorSpacing: beatsPerPixel * 0.5,
  });
  _pitchSampleTimesCache = { key, times };
  return times;
}

// ---- 实际 F0 叠画（阶段 3）----
// 主曲线仍按锚点求值（编辑语义），这里叠一条"模型真正收到的 F0"：
// 统一求值入口 buildPitchCurveF0Data（含后处理 / 抖动 / 自动颤音）的逐帧
// 结果 Hz → MIDI 半音，细半透明线。渲染循环只画缓存数组，绝不逐帧求值。
// 缓存键 = pitchCurveVersion | notesVersion | bpm | timbreVersion(后处理)
//          | sampleRate | fragment(id:duration)。任何输入变化都会失效。
let _actualF0OverlayCache = null;
let _actualF0DiffCents = 0;

/** "仅显示与主曲线差异 > X 音分"开关：0 / 非正数 / 非有限值 = 显示全部。 */
export function setActualF0DiffThreshold(cents) {
  _actualF0DiffCents = Number.isFinite(cents) && cents > 0 ? cents : 0;
}

/** 取实际 F0 叠画缓存（导出供测试）：{ key, midi, beatPerFrame }，midi=null 表示无曲线。 */
export function getActualF0Overlay() {
  const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
  const frag = getCurrentFragment();
  const sampleRate = getSampleRate();
  const key = `${getPitchCurveVersion()}|${getNotesVersion()}|${bpm}|${getTimbreVersion()}|${sampleRate}|${frag ? `${frag.id}:${frag.duration}` : ''}`;
  if (_actualF0OverlayCache && _actualF0OverlayCache.key === key) return _actualF0OverlayCache;
  const hzFrames = buildPitchCurveF0Data();
  let midi = null;
  if (hzFrames && hzFrames.length > 0) {
    midi = new Float32Array(hzFrames.length);
    for (let i = 0; i < hzFrames.length; i++) {
      midi[i] = hzFrames[i] > 0 ? 69 + 12 * Math.log2(hzFrames[i] / 440) : 0;
    }
  }
  const beatPerFrame = (480 / sampleRate) / (60 / bpm);
  _actualF0OverlayCache = { key, midi, beatPerFrame };
  return _actualF0OverlayCache;
}

function renderPitchCurve(c) {
  const pitchCurve = getPitchCurve();
  if (!pitchCurve.enabled) return;

  // 用缓存宽度，避免每帧额外一次同步 layout 读取
  const w = _getParentWidth();
  const startBeat = xToTime(0);
  const endBeat = xToTime(w);
  const allNotes = getNotes();
  // 未激活的重叠 note 不在音高曲线中绘制锚点。收集到复用缓冲，避免每帧
  // filter 分配新数组（音符多的分段下这是每帧一次的上千元素分配）。
  const inactiveNoteIds = getCachedInactiveNoteIds(allNotes);
  const notes = _pitchCurveNotes;
  notes.length = 0;
  if (inactiveNoteIds.size > 0) {
    for (let i = 0; i < allNotes.length; i++) {
      const n = allNotes[i];
      if (!inactiveNoteIds.has(n.id)) notes.push(n);
    }
  } else {
    for (let i = 0; i < allNotes.length; i++) notes.push(allNotes[i]);
  }
  const selectedAnchorIndices = getSelectedAnchorIndices();
  const pitchDragAnchorIdx = getPitchDragAnchorIdx();
  const currentBrushStroke = getCurrentBrushStroke();

  const hasCustom = isPitchCurveCustomized();
  const autoPoints = generateAutoPitchPoints();
  // 未激活区间的合并列表（用于锚点可见性判断），每帧只算一次。
  const inactiveIntervals = inactiveNoteIds.size > 0
    ? _getInactiveIntervals(allNotes, inactiveNoteIds)
    : null;

  function drawAutoPoints(style, lineW, dash) {
    if (autoPoints.length === 0) return;
    // autoPoints 按 time 升序，二分定位第一个进入视口的点，避免每帧
    // 全量遍历整个分段的锚点（长分段下可达数万个点）。
    let si = 0;
    {
      let lo = 0;
      let hi = autoPoints.length;
      const from = startBeat - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (autoPoints[mid].time < from) lo = mid + 1;
        else hi = mid;
      }
      si = lo;
    }
    ctx.strokeStyle = style;
    ctx.lineWidth = lineW;
    ctx.setLineDash(dash);
    ctx.beginPath();
    let drawing = false;
    for (let i = si; i < autoPoints.length; i++) {
      const pt = autoPoints[i];
      if (pt.time > endBeat + 1) break;
      if (pt.time < startBeat - 1) continue;
      const px = timeToX(pt.time);
      const py = pitchToY(pt.pitch);
      if (!drawing) { ctx.moveTo(px, py); drawing = true; }
      else ctx.lineTo(px, py);
      if (pt.breakAfter) drawing = false;
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // ---- 自动音高曲线层（白=生效 / 灰=被手动覆盖）----
  const autoCfg = getResolvedAuto();
  const autoOn = !!(autoCfg && autoCfg.enabled);
  const coverage = getManualCoverage();

  // 手动区背景带：一眼看出"这一段是手动的"
  if (coverage.length > 0) {
    ctx.fillStyle = c.pitchManualRegion || 'rgba(91, 141, 239, 0.07)';
    const h = ctx.canvas ? ctx.canvas.height : 0;
    for (const r of coverage) {
      const x0 = timeToX(r.start);
      const x1 = timeToX(r.end);
      if (x1 < 0 || x0 > w) continue;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
    }
  }

  /**
   * 采样焦点在时间上是单调递增的（ts 升序，取相邻两点中点），
   * 因此 coverage 的线性查找可以用「区间指针只前进」代替每次从头扫描。
   */
  function _makeCoverageColorAt() {
    let idx = 0;
    return function coverageColorAt(t) {
      while (idx < coverage.length && t > coverage[idx].end) idx++;
      const r = coverage[idx];
      return r && t >= r.start ? c.pitchAutoMuted : c.pitchAutoActive;
    };
  }

  /**
   * 曲线采样时刻：可见窗内均匀采样 ∪ 可见窗内锚点/派生段端点，升序返回。
   *
   * 采样域固定为当前可见窗（两端各留 1 拍余量），**不随锚点数量或最远锚点
   * 变化**。旧实现把「最远锚点 + 2」当作右端，于是增删锚点会整体重排采样
   * 网格：锚点密集时视口内采样间隔被拉大，实线漏掉尖峰；网格相位一变，
   * 前后段曲线的位置看起来就像被缩放或跳变。把锚点时间并入采样点后，
   * 实线精确经过每个锚点，与锚点圆点严格对齐。
   *
   * 结果走模块级缓存：播放/悬停每帧都会重绘，同一视口只构建一次。
   */
  function curveSampleTimes() {
    return _getPitchCurveSampleTimes(startBeat, endBeat, w, pitchCurve);
  }

  /**
   * 绘制实际生效的自动曲线：作用域外白色实线、作用域内灰色虚线。
   *
   * 采样点 = 均匀采样 ∪ 锚点时间（F11）：旧实现只按等间隔采样，
   * 缩小到全曲视口时每 8 个锚点才画 1 个 —— 界面上被抹平的噪声，
   * 合成时一个不少地进入 F0（"看着干净、听着发抖"）。
   */
  function drawAutoCurve() {
    if (!autoOn) return;
    const ts = curveSampleTimes();
    const coverageColorAt = _makeCoverageColorAt();

    ctx.save();
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    let color = null;
    let started = false;
    let lastX = 0;
    let lastY = 0;
    // 相邻采样段共享端点：上一段的 p1 就是下一段的 p0，直接复用，
    // 采样求值次数约减半（t1===t0 的重复时刻也由这里兜住）。
    let prevP = null;
    for (let i = 0; i < ts.length - 1; i++) {
      const t0 = ts[i];
      const t1 = ts[i + 1];
      if (t1 === t0) continue;
      const p0 = prevP !== null ? prevP : getPitchAtTime(t0);
      const p1 = getPitchAtTime(t1);
      prevP = p1;
      if (p0 === null || p1 === null) {
        if (started) { ctx.stroke(); started = false; color = null; }
        continue;
      }
      const col = coverageColorAt((t0 + t1) / 2);
      if (col !== color) {
        if (started) ctx.stroke();
        ctx.strokeStyle = col;
        ctx.setLineDash(col === c.pitchAutoMuted ? [4, 3] : []);
        ctx.beginPath();
        lastX = timeToX(t0);
        lastY = pitchToY(p0);
        ctx.moveTo(lastX, lastY);
        color = col;
        started = true;
      }
      lastX = timeToX(t1);
      lastY = pitchToY(p1);
      ctx.lineTo(lastX, lastY);
    }
    if (started) ctx.stroke();
    ctx.restore();
  }

  /**
   * 实际 F0 叠画：统一求值入口的逐帧结果（含后处理/抖动/颤音），细半透明线。
   * 只画缓存数组；音符外（F0=0）断线不画，与"模型收到静音"一致。
   * _actualF0DiffCents > 0 时仅画与主曲线差异超过阈值的帧段。
   */
  function drawActualF0Overlay() {
    const ov = getActualF0Overlay();
    if (!ov.midi) return;
    const { midi, beatPerFrame } = ov;
    const i0 = Math.max(0, Math.floor((startBeat - 1) / beatPerFrame));
    const i1 = Math.min(midi.length - 1, Math.ceil((endBeat + 1) / beatPerFrame));
    ctx.save();
    ctx.strokeStyle = c.pitchActualF0 || 'rgba(255, 183, 77, 0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    let drawing = false;
    for (let i = i0; i <= i1; i++) {
      const m = midi[i];
      if (!(m > 0)) { drawing = false; continue; }
      const beat = i * beatPerFrame;
      if (_actualF0DiffCents > 0) {
        const main = getPitchAtTime(beat);
        if (main === null || Math.abs(m - main) * 100 <= _actualF0DiffCents) { drawing = false; continue; }
      }
      const px = timeToX(beat);
      const py = pitchToY(m);
      if (!drawing) { ctx.moveTo(px, py); drawing = true; }
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  }

  if (!hasCustom) {
    // 没有手动内容时：自动层就是唯一曲线，直接画真实曲线；auto 关闭则保留旧虚线
    if (autoOn) drawAutoCurve();
    else drawAutoPoints(c.pitchAutoPoint, 2, [6, 4]);
    drawActualF0Overlay();

    for (const note of notes) {
      const startX = timeToX(note.start);
      const endX = timeToX(note.start + note.duration);
      const y = pitchToY(note.pitch);
      if (endX < 0 || startX > w) continue;

      ctx.fillStyle = c.successSoft;
      ctx.beginPath();
      ctx.arc(startX, y, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(endX, y, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    if (currentBrushStroke && currentBrushStroke.points.length >= 2) {
      ctx.strokeStyle = c.warning;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      let first = true;
      for (const pt of currentBrushStroke.points) {
        const px = timeToX(pt.time);
        const py = pitchToY(pt.pitch);
        if (first) { ctx.moveTo(px, py); first = false; }
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    return;
  }

  // 有手动内容时：先画自动层（灰/白），再由手动曲线与锚点覆盖其上
  if (autoOn) drawAutoCurve();
  else drawAutoPoints(c.pitchAutoLine, 1.5, [4, 3]);
  drawActualF0Overlay();

  // autoPoints 现在只在 note 起始/末端有拟合点（breakAfter 阻止 note 内部插值），
  // drawAutoPoints 仅做 moveTo 不会画出线段，这里补画拟合点小圆点保持视觉参考。
  ctx.fillStyle = c.pitchAutoLine;
  for (const note of notes) {
    const startX = timeToX(note.start);
    const endX = timeToX(note.start + note.duration);
    const y = pitchToY(note.pitch);
    if (endX < 0 || startX > w) continue;
    ctx.beginPath();
    ctx.arc(startX, y, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(endX, y, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }

  if (pitchCurve.anchorPoints.length > 0) {
    // 与自动层共用同一套采样时刻：可见窗固定 + 锚点时间并入。
    // 旧实现按「最远锚点 + 2」等间隔采样，锚点数量一变，整条实线的采样
    // 网格就重排（步长、相位同时变），密集锚点的尖峰被漏采，于是出现
    // 整体缩放和前后段位置跳变。改为按时间逐点连接后，曲线精确经过
    // 每个可见锚点，缩放与锚点数量都不再影响曲线形状。
    const ts = curveSampleTimes();

    ctx.strokeStyle = c.pitchLine;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let first = true;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      // 一次求值同时拿到音高与「是否在激活音符内」，不再额外二分一次。
      const { pitch, note: activeNote } = _getPitchStateAtTime(t);
      // 音符外不画（与 F0=0 一致）：锚点曲线会在音符空隙内外推插值，
      // 必须按音符覆盖断开路径，不能把空隙两侧连成直线。
      if (pitch === null || !activeNote) {
        if (!first) { ctx.stroke(); ctx.beginPath(); first = true; }
        continue;
      }
      const px = timeToX(t);
      const py = pitchToY(pitch);
      if (first) { ctx.moveTo(px, py); first = false; }
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // 鼠标按住的锚点索引提出循环：每帧只需查询一次，不必对每个锚点都问一遍。
    const activeAnchorIdx = getActiveAnchorIdx();
    for (let i = 0; i < pitchCurve.anchorPoints.length; i++) {
      const ap = pitchCurve.anchorPoints[i];
      const px = timeToX(ap.time);
      // 视口剔除：F0 导入可产生数万锚点，缩小时若不做剔除，每帧要对离屏锚点
      // 逐个执行 arc+fill+stroke。选中/按压中的锚点豁免（r=12 的光环与数值
      // 标签要完整可见），其余离屏锚点直接跳过。
      const isSelected = selectedAnchorIndices.has(i) || i === pitchDragAnchorIdx;
      const isActive = i === activeAnchorIdx; // 鼠标按住此锚点
      if (!isSelected && !isActive && (px < -14 || px > w + 14)) continue;
      // 落在未激活 note 时段内的锚点不显示（O(log n) 二分，替代原先
      // 对每个锚点遍历全部 notes 的 O(anchors × notes) 检查）。放在视口
      // 剔除之后：离屏锚点连二分查找都省掉。
      if (inactiveIntervals && _isTimeInInactive(inactiveIntervals, ap.time)) continue;
      const py = pitchToY(ap.pitch);
      const strength = Math.max(0, Math.min(100, Math.round(ap.strength ?? 100)));

      // 强度 < 100：锚点不再"咬住"曲线，用虚线把锚点连到曲线实际经过的位置，
      // 让用户一眼看出这个锚点被拉走了多少。
      if (strength < 100) {
        const effPitch = getPitchAtTime(ap.time);
        if (effPitch !== null && Math.abs(effPitch - ap.pitch) > 0.01) {
          const effY = pitchToY(effPitch);
          ctx.save();
          ctx.strokeStyle = c.accentLine || c.fgMuted;
          ctx.globalAlpha = 0.85;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px, effY);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.arc(px, effY, 2.5, 0, Math.PI * 2);
          ctx.fillStyle = c.pitchLine;
          ctx.fill();
          ctx.restore();
        }
      }

      // 按压反馈：放大 + 发光阴影，让用户清楚知道"按下了哪个锚点"。
      if (isActive) {
        ctx.save();
        ctx.shadowColor = c.accent;
        ctx.shadowBlur = 14;
      }
      const radius = isSelected ? 7 : (isActive ? 7 : 6);
      ctx.fillStyle = isSelected ? c.fgPrimary : (isActive ? c.accent : c.pitchPoint);
      ctx.beginPath();
      ctx.arc(px, py, radius, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = isSelected ? c.accent : (isActive ? c.accent : c.shadowColor);
      ctx.lineWidth = isSelected ? 2.5 : (isActive ? 2.5 : 1.5);
      ctx.stroke();
      if (isActive) {
        ctx.restore();
      }

      if (isSelected) {
        ctx.strokeStyle = c.accentLine;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(px, py, 12, 0, Math.PI * 2);
        ctx.stroke();

        // 在选中锚点旁显示 数值 / 强度 / 平滑，便于右键拖拽时实时观察变化。
        const sm = Math.max(0, Math.min(100, Math.round(ap.smoothness ?? 0)));
        const pitchLabel = Number.isInteger(ap.pitch) ? String(ap.pitch) : ap.pitch.toFixed(2);
        const label = `P${pitchLabel} ${t('fragment.abbrStrength')} ${strength} ${t('fragment.abbrSmoothing')} ${sm}`;
        ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const labelX = px + 14;
        const labelY = py - 12;
        const padX = 3, padY = 1;
        const metrics = ctx.measureText(label);
        const tw = metrics.width;
        const th = 11;
        // 主题表面色背景便于阅读（浅色主题下深底深字不可读）
        ctx.fillStyle = c.hudBg;
        ctx.fillRect(labelX - padX, labelY - th / 2 - padY, tw + padX * 2, th + padY * 2);
        ctx.fillStyle = c.accentLine || c.fgPrimary;
        ctx.fillText(label, labelX, labelY);
      }
    }
  }

  if (currentBrushStroke && currentBrushStroke.points.length >= 2) {
    ctx.strokeStyle = c.warning;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    let first = true;
    for (const pt of currentBrushStroke.points) {
      const px = timeToX(pt.time);
      const py = pitchToY(pt.pitch);
      if (first) { ctx.moveTo(px, py); first = false; }
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }
}

/**
 * 音色 / 后处理 lane：绘制当前参数（f0Smooth / specSmoothT / …）的自动化曲线。
 *
 * 每个参数一条独立曲线、各自量纲，所以这里只绘制"当前选中参数"的曲线：
 * 把百分比、整数帧、毫秒、σ 混画在同一条 lane 上既无法读数也无法比较，
 * 参数切换由参数面板的子标签完成（DOM 层）。
 */
function renderTimbreLane(c, w, areaTop, areaBottom) {
  const paramId = getActiveTimbreParam();
  const def = POSTPROCESS_PARAMS[paramId];
  if (!def) return;
  const color = c[def.colorKey] || c.accent;
  const { min, max } = _getParamCurveYRange();

  // 刻度与参数名（右上角），与 VOL/PAN lane 保持同一布局
  ctx.save();
  ctx.fillStyle = c.fgDisabled;
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(formatParamValue(paramId, max, t), 4, areaTop + 12);
  ctx.fillText(formatParamValue(paramId, min, t), 4, areaBottom - 4);
  ctx.textAlign = 'right';
  ctx.fillStyle = color;
  ctx.fillText(paramUnitText(def, t), w - 4, areaTop + 12);

  const startBeat = xToTime(0);
  const endBeat = xToTime(w);
  const anchors = getTimbreKeyframes(paramId);

  // 空曲线：画默认值参考线，提示"当前为常量"
  if (anchors.length === 0) {
    const y = _valueToParamY(getTimbreDefault(paramId));
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.restore();
    return;
  }

  // 曲线：逐像素采样（参数曲线不像音高那样需要亚像素精度）
  const steps = Math.max(120, Math.min(1200, Math.round(w)));
  const span = Math.max(0.001, endBeat - startBeat);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const t = startBeat + (i / steps) * span;
    const value = getTimbreValueAt(paramId, t);
    const px = (i / steps) * w;
    const py = _valueToParamY(value);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // 锚点
  const selected = getSelectedTimbreAnchors();
  const dragIdx = getTimbreDragAnchorIdx();
  for (let i = 0; i < anchors.length; i++) {
    const kf = anchors[i];
    const px = timeToX(kf.time);
    if (px < -12 || px > w + 12) continue;
    const py = _valueToParamY(kf.value);
    const isSelected = selected.has(i) || i === dragIdx;
    const strength = Math.max(0, Math.min(100, Math.round(kf.strength ?? 100)));

    // 强度 < 100 时用虚线连到曲线实际位置
    if (strength < 100) {
      const effValue = getTimbreValueAt(paramId, kf.time);
      const effY = _valueToParamY(effValue);
      if (Math.abs(effY - py) > 1) {
        ctx.save();
        ctx.strokeStyle = c.accentLine || c.fgMuted;
        ctx.globalAlpha = 0.85;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(px, effY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(px, effY, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.restore();
      }
    }

    ctx.beginPath();
    ctx.arc(px, py, isSelected ? 6.5 : 5, 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? c.fgPrimary : color;
    ctx.fill();
    ctx.strokeStyle = isSelected ? c.accent : c.shadowColor;
    ctx.lineWidth = isSelected ? 2.5 : 1.5;
    ctx.stroke();

    if (isSelected) {
      const label = `${formatParamValue(paramId, kf.value, t)} ${t('fragment.abbrStrength')} ${strength} ${t('fragment.abbrSmoothing')} ${Math.round(kf.smoothness ?? 0)}`;
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const tw = ctx.measureText(label).width;
      const labelX = Math.min(w - tw - 8, px + 12);
      const labelY = Math.max(areaTop + 20, py - 14);
      ctx.fillStyle = c.hudBg;  // 主题表面色：浅色主题下不能画深底深字
      ctx.fillRect(labelX - 3, labelY - 6.5, tw + 6, 14);
      ctx.fillStyle = c.fgPrimary;
      ctx.fillText(label, labelX, labelY);
    }
  }
  ctx.restore();
}

/**
 * 拖拽锚点时贴在指针旁的数值 HUD（音高曲线与音色曲线共用）。
 * 右键按住锚点上下左右拖动会同时修改"强度"和"平滑过渡"，这里实时回显两者，
 * 加上正在拖动的数值本身，用户不必去看检查器。
 */
export function _drawAnchorDragHud(c, w, h) {
  const hud = getAnchorDragHud();
  if (!hud) return;
  // 每项带自己的颜色：数值用主前景色，操作提示（左右调强度 / 上下调平滑）用次级色，
  // 免得"提示"和"读数"混成一片。
  const lines = [];
  if (hud.title) lines.push({ text: hud.title, color: c.fgPrimary });
  lines.push({
    text: `${hud.strengthLabel || t('fragment.anchorStrength')} ${hud.strength}   ${hud.smoothnessLabel || t('fragment.smoothing')} ${hud.smoothness}`,
    color: c.fgPrimary,
  });
  if (hud.valueLabel) lines.push({ text: hud.valueLabel, color: c.fgPrimary });
  if (hud.hint) lines.push({ text: hud.hint, color: c.fgMuted || c.fgSecondary });

  ctx.save();
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let maxW = 0;
  for (const line of lines) maxW = Math.max(maxW, ctx.measureText(line.text).width);
  const padX = 8;
  const lineH = 14;
  const boxW = maxW + padX * 2;
  const boxH = lines.length * lineH + 8;
  let x = hud.x + 16;
  let y = hud.y - boxH - 10;
  if (x + boxW > w - 4) x = Math.max(4, hud.x - boxW - 16);
  if (y < 4) y = Math.min(h - boxH - 4, hud.y + 18);

  // 主题表面色：浅色主题下不能画"深底 + 深字"（fgPrimary 在浅色主题是深色）
  ctx.fillStyle = c.hudBg;
  ctx.strokeStyle = c.hudBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x + 0.5, y + 0.5, boxW - 1, boxH - 1, 4);
  } else {
    ctx.rect(x + 0.5, y + 0.5, boxW - 1, boxH - 1);
  }
  ctx.fill();
  ctx.stroke();
  for (let i = 0; i < lines.length; i++) {
    ctx.fillStyle = lines[i].color;
    ctx.fillText(lines[i].text, x + padX, y + 4 + lineH * (i + 0.5));
  }
  ctx.restore();
}

/**
 * note 上插件曲线的解析缓存。
 *
 * 归一化要排序、要过滤非法点，每帧对每个可见音符重算是实打实的浪费。
 * 缓存键取 `ext` 的**引用**而不是内容：编辑一个音符会重建它的 ext（或整条 note），
 * 引用一变即失效；而 schema 换了（打开另一个工程）也要跟着失效。
 */
const _noteCurveCache = new WeakMap();

function _noteCurves(note, schema) {
  if (!note || !note.ext || typeof note.ext !== 'object' || !schema) return null;
  const hit = _noteCurveCache.get(note);
  if (hit && hit.ext === note.ext && hit.schema === schema) return hit.curves;
  const curves = collectCurves(note.ext, schema, 'note').map((cv) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of cv.points) {
      if (p.v < lo) lo = p.v;
      if (p.v > hi) hi = p.v;
    }
    // 声明了 clamp 就用它做纵向标尺：插件说了"这条通道的合理范围是 0–1"，
    // 按数据自身 min/max 拉伸会把"一直贴顶"和"波动很小"画成同一个样子。
    if (cv.spec.clamp) {
      lo = cv.spec.clamp[0];
      hi = cv.spec.clamp[1];
    }
    if (!(hi > lo)) hi = lo + 1;
    return { cv, lo, hi };
  });
  _noteCurveCache.set(note, { ext: note.ext, schema, curves });
  return curves;
}

/**
 * 在 note 内部叠加插件声明的曲线（`kind: 'curve'`）。
 *
 * 为什么画在 note 里、不画进参数 lane
 * --------------------------------
 * 宿主不知道这条曲线的量纲，也不知道它对应哪条参数。画到音高/音量 lane 上，
 * 用户会以为那是可拖的宿主参数 —— 而拖了不会有任何效果，因为合成根本不读它。
 * 画在 note 矩形内、按 note 自身高度归一，表达的是"这条数据属于这个音符"
 * 这一件确定的事，不多也不少。
 *
 * 虚线 + 半透明的用意：它是**只读的旁证**，不是可以抓的东西。
 */
function _drawNoteExtCurves(ctx, c, notes, beatToPixel, scrollX, w) {
  const schema = getProjectExtSchema();
  if (!schema || !Array.isArray(notes) || notes.length === 0) return;
  let started = false;
  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 2]);
  ctx.strokeStyle = c.fgMuted || c.fgSecondary;
  ctx.globalAlpha = 0.8;
  for (const note of notes) {
    const curves = _noteCurves(note, schema);
    if (!curves || curves.length === 0) continue;
    const x = note.start * beatToPixel - scrollX;
    const nw = note.duration * beatToPixel;
    if (x + nw < 0 || x > w || nw < 10) continue;
    const y = pitchToY(note.pitch);
    const top = y + 2;
    const bottom = y + NOTE_HEIGHT - 2;
    const hh = bottom - top;
    if (hh <= 2) continue;
    for (const { cv, lo, hi } of curves) {
      // 采样密度按像素宽自适应，上限 24 段：再宽的音符也只是一条示意线，
      // 而每多一段就多一次二分求值（拖动时逐帧执行）。
      const steps = Math.max(2, Math.min(24, Math.floor(nw / 4)));
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const mixed = sampleCurve(cv.points, t, cv.spec.interp);
        if (mixed === null) continue;
        const v = applyCurveSpec(mixed, cv.spec);
        const norm = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
        const px = x + 1 + t * (nw - 2);
        const py = bottom - norm * hh;
        if (i === 0 || !started) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
        started = true;
      }
      ctx.stroke();
      started = false;
    }
  }
  ctx.restore();
}

/**
 * 在 note 上叠加颤音 / 渐入渐出的视觉指示，让用户一眼看出哪些 note 启用了效果。
 * - 渐入/渐出：在 note 左/右边缘画半透明三角形（从 0 → 1 / 1 → 0 的增益包络示意）。
 * - 颤音：在 note 左上角画一个小正弦波标记（≈），仅在 note 宽度足够时显示。
 * 颜色采用半透明叠加，避免遮挡 note 本体的歌词与选中态。
 */
function _drawNoteEffectIndicators(ctx, c, note, x, y, w, h) {
  const hasFadeIn = note.fadeIn && note.fadeIn > 0;
  const hasFadeOut = note.fadeOut && note.fadeOut > 0;
  const hasVibrato = note.vibrato && note.vibrato.enabled;

  if (!hasFadeIn && !hasFadeOut && !hasVibrato) return;

  // 渐入/渐出三角形：宽度按 fade 时长占 note 时长的比例缩放（最大不超过 note 宽度的 40%）。
  // fade 时长单位 ms，note 时长单位 beats；通过 bpm 换算成同单位比较。
  const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
  const noteDurSec = (note.duration / bpm) * 60;
  if (hasFadeIn || hasFadeOut) {
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
    const maxFadeW = w * 0.4;
    if (hasFadeIn) {
      const fadeInSec = note.fadeIn / 1000;
      const ratio = noteDurSec > 0 ? Math.min(1, fadeInSec / noteDurSec) : 1;
      const fw = Math.max(4, Math.min(maxFadeW, w * ratio));
      // 左边缘三角形：从左上角 (x, y) → (x+fw, y+h/2) → (x, y+h)，模拟 0→1 增益
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + fw, y + h / 2);
      ctx.lineTo(x, y + h);
      ctx.closePath();
      ctx.fill();
    }
    if (hasFadeOut) {
      const fadeOutSec = note.fadeOut / 1000;
      const ratio = noteDurSec > 0 ? Math.min(1, fadeOutSec / noteDurSec) : 1;
      const fw = Math.max(4, Math.min(maxFadeW, w * ratio));
      // 右边缘三角形：从 (x+w-fw, y+h/2) → (x+w, y) → (x+w, y+h)，模拟 1→0 增益
      ctx.beginPath();
      ctx.moveTo(x + w - fw, y + h / 2);
      ctx.lineTo(x + w, y);
      ctx.lineTo(x + w, y + h);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // 颤音标记：左上角小正弦波，仅在 note 宽度足够（> 22px）时显示，避免挤占歌词空间。
  // 用 accent 色 + 半透明，与 note 本体形成对比但不过分突兀。
  if (hasVibrato && w > 22) {
    ctx.save();
    ctx.strokeStyle = c.accent;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1.2;
    const bx = x + 3;
    const by = y + 3;
    const bw = 12;
    const bh = 5;
    ctx.beginPath();
    // 简化的正弦波：两个半周期，从左到右
    for (let i = 0; i <= 16; i++) {
      const t = i / 16;
      const px = bx + t * bw;
      const py = by + bh / 2 + Math.sin(t * Math.PI * 2) * (bh / 2);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  }
}

let _renderRaf = 0;
export function render() {
  if (_renderRaf) return;
  _renderRaf = requestAnimationFrame(() => { _renderRaf = 0; _doRender(); });
}

/**
 * U3：把当前画布状态写成一句读屏可播报的摘要。
 *
 * 这里只缓存「计数 → 文本」的映射，避免每帧重新拼串；`announce` 仍然每帧调用，
 * 由它自己的 500ms 节流决定是否写入/重播 —— 不改变“相同文本在节流窗口结束后
 * 仍可重播”的既有语义。
 */
let _lastA11yText = { key: '', text: '' };
function _announceCanvasState() {
  const notes = getNotes();
  const sel = getSelectedNoteIds();
  const selCount = sel ? (sel.size ?? sel.length) : 0;
  const key = `${notes.length}|${selCount}`;
  if (_lastA11yText.key !== key) {
    _lastA11yText = {
      key,
      text: selCount > 0
        ? `共 ${notes.length} 个音符，已选中 ${selCount} 个`
        : `共 ${notes.length} 个音符`,
    };
  }
  announce('piano-roll-a11y-status', _lastA11yText.text);
}

// Static layer cache (background + grid lines)
//
// 关键：缓存不按精确的 scrollX 键控。分页跟随动画在 ~220–420ms 内连续改写
// scrollX（约 0.7 视口），若把 scrollX 放进键，每帧都要重建静态层（实测重建
// 2.85ms vs 命中 2.07ms）。改为世界坐标锚定：缓存一条覆盖 2 个视口宽的网格带，
// 锚点量化到视口边界；横向滚动停留在同一页内时键命中，只做带偏移的 drawImage。
let _staticCacheCanvas = null;
let _staticCacheKey = '';
let _staticCacheDirty = true;
const STATIC_STRIP_VIEWPORTS = 2;

/** 静态层锚点：按视口宽量化到页边界（世界 x，≥0）。 */
function _staticAnchorX(scrollX, viewportW) {
  if (!(viewportW > 0)) return 0;
  const x = Number.isFinite(scrollX) && scrollX > 0 ? scrollX : 0;
  return Math.floor(x / viewportW) * viewportW;
}

export function invalidateStaticCache() {
  _staticCacheDirty = true;
}

/** 仅供测试：强制重建钢琴键层缓存（绕过量化档命中）。 */
export function invalidatePianoKeysCache() {
  _pianoKeysCacheDirty = true;
  _pianoKeysCacheKey = '';
  // 重置基准：否则量化档命中时 _pianoKeysCacheScrollY 仍是旧值，
  // 新 scrollY 的位图会用错误的基准画。
  _pianoKeysCacheScrollY = 0;
}

// 音符绘制按样式分组的复用缓冲（8 种组合：警告 × 选中 × 音高模式）。
// 每帧只做 length = 0 复用，避免长分段下每帧分配上千个临时对象。
const _NOTE_STYLE_GROUPS = 8;
const _noteGroups = [];
for (let i = 0; i < _NOTE_STYLE_GROUPS; i++) _noteGroups.push([]);

// 音素面板的视口内 note 复用缓冲（renderPhonemeEditor 每帧填充，
// 避免 filter 每帧分配新数组；与 _noteGroups 同一套路）。
const _phonemeVisibleNotes = [];
// 音高曲线的"非未激活 note"复用缓冲（renderPitchCurve 每帧填充，同上）。
const _pitchCurveNotes = [];
// 拖拽期间会跳过 inactive 检测，复用同一个空 Set，避免每帧新建
const EMPTY_NOTE_ID_SET = new Set();

function _doRender() {
  // 窗口关闭 / DOM 卸载后仍可能有一个已排队的 rAF 回调到达：此时 canvas 已脱离
  // 文档，parentElement 为 null。跳过这一帧而不是抛异常（异常会打断调用方的
  // 拖拽收尾逻辑）。
  if (!canvas.parentElement) return;
  const w = canvas.parentElement.clientWidth;
  const h = canvas.parentElement.clientHeight;
  _lastViewportWidth = w;
  // 缓存 clientHeight/Width 供本帧所有 helper 复用，避免 O(N) 次 layout 读取（性能审查 #1）
  _cachedParentHeight = h;
  _cachedParentWidth = w;
  _layoutCacheValid = true;
  // 缩放/滚动/尺寸变化后重新对齐已推理区间绿块（内部按位置键去重，每帧开销可忽略）。
  refreshPreviewRangeLayout();
  _renderInFlight++;
  try {
    _doRenderImpl(w, h);
    _announceCanvasState();
  } finally {
    _renderInFlight--;
  }
}
function _doRenderImpl(w, h) {
  const c = getCanvasColors();
  const dprVal = dpr();
  const pixelW = Math.floor(w * dprVal);
  const pixelH = Math.floor(h * dprVal);

  const currentProject = getCurrentProject();
  const beatsPerMeasure = beatsPerMeasureOf(currentProject && currentProject.timeSignature);
  const showParamArea = isParamAreaVisible();
  const pianoAreaBottom = showParamArea ? _getParamCurveAreaTop() : h;

  // 静态层按「视口量化的页锚点」键控，横向滚动在页内不触发重建（见上方注释）。
  const anchorX = _staticAnchorX(getScrollX(), w);
  const stripW = w * STATIC_STRIP_VIEWPORTS;
  const stripPixelW = Math.floor(stripW * dprVal);
  // 世界 x → 缓存带内 x：worldPx - anchorX（BEAT_WIDTH*zoom 是世界像素/拍）。
  const worldXToStrip = (beats) => beats * BEAT_WIDTH * getZoomX() - anchorX;
  const staticCacheKey = `${w}|${h}|${dprVal}|${anchorX}|${getScrollY()}|${getZoomX()}|${beatsPerMeasure}|${showParamArea}|${pianoAreaBottom}|${c.bgElevated}|${c.gridLineMeasure}|${c.gridLineMajor}|${c.gridLineMinor}|${c.timeText}`;

  if (_staticCacheDirty || _staticCacheKey !== staticCacheKey ||
      !_staticCacheCanvas || _staticCacheCanvas.width !== stripPixelW || _staticCacheCanvas.height !== pixelH) {
    // Rebuild static layer (background + grid lines) on a world-anchored strip.
    if (!_staticCacheCanvas || _staticCacheCanvas.width !== stripPixelW || _staticCacheCanvas.height !== pixelH) {
      _staticCacheCanvas = document.createElement('canvas');
      _staticCacheCanvas.width = stripPixelW;
      _staticCacheCanvas.height = pixelH;
    }
    const cacheCtx = _staticCacheCanvas.getContext('2d');
    cacheCtx.setTransform(dprVal, 0, 0, dprVal, 0, 0);
    cacheCtx.clearRect(0, 0, stripW, h);

    // Background
    cacheCtx.fillStyle = c.bgElevated;
    cacheCtx.fillRect(0, 0, stripW, h);

    // Vertical grid lines (beats) — world coords, offset into the strip.
    const startBeat = anchorX / (BEAT_WIDTH * getZoomX());
    const endBeat = (anchorX + stripW) / (BEAT_WIDTH * getZoomX());
    cacheCtx.lineWidth = 0.5;
    forEachGridLine(startBeat, endBeat, beatsPerMeasure, true, (beat, measureNum) => {
      const x = worldXToStrip(beat);
      if (x < 0 || x > stripW) return;
      cacheCtx.strokeStyle = measureNum ? c.gridLineMeasure : c.gridLineMajor;
      cacheCtx.beginPath();
      cacheCtx.moveTo(x, HEADER_HEIGHT);
      cacheCtx.lineTo(x, pianoAreaBottom);
      cacheCtx.stroke();
      if (measureNum) {
        cacheCtx.fillStyle = c.timeText;
        cacheCtx.font = '11px sans-serif';
        cacheCtx.textAlign = 'center';
        cacheCtx.fillText(String(measureNum), x, HEADER_HEIGHT - 6);
      }
    });

    // Horizontal grid lines (pitches) — span the full strip.
    const startPitch = yToPitch(h);
    const endPitch = yToPitch(HEADER_HEIGHT);
    for (let p = Math.max(0, startPitch); p <= Math.min(127, endPitch); p++) {
      const y = pitchToY(p);
      const isBlack = BLACK_KEYS.has(p % 12);
      cacheCtx.strokeStyle = isBlack ? c.gridLineMajor : c.gridLineMinor;
      cacheCtx.beginPath();
      cacheCtx.moveTo(0, y);
      cacheCtx.lineTo(stripW, y);
      cacheCtx.stroke();
    }

    _staticCacheKey = staticCacheKey;
    _staticCacheDirty = false;
  }

  // Draw cached static layer：从锚定带里取当前视口那一屏（带偏移的 blit）。
  ctx.setTransform(dprVal, 0, 0, dprVal, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const srcX = (getScrollX() - anchorX) * dprVal;
  ctx.drawImage(_staticCacheCanvas, srcX, 0, pixelW, pixelH, 0, 0, w, h);

  const currentParamMode = getCurrentParamMode();

  const notes = getNotes();
  const selectedNoteIds = getSelectedNoteIds();
  const currentFragment = getCurrentFragment();
  // 拖拽中跳过无效 note 检测（O(n²)），保持帧率不因碰撞检测而掉帧
  const isDragging = getDragMode() !== null;
  // 使用缓存版本（基于 notesVersion 失效），避免每帧 O(n²) 重算
  const inactiveNoteIds = isDragging ? EMPTY_NOTE_ID_SET : getCachedInactiveNoteIds(notes);
  // 按语言模型检测音高范围外 note（基础模型 [28,88] / 日语模型 [48,84]）
  const { outOfRangeIds: oobNoteIds, range: pitchRange } = getCachedOutOfPitchRangeNotes(notes);
  // 鼠标按住的 note（mousedown 期间），用于绘制按压反馈
  const activeNoteId = getActiveNoteId();

  // 预计算本帧常量，避免每 note 重复 getZoomX/getScrollX 函数调用
  const zoomX = getZoomX();
  const scrollX = getScrollX();
  const _scrollY = getScrollY();
  const beatToPixel = BEAT_WIDTH * zoomX;

  // Viewport culling: only iterate notes whose [start, start+duration)
  // intersects the visible beat range. O(log n + visible) instead of O(n).
  // x = start * beatToPixel - scrollX, so visible x ∈ [0, w] maps to
  // beat ∈ [scrollX / beatToPixel, (w + scrollX) / beatToPixel].
  // 阈值从 64 降到 16：即使是中等规模项目（30~60 notes）也启用裁剪，
  // 避免每帧迭代全部 notes。
  let visibleNotes = notes;
  if (notes.length > 16 && beatToPixel > 0) {
    const viewStartBeat = scrollX / beatToPixel;
    const viewEndBeat = (w + scrollX) / beatToPixel;
    const idx = _getNotesIdx();
    visibleNotes = notesInRange(idx, viewStartBeat, viewEndBeat);
  }

  // ---------------------------------------------------------------------
  // 音符主体绘制：按样式分组批处理。
  // 绝大多数音符样式完全一致（未选中 / 无警告 / 非音高模式），原先每个音符
  // 都要设置 4 次 canvas 状态（fillStyle / globalAlpha / strokeStyle /
  // lineWidth），长分段下这是 O(N) 的状态切换 + O(N) 次 fill/stroke 调用。
  // 这里把同组音符合并进一条 path，每组只做 1 次 fill + 1 次 stroke。
  // 鼠标按住的 note 需要 scale + 阴影，最多一个，单独走原路径。
  // ---------------------------------------------------------------------
  for (let gi = 0; gi < _NOTE_STYLE_GROUPS; gi++) _noteGroups[gi].length = 0;
  let activeNote = null;

  for (const note of visibleNotes) {
    const x = note.start * beatToPixel - scrollX;
    const y = pitchToY(note.pitch);
    const nw = note.duration * beatToPixel;
    const nh = NOTE_HEIGHT;
    if (x + nw < 0 || x > w) continue;

    const isSelected = selectedNoteIds.has(note.id);
    const isActive = note.id === activeNoteId; // 鼠标按住此 note
    const isInactive = inactiveNoteIds.has(note.id);
    // 音高范围外 note 用灰色（参考重叠 note 的视觉提示）。
    // 注意：oob note 仍参与合成（JP 会自动移调，base 可能影响质量），只是视觉上标注警告。
    const isOob = oobNoteIds.has(note.id);
    const isWarned = isInactive || isOob;

    if (isActive) {
      activeNote = { note, x, y, nw, nh, isSelected, isWarned };
      continue;
    }
    const key = (isWarned ? 1 : 0) | (isSelected ? 2 : 0) | (currentParamMode === 'Pitch' ? 4 : 0);
    _noteGroups[key].push(note, x, y, nw);
  }

  for (let key = 0; key < _NOTE_STYLE_GROUPS; key++) {
    const g = _noteGroups[key];
    if (g.length === 0) continue;
    const warned = (key & 1) !== 0;
    const selected = (key & 2) !== 0;
    const pitchMode = (key & 4) !== 0;

    ctx.fillStyle = warned ? c.fgDisabled : c.accent;
    ctx.globalAlpha = selected ? 1.0 : (pitchMode ? 0.4 : 0.8);
    ctx.beginPath();
    for (let i = 0; i < g.length; i += 4) ctx.rect(g[i + 1], g[i + 2], g[i + 3], NOTE_HEIGHT);
    ctx.fill();
    ctx.globalAlpha = 1.0;
    ctx.strokeStyle = selected ? c.noteSelectedBg : c.noteBorder;
    ctx.lineWidth = selected ? 2 : 1;
    ctx.stroke();

    // 右侧拖拽把手：整组同色，同样合并为一条 path
    ctx.fillStyle = c.selectionBg;
    ctx.beginPath();
    for (let i = 0; i < g.length; i += 4) {
      ctx.rect(g[i + 1] + g[i + 3] - 3, g[i + 2] + 2, 2, NOTE_HEIGHT - 4);
    }
    ctx.fill();

    // 歌词文本
    ctx.fillStyle = c.noteText;
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < g.length; i += 4) {
      if (g[i + 3] <= 16) continue;
      const note = g[i];
      ctx.fillText((note.isContinuation || note.isSlur || note.noteType === 3) ? '-' : (note.lyric || ''), g[i + 1] + 3, g[i + 2] + NOTE_HEIGHT / 2);
    }

    // 警告 note 右上角标注感叹号（重叠未激活 / 音高超范围）
    if (warned) {
      ctx.fillStyle = c.warning;
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      for (let i = 0; i < g.length; i += 4) ctx.fillText('!', g[i + 1] + g[i + 3] - 4, g[i + 2] + 1);
    }

    // 颤音 / 渐入渐出视觉指示
    for (let i = 0; i < g.length; i += 4) {
      _drawNoteEffectIndicators(ctx, c, g[i], g[i + 1], g[i + 2], g[i + 3], NOTE_HEIGHT);
    }
  }

  // 鼠标按住的 note 最后绘制（带放大 + 发光），保证它在最上层可见
  if (activeNote) {
    const { note, x, y, nw, nh, isSelected, isWarned } = activeNote;
    ctx.save();
    ctx.shadowColor = c.accent;
    ctx.shadowBlur = 12;
    const cx = x + nw / 2;
    const cy = y + nh / 2;
    ctx.translate(cx, cy);
    ctx.scale(1.04, 1.04);
    ctx.translate(-cx, -cy);

    ctx.fillStyle = isWarned ? c.fgDisabled : c.accent;
    ctx.globalAlpha = isSelected ? 1.0 : (currentParamMode === 'Pitch' ? 0.4 : 0.95);
    ctx.fillRect(x, y, nw, nh);
    ctx.globalAlpha = 1.0;
    ctx.strokeStyle = isSelected ? c.noteSelectedBg : c.accent;
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, nw, nh);

    if (nw > 16) {
      ctx.fillStyle = c.noteText;
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText((note.isContinuation || note.isSlur || note.noteType === 3) ? '-' : (note.lyric || ''), x + 3, y + nh / 2);
    }
    ctx.fillStyle = c.selectionBg;
    ctx.fillRect(x + nw - 3, y + 2, 2, nh - 4);
    if (isWarned) {
      ctx.fillStyle = c.warning;
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      ctx.fillText('!', x + nw - 4, y + 1);
    }
    // 颤音 / 渐入渐出视觉指示（在 note 本体之上叠加，便于一眼看出哪些 note 启用了效果）
    _drawNoteEffectIndicators(ctx, c, note, x, y, nw, nh);
    ctx.restore();
  }

  // 分组绘制会把 textAlign/textBaseline 留在最后一组的取值上，
  // 这里显式复位，避免影响后续（pitch 曲线 / 参数面板）的文本绘制。
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  // 插件声明的曲线（kind: 'curve'）：画在 note 内部，只读旁证
  _drawNoteExtCurves(ctx, c, visibleNotes, beatToPixel, scrollX, w);

  // 鼠标悬停在警告 note 上时显示提示（重叠未激活 / 音高超范围）
  const hoveredId = getHoveredNoteId();
  if (hoveredId !== null && (inactiveNoteIds.has(hoveredId) || oobNoteIds.has(hoveredId))) {
    const hoveredNote = getNoteById(hoveredId);
    if (hoveredNote) {
      const hx = timeToX(hoveredNote.start);
      const hy = pitchToY(hoveredNote.pitch);
      const _hw = hoveredNote.duration * BEAT_WIDTH * getZoomX();
      let tipText;
      if (inactiveNoteIds.has(hoveredId)) {
        tipText = '此 MIDI 与另一同时刻 MIDI 重叠，未被激活';
      } else {
        // 音高超范围：给出具体音名、模型语言和训练范围
        const pitchName = _pitchToName(hoveredNote.pitch);
        const rangeLow = _pitchToName(pitchRange.min);
        const rangeHigh = _pitchToName(pitchRange.max);
        // JP 模型会无条件自动移调（_clampJpPitchRange）；base 模型仅在 autoShift
        // 路径下通过 _clampAutoShift 调整，手动 pitchShift 不保证，措辞需区分。
        if (pitchRange === PITCH_RANGES.ja) {
          tipText = `此 MIDI (${pitchName}) 超出${pitchRange.label}训练音高范围 [${rangeLow}, ${rangeHigh}]，合成时将自动移调`;
        } else {
          tipText = `此 MIDI (${pitchName}) 超出${pitchRange.label}有效音高范围 [${rangeLow}, ${rangeHigh}]，可能影响合成质量`;
        }
      }
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const tipW = ctx.measureText(tipText).width + 10;
      const tipH = 20;
      let tipX = hx;
      let tipY = hy + NOTE_HEIGHT + 4;
      // 边界保护：超出画布右侧/底部时回移。w / h 是本函数的视口尺寸（CSS 像素）；
      // canvas.width/height 是设备像素，dpr>1 时边界保护会失效。
      if (tipX + tipW > w) tipX = w - tipW;
      if (tipY + tipH > h) tipY = hy - tipH - 4;
      ctx.fillStyle = c.bgOverlay;
      ctx.fillRect(tipX, tipY, tipW, tipH);
      ctx.strokeStyle = c.borderDefault;
      ctx.lineWidth = 1;
      ctx.strokeRect(tipX, tipY, tipW, tipH);
      ctx.fillStyle = c.warning;
      ctx.fillText(tipText, tipX + 5, tipY + 4);
    }
  }

  // 音符起止点 → 参数 lane 的对齐虚线（画在音符之上、曲线之下）
  if (showParamArea) {
    _drawPianoAlignmentGuides(c, visibleNotes, w, pianoAreaBottom);
  }

  // Draw kanji group brackets and labels above kana notes
  _drawKanjiGroups(ctx, c);

  if (currentParamMode === 'Pitch' && !isScorePitchMode()) {
    renderPitchCurve(c);
  }

  // 绘制分片边界线
  if (currentFragment && currentFragment.duration) {
    const boundaryX = timeToX(currentFragment.duration);
    if (boundaryX >= 0 && boundaryX <= w) {
      ctx.save();
      ctx.strokeStyle = c.playhead;
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(boundaryX, HEADER_HEIGHT);
      ctx.lineTo(boundaryX, pianoAreaBottom);
      ctx.stroke();
      ctx.restore();

      // 在边界线上方标注
      ctx.save();
      ctx.fillStyle = c.playhead;
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('END', boundaryX, HEADER_HEIGHT - 2);
      ctx.restore();
    }
  }

  if (getIsBoxSelecting()) {
    const boxSelectStart = getBoxSelectStart();
    const boxSelectEnd = getBoxSelectEnd();
    const x1 = Math.min(boxSelectStart.x, boxSelectEnd.x);
    const y1 = Math.min(boxSelectStart.y, boxSelectEnd.y);
    const x2 = Math.max(boxSelectStart.x, boxSelectEnd.x);
    const y2 = Math.max(boxSelectStart.y, boxSelectEnd.y);
    ctx.fillStyle = c.accentSoft;
    ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
    ctx.strokeStyle = c.accentLine;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    ctx.setLineDash([]);
  }

  if (showParamArea) {
    const areaTop = _getParamCurveAreaTop();
    const areaBottom = _getParamCurveAreaBottom();
    ctx.fillStyle = c.bgInput;
    ctx.fillRect(0, areaTop, w, PARAM_CURVE_HEIGHT);

    ctx.strokeStyle = c.borderStrong;
    ctx.beginPath();
    ctx.moveTo(0, areaTop);
    ctx.lineTo(w, areaTop);
    ctx.stroke();

    const panelMode = getParamPanelMode();
    if (panelMode === 'Phoneme') {
      renderPhonemeEditor(ctx, w, h, areaTop, areaBottom, c);
    } else if (panelMode === 'Timbre') {
      renderTimbreLane(c, w, areaTop, areaBottom);
    } else {
      const { min, max } = _getParamCurveYRange();
      ctx.fillStyle = c.fgDisabled;
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(max.toFixed(0), 4, areaTop + 12);
      ctx.fillText(min.toFixed(0), 4, areaBottom - 4);
      ctx.textAlign = 'right';
      ctx.fillText(panelMode, w - 4, areaTop + 12);

      const envelopes = getEnvelopes();
      const envKey = panelMode === 'VOL' ? 'volume' : 'pan';
      const envelope = envelopes[envKey];
      if (envelope && envelope.keyframes && envelope.keyframes.length > 0) {
        const startBeat = xToTime(0);
        const endBeat = xToTime(w);
        // 采样右缘钳制到视口：视口右侧外的曲线不可见，而 _interpolateEnvelope
        // 对视口外时间只会返回首/末关键帧值，钳制不改变可见段形状。旧实现按
        // "最远关键帧 + 2" 定采样范围——一个远处关键帧就能把 steps 推到数万，
        // 每帧对白画几十万个视口外的 lineTo。
        const maxTime = endBeat;
        // 关键帧圆点仍按全量画（数量少，逐个 arc+fill 很便宜）；曲线在视口外
        // 被截断不影响圆点的可见性。
        const steps = Math.max(300, Math.floor((maxTime - startBeat) / 0.02));

        const lineColors = { VOL: c.paramVol, PAN: c.paramPan };
        ctx.strokeStyle = lineColors[panelMode] || c.paramVol;
        ctx.lineWidth = 2;
        ctx.beginPath();

        for (let i = 0; i <= steps; i++) {
          const t = startBeat + (i / steps) * (maxTime - startBeat);
          const value = _interpolateEnvelope(envelope, t);
          const px = timeToX(t);
          const py = _valueToParamY(value);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();

        for (const kf of envelope.keyframes) {
          const px = timeToX(kf.time);
          const py = _valueToParamY(kf.value);
          ctx.fillStyle = lineColors[panelMode] || c.paramVol;
          ctx.beginPath();
          ctx.arc(px, py, 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // 音符起止点的对齐虚线画在 lane 内容之上：音素条 / 包络曲线都是不透明填充，
    // 画在底下会被盖住，而这条线的作用恰恰是"看清音符边界落在 lane 的哪里"。
    // 用较低不透明度 + 细虚线，避免压住曲线本身的读数。
    _drawParamAlignmentGuides(c, visibleNotes, w, areaTop, areaBottom);
  }

  renderPianoKeys(c);
  drawPlayhead(ctx, w, h, c);
  _drawAnchorDragHud(c, w, h);
  updateInlineInputPosition();
}

/**
 * 音符→参数 lane 的对齐虚线（钢琴卷帘区域）。
 *
 * 每个音符的起点 / 终点向下拉一条虚线到参数面板顶部，让"上面的 MIDI"与
 * "下面的自动化曲线 / 音素条"在同一 x 上对齐。线从音符本体下沿开始，不穿过
 * 音符矩形（否则会压住歌词与选中态）。
 */
export function _drawPianoAlignmentGuides(c, notes, w, areaTop) {
  if (!arrayHasItems(notes) || !(areaTop > HEADER_HEIGHT)) return;
  const beatToPixel = BEAT_WIDTH * getZoomX();
  const scrollX = getScrollX();
  ctx.save();
  ctx.globalAlpha = 0.32;
  ctx.strokeStyle = c.fgDisabled;
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  for (const note of notes) {
    const y0 = pitchToY(note.pitch) + NOTE_HEIGHT + 2;
    if (y0 >= areaTop - 2) continue;
    const xs = [
      note.start * beatToPixel - scrollX,
      (note.start + note.duration) * beatToPixel - scrollX,
    ];
    for (const raw of xs) {
      if (raw < -1 || raw > w + 1) continue;
      const x = Math.round(raw) + 0.5;
      ctx.moveTo(x, y0);
      ctx.lineTo(x, areaTop);
    }
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * 音符→参数 lane 的对齐虚线（lane 内部）。同一 x 只画一次（连音/同位置音符不去重
 * 会叠出更深的虚线，看起来像高亮）。
 */
export function _drawParamAlignmentGuides(c, notes, w, areaTop, areaBottom) {
  if (!arrayHasItems(notes)) return;
  const beatToPixel = BEAT_WIDTH * getZoomX();
  const scrollX = getScrollX();
  const seen = new Set();
  const xs = [];
  for (const note of notes) {
    const edges = [
      note.start * beatToPixel - scrollX,
      (note.start + note.duration) * beatToPixel - scrollX,
    ];
    for (const raw of edges) {
      if (raw < -1 || raw > w + 1) continue;
      const key = Math.round(raw);
      if (seen.has(key)) continue;
      seen.add(key);
      xs.push(key + 0.5);
    }
  }
  if (xs.length === 0) return;
  ctx.save();
  // 画在 lane 内容之上，所以不透明度比钢琴区那半段更低，避免压住曲线读数
  ctx.globalAlpha = 0.4;
  ctx.strokeStyle = c.fgDisabled;
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  for (const x of xs) {
    ctx.moveTo(x, areaTop + 1);
    ctx.lineTo(x, areaBottom - 1);
  }
  ctx.stroke();
  // 顶部小刻度：lane 内容较密（音素条）时也能一眼看出音符边界
  ctx.setLineDash([]);
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  for (const x of xs) {
    ctx.moveTo(x, areaTop + 1);
    ctx.lineTo(x, areaTop + 4);
  }
  ctx.stroke();
  ctx.restore();
}

function arrayHasItems(notes) {
  return !!(notes && notes.length > 0);
}

function drawPlayhead(ctxToUse, w, h, c) {
  // 播放中：显示当前播放位置
  // 未播放：显示用户拖拽设置的起始位置（如果有）
  const isPlaying = getFragmentIsPlaying();
  const currentTime = getFragmentCurrentTime();
  const playStartPosition = getFragmentPlayStartPosition();

  if (!isPlaying && currentTime <= 0 && playStartPosition <= 0) return;

  const currentProject = getCurrentProject();
  const bpm = currentProject ? currentProject.bpm : 120;
  // 未播放时显示 playStartPosition，播放中显示 currentTime
  const timeToShow = isPlaying ? currentTime : playStartPosition;
  const beat = (timeToShow / 60) * bpm;
  const x = timeToX(beat);

  if (x < 0 || x > w) return;

  // 未播放时用半透明虚线区分
  ctxToUse.save();
  if (!isPlaying) {
    ctxToUse.globalAlpha = 0.6;
    ctxToUse.setLineDash([4, 3]);
  }

  ctxToUse.strokeStyle = c.playhead;
  ctxToUse.lineWidth = 2;
  ctxToUse.beginPath();
  ctxToUse.moveTo(x, HEADER_HEIGHT);
  ctxToUse.lineTo(x, h);
  ctxToUse.stroke();

  ctxToUse.fillStyle = c.playhead;
  ctxToUse.beginPath();
  ctxToUse.moveTo(x, HEADER_HEIGHT);
  ctxToUse.lineTo(x - 6, HEADER_HEIGHT - 6);
  ctxToUse.lineTo(x + 6, HEADER_HEIGHT - 6);
  ctxToUse.closePath();
  ctxToUse.fill();
  ctxToUse.restore();
}

/**
 * inline 编辑框相对容器的偏移：只在布局变化（resizeCanvases /
 * invalidateLayoutCache）后需要重新读 rect。
 */
function _getInlineGeometry() {
  if (!_inlineGeomCache) {
    const container = canvas.parentElement;
    const containerRect = container.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    _inlineGeomCache = {
      offsetX: canvasRect.left - containerRect.left,
      offsetY: canvasRect.top - containerRect.top,
    };
  }
  return _inlineGeomCache;
}

function updateInlineInputPosition() {
  const activeInlineInput = getActiveInlineInput();
  const activeInlineEditNote = getActiveInlineEditNote();
  if (!activeInlineInput || !activeInlineEditNote) return;

  const note = activeInlineEditNote;
  const { offsetX, offsetY } = _getInlineGeometry();

  const nx = timeToX(note.start);
  const ny = pitchToY(note.pitch);
  const nw = note.duration * BEAT_WIDTH * getZoomX();
  const nh = NOTE_HEIGHT;

  const visible = nx + nw >= 0 && nx <= _getParentWidth() &&
                  ny + nh >= HEADER_HEIGHT && ny <= _getParentHeight();

  if (visible) {
    // 内联编辑期间本函数每帧执行（播放/拖拽中尤其频繁）：值未变时跳过
    // style 写入，避免每帧触发样式重算。display 单独追踪——从隐藏恢复时
    // 即便几何未变也要重写一次。
    const left = (offsetX + nx + 2) + 'px';
    const top = (offsetY + ny) + 'px';
    const width = Math.max(40, nw - 4) + 'px';
    const height = nh + 'px';
    const s = activeInlineInput.style;
    if (s.display === 'none') s.display = '';
    if (s.left !== left) s.left = left;
    if (s.top !== top) s.top = top;
    if (s.width !== width) s.width = width;
    if (s.height !== height) s.height = height;
  } else {
    if (activeInlineInput.style.display !== 'none') activeInlineInput.style.display = 'none';
  }
}

// Re-render when theme changes
if (typeof window !== 'undefined') {
  window.addEventListener('theme:changed', () => {
    invalidateCanvasThemeCache();
    _staticCacheDirty = true;
    _pianoKeysCacheDirty = true;
    render();
  });
}
