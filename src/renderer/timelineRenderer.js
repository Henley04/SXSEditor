import { state, dom, trackManager, history } from './state.js';
import { setTrackBaseGain, applyAudibility } from './trackGainMixer.js';
import {
  FRAGMENT_HEIGHT,
  SINGER_ROW_HEIGHT,
  HEADER_HEIGHT,
  FRAGMENT_BASE_BEAT_WIDTH,
} from './constants.js';
import { t, getLocale } from '../i18n/index.js';
// U3: 分片时间轴是 canvas，DOM 里没有可读节点 —— 渲染时把摘要写进 aria-live 容器。
import { announce } from '../utils/a11yAnnounce.js';
import { getCanvasColors, invalidateCanvasThemeCache } from '../themes/canvasTheme.js';
import { computeLuminanceCached } from '../themes/colorUtils.js';
import { showConfirmDialog } from '../alertDialog.js';
import { loadSingerFile, showSingerSelectDialog, markDirty, loadAccompanimentFile } from './projectManager.js';
import { createIcon } from '../icons/iconHelper.js';
import { describeTrackBackend, ensurePluginCatalog, hasPluginCatalog } from './pluginBackend.js';
import { isPluginTrack } from '../editor/trackManager.js';
import { pitchCurveBadgeKind, PITCH_BADGE_MIXED } from '../shared/pitchControl.js';
import { beatsPerMeasureOf, isMeasureBoundary, measureNumberAt } from '../shared/timeSignature.js';
import { createPlayheadFollower } from '../shared/playheadFollow.js';
// 底部钢琴卷帘：时间轴是"唯一重绘入口"，卷帘的重绘与播放头都挂在这里。
// 循环依赖（pianoRoll 也 import 本模块的 refreshAll）只发生在函数调用层，
// 模块顶层没有互相调用，ESM 活绑定下安全。
import { renderPianoRoll, drawPianoRollPlayhead, clearPianoRollPlayhead, tickPianoRollFollow } from './pianoRoll/index.js';

export function getBeatWidth() {
  return FRAGMENT_BASE_BEAT_WIDTH * state.fragmentZoomX;
}

/**
 * Format duration in seconds to mm:ss.s format for accompaniment display.
 */
function formatAccompanimentDuration(seconds) {
  if (!seconds || seconds <= 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

// 网格层离屏缓存：网格只依赖 zoom / 主题配色 / 视口尺寸 / 拍号与 DPR。
//
// 关键：缓存**不按精确的 scrollX 键控**。分页跟随动画会在 ~220–420ms 内连续
// 改写 scrollX（约 0.7 个视口），若把 scrollX 放进键，18 帧就会重建 18 次整张
// 网格（实测重建 1.06ms vs 命中 0.21ms，是跟随掉帧的主因）。
// 改为「世界坐标锚定 + 按视口量化的页」：缓存一条覆盖 2 个视口宽的网格带，
// 锚点量化到视口边界。动画期间 scrollX 大多停留在同一页内 → 键命中 → 每帧
// 只做一次带偏移的 drawImage；跨页时最多重建一次。
let _gridCache = null;
// 缓存带宽度 = 视口宽 × 此系数。页宽 = 1 视口，因此任意 scrollX 都能在
// [anchor, anchor + 2×视口] 内取到完整的 [scrollX, scrollX + 视口] 视窗。
const GRID_STRIP_VIEWPORTS = 2;

export function invalidateGridCache() {
  _gridCache = null;
}

/** 网格带锚点：按视口宽度量化到页边界（世界 x，≥0）。 */
function _gridAnchorX(scrollX, viewportWidth) {
  if (!(viewportWidth > 0)) return 0;
  const x = Number.isFinite(scrollX) && scrollX > 0 ? scrollX : 0;
  return Math.floor(x / viewportWidth) * viewportWidth;
}

function _gridLayerKey(beatWidth, totalBeats, viewportWidth, viewportHeight, dpr, beatsPerMeasure, colors, anchorX) {
  return [
    beatWidth, totalBeats, viewportWidth, viewportHeight, dpr, beatsPerMeasure,
    // 只按页锚点 + 垂直滚动键控：横向滚动在页内不触发重建（见上方注释）。
    anchorX, state.fragmentScrollY,
    colors.bgApp, colors.gridLineMeasure, colors.gridLineMajor, colors.timeText,
  ].join('|');
}

function _buildGridLayer(key, view) {
  // 复用同一张离屏 canvas（跨页导致键变化时只重绘，不重新分配）。
  const canvas = _gridCache?.canvas || document.createElement('canvas');
  const pixelW = Math.max(1, Math.round(view.stripWidth * view.dpr));
  const pixelH = Math.max(1, Math.round(view.viewportHeight * view.dpr));
  if (canvas.width !== pixelW) canvas.width = pixelW;
  if (canvas.height !== pixelH) canvas.height = pixelH;
  const g = canvas.getContext('2d');
  if (!g) return { canvas, key };
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, pixelW, pixelH);
  g.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  g.translate(-view.anchorX, -view.viewTop);

  g.fillStyle = view.colors.bgApp;
  g.fillRect(view.anchorX, view.viewTop, view.stripWidth, view.viewportHeight);
  g.lineWidth = 1;
  const firstBeat = Math.max(0, Math.floor(view.anchorX / view.beatWidth));
  const lastBeat = Math.min(view.totalBeats, Math.ceil((view.anchorX + view.stripWidth) / view.beatWidth));
  for (let i = firstBeat; i <= lastBeat; i++) {
    const x = i * view.beatWidth;
    const isMeasureLine = isMeasureBoundary(i, view.beatsPerMeasure);
    g.strokeStyle = isMeasureLine ? view.colors.gridLineMeasure : view.colors.gridLineMajor;
    g.beginPath();
    g.moveTo(x, view.viewTop);
    g.lineTo(x, view.viewBottom);
    g.stroke();
    if (isMeasureLine && HEADER_HEIGHT >= view.viewTop) {
      const measureNum = measureNumberAt(i, view.beatsPerMeasure);
      g.fillStyle = view.colors.timeText;
      g.font = '10px sans-serif';
      g.fillText(String(measureNum), x + 2, HEADER_HEIGHT - 4);
    }
  }
  return { canvas, key };
}

// ---------------------------------------------------------------------------
// 渲染期复用缓存
// ---------------------------------------------------------------------------

// 分片底色 -> 音符条配色。computeLuminance 内部要做正则 + parseInt，
// 每帧对每个分片重算会白白吃掉 CPU；颜色种类有限，缓存即可。
const _noteFillCache = new Map();
function _getNoteFillFor(color) {
  let fill = _noteFillCache.get(color);
  if (fill === undefined) {
    fill = computeLuminanceCached(color) < 0.55
      ? 'rgba(255, 255, 255, 0.5)'
      : 'rgba(15, 15, 28, 0.45)';
    if (_noteFillCache.size > 512) _noteFillCache.clear();
    _noteFillCache.set(color, fill);
  }
  return fill;
}

// 分片音符数组的音高范围缓存。key 为 notes 数组本身（WeakMap 不阻止 GC），
// value 记录 length 以便音符增删后自动失效。
const _pitchRangeCache = new WeakMap();
const EMPTY_FRAGMENTS = [];
function _getFragmentPitchRange(notes, fragDuration) {
  const hit = _pitchRangeCache.get(notes);
  if (hit && hit.len === notes.length && hit.dur === fragDuration) return hit;
  let minPitch = 127;
  let maxPitch = 0;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n.start >= fragDuration) continue;
    if (n.pitch < minPitch) minPitch = n.pitch;
    if (n.pitch > maxPitch) maxPitch = n.pitch;
  }
  if (minPitch > maxPitch) { minPitch = 60; maxPitch = 72; }
  const res = { minPitch, maxPitch, len: notes.length, dur: fragDuration };
  _pitchRangeCache.set(notes, res);
  return res;
}

// ---------------------------------------------------------------------------
// 伴奏波形峰值缓存（金字塔）
// ---------------------------------------------------------------------------
// 之前绘制伴奏波形时对每个像素遍历其覆盖的全部 PCM 样本求峰值：一首 4 分钟
// 48kHz 音频约 1150 万样本，拖动/滚动/缩放每帧全量重算，是最大的渲染热点。
// 这里在首次绘制时按 WAVEFORM_BUCKET_SIZE 样本一桶预计算峰值，之后任何缩放
// 级别都通过 _peakInRange 取峰值：整桶查表、首尾残桶精确扫描。旧实现把"桶表"
// 限定在每像素样本数 ≥ 桶大小时的低缩放场景，放大过渡区（每像素几十到几百
// 样本）仍走逐像素扫描 —— 视口 1920px、每像素 512 样本时每帧要扫约 100 万
// 样本。桶表在所有缩放级别都更优（未构建的桶用跨步采样给近似峰值），故不再
// 区分。WeakMap 以 singer 对象为 key，轨道删除即随之回收；audioBuffer 引用
// 变化（重新加载音频）时自动失效重建。
//
// 初始化不再"一口气"同步扫完整个 PCM：一首 4 分钟 48kHz 伴奏约 1150 万样本，
// 同步构建会让打开工程/首次绘制明显卡住。现在按片（约 26 万样本/片）在空闲
// 回调里增量构建；构建完成前，未就绪的桶用跨步采样给出近似峰值（视觉上与精确
// 值几乎无差），全部就绪后 version 自增（波形条带缓存据此自动重建，见下方
// 条带缓存说明）并补一帧重绘。
const WAVEFORM_BUCKET_SIZE = 512;
const WAVEFORM_BUILD_BUCKETS_PER_SLICE = 512; // 512 桶 × 512 样本 ≈ 26 万样本/片
const _waveformPeakCache = new WeakMap();

function _scheduleWaveformBuild(entry) {
  if (entry.scheduled) return;
  entry.scheduled = true;
  const run = () => {
    entry.scheduled = false;
    _buildWaveformPeakSlice(entry);
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(run, { timeout: 120 });
  } else {
    const timer = setTimeout(run, 16);
    // Node/jsdom 环境下别让增量构建的定时器拖住进程退出（浏览器返回 number，无 unref）
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
}

function _buildWaveformPeakSlice(entry) {
  const { buf, peaks, bucketSize } = entry;
  const bucketCount = peaks.length;
  const end = Math.min(bucketCount, entry.builtBuckets + WAVEFORM_BUILD_BUCKETS_PER_SLICE);
  const peakArr = peaks;
  for (let b = entry.builtBuckets; b < end; b++) {
    const start = b * bucketSize;
    const stop = Math.min(start + bucketSize, buf.length);
    let peak = 0;
    for (let i = start; i < stop; i++) {
      const v = buf[i] < 0 ? -buf[i] : buf[i];
      if (v > peak) peak = v;
    }
    peakArr[b] = peak;
  }
  entry.builtBuckets = end;
  if (end < bucketCount) {
    _scheduleWaveformBuild(entry);
    return;
  }
  // 精确峰值全部就绪：版本自增让波形条带缓存键变化（近似波形自动换成精确波形），
  // 再补一帧重绘。
  entry.version++;
  try { renderFragmentTimeline(); } catch (_) { /* 时间线可能已销毁 */ }
}

function _getWaveformPeaks(singer) {
  const buf = singer.audioBuffer;
  if (!buf || buf.length === 0) return null;
  let entry = _waveformPeakCache.get(singer);
  if (entry && entry.buf === buf) {
    if (entry.builtBuckets < entry.peaks.length) _scheduleWaveformBuild(entry);
    return entry;
  }
  const bucketCount = Math.ceil(buf.length / WAVEFORM_BUCKET_SIZE);
  entry = {
    buf,
    bucketSize: WAVEFORM_BUCKET_SIZE,
    peaks: new Float32Array(bucketCount),
    builtBuckets: 0,
    scheduled: false,
    // 波形条带缓存键的一部分：精确峰值替换近似峰值时自增，条带随之重建。
    version: 0,
  };
  _waveformPeakCache.set(singer, entry);
  _scheduleWaveformBuild(entry);
  return entry;
}

/** 取 [sampleStart, sampleEnd) 范围峰值：整桶查表，首尾残桶与未构建桶直接扫描。 */
function _peakInRange(entry, buf, sampleStart, sampleEnd) {
  const { peaks, bucketSize } = entry;
  let peak = 0;
  const scan = (from, to, stride = 1) => {
    for (let i = from; i < to; i += stride) {
      const v = buf[i] < 0 ? -buf[i] : buf[i];
      if (v > peak) peak = v;
    }
  };
  if (sampleEnd <= sampleStart) return 0;
  const firstBucket = Math.floor(sampleStart / bucketSize);
  const lastBucket = Math.floor((sampleEnd - 1) / bucketSize);
  if (firstBucket === lastBucket) {
    scan(sampleStart, sampleEnd);
    return peak;
  }
  scan(sampleStart, (firstBucket + 1) * bucketSize);
  // 未构建的桶：跨步采样给近似峰值（构建完成后同一位置会变成精确值）。
  const approxStride = Math.max(8, bucketSize >> 4);
  for (let b = firstBucket + 1; b < lastBucket; b++) {
    if (b < entry.builtBuckets) {
      if (peaks[b] > peak) peak = peaks[b];
    } else {
      scan(b * bucketSize, (b + 1) * bucketSize, approxStride);
    }
  }
  scan(lastBucket * bucketSize, sampleEnd);
  return peak;
}

// ---------------------------------------------------------------------------
// 伴奏波形离屏条带缓存：与网格层同一策略（世界坐标锚定 + 按视口量化分页），
// 但锚定在「块内坐标」上。
// ---------------------------------------------------------------------------
// 播放头分页跟随 / 拖拽平移会连续 ~18 帧改写 scrollX，每帧都触发整条时间轴重绘。
// 旧实现每帧都对视口内每个像素列重算峰值并 stroke 一条几千段的竖线路径 —— 即使
// 峰值已经查表，长路径 stroke 本身也是毫秒级开销，伴奏轨道因此成为平移掉帧主因。
// 波形竖线只取决于「块内像素列 → 样本区间」的映射（buf.length / accWidth），与
// 块的世界位置 accX 无关：拖动伴奏StartTime只平移块，波形内容一字不变。因此条带
// 按**块内坐标**绘制与键控：
//   · 条带覆盖 2 个视口宽（复用 GRID_STRIP_VIEWPORTS，页宽 = 1 视口）、高度恰为
//     一块伴奏块（FRAGMENT_HEIGHT，块内局部坐标，blit 时落到 fragY）；
//   · 键 = accWidth + 块内页锚点 anchorRel + dpr/视口宽/主题描边色/峰值表 version：
//     页内平移、拖动 StartTime（accX 变化不改键）都命中 → 每帧只做一次带偏移的
//     drawImage；跨页、缩放（accWidth 变）、音频重载、峰值表建完时才重建；
//   · buffer 引用单独比对（重载音频即换键）。
// 每个伴奏行各留一条（同时可见的行数很少，按插入序逐出最旧条目控制驻留）。
const WAVEFORM_STRIP_MAX_ENTRIES = 4;
const _waveformStripCache = new Map();

/** 主题/音频等批量失效时调用；常规变化走键比对，无需手动失效。 */
export function invalidateWaveformStrips() {
  _waveformStripCache.clear();
}

/**
 * 取伴奏波形条带：命中直接返回 blit 记录，未命中重建一次（成本 ≈ 旧实现的单帧绘制）。
 *
 * @param scrollX 当前视口左缘（世界 x）；块内锚点 = 视口左缘相对块起点量化到页边界。
 */
function _getWaveformStrip(singer, dpr, accX, accWidth, scrollX, viewportWidth, stroke) {
  const buf = singer.audioBuffer;
  if (!buf || buf.length === 0) return null;
  const peakEntry = _getWaveformPeaks(singer);
  if (!peakEntry) return null;
  const stripWidth = viewportWidth * GRID_STRIP_VIEWPORTS;
  // 块内坐标：rel = 视口左缘落在块内的位置（可为负：块起点已在视口左侧）。
  const rel = scrollX - accX;
  const anchorRel = Math.floor(rel / viewportWidth) * viewportWidth;
  const key = [
    accWidth, anchorRel, stripWidth, dpr, viewportWidth, stroke, peakEntry.version,
  ].join('|');
  const hit = _waveformStripCache.get(singer.id);
  if (hit && hit.key === key && hit.buf === buf) return hit;

  const pixelW = Math.max(1, Math.round(stripWidth * dpr));
  const pixelH = Math.max(1, Math.round(FRAGMENT_HEIGHT * dpr));
  // 复用旧位图：键变化最常见的是分页/缩放，位图尺寸多半不变，免重新分配。
  const cv = (hit && hit.buf === buf && hit.canvas.width === pixelW && hit.canvas.height === pixelH)
    ? hit.canvas
    : document.createElement('canvas');
  cv.width = pixelW;
  cv.height = pixelH;
  const g = cv.getContext('2d');
  if (!g) return null;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, stripWidth, FRAGMENT_HEIGHT);
  // 条带内 x/y 都是块内局部坐标：第 px 列竖线画在 x=px，blit 时 (anchorRel → 世界 accX+anchorRel，0 → fragY)。
  g.translate(-anchorRel, 0);

  const samplesPerPixel = Math.max(1, Math.floor(buf.length / accWidth));
  const midY = FRAGMENT_HEIGHT / 2;
  const maxAmp = FRAGMENT_HEIGHT / 2 - 4;
  // 列范围与旧逐帧实现一致（±1px 防御 stroke 半像素与 dpr 缩放）：可见块内区间
  // ⊆ [anchorRel, anchorRel + stripWidth]，blit 后可见像素与逐帧重画完全相同。
  const pxStart = Math.max(0, Math.floor(anchorRel) - 1);
  const pxEnd = Math.min(accWidth - 1, Math.ceil(anchorRel + stripWidth) + 1);
  g.strokeStyle = stroke;
  g.lineWidth = 1;
  g.beginPath();
  for (let px = pxStart; px <= pxEnd; px++) {
    const sampleStart = Math.floor(px * samplesPerPixel);
    const sampleEnd = Math.min(sampleStart + samplesPerPixel, buf.length);
    const peak = _peakInRange(peakEntry, buf, sampleStart, sampleEnd);
    const barH = peak * maxAmp;
    g.moveTo(px, midY - barH);
    g.lineTo(px, midY + barH);
  }
  g.stroke();

  if (!hit && _waveformStripCache.size >= WAVEFORM_STRIP_MAX_ENTRIES) {
    // Map 迭代序 = 插入序：逐出最旧条目（与音符精灵缓存同一策略）。
    const oldest = _waveformStripCache.keys().next();
    if (!oldest.done) _waveformStripCache.delete(oldest.value);
  }
  const record = { key, canvas: cv, buf, anchorRel, stripWidth };
  _waveformStripCache.set(singer.id, record);
  return record;
}

/** 每帧构建一次 singerId -> fragments 索引，替代 singers.forEach 内的 O(N) filter。 */
function _groupFragmentsBySinger(fragments) {
  const map = new Map();
  for (let i = 0; i < fragments.length; i++) {
    const f = fragments[i];
    let arr = map.get(f.singerId);
    if (!arr) { arr = []; map.set(f.singerId, arr); }
    arr.push(f);
  }
  return map;
}

// ---------------------------------------------------------------------------
// 分片音符预览精灵缓存
// 拖动分片时每帧都会重绘整条时间轴，而每个分片的音符条可能成百上千 ——
// 直接逐条 fillRect 是拖动掉帧的主因。音符在「拖动/滚动」期间内容不变，
// 只是整体平移，因此可以预渲染成离屏精灵，之后每帧只做一次 drawImage。
// ---------------------------------------------------------------------------
const NOTE_SPRITE_MIN_NOTES = 24;
const NOTE_SPRITE_MAX_ENTRIES = 96;
// 精灵位图分辨率必须与「当前缩放后的屏宽」解耦：
//   旧实现把缓存键写成精确的 cssW（= fragWidth），Ctrl+滚轮每缩放一点，屏宽就
//   变一点 → 每个可见分片每帧都 cache miss，于是每帧都新建一张离屏 canvas 并把
//   分片里所有音符重画一遍。缩放 60 帧 = 60×N 次位图分配（数 MB/帧），帧时间
//   直接飙到几十毫秒，表现为"缩放不跟手"，而滚动时屏宽不变所以完全正常。
//   现在改为：位图按「当前屏宽 × 2」建一次，之后只要分辨率够用就直接
//   drawImage 缩放复用（缩小属降采样、轻微放大属插值，观感无损）。
//   连续放大时屏宽必须翻倍才会触发下一次重建：0.25×→4× 全程每个分片只重建 4 次，
//   其余帧零分配；缩小方向永不重建。
const NOTE_SPRITE_MAX_CSS_W = 3072; // 位图上限：64 拍分片在 4× 缩放下屏宽上万 px，
                                    // 不设上限会瞬间分配出十几 MB 的位图
const NOTE_SPRITE_MIN_CSS_W = 24;   // 极小分片（<24px）没必要为它建位图
const NOTE_SPRITE_GROWTH = 2;       // 建图时超采样倍数 = 下一次重建前的放大余量
// 缓存总字节预算：条目数不是好的内存度量（一张 3072px 宽的位图在 dpr=2 下约
// 1.4MB）。超预算整表清空（与旧的条目数上限同一策略），避免长工程缩放浏览时
// 驻留位图无限增长。
const NOTE_SPRITE_MAX_BYTES = 48 * 1024 * 1024;
let _noteSpriteCache = new Map();
let _noteSpriteCacheBytes = 0;
// 分片音符内容指纹缓存（精灵缓存的失效判据，详见 _notesFingerprint 的说明）。
// 声明必须早于 invalidateFragmentNoteSprites：转译后的 CJS 里 const 不提升，
// 放后面会让 clear() 拿到 undefined。
const _notesFingerprintCache = new WeakMap();
// 记录当前缓存过指纹的 notes 数组引用，供 invalidateFragmentNoteSprites 逐键
// 删除（jsdom 的 WeakMap 实例没有 clear()，见该函数注释）。
const _trackedNotesArrays = new Set();

/** 当前屏宽下精灵至少需要的 CSS 宽度（夹到 [MIN, MAX]，MAX 之上不再重建）。 */
function _spriteNeedWidth(fragWidth) {
  return Math.min(NOTE_SPRITE_MAX_CSS_W, Math.max(NOTE_SPRITE_MIN_CSS_W, fragWidth));
}

/** 分片音符内容或主题变化后调用，强制重建精灵。 */
export function invalidateFragmentNoteSprites() {
  _noteSpriteCache.clear();
  _noteSpriteCacheBytes = 0;
  // 指纹缓存与精灵缓存同源（都是"内容是否变了"的判据）：只清精灵不清指纹，
  // 复用同一 notes 数组的调用方（测试重置工程、undo 后重放同一数组等）会拿到
  // 陈旧指纹，精灵永远命中旧位图。
  // 不用 WeakMap.clear()：jsdom（测试环境）的 WeakMap 实例没有 clear 方法
  // （原生 Node / Chromium 才有），逐键删除在两种环境都成立。
  for (const notes of _trackedNotesArrays) {
    _notesFingerprintCache.delete(notes);
  }
  _trackedNotesArrays.clear();
}

/** 单张精灵位图的近似字节数（RGBA 4 字节/像素）。 */
function _spriteBytes(cssW, dpr) {
  return Math.max(1, Math.floor(cssW * dpr)) * Math.max(1, Math.floor(FRAGMENT_HEIGHT * dpr)) * 4;
}

function _buildNoteSprite(fragment, cssW, fragDuration, dpr) {
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.floor(cssW * dpr));
  cv.height = Math.max(1, Math.floor(FRAGMENT_HEIGHT * dpr));
  const c2 = cv.getContext('2d');
  if (!c2) return null;
  c2.setTransform(dpr, 0, 0, dpr, 0, 0);
  // 不在这里做圆角裁剪：位图分辨率与屏幕显示宽度不再相等（见 _spriteNeedWidth），
  // 位图内的圆角半径在缩放后会被拉伸成椭圆/超大圆角。改为绘制时用分片自身的
  // roundRect 裁剪（半径恒为 6px），位图只负责音符条本身。
  const notes = fragment.notes;
  const midiAreaTop = 22;
  const midiAreaHeight = FRAGMENT_HEIGHT - 26;
  const { minPitch, maxPitch } = _getFragmentPitchRange(notes, fragDuration);
  const pitchRange = Math.max(maxPitch - minPitch + 1, 6);
  const noteFill = _getNoteFillFor(fragment.color);
  const noteH = Math.max(2, midiAreaHeight / pitchRange);
  c2.fillStyle = noteFill;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    if (note.start >= fragDuration) continue;
    const noteEnd = Math.min(note.start + note.duration, fragDuration);
    const noteX = (note.start / fragDuration) * cssW;
    const noteW = Math.max(1, ((noteEnd - note.start) / fragDuration) * cssW);
    if (noteX + noteW < 0 || noteX > cssW) continue;
    const noteY = midiAreaTop + ((maxPitch - note.pitch) / pitchRange) * midiAreaHeight;
    c2.fillRect(noteX, noteY, noteW, noteH);
  }
  return cv;
}

// ---------------------------------------------------------------------------
// 分片音符内容指纹（精灵缓存的失效判据）
// ---------------------------------------------------------------------------
// 精灵缓存旧键只比较 notes.length / duration / color / dpr：在**同一数组内**
// 改音符（底部钢琴卷帘的全部编辑路径：移动、改长度、量化、歌词、删除后补回）
// 时长度不变、分片时长也不变，键完全命中 → 时间轴上的分片块一直显示旧音符
// 预览。改成携带与顺序无关的内容指纹：
//   · 指纹 = 每个音符 "start|duration|pitch"（定长 6 位小数）的排序拼接；
//   · 按 notes 数组引用缓存：引用变化（load / undo / 编辑器回写）即重扫；
//   · 同一数组原地改写时先比缓存串、不同才重扫。只读帧（平移/跟随/悬停）
//     是 O(n) 读 + 一次字符串比较，无分配；内容变化（哪怕只动一个音符）
//     指纹必然不同 → 精灵重建。
// 缓存本体 _notesFingerprintCache 声明在精灵缓存旁（见上），这里只放函数。

function _notesFingerprint(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return '';
  const parts = new Array(notes.length);
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n) { parts[i] = 'null'; continue; }
    parts[i] = `${Number(n.start).toFixed(6)}|${Number(n.duration).toFixed(6)}|${n.pitch}`;
  }
  parts.sort();
  return parts.join(';');
}

function _getCachedNotesFingerprint(notes) {
  const hit = _notesFingerprintCache.get(notes);
  // 只有"数组引用未变 **且内容指纹也未变**"才能复用缓存。
  // notes 数组常被原地改写（卷帘编辑、undo 重放），引用相同不代表内容相同；
  // 只比引用会永远命中旧指纹，精灵缓存 consequently 吞掉编辑。
  // 这里每次都用当前内容重算指纹再比较：内容不变时重算结果与缓存相同，
  // 缓存仍有效；内容变化时重算结果不同，自动走重算路径更新缓存。
  if (hit && hit.arr === notes && hit.fp === _notesFingerprint(notes)) return hit.fp;
  const fp = _notesFingerprint(notes);
  _notesFingerprintCache.set(notes, { arr: notes, fp });
  _trackedNotesArrays.add(notes);
  return fp;
}

function _getNoteSprite(fragment, fragWidth, fragDuration, dpr) {
  const notes = fragment.notes;
  if (!notes || notes.length < NOTE_SPRITE_MIN_NOTES) return null;
  const needW = _spriteNeedWidth(fragWidth);
  const hit = _noteSpriteCache.get(fragment.id);
  // 内容指纹：与顺序无关的 "start|duration|pitch" 拼接。按 notes 数组引用缓存，
  // 引用变化（load / undo / 编辑器回写）即重扫；同一数组原地改写（卷帘的全部
  // 编辑路径）时先比缓存串、不同才重扫 —— 只读帧（平移/跟随/悬停）零分配。
  // 内容变化 → 指纹必然改变 → 精灵重建，时间轴预览不再显示旧音符。
  const fp = _getCachedNotesFingerprint(notes);
  // 命中条件：内容未变，且位图分辨率 ≥ 当前需求。
  // 位图比需求大是好事（缩小/轻微放大都直接插值复用），不要为此重建 ——
  // 旧实现要求精确相等，导致缩放时每帧重建全部精灵。
  if (hit && hit.w >= needW && hit.color === fragment.color
      && hit.fp === fp && hit.dur === fragDuration && hit.dpr === dpr) {
    // 刷新新近度：Map 迭代序 = 插入序，delete + set 把命中条目移到尾部，
    // 逐出才是真正的 LRU（不刷新的话只是按重建时间的 FIFO）。
    _noteSpriteCache.delete(fragment.id);
    _noteSpriteCache.set(fragment.id, hit);
    return hit.canvas;
  }
  // 重建分辨率取「当前需求 × 超采样」与「旧位图分辨率」的较大者：
  // 内容变化（改色/加音符）触发重建时不要顺手把分辨率降下来，否则随后放大又要重建一次。
  const buildW = Math.min(
    NOTE_SPRITE_MAX_CSS_W,
    Math.max(needW * NOTE_SPRITE_GROWTH, hit ? hit.w : 0),
  );
  const cv = _buildNoteSprite(fragment, buildW, fragDuration, dpr);
  if (!cv) return null;
  // 记账：替换旧条目时先扣掉它的占用，并把旧条目从 Map 里摘掉——
  // 下面的逐出循环若命中同一个 key（旧条目可能恰是最老的），会对它再扣一次。
  if (hit) {
    _noteSpriteCacheBytes -= _spriteBytes(hit.w, hit.dpr);
    _noteSpriteCache.delete(fragment.id);
  }
  const bytes = _spriteBytes(buildW, dpr);
  // 超预算时逐出最久未用的条目（头部 = 上次 use/build 最早；命中路径已把
  // 新近度移到尾部）。旧实现整体 clear()：长项目跨多片段平移时会把
  // 全部精灵一次丢光、随后反复重建。
  while (_noteSpriteCache.size >= NOTE_SPRITE_MAX_ENTRIES
      || _noteSpriteCacheBytes + bytes > NOTE_SPRITE_MAX_BYTES) {
    const oldest = _noteSpriteCache.keys().next();
    if (oldest.done) break;
    const evicted = _noteSpriteCache.get(oldest.value);
    _noteSpriteCacheBytes -= _spriteBytes(evicted.w, evicted.dpr);
    _noteSpriteCache.delete(oldest.value);
  }
  _noteSpriteCache.set(fragment.id, {
    canvas: cv, w: buildW, color: fragment.color,
    fp, dur: fragDuration, dpr,
  });
  _noteSpriteCacheBytes += bytes;
  return cv;
}

function _ensureCanvasSize(canvas, cssW, cssH, dpr) {
  const pixelW = Math.floor(cssW * dpr);
  const pixelH = Math.floor(cssH * dpr);
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }
  const expectedStyleW = cssW + 'px';
  const expectedStyleH = cssH + 'px';
  if (canvas.style.width !== expectedStyleW || canvas.style.height !== expectedStyleH) {
    canvas.style.width = expectedStyleW;
    canvas.style.height = expectedStyleH;
  }
}

// 截断结果缓存：key 为 字体 + maxWidth + 文本。每个可见分片每帧调用 2 次
// drawClippedText，文本超宽时二分查找要 ~log₂n 次 measureText；分片多且标签
// 长时拖动会累积。截断结果只取决于 (文本, 字体, maxWidth)，缓存即可。
const _textClipCache = new Map();

function _getClippedDisplay(ctx, text, maxWidth) {
  let display = text == null ? '' : String(text);
  if (ctx.measureText(display).width <= maxWidth) return display;
  const key = `${ctx.font}\u0000${maxWidth}\u0000${display}`;
  let cached = _textClipCache.get(key);
  if (cached === undefined) {
    const ellipsis = '…';
    let lo = 0, hi = display.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(display.slice(0, mid) + ellipsis).width <= maxWidth) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    cached = display.slice(0, lo) + ellipsis;
    if (_textClipCache.size > 512) _textClipCache.clear();
    _textClipCache.set(key, cached);
  }
  return cached;
}

/**
 * Draw text clipped to a rounded rectangle with horizontal ellipsis.
 * If the text is wider than maxWidth, it is truncated and ends with "…".
 * `x`, `y` is the text baseline; the clipping rect is (cx, cy, cw, ch).
 */
function drawClippedText(ctx, text, x, y, maxWidth, clipRect) {
  const { x: cx, y: cy, w: cw, h: ch } = clipRect;
  ctx.save();
  if (clipRect) {
    ctx.beginPath();
    ctx.rect(cx, cy, cw, ch);
    ctx.clip();
  }
  ctx.fillText(_getClippedDisplay(ctx, text, maxWidth), x, y);
  ctx.restore();
}

// 时间轴尺寸的唯一计算入口：syncFragmentScroll 与 renderFragmentTimeline
// 都需要 totalBeats / 虚拟宽度 / 内容高度，抽一次避免两处重复遍历与漂移。
function _computeTimelineMetrics(singers, fragments, beatWidth, bpm = state.project ? state.project.bpm : 120) {
  const fragmentMaxBeat = fragments.reduce((max, f) => Math.max(max, f.startTime + f.duration), 0);
  const accompanimentMaxBeat = singers.reduce((max, singer) => {
    if (singer.type !== 'accompaniment' || !singer.audioDuration) return max;
    const endBeat = (singer.accompanimentStartTime || 0)
      + singer.audioDuration / 60 * bpm;
    return Math.max(max, endBeat);
  }, 0);
  const maxBeat = Math.max(fragmentMaxBeat, accompanimentMaxBeat);
  const totalBeats = Math.max(64, Math.ceil((maxBeat + 256) / 64) * 64);
  return {
    beatWidth,
    bpm,
    totalBeats,
    canvasWidth: totalBeats * beatWidth,
    contentHeight: singers.length * SINGER_ROW_HEIGHT + HEADER_HEIGHT,
  };
}

let _lastCanvasTransform = '';
// 最近一次渲染时的视口宽度（px）。播放头的分页跟随每帧都要它，而
// `dom.fragmentContainer.clientWidth` 会触发同步 layout —— 缓存下来只在渲染时刷新。
let _lastViewportWidth = 0;
// 最近一次渲染算出的时间轴 metrics。分页跟随的 _getMaxScrollX 会在跳转规划时
// 读取滚动上限；内容尺寸只在渲染时变化，没必要每次重新遍历全部片段/歌手。
let _lastTimelineMetrics = null;

export function syncFragmentScroll(metrics) {
  let m = metrics;
  if (!m) {
    const singers = trackManager.getSingers();
    const fragments = trackManager.getFragments();
    m = _computeTimelineMetrics(singers, fragments, getBeatWidth());
    _lastTimelineMetrics = m;
  }
  const containerW = m.viewportWidth ?? dom.fragmentContainer.clientWidth;
  const containerH = m.viewportHeight ?? dom.fragmentContainer.clientHeight;

  state.fragmentScrollX = Math.max(0, Math.min(state.fragmentScrollX, m.canvasWidth - containerW));
  state.fragmentScrollY = Math.max(0, Math.min(state.fragmentScrollY, m.contentHeight - containerH));

  // fragment canvas 应用 translate 变换以实现滚动；
  // playhead canvas 不再应用 translate，改为固定覆盖可视区域，
  // 绘制时由 drawPlayheadLine 自行减去 scrollX（避免大 canvas clearRect 卡顿）。
  // Canvas is viewport-sized. Scrolling is applied to the drawing transform,
  // never by moving or enlarging the backing store.
  // 仅在值变化时写 style，避免每帧触发无意义的样式失效。
  if (_lastCanvasTransform !== 'none') {
    dom.fragmentCanvas.style.transform = 'none';
    _lastCanvasTransform = 'none';
  }
  dom.singerListEl.scrollTop = state.fragmentScrollY;
}

// 读屏摘要的文案只由片段/歌手数量与语言决定：缓存拼好的字符串，
// 避免拖拽/缩放的高频渲染每帧都做 i18n 查询与模板构造。
// 注意仍要每帧调用 announce —— 它内部依赖"同文案 + 节流窗口"的重复播报语义
// （见 shared 的零宽哨兵实现），这里只跳过字符串构造，不改变播报行为。
let _lastA11yText = { key: '', text: '' };

export function renderFragmentTimeline() {
  const ctx = dom.fragmentCanvas.getContext('2d');
  const singers = trackManager.getSingers();
  const fragments = trackManager.getFragments();
  const dpr = window.devicePixelRatio || 1;

  // U3：读屏播报（内容相同/过频时 announce 内部自动跳过）
  const a11yKey = `${fragments.length}|${singers.length}|${getLocale()}`;
  if (_lastA11yText.key !== a11yKey) {
    _lastA11yText = {
      key: a11yKey,
      text: t('main.a11yFragmentTimelineStatus', {
        fragments: fragments.length,
        singers: singers.length,
      }),
    };
  }
  announce('fragment-canvas-a11y-status', _lastA11yText.text);

  const beatWidth = getBeatWidth();
  const metrics = _computeTimelineMetrics(singers, fragments, beatWidth);
  _lastTimelineMetrics = metrics;
  const totalBeats = metrics.totalBeats;
  const virtualWidth = metrics.canvasWidth;
  const contentHeight = metrics.contentHeight;
  const viewportWidth = Math.max(1, dom.fragmentContainer.clientWidth || 1);
  const viewportHeight = Math.max(1, dom.fragmentContainer.clientHeight || contentHeight || 1);
  // 供播放头的分页跟随复用（它每帧都要视口宽度）：clientWidth 是同步 layout 读取，
  // 在播放循环里每帧读一次会平白多一次强制重排。渲染时记下来，跟随只读缓存。
  _lastViewportWidth = viewportWidth;

  // Keep the backing stores bounded by the viewport. Long MIDI projects only
  // increase virtualWidth, not canvas.width, avoiding Chromium's canvas limit.
  _ensureCanvasSize(dom.fragmentCanvas, viewportWidth, viewportHeight, dpr);
  _ensureCanvasSize(dom.fragmentPlayheadCanvas, viewportWidth, viewportHeight, dpr);

  state.fragmentScrollX = Math.max(0, Math.min(state.fragmentScrollX, virtualWidth - viewportWidth));
  state.fragmentScrollY = Math.max(0, Math.min(state.fragmentScrollY, contentHeight - viewportHeight));
  syncFragmentScroll({ ...metrics, viewportWidth, viewportHeight });

  // Clear in device-independent viewport coordinates, then translate the
  // world timeline into the viewport. Existing fragment drawing remains in
  // world coordinates and is clipped by the viewport backing store.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, viewportWidth, viewportHeight);
  ctx.translate(-state.fragmentScrollX, -state.fragmentScrollY);

  const c = getCanvasColors();
  const beatsPerMeasure = beatsPerMeasureOf(state.project.timeSignature);
  const _viewLeft = state.fragmentScrollX;
  const _viewRight = state.fragmentScrollX + viewportWidth;
  const _viewTop = state.fragmentScrollY;
  const _viewBottom = state.fragmentScrollY + viewportHeight;

  // 网格层走离屏缓存（键见 _gridLayerKey）：命中时只 blit 一次，
  // 不再逐帧重画所有可见分割线。缓存按世界坐标锚定、覆盖 2 个视口宽，
  // 因此分页动画在页内滚动时键不变 → 只做带偏移的 drawImage，不重建。
  const anchorX = _gridAnchorX(state.fragmentScrollX, viewportWidth);
  const stripWidth = viewportWidth * GRID_STRIP_VIEWPORTS;
  const gridKey = _gridLayerKey(beatWidth, totalBeats, viewportWidth, viewportHeight, dpr, beatsPerMeasure, c, anchorX);
  if (!_gridCache || _gridCache.key !== gridKey) {
    _gridCache = _buildGridLayer(gridKey, {
      colors: c,
      beatWidth,
      totalBeats,
      beatsPerMeasure,
      viewportWidth,
      viewportHeight,
      stripWidth,
      dpr,
      anchorX,
      viewTop: _viewTop,
      viewBottom: _viewBottom,
    });
  }
  // 源矩形取缓存带里对应当前 scrollX 的那一屏，目标始终是视口原点。
  // 注意 ctx 已 translate(-scrollX,-scrollY)，故目标用世界坐标 _viewLeft/_viewTop。
  const srcX = (_viewLeft - anchorX) * dpr;
  const srcW = viewportWidth * dpr;
  const srcH = viewportHeight * dpr;
  ctx.drawImage(_gridCache.canvas, srcX, 0, srcW, srcH, _viewLeft, _viewTop, viewportWidth, viewportHeight);

  singers.forEach((singer, index) => {
    const y = index * SINGER_ROW_HEIGHT + HEADER_HEIGHT;
    if (y + SINGER_ROW_HEIGHT < _viewTop || y > _viewBottom) return;
    ctx.fillStyle = c.bgElevated;
    ctx.fillRect(_viewLeft, y, viewportWidth, SINGER_ROW_HEIGHT - 2);
    ctx.strokeStyle = c.borderSubtle;
    ctx.beginPath();
    ctx.moveTo(_viewLeft, y + SINGER_ROW_HEIGHT - 2);
    ctx.lineTo(_viewRight, y + SINGER_ROW_HEIGHT - 2);
    ctx.stroke();
  });

  // Draw vertical measure lines through track rows. These sit above track
  // backgrounds (so they remain visible when a track row is filled) but below
  // fragments (so fragments still cover them). Only measure boundaries are
  // drawn — minor beat lines would be too noisy inside dense tracks.
  const _firstBeat = Math.max(0, Math.floor(_viewLeft / beatWidth));
  const _lastBeat = Math.min(totalBeats, Math.ceil(_viewRight / beatWidth));
  ctx.save();
  ctx.globalAlpha = 0.25;
  ctx.lineWidth = 1;
  for (let i = _firstBeat; i <= _lastBeat; i++) {
    if (!isMeasureBoundary(i, beatsPerMeasure)) continue;
    const x = i * beatWidth;
    ctx.beginPath();
    ctx.moveTo(x, HEADER_HEIGHT);
    ctx.lineTo(x, _viewBottom);
    ctx.stroke();
  }
  ctx.restore();

  // Draw dynamic content (fragments) on top of cached grid
  // Visible bounds were computed above; skip offscreen dynamic content.
  // 每帧只做一次分组，避免 singers × fragments 的重复 filter（歌手轨道渲染热点）。
  const fragmentsBySinger = _groupFragmentsBySinger(fragments);
  singers.forEach((singer, index) => {
    const y = index * SINGER_ROW_HEIGHT + HEADER_HEIGHT;
    // 跳过整行不在可视区域的 singer
    if (y + SINGER_ROW_HEIGHT < _viewTop || y > _viewBottom) return;

    const isAccompaniment = singer.type === 'accompaniment';
    const singerFragments = fragmentsBySinger.get(singer.id) || EMPTY_FRAGMENTS;

    // For accompaniment tracks, render the audio as a continuous waveform block
    if (isAccompaniment) {
      const accStartBeat = singer.accompanimentStartTime || 0;
      const accDuration = singer.audioDuration || 0;
      const accDurationBeats = (accDuration / 60) * state.project.bpm;
      const accX = accStartBeat * beatWidth;
      const accWidth = Math.max(2, accDurationBeats * beatWidth);

      // Skip if not visible
      if (accX + accWidth < _viewLeft || accX > _viewRight) {
        // Still show empty state if no audio
      } else {
        const fragY = y + 4;
        const radius = 6;

        // Rounded rect fill with accompaniment color
        ctx.fillStyle = (singer.color || c.accent) + '99';
        ctx.beginPath();
        ctx.roundRect(accX, fragY, accWidth, FRAGMENT_HEIGHT, radius);
        ctx.fill();

        // Rounded rect stroke
        ctx.strokeStyle = singer.color || c.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(accX, fragY, accWidth, FRAGMENT_HEIGHT, radius);
        ctx.stroke();

        // Draw waveform-like pattern if audioBuffer is available.
        // 波形走离屏条带缓存（键见 _getWaveformStrip，块内坐标锚定）：页内平移、
        // 播放头跟随动画、拖动伴奏StartTime命中时每帧只做一次带偏移的 drawImage；
        // 缩放/跨页/音频重载/峰值表建完时才重建一次。blit 后的可见像素与旧逐帧
        // 重画完全一致。
        if (singer.audioBuffer && singer.audioBuffer.length > 0) {
          const strip = _getWaveformStrip(
            singer, dpr, accX, accWidth, state.fragmentScrollX, viewportWidth,
            c.fragmentText || '#fff',
          );
          if (strip) {
            ctx.save();
            ctx.beginPath();
            ctx.roundRect(accX, fragY, accWidth, FRAGMENT_HEIGHT, radius);
            ctx.clip();
            // 只 blit 可见的块内区间（±1px 防御半像素边，与旧逐帧实现的列范围一致），
            // 圆角裁剪保持不变，与旧实现一样裁掉块四角处的波形。
            const rel = state.fragmentScrollX - accX;
            const bx0 = Math.max(0, strip.anchorRel, Math.max(0, rel) - 1);
            const bx1 = Math.min(accWidth, rel + viewportWidth + 1, strip.anchorRel + strip.stripWidth);
            if (bx1 > bx0) {
              ctx.drawImage(
                strip.canvas,
                (bx0 - strip.anchorRel) * dpr, 0, (bx1 - bx0) * dpr, FRAGMENT_HEIGHT * dpr,
                accX + bx0, fragY, bx1 - bx0, FRAGMENT_HEIGHT,
              );
            }
            ctx.restore();
          }
        }

        // Label
        const labelInsetX = 6;
        const labelClipRect = { x: accX, y: fragY, w: accWidth, h: FRAGMENT_HEIGHT };
        const labelMaxWidth = Math.max(0, accWidth - labelInsetX * 2);

        ctx.fillStyle = c.fragmentText;
        ctx.font = '11px sans-serif';
        drawClippedText(
          ctx,
          singer.audioFileName || t('main.accompanimentTrack'),
          accX + labelInsetX,
          y + 16,
          labelMaxWidth,
          labelClipRect,
        );

        ctx.fillStyle = c.fgMuted;
        ctx.font = '10px sans-serif';
        drawClippedText(
          ctx,
          formatAccompanimentDuration(accDuration),
          accX + labelInsetX,
          y + 36,
          labelMaxWidth,
          labelClipRect,
        );
      }
    }

    singerFragments.forEach(fragment => {
      const fragX = fragment.startTime * beatWidth;
      const fragWidth = fragment.duration * beatWidth;
      // 跳过不可见分片（在可视区域左右两侧之外）
      if (fragX + fragWidth < _viewLeft || fragX > _viewRight) return;
      const fragY = y + 4;
      const radius = 6;

      // Rounded rect fill
      ctx.fillStyle = fragment.color + 'cc';
      ctx.beginPath();
      ctx.roundRect(fragX, fragY, fragWidth, FRAGMENT_HEIGHT, radius);
      ctx.fill();

      // Rounded rect stroke
      ctx.strokeStyle = fragment.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(fragX, fragY, fragWidth, FRAGMENT_HEIGHT, radius);
      ctx.stroke();

      // MIDI note visualization
      if (fragment.notes && fragment.notes.length > 0) {
        // 音符较多时复用离屏精灵，拖动/滚动/缩放时每帧只做一次 drawImage。
        // 精灵位图分辨率与屏宽解耦（见 _spriteNeedWidth），因此这里必须用分片
        // 自身的圆角矩形裁剪：否则位图四角的音符条会溢出圆角。
        const sprite = _getNoteSprite(fragment, fragWidth, fragment.duration, dpr);
        if (sprite) {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(fragX, fragY, fragWidth, FRAGMENT_HEIGHT, radius);
          ctx.clip();
          ctx.drawImage(sprite, fragX, fragY, fragWidth, FRAGMENT_HEIGHT);
          ctx.restore();
        } else {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(fragX, fragY, fragWidth, FRAGMENT_HEIGHT, radius);
          ctx.clip();

          const midiAreaTop = fragY + 22;
          const midiAreaHeight = FRAGMENT_HEIGHT - 26;
          const fragDuration = fragment.duration;

          // Calculate pitch range（带缓存：音符未增删时直接复用上次结果）
          const { minPitch, maxPitch } = _getFragmentPitchRange(fragment.notes, fragDuration);
          const pitchRange = Math.max(maxPitch - minPitch + 1, 6);

          // 音符条颜色必须与分片底色（fragment.color）保持对比度。
          // 否则分片被拖到颜色相近（如蓝色系）的歌手上、换色后，
          // 固定蓝色音符条会与底色融为一体而“消失”。按底色的亮度
          // 在浅色/深色音符条之间切换，保证任意歌手颜色下都可辨认。
          const noteFill = _getNoteFillFor(fragment.color);

          for (const note of fragment.notes) {
            if (note.start >= fragDuration) continue;
            const noteEnd = Math.min(note.start + note.duration, fragDuration);
            const noteX = fragX + (note.start / fragDuration) * fragWidth;
            const noteW = Math.max(1, ((noteEnd - note.start) / fragDuration) * fragWidth);
            // 视口剔除：超长分片里绝大多数音符在屏幕外，不必进 fillRect
            if (noteX + noteW < _viewLeft || noteX > _viewRight) continue;
            const pitchOffset = (maxPitch - note.pitch) / pitchRange;
            const noteH = Math.max(2, midiAreaHeight / pitchRange);
            const noteY = midiAreaTop + pitchOffset * midiAreaHeight;

            ctx.fillStyle = noteFill;
            ctx.fillRect(noteX, noteY, noteW, noteH);
          }
          ctx.restore();
        }
      }

      // Fragment labels — clipped to the rounded rect with ellipsis
      const labelInsetX = 6;
      const labelClipRect = { x: fragX, y: fragY, w: fragWidth, h: FRAGMENT_HEIGHT };
      const labelMaxWidth = Math.max(0, fragWidth - labelInsetX * 2);

      ctx.fillStyle = c.fragmentText;
      ctx.font = '11px sans-serif';
      drawClippedText(
        ctx,
        fragment.name || t('main.newFragment'),
        fragX + labelInsetX,
        y + 16,
        labelMaxWidth,
        labelClipRect,
      );

      // 自动/手动徽标：让"这段有没有自动曲线、有没有被手动改过"在主窗口一眼可见
      // （不需要打开分片编辑器才能发现）。
      _drawPitchCurveBadge(ctx, fragment, fragX + labelInsetX, y + 4, labelMaxWidth, c);

      ctx.fillStyle = c.fgMuted;
      ctx.font = '10px sans-serif';
      // 每小节的拍数要按拍号换算（MIDI 的 beat 是四分音符）：6/8 是 3 拍而不是 6 拍。
      const beatsPerBar = beatsPerMeasureOf(state.project.timeSignature);
      const measStart = measureNumberAt(fragment.startTime, beatsPerBar);
      const measEnd = measureNumberAt(fragment.startTime + fragment.duration - 0.001, beatsPerBar);
      drawClippedText(
        ctx,
        t('main.measureRange', { start: measStart, end: measEnd }),
        fragX + labelInsetX,
        y + 36,
        labelMaxWidth,
        labelClipRect,
      );

      ctx.save();
      ctx.strokeStyle = c.scrollbarThumb;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.strokeRect(fragX - 2, y + 4, 4, FRAGMENT_HEIGHT);
      ctx.strokeRect(fragX + fragWidth - 2, y + 4, 4, FRAGMENT_HEIGHT);
      ctx.restore();

      // Selection highlight
      if (fragment.id === state.selectedFragmentId) {
        ctx.save();
        ctx.strokeStyle = c.accent;
        ctx.lineWidth = 2.5;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.roundRect(fragX - 1, fragY - 1, fragWidth + 2, FRAGMENT_HEIGHT + 2, radius + 1);
        ctx.stroke();
        ctx.restore();
      }
    });

    if (!isAccompaniment && singerFragments.length === 0) {
      ctx.fillStyle = c.fgDisabled;
      ctx.font = '11px sans-serif';
      ctx.fillText(t('main.clickToAddFragment'), 8, y + 30);
    }
  });

  // 重绘播放头。
  //
  // 旧实现只在"未播放"时补画（`!state.isPlaying`），于是播放中（以及等推理
  // 期间 isPlaying 仍为 true、rAF 已被取消）做缩放或横向滚动时，画布上的
  // 播放头既不重画也不清空 —— 它停在缩放前那个**屏幕坐标**上，看起来像被
  // 钉死不动，而时间轴已经在它下面滚过去了。
  //
  // 现在只要画布上应该有播放头，就用"最后一次画到的位置"补画：
  //   · 播放中 / 等推理：沿用 rAF 最后给出的位置（等推理时位置本来就不动）；
  //   · 暂停：用 playbackPauseOffset（用户拖到哪就停在哪）。
  // 位置永远由时间轴推导（playbackTimeToX - scrollX），视图变化时它跟着内容走。
  // 空闲工程也必须在 0 秒画播放头（DAW 契约：打开即可见的位置指示器）。
  // 不再用 `playbackPauseOffset > 0 || currentAudioData` 前置条件——空工程、
  // 0 秒、未播放时播放头同样存在，用户才能在 header 上点击定位/拖动。
  const playheadSeconds = state.isPlaying
    ? (_lastPlayheadSeconds != null ? _lastPlayheadSeconds : (state.playbackPauseOffset || 0))
    : (state.playbackPauseOffset || 0);
  if (playheadSeconds != null) {
    if (state.isPlaying) drawPlayheadLine(playheadSeconds);
    else drawPausedPlayheadAt(playheadSeconds);
  }
  // 底部钢琴卷帘跟着一起"过一遍"：分片内容、选择、缩放的任何变化都经过
  // refreshAll / renderFragmentTimeline，卷帘不需要自己再挂一堆监听 —— 这条
  // 设计前提保持不变。
  //
  // 但"过一遍"不等于"整块重画"：本函数在横向滚动 / Ctrl+滚轮缩放 / 分页跟随
  // 时每帧都会跑到这里，而卷帘有自己独立的滚动与缩放，那幅画根本没变。卷帘
  // 入口自己按脏键判断要不要重画主画布与头部（见 pianoRoll/index.js 的
  // _pianoRollDirtyKey），overlay（播放头）仍每帧重画。所以这里可以继续无条件
  // 调用，代价只剩一次判键 + 一次 overlay 绘制。
  renderPianoRoll();
}

// 播放头拖拽 hit-test 容差（像素）
export const PLAYHEAD_HIT_WIDTH = 12;

/**
 * 最后一次真正画到画布上的播放位置（秒）。
 *
 * 为什么需要记这个：播放中的位置由 rAF 每帧推进，而缩放/横向滚动会触发一次
 * 重绘（renderFragmentTimeline）。等推理期间 rAF 已被取消、位置不再推进，
 * 此时重绘必须用"停在哪儿就画在哪儿"的位置，而不是重新从头算一个值 ——
 * 否则等待期间一缩放，播放头就会自己跳位置。
 */
let _lastPlayheadSeconds = null;

/**
 * 把秒数转换为 fragment canvas 内部的 X 坐标（含 zoom，不含 scroll，
 * 因为 fragment-canvas 自身有 translate(-scrollX, -scrollY) 变换，
 * 鼠标事件的 clientX-rect.left 已经反映了 scroll）。
 */
export function playbackTimeToX(seconds) {
  const beatWidth = getBeatWidth();
  const beat = (seconds / 60) * (state.project?.bpm || 120);
  return beat * beatWidth;
}

/**
 * 把 fragment canvas 内部的 X 坐标转换为秒数。
 * 用于拖拽时根据鼠标位置计算新的播放时间。
 */
export function xToPlaybackTime(x) {
  const beatWidth = getBeatWidth();
  if (beatWidth <= 0) return 0;
  const beat = x / beatWidth;
  return (beat * 60) / (state.project?.bpm || 120);
}

// ==================== 播放头分页跟随 ====================
// 逻辑本体在 shared/playheadFollow.js（与分片编辑器同一套），这里只做"窗口侧接线"：
// 提供滚动读写、滚动上限、视口宽度，并在跟随真的改写了 scrollX 时重画时间轴。
//
// 与历史 bug 的区别（曾经"播放头钉在屏幕上"）：那条路径是**每帧**把 scrollX 对齐到
// 播放头（连续跟随），播放头相对视口永远不动。这里是分页：只在播放头到临界、且用户
// 3s 内没操作时，用一段短动画把视口往前挪一页，播放头在视口里照常前进。
let _follow = null;

function _getMaxScrollX() {
  const w = _lastViewportWidth || (dom.fragmentContainer ? dom.fragmentContainer.clientWidth : 0);
  if (!(w > 0)) return 0;
  // 与 renderFragmentTimeline 的 clamp 同源：虚拟宽度 - 视口宽度。
  // 虚拟宽度自带 256 拍 padding，播放头永远能走到锚点位置，不会卡在末尾。
  // 复用最近一次渲染的 metrics：跟随只读，内容尺寸在渲染时已更新。
  // 但不能假设"一定先渲染过"：若 zoom/bpm 已变而新的渲染还没发生，缓存的
  // canvasWidth 就是旧值，这里校验同源输入并回退到实时计算。
  const bpm = state.project ? state.project.bpm : 120;
  let metrics = _lastTimelineMetrics;
  if (!metrics || metrics.beatWidth !== getBeatWidth() || metrics.bpm !== bpm) {
    metrics = _computeTimelineMetrics(
      trackManager.getSingers(), trackManager.getFragments(), getBeatWidth(), bpm);
  }
  return Math.max(0, metrics.canvasWidth - w);
}

/** 供 eventHandlers 的边缘自动滚屏 clamp 使用（与跟随器同一上限）。 */
export function getMaxFragmentScrollX() {
  return _getMaxScrollX();
}

function _ensureFollow() {
  if (_follow) return _follow;
  _follow = createPlayheadFollower({
    getScrollX: () => state.fragmentScrollX,
    setScrollX: (v) => { state.fragmentScrollX = v; },
    getMaxScrollX: _getMaxScrollX,
  });
  return _follow;
}

/**
 * 播放循环每帧调用：按需把视口分页前移，让播放头始终落在可见范围内。
 *
 * 必须在 `drawPlayheadLine(elapsed)` **之前**调用：播放头的屏幕 x 是
 * `playbackTimeToX(t) - scrollX`，先改滚动再画，播放头与内容才是同一帧的同一位置。
 *
 * @param {number} elapsedSeconds 可听域播放位置（与时间码同源）
 * @returns {boolean} 是否改写了滚动位置（改了就重画了整条时间轴）
 */
export function tickPlayheadFollow(elapsedSeconds) {
  if (!Number.isFinite(elapsedSeconds)) return false;
  // 卷帘有独立的跟随实例与边界（上下两套分页各看各的视口，互不影响）。
  tickPianoRollFollow(elapsedSeconds);
  const w = _lastViewportWidth;
  if (!(w > 0)) return false;
  // 状态机门控：用户滚轮/缩放（SUPPRESSED）或拖动播放头（SUSPENDED_BY_DRAG）
  // 期间一律不推进分页跟随；其余状态交给核心算法（它自己还有 idleMs + 播放态门控）。
  // in-flight 动画的收尾仍交给核心 tick（传 isPlaying=false 让它只推进/结束动画）。
  if (!isFollowing()) {
    return _ensureFollow().tick(playbackTimeToX(elapsedSeconds), w, false);
  }
  const changed = _ensureFollow().tick(playbackTimeToX(elapsedSeconds), w);
  if (changed) renderFragmentTimeline();
  return changed;
}

/** 起播 / seek：清掉在途动画；reveal=true 时若播放头在视口外会立即回填到 1/5。 */
export function resetPlayheadFollow(options) {
  _ensureFollow().reset(options);
}

/** 暂停/停止：在途动画直接落到终点（停在半程会像"卡住"）。 */
export function settlePlayheadFollow() {
  if (!_follow) return false;
  const changed = _follow.settle();
  if (changed) renderFragmentTimeline();
  return changed;
}

/** 任意用户操作（点击/按键）：清零 3s 空闲计时。 */
export function markPlayheadFollowActivity() {
  _ensureFollow().markActivity();
}

/** 用户直接操作视口（滚轮/缩放/画布拖拽）：清零计时并立即终止在途动画。 */
export function markPlayheadFollowViewportGesture() {
  _ensureFollow().markViewportGesture();
}

/** 指针按住状态（拖拽期间禁止跟随）。 */
export function setPlayheadFollowPointerDown(down) {
  _ensureFollow().setPointerDown(down);
}

/** 兜底解除按住状态（不动空闲计时，见 follower.clearPointerDown）。 */
export function clearPlayheadFollowPointerDown() {
  if (_follow) _follow.clearPointerDown();
}

/**
 * ==================== 跟随状态机（4.13）====================
 * 在 playheadFollow.js 的分页算法外面包一层显式状态，协调"分页跟随"与
 * 用户手动操作（滚轮/缩放/拖拽播放头）以及传输态（Stop/自然结束/切工程）。
 * 不改动核心算法，只决定这一帧是否把世界坐标喂给 tick。
 *
 *   FOLLOWING ──(滚轮/缩放)──→ SUPPRESSED(计时) ──(超时)──→ FOLLOWING
 *   FOLLOWING ──(开始拖播放头)──→ SUSPENDED_BY_DRAG ──(松手)──→ FOLLOWING(重建锚点)
 *   FOLLOWING ──(Stop/切工程/自然结束)──→ RESET(锚点复位) ──→ FOLLOWING / IDLE
 *   任何状态 ──(进入 IDLE/PAUSED)──→ 不推进跟随，保留当前视口
 */

// 用户手动操作（滚轮/缩放）后的抑制时长：与 playheadFollow 的 idleMs 对齐。
const FOLLOW_SUPPRESS_MS = 3000;

export const FOLLOW_STATE = Object.freeze({
  FOLLOWING: 'FOLLOWING',
  SUPPRESSED: 'SUPPRESSED',
  SUSPENDED_BY_DRAG: 'SUSPENDED_BY_DRAG',
  RESET: 'RESET',
});

let _followState = FOLLOW_STATE.FOLLOWING;
let _suppressUntil = 0;

function _nowMs() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now() : Date.now();
}

/** 当前是否允许推进分页跟随（测试与 tick 的门控）。 */
export function isFollowing() {
  if (_followState === FOLLOW_STATE.SUPPRESSED && _nowMs() >= _suppressUntil) {
    _followState = FOLLOW_STATE.FOLLOWING;
  }
  return _followState === FOLLOW_STATE.FOLLOWING;
}

export function getFollowState() {
  if (_followState === FOLLOW_STATE.SUPPRESSED && _nowMs() >= _suppressUntil) {
    _followState = FOLLOW_STATE.FOLLOWING;
  }
  return _followState;
}

/**
 * 用户滚轮/缩放：进入计时抑制，并立刻终止在途分页动画（别和用户抢视口）。
 * 抑制窗口内播放头继续前进，但 fragmentScrollX 不变。
 */
export function markUserViewActivity() {
  _followState = FOLLOW_STATE.SUPPRESSED;
  _suppressUntil = _nowMs() + FOLLOW_SUPPRESS_MS;
  markPlayheadFollowViewportGesture();
}

/** 开始拖动播放头：显式暂停跟随（拖拽期间不允许 90%→20% 跳页）。 */
export function pauseFollow() {
  _followState = FOLLOW_STATE.SUSPENDED_BY_DRAG;
  setPlayheadFollowPointerDown(true);
}

/**
 * 松手 / Stop / 切工程 / 自然结束：把当前 fragmentScrollX 与当前播放头位置
 * 作为新锚点。reset() 清掉在途动画与速度样本并重建锚点，因此下一帧不会因
 * 播放头仍在 90% 附近立即跳页；这里不启用计时抑制（抑制由用户滚轮/缩放的
 * markUserViewActivity 负责），松手后立即恢复跟随。
 */
export function resetFollowAnchor() {
  _followState = FOLLOW_STATE.RESET;
  _suppressUntil = _nowMs() + FOLLOW_SUPPRESS_MS;
  if (_follow) _follow.reset({ reveal: false });
  // P3: 只解除按住态、不记用户活动。setPointerDown(false) 会把 now() 写进
  // follower 的 lastActivityAt，让后续用例（尤其 stub 了时钟的测试）被空闲门控卡住。
  if (_follow) _follow.clearPointerDown();
  // reset() 已经清掉在途动画/速度样本并重置锚点（lastSample），所以松手后
  // 下一帧不会因播放头仍在 90% 附近立即跳页——这里直接回到 FOLLOWING 是安全的。
  // _suppressUntil 在此不再起"计时抑制"作用（那是 markUserViewActivity 的职责）；
  // 保留赋值只是防御性，真正的"避免立即跳页"由 reset() 重建锚点完成。
  _followState = FOLLOW_STATE.FOLLOWING;
}

/** 诊断/测试用。 */
export function getPlayheadFollowSnapshot() {
  return _follow ? _follow.snapshot() : null;
}

/** 测试隔离用：恢复时钟后彻底重置跟随状态（含被 stub 污染的时间戳）。 */
export function resetFollowForTest() {
  _followState = FOLLOW_STATE.FOLLOWING;
  _suppressUntil = 0;
  if (_follow) _follow.resetAllForTest();
}

export function drawPlayheadLine(elapsedSeconds, options = {}) {
  if (!dom.fragmentPlayheadCanvas) return;
  // 记下位置：等待推理/暂停时若发生缩放或横向滚动，重绘要画在同一个时间点上
  if (Number.isFinite(elapsedSeconds)) _lastPlayheadSeconds = elapsedSeconds;
  // 卷帘的播放头有**自己的视口与滚动**：即使播放头在本时间轴的视口之外
  // （下面会 early return），卷帘里可能正显示着它。所以在任何提前返回之前先画。
  drawPianoRollPlayhead(elapsedSeconds, { isPaused: options.isPaused === true });
  const ctx = dom.fragmentPlayheadCanvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = dom.fragmentPlayheadCanvas.width / dpr;
  const h = dom.fragmentPlayheadCanvas.height / dpr;

  // 播放头的位置只由时间决定，绘制时减去 scrollX。滚动本身是"分页跟随"改的
  // （见 tickPlayheadFollow / shared/playheadFollow.js），不是这里逐帧对齐 ——
  // 逐帧对齐会让指示器看起来钉死在视口上。

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // playhead canvas 固定覆盖可视区域（不再随 fragment canvas translate），
  // 因此 x 需减去 scrollX 才能与 fragment canvas 内容对齐。
  const x = playbackTimeToX(elapsedSeconds) - state.fragmentScrollX;
  if (x < 0 || x > w) return;

  const c = getCanvasColors();
  const isPaused = options.isPaused === true;
  const isHandleVisible = options.showHandle !== false;

  ctx.save();
  if (isPaused) {
    // 暂停/拖拽态：半透明虚线，区分"已设置位置"与"实时播放"
    ctx.globalAlpha = 0.65;
    ctx.setLineDash([4, 3]);
  }

  ctx.strokeStyle = c.playhead;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, 0);
  ctx.lineTo(x, h);
  ctx.stroke();
  ctx.restore();

  if (isHandleVisible) {
    // 顶部三角手柄：底边在 canvas 顶端 y=0，顶点指向下 y=8，
    // 视觉上像挂在天花板上的小旗，提示用户可在此处按下并拖拽跳转播放进度。
    ctx.fillStyle = c.playhead;
    ctx.beginPath();
    ctx.moveTo(x - 6, 0);
    ctx.lineTo(x + 6, 0);
    ctx.lineTo(x, 8);
    ctx.closePath();
    ctx.fill();
  }
}

/**
 * 绘制"已设置但未播放"的播放头位置（用户拖拽后或暂停后）。
 * 不带三角手柄时也可用作纯位置指示。
 */
export function drawPausedPlayheadAt(offsetSeconds) {
  if (!dom.fragmentPlayheadCanvas) return;
  if (offsetSeconds == null || offsetSeconds < 0) {
    clearPlayheadLine();
    return;
  }
  drawPlayheadLine(offsetSeconds, { isPaused: true, showHandle: true });
}

export function clearPlayheadLine() {
  clearPianoRollPlayhead();
  if (!dom.fragmentPlayheadCanvas) return;
  _lastPlayheadSeconds = null;
  const ctx = dom.fragmentPlayheadCanvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = dom.fragmentPlayheadCanvas.width / dpr;
  const h = dom.fragmentPlayheadCanvas.height / dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
}

function commitTrackNameEdit(singer, newName) {
  if (newName && newName !== singer.trackName) {
    const oldName = singer.trackName;
    const singerId = singer.id;
    trackManager.updateSinger(singer.id, { trackName: newName });
    history.push({
      undo() {
        trackManager.updateSinger(singerId, { trackName: oldName });
        refreshAll();
      },
      redo() {
        trackManager.updateSinger(singerId, { trackName: newName });
        refreshAll();
      }
    });
    markDirty();
  }
}

/**
 * 轨道开关按钮（静音 M / 独奏 S）。
 *
 * 为什么不做成"点一下只改样式"：可听性会同时影响播放、导出与播放缓存签名。
 * 这里只改工程数据（trackManager）+ 记一步撤销 + 标脏，其余由各消费方按
 * shared/trackAudibility.js 的规则自然生效 —— 静音后按 Play 会因为签名变化
 * 重新合成（见 renderer/audioSignature.js），不需要在这里单独清缓存。
 *
 * @param {object} singer 轨道
 * @param {'mute'|'solo'} kind
 * @returns {HTMLButtonElement}
 */
function _createTrackFlag(singer, kind) {
  const isMute = kind === 'mute';
  const label = isMute ? t('main.muteTrack') : t('main.soloTrack');
  const active = singer[kind] === true;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `btn-track-flag btn-track-${kind}${active ? ' is-on' : ''}`;
  btn.textContent = isMute ? 'M' : 'S';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  // aria-pressed 表达"开关当前是开的"，读屏才分得清启用与未启用
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  btn.dataset.singerId = singer.id;

  btn.addEventListener('click', (e) => {
    // 行本身有 click（选中轨道），开关不能顺带把轨道选中
    e.stopPropagation();
    const singerId = singer.id;
    const next = !(singer[kind] === true);
    trackManager.updateSinger(singerId, { [kind]: next });
    history.push({
      undo() { trackManager.updateSinger(singerId, { [kind]: !next }); refreshAll(); },
      redo() { trackManager.updateSinger(singerId, { [kind]: next }); refreshAll(); },
    });
    markDirty();
    refreshAll();
  });

  return btn;
}

/**
 * 把轨道后端标签写进歌手行：内置后端是既有的 'SXS INFERENCE' 品牌标识，
 * 插件后端由插件自己声明名称（见 pluginBackend.describeTrackBackend）。
 */
function appendBackendConfig(infoDiv, singer) {
  const desc = describeTrackBackend(singer);
  const configDiv = document.createElement('div');
  configDiv.className = 'singer-config';
  configDiv.textContent = desc.label;
  infoDiv.appendChild(configDiv);
  if (desc.detail) {
    const subDiv = document.createElement('div');
    subDiv.className = 'singer-config';
    subDiv.style.opacity = '0.72';
    subDiv.textContent = desc.detail;
    infoDiv.appendChild(subDiv);
  }
}

export function renderSingerList() {
  const singers = trackManager.getSingers();

  // 插件轨道的标签来自插件清单（异步 IPC）。清单未就绪时先用 kindId 顶着，
  // 到达后靠缓存键变化触发一次重绘 —— 不能因为等 IPC 就阻塞列表渲染。
  if (!hasPluginCatalog() && singers.some(isPluginTrack)) {
    ensurePluginCatalog().then(() => renderSingerList()).catch(() => {});
  }

  // 单次遍历拼接缓存键：原先 5 次 map().join() 会产生 10 个临时数组与字符串，
  // 歌手数量一多时 refreshAll 会有可感知的额外开销。
  let key = String(state.editingTrackNameId || '');
  // 插件清单状态与后端信息进缓存键：清单异步到达/切换后端后标签必须重建
  key += `|cat${hasPluginCatalog() ? 1 : 0}`;
  for (let i = 0; i < singers.length; i++) {
    const s = singers[i];
    // color/avatarPath 参与缓存键：换色或换头像后列表 UI 必须重建，
    // 否则用户改完看不到变化（功能性 bug）。
    // mute/solo 必须进缓存键：它们是行内的可见状态（M/S 高亮 + 整行降权），
    // 不进键的话点击后 refreshAll 会因为"列表没变"直接早退，按钮看起来点不动。
    key += `|${s.id}~${s.trackName}~${s.singerFileMissing ? 1 : 0}${s.audioFileMissing ? 1 : 0}${s.type || 'singer'}~${s.color || ''}~${s.avatarPath || ''}~${s.mute ? 1 : 0}${s.solo ? 1 : 0}`;
    const backend = s.backend;
    key += `~${backend ? backend.type : 'sxs'}${backend && backend.pluginId ? backend.pluginId : ''}${backend && backend.kindId ? backend.kindId : ''}${backend && backend.voiceId ? backend.voiceId : ''}${s.backendMissing ? 1 : 0}`;
  }
  const cacheKey = key;
  if (renderSingerList._cacheKey === cacheKey && dom.singerListEl.childElementCount > 0) return;
  renderSingerList._cacheKey = cacheKey;

  dom.singerListEl.replaceChildren();
  // 空工程时左栏只有一个入口：把虚线 CTA 放大，同时收起标题栏的 +。
  // 两个按钮做同一件事却并排放着，用户要先判断"点哪个"，而这时根本没有内容
  // 需要管理，多出来的入口只增加决策成本。有歌手后 + 自动回来。
  dom.singerListEl.classList.toggle('singer-list--empty', singers.length === 0);
  if (dom.btnAddSinger) dom.btnAddSinger.hidden = singers.length === 0;

  const spacer = document.createElement('div');
  spacer.className = 'singer-row-spacer';
  dom.singerListEl.appendChild(spacer);

  if (singers.length === 0) {
    const emptyItem = document.createElement('div');
    emptyItem.className = 'singer-item-empty';
    const avatarDiv = document.createElement('div');
    avatarDiv.className = 'singer-avatar-empty';
    const placeholder = document.createElement('span');
    placeholder.className = 'singer-avatar-placeholder';
    placeholder.textContent = '+';
    avatarDiv.appendChild(placeholder);
    const infoDiv = document.createElement('div');
    infoDiv.className = 'singer-info-empty';
    const textDiv = document.createElement('div');
    textDiv.className = 'singer-empty-text';
    textDiv.textContent = t('main.clickToAddSinger');
    infoDiv.appendChild(textDiv);
    // 第二行说明"点了会发生什么"：选已有音色 / 装新品 / 导入本地文件都在这个
    // 对话框里。原来只有一句 Click to Add Singer，用户得点开才知道有这些路。
    const hintDiv = document.createElement('div');
    hintDiv.className = 'singer-empty-hint';
    hintDiv.textContent = t('main.emptySingerHint');
    infoDiv.appendChild(hintDiv);
    emptyItem.appendChild(avatarDiv);
    emptyItem.appendChild(infoDiv);

    // 空工程时这是**主 CTA**，必须能 Tab 到、能回车触发。
    // 原先只有 click 监听：键盘用户在这个页面上没有任何入口（时间轴 canvas
    // 的 aria 说明里写着方向键，但添加歌手只能靠鼠标或顶栏的 +）。
    emptyItem.tabIndex = 0;
    emptyItem.setAttribute('role', 'button');
    emptyItem.setAttribute('aria-label', t('main.addSinger'));
    const openPicker = () => showSingerSelectDialog(null);
    emptyItem.addEventListener('click', openPicker);
    emptyItem.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      openPicker();
    });
    dom.singerListEl.appendChild(emptyItem);
    return;
  }

  singers.forEach(singer => {
    const isAccompaniment = singer.type === 'accompaniment';
    const item = document.createElement('div');
    item.className = isAccompaniment ? 'singer-item accompaniment-item' : 'singer-item';
    item.setAttribute('role', 'listitem');
    item.dataset.singerId = singer.id;

    const isEditingTrackName = state.editingTrackNameId === singer.id;

    const avatarDiv = document.createElement('div');
    avatarDiv.className = 'singer-avatar';
    if (!isAccompaniment && singer.avatarPath && (singer.avatarPath.startsWith('data:image/') || /^[a-zA-Z]:\\|^\//.test(singer.avatarPath))) {
      const img = document.createElement('img');
      img.src = singer.avatarPath;
      img.alt = singer.singerName || '';
      avatarDiv.appendChild(img);
    } else {
      const iconName = isAccompaniment ? 'music' : 'microphone';
      const icon = createIcon(iconName, { size: 22 });
      if (icon) avatarDiv.appendChild(icon);
    }

    const infoDiv = document.createElement('div');
    infoDiv.className = 'singer-info';

    if (isEditingTrackName) {
      const input = document.createElement('input');
      input.className = 'singer-track-name-input';
      input.value = singer.trackName;
      input.style.cssText = `
        background: var(--bg-input);
        color: var(--fg-primary);
        border: 1px solid var(--accent);
        border-radius: 3px;
        padding: 2px 4px;
        font-size: 12px;
        font-weight: 600;
        width: 100%;
        outline: none;
        box-shadow: 0 0 0 2px var(--accent-soft);
        transition: border-color var(--motion-fast) var(--ease-standard), box-shadow var(--motion-fast) var(--ease-standard);
      `;
      infoDiv.appendChild(input);

      const singerNameDiv = document.createElement('div');
      singerNameDiv.className = 'singer-singer-name';
      singerNameDiv.textContent = singer.singerName;
      infoDiv.appendChild(singerNameDiv);

      if (singer.singerFileMissing) {
        const warningDiv = document.createElement('div');
        warningDiv.className = 'singer-file-missing-warning';
        warningDiv.textContent = t('main.singerFileNotFound');
        infoDiv.appendChild(warningDiv);
      } else {
        appendBackendConfig(infoDiv, singer);
      }

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          commitTrackNameEdit(singer, input.value.trim());
          state.editingTrackNameId = null;
          renderSingerList();
        } else if (e.key === 'Escape') {
          state.editingTrackNameId = null;
          renderSingerList();
        }
      });
      input.addEventListener('blur', () => {
        if (state.editingTrackNameId === singer.id) {
          commitTrackNameEdit(singer, input.value.trim());
          state.editingTrackNameId = null;
          renderSingerList();
        }
      });

      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    } else {
      const trackNameDiv = document.createElement('div');
      trackNameDiv.className = 'singer-track-name';
      trackNameDiv.textContent = singer.trackName;
      infoDiv.appendChild(trackNameDiv);

      const singerNameDiv = document.createElement('div');
      singerNameDiv.className = 'singer-singer-name';
      if (isAccompaniment) {
        // Show audio file name and duration for accompaniment tracks.
        // Avoid duplicating the file name: when trackName equals audioFileName
        // (track not renamed), show file name + duration on the first line and
        // leave the second line empty (the "音频伴奏" label is rendered below
        // via singer-config). If the user renamed the track, show the custom
        // name on the first line and file name + duration here.
        const fileName = singer.audioFileName || t('main.accompanimentTrack');
        const duration = singer.audioDuration ? ` (${formatAccompanimentDuration(singer.audioDuration)})` : '';
        if (singer.trackName === fileName) {
          trackNameDiv.textContent = fileName + duration;
          singerNameDiv.textContent = '';
        } else {
          singerNameDiv.textContent = fileName + duration;
        }
      } else {
        singerNameDiv.textContent = singer.singerName;
      }
      infoDiv.appendChild(singerNameDiv);

      if (!isAccompaniment) {
        // 双击歌手名 = 替换歌手。轨道名（上面那行）双击是重命名，两者作用对象
        // 不同：轨道名是标签，歌手名是音色，所以入口分开。
        // 键盘也要能用：dblclick-only 的入口对键盘用户等于不存在，补 Enter/Space。
        singerNameDiv.classList.add('singer-singer-name--replaceable');
        singerNameDiv.title = t('main.replaceSinger');
        singerNameDiv.setAttribute('role', 'button');
        singerNameDiv.setAttribute('aria-label', t('main.replaceSinger'));
        singerNameDiv.tabIndex = 0;
        const openReplace = (e) => {
          e.stopPropagation();
          showSingerSelectDialog(singer.id, { mode: 'replace' });
        };
        singerNameDiv.addEventListener('dblclick', openReplace);
        singerNameDiv.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          openReplace(e);
        });
      }
      if (isAccompaniment) {
        if (singer.audioFileMissing) {
          const warningDiv = document.createElement('div');
          warningDiv.className = 'singer-file-missing-warning';
          warningDiv.textContent = t('main.audioFileNotFound');
          infoDiv.appendChild(warningDiv);

          const relocateBtn = document.createElement('button');
          relocateBtn.className = 'btn-relocate-singer';
          relocateBtn.textContent = t('main.relocate');
          relocateBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            try {
              const result = await window.electronAPI.showOpenDialog({
                title: t('main.relocateAudioFile'),
                filters: [
                  { name: 'Audio', extensions: ['wav', 'mp3', 'flac', 'ogg', 'm4a', 'aac'] },
                ],
                properties: ['openFile'],
              });
              if (!result.canceled && result.filePaths.length > 0) {
                const filePath = result.filePaths[0];
                const buffer = await window.electronAPI.readFileBuffer(filePath);
                await loadAccompanimentFile(singer.id, buffer, filePath);
                refreshAll();
              }
            } catch (_err) {
              // Relocation failed silently
            }
          });
          infoDiv.appendChild(relocateBtn);
        } else {
          const configDiv = document.createElement('div');
          configDiv.className = 'singer-config';
          configDiv.textContent = t('main.accompanimentLabel');
          infoDiv.appendChild(configDiv);

          const volumeWrap = document.createElement('label');
          volumeWrap.className = 'accompaniment-volume-control';
          const volumeText = document.createElement('span');
          const currentVolume = Number.isFinite(singer.accompanimentVolume) ? singer.accompanimentVolume : 1;
          volumeText.textContent = t('main.accompanimentVolumeShort', { volume: Math.round(currentVolume * 100) });
          const volumeInput = document.createElement('input');
          volumeInput.type = 'range';
          volumeInput.min = '0';
          volumeInput.max = '2';
          volumeInput.step = '0.01';
          volumeInput.value = String(currentVolume);
          volumeInput.addEventListener('input', (e) => {
            e.stopPropagation();
            const value = Math.max(0, Math.min(2, Number(volumeInput.value)));
            singer.accompanimentVolume = value;
            volumeText.textContent = t('main.accompanimentVolumeShort', { volume: Math.round(value * 100) });
            // 播放中即时生效：伴奏改为独立 BufferSource → GainNode 调度，
            // 这里直接改该轨增益（12ms 斜坡），静音状态下只更新 base 不解除静音。
            setTrackBaseGain(singer.id, value);
          });
          volumeInput.addEventListener('click', e => e.stopPropagation());
          volumeWrap.append(volumeText, volumeInput);
          infoDiv.appendChild(volumeWrap);
        }
      } else if (singer.singerFileMissing) {
        const warningDiv = document.createElement('div');
        warningDiv.className = 'singer-file-missing-warning';
        warningDiv.textContent = t('main.singerFileNotFound');
        infoDiv.appendChild(warningDiv);

        const relocateBtn = document.createElement('button');
        relocateBtn.className = 'btn-relocate-singer';
        relocateBtn.textContent = t('main.relocate');
        relocateBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            const result = await window.electronAPI.showOpenDialog({
              title: t('main.relocateSingerFile'),
              filters: [{ name: 'SXS Singer', extensions: ['sxssinger'] }],
              properties: ['openFile'],
            });
            if (!result.canceled && result.filePaths.length > 0) {
              const filePath = result.filePaths[0];
              const buffer = await window.electronAPI.readFileBuffer(filePath);
              await loadSingerFile(singer.id, buffer, filePath);
              refreshAll();
            }
          } catch (err) {
            console.warn('Unable to relocate the singer file:', err);
          }
        });
        infoDiv.appendChild(relocateBtn);
      } else {
        appendBackendConfig(infoDiv, singer);
      }

      trackNameDiv.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        state.editingTrackNameId = singer.id;
        renderSingerList();
      });
    }

    // 静音 / 独奏：微型开关独占信息区底部一行，不占动作区的横向宽度。
    // 歌手面板只有 240px（窄屏 200px），动作区每多一个按钮都会直接
    // 挤掉 flex:1 的信息区；开关并排放回去，轨道名 / 歌手名 / 推理
    // 后端三行文字又会退化成省略号。行为规则仍由
    // shared/trackAudibility.js 唯一决定，这里只负责把开关切过去。
    const flagsDiv = document.createElement('div');
    flagsDiv.className = 'singer-track-flags';
    flagsDiv.appendChild(_createTrackFlag(singer, 'mute'));
    flagsDiv.appendChild(_createTrackFlag(singer, 'solo'));
    infoDiv.appendChild(flagsDiv);

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'singer-item-actions';

    // Accompaniment tracks don't have fragments (no SVS synthesis)
    if (!isAccompaniment) {
      const addBtn = document.createElement('button');
      addBtn.className = 'btn-fragment-add';
      addBtn.title = t('main.addFragment');
      addBtn.dataset.singerId = singer.id;
      addBtn.textContent = '+';
      actionsDiv.appendChild(addBtn);
    }

    if (singers.length > 1) {
      const delBtn = document.createElement('button');
      delBtn.className = 'btn-singer-delete';
      delBtn.title = t('main.deleteSinger');
      delBtn.dataset.singerId = singer.id;
      delBtn.textContent = '×';
      actionsDiv.appendChild(delBtn);
    }

    item.appendChild(avatarDiv);
    item.appendChild(infoDiv);
    item.appendChild(actionsDiv);

    // 静音轨降低整行存在感：M 亮起之外还需要一眼看出"这条现在不响"。
    if (singer.mute === true) item.classList.add('is-muted');
    else if (singer.solo === true) item.classList.add('is-soloed');

    item.addEventListener('click', (e) => {
      if (e.target.closest('.btn-fragment-add') || e.target.closest('.btn-singer-delete') || e.target.closest('.singer-track-name-input') || e.target.closest('.btn-relocate-singer')) {
        return;
      }
      if (state.editingTrackNameId === singer.id) {
        const input = item.querySelector('.singer-track-name-input');
        if (input) {
          commitTrackNameEdit(singer, input.value.trim());
        }
        state.editingTrackNameId = null;
        renderSingerList();
        return;
      }
      document.querySelectorAll('.singer-item').forEach(el => el.classList.remove('active'));
      item.classList.add('active');
      state.selectedSingerId = singer.id;
    });

    if (!isAccompaniment) {
      const addBtn = item.querySelector('.btn-fragment-add');
      if (addBtn) {
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const singerId = addBtn.dataset.singerId;
          const fragments = trackManager.getFragments();
          const lastFragment = fragments.filter(f => f.singerId === singerId).pop();
          const startTime = lastFragment ? lastFragment.startTime + lastFragment.duration : 0;
          const newFragment = trackManager.addFragment({ singerId, startTime, duration: 4 });
          const newFragmentId = newFragment.id;
          history.push({
            undo() {
              trackManager.removeFragment(newFragmentId);
              refreshAll();
            },
            redo() {
              const singer = trackManager.getSinger(singerId);
              const color = singer ? singer.color : getCanvasColors().accent;
              const _frag = trackManager.addFragment({ singerId, startTime, duration: 4, color });
              renderFragmentTimeline();
            }
          });
          markDirty();
          renderFragmentTimeline();
        });
      }
    }

    if (singers.length > 1) {
      const delBtn = item.querySelector('.btn-singer-delete');
      if (delBtn) {
        delBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const singerId = delBtn.dataset.singerId;
          if (await showConfirmDialog(t('main.confirmDeleteSinger', { name: singer.trackName }))) {
            // structuredClone 保留 ArrayBuffer / Float32Array（wavBuffer、f0Data、
            // midiNotes、audioChannels），JSON 序列化会把它们变成普通对象导致
            // undo 后歌手无法合成。
            const singerClone = structuredClone(singer);
            const singerFragments = trackManager.getFragments().filter(f => f.singerId === singerId);
            const fragmentsClone = singerFragments.map(f => JSON.parse(JSON.stringify(f)));
            trackManager.removeSinger(singerId);
            history.push({
              undo() {
                const restoredSinger = trackManager.addSinger(singerClone);
                // createSinger 只收白名单字段；二进制/大字段不在其中，必须显式回填，
                // 否则 undo 后歌手虽然回来了却缺少参考音频 / F0 / MIDI，无法合成。
                for (const k of ['wavBuffer', 'midiNotes', 'f0Data', 'audioBuffer', 'audioChannels', 'singerData']) {
                  if (singerClone[k] !== undefined) restoredSinger[k] = singerClone[k];
                }
                for (const fc of fragmentsClone) {
                  trackManager.addFragment(fc);
                }
                refreshAll();
              },
              redo() {
                trackManager.removeSinger(singerId);
                refreshAll();
              }
            });
            markDirty();
            refreshAll();
          }
        });
      }
    }

    dom.singerListEl.appendChild(item);
  });
}

// 语言切换后动态文案必须重建：清空列表缓存键，让下一次 refreshAll 真正重建 DOM。
export function invalidateSingerListCache() {
  renderSingerList._cacheKey = null;
}

export function refreshAll() {
  // 声音先变、UI 后重绘：所有 M/S 入口（点击、撤销、重做、工程加载、插件改轨）
  // 都经这里收敛到同一个 applyAudibility。缓存键未变时不重复写增益。
  applyAudibility(trackManager.getSingers());
  renderSingerList();
  renderFragmentTimeline();
  syncExportAvailability();
  // 插件贡献点的 when 条件（有分片/有选中/是否播放）都跟着这条路径变化。
  // 在这里统一广播一次，避免每个贡献点模块自己挂一堆状态监听（也避免漏挂）。
  window.dispatchEvent(new CustomEvent('app:state-changed'));
}

/**
 * 没有分片时"导出"其实没有可导的内容，但两个导出按钮此前一直可用，
 * 用户要等对话框开出来才发现是空的；而直接改成原生 disabled 后，
 * Chromium 不会为禁用控件弹 title，"为什么不能点"反而更说不清。
 * 所以用 aria-disabled + 样式类置灰，保留指针事件，让 tooltip 能解释原因。
 */
const _exportBtnTitleKeys = new Map();

function syncExportAvailability() {
  if (!_exportBtnTitleKeys.size) {
    if (dom.btnExport) _exportBtnTitleKeys.set(dom.btnExport, 'main.export');
    if (dom.btnExportLrc) _exportBtnTitleKeys.set(dom.btnExportLrc, 'main.exportLrc');
  }
  const exportable = trackManager.getFragments().length > 0;
  for (const [btn, key] of _exportBtnTitleKeys) {
    btn.classList.toggle('is-unavailable', !exportable);
    btn.setAttribute('aria-disabled', exportable ? 'false' : 'true');
    if (exportable) {
      // 交还给 i18n：localeChanged 时 applyLocale 会按这个属性重新写 title
      btn.setAttribute('data-i18n-title', key);
      btn.title = t(key);
    } else {
      // 移除属性，否则 applyLocale 会把"为什么不能点"的说明覆盖回按钮名
      btn.removeAttribute('data-i18n-title');
      btn.title = t('main.exportDisabledHint');
    }
  }
}

/** 导出按钮当前是否可点（供点击处理器复用同一判定） */
export function isExportAvailable() {
  return trackManager.getFragments().length > 0;
}

// Re-render when theme changes
if (typeof window !== 'undefined') {
  window.addEventListener('theme:changed', () => {
    invalidateCanvasThemeCache();
    invalidateGridCache();
    invalidateWaveformStrips();
    invalidateFragmentNoteSprites();
    refreshAll();
  });
  // 切语言时导出按钮的 title 需要按新语言重算（禁用态下没有 data-i18n-title 可依赖）
  document.addEventListener('localeChanged', () => syncExportAvailability());
}

/**
 * 分片卡片上的音高状态徽标。
 *   · 显式 score              → "乐谱"（曲线不参与推理，灰色）
 *   · 自动开启 + 无手动内容   → "自动"（强调色）
 *   · 自动开启 + 有手动内容   → "混合"（强调色）
 *   · 仅手动（含显式 manual） → "手动"（灰色）
 * 既无自动层也无手绘内容、且不是显式选择时不画（v2.0.2 的旧工程不会多出视觉元素）。
 *
 * 判定本身在 shared/pitchControl.js —— 显式 score 必须优先于残留的
 * anchorPoints，否则从 VPR 导入后切成 score，徽标仍显示"手动"。
 */
function _drawPitchCurveBadge(ctx, fragment, x, y, maxWidth, c) {
  const kind = pitchCurveBadgeKind(fragment);
  if (!kind) return;

  const label = kind === PITCH_BADGE_MIXED ? t('main.pitchCurveMixed')
    : kind === 'score' ? t('main.pitchCurveScore')
      : kind === 'auto' ? t('main.pitchCurveAuto')
        : t('main.pitchCurveManual');
  // 自动层与混合是"曲线在工作"，用强调色；纯手动/乐谱是中性状态，用弱色。
  const useAccent = kind === 'auto' || kind === PITCH_BADGE_MIXED;
  ctx.font = '9px sans-serif';
  const w = Math.min(maxWidth, ctx.measureText(label).width + 8);
  if (w < 16) return;
  const h = 12;
  const bx = Math.max(0, x);
  if (bx + w > maxWidth) return;

  ctx.save();
  ctx.fillStyle = useAccent ? (c.accent || '#5b8def') : (c.fgMuted || '#8888a8');
  ctx.globalAlpha = 0.85;
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(bx, y, w, h, 3);
    ctx.fill();
  } else {
    ctx.fillRect(bx, y, w, h);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#ffffff';
  ctx.fillText(label, bx + 4, y + 9);
  ctx.restore();
}
