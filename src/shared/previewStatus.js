import { t } from '../i18n/index.js';
import { setIcon } from '../icons/iconHelper.js';
import { showAlertDialog } from '../alertDialog.js';

// Each editor window owns its preview independently of transport and export.
const labels = {
  idle: 'preview.idle',
  loading: 'main.loadingModels',
  inferring: 'main.synthesizingShort',
  ready: 'preview.ready',
  'load-error': 'fragment.loadFailed',
  error: 'main.synthesisFailed',
};
let phase = 'idle';
let progress = null;
// 已推理时间区间（时间轴秒，升序、互不重叠）。推理顺序不一定是"从最左开始"
// （例如多分段按播放头位置优先），所以绿块必须按区间真实位置定位，而不是
// 用一个 0→N% 的左侧填充。
let inferredRanges = [];
// 无需推理即已就绪的区间（纯伴奏段 / 无歌词的休止与空白）：这些区域不会出现在
// 推理层的已推理区间里，但也不应一直显示为黄色“待推理”。
let settledRanges = [];
// 当前窗口注入的「时间轴秒 → #preview-line 视口 x(px)」映射（含 zoom / scroll）。
let rangeToX = null;

export function getPreviewStatus() {
  return phase;
}

/**
 * 注入/清除 秒→x 映射。映射需要包含时间轴当前的缩放与横向滚动，这样绿块
 * 才能和标尺上的真实时间位置严格对齐。传 null 清除。
 */
export function setPreviewRangeMapper(fn) {
  rangeToX = typeof fn === 'function' ? fn : null;
  refreshPreviewStatus();
}

/** 合并重叠/相邻区间，过滤非法值，返回升序不重叠的新数组。 */
function normalizeRanges(ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];
  const items = [];
  for (const r of ranges) {
    if (!r) continue;
    let s = Number(r.startSec);
    let e = Number(r.endSec);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    if (e < s) [s, e] = [e, s];
    if (e <= s) continue;
    items.push({ startSec: s, endSec: e });
  }
  items.sort((a, b) => a.startSec - b.startSec);
  const merged = [];
  for (const it of items) {
    const last = merged[merged.length - 1];
    if (last && it.startSec <= last.endSec) {
      if (it.endSec > last.endSec) last.endSec = it.endSec;
    } else {
      merged.push({ startSec: it.startSec, endSec: it.endSec });
    }
  }
  return merged;
}

/**
 * 更新已推理时间区间（时间轴秒）。区间可乱序/重叠/相邻，内部合并。
 * 由推理进度载荷里的 ranges 驱动。
 */
export function setPreviewRanges(ranges) {
  inferredRanges = normalizeRanges(ranges);
  refreshPreviewStatus();
}

/**
 * 更新「无需推理即已就绪」的区间（纯伴奏段 / 无歌词区域）。
 * 与已推理区间取并集后一起铺绿，因此这些区域从推理一开始就是绿的。
 */
export function setPreviewSettledRanges(ranges) {
  settledRanges = normalizeRanges(ranges);
  refreshPreviewStatus();
}

/**
 * 计算 [0, totalSec] 内「没有音符」的区间（伴奏段 / 休止 / 首尾空白）。
 *
 * @param {number} totalSec 项目/分片内容总时长（秒）
 * @param {Array<{startSec:number,endSec:number}>} noteRanges 参与合成的音符区间（秒）
 * @returns {Array<{startSec:number,endSec:number}>} 升序、互不重叠的空白区间
 */
export function computeSilentRanges(totalSec, noteRanges) {
  const total = Number(totalSec);
  if (!Number.isFinite(total) || total <= 0) return [];
  const occupied = normalizeRanges(noteRanges)
    .map(r => ({ startSec: Math.max(0, r.startSec), endSec: Math.min(total, r.endSec) }))
    .filter(r => r.endSec > r.startSec);
  const out = [];
  let cursor = 0;
  for (const r of occupied) {
    if (r.startSec > cursor) out.push({ startSec: cursor, endSec: r.startSec });
    if (r.endSec > cursor) cursor = r.endSec;
  }
  if (cursor < total) out.push({ startSec: cursor, endSec: total });
  return out;
}

export function clearPreviewRanges() {
  if (inferredRanges.length === 0) return;
  inferredRanges = [];
  refreshPreviewStatus();
}

export function setPreviewStatus(next, percent = null) {
  if (!Object.hasOwn(labels, next)) throw new Error(`Invalid preview phase: ${next}`);
  phase = next;
  const rounded = Number.isFinite(percent) ? Math.round(percent) : null;
  progress = next === 'inferring' && rounded > 0 && rounded < 100 ? rounded : null;
  // 新一轮推理开始（无百分比的 inferring 调用）或离开推理态：清空上一轮区间。
  // 带百分比的 inferring 调用是同一轮内的进度更新，不能清。
  // 离开推理态时连 settledRanges 一起清：下次推理开始时窗口会按当前工程重算，
  // 避免工程改动后残留旧的“无需推理”区间。
  if (next !== 'inferring') {
    inferredRanges = [];
    settledRanges = [];
  } else if (rounded === null) {
    inferredRanges = [];
  }
  refreshPreviewStatus();
}

let _lastRangeLayoutKey = '';

/** 把已推理区间渲染成绿块，位置由窗口注入的 rangeToX 决定（跟随缩放/滚动）。 */
function _renderInferredRanges(line) {
  const ranges = settledRanges.length > 0
    ? normalizeRanges([...settledRanges, ...inferredRanges])
    : inferredRanges;
  const active = phase === 'inferring' && typeof rangeToX === 'function' && ranges.length > 0;
  if (!active) {
    if (_lastRangeLayoutKey !== '') {
      _lastRangeLayoutKey = '';
      for (const el of line.querySelectorAll(':scope > .preview-line-range')) el.remove();
    }
    return;
  }
  const spans = [];
  for (const r of ranges) {
    const x0 = Number(rangeToX(r.startSec));
    const x1 = Number(rangeToX(r.endSec));
    if (!Number.isFinite(x0) || !Number.isFinite(x1) || x1 <= x0) continue;
    spans.push([x0, x1]);
  }
  const key = spans.map(([a, b]) => `${Math.round(a * 10) / 10}:${Math.round(b * 10) / 10}`).join('|');
  if (key === _lastRangeLayoutKey) return;
  _lastRangeLayoutKey = key;
  const frag = document.createDocumentFragment();
  for (const [a, b] of spans) {
    const el = document.createElement('div');
    el.className = 'preview-line-range';
    el.style.left = `${a}px`;
    el.style.width = `${b - a}px`;
    frag.appendChild(el);
  }
  line.replaceChildren(frag);
}

/** 时间轴缩放/滚动/尺寸变化后重新对齐绿块（由窗口的渲染入口调用）。 */
export function refreshPreviewRangeLayout() {
  const line = document.getElementById('preview-line');
  if (line) _renderInferredRanges(line);
}

export function refreshPreviewStatus() {
  const line = document.getElementById('preview-line');
  const status = document.getElementById('preview-status');
  if (!line || !status) return;
  const failed = phase === 'error' || phase === 'load-error';
  const label = t(labels[phase]);
  const text = phase === 'idle' || phase === 'loading' ? ''
    : progress === null ? label : t('main.synthesizingProgress', { progress });
  const display = document.getElementById('preview-status-text');
  if (line.dataset.phase !== phase) {
    line.dataset.phase = status.dataset.phase = phase;
    document.getElementById('preview-retry').hidden = !failed;
  }
  _renderInferredRanges(line);
  if (display.textContent !== text) {
    display.textContent = text;
    if (failed || phase === 'ready') setIcon(display, failed ? 'warning' : 'check', { size: 14 });
  }
  // Screen readers need the phase transition, not every percentage tick.
  const live = document.getElementById('preview-announcement');
  if (live.textContent !== label) live.textContent = label;
}

export function installPreviewStatus(retry) {
  const models = document.getElementById('preview-models');
  const retryButton = document.getElementById('preview-retry');
  const openModels = async () => {
    try {
      await window.electronAPI.resmgrOpen();
    } catch (err) {
      showAlertDialog(`${t('resourceManager.title')}: ${err.message}`);
    }
  };
  models.addEventListener('click', openModels);
  retryButton.addEventListener('click', retry);
  document.addEventListener('localeChanged', refreshPreviewStatus);
  refreshPreviewStatus();
  return () => {
    models.removeEventListener('click', openModels);
    retryButton.removeEventListener('click', retry);
    document.removeEventListener('localeChanged', refreshPreviewStatus);
  };
}
