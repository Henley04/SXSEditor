const { REGION_MAX_SEC } = require('./constants');
// 哈希算法与渲染层签名共用一份（src/shared/hashSignature.js）。
// 这里保留 hashArray 方法名：调用点遍布本文件与 index.js，改名没有收益。
const { hashNumberArray } = require('../../shared/hashSignature.js');
const { computePromptCondSignature } = require('../../shared/promptCondSignature.js');

// Only rests >= 1.5 seconds are excluded from inference; 150 ms of rest
// context is kept on both sides of the split so consonant releases and the
// following attack still see an <SP>-like boundary. Shared by
// buildVocalSegments() and splitLongRestRegions().
const LONG_REST_SEC = 1.5;
const REST_CONTEXT_SEC = 0.15;

// 最短显式休止时长：对齐官方 preprocess/tools/midi_parser.py 的
// SILENCE_THRESHOLD_SEC = 0.2 s。官方 midi2notes 只有间隙 > 0.2 s 才生成
// 显式 <SP> 休止音符；<= 0.2 s 的间隙（含 88 BPM 下 0.012 拍=8.2 ms 的微小
// 空隙）一律并入前一个音符的时值，不生成 <SP>。这样既对齐官方训练分布，
// 也避免累积取整把 sub-frame 休止随机占成 1 帧、挤占下一音符帧位。
const SILENCE_THRESHOLD_SEC = 0.2;
const MIN_GAP_BEATS = 0.01;

/**
 * 判定间隙是否生成显式 <SP> 休止的拍阈值（对齐官方 0.2 s）。
 * - 已知 bpm 时取 max(0.01 拍, 0.2 s 对应拍数)；
 * - 未提供 bpm 时退回旧下限 0.01 拍（兼容直接调用）。
 */
function minRestGapBeats(bpm) {
    if (!(Number.isFinite(bpm) && bpm > 0)) return MIN_GAP_BEATS;
    return Math.max(MIN_GAP_BEATS, (SILENCE_THRESHOLD_SEC * bpm) / 60);
}

/**
 * 唯一休止判据（rest = 不参与演唱内容的音符）。
 *
 * 供 AudioSegmentation、Preprocessing 与 index.js 的静音处理共用，避免三处
 * 判据分叉导致"切分排除了它、静音阶段又保留它"的不一致。
 *
 * - pitch <= 0 的音符（fillNoteGaps 合成、MIDI 导入的 0 号音）**始终**是休止，
 *   即使带有 slur/continuation 标记——旧 AudioSegmentation 的判据就是 pitch 优先，
 *   否则 MIDI 导入把 lyric '-' 记为 noteType=3 时会漏掉这类静音段；
 * - slur/continuation（noteType 3 / isSlur / isContinuation）在 pitch>0 时即使
 *   歌词为空也不是休止；
 * - <AP> 是可听见的吸气 token，不是休止；
 * - 显式空歌词（字段存在且为 ''）是休止；缺少 lyric 字段本身不构成休止。
 *
 * @param {Object} note
 * @returns {boolean}
 */
function isRestNote(note) {
    if (!note) return false;
    const lyric = String(note.lyric || '').trim();
    // <AP> 是可听见的吸气 token（phone_set.json），必须优先于 pitch 判定：
    // 它常与 pitch<=0 一起出现，但仍要作为演唱帧送进模型。
    if (lyric === '<AP>') return false;
    // 无音高优先判休止（保留旧 AudioSegmentation 的优先序，含延音音符）。
    const pitchNum = Number(note.pitch);
    if (Number.isFinite(pitchNum) && pitchNum <= 0) return true;
    const continuation = note.noteType === 3 || note.isSlur || note.isContinuation;
    if (continuation) return false;
    const explicitEmpty = note.lyric !== undefined
        && note.lyric !== null
        && lyric.length === 0;
    return note.noteType === 1
        || lyric === '<SP>'
        || explicitEmpty;
}

/**
 * Long audio segmentation and stitching logic
 */
class AudioSegmentation {
    /**
     * Fill gaps between notes with rest notes.
     *
     * 对齐官方 midi_parser.SILENCE_THRESHOLD_SEC = 0.2 s：
     * - 间隙 > 0.2 s：插入显式 `<SP>` 休止音符（pitch=0 / noteType=1）；
     * - 间隙 <= 0.2 s：并入前一个音符的时值，不生成 `<SP>`（包括 88 BPM 下
     *   0.012 拍=8.2 ms 的微小空隙）。
     * 连续休止音符按官方 DataProcessor.merge_phoneme() 的规则合并为一个。
     *
     * @param {Array} notes
     * @param {number} [bpm] - 提供时按官方 0.2 s 阈值判定；缺省退回 0.01 拍下限。
     */
    fillNoteGaps(notes, bpm) {
        if (!notes || notes.length <= 1) return notes;

        const sorted = [...notes].sort((a, b) => a.start - b.start);
        const gapThreshold = minRestGapBeats(bpm);
        const result = [sorted[0]];
        let currentTime = sorted[0].start + sorted[0].duration;

        for (let i = 1; i < sorted.length; i++) {
            const note = sorted[i];
            const gap = note.start - currentTime;
            if (gap > 0) {
                if (gap > gapThreshold) {
                    // Preserve the complete score timeline. Long rests must remain
                    // represented here so sequence duration and following note
                    // positions are not compressed. buildVocalSegments() is the
                    // layer responsible for excluding long rests from inference.
                    result.push({
                        lyric: '<SP>',
                        pitch: 0,
                        noteType: 1,
                        isGeneratedRest: true,
                        start: currentTime,
                        duration: gap,
                    });
                } else {
                    // 微小间隙并入前音符，时间轴既不压缩也不产生 <SP> 帧。
                    const prev = result[result.length - 1];
                    if (prev && prev.start + prev.duration <= note.start + 1e-9) {
                        result[result.length - 1] = {
                            ...prev,
                            duration: note.start - prev.start,
                        };
                        currentTime = note.start;
                    }
                }
            }
            result.push(note);
            currentTime = Math.max(currentTime, note.start + note.duration);
        }

        // 对齐官方 DataProcessor.merge_phoneme()：连续休止合并为一个 <SP> 音符，
        // 避免连续 SP 音符各自产生 BOW/SP/EOW 序列。
        const merged = [];
        for (const note of result) {
            const prev = merged[merged.length - 1];
            if (prev && this._isRestNote(prev) && this._isRestNote(note)
                && note.start <= prev.start + prev.duration + 1e-9) {
                const prevEnd = prev.start + prev.duration;
                const noteEnd = note.start + note.duration;
                merged[merged.length - 1] = {
                    ...prev,
                    duration: Math.max(prevEnd, noteEnd) - prev.start,
                };
            } else {
                merged.push(note);
            }
        }
        return merged;
    }

    /**
     * Shared rest-note predicate — delegates to the module-level isRestNote()
     * so every caller (segmentation / preprocessing / index.js) agrees.
     */
    _isRestNote(note) {
        return isRestNote(note);
    }

    /**
     * Split the gap-filled score timeline into inference regions at long
     * rests, keeping absolute note starts.
     *
     * Companion of buildVocalSegments() for the streaming multi-fragment
     * path (synthesizeMultiStreaming). Two deliberate differences:
     *
     * 1. NO re-basing: region notes keep their absolute starts within the
     *    source fragment. The streaming mixer places chunk audio at
     *    (fragment.startTimeBeat + firstNoteStartBeat) and indexes the
     *    absolute-time pitchCurveF0 with offset 0 — both assume absolute
     *    starts. Rebased regions made every region mix at the fragment
     *    start, piling all voices onto each other (severe misalignment).
     *
     * 2. NO >SEGMENT_MAX_SEC overlap split: the streaming path chunks long
     *    sequences itself via its diffusion chunkPlan and mixes with plain
     *    addition (no crossfade), so overlapping segments would be
     *    double-mixed. Only the central part of a >= LONG_REST_SEC rest is
     *    removed from inference; up to REST_CONTEXT_SEC of rest context is
     *    kept on both region edges, and regions never overlap in time.
     *
     * @param {Array} notes - gap-filled notes (fillNoteGaps output)
     * @param {number} bpm
     * @returns {Array<{notes, startBeat, endBeat}>} regions; startBeat/endBeat
     *   are the absolute (fragment-relative) bounds, used for cache identity.
     */
    splitLongRestRegions(notes, bpm) {
        if (!notes || notes.length === 0) return [];
        if (!Number.isFinite(bpm) || bpm <= 0) {
            throw new RangeError('bpm must be a positive finite number');
        }
        const secondsPerBeat = 60 / bpm;
        const longRestBeats = LONG_REST_SEC / secondsPerBeat;
        const restContextBeats = REST_CONTEXT_SEC / secondsPerBeat;
        const isRest = (note) => this._isRestNote(note);

        const sorted = [...notes].sort((a, b) => a.start - b.start);
        for (const note of sorted) {
            if (!Number.isFinite(note.start) || !Number.isFinite(note.duration) || note.duration <= 0) {
                throw new RangeError('notes must have finite start and positive duration');
            }
        }

        const hasLongRest = sorted.some(note => isRest(note) && note.duration >= longRestBeats);
        if (!hasLongRest) {
            const end = sorted[sorted.length - 1].start + sorted[sorted.length - 1].duration;
            // 单个长 region 也必须走预算切分（下面是同一个循环），否则 5 分钟无休止
            // 的曲子会一次性编码全部帧。
            return this._applyRegionBudget([{ notes: sorted, startBeat: 0, endBeat: end }], bpm);
        }

        const regions = [];
        let current = [];
        let pendingHeadRest = null;
        const flush = () => {
            if (current.some(n => !isRest(n))) {
                regions.push({
                    notes: current,
                    startBeat: current[0].start,
                    endBeat: current[current.length - 1].start + current[current.length - 1].duration,
                });
            }
            current = [];
        };
        for (const note of sorted) {
            if (isRest(note) && note.duration >= longRestBeats) {
                const pad = Math.min(restContextBeats, note.duration / 3);
                if (pad > 0) current.push({ ...note, duration: pad });
                flush();
                pendingHeadRest = pad > 0
                    ? { ...note, start: note.start + note.duration - pad, duration: pad }
                    : null;
                continue;
            }
            if (pendingHeadRest) {
                current.push(pendingHeadRest);
                pendingHeadRest = null;
            }
            current.push(note);
        }
        flush();

        // 预算切分见 _applyRegionBudget（与单 region 分支共用同一实现）。
        return this._applyRegionBudget(regions, bpm);
    }

    /**
     * 把超过 REGION_MAX_SEC 的 region 按静音切开（绝对 nota 起点、不重叠）。
     *
     * 流式路径要求绝对起点（见 splitLongRestRegions 注释），这里只裁区间、
     * 不 re-base。目的：让 encoder 的输入长度有上界（cond 数组 = frames×1024×4B），
     * 否则一首 5 分钟、没有长休止的曲子会一次性编码 15000 帧。
     *
     * @param {Array<{notes:Array, startBeat:number, endBeat:number}>} regions
     * @param {number} bpm
     * @returns {Array<{notes:Array, startBeat:number, endBeat:number}>}
     */
    _applyRegionBudget(regions, bpm) {
        const secondsPerBeat = 60 / bpm;
        const isRest = (note) => this._isRestNote(note);
        const out = [];
        for (const region of regions) {
            const regionSec = (region.endBeat - region.startBeat) * secondsPerBeat;
            if (regionSec <= REGION_MAX_SEC) {
                out.push(region);
                continue;
            }
            const pieces = this._splitRegionByBudget(region.notes, region.startBeat, region.endBeat, bpm);
            for (const piece of pieces) {
                const pieceNotes = [];
                for (const n of region.notes) {
                    const noteEnd = n.start + n.duration;
                    if (!(n.start < piece.end && noteEnd > piece.start)) continue;
                    const clippedStart = Math.max(n.start, piece.start);
                    const clippedEnd = Math.min(noteEnd, piece.end);
                    pieceNotes.push({
                        ...n,
                        // 绝对起点（不减去 piece.start）：流式混音按 firstNoteStartBeat 定位
                        start: clippedStart,
                        duration: Math.max(0.01, clippedEnd - clippedStart),
                    });
                }
                if (!pieceNotes.some(n => !isRest(n))) continue;
                out.push({ notes: pieceNotes, startBeat: piece.start, endBeat: piece.end });
            }
        }
        return out;
    }

    /**
     * 分数级分段：只做两件事
     *   1) 把长休止（≥1.5 s）的中心从推理里去掉（保留两侧 150 ms 上下文）；
     *   2) 把单个 region 按 REGION_MAX_SEC 预算切开，**切点必须落在静音里**。
     *
     * 不再做 20 s/2 s 重叠细分 —— 那会让相邻段各自独立演唱同一批音符，叠加区
     * 50/50 混合后是"双重咬字"（WER 飙升的直接来源）。长序列的切分统一交给
     * 帧级分块引擎（chunkPlan + 上文条件续接），分数级分段只在"确实需要换一次
     * encoder 输入"时发生，且切在休止/音符边界上。
     *
     * 返回的 segments 之间**不重叠**（startBeat 严格递增、首位相接），因此下游
     * 混音不需要交叉淡入淡出，也不需要 weightSum 归一。
     *
     * @param {Array} notes
     * @param {number} bpm
     * @returns {Array<{notes, startBeat, endBeat}>}
     */
    buildVocalSegments(notes, bpm) {
        if (!notes || notes.length === 0) return [{ notes, startBeat: 0, endBeat: 0 }];
        if (!Number.isFinite(bpm) || bpm <= 0) {
            throw new RangeError('bpm must be a positive finite number');
        }

        const sorted = [...notes].sort((a, b) => a.start - b.start);
        for (const note of sorted) {
            if (!Number.isFinite(note.start) || !Number.isFinite(note.duration) || note.duration <= 0) {
                throw new RangeError('notes must have finite start and positive duration');
            }
        }

        const secondsPerBeat = 60 / bpm;
        const timelineEnd = sorted[sorted.length - 1].start + sorted[sorted.length - 1].duration;
        const timelineSec = timelineEnd * secondsPerBeat;
        const longRestBeats = LONG_REST_SEC / secondsPerBeat;
        const hasLongRest = sorted.some(note => this._isRestNote(note) && note.duration >= longRestBeats);

        // 短片段保持既有单段路径（notes 原引用，避免无谓拷贝，也保持旧行为）。
        if (!hasLongRest && timelineSec <= REGION_MAX_SEC) {
            return [{ notes, startBeat: 0, endBeat: timelineEnd }];
        }

        // 1) 长休止切 region（与流式路径同一实现，绝对 nota 起点）
        const regions = this.splitLongRestRegions(sorted, bpm);

        // 2) 每个 region 按预算切（无重叠），再 re-base + clip
        const segments = [];
        for (const region of regions) {
            const regionNotes = region.notes;
            if (!regionNotes || regionNotes.length === 0) continue;
            const regionStart = region.startBeat;
            const regionEnd = region.endBeat;
            const regionSec = (regionEnd - regionStart) * secondsPerBeat;
            const pieces = regionSec <= REGION_MAX_SEC
                ? [{ start: regionStart, end: regionEnd }]
                : this._splitRegionByBudget(regionNotes, regionStart, regionEnd, bpm);

            for (const piece of pieces) {
                const segNotes = [];
                for (const n of regionNotes) {
                    const noteEnd = n.start + n.duration;
                    if (!(n.start < piece.end && noteEnd > piece.start)) continue;
                    const clippedStart = Math.max(n.start, piece.start);
                    const clippedEnd = Math.min(noteEnd, piece.end);
                    segNotes.push({
                        ...n,
                        start: clippedStart - piece.start,
                        duration: Math.max(0.01, clippedEnd - clippedStart),
                    });
                }
                if (!segNotes.some(n => !this._isRestNote(n))) continue;
                segments.push({ notes: segNotes, startBeat: piece.start, endBeat: piece.end });
            }
        }

        if (segments.length > 1) {
            console.log(
                `[OnnxSVSPipeline] Scheduled ${segments.length} score segments across ${regions.length} active regions ` +
                `(${timelineSec.toFixed(1)}s timeline); long rests skipped, budget=${REGION_MAX_SEC}s, no overlap`
            );
        }
        return segments;
    }

    /**
     * 把一个超预算 region 切成若干**首尾相接**的片段，切点优先落在静音里。
     *
     * 之所以只切静音：片段之间没有重叠、也没有声学上下文可以传下去，切在演唱
     * 中间就是一个硬接缝（元音被截断 + 下一段重新起音）。静音处的硬切听不出来。
     * 找不到静音时退到音符边界；再退到预算点（并把该情况记进日志，便于定位）。
     *
     * @param {Array} regionNotes - 绝对起点音符
     * @param {number} regionStart - 绝对拍
     * @param {number} regionEnd - 绝对拍
     * @param {number} bpm
     * @returns {Array<{start:number,end:number}>}
     */
    _splitRegionByBudget(regionNotes, regionStart, regionEnd, bpm, maxSec = REGION_MAX_SEC) {
        const secondsPerBeat = 60 / bpm;
        const maxBeats = maxSec / secondsPerBeat;
        // 允许切点前后浮动 ±15%，避免为了凑静音把片段拉得过长。
        const minBeats = maxBeats * 0.85;

        // 候选静音中点：只收 duration ≥ 0.2 s 的休止（太短的休止切进去仍会截到拖音）
        const silenceMids = [];
        const noteEnds = [];
        for (const n of regionNotes) {
            const isRest = this._isRestNote(n);
            if (isRest) {
                if (n.duration * secondsPerBeat >= 0.2) silenceMids.push(n.start + n.duration / 2);
            } else {
                noteEnds.push(n.start + n.duration);
            }
        }
        silenceMids.sort((a, b) => a - b);
        noteEnds.sort((a, b) => a - b);

        const pickNearest = (candidates, lo, hi) => {
            let best = null;
            let bestDist = Infinity;
            for (const c of candidates) {
                if (c < lo) continue;
                if (c > hi) break;
                const d = Math.abs(c - hi);
                if (d < bestDist) {
                    bestDist = d;
                    best = c;
                }
            }
            return best;
        };

        const pieces = [];
        let cur = regionStart;
        let guard = 0;
        while (cur < regionEnd - 1e-6) {
            if (++guard > 512) {
                console.error(`[OnnxSVSPipeline] _splitRegionByBudget guard tripped at ${cur} (region [${regionStart},${regionEnd}])`);
                pieces.push({ start: cur, end: regionEnd });
                break;
            }
            const target = cur + maxBeats;
            if (target >= regionEnd - 1e-6) {
                pieces.push({ start: cur, end: regionEnd });
                break;
            }
            const lo = cur + minBeats;
            const hi = target;
            // 优先静音中点，其次音符尾（不会截断音符内部），最后硬切预算点。
            let cut = pickNearest(silenceMids, lo, hi);
            let boundaryType = 'silence';
            if (cut === null) {
                cut = pickNearest(noteEnds, lo, hi);
                boundaryType = 'noteEnd';
            }
            if (cut === null) {
                cut = target;
                boundaryType = 'hardBudget';
                console.warn(
                    `[OnnxSVSPipeline] SAFETY_FALLBACK_HARD_CUT: no silence in ` +
                    `[${lo.toFixed(2)},${hi.toFixed(2)}] beats; hard cut at ${cut.toFixed(2)} ` +
                    `(may clip a note; 仅在超过 REGION_MAX_SEC 安全阀时发生)`
                );
            }
            pieces.push({ start: cur, end: cut, boundaryType });
            cur = cut;
        }
        return pieces;
    }

    /**
     * Compute hash for caching.
     * 采用 FNV-1a 32-bit 变种，对短数组（≤2000 元素）全量哈希避免下采样盲区；
     * 长数组仍按 2000 个采样点哈希以控制开销，但 FNV-1a 的雪崩效应优于原多项式哈希，
     * 显著降低微调单点改动落在步长盲区内导致缓存误命中的概率。
     *
     * 实现已收敛到 src/shared/hashSignature.js —— 渲染层播放签名与分片编辑器
     * 预览签名调的是同一个函数，不再是"两份靠注释维系的副本"。
     */
    hashArray(arr) {
        return hashNumberArray(arr);
    }

    /**
     * melPostprocess 载荷哈希（`mp{...}` 缓存键段）。
     * 独立导出：流式分块缓存的条目需要记录"由哪一版音色曲线产出"，
     * 曲线变化时只重跑 vocoder（mel 复用），哈希算法必须与缓存键完全一致。
     */
    computeMelPostprocessHash(options) {
        const mp = options.melPostprocess || null;
        if (!mp || typeof mp !== 'object') return 'off';
        return [
            mp.frames || 0,
            Number.isFinite(Number(mp.startBeat)) ? Number(mp.startBeat).toFixed(4) : 'x',
            Number(mp.bpm) || 'x',
            this.hashArray(mp.sigmaT || []),
            this.hashArray(mp.sigmaF || []),
            this.hashArray(mp.blend || []),
            this.hashArray(mp.boundaries || []),
        ].join(':');
    }

    /**
     * diffstep 输入缓存键（不含 melPostprocess 段）。
     *
     * mel 后处理（音色 → 频谱曲线）只改写 vocoder 的输入 mel，diffstep 的产物
     * 与它无关。因此"原始 mel"的缓存身份用本键：
     *   - 音高曲线（pitchCurveF0）作用于 diffstep → 在键内，改动必然重新推理；
     *   - 音色曲线（specBlend/specSmoothT/specSmoothF）不在此键 → 改动后 mel
     *     直接复用上一次的原始结果，仅需重新后处理 + vocoder。
     *
     * computeSynthCacheKey = 本键 + `_mp${melPostprocessHash}`，两者字段构成
     * 必须保持一致（新增影响 mel 的选项时两处同步）。
     */
    /**
     * 只算缓存键里「随音符变化」的那一段（前导整数）。
     *
     * 拆分的动机（性能）：参考音频 / F0 曲线 / prompt cond 的哈希很贵，
     * 但它们只取决于 bpm + options，与具体音符无关。长音频分成 N 个 segment
     * 时，旧实现为每个 segment 各算两遍这段昂贵哈希（synth 键一遍 + mel 键一遍），
     * 共 2N 次，全部发生在首个 chunk 发射之前 —— 这正是「分片启动延迟」的来源。
     * 拆出本方法后，调用方每段只算一次 notesHash，选项段复用一份。
     */
    computeNotesHash(notes) {
        let notesHash = 0;
        if (!notes) return 0;
        for (let i = 0; i < notes.length; i++) {
            const n = notes[i];
            // phonemeAdjustments 影响合成结果（durationRatios 决定 mel2token 帧分配，
            // volumePoints 决定音量包络），必须纳入缓存键，否则编辑音素边界/音量后
            // 会命中旧缓存返回过期音频。
            // noteType 同样影响合成结果：3=连音（不重新起音）。MIDI 导入的连音音符
            // 只有 noteType、没有 isSlur 标志，漏掉它会命中"重新起音"的旧缓存。
            let s = `${n.lyric || ''}|${n.pitch}|${n.start}|${n.duration}|${n.isSlur ? 1 : 0}|${n.isContinuation ? 1 : 0}|t${n.noteType || 0}`;
            if (n.phonemeAdjustments) {
                for (const adj of n.phonemeAdjustments) {
                    s += `|dr:${adj.durationRatio}|or:${adj.offsetRatio || 0}`;
                    if (adj.volumePoints) {
                        for (const vp of adj.volumePoints) {
                            s += `:${vp.t}:${vp.v}`;
                        }
                    }
                }
            }
            for (let j = 0; j < s.length; j++) {
                notesHash = ((notesHash << 5) - notesHash + s.charCodeAt(j)) | 0;
            }
        }
        return notesHash;
    }

    /**
     * 只算缓存键里「随 bpm + options 变化」的那一段（含前导下划线）。
     *
     * 与 computeNotesHash() 拼接即得完整 mel 键：
     *   computeMelCacheKey(notes,bpm,options) === notesHash + computeOptionKeyPart(bpm,options)
     * 该恒等式由 test/cacheKeyFactorization.test.js 用黄金值守护，改动任一段都要同步。
     */
    computeOptionKeyPart(bpm, options) {
        const f0Envelope = options.f0Envelope || null;
        const pitchCurveF0 = options.pitchCurveF0 || null;
        const refAudioWavBuffer = options.refAudioWavBuffer || null;
        const refSingerData = options.refSingerData || null;
        const totalSteps = options.nSteps || 32;
        const cfgStrength = options.cfg !== undefined ? options.cfg : 3.0;
        const cfgRescale = options.cfgRescale !== undefined ? options.cfgRescale : 0.75;
        const autoShift = options.autoShift || false;
        const pitchShift = options.pitchShift || 0;
        const language = options.language || null;
        // diffStep 分块推理参数影响合成结果，必须纳入缓存键
        const diffStepChunk = options.diffStepChunk === true ? 1 : 0;
        const diffStepChunkFrames = options.diffStepChunkFrames || 0;
        const diffStepOverlapFrames = options.diffStepOverlapFrames !== undefined ? options.diffStepOverlapFrames : 0;
        // singerId 必须纳入缓存键：分片移动到不同歌手时，即使参考音频内容相同（或均为空），
        // 也必须触发重新合成，否则会命中旧缓存返回上一个歌手的音频。
        const singerId = options.singerId || null;
        // 模型精度必须纳入缓存键：切换 fp32/fp16/int8 后推理用的是另一套权重，
        // 同一个分片的输入完全相同，但输出音频的量化误差不同。不纳入键的话，
        // 切精度后会直接命中上一精度的 mel，听感上"换了精度却没有任何变化"，
        // 而用户会误判成新精度的效果。后端（DML / WinML / 插件）同理。
        const modelPrecision = options.modelPrecision || 'base';
        const inferBackend = options.backend && options.backend.type
            ? `${options.backend.type}:${options.backend.pluginId || ''}:${options.backend.kindId || ''}`
            : 'builtin';
        // 用户主动「重新合成」时渲染层注入的一次性 nonce。只用来让缓存失配，
        // 不参与任何推理参数；缺省时不追加后缀，保持默认可命中。
        const retakeSuffix = options.retakeNonce ? `_rt${options.retakeNonce}` : '';

        const f0EnvHash = f0Envelope ? this.hashArray(
            f0Envelope.keyframes ? f0Envelope.keyframes.flatMap(kf => [kf.time, kf.value * 1000]) : []
        ) : 0;

        const f0Hash = this.hashArray(pitchCurveF0);

        // Task 14: refHash uses FNV-1a over the full buffer via the existing
        // `hashArray` helper, replacing the old "first 4000 bytes with stride"
        // polynomial scan. `hashArray` already strides long arrays for cost
        // control but covers the full length (so two buffers sharing only the
        // first 4000 bytes produce different hashes — eliminating false cache
        // hits on long reference audio). It also folds in `arr.length`, so
        // length-differing prefixes never collide.
        // `hashArray` accepts any array-like (ArrayBuffer, Uint8Array / TypedArray,
        // Buffer, plain array); normalize the input accordingly.
        let refHash = 0;
        if (refAudioWavBuffer) {
            let buf = null;
            if (refAudioWavBuffer instanceof ArrayBuffer) {
                buf = new Uint8Array(refAudioWavBuffer);
            } else if (ArrayBuffer.isView(refAudioWavBuffer)) {
                // Covers Uint8Array / Uint8ClampedArray / Buffer / Int16Array / etc.
                buf = refAudioWavBuffer;
            } else if (Array.isArray(refAudioWavBuffer)) {
                buf = refAudioWavBuffer;
            }
            if (buf) {
                refHash = this.hashArray(buf);
            }
        }

        // prompt cond 由 refSingerData + refMidiNotes + refF0Data 三者共同决定；
        // 三者任一变化都必须让缓存失效（统一口径见 shared/promptCondSignature.js）。
        const promptSignature = computePromptCondSignature(
            refSingerData,
            options.refMidiNotes || null,
            options.refF0Data || null,
            options.maxPromptFrames
        );

        // 音高来源：score 时 pitchCurveF0 为 null、f0Hash 也是 0，与"manual 空曲线"
        // 无法区分 —— 不纳入键的话切模式会直接命中上一模式的 mel。
        const pitchControl = options.pitchControl === 'score' ? 'score' : 'manual';

        // 输出链路开关（全局设置或导出对话框选项）：直接改写最终波形或声码器
        // 分块拼接，必须进缓存键，否则同输入切换这些设置会命中旧音频。
        // japaneseVocalization 可能由 pipeline 实例注入（默认 en-phonemes）。
        const japaneseVocalization = options.japaneseVocalization
            || this.japaneseVocalization || 'en-phonemes';
        const loudnormFlag = options.enableLoudnormFinal !== false ? 1 : 0;
        const antiAliasingFlag = options.enableAntiAliasing === true ? 1 : 0;
        const vocoderChunkFrames = Number.isFinite(options.vocoderChunkFrames)
            ? Math.floor(options.vocoderChunkFrames) : 0;
        const vocoderOverlapFrames = Number.isFinite(options.vocoderOverlapFrames)
            ? Math.floor(options.vocoderOverlapFrames) : 0;

        // 日语歌词走 en_ 音素合成，音素序列由「假名 → 英语 ARPAbet」映射表决定，
        // 而映射表不属于 notes/bpm 等任何已入键字段。改动映射（例如 い段去 Y、
        // ら行 R→L、お段 OW1→AO1、ん 部位同化）后歌词一个字符都没变，缓存键完全
        // 相同，会直接命中旧音频，听感上"改了代码却一点没变"。因此用一个手动版本
        // 号占位：**每次改动 JP→EN 映射、_applyMoraContext 判定规则，或音素帧
        // 分配规则（preprocessing._buildMel2token）都要递增**。
        // v5：JP 音符不再逐 mora 加 <SEP>、独立 ー 改按延音(noteType 3)、
        //     帧分配从「朗读统计表加权」改为「音符内每音素等分」。
        const jpMapVersion = 5;
        // fillNoteGaps 阈值版本：v3 起对齐官方 SILENCE_THRESHOLD_SEC=0.2 s
        // （<=0.2 s 间隙并入前音符、不生成 <SP>；连续休止合并）；旧缓存产出的
        // 音符序列/音频与新算法不同，必须让所有旧键失配（含分片与 chunk 缓存，
        // 它们都基于 optionPart）。
        const gapFillVersion = 3;

        // 两个来源必须同时进键：
        //   · p<promptSignature> —— prompt 条件（singerData / midiNotes / f0Data），
        //     见 shared/promptCondSignature.js；
        //   · _pm/_be —— 权重集合（fp32/fp16/int8）与推理后端，同一输入换权重
        //     输出音频不同；_rt<n> 是「重新合成」注入的一次性 nonce。
        return `_${bpm}_${f0EnvHash}_${f0Hash}_${refHash}_p${promptSignature}_${totalSteps}_${cfgStrength}_${cfgRescale}_${autoShift}_${pitchShift}_${language || 'base'}_${singerId || 'noid'}_dc${diffStepChunk}_${diffStepChunkFrames}_${diffStepOverlapFrames}_ss${options.smartSegmentation ? 1 : 0}_pc${pitchControl}_pm${modelPrecision}_be${inferBackend}_jpm${jpMapVersion}_jp${japaneseVocalization}_gf${gapFillVersion}_ln${loudnormFlag}_aa${antiAliasingFlag}_vcf${vocoderChunkFrames}_vof${vocoderOverlapFrames}${retakeSuffix}`;
    }

    /**
     * Compute mel cache key = notesHash + optionKeyPart.
     * 数值恒等式：与拆分前的逐字段拼接逐字节一致（黄金值见 cacheKeyFactorization 测试）。
     */
    computeMelCacheKey(notes, bpm, options, _interpolateEnvelope) {
        return `${this.computeNotesHash(notes)}${this.computeOptionKeyPart(bpm, options)}`;
    }

    /**
     * Compute synthesis cache key
     *
     * = computeMelCacheKey（diffstep 输入）+ `_mp${melPostprocessHash}`（音频级身份）。
     * 音频缓存（最终音频）必须感知 melPostprocess：音色曲线直接改写 vocoder 输入的
     * mel，不纳入键时"只改曲线"会命中旧缓存返回改前音频，且渲染层会把旧音频打上
     * 新签名。而 mel 级缓存（原始 diffstep 产物）用 computeMelCacheKey，与曲线无关。
     */
    computeSynthCacheKey(notes, bpm, options, _interpolateEnvelope) {
        const base = this.computeMelCacheKey(notes, bpm, options, _interpolateEnvelope);
        return `${base}_mp${this.computeMelPostprocessHash(options)}`;
    }

    /**
     * 一次算出 mel 键与音频键，共享同一份 optionKeyPart / mp 哈希。
     *
     * 缓存命中检查需要 synth 键（`_synthCacheGet`）与 mel 键（MISS 后的
     * `_melCacheGet`）两个键；旧实现调用 computeSynthCacheKey + computeMelCacheKey，
     * 把昂贵的 reference/F0/prompt 哈希重复算了两遍。本方法只算一遍 optionKeyPart，
     * 返回两条互不相同的键，供调用方直接使用。
     *
     * @returns {{ melKey: string, synthKey: string, optionPart: string, mpHash: string }}
     */
    computeCacheKeyParts(notes, bpm, options) {
        const notesHash = this.computeNotesHash(notes);
        const optionPart = this.computeOptionKeyPart(bpm, options);
        const mpHash = this.computeMelPostprocessHash(options);
        const melKey = `${notesHash}${optionPart}`;
        return { melKey, synthKey: `${melKey}_mp${mpHash}`, optionPart, mpHash };
    }

    /**
     * 计算单个 segment 的分片级缓存键。
     *
     * 长音频多 segment 合成时，编辑某个音符只会影响包含该音符的 segment，
     * 其余 segment 的输入完全相同 → 音频也相同，可直接复用缓存避免重算
     * diffusion+vocoder。
     *
     * 键的构成：
     *   - 复用 computeSynthCacheKey 作为基础（覆盖 segment 自身 notes/bpm/f0/ref/步数等）
     *   - segStartBeat：pitchCurveF0 是绝对时间序列，segment 通过 pitchCurveOffsetSec
     *     =(segStartBeat/bpm)*60 索引它；相对 notes 相同但 segStartBeat 不同的 segment
     *     会产生不同 f0，必须区分。
     *   - segF0Shift：多 segment 路径按 segment 中位数独立计算 f0Shift（B2），是实际
     *     用于该 segment 的偏移量，直接决定输出。
     *   - ptFrameCount：prompt mel 帧数（来自参考音频或零填充），影响 diffusion
     *     conditioning，必须纳入。
     *
     * 未纳入但由缓存清空覆盖的因素：模型版本（clearSynthCache 在切换语言/模型时调用）、
     * useStaticShapes（模型级配置，切换时清缓存）。
     */
    computeSegmentCacheKey(segNotes, bpm, options, segStartBeat, segF0Shift, ptFrameCount) {
        const base = this.computeSynthCacheKey(segNotes, bpm, options);
        return `${base}_sb${segStartBeat}_fs${segF0Shift}_pt${ptFrameCount || 0}`;
    }

    /**
     * 单个 segment 的 mel 级缓存键：computeSegmentCacheKey 去掉 melPostprocess 段。
     * 音色曲线只改 vocoder 输入，segment 的原始 mel（diffstep 产物）可跨曲线修改复用。
     */
    computeSegmentMelKey(segNotes, bpm, options, segStartBeat, segF0Shift, ptFrameCount) {
        const base = this.computeMelCacheKey(segNotes, bpm, options);
        return `${base}_sb${segStartBeat}_fs${segF0Shift}_pt${ptFrameCount || 0}`;
    }

    /**
     * Compute median of an array
     */
    median(arr) {
        if (!arr || arr.length === 0) return 0;
        const sorted = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }
}

module.exports = { AudioSegmentation, isRestNote, minRestGapBeats, SILENCE_THRESHOLD_SEC };
