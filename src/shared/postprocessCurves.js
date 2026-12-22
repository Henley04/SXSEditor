/**
 * 音色 / 后处理曲线的**纯**采样与载荷构建。
 *
 * 这里不读任何全局 state：postprocess 状态对象 `{ defaults, curves }` 一律由
 * 调用方传入。两条消费路径共用同一套数学：
 *   - 分片编辑器（fragmentEditor/postprocessAccess.js 读编辑器 state 后委托到这里）
 *   - 主窗口播放/导出（renderer/audioPlayback.js 直接传 fragment.postprocess）
 *
 * 依赖的两个模块（postprocessParams / automationCurve）都是无 DOM、无 state 的
 * 纯叶子模块，因此本模块可以安全进入主窗口渲染包。ESM 源码：渲染进程走 webpack
 * import，主进程 / 单测 / 探针脚本经 @babel/register 转成 CJS 后 require ——
 * 导出形式（具名 export）不能改，否则主进程侧拿不到。
 *
 * 时间轴约定（与推理管线一致）：
 *   - F0 数组第 i 帧对应分片内绝对时间 i·hop/采样率（第 0 帧 = 分片起点，拍 0）。
 *   - mel 载荷第 i 帧对应**第一个音符起点**（startBeat）+ i·hop/采样率；
 *     载荷同时携带 startBeat / bpm，管线用 computeMelFrameOffset 把任何
 *     re-base 路径（多段 / 多 region / 单音符 padding）换算回真实时间。
 *
 * 记忆化（见文件末尾「曲线缓存」一节）：本模块的调用方全在热路径上（每次播放
 * 签名 / 流式播放的每个分片每轮 / 分片编辑器 400ms 自动推理轮询），同一份未变
 * 的曲线会被重复采样几十次，因此 buildCurveCaches 与 buildMelPostprocessPayload
 * 各有一层「便宜指纹 + 昂贵结果」的固定槽位缓存。缓存只影响耗时与内存占用，
 * 不改变任何返回值。
 */

import {
  POSTPROCESS_PARAM_LIST,
  clampParamValue,
  isParamActive,
  quantizeParamValue,
} from '../fragmentEditor/postprocessParams.js';
import {
  sortAnchors,
  buildEffectiveValues,
  evalSortedCurve,
  snapshotAnchors,
} from '../fragmentEditor/automationCurve.js';

// ---------------------------------------------------------------------------
// 曲线缓存
//
// 为什么需要：buildCurveCaches 每次调用都要把 7 条曲线的全部关键帧重排序
// （O(n log n)）并重建 eff 数组，随后逐帧采样（O(frames)）。调用方 renderer/
// audioSignature.js（每次播放签名）、renderer/audioPlayback.js（流式 / 顺序 /
// 导出三条路径，每个分片每轮一次）、fragmentEditor（400ms 自动推理轮询）都
// 反复传同一份 state —— 曲线一个字都没变，排序与采样却每轮重做。
//
// 为什么不能用对象引用做键：编辑器拖拽锚点走的是**原地修改**（eventHandlers.js
// 直接写 envelope.keyframes[i].time/value），curves 对象、keyframes 数组乃至锚点
// 对象的身份全都不变，内容却变了；音符同理（拖拽改 start/duration）。引用做键
// 会把改过的曲线当成没变，直接产出错误音频。所以用两层：
//   ① 便宜指纹：O(锚点数) 的纯整数散列（无字符串拼接、无排序），覆盖该次计算
//      读到的每一个字段；
//   ② 昂贵结果：排序锚点 + eff 数值（每参数 O(n)），以及整个 mel 载荷
//      （3 条 Float32Array，O(frames)）。
// 指纹不同 → 必然重算；指纹相同 → 输入逐位相同 → 结果逐位相同（挡不住的只剩
// 64 位散列碰撞，概率 ~1e-19，见 newFingerprint 的双累加器）。
//
// 内存上限：两条缓存都是**固定槽位 LRU**（不是无界 Map），且超过锚点数上限的
// 曲线根本不进缓存 —— 后处理曲线是手绘的几十个锚点，量级天然可控；万一有人把
// 上万锚点的数据（例如误用 F0 曲线）塞进来，也不会常驻几十 MB。
// ---------------------------------------------------------------------------

/** 曲线缓存槽位数：够覆盖「编辑器 state + 播放中的若干分片」来回切而不互相踢掉。 */
const CURVE_CACHE_SLOTS = 4;
/**
 * 单条 state 的锚点总数上限（超过则不缓存）。
 *
 * 算一下最坏情况：4 槽 × 7 参数 × 上限锚点 × (排序指针 8B + eff 8B) —— 上限 5000
 * 时约 2.2 MB；后处理曲线是手绘的几十个锚点，实际占用远低于此。超过上限只退回
 * "每次重算"（正确性不变），不会把一份上万锚点的数据常驻在内存里。
 */
const CURVE_CACHE_MAX_ANCHORS = 5000;
/** mel 载荷缓存槽位数：每个槽持有 3 条 Float32Array，长分片下才是 KB~百 KB 级。 */
const PAYLOAD_CACHE_SLOTS = 3;

/** 频谱组参数 id（唯一真源是注册表的 group 字段，不在这里硬编码名单）。 */
const SPECTRAL_ID_SET = new Set(
  POSTPROCESS_PARAM_LIST.filter((p) => p.group === 'spec').map((p) => p.id),
);

// 数值散列借道 IEEE754 位模式：`_fpBuf` / `_fpWords` 共用同一块 8 字节内存，
// 写 double 再按两个 32 位字读出来。这样 0.1 与 0.1000000000000001、-0 与 0
// 都自然区分开，且全程整数运算 —— 拼字符串（toFixed / JSON）会引入 O(n) 的
// 字符串分配与 GC，在每次播放签名的热路径上是反向优化。
const _fpBuf = new Float64Array(1);
const _fpWords = new Uint32Array(_fpBuf.buffer);

/** 双 32 位累加器：两个独立初值/乘子，合起来等价 64 位身份。 */
function newFingerprint() {
  return { h1: 0x811c9dc5, h2: 0x7f4a7c15, cacheable: true };
}

function mixWords(acc, w1, w2) {
  acc.h1 = Math.imul(acc.h1 ^ w1, 0x01000193);
  acc.h1 = Math.imul(acc.h1 ^ w2, 0x01000193);
  acc.h2 = Math.imul(acc.h2 ^ w2, 0x85ebca6b);
  acc.h2 = Math.imul(acc.h2 ^ w1, 0xc2b2ae35);
  acc.h2 ^= acc.h2 >>> 13;
}

function mixNumber(acc, x) {
  _fpBuf[0] = x;
  mixWords(acc, _fpWords[0], _fpWords[1]);
}

/**
 * 把一个字段折进指纹。
 *
 * 非数值字段的取舍：undefined / null 各占一个哨兵（`strength ?? 100` 的缺省
 * 语义要求把它们和数字 100 区分开）；字符串按字符散列；其余（对象 / 函数 /
 * symbol / bigint）String() 的文本不唯一（"[object Object]"），一律把整条指纹
 * 标记为不可缓存 —— 宁可多算一次，也不能拿一份撞键的旧结果当答案。
 */
function mixField(acc, value) {
  const t = typeof value;
  if (t === 'number') {
    mixNumber(acc, value);
    return;
  }
  if (value === undefined) {
    mixWords(acc, 0x9e3779b9, 0x165667b1);
    return;
  }
  if (value === null) {
    mixWords(acc, 0x7feb352d, 0x846ca68b);
    return;
  }
  if (t === 'string') {
    mixWords(acc, 0x27d4eb2f, value.length);
    for (let i = 0; i < value.length; i++) mixNumber(acc, value.charCodeAt(i));
    return;
  }
  if (t === 'boolean') {
    mixWords(acc, value ? 0x85ebca6b : 0xc2b2ae35, 0x3b9aca07);
    return;
  }
  acc.cacheable = false;
  mixWords(acc, 0x0000dead, 0x41c64e6d);
}

/**
 * 单条参数的指纹：默认值 + 关键帧的 time/value/strength/smoothness。
 *
 * 这四项就是 buildCurveCaches → buildEffectiveValues / evalSortedCurve 读到的
 * **全部**字段（排序只看 time，强度只看 strength，缓动只看 smoothness，数值只看
 * value）。keyframes 缺失与空数组都算"无锚点"，但仍散列成不同值：区分只会多算
 * 一次，不会误命中。
 */
function fingerprintParam(paramId, defaults, curves) {
  const acc = newFingerprint();
  let anchors = 0;
  mixField(acc, paramId);
  mixField(acc, defaults ? defaults[paramId] : undefined);
  const curve = curves[paramId];
  const keyframes = curve && Array.isArray(curve.keyframes) ? curve.keyframes : null;
  mixField(acc, keyframes ? keyframes.length : -1);
  if (keyframes) {
    for (let i = 0; i < keyframes.length; i++) {
      const kf = keyframes[i];
      mixField(acc, kf.time);
      mixField(acc, kf.value);
      mixField(acc, kf.strength);
      mixField(acc, kf.smoothness);
    }
    anchors = keyframes.length;
  }
  acc.anchors = anchors;
  return acc;
}

/**
 * 整份 state 的指纹，一次遍历同时产出两个口径：
 *   - 顶层 h1/h2：覆盖 7 条曲线的全部字段 → 曲线缓存（存的是 7 条曲线的排序结果）的键；
 *   - spec.h1/h2：只覆盖频谱组（specSmoothT / specSmoothF / specBlend）→ mel 载荷的键。
 *
 * 为什么载荷要单独一份频谱口径：mel 载荷只采样那 3 条曲线，若用整份 state 做键，
 * 拖一下 f0Smooth 滑块就会把全部未变的 mel 载荷判为失效（播放签名会对每个分片
 * 重算一遍载荷）。两个口径在同一次遍历里累加，不额外多走一遍锚点。
 */
function fingerprintState(state) {
  const all = newFingerprint();
  const spec = newFingerprint();
  const defaults = state && state.defaults ? state.defaults : null;
  const curves = state && state.curves ? state.curves : {};
  let anchors = 0;
  for (const p of POSTPROCESS_PARAM_LIST) {
    const par = fingerprintParam(p.id, defaults, curves);
    mixNumber(all, par.h1);
    mixNumber(all, par.h2);
    if (!par.cacheable) all.cacheable = false;
    if (SPECTRAL_ID_SET.has(p.id)) {
      mixNumber(spec, par.h1);
      mixNumber(spec, par.h2);
      if (!par.cacheable) spec.cacheable = false;
    }
    anchors += par.anchors;
  }
  all.anchors = anchors;
  all.spec = spec;
  return all;
}

/**
 * 音符集合的指纹 + 首/末拍。
 *
 * 载荷对这些音符只读 start 与 duration（end = start + duration 定总长，start 定
 * 过渡边界），pitch / lyric / id 不参与计算 —— 它们不进键，否则改歌词、改音高
 * 也会把载荷判为失效，白白重算。
 *
 * 极值的取法与旧实现逐字一致（`if (note.start < firstBeat)` 这类比较对 NaN 恒为
 * false，非有限音高会被自然跳过）；哈希按数组下标顺序累加，音符重排会判为失效
 * （重排本身不改变结果，最多多算一次，换来不必证明顺序无关）。
 */
function fingerprintNotes(notes) {
  const acc = newFingerprint();
  let firstBeat = Infinity;
  let lastBeat = 0;
  mixNumber(acc, notes.length);
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    if (note.start < firstBeat) firstBeat = note.start;
    const end = note.start + note.duration;
    if (end > lastBeat) lastBeat = end;
    mixField(acc, note.start);
    mixField(acc, note.duration);
  }
  acc.firstBeat = firstBeat;
  acc.lastBeat = lastBeat;
  return acc;
}

/** 曲线缓存的固定槽位 LRU（下标 0 = 最近使用）。 */
const _curveCacheSlots = [];

function takeCurveCache(fp) {
  for (let i = 0; i < _curveCacheSlots.length; i++) {
    const slot = _curveCacheSlots[i];
    if (slot.h1 === fp.h1 && slot.h2 === fp.h2) {
      if (i > 0) {
        _curveCacheSlots.splice(i, 1);
        _curveCacheSlots.unshift(slot);
      }
      return slot.caches;
    }
  }
  return null;
}

/** 逐参数的（已排序锚点 + 有效数值）一次性预算，避免每帧重算。 */
function buildCurveCaches(state, fp) {
  const fingerprint = fp || fingerprintState(state);
  // 不可缓存（字段里有对象等无法唯一散列的值）时不读也不写缓存：读会误命中。
  if (fingerprint.cacheable) {
    const hit = takeCurveCache(fingerprint);
    if (hit) return hit;
  }
  const caches = {};
  const curves = state && state.curves ? state.curves : {};
  for (const p of POSTPROCESS_PARAM_LIST) {
    const curve = curves[p.id];
    const keyframes = curve && Array.isArray(curve.keyframes) ? curve.keyframes : [];
    const sorted = sortAnchors(keyframes);
    caches[p.id] = { sorted, eff: buildEffectiveValues(sorted) };
  }
  if (fingerprint.cacheable && fingerprint.anchors <= CURVE_CACHE_MAX_ANCHORS) {
    // 槽位里必须存**锚点快照**，不能存活引用：sortAnchors 用的是 toSorted —— 它只
    // 复制数组，元素仍是与 state 共享的对象；而 evalSortedCurve 求值时是**实时读**
    // sorted[i].time / .smoothness，不读快照。若直接存活引用：同进程里内容相同的
    // 另一份 state（另一个分片用同一套音色曲线、或一份撤销快照）命中槽位后，会读到
    // 前一份被原地拖动过的锚点 —— 错的 sigma → 错的 mel → 错的音频，而签名侧因两份
    // 内容本就不同，看不出这件事。快照只在**未命中**时做一次，命中路径零成本；
    // eff 本身就是数值快照（Float64Array），直接沿用。
    const snapshot = {};
    for (const p of POSTPROCESS_PARAM_LIST) {
      const entry = caches[p.id];
      snapshot[p.id] = { sorted: entry.sorted.map((a) => ({ ...a })), eff: entry.eff };
    }
    _curveCacheSlots.unshift({ h1: fingerprint.h1, h2: fingerprint.h2, caches: snapshot });
    if (_curveCacheSlots.length > CURVE_CACHE_SLOTS) _curveCacheSlots.length = CURVE_CACHE_SLOTS;
  }
  return caches;
}

/** mel 载荷的固定槽位 LRU（下标 0 = 最近使用）。 */
const _payloadCacheSlots = [];

/**
 * 载荷缓存的键：state 的频谱口径指纹 + 音符指纹 + 三个时间轴参数 + 目标帧数。
 *
 * 帧数虽然可由前几项推导，仍显式入键：它直接决定三条数组的长度，把它列在键里
 * 让「失效键清单」一眼可读，也省得日后某次改动让推导关系不再成立时悄悄错配。
 */
function payloadKeyOf(stateFp, noteFp, bpm, sampleRate, hopSize, frames) {
  return {
    sh1: stateFp.spec.h1,
    sh2: stateFp.spec.h2,
    nh1: noteFp.h1,
    nh2: noteFp.h2,
    bpm,
    sampleRate,
    hopSize,
    frames,
  };
}

function takePayloadCache(key) {
  for (let i = 0; i < _payloadCacheSlots.length; i++) {
    const slot = _payloadCacheSlots[i];
    if (slot.sh1 === key.sh1 && slot.sh2 === key.sh2
      && slot.nh1 === key.nh1 && slot.nh2 === key.nh2
      && slot.bpm === key.bpm && slot.sampleRate === key.sampleRate
      && slot.hopSize === key.hopSize && slot.frames === key.frames) {
      if (i > 0) {
        _payloadCacheSlots.splice(i, 1);
        _payloadCacheSlots.unshift(slot);
      }
      return slot.payload;
    }
  }
  return null;
}

function getParamDefault(state, paramId) {
  const defaults = state && state.defaults ? state.defaults : null;
  const raw = defaults ? defaults[paramId] : undefined;
  return raw === undefined ? POSTPROCESS_PARAM_LIST.find((p) => p.id === paramId)?.def ?? 0 : raw;
}

/** 某参数在指定拍的有效取值：有锚点走曲线（夹紧到注册表值域），否则用默认值。 */
export function sampleParamAt(state, caches, paramId, beat) {
  // caches 缺省时按需构建（一次性调用可传 null；热路径应传 buildCurveCaches 的结果）
  const cache = caches ? caches[paramId] : buildCurveCaches(state)[paramId];
  if (cache && cache.sorted.length > 0) {
    const v = evalSortedCurve(cache.sorted, cache.eff, Math.max(0, beat));
    if (v !== null) return clampParamValue(paramId, v);
  }
  return clampParamValue(paramId, getParamDefault(state, paramId));
}

/**
 * 逐帧采样一条参数，写进 out（第 i 帧对应 baseBeat + i·hop/采样率）。
 *
 * 常量曲线（该参数没有任何锚点 → 每帧都取夹紧后的默认值）直接 fill：无锚点时
 * sampleParamAt 恒走 getParamDefault 分支，所以填充值与逐帧求值**逐元素相同**，
 * 但把 O(frames) 次求值降到 O(1) —— 默认值驱动的曲线（大多数分片）不必为每一帧
 * 重复算同一个常数。节拍表达式与旧实现逐字一致（不预乘成 beatPerFrame：预乘会
 * 改变浮点舍入，取值可能差 1 ULP，锚点边界上的插值结果就未必逐位相同）。
 */
function fillParamCurve(out, state, caches, paramId, baseBeat, bpm, framesPerSecond) {
  const cache = caches[paramId];
  if (!cache || cache.sorted.length === 0) {
    out.fill(clampParamValue(paramId, getParamDefault(state, paramId)));
    return;
  }
  for (let i = 0; i < out.length; i++) {
    out[i] = sampleParamAt(state, caches, paramId, baseBeat + (i / framesPerSecond) * (bpm / 60));
  }
}

/** 该参数是否存在"会改变音频"的取值（默认值或任一锚点非关闭态）。 */
export function hasParamEffect(state, paramId) {
  if (isParamActive(paramId, getParamDefault(state, paramId))) return true;
  const curves = state && state.curves ? state.curves : {};
  const curve = curves[paramId];
  if (!curve || !Array.isArray(curve.keyframes)) return false;
  return curve.keyframes.some((kf) => isParamActive(paramId, kf.value));
}

export function hasF0PostprocessEffect(state) {
  return hasParamEffect(state, 'f0Smooth')
    || hasParamEffect(state, 'f0Median')
    || hasParamEffect(state, 'f0Glide');
}

export function hasSpectralPostprocessEffect(state) {
  return hasParamEffect(state, 'specBlend')
    || hasParamEffect(state, 'specSmoothT')
    || hasParamEffect(state, 'specSmoothF');
}

export function isPostprocessActive(state) {
  return hasF0PostprocessEffect(state) || hasSpectralPostprocessEffect(state);
}

/**
 * 规范化外部传入的 postprocess 状态（工程载入 / IPC）：
 * 逐参数合并到注册表默认值上，全部数值夹紧到注册表值域，
 * 锚点经 snapshotAnchors 规范（strength/smoothness 夹紧、value 按参数夹紧）。
 * 旧工程没有该字段时返回全默认（所有处理关闭，音频与旧版本一致）。
 */
export function normalizePostprocessState(raw) {
  const merged = { defaults: {}, curves: {} };
  const incoming = raw && typeof raw === 'object' ? raw : null;
  const savedDefaults = incoming && incoming.defaults ? incoming.defaults : {};
  const savedCurves = incoming && incoming.curves ? incoming.curves : {};
  for (const p of POSTPROCESS_PARAM_LIST) {
    const saved = Number(savedDefaults[p.id]);
    // quantizeParamValue = 夹紧 + 步进/奇数量化（中值窗口 4→5 等），载入值与
    // UI 写入路径完全同构，读数即实际窗口
    merged.defaults[p.id] = Number.isFinite(saved) ? quantizeParamValue(p.id, saved) : p.def;
    const kfs = savedCurves[p.id] && Array.isArray(savedCurves[p.id].keyframes)
      ? savedCurves[p.id].keyframes
      : [];
    merged.curves[p.id] = {
      keyframes: snapshotAnchors(kfs).map((a) => ({ ...a, value: quantizeParamValue(p.id, a.value) })),
    };
  }
  return merged;
}

/**
 * 构建 F0 后处理所需的逐帧参数（时间基准 = 分片起点，拍 0）。
 * @returns {{smooth:Float32Array, median:Float32Array, glide:Float32Array, glideMs:Float32Array, active:boolean}}
 */
export function buildF0PostprocessParams(state, frames, bpm, sampleRate, hopSize) {
  const n = Math.max(0, Math.floor(frames) || 0);
  const out = {
    smooth: new Float32Array(n),
    median: new Float32Array(n),
    glide: new Float32Array(n),
    glideMs: new Float32Array(n),
    active: false,
  };
  if (n === 0 || !(bpm > 0) || !(sampleRate > 0) || !(hopSize > 0)) return out;
  if (!hasF0PostprocessEffect(state)) return out;
  const caches = buildCurveCaches(state);
  const framesPerSecond = sampleRate / hopSize;
  // 四条曲线各自逐帧采样（旧实现是同一个循环里交错写四个数组，结果与写序无关；
  // 分开写才能让无锚点的参数走 O(1) 的 fill）。
  fillParamCurve(out.smooth, state, caches, 'f0Smooth', 0, bpm, framesPerSecond);
  fillParamCurve(out.median, state, caches, 'f0Median', 0, bpm, framesPerSecond);
  fillParamCurve(out.glide, state, caches, 'f0Glide', 0, bpm, framesPerSecond);
  fillParamCurve(out.glideMs, state, caches, 'f0GlideMs', 0, bpm, framesPerSecond);
  out.active = true;
  return out;
}

/**
 * 构建传给主进程的 mel 后处理载荷（时间基准 = 第一个音符起点）。
 * 载荷携带 startBeat / bpm，主进程据其对齐任何 re-base 的 mel 时间轴。
 *
 * @returns {object|null} { frames, sigmaT, sigmaF, blend, boundaries, startBeat, bpm } / null（未启用）
 */
export function buildMelPostprocessPayload(state, notes, bpm, sampleRate, hopSize) {
  // 未启用频谱后处理的快路径保持原样且走在最前面：多数分片是关闭态，这里连指纹
  // 都不算（算指纹要遍历 7 条曲线，反而比旧实现的 3 条曲线判定更贵）。
  if (!hasSpectralPostprocessEffect(state)) return null;
  if (!Array.isArray(notes) || notes.length === 0) return null;
  if (!(bpm > 0) || !(sampleRate > 0) || !(hopSize > 0)) return null;

  const framesPerSecond = sampleRate / hopSize;
  // 一次遍历同时取首/末拍与音符指纹（旧实现只为取极值遍历一次，多出的哈希是
  // 每个音符两个字段，可忽略）。
  const noteFp = fingerprintNotes(notes);
  const firstBeat = noteFp.firstBeat;
  const lastBeat = noteFp.lastBeat;
  if (!Number.isFinite(firstBeat)) return null;

  const totalSeconds = ((lastBeat - firstBeat) / bpm) * 60;
  const frames = Math.max(1, Math.ceil(totalSeconds * framesPerSecond) + 1);

  const stateFp = fingerprintState(state);
  const cacheable = stateFp.cacheable && noteFp.cacheable;
  const key = payloadKeyOf(stateFp, noteFp, bpm, sampleRate, hopSize, frames);
  if (cacheable) {
    const hit = takePayloadCache(key);
    // 命中时返回浅拷贝：对象身份每次调用都不同（与旧实现「每次新建载荷」一致，
    // 调用方若给自己那份载荷加字段不会污染缓存），三条数组只读共享。
    // 数组共享的前提是所有消费方只读（已核对：audioSignature 只做哈希；
    // 管线 normalizeMelPostprocessOptions / applyMelPostprocess* 只读；
    // apiInference.shiftMelPostprocess 会新建数组；跨进程走 IPC 结构化克隆）。
    if (hit) return { ...hit };
  }

  const caches = buildCurveCaches(state, stateFp);
  const sigmaT = new Float32Array(frames);
  const sigmaF = new Float32Array(frames);
  const blend = new Float32Array(frames);
  fillParamCurve(sigmaT, state, caches, 'specSmoothT', firstBeat, bpm, framesPerSecond);
  fillParamCurve(sigmaF, state, caches, 'specSmoothF', firstBeat, bpm, framesPerSecond);
  fillParamCurve(blend, state, caches, 'specBlend', firstBeat, bpm, framesPerSecond);

  // 过渡边界：每个音符起点（不含分片首音符）→ mel 帧索引
  const boundarySet = new Set();
  for (const note of notes) {
    const rel = (note.start - firstBeat) / bpm * 60 * framesPerSecond;
    const frame = Math.round(rel);
    if (frame > 0 && frame < frames) boundarySet.add(frame);
  }
  const boundaries = Uint32Array.from([...boundarySet].sort((a, b) => a - b));

  const payload = { frames, sigmaT, sigmaF, blend, boundaries, startBeat: firstBeat, bpm };
  if (cacheable) {
    // 存进去的是这份内部载荷，返回给调用方的是拷贝 —— 缓存对象永不外流。
    _payloadCacheSlots.unshift({ ...key, payload });
    if (_payloadCacheSlots.length > PAYLOAD_CACHE_SLOTS) _payloadCacheSlots.length = PAYLOAD_CACHE_SLOTS;
  }
  return { ...payload };
}

/** 序列化后的曲线快照（用于 undo/redo 与签名哈希）。 */
export function serializePostprocessForSignature(state) {
  const caches = buildCurveCaches(state);
  const parts = [];
  for (const p of POSTPROCESS_PARAM_LIST) {
    const { sorted, eff } = caches[p.id];
    parts.push(`${p.id}=${getParamDefault(state, p.id)}`);
    for (let i = 0; i < sorted.length; i++) {
      parts.push(`${sorted[i].time.toFixed(4)}:${eff[i].toFixed(3)}:${sorted[i].smoothness ?? 0}`);
    }
  }
  return parts.join('|');
}

/**
 * 自动曲线与 `f0Glide` 的重合处理（设计方案 §6.2）。
 *
 * 背景：`f0Glide` 与自动曲线的 glide+overshoot 都做"换音过渡与过冲"，
 * 叠加会双重过冲（7 半音跳进时两处相加可超过一个半音，听感跑调）。
 * 而 `f0Glide` 自身的过冲还严重打折：名义 245 音分，实测 90ms/100% 只有 33 音分，
 * ≤50% 时几乎为 0（三次贝塞尔控制点把过冲稀释了）。
 *
 * 因此默认让"有音符语义"的自动曲线接管换音过渡：
 *   · glideOwnership = 'auto'（默认）→ 本函数把 f0Glide 置零
 *   · 'both' → 保留叠加（给想要夸张滑音的用户）
 *   · 'post' → 自动曲线侧不产生 glide（在 autoPitchCurve 里处理），由后处理接管
 *
 * 注意：本函数**就地修改**入参（params.glide.fill(0)、params.active），这是
 * buildF0PostprocessParams 的返回值不能整体记忆化的原因 —— 若把同一份结果对象
 * 复用给多个调用方，后一个的 applyGlideOwnership 会改掉前一个正在用的数组。
 * 因此 F0 逐帧参数只共享「曲线缓存」，不共享逐帧数组。
 *
 * @param {object} params buildF0PostprocessParams 的结果
 * @param {object|null} auto 归一化后的 auto 配置
 * @returns {object} 同一个 params（就地修改，调用方持有引用）
 */
export function applyGlideOwnership(params, auto) {
  if (!params || !params.glide) return params;
  const mode = auto && auto.params ? auto.params.glideOwnership : null;
  if (mode !== 'auto') return params;
  params.glide.fill(0);
  let hasMedian = false;
  for (let i = 0; i < params.median.length; i++) {
    if (params.median[i] >= 3) { hasMedian = true; break; }
  }
  let hasSmooth = false;
  for (let i = 0; i < params.smooth.length; i++) {
    if (params.smooth[i] > 0) { hasSmooth = true; break; }
  }
  params.active = hasMedian || hasSmooth;
  return params;
}
