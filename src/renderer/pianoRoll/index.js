/**
 * 主窗口钢琴卷帘 —— 初始化、交互与编辑事务。
 *
 * 定位（与产品约定一致）：
 *   · 常驻展示"当前选中的分片"，替代原来分片块内的 loupe 预览；
 *   · 只承担基础编辑：选择/框选、空白左键新建、拖动/改长度、删除、
 *     双击改歌词、量化、吸附。音高曲线 / 包络 / 后处理 / 参数检查器
 *     仍然只在独立分片编辑器里（双击分片块打开）。
 *
 * 与独立编辑器的关系：
 *   · 工程数据只有一份真源（trackManager 里的 fragment.notes）；
 *   · 每次手势提交 → 同一个 HistoryManager 压栈 → markDirty + 自动保存；
 *   · 已打开的独立编辑器通过 pushFragmentPatch 增量同步，编辑器回写经
 *     onFragmentSaved → refreshAll 反哺到本卷帘（不回推，避免回声）。
 *
 * 交互契约刻意和独立编辑器保持一致（记忆里的"两个卷帘手感一致"）：
 *   空白左键新建并直接进入改长度；音符右边缘 6px 为改长度热区；
 *   拖动移动、Ctrl 切换选中、Shift 追加选中、中键框选、双击改歌词、
 *   Tab 跳到下一音符继续填词。
 */

import { state, trackManager, history } from '../state.js';
import { markDirty, autoSaveProject } from '../projectManager.js';
import { refreshAll } from '../timelineRenderer.js';
import { t, getLocale } from '../../i18n/index.js';
import { announce } from '../../utils/a11yAnnounce.js';
import { createPlayheadFollower } from '../../shared/playheadFollow.js';
import { installAutoRelayout } from '../../shared/autoRelayout.js';
import { tokenizeLyric } from '../../utils/cjkUtils.js';
import { getCanvasColors } from '../../themes/canvasTheme.js';
import { beatsPerMeasureOf } from '../../shared/timeSignature.js';
import {
  findNoteAtBeat,
  hasOverlapAtPitch,
  clampPosition,
  computeMultiDragResult,
} from '../../fragmentEditor/notesIndex.js';
import {
  PR_LAYOUT,
  PR_LIMITS,
  PR_PREF_KEYS,
  PR_DEFAULT_ROW_HEIGHT,
  pr,
  getNotesIndexFor,
  touchNotesIndex,
  touchNotesContent,
  resetNotesIndex,
  readPref,
  writePref,
} from './state.js';
import {
  DEFAULT_NOTE_DURATION,
  MIN_NOTE_DURATION,
  snapBeat,
  durationFloor,
  quantizeNotes,
  beatToX,
  xToBeat,
  yToPitch,
  clampNumber,
  secondsToBeat,
  computeFitBeatWidth,
  computePitchCenterScroll,
  clampScroll,
  notesSnapshot,
  notesFingerprint,
  lyricDisplayValue,
  applyLyricValue,
} from './ops.js';
import {
  getActiveFragment,
  getContentMetrics,
  getMaxScrollX,
  measurePianoRollViewport,
  clampPianoRollScroll,
  renderPianoRollCanvas,
  renderPianoRollOverlay,
  renderPianoRollChrome,
} from './render.js';

/** 改长度热区半宽（CSS 像素）：与编辑器一致。 */
const RESIZE_HOT_ZONE_PX = 6;
/** 主窗口 seek 请求走自定义事件，由 eventHandlers 统一处理（汇入同一个播放头）。 */
export const PIANO_ROLL_SEEK_EVENT = 'sxs:piano-roll-seek';

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

export function initPianoRoll() {
  if (pr.initialized) return;
  const timeline = document.getElementById('fragment-timeline');
  const splitter = document.getElementById('timeline-splitter');
  const panel = document.getElementById('piano-roll-panel');
  const container = document.getElementById('piano-roll-container');
  const canvas = document.getElementById('piano-roll');
  const overlay = document.getElementById('piano-roll-overlay');
  if (!timeline || !splitter || !panel || !container || !canvas || !overlay) return; // 非主窗口页面

  pr.dom = {
    timeline,
    splitter,
    panel,
    container,
    canvas,
    overlay,
    empty: document.getElementById('pr-empty'),
    fragName: document.getElementById('pr-frag-name'),
    fragMeta: document.getElementById('pr-frag-meta'),
    fragDot: document.getElementById('pr-frag-dot'),
    snapSelect: document.getElementById('pr-snap'),
    zoomInput: document.getElementById('pr-zoom'),
    quantizeBtn: document.getElementById('pr-quantize'),
    fitBtn: document.getElementById('pr-fit'),
    a11yStatus: document.getElementById('pr-a11y-status'),
  };

  // ---- 恢复用户偏好 ----
  pr.beatWidth = clampNumber(
    readPref(PR_PREF_KEYS.zoom, pr.beatWidth),
    PR_LIMITS.minBeatWidth,
    PR_LIMITS.maxBeatWidth,
  );
  // 音高行高：CSS px 是与 DPI 无关的逻辑单位，因此默认值按逻辑像素给
  // （18px 的高度里音符条约 16px、歌词 13px，1080p 与 4K 上都可辨认）。
  // 高分屏的物理像素更密，逻辑像素略收一档，避免一屏只看得到七八个音。
  const baseRowHeight = (window.devicePixelRatio || 1) >= 1.75
    ? PR_DEFAULT_ROW_HEIGHT - 1
    : PR_DEFAULT_ROW_HEIGHT;
  const storedRowHeight = readPref(PR_PREF_KEYS.rowHeight, baseRowHeight);
  // 旧版本存的是 12（低于新下限），直接回落默认值，而不是钳到 14 ——
  // 否则老用户会觉得"改了一版还是那么小"。
  pr.rowHeight = clampNumber(
    storedRowHeight >= PR_LIMITS.minRowHeight ? storedRowHeight : baseRowHeight,
    PR_LIMITS.minRowHeight,
    PR_LIMITS.maxRowHeight,
  );
  pr.snap = clampNumber(readPref(PR_PREF_KEYS.snap, pr.snap), 0, 4);
  if (pr.dom.zoomInput) pr.dom.zoomInput.value = String(Math.round(pr.beatWidth));
  if (pr.dom.snapSelect) pr.dom.snapSelect.value = String(pr.snap);

  const savedTimelineHeight = readPref(PR_PREF_KEYS.timelineHeight, 0);
  if (savedTimelineHeight > 0) _setTimelineHeight(savedTimelineHeight, { persist: false });

  // ---- 事件接线 ----
  _bindSplitter();
  _bindToolbar();
  _bindCanvas();

  pr.follow = createPlayheadFollower({
    getScrollX: () => pr.scrollX,
    setScrollX: (value) => { pr.scrollX = value; },
    getMaxScrollX: () => getMaxScrollX(getActiveFragment()),
  });

  pr.initialized = true;

  const disposeRelayout = installAutoRelayout([container], () => {
    _clampTimelineHeightToWorkspace();
    renderPianoRoll();
  });
  if (state._ipcCleanups) state._ipcCleanups.push(disposeRelayout);

  renderPianoRoll();
}

// ---------------------------------------------------------------------------
// 布局：时间轴高度与分隔条
// ---------------------------------------------------------------------------

/** 纵向容器 #workspace：装着上排（歌手栏 + 时间轴）、分隔条与卷帘。 */
function _layoutRoot() {
  return pr.dom?.splitter?.parentElement || null;
}

/**
 * 上排 #workspace-row：歌手栏与分片时间轴同处这一行。
 *
 * 分隔条调的是**这一行**的高度，不是时间轴自身的高度 —— 歌手列表与
 * canvas 的滚动视口因此永远相等，同一个 scrollTop 才必然指向同一行。
 * 若只改时间轴高度，右侧视口会比左侧矮，两边最大滚动量相差
 * （左视口 - 右视口），滚到底时左侧先被 DOM 夹住、右侧还在走。
 */
function _timelineRow() {
  return pr.dom?.timeline?.parentElement || null;
}

function _splitterHeight() {
  const h = pr.dom?.splitter ? pr.dom.splitter.getBoundingClientRect().height : 0;
  return h > 0 ? h : 6;
}

function _workspaceMaxTimelineHeight() {
  const root = _layoutRoot();
  const total = root ? root.getBoundingClientRect().height : 0;
  if (!(total > 0)) return Infinity;
  return Math.max(PR_LAYOUT.minTimelineHeight, total - _splitterHeight() - PR_LAYOUT.minRollHeight);
}

function _setTimelineHeight(px, options = {}) {
  const { timeline } = pr.dom || {};
  const row = _timelineRow();
  if (!timeline || !row) return;
  const next = clampNumber(px, PR_LAYOUT.minTimelineHeight, _workspaceMaxTimelineHeight());
  // 高度落在"上排"而不是时间轴自身：歌手栏随行高一起变，两列视口始终相等。
  // 清掉可能残留的内联高度（旧版本写的是时间轴，升级后旧值不该继续生效）。
  if (timeline.style.height) timeline.style.height = '';
  row.style.height = `${Math.round(next)}px`;
  if (options.persist !== false) writePref(PR_PREF_KEYS.timelineHeight, Math.round(next));
  // 时间轴自身的 canvas 由 autoRelayout 观察 fragment-canvas-container 自动重排；
  // 卷帘这里直接重绘一次，避免拖动分隔条时下半区先"冻住"一帧。
  renderPianoRoll();
}

/** 窗口变矮时，把先前持久化的 px 高度收回到可用范围内。 */
function _clampTimelineHeightToWorkspace() {
  const row = _timelineRow();
  if (!row) return;
  const max = _workspaceMaxTimelineHeight();
  const current = row.getBoundingClientRect().height;
  if (current > max + 0.5) row.style.height = `${Math.round(max)}px`;
}

function _bindSplitter() {
  const { splitter } = pr.dom;
  let drag = null;

  splitter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const workspace = _layoutRoot();
    drag = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startHeight: _timelineRow().getBoundingClientRect().height,
      workspaceHeight: workspace ? workspace.getBoundingClientRect().height : 0,
    };
    splitter.classList.add('is-dragging');
    try { splitter.setPointerCapture(e.pointerId); } catch (_err) { /* 非指针环境 */ }
  });

  splitter.addEventListener('pointermove', (e) => {
    if (!drag) return;
    // 工作区上限按当前实际高度实时重算（不依赖 pointerdown 快照）：
    // 拖到一半窗口被拉矮（或 DevTools 打开）时，max 会立即收紧，
    // 分隔条不会被压出工作区。
    const liveWorkspace = _layoutRoot();
    const liveTotal = liveWorkspace ? liveWorkspace.getBoundingClientRect().height : 0;
    const max = liveTotal > 0
      ? Math.max(PR_LAYOUT.minTimelineHeight, liveTotal - _splitterHeight() - PR_LAYOUT.minRollHeight)
      : drag.workspaceHeight;
    const next = clampNumber(drag.startHeight + (e.clientY - drag.startY), PR_LAYOUT.minTimelineHeight, max);
    _setTimelineHeight(next, { persist: false });
  });

  const endDrag = () => {
    if (!drag) return;
    drag = null;
    splitter.classList.remove('is-dragging');
    writePref(PR_PREF_KEYS.timelineHeight, Math.round(_timelineRow().getBoundingClientRect().height));
    renderPianoRoll();
  };
  splitter.addEventListener('pointerup', endDrag);
  splitter.addEventListener('pointercancel', endDrag);

  splitter.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 16 : -16;
    _setTimelineHeight(_timelineRow().getBoundingClientRect().height + step);
  });
}

// ---------------------------------------------------------------------------
// 头部工具条
// ---------------------------------------------------------------------------

function _bindToolbar() {
  const { snapSelect, zoomInput, quantizeBtn, fitBtn } = pr.dom;

  if (snapSelect) {
    snapSelect.addEventListener('change', () => {
      const value = Number(snapSelect.value);
      pr.snap = Number.isFinite(value) && value >= 0 ? value : 0;
      writePref(PR_PREF_KEYS.snap, pr.snap);
    });
  }

  if (zoomInput) {
    zoomInput.addEventListener('input', () => {
      pr.beatWidth = clampNumber(Number(zoomInput.value) || pr.beatWidth, PR_LIMITS.minBeatWidth, PR_LIMITS.maxBeatWidth);
      writePref(PR_PREF_KEYS.zoom, Math.round(pr.beatWidth));
      _markViewportGesture();
      renderPianoRoll();
    });
  }

  if (quantizeBtn) quantizeBtn.addEventListener('click', () => _quantizeSelection());

  if (fitBtn) {
    fitBtn.addEventListener('click', () => {
      const fragment = getActiveFragment();
      if (fragment) _fitToFragment(fragment);
    });
  }
}

/** 用户主动动视口：抑制分页跟随 3 秒并终止在途动画（与主时间轴同一口径）。 */
function _markViewportGesture() {
  pr.suppressFollowUntil = performance.now() + 3000;
  if (pr.follow) pr.follow.markViewportGesture();
}

// ---------------------------------------------------------------------------
// 画布交互
// ---------------------------------------------------------------------------

function _localPos(e) {
  const rect = pr.dom.canvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

/** 屏幕坐标 → 分片内相对拍 / 音高。 */
function _canvasToBeatPitch(x, y) {
  const { contentX, contentY } = getContentMetrics();
  const fragment = getActiveFragment();
  const worldX = x - contentX + pr.scrollX;
  const worldY = y - contentY + pr.scrollY;
  const absBeat = xToBeat(worldX, pr.beatWidth);
  return {
    absBeat,
    relBeat: absBeat - (fragment ? fragment.startTime : 0),
    pitch: yToPitch(worldY, pr.rowHeight),
    worldX,
    worldY,
  };
}

function _hitNote(x, y) {
  const fragment = getActiveFragment();
  if (!fragment) return null;
  const { contentX, contentY, contentW, contentH } = getContentMetrics();
  if (x < contentX || x > contentX + contentW || y < contentY || y > contentY + contentH) return null;
  const { relBeat, pitch } = _canvasToBeatPitch(x, y);
  const resizeBeats = RESIZE_HOT_ZONE_PX / pr.beatWidth;
  return findNoteAtBeat(getNotesIndexFor(fragment), relBeat, pitch, resizeBeats);
}

function _bindCanvas() {
  const { canvas } = pr.dom;

  canvas.addEventListener('pointerdown', (e) => _onPointerDown(e));
  canvas.addEventListener('pointermove', (e) => _onPointerMove(e));
  canvas.addEventListener('pointerup', (e) => _onPointerUp(e));
  canvas.addEventListener('pointercancel', (e) => _onPointerUp(e));
  canvas.addEventListener('pointerleave', () => {
    if (pr.drag) return;
    if (pr.hoverId != null) {
      pr.hoverId = null;
      renderPianoRollOverlay(getActiveFragment());
    }
  });
  canvas.addEventListener('dblclick', (e) => _onDoubleClick(e));
  canvas.addEventListener('wheel', (e) => _onWheel(e), { passive: false });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('keydown', (e) => _onKeyDown(e));
}

function _onPointerDown(e) {
  // 任何一次点击都先落定正在输入的歌词（与编辑器的"点别处即提交"一致）。
  _finishInlineLyric(false);

  const fragment = getActiveFragment();
  if (!fragment) return;
  const { x, y } = _localPos(e);
  const { contentX, contentY, contentH } = getContentMetrics();

  if (pr.follow) pr.follow.setPointerDown(true);

  // 中键：框选（与编辑器一致，左键留给"新建"）
  if (e.button === 1) {
    e.preventDefault();
    try { pr.dom.canvas.setPointerCapture(e.pointerId); } catch (_err) { /* ignore */ }
    pr.marquee = { x0: x, y0: y, x1: x, y1: y };
    pr.drag = { type: 'marquee', pointerId: e.pointerId, additive: e.ctrlKey || e.metaKey || e.shiftKey };
    renderPianoRollOverlay(fragment);
    return;
  }

  if (e.button !== 0) return;

  // 标尺：seek 全局播放头
  if (y < contentY) {
    try { pr.dom.canvas.setPointerCapture(e.pointerId); } catch (_err) { /* ignore */ }
    pr.drag = { type: 'playhead', pointerId: e.pointerId };
    _seekFromCanvasX(x, false);
    return;
  }

  if (x < contentX || y > contentY + contentH) return;

  const hit = _hitNote(x, y);
  const additive = e.shiftKey;
  const toggle = e.ctrlKey || e.metaKey;

  if (hit) {
    const noteId = hit.note.id;
    if (toggle) {
      if (pr.selected.has(noteId)) pr.selected.delete(noteId);
      else pr.selected.add(noteId);
    } else if (additive) {
      pr.selected.add(noteId);
    } else if (!pr.selected.has(noteId)) {
      pr.selected.clear();
      pr.selected.add(noteId);
    }
    try { pr.dom.canvas.setPointerCapture(e.pointerId); } catch (_err) { /* ignore */ }
    const before = notesSnapshot(fragment.notes);
    pr.drag = {
      type: hit.onResizeEdge ? 'resize' : 'move',
      pointerId: e.pointerId,
      fragmentId: fragment.id,
      anchorId: noteId,
      startX: x,
      startY: y,
      before,
      beforeFp: notesFingerprint(before),
      origins: _selectionOrigins(fragment),
    };
    pr.dom.canvas.style.cursor = hit.onResizeEdge ? 'ew-resize' : 'move';
    renderPianoRoll();
    return;
  }

  // 空白处：清空选择（Ctrl/Shift 保留），并在分片范围内新建音符。
  if (!toggle && !additive) pr.selected.clear();

  const { relBeat, pitch } = _canvasToBeatPitch(x, y);
  const grid = pr.snap;
  const minDuration = durationFloor(grid);
  const start = clampNumber(snapBeat(relBeat, grid), 0, Math.max(0, fragment.duration - minDuration));
  const duration = Math.min(
    Math.max(grid > 0 ? grid : DEFAULT_NOTE_DURATION, DEFAULT_NOTE_DURATION),
    Math.max(MIN_NOTE_DURATION, fragment.duration - start),
  );
  const before = notesSnapshot(fragment.notes);
  const beforeFp = notesFingerprint(before);

  if (fragment.duration - start < MIN_NOTE_DURATION) {
    renderPianoRoll();
    return;
  }
  const overlap = hasOverlapAtPitch(
    getNotesIndexFor(fragment),
    null,
    pitch,
    start,
    start + duration,
  );
  if (!overlap) {
    const note = {
      id: _nextNoteId(fragment),
      pitch,
      start,
      duration,
      lyric: 'la',
    };
    fragment.notes.push(note);
    resetNotesIndex();
    pr.selected.clear();
    pr.selected.add(note.id);
    try { pr.dom.canvas.setPointerCapture(e.pointerId); } catch (_err) { /* ignore */ }
    // 新建后直接进入"改长度"，按住往右拖即可拉长（与编辑器一致）。
    pr.drag = {
      type: 'resize',
      pointerId: e.pointerId,
      fragmentId: fragment.id,
      anchorId: note.id,
      startX: x,
      startY: y,
      before,
      beforeFp,
      origins: _selectionOrigins(fragment),
    };
    pr.dom.canvas.style.cursor = 'ew-resize';
  } else {
    pr.drag = null;
  }
  renderPianoRoll();
}

/** 拖拽开始时记下选中音符的原始位置（分片内相对拍）。 */
function _selectionOrigins(fragment) {
  const origins = new Map();
  for (const note of fragment.notes || []) {
    if (!pr.selected.has(note.id)) continue;
    origins.set(note.id, { start: note.start, pitch: note.pitch, duration: note.duration });
  }
  return origins;
}

function _nextNoteId(fragment) {
  let max = 0;
  for (const note of fragment.notes || []) {
    if (Number.isFinite(note.id) && note.id > max) max = note.id;
  }
  return max + 1;
}

function _onPointerMove(e) {
  const fragment = getActiveFragment();
  if (!fragment) return;
  const { x, y } = _localPos(e);

  if (!pr.drag) {
    const hit = _hitNote(x, y);
    const nextHover = hit ? hit.note.id : null;
    pr.dom.canvas.style.cursor = hit ? (hit.onResizeEdge ? 'ew-resize' : 'move') : 'default';
    if (nextHover !== pr.hoverId) {
      pr.hoverId = nextHover;
      renderPianoRollOverlay(fragment);
    }
    return;
  }

  const drag = pr.drag;

  if (drag.type === 'playhead') {
    _seekFromCanvasX(x, false);
    return;
  }

  if (drag.type === 'marquee') {
    pr.marquee = { ...(pr.marquee || {}), x1: x, y1: y, x0: pr.marquee.x0, y0: pr.marquee.y0 };
    renderPianoRollOverlay(fragment);
    return;
  }

  if (drag.type === 'move') {
    _applyMoveDrag(fragment, drag, x, y);
    renderPianoRoll();
    return;
  }

  if (drag.type === 'resize') {
    _applyResizeDrag(fragment, drag, x, y);
    renderPianoRoll();
  }
}

function _applyMoveDrag(fragment, drag, x, y) {
  const origins = drag.origins;
  if (!origins || origins.size === 0) return;
  const anchor = origins.get(drag.anchorId);
  if (!anchor) return;

  const rawDeltaBeat = (x - drag.startX) / pr.beatWidth;
  const targetStart = snapBeat(anchor.start + rawDeltaBeat, pr.snap);
  let deltaBeat = targetStart - anchor.start;
  let deltaPitch = -Math.round((y - drag.startY) / pr.rowHeight);

  // 统一钳制：整组音符都不能越过分片边界或音高范围
  let minStart = Infinity;
  let maxEnd = -Infinity;
  let minPitch = Infinity;
  let maxPitch = -Infinity;
  for (const origin of origins.values()) {
    minStart = Math.min(minStart, origin.start);
    maxEnd = Math.max(maxEnd, origin.start + origin.duration);
    minPitch = Math.min(minPitch, origin.pitch);
    maxPitch = Math.max(maxPitch, origin.pitch);
  }
  if (minStart + deltaBeat < 0) deltaBeat = -minStart;
  if (maxEnd + deltaBeat > fragment.duration) deltaBeat = fragment.duration - maxEnd;
  if (minPitch + deltaPitch < 0) deltaPitch = -minPitch;
  if (maxPitch + deltaPitch > 127) deltaPitch = 127 - maxPitch;

  const index = getNotesIndexFor(fragment);
  const noteById = new Map((fragment.notes || []).map((note) => [note.id, note]));

  if (origins.size === 1) {
    // 单音符：与编辑器一样用 clampPosition 顶到邻音边界（滑过去，而不是卡住）
    const note = noteById.get(drag.anchorId);
    if (!note) return;
    const pitch = clampNumber(anchor.pitch + deltaPitch, 0, 127);
    const start = clampPosition(index, note.id, pitch, anchor.start + deltaBeat, anchor.duration);
    note.start = Math.max(0, Math.min(fragment.duration - anchor.duration, start));
    note.pitch = pitch;
    touchNotesIndex();
    return;
  }

  const newPositions = new Map();
  for (const [id, origin] of origins) {
    newPositions.set(id, {
      start: origin.start + deltaBeat,
      pitch: origin.pitch + deltaPitch,
      duration: origin.duration,
    });
  }
  const result = computeMultiDragResult(index, pr.selected, newPositions);
  if (result.blocked) return; // 保持上一次合法位置
  for (const item of result.planned) {
    if (!item.note) continue;
    item.note.start = item.newStart;
    item.note.pitch = item.newPitch;
  }
  touchNotesIndex();
}

function _applyResizeDrag(fragment, drag, x, _y) {
  const origin = drag.origins && drag.origins.get(drag.anchorId);
  if (!origin) return;
  const note = (fragment.notes || []).find((item) => item.id === drag.anchorId);
  if (!note) return;

  const rawDeltaBeat = (x - drag.startX) / pr.beatWidth;
  const origEnd = origin.start + origin.duration;
  const targetEnd = snapBeat(origEnd + rawDeltaBeat, pr.snap);
  let duration = Math.max(durationFloor(pr.snap), targetEnd - origin.start);
  duration = Math.min(duration, fragment.duration - origin.start);
  if (duration < MIN_NOTE_DURATION) duration = MIN_NOTE_DURATION;

  const overlap = hasOverlapAtPitch(
    getNotesIndexFor(fragment),
    new Set([note.id]),
    note.pitch,
    origin.start,
    origin.start + duration,
  );
  if (overlap) return;
  note.start = origin.start;
  note.duration = duration;
  touchNotesIndex();
}

function _onPointerUp(e) {
  const drag = pr.drag;
  if (pr.follow) {
    pr.follow.clearPointerDown();
    pr.follow.reset({ reveal: false });
  }
  pr.dom.canvas.style.cursor = 'default';

  if (!drag) return;

  const fragment = getActiveFragment();
  try { pr.dom.canvas.releasePointerCapture(e.pointerId); } catch (_err) { /* ignore */ }

  if (drag.type === 'marquee') {
    _finalizeMarquee(drag, fragment);
    pr.drag = null;
    pr.marquee = null;
    renderPianoRoll();
    return;
  }

  if (drag.type === 'move' || drag.type === 'resize') {
    pr.drag = null;
    if (fragment && fragment.id === drag.fragmentId) {
      _commitNotes(fragment, drag.before, drag.beforeFp);
    } else {
      renderPianoRoll();
    }
    return;
  }

  if (drag.type === 'playhead') {
    // 松手才发 final，让主窗口恢复播放（拖拽中只暂停并跟随位置，避免反复重启音频）
    _seekFromCanvasX(pr.lastSeekX != null ? pr.lastSeekX : 0, true);
  }
  pr.drag = null;
  renderPianoRoll();
}

function _finalizeMarquee(drag, fragment) {
  if (!pr.marquee || !fragment) return;
  const left = Math.min(pr.marquee.x0, pr.marquee.x1);
  const right = Math.max(pr.marquee.x0, pr.marquee.x1);
  const top = Math.min(pr.marquee.y0, pr.marquee.y1);
  const bottom = Math.max(pr.marquee.y0, pr.marquee.y1);
  if (right - left < 2 && bottom - top < 2) return; // 误触
  const { contentX, contentY } = getContentMetrics();
  if (!drag.additive) pr.selected.clear();
  for (const note of fragment.notes || []) {
    const x = contentX + beatToX(fragment.startTime + note.start, pr.beatWidth) - pr.scrollX;
    const w = Math.max(3, beatToX(note.duration, pr.beatWidth) - 1);
    const y = contentY + (127 - note.pitch) * pr.rowHeight - pr.scrollY + 1;
    const h = Math.max(4, pr.rowHeight - 2);
    if (x + w < left || x > right || y + h < top || y > bottom) continue;
    pr.selected.add(note.id);
  }
}

function _onDoubleClick(e) {
  const fragment = getActiveFragment();
  if (!fragment) return;
  const { x, y } = _localPos(e);
  const hit = _hitNote(x, y);
  if (!hit) return;
  pr.selected.clear();
  pr.selected.add(hit.note.id);
  _startInlineLyric(fragment, hit.note);
}

// ---------------------------------------------------------------------------
// 轮盘 / 键盘
// ---------------------------------------------------------------------------

function _onWheel(e) {
  const fragment = getActiveFragment();
  if (!fragment) return;
  e.preventDefault();
  _markViewportGesture();

  const { contentX, contentW, contentH } = getContentMetrics();
  const rect = pr.dom.canvas.getBoundingClientRect();
  const pointerX = e.clientX - rect.left;

  if (e.ctrlKey || e.metaKey) {
    // 以指针为锚点缩放：指针下的拍停留在同一屏幕位置
    const anchorBeat = xToBeat(pointerX - contentX + pr.scrollX, pr.beatWidth);
    const factor = Math.pow(0.92, e.deltaY / 100);
    pr.beatWidth = clampNumber(pr.beatWidth * factor, PR_LIMITS.minBeatWidth, PR_LIMITS.maxBeatWidth);
    pr.scrollX = clampScroll(
      beatToX(anchorBeat, pr.beatWidth) - (pointerX - contentX),
      Math.max(64, fragment.startTime + fragment.duration + 32) * pr.beatWidth,
      contentW,
    );
    writePref(PR_PREF_KEYS.zoom, Math.round(pr.beatWidth));
    if (pr.dom.zoomInput) pr.dom.zoomInput.value = String(Math.round(pr.beatWidth));
  } else if (e.shiftKey) {
    const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY;
    pr.scrollX = clampScroll(
      pr.scrollX + delta,
      Math.max(64, fragment.startTime + fragment.duration + 32) * pr.beatWidth,
      contentW,
    );
  } else if (e.altKey) {
    // Alt + 滚轮：音高行高（竖直缩放）
    const factor = Math.pow(0.94, e.deltaY / 100);
    pr.rowHeight = clampNumber(pr.rowHeight * factor, PR_LIMITS.minRowHeight, PR_LIMITS.maxRowHeight);
    pr.scrollY = clampScroll(pr.scrollY, 128 * pr.rowHeight, contentH);
    writePref(PR_PREF_KEYS.rowHeight, Math.round(pr.rowHeight));
  } else {
    pr.scrollY = clampScroll(pr.scrollY + e.deltaY, 128 * pr.rowHeight, contentH);
  }
  renderPianoRoll();
}

function _onKeyDown(e) {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  const fragment = getActiveFragment();
  if (!fragment) return;

  const mod = e.ctrlKey || e.metaKey;

  if (mod && (e.key === 'a' || e.key === 'A')) {
    e.preventDefault();
    e.stopPropagation();
    pr.selected.clear();
    for (const note of fragment.notes || []) pr.selected.add(note.id);
    renderPianoRoll();
    return;
  }

  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    e.stopPropagation(); // 关键：不让主窗口的"Delete 删除选中分片"接走
    _deleteSelected(fragment);
    return;
  }

  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    pr.selected.clear();
    renderPianoRoll();
    return;
  }

  if (e.key === 'Tab') {
    e.preventDefault();
    e.stopPropagation();
    _focusNextNoteForLyric(fragment);
    return;
  }

  if (e.key === 'q' || e.key === 'Q') {
    e.preventDefault();
    e.stopPropagation();
    _quantizeSelection();
    return;
  }

  if (e.key.startsWith('Arrow')) {
    e.preventDefault();
    e.stopPropagation();
    _nudgeSelection(fragment, e.key, e.shiftKey);
  }
}

function _nudgeSelection(fragment, key, large) {
  if (pr.selected.size === 0) return;
  const before = notesSnapshot(fragment.notes);
  const beforeFp = notesFingerprint(before);
  const grid = pr.snap > 0 ? pr.snap : 0.25;
  const stepBeat = large ? Math.max(1, grid * 4) : grid;
  const stepPitch = large ? 12 : 1;

  // 与独立编辑器一致：先算出全部目标位置，任一音符与同音高的其他音符重叠
  // 就整组拒绝（编辑器 nudge 的 checkOverlap 语义）。此前这里直接原地改，
  // 会把音符推进邻居身体里，与"两个卷帘手感一致"的约定相悖。
  const index = getNotesIndexFor(fragment);
  const planned = [];
  for (const note of fragment.notes || []) {
    if (!pr.selected.has(note.id)) continue;
    let nextStart = note.start;
    let nextPitch = note.pitch;
    if (key === 'ArrowLeft') nextStart = Math.max(0, snapBeat(note.start - stepBeat, pr.snap));
    else if (key === 'ArrowRight') nextStart = Math.min(fragment.duration - note.duration, snapBeat(note.start + stepBeat, pr.snap));
    else if (key === 'ArrowUp') nextPitch = clampNumber(note.pitch + stepPitch, 0, 127);
    else if (key === 'ArrowDown') nextPitch = clampNumber(note.pitch - stepPitch, 0, 127);
    planned.push({ note, nextStart, nextPitch });
  }
  for (const p of planned) {
    if (p.nextStart === p.note.start && p.nextPitch === p.note.pitch) continue;
    const overlap = hasOverlapAtPitch(
      index,
      new Set([p.note.id]),
      p.nextPitch,
      p.nextStart,
      p.nextStart + p.note.duration,
    );
    if (overlap) return; // 整组放弃，保持原状（不压历史、不标脏）
  }
  for (const p of planned) {
    p.note.start = p.nextStart;
    p.note.pitch = p.nextPitch;
  }
  resetNotesIndex();
  _commitNotes(fragment, before, beforeFp);
}

// ---------------------------------------------------------------------------
// 歌词就地输入
// ---------------------------------------------------------------------------

function _noteScreenRect(fragment, note) {
  const { contentX, contentY } = getContentMetrics();
  const x = contentX + beatToX(fragment.startTime + note.start, pr.beatWidth) - pr.scrollX;
  const y = contentY + (127 - note.pitch) * pr.rowHeight - pr.scrollY + 1;
  return {
    x,
    y,
    w: Math.max(3, beatToX(note.duration, pr.beatWidth) - 1),
    h: Math.max(4, pr.rowHeight - 2),
  };
}

function _startInlineLyric(fragment, note) {
  _finishInlineLyric(false);
  const { container } = pr.dom;
  const rect = _noteScreenRect(fragment, note);
  if (rect.x + rect.w < PR_LAYOUT.keyboardWidth) return;

  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 256;
  input.className = 'pr-inline-input';
  input.value = lyricDisplayValue(note);
  input.style.left = `${Math.max(PR_LAYOUT.keyboardWidth, rect.x)}px`;
  input.style.top = `${rect.y}px`;
  input.style.width = `${Math.max(48, rect.w)}px`;
  // 高度取 max(rect.h, 14) 会在低行高时比音符条还高、上下压住相邻行：
  // 输入框与音符同高，字体随行高缩到 10px（与主画布歌词的最小字号一致）。
  input.style.height = `${rect.h}px`;
  input.style.fontSize = `${Math.max(10, Math.min(12, rect.h - 2))}px`;
  container.appendChild(input);

  pr.inlineInput = input;
  pr.inlineNoteId = note.id;
  pr.inlineBefore = notesSnapshot(fragment.notes);
  pr.inlineBeforeFp = notesFingerprint(pr.inlineBefore);

  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) {
      ev.preventDefault();
      _finishInlineLyric(false);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      _finishInlineLyric(true);
    } else if (ev.key === 'Tab') {
      ev.preventDefault();
      _finishInlineLyric(false);
      _focusNextNoteForLyric(getActiveFragment(), note.id);
    }
  });
  input.addEventListener('blur', () => _finishInlineLyric(false));

  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

function _removeInlineInput() {
  const input = pr.inlineInput;
  if (input) {
    if (input.parentElement) input.parentElement.removeChild(input);
  }
  pr.inlineInput = null;
  pr.inlineNoteId = null;
}

/**
 * 结束歌词输入。
 * @param {boolean} cancel true = 放弃本次输入（Esc）
 */
function _finishInlineLyric(cancel) {
  const input = pr.inlineInput;
  if (!input) return;
  const noteId = pr.inlineNoteId;
  const value = input.value;
  const before = pr.inlineBefore;
  const beforeFp = pr.inlineBeforeFp;
  _removeInlineInput();

  if (cancel) {
    renderPianoRoll();
    return;
  }
  const fragment = getActiveFragment();
  if (!fragment || noteId == null) return;
  const note = (fragment.notes || []).find((item) => item.id === noteId);
  if (!note) return;
  if (value === lyricDisplayValue(note)) {
    renderPianoRoll();
    return;
  }

  const tokens = tokenizeLyric(value);
  if (tokens.length <= 1) {
    applyLyricValue(note, value);
  } else {
    // 与编辑器一致：多出来的 token 依次分给后面的音符（按起点排序，稳定）
    const ordered = fragment.notes.toSorted((a, b) => (a.start - b.start) || (b.duration - a.duration));
    const startIndex = ordered.findIndex((item) => item.id === noteId);
    for (let i = 0; i < tokens.length; i++) {
      const target = ordered[startIndex + i];
      if (!target) break;
      applyLyricValue(target, tokens[i]);
    }
  }
  // 歌词是唯一"改了音符却不碰命中索引"的编辑（位置/长度/音高都没动），
  // 因此没有 resetNotesIndex/touchNotesIndex 替你记这一笔 —— 得手动声明内容已变，
  // 否则重绘门控会把"字改了"判成"没变"，音符条上还是旧字。
  touchNotesContent();
  _commitNotes(fragment, before, beforeFp);
}

/** Tab：从当前音符出发，找下一个更长起点（或数组顺序后一位）的音符继续填词。 */
function _focusNextNoteForLyric(fragment, fromNoteId = null) {
  if (!fragment) return;
  const ordered = (fragment.notes || []).toSorted((a, b) => (a.start - b.start) || (b.duration - a.duration));
  if (ordered.length === 0) return;
  let index = fromNoteId == null ? -1 : ordered.findIndex((note) => note.id === fromNoteId);
  if (fromNoteId == null && pr.selected.size > 0) {
    const lastSelected = ordered.findIndex((note) => pr.selected.has(note.id));
    if (lastSelected >= 0) index = lastSelected;
  }
  const next = ordered[index + 1];
  if (!next) return;
  pr.selected.clear();
  pr.selected.add(next.id);
  // 滚动到可见
  const rect = _noteScreenRect(fragment, next);
  const { contentX, contentY, contentW, contentH } = getContentMetrics();
  if (rect.x < contentX || rect.x + rect.w > contentX + contentW) {
    pr.scrollX = clampScroll(
      beatToX(fragment.startTime + next.start, pr.beatWidth) - contentW / 2,
      Math.max(64, fragment.startTime + fragment.duration + 32) * pr.beatWidth,
      contentW,
    );
  }
  if (rect.y < contentY || rect.y + rect.h > contentY + contentH) {
    pr.scrollY = clampScroll(rect.y - contentY + pr.scrollY - contentH / 2, 128 * pr.rowHeight, contentH);
  }
  renderPianoRoll();
  _startInlineLyric(fragment, next);
}

// ---------------------------------------------------------------------------
// 编辑提交（历史 / 脏标记 / 自动保存 / 与独立窗口同步）
// ---------------------------------------------------------------------------

function _activeFragmentById(fragmentId) {
  return fragmentId ? trackManager.getFragment(fragmentId) : null;
}

function _pushToEditor(fragment) {
  if (!fragment || !window.electronAPI || typeof window.electronAPI.pushFragmentPatch !== 'function') return;
  try {
    window.electronAPI.pushFragmentPatch(fragment.id, { notes: notesSnapshot(fragment.notes) });
  } catch (err) {
    console.warn('[PianoRoll] pushFragmentPatch failed:', err && err.message ? err.message : err);
  }
}

/** 调色板与独立编辑器一致：一次手势 = 一条撤销记录。 */
function _commitNotes(fragment, beforeSnapshot, beforeFingerprint) {
  if (!fragment) return;
  const afterFingerprint = notesFingerprint(fragment.notes);
  if (afterFingerprint === beforeFingerprint) {
    // 没有实际变化：不压历史、不标脏（避免"点一下存一次盘"）
    resetNotesIndex();
    renderPianoRoll();
    return;
  }
  const after = notesSnapshot(fragment.notes);
  const fragmentId = fragment.id;
  history.push({
    undo: () => _applyNotesSnapshot(fragmentId, beforeSnapshot),
    redo: () => _applyNotesSnapshot(fragmentId, after),
  });
  markDirty();
  autoSaveProject();
  _pushToEditor(fragment);
  refreshAll(); // renderFragmentTimeline 末尾会重绘本卷帘
}

function _applyNotesSnapshot(fragmentId, snapshot) {
  const fragment = _activeFragmentById(fragmentId);
  if (!fragment) return;
  fragment.notes = notesSnapshot(snapshot);
  resetNotesIndex();
  const alive = new Set((fragment.notes || []).map((note) => note.id));
  for (const id of [...pr.selected]) {
    if (!alive.has(id)) pr.selected.delete(id);
  }
  refreshAll();
  _pushToEditor(fragment);
}

function _deleteSelected(fragment) {
  if (pr.selected.size === 0) return;
  const before = notesSnapshot(fragment.notes);
  const beforeFp = notesFingerprint(before);
  const doomed = new Set(pr.selected);
  fragment.notes = (fragment.notes || []).filter((note) => !doomed.has(note.id));
  resetNotesIndex();
  pr.selected.clear();
  _commitNotes(fragment, before, beforeFp);
}

function _quantizeSelection() {
  const fragment = getActiveFragment();
  if (!fragment) return;
  const before = notesSnapshot(fragment.notes);
  const beforeFp = notesFingerprint(before);
  const ids = pr.selected.size > 0 ? new Set(pr.selected) : null;
  const grid = pr.snap > 0 ? pr.snap : DEFAULT_NOTE_DURATION;
  const { updates, changed } = quantizeNotes(fragment.notes, ids, grid);
  if (!changed) return;
  const starts = new Map(updates.map((item) => [item.id, item.start]));
  for (const note of fragment.notes || []) {
    const next = starts.get(note.id);
    if (next != null) note.start = next;
  }
  resetNotesIndex();
  _commitNotes(fragment, before, beforeFp);
}

// ---------------------------------------------------------------------------
// 渲染入口 / 播放头 / 跟随（供 timelineRenderer 调用）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 主画布 + 头部的脏键（跳过重绘的判据）
// ---------------------------------------------------------------------------
// 为什么要门控：renderFragmentTimeline 末尾无条件调本模块的 renderPianoRoll
// （它的设计前提是"卷帘不自己挂监听，时间轴是唯一重绘入口"）。但卷帘有**自己的**
// 滚动与缩放（pr.scrollX/scrollY/beatWidth/rowHeight），主时间轴横向滚动、Ctrl+滚轮
// 缩放、分页跟随每帧都会走一遍这个入口，而卷帘那幅画根本没变 —— 白清屏、白画
// 网格、白画全部可见音符与琴键、白画标尺。主时间轴那边的网格条带/音符精灵/
// 波形条带缓存解决的是"同一帧里怎么画得快"，这里解决的是"这一帧根本不用画"。
//
// 判据的完备性是硬要求：漏一个输入 = 该重画却没重画 = 肉眼可见的残留画面。
// 因此下面逐条列出 renderPianoRollChrome / renderPianoRollCanvas 读到的
// **全部**外部输入，而不是按"哪个手势改了什么"去推断：
//
//   分片    fragment.id / startTime / duration / color / name
//   音符    notes 数组引用（加载、撤销重做、独立编辑器回写、MCP 改写都换新数组）
//           + notesVersion 代数（原地改音符：拖动/改长度/量化/歌词/增删）
//           + 音符条数（头部"共几个音符"与 culling 都看它）
//   视口    scrollX / scrollY / beatWidth / rowHeight（卷帘自己的，与主时间轴无关）
//           容器宽高 / DPR（画布位图尺寸、可见拍数与音高范围）
//   选集    pr.selected 的**内容**（Set 原地改，所以逐成员比对，不比引用）
//   工程    拍号（纵向网格线的疏密、小节号、头部"第 X-Y 小节"）
//   主题    getCanvasColors() 的缓存对象引用 —— canvasTheme 自己就是主题版本：
//           invalidateCanvasThemeCache 之后会换新对象，引用比内容更省也更严
//   语言    getLocale()（标尺上的"小节"列标签、头部文案）
//
// 不在键里的东西（各自有更便宜的路）：播放头秒数 / 是否暂停 / 悬停音符 /
// 框选矩形 —— 全部只画在 overlay 层，而 overlay 每次都会重画（见 renderPianoRoll）。
//
// 与主时间轴那套缓存的取舍不同：那边按"内容是否变"判（指纹），是因为它的键里
// 必须携带精确几何；这里把几何逐项列进键反而更便宜（纯数值比较，零分配），
// 只有音符内容用代数代替逐帧扫描。

/** 选中集合按内容比对：Set 原地 add/delete，引用永远相同，只能看成员。 */
function _sameSelection(a, b) {
  if (a === b) return true;
  if (!(a instanceof Set) || !(b instanceof Set)) return false;
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

/** 采集当前一帧的脏键快照（调用前必须已量测视口、钳制滚动）。 */
function _pianoRollDirtyKey(fragment) {
  const notes = fragment && Array.isArray(fragment.notes) ? fragment.notes : null;
  return {
    fragmentId: fragment ? fragment.id : null,
    startTime: fragment ? fragment.startTime : 0,
    duration: fragment ? fragment.duration : 0,
    color: fragment ? fragment.color : '',
    name: fragment ? fragment.name : '',
    notes,
    notesVersion: pr.notesVersion,
    noteCount: notes ? notes.length : 0,
    scrollX: pr.scrollX,
    scrollY: pr.scrollY,
    beatWidth: pr.beatWidth,
    rowHeight: pr.rowHeight,
    width: pr.width,
    height: pr.height,
    dpr: pr.dpr,
    beatsPerBar: beatsPerMeasureOf(state.project.timeSignature),
    locale: getLocale(),
    colors: getCanvasColors(),
    // 快照一份成员：下一帧拿来和当时的集合比，避免"画完之后集合又被改，
    // 存下来的引用跟着变"导致键自己失效/永远命中。
    selection: new Set(pr.selected),
  };
}

/** 两个快照是否等价（逐项比，含义见上方输入清单）。 */
function _sameDirtyKey(prev, next) {
  if (!prev || !next) return false;
  return prev.fragmentId === next.fragmentId
    && prev.startTime === next.startTime
    && prev.duration === next.duration
    && prev.color === next.color
    && prev.name === next.name
    && prev.notes === next.notes
    && prev.notesVersion === next.notesVersion
    && prev.noteCount === next.noteCount
    && prev.scrollX === next.scrollX
    && prev.scrollY === next.scrollY
    && prev.beatWidth === next.beatWidth
    && prev.rowHeight === next.rowHeight
    && prev.width === next.width
    && prev.height === next.height
    && prev.dpr === next.dpr
    && prev.beatsPerBar === next.beatsPerBar
    && prev.locale === next.locale
    && prev.colors === next.colors
    && _sameSelection(prev.selection, next.selection);
}

/**
 * 重绘入口：分片切换时顺便把视口对到分片起点、音域居中。
 *
 * 主画布与头部只有脏键变化时才重画；overlay **无条件**重画 —— 播放头画在
 * overlay 上（时间轴每帧调 drawPianoRollPlayhead），跳过主画布时若连 overlay
 * 一起跳过，播放中播放头就会整帧钉在原地，看起来像"卷帘不跟播放"。
 */
export function renderPianoRoll() {
  if (!pr.initialized || !pr.dom) return;
  const fragment = getActiveFragment();

  if (fragment && pr.activeFragmentId !== fragment.id) {
    pr.activeFragmentId = fragment.id;
    pr.selected.clear();
    pr.hoverId = null;
    _focusFragment(fragment);
    _announceFragment(fragment);
  } else if (!fragment && pr.activeFragmentId !== null) {
    pr.activeFragmentId = null;
    pr.selected.clear();
    pr.hoverId = null;
  }

  // 量测与钳制必须先于判键：容器宽高/DPR 是键的一部分，钳制还会改写 scrollX/Y
  // （尺寸或缩放变小后内容装不下时）。放在判键之后，键就永远比画出来的状态慢一步。
  measurePianoRollViewport();
  clampPianoRollScroll(fragment);

  const nextKey = _pianoRollDirtyKey(fragment);
  if (!_sameDirtyKey(pr.renderKey, nextKey)) {
    // 剪掉"已经不存在的音符"的选择 id。放在判键**之后**是有意的：
    // 键里含 notes 引用 / 内容代数 / 条数，键命中就意味着"和上一帧是同一份音符"，
    // 上一帧的剪枝结果仍然成立 —— 这一跳省掉的是每次调用都遍历全部音符重建
    // id 集合的 O(n) 分配（长分片上千音符、主时间轴每帧都在调这个入口时，
    // 它并不比一次 overlay 绘制便宜）。
    // 剪枝会改写选集，而选集本身是键的一部分：剪完要重新拍一份快照，否则下一帧
    // 会拿"剪枝后的集合"和"剪枝前的快照"比对，白白多画一次。
    if (fragment && pr.selected.size > 0) {
      const alive = new Set((fragment.notes || []).map((note) => note.id));
      let pruned = false;
      for (const id of [...pr.selected]) {
        if (!alive.has(id)) {
          pr.selected.delete(id);
          pruned = true;
        }
      }
      if (pruned) nextKey.selection = new Set(pr.selected);
    }
    renderPianoRollChrome(fragment);
    renderPianoRollCanvas(fragment);
    // 记账必须放在绘制**之后**：renderPianoRollCanvas 里有几条早退（没有
    // canvas/container、getContext('2d') 返回 null —— GPU context lost 之后就是
    // 这一条）。先记键会把这些「没真正落笔」的帧记成「已经画好了」，此后每帧都判
    // 「没变」，画布就空着或留着旧像素，直到别的输入变化才可能自愈；改动前每帧
    // 无条件重绘、下一帧自然就好，这层自愈能力不能丢。
    pr.renderKey = nextKey;
  }

  renderPianoRollOverlay(fragment);
}

/** 切到某个分片时把视口对到它的起点，并把音域竖直居中（不改变水平缩放）。 */
function _focusFragment(fragment) {
  const { contentW, contentH } = getContentMetrics();
  pr.scrollX = clampScroll(
    beatToX(fragment.startTime, pr.beatWidth) - 8,
    Math.max(64, fragment.startTime + fragment.duration + 32) * pr.beatWidth,
    contentW,
  );
  pr.scrollY = clampScroll(
    computePitchCenterScroll(fragment.notes, contentH, pr.rowHeight),
    128 * pr.rowHeight,
    contentH,
  );
  if (pr.follow) pr.follow.reset({ reveal: false });
}

function _announceFragment(fragment) {
  if (!pr.dom || !pr.dom.a11yStatus) return;
  const name = fragment.name || t('main.newFragment');
  const notes = Array.isArray(fragment.notes) ? fragment.notes.length : 0;
  announce('pr-a11y-status', t('main.pianoRollA11yStatus', { name, notes }));
}

/** 「适配当前分片」：水平缩放到刚好填满分片宽度 + 竖直音域居中。 */
function _fitToFragment(fragment) {
  const { contentW, contentH } = getContentMetrics();
  const beatWidth = computeFitBeatWidth(
    fragment.duration,
    contentW,
    PR_LIMITS.minBeatWidth,
    PR_LIMITS.maxBeatWidth,
  );
  if (beatWidth) pr.beatWidth = beatWidth;
  pr.scrollX = clampScroll(
    beatToX(fragment.startTime, pr.beatWidth) - 8,
    Math.max(64, fragment.startTime + fragment.duration + 32) * pr.beatWidth,
    contentW,
  );
  pr.scrollY = clampScroll(
    computePitchCenterScroll(fragment.notes, contentH, pr.rowHeight),
    128 * pr.rowHeight,
    contentH,
  );
  writePref(PR_PREF_KEYS.zoom, Math.round(pr.beatWidth));
  if (pr.dom.zoomInput) pr.dom.zoomInput.value = String(Math.round(pr.beatWidth));
  if (pr.follow) pr.follow.reset({ reveal: false });
  renderPianoRoll();
}

/** 播放头的绘制入口：由 timelineRenderer 在每帧/暂停态调用。 */
export function drawPianoRollPlayhead(seconds, options = {}) {
  if (!pr.initialized) return;
  pr.playheadSeconds = Number.isFinite(seconds) ? seconds : null;
  pr.playheadPaused = options.isPaused === true;
  renderPianoRollOverlay(getActiveFragment());
}

export function clearPianoRollPlayhead() {
  if (!pr.initialized) return;
  pr.playheadSeconds = null;
  renderPianoRollOverlay(getActiveFragment());
}

/**
 * 分页跟随：与主时间轴**各持一个实例、各看各的边界**。
 * 主时间轴的跟随只看时间轴视口；卷帘的跟随只看卷帘视口，两者互不影响。
 */
export function tickPianoRollFollow(elapsedSeconds) {
  if (!pr.initialized || !pr.follow) return false;
  if (!Number.isFinite(elapsedSeconds)) return false;
  if (!getActiveFragment()) return false;
  const { contentW } = getContentMetrics();
  if (!(contentW > 0)) return false;

  const beatX = beatToX(secondsToBeat(elapsedSeconds, state.project.bpm), pr.beatWidth);
  const suppressed = !!pr.drag || performance.now() < pr.suppressFollowUntil;
  if (suppressed) return pr.follow.tick(beatX, contentW, false);

  const changed = pr.follow.tick(beatX, contentW);
  if (changed) renderPianoRoll();
  return changed;
}

/**
 * 标尺/播放头拖动 → 请求主窗口 seek。
 * 走事件而不是直接调播放模块：主窗口的 seek 需要暂停-定位-恢复的完整流程
 * （见 eventHandlers 的 _seekFromPianoRoll），卷帘不去复制那套状态机。
 */
function _seekFromCanvasX(x, final) {
  pr.lastSeekX = x;
  const { contentX } = getContentMetrics();
  const beat = xToBeat(x - contentX + pr.scrollX, pr.beatWidth);
  const seconds = Math.max(0, beat * 60 / (state.project.bpm || 120));
  pr.playheadSeconds = seconds;
  pr.playheadPaused = !state.isPlaying;
  renderPianoRollOverlay(getActiveFragment());
  window.dispatchEvent(new CustomEvent(PIANO_ROLL_SEEK_EVENT, { detail: { seconds, final: final !== false } }));
}

/** 供测试/调试读取当前几何（不参与生产逻辑）。 */
export function getPianoRollDebugState() {
  return {
    activeFragmentId: pr.activeFragmentId,
    scrollX: pr.scrollX,
    scrollY: pr.scrollY,
    beatWidth: pr.beatWidth,
    rowHeight: pr.rowHeight,
    snap: pr.snap,
    selected: [...pr.selected],
  };
}
