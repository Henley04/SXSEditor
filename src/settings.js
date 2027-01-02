import './common.css';
import './settings.css';
import { t, initI18n, applyLocale, setLocale, getLocale } from './i18n/index.js';
import { initWindowTheme } from './themes/themeInit.js';
import { createIcon, hydrateIcons } from './icons/iconHelper.js';
import {
    themeManager,
    TOKEN_CATALOG,
    BUILTIN_THEMES,
    computeIsDarkFromTokens as computeIsDark,
    validate,
    normalize,
} from './themes/index.js';
import { resolveQDriftDefault } from './inference/pipeline/qdrift/defaults.js';
import { INFERENCE_PROVIDERS, isFCSingerProvider } from './shared/pipelineDecision.js';
import { installSettingsUiPolish } from './settingsUi.js';

const inferenceProviderSelect = document.getElementById('inferenceProvider');
const inferenceProviderHint = document.getElementById('inferenceProviderHint');
const nativeBackendGroup = document.getElementById('nativeBackendGroup');
const nativeInferenceBackendSelect = document.getElementById('nativeInferenceBackend');
const nativeBackendHint = document.getElementById('nativeBackendHint');
const inferenceDeviceSelect = document.getElementById('inferenceDevice');
const webnnStatusValue = document.getElementById('webnnStatusValue');
const npuStatusValue = document.getElementById('npuStatusValue');
const gpuStatusValue = document.getElementById('gpuStatusValue');
const advancedSettingsGroup = document.getElementById('advancedSettingsGroup');

// ---- API Provider（远程推理）----
const apiProviderGroup = document.getElementById('apiProviderGroup');
const apiProviderSelect = document.getElementById('apiProviderSelect');
const apiProviderNewBtn = document.getElementById('apiProviderNewBtn');
const apiProviderNameInput = document.getElementById('apiProviderName');
const apiProviderUrlInput = document.getElementById('apiProviderUrl');
const apiProviderKeyInput = document.getElementById('apiProviderKey');
const apiProviderSaveBtn = document.getElementById('apiProviderSaveBtn');
const apiProviderUseBtn = document.getElementById('apiProviderUseBtn');
const apiProviderTestBtn = document.getElementById('apiProviderTestBtn');
const apiProviderResetBtn = document.getElementById('apiProviderResetBtn');
const apiProviderDeleteBtn = document.getElementById('apiProviderDeleteBtn');
const apiProviderStatus = document.getElementById('apiProviderStatus');
const apiProviderModeHint = document.getElementById('apiProviderModeHint');
const apiProviderFreeHint = document.getElementById('apiProviderFreeHint');
const apiProviderSecretsWarning = document.getElementById('apiProviderSecretsWarning');
const modelDeviceMappingDiv = document.getElementById('modelDeviceMapping');
const deviceModeRadios = document.querySelectorAll('input[name="deviceMode"]');
const previewDiffStepsSlider = document.getElementById('previewDiffSteps');
const previewDiffStepsValue = document.getElementById('previewDiffStepsValue');
const previewSamplerSelect = document.getElementById('previewSampler');
const previewCfgStrengthSlider = document.getElementById('previewCfgStrength');
const previewCfgStrengthValue = document.getElementById('previewCfgStrengthValue');
const previewCfgRescaleSlider = document.getElementById('previewCfgRescale');
const previewCfgRescaleValue = document.getElementById('previewCfgRescaleValue');
const previewDiffStepChunkEnabledCheckbox = document.getElementById('previewDiffStepChunkEnabled');
const previewDiffStepChunkGroup = document.getElementById('previewDiffStepChunkGroup');
const previewDiffStepChunkFramesSlider = document.getElementById('previewDiffStepChunkFrames');
const previewDiffStepChunkFramesValue = document.getElementById('previewDiffStepChunkFramesValue');
const previewDiffStepOverlapFramesSlider = document.getElementById('previewDiffStepOverlapFrames');
const previewDiffStepOverlapFramesValue = document.getElementById('previewDiffStepOverlapFramesValue');
// 编辑后自动实时推理（后台重算预览音频，默认关闭）
const autoRealtimeInferenceCheckbox = document.getElementById('autoRealtimeInference');
const exportDiffStepsSlider = document.getElementById('exportDiffSteps');
const exportDiffStepsValue = document.getElementById('exportDiffStepsValue');
const exportSamplerSelect = document.getElementById('exportSampler');
const exportCfgStrengthSlider = document.getElementById('exportCfgStrength');
const exportCfgStrengthValue = document.getElementById('exportCfgStrengthValue');
const exportCfgRescaleSlider = document.getElementById('exportCfgRescale');
const exportCfgRescaleValue = document.getElementById('exportCfgRescaleValue');
// CFG schedule (preview)
const previewCfgScheduleModeSelect = document.getElementById('previewCfgScheduleMode');
const previewCfgStrengthStartInput = document.getElementById('previewCfgStrengthStart');
const previewCfgStrengthStartGroup = document.getElementById('previewCfgStrengthStartGroup');
const previewCfgScheduleKeyframesInput = document.getElementById('previewCfgScheduleKeyframes');
const previewCfgScheduleKeyframesGroup = document.getElementById('previewCfgScheduleKeyframesGroup');
// CFG schedule (export)
const exportCfgScheduleModeSelect = document.getElementById('exportCfgScheduleMode');
const exportCfgStrengthStartInput = document.getElementById('exportCfgStrengthStart');
const exportCfgStrengthStartGroup = document.getElementById('exportCfgStrengthStartGroup');
const exportCfgScheduleKeyframesInput = document.getElementById('exportCfgScheduleKeyframes');
const exportCfgScheduleKeyframesGroup = document.getElementById('exportCfgScheduleKeyframesGroup');
// Dynamic threshold (preview)
const previewDynamicThresholdEnabledCheckbox = document.getElementById('previewDynamicThresholdEnabled');
const previewDynamicThresholdPercentileSlider = document.getElementById('previewDynamicThresholdPercentile');
const previewDynamicThresholdPercentileValue = document.getElementById('previewDynamicThresholdPercentileValue');
const previewDynamicThresholdPercentileGroup = document.getElementById('previewDynamicThresholdPercentileGroup');
// Dynamic threshold (export)
const exportDynamicThresholdEnabledCheckbox = document.getElementById('exportDynamicThresholdEnabled');
const exportDynamicThresholdPercentileSlider = document.getElementById('exportDynamicThresholdPercentile');
const exportDynamicThresholdPercentileValue = document.getElementById('exportDynamicThresholdPercentileValue');
const exportDynamicThresholdPercentileGroup = document.getElementById('exportDynamicThresholdPercentileGroup');
// Post-processing
const vocoderOverlapFramesSlider = document.getElementById('vocoderOverlapFrames');
const vocoderOverlapFramesValue = document.getElementById('vocoderOverlapFramesValue');
const enableLoudnormFinalCheckbox = document.getElementById('enableLoudnormFinal');
const enableAntiAliasingCheckbox = document.getElementById('enableAntiAliasing');
const enableSDEditRepairCheckbox = document.getElementById('enableSDEditRepair');
const fixedNoiseSeedEnabledCheckbox = document.getElementById('fixedNoiseSeedEnabled');
const fixedNoiseSeedInput = document.getElementById('fixedNoiseSeed');
const fixedNoiseSeedValueGroup = document.getElementById('fixedNoiseSeedValueGroup');
const previewEnableQDriftCheckbox = document.getElementById('previewEnableQDrift');
const exportEnableQDriftCheckbox = document.getElementById('exportEnableQDrift');
const previewQDriftLockNote = document.getElementById('previewQDriftLockNote');
const exportQDriftLockNote = document.getElementById('exportQDriftLockNote');

// ===== Q-Drift 漂移校正（预览 / 导出各一个开关）=====
// 只在用户手动拨动过后才落盘：否则只要保存过一次 false，之后切到 FP16 就永远
// 不会自动开启（"切了 FP16 却还是没勾上"）。
const _qdriftTouched = { preview: false, export: false };

// Q-Drift 对 FP16 与 INT8 量化 DiT 有意义：其他精度下复选框必须置灰且不勾选。
// 按精度分别记住用户意愿，切走时临时取消勾选，切回时恢复，
// 避免置灰期间的临时 false 被落盘成陈旧值。
// FP16 默认开启，INT8 校正表仍为 opt-in（默认关闭，等用户显式开启）。
const _qdriftPref = {
    preview: { fp16: true, int8: false },
    export: { fp16: true, int8: false },
};

function _qdriftSupportedPrecision(v) {
    return v === 'fp16' || v === 'int8';
}

// 开启 Q-Drift 后会被强制锁定的控件（预览 / 导出分别锁定各自那套参数）
const QDRIFT_LOCKED_PREVIEW = [
    previewDiffStepsSlider, previewSamplerSelect, previewCfgStrengthSlider, previewCfgRescaleSlider,
    previewCfgScheduleModeSelect, previewCfgStrengthStartInput, previewCfgScheduleKeyframesInput,
    previewDynamicThresholdEnabledCheckbox, previewDynamicThresholdPercentileSlider,
];
const QDRIFT_LOCKED_EXPORT = [
    exportDiffStepsSlider, exportSamplerSelect, exportCfgStrengthSlider, exportCfgRescaleSlider,
    exportCfgScheduleModeSelect, exportCfgStrengthStartInput, exportCfgScheduleKeyframesInput,
    exportDynamicThresholdEnabledCheckbox, exportDynamicThresholdPercentileSlider,
];
// Q-Drift 合约值（必须与 src/inference/pipeline/qdrift/index.js 的 CONTRACT 一致）
const QDRIFT_CONTRACT = { sampler: 'euler', steps: 32, cfg: 3.0, rescale: 0.7 };

let _qdriftSnapshot = null;

function _snapshotEls(els) {
    const m = new Map();
    for (const el of els) {
        if (!el) continue;
        m.set(el, el.type === 'checkbox' ? el.checked : el.value);
    }
    return m;
}

function _restoreEls(m) {
    for (const [el, v] of m) {
        if (!el) continue;
        if (el.type === 'checkbox') el.checked = v;
        else el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: false }));
        el.dispatchEvent(new Event('change', { bubbles: false }));
    }
}

function _setElsDisabled(els, disabled) {
    for (const el of els) if (el) el.disabled = disabled;
}

function _applyContract(els, samplerEl, stepsEl, cfgEl, rescaleEl, checkboxEl) {
    if (samplerEl) samplerEl.value = QDRIFT_CONTRACT.sampler;
    if (stepsEl) stepsEl.value = String(QDRIFT_CONTRACT.steps);
    if (cfgEl) cfgEl.value = String(QDRIFT_CONTRACT.cfg);
    if (rescaleEl) rescaleEl.value = String(QDRIFT_CONTRACT.rescale);
    if (checkboxEl) checkboxEl.checked = false;   // 动态阈值
    for (const el of els) {
        if (!el) continue;
        el.dispatchEvent(new Event('input', { bubbles: false }));
        el.dispatchEvent(new Event('change', { bubbles: false }));
    }
}

/**
 * 勾选 Q-Drift 后把受影响的采样参数置灰，并直接显示被强制的合约值。
 * 目的：避免"界面上看着 STORK-2 / 64 步，实际跑的是 Euler / 32 步"。
 *
 * Q-Drift 仅对 FP16 / INT8 量化 DiT 生效：其他精度下复选框本身也要置灰，
 * 否则用户能勾上并锁定一堆采样参数，运行时却被静默跳过（reason: precision-unsupported）。
 */
function updateQDriftLocks() {
    const prec = modelPrecisionSelect ? modelPrecisionSelect.value : 'fp32';
    const supported = _qdriftSupportedPrecision(prec);
    if (previewEnableQDriftCheckbox) previewEnableQDriftCheckbox.disabled = !supported;
    if (exportEnableQDriftCheckbox) exportEnableQDriftCheckbox.disabled = !supported;
    const p = supported && !!(previewEnableQDriftCheckbox && previewEnableQDriftCheckbox.checked);
    const e = supported && !!(exportEnableQDriftCheckbox && exportEnableQDriftCheckbox.checked);
    const any = p || e;
    const all = [...QDRIFT_LOCKED_PREVIEW, ...QDRIFT_LOCKED_EXPORT];

    if (any && !_qdriftSnapshot) {
        _qdriftSnapshot = _snapshotEls([...all, enableSDEditRepairCheckbox]);
    }
    if (p) {
        _applyContract(QDRIFT_LOCKED_PREVIEW, previewSamplerSelect, previewDiffStepsSlider,
            previewCfgStrengthSlider, previewCfgRescaleSlider, previewDynamicThresholdEnabledCheckbox);
    }
    if (e) {
        _applyContract(QDRIFT_LOCKED_EXPORT, exportSamplerSelect, exportDiffStepsSlider,
            exportCfgStrengthSlider, exportCfgRescaleSlider, exportDynamicThresholdEnabledCheckbox);
    }
    if (any && enableSDEditRepairCheckbox) enableSDEditRepairCheckbox.checked = false;
    if (!any && _qdriftSnapshot) {
        _restoreEls(_qdriftSnapshot);
        _qdriftSnapshot = null;
    }

    _setElsDisabled(QDRIFT_LOCKED_PREVIEW, p);
    _setElsDisabled(QDRIFT_LOCKED_EXPORT, e);
    // SDEdit 局部修复是全局行为，任一侧开启 Q-Drift 都必须在运行时关掉
    if (enableSDEditRepairCheckbox) enableSDEditRepairCheckbox.disabled = any;
    if (previewQDriftLockNote) previewQDriftLockNote.classList.toggle('hidden', !p);
    if (exportQDriftLockNote) exportQDriftLockNote.classList.toggle('hidden', !e);
}

/**
 * 绑定 Q-Drift 相关监听。
 * 必须延迟到所有控件引用声明之后再调用：modelPrecisionSelect 等 const 位于本文件更下方，
 * 在模块求值阶段直接引用会踩 TDZ。
 */
function initQDriftListeners() {
    if (previewEnableQDriftCheckbox) {
        previewEnableQDriftCheckbox.addEventListener('change', () => {
            _qdriftTouched.preview = true;
            // 复选框在不支持的精度下被置灰，change 只可能发生在 fp16/int8
            if (_qdriftSupportedPrecision(modelPrecisionSelect.value)) {
                _qdriftPref.preview[modelPrecisionSelect.value] = previewEnableQDriftCheckbox.checked;
            }
            updateQDriftLocks();
        });
    }
    if (exportEnableQDriftCheckbox) {
        exportEnableQDriftCheckbox.addEventListener('change', () => {
            _qdriftTouched.export = true;
            if (_qdriftSupportedPrecision(modelPrecisionSelect.value)) {
                _qdriftPref.export[modelPrecisionSelect.value] = exportEnableQDriftCheckbox.checked;
            }
            updateQDriftLocks();
        });
    }
    // 切换模型精度时同步可用性与勾选状态：
    //  - 切到 FP16：恢复 FP16 下的用户意愿（未手动改过则默认开启）
    //  - 切到 INT8：恢复 INT8 下的用户意愿（默认关闭，需手动开启）
    //  - 切到其他精度：临时取消勾选并置灰（意愿保留，切回时恢复）
    if (modelPrecisionSelect) {
        modelPrecisionSelect.addEventListener('change', () => {
            const prec = modelPrecisionSelect.value;
            const supported = _qdriftSupportedPrecision(prec);
            if (previewEnableQDriftCheckbox) previewEnableQDriftCheckbox.checked = supported && _qdriftPref.preview[prec];
            if (exportEnableQDriftCheckbox) exportEnableQDriftCheckbox.checked = supported && _qdriftPref.export[prec];
            updateQDriftLocks();
        });
    }
}
const diagnosticModeCheckbox = document.getElementById('diagnosticMode');
const pluginFileAssociationsCheckbox = document.getElementById('pluginFileAssociations');
const audioOutputModeSelect = document.getElementById('audioOutputMode');
const audioOutputDeviceSelect = document.getElementById('audioOutputDevice');
const audioSampleRateSelect = document.getElementById('audioSampleRate');
const audioBitDepthSelect = document.getElementById('audioBitDepth');
const audioBufferSizeSelect = document.getElementById('audioBufferSize');
const audioVolumeSlider = document.getElementById('audioVolume');
const volumeValueSpan = document.getElementById('volumeValue');
const exclusiveInfoDiv = document.getElementById('exclusiveInfo');
const languageSelect = document.getElementById('languageSelect');
const modelPrecisionSelect = document.getElementById('modelPrecision');
const midiExtractToolSelect = document.getElementById('midiExtractTool');
const fcpeParamsGroup = document.getElementById('fcpeParamsGroup');
const fcpeThresholdSelect = document.getElementById('fcpeThreshold');
const fcpeSmoothingSelect = document.getElementById('fcpeSmoothing');
const fcpeQuantizationSelect = document.getElementById('fcpeQuantization');
const fcpeF0RangeAutoCheckbox = document.getElementById('fcpeF0RangeAuto');
const fcpeF0MinInput = document.getElementById('fcpeF0Min');
const fcpeF0MaxInput = document.getElementById('fcpeF0Max');
const fcpeMinNoteDurationInput = document.getElementById('fcpeMinNoteDuration');
const fcpeNormalizeCheckbox = document.getElementById('fcpeNormalize');
const openModelDownloadBtn = document.getElementById('openModelDownloadBtn');
const openModelDownloadBtnTop = document.getElementById('openModelDownloadBtnTop');

// 模型状态总览区元素引用（聚合主模型/JP/SiFiGAN 三类模型状态）
const modelOverviewMainDot = document.getElementById('overviewMainDotSettings');
const modelOverviewMainStatus = document.getElementById('overviewMainStatusText');
const modelOverviewMainVersion = document.getElementById('overviewMainVersion');
const modelOverviewMainPrecision = document.getElementById('overviewMainPrecision');
const modelOverviewJpDot = document.getElementById('overviewJpDotSettings');
const modelOverviewJpStatus = document.getElementById('overviewJpStatusText');
const modelOverviewJpVersion = document.getElementById('overviewJpVersion');
const modelOverviewSifiganDot = document.getElementById('overviewSifiganDotSettings');
const modelOverviewSifiganStatus = document.getElementById('overviewSifiganStatusText');
const modelOverviewSifiganVersion = document.getElementById('overviewSifiganVersion');
const vocoderTypeSelect = document.getElementById('vocoderType');
const vocoderTypeHint = document.getElementById('vocoderTypeHint');
const sifiganPrecisionSelect = document.getElementById('sifiganPrecision');
const sifiganPrecisionGroup = document.getElementById('sifiganPrecisionGroup');
const japaneseVocalizationRadios = document.querySelectorAll('input[name="japaneseVocalization"]');
const vocoderChunkModeRadios = document.querySelectorAll('input[name="vocoderChunkMode"]');
const vocoderChunkManualGroup = document.getElementById('vocoderChunkManualGroup');
const vocoderChunkFramesSlider = document.getElementById('vocoderChunkFrames');
const vocoderChunkFramesValue = document.getElementById('vocoderChunkFramesValue');
const vocoderChunkSmartInfo = document.getElementById('vocoderChunkSmartInfo');
const vocoderChunkSmartText = document.getElementById('vocoderChunkSmartText');
const vocoderChunkTableBody = document.getElementById('vocoderChunkTableBody');
const releaseDmlVramAfterSynthesisCheckbox = document.getElementById('releaseDmlVramAfterSynthesis');
const releaseDiffStepBeforeVocoderCheckbox = document.getElementById('releaseDiffStepBeforeVocoder');

// ORT advanced settings
const ortEnableMemPatternCheckbox = document.getElementById('ortEnableMemPattern');
const ortEnableCpuMemArenaCheckbox = document.getElementById('ortEnableCpuMemArena');
const ortGraphOptLevelSelect = document.getElementById('ortGraphOptLevel');
const ortExecutionModeSelect = document.getElementById('ortExecutionMode');
const ortForceMemPatternOnDmlCheckbox = document.getElementById('ortForceMemPatternOnDml');
const ortIntraOpNumThreadsSlider = document.getElementById('ortIntraOpNumThreads');
const ortIntraOpNumThreadsValue = document.getElementById('ortIntraOpNumThreadsValue');
const ortInterOpNumThreadsSlider = document.getElementById('ortInterOpNumThreads');
const ortInterOpNumThreadsValue = document.getElementById('ortInterOpNumThreadsValue');
const ortLogSeverityLevelSelect = document.getElementById('ortLogSeverityLevel');
const clearInferenceCacheBtn = document.getElementById('clearInferenceCacheBtn');

const updateChannelSelect = document.getElementById('updateChannelSelect');
const autoCheckUpdatesCheckbox = document.getElementById('autoCheckUpdates');
const checkUpdateBtn = document.getElementById('checkUpdateBtn');
const updateCheckStatus = document.getElementById('updateCheckStatus');
const updateResultGroup = document.getElementById('updateResultGroup');
const updateResultBox = document.getElementById('updateResultBox');
const reEnableReminderGroup = document.getElementById('reEnableReminderGroup');
const reEnableReminderBtn = document.getElementById('reEnableReminderBtn');

// Device mode radio button handlers
const MODEL_GROUPS = [
    { id: 'svsDiffusion', labelKey: 'settings.modelGroupSvsDiffusion' },
    { id: 'svsEncoder', labelKey: 'settings.modelGroupSvsEncoder' },
    { id: 'svsAuxiliary', labelKey: 'settings.modelGroupSvsAuxiliary' },
    { id: 'rmvpe', labelKey: 'settings.modelGroupRmvpe' },
    { id: 'rosvot', labelKey: 'settings.modelGroupRosvot' },
];

let cachedDevices = [];
let cachedWebnnInfo = null;

/**
 * Toggle visibility of CFG schedule start-strength and keyframe fields based on mode.
 * - constant: hide both start and keyframes
 * - linear/cosine: show start, hide keyframes
 * - custom: show both start and keyframes
 */
function updateCfgScheduleVisibility(scope, mode) {
    const startGroup = scope === 'preview' ? previewCfgStrengthStartGroup : exportCfgStrengthStartGroup;
    const kfGroup = scope === 'preview' ? previewCfgScheduleKeyframesGroup : exportCfgScheduleKeyframesGroup;
    if (startGroup) startGroup.classList.toggle('hidden', mode === 'constant');
    if (kfGroup) kfGroup.classList.toggle('hidden', mode !== 'custom');
}

/**
 * Toggle visibility of dynamic threshold percentile slider based on checkbox state.
 */
function updateDynamicThresholdVisibility(scope) {
    const checkbox = scope === 'preview' ? previewDynamicThresholdEnabledCheckbox : exportDynamicThresholdEnabledCheckbox;
    const group = scope === 'preview' ? previewDynamicThresholdPercentileGroup : exportDynamicThresholdPercentileGroup;
    if (group) group.classList.toggle('hidden', !checkbox || !checkbox.checked);
}

/**
 * Parse keyframe text "0:1.5,16:3.0,31:3.0" into [{step, value}, ...].
 * Returns null if input is empty or no valid pairs found.
 */
function parseKeyframes(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return null;
    const parsed = [];
    for (const part of trimmed.split(',')) {
        const [s, v] = part.split(':').map(x => parseFloat(x.trim()));
        if (Number.isFinite(s) && Number.isFinite(v)) parsed.push({ step: s, value: v });
    }
    return parsed.length > 0 ? parsed : null;
}

/**
 * 立即应用已保存的设置到 UI（在硬件检测完成前显示正确的值）
 */
function applySavedSettingsToUI(currentSetting) {
    if (!currentSetting) return;

    const inferenceProvider = INFERENCE_PROVIDERS.includes(currentSetting.inferenceProvider)
        ? currentSetting.inferenceProvider : 'ortnode';
    if (inferenceProviderSelect) {
        inferenceProviderSelect.value = inferenceProvider;
        updateInferenceProviderHint(inferenceProvider);
        if (nativeInferenceBackendSelect) nativeInferenceBackendSelect.value = currentSetting.nativeInferenceBackend || 'auto';
        updateNativeBackendUI(inferenceProvider, nativeInferenceBackendSelect?.value || 'auto');
        updateProviderVisibility(inferenceProvider);
    }

    // Device mode：CPU 后端下设备模式不参与 EP 决策，UI 统一显示 smart，
    // 避免残留一个被禁用却仍选中的 manual/advanced 造成误解。
    const cpuOnly = (currentSetting.nativeInferenceBackend || 'auto') === 'cpu'
        && inferenceProvider !== 'ortweb';
    const deviceMode = cpuOnly ? 'smart' : (currentSetting.deviceMode || 'smart');
    const radioToCheck = document.querySelector(`input[name="deviceMode"][value="${deviceMode}"]`);
    if (radioToCheck) radioToCheck.checked = true;
    updateDeviceModeUI(deviceMode);

    // Diffusion sliders
    const pSteps = currentSetting.previewDiffSteps ?? 32;
    const pCfg = currentSetting.previewCfgStrength ?? 3.0;
    const pRescale = currentSetting.previewCfgRescale ?? 0.75;
    const pSampler = currentSetting.previewSampler || 'euler';
    previewDiffStepsSlider.value = pSteps;
    previewDiffStepsValue.textContent = pSteps;
    if (previewSamplerSelect) previewSamplerSelect.value = pSampler;
    previewCfgStrengthSlider.value = pCfg;
    previewCfgStrengthValue.textContent = parseFloat(pCfg).toFixed(1);
    previewCfgRescaleSlider.value = pRescale;
    previewCfgRescaleValue.textContent = parseFloat(pRescale).toFixed(2);

    // CFG schedule (preview)
    const pSchedMode = currentSetting.previewCfgScheduleMode || currentSetting.cfgScheduleMode || 'constant';
    if (previewCfgScheduleModeSelect) previewCfgScheduleModeSelect.value = pSchedMode;
    const pSchedStart = Number.isFinite(currentSetting.previewCfgStrengthStart)
        ? currentSetting.previewCfgStrengthStart
        : (Number.isFinite(currentSetting.cfgStrengthStart) ? currentSetting.cfgStrengthStart : null);
    if (previewCfgStrengthStartInput) previewCfgStrengthStartInput.value = pSchedStart !== null ? pSchedStart : '';
    const pKf = Array.isArray(currentSetting.previewCfgScheduleKeyframes)
        ? currentSetting.previewCfgScheduleKeyframes
        : (Array.isArray(currentSetting.cfgScheduleKeyframes) ? currentSetting.cfgScheduleKeyframes : null);
    if (previewCfgScheduleKeyframesInput) {
        previewCfgScheduleKeyframesInput.value = (pKf && pKf.length > 0)
            ? pKf.map(kf => `${kf.step}:${kf.value}`).join(',') : '';
    }
    updateCfgScheduleVisibility('preview', pSchedMode);

    // Dynamic threshold (preview)
    const pDtEnabled = currentSetting.previewDynamicThresholdEnabled === true;
    const pDtPercentile = Number.isFinite(currentSetting.previewDynamicThresholdPercentile)
        ? currentSetting.previewDynamicThresholdPercentile : 0.995;
    if (previewDynamicThresholdEnabledCheckbox) previewDynamicThresholdEnabledCheckbox.checked = pDtEnabled;
    if (previewDynamicThresholdPercentileSlider) previewDynamicThresholdPercentileSlider.value = pDtPercentile;
    if (previewDynamicThresholdPercentileValue) previewDynamicThresholdPercentileValue.textContent = parseFloat(pDtPercentile).toFixed(3);
    updateDynamicThresholdVisibility('preview');

    // diffStep 分块推理设置（默认开启：仅显式关闭时才为 false）
    const pChunkEnabled = currentSetting.previewDiffStepChunkEnabled !== false;
    const pChunkFrames = currentSetting.previewDiffStepChunkFrames ?? 500;
    const pOverlapFrames = currentSetting.previewDiffStepOverlapFrames ?? 50;
    if (previewDiffStepChunkEnabledCheckbox) previewDiffStepChunkEnabledCheckbox.checked = pChunkEnabled;
    if (previewDiffStepChunkGroup) previewDiffStepChunkGroup.classList.toggle('hidden', !pChunkEnabled);
    if (previewDiffStepChunkFramesSlider) previewDiffStepChunkFramesSlider.value = pChunkFrames;
    if (previewDiffStepChunkFramesValue) previewDiffStepChunkFramesValue.textContent = pChunkFrames;
    if (previewDiffStepOverlapFramesSlider) previewDiffStepOverlapFramesSlider.value = pOverlapFrames;
    if (previewDiffStepOverlapFramesValue) previewDiffStepOverlapFramesValue.textContent = pOverlapFrames;
    if (autoRealtimeInferenceCheckbox) autoRealtimeInferenceCheckbox.checked = currentSetting.autoRealtimeInference === true;

    const eSteps = currentSetting.exportDiffSteps ?? 32;
    const eCfg = currentSetting.exportCfgStrength ?? 3.0;
    const eRescale = currentSetting.exportCfgRescale ?? 0.75;
    const eSampler = currentSetting.exportSampler || 'euler';
    exportDiffStepsSlider.value = eSteps;
    exportDiffStepsValue.textContent = eSteps;
    if (exportSamplerSelect) exportSamplerSelect.value = eSampler;
    exportCfgStrengthSlider.value = eCfg;
    exportCfgStrengthValue.textContent = parseFloat(eCfg).toFixed(1);
    exportCfgRescaleSlider.value = eRescale;
    exportCfgRescaleValue.textContent = parseFloat(eRescale).toFixed(2);

    // CFG schedule (export)
    const eSchedMode = currentSetting.exportCfgScheduleMode || currentSetting.cfgScheduleMode || 'constant';
    if (exportCfgScheduleModeSelect) exportCfgScheduleModeSelect.value = eSchedMode;
    const eSchedStart = Number.isFinite(currentSetting.exportCfgStrengthStart)
        ? currentSetting.exportCfgStrengthStart
        : (Number.isFinite(currentSetting.cfgStrengthStart) ? currentSetting.cfgStrengthStart : null);
    if (exportCfgStrengthStartInput) exportCfgStrengthStartInput.value = eSchedStart !== null ? eSchedStart : '';
    const eKf = Array.isArray(currentSetting.exportCfgScheduleKeyframes)
        ? currentSetting.exportCfgScheduleKeyframes
        : (Array.isArray(currentSetting.cfgScheduleKeyframes) ? currentSetting.cfgScheduleKeyframes : null);
    if (exportCfgScheduleKeyframesInput) {
        exportCfgScheduleKeyframesInput.value = (eKf && eKf.length > 0)
            ? eKf.map(kf => `${kf.step}:${kf.value}`).join(',') : '';
    }
    updateCfgScheduleVisibility('export', eSchedMode);

    // Dynamic threshold (export)
    const eDtEnabled = currentSetting.exportDynamicThresholdEnabled === true;
    const eDtPercentile = Number.isFinite(currentSetting.exportDynamicThresholdPercentile)
        ? currentSetting.exportDynamicThresholdPercentile : 0.995;
    if (exportDynamicThresholdEnabledCheckbox) exportDynamicThresholdEnabledCheckbox.checked = eDtEnabled;
    if (exportDynamicThresholdPercentileSlider) exportDynamicThresholdPercentileSlider.value = eDtPercentile;
    if (exportDynamicThresholdPercentileValue) exportDynamicThresholdPercentileValue.textContent = parseFloat(eDtPercentile).toFixed(3);
    updateDynamicThresholdVisibility('export');

    // Post-processing
    const vocOverlap = Number.isFinite(currentSetting.vocoderOverlapFrames) ? currentSetting.vocoderOverlapFrames : 32;
    if (vocoderOverlapFramesSlider) vocoderOverlapFramesSlider.value = vocOverlap;
    if (vocoderOverlapFramesValue) vocoderOverlapFramesValue.textContent = vocOverlap;
    if (enableLoudnormFinalCheckbox) enableLoudnormFinalCheckbox.checked = currentSetting.enableLoudnormFinal !== false;
    if (enableAntiAliasingCheckbox) enableAntiAliasingCheckbox.checked = currentSetting.enableAntiAliasing === true;
    if (enableSDEditRepairCheckbox) enableSDEditRepairCheckbox.checked = currentSetting.enableSDEditRepair === true;
    // 固定噪声种子（可复现合成）
    if (fixedNoiseSeedEnabledCheckbox) fixedNoiseSeedEnabledCheckbox.checked = currentSetting.fixedNoiseSeedEnabled === true;
    if (fixedNoiseSeedInput) {
        fixedNoiseSeedInput.value = Number.isFinite(Number(currentSetting.fixedNoiseSeed))
            ? Math.max(0, Math.min(0xFFFFFFFF, Math.floor(Number(currentSetting.fixedNoiseSeed))))
            : 1234;
    }
    updateFixedNoiseSeedVisibility();
    // Q-Drift：对 FP16 / INT8 量化模型生效。分别记录两种精度下的用户意愿
    //（显式设置过用设置值，否则按默认：FP16 开、INT8 关），当前精度不支持时不勾选并置灰。
    for (const prec of ['fp16', 'int8']) {
        _qdriftPref.preview[prec] = resolveQDriftDefault({ ...currentSetting, modelPrecision: prec }, 'previewEnableQDrift');
        _qdriftPref.export[prec] = resolveQDriftDefault({ ...currentSetting, modelPrecision: prec }, 'exportEnableQDrift');
    }
    const initPrec = currentSetting.modelPrecision || modelPrecisionSelect.value;
    const initSupported = _qdriftSupportedPrecision(initPrec);
    if (previewEnableQDriftCheckbox) previewEnableQDriftCheckbox.checked = initSupported && _qdriftPref.preview[initPrec];
    if (exportEnableQDriftCheckbox) exportEnableQDriftCheckbox.checked = initSupported && _qdriftPref.export[initPrec];
    // 每次套用设置都重置"用户是否手动改过"，这样切精度仍会自动跟随
    _qdriftTouched.preview = false;
    _qdriftTouched.export = false;
    updateQDriftLocks();
    if (diagnosticModeCheckbox) diagnosticModeCheckbox.checked = currentSetting.diagnosticMode === true;
    if (pluginFileAssociationsCheckbox) pluginFileAssociationsCheckbox.checked = currentSetting.pluginFileAssociations === true;

    // Audio settings
    if (currentSetting.audioOutputMode) audioOutputModeSelect.value = currentSetting.audioOutputMode;
    if (currentSetting.audioSampleRate) audioSampleRateSelect.value = String(currentSetting.audioSampleRate);
    if (currentSetting.audioBitDepth) audioBitDepthSelect.value = currentSetting.audioBitDepth;
    if (currentSetting.audioBufferSize) audioBufferSizeSelect.value = String(currentSetting.audioBufferSize);
    if (currentSetting.audioVolume !== undefined) {
        audioVolumeSlider.value = Math.round(currentSetting.audioVolume * 100);
        volumeValueSpan.textContent = Math.round(currentSetting.audioVolume * 100) + '%';
    }

    // Language & precision
    languageSelect.value = getLocale();
    if (currentSetting.modelPrecision) {
        modelPrecisionSelect.value = currentSetting.modelPrecision;
    } else {
        modelPrecisionSelect.value = 'fp32';
    }
    // 精度下拉框此时才是保存值：重新同步 Q-Drift 的置灰/锁定状态
    // （上方调用时下拉框可能还是 HTML 默认的 fp32）
    updateQDriftLocks();

    // MIDI tool
    if (currentSetting.midiExtractTool) {
        const tool = currentSetting.midiExtractTool === 'rosvot' ? 'rmvpe' : currentSetting.midiExtractTool;
        midiExtractToolSelect.value = tool;
    } else {
        midiExtractToolSelect.value = 'fcpe';
    }

    // FCPE parameters
    fcpeThresholdSelect.value = currentSetting.fcpeThreshold || 'mid';
    fcpeSmoothingSelect.value = currentSetting.fcpeSmoothing || 'medium';
    fcpeQuantizationSelect.value = currentSetting.fcpeQuantization || 'strict';
    fcpeF0RangeAutoCheckbox.checked = currentSetting.fcpeF0RangeAuto !== false;
    fcpeF0MinInput.value = currentSetting.fcpeF0Min ?? 80;
    fcpeF0MaxInput.value = currentSetting.fcpeF0Max ?? 880;
    fcpeMinNoteDurationInput.value = currentSetting.fcpeMinNoteDuration ?? 0.05;
    fcpeNormalizeCheckbox.checked = currentSetting.fcpeNormalize !== false;
    updateFcpeParamsVisibility(midiExtractToolSelect.value);

    // Vocoder type (main process may have overridden 'sifigan' -> 'default' at startup)
    vocoderTypeSelect.value = currentSetting.vocoderType === 'sifigan' ? 'sifigan' : 'default';

    // SiFiGAN precision (only meaningful when vocoderType === 'sifigan')
    sifiganPrecisionSelect.value = currentSetting.sifiganPrecision === 'fp16' ? 'fp16' : 'fp32';
    updateSifiganPrecisionVisibility(vocoderTypeSelect.value);

    // Japanese vocalization mode: 'hybrid' (default, improved mapping) | 'en-phonemes' (original mapping) | 'jp-lora' (in development, disabled)
    const validJpVocalizations = ['en-phonemes', 'hybrid', 'jp-lora'];
    const jpVocalization = validJpVocalizations.includes(currentSetting.japaneseVocalization) ? currentSetting.japaneseVocalization : 'hybrid';
    const jpVocalRadioToCheck = document.querySelector(`input[name="japaneseVocalization"][value="${jpVocalization}"]`);
    if (jpVocalRadioToCheck) jpVocalRadioToCheck.checked = true;

    // Vocoder chunk mode (smart/manual)
    const vocoderChunkMode = currentSetting.vocoderChunkMode === 'manual' ? 'manual' : 'smart';
    const vcRadioToCheck = document.querySelector(`input[name="vocoderChunkMode"][value="${vocoderChunkMode}"]`);
    if (vcRadioToCheck) vcRadioToCheck.checked = true;
    updateVocoderChunkModeUI(vocoderChunkMode);

    // Vocoder chunk frames (manual mode)
    const vcFrames = Number.isFinite(currentSetting.vocoderChunkFrames) ? currentSetting.vocoderChunkFrames : 1024;
    vocoderChunkFramesSlider.value = vcFrames;
    vocoderChunkFramesValue.textContent = vcFrames;

    // Audio exclusive mode
    const isExclusive = audioOutputModeSelect.value === 'exclusive';
    exclusiveInfoDiv.classList.toggle('hidden', !isExclusive);
    audioBitDepthSelect.disabled = !isExclusive;

    // DML 显存回收选项（默认关闭，仅 DML 后端有效）
    if (releaseDmlVramAfterSynthesisCheckbox) {
        releaseDmlVramAfterSynthesisCheckbox.checked = currentSetting.releaseDmlVramAfterSynthesis === true;
    }
    // Vocoder 推理前释放 diffStep（默认关闭，仅 DML 后端有效）
    if (releaseDiffStepBeforeVocoderCheckbox) {
        releaseDiffStepBeforeVocoderCheckbox.checked = currentSetting.releaseDiffStepBeforeVocoder === true;
    }

    // ORT 高级设置
    if (ortEnableMemPatternCheckbox) {
        ortEnableMemPatternCheckbox.checked = currentSetting.ortEnableMemPattern !== false;
    }
    if (ortEnableCpuMemArenaCheckbox) {
        ortEnableCpuMemArenaCheckbox.checked = currentSetting.ortEnableCpuMemArena !== false;
    }
    if (ortGraphOptLevelSelect) {
        const lvl = ['disabled', 'basic', 'extended', 'all'].includes(currentSetting.ortGraphOptLevel)
            ? currentSetting.ortGraphOptLevel : 'all';
        ortGraphOptLevelSelect.value = lvl;
    }
    if (ortExecutionModeSelect) {
        const m = currentSetting.ortExecutionMode === 'parallel' ? 'parallel' : 'sequential';
        ortExecutionModeSelect.value = m;
    }
    if (ortForceMemPatternOnDmlCheckbox) {
        ortForceMemPatternOnDmlCheckbox.checked = currentSetting.ortForceMemPatternOnDml === true;
    }
    if (ortIntraOpNumThreadsSlider) {
        const v = Number.isFinite(currentSetting.ortIntraOpNumThreads) && currentSetting.ortIntraOpNumThreads > 0
            ? Math.min(64, Math.floor(currentSetting.ortIntraOpNumThreads)) : 0;
        ortIntraOpNumThreadsSlider.value = v;
        if (ortIntraOpNumThreadsValue) ortIntraOpNumThreadsValue.textContent = v;
    }
    if (ortInterOpNumThreadsSlider) {
        const v = Number.isFinite(currentSetting.ortInterOpNumThreads) && currentSetting.ortInterOpNumThreads > 0
            ? Math.min(64, Math.floor(currentSetting.ortInterOpNumThreads)) : 0;
        ortInterOpNumThreadsSlider.value = v;
        if (ortInterOpNumThreadsValue) ortInterOpNumThreadsValue.textContent = v;
    }
    if (ortLogSeverityLevelSelect) {
        const lvl = ['verbose', 'info', 'warning', 'error', 'fatal'].includes(currentSetting.ortLogSeverityLevel)
            ? currentSetting.ortLogSeverityLevel : 'warning';
        ortLogSeverityLevelSelect.value = lvl;
    }

    // Update channel & auto-check (persisted via saveSettings)
    if (updateChannelSelect) {
        const channel = currentSetting.updateChannel === 'nightly' ? 'nightly' : 'release';
        updateChannelSelect.value = channel;
    }
    if (autoCheckUpdatesCheckbox) {
        autoCheckUpdatesCheckbox.checked = currentSetting.autoCheckUpdates !== false;
    }
}

function getDeviceTypeLabel(deviceType) {
    switch (deviceType) {
        case 'discrete-gpu': return t('settings.discreteGpu');
        case 'integrated-gpu': return t('settings.integratedGpu');
        case 'npu': return t('settings.npuLabel');
        case 'webnn-gpu': return t('settings.webnnGpuDevice');
        case 'cpu': return t('settings.cpuLabel');
        default: return deviceType || '';
    }
}

function getDeviceOptionText(d) {
    const vramStr = d.vram ? ` (${d.vram})` : '';
    const typeStr = getDeviceTypeLabel(d.deviceType);
    const npuTag = d.deviceType === 'npu' ? ' [NPU(WebNN)]' : '';
    const webnnGpuTag = d.deviceType === 'webnn-gpu' ? ' [WebNN GPU]' : '';
    return `${d.name}${vramStr} ${typeStr}${npuTag}${webnnGpuTag}`;
}

/** WinML EP 暴露的硬件类型标签（gpu / cpu / npu）。 */
function getWinmlDeviceLabel(deviceType) {
    switch (deviceType) {
        case 'gpu': return t('settings.winmlDeviceGpu');
        case 'npu': return t('settings.winmlDeviceNpu');
        case 'cpu': return t('settings.winmlDeviceCpu');
        default: return String(deviceType || '');
    }
}

// ==================== API Provider（远程推理） ====================
// 流程：用户选「推理系统 = API」→ 点「新建 API Provider」→ 填名称/网址/可选密钥
// → 保存 → 设为当前。所有结果（含 401/403、429、网络错误）都写在状态区，
// 绝不只 console.log 了事。密钥明文只在输入框内短暂存在，保存后由主进程加密存储，
// 列表只返回 hasKey，界面用「留空保持不变」表达。

let apiProvidersState = { providers: [], activeId: '', freeProviderId: '', secretsEncrypted: true };
let apiEditId = null;   // null = 新建模式
let apiBusy = false;
const API_NEW_OPTION = '__api_new__';

function setApiStatus(message, level = 'info') {
    if (!apiProviderStatus) return;
    apiProviderStatus.textContent = message || '';
    apiProviderStatus.className = `api-provider-status${message ? ` is-${level}` : ''}`;
}

function currentApiProvider() {
    return apiProvidersState.providers.find((p) => p.id === apiEditId) || null;
}

function updateProviderVisibility(provider) {
    const section = document.getElementById('section-inference');
    // FCSinger / FCSinger2 已改为本机 ONNX 原生推理，继续使用下方同一套
    // 推理硬件选择（nativeBackend / deviceMode / 手动设备 / 高级映射）。
    const showHardware = provider === 'ortnode' || isFCSingerProvider(provider);
    if (section) section.classList.toggle('external-model', !showHardware);
    if (apiProviderGroup) apiProviderGroup.classList.toggle('hidden', provider !== 'api');
}

function fillApiForm(provider) {
    if (!apiProviderNameInput || !apiProviderUrlInput || !apiProviderKeyInput) return;
    apiProviderNameInput.value = provider ? provider.name : '';
    apiProviderUrlInput.value = provider ? provider.url : '';
    apiProviderKeyInput.value = '';
    const hasKey = !!(provider && provider.hasKey);
    // 内置免费服务走免鉴权公开入口：禁用密钥输入，避免用户误以为必须填
    // ModelScope SDK Token（带了反而会被网关 403 拒绝）。
    const authRequired = provider ? provider.authRequired !== false : true;
    apiProviderKeyInput.disabled = !authRequired;
    apiProviderKeyInput.placeholder = t(!authRequired
        ? 'settings.apiProviderKeyNotNeeded'
        : (hasKey ? 'settings.apiProviderKeyPlaceholderSet' : 'settings.apiProviderKeyPlaceholderEmpty'));
    const builtin = !!(provider && provider.builtin);
    if (apiProviderDeleteBtn) apiProviderDeleteBtn.disabled = builtin || !provider;
    if (apiProviderResetBtn) apiProviderResetBtn.disabled = !builtin;
    if (apiProviderUseBtn) apiProviderUseBtn.disabled = !provider;
    if (apiProviderFreeHint) apiProviderFreeHint.classList.toggle('hidden', !builtin);
    if (apiProviderModeHint) {
        apiProviderModeHint.textContent = provider ? '' : t('settings.apiProviderNewMode');
        apiProviderModeHint.classList.toggle('hidden', !!provider);
    }
}

function renderApiProviderSelect() {
    if (!apiProviderSelect) return;
    const { providers, activeId } = apiProvidersState;
    apiProviderSelect.replaceChildren();
    if (apiEditId === null) {
        const opt = document.createElement('option');
        opt.value = API_NEW_OPTION;
        opt.textContent = `+ ${t('settings.apiProviderNew')}`;
        apiProviderSelect.appendChild(opt);
    }
    for (const p of providers) {
        const opt = document.createElement('option');
        opt.value = p.id;
        const tags = [
            p.builtin ? t('settings.apiProviderBuiltinTag') : '',
            p.id === activeId ? t('settings.apiProviderActiveTag') : '',
        ].filter(Boolean);
        opt.textContent = tags.length ? `${p.name} [${tags.join(' / ')}]` : p.name;
        apiProviderSelect.appendChild(opt);
    }
    const target = apiEditId === null ? API_NEW_OPTION
        : (providers.some((p) => p.id === apiEditId) ? apiEditId : (activeId || providers[0]?.id || API_NEW_OPTION));
    apiProviderSelect.value = target;
    if (apiProviderSecretsWarning) {
        apiProviderSecretsWarning.classList.toggle('hidden', apiProvidersState.secretsEncrypted !== false);
    }
}

async function loadApiProviders({ selectActive = false } = {}) {
    if (!window.electronAPI?.apiProvidersList) return;
    try {
        const result = await window.electronAPI.apiProvidersList();
        apiProvidersState = result;
        if (selectActive || apiEditId === null && result.providers.length === 0
            || (apiEditId && !result.providers.some((p) => p.id === apiEditId))) {
            apiEditId = result.activeId || result.providers[0]?.id || null;
        }
        renderApiProviderSelect();
        fillApiForm(currentApiProvider());
    } catch (err) {
        // 读取失败也要显式显示，不能只 console.error（用户要求禁止静默失败）。
        setApiStatus(`${t('settings.apiProviderLoadFailed')}${err?.message || String(err)}`, 'error');
    }
}

function collectApiDraft() {
    const key = apiProviderKeyInput?.value ?? '';
    return {
        id: apiEditId || undefined,
        name: apiProviderNameInput?.value ?? '',
        url: apiProviderUrlInput?.value ?? '',
        key,
        // 输入为空表示"保持不变"；要清空密钥需走删除后重建（避免误触）。
        keyChanged: key !== '',
    };
}

async function withApiBusy(fn) {
    if (apiBusy) return;
    apiBusy = true;
    const buttons = [apiProviderSaveBtn, apiProviderUseBtn, apiProviderTestBtn,
        apiProviderResetBtn, apiProviderDeleteBtn, apiProviderNewBtn];
    buttons.forEach((b) => { if (b) b.disabled = true; });
    try {
        await fn();
    } catch (err) {
        setApiStatus(`${t('settings.apiProviderSaveFailed')}${err?.message || String(err)}`, 'error');
    } finally {
        apiBusy = false;
        buttons.forEach((b) => { if (b) b.disabled = false; });
        fillApiForm(currentApiProvider());
    }
}

function initApiProviderEvents() {
    if (apiProviderSelect) {
        apiProviderSelect.addEventListener('change', () => {
            const v = apiProviderSelect.value;
            apiEditId = v === API_NEW_OPTION ? null : v;
            setApiStatus('');
            renderApiProviderSelect();
            fillApiForm(currentApiProvider());
        });
    }
    if (apiProviderNewBtn) {
        apiProviderNewBtn.addEventListener('click', () => {
            apiEditId = null;
            setApiStatus('');
            renderApiProviderSelect();
            fillApiForm(null);
            apiProviderNameInput?.focus();
        });
    }
    if (apiProviderSaveBtn) {
        apiProviderSaveBtn.addEventListener('click', () => withApiBusy(async () => {
            const draft = collectApiDraft();
            if (!draft.name.trim()) { setApiStatus(t('settings.apiProviderNameRequired'), 'error'); return; }
            if (!/^https?:\/\//i.test(draft.url.trim())) { setApiStatus(t('settings.apiProviderUrlRequired'), 'error'); return; }
            const result = await window.electronAPI.apiProviderSave(draft);
            apiProvidersState = result;
            apiEditId = result.savedId || apiEditId;
            renderApiProviderSelect();
            setApiStatus(t('settings.apiProviderSaved'), 'ok');
        }));
    }
    if (apiProviderUseBtn) {
        apiProviderUseBtn.addEventListener('click', () => withApiBusy(async () => {
            if (!apiEditId) { setApiStatus(t('settings.apiProviderNoSelection'), 'error'); return; }
            apiProvidersState = await window.electronAPI.apiProviderSetActive(apiEditId);
            renderApiProviderSelect();
            // 选中即切到 API 推理系统，保证"设为当前"后立刻生效。
            if (inferenceProviderSelect) {
                inferenceProviderSelect.value = 'api';
                updateInferenceProviderHint('api');
                updateProviderVisibility('api');
                await applySettings();
            }
            setApiStatus(`${t('settings.apiProviderSection')}: ${currentApiProvider()?.name || ''}`, 'ok');
        }));
    }
    if (apiProviderTestBtn) {
        apiProviderTestBtn.addEventListener('click', () => withApiBusy(async () => {
            setApiStatus(t('settings.apiProviderTesting'), 'info');
            const draft = collectApiDraft();
            const result = await window.electronAPI.apiProviderTest(draft);
            // 测试连接失败必须把 401/403/429 等原因原样显示出来。
            setApiStatus(result?.ok ? result.message
                : `${t('settings.apiProviderTestFailed')}${result?.message || 'unknown error'}`,
            result?.ok ? 'ok' : 'error');
        }));
    }
    if (apiProviderResetBtn) {
        apiProviderResetBtn.addEventListener('click', () => withApiBusy(async () => {
            apiProvidersState = await window.electronAPI.apiProviderResetBuiltin();
            apiEditId = apiProvidersState.freeProviderId || apiEditId;
            renderApiProviderSelect();
            setApiStatus(t('settings.apiProviderSaved'), 'ok');
        }));
    }
    if (apiProviderDeleteBtn) {
        apiProviderDeleteBtn.addEventListener('click', () => withApiBusy(async () => {
            const p = currentApiProvider();
            if (!p) { setApiStatus(t('settings.apiProviderNoSelection'), 'error'); return; }
            if (p.builtin) { setApiStatus(t('settings.apiProviderBuiltinNoDelete'), 'error'); return; }
            if (!window.confirm(t('settings.apiProviderConfirmDelete'))) return;
            apiProvidersState = await window.electronAPI.apiProviderDelete(p.id);
            apiEditId = apiProvidersState.activeId || apiProvidersState.freeProviderId || null;
            renderApiProviderSelect();
            setApiStatus(t('settings.apiProviderDeleted'), 'ok');
        }));
    }
}

function updateInferenceProviderHint(provider) {
    if (!inferenceProviderHint) return;
    const key = {
        ortnode: 'settings.inferenceProviderHintOrtnode',
        ortweb: 'settings.inferenceProviderHintOrtweb',
        fcsinger: 'settings.inferenceProviderHintFCSinger',
        fcsinger2: 'settings.inferenceProviderHintFCSinger2',
        api: 'settings.inferenceProviderHintApi',
    }[provider];
    inferenceProviderHint.dataset.i18n = key;
    inferenceProviderHint.textContent = t(key);
}

function updateNativeBackendUI(provider, backend) {
    if (nativeBackendGroup) nativeBackendGroup.classList.toggle('hidden', provider === 'ortweb');
    const localOnnx = provider === 'ortnode' || isFCSingerProvider(provider);
    const cpuOnly = localOnnx && backend === 'cpu';
    const advancedRadio = document.querySelector('input[name="deviceMode"][value="advanced"]');
    const manualRadio = document.querySelector('input[name="deviceMode"][value="manual"]');
    const winmlOnly = localOnnx && backend !== 'dml';
    // CPU 后端是全局强制：manual 的设备下拉与 advanced 的按模型组指定设备都不生效。
    // 禁用并回落到 smart，避免「界面上选了 GPU、实际全跑 CPU」的静默不一致。
    if (manualRadio) manualRadio.disabled = cpuOnly;
    if (cpuOnly && (manualRadio?.checked || advancedRadio?.checked)) {
        const smart = document.querySelector('input[name="deviceMode"][value="smart"]');
        if (smart) smart.checked = true;
        updateDeviceModeUI('smart');
    }
    if (advancedRadio) {
        advancedRadio.disabled = winmlOnly;
        advancedRadio.closest('.device-mode-radio')?.classList.toggle('hidden', winmlOnly);
        if (winmlOnly && advancedRadio.checked) {
            const smart = document.querySelector('input[name="deviceMode"][value="smart"]');
            if (smart) smart.checked = true;
            updateDeviceModeUI('smart');
        }
    }
    if (!nativeBackendHint) return;
    const key = backend === 'cpu' ? 'settings.nativeBackendCpuHint'
        : backend === 'winml' ? 'settings.nativeBackendWinmlHint'
        : backend === 'dml' ? 'settings.nativeBackendDmlHint'
        : 'settings.nativeBackendAutoHint';
    nativeBackendHint.textContent = t(key);
}

function updateDeviceModeUI(mode) {
    const isManual = mode === 'manual';
    const isAdvanced = mode === 'advanced';
    // CPU 后端下所有模型强制 CPU：即便旧的 deviceMode 还是 manual/advanced，
    // 设备下拉与按模型组映射也必须保持不可用，不能在这里被重新启用。
    const cpuOnly = nativeInferenceBackendSelect?.value === 'cpu'
        && inferenceProviderSelect?.value !== 'ortweb';

    inferenceDeviceSelect.disabled = cpuOnly || !isManual;
    advancedSettingsGroup.classList.toggle('hidden', cpuOnly || !isAdvanced);

    if (isAdvanced) {
        buildModelDeviceMapping();
    }
}

// ==================== Vocoder chunk frames (smart/manual) ====================

function updateVocoderChunkModeUI(mode) {
    const isManual = mode === 'manual';
    vocoderChunkManualGroup.classList.toggle('hidden', !isManual);
    // 智能模式下显示自动分配结果信息框；手动模式下隐藏（用户已自行指定）
    if (vocoderChunkSmartInfo) {
        vocoderChunkSmartInfo.classList.toggle('hidden', isManual);
    }
    // 对照表在两种模式下都显示，作为参考信息
}

let _vocoderChunkInfoLoaded = false;
let _currentVramGb = 0; // 当前显卡显存（GB），用于对照表高亮

async function loadVocoderChunkFramesInfo() {
    if (!window.electronAPI?.getVocoderChunkFramesInfo) return;
    try {
        const info = await window.electronAPI.getVocoderChunkFramesInfo();
        // 检测未完成时不覆盖（保持默认提示文字，等启动后再次刷新）
        if (info.gpuPhase !== 'full') return;
        _vocoderChunkInfoLoaded = true;
        const gb = info.bestVramBytes / (1024 * 1024 * 1024);
        _currentVramGb = gb;
        const gpuName = info.bestGpuName || '';
        const hasVram = Number.isFinite(gb) && gb > 0;
        // 两个值都没探到时不要再拼 "（未知 VRAM, Unknown GPU）" —— 中英混排
        // 且括号里两个占位词并排，读起来像没渲染完。整句换成另一种说法。
        const text = (!hasVram && !gpuName)
            ? t('settings.vocoderChunkSmartResultUnknown', { frames: info.smartFrames })
            : t('settings.vocoderChunkSmartResult', {
                frames: info.smartFrames,
                vram: hasVram ? `${gb.toFixed(1)}GB` : t('settings.unknownVram'),
                gpu: gpuName || t('settings.unknownGpu'),
            });
        if (vocoderChunkSmartText) {
            vocoderChunkSmartText.textContent = text;
        }
        // 智能分配结果加载完成后，刷新对照表以高亮当前显卡对应的行
        loadVocoderChunkFramesTable();
    } catch (err) {
        console.error('[Settings] Failed to load vocoder chunk frames info:', err);
    }
}

/**
 * 加载并渲染不同显存档位下的 vocoder 分片对照表。
 * 当精度或 vocoder 类型切换时由对应的事件监听器调用，重新刷新。
 */
async function loadVocoderChunkFramesTable() {
    if (!vocoderChunkTableBody || !window.electronAPI?.getVocoderChunkFramesTable) return;
    try {
        const rows = await window.electronAPI.getVocoderChunkFramesTable();
        if (!Array.isArray(rows) || rows.length === 0) {
            vocoderChunkTableBody.innerHTML = `<tr><td colspan="4">${t('settings.vocoderChunkTableEmpty')}</td></tr>`;
            return;
        }
        // 当前显卡显存对应的档位：选取 ≤ _currentVramGb 的最大档位（即实际会落入的分档）
        // 注意：这里用档位值本身做匹配，因为对照表中的 frames 是该档位显存下的推荐值
        let currentTierGb = 0;
        if (_currentVramGb > 0) {
            for (const r of rows) {
                if (r.tierGb <= _currentVramGb) currentTierGb = r.tierGb;
            }
        }

        // 低档位会被预算公式压到同一个最小值（512 帧），于是 2/3/4GB 三行
        // 内容完全相同、还要占三行。这里把"连续且推荐值相同"的档位合并成
        // 一行区间（2–4GB），既保留信息又不再重复。
        const groups = [];
        for (const row of rows) {
            const last = groups[groups.length - 1];
            if (last && last.frames === row.frames && last.approxSeconds === row.approxSeconds) {
                last.tierMax = row.tierGb;
                last.budgetGb = Math.max(last.budgetGb, row.budgetGb);
                continue;
            }
            groups.push({
                tierMin: row.tierGb,
                tierMax: row.tierGb,
                frames: row.frames,
                approxSeconds: row.approxSeconds,
                budgetGb: row.budgetGb,
            });
        }

        const rowsHtml = groups.map((g) => {
            const isCurrent = currentTierGb > 0
                && currentTierGb >= g.tierMin && currentTierGb <= g.tierMax;
            const budgetStr = g.budgetGb > 0 ? `${g.budgetGb.toFixed(2)}GB` : '—';
            const durStr = `${g.approxSeconds.toFixed(1)}s`;
            const tierLabel = g.tierMin === g.tierMax ? `${g.tierMin}GB` : `${g.tierMin}–${g.tierMax}GB`;
            const currentBadge = isCurrent
                ? `<span class="vram-current-badge">${t('settings.vocoderChunkTableCurrent')}</span>`
                : '';
            return `<tr class="${isCurrent ? 'vram-row-current' : ''}">
                <td>${tierLabel}${currentBadge}</td>
                <td>${budgetStr}</td>
                <td>${g.frames}</td>
                <td>${durStr}</td>
            </tr>`;
        }).join('');
        vocoderChunkTableBody.innerHTML = rowsHtml;
    } catch (err) {
        console.error('[Settings] Failed to load vocoder chunk frames table:', err);
        vocoderChunkTableBody.innerHTML = `<tr><td colspan="4">${t('settings.vocoderChunkTableEmpty')}</td></tr>`;
    }
}

// ==================== Vocoder type (SiFiGAN) ====================

/**
 * 通过现有 IPC 检测 SiFiGAN 模型文件是否存在。
 * 复用 getModelDir + authorizePath + fileExists，不新增 IPC。
 */
async function checkSifiganVocoderFiles() {
    try {
        const modelDir = await window.electronAPI.getModelDir();
        if (!modelDir) return { onnxExists: false, statsExists: false };
        // 授权模型目录，使 file:exists 可访问其内部文件
        await window.electronAPI.authorizePath(modelDir);
        const base = modelDir.replace(/[\\/]+$/, '');
        // SiFiGAN onnx 变体: FP16 优先, FP32 DML 优化版回退, FP32 plain 兜底
        const [fp16Exists, fp32DmlExists, fp32PlainExists, statsExists] = await Promise.all([
            window.electronAPI.fileExists(base + '/sifigan_vocoder_dml_fp16.onnx'),
            window.electronAPI.fileExists(base + '/sifigan_vocoder_dml.onnx'),
            window.electronAPI.fileExists(base + '/sifigan_vocoder.onnx'),
            window.electronAPI.fileExists(base + '/sifigan_stats.joblib'),
        ]);
        const onnxExists = !!(fp16Exists || fp32DmlExists || fp32PlainExists);
        return { onnxExists, statsExists };
    } catch (err) {
        console.error('[Settings] Failed to detect SiFiGAN model files:', err);
        return { onnxExists: false, statsExists: false };
    }
}

/**
 * 根据文件检测结果更新 sifigan 选项的禁用状态与提示文字。
 * 若当前选中 sifigan 但模型文件不存在，自动回退到 default（仅 UI，不主动持久化）。
 */
function updateVocoderTypeUI(fileStatus) {
    const sifiganOption = vocoderTypeSelect.querySelector('option[value="sifigan"]');
    if (!sifiganOption) return;
    const { onnxExists, statsExists } = fileStatus;
    if (onnxExists) {
        sifiganOption.disabled = false;
        sifiganOption.textContent = 'SiFiGAN';
        if (vocoderTypeHint) {
            vocoderTypeHint.textContent = statsExists
                ? 'SiFiGAN 已安装'
                : 'SiFiGAN 模型已就绪，但统计文件缺失，输入归一化可能不可用';
        }
    } else {
        sifiganOption.disabled = true;
        sifiganOption.textContent = 'SiFiGAN（未下载）';
        if (vocoderTypeHint) {
            vocoderTypeHint.textContent = 'SiFiGAN 未下载，可在模型下载页获取后手动放置';
        }
    }
    // 若当前选中 sifigan 但文件不存在，显示警告并回退到 default
    if (vocoderTypeSelect.value === 'sifigan' && !onnxExists) {
        vocoderTypeSelect.value = 'default';
        if (vocoderTypeHint) {
            vocoderTypeHint.textContent = 'SiFiGAN 模型文件不存在，已自动回退到默认 Vocoder';
        }
    }
    // SiFiGAN 精度下拉框仅在选择 SiFiGAN 时可见
    updateSifiganPrecisionVisibility(vocoderTypeSelect.value);
}

/**
 * SiFiGAN 精度选择下拉框的显隐控制：仅当 vocoderType === 'sifigan' 时显示。
 * @param {string} vocoderType - 'default' | 'sifigan'
 */
function updateSifiganPrecisionVisibility(vocoderType) {
    if (!sifiganPrecisionGroup) return;
    sifiganPrecisionGroup.classList.toggle('hidden', vocoderType !== 'sifigan');
}

function updateFcpeParamsVisibility(tool) {
    if (!fcpeParamsGroup) return;
    fcpeParamsGroup.style.display = tool === 'fcpe' ? '' : 'none';
}

const PRECISION_LABELS = {
    'fp32': 'FP32',
    'fp16': 'FP16',
    'int8': 'INT8',
    'int8-npu': 'INT8-NPU',
};

/**
 * 把字节数写成一行人能读的字符串。设置页只需要 GB / MB 两级：
 * 模型包都是百 MB 量级，再细分没有意义。
 */
function _formatBytesShort(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
    if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
    if (n > 0) return `${Math.round(n / 1024)} KB`;
    return '';
}

function updateModelStatusDisplay(modelStatus) {
    const el = document.getElementById('modelStatusList');
    if (!el || !modelStatus) return;
    el.replaceChildren();
    for (const [prec, status] of Object.entries(modelStatus)) {
        const item = document.createElement('div');
        item.className = 'model-status-item';
        const dot = document.createElement('span');
        dot.className = 'model-status-dot ' + (status.ready ? 'ready' : 'missing');
        const label = document.createElement('span');
        label.className = 'model-status-label';
        label.textContent = PRECISION_LABELS[prec] || prec;
        const info = document.createElement('span');
        info.className = 'model-status-info';
        if (status.ready) {
            info.textContent = t('settings.modelReady');
        } else {
            // "还差 6/18 个文件 · 1.2 GB" —— 三个信息缺一不可：进度、缺口、体积。
            const parts = [];
            if (status.total) {
                parts.push(t('settings.modelProgress', {
                    done: Math.max(0, status.total - status.missing),
                    total: status.total,
                }));
            }
            const size = _formatBytesShort(status.missingBytes);
            if (size) parts.push(size);
            info.textContent = parts.join(' · ');
        }
        item.appendChild(dot);
        item.appendChild(label);
        item.appendChild(info);
        if (!status.ready) {
            // 就地开下载页，不再让用户自己找入口。
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'model-status-download';
            btn.textContent = t('settings.downloadMissing');
            btn.addEventListener('click', () => {
                window.electronAPI?.modelDownloadOpen?.(prec);
            });
            item.appendChild(btn);
        }
        el.appendChild(item);
    }
}

// ==================== 模型状态总览区 ====================
// 聚合主模型/JP/SiFiGAN 三类模型的安装与版本状态，使用 model-download:check-all-versions
// 一次性获取三类模型的版本信息，避免多次 IPC 调用。
// 兼容旧版本：若 IPC 不可用或返回异常，总览区保持默认"检测中..."状态，不影响其他功能。

function _setOverviewCard(dotEl, statusEl, versionEl, dotState, statusText, versionText, statusClass) {
    if (dotEl) dotEl.className = 'model-overview-dot ' + dotState;
    if (statusEl) {
        statusEl.textContent = statusText;
        statusEl.className = 'model-overview-status' + (statusClass ? ' ' + statusClass : '');
    }
    if (versionEl) versionEl.textContent = versionText || '';
}

/**
 * 解析单个模型组的版本信息，返回 { dotState, statusText, versionText, statusClass }
 * dotState: 'installed' | 'missing' | 'warning' | 'checking'
 * 与 modelDownload.js 中的 updateOverviewStatus 保持一致的语义。
 */
function _resolveOverviewState(info, opts = {}) {
    const { isDownloading = false } = opts;
    if (isDownloading) {
        return {
            dotState: 'checking',
            statusText: t('modelDownload.overviewDownloading'),
            versionText: '',
            statusClass: 'checking',
        };
    }
    if (!info) {
        return {
            dotState: 'checking',
            statusText: t('settings.modelOverviewChecking'),
            versionText: '',
            statusClass: 'checking',
        };
    }
    // SiFiGAN 特殊状态：download_url_not_configured（视为未安装，无可用下载源）
    if (info.status === 'download_url_not_configured' || info.status === 'not_downloaded') {
        return {
            dotState: 'missing',
            statusText: t('settings.modelOverviewMissing'),
            versionText: '',
            statusClass: 'missing',
        };
    }
    if (info.hasModelFiles === false && !info.allExist) {
        return {
            dotState: 'missing',
            statusText: t('settings.modelOverviewMissing'),
            versionText: '',
            statusClass: 'missing',
        };
    }
    // 已安装：根据 updateAvailable 进一步区分
    const installed = info.hasModelFiles === true || info.allExist === true || info.updateAvailable !== undefined;
    if (!installed) {
        return {
            dotState: 'missing',
            statusText: t('settings.modelOverviewMissing'),
            versionText: '',
            statusClass: 'missing',
        };
    }
    if (info.updateAvailable) {
        return {
            dotState: 'warning',
            statusText: t('settings.modelOverviewUpdateAvailable'),
            versionText: _formatVersionLine(info),
            statusClass: 'warning',
        };
    }
    return {
        dotState: 'installed',
        statusText: t('settings.modelOverviewInstalled'),
        versionText: _formatVersionLine(info),
        statusClass: 'installed',
    };
}

function _formatVersionLine(info) {
    if (!info) return '';
    const localRaw = info.localVersion;
    const localStr = (!localRaw || localRaw === 'master')
        ? t('settings.modelOverviewLegacyVersion')
        : localRaw;
    const latestStr = info.latestVersion || '-';
    // 仅当存在本地版本时才显示版本行，避免未安装时显示多余信息
    if (!localRaw && !info.latestVersion) return '';
    return `${t('settings.modelOverviewVersionLocal', { version: localStr })}  ·  ${t('settings.modelOverviewVersionLatest', { version: latestStr })}`;
}

/**
 * 刷新模型状态总览区。调用 model-download:check-all-versions 一次性获取
 * 主模型/JP/SiFiGAN 的版本信息并更新 UI。
 * 在以下场景调用：
 *  - 设置页面加载完成
 *  - 精度切换后
 *  - 模型下载窗口关闭后（用户可能下载/更新了模型）
 */
async function refreshModelOverview() {
    // 若总览区不在 DOM 中（旧版 HTML），直接跳过
    if (!modelOverviewMainDot && !modelOverviewJpDot && !modelOverviewSifiganDot) return;
    // 显示检测中状态
    _setOverviewCard(modelOverviewMainDot, modelOverviewMainStatus, modelOverviewMainVersion, 'checking', t('settings.modelOverviewChecking'), '');
    _setOverviewCard(modelOverviewJpDot, modelOverviewJpStatus, modelOverviewJpVersion, 'checking', t('settings.modelOverviewChecking'), '');
    _setOverviewCard(modelOverviewSifiganDot, modelOverviewSifiganStatus, modelOverviewSifiganVersion, 'checking', t('settings.modelOverviewChecking'), '');

    // 显示当前精度标签
    if (modelOverviewMainPrecision) {
        const prec = modelPrecisionSelect.value || 'fp32';
        modelOverviewMainPrecision.textContent = PRECISION_LABELS[prec] || prec;
    }

    if (!window.electronAPI?.modelDownloadCheckAllVersions) return;
    try {
        const precision = modelPrecisionSelect.value || 'fp32';
        const result = await window.electronAPI.modelDownloadCheckAllVersions(precision);
        const mainInfo = result?.main;
        const jpInfo = result?.jp;
        const sifiganInfo = result?.sifigan;

        const mainState = _resolveOverviewState(mainInfo);
        _setOverviewCard(modelOverviewMainDot, modelOverviewMainStatus, modelOverviewMainVersion,
            mainState.dotState, mainState.statusText, mainState.versionText, mainState.statusClass);

        const jpState = _resolveOverviewState(jpInfo);
        _setOverviewCard(modelOverviewJpDot, modelOverviewJpStatus, modelOverviewJpVersion,
            jpState.dotState, jpState.statusText, jpState.versionText, jpState.statusClass);

        // SiFiGAN: 当 status === 'download_url_not_configured' 时也视为未安装
        const sifiganState = _resolveOverviewState(sifiganInfo);
        _setOverviewCard(modelOverviewSifiganDot, modelOverviewSifiganStatus, modelOverviewSifiganVersion,
            sifiganState.dotState, sifiganState.statusText, sifiganState.versionText, sifiganState.statusClass);
    } catch (err) {
        console.error('[Settings] Failed to refresh model overview:', err);
        // IPC 失败时显示"检测中..."，不影响其他功能
    }
}

/**
 * 硬件检测失败时的收尾。
 *
 * 原实现只在 catch 里重置了下拉框，三个状态灯会永远停在「检测中...」——
 * 用户看到的是"程序卡死"，而实际只是一次 IPC 失败。这里统一改成失败态并
 * 给一个就地重试入口。
 */
function markHardwareDetectionFailed() {
    for (const el of [webnnStatusValue, npuStatusValue, gpuStatusValue]) {
        if (!el) continue;
        el.textContent = t('settings.hardwareDetectFailed');
        el.classList.remove('status-checking', 'status-available', 'status-unavailable');
        el.classList.add('status-failed');
    }
    const textEl = document.getElementById('currentHardwareText');
    if (textEl) textEl.textContent = t('settings.hardwareDetectFailed');

    const bar = document.querySelector('.webnn-status-bar');
    if (bar && !bar.querySelector('.hardware-retry-btn')) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hardware-retry-btn';
        btn.textContent = t('settings.hardwareRetry');
        btn.addEventListener('click', () => {
            btn.remove();
            loadDevices();
        });
        bar.appendChild(btn);
    }
}

// WinML EP 列表的"缓存优先 + 后台强制刷新"。
// 设置页首次打开用上次探测结果立即渲染下拉；随后在后台向主进程要一份实时结果
// （5 分钟节流），有新下载/升级的 EP 才重载设备列表——轮询自身不会再触发刷新。
let _lastWinmlForceRefreshAt = 0;
const WINML_FORCE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
function scheduleWinmlProvidersRefresh(currentProviders) {
    const now = Date.now();
    if (now - _lastWinmlForceRefreshAt < WINML_FORCE_REFRESH_INTERVAL_MS) return;
    _lastWinmlForceRefreshAt = now;
    const signature = (list) => (Array.isArray(list) ? list : [])
        .map((p) => {
            const devs = (Array.isArray(p.devices) ? p.devices : [])
                .map((d) => `${d.deviceType}${d.selectable === false ? '!' : ''}`)
                .join('+');
            return `${p.name}:${p.readyState}:${devs}`;
        })
        .join('|');
    const current = signature(currentProviders);
    setTimeout(async () => {
        try {
            const fresh = await window.electronAPI.getWinmlProviders({ forceRefresh: true });
            if (signature(fresh) !== current) void loadDevices();
        } catch (_) {
            // 后台刷新失败不影响已渲染的缓存结果
        }
    }, 0);
}

async function loadDevices() {
    try {
        // 立即显示加载状态
        for (const el of [webnnStatusValue, npuStatusValue, gpuStatusValue]) {
            if (!el) continue;
            el.textContent = t('settings.webnnChecking');
            el.classList.remove('status-available', 'status-unavailable', 'status-failed');
            el.classList.add('status-checking');
        }

        // 先加载已保存的设置，立即应用到 UI（避免显示 HTML 默认值）
        const currentSetting = await window.electronAPI.getSettings();
        window._currentSetting = currentSetting;
        applySavedSettingsToUI(currentSetting);
        // 设置加载完成后刷新模型状态总览区：初次调用（initI18n 触发）时 DOM 下拉框
        // 仍是 HTML 默认值 'fp32'，会按错误精度扫描模型目录。此处 DOM 已更新为用户
        // 保存的精度，重新刷新以覆盖错误结果。注意：精度切换的 change 事件仍读 DOM
        // 当前值（预览未保存的新值），此处的二次调用不影响该路径。
        refreshModelOverview().catch(() => {});
        const provider = currentSetting?.inferenceProvider || 'ortnode';

        // 再获取设备列表（硬件检测可能较慢）
        const backend = nativeInferenceBackendSelect?.value || currentSetting?.nativeInferenceBackend || 'auto';
        let allDevices = [];
        let winmlProviders = [];
        if (provider === 'ortweb') {
            // Deprecated WebNN is probed only when explicitly selected. Do not enumerate DML/WinML.
            const result = await window.electronAPI.webnnDetectNPU();
            if (result?.webnnNpuAvailable) allDevices.push({ name: 'NPU (WebNN)', deviceType: 'npu', source: 'webnn' });
            if (result?.gpuAvailable) allDevices.push({ name: t('settings.webnnGpuDevice'), deviceType: 'webnn-gpu', source: 'webnn' });
        } else if (backend === 'winml') {
            // Windows ML Catalog is authoritative. Do not invoke DML, PowerShell GPU or systeminformation discovery.
            winmlProviders = await window.electronAPI.getWinmlProviders();
        } else if (backend === 'dml') {
            allDevices = await window.electronAPI.getDMLDevices({ includeWebnn: false, enrich: false });
        } else if (backend === 'cpu') {
            // 全局强制 CPU：不探测 WinML/DML 设备，省掉昂贵的硬件枚举。
            // 下方 NPU/GPU 状态指示仍走独立的 webnnDetectNPU，不受影响。
        } else {
            // Automatic mode starts with Windows ML only. DML is a runtime fallback, not a confusing parallel choice.
            winmlProviders = await window.electronAPI.getWinmlProviders();
            if (!winmlProviders.length) {
                allDevices = await window.electronAPI.getDMLDevices({ includeWebnn: false, enrich: false });
            }
        }
        // WebNN / NPU / GPU 状态指示必须独立于推理提供者与设备枚举方式。
        // 旧实现从 allDevices 反推，而 allDevices 只在 provider === 'ortweb'
        // 时才包含 WebNN 设备，导致默认（ortnode）下即使机器有 NPU 也恒显示
        // "NPU 不可用"。这里统一走主进程的检测结果（含 PnP 硬件回退）。
        const npuProbe = await window.electronAPI.webnnDetectNPU().catch((err) => {
            console.warn('[Settings] NPU detection failed:', err);
            return null;
        });
        cachedWebnnInfo = {
            webnnAvailable: !!(npuProbe?.webnnAvailable ?? (allDevices.some(d => d.deviceType === 'npu' || d.deviceType === 'webnn-gpu'))),
            npuAvailable: !!(npuProbe?.npuAvailable ?? allDevices.some(d => d.deviceType === 'npu')),
            gpuAvailable: !!(npuProbe?.gpuAvailable ?? allDevices.some(d => d.deviceType === 'webnn-gpu')),
        };

        // 根据推理提供者过滤可选项：ORTNODE 仅显示本地 GPU/CPU；ORTWEB 仅显示 WebNN NPU/GPU
        const devices = provider === 'ortweb'
            ? allDevices.filter(d => d.deviceType === 'npu' || d.deviceType === 'webnn-gpu')
            : allDevices.filter(d => d.deviceType !== 'npu' && d.deviceType !== 'webnn-gpu');
        cachedDevices = winmlProviders.length
            ? winmlProviders.map(ep => ({ name: ep.name, deviceType: 'winml', epName: ep.name, source: 'winml' }))
            : devices;

        // 获取当前硬件信息（可能为 null 如果管道未初始化）
        const hardwareInfo = await window.electronAPI.getCurrentHardware();

        // 更新 WebNN/NPU/GPU 状态指示器
        if (cachedWebnnInfo.webnnAvailable) {
            webnnStatusValue.textContent = t('settings.webnnAvailable');
            webnnStatusValue.classList.add('status-available');
            webnnStatusValue.classList.remove('status-unavailable', 'status-checking');
        } else {
            webnnStatusValue.textContent = t('settings.webnnNotAvailable');
            webnnStatusValue.classList.add('status-unavailable');
            webnnStatusValue.classList.remove('status-available', 'status-checking');
        }
        if (cachedWebnnInfo.npuAvailable) {
            npuStatusValue.textContent = t('settings.npuAvailable');
            npuStatusValue.classList.add('status-available');
            npuStatusValue.classList.remove('status-unavailable', 'status-checking');
        } else {
            npuStatusValue.textContent = t('settings.npuNotAvailable');
            npuStatusValue.classList.add('status-unavailable');
            npuStatusValue.classList.remove('status-available', 'status-checking');
        }
        if (cachedWebnnInfo.gpuAvailable) {
            gpuStatusValue.textContent = t('settings.webnnGpuAvailable');
            gpuStatusValue.classList.add('status-available');
            gpuStatusValue.classList.remove('status-unavailable', 'status-checking');
        } else {
            gpuStatusValue.textContent = t('settings.webnnGpuNotAvailable');
            gpuStatusValue.classList.add('status-unavailable');
            gpuStatusValue.classList.remove('status-available', 'status-checking');
        }

        inferenceDeviceSelect.replaceChildren();
        const addOption = (parent, value, label, deviceType = '', disabled = false) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            if (deviceType) option.dataset.deviceType = deviceType;
            if (disabled) option.disabled = true;
            parent.appendChild(option);
        };
        // WinML EP 选项：一个 EP 暴露多种硬件时（OpenVINO 的 GPU/CPU/NPU）
        // 拆成多条，让用户能明确选到某一类硬件；只有一种硬件时保持原来的
        // 单条形式（兼容早期只存了 winmlPreferredEp 的配置）。
        const addWinmlOptions = (list) => {
            for (const ep of list) {
                const state = Number(ep.readyState) === 0 ? t('settings.winmlReady') : t('settings.winmlOnDemand');
                const devices = Array.isArray(ep.devices) ? ep.devices : [];
                if (devices.length <= 1) {
                    addOption(inferenceDeviceSelect, `winml:${ep.name}`, `Windows ML · ${ep.name} · ${state}`, 'winml');
                    continue;
                }
                for (const d of devices) {
                    const typeLabel = getWinmlDeviceLabel(d.deviceType);
                    const gated = d.selectable === false;
                    const suffix = gated ? ` · ${t('settings.winmlDeviceGated')}` : '';
                    addOption(
                        inferenceDeviceSelect,
                        `winml:${ep.name}|${d.deviceType}`,
                        `Windows ML · ${ep.name} · ${typeLabel} · ${state}${suffix}`,
                        'winml',
                        gated,
                    );
                }
            }
        };
        addOption(inferenceDeviceSelect, 'auto', t('settings.autoSelect'));
        if (provider === 'ortweb') {
            for (const d of devices) {
                const value = d.deviceType === 'npu' ? 'npu' : 'webnn-gpu';
                addOption(inferenceDeviceSelect, value, getDeviceOptionText(d), d.deviceType);
            }
        } else if (backend === 'winml') {
            addWinmlOptions(winmlProviders);
        } else if (backend === 'dml') {
            for (const d of devices) addOption(inferenceDeviceSelect, String(d.dxgiAdapterNumber), `DirectML · ${getDeviceOptionText(d)}`, d.deviceType);
        } else if (backend === 'cpu') {
            addOption(inferenceDeviceSelect, 'cpu', t('settings.nativeBackendCpu'), 'cpu');
        } else {
            if (winmlProviders.length) {
                addWinmlOptions(winmlProviders);
            } else {
                for (const d of devices) addOption(inferenceDeviceSelect, String(d.dxgiAdapterNumber), `DirectML · ${getDeviceOptionText(d)}`, d.deviceType);
            }
        }

        // Restore device selection from settings（若当前 provider 下不可用则回退 auto）
        const preferredId = currentSetting?.preferredDeviceId ?? currentSetting?.deviceId ?? null;
        const savedEp = currentSetting?.winmlPreferredEp || '';
        const savedEpDevice = currentSetting?.winmlPreferredDevice || '';
        let desiredValue = savedEp
            ? (savedEpDevice ? `winml:${savedEp}|${savedEpDevice}` : `winml:${savedEp}`)
            : (preferredId !== null ? String(preferredId) : 'auto');
        const allValues = Array.from(inferenceDeviceSelect.options).map(o => o.value);
        if (!allValues.includes(desiredValue) && savedEp) {
            // 兼容两种迁移：旧配置只有 EP（现在拆成了 EP|设备），或反过来
            // 指定的硬件这次没被枚举到 —— 落到同 EP 的第一条可选项。
            const sameEp = allValues.find(v => v.startsWith(`winml:${savedEp}|`) || v === `winml:${savedEp}`);
            if (sameEp) desiredValue = sameEp;
        }
        const validValues = new Set(allValues);
        const desiredOption = Array.from(inferenceDeviceSelect.options).find(o => o.value === desiredValue);
        inferenceDeviceSelect.value = (validValues.has(desiredValue) && !desiredOption?.disabled) ? desiredValue : 'auto';
        // CPU 后端下拉里只有 auto / cpu，且应由后者表达「当前强制 CPU」；
        // 上面按 preferredDeviceId 还原会得到 auto，这里显式纠正。
        if (backend === 'cpu' && provider !== 'ortweb') inferenceDeviceSelect.value = 'cpu';

        updateCurrentHardwareDisplay(hardwareInfo, devices, currentSetting);

        // WinML EP 列表走"缓存优先"：上面用上次探测结果立即渲染，这里再强制
        // 刷新一次。EP 包刚下载完 / 刚升级时，刷新结果会替换下拉选项，用户不必
        // 重开设置页。非 WinML 后端不做任何额外探测。
        if (provider !== 'ortweb' && (backend === 'winml' || backend === 'auto')) {
            scheduleWinmlProvidersRefresh(winmlProviders);
        }

        // Audio discovery is independent and must not block inference hardware.
        loadAudioDevices().catch(() => {});
    } catch (err) {
        console.error('Failed to load device list:', err);
        markHardwareDetectionFailed();
        inferenceDeviceSelect.textContent = '';
        const opt = document.createElement('option');
        opt.value = 'auto';
        opt.textContent = t('settings.autoSelect');
        inferenceDeviceSelect.appendChild(opt);
    }
}

function updateCurrentHardwareDisplay(hardwareInfo, devices, currentSetting) {
    const textEl = document.getElementById('currentHardwareText');
    if (!textEl) return;

    if (hardwareInfo) {
        const gpuName = hardwareInfo.gpuDeviceName || t('settings.cpuOnly');
        const dmlCount = hardwareInfo.dmlModelCount || 0;
        const cpuCount = hardwareInfo.cpuModelCount || 0;
        const webnnCount = hardwareInfo.webnnModelCount || 0;
        const total = hardwareInfo.totalModels || 0;

        // Determine device type label
        let deviceTypeLabel = '';
        if (hardwareInfo.isUsingWebNN) {
            deviceTypeLabel = ` ${t('settings.npuLabel')}`;
        } else if (hardwareInfo.dmlDeviceId !== undefined && hardwareInfo.dmlDeviceId !== null) {
            const matchedDevice = devices.find(d => d.dxgiAdapterNumber === hardwareInfo.dmlDeviceId);
            if (matchedDevice) {
                deviceTypeLabel = ` ${getDeviceTypeLabel(matchedDevice.deviceType || (matchedDevice.isDiscrete ? 'discrete-gpu' : 'integrated-gpu'))}`;
            }
        }

        const epParts = [];
        if (webnnCount > 0) epParts.push(t('settings.webnnModels', { count: webnnCount, total }));
        if (dmlCount > 0) epParts.push(t('settings.dmlModels', { count: dmlCount, total }));
        if (cpuCount > 0) epParts.push(t('settings.cpuModels', { count: cpuCount, total }));
        const epDetail = epParts.length > 0 ? ` (${epParts.join(', ')})` : '';

        let deviceIdStr = '';
        if (!hardwareInfo.isUsingWebNN && hardwareInfo.dmlDeviceId !== undefined && hardwareInfo.dmlDeviceId !== null) {
            deviceIdStr = ` [deviceId=${hardwareInfo.dmlDeviceId}]`;
        }

        const provider = currentSetting?.inferenceProvider || 'ortnode';
        const providerLabel = provider === 'ortweb' ? 'ORTWEB / ' : 'ORTNODE / ';
        textEl.textContent = `${providerLabel}${gpuName}${deviceTypeLabel}${deviceIdStr}${epDetail}`;
        return;
    }

    if (!devices || devices.length === 0) {
        textEl.textContent = t('settings.noGpuDetected');
        return;
    }

    const provider = currentSetting?.inferenceProvider || 'ortnode';
    const providerLabel = provider === 'ortweb' ? 'ORTWEB / ' : 'ORTNODE / ';

    const selectedDeviceId = currentSetting && (currentSetting.preferredDeviceId !== undefined && currentSetting.preferredDeviceId !== null)
        ? currentSetting.preferredDeviceId
        : (currentSetting && currentSetting.deviceId !== undefined && currentSetting.deviceId !== null ? currentSetting.deviceId : null);

    if (selectedDeviceId !== null) {
        // WebNN/NPU devices match by deviceType, local GPU by dxgiAdapterNumber
        let selected;
        if (selectedDeviceId === 'npu') {
            selected = devices.find(d => d.deviceType === 'npu');
        } else if (selectedDeviceId === 'webnn-gpu') {
            selected = devices.find(d => d.deviceType === 'webnn-gpu');
        } else {
            selected = devices.find(d => d.dxgiAdapterNumber === selectedDeviceId);
        }
        if (selected) {
            const vramStr = selected.vram ? ` (${selected.vram})` : '';
            const typeLabel = getDeviceTypeLabel(selected.deviceType || (selected.isDiscrete ? 'discrete-gpu' : 'integrated-gpu'));
            const webnnTag = selected.deviceType === 'npu' ? ' [NPU(WebNN)]' : (selected.deviceType === 'webnn-gpu' ? ' [WebNN GPU]' : '');
            textEl.textContent = `${providerLabel}${selected.name}${vramStr} ${typeLabel}${webnnTag} [deviceId=${selectedDeviceId}] ${t('settings.pendingInit')}`;
            return;
        }
    }

    // Auto mode — show "自动选择" with best device hint, matching the dropdown display
    if (provider === 'ortweb') {
        const best = devices.find(d => d.deviceType === 'npu') || devices.find(d => d.deviceType === 'webnn-gpu');
        if (best) {
            const typeLabel = getDeviceTypeLabel(best.deviceType);
            textEl.textContent = `${providerLabel}${t('settings.autoSelect')}: ${best.name} ${typeLabel} ${t('settings.pendingInit')}`;
            return;
        }
    }

    const discrete = devices.filter(d => d.deviceType === 'discrete-gpu' || d.isDiscrete);
    if (discrete.length > 0) {
        const best = discrete.sort((a, b) => (b.vramBytes || 0) - (a.vramBytes || 0))[0];
        textEl.textContent = `${providerLabel}${t('settings.autoSelectPreferDiscrete', { name: best.name })} ${t('settings.pendingInit')}`;
    } else {
        const best = devices.sort((a, b) => (b.vramBytes || 0) - (a.vramBytes || 0))[0];
        const vramStr = best?.vram ? ` (${best.vram})` : '';
        textEl.textContent = best
            ? `${providerLabel}${t('settings.autoSelect')}: ${best.name}${vramStr} ${getDeviceTypeLabel(best.deviceType || (best.isDiscrete ? 'discrete-gpu' : 'integrated-gpu'))} ${t('settings.pendingInit')}`
            : `${providerLabel}${t('settings.noGpuDetected')}`;
    }
}

function buildModelDeviceMapping() {
    if (!modelDeviceMappingDiv) return;
    modelDeviceMappingDiv.replaceChildren();

    const currentSetting = window._currentSetting || {};
    const existingMapping = currentSetting.modelDeviceMapping || {};

    for (const group of MODEL_GROUPS) {
        const row = document.createElement('div');
        row.className = 'model-mapping-row';

        const label = document.createElement('span');
        label.className = 'model-mapping-label';
        label.textContent = t(group.labelKey);

        const select = document.createElement('select');
        select.className = 'model-mapping-select';
        select.dataset.groupId = group.id;

        // Auto option
        const autoOpt = document.createElement('option');
        autoOpt.value = 'auto';
        autoOpt.textContent = t('settings.autoAssign');
        select.appendChild(autoOpt);

        // Populate with available devices
        for (const d of cachedDevices) {
            const opt = document.createElement('option');
            if (d.deviceType === 'npu') {
                opt.value = 'npu';
            } else if (d.deviceType === 'webnn-gpu') {
                opt.value = 'webnn-gpu';
            } else {
                opt.value = String(d.dxgiAdapterNumber);
            }
            opt.textContent = getDeviceOptionText(d);
            select.appendChild(opt);
        }

        // Restore saved mapping
        const savedValue = existingMapping[group.id];
        if (savedValue !== undefined) {
            select.value = String(savedValue);
        }

        row.appendChild(label);
        row.appendChild(select);
        modelDeviceMappingDiv.appendChild(row);
    }
}

/**
 * 加载音频设备列表（需要 IPC 获取设备信息）
 * 注意：音频设置值已在 applySavedSettingsToUI 中提前应用
 */
async function loadAudioDevices() {
    try {
        const audioResult = await window.electronAPI.getAudioDevices();
        const audioDevices = audioResult.devices || [];
        const isAudioAvailable = audioResult.isAvailable || false;

        if (!isAudioAvailable) {
            audioOutputModeSelect.textContent = '';
            const opt = document.createElement('option');
            opt.value = 'shared';
            opt.textContent = t('settings.sharedModeUnavailable');
            audioOutputModeSelect.appendChild(opt);
            audioOutputModeSelect.disabled = true;
            audioBitDepthSelect.disabled = true;
        }

        populateAudioDevices(audioDevices);

        // Restore audio output device selection (needs populated dropdown)
        const currentSetting = window._currentSetting;
        if (currentSetting && currentSetting.audioOutputDevice !== undefined) {
            audioOutputDeviceSelect.value = String(currentSetting.audioOutputDevice);
        }

        const isExclusive = audioOutputModeSelect.value === 'exclusive';
        audioBitDepthSelect.disabled = !isExclusive || !isAudioAvailable;
    } catch (err) {
        console.error('Failed to load audio device list:', err);
    }
}

function populateAudioDevices(audioDevices) {
    audioOutputDeviceSelect.innerHTML = `<option value="-1">${t('settings.systemDefault')}</option>`;

    for (const d of audioDevices) {
        const option = document.createElement('option');
        option.value = String(d.id);
        const hostApiStr = d.hostAPI ? ` [${d.hostAPI}]` : '';
        const srStr = d.defaultSampleRate ? ` (${d.defaultSampleRate}Hz)` : '';
        option.textContent = `${d.name}${hostApiStr}${srStr}`;
        audioOutputDeviceSelect.appendChild(option);
    }
}

async function updateAudioDeviceList() {
    try {
        const audioResult = await window.electronAPI.getAudioDevices();
        const audioDevices = audioResult.devices || [];
        const currentValue = audioOutputDeviceSelect.value;
        populateAudioDevices(audioDevices);
        if (currentValue && audioOutputDeviceSelect.querySelector(`option[value="${currentValue}"]`)) {
            audioOutputDeviceSelect.value = currentValue;
        }
    } catch (err) {
        console.error('Failed to update audio device list:', err);
    }
}

// ==================== Auto-apply settings ====================

let _saveDebounce = null;

function collectSettings() {
    const deviceModeRadio = document.querySelector('input[name="deviceMode"]:checked');
    const deviceMode = deviceModeRadio ? deviceModeRadio.value : 'smart';
    const inferenceProvider = inferenceProviderSelect ? inferenceProviderSelect.value : 'ortnode';

    // 仅在 manual 模式下从 inferenceDeviceSelect 提取 preferredDeviceId/preferredDeviceType/deviceId。
    // smart/advanced 模式下这些字段保持 undefined，让 settingsIpc.saveSettings 跳过它们，
    // 避免用 null 覆盖之前 manual 模式保存的具体设备 ID（否则切回 manual 时自定义设备会丢失，
    // 且 main.js 启动验证会误弹 "deviceId=null not found" 对话框）。
    let preferredDeviceId;
    let preferredDeviceType;
    if (deviceMode === 'manual') {
        const inferenceValue = inferenceDeviceSelect.value;
        preferredDeviceId = inferenceValue === 'auto' || inferenceValue === 'cpu' || inferenceValue.startsWith('winml:')
            ? null
            : (inferenceValue === 'npu' || inferenceValue === 'webnn-gpu' ? inferenceValue : parseInt(inferenceValue));
        preferredDeviceType = null;
        if (preferredDeviceId !== null) {
            if (preferredDeviceId === 'npu' || preferredDeviceId === 'webnn-gpu') {
                preferredDeviceType = preferredDeviceId;
            } else {
                const selectedOption = inferenceDeviceSelect.options[inferenceDeviceSelect.selectedIndex];
                preferredDeviceType = selectedOption?.dataset?.deviceType || null;
            }
        }
    }

    let modelDeviceMapping = {};
    if (deviceMode === 'advanced') {
        const mappingSelects = modelDeviceMappingDiv.querySelectorAll('.model-mapping-select');
        mappingSelects.forEach(sel => {
            const groupId = sel.dataset.groupId;
            const val = sel.value;
            modelDeviceMapping[groupId] = val === 'auto'
                ? 'auto'
                : (val === 'npu' || val === 'webnn-gpu' ? val : parseInt(val));
        });
    }

    return {
        deviceMode,
        inferenceProvider,
        nativeInferenceBackend: nativeInferenceBackendSelect?.value || 'auto',
        // CPU 后端与 DML 一样必须关掉 WinML 门控；否则界面派生值与设置里的
        // 'cpu' 不一致，worker 仍会尝试 Windows ML vendor EP。
        winmlEnabled: inferenceProvider === 'ortnode'
            && !['dml', 'cpu'].includes(nativeInferenceBackendSelect?.value || 'auto'),
        // 设备下拉的 WinML 选项形如 `winml:<EP>` 或 `winml:<EP>|<gpu|cpu|npu>`。
        // 拆两个字段存：EP 决定候选链起点，device 决定钉在哪类硬件上
        // （空 = 该 EP 暴露的全部设备，等价于旧配置）。
        winmlPreferredEp: inferenceDeviceSelect?.value?.startsWith('winml:')
            ? inferenceDeviceSelect.value.slice(6).split('|')[0]
            : '',
        winmlPreferredDevice: inferenceDeviceSelect?.value?.startsWith('winml:')
            ? (inferenceDeviceSelect.value.slice(6).split('|')[1] || '')
            : '',
        preferredDeviceId,
        preferredDeviceType,
        modelDeviceMapping,
        deviceId: preferredDeviceId,
        previewDiffSteps: parseInt(previewDiffStepsSlider.value),
        previewCfgStrength: parseFloat(previewCfgStrengthSlider.value),
        previewCfgRescale: parseFloat(previewCfgRescaleSlider.value),
        previewSampler: previewSamplerSelect ? previewSamplerSelect.value : 'euler',
        previewCfgScheduleMode: previewCfgScheduleModeSelect ? previewCfgScheduleModeSelect.value : 'constant',
        previewCfgStrengthStart: previewCfgStrengthStartInput ? (() => {
            const v = parseFloat(previewCfgStrengthStartInput.value);
            return Number.isFinite(v) ? Math.max(0, Math.min(10, v)) : null;
        })() : null,
        previewCfgScheduleKeyframes: previewCfgScheduleKeyframesInput ? parseKeyframes(previewCfgScheduleKeyframesInput.value) : null,
        previewDynamicThresholdEnabled: previewDynamicThresholdEnabledCheckbox ? previewDynamicThresholdEnabledCheckbox.checked : false,
        previewDynamicThresholdPercentile: previewDynamicThresholdPercentileSlider ? parseFloat(previewDynamicThresholdPercentileSlider.value) : 0.995,
        previewDiffStepChunkEnabled: previewDiffStepChunkEnabledCheckbox ? previewDiffStepChunkEnabledCheckbox.checked : true,
        previewDiffStepChunkFrames: previewDiffStepChunkFramesSlider ? parseInt(previewDiffStepChunkFramesSlider.value) : 500,
        previewDiffStepOverlapFrames: previewDiffStepOverlapFramesSlider ? parseInt(previewDiffStepOverlapFramesSlider.value) : 50,
        autoRealtimeInference: autoRealtimeInferenceCheckbox ? autoRealtimeInferenceCheckbox.checked : false,
        exportDiffSteps: parseInt(exportDiffStepsSlider.value),
        exportCfgStrength: parseFloat(exportCfgStrengthSlider.value),
        exportCfgRescale: parseFloat(exportCfgRescaleSlider.value),
        exportSampler: exportSamplerSelect ? exportSamplerSelect.value : 'euler',
        exportCfgScheduleMode: exportCfgScheduleModeSelect ? exportCfgScheduleModeSelect.value : 'constant',
        exportCfgStrengthStart: exportCfgStrengthStartInput ? (() => {
            const v = parseFloat(exportCfgStrengthStartInput.value);
            return Number.isFinite(v) ? Math.max(0, Math.min(10, v)) : null;
        })() : null,
        exportCfgScheduleKeyframes: exportCfgScheduleKeyframesInput ? parseKeyframes(exportCfgScheduleKeyframesInput.value) : null,
        exportDynamicThresholdEnabled: exportDynamicThresholdEnabledCheckbox ? exportDynamicThresholdEnabledCheckbox.checked : false,
        exportDynamicThresholdPercentile: exportDynamicThresholdPercentileSlider ? parseFloat(exportDynamicThresholdPercentileSlider.value) : 0.995,
        audioOutputMode: audioOutputModeSelect.value,
        audioOutputDevice: parseInt(audioOutputDeviceSelect.value),
        audioSampleRate: parseInt(audioSampleRateSelect.value),
        audioBitDepth: audioBitDepthSelect.value,
        audioBufferSize: parseInt(audioBufferSizeSelect.value),
        audioVolume: parseInt(audioVolumeSlider.value) / 100,
        locale: languageSelect.value,
        modelPrecision: modelPrecisionSelect.value,
        midiExtractTool: midiExtractToolSelect.value,
        fcpeThreshold: fcpeThresholdSelect ? fcpeThresholdSelect.value : 'mid',
        fcpeSmoothing: fcpeSmoothingSelect ? fcpeSmoothingSelect.value : 'medium',
        fcpeQuantization: fcpeQuantizationSelect ? fcpeQuantizationSelect.value : 'strict',
        fcpeF0Min: fcpeF0MinInput ? Number(fcpeF0MinInput.value) || 80 : 80,
        fcpeF0Max: fcpeF0MaxInput ? Number(fcpeF0MaxInput.value) || 880 : 880,
        fcpeF0RangeAuto: fcpeF0RangeAutoCheckbox ? fcpeF0RangeAutoCheckbox.checked : true,
        fcpeMinNoteDuration: fcpeMinNoteDurationInput ? Number(fcpeMinNoteDurationInput.value) || 0.05 : 0.05,
        fcpeAutoBpm: false,
        fcpeBpm: 120,
        fcpeNormalize: fcpeNormalizeCheckbox ? fcpeNormalizeCheckbox.checked : true,
        vocoderType: vocoderTypeSelect.value,
        sifiganPrecision: sifiganPrecisionSelect.value === 'fp16' ? 'fp16' : 'fp32',
        japaneseVocalization: (() => {
            const r = document.querySelector('input[name="japaneseVocalization"]:checked');
            return r ? r.value : 'hybrid';
        })(),
        vocoderChunkMode: (() => {
            const r = document.querySelector('input[name="vocoderChunkMode"]:checked');
            return r ? r.value : 'smart';
        })(),
        ...(_qdriftTouched.preview && _qdriftSupportedPrecision(modelPrecisionSelect.value)
            ? { previewEnableQDrift: _qdriftPref.preview[modelPrecisionSelect.value] } : {}),
        ...(_qdriftTouched.export && _qdriftSupportedPrecision(modelPrecisionSelect.value)
            ? { exportEnableQDrift: _qdriftPref.export[modelPrecisionSelect.value] } : {}),
        vocoderChunkFrames: parseInt(vocoderChunkFramesSlider.value),
        vocoderOverlapFrames: vocoderOverlapFramesSlider ? parseInt(vocoderOverlapFramesSlider.value) : 32,
        enableLoudnormFinal: enableLoudnormFinalCheckbox ? enableLoudnormFinalCheckbox.checked : true,
        enableAntiAliasing: enableAntiAliasingCheckbox ? enableAntiAliasingCheckbox.checked : false,
        enableSDEditRepair: enableSDEditRepairCheckbox ? enableSDEditRepairCheckbox.checked : false,
        fixedNoiseSeedEnabled: fixedNoiseSeedEnabledCheckbox ? fixedNoiseSeedEnabledCheckbox.checked : false,
        fixedNoiseSeed: fixedNoiseSeedInput
            ? Math.max(0, Math.min(0xFFFFFFFF, Math.floor(Number(fixedNoiseSeedInput.value) || 0)))
            : 1234,
        diagnosticMode: diagnosticModeCheckbox ? diagnosticModeCheckbox.checked : false,
        pluginFileAssociations: pluginFileAssociationsCheckbox ? pluginFileAssociationsCheckbox.checked : false,
        releaseDmlVramAfterSynthesis: releaseDmlVramAfterSynthesisCheckbox ? releaseDmlVramAfterSynthesisCheckbox.checked : false,
        releaseDiffStepBeforeVocoder: releaseDiffStepBeforeVocoderCheckbox ? releaseDiffStepBeforeVocoderCheckbox.checked : false,
        // ORT 高级设置
        ortEnableMemPattern: ortEnableMemPatternCheckbox ? ortEnableMemPatternCheckbox.checked : true,
        ortEnableCpuMemArena: ortEnableCpuMemArenaCheckbox ? ortEnableCpuMemArenaCheckbox.checked : true,

        ortGraphOptLevel: ortGraphOptLevelSelect ? ortGraphOptLevelSelect.value : 'all',
        ortExecutionMode: ortExecutionModeSelect ? ortExecutionModeSelect.value : 'sequential',
        ortForceMemPatternOnDml: ortForceMemPatternOnDmlCheckbox ? ortForceMemPatternOnDmlCheckbox.checked : false,
        ortIntraOpNumThreads: ortIntraOpNumThreadsSlider ? parseInt(ortIntraOpNumThreadsSlider.value) : 0,
        ortInterOpNumThreads: ortInterOpNumThreadsSlider ? parseInt(ortInterOpNumThreadsSlider.value) : 0,
        ortLogSeverityLevel: ortLogSeverityLevelSelect ? ortLogSeverityLevelSelect.value : 'warning',
        updateChannel: updateChannelSelect ? updateChannelSelect.value : 'release',
        autoCheckUpdates: autoCheckUpdatesCheckbox ? autoCheckUpdatesCheckbox.checked : true,
    };
}

async function applySettings(options = {}) {
    const settings = collectSettings();
    try {
        const result = await window.electronAPI.saveSettings(settings);
        if (result?.success === false) throw new Error(result.error || t('settings.inferenceSaveFailed'));
        if (options.reloadLocale) {
            setLocale(settings.locale);
            // Locale change needs main window reload to apply UI language
            if (window.electronAPI?.reloadMainWindow) {
                window.electronAPI.reloadMainWindow().catch(() => {});
            }
        }
        // Other settings (device, audio, diffusion) are saved and take effect on next synthesis / app restart
        // No main window reload needed — avoids losing user's work
    } catch (err) {
        console.error('Failed to apply settings:', err);
        // 保存失败也要显式告知，不能只留在 console（API 模式下尤其容易造成
        // "界面选了 API、实际仍是本机推理"的静默不一致）。
        if (inferenceProviderSelect?.value === 'api') {
            setApiStatus(`${t('settings.apiProviderSaveFailed')}${err?.message || String(err)}`, 'error');
        } else if (isFCSingerProvider(inferenceProviderSelect?.value) && inferenceProviderHint) {
            inferenceProviderHint.textContent = `${t('settings.inferenceSaveFailed')} ${err.message}`;
        }
    }
}

function applySettingsDebounced() {
    if (_saveDebounce) clearTimeout(_saveDebounce);
    _saveDebounce = setTimeout(() => applySettings(), 300);
}

// Inference provider select
if (inferenceProviderSelect) {
    inferenceProviderSelect.addEventListener('change', async () => {
        const provider = inferenceProviderSelect.value;
        updateInferenceProviderHint(provider);
        updateNativeBackendUI(provider, nativeInferenceBackendSelect?.value || 'auto');
        updateProviderVisibility(provider);
        await applySettings();
        // 切到 API 时刷新 Provider 列表（含密钥是否已设置），本机硬件枚举无需执行。
        if (provider === 'api') await loadApiProviders({ selectActive: true });
        else if (provider !== 'api') await loadDevices();
    });
}

if (nativeInferenceBackendSelect) {
    nativeInferenceBackendSelect.addEventListener('change', async () => {
        updateNativeBackendUI(inferenceProviderSelect?.value || 'ortnode', nativeInferenceBackendSelect.value);
        await applySettings();
        await loadDevices();
    });
}

// Device mode radio buttons
deviceModeRadios.forEach(radio => {
    radio.addEventListener('change', () => {
        updateDeviceModeUI(radio.value);
        applySettings();
        updateCurrentHardwareDisplay(null, cachedDevices, collectSettings());
    });
});

// Device select
inferenceDeviceSelect.addEventListener('change', () => {
    applySettings();
    updateCurrentHardwareDisplay(null, cachedDevices, collectSettings());
});

// Model mapping selects (advanced mode)
if (modelDeviceMappingDiv) {
    modelDeviceMappingDiv.addEventListener('change', (e) => {
        if (e.target.classList.contains('model-mapping-select')) {
            applySettings();
        }
    });
}

// Audio controls
audioOutputModeSelect.addEventListener('change', () => {
    const isExclusive = audioOutputModeSelect.value === 'exclusive';
    exclusiveInfoDiv.classList.toggle('hidden', !isExclusive);
    audioBitDepthSelect.disabled = !isExclusive;
    updateAudioDeviceList();
    applySettings();
});
audioOutputDeviceSelect.addEventListener('change', () => applySettings());
audioSampleRateSelect.addEventListener('change', () => applySettings());
audioBitDepthSelect.addEventListener('change', () => applySettings());
audioBufferSizeSelect.addEventListener('change', () => applySettings());
audioVolumeSlider.addEventListener('input', () => {
    volumeValueSpan.textContent = audioVolumeSlider.value + '%';
    applySettingsDebounced();
});

// Diffusion sliders
previewDiffStepsSlider.addEventListener('input', () => {
    previewDiffStepsValue.textContent = previewDiffStepsSlider.value;
    applySettingsDebounced();
});
previewCfgStrengthSlider.addEventListener('input', () => {
    previewCfgStrengthValue.textContent = parseFloat(previewCfgStrengthSlider.value).toFixed(1);
    applySettingsDebounced();
});
previewCfgRescaleSlider.addEventListener('input', () => {
    previewCfgRescaleValue.textContent = parseFloat(previewCfgRescaleSlider.value).toFixed(2);
    applySettingsDebounced();
});
// diffStep 分块推理设置
if (previewDiffStepChunkEnabledCheckbox) {
    previewDiffStepChunkEnabledCheckbox.addEventListener('change', () => {
        if (previewDiffStepChunkGroup) previewDiffStepChunkGroup.classList.toggle('hidden', !previewDiffStepChunkEnabledCheckbox.checked);
        applySettings();
    });
}
if (autoRealtimeInferenceCheckbox) {
    autoRealtimeInferenceCheckbox.addEventListener('change', () => applySettings());
}
if (previewDiffStepChunkFramesSlider) {
    previewDiffStepChunkFramesSlider.addEventListener('input', () => {
        previewDiffStepChunkFramesValue.textContent = previewDiffStepChunkFramesSlider.value;
        applySettingsDebounced();
    });
}
if (previewDiffStepOverlapFramesSlider) {
    previewDiffStepOverlapFramesSlider.addEventListener('input', () => {
        previewDiffStepOverlapFramesValue.textContent = previewDiffStepOverlapFramesSlider.value;
        applySettingsDebounced();
    });
}
exportDiffStepsSlider.addEventListener('input', () => {
    exportDiffStepsValue.textContent = exportDiffStepsSlider.value;
    applySettingsDebounced();
});
exportCfgStrengthSlider.addEventListener('input', () => {
    exportCfgStrengthValue.textContent = parseFloat(exportCfgStrengthSlider.value).toFixed(1);
    applySettingsDebounced();
});
exportCfgRescaleSlider.addEventListener('input', () => {
    exportCfgRescaleValue.textContent = parseFloat(exportCfgRescaleSlider.value).toFixed(2);
    applySettingsDebounced();
});

// CFG schedule (preview)
if (previewCfgScheduleModeSelect) {
    previewCfgScheduleModeSelect.addEventListener('change', () => {
        updateCfgScheduleVisibility('preview', previewCfgScheduleModeSelect.value);
        applySettings();
    });
}
if (previewCfgStrengthStartInput) {
    previewCfgStrengthStartInput.addEventListener('input', () => applySettingsDebounced());
}
if (previewCfgScheduleKeyframesInput) {
    previewCfgScheduleKeyframesInput.addEventListener('input', () => applySettingsDebounced());
}

// Dynamic threshold (preview)
if (previewDynamicThresholdEnabledCheckbox) {
    previewDynamicThresholdEnabledCheckbox.addEventListener('change', () => {
        updateDynamicThresholdVisibility('preview');
        applySettings();
    });
}
if (previewDynamicThresholdPercentileSlider) {
    previewDynamicThresholdPercentileSlider.addEventListener('input', () => {
        if (previewDynamicThresholdPercentileValue) {
            previewDynamicThresholdPercentileValue.textContent = parseFloat(previewDynamicThresholdPercentileSlider.value).toFixed(3);
        }
        applySettingsDebounced();
    });
}

// CFG schedule (export)
if (exportCfgScheduleModeSelect) {
    exportCfgScheduleModeSelect.addEventListener('change', () => {
        updateCfgScheduleVisibility('export', exportCfgScheduleModeSelect.value);
        applySettings();
    });
}
if (exportCfgStrengthStartInput) {
    exportCfgStrengthStartInput.addEventListener('input', () => applySettingsDebounced());
}
if (exportCfgScheduleKeyframesInput) {
    exportCfgScheduleKeyframesInput.addEventListener('input', () => applySettingsDebounced());
}

// Dynamic threshold (export)
if (exportDynamicThresholdEnabledCheckbox) {
    exportDynamicThresholdEnabledCheckbox.addEventListener('change', () => {
        updateDynamicThresholdVisibility('export');
        applySettings();
    });
}
if (exportDynamicThresholdPercentileSlider) {
    exportDynamicThresholdPercentileSlider.addEventListener('input', () => {
        if (exportDynamicThresholdPercentileValue) {
            exportDynamicThresholdPercentileValue.textContent = parseFloat(exportDynamicThresholdPercentileSlider.value).toFixed(3);
        }
        applySettingsDebounced();
    });
}

// Post-processing
if (vocoderOverlapFramesSlider) {
    vocoderOverlapFramesSlider.addEventListener('input', () => {
        if (vocoderOverlapFramesValue) vocoderOverlapFramesValue.textContent = vocoderOverlapFramesSlider.value;
        applySettingsDebounced();
    });
}
if (enableLoudnormFinalCheckbox) {
    enableLoudnormFinalCheckbox.addEventListener('change', () => applySettings());
}
if (enableAntiAliasingCheckbox) {
    enableAntiAliasingCheckbox.addEventListener('change', () => applySettings());
}
if (enableSDEditRepairCheckbox) {
    enableSDEditRepairCheckbox.addEventListener('change', () => applySettings());
}
if (fixedNoiseSeedEnabledCheckbox) {
    fixedNoiseSeedEnabledCheckbox.addEventListener('change', () => {
        updateFixedNoiseSeedVisibility();
        applySettings();
    });
}
if (fixedNoiseSeedInput) {
    fixedNoiseSeedInput.addEventListener('change', () => applySettingsDebounced());
}

function updateFixedNoiseSeedVisibility() {
    if (fixedNoiseSeedValueGroup) {
        fixedNoiseSeedValueGroup.classList.toggle('hidden', !(fixedNoiseSeedEnabledCheckbox && fixedNoiseSeedEnabledCheckbox.checked));
    }
}
if (diagnosticModeCheckbox) {
    diagnosticModeCheckbox.addEventListener('change', () => applySettings());
}

// Language, precision, MIDI tool
languageSelect.addEventListener('change', () => applySettings({ reloadLocale: true }));
modelPrecisionSelect.addEventListener('change', async () => {
    await applySettings(); // 等待保存 + pipeline 重置完成再刷新硬件显示
    // pipeline 已被重置，刷新"当前运行硬件"显示让用户确认精度切换生效
    updateCurrentHardwareDisplay(null, cachedDevices, collectSettings());
    // 刷新对照表（精度变化导致常驻权重不同，预算与分片数会变化）
    loadVocoderChunkFramesTable();
    // 刷新智能分配结果信息框（精度变化也会影响 smartFrames）
    _vocoderChunkInfoLoaded = false;
    loadVocoderChunkFramesInfo();
    // Check if models exist for the new precision, auto-open download if not
    try {
        const modelStatus = await window.electronAPI.checkModels();
        const prec = modelPrecisionSelect.value;
        const status = modelStatus[prec];
        updateModelStatusDisplay(modelStatus);
        if (status && !status.ready) {
            await window.electronAPI.modelDownloadOpen(prec);
        }
    } catch (_) {}
    // 精度切换后刷新模型状态总览区（不同精度对应不同主模型/JP 模型版本）
    refreshModelOverview().catch(() => {});
});
vocoderTypeSelect.addEventListener('change', () => {
    if (vocoderTypeSelect.value === 'sifigan') {
        const sifiganOption = vocoderTypeSelect.querySelector('option[value="sifigan"]');
        if (sifiganOption && sifiganOption.disabled) {
            // 选项被禁用时不应被选中（浏览器正常情况下无法选中），此处做保护性回退
            vocoderTypeSelect.value = 'default';
            if (vocoderTypeHint) {
                vocoderTypeHint.textContent = 'SiFiGAN 不可用，已回退到默认 Vocoder';
            }
            updateSifiganPrecisionVisibility('default');
            return;
        }
    }
    updateSifiganPrecisionVisibility(vocoderTypeSelect.value);
    applySettings();
    // 刷新对照表（vocoder 类型变化导致常驻权重表与分档表都不同）
    loadVocoderChunkFramesTable();
    // 刷新智能分配结果信息框
    _vocoderChunkInfoLoaded = false;
    loadVocoderChunkFramesInfo();
});
sifiganPrecisionSelect.addEventListener('change', () => {
    applySettings();
    // SiFiGAN 精度变化也会影响常驻权重（fp32 vs fp16），刷新对照表
    loadVocoderChunkFramesTable();
    _vocoderChunkInfoLoaded = false;
    loadVocoderChunkFramesInfo();
});

// Japanese vocalization mode (en-phonemes / jp-lora)
japaneseVocalizationRadios.forEach(radio => {
    radio.addEventListener('change', () => {
        applySettings();
    });
});

// Vocoder chunk mode (smart/manual) and manual frames slider
vocoderChunkModeRadios.forEach(radio => {
    radio.addEventListener('change', () => {
        updateVocoderChunkModeUI(radio.value);
        applySettings();
    });
});
vocoderChunkFramesSlider.addEventListener('input', () => {
    // 强制对齐到 8 的倍数（与 VOCODER_OVERLAP_FRAMES 兼容）
    let v = parseInt(vocoderChunkFramesSlider.value);
    if (!Number.isFinite(v)) v = 1024;
    v = Math.round(v / 8) * 8;
    if (v != vocoderChunkFramesSlider.value) {
        vocoderChunkFramesSlider.value = v;
    }
    vocoderChunkFramesValue.textContent = v;
    applySettingsDebounced();
});

if (releaseDmlVramAfterSynthesisCheckbox) {
    releaseDmlVramAfterSynthesisCheckbox.addEventListener('change', () => applySettings());
}

if (releaseDiffStepBeforeVocoderCheckbox) {
    releaseDiffStepBeforeVocoderCheckbox.addEventListener('change', () => applySettings());
}

// ORT advanced settings — 修改后需要重置 pipeline（RESET_TRIGGER_KEYS 已在 main 端处理）
if (ortEnableMemPatternCheckbox) {
    ortEnableMemPatternCheckbox.addEventListener('change', () => applySettings());
}
if (ortEnableCpuMemArenaCheckbox) {
    ortEnableCpuMemArenaCheckbox.addEventListener('change', () => applySettings());
}
if (ortGraphOptLevelSelect) {
    ortGraphOptLevelSelect.addEventListener('change', () => applySettings());
}
if (ortExecutionModeSelect) {
    ortExecutionModeSelect.addEventListener('change', () => applySettings());
}
if (ortForceMemPatternOnDmlCheckbox) {
    ortForceMemPatternOnDmlCheckbox.addEventListener('change', () => applySettings());
}
if (ortIntraOpNumThreadsSlider) {
    ortIntraOpNumThreadsSlider.addEventListener('input', () => {
        ortIntraOpNumThreadsValue.textContent = ortIntraOpNumThreadsSlider.value;
        applySettingsDebounced();
    });
}
if (ortInterOpNumThreadsSlider) {
    ortInterOpNumThreadsSlider.addEventListener('input', () => {
        ortInterOpNumThreadsValue.textContent = ortInterOpNumThreadsSlider.value;
        applySettingsDebounced();
    });
}
if (ortLogSeverityLevelSelect) {
    ortLogSeverityLevelSelect.addEventListener('change', () => applySettings());
}

if (clearInferenceCacheBtn) {
    clearInferenceCacheBtn.addEventListener('click', async () => {
        clearInferenceCacheBtn.disabled = true;
        try {
            const result = await window.electronAPI.clearInferenceCaches();
            const trtCount = result && typeof result.trtEngines === 'number' ? result.trtEngines : 0;
            showToast(t('settings.clearInferenceCacheDone', { count: trtCount }), 'success');
        } catch (err) {
            showToast(t('settings.clearInferenceCacheFailed', { error: (err && err.message) || String(err) }), 'error');
        } finally {
            clearInferenceCacheBtn.disabled = false;
        }
    });
}

midiExtractToolSelect.addEventListener('change', () => {
    updateFcpeParamsVisibility(midiExtractToolSelect.value);
    applySettings();
});
if (fcpeThresholdSelect) fcpeThresholdSelect.addEventListener('change', () => applySettings());
if (fcpeSmoothingSelect) fcpeSmoothingSelect.addEventListener('change', () => applySettings());
if (fcpeQuantizationSelect) fcpeQuantizationSelect.addEventListener('change', () => applySettings());
if (fcpeF0RangeAutoCheckbox) fcpeF0RangeAutoCheckbox.addEventListener('change', () => applySettings());
if (fcpeF0MinInput) fcpeF0MinInput.addEventListener('change', () => applySettings());
if (fcpeF0MaxInput) fcpeF0MaxInput.addEventListener('change', () => applySettings());
if (fcpeMinNoteDurationInput) fcpeMinNoteDurationInput.addEventListener('change', () => applySettings());
if (fcpeNormalizeCheckbox) fcpeNormalizeCheckbox.addEventListener('change', () => applySettings());

async function _openModelDownloadWindow() {
    const precision = modelPrecisionSelect.value;
    try {
        await window.electronAPI.modelDownloadOpen(precision);
    } catch (err) {
        console.error('Failed to open model download:', err);
    }
}

openModelDownloadBtn.addEventListener('click', _openModelDownloadWindow);

// 顶部"打开模型下载"按钮：与底部按钮行为一致
if (openModelDownloadBtnTop) {
    openModelDownloadBtnTop.addEventListener('click', _openModelDownloadWindow);
}

// 监听模型下载窗口关闭事件：用户可能在下载窗口中下载/更新了模型，
// 关闭后刷新总览区，让设置页面状态与实际文件状态保持同步。
if (window.electronAPI?.onModelDownloadWindowClosed) {
    window.electronAPI.onModelDownloadWindowClosed(() => {
        refreshModelOverview().catch(() => {});
        // 同时刷新模型状态列表（按精度列出各精度文件就绪情况）
        if (window.electronAPI?.checkModels) {
            window.electronAPI.checkModels().then(modelStatus => {
                updateModelStatusDisplay(modelStatus);
            }).catch(() => {});
        }
        // 重新检测 SiFiGAN 文件状态（可能刚下载完）
        checkSifiganVocoderFiles().then(updateVocoderTypeUI).catch(() => {});
    });
}

// ==================== Update section ====================

if (updateChannelSelect) {
    updateChannelSelect.addEventListener('change', () => applySettings());
}
if (autoCheckUpdatesCheckbox) {
    autoCheckUpdatesCheckbox.addEventListener('change', () => applySettings());
}

if (checkUpdateBtn) {
    checkUpdateBtn.addEventListener('click', async () => {
        const api = window.electronAPI && window.electronAPI.updateAPI;
        if (!api || typeof api.checkNow !== 'function') return;
        const originalText = checkUpdateBtn.textContent;
        checkUpdateBtn.disabled = true;
        checkUpdateBtn.textContent = t('update.checking');
        if (updateCheckStatus) updateCheckStatus.textContent = '';
        try {
            const result = await api.checkNow();
            renderUpdateResult(result);
        } catch (err) {
            console.error('[Update] checkNow failed:', err);
            if (updateResultBox) {
                updateResultBox.textContent = t('update.networkError');
            }
            if (updateResultGroup) updateResultGroup.classList.remove('hidden');
        } finally {
            checkUpdateBtn.disabled = false;
            checkUpdateBtn.textContent = originalText || t('update.checkNow');
        }
    });
}

function renderUpdateResult(result) {
    if (!updateResultBox || !updateResultGroup) return;
    if (!result) {
        updateResultBox.textContent = t('update.networkError');
        updateResultGroup.classList.remove('hidden');
        return;
    }
    const app = result.app || {};
    const lines = [];
    if (app.error) {
        lines.push(app.error === 'rate_limited' ? t('update.rateLimited') : t('update.networkError'));
    }
    lines.push(`${t('update.currentVersion')}: ${app.currentVersion || '-'}`);
    lines.push(`${t('update.latestVersion')}: ${app.latestVersion || '-'}`);
    if (app.error) {
        // status line already pushed
    } else if (app.updateAvailable) {
        lines.push(t('update.updateAvailable'));
    } else {
        lines.push(t('update.upToDate'));
    }
    updateResultBox.innerHTML = lines.map(l => `<div>${l}</div>`).join('');
    updateResultGroup.classList.remove('hidden');
}

async function initUpdateSection() {
    const api = window.electronAPI && window.electronAPI.updateAPI;
    if (!api || typeof api.getStatus !== 'function') return;
    let status;
    try {
        status = await api.getStatus();
    } catch (err) {
        console.error('[Update] getStatus failed:', err);
        return;
    }
    if (!status) return;
    if (status.updateChannel && updateChannelSelect) {
        const v = status.updateChannel === 'nightly' ? 'nightly' : 'release';
        updateChannelSelect.value = v;
    }
    if (typeof status.autoCheckUpdates === 'boolean' && autoCheckUpdatesCheckbox) {
        autoCheckUpdatesCheckbox.checked = status.autoCheckUpdates;
    }
    if (status.dontRemindAppUpdates === true && reEnableReminderGroup) {
        reEnableReminderGroup.classList.remove('hidden');
    }
    if (status.lastUpdateCheckTime && updateCheckStatus) {
        const d = new Date(status.lastUpdateCheckTime);
        updateCheckStatus.textContent = `${t('update.lastCheck')}: ${d.toLocaleString()}`;
    }
}

if (reEnableReminderBtn) {
    reEnableReminderBtn.addEventListener('click', async () => {
        try {
            const current = await window.electronAPI.getSettings();
            current.dontRemindAppUpdates = false;
            current.skippedAppVersion = null;
            await window.electronAPI.saveSettings(current);
        } catch (err) {
            console.error('[Update] re-enable reminder failed:', err);
        }
        if (reEnableReminderGroup) reEnableReminderGroup.classList.add('hidden');
    });
}

initUpdateSection().catch(() => {});

// 版本号的唯一真源是 package.json 的 version（git tag 经 scripts/check-version.js
// 守卫对齐，打包时由 scripts/generate-build-info.js 写入 src/build-info.json）；
// 这里经 app:getVersion（= app.getVersion()）读取。取不到时不要写死 'v1.0.0'，
// 那会引入第三套来源；保留 HTML 里的 'v-' 占位即可。
(async () => {
    try {
        const version = await window.electronAPI.getAppVersion();
        if (version) document.getElementById('settings-version').textContent = `v${version}`;
    } catch (err) {
        console.warn('[Settings] Failed to read app version:', err && err.message ? err.message : err);
    }
})();

// Load devices and check SiFiGAN vocoder availability in parallel.
// Previously checkSifiganVocoderFiles was gated behind loadDevices() via
// .finally(), which meant the SiFiGAN dropdown stayed at "未下载" until the
// (slow) hardware/device enumeration finished. Running them independently
// makes the SiFiGAN detection appear instantly.
loadDevices().catch(() => {});
checkSifiganVocoderFiles().then(updateVocoderTypeUI).catch(() => {});

// 立即加载显存对照表（不依赖 GPU 检测完成，因为对照表是按显存档位预算计算的）
loadVocoderChunkFramesTable();

// Load vocoder chunk frames info (smart allocation result).
// GPU detection runs asynchronously after did-finish-load, so retry
// until gpuPhase === 'full' (max 30s).
(async () => {
    const deadline = Date.now() + 30000;
    // 交互性：这段轮询最长 30 秒，此前界面上全程没有任何反馈 —— 用户看到的是
    // 一片空白（或上一次的旧文案），只能干等。先给一个明确的"正在检测"，
    // 超时也要说清楚发生了什么，而不是悄悄放弃。
    if (vocoderChunkSmartText) {
        vocoderChunkSmartText.textContent = t('settings.vocoderChunkDetecting');
    }
    while (Date.now() < deadline) {
        await loadVocoderChunkFramesInfo();
        if (_vocoderChunkInfoLoaded) break;
        await new Promise(r => setTimeout(r, 2000));
    }
    if (!_vocoderChunkInfoLoaded && vocoderChunkSmartText) {
        vocoderChunkSmartText.textContent = t('settings.vocoderChunkDetectTimeout');
    }
})();

// Check model availability on load
if (window.electronAPI?.checkModels) {
    window.electronAPI.checkModels().then(modelStatus => {
        updateModelStatusDisplay(modelStatus);
    }).catch(() => {});
}

// 初始加载模型状态总览区（主模型/JP/SiFiGAN 安装与版本状态）
// 等 i18n 初始化完成后再调用，确保状态文字正确翻译。
initI18n().then(() => {
    refreshModelOverview().catch(() => {});
}).catch(() => {
    refreshModelOverview().catch(() => {});
});

initI18n().then(() => {
  applyLocale();
  document.documentElement.lang = getLocale();
  hydrateIcons(document);
  // API Provider 管理：等文案就绪后再绑定与加载，保证状态/占位符已本地化。
  initApiProviderEvents();
  loadApiProviders({ selectActive: true });
  // 滑杆数值可编辑 / 长说明折叠。必须放在 applyLocale 之后：折叠与否取决于
  // 当前语言下的实际文本长度（中文通常比英文短一行）。
  installSettingsUiPolish();
});

// Apply saved theme
initWindowTheme();

// ============================================================================
// Theme management
// ============================================================================
const themeSelect = document.getElementById('themeSelect');
const themeEditBtn = document.getElementById('themeEditBtn');
const themeImportBtn = document.getElementById('themeImportBtn');
const themeExportBtn = document.getElementById('themeExportBtn');
const themeDeleteBtn = document.getElementById('themeDeleteBtn');
const themeResetBtn = document.getElementById('themeResetBtn');

const themeEditorModal = document.getElementById('themeEditorModal');
const themeEditorBody = document.getElementById('themeEditorBody');
const themeEditorUndoBtn = document.getElementById('themeEditorUndoBtn');
const themeEditorRedoBtn = document.getElementById('themeEditorRedoBtn');
const themeEditorResetAllBtn = document.getElementById('themeEditorResetAllBtn');
const themeEditorSaveAsBtn = document.getElementById('themeEditorSaveAsBtn');
const themeEditorCloseBtn = document.getElementById('themeEditorCloseBtn');

const themeSaveAsModal = document.getElementById('themeSaveAsModal');
const themeSaveAsIdInput = document.getElementById('themeSaveAsId');
const themeSaveAsIdError = document.getElementById('themeSaveAsIdError');
const themeSaveAsNameInput = document.getElementById('themeSaveAsName');
const themeSaveAsCancelBtn = document.getElementById('themeSaveAsCancelBtn');
const themeSaveAsConfirmBtn = document.getElementById('themeSaveAsConfirmBtn');

const themeToast = document.getElementById('themeToast');

let themeList = [];
let editorActive = false;
let toastTimer = null;

function getThemeDisplayName(meta) {
    if (!meta) return '';
    const key = `settings.theme.names.${meta.id}`;
    const localized = t(key);
    return localized !== key ? localized : (meta.name || meta.id);
}

function showToast(message, kind = 'info') {
    if (!themeToast) return;
    themeToast.textContent = message;
    themeToast.className = `theme-toast theme-toast-${kind}`;
    themeToast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        themeToast.hidden = true;
    }, 3000);
}

function isValidThemeId(id) {
    return typeof id === 'string' && /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id);
}

function buildThemeList() {
    themeList = (window.electronAPI?.themeAPI?.list
        ? []
        : BUILTIN_THEMES.map(t => ({ ...t, source: 'builtin' })));
    // Prefer runtime themeManager registry; fall back to builtins
    try {
        const live = themeManager.list();
        if (live && live.length) themeList = live;
    } catch (_) { /* keep fallback */ }
}

function populateThemeSelect() {
    if (!themeSelect) return;
    const builtinGroup = document.createElement('optgroup');
    builtinGroup.label = t('settings.theme.builtinGroup');
    const userGroup = document.createElement('optgroup');
    userGroup.label = t('settings.theme.userGroup');

    let hasBuiltin = false;
    let hasUser = false;
    for (const meta of themeList) {
        const opt = document.createElement('option');
        opt.value = meta.id;
        opt.textContent = getThemeDisplayName(meta);
        if (meta.source === 'builtin') {
            builtinGroup.appendChild(opt);
            hasBuiltin = true;
        } else {
            userGroup.appendChild(opt);
            hasUser = true;
        }
    }
    themeSelect.replaceChildren();
    if (hasBuiltin) themeSelect.appendChild(builtinGroup);
    if (hasUser) themeSelect.appendChild(userGroup);

    const current = (window.electronAPI?.themeAPI?.current
        ? null
        : (themeManager.current()?.themeId || null));
    if (current) themeSelect.value = current;
}

async function applyThemeViaAPI(themeId) {
    if (window.electronAPI?.themeAPI?.apply) {
        try {
            await window.electronAPI.themeAPI.apply(themeId, { scope: 'global' });
        } catch (e) {
            console.error('Failed to apply theme:', e);
        }
    } else if (themeId && themeManager.get(themeId)) {
        try {
            themeManager.activate(themeId);
        } catch (e) {
            console.error('Failed to apply theme:', e);
        }
    }
}

async function refreshThemeList() {
    if (window.electronAPI?.themeAPI?.list) {
        try {
            themeList = await window.electronAPI.themeAPI.list();
        } catch (e) {
            console.error('Failed to list themes:', e);
            themeList = BUILTIN_THEMES.map(t => ({ ...t, source: 'builtin' }));
        }
    } else {
        buildThemeList();
    }
    populateThemeSelect();
}

if (themeSelect) {
    themeSelect.addEventListener('change', async (e) => {
        const id = e.target.value;
        if (!id) return;
        await applyThemeViaAPI(id);
        const meta = themeList.find(m => m.id === id);
        showToast(t('settings.theme.selectLabel') + ': ' + getThemeDisplayName(meta), 'info');
    });
}

if (themeResetBtn) {
    themeResetBtn.addEventListener('click', async () => {
        const defaultMeta = themeList.find(m => m.id === 'dark-aurora') || { id: 'dark-aurora', name: 'Aurora Dark' };
        if (!confirm(t('settings.theme.confirmReset', { defaultTheme: getThemeDisplayName(defaultMeta) }))) return;
        if (window.electronAPI?.themeAPI?.reset) {
            try {
                await window.electronAPI.themeAPI.reset();
            } catch (e) {
                console.error('Failed to reset theme:', e);
            }
        } else {
            try {
                themeManager.activate('dark-aurora');
            } catch (_) { /* ignore */ }
        }
        await refreshThemeList();
        showToast(t('settings.theme.reset'), 'info');
    });
}

if (themeImportBtn) {
    themeImportBtn.addEventListener('click', async () => {
        if (!window.electronAPI?.themeAPI?.import) {
            showToast(t('settings.theme.importFailed', { error: 'IPC not available' }), 'error');
            return;
        }
        try {
            const result = await window.electronAPI.themeAPI.import();
            if (!result || !result.ok) {
                showToast(t('settings.theme.importFailed', { error: (result && result.error) || 'unknown' }), 'error');
                return;
            }
            showToast(t('settings.theme.importSuccess', { name: getThemeDisplayName(result.theme) || result.theme?.id || '' }), 'success');
            await refreshThemeList();
        } catch (e) {
            showToast(t('settings.theme.importFailed', { error: e.message || String(e) }), 'error');
        }
    });
}

if (themeExportBtn) {
    themeExportBtn.addEventListener('click', async () => {
        const id = themeSelect.value;
        if (!id) {
            showToast(t('settings.theme.exportFailed', { error: 'no theme selected' }), 'error');
            return;
        }
        if (!window.electronAPI?.themeAPI?.export) {
            showToast(t('settings.theme.exportFailed', { error: 'IPC not available' }), 'error');
            return;
        }
        try {
            const result = await window.electronAPI.themeAPI.export(id);
            if (!result || !result.ok) {
                showToast(t('settings.theme.exportFailed', { error: (result && result.error) || 'unknown' }), 'error');
                return;
            }
            showToast(t('settings.theme.exportSuccess', { path: result.filePath || '' }), 'success');
        } catch (e) {
            showToast(t('settings.theme.exportFailed', { error: e.message || String(e) }), 'error');
        }
    });
}

if (themeDeleteBtn) {
    themeDeleteBtn.addEventListener('click', async () => {
        const id = themeSelect.value;
        if (!id) return;
        const meta = themeList.find(m => m.id === id);
        if (!meta) return;
        if (meta.source === 'builtin') {
            showToast(t('settings.theme.cannotDeleteBuiltin'), 'error');
            return;
        }
        if (!confirm(t('settings.theme.confirmDelete', { name: getThemeDisplayName(meta) }))) return;
        if (window.electronAPI?.themeAPI?.delete) {
            try {
                await window.electronAPI.themeAPI.delete(id);
            } catch (e) {
                console.error('Failed to delete theme:', e);
                return;
            }
        }
        await refreshThemeList();
    });
}

// ==================== Theme Editor ====================

function openThemeEditor() {
    if (!themeEditorModal) return;
    editorActive = true;
    themeEditorModal.hidden = false;
    renderEditorBody();
    document.addEventListener('keydown', handleEditorKey);
}

function closeThemeEditor(force = false) {
    if (!themeEditorModal) return;
    if (!force && editorActive) {
        if (!confirm(t('settings.theme.editor.closeConfirm'))) return;
    }
    themeEditorModal.hidden = true;
    editorActive = false;
    document.removeEventListener('keydown', handleEditorKey);
}

function handleEditorKey(e) {
    if (!editorActive) return;
    if (e.key === 'Escape') {
        e.preventDefault();
        closeThemeEditor();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        themeEditorUndoBtn.click();
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
        e.preventDefault();
        themeEditorRedoBtn.click();
    }
}

function layerLabel(layer) {
    if (layer === 'global') return t('settings.theme.editor.layerGlobal');
    if (layer === 'alias') return t('settings.theme.editor.layerAlias');
    if (layer === 'component') return t('settings.theme.editor.layerComponent');
    return t('settings.theme.editor.layerCustom');
}

function resolveTokenValue(tokenName) {
    const cur = themeManager.currentTokens();
    if (cur && cur.tokens && Object.prototype.hasOwnProperty.call(cur.tokens, tokenName)) {
        return cur.tokens[tokenName];
    }
    return TOKEN_CATALOG[tokenName]?.default || '';
}

function buildEditorInput(tokenName, meta) {
    const value = resolveTokenValue(tokenName);
    const isColor = meta?.type === 'color';
    const wrap = document.createElement('div');
    wrap.className = 'theme-token-field';
    if (isColor) {
        const swatch = document.createElement('input');
        swatch.type = 'color';
        swatch.className = 'theme-token-color-swatch';
        swatch.value = toHexForColorInput(value);
        swatch.dataset.token = tokenName;
        swatch.title = t('settings.theme.editor.colorPicker');
        const text = document.createElement('input');
        text.type = 'text';
        text.className = 'theme-token-text';
        text.value = value;
        text.dataset.token = tokenName;
        text.spellcheck = false;
        swatch.addEventListener('input', () => {
            text.value = swatch.value;
            applyTokenChange(tokenName, swatch.value);
        });
        text.addEventListener('input', () => {
            const hex = toHexForColorInput(text.value);
            if (hex) swatch.value = hex;
            applyTokenChange(tokenName, text.value);
        });
        wrap.appendChild(swatch);
        wrap.appendChild(text);
    } else {
        const text = document.createElement('input');
        text.type = 'text';
        text.className = 'theme-token-text theme-token-text-wide';
        text.value = value;
        text.dataset.token = tokenName;
        text.spellcheck = false;
        text.addEventListener('input', () => applyTokenChange(tokenName, text.value));
        wrap.appendChild(text);
    }
    const resetBtn = document.createElement('button');
    resetBtn.className = 'theme-token-reset';
    resetBtn.type = 'button';
    resetBtn.title = t('settings.theme.editor.resetToken');
    resetBtn.setAttribute('aria-label', t('settings.theme.editor.resetToken'));
    const resetIcon = createIcon('refresh', { size: 14 });
    if (resetIcon) resetBtn.appendChild(resetIcon);
    resetBtn.addEventListener('click', () => {
        const def = TOKEN_CATALOG[tokenName]?.default || '';
        applyTokenChange(tokenName, def);
        renderEditorBody();
    });
    wrap.appendChild(resetBtn);
    return wrap;
}

function toHexForColorInput(value) {
    if (typeof value !== 'string') return '#000000';
    const v = value.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(v)) return v;
    if (/^#[0-9a-fA-F]{3}$/.test(v)) {
        return '#' + v.slice(1).split('').map(c => c + c).join('');
    }
    if (/^#[0-9a-fA-F]{8}$/.test(v)) return v.slice(0, 7);
    // Try to parse rgba()
    const m = v.match(/rgba?\(([^)]+)\)/);
    if (m) {
        const parts = m[1].split(',').map(s => parseFloat(s.trim()));
        if (parts.length >= 3) {
            const toHex = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
            return '#' + toHex(parts[0]) + toHex(parts[1]) + toHex(parts[2]);
        }
    }
    return '#000000';
}

let editDebounce = null;
function applyTokenChange(tokenName, value) {
    if (editDebounce) clearTimeout(editDebounce);
    editDebounce = setTimeout(() => {
        try {
            themeManager.setOverrideValue(tokenName, value);
        } catch (e) {
            console.error('Failed to set token:', e);
        }
    }, 80);
}

function renderEditorBody() {
    if (!themeEditorBody) return;
    themeEditorBody.replaceChildren();
    const tokens = themeManager.currentTokens()?.tokens || {};

    // Group tokens by layer
    const byLayer = { global: [], alias: [], component: [], custom: [] };
    for (const [name, meta] of Object.entries(TOKEN_CATALOG)) {
        byLayer[meta.layer || 'custom'].push({ name, meta });
    }
    // Also include any active overrides not in catalog
    for (const name of Object.keys(tokens)) {
        if (!TOKEN_CATALOG[name] && !byLayer.custom.find(x => x.name === name)) {
            byLayer.custom.push({ name, meta: { layer: 'custom', type: 'string', label: name } });
        }
    }

    for (const layerKey of ['global', 'alias', 'component', 'custom']) {
        if (!byLayer[layerKey].length) continue;
        const section = document.createElement('div');
        section.className = 'theme-editor-section';
        const h = document.createElement('h4');
        h.className = 'theme-editor-section-title';
        h.textContent = layerLabel(layerKey);
        section.appendChild(h);

        // Group by sub-group (e.g. color-blue, color-gray, ...)
        const groups = Object.groupBy(byLayer[layerKey], (item) => item.meta.group || 'other');
        for (const [groupName, items] of Object.entries(groups)) {
            const groupEl = document.createElement('div');
            groupEl.className = 'theme-editor-group';
            const gh = document.createElement('h5');
            gh.className = 'theme-editor-group-title';
            gh.textContent = groupName;
            groupEl.appendChild(gh);
            for (const item of items) {
                const row = document.createElement('div');
                row.className = 'theme-editor-row';
                const label = document.createElement('label');
                label.className = 'theme-editor-label';
                label.textContent = item.meta.label || item.name;
                label.title = item.name;
                const field = buildEditorInput(item.name, item.meta);
                row.appendChild(label);
                row.appendChild(field);
                groupEl.appendChild(row);
            }
            section.appendChild(groupEl);
        }
        themeEditorBody.appendChild(section);
    }
    syncThemeHistoryButtons();
}

/**
 * 撤销/重做此前是"永远可点、点了没反应"：栈空时按钮依然是正常态，用户
 * 只能靠点击无响应来推断到底有没有历史；能点时也说不清这一步撤销的是什么。
 * 这里统一把可用性写成 disabled，并把"这一步会改动哪些令牌"放进 tooltip。
 */
function syncThemeHistoryButtons() {
    const pairs = [
        [themeEditorUndoBtn, 'peekUndo', 'undo', 'undoEmpty', 'undoTitle'],
        [themeEditorRedoBtn, 'peekRedo', 'redo', 'redoEmpty', 'redoTitle'],
    ];
    for (const [btn, peekFn, verbKey, emptyKey, titleKey] of pairs) {
        if (!btn) continue;
        const peek = typeof themeManager[peekFn] === 'function'
            ? themeManager[peekFn]()
            : { available: false, tokens: [] };
        btn.disabled = !peek.available;
        if (!peek.available) {
            btn.removeAttribute('data-i18n-title');
            btn.title = t(`settings.theme.editor.${emptyKey}`);
            continue;
        }
        const shown = peek.tokens.slice(0, 3).join(t('settings.theme.editor.tokenJoin'));
        const suffix = peek.tokens.length > 3
            ? t('settings.theme.editor.moreTokens', { count: peek.tokens.length - 3 })
            : '';
        btn.title = t(`settings.theme.editor.${titleKey}`, {
            tokens: shown + suffix,
            action: t(`settings.theme.editor.${verbKey}`),
        });
    }
}

if (themeEditBtn) {
    themeEditBtn.addEventListener('click', () => openThemeEditor());
}
if (themeEditorCloseBtn) {
    themeEditorCloseBtn.addEventListener('click', () => closeThemeEditor());
}
if (themeEditorUndoBtn) {
    themeEditorUndoBtn.addEventListener('click', () => {
        if (themeManager.undo()) renderEditorBody();
    });
}
if (themeEditorRedoBtn) {
    themeEditorRedoBtn.addEventListener('click', () => {
        if (themeManager.redo()) renderEditorBody();
    });
}
if (themeEditorResetAllBtn) {
    themeEditorResetAllBtn.addEventListener('click', () => {
        if (confirm(t('settings.theme.editor.resetAll') + '?')) {
            themeManager.clearOverrides();
            renderEditorBody();
        }
    });
}

document.querySelectorAll('[data-theme-editor-close]').forEach(el => {
    el.addEventListener('click', () => closeThemeEditor());
});

// ==================== Save As Modal ====================

function openSaveAsModal() {
    if (!themeSaveAsModal) return;
    themeSaveAsModal.hidden = false;
    themeSaveAsIdInput.value = '';
    const selectedMeta = themeList.find(m => m.id === themeSelect.value);
    themeSaveAsNameInput.value = selectedMeta ? getThemeDisplayName(selectedMeta) : '';
    themeSaveAsIdError.hidden = true;
    themeSaveAsIdInput.focus();
}

function closeSaveAsModal() {
    if (!themeSaveAsModal) return;
    themeSaveAsModal.hidden = true;
}

if (themeEditorSaveAsBtn) {
    themeEditorSaveAsBtn.addEventListener('click', () => {
        openSaveAsModal();
    });
}
if (themeSaveAsCancelBtn) {
    themeSaveAsCancelBtn.addEventListener('click', () => closeSaveAsModal());
}
document.querySelectorAll('[data-theme-saveas-close]').forEach(el => {
    el.addEventListener('click', () => closeSaveAsModal());
});

if (themeSaveAsIdInput) {
    themeSaveAsIdInput.addEventListener('input', () => {
        themeSaveAsIdError.hidden = true;
    });
}

if (themeSaveAsConfirmBtn) {
    themeSaveAsConfirmBtn.addEventListener('click', async () => {
        const id = themeSaveAsIdInput.value.trim();
        const name = themeSaveAsNameInput.value.trim() || id;
        if (!isValidThemeId(id)) {
            themeSaveAsIdError.textContent = t('settings.theme.saveAsInvalidId');
            themeSaveAsIdError.hidden = false;
            return;
        }
        if (themeList.some(m => m.id === id)) {
            themeSaveAsIdError.textContent = t('settings.theme.saveAsIdExists', { id });
            themeSaveAsIdError.hidden = false;
            return;
        }
        // Build a theme object from current overrides + base
        const cur = themeManager.currentTokens();
        const baseTheme = cur ? themeManager.get(themeSelect.value) : null;
        const tokens = { ...(baseTheme?.tokens || {}), ...(cur?.overrides || {}) };
        const newTheme = {
            id,
            name,
            version: '1.0.0',
            isDark: computeIsDark(tokens),
            tokens,
        };
        const result = validate(newTheme, { getThemeById: (id2) => themeManager.get(id2) });
        if (!result.ok) {
            themeSaveAsIdError.textContent = result.errors.map(e => e.message).join('; ');
            themeSaveAsIdError.hidden = false;
            return;
        }
        const normalized = normalize(newTheme);
        if (window.electronAPI?.themeAPI?.save) {
            try {
                const saveResult = await window.electronAPI.themeAPI.save(normalized);
                if (!saveResult || !saveResult.ok) {
                    themeSaveAsIdError.textContent = (saveResult && saveResult.error) || 'save failed';
                    themeSaveAsIdError.hidden = false;
                    return;
                }
            } catch (e) {
                themeSaveAsIdError.textContent = e.message || String(e);
                themeSaveAsIdError.hidden = false;
                return;
            }
        } else {
            try {
                themeManager.register({ ...normalized, source: 'user' });
            } catch (e) {
                themeSaveAsIdError.textContent = e.message || String(e);
                themeSaveAsIdError.hidden = false;
                return;
            }
        }
        closeSaveAsModal();
        closeThemeEditor(true);
        await refreshThemeList();
        themeSelect.value = id;
        showToast(t('settings.theme.saveAsTitle') + ': ' + name, 'success');
    });
}

// ==================== Bootstrap theme list ====================
(async () => {
    try {
        // Try main-process list
        if (window.electronAPI?.themeAPI?.list) {
            const current = await window.electronAPI.themeAPI.current({ scope: 'global' });
            themeList = await window.electronAPI.themeAPI.list();
            populateThemeSelect();
            if (current && current.themeId) themeSelect.value = current.themeId;
        } else {
            // Renderer-only fallback
            themeManager.registerBuiltins(BUILTIN_THEMES);
            buildThemeList();
            populateThemeSelect();
        }
    } catch (e) {
        console.error('Failed to initialize theme list:', e);
    }
})();

// Listen for theme list changes from main process
if (window.electronAPI?.themeAPI?.onListChanged) {
    window.electronAPI.themeAPI.onListChanged(async () => {
        await refreshThemeList();
    });
}

// ==================== Sidebar Navigation ====================

// 把每个分类标题与其后的条目包进 .sidebar-group，使分类可折叠。
//
// 为什么在 JS 里包一层而不是直接改 HTML：侧栏条目被搜索逻辑按
// `.sidebar-item[data-target]` 平铺查询，如果手写包裹层，每个分类都要重复一遍
// 结构；这里按 DOM 顺序一次分组，搜索逻辑完全不用改。
(function groupSidebarCategories() {
    const nav = document.querySelector('.sidebar-nav');
    if (!nav) return;
    let group = null;
    for (const child of Array.from(nav.children)) {
        if (child.classList.contains('sidebar-category')) {
            group = document.createElement('div');
            group.className = 'sidebar-group';
            nav.insertBefore(group, child);
            group.appendChild(child);
        } else if (group && child.classList.contains('sidebar-item')) {
            group.appendChild(child);
        }
    }
    nav.querySelectorAll('.sidebar-category').forEach((category) => {
        const container = category.parentElement;
        if (!container || !container.classList.contains('sidebar-group')) return;
        const toggle = () => {
            const collapsed = container.classList.toggle('is-collapsed');
            category.setAttribute('aria-expanded', String(!collapsed));
        };
        category.setAttribute('role', 'button');
        category.tabIndex = 0;
        category.setAttribute('aria-expanded', 'true');
        category.addEventListener('click', toggle);
        category.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            toggle();
        });
    });
})();

// 侧栏跳转用事件委托，而不是给每个条目挂监听：
// 插件设置分区是异步注入的（见文件末尾 installPluginSettings），
// 加载时逐个 addEventListener 的写法会让后注入的条目点了没反应。
document.addEventListener('click', (event) => {
    const item = event.target && event.target.closest ? event.target.closest('.sidebar-item') : null;
    if (!item) return;
    const target = item.dataset.target;
    if (!target) return;

    // 搜索命中或程序化点击时，条目可能在折叠的分类里：先展开再跳。
    const group = item.closest('.sidebar-group');
    if (group && group.classList.contains('is-collapsed')) {
        group.classList.remove('is-collapsed');
        const category = group.querySelector('.sidebar-category');
        if (category) category.setAttribute('aria-expanded', 'true');
    }

    // Update active sidebar item
    document.querySelectorAll('.sidebar-item').forEach(i => i.classList.remove('active'));
    item.classList.add('active');

    // Show target section, hide others
    document.querySelectorAll('.settings-section').forEach(s => s.classList.add('hidden'));
    const section = document.getElementById(target);
    if (section) section.classList.remove('hidden');
});

// ==================== About page: open source usage / papers / links ====================

// 第三方组件，分三组：运行时库 / 开发与测试工具 / 模型与数据资源。
// purpose 为 i18n key；许可证名称是各项目自声明的 SPDX 短名。
const OPEN_SOURCE_GROUPS = [
    {
        label: 'aboutPage.ogRuntime',
        items: [
            { name: 'Electron', url: 'https://github.com/electron/electron', purpose: 'aboutPage.puElectron', license: 'MIT' },
            { name: 'ONNX Runtime', url: 'https://github.com/microsoft/onnxruntime', purpose: 'aboutPage.puOnnx', license: 'MIT' },
            { name: 'TensorFlow.js', url: 'https://github.com/tensorflow/tfjs', purpose: 'aboutPage.puTfjs', license: 'Apache-2.0' },
            { name: '@tonejs/midi', url: 'https://github.com/Tonejs/Midi', purpose: 'aboutPage.puToneMidi', license: 'MIT' },
            { name: 'decibri', url: 'https://github.com/decibri/decibri', purpose: 'aboutPage.puDecibri', license: 'Apache-2.0' },
            { name: 'iconv-lite', url: 'https://github.com/ashtuchkin/iconv-lite', purpose: 'aboutPage.puIconv', license: 'MIT' },
            { name: 'pinyin-pro', url: 'https://github.com/zh-lx/pinyin-pro', purpose: 'aboutPage.puPinyin', license: 'MIT' },
            { name: 'systeminformation', url: 'https://github.com/sebhildebrandt/systeminformation', purpose: 'aboutPage.puSysinfo', license: 'MIT' },
            { name: '@microsoft/dynwinrt', url: 'https://github.com/microsoft/dynwinrt', purpose: 'aboutPage.puDynwinrt', license: 'MIT' },
        ],
    },
    {
        label: 'aboutPage.ogDev',
        items: [
            { name: 'Webpack', url: 'https://github.com/webpack/webpack', purpose: 'aboutPage.puWebpack', license: 'MIT' },
            { name: 'Electron Forge', url: 'https://github.com/electron/forge', purpose: 'aboutPage.puForge', license: 'MIT' },
            { name: 'Babel', url: 'https://github.com/babel/babel', purpose: 'aboutPage.puBabel', license: 'MIT' },
            { name: 'Mocha', url: 'https://github.com/mochajs/mocha', purpose: 'aboutPage.puMocha', license: 'MIT' },
            { name: 'Chai', url: 'https://github.com/chaijs/chai', purpose: 'aboutPage.puChai', license: 'MIT' },
            { name: 'Sinon', url: 'https://github.com/sinonjs/sinon', purpose: 'aboutPage.puSinon', license: 'MIT' },
            { name: 'JSDOM', url: 'https://github.com/jsdom/jsdom', purpose: 'aboutPage.puJsdom', license: 'MIT' },
            { name: 'ESLint', url: 'https://github.com/eslint/eslint', purpose: 'aboutPage.puEslint', license: 'MIT' },
            { name: 'nyc (Istanbul)', url: 'https://github.com/istanbuljs/nyc', purpose: 'aboutPage.puNyc', license: 'ISC' },
        ],
    },
    {
        label: 'aboutPage.ogData',
        items: [
            { name: 'SoulX-Singer models & tokens', url: 'https://github.com/Soul-AILab/SoulX-Singer', purpose: 'aboutPage.puSoulModels', license: 'Apache-2.0' },
            { name: 'CMU Pronouncing Dictionary', url: 'https://github.com/cmusphinx/cmudict', purpose: 'aboutPage.puCmudict', license: 'CMUdict (BSD-style)' },
            { name: 'LJSpeech / MFA / FastSpeech2', url: 'https://github.com/ming024/FastSpeech2', purpose: 'aboutPage.puLj', license: 'Public Domain / MIT' },
            { name: 'GTSinger dataset', url: 'https://github.com/AaronZ345/GTSinger', purpose: 'aboutPage.puGtData', license: 'CC BY-NC-SA 4.0' },
        ],
    },
];

function renderOpenSourceTable() {
    const tbody = document.getElementById('openSourceTableBody');
    if (!tbody) return;
    tbody.textContent = '';
    for (const group of OPEN_SOURCE_GROUPS) {
        const headerRow = document.createElement('tr');
        headerRow.className = 'about-group-row';
        const headerCell = document.createElement('td');
        headerCell.colSpan = 3;
        headerCell.textContent = t(group.label);
        headerRow.appendChild(headerCell);
        tbody.appendChild(headerRow);

        for (const item of group.items) {
            const tr = document.createElement('tr');

            const tdName = document.createElement('td');
            if (item.url) {
                const a = document.createElement('a');
                a.href = '#';
                a.dataset.external = item.url;
                a.textContent = item.name;
                tdName.appendChild(a);
            } else {
                tdName.textContent = item.name;
            }
            tr.appendChild(tdName);

            const tdPurpose = document.createElement('td');
            tdPurpose.textContent = t(item.purpose);
            tr.appendChild(tdPurpose);

            const tdLicense = document.createElement('td');
            tdLicense.textContent = item.license;
            tr.appendChild(tdLicense);

            tbody.appendChild(tr);
        }
    }
}

// 本应用实际使用的论文与研究成果（arXiv 编号与代码注释中的引用一致）。
const PAPER_GROUPS = [
    {
        label: 'aboutPage.pgCore',
        items: [
            { title: 'SoulX-Singer: Towards High-Quality Zero-Shot Singing Voice Synthesis', id: '2602.07803' },
        ],
    },
    {
        label: 'aboutPage.pgPitch',
        items: [
            { title: 'RMVPE: A Robust Model for Vocal Pitch Estimation in Polyphonic Music', id: '2306.15412' },
            { title: 'FCPE: A Fast Context-based Pitch Estimation Model', id: '2509.15140' },
            { title: 'A Lightweight Instrument-Agnostic Model for Polyphonic Note Transcription and Multipitch Estimation', id: '2203.09893' },
            { title: 'Robust Singing Voice Transcription Serves Synthesis (ROSVOT)', id: '2405.09940' },
        ],
    },
    {
        label: 'aboutPage.pgVocoder',
        items: [
            { title: 'Source-Filter HiFi-GAN: Fast and Pitch Controllable High-Fidelity Neural Vocoder', id: '2210.15533' },
        ],
    },
    {
        label: 'aboutPage.pgAlgo',
        items: [
            { title: 'Classifier-Free Diffusion Guidance', id: '2207.12598' },
            { title: 'Photorealistic Text-to-Image Diffusion Models with Deep Language Understanding (Imagen, Dynamic Thresholding)', id: '2205.11487' },
            { title: 'STORK: Faster Diffusion and Flow Matching Sampling by Resolving Both Stiffness and Structure-Dependence', id: '2505.24210' },
            { title: 'Q-Drift', id: '2603.18095' },
            { title: 'RDSinger', id: '2410.21641' },
            { title: 'FastSpeech 2: Fast and Robust Speech Synthesis', id: '2006.04558' },
        ],
    },
    {
        label: 'aboutPage.pgDataset',
        items: [
            { title: 'GTSinger: A Global Multi-Technique Singing Corpus with Realistic Music Scores for All Singing Tasks', id: '2409.13832' },
        ],
    },
];

function renderPapers() {
    const container = document.getElementById('papersList');
    if (!container) return;
    container.textContent = '';
    for (const group of PAPER_GROUPS) {
        const sub = document.createElement('p');
        sub.className = 'papers-subgroup';
        sub.textContent = t(group.label);
        container.appendChild(sub);

        const ul = document.createElement('ul');
        ul.className = 'papers-items';
        for (const paper of group.items) {
            const li = document.createElement('li');
            const a = document.createElement('a');
            a.href = '#';
            a.dataset.external = `https://arxiv.org/abs/${paper.id}`;
            a.textContent = paper.title;
            li.appendChild(a);
            const idSpan = document.createElement('span');
            idSpan.className = 'paper-arxiv-id';
            idSpan.textContent = `arXiv:${paper.id}`;
            li.appendChild(idSpan);
            ul.appendChild(li);
        }
        container.appendChild(ul);
    }
}

// 外链点击统一委托：静态 HTML 与动态渲染的表格/列表都由此处理。
document.addEventListener('click', (event) => {
    const link = event.target.closest?.('[data-external]');
    if (!link) return;
    event.preventDefault();
    const url = link.dataset.external;
    if (window.electronAPI?.openExternal) {
        window.electronAPI.openExternal(url).catch(err =>
            console.error('Open external link failed:', err));
    }
});

(async function initAboutPage() {
    try {
        if (window.electronAPI?.getAppVersion) {
            const version = await window.electronAPI.getAppVersion();
            const el = document.getElementById('aboutVersion');
            if (el && version) el.textContent = version;
        }
    } catch (err) {
        console.warn('Failed to populate about version:', err && err.message);
    }
    renderOpenSourceTable();
    renderPapers();
})();




// Settings information architecture and search.
// Windows ML is a hardware/backend selector, not an ORT graph-tuning option.
initQDriftListeners();

(function initializeSettingsSearchAndLayout() {
  const init = () => {
    const input = document.getElementById('settingsSearch');
    const empty = document.getElementById('settingsSearchEmpty');
    if (!input) return;
    // 每次查询时重新取：插件设置分区是异步注入的，加载时快照会让它们搜不到
    const getSections = () => Array.from(document.querySelectorAll('.settings-section'));
    const getNavItems = () => Array.from(document.querySelectorAll('.sidebar-item[data-target]'));
    const normalize = value => String(value || '').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
    const apply = () => {
      const sections = getSections();
      const navItems = getNavItems();
      const query = normalize(input.value);
      if (!query) {
        document.querySelectorAll('.setting-group.search-hidden').forEach(el => el.classList.remove('search-hidden'));
        navItems.forEach(el => el.classList.remove('search-hidden'));
        if (empty) empty.classList.add('hidden');
        return;
      }
      let total = 0;
      for (const section of sections) {
        let sectionMatches = 0;
        for (const group of section.querySelectorAll('.setting-group')) {
          const match = normalize(group.textContent).includes(query);
          group.classList.toggle('search-hidden', !match);
          if (match) sectionMatches++;
        }
        total += sectionMatches;
        const nav = navItems.find(el => el.dataset.target === section.id);
        if (nav) nav.classList.toggle('search-hidden', sectionMatches === 0);
      }
      if (empty) empty.classList.toggle('hidden', total !== 0);
      const firstNav = navItems.find(el => !el.classList.contains('search-hidden'));
      if (firstNav) firstNav.click();
    };
    input.addEventListener('input', apply);
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { input.value = ''; apply(); input.blur(); }
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

// ==================== 插件设置分区（M2） ====================
/**
 * 把插件声明的 settings 注入设置页。
 *
 * 为什么由宿主渲染表单，而不是让插件塞一个 iframe 进来：
 *   · 设置窗口没有面板那套 postMessage 桥，内嵌 iframe 就是一个**没有 apiScopes
 *     闸门**的插件页面；
 *   · 主题、字号、键盘可达性都由宿主统一处理，插件只需给出 schema。
 *
 * 需要自定义界面的分区用 `panel` 指向自己的面板 —— 点"打开面板"后复用主窗口
 * 的抽屉（那里有完整的权限校验），而不是在设置页里再开一套。
 */
function _pluginSafeId(id) {
    return String(id || '').replace(/[^A-Za-z0-9_-]/g, '-');
}

function _pluginPickText(value) {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    const lang = typeof getLocale === 'function' ? getLocale() : 'en';
    return value[lang] || value[String(lang).split('-')[0]] || value.en || Object.values(value)[0] || '';
}

function _pluginFieldControl(pluginId, field, value, onCommit) {
    const wrap = document.createElement('div');
    wrap.className = 'setting-group';
    const controlId = `plugin-field-${_pluginSafeId(pluginId)}-${_pluginSafeId(field.key)}`;
    const label = _pluginPickText(field.label) || field.key;
    const description = field.description ? _pluginPickText(field.description) : '';

    if (field.type === 'boolean') {
        const labelEl = document.createElement('label');
        labelEl.className = 'device-mode-radio';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.id = controlId;
        input.checked = !!value;
        input.addEventListener('change', () => onCommit(input.checked));
        const text = document.createElement('span');
        text.className = 'radio-label';
        text.textContent = label;
        labelEl.appendChild(input);
        labelEl.appendChild(text);
        wrap.appendChild(labelEl);
        if (description) {
            const desc = document.createElement('span');
            desc.className = 'radio-desc';
            desc.textContent = description;
            labelEl.appendChild(desc);
        }
        return wrap;
    }

    const labelEl = document.createElement('label');
    labelEl.setAttribute('for', controlId);
    labelEl.textContent = label;
    wrap.appendChild(labelEl);

    let input;
    if (field.type === 'select') {
        input = document.createElement('select');
        for (const option of field.options || []) {
            const opt = document.createElement('option');
            opt.value = String(option.value);
            opt.textContent = _pluginPickText(option.label) || String(option.value);
            if (option.value === value) opt.selected = true;
            input.appendChild(opt);
        }
        input.addEventListener('change', () => onCommit(input.value));
    } else if (field.type === 'multiline') {
        input = document.createElement('textarea');
        input.rows = 4;
        input.value = value == null ? '' : String(value);
        input.addEventListener('change', () => onCommit(input.value));
    } else if (field.type === 'number') {
        input = document.createElement('input');
        input.type = 'number';
        if (field.min !== null) input.min = String(field.min);
        if (field.max !== null) input.max = String(field.max);
        if (field.step !== null) input.step = String(field.step);
        input.value = value == null ? '' : String(value);
        input.addEventListener('change', () => onCommit(Number(input.value)));
    } else {
        input = document.createElement('input');
        input.type = 'text';
        input.value = value == null ? '' : String(value);
        input.addEventListener('change', () => onCommit(input.value));
    }
    input.id = controlId;
    wrap.appendChild(input);

    if (description) {
        const hint = document.createElement('p');
        hint.className = 'hint';
        hint.textContent = description;
        wrap.appendChild(hint);
    }
    return wrap;
}

async function installPluginSettings() {
    const api = window.electronAPI?.pluginHost;
    if (!api || typeof api.list !== 'function' || typeof api.settingsGet !== 'function') return;

    let snapshot;
    try {
        snapshot = await api.list();
    } catch (err) {
        console.warn('[settings] Failed to read plugin list:', err && err.message);
        return;
    }

    const entries = [];
    for (const plugin of (snapshot && snapshot.plugins) || []) {
        if (plugin.status !== 'loaded') continue;
        for (const section of plugin.settings || []) entries.push({ plugin, section });
    }
    if (!entries.length) return;

    const nav = document.querySelector('.sidebar-nav');
    const content = document.querySelector('.settings-content');
    if (!nav || !content) return;

    const group = document.createElement('div');
    group.className = 'sidebar-group';
    const category = document.createElement('div');
    category.className = 'sidebar-category';
    category.textContent = t('plugins.settingsCategory');
    category.setAttribute('role', 'button');
    category.tabIndex = 0;
    category.setAttribute('aria-expanded', 'true');
    const toggle = () => {
        const collapsed = group.classList.toggle('is-collapsed');
        category.setAttribute('aria-expanded', String(!collapsed));
    };
    category.addEventListener('click', toggle);
    category.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        toggle();
    });
    group.appendChild(category);

    for (const { plugin, section } of entries) {
        const sectionId = `plugin-section-${_pluginSafeId(plugin.id)}-${_pluginSafeId(section.localId)}`;
        const navItem = document.createElement('div');
        navItem.className = 'sidebar-item';
        navItem.dataset.target = sectionId;
        const navText = document.createElement('span');
        navText.textContent = `${plugin.name} · ${_pluginPickText(section.title)}`;
        navItem.appendChild(navText);
        group.appendChild(navItem);

        const sectionEl = document.createElement('div');
        sectionEl.className = 'settings-section hidden';
        sectionEl.id = sectionId;

        const head = document.createElement('div');
        head.className = 'setting-group';
        const headLabel = document.createElement('label');
        headLabel.textContent = `${plugin.name} · ${_pluginPickText(section.title)}`;
        head.appendChild(headLabel);
        const headHint = document.createElement('p');
        headHint.className = 'hint';
        headHint.textContent = t('plugins.settingsSectionHint', { name: plugin.name });
        head.appendChild(headHint);
        sectionEl.appendChild(head);

        if (section.panel) {
            // panel 的值是全局 id（`<pluginId>.<localId>`）；去掉前缀才是本地 id。
            // 不能用 split('.').pop()：插件 id 自己就允许带点（com.example.demo）。
            const panelLocalId = String(section.panel).startsWith(`${plugin.id}.`)
                ? String(section.panel).slice(plugin.id.length + 1)
                : String(section.panel);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn-theme-action';
            button.dataset.i18n = 'plugins.openSettingsPanel';
            button.textContent = t('plugins.openSettingsPanel');
            button.addEventListener('click', async () => {
                button.disabled = true;
                try {
                    const result = await api.openPanel(plugin.id, panelLocalId);
                    if (result && result.ok === false) {
                        headHint.textContent = result.error || t('plugins.actionFailed', { error: '' });
                    }
                } finally {
                    button.disabled = false;
                }
            });
            sectionEl.appendChild(button);
        }

        if (section.fields && section.fields.length) {
            let values = {};
            try {
                const current = await api.settingsGet(plugin.id);
                if (current && current.ok) values = current.values || {};
            } catch (err) {
                console.warn('[settings] Failed to read plugin settings:', err && err.message);
            }
            const status = document.createElement('p');
            status.className = 'hint';
            for (const field of section.fields) {
                sectionEl.appendChild(_pluginFieldControl(plugin.id, field, values[field.key], async (next) => {
                    status.textContent = t('plugins.settingsSaving');
                    try {
                        const result = await api.settingsSet(plugin.id, { [field.key]: next });
                        status.textContent = result && result.ok ? t('plugins.settingsSaved') : (result && result.error) || '';
                    } catch (err) {
                        status.textContent = (err && err.message) || String(err);
                    }
                }));
            }
            sectionEl.appendChild(status);
        }

        content.appendChild(sectionEl);
    }

    nav.appendChild(group);

    // 搜索索引是惰性查询的，但空查询下的"清空隐藏"状态需要重跑一次
    const search = document.getElementById('settingsSearch');
    if (search) search.dispatchEvent(new Event('input'));
}

installPluginSettings().catch((err) => {
    console.warn('[settings] Plugin settings section init failed:', err && err.message);
});

// ==================== 模型端点 / 任务绑定 / 访问控制 ====================
/**
 * 模型调用面的设置界面（设计方案 §12.4–§12.5）。
 *
 * 三条界面原则：
 *   · 密钥只写不读：表单里永远是空密码框，保存后主进程只回 hasSecret
 *   · 任务绑定按「任务」组织，不按「端点勾任务」——后者会出现"勾了却绑不上"的两套真相
 *   · 授权是按端点逐条列的，撤销就是删一条；没有"全部允许"这种按钮
 */
async function installModelSettings() {
    const api = window.electronAPI?.models;
    if (!api || typeof api.snapshot !== 'function') return;

    // 任务名与位置名走 i18n：这里是动态生成的节点，靠不上 data-i18n。
    let snapshot = null;
    let editingId = null;

    const el = (tag, cls, text) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    };

    const status = (msg) => {
        const node = document.getElementById('modelEndpointStatus');
        if (!node) return;
        node.textContent = msg || '';
        if (msg) setTimeout(() => { if (node.textContent === msg) node.textContent = ''; }, 2600);
    };

    async function reload() {
        try {
            snapshot = await api.snapshot();
        } catch (err) {
            console.warn('[settings] Failed to read model config:', err && err.message);
            return;
        }
        renderEndpoints();
        renderBindings();
        renderAccess();
        renderTokens();
        renderAudit();
    }

    const endpointName = (id) => {
        const ep = (snapshot?.endpoints || []).find((e) => e.id === id);
        return ep ? ep.title : id;
    };

    // ---------------------------------------------------------------- 端点
    function renderEndpoints() {
        const host = document.getElementById('modelEndpointList');
        if (!host) return;
        host.replaceChildren();
        const rows = snapshot?.endpoints || [];
        if (!rows.length) {
            host.appendChild(el('div', 'model-empty', t('models.noEndpoints')));
            return;
        }
        const encrypted = snapshot?.encrypted !== false;
        for (const ep of rows) {
            const row = el('div', 'model-row');

            const main = el('div', 'model-row-main');
            const title = el('div', 'model-row-title', ep.title);
            if (!ep.hasSecret && ep.adapter !== 'local-process') {
                title.appendChild(el('span', 'model-tag model-tag-warn', t('models.missingSecret')));
            }
            if (ep.locality === 'device') title.appendChild(el('span', 'model-tag', t('models.localityTag.device')));
            main.appendChild(title);
            main.appendChild(el('div', 'model-row-sub',
                `${ep.adapter} · ${ep.provider} · ${t(`models.localityTag.${ep.locality}`)}`));
            // 没有地址就分不清两个同名端点。设置页是唯一能看到它的地方。
            if (ep.baseUrl) main.appendChild(el('div', 'model-row-url', ep.baseUrl));
            row.appendChild(main);

            const actions = el('div', 'model-row-actions');
            const edit = el('button', 'btn-secondary btn-sm', t('models.edit'));
            edit.type = 'button';
            edit.addEventListener('click', () => openForm(ep));
            const del = el('button', 'btn-danger btn-sm', t('models.remove'));
            del.type = 'button';
            del.addEventListener('click', async () => {
                if (!window.confirm(t('models.removeConfirm', { title: ep.title }))) return;
                const r = await api.removeEndpoint(ep.id);
                if (!r || r.ok === false) status(r?.error || t('models.removeFailed'));
                await reload();
            });
            actions.append(edit, del);
            row.appendChild(actions);

            host.appendChild(row);
        }
        if (!encrypted) {
            host.appendChild(el('div', 'model-empty model-warn-text', t('models.plaintextWarn')));
        }
    }

    function openForm(ep) {
        const form = document.getElementById('modelEndpointForm');
        if (!form) return;
        editingId = ep ? ep.id : null;
        form.classList.remove('hidden');
        document.getElementById('mf-title').value = ep ? ep.title : '';
        document.getElementById('mf-adapter').value = ep ? ep.adapter : 'openai-compatible';
        document.getElementById('mf-provider').value = ep ? ep.provider : 'custom';
        document.getElementById('mf-baseurl').value = ep ? (ep.baseUrl || '') : '';
        document.getElementById('mf-secret').value = '';
        document.getElementById('mf-locality').value = ep && ep.localityOverride ? ep.localityOverride : '';
        document.getElementById('mf-title').focus();
    }

    function closeForm() {
        const form = document.getElementById('modelEndpointForm');
        if (form) form.classList.add('hidden');
        editingId = null;
    }

    document.getElementById('modelEndpointAdd')?.addEventListener('click', () => openForm(null));
    document.getElementById('modelEndpointCancel')?.addEventListener('click', closeForm);

    document.getElementById('modelEndpointForm')?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const title = document.getElementById('mf-title').value.trim();
        const adapter = document.getElementById('mf-adapter').value;
        const provider = document.getElementById('mf-provider').value.trim() || 'custom';
        const baseUrl = document.getElementById('mf-baseurl').value.trim();
        const secret = document.getElementById('mf-secret').value;
        const localityOverride = document.getElementById('mf-locality').value || null;

        // id 一旦定下就不再变：ACL 与绑定都按它索引。新建时用随机段，改名不影响授权。
        const id = editingId || `user:local.${Math.random().toString(16).slice(2, 10)}`;
        const payload = { id, title, adapter, provider, baseUrl, localityOverride };
        if (secret) payload.secret = secret;

        const r = await api.upsertEndpoint(payload);
        if (!r || r.ok === false) {
            status(r?.error || t('models.saveFailed'));
            return;
        }
        status(t('models.saved'));
        closeForm();
        await reload();
    });

    // ---------------------------------------------------------------- 绑定
    function renderBindings() {
        const host = document.getElementById('modelBindingList');
        if (!host) return;
        host.replaceChildren();
        const endpoints = snapshot?.endpoints || [];
        const bindings = snapshot?.bindings || [];
        const tasks = snapshot?.tasks || [];

        if (!endpoints.length) {
            host.appendChild(el('div', 'model-empty', t('models.needEndpointFirst')));
            return;
        }

        for (const task of tasks) {
            const group = el('div', 'model-bind-group');
            group.appendChild(el('div', 'model-bind-title', t(`models.taskName.${task}`)));

            const rows = bindings.filter((b) => b.task === task);
            if (!rows.length) {
                group.appendChild(el('div', 'model-empty', t('models.unbound')));
            }
            for (const b of rows) {
                const line = el('div', 'model-bind-row');
                const radio = document.createElement('input');
                radio.type = 'radio';
                radio.name = `model-default-${task}`;
                radio.checked = !!b.isDefault;
                radio.addEventListener('change', async () => {
                    await api.setDefault(task, b.endpointId);
                    await reload();
                });
                line.appendChild(radio);
                const label = el('span', 'model-bind-label');
                label.appendChild(el('span', 'model-bind-name', endpointName(b.endpointId)));

                // 插件推荐（preferredBy）只做标注，不影响路由、不排序。
                // 快照里推荐挂在端点上，不在绑定上 —— 绑定只有 endpointId。
                const prefs = ((snapshot?.endpoints || []).find((e) => e.id === b.endpointId)?.preferredBy || [])
                    .filter((p) => !p.task || p.task === task);
                for (const p of prefs) {
                    const star = el('span', 'model-star', '★');
                    star.title = t('models.preferredBy', { plugin: p.pluginId }) + (p.note ? `: ${p.note}` : '');
                    label.appendChild(star);
                }
                line.appendChild(label);

                const un = el('button', 'btn-secondary btn-sm', t('models.unbind'));
                un.type = 'button';
                un.addEventListener('click', async () => {
                    await api.unbind(task, b.endpointId);
                    await reload();
                });
                line.appendChild(un);
                group.appendChild(line);
            }

            const addRow = el('div', 'model-bind-add');
            const select = document.createElement('select');
            select.appendChild(new Option(t('models.chooseEndpoint'), ''));
            for (const ep of endpoints) select.appendChild(new Option(ep.title, ep.id));
            const add = el('button', 'btn-secondary btn-sm', t('models.addBinding'));
            add.type = 'button';
            add.addEventListener('click', async () => {
                if (!select.value) return;
                const r = await api.bind({ task, endpointId: select.value, isDefault: rows.length === 0 });
                if (!r || r.ok === false) status(r?.error || t('models.bindFailed'));
                await reload();
            });
            addRow.append(select, add);
            group.appendChild(addRow);
            host.appendChild(group);
        }
    }

    // ---------------------------------------------------------------- 访问控制
    function renderAccess() {
        const box = document.getElementById('modelLocalFree');
        if (box && snapshot) {
            box.checked = snapshot.settings?.localFree !== false;
            if (!box.dataset.bound) {
                box.dataset.bound = '1';
                box.addEventListener('change', async () => {
                    await api.setSettings({ localFree: box.checked });
                });
            }
        }

        const host = document.getElementById('modelAclList');
        if (!host) return;
        host.replaceChildren();
        const subjects = snapshot?.acl?.subjects || [];
        if (!subjects.length) {
            host.appendChild(el('div', 'model-empty', t('models.noGrants')));
            return;
        }
        for (const s of subjects) {
            const group = el('div', 'model-bind-group');
            group.appendChild(el('div', 'model-bind-title', s.subject));
            if (s.policy === 'deny') {
                group.appendChild(el('div', 'model-empty', t('models.subjectDenied')));
            }
            for (const g of s.grants) {
                const line = el('div', 'model-bind-row');
                line.appendChild(el('span', 'model-bind-name', endpointName(g.endpointId)));
                const scopeKey = g.scope === 'always' ? 'always' : g.scope === 'session' ? 'session' : 'once';
                line.appendChild(el('span', 'model-tag', t(`models.scope${scopeKey[0].toUpperCase()}${scopeKey.slice(1)}`)));
                const revoke = el('button', 'btn-secondary btn-sm', t('models.revoke'));
                revoke.type = 'button';
                revoke.addEventListener('click', async () => {
                    await api.revoke(s.subject, g.endpointId);
                    await reload();
                });
                line.appendChild(revoke);
                group.appendChild(line);
            }
            host.appendChild(group);
        }
    }

    // ---------------------------------------------------------------- MCP token
    function renderTokens() {
        const host = document.getElementById('modelTokenList');
        if (!host) return;
        host.replaceChildren();
        const tokens = snapshot?.tokens || [];
        if (!tokens.length) {
            host.appendChild(el('div', 'model-empty', t('models.noTokens')));
            return;
        }
        for (const token of tokens) {
            const row = el('div', 'model-row');
            const main = el('div', 'model-row-main');
            main.appendChild(el('div', 'model-row-title', token.name));
            // 裸 '*' 对用户没有意义，写成"所有端点"；其余原样显示，因为那是
            // MCP 侧配置里真实写下的字符串。
            const scope = token.models && token.models.length
                ? token.models.map((m) => (m === '*' ? t('models.scopeAll') : m)).join(', ')
                : t('models.noScope');
            main.appendChild(el('div', 'model-row-sub', scope));
            row.appendChild(main);

            const label = el('label', 'model-check');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = !!token.bypassAll;
            box.addEventListener('change', async () => {
                const ids = (snapshot.tokens || [])
                    .map((x) => (x.id === token.id ? { ...x, bypassAll: box.checked } : x))
                    .filter((x) => x.bypassAll)
                    .map((x) => x.id);
                await api.setSettings({ tokenBypass: ids });
                if (box.checked) status(t('models.bypassEnabled'));
                await reload();
            });
            label.append(box, el('span', '', t('models.bypassAll')));
            row.appendChild(label);
            host.appendChild(row);
        }
    }

    // ---------------------------------------------------------------- 审计
    function renderAudit() {
        const host = document.getElementById('modelAuditList');
        if (!host) return;
        host.replaceChildren();
        api.audit({ limit: 40 }).then((data) => {
            const rows = (data && data.entries) || [];
            if (!rows.length) {
                host.appendChild(el('div', 'model-empty', t('models.noAudit')));
                return;
            }
            for (const r of rows) {
                const line = el('div', 'model-audit-row');
                const when = new Date(r.ts).toLocaleTimeString(getLocale());
                const outcomeText = r.outcome === 'done'
                    ? t('models.outcomeDone')
                    : r.outcome === 'error' ? t('models.outcomeError') : (r.outcome || '');
                const outcome = r.kind === 'consent'
                    ? t('models.auditConsent', { outcome: t(`models.consentOutcome.${r.outcome}`) })
                    : `${t(`models.taskName.${r.task}`) || r.task || ''} ${outcomeText}${r.code ? ` (${r.code})` : ''}`;
                line.appendChild(el('span', 'model-audit-time', when));
                line.appendChild(el('span', 'model-audit-subject', r.subject || ''));
                line.appendChild(el('span', 'model-audit-endpoint', r.endpointId || ''));
                line.appendChild(el('span', 'model-audit-outcome', outcome));
                host.appendChild(line);
            }
        }).catch(() => {});
    }

    await reload();
}

installModelSettings().catch((err) => {
    console.warn('[settings] Model settings section init failed:', err && err.message);
});
