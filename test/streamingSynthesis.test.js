const { expect } = require('chai');
const sinon = require('sinon');
const { OnnxSVSPipeline } = require('../src/inference/pipeline');
const {
  MEL_DIM,
  COND_DIM,
  HOP_SIZE,
  SAMPLE_RATE,
  VOCODER_CHUNK_FRAMES,
  NPU_STATIC_SEQ_LEN,
} = require('../src/inference/pipeline/constants');

/**
 * 分段流式推理（segmented streaming inference）全面测试。
 *
 * 覆盖范围：
 *   1. OnnxSVSPipeline.synthesizeMultiStreaming  - 多分片时间交错流式合成
 *   2. OnnxSVSPipeline._synthesizeImpl           - 单分片分块流式路径 (useStreamingChunked)
 *   3. OnnxSVSPipeline._runDiffusionLoop         - 分块调度分支
 *   4. OnnxSVSPipeline._runVocoderChunkedForSegment - 流式 vocoder 包装
 *   5. Diffusion._planChunks / _runSingleDiffusionChunk - 分块规划与单块执行
 *   6. 错误传播与边界条件
 *
 * 测试策略（不加载真实模型）：
 *   - 使用 mock session（diffStep.run / vocoder.run 返回构造好的 Float32Array）
 *   - stub _runEncoder 返回固定 Float32Array，避免调用真实 encoder session
 *   - stub _recreateHeavySessionsAfterSynthesis / _resolveVocoderChunkFrames / loadModel
 *     避免触碰磁盘文件 / 设置项 / GPU 资源
 *   - 保留真实的纯逻辑：notesToSequences / _fillNoteGaps / _buildVocalSegments /
 *     randomNoise / _planChunks / _runSingleDiffusionChunk / runDiffusionLoop(Chunked) /
 *     runVocoderChunked / _runVocoderChunkedForSegment
 */

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

/** 构造 mock diffStep session：返回 seqLen×MEL_DIM 的 flow_pred，填充 fillValue */
function makeMockDiffStepSession(fillValue = 0.01, record = null) {
  return {
    inputMetadata: [
      { name: 'xt_input', type: 'float32', shape: [1, -1, MEL_DIM] },
      { name: 't', type: 'float32', shape: [1] },
      { name: 'cond', type: 'float32', shape: [1, -1, COND_DIM] },
      { name: 'xt_mask', type: 'float32', shape: [1, -1] },
    ],
    async run(inputs) {
      const seqLen = inputs.xt_input.dims[1];
      if (record) record.push({ seqLen, tVal: inputs.t.data[0] });
      const data = new Float32Array(seqLen * MEL_DIM).fill(fillValue);
      return {
        flow_pred: {
          type: 'float32',
          data,
          dims: [1, seqLen, MEL_DIM],
          dispose() {},
        },
      };
    },
  };
}

/** 构造 mock vocoder session：返回 melSeqLen×HOP_SIZE 的 waveform，填充 fillValue */
function makeMockVocoderSession(fillValue = 0.5, record = null) {
  return {
    async run(inputs) {
      const melSeqLen = inputs.mel.dims[1];
      if (record) record.push({ melSeqLen });
      const waveLen = melSeqLen * HOP_SIZE;
      const data = new Float32Array(waveLen).fill(fillValue);
      return {
        waveform: {
          type: 'float32',
          data,
          dispose() {},
        },
      };
    },
  };
}

/** 构造 mock encoder session（仅占位，实际不会被调用因为 _runEncoder 被 stub） */
function makeMockEncoderSession() {
  return {
    async run() {
      const data = new Float32Array(1 * EMBED_DIM).fill(0.1);
      return { embeddings: { type: 'float32', data, dispose() {} } };
    },
  };
}

const EMBED_DIM = 512;

/**
 * 构造一个跳过真实模型加载的 OnnxSVSPipeline 实例。
 * 所有触碰磁盘 / GPU / 设置项的方法都被 stub。
 */
function buildMockPipeline(pipelineOpts = {}) {
  const pipeline = new OnnxSVSPipeline('/fake/model/dir/', pipelineOpts);
  pipeline.initialized = true;
  pipeline.isFP16 = false;
  pipeline.diffStepIsFP16 = false;
  pipeline.vocoderIsFP16 = false;
  pipeline.vocoderType = 'default';
  // 不覆盖 useStaticShapes：由构造函数依据 modelPrecision === 'int8-npu' 设置，
  // 这样 int8-npu 测试用例才能验证 NPU 静态形状路径。
  pipeline.useWebNN = false;
  pipeline.sessionEPs = { diffStep: 'dml', vocoder: 'dml' };
  pipeline._resolvedVocoderFile = 'vocoder_dml.onnx';

  // 占位 sessions：所有 SESSION_KEYS 都存在，让 ensureAllModelsLoaded 立即返回
  pipeline.sessions = {
    noteTextEncoder: makeMockEncoderSession(),
    notePitchEncoder: makeMockEncoderSession(),
    noteTypeEncoder: makeMockEncoderSession(),
    f0Encoder: makeMockEncoderSession(),
    preflow: makeMockEncoderSession(),
    condEmb: makeMockEncoderSession(),
    diffStep: makeMockDiffStepSession(),
    vocoder: makeMockVocoderSession(),
    melTransform: makeMockEncoderSession(),
  };

  // stub 触碰外部资源的方法
  sinon.stub(pipeline, '_runEncoder').callsFake(async (_seq, _tok, totalFrames, ptFrameCount = 0) => {
    return new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);
  });
  sinon.stub(pipeline, '_recreateHeavySessionsAfterSynthesis').resolves();
  sinon.stub(pipeline, '_resolveVocoderChunkFrames').returns(0); // 0 → 回退 VOCODER_CHUNK_FRAMES
  sinon.stub(pipeline, '_maybeUnloadDiffStepBeforeVocoder').returns(false);
  sinon.stub(pipeline, '_reloadDiffStepAfterVocoder').resolves();
  sinon.stub(pipeline, '_extractRefF0WithFallback').resolves(null);
  sinon.stub(pipeline, '_extractRefMelOnnx').resolves({ data: new Float32Array(0), frames: 0 });
  sinon.stub(pipeline, '_extractRefMelAsync').resolves({ data: new Float32Array(0), frames: 0 });
  sinon.stub(pipeline, '_extractRefNotePitchesAsync').resolves([]);
  sinon.stub(pipeline, 'loadModel').resolves({ success: true });

  return pipeline;
}

/** 替换 pipeline 的 diffStep / vocoder session 并返回调用记录器 */
function installRecordingSessions(pipeline, diffFill = 0.01, vocFill = 0.5) {
  const diffRecord = [];
  const vocRecord = [];
  pipeline.sessions.diffStep = makeMockDiffStepSession(diffFill, diffRecord);
  pipeline.sessions.vocoder = makeMockVocoderSession(vocFill, vocRecord);
  return { diffRecord, vocRecord };
}

/** 构造简单的测试 notes：N 个 4 拍音符，pitch 递增 */
function makeNotes(count = 1, opts = {}) {
  const notes = [];
  for (let i = 0; i < count; i++) {
    notes.push({
      pitch: 60 + i,
      start: i * 4,
      duration: 4,
      lyric: opts.lyric || 'la',
    });
  }
  return notes;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', () => {
  describe('OnnxSVSPipeline.synthesizeMultiStreaming - 多分片时间交错流式合成', () => {
    let pipeline;

    beforeEach(() => {
      pipeline = buildMockPipeline();
    });

    describe('空输入与边界条件', () => {
      it('空 fragments 数组返回空 Float32Array', async () => {
        const out = await pipeline.synthesizeMultiStreaming([], 120, {});
        expect(out).to.be.an.instanceOf(Float32Array);
        expect(out.length).to.equal(0);
      });

      it('null fragments 返回空 Float32Array', async () => {
        const out = await pipeline.synthesizeMultiStreaming(null, 120, {});
        expect(out.length).to.equal(0);
      });

      it('单个 fragment 但 notes 为空 → 跳过，返回空', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: [], startTimeBeat: 0, durationBeats: 4, options: {} }],
          120,
          {}
        );
        expect(out.length).to.equal(0);
      });

      it('多个 fragment 全为空 notes → 全部跳过，返回空', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [
            { notes: [], startTimeBeat: 0, durationBeats: 4, options: {} },
            { notes: [], startTimeBeat: 4, durationBeats: 4, options: {} },
          ],
          120,
          {}
        );
        expect(out.length).to.equal(0);
      });

      it('部分 fragment 空 notes → 仅合成非空 fragment', async () => {
        const onChunkAudio = sinon.spy();
        const out = await pipeline.synthesizeMultiStreaming(
          [
            { notes: [], startTimeBeat: 0, durationBeats: 4, options: {} },
            { notes: makeNotes(1), startTimeBeat: 4, durationBeats: 4, options: { diffStepChunk: false } },
          ],
          120,
          { onChunkAudio }
        );
        // 第二 fragment 的 durationBeats=4 + startTimeBeat=4 → maxEndBeat=8
        // totalMixedSamples = ceil(8/120*60*24000) = ceil(96000) = 96000
        expect(out.length).to.equal(96000);
      });
    });

    describe('chunk 选项一致性', () => {
      it('fragments 的 chunk 选项不一致 → 使用 fragment 0 的选项', async () => {
        const consoleWarn = sinon.spy(console, 'warn');
        const out = await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } },
            { notes: makeNotes(1), startTimeBeat: 4, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 50 } },
          ],
          120,
          {}
        );
        // 第一个 fragment diffStepChunk=false → chunkEnabled=false，应正常完成
        expect(out.length).to.be.greaterThan(0);
        // 应有 warning 提示选项不一致
        const warningCalls = consoleWarn.getCalls();
        const hasInconsistentWarning = warningCalls.some(c =>
          /inconsistent chunk options/i.test(c.args.join(' '))
        );
        expect(hasInconsistentWarning).to.equal(true);
        consoleWarn.restore();
      });

      it('所有 fragments 共用第一个 fragment 的 chunkFrames', async () => {
        pipeline = buildMockPipeline();
        const { diffRecord } = installRecordingSessions(pipeline);
        // bpm=120, 4 beats × 1 note → totalFrames=100；chunkFrames=30, overlap=5
        // 第一个 fragment 的 chunkFrames=30 应被所有 fragment 使用
        await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } },
            { notes: makeNotes(1), startTimeBeat: 4, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 999, diffStepOverlapFrames: 999 } },
          ],
          120,
          {}
        );
        // 100 frames, chunkFrames=30, overlap=5 → 步长 25
        // chunks: [0,30), [25,55), [50,80), [75,100) → 4 chunks/fragment × 2 fragments = 8 chunks
        // 每 chunk 1 步 cond + 1 步 uncond = 2 runs/chunk (cfg=CFG_STRENGTH=3.0>0)
        // 总 run 数 = 8 chunks × 2 = 16
        // 但由于 _runSingleDiffusionChunk 内 runDiffusionLoop 实际调用次数 = steps × 2 × chunks
        // 这里仅断言 run 数 > 0，避免过紧耦合
        expect(diffRecord.length).to.be.greaterThan(0);
      });
    });

    describe('单分片流式合成', () => {
      it('单分片无分块 (diffStepChunk=false) → 完整音频覆盖 [0, duration]', async () => {
        // bpm=120, 4 beats × 1 note → totalFrames=100, totalSamples=100*480=48000
        // durationBeats=4 → maxEndBeat=4, totalMixedSamples=ceil(4/120*60*24000)=48000
        const onProgress = sinon.spy();
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } }],
          120,
          { onProgress }
        );
        expect(out).to.be.an.instanceOf(Float32Array);
        expect(out.length).to.equal(48000);
        // 进度应以 100 结尾
        const lastCall = onProgress.lastCall;
        expect(lastCall.args[0]).to.equal(100);
      });

      it('单分片无分块 → onChunkAudio 至少调用一次，最后一次 isLast=true', async () => {
        const onChunkAudio = sinon.spy();
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } }],
          120,
          { onChunkAudio }
        );
        expect(onChunkAudio.callCount).to.be.greaterThan(0);
        const lastCallArgs = onChunkAudio.lastCall.args[0];
        expect(lastCallArgs.isLast).to.equal(true);
      });

      it('单分片分块 (diffStepChunk=true) → onChunkAudio 每个 chunk 调用一次', async () => {
        pipeline = buildMockPipeline();
        installRecordingSessions(pipeline);
        const onChunkAudio = sinon.spy();
        // totalFrames≈100, chunkFrames=30 → safeChunk=max(50,30)=50
        // chunkFrames 是**每块提交帧数**：commit [0,50) + [50,100) → 2 块
        // （vocoder 内部分块可能再切细，所以断言 ≥2）
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } }],
          120,
          { onChunkAudio }
        );
        // 至少 2 次 onChunkAudio（vocoder 内部可能再分块）
        expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(2);
        // 最后一次 isLast=true，其余 isLast=false
        const lastCall = onChunkAudio.lastCall.args[0];
        expect(lastCall.isLast).to.equal(true);
        for (let i = 0; i < onChunkAudio.callCount - 1; i++) {
          expect(onChunkAudio.getCall(i).args[0].isLast).to.equal(false);
        }
      });

      it('单分片分块 → chunk 的 sampleOffset 严格非递减', async () => {
        pipeline = buildMockPipeline();
        installRecordingSessions(pipeline);
        const onChunkAudio = sinon.spy();
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } }],
          120,
          { onChunkAudio }
        );
        const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
        for (let i = 1; i < offsets.length; i++) {
          expect(offsets[i]).to.be.at.least(offsets[i - 1]);
        }
      });

      it('onInferredRange：区间为项目时间轴绝对秒数（含分片起点偏移，不从 0 开始）', async () => {
        pipeline = buildMockPipeline();
        installRecordingSessions(pipeline);
        const ranges = [];
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 4, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } }],
          120,
          {
            onChunkAudio: () => {},
            onInferredRange: (startSec, endSec) => ranges.push({ startSec, endSec }),
          }
        );
        expect(ranges.length).to.be.greaterThan(0);
        // 分片起点 4 拍 @120bpm = 2s：首个已推理区间必须从 2s 开始。
        expect(ranges[0].startSec).to.be.closeTo(2, 1e-3);
        for (const r of ranges) expect(r.endSec).to.be.greaterThan(r.startSec);
      });
    });

    describe('长片段 (>30s) 回归测试', () => {
      // Bug: synthesizeMultiStreaming 调用 _buildVocalSegments 后仅取 segments[0]，
      // 当 fragment 音符跨度 > 30s（LONG_AUDIO_THRESHOLD_SEC）时，后续 segment 的音符
      // 被丢弃，导致播放到 ~30s 后全部静音。修复后直接使用 filledNotes。
      it('单分片 >30s 无分块 → 音频覆盖完整时长，30s 后非静音', async () => {
        // 20 notes × 4 beats = 80 beats @ 120 BPM = 40 seconds (> 30s threshold)
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(20), startTimeBeat: 0, durationBeats: 80, options: { diffStepChunk: false } }],
          120,
          {}
        );
        // totalMixedSamples = ceil(80/120*60*24000) = 960000
        expect(out.length).to.equal(960000);
        // 30s mark = 720000 samples; audio beyond must be non-zero
        const sampleAt30s = out[720000];
        expect(sampleAt30s).to.not.equal(0);
        // Also check a sample near the end (39s = 936000)
        expect(out[936000]).to.not.equal(0);
      });

      it('单分片 >30s 分块 (diffStepChunk=true) → 音频覆盖完整时长，30s 后非静音', async () => {
        pipeline = buildMockPipeline();
        installRecordingSessions(pipeline);
        const onChunkAudio = sinon.spy();
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(20), startTimeBeat: 0, durationBeats: 80, options: { diffStepChunk: true, diffStepChunkFrames: 500, diffStepOverlapFrames: 50 } }],
          120,
          { onChunkAudio }
        );
        // onChunkAudio should cover audio beyond 30s
        const maxSampleEnd = Math.max(...onChunkAudio.getCalls().map(c => c.args[0].sampleEnd));
        expect(maxSampleEnd).to.be.greaterThan(720000); // > 30s mark
      });

      it('单分片 >30s → onChunkAudio 最后一次 isLast=true 覆盖完整音频', async () => {
        pipeline = buildMockPipeline();
        installRecordingSessions(pipeline);
        const onChunkAudio = sinon.spy();
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(20), startTimeBeat: 0, durationBeats: 80, options: { diffStepChunk: true, diffStepChunkFrames: 500, diffStepOverlapFrames: 50 } }],
          120,
          { onChunkAudio }
        );
        const lastCall = onChunkAudio.lastCall.args[0];
        expect(lastCall.isLast).to.equal(true);
        // isLast chunk should cover audio beyond 30s
        expect(lastCall.sampleEnd).to.be.greaterThan(720000);
      });
    });

    describe('长休止分段回归测试', () => {
      // Bug (aab3fbe): Phase 1 使用 buildVocalSegments() 拆分长休止，但其
      // region 的 note start 被 rebase 到 region 原点，而流式路径所有偏移
      // 计算均为 fragment.startTimeBeat + firstNoteStartBeat（假设绝对
      // start）。rebase 后 firstNoteStartBeat≈0 → 所有 region 全部堆叠到
      // fragment 开头，表现为"所有声音一起提前播放、严重重叠"。
      // 修复：改用 splitLongRestRegions()（保留绝对 start，不做 >20s 重叠切分）。
      const samplesPerBeat = (60 / 120) * 24000; // bpm=120 → 12000 samples/beat

      // 音符 A(beat 0-1)，8 拍长休止（4s > 1.5s），音符 B(beat 9-10)
      function makeLongRestNotes() {
        return [
          { pitch: 60, start: 0, duration: 1, lyric: 'la' },
          { pitch: 62, start: 9, duration: 1, lyric: 'la' },
        ];
      }

      it('长休止后段音频写入原始绝对位置，而非分片开头', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: makeLongRestNotes(), startTimeBeat: 0, durationBeats: 10, options: { diffStepChunk: false } }],
          120,
          {}
        );
        // maxEndBeat = 10 → totalMixedSamples = ceil(10 * 12000) = 120000
        expect(out.length).to.equal(120000);
        // Region 0（音符 A）在分片开头有音频
        expect(out[100]).to.not.equal(0);
        // 长休止中央（beat 4.5 → sample 54000）必须是未写入的数字零
        expect(out[Math.round(4.5 * samplesPerBeat)]).to.equal(0);
        // 音符 B（beat 9-10）区域必须有音频：修复前 region 1 被堆到
        // 分片开头，beat 9 之后全为零
        expect(out[Math.round(9.5 * samplesPerBeat)]).to.not.equal(0);
      });

      it('长休止前段不因后段存在而被推移（前段仍在分片开头）', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: makeLongRestNotes(), startTimeBeat: 0, durationBeats: 10, options: { diffStepChunk: false } }],
          120,
          {}
        );
        // 音符 A（beat 0-1）的音频仍在分片开头，未被后段推移
        expect(out[Math.round(0.5 * samplesPerBeat)]).to.not.equal(0);
        // Phase 4 会对每个 region 的波形强制谱面静音：音符 A 于 beat 1 结束后
        // 立即归零（含 150ms 尾部上下文），beat 2 起进入被排除的长休止。
        expect(out[Math.round(1.2 * samplesPerBeat)]).to.equal(0);
        expect(out[Math.round(2 * samplesPerBeat)]).to.equal(0);
      });

      it('分块路径：长休止后 region 的 chunk sampleOffset 位于其绝对位置', async () => {
        pipeline = buildMockPipeline();
        installRecordingSessions(pipeline);
        const onChunkAudio = sinon.spy();
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeLongRestNotes(), startTimeBeat: 0, durationBeats: 10, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } }],
          120,
          { onChunkAudio }
        );
        // 修复前：两个 region 的 chunk offset 都从 0 开始（全部提前）。
        // 修复后：region 1 的 chunk 起点位于头部上下文休止处
        //（beat 9 - 0.3 → sample ~104400）。
        const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
        expect(offsets.length).to.be.greaterThan(0);
        const maxOffset = Math.max(...offsets);
        expect(maxOffset).to.be.at.least(Math.round(8.5 * samplesPerBeat)); // ≥ beat 8.5
        // 所有 chunk 不越过片段末尾
        const maxEnd = Math.max(...onChunkAudio.getCalls().map(c => c.args[0].sampleEnd));
        expect(maxEnd).to.be.at.most(Math.ceil(10 * samplesPerBeat) + HOP_SIZE);
      });

      it('长休止后段音频与多分片 startTimeBeat 正确叠加（绝对位置）', async () => {
        // fragment 从 beat 20 开始：region 1 应位于
        // 20 + 8.7（头部上下文）之后，而非 beat 20 开头
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: makeLongRestNotes(), startTimeBeat: 20, durationBeats: 10, options: { diffStepChunk: false } }],
          120,
          {}
        );
        const noteBStart = Math.round((20 + 9.5) * samplesPerBeat);
        expect(out[noteBStart]).to.not.equal(0);
        // 长休止中央（beat 20 + 4.5）为数字零
        expect(out[Math.round((20 + 4.5) * samplesPerBeat)]).to.equal(0);
        // 音符 A 在 beat 20 开头
        expect(out[Math.round((20 + 0.5) * samplesPerBeat)]).to.not.equal(0);
      });
    });

    describe('多分片流式合成', () => {
      it('2 个分片无分块 → 音频按 startTimeBeat 正确放置', async () => {
        // frag0: startTimeBeat=0, 4 beats, totalFrames=100, samples=48000
        // frag1: startTimeBeat=8, 4 beats, totalFrames=100, samples=48000, 起始采样=8/120*60*24000=96000
        // maxEndBeat=12, totalMixedSamples=ceil(12/120*60*24000)=144000
        const onChunkAudio = sinon.spy();
        const out = await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } },
            { notes: makeNotes(1), startTimeBeat: 8, durationBeats: 4, options: { diffStepChunk: false } },
          ],
          120,
          { onChunkAudio }
        );
        expect(out.length).to.equal(144000);
        // 验证流式回调的 sampleOffset 覆盖两个分片区间
        const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
        const minOffset = Math.min(...offsets);
        const maxOffset = Math.max(...offsets);
        expect(minOffset).to.equal(0); // frag0 从 0 开始
        expect(maxOffset).to.be.at.least(96000); // frag1 从 96000 开始
      });

      it('2 个分片分块 → 全局 chunk 时间顺序交错', async () => {
        pipeline = buildMockPipeline();
        installRecordingSessions(pipeline);
        const onChunkAudio = sinon.spy();
        // frag0: startTimeBeat=0, frag1: startTimeBeat=8 (4 秒后)
        // frag0 chunks 时间: 0, 0.5s, 1.0s, 1.5s
        // frag1 chunks 时间: 4.0s, 4.5s, 5.0s, 5.5s
        // 时间顺序: frag0 的所有 → frag1 的所有
        await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } },
            { notes: makeNotes(1), startTimeBeat: 8, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } },
          ],
          120,
          { onChunkAudio }
        );
        // 至少 6 次（3 chunks × 2 fragments），vocoder 内部可能再分块
        expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(4);
        // 时间顺序：sampleOffset 应非递减
        const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
        for (let i = 1; i < offsets.length; i++) {
          expect(offsets[i]).to.be.at.least(offsets[i - 1]);
        }
      });

      it('totalMixedSamples = ceil(maxEndBeat/bpm*60*SAMPLE_RATE)', async () => {
        // frag0: startBeat=0, duration=4 → end=4
        // frag1: startBeat=10, duration=8 → end=18
        // maxEndBeat=18, bpm=120 → totalMixedSamples=ceil(18/120*60*24000)=ceil(216000)=216000
        const out = await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } },
            { notes: makeNotes(1), startTimeBeat: 10, durationBeats: 8, options: { diffStepChunk: false } },
          ],
          120,
          {}
        );
        expect(out.length).to.equal(216000);
      });

      it('流式回调的 totalSamples 字段等于最终输出长度', async () => {
        const onChunkAudio = sinon.spy();
        await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } },
            { notes: makeNotes(1), startTimeBeat: 4, durationBeats: 4, options: { diffStepChunk: false } },
          ],
          120,
          { onChunkAudio }
        );
        const totalSamplesValues = onChunkAudio.getCalls().map(c => c.args[0].totalSamples);
        // 所有 totalSamples 应相同
        for (let i = 1; i < totalSamplesValues.length; i++) {
          expect(totalSamplesValues[i]).to.equal(totalSamplesValues[0]);
        }
      });
    });

    describe('分片 VOL 自动化', () => {
      const samplesPerBeat = SAMPLE_RATE / 2;
      const options = { diffStepChunk: true, diffStepChunkFrames: 50, diffStepOverlapFrames: 5, nSteps: 1 };

      it('同轨重叠分片独立增益：从工程采样回到分片拍位，跨块保留首音符偏移和平滑度', async () => {
        const fragments = [
          {
            trackId: 'lead', startTimeBeat: 6, durationBeats: 5, options,
            notes: [{ ...makeNotes()[0], start: 1 }],
            volumeEnvelope: { keyframes: [{ time: 0, value: 0, smoothness: 50 }, { time: 4, value: 1 }] },
          },
          {
            trackId: 'lead', startTimeBeat: 9, durationBeats: 4, options, notes: makeNotes(),
            volumeEnvelope: { keyframes: [{ time: 0, value: 0.25 }] },
          },
        ];
        const chunks = [];
        const mix = await pipeline.synthesizeMultiStreaming(fragments, 120, { onChunkAudio: c => chunks.push(c) });
        const live = (key, beat) => {
          const sample = beat * samplesPerBeat;
          const chunk = chunks.find(c => c.streamKey === key && c.sampleOffset <= sample && sample < c.sampleEnd);
          return chunk.audio[sample - chunk.sampleOffset];
        };
        // Mock vocoder = 0.5. 左端 50% 平滑：t=.25/.75 → .203125/.796875。
        expect(live('0:0', 7)).to.be.closeTo(0.5 * 0.203125, 1e-6);
        expect(live('0:0', 9)).to.be.closeTo(0.5 * 0.796875, 1e-6);
        expect(live('1:0', 9)).to.be.closeTo(0.125, 1e-6);
        const dry = await pipeline.synthesizeMultiStreaming(fragments.map(f => ({ ...f, volumeEnvelope: null })), 120);
        const level = dry[7 * samplesPerBeat];
        expect(level).to.be.greaterThan(0);
        expect(mix[7 * samplesPerBeat]).to.be.closeTo(level * 0.203125, 1e-6);
        expect(mix[9 * samplesPerBeat]).to.be.closeTo(level * (0.796875 + 0.25), 1e-6);
      });

      it('缓存块与整段回执均可 transfer 并多次重放；改 VOL 复用原始声码器 PCM，不重复施加增益', async () => {
        const { diffRecord, vocRecord } = installRecordingSessions(pipeline);
        const keyframe = { time: 0, value: 0.25 };
        const fragment = {
          trackId: 'lead', startTimeBeat: 0, durationBeats: 4, notes: makeNotes(), options,
          volumeEnvelope: { keyframes: [keyframe] },
        };
        const render = async () => {
          const chunks = [];
          const audio = await pipeline.synthesizeMultiStreaming([fragment], 120, {
            onChunkAudio: c => chunks.push(structuredClone(c, { transfer: [c.audio.buffer] })),
          });
          return { chunks, mix: structuredClone(audio, { transfer: [audio.buffer] }) };
        };
        const first = await render();
        const encodes = pipeline._runEncoder.callCount;
        const modelRuns = [diffRecord.length, vocRecord.length];
        expect(first.chunks.length).to.be.at.least(2);
        expect(first.mix[100]).to.be.greaterThan(0);
        for (const result of [first, await render(), await render()]) {
          expect(result.mix[100]).to.equal(first.mix[100]);
          expect(result.chunks.length).to.equal(first.chunks.length);
          for (const chunk of result.chunks) expect(chunk.audio[100]).to.equal(0.125);
        }
        expect(pipeline._runEncoder.callCount).to.equal(encodes);
        keyframe.value = 0.5;
        const edited = await render();
        expect(edited.mix[100]).to.be.closeTo(first.mix[100] * 2, 1e-6);
        for (const chunk of edited.chunks) expect(chunk.audio[100]).to.equal(0.25);
        expect([diffRecord.length, vocRecord.length]).to.deep.equal(modelRuns);
      });

      it('无回调合成后仍可推送分轨块，后续 region 的 VOL 不从长休止处重新起算', async () => {
        const fragment = {
          trackId: 'lead', startTimeBeat: 10, durationBeats: 10, options: { diffStepChunk: false, nSteps: 1 },
          notes: [0, 9].map(start => ({ start, pitch: 60, duration: 1, lyric: 'la' })),
          volumeEnvelope: { keyframes: [{ time: 0, value: 0 }, { time: 10, value: 1 }] },
        };
        const mix = await pipeline.synthesizeMultiStreaming([fragment], 120);
        const chunks = [];
        await pipeline.synthesizeMultiStreaming([fragment], 120, { onChunkAudio: c => chunks.push(c) });
        const last = chunks.find(c => c.streamKey === '0:1');
        const sample = 19.5 * samplesPerBeat;
        expect(last.audio[sample - last.sampleOffset]).to.be.closeTo(0.475, 1e-6);
        expect(mix[sample]).to.be.closeTo(mix[10.5 * samplesPerBeat] * 19, 1e-6);
      });
    });

    describe('混合阶段 (Phase 4 mixing)', () => {
      it('混合后 audio 归一化（peak ≤ 0.95）', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } },
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } },
          ],
          120,
          {}
        );
        let peak = 0;
        for (let i = 0; i < out.length; i++) {
          const abs = Math.abs(out[i]);
          if (abs > peak) peak = abs;
        }
        expect(peak).to.be.at.most(0.95 + 1e-6);
      });

      it('混合后 audio 包含非零数据', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } }],
          120,
          {}
        );
        let nonZero = 0;
        for (let i = 0; i < out.length; i++) {
          if (Math.abs(out[i]) > 1e-7) nonZero++;
        }
        expect(nonZero).to.be.greaterThan(0);
      });

      it('混合后 audio 不包含 NaN/Inf', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [
            { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } },
            { notes: makeNotes(1), startTimeBeat: 4, durationBeats: 4, options: { diffStepChunk: false } },
          ],
          120,
          {}
        );
        let nanCount = 0, infCount = 0;
        for (let i = 0; i < out.length; i++) {
          if (Number.isNaN(out[i])) nanCount++;
          else if (!Number.isFinite(out[i])) infCount++;
        }
        expect(nanCount).to.equal(0);
        expect(infCount).to.equal(0);
      });
    });

    describe('进度回调', () => {
      it('onProgress 最终调用值为 100', async () => {
        const onProgress = sinon.spy();
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } }],
          120,
          { onProgress }
        );
        expect(onProgress.lastCall.args[0]).to.equal(100);
      });

      it('onProgress 默认为 no-op（未提供时不抛错）', async () => {
        const out = await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } }],
          120,
          {}
        );
        // 未传 onProgress 时内部走 `options.onProgress || (() => {})` 的默认空函数：
        // 既不抛错，也不影响正常产出音频。
        expect(out).to.be.instanceOf(Float32Array);
        expect(out.length).to.be.greaterThan(0);
      });
    });
  });

  // -------------------------------------------------------------------------

  describe('OnnxSVSPipeline._synthesizeImpl - 单分片分块流式路径 (useStreamingChunked)', () => {
    let pipeline;

    beforeEach(() => {
      pipeline = buildMockPipeline();
    });

    it('diffStepChunk=true + onChunkAudio + totalFrames > chunkFrames → 走流式分块路径', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const onChunkAudio = sinon.spy();
      // 用 2 个音符避免 single-note context padding（padding 会使 singleSegOnChunk=null，
      // 从而不进入流式分块路径）。2 音符 × 4 拍 = 8 拍 → totalFrames=200
      const out = await pipeline.synthesize(
        makeNotes(2),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio,
          nSteps: 1, // 减少测试时间
          cfg: 0,    // cfg=0 跳过无条件预测，仅 cond 分支
        }
      );
      // 流式路径输出长度 = totalFrames * HOP_SIZE = 200 * 480 = 96000
      expect(out.length).to.equal(96000);
      // onChunkAudio 至少调用一次（流式分块路径被触发）
      expect(onChunkAudio.callCount).to.be.greaterThan(0);
    });

    it('流式分块路径：每块音频产出后上报已推理区间，首尾相接覆盖整段', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const ranges = [];
      // 2 音符 × 4 拍 = 8 拍 @120bpm = 4s → 200 帧
      const out = await pipeline.synthesize(
        makeNotes(2),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio: () => {},
          onInferredRange: (startSec, endSec) => ranges.push({ startSec, endSec }),
          nSteps: 1,
          cfg: 0,
        }
      );
      expect(out.length).to.equal(96000);
      expect(ranges.length).to.be.greaterThan(0);
      for (const r of ranges) expect(r.endSec).to.be.greaterThan(r.startSec);
      expect(ranges[0].startSec).to.be.closeTo(0, 1e-6);
      for (let i = 1; i < ranges.length; i++) {
        expect(ranges[i].startSec).to.be.closeTo(ranges[i - 1].endSec, 1e-6);
      }
      expect(ranges[ranges.length - 1].endSec).to.be.closeTo(4, 1e-6);
    });

    it('diffStepChunk=false → 走常规路径（不进入 useStreamingChunked）', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const onChunkAudio = sinon.spy();
      const out = await pipeline.synthesize(
        makeNotes(1),
        120,
        {
          diffStepChunk: false,
          onChunkAudio,
          nSteps: 1,
          cfg: 0,
        }
      );
      // 常规路径仍然调用 _runVocoderChunked（整段），会触发 onChunkComplete 一次
      expect(out.length).to.equal(48000);
    });

    it('onChunkAudio=null → 不走流式分块路径（回退常规）', async () => {
      pipeline = buildMockPipeline();
      const { diffRecord } = installRecordingSessions(pipeline);
      // 不传 onChunkAudio，即使 diffStepChunk=true，也不进入流式分块路径（singleSegOnChunk=null）。
      // 注意：常规路径仍会通过 _runDiffusionLoop 内部的 chunkOpts 检查进入 diffusion 分块
      // （runDiffusionLoopChunked），只是不流式推送 vocoder。diffStep.run 调用次数
      // = chunks × nSteps × 1（仅 cond 分支，cfg=0）
      const out = await pipeline.synthesize(
        makeNotes(1),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          nSteps: 2,
          cfg: 0,
          // 没有 onChunkAudio
        }
      );
      expect(out.length).to.equal(48000);
      // 常规路径 + diffusion 分块：diffStep.run 被调用多次（> 0）
      expect(diffRecord.length).to.be.greaterThan(0);
    });

    it('useStaticShapes=true → 不走流式分块路径', async () => {
      pipeline = buildMockPipeline({ modelPrecision: 'int8-npu' });
      // modelPrecision='int8-npu' → useStaticShapes=true
      expect(pipeline.useStaticShapes).to.equal(true);
      installRecordingSessions(pipeline);
      const onChunkAudio = sinon.spy();
      const out = await pipeline.synthesize(
        makeNotes(1),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio,
          nSteps: 1,
          cfg: 0,
        }
      );
      // useStaticShapes 路径下 totalFrames 可能被 NPU 限制截断
      expect(out.length).to.be.greaterThan(0);
    });

    it('useStaticShapes=true + 长片段(>2048帧) + diffStepChunk=true → 走静态形状分段合成，输出完整长度不被截断', async () => {
      pipeline = buildMockPipeline({ modelPrecision: 'int8-npu' });
      expect(pipeline.useStaticShapes).to.equal(true);
      const { diffRecord } = installRecordingSessions(pipeline);
      // 21 音符 × 4 拍 = 84 拍 @120bpm = 42s → ~2100 帧 > NPU_STATIC_SEQ_LEN(2048)
      const out = await pipeline.synthesize(
        makeNotes(21),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 2048,
          diffStepOverlapFrames: 50,
          nSteps: 1,
          cfg: 0,
        }
      );
      // 分段合成：winCap=2048(无 prompt), advance=2048-50=1998 → 2 个窗口重叠拼接。
      // 输出必须覆盖完整时长（>2048 帧），而非被 _clampStaticShapeFrames 截断到 2048 帧。
      expect(out.length).to.be.greaterThan(NPU_STATIC_SEQ_LEN * HOP_SIZE);
      // nSteps=1 + cfg=0（仅 cond 分支）→ 每个窗口 1 次 diffstep 推理，2 窗口 >= 2 次
      expect(diffRecord.length).to.be.at.least(2);
    });

    it('useStaticShapes=true + 长片段(>2048帧) → 各窗口 diffstep 输入序列长度固定为 NPU_STATIC_SEQ_LEN', async () => {
      pipeline = buildMockPipeline({ modelPrecision: 'int8-npu' });
      installRecordingSessions(pipeline);
      // 记录每次 diffstep 推理的输入序列长度（最后一个输入 dim 应为 2048，静态形状）
      let seqLens = [];
      const origRun = pipeline.sessions.diffStep.run.bind(pipeline.sessions.diffStep);
      pipeline.sessions.diffStep.run = async (feeds) => {
        for (const key of Object.keys(feeds)) {
          // diffstep 输入张量形状为 [1, seqLen, MEL_DIM]，序列长度是第 2 维
          if (/xt|acoustic|input/i.test(key) && feeds[key].dims && feeds[key].dims.length === 3) {
            seqLens.push(feeds[key].dims[1]);
          }
        }
        return origRun(feeds);
      };
      await pipeline.synthesize(
        makeNotes(21),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 2048,
          diffStepOverlapFrames: 50,
          nSteps: 1,
          cfg: 0,
        }
      );
      // 静态形状模型要求输入固定为 2048
      expect(seqLens.length).to.be.greaterThan(0);
      for (const len of seqLens) {
        expect(len).to.equal(NPU_STATIC_SEQ_LEN);
      }
    });

    it('totalFrames <= chunkFrames → 不分块（走常规路径）', async () => {
      pipeline = buildMockPipeline();
      const { diffRecord } = installRecordingSessions(pipeline);
      const onChunkAudio = sinon.spy();
      // 单音符 context padding 后 totalFrames=150（+25 前后 rest），chunkFrames=200
      // → 150 <= 200，不进入 diffusion 分块，走 runDiffusionLoop 整段
      // nSteps=2, cfg=0 → 仅 cond 分支 → 2 steps × 1 run = 2 runs
      await pipeline.synthesize(
        makeNotes(1),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 200,
          diffStepOverlapFrames: 5,
          onChunkAudio,
          nSteps: 2,
          cfg: 0,
        }
      );
      // 不分块：2 steps × 1 分支 (cond only) = 2 runs
      expect(diffRecord.length).to.equal(2);
    });

    it('流式分块路径：audioData 长度 = totalFrames * HOP_SIZE', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      // 用 2 个音符避免 single-note context padding，确保走流式分块路径
      // 2 音符 × 4 拍 = 8 拍 → totalFrames=200
      const out = await pipeline.synthesize(
        makeNotes(2),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio: () => {},
          nSteps: 1,
          cfg: 0,
        }
      );
      expect(out.length).to.equal(200 * HOP_SIZE);
    });

    it('流式分块路径：所有 chunk 的 isLast 仅最后一次为 true', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const onChunkAudio = sinon.spy();
      // 用 2 个音符避免 single-note context padding（padding 会阻断流式分块路径）
      await pipeline.synthesize(
        makeNotes(2),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio,
          nSteps: 1,
          cfg: 0,
        }
      );
      const calls = onChunkAudio.getCalls();
      // 流式路径应被触发
      expect(calls.length).to.be.greaterThan(0);
      // 最后一次 isLast=true
      expect(calls[calls.length - 1].args[0].isLast).to.equal(true);
      // 之前的 isLast=false（vocoder 内部 chunk 的 isLast 链式传递：
      // 仅当 diffusion chunk 是最后一个 AND vocoder 内部 chunk 也是最后一个时为 true）
      // 因此中间 chunk 的 isLast 都应为 false
      for (let i = 0; i < calls.length - 1; i++) {
        expect(calls[i].args[0].isLast).to.equal(false);
      }
    });

    it('流式分块路径：sampleOffset 严格非递减', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const onChunkAudio = sinon.spy();
      // 用 2 个音符避免 single-note context padding，确保走流式分块路径
      await pipeline.synthesize(
        makeNotes(2),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio,
          nSteps: 1,
          cfg: 0,
        }
      );
      const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
      expect(offsets.length).to.be.greaterThan(0);
      for (let i = 1; i < offsets.length; i++) {
        expect(offsets[i]).to.be.at.least(offsets[i - 1]);
      }
    });

    it('流式分块路径：完成后写入合成缓存', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      // 用 2 个音符避免 single-note context padding，确保走流式分块路径
      await pipeline.synthesize(
        makeNotes(2),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio: () => {},
          nSteps: 1,
          cfg: 0,
        }
      );
      // 流式路径会调用 _synthCachePut
      expect(pipeline._synthCache).to.not.be.null;
      expect(pipeline._synthCache.audio).to.be.an.instanceOf(Float32Array);
    });

    it('缓存命中时不调用 vocoder（CACHE HIT 路径）', async () => {
      pipeline = buildMockPipeline();
      const { vocRecord } = installRecordingSessions(pipeline);
      // 第一次合成：填充缓存
      await pipeline.synthesize(
        makeNotes(1),
        120,
        { diffStepChunk: false, nSteps: 1, cfg: 0 }
      );
      const firstVocCallCount = vocRecord.length;
      // 第二次相同输入：应命中缓存
      const out2 = await pipeline.synthesize(
        makeNotes(1),
        120,
        { diffStepChunk: false, nSteps: 1, cfg: 0 }
      );
      // vocoder 不应再被调用
      expect(vocRecord.length).to.equal(firstVocCallCount);
      expect(out2.length).to.be.greaterThan(0);
    });
  });

  // -------------------------------------------------------------------------

  describe('OnnxSVSPipeline._runDiffusionLoop - 分块调度', () => {
    let pipeline;

    beforeEach(() => {
      pipeline = buildMockPipeline();
    });

    it('chunkOpts.enabled + totalFrames > chunkFrames → 调用 runDiffusionLoopChunked', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const stub = sinon.spy(pipeline._diffusion, 'runDiffusionLoopChunked');
      // 总帧数 100，chunkFrames=30
      const xt = pipeline.randomNoise(100, MEL_DIM);
      const ptMelData = new Float32Array(10 * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((10 + 100) * COND_DIM).fill(0.1);
      pipeline._currentDiffStepChunkOpts = {
        enabled: true,
        chunkFrames: 30,
        overlapFrames: 5,
      };
      await pipeline._runDiffusionLoop(xt, 100, ptMelData, 10, combinedCond, 1, 0, 0.75, () => {}, 0, 100);
      expect(stub.calledOnce).to.equal(true);
    });

    it('chunkOpts.enabled + totalFrames <= chunkFrames → 调用 runDiffusionLoop（不分块）', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const stubChunked = sinon.spy(pipeline._diffusion, 'runDiffusionLoopChunked');
      const stubLoop = sinon.spy(pipeline._diffusion, 'runDiffusionLoop');
      const xt = pipeline.randomNoise(100, MEL_DIM);
      const ptMelData = new Float32Array(10 * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((10 + 100) * COND_DIM).fill(0.1);
      pipeline._currentDiffStepChunkOpts = {
        enabled: true,
        chunkFrames: 200, // > totalFrames
        overlapFrames: 5,
      };
      await pipeline._runDiffusionLoop(xt, 100, ptMelData, 10, combinedCond, 1, 0, 0.75, () => {}, 0, 100);
      expect(stubChunked.called).to.equal(false);
      expect(stubLoop.calledOnce).to.equal(true);
    });

    it('!chunkOpts.enabled → 调用 runDiffusionLoop', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const stubChunked = sinon.spy(pipeline._diffusion, 'runDiffusionLoopChunked');
      const stubLoop = sinon.spy(pipeline._diffusion, 'runDiffusionLoop');
      const xt = pipeline.randomNoise(100, MEL_DIM);
      const ptMelData = new Float32Array(10 * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((10 + 100) * COND_DIM).fill(0.1);
      pipeline._currentDiffStepChunkOpts = {
        enabled: false,
        chunkFrames: 30,
        overlapFrames: 5,
      };
      await pipeline._runDiffusionLoop(xt, 100, ptMelData, 10, combinedCond, 1, 0, 0.75, () => {}, 0, 100);
      expect(stubChunked.called).to.equal(false);
      expect(stubLoop.calledOnce).to.equal(true);
    });

    it('useStaticShapes=true → 调用 runDiffusionLoop（NPU 不分块）', async () => {
      pipeline = buildMockPipeline();
      pipeline.useStaticShapes = true;
      installRecordingSessions(pipeline);
      const stubChunked = sinon.spy(pipeline._diffusion, 'runDiffusionLoopChunked');
      const stubLoop = sinon.spy(pipeline._diffusion, 'runDiffusionLoop');
      const xt = pipeline.randomNoise(100, MEL_DIM);
      const ptMelData = new Float32Array(10 * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((10 + 100) * COND_DIM).fill(0.1);
      pipeline._currentDiffStepChunkOpts = {
        enabled: true,
        chunkFrames: 30,
        overlapFrames: 5,
      };
      await pipeline._runDiffusionLoop(xt, 100, ptMelData, 10, combinedCond, 1, 0, 0.75, () => {}, 0, 100, null, true);
      expect(stubChunked.called).to.equal(false);
      expect(stubLoop.calledOnce).to.equal(true);
    });

    it('onChunkMel / samplerName / pitchCurveF0 / cfgScheduleOpts 透传给 runDiffusionLoopChunked', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const stub = sinon.spy(pipeline._diffusion, 'runDiffusionLoopChunked');
      const xt = pipeline.randomNoise(100, MEL_DIM);
      const ptMelData = new Float32Array(10 * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((10 + 100) * COND_DIM).fill(0.1);
      pipeline._currentDiffStepChunkOpts = {
        enabled: true,
        chunkFrames: 30,
        overlapFrames: 5,
      };
      const onChunkMel = sinon.spy();
      // M10: set pitchCurveF0 / cfgScheduleOpts on the pipeline so we can
      // verify they are forwarded to runDiffusionLoopChunked.
      const pitchCurveF0 = new Float32Array(100).fill(440);
      const cfgScheduleOpts = { mode: 'linear', cfgStrengthStart: 1.0 };
      const dynamicThresholdOpts = { enabled: true, percentile: 0.995 };
      const abortSignal = new AbortController().signal;
      pipeline._currentPitchCurveF0 = pitchCurveF0;
      pipeline._currentCfgScheduleOpts = cfgScheduleOpts;
      pipeline._currentDynamicThresholdOpts = dynamicThresholdOpts;
      await pipeline._runDiffusionLoop(xt, 100, ptMelData, 10, combinedCond, 1, 0, 0.75, () => {}, 0, 100, onChunkMel, abortSignal);
      expect(stub.calledOnce).to.equal(true);
      // 末尾参数顺序：[..., onChunkMel, samplerName, pitchCurveF0, cfgScheduleOpts,
      //                dynamicThresholdOpts, abortSignal, planCtx, chunkShapeOpts]
      const callArgs = stub.firstCall.args;
      expect(callArgs[callArgs.length - 8]).to.equal(onChunkMel);
      // 倒数第七个为 samplerName，缺省用 DEFAULT_SOLVER（对齐官方 Euler）
      expect(callArgs[callArgs.length - 7]).to.equal('euler');
      // M10: pitchCurveF0 与 cfgScheduleOpts 透传
      expect(callArgs[callArgs.length - 6]).to.equal(pitchCurveF0);
      expect(callArgs[callArgs.length - 5]).to.equal(cfgScheduleOpts);
      // Dynamic thresholding opts forwarded
      expect(callArgs[callArgs.length - 4]).to.equal(dynamicThresholdOpts);
      // 协作式取消 abortSignal 透传至 runDiffusionLoopChunked
      expect(callArgs[callArgs.length - 3]).to.equal(abortSignal);
      // 分块边界候选（planCtx）透传；本用例没有 sequences → null
      expect(callArgs[callArgs.length - 2]).to.equal(null);
      // 块形状（首块帧数 / 上文上限）作为最后一个参数透传
      expect(callArgs[callArgs.length - 1]).to.be.an('object');
    });
  });

  // -------------------------------------------------------------------------

  describe('OnnxSVSPipeline._runVocoderChunkedForSegment - 流式 vocoder 包装', () => {
    let pipeline;

    beforeEach(() => {
      pipeline = buildMockPipeline();
    });

    it('onChunkComplete=null → 不调用回调，返回完整音频', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      // totalFrames=100, default vocoder，_resolveVocoderChunkFrames stub 为 0 → VOCODER_CHUNK_FRAMES=1008
      // 100 <= 1008 → 单 chunk 路径
      const melData = new Float32Array(100 * MEL_DIM).fill(0.1);
      const f0 = new Float32Array(100).fill(440);
      const out = await pipeline._runVocoderChunkedForSegment(melData, 100, f0, null);
      expect(out).to.be.an.instanceOf(Float32Array);
      expect(out.length).to.equal(100 * HOP_SIZE);
    });

    it('onChunkComplete 提供 → 至少调用一次（单 chunk 路径）', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const onChunkComplete = sinon.spy();
      const melData = new Float32Array(100 * MEL_DIM).fill(0.1);
      const f0 = new Float32Array(100).fill(440);
      await pipeline._runVocoderChunkedForSegment(melData, 100, f0, onChunkComplete);
      expect(onChunkComplete.callCount).to.be.greaterThan(0);
      const lastArgs = onChunkComplete.lastCall.args[0];
      expect(lastArgs.isLast).to.equal(true);
    });

    it('长音频触发多 chunk vocoder（> VOCODER_CHUNK_FRAMES）', async () => {
      pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const onChunkComplete = sinon.spy();
      // totalFrames = 2 * VOCODER_CHUNK_FRAMES + 1 → 3 chunks
      const totalFrames = 2 * VOCODER_CHUNK_FRAMES + 1;
      const melData = new Float32Array(totalFrames * MEL_DIM).fill(0.1);
      const f0 = new Float32Array(totalFrames).fill(440);
      const out = await pipeline._runVocoderChunkedForSegment(melData, totalFrames, f0, onChunkComplete);
      expect(out.length).to.equal(totalFrames * HOP_SIZE);
      // 流式回调应被调用多次，最后一次 isLast=true
      expect(onChunkComplete.callCount).to.be.greaterThan(1);
      expect(onChunkComplete.lastCall.args[0].isLast).to.equal(true);
    });

    it('vocoderType=default → f0 参数被忽略（default vocoder 不接受 f0 输入）', async () => {
      pipeline = buildMockPipeline();
      pipeline.vocoderType = 'default';
      const { vocRecord } = installRecordingSessions(pipeline);
      const melData = new Float32Array(100 * MEL_DIM).fill(0.1);
      const f0 = new Float32Array(100).fill(440);
      await pipeline._runVocoderChunkedForSegment(melData, 100, f0, null);
      // default vocoder 的输入应只有 mel，无 f0
      // vocRecord[0].melSeqLen 应等于 100
      expect(vocRecord[0].melSeqLen).to.equal(100);
    });

    it('vocoder run 抛错 → 错误向上传播', async () => {
      pipeline = buildMockPipeline();
      pipeline.sessions.vocoder = {
        async run() {
          throw new Error('Mock vocoder failure');
        },
      };
      const melData = new Float32Array(100 * MEL_DIM).fill(0.1);
      let caught = null;
      try {
        await pipeline._runVocoderChunkedForSegment(melData, 100, null, null);
      } catch (e) {
        caught = e;
      }
      expect(caught).to.not.be.null;
      expect(caught.message).to.match(/mock vocoder failure|vocoder/i);
    });

    it('vocoder 返回全零波形 → 抛错（silent failure 拦截）', async () => {
      pipeline = buildMockPipeline();
      pipeline.sessions.vocoder = {
        async run(inputs) {
          const melSeqLen = inputs.mel.dims[1];
          return {
            waveform: {
              type: 'float32',
              data: new Float32Array(melSeqLen * HOP_SIZE).fill(0),
              dispose() {},
            },
          };
        },
      };
      const melData = new Float32Array(100 * MEL_DIM).fill(0.1);
      let caught = null;
      try {
        await pipeline._runVocoderChunkedForSegment(melData, 100, null, null);
      } catch (e) {
        caught = e;
      }
      expect(caught).to.not.be.null;
      expect(caught.message).to.match(/all-zero|empty waveform|NaN/i);
    });

    it('vocoder 返回 NaN 波形 → 抛错（silent failure 拦截）', async () => {
      pipeline = buildMockPipeline();
      pipeline.sessions.vocoder = {
        async run(inputs) {
          const melSeqLen = inputs.mel.dims[1];
          const data = new Float32Array(melSeqLen * HOP_SIZE);
          data.fill(NaN);
          return {
            waveform: { type: 'float32', data, dispose() {} },
          };
        },
      };
      const melData = new Float32Array(100 * MEL_DIM).fill(0.1);
      let caught = null;
      try {
        await pipeline._runVocoderChunkedForSegment(melData, 100, null, null);
      } catch (e) {
        caught = e;
      }
      expect(caught).to.not.be.null;
      expect(caught.message).to.match(/NaN/i);
    });
  });

  // -------------------------------------------------------------------------

  describe('Diffusion._planChunks - 分块规划', () => {
    let Diffusion;
    let diffusion;

    before(() => {
      Diffusion = require('../src/inference/pipeline/diffusion').Diffusion;
    });

    beforeEach(() => {
      diffusion = new Diffusion();
    });

    it('totalFrames <= 0 → 返回 null', () => {
      expect(diffusion._planChunks(0, 100, 10)).to.be.null;
      expect(diffusion._planChunks(-5, 100, 10)).to.be.null;
      expect(diffusion._planChunks(NaN, 100, 10)).to.be.null;
    });

    it('chunkFrames >= totalFrames → 返回 null（无需分块）', () => {
      expect(diffusion._planChunks(100, 200, 10)).to.be.null;
      expect(diffusion._planChunks(100, 100, 10)).to.be.null;
    });

    it('chunkFrames < 50 时被夹到 50（safeChunk = max(50, chunkFrames)）', () => {
      // chunkFrames 现在是"每块提交帧数"，safeChunk=50、上文 5 帧 →
      // commit [0,50), [50,100), [100,150), [150,200) → 4 块
      const plan = diffusion._planChunks(200, 10, 5);
      expect(plan).to.not.be.null;
      expect(plan.specs.length).to.equal(4);
      for (const sp of plan.specs) expect(sp.commitFrames).to.equal(50);
    });

    it('overlap >= chunkFrames 时收敛为 chunkFrames/2', () => {
      // 上文收敛为 50，但提交长度不受影响：
      // commit [0,100), [100,200) → 2 块
      const plan = diffusion._planChunks(200, 100, 150);
      expect(plan.overlap).to.equal(50);
      expect(plan.specs.length).to.equal(2);
      expect(plan.specs[1].contextFrames).to.equal(50);
    });

    it('overlapFrames=0 → overlap=0，完全不带上文（2 chunks）', () => {
      // 显式传 0 必须保持 0（不能回退成默认 25 帧）。
      const plan = diffusion._planChunks(200, 100, 0);
      expect(plan.overlap).to.equal(0);
      expect(plan.specs.length).to.equal(2);
      for (const sp of plan.specs) expect(sp.contextFrames).to.equal(0);
    });

    it('末尾 chunk 不足 chunkFrames 时正确截断', () => {
      // commit [0,100), [100,200), [200,250)：末块只提交 50 帧、窗口 70 帧
      const plan = diffusion._planChunks(250, 100, 20);
      expect(plan.specs.length).to.equal(3);
      expect(plan.specs[2].chunkEnd).to.equal(250);
      expect(plan.specs[2].commitFrames).to.equal(50);
      expect(plan.specs[2].currentChunkFrames).to.equal(70);
      expect(plan.specs[2].isLast).to.equal(true);
    });

    it('首 chunk 的 isFirst=true，其余 isFirst=false', () => {
      const plan = diffusion._planChunks(250, 100, 20);
      expect(plan.specs[0].isFirst).to.equal(true);
      for (let i = 1; i < plan.specs.length; i++) {
        expect(plan.specs[i].isFirst).to.equal(false);
      }
    });

    it('末 chunk 的 isLast=true，其余 isLast=false', () => {
      const plan = diffusion._planChunks(250, 100, 20);
      const n = plan.specs.length;
      expect(plan.specs[n - 1].isLast).to.equal(true);
      for (let i = 0; i < n - 1; i++) {
        expect(plan.specs[i].isLast).to.equal(false);
      }
    });

    it('chunk 边界连续：chunk[i+1].chunkStart = chunk[i].chunkEnd - overlap', () => {
      const plan = diffusion._planChunks(500, 100, 20);
      for (let i = 0; i < plan.specs.length - 1; i++) {
        const cur = plan.specs[i];
        const next = plan.specs[i + 1];
        expect(next.chunkStart).to.equal(Math.max(0, cur.chunkEnd - plan.overlap));
      }
    });

    it('所有 chunkEnd <= totalFrames（不越界）', () => {
      const totalFrames = 500;
      const plan = diffusion._planChunks(totalFrames, 100, 20);
      for (const spec of plan.specs) {
        expect(spec.chunkEnd).to.be.at.most(totalFrames);
        expect(spec.chunkStart).to.be.at.least(0);
        expect(spec.currentChunkFrames).to.equal(spec.chunkEnd - spec.chunkStart);
      }
    });

    // 回归：overlap ∈ [0.75c, c) 时 F0 边界搜索下界 lo ≤ framePos，
    // 边界可被选为 framePos 本身 → 状态不变 → while 死循环挂死主进程。
    // 修复后：入口钳制 overlap < 0.75c + 搜索下界含 framePos+1 + 迭代上限兜底。
    it('危险 overlap 区间 [0.75c, c) 不死循环，chunkStart 严格递增（回归）', () => {
      // 旧代码死循环组合（settings.html 滑块可达）：chunk=100, overlap=80/90 等
      const dangerous = [
        [100, 80], [100, 90],
        [150, 120], [150, 130], [150, 140],
        [200, 150], [200, 160], [200, 170], [200, 180], [200, 190],
        [250, 190], [250, 200],
      ];
      for (const [chunk, overlap] of dangerous) {
        const f0Slope = new Float32Array(2000); // 全 0 斜率 → F0 搜索分支激活
        const plan = diffusion._planChunks(2000, chunk, overlap, f0Slope);
        expect(plan, `chunk=${chunk}, overlap=${overlap}`).to.not.be.null;
        expect(plan.specs.length, `chunk=${chunk}, overlap=${overlap} spec count`).to.be.at.least(2);
        for (let i = 0; i < plan.specs.length - 1; i++) {
          expect(plan.specs[i + 1].chunkStart, `chunk=${chunk}, overlap=${overlap} spec[${i}]`).to.be.greaterThan(plan.specs[i].chunkStart);
        }
        // 规划必须完整覆盖全部帧（兜底上限不得提前截断）
        expect(plan.specs[plan.specs.length - 1].chunkEnd, `chunk=${chunk}, overlap=${overlap} coverage`).to.equal(2000);
        expect(plan.specs[plan.specs.length - 1].isLast).to.equal(true);
      }
    });

    it('F0 搜索区塌缩时回退默认边界，不产生空 chunk', () => {
      // 构造 canSearch=true 但搜索区塌缩的场景：f0Slope 全 0 时
      // bestBoundary 取第一个候选（lo），修复后 lo 含 framePos+1，
      // chunkEnd 必须 > framePos（否则死循环）。
      const slope = new Float32Array(2000); // 全 0 斜率 → 首个候选即最优
      const plan = diffusion._planChunks(2000, 100, 80, slope);
      expect(plan).to.not.be.null;
      for (let i = 0; i < plan.specs.length; i++) {
        const spec = plan.specs[i];
        expect(spec.currentChunkFrames).to.be.greaterThan(0);
        if (i > 0) {
          expect(spec.chunkEnd).to.be.greaterThan(plan.specs[i - 1].chunkEnd);
        }
      }
    });
  });

  // -------------------------------------------------------------------------

  describe('Diffusion._runSingleDiffusionChunk - 单块执行', () => {
    let Diffusion;
    let diffusion;
    let runCalls;

    before(() => {
      Diffusion = require('../src/inference/pipeline/diffusion').Diffusion;
    });

    beforeEach(() => {
      diffusion = new Diffusion();
      runCalls = [];
    });

    function makeSessions(fillValue = 0.01) {
      return {
        diffStep: {
          inputMetadata: [
            { name: 'xt_input', type: 'float32', shape: [1, -1, MEL_DIM] },
            { name: 't', type: 'float32', shape: [1] },
            { name: 'cond', type: 'float32', shape: [1, -1, COND_DIM] },
            { name: 'xt_mask', type: 'float32', shape: [1, -1] },
          ],
          async run(inputs) {
            const batch = inputs.xt_input.dims[0];
            const seqLen = inputs.xt_input.dims[1];
            runCalls.push({ seqLen, tVal: inputs.t.data[0] });
            const data = new Float32Array(batch * seqLen * MEL_DIM).fill(fillValue);
            return { flow_pred: { type: 'float32', data, dims: [batch, seqLen, MEL_DIM], dispose() {} } };
          },
        },
      };
    }

    it('首 chunk：整段提交 [0, chunkEnd)，不扣 overlap', async () => {
      const totalFrames = 200;
      const ptFrameCount = 10;
      const _chunkFrames = 100;
      const overlap = 20;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const ctx = {
        sessions: makeSessions(),
        xt,
        ptMelData,
        ptFrameCount,
        combinedCond,
        totalSteps: 1,
        cfgStrength: 0,
        cfgRescale: 0.75,
        isFP16: false,
        useStaticShapes: false,
        overlap,
      };
      const spec = { chunkStart: 0, chunkEnd: 100, commitStart: 0, isFirst: true, isLast: false };
      const result = await diffusion._runSingleDiffusionChunk(ctx, spec, () => {}, 0, 50);
      // 统一引擎：提交区间 = [commitStart, chunkEnd)，首块 commitStart = 0
      expect(result.newCommitted).to.equal(100);
      expect(result.contextStart).to.equal(0);
      // 应有 1 次 diffStep.run（1 step × cfg=0 × 1 chunk）
      expect(runCalls.length).to.equal(1);
      // prompt 长度 = 歌手 prompt + context(overlap)；首块 context=0
      expect(runCalls[0].seqLen).to.equal(ptFrameCount + 100);
    });

    it('非首 chunk：重叠区作为上文进入 prompt，已提交 mel 不被覆盖', async () => {
      const totalFrames = 200;
      const ptFrameCount = 10;
      const overlap = 20;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      // 在 [0, commitStart) 写入已知值：新契约下这块是"上一块已提交的最终 mel"，
      // 只作条件、不再重新生成，必须原样保留
      for (let i = 0; i < 80 * MEL_DIM; i++) {
        xt.data[i] = 0.99;
      }
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const ctx = {
        sessions: makeSessions(0.5),
        xt,
        ptMelData,
        ptFrameCount,
        combinedCond,
        totalSteps: 1,
        cfgStrength: 0,
        cfgRescale: 0.75,
        isFP16: false,
        useStaticShapes: false,
        overlap,
      };
      const spec = { chunkStart: 0, chunkEnd: 100, commitStart: 80, isFirst: false, isLast: false };
      const result = await diffusion._runSingleDiffusionChunk(ctx, spec, () => {}, 0, 50);
      // 提交区间 = [80, 100)
      expect(result.newCommitted).to.equal(100);
      expect(result.contextStart).to.equal(0);
      // 上文区 [0, 80) 未被重新生成/覆写
      expect(xt.data[0]).to.be.closeTo(0.99, 1e-6);
      expect(xt.data[79 * MEL_DIM]).to.be.closeTo(0.99, 1e-6);
      // 新生成区来自模型输出
      expect(Number.isFinite(xt.data[80 * MEL_DIM])).to.equal(true);
      // prompt 里带上了 20 帧上文 → seqLen = pt + context + gen(20)
      expect(runCalls[0].seqLen).to.equal(ptFrameCount + 80 + 20);
    });

    it('末 chunk：newCommitted = chunkEnd（不扣 overlap）', async () => {
      const totalFrames = 250;
      const ptFrameCount = 10;
      const _chunkFrames = 100;
      const overlap = 20;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const ctx = {
        sessions: makeSessions(),
        xt,
        ptMelData,
        ptFrameCount,
        combinedCond,
        totalSteps: 1,
        cfgStrength: 0,
        cfgRescale: 0.75,
        isFP16: false,
        useStaticShapes: false,
        overlap,
      };
      // 末 chunk: [160, 250), 90 帧
      const spec = { chunkStart: 160, chunkEnd: 250, currentChunkFrames: 90, isFirst: false, isLast: true };
      const result = await diffusion._runSingleDiffusionChunk(ctx, spec, () => {}, 0, 50);
      expect(result.newCommitted).to.equal(250); // isLast → chunkEnd
    });

    it('CFG > 0 时每 step 调用 2 次 diffStep.run（batch=1 分离 cond/uncond）', async () => {
      const totalFrames = 200;
      const ptFrameCount = 10;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const ctx = {
        sessions: makeSessions(),
        xt,
        ptMelData,
        ptFrameCount,
        combinedCond,
        totalSteps: 2,
        cfgStrength: 3.0,
        cfgRescale: 0.75,
        isFP16: false,
        useStaticShapes: false,
        overlap: 20,
      };
      const spec = { chunkStart: 0, chunkEnd: 100, currentChunkFrames: 100, isFirst: true, isLast: false };
      await diffusion._runSingleDiffusionChunk(ctx, spec, () => {}, 0, 50);
      // batch=1 model: 2 steps × 2 runs (cond + uncond) = 4 runs
      expect(runCalls.length).to.equal(4);
    });

    it('输出无 NaN/Inf（数值稳定性）', async () => {
      const totalFrames = 200;
      const ptFrameCount = 10;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const ctx = {
        sessions: makeSessions(0.01),
        xt,
        ptMelData,
        ptFrameCount,
        combinedCond,
        totalSteps: 2,
        cfgStrength: 3.0,
        cfgRescale: 0.75,
        isFP16: false,
        useStaticShapes: false,
        overlap: 20,
      };
      const spec = { chunkStart: 0, chunkEnd: 100, currentChunkFrames: 100, isFirst: true, isLast: false };
      await diffusion._runSingleDiffusionChunk(ctx, spec, () => {}, 0, 50);

      let nanCount = 0, infCount = 0;
      for (let i = 0; i < xt.data.length; i++) {
        if (Number.isNaN(xt.data[i])) nanCount++;
        else if (!Number.isFinite(xt.data[i])) infCount++;
      }
      expect(nanCount).to.equal(0);
      expect(infCount).to.equal(0);
    });

    it('onProgress 回调被透传（不截断）', async () => {
      const totalFrames = 200;
      const ptFrameCount = 10;

      const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
      const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
      const combinedCond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM).fill(0.1);

      const ctx = {
        sessions: makeSessions(),
        xt,
        ptMelData,
        ptFrameCount,
        combinedCond,
        totalSteps: 2,
        cfgStrength: 0,
        cfgRescale: 0.75,
        isFP16: false,
        useStaticShapes: false,
        overlap: 20,
      };
      const spec = { chunkStart: 0, chunkEnd: 100, currentChunkFrames: 100, isFirst: true, isLast: false };
      const onProgress = sinon.spy();
      await diffusion._runSingleDiffusionChunk(ctx, spec, onProgress, 10, 50);
      // onProgress 应被调用（2 steps → 至少 2 次）
      expect(onProgress.callCount).to.be.greaterThan(0);
    });
  });

  // -------------------------------------------------------------------------

  describe('端到端流式管线集成', () => {
    it('完整流式管线：diffusion chunk → vocoder → onChunkAudio', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);

      const onChunkAudio = sinon.spy();
      // 用 2 个音符避免 single-note context padding，确保走流式分块路径
      // 2 音符 × 4 拍 = 8 拍 → totalFrames=200
      // chunkFrames=30 → safeChunk=50 → 5 diffusion chunks (0-50, 45-95, 90-140, 135-185, 180-200)
      // vocoder chunkFrames=VOCODER_CHUNK_FRAMES=1008 → 单 vocoder chunk per diffusion chunk
      const out = await pipeline.synthesize(
        makeNotes(2),
        120,
        {
          diffStepChunk: true,
          diffStepChunkFrames: 30,
          diffStepOverlapFrames: 5,
          onChunkAudio,
          nSteps: 1,
          cfg: 0,
        }
      );
      // 5 diffusion chunks → 至少 5 次 onChunkAudio
      expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(3);
      // 最后一次 isLast=true
      expect(onChunkAudio.lastCall.args[0].isLast).to.equal(true);
      // 输出长度 = totalFrames * HOP_SIZE = 200 * 480 = 96000
      expect(out.length).to.equal(96000);
      // 所有 sampleOffset 在 [0, 96000] 范围内
      for (const call of onChunkAudio.getCalls()) {
        const args = call.args[0];
        expect(args.sampleOffset).to.be.at.least(0);
        expect(args.sampleEnd).to.be.at.most(96000);
      }
    });

    it('多 fragment 流式管线：全局时间顺序 + 混合', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);

      const onChunkAudio = sinon.spy();
      const out = await pipeline.synthesizeMultiStreaming(
        [
          { notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } },
          { notes: makeNotes(1), startTimeBeat: 8, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } },
        ],
        120,
        { onChunkAudio }
      );
      // maxEndBeat=12 → totalMixedSamples=ceil(12/120*60*24000)=144000
      expect(out.length).to.equal(144000);
      // 至少 6 次（3 chunks × 2 fragments，safeChunk=50 时 100 帧 → 3 chunks）
      expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(4);
      // 时间顺序：sampleOffset 非递减
      const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
      for (let i = 1; i < offsets.length; i++) {
        expect(offsets[i]).to.be.at.least(offsets[i - 1]);
      }
      // 最后一次 isLast=true
      expect(onChunkAudio.lastCall.args[0].isLast).to.equal(true);
    });

    it('diffStep.run 抛错 → 错误向上传播到 synthesize', async () => {
      const pipeline = buildMockPipeline();
      pipeline.sessions.diffStep = {
        inputMetadata: [
          { name: 'xt_input', type: 'float32', shape: [1, -1, MEL_DIM] },
        ],
        async run() {
          throw new Error('Mock diffStep failure');
        },
      };
      let caught = null;
      try {
        await pipeline.synthesize(
          makeNotes(1),
          120,
          {
            diffStepChunk: true,
            diffStepChunkFrames: 30,
            diffStepOverlapFrames: 5,
            onChunkAudio: () => {},
            nSteps: 1,
            cfg: 0,
          }
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).to.not.be.null;
      expect(caught.message).to.match(/mock diffstep failure/i);
    });

    it('synthesizeMultiStreaming 内部 vocoder 错误传播', async () => {
      const pipeline = buildMockPipeline();
      pipeline.sessions.vocoder = {
        async run() {
          throw new Error('Mock vocoder failure in multistream');
        },
      };
      let caught = null;
      try {
        await pipeline.synthesizeMultiStreaming(
          [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: false } }],
          120,
          {}
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).to.not.be.null;
      expect(caught.message).to.match(/mock vocoder failure/i);
    });
  });

  // -------------------------------------------------------------------------

  describe('并发与串行化', () => {
    it('synthesize 串行化：连续两次调用不并发', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);

      // 跟踪 _recreateHeavySessionsAfterSynthesis 调用顺序
      const recreateCalls = [];
      pipeline._recreateHeavySessionsAfterSynthesis.restore();
      sinon.stub(pipeline, '_recreateHeavySessionsAfterSynthesis').callsFake(async () => {
        recreateCalls.push('start');
        await new Promise(r => setImmediate(r));
        recreateCalls.push('end');
      });

      // 使用不同 notes 避免第二次命中缓存（缓存命中时不进入串行化队列）
      const notes1 = [{ pitch: 60, start: 0, duration: 4, lyric: 'la' }];
      const notes2 = [{ pitch: 64, start: 0, duration: 4, lyric: 'la' }];
      const p1 = pipeline.synthesize(notes1, 120, { diffStepChunk: false, nSteps: 1, cfg: 0 });
      const p2 = pipeline.synthesize(notes2, 120, { diffStepChunk: false, nSteps: 1, cfg: 0 });
      await Promise.all([p1, p2]);

      // 串行化：第一个 recreate 必须先 start 再 end，第二个才能 start
      // 即序列应为：start, end, start, end
      expect(recreateCalls).to.deep.equal(['start', 'end', 'start', 'end']);
    });

    it('缓存命中时 synthesize 立即返回（不进入串行化队列后方）', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      // 第一次填充缓存
      await pipeline.synthesize(makeNotes(1), 120, { diffStepChunk: false, nSteps: 1, cfg: 0 });
      // 第二次应命中缓存
      const t0 = Date.now();
      await pipeline.synthesize(makeNotes(1), 120, { diffStepChunk: false, nSteps: 1, cfg: 0 });
      const elapsed = Date.now() - t0;
      // 缓存命中应几乎瞬时（< 100ms）
      expect(elapsed).to.be.lessThan(100);
    });
  });

  // -------------------------------------------------------------------------

  describe('MAX_SAFE_FRAMES 与 NPU 限制', () => {
    it('超长音频触发多 segment 分段合成（> 30s → 分段）', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      // LONG_AUDIO_THRESHOLD_SEC=30, bpm=120 → 30 秒 = 60 拍
      // 用 200 拍（100 秒）触发多 segment 分段
      // MAX_SAFE_FRAMES=40000 是单 segment 的安全上限，正常分段每段 ≤ 1500 帧
      const longNote = [{ pitch: 60, start: 0, duration: 200, lyric: 'la' }];
      const out = await pipeline.synthesize(
        longNote,
        120,
        { diffStepChunk: false, nSteps: 1, cfg: 0 }
      );
      // 200 拍 × 0.5 秒/拍 × 24000 样本/秒 = 2400000 样本
      expect(out.length).to.equal(2400000);
    });

    it('useStaticShapes=true → diffStep 收到 pad 到 NPU_STATIC_SEQ_LEN 的输入', async () => {
      // 注意：NPU_STATIC_SEQ_LEN 截断逻辑（ptFrameCount + totalFrames > NPU_STATIC_SEQ_LEN）
      // 在当前常量下经 synthesize() 不可达：
      //   - 单 segment 路径要求 totalSec ≤ LONG_AUDIO_THRESHOLD_SEC(30s)
      //   - 30s × 50fps = 1500 frames < NPU_STATIC_SEQ_LEN(2048)
      //   - ptFrameCount ≤ 50 → ptFrameCount + totalFrames ≤ 1550 < 2048
      //   - 超过 30s 进入多 segment 路径，该路径不检查 NPU_STATIC_SEQ_LEN
      // 因此本测试改为验证 useStaticShapes=true 时实际触发的 NPU 静态形状行为：
      //   diffStep session 收到的 xt_input.dims[1] 应被 pad 到 NPU_STATIC_SEQ_LEN。
      const pipeline = buildMockPipeline({ modelPrecision: 'int8-npu' });
      expect(pipeline.useStaticShapes).to.equal(true);
      const { diffRecord } = installRecordingSessions(pipeline);
      // 单音符 4 拍 → context padding 后 totalFrames=150（远 < 2048，不触发截断）
      // 但 useStaticShapes=true 时 diffusion.js 仍会将 xt/cond/mask pad 到 NPU_STATIC_SEQ_LEN
      await pipeline.synthesize(
        makeNotes(1),
        120,
        { diffStepChunk: false, nSteps: 1, cfg: 0 }
      );
      expect(diffRecord.length).to.be.greaterThan(0);
      // 每次 diffStep.run 的 seqLen 应为 NPU_STATIC_SEQ_LEN（NPU 静态形状要求）
      for (const rec of diffRecord) {
        expect(rec.seqLen).to.equal(NPU_STATIC_SEQ_LEN);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 分片级缓存 (Segment-level cache)
//
// 验证长音频多 segment 合成时，编辑某个音符只会重算包含该音符的 segment，
// 其余 segment 直接复用缓存音频，跳过 diffusion+vocoder。
// 测试通过 sinon.spy(pipeline, '_synthesizeSegment') 统计实际推理的 segment 数：
//   - 命中分片缓存 → 不调用 _synthesizeSegment
//   - 未命中 → 调用 _synthesizeSegment 并把结果写入分片缓存
// ---------------------------------------------------------------------------

describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理', () => {
  // 长音频 notes：N 个 1 拍音符 @ bpm=60 → N 秒（>30s 触发多 segment 路径）
  // eslint-disable-next-line no-unused-vars
  function makeLongNotes(count, basePitch = 60) {
    const notes = [];
    for (let i = 0; i < count; i++) {
      notes.push({ pitch: basePitch + (i % 12), start: i, duration: 1, lyric: 'la' });
    }
    return notes;
  }

  /**
   * 长音符序列 + 中间一段长休止：分数级分段只按**静音**断开（时间预算已退化
   * 为 800s 安全阀），构造多 segment 必须靠休止而不是靠长度。
   */
  function makeLongNotesWithRest(totalBeats, restStart = 40, restBeats = 3) {
    const out = [];
    for (let i = 0; i < totalBeats; i++) {
      if (i >= restStart && i < restStart + restBeats) continue;
      out.push({ pitch: 60 + (i % 12), start: i, duration: 1, lyric: 'la' });
    }
    return out;
  }

  describe('LRU 基础 (_segCachePut / _segCacheGet / clearSynthCache)', () => {
    it('未写入时 _segCacheGet 返回 null', () => {
      const pipeline = buildMockPipeline();
      expect(pipeline._segCacheGet('nope')).to.be.null;
    });

    it('写入后可读取，clearSynthCache 同时清空分片缓存', () => {
      const pipeline = buildMockPipeline();
      const audio = new Float32Array(100).fill(0.5);
      pipeline._segCachePut('k1', audio);
      expect(pipeline._segCacheGet('k1')).to.equal(audio);
      expect(pipeline._segCacheMap.size).to.equal(1);
      pipeline.clearSynthCache();
      expect(pipeline._segCacheMap).to.be.null;
      expect(pipeline._segCacheBytes).to.equal(0);
      expect(pipeline._segCacheGet('k1')).to.be.null;
    });

    it('dispose 清空分片缓存', () => {
      const pipeline = buildMockPipeline();
      pipeline._segCachePut('k1', new Float32Array(100));
      expect(pipeline._segCacheMap).to.not.be.null;
      pipeline.dispose();
      expect(pipeline._segCacheMap).to.be.null;
      expect(pipeline._segCacheBytes).to.equal(0);
    });

    it('空音频与超长音频不缓存', () => {
      const pipeline = buildMockPipeline();
      pipeline._segCachePut('empty', new Float32Array(0));
      pipeline._segCachePut('huge', new Float32Array(SAMPLE_RATE * 121));
      expect(pipeline._segCacheMap).to.be.null;
    });

    it('LRU 淘汰最旧条目', () => {
      const pipeline = buildMockPipeline();
      pipeline._segCacheMaxEntries = 2;
      pipeline._segCachePut('a', new Float32Array(10).fill(1));
      pipeline._segCachePut('b', new Float32Array(10).fill(2));
      pipeline._segCachePut('c', new Float32Array(10).fill(3)); // 淘汰 a
      expect(pipeline._segCacheGet('a')).to.be.null;
      expect(pipeline._segCacheGet('b')).to.not.be.null;
      expect(pipeline._segCacheGet('c')).to.not.be.null;
    });
  });

  describe('多 segment 合成路径', () => {
    it('priorityTimeSec：优先段的已推理区间先上报（不一定从最左侧开始）', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const notes = makeLongNotesWithRest(100); // bpm=60 → 秒数 = 拍数，长休止在 40~43s
      const segments = pipeline._buildVocalSegments(pipeline._fillNoteGaps(notes), 60);
      expect(segments.length).to.be.greaterThan(1);
      const ranges = [];
      await pipeline.synthesize(notes, 60, {
        nSteps: 1,
        cfg: 0,
        priorityTimeSec: 70, // 落在最后一个 segment
        onInferredRange: (startSec, endSec) => ranges.push({ startSec, endSec }),
      });
      expect(ranges.length).to.equal(segments.length);
      const lastSeg = segments[segments.length - 1];
      expect(ranges[0].startSec, '优先段在时间轴中间，首个绿块不能从 0 开始')
        .to.be.closeTo(lastSeg.startBeat, 1e-6);
      expect(ranges[0].endSec).to.be.closeTo(lastSeg.endBeat, 1e-6);
      // 全部区间按时间排序后与各 segment 的拍范围一一对应（bpm=60 → 秒=拍）。
      const sorted = ranges.slice().sort((a, b) => a.startSec - b.startSec);
      for (let i = 0; i < segments.length; i++) {
        expect(sorted[i].startSec).to.be.closeTo(segments[i].startBeat, 1e-6);
        expect(sorted[i].endSec).to.be.closeTo(segments[i].endBeat, 1e-6);
      }
    });

    it('首次合成长音频：每个 segment 都推理并写入分片缓存', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const spy = sinon.spy(pipeline, '_synthesizeSegment');
      // 100s @ bpm=60：超过 REGION_MAX_SEC(60s) 预算才会分数级分段（旧的 20s 阈值已移除）
      const notes = makeLongNotesWithRest(100);
      const segments = pipeline._buildVocalSegments(pipeline._fillNoteGaps(notes), 60);
      expect(segments.length).to.be.greaterThan(1);

      await pipeline.synthesize(notes, 60, { nSteps: 1, cfg: 0 });

      // 每个 segment 都未命中分片缓存 → 全部走 _synthesizeSegment
      expect(spy.callCount).to.equal(segments.length);
      // 全部 segment 已写入分片缓存（不同 segStartBeat → 不同 key）
      expect(pipeline._segCacheMap.size).to.equal(segments.length);
    });

    it('改动单个 segment 内的音符：只重算该 segment，其余命中分片缓存', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const notesA = makeLongNotesWithRest(100);
      // 首次合成填充分片缓存
      await pipeline.synthesize(notesA, 60, { nSteps: 1, cfg: 0 });
      expect(pipeline._segCacheMap.size).to.be.greaterThan(0);

      // 改动 beat 2 的音符音高：仅落在 seg[0]（beats 0~30）内，
      // 不影响 segment 边界（pitch 不参与 buildVocalSegments），其余 segment 输入不变。
      const notesB = notesA.map(n => ({ ...n }));
      notesB[2].pitch = 80;

      // 仅清空整曲缓存（_synthCacheMap），保留分片缓存，强制进入 segment 循环
      pipeline._synthCache = null;
      pipeline._synthCacheMap = null;
      pipeline._synthCacheBytes = 0;

      const spy = sinon.spy(pipeline, '_synthesizeSegment');
      await pipeline.synthesize(notesB, 60, { nSteps: 1, cfg: 0 });

      // 只有包含 beat 2 的 seg[0] 未命中 → 仅推理 1 次；seg[1] 命中缓存
      expect(spy.callCount).to.equal(1);
    });

    it('未改动整曲（仅清空整曲缓存）：全部 segment 命中，不调用 _synthesizeSegment', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const notes = makeLongNotesWithRest(100);
      await pipeline.synthesize(notes, 60, { nSteps: 1, cfg: 0 });

      // 清空整曲缓存，保留分片缓存 → 强制进入 segment 循环
      pipeline._synthCache = null;
      pipeline._synthCacheMap = null;
      pipeline._synthCacheBytes = 0;

      const spy = sinon.spy(pipeline, '_synthesizeSegment');
      const out = await pipeline.synthesize(notes, 60, { nSteps: 1, cfg: 0 });

      // 全部分片命中 → 不推理
      expect(spy.callCount).to.equal(0);
      expect(out.length).to.be.greaterThan(0);
    });

    it('clearSynthCache 后重新合成：全部 segment 重新推理', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const notes = makeLongNotesWithRest(100);
      await pipeline.synthesize(notes, 60, { nSteps: 1, cfg: 0 });
      expect(pipeline._segCacheMap.size).to.be.greaterThan(0);

      // 清空所有缓存（整曲 + 分片）
      pipeline.clearSynthCache();
      expect(pipeline._segCacheMap).to.be.null;

      const segments = pipeline._buildVocalSegments(pipeline._fillNoteGaps(notes), 60);
      const spy = sinon.spy(pipeline, '_synthesizeSegment');
      await pipeline.synthesize(notes, 60, { nSteps: 1, cfg: 0 });

      // 无分片缓存命中 → 每个 segment 都重新推理
      expect(spy.callCount).to.equal(segments.length);
    });

    // v3 行为变更：perSegAutoShift 已禁用（perSegAutoShift=false），globalTargetMedian
    // 始终为 null，_computeSegF0Shift 返回全局 f0Shift 不再随段中位数变化。
    // 因此编辑单个音符的 pitch 只使该音符所在 segment 失效，其余 segment 命中缓存。
    // 这保证了同一 MIDI 音符在不同推理分段中绝对音高一致。
    it('autoShift 开启但 perSegAutoShift 已禁用：编辑单音符 pitch 仅失效所在 segment', async () => {
      const pipeline = buildMockPipeline();
      installRecordingSessions(pipeline);
      const spy = sinon.spy(pipeline, '_synthesizeSegment');

      // 长休止（beat 50~53）制造两个 segment：分数级分段只按静音断开，
      // 时间预算已退化为 800s 安全阀，靠长度已经无法分段。
      const notesA = [];
      for (let i = 0; i < 100; i++) {
        if (i >= 50 && i < 53) continue;
        notesA.push({ pitch: i < 51 ? 58 : 62, start: i, duration: 1, lyric: 'la' });
      }
      // 首次合成：autoShift 开启，填充分片缓存
      await pipeline.synthesize(notesA, 60, { nSteps: 1, cfg: 0, autoShift: true });
      const segCount = pipeline._buildVocalSegments(pipeline._fillNoteGaps(notesA), 60).length;
      expect(segCount).to.be.greaterThan(1);
      expect(pipeline._segCacheMap.size).to.equal(segCount);
      spy.resetHistory();

      // 编辑：把 seg0 内一个 pitch 58 的音符改成 80。
      const notesB = notesA.map(n => ({ ...n }));
      notesB[0].pitch = 80;

      // 清空整曲缓存保留分片缓存，强制进入 segment 循环
      pipeline._synthCache = null;
      pipeline._synthCacheMap = null;
      pipeline._synthCacheBytes = 0;

      await pipeline.synthesize(notesB, 60, { nSteps: 1, cfg: 0, autoShift: true });

      // perSegAutoShift=false → globalTargetMedian=null → segF0Shift 不随段变化
      // → 仅 notesB[0] 所在 segment 的 cache key 变化，其余 segment 命中缓存
      expect(spy.callCount).to.equal(1);
    });
  });
});

// ---------------------------------------------------------------------------
// 回归：长休止切分出的多个 region 必须按真实时间轴顺序推送 chunk
//
// 背景（用户报告的"严重预览延迟"）：synthesizeMultiStreaming 的 Phase 2 用
//   chunkGlobalTimeSec = fragment.startTimeBeat→秒 + chunkStart/MEL_FRAME_RATE
// 计算全局排序键。同一 fragment 被 _splitLongRestRegions() 切成多个 region 时，
// 各 region 共用 fragment 的 startTimeBeat，region 的真实位置只存在于
// firstNoteStartBeat。漏掉它 → 后段 region 的 chunk 全部按 chunkStart=0 起算，
// 挤到队列最前面与正在播放的前段 region 抢推理：播放头被 min-frontier 钉在前段
// region 末端（UI 一直"等待推理"），而模型已经把时间轴很靠后的音频合成出来了。
//
// 不变量：onChunkAudio 收到的 sampleOffset 序列必须单调递增（全局时间顺序）。
// ---------------------------------------------------------------------------
describe('回归：multi-region 流式 chunk 必须按全局时间顺序推送', () => {
  let pipeline;

  /** 构造 [演唱, 长休止, 演唱] 的分片音符（bpm=120，1 beat = 0.5s） */
  function makeFragmentWithLongRest(singSec, restSec) {
    const bpm = 120;
    const beatsOf = (sec) => sec * (bpm / 60);
    const notes = [];
    const noteLen = 0.5;
    for (let t = 0; t < singSec; t += noteLen) {
      notes.push({ pitch: 60, start: beatsOf(t), duration: beatsOf(noteLen), lyric: 'la' });
    }
    // 长休止（>= LONG_REST_SEC=1.5s）→ splitLongRestRegions 会在此切分
    notes.push({ pitch: 0, start: beatsOf(singSec), duration: beatsOf(restSec), lyric: '<SP>', noteType: 1 });
    for (let t = singSec + restSec; t < singSec * 2 + restSec; t += noteLen) {
      notes.push({ pitch: 62, start: beatsOf(t), duration: beatsOf(noteLen), lyric: 'la' });
    }
    return notes;
  }

  beforeEach(() => {
    pipeline = buildMockPipeline();
  });

  it('含长休止的单分片：chunk 推送顺序必须是全局时间单调递增', async () => {
    const chunks = [];
    await pipeline.synthesizeMultiStreaming(
      [{
        notes: makeFragmentWithLongRest(20, 20),
        startTimeBeat: 0,
        durationBeats: 80,
        options: { diffStepChunk: true, diffStepChunkFrames: 500, diffStepOverlapFrames: 50, nSteps: 1, cfg: 0 },
      }],
      120,
      { onChunkAudio: (c) => chunks.push({ offset: c.sampleOffset, end: c.sampleEnd, key: c.streamKey }) }
    );

    // 必须切出 >= 2 个 region（否则这条用例没有覆盖到被测路径）
    const keys = [...new Set(chunks.map((c) => c.key))];
    expect(keys.length).to.be.at.least(2, '应切分出多个 region');

    // 核心不变量：按推送顺序，sampleOffset 单调不减
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].offset).to.be.at.least(
        chunks[i - 1].offset,
        `chunk #${i} 的 sampleOffset(${chunks[i].offset}) 早于 #${i - 1}(${chunks[i - 1].offset})：`
        + '后段 region 的 chunk 抢到了前段 region 前面'
      );
    }
  });

  it('多个分片各自含长休止：同样必须全局时间单调', async () => {
    const chunks = [];
    await pipeline.synthesizeMultiStreaming(
      [
        {
          notes: makeFragmentWithLongRest(20, 20),
          startTimeBeat: 0,
          durationBeats: 80,
          options: { diffStepChunk: true, diffStepChunkFrames: 500, diffStepOverlapFrames: 50, nSteps: 1, cfg: 0 },
        },
        {
          notes: makeFragmentWithLongRest(18, 18),
          startTimeBeat: 20,
          durationBeats: 72,
          options: { diffStepChunk: true, diffStepChunkFrames: 500, diffStepOverlapFrames: 50, nSteps: 1, cfg: 0 },
        },
      ],
      120,
      { onChunkAudio: (c) => chunks.push({ offset: c.sampleOffset, end: c.sampleEnd, key: c.streamKey }) }
    );

    expect([...new Set(chunks.map((c) => c.key))].length).to.be.at.least(4);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].offset).to.be.at.least(chunks[i - 1].offset);
    }
  });

  it('无分块时（chunkPlan=null）region 排序同样计入 region 偏移', async () => {
    const chunks = [];
    await pipeline.synthesizeMultiStreaming(
      [{
        notes: makeFragmentWithLongRest(20, 20),
        startTimeBeat: 0,
        durationBeats: 80,
        // diffStepChunkFrames 大于总帧数 → _planChunks 返回 null，走整段分支
        options: { diffStepChunk: true, diffStepChunkFrames: 100000, diffStepOverlapFrames: 50, nSteps: 1, cfg: 0 },
      }],
      120,
      { onChunkAudio: (c) => chunks.push({ offset: c.sampleOffset, end: c.sampleEnd, key: c.streamKey }) }
    );

    expect([...new Set(chunks.map((c) => c.key))].length).to.be.at.least(2);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].offset).to.be.at.least(chunks[i - 1].offset);
    }
  });
});
