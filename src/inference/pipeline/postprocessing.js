const { MEL_DIM, HOP_SIZE, SIFIGAN_HOP_SIZE, VOCODER_CHUNK_FRAMES, VOCODER_OVERLAP_FRAMES, NPU_VOCODER_SEQ_LEN, SAMPLE_RATE, N_FFT, NUM_MELS, MEL_MEAN, MEL_VAR } = require('./constants');
const { TWIDDLE_REAL, TWIDDLE_IMAG, HANN_WINDOW } = require('./constants');
const { createFloatTensor, outputToFloat32, disposeTensor, normalizePeakTo, gpuDrainAdaptive } = require('./utils');
const { wsolaCrossfade } = require('./wsola');
const { loudnormFinal } = require('./loudnorm');
// 崩溃安全日志：vocoder 分块是第二个 GPU 长跑段（显存耗尽 / device removed 高发）。
const crashLog = require('../workerCrashLog');

/**
 * Read diagnosticMode flag lazily from settings. Returns false if settings
 * cannot be loaded (e.g. running outside Electron main process, in tests).
 * Used to gate [VocoderDiag] statistical console.log blocks; NaN/Inf fatal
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
 * Read enableLoudnormFinal flag lazily from settings. Returns true (the spec
 * default) if settings cannot be loaded (e.g. running outside Electron main
 * process, in tests without settings). When true, the final vocoder output is
 * EBU R128-normalized to −14 LUFS with a −1 dBTP true-peak limit.
 * @returns {boolean}
 */
function _readEnableLoudnormFinal() {
    try {
        const { loadSettings } = require('../../main/settings');
        return loadSettings().enableLoudnormFinal !== false;
    } catch (_) {
        return true;
    }
}

/**
 * Final output gain applied ONCE to the complete audio of a synthesis:
 * peak normalization (+ optional −14 LUFS loudnorm + −1 dBTP limiter).
 * Per-chunk/segment vocoder calls pass skipLoudnorm=true and defer this to the
 * assembled result so loudness is not rewritten independently at every seam.
 * @param {Float32Array} audio - modified in place
 * @param {number} [sampleRate=SAMPLE_RATE]
 * @returns {Float32Array} audio
 */
function applyFinalOutputGain(audio, sampleRate = SAMPLE_RATE) {
    if (!audio || audio.length === 0) return audio;
    normalizePeakTo(audio, audio.length);
    if (_readEnableLoudnormFinal()) loudnormFinal(audio, sampleRate);
    return audio;
}

/**
 * Read enableAntiAliasing flag lazily from settings. Returns false (the spec
 * default — anti-aliasing is opt-in to avoid changing default output
 * characteristics) if settings cannot be loaded.
 * @returns {boolean}
 */
function _readEnableAntiAliasing() {
    try {
        const { loadSettings } = require('../../main/settings');
        return loadSettings().enableAntiAliasing === true;
    } catch (_) {
        return false;
    }
}

/**
 * 流式预览的共享推送增益（取代逐 chunk 独立的 normalizePeakTo）。
 *
 * 为什么不能逐 chunk 独立归一化：normalizePeakTo 只在 peak > 0.95 时缩放，
 * 于是只有"超标"的 chunk 被压、不超标的 chunk 原样保留 —— 段与段之间的相对电平
 * 被系统性改写（实测弱唱 0.40 / 高潮 2.50 / 次高潮 1.20 三段，原始动态 15.9 dB
 * 被压到 7.5 dB）；而推送切点正好落在 WSOLA 重叠区起点（w≈0，前后本应连续），
 * 相邻两次推送用不同缩放系数就会在该点形成阶跃 → 可听的咔哒/电平跳变。
 * 最终 output 不受影响（循环结束后统一 normalizePeakTo + loudnormFinal），
 * 所以症状是"预览与导出听感不一致"。
 *
 * 现在的策略：整条流共享一个增益系数。
 *   - 只在"本段乘上当前增益后仍会超过 TARGET"时才下调增益；
 *   - 下调的那一段用 ~5 ms 升余弦淡入（从 0 升到新增益），把推送切点上的电平
 *     阶跃抹平 → 不产生咔哒；同时整段幅度不超过 TARGET（如果改成"从上一增益
 *     慢慢渐变到新增益"，响段开头的样本仍可能远超 1.0，在设备端硬削波）；
 *   - 增益永不回升（已推送的段无法回溯，回升会在边界上制造向上跳变）。
 * 结果是段内动态完整保留，只有"更响的段出现"这一件事会导致整体下调一次，
 * 且下调点只有 5 ms 的轻微凹陷。
 *
 * @param {Float32Array} buf - 待推送的音频段（原地修改）
 * @param {{gain: number}} state - 跨段共享状态，初始 { gain: 1 }
 */
function _applyStreamGain(buf, state) {
    const TARGET_PEAK = 0.95;
    // 淡入长度：5 ms @ 24 kHz。足够抹掉阶跃的高频能量（咔哒），短到听不出凹陷。
    const FADE_SAMPLES = 120;
    const n = buf.length;
    if (n === 0) return;

    let peak = 0;
    for (let i = 0; i < n; i++) {
        const abs = Math.abs(buf[i]);
        if (abs > peak) peak = abs;
    }

    const prev = state.gain;
    if (peak * prev <= TARGET_PEAK) {
        if (prev !== 1) {
            for (let i = 0; i < n; i++) buf[i] *= prev;
        }
        return;
    }
    const next = TARGET_PEAK / peak;
    const fade = Math.min(n, FADE_SAMPLES);
    for (let i = 0; i < fade; i++) {
        // 升余弦：i=0 权重 0，i=fade 权重 1（淡入只在增益变化的那一段出现）
        buf[i] *= next * 0.5 * (1 - Math.cos(Math.PI * i / fade));
    }
    for (let i = fade; i < n; i++) buf[i] *= next;
    state.gain = next;
}

/**
 * 2nd-order Butterworth low-pass filter (biquad, bilinear-transformed IIR).
 *
 * Provides steeper stopband rejection (−12 dB/oct vs −6 dB/oct for 1st-order)
 * when operating at the 2× oversampled rate. Used in the 2× oversampling
 * anti-aliasing pipeline.
 *
 * @param {Float32Array} samples - input audio
 * @param {number} srcSr - source sample rate (the 2× oversampled rate)
 * @param {number} cutoffFreq - cutoff frequency (Hz), typically dstSr/2
 * @returns {Float32Array} filtered copy
 */
function _butterworthLp2(samples, srcSr, cutoffFreq) {
    // Bilinear transform of 2nd-order Butterworth H(s) = 1/(s²/ωc² + √2·s/ωc + 1).
    // Q = 1/√2 for Butterworth maximally-flat response.
    const omega = 2 * Math.PI * cutoffFreq / srcSr;
    const cosOmega = Math.cos(omega);
    const sinOmega = Math.sin(omega);
    const Q = 1 / Math.SQRT2; // 0.7071 — Butterworth
    const alpha = sinOmega / (2 * Q);

    // Biquad coefficients (cookbook / RBJ)
    const b0 = (1 - cosOmega) / 2;
    const b1 = 1 - cosOmega;
    const b2 = (1 - cosOmega) / 2;
    const a0 = 1 + alpha;
    const a1 = -2 * cosOmega;
    const a2 = 1 - alpha;

    // Normalize by a0
    const nb0 = b0 / a0;
    const nb1 = b1 / a0;
    const nb2 = b2 / a0;
    const na1 = a1 / a0;
    const na2 = a2 / a0;

    const out = new Float32Array(samples.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < samples.length; i++) {
        const x0 = samples[i];
        const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
        out[i] = y0;
        x2 = x1;
        x1 = x0;
        y2 = y1;
        y1 = y0;
    }
    return out;
}

/**
 * 2× oversampling anti-aliasing pipeline for decimation.
 *
 * Complete pipeline: 2× upsample (zero-stuff) → anti-image LP (Butterworth 2nd-order
 * at srcSr/2) → anti-alias LP (Butterworth 2nd-order at dstSr/2) → decimate by 2
 * (discard every other sample).
 *
 * The 2× oversampled rate doubles the filter's Nyquist, widening the transition
 * band relative to the target cutoff. This lets the 2nd-order Butterworth achieve
 * far better stopband attenuation than the 1st-order filter operating directly at
 * srcSr, without in-phase distortion from an overly steep IIR near the Nyquist.
 *
 * After oversampling LP, the signal is at 2×srcSr with images removed. We then
 * apply the anti-alias LP at dstSr/2 (also at 2×srcSr clock) and decimate by 2
 * to return to srcSr, ready for the Kaiser sinc resampler.
 *
 * @param {Float32Array} samples - input audio at srcSr
 * @param {number} srcSr - source sample rate
 * @param {number} dstSr - destination sample rate
 * @returns {Float32Array} anti-aliased input, same length as original, at srcSr
 */
function _oversample2xAntiAlias(samples, srcSr, dstSr) {
    const N = samples.length;
    if (N === 0) return samples;

    // Step 1: 2× upsample via zero-stuffing, with the mandatory L=2 gain.
    // Insert zeros between samples: [2·s0, 0, 2·s1, 0, 2·s2, 0, ...]
    // The spectral effect is: original spectrum replicated at multiples of srcSr
    // AND scaled by 1/L (zero-stuffing spreads the same energy over L times the
    // samples). The anti-image LP below has unity DC gain, so without the ×L the
    // reconstructed sequence comes out at 1/L = −6.02 dB. That gain error used to
    // hit every reference-audio feature extraction down this path: mel amplitude
    // shifted down 6 dB, and extractRefF0FromWav's minRms gate halved (quiet
    // reference phrases read as silence → F0 = 0).
    const upN = N * 2;
    const upsampled = new Float32Array(upN);
    for (let i = 0; i < N; i++) {
        upsampled[i * 2] = samples[i] * 2;
        // odd indices remain 0 (zero-stuffing)
    }

    // Step 2: Anti-image LP at srcSr/2 (remove zero-stuffing images)
    // Operating at 2×srcSr clock, cutoff = srcSr/2 (= original Nyquist).
    // This restores the original signal shape by removing the spectral replicas
    // created by zero-stuffing, while preserving all original content ≤ srcSr/2.
    const antiImaged = _butterworthLp2(upsampled, 2 * srcSr, srcSr / 2);

    // Step 3: Anti-alias LP at dstSr/2 (attenuate content above destination Nyquist)
    // Still operating at 2×srcSr clock. The wider Nyquist (srcSr vs srcSr/2 in
    // the non-oversampled case) gives the 2nd-order filter a gentler transition
    // band and much better stopband attenuation near dstSr/2.
    const antiAliased = _butterworthLp2(antiImaged, 2 * srcSr, dstSr / 2);

    // Step 4: Decimate by 2 (discard every other sample) → back to srcSr
    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) {
        out[i] = antiAliased[i * 2];
    }
    return out;
}

/**
 * Post-processing: mel transform, vocoder, audio generation
 * Also includes audio utility functions (parseWavBuffer, resampleLinear, mel spectrogram, etc.)
 */

// ---- Audio utility functions ----
// disposeTensor 从 utils.js 导入，全管线共用

/**
 * 校验 vocoder 输出波形是否有效。
 * DML 在显存耗尽边界可能不抛错而是返回全零/NaN 波形（silent failure），
 * 若不拦截会导致应用误以为合成完毕、播放空声音。
 *
 * 抽样检查：对大 chunk 全量扫描开销高，按 1024 点抽样足够检测 silent failure。
 * NaN 检测优先（任一抽样点为 NaN 即判定无效），全零检测需要所有抽样点均为零。
 *
 * @param {Float32Array} waveform - vocoder 输出波形
 * @param {number} chunkIndex - chunk 索引（用于错误信息）
 * @throws {Error} 当波形为空、包含 NaN 或全零时
 */
/**
 * mel 的「静音电平」阈值（归一化域）。
 *
 * mel_transform 会把能量 clamp 到 1e-5 再取 log，再按 (log_mel - MEL_MEAN)/√MEL_VAR
 * 标准化（见 preprocessing / melSpec 标准化），所以休止帧的归一化 mel 恒等于
 * (log(1e-5) - MEL_MEAN)/√MEL_VAR ≈ -2.31。这里在此之上留 0.5 的容差：
 * 归一化值 -1.81 对应线性幅度约 4e-5（≈ -87 dB），仍远低于任何可听阈值。
 * 因此「全部抽样点 ≤ 该阈值」等价于「这段 mel 没有可听能量」。
 */
const MEL_SILENCE_LEVEL = (Math.log(1e-5) - MEL_MEAN) / Math.sqrt(MEL_VAR) + 0.5;

/**
 * 判断一段 mel 是否「无能量」（休止 / 极静音），用于区分
 *   (a) 合法的静音输出（输入 mel 本来就是休止，声码器输出全零是正确的）
 *   (b) DML silent failure（显存耗尽返回全零）
 * 送进声码器的是**标准化** mel（mean≈0, std≈1，见 effectiveMelData 注释），
 * 静音帧不是一个接近 0 的值，而是贴近 mel 下限的常数（≈ -2.31），
 * 所以判据是「全部抽样点都 ≤ MEL_SILENCE_LEVEL」而不是「≈ 0」。
 *
 * NaN/Inf 一律视为非静音（保守）：mel 里出现非有限值时保留原有的全零拦截，
 * 让问题暴露在 NaN 校验而不是被静音分支放过去。
 *
 * @param {Float32Array|number[]} melData - 该 chunk 的 mel（frames*MEL_DIM 平铺，已标准化）
 * @param {number} [threshold=MEL_SILENCE_LEVEL] - 归一化域的静音电平上界
 * @returns {boolean} true = 该段 mel 无能量
 */
function isSilentMel(melData, threshold = MEL_SILENCE_LEVEL) {
    if (!melData || melData.length === 0) return true;
    const step = Math.max(1, Math.floor(melData.length / 1024));
    for (let i = 0; i < melData.length; i += step) {
        // !(v <= threshold)：NaN/Inf 落到这里为 true → 判定非静音
        if (!(melData[i] <= threshold)) return false;
    }
    return true;
}

/**
 * @param {Float32Array} waveform - vocoder 输出波形
 * @param {number} chunkIndex - chunk 索引（用于错误信息）
 * @param {{silentInputMel?: boolean}} [opts] - silentInputMel=true 表示本 chunk 的输入 mel
 *   本身无能量（休止/极静音），此时全零输出是合法的，跳过全零拦截。
 * @throws {Error} 当波形为空、包含 NaN 或（输入 mel 有能量时）全零时
 */
function validateVocoderOutput(waveform, chunkIndex, opts = null) {
    if (!waveform || waveform.length === 0) {
        throw new Error(`Vocoder chunk ${chunkIndex} returned empty waveform (length=0, likely GPU VRAM exhaustion)`);
    }
    const sampleStep = Math.max(1, Math.floor(waveform.length / 1024));
    let nonZeroCount = 0;
    let sampledCount = 0;
    for (let i = 0; i < waveform.length; i += sampleStep) {
        const v = waveform[i];
        if (Number.isNaN(v)) {
            throw new Error(`Vocoder chunk ${chunkIndex} produced NaN output (GPU VRAM exhaustion or device removed)`);
        }
        if (Math.abs(v) > 1e-7) nonZeroCount++;
        sampledCount++;
    }
    if (sampledCount > 0 && nonZeroCount === 0) {
        // 全零也可能是「本 chunk 的 mel 本来就是休止/极静音」的合法输出：fillNoteGaps
        // 会插入 pitch<=0 的休止帧，量化声码器可能给出精确的 0。只有输入 mel 有能量时
        // 才能判定为 DML silent failure，否则会误杀合法静音段（长休止工程直接合成失败）。
        if (opts && opts.silentInputMel) {
            if (_readDiagnosticMode()) {
                console.log(`[Vocoder] chunk ${chunkIndex} all-zero output but input mel is silent — treating as valid silence`);
            }
            return;
        }
        throw new Error(`Vocoder chunk ${chunkIndex} produced all-zero output while input mel had energy (GPU VRAM exhaustion or device removed)`);
    }
}

/**
 * 从 session.run() 结果中解析 vocoder 波形张量。
 *
 * 不能硬编码 results['waveform']：vendor EP（WinML/TRT-RTX 桥）在动态形状
 * 超出引擎 profile 时可能 Run() 不报错但丢失输出，直接下标访问会让下游
 * outputToFloat32 抛出无法定位的 "Cannot read properties of undefined
 * (reading 'type')"。WinMLSession.run 已对该情况抛出可识别的引擎级错误，
 * 这里再为普通 onnxruntime-node 会话提供名称自适应 + 明确报错兜底。
 *
 * 解析顺序：规范名 'waveform' → 会话声明的首个输出名 → 结果中任意张量值。
 *
 * @param {Object<string,{type:string,data:ArrayLike}>|null|undefined} results
 * @param {{outputNames?:string[]}|null|undefined} session
 * @returns {{type:string,data:ArrayLike}}
 * @throws {Error} 当 EP 未返回任何可用输出时（错误信息含实际 key 列表）
 */
function pickVocoderWaveform(results, session) {
    if (results) {
        if (results.waveform && results.waveform.data) return results.waveform;
        const declaredName = session && Array.isArray(session.outputNames) ? session.outputNames[0] : null;
        if (declaredName && results[declaredName] && results[declaredName].data) {
            return results[declaredName];
        }
        for (const k of Object.keys(results)) {
            if (results[k] && results[k].data) return results[k];
        }
    }
    const declared = session && Array.isArray(session.outputNames) && session.outputNames.length
        ? session.outputNames.join(',')
        : 'n/a';
    const gotKeys = results ? (Object.keys(results).join(',') || '(empty result)') : '(no result object)';
    throw new Error(`Vocoder returned no usable waveform output (declared outputs: ${declared}; actual keys: ${gotKeys}). The execution provider dropped the output tensor.`);
}

/**
 * 判断错误是否为 GPU 显存耗尽相关（OOM / device removed）。
 * 用于在 catch 中区分可重试的显存错误与其他致命错误。
 * @param {Error} err
 * @returns {boolean}
 */
function isVramOOMError(err) {
    const msg = (err && err.message) ? err.message.toLowerCase() : '';
    if (!msg) return false;
    // ONNX Runtime / DirectML 常见显存错误关键词
    return msg.includes('out of memory') ||
           msg.includes('cuda') && msg.includes('memory') ||
           msg.includes('dxgi_error_device_removed') ||
           msg.includes('dxgi_error_device_hung') ||
           msg.includes('0x887a0006') ||
           msg.includes('0x887a0005') ||
           // DmlCommandRecorder 抛出的错误码不含 "0x" 前缀（如 "Exception(1) tid(ac88) 887a0006"）
           msg.includes('887a0006') ||
           msg.includes('887a0005') ||
           msg.includes('gpu device') && msg.includes('removed') ||
           msg.includes('failed to allocate') ||
           msg.includes('memalloc');
}

function parseWavBuffer(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
    if (riff !== 'RIFF') {
        throw new Error('Not a WAV file: missing RIFF header');
    }
    const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
    if (wave !== 'WAVE') {
        throw new Error('Not a WAV file: missing WAVE format');
    }

    let offset = 12;
    let fmtOffset = -1;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset < buf.byteLength - 8) {
        const chunkId = String.fromCharCode(
            view.getUint8(offset), view.getUint8(offset + 1),
            view.getUint8(offset + 2), view.getUint8(offset + 3)
        );
        const chunkSize = view.getUint32(offset + 4, true);

        if (offset + 8 + chunkSize > buf.byteLength) break;

        if (chunkId === 'fmt ') {
            fmtOffset = offset + 8;
        } else if (chunkId === 'data') {
            dataOffset = offset + 8;
            dataSize = chunkSize;
        }

        offset += 8 + chunkSize;
        if (chunkSize % 2 !== 0) offset++;
    }

    if (fmtOffset === -1) throw new Error('WAV file missing fmt chunk');
    if (dataOffset === -1) throw new Error('WAV file missing data chunk');

    const audioFormat = view.getUint16(fmtOffset, true);
    const numChannels = view.getUint16(fmtOffset + 2, true);
    const sampleRate = view.getUint32(fmtOffset + 4, true);
    const bitsPerSample = view.getUint16(fmtOffset + 14, true);
    const bytesPerSample = bitsPerSample / 8;
    const totalSamples = Math.floor(dataSize / bytesPerSample);
    const numFrames = Math.floor(totalSamples / numChannels);
    const audioFloat = new Float32Array(numFrames);

    // Fast path: typed-array views for common formats (32-bit float, 16-bit PCM).
    // dataOffset is relative to the DataView start (= buf.byteOffset); convert to
    // absolute offset in the underlying ArrayBuffer for typed-array construction.
    const absDataOffset = buf.byteOffset + dataOffset;
    const availBytes = buf.byteOffset + buf.byteLength - absDataOffset;
    const availSamples = Math.max(0, Math.floor(availBytes / bytesPerSample));
    const usableSamples = Math.min(totalSamples, availSamples);
    const usableFrames = Math.floor(usableSamples / numChannels);
    // TypedArray constructors require byteOffset to be a multiple of element size
    const aligned = (absDataOffset % bytesPerSample) === 0;

    if (aligned && audioFormat === 3 && bitsPerSample === 32 && usableSamples > 0) {
        // 32-bit IEEE float: direct Float32Array view over the buffer
        const src = new Float32Array(buf.buffer, absDataOffset, usableSamples);
        if (numChannels === 1) {
            audioFloat.set(src.subarray(0, usableFrames));
        } else {
            for (let f = 0; f < usableFrames; f++) {
                let sum = 0;
                const base = f * numChannels;
                for (let ch = 0; ch < numChannels; ch++) sum += src[base + ch];
                audioFloat[f] = sum / numChannels;
            }
        }
    } else if (aligned && audioFormat === 1 && bitsPerSample === 16 && usableSamples > 0) {
        // 16-bit PCM: direct Int16Array view, convert + channel-average
        const src = new Int16Array(buf.buffer, absDataOffset, usableSamples);
        const inv32768 = 1 / 32768;
        for (let f = 0; f < usableFrames; f++) {
            let sum = 0;
            const base = f * numChannels;
            for (let ch = 0; ch < numChannels; ch++) sum += src[base + ch];
            audioFloat[f] = (sum * inv32768) / numChannels;
        }
    } else {
        // Fallback: per-sample DataView for unusual formats (24-bit, 8-bit, 32-bit int, or unaligned)
        for (let f = 0; f < numFrames; f++) {
            let sum = 0;
            for (let ch = 0; ch < numChannels; ch++) {
                const i = f * numChannels + ch;
                const byteOffset = dataOffset + i * bytesPerSample;
                if (byteOffset + bytesPerSample > buf.byteLength) break;
                let sample = 0;
                if (audioFormat === 3 && bitsPerSample === 32) {
                    sample = view.getFloat32(byteOffset, true);
                } else if (audioFormat === 1 && bitsPerSample === 16) {
                    sample = view.getInt16(byteOffset, true) / 32768;
                } else if (audioFormat === 1 && bitsPerSample === 24) {
                    const low = view.getUint16(byteOffset, true);
                    const high = view.getInt8(byteOffset + 2);
                    sample = ((high << 16) | low) / 8388608;
                } else if (audioFormat === 1 && bitsPerSample === 32) {
                    sample = view.getInt32(byteOffset, true) / 2147483648;
                }
                sum += sample;
            }
            audioFloat[f] = sum / numChannels;
        }
    }

    return { data: audioFloat, sampleRate };
}

// 窗口化 sinc 插值参数 (Kaiser 窗, β=5, ~12 零交叉)
const RESAMPLE_KAISER_BETA = 5.0;
const RESAMPLE_HALF_WIDTH = Math.ceil(12 * RESAMPLE_KAISER_BETA / 5);
const RESAMPLE_YIELD_EVERY = 8192;

// Kaiser 窗值查找表：window(|t|) = I0(β·sqrt(1-(t/(2HW+1))²)) / I0(β)。
// β/HW 为固定常量，旧实现每个输出样本的 ~24 个抽头各调用一次
// sqrt+bessel0（长参考音频整段重采样时的主要 CPU 开销）；表只构建一次，
// 查表时线性插值，误差远低于 1e-6。抽头最远可达 |t| < HW+1，表覆盖该域。
const KAISER_LUT_POINTS = 8192;
let _kaiserWindowLut = null;

function _getKaiserWindowLut() {
    if (_kaiserWindowLut) return _kaiserWindowLut;
    const beta = RESAMPLE_KAISER_BETA;
    const halfWidth = RESAMPLE_HALF_WIDTH;
    const xMax = halfWidth + 1; // outer fractional tap: center - floor(center-HW) < HW+1
    const invWidth = 1 / (2 * halfWidth + 1);
    const values = new Float32Array(KAISER_LUT_POINTS + 1);
    const norm = bessel0(beta);
    for (let k = 0; k <= KAISER_LUT_POINTS; k++) {
        const t = (k / KAISER_LUT_POINTS) * xMax;
        const kaiserArg = 1 - (t * invWidth) * (t * invWidth);
        values[k] = kaiserArg >= 0 ? bessel0(beta * Math.sqrt(kaiserArg)) / norm : 0;
    }
    _kaiserWindowLut = { values, xMax, scale: KAISER_LUT_POINTS / xMax };
    return _kaiserWindowLut;
}

// 同步/异步重采样共享的上下文与单样本核（消除两份重复实现）。
function _createSincResampleState(input, srcSampleRate, dstSampleRate, ratio, newLength) {
    const cutoff = (dstSampleRate < srcSampleRate ? 0.95 * dstSampleRate / srcSampleRate : 0.95) * 0.5;
    const lut = _getKaiserWindowLut();
    return {
        input,
        out: new Float32Array(newLength),
        ratio,
        halfWidth: RESAMPLE_HALF_WIDTH,
        twoPiCutoff: 2 * Math.PI * cutoff,
        invPi: 1 / Math.PI,
        lutValues: lut.values,
        lutScale: lut.scale,
        lutPoints: KAISER_LUT_POINTS,
    };
}

function _resampleOneSample(s, i) {
    const center = (i + 0.5) * s.ratio;
    const left = Math.max(0, Math.floor(center - s.halfWidth));
    const right = Math.min(s.input.length - 1, Math.ceil(center + s.halfWidth));

    let sum = 0;
    let weightSum = 0;
    for (let j = left; j <= right; j++) {
        const t = center - j;
        if (Math.abs(t) < 1e-7) {
            sum += s.input[j];
            weightSum += 1;
        } else {
            const sincVal = Math.sin(s.twoPiCutoff * t) * s.invPi / t;
            // Linear-interpolated Kaiser window lookup (replaces per-tap
            // sqrt + bessel0 rational/asymptotic evaluation).
            const fi = Math.abs(t) * s.lutScale;
            let windowVal;
            if (fi >= s.lutPoints) {
                windowVal = s.lutValues[s.lutPoints];
            } else {
                const i0 = fi | 0;
                const frac = fi - i0;
                const w0 = s.lutValues[i0];
                windowVal = w0 + (s.lutValues[i0 + 1] - w0) * frac;
            }
            const w = sincVal * windowVal;
            sum += s.input[j] * w;
            weightSum += w;
        }
    }
    return weightSum > 1e-8 ? sum / weightSum : 0;
}

/**
 * 名称沿用历史命名，实现为 Kaiser 窗带限 sinc 重采样（并非线性插值）。
 * 同步版本；异步分块版本见 resampleLinearAsync。
 */
function resampleLinear(audioFloat, srcSampleRate, dstSampleRate) {
    if (srcSampleRate === dstSampleRate) return audioFloat;
    const ratio = srcSampleRate / dstSampleRate;
    const newLength = Math.floor(audioFloat.length / ratio);
    if (newLength <= 0) return new Float32Array(0);

    // 抗混叠：降采样时（srcSr > dstSr）使用 2× 过采样管线
    // 2× upsample (zero-stuff) → anti-image LP (Butterworth 2nd-order, srcSr/2)
    // → anti-alias LP (Butterworth 2nd-order, dstSr/2) → decimate by 2
    // 完整管线在 2×srcSr 时钟下运行，比旧 1st-order LP 在 srcSr 时钟下
    // 有更宽的过渡带和更陡的阻带衰减（−12 dB/oct vs −6 dB/oct）。
    // 受 enableAntiAliasing 设置控制（默认 false — 不改变默认输出特征）。
    const input = (srcSampleRate > dstSampleRate && _readEnableAntiAliasing())
        ? _oversample2xAntiAlias(audioFloat, srcSampleRate, dstSampleRate)
        : audioFloat;

    const s = _createSincResampleState(input, srcSampleRate, dstSampleRate, ratio, newLength);
    for (let i = 0; i < newLength; i++) {
        s.out[i] = _resampleOneSample(s, i);
    }
    return s.out;
}

/**
 * 名称沿用历史命名，实现为 Kaiser 窗带限 sinc 重采样（并非线性插值）。
 * 异步分块版 resampleLinear：每 RESAMPLE_YIELD_EVERY 个样本 setImmediate yield 一次，
 * 避免长音频（分钟级）同步阻塞主线程导致 UI 无响应。
 * 与 resampleLinear 共用同一套 LUT 与单样本核，仅在外层循环插入 yield 点。
 */
async function resampleLinearAsync(audioFloat, srcSampleRate, dstSampleRate) {
    if (srcSampleRate === dstSampleRate) return audioFloat;
    const ratio = srcSampleRate / dstSampleRate;
    const newLength = Math.floor(audioFloat.length / ratio);
    if (newLength <= 0) return new Float32Array(0);

    // 抗混叠：与 resampleLinear 同步实现（详见上方注释）。
    // 2× 过采样完整管线：upsample → anti-image LP → anti-alias LP → decimate
    const input = (srcSampleRate > dstSampleRate && _readEnableAntiAliasing())
        ? _oversample2xAntiAlias(audioFloat, srcSampleRate, dstSampleRate)
        : audioFloat;

    const s = _createSincResampleState(input, srcSampleRate, dstSampleRate, ratio, newLength);
    for (let i = 0; i < newLength; i++) {
        s.out[i] = _resampleOneSample(s, i);

        // 每 N 个样本 yield 一次，让事件循环处理 UI 响应
        if ((i & (RESAMPLE_YIELD_EVERY - 1)) === 0 && i > 0) {
            await new Promise(r => setImmediate(r));
        }
    }
    return s.out;
}

// Kaiser 窗的零阶修正贝塞尔函数 I₀(x) 近似
// Optimized: uses rational approximation for x < 8, asymptotic for x >= 8
function bessel0(x) {
    if (x < 0) x = -x;
    if (x < 3.75) {
        const t = x / 3.75;
        const t2 = t * t;
        return 1 + t2 * (3.5156229 + t2 * (3.0899424 + t2 * (1.2067492
            + t2 * (0.2659732 + t2 * (0.0360768 + t2 * 0.0045813)))));
    }
    const ax = Math.abs(x);
    const y = 3.75 / ax;
    return (Math.exp(ax) / Math.sqrt(ax)) * (0.39894228 + y * (0.01328592
        + y * (0.00225319 + y * (-0.00157565 + y * (0.00916281
        + y * (-0.02057706 + y * (0.02635537 + y * (-0.01647633
        + y * 0.00392377))))))));
}

function bitReversePermute(real, imag) {
    const n = real.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        while (j & bit) {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if (i < j) {
            const tmpR = real[i]; real[i] = real[j]; real[j] = tmpR;
            const tmpI = imag[i]; imag[i] = imag[j]; imag[j] = tmpI;
        }
    }
}

// Radix-2 FFT (in-place, bit-reversed output)
// 注意：预计算的 TWIDDLE_REAL/IMAG 仅对 n == N_FFT 有效。当传入其他尺寸时
// 必须动态计算旋转因子，否则会静默返回错误的频谱（生产路径始终用 N_FFT，
// 但单元测试和未来复用可能传入任意 2 的幂）。
// 蝶形运算为标准 DIT 形式：X[idx1] = t + w*u, X[idx2] = t - w*u
// （位反转在前 → DIT）。先前版本误用 DIF 蝶形 (t-u)*w 搭配 DIT 位反转，
// 对非 DC 信号产生错误频谱。
function fftRadix2(real, imag) {
    const n = real.length;
    const useTable = (n === TWIDDLE_REAL.length * 2);
    bitReversePermute(real, imag);
    for (let len = 2; len <= n; len *= 2) {
        const halfLen = len / 2;
        const step = n / len;
        for (let i = 0; i < n; i += len) {
            for (let j = 0; j < halfLen; j++) {
                const idx1 = i + j;
                const idx2 = i + j + halfLen;
                let wr, wi;
                if (useTable) {
                    wr = TWIDDLE_REAL[j * step];
                    wi = TWIDDLE_IMAG[j * step];
                } else {
                    const theta = -2 * Math.PI * j / len;
                    wr = Math.cos(theta);
                    wi = Math.sin(theta);
                }
                const tReal = real[idx1];
                const tImag = imag[idx1];
                const uReal = real[idx2];
                const uImag = imag[idx2];
                // w * u
                const wuReal = wr * uReal - wi * uImag;
                const wuImag = wr * uImag + wi * uReal;
                real[idx1] = tReal + wuReal;
                imag[idx1] = tImag + wuImag;
                real[idx2] = tReal - wuReal;
                imag[idx2] = tImag - wuImag;
            }
        }
    }
}

// Radix-2 IFFT (in-place, bit-reversed input → standard output)
function ifftRadix2(real, imag) {
    const n = real.length;
    const useTable = (n === TWIDDLE_REAL.length * 2);
    bitReversePermute(real, imag);
    for (let len = 2; len <= n; len *= 2) {
        const halfLen = len / 2;
        const step = n / len;
        for (let i = 0; i < n; i += len) {
            for (let j = 0; j < halfLen; j++) {
                const idx1 = i + j;
                const idx2 = i + j + halfLen;
                let wr, wi;
                if (useTable) {
                    wr = TWIDDLE_REAL[j * step];
                    wi = -TWIDDLE_IMAG[j * step]; // 共轭: 正号
                } else {
                    const theta = 2 * Math.PI * j / len;
                    wr = Math.cos(theta);
                    wi = Math.sin(theta);
                }
                const tReal = real[idx1];
                const tImag = imag[idx1];
                const uReal = real[idx2];
                const uImag = imag[idx2];
                // w_conj * u
                const wuReal = wr * uReal - wi * uImag;
                const wuImag = wr * uImag + wi * uReal;
                real[idx1] = tReal + wuReal;
                imag[idx1] = tImag + wuImag;
                real[idx2] = tReal - wuReal;
                imag[idx2] = tImag - wuImag;
            }
        }
    }
    const invN = 1.0 / n;
    for (let i = 0; i < n; i++) {
        real[i] *= invN;
        imag[i] *= invN;
    }
}

function istftReconstruction(magPhaseData, numFrames, nFft, hopLength, winLength) {
    const numFreqBins = nFft / 2 + 1;
    const magData = new Float32Array(numFrames * numFreqBins);
    const phaseData = new Float32Array(numFrames * numFreqBins);

    for (let f = 0; f < numFrames; f++) {
        for (let k = 0; k < numFreqBins; k++) {
            magData[f * numFreqBins + k] = Math.exp(Math.min(magPhaseData[f * (numFreqBins * 2) + k], 100));
            phaseData[f * numFreqBins + k] = magPhaseData[f * (numFreqBins * 2) + numFreqBins + k];
        }
    }

    // 复用预计算的 Hann 窗（constants.HANN_WINDOW 长度 = N_FFT）；仅当窗长
    // 与 N_FFT 不一致时才按需自建，避免每次重建都分配一份 Float32Array。
    let window = HANN_WINDOW;
    if (winLength !== HANN_WINDOW.length) {
        window = new Float32Array(winLength);
        for (let i = 0; i < winLength; i++) {
            window[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (winLength - 1)));
        }
    }

    const outputLength = (numFrames - 1) * hopLength + winLength;
    const output = new Float32Array(outputLength);
    const windowSum = new Float32Array(outputLength);

    const _ifftReal = new Float32Array(nFft);
    const _ifftImag = new Float32Array(nFft);

    for (let f = 0; f < numFrames; f++) {
        _ifftReal.fill(0);
        _ifftImag.fill(0);

        for (let k = 0; k < numFreqBins; k++) {
            const mag = magData[f * numFreqBins + k];
            const phase = phaseData[f * numFreqBins + k];
            _ifftReal[k] = mag * Math.cos(phase);
            _ifftImag[k] = mag * Math.sin(phase);
        }
        for (let k = numFreqBins; k < nFft; k++) {
            const mirrorK = nFft - k;
            if (mirrorK > 0 && mirrorK < numFreqBins) {
                _ifftReal[k] = _ifftReal[mirrorK];
                _ifftImag[k] = -_ifftImag[mirrorK];
            }
        }

        ifftRadix2(_ifftReal, _ifftImag);

        const frameStart = f * hopLength;
        for (let n = 0; n < winLength; n++) {
            const outIdx = frameStart + n;
            if (outIdx < outputLength) {
                output[outIdx] += _ifftReal[n] * window[n];
                windowSum[outIdx] += window[n] * window[n];
            }
        }
    }

    for (let i = 0; i < outputLength; i++) {
        if (windowSum[i] > 1e-8) {
            output[i] /= windowSum[i];
        }
    }

    return output;
}

function hzToMel(hz) {
    return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel) {
    return 700 * (Math.pow(10, mel / 2595) - 1);
}

// Slaney mel scale (librosa.filters.mel default htk=False), used by the exported
// ONNX mel_transform mel_basis. The exported HTK helpers above are kept for the
// public conversion API; the filterbank must match the model's basis exactly.
function _hzToMelSlaney(hz) {
    const fMin = 0;
    const fSp = 200 / 3;
    const minLogHz = 1000;
    const logStep = Math.log(6.4) / 27;
    const minLogMel = (minLogHz - fMin) / fSp;
    if (hz >= minLogHz) return minLogMel + Math.log(hz / minLogHz) / logStep;
    return (hz - fMin) / fSp;
}

function _melToHzSlaney(mel) {
    const fMin = 0;
    const fSp = 200 / 3;
    const minLogHz = 1000;
    const logStep = Math.log(6.4) / 27;
    const minLogMel = (minLogHz - fMin) / fSp;
    if (mel >= minLogMel) return minLogHz * Math.exp(logStep * (mel - minLogMel));
    return fMin + fSp * mel;
}

function createMelFilterbank(numBands, fftSize, sampleRate, fmin, fmax) {
    const numFftBins = fftSize / 2 + 1;
    // Same geometry as librosa.filters.mel(..., htk=False, norm='slaney'):
    // continuous-frequency triangular filters with area normalization.
    const fftFreqs = new Float64Array(numFftBins);
    for (let k = 0; k < numFftBins; k++) {
        fftFreqs[k] = (k * sampleRate) / fftSize;
    }
    const melMin = _hzToMelSlaney(fmin);
    const melMax = _hzToMelSlaney(fmax);
    const melPoints = new Float64Array(numBands + 2);
    for (let i = 0; i < melPoints.length; i++) {
        melPoints[i] = _melToHzSlaney(melMin + (melMax - melMin) * i / (numBands + 1));
    }
    const fdiff = new Float64Array(numBands + 1);
    for (let i = 0; i <= numBands; i++) fdiff[i] = melPoints[i + 1] - melPoints[i];

    const filterbank = new Float32Array(numBands * numFftBins); // zero-initialized
    for (let m = 0; m < numBands; m++) {
        const lowerStep = fdiff[m];
        const upperStep = fdiff[m + 1];
        const norm = 2 / (melPoints[m + 2] - melPoints[m]);
        const offset = m * numFftBins;
        for (let k = 0; k < numFftBins; k++) {
            const f = fftFreqs[k];
            const lower = (f - melPoints[m]) / lowerStep;
            const upper = (melPoints[m + 2] - f) / upperStep;
            const w = Math.min(lower, upper);
            if (w > 0) filterbank[offset + k] = w * norm;
        }
    }
    return filterbank;
}

// Periodic Hann window (torch.hann_window default periodic=True), matching the
// window constant embedded in mel_transform.onnx. The exported symmetric
// HANN_WINDOW in constants.js is still used by the legacy ISTFT helper.
const MEL_HANN_WINDOW = new Float32Array(N_FFT);
for (let i = 0; i < N_FFT; i++) {
    MEL_HANN_WINDOW[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / N_FFT));
}

// 1920-point real-input FFT plan: N_FFT = 128 * 15. Radix-2 (existing FFT is
// only valid for powers of two) is used on the 128 axis after a 15-point DFT on
// the other axis. Tables/scratches are reused across frames.
let _melFftPlan = null;
function _getMelFftPlan() {
    if (_melFftPlan) return _melFftPlan;
    const N1 = 128;
    const N2 = N_FFT / N1; // 15
    const dftR = new Float64Array(N2 * N2);
    const dftI = new Float64Array(N2 * N2);
    for (let k2 = 0; k2 < N2; k2++) {
        const off = k2 * N2;
        for (let n2 = 0; n2 < N2; n2++) {
            const theta = -2 * Math.PI * n2 * k2 / N2;
            dftR[off + n2] = Math.cos(theta);
            dftI[off + n2] = Math.sin(theta);
        }
    }
    const twR = new Float64Array(N1 * N2);
    const twI = new Float64Array(N1 * N2);
    for (let n1 = 0; n1 < N1; n1++) {
        for (let k2 = 0; k2 < N2; k2++) {
            const theta = -2 * Math.PI * n1 * k2 / N_FFT;
            const idx = n1 * N2 + k2;
            twR[idx] = Math.cos(theta);
            twI[idx] = Math.sin(theta);
        }
    }
    const fftTwR = new Float64Array(N1 / 2);
    const fftTwI = new Float64Array(N1 / 2);
    for (let j = 0; j < N1 / 2; j++) {
        const theta = -2 * Math.PI * j / N1;
        fftTwR[j] = Math.cos(theta);
        fftTwI[j] = Math.sin(theta);
    }
    const bitRev = new Int32Array(N1);
    for (let i = 0; i < N1; i++) {
        let x = i;
        let r = 0;
        for (let b = 0; b < 7; b++) { r = (r << 1) | (x & 1); x >>= 1; }
        bitRev[i] = r;
    }
    _melFftPlan = {
        N1, N2, dftR, dftI, twR, twI, fftTwR, fftTwI, bitRev,
        re: new Float64Array(N1),
        im: new Float64Array(N1),
        ar: new Float64Array(N_FFT),
        ai: new Float64Array(N_FFT),
        samples: new Float64Array(N2),
        frame: new Float64Array(N_FFT),
    };
    return _melFftPlan;
}

function _fftRadix2_128(re, im, plan) {
    const N1 = plan.N1;
    const br = plan.bitRev;
    for (let i = 0; i < N1; i++) {
        const j = br[i];
        if (j > i) {
            const tr = re[i]; re[i] = re[j]; re[j] = tr;
            const ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }
    const twR = plan.fftTwR;
    const twI = plan.fftTwI;
    for (let len = 2; len <= N1; len <<= 1) {
        const half = len >> 1;
        const step = N1 / len;
        for (let i = 0; i < N1; i += len) {
            for (let j = 0; j < half; j++) {
                const tw = j * step;
                const wr = twR[tw];
                const wi = twI[tw];
                const idx1 = i + j;
                const idx2 = idx1 + half;
                const uR = re[idx2];
                const uI = im[idx2];
                const vR = wr * uR - wi * uI;
                const vI = wr * uI + wi * uR;
                const tR = re[idx1];
                const tI = im[idx1];
                re[idx1] = tR + vR;
                im[idx1] = tI + vI;
                re[idx2] = tR - vR;
                im[idx2] = tI - vI;
            }
        }
    }
}

/**
 * Compute one-sided STFT magnitude spectrum (961 bins) of a 1920-sample real
 * frame using a 128×15 mixed-radix FFT. Writes sqrt(re²+im²+1e-9) into out.
 */
function _melFrameMagnitude(frame, plan, out, outOffset) {
    const { N1, N2, dftR, dftI, twR, twI, ar, ai, re, im, samples } = plan;
    for (let n1 = 0; n1 < N1; n1++) {
        for (let n2 = 0; n2 < N2; n2++) samples[n2] = frame[n1 + N1 * n2];
        for (let k2 = 0; k2 < N2; k2++) {
            const off = k2 * N2;
            let sr = 0;
            let si = 0;
            for (let n2 = 0; n2 < N2; n2++) {
                const x = samples[n2];
                sr += x * dftR[off + n2];
                si += x * dftI[off + n2];
            }
            const dst = k2 * N1 + n1;
            ar[dst] = sr;
            ai[dst] = si;
        }
    }
    const numFreqBins = N_FFT / 2 + 1;
    for (let k2 = 0; k2 < N2; k2++) {
        const base = k2 * N1;
        for (let n1 = 0; n1 < N1; n1++) {
            const aR = ar[base + n1];
            const aI = ai[base + n1];
            const tw = n1 * N2 + k2;
            const wr = twR[tw];
            const wi = twI[tw];
            re[n1] = aR * wr - aI * wi;
            im[n1] = aR * wi + aI * wr;
        }
        _fftRadix2_128(re, im, plan);
        for (let k1 = 0; k1 < N1; k1++) {
            const k = k2 + N2 * k1;
            if (k < numFreqBins) {
                const r = re[k1];
                const i = im[k1];
                out[outOffset + k] = Math.sqrt(r * r + i * i + 1e-9);
            }
        }
    }
}

let _cachedMelFilterbankSr = 0;
// CSR representation of the mel filterbank (only non-zero entries per band).
// Reduces the inner mel loop from O(numFreqBins) to O(~triangle_width) per band.
// The dense matrix (~480KB at NUM_MELS x N_FFT/2 bins) is released right after
// the CSR is built — only the sparse representation is retained.
let _cachedMelFilterbankCsr = null; // { values: Float32Array, colIdx: Int32Array, rowPtr: Int32Array }

/**
 * Build a CSR (Compressed Sparse Row) representation of a dense mel filterbank.
 * Each mel triangle has many zero bins; CSR stores only non-zero weights and their bin indices.
 * @param {Float32Array} filterbank - dense filterbank [numBands * numFftBins]
 * @param {number} numBands
 * @param {number} numFftBins
 * @returns {{values: Float32Array, colIdx: Int32Array, rowPtr: Int32Array}}
 */
function buildMelFilterbankCsr(filterbank, numBands, numFftBins) {
    // First pass: count non-zeros per row
    const rowPtr = new Int32Array(numBands + 1);
    for (let m = 0; m < numBands; m++) {
        const fbOffset = m * numFftBins;
        let count = 0;
        for (let k = 0; k < numFftBins; k++) {
            if (filterbank[fbOffset + k] !== 0) count++;
        }
        rowPtr[m + 1] = rowPtr[m] + count;
    }
    const nnz = rowPtr[numBands];
    const values = new Float32Array(nnz);
    const colIdx = new Int32Array(nnz);
    // Second pass: fill values and colIdx
    for (let m = 0; m < numBands; m++) {
        const fbOffset = m * numFftBins;
        let idx = rowPtr[m];
        for (let k = 0; k < numFftBins; k++) {
            const v = filterbank[fbOffset + k];
            if (v !== 0) {
                values[idx] = v;
                colIdx[idx] = k;
                idx++;
            }
        }
    }
    return { values, colIdx, rowPtr };
}

function extractMelSpectrogram(audioFloat, sr) {
    const padLength = (N_FFT - HOP_SIZE) / 2;
    const padded = new Float32Array(audioFloat.length + 2 * padLength);
    for (let i = 0; i < padLength; i++) {
        padded[i] = audioFloat[padLength - i];
        padded[padded.length - 1 - i] = audioFloat[audioFloat.length - 1 - (padLength - i)];
    }
    padded.set(audioFloat, padLength);

    const numFrames = Math.floor((padded.length - N_FFT) / HOP_SIZE) + 1;
    const melBands = NUM_MELS;
    const numFreqBins = N_FFT / 2 + 1;

    // Magnitude spectrum on the exact same 1920/480 STFT grid as mel_transform:
    // periodic Hann, sqrt(re² + im² + 1e-9), 128×15 mixed-radix FFT.
    const plan = _getMelFftPlan();
    const magSpec = new Float32Array(numFrames * numFreqBins);
    for (let f = 0; f < numFrames; f++) {
        const start = f * HOP_SIZE;
        const frame = plan.frame;
        for (let i = 0; i < N_FFT; i++) frame[i] = padded[start + i] * MEL_HANN_WINDOW[i];
        _melFrameMagnitude(frame, plan, magSpec, f * numFreqBins);
    }

    // Use cached mel filterbank CSR (recompute only if sample rate changed).
    // The dense filterbank is dropped as soon as the CSR is built.
    if (_cachedMelFilterbankSr !== sr || !_cachedMelFilterbankCsr) {
        const fmax = sr / 2;
        const denseFilterbank = createMelFilterbank(melBands, N_FFT, sr, 0, Math.min(fmax, 12000));
        _cachedMelFilterbankCsr = buildMelFilterbankCsr(denseFilterbank, melBands, numFreqBins);
        _cachedMelFilterbankSr = sr;
    }
    const melCsr = _cachedMelFilterbankCsr;

    const melSpec = new Float32Array(numFrames * melBands);
    for (let f = 0; f < numFrames; f++) {
        const specOffset = f * numFreqBins;
        for (let m = 0; m < melBands; m++) {
            let sum = 0;
            const rowStart = melCsr.rowPtr[m];
            const rowEnd = melCsr.rowPtr[m + 1];
            for (let idx = rowStart; idx < rowEnd; idx++) {
                sum += magSpec[specOffset + melCsr.colIdx[idx]] * melCsr.values[idx];
            }
            melSpec[f * melBands + m] = Math.log(Math.max(sum, 1e-5));
        }
    }

    const melStd = Math.sqrt(MEL_VAR);
    const invMelStd = 1 / melStd;
    for (let i = 0; i < melSpec.length; i++) {
        melSpec[i] = (melSpec[i] - MEL_MEAN) * invMelStd;
    }

    return { data: melSpec, frames: numFrames, melBands };
}

/**
 * 异步分块版 extractMelSpectrogram：FFT 帧循环与 mel filterbank 应用循环
 * 每 EXTRACT_MEL_YIELD_EVERY 帧插入 setImmediate yield，避免长音频 JS FFT
 * 同步阻塞主线程导致 UI 无响应。
 * 计算逻辑与 extractMelSpectrogram 完全一致，仅插入 yield 点。
 */
const EXTRACT_MEL_YIELD_EVERY = 32;
async function extractMelSpectrogramAsync(audioFloat, sr) {
    const padLength = (N_FFT - HOP_SIZE) / 2;
    const padded = new Float32Array(audioFloat.length + 2 * padLength);
    for (let i = 0; i < padLength; i++) {
        padded[i] = audioFloat[padLength - i];
        padded[padded.length - 1 - i] = audioFloat[audioFloat.length - 1 - (padLength - i)];
    }
    padded.set(audioFloat, padLength);

    const numFrames = Math.floor((padded.length - N_FFT) / HOP_SIZE) + 1;
    const melBands = NUM_MELS;
    const numFreqBins = N_FFT / 2 + 1;

    const plan = _getMelFftPlan();
    const magSpec = new Float32Array(numFrames * numFreqBins);
    for (let f = 0; f < numFrames; f++) {
        const start = f * HOP_SIZE;
        const frame = plan.frame;
        for (let i = 0; i < N_FFT; i++) frame[i] = padded[start + i] * MEL_HANN_WINDOW[i];
        _melFrameMagnitude(frame, plan, magSpec, f * numFreqBins);

        if ((f % EXTRACT_MEL_YIELD_EVERY) === 0 && f > 0) {
            await new Promise(r => setImmediate(r));
        }
    }

    if (_cachedMelFilterbankSr !== sr || !_cachedMelFilterbankCsr) {
        const fmax = sr / 2;
        const denseFilterbank = createMelFilterbank(melBands, N_FFT, sr, 0, Math.min(fmax, 12000));
        _cachedMelFilterbankCsr = buildMelFilterbankCsr(denseFilterbank, melBands, numFreqBins);
        _cachedMelFilterbankSr = sr;
    }
    const melCsr = _cachedMelFilterbankCsr;

    const melSpec = new Float32Array(numFrames * melBands);
    for (let f = 0; f < numFrames; f++) {
        const specOffset = f * numFreqBins;
        for (let m = 0; m < melBands; m++) {
            let sum = 0;
            const rowStart = melCsr.rowPtr[m];
            const rowEnd = melCsr.rowPtr[m + 1];
            for (let idx = rowStart; idx < rowEnd; idx++) {
                sum += magSpec[specOffset + melCsr.colIdx[idx]] * melCsr.values[idx];
            }
            melSpec[f * melBands + m] = Math.log(Math.max(sum, 1e-5));
        }
        if ((f % EXTRACT_MEL_YIELD_EVERY) === 0 && f > 0) {
            await new Promise(r => setImmediate(r));
        }
    }

    const melStd = Math.sqrt(MEL_VAR);
    const invMelStd = 1 / melStd;
    for (let i = 0; i < melSpec.length; i++) {
        melSpec[i] = (melSpec[i] - MEL_MEAN) * invMelStd;
    }

    return { data: melSpec, frames: numFrames, melBands };
}

/**
 * 线性插值将 F0 序列重采样到目标长度（mel 帧率对齐）。
 * mel 帧率 = SAMPLE_RATE / HOP_SIZE = 24000 / 480 = 50Hz；buildF0FrameSequence 已产出该帧率，
 * 此函数仅在 F0 长度与 mel 帧数不一致时做长度对齐（防御性）。
 * @param {Float32Array|Array} src - 源 F0 序列（Hz）
 * @param {number} targetLen - 目标长度（mel 帧数）
 * @returns {Float32Array} 重采样后的 F0 序列
 */
function resizeF0Linear(src, targetLen) {
    const srcArr = src instanceof Float32Array ? src : new Float32Array(src);
    if (targetLen <= 0) return new Float32Array(0);
    if (srcArr.length === 0) return new Float32Array(targetLen);
    if (srcArr.length === targetLen) return srcArr;
    const out = new Float32Array(targetLen);
    const ratio = (srcArr.length - 1) / Math.max(1, targetLen - 1);
    for (let i = 0; i < targetLen; i++) {
        const srcIdx = i * ratio;
        const lo = Math.floor(srcIdx);
        const hi = Math.min(srcArr.length - 1, lo + 1);
        const frac = srcIdx - lo;
        out[i] = srcArr[lo] * (1 - frac) + srcArr[hi] * frac;
    }
    return out;
}

// ---- mel_transform 会话级状态 ----
// 同一个 inference session 上一次推理失败后（典型：TRT-RTX 的 setInputShape 不支持
// 本次参考音频长度），该会话在本进程内被视为不可用，后续直接回落 JS FFT 提取。
// 用 WeakSet 保存 session 对象，会话被释放后条目自动回收。
const _melTransformBroken = new WeakSet();
let _melTransformLastError = '';

/**
 * 读取 mel_transform 输入张量声明的 rank（2D [1, n] 或 3D [1, 1, n]）。
 * 读取失败时按最常见的 2D 处理。
 * @param {Object} session
 * @param {string} inputName
 * @returns {number} 2 或 3
 */
function _melTransformInputRank(session, inputName) {
    try {
        const meta = session.inputMetadata;
        if (Array.isArray(meta)) {
            const hit = meta.find((m) => m.name === inputName);
            const shape = hit && (hit.shape || hit.dims);
            if (Array.isArray(shape) && shape.length === 3) return 3;
        }
    } catch (_) { /* metadata unavailable → default 2D */ }
    return 2;
}

/**
 * 读取某个会话输入声明的浮点类型（'float16' | 'float32'）。
 *
 * 为什么不能直接用全局 isFP16：FP16 精度下 mel_transform 本身就是 FP32 图
 * （fp16 子目录里放的是根目录同一份文件，对齐官方 `model.half(); model.mel.float()`），
 * 此时全局 isFP16=true 但该会话要的是 float32；老版本下载的 fp16 图则是 float16，
 * 由 pipeline/index.js 的 legacy 检测换到 CPU EP。
 * 以会话自己的 inputMetadata 为准，两种情况都不会构造错张量。
 *
 * @param {Object} session
 * @param {string} inputName
 * @param {boolean} fallbackIsFP16 metadata 不可用时的回退（沿用全局精度）
 * @returns {'float16'|'float32'}
 */
function _sessionInputFloatType(session, inputName, fallbackIsFP16) {
    try {
        const meta = session && session.inputMetadata;
        let entry = null;
        if (Array.isArray(meta)) {
            entry = meta.find((m) => m && m.name === inputName) || null;
        } else if (meta && typeof meta === 'object') {
            entry = meta[inputName] || null;
        }
        const t = entry && entry.type;
        if (typeof t === 'string') {
            if (t.includes('float16')) return 'float16';
            if (t.includes('float')) return 'float32';
        }
    } catch (_) { /* 元数据不可用 → 回退全局精度 */ }
    return fallbackIsFP16 ? 'float16' : 'float32';
}

/**
 * 统计数组中的 NaN / Inf 数量。
 * @param {Float32Array} arr
 * @returns {{nan: number, inf: number}}
 */
function _countNonFinite(arr) {
    let nan = 0;
    let inf = 0;
    for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (Number.isNaN(v)) nan++;
        else if (!Number.isFinite(v)) inf++;
    }
    return { nan, inf };
}

/**
 * vocoder 输入的有限性守卫。
 *
 * NaN/Inf mel 进入 GPU 后不会报出有意义的错误：DirectML / TensorRT-RTX 常表现为
 * "execution context enqueue failed"，把真正的根因（上游 diffusion 产出非法值）
 * 掩盖成一句无法定位的话。因此在送进 EP 之前统一拦截：
 *   - 大面积损坏（≥50%）：直接抛出可读错误（新的扩散结果不可能有一半是 NaN）；
 *   - 零星损坏：就地补 0（标准化 mel 的均值≈0，0 是最中性的修复值）并警告，
 *     合成继续，听感只损失极少量分量。
 *
 * 注意：修复必须写进副本，不能污染上游 xt.data（多分片流式路径会复用同一份 mel，
 * 且该 mel 还要参与 chunk 边界的 WSOLA 交叉淡入淡出）。
 *
 * @param {Float32Array} melData
 * @param {number} effectiveTotalFrames
 * @param {string} vocoderType
 * @returns {Float32Array} 保证全为有限值的 mel
 */
function guardMelFinite(melData, effectiveTotalFrames, vocoderType) {
    const src = melData instanceof Float32Array ? melData : new Float32Array(melData);
    const total = src.length;
    if (total === 0) return src;
    const { nan, inf } = _countNonFinite(src);
    if (nan === 0 && inf === 0) return src;
    if ((nan + inf) / total >= 0.5) {
        throw new Error(
            `Vocoder input mel is non-finite (NaN=${nan}, Inf=${inf}, total=${total}, frames=${effectiveTotalFrames}, vocoderType=${vocoderType}): ` +
            'upstream diffusion returned NaN/Inf. Usually a vendor-EP (TensorRT-RTX) engine that cannot serve this input shape — ' +
            'check [TRTRTX] session logs / try another inference device.'
        );
    }
    const fixed = new Float32Array(src);
    for (let i = 0; i < fixed.length; i++) {
        if (!Number.isFinite(fixed[i])) fixed[i] = 0;
    }
    console.warn(`[VocoderDiag] MEL INPUT BEFORE VOCODER HAS NaN/Inf (NaN=${nan}, Inf=${inf}, total=${total}, frames=${effectiveTotalFrames}, vocoderType=${vocoderType}) — patched to 0 to keep synthesis usable`);
    return fixed;
}

// ---- Post-processing class ----

class Postprocessing {
    /**
     * Extract reference mel spectrogram (JS fallback)
     */
    extractRefMel(refAudioWavBuffer) {
        const { data: audioFloat, sampleRate: srcSr } = parseWavBuffer(refAudioWavBuffer);
        const resampled = resampleLinear(audioFloat, srcSr, SAMPLE_RATE);
        const melResult = extractMelSpectrogram(resampled, SAMPLE_RATE);
        return melResult;
    }

    /**
     * 异步版 extractRefMel：使用 resampleLinearAsync + extractMelSpectrogramAsync，
     * 避免长音频 JS FFT 同步阻塞主线程。计算结果与 extractRefMel 一致。
     */
    async extractRefMelAsync(refAudioWavBuffer) {
        const { data: audioFloat, sampleRate: srcSr } = parseWavBuffer(refAudioWavBuffer);
        const resampled = await resampleLinearAsync(audioFloat, srcSr, SAMPLE_RATE);
        const melResult = await extractMelSpectrogramAsync(resampled, SAMPLE_RATE);
        return melResult;
    }

    /**
     * Extract reference mel spectrogram using ONNX mel_transform model
     *
     * mel_transform 在不同精度/导出版本中输入输出名不一致：
     *   - ROOT mel_transform.onnx:  input='audio',     output='mel'
     *   - fp16/mel_transform.onnx:  input='waveform',   output='mel_spectrogram'
     *   - int8/mel_transform.onnx:  input='waveform',   output='output'
     * 这里通过 session.inputNames / outputNames 动态取首个输入/输出名，避免硬编码导致
     * ROOT 模型运行时报 "input 'audio' is missing in 'feeds'"。
     *
     * 同样地，输入的 rank 也有 2D [1, n] 与 3D [1, 1, n] 两种导出形态；rank 不对时
     * TRT-RTX/OpenVINO 引擎会在 IExecutionContext::setInputShape() 处拒绝，因此按
     * session 元数据决定，而不是固定用 2D。
     */
    async extractRefMelOnnx(sessions, refAudioWavBuffer, isFP16, useStaticShapes = false) {
        const { data: audioFloat, sampleRate: srcSr } = parseWavBuffer(refAudioWavBuffer);
        const resampled = await resampleLinearAsync(audioFloat, srcSr, SAMPLE_RATE);
        if (!resampled || resampled.length === 0) {
            // 空参考音频：不要构造长度为 0 的张量（部分 EP 会直接报 invalid dimensions）
            return { data: new Float32Array(0), frames: 0, melBands: MEL_DIM };
        }
        const melSession = sessions.melTransform;
        // 此会话此前已经失败过一次（典型：TRT-RTX 引擎不接受本次参考音频的长度）。
        // 同一个引擎重试必然再次失败，这里直接抛出，让调用方立刻回落到 JS FFT 提取，
        // 避免多分片合成时每个 fragment 都白跑一次 GPU。
        if (_melTransformBroken.has(melSession)) {
            throw new Error(`mel_transform session previously failed ("${_melTransformLastError}"), skipping to JS fallback`);
        }
        // 动态获取输入/输出名（不同导出版本名称不同）
        const melInputName = melSession.inputNames[0];   // 'waveform' | 'audio'
        const melOutputName = melSession.outputNames[0]; // 'mel_spectrogram' | 'mel' | 'output'
        // 精度按会话自身的输入声明取（FP16 精度下该会话可能是根目录的 FP32 版本）
        const floatType = _sessionInputFloatType(melSession, melInputName, isFP16);
        const inputRank = _melTransformInputRank(melSession, melInputName);
        const buildWaveform = (data) => createFloatTensor(
            floatType, data,
            inputRank === 3 ? [1, 1, data.length] : [1, data.length]);
        const runWithFailureMemory = async (waveform) => {
            try {
                return await melSession.run({ [melInputName]: waveform });
            } catch (err) {
                _melTransformBroken.add(melSession);
                _melTransformLastError = String(err.message || err).split('\n')[0].slice(0, 120);
                throw err;
            }
        };
        const NPU_STATIC_NUM_SAMPLES = 240000;
        if (useStaticShapes && resampled.length < NPU_STATIC_NUM_SAMPLES) {
            const padded = new Float32Array(NPU_STATIC_NUM_SAMPLES);
            padded.set(resampled);
            const waveform = buildWaveform(padded);
            const results = await runWithFailureMemory(waveform);
            const melOutput = results[melOutputName];
            const melData = outputToFloat32(melOutput);
            const melDims = melOutput.dims; // 先取 dims 再 dispose，避免 use-after-free
            const actualFrames = Math.ceil(resampled.length / HOP_SIZE);
            const maxFrames = melDims[1];
            const frames = Math.min(actualFrames, maxFrames);
            // 释放输入和输出张量（数据已拷贝到 melData）
            disposeTensor(waveform);
            disposeTensor(melOutput);
            const trimmed = melData.subarray(0, frames * MEL_DIM);
            return { data: trimmed.slice(), frames, melBands: MEL_DIM };
        }
        const waveform = buildWaveform(resampled);
        const results = await runWithFailureMemory(waveform);
        const melOutput = results[melOutputName];
        const melData = outputToFloat32(melOutput);
        const melDims = melOutput.dims; // 先取 dims 再 dispose
        const frames = melDims[1];
        // 释放输入和输出张量（数据已拷贝到 melData）
        disposeTensor(waveform);
        disposeTensor(melOutput);
        return { data: melData, frames, melBands: MEL_DIM };
    }

    /**
     * Run vocoder in chunked mode for long audio（强制串行，支持流式回调）
     *
     * @param {function} [onChunkComplete=null] - chunk 完成回调（流式播放用）
     *        chunkInfo = { chunkIndex, sampleOffset, sampleEnd, audio: Float32Array, totalSamples, isLast }
     *        audio 为该 chunk 贡献的"已确定"音频段（weightSum=1，可直接播放），按顺序拼接即得完整音频。
     */
    async runVocoderChunked(sessions, melData, totalFrames, isFP16, useStaticShapes = false, vocoderType = 'default', f0Data = null, _sifiganStatsMissing = false, onChunkComplete = null, chunkFrames = 0, overlapFramesOverride = 0, skipLoudnorm = false) {
        const _vocoderStartMs = performance.now();
        if (!sessions || !sessions.vocoder) {
            console.error(`[VocoderDiag] CRITICAL: sessions.vocoder is ${sessions ? (sessions.vocoder === undefined ? 'undefined' : 'null') : 'sessions is null'}! Vocoder will throw. sessionEPs=${JSON.stringify(sessions ? Object.keys(sessions) : [])}`);
        }
        if (_readDiagnosticMode()) {
            console.log(`[VocoderDiag] runVocoderChunked START: totalFrames=${totalFrames}, vocoderType=${vocoderType}, isFP16=${isFP16}, melDataLen=${melData.length}`);
        }
        // SiFiGAN mel 帧率（200Hz, hop=120）与 SVS 管线 mel 帧率（50Hz, hop=480）不一致。
        // SiFiGANWrapper 内部 T_audio = T_frames * 120，若直接喂 50Hz mel 会输出 1/4 期望时长。
        // 修复：在 SiFiGAN 路径下将 mel 和 F0 在时间维度 4× 上采样（最近邻），让 SiFiGAN 看到正确帧率。
        // effectiveTotalFrames * SIFIGAN_HOP_SIZE == totalFrames * HOP_SIZE，输出时长与 default vocoder 一致。
        const SIFIGAN_UPSAMPLE_RATIO = vocoderType === 'sifigan' ? (HOP_SIZE / SIFIGAN_HOP_SIZE) : 1;
        let effectiveTotalFrames = totalFrames;
        let effectiveMelData = melData;
        if (SIFIGAN_UPSAMPLE_RATIO > 1) {
            effectiveTotalFrames = totalFrames * SIFIGAN_UPSAMPLE_RATIO;
            // mel 最近邻上采样：每帧重复 SIFIGAN_UPSAMPLE_RATIO 次
            const srcArr = melData instanceof Float32Array ? melData : new Float32Array(melData);
            effectiveMelData = new Float32Array(effectiveTotalFrames * MEL_DIM);
            for (let f = 0; f < totalFrames; f++) {
                const srcOff = f * MEL_DIM;
                for (let r = 0; r < SIFIGAN_UPSAMPLE_RATIO; r++) {
                    const dstOff = (f * SIFIGAN_UPSAMPLE_RATIO + r) * MEL_DIM;
                    effectiveMelData.set(srcArr.subarray(srcOff, srcOff + MEL_DIM), dstOff);
                }
            }
        }
        // 有限性守卫（单 chunk / 多 chunk 两条路径共用）：NaN/Inf mel 送进 EP 只会得到
        // "enqueue failed" 这类无法定位的报错，这里先拦截，详见 guardMelFinite 注释。
        effectiveMelData = guardMelFinite(effectiveMelData, effectiveTotalFrames, vocoderType);

        // vocoder 期望标准化 mel (mean=0, std=1)，与官方 PyTorch soulxsinger.py 一致。
        // 之前的爆炸是 VocosFullWrapper._overlap_add 的 reshape 维度顺序 bug 导致的（已修复）。
        // effectiveMelData 保持扩散模型输出（标准化 mel），不做反标准化。
        const chunkSize = ((chunkFrames && chunkFrames > 0) ? chunkFrames : VOCODER_CHUNK_FRAMES) * SIFIGAN_UPSAMPLE_RATIO;
        // Vocoder 分块重叠帧数：优先使用调用方透传的 overlapFramesOverride（来自
        // settings.vocoderOverlapFrames，范围 8-96），否则回退到 VOCODER_OVERLAP_FRAMES 常量（32）。
        // SiFiGAN 路径下乘以 SIFIGAN_UPSAMPLE_RATIO 以保持与上采样后的 mel 帧率对齐。
        const _baseOverlapFrames = (Number.isFinite(overlapFramesOverride) && overlapFramesOverride >= 8 && overlapFramesOverride <= 96)
            ? Math.floor(overlapFramesOverride)
            : VOCODER_OVERLAP_FRAMES;
        let overlapFrames = _baseOverlapFrames * SIFIGAN_UPSAMPLE_RATIO;
        // 防死循环：overlap 必须小于 chunkSize，否则 framePos = chunkEnd 后
        // 下一块 chunkStart = framePos - overlapFrames 无法前进（姊妹实现
        // diffusion.js 的 _planChunks 有同样的钳制）。最坏情况 overlap 取
        // chunkSize/2，保证每块至少前进 chunkSize/2 ≥ 1 帧。
        if (overlapFrames >= chunkSize) {
            overlapFrames = Math.floor(chunkSize / 2);
        }
        const vocoderHopSize = vocoderType === 'sifigan' ? SIFIGAN_HOP_SIZE : HOP_SIZE;
        const totalSamples = effectiveTotalFrames * vocoderHopSize;
        const output = new Float32Array(totalSamples);
        const t0 = performance.now();
        let floatType = isFP16 ? 'float16' : 'float32';
        // 会话输入契约护栏：mel/f0 张量类型必须与会话声明一致，不能只信 isFP16 标志。
        // W16A32（权重 FP16、输入/激活 FP32）等模型体积与真 FP16 模型相同，检测标志一旦
        // 误判就会给 TRT-RTX 等严格 EP 喂错类型（DML 会隐式插 Cast 掩盖问题，TRT-RTX
        // 直接报 "Unexpected input data type. Actual float16, expected float"）。
        // inputMetadata 在 WinMLSession / onnxruntime-node 上均为数组 [{name,type,shape}]。
        try {
            const rawVocMeta = sessions.vocoder.inputMetadata;
            const vocMeta = Array.isArray(rawVocMeta)
                ? rawVocMeta
                : (rawVocMeta && typeof rawVocMeta === 'object' ? Object.values(rawVocMeta) : []);
            const melContract = vocMeta.find(m => m && m.name === 'mel') || vocMeta[0];
            if (melContract && (melContract.type === 'float16' || melContract.type === 'float32')
                && melContract.type !== floatType) {
                console.warn(`[Vocoder] precision flag isFP16=${isFP16} (${floatType}) conflicts with session mel input ${melContract.type}; feeding ${melContract.type} to match model contract`);
                floatType = melContract.type;
            }
        } catch (_) { /* 无元数据时沿用 isFP16 标志 */ }

        // Yield to event loop to keep window responsive during long DML inference
        // setImmediate 比 setTimeout(0) 快约 4 倍（Windows ~1ms vs ~4ms）
        const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

        const padFloat = (src, len) => {
            if (src.length === len) return src;
            if (src.length > len) return src.subarray(0, len);
            const padded = new Float32Array(len);
            padded.set(src);
            return padded;
        };

        // ---- SiFiGAN 双输入（mel + f0）准备 ----
        // SVS 管线产出 50Hz F0；上采样到 effectiveTotalFrames 与 mel 对齐（SiFiGAN 期望 f0/mel 同帧率）。
        const useSifiganF0 = vocoderType === 'sifigan';
        let effectiveF0 = null;
        if (useSifiganF0) {
            if (f0Data && f0Data.length > 0) {
                const srcArr = f0Data instanceof Float32Array ? f0Data : new Float32Array(f0Data);
                // 先对齐到原始 50Hz totalFrames（防御性线性插值），再 4× 上采样到 effectiveTotalFrames
                const alignedF0 = (srcArr.length === totalFrames) ? srcArr : resizeF0Linear(srcArr, totalFrames);
                if (SIFIGAN_UPSAMPLE_RATIO > 1) {
                    effectiveF0 = new Float32Array(effectiveTotalFrames);
                    const ratio = SIFIGAN_UPSAMPLE_RATIO;
                    // F0 4× 上采样：线性插值（取代最近邻"每帧重复 4 次"）。
                    // 最近邻在 F0 阶跃处产生瞬时跳变，线性插值平滑过渡，消除激励畸变。
                    // mel 上采样保持最近邻（模型训练时即如此），仅 F0 改线性。
                    for (let f = 0; f < totalFrames; f++) {
                        const f0 = alignedF0[f];
                        // 最后一帧无 f+1，clamp 到末尾值（保持常量）。
                        const f1 = (f + 1 < totalFrames) ? alignedF0[f + 1] : f0;
                        for (let r = 0; r < ratio; r++) {
                            const frac = r / ratio;
                            effectiveF0[f * ratio + r] = f0 * (1 - frac) + f1 * frac;
                        }
                    }
                } else {
                    effectiveF0 = alignedF0;
                }
            } else {
                // F0 缺失处理（简化策略）：SiFiGAN 的 f0 是 ONNX 必需输入，无法跳过；
                // 立即报错并提示用户检查 F0 配置，不修改 vocoderType 设置（仅本次推理失败）。
                console.error('[OnnxSVSPipeline] vocoderType=sifigan but F0 missing, falling back to default vocoder for this inference');
                throw new Error('SiFiGAN vocoder requires F0 input but F0 data is missing, please check F0 config (pitchCurveF0 / f0Envelope / notes) or switch to default vocoder');
            }
        }

        // 统计文件缺失已在 _doInit 阶段强制回退默认 vocoder，此处 sifiganStatsMissing 永远为 false。
        // 保留参数仅为接口兼容，运行时不再触发兜底逻辑。

        // 构造 vocoder 输入字典：default → { mel }；sifigan → { mel, f0 }（f0 与 mel 同帧率、同 seq_len）
        const buildVocoderInputs = (melTensor, vocSeqLen, frameOffset, frameCount) => {
            if (!useSifiganF0 || !effectiveF0) {
                return { mel: melTensor };
            }
            // F0 分块：取当前 chunk 对应帧区间，静态形状时 pad 到 vocSeqLen（与 mel 一致）
            let chunkF0;
            if (frameCount >= vocSeqLen) {
                chunkF0 = effectiveF0.subarray(frameOffset, frameOffset + vocSeqLen);
            } else {
                chunkF0 = padFloat(effectiveF0.subarray(frameOffset, frameOffset + frameCount), vocSeqLen);
            }
            const f0Tensor = createFloatTensor(floatType, chunkF0, [1, vocSeqLen, 1]);
            return { mel: melTensor, f0: f0Tensor };
        };

        // 短音频（≤chunkSizeframes ≈ 20.5秒）直接一次性推理，避免分chunks开销
        if (effectiveTotalFrames <= chunkSize) {
            const vocSeqLen = useStaticShapes ? NPU_VOCODER_SEQ_LEN : effectiveTotalFrames;
            const melArr = effectiveMelData instanceof Float32Array ? effectiveMelData : new Float32Array(effectiveMelData);
            const paddedMel = useStaticShapes ? padFloat(melArr, vocSeqLen * MEL_DIM) : melArr;
            const melTensor = createFloatTensor(floatType, paddedMel, [1, vocSeqLen, MEL_DIM]);
            const vocoderInputs = buildVocoderInputs(melTensor, vocSeqLen, 0, effectiveTotalFrames);

            // 诊断：mel 输入的分布统计（标准化 mel，期望 mean≈0 std≈1），受 diagnosticMode 控制。
            // NaN/Inf 检查已统一前移到 guardMelFinite（覆盖单/多 chunk 两条路径），此处不再重复扫描。
            {
                // 采样统计：每 64 个采样取 1 个，避免长音频（如 2000 帧 × 128 = 256000 元素）下全量遍历的开销
                if (_readDiagnosticMode()) {
                    const DIAG_STRIDE = 64;
                    let melMin = Infinity, melMax = -Infinity, melSum = 0, melSumSq = 0;
                    let sampledCount = 0;
                    for (let i = 0; i < paddedMel.length; i += DIAG_STRIDE) {
                        const v = paddedMel[i];
                        if (Number.isNaN(v) || !Number.isFinite(v)) continue;
                        if (v < melMin) melMin = v;
                        if (v > melMax) melMax = v;
                        melSum += v;
                        melSumSq += v * v;
                        sampledCount++;
                    }
                    const melMean = sampledCount > 0 ? melSum / sampledCount : 0;
                    const melStd = sampledCount > 0 ? Math.sqrt(Math.max(0, melSumSq / sampledCount - melMean * melMean)) : 0;
                    console.log(`[VocoderDiag] single-chunk mel stats (sampled 1/${DIAG_STRIDE}): frames=${effectiveTotalFrames}, len=${paddedMel.length}, min=${melMin.toFixed(6)}, max=${melMax.toFixed(6)}, mean=${melMean.toFixed(6)}, std=${melStd.toFixed(6)}`);
                }
            }

            let results;
            try {
                results = await sessions.vocoder.run(vocoderInputs);
            } catch (runErr) {
                disposeTensor(melTensor);
                if (vocoderInputs.f0) disposeTensor(vocoderInputs.f0);
                // OOM / device removed：DML 显存耗尽，抛出带上下文的明确错误，
                // 防止上层误以为合成完毕而播放空声音
                if (isVramOOMError(runErr)) {
                    throw new Error(`Vocoder OOM on single-chunk inference (frames=${effectiveTotalFrames}): ${runErr.message}. Try reducing vocoder chunk frames in settings.`);
                }
                throw runErr;
            }
            await yieldToEventLoop(); // Prevent UI freeze during DML inference
            let outTensor;
            try {
                outTensor = pickVocoderWaveform(results, sessions.vocoder);
            } catch (pickErr) {
                // EP 丢失输出时也要释放本 chunk 输入张量，避免泄漏
                disposeTensor(melTensor);
                if (vocoderInputs.f0) disposeTensor(vocoderInputs.f0);
                throw pickErr;
            }
            const waveform = outputToFloat32(outTensor);
            // 释放单 chunk 的输入和输出张量
            disposeTensor(outTensor);
            disposeTensor(melTensor);
            if (vocoderInputs.f0) disposeTensor(vocoderInputs.f0);
            // 诊断：检查 vocoder 输出
            // NaN/Inf 致命错误 console.error 始终输出；统计采样 console.log 受 diagnosticMode 控制
            {
                let wavNaN = 0, wavInf = 0;
                for (let i = 0; i < waveform.length; i++) {
                    if (Number.isNaN(waveform[i])) wavNaN++;
                    if (!Number.isFinite(waveform[i])) wavInf++;
                }
                const expectedSamples = effectiveTotalFrames * vocoderHopSize;
                if (wavNaN > 0 || wavInf > 0) {
                    console.error(`[VocoderDiag] VOCODER OUTPUT HAS NaN/Inf! NaN=${wavNaN}, Inf=${wavInf - wavNaN}, total=${waveform.length}, expected=${expectedSamples}, frames=${effectiveTotalFrames}, vocoderType=${vocoderType}`);
                }
                if (_readDiagnosticMode()) {
                    let wavZero = 0;
                    for (let i = 0; i < waveform.length; i++) {
                        if (waveform[i] === 0) wavZero++;
                    }
                    console.log(`[VocoderDiag] single-chunk: frames=${effectiveTotalFrames}, vocoderType=${vocoderType}, outputLen=${waveform.length}, expectedLen=${expectedSamples}, NaN=${wavNaN}, zero=${wavZero}/${waveform.length}`);
                }
            }
            // 校验输出：DML 在显存边界可能返回全零/NaN 而不抛错（silent failure）
            validateVocoderOutput(waveform, 0, { silentInputMel: isSilentMel(effectiveMelData) });
            // 诊断：vocoder 输出开头能量分布（排查"第一个 midi 开头缺音"问题）
            // 纯统计采样，受 diagnosticMode 控制
            if (_readDiagnosticMode()) {
                const hopSamples = vocoderHopSize; // 1 mel frame = hopSamples audio samples
                const diagFrames = Math.min(10, Math.floor(waveform.length / hopSamples));
                const parts = [];
                let _totalAbs = 0;
                for (let f = 0; f < diagFrames; f++) {
                    let s = 0;
                    const s0 = f * hopSamples;
                    const s1 = Math.min(s0 + hopSamples, waveform.length);
                    for (let i = s0; i < s1; i++) s += waveform[i] * waveform[i];
                    const rms = Math.sqrt(s / Math.max(1, s1 - s0));
                    _totalAbs += rms;
                    parts.push(`f${f}=${rms.toFixed(5)}`);
                }
                // 同时统计 mel 开头能量（前 5 帧）
                const melParts = [];
                const melDiagFrames = Math.min(5, effectiveTotalFrames);
                for (let f = 0; f < melDiagFrames; f++) {
                    let s = 0;
                    for (let d = 0; d < MEL_DIM; d++) {
                        const v = paddedMel[f * MEL_DIM + d];
                        s += v * v;
                    }
                    melParts.push(`m${f}=${Math.sqrt(s / MEL_DIM).toFixed(5)}`);
                }
                console.log(`[VocoderDiag] single-chunk: frames=${effectiveTotalFrames}, vocoderType=${vocoderType}, melRMS=[${melParts.join(', ')}], wavRMS=[${parts.join(', ')}]`);
            }
            const copyLen = Math.min(waveform.length, totalSamples);
            output.set(waveform.subarray(0, copyLen));
            normalizePeakTo(output);
            // M7: streaming preview consistency — push the peak-normalized
            // chunk to onChunkComplete BEFORE loudnorm, so the streaming
            // preview receives the same peak-normalized audio as the
            // multi-chunk path (which pushes its segments through the shared
            // _applyStreamGain, with loudnorm applied only to the final merged
            // output). The final returned `output` is loudnorm'd below, matching
            // the multi-chunk path's final loudnormFinal. 单 chunk 只有一次推送，
            // 全局归一化与"共享增益"等价。
            if (onChunkComplete) {
                try {
                    onChunkComplete({
                        chunkIndex: 0,
                        sampleOffset: 0,
                        sampleEnd: copyLen,
                        audio: output.slice(0, copyLen),
                        totalSamples: copyLen,
                        isLast: true,
                    });
                } catch (e) {
                    console.warn('[OnnxSVSPipeline] onChunkComplete callback error:', e.message);
                }
            }
            // EBU R128 响度归一化（−14 LUFS）+ true-peak 限制（−1 dBTP）。
            // 受 enableLoudnormFinal 设置控制（默认 true）；关闭时仅走上面的
            // normalizePeakTo(0.95) 峰值归一化（旧行为）。单 chunk 路径在
            // onChunkComplete 推送后统一应用，与多 chunk 路径保持一致。
            // skipLoudnorm=true：由 pipeline 在最终成品上统一执行一次，避免
            // 逐 chunk/segment 独立测响度把整体动态抹平。
            if (!skipLoudnorm && _readEnableLoudnormFinal()) {
                loudnormFinal(output, SAMPLE_RATE);
            }
            if (_readDiagnosticMode()) {
                console.log(`[VocoderDiag] runVocoderChunked END (single-chunk): ${(performance.now() - _vocoderStartMs).toFixed(0)}ms, outputLen=${output.length}`);
            }
            return output;
        }

        // 长音频分chunks推理（流式：每 chunk 创建/推理/释放，避免 GPU 张量累积导致 OOM）
        // framePos 语义：下一个 chunk 的"新数据起始位置"（不含与前一个 chunk 的重叠区）。
        //   chunk 0:   chunkStart=0,                 chunkEnd=chunkSize,      framePos→chunkEnd
        //   chunk N:   chunkStart=framePos-overlap,  chunkEnd=chunkStart+chunkSize, framePos→chunkEnd
        //   末尾 chunk（chunkEnd 被 effectiveTotalFrames 截断）：写入后显式 break，
        //     避免旧逻辑 framePos = chunkEnd - overlapFrames 反复回退导致死循环
        // NOTE: the old Hann-OLA era kept a full-length weightSum[] array and
        // divided the output by it at the end. Every write site assigned the
        // exact constant 1 (WSOLA crossfade weights already sum to 1), so the
        // array (up to ~77MB at the 40000-frame cap) and the final full-length
        // pass were pure overhead. Committed regions are tracked via
        // committedSamples instead.

        const fadeSamples = overlapFrames * vocoderHopSize;
        // WSOLA 分块交叉淡入淡出：取代旧的对称 Hann OLA 窗。
        // 旧 fadeWindow 已移除——WSOLA 内部使用互相关搜索最佳对齐后再做 Hann OLA，
        // 消除有音高信号在 chunk 边界的 flanging/梳状滤波。
        // prevChunkTail 在循环中跨 chunk 维护：每个非末尾 chunk 保存其波形尾部
        // (fadeSamples 长)，下个 chunk 用 WSOLA 与自身头部对齐后写回重叠区。
        let prevChunkTail = null;

        // 第一阶段：仅计算所有 chunk 的边界元数据（不创建张量）。
        // 旧版本在此阶段预创建所有 chunk 的 melTensor/f0Tensor 并存入 chunkSpecs，
        // 导致所有 chunk 的 GPU 输入张量同时驻留显存；加上第二阶段每个 chunk 的
        // 输出张量（results['waveform']）未显式释放，chunk 间累积触发 887A0006
        // (GPU device removed)。现改为：第一阶段只存元数据，第二阶段流式创建+释放。
        const chunkSpecs = [];
        let framePos = 0;
        let chunkIdx = 0;
        while (framePos < effectiveTotalFrames) {
            const isFirst = chunkIdx === 0;
            const chunkStart = isFirst ? 0 : Math.max(0, framePos - overlapFrames);
            const chunkEnd = Math.min(chunkStart + chunkSize, effectiveTotalFrames);
            const currentChunkFrames = chunkEnd - chunkStart;
            const isLast = chunkEnd >= effectiveTotalFrames;
            chunkSpecs.push({ chunkStart, chunkEnd, currentChunkFrames, isFirst, isLast });
            if (isLast) break;
            framePos = chunkEnd;
            chunkIdx++;
        }

        // 第二阶段：强制串行执行 vocoder chunk 推理（流式创建/释放张量）。
        // 注意：DML 后端下，同一个 InferenceSession 并发 run() 会向命令队列交叉提交命令流，
        // 触发 DXGI_ERROR_DEVICE_REMOVED (0x887A0006) — GPU 设备因无效命令被驱动移除。
        // 旧版本 VOC_PARALLEL=2 的 Promise.all 并行已移除，所有 chunk 严格按顺序逐个推理。
        //
        // 张量生命周期：每个 chunk 在循环内创建 melTensor/f0Tensor → 推理 → 提取波形 →
        // 立即解除输入/输出张量的 JS 引用（data 置空 + 变量置 null），并额外 yield 一次
        // 给 V8 GC 回收 native 资源。否则 chunk 间累积的 GPU 张量会耗尽显存导致后续 chunk OOM。
        // 流式播放：每完成一个 chunk，通过 onChunkComplete 推送"已确定"的音频段（weightSum=1）。
        //
        // 错误处理：每个 chunk 的 vocoder.run() 都包 try/catch。
        // - OOM / device removed：立即抛出明确错误，阻止后续 chunk 继续浪费 GPU 时间，
        //   同时防止 onChunkComplete 推送部分音频后中段失败导致应用误判合成完毕。
        // - 输出校验：DML 在显存边界可能不抛错而是返回全零/NaN 波形（silent failure），
        //   validateVocoderOutput 拦截此类无效输出。
        const totalChunkCount = chunkSpecs.length;
        let committedSamples = 0;
        // 流式推送的共享增益状态（跨 chunk 保持，见 _applyStreamGain 注释）。
        const streamGain = { gain: 1 };
        for (let i = 0; i < totalChunkCount; i++) {
            const spec = chunkSpecs[i];
            crashLog.step('vocoder.chunk', { chunk: i, totalChunks: totalChunkCount, frames: spec.currentChunkFrames, start: spec.chunkStart, end: spec.chunkEnd, vocoderType, fp16: !!isFP16 });
            // 流式创建当前 chunk 的输入张量（不预存到 chunkSpecs）。
            // 直接在 effectiveMelData 上取视图：静态形状路径 padFloat 会复制到
            // 定长缓冲；动态 float16 路径 createFloatTensor 内部转换时复制；
            // 动态 float32 路径张量直接包装该视图（run 期间源数据不会被修改），
            // 省去每 chunk 一次全长中间拷贝。
            const melSub = effectiveMelData.subarray(spec.chunkStart * MEL_DIM, spec.chunkEnd * MEL_DIM);
            const vocSeqLen = useStaticShapes ? NPU_VOCODER_SEQ_LEN : spec.currentChunkFrames;
            const paddedChunk = useStaticShapes ? padFloat(melSub, vocSeqLen * MEL_DIM) : melSub;
            const melTensor = createFloatTensor(floatType, paddedChunk, [1, vocSeqLen, MEL_DIM]);
            const vocoderInputs = buildVocoderInputs(melTensor, vocSeqLen, spec.chunkStart, spec.currentChunkFrames);

            let results;
            try {
                results = await sessions.vocoder.run(vocoderInputs);
            } catch (runErr) {
                // 推理失败也要释放当前 chunk 输入张量，避免后续重试时累积
                disposeTensor(melTensor);
                if (vocoderInputs.f0) disposeTensor(vocoderInputs.f0);
                if (isVramOOMError(runErr)) {
                    throw new Error(`Vocoder OOM at chunk ${i}/${totalChunkCount} (frames=${spec.currentChunkFrames}, offset=${spec.chunkStart}): ${runErr.message}. Try reducing vocoder chunk frames in settings.`);
                }
                throw new Error(`Vocoder inference failed at chunk ${i}/${totalChunkCount}: ${runErr.message}`);
            }
            await yieldToEventLoop(); // Prevent UI freeze between vocoder chunks

            let outTensor;
            try {
                outTensor = pickVocoderWaveform(results, sessions.vocoder);
            } catch (pickErr) {
                // EP 丢失输出时也要释放本 chunk 输入张量，避免跨 chunk 泄漏
                disposeTensor(melTensor);
                if (vocoderInputs.f0) disposeTensor(vocoderInputs.f0);
                throw pickErr;
            }
            const waveform = outputToFloat32(outTensor);
            // 立即释放 ONNX 输出张量与输入张量：解除 JS 引用，让 V8 GC 回收 native 资源。
            // DML 后端 GPU 张量依赖 finalizer 异步释放，多个 chunk 累积会导致后续 chunk OOM。
            disposeTensor(outTensor);
            disposeTensor(melTensor);
            if (vocoderInputs.f0) disposeTensor(vocoderInputs.f0);
            results = null;
            // chunk 间 GPU 排空：非末尾 chunk 时调用自适应排空（实际仅 setImmediate
            // 让出一轮事件循环，不做墙钟等待）。OOM 标志由 pipeline/index.js 的
            // OOM catch 通过 markGpuOom() 设置，下一次调用仅消费标志、不延长等待。
            if (i < totalChunkCount - 1) {
                await gpuDrainAdaptive();
            } else {
                await yieldToEventLoop();
            }

            // 校验输出：拦截 DML silent failure（全零/NaN）
            // melSub 是本 chunk 的原始 mel（不含静态形状补零，补零会把「静音」判成有能量）。
            validateVocoderOutput(waveform, i, { silentInputMel: isSilentMel(melSub) });
            // 诊断：首 chunk 输出开头能量分布（排查"第一个 midi 开头缺音"问题）
            // 纯统计采样，受 diagnosticMode 控制
            if (spec.isFirst && _readDiagnosticMode()) {
                const hopSamples = vocoderHopSize;
                const diagFrames = Math.min(10, Math.floor(waveform.length / hopSamples));
                const parts = [];
                for (let f = 0; f < diagFrames; f++) {
                    let s = 0;
                    const s0 = f * hopSamples;
                    const s1 = Math.min(s0 + hopSamples, waveform.length);
                    for (let k = s0; k < s1; k++) s += waveform[k] * waveform[k];
                    parts.push(`f${f}=${Math.sqrt(s / Math.max(1, s1 - s0)).toFixed(5)}`);
                }
                // mel 开头能量（前 5 帧）
                const melParts = [];
                const melDiagFrames = Math.min(5, spec.currentChunkFrames);
                for (let f = 0; f < melDiagFrames; f++) {
                    let s = 0;
                    for (let d = 0; d < MEL_DIM; d++) {
                        const v = paddedChunk[f * MEL_DIM + d];
                        s += v * v;
                    }
                    melParts.push(`m${f}=${Math.sqrt(s / MEL_DIM).toFixed(5)}`);
                }
                // 完整 mel 输入统计（整个 chunk，采样 1/64 降低开销）
                {
                    const DIAG_STRIDE = 64;
                    let melMin = Infinity, melMax = -Infinity, melSum = 0, melSumSq = 0;
                    let sampledCount = 0;
                    const melLen = paddedChunk.length;
                    for (let i2 = 0; i2 < melLen; i2 += DIAG_STRIDE) {
                        const v = paddedChunk[i2];
                        if (v < melMin) melMin = v;
                        if (v > melMax) melMax = v;
                        melSum += v;
                        melSumSq += v * v;
                        sampledCount++;
                    }
                    const melMean = sampledCount > 0 ? melSum / sampledCount : 0;
                    const melStd = sampledCount > 0 ? Math.sqrt(Math.max(0, melSumSq / sampledCount - melMean * melMean)) : 0;
                    console.log(`[VocoderDiag] chunk0 FULL mel stats (sampled 1/${DIAG_STRIDE}): frames=${spec.currentChunkFrames}, len=${melLen}, min=${melMin.toFixed(6)}, max=${melMax.toFixed(6)}, mean=${melMean.toFixed(6)}, std=${melStd.toFixed(6)}`);
                }
                console.log(`[VocoderDiag] chunk0: chunkFrames=${spec.currentChunkFrames}, vocoderType=${vocoderType}, melRMS=[${melParts.join(', ')}], wavRMS=[${parts.join(', ')}]`);
            }
            const writeStart = spec.chunkStart * vocoderHopSize;
            const writeLen = Math.min(waveform.length, totalSamples - writeStart);
            // WSOLA 交叉淡入淡出写回：
            // - 首 chunk 或样本不足：直接整段写入（weight=1）。
            // - 非首 chunk 且 prevChunkTail/currHead 均有足够样本：WSOLA 对齐后写入重叠区
            //   （覆盖前一 chunk 尾部贡献），再写入非重叠区。
            // - 非末 chunk：保存尾部 fadeSamples 样本到 prevChunkTail 供下个 chunk WSOLA。
            const overlapWriteLen = Math.min(fadeSamples, writeLen);
            const canWsola = !spec.isFirst && prevChunkTail && overlapWriteLen > 0 &&
                prevChunkTail.length >= overlapWriteLen && waveform.length >= overlapWriteLen;
            if (canWsola) {
                const currChunkHead = waveform.subarray(0, overlapWriteLen);
                const wsolaResult = wsolaCrossfade(prevChunkTail, currChunkHead, overlapWriteLen, SAMPLE_RATE);
                // 重叠区：逐样本生成的 WSOLA 结果，一次原生 memcpy 写回。
                const overlapCopy = Math.min(overlapWriteLen, totalSamples - writeStart);
                if (overlapCopy > 0) {
                    output.set(wsolaResult.subarray(0, overlapCopy), writeStart);
                }
                // 重叠区之后的稳定区：原生 memcpy（原为逐样本标量循环，
                // 每 chunk 可达约 49 万次赋值）。
                const stableStart = writeStart + overlapWriteLen;
                const stableCopy = Math.min(writeLen - overlapWriteLen, totalSamples - stableStart);
                if (stableCopy > 0) {
                    output.set(waveform.subarray(overlapWriteLen, overlapWriteLen + stableCopy), stableStart);
                }
            } else {
                const copyLen = Math.min(writeLen, totalSamples - writeStart);
                if (copyLen > 0) {
                    output.set(waveform.subarray(0, copyLen), writeStart);
                }
            }
            // 保存尾部供下个 chunk WSOLA 对齐（仅非末尾 chunk 且样本足够）。
            // waveform 是本 chunk 独有的全新数组且之后只读，subarray 视图即可，
            // 无需 slice 复制。
            if (!spec.isLast && fadeSamples > 0 && waveform.length >= fadeSamples) {
                prevChunkTail = waveform.subarray(waveform.length - fadeSamples);
            }

            // 流式推送：推送 [committedSamples, stableEnd]（weightSum=1，overlap crossfade 权重和为 1）
            // - 首 chunk：stableEnd = (isLast ? chunkEnd : chunkEnd - overlapFrames) * vocoderHopSize
            // - 中间 chunk：包含头部 overlap 的 crossfade 结果 + 稳定段（weightSum=1）
            // - 末 chunk：stableEnd = chunkEnd * vocoderHopSize（尾部无 fade）
            // 注意：推送前按"整条流共享一个增益系数"缩放（_applyStreamGain），
            // 而不是每个 chunk 独立归一化 —— 后者会把段间相对电平抹平并在推送切点
            // 制造阶跃（详见 _applyStreamGain 注释）。最终 output 自身不被推送缩放影响，
            // 循环结束后仍统一 normalizePeakTo + loudnormFinal。
            if (onChunkComplete) {
                const stableEndFrames = spec.isLast ? spec.chunkEnd : (spec.chunkEnd - overlapFrames);
                const stableEnd = Math.min(stableEndFrames * vocoderHopSize, totalSamples);
                if (stableEnd > committedSamples) {
                    const chunkAudio = output.slice(committedSamples, stableEnd);
                    _applyStreamGain(chunkAudio, streamGain);
                    try {
                        onChunkComplete({
                            chunkIndex: i,
                            sampleOffset: committedSamples,
                            sampleEnd: stableEnd,
                            audio: chunkAudio,
                            totalSamples,
                            isLast: spec.isLast,
                        });
                    } catch (e) {
                        console.warn('[OnnxSVSPipeline] onChunkComplete callback error:', e.message);
                    }
                    committedSamples = stableEnd;
                }
            }
        }

        normalizePeakTo(output, totalSamples);

        // EBU R128 响度归一化（−14 LUFS）+ true-peak 限制（−1 dBTP）。
        // 受 enableLoudnormFinal 设置控制（默认 true）；关闭时仅走上面的
        // normalizePeakTo(0.95) 峰值归一化（旧行为）。多 chunk 路径在所有
        // chunk 合并归一化后统一应用，避免逐 chunk 响度跳变。
        // skipLoudnorm=true：由调用方在整曲/整分片混音完成后统一应用一次。
        if (!skipLoudnorm && _readEnableLoudnormFinal()) {
            loudnormFinal(output, SAMPLE_RATE);
        }

        const elapsed = performance.now() - t0;
        const logFrames = SIFIGAN_UPSAMPLE_RATIO > 1 ? `${effectiveTotalFrames} (${totalFrames}x${SIFIGAN_UPSAMPLE_RATIO})` : `${totalFrames}`;
        console.log(`[OnnxSVSPipeline] Vocoder chunked: ${logFrames} frames, ${totalChunkCount} chunks (serial, streaming), ${elapsed.toFixed(0)}ms`);
        if (_readDiagnosticMode()) {
            console.log(`[VocoderDiag] runVocoderChunked END (multi-chunk): ${(performance.now() - _vocoderStartMs).toFixed(0)}ms, outputLen=${output.length}`);
        }
        return output;
    }

    /**
     * Extract F0 from WAV buffer (simple autocorrelation)
     */
    extractRefF0FromWav(wavBuffer) {
        const { data: audioFloat, sampleRate: srcSr } = parseWavBuffer(wavBuffer);
        const resampled = resampleLinear(audioFloat, srcSr, SAMPLE_RATE);
        const f0 = new Float32Array(Math.floor(resampled.length / HOP_SIZE));
        const minRms = 0.01;
        const frameSize = HOP_SIZE;
        const minLag = Math.floor(SAMPLE_RATE / 1000);
        const maxLag = Math.floor(SAMPLE_RATE / 50);
        for (let i = 0; i < f0.length; i++) {
            const start = i * frameSize;
            // P2-2：自相关核心抽到 _autocorrBestLag（平方和前缀表，约 2× 提速）
            const { bestLag, bestCorr } = _autocorrBestLag(
                resampled, start, frameSize, minLag, maxLag, minRms
            );
            if (bestCorr > 0.3 && bestLag > 0) {
                f0[i] = SAMPLE_RATE / bestLag;
            } else {
                f0[i] = 0;
            }
        }
        return f0;
    }

    /**
     * 异步版 extractRefF0FromWav：使用 resampleLinearAsync + 帧循环 yield，
     * 避免长音频自相关计算同步阻塞主线程。计算逻辑与 extractRefF0FromWav 一致。
     */
    async extractRefF0FromWavAsync(wavBuffer) {
        const { data: audioFloat, sampleRate: srcSr } = parseWavBuffer(wavBuffer);
        const resampled = await resampleLinearAsync(audioFloat, srcSr, SAMPLE_RATE);
        const f0 = new Float32Array(Math.floor(resampled.length / HOP_SIZE));
        const minRms = 0.01;
        const frameSize = HOP_SIZE;
        const EXTRACT_F0_YIELD_EVERY = 32;
        const minLag = Math.floor(SAMPLE_RATE / 1000);
        const maxLag = Math.floor(SAMPLE_RATE / 50);
        for (let i = 0; i < f0.length; i++) {
            const start = i * frameSize;
            // 与同步版共用同一个自相关核心，两份实现不再各写一遍（审查项 2.2）
            const { bestLag, bestCorr } = _autocorrBestLag(
                resampled, start, frameSize, minLag, maxLag, minRms
            );
            if (bestCorr > 0.3 && bestLag > 0) {
                f0[i] = SAMPLE_RATE / bestLag;
            } else {
                f0[i] = 0;
            }
            if ((i % EXTRACT_F0_YIELD_EVERY) === 0 && i > 0) {
                await new Promise(r => setImmediate(r));
            }
        }
        return f0;
    }

    /**
     * Extract reference note pitches from WAV buffer
     */
    extractRefNotePitches(wavBuffer) {
        try {
            const f0 = this.extractRefF0FromWav(wavBuffer);
            if (!f0 || f0.length === 0) return null;
            const notePitches = [];
            for (let i = 0; i < f0.length; i++) {
                if (f0[i] > 0) {
                    const midi = 69 + 12 * Math.log2(f0[i] / 440);
                    if (midi >= 24 && midi <= 108) {
                        notePitches.push(midi);
                    }
                }
            }
            return notePitches.length > 0 ? notePitches : null;
        } catch (_e) {
            return null;
        }
    }

    /**
     * 异步版 extractRefNotePitches：使用 extractRefF0FromWavAsync，
     * 避免长音频自相关同步阻塞主线程。
     */
    async extractRefNotePitchesAsync(wavBuffer) {
        try {
            const f0 = await this.extractRefF0FromWavAsync(wavBuffer);
            if (!f0 || f0.length === 0) return null;
            const notePitches = [];
            for (let i = 0; i < f0.length; i++) {
                if (f0[i] > 0) {
                    const midi = 69 + 12 * Math.log2(f0[i] / 440);
                    if (midi >= 24 && midi <= 108) {
                        notePitches.push(midi);
                    }
                }
            }
            return notePitches.length > 0 ? notePitches : null;
        } catch (_e) {
            return null;
        }
    }
}

/**
 * 单帧自相关基频估计 —— 参考音频 F0 提取的热路径（同步版与异步版共用）。
 *
 * P2-2 性能修复：原实现把 energy 的累加写在 lag 循环**内部**，而
 * `energy = Σ x[start+j]²` 与 lag 无关（只有帧紧贴音频末尾、累加长度被
 * `resampled.length - start - lag` 截断时才随 lag 变化）。于是同一段平方和被
 * 重复累加 (maxLag - minLag + 1) ≈ 457 次，直接浪费约一半算力。
 *
 * 这里改用平方和前缀表：energy 变成 O(1) 查表，内层循环只剩 corr 的乘加，
 * 整体约 2× 提速，且浮点累加顺序与原来一致（前缀表同样按 j 递增累加），
 * 数值结果与旧实现逐位相同。
 *
 * @param {Float32Array} resampled 已重采样到 SAMPLE_RATE 的音频
 * @param {number} start 帧起始采样下标
 * @param {number} frameSize 帧长
 * @param {number} minLag 最小滞后（对应最高频率）
 * @param {number} maxLag 最大滞后（对应最低频率）
 * @param {number} minRms 低于该 RMS 直接判定为静音帧，跳过自相关
 * @returns {{bestLag:number, bestCorr:number, rms:number}}
 */
// _autocorrBestLag 复用的平方和前缀表缓冲（避免每帧一次 Float64Array 分配）
let _prefixSqBuf = new Float64Array(0);

function _autocorrBestLag(resampled, start, frameSize, minLag, maxLag, minRms = 0.01) {
    const maxN = Math.min(frameSize, resampled.length - start);
    if (maxN <= 0) return { bestLag: 0, bestCorr: 0, rms: 0 };

    // 平方和前缀表：prefixSq[k] = Σ_{j<k} x[start+j]²
    // 每帧都新建一个 Float64Array(frameSize+1) 会把省下来的算力又交给了 GC，
    // 因此复用模块级缓冲（本函数内部无 await，不存在重入）。
    if (_prefixSqBuf.length < maxN + 1) _prefixSqBuf = new Float64Array(maxN + 1);
    const prefixSq = _prefixSqBuf;
    for (let j = 0; j < maxN; j++) {
        const v = resampled[start + j];
        prefixSq[j + 1] = prefixSq[j] + v * v;
    }

    // RMS 顺带从前缀表得出，省掉原来的第二次遍历
    const rms = Math.sqrt(prefixSq[maxN] / maxN);
    if (rms < minRms) return { bestLag: 0, bestCorr: 0, rms };

    let bestLag = 0;
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
        const n = Math.min(frameSize, resampled.length - start - lag);
        if (n <= 0) break;
        let corr = 0;
        for (let j = 0; j < n; j++) {
            corr += resampled[start + j] * resampled[start + j + lag];
        }
        const energy = prefixSq[n];
        if (energy > 0) corr /= energy;
        if (corr > bestCorr) {
            bestCorr = corr;
            bestLag = lag;
        }
    }
    return { bestLag, bestCorr, rms };
}

module.exports = {
    Postprocessing,
    parseWavBuffer,
    resampleLinear,
    resampleLinearAsync,
    bessel0,
    bitReversePermute,
    fftRadix2,
    ifftRadix2,
    istftReconstruction,
    hzToMel,
    melToHz,
    createMelFilterbank,
    extractMelSpectrogram,
    extractMelSpectrogramAsync,
    validateVocoderOutput,
    isSilentMel,
    isVramOOMError,
    guardMelFinite,
    applyFinalOutputGain,
    __test: {
        countNonFinite: _countNonFinite,
        melTransformInputRank: _melTransformInputRank,
        sessionInputFloatType: _sessionInputFloatType,
        autocorrBestLag: _autocorrBestLag,
        // 抗混叠管线 / 流式共享增益：供单测直接验证增益与跨段连续性
        oversample2xAntiAlias: _oversample2xAntiAlias,
        applyStreamGain: _applyStreamGain,
    },
};
