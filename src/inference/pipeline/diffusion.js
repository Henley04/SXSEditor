// 惰性 ORT：native addon 的加载推迟到首次真正用到 ort.* 时（见 ortRuntime.js）。
// 此前这里是顶层 require，会在冷启动阶段就把 ORT 及 DML/WinML 依赖 DLL 拉起。
const { lazyOrt: ort } = require('../ortRuntime.js');
const { MEL_DIM, COND_DIM, NPU_STATIC_SEQ_LEN, HOP_SIZE, SAMPLE_RATE } = require('./constants');
const { createFloatTensor, outputToFloat32, outputToFloat32Into, disposeTensor, gpuDrainAdaptive, float32ToFloat16, batchFloat32ToFloat16, throwIfCancelled } = require('./utils');
const { createSampler, DEFAULT_SOLVER } = require('./samplers');
const { wsolaCrossfadeMel } = require('./wsola');
const { resolveCfgAtStep, applyDynamicThreshold } = require('./cfgSchedule');
const { resolveQDrift, buildQDriftCtx, readQDriftEnabled: _readQDriftEnabled } = require('./qdrift');
const { summarizeXt, formatXtStats, findNonFiniteIndex } = require('./diffusionStats.js');
// 崩溃安全日志：扩散步进是 GPU 长跑段，崩溃时只有写盘面包屑能留下进度。
const crashLog = require('../workerCrashLog');

// One fallback notice per loaded diffStep session, not once per streaming chunk.
// WeakSet follows session lifetime without retaining disposed sessions.
const _fixedBatchCfgLoggedSessions = new WeakSet();

/**
 * 解析 diff_step 会话的输入/输出名与 mask 元素类型，兼容两种签名：
 * - legacy（根目录 FP32 / fp16 / int8 optimized_npu）：xt_input / t / cond / xt_mask(float) → flow_pred
 * - QDIT（int8 新模型）：       x / diffusion_step / cond / x_mask(bool) → flow_pred
 * - renames（int8 静态重命名模型）：acoustic_features / diffusion_step / conditioning / attention_mask(bool) → output
 * 旧 int8 静态模型输出名为 output。
 * @param {Object} session - sessions.diffStep
 * @returns {{xtInput:string, tInput:string, condInput:string, maskInput:string, maskType:string, outName:string, isQdit:boolean}}
 */
function _resolveDiffStepIO(session) {
    const names = (session && Array.isArray(session.inputNames)) ? session.inputNames : [];
    const has = (n) => names.indexOf(n) !== -1;
    const xtInput = has('x') ? 'x' : (has('acoustic_features') ? 'acoustic_features' : 'xt_input');
    const tInput = has('diffusion_step') ? 'diffusion_step' : 't';
    const condInput = has('conditioning') ? 'conditioning' : 'cond';
    const maskInput = has('x_mask') ? 'x_mask' : (has('attention_mask') ? 'attention_mask' : 'xt_mask');
    let maskType = 'float32';
    try {
        const meta = session.inputMetadata;
        if (Array.isArray(meta)) {
            const m = meta.find(mi => mi && mi.name === maskInput);
            const t = m ? String(m.type || '') : '';
            if (t.includes('bool')) maskType = 'bool';
            else if (t.includes('16')) maskType = 'float16';
            else maskType = 'float32';
        }
    } catch (_) { /* metadata 读取失败时按 legacy float32 处理 */ }
    const outNames = (session && Array.isArray(session.outputNames)) ? session.outputNames : [];
    const outName = outNames.indexOf('flow_pred') !== -1 ? 'flow_pred' : (outNames[0] || 'flow_pred');
    return { xtInput, tInput, condInput, maskInput, maskType, outName, isQdit: has('x') && has('diffusion_step') };
}

/**
 * 依据 mask 输入元素类型创建 mask 张量：QDIT 用 bool（Uint8Array 0/1），legacy 用 float。
 * @param {Object} io - _resolveDiffStepIO 的返回值
 * @param {string} floatType - 'float16' | 'float32'（仅对非 bool 的 legacy mask 生效）
 * @param {Float32Array} maskData - 0/1 mask 数据
 * @param {number[]} dims
 */
function _createMaskTensor(io, floatType, maskData, dims) {
    if (io.maskType === 'bool') {
        return new ort.Tensor('bool', new Uint8Array(maskData), dims);
    }
    const type = io.maskType === 'float16' ? 'float16' : floatType;
    return createFloatTensor(type, maskData, dims);
}

/**
 * Read diagnosticMode flag lazily from settings. Returns false if settings
 * cannot be loaded (e.g. running outside Electron main process, in tests).
 * Used to gate [DiffusionDiag] statistical console.log blocks; NaN/Inf fatal
 * console.error is always-on regardless of this flag.
 * @returns {boolean}
 */
function _readDiagnosticMode() {
    try {
        const { loadSettings } = require('../../main/settings');
        return loadSettings().diagnosticMode === true;
    } catch (_) {
        return false;
    }
}

/**
 * Read enableSDEditRepair flag lazily from settings. Returns false if settings
 * cannot be loaded (e.g. running outside Electron main process, in tests).
 * When false, runDiffusionLoop skips the SDEdit repair code path entirely
 * (zero overhead, no behavior change vs. pre-Task-17).
 * @returns {boolean}
 */
function _readSDEditRepair() {
    try {
        const { loadSettings } = require('../../main/settings');
        return loadSettings().enableSDEditRepair === true;
    } catch (_) {
        return false;
    }
}

/**
 * Diffusion sampling loop (the core synthesis algorithm)
 */
class Diffusion {
    constructor() {
        // 当前 diffStep 会话的执行提供者，由管线在调用 runDiffusionLoop 前注入。
        // Q-Drift 的校正因子是按 EP 实测的，需要它来做合约校验。
        this._diffStepEp = null;
        // 当前 diffStep 的量化精度类别（'fp32' | 'fp16' | 'int8' | 'int8-npu'）。
        // Q-Drift 按精度选择各自的校正表（INT8 与 FP16 的 Δv 量级差 2~3 个数量级）。
        this._diffStepPrecision = 'fp32';
        // Q-Drift 开关：预览 / 导出是两个独立设置，由管线按当前合成路径注入。
        this._qdriftEnabled = false;
        // 确定性噪声源。默认 null → 用 Math.random（线上行为不变）。
        // 只有在做精度/EP 对比测量时才注入种子，否则两条路径的初始噪声不同，
        // 测出来的差异会被「换种子」本身（实测 ~15 dB LSD）完全淹没。
        this._rng = null;
        // 记录当前生效的种子（null = 随机），供合成缓存键纳入 seed 维度：
        // 换 seed 后初始噪声不同，缓存键不含 seed 会命中上一次的音频。
        this._noiseSeed = null;
    }

    /**
     * 注入确定性噪声种子（仅用于测量对比；不设置则行为与线上一致）。
     * @param {number|null} seed
     */
    setNoiseSeed(seed) {
        const n = Number(seed);
        if (!Number.isFinite(n)) { this._rng = null; this._noiseSeed = null; return; }
        this._noiseSeed = n >>> 0;
        let a = n >>> 0;
        this._rng = () => {
            a = (a + 0x6D2B79F5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    /**
     * 当前生效的噪声种子（null = 随机 Math.random）。
     * @returns {number|null}
     */
    getNoiseSeed() {
        return this._noiseSeed;
    }

    /**
     * 注入当前 diffStep 的 EP（如 'dml'、'winml:NvTensorRTRTXExecutionProvider'、'cpu'）。
     * @param {string|null} ep
     */
    setDiffStepEp(ep) {
        this._diffStepEp = ep || null;
    }

    /**
     * 注入当前 diffStep 的量化精度类别（'fp32' | 'fp16' | 'int8' | 'int8-npu'）。
     * @param {string} precision
     */
    setDiffStepPrecision(precision) {
        this._diffStepPrecision = precision || 'fp32';
    }

    /**
     * 注入本次合成是否启用 Q-Drift。
     * @param {boolean} enabled
     */
    setQDriftEnabled(enabled) {
        this._qdriftEnabled = enabled === true;
    }

    /**
     * Run a single diffusion step (public API).
     *
     * 张量生命周期：本函数在 diffusion loop 中被调用 2×totalSteps 次（cond + uncond），
     * 是显存累积的最大头（32 步 × 2 × 5 张量 = 320 个/合成）。
     * 推理后立即释放所有输入和输出张量，防止 GPU 显存耗尽触发 887A0005/887A0006。
     *
     * 注意：每次调用都会重建 cond/mask 张量。在 runDiffusionLoop 中，cond/mask 跨步不变，
     * 应优先调用 _runDiffStepWithCachedTensors 以避免 64 倍冗余张量重建。
     */
    async runDiffStep(sessions, xtInputData, tVal, condData, maskData, totalFramesWithPrompt, isFP16, useStaticShapes = false) {
        const floatType = isFP16 ? 'float16' : 'float32';
        const seqLen = useStaticShapes ? NPU_STATIC_SEQ_LEN : totalFramesWithPrompt;
        const io = _resolveDiffStepIO(sessions.diffStep);

        const padFloat = (src, len) => {
            if (src.length === len) return src;
            if (src.length > len) return src.subarray(0, len);
            const padded = new Float32Array(len);
            padded.set(src);
            return padded;
        };

        const xtPadded = useStaticShapes ? padFloat(xtInputData, seqLen * MEL_DIM) : xtInputData;
        const condPadded = useStaticShapes ? padFloat(condData, seqLen * COND_DIM) : condData;
        const maskPadded = useStaticShapes ? padFloat(maskData, seqLen) : maskData;

        const xtTensor = createFloatTensor(floatType, xtPadded, [1, seqLen, MEL_DIM]);
        const tTensor = createFloatTensor(floatType, new Float32Array([tVal]), [1]);
        const condTensor = createFloatTensor(floatType, condPadded, [1, seqLen, COND_DIM]);
        const maskTensor = _createMaskTensor(io, floatType, maskPadded, [1, seqLen]);

        let results;
        try {
            results = await sessions.diffStep.run({
                [io.xtInput]: xtTensor,
                [io.tInput]: tTensor,
                [io.condInput]: condTensor,
                [io.maskInput]: maskTensor,
            });
        } catch (err) {
            // 推理失败也要释放输入张量
            disposeTensor(xtTensor);
            disposeTensor(tTensor);
            disposeTensor(condTensor);
            disposeTensor(maskTensor);
            throw err;
        }

        const pred = outputToFloat32(results[io.outName]);

        // 诊断：检查第一个 step 的输出（gated by diagnosticMode；NaN/Inf 致命错误见下方 always-on console.error）
        if (tVal < 0.1 && _readDiagnosticMode()) {
            let predNaN = 0, predInf = 0;
            for (let i = 0; i < pred.length; i++) {
                if (Number.isNaN(pred[i])) predNaN++;
                if (!Number.isFinite(pred[i])) predInf++;
            }
            const nonNaN = pred.filter(v => Number.isFinite(v));
            const predMean = nonNaN.length > 0 ? nonNaN.reduce((a,b)=>a+b,0)/nonNaN.length : 0;
            console.log(`[DiffusionDiag] Step t=${tVal.toFixed(4)}: xt=[${xtTensor.type} ${xtTensor.dims}], cond=[${condTensor.type} ${condTensor.dims}], flow_pred NaN=${predNaN}, Inf=${predInf - predNaN}, mean=${predMean.toFixed(6)}`);
        }
        // 立即释放输出张量和所有输入张量：outputToFloat32 已拷贝数据到独立 Float32Array
        disposeTensor(results[io.outName]);
        disposeTensor(xtTensor);
        disposeTensor(tTensor);
        disposeTensor(condTensor);
        disposeTensor(maskTensor);

        if (useStaticShapes) {
            return pred.subarray(0, totalFramesWithPrompt * MEL_DIM);
        }
        return pred;
    }

    /**
     * 单步扩散推理（使用预构建的 cond/mask 张量）。
     *
     * cond/mask 在 diffusion loop 中跨步不变，预先构建一次后复用，避免 64 步 × 2 分支
     * 的冗余 seqLen×COND_DIM FP16 转换（每步约 256KB→128KB 浪费）。
     * xt/t 每步变化，仍在本函数内构建并释放。
     *
     * @param {Object} sessions
     * @param {Float32Array} xtInputData - xt 输入（每步变化）
     * @param {number} tVal - 时间步值（每步变化）
     * @param {Object} condTensor - 预构建的 cond 张量（跨步复用，由调用方管理生命周期）
     * @param {Object} maskTensor - 预构建的 mask 张量（跨步复用，由调用方管理生命周期）
     * @param {number} totalFramesWithPrompt
     * @param {boolean} isFP16
     * @param {boolean} useStaticShapes
     * @returns {Promise<Float32Array>} flow_pred 数据（独立拷贝）
     * @private
     */
    async _runDiffStepWithCachedTensors(sessions, xtInputData, tVal, condTensor, maskTensor, totalFramesWithPrompt, isFP16, useStaticShapes = false) {
        const floatType = isFP16 ? 'float16' : 'float32';
        const seqLen = useStaticShapes ? NPU_STATIC_SEQ_LEN : totalFramesWithPrompt;
        const io = _resolveDiffStepIO(sessions.diffStep);

        const padFloat = (src, len) => {
            if (src.length === len) return src;
            if (src.length > len) return src.subarray(0, len);
            const padded = new Float32Array(len);
            padded.set(src);
            return padded;
        };

        const xtPadded = useStaticShapes ? padFloat(xtInputData, seqLen * MEL_DIM) : xtInputData;
        const xtTensor = createFloatTensor(floatType, xtPadded, [1, seqLen, MEL_DIM]);
        const tTensor = createFloatTensor(floatType, new Float32Array([tVal]), [1]);

        // 诊断第一步：输入数据统计（gated by diagnosticMode）
        if (tVal < 0.1 && _readDiagnosticMode()) {
            let xtNaN = 0, xtInf = 0, xtMin = Infinity, xtMax = -Infinity;
            for (let i = 0; i < xtPadded.length; i++) {
                if (Number.isNaN(xtPadded[i])) { xtNaN++; continue; }
                if (!Number.isFinite(xtPadded[i])) { xtInf++; continue; }
                if (xtPadded[i] < xtMin) xtMin = xtPadded[i];
                if (xtPadded[i] > xtMax) xtMax = xtPadded[i];
            }
            console.log(`[DiffusionDiag] Input xt: t=${tVal.toFixed(4)}, len=${xtPadded.length}, NaN=${xtNaN}, Inf=${xtInf}, min=${xtMin.toFixed(6)}, max=${xtMax.toFixed(6)}`);

            // Check cond tensor data
            const condData = condTensor.data;
            let cNaN = 0, cInf = 0, cMin = Infinity, cMax = -Infinity;
            for (let i = 0; i < condData.length; i++) {
                if (Number.isNaN(condData[i])) { cNaN++; continue; }
                if (!Number.isFinite(condData[i])) { cInf++; continue; }
                if (condData[i] < cMin) cMin = condData[i];
                if (condData[i] > cMax) cMax = condData[i];
            }
            console.log(`[DiffusionDiag] Input cond: len=${condData.length}, NaN=${cNaN}, Inf=${cInf}, min=${cMin.toFixed(6)}, max=${cMax.toFixed(6)}`);
        }

        let results;
        try {
            results = await sessions.diffStep.run({
                [io.xtInput]: xtTensor,
                [io.tInput]: tTensor,
                [io.condInput]: condTensor,
                [io.maskInput]: maskTensor,
            });
        } catch (err) {
            disposeTensor(xtTensor);
            disposeTensor(tTensor);
            throw err;
        }

        const pred = outputToFloat32(results[io.outName]);
        disposeTensor(results[io.outName]);
        disposeTensor(xtTensor);
        disposeTensor(tTensor);
        // 注意：condTensor/maskTensor 由调用方在 loop 结束时释放，此处不释放

        if (useStaticShapes) {
            return pred.subarray(0, totalFramesWithPrompt * MEL_DIM);
        }
        return pred;
    }

    /**
     * Separate cond/uncond inference (fallback when model rejects batch>1).
     *
     * Runs two batch=1 session.run calls instead of a single batch=2 call:
     *   1. Cond call: xt = [ptMelData | xtData], cond = combinedCond, mask = all ones
     *   2. Uncond call: xt = xtData (target only, no prompt), cond = zeros, mask = ones for target only
     *
     * Reuses the pre-allocated batch=1 tensors (xtInputTensor, tTensor,
     * condTensorConst, condMaskTensorConst) for the cond branch.
     * For the uncond branch, creates temporary tensors per call (the uncond
     * cond/mask differ from cond and cannot reuse the cached tensors).
     *
     * @param {Object} sessions
     * @param {Float32Array} xtInputBuf - pre-allocated buffer [ptMelData | xtData]
     * @param {Float32Array} xtData - target xt data (without prompt)
     * @param {number} t - timestep value
     * @param {string} floatType - 'float16' or 'float32'
     * @param {Object} xtInputTensor - pre-allocated [1, seqLen, MEL_DIM] tensor
     * @param {Uint16Array|Float32Array} tTensorBuf - pre-allocated t buffer
     * @param {Object} tTensor - pre-allocated [1] tensor
     * @param {Object} condTensorConst - pre-allocated cond tensor (combinedCond)
     * @param {Object} condMaskTensorConst - pre-allocated mask tensor (all ones for prompt+target)
     * @param {number} ptFrameCount
     * @param {number} totalFrames
     * @param {number} seqLen
     * @param {number} targetLen
     * @returns {Promise<{condPred: Float32Array, uncondPred: Float32Array}>}
     * @private
     */
    async _evalDiffStepSeparate(sessions, xtInputBuf, xtData, t, floatType,
        xtInputTensor, tTensorBuf, tTensor,
        condTensorConst, condMaskTensorConst,
        ptFrameCount, totalFrames, seqLen, targetLen, reuseBufs = null) {
        const io = _resolveDiffStepIO(sessions.diffStep);

        // === Cond branch: xt = [ptMelData | xtData], cond = combinedCond ===
        xtInputBuf.set(xtData, ptFrameCount * MEL_DIM);
        if (floatType === 'float16') {
            batchFloat32ToFloat16(xtInputBuf, xtInputTensor.data, xtInputBuf.length);
            tTensorBuf[0] = float32ToFloat16(t);
        } else {
            xtInputTensor.data.set(xtInputBuf);
            tTensorBuf[0] = t;
        }

        const condResults = await sessions.diffStep.run({
            [io.xtInput]: xtInputTensor,
            [io.tInput]: tTensor,
            [io.condInput]: condTensorConst,
            [io.maskInput]: condMaskTensorConst,
        });
        const condPredRaw = condResults[io.outName];
        // P6: 落地到跨步复用的 predScratchBuf（前半段），不再每步整块新分配。
        // cond 与 uncond 两份输出必须共存到各自切片完成，所以各占 scratch 的一段；
        // 容量不足时回退到 alloc 版本（正常路径不会发生）。
        const _scratch = (reuseBufs && reuseBufs.predScratchBuf) ? reuseBufs.predScratchBuf : null;
        const _condLen = condPredRaw.data.length;
        const condPredFull = (_scratch && _scratch.length >= 2 * _condLen)
            ? outputToFloat32Into(condPredRaw, _scratch.subarray(0, _condLen))
            : outputToFloat32(condPredRaw);

        // TEMP DIAGNOSTIC (SXS_DIAG_PROBE=1): compare EVERY graph output between
        // TRT and the DML peer at the first diffusion step, slicing along every
        // axis whose length equals seqLen. Locates the exact operator tensor at
        // which frame index >=2048 diverges.
        const __probe = sessions.diffStep && sessions.diffStep.__diagPeer;
        if (__probe && t < 0.02) {
            try {
                const __pRes = await __probe.run({
                    [io.xtInput]: xtInputTensor,
                    [io.tInput]: tTensor,
                    [io.condInput]: condTensorConst,
                    [io.maskInput]: condMaskTensorConst,
                });
                for (const __name of Object.keys(condResults)) {
                    const __tT = condResults[__name];
                    const __dT = __pRes[__name];
                    if (!__dT) { console.log(`[Probe] ${__name}: missing on DML peer`); continue; }
                    const __ta = outputToFloat32(__tT);
                    const __da = outputToFloat32(__dT);
                    const __dims = (__tT.dims || []).map((x) => Number(x));
                    if (__ta.length !== __da.length) {
                        console.log(`[Probe] ${__name} dims=${JSON.stringify(__dims)} LENGTH MISMATCH trt=${__ta.length} dml=${__da.length}`);
                        continue;
                    }
                    // compute strides
                    const __strides = new Array(__dims.length);
                    let __acc = 1;
                    for (let __i = __dims.length - 1; __i >= 0; __i--) { __strides[__i] = __acc; __acc *= __dims[__i]; }
                    for (let __ax = 0; __ax < __dims.length; __ax++) {
                        if (__dims[__ax] !== seqLen) continue;
                        const __sliceLen = __ta.length / __dims[__ax];
                        const __cosAt = (idx) => {
                            const __base = idx * __strides[__ax];
                            let sa = 0, sb = 0, sab = 0;
                            // iterate every other-axis combination touching this index
                            const __outer = __strides[__ax];
                            const __blockSpan = __strides[__ax] * __dims[__ax];
                            for (let __blk = 0; __blk < __ta.length; __blk += __blockSpan) {
                                for (let __j = 0; __j < __outer; __j++) {
                                    const a = __ta[__blk + __base + __j];
                                    const b = __da[__blk + __base + __j];
                                    sa += a * a; sb += b * b; sab += a * b;
                                }
                            }
                            return (sa > 0 && sb > 0) ? sab / Math.sqrt(sa * sb) : 1;
                        };
                        let __min = 1, __badPost = 0, __badPre = 0, __firstBad = -1, __run = 0;
                        for (let __idx = 0; __idx < seqLen; __idx++) {
                            const __c = __cosAt(__idx);
                            if (__c < __min) __min = __c;
                            if (__idx < 2048) { if (__c < 0.999) __badPre++; }
                            else { if (__c < 0.999) __badPost++; }
                            if (__c < 0.999) { __run++; if (__firstBad < 0 && __run >= 4) __firstBad = __idx - __run + 1; }
                            else __run = 0;
                        }
                        console.log(`[Probe] ${__name} dims=${JSON.stringify(__dims)} axis=${__ax} firstBad=${__firstBad} minCos=${__min.toFixed(6)} badPre2048=${__badPre} badPost2048=${__badPost}/${Math.max(0, seqLen - 2048)}`);
                    }
                }
                for (const k of Object.keys(__pRes)) { try { disposeTensor(__pRes[k]); } catch (_) {} }
            } catch (e) {
                console.warn('[Probe] failed:', (e.message || '').split('\n')[0]);
                sessions.diffStep.__diagPeer = null;
            }
        }
        disposeTensor(condPredRaw);

        // Slice cond target segment (skip prompt prefix). The target frames
        // are contiguous in the model output — one memcpy instead of a nested
        // per-element loop. Reuse the loop-level buffer when provided.
        const condPred = reuseBufs ? reuseBufs.condPredBuf : new Float32Array(targetLen);
        condPred.set(condPredFull.subarray(
            ptFrameCount * MEL_DIM,
            (ptFrameCount + totalFrames) * MEL_DIM));

        // === Uncond branch: xt = xtData (target only), cond = zeros, mask = ones for target ===
        //
        // 跨步复用（reuseBufs 由 runDiffusionLoop 传入）：原本每步新建这三张张量，
        // 分配量 ≈ seqLen*MEL_DIM*4 + seqLen*COND_DIM*4 字节（典型 ~6.5MB/步 × 32 步），
        // 全部交给 GC/finalizer 回收。这里改为首次创建、之后只覆写内容。
        //
        // 注意三张张量的语义不同，不能一律「创建一次就不管」：
        //   · uncondXtData 是**当前采样状态**（每步的 xt 都不同）→ 复用分配，
        //     但每步都必须 .set() 重新写入；
        //   · uncondCondData（全零）与 uncondMaskData（target 段置 1）只依赖
        //     totalFrames/seqLen，在一次 runDiffusionLoop 内恒定 → 首次写入后不再改写。
        let uncondXtData, uncondXtTensor, uncondCondTensor, uncondMaskTensor;
        if (reuseBufs && reuseBufs.uncondXtTensor) {
            uncondXtData = reuseBufs.uncondXtData;
            uncondXtTensor = reuseBufs.uncondXtTensor;
            uncondCondTensor = reuseBufs.uncondCondTensor;
            uncondMaskTensor = reuseBufs.uncondMaskTensor;
        } else {
            uncondXtData = new Float32Array(seqLen * MEL_DIM);
            // Uncond cond = zeros, mask = ones for target only
            const uncondCondData = new Float32Array(seqLen * COND_DIM); // zeros
            const uncondMaskData = new Float32Array(seqLen); // zeros
            for (let i = 0; i < totalFrames; i++) uncondMaskData[i] = 1;
            uncondXtTensor = createFloatTensor(floatType, uncondXtData, [1, seqLen, MEL_DIM]);
            uncondCondTensor = createFloatTensor(floatType, uncondCondData, [1, seqLen, COND_DIM]);
            uncondMaskTensor = _createMaskTensor(io, floatType, uncondMaskData, [1, seqLen]);
            if (reuseBufs) {
                reuseBufs.uncondXtData = uncondXtData;
                reuseBufs.uncondXtTensor = uncondXtTensor;
                reuseBufs.uncondCondTensor = uncondCondTensor;
                reuseBufs.uncondMaskTensor = uncondMaskTensor;
            }
        }
        // Place target xt at position 0 (no prompt prefix) — 每步覆写（采样状态在变）。
        // 尾部 padding 区（totalFrames..seqLen）保持首次分配时的 0，与原先每步新建一致。
        uncondXtData.set(xtData.subarray(0, totalFrames * MEL_DIM));
        if (floatType === 'float16') {
            batchFloat32ToFloat16(uncondXtData, uncondXtTensor.data, uncondXtData.length);
        } else {
            uncondXtTensor.data.set(uncondXtData);
        }

        // Reuse tTensor (same t value), just ensure t buffer has correct value
        // (already set above for cond branch; t is the same for uncond)

        const uncondResults = await sessions.diffStep.run({
            [io.xtInput]: uncondXtTensor,
            [io.tInput]: tTensor,
            [io.condInput]: uncondCondTensor,
            [io.maskInput]: uncondMaskTensor,
        });
        const uncondPredRaw = uncondResults[io.outName];
        // P6: uncond 写在 scratch 的后半段（偏移 _condLen），避免覆盖 cond 结果。
        const _uncondLen = uncondPredRaw.data.length;
        const uncondPredFull = (_scratch && _scratch.length >= _condLen + _uncondLen)
            ? outputToFloat32Into(uncondPredRaw, _scratch.subarray(_condLen, _condLen + _uncondLen))
            : outputToFloat32(uncondPredRaw);
        disposeTensor(uncondPredRaw);
        // uncond 三张输入张量现在跨步复用，不能在步内 dispose ——
        // 由 runDiffusionLoop 的 _disposeAllTensors 在循环结束时统一释放。

        // Slice uncond target segment (starts at position 0, no prompt
        // offset) — contiguous, single memcpy.
        const uncondPred = reuseBufs ? reuseBufs.uncondPredBuf : new Float32Array(targetLen);
        uncondPred.set(uncondPredFull.subarray(0, totalFrames * MEL_DIM));

        return { condPred, uncondPred };
    }

    /**
     * Run the full diffusion sampling loop
     *
     * Task 1 (batch merge): when cfgStrength > 0, cond + uncond are merged
     *   into a single [2, seqLen, MEL_DIM] batched session.run call (was 2
     *   separate calls). Aligns DML path with webnn/diffusion.js.
     * Task 6 (tensor reuse): xtInputTensor / tTensor / cfgXtTensor / cfgTTensor
     *   are pre-allocated once before the loop and their .data buffers are
     *   rewritten each step (no per-step `new ort.Tensor`).
     * Task 7 (Welford): combine uses single-pass Welford online variance
     *   instead of three-pass sum/Var/rescale.
     *
     * @param {string} [samplerName='euler'] - 求解器名称，见 samplers/index.js（默认 DEFAULT_SOLVER）
     */
    async runDiffusionLoop(sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, onProgress, progressStart, progressRange, useStaticShapes = false, samplerName = DEFAULT_SOLVER, cfgScheduleOpts = null, dynamicThresholdOpts = null, abortSignal = null, suppressDoneLog = false, progressCap = 90, diagTag = '') {
        const _diffT0 = performance.now();
        const floatType = isFP16 ? 'float16' : 'float32';
        const totalFramesWithPrompt = ptFrameCount + totalFrames;
        const seqLen = useStaticShapes ? NPU_STATIC_SEQ_LEN : totalFramesWithPrompt;
        // ---- Q-Drift：启用即强制锁定采样合约（Euler @ 32 / CFG 3.0 / rescale 0.7）----
        // 校正因子 c 只在特定 σ 网格与速度场定义下有效；换步数、换求解器或叠加
        // CFG 调度/动态阈值都会让 c 落到错误的分布上，而 |c| 极小导致听感无法察觉
        // （静默降级）。所以这里直接覆盖参数并把被覆盖项打进日志。
        const _qd = resolveQDrift({
            enabled: this._qdriftEnabled,
            isFP16,
            diffStepPrecision: this._diffStepPrecision,
            samplerName, totalSteps, cfgStrength, cfgRescale,
            cfgScheduleOpts, dynamicThresholdOpts,
            diffStepEp: this._diffStepEp,
        });
        if (_qd.active) {
            samplerName = _qd.params.samplerName;
            totalSteps = _qd.params.totalSteps;
            cfgStrength = _qd.params.cfgStrength;
            cfgRescale = _qd.params.cfgRescale;
            cfgScheduleOpts = _qd.params.cfgScheduleOpts;
            dynamicThresholdOpts = _qd.params.dynamicThresholdOpts;
            console.log(`[Q-Drift] enabled (${_qd.precision}, ${_qd.correction.length} channel factors). Forced lock: ${_qd.notes.join('; ')}`);
        }
        const qdriftCtx = buildQDriftCtx(_qd.active, _qd.correction);
        // useCfg 必须在 Q-Drift 覆盖 cfgStrength 之后再判定：若用户原本关闭了 CFG，
        // 合约仍要求 CFG=3.0，必须走 cond+uncond 双分支，否则速度场定义不一致。
        const useCfg = cfgStrength > 0;

        // Task 1: cond + uncond batched into a single [2, seqLen, MEL_DIM] call.
        // No-CFG path uses batch=1 (cond only).
        const diffBatch = useCfg ? 2 : 1;
        const diagnosticMode = _readDiagnosticMode();
        // 解析 diff_step 会话的输入/输出名与 mask 元素类型（legacy 与 QDIT 兼容）
        const io = _resolveDiffStepIO(sessions.diffStep);

        // Pre-check: if the model's xt_input batch dimension is fixed to 1 (all
        // current diff_step exports have batch=1), skip batch merge entirely to
        // avoid a guaranteed-to-fail first step. The model metadata shape is
        // [1, "seq_len", MEL_DIM] — batch dim = shape[0].
        let batchMergeDisabled = false;
        if (useCfg && sessions.diffStep) {
            try {
                const inputMeta = sessions.diffStep.inputMetadata;
                if (Array.isArray(inputMeta)) {
                    const xtMeta = inputMeta.find(m => m.name === io.xtInput);
                    if (xtMeta) {
                        const shape = xtMeta.shape || xtMeta.dims;
                        if (shape && shape[0] === 1) {
                            batchMergeDisabled = true;
                            if (!_fixedBatchCfgLoggedSessions.has(sessions.diffStep)) {
                                _fixedBatchCfgLoggedSessions.add(sessions.diffStep);
                                console.log('[Diffusion][CFG] mode=separate reason=fixed-batch-1');
                            }
                        }
                    }
                }
            } catch (_) { /* metadata read failure — let runtime fallback handle it */ }
        }

        // 诊断：输出 diffStep session 的输入元数据（gated by diagnosticMode）
        if (diagnosticMode && sessions.diffStep) {
            try {
                const inputMeta = sessions.diffStep.inputMetadata;
                console.log('[DiffusionDiag] diffStep input metadata:');
                if (Array.isArray(inputMeta)) {
                    for (const meta of inputMeta) {
                        console.log(`  ${meta.name}: type=${meta.type}, dims=${JSON.stringify(meta.shape || meta.dims)}`);
                    }
                } else {
                    for (const [name, meta] of Object.entries(inputMeta)) {
                        console.log(`  ${name}: type=${meta.type}, dims=${JSON.stringify(meta.dims)}`);
                    }
                }
                console.log(`[DiffusionDiag] isFP16=${isFP16}, floatType=${floatType}`);
            } catch (e) {
                console.log('[DiffusionDiag] Failed to read diffStep inputMetadata:', e.message);
            }
        }

        const padFloat = (src, len) => {
            if (src.length === len) return src;
            if (src.length > len) return src.subarray(0, len);
            const padded = new Float32Array(len);
            padded.set(src);
            return padded;
        };

        // 条件分支 mask：所有 prompt+target 帧均有效
        const frameMask = new Float32Array(seqLen).fill(0);
        for (let i = 0; i < totalFramesWithPrompt; i++) frameMask[i] = 1;

        const condPadded = useStaticShapes ? padFloat(combinedCond, seqLen * COND_DIM) : combinedCond;
        const condMaskPadded = useStaticShapes ? padFloat(frameMask, seqLen) : frameMask;

        // cond 分支输入 buffer：[ptMelData | xtData]，prompt 段在循环外拷贝一次
        const xtInputBuf = new Float32Array(totalFramesWithPrompt * MEL_DIM);
        xtInputBuf.set(ptMelData, 0);

        // ===== Task 6: pre-allocate per-step tensors once, reuse .data =====
        // No-CFG (batch=1) path tensors
        const condTensorConst = createFloatTensor(floatType, condPadded, [1, seqLen, COND_DIM]);
        const condMaskTensorConst = _createMaskTensor(io, floatType, condMaskPadded, [1, seqLen]);
        let xtInputTensor, tTensorBuf, tTensor;
        if (floatType === 'float16') {
            xtInputTensor = new ort.Tensor('float16', new Uint16Array(seqLen * MEL_DIM), [1, seqLen, MEL_DIM]);
            tTensorBuf = new Uint16Array(1);
            tTensor = new ort.Tensor('float16', tTensorBuf, [1]);
        } else {
            xtInputTensor = new ort.Tensor('float32', new Float32Array(seqLen * MEL_DIM), [1, seqLen, MEL_DIM]);
            tTensorBuf = new Float32Array(1);
            tTensor = new ort.Tensor('float32', tTensorBuf, [1]);
        }

        // ===== Task 1: CFG batch tensors (only when useCfg) =====
        // Row 0 = cond (full xt incl. prompt, cond=combinedCond, mask all ones for prompt+target)
        // Row 1 = uncond (target xt at position 0..totalFrames-1, padding zeros,
        //                  cond=zeros, mask ones for target only zeros for padding)
        // Aligns with webnn/diffusion.js lines 60-101 (DML path previously used
        // a target-only uncond seqLen which is now folded into the batch).
        let cfgXtTensor = null, cfgTTensor = null, cfgTBuf = null;
        let cfgCondTensor = null, cfgMaskTensor = null;
        let cfgBatchBuf = null, cfgPredBuf = null;
        if (useCfg) {
            cfgBatchBuf = new Float32Array(diffBatch * seqLen * MEL_DIM);
            cfgPredBuf = new Float32Array(totalFrames * MEL_DIM);
            const cfgCondBuf = new Float32Array(diffBatch * seqLen * COND_DIM);
            const cfgMaskBuf = new Float32Array(diffBatch * seqLen);
            // Row 0 (cond): combinedCond + mask all ones for prompt+target
            cfgCondBuf.set(condPadded, 0);
            cfgMaskBuf.fill(1, 0, totalFramesWithPrompt);
            // Row 1 (uncond): cond zeros (already zero), mask ones for target only
            cfgMaskBuf.fill(1, seqLen, seqLen + totalFrames);
            // (positions seqLen+totalFrames .. 2*seqLen-1 remain 0, padding)

            cfgCondTensor = createFloatTensor(floatType, cfgCondBuf, [diffBatch, seqLen, COND_DIM]);
            cfgMaskTensor = _createMaskTensor(io, floatType, cfgMaskBuf, [diffBatch, seqLen]);

            if (floatType === 'float16') {
                cfgXtTensor = new ort.Tensor('float16', new Uint16Array(diffBatch * seqLen * MEL_DIM), [diffBatch, seqLen, MEL_DIM]);
                cfgTBuf = new Uint16Array(diffBatch);
                cfgTTensor = new ort.Tensor('float16', cfgTBuf, [diffBatch]);
            } else {
                cfgXtTensor = new ort.Tensor('float32', cfgBatchBuf, [diffBatch, seqLen, MEL_DIM]);
                cfgTBuf = new Float32Array(diffBatch);
                cfgTTensor = new ort.Tensor('float32', cfgTBuf, [diffBatch]);
            }
        }

        const _disposeAllTensors = () => {
            disposeTensor(condTensorConst);
            disposeTensor(condMaskTensorConst);
            disposeTensor(xtInputTensor);
            disposeTensor(tTensor);
            if (cfgXtTensor) disposeTensor(cfgXtTensor);
            if (cfgTTensor) disposeTensor(cfgTTensor);
            if (cfgCondTensor) disposeTensor(cfgCondTensor);
            if (cfgMaskTensor) disposeTensor(cfgMaskTensor);
            // _evalDiffStepSeparate（CFG 分离分支，batch=1 回退路径）的 uncond 输入张量
            // 挂在 buffers 上跨步复用，必须在这里释放，否则每次 runDiffusionLoop 泄漏 3 张。
            if (buffers.uncondXtTensor) disposeTensor(buffers.uncondXtTensor);
            if (buffers.uncondCondTensor) disposeTensor(buffers.uncondCondTensor);
            if (buffers.uncondMaskTensor) disposeTensor(buffers.uncondMaskTensor);
        };

        const progressPerStep = progressRange / totalSteps;

        // ===== 求解器抽象 =====
        // evalDiffStep(t, xtOverride?): 执行 cond + (可选)uncond 推理，返回独立副本
        // combine(condPred, uncondPred): CFG + Rescale 合并，写入 vBuf（复用），返回 vBuf 引用
        // sampler.step 将 delta 写入 deltaBuf（复用），调用方累加到 xt.data
        // 注：每次 runDiffusionLoop 新建 sampler 实例。Extrapolated Euler 的跨步 v_prev
        // 缓存在 chunk 边界会丢失（分块路径每 chunk 新建），退化为局部 Euler，不影响正确性。
        const sampler = createSampler(samplerName);

        // 预分配复用缓冲区（跨步复用，0 per-step 分配）
        const targetLen = totalFrames * MEL_DIM;
        const buffers = {
            vBuf: new Float32Array(targetLen),     // combine 输出
            deltaBuf: new Float32Array(targetLen),  // sampler delta 输出
            v1Buf: new Float32Array(targetLen),     // Heun 保存 v1
            xPredBuf: new Float32Array(targetLen),  // Heun 预测状态
            // evalDiffStep 的切片输出：combine 同步消费后即可复用
            // （所有 sampler 都不保留 condPred/uncondPred 引用），
            // 替代原先每步 2 次 new Float32Array(targetLen)。
            condPredBuf: new Float32Array(targetLen),
            uncondPredBuf: new Float32Array(targetLen),
            // P1-3：模型输出落地缓冲。CFG batch 路径一次输出 [2, seqLen, MEL_DIM]，
            // 按这个上界分配一次，之后每步复用（原来是每步 new Float32Array 1~2MB）。
            predScratchBuf: new Float32Array(2 * seqLen * MEL_DIM),
        };

        // evalDiffStep: 执行 cond + (可选)uncond 推理，返回 {condPred, uncondPred}
        // xtOverride 可选：用于多步评估求解器（如 Heun）的预测子步骤，覆盖默认 xt.data
        //
        // Task 1: when useCfg, cond + uncond are merged into a single
        // [2, seqLen, MEL_DIM] batched session.run call (halves NFE session
        // calls). When !useCfg, batch=1 cond-only path is used.
        // Fallback: if the model rejects batch>1 (invalid dimensions), falls
        // back to two separate batch=1 calls for all subsequent steps.
        const evalDiffStep = async (t, xtOverride) => {
            const xtData = xtOverride || xt.data;
            // cond 分支：xtInputBuf = [ptMelData | xtData]
            xtInputBuf.set(xtData, ptFrameCount * MEL_DIM);

            if (useCfg) {
                // === Fallback path: separate cond/uncond calls (batch=1) ===
                // Used when the model rejects batch>1 (e.g. static-shape _dml.onnx
                // with batch dim fixed to 1). Each call is [1, seqLen, MEL_DIM].
                if (batchMergeDisabled) {
                    return await this._evalDiffStepSeparate(
                        sessions, xtInputBuf, xtData, t, floatType,
                        xtInputTensor, tTensorBuf, tTensor,
                        condTensorConst, condMaskTensorConst,
                        ptFrameCount, totalFrames, seqLen, targetLen, buffers);
                }

                // === Task 1: CFG batched call ===
                // Fill cfgBatchBuf: row 0 = xtInputBuf (prompt+target), row 1 = target xt at pos 0.
                // 无需每步 fill(0) 清零整个 2×seqLen×128：cfgBatchBuf 在循环外分配时
                // 即为零，padding 区（row0 的 totalFramesWithPrompt 之后、row1 的
                // totalFrames 之后）从不被写入，始终保持零；每步只覆盖有效帧。
                cfgBatchBuf.set(xtInputBuf, 0);  // row 0: full xt (prompt + target)
                const row1Off = seqLen * MEL_DIM;
                cfgBatchBuf.set(xtData.subarray(0, totalFrames * MEL_DIM), row1Off);
                // Write t into pre-allocated t buffer
                if (floatType === 'float16') {
                    batchFloat32ToFloat16(cfgBatchBuf, cfgXtTensor.data, cfgBatchBuf.length);
                    cfgTBuf[0] = float32ToFloat16(t);
                    cfgTBuf[1] = float32ToFloat16(t);
                } else {
                    // FP32: cfgXtTensor.data aliases cfgBatchBuf (same buffer);
                    // tBuf is Float32Array, just fill.
                    cfgTBuf[0] = t;
                    cfgTBuf[1] = t;
                }

                let batchResults;
                try {
                    batchResults = await sessions.diffStep.run({
                        [io.xtInput]: cfgXtTensor,
                        [io.tInput]: cfgTTensor,
                        [io.condInput]: cfgCondTensor,
                        [io.maskInput]: cfgMaskTensor,
                    });
                } catch (err) {
                    // Model rejects batch>1 (e.g. static-shape variant with batch dim = 1).
                    // Fall back to separate cond/uncond calls for this and all future steps.
                    if (err.message && err.message.includes('invalid dimensions')) {
                        if (!_fixedBatchCfgLoggedSessions.has(sessions.diffStep)) {
                            _fixedBatchCfgLoggedSessions.add(sessions.diffStep);
                            console.warn(`[Diffusion][CFG] mode=separate reason=batch-rejected error=${err.message.split('\n')[0]}`);
                        }
                        batchMergeDisabled = true;
                        return await this._evalDiffStepSeparate(
                            sessions, xtInputBuf, xtData, t, floatType,
                            xtInputTensor, tTensorBuf, tTensor,
                            condTensorConst, condMaskTensorConst,
                            ptFrameCount, totalFrames, seqLen, targetLen, buffers);
                    }
                    throw err;
                }
                const batchPredRaw = batchResults[io.outName];
                // P1-3：写进跨步复用的 predScratchBuf，本步读完立刻切片搬走，不保留引用
                const batchPred = outputToFloat32Into(batchPredRaw, buffers.predScratchBuf);
                disposeTensor(batchPredRaw);

                // Split batchPred [diffBatch, seqLen, MEL_DIM] into cond + uncond target slices.
                // Row 0 (cond): target at positions ptFrameCount..ptFrameCount+totalFrames-1
                // Row 1 (uncond): target at positions 0..totalFrames-1 (no prompt offset)
                // 两段在输出中各自连续，整块 memcpy 即可，写入跨步复用缓冲区。
                const condPred = buffers.condPredBuf;
                const uncondPred = buffers.uncondPredBuf;
                condPred.set(batchPred.subarray(
                    ptFrameCount * MEL_DIM,
                    (ptFrameCount + totalFrames) * MEL_DIM));
                uncondPred.set(batchPred.subarray(
                    row1Off,
                    row1Off + totalFrames * MEL_DIM));
                return { condPred, uncondPred };
            }

            // === No-CFG: batch=1 cond-only call (Task 6 pre-allocated tensors) ===
            if (floatType === 'float16') {
                batchFloat32ToFloat16(xtInputBuf, xtInputTensor.data, xtInputBuf.length);
                tTensorBuf[0] = float32ToFloat16(t);
            } else {
                // FP32: xtInputTensor.data is a fresh Float32Array buffer; copy xtInputBuf in
                xtInputTensor.data.set(xtInputBuf);
                tTensorBuf[0] = t;
            }

            let results;
            try {
                results = await sessions.diffStep.run({
                    [io.xtInput]: xtInputTensor,
                    [io.tInput]: tTensor,
                    [io.condInput]: condTensorConst,
                    [io.maskInput]: condMaskTensorConst,
                });
            } catch (err) {
                throw err;
            }
            const predRaw = results[io.outName];
            // P1-3：同上，复用 predScratchBuf（本步内消费完）
            const pred = outputToFloat32Into(predRaw, buffers.predScratchBuf);
            disposeTensor(predRaw);

            // Slice target segment (skip prompt prefix) — target frames are
            // contiguous in the output; one memcpy into the reused buffer.
            const condPred = buffers.condPredBuf;
            condPred.set(pred.subarray(
                ptFrameCount * MEL_DIM,
                (ptFrameCount + totalFrames) * MEL_DIM));
            return { condPred, uncondPred: null };
        };

        // combine: CFG + Rescale 合并，写入 vBuf（复用），返回 vBuf 引用
        // 无 CFG 时直接拷贝 cond 分支 target 段到 vBuf。
        // 有 CFG 时使用 single-pass Welford online variance（Task 7）：
        //   Pass 1: 计算 cfgVal → cfgPredBuf，同时 Welford 累加 posMean/posM2 + cfgAdjMean/cfgAdjM2
        //   Pass 2: 用 Welford 最终值算 std/rescale，写入 vBuf
        // 数值与原 three-pass 实现在 1e-7 内一致（Bessel 校正 N-1 分母）。
        //
        // Task 11: 当 cfgScheduleOpts 提供（非 null）时，按 currentStep 调用
        // resolveCfgAtStep 取有效 CFG 值替代固定 cfgStrength。constant 模式
        // 直接返回 cfgStrength（字节级一致，无浮点误差）；linear/cosine/custom
        // 按 step 动态调整。cfgScheduleOpts 为 null 时行为与改造前完全一致。
        let currentStep = 0;
        const combine = (condPred, uncondPred, stepOverride, totalStepsOverride) => {
            const v = buffers.vBuf;
            if (!useCfg) {
                // 无 CFG：condPred 已是 target 段（evalDiffStep 切片过），直接拷贝
                v.set(condPred);
                return v;
            }
            // Task 11: resolve effective CFG for this step (constant = cfgStrength, byte-identical)
            // M3: allow step/totalSteps override so SDEdit repair steps use the
            // repair loop's step index instead of the stale main-loop currentStep.
            const effStep = stepOverride != null ? stepOverride : currentStep;
            const effTotal = totalStepsOverride != null ? totalStepsOverride : totalSteps;
            const effectiveCfg = cfgScheduleOpts
                ? resolveCfgAtStep({ ...cfgScheduleOpts, cfgStrength, step: effStep, totalSteps: effTotal })
                : cfgStrength;
            // Pass 1: cfgVal → cfgPredBuf, Welford accumulate posMean/posM2 + cfgAdjMean/cfgAdjM2
            let posMean = 0, posM2 = 0;
            let cfgAdjMean = 0, cfgAdjM2 = 0;
            let n = 0;
            for (let i = 0; i < targetLen; i++) {
                const condVal = condPred[i];
                const uncondVal = uncondPred[i];
                const cfgVal = condVal + effectiveCfg * (condVal - uncondVal);
                cfgPredBuf[i] = cfgVal;
                n++;
                // Welford for posMean/posM2 (on condVal)
                const posDelta = condVal - posMean;
                posMean += posDelta / n;
                posM2 += posDelta * (condVal - posMean);
                // Welford for cfgAdjMean/cfgAdjM2 (on cfgVal)
                const cfgDelta = cfgVal - cfgAdjMean;
                cfgAdjMean += cfgDelta / n;
                cfgAdjM2 += cfgDelta * (cfgVal - cfgAdjMean);
            }
            // Dynamic thresholding (Imagen, arXiv:2205.11487): clip extreme CFG values
            // per-frame before rescale. Prevents over-exposure artifacts from
            // large cond-uncond divergence at high CFG strengths.
            // NOTE: Welford cfgAdjM2 above was accumulated on pre-threshold cfgVal,
            // so cfgAdjStd is slightly inflated. This makes rescale conservative
            // (under-amplification), which is safer than over-amplification.
            if (dynamicThresholdOpts && dynamicThresholdOpts.percentile > 0) {
                applyDynamicThreshold(cfgPredBuf, targetLen, MEL_DIM, dynamicThresholdOpts.percentile);
            }
            // Pass 2: std/rescale + write vBuf
            // Bessel 校正（N-1 分母），对齐 PyTorch torch.std() 与原 two-pass 实现
            const posStd = Math.sqrt(Math.max(0, posM2) / Math.max(1, n - 1));
            const cfgAdjStd = Math.sqrt(Math.max(0, cfgAdjM2) / Math.max(1, n - 1));
            const rescale = posStd / (cfgAdjStd + 1e-8);
            // 精确恒等：v = cfgVal * (cfgRescale*rescale + 1 - cfgRescale)。
            // cfgRescale===0（关闭 rescale）或 rescale===1（两分布标准差相同）
            // 时 v≡cfgVal，直接整块拷贝，省掉第二遍 targetLen 次写入。
            if (cfgRescale === 0 || rescale === 1) {
                v.set(cfgPredBuf);
                return v;
            }
            const blendA = cfgRescale * rescale;
            const blendB = 1 - cfgRescale;
            for (let i = 0; i < targetLen; i++) {
                const cfgVal = cfgPredBuf[i];
                v[i] = blendA * cfgVal + blendB * cfgVal;
            }
            return v;
        };

        try {
            let totalNFE = 0;
            for (let step = 0; step < totalSteps; step++) {
                // 协作式取消检查点：每步推理前检查，因 session.run 是异步的，
                // 事件循环能在 await 期间处理 cancel 消息，这里即可及时抛出。
                throwIfCancelled(abortSignal);
                currentStep = step;
                crashLog.stepThrottled('diff.step', 'diff.step', { step, totalSteps, nfe: totalNFE, frames: xt.data.length }, 120);
                const { nfe } = await sampler.step({
                    evalDiffStep, combine, step, totalSteps,
                    xtData: xt.data, buffers, qdrift: qdriftCtx,
                });
                totalNFE += nfe;
                // 累加 deltaBuf 到 xt.data
                const delta = buffers.deltaBuf;
                for (let i = 0; i < delta.length; i++) {
                    xt.data[i] += delta[i];
                }

                // NaN/Inf 早停：一旦某一步产出非有限值，后续所有步都会在 NaN 上
                // 继续积分，最终整段 mel 全废。原实现只在 32 步全跑完后统计一次
                // （见下方 summarizeXt），只打一行日志就继续把 NaN 送进 vocoder，
                // 用户拿到的是坏音频或一句 "Vocoder input mel is non-finite"，
                // 且无法知道是第几步、哪个 EP、多长序列坏掉的。
                // 这里在每步累加后立即扫描（early-exit，命中即停），抛出带 step /
                // ep / seqLen 的结构化错误，并顺手把该模型拉黑到 DML/CPU，
                // 使用户重试一次就换到能跑的后端。
                {
                    const badIndex = findNonFiniteIndex(xt.data);
                    if (badIndex >= 0) {
                        const badVal = xt.data[badIndex];
                        this.lastXtStats = {
                            invalid: 1,
                            nan: badVal !== badVal ? 1 : 0,
                            inf: badVal === badVal ? 1 : 0,
                        };
                        this._blacklistDiffStepOnVendorEp(
                            sessions,
                            `step ${step + 1}/${totalSteps} non-finite xt (index=${badIndex})`,
                        );
                        const nanErr = new Error(
                            `${diagTag}diffusion produced non-finite xt at step ${step + 1}/${totalSteps} `
                            + `(ep=${this._diffStepEp || 'unknown'}, seqLen=${seqLen}, frames=${totalFrames}, `
                            + `ptFrameCount=${ptFrameCount}, firstIndex=${badIndex})`
                        );
                        nanErr.code = 'DIFFUSION_STEP_NAN';
                        nanErr.step = step;
                        nanErr.totalSteps = totalSteps;
                        nanErr.firstIndex = badIndex;
                        throw nanErr;
                    }
                }

                const currentProgress = progressStart + (step + 1) * progressPerStep;
                onProgress(Math.min(Math.round(currentProgress), progressCap));
                // GPU 排空：此处仅 setImmediate 让出事件循环一轮，不做墙钟等待
                // （每 8 步与长片段每步都走同一 setImmediate）。
                if (step % 8 === 7) {
                    await new Promise(r => setImmediate(r));
                } else if (totalFrames > 256) {
                    // 长片段每步 yield：combine 的全数组遍历（256k+ 迭代）
                    // 会阻塞主线程，需要 setImmediate yield。
                    await new Promise(r => setImmediate(r));
                }
            }
            // Task 17: SDEdit local repair (default false via settings). When
            // enabled, detect mel frames with NaN or energy > median × 5 and
            // re-denoise those regions with shallow noise (t=0.3) + 5 STORK-2
            // steps, blending repaired frames with original via Hann crossfade.
            // When disabled (default), this is a no-op (zero overhead).
            // Q-Drift 启用时跳过：修复循环会重新注入噪声并重采样局部区域，
            // 破坏校正所依赖的速度场分布假设。
            if (_readSDEditRepair() && !qdriftCtx.active) {
                await this._sdeditRepair({
                    sessions, xt, totalFrames, ptMelData, ptFrameCount,
                    combinedCond, cfgStrength, cfgRescale, isFP16, useStaticShapes,
                    evalDiffStep, combine, buffers, diagnosticMode,
                });
            }
            // 诊断：检测扩散输出是否包含 NaN/Inf + 统计输出分布（gated by diagnosticMode）
            // NaN/Inf 致命错误 console.error 始终输出（always-on），不受 diagnosticMode 影响。
            {
                const stats = summarizeXt(xt.data);
                this.lastXtStats = stats;
                if (diagnosticMode) {
                    console.log(`${diagTag}[DiffusionDiag] OUTPUT xt: frames=${totalFrames}, ${formatXtStats(stats)}, nfe=${totalNFE}`);
                }
                if (stats.invalid > 0) {
                    // 原实现打印 `Inf=${xtInf - xtNaN}`：xtInf 只计真正的 Infinity，
                    // 全 NaN 时会输出负数（如 Inf=-70144），误导排查。统一走 formatXtStats。
                    console.error(`${diagTag}[DiffusionDiag] DIFFUSION OUTPUT HAS NaN/Inf! ${formatXtStats(stats)}, frames=${totalFrames}, ep=${this._diffStepEp || 'unknown'}, seqLen=${seqLen}, ptFrameCount=${ptFrameCount}`);

                    // diff_step 跑在 vendor EP（TRT-RTX）上时，同一批输入形状会稳定
                    // 产出非法值（引擎 profile 不匹配/编译缺陷）。把该模型拉黑：
                    // 之后重建会话会直接落到 DML/CPU，而不是再次得到同样的 NaN。
                    // 拉黑只影响"下一次重建"，当前会话仍会被本轮用完，因此同时置
                    // _diffStepBlacklisted，供静态分段/多流式立即停止后续窗口。
                    this._blacklistDiffStepOnVendorEp(sessions,
                        `diffusion produced NaN=${stats.nan} Inf=${stats.inf} frames=${totalFrames}`);

                    // Dump ORT native debug logs from stderr capture
                    if (typeof globalThis._flushOrtDebugLogs === 'function') {
                        globalThis._flushOrtDebugLogs();
                    }
                }
            }
        } finally {
            // Task 6: dispose all pre-allocated tensors on exit (success or exception)
            _disposeAllTensors();
            const _elapsed = performance.now() - _diffT0;
            const _audioSec = totalFrames * HOP_SIZE / SAMPLE_RATE;
            const _rtf = _audioSec / (_elapsed / 1000);
            if (!suppressDoneLog || diagnosticMode) {
                console.log(`[Diffusion] runDiffusionLoop done: frames=${totalFrames}, steps=${totalSteps}, sampler=${samplerName}, ${_elapsed.toFixed(0)}ms, ${_rtf.toFixed(2)}x RTF, ${(totalFrames / (_elapsed/1000)).toFixed(0)} frames/s, isFP16=${isFP16}`);
            }
        }
    }

    /**
     * 当扩散输出非法值且 diff_step 运行在 Windows ML vendor EP（TensorRT-RTX）上时，
     * 把该模型加入运行期黑名单。后续会话创建会跳过 vendor EP，改走 DML/CPU，
     * 避免用户重复触发同一个坏引擎（表现为"每次合成都是 NaN 音频"）。
     *
     * 诊断性副作用必须永不影响主流程：任何异常都吞掉。
     *
     * @param {Object} sessions
     * @param {string} reason
     * @private
     */
    _blacklistDiffStepOnVendorEp(sessions, reason) {
        try {
            const ds = sessions && sessions.diffStep;
            // 无论会话是否为 WinML 包装，本轮输出已经不可用：打标记让调用方
            // 立即停止继续用同一会话跑后续窗口，而不是把 NaN 一窗窗传下去。
            this._diffStepBlacklisted = true;
            if (ds) ds.__invalidOutput = true;
            // WinMLSession 标记 provider='windowsml'；ORT 原生会话没有该字段
            if (!ds || ds.provider !== 'windowsml' || !ds.modelPath) return false;
            const { reportRuntimeFailure } = require('../winml/winmlProvider');
            return reportRuntimeFailure(ds.modelPath, reason);
        } catch (_) {
            return false;
        }
    }

    /**
     * 本会话是否已产出过非有限值。
     *
     * 供静态分段 / 多流式在开新窗口前检查：一旦某个窗口坏了，后面的窗口
     * 只会拿到同样的坏引擎、同样的 NaN，继续拼下去没有意义。此前只写标志
     * 不读，注释里承诺的"立即停止后续窗口"实际没有实现。
     */
    isDiffStepBlacklisted() {
        return this._diffStepBlacklisted === true;
    }

    /**
     * 清空"本会话已产出非有限值"标记。每次合成任务入口调用一次：
     * 标志是"这一轮坏了"的语义，不能跨任务继承，否则用户换到 DML 后
     * 第一次分段就会因为上一轮的残留标志被误判为失败。
     */
    resetBlacklist() {
        this._diffStepBlacklisted = false;
    }

    /**
     * Task 17: SDEdit 局部修复。
     *
     * 在 runDiffusionLoop 主循环结束后调用（仅当 settings.enableSDEditRepair=true）。
     * 检测 mel 局部异常帧（NaN/Inf 或帧能量 > 中位数 ×5），对每个异常区间：
     *   1. 保存原始 mel（用于边界交叉淡入淡出）
     *   2. 重噪到模型 t = 0.7（30% 噪声）：xt = 0.3*eps + 0.7*x0
     *   3. 用 STORK-2 求解器把 t 从 0.7 积分到 1.0（5 步）
     *   4. 仅更新异常区间帧，边界用 Hann 窗交叉淡入淡出平滑过渡
     *
     * 时间约定（与 samplers/index.js 一致）：本项目 t=0 是标准高斯噪声、
     * t=1 是干净数据（主循环从 randomNoise() 起积分到 t=1）。因此
     * "30% 噪声"对应 t=0.7，插值是线性的（rectified flow）：
     * xt = (1-t)*eps + t*x0，不走 DDPM/VP 的 sqrt 权重。
     *
     * 复用 runDiffusionLoop 闭包内的 evalDiffStep / combine / buffers，无需重建张量。
     * 默认 false 时此方法不被调用（零开销）。
     *
     * @param {Object} ctx - runDiffusionLoop 内部闭包与参数
     * @private
     */
    async _sdeditRepair(ctx) {
        const { xt, totalFrames, evalDiffStep, combine, buffers, diagnosticMode } = ctx;
        const REPAIR_STEPS = 5;
        // 修复起点（模型 t：0 = 纯噪声，1 = 干净数据）。0.7 ⇒ 30% 噪声的浅修复。
        const REPAIR_DATA_T = 0.7;
        const ENERGY_SPIKE_FACTOR = 5.0;  // frame energy > median × 5 = anomaly
        const CROSSFADE_PAD = 3;          // frames to pad each side for Hann blend

        const xtData = xt.data;
        const targetLen = totalFrames * MEL_DIM;

        // 1. 计算每帧能量，标记 NaN/Inf 帧
        const frameEnergy = new Float32Array(totalFrames);
        for (let f = 0; f < totalFrames; f++) {
            let sum = 0;
            let frameBad = false;
            const base = f * MEL_DIM;
            for (let d = 0; d < MEL_DIM; d++) {
                const v = xtData[base + d];
                if (!Number.isFinite(v)) { frameBad = true; break; }
                sum += v * v;
            }
            frameEnergy[f] = frameBad ? Infinity : sum;
        }

        // 2. 计算中位数能量（排除异常帧）
        const validEnergies = [];
        for (let f = 0; f < totalFrames; f++) {
            if (Number.isFinite(frameEnergy[f])) validEnergies.push(frameEnergy[f]);
        }
        if (validEnergies.length === 0) return; // 全部 NaN，无法修复
        validEnergies.sort((a, b) => a - b);
        const median = validEnergies[Math.floor(validEnergies.length / 2)];

        // 3. 标记异常帧
        const threshold = median * ENERGY_SPIKE_FACTOR;
        const isAnomalous = new Uint8Array(totalFrames);
        let anomalyCount = 0;
        for (let f = 0; f < totalFrames; f++) {
            if (!Number.isFinite(frameEnergy[f]) || frameEnergy[f] > threshold) {
                isAnomalous[f] = 1;
                anomalyCount++;
            }
        }
        if (anomalyCount === 0) return; // 无异常，跳过修复

        if (diagnosticMode) {
            console.log(`[DiffusionDiag] SDEdit repair: ${anomalyCount}/${totalFrames} anomalous frames, median=${median.toFixed(4)}, threshold=${threshold.toFixed(4)}`);
        }

        // 4. 将连续异常帧分组成区间（含 CROSSFADE_PAD 帧边距用于 Hann 混合）
        const regions = [];
        let regionStart = -1;
        for (let f = 0; f <= totalFrames; f++) {
            if (f < totalFrames && isAnomalous[f]) {
                if (regionStart < 0) regionStart = f;
            } else if (regionStart >= 0) {
                const coreEnd = f;
                const paddedStart = Math.max(0, regionStart - CROSSFADE_PAD);
                const paddedEnd = Math.min(totalFrames, coreEnd + CROSSFADE_PAD);
                regions.push({ start: paddedStart, end: paddedEnd, coreStart: regionStart, coreEnd });
                regionStart = -1;
            }
        }
        if (regions.length === 0) return;

        // 5. 对每个区间：保存原始 mel → 加浅噪声 → 5 步 STORK-2 重采样 → Hann 混合
        const originalBuf = new Float32Array(targetLen);

        for (const region of regions) {
            const { start, end, coreStart, coreEnd } = region;

            // 每个区间一个全新的求解器实例：STORK-2 的跨步速度历史（_velPreds）
            // 只在同一条轨迹内有效，复用会把上一区的速度当成前一超步做有限差分，
            // 让第二个区间起就丢掉 bootstrap 且差分方向错位。
            const repairSampler = createSampler('stork2');

            // 保存原始 mel（含边距），用于后续 Hann 混合。
            // NaN/Inf 帧归零保存，否则 Hann 混合时 (1-weight)*NaN = NaN 会传播。
            const regionBytes = (end - start) * MEL_DIM;
            const regionOffset = start * MEL_DIM;
            for (let i = regionOffset; i < regionOffset + regionBytes; i++) {
                originalBuf[i] = Number.isFinite(xtData[i]) ? xtData[i] : 0;
            }

            // 重噪到模型 t = REPAIR_DATA_T：rectified flow 的线性插值
            //   xt = (1 - t)·eps + t·x0        （eps ~ N(0,1)，x0 = 原 mel）
            // t=0.7 ⇒ 0.3·eps + 0.7·x0 = 30% 噪声的浅修复。
            // 旧实现用 DDPM/VP 的 √(1-t)/√t 权重（0.8367·x0 + 0.5477·noise），
            // 与 Flow Matching 的线性路径不符；噪声还是 [-1,1] 均匀分布
            // （方差 1/3），而模型在 t=0 边界期待的是标准高斯。
            // NaN/Inf 帧需先归零（否则 t*NaN = NaN 会传播），用 0 作为 x0 重噪。
            const regionNoise = this.randomNoise(end - start, MEL_DIM).data;
            const noiseShare = 1 - REPAIR_DATA_T;
            for (let i = regionOffset; i < regionOffset + regionBytes; i++) {
                const x0 = Number.isFinite(xtData[i]) ? xtData[i] : 0;
                xtData[i] = noiseShare * regionNoise[i - regionOffset] + REPAIR_DATA_T * x0;
            }

            // 5 步 STORK-2 重采样：仅更新区间内帧。积分区间是 [REPAIR_DATA_T, 1]，
            // 因此不能直接把 step 传 0..4（那样第一次评估的 t=0.1，等于把 30% 噪声
            // 的状态当成"几乎纯噪声"喂给模型，是 OOD）。采样器的 t 映射是
            //   tVal = (step + 0.5) / totalSteps，dt = 1 / totalSteps，
            // 取 totalSteps = REPAIR_STEPS / (1 - REPAIR_DATA_T)（=16.67）、
            // step 起点 = REPAIR_DATA_T * totalSteps（=11.67），则 5 次评估的
            // t = 0.73, 0.79 … 0.97，累计推进正好 0.3，落在 [0.7, 1] 上；
            // step 允许非整数（求解器只用它算 tVal 与 CFG 进度）。
            const repairTotalSteps = REPAIR_STEPS / (1 - REPAIR_DATA_T);
            const repairStepBase = REPAIR_DATA_T * repairTotalSteps;
            for (let k = 0; k < REPAIR_STEPS; k++) {
                const step = repairStepBase + k;
                const repairCombine = (condPred, uncondPred) => combine(condPred, uncondPred, step, repairTotalSteps);
                await repairSampler.step({
                    evalDiffStep, combine: repairCombine, step, totalSteps: repairTotalSteps,
                    xtData: xt.data, buffers,
                });
                const delta = buffers.deltaBuf;
                // 仅对区间内帧累加 delta（区间外帧保持不变）
                for (let f = start; f < end; f++) {
                    const base = f * MEL_DIM;
                    for (let d = 0; d < MEL_DIM; d++) {
                        xtData[base + d] += delta[base + d];
                    }
                }
            }

            // Hann 窗交叉淡入淡出：核心区用修复后值，边距区平滑过渡到原始值
            for (let f = start; f < end; f++) {
                let weight; // 1 = 修复后, 0 = 原始
                if (f >= coreStart && f < coreEnd) {
                    weight = 1.0;
                } else if (f < coreStart) {
                    const t = (f - start) / Math.max(1, coreStart - start);
                    weight = 0.5 * (1 - Math.cos(Math.PI * t));
                } else {
                    const t = (f - coreEnd) / Math.max(1, end - coreEnd);
                    weight = 0.5 * (1 + Math.cos(Math.PI * t));
                }
                const base = f * MEL_DIM;
                for (let d = 0; d < MEL_DIM; d++) {
                    const idx = base + d;
                    xtData[idx] = weight * xtData[idx] + (1 - weight) * originalBuf[idx];
                }
            }
        }

        if (diagnosticMode) {
            let postNaN = 0;
            for (let i = 0; i < targetLen; i++) {
                if (Number.isNaN(xtData[i])) postNaN++;
            }
            console.log(`[DiffusionDiag] SDEdit repair complete: ${regions.length} regions, post-repair NaN=${postNaN}`);
        }
    }

    /**
     * 分块扩散推理：将目标帧分块，每块独立运行完整扩散循环后交叉淡入淡出拼接。
     *
     * 注意力复杂度 O(n²)，分块后总计算量 N×(pt+chunk)² 通常小于 (pt+total)²，
     * 对长片段预览有显著加速；代价是块边界处可能产生轻微伪影（由 overlap 交叉淡入淡出缓解）。
     * 每块均以 prompt mel 为前缀，保证音色/风格上下文一致。
     *
     * 仅用于预览路径（由 _runDiffusionLoop 在 previewDiffStepChunkEnabled 时调用）。
     * useStaticShapes（NPU 固定形状）路径不适用分块（每块仍 pad 到 NPU_STATIC_SEQ_LEN，
     * 无计算量收益），调用方应在该路径下跳过分块。
     *
     * @param {Object} sessions
     * @param {{data: Float32Array, dims: number[]}} xt - 噪声容器，分块结果最终写回 xt.data
     * @param {number} totalFrames - 目标帧数（不含 prompt）
     * @param {Float32Array} ptMelData - prompt mel 数据
     * @param {number} ptFrameCount - prompt 帧数
     * @param {Float32Array} combinedCond - 完整条件向量 (ptFrameCount+totalFrames)*COND_DIM
     * @param {number} totalSteps
     * @param {number} cfgStrength
     * @param {number} cfgRescale
     * @param {boolean} isFP16
     * @param {Function} onProgress
     * @param {number} progressStart
     * @param {number} progressRange
     * @param {boolean} useStaticShapes
     * @param {number} chunkFrames - 分块大小（帧）
     * @param {number} overlapFrames - 分块间重叠（帧）
     * @param {Function} [onChunkMel] - 流式回调：每块完成且 mel 已确定后调用，用于立即运行 vocoder
     *   签名: async ({chunkIndex, frameStart, frameEnd, melData, isLast}) => {}
     *   frameStart/frameEnd 为已确定帧在完整 mel 中的绝对位置；melData 为该段 mel 副本
     */

    /**
     * 计算分块边界与 Hann 窗。
     * 返回 null 表示无需分块（chunkFrames >= totalFrames 或 totalFrames <= 0）。
     *
     * Task 15: 当提供 f0Slope（每帧 F0 斜率数组）时，在安全重叠区
     *   [chunkStart + minBeats, chunkStart + maxBeats]
     * 内选择 |f0Slope[boundary]| 最小的位置作为 chunkEnd，避开 F0 斜率突变处
     * （颤音起止、音符转换）切分，减少边界伪影（RDSinger arXiv:2410.21641 启发）。
     * f0Slope 为 null/undefined 或长度不足（out-of-range）时回退到固定 safeChunk
     * 逻辑，行为与改造前完全一致。
     *
     * @param {number} totalFrames
     * @param {number} chunkFrames
     * @param {number} overlapFrames
     * @param {Float32Array|number[]|null} [f0Slope=null] - per-frame F0 slope (f0[i+1]-f0[i])
     * @returns {{specs: Array, overlap: number}|null}
     */
    _planChunks(totalFrames, chunkFrames, overlapFrames, f0Slope = null) {
        // 防御：totalFrames <= 0 时直接返回 null，由调用方短路处理
        if (!Number.isFinite(totalFrames) || totalFrames <= 0) return null;
        const safeChunk = Math.max(50, Math.floor(chunkFrames));
        let safeOverlap = Math.max(0, Math.floor(overlapFrames));
        if (safeOverlap >= safeChunk) safeOverlap = Math.floor(safeChunk / 2);
        // 防死循环钳制：overlap ≥ 0.75×chunk 时，F0 边界搜索下界
        // lo = chunkStart + max(0.75·chunk, chunk − overlap) ≤ framePos，
        // 边界可被选为 framePos 本身 → 状态不变 → while 死循环挂死主进程。
        // 将 overlap 压到 chunk 的 1/4 以下即可结构性地排除该区间。
        if (safeOverlap * 4 >= safeChunk * 3) safeOverlap = Math.floor(safeChunk / 4);
        if (safeChunk >= totalFrames) return null;
        // safeOverlap === 0 时无交叉淡入淡出
        if (safeOverlap < 1) safeOverlap = 0;

        // Task 15: F0-aware boundary selection setup.
        // hasF0 requires f0Slope to cover the full totalFrames range so every
        // candidate boundary index is in-range; otherwise fall back to fixed
        // safeChunk (no behavior change).
        const hasF0 = !!(f0Slope && f0Slope.length >= totalFrames);
        // Safe overlap zone: chunk size may vary by up to ±safeOverlap around
        // safeChunk (clamped to [75%, 125%] of safeChunk to avoid degenerate
        // chunks). When safeOverlap = 0 the zone collapses and no search runs.
        const minBeats = hasF0
            ? Math.max(Math.floor(safeChunk * 0.75), safeChunk - safeOverlap)
            : safeChunk;
        const maxBeats = hasF0
            ? Math.min(safeChunk + safeOverlap, Math.floor(safeChunk * 1.25))
            : safeChunk;
        const canSearch = hasF0 && maxBeats > minBeats;

        const specs = [];
        let framePos = 0;
        let chunkIdx = 0;
        // 兜底：正常情况下每轮 framePos 严格前进。最小前进量：
        //   非 F0 路径 = safeChunk - safeOverlap（固定步长）
        //   F0 搜索路径 ≥ minBeats - safeOverlap（边界下界 chunkStart+minBeats）
        // 超限说明规划异常，强制退出而不是挂死主进程。
        const minAdvance = Math.max(1,
            (canSearch
                ? Math.max(Math.floor(safeChunk * 0.75), safeChunk - safeOverlap)
                : safeChunk) - safeOverlap);
        const maxIters = Math.ceil(totalFrames / minAdvance) + 8;
        let iterCount = 0;
        while (framePos < totalFrames) {
            if (++iterCount > maxIters) {
                console.error(`[DiffusionChunk] _planChunks exceeded maxIters=${maxIters}, aborting plan (totalFrames=${totalFrames}, chunk=${safeChunk}, overlap=${safeOverlap})`);
                break;
            }
            const isFirst = chunkIdx === 0;
            const chunkStart = isFirst ? 0 : Math.max(0, framePos - safeOverlap);
            const defaultChunkEnd = Math.min(chunkStart + safeChunk, totalFrames);
            const isLast = defaultChunkEnd >= totalFrames;
            let chunkEnd;
            if (isLast) {
                chunkEnd = totalFrames;
            } else if (canSearch) {
                // Task 15: search [chunkStart + minBeats, chunkStart + maxBeats]
                // for the boundary with smallest |f0Slope[boundary]|.
                // 结构保证：下界必须严格大于当前进度 framePos，否则边界可能
                // 被选为 framePos 本身 → framePos 不前进 → while 死循环。
                const lo = Math.max(chunkStart + minBeats, chunkStart + 1, framePos + 1);
                const hi = Math.min(chunkStart + maxBeats, totalFrames - 1);
                let bestBoundary = defaultChunkEnd;
                let bestSlope = Infinity;
                for (let b = lo; b <= hi; b++) {
                    if (b < 0 || b >= f0Slope.length) continue;
                    const s = Math.abs(f0Slope[b]);
                    if (s < bestSlope) {
                        bestSlope = s;
                        bestBoundary = b;
                    }
                }
                // lo > hi（搜索区塌缩）时回退到默认边界，保证 chunkEnd > framePos。
                chunkEnd = (lo <= hi) ? bestBoundary : defaultChunkEnd;
            } else {
                chunkEnd = defaultChunkEnd;
            }
            const currentChunkFrames = chunkEnd - chunkStart;
            const finalIsLast = chunkEnd >= totalFrames;
            specs.push({ chunkStart, chunkEnd, currentChunkFrames, isFirst, isLast: finalIsLast });
            if (finalIsLast) break;
            framePos = chunkEnd;
            chunkIdx++;
        }

        return { specs, overlap: safeOverlap };
    }

    /**
     * 执行单个分块的扩散推理（提取噪声 → 完整扩散循环 → Hann 交叉淡入淡出写回）。
     * 可独立调用，供多分片时间交错流式编排器按时间顺序逐块调用。
     *
     * @param {Object} ctx - 分块上下文（由调用方持有，跨块共享 xt.data 状态）
     *   { sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond,
     *     totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes, overlap }
     *   chunkOverlapNoiseLevel?: number - 非首块 overlap 前缀的重噪强度 t0 ∈ [0,1]，
     *     默认 0（纯高斯，与整段推理初值一致）；>0 时按 SDEdit 保留部分前块 mel。
     * @param {Object} spec - 分块规格 { chunkStart, chunkEnd, currentChunkFrames, isFirst, isLast }
     * @param {Function} onProgress
     * @param {number} progressStart
     * @param {number} progressRange
     * @returns {Promise<{newCommitted: number}>} 本块完成后新确定的帧数（不含重叠区，末尾块为 chunkEnd）
     */
    async _runSingleDiffusionChunk(ctx, spec, onProgress, progressStart, progressRange) {
        const { sessions, xt, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes, overlap, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, suppressDoneLog } = ctx;
        const { chunkStart, chunkEnd, currentChunkFrames, isFirst, isLast } = spec;
        const xtOut = xt.data;

        // 协作式取消检查点：进入分块体前检查（runDiffusionLoop 内部每步也会检查）。
        throwIfCancelled(abortSignal);

        // 1. 提取当前块的噪声
        const chunkNoise = new Float32Array(currentChunkFrames * MEL_DIM);
        chunkNoise.set(xtOut.subarray(chunkStart * MEL_DIM, chunkEnd * MEL_DIM));
        // --- 非首块 overlap 前缀重噪（F-04）---
        // 为什么必须重噪：runDiffusionLoop 从 t=0 起积分（sampler 的 tVal=(step+0.5)/totalSteps，
        // step 0 ≈ 0），rectified flow 的 t=0 边界条件是标准高斯噪声（整段推理的初值就是
        // randomNoise()）。而非首块的 chunkStart 落在上一块已提交区域内（_planChunks:
        // chunkStart = framePos - overlap），这块区域在上一块第 4 步写回时已经被替换成
        // 「去噪完成 + WSOLA 交叉淡入淡出后的干净 mel」。把干净 mel 当 t=0 的输入是 OOD：
        // 模型在噪声时刻收到干净信号，速度场预测失真。
        //
        // 更关键的是 CFG 双分支共用同一份 xt：evalDiffStep 里 cond 行
        // `xtInputBuf.set(xtData, ptFrameCount*MEL_DIM)` 与 uncond 行
        // `cfgBatchBuf.set(xtData.subarray(0, totalFrames*MEL_DIM), row1Off)` 都取自
        // subXt.data，因此污染会同时进入两条分支，CFG 无法抑制反而放大偏差。
        // 所以重噪必须作用在**共享来源** chunkNoise 上（这里做），而不是某一分支。
        //
        // 做法（SDEdit 式，rectified flow 线性路径）：xt = (1-t0)·eps + t0·x_prev。
        // 注意不能用 DDPM/VP 的 √(1-t0)/√t0：本模型是 Flow Matching，t=0 是噪声、
        // 权重随 t 线性变化，开方会把噪声占比系统性放大（t0=0.3 时 0.55 vs 0.30）。
        // eps 为本仓库 randomNoise() 生成的标准高斯（内部走 this._rng || Math.random，
        // setNoiseSeed 的确定性仍然生效）。
        // t0 = 0（默认）即纯高斯，与整段推理的初始条件完全一致；t0 ∈ (0,0.3] 时保留少量
        // 前块信息以减小块间跳变，代价是仍轻微偏离 t=0 流形。
        if (!isFirst) {
            const renoiseOv = Math.min(overlap, currentChunkFrames);
            if (renoiseOv > 0) {
                const t0 = Number.isFinite(ctx.chunkOverlapNoiseLevel)
                    ? Math.min(1, Math.max(0, ctx.chunkOverlapNoiseLevel))
                    : 0;
                const ovNoise = this.randomNoise(renoiseOv, MEL_DIM);
                const ovEnd = renoiseOv * MEL_DIM;
                for (let i = 0; i < ovEnd; i++) {
                    chunkNoise[i] = (1 - t0) * ovNoise.data[i] + t0 * chunkNoise[i];
                }
            }
        }
        const subXt = { data: chunkNoise, dims: [1, currentChunkFrames, MEL_DIM] };

        // 2. 构建当前块的条件向量
        const promptCondBytes = ptFrameCount * COND_DIM;
        const chunkTargetCondBytes = currentChunkFrames * COND_DIM;
        const chunkCondStart = (ptFrameCount + chunkStart) * COND_DIM;
        const chunkCondEnd = chunkCondStart + chunkTargetCondBytes;
        const chunkCond = new Float32Array(promptCondBytes + chunkTargetCondBytes);
        chunkCond.set(combinedCond.subarray(0, promptCondBytes), 0);
        chunkCond.set(combinedCond.subarray(chunkCondStart, chunkCondEnd), promptCondBytes);

        // 3. 运行完整扩散循环
        // 子进度直接透传：onProgress 已被外层映射到本 chunk 的 [progressStart, progressStart+progressRange] 区间，
        // 分块调用传 progressCap=100，不截断到 90，避免 32 步 diffusion 期间进度条停滞。
        const chunkOnProgress = (p) => {
            if (onProgress) onProgress(Math.round(p));
        };
        await this.runDiffusionLoop(
            sessions, subXt, currentChunkFrames, ptMelData, ptFrameCount,
            chunkCond, totalSteps, cfgStrength, cfgRescale, isFP16,
            chunkOnProgress, progressStart, progressRange, useStaticShapes, ctx.samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, suppressDoneLog, 100
        );

        // 4. WSOLA mel 域交叉淡入淡出写回（取代对称 Hann 加权混合）
        if (isFirst) {
            // 首 chunk：无前序数据，直接整段 memcpy
            xtOut.set(subXt.data.subarray(0, currentChunkFrames * MEL_DIM), chunkStart * MEL_DIM);
        } else {
            // WSOLA mel 域交叉淡入淡出：prevTailMel 为已提交的前一 chunk 尾部 mel，
            // currHeadMel 为当前 chunk 头部 mel，按帧用余弦相似度对齐后 Hann OLA，
            // 消除有音高信号在 chunk 边界的 flanging/梳状滤波。
            const actualOv = Math.min(overlap, currentChunkFrames);
            if (actualOv > 0) {
                const prevTailMel = xtOut.subarray(chunkStart * MEL_DIM, (chunkStart + actualOv) * MEL_DIM);
                const currHeadMel = subXt.data.subarray(0, actualOv * MEL_DIM);
                const wsolaMel = wsolaCrossfadeMel(prevTailMel, currHeadMel, actualOv, MEL_DIM);
                xtOut.set(wsolaMel, chunkStart * MEL_DIM);
            }
            // 非重叠区：用 TypedArray.set 走 memcpy，比逐元素快 2-3 倍
            const nonOverlapStart = actualOv * MEL_DIM;
            const nonOverlapLen = (currentChunkFrames - actualOv) * MEL_DIM;
            if (nonOverlapLen > 0) {
                xtOut.set(
                    subXt.data.subarray(nonOverlapStart, nonOverlapStart + nonOverlapLen),
                    (chunkStart + actualOv) * MEL_DIM
                );
            }
        }

        // 5. GPU 排空（仅 setImmediate 让出一轮事件循环，不做墙钟等待）
        await gpuDrainAdaptive();

        // 6. 计算 committed 帧数
        const newCommitted = isLast ? chunkEnd : Math.max(0, chunkEnd - overlap);
        return { newCommitted };
    }

    async runDiffusionLoopChunked(sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, onProgress, progressStart, progressRange, useStaticShapes, chunkFrames, overlapFrames, onChunkMel = null, samplerName = DEFAULT_SOLVER, pitchCurveF0 = null, cfgScheduleOpts = null, dynamicThresholdOpts = null, abortSignal = null) {
        // Task 15: compute per-frame F0 slope from pitchCurveF0 for F0-aware
        // chunk boundary selection. f0Slope[i] = f0[i+1] - f0[i], with 0 at the
        // last index. When pitchCurveF0 is null/undefined or too short, f0Slope
        // is null and _planChunks falls back to fixed safeChunk (no change).
        let f0Slope = null;
        if (pitchCurveF0 && pitchCurveF0.length >= 2) {
            f0Slope = new Float32Array(pitchCurveF0.length);
            for (let i = 0; i < pitchCurveF0.length - 1; i++) {
                f0Slope[i] = pitchCurveF0[i + 1] - pitchCurveF0[i];
            }
            f0Slope[pitchCurveF0.length - 1] = 0;
        }

        // 分块规划
        const plan = this._planChunks(totalFrames, chunkFrames, overlapFrames, f0Slope);
        if (!plan) {
            // 无需分块，直接整段推理
            return this.runDiffusionLoop(sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, onProgress, progressStart, progressRange, useStaticShapes, samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal);
        }

        const { specs, overlap } = plan;
        const totalChunks = specs.length;
        console.log(`[DiffusionChunk] Chunked diffusion: totalFrames=${totalFrames}, ptFrameCount=${ptFrameCount}, chunkFrames=${chunkFrames}, overlap=${overlap}, steps=${totalSteps}, chunks=${totalChunks}, sampler=${samplerName}`);
        const _chunkedT0 = performance.now();

        const ctx = { sessions, xt, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes, overlap, samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, suppressDoneLog: true };
        const progressPerChunk = progressRange / totalChunks;
        let committedFrames = 0;

        try {
            for (let ci = 0; ci < totalChunks; ci++) {
                // 协作式取消检查点：块间检查，取消后立即退出分块循环。
                throwIfCancelled(abortSignal);
                const spec = specs[ci];
                console.log(`[DiffusionChunk] chunk ${ci}/${totalChunks}: frames[${spec.chunkStart},${spec.chunkEnd})=${spec.currentChunkFrames}frames`);
                crashLog.step('diff.chunk', { chunk: ci, totalChunks, frames: spec.currentChunkFrames, start: spec.chunkStart, end: spec.chunkEnd, steps: totalSteps });

                const { newCommitted } = await this._runSingleDiffusionChunk(
                    ctx, spec, onProgress,
                    progressStart + ci * progressPerChunk, progressPerChunk
                );

                // 流式回调：推送已确定的 mel 片段
                if (onChunkMel && newCommitted > committedFrames) {
                    const melStart = committedFrames;
                    const melEnd = newCommitted;
                    const melLen = melEnd - melStart;
                    const melData = new Float32Array(melLen * MEL_DIM);
                    melData.set(xt.data.subarray(melStart * MEL_DIM, melEnd * MEL_DIM));
                    // onChunkMel 负责 vocoder 推理 + 音频写入 + 流式推送，失败时不能静默吞掉，
                    // 否则 committedFrames 仍前进但对应区域保持零值 → 从失败点开始静音。
                    await onChunkMel({
                        chunkIndex: ci,
                        frameStart: melStart,
                        frameEnd: melEnd,
                        melData,
                        isLast: spec.isLast,
                    });
                    committedFrames = newCommitted;
                }
            }
        } catch (err) {
            console.error(`[DiffusionChunk] Chunked diffusion failed: ${err.message}`);
            throw err;
        }

        // 完整性检查：所有 chunk 完成后 committedFrames 必须等于 totalFrames，
        // 否则说明分块规划或提交逻辑有回归，不应悄悄返回带零值的音频。
        if (onChunkMel && committedFrames !== totalFrames) {
            throw new Error(
                `Chunked diffusion consumer incomplete: ` +
                `committed ${committedFrames}/${totalFrames} frames`
            );
        }

        const _elapsed = performance.now() - _chunkedT0;
        const _rtf = (totalFrames * HOP_SIZE / SAMPLE_RATE) / (_elapsed / 1000);
        console.log(`[DiffusionChunk] Chunked diffusion complete: ${totalChunks} chunks, ${totalFrames} frames, ${_elapsed.toFixed(0)}ms, ${_rtf.toFixed(2)}x RTF, ${(totalFrames / (_elapsed/1000)).toFixed(0)} frames/s`);
    }

    /**
     * Generate random Gaussian noise
     */
    randomNoise(frameLen, melDim) {
        const data = new Float32Array(frameLen * melDim);
        const rand = this._rng || Math.random;
        for (let i = 0; i < data.length; i += 2) {
            const u1 = rand();
            const u2 = rand();
            const r = Math.sqrt(-2.0 * Math.log(u1 + 1e-10));
            const theta = 2.0 * Math.PI * u2;
            data[i] = r * Math.cos(theta);
            if (i + 1 < data.length) {
                data[i + 1] = r * Math.sin(theta);
            }
        }
        return { data, dims: [1, frameLen, melDim] };
    }
}

module.exports = { Diffusion };
