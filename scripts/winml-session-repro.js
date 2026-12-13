#!/usr/bin/env node
/**
 * 无界面复现 WinML EP 建会话崩溃，用于判断崩在哪个 EP。
 *
 * 直接复用 worker 的启动顺序：注入 settings 快照 + EP 库快照 → winmlProvider
 * → ortBridge.createSessionWithEps。若进程以 3221225477 (0xC0000005) 退出，
 * 说明就是这条链路崩的；再用 --eps 逐个排除，定位是哪个 provider 库。
 *
 * 用法：
 *   node scripts/winml-session-repro.js                    # 两个 EP 都注册（默认，复现整链）
 *   node scripts/winml-session-repro.js --eps trt          # 只注册 TensorRT-RTX
 *   node scripts/winml-session-repro.js --eps ovino        # 只注册 OpenVINO
 *   node scripts/winml-session-repro.js --eps none         # 不注册 WinML EP（对照组）
 *   node scripts/winml-session-repro.js --model cond_emb.onnx
 *   node scripts/winml-session-repro.js --init             # 跑完整 pipeline.init()（逐个模型建会话）
 *
 * 退出码 3221225477 = 0xC0000005，说明命中同一个原生崩溃点（见 analyze-crash-dump.js）。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const wantEps = arg('eps', 'both');
const modelName = arg('model', 'cond_emb.onnx');
const modelPath = path.join(ROOT, 'onnx_models', 'fp16', modelName);
const wantInit = process.argv.includes('--init');

function appDataDir() {
  return path.join(process.env.APPDATA || '', 'SXSEditor');
}

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(appDataDir(), 'settings.json'), 'utf8'));
  } catch (_) {
    return {};
  }
}

function loadCachedEps() {
  const cachePath = path.join(process.env.APPDATA || '', 'SXSEditor', 'winml-detection-cache.json');
  if (!fs.existsSync(cachePath)) return [];
  const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  return (raw?.data?.readyEps?.list || []).filter((e) => fs.existsSync(e.libraryPath));
}

function filterEps(list) {
  if (wantEps === 'none') return [];
  if (wantEps === 'trt') return list.filter((e) => /NvTensorRTRTX/.test(e.name));
  if (wantEps === 'ovino') return list.filter((e) => /OpenVINO/.test(e.name));
  return list;
}

async function main() {
  if (!wantInit && !fs.existsSync(modelPath)) throw new Error(`模型不存在: ${modelPath}`);

  const all = loadCachedEps();
  const eps = filterEps(all);

  console.log(`[repro] mode   = ${wantInit ? 'pipeline.init' : 'single-session'}`);
  if (!wantInit) console.log(`[repro] model  = ${modelPath}`);
  console.log(`[repro] eps    = ${eps.map((e) => e.name).join(', ') || '(none)'}`);

  // 与 svsWorker 一致：先注入快照，再 require provider / pipeline
  const settings = loadSettings();
  globalThis.__SXS_SETTINGS_SNAPSHOT__ = {
    ...settings,
    winmlEnabled: eps.length > 0,
    inferenceProvider: 'ortnode',
    nativeInferenceBackend: settings.nativeInferenceBackend || 'auto',
    diagnosticMode: true,
  };
  globalThis.__SXS_WINML_EPS__ = eps;
  globalThis.__SXS_NPU_AVAILABLE__ = true;

  if (wantInit) {
    const { OnnxSVSPipeline } = require(path.join(ROOT, 'src', 'inference', 'pipeline', 'index.js'));
    const modelDir = path.join(ROOT, 'onnx_models') + path.sep;
    const t0 = Date.now();
    const pipeline = new OnnxSVSPipeline(modelDir, {
      deviceId: null,
      deviceMode: 'smart',
      modelDeviceMapping: {},
      modelPrecision: 'fp16',
      languageOverride: null,
      inferenceProvider: 'ortnode',
      japaneseVocalization: 'en-phonemes',
      userDataDir: appDataDir(),
    });
    await pipeline.init();
    console.log(`[repro] pipeline.init 成功 ms=${Date.now() - t0} sessions=${Object.keys(pipeline.sessions || {}).join(',')}`);
    console.log(`[repro] sessionEPs=${JSON.stringify(pipeline.sessionEPs)}`);
    try { await pipeline.dispose(); } catch (_) {}
    return;
  }

  const provider = require(path.join(ROOT, 'src', 'inference', 'winml', 'winmlProvider.js'));

  const t0 = Date.now();
  const created = await provider.tryCreateWinMLSession(modelPath, false, true);
  const ms = Date.now() - t0;
  if (!created) {
    console.log(`[repro] 未创建会话（EP 全部失败，属预期内的回退）ms=${ms}`);
    return;
  }
  console.log(`[repro] 会话创建成功 ep=${created.ep} ms=${ms}`);
  try { await created.session.release?.(); } catch (_) {}
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[repro] 失败：', (err && (err.stack || err.message)) || String(err));
    process.exit(1);
  });
