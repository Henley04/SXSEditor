import { t, tOr } from '../i18n/index.js';
import { setLabel } from '../icons/iconHelper.js';
import { getPreviewStatus, setPreviewStatus, setPreviewRanges } from '../shared/previewStatus.js';
// pitchCurve 归一化：补齐 auto/bakedSegments 默认值，并保留未来字段
import { normalizePitchCurve } from '../shared/pitchCurveState.js';
import {
  getFragmentIsSynthesizing,
  getFragmentSynthesisId, setFragmentSynthesisProgress,
  getFragmentIsExporting,
  getPitchCurve,
  getNotes,
  getSelectedNoteIds,
  getSelectedAnchorIndices,
  getIpcCleanups,
  getFragmentDataReceived,
  getPendingBoundsUpdate, setPendingBoundsUpdate,
  getCurrentFragment,
  getCurrentProject,
  setScrollY,
  setWavFileBuffer,
  setSingerAnnotation,
  setPitchCurveSnapshotBeforeDrag,
  setEnvelopeSnapshotBeforeDrag,
  setDragOperation,
  setDragMode,
  setLyricEditOldValue,
  setLyricEditNoteId,
  setNextNoteId,
  getPhonemeCache,
  setCurrentParamMode,
  setNotes,
  bumpNotesVersion,
  getAutoSaveTimer, setAutoSaveTimer,
  setEnvelopes,
  setPitchCurve,
  setPitchMode,
  setCurrentFragment,
  setCurrentProject,
  setProjectExtSchema,
  setTrackBackend,
  invalidatePitchCurveCache,
  setFragmentDataReceived,
  getKanjiGroups, setKanjiGroups,
  setPostprocess, invalidateTimbreCache, getSelectedTimbreAnchors,
} from './state.js';
import { PARAM_MODES } from './constants.js';
import { normalizePostprocessState } from '../shared/postprocessCurves.js';
import { render, resizeCanvases, computeInitialScrollY, convertExistingBrushSegmentsToAnchorPoints, resolvePhonemesFromPipeline, genNoteId } from './canvasRenderer.js';
import { updateParamModeButtons, syncPostprocessUi, updateFragmentPlayButton } from './uiControls.js';
import { invalidateFragmentPreview, refreshFragmentPreview } from './audioPlayback.js';
import { normalizeTrackBackend } from './pluginEditorMode.js';
import projectMeta from '../shared/projectMeta.js';

const { normalizeBpm, normalizeTimeSignature } = projectMeta;
import { autoDetectKanjiGroups, cleanupKanjiGroups } from './kanjiGroupUtils.js';
import { showAlertDialog } from '../alertDialog.js';

export function setupIpcHandlers() {
  const _ipcCleanups = getIpcCleanups();

  // int8 旧版 diff_step 模型不兼容弹窗（主进程在 fragment-svs:init 时检测并推送一次）
  if (window.electronAPI?.onSVSDiffStepIncompatible) {
    const cleanupIncompatible = window.electronAPI.onSVSDiffStepIncompatible(() => {
      showAlertDialog(tOr('main.diffStepLegacyInt8Incompatible', 'An incompatible legacy INT8 diff_step model was detected. Please update the model.'));
    });
    if (cleanupIncompatible) _ipcCleanups.push(cleanupIncompatible);
  }

  const cleanupProgress = window.electronAPI.onFragmentSVSProgress((info) => {
    const data = info && typeof info === 'object' ? info : { progress: info };
    if (!Number.isFinite(data.progress) || data.progress < 0 || data.progress > 100) return;
    const progress = Math.round(data.progress);
    if (data.synthesisId && data.synthesisId !== getFragmentSynthesisId()) return;
    if (data.streamId && data.streamId !== getFragmentSynthesisId()) return;

    // 导出不带预览 token；并发时只把明确属于后台预览的进度交给状态栏。
    if (getFragmentIsExporting() && !data.synthesisId && !data.streamId) {
      const btnExportFragment = document.getElementById('btn-export-fragment');
      if (btnExportFragment) setLabel(btnExportFragment, t('fragment.exportingProgress', { progress }), { icon: 'download' });
      return;
    }
    if (!getFragmentSynthesisId() || getPreviewStatus() !== 'inferring') return;
    // 已推理时间区间（分片时间轴秒）随进度载荷下发：按真实位置标绿，
    // 不假定从最左侧开始（多段按播放头优先时中间段会先绿）。
    if (Array.isArray(data.ranges)) setPreviewRanges(data.ranges);
    setPreviewStatus('inferring', progress);
    if (getFragmentIsSynthesizing()) {
      // 只更新状态，按钮文案统一由 updateFragmentPlayButton 派生；避免
      // IPC 回调直接写 DOM 后遗留陈旧"100%"。
      setFragmentSynthesisProgress(progress);
      updateFragmentPlayButton();
    }
  });
  if (cleanupProgress) _ipcCleanups.push(cleanupProgress);

  if (window.electronAPI?.onLoadFragment) {
    const cleanup = window.electronAPI.onLoadFragment(async (data) => {
      await handleFragmentData(data);
    });
    if (cleanup) _ipcCleanups.push(cleanup);
  }

  if (window.electronAPI?.onFragmentBoundsChanged) {
    const cleanup = window.electronAPI.onFragmentBoundsChanged((data) => {
      const { fragmentId, startTime, duration } = data;
      const currentFragment = getCurrentFragment();
      if (currentFragment && currentFragment.id === fragmentId) {
        if (startTime !== undefined) currentFragment.startTime = startTime;
        if (duration !== undefined && duration !== currentFragment.duration) {
          currentFragment.duration = duration;
          invalidateFragmentPreview();
        }
        applyRoutingChange(currentFragment, data);
        render();
      } else {
        // currentFragment 尚未就绪（分片编辑器刚打开、handleFragmentData 还没跑完），
        // 缓存最新的边界更新，待 handleFragmentData 完成后回放，避免静默丢弃。
        setPendingBoundsUpdate({ fragmentId, startTime, duration, singerId: data.singerId, color: data.color, voice: data.voice });
      }
    });
    if (cleanup) _ipcCleanups.push(cleanup);
  }

  // 主窗口 → 编辑器：增量补丁（MCP / 脚本 / 自动流程改了分片数据）
  if (window.electronAPI?.onFragmentDataPatched) {
    const cleanup = window.electronAPI.onFragmentDataPatched((payload) => {
      applyFragmentPatch(payload);
    });
    if (cleanup) _ipcCleanups.push(cleanup);
  }

  if (window.electronAPI?.onProjectSettingsChanged) {
    const cleanup = window.electronAPI.onProjectSettingsChanged((data) => {
      const currentProject = getCurrentProject();
      if (currentProject) {
        if (data.bpm !== undefined) {
          currentProject.bpm = normalizeBpm(data.bpm, currentProject.bpm || 120);
          refreshFragmentPreview();
        }
        if (data.timeSignature !== undefined) {
          currentProject.timeSignature = normalizeTimeSignature(data.timeSignature, currentProject.timeSignature || [4, 4]);
        }
      }
    });
    if (cleanup) _ipcCleanups.push(cleanup);
  }
}

/**
 * 主窗口把分片拖到别的歌手轨道后，同步编辑器的「路由 + 音色」。
 *
 * 只同步 singerId 是不够的：编辑器手上的参考音频（wavBuffer）与后端是**打开
 * 那一刻**从轨道取的快照。只改 id 会让它拿着"新歌手的 id + 老歌手的参考音频"
 * 去推理，唱出来还是老声音。所以换轨时主窗口把新轨道的 wavBuffer/backend
 * 一起推过来（见 renderer/fragmentOperations.js 的 _syncFragmentToEditor）。
 *
 * 音色变化后必须作废本地音频签名：签名里含 singerId，本来下一次比对也能发现，
 * 但显式清空让"需要重新推理"这件事在点播放之前就成立，不依赖比对时机。
 *
 * @param {object} fragment 编辑器当前分片
 * @param {{singerId?:string|null, color?:string, voice?:{wavBuffer?:ArrayBuffer|null, backend?:object}|null}} data
 */
function applyRoutingChange(fragment, data) {
  if (!fragment || !data) return;
  let changed = false;
  if (data.singerId !== undefined && fragment.singerId !== data.singerId) {
    fragment.singerId = data.singerId;
    changed = true;
  }
  if (typeof data.color === 'string') fragment.color = data.color;
  if (data.voice !== undefined) {
    setWavFileBuffer(data.voice?.wavBuffer || null);
    setSingerAnnotation(data.voice?.singerAnnotation || null);
    setTrackBackend(normalizeTrackBackend(data.voice?.backend));
    getPhonemeCache().clear();
    invalidateTimbreCache();
    changed = true;
  }
  if (changed) invalidateFragmentPreview();
}

/**
 * 应用主窗口推来的增量补丁（MCP / 脚本 / 自动流程从主窗口侧改了分片数据）。
 *
 * 为什么必须"先取消本地待执行的自动保存"：
 * 编辑器的保存是 500ms 防抖。若此刻队列里还压着一次保存，它会在补丁应用后
 * 把**编辑器内存里的旧数据**写回主窗口 —— 外部修改被静默回退。实机复现过：
 * MCP 写入手动锚点 → 界面上 3 秒后自己消失。
 *
 * 取消之后不补发保存：远端数据此刻就是权威，本地 state 已与之一致；
 * 用户下一次编辑会正常触发自动保存。
 *
 * 与 handleFragmentData 的区别：只更新指定字段，不重建编辑器（撤销栈、
 * 视口位置、选区都保留）。
 */
function applyFragmentPatch(payload) {
  const patch = payload && payload.patch;
  const currentFragment = getCurrentFragment();
  if (!patch || typeof patch !== 'object' || !currentFragment) return;
  if (payload.fragmentId && payload.fragmentId !== currentFragment.id) return;

  const timer = getAutoSaveTimer();
  if (timer) {
    clearTimeout(timer);
    setAutoSaveTimer(null);
  }

  let changed = false;

  if (Array.isArray(patch.notes)) {
    // 与 handleFragmentData 同样的默认值补全，避免旧 note 缺 fadeIn/fadeOut
    const nextNotes = patch.notes.map((n) => ({
      ...n,
      fadeIn: typeof n.fadeIn === 'number' ? n.fadeIn : 0,
      fadeOut: typeof n.fadeOut === 'number' ? n.fadeOut : 0,
    }));
    setNotes(nextNotes);
    currentFragment.notes = nextNotes;
    bumpNotesVersion();
    setNextNoteId(nextNotes.reduce((max, n) => Math.max(max, (n.id || 0) + 1), 1));
    // 音符变了，锚点索引可能越界
    getSelectedAnchorIndices().clear();
    changed = true;
  }

  if (patch.pitchCurve) {
    const pc = normalizePitchCurve(patch.pitchCurve);
    setPitchCurve(pc);
    currentFragment.pitchCurve = pc;
    invalidatePitchCurveCache();
    changed = true;
  }

  if (patch.envelopes) {
    setEnvelopes(patch.envelopes);
    currentFragment.envelopes = patch.envelopes;
    changed = true;
  }
  if (patch.postprocess) {
    setPostprocess(normalizePostprocessState(patch.postprocess));
    currentFragment.postprocess = patch.postprocess;
    invalidateTimbreCache();
    syncPostprocessUi();
    changed = true;
  }
  if (patch.kanjiGroups) {
    setKanjiGroups(patch.kanjiGroups);
    currentFragment.kanjiGroups = patch.kanjiGroups;
    changed = true;
  }
  if (typeof patch.startTime === 'number') { currentFragment.startTime = patch.startTime; changed = true; }
  if (typeof patch.duration === 'number') { currentFragment.duration = patch.duration; changed = true; }
  if (typeof patch.name === 'string') {
    currentFragment.name = patch.name;
    document.getElementById('fragment-name').textContent = patch.name;
    changed = true;
  }

  if (!changed) return;
  refreshFragmentPreview();
  // 刷新自动曲线控件（开关/预设/参数面板）与画布
  try { document.dispatchEvent(new CustomEvent('sxse:fragment-loaded')); } catch (_e) { /* 非 DOM 环境忽略 */ }
  render();
}

async function handleFragmentData(data) {
  if (!data || getFragmentDataReceived()) return;
  setFragmentDataReceived(true);

  setCurrentFragment(data.fragment);
  setCurrentProject(data.project ? {
    ...data.project,
    bpm: normalizeBpm(data.project.bpm, 120),
    timeSignature: normalizeTimeSignature(data.project.timeSignature, [4, 4]),
  } : data.project);
  // 扩展声明：只有插件来源的工程才有。内置工程为 null，音素面板的行为
  // 与 M4 之前完全一致（只画宿主推导出来的那一份）。
  setProjectExtSchema(data.project && data.project.extSchema);
  // 轨道后端（内置 {type:'sxs'} 或插件 {type:'plugin', pluginId, kindId}）。
  // 走 getFragmentData 兜底路径时 payload 可能没有 backend 字段（老工程/旧主进程），
  // 这里退化成内置后端而不是报错 —— 形态裁剪由 pluginEditorMode.js 负责。
  setTrackBackend(normalizeTrackBackend(data.backend));
  document.getElementById('fragment-name').textContent = data.fragment.name || t('fragment.fragment');
  // 规范化 notes：为旧项目的 note 补全 vibrato/fadeIn/fadeOut 字段。
  // vibrato 在首次启用时由 ensureVibrato() 补全，这里只确保 fadeIn/fadeOut 有默认值。
  setNotes((data.fragment.notes || []).map(n => ({
    ...n,
    fadeIn: typeof n.fadeIn === 'number' ? n.fadeIn : 0,
    fadeOut: typeof n.fadeOut === 'number' ? n.fadeOut : 0,
  })));
  setEnvelopes(data.fragment.envelopes || {
    volume: { keyframes: [{ time: 0, value: 1, smoothness: 0 }] },
    pan: { keyframes: [{ time: 0, value: 0, smoothness: 0 }] },
  });

  if (data.fragment.pitchCurve) {
    // 合并式归一化（不是三字段白名单重建）：
    // 旧代码只取 enabled/anchorPoints/brushSegments，导致 auto 参数与
    // bakedSegments 在"打开编辑器 → 500ms 自动保存"后被永久抹掉。
    // normalizePitchCurve 会补默认值、夹紧数值，并保留未识别的未来字段。
    setPitchCurve(normalizePitchCurve(data.fragment.pitchCurve));
    if (getPitchCurve().brushSegments.length > 0) {
      convertExistingBrushSegmentsToAnchorPoints();
    }
  } else {
    // 极旧工程没有 pitchCurve 字段：按"无自动曲线"处理，保持听感不变
    setPitchCurve(normalizePitchCurve(null));
  }
  // 音高来源：缺省 = auto（按曲线内容判定），旧工程因此会落到"什么都没设
  // → score"，这正是想要的行为；显式选过 manual/score 的则原样恢复。
  setPitchMode(data.fragment.pitchMode);
  invalidatePitchCurveCache();
  // 通知 UI 刷新自动曲线控件（开关/预设/参数面板）
  try { document.dispatchEvent(new CustomEvent('sxse:fragment-loaded')); } catch (_e) { /* 非 DOM 环境忽略 */ }

  // 音色 / 后处理曲线：旧工程没有该字段 → 退回全默认（所有处理关闭，音频与旧版本一致）。
  // normalizePostprocessState 逐参数合并到注册表默认值上，并把默认值/锚点值全部
  // 夹紧到注册表值域 —— 手改工程或跨版本字段越界时不会把越界 σ/百分比送进管线
  // （σ 越界会让高斯核半径按 3σ 膨胀，最坏情况长时间卡死主进程）。
  setPostprocess(normalizePostprocessState(data.fragment.postprocess || null));
  invalidateTimbreCache();
  getSelectedTimbreAnchors().clear();
  // 检查器是在 setupPostprocessUi() 里按"启动时的空状态"建好的；工程里的
  // 默认值/曲线此刻才载入，不刷新的话右侧面板会一直显示上一个分片的数值。
  syncPostprocessUi();

  setDragOperation(null);
  setDragMode(null);
  setPitchCurveSnapshotBeforeDrag(null);
  setEnvelopeSnapshotBeforeDrag(null);
  getSelectedNoteIds().clear();
  getSelectedAnchorIndices().clear();
  setLyricEditOldValue(null);
  setLyricEditNoteId(null);
  setNextNoteId(getNotes().reduce((max, n) => Math.max(max, (n.id || 0) + 1), 1));

  // 加载已保存的汉字分组，并自动检测：若分片含假名，则将汉字切分为假名
  setKanjiGroups(data.fragment.kanjiGroups || []);
  const _kanjiGroups = getKanjiGroups();
  autoDetectKanjiGroups(getNotes(), _kanjiGroups, genNoteId);
  cleanupKanjiGroups(getNotes(), _kanjiGroups);

  setCurrentParamMode(PARAM_MODES.MIDI);
  updateParamModeButtons();

  if (data.wavBuffer) {
    setWavFileBuffer(data.wavBuffer);
  }
  // 歌手标注（singerData / midiNotes / f0Data）用于 prompt cond；老工程没有该
  // 字段时置 null，保持旧的 prompt cond=0 行为。
  setSingerAnnotation(data.singerAnnotation || null);

  getPhonemeCache().clear();
  resizeCanvases();

  // Center the vertical view on existing notes, or the middle pitch if empty
  setScrollY(computeInitialScrollY());
  render();

  // 回放在 currentFragment 就绪前到达的 fragmentBoundsChanged，确保主页面对分片
  // 长度/结尾的修改不会因为时序竞态被丢失。
  const pendingBounds = getPendingBoundsUpdate();
  if (pendingBounds) {
    setPendingBoundsUpdate(null);
    const cf = getCurrentFragment();
    if (cf && cf.id === pendingBounds.fragmentId) {
      if (pendingBounds.startTime !== undefined) cf.startTime = pendingBounds.startTime;
      if (pendingBounds.duration !== undefined) cf.duration = pendingBounds.duration;
      applyRoutingChange(cf, pendingBounds);
      render();
    }
  }

  await resolvePhonemesFromPipeline();
}

export async function loadFragmentFromHash() {
  await new Promise(resolve => setTimeout(resolve, 500));
  if (!getFragmentDataReceived()) {
    const hash = window.location.hash;
    const match = hash.match(/fragmentId=([^&]+)/);
    if (match && window.electronAPI?.getFragmentData) {
      const fragmentId = match[1];
      const data = await window.electronAPI.getFragmentData(fragmentId);
      if (data) {
        await handleFragmentData(data);
      }
    }
  }
}
