const { expect } = require('chai');
const { OnnxSVSPipeline } = require('../src/inference/pipeline');
const { SAMPLE_RATE, HOP_SIZE } = require('../src/inference/pipeline/constants');

/**
 * 静音后处理 `_silenceNonVocalRegions` 契约测试（2026-12-16 对齐官方）。
 *
 * 新契约：只清零**显式休止音符**（isRestNote：`<SP>` / 空歌词 / pitch<=0 /
 * noteType=1）覆盖的 mel 帧区间；非休止音符区间逐样本保持模型原输出，不施加
 * 任何淡入淡出，也不因为音符之间存在间隙而推导静音。休止与演唱区间重叠时
 * 演唱区间优先（不修改）。
 */

function buildPipeline() {
  return new OnnxSVSPipeline('/fake/model/dir/');
}

function fillAudio(length, value = 1) {
  const a = new Float32Array(length);
  a.fill(value);
  return a;
}

function note(start, duration, extra = {}) {
  return { start, duration, pitch: 60, lyric: 'a', ...extra };
}

function rest(start, duration, extra = {}) {
  return { start, duration, pitch: 0, lyric: '<SP>', noteType: 1, ...extra };
}

function expectRange(audio, from, to, value, msg) {
  for (let i = from; i < to; i++) {
    if (audio[i] !== value) {
      expect.fail(`${msg || 'range mismatch'} at sample ${i}: expected ${value}, got ${audio[i]}`);
    }
  }
}

describe('_silenceNonVocalRegions 显式休止静音后处理', () => {
  it('没有显式休止音符时原样返回：音符间空隙也不推导静音、不淡化', () => {
    const pipeline = buildPipeline();
    const bpm = 120;
    // 两音符之间有 0.02 拍（10 ms）间隙，但没有显式休止音符
    const notes = [note(0, 1), note(1.02, 1)];
    const audio = fillAudio(40000, 1);
    const before = audio.slice();
    pipeline._silenceNonVocalRegions(audio, notes, bpm, 0);
    expect(Array.from(audio)).to.deep.equal(Array.from(before));
  });

  it('只清零显式休止音符区间，两侧演唱音符逐样本保持原样（含边界采样）', () => {
    const pipeline = buildPipeline();
    const bpm = 60; // 1 拍 = 1 s = 24000 采样
    const notes = [note(0, 1), rest(1, 1), note(2, 1)];
    const audio = fillAudio(72000, 1);
    pipeline._silenceNonVocalRegions(audio, notes, bpm, 0);
    expectRange(audio, 0, 24000, 1, '第一音符');
    expectRange(audio, 24000, 48000, 0, '显式休止');
    expectRange(audio, 48000, 72000, 1, '第二音符');
    expect(audio[23999], '休止前最后一个采样不被淡出').to.equal(1);
    expect(audio[24000], '休止起点清零').to.equal(0);
    expect(audio[47999], '休止末采样清零').to.equal(0);
    expect(audio[48000], '下一音符首采样不被淡入').to.equal(1);
  });

  it('休止与演唱音符区间重叠时，演唱区间优先（绝不修改模型输出）', () => {
    const pipeline = buildPipeline();
    const bpm = 60;
    // 休止 [0,2) 与演唱音符 [1,2) 重叠
    const notes = [rest(0, 2), note(1, 1)];
    const audio = fillAudio(48000, 1);
    pipeline._silenceNonVocalRegions(audio, notes, bpm, 0);
    expectRange(audio, 0, 24000, 0, '未被演唱覆盖的休止区');
    expectRange(audio, 24000, 48000, 1, '与休止重叠的演唱区间保持原样');
  });

  it('极短显式休止音符也清零；相邻极短音符不被三角窗衰减', () => {
    const pipeline = buildPipeline();
    const bpm = 120; // 25 帧/拍
    const notes = [rest(0, 1), note(1, 0.02), rest(1.02, 1)];
    const audio = fillAudio(60000, 1);
    pipeline._silenceNonVocalRegions(audio, notes, bpm, 0);
    expectRange(audio, 0, 25 * HOP_SIZE, 0, '前休止');
    // 0.02 拍 = 1 帧：帧 25 为演唱音符，帧 26 起为休止
    expectRange(audio, 25 * HOP_SIZE, 26 * HOP_SIZE, 1, '1 帧短音完整保留');
    expectRange(audio, 26 * HOP_SIZE, 51 * HOP_SIZE, 0, '后休止');
  });

  it('休止判据覆盖空歌词/pitch<=0/noteType=1；<AP> 吸气不是休止', () => {
    const pipeline = buildPipeline();
    const bpm = 60;
    // 四段各 1 拍：pitch<=0、空歌词、noteType=1、<AP>
    const notes = [
      note(0, 1, { pitch: 0, lyric: 'la' }),
      { start: 1, duration: 1, lyric: '', pitch: 60 },
      { start: 2, duration: 1, lyric: 'x', pitch: 60, noteType: 1 },
      { start: 3, duration: 1, lyric: '<AP>', pitch: 60 },
    ];
    const audio = fillAudio(96000, 1);
    pipeline._silenceNonVocalRegions(audio, notes, bpm, 0);
    expectRange(audio, 0, 72000, 0, '前三种休止');
    expectRange(audio, 72000, 96000, 1, '<AP> 保持原样');
  });

  it('边界量化到 mel 帧网格（90 BPM 非整数帧/拍）', () => {
    const pipeline = buildPipeline();
    const bpm = 90; // framesPerBeat = 33.333，帧 33/67 是休止边界
    const notes = [note(0, 1), rest(1, 1), note(2, 1)];
    const audio = fillAudio(80000, 1);
    pipeline._silenceNonVocalRegions(audio, notes, bpm, 0);
    const start = Math.round(1 * (60 / bpm) * (SAMPLE_RATE / HOP_SIZE)) * HOP_SIZE;
    const end = Math.round(2 * (60 / bpm) * (SAMPLE_RATE / HOP_SIZE)) * HOP_SIZE;
    expect(start).to.equal(15840);
    expect(end).to.equal(32160);
    expect(audio[start - 1], '休止前一采样不变').to.equal(1);
    expect(audio[start], '休止首采样对齐帧边界').to.equal(0);
    expect(audio[end - 1]).to.equal(0);
    expect(audio[end], '休止后首采样保持原样').to.equal(1);
    expectRange(audio, 0, start, 1);
    expectRange(audio, start, end, 0);
    expectRange(audio, end, audio.length, 1);
  });

  it('分块缓冲：只清各自缓冲内与显式休止交集，跨块音符不被切', () => {
    const pipeline = buildPipeline();
    const bpm = 120; // 1 拍 = 12000 采样
    const notes = [note(0, 1), rest(1, 1), note(2, 1)];
    // chunk A 覆盖 [0, 18000)，即拍 [0, 1.5)：休止在 [12000, 18000) 被清
    const chunkA = fillAudio(18000, 1);
    pipeline._silenceNonVocalRegions(chunkA, notes, bpm, 0);
    expectRange(chunkA, 0, 12000, 1, 'chunk A 音符区');
    expectRange(chunkA, 12000, 18000, 0, 'chunk A 内休止区');
    // chunk B 从采样 18000 开始（拍 1.5），休止末拍 2 量化为帧 13 → 局部 6240
    const restEndLocal = Math.round((2 - 1.5) * (SAMPLE_RATE / HOP_SIZE) * (60 / bpm)) * HOP_SIZE;
    const chunkB = fillAudio(18000, 1);
    pipeline._silenceNonVocalRegions(chunkB, notes, bpm, 1.5);
    expectRange(chunkB, 0, restEndLocal, 0, 'chunk B 延续休止');
    expectRange(chunkB, restEndLocal, 18000, 1, 'chunk B 音符区');
  });

  it('全部音符为休止时清空其覆盖区间；空音符列表保持原样', () => {
    const pipeline = buildPipeline();
    const bpm = 60;
    const audio = fillAudio(24000, 1);
    pipeline._silenceNonVocalRegions(audio, [rest(0, 1)], bpm, 0);
    expectRange(audio, 0, 24000, 0, '全休止覆盖区');

    const untouched = fillAudio(1000, 1);
    pipeline._silenceNonVocalRegions(untouched, [], bpm, 0);
    expectRange(untouched, 0, 1000, 1, '无音符不修改');
  });

  it('无效 bpm 时不修改音频', () => {
    const pipeline = buildPipeline();
    const audio = fillAudio(24000, 1);
    pipeline._silenceNonVocalRegions(audio, [rest(0, 1)], 0, 0);
    expectRange(audio, 0, 24000, 1);
  });
});
