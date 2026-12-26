import {
  setSampleRate,
  getPipelineInitialized, setPipelineInitialized,
  getPipelineInitPromise, setPipelineInitPromise,
  getFragmentAudioSettings,
  getCurrentFragment, getTrackBackend,
} from './state.js';
import { needsBuiltinForFragment } from '../shared/pipelineDecision.js';
import { getPreviewStatus, setPreviewStatus } from '../shared/previewStatus.js';
import { resolveQDriftDefault } from '../inference/pipeline/qdrift/defaults.js';
import { showConfirmDialog } from '../alertDialog.js';
import { t } from '../i18n/index.js';

// 只提示一次：用户点"取消"之后每次切分片都再弹一遍是很糟的体验，
// 但重启窗口/应用后应该能再提示（模块级变量随窗口重建而重置）。
let _modelMissingNotified = false;

/**
 * 模型缺失的可操作出口。
 *
 * 这里刻意**不**依赖错误里的路径：IPC 边界会把绝对路径替换成 `<path>`
 * （`src/main/ipcSafe.js`），拿它拼文案只会拼出一句没用的 "Model file does not
 * exist: <path>"。改成一句人话 + 一个按钮。
 */
async function notifyModelMissing() {
  try {
    const openDownload = await showConfirmDialog(
      t('fragmentEditor.modelMissingPrompt'),
      { okText: t('fragmentEditor.openModelDownload'), danger: false },
    );
    if (openDownload && window.electronAPI?.modelDownloadOpen) {
      await window.electronAPI.modelDownloadOpen();
    }
  } catch (err) {
    // 对话框本身失败不能盖掉原始错误（那是用户真正需要排障的信息）
    console.warn('[FragmentEditor] Failed to show missing-model notice:', err);
  }
}

export function initPipeline({ preview = true } = {}) {
  if (getPipelineInitialized()) return Promise.resolve();

  // 换到插件轨道后既不用加载内置模型，也不必等上一次初始化结束。
  if (!needsBuiltinForFragment(getCurrentFragment(), getTrackBackend())) {
    return Promise.resolve();
  }
  if (getPipelineInitPromise()) return getPipelineInitPromise();

  if (preview) setPreviewStatus('loading');
  const promise = (async () => {
    setSampleRate(await window.electronAPI.getFragmentSVSSampleRate());
    const result = await window.electronAPI.initFragmentSVSPipeline();
    if (result?.success === false || result?.error) throw new Error(result.error || t('fragment.loadFailed'));
    setPipelineInitialized(true);
    if (preview && getPreviewStatus() === 'loading') setPreviewStatus('idle');
    console.log('[FragmentEditor] SVS Pipeline initialized');
  })().catch((err) => {
    console.error('[FragmentEditor] SVS Pipeline init failed:', err);
    if (preview && getPreviewStatus() === 'loading') {
      setPreviewStatus('load-error');
      // 缺模型是可预期状态（首次安装、切了精度、删了目录），不是"程序坏了"。
      // ENOENT 也一并接住：某些路径下 stat 直接抛，消息里没有那句模板文案。
      const msg = String((err && err.message) || '');
      if (!_modelMissingNotified && /Model file does not exist|ENOENT/i.test(msg)) {
        _modelMissingNotified = true;
        notifyModelMissing();
      }
    }
    throw err;
  }).finally(() => setPipelineInitPromise(null));

  setPipelineInitPromise(promise);
  return promise;
}

export function getFragmentPreviewInferenceOptions() {
  const settings = getFragmentAudioSettings();
  return {
    // 模型精度必须随 options 下发：主进程缓存键把精度折进 `pm` 段，缺省为
    // 'base'。主窗口传的是 'fp32'/'fp16'/'int8' —— 分片编辑器不传时两边键
    // 永不相等，同一分片的"全局缓存"一次也用不上（每次播放都整段重推）。
    modelPrecision: settings?.modelPrecision || 'fp32',
    nSteps: settings?.previewDiffSteps ?? 32,
    cfg: settings?.previewCfgStrength ?? 3.0,
    cfgRescale: settings?.previewCfgRescale ?? 0.75,
    // 兜底采样器与主窗口/管线默认值（samplers/index.js DEFAULT_SOLVER）保持一致。
    sampler: settings?.previewSampler ?? 'euler',
    qdrift: resolveQDriftDefault(settings, 'previewEnableQDrift'),
    npuDiffBatchSize: 1,
    npuVocoderBatchSize: 1,
    diffStepChunk: settings?.previewDiffStepChunkEnabled !== false,
    // 分块体制：首块 250 帧（5 s）压低首音延迟，稳态 500 帧（10 s）；
    // 上文下限 1 s、上限 2 s，起点吸附音符起点（见 chunkPlan.pickContextStart）。
    diffStepChunkFrames: settings?.previewDiffStepChunkFrames ?? 500,
    diffStepOverlapFrames: settings?.previewDiffStepOverlapFrames ?? 50,
    diffStepFirstChunkFrames: settings?.previewDiffStepFirstChunkFrames ?? 250,
    diffStepContextMaxFrames: settings?.previewDiffStepContextMaxFrames ?? 100,
  };
}

export function getFragmentExportInferenceOptions() {
  const settings = getFragmentAudioSettings();
  return {
    modelPrecision: settings?.modelPrecision || 'fp32',
    nSteps: settings?.exportDiffSteps ?? 32,
    cfg: settings?.exportCfgStrength ?? 3.0,
    cfgRescale: settings?.exportCfgRescale ?? 0.75,
    sampler: settings?.exportSampler ?? 'euler',
    qdrift: resolveQDriftDefault(settings, 'exportEnableQDrift'),
    npuDiffBatchSize: 1,
    npuVocoderBatchSize: 1,
    // 导出与预览走同一套分块引擎（上文条件续接 + 精确提交），但块更大：
    // 1500 帧 = 30 s（注意力矩阵约 144MB/层，每 60 s 音频只有 1 个接缝，
    // 且接缝必落在乐句/音符起点）。导出不做"首块缩短"（那是预览的延迟优化）。
    diffStepChunk: true,
    diffStepChunkFrames: 1500,
    diffStepOverlapFrames: 50,
    diffStepFirstChunkFrames: 0,
    diffStepContextMaxFrames: 100,
  };
}
