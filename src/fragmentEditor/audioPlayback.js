// B2: wavEncoder.js is now CommonJS — use require instead of ESM import.
const { encodeWav, applyEnvelopesToAudio } = require('../audio/wavEncoder.js');
import safeCallModule from '../shared/safeCall.js';
import projectMeta from '../shared/projectMeta.js';

const { safeCleanup: _safeCleanup } = safeCallModule;
const { normalizeBpm } = projectMeta;

function currentProjectBpm() {
  return normalizeBpm(getCurrentProject()?.bpm, 120);
}
import { showAlertDialog } from '../alertDialog.js';
import { t } from '../i18n/index.js';
import { setLabel } from '../icons/iconHelper.js';
import { getPreviewStatus, setPreviewStatus, setPreviewSettledRanges, computeSilentRanges } from '../shared/previewStatus.js';
import { initPipeline, getFragmentPreviewInferenceOptions, getFragmentExportInferenceOptions } from './pipeline.js';
import {
  getSampleRate,
  getFragmentAudioData, setFragmentAudioData,
  getFragmentIsPlaying,
  getFragmentIsSynthesizing,
  beginFragmentSynthesis, finishFragmentSynthesis,
  getFragmentSynthesisId, waitForFragmentPlayheadDragEnd,
  getFragmentIsAutoInferring,
  getFragmentIsExporting, setFragmentIsExporting,
  getFragmentCurrentTime as _getFragmentCurrentTime, setFragmentCurrentTime,
  getFragmentUseExclusiveMode as _getFragmentUseExclusiveMode,
  getFragmentAudioSettings,
  getFragmentPlayStartPosition as _getFragmentPlayStartPosition, setFragmentPlayStartPosition,
  getFragmentAudioDataSignature, setFragmentAudioDataSignature,
  getPipelineInitialized,
  getWavFileBuffer,
  getSingerAnnotation,
  getCurrentProject,
  getCurrentFragment,
  getEnvelopes,
  getTrackBackend,
  getTimbreVersion,
} from './state.js';
import { getClippedNotes, buildPitchCurveF0Data, isScorePitchMode, render, resetPlayheadFollow } from './canvasRenderer.js';
import { firstNoteStart } from '../shared/activeNotes.js';
import { frontendCacheKey, isPluginBackend } from '../shared/pipelineDecision.js';
// 哈希算法与主进程合成缓存键、主窗口播放签名共用一份（src/shared/hashSignature.js）。
import { hashNumberArray, hashString } from '../shared/hashSignature.js';
import { computePromptCondSignature } from '../shared/promptCondSignature.js';
import { buildMelPostprocessPayload, serializePostprocessForSignature } from './postprocessAccess.js';
import { updateFragmentPlayButton } from './uiControls.js';
// 播放侧的全部状态与行为都在 playbackSession.js（会话独占）。本文件只负责
// 合成编排：缓存签名、IPC 调用、结果落地、导出、后台推理。
import {
  createSession, getCurrentSession, stopPlayback, playheadTick,
  getFragmentAudioContextInternal, loadFragmentAudioSettings,
} from './playbackSession.js';

export { getFragmentAudioContextInternal, loadFragmentAudioSettings, getCurrentSession };
/** 兼容旧调用名：播放头循环现在由会话驱动。 */
export const updateFragmentPlayhead = playheadTick;

// 每次合成一个独立 streamId：chunk / 结束屏障 / cancel 全链路带上它，
// 旧请求的迟到数据就不会被新会话当成自己的音频（IPC channel 是全局共享的）。
let _fragmentStreamSeq = 0;
function nextFragmentStreamId() {
  _fragmentStreamSeq += 1;
  return `frag-${Date.now().toString(36)}-${_fragmentStreamSeq}`;
}

/**
 * 把当前分片的后端声明挂到合成 options 上（options.backend）。
 *
 * 约定见 src/main/svsIpc.js 的 _resolvePluginBackend()：只要 options.backend.type
 * === 'plugin'，主进程就把这一个 options 引用整体交给插件，不再走内置 pipeline。
 *
 * 两条纪律（与 src/renderer/audioPlayback.js 的 attachPluginBackend 保持一致）：
 *   · 内置后端不留痕：{type:'sxs'} 时压根不写 backend 字段，内置链路零差异。
 *   · 其余参数一个都不删：需求要求"给模型的参数都要能传给插件"，这里只追加。
 */
function attachPluginBackend(options) {
  if (!options) return options;
  const backend = getTrackBackend();
  if (backend && backend.type === 'plugin') {
    // 浅拷贝：主进程把同一个 options 引用交给插件，插件改写不能透回
    // 模块级的 trackBackend（那是工程数据）。
    options.backend = { ...backend };
  }
  return options;
}

/**
 * 构建导出用的 per-note 渐入/渐出列表（与 wavEncoder.applyEnvelopesToAudio 对接）。
 * 时间单位：start/duration 用 beats，fadeIn/fadeOut 用秒。
 */
function _buildNoteFadesForExport() {
  const notes = getClippedNotes();
  const out = [];
  for (const n of notes) {
    const fadeInSec = (n.fadeIn && n.fadeIn > 0) ? n.fadeIn / 1000 : 0;
    const fadeOutSec = (n.fadeOut && n.fadeOut > 0) ? n.fadeOut / 1000 : 0;
    if (fadeInSec <= 0 && fadeOutSec <= 0) continue;
    out.push({ startBeat: n.start, durationBeats: n.duration, fadeInSec, fadeOutSec });
  }
  return out;
}

export function stopFragmentPlayback() {
  if (!cancelFragmentSynthesis()) stopPlayback();
}

/**
 * 取消正在进行的推理（与主页面 stopPlayback 的"合成中取消"语义一致）。
 *
 * 分片编辑器此前只停本地音频、从不通知主进程：用户点停止后 GPU 仍会把整段
 * 推理跑完（长分片几十秒），期间按钮停在"合成中"且不可点，下一次播放被
 * `isSynthesizing` 的守卫静默挡住 —— 也就是"停止停不掉推理"。
 *
 * @returns {boolean} 是否确实取消了在途推理
 */
export function cancelFragmentSynthesis() {
  if (!getFragmentIsSynthesizing()) return false;
  // 模型加载阶段不能发 cancel：主进程会落到"无活跃任务 → resetSvsPipeline()"，
  // 把正在初始化的 lazy 实例作废，下次播放要重新加载（与主页面同一守卫）。
  const streamId = getFragmentSynthesisId();
  const inferring = getPreviewStatus() === 'inferring';
  if (inferring && streamId && getPipelineInitialized() && window.electronAPI?.cancelSVSSynthesis) {
    // 带 streamId：主进程若已在跑新一轮，会忽略这次迟到的取消。
    window.electronAPI.cancelSVSSynthesis({ streamId }).catch(() => {});
  }
  // 立即放开重入锁：否则 IDLE 下按钮可点、playFragment 的 guard 却静默 return，
  // 用户看到的是"点了没反应"。旧会话会在最近的检查点（sess.isCurrent）退出。
  // 只有当前 token 的拥有者才允许清合成状态；旧任务迟到结束时不能误清新任务。
  finishFragmentSynthesis(streamId);
  if (inferring) setPreviewStatus('idle');
  // dispose 会话 → 在途 chunk / 收尾 / 兜底播放全部作废
  stopPlayback();
  updateFragmentPlayButton();
  return true;
}

/**
 * 播放中拖拽 playhead 时跳转到新位置。
 * 不重新合成：直接复用已缓存的 fragmentAudioData，从 newStartTime 开始播放。
 */
export async function seekFragmentPlayback(newStartTime) {
  // 用户刚拖动过播放头 = 一次明确的"人在这里"，视口应当跟上（不受 3s 门控）
  resetPlayheadFollow({ reveal: true });

  // 合成进行中的拖拽：不能用旧缓存音频重启播放（与新音符不匹配，且会与合成
  // 完成后的兜底播放叠加成双路音频）。只停掉当前出声并记住新位置，合成完成后
  // 由 playFragment 从该位置整段播放新音频。
  const cur = getCurrentSession();
  if (getFragmentIsSynthesizing()) {
    if (cur && !cur.disposed && cur.kind === 'stream') {
      cur.requestSeekDuringSynthesis(newStartTime);
    } else {
      // 状态不变量已损坏：全局在合成但 owner session 丢失。此时绝不能回落
      // 到可能过期的 fragmentAudioData 播放，否则会播旧版本并与迟到结果叠音。
      setFragmentPlayStartPosition(newStartTime);
      setFragmentCurrentTime(newStartTime);
      cancelFragmentSynthesis();
      render();
    }
    return;
  }

  setFragmentPlayStartPosition(newStartTime);
  const audioData = getFragmentAudioData();
  const signature = getFragmentAudioDataSignature();
  if (!audioData?.length || !signature || signature !== readPreviewSignature()) {
    if (signature || getPreviewStatus() === 'ready') invalidateFragmentPreview();
    // 无可播音频：不能静默返回 —— 播放状态已停但视觉未更新，用户会以为点击无效。
    stopPlayback();
    setFragmentCurrentTime(newStartTime);
    render();
    updateFragmentPlayButton();
    return;
  }

  const exclusive = getFragmentAudioSettings()?.audioOutputMode === 'exclusive';
  setPreviewStatus('ready');
  const sess = createSession(exclusive ? 'exclusive' : 'full');
  if (exclusive) await sess.playExclusive(audioData);
  else await sess.playFullBuffer(audioData);
}

function padAudioToFragmentDuration(audioData) {
  const fragment = getCurrentFragment();
  if (!fragment || !fragment.duration || !audioData || audioData.length === 0) return audioData;
  const bpm = currentProjectBpm();
  const expectedSamples = Math.ceil((fragment.duration / bpm) * 60 * getSampleRate());
  // synthesizeFragmentSVS 返回的 audioData[0] 对应 filledNotes[0].start（首音符起点
  // 相对 fragment），而非 fragment 起点。前置 firstNoteOffsetSample 个零样本使
  // paddedAudio[0] 对齐到 fragment 起点，这样下游 startOffset / currentTime 都以
  // fragment 起点为参考，与 canvas 中 note.start 的 beat 坐标一致。
  const clippedNotes = getClippedNotes();
  const firstNoteOffsetSample = clippedNotes.length > 0
    ? Math.floor((firstNoteStart(clippedNotes) / bpm) * 60 * getSampleRate())
    : 0;
  const requiredLength = Math.max(expectedSamples, firstNoteOffsetSample + audioData.length);
  if (requiredLength <= audioData.length && firstNoteOffsetSample === 0) return audioData;
  const padded = new Float32Array(requiredLength);
  padded.set(audioData, firstNoteOffsetSample);
  return padded;
}

// 推理中 / 失败的目标也有输入签名，但绝不能把它当作可复用音频的签名。
let _previewInput = null;

function startPreview(signature) {
  _previewInput = signature;
  setFragmentAudioDataSignature(null);
  setPreviewStatus('inferring');
  // 无歌词区域（前奏/间奏/尾奏休止）无需推理，直接视为已就绪 → 绿。
  const secPerBeat = 60 / currentProjectBpm();
  const fragment = getCurrentFragment();
  const totalSec = fragment && fragment.duration > 0 ? fragment.duration * secPerBeat : 0;
  const noteRanges = getClippedNotes().map(n => ({
    startSec: n.start * secPerBeat,
    endSec: (n.start + n.duration) * secPerBeat,
  }));
  setPreviewSettledRanges(computeSilentRanges(totalSec, noteRanges));
}

function commitPreview(audioData, signature) {
  if (!ArrayBuffer.isView(audioData) || !audioData.length) throw new Error(t('preview.noAudio'));
  const padded = padAudioToFragmentDuration(audioData);
  setFragmentAudioData(padded);
  setFragmentAudioDataSignature(signature);
  setPreviewStatus('ready');
  return padded;
}

function isCancellation(error) {
  return /cancel|superseded|abort/i.test(`${error?.code || ''} ${error?.message || ''}`);
}

/** 换歌手等强制失效路径也要收回在途任务的提交权，不能只清缓存键。 */
export function invalidateFragmentPreview() {
  _previewInput = null;
  setFragmentAudioDataSignature(null);
  const phase = getPreviewStatus();
  if (getFragmentIsAutoInferring()) {
    finishFragmentSynthesis(getFragmentSynthesisId());
    updateFragmentPlayButton();
  } else if (getFragmentIsSynthesizing()) {
    // 回执与起播之间可能还在等 chunk 队列或拖拽结束，不能续播旧版本。
    cancelFragmentSynthesis();
  }
  if ((phase === 'loading' || phase === 'load-error') && !isPluginBackend(getTrackBackend())) return;
  if (getPreviewStatus() !== 'idle') setPreviewStatus('idle');
}

function readPreviewSignature() {
  try {
    return computeFragmentAudioSignature();
  } catch (error) {
    // 签名无法校验时不能复用音频，也不能让预览故障阻断编辑和自动保存。
    console.warn('[FragmentAudio] Cannot verify preview inputs:', error);
    return null;
  }
}

/** 只在提交编辑或低频轮询时校验；音量、声像等播放期改动不作废合成结果。 */
export function refreshFragmentPreview() {
  const phase = getPreviewStatus();
  if (!['ready', 'inferring', 'error'].includes(phase)) return null;
  const expected = phase === 'ready' ? getFragmentAudioDataSignature() : _previewInput;
  const current = readPreviewSignature();
  if (expected !== current || (phase === 'ready' && !getFragmentAudioData()?.length)) {
    invalidateFragmentPreview();
  }
  return current;
}

function isCurrentPreview(id, signature) {
  if (getFragmentSynthesisId() !== id) return false;
  if (signature === readPreviewSignature()) return true;
  invalidateFragmentPreview();
  return false;
}

/**
 * 与服务端 AudioSegmentation.hashArray 语义一致的 FNV-1a 32-bit 哈希。
 * 算法本体在 src/shared/hashSignature.js，三处消费方调同一个函数。
 */
function _hashArrayFNV(arr) {
  return hashNumberArray(arr);
}

// ---- 签名分量缓存：让"内容没变"的签名计算接近 O(1) ----
//
// 为什么需要：computeFragmentAudioSignature 是编辑器最热的签名入口 —— 400ms
// 自动推理轮询（autoInference._tick）每拍一次、每次播放一次、后台推理前中后
// 各一次。它本身只是拼串，但四个分量每次都要重算：
//   · pitchCurveF0 全量逐帧求值（长分片 7–15ms，见 canvasRenderer 里
//     buildPitchCurveF0Data 的注释；现已在那边按内容记忆化）；
//   · 参考 WAV 的 FNV 哈希（hashNumberArray 对 >2000 元素的数组是采样，仍要
//     走 ~2000 次 DataView 写入 + 每次新分配两个 TypedArray）；
//   · 后处理曲线序列化（每条锚点两次 toFixed + 拼串 + join）；
//   · prompt cond 签名（歌手数据的 text/f0/time 全量拼串，f0 上千帧还要新建
//     两条 Float32Array）。
//
// 各分量各自的失效键（逐一对应输入，不做"版本号猜覆盖"）：
//   · f0Hash：按 F0 数组**实例**记忆化。buildPitchCurveF0Data 已保证"输入一致
//     → 同一条数组"，且该数组只读（下游只做 hashNumberArray / 逐帧读 / IPC
//     结构化克隆），所以数组实例就是内容身份。
//   · refHash：WAV 缓冲**对象引用 + 字节长度**。WAV 由 IPC 整块下发（换文件必然
//     是新对象），唯一的写入方是 setWavFileBuffer，没有原地改写的路径。
//   · ppHash：getTimbreVersion()。后处理的每条改动路径（含拖拽锚点逐帧）都会
//     invalidateTimbreCache() / setPostprocess()，版本号即内容代际 —— 与
//     postprocessAccess.getTimbreCurveCache 的失效口径完全一致。
//   · promptHash：singerData / midiNotes / f0Data 三个**引用**。singerAnnotation
//     只会被 setSingerAnnotation() 整块替换，不会被原地改写（见 state.js）。
//   · notesHash 刻意不缓存：它只是一次歌词/微调字段的线性遍历（微秒级），
//     而能覆盖它的失效键（逐字段内容指纹）算起来和它一样贵，缓存没有净收益。
const _f0HashCache = new WeakMap(); // Float32Array -> number
let _refHashCache = { buffer: null, length: -1, result: 0 };
let _ppSigCache = { version: -1, result: '' };
let _promptHashCache = { singerData: null, midiNotes: null, f0Data: null, result: 0 };

/** F0 数组的 FNV 哈希（按数组实例记忆化，见上面的失效键清单）。 */
function _hashF0Cached(arr) {
  const hit = _f0HashCache.get(arr);
  if (hit !== undefined) return hit;
  const result = _hashArrayFNV(arr);
  _f0HashCache.set(arr, result);
  return result;
}

/** 参考 WAV 的 FNV 哈希（按缓冲引用 + 字节长度记忆化）。 */
function _hashRefAudioCached(buffer) {
  if (!buffer) return 0;
  // ArrayBuffer 与 Uint8Array 都取 byteLength：同一条 WAV 的两种视图会得到
  // 同一个长度，且与原实现"转成 Uint8Array 再按长度采样"的口径一致。
  const length = buffer.byteLength !== undefined ? buffer.byteLength : buffer.length;
  const cached = _refHashCache;
  if (cached.buffer === buffer && cached.length === length) return cached.result;
  const refBytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : buffer;
  const result = _hashArrayFNV(refBytes);
  _refHashCache = { buffer, length, result };
  return result;
}

/** 后处理曲线签名串（按 timbreVersion 记忆化）。 */
function _ppSignatureCached() {
  const version = getTimbreVersion();
  const cached = _ppSigCache;
  if (cached.version === version) return cached.result;
  const result = serializePostprocessForSignature();
  _ppSigCache = { version, result };
  return result;
}

/** prompt cond 输入哈希（按三份输入对象的引用记忆化）。 */
function _promptHashCached(singerData, midiNotes, f0Data) {
  const cached = _promptHashCache;
  if (cached.singerData === singerData && cached.midiNotes === midiNotes
      && cached.f0Data === f0Data) return cached.result;
  // maxPromptFrames 固定为 undefined（与改动前一致），因此不需要进键。
  const result = hashString(computePromptCondSignature(singerData, midiNotes, f0Data, undefined));
  _promptHashCache = { singerData, midiNotes, f0Data, result };
  return result;
}

/**
 * 下发给管线的音高来源。
 * score 时 pitchCurveF0 已经是 null，这里再带一个显式标记 —— 否则管线分不清
 * "没有曲线"和"要 score"，会把 note.pitch 填成逐音符恒定的平直 F0。
 */
function currentPitchControl() {
  return isScorePitchMode() ? 'score' : 'manual';
}

/**
 * 计算当前 fragment 合成输入的签名（notes + 选项）。
 * 与服务端 computeSynthCacheKey 覆盖的字段一致。
 * 注意：签名不包含 playStartPosition — 起始位置变化不影响音频内容。
 *
 * 成本：拼串本身很便宜，四个重分量（F0 曲线 / WAV 哈希 / 后处理序列化 /
 * prompt cond 签名）已各自记忆化，输入没变时整次调用只剩一次 O(音符数) 的
 * notesHash 与若干次 O(1) 查表 —— 400ms 轮询因此不再持续吃主线程。
 */
export function computeFragmentAudioSignature() {
  const notes = getClippedNotes();
  const bpm = currentProjectBpm();
  const previewOpts = getFragmentPreviewInferenceOptions();
  // 签名只需要"输入变了"的哈希：F0 后处理链的结果已由下方 ppHash 单独覆盖，
  // 这里跳过整条滤波（400ms 自动推理轮询会反复调用本函数）。
  const pitchCurveF0 = buildPitchCurveF0Data({ postprocess: false });
  const refAudioWavBuffer = getWavFileBuffer();
  const autoShiftEl = document.getElementById('autoShiftCheck');
  const autoShift = autoShiftEl ? autoShiftEl.checked : false;
  const fragment = getCurrentFragment();
  const singerId = fragment?.singerId || null;

  // notes hash — 与服务端 computeSynthCacheKey 保持一致的字段拼接
  // （含 noteType：3=连音。MIDI 导入的连音音符只带 noteType、没有 isSlur 标志。）
  let notesHash = 0;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    let s = `${n.lyric || ''}|${n.pitch}|${n.start}|${n.duration}|${n.isSlur ? 1 : 0}|${n.isContinuation ? 1 : 0}|t${n.noteType || 0}`;
    if (n.phonemeAdjustments) {
      for (const adj of n.phonemeAdjustments) {
        s += `|dr:${adj.durationRatio}|or:${adj.offsetRatio || 0}`;
        if (adj.volumePoints) {
          for (const vp of adj.volumePoints) s += `:${vp.t}:${vp.v}`;
        }
      }
    }
    if (n.vibrato && n.vibrato.enabled) {
      s += `|vib:${n.vibrato.enabled ? 1 : 0}:${n.vibrato.depth}:${n.vibrato.rate}:${n.vibrato.start}:${n.vibrato.length}:${n.vibrato.fadeIn}`;
    }
    for (let j = 0; j < s.length; j++) {
      notesHash = ((notesHash << 5) - notesHash + s.charCodeAt(j)) | 0;
    }
  }

  const f0Hash = pitchCurveF0 ? _hashF0Cached(pitchCurveF0) : 0;

  // 音色 / 后处理曲线 hash：频谱后处理不改变 F0，必须单独进签名。
  let ppHash = 0;
  const ppSignature = _ppSignatureCached();
  for (let i = 0; i < ppSignature.length; i++) {
    ppHash = ((ppHash << 5) - ppHash + ppSignature.charCodeAt(i)) | 0;
  }

  // refAudioWavBuffer hash — FNV-1a 全量采样 + 长度折叠，与服务端一致。
  // 缓冲引用没变时直接复用上次结果（见 _hashRefAudioCached 的失效键说明）。
  const refHash = _hashRefAudioCached(refAudioWavBuffer);

  const singerAnn = getSingerAnnotation() || {};
  const promptHash = _promptHashCached(
    singerAnn.singerData,
    singerAnn.midiNotes,
    singerAnn.f0Data,
  );

  // 音高来源也必须进签名：manual 空曲线与 score 都产出 pitchCurveF0=null。
  const pitchControl = currentPitchControl();
  // 与主进程 computeSynthCacheKey 的字段集保持一致：采样器 / Q-Drift / 精度 /
  // CFG 曲线 / 动态阈值都会改变输出，漏进签名就会"改了设置却播旧音频"。
  const schedSig = `${previewOpts.cfgScheduleMode || 'constant'}:${previewOpts.cfgStrengthStart ?? ''}:${JSON.stringify(previewOpts.cfgScheduleKeyframes || null)}`;
  const dynSig = previewOpts.dynamicThresholdEnabled ? `1:${previewOpts.dynamicThresholdPercentile}` : '0';
  return `${notesHash}_${bpm}_${f0Hash}_${refHash}_p${promptHash}_${previewOpts.nSteps}_${previewOpts.cfg}_${previewOpts.cfgRescale}_${autoShift}_${singerId || 'noid'}_${previewOpts.diffStepChunk ? 1 : 0}_${previewOpts.diffStepChunkFrames || 500}_${previewOpts.diffStepOverlapFrames !== undefined ? previewOpts.diffStepOverlapFrames : 50}_pp${ppHash}_${pitchControl}_sm${previewOpts.sampler || 'euler'}_qd${previewOpts.qdrift ? 1 : 0}_pm${previewOpts.modelPrecision || 'fp32'}_cs${schedSig}_dt${dynSig}`
    + `_frag${fragment?.id ?? ''}_dur${fragment?.duration ?? 0}`
    + frontendCacheKey(getFragmentAudioSettings());
}

/** 合成 options 的公共部分（预览 / 后台推理共用，避免两处字段漂移）。 */
function buildPreviewOptions(previewOpts, extra) {
  return attachPluginBackend({
    f0Envelope: null,
    pitchCurveF0: buildPitchCurveF0Data() || null,
    pitchControl: currentPitchControl(),
    refAudioWavBuffer: getWavFileBuffer() || null,
    refSingerData: (getSingerAnnotation() || {}).singerData || null,
    refMidiNotes: (getSingerAnnotation() || {}).midiNotes || null,
    refF0Data: (getSingerAnnotation() || {}).f0Data || null,
    singerId: getCurrentFragment()?.singerId || null,
    autoShift: document.getElementById('autoShiftCheck').checked,
    nSteps: previewOpts.nSteps,
    cfg: previewOpts.cfg,
    cfgRescale: previewOpts.cfgRescale,
    // 采样器 / Q-Drift / 精度：必须与主窗口同口径下发。它们既改变输出，
    // 也进主进程缓存键 —— 漏传会让两条路径各推一份且缓存互不命中。
    sampler: previewOpts.sampler,
    qdrift: previewOpts.qdrift,
    modelPrecision: previewOpts.modelPrecision,
    diffStepChunk: previewOpts.diffStepChunk,
    diffStepChunkFrames: previewOpts.diffStepChunkFrames,
    diffStepOverlapFrames: previewOpts.diffStepOverlapFrames,
    cfgScheduleMode: previewOpts.cfgScheduleMode,
    cfgStrengthStart: previewOpts.cfgStrengthStart,
    cfgScheduleKeyframes: previewOpts.cfgScheduleKeyframes,
    dynamicThresholdEnabled: previewOpts.dynamicThresholdEnabled,
    dynamicThresholdPercentile: previewOpts.dynamicThresholdPercentile,
    melPostprocess: buildMelPostprocessPayload(
      getClippedNotes(),
      currentProjectBpm(),
      getSampleRate(),
      480,
    ),
    ...extra,
  });
}

/** 按当前输出设置整段播放（缓存命中 / 流式未启动的兜底 / seek 后续播）。 */
async function playWholeBuffer(sess, audioData, opts = {}) {
  // 交付缺口续播：从当前可听位置开始，避免把已经听过的部分重放一遍。
  if (Number.isFinite(opts.startSec)) {
    sess.startPositionSec = Math.max(0, opts.startSec);
  }
  const exclusive = getFragmentAudioSettings()?.audioOutputMode === 'exclusive';
  if (exclusive) await sess.playExclusive(audioData);
  else await sess.playFullBuffer(audioData);
}

export async function playFragment() {
  // 重入保护：防止连续调用导致前一次 finally 提前把 fragmentIsSynthesizing
  // 置 false，使后续进度回调失效。
  if (getFragmentIsSynthesizing() || getFragmentIsExporting()) return;
  if (getFragmentIsAutoInferring()) invalidateFragmentPreview();
  // 新一轮播放：清掉上一次会话残留的分页动画；若播放头在视口外，第一帧就回填。
  resetPlayheadFollow({ reveal: true });

  // 作废旧会话并开新一轮。会话号即身份：所有异步续体据此判断自己是否过期。
  const sess = createSession('stream');
  sess.streamId = nextFragmentStreamId();
  sess.beginStreaming();
  const startAudio = getFragmentAudioData();
  console.log('[FragPlay] playFragment begin ' + JSON.stringify({
    session: sess.id,
    streamId: sess.streamId,
    playFromSec: sess.startPositionSec,
    hasCachedAudio: !!(startAudio && startAudio.length > 0),
    cachedAudioLength: startAudio ? startAudio.length : 0,
    hasCachedSignature: getFragmentAudioDataSignature() !== null,
  }));
  // 合成状态属于 token，不属于 session：session 被 seek/stop dispose 后，
  // 这个 Promise 仍要在结束时释放自己设置的状态（token 不匹配的新任务除外）。
  beginFragmentSynthesis(sess.streamId);
  updateFragmentPlayButton();

  let currentSignature;
  try {
    if (!getPipelineInitialized()) await initPipeline();
    if (!sess.isCurrent) return;
    await loadFragmentAudioSettings();
    if (!sess.isCurrent) return;
    const notes = getClippedNotes();
    if (!notes.length) {
      invalidateFragmentPreview();
      return;
    }

    // 缓存优化：签名相同且已有音频 → 直接整段播放，跳过 IPC 合成。
    currentSignature = computeFragmentAudioSignature();
    const cachedAudio = getFragmentAudioData();
    if (cachedAudio && cachedAudio.length > 0 && getFragmentAudioDataSignature() === currentSignature) {
      setPreviewStatus('ready');
      await playWholeBuffer(sess, cachedAudio);
      return;
    }

    startPreview(currentSignature);
    // chunk 监听归会话所有：直到会话 dispose 才摘除。
    // 旧实现在 invoke 回执后立刻摘监听，而 chunk 与回执走不同 IPC 通道，
    // 仍在队列里的块被永久丢弃 → "前面有声音、后面整段静音"。
    sess.chunkCleanup = window.electronAPI.onFragmentSVSChunkAudio((chunkInfo) => {
      sess.pushChunk(chunkInfo);
    });
    // 结束屏障与 chunk 共用同一条串行队列：END 入队后，drain() 返回即证明
    // lastSeq 之前的所有块都已处理完，才允许把 scheduler 置为 inferenceDone。
    sess.endCleanup = window.electronAPI.onFragmentSVSStreamEnd?.((info) => {
      sess.noteStreamEnd(info);
    }) || null;

    const previewOpts = getFragmentPreviewInferenceOptions();
    const audioData = await window.electronAPI.synthesizeFragmentSVS({
      notes,
      bpm: currentProjectBpm(),
      options: buildPreviewOptions(previewOpts, {
        streamId: sess.streamId,
        // 用户拖过进度条（从中间起播）时，多 segment 路径优先推理播放头所在段，
        // 与后台自动推理一致；单段分块流式仍按时间顺序推进（块间有上文依赖）。
        priorityTimeSec: Number.isFinite(sess.startPositionSec) ? sess.startPositionSec : 0,
      }),
    });
    // 旧输入的缓存和已排程的 chunk 都必须作废。
    if (!sess.isCurrent || !isCurrentPreview(sess.streamId, currentSignature)) return;

    const padded = commitPreview(audioData, currentSignature);
    console.log(`[FragPlay] INFERENCE RETURNED | session=${sess.id} streamingStarted=${sess.streamStarted} pendingSeek=${sess.pendingSeek !== null} t=${Date.now()}`);

    // 结束屏障优先：END 在 invoke 回执之前由主进程发出，处理完它的队列项
    // 才证明"最后一块已交付"。不支持 END 的路径（插件 / 老主进程 / 测试桩）
    // 退化为原来的回执语义，但不再把它当作普遍正确的排序保证。
    if (!sess.endSeen) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      sess.markLegacyDelivery();
    }
    await sess.drain();
    if (!sess.isCurrent || getFragmentAudioDataSignature() !== currentSignature) return;

    // 只有确认交付完成后才标记推理完成：过早置位会让 checkUnderrun 直接
    // 返回 false，尾段 chunk 未到时 source 播完 → 播放头冲进静音区、提前收尾。
    await sess.setInferenceDone();
    if (!sess.isCurrent || getFragmentAudioDataSignature() !== currentSignature) return;
    // 交付确认到位后再给收尾判据一次机会（isLast 可能早于 END 到达）。
    sess._maybeFinish();

    // 合成期间用户拖拽了播放头：从新位置整段播放新音频。
    if (sess.pendingSeek !== null) {
      // 若合成恰好在拖拽过程中完成，先等最终位置落定，避免从 mousedown
      // 的旧位置抢先起播（慢速拖动/长按时尤其明显）。
      await waitForFragmentPlayheadDragEnd();
      if (!sess.isCurrent || getFragmentAudioDataSignature() !== currentSignature
          || !isCurrentPreview(sess.streamId, currentSignature)) return;
      const pos = sess.pendingSeek;
      sess.pendingSeek = null;
      sess.startPositionSec = pos;
      setFragmentPlayStartPosition(pos);
      await playWholeBuffer(sess, padded);
      return;
    }

    // 交付缺口（END 明确 failed / cancelled / seq 不连续）：绝不能把不完整
    // 音频当成正常播完。gap 收尾时记录了可听位置，这里用整段 buffer 从该
    // 位置继续，已播过的部分不重复。
    if (sess.gapDetected && sess.isCurrent) {
      const resumeSec = Number.isFinite(sess.gapResumeSec) ? sess.gapResumeSec : sess.startPositionSec;
      console.warn(`[FragPlay] GAP FALLBACK | session=${sess.id} from=${resumeSec.toFixed(3)}s status=${sess.streamEndStatus || 'incomplete'} firstFailedSeq=${sess.firstFailedSeq ?? '-'}`);
      await playWholeBuffer(sess, padded, { startSec: resumeSec });
      return;
    }

    // 流式从未启动（插件后端 / 单块未触发回调 / 全部块都在起播点之前）：整段兜底。
    // 判据只看当前会话自己的状态 —— 全局 isPlaying 可能被别的播放模式/上一轮
    // 残留占用，拿它当唯一条件会让整段兜底被跳过 → 完全静音。
    if (!sess.streamStarted && sess.isCurrent && !sess.userStopped
        && sess.pendingSeek === null && !sess.hasStartedSources()) {
      await playWholeBuffer(sess, padded);
    }
  } catch (error) {
    if (!sess.isCurrent) return;
    if (currentSignature && !isCurrentPreview(sess.streamId, currentSignature)) return;
    // 初始化失败由 initPipeline 处理，保留“重试加载”而不是改成“重试推理”。
    if (isCancellation(error)) {
      if (getPreviewStatus() === 'inferring') setPreviewStatus('idle');
      console.log('[FragmentAudio] Synthesis cancelled');
    } else if (getPreviewStatus() !== 'load-error') {
      _previewInput = currentSignature;
      setPreviewStatus('error');
      console.error(t('fragment.synthesisFailed') + ':', error);
      showAlertDialog(t('fragment.synthesisFailedDetail', { detail: error.message }));
    }
    stopPlayback();
    setFragmentCurrentTime(0);
    updateFragmentPlayButton();
  } finally {
    // 合成状态按任务 token 释放，而不是按 sess.isCurrent：
    // seek 期间 session 可能被停音频/dispose，但本任务仍需释放自己设置的
    // synthesizing 标志；若新任务已接管则 token 不匹配，不能误清。
    if (finishFragmentSynthesis(sess.streamId)) {
      updateFragmentPlayButton();
    }
  }
}

export function canAutoInferFragment() {
  // 已成功预览过和“旧预览现在仍能播”是两件事。换歌手会主动清空签名。
  return !!getCurrentFragment() && getFragmentAudioData()?.length > 0
    && !getFragmentIsPlaying() && !getFragmentIsSynthesizing()
    && !getFragmentIsAutoInferring() && !getFragmentIsExporting()
    && !['loading', 'load-error'].includes(getPreviewStatus()) && getClippedNotes().length > 0;
}

/**
 * 后台静默合成：只重算音频并写入 fragmentAudioData，不播放、不弹错误对话框。
 * 供"编辑后自动实时推理"（设置项 autoRealtimeInference）使用。
 *
 * 与已有分段缓存的协同：主进程多 segment 路径按 segment 计算缓存键，未改动的
 * segment 直接命中、跳过 diffusion+vocoder。因此这里刻意不清缓存。
 *
 * @param {{priorityTimeSec?: number}} [opts]
 * @returns {Promise<'ok'|'skip'|'error'>}
 */
export async function synthesizeFragmentInBackground(opts = {}) {
  if (!canAutoInferFragment()) return 'skip';
  const currentSignature = computeFragmentAudioSignature();
  if (currentSignature === getFragmentAudioDataSignature()) return 'skip';

  const streamId = nextFragmentStreamId();
  beginFragmentSynthesis(streamId, { background: true });
  updateFragmentPlayButton();
  try {
    if (!getPipelineInitialized()) await initPipeline();
    if (getFragmentSynthesisId() !== streamId) return 'skip';
    await loadFragmentAudioSettings();

    if (!isCurrentPreview(streamId, currentSignature)) return 'skip';
    if (getFragmentIsPlaying() || getFragmentIsExporting()
        || getFragmentAudioSettings()?.autoRealtimeInference === false) return 'skip';

    startPreview(currentSignature);
    const previewOpts = getFragmentPreviewInferenceOptions();
    const audioData = await window.electronAPI.synthesizeFragmentSVS({
      notes: getClippedNotes(),
      bpm: currentProjectBpm(),
      options: buildPreviewOptions(previewOpts, {
        // 后台推理：主进程不下发流式 chunk，避免无意义的分片间 IPC 拷贝。
        background: true,
        streamId,
        priorityTimeSec: Number.isFinite(opts.priorityTimeSec) ? opts.priorityTimeSec : 0,
      }),
    });

    if (!isCurrentPreview(streamId, currentSignature)) return 'skip';

    commitPreview(audioData, currentSignature);
    console.log('[FragmentAudio] Background inference done (preview audio refreshed)');
    return 'ok';
  } catch (error) {
    // 取消/被取代不算推理失败（归为 'error' 会误触发 15 秒冷却）。
    if (!isCurrentPreview(streamId, currentSignature)) return 'skip';
    if (isCancellation(error)) {
      if (getPreviewStatus() === 'inferring') setPreviewStatus('idle');
      return 'skip';
    }
    if (getPreviewStatus() === 'load-error') return 'error';
    setPreviewStatus('error');
    const msg = (error && error.message) || '';
    // 远程 API 的失败必须显式提示：401/403、429、超时、网络不通都是用户能
    // 立刻处理的问题，静默吞掉会让用户以为"合成还在跑"或"没声音"。
    if (/\[API[ \]]/i.test(msg)) {
      try {
        showAlertDialog(t('fragment.synthesisFailedDetail', { detail: msg }));
      } catch (_) { /* 弹窗失败也要保留下面的 warn 日志 */ }
    }
    console.warn('[FragmentAudio] Background inference failed:', error && error.message);
    return 'error';
  } finally {
    if (finishFragmentSynthesis(streamId)) updateFragmentPlayButton();
  }
}

export async function exportFragment() {
  if (getFragmentIsSynthesizing() || getFragmentIsExporting()) return;
  const btnExportFragment = document.getElementById('btn-export-fragment');
  const originalText = btnExportFragment.textContent;
  btnExportFragment.disabled = true;
  setLabel(btnExportFragment, t('fragment.exporting'), { icon: 'download' });
  setFragmentIsExporting(true);
  try {
    if (!getPipelineInitialized()) await initPipeline({ preview: false });
    await loadFragmentAudioSettings();

    const exportOpts = getFragmentExportInferenceOptions();
    const bpm = currentProjectBpm();
    const audioData = await window.electronAPI.synthesizeFragmentSVS({
      notes: getClippedNotes(),
      bpm,
      options: attachPluginBackend({
        f0Envelope: null,
        pitchCurveF0: buildPitchCurveF0Data() || null,
        pitchControl: currentPitchControl(),
        refAudioWavBuffer: getWavFileBuffer() || null,
        refSingerData: (getSingerAnnotation() || {}).singerData || null,
        refMidiNotes: (getSingerAnnotation() || {}).midiNotes || null,
        refF0Data: (getSingerAnnotation() || {}).f0Data || null,
        singerId: getCurrentFragment()?.singerId || null,
        autoShift: document.getElementById('autoShiftCheck').checked,
        nSteps: exportOpts.nSteps,
        cfg: exportOpts.cfg,
        cfgRescale: exportOpts.cfgRescale,
        sampler: exportOpts.sampler,
        qdrift: exportOpts.qdrift,
        modelPrecision: exportOpts.modelPrecision,
        melPostprocess: buildMelPostprocessPayload(
          getClippedNotes(),
          bpm,
          getSampleRate(),
          480,
        ),
      }),
    });
    const paddedAudio = padAudioToFragmentDuration(audioData);
    const envelopes = getEnvelopes();
    const noteFades = _buildNoteFadesForExport();
    const stereoData = applyEnvelopesToAudio(paddedAudio, getSampleRate(), bpm, envelopes.volume, envelopes.pan, noteFades);
    const wavData = encodeWav(stereoData, getSampleRate(), 2);
    const result = await window.electronAPI.showSaveDialog({
      filters: [{ name: 'WAV Audio', extensions: ['wav'] }],
    });
    if (!result.canceled && result.filePath) {
      await window.electronAPI.saveFile(result.filePath, wavData, { backup: false });
    }
  } catch (error) {
    console.error(t('fragment.exportFailed') + ':', error);
    showAlertDialog(t('fragment.exportFailedDetail', { detail: error.message }));
  } finally {
    setFragmentIsExporting(false);
    btnExportFragment.disabled = false;
    setLabel(btnExportFragment, originalText, { icon: 'download' });
  }
}