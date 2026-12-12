/**
 * Notes index for O(log n) hit-test / overlap detection / viewport culling.
 *
 * Invariants maintained:
 *   - `notes` array is sorted by start ascending; ties broken by duration
 *     descending (longer notes win when sharing a start tick, so they show up
 *     first in iteration and are preferred for hit-test at the shared start).
 *   - `pitchIndex` is a Map<pitch, number[]> mapping each pitch value to the
 *     sorted array of indices into `notes`. Rebuilt lazily when dirty.
 *   - `version` increments on every mutation that invalidates caches.
 *
 * All functions are pure w.r.t. the index object: callers pass the index in,
 * we mutate it explicitly and return it. No hidden module-level state.
 */

import { NOTE_TIME_EPS, overlapEpsFor } from '../shared/activeNotes.js';

// 精确比较容差：只用于排序 / 查询 / 命中测试（这些地方不该扩大边界，
// 否则会漏掉或误选边界上的音符）。
const EPS = 1e-9;
// 重叠判定容差：吸收 float32 拍位置落盘带来的 1e-5 拍级"假重叠"，
// 见 shared/activeNotes.js 的 NOTE_TIME_EPS 注释。单次判定还要按区间宽度
// 收缩，用 overlapEpsFor()。
const OVERLAP_EPS = NOTE_TIME_EPS;

/**
 * Compare two notes by (start asc, duration desc).
 * @param {{start:number,duration:number}} a
 * @param {{start:number,duration:number}} b
 */
export function compareNotes(a, b) {
  if (a.start < b.start - EPS) return -1;
  if (a.start > b.start + EPS) return 1;
  // Same start: longer first (so it appears earlier in array and wins
  // hit-test at the shared boundary).
  if (a.duration > b.duration + EPS) return -1;
  if (a.duration < b.duration - EPS) return 1;
  return 0;
}

/**
 * Create a fresh index wrapping an existing notes array (which will be sorted
 * in place). The caller still owns `notes` — index just adds bookkeeping.
 * @param {Array} notes
 */
export function createNotesIndex(notes) {
  const idx = {
    notes,
    sorted: false,
    pitchIndex: null,
    pitchIndexVersion: -1,
    // 每个 pitch 内"前缀最大 end"（与 pitchIndex 的 arr 同下标）。ends 并不
    // 随 start 单调（长音在前、短音在后的情形），反向扫描只看当前音符的 end
    // 会提前停止并漏掉更早的长音；用前缀最大值可安全 break。
    pitchMaxEnd: null,
    // Max note duration seen in the array. Refreshed on every sort. Used as
    // a lower-bound safety window for findAdjacentBoundary so we can binary
    // search the start index instead of scanning from 0.
    maxDuration: 0,
    maxDurationVersion: -1,
    // Tracks notes.length at last sort. When external code mutates the array
    // via splice/push (changing length without changing the reference),
    // ensureSorted detects the mismatch and invalidates cached indices.
    notesLength: 0,
    version: 0,
    // External mutation counter bookkeeping (see ensureSorted).
    versioned: false,
    externalVersion: -1,
  };
  ensureSorted(idx);
  return idx;
}

/**
 * Mark the index dirty. Call this after any unsorted mutation (push, splice,
 * direct assignment of start/duration). The next read will re-sort lazily.
 */
export function markDirty(idx) {
  idx.sorted = false;
  idx.pitchIndex = null;
  idx.pitchIndexVersion = -1;
  idx.pitchMaxEnd = null;
  idx.maxDuration = 0;
  idx.maxDurationVersion = -1;
  idx.version++;
}

/**
 * Sort notes array in place if dirty and rebuild pitch index.
 * O(n log n) when dirty, O(n) at most once per external version, O(1) otherwise.
 *
 * `externalVersion` (optional) is the caller's mutation counter (state.js
 * bumpNotesVersion()). When provided, the O(n) order-verification scan runs
 * only when the counter changed instead of on every read, so repeated queries
 * (viewport culling / hit-test per frame) no longer degrade to O(n).
 * Callers that mutate note.start/duration in place without bumping the counter
 * must call markDirty() (or _markNotesIndexDirty in canvasRenderer).
 */
export function ensureSorted(idx, externalVersion) {
  // Detect array length changes (splice/push) that the sort-order check
  // below would miss. A length mismatch means indices stored in pitchIndex
  // are stale and must be rebuilt.
  if (idx.sorted && idx.notes.length !== idx.notesLength) {
    idx.sorted = false;
  }
  if (idx.sorted) {
    if (externalVersion !== undefined) {
      idx.versioned = true;
      if (idx.externalVersion !== externalVersion) {
        idx.externalVersion = externalVersion;
        _verifySorted(idx);
      }
    } else if (!idx.versioned) {
      // Legacy behaviour (no version supplied by anyone): verify every read.
      _verifySorted(idx);
    }
  }
  if (idx.sorted) {
    _ensureMaxDuration(idx);
    return;
  }
  idx.notes.sort(compareNotes);
  idx.sorted = true;
  idx.notesLength = idx.notes.length;
  idx.pitchIndex = null;
  idx.pitchIndexVersion = -1;
  idx.pitchMaxEnd = null;
  idx.maxDuration = 0;
  idx.maxDurationVersion = -1;
  idx.version++;
  _ensureMaxDuration(idx);
}

/**
 * Mark the index unsorted if the array is no longer ordered.
 *
 * 同时看守"就地改了 duration、顺序没变"：pitchMaxEnd 是从 duration 派生的
 * 前缀最大 end 缓存，duration 只在变大时会让缓存偏小，从而让反向扫描提前
 * break、漏掉真实重叠。maxDuration 是同一批数据的最大值，比对它就能发现
 * 这种绕过 markDirty 的改动（变小只会让缓存偏大，多扫几个候选，安全）。
 */
function _verifySorted(idx) {
  let maxDuration = 0;
  for (let i = 0; i < idx.notes.length; i++) {
    const note = idx.notes[i];
    if (note.duration > maxDuration) maxDuration = note.duration;
    if (i > 0 && compareNotes(idx.notes[i - 1], note) > 0) {
      idx.sorted = false;
      return;
    }
  }
  if (idx.maxDurationVersion === idx.version && Math.abs(maxDuration - idx.maxDuration) > EPS) {
    idx.sorted = false;
  }
}

/**
 * Refresh idx.maxDuration if stale. O(n) scan but only runs when version
 * changed; cached otherwise. Used by findAdjacentBoundary to lower-bound
 * the binary search window.
 */
function _ensureMaxDuration(idx) {
  if (idx.maxDurationVersion === idx.version) return;
  let m = 0;
  for (let i = 0; i < idx.notes.length; i++) {
    const d = idx.notes[i].duration;
    if (d > m) m = d;
  }
  idx.maxDuration = m;
  idx.maxDurationVersion = idx.version;
}

function _ensurePitchIndex(idx) {
  ensureSorted(idx);
  if (idx.pitchIndex && idx.pitchIndexVersion === idx.version) return;
  const map = new Map();
  for (let i = 0; i < idx.notes.length; i++) {
    const n = idx.notes[i];
    let arr = map.get(n.pitch);
    if (!arr) {
      arr = [];
      map.set(n.pitch, arr);
    }
    // notes is already sorted by start, so push preserves order per pitch
    arr.push(i);
  }
  // 与 pitchIndex 同步构建每个 pitch 的前缀最大 end。
  const maxEndMap = new Map();
  for (const [pitch, arr] of map) {
    const maxEnds = new Float64Array(arr.length);
    let running = -Infinity;
    for (let k = 0; k < arr.length; k++) {
      const note = idx.notes[arr[k]];
      const end = note.start + note.duration;
      if (end > running) running = end;
      maxEnds[k] = running;
    }
    maxEndMap.set(pitch, maxEnds);
  }
  idx.pitchIndex = map;
  idx.pitchMaxEnd = maxEndMap;
  idx.pitchIndexVersion = idx.version;
}

/**
 * Binary search for the largest index i such that notes[i].start <= t.
 * Returns -1 if no such note (all start later).
 * Requires notes sorted ascending by start.
 * @param {Array} notes
 * @param {number} t  beat time
 */
export function bisectLastStartLE(notes, t) {
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (notes[mid].start <= t + EPS) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Binary search for the first index i such that notes[i].start >= t.
 * Returns notes.length if none.
 */
export function bisectFirstStartGE(notes, t) {
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (notes[mid].start < t - EPS) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Find notes whose [start, start+duration) overlaps a given beat window
 * [tStart, tEnd). Uses binary search on sorted notes.
 * @returns {Array} array of note objects (references, not copies)
 */
export function notesInRange(idx, tStart, tEnd) {
  ensureSorted(idx);
  _ensureMaxDuration(idx);
  const notes = idx.notes;
  // Lower-bound the scan start to tStart - maxDuration: a note whose start is
  // earlier than that cannot extend into [tStart, tEnd) because its duration
  // is <= maxDuration. Previously this used a hardcoded "1000 beats" safety
  // which would prematurely break the backwards walk for very long notes
  // (>1000 beats ≈ hundreds of bars), causing them to be dropped from the
  // viewport. Using the actual maxDuration keeps the lower bound both tight
  // and correct for any note length.
  const lowerBound = tStart - idx.maxDuration - EPS;
  const firstGE = Math.max(0, bisectFirstStartGE(notes, lowerBound));
  // Walk forward from firstGE; notes are sorted by start so we can break
  // once start > tEnd.
  const result = [];
  for (let i = firstGE; i < notes.length; i++) {
    const n = notes[i];
    if (n.start > tEnd + EPS) break;
    const nEnd = n.start + n.duration;
    if (nEnd > tStart + EPS && n.start < tEnd - EPS) {
      result.push(n);
    }
  }
  return result;
}

/**
 * Detect whether any note at the given pitch overlaps [tStart, tEnd).
 * O(log n) via pitch index + binary search on the per-pitch sub-array.
 * @param {object} idx
 * @param {Set<number>|null} excludeIds  ids to skip
 * @param {number} pitch
 * @param {number} tStart
 * @param {number} tEnd
 * @returns {boolean}
 */
export function hasOverlapAtPitch(idx, excludeIds, pitch, tStart, tEnd) {
  _ensurePitchIndex(idx);
  const arr = idx.pitchIndex.get(pitch);
  if (!arr || arr.length === 0) return false;
  const maxEnds = idx.pitchMaxEnd ? idx.pitchMaxEnd.get(pitch) : null;
  const notes = idx.notes;
  // 上界用精确 EPS（不是容差）：候选集必须完整覆盖 [.., tEnd) 的所有音符，
  // 否则起始位置落在窗口最后 1e-3 拍内的音符会整个漏检，让"新音符塞进已有
  // 音符"成为可能。容差只在**判定**处生效。
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const n = notes[arr[mid]];
    if (!n) { lo = mid + 1; continue; } // defensive: stale index
    if (n.start < tEnd - EPS) lo = mid + 1;
    else hi = mid;
  }
  // 反向扫描候选。ends 不随 start 单调（长音在前、短音在后），所以用前缀
  // 最大 end 判断能否停止：maxEnds[i] 是 0..i 内最晚的结束时间，它都到不了
  // tStart，更早的候选自然也不行。
  for (let i = lo - 1; i >= 0; i--) {
    if (maxEnds && maxEnds[i] <= tStart + EPS) break;
    const n = notes[arr[i]];
    if (!n) continue; // defensive: stale index
    if (excludeIds && excludeIds.has(n.id)) continue;
    const nEnd = n.start + n.duration;
    // 容差按"较窄的一侧"收缩：固定 1e-3 会把宽度小于它的查询窗口整体吞掉
    // （亚毫秒音符 / MIDI 高 ppq 导入），导致"新音符能整颗塞进已有音符"。
    const eps = overlapEpsFor(tEnd - tStart, n.duration);
    if (nEnd > tStart + eps && n.start < tEnd - eps) return true;
  }
  return false;
}

/**
 * Clamp `start` so that [start, start+duration) at `pitch` does not overlap
 * any other note. Mirrors the original canvasRenderer.clampNotePosition
 * semantics: for each conflicting neighbor (in start order), if the current
 * cursor sits inside the neighbor, push right (cur = neighbor.end); else push
 * left (cur = neighbor.start - duration). Multi-pass until stable, capped at
 * a small iteration count to avoid pathological oscillation.
 *
 * @param {object} idx
 * @param {number} excludeId  note id to ignore
 * @param {number} pitch
 * @param {number} start  proposed start
 * @param {number} duration
 * @returns {number} clamped start (>= 0)
 */
export function clampPosition(idx, excludeId, pitch, start, duration) {
  _ensurePitchIndex(idx);
  const arr = idx.pitchIndex.get(pitch);
  if (!arr || arr.length === 0) return Math.max(0, start);

  let cur = start;
  const notes = idx.notes;
  const maxEnds = idx.pitchMaxEnd ? idx.pitchMaxEnd.get(pitch) : null;
  // Multi-pass: each pass scans all candidates once and resolves the first
  // conflict by adjusting cur. Continue until a pass produces no change.
  for (let iter = 0; iter < 16; iter++) {
    const tEnd = cur + duration;
    // Find candidates: notes at this pitch whose start < tEnd (so could
    // overlap). Binary search for last such index in arr. 上界保持精确 EPS，
    // 容差只在判定处生效（否则窄窗口的候选会被整段排除）。
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const n = notes[arr[mid]];
      if (!n) { lo = mid + 1; continue; } // defensive: stale index
      if (n.start < tEnd - EPS) lo = mid + 1;
      else hi = mid;
    }
    let changed = false;
    // Walk backwards from lo-1 while notes still potentially overlap cur.
    // 用前缀最大 end 判断能否停止：ends 不随 start 单调，只看当前音符会在
    // 遇到"长音在前、短音在后"时提前 break，漏掉更早的长音。
    for (let i = lo - 1; i >= 0; i--) {
      if (maxEnds && maxEnds[i] <= cur + EPS) break; // safely before cur
      const n = notes[arr[i]];
      if (!n) continue; // defensive: stale index
      if (n.id === excludeId) continue;
      const nEnd = n.start + n.duration;
      const eps = overlapEpsFor(duration, n.duration);
      if (nEnd > cur + eps && n.start < tEnd - eps) {
        // Overlap. Decide direction based on cur (not original start) so
        // multi-pass iterations stay consistent and converge.
        if (cur >= n.start - eps) {
          // cur is inside [n.start, nEnd) → push right.
          const newCur = nEnd;
          // 收敛判定用精确 EPS：容差内的一小步也是真实位移，若按 1e-3 判成
          // "没变化"，会直接跳出多轮循环并留下与更早长音符的真实重叠。
          if (Math.abs(newCur - cur) < EPS) { changed = false; break; }
          cur = newCur;
        } else {
          // cur is before n.start but [cur, tEnd) still reaches into n
          // (because tEnd > n.start). Push left.
          const newCur = n.start - duration;
          if (Math.abs(newCur - cur) < EPS) { changed = false; break; }
          cur = newCur;
        }
        changed = true;
        break; // re-scan with the new cur from the start of arr
      }
    }
    if (!changed) break;
  }
  return Math.max(0, cur);
}

/**
 * Compute inactive note ids: notes whose time range overlaps an earlier note
 * in array order. With sorted array, "earlier in array" = "earlier or equal
 * start". If two notes share start, the longer one (which sorts first) is
 * active; the shorter is inactive.
 *
 * O(n) after sort.
 *
 * 容差说明：本实现只看 start（`n.start < activeEnd - NOTE_TIME_EPS`），固定
 * 1e-3 且不随区间宽度收缩；shared/activeNotes.js 的原始顺序版用
 * overlapEpsFor()，两侧都超容差才算重叠。因此两者的分歧条件是
 * `min(duration, 前区间宽度) < 2 × NOTE_TIME_EPS`，而不只是 duration ≤ 容差。
 * 生产代码里只有 shared 版被用到（canvasRenderer / audioPlayback / MCP），
 * 本函数仅供索引自测与排序序语义对照。
 *
 * @param {object} idx
 * @returns {Set<number>} inactive note ids
 */
export function computeInactiveNoteIds(idx) {
  ensureSorted(idx);
  const notes = idx.notes;
  const inactive = new Set();
  if (notes.length === 0) return inactive;
  let activeEnd = -Infinity;
  // First pass: mark notes that overlap any previously-active note.
  // Because notes are sorted by start, we can keep a single running
  // activeEnd that tracks the latest end among notes that have been
  // activated so far AND extend past the current note's start.
  //
  // However, the original semantics are slightly different: it considers
  // a note inactive if it overlaps ANY previously-activated note, where
  // activation order is array order. With sorted array, array order = start
  // order (with tie-break by duration desc). The original code processed
  // notes in raw insertion order; to preserve observable behavior we keep
  // "previous active set" semantics: a note is inactive if it overlaps any
  // note that appeared before it in the (now sorted) array AND that earlier
  // note was itself active.
  //
  // We use a sweep with active intervals. Simpler: maintain the maximum end
  // among activated notes; if the current note's start < that max end, it
  // overlaps some earlier active note → inactive. Else active, and we
  // extend max end.
  //
  // But ties (same start): the first (longer) note activates and sets
  // max end; the second (shorter, or equal) note's start == max start, but
  // its start < max end (if max end > start), so it's inactive. If first
  // note's duration is 0 (degenerate), max end == start, second note's
  // start == max end → not strictly less → active. Matches original.
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n.start < activeEnd - OVERLAP_EPS) {
      inactive.add(n.id);
    } else {
      activeEnd = Math.max(activeEnd, n.start + n.duration);
    }
  }
  return inactive;
}

/**
 * Find a note at canvas coordinates (xTime, pitch).
 *
 * Returns { note, onResizeEdge } or null.
 *
 * - onResizeEdge: true if xTime is within the trailing resize zone of the
 *   note. The resize zone is computed in beats from a pixel width so it
 *   scales sensibly with zoom.
 * - Half-open interval [start, start+duration): eliminates boundary
 *   ambiguity. If two notes share an end/start boundary, the click at the
 *   boundary belongs to the SECOND note's start — but we still prefer the
 *   FIRST note's resize edge when the click is within its trailing resize
 *   zone, so the user can grab the end of either note.
 *
 * @param {object} idx
 * @param {number} xTime  beat time at click x
 * @param {number} pitch  snapped pitch at click y
 * @param {number} resizeBeats  half-width of the resize hot zone in beats
 * @returns {{note:object, onResizeEdge:boolean}|null}
 */
export function findNoteAtBeat(idx, xTime, pitch, resizeBeats) {
  ensureSorted(idx);
  const notes = idx.notes;
  _ensurePitchIndex(idx);
  const arr = idx.pitchIndex.get(pitch);
  if (!arr || arr.length === 0) return null;

  // Binary search for last index in arr whose note.start <= xTime.
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const n = notes[arr[mid]];
    if (!n) { lo = mid + 1; continue; } // defensive: stale index
    if (n.start <= xTime + EPS) lo = mid + 1;
    else hi = mid;
  }
  // Candidate 1: note at arr[lo-1] whose [start, end) contains xTime.
  if (lo > 0) {
    const n = notes[arr[lo - 1]];
    if (n) {
      const nEnd = n.start + n.duration;
      if (xTime >= n.start - EPS && xTime < nEnd - EPS) {
        const onResize = (nEnd - xTime) <= resizeBeats + EPS;
        return { note: n, onResizeEdge: onResize };
      }
    }
  }
  // Candidate 2: note at arr[lo] whose start == xTime (boundary click on
  // the start of the next note). This case fires when xTime falls in the
  // gap before this note OR exactly at the previous note's end.
  if (lo < arr.length) {
    const n = notes[arr[lo]];
    if (n && Math.abs(n.start - xTime) <= EPS && xTime < n.start + n.duration - EPS) {
      const onResize = (n.start + n.duration - xTime) <= resizeBeats + EPS;
      return { note: n, onResizeEdge: onResize };
    }
  }
  return null;
}

/**
 * Find the closest adjacent boundary (start or end) of any non-excluded note
 * at the given pitch within `maxBeats` of `t`. Used for magnetic snap during
 * drag/resize: when the proposed edge is within a few pixels of a neighbor's
 * edge, snap to it.
 *
 * Returns the snapped beat, or `t` (unchanged) if no boundary is close.
 *
 * @param {object} idx
 * @param {Set<number>|null} excludeIds  notes to ignore (e.g. the dragged note)
 * @param {number} pitch
 * @param {number} t  proposed beat (edge of the dragged note)
 * @param {number} maxBeats  max distance to consider for snapping
 * @returns {number} snapped beat (or `t` if no snap)
 */
export function findAdjacentBoundary(idx, excludeIds, pitch, t, maxBeats) {
  _ensurePitchIndex(idx);
  _ensureMaxDuration(idx);
  const arr = idx.pitchIndex.get(pitch);
  if (!arr || arr.length === 0) return t;
  const notes = idx.notes;
  let bestT = t;
  let bestDist = maxBeats;
  // A note's END can reach into the snap window only if its start is within
  // (t - maxBeats - maxDuration). Use that as a binary-searchable lower
  // bound: find the first arr index whose note.start >= lowerBound, then
  // scan forward. Upper bound is tight (start > t + maxBeats).
  //
  // Complexity: O(log n + k) where k = notes whose [start, start+duration]
  // intersects [t - maxBeats, t + maxBeats]. Previously this scanned from
  // index 0, which degenerated to O(n) when t was near the array end.
  const safety = Math.max(idx.maxDuration, maxBeats);
  const lowerBound = t - safety - EPS;
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const n = notes[arr[mid]];
    if (!n) { lo = mid + 1; continue; } // defensive: stale index
    if (n.start < lowerBound) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < arr.length; i++) {
    const n = notes[arr[i]];
    if (!n) continue; // defensive: stale index
    if (n.start > t + maxBeats + EPS) break;
    if (excludeIds && excludeIds.has(n.id)) continue;
    const nEnd = n.start + n.duration;
    // Skip notes whose end is also far before t (no boundary near t).
    if (nEnd < t - maxBeats - EPS) continue;
    // Check start boundary.
    const dStart = Math.abs(n.start - t);
    if (dStart < bestDist) {
      bestDist = dStart;
      bestT = n.start;
    }
    // Check end boundary.
    const dEnd = Math.abs(nEnd - t);
    if (dEnd < bestDist) {
      bestDist = dEnd;
      bestT = nEnd;
    }
  }
  return bestT;
}

/**
 * Compute the multi-drag result: given a set of selected notes and their
 * proposed new (start, pitch), determine which ones can move without
 * overlapping any non-selected note. Returns:
 *   { blocked: boolean, planned: Array<{note, newStart, newPitch}> }
 *
 * O((k + n) log k) instead of O(k * n).
 *
 * @param {object} idx  notes index (non-selected notes are the obstacles)
 * @param {Set<number>} selectedIds
 * @param {Map<number,{start:number,pitch:number,duration:number}>} newPositions
 *   map from note id to proposed new start/pitch/duration
 * @returns {{blocked:boolean, planned:Array}}
 */
export function computeMultiDragResult(idx, selectedIds, newPositions) {
  ensureSorted(idx);
  // Collect proposed intervals for selected notes, grouped by pitch.
  const byPitch = new Map();
  for (const id of selectedIds) {
    const np = newPositions.get(id);
    if (!np) continue;
    let arr = byPitch.get(np.pitch);
    if (!arr) {
      arr = [];
      byPitch.set(np.pitch, arr);
    }
    arr.push({ id, start: np.start, end: np.start + np.duration });
  }
  // Sort each pitch group by start.
  for (const arr of byPitch.values()) {
    arr.sort((a, b) => a.start - b.start);
  }
  // For each pitch, merge the proposed intervals with the non-selected
  // notes' intervals at that pitch and check for overlap.
  let blocked = false;
  const planned = [];
  _ensurePitchIndex(idx);
  for (const [pitch, proposed] of byPitch) {
    const obstacleArr = idx.pitchIndex.get(pitch) || [];
    // Build obstacle interval list (skip selected ids).
    const obstacles = [];
    for (const oi of obstacleArr) {
      const n = idx.notes[oi];
      if (!n) continue; // defensive: stale index
      if (selectedIds.has(n.id)) continue;
      obstacles.push({ start: n.start, end: n.start + n.duration });
    }
    // Two-pointer merge: both arrays sorted by start.
    let i = 0;
    for (const p of proposed) {
      // Advance i past obstacles that end before p.start. 指针推进与候选集
      // 边界都用精确 EPS（容差会把亚毫秒障碍整段跳过），容差只在判定处生效。
      while (i < obstacles.length && obstacles[i].end <= p.start + EPS) i++;
      // Check obstacles[i] (and possibly subsequent) for overlap with p.
      let j = i;
      while (j < obstacles.length && obstacles[j].start < p.end - EPS) {
        const o = obstacles[j];
        const eps = overlapEpsFor(p.end - p.start, o.end - o.start);
        if (o.end > p.start + eps && o.start < p.end - eps) {
          blocked = true;
          break;
        }
        j++;
      }
      if (blocked) break;
    }
    if (blocked) break;
  }
  if (!blocked) {
    // Build id -> note map once (O(n)) so the per-id lookup below is O(1).
    // Previously this used idx.notes.find() inside the loop, making the
    // whole planned construction O(k * n) — which directly contradicts the
    // O((k+n) log k) goal for the large-scale multi-drag case.
    const idToNote = new Map();
    for (let i = 0; i < idx.notes.length; i++) {
      idToNote.set(idx.notes[i].id, idx.notes[i]);
    }
    for (const id of selectedIds) {
      const np = newPositions.get(id);
      if (!np) continue;
      planned.push({ note: idToNote.get(id), newStart: np.start, newPitch: np.pitch });
    }
  }
  return { blocked, planned };
}

/**
 * Insert a note into the sorted array in O(n) (shift). For batch inserts,
 * push all then call ensureSorted() once.
 * @param {object} idx
 * @param {object} note
 */
export function insertNote(idx, note) {
  idx.notes.push(note);
  markDirty(idx);
}

/**
 * Remove a note by id. O(n).
 * @param {object} idx
 * @param {number} id
 */
export function removeNoteById(idx, id) {
  const i = idx.notes.findIndex((n) => n.id === id);
  if (i !== -1) {
    idx.notes.splice(i, 1);
    markDirty(idx);
  }
}

/**
 * Rebuild the index after external mutations (e.g., undo/redo replaced the
 * notes array contents). Call this whenever you mutate note.start/duration
 * in place outside of insertNote/removeNoteById.
 */
export function rebuildIndex(idx) {
  markDirty(idx);
  ensureSorted(idx);
}
