import { state, trackManager, history } from './state.js';
import { SAMPLE_RATE, PROJECT_APPLIED_EVENT } from './constants.js';
import { markDirty, markClean, loadAccompanimentFile, addSingerFromFile, serializeProject, saveProject, saveProjectAs, loadProject, syncProjectControls, buildProjectObject, BUILTIN_PROJECT_EXTENSIONS, syncRenderIntent, hydrateSingerPayload, carryOverSingerPayload } from './projectManager.js';
import { refreshAll } from './timelineRenderer.js';
import { openFragmentEditor } from './fragmentOperations.js';
import { prepareFragmentForSynthesis } from './audioSignature.js';
// F2/F3：MCP 导出与主窗口播放走同一套音符集合真源
import { computeActiveClippedNotes } from '../shared/activeNotes.js';
import { needsBuiltinForFragment } from '../shared/pipelineDecision.js';
import { normalizePitchCurve } from '../shared/pitchCurveState.js';
import {
  normalizeAutoConfig, computeManualCoverage, paramsForPreset,
  sanitizeAutoParamPatch, AUTO_PITCH_PRESET_IDS,
} from '../shared/autoPitchCurve.js';

import { buildProjectLrc, exportProjectLrc } from './lrcExport.js';
import { resampleForExport } from './exportDialog.js';
import {
  playAll, pausePlayback, stopPlayback, seekPlayback, exportAll, runExportJob,
  getCurrentPlaybackSeconds, getPlaybackContentEndSeconds, ensurePipelineInitialized, loadAudioSettings,
  getExportInferenceOptions,
} from './audioPlayback.js';
import mcpModel from '../shared/mcpModel.js';
import projectMeta from '../shared/projectMeta.js';

const { normalizeNote, normalizeFragment, validateProjectDoc, shapeSnapshot } = mcpModel;
const { parsePositiveBpm, normalizeBpm, parseTimeSignature } = projectMeta;

const clone = (v) => JSON.parse(JSON.stringify(v));
const num = (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d;

function mcpError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * 把主窗口侧的改动推给**已打开**的分片编辑器窗口。
 *
 * 之前是单向同步（编辑器 → 主窗口）：MCP 改完数据后，若该分片的编辑器开着，
 * 编辑器的 500ms 防抖自动保存会把内存里的旧数据写回主窗口，外部修改被静默
 * 回退（实机复现：写入的锚点 3 秒后自己消失）。这里补上反向通道。
 *
 * 没有打开的编辑器时是 no-op —— 主进程会同步 pendingFragmentData 快照，
 * 下次打开即是最新数据。
 *
 * @param {string} fragmentId
 * @param {object} patch 只放发生变化的字段（notes / pitchCurve / ...）
 */
async function pushFragmentPatch(fragmentId, patch) {
  try {
    const api = typeof window !== 'undefined' ? window.electronAPI : null;
    if (!api || typeof api.pushFragmentPatch !== 'function') return;
    if (!patch || Object.keys(patch).length === 0) return;
    await api.pushFragmentPatch(fragmentId, patch);
  } catch (err) {
    // 推送失败不影响主窗口状态：数据已经落在主窗口，最坏情况是编辑器需要重开
    console.warn('[MCP] pushFragmentPatch failed:', err);
  }
}

function notFound(kind, id, known) {
  return mcpError('NOT_FOUND', `Unknown ${kind} ${id}`, {
    field: kind === 'fragment' ? 'fragmentId' : 'id',
    hint: known && known.length ? `known ${kind} ids: ${known.join(', ')}` : `use project.get to list ${kind}s`,
  });
}

function emit(type, data) {
  try { window.electronAPI?.sendMcpAutomationEvent?.({ type, data }); } catch (_) {}
}

function snapshot() {
  return {
    schemaVersion: '2.1',
    project: clone(state.project),
    singers: clone(trackManager.getSingers().map(s => {
      const x = { ...s };
      for (const k of ['wavBuffer', 'audioBuffer', 'audioChannels', 'analysisMono', 'f0Data', 'midiNotes']) delete x[k];
      return x;
    })),
    fragments: clone(trackManager.getFragments()),
    selection: { singerId: state.selectedSingerId, fragmentId: state.selectedFragmentId },
    filePath: state.currentProjectFilePath,
    isDirty: state.isDirty,
  };
}

// 授权一条路径：优先按"素材文件本身"授权（走 file:authorizePath 的文件分支，
// 扩展名必须命中白名单），只有当路径没有扩展名时才退回按父目录授权。
async function authorize(path) {
  const hasExtension = /\.[A-Za-z0-9]{1,12}$/.test(path);
  const target = hasExtension
    ? path
    : (() => {
        const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
        return i > 0 ? path.slice(0, i) : path;
      })();
  const r = await window.electronAPI.authorizePath(target);
  if (!r?.success) {
    throw mcpError('FORBIDDEN', r?.error || `Path not authorized: ${target}`, {
      field: 'path',
      hint: 'grant the directory once with session.grantRoot instead of authorizing per file',
    });
  }
}

/** Shallow copy that keeps runtime audio buffers intact (rollback safety). */
function captureState() {
  return {
    project: clone(state.project),
    singers: trackManager.getSingers().map((s) => ({ ...s })),
    fragments: clone(trackManager.getFragments()),
    selectedSingerId: state.selectedSingerId,
    selectedFragmentId: state.selectedFragmentId,
    projectExt: state.projectExt,
  };
}

function restoreState(snap) {
  // Rebuild by splicing the live arrays instead of going through addSinger():
  // createSinger() is a field whitelist, so a round-trip through it would drop
  // wavBuffer / midiNotes / f0Data and silently change the singer's timbre on
  // the next export. Splicing also keeps object identity for the undo stack.
  const singers = trackManager.getSingers();
  singers.length = 0;
  snap.singers.forEach((s) => singers.push(s));
  const fragments = trackManager.getFragments();
  fragments.length = 0;
  snap.fragments.forEach((f) => fragments.push(clone(f)));
  state.project = clone(snap.project);
  state.selectedSingerId = snap.selectedSingerId;
  state.selectedFragmentId = snap.selectedFragmentId;
  // 扩展域也可能已被替换到一半：回滚要连 schema/root 一起还原，
  // 否则下一次保存会把新工程的插件数据写进旧工程。
  if (snap.projectExt !== undefined) {
    state.projectExt = snap.projectExt;
    syncRenderIntent();
  }
  // 数组是直接 splice 回去的，索引必须跟着重建：否则 getSinger()/getFragment()
  // 仍返回 null，界面显示着旧歌手、播放却找不到音色（静默退回默认音色）。
  trackManager.rebuildIndexes();
}

// ------------------------------------------------------------------ operations

function validateOperation(op, index, context) {
  const at = `operations[${index}]`;
  if (!op || typeof op !== 'object') throw mcpError('VALIDATION_ERROR', 'operation must be an object', { field: at });
  const singers = context.singerIds;
  const fragments = context.fragmentIds;
  switch (op.op) {
    case 'set_project':
      if (!op.value || typeof op.value !== 'object' || Array.isArray(op.value)) {
        throw mcpError('VALIDATION_ERROR', 'value must be an object', { field: `${at}.value` });
      }
      if (op.value.bpm !== undefined && parsePositiveBpm(op.value.bpm) === null) {
        throw mcpError('VALIDATION_ERROR', 'bpm must be a positive finite number', { field: `${at}.value.bpm` });
      }
      if (op.value.timeSignature !== undefined && parseTimeSignature(op.value.timeSignature) === null) {
        throw mcpError('VALIDATION_ERROR', 'timeSignature must be [numerator, denominator] of positive integers', {
          field: `${at}.value.timeSignature`,
        });
      }
      break;
    case 'add_singer':
      if (!op.value || typeof op.value !== 'object') throw mcpError('VALIDATION_ERROR', 'value must be an object', { field: `${at}.value` });
      if (!op.value.trackName && !op.value.singerName) {
        throw mcpError('VALIDATION_ERROR', 'trackName or singerName is required', { field: `${at}.value` });
      }
      if (op.value.id) singers.add(op.value.id);
      break;
    case 'update_singer':
    case 'remove_singer':
      if (!op.id) throw mcpError('VALIDATION_ERROR', 'id is required', { field: `${at}.id` });
      if (!singers.has(op.id)) throw notFound('singer', op.id, [...singers]);
      break;
    case 'add_fragment': {
      if (!op.value || typeof op.value !== 'object') throw mcpError('VALIDATION_ERROR', 'value must be an object', { field: `${at}.value` });
      const sid = op.value.singerId;
      if (!sid) throw mcpError('VALIDATION_ERROR', 'singerId is required', { field: `${at}.value.singerId` });
      if (!singers.has(sid)) throw notFound('singer', sid, [...singers]);
      normalizeFragment(op.value, 0, `${at}.value`);
      if (op.value.id) fragments.add(op.value.id);
      break;
    }
    case 'update_fragment':
    case 'remove_fragment':
      if (!op.id) throw mcpError('VALIDATION_ERROR', 'id is required', { field: `${at}.id` });
      if (!fragments.has(op.id)) throw notFound('fragment', op.id, [...fragments]);
      if (op.op === 'update_fragment' && op.value && op.value.notes) {
        op.value.notes = op.value.notes.map((n, i) => normalizeNote(n, i, `${at}.value.notes`));
      }
      break;
    case 'replace_notes':
      if (!op.fragmentId) throw mcpError('VALIDATION_ERROR', 'fragmentId is required', { field: `${at}.fragmentId` });
      if (!fragments.has(op.fragmentId)) throw notFound('fragment', op.fragmentId, [...fragments]);
      (op.notes || []).forEach((n, i) => normalizeNote(n, i, `${at}.notes`));
      break;
    case 'set_selection':
      if (op.singerId !== undefined && !singers.has(op.singerId)) throw notFound('singer', op.singerId, [...singers]);
      if (op.fragmentId !== undefined && !fragments.has(op.fragmentId)) throw notFound('fragment', op.fragmentId, [...fragments]);
      break;
    case 'clear_project':
      singers.clear();
      fragments.clear();
      break;
    default:
      throw mcpError('VALIDATION_ERROR', `Unsupported operation ${op.op}`, {
        field: `${at}.op`,
        hint: 'set_project, add_singer, update_singer, remove_singer, add_fragment, update_fragment, remove_fragment, replace_notes, set_selection, clear_project',
      });
  }
}

function precheckOps(ops) {
  const context = {
    singerIds: new Set(trackManager.getSingers().map((s) => s.id)),
    fragmentIds: new Set(trackManager.getFragments().map((f) => f.id)),
  };
  ops.forEach((op, i) => validateOperation(op, i, context));
}

function applyInternal(ops) {
  const out = [];
  ops.forEach((op, index) => {
    try {
      switch (op.op) {
        case 'set_project': {
          const patch = { ...op.value };
          if (patch.bpm !== undefined) patch.bpm = parsePositiveBpm(patch.bpm);
          if (patch.timeSignature !== undefined) patch.timeSignature = parseTimeSignature(patch.timeSignature);
          state.project = { ...state.project, ...patch };
          // state 变了还要落到界面上：工具栏的 BPM / 拍号输入框若留着旧值，
          // 用户下一次编辑 BPM 就会把旧值写回 state；网格也不会按新 BPM / 新拍号重画。
          syncProjectControls();
          refreshAll();
          out.push(state.project);
          break;
        }
        case 'add_singer':
          out.push(trackManager.addSinger(op.value || {}));
          break;
        case 'update_singer':
          if (!trackManager.updateSinger(op.id, op.value || {})) throw notFound('singer', op.id);
          out.push(trackManager.getSinger(op.id));
          break;
        case 'remove_singer':
          if (!trackManager.removeSinger(op.id)) throw notFound('singer', op.id);
          out.push({ removed: op.id });
          break;
        case 'add_fragment':
          out.push(trackManager.addFragment(normalizeFragment(op.value || {})));
          break;
        case 'update_fragment': {
          if (!trackManager.updateFragment(op.id, op.value || {})) throw notFound('fragment', op.id);
          const updated = trackManager.getFragment(op.id);
          out.push(updated);
          // 已打开的编辑器要跟着变（含 notes / pitchCurve / envelopes ...）
          // applyInternal 是同步函数：推送 fire-and-forget（失败只 warn，不影响返回）
          if (op.value && typeof op.value === 'object') {
            void pushFragmentPatch(op.id, { ...op.value });
          }
          break;
        }
        case 'remove_fragment':
          if (!trackManager.removeFragment(op.id)) throw notFound('fragment', op.id);
          out.push({ removed: op.id });
          break;
        case 'replace_notes': {
          const f = trackManager.getFragment(op.fragmentId);
          if (!f) throw notFound('fragment', op.fragmentId);
          f.notes = (op.notes || []).map((n, i) => normalizeNote(n, i));
          out.push({ fragmentId: f.id, noteCount: f.notes.length });
          void pushFragmentPatch(f.id, { notes: f.notes });
          break;
        }
        case 'set_selection':
          if (op.singerId !== undefined) state.selectedSingerId = op.singerId;
          if (op.fragmentId !== undefined) state.selectedFragmentId = op.fragmentId;
          break;
        case 'clear_project':
          trackManager.clearAll();
          state.project = { bpm: 120, timeSignature: [4, 4] };
          break;
        default:
          throw mcpError('VALIDATION_ERROR', `Unsupported operation ${op.op}`);
      }
    } catch (err) {
      err.opIndex = index;
      throw err;
    }
  });
  return out;
}

function apply(ops, { dryRun = false, atomic = true } = {}) {
  if (!Array.isArray(ops)) throw mcpError('VALIDATION_ERROR', 'operations must be an array', { field: 'operations' });
  precheckOps(ops);

  if (dryRun) {
    return {
      dryRun: true,
      operations: ops.length,
      plan: ops.map((op, i) => ({ index: i, op: op.op, id: op.id || op.fragmentId || (op.value && op.value.id) || null })),
    };
  }

  const before = atomic ? captureState() : null;
  try {
    const results = applyInternal(ops);
    // 删轨/清空后选择态可能指向已不存在的 id：不清理的话，界面仍按旧 id
    // 解析歌手（或干脆保留上一次的高亮），看起来就像"还是先前的歌手"。
    if (state.selectedSingerId !== null && !trackManager.getSinger(state.selectedSingerId)) {
      state.selectedSingerId = null;
    }
    if (state.selectedFragmentId !== null && !trackManager.getFragment(state.selectedFragmentId)) {
      state.selectedFragmentId = null;
    }
    markDirty();
    refreshAll();
    emit('project.changed', { reason: 'apply', operations: ops.length });
    return {
      results,
      applied: ops.length,
      // Kept for callers written against the previous shape; summary only.
      project: shapeSnapshot(snapshot(), { includeNotes: false }),
    };
  } catch (err) {
    if (before) {
      restoreState(before);
      refreshAll();
    }
    throw mcpError(err.code || 'INTERNAL', err.message, {
      field: err.field,
      hint: err.hint,
      details: { opIndex: err.opIndex, rolledBack: !!before },
    });
  }
}

async function replace(doc, { dryRun = false } = {}) {
  const check = validateProjectDoc(doc);
  if (!check.valid) {
    throw mcpError('VALIDATION_ERROR', check.errors[0].message, {
      field: check.errors[0].field,
      hint: check.errors[0].hint,
      details: { errors: check.errors },
    });
  }
  const rawProject = { bpm: 120, timeSignature: [4, 4], ...(doc.project || {}) };
  const normalized = {
    project: {
      ...rawProject,
      bpm: parsePositiveBpm(rawProject.bpm) ?? 120,
      timeSignature: parseTimeSignature(rawProject.timeSignature) ?? [4, 4],
    },
    singers: doc.singers || [],
    fragments: (doc.fragments || []).map((f, i) => normalizeFragment(f, i)),
  };
  if (dryRun) {
    return { dryRun: true, singers: normalized.singers.length, fragments: normalized.fragments.length };
  }
  const before = captureState();
  // 同 id 的旧轨道：用于在没有新载荷时沿用内存里的音色（见 carryOverSingerPayload）。
  const previousSingers = new Map(trackManager.getSingers().map((s) => [s.id, s]));
  const warnings = [];
  try {
    // 换工程 = 旧分片 id 全部失效。打开的编辑器还握着旧 id，它的防抖保存
    // 会把旧内容写进新工程；与 loadProject 一样先关掉。
    if (window.electronAPI?.closeAllFragmentEditors) {
      await window.electronAPI.closeAllFragmentEditors();
    }
    trackManager.clearAll();
    state.project = normalized.project;
    // 按文档顺序逐个建轨并恢复嗓音载荷。addSinger() 是字段白名单，
    // 不同步恢复的话，轨道名/歌手名正常但 prompt cond 会退回零填充 ——
    // 听感变成默认音色，界面上却看不出任何异常。
    for (const entry of normalized.singers) {
      const singer = trackManager.addSinger(entry);
      let status = await hydrateSingerPayload(singer, entry);
      if (status === 'none') {
        const previous = previousSingers.get(singer.id);
        if (carryOverSingerPayload(singer, previous)) status = 'carried';
      }
      if (status === 'missing' || status === 'invalid' || status === 'none') {
        const isAccompaniment = singer.type === 'accompaniment';
        warnings.push({
          code: status === 'none'
            ? (isAccompaniment ? 'ACCOMPANIMENT_AUDIO_MISSING' : 'SINGER_VOICE_MISSING')
            : `${isAccompaniment ? 'ACCOMPANIMENT_AUDIO' : 'SINGER'}_${status.toUpperCase()}`,
          singerId: singer.id,
          singerName: singer.singerName,
          message: status === 'none'
            ? (isAccompaniment
              ? 'No audio payload (embeddedAudioData / audioFilePath); the accompaniment will be silent'
              : 'No voice payload (embeddedSingerData / singerFilePath); synthesis will use the default timbre')
            : `Payload could not be loaded from ${entry.singerFilePath || entry.audioFilePath || 'the project file'}`,
        });
      }
    }
    normalized.fragments.forEach((f) => trackManager.addFragment(f));
    // 扩展域跟着文档走：`replace` 换掉的是整份工程内容，`extSchema` / `ext`
    // 也属于内容。不带上它们，agent 载入一份 .sxsproj 再保存就会丢掉
    // 插件数据 —— 而用户看到的是"文件还在，只是别人家的东西没了"。
    state.projectExt = {
      schema: doc.extSchema || null,
      root: doc.ext || null,
    };
    syncRenderIntent();
    history.clear();
    // 选择态不能指向已经不在新工程里的 id：否则界面仍高亮/显示上一个工程的
    // 歌手，用户以为新工程载入失败（而实际上只是选择残留）。
    if (state.selectedSingerId !== null && !trackManager.getSinger(state.selectedSingerId)) {
      state.selectedSingerId = null;
    }
    state.selectedFragmentId = null;
    markDirty();
    syncProjectControls();
    refreshAll();
    emit('project.changed', { reason: 'replace', singers: normalized.singers.length, fragments: normalized.fragments.length, warnings: warnings.length });
    const result = snapshot();
    if (warnings.length) result.warnings = warnings;
    return result;
  } catch (err) {
    restoreState(before);
    refreshAll();
    throw mcpError('INTERNAL', `Replace failed and was rolled back: ${err.message}`, { details: { rolledBack: true } });
  }
}

// --------------------------------------------------------------------- midi

function importMidi(p) {
  if (p.projectInfo && p.applyProjectInfo !== false) {
    const nextBpm = parsePositiveBpm(p.projectInfo.bpm);
    if (nextBpm !== null) state.project.bpm = nextBpm;
    const nextTs = parseTimeSignature(p.projectInfo.timeSignature);
    if (nextTs !== null) state.project.timeSignature = nextTs;
  }
  const created = [];
  (p.tracks || []).forEach((t, i) => {
    if (!t.notes?.length) return;
    let s = p.singerId && trackManager.getSinger(p.singerId);
    if (!s || p.createTracks !== false) {
      s = trackManager.addSinger({ trackName: t.name || `MIDI ${i + 1}`, singerName: p.singerName || t.name || `Singer ${i + 1}` });
    }
    const notes = t.notes.map((n, k) => normalizeNote(n, k));
    const first = Math.min(...notes.map(n => n.start));
    const last = Math.max(...notes.map(n => n.start + n.duration));
    const f = trackManager.addFragment({
      singerId: s.id,
      name: t.name || `MIDI ${i + 1}`,
      startTime: num(p.startTime) + first,
      duration: last - first,
      notes: notes.map(n => ({ ...n, start: n.start - first })),
    });
    created.push({ singerId: s.id, fragmentId: f.id, noteCount: f.notes.length });
  });
  markDirty();
  refreshAll();
  emit('project.changed', { reason: 'midi.import', tracks: created.length });
  return { created, project: shapeSnapshot(snapshot(), { includeNotes: false }) };
}

async function extractMidiFromAudio(p) {
  if (!p.path) throw mcpError('VALIDATION_ERROR', 'path is required', { field: 'path' });
  await authorize(p.path);
  const raw = await window.electronAPI.readFileBuffer(p.path);
  const ac = new AudioContext();
  let audioBuffer;
  try {
    audioBuffer = await ac.decodeAudioData(raw.slice(0));
  } catch (decodeErr) {
    throw mcpError('VALIDATION_ERROR', `Audio decode failed: ${decodeErr.message}`, { field: 'path' });
  } finally {
    ac.close();
  }
  const audioData = audioBuffer.getChannelData(0);
  const sampleRate = audioBuffer.sampleRate;
  const bpm = num(p.bpm) > 0 ? num(p.bpm) : (state.project?.bpm || 120);
  const extractPitch = p.withPitch !== false;
  const settings = await window.electronAPI.getSettings();
  const midiTool = (settings?.midiExtractTool === 'rosvot' ? 'rmvpe' : settings?.midiExtractTool) || 'fcpe';
  const mapNotes = (list) => (list || []).map((n) => ({
    pitch: Math.round(num(n.pitch, 60)),
    start: num(n.start),
    duration: num(n.duration, 0.25),
    lyric: n.lyric || 'la',
  }));
  let notes = [];
  let f0 = null;
  if (midiTool === 'rmvpe') {
    const r = await window.electronAPI.extractMidiRosvot({ audioData, sampleRate, bpm });
    if (!r.success) throw mcpError('INTERNAL', r.error || 'RMVPE failed');
    notes = mapNotes(r.notes);
    if (extractPitch) f0 = r.f0Array;
  } else if (midiTool === 'fcpe') {
    const fcpeOpts = settings ? {
      threshold: { low: 0.003, mid: 0.006, high: 0.01 }[settings.fcpeThreshold] || 0.006,
      thresholdEnabled: true,
      f0Min: settings.fcpeF0Min ?? 80,
      f0Max: settings.fcpeF0Max ?? 880,
      f0RangeAuto: settings.fcpeF0RangeAuto !== false,
      smoothing: settings.fcpeSmoothing || 'medium',
      quantization: settings.fcpeQuantization || 'strict',
      minNoteDuration: settings.fcpeMinNoteDuration ?? 0.05,
      normalize: settings.fcpeNormalize !== false,
    } : undefined;
    const r = await window.electronAPI.extractMidiFcpe({ audioData, sampleRate, bpm, options: fcpeOpts });
    if (!r.success) throw mcpError('INTERNAL', r.error || 'FCPE failed');
    notes = mapNotes(r.notes);
    if (extractPitch) f0 = r.f0Array;
  } else {
    const r = await window.electronAPI.extractF0BasicPitch({ audioData, sampleRate, bpm });
    if (!r.success) throw mcpError('INTERNAL', r.error || 'Basic Pitch failed');
    notes = mapNotes(r.notes);
    if (extractPitch) {
      const f0r = await window.electronAPI.extractF0({ audioData, sampleRate });
      if (!f0r.success) throw mcpError('INTERNAL', f0r.error || 'RMVPE failed');
      f0 = f0r.f0Array;
    }
  }
  return {
    tool: midiTool,
    bpm,
    sampleRate,
    duration: audioBuffer.duration,
    notes,
    f0: f0 ? Array.from(f0) : null,
  };
}

async function exportFragmentTo(p) {
  const f = trackManager.getFragment(p.fragmentId);
  if (!f) throw notFound('fragment', p.fragmentId, trackManager.getFragments().map(x => x.id));
  const singer = trackManager.getSinger(f.singerId);
  if (!singer) throw notFound('singer', f.singerId);
  // 插件后端的分片导出不依赖内置 ONNX 模型，跳过整套模型加载；singer 缺失或
  // backend 未声明时 needsBuiltinForFragment 保守返回 true，内置工程照旧加载。
  if (needsBuiltinForFragment(f, singer && singer.backend)) {
    await ensurePipelineInitialized();
  }
  await loadAudioSettings();
  const o = { ...getExportInferenceOptions(), ...(p.options || {}) };
  const bpm = normalizeBpm(state.project?.bpm);
  // 与 playAll / runExportJob 走**同一条**构造路径（audioSignature.createFragmentPrep）：
  // 参与合成的音符集合、F0 曲线、mel 后处理载荷同源。原先这里自己拼三步，而且漏了
  // pitchControl —— 同一个分片在「播放」与「MCP 导出」两条路径上会得到不同的音高
  // 来源，属于既有不一致，顺手对齐。
  const prepared = prepareFragmentForSynthesis(f, bpm);
  const clippedNotes = prepared.clippedNotes;
  if (clippedNotes.length === 0) throw mcpError('PRECONDITION_FAILED', 'Fragment has no notes');
  // createFragmentPrep 把曲线/载荷的异常扣下来交给调用方按各自旧语义处理；
  // 这条路径的旧语义是直接抛（导出失败要立刻让调用方知道），所以原样抛出去。
  if (prepared.f0Error) throw prepared.f0Error;
  if (prepared.melError) throw prepared.melError;
  const pitchCurveF0 = prepared.pitchCurveF0;
  const audioData = await window.electronAPI.synthesizeSVS({
    notes: clippedNotes,
    bpm,
    options: {
      refAudioWavBuffer: singer?.wavBuffer || null,
      refMidiNotes: singer?.midiNotes || null,
      refF0Data: singer?.f0Data || null,
      refSingerData: singer?.singerData || null,
      singerId: singer?.id || null,
      pitchCurveF0,
      autoShift: !!o.autoShift,
      smartSegmentation: o.smartSegmentation,
      nSteps: o.nSteps,
      cfg: o.cfg,
      cfgRescale: o.cfgRescale,
      sampler: o.sampler,
      qdrift: o.qdrift === true,
      cfgScheduleMode: o.cfgScheduleMode,
      cfgStrengthStart: o.cfgStrengthStart,
      cfgScheduleKeyframes: o.cfgScheduleKeyframes,
      dynamicThresholdEnabled: o.dynamicThresholdEnabled,
      dynamicThresholdPercentile: o.dynamicThresholdPercentile,
      melPostprocess: prepared.melPostprocess,
      // 音高来源必须一起下发，否则管线会按默认路径解释 pitchCurveF0（见 playAll）
      pitchControl: prepared.pitchMode,
    },
  });
  const { encodeWav } = require('../audio/wavEncoder.js');
  const sr = p.options?.sampleRate || 24000;
  const outputAudio = resampleForExport(audioData, SAMPLE_RATE, sr, 1);
  const wav = encodeWav(outputAudio, sr, 1);
  await authorize(p.path);
  // 分片导出的音频可重新合成，不需要留一份整份大小的 .bak
  const saved = await window.electronAPI.saveFile(p.path, wav, { backup: false });
  if (!saved?.success) throw mcpError('INTERNAL', saved?.error || 'Export failed');
  return { path: p.path, sampleRate: sr, duration: outputAudio.length / sr };
}

// ------------------------------------------------------------------- execute

async function execute(m, p = {}) {
  switch (m) {
    case 'capabilities': {
      const settings = await window.electronAPI.getSettings().catch(() => null);
      return {
        schemaVersion: '2.1',
        methods: [
          'project.get', 'project.validate', 'project.apply', 'project.replace',
          'project.saveTo', 'project.loadFrom', 'project.save',
          'midi.importFile', 'audio.extractMidi', 'accompaniment.import', 'singer.import',
          'history.undo', 'history.redo', 'fragment.open', 'fragment.exportTo',
          'editor.getView', 'editor.setView',
          'playback.play', 'playback.pause', 'playback.stop', 'playback.seek', 'playback.get',
          'audio.export', 'audio.exportTo', 'lrc.export', 'lrc.exportTo',
          'settings.get', 'settings.update', 'ui.open',
        ],
        features: {
          projectOpen: true,
          singerCount: trackManager.getSingers().length,
          fragmentCount: trackManager.getFragments().length,
          settingsLoaded: !!settings,
        },
        renderer: 'main_window',
      };
    }
    case 'project.get':
      return shapeSnapshot(snapshot(), p);
    case 'project.validate': {
      const result = validateProjectDoc(p.project);
      return { ...result, errorMessages: result.errors.map((e) => `${e.field}: ${e.message}`) };
    }
    case 'project.apply':
      return apply(p.operations, { dryRun: !!p.dryRun, atomic: p.atomic !== false });
    case 'project.replace':
      return await replace(p.project, { dryRun: !!p.dryRun });
    case 'midi.importParsed':
      return importMidi(p);
    case 'audio.extractMidi':
      return extractMidiFromAudio(p);
    case 'accompaniment.import': {
      if (!p.path) throw mcpError('VALIDATION_ERROR', 'path is required', { field: 'path' });
      await authorize(p.path);
      const b = await window.electronAPI.readFileBuffer(p.path);
      const s = trackManager.addSinger({
        type: 'accompaniment',
        trackName: p.name || 'Accompaniment',
        singerName: p.name || 'Accompaniment',
        audioFilePath: p.path,
        accompanimentStartTime: num(p.startTime),
        accompanimentVolume: num(p.volume, 1),
      });
      await loadAccompanimentFile(s.id, b, p.path);
      markDirty();
      refreshAll();
      emit('project.changed', { reason: 'accompaniment.import', singerId: s.id });
      return clone(s);
    }
    case 'singer.import': {
      if (!p.path) throw mcpError('VALIDATION_ERROR', 'path is required', { field: 'path' });
      await authorize(p.path);
      await addSingerFromFile(await window.electronAPI.readFileBuffer(p.path), p.path);
      markDirty();
      refreshAll();
      emit('project.changed', { reason: 'singer.import' });
      return shapeSnapshot(snapshot(), { includeNotes: false });
    }
    case 'history.undo':
      try {
        history.undo();
      } finally {
        refreshAll();
      }
      emit('project.changed', { reason: 'undo' });
      return { canUndo: history.canUndo(), canRedo: history.canRedo() };
    case 'history.redo':
      try {
        history.redo();
      } finally {
        refreshAll();
      }
      emit('project.changed', { reason: 'redo' });
      return { canUndo: history.canUndo(), canRedo: history.canRedo() };
    case 'fragment.getPitchCurve': {
      const f = trackManager.getFragment(p.fragmentId);
      if (!f) throw notFound('fragment', p.fragmentId, trackManager.getFragments().map((x) => x.id));
      const pc = normalizePitchCurve(f.pitchCurve);
      const notes = computeActiveClippedNotes(f, f.notes);
      const coverage = computeManualCoverage(pc, notes, {
        mergeGapBeats: pc.auto && pc.auto.params ? pc.auto.params.mergeGapBeats : 0.5,
      });
      return {
        fragmentId: f.id,
        pitchCurve: {
          enabled: pc.enabled,
          auto: pc.auto,
          anchorPoints: pc.anchorPoints,
          brushSegments: pc.brushSegments,
          // 派生段默认只回元信息：一个导入段可能有上千个点，全部返回会把响应撑爆
          bakedSegments: pc.bakedSegments.map((seg) => (p.includePoints
            ? { ...seg }
            : { id: seg.id, start: seg.start, end: seg.end, origin: seg.origin, pointCount: seg.points.length })),
        },
        coverage,
      };
    }
    case 'fragment.setPitchCurve': {
      const f = trackManager.getFragment(p.fragmentId);
      if (!f) throw notFound('fragment', p.fragmentId, trackManager.getFragments().map((x) => x.id));
      const pc = normalizePitchCurve(f.pitchCurve);
      if (p.reset === 'manual' || p.reset === 'all') {
        pc.anchorPoints = [];
        pc.brushSegments = [];
        pc.bakedSegments = [];
        if (p.reset === 'all') pc.auto.enabled = false;
      }
      if (p.auto && typeof p.auto === 'object') {
        // 预设语义与 UI 对齐：换预设 = 换整组参数（否则只剩标签变了，参数还是旧的，
        // 工程里就会出现"preset=soft 但参数是 natural"的自相矛盾状态）。
        const presetId = typeof p.auto.preset === 'string' && AUTO_PITCH_PRESET_IDS.includes(p.auto.preset)
          ? p.auto.preset
          : null;
        const presetChanged = !!presetId && presetId !== pc.auto.preset;
        const patch = sanitizeAutoParamPatch(p.auto.params);
        const hasPatch = Object.keys(patch).length > 0;
        const baseParams = presetChanged ? paramsForPreset(presetId) : pc.auto.params;
        const nextParams = { ...baseParams, ...patch };
        // autoVibrato 是嵌套对象，浅合并会把同一层里没提到的字段（rate/drift…）冲掉
        if (patch.autoVibrato) {
          nextParams.autoVibrato = { ...(baseParams.autoVibrato || {}), ...patch.autoVibrato };
        }
        const merged = { ...pc.auto, ...p.auto, params: nextParams };
        // 'off' 预设等价于"关掉自动层"；换到别的预设默认打开
        if (presetId === 'off') merged.enabled = false;
        else if (presetChanged && p.auto.enabled === undefined) merged.enabled = true;
        // 只改参数不动预设 → 落到 custom，和 UI 一致
        if (hasPatch && !presetId && merged.preset !== 'custom') merged.preset = 'custom';
        pc.auto = normalizeAutoConfig(merged);
        pc.auto.version = (pc.auto.version || 0) + 1;
      }
      if (Array.isArray(p.anchorPoints)) pc.anchorPoints = p.anchorPoints;
      if (Array.isArray(p.bakedSegments)) pc.bakedSegments = p.bakedSegments;
      f.pitchCurve = normalizePitchCurve(pc);
      markDirty();
      refreshAll();
      // 同步给已打开的编辑器（否则它的防抖保存会把旧曲线写回来）
      await pushFragmentPatch(f.id, { pitchCurve: f.pitchCurve });
      return {
        fragmentId: f.id,
        pitchCurve: {
          enabled: f.pitchCurve.enabled,
          auto: f.pitchCurve.auto,
          anchorCount: f.pitchCurve.anchorPoints.length,
          bakedSegmentCount: f.pitchCurve.bakedSegments.length,
        },
      };
    }
    case 'fragment.open': {
      const ids = trackManager.getFragments().map((x) => x.id);
      const f = trackManager.getFragment(p.fragmentId);
      if (!f) throw notFound('fragment', p.fragmentId, ids);
      openFragmentEditor(f);
      emit('fragment.opened', { fragmentId: f.id });
      return { opened: f.id };
    }
    case 'fragment.exportTo':
      return exportFragmentTo(p);
    case 'playback.play':
      await playAll();
      emit('playback.state', { playing: true });
      return { playing: true };
    case 'playback.pause':
      pausePlayback();
      emit('playback.state', { playing: false, paused: true });
      return { paused: true };
    case 'playback.stop':
      stopPlayback();
      emit('playback.state', { playing: false, stopped: true });
      return { playing: false };
    case 'playback.seek': {
      await seekPlayback(Math.max(0, num(p.seconds)));
      return { seconds: getCurrentPlaybackSeconds() };
    }
    case 'playback.get': {
      const position = getCurrentPlaybackSeconds();
      const duration = getPlaybackContentEndSeconds();
      return {
        playing: !!state.isPlaying,
        position: Math.max(0, position),
        duration: Math.max(0, duration),
        synthesizing: !!state.isSynthesizing,
        streaming: (state.streamingSources?.length ?? 0) > 0,
      };
    }
    case 'project.save':
      await saveProject();
      emit('project.saved', { path: state.currentProjectFilePath });
      return { path: state.currentProjectFilePath };
    case 'project.saveAs':
      await saveProjectAs();
      emit('project.saved', { path: state.currentProjectFilePath });
      return { path: state.currentProjectFilePath };
    case 'project.load':
      await loadProject();
      emit('project.changed', { reason: 'load' });
      return shapeSnapshot(snapshot(), { includeNotes: false });
    case 'project.saveTo': {
      await authorize(p.path);
      const ext = (String(p.path).split('.').pop() || '').toLowerCase();
      // 与 Ctrl+S 走同一套判定：内置扩展名写 JSON，其余交给插件编码。
      // 自动化路径尤其需要这个 —— 否则 agent 想"导出一份 .demo"就得自己拼字节。
      if (!BUILTIN_PROJECT_EXTENSIONS.includes(ext)) {
        const api = window.electronAPI?.pluginHost;
        if (!api?.saveDocument) throw mcpError('UNSUPPORTED', 'Plugin system is unavailable');
        const { out } = await buildProjectObject(!!p.embedSingerFiles, !!p.embedAccompanimentAudio);
        // MCP 导出路径不能弹版本询问框：刻意不带 svpVersion，插件按默认 'keep'
        // 沿用源工程的世代与 version 原值。要主动切档请在界面上「另存为 .svp」。
        const r = await api.saveDocument(p.path, out, { target: 'export' });
        if (!r || !r.ok) {
          throw mcpError('INTERNAL', (r && r.message) || 'Plugin save failed', { pluginCode: r && r.code });
        }
        emit('project.saved', { path: p.path, pluginId: r.pluginId, bytes: r.bytes });
        return { path: p.path, pluginId: r.pluginId, bytes: r.bytes, warnings: r.warnings || [] };
      }
      const r = await window.electronAPI.saveFile(p.path, await serializeProject(!!p.embedSingerFiles, !!p.embedAccompanimentAudio));
      if (!r?.success) throw mcpError('INTERNAL', r?.error || 'Save failed');
      state.currentProjectFilePath = p.path;
      markClean();
      emit('project.saved', { path: p.path });
      return { path: p.path };
    }
    case 'project.loadFrom': {
      await authorize(p.path);
      const raw = JSON.parse(await window.electronAPI.readFile(p.path));
      const r = await replace(raw);
      state.currentProjectFilePath = p.path;
      // 从磁盘换了一份工程：上一份文件的来源标记（插件导入）与保存警告不再适用。
      state.projectImportSource = null;
      state.projectSaveWarnings = [];
      markClean();
      // 与界面打开走同一个事件：复位播放（丢掉上一份工程的缓存/流式状态）、
      // 收起欢迎页、记录最近工程。少了它，MCP 切换工程后播放头与音频缓存
      // 仍属于上一份工程，听感上就像"还是先前的歌手在唱"。
      try {
        document.dispatchEvent(new CustomEvent(PROJECT_APPLIED_EVENT, { detail: { filePath: p.path } }));
      } catch (_) { /* 非 DOM 环境忽略 */ }
      // replace 里已经同步过渲染意图；这里不再调，避免同一份声明推两遍
      return r;
    }
    case 'audio.export':
      await exportAll();
      return { started: true };
    case 'audio.exportTo': {
      const settings = await window.electronAPI.getSettings();
      const r = await runExportJob({ ...settings, ...p.options });
      const { encodeWav } = require('../audio/wavEncoder.js');
      const sr = p.options?.sampleRate || 24000;
      const outputAudio = resampleForExport(r.mixedAudio, SAMPLE_RATE, sr, r.numChannels || 1);
      await authorize(p.path);
      const saved = await window.electronAPI.saveFile(
        p.path,
        encodeWav(outputAudio, sr, r.numChannels || 1),
        { backup: false },
      );
      if (!saved?.success) throw mcpError('INTERNAL', saved?.error || 'Export failed');
      return { path: p.path, sampleRate: sr, duration: r.maxDuration };
    }
    case 'lrc.export':
      await exportProjectLrc();
      return { started: true };
    case 'lrc.exportTo': {
      const lrc = buildProjectLrc();
      if (!lrc) throw mcpError('PRECONDITION_FAILED', 'No lyrics to export');
      await authorize(p.path);
      const saved = await window.electronAPI.saveFile(p.path, `\uFEFF${lrc}`, { backup: false });
      if (!saved?.success) throw mcpError('INTERNAL', saved?.error || 'Save failed');
      return { path: p.path };
    }
    case 'settings.get':
      return window.electronAPI.getSettings();
    case 'settings.update':
      return window.electronAPI.saveSettings(p.settings || {});
    case 'ui.open': {
      const actions = {
        singerCreator: () => window.electronAPI.openSingerCreator(),
        singerMarket: () => window.electronAPI.openSingerMarket(),
        modelDownload: () => window.electronAPI.modelDownloadOpen(p.precision),
        resourceManager: () => window.electronAPI.resmgrOpen(),
      };
      const fn = actions[p.target];
      if (!fn) throw mcpError('VALIDATION_ERROR', `Unknown UI target ${p.target}`, { field: 'target' });
      await fn();
      emit('ui.opened', { target: p.target });
      return { opened: p.target };
    }
    default:
      throw mcpError('UNKNOWN_METHOD', `Unknown method ${m}`);
  }
}

export function registerMcpAutomation() {
  if (!window.electronAPI?.onMcpAutomationRequest) return;
  state._ipcCleanups.push(window.electronAPI.onMcpAutomationRequest(async m => {
    try {
      window.electronAPI.sendMcpAutomationResponse({ id: m.id, ok: true, result: await execute(m.method, m.params) });
    } catch (e) {
      window.electronAPI.sendMcpAutomationResponse({
        id: m.id,
        ok: false,
        error: {
          code: e.code || 'INTERNAL',
          message: e.message || String(e),
          field: e.field,
          hint: e.hint,
          details: e.details,
        },
      });
    }
  }));
}

/**
 * 插件宿主转发过来的工程读写（`plugin-host:project-apply`）。
 *
 * 与 MCP 自动化共用同一套 op 语义，是刻意的：插件作者与智能体作者面对的是
 * 同一份 `project.apply` 契约，不存在"通过插件写工程和通过 MCP 写工程行为不同"
 * 的第二语义。区别只在入口与审计，不在语义。
 */
export { execute as executeAutomationRequest };
export { execute as _executeForTests };
