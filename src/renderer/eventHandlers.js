import { state, dom, trackManager, history, setTimeDisplay } from './state.js';
import {
  SINGER_ROW_HEIGHT,
  HEADER_HEIGHT,
} from './constants.js';
import { t } from '../i18n/index.js';
import { updateProjectSettings, saveProject, saveProjectAs, loadProject, showSingerSelectDialog, markDirty, addAccompanimentFromFile } from './projectManager.js';
import { playAll, pausePlayback, stopPlayback, resynthesizePlayback, exportAll, getCurrentPlaybackSeconds, getPlaybackContentEndSeconds, startAudioPlayback, hasReusablePlaybackAudio } from './audioPlayback.js';
import { TRANSPORT, getTransportState } from './transport.js';
import { formatTime } from './uiControls.js';
import { getBeatWidth, renderFragmentTimeline, refreshAll, isExportAvailable, playbackTimeToX, xToPlaybackTime, PLAYHEAD_HIT_WIDTH, drawPausedPlayheadAt, markPlayheadFollowActivity, markPlayheadFollowViewportGesture, setPlayheadFollowPointerDown, clearPlayheadFollowPointerDown, markUserViewActivity, pauseFollow, resetFollowAnchor, getMaxFragmentScrollX } from './timelineRenderer.js';
import { openFragmentEditor, finishDrag, handleAudioToMidi, handleImportMidi } from './fragmentOperations.js';
import { showConfirmDialog } from '../alertDialog.js';
import { exportProjectLrc } from './lrcExport.js';
import { exportProjectMidi } from './midiExport.js';
import { showMcpSetupDialog } from './mcpSetupDialog.js';
import { showEnvCheckDialog } from './envCheckDialog.js';
import { appendPluginContextItems, pluginContextItems } from './plugins/contributionContextMenu.js';
import { showTimelineLoupe, hideTimelineLoupe, isTimelineHeaderAt, findFragmentForPointer, computeTimelinePanScroll, computeLoupePanFocus, computeTimelineEdgeScroll, getLoupePlotWidth } from './timelineLoupe.js';

// Click-vs-drag tracking for fragment selection
let _clickStartPos = null;
const CLICK_THRESHOLD = 3;

// 拖拽期间同步分片边界给编辑器的节流间隔。每个 rAF 都 invoke 一次
// updateFragmentBounds 会带来持续的跨进程开销；30Hz 足够让编辑器跟随，
// mouseup 时 finishDrag 再做一次精确同步。
const BOUNDS_SYNC_INTERVAL_MS = 32;
let _lastBoundsSyncAt = -Infinity;

// Playhead drag state — 拖拽进度条时记录是否在拖拽 playhead
let _isPlayheadDragging = false;
let _suppressPanContextMenu = false;
// 拖拽开始时是否正在播放。mouseup 时若为 true，则从新位置恢复播放。
// 拖拽期间只更新视觉（不重启 source），避免每次 mousemove 重启播放导致卡顿。
let _wasPlayingBeforeDrag = false;
// 非拖拽悬停 mousemove 的 rAF 合并：只保留最新一次坐标，
// 每帧最多更新一次放大镜 / cursor，避免高频事件里反复做命中测试与样式写。
let _hoverRaf = 0;
let _hoverPending = null;

// fragmentContainer 的 bounding rect 缓存。mousemove / wheel 是高频路径，
// 每次都 getBoundingClientRect() 会强制同步 layout（reflow），造成明显掉帧。
// 仅在布局真正可能变化（resize / relayout / 面板折叠）时失效。
let _fragmentCanvasRectCache = null;
function _getFragmentCanvasRect() {
  if (!_fragmentCanvasRectCache) {
    _fragmentCanvasRectCache = dom.fragmentCanvas.getBoundingClientRect();
  }
  return _fragmentCanvasRectCache;
}
let _fragmentContainerRectCache = null;
export function _getFragmentContainerRect() {
  if (!_fragmentContainerRectCache) {
    _fragmentContainerRectCache = dom.fragmentContainer.getBoundingClientRect();
  }
  return _fragmentContainerRectCache;
}
export function _invalidateContainerRect() {
  _fragmentContainerRectCache = null;
  _fragmentCanvasRectCache = null;
}
// rAF 节流：mousemove 触发频率高于刷新率，合并同一帧内的多次 playhead 视觉更新。
// _playheadDragRaf 标记是否有 pending 的 rAF 回调；
// _playheadDragPendingSeconds 记录最新一次 mousemove 计算出的秒数，供 rAF 回调读取。
let _playheadDragRaf = 0;
let _playheadDragPendingSeconds = 0;

// 拖动播放头到视口边缘时按距离加速自动滚屏（DAW 行为）。
const EDGE_SCROLL_ZONE_PX = 32;
const EDGE_SCROLL_MAX_SPEED_PX_S = 1500;
const EDGE_SCROLL_MAX_DT_S = 0.05;
let _edgeScrollRaf = 0;
let _edgeScrollLastTs = 0;
let _panEdgeScrollRaf = 0;
let _panEdgeScrollLastTs = 0;
// P3: 滚到边界后循环会停；只有指针曾回到中间区再进入边缘才重启，避免边界处每帧空转。
let _edgeScrollWasCentered = true;
// 最近一次拖拽指针位置，供边缘滚屏与放大镜共用。
let _dragClientX = 0;
let _dragClientY = 0;

/**
 * 计算当前播放头在 fragment canvas 内部坐标系下的 X。
 * 播放中：实时计算；未播放：使用 playbackPauseOffset。
 */
function _getCurrentPlayheadX() {
  return playbackTimeToX(getCurrentPlaybackSeconds());
}

function _showFragmentLoupe(fragment, pointer, mode, activeEdge = null, playheadSeconds = getCurrentPlaybackSeconds(), focusBeat = null) {
  const beatWidth = getBeatWidth();
  const x = _mouseToCanvasX(pointer);
  let resolvedFocusBeat = focusBeat ?? x / beatWidth - fragment.startTime;
  if (activeEdge === 'left') resolvedFocusBeat = 0;
  if (activeEdge === 'right') resolvedFocusBeat = fragment.duration;
  const secondsPerBeat = 60 / (state.project.bpm || 120);
  showTimelineLoupe({
    fragment,
    focusBeat: resolvedFocusBeat,
    mode,
    activeEdge,
    playheadSeconds,
    anchorX: pointer.clientX,
    anchorY: pointer.clientY,
    bounds: _getFragmentContainerRect(),
    bpm: state.project.bpm || 120,
    timeSignature: state.project.timeSignature,
    projectStart: fragment.startTime * secondsPerBeat,
    viewBeats: getLoupePlotWidth() / beatWidth,
  });
}

function _updateSeekLoupe() {
  const pointer = { clientX: _dragClientX, clientY: _dragClientY };
  const x = _mouseToCanvasX(pointer);
  const y = _mouseToCanvasY(pointer);
  const fragment = findFragmentForPointer(
    trackManager.getFragments(),
    trackManager.getSingers(),
    x,
    y,
    getBeatWidth(),
  );
  if (fragment) _showFragmentLoupe(fragment, pointer, 'seek', null, state.playbackPauseOffset);
  else hideTimelineLoupe();
}

function _updateFragmentLoupe(pointer) {
  const drag = state.dragState;
  if (!drag) {
    hideTimelineLoupe();
    return;
  }
  let fragment = drag.fragment;
  if (!fragment && drag.type === 'pan') {
    fragment = findFragmentForPointer(
      trackManager.getFragments(),
      trackManager.getSingers(),
      _mouseToCanvasX(pointer),
      _mouseToCanvasY(pointer),
      getBeatWidth(),
    );
  }
  if (!fragment) {
    hideTimelineLoupe();
    return;
  }
  const previewFragment = drag.pendingUpdate
    ? { ...fragment, ...drag.pendingUpdate }
    : fragment;
  const activeEdge = drag.type === 'resize-left'
    ? 'left'
    : drag.type === 'resize-right' ? 'right' : null;
  const focusBeat = drag.type === 'pan' && drag.panMode === 'loupe'
    ? drag.loupeFocusBeat
    : null;
  const loupePointer = drag.type === 'pan' && drag.panMode === 'loupe'
    ? { clientX: drag.anchorX, clientY: drag.anchorY }
    : pointer;
  _showFragmentLoupe(previewFragment, loupePointer, 'fragment', activeEdge, getCurrentPlaybackSeconds(), focusBeat);
}

/**
 * 非拖拽悬停的合并刷新：读取最新一次 mousemove 坐标，更新光标 / 放大镜。
 * 拖拽或 playhead 拖拽开始后直接丢弃，避免与拖拽路径抢状态。
 */
function _processHoverMove() {
  _hoverRaf = 0;
  const pending = _hoverPending;
  _hoverPending = null;
  if (!pending || _isPlayheadDragging || state.dragState) return;

  const x = _mouseToCanvasX(pending);
  const y = _mouseToCanvasY(pending);
  const playheadX = _getCurrentPlayheadX();
  // 空工程 / 0 秒 / 未播放时播放头同样可见可拖（DAW 契约），不再用音频/位置前置条件。
  const onPlayhead = Math.abs(x - playheadX) <= PLAYHEAD_HIT_WIDTH / 2;
  const onHeader = isTimelineHeaderAt(y);
  const fragment = onHeader
    ? findFragmentForPointer(
      trackManager.getFragments(),
      trackManager.getSingers(),
      x,
      y,
      getBeatWidth(),
    )
    : null;
  dom.fragmentCanvas.style.cursor = onPlayhead || onHeader ? 'ew-resize' : 'default';
  if (fragment) _showFragmentLoupe(fragment, pending, 'inspect');
  else hideTimelineLoupe();
}

/**
 * 把鼠标事件的 clientX 转换为 fragment canvas 内部 X 坐标。
 * Canvas is viewport-sized, so convert viewport coordinates back to the
 * virtual timeline by adding the current scroll offset.
 */
function _mouseToCanvasX(e) {
  const rect = _getFragmentCanvasRect();
  return e.clientX - rect.left + state.fragmentScrollX;
}

function _mouseToCanvasY(e) {
  const rect = _getFragmentCanvasRect();
  return e.clientY - rect.top + state.fragmentScrollY;
}

/**
 * 把 canvas 内部 X 坐标转换为可播放的秒数，并截断到 [0, duration - 0.05]。
 * 余量 50ms 防止拖拽到接近末尾时 source.start(0, offset) 几乎立即结束触发 onended
 * 重置位置到 0，导致 playhead 从拖拽位置跳回开头。
 * duration 取统一可播内容末尾（含长于人声的伴奏尾奏）。
 */
function _canvasXToClampedSeconds(x) {
  const seconds = xToPlaybackTime(x);
  const duration = getPlaybackContentEndSeconds();
  if (duration <= 0) {
    return Math.max(0, seconds);
  }
  // 短音频 fallback：若音频本身不足 100ms，余量缩减到 duration / 2
  const margin = duration > 0.1 ? 0.05 : duration * 0.5;
  return Math.max(0, Math.min(duration - margin, seconds));
}

/**
 * 拖拽期间只更新视觉（不重启 source）。
 * 更新 state.playbackPauseOffset（作为 mouseup 后恢复播放的起点）、
 * 绘制暂停态 playhead、更新时间显示。
 * playhead 绘制走 rAF 节流：mousemove 频率高于刷新率，合并同一帧内的多次更新，
 * 避免分片变长后大 canvas 重复 clearRect/drawImage 造成掉帧。
 */
function _updatePlayheadVisual(seconds) {
  state.playbackPauseOffset = seconds;
  setTimeDisplay(formatTime(seconds));
  _updateSeekLoupe();
  _playheadDragPendingSeconds = seconds;
  if (!_playheadDragRaf) {
    _playheadDragRaf = requestAnimationFrame(() => {
      _playheadDragRaf = 0;
      drawPausedPlayheadAt(_playheadDragPendingSeconds);
    });
  }
}

/**
 * 结束拖拽：若拖拽前正在播放，从当前位置恢复播放。
 * 取消 pending rAF 并立即绘制最终位置，确保 mouseup 后 playhead 视觉与播放起点一致。
 */
function _endPlayheadDrag() {
  if (!_isPlayheadDragging) return;
  _isPlayheadDragging = false;
  _stopEdgeScroll();
  _detachPlayheadDragWindowListeners();
  hideTimelineLoupe();
  if (_playheadDragRaf) {
    cancelAnimationFrame(_playheadDragRaf);
    _playheadDragRaf = 0;
  }
  drawPausedPlayheadAt(state.playbackPauseOffset);
  // 松手：以新视口/新播放头位置重建跟随锚点，避免下一帧立即跳页。
  resetFollowAnchor();
  if (_wasPlayingBeforeDrag) {
    _wasPlayingBeforeDrag = false;
    if (state.isSynthesizing) {
      // 流式推理进行中拖拽播放头：此刻没有任何可复用的整段音频（chunk 是边合成
      // 边播、播完即丢的），startAudioPlayback 会因 currentAudioData 为空而静默
      // return —— 界面就卡在"暂停"：播放头停在新位置，按 Play 也没反应
      // （playAll 的 isSynthesizing 重入保护把点击吞掉），只能等推理自己跑完。
      // 这里直接放弃这一轮、从拖拽位置重来：主进程的分段缓存让已经推理过的
      // 分段几乎瞬时命中，不会再从零算一遍。
      // 注意不能看 getTransportState()：pausePlayback 已经把传输条改成 PAUSED，
      // 这里只能靠 state.isSynthesizing 判断"还有一轮推理在跑"。
      void playAll();
    } else if (hasReusablePlaybackAudio()) {
      // 与 btnPlay 同一套判定：输入已经变了的话，续播旧 buffer 就是播错声音，
      // 此时走 playAll 重新合成（主进程分段缓存让已算过的部分几乎瞬时命中）。
      startAudioPlayback(state.playbackPauseOffset);
    } else {
      void playAll();
    }
  }
}

// 边缘自动滚屏：以 fragmentContainer 的视口为边界，指针距边缘越近滚动越快。
// 与「分页跟随」互斥——拖拽开始已 pauseFollow()，tickPlayheadFollow 在拖拽态直接 return。
function _applyEdgeScrollAtPointer() {
  const rect = _getFragmentContainerRect();
  return computeTimelineEdgeScroll(
    _dragClientX,
    rect.left,
    rect.right,
    EDGE_SCROLL_ZONE_PX,
    EDGE_SCROLL_MAX_SPEED_PX_S,
  );
}

function _edgeScrollTick(ts) {
  if (!_isPlayheadDragging) { _edgeScrollRaf = 0; return; }
  // dt 上限：窗口挂起后第一帧可能间隔很久，钳住避免一次跳一大段。
  const dt = _edgeScrollLastTs
    ? Math.min(EDGE_SCROLL_MAX_DT_S, Math.max(0, (ts - _edgeScrollLastTs) / 1000))
    : 0;
  _edgeScrollLastTs = ts;

  const { dir, speed } = _applyEdgeScrollAtPointer();
  if (dir !== 0 && speed > 0 && dt > 0) {
    const prevScroll = state.fragmentScrollX;
    const maxScroll = getMaxFragmentScrollX();
    const nextScroll = Math.max(0, Math.min(maxScroll, prevScroll + dir * speed * dt));
    if (nextScroll !== prevScroll) {
      state.fragmentScrollX = nextScroll;
      // 关键顺序：先用最新指针位置 + 新 scrollX 算出时间、更新 playbackPauseOffset 与
      // _lastPlayheadSeconds（drawPausedPlayheadAt 内部会写），再重绘时间轴。
      // 若先 render 再更新，会用旧位置画一帧播放头，产生跳动。
      const x = _dragClientX - _getFragmentCanvasRect().left + state.fragmentScrollX;
      // 不走 _updatePlayheadVisual：它调度的暂停播放头 rAF 在这里是多余的
      // （下面的 renderFragmentTimeline 末尾会同步重画暂停态播放头），
      // 边缘滚动每 tick 会白白多画一次播放头画布。只更新状态与 loupe。
      state.playbackPauseOffset = _canvasXToClampedSeconds(x);
      setTimeDisplay(formatTime(state.playbackPauseOffset));
      _updateSeekLoupe();
      renderFragmentTimeline();
    }
    // 到达滚动上限且无法继续：停止循环（方向被 clamp 掉）
    if (nextScroll === prevScroll && (dir < 0 ? prevScroll <= 0 : prevScroll >= maxScroll)) {
      _edgeScrollRaf = 0;
      return;
    }
  }
  _edgeScrollRaf = requestAnimationFrame(_edgeScrollTick);
}

function _startEdgeScroll() {
  if (_edgeScrollRaf) return;
  _edgeScrollLastTs = 0;
  _edgeScrollRaf = requestAnimationFrame(_edgeScrollTick);
}

function _stopEdgeScroll() {
  if (_edgeScrollRaf) {
    cancelAnimationFrame(_edgeScrollRaf);
    _edgeScrollRaf = 0;
  }
  _edgeScrollLastTs = 0;
}

function _panEdgeScrollTick(ts) {
  const drag = state.dragState;
  if (!drag || drag.type !== 'pan' || drag.panMode !== 'loupe' || !drag.panStarted) {
    _panEdgeScrollRaf = 0;
    return;
  }
  const dt = _panEdgeScrollLastTs
    ? Math.min(EDGE_SCROLL_MAX_DT_S, Math.max(0, (ts - _panEdgeScrollLastTs) / 1000))
    : 0;
  _panEdgeScrollLastTs = ts;
  const { dir, speed } = _applyEdgeScrollAtPointer();
  if (dir !== 0 && speed > 0 && dt > 0) {
    const prevScroll = state.fragmentScrollX;
    const maxScroll = getMaxFragmentScrollX();
    const nextScroll = Math.max(0, Math.min(maxScroll, prevScroll + dir * speed * dt));
    if (nextScroll !== prevScroll) {
      const scrollDelta = nextScroll - prevScroll;
      state.fragmentScrollX = nextScroll;
      // 边缘滚动与鼠标位移是两个独立输入流：滚动增量单独记账，再用与
      // mousemove 相同的公式重算焦点。两者自然叠加，且滚动贡献不会被
      // 下一帧 mousemove 的固定基准重算抹掉。
      drag.loupeEdgeScrollDelta += scrollDelta;
      const beatWidth = getBeatWidth();
      const focusBeat = computeLoupePanFocus(
        drag.loupeInitialFocusBeat + drag.loupeEdgeScrollDelta / beatWidth,
        _dragClientX - drag.startClientX,
        _dragClientY - drag.startClientY,
        drag.fragment.duration,
        0,
        beatWidth,
      );
      if (focusBeat !== null) drag.loupeFocusBeat = focusBeat;
      markUserViewActivity();
      renderFragmentTimeline();
      _updateFragmentLoupe({ clientX: _dragClientX, clientY: _dragClientY });
    }
    if (nextScroll === prevScroll && (dir < 0 ? prevScroll <= 0 : prevScroll >= maxScroll)) {
      _panEdgeScrollRaf = 0;
      return;
    }
  }
  _panEdgeScrollRaf = requestAnimationFrame(_panEdgeScrollTick);
}

function _startPanEdgeScroll() {
  if (_panEdgeScrollRaf) return;
  _panEdgeScrollLastTs = 0;
  _panEdgeScrollRaf = requestAnimationFrame(_panEdgeScrollTick);
}

function _stopPanEdgeScroll() {
  if (_panEdgeScrollRaf) {
    cancelAnimationFrame(_panEdgeScrollRaf);
    _panEdgeScrollRaf = 0;
  }
  _panEdgeScrollLastTs = 0;
}

// Window 级拖拽跟踪：playhead 拖拽期间把 mousemove/mouseup 挂到 window，
// 指针越出 canvas（甚至窗口）边界后仍持续跟踪，位置由 _canvasXToClampedSeconds
// clamp 到真实边界（0 或 duration - margin）。
// 此前依赖 canvas mouseleave 终结拖拽：快速拖出左边界时，最后一次落在 canvas
// 内侧的 mousemove 采样成为终值——拖得越快，该采样离边界越远（事件采样间隔 ×
// 速度），造成归零残留约 0.08~0.13s。
function _onWindowPlayheadDragMove(e) {
  if (!_isPlayheadDragging) return;
  _dragClientX = e.clientX;
  _dragClientY = e.clientY;
  const x = _mouseToCanvasX(e);
  _updatePlayheadVisual(_canvasXToClampedSeconds(x));
  // P3: 滚到边界后循环已停（_edgeScrollRaf=0）。若指针回到中间区再进入边缘，
  // 重启滚屏循环；仅在中间区重置标志，避免停在边界时每帧启停空转。
  const { dir } = _applyEdgeScrollAtPointer();
  if (dir === 0) {
    _edgeScrollWasCentered = true;
  } else if (_edgeScrollWasCentered && !_edgeScrollRaf) {
    _edgeScrollWasCentered = false;
    _startEdgeScroll();
  }
}
function _onWindowPlayheadDragUp() {
  _endPlayheadDrag();
}
function _attachPlayheadDragWindowListeners() {
  window.addEventListener('mousemove', _onWindowPlayheadDragMove);
  window.addEventListener('mouseup', _onWindowPlayheadDragUp);
  // 兜底：拖拽中窗口失焦（如 Alt+Tab）时收尾，避免拖拽状态卡死
  window.addEventListener('blur', _onWindowPlayheadDragUp);
  // pointercancel：触控/笔被系统取消时同样收尾并停掉边缘滚屏
  window.addEventListener('pointercancel', _onWindowPlayheadDragUp);
}
function _detachPlayheadDragWindowListeners() {
  window.removeEventListener('mousemove', _onWindowPlayheadDragMove);
  window.removeEventListener('mouseup', _onWindowPlayheadDragUp);
  window.removeEventListener('blur', _onWindowPlayheadDragUp);
  window.removeEventListener('pointercancel', _onWindowPlayheadDragUp);
}

// BPM and time signature inputs
dom.bpmInput.addEventListener('change', () => {
  updateProjectSettings();
  refreshAll();
});
dom.timeSigNum.addEventListener('change', () => {
  updateProjectSettings();
  refreshAll();
});
dom.timeSigDen.addEventListener('change', () => {
  updateProjectSettings();
  refreshAll();
});

// Transport controls
//
// 三个按钮的语义严格分工（状态派生见 renderer/transport.js）：
//   Play  —— idle/paused：合成并播放、或从暂停位置继续；合成中：**取消**
//   Pause —— 仅播放中可用
//   Stop  —— 任何有音频/有任务的状态可用，回到起点
// 此前 Pause 在暂停态还兼了一份"继续播放"的职责，与 Play 完全重复，
// 视觉上表现为并排两个播放图标，因此这里删掉了那个分支。
dom.btnPlay.addEventListener('click', async () => {
  const st = getTransportState();
  // 合成/加载模型期间，Play 是"取消"（按钮本身保持可点，不再 disabled ——
  // 否则用户在数秒的等待里没有任何出口）。
  if (st === TRANSPORT.SYNTHESIZING || st === TRANSPORT.LOADING) {
    stopPlayback();
    return;
  }
  if (st === TRANSPORT.PLAYING) return; // 播放中由 Pause 接管

  const fragments = trackManager.getFragments();
  // 仅伴奏轨、无分片的工程也必须能播放（playAll 已支持纯伴奏路径）。
  const hasAccompaniment = trackManager.getSingers().some(s => s.type === 'accompaniment');
  if (fragments.length === 0 && !hasAccompaniment) {
    const { showAlertDialog } = await import('../alertDialog.js');
    showAlertDialog(t('main.noFragmentsToPlay'));
    return;
  }
  // 还有一轮推理在跑（流式播放中被拖拽/暂停后传输条已是 PAUSED，不再是
  // SYNTHESIZING，上面的"取消"分支拦不住）：Play 必须放弃旧会话、从当前起点
  // 重来。不能走下面的"有缓存就续播"——currentAudioData 要么为空（首轮流式），
  // 要么是上一轮的旧混音，与正在推理的内容不一致。
  if (state.isSynthesizing) {
    await playAll();
    return;
  }
  // 已有缓存、且缓存对应的输入就是当前输入：从暂停位置恢复播放（无需重新合成）。
  // 只看 currentAudioData 非空是不够的 —— 分片被拖到别的歌手轨道、音符/音高
  // 曲线/音色文件改过之后，这份音频仍然是"改动前"的，直接续播就是播错声音。
  // 判定交给 hasReusablePlaybackAudio()（签名对比，见 renderer/audioSignature.js）。
  // 停止只复位播放位置，不再丢弃渲染结果 —— 再按 Play 会直接续播；输入改过
  // 时签名失配，仍会重新合成。想在同输入下再要一版，用 Retake。
  if (hasReusablePlaybackAudio()) {
    await startAudioPlayback(state.playbackPauseOffset);
  } else {
    await playAll();
  }
});

dom.btnPause.addEventListener('click', async () => {
  if (state.isPlaying) pausePlayback();
});

dom.btnStop.addEventListener('click', () => {
  stopPlayback();
  setTimeDisplay(formatTime(0));
});

// 重新合成（AI Retake）：同输入重跑一遍，拿不同噪声下的另一版演唱。
// 与 Stop + Play 的区别在于它主动丢弃缓存，不依赖运行期随机性 —— 否则
// 主进程 mel 缓存会直接命中，用户点十次也听不到任何变化。
dom.btnRetake.addEventListener('click', () => {
  void resynthesizePlayback();
});

// Project save/load/export
// Save is triggered via menu (File → Save, Ctrl+S) or the menu-request IPC.
dom.btnLoad.addEventListener('click', async () => {
  await loadProject();
  refreshAll();
});

dom.btnExport.addEventListener('click', async () => {
  // 空工程时按钮已置灰（title 说明原因），这里只是兜底，避免快捷键/脚本绕过
  if (!isExportAvailable()) return;
  await exportAll();
});

if (dom.btnExportLrc) {
  dom.btnExportLrc.addEventListener('click', () => {
    if (!isExportAvailable()) return;
    exportProjectLrc();
  });
}

// Add singer
dom.btnAddSinger.addEventListener('click', () => {
  showSingerSelectDialog(null);
});

// Import accompaniment audio file
if (dom.btnImportAccompaniment) {
  dom.btnImportAccompaniment.addEventListener('click', async () => {
    await addAccompanimentFromFile();
    refreshAll();
  });
}

// Open the Singer Market window (browse / upload / download community singers)
dom.btnOpenSingerMarket.addEventListener('click', () => {
  if (window.electronAPI?.openSingerMarket) {
    window.electronAPI.openSingerMarket();
  }
});

// 「导入 MIDI」「音频转 MIDI」由 Electron 原生「文件」菜单发信号触发，
// 注册见下方 onMainMenuImportMidiRequest / onMainMenuAudioToMidiRequest，
// 不再有横向工具栏按钮的点击绑定。

// Fragment canvas mouse events
dom.fragmentCanvas.addEventListener('mousedown', (e) => {
  // 统一使用虚拟时间轴坐标系：canvas 是视口尺寸、绘制时 ctx.translate(-scrollX, -scrollY)，
  // 事件坐标必须加回滚动偏移，否则滚动后播放头/分片/伴奏的命中测试全部错位。
  const rect = _getFragmentCanvasRect();
  const x = e.clientX - rect.left + state.fragmentScrollX;
  const y = e.clientY - rect.top + state.fragmentScrollY;

  const singers = trackManager.getSingers();
  const fragments = trackManager.getFragments();
  const beatWidth = getBeatWidth();

  // Record click position for click-vs-drag detection
  _clickStartPos = { x: e.clientX, y: e.clientY };

  if (e.button === 2) {
    _clickStartPos = null;
    _dragClientX = e.clientX;
    _dragClientY = e.clientY;
    _suppressPanContextMenu = false;
    state.fragmentDragSnapshot = null;
    const fragment = findFragmentForPointer(fragments, singers, x, y, beatWidth);
    const initialFocusBeat = fragment ? x / beatWidth - fragment.startTime : null;
    state.dragState = {
      type: 'pan',
      panMode: e.shiftKey ? 'timeline' : 'loupe',
      fragment,
      anchorX: e.clientX,
      anchorY: e.clientY,
      startClientX: e.clientX,
      startClientY: e.clientY,
      originalScrollX: state.fragmentScrollX,
      originalScrollY: state.fragmentScrollY,
      loupeFocusBeat: initialFocusBeat,
      // 放大镜平移的固定基准：记录拖拽起点焦点，不能被每帧焦点覆盖，
      // 否则累计位移会被重复叠加，焦点沿平方级漂移。
      loupeInitialFocusBeat: initialFocusBeat,
      // 边缘自动滚动的累计像素位移，单独记账以免被固定基准重算抹掉。
      loupeEdgeScrollDelta: 0,
      panStarted: false,
    };
    dom.fragmentCanvas.style.cursor = 'grabbing';
    if (fragment) _updateFragmentLoupe(e);
    return;
  }

  // 左键点击播放头三角形手柄或 header 区域 → 开始拖拽设置/跳转播放位置
  // 优先级高于分片拖拽，避免 playhead 卡在分片边缘时无法拖动
  // 拖拽期间只更新视觉（不重启 source），mouseup 时若之前在播放则恢复播放。
  if (e.button === 0) {
    const playheadX = _getCurrentPlayheadX();
    // 与悬停命中一致：0 秒 / 空工程也能点击 header 定位、拖动播放头。
    const onPlayhead = Math.abs(x - playheadX) <= PLAYHEAD_HIT_WIDTH / 2;
    const onHeader = isTimelineHeaderAt(y);
    if (onPlayhead || onHeader) {
      const newSeconds = _canvasXToClampedSeconds(x);
      if (state.isPlaying) {
        _wasPlayingBeforeDrag = true;
        pausePlayback();
      } else {
        _wasPlayingBeforeDrag = false;
      }
      _isPlayheadDragging = true;
      _dragClientX = e.clientX;
      _dragClientY = e.clientY;
      // 拖拽期间暂停分页跟随，启动边缘自动滚屏；松手时 resetFollowAnchor() 重建锚点。
      pauseFollow();
      _edgeScrollWasCentered = true;
      _attachPlayheadDragWindowListeners();
      _startEdgeScroll();
      _updatePlayheadVisual(newSeconds);
      return;
    }
  }

  for (let i = 0; i < singers.length; i++) {
    const singerY = i * SINGER_ROW_HEIGHT + HEADER_HEIGHT;

    if (y >= singerY && y < singerY + SINGER_ROW_HEIGHT) {
      const singer = singers[i];
      const singerId = singer.id;
      if (singer.type === 'accompaniment' && singer.audioDuration > 0) {
        const accStart = singer.accompanimentStartTime || 0;
        const accDurationBeats = singer.audioDuration / 60 * state.project.bpm;
        const accX = accStart * beatWidth;
        const accWidth = Math.max(2, accDurationBeats * beatWidth);
        if (x >= accX && x <= accX + accWidth) {
          state.dragState = { type: 'move-accompaniment', singer, startX: x, originalStart: accStart };
          state.fragmentDragSnapshot = { startTime: accStart };
          return;
        }
      }
      const singerFragments = fragments.filter(f => f.singerId === singerId);

      for (const fragment of singerFragments) {
        const fragX = fragment.startTime * beatWidth;
        const fragWidth = fragment.duration * beatWidth;

        if (x >= fragX - 4 && x <= fragX + 4) {
          state.dragState = { type: 'resize-left', fragment, startX: x, originalStart: fragment.startTime, originalDuration: fragment.duration };
          state.fragmentDragSnapshot = { startTime: fragment.startTime, duration: fragment.duration };
          _updateFragmentLoupe(e);
          return;
        }
        if (x >= fragX + fragWidth - 4 && x <= fragX + fragWidth + 4) {
          state.dragState = { type: 'resize-right', fragment, startX: x, originalStart: fragment.startTime, originalDuration: fragment.duration };
          state.fragmentDragSnapshot = { startTime: fragment.startTime, duration: fragment.duration };
          _updateFragmentLoupe(e);
          return;
        }
        if (x >= fragX && x <= fragX + fragWidth) {
          state.dragState = { type: 'move', fragment, startX: x, startY: y, originalStart: fragment.startTime, originalSingerId: fragment.singerId };
          state.fragmentDragSnapshot = { startTime: fragment.startTime, duration: fragment.duration, singerId: fragment.singerId };
          _updateFragmentLoupe(e);
          return;
        }
      }
    }
  }

  // Clicked on empty area → deselect fragment
  state.selectedFragmentId = null;
  renderFragmentTimeline();
});

dom.fragmentCanvas.addEventListener('mousemove', (e) => {
  // 拖拽 playhead 时的移动更新由 window 级监听 _onWindowPlayheadDragMove 统一处理
  // （本事件会冒泡到 window），此处只负责非拖拽态的悬停光标/放大镜。
  if (_isPlayheadDragging) return;

  if (!state.dragState) {
    // 非拖拽悬停：合并到下一帧统一处理，只保留最新坐标。
    _hoverPending = { clientX: e.clientX, clientY: e.clientY };
    if (!_hoverRaf) _hoverRaf = requestAnimationFrame(_processHoverMove);
    return;
  }

  const x = _mouseToCanvasX(e);
  const y = _mouseToCanvasY(e);
  const beatWidth = getBeatWidth();
  const dx = state.dragState.type === 'pan' ? 0 : (x - state.dragState.startX) / beatWidth;

  let pendingUpdate = null;
  if (state.dragState.type === 'pan') {
    _dragClientX = e.clientX;
    _dragClientY = e.clientY;
    const threshold = state.dragState.panStarted ? 0 : CLICK_THRESHOLD;
    if (state.dragState.panMode === 'loupe') {
      if (!state.dragState.fragment) return;
      // 基准固定为拖拽起点焦点，叠加边缘滚动累计位移；delta 是相对起点的累计
      // 鼠标位移。这样焦点与鼠标线性对应，不会逐帧重复叠加同一段路程。
      const focusBeat = computeLoupePanFocus(
        state.dragState.loupeInitialFocusBeat
          + state.dragState.loupeEdgeScrollDelta / beatWidth,
        e.clientX - state.dragState.startClientX,
        e.clientY - state.dragState.startClientY,
        state.dragState.fragment.duration,
        threshold,
        beatWidth,
      );
      if (focusBeat === null) return;
      state.dragState.loupeFocusBeat = focusBeat;
    } else {
      const pan = computeTimelinePanScroll(
        state.dragState.originalScrollX,
        state.dragState.originalScrollY,
        state.dragState.startClientX,
        state.dragState.startClientY,
        e.clientX,
        e.clientY,
        threshold,
      );
      if (!pan) return;
      state.fragmentScrollX = pan.x;
      state.fragmentScrollY = pan.y;
      markUserViewActivity();
    }
    state.dragState.panStarted = true;
    _suppressPanContextMenu = true;
    if (state.dragState.panMode === 'loupe') _startPanEdgeScroll();
  } else if (state.dragState.type === 'move-accompaniment') {
    const newStart = Math.max(0, state.dragState.originalStart + dx);
    pendingUpdate = { accompanimentStartTime: Math.round(newStart * 4) / 4 };
  } else if (state.dragState.type === 'move') {
    const newStart = Math.max(0, state.dragState.originalStart + dx);
    pendingUpdate = { startTime: Math.round(newStart * 4) / 4 };

    const singers = trackManager.getSingers();
    for (let i = 0; i < singers.length; i++) {
      const singerY = i * SINGER_ROW_HEIGHT + HEADER_HEIGHT;
      if (y >= singerY && y < singerY + SINGER_ROW_HEIGHT) {
        const targetSingerId = singers[i].id;
        if (targetSingerId !== state.dragState.fragment.singerId) {
          pendingUpdate.singerId = targetSingerId;
          pendingUpdate.color = singers[i].color;
        }
        break;
      }
    }
  } else if (state.dragState.type === 'resize-right') {
    const newDuration = Math.max(0.25, state.dragState.originalDuration + dx);
    pendingUpdate = { duration: Math.round(newDuration * 4) / 4 };
  } else if (state.dragState.type === 'resize-left') {
    const originalEnd = state.dragState.originalStart + state.dragState.originalDuration;
    const newStart = state.dragState.originalStart + dx;
    const alignedStart = Math.max(0, Math.round(newStart * 4) / 4);
    const newDuration = originalEnd - alignedStart;
    if (newDuration >= 0.25) pendingUpdate = { startTime: alignedStart, duration: newDuration };
  }

  // Coalesce high-frequency mousemove events. Applying track updates only once
  // per animation frame keeps long-fragment drags responsive and avoids IPC spam.
  if (pendingUpdate) state.dragState.pendingUpdate = pendingUpdate;
  _updateFragmentLoupe(e);

  // Loupe-only right-drag pan mutates nothing the main timeline renders from
  // (loupeFocusBeat only; scrollX/scrollY untouched) — the loupe redraws itself
  // on its own rAF via _showFragmentLoupe, so a full main-canvas repaint here
  // would be 60 full redraws per second for a 360x188 overlay. Gate it: skip
  // the main render while a loupe pan is in flight with no track update pending.
  const loupePanOnly = state.dragState?.type === 'pan'
    && state.dragState.panMode === 'loupe'
    && !state.dragState.pendingUpdate;
  if (loupePanOnly) return;

  if (!state.renderPending) {
    state.renderPending = true;
    requestAnimationFrame(() => {
      if (state.dragState?.pendingUpdate) {
        const update = state.dragState.pendingUpdate;
        state.dragState.pendingUpdate = null;
        if (state.dragState.type === 'move-accompaniment') {
          trackManager.updateSinger(state.dragState.singer.id, update);
        } else {
          trackManager.updateFragment(state.dragState.fragment.id, update);
        }
      }
      renderFragmentTimeline();
      // 跨进程同步降频：拖拽期间每 ~32ms 一次，mouseup 的 finishDrag
      // 仍会做最终精确同步（含换轨路由），编辑器跟随观感不受影响。
      if (window.electronAPI?.updateFragmentBounds && state.dragState?.fragment && state.dragState.type !== 'pan') {
        const now = performance.now();
        if (now - _lastBoundsSyncAt >= BOUNDS_SYNC_INTERVAL_MS) {
          _lastBoundsSyncAt = now;
          const frag = state.dragState.fragment;
          window.electronAPI.updateFragmentBounds(frag.id, {
            startTime: frag.startTime,
            duration: frag.duration,
          });
        }
      }
      state.renderPending = false;
    });
  }
});

dom.fragmentCanvas.addEventListener('mouseup', (e) => {
  hideTimelineLoupe();
  _stopPanEdgeScroll();
  dom.fragmentCanvas.style.cursor = 'default';
  if (e.button === 2 && state.dragState?.type === 'pan') {
    _clickStartPos = null;
    finishDrag();
    renderFragmentTimeline();
    return;
  }
  // 结束 playhead 拖拽：若拖拽前正在播放，从新位置恢复播放
  if (_isPlayheadDragging) {
    _endPlayheadDrag();
    return;
  }

  if (state.dragState?.type === 'move-accompaniment') {
    const singer = state.dragState.singer;
    const oldStart = state.fragmentDragSnapshot?.startTime ?? 0;
    const newStart = singer.accompanimentStartTime || 0;
    if (oldStart !== newStart) {
      const singerId = singer.id;
      history.push({
        undo() { trackManager.updateSinger(singerId, { accompanimentStartTime: oldStart }); renderFragmentTimeline(); markDirty(); },
        redo() { trackManager.updateSinger(singerId, { accompanimentStartTime: newStart }); renderFragmentTimeline(); markDirty(); },
      });
      markDirty();
    }
    state.dragState = null;
    state.fragmentDragSnapshot = null;
    _clickStartPos = null;
    renderFragmentTimeline();
    return;
  }

  // Check if this was a click (no significant movement) vs drag
  if (_clickStartPos && state.dragState) {
    const dx = e.clientX - _clickStartPos.x;
    const dy = e.clientY - _clickStartPos.y;
    if (Math.abs(dx) < CLICK_THRESHOLD && Math.abs(dy) < CLICK_THRESHOLD) {
      // It's a click — select the fragment
      const fragment = state.dragState.fragment;
      state.selectedFragmentId = fragment.id;
      state.dragState = null;
      state.fragmentDragSnapshot = null;
      _clickStartPos = null;
      renderFragmentTimeline();
      return;
    }
  }
  _clickStartPos = null;
  finishDrag();
});
dom.fragmentCanvas.addEventListener('mouseleave', () => {
  // 丢弃尚未执行的悬停刷新，避免鼠标已离开后又被 rAF 重新弹出放大镜。
  if (_hoverRaf) {
    cancelAnimationFrame(_hoverRaf);
    _hoverRaf = 0;
  }
  _hoverPending = null;
  hideTimelineLoupe();
  _stopPanEdgeScroll();
  dom.fragmentCanvas.style.cursor = 'default';
  if (state.dragState?.type === 'move-accompaniment') {
    markDirty();
    state.dragState = null;
    state.fragmentDragSnapshot = null;
  }
  _clickStartPos = null;
  // 注意：playhead 拖拽不能在这里终结——快速拖出边界时 mouseleave 会把最后一次
  // canvas 内侧采样定格为终值，造成归零残留（0.08~0.13s，取决于速度）。
  // 拖拽由 window 级 mouseup/blur（_onWindowPlayheadDragUp）收尾。
  finishDrag();
});

window.addEventListener('mouseup', (e) => {
  _stopPanEdgeScroll();
  if (e.button !== 2 || state.dragState?.type !== 'pan') return;
  hideTimelineLoupe();
  dom.fragmentCanvas.style.cursor = 'default';
  _clickStartPos = null;
  finishDrag();
  renderFragmentTimeline();
});

function _cancelPanOnFocusLoss() {
  hideTimelineLoupe();
  _stopPanEdgeScroll();
  if (state.dragState?.type !== 'pan') return;
  dom.fragmentCanvas.style.cursor = 'default';
  _clickStartPos = null;
  finishDrag();
  renderFragmentTimeline();
}

window.addEventListener('blur', _cancelPanOnFocusLoss);
window.addEventListener('pointercancel', _cancelPanOnFocusLoss);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hideTimelineLoupe();
    _stopPanEdgeScroll();
  }
});

dom.fragmentCanvas.addEventListener('dblclick', (e) => {
  // 虚拟坐标系（与 mousedown/绘制侧一致）
  const x = _mouseToCanvasX(e);
  const y = _mouseToCanvasY(e);

  const singers = trackManager.getSingers();
  const fragments = trackManager.getFragments();
  const beatWidth = getBeatWidth();

  for (let i = 0; i < singers.length; i++) {
    const singerY = i * SINGER_ROW_HEIGHT + HEADER_HEIGHT;

    if (y >= singerY && y < singerY + SINGER_ROW_HEIGHT) {
      const singerFragments = fragments.filter(f => f.singerId === singers[i].id);

      for (const fragment of singerFragments) {
        const fragX = fragment.startTime * beatWidth;
        const fragWidth = fragment.duration * beatWidth;

        if (x >= fragX && x <= fragX + fragWidth) {
          openFragmentEditor(fragment);
          return;
        }
      }
    }
  }
});

dom.fragmentCanvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (_suppressPanContextMenu || (state.dragState?.type === 'pan' && state.dragState.panStarted)) {
    _suppressPanContextMenu = false;
    return;
  }
  // 虚拟坐标系（与 mousedown/绘制侧一致）
  const x = _mouseToCanvasX(e);
  const y = _mouseToCanvasY(e);

  const singers = trackManager.getSingers();
  const fragments = trackManager.getFragments();
  const beatWidth = getBeatWidth();

  for (let i = 0; i < singers.length; i++) {
    const singerY = i * SINGER_ROW_HEIGHT + HEADER_HEIGHT;

    if (y >= singerY && y < singerY + SINGER_ROW_HEIGHT) {
      const singerFragments = fragments.filter(f => f.singerId === singers[i].id);

      for (const fragment of singerFragments) {
        const fragX = fragment.startTime * beatWidth;
        const fragWidth = fragment.duration * beatWidth;

        if (x >= fragX && x <= fragX + fragWidth) {
          // Select the fragment first
          state.selectedFragmentId = fragment.id;
          renderFragmentTimeline();

          // Show context menu
          showFragmentContextMenu(e.clientX, e.clientY, fragment);
          return;
        }
      }
    }
  }

  // 空白处右击：宿主没有内置菜单，但插件可能声明了 canvas 区域的项。
  // 没有插件项时什么都不做（不弹一个空菜单）。
  showPluginContextMenu(e.clientX, e.clientY, 'canvas', { hasSelection: false });
});

// 歌手列表右键：插件可以在某个歌手行上提供"用它做点什么"的入口。
// 用事件委托而不是给每一行挂监听 —— 列表每次 refreshAll 都会重建。
dom.singerListEl.addEventListener('contextmenu', (e) => {
  const row = e.target && e.target.closest ? e.target.closest('.singer-item[data-singer-id]') : null;
  if (!row) return;
  if (!pluginContextItems('singer', { hasSelection: true }).length) return;
  e.preventDefault();
  showPluginContextMenu(e.clientX, e.clientY, 'singer', { hasSelection: true });
});


// Wheel events: rAF-coalesced to avoid layout thrash on high-frequency trackpad scroll.
// 关键：同一帧内的多个 wheel 事件必须「累加」delta —— 若只保留最后一个，
// 一帧内到达的 3~5 次事件会被丢掉 2~4 次，滚动距离被吃掉，手感发飘、不跟手。
const _wheelAcc = { dx: 0, dy: 0, clientX: 0, zoom: false, shift: false, target: null, has: false };
let _wheelRaf = 0;
// 将不同 deltaMode 归一化到像素，避免行/页模式下滚动量失真
function _normalizeWheel(e, value) {
  if (e.deltaMode === 1) return value * 16;   // DOM_DELTA_LINE
  if (e.deltaMode === 2) return value * 100;  // DOM_DELTA_PAGE
  return value;
}

function _processPendingWheel() {
  _wheelRaf = 0;
  if (!_wheelAcc.has) return;
  const { dx, dy, clientX, zoom, shift, target } = _wheelAcc;
  _wheelAcc.has = false;

  if (target === dom.fragmentContainer) {
    hideTimelineLoupe();
    if (zoom) {
      const containerRect = _getFragmentContainerRect();
      const mouseXInContainer = clientX - containerRect.left;
      const beatWidth = getBeatWidth();
      const mouseBeats = (mouseXInContainer + state.fragmentScrollX) / beatWidth;

      // 指数映射：小 delta（触控板）也能得到平滑且成比例的缩放
      const factor = Math.pow(0.85, dy / 100);
      state.fragmentZoomX = Math.max(0.25, Math.min(4, state.fragmentZoomX * factor));

      const newBeatWidth = getBeatWidth();
      state.fragmentScrollX = mouseBeats * newBeatWidth - mouseXInContainer;
      // 不在这里渲染：尾巴上统一 sync + render 一次。旧代码在这里渲染后又走一遍
      // 尾巴，等于每个缩放帧画两遍整条时间轴（含全部精灵与波形），缩放因此发钝。
    } else if (shift) {
      state.fragmentScrollX += (dx !== 0 ? dx : dy);
    } else {
      state.fragmentScrollY += dy;
    }
    // syncFragmentScroll() 不必在这里再调：renderFragmentTimeline() 内部在 clamp
    // 之后已经调用过（一次 layout 读 + 一次 scrollTop 写）。每帧多调一次等于
    // 每帧多一次强制同步布局，缩放/滚动这种高频路径上直接吃掉帧预算。
    renderFragmentTimeline();
  } else if (target === dom.singerListEl) {
    state.fragmentScrollY += dy;
    renderFragmentTimeline();
  }
}

function _pushWheel(e, target) {
  e.preventDefault();
  if (!_wheelAcc.has) {
    _wheelAcc.has = true;
    _wheelAcc.dx = 0;
    _wheelAcc.dy = 0;
    _wheelAcc.zoom = e.ctrlKey || e.metaKey;
    _wheelAcc.shift = e.shiftKey;
    _wheelAcc.target = target;
  }
  _wheelAcc.dx += _normalizeWheel(e, e.deltaX);
  _wheelAcc.dy += _normalizeWheel(e, e.deltaY);
  // 缩放锚点取「本帧最后一个」鼠标位置，而不是批内第一个：实际绘制发生在帧末，
  // 用旧位置做锚点会让缩放中心落在指针后方，鼠标划得快时锚点明显漂移。
  _wheelAcc.clientX = e.clientX;
  if (_wheelRaf) return;
  _wheelRaf = requestAnimationFrame(_processPendingWheel);
}

dom.fragmentContainer.addEventListener('wheel', (e) => _pushWheel(e, dom.fragmentContainer), { passive: false });

dom.singerListEl.addEventListener('wheel', (e) => _pushWheel(e, dom.singerListEl), { passive: false });

// ==================== 播放头分页跟随的用户活动门控 ====================
// 跟随的规则是"用户前 3s 内无操作才许动视口"，所以窗口侧必须能回答两个问题：
//   1) 用户最后一次操作是什么时候？
//   2) 指针是否正按着（拖音符 / 拖播放头 / 拖区间 >3s 也不能被拽走）？
//
// 用 window 捕获阶段监听：捕获先于各元素自己的 handler 触发，事件被
// stopPropagation 也不会漏。这里只观察，不改事件流、不 preventDefault。
(function _installPlayheadFollowActivityTracking() {
  // 只有真正作用于时间轴/画布的操作才算"动视口"（会立刻终止在途动画）；
  // 点按钮、按键只算"用户在场"，同样等 3s。
  const isViewportTarget = (target) => {
    if (!target) return false;
    if (target === dom.fragmentCanvas) return true;
    return !!(dom.fragmentContainer && dom.fragmentContainer.contains(target));
  };

  window.addEventListener('pointerdown', (e) => {
    markPlayheadFollowActivity();
    setPlayheadFollowPointerDown(true);
    if (isViewportTarget(e.target)) markPlayheadFollowViewportGesture();
  }, true);

  const release = () => setPlayheadFollowPointerDown(false);
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  // 焦点被原生窗口/对话框抢走时 pointerup 可能永远不到：失焦即视为松手。
  window.addEventListener('blur', () => clearPlayheadFollowPointerDown());

  // 自愈：左键已不在按下状态却收到移动（pointerup 丢失）。**不能**走
  // setPointerDown(false) —— 那会把"光标在窗口里晃"记成用户操作，
  // 于是一直晃就一直不跟随。clearPointerDown 不碰空闲计时。
  window.addEventListener('mousemove', (e) => {
    if (e.buttons === 0) clearPlayheadFollowPointerDown();
  }, true);

  window.addEventListener('wheel', (e) => {
    if (isViewportTarget(e.target)) {
      // 滚轮/缩放：进入状态机的计时抑制窗口，并终止在途分页动画。
      markUserViewActivity();
    } else {
      markPlayheadFollowActivity();
    }
  }, { capture: true, passive: true });

  window.addEventListener('keydown', () => markPlayheadFollowActivity(), true);
})();

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
    e.preventDefault();
    if (history.canUndo()) {
      // undo() 失败时会把命令退回 undoStack 并重新抛错（见 historyManager.js），
      // 用 try/finally 保证这一步无论成败都刷新 UI —— 部分回滚后的界面必须
      // 反映真实状态，不能停在"看起来没反应"的旧画面上。
      try {
        history.undo();
      } catch (err) {
        console.error('[Renderer] Undo failed:', err && err.message ? err.message : err);
      } finally {
        refreshAll();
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
        console.error('[Renderer] Redo failed:', err && err.message ? err.message : err);
      } finally {
        refreshAll();
      }
    }
    return;
  }

  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (state.selectedFragmentId) {
      e.preventDefault();
      deleteSelectedFragment();
    }
    return;
  }
});

// Window beforeunload
window.addEventListener('beforeunload', () => {
  for (const cleanup of state._ipcCleanups) {
    try { cleanup(); } catch (_) {}
  }
  state._ipcCleanups.length = 0;
});

// Menu-driven save / save-as requests (sent from the main process File menu).
// The menu registers the Ctrl+S / Ctrl+Shift+S accelerators.
if (window.electronAPI?.onMainMenuSaveRequest) {
  const off1 = window.electronAPI.onMainMenuSaveRequest(() => { saveProject(); });
  if (state._ipcCleanups) state._ipcCleanups.push(off1);
}
if (window.electronAPI?.onMainMenuSaveAsRequest) {
  const off2 = window.electronAPI.onMainMenuSaveAsRequest(() => { saveProjectAs(); });
  if (state._ipcCleanups) state._ipcCleanups.push(off2);
}
// 文件菜单 → 导出项目为 MIDI（每歌手一轨）。与"导出 LRC"并列，都是把
// 工程里的**音符**交给别的软件，只是格式不同。
if (window.electronAPI?.onMainMenuExportMidiRequest) {
  const off3 = window.electronAPI.onMainMenuExportMidiRequest(() => { void exportProjectMidi(); });
  if (state._ipcCleanups) state._ipcCleanups.push(off3);
}
// 文件菜单 → 导入 MIDI / 音频转 MIDI。原先这两个低频动作收在横向工具栏的
// ⋯ 弹出层里，现改为原生菜单常驻；处理函数与旧按钮完全相同，只是入口变了。
if (window.electronAPI?.onMainMenuImportMidiRequest) {
  const offImportMidi = window.electronAPI.onMainMenuImportMidiRequest(() => { void handleImportMidi(); });
  if (state._ipcCleanups) state._ipcCleanups.push(offImportMidi);
}
if (window.electronAPI?.onMainMenuAudioToMidiRequest) {
  const offAudioToMidi = window.electronAPI.onMainMenuAudioToMidiRequest(() => { void handleAudioToMidi(); });
  if (state._ipcCleanups) state._ipcCleanups.push(offAudioToMidi);
}
// 帮助菜单 → MCP 连接：主进程只发一个「请打开」事件，路径探测与 prompt 生成
// 都在渲染层完成，避免在菜单点击的同步回调里做文件 IO。
if (window.electronAPI?.onMainMenuMcpSetupRequest) {
  const offMcpSetup = window.electronAPI.onMainMenuMcpSetupRequest(() => { void showMcpSetupDialog(); });
  if (state._ipcCleanups) state._ipcCleanups.push(offMcpSetup);
}
// 帮助 → 环境检测：弹层自己 invoke 取快照与探测结果，菜单回调只负责「请打开」。
// 系统信息读取放在异步 invoke 里，不占菜单点击的同步回调。
if (window.electronAPI?.onMainMenuEnvCheckRequest) {
  const offEnvCheck = window.electronAPI.onMainMenuEnvCheckRequest(() => { void showEnvCheckDialog(); });
  if (state._ipcCleanups) state._ipcCleanups.push(offEnvCheck);
}

// 模态设置窗口打开时自动暂停播放：模态窗口会禁用主窗口输入（无法点击
// 暂停/停止），但 WebAudio 播放、流式推理与 underrun 恢复仍在后台继续，
// 表现为"播放时点设置，播放被无视且关掉设置后仍在自动播放"。
// 暂停保留当前位置（playbackPauseOffset / 暂停态播放头），回到主窗口后
// 可点击"继续"从暂停点恢复；后台流式合成不受影响，完成后可正常续播。
if (window.electronAPI?.onSettingsWindowOpened) {
  const offSettingsPause = window.electronAPI.onSettingsWindowOpened(() => {
    // 无条件调用：pausePlayback 内部会兜底停掉可能残留的独占输出。
    // 回执超时时 state.isPlaying 已经是 false，旧的 `if (state.isPlaying)`
    // 守卫会让设置窗口打开时那路幽灵播放继续响。
    pausePlayback();
  });
  if (state._ipcCleanups) state._ipcCleanups.push(offSettingsPause);
}

// ---- Fragment context menu ----
let _fragmentCtxMenu = null;

function hideFragmentContextMenu() {
  if (_fragmentCtxMenu) {
    _fragmentCtxMenu.remove();
    _fragmentCtxMenu = null;
  }
}

/** 挂上菜单并装好"点外面关闭"。两个入口（分片 / 插件）共用，避免行为漂移。 */
function mountContextMenu(menu) {
  document.body.appendChild(menu);
  _fragmentCtxMenu = menu;
  const closeHandler = (e) => {
    if (!menu.contains(e.target)) {
      hideFragmentContextMenu();
      document.removeEventListener('click', closeHandler);
    }
  };
  // 延迟到下一轮事件循环：否则本次 contextmenu 之后紧跟的 click 会立刻关掉它
  setTimeout(() => document.addEventListener('click', closeHandler), 0);
}

/**
 * 只含插件项的菜单（画布空白处 / 歌手行）。返回是否真的弹出了菜单 ——
 * 没有插件项时调用方不应该 preventDefault，让系统默认菜单照常出现。
 */
function showPluginContextMenu(clientX, clientY, area, extraContext) {
  if (!pluginContextItems(area, extraContext).length) return false;
  hideFragmentContextMenu();
  const menu = document.createElement('div');
  menu.className = 'fragment-ctx-menu';
  menu.style.left = clientX + 'px';
  menu.style.top = clientY + 'px';
  if (!appendPluginContextItems(menu, area, { extraContext })) return false;
  mountContextMenu(menu);
  return true;
}

function showFragmentContextMenu(clientX, clientY, fragment) {
  hideFragmentContextMenu();

  const menu = document.createElement('div');
  menu.className = 'fragment-ctx-menu';
  menu.style.left = clientX + 'px';
  menu.style.top = clientY + 'px';

  const deleteItem = document.createElement('div');
  deleteItem.className = 'fragment-ctx-item fragment-ctx-danger';
  deleteItem.textContent = t('main.deleteFragment');
  deleteItem.addEventListener('click', async () => {
    hideFragmentContextMenu();
    if (await showConfirmDialog(t('main.confirmDeleteFragment', { name: fragment.name }))) {
      deleteSelectedFragment();
    }
  });

  menu.appendChild(deleteItem);
  // 插件项接在宿主项之后：宿主自己的动作位置固定，插件多装几个也不会把"删除"挤走
  appendPluginContextItems(menu, 'fragment', { extraContext: { hasSelection: true } });
  mountContextMenu(menu);
}

// ---- Fragment deletion ----
async function deleteSelectedFragment() {
  const fragmentId = state.selectedFragmentId;
  if (!fragmentId) return;
  const fragment = trackManager.getFragment(fragmentId);
  if (!fragment) return;

  // Close fragment editor window if open
  if (window.electronAPI?.closeFragmentEditor) {
    window.electronAPI.closeFragmentEditor(fragmentId);
  }

  const fragmentClone = JSON.parse(JSON.stringify(fragment));
  const idx = trackManager.getFragments().findIndex(f => f.id === fragmentId);
  if (idx === -1) return;

  trackManager.removeFragment(fragmentId);
  state.selectedFragmentId = null;

  history.push({
    undo() {
      trackManager.addFragment(fragmentClone);
      // Re-insert at the original position
      const frags = trackManager.getFragments();
      const added = frags.pop();
      frags.splice(idx, 0, added);
      refreshAll();
    },
    redo() {
      trackManager.removeFragment(fragmentId);
      if (state.selectedFragmentId === fragmentId) {
        state.selectedFragmentId = null;
      }
      refreshAll();
    }
  });

  markDirty();
  refreshAll();
}
