/**
 * 主窗口钢琴卷帘的绘制层。
 *
 * 两块 canvas：
 *   · `#piano-roll`        —— 键盘、网格、分片范围、音符、标尺（脏键变化时才整块重绘）
 *   · `#piano-roll-overlay`—— 播放头、播放中高亮的音符与琴键、框选矩形（每帧重绘）
 *
 * 主画布是"全量重绘"型：内容与主时间轴的滚动/缩放无关，所以主时间轴动一下
 * 不该把这里也画一遍。要不要画的判据在 index.js（脏键），本文件只负责"给定
 * 状态画对"，不自己判断该不该画。
 *
 * 背板尺寸恒等于视口（CSS 像素 × dpr），滚动用 translate 表达，绝不把画布
 * 撑到内容尺寸 —— 与主时间轴、分片编辑器同一套做法，避免超长工程触到
 * Chromium 的 canvas 尺寸上限。
 *
 * 颜色一律来自 `getCanvasColors()`（主题 token 派生）；键盘用真实钢琴配色，
 * 与主题无关 —— 这一点和分片编辑器一致。
 */

import { state, trackManager } from '../state.js';
import { t } from '../../i18n/index.js';
import { getCanvasColors } from '../../themes/canvasTheme.js';
import { computeLuminanceCached } from '../../themes/colorUtils.js';
import { beatsPerMeasureOf, measureNumberAt } from '../../shared/timeSignature.js';
import { NOTE_TIME_EPS } from '../../shared/activeNotes.js';
import { midiToNoteName } from '../../utils/midiUtils.js';
import { notesInRange } from '../../fragmentEditor/notesIndex.js';
import { PR_LAYOUT, pr, getNotesIndexFor } from './state.js';
import { beatToX, pitchToY, secondsToBeat, clampScroll } from './ops.js';

const BLACK_KEY_PCS = new Set([1, 3, 6, 8, 10]);

// 最长音符时长缓存：键是 notes 数组本身（WeakMap 不阻止 GC），长度变化即失效。
const _maxDurationCache = new WeakMap();
function _maxNoteDuration(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return 0;
  const hit = _maxDurationCache.get(notes);
  if (hit && hit.length === notes.length) return hit.value;
  let value = 0;
  for (const note of notes) {
    if (note && Number.isFinite(note.duration) && note.duration > value) value = note.duration;
  }
  _maxDurationCache.set(notes, { length: notes.length, value });
  return value;
}

/** 当前卷帘呈现的分片 = 主窗口当前选中的分片。 */
export function getActiveFragment() {
  const id = state.selectedFragmentId;
  if (!id) return null;
  return trackManager.getFragment(id) || null;
}

/** 视口内的内容区（去掉键盘列与标尺）。 */
export function getContentMetrics() {
  const contentX = PR_LAYOUT.keyboardWidth;
  const contentY = PR_LAYOUT.rulerHeight;
  return {
    contentX,
    contentY,
    contentW: Math.max(1, pr.width - contentX),
    contentH: Math.max(1, pr.height - contentY),
  };
}

/** 内容总宽对应的拍数：分片尾部再留 32 拍余量，最小 64 拍。 */
function _contentBeats(fragment) {
  const start = Math.max(0, fragment ? fragment.startTime : 0);
  const duration = Math.max(1, fragment ? fragment.duration : 16);
  return Math.max(64, Math.ceil(start + duration + 32));
}

export function getMaxScrollX(fragment) {
  const { contentW } = getContentMetrics();
  return Math.max(0, _contentBeats(fragment) * pr.beatWidth - contentW);
}

export function getMaxScrollY() {
  const { contentH } = getContentMetrics();
  return Math.max(0, 128 * pr.rowHeight - contentH);
}

/**
 * 量测卷帘视口（CSS px）与 DPR，写进 pr.width / pr.height / pr.dpr。
 *
 * 为什么单独抽出来：这三个值是跳过重绘判据（index.js 的 _pianoRollDirtyKey）
 * 的输入之一，必须在**判键之前**就位 —— 否则键里永远是上次画图时的尺寸，
 * 容器变高/变宽/换屏（DPR 变）都判不出"该重画"。
 *
 * 先量尺寸再写头部文案是安全的：头部高度在 CSS 里固定 36px（min-height 也是
 * 36px），文案长短只影响文本截断，不会反过来改变容器高度。
 *
 * @returns {boolean} dom 已就绪并完成量测时 true。
 */
export function measurePianoRollViewport() {
  const { container } = pr.dom || {};
  if (!container) return false;
  pr.width = Math.max(1, container.clientWidth || 1);
  pr.height = Math.max(1, container.clientHeight || 1);
  pr.dpr = window.devicePixelRatio || 1;
  return true;
}

/**
 * 把滚动位置钳到内容范围内（内容比视口小时归零）。
 *
 * 原来这两行在 renderPianoRollCanvas 里；抽出来是因为它会**改写**
 * pr.scrollX / pr.scrollY，而这两个值同样是脏键输入：必须在判键之前钳制。
 * 否则键记的是钳制前的值、画出来的是钳制后的位置，下一帧必然判成"变了"
 * 再白画一次（尺寸变小、缩放收窄、跟随器给出越界值时都会碰上）。
 * 幂等：判键阶段先钳一次，绘制阶段不必重复。
 */
export function clampPianoRollScroll(fragment) {
  const { contentW, contentH } = getContentMetrics();
  pr.scrollX = clampScroll(pr.scrollX, _contentBeats(fragment) * pr.beatWidth, contentW);
  pr.scrollY = clampScroll(pr.scrollY, 128 * pr.rowHeight, contentH);
}

function _ensureCanvasSize(canvas, w, h, dpr) {
  const pw = Math.max(1, Math.round(w * dpr));
  const ph = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== pw) canvas.width = pw;
  if (canvas.height !== ph) canvas.height = ph;
  if (canvas.style.width !== `${w}px`) canvas.style.width = `${w}px`;
  if (canvas.style.height !== `${h}px`) canvas.style.height = `${h}px`;
}

/** 音符填充色：直接用分片颜色，选中态额外描白边。 */
function _noteTextColor(fill) {
  return computeLuminanceCached(fill) < 0.55 ? '#ffffff' : 'rgba(12, 14, 22, 0.92)';
}

/** 视口内的音高范围（含上下各一行余量）。 */
function _visiblePitchRange(scrollY, contentH) {
  const rowHeight = pr.rowHeight;
  const top = Math.floor(scrollY / rowHeight) - 1;
  const bottom = Math.ceil((scrollY + contentH) / rowHeight) + 1;
  const maxPitch = Math.max(0, Math.min(127, 127 - top));
  const minPitch = Math.max(0, Math.min(127, 127 - bottom));
  return { minPitch: Math.min(maxPitch, minPitch), maxPitch: Math.max(maxPitch, minPitch) };
}

/** 更新卷帘头部（分片名 / 小节与音符数 / 颜色点 / 空状态）。 */
export function renderPianoRollChrome(fragment) {
  const { dom } = pr;
  if (!dom) return;
  const hasFragment = !!fragment;
  if (dom.empty) dom.empty.hidden = hasFragment;
  if (dom.fragDot) {
    dom.fragDot.style.background = hasFragment ? (fragment.color || 'var(--accent)') : 'var(--fg-disabled)';
  }
  if (dom.fragName) {
    dom.fragName.textContent = hasFragment
      ? (fragment.name || t('main.newFragment'))
      : t('main.pianoRollNoFragment');
  }
  if (dom.fragMeta) {
    if (!hasFragment) {
      dom.fragMeta.textContent = '';
    } else {
      const beatsPerBar = beatsPerMeasureOf(state.project.timeSignature);
      const startBar = measureNumberAt(fragment.startTime, beatsPerBar);
      const endBar = measureNumberAt(fragment.startTime + fragment.duration - 0.001, beatsPerBar);
      const noteCount = Array.isArray(fragment.notes) ? fragment.notes.length : 0;
      dom.fragMeta.textContent = t('main.pianoRollMeta', {
        start: startBar,
        end: endBar,
        notes: noteCount,
      });
    }
  }
}

/**
 * 主画布重绘。传入的 fragment 由调用方给出（避免这里重复查表）。
 *
 * 这个函数是"全量重绘"，只在脏键变化时被调用（见 index.js 的 renderPianoRoll）；
 * 进来的前提是：视口已量测、滚动已钳制。两件前置都在门控里做，但这里仍然
 * 各做一次 —— 函数自洽（单测/调试直接调用时也对），且用的是同一批源值
 * （同一任务里中间没有布局改动），不会画出与键不一致的尺寸。
 */
export function renderPianoRollCanvas(fragment) {
  const { dom } = pr;
  if (!dom) return;
  const { canvas, container } = dom;
  if (!canvas || !container) return;

  measurePianoRollViewport();
  const width = Math.max(1, pr.width || 1);
  const height = Math.max(1, pr.height || 1);
  const dpr = pr.dpr || 1;
  _ensureCanvasSize(canvas, width, height, dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const c = getCanvasColors();
  const { contentX, contentY, contentW, contentH } = getContentMetrics();

  clampPianoRollScroll(fragment);

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = c.bgApp;
  ctx.fillRect(0, 0, width, height);

  if (!fragment) {
    // 无选中分片：只画标尺底与键盘底，保持面板"在场"而不是一块空白。
    ctx.fillStyle = c.bgPanel;
    ctx.fillRect(0, 0, contentX, height);
    ctx.fillStyle = c.bgElevated;
    ctx.fillRect(0, 0, width, contentY);
    ctx.strokeStyle = c.borderSubtle;
    ctx.beginPath();
    ctx.moveTo(0, contentY + 0.5);
    ctx.lineTo(width, contentY + 0.5);
    ctx.moveTo(contentX + 0.5, 0);
    ctx.lineTo(contentX + 0.5, height);
    ctx.stroke();
    return;
  }

  const rowHeight = pr.rowHeight;
  const beatWidth = pr.beatWidth;
  const { minPitch, maxPitch } = _visiblePitchRange(pr.scrollY, contentH);
  const beatsPerBar = beatsPerMeasureOf(state.project.timeSignature);

  // ---------- 音高行 ----------
  ctx.save();
  ctx.beginPath();
  ctx.rect(contentX, contentY, contentW, contentH);
  ctx.clip();

  ctx.fillStyle = c.bgPanel;
  ctx.fillRect(contentX, contentY, contentW, contentH);
  for (let pitch = maxPitch; pitch >= minPitch; pitch--) {
    if (!BLACK_KEY_PCS.has(((pitch % 12) + 12) % 12)) continue;
    const y = contentY + pitchToY(pitch, rowHeight) - pr.scrollY;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
    ctx.fillRect(contentX, y, contentW, rowHeight);
  }
  // 八度线（每个 C）
  ctx.fillStyle = c.gridLineMajor;
  ctx.globalAlpha = 0.55;
  for (let pitch = maxPitch; pitch >= minPitch; pitch--) {
    if (pitch % 12 !== 0) continue;
    const y = contentY + pitchToY(pitch, rowHeight) - pr.scrollY;
    ctx.fillRect(contentX, y, contentW, 1);
  }
  ctx.globalAlpha = 1;

  // ---------- 分片范围遮罩 ----------
  const fragX = contentX + beatToX(fragment.startTime, beatWidth) - pr.scrollX;
  const fragEndX = contentX + beatToX(fragment.startTime + fragment.duration, beatWidth) - pr.scrollX;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
  if (fragX > contentX) ctx.fillRect(contentX, contentY, Math.min(fragX - contentX, contentW), contentH);
  if (fragEndX < contentX + contentW) {
    const startX = Math.max(contentX, fragEndX);
    ctx.fillRect(startX, contentY, contentX + contentW - startX, contentH);
  }

  // ---------- 纵向网格 ----------
  const firstBeat = Math.floor(pr.scrollX / beatWidth);
  const lastBeat = Math.ceil((pr.scrollX + contentW) / beatWidth);
  const minorStep = beatWidth >= 12 ? 1 : beatsPerBar;
  ctx.lineWidth = 1;
  for (let beat = firstBeat; beat <= lastBeat; beat++) {
    const isBar = Math.abs(beat % beatsPerBar) < 1e-6;
    if (!isBar && Math.abs(beat % minorStep) > 1e-6) continue;
    const x = Math.round(contentX + beat * beatWidth - pr.scrollX) + 0.5;
    if (x < contentX || x > contentX + contentW) continue;
    ctx.strokeStyle = isBar ? c.gridLineMeasure : c.gridLineMinor;
    ctx.globalAlpha = isBar ? 0.9 : 0.6;
    ctx.beginPath();
    ctx.moveTo(x, contentY);
    ctx.lineTo(x, contentY + contentH);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // ---------- 分片边界 ----------
  ctx.strokeStyle = c.accent;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.moveTo(Math.round(fragX) + 0.5, contentY);
  ctx.lineTo(Math.round(fragX) + 0.5, contentY + contentH);
  ctx.moveTo(Math.round(fragEndX) + 0.5, contentY);
  ctx.lineTo(Math.round(fragEndX) + 0.5, contentY + contentH);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // ---------- 音符 ----------
  const index = getNotesIndexFor(fragment);
  // notesInRange 只按"起点"裁剪，长音符从视口左侧伸进来时会被漏掉；
  // 因此把左边界再往前推一个"最长音符时长"（按数组引用缓存，避免每帧 O(n) 扫描）。
  const maxDuration = _maxNoteDuration(fragment.notes);
  const relStart = (pr.scrollX / beatWidth) - fragment.startTime - maxDuration;
  const relEnd = ((pr.scrollX + contentW) / beatWidth) - fragment.startTime;
  const visible = notesInRange(index, relStart, relEnd);
  const fillColor = fragment.color || c.accent;
  const textColor = _noteTextColor(fillColor);

  for (const note of visible) {
    const x = contentX + beatToX(fragment.startTime + note.start, beatWidth) - pr.scrollX;
    const w = Math.max(3, beatToX(note.duration, beatWidth) - 1);
    const y = contentY + pitchToY(note.pitch, rowHeight) - pr.scrollY + 1;
    const h = Math.max(6, rowHeight - 2);
    if (x + w < contentX || x > contentX + contentW || y + h < contentY || y > contentY + contentH) continue;

    const selected = pr.selected.has(note.id);
    // 右边界与重叠判定共用容差（float32 落盘后 end 会比分片末多出 1e-5 拍，
    // 用 1e-6 会把完全合法的音符画成"越界"半透明）；负起点是真正的非法值，
    // 不跟着放宽，否则 -0.5ms 的脏数据也会被当成合法而不再提示。
    const outOfBounds = note.start < -1e-6
      || note.start + note.duration > fragment.duration + NOTE_TIME_EPS;
    ctx.globalAlpha = outOfBounds ? 0.45 : 1;

    ctx.fillStyle = fillColor;
    const radius = Math.min(4, h / 2);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fill();

    // 选中：白色描边 + 轻微高亮；未选中：深色细边保证与浅色背景可分。
    ctx.strokeStyle = selected ? c.noteSelectedBg : 'rgba(0, 0, 0, 0.35)';
    ctx.lineWidth = selected ? 1.6 : 1;
    ctx.beginPath();
    ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, radius);
    ctx.stroke();

    // 右边缘的延长手柄（与编辑器同一提示：光标在那里变 ew-resize）
    if (w > 8) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
      ctx.fillRect(x + w - 3, y + 3, 1.5, h - 6);
    }

    // 歌词字号随行高走：18px 行高下用 13px（可辨认），行高被 Alt+滚轮压到
    // 14 时也不低于 10px；音符条太窄时宁可不画字，也不让它糊成一团。
    if (w > 22 && h >= 12) {
      const lyric = note.isContinuation || note.isSlur || note.noteType === 3
        ? '-'
        : (note.lyric || '');
      if (lyric) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x + 2, y, w - 4, h);
        ctx.clip();
        ctx.fillStyle = textColor;
        ctx.font = `600 ${Math.max(10, Math.min(13, h - 4))}px system-ui, sans-serif`;
        ctx.textBaseline = 'middle';
        ctx.fillText(lyric, x + 4, y + h / 2 + 0.5);
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();

  // ---------- 钢琴键盘 ----------
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, contentY, contentX, contentH);
  ctx.clip();
  ctx.fillStyle = c.bgPanel;
  ctx.fillRect(0, contentY, contentX, contentH);
  for (let pitch = maxPitch; pitch >= minPitch; pitch--) {
    const y = contentY + pitchToY(pitch, rowHeight) - pr.scrollY;
    const isBlack = BLACK_KEY_PCS.has(((pitch % 12) + 12) % 12);
    ctx.fillStyle = isBlack ? c.pianoBlackKey : c.pianoWhiteKey;
    ctx.fillRect(2, y + 0.5, contentX - 4, Math.max(1, rowHeight - 1));
    if (rowHeight >= 14 && pitch % 12 === 0) {
      ctx.fillStyle = isBlack ? '#cfd6e6' : '#4a5168';
      ctx.font = '600 10px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      ctx.fillText(midiToNoteName(pitch), contentX - 7, y + rowHeight / 2);
      ctx.textAlign = 'left';
    }
  }
  ctx.fillStyle = c.pianoKeyBorder;
  ctx.fillRect(contentX - 1, contentY, 1, contentH);
  ctx.restore();

  // ---------- 标尺 ----------
  ctx.fillStyle = c.bgElevated;
  ctx.fillRect(0, 0, width, contentY);
  ctx.strokeStyle = c.borderSubtle;
  ctx.beginPath();
  ctx.moveTo(0, contentY + 0.5);
  ctx.lineTo(width, contentY + 0.5);
  ctx.stroke();

  // 左上角：键盘/标尺交汇处，与键盘同底色，避免标尺压到琴键上。
  ctx.fillStyle = c.bgPanel;
  ctx.fillRect(0, 0, contentX - 1, contentY);

  ctx.fillStyle = c.timeText;
  ctx.font = '600 10px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  const firstBar = Math.floor(firstBeat / beatsPerBar) * beatsPerBar;
  for (let beat = firstBar; beat <= lastBeat; beat += beatsPerBar) {
    const x = contentX + beat * beatWidth - pr.scrollX;
    if (x < contentX - 20 || x > contentX + contentW) continue;
    ctx.fillStyle = c.gridLineMeasure;
    ctx.fillRect(Math.round(x), contentY - 6, 1, 6);
    ctx.fillStyle = c.timeText;
    ctx.fillText(String(measureNumberAt(beat, beatsPerBar)), Math.max(contentX + 3, x + 5), contentY / 2);
  }
  ctx.fillStyle = c.timeText;
  ctx.font = '600 9px system-ui, sans-serif';
  ctx.fillText(t('main.pianoRollBarColumn'), 6, contentY / 2);

  ctx.fillStyle = c.borderSubtle;
  ctx.fillRect(contentX, 0, 1, contentY);
}

/**
 * 叠加层：播放头、播放中高亮的音符与琴键、框选矩形、悬停描边。
 * 每帧都会调用，因此这里只做最少的工作（不重绘网格与音符）。
 */
export function renderPianoRollOverlay(fragment) {
  const { dom } = pr;
  if (!dom || !dom.overlay) return;
  const { overlay, container } = dom;
  const width = Math.max(1, pr.width || container.clientWidth || 1);
  const height = Math.max(1, pr.height || container.clientHeight || 1);
  const dpr = window.devicePixelRatio || 1;
  _ensureCanvasSize(overlay, width, height, dpr);
  const ctx = overlay.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!fragment) return;

  const c = getCanvasColors();
  const { contentX, contentY, contentW, contentH } = getContentMetrics();
  const rowHeight = pr.rowHeight;
  const beatWidth = pr.beatWidth;

  ctx.save();
  ctx.beginPath();
  ctx.rect(contentX, contentY, contentW, contentH);
  ctx.clip();

  // 播放中的音符轮廓 + 琴键高亮
  if (Number.isFinite(pr.playheadSeconds)) {
    const beat = secondsToBeat(pr.playheadSeconds, state.project.bpm);
    const rel = beat - fragment.startTime;
    if (rel >= 0 && rel <= fragment.duration) {
      const activePitches = new Set();
      for (const note of fragment.notes || []) {
        if (rel >= note.start && rel < note.start + note.duration) activePitches.add(note.pitch);
      }
      if (activePitches.size > 0) {
        const isPaused = pr.playheadPaused === true;
        ctx.strokeStyle = c.noteSelectedBg;
        ctx.lineWidth = isPaused ? 1 : 2;
        ctx.globalAlpha = isPaused ? 0.55 : 0.9;
        for (const note of fragment.notes || []) {
          if (!activePitches.has(note.pitch)) continue;
          if (!(rel >= note.start && rel < note.start + note.duration)) continue;
          const x = contentX + beatToX(fragment.startTime + note.start, beatWidth) - pr.scrollX;
          const w = Math.max(3, beatToX(note.duration, beatWidth) - 1);
          const y = contentY + pitchToY(note.pitch, rowHeight) - pr.scrollY + 1;
          const h = Math.max(4, rowHeight - 2);
          ctx.strokeRect(x, y, w, h);
        }
        ctx.globalAlpha = 1;
      }
    }
  }

  // 悬停描边
  if (pr.hoverId != null) {
    const hovered = (fragment.notes || []).find((note) => note.id === pr.hoverId);
    if (hovered) {
      const x = contentX + beatToX(fragment.startTime + hovered.start, beatWidth) - pr.scrollX;
      const w = Math.max(3, beatToX(hovered.duration, beatWidth) - 1);
      const y = contentY + pitchToY(hovered.pitch, rowHeight) - pr.scrollY + 1;
      const h = Math.max(4, rowHeight - 2);
      ctx.strokeStyle = c.accentFg;
      ctx.globalAlpha = 0.75;
      ctx.lineWidth = 1.2;
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
      ctx.globalAlpha = 1;
    }
  }
  ctx.restore();

  // 播放头（跨越标尺与内容区）
  if (Number.isFinite(pr.playheadSeconds)) {
    const beat = secondsToBeat(pr.playheadSeconds, state.project.bpm);
    const x = contentX + beatToX(beat, beatWidth) - pr.scrollX;
    if (x >= contentX && x <= contentX + contentW) {
      ctx.strokeStyle = c.playhead;
      ctx.lineWidth = pr.playheadPaused ? 1 : 1.6;
      ctx.globalAlpha = pr.playheadPaused ? 0.7 : 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, contentY - 6);
      ctx.lineTo(Math.round(x) + 0.5, contentY + contentH);
      ctx.stroke();
      ctx.globalAlpha = 1;
      // 标尺上的小三角
      ctx.fillStyle = c.playhead;
      ctx.beginPath();
      ctx.moveTo(x - 5, contentY - 6);
      ctx.lineTo(x + 5, contentY - 6);
      ctx.lineTo(x, contentY + 1);
      ctx.closePath();
      ctx.fill();
    }
  }

  // 框选矩形
  if (pr.marquee) {
    const { x0, y0, x1, y1 } = pr.marquee;
    const left = Math.min(x0, x1);
    const top = Math.min(y0, y1);
    const w = Math.abs(x1 - x0);
    const h = Math.abs(y1 - y0);
    ctx.fillStyle = c.selectionBg;
    ctx.globalAlpha = 0.18;
    ctx.fillRect(left, top, w, h);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = 1;
    ctx.strokeRect(left + 0.5, top + 0.5, w, h);
  }
}
