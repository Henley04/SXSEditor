/**
 * 静态 shape 分段窗口规划（纯函数）。
 *
 * 与旧的内联循环语义等价（从 0 起步、每次前进 winCap - overlap），但把「预算」
 * 显式参数化：调用方应传入 diff_step 模型的真实 seq（可能小于 NPU_STATIC_SEQ_LEN）。
 * 单测可直接断言：不丢帧、不重帧、overlap 不会吞掉整个窗口（advance > 0）。
 *
 * 这是统一分块引擎的"预算受限变体"：NPU 静态形状要求 prompt+target ≤ seq，
 * 每窗还要重跑 encoder，所以不能像动态路径那样把 commit 做到帧级精确续接，
 * 必须保留 overlap。边界判据**只共享候选优先级**（同一个 pickBoundary 与 tiers：
 * 乐句 > 音符 > 音素 > 休止中点），**不共享最终边界** —— 静态路径受 winCap 硬预算
 * 约束、窗口必须重叠、下一窗从前一窗末尾回退 overlap 开始，因此同一 planCtx 下
 * 两个规划器可能切在相邻的不同候选上。不要把两者边界当作等价物来断言。
 */

const { pickBoundary, normalizeCandidates, BOUNDARY_TIERS } = require('./chunkPlan');

/**
 * @param {number} totalFrames 目标帧数
 * @param {number} ptFrameCount 每窗复用的 prompt 帧数
 * @param {number} budget 每窗允许的总序列长度（prompt + target）
 * @param {number} [requestedOverlap] 期望重叠帧数（会被限制到窗口的 1/4）
 * @param {Object|null} [planCtx] 边界候选 { phraseOnsetFrames, noteOnsetFrames, tokenStarts, restRanges }
 * @returns {{winCap:number, overlap:number, advance:number, windows:Array<{segStart:number,segEnd:number,segFrames:number}>, error:string|null}}
 */
function planStaticWindows(totalFrames, ptFrameCount, budget, requestedOverlap = 50, planCtx = null) {
    const frames = Math.max(0, Math.floor(Number(totalFrames) || 0));
    const pt = Math.max(0, Math.floor(Number(ptFrameCount) || 0));
    const seq = Math.floor(Number(budget) || 0);
    const winCap = seq - pt;
    if (seq <= 0 || winCap <= 0) {
        return {
            winCap: Math.max(0, winCap),
            overlap: 0,
            advance: 0,
            windows: [],
            error: 'NO_TARGET_BUDGET',
        };
    }
    const req = Math.max(1, Math.floor(Number(requestedOverlap) || 0));
    // overlap 不超过窗口的 1/4：否则 advance 太小，窗口数暴涨、每个窗口都要重跑
    // encoder；同时保证 advance >= 3/4 winCap，进度与耗时可预期。
    const overlap = Math.min(winCap - 1, req, Math.max(1, Math.floor(winCap / 4)));
    const advance = winCap - overlap;

    const tiers = [];
    if (planCtx) {
        const phrase = normalizeCandidates(planCtx.phraseOnsetFrames, frames);
        const note = normalizeCandidates(planCtx.noteOnsetFrames, frames);
        const token = normalizeCandidates(planCtx.tokenStarts, frames);
        const rest = normalizeCandidates(
            (planCtx.restRanges || []).map(r => Math.round((r.start + r.end) / 2)),
            frames,
        );
        if (phrase.length) tiers.push({ id: BOUNDARY_TIERS.phrase, frames: phrase });
        if (note.length) tiers.push({ id: BOUNDARY_TIERS.note, frames: note });
        if (token.length) tiers.push({ id: BOUNDARY_TIERS.token, frames: token });
        if (rest.length) tiers.push({ id: BOUNDARY_TIERS.rest, frames: rest });
    }
    const canSnap = tiers.length > 0;

    const windows = [];
    let ws = 0;
    let guard = 0;
    while (ws < frames) {
        if (++guard > frames + 8) break; // 结构性兜底：advance >= 1，正常不可达
        let segEnd = Math.min(frames, ws + winCap);
        // 吸附范围：窗口仍不得超出 winCap（静态引擎的硬约束），下界保证前进
        // 至少 advance/2，避免窗口数暴涨。
        if (canSnap && segEnd < frames) {
            const lo = ws + Math.max(1, Math.floor(advance * 0.5));
            const hi = Math.min(frames - 1, ws + winCap);
            if (lo <= hi) {
                const picked = pickBoundary(lo, hi, segEnd, tiers);
                if (picked.frame > 0) segEnd = picked.frame;
            }
        }
        windows.push({ segStart: ws, segEnd, segFrames: segEnd - ws });
        if (segEnd >= frames) break;
        // 下一窗从 segEnd - overlap 开始（与旧语义一致）；仍保证严格前进。
        ws = Math.max(ws + 1, segEnd - overlap);
    }
    return { winCap, overlap, advance, windows, error: null };
}

module.exports = { planStaticWindows };
