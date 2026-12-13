#!/usr/bin/env node
/**
 * 探测 TRT-RTX EP 在指定序列长度上跑 diff_step 是否原生崩溃。
 *
 * 背景：崩溃日志显示"某个新帧数的 segment 一进入扩散就 AV（onnxruntime.dll
 * +0x119ebf3）"，怀疑是 TRT-RTX 为该 seq 长度新建 engine/profile 时崩。
 *
 * 自带崩溃安全日志（同步写盘），进程被 AV 杀掉也能看出卡在哪个 seq。
 *
 * 用法：
 *   node scripts/trt-shape-probe.js                 # 默认 [694, 590, 512, 1024]
 *   node scripts/trt-shape-probe.js 694 700 1200    # 指定序列
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const APPDATA = path.join(process.env.APPDATA || '', 'SXSEditor');

const seqs = process.argv.slice(2).map(Number).filter(n => Number.isFinite(n) && n > 0);
const SEQ_LIST = seqs.length ? seqs : [694, 590, 512, 1024];

const LOG_PATH = path.join(APPDATA, 'logs', `trt-shape-probe-${Date.now()}.log`);
const crashLog = require(path.join(ROOT, 'src', 'inference', 'workerCrashLog.js'));
crashLog.install({ logPath: LOG_PATH });
process.env.SXS_ORT_BRIDGE_PATH = process.env.SXS_ORT_BRIDGE_PATH
  || path.join(ROOT, '.webpack', 'main', 'native', 'ort_bridge.node');

function loadEps() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(APPDATA, 'winml-detection-cache.json'), 'utf8'));
    return (raw.data.readyEps.list || []).filter(e => fs.existsSync(e.libraryPath));
  } catch (_) { return []; }
}

(async () => {
  globalThis.__SXS_SETTINGS_SNAPSHOT__ = {
    winmlEnabled: true, nativeInferenceBackend: 'auto', inferenceProvider: 'ortnode',
    deviceMode: 'smart', winmlPreferredEp: '', winmlPreferredDevice: '', diagnosticMode: true,
  };
  globalThis.__SXS_WINML_EPS__ = loadEps();
  globalThis.__SXS_NPU_AVAILABLE__ = true;

  const provider = require(path.join(ROOT, 'src', 'inference', 'winml', 'winmlProvider.js'));
  const { feedsFor } = require(path.join(ROOT, 'src', 'inference', 'winml', 'trtDiagnostic.js')).__test;

  const modelPath = path.join(ROOT, 'onnx_models', 'fp16', 'diff_step_dml.onnx');
  crashLog.note('probe.session.create', { model: path.basename(modelPath) });
  const created = await provider.tryCreateWinMLSession(modelPath, false, true);
  if (!created) {
    crashLog.note('probe.session.failed');
    console.log('未创建会话（TRT-RTX 未选中）');
    process.exit(1);
  }
  crashLog.note('probe.session.ready', { ep: created.ep });

  for (const seq of SEQ_LIST) {
    crashLog.step(`probe.run.begin seq=${seq}`);
    const t0 = Date.now();
    try {
      const out = await created.session.run(feedsFor('diffStep', seq, 'fp16'));
      const tensor = out.flow_pred || Object.values(out)[0];
      crashLog.step(`probe.run.done seq=${seq} ms=${Date.now() - t0} len=${tensor && tensor.data ? tensor.data.length : '?'}`);
      console.log(`seq=${seq} OK ms=${Date.now() - t0}`);
    } catch (err) {
      crashLog.step(`probe.run.error seq=${seq} ${String(err && err.message || err).slice(0, 200)}`);
      console.log(`seq=${seq} FAIL ${err && err.message}`);
    }
  }

  crashLog.note('probe.complete');
  console.log(`全部完成，日志：${LOG_PATH}`);
  process.exit(0);
})().catch((err) => {
  crashLog.note('probe.fatal', { message: String(err && err.message || err) });
  console.error(err);
  process.exit(1);
});
