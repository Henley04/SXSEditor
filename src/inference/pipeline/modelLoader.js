// Detect test/CI environment to skip verbose ORT debug logging that would
// pollute test output and keep the event loop alive. Mocha sets neither
// NODE_ENV nor a dedicated flag, so check argv for the mocha binary.
const _IS_TEST_ENV = process.env.CI === 'true' ||
    process.argv.some(a => /\b_?mocha\b/.test(a));

// Set log level BEFORE requiring onnxruntime-node!
// (ORT initializes once when module is loaded, must set logLevel first)
const _ORT_DEBUG_ENABLED = !_IS_TEST_ENV && process.env.SXSEDITOR_ORT_DEBUG === '1';
if (_ORT_DEBUG_ENABLED) {
    process.env.ORT_DML_DEBUG = '1';
    process.env.ORT_LOGGING_LEVEL = '0';
} else {
    process.env.ORT_DML_DEBUG = '0';
    process.env.ORT_LOGGING_LEVEL = '2';
}

const path = require('node:path');
const fs = require('node:fs');
// 崩溃安全日志：worker 内已安装时写盘，主进程/测试里是 no-op。
const crashLog = require('../workerCrashLog');
// 惰性 ORT：native addon 的加载推迟到首次真正访问 ort.* 时（见 ortRuntime.js）。
// 此前这里是顶层 require —— 它位于 SVS 管线的必经路径上，冷启动时只要 require 了
// pipeline 就等于把 ORT 及其 DML/WinML 依赖 DLL 全部拉起。
const { lazyOrt: ort, getOrt } = require('../ortRuntime.js');

// ORT 日志级别只能设在**真实模块**上（ort.env 来自 external 的 onnxruntime-node
// 的 onnxruntime-common），而惰性化之后模块在这一刻还没加载。
// 因此改为"首次真正建 session 之前"再设置，由 ensureOrtEnv() 保证只做一次。
let _ortEnvConfigured = false;
function ensureOrtEnv() {
    const realOrt = getOrt();
    if (_ortEnvConfigured) return realOrt;
    _ortEnvConfigured = true;
    if (!_IS_TEST_ENV) {
        realOrt.env.logLevel = _ORT_DEBUG_ENABLED ? 'verbose' : 'warning';
        realOrt.env.debug = _ORT_DEBUG_ENABLED;
    }
    return realOrt;
}
const { getGraphicsCached } = require('../../utils/gpuCache');
const { ensureGPUInfo } = require('../../main/gpuInfo');
const { classifyDevice } = require('../../utils/deviceClassifier');
const { EMBED_DIM, MEL_DIM, COND_DIM, SAMPLE_RATE, MODEL_SIZES, MODEL_GROUPS, NPU_STATIC_SEQ_LEN } = require('./constants');
const { buildSessionOptions } = require('../shared/ortOptions');
const { isCpuOnlyBackend } = require('../shared/epPolicy');
const { float32ToF16Buffer } = require('./utils');
const { requestInference } = require('./webnnIpc');
// 跨进程重启的 dummy 校验结果缓存（EP + 模型 + 模型版本为判定依据）。
const sessionValidationCache = require('./sessionValidationCache');

// Flush ORT debug buffer to console after model loading
function flushOrtDebugLogs() {
    if (ortDebugBuffer.length > 0) {
        console.log('\n[ORT Native Debug Output] ==================================================');
        const lines = ortDebugBuffer.split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed) {
                console.log(`[ORT] ${trimmed}`);
            }
        }
        console.log('[ORT Native Debug Output] ==================================================\n');
        ortDebugBuffer = '';
    }
}
globalThis._flushOrtDebugLogs = flushOrtDebugLogs;

// Intercept C++ stderr from onnxruntime to capture verbose debug logs.
// Skipped in test/CI to avoid capturing test console.error/warn output and
// to prevent the periodic flush timer from polluting test output.
let ortDebugBuffer = '';
if (_ORT_DEBUG_ENABLED) {
    console.log('[OnnxSVSPipeline] ONNX Runtime debug logging enabled by SXSEDITOR_ORT_DEBUG=1');

    // (ORT logs go to native stderr, not to Node.js console.log)
    const iconv = require('iconv-lite');
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = function(chunk, encoding, callback) {
        if (typeof chunk === 'string') {
            ortDebugBuffer += chunk;
        } else if (Buffer.isBuffer(chunk)) {
            ortDebugBuffer += iconv.decode(chunk, process.platform === 'win32' ? 'gbk' : 'utf-8');
        }
        return origStderrWrite(chunk, encoding, callback);
    };

    // Also dump ORT debug logs every 30 seconds to avoid missing important logs.
    // .unref() ensures the timer does not keep the Node.js event loop alive,
    // which would otherwise prevent mocha (and other short-lived processes) from
    // exiting after all work is done.
    const _ortDebugFlushTimer = setInterval(() => {
        if (ortDebugBuffer.length > 0) {
            flushOrtDebugLogs();
        }
    }, 30000);
    _ortDebugFlushTimer.unref();
}

/**
 * 获取主窗口的 webContents（WebNN IPC 必须发送到主窗口，因为只有主窗口注册了 WebNN 处理器）
 * 通过 windowManager 模块获取主窗口引用（避免直接 require 导致的循环依赖）
 */
let _getMainWindowRef = null;
function getMainWindowWebContents() {
    const { BrowserWindow } = require('electron');
    // 尝试通过 windowManager 获取主窗口
    if (!_getMainWindowRef) {
        try {
            _getMainWindowRef = require('../../main/windowManager').getMainWindow;
        } catch (_) { _getMainWindowRef = null; }
    }
    if (_getMainWindowRef) {
        const mainWin = _getMainWindowRef();
        if (mainWin && !mainWin.isDestroyed()) return mainWin.webContents;
    }
    // Fallback: 遍历所有窗口，跳过分片编辑器等子窗口
    const wins = BrowserWindow.getAllWindows();
    for (const w of wins) {
        if (!w.isDestroyed() && w.webContents) return w.webContents;
    }
    return null;
}

const DUMMY_TEST_INPUTS_FP32 = {
    noteTextEncoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([1n, 2n, 3n]), [1, 3]) },
    notePitchEncoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([60n, 62n, 64n]), [1, 3]) },
    noteTypeEncoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([0n, 0n, 0n]), [1, 3]) },
    f0Encoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([100n, 100n, 100n]), [1, 3]) },
    preflow: { features: new ort.Tensor('float32', new Float32Array(3 * EMBED_DIM), [1, 3, EMBED_DIM]) },
    condEmb: { cond_code: new ort.Tensor('float32', new Float32Array(3 * EMBED_DIM), [1, 3, EMBED_DIM]) },
    diffStep: {
        xt_input: new ort.Tensor('float32', new Float32Array(3 * MEL_DIM), [1, 3, MEL_DIM]),
        t: new ort.Tensor('float32', new Float32Array([0.5]), [1]),
        cond: new ort.Tensor('float32', new Float32Array(3 * COND_DIM), [1, 3, COND_DIM]),
        xt_mask: new ort.Tensor('float32', new Float32Array([1, 1, 1]), [1, 3]),
    },
    vocoder: { mel: new ort.Tensor('float32', new Float32Array(3 * MEL_DIM), [1, 3, MEL_DIM]) },
    // SiFiGAN 双输入验证：mel + f0（sessionKey 仍为 'vocoder'，通过 overrideDummyInputs 传入）
    sifigan: {
        mel: new ort.Tensor('float32', new Float32Array(3 * MEL_DIM), [1, 3, MEL_DIM]),
        f0: new ort.Tensor('float32', new Float32Array(3), [1, 3, 1]),
    },
    melTransform: { audio: new ort.Tensor('float32', new Float32Array(SAMPLE_RATE), [1, SAMPLE_RATE]) },
};

const DUMMY_TEST_INPUTS_FP16 = {
    noteTextEncoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([1n, 2n, 3n]), [1, 3]) },
    notePitchEncoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([60n, 62n, 64n]), [1, 3]) },
    noteTypeEncoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([0n, 0n, 0n]), [1, 3]) },
    f0Encoder: { input_ids: new ort.Tensor('int64', BigInt64Array.from([100n, 100n, 100n]), [1, 3]) },
    preflow: { features: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(3 * EMBED_DIM)), [1, 3, EMBED_DIM]) },
    condEmb: { cond_code: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(3 * EMBED_DIM)), [1, 3, EMBED_DIM]) },
    diffStep: {
        xt_input: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(3 * MEL_DIM)), [1, 3, MEL_DIM]),
        t: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array([0.5])), [1]),
        cond: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(3 * COND_DIM)), [1, 3, COND_DIM]),
        xt_mask: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array([1, 1, 1])), [1, 3]),
    },
    vocoder: { mel: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(3 * MEL_DIM)), [1, 3, MEL_DIM]) },
    // SiFiGAN 双输入验证（FP16）
    sifigan: {
        mel: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(3 * MEL_DIM)), [1, 3, MEL_DIM]),
        f0: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(3)), [1, 3, 1]),
    },
    melTransform: { audio: new ort.Tensor('float16', float32ToF16Buffer(new Float32Array(SAMPLE_RATE)), [1, SAMPLE_RATE]) },
};

// NPU 静态形状模型的验证输入（维度固定为 NPU_STATIC_SEQ_LEN=2048）
const DUMMY_TEST_INPUTS_NPU = {
    noteTextEncoder: { input_ids: new ort.Tensor('int64', new BigInt64Array(NPU_STATIC_SEQ_LEN), [1, NPU_STATIC_SEQ_LEN]) },
    notePitchEncoder: { input_ids: new ort.Tensor('int64', new BigInt64Array(NPU_STATIC_SEQ_LEN), [1, NPU_STATIC_SEQ_LEN]) },
    noteTypeEncoder: { input_ids: new ort.Tensor('int64', new BigInt64Array(NPU_STATIC_SEQ_LEN), [1, NPU_STATIC_SEQ_LEN]) },
    f0Encoder: { input_ids: new ort.Tensor('int64', new BigInt64Array(NPU_STATIC_SEQ_LEN), [1, NPU_STATIC_SEQ_LEN]) },
    preflow: { features: new ort.Tensor('float32', new Float32Array(NPU_STATIC_SEQ_LEN * EMBED_DIM), [1, NPU_STATIC_SEQ_LEN, EMBED_DIM]) },
    condEmb: { cond_code: new ort.Tensor('float32', new Float32Array(NPU_STATIC_SEQ_LEN * EMBED_DIM), [1, NPU_STATIC_SEQ_LEN, EMBED_DIM]) },
    diffStep: {
        xt_input: new ort.Tensor('float32', new Float32Array(NPU_STATIC_SEQ_LEN * MEL_DIM), [1, NPU_STATIC_SEQ_LEN, MEL_DIM]),
        t: new ort.Tensor('float32', new Float32Array([0.5]), [1]),
        cond: new ort.Tensor('float32', new Float32Array(NPU_STATIC_SEQ_LEN * COND_DIM), [1, NPU_STATIC_SEQ_LEN, COND_DIM]),
        xt_mask: new ort.Tensor('float32', new Float32Array(NPU_STATIC_SEQ_LEN), [1, NPU_STATIC_SEQ_LEN]),
    },
    vocoder: { mel: new ort.Tensor('float32', new Float32Array(NPU_STATIC_SEQ_LEN * MEL_DIM), [1, NPU_STATIC_SEQ_LEN, MEL_DIM]) },
    melTransform: { audio: new ort.Tensor('float32', new Float32Array(SAMPLE_RATE), [1, SAMPLE_RATE]) },
};

// QDIT 量化 diff_step（int8 新模型）签名：动态形状，输入名 x/diffusion_step/x_mask，mask 为 bool。
// 验证 dummy 不单独维护，createSessionWithValidation 通过 _rebuildDummyForSession 依据会话实际
// 输入签名动态生成（同时兼容 legacy 的 xt_input/t/cond/xt_mask）。

/**
 * 依据模型实际输入签名重建 dummy feeds，兼容 legacy（xt_input/t/cond/xt_mask float）
 * 与 QDIT（x/diffusion_step/cond/x_mask bool）两种 diff_step 签名，以及静态/动态形状。
 * 形状为符号维度（如 "seq"）时按 3 填充。用于 sessionKey==='diffStep' 的加载验证，
 * 保证 dummy 与真实输入一一对应，避免 "invalid dimensions" / "is missing in 'feeds'"。
 * @param {Object} session - 已创建的 InferenceSession
 * @param {Object} baseDummy - 原精度对应的 dummy（无匹配输入时兜底）
 * @returns {Object} feeds
 */
function _rebuildDummyForSession(session, baseDummy, nonZero = false, dynamicSeqLen = 3) {
    try {
        const meta = session.inputMetadata;
        if (!Array.isArray(meta) || meta.length === 0) return baseDummy;
        const feeds = {};
        let matched = 0;
        // Fill float arrays with a deterministic non-zero pattern when nonZero=true.
        // All-zero warmup can legitimately produce all-zero output for some networks,
        // making it impossible to detect TRT compilation bugs that also produce zeros.
        const _fillFloat = (count, isFp16) => {
            const f32 = new Float32Array(count);
            if (nonZero) for (let i = 0; i < count; i++) f32[i] = 0.1 * ((i % 100) + 1);
            return isFp16 ? float32ToF16Buffer(f32) : f32;
        };
        for (const m of meta) {
            const name = m.name;
            const type = String(m.type || '');
            const shape = Array.isArray(m.shape) ? m.shape : [];
            const isBool = type.includes('bool');
            const isFp16 = type.includes('16') && !isBool;
            // 符号/负维度（如 'batch'、'seq'、-1）替换为 3，生成合法整数 dims 供 Tensor 使用
            const numDims = shape.map((s, index) => {
                if (typeof s === 'number' && s > 0) return s;
                // Batch stays 1. Other dynamic dimensions use a representative
                // length for TRT capability validation rather than the old 3.
                return index === 0 ? 1 : dynamicSeqLen;
            });
            // 符号维度按 3 填充；缺 shape 时回退 [1, 3, 128]
            let count = 1;
            for (const s of numDims) count *= s;
            if (shape.length === 0) count = 3 * (name === 'cond' ? COND_DIM : (name === 'diffusion_step' || name === 't' ? 1 : MEL_DIM));
            const dataType = isBool ? 'bool' : (isFp16 ? 'float16' : 'float32');
            if (name === 'x' || name === 'xt_input' || name === 'acoustic_features' || name === 'features' || name === 'mel' || name === 'mel_input') {
                const data = _fillFloat(count, isFp16);
                feeds[name] = new ort.Tensor(dataType, data, numDims);
                matched++;
            } else if (name === 'diffusion_step' || name === 't') {
                const val = isFp16 ? float32ToF16Buffer(new Float32Array([0.5])) : new Float32Array([0.5]);
                feeds[name] = new ort.Tensor(dataType, val, [1]);
                matched++;
            } else if (name === 'cond' || name === 'conditioning') {
                const data = _fillFloat(count, isFp16);
                feeds[name] = new ort.Tensor(dataType, data, numDims);
                matched++;
            } else if (name === 'x_mask' || name === 'xt_mask' || name === 'attention_mask') {
                const data = isBool ? new Uint8Array(count).fill(1)
                    : (isFp16 ? float32ToF16Buffer(new Float32Array(count).fill(1)) : new Float32Array(count).fill(1));
                feeds[name] = new ort.Tensor(dataType, data, numDims);
                matched++;
            } else if (name === 'waveform' || name === 'audio') {
                // mel_transform: symbolic num_samples collapsed to 3 by generic map → force SAMPLE_RATE
                // Respect original rank: 2D [1,24000] or 3D [1,1,24000]
                const rank = shape.length;
                const dims = rank === 3 ? [1, 1, SAMPLE_RATE] : [1, SAMPLE_RATE];
                const count = dims.reduce((a,b)=>a*b,1);
                const data = _fillFloat(count, isFp16);
                feeds[name] = new ort.Tensor(dataType, data, dims);
                matched++;
            }
        }
        return matched > 0 ? feeds : baseDummy;
    } catch (e) {
        console.warn('[OnnxSVSPipeline] dummy rebuild failed, using base dummy:', e.message);
        return baseDummy;
    }
}

function gpuCacheToDevices(controllers) {
    const devices = [];
    for (let i = 0; i < controllers.length; i++) {
        const c = controllers[i];
        const vramBytes = (c.memoryTotal || c.vram || 0) * 1024 * 1024;
        const gb = vramBytes / (1024 * 1024 * 1024);
        const vramStr = gb >= 1 ? `${Math.round(gb * 10) / 10} GB` : `${Math.round(vramBytes / (1024 * 1024))} MB`;
        const vendorName = c.vendor || '';
        const deviceType = classifyDevice(c.model, vramBytes, undefined);
        devices.push({
            name: c.model || '',
            type: 1,
            deviceType,
            isDiscrete: deviceType === 'discrete-gpu',
            dxgiAdapterNumber: i,
            vram: vramStr,
            vramBytes: vramBytes,
            vendor: vendorName,
            source: 'systeminformation',
        });
    }
    return devices;
}

async function enumerateGPUsViaNodeGpuInfo(cachedControllers) {
    try {
        if (cachedControllers && cachedControllers.length > 0) {
            return gpuCacheToDevices(cachedControllers);
        }
        const graphics = await getGraphicsCached();
        const controllers = graphics.controllers || [];
        if (controllers.length === 0) return [];
        return gpuCacheToDevices(controllers);
    } catch (e) {
        console.warn('[OnnxSVSPipeline] systeminformation GPU enumeration failed:', e.message);
        return [];
    }
}

// P2-1：stderr 劫持的互斥标记（见 enumerateDMLDevicesInProcess 内注释）
let _stderrCaptureActive = false;

async function enumerateDMLDevicesInProcess(modelDir) {
    const probeModel = path.join(modelDir, 'note_text_encoder.onnx');
    try {
        await fs.promises.access(probeModel);
    } catch (_) {
        return [];
    }

    // ------------------------------------------------------------------
    // P2-1：这里要解析 ORT verbose 日志里的 DxgiVideoMemory，代价是**全局劫持
    // process.stderr.write**。原实现有两个隐患：
    //   1. 可重入 —— 并发调用时后一次会把前一次的 origWrite 覆盖成自己的包装
    //      函数，前一次 finally 恢复时就把"包装过的 write"永久留在了进程上；
    //   2. 吞掉无关输出 —— 期间其它库写 stderr 的内容全部进了 stderrBuf。
    // 现在：用模块级互斥标记挡住并发，并在 finally 里恢复**进入前**的 logLevel
    // （原来硬编码回 'warning'，会把调用方设置的 'verbose' 调试开关悄悄关掉）。
    // 累积仍保持"全量"：ORT 的设备描述可能跨行输出，按关键字过滤会漏掉
    // DxgiVideoMemory 所在的那一行，显存检测反而失效 —— 宁可多收一点。
    // ------------------------------------------------------------------
    if (_stderrCaptureActive) {
        console.warn('[OnnxSVSPipeline] DML device detection already in progress, skipping concurrent call (avoid stderr hijack reentry)');
        return [];
    }
    _stderrCaptureActive = true;

    const iconv = require('iconv-lite');
    const origWrite = process.stderr.write.bind(process.stderr);
    let stderrBuf = '';
    process.stderr.write = function (chunk, encoding, callback) {
        if (typeof chunk === 'string') stderrBuf += chunk;
        else if (Buffer.isBuffer(chunk)) stderrBuf += iconv.decode(chunk, process.platform === 'win32' ? 'gbk' : 'utf-8');
        return origWrite(chunk, encoding, callback);
    };

    const prevLogLevel = ort.env.logLevel;

    ort.env.logLevel = 'verbose';

    try {
        try {
            const session = await ort.InferenceSession.create(probeModel, {
                executionProviders: [{ name: 'dml', deviceId: 0 }, 'cpu']
            });
            session.release();
        } catch (_) {}

        await new Promise(r => setImmediate(r));
    } finally {
        process.stderr.write = origWrite;
        ort.env.logLevel = prevLogLevel;
        _stderrCaptureActive = false;
    }

    const devices = [];
    const lines = stderrBuf.split('\n');
    for (const line of lines) {
        if (!line.includes('Discovered OrtHardwareDevice')) continue;

        const descMatch = line.match(/Description=([^,\]]+)/);
        const typeMatch = line.match(/type:(\d+)/);
        const discreteMatch = line.match(/Discrete=(\d)/);
        const adapterMatch = line.match(/DxgiAdapterNumber=(\d+)/);
        const vramMatch = line.match(/DxgiVideoMemory=(\d+)\s*([MG]B)/);
        const vendorMatch = line.match(/vendor:([^,\]]+)/);

        if (!descMatch || !typeMatch) continue;

        const gpuName = descMatch[1].trim();
        const typeVal = parseInt(typeMatch[1]);

        const isDiscreteFromFlag = discreteMatch ? discreteMatch[1] === '1' : undefined;
        let vramStr = undefined;
        let vramBytes = 0;
        if (vramMatch) {
            const vramVal = parseInt(vramMatch[1]);
            const vramUnit = vramMatch[2];
            vramStr = `${vramVal} ${vramUnit}`;
            if (vramUnit === 'GB') vramBytes = vramVal * 1024 * 1024 * 1024;
            else if (vramUnit === 'MB') vramBytes = vramVal * 1024 * 1024;
        }

        const deviceType = classifyDevice(gpuName, vramBytes, isDiscreteFromFlag);

        devices.push({
            name: gpuName,
            type: typeVal,
            deviceType,
            isDiscrete: deviceType === 'discrete-gpu',
            dxgiAdapterNumber: adapterMatch ? parseInt(adapterMatch[1]) : undefined,
            vram: vramStr,
            vramBytes: vramBytes,
            vendor: vendorMatch ? vendorMatch[1].trim() : '',
            source: 'dml',
        });
    }

    return devices;
}

async function enumerateDMLDevices(modelDir, cachedControllers) {
    let devices = await enumerateGPUsViaNodeGpuInfo(cachedControllers);

    if (devices.length > 0) {
        console.log(`[OnnxSVSPipeline] systeminformation enumeration found ${devices.length}  GPU device(s)`);
        return devices;
    }

    console.log('[OnnxSVSPipeline] systeminformation found no GPU, trying ONNX Runtime verbose log enumeration...');
    if (modelDir) {
        devices = await enumerateDMLDevicesInProcess(modelDir);
    }

    return devices;
}

async function detectBestGPU(modelDir) {
    let devices;
    try {
        // Pass cached GPU controllers so enumerateGPUsViaNodeGpuInfo can use them
        // instead of falling through to enumerateDMLDevicesInProcess (which can native-crash)
        const controllers = await ensureGPUInfo();
        devices = await enumerateDMLDevices(modelDir, controllers);
    } catch (e) {
        console.warn('[OnnxSVSPipeline] enumerateDMLDevices failed:', e.message);
        devices = [];
    }

    if (devices.length === 0) {
        console.log('[OnnxSVSPipeline] No GPU devices found, will use CPU');
        return { deviceId: undefined, name: '', devices: [] };
    }

    console.log(`[OnnxSVSPipeline] Found ${devices.length} device(s):`);
    for (const d of devices) {
        const vramStr = d.vram ? ` (${d.vram})` : '';
        const typeLabel = { 'discrete-gpu': '[独显]', 'integrated-gpu': '[核显]', 'npu': '[NPU]', 'cpu': '[CPU]' }[d.deviceType] || (d.isDiscrete ? '[独显]' : '[核显]');
        const adapterStr = d.dxgiAdapterNumber !== undefined ? ` deviceId=${d.dxgiAdapterNumber}` : '';
        const sourceStr = d.source ? ` (${d.source})` : '';
        console.log(`  - ${d.name}${vramStr} ${typeLabel}${adapterStr}${sourceStr}`);
    }

    const gpus = devices.filter(d => d.dxgiAdapterNumber !== undefined && d.deviceType !== 'npu');
    if (gpus.length === 0) {
        return { deviceId: undefined, name: '', devices };
    }

    const discrete = gpus.filter(d => d.isDiscrete);
    let best;
    if (discrete.length > 0) {
        best = discrete.sort((a, b) => (b.vramBytes || 0) - (a.vramBytes || 0))[0];
    } else {
        best = gpus.sort((a, b) => (b.vramBytes || 0) - (a.vramBytes || 0))[0];
    }
    const vramStr = best.vram ? ` (${best.vram})` : '';
    const typeLabel = { 'discrete-gpu': '[独显]', 'integrated-gpu': '[核显]', 'npu': '[NPU]', 'cpu': '[CPU]' }[best.deviceType] || (best.isDiscrete ? '[独显]' : '[核显]');

    console.log(`[OnnxSVSPipeline] Auto-selected: ${best.name}${vramStr} ${typeLabel} (deviceId=${best.dxgiAdapterNumber})`);

    return {
        deviceId: best.dxgiAdapterNumber,
        name: `${best.name}${vramStr}`,
        devices,
    };
}

/**
 * 智能设备选择 — 按优先级 GPU(独显) > NPU > GPU(核显) > CPU 选择主设备
 * @param {Array} devices - 设备列表
 * @param {boolean} npuAvailable - NPU 是否available（WebNN 检测结果）
 * @returns {{ deviceId: number|undefined, deviceType: string, name: string, devices: Array }}
 */
function selectBestDevice(devices, npuAvailable = false) {
    if (devices.length === 0) {
        return { deviceId: undefined, deviceType: 'cpu', name: 'CPU', devices: [] };
    }

    // 按优先级排序
    const priority = { 'discrete-gpu': 0, 'npu': 1, 'integrated-gpu': 2, 'cpu': 3 };
    const availableDevices = devices.filter(d => {
        // NPU 设备需要 WebNN available
        if (d.deviceType === 'npu' && !npuAvailable) return false;
        // GPU 设备需要有 dxgiAdapterNumber
        if ((d.deviceType === 'discrete-gpu' || d.deviceType === 'integrated-gpu') && d.dxgiAdapterNumber === undefined) return false;
        return true;
    });

    if (availableDevices.length === 0) {
        return { deviceId: undefined, deviceType: 'cpu', name: 'CPU', devices };
    }

    // 按优先级和显存排序
    availableDevices.sort((a, b) => {
        const pa = priority[a.deviceType] ?? 4;
        const pb = priority[b.deviceType] ?? 4;
        if (pa !== pb) return pa - pb;
        return (b.vramBytes || 0) - (a.vramBytes || 0);
    });

    const best = availableDevices[0];
    return {
        deviceId: best.dxgiAdapterNumber,
        deviceType: best.deviceType,
        name: best.name,
        devices,
    };
}

/**
 * 智能Model-设备分配
 * @param {Array} devices - 设备列表
 * @param {boolean} npuAvailable - NPU 是否available
 * @returns {Object} modelDeviceMapping — { modelGroup: { deviceType, deviceId, process } }
 */
function buildModelDeviceMapping(devices, npuAvailable = false) {
    const _best = selectBestDevice(devices, npuAvailable);
    const hasDiscreteGPU = devices.some(d => d.deviceType === 'discrete-gpu' && d.dxgiAdapterNumber !== undefined);
    const discreteGPU = devices.find(d => d.deviceType === 'discrete-gpu' && d.dxgiAdapterNumber !== undefined);
    const integratedGPU = devices.find(d => d.deviceType === 'integrated-gpu' && d.dxgiAdapterNumber !== undefined);

    const mapping = {};

    for (const [groupId, group] of Object.entries(MODEL_GROUPS)) {
        // 计算Model组总大小
        const totalSize = group.models.reduce((sum, m) => sum + (MODEL_SIZES[m] || 0), 0);

        if (totalSize > 100 * 1024 * 1024) {
            // 大Model组（>100MB）→ GPU（主进程 DirectML）
            if (hasDiscreteGPU) {
                mapping[groupId] = { deviceType: 'discrete-gpu', deviceId: discreteGPU.dxgiAdapterNumber, process: 'main' };
            } else if (integratedGPU) {
                mapping[groupId] = { deviceType: 'integrated-gpu', deviceId: integratedGPU.dxgiAdapterNumber, process: 'main' };
            } else {
                mapping[groupId] = { deviceType: 'cpu', deviceId: undefined, process: 'main' };
            }
        } else if (totalSize > 10 * 1024 * 1024) {
            // 中等Model组（10-100MB）→ GPU 优先
            if (hasDiscreteGPU) {
                mapping[groupId] = { deviceType: 'discrete-gpu', deviceId: discreteGPU.dxgiAdapterNumber, process: 'main' };
            } else if (integratedGPU) {
                mapping[groupId] = { deviceType: 'integrated-gpu', deviceId: integratedGPU.dxgiAdapterNumber, process: 'main' };
            } else if (npuAvailable) {
                mapping[groupId] = { deviceType: 'npu', deviceId: 'npu-webnn', process: 'renderer' };
            } else {
                mapping[groupId] = { deviceType: 'cpu', deviceId: undefined, process: 'main' };
            }
        } else {
            // 小Model组（<10MB）→ NPU 优先（释放 GPU 显存），否则 CPU
            if (npuAvailable) {
                mapping[groupId] = { deviceType: 'npu', deviceId: 'npu-webnn', process: 'renderer' };
            } else {
                mapping[groupId] = { deviceType: 'cpu', deviceId: undefined, process: 'main' };
            }
        }
    }

    return mapping;
}

/**
 * 替代 detectBestGPU 的新函数，返回包含 deviceType 和 modelDeviceMapping 的结果
 * @param {string} modelDir - Model目录
 * @param {boolean} npuAvailable - NPU 是否available
 * @returns {{ deviceId: number|undefined, deviceType: string, name: string, devices: Array, modelDeviceMapping: Object }}
 */
async function detectBestDevice(modelDir, npuAvailable = false) {
    let devices = await enumerateDMLDevices(modelDir);

    if (devices.length === 0) {
        console.log('[OnnxSVSPipeline] No devices found, will use CPU');
        return { deviceId: undefined, deviceType: 'cpu', name: 'CPU', devices: [], modelDeviceMapping: {} };
    }

    console.log(`[OnnxSVSPipeline] Found ${devices.length} device(s):`);
    for (const d of devices) {
        const vramStr = d.vram ? ` (${d.vram})` : '';
        const typeLabel = { 'discrete-gpu': '[独显]', 'integrated-gpu': '[核显]', 'npu': '[NPU]', 'cpu': '[CPU]' }[d.deviceType] || (d.isDiscrete ? '[独显]' : '[核显]');
        const adapterStr = d.dxgiAdapterNumber !== undefined ? ` deviceId=${d.dxgiAdapterNumber}` : '';
        const sourceStr = d.source ? ` (${d.source})` : '';
        console.log(`  - ${d.name}${vramStr} ${typeLabel}${adapterStr}${sourceStr}`);
    }

    const best = selectBestDevice(devices, npuAvailable);
    const modelDeviceMapping = buildModelDeviceMapping(devices, npuAvailable);

    return {
        deviceId: best.deviceId,
        deviceType: best.deviceType,
        name: best.name,
        devices,
        modelDeviceMapping,
    };
}

const _validatedSessionModels = new Set();

// Windows ML vendor-EP 适配范围（按项目决策：不再限制模型种类）。
// 所有经过 createSessionWithValidation 的 ONNX 模型（SVS 管线各模块、SiFiGAN 等）
// 均允许尝试 Windows ML 插件 EP（NvTensorRtRtx / OpenVINO，未来 QNN/MIGraphX）：
// 加载成功即优先用 TRT RTX EP / 其他 WinML EP；任何创建或推理失败（含 TRT 校验
// 不通过、dummy 形状不匹配）都会静默回落到下方原有 DML/CPU 链路。
// 小检测器（FCPE/RMVPE/ROSVOT）无 dummy 输入，在本函数开头即返回 CPU，不进该路径。
//
// mel_transform 显式排除：其输入 waveform 的长度等于参考音频重采样后的采样点数，
// 长度完全不可预测。TRT-RTX 引擎没有对应的 shape profile 时，加载期校验（dummy
// 取 SAMPLE_RATE）能通过，真实推理却在
//   NvTensorRTRTX EP failed to call nvinfer1::IExecutionContext::setInputShape() for input 'waveform'
// 处必失败，然后每合成一个 fragment 都要白跑一次 GPU 再回落 JS FFT。交给
// DML/CPU（原生支持动态形状）成本更低且结果一致。
const WINML_ELIGIBLE_KEYS = new Set([
  'noteTextEncoder', 'notePitchEncoder', 'noteTypeEncoder', 'f0Encoder',
  'preflow', 'condEmb', 'diffStep', 'vocoder', 'sifigan',
]);

// 历史：preflow 因"engine 编译成本 > 推理收益"被排除出 TRT-RTX，实际落到 CPU EP。
// 2026-12-13 实测：CPU preflow 与 TRT-RTX 会话同进程共存时，preflow.run 会在
// onnxruntime.dll+0x119ebf3 稳定读野指针（5+ 份 dump），串行 encoder / GPU 排空
// 都无效；把 preflow 也交给 TRT-RTX 后，同工程三分片 + 导出全程通过。
// 实测代价：preflow 单例建会话 9.5s、每次 run 200~450ms（CPU 为 16~47ms），可接受。
// SXS_PREFLOW_TRT=0 可回退到旧的排除/CPU 路径做对照。
const TRT_RTX_EXCLUDED_KEYS = new Set(
    process.env.SXS_PREFLOW_TRT === '0' ? ['preflow'] : []
);

/**
 * INT8：GPU 是否应当独占给 DiT(diffStep) / Vocos(vocoder) 走 TRT-RTX。
 *
 * 背景（实测）：NvTensorRTRTX 与 DmlExecutionProvider 在**同一进程共存**时，
 * TRT 的 execution context 会稳定报 `enqueue failed`（diff_step / cond_emb 的
 * warmup 必失败，node hash 恒为 ..._7780293478357352456_0_0）；而完全不建 DML
 * 会话时，同一模型同一形状（seq=512/548/2048/2100/2300）全部通过且 nan=0。
 *
 * 小模型（encoders / preflow / cond_emb / mel_transform）计算量很小 —— 实测
 * CPU EP：encoder 1-6ms、cond_emb 78ms、mel_transform 110ms、preflow 788ms
 * @2048 帧（真实歌词 token 数远小于 2048，通常 100-200ms），每次合成只跑一次。
 * 相比"DiT 落回 DML 导致 24 段 × 38s"，让出 GPU 是明显更优的取舍。
 *
 * 只在 winmlEnabled 且真的存在 NvTensorRTRTX 设备时生效；TRT 不可用时保持
 * 原来的 DML 优先行为（DML 对小模型更快）。
 */
async function _trtGpuAvailable() {
  try {
    const provider = require('../winml/winmlProvider');
    if (!provider.isWinmlEnabled()) return false;
    if (typeof provider.getWinmlCandidates !== 'function') return false;
    // 复用 WinML 的完整候选链（EP 注册 / canLoadLibrary 过滤 / runtime blocklist）。
    // 不要自己只注册 NV：实测单独 registerEp 一个 EP 后，TRT 会话虽然能创建，
    // 但输出回传会报 `device-to-host output copy failed`；走完整 chain 才正常。
    const chain = await provider.getWinmlCandidates(true, false);
    return Array.isArray(chain)
      && chain.some((c) => String((c && c.epName) || '').includes('NvTensorRTRTX'));
  } catch (_) {
    return false;
  }
}

/**
 * 创建 session 并（必要时）跑一次 dummy 推理校验。
 *
 * 返回值 warmedUp 表示"该 session 已完成校验"：本次实际执行了 dummy，或命中
 * 持久化记录（上一次启动时同一 EP + 同一运行时 + 同一模型已校验通过）。
 * 调用方据此判断是否还需要额外预热；它不是"本次是否真的跑了推理"。
 */
async function createSessionWithValidation(modelPath, sessionKey, gpuDeviceName, dmlDeviceId, isFP16, useStaticShapes = false, overrideDummyInputs = null, runValidation = true, options = {}) {
    // 所有 session 都在这里创建：这是设置 ORT 日志级别最晚且最早的可靠时机
    // （必须在 session 建立前，又不能早到模块加载期）。
    ensureOrtEnv();
    // 「CPU（全部模型）」是用户显式选择的全局强制开关，而不是 DML 失败后的兜底：
    // 所有主模型 session 在这里统一短路，不进入下面 WinML / 静态形状 / DML /
    // _dml.onnx 的任何分支。调用方只解构 { session, ep }，返回结构与之兼容。
    if (isCpuOnlyBackend()) {
        const cpuSession = await ort.InferenceSession.create(modelPath,
            buildSessionOptions({ executionProviders: ['cpu'] }));
        return { session: cpuSession, ep: 'cpu', warmedUp: false };
    }
    const modelName = path.basename(modelPath);
    // GPU 只给 DiT/Vocos：这两个是唯一需要 TRT INT8 tensor core 的模型。
    const isDiffStepOrVocoder = sessionKey === 'diffStep' || sessionKey === 'vocoder';
    // cpuOnly：跳过 WinML/DML 选择，直接用 CPU EP。
    // 目前只有 mel_transform 的 float16 图会用到——DML 上 STFT 的 fp16 kernel 会退化成
    // 常量输出（见 scripts/fp16_aimet_analysis.py 的实测：SQNR -9.4 dB），CPU EP 反而正确。
    if (options.cpuOnly) {
        const session = await ort.InferenceSession.create(modelPath,
            buildSessionOptions({ executionProviders: ['cpu'] }));
        return { session, ep: 'cpu', warmedUp: false };
    }
    // Validation/warmup is a once-per-process action for each concrete model
    // file. Session recreation after VRAM release, language swaps, or model
    // offloading must not run an extra dummy inference.
    const validationKey = `${path.resolve(modelPath)}::${sessionKey}`;
    runValidation = runValidation && !_validatedSessionModels.has(validationKey);
    // overrideDummyInputs: 调用方可传入自定义 dummy 输入（如 SiFiGAN 双输入 mel+f0），为 null 时走原有查找逻辑
    const dummyInputs = overrideDummyInputs || (useStaticShapes
        ? DUMMY_TEST_INPUTS_NPU[sessionKey]
        : (isFP16 ? DUMMY_TEST_INPUTS_FP16[sessionKey] : DUMMY_TEST_INPUTS_FP32[sessionKey]));
    const gpuTag = gpuDeviceName ? ` [${gpuDeviceName}]` : '';
    // dummy 校验结果持久化：同一 EP + 同一模型（路径/session/形状）+ 同一模型版本
    // 之前成功过，就直接复用，不再跑一次 dummy 推理。精度切换会落到不同目录，
    // 切回原精度时仍命中原记录；EP 或模型版本变化则自然失配、重新校验。
    // TRT 这类"每次启动重新编译 engine"的 EP 还会并入运行时指纹（见 winml 分支）。
    const _cachedValidation = (epKey) => sessionValidationCache.getValidationRecord({
        epKey, modelPath, sessionKey, useStaticShapes: useStaticShapes === true,
    }).catch(() => null);
    const _rememberValidation = (epKey, detail) => sessionValidationCache.recordValidation({
        epKey, modelPath, sessionKey, useStaticShapes: useStaticShapes === true, detail,
    }).catch(() => false);

    if (!dummyInputs) {
        const session = await ort.InferenceSession.create(modelPath,
            buildSessionOptions({ executionProviders: ['cpu'] }));
        return { session, ep: 'cpu', warmedUp: false };
    }

    // === INT8：GPU 独占给 DiT/Vocos（TRT-RTX），小模型固定 CPU EP ===
    // 建任何一个 DML 会话都会让同进程的 NvTensorRTRTX enqueue 失败（见
    // _trtGpuAvailable 的实测记录），而 INT8 的价值恰恰在 TRT 的 INT8 kernel。
    // 因此 useStaticShapes（int8 / int8-npu）下，非 diffStep/vocoder 一律 CPU。
    if (useStaticShapes && !isDiffStepOrVocoder && await _trtGpuAvailable()) {
        const session = await ort.InferenceSession.create(modelPath,
            buildSessionOptions({ executionProviders: ['cpu'] }));
        console.log(`[OnnxSVSPipeline] ${modelName} loaded [CPU] (INT8: GPU reserved for DiT/Vocos via TRT-RTX)`);
        return { session, ep: 'cpu', warmedUp: false };
    }

    // === FP16/FP32 类型不匹配自动重试 ===
    // 背景：dummy 输入精度由 isFP16（preflow probe）决定，但单个模型（diffStep/vocoder）
    // 可能与 preflow 精度不一致——例如 W16A32 diff_step 回退到 FP32，或 _dml.onnx 变体为 FP32。
    // _detectDiffStepPrecision / _detectVocoderPrecision 在加载后才运行，加载阶段无信号。
    // 当 session.run() 报 "Unexpected input data type" 时，自动用相反精度的 dummy 重试。
    const _isTypeMismatchErr = (err) => {
        const msg = err && err.message ? err.message : '';
        // 例: "Unexpected input data type. Actual: (tensor(float16)) , expected: (tensor(float))"
        // 必须精确区分 tensor(float) 与 tensor(float16)：用 includes('tensor(float')
        // 会同时命中 tensor(float16)，把非精度错误也当成精度不匹配去重试。
        if (!msg.includes('Unexpected input data type')) return false;
        const types = msg.match(/tensor\((float16|float)\)/g);
        return !!types && new Set(types).size > 1;
    };
    const _getAlternateDummy = () => {
        if (overrideDummyInputs || useStaticShapes) return null;
        const fp16Set = DUMMY_TEST_INPUTS_FP16[sessionKey];
        const fp32Set = DUMMY_TEST_INPUTS_FP32[sessionKey];
        if (!fp16Set || !fp32Set) return null;
        if (dummyInputs === fp16Set) return fp32Set;
        if (dummyInputs === fp32Set) return fp16Set;
        return null;
    };
    const _runWithPrecisionFallback = async (session, label) => {
        // diff_step/mel_transform：依据实际会话签名重建 dummy，避免
        // "invalid dimensions" / "is missing in 'feeds'"（如 mel_transform audio vs waveform 命名差异）
        const feeds = (sessionKey === 'diffStep' || sessionKey === 'melTransform')
            ? _rebuildDummyForSession(session, dummyInputs)
            : dummyInputs;
        try {
            await session.run(feeds);
        } catch (err) {
            if (_isTypeMismatchErr(err)) {
                const alt = _getAlternateDummy();
                if (alt) {
                    console.warn(`[OnnxSVSPipeline] ${modelName} ${label} dummy precision mismatch (isFP16=${isFP16}), retrying with alternate precision...`);
                    await session.run(alt);
                    return;
                }
            }
            throw err;
        }
    };

    // === Windows ML vendor EP 尝试 ===
    // NV(TRT-RTX) 最高优先；winmlPreferredEp 为空(智能模式)时自动优先 NV，手动指定则尊重用户选择。
    // OpenVINO 属“其他 EP”，仅 diffstep/vocoder 允许尝试；其余 WinML 模型只走 NV，
    // NV 不可用/失败时，diffstep/vocoder 回退 DML，其余直接回退 CPU。
    const winmlEligible = WINML_ELIGIBLE_KEYS.has(sessionKey);
    // isDiffStepOrVocoder 已在函数开头定义（INT8 GPU 独占判断也用它）
    // 白名单内但被排除在 TRT-RTX 之外的模型：照常走 WinML 分支（其它 EP 仍可
    // 生效），只是候选链里没有 NvTensorRTRTX；随后必须保留 DML 回退。
    // 诊断开关 SXS_PREFLOW_TRT=1 是历史临时开关；现在默认就允许 preflow 走 TRT-RTX，
    // SXS_PREFLOW_TRT=0 才恢复旧的排除行为（见 TRT_RTX_EXCLUDED_KEYS 注释）。
    const trtRtxExcluded = TRT_RTX_EXCLUDED_KEYS.has(sessionKey);
    if (winmlEligible) {
        try {
            const winmlProvider = require('../winml/winmlProvider');
            if (winmlProvider.isWinmlEnabled()) {
                if (trtRtxExcluded) {
                    console.log(`[Model][select] name=${modelName} winml=yes trt-rtx=excluded (whitelisted, other WinML EPs still allowed, DML fallback kept)`);
                }
                const winmlRes = await winmlProvider.tryCreateWinMLSession(
                    modelPath, useStaticShapes, isDiffStepOrVocoder, { excludeTrtRtx: trtRtxExcluded });
                if (winmlRes && winmlRes.session) {
                    const wsession = winmlRes.session;
                    const isTRT = String(winmlRes.ep).includes('NvTensorRTRTX');
                    // Every newly created TRT session must validate itself. A model-level
                    // process cache cannot prove that a recreated engine is healthy.
                    // 但"上一次启动、同一套运行时已校验成功"的持久化记录可以：
                    // 缓存键除 EP/GPU/模型版本外还并入 TRT 运行时指纹（EP 包 MSIX
                    // 版本 + provider DLL 文件版本），TRT 一升级就失配、强制重新校验；
                    // 版本不变时重编译出坏 engine 的概率极低，复用是安全的。
                    // 注意 GPU 用名称而非 deviceId：换卡后索引可能仍是 0。
                    const trtRuntime = isTRT
                        ? await winmlProvider.getTrtRuntimeFingerprint()
                        : null;
                    const winmlEpKey = sessionValidationCache.buildValidationEpKey({
                        provider: winmlRes.ep,
                        device: gpuDeviceName || 'auto',
                        runtime: trtRuntime,
                    });
                    const persistedValidation = (isTRT || runValidation)
                        ? await _cachedValidation(winmlEpKey)
                        : null;
                    const shouldValidate = (isTRT || runValidation) && !persistedValidation;
                    try {
                        if (shouldValidate) {
                            // For TRT sessions, use non-zero dummy inputs. All-zero
                            // warmup can legitimately produce all-zero output for some
                            // networks, making it impossible to detect TRT compilation
                            // bugs. NonZero=true fills float arrays with a deterministic
                            // pattern so any all-zero TRT output is a clear red flag.
                            // DIAGNOSTIC: SXS_TRTRTX_WARMUP_SEQ overrides the seq length
                            // of the one-time TRT capability warmup (default 512).
                            const trtWarmupSeq = Math.max(1, Number.parseInt(process.env.SXS_TRTRTX_WARMUP_SEQ || '512', 10) || 512);
                            const feeds = (sessionKey === 'diffStep' || isTRT || sessionKey === 'preflow')
                                ? _rebuildDummyForSession(wsession, dummyInputs, isTRT, isTRT ? trtWarmupSeq : 3)
                                : (overrideDummyInputs || dummyInputs);
                            if (isTRT) console.log(`[Model][trt-warmup] name=${modelName} seq=${trtWarmupSeq}`);
                            const outputs = await wsession.run(feeds);
                            if (isTRT) {
                                // Capability detection: reject all-zero / non-finite TRT
                                // output. This catches TRT engine compilation bugs that
                                // silently produce zeros without ORT reporting an error.
                                // On failure, throws → caught below → falls through to DML.
                                const { validateTRTOutput } = require('../winml/ortBridge');
                                const expected = sessionKey === 'diffStep'
                                    ? ['flow_pred']
                                    : (sessionKey === 'preflow' ? ['processed_features'] : []);
                                validateTRTOutput(outputs, expected);
                            }
                            _validatedSessionModels.add(validationKey);
                            await _rememberValidation(winmlEpKey, winmlRes.ep);
                            console.log(`[Model][load] name=${modelName} ep=${winmlRes.ep} device=${gpuDeviceName || 'auto'} validation=ok${isTRT ? ' (non-zero TRT output verified)' : ''}`);
                        } else if (persistedValidation) {
                            _validatedSessionModels.add(validationKey);
                            console.log(`[Model][load] name=${modelName} ep=${winmlRes.ep} device=${gpuDeviceName || 'auto'} validation=persistent-cache(${new Date(persistedValidation.validatedAt || 0).toISOString()})`);
                        } else {
                            console.log(`[Model][load] name=${modelName} ep=${winmlRes.ep} device=${gpuDeviceName || 'auto'} validation=skip reason=reload`);
                        }
                        // TEMP DIAGNOSTIC (SXS_DIAG_PROBE=1): DML peer for operator-level
                        // TRT vs DML comparison on ALL graph outputs.
                        if (process.env.SXS_DIAG_PROBE === '1' && sessionKey === 'diffStep') {
                            try {
                                const dmlEpOpt = typeof dmlDeviceId === 'number'
                                    ? { name: 'dml', deviceId: dmlDeviceId }
                                    : 'dml';
                                const peer = await ort.InferenceSession.create(modelPath,
                                    buildSessionOptions({ executionProviders: [dmlEpOpt, 'cpu'] }));
                                wsession.__diagPeer = peer;
                                console.log('[DIAG] DML peer attached to diffStep (all-output probe)');
                            } catch (e) {
                                console.warn('[DIAG] peer attach failed:', (e.message || '').split('\n')[0]);
                            }
                        }
                        return { session: wsession, ep: winmlRes.ep, warmedUp: shouldValidate || !!persistedValidation };
                    } catch (werr) {
                        const wr = (werr.message || '').split('\n')[0].slice(0, 120);
                        console.warn(`[Model][fallback] name=${modelName} from=winml to=dml/cpu stage=warmup error=${wr}`);
                        try { wsession.release(); } catch (_) {}
                        // warmup 失败说明该 EP 连能力探测都过不了（静态 2048 引擎在
                        // 512 seq 上必然失败）。不拉黑的话，每次重建都会重新选中它、
                        // 再失败、再回退，日志里就是反复的 select→fail→fallback。
                        try {
                            const { reportRuntimeFailure } = require('../winml/winmlProvider');
                            reportRuntimeFailure(modelPath, `warmup failed: ${wr}`);
                        } catch (_) {}
                    }
                }
            }
        } catch (_e) { /* WinML 栈不可用：继续原有链路 */ }
    }

    // === NPU 静态形状模型：优先使用 DML（GPU），失败自动回退 CPU ===
    // 静态形状（seq=2048）模型是离线优化产物，运行时图优化固定为 basic 以加快加载。
    // 该分支仅影响主进程加载器；WebNN/NPU 路径（渲染进程 onnxruntime-web）不经过此处，
    // 因此不影响 NPU 模型在 NPU 上的正常运行。
    if (useStaticShapes) {
        // NPU 模型已离线优化（onnxsim），运行时图优化用 basic（显式 override）
        const _staticShapeOpts = (executionProviders) => buildSessionOptions({
            executionProviders,
            graphOptimizationLevel: 'basic',
        });
        // 已知 DML 上输出错误/静音的静态形状模型：dummy 验证只能判断“不崩溃”，
        // 检测不出“输出是否正确”。diff_step 曾在旧驱动/ORT 组合上返回静音；
        // 现模型（FP16 权重版）已在真实校准数据上实测 DML 输出与 CPU 一致
        // （fp16-vs-cpu cos≈0.99996，fp32-vs-cpu cos=1.0）且约 2.3x 提速，
        // 故放开 diffStep 走 DML 优先，失败仍自动回退 CPU。
        let npuDmlSession = null;
        try {
            const dmlOpts = typeof dmlDeviceId === 'number'
                ? { name: 'dml', deviceId: dmlDeviceId }
                : 'dml';
            npuDmlSession = await ort.InferenceSession.create(modelPath, _staticShapeOpts([dmlOpts, 'cpu']));
            const npuDmlEpKey = sessionValidationCache.buildValidationEpKey({
                provider: 'dml',
                // 形状模式已由 buildModelKey 记为 static；这里只标识硬件身份。
                device: gpuDeviceName || (typeof dmlDeviceId === 'number' ? String(dmlDeviceId) : 'auto'),
            });
            const npuCached = runValidation ? await _cachedValidation(npuDmlEpKey) : null;
            if (runValidation && !npuCached) {
                await _runWithPrecisionFallback(npuDmlSession, 'DML-NPU');
                _validatedSessionModels.add(validationKey);
                await _rememberValidation(npuDmlEpKey, 'dml-static');
                console.log(`[OnnxSVSPipeline] ${modelName} loaded [DML]${gpuTag} (NPU static shapes, opt=basic, inference verified)`);
            } else if (npuCached) {
                _validatedSessionModels.add(validationKey);
                console.log(`[OnnxSVSPipeline] ${modelName} loaded [DML]${gpuTag} (NPU static shapes, opt=basic, validation=persistent-cache)`);
            } else {
                console.log(`[OnnxSVSPipeline] ${modelName} loaded [DML]${gpuTag} (NPU static shapes, opt=basic, validation skipped)`);
            }
            return { session: npuDmlSession, ep: 'dml', warmedUp: runValidation || !!npuCached };
        } catch (dmlErr) {
            if (npuDmlSession) {
                try { npuDmlSession.release(); } catch (e) {
                    console.warn(`[OnnxSVSPipeline] Failed to release NPU DML session (${modelName}):`, e.message);
                }
            }
            const reason = (dmlErr.message.includes('Reshape') || dmlErr.message.includes('E_INVALIDARG'))
                ? 'DML 不支持该静态形状算子'
                : dmlErr.message.substring(0, 60).split('\n')[0];
            console.warn(`[OnnxSVSPipeline] ${modelName} NPU static shapes DML load failed (${reason}), falling back to CPU...`);
        }
        // DML 不适用或失败 → 回退 CPU（保持原有行为：跳过推导验证以加快大模型加载）
        const cpuSession = await ort.InferenceSession.create(modelPath, _staticShapeOpts(['cpu']));
        console.log(`[OnnxSVSPipeline] ${modelName} loaded [CPU] (NPU static shapes, opt=basic)`);
        return { session: cpuSession, ep: 'cpu', warmedUp: false };
    }

    // 回退策略：diffstep/vocoder 走 DML；其余 WinML 模型(DML 无加速收益)直接回退 CPU。
    // 例外：TRT_RTX_EXCLUDED_KEYS 里的模型（preflow）虽然还在白名单内，但既然
    // 不再尝试 TRT，就必须保留 DML 回退 —— 否则会被上面这条"白名单模型直接
    // CPU"的规则顺手拖到 CPU 上，比 WinML 之前的行为还慢。
    let dmlSession = null;
    // preflow 保留 DML 回退：TRT 会话创建/校验失败时不能像其它小模型那样直接
    // 落到 CPU —— 那正是 0xC0000005 的触发组合（CPU preflow + 其它 TRT 会话）。
    if (!winmlEligible || isDiffStepOrVocoder || trtRtxExcluded || sessionKey === 'preflow') {
        try {
            const dmlOpts = typeof dmlDeviceId === 'number'
                ? { name: 'dml', deviceId: dmlDeviceId }
                : 'dml';
            // ORT session 选项由 buildSessionOptions() 依据用户设置生成。
            // 默认策略：DML 路径 enableMemPattern=false（防止 DirectML 过度预分配 GPU 内存池）；
            // 用户可在设置中开启 ortForceMemPatternOnDml 显式启用。
            const sessionOptions = buildSessionOptions({
                executionProviders: [dmlOpts, 'cpu'],
            });
            console.log(`[OnnxSVSPipeline] Creating DML session for ${modelName} with options:`, JSON.stringify(sessionOptions));
            dmlSession = await ort.InferenceSession.create(modelPath, sessionOptions);
            // GPU 用名称而不是 deviceId：deviceId 只是枚举索引，换卡后仍是 0，
            // 会让新卡误命中旧卡的校验记录。名称为空时退回索引（与旧键兼容）。
            const dmlEpKey = sessionValidationCache.buildValidationEpKey({
                provider: 'dml',
                device: gpuDeviceName || (typeof dmlDeviceId === 'number' ? String(dmlDeviceId) : 'auto'),
            });
            const dmlCached = runValidation ? await _cachedValidation(dmlEpKey) : null;
            if (runValidation && !dmlCached) {
                console.log(`[OnnxSVSPipeline] ${modelName} DML session created, running dummy inference...`);
                await _runWithPrecisionFallback(dmlSession, 'DML');
                _validatedSessionModels.add(validationKey);
                await _rememberValidation(dmlEpKey, 'dml');
                console.log(`[OnnxSVSPipeline] ${modelName} loaded [DML]${gpuTag} (inference verified)`);
            } else if (dmlCached) {
                _validatedSessionModels.add(validationKey);
                console.log(`[OnnxSVSPipeline] ${modelName} loaded [DML]${gpuTag} (validation=persistent-cache)`);
            } else {
                console.log(`[OnnxSVSPipeline] ${modelName} loaded [DML]${gpuTag} (reload, validation skipped)`);
            }
            return { session: dmlSession, ep: 'dml', warmedUp: runValidation || !!dmlCached };
        } catch (dmlErr) {
            if (dmlSession) {
                try { dmlSession.release(); } catch (e) {
                    console.warn(`[OnnxSVSPipeline] Failed to release DML session (${modelName}):`, e.message);
                }
            }
            const reason = dmlErr.message.includes('Reshape')
                ? 'DML 不支持动态 Reshape (89个节点)'
                : dmlErr.message.includes('ConvTranspose')
                ? 'DML 不支持大 stride ConvTranspose (stride=480)'
                : `DML 推理验证失败 (${dmlErr.message.substring(0, 60).split('\n')[0]})`;
            console.log(`[OnnxSVSPipeline] ${modelName} DML load failed, reason: ${reason}`);
        }
    }

    // DML不available，尝试UsingDML优化版本Model（在CPU上运行）
    const dmlModelPath = modelPath.replace('.onnx', '_dml.onnx');
    if (dmlModelPath !== modelPath) {
        let dmlModelExists = false;
        try { await fs.promises.access(dmlModelPath); dmlModelExists = true; } catch (_) {}
        if (dmlModelExists) {
            try {
                const dmlModelSession = await ort.InferenceSession.create(dmlModelPath,
                    buildSessionOptions({ executionProviders: ['cpu'] }));
                const dmlOptimizedEpKey = sessionValidationCache.buildValidationEpKey({
                    provider: 'cpu',
                    device: 'dml-optimized',
                });
                const dmlOptimizedCached = runValidation
                    ? await _cachedValidation(dmlOptimizedEpKey)
                    : null;
                if (runValidation && !dmlOptimizedCached) {
                    try {
                        await _runWithPrecisionFallback(dmlModelSession, 'DML-optimized');
                    } catch (runErr) {
                        try { dmlModelSession.release(); } catch (_) {}
                        throw runErr;
                    }
                    _validatedSessionModels.add(validationKey);
                    await _rememberValidation(dmlOptimizedEpKey, 'dml-optimized');
                } else if (dmlOptimizedCached) {
                    _validatedSessionModels.add(validationKey);
                }
                return { session: dmlModelSession, ep: 'cpu', warmedUp: runValidation || !!dmlOptimizedCached };
            } catch (dmlModelErr) {
                console.log(`[OnnxSVSPipeline] ${path.basename(dmlModelPath)} DML-optimized model load failed: ${dmlModelErr.message.substring(0, 60).split('\n')[0]}`);
            }
        }
    }

    const cpuSession = await ort.InferenceSession.create(modelPath,
        buildSessionOptions({ executionProviders: ['cpu'] }));
    if (!runValidation) {
        console.log(`[OnnxSVSPipeline] ${modelName} loaded [CPU] (reload, validation skipped)`);
        return { session: cpuSession, ep: 'cpu', warmedUp: false };
    }
    const cpuEpKey = sessionValidationCache.buildValidationEpKey({ provider: 'cpu' });
    const cpuCached = await _cachedValidation(cpuEpKey);
    if (cpuCached) {
        _validatedSessionModels.add(validationKey);
        console.log(`[OnnxSVSPipeline] ${modelName} loaded [CPU] (validation=persistent-cache)`);
        return { session: cpuSession, ep: 'cpu', warmedUp: true };
    }
    try {
        await _runWithPrecisionFallback(cpuSession, 'CPU');
    } catch (runErr) {
        // 当 DML EP 不可用而回退到 CPU 时，dummy 输入可能与模型的静态形状不匹配。常见情况：
        //   1. *_dml.onnx 静态形状模型（diff_step seq_len=2048, vocoder seq_len=500）
        //      与动态 dummy（seq_len=3）不匹配 → "invalid dimensions"
        //   2. mel_transform.onnx 形状为静态 [1,24000]（SAMPLE_RATE），dummy 也是 [1,24000] → "invalid dimensions"
        // 模型已成功加载（create 成功），验证失败仅因 dummy 不匹配，
        // 跳过验证直接返回会话，首次实际推理时自然验证。动态形状的 fp16 模型不受影响。
        // 注：FP16/FP32 类型不匹配已由 _runWithPrecisionFallback 自动重试，到达此处说明
        // 两种精度均失败（非类型问题）或 alternate dummy 不可用。
        const errSummary = runErr.message.substring(0, 80).split('\n')[0];
        const isDummyMismatch = runErr.message.includes('invalid dimensions')
            || runErr.message.includes('is missing in \'feeds\'');
        if (isDummyMismatch) {
            console.warn(`[OnnxSVSPipeline] ${modelName} CPU validation skipped (dummy mismatch): ${errSummary}`);
            console.log(`[OnnxSVSPipeline] ${modelName} loaded [CPU] (validation skipped)`);
            return { session: cpuSession, ep: 'cpu', warmedUp: false };
        }
        try { cpuSession.release(); } catch (_) {}
        throw runErr;
    }
    _validatedSessionModels.add(validationKey);
    await _rememberValidation(cpuEpKey, 'cpu');
    console.log(`[OnnxSVSPipeline] ${modelName} loaded [CPU] (inference verified)`);
    return { session: cpuSession, ep: 'cpu', warmedUp: true };
}

/**
 * WebNN 会话代理 — 将 session.run() 调用通过 IPC 转发到渲染进程的 WebNN 推理引擎
 */
class WebNNSessionProxy {
    constructor(modelId) {
        this.modelId = modelId;
    }

    async run(feeds) {
        const wc = getMainWindowWebContents();
        if (!wc) throw new Error('No renderer window for WebNN inference');

        // 序列化输入张量
        const serializedInputs = {};
        for (const [name, tensor] of Object.entries(feeds)) {
            serializedInputs[name] = {
                data: tensor.data,
                dims: tensor.dims,
                type: tensor.type,
            };
        }

        return new Promise((resolve, reject) => {
            requestInference(wc, this.modelId, serializedInputs, `WebNN inference timeout (${this.modelId})`)
                .then((result) => {
                    if (result && result.error) {
                        reject(new Error(result.error));
                        return;
                    }
                    // 反序列化输出张量
                    // data 现在是 TypedArray（Float32Array/Uint16Array）或 string[]（int64）
                    const outputTensors = {};
                    for (const [name, out] of Object.entries(result)) {
                        let typedData;
                        if (out.type === 'float16') {
                            typedData = out.data instanceof Uint16Array ? out.data : new Uint16Array(out.data);
                        } else if (out.type === 'int64') {
                            typedData = Array.isArray(out.data)
                                ? BigInt64Array.from(out.data.map(v => BigInt(v)))
                                : out.data;
                        } else {
                            typedData = out.data instanceof Float32Array ? out.data : new Float32Array(out.data);
                        }
                        outputTensors[name] = new ort.Tensor(out.type || 'float32', typedData, out.dims);
                    }
                    resolve(outputTensors);
                })
                .catch(reject);
        });
    }

    release() {
        // WebNN Model卸载由 pipeline dispose 统一处理
    }
}

/**
 * 崩溃面包屑包装（不改变行为）。
 *
 * session 创建是原生崩溃的高发段：ORT 建图、EP 插件注册、TRT engine 反序列化
 * 都在这里。worker 进程被 AV 杀掉时 JS 栈全丢，只有同步写盘的日志能留下
 * "正在建哪个模型、用哪个 EP、走到哪一步"。主进程里 `_fd` 未打开，这里等价 no-op。
 */
// SXS_WORKER_LOG_RUN=0 时保留 detached 守卫但不写逐调用日志（减少时序扰动）。
const _RUN_TRACE = process.env.SXS_WORKER_LOG_RUN !== '0';

/**
 * 输入 buffer 已被 postMessage 移交（detached）时，ORT 原生层会拿到失效的
 * 数据指针并在内部读野指针（0xC0000005）——JS 侧先拦下来，把原生崩溃
 * 变成带会话名/输入名的明确异常。
 */
function _assertFeedsAttached(feeds, sessionKey) {
    if (!feeds || typeof feeds !== 'object') return;
    for (const [name, value] of Object.entries(feeds)) {
        if (!value) continue;
        const view = ArrayBuffer.isView(value) ? value : value.data;
        if (view && ArrayBuffer.isView(view) && view.buffer && view.buffer.byteLength === 0) {
            crashLog.step('run.detached-input', { sessionKey, input: name });
            throw new Error(`[crashGuard] session=${sessionKey} input=${name} 的底层 buffer 已 detached(byteLength=0)；继续进入 ORT 会触发 0xC0000005`);
        }
    }
}

/**
 * 给 session.run 挂一条面包屑：崩溃前最后一条 `run.begin` 直接点名
 * "哪个会话 + 什么输入形状"进入了 ORT 原生层。
 *
 * 只做只读观测：不改输入、不改返回值、异常原样抛回。
 */
function _traceSessionRun(session, sessionKey, modelName) {
    if (!session || typeof session.run !== 'function' || session.__sxsRunTraced) return session;
    const original = session.run.bind(session);
    const describe = (feeds) => {
        if (!feeds || typeof feeds !== 'object') return '';
        const parts = [];
        for (const [name, value] of Object.entries(feeds)) {
            if (parts.length >= 3) { parts.push('…'); break; }
            const dims = value && value.dims;
            parts.push(dims ? `${name}[${[].concat(dims).join('x')}]` : name);
        }
        return parts.join(' ');
    };
    const traced = function tracedRun(feeds, options) {
        _assertFeedsAttached(feeds, sessionKey);
        if (_RUN_TRACE) crashLog.step('run.begin', { sessionKey, model: modelName, feeds: describe(feeds) });
        let result;
        try {
            result = original(feeds, options);
        } catch (err) {
            if (_RUN_TRACE) crashLog.step('run.throw', { sessionKey, message: err && err.message });
            throw err;
        }
        if (result && typeof result.then === 'function') {
            return result.then(
                (value) => { if (_RUN_TRACE) crashLog.step('run.done', { sessionKey }); return value; },
                (err) => { if (_RUN_TRACE) crashLog.step('run.reject', { sessionKey, message: err && err.message }); throw err; },
            );
        }
        if (_RUN_TRACE) crashLog.step('run.done', { sessionKey });
        return result;
    };
    try {
        session.run = traced;
        session.__sxsRunTraced = true;
    } catch (_) { /* 只读对象：跳过 */ }
    return session;
}

async function createSessionWithValidationTraced(...args) {
    const [modelPath, sessionKey, , dmlDeviceId, isFP16, useStaticShapes] = args;
    const modelName = (() => {
        try { return require('node:path').basename(modelPath); } catch (_) { return String(modelPath); }
    })();
    crashLog.step('session.begin', { model: modelName, sessionKey, fp16: !!isFP16, static: !!useStaticShapes, dmlDeviceId });
    const started = Date.now();
    try {
        const result = await createSessionWithValidation(...args);
        crashLog.step('session.done', { model: modelName, sessionKey, ep: result && result.ep, ms: Date.now() - started });
        if (result && result.session) _traceSessionRun(result.session, sessionKey, modelName);
        return result;
    } catch (err) {
        crashLog.step('session.error', { model: modelName, sessionKey, message: err && err.message, ms: Date.now() - started });
        throw err;
    }
}

module.exports = {
    getMainWindowWebContents,
    classifyDevice,
    gpuCacheToDevices,
    enumerateGPUsViaNodeGpuInfo,
    enumerateDMLDevicesInProcess,
    enumerateDMLDevices,
    detectBestGPU,
    selectBestDevice,
    buildModelDeviceMapping,
    detectBestDevice,
    createSessionWithValidation: createSessionWithValidationTraced,
    ensureOrtEnv,
    WebNNSessionProxy,
    DUMMY_TEST_INPUTS_FP32,
    DUMMY_TEST_INPUTS_FP16,
};
