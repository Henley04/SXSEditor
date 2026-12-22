/**
 * Mel 频谱后处理（vocoder 之前执行）。
 *
 * 两项处理，各自由分片编辑器的"频谱"参数曲线驱动：
 *
 * 1. 时频平滑 —— 可分离二维高斯：时间轴 σ_t 抑制帧间毛刺（气声抖动、扩散噪声），
 *    频率轴 σ_f 抑制高频谐波边缘的锯齿。σ 逐帧可调（曲线），实现上按"最大 σ 预模糊 +
 *    逐帧按比例混合"，因为高斯核不能逐帧重算（O(N·K) 会爆），而线性混合两个已模糊版本
 *    在感知上等价于介于两者之间的平滑度，且严格保持单调。
 *
 * 2. 频谱插值 —— 在音符 / 音素过渡帧，把两侧的平均频谱包络做线性插值后按升余弦窗
 *    混回过渡帧，使频谱形状跨边界连续，消除"瞬态换音"造成的咔哒感与音色断层。
 *
 * 全部为纯函数（不 mutate 入参），便于单测；未启用时返回原数组（快路径零开销）。
 */

/** 过渡插值的默认半窗（mel 帧，hop 480 @24k ≈ 20ms，3 帧 ≈ 60ms） */
const TRANSITION_HALF_WIDTH = 3;

// 逐帧参数的安全上限。σ 上限同时约束高斯核半径（radius = ceil(3σ)），
// 防止越界/恶意载荷触发巨额核分配与超长循环； blend 上限 100%。
const MAX_SIGMA = 8;
const MAX_BLEND_PCT = 100;

/**
 * 校验并规范化渲染进程传来的逐帧参数。
 * @param {object|null} raw { frames, sigmaT, sigmaF, blend, boundaries, startBeat?, bpm? }
 * @returns {object|null} 规范化结果；无效或全零时返回 null（走快路径）
 *
 * startBeat / bpm：载荷的时间锚点。mel 帧号 0 对应分片的第一个音符（startBeat），
 * 管线据此把"本次 vocoder 输入的 mel 起始拍"换算成 frameOffset（见
 * computeMelFrameOffset），使曲线在多段 / 多 region / 单音符 padding 等
 * re-base 路径下仍按真实时间对齐。旧载荷（无 startBeat）按 0 处理，行为不变。
 */
function normalizeMelPostprocessOptions(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const frames = Math.max(0, Math.floor(Number(raw.frames) || 0));
  const sigmaT = _toFloatArray(raw.sigmaT, MAX_SIGMA);
  const sigmaF = _toFloatArray(raw.sigmaF, MAX_SIGMA);
  const blend = _toFloatArray(raw.blend, MAX_BLEND_PCT);
  if (!sigmaT && !sigmaF && !blend) return null;
  let maxT = 0;
  let maxF = 0;
  let maxBlend = 0;
  if (sigmaT) for (let i = 0; i < sigmaT.length; i++) if (sigmaT[i] > maxT) maxT = sigmaT[i];
  if (sigmaF) for (let i = 0; i < sigmaF.length; i++) if (sigmaF[i] > maxF) maxF = sigmaF[i];
  if (blend) for (let i = 0; i < blend.length; i++) if (blend[i] > maxBlend) maxBlend = blend[i];
  if (maxT <= 0 && maxF <= 0 && maxBlend <= 0) return null;
  let boundaries = [];
  if (raw.boundaries) {
    boundaries = Array.from(raw.boundaries, (v) => Math.floor(Number(v) || 0))
      .filter((v) => Number.isFinite(v) && v > 0)
      .sort((a, b) => a - b);
  }
  const startBeat = Number(raw.startBeat);
  const bpm = Number(raw.bpm);
  return {
    frames,
    sigmaT,
    sigmaF,
    blend,
    boundaries,
    maxSigmaT: maxT,
    maxSigmaF: maxF,
    maxBlend,
    // 时间锚点：缺失（旧载荷）时为 null → computeMelFrameOffset 返回 0
    startBeat: Number.isFinite(startBeat) ? startBeat : null,
    bpm: Number.isFinite(bpm) && bpm > 0 ? bpm : null,
  };
}

function _toFloatArray(v, max) {
  if (!v) return null;
  const cap = Number.isFinite(max) ? max : Infinity;
  const conv = (x) => {
    const n = Number(x);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(cap, n));
  };
  if (v instanceof Float32Array) {
    let needsCopy = false;
    for (let i = 0; i < v.length; i++) {
      const n = v[i];
      if (!Number.isFinite(n) || n < 0 || n > cap) { needsCopy = true; break; }
    }
    if (!needsCopy) return v;
  }
  if (Array.isArray(v) || v instanceof Float32Array || v instanceof Float64Array) {
    const arr = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) arr[i] = conv(v[i]);
    return arr;
  }
  return null;
}

/**
 * 把"本次 vocoder 输入 mel 的首音符绝对拍"换算为载荷帧索引偏移。
 *
 * 载荷的第 i 帧对应绝对拍 startBeat + i·(bpm/60)/fps。本次 mel 的第 0 帧对应
 * absFirstNoteBeat，因此先把拍差换算成秒（1 拍 = 60/bpm 秒），再换算成帧：
 *
 *   frameOffset = (absFirstNoteBeat - startBeat) × (60 / bpm) × fps
 *
 * 注意方向：拍 → 秒是 ×(60/bpm)，秒 → 拍才是 ×(bpm/60)。两者写反会让偏移按
 * (bpm/60)² 缩放（bpm=120 时放大 4 倍，bpm=60 时恰好相等而被掩盖）。
 * 结果可能为负（如单音符 contextPadding 在音符前垫了 1 拍休止），applyMelPostprocess
 * 的 sample() 会向 0 夹紧，边界换算同样成立。
 *
 * @param {object|null} opts normalizeMelPostprocessOptions 的结果
 * @param {number} absFirstNoteBeat 本次 mel 第 0 帧对应的绝对拍（分片坐标系）
 * @param {number} fps mel 帧率（SAMPLE_RATE / HOP_SIZE）
 * @returns {number}
 */
function computeMelFrameOffset(opts, absFirstNoteBeat, fps) {
  if (!opts || !Number.isFinite(opts.startBeat) || !(opts.bpm > 0) || !(fps > 0)) return 0;
  if (!Number.isFinite(absFirstNoteBeat)) return 0;
  return Math.round((absFirstNoteBeat - opts.startBeat) * (60 / opts.bpm) * fps);
}

// 高斯核缓存：σ 来自曲线采样，同一个分片内每帧都不同，但半径只由 ceil(3σ) 决定，
// 逐帧重建核（含 exp() 与归一化）是纯浪费。按 σ 量化到 0.01 缓存复用 —— 该精度
// 远低于听感可辨差异，不会改变输出。
const _kernelCache = new Map();
const _KERNEL_CACHE_MAX = 64;

/** 一维归一化高斯核（半径 = ceil(3σ)，σ≤0 返回 null）。 */
function gaussianKernel1D(sigma) {
  const s = Number(sigma);
  if (!(s > 0)) return null;
  const key = Math.round(s * 100);
  const hit = _kernelCache.get(key);
  if (hit) return hit;
  const radius = Math.max(1, Math.ceil(s * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    const w = Math.exp(-(k * k) / (2 * s * s));
    kernel[k + radius] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  // 简单 FIFO：满了就整体清空。缓存项很小（≤49 个 float），重建成本低于
  // 维护 LRU 的复杂度。
  if (_kernelCache.size >= _KERNEL_CACHE_MAX) _kernelCache.clear();
  _kernelCache.set(key, kernel);
  return kernel;
}

function _reflectIndex(i, len) {
  if (len <= 1) return 0;
  let idx = i;
  while (idx < 0 || idx >= len) {
    if (idx < 0) idx = -idx - 1;
    else idx = len * 2 - idx - 1;
  }
  return idx;
}

// 镜像索引表缓存：模糊内层每帧每 bin 都要算 (2r+1) 次 _reflectIndex，
// 40000 帧 × 128 bin × 49 taps ≈ 2.5 亿次调用。表化后变成一次查表。
// 表本身 len × taps 个 int32，用条目数上限兜住内存（默认 ≤2M 条目 ≈ 8MB）。
const _reflectTables = new Map();
const _REFLECT_TABLE_MAX = 4;
const _REFLECT_TABLE_MAX_ENTRIES = 2 * 1024 * 1024;

/**
 * 取 [len][tap] 的镜像索引表；过大时返回 null（调用方退回逐次 _reflectIndex）。
 * @returns {Int32Array|null}
 */
function _reflectTable(len, radius) {
  const taps = radius * 2 + 1;
  if (len <= 0 || len * taps > _REFLECT_TABLE_MAX_ENTRIES) return null;
  const key = `${len}:${radius}`;
  const hit = _reflectTables.get(key);
  if (hit) return hit;
  const table = new Int32Array(len * taps);
  for (let i = 0; i < len; i++) {
    const base = i * taps;
    for (let k = -radius; k <= radius; k++) {
      table[base + (k + radius)] = _reflectIndex(i + k, len);
    }
  }
  if (_reflectTables.size >= _REFLECT_TABLE_MAX) _reflectTables.clear();
  _reflectTables.set(key, table);
  return table;
}

/**
 * 沿时间轴高斯平滑（边界镜像延拓），返回结果数组。
 *
 * scratch（可选）：调用方提供的复用缓冲，长度须 ≥ mel.length；只写
 * [0, frames·dim)，写入范围与「新建数组」时完全相同，算术逐条不变 ——
 * 结果逐位一致，只是不再每次 new 一份整窗数组。不传时与旧实现完全一样。
 *
 * @param {Float32Array} mel [frame, bin] 展平
 * @param {number} frames
 * @param {number} dim
 * @param {number} sigma
 * @param {Float32Array|null} [scratch] 复用缓冲（仅 applyMelPostprocess 内部传）
 */
function blurAlongTime(mel, frames, dim, sigma, scratch = null) {
  const reuse = scratch && scratch.length >= mel.length ? scratch : null;
  const kernel = gaussianKernel1D(sigma);
  if (!kernel || frames <= 1) {
    // 旧实现返回 new Float32Array(mel)（整份拷贝）；复用缓冲时用 set 复制同样的值
    if (reuse) { reuse.set(mel); return reuse; }
    return new Float32Array(mel);
  }
  const radius = (kernel.length - 1) / 2;
  const taps = radius * 2 + 1;
  const table = _reflectTable(frames, radius);
  const out = reuse || new Float32Array(mel.length);
  for (let f = 0; f < frames; f++) {
    const base = f * dim;
    const tBase = table ? f * taps : 0;
    for (let b = 0; b < dim; b++) {
      let acc = 0;
      if (table) {
        for (let k = 0; k < taps; k++) {
          acc += kernel[k] * mel[table[tBase + k] * dim + b];
        }
      } else {
        for (let k = -radius; k <= radius; k++) {
          const sf = _reflectIndex(f + k, frames);
          acc += kernel[k + radius] * mel[sf * dim + b];
        }
      }
      out[base + b] = acc;
    }
  }
  return out;
}

/**
 * 沿频率轴高斯平滑（边界镜像延拓），返回结果数组。
 * scratch 语义同 blurAlongTime：提供时写入该缓冲，值逐位不变。
 */
function blurAlongFreq(mel, frames, dim, sigma, scratch = null) {
  const reuse = scratch && scratch.length >= mel.length ? scratch : null;
  const kernel = gaussianKernel1D(sigma);
  if (!kernel || dim <= 1) {
    if (reuse) { reuse.set(mel); return reuse; }
    return new Float32Array(mel);
  }
  const radius = (kernel.length - 1) / 2;
  const taps = radius * 2 + 1;
  // dim 固定 128，表一定建得出来，且帧间完全复用
  const table = _reflectTable(dim, radius);
  const out = reuse || new Float32Array(mel.length);
  for (let f = 0; f < frames; f++) {
    const base = f * dim;
    for (let b = 0; b < dim; b++) {
      let acc = 0;
      if (table) {
        const tBase = b * taps;
        for (let k = 0; k < taps; k++) {
          acc += kernel[k] * mel[base + table[tBase + k]];
        }
      } else {
        for (let k = -radius; k <= radius; k++) {
          const sb = _reflectIndex(b + k, dim);
          acc += kernel[k + radius] * mel[base + sb];
        }
      }
      out[base + b] = acc;
    }
  }
  return out;
}

function _meanSpectrum(mel, dim, from, to, out) {
  const n = to - from;
  if (n <= 0) return false;
  out.fill(0);
  for (let f = from; f < to; f++) {
    const base = f * dim;
    for (let b = 0; b < dim; b++) out[b] += mel[base + b];
  }
  for (let b = 0; b < dim; b++) out[b] /= n;
  return true;
}

/**
 * 过渡帧频谱插值（就地写入调用方提供的目标缓冲）。
 *
 * src 是「只读」的模糊结果（_meanSpectrum 必须读它未修改的内容），dst 是
 * 输出缓冲：先把 src 拷进 dst，再按边界逐帧混合 dst —— 与旧实现
 * 「out = new Float32Array(mel) 后混合 out、_meanSpectrum 读 mel」逐位等价，
 * 只是把那次整窗拷贝换成了复用缓冲。
 *
 * @param {Float32Array} src 只读入参（模糊/混合后的 mel）
 * @param {Float32Array} dst 输出缓冲（长度须 ≥ src 有效长度；**必须与 src 两块不同
 *   内存**：混合是就地累加，同一块内存会让 _meanSpectrum 读到已被改写的帧，结果就变了）
 * @returns {Float32Array} dst
 */
function _interpolateTransitionInto(src, dst, frames, dim, boundaries, weightAt, halfWidth) {
  dst.set(src.subarray(0, Math.min(src.length, dst.length)));
  if (!boundaries || boundaries.length === 0) return dst;
  const w = Math.max(1, Math.floor(halfWidth));
  const a = new Float32Array(dim);
  const bSpec = new Float32Array(dim);
  const target = new Float32Array(dim);

  for (const bnd of boundaries) {
    if (bnd <= 0 || bnd >= frames) continue;
    const strength = Math.max(0, Math.min(1, Number(weightAt(bnd)) || 0));
    if (strength <= 0) continue;
    const aFrom = Math.max(0, bnd - w);
    const aTo = bnd;
    const bFrom = bnd;
    const bTo = Math.min(frames, bnd + w);
    // 均值窗读 src（未被插值改写的原始模糊结果），与旧实现读 mel 等价
    if (!_meanSpectrum(src, dim, aFrom, aTo, a)) continue;
    if (!_meanSpectrum(src, dim, bFrom, bTo, bSpec)) continue;

    for (let f = aFrom; f < bTo; f++) {
      // 升余弦窗：边界处约 0.87（w=3），边缘衰减到 0，避免插值区与外侧产生新的断层
      const d = Math.min(1, Math.abs(f + 0.5 - bnd) / w);
      const win = Math.cos(d * Math.PI * 0.5) ** 2;
      const mix = strength * win;
      if (mix <= 0) continue;
      const ramp = (f + 0.5 - (bnd - w)) / (2 * w);
      const r = Math.max(0, Math.min(1, ramp));
      for (let k = 0; k < dim; k++) target[k] = a[k] + (bSpec[k] - a[k]) * r;
      const base = f * dim;
      for (let k = 0; k < dim; k++) {
        dst[base + k] = dst[base + k] + (target[k] - dst[base + k]) * mix;
      }
    }
  }
  return dst;
}

/**
 * 过渡帧频谱插值（纯函数入口：返回新数组，不 mutate 入参）。
 * @param {Float32Array} mel
 * @param {number} frames
 * @param {number} dim
 * @param {number[]} boundaries 局部帧索引（已减去 frameOffset，升序）
 * @param {(frame:number)=>number} weightAt 返回该帧的插值强度 0..1
 * @param {number} [halfWidth]
 * @returns {Float32Array}
 */
function interpolateTransitionSpectra(mel, frames, dim, boundaries, weightAt, halfWidth = TRANSITION_HALF_WIDTH) {
  return _interpolateTransitionInto(mel, new Float32Array(mel), frames, dim, boundaries, weightAt, halfWidth);
}

// 窗口化路径的复用缓冲对。每个 diffusion chunk 都要在 [start−context, end+context)
// 上跑「时间模糊 → 频率模糊 →（可选）过渡插值」，旧实现每步各 new 一份整窗
// Float32Array：500 帧 chunk + 50 帧上文 + 两侧 context、128 bin 时每份约 0.3MB，
// 3 分钟整段 18 个 chunk 累计约 14MB 短命分配，全部只是喂 GC。
//
// 收益的边界（2026-12 实测，18 chunk × 582 帧窗口、σt≤2.5 / σf≤1.6）：
// 本函数整段的算术约 40~50ms，其中 GC 只占 1ms 上下，所以**墙钟时间几乎不变**
// （多轮 A/B 的 min 差值在噪声区间内，方向不稳定）；真正的收益是分配量与
// scavenge 次数下降（12 轮 7 次 → 2 次、GC 总时长 1.1ms → 0.5ms、每 pass 少
// 14.4MB 分配），在长会话 / 低端机上才谈得上体感。跨 chunk 的重复模糊没有被
// 这次改动消除（原因见 applyMelPostprocessWindow 的说明），那才是本模块剩余
// 的主要开销。
//
// 为什么可以安全复用：这三个函数都是同步的，一次调用期间不会被另一次调用打断
// （Node 单线程），而且复用只发生在 applyMelPostprocessWindow 内部 —— 它的返回值
// 永远是新建的 out 数组，scratch 不会交给调用方，所以不存在「上一次拿到的结果被
// 下一次调用改写」的风险。applyMelPostprocess 直调路径不传 scratch，行为与旧实现
// 一致（包括 mel 尾部元素语义）。
//
// 失效 / 回退条件：
//   - 单份缓冲超过 _SCRATCH_MAX_FLOATS → 不缓存、逐次分配（长分片整段路径的
//     20MB 级窗口不进常驻内存，避免把峰值内存锁死到进程退出）；
//   - 现有缓冲小于本次窗口 → 重新分配一对（只增不减，最大不超过上面的上限）；
//   - mel.length ≠ frameCount×dim（尾部有额外元素）→ 调用方回退到逐次分配。
const _SCRATCH_MAX_FLOATS = 600 * 1024; // 2.4MB / 缓冲
let _scratchA = null;
let _scratchB = null;

/**
 * 取一对可复用的窗口缓冲（长度 ≥ floats，或返回 null 表示本次不缓存）。
 * @param {number} floats 需要的 float 数量（winFrames × dim）
 * @returns {{a:Float32Array,b:Float32Array}|null}
 */
function _getScratchPair(floats) {
  if (!(floats > 0) || floats > _SCRATCH_MAX_FLOATS) return null;
  if (!_scratchA || _scratchA.length < floats) {
    _scratchA = new Float32Array(floats);
    _scratchB = new Float32Array(floats);
  }
  return { a: _scratchA, b: _scratchB };
}

/**
 * 主入口。
 * @param {Float32Array} mel [frame, bin] 展平
 * @param {number} frameCount 本次 vocoder 调用的 mel 帧数
 * @param {number} dim mel 维度
 * @param {object} options normalizeMelPostprocessOptions 的结果
 * @param {number} frameOffset 本次 mel 在整个分片时间轴上的起始帧（默认 0）
 * @param {{a:Float32Array,b:Float32Array}|null} [scratch] 复用缓冲对（可选，内部用；
 *   见 _getScratchPair 的失效条件）。提供时中间结果写进这两份内存，不再逐次 new
 *   整窗数组；返回值仍是**可交给调用方的数组**，但那时它会指向 scratch —— 因此
 *   只有 applyMelPostprocessWindow 用它（它会把结果拷进新数组）。
 * @returns {Float32Array} 处理后的 mel（未启用时返回原引用）
 */
function applyMelPostprocess(mel, frameCount, dim, options, frameOffset = 0, scratch = null) {
  if (!options || !mel || frameCount <= 0 || dim <= 0) return mel;
  if (mel.length < frameCount * dim) return mel;

  const sample = (arr, absFrame) => {
    if (!arr || arr.length === 0) return 0;
    const idx = Math.max(0, Math.min(arr.length - 1, absFrame));
    return arr[idx];
  };

  // 复用缓冲只在「mel 长度正好等于 frameCount×dim」时启用：模糊函数沿用的语义是
  // 「返回长度 = mel.length 的数组、只写前 frameCount×dim 个元素」，长度不一致时
  // 尾部内容无法用复用缓冲还原，必须退回逐次 new（直调路径的既有行为）。
  const pair = scratch && mel.length === frameCount * dim
    && scratch.a && scratch.b
    && scratch.a.length >= mel.length && scratch.b.length >= mel.length
    ? scratch : null;
  // 两条模糊链各占一份：dst 永远取「不是当前 out」的那一块，避免读写同一段内存
  const other = (cur) => (pair ? (cur === pair.a ? pair.b : pair.a) : null);

  let out = mel;

  // 混合阶段把结果**原地写回 blurred**，不再另开一份 mixed。
  // 一份 mel = frameCount × dim × 4B，40000 帧 × 128 bin ≈ 20MB；原本时间/频率
  // 两个方向各要多分配一份，长分片下是明显的 GC 压力。
  // blurAlongTime/Freq 的返回值恒为「可写数组」（即使 kernel 为 null 也会拷贝入参），
  // 所以写回它不会动到入参 mel。
  if (options.maxSigmaT > 0 && options.sigmaT) {
    const blurred = blurAlongTime(mel, frameCount, dim, options.maxSigmaT, other(out));
    for (let f = 0; f < frameCount; f++) {
      const w = Math.max(0, Math.min(1, sample(options.sigmaT, frameOffset + f) / options.maxSigmaT));
      const base = f * dim;
      for (let b = 0; b < dim; b++) {
        blurred[base + b] = mel[base + b] + (blurred[base + b] - mel[base + b]) * w;
      }
    }
    out = blurred;
  }

  if (options.maxSigmaF > 0 && options.sigmaF) {
    const src = out;
    const blurred = blurAlongFreq(src, frameCount, dim, options.maxSigmaF, other(out));
    for (let f = 0; f < frameCount; f++) {
      const w = Math.max(0, Math.min(1, sample(options.sigmaF, frameOffset + f) / options.maxSigmaF));
      const base = f * dim;
      for (let b = 0; b < dim; b++) {
        blurred[base + b] = src[base + b] + (blurred[base + b] - src[base + b]) * w;
      }
    }
    out = blurred;
  }

  if (options.maxBlend > 0 && options.boundaries && options.boundaries.length > 0) {
    const local = [];
    for (const bnd of options.boundaries) {
      const lb = bnd - frameOffset;
      if (lb > 0 && lb < frameCount) local.push(lb);
    }
    if (local.length > 0) {
      const weightAt = (frame) => sample(options.blend, frameOffset + frame) / 100;
      out = pair
        // 目标缓冲必须与只读源 out 不同：插值混合会就地累加，同内存会让
        // _meanSpectrum 读到已被改写的帧（多边界场景结果就会变）
        ? _interpolateTransitionInto(out, other(out), frameCount, dim, local, weightAt, TRANSITION_HALF_WIDTH)
        : interpolateTransitionSpectra(out, frameCount, dim, local, weightAt);
    }
  }

  return out;
}

/**
 * 窗口化 mel 后处理：在**完整 mel**上取 [startFrame, startFrame+frameCount)
 * 区间处理，但模糊/插值可以使用区间外的真实邻居帧。
 *
 * 为什么需要：分块流式路径对每个 diffusion chunk 单独 vocoder，旧实现对 chunk
 * 的 mel 单独做高斯模糊 —— 时间轴模糊在 chunk 边界用镜像延拓，而导出是整段
 * 一次模糊（真实邻居），导致预览与导出在每个 chunk 边界（约每 10s）听感有差异。
 *
 * 做法：把处理窗口向两侧各扩 context = ceil(3σ_t) + 过渡半窗 + 1 帧，窗口内的
 * 输出帧的所有模糊 tap 都落在真实数据上 —— 与整段处理逐位一致。镜像延拓只发生在
 * 完整 mel 的真实边界（frame 0 / totalFrames），与整段路径相同。
 *
 * 边界情况：
 *   - 左侧 context 会读入上一个 chunk 已提交的 mel（真实、最终）；右侧 context
 *     只有当调用方确认 chunk 右边的帧已是最终数据时才启用（最后一个 chunk / 非
 *     分块路径）。右侧不可用时窗口右缘截断在区间末端（镜像延拓，与旧行为一致）。
 *   - 未启用任何处理时返回 null（零开销快路径，调用方沿用原 mel）。
 *
 * 性能说明（2026-12，E 组）：
 *   - 中间结果走 _getScratchPair 的复用缓冲，每 chunk 少 2~3 份整窗分配；
 *     算术与写入范围不变，输出逐位一致（test/melPostprocess.test.js 覆盖）。
 *   - **仍然存在跨 chunk 的重复模糊**：相邻 chunk 的窗口在「上一 chunk 的上文区间」
 *     上重叠，这段帧被各自独立地再模糊一遍。理论上同帧结果只依赖固定的 ±radius
 *     邻域，可复用；但 fullMel 在分块流式路径里是**可被后续 chunk 写入**的活动缓冲，
 *     一旦在窗口之间原地改写（chunk 缓存回填、扩散重跑），按帧缓存会静默复用旧值，
 *     直接破坏「逐样本一致」这条硬约束。因此本轮只做等价的内存复用，不做跨调用
 *     按帧复用；若要启用，必须由调用方给出「已提交区间不再改动」的强保证 + 内容
 *     校验，并做实机 A/B。
 *
 * @param {Float32Array} fullMel 完整 mel（[totalFrames, dim] 展平）
 * @param {number} totalFrames 完整 mel 帧数
 * @param {number} dim
 * @param {object} options normalizeMelPostprocessOptions 的结果
 * @param {number} startFrame 本次输出区间的起始帧（完整 mel 坐标）
 * @param {number} frameCount 本次输出区间的帧数
 * @param {{left?:boolean, right?:boolean}} [ctxFlags] 两侧是否允许读区间外真实帧
 * @param {number} [payloadBase] 完整 mel 第 0 帧对应的载荷帧索引
 *   （= _melPostprocessFrameOffset(完整 mel 首音符绝对拍)；载荷锚在分片首音符、
 *   完整 mel 锚在 region/segment 首音符时两者相差一个正偏移）
 * @returns {Float32Array|null} 处理后的区间（新数组，长度 frameCount*dim）；未启用时 null
 */
function applyMelPostprocessWindow(fullMel, totalFrames, dim, options, startFrame, frameCount, ctxFlags, payloadBase = 0) {
  if (!options || !fullMel || frameCount <= 0 || dim <= 0) return null;
  if (fullMel.length < totalFrames * dim) return null;
  const start = Math.max(0, Math.min(totalFrames - frameCount, Math.round(startFrame) || 0));
  const flags = ctxFlags || {};
  const useLeft = flags.left !== false;
  const useRight = flags.right !== false;
  const context = Math.ceil(3 * Math.max(options.maxSigmaT || 0)) + TRANSITION_HALF_WIDTH + 1;
  const winStart = useLeft ? Math.max(0, start - context) : start;
  const winEnd = useRight ? Math.min(totalFrames, start + frameCount + context) : start + frameCount;
  const winFrames = winEnd - winStart;
  if (winFrames <= 0) return null;

  const win = fullMel.subarray(winStart * dim, winEnd * dim);
  // win.length 恒为 winFrames×dim，因此这里一定满足 scratch 的启用条件（除非窗口
  // 大到超过 _SCRATCH_MAX_FLOATS，那时 _getScratchPair 返回 null，退回逐次分配）。
  const processed = applyMelPostprocess(
    win, winFrames, dim, options, (Math.round(payloadBase) || 0) + winStart,
    _getScratchPair(winFrames * dim),
  );
  if (processed === win) return null; // 未启用任何处理（快路径）

  const out = new Float32Array(frameCount * dim);
  out.set(processed.subarray((start - winStart) * dim, (start - winStart + frameCount) * dim));
  return out;
}

module.exports = {
    TRANSITION_HALF_WIDTH,
    MAX_SIGMA,
    MAX_BLEND_PCT,
    normalizeMelPostprocessOptions,
    gaussianKernel1D,
    blurAlongTime,
    blurAlongFreq,
    interpolateTransitionSpectra,
    applyMelPostprocess,
    applyMelPostprocessWindow,
    computeMelFrameOffset,
};
