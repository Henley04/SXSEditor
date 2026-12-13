/**
 * 主窗口钢琴卷帘的纯运算层。
 *
 * 设计约束：这里**不碰 DOM、不读全局 state、不 import 渲染模块**。
 * 所有函数都是"输入 → 输出"，便于单测锁定契约。渲染与交互见
 * `render.js` / `index.js`，运行时状态见 `state.js`。
 *
 * 坐标约定（与独立编辑器一致的地方会注明）：
 *   · 拍 = 四分音符为 1 的时间单位（MIDI beat）；秒 = 拍 × 60 / bpm。
 *   · 卷帘横轴使用**工程绝对拍**（0 = 工程起点），音符自身的 `start`
 *     是**分片内相对拍**，两者相差 fragment.startTime。
 *   · 音高 0..127，127 在最上方。
 */

import { NOTE_TIME_EPS } from '../../shared/activeNotes.js';

/** 最小时长：十六分音符。与 editor 一致，防止拖出零长度音符。 */
export const MIN_NOTE_DURATION = 1 / 16;

/** 空白处新建音符的默认时长：十六分音符之上取一拍的四分之一。 */
export const DEFAULT_NOTE_DURATION = 1 / 4;

export function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * 吸附取整 —— 与 `fragmentEditor/canvasRenderer.js` 的 snapBeats 同一语义：
 * `Math.round(beats / grid) * grid`，grid <= 0 表示关闭吸附（原值返回）。
 */
export function snapBeat(beat, grid) {
  if (!Number.isFinite(beat)) return 0;
  if (!(grid > 0)) return beat;
  return Math.round(beat / grid) * grid;
}

/** 新建/改长度时的时长下限：不小于吸附网格，也不小于十六分音符。 */
export function durationFloor(grid) {
  return Math.max(MIN_NOTE_DURATION, grid > 0 ? grid : 0);
}

/**
 * 量化：把（选中的）音符起点吸附到网格。
 * 纯函数，不修改入参；返回需要应用的增量列表，调用方据此提交一次历史。
 *
 * @param {Array} notes 音符数组
 * @param {Set<number>|null} ids 参与量化的 id 集合；null = 全部
 * @param {number} grid 网格（拍）
 * @returns {{updates: Array<{id:number,start:number}>, changed: boolean}}
 */
export function quantizeNotes(notes, ids, grid) {
  const updates = [];
  if (!Array.isArray(notes) || !(grid > 0)) return { updates, changed: false };
  for (const note of notes) {
    if (!note) continue;
    if (ids && !ids.has(note.id)) continue;
    const next = snapBeat(note.start, grid);
    if (next < 0) continue;
    // 与重叠判定同一容差：float32 化的 start 与网格目标差 1e-7 级时，
    // 不该产生"其实没动"的撤销记录与脏标记。
    if (Math.abs(next - note.start) > NOTE_TIME_EPS) updates.push({ id: note.id, start: next });
  }
  return { updates, changed: updates.length > 0 };
}

/** 音高 → 世界坐标 y（行顶）。 */
export function pitchToY(pitch, rowHeight) {
  return (127 - pitch) * rowHeight;
}

/** 世界坐标 y → 音高（点击落在哪一行）。 */
export function yToPitch(y, rowHeight) {
  if (!(rowHeight > 0)) return 60;
  return clampNumber(127 - Math.floor(y / rowHeight), 0, 127);
}

/** 拍 → 世界坐标 x（工程绝对拍）。 */
export function beatToX(beat, beatWidth) {
  return beat * beatWidth;
}

/** 世界坐标 x → 拍（工程绝对拍）。 */
export function xToBeat(x, beatWidth) {
  return beatWidth > 0 ? x / beatWidth : 0;
}

/** 秒 → 拍。 */
export function secondsToBeat(seconds, bpm) {
  return (Number.isFinite(seconds) ? seconds : 0) * (bpm || 120) / 60;
}

/**
 * 「适配当前分片」的水平缩放：让分片宽度正好填满内容区。
 * 返回 null 表示参数不成立（调用方保留原值），否则钳到 [min, max]。
 */
export function computeFitBeatWidth(durationBeats, contentWidthPx, min = 10, max = 90) {
  if (!(durationBeats > 0) || !(contentWidthPx > 0)) return null;
  return clampNumber(contentWidthPx / durationBeats, min, max);
}

/**
 * 让音符的平均音高落在视口中线所需的竖直滚动位置。
 * 无音符时按 fallbackPitch；结果未钳制（调用方用 clampScroll 处理上限）。
 */
export function computePitchCenterScroll(notes, viewHeightPx, rowHeight, fallbackPitch = 60) {
  if (!(rowHeight > 0) || !(viewHeightPx > 0)) return 0;
  let min = Infinity;
  let max = -Infinity;
  for (const note of notes || []) {
    if (!note || !Number.isFinite(note.pitch)) continue;
    if (note.pitch < min) min = note.pitch;
    if (note.pitch > max) max = note.pitch;
  }
  const center = Number.isFinite(min) ? (min + max) / 2 : fallbackPitch;
  return pitchToY(center, rowHeight) - viewHeightPx / 2 + rowHeight / 2;
}

/** 一维滚动钳制：内容比视口小时恒为 0。 */
export function clampScroll(scroll, contentSize, viewSize) {
  const max = Math.max(0, contentSize - viewSize);
  return clampNumber(scroll, 0, max);
}

/** 深拷贝音符数组（快照/撤销用；音符是扁平对象，浅拷贝即可）。 */
export function notesSnapshot(notes) {
  return (Array.isArray(notes) ? notes : []).map((note) => ({ ...note }));
}

/**
 * 音符集合指纹：与顺序无关（notesIndex 会在原地排序，顺序不可靠），
 * 用于判断一次手势是否真的改到了内容 —— 没改就不该产生撤销记录与脏标记。
 */
export function notesFingerprint(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return '';
  const rows = new Array(notes.length);
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i] || {};
    rows[i] = [
      n.id,
      Number.isFinite(n.start) ? n.start.toFixed(6) : '',
      Number.isFinite(n.duration) ? n.duration.toFixed(6) : '',
      n.pitch,
      n.lyric ?? '',
      n.noteType ?? 0,
      n.isContinuation ? 1 : 0,
      n.isSlur ? 1 : 0,
    ].join(',');
  }
  rows.sort();
  return rows.join('|');
}

/**
 * 歌词输入值的显示形态 —— 与编辑器 `lyricEditorValue` 一致：
 * 延续音/延音线显示为 `-`。
 */
export function lyricDisplayValue(note) {
  if (!note) return '';
  return (note.isContinuation || note.isSlur || note.noteType === 3) ? '-' : (note.lyric || '');
}

/**
 * 歌词输入值的落盘形态 —— 与编辑器 `applyLyricEditorValue` 一致：
 * `-` 表示延续音（清空歌词并打标记），空字符串表示有音符但还没有字。
 * 直接改 note（编辑器就是这么做的），返回 void。
 */
export function applyLyricValue(note, value) {
  if (!note) return;
  const text = String(value ?? '').trim();
  const continuation = text === '-';
  note.lyric = continuation ? '' : value;
  note.isContinuation = continuation;
  note.isSlur = continuation;
  note.noteType = continuation ? 3 : (text ? 2 : 1);
  note.phonemeAdjustments = null;
}
