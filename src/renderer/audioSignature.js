/**
 * 播放缓存签名 —— 判断「手上这份 currentAudioData 还能不能播」。
 *
 * 为什么需要它：主窗口只有 `state.currentAudioData` 一个字段，按下 Play 时
 * 只要它非空就 `startAudioPlayback()` 直接续播，完全不校验这份音频是用什么
 * 输入算出来的。于是任何「改了输入但没有重新合成」的操作，都会让用户听到
 * 改动之前的旧声音：
 *   · 把分片拖到另一个歌手轨道 —— 旧歌手的音色继续响；
 *   · 改了音符 / 歌词 / 音高曲线 —— 声音不变；
 *   · 换了歌手的音色文件 —— 同上。
 * 主进程的合成缓存键（audioSegmentation.computeSynthCacheKey）本来就带
 * singerId 等字段，命中与否的判断是对的；问题在于渲染层根本没有走到那一步。
 *
 * 设计取舍：
 *   · **放在哈希对比上，而不是逐个改动点调 invalidate**。改动点遍布拖拽、
 *     撤销/重做、分片编辑器 IPC、插件后端切换、设置面板…… 漏一处就是一个
 *     静默 bug。签名是"输入的函数"，新增编辑路径不需要任何人记得登记。
 *   · **只覆盖真正影响人声音频的输入**。伴奏是独立 source + 独立增益
 *     （见 audioPlayback 的 _buildPlaybackChannels(vocalMono, bpm, false)），
 *     改伴奏音量/起始位置不影响人声 buffer，因此不进签名 —— 否则导一次伴奏
 *     就要把整首重推一遍。
 *   · **Mute/Solo 不进签名**：M/S 是播放期的实时增益（见 renderer/trackGainMixer.js），
 *     不是合成输入；所有非伴奏、有音符的分片都参与合成并进签名，静音轨也会预渲染。
 *     把 M/S 算进签名会导致每次点 M/S 都要重推整首 —— 直接违背"按下即生效"的需求。
 *   · **纯函数**：不读全局 state、不碰 DOM，便于单测锁住字段覆盖。
 *
 * 性能取舍（为什么要记忆化、为什么敢记忆化）：
 * 每次求签名都要逐分片做一遍全量 F0 逐帧求值 + mel 载荷构建，而同一批输入在
 * 按一次 Play 的过程里会被算三遍（"能不能续播"的判定 → playAll 记下本轮签名
 * → 真正下发给管线的载荷）。这些都只是输入的纯函数，所以用「完整输入串 → 结果」
 * 的单向记忆化摊掉重复部分；键包含每一个进计算的字段（见 prepareFragmentForSynthesis），
 * 只要有一个字段变了键就必然不同，因此不可能出现"改了却播旧音频"。
 * 详细取舍写在 prepareFragmentForSynthesis 上方。
 *
 * 字段覆盖对照（任一变化都必须改变签名）：
 *   分片：id / singerId / startTime / duration / 音符内容 / 音高模式 /
 *         音高曲线 F0 / 频谱后处理载荷 / 分片音量包络
 *   歌手：后端（内置 or 插件 + 参数）/ 参考音频字节 / 参考 MIDI / 参考 F0
 *   全局：bpm / 自动变调 / 扩散步数与引导强度 / 分块参数 / CFG 调度 /
 *         动态阈值
 */

import { hashNumberArray, hashString } from '../shared/hashSignature.js';
import { computePromptCondSignature } from '../shared/promptCondSignature.js';
import { computeActiveClippedNotes } from '../shared/activeNotes.js';
import { normalizeVolumeEnvelope } from '../shared/volumeEnvelope.js';
import { buildMelPostprocessPayload, hasF0PostprocessEffect } from '../shared/postprocessCurves.js';
import { fragmentPitchMode } from '../shared/pitchControl.js';
import { buildFragmentPitchCurveF0 } from './f0Utils.js';
import { SAMPLE_RATE, SVS_HOP_SIZE } from './constants.js';

/** JSON 序列化兜底：后端参数是插件自定义域，可能有循环引用。 */
const UNSERIALIZABLE = '[unserializable]';

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch (_e) {
    return UNSERIALIZABLE;
  }
}

/**
 * 参考音频字节的哈希。输入可能是 ArrayBuffer、TypedArray 或 null。
 * 与主进程一致地走 FNV 采样（>2000 元素按步长抽样 + 补尾部），
 * 因此换一份同长度、同格式的参考音频不会再被判成"没变"。
 */
function hashBuffer(buf) {
  if (!buf) return 0;
  if (buf instanceof ArrayBuffer) return hashNumberArray(new Uint8Array(buf));
  if (ArrayBuffer.isView(buf)) return hashNumberArray(buf);
  if (Array.isArray(buf)) return hashNumberArray(buf);
  return 0;
}

/**
 * 单个音符的拼串 —— 覆盖所有会改变合成结果的字段。
 *
 * 字段之间用 `|` 分隔，避免"歌词里带数字"这类歧义拼串把两个不同序列折成
 * 同一个串。抽成函数是因为它现在有两个读者：签名哈希（hashNotes）与预处理
 * 缓存的失效键（noteFingerprint）。两者必须逐字符一致，否则缓存会把"键没变
 * 但输入已变"的两份数据当成同一份。
 */
function noteSerialization(n) {
  let s = `${n.lyric || ''}|${n.pitch}|${n.start}|${n.duration}`
    + `|${n.isSlur ? 1 : 0}|${n.isContinuation ? 1 : 0}|t${n.noteType || 0}`;
  // 音素时长/偏移与音量点直接改写 mel 的帧分配
  if (n.phonemeAdjustments) {
    for (const adj of n.phonemeAdjustments) {
      s += `|dr:${adj.durationRatio}|or:${adj.offsetRatio || 0}`;
      if (adj.volumePoints) {
        for (const vp of adj.volumePoints) s += `:${vp.t}:${vp.v}`;
      }
    }
  }
  // 颤音改变 F0
  if (n.vibrato && n.vibrato.enabled) {
    s += `|vib:${n.vibrato.depth}:${n.vibrato.rate}:${n.vibrato.start}:${n.vibrato.length}:${n.vibrato.fadeIn}`;
  }
  return s;
}

/**
 * 音符序列哈希 —— 覆盖所有会改变合成结果的字段（逐 note 拼串后滚动哈希）。
 *
 * @param {Array} notes
 * @returns {number}
 */
export function hashNotes(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return 0;
  let h = 0;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n) continue;
    h = hashString(noteSerialization(n), h);
  }
  return h;
}

/**
 * 音符序列的「精确串 + 滚动哈希」。
 *
 * 两者必须同出一源，但**不能互相替代**：哈希是签名的一部分（格式沿用历史，
 * 不能改），精确串是缓存的失效键。用 32 位哈希当失效键会留下碰撞窗口 ——
 * 一旦命中，用户改完音符听到的还是上一版音频，正是本模块要根治的那类静默 bug。
 *
 * 精确串里额外带上 note.id：参与合成的是 computeActiveClippedNotes 过滤后的
 * 集合，而"未激活"是按 id 判定的 —— 只有 id 变化时过滤结果才可能变化。
 */
function noteFingerprint(notes) {
  const list = Array.isArray(notes) ? notes : [];
  let h = 0;
  let count = 0;
  const parts = [];
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (!n) continue;
    const s = noteSerialization(n);
    h = hashString(s, h);
    parts.push(`${s}\u0001${n.id === undefined ? '' : n.id}`);
    count++;
  }
  return { text: parts.join('\u0002'), hash: h, count };
}

/**
 * 歌手的音色身份 —— 换人、换后端、换参考音频都必须改变它。
 *
 * singerId 本身不足以表达"同一条轨道换了音色文件"：编辑歌手时 id 不变，
 * 只有 wavBuffer / backend 变。
 */
export function singerVoiceSignature(singer) {
  if (!singer) return 'nos';
  const backend = singer.backend && typeof singer.backend === 'object'
    ? singer.backend
    : { type: 'sxs' };
  // params 是插件自定义域，键序不稳定会让签名抖动 —— 按键名排序后序列化
  let paramsKey = '';
  if (backend.params && typeof backend.params === 'object') {
    const sorted = {};
    for (const k of Object.keys(backend.params).sort()) sorted[k] = backend.params[k];
    paramsKey = safeJson(sorted);
  }
  const backendKey = [
    backend.type || 'sxs',
    backend.pluginId || '',
    backend.kindId || '',
    backend.voiceId || '',
    paramsKey,
  ].join(':');
  return [
    singer.id || 'noid',
    backendKey,
    hashBuffer(singer.wavBuffer),
    hashNotes(singer.midiNotes),
    hashBuffer(singer.f0Data),
    // prompt cond 还依赖 singerData 的歌词/F0/trimOffset；与主进程缓存键共用
    // 同一签名实现，避免任一份标注变化后仍复用旧播放缓存。
    computePromptCondSignature(singer.singerData, singer.midiNotes, singer.f0Data, undefined),
  ].join('/');
}

// ==================== 每分片预处理（签名与下发载荷共用） ====================

/**
 * 单个分片「真正喂给管线的那批输入」—— 签名与合成载荷共用同一份结果。
 *
 * 为什么必须共用：签名要回答"这份音频是用哪些输入算出来的"，而它算的恰好
 * 就是管线实际吃进去的三样东西（参与合成的音符、F0 曲线、频谱后处理载荷）。
 * 两处各算一遍不只是两次全量求值 —— 一旦哪边多/少一个过滤条件，签名就会与
 * 实际下发内容脱钩。F2/F3 已经为此踩过一次坑（主窗口不过滤未激活音符，
 * 编辑器过滤），所以这里沿用那份注释的约定：**只有一条构造路径**。
 *
 * 不是放进 audioPlayback 的原因：播放/导出/签名三处都要它，而 audioSignature
 * 是三者共同依赖的最底层模块（audioPlayback 已经反过来 import 它）。
 *
 * 返回字段：
 *   · clippedNotes   —— 与分片编辑器同一真源的参与合成音符集合
 *   · notesHash      —— 进签名的音符哈希
 *   · pitchMode      —— 音高来源（进签名 + 下发 pitchControl）
 *   · pitchCurveF0   —— 下发 pitchCurveF0；null 表示管线走原生 F0
 *   · f0Hash         —— 进签名；-1 表示求值抛错（见下）
 *   · melPostprocess —— 下发 melPostprocess；null 表示未启用
 *   · ppKey          —— 进签名；'err' 表示构建抛错
 *   · f0Error / melError —— 捕获的异常，由调用方按各自旧语义决定抛出还是降级
 */
export function createFragmentPrep(fragment, bpm) {
  // 防御性兜底：分片缺失时按"没有音符/没有曲线"处理，而不是抛 TypeError ——
  // 本函数现在是播放/导出/签名三处共用的入口，谁传进来都得有一份结果。
  const frag = fragment || {};
  const notes = computeActiveClippedNotes(fragment, frag.notes || []);
  const notesHash = hashNotes(notes);
  const pitchMode = fragmentPitchMode(fragment, hasF0PostprocessEffect);

  let pitchCurveF0 = null;
  let f0Hash = 0;
  let f0Error = null;
  if (notes.length > 0) {
    // 曲线求值失败不能让播放卡住：签名退化成 -1 只会导致多推一次。
    // 异常先扣下来而不是就地吞掉 —— 合成路径的旧语义是直接抛（playAll 报
    // "合成失败"），签名路径的旧语义是降级；两条都不能变。
    try {
      pitchCurveF0 = buildFragmentPitchCurveF0(fragment, notes, bpm);
      f0Hash = pitchCurveF0 ? hashNumberArray(pitchCurveF0) : 0;
    } catch (err) {
      f0Error = err;
      f0Hash = -1;
      pitchCurveF0 = null;
    }
  }

  // 频谱后处理（音色曲线）只改 vocoder 的输入 mel，不改 F0，
  // 因此必须单独进签名，否则改音色后播的还是老音频。
  let melPostprocess = null;
  let melError = null;
  let ppKey = 'off';
  try {
    melPostprocess = buildMelPostprocessPayload(
      frag.postprocess || null,
      notes,
      bpm,
      SAMPLE_RATE,
      SVS_HOP_SIZE,
    );
    if (melPostprocess) {
      const mp = melPostprocess;
      ppKey = [
        mp.frames || 0,
        Number.isFinite(Number(mp.startBeat)) ? Number(mp.startBeat).toFixed(4) : 'x',
        Number(mp.bpm) || 'x',
        hashNumberArray(mp.sigmaT || []),
        hashNumberArray(mp.sigmaF || []),
        hashNumberArray(mp.blend || []),
        hashNumberArray(mp.boundaries || []),
      ].join(':');
    }
  } catch (err) {
    melError = err;
    melPostprocess = null;
    ppKey = 'err';
  }

  return {
    clippedNotes: notes,
    notesHash,
    pitchMode,
    pitchCurveF0,
    f0Hash,
    f0Error,
    melPostprocess,
    melError,
    ppKey,
  };
}

/**
 * 预处理记忆化 —— 键是**完整输入串**，值是上面那批昂贵结果。
 *
 * 省掉的计算：每个分片一次全量 F0 逐帧求值（3 分钟分片 ≈ 9000 帧）+ 3 条
 * Float32Array 逐帧采样 + 未激活判定/裁剪/排序。三分钟的工程单遍就是几十
 * 毫秒到上百毫秒，而且它发生在"按 Play 到出声"这一段里，用户直接感知得到。
 *
 * 调用次数：本改动前，按一次 Play 会把同一批输入算 **3 遍**（
 * hasReusablePlaybackAudio 的签名 → playAll 里的 mySignature → 真正下发前的
 * 载荷构建）；现在这些输入只算 1 遍，后两次命中缓存。
 *
 * 失效键（全部输入，任一变化都换键，所以不可能命中旧结果）：
 *   · bpm —— F0 逐帧求值把拍换算成帧，mel 载荷的帧数也按它算；
 *   · fragment.duration —— 音符裁剪边界 + F0 时长上限；
 *   · fragment.id / singerId —— F0 抖动/颤音的 seedSalt（同度叠唱靠它错相位）；
 *   · fragment.pitchMode + pitchCurve + postprocess 的**完整 JSON** ——
 *     音高来源判定、曲线求值、后处理参数的全部输入；
 *   · 全部音符的**完整拼串**（含 id）—— 见 noteFingerprint，不用哈希。
 *
 * 为什么不能按对象/数组引用做键：notes 数组、pitchCurve、postprocess 都可能
 * 被原地修改（编辑器的拖拽、撤销、滑音绘制都是原地改），引用不变而内容已变。
 * 反过来，内容没变而引用变了（撤销/重做常重建对象）时精确串仍然相同、命中
 * 照样成立 —— 这正是它比引用更该当键的地方。
 *
 * 为什么复用结果安全：条目里的数组只被 IPC 结构化克隆读一遍（跨进程是拷贝），
 * 渲染侧没有任何人原地改写它们 —— computeActiveClippedNotes 的约定也是
 * "调用方不要原地改"。谁要改，就重新算一遍。
 */
const PREP_CACHE_MAX_ENTRIES = 128;
/** @type {Map<string, object>} 失效键 → 预处理结果（按插入序做 LRU） */
const _prepCache = new Map();
let _prepCacheHits = 0;
let _prepCacheMisses = 0;

/**
 * 分片预处理的失效键；返回 null 表示这份输入序列化不了（循环引用等），
 * 此时一律不缓存 —— 宁可少省一次，也不能拿一个不完整的键去命中。
 */
function _fragmentPrepKey(fragment, bpm) {
  const f = fragment || {};
  const pcJson = safeJson(f.pitchCurve);
  const ppJson = safeJson(f.postprocess);
  if (pcJson === UNSERIALIZABLE || ppJson === UNSERIALIZABLE) return null;
  const fp = noteFingerprint(f.notes);
  return [
    bpm,
    f.duration === undefined ? '' : f.duration,
    f.id === undefined ? '' : f.id,
    f.singerId === undefined ? '' : f.singerId,
    f.pitchMode === undefined ? '' : f.pitchMode,
    fp.count,
    fp.text,
    pcJson === undefined ? 'null' : pcJson,
    ppJson === undefined ? 'null' : ppJson,
  ].join('\u0003');
}

/**
 * 取（或算）一个分片的预处理结果。
 *
 * @param {object} fragment
 * @param {number} bpm 已归一化的工程 BPM
 * @returns {object} 见 createFragmentPrep
 */
export function prepareFragmentForSynthesis(fragment, bpm) {
  const key = _fragmentPrepKey(fragment, bpm);
  if (key !== null) {
    const hit = _prepCache.get(key);
    if (hit) {
      _prepCacheHits++;
      // LRU：命中即刷新次序，避免一整首里最热的那几个分片被后来的挤掉
      _prepCache.delete(key);
      _prepCache.set(key, hit);
      // 返回浅拷贝：字段被调用方改写（如 prepared.melPostprocess = null）
      // 时不会污染缓存条目。数组仍是共享的，调用方约定只读（IPC 会克隆）。
      return { ...hit };
    }
  }
  const prepared = createFragmentPrep(fragment, bpm);
  _prepCacheMisses++;
  if (key !== null) {
    // 冻结条目对象本身：即使有调用方改字段，也会在开发期直接暴露，
    // 而不是把脏值留给下一次播放。
    _prepCache.set(key, Object.freeze(prepared));
    while (_prepCache.size > PREP_CACHE_MAX_ENTRIES) {
      _prepCache.delete(_prepCache.keys().next().value);
    }
  }
  return prepared;
}

/** 诊断/测试用：预处理缓存命中情况。 */
export function getFragmentPrepCacheStats() {
  return { hits: _prepCacheHits, misses: _prepCacheMisses, size: _prepCache.size };
}

/**
 * 丢掉全部预处理缓存（换工程 / 关工程时调）。
 *
 * 为什么必须清：条目里存的是**旧工程**的音符对象与 F0/mel 数组，满载（128 条 ×
 * 约 168KB）就是 ~21MB 常驻；跨工程留着一次也不会再命中（键里含 bpm/id/内容），
 * 却会把旧工程的数据吊在内存里。与 _clearPlaybackBufferCache 同一时机清理。
 */
export function clearFragmentPrepCache() {
  _prepCache.clear();
  _prepCacheHits = 0;
  _prepCacheMisses = 0;
}

/**
 * 单个分片的签名。
 *
 * 音符取 `computeActiveClippedNotes` 的结果 —— 与真正下发给管线的音符集合
 * 完全一致（未激活的重叠音符、超出分片时长的尾部都不参与合成，改动它们
 * 不该触发重推）。
 *
 * @param {object} fragment
 * @param {object|null} singer 所属轨道（用于音色身份）
 * @param {number} bpm
 * @param {Map<object,string>|null} [voiceCache] 同一次同步计算内的音色身份复用
 *   （同一条轨道上的多个分片此前会各算一遍 singerVoiceSignature，而它要哈希
 *   参考音频/MIDI/F0；一次同步调用期间这些对象不可能被改，所以按对象引用缓存
 *   是安全的。跨调用不能复用它 —— 那时对象可能已被原地改写。）
 * @returns {string}
 */
export function computeFragmentSignature(fragment, singer, bpm, voiceCache = null) {
  if (!fragment) return 'nofrag';
  const prepared = prepareFragmentForSynthesis(fragment, bpm);
  const notes = prepared.clippedNotes;

  // score 模式不产出曲线：旧实现在这里根本不去求值，因此即使曲线内容坏掉
  // 让求值抛错，签名也必须仍是 0（-1 只属于"求过且失败"）。
  const f0Hash = (notes.length > 0 && prepared.pitchMode !== 'score') ? prepared.f0Hash : 0;

  let singerVoice = 'nos';
  if (singer) {
    singerVoice = voiceCache ? voiceCache.get(singer) : undefined;
    if (singerVoice === undefined) {
      singerVoice = singerVoiceSignature(singer);
      if (voiceCache) voiceCache.set(singer, singerVoice);
    }
  }

  // VOL 只烘焙进播放音频，不影响音符、F0 或 mel 的预处理缓存。
  const volume = normalizeVolumeEnvelope(fragment.envelopes?.volume);
  const parts = [
    fragment.id || 'noid',
    singerVoice,
    fragment.startTime,
    fragment.duration,
    prepared.notesHash,
    prepared.pitchMode,
    f0Hash,
    prepared.ppKey,
  ];
  if (volume) parts.push(`vol:${JSON.stringify(volume.keyframes)}`);
  return parts.join('~');
}

/** 全局合成选项里会影响输出音频的字段（顺序固定，便于稳定对比）。 */
function optionsKey(autoShift, opts) {
  const o = opts || {};
  const keyframes = o.cfgScheduleKeyframes ? safeJson(o.cfgScheduleKeyframes) : '';
  return [
    autoShift ? 1 : 0,
    o.nSteps ?? '',
    o.cfg ?? '',
    o.cfgRescale ?? '',
    o.diffStepChunk ? 1 : 0,
    o.diffStepChunkFrames ?? '',
    o.diffStepOverlapFrames ?? '',
    o.cfgScheduleMode ?? '',
    o.cfgStrengthStart ?? '',
    keyframes,
    o.dynamicThresholdEnabled ? 1 : 0,
    o.dynamicThresholdPercentile ?? '',
    // 模型精度：切换 fp32/fp16/int8 用的是另一套权重，同一分片的输出音频
    // 量化误差不同。不纳入签名会让"切了精度再按播放"继续播上一精度的音频。
    o.modelPrecision ?? '',
  ].join(',');
}

/**
 * 整首工程的播放签名。
 *
 * 分片按 (startTime, id) 排序后再拼接，使签名与数组顺序无关 —— trackManager
 * 内部顺序变化（新增/删除其它轨道）不该被误判成"内容变了"。
 *
 * @param {object} input
 * @param {Array} input.fragments 全部轨道上的分片
 * @param {Array|Map} input.singers 轨道列表（或 id→轨道 的 Map）
 * @param {number} input.bpm
 * @param {boolean} [input.autoShift]
 * @param {object} [input.inferenceOpts] getPreviewInferenceOptions() 的返回值
 * @returns {string}
 */
export function computeProjectSignature({ fragments, singers, bpm, autoShift = false, inferenceOpts = null }) {
  const singerMap = singers instanceof Map
    ? singers
    : new Map((singers || []).map((s) => [s.id, s]));

  // 伴奏轨不参与人声合成：跳过（见文件头「只覆盖真正影响人声音频的输入」）。
  // 静音 / 独奏**不**在这里过滤：M/S 是播放期实时增益，所有非伴奏、有音符的分片
  // 都参与合成并进签名。这样点 M/S 不改签名 → 不重推，声音靠 GainNode 立即变化。
  const list = (fragments || [])
    .filter((f) => f && f.notes && f.notes.length > 0)
    .filter((f) => singerMap.get(f.singerId)?.type !== 'accompaniment')
    .toSorted((a, b) => (a.startTime - b.startTime) || String(a.id).localeCompare(String(b.id)));

  const parts = [String(bpm), optionsKey(autoShift, inferenceOpts)];
  // 同一条轨道上的多个分片共用一个音色身份：singerVoiceSignature 要哈希参考
  // 音频/MIDI/F0，而它只取决于轨道、不取决于分片。这里的作用域是**一次同步
  // 调用**，期间不可能有人原地改写轨道数据，因此按对象引用复用是安全的。
  const voiceCache = new Map();
  for (const f of list) {
    parts.push(computeFragmentSignature(f, singerMap.get(f.singerId) || null, bpm, voiceCache));
  }
  return parts.join('|');
}
