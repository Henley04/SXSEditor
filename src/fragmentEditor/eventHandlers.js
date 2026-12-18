import { showAlertDialog } from '../alertDialog.js';
import { t } from '../i18n/index.js';
import { initPipeline as _initPipeline } from './pipeline.js';
import {
  BEAT_WIDTH, NOTE_HEIGHT, HEADER_HEIGHT, PARAM_CURVE_HEIGHT, PARAM_MODES,
} from './constants.js';
import {
  getNotes, setNotes as _setNotes,
  getSnapGrid,
  getSelectedNoteIds, setSelectedNoteIds,
  getSelectedAnchorIndices, setSelectedAnchorIndices as _setSelectedAnchorIndices,
  getDragMode, setDragMode,
  getDragStartX, setDragStartX,
  getDragStartY, setDragStartY,
  getDragStartMouseTime, setDragStartMouseTime,
  getDragStartMousePitch, setDragStartMousePitch,
  getDragNoteStart, setDragNoteStart,
  getDragNoteStarts, setDragNoteStarts as _setDragNoteStarts,
  getScrollX, setScrollX,
  getScrollY, setScrollY,
  getZoomX, setZoomX,
  getIsBoxSelecting, setIsBoxSelecting,
  getBoxSelectStart, setBoxSelectStart,
  getBoxSelectEnd, setBoxSelectEnd,
  getPitchDragAnchorIdx, setPitchDragAnchorIdx,
  getPitchDragStartValue, setPitchDragStartValue,
  getPitchDragStartTime, setPitchDragStartTime,
  getPitchDragAnchorStarts, setPitchDragAnchorStarts as _setPitchDragAnchorStarts,
  getPitchSmoothDragAnchorStarts, setPitchSmoothDragAnchorStarts,
  getPitchSmoothDragMoved, setPitchSmoothDragMoved,
  getPitchSmoothDragRightClickPos, setPitchSmoothDragRightClickPos,
  getContextMenuAnchorIdx, setContextMenuAnchorIdx,
  getIsBrushDrawing, setIsBrushDrawing,
  getCurrentBrushStroke, setCurrentBrushStroke,
  getBrushSmoothing,
  getDragOperation, setDragOperation,
  getPitchCurveSnapshotBeforeDrag, setPitchCurveSnapshotBeforeDrag,
  getEnvelopeSnapshotBeforeDrag, setEnvelopeSnapshotBeforeDrag,
  getPhonemeDragState, setPhonemeDragState,
  getSelectedPhonemeNoteId, setSelectedPhonemeNoteId,
  getSelectedPhonemeIndex as _getSelectedPhonemeIndex, setSelectedPhonemeIndex,
  getHoveredNoteId, setHoveredNoteId,
  setActiveNoteId,
  setActiveAnchorIdx,
  setActivePhonemeKey,
  bumpNotesVersion,
  getParamEnvelopeDrag, setParamEnvelopeDrag,
  getActiveInlineInput, setActiveInlineInput,
  getActiveInlineEditNote as _getActiveInlineEditNote, setActiveInlineEditNote,
  getLyricEditOldValue, setLyricEditOldValue,
  getLyricEditNoteId, setLyricEditNoteId,
  getCurrentParamMode, setCurrentParamMode,
  getPitchCurve,
  getCurrentProject,
  getFragmentIsPlaying,
  getFragmentIsSynthesizing,
  setFragmentPlayheadDragging,
  getFragmentCurrentTime as _getFragmentCurrentTime,
  getFragmentPlayStartPosition, setFragmentPlayStartPosition,
  getCurrentFragment,
  invalidatePitchCurveCache,
  getAutoSaveTimer, setAutoSaveTimer,
  getEnvelopes,
  getParamPanelCollapsed, setParamPanelCollapsed,
  getParamPanelMode, setParamPanelMode,
  getKanjiGroups, setKanjiGroups as _setKanjiGroups,
  getPostprocessCurves, invalidateTimbreCache,
  getActiveTimbreParam,
  getSelectedTimbreAnchors, setSelectedTimbreAnchors,
  getTimbreDragAnchorIdx, setTimbreDragAnchorIdx,
  getTimbreDragAnchorStarts, setTimbreDragAnchorStarts,
  getTimbreDragStartValue, setTimbreDragStartValue,
  getTimbreDragStartTime, setTimbreDragStartTime,
  getTimbreEnvelopeSnapshotBeforeDrag, setTimbreEnvelopeSnapshotBeforeDrag,
  setAnchorDragHud,
} from './state.js';
import {
  canvas, ctx as _ctx,
  timeToX, xToTime, pitchToY, yToPitch, yToPitchContinuous,
  snapBeats, findNoteAt, findKanjiGroupAt, findPlayheadAt, getPlayheadX as _getPlayheadX,
  _getParamCurveAreaTop, _getParamCurveAreaBottom, _getParamCurveYRange,
  _valueToParamY, _paramYToValue,
  deepClone, clonePitchCurveState, applyPitchCurveSnapshot,
  cloneEnvelopeState, applyEnvelopeSnapshot,
  genNoteId, hasNoteOverlap, hasNoteOverlapMulti, clampNotePosition,
  getNoteById,
  findAnchorPointAt,
  convertBrushStrokeToAnchorPoints,
  getPhonemeAdjustments, getPhonemeStartX, normalizePhonemeRatios,
  getPhonemeBarLayout,
  tokenizeLyric, resolvePhonemesFromPipeline,
  render, resizeCanvases,
  getParentHeightCached,
  _getCanvasRendererNotesIndex,
  _markNotesIndexDirty,
  ensureVibrato, DEFAULT_VIBRATO as _DEFAULT_VIBRATO, computeVibratoOffset as _computeVibratoOffset,
  transposePitchCurve, quantizePitchCurve, simplifyPitchCurve, smoothPitchCurve,
  getResolvedAuto, getClippedNotes,
  // 拖动自动曲线 → 派生副本（上一轮漏了这两个 import：点到自动曲线会抛
  // ReferenceError 而不是派生，功能等于不可用。eslint no-undef 抓到了）
  hitAutoCurveAt, createBakedSegmentAt,
  isScorePitchMode,
  markPlayheadFollowActivity, markPlayheadFollowViewportGesture,
  setPlayheadFollowPointerDown, clearPlayheadFollowPointerDown,
} from './canvasRenderer.js';
import { computeMultiDragResult, findAdjacentBoundary, notesInRange } from './notesIndex.js';
import {
  autoDetectKanjiGroups, cleanupKanjiGroups as _cleanupKanjiGroups,
  findGroupByNoteId, splitKanjiNoteToKana, mergeKanaGroupToKanji,
  isSingleKanji, isTimeRangeWithinAnyGroup, getAllGroupedNoteIds as _getAllGroupedNoteIds,
  invalidateKanjiGroupIndex,
} from './kanjiGroupUtils.js';
import { stopFragmentPlayback, playFragment as _playFragment, exportFragment as _exportFragment, seekFragmentPlayback, getCurrentSession } from './audioPlayback.js';
import { scheduleAutoSave, saveFragmentData } from './projectIO.js';
import { updateFragmentPlayButton as _updateFragmentPlayButton, updateParamModeButtons, updateParamPanelState, showShortcutsPanel, hideShortcutsPanel, syncTimbreParamValue } from './uiControls.js';
import { snapshotAnchors, clampStrength, clampSmoothness } from './automationCurve.js';
import {
  isManualVibrato, resolveAutoVibratoForNote, saltFromKey,
} from '../shared/autoPitchCurve.js';
import { getTimbreKeyframes } from './postprocessAccess.js';
import { POSTPROCESS_PARAMS, quantizeParamValue, formatParamValue } from './postprocessParams.js';

import { history } from './history.js';

export { history };

// 缓存 canvas 的 bounding rect，避免每个 mousemove 事件都触发 layout read。
// 在 scroll/resize/drag 结束时通过 _invalidateCanvasRect() 失效。
let _canvasRectCache = null;
// 播放头拖拽前的播放状态：mousedown 播放中 → 暂停并记住，mouseup/leave 一次性
// seek 回新位置恢复播放（拖拽期间不反复 stop/restart 音频源）。
let _wasPlayingBeforePlayheadDrag = false;
function _getCanvasRect() {
  if (!_canvasRectCache) {
    _canvasRectCache = canvas.getBoundingClientRect();
  }
  return _canvasRectCache;
}
export function _invalidateCanvasRect() {
  _canvasRectCache = null;
}

function getMousePos(e) {
  const rect = _getCanvasRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

// 拖动期间复用的 exclude 集合，避免每次 mousemove 分配新 Set
const _dragExcludeSet = new Set();

function applyNoteDrag(pos) {
  const dragMode = getDragMode();
  if (dragMode !== 'move' && dragMode !== 'resize') return false;

  const selectedNoteIds = getSelectedNoteIds();

  if (dragMode === 'move' && selectedNoteIds.size > 1) {
    const dxBeats = xToTime(pos.x) - getDragStartMouseTime();
    const dyPitch = Math.round(yToPitchContinuous(pos.y) - getDragStartMousePitch());
    // 构建 O(1) note 查询表。只遍历「选中的 id」而不是全部 notes：
    // 选中数 k 通常远小于总音符数 n，且 getNoteById 命中缓存时是 O(1)。
    const noteMap = {};
    for (const id of selectedNoteIds) {
      const n = getNoteById(id);
      if (n) noteMap[id] = n;
    }
    // 1. 先计算所有选中 notes 的原始新位置（未截断到 0）
    const rawPlanned = [];
    for (const id of selectedNoteIds) {
      const note = noteMap[id];
      const start = getDragNoteStarts().get(id);
      if (note && start) {
        const rawStart = snapBeats(start.start + dxBeats);
        const newPitch = Math.max(0, Math.min(127, start.pitch + dyPitch));
        rawPlanned.push({ note, rawStart, newPitch, duration: note.duration });
      }
    }
    if (rawPlanned.length === 0) {
      render();
      return true;
    }
    // 2. 若最左 note 越界（rawStart < 0），整体平移使最左 note 落到 0，
    //    保持选中 notes 之间的相对位置不变，避免 Math.max(0, ...) 单独截断
    //    导致相对位置错乱、产生新重叠或视觉错位。
    let minRawStart = Infinity;
    for (const p of rawPlanned) {
      if (p.rawStart < minRawStart) minRawStart = p.rawStart;
    }
    const shift = minRawStart < 0 ? -minRawStart : 0;
    // 3. 计算最终新位置（已保证 >= 0）并检测与非选中 notes 的重叠。
    //    分组假名不受重叠限制，允许自由移动（重叠警告仍由 getInactiveNoteIds 渲染）。
    //    批量化：用 computeMultiDragResult 一次性算所有非 grouped 选中 notes 与
    //    障碍的重叠情况，O((k+n) log k) 而非 O(k·log n)。
    const nonGroupedSelected = new Set();
    const newPositions = new Map();
    for (const p of rawPlanned) {
      const newStart = p.rawStart + shift;
      const isGroupedKana = findGroupByNoteId(p.note.id, getKanjiGroups()) !== null;
      if (!isGroupedKana) {
        nonGroupedSelected.add(p.note.id);
        newPositions.set(p.note.id, {
          start: newStart,
          pitch: p.newPitch,
          duration: p.duration,
        });
      }
    }
    let blocked = false;
    if (nonGroupedSelected.size > 0) {
      const idx = _getCanvasRendererNotesIndex();
      const r = computeMultiDragResult(idx, nonGroupedSelected, newPositions);
      blocked = r.blocked;
    }
    if (!blocked) {
      for (const p of rawPlanned) {
        const newStart = p.rawStart + shift;
        p.note.start = newStart;
        p.note.pitch = p.newPitch;
      }
      // 就地改了 start/pitch：标记 notes 索引失效（不必 bump notesVersion，
      // 避免每帧连带失效 inactive/oob 缓存）。
      _markNotesIndexDirty();
    }
    render();
    return true;
  }

  // 取第一个选中 id：避免 [...selectedNoteIds] 每次 mousemove 都复制整个 Set，
  // 并用 getNoteById 的 O(1) 索引替代 O(n) 线性扫描。
  let firstSelectedId = null;
  for (const id of selectedNoteIds) { firstSelectedId = id; break; }
  const note = firstSelectedId == null ? null : getNoteById(firstSelectedId);
  if (!note) return true;

  // 复用的 exclude 集合：拖动是每帧热路径，避免每次 mousemove 新建 Set。
  const excludeSet = _dragExcludeSet;
  excludeSet.clear();
  excludeSet.add(note.id);

  if (dragMode === 'move') {
    const dxBeats = xToTime(pos.x) - getDragStartMouseTime();
    const dyPitch = Math.round(yToPitchContinuous(pos.y) - getDragStartMousePitch());
    let newStart = Math.max(0, snapBeats(getDragNoteStart().start + dxBeats));
    const newPitch = Math.max(0, Math.min(127, getDragNoteStart().pitch + dyPitch));
    // Grouped kana notes: allow free movement (no snap/clamp/overlap block)
    // so users can position them freely; overlap warning still renders via getInactiveNoteIds.
    const isGroupedKana = findGroupByNoteId(note.id, getKanjiGroups()) !== null;
    if (isGroupedKana) {
      note.start = newStart;
      note.pitch = newPitch;
      _markNotesIndexDirty();
    } else {
      // Magnetic boundary snap: if newStart is within 4px of an adjacent
      // note's start or end at this pitch, snap to that boundary. Lets the
      // user feel when notes "click" together; bypasses grid snap.
      const idx = _getCanvasRendererNotesIndex();
      const pxPerBeat = BEAT_WIDTH * getZoomX();
      if (pxPerBeat > 0) {
        const snapBeatsWindow = 4 / pxPerBeat;
        const snappedStart = findAdjacentBoundary(idx, excludeSet, newPitch, newStart, snapBeatsWindow);
        if (snappedStart !== newStart && snappedStart >= 0) {
          newStart = snappedStart;
        }
      }
      newStart = clampNotePosition(note.id, newPitch, newStart, note.duration);
      if (!hasNoteOverlap(note.id, newPitch, newStart, newStart + note.duration)) {
        note.start = newStart;
        note.pitch = newPitch;
        _markNotesIndexDirty();
      }
    }
  } else if (dragMode === 'resize') {
    const dxBeats = xToTime(pos.x) - getDragStartMouseTime();
    // Resize minimum = one snap grid cell, so the result always lands on a
    // grid line and stays >= the smallest editable unit.
    const minDuration = getSnapGrid();
    let newDuration = Math.max(minDuration, snapBeats(getDragNoteStart().duration + dxBeats));
    const isGroupedKana = findGroupByNoteId(note.id, getKanjiGroups()) !== null;
    if (isGroupedKana || !hasNoteOverlap(note.id, note.pitch, note.start, note.start + newDuration)) {
      // Magnetic snap for resize: snap the trailing edge to the nearest
      // adjacent note boundary at this pitch (start or end of neighbor).
      const idx = _getCanvasRendererNotesIndex();
      const pxPerBeat = BEAT_WIDTH * getZoomX();
      if (pxPerBeat > 0) {
        const snapBeatsWindow = 4 / pxPerBeat;
        const proposedEnd = note.start + newDuration;
        const snappedEnd = findAdjacentBoundary(idx, excludeSet, note.pitch, proposedEnd, snapBeatsWindow);
        if (snappedEnd !== proposedEnd && snappedEnd > note.start) {
          const snappedDur = snappedEnd - note.start;
          if (snappedDur >= minDuration && !hasNoteOverlap(note.id, note.pitch, note.start, snappedEnd)) {
            newDuration = snappedDur;
          }
        }
      }
      note.duration = newDuration;
      _markNotesIndexDirty();
    }
  }
  render();
  return true;
}

/**
 * @param {{x:number,y:number}} pos
 * @param {{shiftKey?:boolean}} [mods] 按住 Shift = 半音吸附（F16）
 */
function applyPitchAnchorDrag(pos, mods) {
  if (getDragMode() !== 'pitch-anchor' || getPitchDragAnchorIdx() < 0) return false;

  const snapSemitone = !!(mods && mods.shiftKey);
  const dxBeats = xToTime(pos.x) - getDragStartMouseTime();
  const dyPitch = yToPitchContinuous(pos.y) - getDragStartMousePitch();
  const selectedAnchorIndices = getSelectedAnchorIndices();
  const pitchCurve = getPitchCurve();
  // 吸附在**绝对音高**上做（四舍五入到整半音），而不是在位移量上做：
  // 用户想要的是"这个点落在准音上"，不是"这次拖了整数个半音"。
  const clampPitch = (v) => {
    const p = Math.max(0, Math.min(127, v));
    return snapSemitone ? Math.round(p) : p;
  };
  if (selectedAnchorIndices.size > 1 && getPitchDragAnchorStarts().size > 0) {
    for (const idx of selectedAnchorIndices) {
      const ap = pitchCurve.anchorPoints[idx];
      const start = getPitchDragAnchorStarts().get(idx);
      if (ap && start) {
        ap.time = Math.max(0, start.time + dxBeats);
        ap.pitch = clampPitch(start.pitch + dyPitch);
      }
    }
  } else {
    const ap = pitchCurve.anchorPoints[getPitchDragAnchorIdx()];
    if (ap) {
      ap.time = Math.max(0, getPitchDragStartTime() + dxBeats);
      ap.pitch = clampPitch(getPitchDragStartValue() + dyPitch);
    }
  }
  invalidatePitchCurveCache();
  render();
  return true;
}

// 右键拖拽锚点：水平方向调"锚点强度"，垂直方向调"平滑过渡"。
//   → 右移增强（锚点把曲线拉得更紧，锚点值被更完整地走一遍）
//   ← 左移减弱（0 = 曲线完全绕过该锚点，退化为前后锚点连线）
//   ↑ 上移更平滑（smoothstep 缓入缓出更强）
//   ↓ 下移更线性
// 拖动期间在指针旁实时回显两个数值（见 canvasRenderer._drawAnchorDragHud），
// 松开鼠标才提交一次 history。
function _applyStrengthSmoothness(anchor, start, dx, dy) {
  anchor.strength = clampStrength((start.strength ?? 100) + dx);
  anchor.smoothness = clampSmoothness((start.smoothness ?? 0) - dy);
}

/**
 * 右键按住锚点时的浮层：立刻回显"强度 / 平滑"当前值 + 操作提示。
 * 之前只有鼠标移动超过 2px 才出现 HUD，用户按住不动时看不出能调什么。
 */
function _showStrengthDragHud(pos, anchor, title) {
  setAnchorDragHud({
    x: pos.x,
    y: pos.y,
    title: title || '',
    strength: Math.round(anchor?.strength ?? 100),
    smoothness: Math.round(anchor?.smoothness ?? 0),
    strengthLabel: t('fragment.anchorStrength'),
    smoothnessLabel: t('fragment.smoothing'),
    hint: t('fragment.hudRightDragHint'),
  });
}

/** 音色 lane 的 HUD 标题：参数名 + 当前数值（量纲各不相同，必须带单位）。 */
function _timbreHudTitle(idx) {
  const paramId = getActiveTimbreParam();
  const def = POSTPROCESS_PARAMS[paramId];
  if (!def) return '';
  const anchor = _getTimbreAnchors()[idx];
  return `${t(def.labelKey)} ${formatParamValue(paramId, anchor?.value ?? 0, t)}`;
}

function applyPitchSmoothnessDrag(pos) {
  if (getDragMode() !== 'pitch-smoothness') return false;
  const starts = getPitchSmoothDragAnchorStarts();
  if (starts.size === 0) return false;

  const dx = pos.x - getDragStartX();
  const dy = pos.y - getDragStartY();
  // 移动阈值：超过 2px 才视为真实拖拽，避免误触发
  if (!getPitchSmoothDragMoved() && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) {
    setPitchSmoothDragMoved(true);
  }
  if (!getPitchSmoothDragMoved()) return true;

  const pitchCurve = getPitchCurve();
  let lastStrength = 100;
  let lastSmooth = 0;
  for (const [idx, start] of starts) {
    const ap = pitchCurve.anchorPoints[idx];
    if (!ap) continue;
    _applyStrengthSmoothness(ap, start, dx, dy);
    lastStrength = ap.strength;
    lastSmooth = ap.smoothness;
  }
  invalidatePitchCurveCache();
  setAnchorDragHud({
    x: pos.x,
    y: pos.y,
    title: t('fragment.hudPitchAnchor'),
    strength: Math.round(lastStrength),
    smoothness: Math.round(lastSmooth),
    strengthLabel: t('fragment.anchorStrength'),
    smoothnessLabel: t('fragment.smoothing'),
    hint: t('fragment.hudRightDragHint'),
  });
  render();
  return true;
}

function _pitchSmoothnessDragHasChange(startSnapshot) {
  if (!startSnapshot) return false;
  const starts = getPitchSmoothDragAnchorStarts();
  const pitchCurve = getPitchCurve();
  for (const [idx, start] of starts) {
    const ap = pitchCurve.anchorPoints[idx];
    if (!ap) continue;
    if ((ap.smoothness ?? 0) !== (start.smoothness ?? 0)) return true;
    if ((ap.strength ?? 100) !== (start.strength ?? 100)) return true;
  }
  return false;
}

function _finalizePitchSmoothnessDrag(commitHistory) {
  const startSnapshot = getPitchCurveSnapshotBeforeDrag();
  setDragMode(null);
  getPitchSmoothDragAnchorStarts().clear();
  setPitchSmoothDragMoved(false);
  setPitchSmoothDragRightClickPos(null);
  setAnchorDragHud(null);

  if (commitHistory && startSnapshot) {
    const newSnapshot = clonePitchCurveState();
    history.push({
      undo() { applyPitchCurveSnapshot(startSnapshot); },
      redo() { applyPitchCurveSnapshot(newSnapshot); }
    });
    scheduleAutoSave();
  } else {
    // 未发生改动 → 还原 snapshot 以保持 history 干净
    setPitchCurveSnapshotBeforeDrag(null);
  }
}

// ==================== Pitch Anchor Context Menu ====================
/**
 * 同步右键菜单的音高输入框：绝对半音值 + 相对最近半音的音分偏差。
 * 输入语义是"半音数，小数部分 = 音分"（60.25 = 60 半音 + 25 音分），
 * 与锚点的内部单位（pitch，半音）一致，不需要换算。
 */
function _syncPitchCtxPitchInput(ap) {
  const input = document.getElementById('pitch-ctx-pitch-input');
  const cents = document.getElementById('pitch-ctx-pitch-cents');
  if (!ap) return;
  if (input && document.activeElement !== input) {
    input.value = Number(ap.pitch).toFixed(2);
  }
  if (cents) {
    const off = Math.round((ap.pitch - Math.round(ap.pitch)) * 100);
    cents.textContent = (off >= 0 ? '+' : '') + off + '¢';
  }
}

function showPitchContextMenu(clientX, clientY, anchorIdx) {
  const menu = document.getElementById('pitch-anchor-context-menu');
  if (!menu) return;
  const pitchCurve = getPitchCurve();
  if (anchorIdx < 0 || !pitchCurve.anchorPoints[anchorIdx]) {
    hidePitchContextMenu();
    return;
  }
  setContextMenuAnchorIdx(anchorIdx);

  // 同步滑块与数值显示为当前锚点的 smoothness
  const ap = pitchCurve.anchorPoints[anchorIdx];
  const currentValue = Math.max(0, Math.min(100, Math.round(ap.smoothness ?? 0)));
  const slider = document.getElementById('pitch-ctx-smoothness-slider');
  const valueLabel = document.getElementById('pitch-ctx-smoothness-value');
  if (slider) slider.value = String(currentValue);
  if (valueLabel) valueLabel.textContent = String(currentValue);
  _updatePresetActiveState(currentValue);

  // 强度滑块同步
  const strength = Math.max(0, Math.min(100, Math.round(ap.strength ?? 100)));
  const strengthSlider = document.getElementById('pitch-ctx-strength-slider');
  const strengthLabel = document.getElementById('pitch-ctx-strength-value');
  if (strengthSlider) strengthSlider.value = String(strength);
  if (strengthLabel) strengthLabel.textContent = String(strength);
  _updateStrengthPresetActiveState(strength);

  // 音高数值输入（F16）：右键菜单里能精确填数，不必靠拖
  _syncPitchCtxPitchInput(ap);

  // 计算菜单位置，避免溢出窗口
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x = clientX;
  let y = clientY;
  // 预先测量宽度（display:none 时无法测量，临时显示再读）
  menu.style.visibility = 'hidden';
  menu.style.display = 'flex';
  const measured = menu.getBoundingClientRect();
  const w = measured.width;
  const h = measured.height;
  menu.style.visibility = '';
  if (x + w > vw - 4) x = Math.max(4, vw - w - 4);
  if (y + h > vh - 4) y = Math.max(4, vh - h - 4);
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.setAttribute('aria-hidden', 'false');

  // 为打开菜单时记录 snapshot，便于滑块/预设调整后入 history
  setPitchCurveSnapshotBeforeDrag(clonePitchCurveState());
}

function hidePitchContextMenu() {
  const menu = document.getElementById('pitch-anchor-context-menu');
  if (menu) {
    menu.style.display = 'none';
    menu.setAttribute('aria-hidden', 'true');
  }
  if (getContextMenuAnchorIdx() >= 0) {
    setContextMenuAnchorIdx(-1);
  }
  setPitchCurveSnapshotBeforeDrag(null);
}

function _updatePresetActiveState(currentValue) {
  const menu = document.getElementById('pitch-anchor-context-menu');
  if (!menu) return;
  const presets = menu.querySelectorAll('.pitch-ctx-preset');
  presets.forEach(btn => {
    const v = parseInt(btn.getAttribute('data-smoothness') || '-1', 10);
    btn.classList.toggle('active', v === currentValue);
  });
}

function _updateStrengthPresetActiveState(currentValue) {
  const menu = document.getElementById('pitch-anchor-context-menu');
  if (!menu) return;
  menu.querySelectorAll('.pitch-ctx-strength-preset').forEach(btn => {
    const v = parseInt(btn.getAttribute('data-strength') || '-1', 10);
    btn.classList.toggle('active', v === currentValue);
  });
}

function _applyStrengthToAnchor(anchorIdx, newValue, commitHistory) {
  const ap = getPitchCurve().anchorPoints[anchorIdx];
  if (!ap) return;
  const value = clampStrength(Math.round(newValue));
  if ((ap.strength ?? 100) === value) return;
  ap.strength = value;
  invalidatePitchCurveCache();
  _updateStrengthPresetActiveState(value);
  const label = document.getElementById('pitch-ctx-strength-value');
  const slider = document.getElementById('pitch-ctx-strength-slider');
  if (label) label.textContent = String(value);
  if (slider) slider.value = String(value);
  render();
  if (commitHistory) {
    const startSnapshot = getPitchCurveSnapshotBeforeDrag();
    if (startSnapshot) {
      const newSnapshot = clonePitchCurveState();
      history.push({
        undo() { applyPitchCurveSnapshot(startSnapshot); },
        redo() { applyPitchCurveSnapshot(newSnapshot); }
      });
      setPitchCurveSnapshotBeforeDrag(clonePitchCurveState());
    }
  }
  scheduleAutoSave();
}

function _applySmoothnessToAnchor(anchorIdx, newValue, commitHistory) {
  const pitchCurve = getPitchCurve();
  const ap = pitchCurve.anchorPoints[anchorIdx];
  if (!ap) return;
  const value = Math.max(0, Math.min(100, Math.round(newValue)));
  if ((ap.smoothness ?? 0) === value) return;
  ap.smoothness = value;
  invalidatePitchCurveCache();
  _updatePresetActiveState(value);
  const valueLabel = document.getElementById('pitch-ctx-smoothness-value');
  const slider = document.getElementById('pitch-ctx-smoothness-slider');
  if (valueLabel) valueLabel.textContent = String(value);
  if (slider) slider.value = String(value);
  render();
  if (commitHistory) {
    const startSnapshot = getPitchCurveSnapshotBeforeDrag();
    if (startSnapshot) {
      const newSnapshot = clonePitchCurveState();
      history.push({
        undo() { applyPitchCurveSnapshot(startSnapshot); },
        redo() { applyPitchCurveSnapshot(newSnapshot); }
      });
      scheduleAutoSave();
      // 一次完整修改后重置 snapshot，避免后续调整被合并到同一条历史
      setPitchCurveSnapshotBeforeDrag(clonePitchCurveState());
    } else {
      scheduleAutoSave();
    }
  } else {
    scheduleAutoSave();
  }
}

function _setupPitchContextMenuListeners() {
  const menu = document.getElementById('pitch-anchor-context-menu');
  if (!menu) return;

  const slider = document.getElementById('pitch-ctx-smoothness-slider');
  if (slider) {
    // input 事件实时更新（不入 history），change 事件提交一次 history
    slider.addEventListener('input', () => {
      const anchorIdx = getContextMenuAnchorIdx();
      if (anchorIdx < 0) return;
      const value = parseInt(slider.value, 10);
      const pitchCurve = getPitchCurve();
      const ap = pitchCurve.anchorPoints[anchorIdx];
      if (!ap) return;
      ap.smoothness = Math.max(0, Math.min(100, value));
      invalidatePitchCurveCache();
      _updatePresetActiveState(ap.smoothness);
      const valueLabel = document.getElementById('pitch-ctx-smoothness-value');
      if (valueLabel) valueLabel.textContent = String(ap.smoothness);
      render();
    });
    slider.addEventListener('change', () => {
      const anchorIdx = getContextMenuAnchorIdx();
      if (anchorIdx < 0) return;
      _applySmoothnessToAnchor(anchorIdx, parseInt(slider.value, 10), true);
    });
  }

  const presets = menu.querySelectorAll('.pitch-ctx-preset');
  presets.forEach(btn => {
    btn.addEventListener('click', () => {
      const anchorIdx = getContextMenuAnchorIdx();
      if (anchorIdx < 0) return;
      const value = parseInt(btn.getAttribute('data-smoothness') || '0', 10);
      _applySmoothnessToAnchor(anchorIdx, value, true);
    });
  });

  // 强度滑块：input 实时预览，change 提交一次 history
  const strengthSlider = document.getElementById('pitch-ctx-strength-slider');
  if (strengthSlider) {
    strengthSlider.addEventListener('input', () => {
      const anchorIdx = getContextMenuAnchorIdx();
      if (anchorIdx < 0) return;
      const ap = getPitchCurve().anchorPoints[anchorIdx];
      if (!ap) return;
      ap.strength = clampStrength(parseInt(strengthSlider.value, 10));
      invalidatePitchCurveCache();
      _updateStrengthPresetActiveState(Math.round(ap.strength));
      const label = document.getElementById('pitch-ctx-strength-value');
      if (label) label.textContent = String(Math.round(ap.strength));
      render();
    });
    strengthSlider.addEventListener('change', () => {
      const anchorIdx = getContextMenuAnchorIdx();
      if (anchorIdx < 0) return;
      _applyStrengthToAnchor(anchorIdx, parseInt(strengthSlider.value, 10), true);
    });
  }

  menu.querySelectorAll('.pitch-ctx-strength-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const anchorIdx = getContextMenuAnchorIdx();
      if (anchorIdx < 0) return;
      _applyStrengthToAnchor(anchorIdx, parseInt(btn.getAttribute('data-strength') || '100', 10), true);
    });
  });

  const pitchInput = document.getElementById('pitch-ctx-pitch-input');
  const pitchApply = document.getElementById('pitch-ctx-pitch-apply');
  const applyPitchInput = () => {
    const anchorIdx = getContextMenuAnchorIdx();
    if (anchorIdx < 0 || !pitchInput) return;
    const ap = getPitchCurve().anchorPoints[anchorIdx];
    if (!ap) return;
    const raw = Number(pitchInput.value);
    if (!Number.isFinite(raw)) { _syncPitchCtxPitchInput(ap); return; }
    const next = Math.max(0, Math.min(127, raw));
    if (Math.abs(next - ap.pitch) < 1e-9) return;
    const oldSnapshot = clonePitchCurveState();
    ap.pitch = next;
    invalidatePitchCurveCache();
    const newSnapshot = clonePitchCurveState();
    history.push({
      undo() { applyPitchCurveSnapshot(oldSnapshot); render(); },
      redo() { applyPitchCurveSnapshot(newSnapshot); render(); },
    });
    _syncPitchCtxPitchInput(ap);
    render();
    scheduleAutoSave();
  };
  if (pitchApply) pitchApply.addEventListener('click', applyPitchInput);
  if (pitchInput) {
    // Enter 提交、Esc 放弃（与"改完就走"的肌肉记忆一致）
    pitchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); applyPitchInput(); }
      else if (e.key === 'Escape') { e.preventDefault(); hidePitchContextMenu(); }
    });
    pitchInput.addEventListener('change', applyPitchInput);
  }

  const deleteBtn = document.getElementById('pitch-ctx-delete');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', () => {
      const anchorIdx = getContextMenuAnchorIdx();
      if (anchorIdx < 0) return;
      const pitchCurve = getPitchCurve();
      const selectedAnchorIndices = getSelectedAnchorIndices();
      // 优先删除所有选中锚点（与旧右键删除行为一致），否则仅删除当前锚点
      const indicesToDelete = selectedAnchorIndices.size > 0
        ? [...selectedAnchorIndices].sort((a, b) => b - a)
        : [anchorIdx];
      const oldSnapshot = clonePitchCurveState();
      for (const idx of indicesToDelete) {
        pitchCurve.anchorPoints.splice(idx, 1);
      }
      invalidatePitchCurveCache();
      selectedAnchorIndices.clear();
      const newSnapshot = clonePitchCurveState();
      history.push({
        undo() { applyPitchCurveSnapshot(oldSnapshot); },
        redo() { applyPitchCurveSnapshot(newSnapshot); }
      });
      hidePitchContextMenu();
      render();
      scheduleAutoSave();
    });
  }

  // 点击菜单外部关闭
  document.addEventListener('mousedown', (e) => {
    if (getContextMenuAnchorIdx() < 0) return;
    if (menu.contains(e.target)) return;
    hidePitchContextMenu();
  }, true);

  // 阻止菜单自身弹出浏览器默认右键菜单
  menu.addEventListener('contextmenu', (e) => e.preventDefault());

  // Esc 关闭
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && getContextMenuAnchorIdx() >= 0) {
      hidePitchContextMenu();
    }
  });

  // 窗口失焦时关闭
  window.addEventListener('blur', () => {
    if (getContextMenuAnchorIdx() >= 0) hidePitchContextMenu();
  });
}

// ---- Kanji group context menu ----
// _kanjiCtxState tracks the current kanji context menu target.
// null = no menu open; otherwise { groupId, noteId } where:
//   - groupId: the kanji group being right-clicked (for "Set as Chinese")
//   - noteId: the right-clicked note ID (for pitch reference), or null if right-clicked on bracket/label
//   - kanjiNoteId: the single kanji note being right-clicked (for "Set as Japanese"), or null
let _kanjiCtxState = null;

function showKanjiContextMenu(x, y, groupId, noteId, kanjiNoteId) {
  const menu = document.getElementById('kanji-group-context-menu');
  if (!menu) return;
  _kanjiCtxState = { groupId, noteId, kanjiNoteId };

  // Show/hide menu items based on context
  const setChineseBtn = document.getElementById('kanji-ctx-set-chinese');
  const setJapaneseBtn = document.getElementById('kanji-ctx-set-japanese');
  if (groupId) {
    // Right-clicked on a kana group → can set as Chinese (merge)
    if (setChineseBtn) setChineseBtn.style.display = '';
    if (setJapaneseBtn) setJapaneseBtn.style.display = 'none';
  } else if (kanjiNoteId) {
    // Right-clicked on a single kanji note → can set as Japanese (split)
    if (setChineseBtn) setChineseBtn.style.display = 'none';
    if (setJapaneseBtn) setJapaneseBtn.style.display = '';
  }

  menu.style.display = 'block';
  menu.style.visibility = 'hidden';
  const menuRect = menu.getBoundingClientRect();
  let menuX = x;
  let menuY = y;
  if (menuX + menuRect.width > window.innerWidth) menuX = window.innerWidth - menuRect.width - 4;
  if (menuY + menuRect.height > window.innerHeight) menuY = window.innerHeight - menuRect.height - 4;
  menu.style.left = menuX + 'px';
  menu.style.top = menuY + 'px';
  menu.style.visibility = 'visible';
}

function hideKanjiContextMenu() {
  const menu = document.getElementById('kanji-group-context-menu');
  if (menu) menu.style.display = 'none';
  _kanjiCtxState = null;
}

/** Merge a kana group back into a single Chinese kanji note. */
function _applySetKanjiChinese(groupId, rightClickedNoteId) {
  const groups = getKanjiGroups();
  const notes = getNotes();
  const group = groups.find(g => g.id === groupId);
  if (!group) return;

  const result = mergeKanaGroupToKanji(group, notes, rightClickedNoteId, genNoteId);
  if (!result) return;

  // 只快照本次真正被改动的对象（被合并掉的假名音符 + 新建的汉字音符 +
  // 被移除的分组），不再深拷整条 notes / kanjiGroups。
  const idsToRemove = new Set(result.kanaNoteIds);
  const removedNotes = [];
  for (let i = notes.length - 1; i >= 0; i--) {
    if (idsToRemove.has(notes[i].id)) {
      removedNotes.push({ index: i, note: { ...notes[i] } });
    }
  }
  removedNotes.sort((a, b) => a.index - b.index);
  for (let i = removedNotes.length - 1; i >= 0; i--) {
    notes.splice(removedNotes[i].index, 1);
  }
  // Add the new kanji note at the correct position (sorted by start time)
  const insertIdx = notes.findIndex(n => n.start > result.newNote.start);
  const newNoteIndex = insertIdx === -1 ? notes.length : insertIdx;
  notes.splice(newNoteIndex, 0, result.newNote);
  // Remove the group
  const groupIdx = groups.findIndex(g => g.id === groupId);
  if (groupIdx !== -1) groups.splice(groupIdx, 1);
  invalidateKanjiGroupIndex();

  const newNoteSnapshot = { ...result.newNote };
  const groupSnapshot = group;
  const kanaNoteIds = result.kanaNoteIds.slice();

  history.push({
    undo() {
      const curNotes = getNotes();
      const curGroups = getKanjiGroups();
      const ni = curNotes.findIndex(n => n.id === newNoteSnapshot.id);
      if (ni !== -1) curNotes.splice(ni, 1);
      for (const r of removedNotes) {
        curNotes.splice(Math.max(0, Math.min(r.index, curNotes.length)), 0, { ...r.note });
      }
      if (!curGroups.some(g => g.id === groupSnapshot.id)) {
        curGroups.splice(Math.max(0, Math.min(groupIdx, curGroups.length)), 0, deepClone(groupSnapshot));
      }
      invalidateKanjiGroupIndex();
      bumpNotesVersion();
      render();
    },
    redo() {
      const curNotes = getNotes();
      const curGroups = getKanjiGroups();
      for (const id of kanaNoteIds) {
        const idx = curNotes.findIndex(n => n.id === id);
        if (idx !== -1) curNotes.splice(idx, 1);
      }
      curNotes.splice(Math.max(0, Math.min(newNoteIndex, curNotes.length)), 0, { ...newNoteSnapshot });
      const gi = curGroups.findIndex(g => g.id === groupSnapshot.id);
      if (gi !== -1) curGroups.splice(gi, 1);
      invalidateKanjiGroupIndex();
      bumpNotesVersion();
      render();
    }
  });

  hideKanjiContextMenu();
  resolvePhonemesFromPipeline();
  render();
  scheduleAutoSave();
}

/** Split a single kanji note into a kana group (set as Japanese). */
function _applySetKanjiJapanese(noteId) {
  const notes = getNotes();
  const groups = getKanjiGroups();
  const note = getNoteById(noteId);
  if (!note) return;

  const result = splitKanjiNoteToKana(note, genNoteId);
  if (!result) {
    showAlertDialog(`汉字 "${note.lyric}" 不在日语字典中，无法转换为假名。\n\nKanji "${note.lyric}" is not in the Japanese dictionary and cannot be converted to kana.`);
    return;
  }

  const noteIdx = notes.findIndex(n => n.id === noteId);
  if (noteIdx === -1) return;

  // 只快照被替换的汉字音符与新增的分组，不深拷整条 notes / kanjiGroups。
  const oldNote = { ...note };
  const kanaNotes = result.kanaNotes;
  const kanaIds = kanaNotes.map(n => n.id);
  const kanaSnapshots = kanaNotes.map(n => ({ ...n }));
  const groupSnapshot = result.group;

  // Replace the kanji note with kana notes
  notes.splice(noteIdx, 1, ...kanaNotes);
  // Clear kanjiForceChinese flag if set (it's now Japanese)
  // (the old note is gone, new kana notes don't have the flag)
  groups.push(result.group);
  invalidateKanjiGroupIndex();

  history.push({
    undo() {
      const curNotes = getNotes();
      const curGroups = getKanjiGroups();
      for (const id of kanaIds) {
        const idx = curNotes.findIndex(n => n.id === id);
        if (idx !== -1) curNotes.splice(idx, 1);
      }
      curNotes.splice(Math.min(noteIdx, curNotes.length), 0, { ...oldNote });
      const gi = curGroups.findIndex(g => g.id === groupSnapshot.id);
      if (gi !== -1) curGroups.splice(gi, 1);
      invalidateKanjiGroupIndex();
      bumpNotesVersion();
      render();
    },
    redo() {
      const curNotes = getNotes();
      const curGroups = getKanjiGroups();
      const ni = curNotes.findIndex(n => n.id === oldNote.id);
      if (ni !== -1) curNotes.splice(ni, 1);
      curNotes.splice(Math.min(noteIdx, curNotes.length), 0, ...kanaSnapshots.map(n => ({ ...n })));
      if (!curGroups.some(g => g.id === groupSnapshot.id)) {
        curGroups.push(deepClone(groupSnapshot));
      }
      invalidateKanjiGroupIndex();
      bumpNotesVersion();
      render();
    }
  });

  hideKanjiContextMenu();
  resolvePhonemesFromPipeline();
  render();
  scheduleAutoSave();
}

function _setupKanjiContextMenuListeners() {
  const menu = document.getElementById('kanji-group-context-menu');
  if (!menu) return;

  const setChineseBtn = document.getElementById('kanji-ctx-set-chinese');
  if (setChineseBtn) {
    setChineseBtn.addEventListener('click', () => {
      if (!_kanjiCtxState || !_kanjiCtxState.groupId) return;
      _applySetKanjiChinese(_kanjiCtxState.groupId, _kanjiCtxState.noteId);
    });
  }

  const setJapaneseBtn = document.getElementById('kanji-ctx-set-japanese');
  if (setJapaneseBtn) {
    setJapaneseBtn.addEventListener('click', () => {
      if (!_kanjiCtxState || !_kanjiCtxState.kanjiNoteId) return;
      _applySetKanjiJapanese(_kanjiCtxState.kanjiNoteId);
    });
  }

  // Click outside closes
  document.addEventListener('mousedown', (e) => {
    if (!_kanjiCtxState) return;
    if (menu.contains(e.target)) return;
    hideKanjiContextMenu();
  }, true);

  // Prevent browser default context menu on the menu itself
  menu.addEventListener('contextmenu', (e) => e.preventDefault());

  // Esc closes
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && _kanjiCtxState) {
      hideKanjiContextMenu();
    }
  });

  // Window blur closes
  window.addEventListener('blur', () => {
    if (_kanjiCtxState) hideKanjiContextMenu();
  });
}

// ==================== Note Context Menu (Vibrato + Fade) ====================
// _noteCtxState tracks the current note context menu target.
// null = no menu open; otherwise { noteIds: number[] } — the selected notes
// whose vibrato/fade parameters the menu is editing.
let _noteCtxState = null;
// 拖动滑块前的快照（用于 undo/redo）。结构：Map<noteId, {vibrato, fadeIn, fadeOut}>
let _noteCtxSnapshotBefore = null;

const VIBRATO_PRESETS = {
  'vibrato-soft':   { enabled: true, depth: 50,  rate: 5.0, start: 0.25, length: 0.7,  fadeIn: 0.4 },
  'vibrato-medium': { enabled: true, depth: 80,  rate: 5.5, start: 0.2,  length: 0.8,  fadeIn: 0.3 },
  'vibrato-strong': { enabled: true, depth: 130, rate: 6.5, start: 0.15, length: 0.85, fadeIn: 0.2 },
};

const FADE_PRESETS = {
  'fade-in':   { fadeIn: 80,  fadeOut: 0 },
  'fade-out':  { fadeIn: 0,   fadeOut: 80 },
  'fade-both': { fadeIn: 80,  fadeOut: 120 },
};

function _snapshotNoteEffects(noteIds) {
  const snap = new Map();
  for (const id of noteIds) {
    const n = getNoteById(id);
    if (!n) continue;
    snap.set(id, {
      vibrato: n.vibrato ? deepClone(n.vibrato) : null,
      fadeIn: n.fadeIn ?? 0,
      fadeOut: n.fadeOut ?? 0,
    });
  }
  return snap;
}

function _restoreNoteEffects(snap) {
  for (const [id, val] of snap) {
    const n = getNoteById(id);
    if (!n) continue;
    if (val.vibrato) {
      n.vibrato = deepClone(val.vibrato);
    } else {
      delete n.vibrato;
    }
    n.fadeIn = val.fadeIn;
    n.fadeOut = val.fadeOut;
  }
}

function _getCtxNoteIds() {
  if (!_noteCtxState || !_noteCtxState.noteIds || _noteCtxState.noteIds.length === 0) return [];
  return _noteCtxState.noteIds;
}

function _firstCtxNote() {
  const ids = _getCtxNoteIds();
  if (ids.length === 0) return null;
  return getNoteById(ids[0]) || null;
}

/**
 * 自动颤音在当前音符上的"影子参数"。
 *
 * 用户没有手动设过颤音、但自动层会给这个音符颤音时，菜单里显示的应该是
 * **实际听到的那组值**，而不是 DEFAULT_VIBRATO（80¢ 直上直下）—— 否则
 * 用户看到 80¢、听到 22¢，会以为参数不生效。
 */
function _autoVibratoForNote(note) {
  const auto = getResolvedAuto();
  if (!auto || !auto.enabled) return null;
  const frag = getCurrentFragment();
  return resolveAutoVibratoForNote({
    auto,
    sortedNotes: getClippedNotes(),
    bpm: getCurrentProject() ? getCurrentProject().bpm : 120,
    seedSalt: saltFromKey(frag ? (frag.id !== undefined ? frag.id : frag.singerId) : 0),
  }, note);
}

/**
 * 把颤音切到"手动"来源，并把自动派生值**先抄过来**再改。
 * 不抄的话，用户拖一下灵敏度会从 22¢ 跳到 DEFAULT_VIBRATO 的 80¢。
 */
function _pinManualVibrato(note) {
  let v = note.vibrato;
  if (v && v.source === 'manual') return v;
  const derived = isManualVibrato(note) ? null : _autoVibratoForNote(note);
  v = ensureVibrato(note);
  if (derived && derived.enabled) {
    v.enabled = true;
    v.depth = derived.depth;
    v.rate = derived.rate;
    v.start = derived.start;
    v.length = derived.length;
    v.fadeIn = derived.fadeIn;
  }
  v.source = 'manual';
  return v;
}

function _syncNoteCtxMenuFromNotes() {
  const note = _firstCtxNote();
  if (!note) return;

  // Vibrato params
  ensureVibrato(note);
  const manualVib = isManualVibrato(note);
  const derived = manualVib ? null : _autoVibratoForNote(note);
  const showingAuto = !!(derived && derived.enabled);
  const v = showingAuto ? derived : note.vibrato;
  const toggle = document.getElementById('note-ctx-vibrato-toggle');
  const params = document.getElementById('note-ctx-vibrato-params');
  if (toggle) toggle.checked = !!v.enabled;
  if (params) params.hidden = !v.enabled;

  const src = document.getElementById('note-ctx-vibrato-src');
  if (src) {
    if (showingAuto) {
      src.hidden = false;
      src.className = 'note-ctx-src';
      src.textContent = t('fragment.vibSrcAuto');
      src.title = t('fragment.vibSrcAutoHint');
    } else if (manualVib) {
      // 手动打开 / 手动关掉都要有徽标：关掉同样是用户意图，显示"手动"会让
      // 人以为它还在颤，所以分成两档文案。
      src.hidden = false;
      src.className = 'note-ctx-src manual';
      src.textContent = note.vibrato.enabled ? t('fragment.vibSrcManual') : t('fragment.vibSrcManualOff');
      src.title = note.vibrato.enabled ? t('fragment.vibSrcManualHint') : t('fragment.vibSrcManualOffHint');
    } else if (derived && !derived.enabled) {
      src.hidden = false;
      src.className = 'note-ctx-src';
      src.textContent = t('fragment.vibSrcAutoOff');
      src.title = t('fragment.vibSrcAutoOffHint');
    } else {
      src.hidden = true;
      src.textContent = '';
    }
  }

  const setSlider = (id, valueId, value, formatter) => {
    const s = document.getElementById(id);
    const lbl = document.getElementById(valueId);
    if (s) s.value = String(value);
    if (lbl) lbl.textContent = formatter(value);
  };
  setSlider('note-ctx-vibrato-depth', 'note-ctx-vibrato-depth-value', v.depth, x => `${x}¢`);
  setSlider('note-ctx-vibrato-rate', 'note-ctx-vibrato-rate-value', v.rate, x => `${(+x).toFixed(1)}Hz`);
  setSlider('note-ctx-vibrato-start', 'note-ctx-vibrato-start-value', v.start * 100, x => `${Math.round(x)}%`);
  setSlider('note-ctx-vibrato-length', 'note-ctx-vibrato-length-value', v.length * 100, x => `${Math.round(x)}%`);
  setSlider('note-ctx-vibrato-fadein', 'note-ctx-vibrato-fadein-value', v.fadeIn * 100, x => `${Math.round(x)}%`);

  // Fade params
  setSlider('note-ctx-fade-in', 'note-ctx-fade-in-value', note.fadeIn ?? 0, x => `${Math.round(x)}ms`);
  setSlider('note-ctx-fade-out', 'note-ctx-fade-out-value', note.fadeOut ?? 0, x => `${Math.round(x)}ms`);

  // Target info
  const info = document.getElementById('note-ctx-target-info');
  if (info) {
    const count = _getCtxNoteIds().length;
    info.textContent = count === 1
      ? t('fragment.noteCtxTargetSingle')
      : t('fragment.noteCtxTargetMulti', { count });
  }
}

function showNoteContextMenu(x, y, noteId) {
  const menu = document.getElementById('note-context-menu');
  if (!menu) return;
  const selectedNoteIds = getSelectedNoteIds();
  // 如果右键的 note 已在选中集合中，菜单作用于全部选中；否则只作用于该 note
  let noteIds;
  if (selectedNoteIds.has(noteId)) {
    noteIds = [...selectedNoteIds];
  } else {
    selectedNoteIds.clear();
    selectedNoteIds.add(noteId);
    noteIds = [noteId];
  }
  _noteCtxState = { noteIds };
  _noteCtxSnapshotBefore = null;

  _syncNoteCtxMenuFromNotes();

  // 显隐"汉字设置"按钮：仅当右键单个 note 且该 note 是汉字/假名分组时才显示。
  // 多选时不显示（汉字操作是单 note 行为）。
  const kanjiBtn = document.getElementById('note-ctx-kanji');
  if (kanjiBtn) {
    let showKanji = false;
    if (noteIds.length === 1) {
      const note = getNoteById(noteIds[0]);
      if (note) {
        const group = findGroupByNoteId(note.id, getKanjiGroups());
        if (group || isSingleKanji(note.lyric)) {
          showKanji = true;
        }
      }
    }
    kanjiBtn.style.display = showKanji ? '' : 'none';
  }

  // 计算菜单位置，避免溢出窗口
  menu.style.visibility = 'hidden';
  menu.style.display = 'flex';
  const measured = menu.getBoundingClientRect();
  const w = measured.width;
  const h = measured.height;
  menu.style.visibility = '';
  let mx = x;
  let my = y;
  if (mx + w > window.innerWidth - 4) mx = Math.max(4, window.innerWidth - w - 4);
  if (my + h > window.innerHeight - 4) my = Math.max(4, window.innerHeight - h - 4);
  menu.style.left = `${mx}px`;
  menu.style.top = `${my}px`;
  menu.setAttribute('aria-hidden', 'false');
  render();
}

function hideNoteContextMenu() {
  const menu = document.getElementById('note-context-menu');
  if (menu) {
    menu.style.display = 'none';
    menu.setAttribute('aria-hidden', 'true');
  }
  // 兜底：若用户拖动滑块后（input 事件已改值但 change 事件尚未触发）直接点击
  // 菜单外关闭，主动提交一次 history entry，避免改动丢失 undo 入口。
  if (_noteCtxSnapshotBefore) {
    _commitCtxHistory();
  }
  _noteCtxState = null;
  _noteCtxSnapshotBefore = null;
  render();
}

/**
 * 对所有目标 note 应用变化。commitHistory=true 时推入一次 undo/redo entry。
 * modifier(note) 在每个 note 上原地修改 vibrato/fadeIn/fadeOut。
 */
function _applyToCtxNotes(modifier, commitHistory) {
  const ids = _getCtxNoteIds();
  if (ids.length === 0) return;
  if (commitHistory) {
    _noteCtxSnapshotBefore = _snapshotNoteEffects(ids);
  }
  for (const id of ids) {
    const n = getNoteById(id);
    if (!n) continue;
    modifier(n);
  }
  // 同步缓存：颤音影响 F0，需要重算 pitchCurve cache
  invalidatePitchCurveCache();
  _syncNoteCtxMenuFromNotes();
  render();
  scheduleAutoSave();
  if (commitHistory && _noteCtxSnapshotBefore) {
    const before = _noteCtxSnapshotBefore;
    const after = _snapshotNoteEffects(ids);
    history.push({
      undo() { _restoreNoteEffects(before); invalidatePitchCurveCache(); render(); scheduleAutoSave(); },
      redo() { _restoreNoteEffects(after); invalidatePitchCurveCache(); render(); scheduleAutoSave(); },
    });
    _noteCtxSnapshotBefore = _snapshotNoteEffects(ids);
  }
}

function _ensureCtxSnapshot() {
  if (!_noteCtxSnapshotBefore) {
    _noteCtxSnapshotBefore = _snapshotNoteEffects(_getCtxNoteIds());
  }
}

function _commitCtxHistory() {
  if (!_noteCtxSnapshotBefore) return;
  const before = _noteCtxSnapshotBefore;
  const after = _snapshotNoteEffects(_getCtxNoteIds());
  history.push({
    undo() { _restoreNoteEffects(before); invalidatePitchCurveCache(); render(); scheduleAutoSave(); },
    redo() { _restoreNoteEffects(after); invalidatePitchCurveCache(); render(); scheduleAutoSave(); },
  });
  _noteCtxSnapshotBefore = _snapshotNoteEffects(_getCtxNoteIds());
}

function _setupNoteContextMenuListeners() {
  const menu = document.getElementById('note-context-menu');
  if (!menu) return;

  // ---- Vibrato toggle ----
  const toggle = document.getElementById('note-ctx-vibrato-toggle');
  if (toggle) {
    toggle.addEventListener('change', () => {
      const enabled = toggle.checked;
      _applyToCtxNotes((n) => {
        // 关掉也是一次显式决定：钉成手动，否则自动层下一帧又会把它打开
        const v = _pinManualVibrato(n);
        v.enabled = enabled;
      }, true);
    });
  }

  // ---- Vibrato sliders (input=live, change=commit history) ----
  const vibSliders = [
    { id: 'note-ctx-vibrato-depth', valId: 'note-ctx-vibrato-depth-value',
      get: v => v.depth, set: (v, x) => { v.depth = Math.max(0, Math.min(200, x)); },
      fromSlider: x => parseInt(x, 10), format: x => `${x}¢` },
    { id: 'note-ctx-vibrato-rate', valId: 'note-ctx-vibrato-rate-value',
      get: v => v.rate, set: (v, x) => { v.rate = Math.max(2, Math.min(10, x)); },
      fromSlider: x => parseFloat(x), format: x => `${(+x).toFixed(1)}Hz` },
    { id: 'note-ctx-vibrato-start', valId: 'note-ctx-vibrato-start-value',
      get: v => v.start * 100, set: (v, x) => { v.start = Math.max(0, Math.min(0.8, x / 100)); },
      fromSlider: x => parseInt(x, 10), format: x => `${Math.round(x)}%` },
    { id: 'note-ctx-vibrato-length', valId: 'note-ctx-vibrato-length-value',
      get: v => v.length * 100, set: (v, x) => { v.length = Math.max(0.2, Math.min(1, x / 100)); },
      fromSlider: x => parseInt(x, 10), format: x => `${Math.round(x)}%` },
    { id: 'note-ctx-vibrato-fadein', valId: 'note-ctx-vibrato-fadein-value',
      get: v => v.fadeIn * 100, set: (v, x) => { v.fadeIn = Math.max(0, Math.min(1, x / 100)); },
      fromSlider: x => parseInt(x, 10), format: x => `${Math.round(x)}%` },
  ];
  for (const spec of vibSliders) {
    const slider = document.getElementById(spec.id);
    const lbl = document.getElementById(spec.valId);
    if (!slider) continue;
    slider.addEventListener('input', () => {
      const x = spec.fromSlider(slider.value);
      if (lbl) lbl.textContent = spec.format(x);
      _ensureCtxSnapshot();
      _applyToCtxNotes((n) => {
        const v = _pinManualVibrato(n);
        spec.set(v, x);
      }, false);
    });
    slider.addEventListener('change', () => {
      _commitCtxHistory();
    });
  }

  // ---- Fade sliders ----
  const fadeSliders = [
    { id: 'note-ctx-fade-in', valId: 'note-ctx-fade-in-value',
      set: (n, x) => { n.fadeIn = Math.max(0, Math.min(500, x)); },
      fromSlider: x => parseInt(x, 10), format: x => `${Math.round(x)}ms` },
    { id: 'note-ctx-fade-out', valId: 'note-ctx-fade-out-value',
      set: (n, x) => { n.fadeOut = Math.max(0, Math.min(500, x)); },
      fromSlider: x => parseInt(x, 10), format: x => `${Math.round(x)}ms` },
  ];
  for (const spec of fadeSliders) {
    const slider = document.getElementById(spec.id);
    const lbl = document.getElementById(spec.valId);
    if (!slider) continue;
    slider.addEventListener('input', () => {
      const x = spec.fromSlider(slider.value);
      if (lbl) lbl.textContent = spec.format(x);
      _ensureCtxSnapshot();
      _applyToCtxNotes((n) => { spec.set(n, x); }, false);
    });
    slider.addEventListener('change', () => {
      _commitCtxHistory();
    });
  }

  // ---- Vibrato presets ----
  const vibPresets = menu.querySelectorAll('.note-ctx-preset[data-preset^="vibrato-"]');
  vibPresets.forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-preset');
      const preset = VIBRATO_PRESETS[key];
      if (!preset) return;
      _applyToCtxNotes((n) => {
        const v = _pinManualVibrato(n);
        Object.assign(v, deepClone(preset));
        v.source = 'manual';
      }, true);
    });
  });

  // ---- Fade presets ----
  const fadePresetBtns = menu.querySelectorAll('.note-ctx-preset[data-preset^="fade-"]');
  fadePresetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-preset');
      const preset = FADE_PRESETS[key];
      if (!preset) return;
      _applyToCtxNotes((n) => {
        n.fadeIn = preset.fadeIn;
        n.fadeOut = preset.fadeOut;
      }, true);
    });
  });

  // ---- Clear button ----
  const clearBtn = document.getElementById('note-ctx-clear');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      _applyToCtxNotes((n) => {
        ensureVibrato(n);
        n.vibrato.enabled = false;
        // 清除 = 回到自动层（若 auto 开着，这个音重新由自动曲线决定颤音）；
        // 想彻底不颤请用上面的开关关掉 —— 那会钉成手动。
        delete n.vibrato.source;
        n.fadeIn = 0;
        n.fadeOut = 0;
      }, true);
      hideNoteContextMenu();
    });
  }

  // ---- Kanji settings button (single kanji/kana note) ----
  // 打开已有的 kanji context menu 复用其逻辑（设为中文 / 设为日语）。
  const kanjiBtn = document.getElementById('note-ctx-kanji');
  if (kanjiBtn) {
    kanjiBtn.addEventListener('click', () => {
      const ids = _getCtxNoteIds();
      if (ids.length !== 1) return;
      const note = getNoteById(ids[0]);
      if (!note) return;
      const group = findGroupByNoteId(note.id, getKanjiGroups());
      // 关闭 note 菜单，再打开 kanji 菜单（避免两个菜单重叠）
      const rect = menu.getBoundingClientRect();
      hideNoteContextMenu();
      if (group) {
        showKanjiContextMenu(rect.left, rect.top, group.id, note.id, null);
      } else if (isSingleKanji(note.lyric)) {
        showKanjiContextMenu(rect.left, rect.top, null, null, note.id);
      }
    });
  }

  // Click outside closes
  document.addEventListener('mousedown', (e) => {
    if (!_noteCtxState) return;
    if (menu.contains(e.target)) return;
    hideNoteContextMenu();
  }, true);

  menu.addEventListener('contextmenu', (e) => e.preventDefault());

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && _noteCtxState) {
      hideNoteContextMenu();
    }
  });

  window.addEventListener('blur', () => {
    if (_noteCtxState) hideNoteContextMenu();
  });
}

function finalizeDragOperation() {
  const dragOperation = getDragOperation();
  if (!dragOperation) return;
  // 拖拽可能就地修改了 notes（move/resize/add/delete），失效 inactive/oob 缓存
  bumpNotesVersion();

  switch (dragOperation.type) {
    case 'noteAdd': {
      const notes = getNotes();
      const note = getNoteById(dragOperation.noteId);
      if (note) {
        const noteClone = { ...note };
        history.push({
          undo() {
            const idx = notes.findIndex(n => n.id === noteClone.id);
            if (idx !== -1) notes.splice(idx, 1);
            getSelectedNoteIds().delete(noteClone.id);
          },
          redo() {
            notes.push({ ...noteClone });
            getSelectedNoteIds().clear();
            getSelectedNoteIds().add(noteClone.id);
          }
        });
      }
      break;
    }
    case 'notesDelete': {
      if (dragOperation.deletedNotes && dragOperation.deletedNotes.length > 0) {
        const deletedNotes = dragOperation.deletedNotes;
        const deletedIndices = dragOperation.deletedIndices;
        history.push({
          undo() {
            const notes = getNotes();
            for (let i = 0; i < deletedNotes.length; i++) {
              notes.splice(deletedIndices[i], 0, { ...deletedNotes[i] });
            }
            setSelectedNoteIds(new Set(deletedNotes.map(n => n.id)));
          },
          redo() {
            const notes = getNotes();
            for (const dn of deletedNotes) {
              const idx = notes.findIndex(n => n.id === dn.id);
              if (idx !== -1) notes.splice(idx, 1);
            }
            getSelectedNoteIds().clear();
          }
        });
      }
      break;
    }
    case 'pitchBakedCreate':
    case 'pitchBakedMove': {
      // 派生段是手动资产，拖动/创建都要能撤销。只有真的发生位移才入栈
      // （单纯点一下自动曲线 = 无变化，不该占用一次撤销）。
      const snapshotBefore = getPitchCurveSnapshotBeforeDrag();
      if (snapshotBefore && dragOperation && dragOperation.moved) {
        const oldSnapshot = snapshotBefore;
        const newSnapshot = clonePitchCurveState();
        history.push({
          undo() { applyPitchCurveSnapshot(oldSnapshot); },
          redo() { applyPitchCurveSnapshot(newSnapshot); },
        });
      }
      break;
    }
    case 'anchorsDelete': {
      const snapshotBefore = getPitchCurveSnapshotBeforeDrag();
      if (snapshotBefore) {
        const oldSnapshot = snapshotBefore;
        const newSnapshot = clonePitchCurveState();
        history.push({
          undo() { applyPitchCurveSnapshot(oldSnapshot); },
          redo() { applyPitchCurveSnapshot(newSnapshot); }
        });
      }
      break;
    }
    case 'notesMove': {
      if (dragOperation.moveData && dragOperation.moveData.length > 0) {
        const moveData = dragOperation.moveData;
        history.push({
          undo() {
            for (const md of moveData) {
              const n = getNoteById(md.noteId);
              if (n) { n.start = md.oldStart; n.pitch = md.oldPitch; }
            }
          },
          redo() {
            for (const md of moveData) {
              const n = getNoteById(md.noteId);
              if (n) { n.start = md.newStart; n.pitch = md.newPitch; }
            }
          }
        });
      }
      break;
    }
    case 'noteMove': {
      const note = getNoteById(dragOperation.noteId);
      if (note && (note.start !== dragOperation.oldStart || note.pitch !== dragOperation.oldPitch)) {
        const newStart = note.start;
        const newPitch = note.pitch;
        const noteId = dragOperation.noteId;
        const oldStart = dragOperation.oldStart;
        const oldPitch = dragOperation.oldPitch;
        history.push({
          undo() {
            const n = getNoteById(noteId);
            if (n) { n.start = oldStart; n.pitch = oldPitch; }
          },
          redo() {
            const n = getNoteById(noteId);
            if (n) { n.start = newStart; n.pitch = newPitch; }
          }
        });
      }
      break;
    }
    case 'noteResize': {
      const note = getNoteById(dragOperation.noteId);
      if (note && note.duration !== dragOperation.oldDuration) {
        const newDuration = note.duration;
        const noteId = dragOperation.noteId;
        const oldDuration = dragOperation.oldDuration;
        history.push({
          undo() {
            const n = getNoteById(noteId);
            if (n) { n.duration = oldDuration; }
          },
          redo() {
            const n = getNoteById(noteId);
            if (n) { n.duration = newDuration; }
          }
        });
      }
      break;
    }
    case 'pitchAnchorMove':
    case 'pitchAnchorsMove':
    case 'pitchAnchorAdd': {
      const snapshotBefore = getPitchCurveSnapshotBeforeDrag();
      if (snapshotBefore) {
        const oldSnapshot = snapshotBefore;
        const newSnapshot = clonePitchCurveState();
        history.push({
          undo() { applyPitchCurveSnapshot(oldSnapshot); },
          redo() { applyPitchCurveSnapshot(newSnapshot); }
        });
      }
      break;
    }
    case 'pitchBrush': {
      const snapshotBefore = getPitchCurveSnapshotBeforeDrag();
      if (snapshotBefore) {
        const oldSnapshot = snapshotBefore;
        const newSnapshot = clonePitchCurveState();
        history.push({
          undo() { applyPitchCurveSnapshot(oldSnapshot); },
          redo() { applyPitchCurveSnapshot(newSnapshot); }
        });
      }
      break;
    }
    case 'envelopeKeyframeMove':
    case 'envelopeKeyframeAdd': {
      const snapshotBefore = getEnvelopeSnapshotBeforeDrag();
      if (snapshotBefore) {
        const envKey = dragOperation.envKey;
        const oldSnapshot = snapshotBefore;
        const newSnapshot = cloneEnvelopeState(envKey);
        history.push({
          undo() { applyEnvelopeSnapshot(envKey, oldSnapshot); },
          redo() { applyEnvelopeSnapshot(envKey, newSnapshot); }
        });
      }
      break;
    }
  }

  setDragOperation(null);
  setPitchCurveSnapshotBeforeDrag(null);
  setEnvelopeSnapshotBeforeDrag(null);
}

function finalizeBoxSelection() {
  const boxSelectStart = getBoxSelectStart();
  const boxSelectEnd = getBoxSelectEnd();
  const x1 = Math.min(boxSelectStart.x, boxSelectEnd.x);
  const y1 = Math.min(boxSelectStart.y, boxSelectEnd.y);
  const x2 = Math.max(boxSelectStart.x, boxSelectEnd.x);
  const y2 = Math.max(boxSelectStart.y, boxSelectEnd.y);

  if (x2 - x1 < 3 && y2 - y1 < 3) return;

  const pitchCurve = getPitchCurve();
  const selectedAnchorIndices = getSelectedAnchorIndices();
  const selectedNoteIds = getSelectedNoteIds();
  const notes = getNotes();

  if (getCurrentParamMode() === 'Pitch' && pitchCurve.enabled) {
    for (let i = 0; i < pitchCurve.anchorPoints.length; i++) {
      const ap = pitchCurve.anchorPoints[i];
      const px = timeToX(ap.time);
      const py = pitchToY(ap.pitch);
      if (px >= x1 && px <= x2 && py >= y1 && py <= y2) {
        selectedAnchorIndices.add(i);
      }
    }
  }

  for (const note of notes) {
    const nx = timeToX(note.start);
    const ny = pitchToY(note.pitch);
    const nw = note.duration * BEAT_WIDTH * getZoomX();
    const nh = NOTE_HEIGHT;
    if (nx < x2 && nx + nw > x1 && ny < y2 && ny + nh > y1) {
      selectedNoteIds.add(note.id);
    }
  }
}

function handlePitchMouseDown(e, pos) {
  setPitchCurveSnapshotBeforeDrag(clonePitchCurveState());
  if (e.shiftKey) {
    setIsBrushDrawing(true);
    const time = xToTime(pos.x);
    const pitch = yToPitchContinuous(pos.y);
    setCurrentBrushStroke({
      points: [{ time: Math.max(0, time), pitch: Math.max(0, Math.min(127, pitch)) }],
    });
    setDragMode('pitch-brush');
    setDragOperation({ type: 'pitchBrush' });
  } else if (e.button === 1) {
    setIsBoxSelecting(true);
    setBoxSelectStart({ x: pos.x, y: pos.y });
    setBoxSelectEnd({ x: pos.x, y: pos.y });
    if (!e.shiftKey && !e.ctrlKey) {
      getSelectedNoteIds().clear();
      getSelectedAnchorIndices().clear();
    }
  } else {
    const anchorIdx = findAnchorPointAt(pos.x, pos.y);
    const selectedAnchorIndices = getSelectedAnchorIndices();
    const pitchCurve = getPitchCurve();
    if (anchorIdx >= 0) {
      if (e.ctrlKey || e.metaKey) {
        if (selectedAnchorIndices.has(anchorIdx)) {
          selectedAnchorIndices.delete(anchorIdx);
        } else {
          selectedAnchorIndices.add(anchorIdx);
        }
      } else if (e.shiftKey) {
        selectedAnchorIndices.add(anchorIdx);
      } else {
        if (!selectedAnchorIndices.has(anchorIdx)) {
          selectedAnchorIndices.clear();
          selectedAnchorIndices.add(anchorIdx);
        }
      }
      setPitchDragAnchorIdx(anchorIdx);
      setActiveAnchorIdx(anchorIdx); // 按压反馈
      setPitchDragStartTime(pitchCurve.anchorPoints[anchorIdx].time);
      setPitchDragStartValue(pitchCurve.anchorPoints[anchorIdx].pitch);
      getPitchDragAnchorStarts().clear();
      for (const idx of selectedAnchorIndices) {
        const ap = pitchCurve.anchorPoints[idx];
        if (ap) getPitchDragAnchorStarts().set(idx, { time: ap.time, pitch: ap.pitch });
      }
      setDragStartX(pos.x);
      setDragStartY(pos.y);
      setDragStartMouseTime(xToTime(pos.x));
      setDragStartMousePitch(yToPitchContinuous(pos.y));
      setDragMode('pitch-anchor');
      setDragOperation({ type: selectedAnchorIndices.size > 1 ? 'pitchAnchorsMove' : 'pitchAnchorMove' });
    } else {
      // ---- 拖动自动曲线 = 派生一份手动副本（设计方案 §3.3）----
      // 只在命中自动曲线、且该时刻不在手动作用域内时触发；
      // Ctrl/Cmd+点击 强制走"新建锚点"，给不想派生的情况留出口。
      const autoHit = (e.ctrlKey || e.metaKey) ? null : hitAutoCurveAt(pos.x, pos.y);
      if (autoHit) {
        const seg = createBakedSegmentAt(autoHit.time);
        if (seg) {
          if (!Array.isArray(pitchCurve.bakedSegments)) pitchCurve.bakedSegments = [];
          pitchCurve.bakedSegments.push(seg);
          invalidatePitchCurveCache();
          selectedAnchorIndices.clear();
          setDragMode('pitch-baked');
          setDragOperation({
            type: 'pitchBakedCreate',
            segmentId: seg.id,
            startPitch: autoHit.pitch,
            basePitches: seg.points.map((p) => p.pitch),
            moved: false,
          });
          setDragStartX(pos.x);
          setDragStartY(pos.y);
          setDragStartMouseTime(xToTime(pos.x));
          setDragStartMousePitch(yToPitchContinuous(pos.y));
          scheduleAutoSave();
          render();
          return;
        }
      }
      selectedAnchorIndices.clear();
      const time = xToTime(pos.x);
      const pitch = yToPitchContinuous(pos.y);
      const clampedPitch = Math.max(0, Math.min(127, pitch));
      pitchCurve.anchorPoints.push({
        time: Math.max(0, time),
        pitch: clampedPitch,
        smoothness: getBrushSmoothing(),
      });
      invalidatePitchCurveCache();
      setPitchDragAnchorIdx(pitchCurve.anchorPoints.length - 1);
      setActiveAnchorIdx(getPitchDragAnchorIdx()); // 按压反馈
      selectedAnchorIndices.add(getPitchDragAnchorIdx());
      setPitchDragStartTime(time);
      setPitchDragStartValue(clampedPitch);
      setDragStartX(pos.x);
      setDragStartY(pos.y);
      setDragStartMouseTime(xToTime(pos.x));
      setDragStartMousePitch(yToPitchContinuous(pos.y));
      setDragMode('pitch-anchor');
      setDragOperation({ type: 'pitchAnchorAdd' });
      scheduleAutoSave();
    }
  }
  render();
}

function handlePhonemeMouseDown(e, pos) {
  const areaTop = _getParamCurveAreaTop();
  const areaBottom = _getParamCurveAreaBottom();
  // 布局由渲染层给出：面板里宿主音素条与外部音素带各占一段，
  // 点在外部带上（pos.y > barBottom）不进入任何编辑路径 —— 那块是只读的。
  const { barTop, barBottom } = getPhonemeBarLayout(areaTop, areaBottom);
  const barHeight = barBottom - barTop;
  const notes = getNotes();

  for (const note of notes) {
    const noteStartX = timeToX(note.start);
    const noteEndX = timeToX(note.start + note.duration);
    const noteWidth = noteEndX - noteStartX;
    if (noteWidth < 4) continue;
    if (pos.x < noteStartX - 4 || pos.x > noteEndX + 4) continue;
    if (pos.y < barTop || pos.y > barBottom) continue;

    const adjustments = getPhonemeAdjustments(note);
    if (!adjustments || adjustments.length === 0) continue;

    const boundaries = [];
    let bx = noteStartX;
    for (let i = 0; i < adjustments.length - 1; i++) {
      bx += noteWidth * adjustments[i].durationRatio;
      boundaries.push({ x: bx, index: i + 1 });
    }

    const BOUNDARY_ZONE = 10;
    for (const bnd of boundaries) {
      if (Math.abs(pos.x - bnd.x) < BOUNDARY_ZONE) {
        setSelectedPhonemeNoteId(note.id);
        setSelectedPhonemeIndex(bnd.index);
        // 用户开始拖拽音素边界，显式提交 adjustments 到 note，
        // 标记为"已自定义"，使后续 MouseMove/渲染读到同一份数据。
        note.phonemeAdjustments = adjustments;
        setPhonemeDragState({
          noteId: note.id,
          phonemeIndex: bnd.index,
          type: 'boundary',
          startX: pos.x,
          origRatioL: adjustments[bnd.index - 1].durationRatio,
          origRatioR: adjustments[bnd.index].durationRatio,
        });
        getSelectedNoteIds().clear();
        getSelectedNoteIds().add(note.id);
        render();
        return;
      }
    }

    let x = noteStartX;
    for (let i = 0; i < adjustments.length; i++) {
      const adj = adjustments[i];
      const phWidth = noteWidth * adj.durationRatio;
      const boundaryX = x + phWidth;

      if (pos.x >= x && pos.x < boundaryX) {
        setSelectedPhonemeNoteId(note.id);
        setSelectedPhonemeIndex(i);
        // 用户即将与该音素交互（锁定/音量拖拽），显式提交 adjustments，
        // 确保后续修改持久化到 note 上，渲染与 MouseMove 读到同一份数据。
        note.phonemeAdjustments = adjustments;
        if (e.button === 2) {
          adj.locked = !adj.locked;
          if (!adjustments.some(a => a.locked)) adjustments[0].locked = true;
          scheduleAutoSave();
          render();
          return;
        }

        const pts = adj.volumePoints || [];
        let closestIdx = -1;
        let closestDist = Infinity;
        for (let p = 0; p < pts.length; p++) {
          const px = x + pts[p].t * phWidth;
          const py = barTop + (1 - pts[p].v) * barHeight;
          const dist = Math.hypot(pos.x - px, pos.y - py);
          if (dist < closestDist && dist < 12) {
            closestDist = dist;
            closestIdx = p;
          }
        }

        if (closestIdx >= 0) {
          setPhonemeDragState({
            noteId: note.id,
            phonemeIndex: i,
            type: 'volume-point',
            pointIndex: closestIdx,
            startX: pos.x,
            startY: pos.y,
            origT: pts[closestIdx].t,
            origV: pts[closestIdx].v,
          });
        } else {
          setPhonemeDragState({
            noteId: note.id,
            phonemeIndex: i,
            type: 'volume-curve',
            startX: pos.x,
            startY: pos.y,
            origPoints: pts.map(p => ({ ...p })),
          });
        }
        getSelectedNoteIds().clear();
        getSelectedNoteIds().add(note.id);
        render();
        return;
      }
      x = boundaryX;
    }
  }
  // 点到面板空白（含只读的外部音素带）＝取消音素选中。清除后必须重绘：
  // 原先只改状态不刷新，高亮要等到下一次偶然重绘才消失，看起来像"点不掉"。
  const hadSelection = getSelectedPhonemeNoteId() !== null;
  setSelectedPhonemeNoteId(null);
  setSelectedPhonemeIndex(-1);
  if (hadSelection) render();
}

function handlePhonemeMouseMove(pos) {
  const phonemeDragState = getPhonemeDragState();
  if (!phonemeDragState) return;

  const note = getNoteById(phonemeDragState.noteId);
  if (!note) { setPhonemeDragState(null); return; }

  const adjustments = getPhonemeAdjustments(note);
  const noteWidth = timeToX(note.start + note.duration) - timeToX(note.start);

  if (phonemeDragState.type === 'boundary') {
    const dx = pos.x - phonemeDragState.startX;
    const dRatio = dx / noteWidth;
    const i = phonemeDragState.phonemeIndex;
    const newL = Math.max(0.05, phonemeDragState.origRatioL + dRatio);
    const newR = Math.max(0.05, phonemeDragState.origRatioR - dRatio);
    adjustments[i - 1].durationRatio = newL;
    adjustments[i].durationRatio = newR;
    render();
  } else if (phonemeDragState.type === 'volume-point') {
    const adj = adjustments[phonemeDragState.phonemeIndex];
    const pts = adj.volumePoints;
    const pi = phonemeDragState.pointIndex;
    const areaTop = _getParamCurveAreaTop();
    const { barTop, barBottom } = getPhonemeBarLayout(areaTop, _getParamCurveAreaBottom());
    const barHeight = barBottom - barTop;
    const newV = Math.max(0, Math.min(1, 1 - (pos.y - barTop) / barHeight));
    pts[pi].v = newV;
    if (pi > 0 && pi < pts.length - 1) {
      const phStartX = timeToX(note.start) + noteWidth * getPhonemeStartX(adj, adjustments, note.start, note.duration);
      const phWidth = noteWidth * adj.durationRatio;
      const newT = Math.max(pts[pi - 1].t + 0.01, Math.min(pts[pi + 1].t - 0.01, (pos.x - phStartX) / phWidth));
      pts[pi].t = newT;
    }
    render();
  } else if (phonemeDragState.type === 'volume-curve') {
    const adj = adjustments[phonemeDragState.phonemeIndex];
    const dy = phonemeDragState.startY - pos.y;
    const areaTop = _getParamCurveAreaTop();
    const { barTop, barBottom } = getPhonemeBarLayout(areaTop, _getParamCurveAreaBottom());
    const barHeight = barBottom - barTop;
    const dVol = dy / barHeight;
    for (let p = 0; p < adj.volumePoints.length; p++) {
      adj.volumePoints[p].v = Math.max(0, Math.min(1, phonemeDragState.origPoints[p].v + dVol));
    }
    render();
  }
}

function handlePhonemeMouseUp() {
  const phonemeDragState = getPhonemeDragState();
  if (phonemeDragState) {
    const note = getNoteById(phonemeDragState.noteId);
    if (note) {
      normalizePhonemeRatios(getPhonemeAdjustments(note));
      note.phonemeAdjustments = getPhonemeAdjustments(note);
      scheduleAutoSave();
    }
    setPhonemeDragState(null);
    render();
  }
}

function handleParamEnvelopeMouseDown(pos) {
  const panelMode = getParamPanelMode();
  const envKey = panelMode === 'VOL' ? 'volume' : 'pan';
  const envelopes = getEnvelopes();
  const envelope = envelopes[envKey];
  if (!envelope) return;

  setEnvelopeSnapshotBeforeDrag(cloneEnvelopeState(envKey));

  for (let i = 0; i < envelope.keyframes.length; i++) {
    const kf = envelope.keyframes[i];
    const px = timeToX(kf.time);
    const py = _valueToParamY(kf.value);
    const dist = Math.sqrt((pos.x - px) ** 2 + (pos.y - py) ** 2);
    if (dist <= 8) {
      setParamEnvelopeDrag({ envKey, index: i, startX: pos.x, startY: pos.y, origTime: kf.time, origValue: kf.value });
      setDragMode('param-envelope');
      setDragOperation({ type: 'envelopeKeyframeMove', envKey });
      return;
    }
  }

  const time = xToTime(pos.x);
  const { min, max } = _getParamCurveYRange();
  const value = min + (1 - (pos.y - _getParamCurveAreaTop()) / PARAM_CURVE_HEIGHT) * (max - min);
  const clampedValue = Math.max(min, Math.min(max, value));
  envelope.keyframes.push({ time: Math.max(0, time), value: clampedValue, smoothness: 30 });
  envelope.keyframes.sort((a, b) => a.time - b.time);
  setDragOperation({ type: 'envelopeKeyframeAdd', envKey });
  render();
  scheduleAutoSave();
}

// ==================== 音色 / 后处理曲线交互 ====================
// 每个参数一条独立曲线（量纲不同），因此所有交互都作用在"当前激活参数"的曲线上。
//   左键点击空白 → 新增锚点；左键拖动 → 改时间（水平）+ 改数值（垂直）
//   右键按住拖动 → 水平调强度 / 垂直调平滑（与音高曲线同一套手感）
//   Shift+右键 / Delete → 删除锚点

function _getTimbreAnchors() {
  return getTimbreKeyframes(getActiveTimbreParam());
}

function _findTimbreAnchorAt(pos) {
  const anchors = _getTimbreAnchors();
  for (let i = 0; i < anchors.length; i++) {
    const px = timeToX(anchors[i].time);
    const py = _valueToParamY(anchors[i].value);
    if (Math.hypot(pos.x - px, pos.y - py) <= 8) return i;
  }
  return -1;
}

function _timbreCurveSnapshot() {
  return snapshotAnchors(_getTimbreAnchors());
}

function _applyTimbreSnapshot(paramId, snapshot) {
  const curve = getPostprocessCurves()[paramId];
  if (!curve) return;
  curve.keyframes = (snapshot || []).map((a) => ({ ...a }));
  invalidateTimbreCache();
  // 撤销/重做改的是曲线本身：检查器读数必须跟着回到新状态，
  // 否则滑块还停在旧的锚点值上（"面板和曲线对不上"）。
  syncTimbreParamValue(paramId);
  // 必须自己重绘。此前依赖调用方（keydown 的 Ctrl+Z/Ctrl+Y）在 finally 里补
  // render()，一旦新增撤销按钮 / 右键菜单入口就会画面与实际数据不同步。
  // 与 _applyPostprocessSnapshot 保持一致。
  //
  // 注意：这里**不要**顺手收敛 getSelectedTimbreAnchors()。撤销会把曲线清空，
  // 若此时把选中索引一并删掉，随后重做就恢复不回选中态，检查器读数会停在
  // 默认值上（undo → redo 不再是可逆往返）。选中集合里的越界索引由
  // _selectedTimbreAnchorIndex 的 anchors[idx] 存在性判断兜底，不会崩。
  render();
}

function _deleteTimbreAnchor(anchorIdx) {
  const paramId = getActiveTimbreParam();
  const anchors = _getTimbreAnchors();
  if (!anchors || anchorIdx < 0 || anchorIdx >= anchors.length) return;
  const oldSnapshot = _timbreCurveSnapshot();
  anchors.splice(anchorIdx, 1);
  invalidateTimbreCache();
  const selected = getSelectedTimbreAnchors();
  selected.clear();
  const newSnapshot = _timbreCurveSnapshot();
  history.push({
    undo() { _applyTimbreSnapshot(paramId, oldSnapshot); },
    redo() { _applyTimbreSnapshot(paramId, newSnapshot); },
  });
  render();
  syncTimbreParamValue(paramId); // 删掉选中锚点后读数回落到默认值 / 曲线状态
  scheduleAutoSave();
}

function handleTimbreMouseDown(pos, e) {
  const paramId = getActiveTimbreParam();
  const def = POSTPROCESS_PARAMS[paramId];
  const anchors = _getTimbreAnchors();
  if (!def) return;

  setTimbreEnvelopeSnapshotBeforeDrag(_timbreCurveSnapshot());
  const idx = _findTimbreAnchorAt(pos);

  if (idx >= 0) {
    const selected = getSelectedTimbreAnchors();
    if (e && (e.ctrlKey || e.metaKey)) {
      if (selected.has(idx)) selected.delete(idx);
      else selected.add(idx);
    } else if (!selected.has(idx)) {
      selected.clear();
      selected.add(idx);
    }
    setTimbreDragAnchorIdx(idx);
    setTimbreDragStartTime(anchors[idx].time);
    setTimbreDragStartValue(anchors[idx].value);
    setDragStartX(pos.x);
    setDragStartY(pos.y);
    setDragMode('timbre-anchor');
    setDragOperation({ type: 'timbreAnchorMove', paramId, anchorIndex: idx });
    render();
    // 选中锚点 = 检查器改为编辑这个锚点，读数必须立刻切过去（否则滑块还停在默认值）。
    syncTimbreParamValue(paramId);
    return;
  }

  // 空白处：新增锚点（数值按当前 y 位置量化到该参数的取值步进）
  const time = Math.max(0, xToTime(pos.x));
  const value = quantizeParamValue(paramId, _paramYToValue(pos.y));
  anchors.push({ time, value, strength: 100, smoothness: 30 });
  invalidateTimbreCache();
  const newIdx = anchors.length - 1;
  const selected = getSelectedTimbreAnchors();
  selected.clear();
  selected.add(newIdx);
  setTimbreDragAnchorIdx(newIdx);
  setTimbreDragStartTime(time);
  setTimbreDragStartValue(value);
  setDragStartX(pos.x);
  setDragStartY(pos.y);
  setDragMode('timbre-anchor');
  setDragOperation({ type: 'timbreAnchorAdd', paramId, anchorIndex: newIdx });
  scheduleAutoSave();
  render();
  syncTimbreParamValue(paramId); // 新增锚点后读数 = 新锚点数值
}

function applyTimbreAnchorDrag(pos) {
  if (getDragMode() !== 'timbre-anchor') return false;
  const idx = getTimbreDragAnchorIdx();
  if (idx < 0) return false;
  const paramId = getActiveTimbreParam();
  const anchors = _getTimbreAnchors();
  const anchor = anchors[idx];
  if (!anchor) return false;

  const dxBeats = xToTime(pos.x) - xToTime(getDragStartX());
  anchor.time = Math.max(0, getTimbreDragStartTime() + dxBeats);
  const { min, max } = _getParamCurveYRange();
  const areaTop = _getParamCurveAreaTop();
  const areaHeight = Math.max(1, _getParamCurveAreaBottom() - areaTop);
  const dyValue = -((pos.y - getDragStartY()) / areaHeight) * (max - min);
  anchor.value = quantizeParamValue(paramId, getTimbreDragStartValue() + dyValue);
  invalidateTimbreCache();
  render();
  // 拖动锚点 = 改数值：检查器读数逐帧跟手（值没变时写同样的值，无副作用）
  syncTimbreParamValue(paramId);
  return true;
}

function applyTimbreStrengthDrag(pos) {
  if (getDragMode() !== 'timbre-strength') return false;
  const starts = getTimbreDragAnchorStarts();
  if (starts.size === 0) return false;
  const dx = pos.x - getDragStartX();
  const dy = pos.y - getDragStartY();
  if (!getPitchSmoothDragMoved() && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) {
    setPitchSmoothDragMoved(true);
  }
  if (!getPitchSmoothDragMoved()) return true;

  const anchors = _getTimbreAnchors();
  for (const [idx, start] of starts) {
    const anchor = anchors[idx];
    if (!anchor) continue;
    _applyStrengthSmoothness(anchor, start, dx, dy);
  }
  invalidateTimbreCache();
  const dragIdx = getTimbreDragAnchorIdx();
  _showStrengthDragHud(pos, anchors[dragIdx], _timbreHudTitle(dragIdx));
  render();
  return true;
}

function _timbreDragHasChange(startSnapshot) {
  if (!startSnapshot) return false;
  const anchors = _getTimbreAnchors();
  if (!anchors || anchors.length !== startSnapshot.length) return true;
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const s = startSnapshot[i];
    if (!s) return true;
    if (a.time !== s.time || a.value !== s.value ||
        (a.strength ?? 100) !== (s.strength ?? 100) ||
        (a.smoothness ?? 0) !== (s.smoothness ?? 0)) return true;
  }
  return false;
}

function _finalizeTimbreCurveDrag(commitHistory) {
  const paramId = getActiveTimbreParam();
  const startSnapshot = getTimbreEnvelopeSnapshotBeforeDrag();
  setDragMode(null);
  setDragOperation(null);
  setTimbreDragAnchorIdx(-1);
  getTimbreDragAnchorStarts().clear();
  setPitchSmoothDragMoved(false);
  setPitchSmoothDragRightClickPos(null);
  setAnchorDragHud(null);
  setTimbreEnvelopeSnapshotBeforeDrag(null);

  if (commitHistory && startSnapshot && _timbreDragHasChange(startSnapshot)) {
    const newSnapshot = _timbreCurveSnapshot();
    history.push({
      undo() { _applyTimbreSnapshot(paramId, startSnapshot); },
      redo() { _applyTimbreSnapshot(paramId, newSnapshot); },
    });
    scheduleAutoSave();
  }
  // 拖动结束：dragIdx 已清零，读数回到"选中锚点 / 默认值"。没有这一步时，
  // Ctrl+点选取消选中后拖动的锚点，松手瞬间面板会停在一个不再成立的值上。
  syncTimbreParamValue(paramId);
}

function lyricEditorValue(note) {
  return (note.isContinuation || note.isSlur || note.noteType === 3) ? '-' : (note.lyric || '');
}

function applyLyricEditorValue(note, value) {
  const text = String(value || '').trim();
  const continuation = text === '-';
  note.lyric = continuation ? '' : value;
  note.isContinuation = continuation;
  note.isSlur = continuation;
  note.noteType = continuation ? 3 : (text ? 2 : 1);
  note.phonemeAdjustments = null;
}

function startInlineEdit(note, hit) {
  const activeInlineInput = getActiveInlineInput();
  if (activeInlineInput) {
    if (activeInlineInput.parentElement) activeInlineInput.remove();
    setActiveInlineInput(null);
    setActiveInlineEditNote(null);
  }

  setActiveInlineEditNote(note);
  setLyricEditNoteId(note.id);
  setLyricEditOldValue(lyricEditorValue(note));

  const container = canvas.parentElement;
  const containerRect = container.getBoundingClientRect();
  const canvasRect = canvas.getBoundingClientRect();

  const offsetX = canvasRect.left - containerRect.left;
  const offsetY = canvasRect.top - containerRect.top;

  const inputX = offsetX + hit.nx + 2;
  const inputY = offsetY + hit.ny;
  const inputW = Math.max(40, hit.nw - 4);
  const inputH = hit.nh;

  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 256;
  input.value = lyricEditorValue(note);
  input.style.cssText = `
    position: absolute;
    left: ${inputX}px;
    top: ${inputY}px;
    width: ${inputW}px;
    height: ${inputH}px;
    background: var(--bg-input);
    border: 1px solid var(--accent);
    border-radius: 2px;
    color: var(--fg-primary);
    font-size: 11px;
    font-family: sans-serif;
    padding: 0 2px;
    outline: none;
    z-index: 1000;
    box-sizing: border-box;
  `;

  container.style.position = 'relative';
  container.appendChild(input);
  setActiveInlineInput(input);

  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });

  let finished = false;

  const finish = (save) => {
    if (finished) return;
    finished = true;

    if (save) {
      const newLyric = input.value;
      if (newLyric !== note.lyric) {
        const oldLyric = getLyricEditOldValue();
        const noteId = getLyricEditNoteId();
        const tokens = tokenizeLyric(newLyric);

        // Capture old lyrics BEFORE modifying any notes
        const notes = getNotes();
        const noteIdx = notes.findIndex(n => n.id === noteId);
        const oldLyrics = [{ id: noteId, lyric: oldLyric, isContinuation: note.isContinuation, isSlur: note.isSlur, noteType: note.noteType }];
        if (tokens.length > 1 && noteIdx !== -1) {
          for (let t = 1; t < tokens.length; t++) {
            const nextIdx = noteIdx + t;
            if (nextIdx < notes.length) {
              oldLyrics.push({ id: notes[nextIdx].id, lyric: lyricEditorValue(notes[nextIdx]), isContinuation: notes[nextIdx].isContinuation, isSlur: notes[nextIdx].isSlur, noteType: notes[nextIdx].noteType });
            }
          }
        }

        if (tokens.length <= 1) {
          applyLyricEditorValue(note, newLyric);
        } else {
          if (noteIdx !== -1) {
            applyLyricEditorValue(note, tokens[0]);
            for (let t = 1; t < tokens.length; t++) {
              const nextIdx = noteIdx + t;
              if (nextIdx < notes.length) {
                applyLyricEditorValue(notes[nextIdx], tokens[t]);
              }
            }
          } else {
            applyLyricEditorValue(note, newLyric);
          }
        }

        history.push({
          undo() {
            for (const old of oldLyrics) {
              const n = getNoteById(old.id);
              if (n) { n.lyric = old.lyric === '-' ? '' : old.lyric; n.isContinuation = !!old.isContinuation; n.isSlur = !!old.isSlur; n.noteType = old.noteType; n.phonemeAdjustments = null; }
            }
          },
          redo() {
            const n = getNoteById(noteId);
            if (n) applyLyricEditorValue(n, newLyric);
            if (tokens.length > 1 && noteIdx !== -1) {
              for (let t = 1; t < tokens.length; t++) {
                const nextIdx = noteIdx + t;
                if (nextIdx < notes.length) {
                  applyLyricEditorValue(notes[nextIdx], tokens[t]);
                }
              }
            }
          }
        });

        // Auto-detect kanji groups: if the fragment has kana, split any new
        // kanji notes into kana. Push a separate history entry so the user
        // can undo the auto-split independently from the lyric edit.
        const kanjiGroups = getKanjiGroups();
        const beforeNotes = deepClone(notes);
        const beforeGroups = deepClone(kanjiGroups);
        if (autoDetectKanjiGroups(notes, kanjiGroups, genNoteId)) {
          history.push({
            undo() {
              const curNotes = getNotes();
              const curGroups = getKanjiGroups();
              curNotes.length = 0;
              curNotes.push(...deepClone(beforeNotes));
              curGroups.length = 0;
              curGroups.push(...deepClone(beforeGroups));
              invalidateKanjiGroupIndex();
              render();
            },
            redo() {
              const curNotes = getNotes();
              const curGroups = getKanjiGroups();
              curNotes.length = 0;
              curNotes.push(...deepClone(notes));
              curGroups.length = 0;
              curGroups.push(...deepClone(kanjiGroups));
              invalidateKanjiGroupIndex();
              render();
            }
          });
        }
      }
    }
    if (input.parentElement) input.remove();
    setActiveInlineInput(null);
    setActiveInlineEditNote(null);
    render();
    if (save) { scheduleAutoSave(); resolvePhonemesFromPipeline(); }
  };

  input.addEventListener('mousedown', (e) => {
    e.stopPropagation();
  });

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });

  input.addEventListener('blur', () => {
    finish(true);
  });
}

export function setupEventListeners() {
  canvas.addEventListener('mousedown', (e) => {
    // mousedown 前布局可能已变化（inspector resize / param panel toggle / window resize），
    // 失效 rect 缓存以确保本次拖拽使用最新的 canvas 位置。
    _invalidateCanvasRect();
    const pos = getMousePos(e);

    if (e.button === 1) {
      e.preventDefault();
      setIsBoxSelecting(true);
      setBoxSelectStart({ x: pos.x, y: pos.y });
      setBoxSelectEnd({ x: pos.x, y: pos.y });
      if (!e.shiftKey && !e.ctrlKey) {
        getSelectedNoteIds().clear();
        getSelectedAnchorIndices().clear();
      }
      render();
      return;
    }

    // 左键点击播放头或 header 区域 → 拖拽设置播放起始位置
    if (e.button === 0) {
      const canvasH = canvas.clientHeight;
      // 1. 直接点击在现有 playhead 上
      const onPlayhead = findPlayheadAt(pos.x, pos.y, canvasH);
      // 2. 点击 header 区域（时间轴）→ 移动 playhead 到点击位置
      const onHeader = pos.y <= HEADER_HEIGHT;
      if (onPlayhead || onHeader) {
        const beats = xToTime(pos.x);
        const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
        const newStartTime = Math.max(0, (beats / bpm) * 60);
        setFragmentPlayStartPosition(newStartTime);
        // 无论是否播放中，统一进入 playhead 拖拽模式：
        // 旧实现播放中走 seekFragmentPlayback 且不设 dragMode —— mousemove 的
        // playhead 分支永不触发（按住拖动完全不跟手），且每次移动都完整
        // stop/restart 音频源（爆音/卡顿）。现对齐主页面时间轴交互：
        // mousedown 暂停并记住状态，拖拽期间只更新视觉，mouseup 一次性 seek。
        setDragMode('playhead');
        setFragmentPlayheadDragging(true);
        const wasPlaying = getFragmentIsPlaying();
        _wasPlayingBeforePlayheadDrag = wasPlaying;
        if (wasPlaying) {
          const cur = getCurrentSession();
          if (getFragmentIsSynthesizing() && cur && !cur.disposed && cur.kind === 'stream') {
            // 合成尚未结束：只停音频、保留合成 session 并记录 seek 位置。
            // 不能调用 stopFragmentPlayback()，它会 dispose 合成 session，
            // 导致 pendingSeek 丢失、finally 跳过清 synthesizing 而卡在 100%。
            cur.requestSeekDuringSynthesis(newStartTime);
          } else {
            stopFragmentPlayback();
          }
        }
        render();
        return;
      }
    }

    // 右键按下：在 Pitch 模式下点击锚点时进入 smoothness 拖拽模式；
    // 鼠标松开时若未发生明显位移则触发 context menu。
    if (e.button === 2) {
      hidePitchContextMenu();
      hideNoteContextMenu();
      const currentParamMode = getCurrentParamMode();
      const pitchCurve = getPitchCurve();
      if (currentParamMode === 'Pitch' && pitchCurve.enabled) {
        // 底部面板展开为 Phoneme 时，底部区域右键交给音素面板，避免误吞。
        if (!getParamPanelCollapsed() && getParamPanelMode() === 'Phoneme') {
          const areaTop = _getParamCurveAreaTop();
          if (pos.y >= areaTop) return;
        }
        // 音色 lane：底部区域的右键属于该 lane 的锚点强度拖拽，这里跳过音高锚点命中，
        // 但不能 return —— 否则下面的音色分支永远收不到事件。
        const inTimbreLane = !getParamPanelCollapsed() &&
          getParamPanelMode() === 'Timbre' && pos.y >= _getParamCurveAreaTop();
        const anchorIdx = inTimbreLane ? -1 : findAnchorPointAt(pos.x, pos.y);
        if (anchorIdx >= 0) {
          const selectedAnchorIndices = getSelectedAnchorIndices();
          if (!selectedAnchorIndices.has(anchorIdx)) {
            selectedAnchorIndices.clear();
            selectedAnchorIndices.add(anchorIdx);
          }
          const starts = new Map();
          for (const idx of selectedAnchorIndices) {
            const ap = pitchCurve.anchorPoints[idx];
            if (ap) starts.set(idx, { smoothness: ap.smoothness ?? 0, strength: ap.strength ?? 100 });
          }
          setPitchSmoothDragAnchorStarts(starts);
          setPitchSmoothDragMoved(false);
          setPitchSmoothDragRightClickPos({ x: e.clientX, y: e.clientY, canvasX: pos.x, canvasY: pos.y });
          setDragStartX(pos.x);
          setDragStartY(pos.y);
          setDragMode('pitch-smoothness');
          setActiveAnchorIdx(anchorIdx); // 按压反馈
          setPitchCurveSnapshotBeforeDrag(clonePitchCurveState());
          // 右键一按下就浮出读数 + 操作提示（左右调强度 / 上下调平滑）
          _showStrengthDragHud(pos, pitchCurve.anchorPoints[anchorIdx], t('fragment.hudPitchAnchor'));
          render();
          return;
        }
      }
      // 音色 / 后处理 lane：右键按住锚点 → 拖拽调"强度 / 平滑"（与音高曲线一致）
      if (!getParamPanelCollapsed() && getParamPanelMode() === 'Timbre') {
        const areaTop = _getParamCurveAreaTop();
        if (pos.y >= areaTop) {
          const tIdx = _findTimbreAnchorAt(pos);
          if (tIdx >= 0) {
            if (e.shiftKey) {
              // Shift+右键 = 删除该锚点（音色 lane 没有多选，右键留给强度拖拽）
              _deleteTimbreAnchor(tIdx);
              e.preventDefault();
              return;
            }
            setSelectedTimbreAnchors(new Set([tIdx]));
            const starts = new Map();
            const anchor = _getTimbreAnchors()[tIdx];
            if (anchor) {
              starts.set(tIdx, { strength: anchor.strength ?? 100, smoothness: anchor.smoothness ?? 0 });
            }
            setTimbreDragAnchorStarts(starts);
            setTimbreDragAnchorIdx(tIdx);
            setPitchSmoothDragMoved(false);
            setPitchSmoothDragRightClickPos({ x: e.clientX, y: e.clientY, canvasX: pos.x, canvasY: pos.y });
            setTimbreEnvelopeSnapshotBeforeDrag(_timbreCurveSnapshot());
            setDragStartX(pos.x);
            setDragStartY(pos.y);
            setDragMode('timbre-strength');
            // 右键一按下就浮出读数 + 操作提示，不必等鼠标真的移动才知道能调什么。
            _showStrengthDragHud(pos, anchor, _timbreHudTitle(tIdx));
            render();
            return;
          }
          // 空白处右键：不弹菜单（音色 lane 用检查器面板做精确输入）
          e.preventDefault();
          return;
        }
      }
      // Kanji group right-click: check bracket/label hit, then kana note in group,
      // then single kanji note (not in group).
      // Pitch 模式下若未命中锚点，也允许右键 note 打开 note 菜单（颤音/渐强渐弱），
      // 因为颤音会直观反映在音高曲线上，用户在 Pitch 模式下调整更顺手。
      // 1. Check if right-clicking on a kanji group bracket/label
      const groupHit = findKanjiGroupAt(pos.x, pos.y);
      if (groupHit) {
        e.preventDefault();
        showKanjiContextMenu(e.clientX, e.clientY, groupHit.group.id, null, null);
        return;
      }
      // 2. Check if right-clicking a note — show the note context menu
      //    (vibrato + fade). Bracket/label hits are handled above, so any
      //    note-body right-click opens the note menu regardless of kanji
      //    status. The kanji menu (Set as Chinese/Japanese) is still
      //    reachable by right-clicking the group bracket/label, or via the
      //    "Kanji Settings" button inside the note menu for single kanji notes.
      const noteHit = findNoteAt(pos.x, pos.y);
      if (noteHit) {
        e.preventDefault();
        showNoteContextMenu(e.clientX, e.clientY, noteHit.note.id);
        return;
      }
      // 其他情况交由 contextmenu 事件处理（保留默认右键菜单或自定义菜单）。
      return;
    }

    const currentParamMode = getCurrentParamMode();
    const pitchCurve = getPitchCurve();

    // Bottom panel area takes precedence when the panel is expanded — this lets
    // top=Pitch and bottom=Phoneme/VOL/PAN coexist without the pitch handler
    // intercepting clicks meant for the parameter lane below.
    if (!getParamPanelCollapsed()) {
      const panelMode = getParamPanelMode();
      const areaTop = _getParamCurveAreaTop();
      if (pos.y >= areaTop) {
        if (panelMode === 'VOL' || panelMode === 'PAN') {
          handleParamEnvelopeMouseDown(pos);
          return;
        }
        if (panelMode === 'Phoneme') {
          handlePhonemeMouseDown(e, pos);
          return;
        }
        if (panelMode === 'Timbre') {
          handleTimbreMouseDown(pos, e);
          return;
        }
      }
    }

    if (currentParamMode === 'Pitch' && pitchCurve.enabled) {
      handlePitchMouseDown(e, pos);
      return;
    }

    const hit = findNoteAt(pos.x, pos.y);
    const selectedNoteIds = getSelectedNoteIds();

    if (hit) {
      // 记录鼠标按住的 note，用于绘制按压反馈（阴影 + 轻微放大）
      setActiveNoteId(hit.note.id);
      if (e.ctrlKey || e.metaKey) {
        if (selectedNoteIds.has(hit.note.id)) {
          selectedNoteIds.delete(hit.note.id);
        } else {
          selectedNoteIds.add(hit.note.id);
        }
      } else if (e.shiftKey) {
        selectedNoteIds.add(hit.note.id);
      } else {
        if (!selectedNoteIds.has(hit.note.id)) {
          selectedNoteIds.clear();
          selectedNoteIds.add(hit.note.id);
        }
      }

      if (hit.onResizeEdge) {
        setDragMode('resize');
        setDragOperation({ type: 'noteResize', noteId: hit.note.id, oldDuration: hit.note.duration });
      } else {
        setDragMode('move');
        getDragNoteStarts().clear();
        for (const id of selectedNoteIds) {
          const n = getNoteById(id);
          if (n) getDragNoteStarts().set(id, { start: n.start, pitch: n.pitch, duration: n.duration });
        }
        setDragNoteStart({ start: hit.note.start, pitch: hit.note.pitch, duration: hit.note.duration });
        if (selectedNoteIds.size <= 1) {
          setDragOperation({ type: 'noteMove', noteId: hit.note.id, oldStart: hit.note.start, oldPitch: hit.note.pitch });
        } else {
          setDragOperation({ type: 'notesMove', moveData: [] });
        }
      }
      setDragStartX(pos.x);
      setDragStartY(pos.y);
      setDragStartMouseTime(xToTime(pos.x));
      setDragStartMousePitch(yToPitchContinuous(pos.y));
    } else {
      if (!e.ctrlKey && !e.shiftKey) {
        selectedNoteIds.clear();
      }
      const beats = snapBeats(xToTime(pos.x));
      const pitch = yToPitch(pos.y);
      const clampedPitch = Math.max(0, Math.min(127, pitch));
      // 新建音符默认 1/4 拍，但不得小于当前吸附网格（网格更粗时以网格为准）。
      const newDuration = Math.max(getSnapGrid(), 1 / 4);
      if (hasNoteOverlap(null, clampedPitch, beats, beats + newDuration)) {
        render();
        return;
      }
      // Block creating new notes within a kanji group's time span
      if (isTimeRangeWithinAnyGroup(beats, beats + newDuration, getNotes(), getKanjiGroups())) {
        render();
        return;
      }
      const newNote = {
        id: genNoteId(),
        pitch: clampedPitch,
        start: Math.max(0, beats),
        duration: newDuration,
        lyric: 'la',
      };
      getNotes().push(newNote);
      bumpNotesVersion(); // 新增 note，失效 inactive/oob 缓存
      selectedNoteIds.clear();
      selectedNoteIds.add(newNote.id);
      setActiveNoteId(newNote.id); // 按住新建 note 时也显示按压反馈
      setDragMode('resize');
      setDragStartX(pos.x);
      setDragStartMouseTime(xToTime(pos.x));
      setDragStartMousePitch(yToPitchContinuous(pos.y));
      setDragNoteStart({ start: newNote.start, pitch: newNote.pitch, duration: newNote.duration });
      setDragOperation({ type: 'noteAdd', noteId: newNote.id });
      scheduleAutoSave();
      resolvePhonemesFromPipeline();
    }
    render();
  });

  canvas.addEventListener('auxclick', (e) => {
    if (e.button === 1) e.preventDefault();
  });

  canvas.addEventListener('mousemove', (e) => {
    const pos = getMousePos(e);

    if (getIsBoxSelecting()) {
      setBoxSelectEnd({ x: pos.x, y: pos.y });
      render();
      return;
    }

    const dragMode = getDragMode();

    // 播放头拖拽：实时更新起始位置
    if (dragMode === 'playhead') {
      const beats = xToTime(pos.x);
      const bpm = getCurrentProject() ? getCurrentProject().bpm : 120;
      const newStartTime = Math.max(0, (beats / bpm) * 60);
      setFragmentPlayStartPosition(newStartTime);
      // 合成中拖拽：持续把最终位置写回 owner session，避免合成恰好在拖拽
      // 期间完成时使用 mousedown 的旧位置起播。
      const cur = getCurrentSession();
      if (getFragmentIsSynthesizing() && cur && !cur.disposed && cur.kind === 'stream') {
        cur.pendingSeek = newStartTime;
        cur.startPositionSec = newStartTime;
      }
      render();
      return;
    }

    if (dragMode === 'pitch-smoothness') {
      applyPitchSmoothnessDrag(pos);
      return;
    }

    if (dragMode === 'pitch-anchor' && getPitchDragAnchorIdx() >= 0) {
      applyPitchAnchorDrag(pos, e);
      return;
    }

    // 拖动派生段：默认整体平移；按住 Alt = 以按下点为圆心的局部高斯变形
    if (dragMode === 'pitch-baked') {
      const op = getDragOperation();
      if (op && op.type === 'pitchBakedCreate') {
        const seg = (getPitchCurve().bakedSegments || []).find((s) => s.id === op.segmentId);
        if (seg && Array.isArray(op.basePitches)) {
          const dy = yToPitchContinuous(pos.y) - op.startPitch;
          const shift = Math.max(-36, Math.min(36, dy));
          if (e.altKey) {
            // Alt：局部高斯变形 —— 光标附近改得多、远处几乎不动。
            // 用途是"这一句我只想把中间那个音挑起来"，而不是整段升降。
            // σ 取段长的 15%（约 ±1σ 覆盖 68% 长度），下限 0.05 拍避免段极短时
            // 退化成单点尖刺。
            const center = getDragStartMouseTime();
            const span = Math.max(1e-6, seg.end - seg.start);
            const sigma = Math.max(0.05, span * 0.15);
            const inv2s2 = 1 / (2 * sigma * sigma);
            for (let i = 0; i < seg.points.length; i++) {
              const pt = seg.points[i];
              const base = op.basePitches[i] ?? pt.pitch;
              const w = Math.exp(-((pt.time - center) ** 2) * inv2s2);
              pt.pitch = Math.max(0, Math.min(127, base + shift * w));
            }
            op.moved = Math.abs(shift) > 0.01;
            op.bendMode = 'gauss';
          } else {
            for (let i = 0; i < seg.points.length; i++) {
              const base = op.basePitches[i] ?? seg.points[i].pitch;
              seg.points[i].pitch = Math.max(0, Math.min(127, base + shift));
            }
            op.moved = Math.abs(shift) > 0.01;
            op.bendMode = 'shift';
          }
          invalidatePitchCurveCache();
        }
      }
      render();
      return;
    }

    if (dragMode === 'pitch-brush' && getIsBrushDrawing() && getCurrentBrushStroke()) {
      const time = xToTime(pos.x);
      const pitch = yToPitchContinuous(pos.y);
      const currentBrushStroke = getCurrentBrushStroke();
      const lastPt = currentBrushStroke.points[currentBrushStroke.points.length - 1];
      const dt = Math.abs(time - lastPt.time);
      if (dt > 0.005) {
        currentBrushStroke.points.push({
          time: Math.max(0, time),
          pitch: Math.max(0, Math.min(127, pitch)),
        });
      }
      render();
      return;
    }

    if (dragMode === 'param-envelope' && getParamEnvelopeDrag()) {
      const paramEnvelopeDrag = getParamEnvelopeDrag();
      const { envKey, index, startX, startY, origTime, origValue } = paramEnvelopeDrag;
      const envelopes = getEnvelopes();
      const envelope = envelopes[envKey];
      if (!envelope || index >= envelope.keyframes.length) return;
      const dxTime = (pos.x - startX) / (BEAT_WIDTH * getZoomX());
      const { min, max } = _getParamCurveYRange();
      const dyValue = -((pos.y - startY) / PARAM_CURVE_HEIGHT) * (max - min);
      envelope.keyframes[index].time = Math.max(0, origTime + dxTime);
      envelope.keyframes[index].value = Math.max(min, Math.min(max, origValue + dyValue));
      render();
      return;
    }

    if (dragMode === 'timbre-anchor') {
      applyTimbreAnchorDrag(pos);
      return;
    }

    if (dragMode === 'timbre-strength') {
      applyTimbreStrengthDrag(pos);
      return;
    }

    if (getPhonemeDragState()) {
      handlePhonemeMouseMove(pos);
      return;
    }

    if (!dragMode) {
      const currentParamMode = getCurrentParamMode();
      const pitchCurve = getPitchCurve();
      // 播放头悬停时显示 ew-resize 光标
      const canvasH = canvas.clientHeight;
      if (findPlayheadAt(pos.x, pos.y, canvasH) || pos.y <= HEADER_HEIGHT) {
        canvas.style.cursor = 'ew-resize';
        return;
      }
      // Bottom panel area takes precedence (see mousedown handler) — check the
      // phoneme lane first so cursor reflects phoneme interactions even when
      // the top toolbar is in Pitch mode.
      if (!getParamPanelCollapsed() && getParamPanelMode() === 'Timbre') {
        const areaTop = _getParamCurveAreaTop();
        if (pos.y >= areaTop) {
          canvas.style.cursor = _findTimbreAnchorAt(pos) >= 0 ? 'grab' : 'crosshair';
          return;
        }
      }
      if (!getParamPanelCollapsed() && getParamPanelMode() === 'Phoneme') {
        const areaTop = _getParamCurveAreaTop();
        const areaBottom = _getParamCurveAreaBottom();
        if (pos.y >= areaTop && pos.y <= areaBottom) {
          const { barTop, barBottom } = getPhonemeBarLayout(areaTop, areaBottom);
          // 外部音素带不接受任何指针交互：光标保持默认，不显示拖拽/十字。
          if (pos.y < barTop || pos.y > barBottom) {
            canvas.style.cursor = 'default';
            return;
          }
          const BOUNDARY_ZONE = 10;
          // 先用 notesIndex 按 x 视口裁剪候选（原实现每次 mousemove 线性遍历
          // 全部音符），只对落在 ±BOUNDARY_ZONE 内的音符查音素边界。
          const hoverStart = xToTime(pos.x - BOUNDARY_ZONE);
          const hoverEnd = xToTime(pos.x + BOUNDARY_ZONE);
          const candidates = notesInRange(_getCanvasRendererNotesIndex(), hoverStart, hoverEnd);
          for (const note of candidates) {
            const noteStartX = timeToX(note.start);
            const noteEndX = timeToX(note.start + note.duration);
            if (pos.x < noteStartX - BOUNDARY_ZONE || pos.x > noteEndX + BOUNDARY_ZONE) continue;
            const adjustments = getPhonemeAdjustments(note);
            if (!adjustments || adjustments.length === 0) continue;
            let bx = noteStartX;
            for (let i = 0; i < adjustments.length - 1; i++) {
              bx += (noteEndX - noteStartX) * adjustments[i].durationRatio;
              if (Math.abs(pos.x - bx) < BOUNDARY_ZONE) {
                canvas.style.cursor = 'ew-resize';
                return;
              }
            }
            canvas.style.cursor = 'crosshair';
            return;
          }
          canvas.style.cursor = 'default';
          return;
        }
      }
      if (currentParamMode === 'Pitch' && pitchCurve.enabled) {
        if (e.shiftKey) {
          canvas.style.cursor = 'crosshair';
        } else {
          const anchorIdx = findAnchorPointAt(pos.x, pos.y);
          canvas.style.cursor = anchorIdx >= 0 ? 'grab' : 'crosshair';
        }
        return;
      }
      const hit = findNoteAt(pos.x, pos.y);
      if (hit) {
        canvas.style.cursor = (pos.x >= hit.nx + hit.nw - 6) ? 'ew-resize' : 'move';
      } else {
        canvas.style.cursor = 'default';
      }
      // 更新 hoveredNoteId，变化时触发重绘以显示/隐藏 tooltip
      const newHoveredId = hit ? hit.note.id : null;
      if (newHoveredId !== getHoveredNoteId()) {
        setHoveredNoteId(newHoveredId);
        render();
      }
      return;
    }

    if (dragMode === 'move' || dragMode === 'resize') {
      applyNoteDrag(pos);
      return;
    }

    render();
  });

  canvas.addEventListener('mouseup', (e) => {
    // 清除鼠标按压反馈状态（无论后续分支是否 early return，按压都已结束）
    setActiveNoteId(null);
    setActiveAnchorIdx(-1);
    setActivePhonemeKey(null);

    if (getIsBoxSelecting()) {
      setIsBoxSelecting(false);
      finalizeBoxSelection();
      render();
      return;
    }

    // 播放头拖拽结束：播放前处于播放态则从新位置恢复播放（一次性 seek，
    // 拖拽期间音频源未被反复重启）。合成中 seek 走 pendingSeek 分支，
    // 合成完成后从新位置自动播放。
    if (getDragMode() === 'playhead') {
      setDragMode(null);
      setFragmentPlayheadDragging(false);
      if (_wasPlayingBeforePlayheadDrag) {
        _wasPlayingBeforePlayheadDrag = false;
        seekFragmentPlayback(getFragmentPlayStartPosition());
      }
      render();
      return;
    }

    // 右键松开：若未发生明显位移则弹出 context menu，否则提交 smoothness 修改历史。
    if (e.button === 2 && getDragMode() === 'pitch-smoothness') {
      const moved = getPitchSmoothDragMoved();
      const startSnapshot = getPitchCurveSnapshotBeforeDrag();
      const hadChange = startSnapshot && _pitchSmoothnessDragHasChange(startSnapshot);
      if (!moved || !hadChange) {
        // 没有真实改动 → 弹出右键菜单
        const rightClickPos = getPitchSmoothDragRightClickPos();
        const anchorIdx = getSelectedAnchorIndices().size > 0
          ? Math.min(...getSelectedAnchorIndices())
          : -1;
        _finalizePitchSmoothnessDrag(false);
        if (rightClickPos) {
          showPitchContextMenu(rightClickPos.x, rightClickPos.y, anchorIdx);
        }
      } else {
        _finalizePitchSmoothnessDrag(true);
      }
      return;
    }

    if (getPhonemeDragState()) {
      handlePhonemeMouseUp();
      return;
    }

    if (e.button === 2 && getDragMode() === 'timbre-strength') {
      _finalizeTimbreCurveDrag(true);
      render();
      return;
    }

    if (getDragMode() === 'timbre-anchor') {
      _finalizeTimbreCurveDrag(true);
      render();
      return;
    }

    if (getDragMode() === 'pitch-brush' && getIsBrushDrawing() && getCurrentBrushStroke()) {
      if (getCurrentBrushStroke().points.length >= 2) {
        convertBrushStrokeToAnchorPoints(getCurrentBrushStroke());
      }
      setCurrentBrushStroke(null);
      setIsBrushDrawing(false);
      render();
    }

    if (getDragMode() === 'pitch-anchor') {
      if (getDragOperation() && getDragOperation().type === 'pitchAnchorsMove' && getPitchDragAnchorStarts().size > 0) {
        const moveData = [];
        for (const idx of getSelectedAnchorIndices()) {
          const ap = getPitchCurve().anchorPoints[idx];
          const start = getPitchDragAnchorStarts().get(idx);
          if (ap && start && (ap.time !== start.time || ap.pitch !== start.pitch)) {
            moveData.push({ moved: true });
          }
        }
        if (moveData.length === 0) {
          setDragOperation(null);
          setPitchCurveSnapshotBeforeDrag(null);
        }
      }
      setPitchDragAnchorIdx(-1);
      getPitchDragAnchorStarts().clear();
    }

    if (getDragMode() === 'move' && getSelectedNoteIds().size > 1 && getDragOperation() && getDragOperation().type === 'notesMove') {
      const moveData = [];
      for (const id of getSelectedNoteIds()) {
        const note = getNoteById(id);
        const start = getDragNoteStarts().get(id);
        if (note && start && (note.start !== start.start || note.pitch !== start.pitch)) {
          moveData.push({
            noteId: id,
            oldStart: start.start,
            oldPitch: start.pitch,
            newStart: note.start,
            newPitch: note.pitch,
          });
        }
      }
      const dragOp = getDragOperation();
      dragOp.moveData = moveData;
      if (moveData.length === 0) {
        setDragOperation(null);
      }
    }

    if (getDragMode() === 'param-envelope') {
      const panelMode = getParamPanelMode();
      const envKey = panelMode === 'VOL' ? 'volume' : 'pan';
      const envelopes = getEnvelopes();
      const envelope = envelopes[envKey];
      if (envelope) {
        envelope.keyframes.sort((a, b) => a.time - b.time);
      }
      setParamEnvelopeDrag(null);
    }

    finalizeDragOperation();

    if (getDragMode()) {
      scheduleAutoSave();
    }

    setDragMode(null);
    getDragNoteStarts().clear();
  });

  canvas.addEventListener('mouseleave', () => {
    // 清除按压反馈状态
    setActiveNoteId(null);
    setActiveAnchorIdx(-1);
    setActivePhonemeKey(null);
    if (getIsBoxSelecting()) {
      setIsBoxSelecting(false);
      finalizeBoxSelection();
    }
    // 播放头拖拽中离开 canvas → 结束拖拽；播放前处于播放态同样恢复播放，
    // 否则音频停在暂停态且无提示（拖拽被 mouseleave 中断）。
    if (getDragMode() === 'playhead') {
      setDragMode(null);
      setFragmentPlayheadDragging(false);
      if (_wasPlayingBeforePlayheadDrag) {
        _wasPlayingBeforePlayheadDrag = false;
        seekFragmentPlayback(getFragmentPlayStartPosition());
      }
    }
    // 下面各分支只改状态，最后统一重绘一次（避免同一帧内重复 render）。
    let needsRender = false;

    if (getDragMode() === 'pitch-brush' && getIsBrushDrawing() && getCurrentBrushStroke()) {
      if (getCurrentBrushStroke().points.length >= 2) {
        convertBrushStrokeToAnchorPoints(getCurrentBrushStroke());
      }
      setCurrentBrushStroke(null);
      setIsBrushDrawing(false);
      needsRender = true;
    }
    // 右键 smoothness 拖拽期间鼠标离开 canvas → 提交当前修改并清理状态
    if (getDragMode() === 'pitch-smoothness') {
      const startSnapshot = getPitchCurveSnapshotBeforeDrag();
      const hadChange = startSnapshot && _pitchSmoothnessDragHasChange(startSnapshot);
      _finalizePitchSmoothnessDrag(!!hadChange);
      needsRender = true;
    }
    // 音色 lane 拖拽中离开 canvas → 同样提交并清理（含 HUD）
    if (getDragMode() === 'timbre-anchor' || getDragMode() === 'timbre-strength') {
      _finalizeTimbreCurveDrag(true);
      // 必须无条件重绘：_finalizeTimbreCurveDrag 只清掉了 HUD 的**数据**，
      // 不重绘的话强度/平滑浮层会一直残留在画布上，直到下一次无关的重绘。
      // （此前只有 hoveredNote 非空时才 render，鼠标移出画布时通常为空 → 不刷。）
      needsRender = true;
    }
    finalizeDragOperation();
    setDragMode(null);
    setPitchDragAnchorIdx(-1);
    getPitchDragAnchorStarts().clear();
    setParamEnvelopeDrag(null);
    getDragNoteStarts().clear();
    if (getHoveredNoteId() !== null) {
      setHoveredNoteId(null);
      needsRender = true;
    }
    if (needsRender) render();
  });

  canvas.addEventListener('contextmenu', (e) => {
    // 我们已经在 mousedown/mouseup(button=2) 中处理了右键交互
    // （锚点上：smoothness 拖拽或弹出菜单；空白处：什么都不做）。
    // 这里仅阻止浏览器默认菜单弹出，避免重复触发。
    e.preventDefault();
  });

  canvas.addEventListener('dblclick', (e) => {
    const currentParamMode = getCurrentParamMode();
    if (currentParamMode === 'Pitch') return;

    const pos = getMousePos(e);
    const hit = findNoteAt(pos.x, pos.y);
    if (hit) {
      getSelectedNoteIds().clear();
      getSelectedNoteIds().add(hit.note.id);
      startInlineEdit(hit.note, hit);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
      e.preventDefault();
      if (history.canUndo()) {
        // undo() 失败时会把命令退回 undoStack 并重新抛错（见 editor/historyManager.js）。
        // 刷新放进 finally：命令可能已部分回滚，此时界面必须反映真实状态，
        // 不能停在"看起来没反应"的旧画面上。错误本身就地记日志，不打断键盘事件流。
        try {
          history.undo();
        } catch (err) {
          console.error('[FragmentEditor] Undo failed:', err && err.message ? err.message : err);
        } finally {
          bumpNotesVersion(); // undo 就地改了 notes，失效 inactive/oob 缓存
          _markNotesIndexDirty(); // 双保险：即使版本机制失效，也强制下次查询重排
          render();
          scheduleAutoSave();
        }
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey) || (e.key === 'Z' && e.shiftKey))) {
      e.preventDefault();
      if (history.canRedo()) {
        // 同上：redo() 失败时命令退回 redoStack 并重抛，刷新放在 finally 里。
        try {
          history.redo();
        } catch (err) {
          console.error('[FragmentEditor] Redo failed:', err && err.message ? err.message : err);
        } finally {
          bumpNotesVersion(); // redo 就地改了 notes，失效 inactive/oob 缓存
          _markNotesIndexDirty(); // 双保险：即使版本机制失效，也强制下次查询重排
          render();
          scheduleAutoSave();
        }
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      // Ctrl+S：取消防抖立即推送到主页面（自动保存已开启，此为强制立即同步）
      e.preventDefault();
      const autoSaveTimer = getAutoSaveTimer();
      if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        setAutoSaveTimer(null);
      }
      saveFragmentData();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
      e.preventDefault();
      const currentParamMode = getCurrentParamMode();
      const pitchCurve = getPitchCurve();
      if (currentParamMode === 'Pitch' && pitchCurve.enabled) {
        getSelectedAnchorIndices().clear();
        for (let i = 0; i < pitchCurve.anchorPoints.length; i++) {
          getSelectedAnchorIndices().add(i);
        }
      } else {
        getSelectedNoteIds().clear();
        for (const note of getNotes()) {
          getSelectedNoteIds().add(note.id);
        }
      }
      render();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'd') {
      e.preventDefault();
      const currentParamMode = getCurrentParamMode();
      if (currentParamMode !== 'Pitch' && getSelectedNoteIds().size > 0) {
        const notes = getNotes();
        const newIds = new Set();
        const oldNotes = [];
        for (const id of getSelectedNoteIds()) {
          const note = getNoteById(id);
          if (note) {
            oldNotes.push({ ...note });
          }
        }
        for (const oldNote of oldNotes) {
          // 复制到原音符末尾；若目标区间已被占用，顺延一个网格，仍冲突则跳过该音符。
          const grid = getSnapGrid();
          let targetStart = oldNote.start + oldNote.duration;
          if (hasNoteOverlap(null, oldNote.pitch, targetStart, targetStart + oldNote.duration)) {
            targetStart += grid;
            if (hasNoteOverlap(null, oldNote.pitch, targetStart, targetStart + oldNote.duration)) {
              continue;
            }
          }
          const newNote = {
            ...oldNote,
            id: genNoteId(),
            start: targetStart,
          };
          notes.push(newNote);
          newIds.add(newNote.id);
        }
        if (newIds.size > 0) {
          const addedNotes = [...newIds].map(id => getNoteById(id)).map(n => ({ ...n }));
          history.push({
            undo() {
              for (const n of addedNotes) {
                const idx = notes.findIndex(nn => nn.id === n.id);
                if (idx !== -1) notes.splice(idx, 1);
              }
              setSelectedNoteIds(new Set(oldNotes.map(n => n.id)));
            },
            redo() {
              for (const n of addedNotes) {
                notes.push({ ...n });
              }
              setSelectedNoteIds(new Set(newIds));
            }
          });
          setSelectedNoteIds(newIds);
          render();
          scheduleAutoSave();
        }
      }
      return;
    }

    if (e.key === 'Escape') {
      const shortcutsOverlay = document.getElementById('shortcuts-overlay');
      if (shortcutsOverlay && shortcutsOverlay.classList.contains('visible')) {
        hideShortcutsPanel();
        return;
      }
      // 取消进行中的曲线拖拽：回滚到拖拽前快照，且**不写入历史**。
      // 此前 Esc 只清选中，dragMode 与 beforeDrag 快照都原样留着，松手后
      // _finalizeXxxDrag(true) 照常把拖拽结果提交进历史 —— "拖拽中途按 Esc
      // 取消"实际不可用。回滚后直接 return，不落到下面的"取消选中"分支。
      const escDragMode = getDragMode();

      if (escDragMode === 'timbre-anchor' || escDragMode === 'timbre-strength') {
        const startSnapshot = getTimbreEnvelopeSnapshotBeforeDrag();
        _finalizeTimbreCurveDrag(false); // 清 dragMode / HUD / 选中，不提交历史
        if (startSnapshot) _applyTimbreSnapshot(getActiveTimbreParam(), startSnapshot); // 内含 render()
        else render();
        return;
      }

      if (escDragMode === 'pitch-smoothness' || escDragMode === 'pitch-anchor') {
        const startSnapshot = getPitchCurveSnapshotBeforeDrag();
        if (escDragMode === 'pitch-smoothness') {
          _finalizePitchSmoothnessDrag(false);
        } else {
          // pitch-anchor 没有独立的 finalize：手动清掉拖拽状态，
          // 不走 mouseup 里的历史提交路径。
          setDragMode(null);
          setDragOperation(null);
          getPitchDragAnchorStarts().clear();
          // 与正常结束（mouseup/mouseleave）路径一致：同时复位正在拖动的
          // 锚点下标与选中集合，否则 Esc 后锚点仍显示为拖拽/选中态。
          setPitchDragAnchorIdx(-1);
          setActiveAnchorIdx(-1);
          getSelectedAnchorIndices().clear();
          setAnchorDragHud(null);
          setPitchCurveSnapshotBeforeDrag(null);
        }
        if (startSnapshot) applyPitchCurveSnapshot(startSnapshot);
        render();
        return;
      }

      getSelectedNoteIds().clear();
      getSelectedAnchorIndices().clear();
      getSelectedTimbreAnchors().clear();
      setAnchorDragHud(null);
      render();
      // 取消选中 = 检查器不再编辑锚点，读数回到默认值
      syncTimbreParamValue(getActiveTimbreParam());
      return;
    }

    if (e.key === 'F1') {
      e.preventDefault();
      const shortcutsOverlay = document.getElementById('shortcuts-overlay');
      if (shortcutsOverlay && shortcutsOverlay.classList.contains('visible')) {
        hideShortcutsPanel();
      } else {
        showShortcutsPanel();
      }
      return;
    }

    if (e.key === ' ') {
      e.preventDefault();
      document.getElementById('btn-play-fragment').click();
      return;
    }

    if (e.key === '1') {
      setCurrentParamMode(PARAM_MODES.MIDI);
      setParamPanelCollapsed(true);
      updateParamModeButtons();
      updateParamPanelState();
      resizeCanvases();
      return;
    }
    if (e.key === '2') {
      // score 模式下 Pitch 视图无意义（曲线不参与条件），快捷键同样不让切
      if (isScorePitchMode()) return;
      setCurrentParamMode('Pitch');
      setParamPanelCollapsed(true);
      updateParamModeButtons();
      updateParamPanelState();
      resizeCanvases();
      return;
    }
    if (e.key === '3') {
      setParamPanelMode('VOL');
      setParamPanelCollapsed(false);
      updateParamPanelState();
      resizeCanvases();
      return;
    }
    if (e.key === '4') {
      setParamPanelMode('PAN');
      setParamPanelCollapsed(false);
      updateParamPanelState();
      resizeCanvases();
      return;
    }
    if (e.key === '5') {
      setParamPanelMode('Phoneme');
      setParamPanelCollapsed(false);
      updateParamPanelState();
      resolvePhonemesFromPipeline();
      resizeCanvases();
      return;
    }
    if (e.key === '6') {
      setParamPanelMode('Timbre');
      setParamPanelCollapsed(false);
      updateParamPanelState();
      resizeCanvases();
      return;
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      // 音色 / 后处理 lane：删除选中的锚点（先于音高 / 音符分支，
      // 否则展开音色 lane 时按 Delete 会误删音符）
      if (!getParamPanelCollapsed() && getParamPanelMode() === 'Timbre') {
        const selectedTimbre = getSelectedTimbreAnchors();
        if (selectedTimbre.size > 0) {
          const paramId = getActiveTimbreParam();
          const anchors = _getTimbreAnchors();
          const oldSnapshot = _timbreCurveSnapshot();
          const indices = [...selectedTimbre].sort((a, b) => b - a);
          for (const idx of indices) anchors.splice(idx, 1);
          invalidateTimbreCache();
          selectedTimbre.clear();
          const newSnapshot = _timbreCurveSnapshot();
          history.push({
            undo() { _applyTimbreSnapshot(paramId, oldSnapshot); },
            redo() { _applyTimbreSnapshot(paramId, newSnapshot); },
          });
          render();
          syncTimbreParamValue(paramId); // 删除后读数回落到默认值
          scheduleAutoSave();
          return;
        }
      }
      const currentParamMode = getCurrentParamMode();
      const pitchCurve = getPitchCurve();
      if (currentParamMode === 'Pitch' && pitchCurve.enabled) {
        const selectedAnchorIndices = getSelectedAnchorIndices();
        if (selectedAnchorIndices.size > 0) {
          const oldSnapshot = clonePitchCurveState();
          const indicesToDelete = [...selectedAnchorIndices].sort((a, b) => b - a);
          for (const idx of indicesToDelete) {
            pitchCurve.anchorPoints.splice(idx, 1);
          }
          invalidatePitchCurveCache();
          selectedAnchorIndices.clear();
          const newSnapshot = clonePitchCurveState();
          history.push({
            undo() { applyPitchCurveSnapshot(oldSnapshot); },
            redo() { applyPitchCurveSnapshot(newSnapshot); }
          });
          setDragOperation({ type: 'anchorsDelete' });
          setPitchCurveSnapshotBeforeDrag(oldSnapshot);
          finalizeDragOperation();
          render();
          scheduleAutoSave();
        }
        return;
      }
      const selectedNoteIds = getSelectedNoteIds();
      if (selectedNoteIds.size > 0) {
        const notes = getNotes();
        const kanjiGroups = getKanjiGroups();
        // Expand selection: if a selected note is in a kanji group, select all
        // notes in that group (deleting any kana = deleting the whole kanji)
        const expandedIds = new Set(selectedNoteIds);
        const deletedGroupIds = [];
        for (const id of selectedNoteIds) {
          const group = findGroupByNoteId(id, kanjiGroups);
          if (group) {
            for (const gid of group.noteIds) expandedIds.add(gid);
            if (!deletedGroupIds.includes(group.id)) deletedGroupIds.push(group.id);
          }
        }
        const deletedNotes = [];
        const deletedIndices = [];
        for (const id of expandedIds) {
          const idx = notes.findIndex(n => n.id === id);
          if (idx !== -1) {
            deletedNotes.push({ ...notes[idx] });
            deletedIndices.push(idx);
          }
        }
        const sortedForDelete = deletedIndices.toSorted((a, b) => b - a);
        for (const idx of sortedForDelete) {
          notes.splice(idx, 1);
        }
        // Remove deleted groups
        const deletedGroups = deletedGroupIds
          .map(gid => {
            const g = kanjiGroups.find(gg => gg.id === gid);
            const idx = kanjiGroups.indexOf(g);
            if (idx !== -1) kanjiGroups.splice(idx, 1);
            return g ? { group: deepClone(g), index: idx } : null;
          })
          .filter(Boolean);
        invalidateKanjiGroupIndex();
        const oldSelectedIds = new Set(selectedNoteIds);
        selectedNoteIds.clear();
        const undoOrder = deletedIndices
            .map((idx, i) => ({ idx, note: deletedNotes[i] }))
            .sort((a, b) => a.idx - b.idx);
        history.push({
          undo() {
            for (const { idx, note } of undoOrder) {
              notes.splice(idx, 0, { ...note });
            }
            // Restore deleted groups
            for (const dg of deletedGroups) {
              if (dg.index >= 0 && dg.index <= kanjiGroups.length) {
                kanjiGroups.splice(dg.index, 0, deepClone(dg.group));
              } else {
                kanjiGroups.push(deepClone(dg.group));
              }
            }
            invalidateKanjiGroupIndex();
            setSelectedNoteIds(new Set(oldSelectedIds));
            render();
          },
          redo() {
            for (const dn of deletedNotes) {
              const idx = notes.findIndex(n => n.id === dn.id);
              if (idx !== -1) notes.splice(idx, 1);
            }
            for (const dg of deletedGroups) {
              const idx = kanjiGroups.findIndex(g => g.id === dg.group.id);
              if (idx !== -1) kanjiGroups.splice(idx, 1);
            }
            invalidateKanjiGroupIndex();
            selectedNoteIds.clear();
            render();
          }
        });
        render();
        scheduleAutoSave();
      }
      return;
    }

    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const step = e.shiftKey ? 12 : 1;
      const timeStep = e.shiftKey ? 1 : 1 / 4;

      const currentParamMode = getCurrentParamMode();
      const pitchCurve = getPitchCurve();
      const selectedAnchorIndices = getSelectedAnchorIndices();

      if (currentParamMode === 'Pitch' && pitchCurve.enabled && selectedAnchorIndices.size > 0) {
        const oldSnapshot = clonePitchCurveState();
        for (const idx of selectedAnchorIndices) {
          const ap = pitchCurve.anchorPoints[idx];
          if (ap) {
            if (e.key === 'ArrowUp') ap.pitch = Math.min(127, ap.pitch + step);
            else if (e.key === 'ArrowDown') ap.pitch = Math.max(0, ap.pitch - step);
            else if (e.key === 'ArrowLeft') ap.time = Math.max(0, ap.time - timeStep);
            else if (e.key === 'ArrowRight') ap.time = Math.max(0, ap.time + timeStep);
          }
        }
        invalidatePitchCurveCache();
        const newSnapshot = clonePitchCurveState();
        history.push({
          undo() { applyPitchCurveSnapshot(oldSnapshot); },
          redo() { applyPitchCurveSnapshot(newSnapshot); }
        });
        render();
        scheduleAutoSave();
        return;
      }

      const selectedNoteIds = getSelectedNoteIds();
      if (selectedNoteIds.size > 0) {
        const moveData = [];
        let blocked = false;
        const planned = [];
        // 多选时使用排除所有选中 notes 的重叠检测，避免相邻选中 notes 的"假重叠"
        // 导致键盘多选移动被错误 blocked（与鼠标多选拖动同一根因）。
        const checkOverlap = selectedNoteIds.size > 1
          ? (id, pitch, start, end) => hasNoteOverlapMulti(selectedNoteIds, pitch, start, end)
          : (id, pitch, start, end) => hasNoteOverlap(id, pitch, start, end);
        for (const id of selectedNoteIds) {
          const note = getNoteById(id);
          if (note) {
            let newPitch = note.pitch;
            let newStart = note.start;
            if (e.key === 'ArrowUp') newPitch = Math.min(127, note.pitch + step);
            else if (e.key === 'ArrowDown') newPitch = Math.max(0, note.pitch - step);
            else if (e.key === 'ArrowLeft') newStart = Math.max(0, snapBeats(note.start - timeStep));
            else if (e.key === 'ArrowRight') newStart = Math.max(0, snapBeats(note.start + timeStep));
            // 分组假名不受重叠限制，允许自由移动
            const isGroupedKana = findGroupByNoteId(id, getKanjiGroups()) !== null;
            if (!isGroupedKana && checkOverlap(id, newPitch, newStart, newStart + note.duration)) {
              blocked = true;
              break;
            }
            planned.push({ note, oldStart: note.start, oldPitch: note.pitch, newStart, newPitch });
          }
        }
        if (!blocked) {
          for (const p of planned) {
            p.note.start = p.newStart;
            p.note.pitch = p.newPitch;
            moveData.push({ noteId: p.note.id, oldStart: p.oldStart, oldPitch: p.oldPitch, newStart: p.newStart, newPitch: p.newPitch });
          }
          // 就地改了 start/pitch，且此处不 bump notesVersion：手动失效索引。
          _markNotesIndexDirty();
        }
        history.push({
          undo() {
            for (const md of moveData) {
              const n = getNoteById(md.noteId);
              if (n) { n.start = md.oldStart; n.pitch = md.oldPitch; }
            }
          },
          redo() {
            for (const md of moveData) {
              const n = getNoteById(md.noteId);
              if (n) { n.start = md.newStart; n.pitch = md.newPitch; }
            }
          }
        });
        render();
        scheduleAutoSave();
      }
      return;
    }
  });

  // rAF 合并 wheel 事件：trackpad 缩放/滚动会每秒触发数十次 wheel，
  // 每次都同步 render() 会掉帧。
  // 关键：必须「累加」同一帧内的 delta 而不是只保留最后一个事件 —— 否则
  // 一帧内到达的 3~5 次 wheel 有 2~4 次被丢弃，滚动距离被吃掉，手感发飘。
  let _wheelRaf = 0;
  const _wheelAcc = { dx: 0, dy: 0, mouseX: 0, mouseY: 0, zoom: false, shift: false, has: false };
  // 将不同 deltaMode 归一化到像素，避免行/页模式下滚动量失真
  const _normalizeWheel = (ev, value) => {
    if (ev.deltaMode === 1) return value * 16;   // DOM_DELTA_LINE
    if (ev.deltaMode === 2) return value * 100;  // DOM_DELTA_PAGE
    return value;
  };
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!_wheelAcc.has) {
      _wheelAcc.has = true;
      _wheelAcc.dx = 0;
      _wheelAcc.dy = 0;
      _wheelAcc.zoom = e.ctrlKey || e.metaKey;
      _wheelAcc.shift = e.shiftKey;
    }
    _wheelAcc.dx += _normalizeWheel(e, e.deltaX);
    _wheelAcc.dy += _normalizeWheel(e, e.deltaY);
    // 锚点跟随「本帧最后一个」鼠标位置：绘制发生在帧末，用批内第一个位置会让
    // 缩放中心落后于指针（快速划动时肉眼可见地"不跟手"）。
    const pos = getMousePos(e);
    _wheelAcc.mouseX = pos.x;
    _wheelAcc.mouseY = pos.y;
    if (_wheelRaf) return;
    _wheelRaf = requestAnimationFrame(() => {
      _wheelRaf = 0;
      if (!_wheelAcc.has) return;
      const { dx, dy, mouseX, zoom, shift } = _wheelAcc;
      _wheelAcc.has = false;

      if (zoom) {
        const oldZoomX = getZoomX();
        // 连续缩放：以 100px/notch 为基准做指数映射，小 delta（trackpad）
        // 也能得到平滑且成比例的缩放，且多次事件不会互相抵消。
        const newZoomX = Math.max(0.25, Math.min(4, oldZoomX * Math.pow(0.9, dy / 100)));
        setZoomX(newZoomX);

        // Compute mouseBeats using OLD zoom/scroll (the actual beat under cursor before zoom),
        // then set scroll so the same beat stays under the cursor after zoom.
        // NOTE: Must use oldZoomX here — xToTime() would use the already-updated newZoomX,
        // giving a wrong beat and causing the note to "disconnect" from the mouse.
        const oldScrollX = getScrollX();
        const mouseBeats = (mouseX + oldScrollX) / (BEAT_WIDTH * oldZoomX);
        const newScrollX = mouseBeats * BEAT_WIDTH * newZoomX - mouseX;
        setScrollX(Math.max(0, newScrollX));

        // No special drag handling needed: since mouseBeats is preserved across the zoom,
        // dxBeats (xToTime(pos) - dragStartMouseTime) stays the same, and the note
        // naturally remains anchored to the mouse on the next mousemove.
      } else if (shift) {
        // Shift + 滚轮 = 水平滚动（支持 deltaX 与 shift+deltaY）
        const delta = dx !== 0 ? dx : dy;
        setScrollX(Math.max(0, getScrollX() + delta));
      } else {
        setScrollY(getScrollY() + dy);
        // parentElement.clientHeight 是同步 layout 读取，改用渲染层缓存高度
        const parentH = getParentHeightCached();
        const maxScrollY = Math.max(0, 128 * NOTE_HEIGHT + HEADER_HEIGHT + PARAM_CURVE_HEIGHT - parentH);
        setScrollY(Math.max(0, Math.min(maxScrollY, getScrollY())));
      }

      render();
    });
  }, { passive: false });

  _setupPitchContextMenuListeners();
  _setupKanjiContextMenuListeners();
  _setupNoteContextMenuListeners();
  _setupPlayheadFollowActivityTracking();
}

/**
 * 播放头分页跟随的用户活动门控（与主窗口 eventHandlers 同一套语义）。
 *
 * 跟随的规则是"用户前 3s 内无操作才许动视口"，所以必须能回答：
 *   1) 最后一次操作是什么时候；2) 指针是否正按着（拖音符 >3s 也不能被拽走）。
 *
 * window 捕获阶段监听：捕获先于元素自己的 handler，事件被 stopPropagation 也不漏；
 * 这里只观察，不改事件流。
 */
function _setupPlayheadFollowActivityTracking() {
  const isViewportTarget = (target) => {
    if (!target) return false;
    if (target === canvas) return true;
    const parent = canvas.parentElement;
    return !!(parent && parent.contains(target));
  };

  window.addEventListener('pointerdown', (e) => {
    markPlayheadFollowActivity();
    setPlayheadFollowPointerDown(true);
    // 在画布上按下（新建音符/拖音符/拖播放头）会立刻改变视口内容，动画必须让位
    if (isViewportTarget(e.target)) markPlayheadFollowViewportGesture();
  }, true);

  const release = () => setPlayheadFollowPointerDown(false);
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  // 焦点被原生窗口/对话框抢走时 pointerup 可能永远不到：失焦即视为松手
  window.addEventListener('blur', () => clearPlayheadFollowPointerDown());

  // 自愈：左键已不在按下状态却收到移动（pointerup 丢失）。不能走
  // setPointerFollowPointerDown(false) —— 那会把"光标在窗口里晃"记成用户操作。
  window.addEventListener('mousemove', (e) => {
    if (e.buttons === 0) clearPlayheadFollowPointerDown();
  }, true);

  window.addEventListener('wheel', (e) => {
    if (isViewportTarget(e.target)) markPlayheadFollowViewportGesture();
    else markPlayheadFollowActivity();
  }, { capture: true, passive: true });

  window.addEventListener('keydown', () => markPlayheadFollowActivity(), true);
}

/**
 * 批量操作音高曲线（工具栏下拉 / Alt+↑↓ 快捷键共用）。
 *
 * 统一在这里做三件事：**快照 → 执行 → 提交一次 history**。逐个操作各自
 * 入栈会让"整体移调 12 次"变成 12 个撤销步骤，用户按 Ctrl+Z 要按 12 下。
 *
 * 目标集：有选中锚点时只作用于选中项（派生段不动），否则锚点 + 派生段全动。
 *
 * @param {'up'|'down'|'quantize'|'simplify'|'smooth'} action
 * @returns {boolean} 是否真的改变了数据（false = 无事可做，不入栈）
 */
export function runPitchBatchAction(action) {
  const pitchCurve = getPitchCurve();
  if (!pitchCurve.enabled) return false;
  const hasManual = pitchCurve.anchorPoints.length > 0
    || (pitchCurve.bakedSegments || []).length > 0;
  if (!hasManual) return false;

  const selection = [...getSelectedAnchorIndices()];
  const selectionIsUseful = selection.length > 0;

  const before = clonePitchCurveState();
  let changed = false;
  switch (action) {
    case 'up':
      changed = transposePitchCurve(1, selectionIsUseful ? selection : undefined) > 0;
      break;
    case 'down':
      changed = transposePitchCurve(-1, selectionIsUseful ? selection : undefined) > 0;
      break;
    case 'quantize':
      changed = quantizePitchCurve(1) > 0;
      break;
    case 'simplify':
      changed = simplifyPitchCurve(8).removed > 0;
      break;
    case 'smooth':
      // 选区平滑：选中就只平滑选中（至少 3 个才有邻域意义），否则全部
      changed = smoothPitchCurve(50, selectionIsUseful && selection.length >= 3 ? selection : undefined) > 0;
      break;
    default:
      return false;
  }
  if (!changed) return false;

  const after = clonePitchCurveState();
  history.push({
    undo() { applyPitchCurveSnapshot(before); render(); scheduleAutoSave(); },
    redo() { applyPitchCurveSnapshot(after); render(); scheduleAutoSave(); },
  });
  render();
  scheduleAutoSave();
  return true;
}

/**
 * 绑定批量下拉与快捷键。与 setupEventListeners 分开，方便单测/截图脚本单独调用。
 */
export function setupPitchBatchTools() {
  const select = document.getElementById('pitch-batch-action');
  if (select && !select.dataset.bound) {
    select.dataset.bound = '1';
    select.addEventListener('change', () => {
      const action = select.value;
      select.value = ''; // 立即复位：同一个动作可以连续执行（例如连按两次 +1）
      if (action) runPitchBatchAction(action);
    });
  }

  if (!window.__sxsePitchBatchKeys) {
    window.__sxsePitchBatchKeys = true;
    document.addEventListener('keydown', (e) => {
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (getCurrentParamMode() !== 'Pitch') return;
      // Alt+↑ / Alt+↓ = 整体移调 1 个半音（选中则只动选中）
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        runPitchBatchAction(e.key === 'ArrowUp' ? 'up' : 'down');
      }
    });
  }
}
