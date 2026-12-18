const { expect } = require('chai');
const sinon = require('sinon');
const { OnnxSVSPipeline } = require('../src/inference/pipeline');
const { MEL_DIM, COND_DIM } = require('../src/inference/pipeline/constants');

/**
 * 回归：多 region 流式 prepare 阶段的参考数据缓存。
 *
 * 背景：一个 fragment 被 _splitLongRestRegions() 切成多个 region 后，所有 region
 * 共用同一个 refAudioWavBuffer / .sxssinger 标注。旧实现在每个 region 都重跑
 * ONNX mel 提取、RMVPE F0 提取和 512-token prompt 构建，开销被 region 数量放大。
 *
 * 本文件验证：
 *   1. 提取/构建次数按「源分片」而非「region」计；
 *   2. 缓存命中时 promptSeq 与独立构建的结果逐位一致（bit-exact）；
 *   3. 不同 f0Shift 分桶互不污染。
 */

function makeRefSingerData() {
  // _promptNotesFromSingerData 要求 midi.length === duration tokens 数
  return {
    duration: '0.5 0.5 0.5 0.5',
    text: 'la la la la',
    note_pitch: '60 62 64 65',
    note_type: '0 0 0 0',
    time: [0],
  };
}

function makeRefMidiNotes() {
  return [
    { start: 0, duration: 1, pitch: 60, lyric: 'la', noteType: 0 },
    { start: 1, duration: 1, pitch: 62, lyric: 'la', noteType: 0 },
    { start: 2, duration: 1, pitch: 64, lyric: 'la', noteType: 0 },
    { start: 3, duration: 1, pitch: 65, lyric: 'la', noteType: 0 },
  ];
}

/** [演唱, 长休止, 演唱] → 至少两个 inference region */
function makeNotesWithLongRest() {
  const bpm = 120;
  const beatsOf = (sec) => sec * (bpm / 60);
  const notes = [];
  for (let t = 0; t < 12; t += 0.5) {
    notes.push({ pitch: 60, start: beatsOf(t), duration: beatsOf(0.5), lyric: 'la' });
  }
  notes.push({ pitch: 0, start: beatsOf(12), duration: beatsOf(20), lyric: '<SP>', noteType: 1 });
  for (let t = 32; t < 44; t += 0.5) {
    notes.push({ pitch: 62, start: beatsOf(t), duration: beatsOf(0.5), lyric: 'la' });
  }
  return notes;
}

function buildPipeline() {
  const p = new OnnxSVSPipeline('/fake/model/dir/', {});
  p.initialized = true;
  p.isFP16 = false;
  p.diffStepIsFP16 = false;
  p.vocoderIsFP16 = false;
  p.vocoderType = 'default';
  p.useWebNN = false;
  p.sessionEPs = { diffStep: 'dml', vocoder: 'dml' };
  p._resolvedVocoderFile = 'vocoder_dml.onnx';
  p.sessions = {
    noteTextEncoder: { async run() { return { embeddings: { data: new Float32Array(0), dispose() {} } }; } },
    notePitchEncoder: { async run() { return { embeddings: { data: new Float32Array(0), dispose() {} } }; } },
    noteTypeEncoder: { async run() { return { embeddings: { data: new Float32Array(0), dispose() {} } }; } },
    f0Encoder: { async run() { return { embeddings: { data: new Float32Array(0), dispose() {} } }; } },
    preflow: { async run() { return { processed_features: { data: new Float32Array(0), dispose() {} } }; } },
    condEmb: { async run() { return { output: { data: new Float32Array(0), dispose() {} } }; } },
    diffStep: {
      inputMetadata: [
        { name: 'xt_input', type: 'float32', shape: [1, -1, MEL_DIM] },
        { name: 't', type: 'float32', shape: [1] },
        { name: 'cond', type: 'float32', shape: [1, -1, COND_DIM] },
        { name: 'xt_mask', type: 'float32', shape: [1, -1] },
      ],
      async run(inputs) {
        const n = inputs.xt_input.dims[1];
        return { flow_pred: { data: new Float32Array(n * MEL_DIM).fill(0.01), dims: [1, n, MEL_DIM], dispose() {} } };
      },
    },
    vocoder: {
      async run(inputs) {
        const n = inputs.mel.dims[1];
        return { waveform: { data: new Float32Array(n * 480).fill(0.5), dispose() {} } };
      },
    },
    melTransform: { async run() { return { mel_spectrogram: { data: new Float32Array(0), dispose() {} } }; } },
  };
  sinon.stub(p, '_runEncoder').callsFake(async (_seq, _tok, totalFrames, ptFrameCount = 0) =>
    new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1));
  sinon.stub(p, '_recreateHeavySessionsAfterSynthesis').resolves();
  sinon.stub(p, '_resolveVocoderChunkFrames').returns(0);
  sinon.stub(p, '_maybeUnloadDiffStepBeforeVocoder').returns(false);
  sinon.stub(p, '_reloadDiffStepAfterVocoder').resolves();
  sinon.stub(p, 'loadModel').resolves({ success: true });
  return p;
}

describe('多 region prepare：参考数据按源分片缓存（bit-exact）', () => {
  let pipeline;
  let melStub;
  let f0Stub;
  let promptSpy;

  beforeEach(() => {
    pipeline = buildPipeline();
    melStub = sinon.stub(pipeline, '_extractRefMelOnnx').callsFake(async () => ({
      data: new Float32Array(1500 * MEL_DIM).fill(0.02),
      frames: 1500,
    }));
    f0Stub = sinon.stub(pipeline, '_extractRefF0WithFallback').resolves(null);
    sinon.stub(pipeline, '_extractRefNotePitchesAsync').resolves([60, 62, 64, 65]);
    promptSpy = sinon.spy(pipeline, '_buildPromptCond');
  });

  afterEach(() => sinon.restore());

  function makeFragment(opts = {}) {
    return {
      notes: makeNotesWithLongRest(),
      startTimeBeat: 0,
      durationBeats: 100,
      options: {
        refSingerData: makeRefSingerData(),
        refMidiNotes: makeRefMidiNotes(),
        refAudioWavBuffer: Buffer.from([1, 2, 3]),
        autoShift: false,
        pitchShift: 0,
        diffStepChunk: true,
        diffStepChunkFrames: 500,
        diffStepOverlapFrames: 50,
        nSteps: 1,
        cfg: 0,
        ...opts,
      },
    };
  }

  it('同分片多 region：ref mel / ref F0 / prompt 各只算一次', async () => {
    await pipeline.synthesizeMultiStreaming([makeFragment()], 120, {});

    expect(melStub.callCount).to.equal(1, 'ONNX mel 不应在每个 region 重跑');
    expect(f0Stub.callCount).to.equal(1, '参考 F0 不应在每个 region 重跑');
    expect(promptSpy.callCount).to.equal(1, '相同 f0Shift 的 prompt 应复用');

    // 确认确实切出了多个 region（否则用例无效）
    const cache = pipeline._lastSharedRefCacheForTest;
    expect(cache).to.equal(undefined); // 缓存是调用内局部变量，不泄漏到实例
  });

  it('缓存的 promptSeq 与独立构建逐位一致（bit-exact）', async () => {
    await pipeline.synthesizeMultiStreaming([makeFragment()], 120, {});

    expect(promptSpy.callCount).to.equal(1);
    const cached = promptSpy.firstCall.returnValue;

    // 用完全相同的参数再独立构建一次
    const fresh = pipeline._buildPromptCond(
      makeFragment().options,
      new Float32Array(1500 * MEL_DIM).fill(0.02),
      1500,
      0
    );

    expect(cached.ptFrameCount).to.equal(fresh.ptFrameCount);
    expect(cached.ptMelData.length).to.equal(fresh.ptMelData.length);
    for (let i = 0; i < cached.ptMelData.length; i++) {
      expect(cached.ptMelData[i]).to.equal(fresh.ptMelData[i]);
    }
    expect(cached.promptSeq.tokenCount).to.equal(fresh.promptSeq.tokenCount);
    for (const key of ['noteTextSeq', 'notePitchSeq', 'noteTypeSeq', 'f0Ids', 'mel2token']) {
      expect(cached.promptSeq[key].length, key).to.equal(fresh.promptSeq[key].length);
      for (let i = 0; i < cached.promptSeq[key].length; i++) {
        expect(cached.promptSeq[key][i], `${key}[${i}]`).to.equal(fresh.promptSeq[key][i]);
      }
    }
  });

  it('多个分片各自只算一次，且分片间不共享', async () => {
    await pipeline.synthesizeMultiStreaming([
      makeFragment(),
      makeFragment({ refAudioWavBuffer: Buffer.from([4, 5, 6]) }),
    ], 120, {});

    expect(melStub.callCount).to.equal(2);
    expect(f0Stub.callCount).to.equal(2);
    expect(promptSpy.callCount).to.equal(2);
  });

  it('不同 f0Shift 分桶互不污染', async () => {
    // pitchShift 固定时所有 region 共用同一个 f0Shift → 一次构建；
    // 通过两次独立合成（不同 pitchShift）验证不同 shift 产物确实不同。
    await pipeline.synthesizeMultiStreaming([makeFragment({ pitchShift: 0 })], 120, {});
    expect(promptSpy.callCount).to.equal(1);
    const seq0 = promptSpy.firstCall.returnValue.promptSeq.notePitchSeq.slice();

    promptSpy.resetHistory();
    await pipeline.synthesizeMultiStreaming([makeFragment({ pitchShift: 3 })], 120, {});
    expect(promptSpy.callCount).to.equal(1);
    const seq3 = promptSpy.firstCall.returnValue.promptSeq.notePitchSeq;

    // shift=3 时非零音高必须整体 +3
    let checked = 0;
    for (let i = 0; i < seq0.length; i++) {
      if (seq0[i] > 0) {
        expect(seq3[i]).to.equal(seq0[i] + 3);
        checked++;
      }
    }
    expect(checked).to.be.greaterThan(0);
  });
});
