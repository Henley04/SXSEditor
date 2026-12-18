'use strict';
/**
 * 第二轮模型输出质量排查的回归测试（2026-12-15）。
 * 覆盖：loudnorm 仅最终一次、JS mel 兜底对齐 mel_transform、F0 曲线查表取整、
 * WSOLA 后缀对齐、worker 日语发声设置、WebNN manual 条件与 vocoder 边界、
 * prompt 小间隙帧对齐、缓存键/固定种子、buildF0FrameSequence 取整。
 */
const fs = require('node:fs');
const path = require('node:path');
const { expect } = require('chai');
const {
  Postprocessing,
  applyFinalOutputGain,
  createMelFilterbank,
  extractMelSpectrogram,
  extractMelSpectrogramAsync,
} = require('../src/inference/pipeline/postprocessing');
const { wsolaCrossfade } = require('../src/inference/pipeline/wsola');
const { TextProcessing } = require('../src/inference/pipeline/textProcessing');
const { Preprocessing } = require('../src/inference/pipeline/preprocessing');
const { AudioSegmentation } = require('../src/inference/pipeline/audioSegmentation');
const { Diffusion } = require('../src/inference/pipeline/diffusion');
const { OnnxSVSPipeline } = require('../src/inference/pipeline/index');
const { MEL_DIM, HOP_SIZE, SAMPLE_RATE } = require('../src/inference/pipeline/constants');

function makeSineMockSessions(amplitude = 0.1) {
  return {
    vocoder: {
      async run(inputs) {
        const frames = inputs.mel.dims[1];
        const n = frames * HOP_SIZE;
        const data = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          data[i] = amplitude * Math.sin(2 * Math.PI * 440 * i / SAMPLE_RATE);
        }
        return { waveform: { type: 'float32', data, dims: [1, 1, n] } };
      },
    },
  };
}

function rms(a) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, a.length));
}

describe('第二轮质量修复回归', () => {
  describe('1. loudnorm 仅作用于最终整条音频', () => {
    it('skipLoudnorm=true 时返回未做 −14 LUFS 归一化的波形；默认仍做一次归一化', async () => {
      const pp = new Postprocessing();
      const frames = 50;
      const mel = new Float32Array(frames * MEL_DIM);
      const raw = await pp.runVocoderChunked(
        makeSineMockSessions(0.1), mel, frames, false, false, 'default', null, false, null, 0, 0, true
      );
      const norm = await pp.runVocoderChunked(
        makeSineMockSessions(0.1), mel, frames, false, false, 'default', null, false, null, 0, 0, false
      );
      // 原始峰值 0.1 < 0.95，normalizePeakTo 不缩放；skip 版本应保留 RMS≈0.0707
      expect(rms(raw)).to.be.closeTo(0.1 / Math.SQRT2, 0.01);
      // 默认路径 loudnorm 会把响度拉到 −14 LUFS，RMS 明显更高
      expect(rms(norm)).to.be.greaterThan(rms(raw) * 1.5);
    });

    it('pipeline 的 vocoder 包装统一传入 skipLoudnorm=true（由合成收尾统一归一化）', async () => {
      const p = new OnnxSVSPipeline('/fake/model/dir/', {});
      p.sessions = { vocoder: {} };
      p.vocoderType = 'default';
      p._resolveVocoderChunkFrames = () => 0;
      p._resolveVocoderOverlapFrames = () => 0;
      p._maybeUnloadDiffStepBeforeVocoder = () => false;
      p._reloadDiffStepAfterVocoder = async () => {};
      p._postprocessMel = (m) => m;
      let captured = null;
      p._postprocessing.runVocoderChunked = async (...args) => {
        captured = args;
        return new Float32Array(16);
      };
      await p._runVocoderChunked(new Float32Array(16), 2);
      expect(captured).to.be.an('array');
      expect(captured[11], '第 12 个参数 skipLoudnorm').to.equal(true);
    });

    it('applyFinalOutputGain 可在最终成品上统一应用一次峰值/响度归一化', () => {
      const a = new Float32Array(SAMPLE_RATE);
      for (let i = 0; i < a.length; i++) a[i] = 0.05 * Math.sin(2 * Math.PI * 440 * i / SAMPLE_RATE);
      const before = rms(a);
      applyFinalOutputGain(a, SAMPLE_RATE);
      expect(rms(a)).to.be.greaterThan(before * 2);
      expect(Number.isFinite(a[0])).to.equal(true);
    });
  });

  describe('2. JS mel fallback 与 mel_transform 特征对齐', () => {
    it('Slaney filterbank 与导出 ONNX mel_basis 第一行常数一致', () => {
      const fb = createMelFilterbank(128, 1920, 24000, 0, 12000);
      const bins = 1920 / 2 + 1;
      // 导出的 mel_transform.onnx 常量 mel_basis[0, 0:5]
      expect(fb[0]).to.be.closeTo(0, 1e-8);
      expect(fb[1]).to.be.closeTo(0.01789356, 1e-6);
      expect(fb[2]).to.be.closeTo(0.03578712, 1e-6);
      expect(fb[3]).to.be.closeTo(0.02198925, 1e-6);
      expect(fb[4]).to.be.closeTo(0.00409569, 1e-6);
      expect(fb.length).to.equal(128 * bins);
    });

    it('静音输入 1s 输出 50 帧且标准化值恒为 (log(1e-5)-MEAN)/√VAR ≈ -2.3108', () => {
      const mel = extractMelSpectrogram(new Float32Array(24000), 24000);
      expect(mel.frames).to.equal(50);
      const expected = (Math.log(1e-5) + 4.92) / Math.sqrt(8.14);
      for (const v of mel.data) {
        expect(v).to.be.closeTo(expected, 1e-3);
      }
    });

    it('1920 点混合基 FFT 对 440Hz 正弦产生集中在正确 mel bin 的有效能量（无 NaN）', () => {
      const n = 24000;
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) a[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SAMPLE_RATE);
      const mel = extractMelSpectrogram(a, SAMPLE_RATE);
      expect(mel.frames).to.equal(50);
      const sums = new Float64Array(128);
      for (let f = 0; f < mel.frames; f++) {
        for (let m = 0; m < 128; m++) {
          const v = mel.data[f * 128 + m];
          expect(Number.isFinite(v), `mel[${f},${m}]`).to.equal(true);
          sums[m] += v;
        }
      }
      let best = 0;
      for (let m = 1; m < 128; m++) if (sums[m] > sums[best]) best = m;
      // 440 Hz 在 Slaney 128 带、0..12000Hz 对应 bin 16
      expect(best).to.equal(16);
      expect(sums[best] / mel.frames).to.be.greaterThan(0);
    });

    it('异步版与同步版结果逐元素一致', async () => {
      const n = 24000;
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        a[i] = 0.3 * Math.sin(2 * Math.PI * 220 * i / SAMPLE_RATE) + 0.1 * Math.sin(2 * Math.PI * 880 * i / SAMPLE_RATE);
      }
      const sync = extractMelSpectrogram(a, SAMPLE_RATE);
      const asyncRes = await extractMelSpectrogramAsync(a, SAMPLE_RATE);
      expect(asyncRes.frames).to.equal(sync.frames);
      for (let i = 0; i < sync.data.length; i++) {
        expect(asyncRes.data[i]).to.be.closeTo(sync.data[i], 1e-6);
      }
    });
  });

  describe('3. pitchCurveF0 查表不再滞后 1 帧', () => {
    it('BPM=90 第 2 拍音符（非整数帧）首帧读取 round 后的曲线帧', () => {
      const tp = new TextProcessing();
      const prep = new Preprocessing(tp);
      const curve = new Float32Array(400);
      for (let i = 0; i < curve.length; i++) curve[i] = 100 + i;
      const notes = [0, 1, 2, 3].map(b => ({ start: b, duration: 1, pitch: 60, lyric: 'la' }));
      const seq = prep.notesToSequences(notes, 90, null, curve, 0, 0);
      const fps = SAMPLE_RATE / HOP_SIZE;
      const startFrame = Math.round((2 * 60 / 90) * fps); // 67
      expect(seq.f0Hz[startFrame]).to.be.closeTo(100 + startFrame, 1e-3);
    });

    it('buildF0FrameSequence 帧区间与 notesToSequences 同样使用 round', () => {
      const tp = new TextProcessing();
      const prep = new Preprocessing(tp);
      const notes = [{ start: 2, duration: 1, pitch: 69 }]; // BPM 90 → startFrame=round(66.67)=67
      const f0 = prep.buildF0FrameSequence(notes, 90, null, null);
      expect(f0[66]).to.equal(0);
      expect(f0[67]).to.be.closeTo(440, 0.5);
    });
  });

  describe('4. WSOLA 后缀沿用同一对齐时间轴', () => {
    it('bestOff != 0 时 overlap 末端到 suffix 无相位跳变', () => {
      const O = 400;
      const n1 = 600;
      const n2 = 600;
      const phaseShift = 14;
      const sig = (t) => Math.sin(2 * Math.PI * 440 * t / SAMPLE_RATE)
        + 0.5 * Math.sin(2 * Math.PI * 700 * t / SAMPLE_RATE);
      const prevTail = new Float32Array(n1);
      const currHead = new Float32Array(n2);
      // currHead 从 overlap 起点开始，但与 prev 存在 phaseShift 采样相位差
      for (let i = 0; i < n1; i++) prevTail[i] = sig(4000 + i);
      const ovStart = n1 - O;
      for (let i = 0; i < n2; i++) currHead[i] = sig(4000 + ovStart + phaseShift + i);
      const result = wsolaCrossfade(prevTail, currHead, O, SAMPLE_RATE);
      expect(result.length).to.equal(n1 + n2 - O);
      // suffix 应与 prevTail 的连续时间轴 sig(4000 + n1 + i) 一致（而非多出 phaseShift）
      let maxDev = 0;
      for (let i = 0; i < 80; i++) {
        const dev = Math.abs(result[n1 + i] - sig(4000 + n1 + i));
        if (dev > maxDev) maxDev = dev;
      }
      expect(maxDev).to.be.lessThan(0.05);
    });
  });

  describe('5. 日语发声设置（含 worker 路径）', () => {
    it('pipeline.setJapaneseVocalization 更新 TextProcessing/缓存键来源并清空缓存', () => {
      const p = new OnnxSVSPipeline('/fake/model/dir/', { japaneseVocalization: 'en-phonemes' });
      p._synthCacheMap = new Map([['x', {}]]);
      p._segCacheMap = new Map([['y', {}]]);
      const r = p.setJapaneseVocalization('hybrid');
      expect(r.japaneseVocalization).to.equal('hybrid');
      expect(p._japaneseVocalization).to.equal('hybrid');
      expect(p._textProcessing.japaneseVocalization).to.equal('hybrid');
      expect(p._audioSegmentation.japaneseVocalization).to.equal('hybrid');
      expect(p._synthCacheMap).to.equal(null);
      expect(p._segCacheMap).to.equal(null);
    });

    it('worker/client/settingsIpc 三处接线齐备', () => {
      const worker = fs.readFileSync(path.join(__dirname, '..', 'src/inference/svsWorker.js'), 'utf8');
      const client = fs.readFileSync(path.join(__dirname, '..', 'src/main/svsWorkerClient.js'), 'utf8');
      const settings = fs.readFileSync(path.join(__dirname, '..', 'src/main/settingsIpc.js'), 'utf8');
      expect(worker).to.contain("case 'setJapaneseVocalization'");
      expect(client).to.contain('setJapaneseVocalization(value)');
      expect(settings).to.contain('pipeline.setJapaneseVocalization');
      expect(settings).to.contain('CACHE_AFFECTING_KEYS');
    });
  });

  describe('6 & 7. WebNN 路径条件与 vocoder 边界修复（源码守卫）', () => {
    it('WebNN manual 模式清零 note_pitch，仅保留 F0（单段 + batch）', () => {
      const single = fs.readFileSync(path.join(__dirname, '..', 'src/inference/webnn/preprocessing.js'), 'utf8');
      const batch = fs.readFileSync(path.join(__dirname, '..', 'src/inference/webnn/index.js'), 'utf8');
      expect(single).to.match(/if \(!scoreMode\) \{[\s\S]*?pitchIds\.fill\(0n\)/);
      expect(batch).to.match(/if \(!scoreMode\) \{[\s\S]*?pitchIds\.fill\(0n\)/);
    });

    it('WebNN vocoder 使用完整样本边界、上文 context、WSOLA 与完整总长', () => {
      const seg = fs.readFileSync(path.join(__dirname, '..', 'src/inference/webnn/audioSegmentation.js'), 'utf8');
      const post = fs.readFileSync(path.join(__dirname, '..', 'src/inference/webnn/postprocessing.js'), 'utf8');
      expect(seg).to.contain('_wsolaCrossfade');
      expect(seg).to.contain('usableLen');
      expect(seg).to.contain('contextFrames');
      expect(post).to.contain('new Float32Array(totalSamples)');
    });
  });

  describe('8. prompt 小间隙按帧网格保留，不累积压缩时间轴', () => {
    it('多个 0.015s 小间隙（<0.02s）仍按各自帧位插入休止', () => {
      const tp = new TextProcessing();
      const prep = new Preprocessing(tp);
      const sd = {
        text: 'la la la la', duration: '0.4 0.4 0.4 0.4',
        note_pitch: '60 62 64 65', note_type: '2 2 2 2', f0: '', time: [0],
      };
      // bpm=150 → 1 beat=0.4s；每个音符起点后移 0.0375 beat=0.015s
      const midi = [
        { lyric: 'la', pitch: 60, start: 0, duration: 1 },
        { lyric: 'la', pitch: 62, start: 1.0375, duration: 1 },
        { lyric: 'la', pitch: 64, start: 2.075, duration: 1 },
        { lyric: 'la', pitch: 65, start: 3.1125, duration: 1 },
      ];
      const out = prep.buildPromptSequence(sd, midi, null, new Float32Array(100 * MEL_DIM), 100, { maxPromptFrames: 100 });
      expect(out.promptSeq).to.be.an('object');
      expect(out.promptSeq.mel2token.length).to.equal(100);
      const firstFrameOfPitch = (pitch) => {
        for (let f = 0; f < out.promptSeq.mel2token.length; f++) {
          const ti = out.promptSeq.mel2token[f];
          if (out.promptSeq.notePitchSeq[ti] === pitch) return f;
        }
        return -1;
      };
      expect(firstFrameOfPitch(60)).to.equal(0);
      expect(firstFrameOfPitch(62)).to.equal(21); // round(0.415*50)=21，旧实现为 20
      expect(firstFrameOfPitch(64)).to.equal(42); // round(0.83*50)=42，旧实现为 40
      expect(firstFrameOfPitch(65)).to.equal(62); // round(1.245*50)=62，旧实现为 60
    });
  });

  describe('9. 缓存键、RNG 与固定种子', () => {
    it('输出/声码器/日语设置进入缓存键', () => {
      const seg = new AudioSegmentation();
      const notes = [{ start: 0, duration: 1, lyric: 'la', pitch: 60 }];
      const base = seg.computeMelCacheKey(notes, 120, {});
      expect(seg.computeMelCacheKey(notes, 120, { japaneseVocalization: 'jp-lora' })).to.not.equal(base);
      expect(seg.computeMelCacheKey(notes, 120, { enableLoudnormFinal: false })).to.not.equal(base);
      expect(seg.computeMelCacheKey(notes, 120, { enableAntiAliasing: true })).to.not.equal(base);
      expect(seg.computeMelCacheKey(notes, 120, { vocoderChunkFrames: 500 })).to.not.equal(base);
      expect(seg.computeMelCacheKey(notes, 120, { vocoderOverlapFrames: 64 })).to.not.equal(base);
    });

    it('advanceNoise 精确消耗与 randomNoise 相同次数的 RNG，保证部分缓存命中噪声一致', () => {
      const d = new Diffusion();
      d.setNoiseSeed(12345);
      d.randomNoise(10, 128);
      const nextRef = Array.from(d.randomNoise(5, 128).data);

      d.setNoiseSeed(12345);
      d.advanceNoise(10, 128);
      const nextAdv = Array.from(d.randomNoise(5, 128).data);

      expect(nextAdv).to.deep.equal(nextRef);
    });
  });
});
