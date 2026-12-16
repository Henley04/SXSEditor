/**
 * WebNN 推理模块 — 长音频分段拼接
 *
 * 注意：vocoder 强制串行执行（vocBatch=1）。
 * DML 后端下，单次 session.run() 提交 [batch>1, ...] 张量会显著增加 GPU 单次 kernel 工作量，
 * 触发 TDR 超时 / DXGI_ERROR_DEVICE_REMOVED (0x887A0006)。
 * 旧版本的 batch 并行分支已移除，所有 chunk 按顺序逐个推理。
 *
 * 2026-12 修复：
 *   - 每个 chunk 带左侧真实 mel 上文（context）推理并丢弃上文对应输出，避免
 *     chunk 首帧只看到零填充产生接缝凹陷/音色跳变；
 *   - 每个 chunk 末尾多喂 1 帧右侧上下文，抵消 ISTFT Conv 输出比输入短
 *     480 样本（VOCODER_TRIM）的问题，chunk 不再丢尾 20 ms；
 *   - 接缝改用 WSOLA（互相关对齐 + Hann 交叉淡入淡出）替代无相位对齐的
 *     对称 Hann 叠加，消除有音高信号上的梳状/相位抵消。
 */

import { MEL_DIM, HOP_SIZE, VOCODER_CHUNK_FRAMES, VOCODER_OVERLAP_FRAMES, NPU_VOCODER_SEQ_LEN, SAMPLE_RATE } from './constants.js';
import { runSession } from './sessionManager.js';
import { createFloatTensor, outputToFloat32, padToLength, disposeTensor } from './utils.js';

/**
 * Time-domain WSOLA crossfade (mirrors pipeline/wsola.js semantics).
 * Returns crossfaded overlap of length `overlapSamples` when both inputs have
 * that length; the non-overlap prefix/suffix are preserved.
 */
function _wsolaCrossfade(prevTail, currHead, overlapSamples, sampleRate, searchWindowMs = 4) {
    const n1 = prevTail.length;
    const n2 = currHead.length;
    const O = Math.max(0, Math.floor(overlapSamples));
    const outLen = n1 + n2 - O;
    const result = new Float32Array(Math.max(0, outLen));
    if (outLen <= 0) return result;
    const prefixLen = Math.max(0, n1 - O);
    for (let i = 0; i < prefixLen; i++) result[i] = prevTail[i];
    const suffixLen = Math.max(0, n2 - O);
    if (O <= 0) {
        for (let i = 0; i < suffixLen; i++) result[prefixLen + i] = currHead[i];
        return result;
    }
    const overlapStart = prefixLen;
    if (n1 < O || n2 < O) {
        for (let i = 0; i < O; i++) {
            const w = 0.5 * (1 - Math.cos(Math.PI * (i + 1) / (O + 1)));
            const prev = (overlapStart + i < n1) ? prevTail[overlapStart + i] : 0;
            const curr = (i < n2) ? currHead[i] : 0;
            result[overlapStart + i] = prev * (1 - w) + curr * w;
        }
        for (let i = 0; i < suffixLen; i++) result[prefixLen + O + i] = currHead[O + i];
        return result;
    }
    const searchSamples = Math.max(1, Math.floor((searchWindowMs || 0) * sampleRate / 1000));
    let bestOff = 0;
    let bestCorr = -Infinity;
    for (let off = -searchSamples; off <= searchSamples; off++) {
        const lo = Math.max(0, -off);
        const hi = Math.min(O, n2 - off);
        const len = hi - lo;
        if (len < 8) continue;
        let refMean = 0, candMean = 0;
        for (let i = lo; i < hi; i++) {
            refMean += prevTail[overlapStart + i];
            candMean += currHead[i + off];
        }
        refMean /= len;
        candMean /= len;
        let corr = 0, refVar = 0, candVar = 0;
        for (let i = lo; i < hi; i++) {
            const r = prevTail[overlapStart + i] - refMean;
            const c = currHead[i + off] - candMean;
            corr += r * c;
            refVar += r * r;
            candVar += c * c;
        }
        const denom = Math.sqrt(refVar * candVar);
        const normCorr = denom > 1e-8 ? corr / denom : 0;
        if (normCorr > bestCorr) {
            bestCorr = normCorr;
            bestOff = off;
        }
    }
    const currAt = (j) => currHead[j < 0 ? 0 : (j >= n2 ? n2 - 1 : j)];
    for (let i = 0; i < O; i++) {
        const w = 0.5 * (1 - Math.cos(Math.PI * (i + 1) / (O + 1)));
        result[overlapStart + i] = prevTail[overlapStart + i] * (1 - w) + currAt(i + bestOff) * w;
    }
    for (let i = 0; i < suffixLen; i++) result[prefixLen + O + i] = currAt(O + i + bestOff);
    return result;
}

/**
 * 分段 vocoder 推理 + 交叉淡入淡出拼接（强制串行）
 * @param {Object} params
 * @param {Float32Array} params.xtData - mel 数据
 * @param {number} params.totalFrames - 总帧数
 * @param {string} params.floatType - 'float32' 或 'float16'
 * @param {number} params.npuVocoderBatchSize - vocoder 批量大小（已忽略，强制为 1，保留参数向后兼容）
 * @param {boolean} params.useStaticShapes - 是否使用 NPU 静态形状
 * @param {number} [params.vocoderChunkFrames=0] - 每段 vocoder 的帧数（仅 useStaticShapes=false 时生效；<=0 回退 VOCODER_CHUNK_FRAMES）
 *        由设置项「智能分配/手动设置」决定，pipeline 在调用前解析后透传。
 * @param {function} [params.onChunkComplete] - 每个 chunk 完成后的回调，签名 (chunkInfo) => void
 *        chunkInfo = { chunkIndex, sampleOffset, audio: Float32Array, totalSamples, isLast }
 *        audio 为该 chunk 贡献的"已确定"音频段（weightSum=1，可直接播放），按顺序拼接即得完整音频。
 * @returns {{ audioData: Float32Array, vocChunkCount: number, vocPrepTotal: number, vocInferTotal: number, vocPostTotal: number }}
 */
export async function runSegmentedVocoder({ xtData, totalFrames, floatType, npuVocoderBatchSize, useStaticShapes = false, vocoderChunkFrames = 0, onChunkComplete = null }) {
    const totalSamples = totalFrames * HOP_SIZE;
    const vocSeqLen = useStaticShapes ? NPU_VOCODER_SEQ_LEN : 0;
    const effectiveVocChunk = (vocoderChunkFrames && vocoderChunkFrames > 0) ? vocoderChunkFrames : VOCODER_CHUNK_FRAMES;
    let chunkSize = useStaticShapes ? Math.min(VOCODER_CHUNK_FRAMES, NPU_VOCODER_SEQ_LEN) : effectiveVocChunk;
    const overlapFrames = Math.min(VOCODER_OVERLAP_FRAMES, Math.max(1, chunkSize - 1));
    const contextFrames = Math.min(32, Math.max(0, overlapFrames));
    // static NPU input is padded to vocSeqLen frames; output length is
    // (vocSeqLen - 1) * HOP, so leave room for context + extra tail frame.
    if (useStaticShapes) {
        const maxChunk = Math.max(1, vocSeqLen - 1 - contextFrames);
        if (chunkSize > maxChunk) chunkSize = maxChunk;
    }
    const effOverlap = Math.min(overlapFrames, Math.max(1, chunkSize - 1));
    // 强制串行：忽略 npuVocoderBatchSize，永远 1 个 chunk 一次推理。
    void npuVocoderBatchSize;
    const output = new Float32Array(totalSamples);
    const stepFrames = chunkSize - effOverlap;
    const fadeSamples = effOverlap * HOP_SIZE;

    let vocChunkCount = 0, vocInferTotal = 0, vocPrepTotal = 0, vocPostTotal = 0;
    let committedSamples = 0;
    let chunkIndex = 0;
    let offset = 0;
    let prevChunkTail = null;

    while (offset < totalFrames) {
        const end = Math.min(offset + chunkSize, totalFrames);
        const chunkFrames = end - offset;
        const isLast = end >= totalFrames;
        const isFirst = chunkIndex === 0;
        const chunkSamples = chunkFrames * HOP_SIZE;
        const ctxStart = Math.max(0, offset - contextFrames);
        const ctxFrames = offset - ctxStart;
        // Right context: one real frame past `end` (or duplicate last frame).
        // Compensates the ISTFT trim (480 samples) so the chunk covers full
        // chunkSamples without leaving a 20 ms hole at its end.
        const extraFrameIdx = end < totalFrames ? end : Math.max(0, totalFrames - 1);
        const inputFrames = (end - ctxStart) + 1;
        const inputMel = new Float32Array(inputFrames * MEL_DIM);
        inputMel.set(xtData.subarray(ctxStart * MEL_DIM, end * MEL_DIM), 0);
        inputMel.set(xtData.subarray(extraFrameIdx * MEL_DIM, (extraFrameIdx + 1) * MEL_DIM), (end - ctxStart) * MEL_DIM);

        const tVocPrep = performance.now();
        const singleVocLen = useStaticShapes ? vocSeqLen : inputFrames;
        const paddedMel = useStaticShapes ? padToLength(inputMel, singleVocLen * MEL_DIM) : inputMel;
        const melTensor = createFloatTensor(floatType, paddedMel, [1, singleVocLen, MEL_DIM]);
        const prepMs = performance.now() - tVocPrep;

        const tVocInfer = performance.now();
        let vocoderResults = null;
        try {
            vocoderResults = await runSession('vocoder', { mel: melTensor });
            const inferMs = performance.now() - tVocInfer;

            const tVocPost = performance.now();
            const waveformRaw = vocoderResults['waveform'];
            const waveform = outputToFloat32(waveformRaw);
            const dropSamples = ctxFrames * HOP_SIZE;
            const usableLen = Math.max(0, Math.min(chunkSamples, waveform.length - dropSamples));
            const chunkWave = waveform.subarray(dropSamples, dropSamples + usableLen);
            const startSample = offset * HOP_SIZE;

            if (isFirst) {
                const copyLen = Math.min(usableLen, Math.max(0, totalSamples - startSample));
                if (copyLen > 0) output.set(chunkWave.subarray(0, copyLen), startSample);
            } else {
                const overlapWriteLen = Math.min(fadeSamples, usableLen, prevChunkTail ? prevChunkTail.length : 0);
                if (overlapWriteLen > 0 && prevChunkTail) {
                    const wsolaResult = _wsolaCrossfade(
                        prevChunkTail.subarray(0, overlapWriteLen),
                        chunkWave.subarray(0, overlapWriteLen),
                        overlapWriteLen, SAMPLE_RATE
                    );
                    const overlapCopy = Math.min(overlapWriteLen, Math.max(0, totalSamples - startSample));
                    if (overlapCopy > 0) output.set(wsolaResult.subarray(0, overlapCopy), startSample);
                    if (usableLen > overlapWriteLen) {
                        const restStart = startSample + overlapWriteLen;
                        const restCopy = Math.min(usableLen - overlapWriteLen, Math.max(0, totalSamples - restStart));
                        if (restCopy > 0) {
                            output.set(chunkWave.subarray(overlapWriteLen, overlapWriteLen + restCopy), restStart);
                        }
                    }
                } else {
                    const copyLen = Math.min(usableLen, Math.max(0, totalSamples - startSample));
                    if (copyLen > 0) output.set(chunkWave.subarray(0, copyLen), startSample);
                }
            }
            if (!isLast) {
                // Copy tail (last effOverlap frames of the chunk region) for the
                // next chunk's overlap WSOLA; must copy because tensor storage is
                // released in finally.
                prevChunkTail = new Float32Array(fadeSamples);
                if (usableLen >= fadeSamples) {
                    prevChunkTail.set(chunkWave.subarray(usableLen - fadeSamples, usableLen));
                } else if (usableLen > 0) {
                    prevChunkTail.set(chunkWave.subarray(0, usableLen), fadeSamples - usableLen);
                }
            }
            const postMs = performance.now() - tVocPost;
            vocPrepTotal += prepMs;
            vocInferTotal += inferMs;
            vocPostTotal += postMs;
            vocChunkCount++;
            console.log(`[WebNN]   vocoder chunk #${chunkIndex} [${offset}-${end}/${totalFrames}]: prep=${prepMs.toFixed(1)} infer=${inferMs.toFixed(1)} post=${postMs.toFixed(1)}${isLast ? ' (last)' : ''}`);
        } finally {
            // 释放该 chunk 的输入和输出张量（waveform 已在 crossfade 中被读取完毕）
            disposeTensor(melTensor);
            if (vocoderResults && vocoderResults['waveform']) {
                disposeTensor(vocoderResults['waveform']);
            }
        }

        // 流式推送：推送 [committedSamples, stableEnd]
        if (onChunkComplete) {
            const stableEndFrames = isLast ? end : (end - effOverlap);
            const stableEnd = Math.min(stableEndFrames * HOP_SIZE, totalSamples);
            if (stableEnd > committedSamples) {
                const segAudio = output.slice(committedSamples, stableEnd);
                try {
                    onChunkComplete({
                        chunkIndex,
                        sampleOffset: committedSamples,
                        sampleEnd: stableEnd,
                        audio: segAudio,
                        totalSamples,
                        isLast,
                    });
                } catch (e) {
                    console.warn('[WebNN] onChunkComplete callback error:', e.message);
                }
                committedSamples = stableEnd;
            }
        }

        chunkIndex++;
        offset += stepFrames;
        if (isLast) break;
    }

    const audioData = output.slice();
    return { audioData, vocChunkCount, vocPrepTotal, vocInferTotal, vocPostTotal };
}
