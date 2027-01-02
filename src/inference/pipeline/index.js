const { IPC_CHANNELS } = require('../../shared/ipcChannels');
const { ownsWholeBuffer } = require('../../shared/pcmTransfer');
const { normalizeVolumeEnvelope, applyVolumeEnvelopeInPlace } = require('../../shared/volumeEnvelope');
// 崩溃安全日志：分段/会话级面包屑，worker 内生效，主进程/测试内为 no-op。
const crashLog = require('../workerCrashLog');
const path = require('node:path');
const fs = require('node:fs');

// float16 patch 不再在模块加载时自执行（那会顺带把 ORT native addon 拉起）。
// 改由 ortRuntime.getOrt() 在真正加载 ORT 之后调用，见 src/inference/ortRuntime.js。
const { getOrt } = require('../ortRuntime.js');

const { SAMPLE_RATE, HOP_SIZE, MEL_DIM, EMBED_DIM: _EMBED_DIM, COND_DIM, ONNX_MODEL_FILES, SIFIGAN_STATS_FILE, CFG_STRENGTH, CFG_RESCALE, DEFAULT_DIFF_STEPS, MAX_SAFE_FRAMES, NPU_STATIC_SEQ_LEN, DIFF_STEP_MAX_SEQ_LEN, CHUNK_CONTEXT_MIN_FRAMES, CHUNK_CONTEXT_MAX_FRAMES, CHUNK_CACHE_BLOCK_FRAMES } = require('./constants');
const { getMainWindowWebContents, classifyDevice: _classifyDevice, enumerateDMLDevices, detectBestGPU, createSessionWithValidation, WebNNSessionProxy, DUMMY_TEST_INPUTS_FP32, DUMMY_TEST_INPUTS_FP16 } = require('./modelLoader');
const sessionValidationCache = require('./sessionValidationCache');
const { buildSessionOptions } = require('../shared/ortOptions');
const { isCpuOnlyBackend } = require('../shared/epPolicy');
const { TextProcessing } = require('./textProcessing');
const { Preprocessing } = require('./preprocessing');
const { Diffusion } = require('./diffusion');
const { planStaticWindows } = require('./staticShapePlan.js');
const { formatXtStats } = require('./diffusionStats.js');
const { DEFAULT_SOLVER } = require('./samplers');
const { hannCrossfadeMel } = require('./wsola');
const { Postprocessing, parseWavBuffer: _parseWavBuffer, isVramOOMError, applyFinalOutputGain } = require('./postprocessing');
const { normalizeMelPostprocessOptions, applyMelPostprocess, applyMelPostprocessWindow, computeMelFrameOffset } = require('./melPostprocess');
const { AudioSegmentation } = require('./audioSegmentation');
const { createFloatTensor: _createFloatTensor, outputToFloat32: _outputToFloat32, gpuDrainAdaptive, gpuDrainLong, markGpuOom, throwIfCancelled, cancelledError: _cancelledError } = require('./utils');
const { requestModelLoad, requestSynthesis } = require('./webnnIpc');
const { getEffectiveVocoderChunkFrames } = require('../../main/gpuInfo');
// pipeline hook 执行器。module 级注入，没注入时原样返回 —— 单测与 CLI 走这条。
const { applyPipelineHooks } = require('../../main/plugins/PipelineHooks');

/**
 * Read diagnosticMode flag lazily from settings. Returns false if settings
 * cannot be loaded (e.g. running outside Electron main process, in tests).
 * Used to gate [DiffusionDiag] / [VocoderDiag] statistical console.log
 * blocks; NaN/Inf fatal console.error is always-on regardless of this flag.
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

// Mel frame rate (Hz) = sample_rate / hop_size; used for chunk time calculation
const MEL_FRAME_RATE = SAMPLE_RATE / HOP_SIZE;

// Module-level constants
// JP-specific models that must be swapped from the JP directory when
// language is 'ja'. cond_emb MUST be included because JP fine-tuning adapts
// it to the JP feature distribution — using the base cond_emb with JP
// preflow+embedding causes severe phoneme corruption.
// diff_step_dml MUST be included (v3+): JP fine-tuning injects LoRA into
// 22 DiffLlama attention layers; merged weights must swap for proper JP
// acoustic modeling. v1/v2 did not include this (DiffLlama was frozen).
// note_pitch_encoder is intentionally NOT included: pitch is a MIDI index
// with no language-specific semantic, so JP shares the base pitch encoder.
const JP_MODEL_FILES = new Set([
  'note_text_encoder.onnx',
  'preflow.onnx',
  'cond_emb.onnx',
  'diff_step_dml.onnx',
]);
const SMALL_MODEL_THRESHOLD = 50 * 1024 * 1024;
const PRECISION_SUBDIR_MAP = {
    'int8': 'int8',
    'fp16': 'fp16',
    'int8-npu': path.join('int8', 'optimized_npu'),
};

const SESSION_KEYS = [
    'noteTextEncoder', 'notePitchEncoder', 'noteTypeEncoder',
    'f0Encoder', 'preflow', 'condEmb', 'diffStep', 'vocoder', 'melTransform',
];

// Module-level dynamic release flag for diffStep-before-vocoder.
// Set to true when a vocoder inference throws isVramOOMError; the next
// _maybeUnloadDiffStepBeforeVocoder call will then return true (release)
// regardless of the user setting, and the flag is cleared after that
// segment completes. This avoids imposing the 1-3s/segment reload tax on
// all users while still recovering from rare OOM events.
let _dynamicReleaseDiffStepNextSegment = false;

/**
 * 检测数组中是否存在 NaN / Inf（首次命中即返回，用于缓存写入前的快速校验）。
 * @param {Float32Array} arr
 * @returns {boolean}
 */
function _hasNonFinite(arr) {
    if (!arr || typeof arr.length !== 'number') return true;
    for (let i = 0; i < arr.length; i++) {
        if (!Number.isFinite(arr[i])) return true;
    }
    return false;
}

/**
 * mel_transform 会话是否仍是 float16 输入（历史下载的 fp16 图）。
 *
 * DML 的 fp16 STFT kernel 会退化成常量输出（实测 SQNR -9.4 dB、输出标准差 0），
 * 而 CPU EP 计算 fp16 图是正确的（66 dB）。这类老文件必须显式换到 CPU，
 * 否则参考音频的 mel 会变成常数、条件完全失效且不会报错。
 * @param {Object} session
 * @returns {boolean}
 */
function _melSessionIsFP16Input(session) {
    try {
        const meta = session && session.inputMetadata;
        if (Array.isArray(meta) && meta.length > 0) {
            return String(meta[0].type || '').includes('float16');
        }
        const names = (session && session.inputNames) || [];
        if (meta && names.length > 0) {
            const entry = meta[names[0]];
            return String((entry && entry.type) || '').includes('float16');
        }
    } catch (_) { /* metadata 不可用 → 当作 fp32 */ }
    return false;
}

class OnnxSVSPipeline {
    constructor(modelDir, options = {}) {
        this.baseModelDir = modelDir; // Base dir before precision subdir (for shared models)
        this._modelPrecision = options.modelPrecision || null;
        this.modelDir = this._resolveModelDir(modelDir, options.modelPrecision);
        // dummy 校验结果持久化目录（userData）。worker_threads 里没有 electron.app，
        // 由 svsIpc 经 pipelineOptions 注入；主进程场景可以直接解析 userData。
        if (options.userDataDir) sessionValidationCache.configureCacheDir(options.userDataDir);
        this.languageOverride = options.languageOverride || null; // 'ja' for Japanese
        this._japaneseVocalization = options.japaneseVocalization || 'en-phonemes';
        this.jpModelDir = this._resolveJpModelDir(modelDir, options.modelPrecision);
        this.sessions = {};
        this.sessionEPs = {};
        // ===== Three-tier precision separation =====
        // SVS 模型按精度管理分为三类（见 modelManager.js 的 BASE_SVS_MODEL_FILES /
        // DIFF_STEP_MODEL_FILES / VOCODER_MODEL_FILES）：
        //   1. baseModelsIsFP16: 7 个基础模型共用（probe preflow 检测）
        //      - note_text_encoder / note_pitch_encoder / note_type_encoder / f0_encoder
        //      - preflow / cond_emb / mel_transform
        //   2. diffStepIsFP16: diff_step 独立精度（W16A32 回退 FP32 时与 base 不同）
        //   3. vocoderIsFP16: vocoder 独立精度（由 vocoder 文件类型/大小检测）
        // 三者互不影响，分别跟踪。`isFP16` 为 `baseModelsIsFP16` 的历史别名，
        // 保留以兼容外部引用（cli.js / webnn / tests 等）。
        this.isFP16 = false; // 基础模型精度（历史字段名，等同 baseModelsIsFP16）
        this.diffStepIsFP16 = false; // diff_step 独立精度（可能与 isFP16 不同，如 W16A32 回退到 FP32 时）
        this.vocoderIsFP16 = false; // vocoder 独立精度（由 vocoder 输入类型/文件标记检测，与 isFP16 解耦）
        this.vocoderIsW16A32 = false; // vocoder 为 W16A32（权重 FP16 / 激活 FP32），mel 输入必须喂 float32
        // QDIT 量化 diff_step（int8 新模型）签名标志：x/diffusion_step/x_mask(bool)。
        // 供 svsWorker snapshot / 渲染进程弹窗提示使用。
        this.diffStepIsQDIT = false; // 当前 diff_step 是否为 QDIT 新模型
        this.diffStepLegacyInt8Incompatible = false; // int8 目录下检测到旧模型（cond≠1024）时置 true
        this.gpuDeviceName = '';
        this.dmlDeviceId = undefined;
        this.initialized = false;
        this.userDeviceId = options.deviceId;
        this.preferredDeviceType = options.preferredDeviceType || null;
        this.inferenceProvider = options.inferenceProvider || 'ortnode';
        this.webnnDeviceType = null; // 'npu' | 'gpu'，仅当 useWebNN 时有效
        this.useWebNN = false;
        // int8 与 int8-npu 的基础模型（note_*_encoder / f0_encoder / preflow / cond_emb /
        // mel_transform）是静态 [1, NPU_STATIC_SEQ_LEN] 图上，所以这里管的是**基础模型**
        // 与"2048 帧分段/钳制"这条链路。
        this.useStaticShapes = options.modelPrecision === 'int8' || options.modelPrecision === 'int8-npu';
        // diff_step 是否静态**单独跟踪**：int8 v2（W8A32）的 diff_step 是动态导出，
        // 而同一个仓库里的基础模型仍然是静态 2048。两者共用一个标志会出现两种错误：
        //   · 用基础模型的 true 去跑动态 diff_step → 被无谓 pad 到 2048 并截尾；
        //   · 用 diff_step 的 false 去补基础模型 → 静态 encoder 收到 [1,13] 直接报
        //     "Got: 13 Expected: 2048"。
        // 因此 padding 相关的传递必须用这个字段（见 _runDiffStep 与三个 diffusion 调用点），
        // 而分段/钳制仍由上面的 useStaticShapes 决定 —— 静态 encoder 才是 2048 的约束方。
        this.diffStepStaticShapes = this.useStaticShapes;
        this.vocoderType = 'default';            // 'default' | 'sifigan'，_doInit 中从 settings 读取覆盖
        this.sifiganPrecision = 'fp32';          // 'fp32' | 'fp16'，仅 vocoderType='sifigan' 时生效，控制加载哪个 onnx 变体
        this.sifiganStatsMissing = false;        // SiFiGAN stats 文件缺失标志（运行时兜底归一化用）
        this.sifiganStatsPath = null;            // sifigan_stats.joblib 路径（与 onnx 同目录）
        this._resolvedVocoderFile = null;       // 解析后的 vocoder 文件名（供 _detectVocoderPrecision / loadModel 复用）
        this._currentF0Hz = null;                // 当前推理的 F0 序列（Hz，mel 帧率=50Hz），供 SiFiGAN vocoder 使用；null 表示缺失
        this._currentPromptSeq = null;           // 当前推理的参考段 token 序列（由 .sxssinger 标注构建），null = prompt cond 置零
        // LRU 缓存：保留最近 N 次合成结果，支持 A/B 比较场景，避免微调单音符时全量重算
        this._synthCache = null;                 // 单条目快速访问指针（指向 _synthCacheMap 中最新条目，兼容旧代码）
        this._synthCacheMap = null;              // Map<key, {audio, size}>，按插入顺序天然 LRU
        this._synthCacheMaxEntries = 4;          // 最大缓存条目数
        this._synthCacheMaxBytes = 200 * 1024 * 1024; // 最大缓存字节数（200MB ≈ 4 分钟音频 × 4 条）
        this._synthCacheBytes = 0;               // 当前缓存占用字节数
        // 分片级 LRU 缓存：长音频多 segment 合成时，未改动 segment 直接复用缓存音频，
        // 只对改动 segment 重算 diffusion+vocoder。与 _synthCacheMap 独立（粒度更细），
        // 在 _synthCacheMap MISS 后才查询，命中即跳过该 segment 的推理。
        this._segCacheMap = null;                // Map<key, {audio, size}>，按插入顺序天然 LRU
        this._segCacheMaxEntries = 32;           // 单 segment ≤30s≈2.88MB，32 条 ≈ 92MB
        this._segCacheMaxBytes = 300 * 1024 * 1024; // 最大缓存字节数（300MB）
        this._segCacheBytes = 0;                 // 当前分片缓存占用字节数
        // Streaming chunk cache. Entries are committed immediately after each
        // diffusion+vocoder chunk, so cancellation does not discard completed work.
        this._chunkCacheMap = null;              // Map<key, {audio, mel, mpKey, ranges, size}>
        this._chunkCacheMaxEntries = 128;
        this._chunkCacheMaxBytes = 384 * 1024 * 1024;
        this._chunkCacheBytes = 0;
        // mel 级 LRU 缓存：缓存 diffstep 的**原始** mel（未做频谱后处理）。
        // 音色曲线（melPostprocess）只改写 vocoder 输入，与 diffstep 产物无关 ——
        // 其缓存键不含 melPostprocess（_computeMelCacheKey），音色曲线修改后命中
        // 即跳过 encoder+diffusion，仅重新后处理 + vocoder。
        // 音高曲线在键内（pitchCurveF0），改动必然重新推理。
        this._melCacheMap = null;                // Map<key, {mel, frames, size}>，按插入顺序天然 LRU
        this._melCacheMaxEntries = 8;
        this._melCacheMaxBytes = 384 * 1024 * 1024;
        this._melCacheBytes = 0;
        // One-entry whole-stream cache: avoids repeating region preparation, encoders,
        // diffusion and vocoder work on immediate replay. Chunk copies are retained so
        // cached playback preserves the same streaming timing/event contract.
        this._multiStreamResultCache = null;
        this._initPromise = null;
        // 合成串行化锁：防止连续两次 synthesize() 调用并发。
        // 场景：合成 A 完成 → _recreateHeavySessionsAfterSynthesis() 释放 diffStep/vocoder
        // 并开始 reload；合成 B 启动 → ensureAllModelsLoaded() 发现 diffStep 缺失也尝试 reload。
        // 两个 reload 并发加载同一大模型（diffStep 846MB）→ 显存翻倍 → OOM。
        // _synthPromise 将 synthesize 串行化，B 等 A 完全结束（含 session 重建）才启动。
        this._synthPromise = null;

        // 模型加载进度回调（可选）。首次 init() 时主进程把每条进度经
        // 'svs:loadProgress' 转发给渲染进程，用于在传输控件右侧显示
        // "模型加载中 xx% · 剩余 Ns"。未提供时是 no-op，不影响 CLI / 测试。
        this._onLoadProgress = typeof options.onLoadProgress === 'function'
            ? options.onLoadProgress
            : null;
        this._loadProgressPct = 0;

        // Initialize sub-modules
        this._textProcessing = new TextProcessing({ japaneseVocalization: this._japaneseVocalization });
        this.phone2idx = this._textProcessing.phone2idx;
        this.enG2pDict = this._textProcessing.enG2pDict;
        this._preprocessing = new Preprocessing(this._textProcessing);
        this._diffusion = new Diffusion();
        this._postprocessing = new Postprocessing();
        this._audioSegmentation = new AudioSegmentation();
        this._audioSegmentation.japaneseVocalization = this._japaneseVocalization;
    }

    /**
     * 更新日语发声模式（en-phonemes / hybrid / jp-lora）并清空所有合成缓存。
     * 主进程 settingsIpc 在切换该设置时调用；worker client 通过同名 IPC 命令
     * 转发到 worker 内的 pipeline，避免 worker 环境缺少 _textProcessing 时代
     * 设置不生效。
     */
    setJapaneseVocalization(value) {
        const mode = (value === 'jp-lora' || value === 'hybrid') ? value : 'en-phonemes';
        if (this._textProcessing) this._textProcessing.japaneseVocalization = mode;
        this._japaneseVocalization = mode;
        if (this._audioSegmentation) this._audioSegmentation.japaneseVocalization = mode;
        this.clearSynthCache();
        return { success: true, japaneseVocalization: mode };
    }

    /**
     * 基础模型精度（baseModelsIsFP16）的读写访问器。
     * 内部与 `this.isFP16` 保持同步 —— `isFP16` 是历史字段名，保留以兼容外部
     * 引用（cli.js / webnn/index.js / tests）；新代码推荐使用 `baseModelsIsFP16`
     * 以明确语义：该标志只代表 7 个基础模型（probe preflow）的精度，与
     * diffStepIsFP16 / vocoderIsFP16 相互独立。
     */
    get baseModelsIsFP16() {
        return this.isFP16;
    }

    set baseModelsIsFP16(value) {
        this.isFP16 = !!value;
    }

    /**
     * Detect if notes contain Japanese content.
     * Returns true if any lyric contains Japanese characters or jp_* phonemes.
     */
    static detectJapanese(notes) {
        if (!notes || !Array.isArray(notes)) return false;
        for (const note of notes) {
            const lyric = note.lyric || '';
            if (!lyric) continue;
            // Check for jp_* phonemes
            if (lyric.startsWith('jp_') || lyric.includes('jp_')) return true;
            // Check for hiragana/katakana
            if (/[ぁ-ゟァ-ヿ]/.test(lyric)) return true;
        }
        return false;
    }

    hasJpModels() {
        // 实时检查文件存在性：用户可能在 pipeline 创建后才下载 JP 模型，
        // 此时构造时缓存的 _hasJpModelsCached 已过期。同时重新解析 jpModelDir，
        // 因为用户可能在 pipeline 创建后才创建 JP 文件夹。
        if (!this.jpModelDir) {
            this.jpModelDir = this._resolveJpModelDir(this.baseModelDir, this._modelPrecision);
            if (!this.jpModelDir) return false;
        }
        return fs.existsSync(path.join(this.jpModelDir, 'note_text_encoder.onnx')) &&
               fs.existsSync(path.join(this.jpModelDir, 'preflow.onnx')) &&
               fs.existsSync(path.join(this.jpModelDir, 'cond_emb.onnx')) &&
               fs.existsSync(path.join(this.jpModelDir, 'diff_step_dml.onnx'));
    }

    _resolveModelDir(baseDir, modelPrecision) {
        const resolved = path.resolve(baseDir);
        const subdir = PRECISION_SUBDIR_MAP[modelPrecision];
        if (subdir) {
            const subDir = path.join(resolved, subdir);
            if (fs.existsSync(subDir)) {
                console.log(`[OnnxSVSPipeline] Using ${modelPrecision} Model directory: ${subDir}`);
                return subDir;
            }
            console.warn(`[OnnxSVSPipeline] ${modelPrecision} directory not found: ${subDir}, falling back to default directory`);
        }
        return resolved;
    }

    _resolveJpModelDir(baseDir, modelPrecision) {
        const resolved = path.resolve(baseDir);
        const subdir = PRECISION_SUBDIR_MAP[modelPrecision];
        const jpDir = subdir ? path.join(resolved, subdir, 'JP') : path.join(resolved, 'JP');
        if (fs.existsSync(jpDir)) {
            console.log(`[OnnxSVSPipeline] JP model directory found: ${jpDir}`);
            return jpDir;
        }
        return null;
    }

    /**
     * Get the model path for a specific model file, considering language override.
     * JP models (note_text_encoder, preflow, cond_emb, diff_step_dml) come from
     * jpModelDir when language is 'ja'. All other models (including
     * note_pitch_encoder) come from the base modelDir.
     */
    _getModelPath(modelFile) {
        if (this.languageOverride === 'ja' && this.jpModelDir && JP_MODEL_FILES.has(modelFile)) {
            return path.join(this.jpModelDir, modelFile);
        }
        const primaryPath = path.join(this.modelDir, modelFile);
        // SiFiGAN 文件不随主模型一起做精度转换，可能仅存在于 baseModelDir（onnx_models/ 根目录）
        // 而非精度子目录（fp16/int8）。当 modelDir 是精度子目录且 sifigan 文件不在其中时，
        // 回退到 baseModelDir 查找，避免 _resolveVocoderFile 误判"模型缺失"触发 default vocoder 回退。
        if (this.baseModelDir && this.modelDir !== this.baseModelDir &&
            (modelFile.startsWith('sifigan_') || modelFile === SIFIGAN_STATS_FILE)) {
            if (!fs.existsSync(primaryPath)) {
                return path.join(this.baseModelDir, modelFile);
            }
        }
        return primaryPath;
    }

    /**
     * Incrementally swap only the language-specific models
     * (note_text_encoder, preflow, cond_emb, diff_step_dml).
     * Other models (vocoder, note_pitch_encoder, etc.) stay loaded.
     * Returns true if swap was performed, false if already using the requested language.
     */
    async swapLanguageModels(newLanguage) {
        if (newLanguage === this.languageOverride) return false;
        if (!this.initialized) return false;

        const langModels = [
            { key: 'noteTextEncoder', file: 'note_text_encoder.onnx' },
            { key: 'preflow', file: 'preflow.onnx' },
            { key: 'condEmb', file: 'cond_emb.onnx' },
            { key: 'diffStep', file: 'diff_step_dml.onnx' },
        ];

        const oldLang = this.languageOverride;
        this.languageOverride = newLanguage;

        // Check if JP models exist for new language
        if (newLanguage === 'ja' && !this.hasJpModels()) {
            console.warn('[OnnxSVSPipeline] JP models not found, reverting to base');
            this.languageOverride = oldLang;
            throw new Error('JP_MODELS_MISSING');
        }

        console.log(`[OnnxSVSPipeline] Swapping language models: ${oldLang || 'base'} -> ${newLanguage || 'base'}`);

        // 切换语言模型后旧缓存不再适用（不同语言的 phoneme embedding/preflow/cond_emb/diff_step
        // 会产生不同音频），必须清空，否则会命中缓存返回错误语言的音频。
        this.clearSynthCache();

        for (const { key, file } of langModels) {
            // Release old session and delete references BEFORE loading new one.
            // 旧版仅 release 但保留 this.sessions[key] 引用，若后续 createSessionWithValidation
            // 抛错，this.sessions[key] 仍指向已释放的 session，ensureAllModelsLoaded() 检查
            // !this.sessions[key] 为 false 跳过重载，导致下一次合成使用已释放的 session 崩溃。
            if (this.sessions[key] && typeof this.sessions[key].release === 'function') {
                try { this.sessions[key].release(); } catch (_) {}
            }
            delete this.sessions[key];
            delete this.sessionEPs[key];

            // Resolve actual file to load (int8 优先 QDIT diffstep.onnx，
            // 其余处理 diff_step_dml → diff_step fallback)
            let resolvedFile = file;
            if (file === 'diff_step_dml.onnx') {
                resolvedFile = await this._resolveDiffStepFile();
                const dmlPath = this._getModelPath(resolvedFile);
                console.log(`[OnnxSVSPipeline] Loading diff_step from: ${dmlPath}, isFP16=${this.isFP16}, dmlDeviceId=${this.dmlDeviceId}`);
                // Check file size for diagnostic
                try {
                    const stat = await fs.promises.stat(dmlPath);
                    console.log(`[OnnxSVSPipeline] ${resolvedFile} file size: ${(stat.size / 1024 / 1024).toFixed(1)} MB`);
                } catch (_) {}
            }

            // Load new model from the updated path
            const modelPath = this._getModelPath(resolvedFile);
            try {
                const { session, ep } = await createSessionWithValidation(
                    modelPath, key, this.gpuDeviceName, this.dmlDeviceId, this.isFP16, false
                );
                this.sessions[key] = session;
                this.sessionEPs[key] = ep;
                console.log(`[OnnxSVSPipeline] ${resolvedFile} swapped [${ep}] -> ${modelPath}`);
            } catch (err) {
                // diff_step W16A32 回退（与 _loadModelsPartitioned / loadModel 一致）
                if (key === 'diffStep' && this.baseModelDir && this.modelDir !== this.baseModelDir) {
                    console.warn(`[OnnxSVSPipeline] diff_step swap failed, trying FP32 from ${this.baseModelDir}: ${err.message.substring(0, 80)}`);
                    const fp32Path = path.join(this.baseModelDir, resolvedFile);
                    let fp32Exists = false;
                    try { await fs.promises.access(fp32Path); fp32Exists = true; } catch (_) {}
                    if (fp32Exists) {
                        const { session, ep } = await createSessionWithValidation(
                            fp32Path, key, this.gpuDeviceName, this.dmlDeviceId, false, false
                        );
                        this.sessions[key] = session;
                        this.sessionEPs[key] = ep;
                        console.log(`[OnnxSVSPipeline] diff_step FP32 swapped from baseModelDir [${ep}] (W16A32 fallback)`);
                    } else {
                        throw err;
                    }
                } else {
                    console.error(`[OnnxSVSPipeline] Failed to swap ${resolvedFile}:`, err.message);
                    throw err;
                }
            }
            // 语言切换后重新检测 diff_step 精度
            if (key === 'diffStep') this._detectDiffStepPrecision();
        }

        return true;
    }

    /**
     * 增量切换 vocoder（仅重载 vocoder session，保留其他 session 不动）
     * 参考 swapLanguageModels 的模式：只释放并重载目标 session，避免整体 pipeline 重建。
     * 用于 settings.vocoderType 变化时最小化重载，避免主模型（encoders/preflow/condEmb/diffStep/melTransform）被重新加载。
     *
     * loadModel 内部已处理 SiFiGAN 加载失败回退默认 vocoder 的逻辑，
     * 因此此处仅依赖 loadModel 的结果；若加载失败则尝试回退到旧 vocoderType 防止 vocoder 空缺。
     *
     * @param {'default'|'sifigan'} newVocoderType
     * @returns {Promise<boolean>} true 表示切换成功；false 表示未切换（类型相同/未初始化）
     */
    async swapVocoder(newVocoderType) {
        if (newVocoderType !== 'default' && newVocoderType !== 'sifigan') return false;
        if (!this.initialized) return false;
        if (newVocoderType === this.vocoderType) return false;

        const oldVocoderType = this.vocoderType;
        console.log(`[OnnxSVSPipeline] Swapping vocoder: ${oldVocoderType} -> ${newVocoderType}`);

        // 释放当前 vocoder session
        if (this.sessions['vocoder'] && typeof this.sessions['vocoder'].release === 'function') {
            try { this.sessions['vocoder'].release(); } catch (_) {}
        }
        delete this.sessions['vocoder'];
        delete this.sessionEPs['vocoder'];

        // 更新 vocoderType 并重新解析文件路径（四级回退）
        this.vocoderType = newVocoderType;
        // 切换 vocoder 类型时同步刷新 sifiganPrecision（避免使用旧缓存值，与 settings.json 保持一致）
        if (newVocoderType === 'sifigan') {
            try {
                const { loadSettings } = require('../../main/settings');
                const settings = loadSettings();
                this.sifiganPrecision = settings.sifiganPrecision === 'fp16' ? 'fp16' : 'fp32';
            } catch (_) { /* 保持默认 fp32 */ }
        }
        await this._resolveVocoderFile();

        // 加载新 vocoder（loadModel 内部处理 sifigan 失败回退默认 vocoder 的逻辑）
        const result = await this.loadModel('vocoder');
        if (!result.success) {
            // 加载失败：回退到旧 vocoderType，避免留下空 vocoder session
            console.error(`[OnnxSVSPipeline] Vocoder swap to ${newVocoderType} failed: ${result.error}, reverting to ${oldVocoderType}`);
            this.vocoderType = oldVocoderType;
            await this._resolveVocoderFile();
            const revertResult = await this.loadModel('vocoder');
            if (!revertResult.success) {
                throw new Error(`Vocoder swap failed and revert also failed: ${revertResult.error}`);
            }
            console.warn(`[OnnxSVSPipeline] Reverted to ${oldVocoderType} vocoder after failed swap`);
            return false;
        }

        // 清空合成缓存（不同 vocoder 会产生不同音频，旧缓存不再适用）
        this.clearSynthCache();

        console.log(`[OnnxSVSPipeline] Vocoder swapped [${result.ep || 'unknown'}] -> ${this._resolvedVocoderFile}`);
        return true;
    }

    /**
     * 增量切换 SiFiGAN 精度（FP16 ↔ FP32），仅重载 vocoder session。
     * 用于 settings.sifiganPrecision 变化且 vocoderType === 'sifigan' 时最小化重载。
     * 若当前 vocoderType !== 'sifigan'，则只更新字段值，不重载（下次 swapVocoder 到 sifigan 时生效）。
     *
     * @param {'fp16'|'fp32'} newPrecision
     * @returns {Promise<boolean>} true 表示已重载 vocoder；false 表示仅更新字段未重载
     */
    async swapSifiganPrecision(newPrecision) {
        if (newPrecision !== 'fp16' && newPrecision !== 'fp32') return false;
        const oldPrecision = this.sifiganPrecision;
        if (newPrecision === oldPrecision) return false;

        this.sifiganPrecision = newPrecision;
        console.log(`[OnnxSVSPipeline] SiFiGAN precision change: ${oldPrecision} -> ${newPrecision}`);

        // 若 pipeline 未初始化或当前非 sifigan，仅更新字段，等下次 init/swapVocoder 时生效
        if (!this.initialized || this.vocoderType !== 'sifigan') {
            console.log('[OnnxSVSPipeline] Pipeline not initialized or vocoderType !== sifigan, precision will apply on next sifigan load');
            return false;
        }

        // 释放当前 vocoder session
        if (this.sessions['vocoder'] && typeof this.sessions['vocoder'].release === 'function') {
            try { this.sessions['vocoder'].release(); } catch (_) {}
        }
        delete this.sessions['vocoder'];
        delete this.sessionEPs['vocoder'];

        await this._resolveVocoderFile();
        const result = await this.loadModel('vocoder');
        if (!result.success) {
            // 加载失败：回退到旧精度
            console.error(`[OnnxSVSPipeline] SiFiGAN precision swap to ${newPrecision} failed: ${result.error}, reverting to ${oldPrecision}`);
            this.sifiganPrecision = oldPrecision;
            await this._resolveVocoderFile();
            const revertResult = await this.loadModel('vocoder');
            if (!revertResult.success) {
                throw new Error(`SiFiGAN precision swap failed and revert also failed: ${revertResult.error}`);
            }
            console.warn(`[OnnxSVSPipeline] Reverted to SiFiGAN precision ${oldPrecision} after failed swap`);
            return false;
        }

        this.clearSynthCache();
        console.log(`[OnnxSVSPipeline] SiFiGAN precision swapped [${result.ep || 'unknown'}] -> ${this._resolvedVocoderFile}`);
        return true;
    }

    _getNpuFallbackPath(modelFile) {
        if (!this.useStaticShapes) return null;
        const fallbackDir = path.resolve(this.modelDir, '..');
        const fallbackPath = path.join(fallbackDir, modelFile);
        try {
            if (fs.existsSync(fallbackPath)) return fallbackPath;
        } catch (_) {}
        return null;
    }

    /**
     * 解析默认 vocoder 文件名（vocoder_dml.onnx 优先，缺失时回退 vocoder.onnx）。
     * SiFiGAN 加载失败时用于回退到默认 vocoder。
     * @returns {Promise<string>} 默认 vocoder 文件名
     */
    async _resolveDefaultVocoderFile() {
        try {
            await fs.promises.access(path.join(this.modelDir, 'vocoder_dml.onnx'));
            return 'vocoder_dml.onnx';
        } catch (_) {
            return 'vocoder.onnx';
        }
    }

    /**
     * 判断当前解析的 vocoder 文件是否为 SiFiGAN 变体（用于决定是否传双输入 dummy）。
     * @param {string} vocFile - vocoder 文件名
     * @returns {boolean}
     */
    _isSifiganVocoder(vocFile) {
        return typeof vocFile === 'string' && vocFile.startsWith('sifigan_');
    }

    /**
     * 获取 SiFiGAN 的验证用 dummy 输入（mel + f0 双输入）。
     * sessionKey 在管线中仍为 'vocoder'，故需通过 overrideDummyInputs 传入。
     * @returns {object} SiFiGAN dummy inputs（FP16 或 FP32）
     */
    _getSifiganDummyInputs() {
        // SiFiGAN 的实际精度由 _resolvedVocoderFile 决定（与主模型 isFP16 解耦）：
        // - sifigan_vocoder_dml_fp16.onnx → FP16 模型，期望 FP16 输入
        // - sifigan_vocoder_dml.onnx / sifigan_vocoder.onnx → FP32 模型，期望 FP32 输入
        // 主模型走 fp16 子目录时 this.isFP16=true，但 sifigan 文件未做精度转换（仍为 FP32），
        // 若按 isFP16 选 FP16 dummy 会导致 DML 推理验证失败（Unexpected input data type）。
        const file = this._resolvedVocoderFile || '';
        const isSifiganFp16 = file === 'sifigan_vocoder_dml_fp16.onnx';
        return isSifiganFp16 ? DUMMY_TEST_INPUTS_FP16.sifigan : DUMMY_TEST_INPUTS_FP32.sifigan;
    }

    /**
     * SiFiGAN 加载失败时回退到默认 vocoder（供 loadModel 复用）。
     * 解析默认 vocoder 文件 → 更新 _resolvedVocoderFile → 通过 createSessionWithValidation 加载。
     * @param {string} sessionKey - 会话键（应为 'vocoder'）
     * @returns {Promise<{success: boolean, ep?: string, error?: string}>}
     */
    async _loadDefaultVocoderAsFallback(sessionKey) {
        const defVocFile = await this._resolveDefaultVocoderFile();
        this._resolvedVocoderFile = defVocFile;
        // 关键修复：回退 default vocoder 时必须同步更新 vocoderType，否则后续合成会按 sifigan
        // 模式处理（mel 4× 上采样 + 传 f0），但实际 session 是 default
        // vocoder，导致 mel 形状/输入签名不匹配 + 加载的是 1005MB default 而非 34MB sifigan，
        // 显存压力暴增触发 0x887A0006 OOM。
        if (this.vocoderType === 'sifigan') {
            console.warn('[OnnxSVSPipeline] SiFiGAN fallback to default vocoder: syncing vocoderType sifigan -> default to prevent mode mismatch');
            this.vocoderType = 'default';
        }
        const defVocPath = this._getModelPath(defVocFile);
        try {
            const { session, ep } = await createSessionWithValidation(
                defVocPath, sessionKey, this.gpuDeviceName, this.dmlDeviceId, this.isFP16, this.useStaticShapes
            );
            this.sessions[sessionKey] = session;
            this.sessionEPs[sessionKey] = ep;
            console.log(`[OnnxSVSPipeline] Default vocoder loaded as SiFiGAN fallback [${ep}]`);
            return { success: true, ep };
        } catch (defErr) {
            return { success: false, error: `SiFiGAN fallback also failed: ${defErr.message}` };
        }
    }

    // Delegate text processing methods
    _englishG2p(word) { return this._textProcessing._englishG2p(word); }
    _lookupPhonemeId(lyric) { return this._textProcessing._lookupPhonemeId(lyric); }
    _charToZhPhoneme(input) { return this._textProcessing._charToZhPhoneme(input); }
    resolveLyricToPhonemes(lyric) { return this._textProcessing.resolveLyricToPhonemes(lyric); }

    // Delegate preprocessing methods
    midiToFreq(pitch) { return this._preprocessing.midiToFreq(pitch); }
    interpolateEnvelope(envelope, beatTime) { return this._preprocessing.interpolateEnvelope(envelope, beatTime); }
    buildF0FrameSequence(notes, bpm, f0Envelope, pitchCurveF0) { return this._preprocessing.buildF0FrameSequence(notes, bpm, f0Envelope, pitchCurveF0); }
    quantizeF0(f0Frames, f0Shift) { return this._preprocessing.quantizeF0(f0Frames, f0Shift); }
    // ⚠️ pitchCurveOffsetSec 必须透传：多 segment 路径的 segmentNotes.start 是相对
    // segStart 的坐标，而 pitchCurveF0 是整片段绝对时间序列。漏掉这个参数时每个
    // segment 都从曲线第 0 帧取值 —— segment 0 恰好正确，后续段的手绘音高/颤音
    // （以及 F0 平滑）整体错位，表现为"第一段正常，后面唱的音高是歪的"。
    notesToSequences(notes, bpm, f0Envelope, pitchCurveF0, f0Shift = 0, pitchCurveOffsetSec = 0) {
        return this._preprocessing.notesToSequences(notes, bpm, f0Envelope, pitchCurveF0, f0Shift, pitchCurveOffsetSec);
    }
    _buildMel2token(phLocations, tokenCount, totalFrames) { return this._preprocessing._buildMel2token(phLocations, tokenCount, totalFrames); }

    // Delegate diffusion methods
    randomNoise(frameLen, melDim) { return this._diffusion.randomNoise(frameLen, melDim); }

    /**
     * 注入确定性噪声种子（测量用）。不调用则线上行为不变。
     * @param {number|null} seed
     */
    setNoiseSeed(seed) { this._diffusion.setNoiseSeed(seed); }

    // Delegate postprocessing methods
    _extractRefMel(refAudioWavBuffer) { return this._postprocessing.extractRefMel(refAudioWavBuffer); }
    _extractRefMelAsync(refAudioWavBuffer) { return this._postprocessing.extractRefMelAsync(refAudioWavBuffer); }
    _extractRefF0FromWav(wavBuffer) { return this._postprocessing.extractRefF0FromWav(wavBuffer); }
    _extractRefF0FromWavAsync(wavBuffer) { return this._postprocessing.extractRefF0FromWavAsync(wavBuffer); }
    _extractRefNotePitches(wavBuffer) { return this._postprocessing.extractRefNotePitches(wavBuffer); }
    _extractRefNotePitchesAsync(wavBuffer) { return this._postprocessing.extractRefNotePitchesAsync(wavBuffer); }

    // Delegate audio segmentation methods
    _fillNoteGaps(notes, bpm) { return this._audioSegmentation.fillNoteGaps(notes, bpm); }
    _buildVocalSegments(notes, bpm) { return this._audioSegmentation.buildVocalSegments(notes, bpm); }
    _splitLongRestRegions(notes, bpm) { return this._audioSegmentation.splitLongRestRegions(notes, bpm); }
    _hashArray(arr) { return this._audioSegmentation.hashArray(arr); }
    /** pipeline 级 seed/qdrift 后缀：覆盖全曲/分段/chunk 各级缓存的派生键。 */
    _cacheKeyStateSuffix() {
        // seed 与 qdrift 改变合成结果，但 audioSegmentation 不感知 pipeline 状态，
        // 无法纳入 base 键 —— 在此统一追加：
        //   - seed：CLI --seed / 固定种子设置用于精度与 EP 的 A/B 对比，换 seed 后
        //     初始噪声不同，缓存键不含 seed 会命中上一次的音频，对比结论失真。
        //   - qdrift：Q-Drift 开启时强制改写 solver/steps/CFG/rescale 并关闭 CFG
        //     调度、动态阈值、SDEdit，开关后必须失效旧缓存。
        const seedPart = this._diffusion && this._diffusion.getNoiseSeed() != null
            ? this._diffusion.getNoiseSeed()
            : 'auto';
        return `_sd${seedPart}_qd${this._currentQDriftEnabled ? 1 : 0}`;
    }

    /**
     * 一次算出带 pipeline 状态后缀的 synth/mel 两个缓存键，共享昂贵的 optionKeyPart。
     * 用于缓存命中检查：旧代码分别调用 _computeSynthCacheKey + _computeMelCacheKey，
     * 把 reference/F0/prompt 哈希算两遍（可见的命中延迟）。
     */
    _computeCacheKeyPair(notes, bpm, options) {
        const parts = this._audioSegmentation.computeCacheKeyParts(notes, bpm, options);
        const suffix = this._cacheKeyStateSuffix();
        return {
            melKey: `${parts.melKey}${suffix}`,
            synthKey: `${parts.synthKey}${suffix}`,
        };
    }

    _computeSynthCacheKey(notes, bpm, options) {
        const base = this._audioSegmentation.computeSynthCacheKey(notes, bpm, options, this.interpolateEnvelope.bind(this));
        return `${base}${this._cacheKeyStateSuffix()}`;
    }
    _computeSegmentCacheKey(segNotes, bpm, options, segStartBeat, segF0Shift, ptFrameCount) {
        // 复用 _computeSynthCacheKey（已含 seed/qdrift 后缀）
        const base = this._computeSynthCacheKey(segNotes, bpm, options);
        return `${base}_sb${segStartBeat}_fs${segF0Shift}_pt${ptFrameCount || 0}`;
    }
    /**
     * diffstep 输入键（不含 melPostprocess）：音频级键去掉 `_mp...` 段。
     * 音色曲线（频谱后处理）只改 vocoder 输入 mel，原始 mel 的缓存身份与它无关；
     * 音高曲线（pitchCurveF0）在键内，修改必然重新推理。seed/qdrift 后缀与
     * _computeSynthCacheKey 保持一致（见其注释）。
     */
    _computeMelCacheKey(notes, bpm, options) {
        const base = this._audioSegmentation.computeMelCacheKey(notes, bpm, options);
        return `${base}${this._cacheKeyStateSuffix()}`;
    }
    _computeSegmentMelKey(segNotes, bpm, options, segStartBeat, segF0Shift, ptFrameCount) {
        const base = this._computeMelCacheKey(segNotes, bpm, options);
        return `${base}_sb${segStartBeat}_fs${segF0Shift}_pt${ptFrameCount || 0}`;
    }

    /**
     * 批量算出每个 segment 的 synth/mel 缓存键，共享同一份 optionKeyPart / mp / 状态后缀。
     *
     * 长音频分成 N 段时，旧实现在首个 chunk 发射前对每段各调用
     * _computeSegmentCacheKey + _computeSegmentMelKey —— 两个键各自重算 reference WAV /
     * F0 曲线 / prompt cond 的 FNV 哈希，共 2N 次昂贵哈希全压在「分片启动」阶段。
     * 这些哈希对 N 段完全相同（bpm/options 一致），只有 notesHash 与 sb/fs/pt 逐段不同。
     * 本方法把不变量提到循环外算一次，段内只剩轻量的 notesHash + 字符串拼接。
     *
     * @returns {Array<{synthKey:string, melKey:string}>} 与入参 segments 等长、同序
     */
    _computeSegmentKeyBatch(segments, bpm, options, segF0Shifts, ptFrameCount) {
        const optionPart = this._audioSegmentation.computeOptionKeyPart(bpm, options);
        const mpHash = this._audioSegmentation.computeMelPostprocessHash(options);
        const suffix = this._cacheKeyStateSuffix();
        const seg = this._audioSegmentation;
        return segments.map((s, i) => {
            const notesHash = seg.computeNotesHash(s.notes);
            const tail = `_sb${s.startBeat}_fs${segF0Shifts[i]}_pt${ptFrameCount || 0}`;
            return {
                melKey: `${notesHash}${optionPart}${suffix}${tail}`,
                synthKey: `${notesHash}${optionPart}_mp${mpHash}${suffix}${tail}`,
            };
        });
    }
    _median(arr) { return this._audioSegmentation.median(arr); }
    _isRestNote(note) { return this._audioSegmentation._isRestNote(note); }

    /**
     * Diffusion can produce non-zero rest mel even with pitch/F0=0. Vocos then
     * turns that mel into hiss or breath-like noise. Enforce score silence on
     * the final waveform.
     *
     * 契约（2026-12-16 对齐官方与安全边界）：
     *  - **只清零显式休止音符**（`AudioSegmentation.isRestNote`，含 `<SP>`、空
     *    歌词、pitch<=0、noteType=1 以及 fillNoteGaps 按官方 0.2 s 阈值生成的
     *    `<SP>`）；非休止音符区间（含跨 chunk 的连贯发音与微小间隙）**绝不修改**，
     *    也不施加任何淡入淡出 —— 静音后处理绝不能削到模型唱出的字头/字尾。
     *  - 连显式休止区间也要减去所有非休止音符的帧区间后再清零：即使音符重叠
     *    或边界取整导致休止与演唱区间相交，演唱区间也保持模型原输出。
     *  - 没有任何显式休止音符时直接原样返回（零改动）。
     *  - 边界仍量化到预处理 mel 帧网格：`round(拍差 * framesPerBeat) * HOP_SIZE`，
     *    与 notesToSequences 的 `round(durSum * fps)` 帧位一致。
     */
    _silenceNonVocalRegions(audio, notes, bpm, bufferStartBeat = 0) {
        if (!audio || audio.length === 0 || !notes || notes.length === 0) return audio;
        if (!(Number.isFinite(bpm) && bpm > 0)) return audio;
        const framesPerBeat = (60 / bpm) * (SAMPLE_RATE / HOP_SIZE);

        // 簇只依赖 notes 内容 + bpm（与音频缓冲、chunk 位置无关），因此集中计算并
        // 记忆化；见 _getSilenceClusters 的失效条件。
        const clusters = this._getSilenceClusters(notes, bpm);
        if (clusters.restCount === 0) return audio;

        const audioLen = audio.length;
        // 拍 → 采样：表达式与旧实现逐字相同（先 round 到 mel 帧，再乘 HOP_SIZE），
        // 所以簇边界的帧量化结果不变。
        const beatToSample = (beat) => Math.round((beat - bufferStartBeat) * framesPerBeat) * HOP_SIZE;

        const rests = clusters.rests;
        const vocals = clusters.vocals;
        const restCount = clusters.restCount;
        const vocalCount = clusters.vocalCount;

        // 只清零休止区间；任何被非休止音符覆盖的采样点一律跳过，确保模型输出
        // 在演唱区间逐样本保持原样。
        //
        // 内存化（2026-12，E 组）：休止簇按起点升序、演唱簇同理且各自互不重叠，
        // 所以「跳过 vEnd<=cursor 的演唱簇」这个下标只增不减。旧实现对每个休止簇
        // 都从下标 0 重扫（2000 音符的曲目约 44 万次比较/次调用），改成单调游标后
        // 总比较次数回到 O(休止+演唱)。提前 break 的那个簇不推进游标 —— 它的
        // vEnd 可能盖住后面的休止簇。
        let vocalCursor = 0;
        for (let r = 0; r < restCount; r++) {
            const restStart = Math.max(0, beatToSample(rests[r * 2]));
            const restEnd = Math.min(audioLen, beatToSample(rests[(r * 2) + 1]));
            if (restEnd <= restStart) continue;
            let cursor = restStart;
            while (vocalCursor < vocalCount) {
                const vStart = Math.max(0, beatToSample(vocals[vocalCursor * 2]));
                const vEnd = Math.min(audioLen, beatToSample(vocals[(vocalCursor * 2) + 1]));
                if (vEnd <= cursor) { vocalCursor++; continue; }
                if (vStart >= restEnd) break;
                if (vStart > cursor) audio.fill(0, cursor, Math.min(vStart, restEnd));
                if (vEnd > cursor) cursor = vEnd;
                if (cursor >= restEnd) break;
            }
            if (cursor < restEnd) audio.fill(0, cursor, restEnd);
        }
        return audio;
    }

    /**
     * notes + bpm → 「休止 / 演唱」区间簇（单位：拍，已排序、合并且两两不重叠）。
     *
     * 为什么要缓存：分块流式路径对**每个 vocoder chunk** 都要跑一次
     * _silenceNonVocalRegions（共 10 处调用点），旧实现每次都把整张音符表重算一遍
     * —— Number 转换 + isRestNote（内部 String/trim）+ 排序 + 聚簇 + 每音符 2 个临时
     * 数组；而这段结果只依赖 notes 内容与 bpm。2000 音符（一段 5 分钟歌）单次约
     * 0.5ms，一次合成要跑十几次到几十次，全是重复工作。
     *
     * 缓存键：notes 数组引用（WeakMap）+ bpm（内层 Map），命中时再校验一份**内容
     * 指纹** —— 全部音符的 start / duration / pitch / noteType / 歌词按 IEEE754 位模式
     * 混成 64 位，任何一个音符被原地改写都会变，必然重算。
     *
     * 为什么不能只看 length + 首末 start：中间音符的 duration / 歌词被原地改写时
     * 察觉不到，会按旧簇静音到**错误位置**（静默错音频）。当初靠「调用点的 notes
     * 都来自 _fillNoteGaps / _buildVocalSegments、每次合成新建数组」这条跨模块隐式
     * 约定兜底 —— 现在把键做实，不再依赖别人记住这个约定。
     *
     * 指纹刻意只覆盖**簇真正依赖的**三类输入：区间几何（start/duration）+ 休止判定
     * 判据（lyric / pitch / noteType）。音符上别的字段（颤音、音素时长等）变化不触发
     * 重算 —— 它们不影响簇的计算结果。2000 音符一轮约 0.1ms，相对省掉的整表重算
     * （排序 + 聚簇 + 逐音符判据）仍是一个数量级的收益。
     *  - 同一数组配到 ≥4 种 bpm 时整条丢弃（正常一次合成
     *    只有一个 bpm，这里只是防内存无界增长）。
     *  - WeakMap 以数组为键：数组被回收后缓存随之释放，不会跨合成常驻。
     *
     * 返回值是共享只读结构（Float64Array 扁平 [start0,end0,start1,end1,...]），
     * 调用方不得写入。
     *
     * @param {Array} notes
     * @param {number} bpm
     * @returns {{rests:Float64Array, restCount:number, vocals:Float64Array, vocalCount:number}}
     */
    _getSilenceClusters(notes, bpm) {
        // 长度 ≤1 不缓存：fillNoteGaps 在该情形会原样返回入参数组（可能是跨合成复用的
        // 长期对象），缓存它等于赌它不被原地改写；而单个音符的聚簇开销测不出来。
        if (notes.length <= 1) return this._buildSilenceClusters(notes);
        if (!this._silenceClusterCache) this._silenceClusterCache = new WeakMap();
// 命中校验用的内容指纹：见上方失效条件。buf/words 共用一块 8 字节内存，
        // 写 double 再按两个 32 位字读出来 —— 位模式而非整数截断，1e-7 拍的差异
        // 也必须区分开（`~~` 之类会把它们抹平，那样这次修复就白做了）。
        const buf = this._silenceFpBuf || (this._silenceFpBuf = new Float64Array(1));
        const words = this._silenceFpWords || (this._silenceFpWords = new Uint32Array(buf.buffer));
        let h1 = 0x811c9dc5;
        let h2 = 0x7f4a7c15;
        for (let i = 0; i < notes.length; i++) {
            const note = notes[i];
            buf[0] = note ? Number(note.start) : NaN;
            h1 = Math.imul(h1 ^ words[0], 0x01000193); h2 = Math.imul(h2 ^ words[1], 0x85ebca6b);
            buf[0] = note ? Number(note.duration) : NaN;
            h1 = Math.imul(h1 ^ words[0], 0x01000193); h2 = Math.imul(h2 ^ words[1], 0x85ebca6b);
            buf[0] = note ? Number(note.pitch) : NaN;
            h1 = Math.imul(h1 ^ words[0], 0x01000193); h2 = Math.imul(h2 ^ words[1], 0x85ebca6b);
            buf[0] = note && note.noteType !== undefined ? Number(note.noteType) : NaN;
            h1 = Math.imul(h1 ^ words[0], 0x01000193); h2 = Math.imul(h2 ^ words[1], 0x85ebca6b);
            // 歌词进哈希：`<SP>` / 空白 / 空串都是休止判据的一部分，而它们不进上面的数值字段。
            const lyric = note && typeof note.lyric === 'string' ? note.lyric : '';
            for (let k = 0; k < lyric.length; k++) {
                h1 = Math.imul(h1 ^ lyric.charCodeAt(k), 0x01000193);
                h2 = Math.imul(h2 ^ (0x9e37 + k), 0x85ebca6b);
            }
        }
        let byBpm = this._silenceClusterCache.get(notes);
        if (!byBpm) {
            byBpm = new Map();
            this._silenceClusterCache.set(notes, byBpm);
        } else {
            const hit = byBpm.get(bpm);
            if (hit && hit.notesLength === notes.length && hit.fp1 === h1 && hit.fp2 === h2) {
                return hit;
            }
        }
        const built = this._buildSilenceClusters(notes);
        if (byBpm.size >= 4) byBpm.clear();
        byBpm.set(bpm, { ...built, notesLength: notes.length, fp1: h1, fp2: h2 });
        return built;
    }

    /**
     * 单次聚簇计算（缓存未命中时才跑）。分类与判据完全沿用旧实现：
     * 跳过 null / 非有限 / end<=start 的音符，其余按 _isRestNote 分成两组。
     *
     * 等价性：旧实现在**采样域**（各音符换算后再合并）聚簇，这里在**拍域**聚簇。
     * round() 单调不减，所以「拍域相接/重叠」⇒「采样域相接/重叠」⇒ 两种域下合并
     * 出来的**并集完全相同**（把两个相接/重叠的区间合并或分开，覆盖的样本集合不变）；
     * 而静音处理只依赖并集（休止并集 − 演唱并集，再按缓冲裁剪），所以逐样本结果不变。
     *
     * @param {Array} notes
     * @returns {{rests:Float64Array, restCount:number, vocals:Float64Array, vocalCount:number}}
     */
    _buildSilenceClusters(notes) {
        const restPairs = [];
        const vocalPairs = [];
        for (const note of notes) {
            if (!note) continue;
            const startBeat = Number(note.start);
            const endBeat = startBeat + Number(note.duration);
            if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || !(endBeat > startBeat)) continue;
            (this._isRestNote(note) ? restPairs : vocalPairs).push([startBeat, endBeat]);
        }
        // 与旧 mergeRanges 同样的排序/合并规则，只是作用在拍域。
        // 合并结果直接写进预分配的 Float64Array（subarray 视图，容量 2n 会随缓存一起
        // 保留 —— 2 × 音符数 × 8B），避免再多一次中间数组拷贝：这条路径每次合成只跑
        // 一次，但冷路径不该比旧实现慢。
        const mergeBeats = (pairs) => {
            if (pairs.length === 0) return { flat: new Float64Array(0), count: 0 };
            pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
            const flat = new Float64Array(pairs.length * 2);
            let written = 0;
            let curStart = pairs[0][0];
            let curEnd = pairs[0][1];
            for (let i = 1; i < pairs.length; i++) {
                const s = pairs[i][0];
                const e = pairs[i][1];
                if (s <= curEnd) {
                    if (e > curEnd) curEnd = e;
                } else {
                    flat[written++] = curStart;
                    flat[written++] = curEnd;
                    curStart = s;
                    curEnd = e;
                }
            }
            flat[written++] = curStart;
            flat[written++] = curEnd;
            return { flat: flat.subarray(0, written), count: written / 2 };
        };
        const rests = mergeBeats(restPairs);
        const vocals = mergeBeats(vocalPairs);
        return { rests: rests.flat, restCount: rests.count, vocals: vocals.flat, vocalCount: vocals.count };
    }

    /**
     * 限制 autoShift 的 f0Shift 范围，防止偏移后音高超出模型/vocoder 训练分布。
     * 策略：基于 target pitch 范围动态限制，确保偏移后所有音符落在有效范围内；
     *       同时绝对值兜底不超过 12 半音（±1 octave）。
     * @param {number} f0Shift - 原始计算的半音偏移
     * @param {number[]} targetNotePitches - target 音符的 MIDI pitch 数组
     * @returns {number} 限制后的 f0Shift
     */
    _clampAutoShift(f0Shift, targetNotePitches) {
        if (f0Shift === 0 || !targetNotePitches || targetNotePitches.length === 0) {
            return f0Shift;
        }
        // JP 模式收紧 pitch 范围：JSUT 训练数据全部 pitch=60，PJS/GTSinger 覆盖
        // 约 C3-C5（48-84）。JP 专属的 cond_emb/diff_step/preflow 只在此范围微调，
        // OOD pitch 会导致 cond_embedding 异常 → AdaptiveRMSNorm weight 异常 → 音素错乱。
        // 基础模型覆盖更广（28-88），但 JP 必须收紧到训练分布内。
        const isJp = this.languageOverride === 'ja';
        const MIN_EFFECTIVE_PITCH = isJp ? 48 : 28; // JP: C3 / base: ~E1
        // SiFiGAN 对 f0 敏感（过高导致激励畸变→口齿不清，根因注释见 _synthesizeImpl()
        // 中的 autoShift 钳制分支），上限收紧到 84（~C6），避免 autoShift 将高音推入
        // SiFiGAN 失真区。默认 vocoder 上限 88（~E6）。JP 任何 vocoder 都用 84。
        const MAX_EFFECTIVE_PITCH = (isJp || this.vocoderType === 'sifigan') ? 84 : 88;
        let minPitch = targetNotePitches[0];
        let maxPitch = targetNotePitches[0];
        for (const p of targetNotePitches) {
            if (p < minPitch) minPitch = p;
            if (p > maxPitch) maxPitch = p;
        }
        const maxAllowedUp = MAX_EFFECTIVE_PITCH - maxPitch;
        const maxAllowedDown = MIN_EFFECTIVE_PITCH - minPitch; // 负值
        const clampedShift = Math.max(maxAllowedDown, Math.min(maxAllowedUp, f0Shift));
        // A full-octave timbre remap often moves the score outside the reference
        // singer's trained register. Keep automatic matching conservative; manual
        // pitchShift remains available for intentional larger transposition.
        return Math.max(-5, Math.min(5, clampedShift));
    }

    /**
     * JP 专属 pitch 范围保护：无论 autoShift 还是手动 pitchShift 模式都生效。
     * 根因：JSUT 数据全部 pitch=60，JP 下游模块对其他 pitch OOD。
     * 当 effective pitch (note.pitch + f0Shift) 超出 [48, 84] 时，调整 f0Shift
     * 使其回到训练分布内。返回调整后的 f0Shift。
     */
    _clampJpPitchRange(f0Shift, targetNotePitches) {
        if (!targetNotePitches || targetNotePitches.length === 0) {
            return f0Shift;
        }
        const JP_MIN_PITCH = 48; // C3，JP 训练数据下限
        const JP_MAX_PITCH = 84; // C6，JP 训练数据上限
        let minPitch = targetNotePitches[0];
        let maxPitch = targetNotePitches[0];
        for (const p of targetNotePitches) {
            if (p < minPitch) minPitch = p;
            if (p > maxPitch) maxPitch = p;
        }
        // upper bound: 最大可上移量（保证 maxPitch + shift <= JP_MAX）
        // lower bound: 最大可下移量（保证 minPitch + shift >= JP_MIN）
        const upperBound = JP_MAX_PITCH - maxPitch;
        const lowerBound = JP_MIN_PITCH - minPitch;
        if (lowerBound <= upperBound) {
            // 正常情况：存在合法 shift 区间 [lowerBound, upperBound]
            return Math.max(lowerBound, Math.min(upperBound, f0Shift));
        }
        // 旋律跨度超过 [JP_MIN, JP_MAX]（36 半音），无法用单一 shift 完全修复。
        // 选 shift 使旋律中心对齐到训练范围中心，最小化最坏 OOD 距离。
        const rangeCenter = (JP_MIN_PITCH + JP_MAX_PITCH) / 2;
        const melodyCenter = (minPitch + maxPitch) / 2;
        return Math.round(rangeCenter - melodyCenter);
    }

    /**
     * 计算多 segment 路径中单个 segment 的 f0Shift (B2)。
     * 基于全局 f0Shift，按 segment 中位数相对全局中位数的偏差做调整（上限 ±5 半音），
     * 再用 _clampAutoShift 限制到 vocoder/encoder 有效范围。autoShift 未启用时返回原 f0Shift。
     * @param {number} globalF0Shift - 全局 clamped f0Shift
     * @param {number|null} globalTargetMedian - 全局音符中位数（autoShift 未启用时为 null）
     * @param {Array} segNotes - 该 segment 的音符数组
     * @returns {number} 该 segment 的 f0Shift
     */
    _computeSegF0Shift(globalF0Shift, globalTargetMedian, segNotes) {
        if (globalTargetMedian === null) return globalF0Shift;
        const segPitches = [];
        for (const n of segNotes) {
            if (n.pitch >= 1) segPitches.push(n.pitch);
        }
        if (segPitches.length === 0) return globalF0Shift;
        const segMedian = this._median(segPitches);
        const PER_SEG_CAP = 5; // ±5 半音，相邻段最大差 10，由 crossfade 平滑
        const adj = Math.max(-PER_SEG_CAP, Math.min(PER_SEG_CAP, globalTargetMedian - segMedian));
        if (adj === 0) return globalF0Shift;
        const segShift = this._clampAutoShift(globalF0Shift + adj, segPitches);
        // JP per-seg 也需要收紧到训练 pitch 范围 [48,84]，_clampAutoShift 已通过
        // isJp 判断处理，但额外用 _clampJpPitchRange 兜底（防止 _clampAutoShift
        // 的 ±12 上限放宽了边界 case）。
        const finalShift = this.languageOverride === 'ja'
            ? this._clampJpPitchRange(segShift, segPitches)
            : segShift;
        if (finalShift !== globalF0Shift) {
            console.log(`[OnnxSVSPipeline] per-seg f0Shift: global=${globalF0Shift} segMedian=${segMedian} adj=${adj} → ${finalShift}`);
        }
        return finalShift;
    }

    /**
     * 将音符按自然边界（rest、gap、大音高变化）切分为子段，用于局部 autoShift。
     * 每个子段独立计算 f0Shift，使各段的中位数都向参考中位数靠拢。
     * @param {Array} notes - 已 fillNoteGaps 的音符数组（已排序）
     * @param {number} bpm
     * @returns {Array<{startBeat, endBeat, notes}>} 子段数组
     */
    _buildAutoShiftSegments(notes, bpm) {
        if (!notes || notes.length <= 1) {
            const endBeat = notes && notes.length === 1 ? notes[0].start + notes[0].duration : 0;
            return [{ startBeat: 0, endBeat, notes: notes || [] }];
        }

        const PITCH_CHANGE_THRESHOLD = 7; // 半音，超过则强制分段
        const MIN_SEGMENT_SEC = 4;
        const minSegmentBeats = (MIN_SEGMENT_SEC / 60) * bpm;

        const totalBeats = notes[notes.length - 1].start + notes[notes.length - 1].duration;

        // 收集候选切分点
        const splitPoints = [0];
        for (let i = 0; i < notes.length - 1; i++) {
            const note = notes[i];
            const next = notes[i + 1];
            const noteEnd = note.start + note.duration;

            // 1. rest note 中点切分（休止符持续时间 > 0.5 拍）
            if ((!note.lyric || note.lyric.trim().length === 0) && note.duration > 0.5) {
                splitPoints.push(note.start + note.duration / 2);
                continue;
            }

            // 2. 音符间隔切分（gap > 0.05 拍）
            const gap = next.start - noteEnd;
            if (gap > 0.05) {
                splitPoints.push(noteEnd + gap / 2);
                continue;
            }

            // 3. 大音高变化处强制分段
            if (note.pitch >= 1 && next.pitch >= 1 && Math.abs(next.pitch - note.pitch) >= PITCH_CHANGE_THRESHOLD) {
                splitPoints.push(noteEnd);
            }
        }
        splitPoints.push(totalBeats);
        splitPoints.sort((a, b) => a - b);

        // 去重
        const unique = [];
        for (const p of splitPoints) {
            if (unique.length === 0 || Math.abs(p - unique[unique.length - 1]) > 0.01) {
                unique.push(p);
            }
        }

        // 构建 segments，遵守最小长度
        const segments = [];
        let segStart = 0;
        for (let i = 1; i < unique.length; i++) {
            const segEnd = unique[i];
            if (segEnd - segStart >= minSegmentBeats || i === unique.length - 1) {
                segments.push({ startBeat: segStart, endBeat: segEnd });
                segStart = segEnd;
            }
            // else: 不推进 segStart，合并到下一段
        }
        // 兜底：如果没有任何 segment（全被合并逻辑跳过）
        if (segments.length === 0) {
            segments.push({ startBeat: 0, endBeat: totalBeats });
        }

        // 分配音符到子段
        for (const seg of segments) {
            seg.notes = notes.filter(n => n.start >= seg.startBeat - 0.01 && n.start < seg.endBeat - 0.01);
        }

        return segments;
    }

    /**
     * 对已构建的 sequences 施加局部 autoShift。
     * 按 segShifts 中各子段的 f0Shift 分别偏移对应帧范围的 f0Hz 和 notePitchSeq。
     * 边界处使用短窗口线性渐变，避免 f0 跳变产生可听 artifact。
     *
     * @param {Object} sequences - notesToSequences 返回值（f0Shift=0 构建）
     * @param {Array<{startBeat, endBeat, f0Shift}>} segShifts - 各子段的 shift
     * @param {number} bpm
     */
    _applyLocalF0Shifts(sequences, segShifts, bpm) {
        const { f0Hz, notePitchSeq, mel2token } = sequences;
        if (!segShifts || segShifts.length === 0) return;

        // 如果只有一个子段或所有子段 shift 相同，退化为全局 shift
        if (segShifts.length === 1) {
            const shift = segShifts[0].f0Shift;
            if (shift !== 0) {
                const factor = Math.pow(2, shift / 12);
                for (let i = 0; i < f0Hz.length; i++) {
                    if (f0Hz[i] > 0) f0Hz[i] *= factor;
                }
                sequences.f0Ids = this._preprocessing.quantizeF0(f0Hz, 0);
                for (let t = 0; t < notePitchSeq.length; t++) {
                    if (notePitchSeq[t] > 0) {
                        notePitchSeq[t] = Math.max(0, Math.min(255, notePitchSeq[t] + shift));
                    }
                }
            }
            return;
        }

        const framesPerBeat = (60 / bpm) * (SAMPLE_RATE / HOP_SIZE);
        const FADE_FRAMES = Math.max(2, Math.floor(0.15 * SAMPLE_RATE / HOP_SIZE)); // ~0.15s 渐变

        // 1. 构建逐帧 shift 数组
        const frameShifts = new Float32Array(f0Hz.length);
        for (let i = 0; i < segShifts.length; i++) {
            const seg = segShifts[i];
            const startFrame = Math.max(0, Math.floor(seg.startBeat * framesPerBeat));
            const endFrame = Math.min(f0Hz.length, Math.floor(seg.endBeat * framesPerBeat));
            for (let f = startFrame; f < endFrame; f++) {
                frameShifts[f] = seg.f0Shift;
            }
        }

        // 2. 在子段边界做线性渐变
        for (let i = 1; i < segShifts.length; i++) {
            const boundaryFrame = Math.floor(segShifts[i].startBeat * framesPerBeat);
            const prevShift = segShifts[i - 1].f0Shift;
            const nextShift = segShifts[i].f0Shift;
            if (prevShift === nextShift) continue;
            const fadeStart = Math.max(0, boundaryFrame - FADE_FRAMES);
            const fadeEnd = Math.min(f0Hz.length, boundaryFrame + FADE_FRAMES);
            const fadeLen = fadeEnd - fadeStart;
            for (let f = fadeStart; f < fadeEnd; f++) {
                const t = (f - fadeStart) / fadeLen;
                frameShifts[f] = prevShift * (1 - t) + nextShift * t;
            }
        }

        // 3. 应用逐帧 shift 到 f0Hz
        for (let i = 0; i < f0Hz.length; i++) {
            if (f0Hz[i] > 0 && frameShifts[i] !== 0) {
                f0Hz[i] *= Math.pow(2, frameShifts[i] / 12);
            }
        }

        // 4. 重新量化 f0Ids
        sequences.f0Ids = this._preprocessing.quantizeF0(f0Hz, 0);

        // 5. 应用逐 token shift 到 notePitchSeq
        // 用 mel2token 将帧的 shift 映射到 token，每个 token 取其对应帧的平均 shift
        if (mel2token && notePitchSeq) {
            const tokenShiftSum = new Float64Array(notePitchSeq.length);
            const tokenShiftCount = new Int32Array(notePitchSeq.length);
            for (let f = 0; f < mel2token.length && f < frameShifts.length; f++) {
                const tok = mel2token[f];
                if (tok > 0 && tok < notePitchSeq.length) {
                    tokenShiftSum[tok] += frameShifts[f];
                    tokenShiftCount[tok]++;
                }
            }
            for (let t = 0; t < notePitchSeq.length; t++) {
                if (notePitchSeq[t] > 0 && tokenShiftCount[t] > 0) {
                    const avgShift = Math.round(tokenShiftSum[t] / tokenShiftCount[t]);
                    if (avgShift !== 0) {
                        notePitchSeq[t] = Math.max(0, Math.min(255, notePitchSeq[t] + avgShift));
                    }
                }
            }
        }
    }
    clearSynthCache() {
        // LRU 缓存：清空所有条目
        this._synthCache = null;
        this._synthCacheMap = null;
        this._synthCacheBytes = 0;
        // 同步清空分片级缓存：切换语言/模型后单 segment 的 cond/diff_step/preflow 输出
        // 也会变化，旧分片缓存不再适用，必须一并清空。
        this._segCacheMap = null;
        this._segCacheBytes = 0;
        this._chunkCacheMap = null;
        this._chunkCacheBytes = 0;
        this._melCacheMap = null;
        this._melCacheBytes = 0;
        this._multiStreamResultCache = null;
    }

    /**
     * mel 级 LRU 读取（原始 diffstep mel，未做频谱后处理）。
     * @param {string} key - _computeMelCacheKey / _computeSegmentMelKey 派生键
     * @returns {{mel:Float32Array, frames:number}|null}
     */
    _melCacheGet(key) {
        if (!this._melCacheMap || !this._melCacheMap.has(key)) return null;
        const entry = this._melCacheMap.get(key);
        this._melCacheMap.delete(key);
        this._melCacheMap.set(key, entry);
        return entry;
    }

    /**
     * mel 级 LRU 写入。条目保存 diffstep 的原始输出 mel；调用方保证之后不再
     * 原地改写该数组（_postprocessMel 系列均为纯函数返回新数组）。
     * @param {string} key
     * @param {{mel:Float32Array, frames:number}} entry
     */
    _melCachePut(key, entry) {
        if (!entry || !entry.mel || !(entry.frames > 0)) return;
        if (_hasNonFinite(entry.mel)) {
            console.warn('[OnnxSVSPipeline][mel-cache] rejected non-finite mel (NaN/Inf) — not cached');
            return;
        }
        if (!this._melCacheMap) this._melCacheMap = new Map();
        const map = this._melCacheMap;
        if (map.has(key)) {
            this._melCacheBytes -= map.get(key).size;
            map.delete(key);
        }
        const stored = { mel: entry.mel, frames: entry.frames, size: entry.mel.byteLength };
        map.set(key, stored);
        this._melCacheBytes += stored.size;
        while ((map.size > this._melCacheMaxEntries) ||
               (this._melCacheBytes > this._melCacheMaxBytes && map.size > 1)) {
            const oldestKey = map.keys().next().value;
            this._melCacheBytes -= map.get(oldestKey).size;
            map.delete(oldestKey);
        }
    }

    /**
     * 逐块 cond 前缀哈希（全局 50 帧网格）。
     *
     * 分块缓存的内容寻址基础：条目与请求各自持有同一 region 的一份数组，比较覆盖
     * 区间内的块值即可判定"这块窗口的条件完全相同"。因为用的是**前缀**哈希
     * （第 k 块的哈希包含 0..k 全部帧），编辑中间某个音符只会让**它之后**的块失效，
     * 之前的块继续命中 —— 这正是扩散的因果结构。
     *
     * 量化到 1/4096：cond 是 O(1) 量级的 embedding，低于该量级的差异对结果无意义，
     * 量化后可避免 float32 噪声导致的假性失效。
     */
    _computeCondBlocks(cond, ptFrameCount, totalFrames) {
        const block = CHUNK_CACHE_BLOCK_FRAMES;
        const n = Math.max(1, Math.ceil(totalFrames / block));
        // 双通道 64 位：lane A 用 FNV-1a，lane B 用 murmur 混合常数。
        // 单一 32 位哈希在长会话里条目多、region 共享 sig 时碰撞概率不可忽略，
        // 而缓存误命中表现为"换了输入却听到旧结果"，比 miss 严重得多。
        const out = new Int32Array(n * 2);
        let ha = 0x811c9dc5 | 0;
        let hb = 0x9e3779b9 | 0;
        for (let f = 0; f < totalFrames; f++) {
            const base = (ptFrameCount + f) * COND_DIM;
            const stop = base + COND_DIM;
            for (let i = base; i < stop; i++) {
                // 量化到 1/4096：cond 是 O(1) 量级的 embedding，更低量级的差异
                // 对结果无意义（float32 噪声级），量化用于吸收输出抖动。
                // 因此本键是**近似内容签名**，不保证 bit-exact identity。
                const q = (cond[i] * 4096) | 0;
                ha = Math.imul(ha ^ q, 0x01000193);
                hb = Math.imul(hb ^ q, 0x85ebca6b) ^ (hb >>> 13);
            }
            if ((f + 1) % block === 0) {
                const k = ((f + 1) / block) - 1;
                out[k] = ha;
                out[n + k] = hb;
            }
        }
        const lastIdx = n - 1;
        if (totalFrames % block !== 0 || lastIdx >= 0) {
            out[lastIdx] = ha;
            out[n + lastIdx] = hb;
        }
        return out;
    }

    /** 比较 [startFrame, endFrame) 覆盖的块哈希是否全等。 */
    _condBlocksEqual(a, b, startFrame, endFrame) {
        if (!a || !b || a.length !== b.length || a.length < 2) return false;
        const block = CHUNK_CACHE_BLOCK_FRAMES;
        const half = a.length >> 1;
        const from = Math.floor(startFrame / block);
        const to = Math.ceil(endFrame / block) - 1;
        // 保守 miss（不会 false hit）：整块比较，块外变化也可能导致 miss。
        if (to < from || from < 0 || to >= half) return false;
        for (let k = from; k <= to; k++) {
            if (a[k] !== b[k] || a[half + k] !== b[half + k]) return false;
        }
        return true;
    }

    /**
     * 构造一个分块缓存查询。
     *
     * sig = 与位置无关的推理身份（选项 + 步数 + CFG + 采样器 + 精度 + 声码器）。
     * 位置相关内容（音符/音高/F0/参考段）全部体现在 condBlocks 里，因此键不再
     * 需要整分片的 notes 哈希，也不需要 chunkIdx。
     */
    _makeChunkCacheQuery(p, spec, totalSteps, cfgStrength, cfgRescale) {
        // p.optionPart 已覆盖与位置无关的全部推理身份：参考音频哈希（refHash）、
        // prompt cond 签名（singerData/midiNotes/f0Data）、音高/F0 曲线、singerId、
        // 步数/CFG/rescale、autoShift/pitchShift、语言、精度（_pm）、后端（_be）、
        // 以及分块几何（_dc/_chunkFrames/_overlap → 跨档必然不同 sig）。
        // 权重文件更换走 clearSynthCache()（换语言/换 vocoder/换 EP 时都会调用），
        // 因此这里不再单独哈希 checkpoint。
        // _cacheKeyStateSuffix() 补上 seed 与 Q-Drift：二者改变输出但不在 optionPart 里。
        const sig = [
            'stream-v6', p.optionPart, this._cacheKeyStateSuffix(),
            totalSteps, cfgStrength, cfgRescale,
            this._currentSamplerName || '',
            JSON.stringify(this._currentCfgScheduleOpts || {}),
            JSON.stringify(this._currentDynamicThresholdOpts || {}),
            this.modelPrecision || '', this.vocoderType || '',
        ].join('|');
        return {
            sig,
            tier: p.chunkTier || 0,
            contextStart: spec.chunkStart,
            commitStart: spec.commitStart,
            chunkEnd: spec.chunkEnd,
            blockHashes: p.condBlocks,
        };
    }

    /**
     * 范围覆盖查找：返回第一条能完整覆盖请求窗口、且内容/档位都合格的条目。
     *
     * 覆盖判定三件事：
     *   1. tier ≥ 请求档位（小块产物不能冒充大块产物；联合推理产物可以供小块切片）；
     *   2. mel 窗口 [xtStart, xtEnd) ⊇ 请求的 [contextStart, chunkEnd)；
     *   3. 覆盖区间内逐块 cond 前缀哈希相同（= 同一批音符/音高/F0）。
     * 多条命中时取**覆盖面最小**的那条，避免把整段条目反复切开导致 LRU 抖动。
     */
    _chunkCacheFind(query) {
        const map = this._chunkCacheMap;
        if (!map || map.size === 0 || !query || !query.sig) return null;
        let bestKey = null;
        let best = null;
        for (const [key, entry] of map) {
            if (!entry || entry.sig !== query.sig) continue;
            // 几何（chunkFrames）本身已在 optionPart → sig 里，跨档必然不同 sig，
            // 所以这里用严格相等：把它写成 >= 会在将来有人把几何移出键时
            // 静默允许"小块产物冒充大块"，而那种误命中很难在听感上发现。
            if ((entry.tier || 0) !== (query.tier || 0)) continue;
            if (entry.xtStart > query.contextStart || entry.xtEnd < query.chunkEnd) continue;
            if (!this._condBlocksEqual(entry.blockHashes, query.blockHashes, query.contextStart, query.chunkEnd)) continue;
            const span = entry.xtEnd - entry.xtStart;
            if (!best || span < (best.xtEnd - best.xtStart)) {
                best = entry;
                bestKey = key;
            }
        }
        if (!best) return null;
        // LRU touch
        map.delete(bestKey);
        map.set(bestKey, best);
        return best;
    }

    /**
     * 就地更新一个缓存条目（音频重生成 / mpKey 变化）。
     *
     * 直接改 `entry.audio` + `entry.size` 会让 `_chunkCacheBytes` 漂移：总量虚高会
     * 触发过早淘汰、虚低则永不淘汰。统一走这里，顺带补上 blockHashes 的字节数，
     * 并在变大后重新执行淘汰。
     */
    _updateChunkCacheEntry(entry, patch) {
        if (!entry) return;
        const map = this._chunkCacheMap;
        const oldSize = entry.size || 0;
        Object.assign(entry, patch);
        entry.size = entry.audio.byteLength + entry.mel.byteLength
            + (entry.blockHashes ? entry.blockHashes.byteLength : 0);
        this._chunkCacheBytes += entry.size - oldSize;
        if (!map) return;
        while (map.size > this._chunkCacheMaxEntries ||
               (this._chunkCacheBytes > this._chunkCacheMaxBytes && map.size > 1)) {
            const oldestKey = map.keys().next().value;
            if (map.get(oldestKey) === entry) break; // 不淘汰刚更新的条目
            this._chunkCacheBytes -= map.get(oldestKey).size;
            map.delete(oldestKey);
        }
    }

    _chunkCacheId(entry) {
        return [entry.sig, entry.tier, entry.xtStart, entry.xtEnd, entry.melStart, entry.melEnd].join('|');
    }

    _chunkCachePut(entry) {
        if (!entry || !entry.audio || !entry.mel || !entry.sig) return;
        // 绝不缓存含 NaN/Inf 的结果：一次失败的 GPU 推理（如 TRT-RTX 引擎产出非法值）
        // 会把损坏的 mel/audio 写进缓存，之后每次重放都直接命中这份数据 ——
        // diffusion 甚至不会再跑，表现为"换个设备也还是坏音频"。
        if (_hasNonFinite(entry.mel) || _hasNonFinite(entry.audio)) {
            console.warn('[MultiStream][chunk-cache] rejected non-finite result (NaN/Inf) — not cached');
            return;
        }
        if (!this._chunkCacheMap) this._chunkCacheMap = new Map();
        const map = this._chunkCacheMap;
        const key = this._chunkCacheId(entry);
        if (map.has(key)) {
            this._chunkCacheBytes -= map.get(key).size;
            map.delete(key);
        }
        // Cache owns its buffers. This prevents later xt/audio reuse from
        // mutating a completed chunk after cancellation.
        const stored = {
            ...entry,
            audio: entry.audio.slice(),
            mel: entry.mel.slice(),
        };
        stored.size = stored.audio.byteLength + stored.mel.byteLength + (stored.blockHashes ? stored.blockHashes.byteLength : 0);
        map.set(key, stored);
        this._chunkCacheBytes += stored.size;
        while (map.size > this._chunkCacheMaxEntries ||
               (this._chunkCacheBytes > this._chunkCacheMaxBytes && map.size > 1)) {
            const oldestKey = map.keys().next().value;
            this._chunkCacheBytes -= map.get(oldestKey).size;
            map.delete(oldestKey);
        }
    }

    /**
     * 把整段缓存音频按固定时长切块，走流式回调"重放"。
     *
     * 为什么需要：整段音频缓存命中时 `_synthesizeImpl` 直接 return，一个 chunk
     * 都不发。渲染层（分片编辑器）据此认为"流式从未启动"，只能等 invoke 把整段
     * Float32Array 跨进程序列化完再整段开播 —— 用户看到的是"明明有缓存，点播放
     * 却既不流式、也要等一下才出声"，而且从中段起播时必须先等整段传输。
     *
     * 缓存音频的语义与实时 chunk 一致：`audio[0]` ↔ 首音符起点，因此
     * sampleOffset 从 0 开始按块递增即可，接收端用同一套绝对位置排程。
     *
     * @param {Float32Array} audio 缓存音频（已按首音符裁齐）
     * @param {function} onChunkAudio
     * @param {number} [chunkSec]
     */
    _emitCachedAudioAsChunks(audio, onChunkAudio, chunkSec = 2) {
        if (!onChunkAudio || !audio || audio.length === 0) return;
        const step = Math.max(1, Math.round(chunkSec * SAMPLE_RATE));
        const total = audio.length;
        let idx = 0;
        for (let off = 0; off < total; off += step, idx++) {
            const end = Math.min(total, off + step);
            const view = audio.subarray(off, end);
            // The worker bridge transfers a chunk's backing ArrayBuffer when the
            // view owns the whole buffer. A <= chunkSec cached audio produces
            // exactly one such view, so transferring it would detach the LRU
            // cache entry itself and poison every later cache hit. Hand the
            // bridge a private copy only in that case; partial views are not
            // transferable and keep the zero-copy path.
            const chunkAudio = ownsWholeBuffer(view) ? view.slice() : view;
            try {
                onChunkAudio({
                    chunkIndex: idx,
                    sampleOffset: off,
                    sampleEnd: end,
                    audio: chunkAudio,
                    totalSamples: total,
                    isLast: end >= total,
                    cached: true,
                });
            } catch (e) {
                console.warn(`[OnnxSVSPipeline] cached chunk emit failed: ${e.message}`);
                return;
            }
        }
    }

    /**
     * LRU 写入：若 key 已存在则更新并移到最新；超出容量时淘汰最旧条目。
     * @param {string} key
     * @param {Float32Array} audio
     */
    _synthCachePut(key, audio) {
        const MAX_SAMPLES = SAMPLE_RATE * 120; // 单条上限 2 分钟
        if (audio.length > MAX_SAMPLES) return; // 超长音频不缓存

        if (!this._synthCacheMap) this._synthCacheMap = new Map();
        const map = this._synthCacheMap;

        // 若已存在，先移除旧条目（稍后重新插入到最新位置）
        if (map.has(key)) {
            const old = map.get(key);
            this._synthCacheBytes -= old.size;
            map.delete(key);
        }

        const size = audio.byteLength;
        map.set(key, { audio, size });
        this._synthCacheBytes += size;

        // 淘汰最旧条目（Map 迭代顺序 = 插入顺序，第一个即最旧）
        while ((map.size > this._synthCacheMaxEntries) ||
               (this._synthCacheBytes > this._synthCacheMaxBytes && map.size > 1)) {
            const oldestKey = map.keys().next().value;
            const oldest = map.get(oldestKey);
            this._synthCacheBytes -= oldest.size;
            map.delete(oldestKey);
        }

        // 更新单条目快速访问指针（指向最新条目）
        this._synthCache = { key, audio };
    }

    /**
     * LRU 读取：命中时把条目移到最新位置，返回 audio；未命中返回 null。
     * @param {string} key
     * @returns {Float32Array|null}
     */
    _synthCacheGet(key) {
        // 单条目快速路径（命中率最高的最近一次合成）
        if (this._synthCache && this._synthCache.key === key) {
            return this._synthCache.audio;
        }
        if (!this._synthCacheMap || !this._synthCacheMap.has(key)) return null;

        // LRU 提升：删除并重新插入到最新位置
        const entry = this._synthCacheMap.get(key);
        this._synthCacheMap.delete(key);
        this._synthCacheMap.set(key, entry);
        this._synthCache = { key, audio: entry.audio };
        return entry.audio;
    }

    /**
     * 分片级 LRU 写入：与 _synthCachePut 同构，但容量上限更大（segment 粒度更细）。
     * 仅缓存单 segment 的原始音频（crossfade 混合前），混合后的最终音频仍由
     * _synthCachePut 在外层缓存。
     * @param {string} key - _computeSegmentCacheKey 计算的分片键
     * @param {Float32Array} audio - 该 segment 的原始音频（vocoder 输出）
     */
    _segCachePut(key, audio) {
        const MAX_SAMPLES = SAMPLE_RATE * 120; // 单条上限 2 分钟（单 segment 实际 ≤30s）
        if (!audio || audio.length === 0 || audio.length > MAX_SAMPLES) return;

        if (!this._segCacheMap) this._segCacheMap = new Map();
        const map = this._segCacheMap;

        if (map.has(key)) {
            const old = map.get(key);
            this._segCacheBytes -= old.size;
            map.delete(key);
        }

        const size = audio.byteLength;
        map.set(key, { audio, size });
        this._segCacheBytes += size;

        while ((map.size > this._segCacheMaxEntries) ||
               (this._segCacheBytes > this._segCacheMaxBytes && map.size > 1)) {
            const oldestKey = map.keys().next().value;
            const oldest = map.get(oldestKey);
            this._segCacheBytes -= oldest.size;
            map.delete(oldestKey);
        }
    }

    /**
     * 分片级 LRU 读取：命中时提升到最新位置并返回 audio；未命中返回 null。
     * @param {string} key
     * @returns {Float32Array|null}
     */
    _segCacheGet(key) {
        if (!this._segCacheMap || !this._segCacheMap.has(key)) return null;
        const entry = this._segCacheMap.get(key);
        this._segCacheMap.delete(key);
        this._segCacheMap.set(key, entry);
        return entry.audio;
    }

    /**
     * 使用外部传入的 F0 提取器（如 RMVPE）从参考音频提取 F0 序列。
     * 优先使用外部提取器（精度更高），失败或未提供时回退到内置自相关方法。
     * @param {Buffer|ArrayBuffer} wavBuffer - 参考音频 WAV 数据
     * @param {Function} extractor - async (audioFloat, sampleRate) => Float32Array
     * @returns {Promise<Float32Array|null>}
     */
    async _extractRefF0WithFallback(wavBuffer, extractor) {
        if (extractor) {
            try {
                const { parseWavBuffer } = require('./postprocessing');
                const { data: audioFloat, sampleRate: srcSr } = parseWavBuffer(wavBuffer);
                // RMVPE 内部会重采样到 16kHz，这里直接传原始采样率
                const f0Array = await extractor(audioFloat, srcSr);
                if (f0Array && f0Array.length > 0) {
                    // 返回值可能是 {time, f0, confidence}[] 或 Float32Array
                    if (f0Array instanceof Float32Array) return f0Array;
                    if (Array.isArray(f0Array) && f0Array.length > 0) {
                        const f0 = new Float32Array(f0Array.length);
                        for (let i = 0; i < f0Array.length; i++) {
                            f0[i] = f0Array[i].f0 || 0;
                        }
                        return f0;
                    }
                }
            } catch (e) {
                console.warn('[OnnxSVSPipeline] external F0 extraction failed, falling back to autocorrelation:', e.message);
            }
        }
        // 回退到内置自相关（异步版，避免长音频同步阻塞主线程）
        return this._extractRefF0FromWavAsync(wavBuffer);
    }

    async init() {
        if (this.initialized) return true;

        if (this._initPromise) {
            return this._initPromise;
        }

        this._initPromise = this._doInit();
        try {
            return await this._initPromise;
        } finally {
            this._initPromise = null;
        }
    }

    /**
     * 上报一次模型加载进度。
     *
     * 百分比按阶段加权：硬件探测 0–5%，模型文件解析 5–12%，加载模型 12–100%
     * （按已加载数/总数线性分配）。单调递增，渲染进程可直接用它算 ETA
     * （剩余 = 已用时间 × (100-p)/p）。
     *
     * @param {string} stage 'hardware' | 'resolve' | 'model'
     * @param {object} [detail] { current, total, name }
     */
    _emitLoadProgress(stage, detail = {}) {
        if (!this._onLoadProgress) return;
        let pct;
        if (stage === 'hardware') {
            pct = 3;
        } else if (stage === 'resolve') {
            pct = 8;
        } else {
            const total = detail.total > 0 ? detail.total : 1;
            const current = Math.min(total, Math.max(0, detail.current || 0));
            pct = 12 + (current / total) * 88;
        }
        // 单调保护：并行加载小模型时回调会乱序完成，进度不能倒退
        pct = Math.max(this._loadProgressPct, Math.min(100, Math.round(pct)));
        this._loadProgressPct = pct;
        try {
            this._onLoadProgress({
                stage,
                percent: pct,
                current: detail.current || 0,
                total: detail.total || 0,
                name: detail.name || '',
            });
        } catch (_) {
            // 进度上报绝不能影响加载本身
        }
    }

    async _doInit() {
        // 每次初始化都从 0 开始（单调保护会把上一次的 100 当成起点，否则重载时进度条不动）
        this._loadProgressPct = 0;
        console.log('[OnnxSVSPipeline] Initializing (ONNX Runtime)...');
        console.log('[OnnxSVSPipeline] Model directory:', this.modelDir);
        if (this.languageOverride === 'ja') {
            if (this.jpModelDir) {
                console.log('[OnnxSVSPipeline] Japanese mode: using JP models from', this.jpModelDir);
            } else {
                console.warn('[OnnxSVSPipeline] Japanese requested but JP model directory not found, using base models');
            }
        }

        this._emitLoadProgress('hardware');
        const gpuInfo = await this._detectHardware();
        this._emitLoadProgress('resolve');
        const { resolvedModelFiles, modelStats } = await this._resolveModelFiles();
        const sessionKeys = SESSION_KEYS;
        await this._detectModelPrecision(resolvedModelFiles);

        if (this.useWebNN) {
            await this._loadWebNNModels(gpuInfo, resolvedModelFiles, sessionKeys, modelStats);
        } else {
            await this._loadDMLModels(resolvedModelFiles, sessionKeys, modelStats);
        }

        this.initialized = true;
        this._logPrecisionSummary();
        return true;
    }

    /**
     * 打印一行精度摘要，供用户对照官方实现排查"FP16 音质与官方不同"。
     *
     * 官方 SoulX-Singer 的 FP16 是 **CUDA 混合精度**：model.half() 之后
     * model.mel.float()，再用 torch.autocast 包住编码器/扩散/vocoder
     * （softmax、LayerNorm 等敏感算子自动回到 FP32）。本应用除 vocoder 使用
     * W16A32（权重 fp16 / 激活 fp32）外，其余为 ONNX TrueFP16（权重与激活都是
     * fp16），两者数值路径不同，听感存在差异属于预期。
     *
     * 摘要把"实际生效"的四段精度与 Q-Drift 状态摊开，避免设置里选的是 FP16、
     * 实际却因为加载回退跑成了别的组合（如 W16A32 的 diff_step）。
     */
    _logPrecisionSummary() {
        const inputFloat = (key) => {
            const s = this.sessions && this.sessions[key];
            if (!s) return 'n/a';
            try {
                const meta = s.inputMetadata;
                let entry = null;
                if (Array.isArray(meta)) entry = meta[0];
                else if (meta && typeof meta === 'object') entry = meta[Object.keys(meta)[0]];
                const t = entry && entry.type;
                if (typeof t === 'string') return t.includes('float16') ? 'fp16' : 'fp32';
            } catch (_) { /* ignore */ }
            return '?';
        };
        let qdrift = 'off';
        try {
            const { loadSettings } = require('../../main/settings');
            const s = loadSettings() || {};
            const explicit = s.exportEnableQDrift;
            const enabled = typeof explicit === 'boolean' ? explicit : s.modelPrecision === 'fp16';
            qdrift = enabled && (s.modelPrecision === 'fp16' || s.modelPrecision === 'int8')
                ? `${s.modelPrecision}` : 'off';
        } catch (_) { /* 设置不可读时不猜 */ }
        const ep = (key) => (this.sessionEPs && this.sessionEPs[key]) || '?';
        console.log(
            `[Precision] encoders=${inputFloat('preflow')}(${ep('preflow')}) ` +
            `diff=${this.diffStepIsFP16 ? 'fp16' : 'fp32'}(${ep('diffStep')}) ` +
            `vocoder=${this.vocoderIsFP16 ? 'fp16' : 'fp32'}(${ep('vocoder')}) ` +
            `mel=${inputFloat('melTransform')}(${ep('melTransform')}) ` +
            `qdrift=${qdrift} | official FP16 uses CUDA autocast + fp32 mel_transform`
        );
    }

    /**
     * 硬件检测：GPU 探测 + NPU 可用性 + 设备选择
     * 设置 this.allDevices / this.useWebNN / this.dmlDeviceId / this.gpuDeviceName
     * @returns {Promise<Object>} gpuInfo
     */
    async _detectHardware() {
        let gpuInfo;
        try {
            console.log('[OnnxSVSPipeline] Detecting GPU...');
            gpuInfo = await detectBestGPU(this.modelDir);
            console.log('[OnnxSVSPipeline] GPU detection done');
        } catch (e) {
            console.error('[OnnxSVSPipeline] GPU detection failed:', e.message);
            gpuInfo = { deviceId: undefined, name: '', devices: [] };
        }
        this.allDevices = gpuInfo.devices || [];

        // 检查是否使用 WebNN (ORTWEB)。
        // CPU 后端是全局强制开关：即便 inferenceProvider 仍是 ortweb，也不做
        // NPU/GPU 探测、不进 WebNN 分支，统一落到主漏斗的 CPU 短路，避免
        // _loadVocoderViaDML 等 WebNN 专用旁路绕过「所有模型全部 CPU」。
        const useOrtWeb = this.inferenceProvider === 'ortweb' && !isCpuOnlyBackend();
        if (useOrtWeb) {
            try {
                const { detectNPUAvailability } = require('../../main/webnnIpc');
                const webnnResult = await detectNPUAvailability();
                // 必须用 webnnNpuAvailable（WebNN 路径下真正可用），不能直接用
                // npuAvailable：后者在 WebNN 不可用时会被 PnP 硬件回退置为 true，
                // 那样会误入 WebNN 分支并在加载模型时才失败。
                const npuAvailable = !!webnnResult.webnnNpuAvailable;
                const gpuAvailable = !!webnnResult.gpuAvailable;
                if (npuAvailable || gpuAvailable) {
                    let deviceType = null;
                    const requestedNpu = this.preferredDeviceType === 'npu' || this.userDeviceId === 'npu';
                    const requestedGpu = this.preferredDeviceType === 'webnn-gpu' || this.userDeviceId === 'webnn-gpu';
                    if (requestedNpu && npuAvailable) {
                        deviceType = 'npu';
                    } else if (requestedGpu && gpuAvailable) {
                        deviceType = 'gpu';
                    } else if (npuAvailable) {
                        // auto 或未指定时优先 NPU
                        deviceType = 'npu';
                    } else if (gpuAvailable) {
                        deviceType = 'gpu';
                    }
                    if (deviceType) {
                        this.useWebNN = true;
                        this.webnnDeviceType = deviceType;
                        this.gpuDeviceName = deviceType === 'npu' ? 'NPU (WebNN)' : 'GPU (WebNN)';
                        console.log(`[OnnxSVSPipeline] WebNN ${deviceType.toUpperCase()} available, using ORTWEB inference engine`);
                    }
                } else {
                    console.warn(`[OnnxSVSPipeline] WebNN not available (${webnnResult.details}), falling back to DML/CPU`);
                }
            } catch (e) {
                console.warn('[OnnxSVSPipeline] WebNN detection failed, falling back to DML/CPU:', e.message);
            }
        }

        if (!this.useWebNN) {
            if (this.userDeviceId !== undefined && this.userDeviceId !== null) {
                this.dmlDeviceId = this.userDeviceId;
                const selectedDevice = this.allDevices.find(d => d.dxgiAdapterNumber === this.userDeviceId);
                this.gpuDeviceName = selectedDevice ? `${selectedDevice.name}${selectedDevice.vram ? ` (${selectedDevice.vram})` : ''}` : `deviceId=${this.userDeviceId}`;
                console.log(`[OnnxSVSPipeline] Using user-specified device: ${this.gpuDeviceName} (deviceId=${this.dmlDeviceId})`);
            } else {
                this.dmlDeviceId = gpuInfo.deviceId;
                this.gpuDeviceName = gpuInfo.name || 'No GPU (CPU only)';
                console.log(`[OnnxSVSPipeline] GPU device (auto): ${this.gpuDeviceName}${this.dmlDeviceId !== undefined ? ` (deviceId=${this.dmlDeviceId})` : ''}`);
            }
        }
        return gpuInfo;
    }

    /**
     * 解析 diff_step 实际要加载的模型文件名。
     *
     * int8 / int8-npu 精度优先使用 QDIT 量化新模型 diffstep.onnx
     * （cond=1024 + bool mask 签名）。若不存在则回退旧命名
     * diff_step_dml.onnx → diff_step.onnx；此时若加载的是旧 int8 模型
     * （cond=512），由 _detectDiffStepPrecision 检测并置
     * diffStepLegacyInt8Incompatible 标志提示用户更新。
     *
     * 其他精度保持原逻辑：diff_step_dml.onnx → diff_step.onnx。
     * 文件存在性通过 _getModelPath 检查，以兼容 JP 语言目录。
     * @returns {Promise<string>} 解析后的 diff_step 文件名
     */
    async _resolveDiffStepFile() {
        // TEMP DIAGNOSTIC: operator-level TRT probe variant
        if (process.env.SXS_DIAG_DIFFSTEP_FILE) {
            console.log(`[DIAG] diffStep file override: ${process.env.SXS_DIAG_DIFFSTEP_FILE}`);
            return process.env.SXS_DIAG_DIFFSTEP_FILE;
        }
        const isInt8 = this._modelPrecision === 'int8' || this._modelPrecision === 'int8-npu';
        if (isInt8) {
            const qditPath = this._getModelPath('diffstep.onnx');
            let qditExists = false;
            try { await fs.promises.access(qditPath); qditExists = true; } catch (_) {}
            if (qditExists) {
                console.log('[OnnxSVSPipeline] int8: using QDIT diffstep.onnx');
                return 'diffstep.onnx';
            }
            console.warn('[OnnxSVSPipeline] int8: diffstep.onnx (QDIT) not found, falling back to diff_step_dml.onnx / diff_step.onnx');
        }
        const dmlPath = this._getModelPath('diff_step_dml.onnx');
        let dmlExists = false;
        try { await fs.promises.access(dmlPath); dmlExists = true; } catch (_) {}
        if (dmlExists) return 'diff_step_dml.onnx';
        console.warn('[OnnxSVSPipeline] diff_step_dml.onnx not found, using diff_step.onnx');
        return 'diff_step.onnx';
    }

    /**
     * 解析模型文件路径：DML 变体检查 + SiFiGAN 三级回退 + 文件存在性校验
     * 设置 this.vocoderType / this.sifiganStatsPath / this._resolvedVocoderFile
     * @returns {Promise<{resolvedModelFiles: string[], modelStats: Array}>}
     */
    async _resolveModelFiles() {
        const resolvedModelFiles = [...ONNX_MODEL_FILES];
        const dmlIdx = resolvedModelFiles.indexOf('diff_step_dml.onnx');
        const vocDmlIdx = resolvedModelFiles.indexOf('vocoder_dml.onnx');

        // 读取 vocoderType / sifiganPrecision 设置（SiFiGAN 文件选择依据），复用 main/settings.loadSettings
        let vocoderType = 'default';
        let sifiganPrecision = 'fp32';
        try {
            const { loadSettings } = require('../../main/settings');
            const settings = loadSettings();
            if (settings.vocoderType === 'sifigan') vocoderType = 'sifigan';
            if (settings.sifiganPrecision === 'fp16') sifiganPrecision = 'fp16';
        } catch (e) {
            console.warn('[OnnxSVSPipeline] Failed to read vocoderType/sifiganPrecision settings, defaulting to default/fp32:', e.message);
        }
        this.vocoderType = vocoderType;
        this.sifiganPrecision = sifiganPrecision;

        // 解析 diff_step 实际文件：int8/int8-npu 优先 QDIT 新模型 diffstep.onnx，
        // 其余按旧逻辑 diff_step_dml.onnx → diff_step.onnx 回退（仅 init 阶段需要，
        // vocoder swap 不会触及）
        if (dmlIdx >= 0) {
            resolvedModelFiles[dmlIdx] = await this._resolveDiffStepFile();
        }

        // 解析 vocoder 文件（四级回退逻辑由 _resolveVocoderFile 集中处理）
        const vocoderFile = await this._resolveVocoderFile();
        if (vocDmlIdx >= 0) {
            resolvedModelFiles[vocDmlIdx] = vocoderFile;
        }

        // 并行检查所有Model文件是否存在并获取大小
        const modelStats = await Promise.all(resolvedModelFiles.map(async (modelFile) => {
            const filePath = this._getModelPath(modelFile);
            try {
                const stats = await fs.promises.stat(filePath);
                return { modelFile, size: stats.size };
            } catch (_) {
                throw new Error(`Model file does not exist: ${filePath}`);
            }
        }));
        for (const { modelFile, size } of modelStats) {
            console.log(`[OnnxSVSPipeline] ${modelFile}: ${(size / 1024 / 1024).toFixed(2)} MB`);
        }

        return { resolvedModelFiles, modelStats };
    }

    /**
     * 解析 vocoder 文件名：根据 this.vocoderType 与文件存在性执行四级回退
     * sifigan_vocoder_dml_fp16 → sifigan_vocoder_dml → sifigan_vocoder → 默认 vocoder_dml → vocoder
     * 设置 this._resolvedVocoderFile / this.sifiganStatsPath / this.sifiganStatsMissing
     *
     * 调用方必须先设置 this.vocoderType（_resolveModelFiles 在 init 时读取 settings，
     * swapVocoder 在切换时直接传入新值）。
     * @returns {Promise<string>} 解析后的 vocoder 文件名
     */
    async _resolveVocoderFile() {
        // 重置状态
        this.sifiganStatsMissing = false;
        this.sifiganStatsPath = null;
        this._resolvedVocoderFile = 'vocoder_dml.onnx';

        // 检查默认 vocoder_dml.onnx 是否存在
        const vocDmlPath = path.join(this.modelDir, 'vocoder_dml.onnx');
        let vocDmlExists = false;
        try { await fs.promises.access(vocDmlPath); vocDmlExists = true; } catch (_) {}

        // SiFiGAN 回退（仅当 vocoderType === 'sifigan' 时尝试）
        // 文件优先级：用户选择的精度变体 → 另一精度变体 → sifigan_vocoder.onnx (FP32 plain) → 默认 vocoder
        // stats 文件缺失时强制回退默认 vocoder，避免输入分布失配导致失真
        let sifiganOnnxResolved = false;
        if (this.vocoderType === 'sifigan') {
            // SiFiGAN 文件可能位于 baseModelDir（onnx_models/ 根目录）而非精度子目录，
            // 通过 _getModelPath 自动兜底查找（sifigan_* 文件走 baseModelDir 回退逻辑）。
            const sifiganFp16Path = this._getModelPath('sifigan_vocoder_dml_fp16.onnx');
            const sifiganDmlPath = this._getModelPath('sifigan_vocoder_dml.onnx');
            const sifiganPlainPath = this._getModelPath('sifigan_vocoder.onnx');
            const sifiganStatsPath = this._getModelPath(SIFIGAN_STATS_FILE);
            const [sifiganFp16Exists, sifiganDmlExists, sifiganPlainExists, sifiganStatsExists] = await Promise.all([
                fs.promises.access(sifiganFp16Path).then(() => true, () => false),
                fs.promises.access(sifiganDmlPath).then(() => true, () => false),
                fs.promises.access(sifiganPlainPath).then(() => true, () => false),
                fs.promises.access(sifiganStatsPath).then(() => true, () => false),
            ]);
            // 辅助函数: 选中某个 sifigan onnx 变体 (stats 必须存在)
            const pickSifigan = (fileName, label) => {
                if (!sifiganStatsExists) {
                    // stats 缺失时强制回退默认 vocoder，避免用户听到失真音频
                    // （SiFiGAN ONNX 内部归一化常量依赖 stats，缺失会导致输入分布严重失配）
                    console.warn('[OnnxSVSPipeline] SiFiGAN onnx exists but stats file is missing, forcing fallback to default vocoder to avoid distortion');
                    return false;
                }
                this._resolvedVocoderFile = fileName;
                sifiganOnnxResolved = true;
                console.log(`[OnnxSVSPipeline] Using SiFiGAN vocoder: ${fileName} (${label})`);
                return true;
            };

            // 按用户选择的精度优先尝试，缺失时回退到另一精度变体
            const preferFp16 = this.sifiganPrecision === 'fp16';
            const primaryVariant = preferFp16
                ? { exists: sifiganFp16Exists, file: 'sifigan_vocoder_dml_fp16.onnx', label: 'FP16' }
                : { exists: sifiganDmlExists, file: 'sifigan_vocoder_dml.onnx', label: 'FP32' };
            const secondaryVariant = preferFp16
                ? { exists: sifiganDmlExists, file: 'sifigan_vocoder_dml.onnx', label: 'FP32 (fallback, user pref=fp16)' }
                : { exists: sifiganFp16Exists, file: 'sifigan_vocoder_dml_fp16.onnx', label: 'FP16 (fallback, user pref=fp32)' };

            if (primaryVariant.exists) {
                pickSifigan(primaryVariant.file, primaryVariant.label);
            } else if (secondaryVariant.exists) {
                pickSifigan(secondaryVariant.file, secondaryVariant.label);
            } else if (sifiganPlainExists) {
                pickSifigan('sifigan_vocoder.onnx', 'FP32 plain');
            } else {
                console.warn('[OnnxSVSPipeline] SiFiGAN model missing, falling back to default vocoder');
                // 落入默认 vocoder 回退逻辑
            }
            // stats 文件路径与缺失标志（仅 onnx+stats 均存在时 sifiganOnnxResolved=true）
            this.sifiganStatsPath = sifiganStatsPath;
            if (sifiganOnnxResolved) {
                // 走到此分支说明 onnx+stats 均存在，sifiganStatsMissing 始终为 false
                this.sifiganStatsMissing = false;
                console.log('[OnnxSVSPipeline] SiFiGAN stats file found:', SIFIGAN_STATS_FILE);
            }
        }

        // 默认 vocoder 回退（vocoderType=default 或 sifigan 模型均缺失时）
        if (!sifiganOnnxResolved) {
            // 关键修复：sifigan 模式但 onnx/stats 缺失回退 default 时，必须同步 vocoderType，
            // 否则后续合成按 sifigan 模式处理但实际加载 default vocoder，导致 mel 4× 上采样
            // 错误 + 1005MB default 权重替代 34MB sifigan，显存压力暴增触发 0x887A0006 OOM。
            if (this.vocoderType === 'sifigan') {
                console.warn('[OnnxSVSPipeline] vocoderType=sifigan but SiFiGAN onnx/stats missing, syncing vocoderType -> default to prevent mode mismatch');
                this.vocoderType = 'default';
            }
            if (!vocDmlExists) {
                this._resolvedVocoderFile = 'vocoder.onnx';
                console.log('[OnnxSVSPipeline] vocoder_dml.onnx not found, using vocoder.onnx');
            } else {
                this._resolvedVocoderFile = 'vocoder_dml.onnx';
            }
        }

        return this._resolvedVocoderFile;
    }

    /**
     * 检测基础模型精度（FP16/FP32/INT8）：通过 preflow probe session 的 I/O 类型 + 量化算子扫描
     * 设置 this.isFP16（等同 baseModelsIsFP16）。
     *
     * 仅检测基础模型精度 —— diff_step 与 vocoder 的精度分别由
     * `_detectDiffStepPrecision` / `_detectVocoderPrecision` 独立检测，
     * 三者互不影响（参见构造函数中三层精度分离说明）。
     */
    async _detectModelPrecision(resolvedModelFiles) {
        try {
            const probeModelPath = path.join(this.modelDir, resolvedModelFiles[4]); // preflow (~8MB)
            const probeSession = await getOrt().InferenceSession.create(probeModelPath,
                buildSessionOptions({ executionProviders: ['cpu'] }));
            const probeInputType = probeSession.inputMetadata[0]?.type;
            this.isFP16 = probeInputType === 'float16';
            await probeSession.release();

            // INT8 检测：仅扫描已读取的 preflow 文件（~8MB），无需读取所有 Model
            // 同一精度变体的所有 Model 统一量化，单文件即可代表整体
            let isINT8 = false;
            try {
                const probeBuf = await fs.promises.readFile(probeModelPath);
                isINT8 = probeBuf.includes('DequantizeLinear') || probeBuf.includes('MatMulInteger');
            } catch (_) {}

            const ioLabel = this.isFP16 ? 'float16' : 'float32';
            const precisionLabel = isINT8
                ? `INT8 (${ioLabel} I/O, INT8 weights)`
                : this.isFP16 ? 'FP16 (half precision)' : 'FP32 (full precision)';
            console.log(`[OnnxSVSPipeline] Base models precision: ${precisionLabel} (isFP16=${this.isFP16})`);
        } catch (e) {
            console.warn('[OnnxSVSPipeline] Precision detection failed, defaulting to FP32:', e.message);
            this.isFP16 = false;
        }
    }

    /**
     * WebNN 模型加载：NPU 探测 → 并行加载 → Vocoder DML 加载
     * 失败时自动回退到 _doInitFallback
     */
    async _loadWebNNModels(gpuInfo, resolvedModelFiles, sessionKeys, _modelStats) {
        const { ipcMain } = require('electron');

        const webnnModelFiles = [...resolvedModelFiles];
        const loadedSessions = [];

        // Vocoder 在 NPU 模式下使用 DML 加载（NPU 不适合 vocoder 的大卷积核）
        const vocoderIdx = sessionKeys.indexOf('vocoder');

        // Helper: load a single model via WebNN IPC
        const loadOneWebnnModel = async (modelFile, modelId, overridePath) => {
            const wc = getMainWindowWebContents();
            if (!wc) return { success: false, error: 'No renderer window' };
            try {
                const res = await requestModelLoad(
                    wc,
                    modelId,
                    overridePath || this._getModelPath(modelFile),
                    { deviceType: this.webnnDeviceType || 'npu' },
                );
                return res || { success: false, error: 'Empty response' };
            } catch (err) {
                return { success: false, error: err.message };
            }
        };

        // Helper: unload a WebNN model
        const unloadWebnnModel = (modelId) => {
            try {
                const wc = getMainWindowWebContents();
                if (wc) {
                    const reqId = `svs-webnn-unload-${Date.now()}`;
                    ipcMain.handleOnce(`webnn:unloadModel:response:${reqId}`, () => {});
                    wc.send(IPC_CHANNELS.WEBNN_UNLOAD_MODEL_REQUEST, { requestId: reqId, modelId });
                }
            } catch (_) {}
        };

        try {
            // Probe: load the first model to verify NPU actually works
            const probeFile = webnnModelFiles[0];
            const probeKey = sessionKeys[0];
            console.log(`[OnnxSVSPipeline] WebNN probe: loading ${probeFile}...`);
            const probeResult = await loadOneWebnnModel(probeFile, probeKey);

            if (!probeResult.success) {
                throw new Error(`WebNN probe failed: ${probeResult.error}`);
            }

            // Check if requested WebNN device was actually used (not silently fallen back to another device/WASM)
            const probeEp = probeResult.ep || '';
            const expectedDevice = this.webnnDeviceType || 'npu';
            if (!probeEp.includes(expectedDevice)) {
                // Model loaded but not on expected device — clean up and fall back to DML
                unloadWebnnModel(probeKey);
                console.warn(`[OnnxSVSPipeline] WebNN probe: ${expectedDevice.toUpperCase()} not usable, actually using ${probeEp}, falling back to DML/CPU`);
                // Cache the failure so next init skips WebNN detection entirely
                try {
                    const { markNPUUnavailable } = require('../../main/webnnIpc');
                    markNPUUnavailable(`WebNN probe: ${expectedDevice.toUpperCase()} not usable, fell back to ${probeEp}`);
                } catch (_) {}
                this.useWebNN = false;
                return await this._doInitFallback(gpuInfo, resolvedModelFiles, sessionKeys);
            }

            // WebNN device confirmed working — load remaining models in parallel
            this.sessions[probeKey] = new WebNNSessionProxy(probeKey);
            this.sessionEPs[probeKey] = probeEp;
            loadedSessions.push(probeKey);
            console.log(`[OnnxSVSPipeline] ${probeFile} loaded via WebNN-${(this.webnnDeviceType || 'npu').toUpperCase()} [${probeEp}]`);

            const remainingIndices = [];
            for (let i = 1; i < webnnModelFiles.length; i++) remainingIndices.push(i);

            // Load models sequentially to reduce peak WASM memory pressure
            // Skip vocoder — it will be loaded via DML after WebNN models
            // Pre-read next model file during NPU compilation to overlap I/O with compute
            const loadResults = [];
            for (let ri = 0; ri < remainingIndices.length; ri++) {
                const i = remainingIndices[ri];
                if (i === vocoderIdx) continue;
                const modelFile = webnnModelFiles[i];
                const modelId = sessionKeys[i];

                // Start pre-reading the next model's file while current one compiles
                let prefetchPromise = null;
                for (let ni = ri + 1; ni < remainingIndices.length; ni++) {
                    const nextIdx = remainingIndices[ni];
                    if (nextIdx === vocoderIdx) continue;
                    const nextFile = webnnModelFiles[nextIdx];
                    const nextPath = this._getModelPath(nextFile);
                    const wc = getMainWindowWebContents();
                    if (wc) {
                        prefetchPromise = wc.send(IPC_CHANNELS.WEBNN_PREFETCH_REQUEST, { modelPath: nextPath });
                    }
                    break;
                }

                const result = await loadOneWebnnModel(modelFile, modelId);
                loadResults.push({ i, modelFile, modelId, result });

                // Wait for prefetch to complete (non-blocking, just ensures I/O finishes)
                if (prefetchPromise) {
                    try { await prefetchPromise; } catch (_) {}
                }
            }

            for (const { i: _i, modelFile, modelId, result } of loadResults) {
                if (result.success) {
                    this.sessions[modelId] = new WebNNSessionProxy(modelId);
                    this.sessionEPs[modelId] = result.ep || 'webnn-npu';
                    loadedSessions.push(modelId);
                    console.log(`[OnnxSVSPipeline] ${modelFile} loaded via WebNN [${result.ep}]`);
                } else {
                    // NPU 模型加载失败，尝试从父目录加载回退模型
                    const fallbackPath = this._getNpuFallbackPath(modelFile);
                    if (fallbackPath) {
                        console.warn(`[OnnxSVSPipeline] ${modelFile} WebNN load failed, trying fallback: ${result.error.substring(0, 80)}`);
                        const fallbackResult = await loadOneWebnnModel(modelFile, modelId, fallbackPath);
                        if (fallbackResult.success) {
                            this.sessions[modelId] = new WebNNSessionProxy(modelId);
                            this.sessionEPs[modelId] = fallbackResult.ep || 'webnn-fallback';
                            loadedSessions.push(modelId);
                            console.log(`[OnnxSVSPipeline] ${modelFile} loaded from fallback via WebNN [${fallbackResult.ep}]`);
                            continue;
                        }
                    }
                    throw new Error(`WebNN load ${modelFile} failed: ${result.error}`);
                }
            }

            // Vocoder 使用 DML 加载（NPU 不适合 vocoder 的大卷积核）
            // 跳过 DML 验证推理，避免 GPU 显存压力导致已加载的 WebNN 会话失效
            await this._loadVocoderViaDML(webnnModelFiles, vocoderIdx, loadedSessions);

            const webnnCount = Object.values(this.sessionEPs).filter(e => String(e).startsWith('webnn')).length;
            console.log(`[OnnxSVSPipeline] WebNN init complete: ${webnnCount}  model(s) using WebNN`);
        } catch (err) {
            console.error('[OnnxSVSPipeline] WebNN init failed:', err.message);
            // 卸载loaded的 WebNN Model
            for (const key of loadedSessions) {
                unloadWebnnModel(key);
                delete this.sessions[key];
                delete this.sessionEPs[key];
            }
            this.useWebNN = false;
            // falling back to DML/CPU
            return await this._doInitFallback(gpuInfo, resolvedModelFiles, sessionKeys);
        }
    }

    /**
     * Vocoder DML 加载（WebNN 路径专用）：跳过验证推理，SiFiGAN 失败时回退默认 vocoder
     */
    async _loadVocoderViaDML(webnnModelFiles, vocoderIdx, loadedSessions) {
        const vocoderModelFile = webnnModelFiles[vocoderIdx];
        const isSifiganVoc = this._isSifiganVocoder(vocoderModelFile);
        console.log(`[OnnxSVSPipeline] Loading vocoder via DML (skip validation): ${vocoderModelFile}`);

        // 局部辅助：DML 优先、失败回退 CPU 加载 vocoder（跳过验证推理）
        const loadVocDmlOrCpu = async (vocFile) => {
            const ort = getOrt();
            const vocPath = path.join(this.modelDir, vocFile);
            // 纵深防御：全局 CPU 后端下 vocoder 也只带 CPU EP，即便将来
            // WebNN 分支因重构重新可达，也不会从这条旁路优先尝试 DML。
            if (isCpuOnlyBackend()) {
                const session = await ort.InferenceSession.create(vocPath, buildSessionOptions({
                    executionProviders: ['cpu'],
                }));
                return { session, ep: 'cpu', vocFile };
            }
            const dmlOpts = typeof this.dmlDeviceId === 'number'
                ? { name: 'dml', deviceId: this.dmlDeviceId }
                : 'dml';
            try {
                const session = await ort.InferenceSession.create(vocPath, buildSessionOptions({
                    executionProviders: [dmlOpts, 'cpu'],
                }));
                return { session, ep: 'dml', vocFile };
            } catch (vocErr) {
                console.warn(`[OnnxSVSPipeline] Vocoder DML load failed (${vocFile}), falling back to CPU: ${vocErr.message}`);
                const session = await ort.InferenceSession.create(vocPath, buildSessionOptions({
                    executionProviders: ['cpu'],
                }));
                return { session, ep: 'cpu', vocFile };
            }
        };

        try {
            const { session, ep, vocFile } = await loadVocDmlOrCpu(vocoderModelFile);
            this.sessions['vocoder'] = session;
            this.sessionEPs['vocoder'] = ep;
            await this._detectVocoderPrecision(session, path.join(this.modelDir, vocFile));
            loadedSessions.push('vocoder');
            console.log(`[OnnxSVSPipeline] ${vocFile} loaded via ${ep.toUpperCase()} (no validation)`);
        } catch (vocErr) {
            // SiFiGAN 加载失败（DML+CPU） → 回退默认 vocoder
            if (!isSifiganVoc) {
                throw new Error(`Vocoder load failed: ${vocErr.message}`);
            }
            console.warn(`[OnnxSVSPipeline] SiFiGAN vocoder load failed on DML/CPU, falling back to default vocoder: ${vocErr.message.substring(0, 80)}`);
            const defVocFile = await this._resolveDefaultVocoderFile();
            this._resolvedVocoderFile = defVocFile;
            try {
                const { session, ep, vocFile } = await loadVocDmlOrCpu(defVocFile);
                this.sessions['vocoder'] = session;
                this.sessionEPs['vocoder'] = ep;
                await this._detectVocoderPrecision(session, path.join(this.modelDir, vocFile));
                loadedSessions.push('vocoder');
                console.log(`[OnnxSVSPipeline] ${vocFile} loaded via ${ep.toUpperCase()} (SiFiGAN fallback, no validation)`);
            } catch (defErr) {
                throw new Error(`Vocoder load failed (SiFiGAN fallback also failed): ${defErr.message}`);
            }
        }
    }

    /**
     * DML/CPU 模型加载：小 Model 并行，大 Model 串行（分区加载）
     */
    async _loadDMLModels(resolvedModelFiles, sessionKeys, modelStats) {
        let loadedSessions = [];
        try {
            const modelSizes = new Map(modelStats.map((s, i) => [i, s.size]));
            loadedSessions = await this._loadModelsPartitioned(resolvedModelFiles, sessionKeys, modelSizes);
            const epCounts = this.sessionEPs;
            console.log(`[OnnxSVSPipeline] Init complete: ${this._formatEpReport(epCounts)}`);
            // Flush ORT native debug logs after init complete
            if (typeof globalThis._flushOrtDebugLogs === 'function') {
                globalThis._flushOrtDebugLogs();
            }
            if (this.sessions['vocoder']) await this._detectVocoderPrecision(this.sessions['vocoder'], this._getModelPath(this._resolvedVocoderFile || 'vocoder_dml.onnx'));
            this._detectDiffStepPrecision();
        } catch (err) {
            console.error('[OnnxSVSPipeline] ONNX Runtime init failed:', err.message);
            for (const key of loadedSessions) {
                if (this.sessions[key] && typeof this.sessions[key].release === 'function') {
                    try { this.sessions[key].release(); } catch (_) {}
                }
                delete this.sessions[key];
                delete this.sessionEPs[key];
            }
            throw err;
        }
    }

    /**
     * DML/CPU 回退初始化（当 WebNN 失败时调用）
     */
    async _doInitFallback(gpuInfo, resolvedModelFiles, sessionKeys) {
        if (this.userDeviceId !== undefined && this.userDeviceId !== null && this.userDeviceId !== 'npu') {
            this.dmlDeviceId = this.userDeviceId;
            const selectedDevice = this.allDevices.find(d => d.dxgiAdapterNumber === this.userDeviceId);
            this.gpuDeviceName = selectedDevice ? `${selectedDevice.name}${selectedDevice.vram ? ` (${selectedDevice.vram})` : ''}` : `deviceId=${this.userDeviceId}`;
        } else {
            this.dmlDeviceId = gpuInfo.deviceId;
            this.gpuDeviceName = gpuInfo.name || 'No GPU (CPU only)';
        }
        console.log(`[OnnxSVSPipeline] Fallback to device: ${this.gpuDeviceName}${this.dmlDeviceId !== undefined ? ` (deviceId=${this.dmlDeviceId})` : ''}`);

        let loadedSessions = [];
        try {
            loadedSessions = await this._loadModelsPartitioned(resolvedModelFiles, sessionKeys);
            console.log(`[OnnxSVSPipeline] Fallback init complete: ${this._formatEpReport(this.sessionEPs)}`);
            if (this.sessions['vocoder']) await this._detectVocoderPrecision(this.sessions['vocoder'], this._getModelPath(this._resolvedVocoderFile || 'vocoder_dml.onnx'));
            this._detectDiffStepPrecision();
        } catch (err) {
            for (const key of loadedSessions) {
                if (this.sessions[key] && typeof this.sessions[key].release === 'function') {
                    try { this.sessions[key].release(); } catch (_) {}
                }
                delete this.sessions[key];
                delete this.sessionEPs[key];
            }
            throw err;
        }
    }

    /**
     * Shared model loading: partition by size, load small in parallel, large sequentially.
     * @param {Array} resolvedModelFiles
     * @param {Array} sessionKeys
     * @param {Map<number,number>} [modelSizes] - optional pre-computed sizes from prior stat, keyed by index
     * @returns {string[]} loaded session keys
     */
    async _loadModelsPartitioned(resolvedModelFiles, sessionKeys, modelSizes) {
        const loadedSessions = [];
        const smallIndices = [];
        const largeIndices = [];
        for (let i = 0; i < resolvedModelFiles.length; i++) {
            let size = modelSizes ? (modelSizes.get(i) || 0) : 0;
            if (!size) {
                try { size = (await fs.promises.stat(this._getModelPath(resolvedModelFiles[i]))).size; } catch (_) {}
            }
            if (size < SMALL_MODEL_THRESHOLD) smallIndices.push(i);
            else largeIndices.push(i);
        }

        // 加载进度：已完成的模型数（并行小模型乱序完成，_emitLoadProgress 内部做单调保护）
        let _done = 0;
        const _total = resolvedModelFiles.length;
        const _tick = (name) => this._emitLoadProgress('model', { current: ++_done, total: _total, name });

        const loadOne = async (i) => {
            const modelFile = resolvedModelFiles[i];
            // mel_transform：自 2026-11 起 fp16 子目录里放的就是 FP32 图（见
            // onnx_models/fp16/README.md）。历史上曾评估过"加载时改用根目录 FP32"，
            // 因 FP16 图的误差集中在近静音帧而搁置；后来发现 DML 的 FP16 STFT
            // kernel 会直接退化成常量输出（SQNR -9.4 dB），才改为替换文件本身 +
            // 下面的 legacy 检测（老下载的 fp16 图改用 CPU EP）。
            const modelPath = this._getModelPath(modelFile);
            const modelIsFP16 = this.isFP16;
            // SiFiGAN 双输入 dummy（sessionKey 仍为 'vocoder'，通过 overrideDummyInputs 传入 mel+f0）
            const isSifigan = this._isSifiganVocoder(modelFile);
            const sifiganDummy = isSifigan ? this._getSifiganDummyInputs() : null;
            try {
                const { session, ep } = await createSessionWithValidation(modelPath, sessionKeys[i], this.gpuDeviceName, this.dmlDeviceId, modelIsFP16, this.useStaticShapes, sifiganDummy);
                // 老版本下载的 fp16/mel_transform.onnx 在 DML 上没有可用 kernel：
                // STFT 会返回常量，且不抛错。检测到 fp16 输入就改用 CPU EP（数值正确）。
                // 新版本该文件已是 FP32 图，不会进这个分支。
                let readySession = session;
                let readyEp = ep;
                if (sessionKeys[i] === 'melTransform' && _melSessionIsFP16Input(session)) {
                    console.warn('[OnnxSVSPipeline] mel_transform is float16 (legacy file): DML STFT yields constant output, reloading on CPU EP');
                    try { if (typeof session.release === 'function') await session.release(); } catch (_) { /* ignore */ }
                    const cpu = await createSessionWithValidation(modelPath, sessionKeys[i], this.gpuDeviceName, this.dmlDeviceId, false, false, null, false, { cpuOnly: true });
                    readySession = cpu.session;
                    readyEp = cpu.ep;
                }
                this.sessions[sessionKeys[i]] = readySession;
                this.sessionEPs[sessionKeys[i]] = readyEp;
            } catch (loadErr) {
                // SiFiGAN 加载失败 → 回退默认 vocoder（vocoder_dml.onnx → vocoder.onnx）
                if (isSifigan) {
                    console.warn(`[OnnxSVSPipeline] SiFiGAN vocoder load failed, falling back to default vocoder: ${loadErr.message.substring(0, 80)}`);
                    // 关键修复：同步 vocoderType -> default，防止后续合成按 sifigan 模式处理
                    // 但实际 session 是 default vocoder（参见 _loadDefaultVocoderAsFallback 注释）
                    if (this.vocoderType === 'sifigan') {
                        console.warn('[OnnxSVSPipeline] Syncing vocoderType sifigan -> default after SiFiGAN load failure');
                        this.vocoderType = 'default';
                    }
                    const defVocFile = await this._resolveDefaultVocoderFile();
                    this._resolvedVocoderFile = defVocFile;
                    const defVocPath = this._getModelPath(defVocFile);
                    const { session, ep } = await createSessionWithValidation(defVocPath, sessionKeys[i], this.gpuDeviceName, this.dmlDeviceId, this.isFP16, this.useStaticShapes);
                    this.sessions[sessionKeys[i]] = session;
                    this.sessionEPs[sessionKeys[i]] = ep;
                    console.log(`[OnnxSVSPipeline] Default vocoder loaded as SiFiGAN fallback [${ep}]`);
                    loadedSessions.push(sessionKeys[i]);
                    _tick(modelFile);
                    return;
                }
                const fallbackPath = this._getNpuFallbackPath(modelFile);
                if (fallbackPath) {
                    console.warn(`[OnnxSVSPipeline] ${modelFile} NPU load failed, trying fallback: ${loadErr.message.substring(0, 80)}`);
                    const { session, ep } = await createSessionWithValidation(fallbackPath, sessionKeys[i], this.gpuDeviceName, this.dmlDeviceId, this.isFP16, false, sifiganDummy);
                    this.sessions[sessionKeys[i]] = session;
                    this.sessionEPs[sessionKeys[i]] = ep;
                    console.log(`[OnnxSVSPipeline] ${modelFile} loaded from fallback [${ep}]`);
                } else if (sessionKeys[i] === 'diffStep' && this.baseModelDir && this.modelDir !== this.baseModelDir) {
                    // W16A32 diff_step (fp16 subdir) 在 onnxruntime-node 1.27.0 上推理失败
                    // 回退到 baseModelDir（根目录）的 FP32 diff_step 模型
                    console.warn(`[OnnxSVSPipeline] diff_step load failed in ${this.modelDir}, trying FP32 from ${this.baseModelDir}: ${loadErr.message.substring(0, 80)}`);
                    const fp32Path = path.join(this.baseModelDir, modelFile);
                    let fp32Exists = false;
                    try { await fs.promises.access(fp32Path); fp32Exists = true; } catch (_) {}
                    if (!fp32Exists) throw loadErr;
                    // FP32 模型用 isFP16=false 创建 dummy 输入
                    const { session, ep } = await createSessionWithValidation(fp32Path, sessionKeys[i], this.gpuDeviceName, this.dmlDeviceId, false, this.useStaticShapes, sifiganDummy);
                    this.sessions[sessionKeys[i]] = session;
                    this.sessionEPs[sessionKeys[i]] = ep;
                    console.log(`[OnnxSVSPipeline] diff_step FP32 loaded from baseModelDir [${ep}] (W16A32 fallback)`);
                } else {
                    throw loadErr;
                }
            }
            loadedSessions.push(sessionKeys[i]);
            _tick(modelFile);
        };

        if (smallIndices.length > 0) {
            const t0 = performance.now();
            await Promise.all(smallIndices.map(i => loadOne(i)));
            console.log(`[OnnxSVSPipeline] ${smallIndices.length}  small model(s) loaded in parallel (${(performance.now() - t0).toFixed(0)}ms)`);
        }
        for (const i of largeIndices) {
            await loadOne(i);
        }
        return loadedSessions;
    }

    /**
     * 检查 vocoder ONNX 文件的 W16A32 标记及其 external data 引用。
     *
     * 背景：W16A32 vocoder（权重 FP16 / 激活 FP32；由 export_vocoder_w16a32_pt.py
     * 或 export_fp16_onnx_dynamo.py 的 phase 2 生成）体积约 495 MB，
     * 与"真 FP16 输入"模型按体积无法区分，但其 graph input `mel` 声明为 float32。
     * 判定依据是 graph 字节里是否出现 `w16a32` 标记：W16A32 图在 model metadata 中写了
     * `quantization = W16A32 (FP16 weights, FP32 activations)`。部署到 fp16 目录后
     * graph / external data 都叫 `vocoder_dml.onnx(.data)`，标记仍在 proto 字节里，
     * 因此不依赖 external data 的文件名。
     *
     * @param {string} modelPath vocoder .onnx 模型路径
     * @returns {{w16a32:boolean, dataFiles:string[]}} dataFiles 为 proto 中引用的
     *          external data 文件名（basename，去重）
     */
    _inspectVocoderModelFile(modelPath) {
        const result = { w16a32: false, dataFiles: [] };
        if (!modelPath) return result;
        try {
            const fs = require('node:fs');
            if (/w16a32/i.test(path.basename(modelPath))) result.w16a32 = true;
            const stat = fs.statSync(modelPath);
            // external-data 格式的 graph 文件通常 < 1 MB（权重在 .data 中）；
            // 16 MB 上限防御单文件打包模型，避免把 495MB 权重整体读进内存。
            if (stat.isFile() && stat.size <= 16 * 1024 * 1024) {
                const text = fs.readFileSync(modelPath).toString('latin1');
                if (/w16a32/i.test(text)) result.w16a32 = true;
                const matches = text.match(/[A-Za-z0-9_.\-]+\.onnx\.data/g);
                if (matches) result.dataFiles = [...new Set(matches)];
            }
        } catch (_) { /* 文件不可读时退化为无标记 */ }
        return result;
    }

    /**
     * 独立检测 vocoder 模型精度（与基础模型 isFP16 解耦）。
     *
     * vocoder 的精度判定优先级：
     *   - SiFiGAN: 按文件名（sifigan_vocoder_dml_fp16.onnx → FP16）
     *   - 默认 vocoder: 以会话 inputMetadata 声明的 mel 输入类型为唯一权威依据
     *     （WinMLSession 与 onnxruntime-node 均为数组形态 [{name,type,shape}]）
     *   - 元数据缺失但探测到 W16A32 标记：固定喂 float32（激活 FP32）
     *   - 最后才按文件大小阈值（含 proto 实际引用的 external .data）推断
     * 失败时回退到基础模型精度（this.isFP16）作为兜底。
     */
    async _detectVocoderPrecision(session, modelPath) {
        try {
            // inputMetadata 在 WinMLSession(ortBridge) 与 onnxruntime-node 原生会话上
            // 均为数组 [{name,type,shape}]；兼容历史对象形态 {name: meta}。
            const rawMeta = session.inputMetadata;
            const meta = Array.isArray(rawMeta)
                ? rawMeta
                : (rawMeta && typeof rawMeta === 'object' ? Object.values(rawMeta) : []);
            const inputNames = (Array.isArray(session.inputNames) && session.inputNames.length > 0)
                ? session.inputNames
                : meta.map(m => m && m.name).filter(Boolean);
            console.log(`[OnnxSVSPipeline] Vocoder inputs: [${inputNames.join(', ')}]`);

            // SiFiGAN has two inputs 'mel' and 'f0'; default vocoder only has 'mel'.
            // For precision detection we only inspect 'mel' type (works for both).
            const isSifigan = modelPath && this._isSifiganVocoder(path.basename(modelPath));

            // SiFiGAN 精度按文件名直接判断（与 _getSifiganDummyInputs 一致），避免文件大小阈值
            // 在 MLP 版本（33.7MB）等边界情况下误判 FP32 为 FP16。
            // - sifigan_vocoder_dml_fp16.onnx → FP16
            // - sifigan_vocoder_dml.onnx / sifigan_vocoder.onnx / sifigan_vocoder_dml_mlp.onnx → FP32
            if (isSifigan) {
                const vocFile = path.basename(modelPath);
                this.vocoderIsW16A32 = false;
                this.vocoderIsFP16 = vocFile === 'sifigan_vocoder_dml_fp16.onnx';
                console.log(`[OnnxSVSPipeline] SiFiGAN precision by filename: ${vocFile} -> vocoderIsFP16=${this.vocoderIsFP16}`);
                return;
            }

            // 默认 vocoder：以会话声明的 mel 输入类型为唯一权威依据。
            // W16A32 / fp16 权重模型体积（~495MB）与真 FP16 模型相同，但输入是 float32；
            // 旧实现把 inputMetadata 当对象按名索引（实为数组）导致恒为 undefined，
            // 误退回文件大小启发式，给 TRT-RTX 等严格 EP 喂 float16 而报
            // "Unexpected input data type. Actual float16, expected float"。
            const fileInfo = this._inspectVocoderModelFile(modelPath);
            this.vocoderIsW16A32 = fileInfo.w16a32;

            const melMeta = meta.find(m => m && m.name === 'mel') || (meta.length > 0 ? meta[0] : null);
            const melType = melMeta && typeof melMeta.type === 'string' ? melMeta.type : null;

            if (melType) {
                this.vocoderIsFP16 = melType === 'float16';
                const tag = fileInfo.w16a32 ? ' [W16A32: FP16 weights, FP32 activations]' : '';
                console.log(`[OnnxSVSPipeline] Vocoder input type: ${melType} (vocoderIsFP16=${this.vocoderIsFP16})${tag}`);
                return;
            }

            // 会话元数据不可用：W16A32 模型的 mel 输入固定为 float32，优先于文件大小启发式。
            if (fileInfo.w16a32) {
                this.vocoderIsFP16 = false;
                console.log('[OnnxSVSPipeline] Vocoder W16A32 marker detected (no input metadata) -> feed float32 (vocoderIsFP16=false)');
                return;
            }

            // inputMetadata unavailable — detect from model file size.
            // Default vocoder: FP16 ≈ 495 MB, FP32 ≈ 1004 MB → threshold 700 MB
            // 注意：external data 文件名以 proto 内 external_data.location 为准
            //（W16A32 部署时 graph 改名 vocoder_dml.onnx 但 data 仍叫 vocoder_w16a32.onnx.data）。
            const sizeThresholdMB = 700;
            if (modelPath) {
                try {
                    const fs = require('node:fs');
                    let totalBytes = fs.statSync(modelPath).size;
                    const dir = path.dirname(modelPath);
                    const dataCandidates = new Set(fileInfo.dataFiles);
                    dataCandidates.add(path.basename(modelPath) + '.data');
                    for (const dataName of dataCandidates) {
                        try { totalBytes += fs.statSync(path.join(dir, dataName)).size; } catch (_) {}
                    }
                    const totalSizeMB = totalBytes / (1024 * 1024);
                    this.vocoderIsFP16 = totalSizeMB < sizeThresholdMB;
                    console.log(`[OnnxSVSPipeline] Vocoder file size: ${totalSizeMB.toFixed(1)} MB (threshold=${sizeThresholdMB} MB) -> vocoderIsFP16=${this.vocoderIsFP16}`);
                    return;
                } catch (_) {}
            }

            // Last resort: probe with valid tensor shape [1, 500, 128]
            // For SiFiGAN, also feed 'f0' input (shape [1, seq, 1]) so session.run() does not fail on missing input.
            console.warn('[OnnxSVSPipeline] Probing vocoder with test inference...');
            const ort = getOrt();
            const PROBE_FRAMES = 500;
            const buildFeed = (melTensor) => {
                if (isSifigan) {
                    const f0Ctor = melTensor.type === 'float16' ? Uint16Array : Float32Array;
                    const f0Tensor = new ort.Tensor(melTensor.type, new f0Ctor(PROBE_FRAMES), [1, PROBE_FRAMES, 1]);
                    return { mel: melTensor, f0: f0Tensor };
                }
                return { mel: melTensor };
            };
            try {
                const t16 = new ort.Tensor('float16', new Uint16Array(PROBE_FRAMES * 128), [1, PROBE_FRAMES, 128]);
                await session.run(buildFeed(t16));
                this.vocoderIsFP16 = true;
                console.log('[OnnxSVSPipeline] Vocoder accepts float16 -> vocoderIsFP16=true');
                return;
            } catch (_) {}

            try {
                const t32 = new ort.Tensor('float32', new Float32Array(PROBE_FRAMES * 128), [1, PROBE_FRAMES, 128]);
                await session.run(buildFeed(t32));
                this.vocoderIsFP16 = false;
                console.log('[OnnxSVSPipeline] Vocoder accepts float32 -> vocoderIsFP16=false');
                return;
            } catch (_) {}

            console.warn('[OnnxSVSPipeline] All vocoder detection methods failed, defaulting to global precision');
            this.vocoderIsW16A32 = false;
            this.vocoderIsFP16 = this.isFP16;
        } catch (e) {
            console.warn('[OnnxSVSPipeline] Vocoder precision detection failed:', e.message);
            this.vocoderIsW16A32 = false;
            this.vocoderIsFP16 = this.isFP16;
        }
    }

    /**
     * 独立检测 diff_step 模型精度（与基础模型 isFP16 解耦）。
     *
     * 背景：W16A32 diff_step 模型（fp16 子目录）在 onnxruntime-node 1.27.0 上推理时报
     * "not enough space" 错误，需要回退到根目录的 FP32 模型。此时基础模型 isFP16（来自
     * preflow probe）为 true，但实际加载的 diff_step 是 FP32，需要独立检测以创建正确
     * 类型的张量。
     *
     * 读取 sessions.diffStep.inputMetadata 的 xt_input 类型来设置 diffStepIsFP16。
     * 失败时回退到基础模型精度（this.isFP16）作为兜底。
     *
     * 同时识别 QDIT 量化新模型签名（x/diffusion_step/x_mask bool）：
     * - diffStepIsQDIT = true（int8 新模型，pipeline 已按新签名适配）
     * - diffStepLegacyInt8Incompatible = true（int8 目录下检测到旧版模型：legacy 签名
     *   且 cond 维度 ≠ 1024，即旧 int8 的 512 维 cond，与管线 1024 维 cond 不匹配）。
     *   该标志由 svsWorker snapshot 转发到渲染进程，提示用户更新模型。
     */
    _detectDiffStepPrecision() {
        try {
            // diff_step 的真实静态 seq（模型 metadata 的 xt_input/x 第 1 维）。
            // 分段预算必须用它而不是写死 NPU_STATIC_SEQ_LEN：动态导出的 int8
            // 模型 seqDim 不是 2048，按 2048 规划窗口会把超长输入喂给引擎。
            this.diffStepSeqLen = null;
            const session = this.sessions.diffStep;
            if (!session) {
                this.diffStepIsFP16 = this.isFP16;
                this.diffStepIsQDIT = false;
                this.diffStepLegacyInt8Incompatible = false;
                this.diffStepStaticShapes = this.useStaticShapes;
                return;
            }
            const meta = session.inputMetadata || [];
            // inputMetadata 是数组：[{name, type, shape, ...}, ...]
            const has = (n) => meta.some(m => m && m.name === n);
            // QDIT 新模型：x / diffusion_step / x_mask(bool)
            this.diffStepIsQDIT = has('x') && has('diffusion_step') && has('x_mask');

            let dataInputType = null;
            for (const m of meta) {
                if (m.name === 'x' || m.name === 'xt_input') { dataInputType = m.type; break; }
            }
            if (dataInputType) {
                this.diffStepIsFP16 = dataInputType === 'float16';
                console.log(`[OnnxSVSPipeline] diff_step precision: ${dataInputType} (diffStepIsFP16=${this.diffStepIsFP16}, QDIT=${this.diffStepIsQDIT})`);
            } else {
                console.warn('[OnnxSVSPipeline] diff_step x/xt_input metadata not found, defaulting to global isFP16');
                this.diffStepIsFP16 = this.isFP16;
            }

            // 形状自适应：int8 / int8-npu 历史上 diff_step 都是静态 [1, NPU_STATIC_SEQ_LEN]
            // 模型（QDIT 量化版），但 int8 v2（W8A32）是动态导出。以模型签名
            // （xt_input / x 的第 1 维）为准，而不是以精度名称为准。
            // 只改 diffStepStaticShapes：基础模型（encoder/preflow/cond_emb）在同一个
            // 仓库里仍是静态 2048，动 useStaticShapes 会让它们收到未填充的短序列。
            if (this._modelPrecision === 'int8' || this._modelPrecision === 'int8-npu') {
                const dataMeta = meta.find(m => m && (m.name === 'x' || m.name === 'xt_input'));
                const seqDim = dataMeta && Array.isArray(dataMeta.shape) ? dataMeta.shape[1] : null;
                const modelIsStatic = typeof seqDim === 'number' && seqDim > 0;
                this.diffStepSeqLen = modelIsStatic ? seqDim : null;
                if (this.diffStepStaticShapes !== modelIsStatic) {
                    console.log(`[OnnxSVSPipeline] diff_step shape adaptation: seq_dim=${seqDim} -> diffStepStaticShapes=${modelIsStatic}, diffStepSeqLen=${this.diffStepSeqLen ?? 'dynamic'}`);
                    this.diffStepStaticShapes = modelIsStatic;
                }
            }

            // 旧 int8 模型检测：legacy 签名 + cond 维度 ≠ COND_DIM(1024)（旧 int8 为 512）。
            // 仅当精度为 int8 / int8-npu 时置不兼容标志，避免误伤 fp32/fp16 目录下的合法 legacy 模型。
            let legacyInt8 = false;
            let condDim = null;
            if (!this.diffStepIsQDIT && (this._modelPrecision === 'int8' || this._modelPrecision === 'int8-npu')) {
                for (const m of meta) {
                    if (m.name === 'cond' && Array.isArray(m.shape) && m.shape.length > 0) {
                        condDim = m.shape[m.shape.length - 1];
                        break;
                    }
                }
                legacyInt8 = typeof condDim === 'number' && condDim !== COND_DIM;
            }
            this.diffStepLegacyInt8Incompatible = legacyInt8;
            if (legacyInt8) {
                console.warn(`[OnnxSVSPipeline] diff_step legacy int8 model detected (cond=${condDim}, expected ${COND_DIM}) — INCOMPATIBLE, please update the model`);
            }
        } catch (e) {
            console.warn('[OnnxSVSPipeline] diff_step precision detection failed:', e.message);
            this.diffStepIsFP16 = this.isFP16;
            this.diffStepIsQDIT = false;
            this.diffStepLegacyInt8Incompatible = false;
        }
    }

    async _extractRefMelOnnx(refAudioWavBuffer) {
        return this._postprocessing.extractRefMelOnnx(this.sessions, refAudioWavBuffer, this.isFP16, this.useStaticShapes);
    }

    async _runEncoder(sequences, tokenCount, totalFrames, ptFrameCount = 0, promptSeq = this._currentPromptSeq) {
        return this._preprocessing.runEncoder(this.sessions, sequences, tokenCount, totalFrames, this.isFP16, ptFrameCount, this.useStaticShapes, this._pitchControlMode === 'score', promptSeq);
    }

    /**
     * 从 .sxssinger 的 MIDI/歌词/F0 标注构建 prompt token 序列，并把参考 mel
     * 裁到同一时间窗。无标注/无参考音频时返回 null，保持旧的 prompt cond=0 行为。
     */
    _buildPromptCond(options, ptMelData, ptFrameCount, f0Shift = 0) {
        return this._preprocessing.buildPromptSequence(
            options.refSingerData || null,
            options.refMidiNotes || null,
            options.refF0Data || null,
            ptMelData,
            ptFrameCount,
            { maxPromptFrames: options.maxPromptFrames, f0Shift }
        );
    }

    /**
     * 计算并缓存某个源分片所有 inference region 共用的参考分析数据。
     *
     * 背景：_splitLongRestRegions() 会把一个 fragment 拆成多个 region（长休止处），
     * 但它们共用同一个 refAudioWavBuffer / .sxssinger 标注。旧实现在每个 region
     * 都重跑：参考音频 F0 提取（RMVPE / 自相关）+ mel ONNX 提取 + 512-token prompt
     * 构建（G2P + F0 量化）。一首被切成十几个 region 的曲子，这部分开销被放大十几倍，
     * 是 prepare 阶段的主要耗时来源。
     *
     * bit-exact 保证：缓存项是"相同参数调用相同函数"的结果，不做任何近似；
     * prompt 甚至按 f0Shift 分桶存储，绝不复用不同 shift 的产物。
     *
     * @param {Object} fragOpts - 该源分片的 options（所有 region 共用同一对象）
     * @param {Map<number, Object>} sharedCache - 本次 synthesize 调用内的缓存
     * @param {number} sourceFragIdx - 源分片下标（缓存键）
     * @returns {Promise<Object>} {refMedian, refMedianPitch, ptMelData, ptFrameCount, promptByShift}
     */
    async _getSharedRegionRefData(fragOpts, sharedCache, sourceFragIdx) {
        let entry = sharedCache.get(sourceFragIdx);
        if (entry) return entry;
        entry = {
            refMedian: null,
            refMedianPitch: null,
            ptMelData: null,
            ptFrameCount: 0,
            // f0Shift -> {promptSeq, ptMelData, ptFrameCount}
            promptByShift: new Map(),
        };
        // 先占位：同一 fragment 的多个 region 顺序执行，占位可防止意外并发重复提取。
        sharedCache.set(sourceFragIdx, entry);

        const refAudioWavBuffer = fragOpts.refAudioWavBuffer || null;
        if (refAudioWavBuffer) {
            // --- 参考 F0 / 中位数（autoShift 用）---
            let refF0 = null;
            try {
                refF0 = await this._extractRefF0WithFallback(refAudioWavBuffer, fragOpts.refF0Extractor || null);
            } catch (e) {
                console.warn(`[MultiStream] Fragment ${sourceFragIdx} ref F0 extraction failed:`, e.message);
            }
            if (refF0 && refF0.length > 0) {
                const refNonZero = [];
                for (let i = 0; i < refF0.length; i++) {
                    if (refF0[i] > 0) refNonZero.push(refF0[i]);
                }
                if (refNonZero.length > 0) entry.refMedian = this._median(refNonZero);
            }
            if (entry.refMedian === null) {
                const refNotePitches = await this._extractRefNotePitchesAsync(refAudioWavBuffer);
                if (refNotePitches && refNotePitches.length > 0) {
                    entry.refMedianPitch = this._median(refNotePitches);
                }
            }

            // --- 参考 mel（ONNX，单次提取）---
            try {
                const melResult = await this._extractRefMelOnnx(refAudioWavBuffer);
                entry.ptMelData = melResult.data;
                entry.ptFrameCount = melResult.frames;
            } catch (_e) {
                try {
                    const melResult = await this._extractRefMelAsync(refAudioWavBuffer);
                    entry.ptMelData = melResult.data;
                    entry.ptFrameCount = melResult.frames;
                } catch (_) {}
            }
        }
        if (entry.refMedian === null && entry.refMedianPitch === null) {
            const refNotePitches = fragOpts.refNotePitches || fragOpts.refMidiNotes || null;
            if (refNotePitches && refNotePitches.length > 0) {
                entry.refMedianPitch = this._median(refNotePitches);
            }
        }
        return entry;
    }

    /** 按 f0Shift 分桶取 prompt；相同 shift 直接复用，保证与各 region 独立构建逐位一致。 */
    _getRegionPromptData(fragOpts, shared, f0Shift) {
        let p = shared.promptByShift.get(f0Shift);
        if (!p) {
            p = this._buildPromptCond(fragOpts, shared.ptMelData, shared.ptFrameCount, f0Shift);
            shared.promptByShift.set(f0Shift, p);
        }
        return p;
    }

    /** 序列长度钳制后同步裁剪 promptSeq，避免 cond 比 mel 长。 */
    _finalizePromptSeq(promptSeq, ptFrameCount) {
        if (!promptSeq || !(ptFrameCount > 0)) return null;
        return this._preprocessing.slicePromptSeq(promptSeq, ptFrameCount);
    }

    async _runDiffStep(xtInputData, tVal, condData, maskData, totalFramesWithPrompt) {
        return this._diffusion.runDiffStep(this.sessions, xtInputData, tVal, condData, maskData, totalFramesWithPrompt, this.diffStepIsFP16, this.diffStepStaticShapes);
    }

    /**
     * 计算"本次 vocoder 输入 mel 的首音符绝对拍"对应的载荷帧偏移。
     * 载荷（options.melPostprocess）锚在分片第一个音符；多段 / 多 region /
     * 单音符 padding 等 re-base 路径的 mel 都从这里换算回真实时间。
     */
    _melPostprocessFrameOffset(absFirstNoteBeat) {
        return computeMelFrameOffset(this._melPostprocessOptions, absFirstNoteBeat, SAMPLE_RATE / HOP_SIZE);
    }

    async _runVocoderChunked(melData, totalFrames, onChunkComplete = null, frameOffset = 0, melCtx = null) {
        // Vocoder is loaded via DML (dynamic shapes), never use static shape padding
        // SiFiGAN 双输入：传入 vocoderType、F0 序列、stats 缺失标志；default vocoder 仅用 mel
        melData = this._postprocessMel(melData, totalFrames, frameOffset, '[Vocoder]', melCtx);
        const chunkFrames = this._resolveVocoderChunkFrames();
        const overlapFramesOverride = this._resolveVocoderOverlapFrames();
        console.log(`[OnnxSVSPipeline] Vocoder EP: ${this.sessionEPs.vocoder || 'unknown'}, vocoderIsFP16=${this.vocoderIsFP16}, isFP16=${this.isFP16}, vocoderType=${this.vocoderType}, resolvedFile=${this._resolvedVocoderFile}`);
        if (!this.sessions.vocoder) {
            console.error('[OnnxSVSPipeline] CRITICAL: sessions.vocoder is missing! Vocoder inference will throw.');
        }

        // 一致性检测：vocoderType 与实际加载的 vocoder 文件必须匹配，否则 mel 处理模式
        // （sifigan 4× 上采样 + f0 输入 vs default 仅 mel）与 session 输入签名不匹配，
        // 会导致音质劣化 + 显存压力错误（sifigan 与 default 使用不同的常驻权重预算）。
        const expectedSifigan = this.vocoderType === 'sifigan';
        const actualIsSifigan = this._resolvedVocoderFile ? this._isSifiganVocoder(this._resolvedVocoderFile) : false;
        if (expectedSifigan !== actualIsSifigan) {
            console.warn(`[OnnxSVSPipeline] WARNING: vocoderType=${this.vocoderType} but loaded vocoder=${this._resolvedVocoderFile} (isSifigan=${actualIsSifigan}). This indicates a fallback occurred. Mel processing may be incorrect.`);
        }

        // 临时释放 diffStep session，让 vocoder 推理独占 GPU 显存。
        // 触发条件：DML 后端 + (用户开启 releaseDiffStepBeforeVocoder || 上一次 vocoder
        //   抛 isVramOOMError 设置的 _dynamicReleaseDiffStepNextSegment) + diffStep 当前已加载。
        // 不释放 vocoder（马上要用），不释放 encoders（体积小）。
        // WebNN 路径跳过（diffStep 在渲染进程，与主进程 vocoder 互不抢占显存）。
        const releasedDiffStep = this._maybeUnloadDiffStepBeforeVocoder();
        if (releasedDiffStep) {
            // session.release() 是同步 API，但 DML 后端 GPU 资源回收是异步的。
            // gpuDrainLong() 实际只让出一个事件循环轮次（setImmediate），不做墙钟等待，
            // 资源顺序由 session.release() 与 ORT 内部同步负责。
            console.log('[OnnxSVSPipeline] Waiting for DML to reclaim diffStep VRAM before vocoder...');
            const t0 = performance.now();
            await gpuDrainLong();
            console.log(`[OnnxSVSPipeline] DML drain complete (${(performance.now() - t0).toFixed(0)}ms), starting vocoder inference`);
        }

        const runVocoder = () => this._postprocessing.runVocoderChunked(
            this.sessions, melData, totalFrames, this.vocoderIsFP16 ?? this.isFP16, false,
            this.vocoderType, this._currentF0Hz, this.sifiganStatsMissing, onChunkComplete, chunkFrames, overlapFramesOverride,
            true // skipLoudnorm: final tonic applied once on assembled output
        );
        try {
            return await runVocoder();
        } catch (err) {
            // Dynamic OOM recovery: if this is the first OOM in this segment
            // and we did NOT already release diffStep, set the dynamic flag and
            // retry the segment with diffStep released first. After the retry
            // (success or another failure), the finally block clears the flag
            // so behavior reverts to the user setting for the next segment.
            if (isVramOOMError(err) && !releasedDiffStep && !_dynamicReleaseDiffStepNextSegment && this._isDiffStepReleaseEnabled()) {
                console.warn(`[OnnxSVSPipeline] Vocoder OOM caught, retrying segment with diffStep released first: ${err.message}`);
                _dynamicReleaseDiffStepNextSegment = true;
                // 标记 OOM：gpuDrainAdaptive 下次调用仅消费并清除该标志，
                // 不会延长等待时间（实现只做一次 setImmediate yield）。
                markGpuOom();
                // Declare outside try so the finally block can observe it.
                let releasedRetry = false;
                try {
                    releasedRetry = this._maybeUnloadDiffStepBeforeVocoder();
                    if (releasedRetry) {
                        console.log('[OnnxSVSPipeline] Waiting for DML to reclaim diffStep VRAM before vocoder retry...');
                        const r0 = performance.now();
                        await gpuDrainLong();
                        console.log(`[OnnxSVSPipeline] DML drain complete (${(performance.now() - r0).toFixed(0)}ms), starting vocoder retry`);
                    }
                    return await runVocoder();
                } finally {
                    if (releasedRetry) {
                        await this._reloadDiffStepAfterVocoder();
                    }
                    _dynamicReleaseDiffStepNextSegment = false;
                }
            }
            // 非 OOM：vendor EP（TensorRT-RTX）引擎级失败时降级重建会话并重试一次。
            try {
                return await this._retryVocoderOnFallbackEp(err, runVocoder);
            } catch (fallbackErr) {
                if (fallbackErr !== err) {
                    console.error(`[OnnxSVSPipeline] Vocoder fallback retry failed: ${fallbackErr.message}`);
                }
            }
            // Either not an OOM, or already retried: rethrow to caller.
            // If the retry above also threw, we reach here without clearing the
            // dynamic flag — clear it now so the next segment starts clean.
            _dynamicReleaseDiffStepNextSegment = false;
            throw err;
        } finally {
            // Vocoder 推理完成（或抛错）后立即重载 diffStep，保持 session 状态一致：
            // - 多 segment 合成的下一段需要 diffStep
            // - _recreateHeavySessionsAfterSynthesis 期望 diffStep 存在（否则会跳过 release）
            // - 用户关闭 releaseDmlVramAfterSynthesis 时，下次合成依赖 ensureAllModelsLoaded 检测缺失才重载
            //   会让用户感知到"下次合成变慢"，不如在这里主动重载
            if (releasedDiffStep) {
                await this._reloadDiffStepAfterVocoder();
            }
            // Always clear the dynamic flag at the end of a segment (success or
            // failure) so the next segment reverts to the user setting.
            _dynamicReleaseDiffStepNextSegment = false;
        }
    }

    /**
     * 分块流式路径专用：对 mel 片段运行 vocoder 推理。
     * 与 _runVocoderChunked 的区别：
     * 1. 不释放 diffStep（下一个 diffusion chunk 还需要它，释放/重载开销过大）
     * 2. 接受 f0Override 参数（每段 mel 对应不同的 F0 片段）
     * 3. 不做 vocoderType 一致性检测（已在主路径做过，片段路径重复检测浪费）
     */
    async _runVocoderChunkedForSegment(melData, segFrames, f0Override, onChunkComplete, frameOffset = 0, melCtx = null) {
        melData = this._postprocessMel(melData, segFrames, frameOffset, '[VocoderSeg]', melCtx);
        const chunkFrames = this._resolveVocoderChunkFrames();
        const overlapFramesOverride = this._resolveVocoderOverlapFrames();
        const runVocoder = () => this._postprocessing.runVocoderChunked(
            this.sessions, melData, segFrames, this.vocoderIsFP16 ?? this.isFP16, false,
            this.vocoderType, f0Override, this.sifiganStatsMissing, onChunkComplete, chunkFrames, overlapFramesOverride,
            true // skipLoudnorm: final gain applied once at pipeline output
        );
        try {
            return await runVocoder();
        } catch (err) {
            try {
                return await this._retryVocoderOnFallbackEp(err, runVocoder);
            } catch (fallbackErr) {
                if (fallbackErr !== err) {
                    console.error(`[OnnxSVSPipeline] Segment vocoder fallback retry failed: ${fallbackErr.message}`);
                }
                throw err;
            }
        }
    }

    /**
     * 带左邻上下文的 vocoder 片段推理（统一分块引擎的固定收尾动作）。
     *
     * 为什么必须带上下文：扩散分块提交的 mel 区间是首尾相接的，但每次单独调用
     * vocoder 时，其卷积/ISTFT 在序列首帧只能看到零填充 —— 于是每个接缝处出现
     * 40~80ms 的能量凹陷与频谱涂抹，正好落在分块边界上。把已提交的上文
     * [contextStart, melStart) 一并送进 vocoder、再把对应输出裁掉，接缝处就变成
     * 模型内部的连续推理，接缝伪影消失。
     *
     * @param {Float32Array} melBuf - 整个 region 的 mel（含已提交区）
     * @param {number} melStart - 本次要提交的起始帧（绝对）
     * @param {number} melEnd - 本次要提交的结束帧（绝对，开区间）
     * @param {number} contextStart - 上文起点（绝对）；通常 = 上一块的 chunkStart
     * @param {Float32Array|null} f0Buf - 与 melBuf 同帧轴的 F0（SiFiGAN 用）
     * @param {Function|null} onChunkComplete - 流式回调（偏移已换算到 melStart 基准）
     * @param {number} frameOffset - mel 第 0 帧对应的载荷帧（melPostprocess 对齐用）
     * @param {Object} melCtx - { fullMel, totalFrames, payloadBase, rightFinal }
     * @returns {Promise<Float32Array>} 仅 [melStart, melEnd) 的音频
     */
    async _runVocoderChunkedWithContext(melBuf, melStart, melEnd, contextStart, f0Buf, onChunkComplete, frameOffset, melCtx) {
        const ctxStart = Math.max(0, Math.min(contextStart | 0, melStart));
        const dropSamples = (melStart - ctxStart) * HOP_SIZE;
        const segFrames = melEnd - ctxStart;
        if (segFrames <= 0) return new Float32Array(0);

        const melData = new Float32Array(segFrames * MEL_DIM);
        melData.set(melBuf.subarray(ctxStart * MEL_DIM, melEnd * MEL_DIM));
        const f0 = f0Buf ? f0Buf.subarray(ctxStart, Math.min(melEnd, f0Buf.length)) : null;

        let skipped = 0;
        const wrappedOnChunk = onChunkComplete ? (info) => {
            let audio = info.audio;
            let cut = 0;
            if (skipped < dropSamples) {
                cut = Math.min(dropSamples - skipped, audio.length);
                skipped += cut;
                if (cut >= audio.length) return; // 整段都属于上文
                audio = audio.subarray(cut);
            }
            onChunkComplete({
                ...info,
                sampleOffset: info.sampleOffset + cut - dropSamples,
                sampleEnd: info.sampleOffset + cut - dropSamples + audio.length,
                audio,
            });
        } : null;

        const audio = await this._runVocoderChunkedForSegment(
            melData, segFrames, f0, wrappedOnChunk,
            (frameOffset || 0) + ctxStart,
            {
                fullMel: (melCtx && melCtx.fullMel) || melBuf,
                totalFrames: (melCtx && melCtx.totalFrames) || Math.round(melBuf.length / MEL_DIM),
                startFrame: ctxStart,
                payloadBase: (melCtx && melCtx.payloadBase) || 0,
                rightFinal: melCtx ? melCtx.rightFinal !== false : true,
            },
        );

        return dropSamples > 0 ? audio.subarray(Math.min(dropSamples, audio.length)) : audio;
    }

    /**
     * 应用分片编辑器传入的 Mel 频谱后处理（时频平滑 / 过渡频谱插值）。
     *
     * 调用点：所有 vocoder 入口（_runVocoderChunked / _runVocoderChunkedForSegment）。
     * frameOffset = 本次 mel 片段对应的载荷帧起点，由调用方用
     * _melPostprocessFrameOffset(首音符绝对拍) (+ chunk 相对帧) 算出，
     * 用于逐帧参数（σ、插值强度、过渡边界）的索引对齐。
     *
     * melCtx（可选）：{ fullMel, totalFrames, startFrame, payloadBase, rightFinal }
     * —— 完整 mel 上下文。提供时走 applyMelPostprocessWindow：时间轴模糊 / 过渡
     * 插值可以读取区间外的真实邻居帧（左侧总是上一 chunk 已提交的最终 mel；右侧
     * 仅在 rightFinal 时启用），使分块流式预览与整段导出逐位一致。
     * startFrame = 本次区间在完整 mel 中的起始帧；payloadBase = 完整 mel 第 0 帧
     * 对应的载荷帧索引（region/segment 首音符 ≠ 分片首音符时的偏移）。
     * 缺省按独立片段处理（镜像边界）。
     *
     * 未配置参数时原引用返回（零开销）；参数非法的形状只告警一次，不影响合成。
     *
     * @param {Float32Array} melData
     * @param {number} frames
     * @param {number} frameOffset
     * @param {string} tag 日志前缀
     * @param {{fullMel?:Float32Array, totalFrames?:number, rightFinal?:boolean}|null} [melCtx]
     * @returns {Float32Array}
     */
    _postprocessMel(melData, frames, frameOffset, tag, melCtx = null) {
        const opts = this._melPostprocessOptions;
        if (!opts || !melData || !(frames > 0)) return melData;
        const expected = frames * MEL_DIM;
        if (melData.length < expected) {
            if (!this._melPostprocessShapeWarned) {
                this._melPostprocessShapeWarned = true;
                console.warn(`${tag} mel postprocess skipped: mel length ${melData.length} < ${expected} (frames=${frames}, dim=${MEL_DIM})`);
            }
            return melData;
        }
        try {
            if (melCtx && melCtx.fullMel && (melCtx.totalFrames | 0) > 0 &&
                melCtx.fullMel.length >= melCtx.totalFrames * MEL_DIM) {
                const startFrame = Math.max(0, Math.min(melCtx.totalFrames - frames, Math.round(melCtx.startFrame) || 0));
                const processed = applyMelPostprocessWindow(
                    melCtx.fullMel,
                    melCtx.totalFrames,
                    MEL_DIM,
                    opts,
                    startFrame,
                    frames,
                    { left: true, right: melCtx.rightFinal !== false },
                    Math.round(melCtx.payloadBase) || 0,
                );
                if (processed) return processed;
                // 未启用任何处理（或上下文非法）→ 原样返回
                return melData;
            }
            const processed = applyMelPostprocess(
                melData.length === expected ? melData : melData.subarray(0, expected),
                frames,
                MEL_DIM,
                opts,
                Math.max(0, Math.round(frameOffset) || 0),
            );
            return processed;
        } catch (err) {
            if (!this._melPostprocessErrorLogged) {
                this._melPostprocessErrorLogged = true;
                console.warn(`${tag} mel postprocess failed, falling back to raw mel: ${err && err.message}`);
            }
            return melData;
        }
    }

    /**
     * vendor EP（TensorRT-RTX）引擎级失败后的 vocoder 降级重试。
     *
     * 这类失败（见 ortBridge.isTrtEngineFailure）在同一个 session 上重试必然重复：
     *   - setInputShape 失败：动态输入长度不在引擎 profile 内
     *   - execution context enqueue failed：执行上下文已损坏/不接受该形状
     * 处理：把该模型加入运行期黑名单 → 释放会话 → 用 DML/CPU 重建 → 用同一份 mel 重试一次。
     * 不适用于 OOM / device removed（走各自的恢复路径），因此判定收紧到 vendor EP 专属错误。
     *
     * @param {Error} err - 原始错误
     * @param {Function} runVocoder - 重新执行一次 vocoder 推理（内部读 this.sessions，因此能用到新会话）
     * @returns {Promise<Float32Array>} 重试成功的音频
     * @throws {Error} 不满足降级条件时抛出原始 err
     */
    async _retryVocoderOnFallbackEp(err, runVocoder) {
        const currentEp = String(this.sessionEPs.vocoder || '');
        if (!currentEp.startsWith('winml:')) throw err;
        const { isTrtEngineFailure } = require('../winml/ortBridge');
        if (!isTrtEngineFailure(err.message || '')) throw err;

        console.warn(`[OnnxSVSPipeline] Vocoder vendor-EP failure (${currentEp}): ${String(err.message || '').split('\n')[0].slice(0, 160)}`);
        const { reportRuntimeFailure } = require('../winml/winmlProvider');
        reportRuntimeFailure(this._resolvedVocoderFile || 'vocoder_dml.onnx', err.message);

        this.unloadModel('vocoder');
        const reloaded = await this.loadModel('vocoder', { runValidation: false });
        if (!reloaded || !reloaded.success) {
            throw new Error(`vocoder reload after vendor-EP failure failed: ${(reloaded && reloaded.error) || 'unknown error'}`);
        }
        console.log(`[OnnxSVSPipeline] Vocoder rebuilt [${this.sessionEPs.vocoder}], retrying inference`);
        return await runVocoder();
    }

    /**
     * 在 vocoder 推理前临时释放 diffStep session（仅 DML 后端 + 用户开启时）。
     * 目的：腾出 diffStep 模型权重 + diffusion 32 步激活工作区（合计 ~3-4GB）的显存，
     * 避免 vocoder 推理时显存叠加触发 DXGI_ERROR_DEVICE_REMOVED (0x887A0006) / TDR。
     *
     * 仅当用户设置 releaseDiffStepBeforeVocoder === true 时允许释放。
     * OOM 重试标志只决定是否立即重试，不得绕过用户关闭的设置。
     *
     * @returns {boolean} true 表示已释放（调用方需在 vocoder 完成后调用 _reloadDiffStepAfterVocoder）
     */
    _isDiffStepReleaseEnabled() {
        try {
            const { loadSettings } = require('../../main/settings');
            return loadSettings().releaseDiffStepBeforeVocoder === true;
        } catch (_) {
            return false;
        }
    }

    _maybeUnloadDiffStepBeforeVocoder() {
        if (this.useWebNN) {
            console.log('[OnnxSVSPipeline] _maybeUnloadDiffStepBeforeVocoder: skip (useWebNN=true)');
            return false; // WebNN: diffStep 在渲染进程，无需释放
        }
        if (!this.sessions.diffStep) {
            console.log('[OnnxSVSPipeline] _maybeUnloadDiffStepBeforeVocoder: skip (sessions.diffStep missing)');
            return false; // 已释放或未加载，跳过
        }
        if (this.sessionEPs.diffStep !== 'dml') {
            console.log(`[OnnxSVSPipeline] _maybeUnloadDiffStepBeforeVocoder: skip (EP=${this.sessionEPs.diffStep}, not 'dml')`);
            return false; // CPU 后端无需释放
        }

        // The user setting is authoritative, including the OOM retry path.
        if (!this._isDiffStepReleaseEnabled()) {
            console.log('[OnnxSVSPipeline] _maybeUnloadDiffStepBeforeVocoder: skip (disabled by user)');
            return false;
        }
        if (_dynamicReleaseDiffStepNextSegment) {
            console.log('[OnnxSVSPipeline] _maybeUnloadDiffStepBeforeVocoder: OOM retry release');
        }

        console.log('[OnnxSVSPipeline] Temporarily releasing diffStep session before vocoder inference to free VRAM...');
        try {
            if (typeof this.sessions.diffStep.release === 'function') {
                this.sessions.diffStep.release();
            }
        } catch (e) {
            console.warn('[OnnxSVSPipeline] Failed to release diffStep before vocoder:', e.message);
        }
        delete this.sessions.diffStep;
        delete this.sessionEPs.diffStep;
        return true;
    }

    /**
     * Vocoder 推理后重载 diffStep session。
     * 失败时不抛错（避免覆盖 vocoder 的成功结果），仅记录错误；
     * 下次合成时 ensureAllModelsLoaded 会检测缺失并尝试重载。
     */
    async _reloadDiffStepAfterVocoder() {
        if (this.sessions.diffStep) return; // 已重载或并发已加载
        console.log('[OnnxSVSPipeline] Reloading diffStep session after vocoder inference...');
        try {
            const result = await this.loadModel('diffStep', { runValidation: false });
            if (result.success) {
                console.log(`[OnnxSVSPipeline] diffStep reloaded [${result.ep || 'unknown'}]`);
            } else {
                console.error('[OnnxSVSPipeline] Failed to reload diffStep after vocoder:', result.error);
            }
        } catch (e) {
            console.error('[OnnxSVSPipeline] Exception reloading diffStep after vocoder:', e.message);
        }
    }

    /**
     * 依据当前设置（vocoderChunkMode: smart/manual）解析生效的 vocoder 分片帧数。
     * - smart: 复用启动时基于显存计算并缓存的值（不触发新的 GPU 探测）
     * - manual: 使用用户手动指定的帧数（clamp 到 [256, 2048]）
     *
     * vocoderType='sifigan' 时返回的 user-visible 帧数不再除以上采样倍率。
     * SiFiGAN 模型体积远小于 default vocoder（fp16: 23MB vs 519MB），
     * 虽有 4× mel 上采样但整体资源占用更低，因此可用更长的分片。
     * postprocessing.runVocoderChunked 内部会乘回 4 得到实际 mel 帧数。
     */
    _resolveVocoderChunkFrames() {
        try {
            const { loadSettings } = require('../../main/settings');
            const settings = loadSettings();
            // 传入当前模型精度 + vocoderType，smart 模式下按 vocoderType 使用独立的常驻权重与分档表
            return getEffectiveVocoderChunkFrames(settings.vocoderChunkMode, settings.vocoderChunkFrames, this._modelPrecision, this.vocoderType);
        } catch (_e) {
            return 0; // 0 → 回退到 VOCODER_CHUNK_FRAMES 默认值
        }
    }

    /**
     * 读取用户配置的 vocoder 分块重叠帧数（settings.vocoderOverlapFrames，默认 32，范围 8-96）。
     * 返回 0 表示回退到 VOCODER_OVERLAP_FRAMES 常量（32），由 runVocoderChunked 内部处理。
     * 在测试环境（无 Electron settings）下返回 0，保持与既有测试一致的默认行为。
     * @returns {number}
     */
    _resolveVocoderOverlapFrames() {
        try {
            const { loadSettings } = require('../../main/settings');
            const settings = loadSettings();
            const v = settings.vocoderOverlapFrames;
            return (Number.isFinite(v) && v >= 8 && v <= 96) ? Math.floor(v) : 0;
        } catch (_e) {
            return 0;
        }
    }

    /**
     * NPU 静态形状模型（int8/int8-npu）逐段长度钳制。
     * 模型输入维度固定为 NPU_STATIC_SEQ_LEN，要求 ptFrameCount + totalFrames <= 2048，
     * 否则 encoder/diffstep 拼接溢出（RangeError: offset is out of bounds）或张量 size 不匹配
     * （Tensor's size(2048) does not match data length(N)）。
     * 策略：先截断 ref prompt（保留要合成的目标音频），再把 target 截到 2048 - ptFrameCount。
     * @param {Object} sequences - { f0Ids, mel2token }（会被原位截断）
     * @param {number} ptFrameCount ref prompt 帧数（可能被截短）
     * @param {Float32Array|null} ptMelData ref prompt mel（可能被截短）
     * @param {number} totalFrames 目标帧数（会被截短）
     * @param {string} tag 日志前缀
     * @returns {{totalFrames:number, ptFrameCount:number, ptMelData:Float32Array|null}}
     */
    _staticSeqBudget() {
        const real = Number(this.diffStepSeqLen);
        if (Number.isFinite(real) && real > 0) return Math.min(real, NPU_STATIC_SEQ_LEN);
        return NPU_STATIC_SEQ_LEN;
    }

    _clampStaticShapeFrames(sequences, ptFrameCount, ptMelData, totalFrames, tag = '', budget = NPU_STATIC_SEQ_LEN) {
        const minTarget = 50; // 至少保留 50 帧目标，避免全空
        if (ptFrameCount > budget - minTarget) {
            const newPt = Math.max(0, budget - minTarget);
            if (ptMelData && ptMelData.length > newPt * MEL_DIM) {
                console.warn(`${tag} NPU prompt limit: ${ptFrameCount} -> ${newPt}, trimming ref`);
                ptMelData = ptMelData.subarray(0, newPt * MEL_DIM);
                ptFrameCount = newPt;
            }
        }
        const maxFrames = budget - ptFrameCount;
        if (totalFrames > maxFrames) {
            console.warn(`${tag} NPU frame limit: ${totalFrames} > ${maxFrames}, truncating`);
            sequences.f0Ids = sequences.f0Ids.subarray(0, maxFrames);
            sequences.mel2token = sequences.mel2token.subarray(0, maxFrames);
            totalFrames = maxFrames;
        }
        return { totalFrames, ptFrameCount, ptMelData };
    }

    /**
     * diff_step 序列长度硬性兜底（模型容量限制，非 bug 缓解）。
     *
     * diff_step_dml.onnx（2026-09-26 起）将 RoPE 位置表烘焙为 [1,8192,64]
     * 权重初始化器（rope_cos_table/rope_sin_table），seq > 8192 时 Slice 只能
     * 取到 8192 行，与注意力 [1,seq,·,64] 广播失败 → ORT 硬错误。此钳制把
     * 超长输入优雅截断。对所有 EP 生效（历史上 2047 上限是 TRT-RTX Myelin
     * fp32 位置 MatMul 量化 bug 的缓解措施，已随 rope 表烘焙修复移除；
     * 根因与修复详见 shared/constants.js 与 scripts/make_diff_step_rope_table.py）。
     *
     * 策略：优先截短 ref prompt，保持目标乐句整段连续去噪（不引入任何拼接
     * 边界）。只有当目标帧本身已超过上限（>163.8s @50fps）时才截断目标。
     *
     * @returns {{totalFrames:number, ptFrameCount:number, ptMelData:Float32Array|null}}
     */
    _clampDiffStepMaxFrames(sequences, ptFrameCount, ptMelData, totalFrames, tag = '') {
        const MAX_SEQ = DIFF_STEP_MAX_SEQ_LEN;
        if (process.env.SXS_DIAG_NO_TRTCLAMP === '1') return { totalFrames, ptFrameCount, ptMelData };
        if (ptFrameCount + totalFrames <= MAX_SEQ) return { totalFrames, ptFrameCount, ptMelData };

        // 1) 先截 prompt：保留全部目标帧，参考 mel 缩短到 MAX_SEQ-totalFrames。
        const ptBudget = MAX_SEQ - totalFrames;
        if (ptBudget >= 0 && ptFrameCount > ptBudget) {
            const newPt = Math.max(0, ptBudget);
            if (ptMelData && ptMelData.length > newPt * MEL_DIM) {
                console.warn(`${tag} diff_step seq limit: prompt ${ptFrameCount} -> ${newPt} frames (keep ${totalFrames} target frames contiguous, seq<=${MAX_SEQ})`);
                ptMelData = newPt > 0 ? ptMelData.subarray(0, newPt * MEL_DIM) : null;
                ptFrameCount = newPt;
            }
        }

        // 2) 目标帧本身已超上限（极长片段，>163.8s）：只能截断目标（此时应配合
        //    分块/分段路径；此处仅作硬保护，防止 ORT 广播错误中断合成）。
        if (totalFrames > MAX_SEQ) {
            console.warn(`${tag} diff_step seq limit: target ${totalFrames} > ${MAX_SEQ}, truncating target (consider chunked synthesis)`);
            sequences.f0Ids = sequences.f0Ids.subarray(0, MAX_SEQ);
            sequences.mel2token = sequences.mel2token.subarray(0, MAX_SEQ);
            totalFrames = MAX_SEQ;
            if (ptFrameCount > 0) {
                ptMelData = ptMelData ? ptMelData.subarray(0, 0) : null;
                ptFrameCount = 0;
            }
        }
        return { totalFrames, ptFrameCount, ptMelData };
    }

    /**
     * INT8 静态形状（useStaticShapes）模型专用：长片段分段合成。
     *
     * 静态形状模型的 encoder（noteText/Pitch/Type/f0/preflow/condEmb）与 diffstep
     * 输入维度全部固定为 NPU_STATIC_SEQ_LEN=2048。当目标帧数 + prompt 帧数超过 2048 时，
     * encoder 单次前向只能产出前 2048 帧的有效 cond，其余帧为 pad 零 → 下游 diffstep/vocoder
     * 得到不完整的 mel，表现为"杂音/静音"。此前通过 _clampStaticShapeFrames 直接把长片段
     * 截断到 2048-ptFrameCount 帧，导致长片段内容被丢弃。
     *
     * 本方法将目标帧按 (NPU_STATIC_SEQ_LEN - ptFrameCount) 切段，对每一段独立执行
     * encoder（按 mel2token 切片对应 token 区间，重新编号）→ diffstep，逐段拼接出
     * 完整的 mel 输出。vocoder 在调用方对整段拼接后的 mel 一次执行。
     *
     * @param {Object} sequences - 完整序列 { noteTextSeq, notePitchSeq, noteTypeSeq, f0Ids, mel2token, ... }
     * @param {number} totalFrames - 目标帧数（不含 prompt）
     * @param {Float32Array} ptMelData - prompt mel
     * @param {number} ptFrameCount - prompt 帧数
     * @param {number} totalSteps
     * @param {number} cfgStrength
     * @param {number} cfgRescale
     * @param {Function} onProgress
     * @param {number} progressStart
     * @param {number} progressRange
     * @param {AbortSignal} abortSignal
     * @param {string} tag - 日志前缀
     * @returns {Promise<Float32Array|null>} 完整 mel（totalFrames*MEL_DIM）；若无需分段返回 null
     */
    async _synthesizeStaticShapeSegments(sequences, totalFrames, ptMelData, ptFrameCount, totalSteps, cfgStrength, cfgRescale, onProgress, progressStart, progressRange, abortSignal = null, tag = '') {
        // 每窗口(段)目标帧上限：prompt(每窗口复用) + 目标帧 <= 模型真实静态 seq。
        // 不能写死 NPU_STATIC_SEQ_LEN：动态导出的 int8 模型 seq 更小，按 2048 规划
        // 会把超长输入喂给引擎（TRT enqueue failed / DML 输出 NaN）。
        const budget = this._staticSeqBudget();
        let winCap = budget - ptFrameCount;
        if (winCap <= 0) {
            throw new Error(`${tag} static-shape chunking failed: no room for target (ptFrameCount=${ptFrameCount} >= budget=${budget})`);
        }
        if (winCap < 50) {
            console.warn(`${tag} static-shape winCap(${winCap}) < 50, clamping prompt for segmentation`);
            const clamped = this._clampStaticShapeFrames(sequences, ptFrameCount, ptMelData, totalFrames, tag, budget);
            ptFrameCount = clamped.ptFrameCount;
            ptMelData = clamped.ptMelData;
            // 钳制改变了 ptFrameCount，窗口容量必须重算；否则会继续用旧的 winCap
            // 规划窗口，overlap/advance 也可能退化成 1 帧/窗（上千个窗口）。
            winCap = budget - ptFrameCount;
            if (winCap <= 0) {
                throw new Error(`${tag} static-shape chunking failed after prompt clamp (ptFrameCount=${ptFrameCount} >= budget=${budget})`);
            }
        }
        if (totalFrames <= winCap) return null; // 单窗口即可容纳，回退到常规整段路径

        // prompt 可能被上面的钳制缩短；所有窗口共用同一份裁剪后的 prompt。
        const promptSeq = this._finalizePromptSeq(this._currentPromptSeq, ptFrameCount);

        // 相邻窗口之间的重叠帧数（与 diffstep chunk 路径一致，用于共享噪声 + WSOLA
        // 交叉淡入淡出消除边界不连贯）。默认 50 帧（1s @50Hz），上限为窗口的 1/4。
        const requestedOverlap = Math.floor(
            (this._currentDiffStepChunkOpts && this._currentDiffStepChunkOpts.overlapFrames) || 50
        );
        const plan = planStaticWindows(
            totalFrames, ptFrameCount, budget, requestedOverlap,
            this._buildChunkPlanCtx(sequences)
        );
        if (plan.error) {
            throw new Error(`${tag} static-shape window planning failed: ${plan.error} (budget=${budget}, ptFrameCount=${ptFrameCount})`);
        }
        const overlap = plan.overlap;
        const wins = plan.windows;
        const numSegs = wins.length;
        console.log(`${tag} Static-shape segmented synthesis: totalFrames=${totalFrames}, ptFrameCount=${ptFrameCount}, budget=${budget}, winCap=${winCap}, overlap=${overlap}, segments=${numSegs}`);

        const melOut = new Float32Array(totalFrames * MEL_DIM);
        const mel2tokenFull = sequences.mel2token;
        const noteTextSeq = sequences.noteTextSeq;
        const notePitchSeq = sequences.notePitchSeq;
        const noteTypeSeq = sequences.noteTypeSeq;
        const f0IdsFull = sequences.f0Ids;
        const samplerName = this._currentSamplerName || DEFAULT_SOLVER;
        const cfgScheduleOpts = this._currentCfgScheduleOpts || null;
        const dynamicThresholdOpts = this._currentDynamicThresholdOpts || null;
        const perSeg = (progressRange || 0) / numSegs;

        // 单一全局噪声场：所有窗口从同一个噪声张量切片取噪 → 相邻窗口的重叠区共享
        // 相同的初始噪声，再由 WSOLA 交叉淡化拼合，从根本上保证长片段拼接连贯（否则各窗口
        // 独立取噪会在边界产生相位不连续 → DML vocoder 放大为可听杂音）。
        // randomNoise 返回 { data: Float32Array, dims }，切片取 .data
        const noiseFull = this.randomNoise(totalFrames, MEL_DIM);

        for (let w = 0; w < numSegs; w++) {
            throwIfCancelled(abortSignal);
            // 上一窗口已产出非有限值时立即中止：换窗口不会换掉那个坏引擎，
            // 继续跑只会把 NaN 一窗窗拼进 melOut，最后在 vocoder 才报错。
            if (this._diffusion.isDiffStepBlacklisted()) {
                const err = new Error(
                    `${tag} static-shape segmented synthesis aborted before segment ${w + 1}/${numSegs}: `
                    + 'diff_step produced non-finite output in an earlier window'
                );
                err.code = 'DIFFUSION_STEP_NAN';
                err.windowIndex = w;
                throw err;
            }
            const { segStart, segEnd, segFrames } = wins[w];

            // 该窗口覆盖的 token 区间（mel2token 为 [0, tokenCount-1] 的绝对 token 下标）
            const tokenLo = Math.max(0, mel2tokenFull[segStart] | 0);
            const tokenHi = Math.max(tokenLo, (mel2tokenFull[segEnd - 1] | 0));
            const subTokenCount = tokenHi - tokenLo + 1;

            const subSequences = {
                noteTextSeq: noteTextSeq.subarray(tokenLo, tokenLo + subTokenCount),
                notePitchSeq: notePitchSeq.subarray(tokenLo, tokenLo + subTokenCount),
                noteTypeSeq: noteTypeSeq.subarray(tokenLo, tokenLo + subTokenCount),
                f0Ids: f0IdsFull.subarray(segStart, segEnd),
                mel2token: Int32Array.from(mel2tokenFull.subarray(segStart, segEnd), (v) => (v | 0) - tokenLo),
                tokenCount: subTokenCount,
            };

            // 窗口内 encoder：只对该窗口 token/帧范围编码，输出该窗口 cond（含复用的 prompt 头）
            const segCond = await this._runEncoder(subSequences, subTokenCount, segFrames, ptFrameCount, promptSeq);
            await gpuDrainAdaptive();

            // 从全局噪声场提取本窗口噪声（复制），保持与相邻窗口重叠区一致
            const chunkNoise = new Float32Array(segFrames * MEL_DIM);
            chunkNoise.set(noiseFull.data.subarray(segStart * MEL_DIM, segEnd * MEL_DIM));
            const subXt = { data: chunkNoise, dims: [1, segFrames, MEL_DIM] };

            this._diffusion.setDiffStepEp(this.sessionEPs.diffStep || null);
            this._diffusion.setDiffStepPrecision(this._modelPrecision || 'fp32');
            this._diffusion.setQDriftEnabled(this._currentQDriftEnabled === true);
            const segDiagTag = `[Seg ${w + 1}/${numSegs}] `;
            await this._diffusion.runDiffusionLoop(
                this.sessions, subXt, segFrames, ptMelData, ptFrameCount, segCond,
                totalSteps, cfgStrength, cfgRescale, this.diffStepIsFP16,
                onProgress, progressStart + w * perSeg, perSeg, this.diffStepStaticShapes,
                samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal,
                false, 90, segDiagTag
            );

            // 扩散输出非有限值：继续拼下去只会把 NaN 送进 vocoder（最终报
            // "Vocoder input mel is non-finite"）。这里立即失败并带上窗口信息，
            // 让用户/日志能定位到具体窗口，而不是拿到一段静音或爆音。
            const stats = this._diffusion.lastXtStats;
            if (stats && stats.invalid > 0) {
                const err = new Error(
                    `${tag} static-shape segment ${w + 1}/${numSegs} produced non-finite mel ` +
                    `(${formatXtStats(stats)}, ptFrameCount=${ptFrameCount}, budget=${budget})`
                );
                err.code = 'STATIC_SEGMENT_NAN';
                err.windowIndex = w;
                err.stats = stats;
                throw err;
            }

            // 提交到 melOut：首窗口整段 memcpy，后续窗口对重叠区做 WSOLA 交叉淡入淡出。
            if (w === 0) {
                melOut.set(subXt.data, 0);
            } else {
                const realOv = Math.min(overlap, segFrames);
                if (realOv > 0) {
                    const prevTailMel = melOut.subarray(segStart * MEL_DIM, (segStart + realOv) * MEL_DIM);
                    const currHeadMel = subXt.data.subarray(0, realOv * MEL_DIM);
                    // 静态形状窗口受 2048 预算限制，必须保留重叠；这里只做无位移
                    // Hann 混合（不做 WSOLA 对齐搜索，避免 ±240ms 的局部时间伸缩）。
                    const xf = hannCrossfadeMel(prevTailMel, currHeadMel, realOv, MEL_DIM);
                    melOut.set(xf, segStart * MEL_DIM);
                }
                // 非重叠区 memcpy
                const nonOvLen = (segFrames - realOv) * MEL_DIM;
                if (nonOvLen > 0) {
                    melOut.set(subXt.data.subarray(realOv * MEL_DIM, realOv * MEL_DIM + nonOvLen), (segStart + realOv) * MEL_DIM);
                }
            }
            await gpuDrainAdaptive();
        }

        console.log(`${tag} Static-shape segmented synthesis complete: ${numSegs} segments, ${totalFrames} frames`);
        return melOut;
    }

    /**
     * 从 notesToSequences 的产物提取分块边界候选（chunkPlan 的输入）。
     * 缺失时返回 null → 规划器退化为固定步长（不影响正确性，只是边界不吸附）。
     */
    _buildChunkPlanCtx(sequences) {
        if (!sequences) return null;
        const hasAny = (sequences.phraseOnsetFrames && sequences.phraseOnsetFrames.length)
            || (sequences.noteOnsetFrames && sequences.noteOnsetFrames.length)
            || (sequences.tokenStarts && sequences.tokenStarts.length);
        if (!hasAny) return null;
        return {
            phraseOnsetFrames: sequences.phraseOnsetFrames || null,
            noteOnsetFrames: sequences.noteOnsetFrames || null,
            tokenStarts: sequences.tokenStarts || null,
            mel2token: sequences.mel2token || null,
            restRanges: sequences.restRanges || null,
        };
    }

    async _runDiffusionLoop(xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, onProgress, progressStart, progressRange, onChunkMel = null, abortSignal = null) {
        throwIfCancelled(abortSignal);
        // Q-Drift 的校正因子是按 EP 实测的：把当前 diffStep 的 EP 交给采样器做合约校验
        this._diffusion.setDiffStepEp(this.sessionEPs.diffStep || null);
        this._diffusion.setDiffStepPrecision(this._modelPrecision || 'fp32');
        this._diffusion.setQDriftEnabled(this._currentQDriftEnabled === true);
        const samplerName = this._currentSamplerName || DEFAULT_SOLVER;
        // Task 15: pass per-frame F0 curve to chunked diffusion for F0-aware
        // boundary selection. Set by _synthesizeSegment / synthesizeMultiStreaming
        // / _synthesizeImpl from sequences.f0Hz. null = no F0 info → fallback.
        const pitchCurveF0 = this._currentPitchCurveF0 || null;
        // Task 11: CFG schedule opts (set by synthesize / synthesizeMultiStreaming)
        const cfgScheduleOpts = this._currentCfgScheduleOpts || null;
        const dynamicThresholdOpts = this._currentDynamicThresholdOpts || null;
        const _suppressChunkLog = !!this._suppressChunkDiffLog;
        if (!_suppressChunkLog) {
            console.log(`[OnnxSVSPipeline] Diffusion start: totalFrames=${totalFrames}, ptFrameCount=${ptFrameCount}, totalSteps=${totalSteps}, sampler=${samplerName}, isFP16=${this.isFP16}, diffStepIsFP16=${this.diffStepIsFP16}, ep=${this.sessionEPs.diffStep || 'unknown'}`);
            console.log(`[OnnxSVSPipeline] Session diffStep: type=${this.sessions.diffStep?.constructor?.name}, ep=${this.sessionEPs.diffStep}`);
        }
        // 分块扩散推理（导出 / 预览 / 流式共用同一套规划器；静态形状路径跳过）
        const chunkOpts = this._currentDiffStepChunkOpts;
        // 与 _planChunks 的 safeChunk = Math.max(50, chunkFrames) 保持一致，
        // 避免进入 runDiffusionLoopChunked 后 _planChunks 返回 null 再回退。
        const _safeChunk = Math.max(50, Math.floor(chunkOpts?.chunkFrames || 0));
        const planCtx = this._currentChunkPlanCtx || null;
        if (chunkOpts && chunkOpts.enabled && !this.useStaticShapes && chunkOpts.chunkFrames > 0 && totalFrames > _safeChunk) {
            if (!_suppressChunkLog) console.log(`[OnnxSVSPipeline] Using chunked diffusion: chunkFrames=${chunkOpts.chunkFrames}, contextFrames=${chunkOpts.overlapFrames}, streaming=${!!onChunkMel}`);
            return this._diffusion.runDiffusionLoopChunked(
                this.sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond,
                totalSteps, cfgStrength, cfgRescale, this.diffStepIsFP16,
                onProgress, progressStart, progressRange, this.diffStepStaticShapes,
                chunkOpts.chunkFrames, chunkOpts.overlapFrames, onChunkMel,
                samplerName, pitchCurveF0, cfgScheduleOpts, dynamicThresholdOpts,
                abortSignal, planCtx,
                { firstChunkFrames: chunkOpts.firstChunkFrames, contextMaxFrames: chunkOpts.contextMaxFrames }
            );
        }
        return this._diffusion.runDiffusionLoop(this.sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, this.diffStepIsFP16, onProgress, progressStart, progressRange, this.diffStepStaticShapes, samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, _suppressChunkLog);
    }

    async _synthesizeSegment(segmentNotes, bpm, f0Envelope, pitchCurveF0, f0Shift, ptMelData, ptFrameCount, totalSteps, cfgStrength, cfgRescale, npuDiffBatchSize, npuVocoderBatchSize, onProgress, progressStart, progressRange, onChunkAudio = null, segStartBeat = 0, abortSignal = null, melCacheKey = null) {
        throwIfCancelled(abortSignal);
        // 多 segment 路径：segmentNotes.start 是相对 segStart，需要传 segStartBeat
        // 让 notesToSequences 正确索引绝对时间的 pitchCurveF0，否则 f0 错位 → 电流声。
        const pitchCurveOffsetSec = (segStartBeat / bpm) * 60;
        const sequences = this.notesToSequences(segmentNotes, bpm, f0Envelope, pitchCurveF0, f0Shift, pitchCurveOffsetSec);
        // 分块边界候选（乐句/音符/音素起点）—— 供统一规划器吸附
        this._currentChunkPlanCtx = this._buildChunkPlanCtx(sequences);
        let totalFrames = sequences.f0Ids.length;
        const tokenCount = sequences.tokenCount;

        if (totalFrames === 0) {
            return { audio: [], frames: 0 };
        }

        if (totalFrames > MAX_SAFE_FRAMES) {
            console.warn(`[OnnxSVSPipeline] Segment frame count ${totalFrames} exceeds safe limit ${MAX_SAFE_FRAMES}, truncating`);
            sequences.f0Ids = sequences.f0Ids.subarray(0, MAX_SAFE_FRAMES);
            sequences.mel2token = sequences.mel2token.subarray(0, MAX_SAFE_FRAMES);
            totalFrames = MAX_SAFE_FRAMES;
        }

        console.log(`[OnnxSVSPipeline] Segmented synthesis: frames=${totalFrames}, tokens=${tokenCount}, steps=${totalSteps}`);
        crashLog.stage('segment', 'begin', { frames: totalFrames, tokens: tokenCount, steps: totalSteps, segStartBeat });

        // 频谱后处理时间对齐：本次 mel 第 0 帧对应 segmentNotes[0].start（segment
        // 相对坐标），绝对拍 = segStartBeat + 该值；载荷锚在分片首音符（startBeat），
        // 两者之差换算为载荷帧偏移，否则曲线在 segment > 0 时整体平移 regionStart。
        const _melBaseOffset = this._melPostprocessFrameOffset(
            segStartBeat + (segmentNotes.length > 0 ? segmentNotes[0].start : 0)
        );

        // NPU 静态形状模型限制：ptFrameCount+totalFrames 不得超过 NPU_STATIC_SEQ_LEN。
        // 大 ref prompt（>50 帧）时按 Math.min(ptFrameCount,50) 预留 target 会不足预留，
        // 导致 diffstep 拼接 offset overflow；统一用实际 ptFrameCount 预留 target 帧。
        // 启用 INT8 静态形状分段合成时不做整段钳制（避免长片段被丢弃到 2048 帧），
        // 由 _synthesizeStaticShapeSegments 逐段处理 2048 限制。
        const _staticSegChunkEnabled = this.useStaticShapes &&
            (this._currentDiffStepChunkOpts && this._currentDiffStepChunkOpts.enabled === true);
        if (this.useStaticShapes && !_staticSegChunkEnabled) {
            const budget = this._staticSeqBudget();
            if (ptFrameCount + totalFrames > budget) {
                const clamped = this._clampStaticShapeFrames(sequences, ptFrameCount, ptMelData, totalFrames, '[Segment]', budget);
                totalFrames = clamped.totalFrames;
                ptFrameCount = clamped.ptFrameCount;
                ptMelData = clamped.ptMelData;
            }
        }

        // 长度钳制可能缩短了 prompt；同步裁剪 promptSeq，保证 cond 与 mel 等长。
        const promptSeq = this._finalizePromptSeq(this._currentPromptSeq, ptFrameCount);

        // WebNN: encoder+diffusion in renderer, vocoder in main process (DML)
        // 渲染进程运行 encoder+diffusion 返回 mel；主进程 DML 运行 vocoder（支持 SiFiGAN 双输入）
        if (this.useWebNN) {
            onProgress(Math.round(progressStart));
            const t0 = performance.now();
            // Map WebNN progress (0-100) to segment progress range
            const webnnOnProgress = (p) => {
                onProgress(Math.round(progressStart + (p / 100) * progressRange));
            };
            const result = await this._runWebNNSynthesis({
                sequences, tokenCount, totalFrames,
                ptMelData, ptFrameCount,
                promptSeq,
                totalSteps, cfgStrength, cfgRescale,
                npuDiffBatchSize, npuVocoderBatchSize,
                cfgScheduleOpts: this._currentCfgScheduleOpts,
                scoreMode: this._pitchControlMode === 'score',
            }, webnnOnProgress);
            // Forward WebNN warnings (e.g. NPU static shape truncation)
            if (result.warnings && result.warnings.length > 0) {
                for (const w of result.warnings) console.warn(`[OnnxSVSPipeline] ${w}`);
            }
            // Cache F0 (Hz, mel frame rate=50Hz) for SiFiGAN dual-input vocoder
            this._currentF0Hz = sequences.f0Hz ? sequences.f0Hz.subarray(0, totalFrames) : null;
            // Vocoder 在主进程 DML 执行（支持 default + SiFiGAN）
            // melCtx 必须带 payloadBase/startFrame：_postprocessMel 走
            // applyMelPostprocessWindow 分支时只认这两个字段，第 4 个形参
            // frameOffset 会被忽略（缺字段 → 偏移按 0 处理，曲线时间轴回到
            // 分片首音符）。见 _postprocessMel 的注释。
            const audioData = await this._runVocoderChunked(result.xtData, totalFrames, onChunkAudio, _melBaseOffset, { fullMel: result.xtData, totalFrames, startFrame: 0, payloadBase: _melBaseOffset, rightFinal: true });
            const ms = performance.now() - t0;
            console.log(`[OnnxSVSPipeline] WebNN synthesis: ${totalFrames}frames, ${totalSteps}steps, ${ms.toFixed(0)}ms`);
            onProgress(Math.round(progressStart + progressRange));
            return { audio: audioData, frames: totalFrames };
        }

        const _totalFramesWithPrompt = ptFrameCount + totalFrames;

        // INT8 静态形状 + 分段合成：逐段 encoder+diffstep 直接产出整段 mel，不整段编码。
        let xt;
        if (_staticSegChunkEnabled) {
            const segMel = await this._synthesizeStaticShapeSegments(
                sequences, totalFrames, ptMelData, ptFrameCount,
                totalSteps, cfgStrength, cfgRescale,
                onProgress, progressStart, progressRange, abortSignal, '[Segment]'
            );
            if (segMel) {
                xt = { data: segMel, dims: [1, totalFrames, MEL_DIM] };
                // Task 15: per-frame F0 curve for vocoder boundary selection
                this._currentPitchCurveF0 = sequences.f0Hz ? sequences.f0Hz.subarray(0, totalFrames) : null;
            }
        }
        if (!xt) {
            // Task 15: per-frame F0 curve for F0-aware chunked diffusion boundary
            // selection. Slice to totalFrames to match the segment's frame range.
            this._currentPitchCurveF0 = sequences.f0Hz ? sequences.f0Hz.subarray(0, totalFrames) : null;

            // mel 级缓存命中：跳过 encoder+diffusion（GPU 重活），仅重跑 vocoder。
            // 触发场景：音色曲线（melPostprocess）修改 —— segment 原始 mel 与上次相同。
            const cachedSegMel = melCacheKey ? this._melCacheGet(melCacheKey) : null;
            if (cachedSegMel && cachedSegMel.frames === totalFrames) {
                xt = { data: cachedSegMel.mel, dims: [1, totalFrames, MEL_DIM] };
                console.log('[OnnxSVSPipeline] >>> SEGMENT MEL CACHE HIT <<< skipping encoder+diffusion (vocoder only)');
            } else {
                const combinedCond = await this._runEncoder(sequences, tokenCount, totalFrames, ptFrameCount, promptSeq);

                // GPU 排空点 1：encoder（6 次推理）→ diffusion 切换前等待 DML 回收 encoder 的 GPU 资源
                await gpuDrainAdaptive();

                xt = this.randomNoise(totalFrames, MEL_DIM);

                await this._runDiffusionLoop(xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, onProgress, progressStart, progressRange, null, abortSignal);

                // 缓存原始 mel（音色曲线后续修改时复用）
                if (melCacheKey) {
                    this._melCachePut(melCacheKey, { mel: xt.data, frames: totalFrames });
                }
            }
        }

        // 诊断：扩散输出（vocoder 输入 mel）统计 - 检查是否包含 NaN/异常值
        // NaN/Inf 致命错误 console.error 始终输出；统计采样 console.log 受 diagnosticMode 控制
        {
            const xtLen = xt.data.length;
            let xtNaN = 0, xtInf = 0;
            for (let i = 0; i < xtLen; i++) {
                const v = xt.data[i];
                if (Number.isNaN(v)) { xtNaN++; continue; }
                if (!Number.isFinite(v)) { xtInf++; }
            }
            if (xtNaN > 0 || xtInf > 0) {
                console.error(`[DiffusionDiag] DIFFUSION OUTPUT HAS NaN/Inf! This will cause vocoder explosion!`);
            }
            if (_readDiagnosticMode()) {
                let xtMin = Infinity, xtMax = -Infinity, xtSum = 0, xtSumSq = 0;
                for (let i = 0; i < xtLen; i++) {
                    const v = xt.data[i];
                    if (Number.isNaN(v) || !Number.isFinite(v)) continue;
                    if (v < xtMin) xtMin = v;
                    if (v > xtMax) xtMax = v;
                    xtSum += v;
                    xtSumSq += v * v;
                }
                const xtMean = xtSum / xtLen;
                const xtStd = Math.sqrt(Math.max(0, xtSumSq / xtLen - xtMean * xtMean));
                console.log(`[DiffusionDiag] OUTPUT xt (vocoder input): frames=${totalFrames}, len=${xtLen}, NaN=${xtNaN}, Inf=${xtInf}, min=${xtMin.toFixed(6)}, max=${xtMax.toFixed(6)}, mean=${xtMean.toFixed(6)}, std=${xtStd.toFixed(6)}`);
            }
        }

        // GPU 排空点 2：diffusion（64 次推理）→ vocoder 切换前等待 DML 回收 diffusion 的 GPU 资源。
        // 这是最关键的排空点：32 步 × 2 次 cond/uncond = 64 次连续 diff_step 推理后，
        // DML 内部资源池累积了大量 transformer 注意力中间张量，不排空直接进 vocoder 会 OOM。
        await gpuDrainAdaptive();

        // Cache F0 (Hz, mel frame rate=50Hz) for SiFiGAN dual-input vocoder; truncated to totalFrames to match mel after NPU/MAX_SAFE truncation. null when unavailable.
        this._currentF0Hz = sequences.f0Hz ? sequences.f0Hz.subarray(0, totalFrames) : null;

        // 同上：melCtx 需显式带 payloadBase/startFrame，否则 _melBaseOffset 被丢弃。
        const audioData = await this._runVocoderChunked(xt.data, totalFrames, null, _melBaseOffset, { fullMel: xt.data, totalFrames, startFrame: 0, payloadBase: _melBaseOffset, rightFinal: true });

        return { audio: audioData, frames: totalFrames };
    }

    /**
     * 多 segment 流式发射器（分片编辑器预览专用，synthesize() 多 segment 路径用）。
     *
     * 旧行为：多 segment 路径（分片 >20s 或含 ≥1.5s 长休止被 buildVocalSegments /
     * splitLongRestRegions 切段）完全不推送 chunk —— _synthesizeSegment 的
     * onChunkAudio 传 null，分片编辑器播放预览必须等全部 segment 推理完才开播。
     *
     * 设计约束：渲染端（fragmentEditor/audioPlayback.js handleStreamingChunk）按
     * 到达顺序无缝拼接 chunk，不感知采样偏移。因此主进程必须保证 chunk 严格按
     * 时间顺序、时间轴连续地发射：
     *   - segment 按 startBeat 时间序排序；segment 合成（或缓存命中）完成后入队，
     *     前面的 segment 全部发射完才轮到它。priorityTimeSec 重排 / 分片缓存命中
     *     导致的乱序完成会被缓冲，绝不提前发射未覆盖区间。
     *   - 相邻 region 间的长休止中心（splitLongRestRegions 刻意不送推理的区间，
     *     最终混音里就是 weightSum=0 的静音）补一段静音 chunk，保证播放头时间轴
     *     与最终混音一致。
     *   - 分数级分段不再重叠（切点落在静音，最终混音直接相加）。顺序流式因此
     *     也不需要 OLA 叠加：保留前序 segment 整段、直接按绝对起点接上，
     *     接头处两端 15ms 余弦渐变防爆音。
     *   - isLast 只随时间轴上最后一个 chunk 发出（空 segment 收尾时补 1 样本
     *     静音 chunk 承载 isLast），否则渲染端 markLastReceived 永不触发。
     *
     * @param {Array<{startBeat:number,endBeat:number}>} segments - synthesize() 里的 segments
     * @param {number} bpm
     * @param {number} firstNoteStartBeat - filledNotes[0].start（最终 audioData[0] 对应的绝对拍位）
     * @param {number} totalSamples - 多 segment 路径的 finalAudio 总样本数（含前导休止）
     * @param {function} onChunkAudio - synthesize() 的流式推送回调
     * @returns {{segmentDone: (segIdx:number, audio:Float32Array|null) => void}}
     */
    _createSegmentStreamEmitter(segments, bpm, firstNoteStartBeat, totalSamples, onChunkAudio) {
        const firstNoteStartSample = Math.floor((firstNoteStartBeat / bpm) * 60 * SAMPLE_RATE);
        const totalSamplesRel = Math.max(0, totalSamples - firstNoteStartSample);
        const timeOrder = segments.map((_, i) => i)
            .sort((a, b) => segments[a].startBeat - segments[b].startBeat);
        const metas = new Map();
        for (const idx of timeOrder) {
            metas.set(idx, {
                relStart: Math.floor((segments[idx].startBeat / bpm) * 60 * SAMPLE_RATE) - firstNoteStartSample,
                relEnd: Math.floor((segments[idx].endBeat / bpm) * 60 * SAMPLE_RATE) - firstNoteStartSample,
                audio: null,
            });
        }
        // 采样取整误差内视为连续（不补静音），≈21ms
        const CONTIG_EPS = Math.round(0.021 * SAMPLE_RATE);
        const FADE_SAMPLES = Math.max(1, Math.round(0.015 * SAMPLE_RATE));
        let frontier = 0;    // 已发射前沿（相对 firstNoteStart 的采样位置）
        let nextTimeIdx = 0; // timeOrder 中下一个待发射的 segment
        // 独立块序号：补零块与真实音频块不能共用 segment 序号，否则诊断日志
        // 里出现 [0,1,1] 这类重复 chunkIndex，误导重叠/丢块排查。
        let emittedChunkIndex = 0;
        let finished = false;

        const fadeInHead = (audio) => {
            const n = Math.min(FADE_SAMPLES, audio.length);
            for (let i = 0; i < n; i++) {
                audio[i] *= 0.5 * (1 - Math.cos((Math.PI * i) / n));
            }
        };
        const fadeOutTail = (audio) => {
            const n = Math.min(FADE_SAMPLES, audio.length);
            const base = audio.length - n;
            for (let i = 0; i < n; i++) {
                audio[base + i] *= 0.5 * (1 + Math.cos((Math.PI * i) / n));
            }
        };
        const emitChunk = (audio, isLast, segmentIndex = null) => {
            if (!audio) return false;
            // 全局长度上限：任何块（含补零块）都不得越过时间轴末端。末段
            // "补 1 样本承载 isLast"的旧路径会把 sampleEnd 顶到 total+1，
            // 这里统一裁平，时间轴长度才可断言。
            if (frontier + audio.length > totalSamplesRel) {
                const maxLen = Math.max(0, totalSamplesRel - frontier);
                audio = maxLen > 0 ? audio.slice(0, maxLen) : new Float32Array(0);
            }
            // Capture the range BEFORE onChunkAudio: the worker bridge transfers
            // audio.buffer to the main thread (postMessage transfer list) and the
            // sender-side typed array is detached synchronously. Reading
            // audio.length afterwards would yield 0 and freeze `frontier` at the
            // first chunk, so every later chunk would be emitted with offset 0.
            const sampleOffset = frontier;
            const sampleEnd = sampleOffset + audio.length;
            try {
                onChunkAudio({
                    chunkIndex: emittedChunkIndex,
                    segmentIndex,
                    sampleOffset,
                    sampleEnd,
                    audio,
                    totalSamples: totalSamplesRel,
                    isLast,
                });
            } catch (err) {
                // Keep advancing: the next chunk's absolute coordinates must not
                // overlap this slot even if the consumer failed to deliver it.
                console.warn('[SegInfer][FRAG] onChunkAudio failed:', err && err.message);
            }
            if (_readDiagnosticMode()) {
                console.log(`[SegInfer][FRAG] chunk emitted | idx=${emittedChunkIndex} seg=${segmentIndex ?? '-'}/${timeOrder.length} offset=${sampleOffset} end=${sampleEnd} samples=${audio.length} isLast=${isLast} t=${Date.now()}`);
            }
            emittedChunkIndex += 1;
            frontier = sampleEnd;
            return true;
        };

        const tryEmit = () => {
            while (!finished && nextTimeIdx < timeOrder.length) {
                const segIdx = timeOrder[nextTimeIdx];
                const meta = metas.get(segIdx);
                if (!meta || !meta.audio) break; // 该 segment 尚未完成，等待
                const isLastSeg = nextTimeIdx === timeOrder.length - 1;
                const segmentIndex = segIdx;
                // 前置静音：region 间长休止中心（与最终混音的零填充区一致）
                const gapSamples = meta.relStart - frontier;
                if (gapSamples > CONTIG_EPS) {
                    emitChunk(new Float32Array(gapSamples), false, segmentIndex);
                }
                let audio = meta.audio;
                const trim = Math.max(0, Math.min(frontier - meta.relStart, audio.length));
                if (trim > 0) {
                    // 与前序 segment 的 2s 重叠：裁掉头部，接头做 15ms 渐入
                    audio = audio.slice(trim);
                    fadeInHead(audio);
                } else {
                    // 复制后再施加渐变，避免污染分片缓存里的原始音频
                    audio = audio.slice();
                }
                if (!isLastSeg) {
                    // 非末段的硬上限是本段自己的 relEnd：vocoder 按帧取整可能让
                    // 前段多出几百个样本，越界不裁会让 frontier 越过后段起点，
                    // 后段头部被多裁。上限必须是 relEnd，不能是 nextStart ——
                    // 后者会删掉设计中的 2s 重叠尾，改变接缝策略。
                    const maxLen = Math.max(0, meta.relEnd - frontier);
                    if (audio.length > maxLen) audio = audio.slice(0, maxLen);
                    if (audio.length === 0) {
                        // 本段没有可发射内容（空结果 / 已全部被前段覆盖）：
                        // 不占块序号，但仍推进时间序。
                        meta.audio = null;
                        nextTimeIdx++;
                        continue;
                    }
                    const nextMeta = metas.get(timeOrder[nextTimeIdx + 1]);
                    // 后续 segment 与本段重叠（其头部将被裁剪）→ 本段尾部渐出防爆破
                    if (nextMeta && nextMeta.relStart < meta.relEnd) fadeOutTail(audio);
                } else {
                    // 末段：精确铺满 totalSamplesRel —— 短则补零，长则裁剪。
                    // 只补不裁会让 sampleEnd 超过时间轴（实测 total=240000 /
                    // 末段 audio=240480 → end=240480）。
                    const wantLen = Math.max(0, totalSamplesRel - frontier);
                    if (audio.length > wantLen) {
                        audio = audio.slice(0, wantLen);
                    } else if (audio.length < wantLen) {
                        const padded = new Float32Array(wantLen);
                        padded.set(audio, 0);
                        audio = padded;
                    }
                }
                // 末段为空时不再补 1 样本（会把时间轴撑到 total+1）：发一个
                // 0 长度 isLast 标记块，frontier 严格停在 totalSamplesRel。
                emitChunk(audio, isLastSeg, segmentIndex);
                meta.audio = null; // 释放引用
                nextTimeIdx++;
            }
            if (nextTimeIdx >= timeOrder.length) finished = true;
        };

        return {
            segmentDone(segIdx, audio) {
                if (finished) return;
                const meta = metas.get(segIdx);
                if (!meta || meta.audio) return; // 未知 segment / 重复完成
                const samples = (audio && audio.length > 0) ? audio.length : 0;
                console.log(`[SegInfer][FRAG] segment inference done | seg=${segIdx}/${timeOrder.length} samples=${samples} relStart=${meta.relStart} relEnd=${meta.relEnd} t=${Date.now()}`);
                meta.audio = samples > 0 ? audio : new Float32Array(0);
                tryEmit();
            },
            /** 已发射前沿（相对首音符采样）。 */
            get frontier() { return frontier; },
            get emittedChunks() { return emittedChunkIndex; },
            get finished() { return finished; },
            get totalSamples() { return totalSamplesRel; },
            /**
             * 合成结束后的长度断言：正常路径必须严格铺满时间轴。
             * 旧实现只暴露 segmentDone，越界/欠长只能靠听感发现。
             */
            assertComplete() {
                if (!finished) {
                    throw new Error(`stream emitter incomplete: nextTimeIdx=${nextTimeIdx}/${timeOrder.length}`);
                }
                if (frontier !== totalSamplesRel) {
                    throw new Error(`stream emitter length mismatch: frontier=${frontier} total=${totalSamplesRel}`);
                }
                return { frontier, emittedChunks: emittedChunkIndex };
            },
        };
    }

    /**
     * 在渲染进程中运行 encoder+diffusion（WebNN 优化路径）
     * Vocoder 由主进程 DML 执行（支持 SiFiGAN 双输入），渲染进程仅返回 mel
     */
    async _runWebNNSynthesis(params, onProgress) {
        const wc = getMainWindowWebContents();
        if (!wc) throw new Error('No renderer window for WebNN synthesis');

        // Vocoder 由主进程 DML 执行（支持 SiFiGAN 双输入），渲染进程仅运行 encoder+diffusion
        const fullParams = {
            ...params,
            isFP16: this.isFP16,
            baseModelsIsFP16: this.baseModelsIsFP16,
            diffStepIsFP16: this.diffStepIsFP16,
            vocoderIsFP16: this.vocoderIsFP16 ?? this.isFP16,
            useStaticShapes: this.useStaticShapes,
            vocoderChunkFrames: this._resolveVocoderChunkFrames(),
            cfgScheduleOpts: this._currentCfgScheduleOpts || null,
            dynamicThresholdOpts: this._currentDynamicThresholdOpts || null,
            skipVocoder: true,
        };
        return requestSynthesis(wc, fullParams, onProgress);
    }

    /**
     * 批量合成两个片段（WebNN batch=4: 2 片段 × 2 CFG）
     * @param {number} f0ShiftA - segment A 的 f0Shift（per-segment，B2）
     * @param {number} f0ShiftB - segment B 的 f0Shift（per-segment，B2）
     */
    async _synthesizeSegmentPair(segANotes, segBNotes, bpm, f0Envelope, pitchCurveF0, f0ShiftA, f0ShiftB, ptMelData, ptFrameCount, totalSteps, cfgStrength, cfgRescale, npuDiffBatchSize, npuVocoderBatchSize, onProgress, progressStart, progressRange, segAStartBeat = 0, segBStartBeat = 0, abortSignal = null) {
        throwIfCancelled(abortSignal);
        // 多 segment 路径：传 segStartBeat 让 notesToSequences 正确索引绝对 pitchCurveF0
        const offsetA = (segAStartBeat / bpm) * 60;
        const offsetB = (segBStartBeat / bpm) * 60;
        const seqA = this.notesToSequences(segANotes, bpm, f0Envelope, pitchCurveF0, f0ShiftA, offsetA);
        const seqB = this.notesToSequences(segBNotes, bpm, f0Envelope, pitchCurveF0, f0ShiftB, offsetB);

        const framesA = seqA.f0Ids.length;
        const framesB = seqB.f0Ids.length;

        if (framesA === 0 && framesB === 0) return [{ audio: [], frames: 0 }, { audio: [], frames: 0 }];
        if (framesA === 0) return [{ audio: [], frames: 0 }, await this._synthesizeSegment(segBNotes, bpm, f0Envelope, pitchCurveF0, f0ShiftB, ptMelData, ptFrameCount, totalSteps, cfgStrength, cfgRescale, npuDiffBatchSize, npuVocoderBatchSize, onProgress, progressStart, progressRange, null, segBStartBeat, abortSignal)];
        if (framesB === 0) return [await this._synthesizeSegment(segANotes, bpm, f0Envelope, pitchCurveF0, f0ShiftA, ptMelData, ptFrameCount, totalSteps, cfgStrength, cfgRescale, npuDiffBatchSize, npuVocoderBatchSize, onProgress, progressStart, progressRange, null, segAStartBeat, abortSignal), { audio: [], frames: 0 }];

        // 频谱后处理时间对齐：各 segment 的 mel 第 0 帧对应其首音符
        // （segXStartBeat + segXNotes[0].start 为绝对拍），分别换算载荷帧偏移。
        const _melBaseOffsetA = this._melPostprocessFrameOffset(segAStartBeat + (segANotes.length > 0 ? segANotes[0].start : 0));
        const _melBaseOffsetB = this._melPostprocessFrameOffset(segBStartBeat + (segBNotes.length > 0 ? segBNotes[0].start : 0));

        console.log(`[OnnxSVSPipeline] Batch synthesis: segA=${framesA}frames, segB=${framesB}frames`);

        onProgress(Math.round(progressStart));

        const t0 = performance.now();
        // Map WebNN progress (0-100) to pair progress range
        const webnnOnProgress = (p) => {
            onProgress(Math.round(progressStart + (p / 100) * progressRange));
        };
        // 与单段/多流路径口径一致：先按实际 ptFrameCount 裁剪，再把同一份
        // promptSeq 传给两个 segment，避免 preflow 看到未引用的尾部 token。
        const promptSeq = this._finalizePromptSeq(this._currentPromptSeq, ptFrameCount);
        const results = await this._runWebNNSynthesisBatch([
            {
                sequences: seqA, tokenCount: seqA.tokenCount, totalFrames: framesA,
                ptMelData, ptFrameCount,
                promptSeq,
                totalSteps, cfgStrength, cfgRescale,
                npuDiffBatchSize, npuVocoderBatchSize,
                cfgScheduleOpts: this._currentCfgScheduleOpts,
                dynamicThresholdOpts: this._currentDynamicThresholdOpts,
                scoreMode: this._pitchControlMode === 'score',
            },
            {
                sequences: seqB, tokenCount: seqB.tokenCount, totalFrames: framesB,
                ptMelData, ptFrameCount,
                promptSeq,
                totalSteps, cfgStrength, cfgRescale,
                npuDiffBatchSize, npuVocoderBatchSize,
                cfgScheduleOpts: this._currentCfgScheduleOpts,
                dynamicThresholdOpts: this._currentDynamicThresholdOpts,
                scoreMode: this._pitchControlMode === 'score',
            },
        ], webnnOnProgress);
        const ms = performance.now() - t0;
        console.log(`[OnnxSVSPipeline] WebNN batch synthesis: ${framesA}+${framesB}frames, ${totalSteps}steps, ${ms.toFixed(0)}ms`);

        onProgress(Math.round(progressStart + progressRange));

        // Vocoder 在主进程 DML 执行（支持 default + SiFiGAN）：各 segment 独立设置 f0Hz
        // Forward WebNN warnings (e.g. NPU static shape truncation) from batch results
        for (const r of results) {
            if (r.warnings && r.warnings.length > 0) {
                for (const w of r.warnings) console.warn(`[OnnxSVSPipeline] ${w}`);
            }
        }
        const audioResults = [];
        for (let si = 0; si < results.length; si++) {
            const r = results[si];
            const seq = si === 0 ? seqA : seqB;
            this._currentF0Hz = seq.f0Hz ? seq.f0Hz.subarray(0, r.totalFrames) : null;
            const melBaseOffset = si === 0 ? _melBaseOffsetA : _melBaseOffsetB;
            // 同上：各 segment 的载荷偏移必须经 payloadBase 传入。
            const audioData = await this._runVocoderChunked(r.xtData, r.totalFrames, null, melBaseOffset, { fullMel: r.xtData, totalFrames: r.totalFrames, startFrame: 0, payloadBase: melBaseOffset, rightFinal: true });
            audioResults.push({ audio: audioData, frames: r.totalFrames });
        }
        return audioResults;
    }

    /**
     * 批量 WebNN 合成 IPC 调用（encoder+diffusion），vocoder 由主进程 DML 执行
     */
    async _runWebNNSynthesisBatch(paramsArray, onProgress) {
        const wc = getMainWindowWebContents();
        if (!wc) throw new Error('No renderer window for WebNN batch synthesis');

        // Vocoder 由主进程 DML 执行（支持 SiFiGAN 双输入），渲染进程仅运行 encoder+diffusion
        const fullParams = paramsArray.map(p => ({
            ...p,
            isFP16: this.isFP16,
            baseModelsIsFP16: this.baseModelsIsFP16,
            diffStepIsFP16: this.diffStepIsFP16,
            vocoderIsFP16: this.vocoderIsFP16 ?? this.isFP16,
            useStaticShapes: this.useStaticShapes,
            vocoderChunkFrames: this._resolveVocoderChunkFrames(),
            skipVocoder: true,
        }));
        return requestSynthesis(wc, fullParams, onProgress, {
            timeoutMessage: 'WebNN batch synthesis timeout',
        });
    }

    /**
     * 固定噪声种子（设置 fixedNoiseSeedEnabled / fixedNoiseSeed，默认关闭）。
     * 在每次合成入口调用：开启时用同一种子重置噪声 RNG，使同一项目多次
     * 预览/导出结果可复现（扩散固有乐句级响度波动 ±3dB 量级，种子固定后
     * 用户能锁定满意渲染、公平对比参数效果）。关闭时恢复 Math.random。
     * 显式 options.seed（测量用途）优先于本设置，由调用方保证顺序。
     */
    _applyFixedNoiseSeedSetting() {
        try {
            const { loadSettings } = require('../../main/settings');
            const s = loadSettings();
            if (s && s.fixedNoiseSeedEnabled === true && Number.isFinite(Number(s.fixedNoiseSeed))) {
                this._diffusion.setNoiseSeed(Math.floor(Number(s.fixedNoiseSeed)) >>> 0);
                return;
            }
        } catch (_) { /* 设置不可用时保持现状 */ }
        this._diffusion.setNoiseSeed(null);
    }

    /**
     * @param {Object} [options]
     * @param {(chunk: {audio: Float32Array}) => void} [options.onChunkAudio]
     *   Streaming preview consumer. In the SVS worker the bridge may transfer
     *   `chunk.audio`'s backing ArrayBuffer, so the producer must not read
     *   `chunk.audio` after this callback returns (ownership is transferred).
     */
    async synthesize(notes, bpm, options = {}) {
        // 串行化：防止并发 synthesize() 调用导致的 session 重建竞态（见 _synthPromise 注释）。
        // 复用 _initPromise 模式：await 上一条合成（含 _recreateHeavySessionsAfterSynthesis）
        // 完全结束后再启动本条。
        // 注：噪声种子必须在**拿到锁之后**设置（见 _synthesizeImpl 开头）。若在此处设置，
        // 并发时后一条会改掉前一条正在推进的 RNG 状态，固定种子反而失去可复现性。
        if (this._synthPromise) {
            try { await this._synthPromise; } catch (_) {}
        }
        this._synthPromise = this._synthesizeImpl(notes, bpm, options);
        try {
            const audio = await this._synthPromise;
            // postWaveform：交给插件做后处理（去咔嗒 / EQ / 增益）。
            // 放在 _synthPromise 的持有期内 —— hook 也是这次合成的一部分，
            // 下一次合成不该在它跑完前抢走 session。
            return await applyPipelineHooks('postWaveform', audio, { sampleRate: SAMPLE_RATE, bpm });
        } finally {
            this._synthPromise = null;
        }
    }

    /**
     * 多分片时间交错流式合成（主页面 Play All 启用 diffStep 分块时使用）。
     *
     * 将所有分片的 diffusion chunk 按全局时间顺序交错推理：
     *   T1chunk1 → T2chunk1 → T1chunk2 → T2chunk2 → ...
     * 而非逐分片推理完再推理下一个，使首音频延迟与分片数量无关。
     *
     * 流程：
     * 1. 逐分片准备（encoder + 初始化噪声 + 分块规划）
     * 2. 合并所有分片的 chunk 到全局时间队列，按时间排序
     * 3. 按时间顺序执行：diffusion chunk → vocoder → 流式推送
     * 4. 混合所有分片音频到最终输出
     *
     * @param {Array} fragments - 分片规格数组 [{notes, startTimeBeat, durationBeats, volumeEnvelope, options}]
     * @param {number} bpm
     * @param {Object} options - {onProgress, onChunkAudio}
     * @returns {Promise<Float32Array>} 混合后的完整音频
     */
    async synthesizeMultiStreaming(fragments, bpm, options = {}) {
        // 串行化：与 synthesize() 共用 _synthPromise，防止并发调用交错 unload/load
        // 模型并污染 _currentF0Hz（实现方式见 synthesize() 中的同款 promise 链）。
        if (this._synthPromise) {
            try { await this._synthPromise; } catch (_) {}
        }
        this._synthPromise = this._synthesizeMultiStreamingImpl(fragments, bpm, options);
        try {
            return await this._synthPromise;
        } finally {
            this._synthPromise = null;
            // 无论成功、异常还是提前返回都重置逐 chunk 日志静默标志，避免异常后残留。
            this._suppressChunkDiffLog = false;
        }
    }

    async _synthesizeMultiStreamingImpl(fragments, bpm, options = {}) {
        if (!this.initialized) {
            await this.init();
        }
        await this.ensureAllModelsLoaded();
        // 固定噪声种子：与 synthesize() 同样的语义（显式 options.seed 优先，
        // 否则读设置）。每次合成入口重置 rng —— 同一合成的多个 region 连续推进
        // rng 状态（各 region 初始噪声互不相同），跨合成重置保证可复现。
        if (Number.isFinite(options.seed)) {
            this._diffusion.setNoiseSeed(options.seed);
        } else {
            this._applyFixedNoiseSeedSetting();
        }
        this._currentF0Hz = null;
        // Task 15: reset per-frame F0 curve for F0-aware chunked diffusion.
        this._currentPitchCurveF0 = null;
        // 每次合成入口重置 prompt token 序列，避免上一轮歌手的标注残留。
        this._currentPromptSeq = null;
        // 逐 region 覆盖，这里先回到 manual，避免 regions 为空时沿用上一轮的 score
        this._pitchControlMode = 'manual';
        const onProgress = options.onProgress || (() => {});
        const onChunkAudio = options.onChunkAudio || null;
        // 已推理时间区间回调（秒，项目时间轴绝对坐标）：每完成一块/一段音频就上报，
        // 供界面把「已推理的部分」按真实时间位置标绿（与 chunk 的按时间门控发射无关）。
        const onInferredRange = typeof options.onInferredRange === 'function' ? options.onInferredRange : null;
        const abortSignal = options.abortSignal || null;
        throwIfCancelled(abortSignal);

        if (!fragments || fragments.length === 0) {
            return new Float32Array(0);
        }

        // 检查是否启用分块（从第一个分片的 options 读取，所有分片共用）
        // 校验所有 fragment 的 chunk 选项一致：若不一致，静默回退到第一个 fragment 的选项
        // 并记录 warning，避免后续 fragment 的差异化配置被无声忽略。
        const firstOpts = fragments[0].options || {};
        const chunkEnabled = firstOpts.diffStepChunk === true;
        let chunkFrames = firstOpts.diffStepChunkFrames || 500;
        const overlapFrames = firstOpts.diffStepOverlapFrames !== undefined ? firstOpts.diffStepOverlapFrames : 50;
        // 首块可单独缩短（预览压低首音延迟）；0 = 与稳态一致。
        const firstChunkFrames = Number.isFinite(firstOpts.diffStepFirstChunkFrames)
            ? firstOpts.diffStepFirstChunkFrames
            : 0;
        // 上文长度上限（吸附音符起点后的最大回溯量）；缺省等于下限。
        const contextMaxFrames = Number.isFinite(firstOpts.diffStepContextMaxFrames)
            ? firstOpts.diffStepContextMaxFrames
            : 0;
        const totalSteps = firstOpts.nSteps || DEFAULT_DIFF_STEPS;
        const cfgStrength = firstOpts.cfg !== undefined ? firstOpts.cfg : CFG_STRENGTH;
        const cfgRescale = firstOpts.cfgRescale !== undefined ? firstOpts.cfgRescale : CFG_RESCALE;
        if (fragments.length > 1) {
            for (let fi = 1; fi < fragments.length; fi++) {
                const o = fragments[fi].options || {};
                if (o.diffStepChunk !== firstOpts.diffStepChunk ||
                    (o.diffStepChunkFrames || 500) !== chunkFrames ||
                    ((o.diffStepOverlapFrames !== undefined ? o.diffStepOverlapFrames : 50)) !== overlapFrames) {
                    console.warn(`[MultiStream] Fragment ${fi} has inconsistent chunk options; using fragment 0 settings (chunkEnabled=${chunkEnabled}, chunkFrames=${chunkFrames}, overlap=${overlapFrames})`);
                    break;
                }
            }
        }

        // 设置分块选项（供 _runDiffusionLoop 内部判断）
        this._currentDiffStepChunkOpts = {
            enabled: chunkEnabled,
            chunkFrames,
            overlapFrames,
            firstChunkFrames,
            contextMaxFrames,
        };
        // 求解器名称（取首片段配置，多片段必须一致）
        this._currentSamplerName = firstOpts.sampler || DEFAULT_SOLVER;
        // Q-Drift 漂移校正开关（预览/导出各自独立，由调用方按路径传入）
        this._currentQDriftEnabled = firstOpts.qdrift === true;
        // 分块路径直接调用 _runSingleDiffusionChunk，绕过 _runDiffusionLoop 的三个
        // setter；这里按同样的来源同步设置，避免 Q-Drift 读到上次合成的残留值。
        this._diffusion.setDiffStepEp(this.sessionEPs.diffStep || null);
        this._diffusion.setDiffStepPrecision(this._modelPrecision || 'fp32');
        this._diffusion.setQDriftEnabled(this._currentQDriftEnabled === true);
        // 频谱后处理：多分片路径取首片段配置（与其它全局选项一致），并显式重置，
        // 避免上一次 synthesize() 的曲线参数残留到本次。
        this._melPostprocessOptions = normalizeMelPostprocessOptions(firstOpts.melPostprocess);
        // Task 11: CFG 强度曲线调度（取首片段配置，多片段必须一致）
        this._currentCfgScheduleOpts = {
            mode: firstOpts.cfgScheduleMode || 'constant',
            cfgStrengthStart: firstOpts.cfgStrengthStart ?? null,
            keyframes: firstOpts.cfgScheduleKeyframes ?? null,
        };
        // Dynamic thresholding (Imagen, arXiv:2205.11487): per-frame percentile clipping
        this._currentDynamicThresholdOpts = firstOpts.dynamicThresholdEnabled
            ? { enabled: true, percentile: firstOpts.dynamicThresholdPercentile ?? 0.995 }
            : null;

        console.log(`[OnnxSVSPipeline] synthesizeMultiStreaming: ${fragments.length} fragments, chunkEnabled=${chunkEnabled}, chunkFrames=${chunkFrames}`);

        // VOL 属于来源分片，不进模型 options：只有整轮混音和重放块烘焙了增益。
        const volumeEnvelopes = fragments.map(frag => normalizeVolumeEnvelope(frag.volumeEnvelope));
        const multiStreamCacheKey = [
            'multi-stream-v2', bpm, totalSteps, cfgStrength, cfgRescale,
            chunkEnabled, chunkFrames, overlapFrames,
            this._currentSamplerName || '',
            JSON.stringify(this._currentCfgScheduleOpts || {}),
            JSON.stringify(this._currentDynamicThresholdOpts || {}),
            this.modelPrecision || '', this.vocoderType || '', this.languageOverride || '',
            this._japaneseVocalization || '',
            ...fragments.map((frag, idx) => [
                idx, frag.startTimeBeat, frag.durationBeats,
                JSON.stringify(volumeEnvelopes[idx]),
                this._computeSynthCacheKey(frag.notes || [], bpm, frag.options || {}),
            ].join(':')),
        ].join('|');
        const fullCached = this._multiStreamResultCache;
        if (fullCached && fullCached.key === multiStreamCacheKey && (!onChunkAudio || fullCached.chunks.length)) {
            console.log(`[MultiStream][result-cache] hit chunks=${fullCached.chunks.length}`);
            for (const chunk of fullCached.chunks) {
                throwIfCancelled(abortSignal);
                if (onInferredRange) {
                    const startSec = Number(chunk.sampleOffset) / SAMPLE_RATE;
                    const endSec = Number(chunk.sampleEnd) / SAMPLE_RATE;
                    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
                        onInferredRange(startSec, endSec);
                    }
                }
                if (onChunkAudio) onChunkAudio({ ...chunk, audio: chunk.audio.slice(), cached: true });
                // Yield so Electron can deliver chunk events before the invoke reply.
                await new Promise(resolve => setImmediate(resolve));
            }
            onProgress(100);
            return fullCached.audio.slice();
        }
        const emittedChunks = [];

        // ===== Phase 1: split each track fragment into inference-only vocal regions =====
        // Keep the project/MIDI timeline intact, but never feed the centre of a
        // long rest to the model. Every region retains absolute note positions
        // within its source fragment, so Phase 4 naturally leaves the omitted
        // span as digital zero when mixing.
        //
        // NOTE: this must be _splitLongRestRegions(), NOT _buildVocalSegments().
        // buildVocalSegments re-bases note starts to the region origin and also
        // splits >20s audio into 2s-overlapping segments. The streaming path
        // below places every chunk at (fragment.startTimeBeat +
        // firstNoteStartBeat) with pitchCurveOffsetSec=0 and mixes with plain
        // addition — all of which assume absolute note starts and
        // non-overlapping regions. Rebased/overlapping regions made every
        // region mix at the fragment start (all voices piled up early, severe
        // overlap) and double-mixed the 2s overlaps.
        const inferenceRegions = [];
        for (let sourceFragIdx = 0; sourceFragIdx < fragments.length; sourceFragIdx++) {
            const sourceFrag = fragments[sourceFragIdx];
            const timelineNotes = this._fillNoteGaps(sourceFrag.notes, bpm);
            if (!timelineNotes || timelineNotes.length === 0) continue;
            const regions = this._splitLongRestRegions(timelineNotes, bpm);
            for (let regionIdx = 0; regionIdx < regions.length; regionIdx++) {
                const region = regions[regionIdx];
                if (!region.notes || region.notes.length === 0) continue;
                inferenceRegions.push({
                    ...sourceFrag,
                    notes: region.notes,
                    sourceFragIdx,
                    regionIdx,
                    regionStartBeat: region.startBeat,
                    regionEndBeat: region.endBeat,
                });
            }
        }

        // 同一源分片被切成多个 region 时，参考 F0 / mel / prompt 是完全相同的
        // 输入，按 sourceFragIdx 缓存一次即可（prompt 再按 f0Shift 分桶）。
        // 缓存生命周期限定在本次 synthesize 调用，避免跨次合成的陈旧数据。
        const sharedRefCache = new Map();
        const prepared = [];
        for (let fi = 0; fi < inferenceRegions.length; fi++) {
            throwIfCancelled(abortSignal);
            const frag = inferenceRegions[fi];
            const fragOpts = frag.options || {};
            // Region notes already include short <SP> rests and the small edge
            // context retained by splitLongRestRegions(). Do not fill gaps
            // again, or the deliberately omitted long-rest centre would be
            // reinserted. Note starts stay absolute (fragment-relative), so
            // firstNoteStartBeat below and pitchCurveOffsetSec=0 remain valid.
            const filledNotes = frag.notes;

            // autoShift F0 计算 —— 局部 autoShift：按子段独立计算 f0Shift
            const autoShift = fragOpts.autoShift || false;
            const pitchShift = fragOpts.pitchShift || 0;
            // 逐分片设置：本分片自己的 control 模式。多分片是 prepare→扩散两阶段，
            // prepare 阶段按 frag 顺序同步执行并立刻跑 encoder，所以这里用实例字段
            // 传下去是安全的（扩散阶段不再读它）。
            this._pitchControlMode = fragOpts.pitchControl === 'score' ? 'score' : 'manual';
            const pitchCurveF0 = this._pitchControlMode === 'score' ? null : (fragOpts.pitchCurveF0 || null);
            const f0Envelope = fragOpts.f0Envelope || null;

            const targetNotePitches = [];
            for (const note of filledNotes) {
                if (note.pitch >= 1) targetNotePitches.push(note.pitch);
            }

            // 参考 F0 / mel / prompt 在同源分片的所有 region 间共享：避免每个
            // region 重复跑 ONNX mel + RMVPE F0 + 512-token 的 prompt 构建。
            // 缓存按 f0Shift 分桶构建 prompt，保证与逐 region 独立构建逐位一致。
            const shared = await this._getSharedRegionRefData(fragOpts, sharedRefCache, frag.sourceFragIdx);

            let f0Shift = 0;
            let localSegShifts = null; // 非空时用 _applyLocalF0Shifts 代替全局 f0Shift

            if (autoShift && pitchShift === 0) {
                // refMedian / refMedianPitch 已按源分片缓存，这里只算 region 自身的 target median
                if (shared.refMedian !== null || shared.refMedianPitch !== null) {
                    // Use one shift for the whole fragment. Reusing the same
                    // short reference median for every local musical phrase
                    // can make adjacent phrases alternate between +12/-12,
                    // which destroys absolute MIDI pitch and weakens speaker
                    // conditioning. Smart segmentation still controls
                    // diffusion chunk boundaries, but never retunes phrases.
                    const targetF0 = this.buildF0FrameSequence(filledNotes, bpm, f0Envelope, pitchCurveF0);
                    const targetNonZero = [];
                    for (let i = 0; i < targetF0.length; i++) {
                        if (targetF0[i] > 0) targetNonZero.push(targetF0[i]);
                    }
                    if (shared.refMedian !== null && targetNonZero.length > 0) {
                        const targetMedian = this._median(targetNonZero);
                        f0Shift = Math.round(Math.log2(shared.refMedian / targetMedian) * 1200 / 100);
                    } else if (shared.refMedianPitch !== null && targetNotePitches.length > 0) {
                        f0Shift = Math.round(shared.refMedianPitch - this._median(targetNotePitches));
                    }
                    f0Shift = this._clampAutoShift(f0Shift, targetNotePitches);
                    console.log(`[MultiStream] Fragment ${fi}: global autoShift=${f0Shift}`);
                }
            } else {
                f0Shift = pitchShift;
            }
            if (this.languageOverride === 'ja' && targetNotePitches.length > 0 && localSegShifts === null) {
                f0Shift = this._clampJpPitchRange(f0Shift, targetNotePitches);
            }

            // 用该分片歌手自己的 .sxssinger 标注构建 prompt cond；没有标注时保持
            // promptSeq=null（旧行为：prompt 段 cond 全 0）。按 f0Shift 分桶复用。
            const promptInfo = this._getRegionPromptData(fragOpts, shared, localSegShifts ? 0 : f0Shift);
            let promptSeq = promptInfo.promptSeq;
            let ptMelData = promptInfo.ptMelData;
            let ptFrameCount = promptInfo.ptFrameCount;
            this._currentPromptSeq = promptSeq;

            // 不调用 _buildVocalSegments 取 segments[0]：多分片流式路径中每个 fragment
            // 已是独立单元，若 fragment 音符跨度 > 30s（LONG_AUDIO_THRESHOLD_SEC），
            // _buildVocalSegments 会拆分为多段但此处仅取第一段，导致后续段落的音符被
            // 丢弃——表现为"播放到某个时间点后后续全部没声音"。直接使用 filledNotes，
            // 由 chunkPlan 的分块机制处理长片段的扩散推理，MAX_SAFE_FRAMES 仍作为安全上限。
            const segNotes = filledNotes;
            const pitchCurveOffsetSec = 0;
            // 局部 autoShift: 先用 f0Shift=0 构建 sequences，再施加逐帧 shift
            const effectiveF0Shift = localSegShifts ? 0 : f0Shift;
            const sequences = this.notesToSequences(segNotes, bpm, f0Envelope, pitchCurveF0, effectiveF0Shift, pitchCurveOffsetSec);
            if (localSegShifts) {
                this._applyLocalF0Shifts(sequences, localSegShifts, bpm);
            }
            let totalFrames = sequences.f0Ids.length;
            if (totalFrames === 0) {
                console.log(`[MultiStream] Fragment ${fi}: 0 frames, skipping`);
                continue;
            }
            if (totalFrames > MAX_SAFE_FRAMES) {
                sequences.f0Ids = sequences.f0Ids.subarray(0, MAX_SAFE_FRAMES);
                sequences.mel2token = sequences.mel2token.subarray(0, MAX_SAFE_FRAMES);
                totalFrames = MAX_SAFE_FRAMES;
            }
            // 无 ref prompt 时生成合成 prompt 帧（prompt 提高音色/音高稳定性）。
            // 必须先确定 ptFrameCount，再钳制目标帧数，保证 ptFrameCount+totalFrames
            // 恒 <= NPU_STATIC_SEQ_LEN，否则 diffstep 的 xtInputBuf.set 与
            // xtInputTensor.data.set 会因 offset out of bounds 抛 RangeError。
            if (!ptMelData || ptFrameCount === 0) {
                ptFrameCount = Math.min(50, Math.max(10, Math.floor(totalFrames * 0.1)));
                ptMelData = new Float32Array(ptFrameCount * MEL_DIM);
            }
            // NPU 静态形状模型（int8/int8-npu）限制：totalFramesWithPrompt 不能超过
            // NPU_STATIC_SEQ_LEN，否则 encoder/diffstep 固定 [1,2048] 输入维度不匹配。
            // 长片段触发 "Tensor's size(2048) does not match data length(N)"；
            // 大 ref prompt（>50 帧）时若按 Math.min(ptFrameCount,50) 预留 target，
            // 会不足预留导致拼接溢出。因此统一放在 prompt 注入之后，
            // 用实际 ptFrameCount 预留 target 帧。启用静态形状分段合成时跳过整段钳制，
            // 由 _synthesizeStaticShapeSegments 逐段承载 2048 限制。
            if (this.useStaticShapes) {
                const budget = this._staticSeqBudget();
                if (!chunkEnabled && ptFrameCount + totalFrames > budget) {
                    const clamped = this._clampStaticShapeFrames(sequences, ptFrameCount, ptMelData, totalFrames, '[MultiStream]', budget);
                    totalFrames = clamped.totalFrames;
                    ptFrameCount = clamped.ptFrameCount;
                    ptMelData = clamped.ptMelData;
                } else if (chunkEnabled) {
                    // 分块路径每个 chunk 单独喂给 diff_step：必须保证
                    // ptFrameCount + chunkFrames <= budget，否则静态引擎收到超长输入
                    // （TRT enqueue failed / DML 输出 NaN）。原实现只在 !chunkEnabled
                    // 时钳制，分块路径完全裸奔。
                    const maxChunk = budget - ptFrameCount;
                    if (maxChunk < chunkFrames) {
                        const nextChunk = Math.max(50, maxChunk);
                        console.warn(`[MultiStream] static budget clamp: chunkFrames ${chunkFrames} -> ${nextChunk} (ptFrameCount=${ptFrameCount}, budget=${budget})`);
                        chunkFrames = nextChunk;
                    }
                }
            }
            // diff_step 模型容量兜底：整段路径钳到 prompt+target<=8192（烘焙
            // rope 表行数）。分块路径每块 diffstep 序列已足够短，无需钳制。
            if (!this.useStaticShapes && !chunkEnabled) {
                const seqClamped = this._clampDiffStepMaxFrames(sequences, ptFrameCount, ptMelData, totalFrames, '[MultiStream]');
                totalFrames = seqClamped.totalFrames;
                ptFrameCount = seqClamped.ptFrameCount;
                ptMelData = seqClamped.ptMelData;
            }

            promptSeq = this._finalizePromptSeq(promptSeq, ptFrameCount);
            this._currentPromptSeq = promptSeq;

            // Encoder（动态形状整段编码；静态形状分段合成时逐段编码后直接产出整段 mel）
            let combinedCond = null;
            let xt;
            let segmentedMel = null;
            if (this.useStaticShapes && chunkEnabled) {
                segmentedMel = await this._synthesizeStaticShapeSegments(
                    sequences, totalFrames, ptMelData, ptFrameCount,
                    totalSteps, cfgStrength, cfgRescale,
                    () => {}, 0, 0, abortSignal, '[MultiStream]'
                );
            }
            if (segmentedMel) {
                xt = { data: segmentedMel, dims: [1, totalFrames, MEL_DIM] };
            } else {
                combinedCond = await this._runEncoder(sequences, sequences.tokenCount, totalFrames, ptFrameCount);
                await gpuDrainAdaptive();
                xt = this.randomNoise(totalFrames, MEL_DIM);
            }
            const f0Hz = sequences.f0Hz ? sequences.f0Hz.subarray(0, totalFrames) : null;

            // 分块规划（仅动态形状使用 mel 域分块；静态形状由分段合成处理 2048 限制）
            let chunkPlan = null;
            const planCtx = this._buildChunkPlanCtx(sequences);
            if (chunkEnabled && !this.useStaticShapes) {
                // 边界候选来自 notesToSequences（乐句/音符/音素起点），不再用 F0 斜率：
                // 带颤音的持续音斜率零点就是颤音极值（元音正中间），旧判据会系统性地
                // 切在持续元音中间。见 chunkPlan.js。
                chunkPlan = this._diffusion._planChunks(totalFrames, chunkFrames, overlapFrames, planCtx, { firstChunkFrames, contextMaxFrames });
            }

            // filledNotes[0].start is the first note's start beat within the fragment.
            // notesToSequences generates audio starting from this beat (totalDuration
            // = sum of note durations, NOT including leading silence before the first
            // note). So segAudio[0] corresponds to filledNotes[0].start, not beat 0.
            // firstNoteStartBeat is used to offset the chunk's sampleOffset so that
            // the audio is placed at its correct absolute project position
            // (fragment.startTime + firstNote.start, not fragment.startTime).
            const firstNoteStartBeat = filledNotes[0].start;

            prepared.push({
                fragIdx: frag.sourceFragIdx,
                regionIdx: frag.regionIdx,
                // 分轨路由（计划 4.4）：把来源轨道 id 透传到每个 chunk，渲染层据此
                // 把 chunk 送到对应轨的 GainNode，M/S 才能实时静音/取消静音。
                trackId: frag.trackId || frag.options?.singerId || null,
                volumeEnvelope: volumeEnvelopes[frag.sourceFragIdx],
                regionStartBeat: frag.regionStartBeat,
                regionEndBeat: frag.regionEndBeat,
                startTimeBeat: frag.startTimeBeat,
                durationBeats: frag.durationBeats,
                firstNoteStartBeat,
                bpm,
                xt,
                combinedCond,
                segmentedMel,
                ptMelData,
                ptFrameCount,
                totalFrames,
                f0Hz,
                sequences,
                chunkPlan,
                // 该 region 的分块档位（= 稳态提交帧数），作为缓存条目的 tier：
                // 查找时只接受 tier ≥ 请求档位的条目（小块产物不能冒充大块产物）。
                chunkTier: chunkFrames,
                // 用户选项身份（不含 notes）：与逐块 cond 前缀哈希组合成内容寻址键。
                optionPart: this._audioSegmentation.computeOptionKeyPart(bpm, fragOpts),
                // 逐块 cond 前缀哈希：编辑中间某个音符只让**它之后**的块失效。
                // 在 prepare 阶段算一次（每 region 一遍线性扫描，12k 帧约 10ms），
                // 块查找时只比较覆盖区间内的块值。无分块时不计算（零开销）。
                condBlocks: chunkPlan
                    ? this._computeCondBlocks(combinedCond, ptFrameCount, totalFrames)
                    : null,
                // Cache is scoped to the inference region, not the original
                // fragment. Editing a different region will not invalidate this
                // one, while boundary/context changes produce a different key.
                // melBaseKey 不含 melPostprocess：chunk 缓存的是**原始** mel，
                // 音色曲线修改后 mel 直接复用，仅重跑 vocoder（见 Phase 3 的 mpKey 比对）。
                melBaseKey: [
                    this._computeMelCacheKey(filledNotes, bpm, fragOpts),
                    frag.sourceFragIdx, frag.regionIdx,
                    frag.regionStartBeat, frag.regionEndBeat,
                ].join('|'),
                // 该 region 的 melPostprocess 身份：与 chunk 缓存条目记录的 mpKey
                // 比对，一致才复用缓存音频，否则用缓存的原始 mel 重跑 vocoder。
                mpKey: this._audioSegmentation.computeMelPostprocessHash(fragOpts),
                committedFrames: 0,
                filledNotes,
                // 频谱后处理按 region 各自的曲线（多分片的 melPostprocess 是
                // per-fragment 选项，不能沿用首片段的 this._melPostprocessOptions）
                melPostprocessOptions: normalizeMelPostprocessOptions(fragOpts.melPostprocess),
                segAudio: new Float32Array(totalFrames * HOP_SIZE),
            });
            console.log(`[MultiStream] Fragment ${frag.sourceFragIdx} region ${frag.regionIdx} prepared: ${totalFrames} frames, startTime=${frag.startTimeBeat}beat, firstNoteStart=${firstNoteStartBeat}beat, chunks=${chunkPlan ? chunkPlan.specs.length : 0}`);
        }

        if (prepared.length === 0) {
            return new Float32Array(0);
        }

        // 预计算 maxEndBeat / totalSamples（Phase 3 流式推送 + Phase 4 混合都用到）
        const maxEndBeat = Math.max(...prepared.map(p => p.startTimeBeat + p.durationBeats));
        const totalMixedSamples = Math.ceil((maxEndBeat / bpm) * 60 * SAMPLE_RATE);

        // ===== Phase 2: 构建全局时间顺序 chunk 队列 =====
        // regionStartSec 必须加上 region 自身的时间轴偏移：同一个 fragment 被
        // _splitLongRestRegions() 切成多个 region 时，所有 region 共用 fragment 的
        // startTimeBeat，region 在时间轴上的真实位置只体现在 firstNoteStartBeat
        // （= 该 region 首音符相对 fragment 起点的 beat，见 Phase 1 的注释）。
        // 漏掉这一项时，后段 region 的 chunk 全部按 chunkStart=0 起算，与正在播放的
        // 前段 region 抢推理顺序：后段（时间轴上很靠后）的音频先被合成推送，
        // 而当前 region 的下一块迟迟不到 —— 播放头被 min-frontier 钉在当前 region
        // 末端，UI 一直显示"等待推理"，进度条却已跑到很后面（严重预览延迟）。
        const globalChunks = [];
        for (let pi = 0; pi < prepared.length; pi++) {
            const p = prepared[pi];
            const regionStartSec = (p.startTimeBeat / bpm) * 60 + (p.firstNoteStartBeat / bpm) * 60;
            if (p.chunkPlan) {
                for (let ci = 0; ci < p.chunkPlan.specs.length; ci++) {
                    const spec = p.chunkPlan.specs[ci];
                    // 排序按"本块新音频开始处"（commitStart）；chunkStart 只是上文起点，
                    // 比 commitStart 早一个 context（默认 1s），用它排序会让后段的块
                    // 提前抢占前段的推理顺序。
                    const sortFrame = Number.isFinite(spec.commitStart) ? spec.commitStart : spec.chunkStart;
                    const chunkGlobalTimeSec = regionStartSec + (sortFrame / MEL_FRAME_RATE);
                    globalChunks.push({ prepIdx: pi, chunkIdx: ci, spec, globalTimeSec: chunkGlobalTimeSec, isChunked: true });
                }
            } else {
                // 无分块：整段作为一个"chunk"
                globalChunks.push({ prepIdx: pi, chunkIdx: 0, spec: { chunkStart: 0, chunkEnd: p.totalFrames, currentChunkFrames: p.totalFrames, isFirst: true, isLast: true }, globalTimeSec: regionStartSec, isChunked: false });
            }
        }
        globalChunks.sort((a, b) => a.globalTimeSec - b.globalTimeSec);

        // 每个 region（prepared 条目）最后一个全局 chunk 的 gi：用于给该 region
        // 的最后一个流式 chunk 打 streamLast 标记（渲染层 pacing 用它把该流
        // 从 min-frontier 中退役；见 renderer/audioPlayback.js _streamingStreamEnds）。
        const lastGiPerPrep = new Map();
        for (let gi = 0; gi < globalChunks.length; gi++) {
            lastGiPerPrep.set(globalChunks[gi].prepIdx, gi);
        }

        console.log(`[MultiStream] Global chunk queue: ${globalChunks.length} chunks, time-ordered`);

        // Suppress per-chunk diffusion logs in normal mode; the final
        // [MultiStream] summary line is sufficient. Diagnostic mode
        // still logs every chunk via the suppressDoneLog=false override.
        this._suppressChunkDiffLog = globalChunks.length > 1;

        // 流清单：每个 region 的首 chunk 全局起始采样。随每个 chunk 事件下发，
        // 渲染层据此把 pacing 时钟钉在"尚未开始交付的流"的起点之前——否则
        // 新流的首 chunk 相对共享时钟必然迟到（被迫裁头=丢片段，或移位=错位）。
        const streamManifest = prepared.map(p => ({
            key: `${p.fragIdx}:${p.regionIdx}`,
            trackId: p.trackId || null,
            firstStartSample: Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE) +
                Math.floor((p.firstNoteStartBeat / bpm) * 60 * SAMPLE_RATE),
        }));

        const emitPreparedChunk = (p, chunkInfo) => {
            if (!chunkInfo || !chunkInfo.audio) return;
            // 已推理区间按绝对项目采样坐标上报（sampleOffset/sampleEnd 已是全局位置）。
            if (onInferredRange) {
                const startSec = Number(chunkInfo.sampleOffset) / SAMPLE_RATE;
                const endSec = Number(chunkInfo.sampleEnd) / SAMPLE_RATE;
                if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
                    onInferredRange(startSec, endSec);
                }
            }
            if (!onChunkAudio) return;
            const audio = chunkInfo.audio.slice();
            const fragStartSample = Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE);
            const relativeStartSample = chunkInfo.sampleOffset - fragStartSample;
            const relativeStartBeat = (relativeStartSample / SAMPLE_RATE) * (bpm / 60);
            this._silenceNonVocalRegions(audio, p.filledNotes, bpm, relativeStartBeat);
            applyVolumeEnvelopeInPlace(audio, p.volumeEnvelope, bpm, SAMPLE_RATE, relativeStartSample);
            // trackId 随每个 chunk 下发（streamManifest 与 chunk 两处都带），供渲染层路由。
            const safeChunk = { ...chunkInfo, trackId: p.trackId || null, audio, streamManifest };
            emittedChunks.push({ ...safeChunk, audio: audio.slice() });
            console.log(`[SegInfer][MAIN] chunk emitted | stream=${chunkInfo.streamKey} frag=${p.fragIdx} region=${p.regionIdx} offset=${chunkInfo.sampleOffset} end=${chunkInfo.sampleEnd} samples=${audio.length} streamLast=${!!chunkInfo.streamLast} isLast=${!!chunkInfo.isLast} cached=${!!chunkInfo.cached} t=${Date.now()}`);
            onChunkAudio(safeChunk);
        };

        // ===== Phase 3: 按时间顺序执行 =====
        const totalGlobalChunks = globalChunks.length;
        const progressPerChunk = 100 / totalGlobalChunks;

        for (let gi = 0; gi < globalChunks.length; gi++) {
            const gc = globalChunks[gi];
            const p = prepared[gc.prepIdx];
            // 频谱后处理按 region 切换（_postprocessMel 在 vocoder 调用时读取）
            this._melPostprocessOptions = p.melPostprocessOptions || null;
            throwIfCancelled(abortSignal);

            if (gc.isChunked) {
                // 统一分块引擎：每块提交 [commitStart, chunkEnd)，committed 区间首尾相接。
                //
                // 缓存改为「内容寻址 + 范围覆盖」（stream-v6）：
                //   - 条目按自己的 [xtStart, xtEnd) 存 mel、按 [melStart, melEnd) 存音频；
                //   - 任何被完整覆盖的请求都能命中，于是导出 30 s 块可以直接供预览
                //     10 s 块切片播放（单向：联合推理质量更高，反向不成立）；
                //   - 是否"同一内容"由逐块 cond 前缀哈希 + 选项 sig 判定，不再依赖
                //     整分片的 notes 哈希 —— 改中间一个音符只失效其后的块。
                const spec = gc.spec;
                const query = this._makeChunkCacheQuery(p, spec, totalSteps, cfgStrength, cfgRescale);
                const cachedChunk = this._chunkCacheFind(query);
                const melStartBefore = p.committedFrames;
                let vocMelStart = melStartBefore;
                let vocMelEnd = melStartBefore;
                let audioReusable = false;

                if (cachedChunk) {
                    // 回填本块需要的整段 mel（上文 + 目标），范围由条目覆盖。
                    const srcOff = (spec.chunkStart - cachedChunk.xtStart) * MEL_DIM;
                    const copyLen = (spec.chunkEnd - spec.chunkStart) * MEL_DIM;
                    p.xt.data.set(
                        cachedChunk.mel.subarray(srcOff, srcOff + copyLen),
                        spec.chunkStart * MEL_DIM
                    );
                    p.committedFrames = spec.chunkEnd;
                    vocMelStart = spec.commitStart;
                    vocMelEnd = spec.chunkEnd;
                    // 音频可直接复用：同音色曲线，且条目音频覆盖本块提交区间。
                    audioReusable = cachedChunk.mpKey === p.mpKey
                        && cachedChunk.melStart <= spec.commitStart
                        && cachedChunk.melEnd >= spec.chunkEnd;
                    // 固定种子可复现性：命中缓存跳过本块 diffusion（含其
                    // randomNoise(commitFrames) 消耗），必须补推相同次数的 RNG，
                    // 否则后续未命中块的噪声流与全量重算不同。
                    const skippedFrames = Number.isFinite(spec.commitFrames)
                        ? spec.commitFrames : (spec.chunkEnd - spec.commitStart);
                    this._diffusion.advanceNoise(skippedFrames, MEL_DIM);
                }

                if (audioReusable) {
                    const audioOff = (spec.commitStart - cachedChunk.melStart) * HOP_SIZE;
                    const audioLen = (spec.chunkEnd - spec.commitStart) * HOP_SIZE;
                    const chunkAudio = cachedChunk.audio.subarray(audioOff, audioOff + audioLen);
                    const segSampleOffset = spec.commitStart * HOP_SIZE;
                    p.segAudio.set(chunkAudio, segSampleOffset);
                    if (onChunkAudio) {
                        const fragStartSample = Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE);
                        const firstNoteOffsetSample = Math.floor((p.firstNoteStartBeat / bpm) * 60 * SAMPLE_RATE);
                        emitPreparedChunk(p, {
                            chunkIndex: gi,
                            sampleOffset: fragStartSample + firstNoteOffsetSample + segSampleOffset,
                            sampleEnd: fragStartSample + firstNoteOffsetSample + segSampleOffset + chunkAudio.length,
                            audio: chunkAudio,
                            totalSamples: totalMixedSamples,
                            isLast: gi === globalChunks.length - 1,
                            streamKey: `${p.fragIdx}:${p.regionIdx}`,
                            streamLast: gc.chunkIdx === p.chunkPlan.specs.length - 1,
                            cached: true,
                        });
                    }
                    onProgress(Math.min(100, (gi + 1) * progressPerChunk));
                    console.log(`[MultiStream][chunk-cache] hit fragment=${p.fragIdx} region=${p.regionIdx} chunk=${gc.chunkIdx} tier=${cachedChunk.tier}`);
                    continue;
                }

                if (!cachedChunk) {
                    // 分块路径：执行 single diffusion chunk
                    const ctx = {
                        sessions: this.sessions,
                        xt: p.xt,
                        ptMelData: p.ptMelData,
                        ptFrameCount: p.ptFrameCount,
                        combinedCond: p.combinedCond,
                        totalSteps, cfgStrength, cfgRescale,
                        isFP16: this.diffStepIsFP16,
                        useStaticShapes: this.diffStepStaticShapes,
                        overlap: p.chunkPlan.overlap,
                        // 已提交帧数：_runSingleDiffusionChunk 用它断言"上文一定是
                        // 真实已提交 mel"，否则会把初始化噪声当上下文（极难定位）。
                        committedFrames: p.committedFrames,
                        // 透传用户选择的推理参数，否则 _runSingleDiffusionChunk → runDiffusionLoop
                        // 会 fallback 到默认值，导致多分片与单片段输出不一致
                        samplerName: this._currentSamplerName,
                        cfgScheduleOpts: this._currentCfgScheduleOpts,
                        dynamicThresholdOpts: this._currentDynamicThresholdOpts,
                        abortSignal,
                        // 逐 chunk 日志静默：多 chunk 流式合成时由 _suppressChunkDiffLog 控制，
                        // diagnosticMode 仍会强制输出（runDiffusionLoop 内部检查）。
                        suppressDoneLog: !!this._suppressChunkDiffLog,
                    };
                    const { newCommitted } = await this._diffusion._runSingleDiffusionChunk(
                        ctx, spec, onProgress,
                        gi * progressPerChunk, progressPerChunk
                    );
                    vocMelStart = melStartBefore;
                    vocMelEnd = newCommitted;
                }

                if (vocMelEnd > vocMelStart) {
                    const melStart = vocMelStart;
                    const melEnd = vocMelEnd;
                    const fragStartSample = Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE);
                    // segAudio[0] corresponds to filledNotes[0].start (first note's
                    // start within fragment), not beat 0. Add firstNoteOffsetSample
                    // so chunk's sampleOffset reflects the audio's true absolute
                    // project position (fragment.startTime + firstNote.start).
                    const firstNoteOffsetSample = Math.floor((p.firstNoteStartBeat / bpm) * 60 * SAMPLE_RATE);
                    const segSampleOffset = melStart * HOP_SIZE;
                    const isLastGlobalChunk = gi === globalChunks.length - 1;

                    // 透传流式回调：vocoder 内部 chunk 完成时立即推送。
                    const vocoderOnChunk = onChunkAudio ? (chunkInfo) => {
                        try {
                            emitPreparedChunk(p, {
                                chunkIndex: gi,
                                sampleOffset: fragStartSample + firstNoteOffsetSample + segSampleOffset + chunkInfo.sampleOffset,
                                sampleEnd: fragStartSample + firstNoteOffsetSample + segSampleOffset + chunkInfo.sampleEnd,
                                audio: chunkInfo.audio,
                                totalSamples: totalMixedSamples,
                                isLast: isLastGlobalChunk && chunkInfo.isLast,
                                streamKey: `${p.fragIdx}:${p.regionIdx}`,
                                streamLast: gi === lastGiPerPrep.get(gc.prepIdx) && chunkInfo.isLast,
                            });
                        } catch (e) {
                            console.warn(`[MultiStream] onChunkAudio error: ${e.message}`);
                        }
                    } : null;

                    // 频谱后处理对齐：region mel 第 0 帧 = firstNoteStartBeat（绝对拍），
                    // 载荷锚在分片首音符 → 基础偏移 + chunk 相对帧；窗口化处理读取
                    // 完整 mel 的真实邻居（右侧仅最后一个 diffusion chunk 启用）。
                    const _melBaseOffset = this._melPostprocessFrameOffset(p.firstNoteStartBeat);
                    // 带左邻上文：把该 chunk 的 context 帧一并喂给 vocoder，消除逐次
                    // vocode 在接缝处的零填充边缘（旧实现每个接缝都有 40~80ms 凹陷）。
                    // context 起点直接用 spec.chunkStart（已吸附到音符起点）。
                    const segAudio = await this._runVocoderChunkedWithContext(
                        p.xt.data, melStart, melEnd,
                        spec.chunkStart,
                        p.f0Hz, vocoderOnChunk,
                        _melBaseOffset,
                        { fullMel: p.xt.data, totalFrames: p.totalFrames, payloadBase: _melBaseOffset, rightFinal: !!spec.isLast },
                    );

                    // 存储到分片音频（用于 Phase 4 混合；流式播放已由 vocoderOnChunk 推送，不重复推送）
                    const copyLen = Math.min(segAudio.length, p.segAudio.length - segSampleOffset);
                    p.segAudio.set(segAudio.subarray(0, copyLen), segSampleOffset);

                    if (cachedChunk) {
                        // 命中但音色曲线变了（或条目音频未覆盖本块提交区间）：
                        // 若范围完全一致就就地更新音频与 mpKey，否则单独存一条新条目
                        // （绝不去改写一条范围更大的条目，否则会污染其它块的命中）。
                        const sameRange = cachedChunk.melStart === melStart && cachedChunk.melEnd === melEnd;
                        if (sameRange) {
                            this._updateChunkCacheEntry(cachedChunk, {
                                audio: segAudio.slice(0, copyLen),
                                mpKey: p.mpKey,
                            });
                            console.log(`[MultiStream][chunk-cache] mel reused, vocoder re-run fragment=${p.fragIdx} region=${p.regionIdx} chunk=${gc.chunkIdx}`);
                        } else {
                            this._chunkCachePut({
                                ...query,
                                melStart,
                                melEnd,
                                xtStart: spec.chunkStart,
                                xtEnd: spec.chunkEnd,
                                mel: p.xt.data.slice(spec.chunkStart * MEL_DIM, spec.chunkEnd * MEL_DIM),
                                audio: segAudio.subarray(0, copyLen),
                                mpKey: p.mpKey,
                            });
                        }
                    } else {
                        // Commit before the next cancellation check. Store mel for the whole
                        // window (including the left context, which the next lookup needs) and
                        // audio for the committed range only.
                        this._chunkCachePut({
                            ...query,
                            melStart,
                            melEnd,
                            xtStart: spec.chunkStart,
                            xtEnd: spec.chunkEnd,
                            mel: p.xt.data.slice(spec.chunkStart * MEL_DIM, spec.chunkEnd * MEL_DIM),
                            audio: segAudio.subarray(0, copyLen),
                            mpKey: p.mpKey,
                        });
                    }
                    p.committedFrames = melEnd;
                }
            } else {
                // 无分块路径：整段 diffusion + vocoder
                // Task 15: set per-fragment F0 curve for F0-aware chunked diffusion.
                this._currentPitchCurveF0 = p.f0Hz || null;
                // 分块边界候选按分片切换（同一实例字段在 Phase 3 交错推理时复用，
                // 所以必须逐块重设，不能依赖 prepare 阶段的残留值）。
                this._currentChunkPlanCtx = this._buildChunkPlanCtx(p.sequences);
                // 静态形状分段合成：p.xt.data 已是逐段拼接好的完整 mel，无需再扩散。
                if (!p.segmentedMel) {
                    // region 级 mel 缓存：音色曲线（melPostprocess）修改时原始 mel
                    // 直接复用，跳过 diffusion，仅重跑 vocoder。
                    const cachedRegionMel = this._melCacheGet(p.melBaseKey);
                    if (cachedRegionMel && cachedRegionMel.frames === p.totalFrames) {
                        p.xt.data.set(cachedRegionMel.mel, 0);
                        console.log(`[MultiStream] region mel cache hit: fragment=${p.fragIdx} region=${p.regionIdx} (vocoder only)`);
                    } else {
                        await this._runDiffusionLoop(p.xt, p.totalFrames, p.ptMelData, p.ptFrameCount, p.combinedCond, totalSteps, cfgStrength, cfgRescale, onProgress, gi * progressPerChunk, progressPerChunk, null, abortSignal);
                        this._melCachePut(p.melBaseKey, { mel: p.xt.data, frames: p.totalFrames });
                    }
                    await gpuDrainAdaptive();
                }
                const fragStartSample = Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE);
                // 同分块路径：segAudio[0] 对应 filledNotes[0].start，需加 firstNoteOffsetSample
                const firstNoteOffsetSample = Math.floor((p.firstNoteStartBeat / bpm) * 60 * SAMPLE_RATE);
                const isLastGlobalChunk = gi === globalChunks.length - 1;
                const vocoderOnChunk = onChunkAudio ? (chunkInfo) => {
                    try {
                        emitPreparedChunk(p, {
                            chunkIndex: gi,
                            sampleOffset: fragStartSample + firstNoteOffsetSample + chunkInfo.sampleOffset,
                            sampleEnd: fragStartSample + firstNoteOffsetSample + chunkInfo.sampleEnd,
                            audio: chunkInfo.audio,
                            totalSamples: totalMixedSamples,
                            isLast: isLastGlobalChunk && chunkInfo.isLast,
                            streamKey: `${p.fragIdx}:${p.regionIdx}`,
                            streamLast: gi === lastGiPerPrep.get(gc.prepIdx) && chunkInfo.isLast,
                        });
                    } catch (e) {
                        console.warn(`[MultiStream] onChunkAudio error: ${e.message}`);
                    }
                } : null;
                // 非分块：整段 region mel 可用，窗口化处理退化为整段处理（左右都有真实边界）
                const _melBaseOffset = this._melPostprocessFrameOffset(p.firstNoteStartBeat);
                const segAudio = await this._runVocoderChunkedForSegment(
                    p.xt.data, p.totalFrames, p.f0Hz, vocoderOnChunk,
                    _melBaseOffset,
                    { fullMel: p.xt.data, totalFrames: p.totalFrames, startFrame: 0, payloadBase: _melBaseOffset, rightFinal: true },
                );
                const copyLen = Math.min(segAudio.length, p.segAudio.length);
                p.segAudio.set(segAudio.subarray(0, copyLen), 0);

                p.committedFrames = p.totalFrames;
            }

            onProgress(Math.round((gi + 1) * progressPerChunk));
        }

        // ===== Phase 4: 混合所有分片音频 =====
        // 完整性自检（与 runDiffusionLoopChunked 末尾的断言等价）：某个 region 若
        // 因 chunkPlan 非单调 / vocoder 提前返回导致 committedFrames 未达
        // totalFrames，对应区间会在 segAudio 里保持全零 → 静音，静默失败比报错
        // 更难排查。混合前显式断言。
        for (const p of prepared) {
            if (p.committedFrames !== p.totalFrames) {
                throw new Error(
                    `Multi-stream synthesis incomplete: fragment=${p.fragIdx} region=${p.regionIdx} ` +
                    `committed ${p.committedFrames}/${p.totalFrames} frames`
                );
            }
        }
        const mixedAudio = new Float32Array(totalMixedSamples);
        const hasVolume = prepared.some(p => p.volumeEnvelope);
        let _badSamples = 0;
        const mixRegions = (withVolume) => {
            for (const p of prepared) {
                const firstNoteOffsetSample = Math.floor((p.firstNoteStartBeat / bpm) * 60 * SAMPLE_RATE);
                const startSample = Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE) + firstNoteOffsetSample;
                if (withVolume) {
                    applyVolumeEnvelopeInPlace(p.segAudio, p.volumeEnvelope, bpm, SAMPLE_RATE, firstNoteOffsetSample);
                } else {
                    this._silenceNonVocalRegions(p.segAudio, p.filledNotes, bpm, p.firstNoteStartBeat);
                }
                const length = Math.min(p.segAudio.length, totalMixedSamples - startSample);
                for (let i = 0; i < length; i++) mixedAudio[startSample + i] += p.segAudio[i];
            }
            let peakIndex = 0;
            for (let i = 0; i < mixedAudio.length; i++) {
                if (!Number.isFinite(mixedAudio[i])) { mixedAudio[i] = 0; _badSamples++; }
                if (hasVolume && Math.abs(mixedAudio[i]) > Math.abs(mixedAudio[peakIndex])) peakIndex = i;
            }
            return peakIndex;
        };

        // 与顺序播放一样，先做成品响度归一化，再施加 VOL，否则 −14 LUFS
        // 会抵消整片衰减。归一化是统一增益；用原峰值点读出系数，复用混音
        // 缓冲重混，避免为长工程再分配一份整轨 PCM。无自动化时仍只混一次。
        const peakIndex = mixRegions(false);
        const dryPeak = mixedAudio[peakIndex];
        applyFinalOutputGain(mixedAudio, SAMPLE_RATE);
        if (hasVolume) {
            const outputGain = dryPeak ? mixedAudio[peakIndex] / dryPeak : 1;
            mixedAudio.fill(0);
            const wetPeakIndex = mixRegions(true);
            const wetPeak = Math.abs(mixedAudio[wetPeakIndex]);
            // 减弱一轨也可能解除相消，仍须防止叠加削波。
            const gain = wetPeak ? Math.min(outputGain, 0.95 / wetPeak) : 1;
            if (gain !== 1) {
                for (let i = 0; i < mixedAudio.length; i++) mixedAudio[i] *= gain;
            }
        }
        if (_badSamples > 0) {
            console.error(`[MultiStream] mixed audio contained ${_badSamples} non-finite samples — zeroed and NOT cached`);
        }

        this._multiStreamResultCache = _badSamples > 0 ? null : {
            key: multiStreamCacheKey,
            audio: mixedAudio.slice(),
            // emitPreparedChunk 已在移交回调之前保留私有 PCM，重放时才再复制。
            chunks: emittedChunks,
        };
        console.log(`[SegInfer][MAIN] synthesis complete | fragments=${prepared.length} chunks=${globalChunks.length} samples=${totalMixedSamples} t=${Date.now()}`);
        onProgress(100);
        await this._recreateHeavySessionsAfterSynthesis();
        return mixedAudio;
    }

    async _synthesizeImpl(notes, bpm, options = {}) {
        if (!this.initialized) {
            await this.init();
        }
        await this.ensureAllModelsLoaded();
        // 固定噪声种子：必须在锁内（本函数）设置，确保设置后到扩散开始之间
        // 没有另一条合成交替推进 RNG。显式 options.seed（测量用途）优先于设置。
        if (Number.isFinite(options.seed)) {
            this._diffusion.setNoiseSeed(options.seed);
        } else {
            this._applyFixedNoiseSeedSetting();
        }
        // Reset per-call F0 cache so a stale F0 from a previous synthesis cannot leak into SiFiGAN vocoder input
        this._currentF0Hz = null;
        // 每轮合成重置"扩散已产出非有限值"标记：它属于单次任务的状态，
        // 跨任务继承会让上一轮失败把这一轮（可能已经换到 DML）也判死。
        this._diffusion.resetBlacklist();
        // Task 15: reset per-frame F0 curve for F0-aware chunked diffusion.
        this._currentPitchCurveF0 = null;
        // 每次合成入口重置 prompt token 序列，避免上一轮歌手的标注残留。
        this._currentPromptSeq = null;
        const onProgress = options.onProgress || (() => {});
        // 已推理时间区间回调（秒，相对本次合成输入的时间轴）：长片段流式分块 /
        // 多 segment 乱序推理（playhead 优先）完成一块就上报一块，供界面按真实
        // 时间位置把已推理部分标绿。
        const onInferredRange = typeof options.onInferredRange === 'function' ? options.onInferredRange : null;
        const abortSignal = options.abortSignal || null;
        throwIfCancelled(abortSignal);
        const f0Envelope = options.f0Envelope || null;
        // score = 不给 f0 条件，音高只由 note_pitch 提供（官方 control="score"）。
        // 每次入口都显式赋值（而不是只在 score 时写），否则上一段的 score 会残留
        // 到下一条请求上，把 manual 分片静默唱成"无 F0"。
        this._pitchControlMode = options.pitchControl === 'score' ? 'score' : 'manual';
        const pitchCurveF0 = this._pitchControlMode === 'score' ? null : (options.pitchCurveF0 || null);
        const refAudioWavBuffer = options.refAudioWavBuffer || null;
        const totalSteps = options.nSteps || DEFAULT_DIFF_STEPS;
        const cfgStrength = options.cfg !== undefined ? options.cfg : CFG_STRENGTH;
        const cfgRescale = options.cfgRescale !== undefined ? options.cfgRescale : CFG_RESCALE;
        const autoShift = options.autoShift || false;
        const pitchShift = options.pitchShift || 0;
        const npuDiffBatchSize = options.npuDiffBatchSize || 4;
        const npuVocoderBatchSize = options.npuVocoderBatchSize || 2;
        const onChunkAudio = options.onChunkAudio || null;
        // 优先推理时间点（秒，相对本次合成的 0 起点）——自动实时推理传入编辑器的
        // 播放进度条位置。0 / 非法值 = 不指定，退化为"第一个改动位置"。
        // 详见多 segment 区的 order 计算注释。
        const priorityTimeSec = Number.isFinite(options.priorityTimeSec) ? options.priorityTimeSec : 0;

        // 求解器名称（透传到 _runDiffusionLoop → diffusion.js）
        this._currentSamplerName = options.sampler || DEFAULT_SOLVER;
        // Q-Drift 漂移校正开关（预览/导出各自独立，由调用方按路径传入）
        this._currentQDriftEnabled = options.qdrift === true;
        // Task 11: CFG 强度曲线调度（透传到 _runDiffusionLoop → diffusion.js）
        this._currentCfgScheduleOpts = {
            mode: options.cfgScheduleMode || 'constant',
            cfgStrengthStart: options.cfgStrengthStart ?? null,
            keyframes: options.cfgScheduleKeyframes ?? null,
        };
        // Dynamic thresholding (Imagen, arXiv:2205.11487): per-frame percentile clipping
        // of CFG-predicted mel before rescale. Prevents over-exposure at high CFG.
        this._currentDynamicThresholdOpts = options.dynamicThresholdEnabled
            ? { enabled: true, percentile: options.dynamicThresholdPercentile ?? 0.995 }
            : null;
        // 统一分块引擎：**默认开启**（长序列不再依赖"20s 分数级重叠切分 + 2s 双唱"）。
        // 只有调用方显式传 false 才关闭（预览设置里的开关仍按原语义生效）。
        // 默认 chunk 1000 帧 = 20s：与旧的分段粒度等价，但接缝改为"上文条件续接"。
        this._currentDiffStepChunkOpts = {
            enabled: options.diffStepChunk !== false,
            chunkFrames: options.diffStepChunkFrames || 1500,
            overlapFrames: options.diffStepOverlapFrames !== undefined ? options.diffStepOverlapFrames : CHUNK_CONTEXT_MIN_FRAMES,
            firstChunkFrames: Number.isFinite(options.diffStepFirstChunkFrames) ? options.diffStepFirstChunkFrames : 0,
            contextMaxFrames: Number.isFinite(options.diffStepContextMaxFrames) ? options.diffStepContextMaxFrames : CHUNK_CONTEXT_MAX_FRAMES,
        };
        // 频谱后处理（分片编辑器"音色 → 频谱"曲线）：在 vocoder 之前作用于 mel。
        // 无参数时归一化返回 null，后续 _postprocessMel 走零开销快路径。
        this._melPostprocessOptions = normalizeMelPostprocessOptions(options.melPostprocess);

        const filledNotes = this._fillNoteGaps(notes, bpm);

        // 一次算出 synth/mel 两个缓存键，共享昂贵的 optionKeyPart（参考音频/F0/prompt 哈希）。
        // 旧实现 computeSynthCacheKey + computeMelCacheKey 各算一遍这段哈希，缓存命中检查
        // 便付出双倍成本 —— 表现为「命中缓存仍有可见延迟」。
        // melKey 不含 melPostprocess（音色曲线只改 vocoder 输入，diffstep 产物与它无关）。
        const { synthKey: cacheKey, melKey } = this._computeCacheKeyPair(notes, bpm, options);
        const cachedAudio = this._synthCacheGet(cacheKey);
        if (cachedAudio) {
            console.warn(`[OnnxSVSPipeline] >>> CACHE HIT <<< key=${cacheKey.substring(0, 32)}... | Returning CACHED audio, vocoder will NOT run! (Clear cache: switch model or restart app)`);
            onProgress(100);
            // 流式消费方（分片编辑器）需要 chunk 才能"边收边播"；整段直接返回
            // 会让它退化成"等完整缓冲再开播"（见 _emitCachedAudioAsChunks 注释）。
            this._emitCachedAudioAsChunks(cachedAudio, onChunkAudio);
            return cachedAudio;
        }
        console.log(`[OnnxSVSPipeline] Cache MISS (key=${cacheKey.substring(0, 32)}...), running full synthesis pipeline`);

        let currentProgress = 0;
        onProgress(currentProgress);

        // targetNotePitches 在 autoShift 与手动 pitchShift 两种模式下都需要：
        // JP pitch 范围保护（_clampJpPitchRange）无论 autoShift 是否启用都生效，
        // 因此提前在外层作用域计算，避免 "targetNotePitches is not defined"。
        const targetNotePitches = [];
        for (const note of filledNotes) {
            if (note.pitch >= 1) targetNotePitches.push(note.pitch);
        }

        let f0Shift = 0;
        if (autoShift && pitchShift === 0) {
            const targetF0 = this.buildF0FrameSequence(filledNotes, bpm, f0Envelope, pitchCurveF0);
            const targetNonZero = [];
            for (let i = 0; i < targetF0.length; i++) {
                if (targetF0[i] > 0) targetNonZero.push(targetF0[i]);
            }

            let refF0 = null;
            if (refAudioWavBuffer) {
                try {
                    // 优先使用外部 RMVPE 提取器（精度更高），失败回退自相关
                    refF0 = await this._extractRefF0WithFallback(refAudioWavBuffer, options.refF0Extractor || null);
                } catch (e) {
                    console.warn('[OnnxSVSPipeline] Reference audio F0 extraction failed:', e.message);
                }
            }

            if (refF0 && refF0.length > 0) {
                const refNonZero = [];
                for (let i = 0; i < refF0.length; i++) {
                    if (refF0[i] > 0) refNonZero.push(refF0[i]);
                }
                if (refNonZero.length > 0 && targetNonZero.length > 0) {
                    const refMedian = this._median(refNonZero);
                    const targetMedian = this._median(targetNonZero);
                    f0Shift = Math.round(Math.log2(refMedian / targetMedian) * 1200 / 100);
                } else if (targetNotePitches.length > 0) {
                    const refNotePitches = await this._extractRefNotePitchesAsync(refAudioWavBuffer);
                    if (refNotePitches && refNotePitches.length > 0) {
                        const refMedianPitch = this._median(refNotePitches);
                        const targetMedianPitch = this._median(targetNotePitches);
                        f0Shift = Math.round(refMedianPitch - targetMedianPitch);
                    }
                }
            } else if (targetNotePitches.length > 0) {
                const refNotePitches = options.refNotePitches || null;
                if (refNotePitches && refNotePitches.length > 0) {
                    const refMedianPitch = this._median(refNotePitches);
                    const targetMedianPitch = this._median(targetNotePitches);
                    f0Shift = Math.round(refMedianPitch - targetMedianPitch);
                }
            }

            // 限制 f0Shift 范围，防止偏移后音高超出模型/vocoder 训练分布导致 OOD。
            // 根因：autoShift 基于全局中位数计算单一 f0Shift，当分片内音高跨度大时，
            //   极端音符偏移后会超出 vocoder f0 有效范围（SiFiGAN 对 f0 敏感，过高
            //   导致激励畸变→口齿不清）或 encoder pitch embedding 训练范围。
            const clampedShift = this._clampAutoShift(f0Shift, targetNotePitches);
            if (clampedShift !== f0Shift) {
                console.log(`[OnnxSVSPipeline] autoShift clamped: ${f0Shift} → ${clampedShift}`);
                f0Shift = clampedShift;
            }
        } else {
            f0Shift = pitchShift;
        }

        // JP pitch 范围保护：无论 autoShift 还是手动 pitchShift 都生效。
        // 根因：JSUT 训练数据全部 pitch=60，JP 专属模块（cond_emb/diff_step/preflow）
        // 只在有限 pitch 范围微调，OOD pitch → cond_embedding 异常 → 音素错乱。
        // 即使 f0Shift=0，如果音符本身超出 [48,84] 也需要 auto-transpose。
        if (this.languageOverride === 'ja' && targetNotePitches && targetNotePitches.length > 0) {
            const jpClamped = this._clampJpPitchRange(f0Shift, targetNotePitches);
            if (jpClamped !== f0Shift) {
                console.log(`[OnnxSVSPipeline] JP pitch range clamped: ${f0Shift} → ${jpClamped} (effective pitch kept in [48,84])`);
                f0Shift = jpClamped;
            }
        }

        let ptMelData = null;
        let ptFrameCount = 0;
        let promptSeq = null;

        if (refAudioWavBuffer) {
            try {
                const melResult = await this._extractRefMelOnnx(refAudioWavBuffer);
                ptMelData = melResult.data;
                ptFrameCount = melResult.frames;
                console.log(`[OnnxSVSPipeline] Reference audio mel: ${ptFrameCount}frames`);
            } catch (_err) {
                try {
                    const melResult = await this._extractRefMelAsync(refAudioWavBuffer);
                    ptMelData = melResult.data;
                    ptFrameCount = melResult.frames;
                } catch (_err2) {
                    // JS fallback also failed, use zero prompt
                }
            }
            // 用 .sxssinger 的歌词/MIDI/F0 构建 prompt token 序列，并把参考 mel
            // 裁到同一时间窗。无标注时 promptSeq=null，保持旧的 cond=0 行为。
            const promptInfo = this._buildPromptCond(options, ptMelData, ptFrameCount, f0Shift);
            promptSeq = promptInfo.promptSeq;
            ptMelData = promptInfo.ptMelData;
            ptFrameCount = promptInfo.ptFrameCount;
            // Diagnostic cap (CLI --max-prompt-frames): keep the first N prompt
            // frames, matching the qdrift-conds export convention. Used to
            // isolate long-reference-prompt effects on long target sequences.
            if (!promptSeq && Number.isInteger(options.maxPromptFrames) && options.maxPromptFrames > 0
                && ptFrameCount > options.maxPromptFrames) {
                console.log(`[OnnxSVSPipeline] Reference mel capped: ${ptFrameCount} -> ${options.maxPromptFrames}frames (diagnostic)`);
                ptMelData = ptMelData.subarray(0, options.maxPromptFrames * MEL_DIM);
                ptFrameCount = options.maxPromptFrames;
            }
        }

        const segments = this._buildVocalSegments(filledNotes, bpm);
        if (segments.length === 0) {
            onProgress(100);
            return new Float32Array(0);
        }

        if (segments.length === 1) {
            const seg = segments[0];
            let segNotes = seg.notes || filledNotes;

            // 单 note 上下文 padding：单 note 时 fillNoteGaps 不补 rest，导致 token 序列极短
            // （仅 [PAD,BOW,ph,EOW]）、noteTypeSeq 单一、mel2token 无 PAD 静音参考帧。
            // 这对 diffusion/preflow 是 OOD 输入，合成质量差（"意义不明的声音"）。
            // 修复：单 note 时在前后各加 1 拍 rest note，提供 token 多样性与静音参考帧，
            // 合成后截取有效音频。
            let contextPadding = null;
            let pitchCurveOffsetSec = 0;
            if (segNotes.length === 1) {
                const REST_BEATS = 1;
                const originalNote = segNotes[0];
                const restNote = { lyric: '', pitch: 0, start: 0, duration: REST_BEATS };
                const shiftedNote = { ...originalNote, start: REST_BEATS };
                const tailRest = { lyric: '', pitch: 0, start: REST_BEATS + originalNote.duration, duration: REST_BEATS };
                segNotes = [restNote, shiftedNote, tailRest];
                // 与 notesToSequences 的帧网格同式（round(累计秒 * fps)）：旧实现
                // 对休止/有效帧都用 floor，fps 非整数时（如 90 BPM→33.33）会把
                // 有效区尾截短 1 帧，单音符分片丢 20 ms 字尾/收音。
                const contextFps = SAMPLE_RATE / HOP_SIZE;
                const restFrames = Math.round((REST_BEATS / bpm) * 60 * contextFps);
                const validFrames = Math.max(1,
                    Math.round(((REST_BEATS + originalNote.duration) / bpm) * 60 * contextFps) - restFrames);
                contextPadding = { offsetFrames: restFrames, validFrames };
                // 修复：context padding 将 note 的 start 偏移到 REST_BEATS，需要补偿 pitchCurveOffsetSec
                // 让 notesToSequences 正确索引绝对时间的 pitchCurveF0，否则 f0 错位 → 沙哑声音。
                pitchCurveOffsetSec = ((originalNote.start - REST_BEATS) / bpm) * 60;
                console.log(`[OnnxSVSPipeline] Single-note context padding: +${restFrames} rest frames before/after`);
            }

            // 频谱后处理时间对齐：mel 第 0 帧对应 segNotes[0].start（contextPadding
            // 时是垫入的前置休止 = 拍 0），载荷锚在分片首音符 → 单音符 padding 时
            // 偏移为负（曲线向 0 夹紧，休止区沿用曲线首值）。
            const _melBaseOffset = this._melPostprocessFrameOffset(segNotes.length > 0 ? segNotes[0].start : 0);

            const sequences = this.notesToSequences(segNotes, bpm, f0Envelope, pitchCurveF0, f0Shift, pitchCurveOffsetSec);
            this._currentChunkPlanCtx = this._buildChunkPlanCtx(sequences);
            let totalFrames = sequences.f0Ids.length;

            if (totalFrames === 0) {
                return [];
            }

            if (totalFrames > MAX_SAFE_FRAMES) {
                console.warn(`[OnnxSVSPipeline] Frame count ${totalFrames} exceeds safe limit ${MAX_SAFE_FRAMES}, truncating`);
                sequences.f0Ids = sequences.f0Ids.subarray(0, MAX_SAFE_FRAMES);
                sequences.mel2token = sequences.mel2token.subarray(0, MAX_SAFE_FRAMES);
                totalFrames = MAX_SAFE_FRAMES;
            }

            if (!ptMelData || ptFrameCount === 0) {
                ptFrameCount = Math.min(50, Math.max(10, Math.floor(totalFrames * 0.1)));
                ptMelData = new Float32Array(ptFrameCount * MEL_DIM);
            }

            // NPU 静态形状模型限制：ptFrameCount+totalFrames 不得超过 NPU_STATIC_SEQ_LEN。
            // 大 ref prompt（>50 帧）时按 Math.min(ptFrameCount,50) 预留 target 会不足预留，
            // 导致 diffstep 拼接 offset overflow；统一用实际 ptFrameCount 预留 target 帧。
            // 启用静态形状分段合成时跳过整段钳制，由 _synthesizeStaticShapeSegments 逐段承载限制。
            const _staticSegEnabled = this.useStaticShapes &&
                (this._currentDiffStepChunkOpts && this._currentDiffStepChunkOpts.enabled === true);
            if (this.useStaticShapes && !_staticSegEnabled) {
                const budget = this._staticSeqBudget();
                if (ptFrameCount + totalFrames > budget) {
                    const clamped = this._clampStaticShapeFrames(sequences, ptFrameCount, ptMelData, totalFrames, '[Synthesis]', budget);
                    totalFrames = clamped.totalFrames;
                    ptFrameCount = clamped.ptFrameCount;
                    ptMelData = clamped.ptMelData;
                }
            }
            // diff_step 模型容量兜底：prompt+target 总长 <=8192（烘焙 rope 表
            // 行数，超限时 Slice 行数不足会广播失败）。优先只截 prompt，目标乐句
            // 保持整段连续去噪，无拼接边界。
            if (!this.useStaticShapes) {
                const seqClamped = this._clampDiffStepMaxFrames(sequences, ptFrameCount, ptMelData, totalFrames, '[Synthesis]');
                totalFrames = seqClamped.totalFrames;
                ptFrameCount = seqClamped.ptFrameCount;
                ptMelData = seqClamped.ptMelData;
            }

            promptSeq = this._finalizePromptSeq(promptSeq, ptFrameCount);
            this._currentPromptSeq = promptSeq;

            console.log(`[OnnxSVSPipeline] Synthesis params: frames=${totalFrames}, tokens=${sequences.tokenCount}, steps=${totalSteps}, cfg=${cfgStrength}, f0Shift=${f0Shift}`);

            currentProgress = 30;
            onProgress(currentProgress);

            // INT8 静态形状 + 分段合成：逐段 encoder+diffstep 直接产出整段 mel
            let segMel = null;
            if (_staticSegEnabled) {
                segMel = await this._synthesizeStaticShapeSegments(
                    sequences, totalFrames, ptMelData, ptFrameCount,
                    totalSteps, cfgStrength, cfgRescale,
                    (p) => onProgress(Math.round(40 + p * 0.5)), 40, 50, abortSignal, '[Synthesis]'
                );
            }
            let combinedCond = null;
            let xt;
            // mel 级缓存命中：跳过 encoder+diffusion（GPU 重活），仅重跑 vocoder。
            // 触发场景：只改了音色曲线（melPostprocess）——原始 mel 与上次完全相同。
            let melCacheHit = false;
            if (segMel) {
                xt = { data: segMel, dims: [1, totalFrames, MEL_DIM] };
            } else {
                const cachedMel = this._melCacheGet(melKey);
                if (cachedMel && cachedMel.frames === totalFrames) {
                    xt = { data: cachedMel.mel, dims: [1, totalFrames, MEL_DIM] };
                    melCacheHit = true;
                    console.log('[OnnxSVSPipeline] >>> MEL CACHE HIT <<< skipping encoder+diffusion (vocoder only)');
                } else {
                    combinedCond = await this._runEncoder(sequences, sequences.tokenCount, totalFrames, ptFrameCount);
                    // GPU 排空点：encoder→diffusion 切换前等待 DML 回收 encoder 的 GPU 资源
                    await gpuDrainAdaptive();
                    xt = this.randomNoise(totalFrames, MEL_DIM);
                }
            }

            // 提前设置 F0（分块流式路径在 diffusion 期间就需要 F0 片段）
            this._currentF0Hz = sequences.f0Hz ? sequences.f0Hz.subarray(0, totalFrames) : null;
            // Task 15: same per-frame F0 curve drives F0-aware chunked diffusion
            // boundary selection in _runDiffusionLoop → runDiffusionLoopChunked.
            this._currentPitchCurveF0 = this._currentF0Hz;
            // 单 segment 路径流式推送：仅在没有 contextPadding 截取时启用，避免 totalSamples 不一致
            const singleSegOnChunk = onChunkAudio && !contextPadding ? onChunkAudio : null;

            // 检测是否走分块流式路径（diffusion chunk + 即时 vocoder）
            const chunkOpts = this._currentDiffStepChunkOpts;
            // _planChunks 内部用 safeChunk = Math.max(50, chunkFrames)，当 safeChunk >=
            // totalFrames 时返回 null（回退到整段 runDiffusionLoop，不触发 onChunkMel）。
            // 若此处仅检查 totalFrames > chunkFrames，当 chunkFrames < 50 且
            // chunkFrames < totalFrames <= 50 时会进入流式路径但 _planChunks 返回 null，
            // 导致 segmentAudios 为空、audioData 全零（静音）。因此条件必须与
            // _planChunks 的 safeChunk 逻辑一致。
            const safeChunkFrames = Math.max(50, Math.floor(chunkOpts?.chunkFrames || 0));
            // mel 命中时不走分块流式扩散：没有 diffusion 要跑，直接整段 vocoder
            //（调用方对"无 chunk 事件"有整段播放回退，见渲染层 _streamingStarted 兜底）。
            const useStreamingChunked = chunkOpts && chunkOpts.enabled && !this.useStaticShapes
                && chunkOpts.chunkFrames > 0 && totalFrames > safeChunkFrames
                && singleSegOnChunk && !melCacheHit; // 流式推送可用时才走此路径

            if (useStreamingChunked) {
                // ===== 分块流式路径：每 diffusion chunk 完成后立即 vocoder 推送音频 =====
                console.log(`[OnnxSVSPipeline] Streaming chunked diffusion+vocoder: totalFrames=${totalFrames}, chunkFrames=${chunkOpts.chunkFrames}, overlap=${chunkOpts.overlapFrames}`);
                const totalSamplesEst = totalFrames * HOP_SIZE;
                const segmentAudios = []; // {frameStart, audio}

                const onChunkMel = async (chunkInfo) => {
                    const { frameStart, frameEnd, contextStart, isLast } = chunkInfo;
                    const sampleOffsetBase = frameStart * HOP_SIZE;
                    // 流式 chunk 与整段结果听感一致：对每个推送的 chunk 应用非人声区域静音。
                    // 旧版只对最终拼装的 audioData 静音（写入缓存），实时播放的 chunk 未静音，
                    // rest 区域的扩散噪声会直接播出（杂音），且与缓存重播的听感不一致。
                    // chunk 边界不会产生额外淡入淡出：_silenceNonVocalRegions 按全音符表
                    // 聚簇后与当前缓冲求交，簇跨出缓冲的一侧（rawStart<=0 / rawEnd>=len）
                    // 不加淡化，相邻 chunk 继续同一乐句。
                    const chunkBaseBeat = (filledNotes[0]?.start || 0);
                    const wrappedOnChunk = (info) => {
                        const chunkStartBeat = chunkBaseBeat +
                            ((info.sampleOffset + sampleOffsetBase) / SAMPLE_RATE) * (bpm / 60);
                        this._silenceNonVocalRegions(info.audio, filledNotes, bpm, chunkStartBeat);
                        singleSegOnChunk({
                            chunkIndex: info.chunkIndex,
                            sampleOffset: info.sampleOffset + sampleOffsetBase,
                            sampleEnd: info.sampleEnd + sampleOffsetBase,
                            audio: info.audio,
                            totalSamples: totalSamplesEst,
                            isLast: isLast && info.isLast,
                        });
                    };
                    // 窗口化 mel 后处理：左侧读上一 chunk 已提交的最终 mel，右侧仅在
                    // 最后一个 chunk 启用（此前的帧尚非最终数据，不能当真实邻居）。
                    // 同时把上文（context）喂给 vocoder：接缝处的卷积/ISTFT 不再只看到
                    // 零填充，消除逐 chunk vocode 的 40~80ms 边缘凹陷。
                    const segAudio = await this._runVocoderChunkedWithContext(
                        xt.data, frameStart, frameEnd,
                        Number.isFinite(contextStart) ? contextStart : frameStart,
                        this._currentF0Hz, wrappedOnChunk,
                        _melBaseOffset,
                        { fullMel: xt.data, totalFrames, payloadBase: _melBaseOffset, rightFinal: !!isLast },
                    );
                    // 本块音频已产出：上报该块的绝对时间区间（首音符起点 + 帧区间）。
                    if (onInferredRange) {
                        const firstNoteSec = ((filledNotes[0]?.start) || 0) * (60 / bpm);
                        const startSec = firstNoteSec + (frameStart * HOP_SIZE) / SAMPLE_RATE;
                        const endSec = firstNoteSec + (frameEnd * HOP_SIZE) / SAMPLE_RATE;
                        if (endSec > startSec) onInferredRange(startSec, endSec);
                    }
                    segmentAudios.push({ frameStart, audio: segAudio });
                };

                await this._runDiffusionLoop(xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, onProgress, 40, 50, onChunkMel, abortSignal);

                // 缓存原始 mel：分块流式扩散也写满整个 xt.data，完成后同样可复用
                if (!melCacheHit && !segMel) {
                    this._melCachePut(melKey, { mel: xt.data, frames: totalFrames });
                }

                // 拼接各段音频为完整 audioData（用于缓存和返回）
                let audioData = new Float32Array(totalSamplesEst);
                for (const { frameStart, audio } of segmentAudios) {
                    const offset = frameStart * HOP_SIZE;
                    const copyLen = Math.min(audio.length, totalSamplesEst - offset);
                    audioData.set(audio.subarray(0, copyLen), offset);
                }
                console.log(`[OnnxSVSPipeline] Streaming chunked complete: ${segmentAudios.length} segments, ${audioData.length} samples`);

                // 单 note 上下文 padding 截取
                if (contextPadding) {
                    const startSample = contextPadding.offsetFrames * HOP_SIZE;
                    const validSamples = contextPadding.validFrames * HOP_SIZE;
                    const endSample = Math.min(startSample + validSamples, audioData.length);
                    audioData = audioData.slice(startSample, endSample);
                }
                this._silenceNonVocalRegions(audioData, filledNotes, bpm, filledNotes[0]?.start || 0);
                // 所有 chunk 拼接完成后再统一做一次峰值/响度归一化（避免逐块 loudnorm 抹平动态）
                applyFinalOutputGain(audioData, SAMPLE_RATE);
                const MAX_CACHE_SAMPLES = SAMPLE_RATE * 120;
                if (audioData.length <= MAX_CACHE_SAMPLES) {
                    this._synthCachePut(cacheKey, audioData);
                }
                onProgress(100);
                await this._recreateHeavySessionsAfterSynthesis();
                return audioData;
            }

            // ===== 常规路径：整段 diffusion → 整段 vocoder =====
            // 静态形状分段合成：xt.data 已是完整 mel，跳过 diffusion。
            if (!segMel && !melCacheHit) {
                await this._runDiffusionLoop(xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, onProgress, 40, 50, null, abortSignal);
                // 缓存原始 mel（音色曲线后续修改时复用，跳过 encoder+diffusion）
                this._melCachePut(melKey, { mel: xt.data, frames: totalFrames });
            }

            // 诊断：扩散输出（vocoder 输入 mel）统计 - 检查是否包含 NaN/异常值
            // NaN/Inf 致命错误 console.error 始终输出；统计采样 console.log 受 diagnosticMode 控制
            {
                const xtLen = xt.data.length;
                let xtNaN = 0, xtInf = 0;
                for (let i = 0; i < xtLen; i++) {
                    const v = xt.data[i];
                    if (Number.isNaN(v)) { xtNaN++; continue; }
                    if (!Number.isFinite(v)) { xtInf++; }
                }
                if (xtNaN > 0 || xtInf > 0) {
                    console.error(`[DiffusionDiag] DIFFUSION OUTPUT HAS NaN/Inf! This will cause vocoder explosion!`);
                }
                if (_readDiagnosticMode()) {
                    let xtMin = Infinity, xtMax = -Infinity, xtSum = 0, xtSumSq = 0;
                    for (let i = 0; i < xtLen; i++) {
                        const v = xt.data[i];
                        if (Number.isNaN(v) || !Number.isFinite(v)) continue;
                        if (v < xtMin) xtMin = v;
                        if (v > xtMax) xtMax = v;
                        xtSum += v;
                        xtSumSq += v * v;
                    }
                    const xtMean = xtSum / xtLen;
                    const xtStd = Math.sqrt(Math.max(0, xtSumSq / xtLen - xtMean * xtMean));
                    console.log(`[DiffusionDiag] OUTPUT xt (vocoder input): frames=${totalFrames}, len=${xtLen}, NaN=${xtNaN}, Inf=${xtInf}, min=${xtMin.toFixed(6)}, max=${xtMax.toFixed(6)}, mean=${xtMean.toFixed(6)}, std=${xtStd.toFixed(6)}`);
                }
            }

            // GPU 排空点：diffusion（64 次推理）→ vocoder 切换前等待 DML 回收 GPU 资源
            await gpuDrainAdaptive();

            onProgress(90);
            // 流式 chunk 与整段结果听感一致：对每个推送的 chunk 应用非人声区域静音
            //（与上方分块流式路径、最终 audioData 的静音逻辑对齐）。chunk 是回调专属的
            // 新切片，原地清零安全；跨 chunk 边界的音符由簇跨界判定保护，不会产生额外淡入淡出。
            const _chunkSilenceBaseBeat = filledNotes[0]?.start || 0;
            const _silencingOnChunk = singleSegOnChunk ? (info) => {
                const chunkStartBeat = _chunkSilenceBaseBeat +
                    (info.sampleOffset / SAMPLE_RATE) * (bpm / 60);
                this._silenceNonVocalRegions(info.audio, filledNotes, bpm, chunkStartBeat);
                singleSegOnChunk(info);
            } : null;
            // 同上：这段是整段一次性 vocoder，startFrame=0、rightFinal=true。
            let audioData = await this._runVocoderChunked(xt.data, totalFrames, _silencingOnChunk, _melBaseOffset, { fullMel: xt.data, totalFrames, startFrame: 0, payloadBase: _melBaseOffset, rightFinal: true });

            // 单 note 上下文 padding：截取有效音频（丢弃前后 rest padding）
            // 注意：外部 totalFrames 始终是 50Hz 帧数（SVS mel 帧率），
            // 即使 SiFiGAN 内部已 4× 上采样，postprocessing 也已统一回 HOP_SIZE 输出长度，
            // 因此这里固定用 HOP_SIZE（480 samples/帧）计算采样位置。
            if (contextPadding) {
                const startSample = contextPadding.offsetFrames * HOP_SIZE;
                const validSamples = contextPadding.validFrames * HOP_SIZE;
                const endSample = Math.min(startSample + validSamples, audioData.length);
                audioData = audioData.slice(startSample, endSample);
            }

            this._silenceNonVocalRegions(audioData, filledNotes, bpm, filledNotes[0]?.start || 0);
            // 整段 vocoder 完成后统一应用一次最终增益（−14 LUFS + true-peak）
            applyFinalOutputGain(audioData, SAMPLE_RATE);
            const MAX_CACHE_SAMPLES = SAMPLE_RATE * 120; // 2 分钟
            if (audioData.length <= MAX_CACHE_SAMPLES) {
                this._synthCachePut(cacheKey, audioData);
                console.log('[OnnxSVSPipeline] Audio cached (LRU entries=' +
                    (this._synthCacheMap ? this._synthCacheMap.size : 0) + ')');
            }

            // 整段一次性合成完成：整段音频覆盖的区间视为已推理。
            if (onInferredRange) {
                const secondsPerBeat = 60 / bpm;
                const firstNoteSec = ((filledNotes[0]?.start) || 0) * secondsPerBeat;
                const lastNote = filledNotes[filledNotes.length - 1];
                const endSec = lastNote ? (lastNote.start + lastNote.duration) * secondsPerBeat : firstNoteSec;
                if (endSec > firstNoteSec) onInferredRange(firstNoteSec, endSec);
            }

            onProgress(100);
            // 合成完成后重建重型 DML session，释放内存池，防止连续推理 OOM
            await this._recreateHeavySessionsAfterSynthesis();
            return audioData;
        }

        const totalBeats = filledNotes.length > 0
            ? Math.max(...filledNotes.map(n => n.start + n.duration))
            : 0;
        const totalSamples = Math.floor((totalBeats / bpm) * 60 * SAMPLE_RATE);
        const finalAudio = new Float32Array(totalSamples);

        // 多 segment 静音按各段**自己的**帧网格施加：段音频的 mel 帧 0 对应
        // seg.startBeat（seg.notes 已 re-base，首音符相对 0），后续段的起点未必
        // 落在全曲首音符的帧网格上。旧实现只在最终混音后用 filledNotes 按首音符
        // 网格静音一次，后续段每个音符的边界最多被切偏 1 帧（20 ms），可削字头/
        // 字尾。这里在 finalAudio 的段视图上按本地坐标静音：视图原地清零只影响
        // finalAudio，不会污染分片缓存里共享的原始音频。
        const mixSegmentAudio = (seg, segAudio, segStartSample) => {
            const endSample = Math.min(totalSamples, segStartSample + segAudio.length);
            const copyLen = Math.max(0, endSample - segStartSample);
            for (let i = 0; i < copyLen; i++) {
                finalAudio[segStartSample + i] += segAudio[i];
            }
            if (copyLen > 0) {
                this._silenceNonVocalRegions(
                    finalAudio.subarray(segStartSample, endSample),
                    seg.notes, bpm, seg.notes.length > 0 ? seg.notes[0].start : 0
                );
            }
        };

        // Prompt mel 帧数：与单 segment 路径（_synthesizeImpl 中 `segments.length === 1`
        // 分支里的 ptFrameCount 计算）保持一致，按总帧数 10% 计算，
        // 上限 50 帧、下限 10 帧。旧版多 segment 路径恒为 10 帧，导致长音频（无 ref audio）
        // 扩散 conditioning 信号弱，音色稳定性与发音清晰度下降。
        if (!ptMelData || ptFrameCount === 0) {
            const totalFramesEst = Math.floor(totalSamples / HOP_SIZE);
            ptFrameCount = Math.min(50, Math.max(10, Math.floor(totalFramesEst * 0.1)));
            ptMelData = new Float32Array(ptFrameCount * MEL_DIM);
        }

        // 多 segment 路径：每个 segment 的 encoder 都用同一份 prompt token 序列；
        // _synthesizeSegment 会在自己的长度钳制后按实际 ptFrameCount 再裁一次。
        this._currentPromptSeq = promptSeq;

        // 分数级分段之间**不再重叠**（buildVocalSegments 只按长休止 / 预算切，
        // 且切点落在静音里），因此这里既不需要交叉淡入淡出窗口，也不需要
        // weightSum 归一 —— 每个采样点只由一段贡献，直接按绝对起点相加。
        const progressPerSegment = 80 / segments.length;
        // WebNN batch=4: pair segments for simultaneous processing
        const useBatch = this.useWebNN && npuDiffBatchSize >= 4 && segments.length > 1;
        // k = 遍历次序（0..order.length-1），由下方 order 映射回原始 segment 下标。
        let k = 0;

        // Per-segment f0Shift (B2): autoShift 基于全局中位数计算单一 f0Shift，对"主歌低音+
        // 副歌高音"的宽音域片段，单一偏移使主歌偏低/副歌偏高，参考音色匹配度差。
        // 多 segment 路径按各 segment 音符中位数相对全局中位数的偏差调整 f0Shift，使每段
        // 中位数都向参考中位数靠拢。调整量上限 ±5 半音，避免段边界处 f0Shift 跳变过大
        // （per-seg 通道保留为 null，实际恒等于全局 f0Shift；无重叠后不再有段间跳变）。
        // 仅在 autoShift 启用且多 segment 时生效；pitchShift 模式（用户指定固定偏移）不改。
        // 保留绝对 MIDI 音高：autoShift 是全局的，不按子段调整。
        // per-seg 调整通道保留为 null（_computeSegF0Shift 见到 null 即返回全局值）。
        const globalTargetMedian = null;

        // 多 segment 路径修复：若 segment 0 的第一个 note 不在 segStartBeat（=0）处开始，
        // 前置一个休止符，使生成的 audio 覆盖从 beat 0 到 endBeat 的完整区间。
        // 否则 segment 0 的 audio 从 notes[0].start 开始但被放置在 finalAudio[0]，
        // 造成左移 firstNoteStart 拍 → 与后续 segment 的 crossfade 时间错位 → 沙哑。
        if (segments.length > 0 && segments[0].notes.length > 0 && segments[0].notes[0].start > 0.01) {
            const firstSeg = segments[0];
            firstSeg.notes.unshift({
                lyric: '',
                pitch: 0,
                start: 0,
                duration: firstSeg.notes[0].start,
            });
            console.log(`[OnnxSVSPipeline] Segment 0 leading rest prepended: ${firstSeg.notes[0].duration.toFixed(2)} beats`);
        }

        // 分片级缓存预计算：长音频编辑时，未改动 segment 的输入（notes/bpm/f0/ref/segF0Shift）
        // 与上次完全相同 → 音频相同，可直接复用缓存跳过 diffusion+vocoder，只重算改动 segment。
        // 此处在前置休止符补齐之后计算键，确保键反映 segment 实际使用的 notes。
        // segF0Shift 与循环内 _computeSegF0Shift 调用使用相同入参，结果一致。
        //
        // 适用范围与优雅降级（结果始终正确，仅命中率下降）：
        //   - 最有效：pitch-only 编辑且 autoShift 关（或全局中位数稳定）→ 仅改动 segment 失效。
        //   - autoShift 开启时，编辑触及全局中位数会使 globalTargetMedian 漂移 → 所有 segment
        //     的 segF0Shift 变化 → _fs 后缀变化 → 全部分片失效（此时输出确实不同，失效正确）。
        //   - 自定义音高曲线（pitchCurveF0 非空）随音符 start/duration 变化 → f0Hash 变化 →
        //     全部分片失效。这两种场景下退化为整曲重算，行为与未引入分片缓存时一致。
        // 每段的 sF0Shift 只算一次，缓存键批量生成共享同一份 optionKeyPart/mp/状态后缀：
        // 旧的逐段 _computeSegmentCacheKey + _computeSegmentMelKey 会为 N 段各做 2 次
        // 昂贵的 reference/F0/prompt 哈希，全压在首个 chunk 前的「分片启动」阶段。
        const segF0Shifts = segments.map(s => this._computeSegF0Shift(f0Shift, globalTargetMedian, s.notes));
        const segKeyParts = this._computeSegmentKeyBatch(segments, bpm, options, segF0Shifts, ptFrameCount);
        const segCacheKeys = new Array(segments.length);
        const segMelCacheKeys = new Array(segments.length);
        const segCachedAudios = new Array(segments.length);
        let segCacheHits = 0;
        for (let i = 0; i < segments.length; i++) {
            const sKey = segKeyParts[i].synthKey;
            segCacheKeys[i] = sKey;
            // mel 级键（不含 melPostprocess）：音色曲线变化时 segment 原始 mel 仍可复用，
            // 跳过该 segment 的 encoder+diffusion，仅重跑 vocoder。
            segMelCacheKeys[i] = segKeyParts[i].melKey;
            const hit = this._segCacheGet(sKey);
            segCachedAudios[i] = hit;
            if (hit) segCacheHits++;
        }
        if (segCacheHits > 0) {
            console.log(`[OnnxSVSPipeline] Segment cache: ${segCacheHits}/${segments.length} hits, skipping synthesis for unchanged segments`);
        }

        // 多 segment 流式推送（分片编辑器预览）：segment 粒度、按时间顺序门控发射。
        // 旧实现本路径 onChunkAudio 全程传 null，分片 >20s 或含长休止时预览必须
        // 等全部推理完才开播。onChunkAudio 仅 fragment-svs:synthesize（非后台）注入，
        // 导出与主页面 svs:synthesize 不受影响。
        const streamEmitter = onChunkAudio
            ? this._createSegmentStreamEmitter(
                segments, bpm,
                filledNotes.length > 0 ? filledNotes[0].start : 0,
                totalSamples, onChunkAudio)
            : null;

        // 多 segment 流式预览的 segment 音频也必须是静音后处理过的视图：
        // 否则 fragment 预览在长休止/段内空隙会播出 diffusion 噪声，与导出不一致。
        // 推副本，避免改动写回分片缓存里的原始音频。
        const emitSegmentStream = (idx, seg, audio) => {
            if (!streamEmitter) return;
            if (!audio || audio.length === 0) {
                streamEmitter.segmentDone(idx, audio);
                return;
            }
            const copy = audio.slice();
            this._silenceNonVocalRegions(
                copy, seg.notes, bpm,
                seg.notes && seg.notes.length > 0 ? seg.notes[0].start : 0
            );
            streamEmitter.segmentDone(idx, copy);
        };

        // ===== 分段遍历顺序：优先推理变动处 =====
        // 未命中分片缓存的 segment 即"被用户改动的分段"，也只有它们需要真正跑
        // diffusion+vocoder。重排只改变这些重算分段的产出先后顺序，不改变合成结果：
        // 每个 segment 独立写入 finalAudio 的绝对采样区间，并按 crossfade 权重累加到
        // finalAudio / weightSum —— 逐样本加法满足交换律，且权重只依赖
        // 相邻 segment 的边界（startBeat/endBeat），与遍历顺序无关。
        //
        // 优先级：
        //   1) priorityTimeSec > 0（播放进度条位置）→ 取覆盖该时刻的 segment
        //   2) 否则 → 取第一个未命中缓存的 segment，即时间轴上第一个改动位置
        //
        // order 保存的是 segments 的原始下标：batch 配对、crossfade、f0Shift、
        // 缓存写入一律使用原下标，重排仅体现在遍历次序上。
        const order = [];
        let priorityIdx = -1;
        if (priorityTimeSec > 0) {
            for (let i = 0; i < segments.length; i++) {
                if (priorityTimeSec < (segments[i].endBeat / bpm) * 60) { priorityIdx = i; break; }
            }
            if (priorityIdx < 0) priorityIdx = segments.length - 1;
        } else {
            for (let i = 0; i < segments.length; i++) {
                if (!segCachedAudios[i]) { priorityIdx = i; break; }
            }
        }
        const orderStart = (priorityIdx > 0 && priorityIdx < segments.length) ? priorityIdx : 0;
        for (let i = orderStart; i < segments.length; i++) order.push(i);
        for (let i = 0; i < orderStart; i++) order.push(i);
        if (orderStart > 0) {
            console.log(`[OnnxSVSPipeline] Prioritized segment order: start=${orderStart}` +
                ` (${priorityTimeSec > 0 ? `playhead=${priorityTimeSec.toFixed(2)}s` : 'first dirty segment'})`);
        }

        while (k < order.length) {
            // 段间 GPU 排空：仅让出一个事件循环轮次（setImmediate），不做墙钟等待，
            // 给事件循环/GC 一次调度机会。资源回收顺序由 ORT/DML 内部负责。
            // 首次迭代前 yield 无副作用（仅多一次事件循环调度）。
            if (k > 0) {
                await gpuDrainAdaptive();
            }

            // 遍历次序 k 对应的原始 segment 下标
            const segIdx = order[k];
            const nextSegIdx = (k + 1 < order.length) ? order[k + 1] : -1;
            // pair 合并推理要求两段原始相邻（shared crossfade 依赖 segIdx/segIdx+1），
            // 重排后必须显式校验 nextSegIdx === segIdx + 1 才能成对。
            const canPair = nextSegIdx === segIdx + 1;

            if (useBatch && canPair && !segCachedAudios[segIdx] && !segCachedAudios[segIdx + 1]) {
                // Pair two segments for batch=4 diffusion
                // 仅当两个 segment 均未命中分片缓存时才走 batch 路径；任一命中则落到
                // 下面的单 segment 路径（命中段直接复用缓存，未命中段单独推理）。
                const segA = segments[segIdx];
                const segB = segments[segIdx + 1];
                const pairProgressStart = 10 + k * progressPerSegment;
                const pairProgressRange = progressPerSegment * 2 * 0.9;

                onProgress(Math.round(pairProgressStart));

                // Per-segment f0Shift (B2): 各 segment 独立计算偏移
                const f0ShiftA = this._computeSegF0Shift(f0Shift, globalTargetMedian, segA.notes);
                const f0ShiftB = this._computeSegF0Shift(f0Shift, globalTargetMedian, segB.notes);

                const pairResult = await this._synthesizeSegmentPair(
                    segA.notes, segB.notes, bpm, f0Envelope, pitchCurveF0, f0ShiftA, f0ShiftB,
                    ptMelData, ptFrameCount, totalSteps, cfgStrength, cfgRescale,
                    npuDiffBatchSize, npuVocoderBatchSize,
                    onProgress, pairProgressStart, pairProgressRange,
                    segA.startBeat, segB.startBeat, abortSignal
                );

                // 分片缓存写入：batch 合成的两段都是 miss（见上方条件），结果存入分片缓存
                if (pairResult[0].audio.length > 0) this._segCachePut(segCacheKeys[segIdx], pairResult[0].audio);
                if (pairResult[1].audio.length > 0) this._segCachePut(segCacheKeys[segIdx + 1], pairResult[1].audio);

                // 已推理区间：按真实遍历顺序上报（优先段可能在时间轴中间，不一定是 0）。
                if (onInferredRange) {
                    const secondsPerBeat = 60 / bpm;
                    if (segA.endBeat > segA.startBeat) onInferredRange(segA.startBeat * secondsPerBeat, segA.endBeat * secondsPerBeat);
                    if (segB.endBeat > segB.startBeat) onInferredRange(segB.startBeat * secondsPerBeat, segB.endBeat * secondsPerBeat);
                }

                // 流式推送：两段完成后入队（发射器内部按时间序门控）
                if (streamEmitter) {
                    emitSegmentStream(segIdx, segments[segIdx], pairResult[0].audio);
                    emitSegmentStream(segIdx + 1, segments[segIdx + 1], pairResult[1].audio);
                }

                // Write both segments' audio to finalAudio（分段不重叠，直接按绝对起点相加）
                for (let si = 0; si < 2; si++) {
                    const seg = segments[segIdx + si];
                    const segResult = pairResult[si];
                    if (segResult.audio.length === 0) continue;

                    const segStartSample = Math.floor((seg.startBeat / bpm) * 60 * SAMPLE_RATE);
                    mixSegmentAudio(seg, segResult.audio, segStartSample);
                }

                // GPU 排空点 3：多 segment 之间等待 DML 回收上段 vocoder 的 GPU 资源
                if (k < order.length - 1) await gpuDrainAdaptive();
                k += 2;
                continue;
            }

            // Single segment (or last odd segment)
            const seg = segments[segIdx];
            // 进度按遍历次序 k 计算：重排后 segIdx 不再单调，用它会导致进度回退。
            const segProgressStart = 10 + k * progressPerSegment;
            const segProgressRange = progressPerSegment * 0.9;
            const vocoderProgressStart = segProgressStart + segProgressRange;
            const vocoderProgressRange = progressPerSegment * 0.1;

            onProgress(Math.round(segProgressStart));

            // Per-segment f0Shift (B2): 该 segment 独立计算偏移
            const segF0Shift = this._computeSegF0Shift(f0Shift, globalTargetMedian, seg.notes);

            // 分片缓存命中：直接复用上次该 segment 的音频，跳过 diffusion+vocoder。
            // segCachedAudios[segIdx] 在循环前已查表（含 LRU 提升），此处直接取用。
            let segResult;
            const cachedSegAudio = segCachedAudios[segIdx];
            if (cachedSegAudio) {
                console.log(`[OnnxSVSPipeline] >>> SEGMENT CACHE HIT <<< seg=${segIdx} startBeat=${seg.startBeat.toFixed(2)} | skipping diffusion+vocoder for this segment`);
                onProgress(Math.round(segProgressStart + segProgressRange));
                // 下游只消费 segResult.audio（写入 finalAudio），无需 frames；
                // 真实 mel 帧数在 _synthesizeSegment 内部使用，缓存命中路径不涉及。
                segResult = { audio: cachedSegAudio };
            } else {
                segResult = await this._synthesizeSegment(
                    seg.notes, bpm, f0Envelope, pitchCurveF0, segF0Shift,
                    ptMelData, ptFrameCount, totalSteps, cfgStrength, cfgRescale,
                    npuDiffBatchSize, npuVocoderBatchSize,
                    onProgress, segProgressStart, segProgressRange,
                    null, seg.startBeat, abortSignal, segMelCacheKeys[segIdx]
                );
                // 分片缓存写入：miss 后重算的结果存入，供后续未改动场景复用
                if (segResult.audio.length > 0) {
                    this._segCachePut(segCacheKeys[segIdx], segResult.audio);
                }
            }

            // 已推理区间：本段音频已产出（含缓存命中），按真实时间范围上报。
            // priorityTimeSec 重排后先跑的可能是中间段，区间必须按段自身坐标定位。
            if (onInferredRange) {
                const secondsPerBeat = 60 / bpm;
                if (seg.endBeat > seg.startBeat) onInferredRange(seg.startBeat * secondsPerBeat, seg.endBeat * secondsPerBeat);
            }

            // 流式推送：完成后入队（含缓存命中与空结果，发射器内部按时间序门控；
            // 乱序完成时先缓冲，前面的 segment 发射完才轮到本段）
            if (streamEmitter) {
                emitSegmentStream(segIdx, seg, segResult.audio);
            }

            if (segResult.audio.length === 0) continue;

            const segStartSample = Math.floor((seg.startBeat / bpm) * 60 * SAMPLE_RATE);
            mixSegmentAudio(seg, segResult.audio, segStartSample);

            onProgress(Math.round(vocoderProgressStart + vocoderProgressRange));
            // GPU 排空点 3：多 segment 之间等待 DML 回收上段 vocoder 的 GPU 资源
            if (k < order.length - 1) await gpuDrainAdaptive();
            k++;
        }

        // 流式发射的长度契约：所有 segment 都已完成后，时间轴必须被精确铺满。
        // 越界/欠长以前只能靠听感发现，这里显式断言（取消/异常路径提前抛出，
        // 不会走到这里）。
        if (streamEmitter) streamEmitter.assertComplete();

        // 全曲最终成品统一应用一次峰值/响度归一化（各 segment 已清空缓存原始音频）
        applyFinalOutputGain(finalAudio, SAMPLE_RATE);

        // 多 segment 路径修复：截取从 filledNotes[0].start 开始的紧致 buffer，
        // 使返回值语义与单 segment 一致（audioData[0] ↔ notes[0].start 的音频）。
        // 这样主页面 playAll / exportAll 的 startSample 偏移同时兼容两条路径。
        // （segment 0 的前置休止符已确保 crossfade 在 finalAudio 内正确对齐）
        const firstNoteStartSample = Math.floor((filledNotes[0].start / bpm) * 60 * SAMPLE_RATE);
        const audioData = firstNoteStartSample > 0
            ? finalAudio.subarray(firstNoteStartSample)
            : finalAudio;
        // 静音已在每段混入时按各段本地帧网格完成（见 mixSegmentAudio），这里不再
        // 按全曲首音符网格二次静音（那会把后续段边界切偏并重复淡化边缘）。
        const MAX_CACHE_SAMPLES = SAMPLE_RATE * 120;
        if (audioData.length <= MAX_CACHE_SAMPLES) {
            this._synthCachePut(cacheKey, audioData);
            console.log('[OnnxSVSPipeline] Audio cached (LRU entries=' +
                (this._synthCacheMap ? this._synthCacheMap.size : 0) + ')');
        }

        onProgress(100);
        // 合成完成后重建重型 DML session，释放内存池，防止连续推理 OOM
        await this._recreateHeavySessionsAfterSynthesis();
        return audioData;
    }

    /**
     * Build an accurate, dynamic EP breakdown for init/summary logs.
     * Counts every execution provider actually present in sessionEPs (including
     * WinML vendor EPs such as `winml:NvTensorRTRTX`) instead of hardcoding only
     * DML/CPU — the old report showed "0 DML, 0 CPU" when models ran on TRTRTX.
     */
    _formatEpReport(sessionEPs) {
        const groups = new Map();
        for (const ep of Object.values(sessionEPs || {})) {
            const key = ep || 'unknown';
            groups.set(key, (groups.get(key) || 0) + 1);
        }
        if (groups.size === 0) return '0 model(s) loaded';
        const parts = [...groups.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([ep, count]) => `${count} model(s) using ${ep}`);
        return parts.join(', ');
    }

    getHardwareInfo() {
        if (!this.initialized) {
            return null;
        }
        const dmlCount = Object.values(this.sessionEPs).filter(e => e === 'dml').length;
        const cpuCount = Object.values(this.sessionEPs).filter(e => e === 'cpu').length;
        const webnnCount = Object.values(this.sessionEPs).filter(e => String(e).startsWith('webnn')).length;
        const totalModels = Object.keys(this.sessionEPs).length;
        return {
            gpuDeviceName: this.gpuDeviceName || 'No GPU (CPU only)',
            dmlDeviceId: this.dmlDeviceId,
            dmlModelCount: dmlCount,
            cpuModelCount: cpuCount,
            webnnModelCount: webnnCount,
            totalModels,
            isUsingDML: dmlCount > 0,
            isUsingWebNN: webnnCount > 0,
        };
    }

    /**
     * 检查指定Model是否loaded
     */
    isModelLoaded(sessionKey) {
        return !!(this.sessions[sessionKey] && this.initialized);
    }

    /**
     * 获取所有Model的状态信息
     */
    getModelsStatus() {
        const sessionKeys = SESSION_KEYS;
        return sessionKeys.map(key => ({
            sessionKey: key,
            loaded: !!(this.sessions[key]),
            ep: this.sessionEPs[key] || null,
        }));
    }

    /**
     * 卸载指定Model（释放其 ONNX 会话）
     */
    unloadModel(sessionKey) {
        if (!this.sessions[sessionKey]) {
            return { success: false, error: 'Model not loaded' };
        }
        try {
            if (typeof this.sessions[sessionKey].release === 'function') {
                this.sessions[sessionKey].release();
            }
            delete this.sessions[sessionKey];
            delete this.sessionEPs[sessionKey];
            console.log(`[OnnxSVSPipeline] Model ${sessionKey} unloaded`);
            return { success: true };
        } catch (err) {
            return { success: false, error: err.message };
        }
    }

    /**
     * 加载指定Model
     */
    async loadModel(sessionKey, options = {}) {
        if (this.sessions[sessionKey]) {
            return { success: true, alreadyLoaded: true };
        }

        const sessionKeyToModelFile = {
            noteTextEncoder: 'note_text_encoder.onnx',
            notePitchEncoder: 'note_pitch_encoder.onnx',
            noteTypeEncoder: 'note_type_encoder.onnx',
            f0Encoder: 'f0_encoder.onnx',
            preflow: 'preflow.onnx',
            condEmb: 'cond_emb.onnx',
            diffStep: 'diff_step_dml.onnx',
            vocoder: this._resolvedVocoderFile || 'vocoder_dml.onnx',
            melTransform: 'mel_transform.onnx',
        };

        const modelFile = sessionKeyToModelFile[sessionKey];
        if (!modelFile) {
            return { success: false, error: `Unknown session key: ${sessionKey}` };
        }

        let resolvedFile = modelFile;
        if (modelFile === 'diff_step_dml.onnx') {
            // int8 优先 QDIT diffstep.onnx；其余检查 _dml 变体，缺失回退 diff_step.onnx
            resolvedFile = await this._resolveDiffStepFile();
        }
        if (modelFile === 'vocoder_dml.onnx') {
            const vocDmlPath = path.join(this.modelDir, 'vocoder_dml.onnx');
            let vocDmlExists = false;
            try { await fs.promises.access(vocDmlPath); vocDmlExists = true; } catch (_) {}
            if (!vocDmlExists) {
                resolvedFile = 'vocoder.onnx';
            }
        } else if (modelFile === 'sifigan_vocoder_dml_fp16.onnx' || modelFile === 'sifigan_vocoder_dml.onnx' || modelFile === 'sifigan_vocoder.onnx') {
            // SiFiGAN 回退（与 _resolveVocoderFile 保持一致）:
            // 优先用户选择的精度变体 → 另一精度变体 → sifigan_vocoder.onnx → 默认 vocoder
            // 通过 _getModelPath 兜底 baseModelDir（sifigan 文件不随主模型精度转换）
            const sifiganFp16Path = this._getModelPath('sifigan_vocoder_dml_fp16.onnx');
            const sifiganDmlPath = this._getModelPath('sifigan_vocoder_dml.onnx');
            const sifiganPlainPath = this._getModelPath('sifigan_vocoder.onnx');
            let sifiganFp16Exists = false, sifiganDmlExists = false, sifiganPlainExists = false;
            try { await fs.promises.access(sifiganFp16Path); sifiganFp16Exists = true; } catch (_) {}
            try { await fs.promises.access(sifiganDmlPath); sifiganDmlExists = true; } catch (_) {}
            try { await fs.promises.access(sifiganPlainPath); sifiganPlainExists = true; } catch (_) {}
            const preferFp16 = this.sifiganPrecision === 'fp16';
            if (preferFp16 && sifiganFp16Exists) {
                resolvedFile = 'sifigan_vocoder_dml_fp16.onnx';
            } else if (!preferFp16 && sifiganDmlExists) {
                resolvedFile = 'sifigan_vocoder_dml.onnx';
            } else if (sifiganFp16Exists) {
                resolvedFile = 'sifigan_vocoder_dml_fp16.onnx';
            } else if (sifiganDmlExists) {
                resolvedFile = 'sifigan_vocoder_dml.onnx';
            } else if (sifiganPlainExists) {
                resolvedFile = 'sifigan_vocoder.onnx';
            } else {
                console.warn('[OnnxSVSPipeline] sifigan model missing, falling back to default vocoder');
                resolvedFile = 'vocoder_dml.onnx';
                const vocDmlPath = path.join(this.modelDir, 'vocoder_dml.onnx');
                let vocDmlExists = false;
                try { await fs.promises.access(vocDmlPath); vocDmlExists = true; } catch (_) {}
                if (!vocDmlExists) {
                    resolvedFile = 'vocoder.onnx';
                }
            }
        }

        const modelPath = this._getModelPath(resolvedFile);
        try {
            await fs.promises.access(modelPath);
        } catch (_) {
            return { success: false, error: `Model file not found: ${resolvedFile}` };
        }

        // SiFiGAN 双输入 dummy（sessionKey 仍为 'vocoder'，通过 overrideDummyInputs 传入 mel+f0）
        const isSifigan = this._isSifiganVocoder(resolvedFile);
        const sifiganDummy = isSifigan ? this._getSifiganDummyInputs() : null;
        try {
            const { session, ep } = await createSessionWithValidation(
                modelPath, sessionKey, this.gpuDeviceName, this.dmlDeviceId, this.isFP16, this.useStaticShapes, sifiganDummy, options.runValidation !== false
            );
            this.sessions[sessionKey] = session;
            this.sessionEPs[sessionKey] = ep;
            console.log(`[OnnxSVSPipeline] Model ${sessionKey} loaded [${ep}]`);
            if (sessionKey === 'diffStep') this._detectDiffStepPrecision();
            return { success: true, ep };
        } catch (err) {
            const fallbackPath = this._getNpuFallbackPath(resolvedFile);
            if (fallbackPath) {
                console.warn(`[OnnxSVSPipeline] ${resolvedFile} NPU load failed, trying fallback: ${err.message.substring(0, 80)}`);
                try {
                    const { session, ep } = await createSessionWithValidation(
                        fallbackPath, sessionKey, this.gpuDeviceName, this.dmlDeviceId, this.isFP16, false, sifiganDummy, options.runValidation !== false
                    );
                    this.sessions[sessionKey] = session;
                    this.sessionEPs[sessionKey] = ep;
                    console.log(`[OnnxSVSPipeline] Model ${sessionKey} loaded from fallback [${ep}]`);
                    if (sessionKey === 'diffStep') this._detectDiffStepPrecision();
                    return { success: true, ep };
                } catch (fbErr) {
                    // NPU fallback 也失败 — SiFiGAN 回退默认 vocoder
                    if (isSifigan) {
                        console.warn(`[OnnxSVSPipeline] SiFiGAN vocoder load failed (NPU fallback too), falling back to default vocoder: ${fbErr.message.substring(0, 80)}`);
                        return await this._loadDefaultVocoderAsFallback(sessionKey);
                    }
                    return { success: false, error: fbErr.message };
                }
            }
            // diff_step W16A32 回退：fp16 子目录的 W16A32 模型在 onnxruntime-node 1.27.0 上推理失败，
            // 回退到 baseModelDir（根目录）的 FP32 模型
            if (sessionKey === 'diffStep' && this.baseModelDir && this.modelDir !== this.baseModelDir) {
                console.warn(`[OnnxSVSPipeline] diff_step load failed in ${this.modelDir}, trying FP32 from ${this.baseModelDir}: ${err.message.substring(0, 80)}`);
                const fp32Path = path.join(this.baseModelDir, resolvedFile);
                let fp32Exists = false;
                try { await fs.promises.access(fp32Path); fp32Exists = true; } catch (_) {}
                if (fp32Exists) {
                    try {
                        const { session, ep } = await createSessionWithValidation(
                            fp32Path, sessionKey, this.gpuDeviceName, this.dmlDeviceId, false, this.useStaticShapes, sifiganDummy, options.runValidation !== false
                        );
                        this.sessions[sessionKey] = session;
                        this.sessionEPs[sessionKey] = ep;
                        console.log(`[OnnxSVSPipeline] diff_step FP32 loaded from baseModelDir [${ep}] (W16A32 fallback)`);
                        this._detectDiffStepPrecision();
                        return { success: true, ep };
                    } catch (fp32Err) {
                        console.warn(`[OnnxSVSPipeline] diff_step FP32 fallback also failed: ${fp32Err.message.substring(0, 80)}`);
                        return { success: false, error: fp32Err.message };
                    }
                }
            }
            // 无 NPU fallback — SiFiGAN 回退默认 vocoder
            if (isSifigan) {
                console.warn(`[OnnxSVSPipeline] SiFiGAN vocoder load failed, falling back to default vocoder: ${err.message.substring(0, 80)}`);
                return await this._loadDefaultVocoderAsFallback(sessionKey);
            }
            return { success: false, error: err.message };
        }
    }

    /**
     * 确保所有必需Modelloaded（合成前调用）
     */
    async ensureAllModelsLoaded() {
        const missing = SESSION_KEYS.filter(key => !this.sessions[key]);
        if (missing.length === 0) return;

        console.log(`[OnnxSVSPipeline] Need to load ${missing.length} missing model(s): ${missing.join(', ')}`);
        for (const key of missing) {
            const result = await this.loadModel(key);
            if (!result.success) {
                throw new Error(`Failed to load required model ${key}: ${result.error}`);
            }
        }
    }

    /**
     * 合成完成后重建重型 DML session，强制释放 DirectML 内存池。
     * DML 后端没有显式的内存池 shrink API，同一个 session 连续推理时
     * 中间张量缓存会累积在 GPU 中。通过 release + reload 最大的两个模型
     * （diffStep、vocoder），让 DML 回收这些内存池，避免第二次推理 OOM。
     */
    async _recreateHeavySessionsAfterSynthesis() {
        // 仅 DML 后端且用户显式开启时才执行；CPU/WebNN 不执行，默认关闭
        if (this.useWebNN) return;
        try {
            const { loadSettings } = require('../../main/settings');
            const settings = loadSettings();
            if (settings.releaseDmlVramAfterSynthesis !== true) return;
        } catch (_) {
            return;
        }

        const heavyKeys = ['diffStep', 'vocoder'];
        let recreated = 0;
        for (const key of heavyKeys) {
            if (!this.sessions[key] || this.sessionEPs[key] !== 'dml') continue;

            console.log(`[OnnxSVSPipeline] Recreating ${key} session to release DML memory pool...`);
            try {
                if (typeof this.sessions[key].release === 'function') {
                    this.sessions[key].release();
                }
            } catch (e) {
                console.warn(`[OnnxSVSPipeline] Failed to release ${key} before recreate:`, e.message);
            }
            delete this.sessions[key];
            delete this.sessionEPs[key];

            try {
                const result = await this.loadModel(key);
                if (result.success) {
                    recreated++;
                    console.log(`[OnnxSVSPipeline] ${key} recreated [${result.ep || 'unknown'}]`);
                } else {
                    console.error(`[OnnxSVSPipeline] Failed to recreate ${key}:`, result.error);
                }
            } catch (e) {
                console.error(`[OnnxSVSPipeline] Exception recreating ${key}:`, e.message);
            }
        }
        if (recreated > 0) {
            console.log(`[OnnxSVSPipeline] Recreated ${recreated} heavy DML session(s) to release VRAM`);
        }
    }

    dispose() {
        if (this.useWebNN) {
            // 通过 IPC 卸载渲染进程中的 WebNN Model
            try {
                const { ipcMain } = require('electron');
                const wc = getMainWindowWebContents();
                if (wc) {
                    for (const key of Object.keys(this.sessions)) {
                        const reqId = `svs-dispose-webnn-${Date.now()}-${key}`;
                        ipcMain.handleOnce(`webnn:unloadModel:response:${reqId}`, () => {});
                        wc.send(IPC_CHANNELS.WEBNN_UNLOAD_MODEL_REQUEST, { requestId: reqId, modelId: key });
                    }
                }
            } catch (_) {}
        }
        for (const key of Object.keys(this.sessions)) {
            if (this.sessions[key] && typeof this.sessions[key].release === 'function') {
                try { this.sessions[key].release(); } catch (e) {
                    console.warn(`[OnnxSVSPipeline] Failed to release session (${key}):`, e.message);
                }
            }
        }
        this.sessions = {};
        this.sessionEPs = {};
        this.initialized = false;
        this.useWebNN = false;
        this._initPromise = null;
        this._synthPromise = null;
        this._synthCache = null;
        this._synthCacheMap = null;
        this._synthCacheBytes = 0;
        this._segCacheMap = null;
        this._segCacheBytes = 0;
        this._chunkCacheMap = null;
        this._chunkCacheBytes = 0;
        this._melCacheMap = null;
        this._melCacheBytes = 0;
        this._multiStreamResultCache = null;
        this._currentF0Hz = null;
        console.log('[OnnxSVSPipeline] ONNX Runtime sessions released');
    }
}

module.exports = { OnnxSVSPipeline, NativeSVSPipeline: OnnxSVSPipeline, SAMPLE_RATE, enumerateDMLDevices };
