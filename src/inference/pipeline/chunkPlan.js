/**
 * 统一分块规划器（唯一真源）。
 *
 * 三条合成路径（导出 / 分片编辑器预览 / 主界面流式 Play All）以及 NPU 静态
 * 形状分段共用同一套"边界该切在哪里"的判据，避免各写一份导致同一分片在不同
 * 路径上切出不同的接缝、进而产生无法复现的听感/WER 差异。
 *
 * 设计要点（每一条都对应一个已实测的缺陷）：
 *
 * 1. **边界吸附到音乐上有意义的帧**，优先级：
 *      乐句起点（前一个音符是休止）> 音符起点 > 音素起点 > 休止段中点
 *    旧实现挑 |f0Slope| 最小的帧，而带颤音的持续音斜率零点就是颤音极值 ——
 *    也就是**元音正中间**，切在那里等于把一个持续元音劈成两段各自重新起音。
 *
 * 2. **重叠区只作为"上文"（context）**，不再作为被二次生成的内容。
 *    调用方把 [chunkStart, commitStart) 的已提交 mel 作为 prompt 送进模型，
 *    本块只生成并提交 [commitStart, chunkEnd)。因此：
 *      - 不需要 overlap 重噪（旧实现把干净 mel 当 t=0 输入，OOD）；
 *      - 不需要 WSOLA 交叉淡入淡出（旧实现最多做 ±240ms 的时间伸缩）；
 *      - committed 区间严格连续、无重复、无空隙。
 *
 * 3. **几何语义（v2，与旧实现不同，勿按旧注释理解）**：
 *      chunkFrames     = 每块**提交**帧数（不含上文），搜索窗 ±15%
 *      commitStart(i)  = chunkEnd(i-1)，首块 = 0
 *      chunkStart(i)   = pickContextStart(commitStart(i))，即
 *                        [commitStart-ctxMax, commitStart-ctxMin] 内**最早的音符起点**，
 *                        无候选时退回 commitStart-ctxMin
 *      contextFrames   ∈ [ctxMin, ctxMax]，**不是**固定 overlap
 *    窗口长度 = contextFrames + commitFrames，因此注意力峰值 ≈ chunkFrames×1.15 + ctxMax。
 */

/** 默认上文长度：25 帧 = 0.5 s @50fps。 */
const DEFAULT_CONTEXT_FRAMES = 25;

/** 边界优先级（越小越优先）。 */
const BOUNDARY_TIERS = {
    phrase: 0,
    note: 1,
    token: 2,
    rest: 3,
    fallback: 4,
};

/**
 * 归一化候选帧号：去重、升序、裁到 (0, totalFrames) 开区间。
 * 排序是 pickBoundary 提前退出的前提，不能省。
 *
 * @param {ArrayLike<number>|null} frames
 * @param {number} totalFrames
 * @returns {Int32Array}
 */
function normalizeCandidates(frames, totalFrames) {
    if (!frames || frames.length === 0) return new Int32Array(0);
    const seen = new Set();
    for (let i = 0; i < frames.length; i++) {
        const f = Math.round(frames[i]);
        if (!Number.isFinite(f)) continue;
        if (f <= 0 || f >= totalFrames) continue;
        seen.add(f);
    }
    if (seen.size === 0) return new Int32Array(0);
    return Int32Array.from(seen).sort();
}

/**
 * 从 mel2token 提取音素起点帧。
 *
 * mel2token[f] 是本帧所属的 token 下标，token 变化处即音素边界。这些帧是
 * "可以安全切开"的最细粒度 —— 至少不会把单个音素劈成两半。
 *
 * @param {Int32Array|number[]|null} mel2token
 * @param {number} totalFrames
 * @returns {Int32Array}
 */
function extractTokenStarts(mel2token, totalFrames) {
    if (!mel2token || mel2token.length === 0) return new Int32Array(0);
    const limit = Math.min(totalFrames, mel2token.length);
    const out = [];
    let prev = mel2token[0] | 0;
    for (let f = 1; f < limit; f++) {
        const cur = mel2token[f] | 0;
        if (cur !== prev) out.push(f);
        prev = cur;
    }
    return Int32Array.from(out);
}

/**
 * 从休止段区间提取中点帧（次优边界：切在静音里最不容易被听出来）。
 *
 * @param {Array<{start:number,end:number}>|null} restRanges - 帧区间，[start,end)
 * @returns {Int32Array}
 */
function extractRestMids(restRanges) {
    if (!restRanges || restRanges.length === 0) return new Int32Array(0);
    const out = [];
    for (const r of restRanges) {
        if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end)) continue;
        if (r.end - r.start < 2) continue;
        out.push(Math.round((r.start + r.end) / 2));
    }
    return Int32Array.from(out.sort((a, b) => a - b));
}

/**
 * 在 [lo, hi] 内按优先级挑一个边界帧：先按 tier 顺序，再取该 tier 里离 target
 * 最近的候选。找不到任何候选返回 -1。
 *
 * tier 用**显式 id**而不是数组下标：候选是按需 push 的，缺某一级时下标会整体前移，
 * 把 note 错标成 phrase（日志与断言都会跟着错）。id 恒定，缺级不会串位。
 *
 * @param {number} lo - 下界（含）
 * @param {number} hi - 上界（含）
 * @param {number} target - 理想边界
 * @param {Array<{id:number, frames:Int32Array}>} tiers - 按优先级排列的候选组
 * @returns {{frame:number, tier:number}}
 */
function pickBoundary(lo, hi, target, tiers) {
    for (let t = 0; t < tiers.length; t++) {
        const group = tiers[t];
        if (!group || !group.frames || group.frames.length === 0) continue;
        const frames = group.frames;
        let best = -1;
        let bestDist = Infinity;
        for (let k = 0; k < frames.length; k++) {
            const b = frames[k];
            if (b < lo) continue;
            if (b > hi) break; // 升序：后面的只会更大
            const d = Math.abs(b - target);
            if (d < bestDist) {
                bestDist = d;
                best = b;
            }
        }
        if (best >= 0) return { frame: best, tier: group.id };
    }
    return { frame: -1, tier: BOUNDARY_TIERS.fallback };
}

/**
 * 规划带上文（context）的分块。
 *
 * 几何契约（与旧实现一致，便于缓存键与测试平滑迁移）：
 *   - chunkStart(0) = 0；chunkStart(i) = max(0, chunkEnd(i-1) - overlap)
 *   - commitStart(i) = i === 0 ? 0 : chunkStart(i) + overlap
 *   - [commitStart(i), chunkEnd(i)) 是本块**生成并提交**的区间
 *   - [chunkStart(i), commitStart(i)) 是本块的**上文**：调用方用已提交的 mel
 *     作为 prompt，不重新生成
 *   - committed 区间首尾相接、无重叠、无空隙，末块 chunkEnd = totalFrames
 *
 * @param {Object} opts
 * @param {number} opts.totalFrames
 * @param {number} opts.chunkFrames - **每块提交**的目标帧数（不含上文）
 * @param {number} [opts.overlapFrames=50] - 上文长度下限（帧），实际起点吸附音符起点
 * @param {number} [opts.firstChunkFrames=0] - 首块提交帧数（0 = 与 chunkFrames 相同）；
 *   预览用它压低首音延迟（250 帧 = 5 s），导出保持与稳态一致
 * @param {number} [opts.contextMaxFrames=0] - 上文长度上限（帧），默认等于下限
 * @param {Object|null} [opts.planCtx] - { phraseOnsetFrames, noteOnsetFrames, tokenStarts, restRanges }
 * @returns {{specs: Array, overlap: number}|null} totalFrames<=0 或无分块需求时返回 null
 */
function planOverlapChunks({ totalFrames, chunkFrames, overlapFrames = 0, firstChunkFrames = 0, contextMaxFrames = 0, planCtx = null }) {
    if (!Number.isFinite(totalFrames) || totalFrames <= 0) return null;

    const safeChunk = Math.max(50, Math.floor(chunkFrames));
    let safeOverlap = Math.max(0, Math.floor(overlapFrames));
    if (safeOverlap >= safeChunk) safeOverlap = Math.floor(safeChunk / 2);
    // 防死循环：overlap ≥ 0.75·chunk 时下界会塌到 framePos 之前。
    if (safeOverlap * 4 >= safeChunk * 3) safeOverlap = Math.floor(safeChunk / 4);
    if (safeChunk >= totalFrames) return null;
    if (safeOverlap < 1) safeOverlap = 0;

    // 边界候选：只保留音乐上安全的帧，全部升序。
    const tiers = [];
    if (planCtx) {
        const phrase = normalizeCandidates(planCtx.phraseOnsetFrames, totalFrames);
        const note = normalizeCandidates(planCtx.noteOnsetFrames, totalFrames);
        const token = planCtx.tokenStarts && planCtx.tokenStarts.length
            ? normalizeCandidates(planCtx.tokenStarts, totalFrames)
            : extractTokenStarts(planCtx.mel2token, totalFrames);
        const rest = extractRestMids(planCtx.restRanges);
        if (phrase.length) tiers.push({ id: BOUNDARY_TIERS.phrase, frames: phrase });
        if (note.length) tiers.push({ id: BOUNDARY_TIERS.note, frames: note });
        if (token.length) tiers.push({ id: BOUNDARY_TIERS.token, frames: token });
        if (rest.length) tiers.push({ id: BOUNDARY_TIERS.rest, frames: rest });
    }
    const canSnap = tiers.length > 0;

    // ---- 上下文吸附 ----
    // 固定 overlap 帧会让上文窗口的左端落在音符中间（模型看到"半个音"的音频），
    // 因此把 [chunkStart, commitStart) 的起点吸到**最早的音符起点**，范围约束在
    // [commitStart-ctxMax, commitStart-ctxMin]。无候选时退回 commitStart-ctxMin。
    const noteOnsets = planCtx ? normalizeCandidates(planCtx.noteOnsetFrames, totalFrames) : new Int32Array(0);
    // 上文长度收敛：overlap ≥ chunk 时降到 chunk/2，≥ 0.75·chunk 时降到 chunk/4，
    // 保证每块至少提交一半以上，避免下界塌到 commitStart 之前导致进度不前进。
    // 显式传 0 = 不做上文（旧行为）；非有限值才回退默认 25 帧。
    let ctxMin = Number.isFinite(overlapFrames)
        ? Math.max(0, Math.floor(overlapFrames))
        : DEFAULT_CONTEXT_FRAMES;
    if (ctxMin >= safeChunk) ctxMin = Math.floor(safeChunk / 2);
    if (ctxMin * 4 >= safeChunk * 3) ctxMin = Math.floor(safeChunk / 4);
    if (ctxMin < 1) ctxMin = 0;
    const ctxMax = Math.max(ctxMin, Math.floor(contextMaxFrames) || ctxMin);

    const pickContextStart = (commitStart) => {
        if (commitStart <= 0) return 0;
        const lo = Math.max(0, commitStart - ctxMax);
        const hi = commitStart - ctxMin;
        if (hi > 0) {
            for (let k = 0; k < noteOnsets.length; k++) {
                const b = noteOnsets[k];
                if (b < lo) continue;
                if (b > hi) break;
                return b;
            }
        }
        return Math.max(0, commitStart - ctxMin);
    };

    // 提交长度目标：首块可单独缩短（预览压低首音延迟），稳态用 chunkFrames。
    // 搜索窗 ±15%，让"稍远一点的乐句起点"胜过"正好的音符中间"。
    const commitNominal = safeChunk;
    const firstNominal = (Number.isFinite(firstChunkFrames) && firstChunkFrames > 0)
        ? Math.min(Math.floor(firstChunkFrames), safeChunk)
        : safeChunk;
    const minCommitSpan = Math.max(1, Math.round(Math.min(firstNominal, commitNominal) * 0.85));
    const sliverFrames = Math.max(25, Math.round(commitNominal * 0.25));

    const specs = [];
    let framePos = 0;
    let chunkIdx = 0;
    const maxIters = Math.ceil(totalFrames / minCommitSpan) + 8;
    let iterCount = 0;

    while (framePos < totalFrames) {
        if (++iterCount > maxIters) {
            console.error(
                `[ChunkPlan] exceeded maxIters=${maxIters}, aborting plan ` +
                `(totalFrames=${totalFrames}, chunk=${safeChunk}, overlap=${ctxMin})`
            );
            break;
        }
        const isFirst = chunkIdx === 0;
        const commitStart = framePos;
        const chunkStart = isFirst ? 0 : pickContextStart(commitStart);
        const nominal = isFirst ? firstNominal : commitNominal;
        const targetEnd = commitStart + nominal;

        let chunkEnd;
        let boundaryTier = BOUNDARY_TIERS.fallback;
        if (targetEnd + Math.round(nominal * 0.15) >= totalFrames) {
            // 尾块：剩余不足 1.15 个名义块，直接收到末尾（不留碎片块）。
            chunkEnd = totalFrames;
        } else if (canSnap) {
            const lo = Math.min(totalFrames - 1, commitStart + Math.max(1, Math.round(nominal * 0.85)));
            const hi = Math.min(totalFrames - 1, commitStart + Math.max(2, Math.round(nominal * 1.15)));
            if (lo <= hi) {
                const picked = pickBoundary(lo, hi, targetEnd, tiers);
                if (picked.frame > commitStart) {
                    chunkEnd = picked.frame;
                    boundaryTier = picked.tier;
                } else {
                    chunkEnd = Math.max(lo, targetEnd);
                }
            } else {
                chunkEnd = Math.min(totalFrames, targetEnd);
            }
        } else {
            chunkEnd = Math.min(totalFrames, targetEnd);
        }

        if (chunkEnd <= commitStart) {
            // 理论不可达（lo > commitStart）；兜底保证进度，避免死循环。
            chunkEnd = Math.min(totalFrames, commitStart + 1);
        }
        // 尾块碎片合并：剩得比 sliverFrames 还少就不单独成块。
        if (totalFrames - chunkEnd > 0 && totalFrames - chunkEnd < sliverFrames) {
            chunkEnd = totalFrames;
        }

        const isLast = chunkEnd >= totalFrames;
        specs.push({
            chunkStart,
            chunkEnd,
            commitStart,
            contextFrames: commitStart - chunkStart,
            currentChunkFrames: chunkEnd - chunkStart,
            commitFrames: chunkEnd - commitStart,
            boundaryTier,
            isFirst,
            isLast,
        });
        if (isLast) break;
        framePos = chunkEnd;
        chunkIdx++;
    }

    return { specs, overlap: ctxMin, contextMaxFrames: ctxMax };
}

module.exports = {
    DEFAULT_CONTEXT_FRAMES,
    BOUNDARY_TIERS,
    planOverlapChunks,
    extractTokenStarts,
    extractRestMids,
    normalizeCandidates,
    pickBoundary,
};
