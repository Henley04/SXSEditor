#!/usr/bin/env node
/**
 * 无界面重放「同一工程 3 个分片连续合成」，用于复现 preflow.onnx 的原生崩溃。
 *
 * 与 GUI 路径一致：真实 SvsWorkerClient → 真实 worker_threads → 真实 pipeline，
 * 带崩溃安全日志。默认跑 %APPDATA%/SXSEditor 里的设置与 WinML EP 缓存。
 *
 * 用法：
 *   node scripts/repro-synth-loop.js                 # 默认行为
 *   SXS_SERIAL_ENCODERS=1 node scripts/repro-synth-loop.js
 *   SXS_REPRO_ROUNDS=2 node scripts/repro-synth-loop.js   # 连跑两轮
 *
 * 退出码 3221225477 = 命中原生崩溃；worker 日志尾部会给出最后的 run.begin。
 */

'use strict';

// postprocessCurves.js 是 ESM，沿用现有探针脚本的 babel 注册方式。
require('@babel/register')({ presets: ['@babel/preset-env'], ignore: [/node_modules/] });

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const APPDATA = path.join(process.env.APPDATA || '', 'SXSEditor');
const PROJECT = process.env.SXS_REPRO_PROJECT
  || 'D:/Document/waveform/cliper/已导出/ループザルーム - Skelevision - [vocaloader.app].sxsproj';
const ROUNDS = Math.max(1, Number.parseInt(process.env.SXS_REPRO_ROUNDS || '1', 10) || 1);

process.env.SXS_ORT_BRIDGE_PATH = process.env.SXS_ORT_BRIDGE_PATH
  || path.join(ROOT, '.webpack', 'main', 'native', 'ort_bridge.node');

const { SvsWorkerClient } = require(path.join(ROOT, '.webpack', 'main', 'main', 'svsWorkerClient.js'));
const { SAMPLE_RATE } = require(path.join(ROOT, '.webpack', 'main', 'inference', 'pipeline', 'index.js'));
const { buildMelPostprocessPayload } = require(path.join(ROOT, 'src', 'shared', 'postprocessCurves.js'));

function loadJson(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function cachedEps() {
  const raw = loadJson(path.join(APPDATA, 'winml-detection-cache.json'));
  return (raw?.data?.readyEps?.list || []).filter(e => e && fs.existsSync(e.libraryPath));
}

function notesOf(fragment) {
  return (fragment.notes || []).map(n => ({
    start: n.start, duration: n.duration, pitch: n.pitch, lyric: n.lyric,
    noteType: n.noteType || 0, fadeIn: n.fadeIn || 0, fadeOut: n.fadeOut || 0,
  }));
}

function previewOptions(settings) {
  return {
    modelPrecision: 'fp16',
    pitchControl: 'score',
    nSteps: settings.previewDiffSteps ?? 32,
    cfg: settings.previewCfgStrength ?? 3.0,
    cfgRescale: settings.previewCfgRescale ?? 0.7,
    sampler: settings.previewSampler ?? 'stork2',
    diffStepChunk: settings.previewDiffStepChunkEnabled !== false,
    diffStepChunkFrames: settings.previewDiffStepChunkFrames ?? 500,
    diffStepOverlapFrames: settings.previewDiffStepOverlapFrames ?? 50,
    dynamicThresholdEnabled: settings.previewDynamicThresholdEnabled === true,
    dynamicThresholdPercentile: Number.isFinite(settings.previewDynamicThresholdPercentile)
      ? settings.previewDynamicThresholdPercentile : 0.995,
    npuDiffBatchSize: 1,
    npuVocoderBatchSize: 1,
  };
}

(async () => {
  const settings = loadJson(path.join(APPDATA, 'settings.json'));
  const project = loadJson(PROJECT);
  const bpm = project.project?.bpm;
  const fragments = project.fragments || [];
  console.log(`[repro] project=${PROJECT} bpm=${bpm} fragments=${fragments.length}`);
  console.log(`[repro] serialEncoders=${process.env.SXS_SERIAL_ENCODERS || '0'} rounds=${ROUNDS}`);

  const client = new SvsWorkerClient({
    modelDir: path.join(ROOT, 'onnx_models') + path.sep,
    baseModelDir: path.join(ROOT, 'onnx_models') + path.sep,
    pipelineOptions: {
      deviceId: null, deviceMode: 'smart', modelDeviceMapping: {},
      modelPrecision: 'fp16', languageOverride: null, inferenceProvider: 'ortnode',
      japaneseVocalization: 'en-phonemes', userDataDir: APPDATA,
    },
    userDataDir: APPDATA,
    winmlEnabled: true,
    npuAvailable: true,
    winmlEps: cachedEps(),
    settingsSnapshot: settings,
  });

  const t0 = Date.now();
  await client.init();
  console.log(`[repro] init OK ms=${Date.now() - t0} log=${client.workerLogPath}`);

  const opts = previewOptions(settings);
  for (let round = 0; round < ROUNDS; round++) {
    for (let i = 0; i < fragments.length; i++) {
      const frag = fragments[i];
      const notes = notesOf(frag);
      if (!notes.length) continue;
      let melPostprocess = null;
      try {
        melPostprocess = buildMelPostprocessPayload(frag.postprocess, notes, bpm, SAMPLE_RATE, 480);
      } catch (_) { /* 无曲线时跳过 */ }
      const started = Date.now();
      console.log(`[repro] round=${round} frag=${i} notes=${notes.length} begin`);
      const audio = await client.synthesize(notes, bpm, {
        ...opts,
        ...(melPostprocess ? { melPostprocess } : {}),
        onChunkAudio: (c) => {
          if (c?.isLast) console.log(`[repro]   frag=${i} last chunk samples=${c.audio?.length}`);
        },
      });
      console.log(`[repro] round=${round} frag=${i} done ms=${Date.now() - started} samples=${audio?.length}`);
    }
  }
  console.log(`[repro] 全部完成 ms=${Date.now() - t0}`);
  process.exit(0);
})().catch((err) => {
  console.error('[repro] 失败：', (err && (err.stack || err.message)) || String(err));
  process.exit(1);
});
