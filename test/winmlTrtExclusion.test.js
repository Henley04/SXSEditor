'use strict';
/**
 * preflow.onnx 的 EP 选择与 TRT-RTX 排除机制。
 *
 * 历史：preflow 曾在 TRT 例外名单里，因 DML 验证失败而落到 CPU EP。2026-12-13
 * 实测这个组合会稳定触发原生崩溃：CPU preflow 与 TRT-RTX 会话同进程共存时，
 * `preflow.run` 在 onnxruntime.dll+0x119ebf3 读野指针（5+ 份 dump）。把 preflow
 * 也交给 TRT-RTX 后，同工程三分片合成 + 导出全程通过。因此**默认改为走 TRT-RTX**，
 * `SXS_PREFLOW_TRT=0` 保留旧的排除路径做 A/B 对照。
 *
 * 覆盖两层：
 *   1. 行为测试：候选链按 excludeTrtRtx 只剔除 NV，不封杀其它 WinML EP（机制本身仍有效）；
 *   2. 源码守卫：默认不再排除 preflow、excludeTrtRtx 仍会下发、且 preflow 无论
 *      走哪条路都保留 DML 回退，不会静默掉到 CPU。
 */

const fs = require('node:fs');
const path = require('node:path');
const { expect } = require('chai');
const sinon = require('sinon');

const ROOT = path.resolve(__dirname, '..');
const provider = require('../src/inference/winml/winmlProvider');
const winmlCatalog = require('../src/inference/winml/winmlCatalog');
const ortBridge = require('../src/inference/winml/ortBridge');

const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// NV + OpenVINO 两个 EP 都出现在设备表里：ensureEpsRegistered 的 _syncRegisteredFromDevices
// 会因此把两个名字都记为已注册，missing 为空 → 不触碰 WinRT catalog，测试不依赖真机。
const DEVICES = [
  { index: 5, epName: 'NvTensorRTRTXExecutionProvider', deviceType: 'gpu' },
  { index: 6, epName: 'OpenVINOExecutionProvider', deviceType: 'gpu' },
];

describe('WinML 候选链 — TRT-RTX 按模型排除', function () {
  beforeEach(function () {
    sinon.stub(winmlCatalog, 'isPlatformSupported').returns(true);
    sinon.stub(ortBridge, 'ensureBridgeInit').resolves(true);
    sinon.stub(ortBridge, 'listDevices').returns(DEVICES);
    globalThis.__SXS_SETTINGS_SNAPSHOT__ = {
      winmlEnabled: true,
      nativeInferenceBackend: 'auto',
      inferenceProvider: 'ortnode',
    };
    provider.resetEpState();
  });

  afterEach(function () {
    sinon.restore();
    delete globalThis.__SXS_SETTINGS_SNAPSHOT__;
    provider.resetEpState();
  });

  it('默认（智能模式）NV 仍是第一候选', async function () {
    const chain = await provider.getWinmlCandidates(false, false);
    expect(chain.map((c) => c.epName)).to.deep.equal(['NvTensorRTRTXExecutionProvider']);
  });

  it('excludeTrtRtx 时候选链里不再有 NV', async function () {
    const chain = await provider.getWinmlCandidates(false, false, { excludeTrtRtx: true });
    expect(chain).to.deep.equal([]);
  });

  it('只剔除 TRT，不封杀其它 WinML EP（OpenVINO 仍在）', async function () {
    const chain = await provider.getWinmlCandidates(false, true, { excludeTrtRtx: true });
    expect(chain.map((c) => c.epName)).to.deep.equal(['OpenVINOExecutionProvider']);
  });

  it('用户手动指定 NV 时同样被排除', async function () {
    globalThis.__SXS_SETTINGS_SNAPSHOT__.winmlPreferredEp = 'NvTensorRTRTXExecutionProvider';
    const chain = await provider.getWinmlCandidates(false, false, { excludeTrtRtx: true });
    expect(chain).to.deep.equal([]);
  });

  it('排除后没有候选时 tryCreateWinMLSession 返回 null（交给 DML）', async function () {
    const res = await provider.tryCreateWinMLSession('C:/fake/preflow.onnx', false, false, { excludeTrtRtx: true });
    expect(res).to.equal(null);
  });
});

describe('pipeline 接线 — preflow 默认走 TRT-RTX（源码守卫）', function () {
  const src = readSrc('src/inference/pipeline/modelLoader.js');

  it('preflow 在 WinML 白名单内', function () {
    const m = /const WINML_ELIGIBLE_KEYS = new Set\(\[([\s\S]*?)\]\);/.exec(src);
    expect(m, '未找到 WINML_ELIGIBLE_KEYS').to.be.ok;
    expect(m[1]).to.match(/'preflow'/);
  });

  it('默认例外名单为空，SXS_PREFLOW_TRT=0 才恢复旧的排除路径', function () {
    const m = /const TRT_RTX_EXCLUDED_KEYS = new Set\(\s*([\s\S]*?)\s*\);/.exec(src);
    expect(m, '未找到 TRT_RTX_EXCLUDED_KEYS').to.be.ok;
    expect(m[1]).to.match(/SXS_PREFLOW_TRT\s*===\s*'0'/);
    expect(m[1]).to.match(/\?\s*\['preflow'\]\s*:\s*\[\]/);
  });

  it('创建 WinML 会话时把 excludeTrtRtx 传给 provider', function () {
    expect(src).to.match(/const trtRtxExcluded = TRT_RTX_EXCLUDED_KEYS\.has\(sessionKey\)/);
    expect(src).to.match(/tryCreateWinMLSession\([\s\S]{0,220}?excludeTrtRtx:\s*trtRtxExcluded/);
  });

  it('preflow 保留 DML 回退，不会因 TRT 失败直接掉到 CPU', function () {
    // 原条件 !(winmlEligible && !isDiffStepOrVocoder) 会把白名单模型送去 CPU。
    expect(src).not.to.match(/if \(!\(winmlEligible && !isDiffStepOrVocoder\)\)/);
    expect(src).to.match(/if \(!winmlEligible \|\| isDiffStepOrVocoder \|\| trtRtxExcluded \|\| sessionKey === 'preflow'\)/);
  });
});
