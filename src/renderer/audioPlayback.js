import { state, dom, trackManager, setTimeDisplay } from './state.js';
import { SAMPLE_RATE } from './constants.js';
import { t } from '../i18n/index.js';
import { TRANSPORT, getTransportState, setTransport, setTransportProgress, clearTransportStatus } from './transport.js';
import { getPreviewStatus, setPreviewStatus, setPreviewRanges, setPreviewSettledRanges, computeSilentRanges } from '../shared/previewStatus.js';
import { setLabel as _setLabel } from '../icons/iconHelper.js';
import { showAlertDialog } from '../alertDialog.js';
import { resolveQDriftDefault } from '../inference/pipeline/qdrift/defaults.js';
// F2/F3：主窗口参与合成的音符集合必须与分片编辑器同一套（过滤未激活重叠 +
// 裁剪 + 排序）。这份构造连同上层的 pitchCurveF0 / melPostprocess 一起收敛到
// audioSignature.prepareFragmentForSynthesis —— 签名与下发载荷必须同源，
// 否则"签名说没变、实际下发内容变了"这类静默 bug 会重新长出来。
import {
  computeProjectSignature,
  prepareFragmentForSynthesis,
  clearFragmentPrepCache,
} from './audioSignature.js';
import { computeAudibility } from '../shared/trackAudibility.js';
import { firstNoteStart, computeActiveClippedNotes } from '../shared/activeNotes.js';
import { normalizeVolumeEnvelope, applyVolumeEnvelopeInPlace } from '../shared/volumeEnvelope.js';
import { frontendCacheKey } from '../shared/pipelineDecision.js';
import { formatTime } from './uiControls.js';
import { drawPlayheadLine, drawPausedPlayheadAt, clearPlayheadLine, tickPlayheadFollow, resetPlayheadFollow, settlePlayheadFollow, resetFollowAnchor } from './timelineRenderer.js';
import { StreamingScheduler } from '../shared/streamingScheduler.js';
import { registerTrackGain, clearTrackGains, applyAudibility, getOrCreateTrackGain, subscribeAudibilityChange } from './trackGainMixer.js';
// 播放头/时间码必须按"耳朵听到的位置"走，而不是渲染线程的 currentTime
// （输出设备缓冲会让声音晚 20–120 ms 到喇叭 → 指示器稳定跑在声音前面）。
import { getAudibleElapsedSec, getAudibleContextTime } from '../shared/audioOutputClock.js';
import { getSingerBackend, normalizeBackend } from '../editor/trackManager.js';
import { clearPluginBlockingOverlay } from './pluginBlockingOverlay.js';
// 2.4: 渲染进程此前没有统一的异常兜底策略，静默 catch 占全库 44.8%。
// 清理型副作用（disconnect / stop / 退订）统一走 safeCleanup，失败留痕但不打断主流程。
import safeCallModule from '../shared/safeCall.js';
import projectMeta from '../shared/projectMeta.js';
import { PROJECT_APPLIED_EVENT, PROJECT_EDITED_EVENT } from './constants.js';

const { safeCleanup, safeCallAsync: _safeCallAsync } = safeCallModule;
const { normalizeBpm: _normalizeProjectBpm } = projectMeta;

// ==================== 插件后端接线 ====================

/**
 * 参与演唱的分片是否全部交由插件后端负责。
 *
 * 全部是插件轨道时不必初始化内置 SVS pipeline —— 用户没下载 SXS 模型、或模型
 * 加载失败，都不该连带挡住插件轨道的播放/导出。一旦混入内置轨道就照旧初始化。
 *
 * @param {Array} allFragments
 * @param {Map<string, object>} singerMap
 * @returns {boolean}
 */
function allFragmentsUsePluginBackend(allFragments, singerMap) {
  if (!allFragments || allFragments.length === 0) return false;
  return allFragments.every((fragment) => {
    const singer = singerMap.get(fragment.singerId);
    return !!singer && getSingerBackend(singer).type === 'plugin';
  });
}

/**
 * 把 singer 的后端声明挂到合成 options 上（options.backend）。
 *
 * 约定见 src/main/svsIpc.js 的 _resolvePluginBackend()：只要 options.backend.type
 * === 'plugin'，主进程就把这一个 options 引用整体交给插件，不再走内置 pipeline。
 *
 * 两条纪律：
 *   · **内置轨道不留痕**：{type:'sxs'} 时压根不写 backend 字段 —— 少一个字段的请求
 *     与本次改动之前逐字节等价，内置链路不会有任何行为差异，也不必担心哪些未知
 *     字段被下游误读。
 *   · **其余参数一个都不许删**：需求要求"给模型传递的参数都要能传递给插件"，主进程
 *     侧的透传已经实现，渲染侧只负责追加 backend，不挑字段、不裁剪。
 *
 * 返回值是同一份 options（就地追加），方便直接嵌进调用点的对象字面量。
 *
 * @param {object} options 合成参数（f0Envelope / pitchCurveF0 / nSteps / …）
 * @param {object} [singer] 该分片所属轨道
 * @returns {object} options 本身
 */
function attachPluginBackend(options, singer) {
  if (!singer || !options) return options;
  // normalizeBackend() 顺带做了一份防御性浅拷贝：主进程把同一个 options 引用交给
  // 插件，插件理论上能改写它，这种改写不能透回 singer.backend（那是工程数据）。
  const backend = normalizeBackend(getSingerBackend(singer));
  if (backend.type === 'plugin') options.backend = backend;
  return options;
}

// ==================== Accompaniment helpers ====================

/**
 * Get all accompaniment tracks that have loaded audio buffers.
 *
 * 静音/独奏在这里一并生效：伴奏是独立 source（不经过人声混音），如果只在
 * 人声侧过滤，独奏时伴奏仍会照常播放 —— 用户按 Solo 听到的会是"这条人声
 * + 完整伴奏"，等于没独奏。
 *
 * @returns {Array} Singer objects with type === 'accompaniment' and audioBuffer set
 */
function getAccompanimentTracks({ includeInaudible = false } = {}) {
  const singers = trackManager.getSingers();
  // audibility 唯一的读者是下面那句过滤：要"全部伴奏"时它算完就扔。
  // 这个函数被 getAccompanimentMaxEndSample() 调用，而后者又在
  // getPlaybackContentEndSeconds() 里 —— 独占播放头的 rAF / MCP 状态查询每帧
  // 走一次，白算一遍全轨遍历没有意义。仅在真的需要过滤时才构建。
  const audibility = includeInaudible ? null : computeAudibility(singers);
  return singers.filter(s => s.type === 'accompaniment'
    && (s.audioChannels?.length || s.audioBuffer)
    && (includeInaudible || audibility.audible(s)));
}

/**
 * 统一的"分轨片段可听性"约定（P3）：
 *   · 无 trackId（旧主进程 / 无分轨数据的兼容片段）→ 可听；
 *   · 有 trackId 但工程里已找不到该轨（轨道被删除但 segments 残留）→ 不可听。
 * 共享 / 流式 / 独占三条播放路径都走这里，避免同一份 segments 在不同模式下
 * 可听性不一致（旧实现三处分别写了 true / false / true）。
 */
function _isTrackSegmentAudible(trackId, singersById, audibility) {
  if (!trackId) return true;
  const track = singersById.get(trackId);
  return track ? audibility.audible(track) : false;
}

/**
 * 播放侧统一的 bpm 兜底：0 / NaN / 负值一律按 120 处理。
 *
 * 为什么需要：`projectManager.loadProject` 用 `obj.project.bpm ?? 120` 赋值，
 * `??` 只挡 null/undefined，手改过或外部生成的工程文件完全可以把 bpm 写成 0。
 * 届时节拍→秒换算得到 Infinity/NaN：结束判定 `elapsed >= Infinity` 永不成立，
 * 播放头走过内容末尾也不收尾（`_finishNaturally` 又会把 Infinity 折成 0）。
 * 与主进程 svsIpc / apiInference 的 `effectiveBpm` 采用同一约定。
 */
function normalizeBpm(bpm) {
  return _normalizeProjectBpm(bpm, 120);
}

/**
 * Calculate the maximum end sample across all accompaniment tracks.
 * @param {number} bpm - Project BPM
 * @param {object} [options]
 * @param {boolean} [options.includeInaudible=false] - Whether to include muted/non-solo tracks
 * @returns {number} Maximum end sample position
 */
function getAccompanimentMaxEndSample(bpm, { includeInaudible = false } = {}) {
  const safeBpm = normalizeBpm(bpm);
  let maxEndSample = 0;
  for (const track of getAccompanimentTracks({ includeInaudible })) {
    const startSample = Math.round((track.accompanimentStartTime || 0) / safeBpm * 60 * SAMPLE_RATE);
    const sourceLength = track.audioChannels?.[0]?.length || track.audioBuffer?.length || 0;
    const endSample = startSample + Math.ceil(sourceLength * SAMPLE_RATE / (track.audioSampleRate || SAMPLE_RATE));
    if (endSample > maxEndSample) maxEndSample = endSample;
  }
  return maxEndSample;
}

/**
 * 推理开始时标记「无需推理即已就绪」的时间区间：纯伴奏段 / 无歌词的休止与空白。
 * 这些区域不会出现在推理层的已推理区间里，不标记就会在细线上一直显示为黄色。
 */
function _applySettledPreviewRanges(fragments, bpm) {
  const safeBpm = normalizeBpm(bpm);
  const secPerBeat = 60 / safeBpm;
  const noteRanges = [];
  let vocalEndSec = 0;
  for (const fragment of fragments) {
    const fragEndSec = (fragment.startTime + fragment.duration) * secPerBeat;
    if (fragEndSec > vocalEndSec) vocalEndSec = fragEndSec;
    for (const note of computeActiveClippedNotes(fragment, fragment.notes)) {
      const startSec = (fragment.startTime + note.start) * secPerBeat;
      const endSec = (fragment.startTime + note.start + note.duration) * secPerBeat;
      if (endSec > startSec) noteRanges.push({ startSec, endSec });
    }
  }
  const accEndSec = getAccompanimentMaxEndSample(safeBpm, { includeInaudible: true }) / SAMPLE_RATE;
  setPreviewSettledRanges(computeSilentRanges(Math.max(vocalEndSec, accEndSec), noteRanges));
}

// visibilitychange handler: pause rAF-driven UI updates when tab hidden
// (audio playback continues via WebAudio/WASAPI in background).
// Registered once per module; update fns stored for resume.
let _visibilityHandlerRegistered = false;
let _exclusiveUpdateFn = null;
let _sharedUpdateFn = null;

/**
 * 播放头循环「活性探针」—— 窗口最小化再恢复后进度条/时间码卡住（声音照常在放）
 * 的根因就在这里。
 *
 * `state.exclusivePlaybackRaf` / `state.playheadRaf` 里存着一个 rAF id **不代表
 * 循环还活着**：窗口最小化时 Chromium 会挂起已排队的回调，恢复后并不保证重新
 * 派发（frame sink / GPU 进程重建、节能降频、以及 minimize 未派发
 * visibilitychange 的组合都会把它彻底丢掉）。而 id 仍是非空 → 恢复逻辑
 * 用「id 为空才重启」判断就会跳过重启。
 *
 * 此时声音还在响：独占走主进程 decibri 子进程，共享走 WebAudio 音频线程，
 * 两者都不依赖渲染层的 rAF；只有播放头和时间码依赖它 —— 表现就是
 * 「有声、进度条与时间指示永久冻结」。
 *
 * 唯一可靠的判据是「最后一次真正执行的 tick 时刻」，id 一律不当证据。
 */
const LOOP_STALL_MS = 700;
const LOOP_WATCHDOG_INTERVAL_MS = 400;
let _lastExclusiveTickAt = 0;
let _lastSharedTickAt = 0;
let _loopWatchdogTimer = null;

// 独占模式 onAudioEnded 退订函数的模块级持有。旧实现只在 rAF 闭包内拿到它，
// stop/pause/seek 会先 cancel rAF，导致退订永不执行——每次播放泄漏一个
// IPC 监听器。所有拆除路径都经过 stopExclusivePlayback()，在那里统一退订。
let _exclusiveRemoveEndedListener = null;

/**
 * 独占播放的 UI 会话号（单调递增）。
 *
 * 每一次独占 start 取一个新号；任何拆除动作（停止/暂停/跳转）也会把号推进。
 * start 是 async 的（audioPlay 要跨进程、等设备打开、等 worker 回执），期间
 * 用户完全可能已经停止或又点了播放。回执回来时若号已过期：
 *   · 不能改 state / 传输条 —— 那会让"已经停止"的界面自己跳回播放态；
 *   · 不能回退到共享播放 —— 那正是"按了停止，声音自己又响一遍"的成因；
 *   · 若它其实已经在出声，按**本次**号补一条停止（更新的会话会让它被丢弃）。
 *
 * 主进程侧用同一个号做裁决（见 main/audioIpc.js 的 _acceptUiSession），
 * 所以"排队中的旧 play 在 stop 之后才执行"也会被直接丢弃。
 */
let _exclusiveSessionToken = 0;

function _invalidateExclusiveSession() {
  _exclusiveSessionToken += 1;
  return _exclusiveSessionToken;
}

function _isStaleExclusiveSession(token) {
  return token !== _exclusiveSessionToken;
}

function _sendExclusiveStop(token) {
  const stopPromise = window.electronAPI?.audioStop?.(token);
  if (stopPromise && typeof stopPromise.catch === 'function') {
    stopPromise.catch(err => {
      console.warn('[Audio] Failed to stop exclusive playback:', err);
    });
  }
}

function _detachExclusiveEndedListener() {
  if (_exclusiveRemoveEndedListener) {
    safeCleanup('audioPlayback.detachExclusiveEndedListener', _exclusiveRemoveEndedListener);
    _exclusiveRemoveEndedListener = null;
  }
}

function _cancelExclusiveRaf() {
  if (state.exclusivePlaybackRaf) {
    cancelAnimationFrame(state.exclusivePlaybackRaf);
    state.exclusivePlaybackRaf = null;
  }
  // 取消 = 心跳归零：留着旧时间戳会让「id 空但心跳新鲜」的瞬间被误判成
  // 循环还活着，从而跳过重启。
  _lastExclusiveTickAt = 0;
}

function _exclusiveLoopAlive(now) {
  return _lastExclusiveTickAt > 0 && (now - _lastExclusiveTickAt) < LOOP_STALL_MS;
}

function _sharedLoopAlive(now) {
  return _lastSharedTickAt > 0 && (now - _lastSharedTickAt) < LOOP_STALL_MS;
}

/**
 * 独占循环停摆时重启。返回是否真的重启了。
 * 隐藏状态下不重启：那时 rAF 本来就该停（省电），恢复时再由
 * visibilitychange / focus / 看门狗接管。
 */
function _resumeExclusiveLoopIfStalled() {
  if (document.hidden) return false;
  if (!state.isPlaying || !state.useExclusiveMode || !_exclusiveUpdateFn) return false;
  // 活着 = 有 id **且** 最近真的跑过。只满足前半是"死 id"（最小化挂起后
  // 恢复、GPU 重建都会留下这种），只满足后半是"id 被主动取消但仍在播"
  // （短时间最小化时 hidden 分支取消后立刻恢复）。两种都必须重启。
  if (state.exclusivePlaybackRaf && _exclusiveLoopAlive(Date.now())) return false;
  // 先取消那个「可能永远不会执行」的旧 id，否则重启会叠出第二条循环，
  // 而 stop 只能取消其中一个。
  _cancelExclusiveRaf();
  // 乐观心跳：新帧最早也要下一帧才执行，不先占位的话，同一毫秒内到达的
  // visibility/focus 与看门狗会各重启一次（互相 cancel，白扔一帧）。
  _lastExclusiveTickAt = Date.now();
  state.exclusivePlaybackRaf = requestAnimationFrame(_exclusiveUpdateFn);
  return true;
}

/** 共享模式（WebAudio）的同类自愈。 */
function _resumeSharedLoopIfStalled() {
  if (document.hidden) return false;
  if (!state.isPlaying || state.useExclusiveMode || !_sharedUpdateFn) return false;
  if (state.playheadRaf && _sharedLoopAlive(Date.now())) return false;
  // 等待推理（underrun 冻结）时 playheadRaf 是**故意**取消的，不能复活：
  // 其 getAudioContext() 会在挂起的 context 上触发 resume，伴奏抢跑。
  if (_scheduler && _scheduler.isWaiting) return false;
  if (state.playheadRaf) {
    cancelAnimationFrame(state.playheadRaf);
    state.playheadRaf = null;
  }
  _lastSharedTickAt = Date.now(); // 乐观心跳，避免同毫秒多路同时重启
  state.playheadRaf = requestAnimationFrame(_sharedUpdateFn);
  return true;
}

/**
 * 看门狗：rAF 之外唯一的心跳。隐藏时会被节流（且我们主动跳过），一旦窗口
 * 恢复可见，它最迟一个周期就能发现停摆并接管 —— 不依赖 visibilitychange
 * 一定送达（实测 minimize 存在只发 blur、不发 visibilitychange 的路径）。
 */
function _ensureLoopWatchdog() {
  if (_loopWatchdogTimer) return;
  _loopWatchdogTimer = setInterval(() => {
    if (!state.isPlaying || document.hidden) return;
    if (state.useExclusiveMode) _resumeExclusiveLoopIfStalled();
    else _resumeSharedLoopIfStalled();
  }, LOOP_WATCHDOG_INTERVAL_MS);
  // Node/jsdom（含测试环境）下把定时器 unref：它不该阻止进程退出。
  // 浏览器里 setInterval 返回数字，无 unref，跳过。
  if (typeof _loopWatchdogTimer?.unref === 'function') _loopWatchdogTimer.unref();
}

function _teardownLoopWatchdog() {
  if (_loopWatchdogTimer) {
    clearInterval(_loopWatchdogTimer);
    _loopWatchdogTimer = null;
  }
}

function _resumeLoopsIfNeeded() {
  if (document.hidden) return;
  if (state.useExclusiveMode) _resumeExclusiveLoopIfStalled();
  else _resumeSharedLoopIfStalled();
}

function _onVisibilityChange() {
  if (document.hidden) {
    // 主动取消比让 Chromium 挂起更可靠：挂起的 id 在恢复后不一定会被重新
    // 派发，而留下一个非空 id 会误导"循环还活着"的判断。
    _cancelExclusiveRaf();
    if (state.playheadRaf) {
      cancelAnimationFrame(state.playheadRaf);
      state.playheadRaf = null;
    }
    return;
  }
  _resumeLoopsIfNeeded();
}

function _onBeforeUnloadForVisibility() {
  if (_visibilityHandlerRegistered) {
    document.removeEventListener('visibilitychange', _onVisibilityChange);
    window.removeEventListener('focus', _resumeLoopsIfNeeded);
    window.removeEventListener('pageshow', _resumeLoopsIfNeeded);
    _visibilityHandlerRegistered = false;
  }
  _teardownLoopWatchdog();
}

// Streaming playback state (main page Play All with diffStepChunk).
// Shared infrastructure (AudioContext suspend/resume, watchdog, underrun detection,
// source counting) is handled by StreamingScheduler (src/shared/streamingScheduler.js).
// Renderer-specific state:
let _streamingActive = false;
let _streamingFirstChunkOffsetSec = 0;  // First chunk's global position (for coordinate conversion)
let _streamingVocalEndSec = 0;          // Furthest vocal fragment end in playhead seconds
let _streamingAccEndSec = 0;            // Furthest accompaniment end in playhead seconds

// 播放会话代数：取消后用户可能立刻再点播放，新会话会把 state.synthesisCancelled
// 重置为 false。只靠那个布尔量，旧会话的检查点会误判成"没被取消"而继续跑。
// 每次 playAll 自增，旧会话发现自己不是最新一代就直接退出。
let _playGeneration = 0;
let _pendingPreviewSignature = null;

// 「重新合成」（AI Retake）的一次性 nonce。非 0 时注入推理选项，
// 使主进程 mel 缓存键与渲染层播放签名同时失效；保持不变则连续 Play 不重推。
let _retakeNonce = 0;

// ==================== 伴奏实时控制 ====================
// 伴奏此前被 _buildPlaybackChannels() 预混进人声缓冲，音量在混音那一刻就固化了，
// 于是拖动音量滑块必须重新合成/重新播放才听得到变化（DAW 里这是即时生效的）。
//
// 现在播放路径不再预混伴奏，而是给每轨建独立的 BufferSource → GainNode，
// 并在这里保留 GainNode 引用：滑块 input 时直接 setTargetAtTime 改增益，
// 无需重启播放。导出路径仍然预混（离线渲染没有实时性要求）。
const _accSources = new Set(); // 播放期伴奏 source，停止时统一清理

function _clearAccompanimentNodes() {
  for (const src of _accSources) {
    safeCleanup('audioPlayback.accSrc.stop', () => { src.onended = null; src.stop(); });
  }
  _accSources.clear();
  // 注意：这里**不能**清 trackGainMixer 的增益表。共享播放的顺序是
  //   注册人声 gain → _scheduleAccompaniment() → applyAudibility()，
  // 若在此清表会把刚注册的人声 gain 一并抹掉，播放中点 M/S 就再也改不到人声。
  // 增益表的清理统一放在 stopAudioSource()（真正停止/重新起播的入口）。
}

// ==================== 播放用 AudioBuffer 缓存 ====================
//
// createBuffer + 逐声道 getChannelData().set() 是纯主线程的同步拷贝（4 分钟
// 立体声 ≈ 84 MB）。它对**每一轮起播**都发生一次：暂停后恢复、拖播放头、
// 停止后再按 Play 都会重建同一份 PCM，而这段时间里源数据一个字节都没变 ——
// 变的只是"谁在用它"。拷贝期间主线程被占，正是起播时首音起振被裁、界面卡
// 一下的直接成本。
//
// 失效键 = 源对象引用 + 每个声道数组引用 + 声道数 + 帧数 + 采样率 + AudioContext。
// 为什么可以按引用：这些数组全部由合成/解码路径**整块新建**后整体替换
// （state.trackSegments、state.currentAudioChannels、singer.audioChannels /
// audioBuffer 都是新数组赋值），没有哪条路径原地改写已有数组的元素 ——
// 引用换了就是内容换了。AudioBuffer 又绑死在创建它的 AudioContext 上
// （设备切换/context 关闭重建后不能再挂到新 context 的 source），所以
// context 必须是键的一部分，否则会拿到一份"不可用"的 buffer。
const _bufferCache = new Map(); // 源对象 → { context, sampleRate, length, arrays, buffer, bytes }
const BUFFER_CACHE_MAX_ENTRIES = 32;
// 上限按"一首 4 分钟立体声（≈84 MB）的整段混音 + 伴奏 + 分轨"估：
// 超过就退回逐次新建（和改动前一样），绝不为了缓存把内存顶上去。
// 注意记账口径是 buffer + 源 PCM（见 _playbackBuffer 里的 bytes），所以这里的
// 96MB 对应"实际驻留 ≤96MB"，而不是只算 AudioBuffer 的 96MB。
const BUFFER_CACHE_MAX_BYTES = 96 * 1024 * 1024;
let _bufferCacheBytes = 0;

function _dropBufferCacheEntry(key) {
  const entry = _bufferCache.get(key);
  if (!entry) return;
  _bufferCache.delete(key);
  _bufferCacheBytes -= entry.bytes;
}

/** 丢弃全部播放 buffer 缓存（换工程时尽早释放内存；不涉及任何正在播的 source）。 */
function _clearPlaybackBufferCache() {
  _bufferCache.clear();
  _bufferCacheBytes = 0;
}

/**
 * 取（或建）一份播放用 AudioBuffer。
 *
 * @param {AudioContext} ctx 当前输出 context（进键：重建后旧 buffer 不可用）
 * @param {object} sourceKey 源数据的稳定标识（整块数组 / 声道数组 / 单条 PCM）
 * @param {Float32Array[]} arrays 逐声道源数据（引用进键，逐个比对）
 * @param {number} sampleRate 源采样率
 * @returns {AudioBuffer}
 */
function _playbackBuffer(ctx, sourceKey, arrays, sampleRate) {
  const length = arrays[0] ? arrays[0].length : 0;
  const prev = _bufferCache.get(sourceKey);
  if (prev && prev.context === ctx
    && prev.sampleRate === sampleRate
    && prev.length === length
    && prev.arrays.length === arrays.length
    && prev.arrays.every((a, i) => a === arrays[i])) {
    // LRU：命中即刷新次序，一整首里最热的条目不该被后来的条目挤掉
    _bufferCache.delete(sourceKey);
    _bufferCache.set(sourceKey, prev);
    return prev.buffer;
  }
  if (prev) _dropBufferCacheEntry(sourceKey);

  const buffer = ctx.createBuffer(arrays.length, length, sampleRate);
  for (let ch = 0; ch < arrays.length; ch++) {
    buffer.getChannelData(ch).set(arrays[ch]);
  }

  // 记账口径 = AudioBuffer 自身字节 + **源 PCM 字节**：条目里的 `arrays.slice()`
  // 只复制引用，源数组被这份缓存强引用着、不会因为播放结束被回收。只记 buffer
  // 字节会把真实占用少算一半（上限 192MB 时最坏 ≈ 192MB buffer + ≤192MB 滞留源
  // 数组）。上限相应收到 96MB —— 仍是项目自身基准（4 分钟立体声 ≈ 84MB）的同一
  // 量级，够同时放整首伴奏 + 一条分轨。
  const bytes = length * arrays.length * 4 * 2;
  if (length > 0 && bytes <= BUFFER_CACHE_MAX_BYTES) {
    while (_bufferCache.size > 0
      && (_bufferCache.size >= BUFFER_CACHE_MAX_ENTRIES
        || _bufferCacheBytes + bytes > BUFFER_CACHE_MAX_BYTES)) {
      _dropBufferCacheEntry(_bufferCache.keys().next().value);
    }
    _bufferCache.set(sourceKey, {
      context: ctx,
      sampleRate,
      length,
      arrays: arrays.slice(),
      buffer,
      bytes,
    });
    _bufferCacheBytes += bytes;
  }
  return buffer;
}

/**
 * 播放期调度所有伴奏轨（独立 source，便于实时调音量）。
 *
 * @param {AudioContext} ctx
 * @param {AudioNode} destination 通常是 state.gainNode
 * @param {number} baseCtxTime "offsetSec 那一刻"对应的 ctx.currentTime
 * @param {number} offsetSec 从时间轴的哪一秒开始播放
 * @param {number|null} [maxDurationSec] 可选的播放时长上限；null/非有限值时不截断，播完整条伴奏
 */
function _scheduleAccompaniment(ctx, destination, baseCtxTime, offsetSec, maxDurationSec, tracker) {
  _clearAccompanimentNodes();
  const bpm = normalizeBpm(state.project?.bpm);
  // 调度所有有音频的伴奏轨（含不可听的），不可听轨由 applyAudibility 把增益设为 0。
  // 这样播放中按 Solo/Mute 时伴奏能即时跟着变，而不用重新调度 source。
  for (const track of getAccompanimentTracks({ includeInaudible: true })) {
    const chans = track.audioChannels?.length ? track.audioChannels : (track.audioBuffer ? [track.audioBuffer] : []);
    if (!chans.length || !chans[0]?.length) continue;

    // 源标识用 audioChannels 本身（没有多声道数据时退到 audioBuffer）：
    // 上面这句在单声道兜底时会临时造一个 [audioBuffer]，拿它当键会每次都不命中。
    const buf = _playbackBuffer(
      ctx,
      track.audioChannels?.length ? track.audioChannels : track.audioBuffer,
      chans,
      track.audioSampleRate || SAMPLE_RATE,
    );

    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.value = Number.isFinite(track.accompanimentVolume) ? track.accompanimentVolume : 1;
    src.connect(gain).connect(destination);

    const accStartSec = (track.accompanimentStartTime || 0) / bpm * 60;

    // 时间轴 → ctx 时间的映射：时间轴 T 对应 baseCtxTime + (T - offsetSec)。
    // 于是伴奏内容位置 0（时间轴 accStartSec）应对应的 ctx 时刻是：
    const contentZeroAt = baseCtxTime + (accStartSec - offsetSec);

    // 若该时刻已过（暂停后从中间恢复、或拖拽播放头到伴奏已开始之后），
    // 应从伴奏内容的"已经过去多久"处开始播。
    //
    // 注意：这里**只能有一个来源**。此前写成
    //   bufOffset = max(0, offsetSec - accStartSec); bufOffset += safeNow - when;
    // 而 safeNow - when ≈ offsetSec - accStartSec，等于把同一段延迟算了两遍，
    // 表现为"暂停一次后伴奏跳过与已播时长等长的一段，并永久领先播放头"。
    const safeNow = ctx.currentTime + 0.005;
    const startAt = contentZeroAt > safeNow ? contentZeroAt : safeNow;
    const bufOffset = Math.max(0, startAt - contentZeroAt);
    if (bufOffset >= buf.duration) continue;

    // 剩余可播时长：maxDurationSec 是"从 offsetSec 起还能播多久"，
    // 晚启动了 (startAt - baseCtxTime) 秒，就要从这份预算里扣掉。
    let playDur = buf.duration - bufOffset;
    if (Number.isFinite(maxDurationSec) && maxDurationSec > 0) {
      const remaining = maxDurationSec - Math.max(0, startAt - baseCtxTime);
      if (remaining <= 0) continue;
      playDur = Math.min(playDur, remaining);
    }
    if (playDur <= 0) continue;

    src.start(startAt, bufOffset, playDur);

    // 伴奏轨用自媒体音量作 base，可听性由 applyAudibility 统一决定。
    registerTrackGain(track.id, gain, Number.isFinite(track.accompanimentVolume) ? track.accompanimentVolume : 1);
    _accSources.add(src);
    src.onended = () => { _accSources.delete(src); };
    // P1-3: 伴奏 source 纳入自然结束计数；它比人声长时不提前收尾。
    if (tracker) tracker.watch(src);
  }
}
// Per-stream delivered end (streamKey -> {end, done}). Multi-stream playback
// (interleaved fragments / long-rest-split regions) paces the playhead by the
// MINIMUM delivered end across active streams: the clock must never run past
// a stream's undelivered range, or that stream's chunks arrive "late" and
// force shifted playback (overlap/drift) or head-trimming (content loss).
let _streamingStreamEnds = new Map();

let _scheduler = null;

function _createScheduler() {
  _scheduler = new StreamingScheduler({
    getCtx: () => state.audioContext,
    getElapsed: () => {
      const ctx = state.audioContext;
      return ctx ? ctx.currentTime - state.playbackStartTime : 0;
    },
    // 统一的等待进入钩子（rAF / watchdog / chunk 迟到竞态三条路径共用）。
    // watchdog 路径原本没有 onEnterWait，进入等待时 rAF 循环不会被取消，
    // 恢复时 startPlayheadAnimation 会叠加启动第二个循环（重复绘制 +
    // stopPlayheadAnimation 只能取消其中一个的泄漏）。
    onWaitStateChange: (waiting) => {
      if (!waiting) return;
      if (state.playheadRaf) {
        cancelAnimationFrame(state.playheadRaf);
        state.playheadRaf = null;
      }
      setTimeDisplay(t('main.waitingForInference'));
      setTransportProgress(t('main.waitingForInference'), null);
      // watchdog 带 0.3s 提前量时冻结点在 buffer 前沿之前，
      // 播放头画在当前（即将冻结的）位置而非前沿，避免恢复后回跳。
      const waitCtx = state.audioContext;
      const waitElapsed = waitCtx
        ? Math.max(0, getAudibleContextTime(waitCtx) - state.playbackStartTime)
        : 0;
      drawPlayheadLine(waitElapsed);
    },
    // watchdog 兜底检测带 0.3s 提前量（>= 250ms tick 周期 + suspend 延迟），
    // 使冻结发生在 buffer 前沿之前：恢复时晚到 chunk 的原始调度时间仍在
    // 未来，按原位置无缝衔接，不产生错位/重叠（chunk 到达时若仍过冲，
    // 由调度处的 lateSec 裁头逻辑兜底）。
    watchdogMarginSec: 0.3,
    // 多流 pacing：前沿取各活跃流已交付末端的最小值（见 _streamingStreamEnds）。
    getPacingFrontier: () => {
      let minEnd = Infinity;
      for (const s of _streamingStreamEnds.values()) {
        if (!s.done && s.end < minEnd) minEnd = s.end;
      }
      return minEnd;
    },
    onFinish: _finishStreamingPlayback,
  });
}

/**
 * 检测流式播放 buffer underrun：当 playhead 到达已收到音频的最远位置
 * （buffer 前沿）且推理尚未完成时，进入"等待推理"状态。
 * 冻结共享 AudioContext（暂停所有 source 与伴奏，避免伴奏跑过人声缺口），
 * 取消 playhead rAF（后续由下一 chunk 回调或 watchdog 恢复）。
 * 返回 true 表示已进入等待状态，调用方需在本次循环中返回停止。
 */
function _enterStreamingWaitIfUnderrun(ctx, elapsed) {
  if (!_streamingActive || !_scheduler) return false;
  return _scheduler.checkUnderrun(elapsed, () => {
    if (state.playheadRaf) {
      cancelAnimationFrame(state.playheadRaf);
      state.playheadRaf = null;
    }
    setTimeDisplay(t('main.waitingForInference'));
    drawPlayheadLine(_scheduler.bufferEndSec);
    setTransportProgress(t('main.waitingForInference'), null);
  });
}

/**
 * 自然播完的统一收尾（4.12）：播放头停在内容末尾、**不回 0**，画暂停态并回 IDLE，
 * resetFollowAnchor() 以当前视口/播放头位置重建跟随锚点并进入短暂抑制窗口（不强制
 * 把末尾滚进视口），保证下一次起播不会立即跳页。
 *
 * 与 Stop 的区别：Stop 是用户主动"回到开头"（回 0），这里是"播到头了"（停末尾）。
 * 两者都不清播放头，只是位置不同。
 *
 * @param {number} endSeconds 内容末尾（currentAudioData 时长或流式前沿）
 */
function _finishNaturally(endSeconds) {
  const end = Math.max(0, Number.isFinite(endSeconds) ? endSeconds : 0);
  // P1-3: 自然结束必须停掉所有仍在响的 source —— 尤其伴奏是独立 source，
  // 当 outro 比最后一个人声分片长时，若不主动停会"transport 已 IDLE 但伴奏继续响"，
  // 此后拖音量滑块还会作用到这条已停但仍在响的 source。stopAudioSource 幂等。
  stopAudioSource();
  state.isPlaying = false;
  state.playbackPauseOffset = end;
  // settle 在途分页动画，但**不清**播放头（stopPlayheadAnimation 会 clear，故不用它）。
  if (state.playheadRaf) {
    cancelAnimationFrame(state.playheadRaf);
    state.playheadRaf = null;
  }
  if (state.exclusivePlaybackRaf) {
    cancelAnimationFrame(state.exclusivePlaybackRaf);
    state.exclusivePlaybackRaf = null;
  }
  settlePlayheadFollow();
  setTimeDisplay(formatTime(end));
  drawPausedPlayheadAt(end);
  // 以当前视口/播放头位置重建锚点并抑制一小段时间；不强制 reveal（播放头已停）。
  resetFollowAnchor();
  setTransport(TRANSPORT.IDLE);
}

// 流式播放自然完成：所有已调度 source（人声 chunk + 伴奏）均已结束。
// 提取为独立函数供人声 chunk 与伴奏 source 的 onended 共用，避免重复逻辑。
function _finishStreamingPlayback() {
  console.log(`[MainPlay] PLAYBACK FINISHED | t=${Date.now()}`);
  state.streamingFinished = true;
  // 流式前沿 = max(人声已交付/分片/混音末端, 伴奏末端)，作为播放头停留的统一末尾位置。
  const frontier = Math.max(
    getPlaybackContentEndSeconds(),
    _scheduler ? _scheduler.bufferEndSec : 0,
    _streamingVocalEndSec,
    _streamingAccEndSec,
  );
  // 流式路径不经过 stopAudioSource，需在这里清掉伴奏增益表，
  // 否则暂停/播完后 _gains 里仍是已停止的节点（滑块拖了"有值但无声"）。
  clearTrackGains();
  state.streamingSources = [];
  _streamingActive = false;
  _streamingVocalEndSec = 0;
  _streamingAccEndSec = 0;
  if (_scheduler) _scheduler.deactivate();
  _finishNaturally(frontier);
}

function _ensureVisibilityHandler() {
  if (_visibilityHandlerRegistered) return;
  _visibilityHandlerRegistered = true;
  document.addEventListener('visibilitychange', _onVisibilityChange);
  // 窗口从最小化恢复时 focus 比 visibilitychange 更可靠（有些最小化路径只发
  // blur/focus，不发 visibilitychange），pageshow 覆盖从休眠/挂起恢复。
  window.addEventListener('focus', _resumeLoopsIfNeeded);
  window.addEventListener('pageshow', _resumeLoopsIfNeeded);
  window.addEventListener('beforeunload', _onBeforeUnloadForVisibility, { once: true });
}

export async function ensurePipelineInitialized() {
  if (state.pipelineInitialized) return;
  if (state.pipelineInitPromise) return state.pipelineInitPromise;

  // Preview and export can share the load, but only the preview owns its UI.
  state.pipelineInitPromise = window.electronAPI.initSVSPipeline({ needsBuiltin: true }).then(result => {
    if (result?.success === false || result?.error) throw new Error(result.error || t('fragment.loadFailed'));
    state.pipelineInitialized = true;
  });
  try {
    await state.pipelineInitPromise;
  } finally {
    state.pipelineInitPromise = null;
  }
}

/**
 * 放弃当前这一轮合成会话，为"从新位置重来"让路。
 *
 * 与 stopPlayback() 的三点区别（都是必须的）：
 *   1. **不动 playbackPauseOffset** —— 用户刚拖到/暂停的位置就是新一轮的起点，
 *      stopPlayback 会把它清成 0，于是"按 Play 从头重播"（seek 位置被吞）；
 *   2. 不打回 IDLE —— 调用方（playAll）紧接着就会接上新一轮合成；
 *   3. 清空 currentAudioData/Channels/Buffer —— 旧音频与新一轮的输入不一致，
 *      留着会被 btnPlay 的"有缓存就续播"分支当成可播音频。
 *
 * 必须真的去取消主进程的推理：不取消的话，新请求排在 _withSynthMutex 的队列
 * 后面，要等旧任务自己跑完（长工程可能几十秒），用户看到的仍然是"按了没反应"。
 * 取消是协作式的（安全点退出，worker 保持存活），见 svsWorkerClient。
 */
function _abandonActiveSession() {
  // LOADING（模型加载）阶段不能发 cancel：主进程侧会落到"无活跃任务 →
  // resetSvsPipeline()"的分支，把正在初始化的 lazy 实例作废，下次播放要重头加载。
  if (state.pipelineInitialized && window.electronAPI?.cancelSVSSynthesis) {
    window.electronAPI.cancelSVSSynthesis().catch(() => {});
  }
  state.synthesisCancelled = true;
  state.isSynthesizing = false;
  _playGeneration++;
  _pendingPreviewSignature = null;
  setPreviewStatus('idle');
  state.streamingFinished = true;
  _streamingActive = false;
  _streamingVocalEndSec = 0;
  _streamingAccEndSec = 0;
  for (const src of state.streamingSources) {
    if (!src) continue;
    safeCleanup('audioPlayback.src.stop', () => { src.onended = null; src.stop(); });
  }
  state.streamingSources = [];
  if (_scheduler) _scheduler.deactivate();
  // stopAudioSource 一并停掉伴奏 source 与播放头 rAF
  stopAudioSource();
  state.isPlaying = false;
  state.currentAudioData = null;
  state.currentAudioSignature = null;
  state.currentAudioChannels = null;
  state.currentAudioBuffer = null;
  state.trackSegments = [];
  state.trackSegmentsReady = false;
}

/**
 * 流式播放的起播余量（秒）。
 *
 * 首块到达时要把 playhead rAF、transport 状态、伴奏 source 全部挂好再 start()，
 * 这些同步工作必须在余量内完成，否则 source.start(when) 会被钳到"现在"、
 * 首音起振被裁。0.05 在低端机上不够（实测出现首音卡顿），提到 0.12。
 */
export const STREAM_START_LEAD_SEC = 0.12;

function checkPreviewAudio(audio) {
  if (!ArrayBuffer.isView(audio) || !audio.length) {
    throw new Error(audio?.message || audio?.error || t('preview.noAudio'));
  }
}

export async function playAll() {
  // 已有一轮推理在跑时，用户按 Play 的语义是"现在就从当前起点播"，不是"忽略我"。
  // 旧实现直接 `if (state.isSynthesizing) return;` —— 而流式播放中被拖拽暂停后
  // 传输条已经是 PAUSED（Play 可点、文案是"播放"），点下去却什么都不发生，
  // 用户只能拿 Stop/取消推理把它杀掉重来（而那条路会把起点清成 0）。
  if (state.isSynthesizing) {
    // 模型加载中（LOADING）不能中断：取消会让主进程作废正在初始化的实例。
    if (getTransportState() === TRANSPORT.LOADING) return;
    _abandonActiveSession();
  }
  // 空工程直接提示，不进入「合成中」。
  // 必须放在 setTransport(SYNTHESIZING) 与 loadAudioSettings() 之前：否则没有
  // 可播放内容时，界面会先切到「合成中 0%」，再卡在设置读取那一步，用户既看不到
  // 提示也退不出来。Play 按钮有前置检查挡着，Retake 没有，会一路走到这里。
  // 这里只做"完全没内容"的粗筛（静音/独奏的精确判定在后面，需要 trackAudibility）。
  {
    const quickList = trackManager.getFragments();
    const hasNotes = quickList.some((f) => f && f.notes && f.notes.length > 0);
    const hasAcc = trackManager.getSingers().some((s) => s && s.type === 'accompaniment');
    if (!hasNotes && !hasAcc) {
      setPreviewStatus('idle');
      setTransport(TRANSPORT.IDLE);
      showAlertDialog(t('main.noFragmentsToPlay'));
      return;
    }
  }
  // 重入保护：防止连续调用导致前一次 finally 提前把 isSynthesizing 置 false，
  // 使后续进度回调失效（进度百分比偶发不显示的根因之一）。
  state.isSynthesizing = true;
  state.synthesisCancelled = false;
  const myGeneration = ++_playGeneration;
  const synthesisId = `preview:${myGeneration}`;
  setPreviewStatus('idle');
  clearTransportStatus();
  setTransport(TRANSPORT.SYNTHESIZING);

  // 取消检查点：state.synthesisCancelled 此前只被写、从不被读，导致点了取消
  // 之后推理继续跑、最后照样开始播放（声音自己响起来）。下面在每段长 await
  // 之后检查一次，保证取消能在若干个 yield 点内生效。
  const throwIfCancelled = (expectedSignature) => {
    if (!state.synthesisCancelled && myGeneration === _playGeneration
        && (!expectedSignature || signatureIsCurrent(expectedSignature))) return;
    const err = new Error('Synthesis cancelled');
    err.code = 'CANCELLED';
    throw err;
  };

  let playProgressCleanup = null;
  try {
    await loadAudioSettings();
    throwIfCancelled();

    const fragments = trackManager.getFragments();
    const singers = trackManager.getSingers();
    const singerMap = new Map();
    singers.forEach(s => singerMap.set(s.id, s));
    // M/S 是播放期的实时增益（见 trackGainMixer），不是合成输入：
    // 所有有音符的非伴奏分片都参与合成，静音轨也预渲染 —— 这是"按下即生效、
    // 首次取消静音无延迟"的必要代价。computeAudibility 仅在伴奏调度 / 导出 / MIDI 用。
    // 全部静音到空集合时不再弹"没有可播放内容"，正常走静默播放（DAW 行为）。

    // 收集所有有 notes 的 fragments，按 startTime 排序后逐个合成。
    // 只排除伴奏轨道的分片（伴奏轨道不应有分片，防御性过滤）。
    const allFragments = fragments
      .filter(f => f.notes && f.notes.length > 0
        && singerMap.get(f.singerId)?.type !== 'accompaniment')
      .sort((a, b) => a.startTime - b.startTime);

    const accTracks = getAccompanimentTracks();
    // P3: 流式调度要建"所有有音频的伴奏轨"（含当前不可听的），初值 0，
    // 这样播放中取消静音 / 取消 Solo 时 applyAudibility 能把它们实时拉起来。
    // 旧的 accTracks 仍用于"是否有可播内容"判断，语义不变。
    const allAccTracks = getAccompanimentTracks({ includeInaudible: true });
    const streamAccAudibility = computeAudibility(trackManager.getSingers());

    if (allFragments.length === 0 && accTracks.length === 0) {
      showAlertDialog(t('main.noFragmentsToPlay'));
      return;
    }

    // 仅有伴奏轨道无分片音符：直接播放伴奏，跳过推理。
    // 传零"人声"底噪给 _buildPlaybackChannels，由它唯一负责混音
    // （含重采样、声道映射、accompanimentVolume）。旧实现先用
    // mixAccompanimentIntoArray 混一次（无重采样/无增益），随后
    // _buildPlaybackChannels 又混一次，导致伴奏 +6dB 发虚。
    if (allFragments.length === 0 && accTracks.length > 0) {
      const accMaxSamples = getAccompanimentMaxEndSample(state.project.bpm, { includeInaudible: true });
      const silentVocal = new Float32Array(accMaxSamples);
      state.currentAudioData = silentVocal;
      // 纯伴奏不入签名：这份 buffer 的时长由伴奏轨道决定，与人声输入无关，
      // 留 null 让下一次 Play 老老实实重走 playAll（没有推理成本）。
      state.currentAudioSignature = null;
      state.currentAudioChannels = _buildPlaybackChannels(silentVocal, state.project.bpm, false);
      state.currentAudioBuffer = null;
      state.trackSegments = [];
      state.trackSegmentsReady = false;
      setTimeDisplay(formatTime(state.playbackPauseOffset));
      if (state.playbackPauseOffset > 0) {
        drawPausedPlayheadAt(state.playbackPauseOffset);
      }
      await startAudioPlayback(state.playbackPauseOffset);
      return;
    }

    // 新一轮推理开始时丢弃旧混音，避免流式结束位置或失败回退沿用上一轮时长。
    state.currentAudioData = null;
    state.currentAudioSignature = null;
    state.currentAudioChannels = null;
    state.currentAudioBuffer = null;
    state.trackSegments = [];
    state.trackSegmentsReady = false;

    let globalLastEnd = 0;
    for (const f of allFragments) {
      const fragEnd = f.startTime + f.duration;
      if (fragEnd > globalLastEnd) globalLastEnd = fragEnd;
    }

    const mySignature = computePlaybackSignature();
    _pendingPreviewSignature = mySignature;
    const publishPreview = (mixedAudio, bpm, returnedSegments) => {
      throwIfCancelled(mySignature);
      const channels = _buildPlaybackChannels(mixedAudio, bpm, false);
      state.currentAudioData = mixedAudio;
      state.currentAudioSignature = mySignature;
      state.currentAudioChannels = channels;
      state.currentAudioBuffer = null;
      state.trackSegments = returnedSegments;
      state.trackSegmentsReady = returnedSegments.length > 0;
      // Audio is reusable even if opening the output device is still pending.
      _pendingPreviewSignature = null;
      state.isSynthesizing = false;
      clearTransportStatus();
      setPreviewStatus('ready');
    };
    // 全插件工程：跳过内置 pipeline 初始化（没下载 SXS 模型也能唱）。
    if (!allFragmentsUsePluginBackend(allFragments, singerMap)) {
      if (!state.pipelineInitialized) {
        setTransport(TRANSPORT.LOADING);
        setPreviewStatus('loading');
      }
      await ensurePipelineInitialized();
    }
    // 模型加载可能耗时数秒。stopPlayback 在这段 await 期间只能改状态/代数，
    // 无法打断这个 async 函数；不在这里检查，加载完成后会直接从挂起点续跑，
    // 继续发起用户已经停止的推理（随后旧 chunk 还会重启播放头与播放）。
    throwIfCancelled();

    setTransport(TRANSPORT.SYNTHESIZING);
    setPreviewStatus('inferring');
    _applySettledPreviewRanges(allFragments, state.project?.bpm);
    const inferenceOpts = getPreviewInferenceOptions();
    const totalRequests = inferenceOpts.diffStepChunk ? 1 : allFragments.length;
    let completedFrags = 0;
    // 顺序路径下 pipeline 上报的区间是相对当前分片起点的秒数，需加上分片起点；
    // 流式路径（synthesizeMultiStreaming）上报的已经是项目时间轴绝对秒数。
    const streamingMode = !!inferenceOpts.diffStepChunk;
    let rangeOffsetSec = 0;
    let sequentialDoneRanges = [];   // 顺序路径：已完成分片的区间（已加偏移）
    let sequentialLiveRanges = [];   // 顺序路径：当前分片最新一次载荷的区间（已加偏移）
    const showProgress = (percent, ranges) => {
      if (myGeneration !== _playGeneration || !state.isSynthesizing || getPreviewStatus() !== 'inferring') return;
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) return;
      if (Array.isArray(ranges)) {
        if (streamingMode) {
          setPreviewRanges(ranges);
        } else {
          sequentialLiveRanges = ranges.map(r => ({
            startSec: r.startSec + rangeOffsetSec,
            endSec: r.endSec + rangeOffsetSec,
          }));
          setPreviewRanges(sequentialDoneRanges.concat(sequentialLiveRanges));
        }
      }
      const overall = (completedFrags * 100 + percent) / totalRequests;
      setPreviewStatus('inferring', overall);
      if (!(_streamingActive && _scheduler?.isWaiting)) setTransportProgress(null, overall);
    };
    playProgressCleanup = window.electronAPI.onSVSProgress?.(showProgress, synthesisId);

    // 新一轮合成前先丢弃上一轮的流式前沿。两条路径都要清：_scheduler 只在
    // _createScheduler() 里被赋值、从不置回 null，而 getPlaybackContentEndSeconds()
    // 只看 _streamingActive 决定是否计入 bufferEndSec / _streaming*EndSec。
    // 顺序合成路径不建 scheduler，若这里不清，上一首流式会话的末端会继续参与
    // 本首的结束判定与 seek 上限。
    _streamingActive = false;
    _streamingVocalEndSec = 0;
    _streamingAccEndSec = 0;

    if (inferenceOpts.diffStepChunk) {
      // === 流式合成路径 ===
      // 启用分块时使用 synthesizeMultiStreaming：按全局时间顺序交错推理各分片的 chunk，
      // 边推理边推送音频，实现多分片时间交错流式播放。
      // 示例：T1chunk1 → T2chunk1 → T1chunk2 → T2chunk2
      const multiFragments = [];
      // 整轮 bpm 是不变量：循环里每个分片都要用它做拍→秒换算，别逐分片归一化。
      const synthBpm = normalizeBpm(state.project?.bpm);
      for (const fragment of allFragments) {
        const singer = singerMap.get(fragment.singerId);
        if (!singer) continue;
        // F2/F3：与分片编辑器 getClippedNotes 完全一致（inactive 过滤 + 排序 + 裁剪）。
        // 与签名共用同一份预处理：上面那次 computePlaybackSignature() 已经把
        // 这批分片的音符集合/F0/后处理算过一遍，这里不再重算（见
        // audioSignature.prepareFragmentForSynthesis 的失效键）。
        const prepared = prepareFragmentForSynthesis(fragment, synthBpm);
        // 旧语义：这两步都不吞异常 —— 曲线/载荷构建失败就走 "Synthesis failed"。
        if (prepared.f0Error) throw prepared.f0Error;
        if (prepared.melError) throw prepared.melError;
        const clippedNotes = prepared.clippedNotes;
        if (clippedNotes.length === 0) continue;
        multiFragments.push({
          notes: clippedNotes,
          startTimeBeat: fragment.startTime,
          durationBeats: fragment.duration,
          volumeEnvelope: normalizeVolumeEnvelope(fragment.envelopes?.volume),
          // 分轨路由（4.4）：chunk 带 trackId 才能实时进对应轨的 GainNode。
          trackId: singer.id,
          // synthesizeMultiStreaming 是**逐分片**路由的（每个分片单独交给插件合成
          // 后按 startTimeBeat 混音），因此必须逐个分片带上自己轨道的 backend，
          // 不能整批沿用第一个分片的。混合多后端会被引擎拒绝，属预期行为。
          options: attachPluginBackend({
            f0Envelope: null,
            pitchCurveF0: prepared.pitchCurveF0,
            pitchControl: prepared.pitchMode,
            refAudioWavBuffer: singer?.wavBuffer || null,
            refMidiNotes: singer?.midiNotes || null,
            refF0Data: singer?.f0Data || null,
            refSingerData: singer?.singerData || null,
            singerId: singer?.id || null,
            autoShift: dom.autoShiftCheck.checked,
            nSteps: inferenceOpts.nSteps,
            cfg: inferenceOpts.cfg,
            cfgRescale: inferenceOpts.cfgRescale,
            diffStepChunk: true,
            diffStepChunkFrames: inferenceOpts.diffStepChunkFrames,
            diffStepOverlapFrames: inferenceOpts.diffStepOverlapFrames,
            diffStepFirstChunkFrames: inferenceOpts.diffStepFirstChunkFrames,
            diffStepContextMaxFrames: inferenceOpts.diffStepContextMaxFrames,
            cfgScheduleMode: inferenceOpts.cfgScheduleMode,
            cfgStrengthStart: inferenceOpts.cfgStrengthStart,
            cfgScheduleKeyframes: inferenceOpts.cfgScheduleKeyframes,
            dynamicThresholdEnabled: inferenceOpts.dynamicThresholdEnabled,
            dynamicThresholdPercentile: inferenceOpts.dynamicThresholdPercentile,
            // 「重新合成」的一次性 nonce 必须透传到每个分片的 options：
            // 主进程的整轮/分块缓存键都基于分片 options 计算，漏传会让 Retake
            // 直接命中旧缓存、返回完全相同的音频（按钮看起来“失效”）。
            ...(inferenceOpts.retakeNonce ? { retakeNonce: inferenceOpts.retakeNonce } : {}),
            // 频谱后处理（音色 → 频谱曲线）：随该 fragment 的 postprocess 下发，
            // 主窗口播放/导出与分片编辑器听感一致（未启用时为 null，零开销）。
            melPostprocess: prepared.melPostprocess,
          }, singer),
        });
      }

      if (multiFragments.length === 0) {
        setPreviewStatus('idle');
        showAlertDialog(t('main.noFragmentsToPlay'));
        return;
      }

      // 流式播放从播放头当前位置起播（不再要求 offset===0）：
      // 用户拖动播放头/暂停续播后仍走流式，不能退化成等整轮推理返回再整段播。
      const canStreamPlayback = true;
      const rawStartOffset = Number(state.playbackPauseOffset);
      const plannedEndSec = (globalLastEnd / synthBpm) * 60;
      const contentEndGuessSec = Math.max(
        plannedEndSec,
        getAccompanimentMaxEndSample(synthBpm, { includeInaudible: true }) / SAMPLE_RATE,
      );
      const normalizeStreamStart = (value) => {
        let start = Number.isFinite(value) && value > 0 ? value : 0;
        // 停在末尾再按播放 = 从头开始（与 startAudioPlayback 的 epoch 语义一致）。
        if (contentEndGuessSec > 0 && start >= contentEndGuessSec - 1e-3) start = 0;
        return start;
      };
      let streamStartSec = normalizeStreamStart(rawStartOffset);
      state.playbackPauseOffset = streamStartSec;
      // 最后一个人声音符的绝对结束位置（秒）：起点在它之后说明只剩伴奏尾奏，
      // 没有人声 chunk 会再覆盖起点，第一块到达时就直接拉起伴奏时间轴。
      let lastVocalEndBeat = 0;
      for (const frag of multiFragments) {
        const fragStartBeat = Number(frag.startTimeBeat) || 0;
        for (const note of (frag.notes || [])) {
          const endBeat = fragStartBeat + (Number(note.start) || 0) + (Number(note.duration) || 0);
          if (endBeat > lastVocalEndBeat) lastVocalEndBeat = endBeat;
        }
      }
      const lastVocalEndSec = (lastVocalEndBeat / synthBpm) * 60;
      let outroOnlyStart = streamStartSec > 0 && streamStartSec >= lastVocalEndSec - 1e-3;

      let streamingChunkCleanup = null;
      let streamingStarted = false;
      // 首块只处理一次：迟到与否都要在这里定下最终时间基准。
      let _firstChunkReceived = false;
      // 伴奏 source 的 start() 被推迟到基准确定之后（见首块分支）。
      let accStartPending = null;
      let accStarted = false;
      state.streamingSources = [];
      state.streamingFinished = false;
      // 新一轮合成：先清空旧分轨数据，避免失败时残留上一轮 segments。
      state.trackSegments = [];
      state.trackSegmentsReady = false;

      // 重置 streaming scheduler 状态
      _streamingActive = false;
      _streamingFirstChunkOffsetSec = 0;
      _streamingVocalEndSec = plannedEndSec;
      _streamingAccEndSec = 0;
      _streamingStreamEnds = new Map();
      _createScheduler();

      if (canStreamPlayback) {
        _streamingActive = true;
        // 启动后台 watchdog：窗口最小化时 rAF 挂起，需用定时器兜底
        // 检测 buffer underrun，保证等待推理在后台同样生效。
        _scheduler.activate();

        /**
         * 建立流式播放的时间轴与伴奏（只做一次）。
         * 时间基准 = ctx.currentTime + 提前量 - streamStartSec，因此
         * elapsed = ctx.currentTime - playbackStartTime 直接就是时间轴秒数，
         * 起点不是 0 时播放头也从 streamStartSec 开始走。
         * anchorChunkStartSec 仅用于日志。
         */
        const beginStreamingPlayback = (ctx, anchorChunkStartSec) => {
          if (streamingStarted) return;
          streamingStarted = true;
          // P2-2: 流式播放走 WebAudio（chunk source 直连每轨 GainNode），
          // 不可能同时是独占 PCM 输出。这里显式清零，避免上一次会话残留的
          // useExclusiveMode=true 让 M/S 变化触发独占重建、与仍在响的流式
          // source 叠加（并混用 ctx 墙钟导致巨大 elapsed）。
          state.useExclusiveMode = false;
          _streamingFirstChunkOffsetSec = anchorChunkStartSec;
          state.playbackPauseOffset = streamStartSec;

          // Schedule accompaniment tracks as independent BufferSources alongside
          // the streaming vocal chunks. They connect to the same gainNode and
          // are cleaned up via state.streamingSources. 伴奏也计入活跃 source
          // 计数与播放前沿：完成判定需等待伴奏结束，避免伴奏长于人声时人声
          // 一结束就提前终止播放并孤立伴奏 source，导致伴奏无法被暂停/停止。
          //
          // 顺序很重要：**先把所有 source 建好并登记，最后再定基准时刻并 start()**。
          // 基准定在准备完成之后，首块才有完整余量；旧实现先定基准（+50ms）
          // 再做这些同步工作，余量被吃光后 source.start(when) 被钳到"现在"，
          // 首音起振被裁 —— 就是"播到第一个 MIDI 音符时卡一下"的直接成因。
          const accPending = [];
          for (const preparedAcc of preparedAccBuffers) {
            const accTrack = preparedAcc.track;
            const accBuffer = preparedAcc.buffer;
            const accSource = ctx.createBufferSource();
            accSource.buffer = accBuffer;
            const accGain = ctx.createGain();
            const accBaseGain = Number.isFinite(accTrack.accompanimentVolume) ? accTrack.accompanimentVolume : 1;
            // P3: 不可听伴奏初值 0，播放中 M/S 恢复时由 applyAudibility 拉起。
            const accAudible = streamAccAudibility.audible(accTrack);
            accGain.gain.value = accAudible ? accBaseGain : 0;
            accSource.connect(accGain).connect(state.gainNode);
            // 登记给音量滑块 / M-S：流式路径同样支持播放中实时生效。
            registerTrackGain(accTrack.id, accGain, accBaseGain, accAudible);
            accPending.push({ track: accTrack, source: accSource, buffer: accBuffer });
          }

          // 时间线 streamStartSec 对应的 ctx 时刻 = 当前 + 提前量；
          // 时间线 T 对应 ctx 时刻 = playbackStartTime + T。
          state.playbackStartTime = ctx.currentTime + STREAM_START_LEAD_SEC - streamStartSec;
          state.isPlaying = true;
          setTransport(TRANSPORT.PLAYING);
          startPlayheadAnimation();
          console.log(`[MainPlay] PLAYBACK START | firstChunkOffsetSec=${anchorChunkStartSec.toFixed(3)} startSec=${streamStartSec.toFixed(3)} accBuffers=${accPending.length} t=${Date.now()}`);

          // 只登记、不 start：首块可能因主线程长任务而晚于计划时刻，
          // 那时整条时间轴要一起顺延（见下方 timeline shift）。伴奏若在这里
          // 就 start()，基准后移后它仍停在旧时刻，人声与伴奏会错开 δ。
          // 因此把 start() 推迟到「首块基准最终确定之后」统一执行。
          for (const pending of accPending) {
            const accSource = pending.source;
            // 必须先登记 onended / 计数，再 start()：极短 buffer 或已过期的
            // when 可能让 source 立刻 ended，先 start 后挂回调会永久漏计数。
            const accSourceIdx = state.streamingSources.length;
            const rec = { registered: true, sourceIdx: accSourceIdx, source: accSource };
            accSource.onended = () => {
              if (myGeneration !== _playGeneration) return;
              if (rec.registered) {
                rec.registered = false;
                _scheduler.sourceEnded();
              }
              if (state.streamingSources[accSourceIdx] === accSource) {
                state.streamingSources[accSourceIdx] = null;
              }
            };
            _scheduler.addSource();
            state.streamingSources.push(accSource);
            pending.rec = rec;
            pending.startSec = (pending.track.accompanimentStartTime || 0) / normalizeBpm(state.project.bpm) * 60;
          }
          accStartPending = () => {
            if (accStarted) return;
            accStarted = true;
            const timelineStartCtx = state.playbackStartTime + streamStartSec;
            const safeNow = ctx.currentTime + 0.01;
            for (const pending of accPending) {
              const accSource = pending.source;
              const accBuffer = pending.buffer;
              const accStartSec = pending.startSec;
              // 从 streamStartSec 起播：伴奏若早于起点开始，则从内容偏移处切入；
              // 若晚于起点开始，则按时间轴位置延后调度。
              const accOffsetSec = Math.max(0, streamStartSec - accStartSec);
              const accScheduleTime = Math.max(state.playbackStartTime + accStartSec, timelineStartCtx);
              try {
                if (accScheduleTime < safeNow) {
                  const lateDelta = safeNow - accScheduleTime;
                  const offset = accOffsetSec + lateDelta;
                  if (offset >= accBuffer.duration) throw new Error('accompaniment fully elapsed');
                  accSource.start(safeNow, offset);
                } else {
                  accSource.start(accScheduleTime, accOffsetSec);
                }
              } catch (err) {
                accSource.onended = null;
                if (pending.rec && pending.rec.registered) {
                  pending.rec.registered = false;
                  _scheduler.sourceEnded();
                }
                if (state.streamingSources[pending.rec.sourceIdx] === accSource) {
                  state.streamingSources[pending.rec.sourceIdx] = null;
                }
                safeCleanup('audioPlayback.accSource.disconnect', () => accSource.disconnect());
                console.warn(`[MainPlay] accompaniment start failed track=${pending.track.id}:`, err.message);
                continue;
              }
              const accEndSec = accStartSec + accBuffer.duration;
              if (accEndSec > _streamingAccEndSec) _streamingAccEndSec = accEndSec;
            }
          };
        };

        streamingChunkCleanup = window.electronAPI.onSVSChunkAudio(async (chunkInfo) => {
          try {
            if (!chunkInfo || !chunkInfo.audio || chunkInfo.audio.length === 0) return;
            // 停止/新一轮播放后，主进程仍可能推来旧会话的 chunk。它们绝不能
            // 走到下面的 first-chunk 分支：那会重设 playbackStartTime、置
            // isPlaying、重启播放头 rAF —— 用户按了停止却自己响起来、播放头
            // 跳回起点并重复播放，正是这条路径造成的。
            if (myGeneration !== _playGeneration || state.synthesisCancelled) return;
            if (state.streamingFinished) return;

            // 起播前用户又拖了播放头（模型加载中 / 首个 chunk 未到）：采用最新位置。
            // beginStreamingPlayback 一旦定下时间基准就不再改，之后由暂停→续播路径接管。
            if (!streamingStarted) {
              const latestStart = normalizeStreamStart(Number(state.playbackPauseOffset));
              if (latestStart !== streamStartSec) {
                streamStartSec = latestStart;
                outroOnlyStart = streamStartSec > 0 && streamStartSec >= lastVocalEndSec - 1e-3;
              }
            }

            const chunkStartSec = chunkInfo.sampleOffset / SAMPLE_RATE;
            const chunkEndSec = chunkInfo.sampleEnd / SAMPLE_RATE;
            const audioDurSec = chunkInfo.audio.length / SAMPLE_RATE;

            // 更新该流的已交付末端（pacing 前沿 = 各活跃流的 min，见 _createScheduler）。
            // streamKey/streamLast/streamManifest 由主进程随 chunk 下发；旧版主进程
            // 无此字段时全部落在 'default' 流上，等价于旧的 max-end 前沿行为。
            if (Array.isArray(chunkInfo.streamManifest)) {
              for (const m of chunkInfo.streamManifest) {
                if (m && m.key != null && !_streamingStreamEnds.has(String(m.key))) {
                  // 未开始交付的流：把 pacing 前沿钉在其首 chunk 起点之前，
                  // 保证它的首 chunk 到达时永远"准时"（不裁头、不移位）。
                  _streamingStreamEnds.set(String(m.key), {
                    end: (m.firstStartSample || 0) / SAMPLE_RATE,
                    done: false,
                  });
                }
              }
            }
            const streamKey = chunkInfo.streamKey != null ? String(chunkInfo.streamKey) : 'default';
            let streamState = _streamingStreamEnds.get(streamKey);
            if (!streamState) {
              streamState = { end: chunkStartSec, done: false };
              _streamingStreamEnds.set(streamKey, streamState);
            }
            if (chunkEndSec > streamState.end) streamState.end = chunkEndSec;
            if (chunkInfo.streamLast) {
              streamState.done = true;
              console.log(`[MainPlay] SEG STREAM DONE | stream=${streamKey} endSec=${chunkEndSec.toFixed(3)} t=${Date.now()}`);
            }

            // 偏移起播裁剪：整块落在起点之前的 chunk 只更新流账本，不建
            // buffer/source（缓存重放时可能有几十块，逐块拷贝是纯主线程浪费）。
            const bufferOffsetSec = Math.max(0, streamStartSec - chunkStartSec);
            const skipBeforeStart = bufferOffsetSec >= audioDurSec - 1e-9;

            // 起点位于最后一个人声之后（纯伴奏尾奏）：没有任何人声 chunk 会
            // 覆盖起点。第一块到达时就把伴奏时间轴拉起来，不能干等整轮推理返回。
            if (!streamingStarted && skipBeforeStart && outroOnlyStart) {
              beginStreamingPlayback(getAudioContext(), chunkStartSec);
              // 没有任何人声 chunk 会触发 accStartPending，这里直接拉起伴奏。
              if (accStartPending) accStartPending();
            }

            if (skipBeforeStart) {
              // 等待中到来的跳过块可能刚把某条流标记 done，改变 pacing 前沿：
              // 仍要走一次恢复流程，不能直接吞掉导致一直冻结。
              if (_scheduler.isWaiting) {
                await _scheduler.resumeFromWait();
                if (myGeneration !== _playGeneration || state.synthesisCancelled || state.streamingFinished) return;
                clearTransportStatus();
                startPlayheadAnimation();
              }
              return;
            }

            const ctx = getAudioContext();
            const audioBuffer = ctx.createBuffer(1, chunkInfo.audio.length, SAMPLE_RATE);
            audioBuffer.getChannelData(0).set(chunkInfo.audio);
            const source = ctx.createBufferSource();
            source.buffer = audioBuffer;
            // 分轨路由（4.4）：chunk 带 trackId 时接到该轨 GainNode，M/S 才能实时生效；
            // 首 chunk 的初始增益按当前可听性设置，静音轨不漏音。无 trackId 时直连 master
            // （兼容旧主进程）。
            let chunkGain = state.gainNode;
            if (chunkInfo.trackId) {
              chunkGain = getOrCreateTrackGain(
                chunkInfo.trackId,
                () => {
                  const g = ctx.createGain();
                  g.connect(state.gainNode);
                  return g;
                },
                1,
                // 惰性求值：只有该轨第一个 chunk 才需要真的建节点，而只有建节点
                // 才需要这个初值。首 chunk 之后每个 chunk 都在这里白算一遍
                // "遍历全轨 + 建 id→轨道 Map"（分块流式下 chunk 数 = 分片数 ×
                // 块数，几十次起）。M/S 仍是播放期实时增益，走 GainNode，不变。
                () => {
                  const currentSingers = trackManager.getSingers();
                  const currentAud = computeAudibility(currentSingers);
                  const currentSingersById = new Map(currentSingers.map(s => [s.id, s]));
                  return _isTrackSegmentAudible(chunkInfo.trackId, currentSingersById, currentAud);
                },
              ) || state.gainNode;
            }
            source.connect(chunkGain);

            // 第一个可用 chunk：初始化时间基准（streamStartSec 非 0 时基准前移，
            // elapsed 直接落在播放头位置）。
            if (!streamingStarted) {
              beginStreamingPlayback(ctx, chunkStartSec);
            }

            // 更新 buffer 前沿（已收到音频的最远全局位置）
            if (chunkEndSec > _scheduler.bufferEndSec) {
              _scheduler.bufferEndSec = chunkEndSec;
            }

            // 检测 chunk 是否到达过晚（调度时间已过去）。
            // 这可能发生在 rAF underrun 检测尚未触发的竞态条件下。
            // 若到达过晚且推理未完成，进入等待状态，由下方恢复逻辑重新调度。
            const contentStartSec = Math.max(chunkStartSec, streamStartSec);
            const prelimScheduleTime = state.playbackStartTime + contentStartSec;
            const minTime = ctx.currentTime + 0.01;
            if (prelimScheduleTime < minTime && !_scheduler.inferenceDone && !_scheduler.isWaiting) {
              // 进入等待状态：scheduler 内部 suspend AudioContext
              _scheduler.checkUnderrun(Infinity, () => {
                if (state.playheadRaf) {
                  cancelAnimationFrame(state.playheadRaf);
                  state.playheadRaf = null;
                }
                setTransportProgress(t('main.waitingForInference'), null);
              });
            }

            // 如果正在等待推理，恢复播放。AudioContext.currentTime 在 suspend
            // 期间与所有 source 一起冻结，因此 playbackStartTime 仍是有效的
            // 共享时钟基准（伴奏、先前 chunk、播放头都按它继续走）。
            if (_scheduler.isWaiting) {
              await _scheduler.resumeFromWait();
              // resumeFromWait 内部有 await，期间用户可能按了停止并开启新会话；
              // 恢复后必须复查代数，否则旧 chunk 会在新会话里排程出声。
              if (myGeneration !== _playGeneration || state.synthesisCancelled || state.streamingFinished) return;
              // 恢复后必须清掉"等待推理…"，否则它会一直挂在右侧直到停止播放
              // （setTransport(PLAYING) 在状态未变化时不会动进度区）。
              clearTransportStatus();
              startPlayheadAnimation();
            }

            // 调度 chunk：在其全局位置发声。
            // scheduleTime = playbackStartTime + chunkStartSec
            // 这样多分片同时段的 chunk 会叠加播放（而非顺序播放）。
            //
            // Underrun 恢复后 chunk 的原始调度时间可能已经过去（冻结点落在
            // buffer 前沿之后）。此时不能只把开播时间钳到"现在"——那会让人声
            // 整体晚于共享时钟 δ 秒，而后续 chunk 仍按原始时间轴位置调度，
            // 与晚到 chunk 的尾部重叠 δ 秒（"等待推理后人声错位+重叠"的根因）。
            // 正确做法：钳到当前时间的同时，按迟到量 δ 裁掉 chunk 头部内容
            // （source.start(when, offset) 的 offset），使内容位置始终等于
            // 共享时钟位置（与伴奏/播放头/先前 chunk 严格对齐），且 chunk
            // 仍在原定结束时刻结束——与后续 chunk 无缝衔接、零重叠。
            let chunkStartCtxTime = state.playbackStartTime + contentStartSec;
            // 首块是"第一个音"本身：它前面没有音频，裁头等于削掉起振。基准时刻
            // 已定在所有同步准备之后，正常情况下不会迟到；若仍迟到（主线程被长
            // 任务/GC 占用），这里**平移共享基准**而不是只把本块 offset 置 0 ——
            // 只置 0 会让本块整体晚 δ，而后续块仍按旧基准调度，两段重叠 δ，
            // `_streamingStreamEnds` 与自然结束判定也会跟着错位。
            if (!_firstChunkReceived) {
              _firstChunkReceived = true;
              const minFirst = ctx.currentTime + 0.01;
              if (chunkStartCtxTime < minFirst) {
                const shift = minFirst - chunkStartCtxTime;
                state.playbackStartTime += shift;
                chunkStartCtxTime += shift;
                console.warn(`[MainPlay] first chunk late by ${(shift * 1000).toFixed(1)}ms — shifting whole timeline (not trimming)`);
              }
            }
            // 伴奏此刻才 start()：它用的是最终基准（含上面的 shift）。
            if (accStartPending) accStartPending();
            const startCtxTime = Math.max(chunkStartCtxTime, ctx.currentTime + 0.01);
            const lateSec = Math.max(0, startCtxTime - chunkStartCtxTime);
            const chunkDurSec = audioBuffer.duration;
            // 起点落在 chunk 内部时先裁掉起点之前的头部；再叠加迟到量。
            const startOffsetSec = bufferOffsetSec + lateSec;
            if (startOffsetSec >= chunkDurSec - 1e-9) {
              // 整个 chunk 已过期：内容无可播部分，丢弃（buffer 前沿已覆盖
              // 其范围；播放头会经过一小段静音，直到下一个 chunk）。
              safeCleanup('audioPlayback.source.disconnect', () => source.disconnect());
              if (chunkInfo.isLast) {
                _scheduler.markLastReceived();
              }
            } else {
              // 与分片编辑器一致：先挂 onended、登记计数，再 start()。
              // 极短 buffer / 已过期 when 可能立刻 ended，先 start 后挂回调
              // 会永久漏掉一次 sourceEnded() → activeSourceCount 不归零。
              let registered = false;
              const sourceIdx = state.streamingSources.length;
              source.onended = () => {
                if (myGeneration !== _playGeneration) return;
                if (registered) {
                  registered = false;
                  _scheduler.sourceEnded();
                }
                if (state.streamingSources[sourceIdx] === source) {
                  state.streamingSources[sourceIdx] = null;
                }
              };
              _scheduler.addSource();
              registered = true;
              state.streamingSources.push(source);
              try {
                source.start(startCtxTime, startOffsetSec);
              } catch (err) {
                source.onended = null;
                if (registered) {
                  registered = false;
                  _scheduler.sourceEnded();
                }
                if (state.streamingSources[sourceIdx] === source) {
                  state.streamingSources[sourceIdx] = null;
                }
                safeCleanup('audioPlayback.source.disconnect', () => source.disconnect());
                throw err;
              }
              console.log(`[MainPlay] chunk scheduled | stream=${streamKey} offset=${chunkStartSec.toFixed(3)} end=${chunkEndSec.toFixed(3)} lateSec=${lateSec.toFixed(4)} durSec=${chunkDurSec.toFixed(3)} streamLast=${!!chunkInfo.streamLast} isLast=${!!chunkInfo.isLast} t=${Date.now()}`);

              if (chunkInfo.isLast) {
                console.log(`[MainPlay] ALL SEGS RECEIVED (isLast) | stream=${streamKey} t=${Date.now()}`);
                _scheduler.markLastReceived();
              }
            }
          } catch (e) {
            console.warn('[Audio] Streaming chunk playback failed:', e.message);
          }
        }, synthesisId);
      }

      // 伴奏缓冲预建：createBuffer + 逐声道 set() 是纯主线程的同步大块拷贝
      // （4 分钟立体声约 84 MB），旧实现把它放在"首块到达"分支里，直接吃掉
      // playbackStartTime 那 50 ms 的调度余量 —— source.start(when) 被钳到现在，
      // 首音起振被裁掉一截，听感就是"播到第一个 MIDI 音符时卡一下"。
      // 这里在推理开始前的空窗期一次做完，首块 handler 只负责 start()。
      const preparedAccBuffers = [];
      if (canStreamPlayback) {
        try {
          const prepCtx = getAudioContext();
          for (const accTrack of allAccTracks) {
            const accChannels = accTrack.audioChannels?.length ? accTrack.audioChannels : [accTrack.audioBuffer];
            if (!accChannels || !accChannels[0] || accChannels[0].length === 0) continue;
            // 与 _scheduleAccompaniment 共用同一份缓存：伴奏 PCM 在两次播放
            // 之间不变，暂停/恢复/重播都不该再拷一遍 84 MB。
            const acBuffer = _playbackBuffer(
              prepCtx,
              accTrack.audioChannels?.length ? accTrack.audioChannels : accTrack.audioBuffer,
              accChannels,
              accTrack.audioSampleRate || SAMPLE_RATE,
            );
            preparedAccBuffers.push({ track: accTrack, buffer: acBuffer });
          }
        } catch (err) {
          console.warn('[MainPlay] accompaniment prebuild failed:', err && err.message);
        }
      }

      try {
        throwIfCancelled();
        const result = await window.electronAPI.synthesizeMultiStreaming({
          synthesisId,
          fragments: multiFragments,
          bpm: normalizeBpm(state.project?.bpm),
        });
        // 返回结构升级为 { audio, segments }（4.4）；兼容旧主进程直接返回 Float32Array。
        const mixedAudio = result && !ArrayBuffer.isView(result) && result.audio ? result.audio : result;
        const returnedSegments = result && !ArrayBuffer.isView(result) && Array.isArray(result.segments)
          ? result.segments : [];

        // 被新一轮播放取代的旧会话：推理可能刚好跑完（取消没赶上），这时绝不能
        // 覆盖共享状态 —— currentAudioData / 时间基准都属于新会话。
        throwIfCancelled();
        checkPreviewAudio(mixedAudio);
        console.log(`[MainPlay] INFERENCE RETURNED | streamingStarted=${streamingStarted} t=${Date.now()}`);

        // The main process may replay a cached stream much faster than realtime.
        // Let queued svs:chunk-audio IPC messages run before removing the listener.
        await new Promise(resolve => setTimeout(resolve, 0));
        throwIfCancelled();
        // 合成完成：移除 chunk 监听器
        if (streamingChunkCleanup) { safeCleanup('audioPlayback.streamingChunkCleanup', streamingChunkCleanup); streamingChunkCleanup = null; }

        await _scheduler.setInferenceDone();
        // 流式 segments 以主进程返回为准（权威数据）：即使渲染层 chunk 丢失/延迟，
        // 暂停/seek/取消静音后也能重建完整分轨播放。
        publishPreview(mixedAudio, synthBpm, returnedSegments);

        // 若合成返回时正在等待推理（最后一批 chunk 已收到但 playhead 仍冻结），
        // 恢复播放：只需重启 rAF 即可。不重置 playbackStartTime——
        // underrun 冻结只取消了 rAF，未改变 playbackStartTime（recovery 1 已在
        // chunk 到达时设为正确值）。重置 playbackStartTime 会使 elapsed 跳到
        // buffer 末尾，与仍在播放的 source 时间基准脱节，导致 playhead 越过
        // 正在播放的音频提前结束或进入静音区。
        if (streamingStarted && state.isPlaying) {
          // setInferenceDone already called resumeFromWait if waiting
          startPlayheadAnimation();
        }

        if (!streamingStarted) {
          // 流式未启动（offset > 0 或无 chunk 到达）：回退到整段播放。
          // 必须复位 _streamingActive 与两个流式末端：只要它还是 true，
          // getPlaybackContentEndSeconds() 就会把本轮 scheduler 的 bufferEndSec /
          // 计划人声末端继续计入内容末尾，而整段播放真正能播的长度由
          // currentAudioData 决定 —— 于是播放头在混音结束后仍往前走，靠兜底
          // 停在错误位置。
          _streamingActive = false;
          _scheduler.deactivate();
          _streamingVocalEndSec = 0;
          _streamingAccEndSec = 0;
          setTimeDisplay(formatTime(state.playbackPauseOffset));
          if (state.playbackPauseOffset > 0) {
            drawPausedPlayheadAt(state.playbackPauseOffset);
          }
          await startAudioPlayback(state.playbackPauseOffset);
        }
        // 流式已结束或仍在播放时，时间显示已由 _finishStreamingPlayback / stopPlayback /
        // pausePlayback / updatePlayhead 各自维护，这里不再覆写成 0。
      } catch (error) {
        if (streamingChunkCleanup) { safeCleanup('audioPlayback.streamingChunkCleanup', streamingChunkCleanup); streamingChunkCleanup = null; }
        // 只有"最新一代"才能清理共享的流式状态：被取代的旧会话如果在这里停掉
        // streamingSources / 停用 _scheduler，会把新一轮刚排好的 chunk 一起杀掉
        // （表现为新一轮播放刚开个头就静音）。
        if (myGeneration === _playGeneration) {
          // 停止已调度的流式 source
          state.streamingFinished = true;
          _streamingActive = false;
          _streamingVocalEndSec = 0;
          _streamingAccEndSec = 0;
          if (_scheduler) _scheduler.deactivate();
          for (const src of state.streamingSources) {
            if (!src) continue;
            safeCleanup('audioPlayback.src.stop', () => { src.onended = null; src.stop(); });
          }
          state.streamingSources = [];
          state.isPlaying = false;
          stopAudioSource();
        }
        throw error;
      }
    } else {
      // === 顺序合成路径（未启用分块） ===
      const seqBpm = normalizeBpm(state.project?.bpm);

      const audioResults = [];

      for (const fragment of allFragments) {
        throwIfCancelled();
        const singer = singerMap.get(fragment.singerId);
        if (!singer) { completedFrags++; continue; }

        // clippedNotes：与分片编辑器 getClippedNotes 同一真源（F2/F3）；
        // pitchCurveF0 与分片编辑器 buildPitchCurveF0Data 等价。
        // 两者连同 mel 载荷都取自签名那次已经算好的预处理（同一失效键），
        // 不再在这一轮里重算一遍全量 F0 求值。
        const prepared = prepareFragmentForSynthesis(fragment, seqBpm);
        if (prepared.f0Error) throw prepared.f0Error;
        if (prepared.melError) throw prepared.melError;
        const clippedNotes = prepared.clippedNotes;
        if (clippedNotes.length === 0) { completedFrags++; continue; }

        const volumeEnvelope = normalizeVolumeEnvelope(fragment.envelopes?.volume);
        sequentialDoneRanges = sequentialDoneRanges.concat(sequentialLiveRanges);
        sequentialLiveRanges = [];
        rangeOffsetSec = (fragment.startTime / seqBpm) * 60;
        const audioData = await window.electronAPI.synthesizeSVS({
          synthesisId,
          notes: clippedNotes,
          bpm: seqBpm,
          options: attachPluginBackend({
            f0Envelope: null,
            pitchCurveF0: prepared.pitchCurveF0,
            pitchControl: prepared.pitchMode,
            refAudioWavBuffer: singer?.wavBuffer || null,
            refMidiNotes: singer?.midiNotes || null,
            refF0Data: singer?.f0Data || null,
            refSingerData: singer?.singerData || null,
            singerId: singer?.id || null,
            autoShift: dom.autoShiftCheck.checked,
            nSteps: inferenceOpts.nSteps,
            cfg: inferenceOpts.cfg,
            cfgRescale: inferenceOpts.cfgRescale,
            // 用户显式关闭了预览分块 → 这里也不再分块（分支本身就是"未启用分块"）。
            // 分数级分段只在长休止处断开，单段需要落在 diff_step 的 8192 帧
            // （RoPE 表上限）之内，超长由管线安全阀兜底。
            diffStepChunk: false,
            diffStepChunkFrames: inferenceOpts.diffStepChunkFrames || 500,
            diffStepOverlapFrames: inferenceOpts.diffStepOverlapFrames,
            diffStepFirstChunkFrames: 0,
            diffStepContextMaxFrames: 100,
            cfgScheduleMode: inferenceOpts.cfgScheduleMode,
            cfgStrengthStart: inferenceOpts.cfgStrengthStart,
            cfgScheduleKeyframes: inferenceOpts.cfgScheduleKeyframes,
            dynamicThresholdEnabled: inferenceOpts.dynamicThresholdEnabled,
            dynamicThresholdPercentile: inferenceOpts.dynamicThresholdPercentile,
            // 同流式分支：「重新合成」nonce 必须透传，否则主进程直接命中旧缓存。
            ...(inferenceOpts.retakeNonce ? { retakeNonce: inferenceOpts.retakeNonce } : {}),
            // 频谱后处理（音色 → 频谱曲线）：随该 fragment 的 postprocess 下发，
            // 主窗口播放/导出与分片编辑器听感一致（未启用时为 null，零开销）。
            melPostprocess: prepared.melPostprocess,
          }, singer),
        });
        throwIfCancelled();
        checkPreviewAudio(audioData);

        // padding 到 fragment 时长，并在前面填充 firstNoteOffsetSample 个零样本：
        // synthesizeSVS 返回的 audioData[0] 对应 filledNotes[0].start（首音符起点
        // 相对 fragment），而非 fragment 起点。前置零样本使 paddedAudio[0] 对齐到
        // fragment 起点，与下游 startSample = fragment.startTime→sample 的混音逻辑
        // 协作，最终将 audioData[0] 放置在首音符的全局位置，与 MIDI note 对齐。
        const expectedSamples = Math.ceil((fragment.duration / seqBpm) * 60 * SAMPLE_RATE);
        // F2：取 min(start) 而非首元素 —— 乱序时首元素可能不是最早的音符，
      // 会让整段音频被前置静音平移（实测乱序首元素 start=8 拍 → 偏移 4.00s）。
      const firstNoteOffsetSample = Math.floor((firstNoteStart(clippedNotes) / seqBpm) * 60 * SAMPLE_RATE);
        const requiredLength = Math.max(expectedSamples, firstNoteOffsetSample + audioData.length);
        const paddedAudio = new Float32Array(requiredLength);
        paddedAudio.set(audioData, firstNoteOffsetSample);
        applyVolumeEnvelopeInPlace(paddedAudio, volumeEnvelope, seqBpm, SAMPLE_RATE);
        audioResults.push({
          audioData: paddedAudio,
          startTimeBeat: fragment.startTime,
          // 分轨播放用：每个分片知道自己属于哪条轨，供 trackSegments 分组。
          singerId: singer.id,
        });

        showProgress(100);
        completedFrags++;
      }
      if (!audioResults.length) {
        setPreviewStatus('idle');
        showAlertDialog(t('main.noFragmentsToPlay'));
        return;
      }

      const maxEndBeat = globalLastEnd;
      const vocalTotalSamples = Math.ceil(((maxEndBeat / seqBpm) * 60) * SAMPLE_RATE);
      // Account for accompaniment tracks that may extend beyond vocal fragments
      const accMaxSamples = getAccompanimentMaxEndSample(seqBpm);
      const totalSamples = Math.max(vocalTotalSamples, accMaxSamples);
      const mixedAudio = new Float32Array(totalSamples);

      for (const result of audioResults) {
        const startSample = Math.round((result.startTimeBeat / seqBpm * 60) * SAMPLE_RATE);
        const samplesToMix = result.audioData.length;
        for (let i = 0; i < samplesToMix; i++) {
          const targetIndex = startSample + i;
          if (targetIndex < totalSamples) {
            mixedAudio[targetIndex] += result.audioData[i];
          }
        }
      }

      // 按 trackId 生成稀疏分片（4.3）：每个分片记自己的绝对起点与音频。
      // 共享播放据此"一轨一 source 接一轨一 GainNode"，M/S 才能实时生效。
      // currentAudioData 仍是所有 segment 的叠加，保持时长/MCP/独占输出等旧消费方不变。
      const segments = audioResults.map((r) => ({
        trackId: r.singerId,
        startSample: Math.round((r.startTimeBeat / seqBpm * 60) * SAMPLE_RATE),
        audio: r.audioData,
      }));
      publishPreview(mixedAudio, seqBpm, segments);

      // 不重置 playbackPauseOffset：若用户在合成前已通过拖拽 playhead 设置了起始位置，
      // 则从该位置开始播放。Stop 会回 0；自然结束停在内容末尾（不回 0），
      // 但两者都会让下一次从该位置重新起播时走正确的调度。
      setTimeDisplay(formatTime(state.playbackPauseOffset));
      if (state.playbackPauseOffset > 0) {
        drawPausedPlayheadAt(state.playbackPauseOffset);
      }
      await startAudioPlayback(state.playbackPauseOffset);
    }

  } catch (error) {
    // 已被新一轮播放取代：错误一律静默。用户按 Play / 拖拽播放头时取消是主动行为，
    // 不该弹"合成失败"；而且此刻 state.synthesisCancelled 已被新会话重置为 false，
    // 只靠那个布尔量判断会把主动取消误报成失败。
    if (myGeneration !== _playGeneration) {
      if (playProgressCleanup) { safeCleanup('audioPlayback.playProgressCleanup', playProgressCleanup); playProgressCleanup = null; }
      return;
    }
    // 用户主动取消不是"合成失败"：不弹错误框，安静回到空闲。
    if (state.synthesisCancelled || ['CANCELLED', 'SYNTHESIS_CANCELLED', 'SVS_SUPERSEDED'].includes(error?.code)) {
      setPreviewStatus('idle');
      console.log('[Audio] synthesis cancelled by user');
    } else {
      setPreviewStatus(getPreviewStatus() === 'loading' ? 'load-error' : 'error');
      console.error('Synthesis failed:', error);
      // W24: use t(key, params) instead of t(key) + ': ' + value concatenation.
      showAlertDialog(t('main.synthesisFailedDetail', { detail: error.message }));
    }
    setTimeDisplay(formatTime(0));
  } finally {
    // 只有最新一代才能改动共享状态：被取消的旧会话可能在新会话已经开始后
    // 才走到 finally，无条件复位会把新会话的 isSynthesizing 清掉。
    if (myGeneration !== _playGeneration) {
      if (playProgressCleanup) { safeCleanup('audioPlayback.playProgressCleanup', playProgressCleanup); playProgressCleanup = null; }
      return;
    }
    state.isSynthesizing = false;
    _pendingPreviewSignature = null;
    if (state.synthesisCancelled) {
      // 取消后必须落到 IDLE：此前没有任何地方复位，Play 会一直是可点但无反应
      setTransport(TRANSPORT.IDLE);
    } else {
      // 合成结束后状态由 isPlaying 派生：流式路径此刻通常已在播（PLAYING），
      // 整段路径刚 startAudioPlayback 过也是 PLAYING；失败且无缓存音频时回到 IDLE
      // （PAUSED 会让 Stop 可点却没有可停内容）。
      const hasAudio = !!(state.currentAudioData && state.currentAudioData.length > 0);
      setTransport(state.isPlaying ? TRANSPORT.PLAYING : (hasAudio ? TRANSPORT.PAUSED : TRANSPORT.IDLE));
    }
    if (playProgressCleanup) { safeCleanup('audioPlayback.playProgressCleanup', playProgressCleanup); playProgressCleanup = null; }
  }
}

export function getAudioContext() {
  if (!state.audioContext || state.audioContext.state === 'closed') {
    state.audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' }); // latencyHint:'interactive' 请求最小输出缓冲以降低出声延迟；不改采样率，旧内核忽略
    if (state.audioContext.sampleRate !== SAMPLE_RATE) {
      console.warn(`[Audio] AudioContext actual sample rate: ${state.audioContext.sampleRate}Hz, target: ${SAMPLE_RATE}Hz, will auto-resample`);
    }
    state.gainNode = state.audioContext.createGain();
    state.gainNode.connect(state.audioContext.destination);
    applyAudioSettings();
  }
  // 流式推理等待期间 context 是被 _pauseStreamingForInference 有意挂起的，
  // 此处绝不能自动 resume——否则任何在等待窗口内调用本函数的代码
  // （如 visibilitychange 恢复的 rAF tick）都会解冻伴奏，使其在人声
  // 缺口期间继续播放，造成人声/伴奏永久错位。
  if (state.audioContext.state === 'suspended' && !(_scheduler && _scheduler._contextSuspended)) {
    state.audioContext.resume().catch(err => {
      console.warn('[Audio] AudioContext resume failed:', err);
    });
  }
  return state.audioContext;
}

// 设置窗口是独立渲染进程，保存后没有任何推送通道回到主窗口（主进程只有
// settings.js 的 _settingsCache，省的是主进程侧的磁盘/解析，渲染侧每次仍要
// 走一遍完整的 IPC 序列化/反序列化）。播放 / 导出 / 续播各调一次，工程越大
// 越频繁。这里在渲染侧再缓存一层，并在设置窗口打开时失效 —— 用户改完设置
// 关窗后的下一次播放必定重新读取，不会拿旧值。
let _audioSettingsCache = null;
// 记下产生这份缓存的 getSettings 函数。设置窗口/测试替身替换 API 时函数身份会变，
// 缓存自然失效 —— 不必依赖每个调用点记得手动 invalidate。
let _audioSettingsGetter = null;

/** 设置窗口打开/关闭、或外部写入 settings.json 后调用，强制下次重新读取。 */
export function invalidateAudioSettingsCache() {
  _audioSettingsCache = null;
  _audioSettingsGetter = null;
}

export async function refreshPreviewSettings() {
  const previous = state.audioSettings;
  await loadAudioSettings(true);
  refreshPreviewForInputs();
  if (previous && (previous.modelPrecision !== state.audioSettings.modelPrecision
      || previous.inferenceProvider !== state.audioSettings.inferenceProvider
      || previous.nativeInferenceBackend !== state.audioSettings.nativeInferenceBackend)) {
    state.pipelineInitialized = false;
  }
}

export async function loadAudioSettings(force = false) {
  const getter = window.electronAPI?.getSettings;
  if (!force && _audioSettingsCache && _audioSettingsGetter === getter) {
    state.audioSettings = _audioSettingsCache;
    state.useExclusiveMode = _audioSettingsCache?.audioOutputMode === 'exclusive';
    return;
  }
  try {
    const settings = (await getter()) || {};
    _audioSettingsCache = settings;
    _audioSettingsGetter = getter;
    state.audioSettings = settings;
    state.useExclusiveMode = settings.audioOutputMode === 'exclusive';
  } catch (err) {
    // 读取失败不写缓存：下一次仍要重试，否则一次瞬时 IPC 失败会让整场会话
    // 都用空设置（导出精度/采样器全落默认值）。
    console.warn('[Audio] Failed to load settings:', err.message);
    state.audioSettings = {};
  }
}

export function getPreviewInferenceOptions() {
  return {
    // 模型精度参与缓存键：切精度后必须重推，否则命中上一精度的 mel。
    modelPrecision: state.audioSettings?.modelPrecision || 'fp32',
    // 非 0 表示用户点了「重新合成」，强制缓存失配（见 resynthesizePlayback）。
    ...(_retakeNonce ? { retakeNonce: _retakeNonce } : {}),
    nSteps: state.audioSettings?.previewDiffSteps ?? state.audioSettings?.exportDiffSteps ?? 32,
    cfg: state.audioSettings?.previewCfgStrength ?? 3.0,
    cfgRescale: state.audioSettings?.previewCfgRescale ?? 0.75,
    sampler: state.audioSettings?.previewSampler ?? state.audioSettings?.exportSampler ?? 'euler',
    // Q-Drift 漂移校正（预览开关；未显式设置时按模型精度推断）
    qdrift: resolveQDriftDefault(state.audioSettings, 'previewEnableQDrift'),
    npuDiffBatchSize: 1,
    npuVocoderBatchSize: 1,
    diffStepChunk: state.audioSettings?.previewDiffStepChunkEnabled !== false,
    diffStepChunkFrames: state.audioSettings?.previewDiffStepChunkFrames ?? 500,
    // 上文下限 1 s；上限 2 s（起点吸附音符起点，见 chunkPlan.pickContextStart）。
    diffStepOverlapFrames: state.audioSettings?.previewDiffStepOverlapFrames ?? 50,
    // 首块缩短到 250 帧（5 s）：首音出声只需跑完 5 s 而非 10 s。
    diffStepFirstChunkFrames: state.audioSettings?.previewDiffStepFirstChunkFrames ?? 250,
    diffStepContextMaxFrames: state.audioSettings?.previewDiffStepContextMaxFrames ?? 100,
    // Task 11: CFG schedule (preview mirrors). Falls back to top-level keys.
    cfgScheduleMode: state.audioSettings?.previewCfgScheduleMode ?? state.audioSettings?.cfgScheduleMode ?? 'constant',
    cfgStrengthStart: state.audioSettings?.previewCfgStrengthStart ?? state.audioSettings?.cfgStrengthStart ?? null,
    cfgScheduleKeyframes: state.audioSettings?.previewCfgScheduleKeyframes ?? state.audioSettings?.cfgScheduleKeyframes ?? null,
    // Dynamic thresholding (preview path)
    dynamicThresholdEnabled: state.audioSettings?.previewDynamicThresholdEnabled === true,
    dynamicThresholdPercentile: Number.isFinite(state.audioSettings?.previewDynamicThresholdPercentile) ? state.audioSettings.previewDynamicThresholdPercentile : 0.995,
  };
}

export function getExportInferenceOptions() {
  return {
    // 同上：导出缓存键也要区分精度，切精度后导出不能复用旧 mel。
    modelPrecision: state.audioSettings?.modelPrecision || 'fp32',
    nSteps: state.audioSettings?.exportDiffSteps ?? 32,
    cfg: state.audioSettings?.exportCfgStrength ?? 3.0,
    cfgRescale: state.audioSettings?.exportCfgRescale ?? 0.75,
    sampler: state.audioSettings?.exportSampler ?? 'euler',
    // Q-Drift 漂移校正（导出开关；未显式设置时按模型精度推断）
    qdrift: resolveQDriftDefault(state.audioSettings, 'exportEnableQDrift'),
    npuDiffBatchSize: 1,
    npuVocoderBatchSize: 1,
    // Task 11: CFG schedule (export mirrors). Falls back to top-level keys.
    cfgScheduleMode: state.audioSettings?.exportCfgScheduleMode ?? state.audioSettings?.cfgScheduleMode ?? 'constant',
    cfgStrengthStart: state.audioSettings?.exportCfgStrengthStart ?? state.audioSettings?.cfgStrengthStart ?? null,
    cfgScheduleKeyframes: state.audioSettings?.exportCfgScheduleKeyframes ?? state.audioSettings?.cfgScheduleKeyframes ?? null,
    // Dynamic thresholding (export path)
    dynamicThresholdEnabled: state.audioSettings?.exportDynamicThresholdEnabled === true,
    dynamicThresholdPercentile: Number.isFinite(state.audioSettings?.exportDynamicThresholdPercentile) ? state.audioSettings.exportDynamicThresholdPercentile : 0.995,
    // 导出内容：MCP 默认沿用界面里的选择，调用方可用 options.scope 覆盖。
    scope: state.audioSettings?.exportScope ?? 'mix',
  };
}

/**
 * 当前工程的播放签名（见 renderer/audioSignature.js）。
 *
 * 每次调用都从工程数据现算：签名必须是"输入的函数"，不能依赖任何缓存，
 * 否则改了输入又忘了刷新缓存，就退回到这个函数要解决的问题本身。
 * 开销是逐音符的字符串哈希 + 曲线求值，只在按 Play / 拖播放头松手时调用，
 * 与合成（数秒级）相比可忽略。
 */
export function computePlaybackSignature() {
  return computeProjectSignature({
    fragments: trackManager.getFragments(),
    singers: trackManager.getSingers(),
    bpm: normalizeBpm(state.project?.bpm),
    autoShift: !!dom.autoShiftCheck?.checked,
    inferenceOpts: getPreviewInferenceOptions(),
  }) + frontendCacheKey(state.audioSettings);
}

/**
 * 手上这份 currentAudioData 是否还能直接续播。
 *
 * 旧判定只看 `currentAudioData.length > 0`，于是「把分片拖到别的歌手轨道」
 * 「改了音符」「换了音色文件」之后按 Play，播的仍是改动前那份音频 —— 主进程
 * 的合成缓存键其实带了 singerId，但渲染层压根没重新请求，缓存键没有机会生效。
 *
 * @returns {boolean}
 */
export function hasReusablePlaybackAudio() {
  if (!state.currentAudioData || state.currentAudioData.length === 0) return false;
  return signatureIsCurrent(state.currentAudioSignature);
}

function signatureIsCurrent(signature) {
  if (!signature) return false;
  try {
    return computePlaybackSignature() === signature;
  } catch (err) {
    // 签名算不出来（工程数据异常）时宁可重推一次，也不要播错音频
    console.warn('[Audio] Failed to compute playback signature:', err && err.message);
    return false;
  }
}

// React to committed edits, never to playhead frames, zoom or scrolling. Mute,
// solo and track gain are live mixer settings and do not invalidate the render.
export function refreshPreviewForInputs() {
  if (state.isSynthesizing) {
    if (_pendingPreviewSignature && !signatureIsCurrent(_pendingPreviewSignature)) stopPlayback();
    return;
  }
  if (state.currentAudioSignature || getPreviewStatus() === 'error') {
    setPreviewStatus(hasReusablePlaybackAudio() ? 'ready' : 'idle');
  }
}

export async function playFromCursor() {
  if (state.isSynthesizing || !state.currentAudioSignature) return playAll();
  const generation = _playGeneration;
  await loadAudioSettings();
  if (generation !== _playGeneration) return;
  if (!hasReusablePlaybackAudio()) return playAll();
  setPreviewStatus('ready');
  return startAudioPlayback(state.playbackPauseOffset);
}

export function applyAudioSettings() {
  if (!state.audioSettings) return;

  if (state.gainNode && state.audioSettings.audioVolume !== undefined) {
    state.gainNode.gain.value = state.audioSettings.audioVolume;
  }

  if (state.audioContext && state.audioSettings.audioOutputDevice !== undefined && state.audioSettings.audioOutputDevice !== -1) {
    const sinkId = String(state.audioSettings.audioOutputDevice);
    if (state.audioContext.setSinkId && typeof state.audioContext.setSinkId === 'function') {
      state.audioContext.setSinkId(sinkId).catch((err) => {
        console.warn('Unable to switch the audio output device:', err);
      });
    }
  }
}

export async function startAudioPlayback(offset) {
  const generation = _playGeneration;
  const contentEndSec = getPlaybackContentEndSeconds();
  if (contentEndSec <= 0) return;
  if (offset >= contentEndSec - 1e-3) {
    offset = 0;
  }

  await loadAudioSettings();
  if (generation !== _playGeneration) return;
  state.useExclusiveMode = state.audioSettings?.audioOutputMode === 'exclusive';

  if (state.useExclusiveMode) {
    await startExclusivePlayback(offset);
  } else {
    startSharedPlayback(offset);
  }
}

/**
 * 把（可能多声道的）人声混成播放用声道数组。
 *
 * @param {Float32Array} vocalMono
 * @param {number} bpm
 * @param {boolean} [includeAccompaniment=true] 是否把伴奏轨混进来。
 *   播放路径传 **false** —— 伴奏改为独立的 BufferSource + GainNode 调度，
 *   这样音量才能实时改变（见 _scheduleAccompaniment）。导出路径保持 true，
 *   离线渲染一次性混好即可。
 */
function _buildPlaybackChannels(vocalMono, bpm, includeAccompaniment = true) {
  const safeBpm = normalizeBpm(bpm);
  const tracks = includeAccompaniment ? getAccompanimentTracks() : [];
  const maxChannels = Math.max(2, ...tracks.map(t => t.audioChannels?.length || 1));
  const result = Array.from({ length: maxChannels }, () => new Float32Array(vocalMono.length));
  for (let ch = 0; ch < maxChannels; ch++) result[ch].set(vocalMono);
  for (const track of tracks) {
    const src = track.audioChannels?.length ? track.audioChannels : [track.audioBuffer];
    const start = Math.round((track.accompanimentStartTime || 0) / safeBpm * 60 * SAMPLE_RATE);
    for (let ch = 0; ch < maxChannels; ch++) {
      const input = src[Math.min(ch, src.length - 1)];
      const srcRate = track.audioSampleRate || SAMPLE_RATE;
      const gain = Number.isFinite(track.accompanimentVolume) ? track.accompanimentVolume : 1;
      const outputLength = Math.ceil(input.length * SAMPLE_RATE / srcRate);
      for (let i = 0; i < outputLength && start + i < result[ch].length; i++) {
        const pos = i * srcRate / SAMPLE_RATE;
        const i0 = Math.floor(pos);
        const i1 = Math.min(input.length - 1, i0 + 1);
        const frac = pos - i0;
        result[ch][start + i] += (input[i0] + (input[i1] - input[i0]) * frac) * gain;
      }
    }
  }
  return result;
}

/**
 * 按当前可听性重建人声单声道（独占输出用，计划 4.6）。
 *
 * 独占模式只有一个 PCM 流，无法像共享模式那样给每轨挂 GainNode 实时改音量，
 * 所以每次 M/S 变化都要按 trackSegments + computeAudibility 重新混一遍：
 *   · 有分轨 segments 时，只叠加"可听轨"的分片（静音/非 Solo 轨直接跳过）；
 *   · 没有 segments（纯伴奏 / 旧缓存 / 测试直接注入 currentAudioData）时，
 *     currentAudioData 已是混好的单条 buffer，无法逐轨拆分，只能整体沿用，
 *     保持向后兼容。
 * 总时长以 currentAudioData 为基准，并取所有 segment 末端最大值，避免
 * segments 比旧混音更长时被截断。
 */
function _buildAudibleVocalMono() {
  const singers = trackManager.getSingers();
  const audibility = computeAudibility(singers);
  const singersById = new Map(singers.map((s) => [s.id, s]));
  const useSegments = state.trackSegmentsReady === true
    && Array.isArray(state.trackSegments) && state.trackSegments.length > 0;

  let totalSamples = state.currentAudioData ? state.currentAudioData.length : 0;
  if (useSegments) {
    for (const seg of state.trackSegments) {
      if (!seg || !seg.audio) continue;
      totalSamples = Math.max(totalSamples, seg.startSample + seg.audio.length);
    }
  }

  const mono = new Float32Array(totalSamples);
  if (useSegments) {
    for (const seg of state.trackSegments) {
      if (!seg || !seg.audio || !seg.audio.length) continue;
      // 统一约定（P3）：无 trackId 的旧片段兼容为可听；有 trackId 但轨道已删除 → 不可听。
      if (!_isTrackSegmentAudible(seg.trackId, singersById, audibility)) continue;
      const start = Math.max(0, seg.startSample | 0);
      for (let i = 0; i < seg.audio.length && start + i < totalSamples; i++) {
        mono[start + i] += seg.audio[i];
      }
    }
  } else if (state.currentAudioData) {
    mono.set(state.currentAudioData);
  }
  return mono;
}

/**
 * 独占输出（主进程 decibri）用的单声道混音。
 *
 * 共享播放把伴奏作为独立 BufferSource 交给 WebAudio（便于实时调音量），
 * 而独占输出只收到一份 Float32Array PCM，完全没有 WebAudio 这一层。
 * 人声部分按当前可听性从 trackSegments 重建（M/S 变化时重新生成），
 * 伴奏部分沿用 _buildPlaybackChannels（内部按可听性过滤伴奏轨，Solo 时伴奏静音），
 * 最后下混为单声道（decibri 的 PCM 写入是按单声道数据组织的）。
 */
function _buildExclusiveMonoMix() {
  const vocal = _buildAudibleVocalMono();
  const accMaxSamples = getAccompanimentMaxEndSample(state.project?.bpm, { includeInaudible: true });
  const targetLength = Math.max(vocal.length, accMaxSamples);
  let paddedVocal = vocal;
  if (targetLength > vocal.length) {
    paddedVocal = new Float32Array(targetLength);
    paddedVocal.set(vocal);
  }
  const channels = _buildPlaybackChannels(paddedVocal, state.project?.bpm, true);
  if (channels.length === 1) return channels[0];
  const length = channels[0].length;
  const mono = new Float32Array(length);
  for (const ch of channels) {
    for (let i = 0; i < length; i++) mono[i] += ch[i];
  }
  const norm = 1 / channels.length;
  for (let i = 0; i < length; i++) mono[i] *= norm;
  return mono;
}

// 共享播放的自然结束协调器（P1-3）：人声分片与伴奏都是独立 source，只有它们
// 全部 onended 才算真正播完。结束位置取统一内容末尾（含可能更长的伴奏 outro），
// 避免"人声先结束 → transport 已 IDLE 但伴奏继续响、播放头停在人声末尾"。
function _makeSharedEndTracker(contentEndSec, playbackStartWallTime) {
  const tracker = {
    contentEndSec,
    playbackStartWallTime,
    active: 0,
    finished: false,
  };
  // 把一条 source 纳入计数；保留它已有的 onended（如从 _accSources 移除），
  // 并在它结束时递减活跃计数。全部结束后统一收尾。
  tracker.watch = (source) => {
    if (!source) return;
    tracker.active += 1;
    const prev = source.onended;
    source.onended = () => {
      if (typeof prev === 'function') {
        try { prev(); } catch (_e) { /* 原回调异常不影响收尾 */ }
      }
      if (tracker.finished) return;
      tracker.active -= 1;
      if (tracker.active > 0) return;
      tracker.finished = true;
      _settleSharedPlaybackEnd(tracker);
    };
  };
  return tracker;
}

function _settleSharedPlaybackEnd(tracker) {
  if (!state.isPlaying) return;
  const realElapsed = (performance.now() - tracker.playbackStartWallTime) / 1000;
  if (realElapsed < 0.2) {
    // 播放刚启动就结束（用户拖拽到接近末尾）：保留当前位置，不重置到 0。
    // 同样要停掉仍在响的伴奏（P1-3）：此时所有 source 的 onended 都已触发，
    // stopAudioSource 幂等且只清残留，不会影响已结束的 source。
    state.isPlaying = false;
    stopAudioSource();
    setTimeDisplay(formatTime(state.playbackPauseOffset));
    drawPausedPlayheadAt(state.playbackPauseOffset);
    setTransport(TRANSPORT.PAUSED);
  } else {
    // 自然播完：停在内容末尾（不回 0，播放头保持可见），视口以末尾为锚点复位。
    const end = Math.max(tracker.contentEndSec, state.playbackPauseOffset);
    _finishNaturally(end);
  }
}

/**
 * 当前可播内容的末尾（秒）：
 *   · 人声分片末端（state.trackSegments）
 *   · 完整混音时长（state.currentAudioData）
 *   · 伴奏末端（含静音/非独奏轨，确保播中实时 M/S 恢复与播放头终点一致）
 *   · （流式播放进行中）流式人声末端 / buffer 前沿 / 已调度伴奏末端
 * 统一用于结束位置计算、重播回零判定、拖拽/seek 上限、独占时长及 MCP 状态上报。
 */
export function getPlaybackContentEndSeconds() {
  let end = 0;
  if (state.trackSegmentsReady === true && Array.isArray(state.trackSegments)) {
    for (const seg of state.trackSegments) {
      if (!seg || !seg.audio || !seg.audio.length) continue;
      end = Math.max(end, (seg.startSample + seg.audio.length) / SAMPLE_RATE);
    }
  }
  if (state.currentAudioData && state.currentAudioData.length) {
    end = Math.max(end, state.currentAudioData.length / SAMPLE_RATE);
  }
  end = Math.max(end, getAccompanimentMaxEndSample(state.project?.bpm, { includeInaudible: true }) / SAMPLE_RATE);
  if (_streamingActive && _scheduler) {
    end = Math.max(end, _scheduler.bufferEndSec, _streamingVocalEndSec, _streamingAccEndSec);
  }
  return end;
}

function _getSharedContentEndSec() {
  return getPlaybackContentEndSeconds();
}

export function startSharedPlayback(offset) {
  stopAudioSource();

  // P1-2: 自然播完停在末尾后，用户再按 Play 属于显式重新开始（DAW 语义）——
  // 把 offset 回 0。否则分轨路径中所有 segEnd <= offset 的分片都被跳过、
  // representative 为 null、没有任何 source，却仍置 isPlaying=true 并启动 rAF，
  // 形成"假播放"（时间码一直走但没声音，Pause 又因无 currentAudioSource 失效）。
  const contentEndSec = _getSharedContentEndSec();
  if (contentEndSec > 0 && offset >= contentEndSec - 1e-3) {
    offset = 0;
  }

  const context = getAudioContext();
  // 时间基准必须与 source 真正发声时刻对齐：先取基准、再用 start(when) 精确落下。
  const startAt = context.currentTime;
  const playbackStartWallTime = performance.now();
  const singers = trackManager.getSingers();
  const audibility = computeAudibility(singers);
  const singersById = new Map(singers.map((s) => [s.id, s]));
  // P1-3: 自然结束由统一协调器判定 —— 所有人声 + 伴奏 source 都结束才收尾。
  const tracker = _makeSharedEndTracker(contentEndSec, playbackStartWallTime);

  // plan 4.5：有 trackSegments 时"一轨一 source"接"一轨一 GainNode"，
  // M/S 只改增益、不重启 source。无 segments（纯伴奏 / 旧缓存 / 测试直接注入
  // currentAudioData）时回退到单条完整混音 buffer，保持向后兼容。
  const useSegments = state.trackSegmentsReady === true
    && Array.isArray(state.trackSegments) && state.trackSegments.length > 0;

  if (useSegments) {
    state.currentAudioBuffer = null; // segment 播放不依赖整段 buffer
    let representative = null;
    for (const seg of state.trackSegments) {
      if (!seg || !seg.audio || seg.audio.length === 0) continue;
      const segStartSec = seg.startSample / SAMPLE_RATE;
      const segDurSec = seg.audio.length / SAMPLE_RATE;
      const segEndSec = segStartSec + segDurSec;
      // 片段已 entirely 落在 offset 之前：跳过
      if (segEndSec <= offset) continue;

      // 分片 PCM 在一次合成内不变：暂停→恢复、seek 都会重走这里，
      // 缓存让每次起播只剩 source 调度，不再重复那一遍主线程拷贝。
      const audioBuffer = _playbackBuffer(context, seg.audio, [seg.audio], SAMPLE_RATE);
      const source = context.createBufferSource();
      source.buffer = audioBuffer;

      // 该轨的 GainNode（首次用到时创建并接到 master）；初值按当前可听性设置，
      // 静音轨首个 chunk 不漏音。可听性走统一约定（P3）。
      const audible = _isTrackSegmentAudible(seg.trackId, singersById, audibility);
      const gain = getOrCreateTrackGain(
        seg.trackId,
        () => {
          const g = context.createGain();
          g.connect(state.gainNode);
          return g;
        },
        1,
        audible,
      );
      source.connect(gain || state.gainNode);

      // 片段完全在 offset 之后：按 startAt + (segStart - offset) 调度；
      // offset 落在片段内部：source.start(startAt, bufOffset, remaining)。
      const when = startAt + Math.max(0, segStartSec - offset);
      const bufOffset = Math.max(0, offset - segStartSec);
      const playDur = Math.max(0, segDurSec - bufOffset);
      if (playDur <= 0) continue;
      try {
        source.start(when, bufOffset, playDur);
      } catch (_e) {
        continue;
      }
      source.onended = () => {
        const idx = state.trackSources.indexOf(source);
        if (idx >= 0) state.trackSources[idx] = null;
      };
      state.trackSources.push(source);
      // P1-3: 每条人声分片都纳入自然结束计数。
      tracker.watch(source);
      if (!representative) representative = source;
    }

    // currentAudioSource 保留为"其中一条"人声 source，供 pause/诊断使用；
    // 但它不再是结束哨兵 —— 收尾由 tracker 在所有 source 结束后统一触发。
    state.currentAudioSource = representative || null;
  } else {
    // 回退路径：单条完整混音（伴奏仍在下方独立调度）。
    const channels = state.currentAudioChannels?.length ? state.currentAudioChannels : [state.currentAudioData];
    const audioLen = channels[0]?.length || 0;
    const audioDurSec = audioLen / SAMPLE_RATE;
    if (offset < audioDurSec) {
      // 整段混音最容易吃亏：4 分钟立体声每次起播都要拷 84 MB。源引用进键，
      // 新一轮合成会换掉 currentAudioChannels，键自然失效。
      const audioBuffer = _playbackBuffer(
        context,
        state.currentAudioChannels?.length ? state.currentAudioChannels : state.currentAudioData,
        channels,
        SAMPLE_RATE,
      );
      state.currentAudioBuffer = audioBuffer;

      const source = context.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(state.gainNode);
      source.start(startAt, offset);
      state.currentAudioSource = source;
      tracker.watch(source);
    } else {
      state.currentAudioBuffer = null;
      state.currentAudioSource = null;
    }
  }

  // 伴奏独立调度：所有伴奏轨都调度，不可听的由 applyAudibility 把增益设为 0。
  // P1-3: 伴奏 source 纳入结束计数；不按人声长度截断，确保更长的伴奏能完整播完，
  // 并在所有人声与伴奏 source 结束后统一停到末尾。
  _scheduleAccompaniment(context, state.gainNode, startAt, offset, null, tracker);

  // P1-2: 若一条 source 都没调度成功（例如所有分片都在 offset 之后但数据为空），
  // 绝不能置 isPlaying=true 启动 rAF —— 那会是"假播放"（时间码走但没声音、Pause 失效）。
  if (tracker.active === 0) {
    state.isPlaying = false;
    setTimeDisplay(formatTime(offset));
    drawPausedPlayheadAt(offset);
    setTransport(TRANSPORT.PAUSED);
    return;
  }

  // 注册完所有增益后按当前 M/S 状态统一刷新一次（确保初始就静音的轨不漏音）。
  applyAudibility(singers);
  state.isPlaying = true;
  setTransport(TRANSPORT.PLAYING);
  clearTransportStatus();
  state.playbackStartTime = startAt - offset;
  state.playbackPauseOffset = offset;

  startPlayheadAnimation();
}

export async function startExclusivePlayback(offset) {
  stopAudioSource();
  stopExclusivePlayback();
  // 本次 start 的会话号：stopExclusivePlayback() 已经推进过一次，这里取最新值。
  // 之后任何停止/暂停/跳转/更新的播放都会让它过期。
  const myToken = _invalidateExclusiveSession();

  try {
    const options = {
      deviceId: state.audioSettings?.audioOutputDevice ?? -1,
      sampleRate: state.audioSettings?.audioSampleRate ?? SAMPLE_RATE,
      sourceSampleRate: SAMPLE_RATE,
      channels: 1,
      bitDepth: state.audioSettings?.audioBitDepth ?? 'float32',
      bufferSize: state.audioSettings?.audioBufferSize ?? 1024,
      exclusiveMode: true,
      volume: state.audioSettings?.audioVolume ?? 1.0,
      offset: offset,
      sessionId: myToken,
    };

    // 独占输出没有 WebAudio 侧的伴奏 source，必须送一份已混伴奏的 PCM。
    const result = await window.electronAPI.audioPlay(_buildExclusiveMonoMix(), options);

    if (_isStaleExclusiveSession(myToken)) {
      // 这次 start 已被用户后来的操作取代。它可能已经在出声（start 的回执
      // 只说明"PCM 已交给设备"），按本次号补一条停止；更新的会话会让它被丢弃。
      if (result && result.success) _sendExclusiveStop(myToken);
      return;
    }

    if (!result.success) {
      console.warn('[Audio] WASAPI exclusive mode failed, falling back to shared:', result.error);
      state.useExclusiveMode = false;
      // 主进程可能已经开了一路没有回执的独占播放；仅把标志改回共享不会
      // 把它停掉，必须再兜底一次（幂等）。
      stopExclusivePlayback();
      startSharedPlayback(offset);
      return;
    }

    state.isPlaying = true;
    setTransport(TRANSPORT.PLAYING);
    clearTransportStatus();
    // 独占走主进程的 decibri(WASAPI) 输出，没有 AudioContext 可以问 outputLatency，
    // 只能按一个设备周期估下界：start() 返回时首个缓冲才交给设备，真正出声还要
    // 再等一个 buffer（1024 帧 @48k ≈ 21 ms）。墙钟从"返回那一刻"起算就会稳定
    // 超前这么多。补偿量取这个**下界**——真实延迟只会更大，所以宁可少补也不会
    // 把播放头推到声音之后。
    const _bufFrames = Number(state.audioSettings?.audioBufferSize) || 1024;
    const _outRate = Number(state.audioSettings?.audioSampleRate) || SAMPLE_RATE;
    const _exclusiveLatency = _outRate > 0 ? Math.min(0.2, Math.max(0, _bufFrames / _outRate)) : 0;
    state.playbackStartTime = Date.now() / 1000 - offset + _exclusiveLatency;
    state.playbackPauseOffset = offset;
    // 记录播放启动时刻，用于 onAudioEnded 触发时判断是否"刚启动就结束"
    // （用户拖拽到接近末尾时音频几乎立即结束，此时不应重置位置到 0，
    // 否则 playhead 会从拖拽位置跳回开头）
    const playbackStartWallTime = Date.now();

    // Drop any listener leaked by a previous interrupted session before
    // registering the new one.
    _detachExclusiveEndedListener();
    _exclusiveRemoveEndedListener = window.electronAPI.onAudioEnded(() => {
      if (!state.isPlaying) return;
      const realElapsed = (Date.now() - playbackStartWallTime) / 1000;
      state.isPlaying = false;
      stopExclusivePlayback();
      if (realElapsed < 0.2) {
        // 播放刚启动就结束（用户拖拽到接近末尾）：保留当前位置，不重置到 0
        if (state.exclusivePlaybackRaf) {
          cancelAnimationFrame(state.exclusivePlaybackRaf);
          state.exclusivePlaybackRaf = null;
        }
        setTimeDisplay(formatTime(state.playbackPauseOffset));
        drawPausedPlayheadAt(state.playbackPauseOffset);
        setTransport(TRANSPORT.PAUSED);
      } else {
        // 自然播放结束：停在末尾（不回 0，播放头保持可见），视口以末尾为锚点复位。
        _finishNaturally(getPlaybackContentEndSeconds() || state.playbackPauseOffset);
      }
    });

    startExclusivePlayheadAnimation(_detachExclusiveEndedListener, playbackStartWallTime);
  } catch (err) {
    if (_isStaleExclusiveSession(myToken)) {
      // 同上：被取代的会话失败不能触发"回退到共享播放"，否则停止/暂停之后
      // 会凭空多出一路声音。
      return;
    }
    console.warn('Exclusive audio playback failed; using shared playback:', err);
    state.useExclusiveMode = false;
    stopExclusivePlayback();
    startSharedPlayback(offset);
  }
}

// ---- 独占输出模式的实时 M/S（计划 4.6）----
//
// 独占只有一条 PCM，无法实时改单轨增益。M/S 变化时按当前可听性重建 PCM，
// 从"耳朵听到的位置"续播。用 40ms 防抖合并快速连点，避免反复重启设备。
// 共享模式完全不走这里（它靠 GainNode 零中断），因此只在独占在播时响应。
const EXCLUSIVE_MS_REBUILD_DEBOUNCE_MS = 40;
let _exclusiveMsRebuildTimer = null;

function _rebuildExclusiveForAudibilityChange() {
  // P2-2: 流式播放期间（即使 useExclusiveMode 残留为 true）绝不能重建独占输出 ——
  // 流式 chunk 走 WebAudio，startExclusivePlayback 只停共享/伴奏 source、不会停
  // streamingSources，独占 PCM 会与仍在响的 chunk 叠加。M/S 在流式路径本就靠
  // 每轨 GainNode 实时生效，无需重建。
  if (_streamingActive || (state.streamingSources && state.streamingSources.length > 0)) return;
  if (!state.isPlaying || !state.useExclusiveMode) return;
  if (_exclusiveMsRebuildTimer) clearTimeout(_exclusiveMsRebuildTimer);
  _exclusiveMsRebuildTimer = setTimeout(() => {
    _exclusiveMsRebuildTimer = null;
    if (_streamingActive || (state.streamingSources && state.streamingSources.length > 0)) return;
    if (!state.isPlaying || !state.useExclusiveMode) return;
    // 重建前先取当前可听位置（墙钟），作为新 PCM 的续播起点；播放头不重置、
    // 传输态保持 PLAYING。startExclusivePlayback 内部会推进 session token，
    // 让在途的旧 start 回执作废，不会复活、不会误回退共享。
    const elapsed = Math.max(0, Date.now() / 1000 - state.playbackStartTime);
    startExclusivePlayback(elapsed);
  }, EXCLUSIVE_MS_REBUILD_DEBOUNCE_MS);
}

subscribeAudibilityChange(_rebuildExclusiveForAudibilityChange);

export function startExclusivePlayheadAnimation(removeEndedListener, playbackStartWallTime) {
  _ensureVisibilityHandler();
  _ensureLoopWatchdog();
  function updatePlayhead() {
    _exclusiveUpdateFn = updatePlayhead;
    if (!state.isPlaying) {
      if (removeEndedListener) removeEndedListener();
      return;
    }
    // 活性心跳：看门狗与恢复逻辑据此判断循环是否真的在跑（rAF id 不算数）。
    _lastExclusiveTickAt = Date.now();

    const elapsed = Math.max(0, Date.now() / 1000 - state.playbackStartTime);
    const duration = getPlaybackContentEndSeconds();

    if (elapsed >= duration) {
      // 兜底检查：rAF 检测到 elapsed >= duration（onAudioEnded IPC 可能未及时触发）
      // 同样应用"刚启动就结束"保护，避免拖拽到接近末尾时跳回开头
      const realElapsed = playbackStartWallTime ? (Date.now() - playbackStartWallTime) / 1000 : elapsed;
      state.isPlaying = false;
      stopExclusivePlayback();
      if (realElapsed < 0.2) {
        if (state.exclusivePlaybackRaf) {
          cancelAnimationFrame(state.exclusivePlaybackRaf);
          state.exclusivePlaybackRaf = null;
        }
        setTimeDisplay(formatTime(state.playbackPauseOffset));
        drawPausedPlayheadAt(state.playbackPauseOffset);
        setTransport(TRANSPORT.PAUSED);
      } else {
        // 自然播放结束：停在末尾（不回 0，播放头保持可见）。
        _finishNaturally(duration);
      }
      if (removeEndedListener) removeEndedListener();
      return;
    }

    setTimeDisplay(formatTime(elapsed));
    // 与共享播放同一套分页跟随（顺序：先滚视口，再画播放头）
    tickPlayheadFollow(elapsed);
    drawPlayheadLine(elapsed);
    state.exclusivePlaybackRaf = requestAnimationFrame(updatePlayhead);
  }

  _exclusiveUpdateFn = updatePlayhead;
  // 先取消可能残留的旧循环：没有幂等保护时直接赋值会叠出第二条循环，而
  // stop 只能取消最后存下的那个 id（另一条永久泄漏并继续画播放头）。
  _cancelExclusiveRaf();
  // 独占输出同样要跟随（与共享播放共用同一个跟随器实例）
  resetPlayheadFollow({ reveal: true });
  state.exclusivePlaybackRaf = requestAnimationFrame(updatePlayhead);
}

export function stopExclusivePlayback() {
  _cancelExclusiveRaf();
  // Unsubscribe the onAudioEnded IPC listener here: stop/pause/seek all route
  // through this function, whereas the rAF that used to own the unsubscribe
  // has already been cancelled on those paths (listener leak).
  _detachExclusiveEndedListener();
  // 推进会话号：在途的独占 start 全部作废（回执不再改状态、也不会回退到共享）。
  // 现在所有 stop/pause/seek 路径都会无条件调用本函数（包括从未用过独占
  // 输出的会话），因此这里必须容忍缺失的 API；共享模式下它就是一个 no-op。
  _sendExclusiveStop(_invalidateExclusiveSession());
}

export function pausePlayback() {
  // 暂停即拆看门狗：它只在播放期有意义，停止/暂停后不必每 400ms 空转。
  // 下次起播时 startPlayheadAnimation / startExclusivePlayheadAnimation 会重建
  // （_ensureLoopWatchdog 幂等）。
  _teardownLoopWatchdog();
  // 无条件停掉独占输出：失败回退到共享模式后 useExclusiveMode 已是 false，
  // 但主进程那一路"没有回执、UI 认为没在播"的播放可能仍在出声。只按标志
  // 判断会漏掉它，表现就是暂停/停止都按不动、清唱停不下来。
  // stopExclusivePlayback 是幂等的，共享模式下调用只是清一次空 listener。
  stopExclusivePlayback();
  // 暂停：分页动画就地落地（下面几个分支都会提前 return，只能在这里统一处理）
  settlePlayheadFollow();
  if (!state.isPlaying) {
    return;
  }

  // 流式前沿属于"这一轮正在交付的播放"。暂停即打断本轮，必须先无条件丢掉：
  // 只在 streamingSources.length > 0 的分支里复位的话，"首 chunk 还没发声就暂停"
  // 会留下 _streamingActive=true，而 getPlaybackContentEndSeconds() 只看这个标志
  // 决定是否计入流式末端 → 内容末尾被一轮从未真正出声的会话撑住，seek 上限和
  // 结束判定全都跟着错。
  _streamingActive = false;
  _streamingVocalEndSec = 0;
  _streamingAccEndSec = 0;

  // 流式播放暂停：停止所有流式 source，记录当前位置
  if (state.streamingSources && state.streamingSources.length > 0) {
    const context = getAudioContext();
    // 暂停位置取"听到的位置"：续播时从该位置重新调度，视觉与听觉才一致。
    const elapsed = getAudibleElapsedSec(context, state.playbackStartTime);
    state.playbackPauseOffset = Math.max(0, elapsed);
    state.streamingFinished = true;
    for (const src of state.streamingSources) {
      if (!src) continue;  // 已 onended 释放的中间 chunk 跳过
      safeCleanup('audioPlayback.src.stop', () => { src.onended = null; src.stop(); });
    }
    state.streamingSources = [];
    state.isPlaying = false;
    clearTrackGains();
    if (_scheduler) _scheduler.deactivate();
    if (state.playheadRaf) {
      cancelAnimationFrame(state.playheadRaf);
      state.playheadRaf = null;
    }
    setTimeDisplay(t('main.pausedTime', { time: formatTime(elapsed) }));
    drawPausedPlayheadAt(elapsed);
    setTransport(TRANSPORT.PAUSED);
    return;
  }

  if (state.useExclusiveMode) {
    const elapsed = Date.now() / 1000 - state.playbackStartTime;
    state.playbackPauseOffset = elapsed;
    // 独占输出已在函数开头停止（含 rAF 与 onAudioEnded 退订）。
    state.isPlaying = false;
    // 仅取消 rAF，不清除 playhead 视觉——保留显示"已暂停位置"的虚线播放头
    if (state.exclusivePlaybackRaf) {
      cancelAnimationFrame(state.exclusivePlaybackRaf);
      state.exclusivePlaybackRaf = null;
    }
    setTimeDisplay(t('main.pausedTime', { time: formatTime(elapsed) }));
    drawPausedPlayheadAt(elapsed);
    setTransport(TRANSPORT.PAUSED);
  } else {
    // P1-2: 分轨路径下 currentAudioSource 只是"其中一条"代表 source，它可能已 onended
    // 被清零，而其余分片 source 仍在播；只看它会让 Pause 误判为"没在播"而失效。
    const anyLiveSource = state.trackSources.some(Boolean)
      || _accSources.size > 0
      || !!state.currentAudioSource;
    if (!anyLiveSource) return;
    const context = getAudioContext();
    const elapsed = getAudibleElapsedSec(context, state.playbackStartTime);
    state.playbackPauseOffset = elapsed;
    stopAudioSource();
    state.isPlaying = false;
    // stopAudioSource 已 cancel rAF，但不会清除画布；这里手动绘制暂停态播放头
    setTimeDisplay(t('main.pausedTime', { time: formatTime(elapsed) }));
    drawPausedPlayheadAt(elapsed);
    setTransport(TRANSPORT.PAUSED);
  }
}

export function stopPlayback() {
  // 同 pausePlayback：停止即拆看门狗，避免停止后定时器永久空转。
  _teardownLoopWatchdog();
  // 合成中被取消 vs 播放中被停止，是两种语义，收尾不同：
  //   · 合成中取消：手上的音频可能只写了一半，必须丢弃，不能让下次 Play 复用。
  //   · 播放中停止：渲染结果已经完整，只是用户不想继续听。丢弃它会让下一次
  //     Play 重新跑一遍 encoder+diffusion+vocoder —— 这是"按了停止就得重推"的
  //     根因，长工程上代价是几十秒。
  const wasSynthesizing = state.isSynthesizing;
  // 作废在途的 playAll 会话：它的 finally 会按 isPlaying 重新派生传输条状态，
  // 若用户在"最后一步 startAudioPlayback 还挂着"时按了停止，旧代码会把刚复位
  // 成 IDLE 的界面又拽回 PAUSED（Play/Stop 亮着但什么都没在播）。
  _playGeneration += 1;
  // 立即关闭流式 chunk 接收：监听器可能还没撤掉，旧会话的迟到 chunk 不能再
  // 启动播放或重置时间基准（播放头位置错误 + 重复播放的直接来源）。
  state.streamingFinished = true;
  // 同 pausePlayback：停止一定意味着本轮流式交付结束，复位不能依赖
  // streamingSources 已经建起来（首 chunk 未发声时按停止就是这种情况）。
  _streamingActive = false;
  _streamingVocalEndSec = 0;
  _streamingAccEndSec = 0;
  // 解除推理等待冻结（等待在途 suspend 落地后再 resume，避免冻结泄漏）
  if (_scheduler) _scheduler.deactivate();
  if (state.isSynthesizing) {
    state.synthesisCancelled = true;
    // 只在管线已就绪（确实在推理）时才通知主进程取消。
    // 模型加载（LOADING）阶段调 cancelSVSSynthesis 会落到主进程
    // "无活跃任务 → resetSvsPipeline()" 的分支，把正在初始化的 lazy 实例
    // 作废；下次播放要从头 _doInit()，表现为"取消一次，加载时间翻倍"。
    if (state.pipelineInitialized) {
      window.electronAPI.cancelSVSSynthesis().catch(() => {});
    }
    // 立即放开重入锁：否则 IDLE 下 Play 是可点的，但 playAll 的 guard 会
    // 静默 return，用户看到的是"点了没反应"。旧会话会在最近的检查点退出。
    state.isSynthesizing = false;
  }
  // 停止流式播放
  if (state.streamingSources && state.streamingSources.length > 0) {
    for (const src of state.streamingSources) {
      if (!src) continue;  // 已 onended 释放的中间 chunk 跳过
      safeCleanup('audioPlayback.src.stop', () => { src.onended = null; src.stop(); });
    }
    state.streamingSources = [];
  }
  if (_scheduler) _scheduler.deactivate();
  // 播放被中止：插件可能还挂着阻滞浮层（它的 end 事件依赖插件走完整条流程），
  // 这里兜底收掉，避免 UI 停在阻滞态。正常路径（无插件）是 no-op。
  clearPluginBlockingOverlay('playback-stopped');
  // 独占输出可能已被失败回退改成 useExclusiveMode=false，但仍有一路幽灵播放
  // 在响；停止必须无条件兜底，不能靠这个标志。
  stopExclusivePlayback();
  stopAudioSource();
  state.isPlaying = false;
  state.playbackPauseOffset = 0;
  // Stop = 用户主动回 0：播放头仍显示（画在 0 秒），视口以 0 为锚点重新跟随。
  // 用 drawPausedPlayheadAt(0) 替代原来的 stopPlayheadAnimation()->clearPlayheadLine()，
  // 后者会把播放头一并擦掉；这里 settle 在途动画后再重置锚点。
  settlePlayheadFollow();
  if (state.playheadRaf) {
    cancelAnimationFrame(state.playheadRaf);
    state.playheadRaf = null;
  }
  if (state.exclusivePlaybackRaf) {
    cancelAnimationFrame(state.exclusivePlaybackRaf);
    state.exclusivePlaybackRaf = null;
  }
  _lastSharedTickAt = 0;
  _lastExclusiveTickAt = 0;
  resetFollowAnchor();
  drawPausedPlayheadAt(0);
  // 只有"合成被取消"才丢弃渲染结果。播放中停止保留 currentAudioData /
  // currentAudioSignature / currentAudioBuffer：下次 Play 由
  // hasReusablePlaybackAudio() 用签名判断能否直接续播；输入改过签名就对不上，
  // 仍然会重新合成，不会播错音频。
  if (wasSynthesizing) {
    _pendingPreviewSignature = null;
    setPreviewStatus('idle');
    state.currentAudioData = null;
    state.currentAudioSignature = null;
    state.currentAudioBuffer = null;
    state.currentAudioChannels = null;
    state.trackSegments = [];
    state.trackSegmentsReady = false;
  }
  setTimeDisplay(formatTime(0));
  setTransport(TRANSPORT.IDLE);
  clearTransportStatus();
}

/**
 * 打开 / 新建工程时的播放状态复位（4.12）。
 *
 * 与 Stop 的区别：Stop 保留已渲染音频供下一次 Play 复用；切工程必须彻底丢弃
 * 旧工程的音频、分段、签名与增益表 —— 否则新工程按 Play 会用 hasReusablePlaybackAudio()
 * 命中旧签名、续播上一首歌的音频。位置严格复位到 0，播放头显示在 0 秒。
 */
export function resetPlaybackForProject() {
  _playGeneration++;
  _pendingPreviewSignature = null;
  setPreviewStatus('idle');
  // 无条件停掉所有输出（共享 source / 独占设备 / 流式 chunk / 伴奏）。
  state.streamingFinished = true;
  _streamingActive = false;
  if (_scheduler) _scheduler.deactivate();
  if (state.streamingSources && state.streamingSources.length > 0) {
    for (const src of state.streamingSources) {
      if (!src) continue;
      safeCleanup('audioPlayback.projectReset.src.stop', () => { src.onended = null; src.stop(); });
    }
    state.streamingSources = [];
  }
  stopExclusivePlayback();
  stopAudioSource();
  if (state.playheadRaf) {
    cancelAnimationFrame(state.playheadRaf);
    state.playheadRaf = null;
  }
  if (state.exclusivePlaybackRaf) {
    cancelAnimationFrame(state.exclusivePlaybackRaf);
    state.exclusivePlaybackRaf = null;
  }
  _lastSharedTickAt = 0;
  _lastExclusiveTickAt = 0;
  settlePlayheadFollow();

  state.isPlaying = false;
  state.isSynthesizing = false;
  state.synthesisCancelled = false;
  state.playbackPauseOffset = 0;
  state.currentAudioData = null;
  state.currentAudioChannels = null;
  state.currentAudioBuffer = null;
  state.currentAudioSignature = null;
  state.trackSegments = [];
  state.trackSegmentsReady = false;
  // 播放 buffer 缓存按源数组引用做键，旧工程的条目本就不可能再被命中；
  // 这里主动丢掉只是为了及早把它们占的内存还给系统（一首歌可能是上百 MB）。
  _clearPlaybackBufferCache();
  // 预处理缓存同理：键里含 bpm / id / 内容，跨工程不会再命中，但 128 条满载
  // 约 21MB，且条目里是旧工程的音符对象与 F0/mel 数组 —— 一并释放。
  clearFragmentPrepCache();

  // 视口以 0 为锚点复位，播放头显示在 0 秒。
  resetFollowAnchor();
  drawPausedPlayheadAt(0);
  setTimeDisplay(formatTime(0));
  setTransport(TRANSPORT.IDLE);
  clearTransportStatus();
}

// 工程被装载（打开 / 新建 / 插件导入）时统一复位播放状态。
// 走 PROJECT_APPLIED_EVENT 而非让 projectManager 直接 import 本模块 ——
// 后者会与 timelineRenderer → projectManager 形成 ESM 循环依赖。
// 该事件在 applyProjectDocument 与"新建工程"两条路径都会广播。
if (typeof document !== 'undefined') {
  document.addEventListener(PROJECT_EDITED_EVENT, refreshPreviewForInputs);
  document.addEventListener(PROJECT_APPLIED_EVENT, () => {
    try { resetPlaybackForProject(); } catch (err) {
      console.warn('[Audio] Failed to reset playback on project load:', err && err.message);
    }
  });
}

/**
 * 主动重新合成（对应 Synthesizer V 的 AI Retake）。
 *
 * 与 stopPlayback 的区别：停止只停播放、保留已渲染结果；本函数明确要求
 * "丢掉这份结果，用同样的输入再跑一遍"。用途是同一份标注在不同随机噪声下
 * 会得到略有差异的演唱，用户想换一版时不必改任何参数。
 *
 * 实现上给缓存键注入一次性 nonce：主进程的 mel 缓存与渲染层的播放签名都会
 * 因此失配，从而强制走完整推理。nonce 常驻到下一次 retake，所以连续 Play
 * 不会每次都重推。
 */
export function resynthesizePlayback() {
  // 先停：正在播放时直接重推会让新旧两条音轨叠在一起；正在合成时这里等价于
  // 取消当前那轮，再从同一份输入重新跑一遍。
  stopPlayback();
  state.currentAudioSignature = null;
  state.currentAudioBuffer = null;
  state.currentAudioData = null;
  _retakeNonce = Date.now();
  return playAll();
}

/**
 * 实时跳转到新的播放位置（不重新合成）。
 * 复用已缓存的 state.currentAudioData，从 newOffset 开始播放。
 * 播放中拖拽 playhead 时调用，避免重新合成的延迟。
 *
 * 如果未在播放，仅更新 playbackPauseOffset 和暂停态播放头视觉，
 * 等用户点击 Play 时从该位置开始。
 */
export async function seekPlayback(newOffset) {
  const duration = getPlaybackContentEndSeconds();
  const margin = duration > 0.1 ? 0.05 : duration * 0.5;
  const clamped = duration > 0
    ? Math.max(0, Math.min(duration - margin, newOffset))
    : Math.max(0, newOffset);

  // 边界算完之后立刻丢掉流式前沿（同 pausePlayback）：拖播放头意味着放弃本轮流式
  // 交付，残留 _streamingActive=true 会让后续 seek 一直沿用这一轮的末端。
  _streamingActive = false;
  _streamingVocalEndSec = 0;
  _streamingAccEndSec = 0;

  // 流式播放中拖拽 playhead：停止流式播放，记录位置。
  // 合成仍在后台进行，完成后 state.currentAudioData 会被设置，用户可从该位置按 Play 继续播放。
  if (state.streamingSources && state.streamingSources.length > 0) {
    state.streamingFinished = true;
    for (const src of state.streamingSources) {
      if (!src) continue;  // 已 onended 释放的中间 chunk 跳过
      safeCleanup('audioPlayback.src.stop', () => { src.onended = null; src.stop(); });
    }
    state.streamingSources = [];
    state.isPlaying = false;
    if (_scheduler) _scheduler.deactivate();
    if (state.playheadRaf) {
      cancelAnimationFrame(state.playheadRaf);
      state.playheadRaf = null;
    }
    state.playbackPauseOffset = clamped;
    setTransport(TRANSPORT.PAUSED);
    drawPausedPlayheadAt(state.playbackPauseOffset);
    setTimeDisplay(formatTime(state.playbackPauseOffset));
    return;
  }

  const audioData = state.currentAudioData;
  if (!audioData || audioData.length === 0) {
    // 没有缓存的音频：仅记录用户选择的位置，等合成后从这里开始
    state.playbackPauseOffset = clamped;
    drawPausedPlayheadAt(state.playbackPauseOffset);
    setTimeDisplay(formatTime(state.playbackPauseOffset));
    return;
  }

  // 停止当前播放（保留 currentAudioData，不 null）
  // 独占输出无条件兜底（幂等）；共享模式再清 WebAudio 侧的 source 与伴奏。
  stopExclusivePlayback();
  if (!state.useExclusiveMode) {
    stopAudioSource();
  }
  state.isPlaying = false;

  // 设置新的起始位置
  state.playbackPauseOffset = clamped;

  // 从新位置重新启动播放
  if (state.currentAudioSignature) await playFromCursor();
  else await startAudioPlayback(clamped);
}

/**
 * 返回当前播放位置（秒）。
 * 播放中：根据 playbackStartTime 实时计算；
 * 未播放：返回 state.playbackPauseOffset（用户拖拽/暂停保留的位置）。
 * 用于事件处理器的 hit-test 与 tooltip 显示。
 */
export function getCurrentPlaybackSeconds() {
  const end = getPlaybackContentEndSeconds();
  const clampToContent = (position) => {
    const safe = Math.max(0, position);
    return end > 0 ? Math.min(safe, end) : safe;
  };
  if (state.isPlaying) {
    if (state.useExclusiveMode) {
      return clampToContent(Date.now() / 1000 - state.playbackStartTime);
    }
    if (state.audioContext) {
      // hit test / tooltip 用的是"用户看到并听到的位置"，与播放头同一基准。
      return clampToContent(getAudibleElapsedSec(state.audioContext, state.playbackStartTime));
    }
    return 0;
  }
  return clampToContent(state.playbackPauseOffset || 0);
}

export function stopAudioSource() {
  // 伴奏是独立 source，必须在这里一并停掉——否则暂停/停止后人声停了、
  // 伴奏还在响（它在播放期是独立调度的，不再隶属 currentAudioSource）。
  _clearAccompanimentNodes();
  // 增益表只在真正停止/重新起播时清空（修复 P1-1）：
  // startSharedPlayback 开头先调本函数清旧表，随后注册人声 gain、
  // 调度伴奏（不再清表）、applyAudibility 统一设初值。
  clearTrackGains();
  // 一轨一 source（4.5）：统一停止所有人声分片 source。
  for (const src of state.trackSources) {
    if (!src) continue;
    try {
      src.onended = null;
      src.stop();
    } catch (_e) {
    }
  }
  state.trackSources = [];
  if (state.currentAudioSource) {
    try {
      state.currentAudioSource.onended = null;
      state.currentAudioSource.stop();
    } catch (_e) {
    }
    state.currentAudioSource = null;
  }
  if (state.playheadRaf) {
    cancelAnimationFrame(state.playheadRaf);
    state.playheadRaf = null;
    _lastSharedTickAt = 0;
  }
}

export function startPlayheadAnimation() {
  _ensureLoopWatchdog();
  // 幂等保护：已有 rAF 循环在跑时不叠加启动。双循环会导致播放头重复绘制，
  // 且 stopPlayheadAnimation 只能取消 state.playheadRaf 存的最后一个 id，
  // 另一个循环永久泄漏（等待推理恢复路径可能命中此竞态）。
  // 判断"在跑"必须看活性而不是 id 非空：窗口最小化会留下一个永远不会执行
  // 的死 id，只认 id 会让此后每一次启动都被 short-circuit（见 LOOP_STALL_MS）。
  if (state.playheadRaf && _sharedLoopAlive(Date.now())) return;
  if (state.playheadRaf) {
    cancelAnimationFrame(state.playheadRaf);
    state.playheadRaf = null;
  }
  _ensureVisibilityHandler();
  // 起播/续播：清掉上一次会话残留的跟随动画；若播放头整个在视口外，第一帧就回填，
  // 否则用户会先听 3 秒"看不见的播放"才等到分页跟随生效。
  resetPlayheadFollow({ reveal: true });
  function updatePlayhead() {
    _sharedUpdateFn = updatePlayhead;
    if (!state.isPlaying) {
      // 必须把这个"已退出但 id 还留着"的句柄清掉：startPlayheadAnimation 的
      // 幂等保护只看 state.playheadRaf 是否非空，残留一个死 id 会让之后每一次
      // 启动都被 short-circuit —— 声音在放、播放头却一直不动。
      // （典型触发：流式播放中暂停 → 推理跑完 → 这里被 startPlayheadAnimation
      //   重新拉起 → 立刻因 !isPlaying 退出，句柄留在 state 上。）
      state.playheadRaf = null;
      return;
    }
    _lastSharedTickAt = Date.now();

    const context = getAudioContext();
    // 两个时钟域，不可混用（混用 = 补偿量重复计入，人声真的与时间轴错开）：
    //   renderedElapsed —— 渲染域位置：chunk 对齐、underrun 前沿、结束判定用。
    //   elapsed         —— 可听域位置：只有播放头与时间码用（见 audioOutputClock）。
    const renderedElapsed = context.currentTime - state.playbackStartTime;
    const elapsed = getAudibleElapsedSec(context, state.playbackStartTime);

    // 流式播放 buffer underrun 检测：
    // 当 playhead 到达已收到音频的最远位置（buffer 前沿）且推理尚未完成时，
    // 暂停 playhead 并显示"等待推理"，直到下一个 chunk 到达后自动恢复。
    // 这解决了"分段1播完但分段2未推理完"时 playhead 继续前进穿过静音区的问题。
    // 窗口最小化时 rAF 会被挂起，由 _ensureStreamingWatchdog 兜底检测。
    if (_enterStreamingWaitIfUnderrun(context, renderedElapsed)) return;

    // 自然播完的统一兜底：播放头越过"可播内容末尾"（人声分片末端、整段混音、
    // 伴奏 outro、流式前沿取最大）即收尾，否则 rAF 会持续在静音区前进。
    const duration = getPlaybackContentEndSeconds();
    if (duration > 0 && renderedElapsed >= duration) {
      // 流式会话必须走 _finishStreamingPlayback 收尾：它负责清分轨/伴奏增益表、
      // 丢弃 streamingSources、复位 _streaming* 前沿并停用 scheduler 看门狗。
      // 直接调 _finishNaturally 会把 _streamingActive 留在 true —— 而 _scheduler
      // 只在 _createScheduler() 里赋值、从不置 null，内容末尾只由该标志决定是否
      // 计入流式前沿。漏掉这一步的下一轮播放会把上一首的 bufferEndSec 当成末尾：
      // 表现为播放头走过末尾不收尾，或停在上一首歌的时长处。
      if (_streamingActive) {
        if (!state.streamingFinished) {
          for (const src of (state.streamingSources || [])) {
            if (!src) continue;
            safeCleanup('audioPlayback.src.stop', () => { src.onended = null; src.stop(); });
          }
          _finishStreamingPlayback();
        }
        return;
      }
      // 兜底判定自然结束：停末尾（不回 0），播放头保持可见。
      _finishNaturally(duration);
      return;
    }

    setTimeDisplay(formatTime(elapsed));
    // 分页跟随先改滚动、再画播放头：播放头的屏幕 x 是 (时间->x) - scrollX，
    // 顺序反了会让播放头比内容早一帧（快速分页时能看出一次"错位"）。
    tickPlayheadFollow(elapsed);
    drawPlayheadLine(elapsed);
    state.playheadRaf = requestAnimationFrame(updatePlayhead);
  }

  _sharedUpdateFn = updatePlayhead;
  state.playheadRaf = requestAnimationFrame(updatePlayhead);
}

export function stopPlayheadAnimation() {
  if (state.playheadRaf) {
    cancelAnimationFrame(state.playheadRaf);
    state.playheadRaf = null;
  }
  // 心跳清零：否则下一次起播的第一帧还没跑时，旧时间戳会被误判成"还在跑"
  // 而让看门狗跳过重启。
  _lastSharedTickAt = 0;
  // 播放结束/停止：把在途的分页动画落到终点。停在半程会让画面停在两页之间，
  // 看起来像"滚动卡住了"。
  settlePlayheadFollow();
  clearPlayheadLine();
}

export async function exportAll() {
  // 导出流程现在由导出对话框驱动：
  // 1. 打开对话框让用户配置精度/参数/输出位置
  // 2. 对话框保存设置后调用 runExportJob 执行合成
  // 3. 对话框负责显示进度、保存文件、打开导出位置
  const { openExportDialog } = await import('./exportDialog.js');
  await openExportDialog();
}

/**
 * 执行导出合成任务（由导出对话框调用）。
 * 遍历所有有音符的分片，逐个合成并混音，返回混音后的音频数据。
 *
 * @param {Object} opts - 导出选项
 * @param {number} opts.nSteps - 扩散步数
 * @param {number} opts.cfg - CFG 引导强度
 * @param {number} opts.cfgRescale - CFG Rescale 系数
 * @param {boolean} opts.autoShift - 是否启用 Auto Shift
 * @param {Function} [opts.onFragmentProgress] - 单分片推理进度回调 (progress: 0-100)
 * @param {Function} [opts.onOverallProgress] - 总体进度回调 (progress: 0-100)
 * @param {Function} [opts.onStatus] - 状态文本回调 (statusKey: string, params?: object)
 * @param {'mix'|'vocal'|'accompaniment'} [opts.scope='mix'] - 导出内容：
 *   `mix` 人声 + 伴奏；`vocal` 仅人声；`accompaniment` 仅伴奏（不跑推理）。
 * @returns {Promise<{mixedAudio: Float32Array, maxDuration: number, fragmentCount: number, scope: string}>}
 */
export async function runExportJob(opts) {
  const {
    nSteps,
    cfg,
    cfgRescale,
    sampler,
    autoShift,
    smartSegmentation,
    cfgScheduleMode: _cfgScheduleMode,
    cfgStrengthStart: _cfgStrengthStart,
    cfgScheduleKeyframes: _cfgScheduleKeyframes,
    dynamicThresholdEnabled: _dynamicThresholdEnabled,
    dynamicThresholdPercentile: _dynamicThresholdPercentile,
    onFragmentProgress,
    onOverallProgress,
    onStatus,
  } = opts;

  // 导出内容三选一。未知值一律按 `mix`（等价于改动前的唯一行为），
  // 这样 MCP/插件传入脏参数时退回最保守的"全都导"，不会静默丢伴奏。
  const scope = opts.scope === 'vocal' || opts.scope === 'accompaniment' ? opts.scope : 'mix';
  const wantVocal = scope !== 'accompaniment';
  const wantAccompaniment = scope !== 'vocal';

  const fragments = trackManager.getFragments();
  const accTracks = getAccompanimentTracks();
  if (fragments.length === 0 && accTracks.length === 0) {
    throw new Error(t('main.exportDialog.noFragments'));
  }

  const singers = trackManager.getSingers();
  const singerMap = new Map();
  singers.forEach(s => singerMap.set(s.id, s));
  const exportAudibility = computeAudibility(singers);
  // 与 playAll 一致：每个 fragment 用相对 notes（clippedNotes）
  // + 该 fragment 自己的 pitchCurve（buildFragmentPitchCurveF0），
  // 确保与分片编辑器播放/导出结果完全一致。
  // 「仅伴奏」根本不需要人声：这里直接清空候选集，下游循环自然一次都不跑，
  // 也就不必为此另开一条分支。
  const allFragments = (wantVocal ? fragments : [])
    .filter(f => {
      // Exclude fragments belonging to accompaniment tracks (no SVS synthesis)
      const singer = singerMap.get(f.singerId);
      if (singer && singer.type === 'accompaniment') return false;
      // 静音 / 独奏同样生效：导出的应当是"听到的"，不是"工程里全部的"。
      // 判定与 playAll、播放缓存签名共用 shared/trackAudibility.js。
      if (singer && !exportAudibility.audible(singer)) return false;
      return f.notes && f.notes.length > 0;
    })
    .sort((a, b) => a.startTime - b.startTime);

  if (allFragments.length === 0) {
    // 「仅伴奏」本来就没有人声，不该因为找不到可合成分片而拒绝；
    // 「混合」在只有伴奏轨时也允许导出（纯伴奏 WAV，历史行为）。
    const vocalOptional = scope === 'accompaniment' || (scope === 'mix' && accTracks.length > 0);
    if (!vocalOptional) {
      throw new Error(t('main.exportDialog.noNotes'));
    }
  }
  // 「仅伴奏」没有伴奏轨时必须报错 —— 否则会安静地写出一整段静音文件，
  // 用户要到播放时才发现导出"成功"了却没有内容。
  if (scope === 'accompaniment' && accTracks.length === 0) {
    throw new Error(t('main.exportDialog.noAccompaniment'));
  }

  if (onStatus) onStatus('progressPreparing');

  // 与 playAll 同一策略：全插件工程不初始化内置 pipeline。
  // 仅伴奏不跑推理，加载模型与音频设备都是白等。
  if (wantVocal) {
    if (!allFragmentsUsePluginBackend(allFragments, singerMap)) {
      await ensurePipelineInitialized();
    }
    await loadAudioSettings();
  }

  const totalFragments = allFragments.length;
  let audioResults = [];
  let maxDuration = 0;

  // 注册推理进度监听：转换为单分片进度
  let fragmentProgressCleanup = null;
  if (onFragmentProgress && totalFragments > 0) {
    try {
      fragmentProgressCleanup = window.electronAPI.onSVSProgress((progress) => {
        onFragmentProgress(progress);
        // 同时计算总体进度：(已完成分片数 + 当前分片进度) / 总分片数
        if (onOverallProgress) {
          const overall = ((audioResults.length + progress / 100) / totalFragments) * 100;
          onOverallProgress(Math.min(99, overall));
        }
      });
    } catch (_) {}
  }

  const exportBpm = normalizeBpm(state.project?.bpm);
  try {
    for (const fragment of allFragments) {
      const singer = singerMap.get(fragment.singerId);
      if (!singer) {
        // 跳过找不到歌手的分片，但仍计入进度
        if (onOverallProgress) {
          const overall = ((audioResults.length + 1) / totalFragments) * 100;
          onOverallProgress(Math.min(99, overall));
        }
        continue;
      }

      // clippedNotes：与分片编辑器 getClippedNotes 同一真源（F2/F3）。
      // 与主窗口播放共用同一份预处理（同一失效键）：导出常常紧跟着一次播放，
      // 输入没变时不必再逐帧求值一遍 F0 / 再采一遍 mel 载荷。
      const prepared = prepareFragmentForSynthesis(fragment, exportBpm);
      // 旧语义：曲线/载荷构建失败整轮导出失败，不降级。
      if (prepared.f0Error) throw prepared.f0Error;
      if (prepared.melError) throw prepared.melError;
      const clippedNotes = prepared.clippedNotes;
      if (clippedNotes.length === 0) continue;

      const volumeEnvelope = normalizeVolumeEnvelope(fragment.envelopes?.volume);
      const audioData = await window.electronAPI.synthesizeSVS({
        notes: clippedNotes,
        bpm: exportBpm,
        options: attachPluginBackend({
          refAudioWavBuffer: singer?.wavBuffer || null,
          refMidiNotes: singer?.midiNotes || null,
          refF0Data: singer?.f0Data || null,
          refSingerData: singer?.singerData || null,
          singerId: singer?.id || null,
          pitchCurveF0: prepared.pitchCurveF0,
          pitchControl: prepared.pitchMode,
          autoShift,
          smartSegmentation,
          nSteps,
          cfg,
          cfgRescale,
          sampler,
          cfgScheduleMode: opts.cfgScheduleMode,
          cfgStrengthStart: opts.cfgStrengthStart,
          cfgScheduleKeyframes: opts.cfgScheduleKeyframes,
          dynamicThresholdEnabled: opts.dynamicThresholdEnabled,
          dynamicThresholdPercentile: opts.dynamicThresholdPercentile,
          // qdrift 必须显式透传：exportDialog 已把 exportEnableQDrift 映射到 opts.qdrift，
          // 逐字段列举时遗漏会让「导出全部」静默丢失 Q-Drift 校正。
          // 这里不展开 ...opts，避免把 onFragmentProgress/onOverallProgress/onStatus
          // 等函数字段经 IPC 传给推理层（不可结构化克隆）。
          qdrift: opts.qdrift === true,
          // 统一分块引擎：导出与预览同一套切分判据（乐句/音符起点吸附 + 上文条件续接），
          // 块更大（1500 帧 = 30 s）以质量优先；导出不做首块缩短。
          diffStepChunk: true,
          diffStepChunkFrames: 1500,
          diffStepOverlapFrames: 50,
          diffStepFirstChunkFrames: 0,
          diffStepContextMaxFrames: 100,
          // 频谱后处理（音色 → 频谱曲线）：必须与 playAll 的两处一致下发，
          // 否则「导出全部」会静默丢弃 specBlend / specSmoothT / specSmoothF，
          // 导出音频与主窗口播放、分片编辑器预览听感不一致。
          melPostprocess: prepared.melPostprocess,
        }, singer),
      });

      // padding 到 fragment 时长，并在前面填充 firstNoteOffsetSample 个零样本：
      // synthesizeSVS 返回的 audioData[0] 对应 filledNotes[0].start（首音符起点
      // 相对 fragment），而非 fragment 起点。前置零样本使 paddedAudio[0] 对齐到
      // fragment 起点，与下游 startSample = fragment.startTime→sample 的混音逻辑
      // 协作，最终将 audioData[0] 放置在首音符的全局位置，与 MIDI note 对齐。
      const expectedSamples = Math.ceil((fragment.duration / exportBpm) * 60 * SAMPLE_RATE);
      // F2：取 min(start) 而非首元素 —— 乱序时首元素可能不是最早的音符，
      // 会让整段音频被前置静音平移（实测乱序首元素 start=8 拍 → 偏移 4.00s）。
      const firstNoteOffsetSample = Math.floor((firstNoteStart(clippedNotes) / exportBpm) * 60 * SAMPLE_RATE);
      const requiredLength = Math.max(expectedSamples, firstNoteOffsetSample + audioData.length);
      const paddedAudio = new Float32Array(requiredLength);
      paddedAudio.set(audioData, firstNoteOffsetSample);
      applyVolumeEnvelopeInPlace(paddedAudio, volumeEnvelope, exportBpm, SAMPLE_RATE);
      audioResults.push({
        audioData: paddedAudio,
        startTimeBeat: fragment.startTime,
      });

      // 与 playAll 的 globalLastEnd 一致：结束位置 = 分片起点 + 相对时长，
      // 否则起点靠后的分片会被静默截断丢弃。
      const fragEndSec = ((fragment.startTime + fragment.duration) / exportBpm) * 60;
      if (fragEndSec > maxDuration) maxDuration = fragEndSec;

      // 完成一个分片后更新总体进度（onSVSProgress 只在推理过程中触发，
      // 这里补充分片完成后的进度跃迁）
      if (onOverallProgress) {
        const overall = (audioResults.length / totalFragments) * 100;
        onOverallProgress(Math.min(99, overall));
      }
    }
  } finally {
    if (fragmentProgressCleanup) {
      safeCleanup('audioPlayback.fragmentProgressCleanup', fragmentProgressCleanup);
      fragmentProgressCleanup = null;
    }
  }

  if (onStatus) onStatus('progressEncoding');

  // 伴奏长度只在真的要混伴奏时才算：仅人声导出若多出一段静音尾巴，
  // 用户会以为"导出把结尾截多了"。
  const accMaxSamples = wantAccompaniment ? getAccompanimentMaxEndSample(exportBpm) : 0;
  const totalSamples = Math.max(Math.ceil(maxDuration * SAMPLE_RATE), accMaxSamples);

  const mixedAudio = new Float32Array(totalSamples);

  for (const result of audioResults) {
    const startSample = Math.round((result.startTimeBeat / exportBpm * 60) * SAMPLE_RATE);
    const samplesToMix = result.audioData.length;

    for (let i = 0; i < samplesToMix; i++) {
      const targetIndex = startSample + i;
      if (targetIndex < totalSamples) {
        mixedAudio[targetIndex] += result.audioData[i];
      }
    }
  }

  // 第三参决定伴奏是否参与混音：仅人声时传 false，得到的是纯人声声道。
  const mixedChannels = _buildPlaybackChannels(mixedAudio, exportBpm, wantAccompaniment);
  const interleaved = new Float32Array(totalSamples * mixedChannels.length);
  for (let i = 0; i < totalSamples; i++) {
    for (let ch = 0; ch < mixedChannels.length; ch++) interleaved[i * mixedChannels.length + ch] = mixedChannels[ch][i];
  }

  if (onOverallProgress) onOverallProgress(100);

  return {
    mixedAudio: interleaved,
    numChannels: mixedChannels.length,
    // 成品时长按实际样本数反推：仅伴奏导出时没有任何分片，
    // 沿用「最后一个分片的结束秒数」会返回 0。
    maxDuration: totalSamples / SAMPLE_RATE,
    fragmentCount: audioResults.length,
    accompanimentCount: accTracks.length,
    scope,
  };
}
