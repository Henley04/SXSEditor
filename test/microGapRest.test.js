'use strict';
/**
 * 音符间隙与 SP 填充、显式休止静音的回归测试（对齐官方 SoulX-Singer）。
 *
 * 官方约定（preprocess/tools/midi_parser.py:32, :474-487）：
 *   - SILENCE_THRESHOLD_SEC = 0.2 s；
 *   - 间隙 > 0.2 s 才生成显式 <SP> 休止音符（pitch=0, noteType=1）；
 *   - 间隙 <= 0.2 s 则把前一个音符时值延长到下一音符起点，不生成 <SP>。
 * DataProcessor.merge_phoneme() 会合并连续 <SP>。
 *
 * 背景：PaperPlane_EN88.sxsproj（88 BPM）相邻音符之间有 0.012 拍 = 8.2 ms 的
 * 统一空隙，远小于官方 0.2 s，绝不能生成 <SP> 或被静音后处理切开。
 */
const { expect } = require('chai');
const { AudioSegmentation, minRestGapBeats, SILENCE_THRESHOLD_SEC } = require('../src/inference/pipeline/audioSegmentation');
const { OnnxSVSPipeline } = require('../src/inference/pipeline');
const { SAMPLE_RATE, HOP_SIZE } = require('../src/inference/pipeline/constants');

function fillAudio(length, value = 1) {
  const a = new Float32Array(length);
  a.fill(value);
  return a;
}

describe('音符间隙：官方 0.2 s 阈值与显式休止静音', () => {
  let seg;
  let pipeline;
  beforeEach(() => {
    seg = new AudioSegmentation();
    pipeline = new OnnxSVSPipeline('/fake/model/dir/');
  });

  it('阈值对齐官方 SILENCE_THRESHOLD_SEC=0.2 s（88 BPM 下 0.2933 拍）', () => {
    expect(SILENCE_THRESHOLD_SEC).to.equal(0.2);
    expect(minRestGapBeats(88)).to.be.closeTo(0.2 * 88 / 60, 1e-9);
    expect(minRestGapBeats(88)).to.be.greaterThan(0.012);
    // 无 bpm 时退回旧下限
    expect(minRestGapBeats(undefined)).to.equal(0.01);
  });

  it('88 BPM 下 0.012 拍间隙并入前音符：不生成休止、时间轴不压缩、入参不被修改', () => {
    const notes = [
      { start: 16, duration: 0.698, lyric: 'Summer', pitch: 64 },
      { start: 16.71, duration: 0.318, lyric: 'wind', pitch: 65 },
      { start: 17.04, duration: 0.948, lyric: 'whispered', pitch: 67 },
    ];
    const endBefore = notes[2].start + notes[2].duration;
    const out = seg.fillNoteGaps(notes, 88);
    expect(out).to.have.lengthOf(3);
    expect(out.some(n => n.isGeneratedRest), '不应生成 <SP> 休止').to.equal(false);
    // 前音符延伸到下一音符起点，时间轴不压缩
    expect(out[0].duration).to.be.closeTo(0.71, 1e-9);
    expect(out[0].start + out[0].duration).to.be.closeTo(16.71, 1e-9);
    expect(out[2].start + out[2].duration).to.be.closeTo(endBefore, 1e-9);
    // 原音符对象不被原地改写
    expect(notes[0].duration).to.equal(0.698);
  });

  it('官方 0.2 s 边界：<=0.2 s 并入前音符，>0.2 s 才生成 <SP> 休止', () => {
    const bpm = 60; // 1 拍 = 1 s
    const long = seg.fillNoteGaps([
      { start: 0, duration: 1, lyric: 'a', pitch: 60 },
      { start: 1.21, duration: 1, lyric: 'b', pitch: 62 },
    ], bpm);
    expect(long).to.have.lengthOf(3);
    expect(long[1]).to.include({ lyric: '<SP>', pitch: 0, noteType: 1, isGeneratedRest: true });
    expect(long[1].start).to.be.closeTo(1, 1e-9);
    expect(long[1].duration).to.be.closeTo(0.21, 1e-9);

    for (const gap of [0.19, 0.2]) {
      const short = seg.fillNoteGaps([
        { start: 0, duration: 1, lyric: 'a', pitch: 60 },
        { start: 1 + gap, duration: 1, lyric: 'b', pitch: 62 },
      ], bpm);
      expect(short, `gap=${gap}s <=0.2s 不应生成休止`).to.have.lengthOf(2);
      expect(short[0].duration).to.be.closeTo(1 + gap, 1e-9);
    }
  });

  it('连续 <SP> 休止按官方 merge_phoneme 合并为一个', () => {
    const notes = [
      { start: 0, duration: 1, lyric: 'a', pitch: 60 },
      { start: 1, duration: 0.5, lyric: '<SP>', pitch: 0, noteType: 1 },
      { start: 1.5, duration: 0.5, lyric: '<SP>', pitch: 0, noteType: 1 },
      { start: 2, duration: 1, lyric: 'b', pitch: 62 },
    ];
    const out = seg.fillNoteGaps(notes, 120);
    expect(out).to.have.lengthOf(3);
    expect(out[1]).to.include({ lyric: '<SP>', pitch: 0, noteType: 1 });
    expect(out[1].start).to.be.closeTo(1, 1e-9);
    expect(out[1].duration).to.be.closeTo(1, 1e-9);
  });

  it('88 BPM 连续 0.012 拍间隙：音符序列不再出现音节间休止 token / restRanges', () => {
    const notes = [];
    for (let i = 0; i < 8; i++) {
      notes.push({ start: i * 1.012, duration: 1, lyric: 'la', pitch: 60 + (i % 3) * 2 });
    }
    const filled = pipeline._fillNoteGaps(notes, 88);
    expect(filled.some(n => n.isGeneratedRest)).to.equal(false);
    const seq = pipeline.notesToSequences(filled, 88, null, null, 0, 0);
    let restTokens = 0;
    for (let i = 0; i < seq.noteTypeSeq.length; i++) {
      if (seq.noteTypeSeq[i] === 1) restTokens++;
    }
    // 只有 index 0 的 PAD token 是 type=1；音节之间不存在休止 token
    expect(restTokens).to.equal(1);
    expect(seq.restRanges).to.deep.equal([]);
  });

  it('没有显式休止音符时，_silenceNonVocalRegions 完全不修改模型输出（含尾部）', () => {
    const bpm = 88;
    const notes = [];
    for (let i = 0; i < 10; i++) {
      notes.push({ start: i * 1.012, duration: 1, lyric: 'la', pitch: 60 });
    }
    const endBeat = 9 * 1.012 + 1;
    const endSample = Math.round(endBeat * (60 / bpm) * (SAMPLE_RATE / HOP_SIZE)) * HOP_SIZE;
    const audio = fillAudio(endSample + HOP_SIZE, 1);
    const before = audio.slice();
    pipeline._silenceNonVocalRegions(audio, notes, bpm, 0);
    expect(Array.from(audio)).to.deep.equal(Array.from(before));
  });

  it('只有 fillNoteGaps 生成的显式休止区间被清零，前后演唱区间逐样本不变', () => {
    const bpm = 60;
    const notes = [
      { start: 0, duration: 1, lyric: 'a', pitch: 60 },
      { start: 1.01, duration: 1, lyric: 'b', pitch: 62 },
      { start: 3, duration: 1, lyric: 'c', pitch: 64 },
    ];
    const filled = pipeline._fillNoteGaps(notes, bpm);
    // 1.01~2.01 与 3 之间 gap=0.99s >0.2s → 生成显式 <SP> 休止 [2.01,3)
    expect(filled).to.have.lengthOf(4);
    expect(filled[2]).to.include({ lyric: '<SP>', pitch: 0, noteType: 1, isGeneratedRest: true });
    const audio = fillAudio(4 * SAMPLE_RATE, 1);
    pipeline._silenceNonVocalRegions(audio, filled, bpm, 0);
    const restStart = Math.round(2.01 * (60 / bpm) * (SAMPLE_RATE / HOP_SIZE)) * HOP_SIZE;
    const restEnd = Math.round(3 * (60 / bpm) * (SAMPLE_RATE / HOP_SIZE)) * HOP_SIZE;
    for (let i = 0; i < restStart; i += 7) if (audio[i] !== 1) expect.fail(`samples before rest changed at ${i}`);
    for (let i = restStart; i < restEnd; i += 7) if (audio[i] !== 0) expect.fail(`rest sample ${i} not zero`);
    for (let i = restEnd; i < audio.length; i += 7) if (audio[i] !== 1) expect.fail(`samples after rest changed at ${i}`);
  });
});
