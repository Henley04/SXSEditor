import { FRAGMENT_HEIGHT, HEADER_HEIGHT, SINGER_ROW_HEIGHT } from './constants.js';
import { getCanvasColors } from '../themes/canvasTheme.js';
import { beatsPerMeasureOf, measureNumberAt } from '../shared/timeSignature.js';
import { formatTime } from './uiControls.js';
import { t } from '../i18n/index.js';

const LOUPE_WIDTH = 360;
const LOUPE_HEIGHT = 188;
const LOUPE_MARGIN = 8;
const LOUPE_GAP = 12;
const PLOT_INSET_X = 10;
const PLOT_TOP = 34;
const PLOT_HEIGHT = 108;
const FOOTER_TOP = 166;
const VIEW_BEATS = 8;
const ATLAS_MAX_WIDTH = 16384;
const ATLAS_HEIGHT = PLOT_HEIGHT;
const ATLAS_MAX_ENTRIES = 12;

let _root = null;
let _canvas = null;
let _raf = 0;
let _pending = null;
let _lastSide = 'above';
let _atlasCache = new Map();
let _atlasBytes = 0;
// 标题截断缓存：截断结果只取决于 (文本, maxWidth, 字体)。旧实现每帧对长标题
// 做 O(len) 的 measureText 循环；缓存后同一标题只在首次测量。
const _titleClipCache = new Map();

function _clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function _calculateAtlasBytes(width) {
  return width * ATLAS_HEIGHT * 4;
}

function _noteFill(color) {
  const raw = String(color || '').match(/^#([0-9a-f]{6})$/i)?.[1];
  if (!raw) return 'rgba(255, 255, 255, 0.72)';
  const n = parseInt(raw, 16);
  const luminance = (
    0.2126 * ((n >> 16) & 255)
    + 0.7152 * ((n >> 8) & 255)
    + 0.0722 * (n & 255)
  ) / 255;
  return luminance < 0.55
    ? 'rgba(255, 255, 255, 0.72)'
    : 'rgba(15, 15, 28, 0.58)';
}

function _buildAtlas(fragment, width) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = ATLAS_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const notes = fragment.notes || [];
  let minPitch = 127;
  let maxPitch = 0;
  for (const note of notes) {
    if (!Number.isFinite(note.start) || note.start >= fragment.duration) continue;
    minPitch = Math.min(minPitch, note.pitch);
    maxPitch = Math.max(maxPitch, note.pitch);
  }
  if (minPitch > maxPitch) {
    minPitch = 60;
    maxPitch = 72;
  }
  const pitchRange = Math.max(6, maxPitch - minPitch + 1);
  const noteHeight = Math.max(2, ATLAS_HEIGHT / pitchRange);
  ctx.fillStyle = _noteFill(fragment.color);
  for (const note of notes) {
    if (!Number.isFinite(note.start) || !Number.isFinite(note.duration)) continue;
    const start = Math.max(0, note.start);
    const end = Math.min(fragment.duration, note.start + Math.max(0, note.duration));
    if (end <= start) continue;
    const x = (start / fragment.duration) * width;
    const noteWidth = Math.max(1, ((end - start) / fragment.duration) * width);
    const y = ((maxPitch - note.pitch) / pitchRange) * ATLAS_HEIGHT;
    ctx.fillRect(x, y, noteWidth, noteHeight);
  }
  return canvas;
}

function _getAtlas(fragment) {
  const notes = fragment.notes || [];
  const hit = _atlasCache.get(fragment.id);
  if (hit && hit.notes === notes && hit.length === notes.length
      && hit.duration === fragment.duration && hit.color === fragment.color) {
    return hit.canvas;
  }

  const width = Math.min(
    ATLAS_MAX_WIDTH,
    Math.max(720, Math.ceil(fragment.duration * 128)),
  );
  const canvas = _buildAtlas(fragment, width);
  if (!canvas) return null;
  if (hit) _atlasBytes -= _calculateAtlasBytes(hit.width);
  const bytes = _calculateAtlasBytes(width);
  // 超预算时逐出最久未用的条目（Map 迭代序 = 插入序，set 已有 key 会移到
  // 尾部，故头部就是 LRU）。旧实现整体 clear()：长项目跨多片段平移时会把
  // 全部图集一次丢光、随后反复重建最大 ~7MB 的位图。
  while (_atlasCache.size >= ATLAS_MAX_ENTRIES || _atlasBytes + bytes > 32 * 1024 * 1024) {
    const oldest = _atlasCache.keys().next();
    if (oldest.done) break;
    const evicted = _atlasCache.get(oldest.value);
    _atlasBytes -= _calculateAtlasBytes(evicted.width);
    _atlasCache.delete(oldest.value);
  }
  _atlasCache.set(fragment.id, {
    canvas,
    notes,
    length: notes.length,
    duration: fragment.duration,
    color: fragment.color,
    width,
  });
  _atlasBytes += bytes;
  return canvas;
}

export function getLoupePlotWidth() {
  return Math.min(LOUPE_WIDTH, window.innerWidth - LOUPE_MARGIN * 2) - PLOT_INSET_X * 2;
}

export function computeLoupeViewport(fragment, focusBeat, viewBeats = VIEW_BEATS) {
  const duration = Math.max(0.25, fragment.duration);
  const span = Math.min(duration, Math.max(0.25, viewBeats));
  const safeFocus = Number.isFinite(focusBeat) ? focusBeat : duration / 2;
  const start = _clamp(safeFocus - span / 2, 0, duration - span);
  return { start, end: start + span, duration };
}

export function computeLoupePlacement(anchorX, anchorY, bounds, mode, previousSide = 'above') {
  const width = Math.min(LOUPE_WIDTH, window.innerWidth - LOUPE_MARGIN * 2);
  const height = Math.min(LOUPE_HEIGHT, window.innerHeight - LOUPE_MARGIN * 2);
  const left = _clamp(anchorX - width / 2, LOUPE_MARGIN, window.innerWidth - width - LOUPE_MARGIN);
  if (mode === 'inspect') {
    return {
      left,
      top: _clamp(bounds.top + HEADER_HEIGHT + LOUPE_GAP, LOUPE_MARGIN, window.innerHeight - height - LOUPE_MARGIN),
      width,
      height,
    };
  }

  const above = anchorY - bounds.top - LOUPE_GAP - height;
  const below = bounds.bottom - anchorY - LOUPE_GAP - height;
  let side = previousSide;
  if (above < LOUPE_MARGIN && below >= LOUPE_MARGIN) side = 'below';
  else if (below < LOUPE_MARGIN && above >= LOUPE_MARGIN) side = 'above';
  else if (above >= LOUPE_MARGIN && below >= LOUPE_MARGIN && Math.abs(above - below) > 24) {
    side = above > below ? 'above' : 'below';
  } else if (above < LOUPE_MARGIN && below < LOUPE_MARGIN) {
    side = above > below ? 'above' : 'below';
  }
  const preferredTop = side === 'above' ? anchorY - LOUPE_GAP - height : anchorY + LOUPE_GAP;
  return {
    left,
    top: _clamp(preferredTop, LOUPE_MARGIN, window.innerHeight - height - LOUPE_MARGIN),
    width,
    height,
  };
}

export function isTimelineHeaderAt(y) {
  return y >= 0 && y <= HEADER_HEIGHT;
}

export function computeTimelinePanScroll(originalScrollX, originalScrollY, startClientX, startClientY, clientX, clientY, threshold) {
  const deltaX = clientX - startClientX;
  const deltaY = clientY - startClientY;
  if (Math.abs(deltaX) < threshold && Math.abs(deltaY) < threshold) return null;
  return {
    x: Math.max(0, originalScrollX - deltaX),
    y: Math.max(0, originalScrollY - deltaY),
  };
}

export function computeLoupePanFocus(initialFocusBeat, deltaX, deltaY, duration, threshold, beatWidth = 40) {
  if (Math.abs(deltaX) < threshold && Math.abs(deltaY) < threshold) return null;
  return _clamp(initialFocusBeat + deltaX / beatWidth, 0, duration);
}

export function computeTimelineEdgeScroll(clientX, left, right, zone = 32, maxSpeed = 1500) {
  if (clientX < left + zone) {
    const depth = _clamp(left + zone - clientX, 0, zone);
    return { dir: -1, speed: (depth / zone) * maxSpeed };
  }
  if (clientX > right - zone) {
    const depth = _clamp(clientX - (right - zone), 0, zone);
    return { dir: 1, speed: (depth / zone) * maxSpeed };
  }
  return { dir: 0, speed: 0 };
}

export function computeLoupePlayheadBeat(playheadSeconds, fragmentStartTime, bpm) {
  return (playheadSeconds * bpm / 60) - fragmentStartTime;
}

export function findFragmentForPointer(fragments, singers, x, y, beatWidth = 40) {
  return isTimelineHeaderAt(y)
    ? findFragmentAtX(fragments, singers, x, beatWidth)
    : findFragmentAtPoint(fragments, singers, x, y, beatWidth);
}

export function findFragmentAtX(fragments, singers, x, beatWidth = 40) {
  for (const singer of singers) {
    if (singer.type === 'accompaniment') continue;
    for (const fragment of fragments) {
      if (fragment.singerId !== singer.id) continue;
      const start = fragment.startTime * beatWidth;
      const end = start + fragment.duration * beatWidth;
      if (x >= start && x <= end) return fragment;
    }
  }
  return null;
}

export function findFragmentAtPoint(fragments, singers, x, y, beatWidth = 40) {
  if (y < HEADER_HEIGHT) return null;
  const singerIndex = Math.floor((y - HEADER_HEIGHT) / SINGER_ROW_HEIGHT);
  const singer = singers[singerIndex];
  if (!singer || singer.type === 'accompaniment') return null;
  const rowY = singerIndex * SINGER_ROW_HEIGHT + HEADER_HEIGHT;
  if (y < rowY + 4 || y >= rowY + 4 + FRAGMENT_HEIGHT) return null;
  for (const fragment of fragments) {
    if (fragment.singerId !== singer.id) continue;
    const start = fragment.startTime * beatWidth;
    const end = start + fragment.duration * beatWidth;
    if (x >= start && x <= end) return fragment;
  }
  return null;
}

function _ensureRoot() {
  if (_root && document.body.contains(_root)) return;
  _root = document.createElement('div');
  _root.className = 'timeline-loupe';
  _root.setAttribute('aria-hidden', 'true');
  _root.style.display = 'none';
  _canvas = document.createElement('canvas');
  _root.appendChild(_canvas);
  document.body.appendChild(_root);
  window.addEventListener('resize', hideTimelineLoupe);
}

// Width is passed in from the caller instead of reading _canvas.clientWidth:
// _render writes style/canvas dimensions just above these calls, and reading
// clientWidth after a style write forces a synchronous layout every frame.
function _drawBoundary(ctx, x, active, top, bottom, width) {
  if (x < PLOT_INSET_X - 1 || x > width - PLOT_INSET_X + 1) return;
  ctx.save();
  ctx.strokeStyle = active ? '#ff5555' : '#8fb7ff';
  ctx.lineWidth = active ? 2.5 : 1.5;
  ctx.beginPath();
  ctx.moveTo(x, top);
  ctx.lineTo(x, bottom);
  ctx.stroke();
  if (active) {
    ctx.fillStyle = '#ff5555';
    ctx.beginPath();
    ctx.moveTo(x, top - 4);
    ctx.lineTo(x + 4, top);
    ctx.lineTo(x, top + 4);
    ctx.lineTo(x - 4, top);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function _drawOffscreenBoundary(ctx, side, top, bottom, width) {
  const x = side === 'left' ? PLOT_INSET_X + 4 : width - PLOT_INSET_X - 4;
  const direction = side === 'left' ? 1 : -1;
  ctx.save();
  ctx.fillStyle = '#8fb7ff';
  ctx.beginPath();
  ctx.moveTo(x, (top + bottom) / 2);
  ctx.lineTo(x + direction * 7, (top + bottom) / 2 - 5);
  ctx.lineTo(x + direction * 7, (top + bottom) / 2 + 5);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function _render() {
  _raf = 0;
  if (!_pending || !_root) return;
  const options = _pending;
  _pending = null;
  const { fragment, focusBeat, mode, activeEdge, playheadSeconds } = options;
  const placement = computeLoupePlacement(
    options.anchorX,
    options.anchorY,
    options.bounds,
    mode,
    _lastSide,
  );
  const side = options.anchorY - placement.top > placement.height / 2 ? 'above' : 'below';
  _lastSide = side;
  const dpr = window.devicePixelRatio || 1;
  _root.style.left = `${placement.left}px`;
  _root.style.top = `${placement.top}px`;
  _root.style.width = `${placement.width}px`;
  _root.style.height = `${placement.height}px`;
  _root.style.display = 'block';
  const pixelWidth = Math.max(1, Math.round(placement.width * dpr));
  const pixelHeight = Math.max(1, Math.round(placement.height * dpr));
  if (_canvas.width !== pixelWidth) _canvas.width = pixelWidth;
  if (_canvas.height !== pixelHeight) _canvas.height = pixelHeight;
  _canvas.style.width = `${placement.width}px`;
  _canvas.style.height = `${placement.height}px`;

  const ctx = _canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const colors = getCanvasColors();
  const width = placement.width;
  ctx.clearRect(0, 0, width, placement.height);
  ctx.fillStyle = colors.hudBg;
  ctx.fillRect(0, 0, width, placement.height);

  const view = computeLoupeViewport(fragment, focusBeat, options.viewBeats);
  const plotWidth = width - PLOT_INSET_X * 2;
  const beatWidth = plotWidth / (view.end - view.start);
  const bpm = options.bpm || 120;
  const secondsPerBeat = 60 / bpm;
  const globalStart = options.projectStart + view.start * secondsPerBeat;
  const globalEnd = options.projectStart + view.end * secondsPerBeat;

  ctx.fillStyle = colors.fgPrimary;
  ctx.font = '600 12px sans-serif';
  const title = fragment.name || t('main.newFragment');
  const titleMaxWidth = Math.max(40, width - 112);
  let displayTitle = title;
  if (ctx.measureText(displayTitle).width > titleMaxWidth) {
    const clipKey = `${ctx.font}\u0000${titleMaxWidth}\u0000${title}`;
    displayTitle = _titleClipCache.get(clipKey);
    if (displayTitle === undefined) {
      displayTitle = title;
      while (displayTitle.length > 1 && ctx.measureText(displayTitle + '…').width > titleMaxWidth) {
        displayTitle = displayTitle.slice(0, -1);
      }
      displayTitle += '…';
      if (_titleClipCache.size > 256) _titleClipCache.clear();
      _titleClipCache.set(clipKey, displayTitle);
    }
  }
  ctx.fillText(displayTitle, PLOT_INSET_X, 18);
  ctx.fillStyle = colors.fgMuted;
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(formatTime(globalStart), width - PLOT_INSET_X, 18);
  ctx.textAlign = 'left';

  ctx.fillStyle = colors.bgApp;
  ctx.fillRect(PLOT_INSET_X, PLOT_TOP, plotWidth, PLOT_HEIGHT);
  ctx.save();
  ctx.beginPath();
  ctx.rect(PLOT_INSET_X, PLOT_TOP, plotWidth, PLOT_HEIGHT);
  ctx.clip();

  const firstBeat = Math.floor(view.start);
  const lastBeat = Math.ceil(view.end);
  const beatsPerMeasure = beatsPerMeasureOf(options.timeSignature);
  for (let beat = firstBeat; beat <= lastBeat; beat++) {
    const x = PLOT_INSET_X + (beat - view.start) * beatWidth;
    const isMeasure = Math.abs(beat / beatsPerMeasure - Math.round(beat / beatsPerMeasure)) < 1e-6;
    ctx.strokeStyle = isMeasure ? colors.gridLineMeasure : colors.gridLineMinor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, 24);
    ctx.lineTo(x, PLOT_TOP + PLOT_HEIGHT);
    ctx.stroke();
  }
  for (let row = 0; row <= 6; row++) {
    const y = PLOT_TOP + (row / 6) * PLOT_HEIGHT;
    ctx.strokeStyle = colors.gridLineMinor;
    ctx.beginPath();
    ctx.moveTo(PLOT_INSET_X, y);
    ctx.lineTo(width - PLOT_INSET_X, y);
    ctx.stroke();
  }

  const atlas = _getAtlas(fragment);
  if (atlas) {
    const sourceX = (view.start / view.duration) * atlas.width;
    const sourceWidth = ((view.end - view.start) / view.duration) * atlas.width;
    ctx.drawImage(
      atlas,
      sourceX,
      0,
      Math.max(1, sourceWidth),
      ATLAS_HEIGHT,
      PLOT_INSET_X,
      PLOT_TOP,
      plotWidth,
      PLOT_HEIGHT,
    );
  }

  const fragmentStartX = PLOT_INSET_X - view.start * beatWidth;
  const fragmentEndX = PLOT_INSET_X + (view.duration - view.start) * beatWidth;
  _drawBoundary(ctx, fragmentStartX, activeEdge === 'left', 24, PLOT_TOP + PLOT_HEIGHT, width);
  _drawBoundary(ctx, fragmentEndX, activeEdge === 'right', 24, PLOT_TOP + PLOT_HEIGHT, width);
  if (fragmentStartX < PLOT_INSET_X) _drawOffscreenBoundary(ctx, 'left', PLOT_TOP, PLOT_TOP + PLOT_HEIGHT, width);
  if (fragmentEndX > width - PLOT_INSET_X) _drawOffscreenBoundary(ctx, 'right', PLOT_TOP, PLOT_TOP + PLOT_HEIGHT, width);

  if (Number.isFinite(playheadSeconds)) {
    const playheadBeat = computeLoupePlayheadBeat(playheadSeconds, fragment.startTime, bpm);
    const playheadX = PLOT_INSET_X + (playheadBeat - view.start) * beatWidth;
    if (playheadX >= PLOT_INSET_X && playheadX <= width - PLOT_INSET_X) {
      ctx.strokeStyle = colors.playhead;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(playheadX, 24);
      ctx.lineTo(playheadX, PLOT_TOP + PLOT_HEIGHT);
      ctx.stroke();
      ctx.fillStyle = colors.playhead;
      ctx.beginPath();
      ctx.moveTo(playheadX - 5, 24);
      ctx.lineTo(playheadX + 5, 24);
      ctx.lineTo(playheadX, 30);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.restore();

  const firstVisibleMeasure = Math.max(0, Math.ceil(view.start / beatsPerMeasure) * beatsPerMeasure);
  ctx.font = '9px sans-serif';
  ctx.fillStyle = colors.timeText;
  for (let beat = firstVisibleMeasure; beat <= view.end; beat += beatsPerMeasure) {
    const x = PLOT_INSET_X + (beat - view.start) * beatWidth + 3;
    if (x < width - PLOT_INSET_X - 12) {
      ctx.fillText(String(measureNumberAt(fragment.startTime + beat, beatsPerMeasure)), x, 30);
    }
  }

  ctx.fillStyle = colors.fgMuted;
  ctx.font = '10px sans-serif';
  ctx.fillText(
    t('main.measureRange', {
      start: measureNumberAt(fragment.startTime + view.start, beatsPerMeasure),
      end: measureNumberAt(fragment.startTime + view.end - 0.001, beatsPerMeasure),
    }),
    PLOT_INSET_X,
    FOOTER_TOP + 6,
  );
  ctx.textAlign = 'right';
  ctx.fillText(formatTime(globalEnd), width - PLOT_INSET_X, FOOTER_TOP + 6);
  ctx.textAlign = 'left';
}

export function showTimelineLoupe(options) {
  _ensureRoot();
  _pending = options;
  if (!_raf) _raf = requestAnimationFrame(_render);
}

export function hideTimelineLoupe() {
  _pending = null;
  if (_raf) {
    cancelAnimationFrame(_raf);
    _raf = 0;
  }
  if (_root) _root.style.display = 'none';
}

export function invalidateTimelineLoupeCache() {
  _atlasCache.clear();
  _atlasBytes = 0;
}
