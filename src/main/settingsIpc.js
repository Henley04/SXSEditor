const { shell } = require('electron');
const { loadSettings, saveSettingsFile, ALLOWED_SETTINGS_KEYS, updateLocaleSetting, normalizeSettings } = require('./settings');
const { classifyDeviceFromName, ensureGPUInfo, getGPUPhase, detectNPUCached, getVocoderChunkFramesInfo, getVocoderChunkFramesTable } = require('./gpuInfo');
const { getModelDir } = require('./modelDir');
const { enumerateDMLDevices } = require('../inference/pipeline');
const { getSvsPipeline, resetSvsPipeline } = require('./svsIpc');
const { resetRmvpe, resetBasicPitch, resetRosvot } = require('./pitchMidiIpc');
const { isSystemPath, authorizePathExact } = require('./security');
const { t } = require('./locale');
const { safeHandle } = require('./ipcSafe');
const { IPC_CHANNELS } = require('../shared/ipcChannels');

// W10: Semantic value validation for known setting keys.
// The whitelist (ALLOWED_SETTINGS_KEYS) only filters by key name; these
// validators constrain values so a bad modelDir (system path), an out-of-range
// vocoderChunkFrames, an unknown modelPrecision, or a malformed theme id
// cannot be persisted. Invalid values are skipped with a warning rather
// than failing the whole save, to avoid breaking existing saves.
const VALID_MODEL_PRECISIONS = ['fp32', 'fp16', 'int8', 'int8-npu'];
// Theme ids are kebab-case (matches src/themes/themeValidator.js ID_RE).
// Built-in + user themes both follow this format.
const THEME_ID_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const BOOLEAN_SETTING_KEYS = new Set([
  'useRosvot',
  'previewDiffStepChunkEnabled',
  'releaseDmlVramAfterSynthesis',
  'releaseDiffStepBeforeVocoder',
  'ortEnableMemPattern',
  'ortForceMemPatternOnDml',
  'ortEnableCpuMemArena',
  'autoCheckUpdates',
  'dontRemindAppUpdates',
  'enableLoudnormFinal',
  'enableAntiAliasing',
  'enableSDEditRepair',
  'previewEnableQDrift',
  'exportEnableQDrift',
  'diagnosticMode',
  'pluginFileAssociations',
  'previewDynamicThresholdEnabled',
  'exportDynamicThresholdEnabled',
]);

function isValidSettingValue(key, value) {
  switch (key) {
    case 'modelDir':
      // Allow empty string (clears the custom dir); otherwise must be a
      // non-system path string.
      if (typeof value !== 'string') return false;
      if (value.length === 0) return true;
      return !isSystemPath(value);
    case 'theme':
      if (typeof value !== 'string') return false;
      if (value.length === 0 || value.length > 200) return false;
      return THEME_ID_RE.test(value);
    case 'vocoderChunkFrames':
      if (typeof value !== 'number' || !Number.isFinite(value)) return false;
      if (!Number.isInteger(value)) return false;
      return value >= 1 && value <= 4096;
    case 'modelPrecision':
      return VALID_MODEL_PRECISIONS.includes(value);
    case 'winmlPreferredDevice':
      // 只接受三种硬件类型或空串（空 = 该 EP 的全部设备）。
      return typeof value === 'string' && ['', 'gpu', 'cpu', 'npu'].includes(value.toLowerCase());
    case 'previewDynamicThresholdPercentile':
    case 'exportDynamicThresholdPercentile':
      if (typeof value !== 'number' || !Number.isFinite(value)) return false;
      return value >= 0.9 && value <= 0.999;
    default:
      if (BOOLEAN_SETTING_KEYS.has(key)) {
        return typeof value === 'boolean';
      }
      return true; // unvalidated keys pass through
  }
}

let cachedDMLDevices = null;

// P12: SETTINGS_CHECK_MODELS 会同步扫描 4 个精度目录下的全部模型文件，
// 设置页每次打开/切精度都会调用。以 modelDir 为键做 30s TTL 缓存，
// 避免重复的同步 IO 阻塞主进程；返回结构保持不变。
const MODEL_CHECK_CACHE_TTL_MS = 30000;
// 存在缺失文件时的短 TTL：下载完成后用户会立刻回到设置页。
const MODEL_CHECK_MISSING_TTL_MS = 3000;
let _modelCheckCache = { key: null, at: 0, result: null };

function setCachedDMLDevices(devices) {
  cachedDMLDevices = devices;
}

function getCachedDMLDevices() {
  return cachedDMLDevices;
}

function invalidateDMLDevices() {
  cachedDMLDevices = null;
}

function registerSettingsIpc() {
  // 硬件检测状态（供 UI 显示加载进度）
  safeHandle(IPC_CHANNELS.SETTINGS_GET_HARDWARE_STATUS, async () => {
    return {
      gpuPhase: getGPUPhase(), // 'none' | 'fast' | 'full'
      hasCachedDevices: !!(cachedDMLDevices && cachedDMLDevices.length > 0),
    };
  });

  safeHandle(IPC_CHANNELS.SETTINGS_GET_DML_DEVICES, async (_event, options = {}) => {
    try {
      const includeWebnn = options.includeWebnn === true;
      const enrich = options.enrich === true;
      // Settings discovery must be fast. DML adapter enumeration is authoritative;
      // systeminformation/PowerShell is optional metadata enrichment only.
      let controllers = [];
      if (enrich) controllers = await ensureGPUInfo();
      if (!cachedDMLDevices || cachedDMLDevices.length === 0) {
        cachedDMLDevices = await enumerateDMLDevices(getModelDir(), controllers);
      }
      const devices = [...cachedDMLDevices];
      if (!includeWebnn) return devices;

      const npuResult = await detectNPUCached();
      // 只在 WebNN 路径下 NPU 真的可用时才列出 'NPU (WebNN)' 设备。
      // npuAvailable 可能来自 PnP 硬件回退（WebNN 不可用），那种情况下给用户
      // 一个选了也跑不了的 "NPU (WebNN)" 选项是误导。
      if (npuResult.webnnNpuAvailable && !devices.some(d => d.deviceType === 'npu')) {
        devices.push({ name: 'NPU (WebNN)', deviceType: 'npu', isDiscrete: false,
          vramBytes: 0, vram: '0 MB', vendor: '', source: 'webnn' });
      }
      if (npuResult.gpuAvailable && !devices.some(d => d.deviceType === 'webnn-gpu')) {
        devices.push({ name: t('settings.webnnGpuDevice'), deviceType: 'webnn-gpu', isDiscrete: false,
          vramBytes: 0, vram: '0 MB', vendor: '', source: 'webnn' });
      }
      return devices;
    } catch (err) {
      console.error('[Main] DML device enumeration failed:', err);
      return [];
    }
  });

  // 设置页的设备下拉需要"EP + 硬件"粒度（OpenVINO 的 GPU / CPU / NPU 分开选），
  // 因此返回 listProviderDevices 而不是裸的 catalog 名单。门控关闭时它内部会
  // 自动降级成"只有 EP 名、没有设备"，不会去注册 EP。
  safeHandle(IPC_CHANNELS.SETTINGS_GET_WINML_PROVIDERS, async (_event, options = {}) => {
    if (process.platform !== 'win32') return [];
    try {
      return await require('../inference/winml/winmlProvider')
        .listProviderDevices({ forceRefresh: options?.forceRefresh === true });
    } catch (err) {
      console.warn('[Main] Windows ML provider discovery failed:', err.message);
      return [];
    }
  });

  safeHandle(IPC_CHANNELS.SETTINGS_GET_CURRENT_HARDWARE, async () => {
    try {
      const pipeline = getSvsPipeline();
      if (pipeline && pipeline.initialized) {
        return pipeline.getHardwareInfo();
      }
      return null;
    } catch (err) {
      console.error('[Main] Failed to get current hardware info:', err);
      return null;
    }
  });

  // 智能分配的 vocoder 分片帧数（设置页 UI 显示用）
  // GPU 检测完成后基于最大显存计算，启动前返回默认值。
  safeHandle(IPC_CHANNELS.SETTINGS_GET_VOCODER_CHUNK_FRAMES_INFO, async () => {
    try {
      // 传入当前模型精度 + vocoderType，让设置页显示按精度扣除常驻权重 + 按 vocoder 类型独立分档的 smartFrames
      // SiFiGAN 模式下返回值不再除以上采样倍率（模型体积小，可用更长分片）
      const settings = loadSettings();
      const vocoderType = settings.vocoderType === 'sifigan' ? 'sifigan' : 'default';
      return getVocoderChunkFramesInfo(settings.modelPrecision, vocoderType);
    } catch (err) {
      console.error('[Main] Failed to get vocoder chunk frames info:', err);
      return { gpuPhase: 'none', smartFrames: 1024, bestVramBytes: 0, bestGpuName: null };
    }
  });

  // 不同显存档位下的 vocoder 分片对照表（设置页 UI 展示用）。
  // 以 8GB 为基准，向下扩展到核显（2GB）、向上扩展到旗舰独显（24GB）。
  // 当精度或 vocoder 类型切换时，前端会重新调用此接口刷新对照表。
  safeHandle(IPC_CHANNELS.SETTINGS_GET_VOCODER_CHUNK_FRAMES_TABLE, async () => {
    try {
      const settings = loadSettings();
      const vocoderType = settings.vocoderType === 'sifigan' ? 'sifigan' : 'default';
      return getVocoderChunkFramesTable(settings.modelPrecision, vocoderType);
    } catch (err) {
      console.error('[Main] Failed to get vocoder chunk frames table:', err);
      return [];
    }
  });

  safeHandle(IPC_CHANNELS.SETTINGS_GET, async () => {
    return loadSettings();
  });

  safeHandle(IPC_CHANNELS.SETTINGS_VALIDATE_DEVICES, async () => {
    const settings = loadSettings();
    const deviceMode = settings.deviceMode || 'smart';
    const issues = [];

    const [gpuInfo, npuResult] = await Promise.all([
      ensureGPUInfo(),
      detectNPUCached(),
    ]);
    const dmlDevices = cachedDMLDevices || [];
    const allDevices = [...dmlDevices];

    for (const c of gpuInfo) {
      if (!allDevices.find(d => d.name === c.model)) {
        const vramBytes = (c.memoryTotal || c.vram || 0) * 1024 * 1024;
        const deviceType = classifyDeviceFromName(c.model, vramBytes);
        allDevices.push({
          name: c.model,
          deviceType,
          isDiscrete: deviceType === 'discrete-gpu',
          vramBytes,
          source: 'systeminformation',
        });
      }
    }

    let npuAvailable = npuResult.npuAvailable;
    if (!npuAvailable) {
      npuAvailable = allDevices.some(d => d.deviceType === 'npu');
    }

    if (deviceMode === 'manual') {
      const preferredId = settings.preferredDeviceId;
      const preferredType = settings.preferredDeviceType;
      // NPU is validated at pipeline init via probe — don't flag as issue
      if (preferredType !== 'npu' && preferredId !== undefined && preferredId !== null) {
        const found = allDevices.find(d => d.dxgiAdapterNumber === preferredId);
        if (!found) {
          issues.push({
            type: 'device-not-found',
            mode: 'manual',
            message: `Previously selected device (deviceId=${preferredId}) not found`,
            fix: { deviceMode: 'smart' },
          });
        }
      }
    } else if (deviceMode === 'advanced' && settings.modelDeviceMapping) {
      // NPU mappings are validated at pipeline init — don't flag as issue
    }

    return { issues, deviceMode, npuAvailable, devices: allDevices };
  });

  safeHandle(IPC_CHANNELS.SETTINGS_SAVE, async (event, settings) => {
    const current = loadSettings();
    const filtered = {};
    for (const key of ALLOWED_SETTINGS_KEYS) {
      if (settings[key] === undefined) continue;
      // W10: validate the value for known keys; skip invalid ones with a
      // warning instead of failing the whole save.
      if (!isValidSettingValue(key, settings[key])) {
        console.warn(`[Main] Invalid value for setting "${key}", skipping`);
        continue;
      }
      filtered[key] = settings[key];
    }
    const merged = normalizeSettings({ ...current, ...filtered });
    // W7: saveSettingsFile now returns { success, error? }; propagate a
    // write failure to the renderer instead of reporting a false success.
    const saveResult = await saveSettingsFile(merged);
    if (!saveResult.success) {
      return saveResult;
    }

    if (settings.locale) {
      await updateLocaleSetting(settings.locale);
    }

    // 系统关联开关变了：立刻同步注册表。非 Windows / 未打包时这个调用内部直接
    // 返回 —— 开发机上不该因为点了个设置项就去写注册表。
    if (filtered.pluginFileAssociations !== undefined) {
      try {
        const { syncWindowsPluginFileAssociations } = require('./fileAssociation');
        await syncWindowsPluginFileAssociations();
      } catch (err) {
        console.warn('[Main] Failed to sync plugin file associations:', err && err.message);
      }
    }

    // 精度 / 设备设置变化时必须重置 pipeline，
    // 否则切换 INT8-NPU 等精度后仍使用旧 pipeline（模型仍加载在旧设备上）
    //
    // 注意：必须比较新旧值是否真正变化，而不能用 `!== undefined` 判断。
    // 因为 settings.js 的 collectSettings() 总是返回包含全部字段的完整对象
    // （deviceMode/modelPrecision 等始终有值，永不为 undefined），
    // 若仅判断 `!== undefined`，则修改 previewDiffSteps/exportDiffSteps/audioVolume
    // 等无关参数时也会误触发 resetSvsPipeline()，导致 NPU 上 WebNN session 被销毁重建，
    // 重建时若 NPU 资源未完全释放（dispose 异步卸载未 await），probe 会静默回退到 WASM/CPU，
    // 然后 markNPUUnavailable() 永久污染 NPU 检测缓存，造成"修改 diffstep 后 NPU 静默回退 CPU"。
    //
    // vocoderType 不在此列：仅切换 vocoder 时走增量 swapVocoder 路径，只重载 vocoder session，
    // 避免主模型（encoders/preflow/condEmb/diffStep/melTransform）被重新加载。
    // 但若其他 RESET_TRIGGER_KEYS 同时变化，仍走完整 reset（重建时自动读取最新 vocoderType）。
    const RESET_TRIGGER_KEYS = [
        'deviceMode', 'preferredDeviceId', 'modelDeviceMapping', 'modelPrecision', 'inferenceProvider',
        // ORT session 选项在模型加载时生效，修改后必须重置 pipeline 让新会话使用新配置
        'ortEnableMemPattern', 'ortForceMemPatternOnDml', 'ortEnableCpuMemArena',
        'ortGraphOptLevel', 'ortExecutionMode',
        'ortIntraOpNumThreads', 'ortInterOpNumThreads', 'ortLogSeverityLevel',
        // Windows ML vendor EP 开关影响 diffStep/vocoder/preflow 会话创建路径，
        // 切换后必须重建 pipeline（重建时 createSessionWithValidation 才会尝试 WinML 链）
        'winmlEnabled',
        // 手动指定的 WinML EP / 硬件（如 OpenVINO→NPU）只在建会话时生效，
        // 不重建 pipeline 的话用户改了设备却仍是旧会话在跑。
        'winmlPreferredEp', 'winmlPreferredDevice',
        // 显式后端（auto / winml / dml）也要参与判定：它与 winmlEnabled 一起
        // 决定 WinML 门控，只比较派生值会漏掉"后端改了但派生值相同"的情形。
        'nativeInferenceBackend',
    ];
    const needsPipelineReset = RESET_TRIGGER_KEYS.some(key => {
      // modelDeviceMapping 是对象，需深比较；其他字段为标量，直接比较
      if (key === 'modelDeviceMapping') {
        return JSON.stringify(current[key] || {}) !== JSON.stringify(merged[key] || {});
      }
      return current[key] !== merged[key];
    });
    const vocoderTypeChanged = current.vocoderType !== merged.vocoderType;
    const sifiganPrecisionChanged = current.sifiganPrecision !== merged.sifiganPrecision;
    if (needsPipelineReset) {
      // 后端在 DML 与 Windows ML 间切换时，主进程 winmlProvider 里缓存的
      // EP 解析结果、运行期失败 pin、已注册集合必须一并失效。只重建 pipeline
      // 不会清这些模块级单例：DML 期间缓存的空 EP 列表会让切回 Windows ML
      // 后所有模型继续回退 DML，界面 EP 恒定显示 DML。
      const backendChanged = current.nativeInferenceBackend !== merged.nativeInferenceBackend
        || current.winmlEnabled !== merged.winmlEnabled;
      if (backendChanged) {
        try {
          require('../inference/winml/winmlProvider').resetEpState();
        } catch (err) {
          console.warn('[Main] WinML EP state reset failed:', err && err.message);
        }
      }
      resetSvsPipeline();
      resetRmvpe();
      resetBasicPitch();
      resetRosvot();
      try { require('../inference/fcsinger/render').resetFCSingerSessions(); } catch (_) {}
      // R23: 设备/精度相关设置已变，旧的 DML 设备列表缓存不再可信（原先该函数
      // 定义并导出但全仓无调用），下次 SETTINGS_GET_DML_DEVICES 重新枚举。
      invalidateDMLDevices();
      // Windows ML 开启时后台预热：立即解析/下载兼容 EP 的 MSIX 运行库，
      // 下一次合成 spawn worker 时 getReadyEpLibraries() 即可拿到就绪列表。
      if (merged.winmlEnabled === true && current.winmlEnabled !== true) {
        try {
          require('../inference/winml/winmlProvider')
            .getReadyEpLibraries()
            .then((eps) => console.log(`[Main][WinML] warmup=done eps=${eps.map((e) => e.name).join(',') || 'none'}`))
            .catch((err) => console.warn('[Main] WinML EP warmup failed:', err.message));
        } catch (_) { /* best effort */ }
      }
    } else if (vocoderTypeChanged) {
      // 增量切换 vocoder：仅重载 vocoder session，主模型保持不变
      const newVocoderType = merged.vocoderType === 'sifigan' ? 'sifigan' : 'default';
      const pipeline = getSvsPipeline();
      if (pipeline && pipeline.initialized && typeof pipeline.swapVocoder === 'function') {
        try {
          await pipeline.swapVocoder(newVocoderType);
        } catch (err) {
          console.error('[Main] Vocoder swap failed:', err.message);
        }
      } else {
        // Pipeline 未初始化：下次 init 时会读取最新 vocoderType，无需立即处理
        console.log('[Main] Pipeline not initialized, vocoderType will apply on next init');
      }
    } else if (sifiganPrecisionChanged && merged.vocoderType === 'sifigan') {
      // 增量切换 SiFiGAN 精度（仅 vocoderType === 'sifigan' 时）：仅重载 vocoder session
      const newPrecision = merged.sifiganPrecision === 'fp16' ? 'fp16' : 'fp32';
      const pipeline = getSvsPipeline();
      if (pipeline && typeof pipeline.swapSifiganPrecision === 'function') {
        try {
          await pipeline.swapSifiganPrecision(newPrecision);
        } catch (err) {
          console.error('[Main] SiFiGAN precision swap failed:', err.message);
        }
      } else {
        console.log('[Main] Pipeline not initialized or swapSifiganPrecision unavailable, sifiganPrecision will apply on next init');
      }
    }

    // Japanese vocalization mode changed: update TextProcessing without reloading models.
    // en-phonemes → base model + English phonemes; jp-lora → JP LoRA + jp_ phonemes.
    // The actual model swap (base ↔ JP) happens per-synthesis via ensurePipelineLanguage(),
    // so we only need to update the TextProcessing field and clear the synthesis cache.
    // DML 无 WebNN 环境走 SvsWorkerClient（位于 worker 线程，主进程拿不到其
    // _textProcessing）：统一走 pipeline/worker 双端都实现的 setJapaneseVocalization。
    const jpVocalizationChanged = current.japaneseVocalization !== merged.japaneseVocalization;
    if (jpVocalizationChanged && !needsPipelineReset) {
      const pipeline = getSvsPipeline();
      if (pipeline && typeof pipeline.setJapaneseVocalization === 'function') {
        try {
          const r = pipeline.setJapaneseVocalization(merged.japaneseVocalization || 'en-phonemes');
          if (r && typeof r.then === 'function') await r;
          console.log(`[Main] Japanese vocalization updated: ${current.japaneseVocalization || 'default'} -> ${merged.japaneseVocalization}`);
        } catch (err) {
          console.warn('[Main] Japanese vocalization update failed:', err && err.message);
        }
      } else if (pipeline && pipeline._textProcessing) {
        pipeline._textProcessing.japaneseVocalization = merged.japaneseVocalization || 'en-phonemes';
        pipeline._japaneseVocalization = merged.japaneseVocalization || 'en-phonemes';
        if (pipeline._audioSegmentation) pipeline._audioSegmentation.japaneseVocalization = merged.japaneseVocalization || 'en-phonemes';
        if (typeof pipeline.clearSynthCache === 'function') pipeline.clearSynthCache();
        console.log(`[Main] Japanese vocalization updated: ${current.japaneseVocalization || 'default'} -> ${merged.japaneseVocalization}`);
      }
    }

    // 输出级/声码器分块级开关变化：缓存音频身份随之变化，清空合成缓存防止
    // 旧结果被直接命中（worker 客户端同样走 clearSynthCache 命令）。
    const CACHE_AFFECTING_KEYS = [
      'enableLoudnormFinal', 'enableAntiAliasing',
      'vocoderChunkMode', 'vocoderChunkFrames', 'vocoderOverlapFrames',
      'fixedNoiseSeedEnabled', 'fixedNoiseSeed',
    ];
    const cacheAffectingChanged = CACHE_AFFECTING_KEYS.some(key => current[key] !== merged[key]);
    if (cacheAffectingChanged && !needsPipelineReset) {
      const cachedPipeline = getSvsPipeline();
      if (cachedPipeline && typeof cachedPipeline.clearSynthCache === 'function') {
        try {
          const r = cachedPipeline.clearSynthCache();
          if (r && typeof r.then === 'function') await r;
          console.log('[Main] Synthesis cache cleared (output/chunk setting changed)');
        } catch (err) {
          console.warn('[Main] clearSynthCache after setting change failed:', err && err.message);
        }
      }
    }

    // 硬件探测仅在应用启动后执行一次并缓存复用，
    // 保存设置时不再失效 GPU 探测缓存（避免运行时重复触发 GPU 检测与 DML 探针推理，
    // 同时规避检测与推理并发提交命令流导致 DXGI_ERROR_DEVICE_REMOVED 的风险）。
    // 注意：上面 needsPipelineReset 分支里的 invalidateDMLDevices() 只清空
    // 设备列表缓存，下一次 SETTINGS_GET_DML_DEVICES 才会重新枚举，本身不触发探测。

    return { success: true };
  });

  // GET_LOCALE 已上移到 main.js 的 STEP 1.5 单独注册（渲染进程首启的 initI18n()
  // 会在 did-finish-load 之前就询问语言，等不到本文件所在的 STEP 4）。
  // 注意 ipcMain.handle 对同一 channel 重复注册会抛错，所以这里必须移除而不是保留。

  // 清理推理层持久化缓存：dummy 校验记录 + WinML EP 探测结果 + TRT engine。
  // 这是缓存误命中（换卡 / 换驱动 / 引擎损坏）时唯一的用户级恢复入口，
  // 否则只能手动去 userData / %TEMP% 删文件。
  safeHandle(IPC_CHANNELS.SETTINGS_CLEAR_INFERENCE_CACHE, async () => {
    const result = { validation: false, detection: false, trtEngines: 0 };
    try {
      await require('../inference/pipeline/sessionValidationCache').clearValidationCache();
      result.validation = true;
    } catch (err) {
      console.warn('[Settings] Failed to clear session validation cache:', err && err.message);
    }
    try {
      await require('../inference/winml/winmlDetectionCache').clear();
      result.detection = true;
    } catch (err) {
      console.warn('[Settings] Failed to clear WinML probe cache:', err && err.message);
    }
    try {
      result.trtEngines = require('../inference/winml/winmlProvider').clearTRTEngineCache();
    } catch (err) {
      console.warn('[Settings] Failed to clear TRT engine cache:', err && err.message);
    }
    // 内存里的 _validatedSessionModels / EP 状态不清：它们描述的是当前进程
    // 已建好的 session，清掉只会让正在使用的管线重复校验，不会改变磁盘缓存。
    console.log('[Settings] Inference cache cleared:', result);
    return result;
  });

  safeHandle(IPC_CHANNELS.SETTINGS_RUN_TRTRTX_DIAGNOSTIC, async () => {
    try {
      const settings = loadSettings();
      const hw = await ensureGPUInfo().catch(() => null);
      // Resolve EP packages in the Electron main process, where WinRT/package
      // identity is available. The diagnostic child runs as plain Node and
      // must receive the same snapshots as the normal SVS worker.
      const winmlProvider = require('../inference/winml/winmlProvider');
      const winmlEps = await winmlProvider.getReadyEpLibraries();
      const payload = {
        modelDir: getModelDir(), precision: settings.modelPrecision || 'fp16',
        dmlDeviceId: Number(settings.preferredDeviceId) || 0,
        gpu: hw?.bestGPU?.name || hw?.gpuName || null,
        settingsSnapshot: {
          ...settings,
          winmlEnabled: true,
          diagnosticMode: true,
        },
        winmlEps,
      };
      const fs = require('node:fs');
      const diagnosticRoot = require('node:path').join(payload.modelDir, 'diagnostics');
      payload.dumpDir = require('node:path').join(
        diagnosticRoot,
        `trtrtx-${new Date().toISOString().replace(/[:.]/g, '-')}`
      );
      fs.mkdirSync(payload.dumpDir, { recursive: true });
      const { fork } = require('node:child_process');
      const path = require('node:path');
      // settingsIpc is compiled into .webpack/main/index.js. At runtime
      // __dirname already points to .webpack/main, so moving to ".." produced
      // the invalid .webpack/inference/winml path seen in the crash log.
      const runnerCandidates = [
        path.join(__dirname, 'inference', 'winml', 'trtDiagnosticRunner.js'),
        path.resolve(process.cwd(), '.webpack', 'main', 'inference', 'winml', 'trtDiagnosticRunner.js'),
        path.resolve(process.cwd(), 'src', 'inference', 'winml', 'trtDiagnosticRunner.js'),
      ];
      const runner = runnerCandidates.find(candidate => fs.existsSync(candidate));
      if (!runner) {
        throw new Error(`TensorRT-RTX diagnostic runner was not packaged. Tried: ${runnerCandidates.join(', ')}`);
      }
      // Vendor EP failures may terminate the process without throwing. A real
      // child process isolates Electron from native TRT/driver crashes. A
      // worker_thread is insufficient because it shares the same process.
      const report = await new Promise((resolve, reject) => {
        const child = fork(runner, [], {
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            SXS_TRT_DIAGNOSTIC_PAYLOAD: JSON.stringify(payload),
            SXS_WINML_TRACE: '1',
            SXS_TRTRTX_NO_PROFILE: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        let settled = false;
        child.stdout?.on('data', chunk => process.stdout.write(`[TRTRTX-DIAG] ${chunk}`));
        child.stderr?.on('data', chunk => process.stderr.write(`[TRTRTX-DIAG] ${chunk}`));
        child.on('message', message => {
          if (settled) return;
          if (message?.type === 'result') {
            if (!message.report || typeof message.report !== 'object') {
              settled = true;
              reject(new Error('TensorRT-RTX diagnostic returned an invalid report'));
              return;
            }
            settled = true;
            resolve(message.report);
          } else if (message?.type === 'error') {
            settled = true;
            reject(new Error(message.error));
          }
        });
        child.on('error', error => {
          if (!settled) { settled = true; reject(error); }
        });
        child.on('exit', (code, signal) => {
          if (!settled) {
            settled = true;
            // Native access violations cannot be caught in JS. Recover the
            // latest atomic checkpoint so the application still opens a useful
            // report instead of losing all completed probes.
            const partialPath = require('node:path').join(payload.dumpDir, 'report.partial.json');
            try {
              const partial = JSON.parse(fs.readFileSync(partialPath, 'utf8'));
              if (!partial || typeof partial !== 'object') throw new Error('invalid partial report');
              partial.summary = `NATIVE_CRASH code=${code} signal=${signal || 'none'}`;
              partial.nativeCrash = { code, signal: signal || null };
              fs.writeFileSync(require('node:path').join(payload.dumpDir, 'report.json'), JSON.stringify(partial, null, 2));
              fs.writeFileSync(require('node:path').join(payload.dumpDir, 'report.txt'),
                `summary=${partial.summary}\ndumpDir=${payload.dumpDir}\nSee report.partial.json for completed checks.`);
              resolve(partial);
            } catch (_) {
              reject(new Error(
                `TensorRT-RTX diagnostic process exited unexpectedly: code=${code} signal=${signal || 'none'}`
              ));
            }
          }
        });
      });
      await shell.openPath(report.dumpDir);
      return { success: true, report };
    } catch (err) {
      console.error('[TRTRTX][diagnostic] failed:', err);
      return { success: false, error: err.message || String(err) };
    }
  });

  safeHandle(IPC_CHANNELS.SETTINGS_CHECK_MODELS, async () => {
    const modelDir = getModelDir();
    const cacheKey = modelDir || '';
    const now = Date.now();
    if (_modelCheckCache.key === cacheKey
      && _modelCheckCache.result
      && now - _modelCheckCache.at < (_modelCheckCache.ttl || MODEL_CHECK_CACHE_TTL_MS)) {
      return _modelCheckCache.result;
    }
    const { checkMissingFiles } = require('../modelManager');
    const precisions = ['fp32', 'fp16', 'int8', 'int8-npu'];
    const result = {};
    for (const p of precisions) {
      const { missing, existing } = checkMissingFiles(modelDir, p);
      // 界面要在行内显示"还差多少体积"，否则只有一句 "18 files missing"，
      // 用户既不知道要下多久，也没有就地开始的入口。manifest 条目自带 size。
      const missingBytes = missing.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
      result[p] = {
        ready: missing.length === 0,
        missing: missing.length,
        total: missing.length + existing.length,
        missingBytes,
      };
    }
    // 全量就绪时缓存 30s；存在缺失时只缓存 3s —— 用户刚下载完模型返回设置页
    // 必须立刻看到“已就绪”，30s 的陈旧负结果会被误读成下载失败。
    const allReady = precisions.every((p) => result[p].ready);
    _modelCheckCache = {
      key: cacheKey,
      at: now,
      result,
      ttl: allReady ? MODEL_CHECK_CACHE_TTL_MS : MODEL_CHECK_MISSING_TTL_MS,
    };
    return result;
  });

  safeHandle(IPC_CHANNELS.SAVE_LOCALE, async (event, locale) => {
    try {
      const mainLocales = require('./locale').getMainLocales();
      if (typeof locale !== 'string' || !mainLocales[locale]) {
        return { success: false, error: 'Invalid locale' };
      }
      // A6: 与 src/main/settings.js:updateLocaleSetting 共用 ConfigStore 写入口。
      await require('./configStore').writeJsonConfig('locale', { locale });
      require('./locale').setLocale(locale);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  safeHandle(IPC_CHANNELS.GET_MODEL_DIR, async () => {
    const dir = getModelDir();
    // 模型目录可由用户改到任意盘，因此不在 ALLOWED_SAVE_DIRS 覆盖范围内。
    // 这里由主进程内部授权（值来自主进程持有的 settings，不是渲染进程传参），
    // 使渲染进程能继续用 file:exists 探测 SiFiGAN 等模型文件，
    // 而不必再调用 file:authorizePath 自我授权。
    //
    // 只登记目录本身（authorizePathExact），不登记父目录：
    // isPathAllowed() 除了"精确命中"还会命中"父目录在白名单里"，而
    // authorizePath() 会顺手把 dirname 也写进白名单 —— 用户把模型目录设成
    // D:\models 时，D:\ 会跟着进白名单，于是 D:\ 下任意直接子文件（D:\evil.txt）
    // 都被连带放行，等于授权整个盘。所以这里不能用父目录连带放行来凑，
    // 只授权必要的最小范围：D:\models 自己。模型文件都是它的直接子项，
    // 走"父目录命中"照样能读。
    if (dir) authorizePathExact(dir);
    return dir;
  });
}

module.exports = {
  registerSettingsIpc,
  setCachedDMLDevices,
  getCachedDMLDevices,
  invalidateDMLDevices,
};
