const path = require('node:path');
const fs = require('node:fs');
const { setLocale } = require('./locale');
const { INFERENCE_PROVIDERS } = require('../shared/pipelineDecision');

const DEFAULT_THEME = 'acg';
const DEFAULT_THEME_PER_WINDOW = {};

// 会话重载/卸载类开关统一默认关闭：diffStep 与 vocoder 保持已加载，不自动重建 session。
const DEFAULT_SESSION_RELEASE_SETTINGS = Object.freeze({
  releaseDmlVramAfterSynthesis: false,
  releaseDiffStepBeforeVocoder: false,
});

const ENUM_SETTINGS = {
  deviceMode: ['smart', 'manual', 'advanced'],
  inferenceProvider: INFERENCE_PROVIDERS,
  modelPrecision: ['fp32', 'fp16', 'int8', 'int8-npu'],  midiExtractTool: ['fcpe', 'basicpitch', 'rmvpe'],
  audioOutputMode: ['shared', 'exclusive'],
  audioBitDepth: ['float32', 'int32', 'int24', 'int16'],
  vocoderType: ['default', 'sifigan'],
  sifiganPrecision: ['fp32', 'fp16'],
  japaneseVocalization: ['en-phonemes', 'hybrid', 'jp-lora'],
  vocoderChunkMode: ['smart', 'manual'],
  ortGraphOptLevel: ['disabled', 'basic', 'extended', 'all'],
  ortExecutionMode: ['sequential', 'parallel'],
  ortLogSeverityLevel: ['verbose', 'info', 'warning', 'error', 'fatal'],
  updateChannel: ['nightly', 'release'],
  fcpeThreshold: ['low', 'mid', 'high'],
  fcpeSmoothing: ['low', 'medium', 'high'],
  fcpeQuantization: ['strict', 'pitchbend'],
};

const NUMERIC_SETTINGS = {
  previewDiffSteps: [4, 64, 32], previewCfgStrength: [0, 10, 3], previewCfgRescale: [0, 1, 0.75],
  previewDiffStepChunkFrames: [100, 2000, 500], previewDiffStepOverlapFrames: [0, 200, 50],
  exportDiffSteps: [4, 64, 32], exportCfgStrength: [0, 10, 3], exportCfgRescale: [0, 1, 0.75], exportSampleRate: [24000, 96000, 48000],
  audioSampleRate: [8000, 192000, 48000], audioBufferSize: [64, 4096, 1024], audioVolume: [0, 1, 1],
  vocoderChunkFrames: [256, 4096, 1024], ortIntraOpNumThreads: [0, 64, 0], ortInterOpNumThreads: [0, 64, 0],
  npuDiffBatchSize: [1, 4, 1], npuVocoderBatchSize: [1, 4, 1],
  fcpeF0Min: [20, 2000, 80], fcpeF0Max: [20, 2000, 880],
  fcpeMinNoteDuration: [0.01, 1, 0.05], fcpeBpm: [40, 240, 120],
};

/**
 * 分块几何迁移（chunkGeometryVersion 2）。
 *
 * v1: `diffStepChunkFrames` 是**窗口总长**（含 overlap），每块实际新生成
 *     `chunkFrames - overlap` 帧。
 * v2: 它是**每块提交帧数**（不含上文），上文另加 50~100 帧（吸附音符起点）。
 *
 * 直接沿用旧值会让块间隔放大约 `overlap/commit`（50/450 ≈ 11%），用户看到
 * 的数字与实际产出的音频长度也不再对应。这里按「保持提交长度大致不变」折算，
 * 并写入版本号防止重复折算（迁移是幂等的）。
 *
 * 注：吸附到音符起点后无法精确保持原步长，迁移目标是量级一致，不是逐帧等价。
 */
function migrateChunkGeometry(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  if (Number.isFinite(settings.chunkGeometryVersion) && settings.chunkGeometryVersion >= 2) {
    return settings;
  }
  const legacyChunk = settings.previewDiffStepChunkFrames;
  if (Number.isFinite(legacyChunk) && legacyChunk > 0) {
    const overlap = Number.isFinite(settings.previewDiffStepOverlapFrames)
      ? settings.previewDiffStepOverlapFrames
      : 50;
    settings.previewDiffStepChunkFrames = Math.max(100, Math.round(legacyChunk - overlap));
  }
  settings.chunkGeometryVersion = 2;
  return settings;
}

/** Normalize persisted and IPC-provided settings at the trust boundary. */
function normalizeSettings(settings) {
  const out = { ...(settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {}) };
  for (const [key, allowed] of Object.entries(ENUM_SETTINGS)) {
    if (out[key] !== undefined && !allowed.includes(out[key])) delete out[key];
  }
  for (const [key, [min, max, fallback]] of Object.entries(NUMERIC_SETTINGS)) {
    if (out[key] === undefined) continue;
    const n = Number(out[key]);
    out[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  }
  if (out.audioSampleRate !== undefined && ![22050, 24000, 44100, 48000, 96000, 192000].includes(out.audioSampleRate)) out.audioSampleRate = 48000;
  if (out.exportSampleRate !== undefined && ![24000, 44100, 48000, 96000].includes(out.exportSampleRate)) out.exportSampleRate = 48000;
  if (out.exportBitDepth !== undefined && ![16, 24, 32].includes(out.exportBitDepth)) out.exportBitDepth = 32;
  if (out.audioBufferSize !== undefined && ![64, 128, 256, 512, 1024, 2048, 4096].includes(out.audioBufferSize)) out.audioBufferSize = 1024;
  if (out.preferredDeviceId !== undefined && out.preferredDeviceId !== null && out.preferredDeviceId !== 'npu' && out.preferredDeviceId !== 'webnn-gpu' && !Number.isInteger(out.preferredDeviceId)) delete out.preferredDeviceId;
  if (out.modelDeviceMapping !== undefined && (typeof out.modelDeviceMapping !== 'object' || out.modelDeviceMapping === null || Array.isArray(out.modelDeviceMapping))) out.modelDeviceMapping = {};
  // API Provider 元数据：settings.json 是信任边界，只保留结构合法的条目，
  // 密钥不在这里（见 apiProviderStore.js / secretsStore.js）。
  if (out.apiProviders !== undefined) {
    if (!Array.isArray(out.apiProviders)) {
      delete out.apiProviders;
    } else {
      out.apiProviders = out.apiProviders.slice(0, 32).filter((p) =>
        p && typeof p === 'object' && !Array.isArray(p)
        && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.url === 'string'
        && /^https?:\/\//i.test(p.url)
      ).map((p) => ({
        id: p.id.slice(0, 64), name: p.name.slice(0, 64),
        url: p.url.slice(0, 512), builtin: p.builtin === true,
      }));
    }
  }
  if (out.activeApiProviderId !== undefined && typeof out.activeApiProviderId !== 'string') {
    delete out.activeApiProviderId;
  }
  // FCSinger 已改为应用内下载的本地 ONNX 模型；清掉旧版本遗留的路径设置。
  if (out.fcsingerHome !== undefined) delete out.fcsingerHome;
  // 写注册表的开关：只认严格的 true。字符串 "true" / 1 一律当关 —— 这个开关的
  // 副作用是改用户系统，宽松解析的代价不对称。
  if (out.pluginFileAssociations !== undefined) out.pluginFileAssociations = out.pluginFileAssociations === true;
  return out;
}

let _settingsCache = null;
let cachedDMLDevices = null;

function getSettingsFilePath() {
  // A6: 文件名由 ConfigStore 统一登记，主进程不再就地拼 userData 路径。
  return require('./configStore').getConfigPath('settings');
}

function setCachedDMLDevices(devices) {
  cachedDMLDevices = devices;
}

function loadSettings() {
  if (_settingsCache) return _settingsCache;
  // worker_threads: require('electron') returns a path string, not an app
  // object with getPath(). If the main process already injected a settings
  // snapshot via workerData, use it directly to avoid the crash.
  const snapshot = globalThis.__SXS_SETTINGS_SNAPSHOT__;
  if (snapshot && typeof snapshot === 'object' && Object.keys(snapshot).length > 0) {
    _settingsCache = { ...snapshot };
  } else {
    try {
      const filePath = getSettingsFilePath();
      if (fs.existsSync(filePath)) {
        _settingsCache = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      } else {
        _settingsCache = {};
      }
    } catch (err) {
      console.warn('[Main] Failed to load settings, using defaults:', err.message);
      _settingsCache = {};
    }
  }
  if (!Number.isFinite(_settingsCache.audioSampleRate)) _settingsCache.audioSampleRate = 48000;
  if (![24000, 44100, 48000, 96000].includes(_settingsCache.exportSampleRate)) _settingsCache.exportSampleRate = 48000;
  if (![16, 24, 32].includes(_settingsCache.exportBitDepth)) _settingsCache.exportBitDepth = 32;

  // Merge defaults for theme fields
  if (typeof _settingsCache.theme !== 'string') {
    _settingsCache.theme = DEFAULT_THEME;
  }
  if (typeof _settingsCache.themePerWindow !== 'object' || _settingsCache.themePerWindow === null || Array.isArray(_settingsCache.themePerWindow)) {
    _settingsCache.themePerWindow = { ...DEFAULT_THEME_PER_WINDOW };
  }

  // Migration: removed contrast-onyx theme -> fall back to default
  if (_settingsCache.theme === 'contrast-onyx') {
    _settingsCache.theme = DEFAULT_THEME;
  }

  // Migration: old deviceId (number) -> deviceMode + preferredDeviceId + preferredDeviceType
  if (_settingsCache.deviceMode === undefined) {
    if (typeof _settingsCache.deviceId === 'number') {
      _settingsCache.deviceMode = 'manual';
      _settingsCache.preferredDeviceId = _settingsCache.deviceId;
      // Try to look up deviceType from cachedDMLDevices
      if (cachedDMLDevices) {
        const matched = cachedDMLDevices.find(d => d.dxgiAdapterNumber === _settingsCache.deviceId);
        if (matched && matched.deviceType) {
          _settingsCache.preferredDeviceType = matched.deviceType;
        }
      }
    } else {
      // deviceId is null/undefined and no deviceMode set
      _settingsCache.deviceMode = 'smart';
    }
  }

  // Vocoder 分片长度模式：'smart' 依据显存智能分配，'manual' 用户手动指定帧数
  if (_settingsCache.vocoderChunkMode !== 'manual') {
    _settingsCache.vocoderChunkMode = 'smart';
  }
  if (typeof _settingsCache.vocoderChunkFrames !== 'number' || !Number.isFinite(_settingsCache.vocoderChunkFrames) || _settingsCache.vocoderChunkFrames <= 0) {
    _settingsCache.vocoderChunkFrames = 1024;
  }

  // 合成完成后是否释放并重建重型 DML session，强制回收 DirectML 内存池（默认关闭，仅 DML 后端有效）
  if (typeof _settingsCache.releaseDmlVramAfterSynthesis !== 'boolean') {
    _settingsCache.releaseDmlVramAfterSynthesis = DEFAULT_SESSION_RELEASE_SETTINGS.releaseDmlVramAfterSynthesis;
  }

  // Vocoder 推理前是否临时释放 diffStep session（默认关闭，仅 DML 后端有效）
  // diffStep 模型权重 + 32 步 diffusion 激活工作区（~2GB）在 vocoder 推理期间仍占用显存，
  // 与 vocoder 激活叠加易触发 DXGI_ERROR_DEVICE_REMOVED (0x887A0006) / TDR (屏幕全黑)。
  // 开启后：diffusion 完成 → 释放 diffStep → vocoder 推理 → 重载 diffStep。
  // 代价：每次 vocoder 推理后需重载 diffStep（~1-3秒），多 segment 合成会变慢。
  // 默认 false：尊重用户显式选择。只有用户开启时，OOM 路径才允许释放并重试。
  // WebNN 路径无需此优化（diffStep 在渲染进程，vocoder 在主进程 DML，互不抢占显存）。
  if (typeof _settingsCache.releaseDiffStepBeforeVocoder !== 'boolean') {
    _settingsCache.releaseDiffStepBeforeVocoder = DEFAULT_SESSION_RELEASE_SETTINGS.releaseDiffStepBeforeVocoder;
  }

  // 诊断模式（默认关闭）。开启后输出 [DiffusionDiag] / [VocoderDiag] 统计/采样日志，
  // 用于排查 NaN/Inf / silent failure 等推理问题。NaN/Inf 致命错误（console.error）
  // 始终输出，不受此开关影响。
  if (typeof _settingsCache.diagnosticMode !== 'boolean') {
    _settingsCache.diagnosticMode = false;
  }

  // Vocoder 分块间重叠帧数（默认 32，范围 8-96）。重叠越大边界越平滑但计算量增加。
  // 与 shared/constants.js 的 VOCODER_OVERLAP_FRAMES 常量对齐（32 帧 ≈ 640ms 感受野）。
  // 用户可在 settings.json 覆盖；运行时由 pipeline/index.js 透传到 runVocoderChunked。
  if (!Number.isFinite(_settingsCache.vocoderOverlapFrames) ||
      _settingsCache.vocoderOverlapFrames < 8 || _settingsCache.vocoderOverlapFrames > 96) {
    _settingsCache.vocoderOverlapFrames = 32;
  }

  // 末端 EBU R128 响度归一化（−14 LUFS）+ true-peak 限制器（−1 dBTP）。
  // 默认开启，符合流媒体分发标准；关闭时仅保留旧的 normalizePeakTo(0.95) 行为。
  if (typeof _settingsCache.enableLoudnormFinal !== 'boolean') {
    _settingsCache.enableLoudnormFinal = true;
  }

  // 参考音频降采样（44.1k/48k → 24k）前的 2× 过采样抗混叠管线：
  // 2× 零填充（含 L=2 增益补偿）→ 二阶 Butterworth 抗镜像 LP（srcSr/2）
  // → 抗混叠 LP（dstSr/2）→ 抽取。只作用于 resampleLinear 的降采样分支，
  // 即参考 mel / 参考 F0 提取；导出路径（24k → 48k）是上采样，不走这条分支。
  // 默认关闭以保持默认输出特征不变；开启后高频混叠抑制更好（11 kHz 以上约 2–4 dB 衰减）。
  if (typeof _settingsCache.enableAntiAliasing !== 'boolean') {
    _settingsCache.enableAntiAliasing = false;
  }

  // SDEdit 局部修复（默认关闭）。检测 diffusion 输出 mel 局部 NaN/能量突变后用浅噪声重噪
  // + 少步重采样修复（STORK-2 5 步，仅更新异常帧）。默认 false 时不执行任何修复代码路径。
  if (typeof _settingsCache.enableSDEditRepair !== 'boolean') {
    _settingsCache.enableSDEditRepair = false;
  }

  // 固定噪声种子（可复现合成）。默认关闭 = 每次合成 Math.random（线上历史行为）。
  // 开启后每次合成入口用同一种子重置噪声 RNG：同一项目多次预览/导出结果逐位一致，
  // 便于对比参数效果与锁定满意的渲染（扩散固有乐句级响度波动 ±3dB 量级，见
  // scripts/ab_seed_variance.js）。种子范围 [0, 0xFFFFFFFF]。
  if (typeof _settingsCache.fixedNoiseSeedEnabled !== 'boolean') {
    _settingsCache.fixedNoiseSeedEnabled = false;
  }
  if (!Number.isFinite(_settingsCache.fixedNoiseSeed)) {
    _settingsCache.fixedNoiseSeed = 1234;
  } else {
    _settingsCache.fixedNoiseSeed = Math.max(0, Math.min(0xFFFFFFFF, Math.floor(_settingsCache.fixedNoiseSeed)));
  }

  // ===== Q-Drift 推理期漂移校正（arXiv:2603.18095）=====
  // 针对 FP16 DiT 多步量化误差累积的采样器侧校正。预览与导出各自一个开关，
  // 与 preview*/export* 系列参数保持同样的镜像惯例。
  //
  // ★ 这里刻意 **不** 给默认值：未显式设置时由
  //   src/inference/pipeline/qdrift/defaults.js 的 resolveQDriftDefault() 按
  //   modelPrecision 推断（fp16 → 开，其余 → 关）。一旦在此处把它固化成布尔值，
  //   用户之后切换模型精度时开关就会永远停在陈旧值上。
  //
  // 迁移：早期版本用过单键 enableQDrift，会把推断默认值写死成 false。检测到就丢弃，
  // 让配置回到"未设置 = 跟随精度"的语义（该键只在开发期存在过，无用户数据价值）。
  if (_settingsCache.enableQDrift !== undefined) {
    delete _settingsCache.enableQDrift;
  }

  // ===== Task 11: CFG 强度曲线调度 =====
  // 在 diffusion 采样循环中按 step 动态调整 CFG 引导强度。
  // mode: 'constant'（固定，与改造前字节一致）| 'linear'（线性）| 'cosine'（余弦）| 'custom'（关键帧）
  // cfgStrengthStart: null 时回退到 cfgStrength * 0.5（linear/cosine 从 0.5×cfg 上升到 cfg）
  // cfgScheduleKeyframes: null 或 [{step, value}, ...]（custom 模式分段线性插值）
  // 默认 'constant'：官方全程恒定 CFG、无调度；任何非恒定调度都偏离官方采样合约。
  // 顶层键为通用默认；preview*/export* 镜像键分别覆盖预览/导出路径。
  const _validScheduleModes = ['constant', 'linear', 'cosine', 'custom'];
  if (!_validScheduleModes.includes(_settingsCache.cfgScheduleMode)) {
    _settingsCache.cfgScheduleMode = 'constant';
  }
  if (_settingsCache.cfgStrengthStart !== null && !Number.isFinite(_settingsCache.cfgStrengthStart)) {
    _settingsCache.cfgStrengthStart = null;
  }
  if (_settingsCache.cfgScheduleKeyframes !== null && !Array.isArray(_settingsCache.cfgScheduleKeyframes)) {
    _settingsCache.cfgScheduleKeyframes = null;
  }
  // 预览镜像键
  if (!_validScheduleModes.includes(_settingsCache.previewCfgScheduleMode)) {
    _settingsCache.previewCfgScheduleMode = 'constant';
  }
  if (_settingsCache.previewCfgStrengthStart !== null && !Number.isFinite(_settingsCache.previewCfgStrengthStart)) {
    _settingsCache.previewCfgStrengthStart = null;
  }
  if (_settingsCache.previewCfgScheduleKeyframes !== null && !Array.isArray(_settingsCache.previewCfgScheduleKeyframes)) {
    _settingsCache.previewCfgScheduleKeyframes = null;
  }
  // 导出镜像键
  if (!_validScheduleModes.includes(_settingsCache.exportCfgScheduleMode)) {
    _settingsCache.exportCfgScheduleMode = 'constant';
  }
  if (_settingsCache.exportCfgStrengthStart !== null && !Number.isFinite(_settingsCache.exportCfgStrengthStart)) {
    _settingsCache.exportCfgStrengthStart = null;
  }
  if (_settingsCache.exportCfgScheduleKeyframes !== null && !Array.isArray(_settingsCache.exportCfgScheduleKeyframes)) {
    _settingsCache.exportCfgScheduleKeyframes = null;
  }

  // ===== Dynamic Thresholding (Imagen, arXiv:2205.11487) =====
  // Per-frame percentile clipping of CFG-predicted mel before rescale.
  // Prevents over-exposure artifacts at high CFG strengths.
  // previewDynamicThresholdEnabled / exportDynamicThresholdEnabled: boolean (default false)
  // previewDynamicThresholdPercentile / exportDynamicThresholdPercentile: 0.9–0.999 (default 0.995)
  if (typeof _settingsCache.previewDynamicThresholdPercentile !== 'number' ||
      !Number.isFinite(_settingsCache.previewDynamicThresholdPercentile) ||
      _settingsCache.previewDynamicThresholdPercentile < 0.9 ||
      _settingsCache.previewDynamicThresholdPercentile > 0.999) {
    _settingsCache.previewDynamicThresholdPercentile = 0.995;
  }
  if (typeof _settingsCache.exportDynamicThresholdPercentile !== 'number' ||
      !Number.isFinite(_settingsCache.exportDynamicThresholdPercentile) ||
      _settingsCache.exportDynamicThresholdPercentile < 0.9 ||
      _settingsCache.exportDynamicThresholdPercentile > 0.999) {
    _settingsCache.exportDynamicThresholdPercentile = 0.995;
  }

  // ===== 预览 diffStep 分块推理设置 =====
  // 预览时将 diffStep 的目标帧分块推理（每块独立运行完整扩散循环，再交叉淡入淡出拼接）。
  // 注意力复杂度 O(n²)，分块可显著加速长片段预览，代价是块边界可能产生轻微伪影。
  // 仅影响预览路径（getPreviewInferenceOptions 传入），导出始终使用整段推理。
  // 默认开启：缺失或非布尔值一律按开启处理。
  if (typeof _settingsCache.previewDiffStepChunkEnabled !== 'boolean') {
    _settingsCache.previewDiffStepChunkEnabled = true;
  }
  if (!Number.isFinite(_settingsCache.previewDiffStepChunkFrames) || _settingsCache.previewDiffStepChunkFrames < 100) {
    _settingsCache.previewDiffStepChunkFrames = 500;
  }
  if (!Number.isFinite(_settingsCache.previewDiffStepOverlapFrames) || _settingsCache.previewDiffStepOverlapFrames < 0) {
    _settingsCache.previewDiffStepOverlapFrames = 50;
  }

  // 编辑后自动实时推理（默认关闭）。
  // 开启后，分片编辑器检测到音符/音高曲线/包络等改动会在后台自动重新推理预览音频，
  // 复用 OnnxSVSPipeline 的分片级缓存：未改动 segment 命中缓存直接复用，只有被改动
  // 的 segment 才真正跑 diffusion+vocoder。
  // 多个 segment 同时被改动时，按 options.priorityTimeSec（播放进度条位置，缺失则取
  // 第一个失配即为改动的 segment）优先推理，使改动处尽快产出新音频。
  // 代价：每次停止编辑都会触发一次后台推理，显著增加 GPU/CPU 占用与功耗发热，
  // 且在推理期间会与前台播放争抢显存，因此默认 false。
  if (typeof _settingsCache.autoRealtimeInference !== 'boolean') {
    _settingsCache.autoRealtimeInference = false;
  }

  if (!INFERENCE_PROVIDERS.includes(_settingsCache.inferenceProvider)) {
    _settingsCache.inferenceProvider = 'ortnode';
  }
  // 'cpu' 是用户显式选择的全局强制 CPU 后端：所有模型都不再尝试 WinML/DML。
  // 必须进白名单，否则下次 loadSettings() 会把它静默重置成 'auto'，设置无法持久化。
  if (!['auto', 'winml', 'dml', 'cpu'].includes(_settingsCache.nativeInferenceBackend)) {
    _settingsCache.nativeInferenceBackend = 'auto';
  }
  if (typeof _settingsCache.winmlPreferredEp !== 'string') {
    _settingsCache.winmlPreferredEp = '';
  }
  // 同一 EP 的不同硬件分开选（OpenVINO 的 gpu / cpu / npu）。空串表示
  // "沿用该 EP 暴露的全部设备"，与旧配置（只有 winmlPreferredEp）等价。
  const winmlDevice = String(_settingsCache.winmlPreferredDevice || '').toLowerCase();
  _settingsCache.winmlPreferredDevice = ['gpu', 'cpu', 'npu'].includes(winmlDevice) ? winmlDevice : '';

  // ===== ONNX Runtime session 选项 =====
  // 这些选项在模型加载时（InferenceSession.create）生效，修改后需要重置 pipeline。
  // 详细说明在 settings.html 的 "ORT 高级设置" 区域。
  // 默认值策略见 src/inference/shared/ortOptions.js。

  // 是否启用内存模式优化（默认 true，ORT 官方默认值）。
  // DML 路径会单独受 ortForceMemPatternOnDml 控制。
  if (typeof _settingsCache.ortEnableMemPattern !== 'boolean') {
    _settingsCache.ortEnableMemPattern = true;
  }

  // 是否在 DML 执行提供者路径上启用 enableMemPattern（默认 false，高风险项）。
  // 原因：DML EP + memory pattern 会导致 DirectML 过度预分配 GPU 内存池，
  // 可能引发 OOM 或 TDR。仅在显存充裕且想测试 DML 路径下内存复用收益时开启。
  if (typeof _settingsCache.ortForceMemPatternOnDml !== 'boolean') {
    _settingsCache.ortForceMemPatternOnDml = false;
  }

  // 是否启用 CPU 内存池分配器（默认 true）
  if (typeof _settingsCache.ortEnableCpuMemArena !== 'boolean') {
    _settingsCache.ortEnableCpuMemArena = true;
  }

  // Windows ML vendor EP（实验特性，默认关闭）。
  // 开启后主模型（diff_step/vocoder/preflow）在兼容设备上优先尝试
  // TensorRT-RTX / OpenVINO 插件 EP，失败自动回落 DML/CPU。
  // 详见 src/inference/winml/winmlProvider.js
  if (typeof _settingsCache.winmlEnabled !== 'boolean') {
    _settingsCache.winmlEnabled = false;
  }

  // 可选：手动指定 Microsoft.WindowsAppRuntime.Bootstrap.dll 路径。
  if (_settingsCache.winmlBootstrapDllPath !== undefined &&
      (typeof _settingsCache.winmlBootstrapDllPath !== 'string' || !_settingsCache.winmlBootstrapDllPath)) {
    delete _settingsCache.winmlBootstrapDllPath;
  }

  // 图优化级别: 'disabled' | 'basic' | 'extended' | 'all'（默认 'all'）
  if (!['disabled', 'basic', 'extended', 'all'].includes(_settingsCache.ortGraphOptLevel)) {
    _settingsCache.ortGraphOptLevel = 'all';
  }

  // 执行模式: 'sequential' | 'parallel'（默认 'sequential'）
  if (_settingsCache.ortExecutionMode !== 'sequential' && _settingsCache.ortExecutionMode !== 'parallel') {
    _settingsCache.ortExecutionMode = 'sequential';
  }

  // 算子内并发线程数（CPU 路径有效；0 = 自动，由 ORT 决定）
  if (!Number.isFinite(_settingsCache.ortIntraOpNumThreads) || _settingsCache.ortIntraOpNumThreads < 0) {
    _settingsCache.ortIntraOpNumThreads = 0;
  }

  // 算子间并发线程数（CPU 路径有效；0 = 自动，由 ORT 决定）
  if (!Number.isFinite(_settingsCache.ortInterOpNumThreads) || _settingsCache.ortInterOpNumThreads < 0) {
    _settingsCache.ortInterOpNumThreads = 0;
  }

  // 日志严重级别: 'verbose' | 'info' | 'warning' | 'error' | 'fatal'（默认 'warning'）
  // 注意：开启 verbose 会显著影响推理性能（大量 IO），仅用于排查问题。
  if (!['verbose', 'info', 'warning', 'error', 'fatal'].includes(_settingsCache.ortLogSeverityLevel)) {
    _settingsCache.ortLogSeverityLevel = 'warning';
  }

  // SiFiGAN 精度: 'fp32' (默认, 全精度) | 'fp16' (低质量, cos≈0.95)
  // 仅在 vocoderType === 'sifigan' 时生效，控制加载 sifigan_vocoder_dml_fp16.onnx 还是 sifigan_vocoder_dml.onnx
  if (_settingsCache.sifiganPrecision !== 'fp16' && _settingsCache.sifiganPrecision !== 'fp32') {
    _settingsCache.sifiganPrecision = 'fp32';
  }

  // Japanese vocalization method: 'en-phonemes' (default — English ARPAbet on the
  // base multilingual model: one mora = onset+vowel, AO1 for お段, L for ら行,
  // ん place assimilation; no Cantonese syllables)
  // | 'hybrid' (same ARPAbet conversion but prefers a Cantonese yue_ syllable
  //   where one is closer — opt-in, keeps Cantonese timbre)
  // | 'jp-lora' (JP LoRA models, in development — not available for download yet)
  if (_settingsCache.japaneseVocalization !== 'en-phonemes' && _settingsCache.japaneseVocalization !== 'hybrid' && _settingsCache.japaneseVocalization !== 'jp-lora') {
    _settingsCache.japaneseVocalization = 'en-phonemes';
  }

  // Vocoder type default + startup fallback:
  // If stored value is 'sifigan' but none of the SiFiGAN model files exist,
  // temporarily fall back to 'default' for this run (settings.json is NOT modified).
  // Recognized SiFiGAN files (in priority order):
  //   sifigan_vocoder_dml_fp16.onnx (FP16, preferred)
  //   sifigan_vocoder_dml.onnx      (FP32 DML optimized)
  //   sifigan_vocoder.onnx          (FP32 plain)
  if (typeof _settingsCache.vocoderType !== 'string') {
    _settingsCache.vocoderType = 'default';
  } else if (_settingsCache.vocoderType === 'sifigan') {
    try {
      const { getModelDir } = require('./modelDir');
      const modelDir = getModelDir();
      const sifiganFp16Onnx = path.join(modelDir, 'sifigan_vocoder_dml_fp16.onnx');
      const sifiganOnnx = path.join(modelDir, 'sifigan_vocoder_dml.onnx');
      const sifiganFallback = path.join(modelDir, 'sifigan_vocoder.onnx');
      const hasAny = fs.existsSync(sifiganFp16Onnx)
                  || fs.existsSync(sifiganOnnx)
                  || fs.existsSync(sifiganFallback);
      if (!hasAny) {
        console.warn('[Main] vocoderType=sifigan but no SiFiGAN onnx file found, falling back to default for this run');
        _settingsCache.vocoderType = 'default';
      }
    } catch (err) {
      console.warn('[Main] Failed to detect SiFiGAN model files, falling back to default:', err.message);
      _settingsCache.vocoderType = 'default';
    }
  }

  // Update check settings
  if (_settingsCache.updateChannel !== 'nightly' && _settingsCache.updateChannel !== 'release') {
    _settingsCache.updateChannel = 'release';
  }
  if (typeof _settingsCache.autoCheckUpdates !== 'boolean') {
    _settingsCache.autoCheckUpdates = true;
  }
  if (typeof _settingsCache.skippedAppVersion !== 'string') {
    _settingsCache.skippedAppVersion = null;
  }
  if (typeof _settingsCache.dontRemindAppUpdates !== 'boolean') {
    _settingsCache.dontRemindAppUpdates = false;
  }
  if (typeof _settingsCache.lastUpdateCheckTime !== 'string') {
    _settingsCache.lastUpdateCheckTime = null;
  }

  _settingsCache = migrateChunkGeometry(_settingsCache);
  _settingsCache = normalizeSettings(_settingsCache);
  return _settingsCache;
}

// W7: Atomic settings write. Writes to settings.json.tmp then renames it
// (atomic on the same filesystem) to settings.json, so a crash mid-write
// cannot leave a truncated/invalid JSON file that would lose all settings
// on next launch. On failure the cache is invalidated and an error result
// is returned so callers do not report a false success.
//
// 临时文件名必须每次唯一：settings:save / 主题切换 / 模型下载进度会从不同窗口
// 并发调到这里，共用一个 `settings.json.tmp` 时后一个 rename 会撞上"源文件已被
// 前一个搬走"→ ENOENT（ConfigStore 的 locale 写就踩过这个坑，见 configStore.js）。
let _saveTmpSeq = 0;

async function saveSettingsFile(settings) {
  const filePath = getSettingsFilePath();
  _saveTmpSeq += 1;
  const tmpPath = `${filePath}.${process.pid}.${_saveTmpSeq}.tmp`;
  try {
    const data = JSON.stringify(settings, null, 2);
    await fs.promises.writeFile(tmpPath, data, 'utf-8');
    try {
      await fs.promises.rename(tmpPath, filePath);
    } catch (renameErr) {
      // On Windows, rename may fail if the target exists; fall back to a
      // synchronous rename which POSIX-overwrites the target.
      try {
        fs.renameSync(tmpPath, filePath);
      } catch (_) {
        throw renameErr;
      }
    }
    _settingsCache = null;
    return { success: true };
  } catch (err) {
    console.error('[Main] Failed to save settings:', err);
    // Clean up the leftover temp file if it still exists.
    try { await fs.promises.unlink(tmpPath); } catch (_) {}
    invalidateSettingsCache();
    return { success: false, error: err.message };
  }
}

function invalidateSettingsCache() {
  _settingsCache = null;
}

const ALLOWED_SETTINGS_KEYS = [
  'deviceId', 'modelDir', 'modelPrecision', 'midiExtractTool', 'useRosvot',
  'previewDiffSteps', 'previewCfgStrength', 'previewCfgRescale', 'previewSampler',
  'previewDiffStepChunkEnabled', 'previewDiffStepChunkFrames', 'previewDiffStepOverlapFrames',
  'exportDiffSteps', 'exportCfgStrength', 'exportCfgRescale', 'exportSampler',
  'audioOutputMode', 'audioOutputDevice', 'audioSampleRate', 'audioBitDepth', 'exportSampleRate', 'exportBitDepth',
  'audioBufferSize', 'audioVolume', 'locale',
  'theme', 'themePerWindow',
  'deviceMode', 'preferredDeviceId', 'preferredDeviceType', 'modelDeviceMapping',
  'vocoderType', 'sifiganPrecision', 'japaneseVocalization',
  'vocoderChunkMode', 'vocoderChunkFrames',
  'releaseDmlVramAfterSynthesis',
  'releaseDiffStepBeforeVocoder',
  'diagnosticMode',
  'pluginFileAssociations',
  'vocoderOverlapFrames',
  'enableLoudnormFinal',
  'enableAntiAliasing',
  'enableSDEditRepair',
  'previewEnableQDrift',
  'exportEnableQDrift',
  'fixedNoiseSeedEnabled',
  'fixedNoiseSeed',
  'cfgScheduleMode',
  'cfgStrengthStart',
  'cfgScheduleKeyframes',
  'previewCfgScheduleMode',
  'previewCfgStrengthStart',
  'previewCfgScheduleKeyframes',
  'exportCfgScheduleMode',
  'exportCfgStrengthStart',
  'exportCfgScheduleKeyframes',
  'previewDynamicThresholdEnabled',
  'previewDynamicThresholdPercentile',
  'exportDynamicThresholdEnabled',
  'exportDynamicThresholdPercentile',
  'autoRealtimeInference',
  'inferenceProvider',
  'apiProviders',
  'activeApiProviderId',
  'nativeInferenceBackend',
  'winmlPreferredEp',
  'winmlPreferredDevice',
  'ortEnableMemPattern',
  'ortForceMemPatternOnDml',
  'ortEnableCpuMemArena',
  'winmlEnabled',
  'winmlBootstrapDllPath',
  'ortGraphOptLevel',
  'ortExecutionMode',
  'ortIntraOpNumThreads',
  'ortInterOpNumThreads',
  'ortLogSeverityLevel',
  'npuDiffBatchSize',
  'npuVocoderBatchSize',
  'updateChannel',
  'autoCheckUpdates',
  'skippedAppVersion',
  'dontRemindAppUpdates',
  'lastUpdateCheckTime',
  // FCPE MIDI extraction parameters (global, used by all FCPE call sites)
  'fcpeThreshold', 'fcpeSmoothing', 'fcpeQuantization',
  'fcpeF0Min', 'fcpeF0Max', 'fcpeF0RangeAuto',
  'fcpeMinNoteDuration', 'fcpeAutoBpm', 'fcpeBpm', 'fcpeNormalize',
];

async function updateLocaleSetting(locale) {
  const mainLocales = require('./locale').getMainLocales();
  if (locale && mainLocales[locale]) {
    setLocale(locale);
    // A6: 与 settingsIpc.js:updateLocale 走同一个写入口（此前两处各拼一次路径）。
    await require('./configStore').writeJsonConfig('locale', { locale });
  }
}

module.exports = {
  loadSettings,
  saveSettingsFile,
  invalidateSettingsCache,
  setCachedDMLDevices,
  getSettingsFilePath,
  ALLOWED_SETTINGS_KEYS,
  updateLocaleSetting,
  normalizeSettings,
  migrateChunkGeometry,
  DEFAULT_THEME,
  DEFAULT_THEME_PER_WINDOW,
  DEFAULT_SESSION_RELEASE_SETTINGS,
};
