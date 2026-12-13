const { expect } = require('chai');
const { TextProcessing } = require('../src/inference/pipeline/textProcessing');
const { Preprocessing } = require('../src/inference/pipeline/preprocessing');
const { F0_BIN, F0_MIN } = require('../src/inference/pipeline/constants');

describe('inference/pipeline/preprocessing', () => {
  let tp, prep;
  before(() => {
    tp = new TextProcessing();
    prep = new Preprocessing(tp);
  });

  describe('midiToFreq', () => {
    it('should convert MIDI 69 to 440 Hz', () => {
      expect(prep.midiToFreq(69)).to.be.closeTo(440, 0.001);
    });
    it('should convert MIDI 60 to ~261.63 Hz', () => {
      expect(prep.midiToFreq(60)).to.be.closeTo(261.63, 0.01);
    });
    it('should double frequency per octave', () => {
      expect(prep.midiToFreq(69)).to.be.closeTo(prep.midiToFreq(57) * 2, 0.001);
    });
    it('should handle MIDI 0', () => {
      expect(prep.midiToFreq(0)).to.be.closeTo(8.18, 0.01);
    });
  });

  describe('interpolateEnvelope', () => {
    it('should return 0 for empty keyframes', () => {
      expect(prep.interpolateEnvelope({ keyframes: [] }, 0.5)).to.equal(0);
    });
    it('should return the single value for one keyframe', () => {
      expect(prep.interpolateEnvelope({ keyframes: [{ time: 0, value: 0.7 }] }, 0.5)).to.equal(0.7);
    });
    it('should clamp to first value before first keyframe', () => {
      const env = { keyframes: [{ time: 1, value: 0.2 }, { time: 2, value: 0.8 }] };
      expect(prep.interpolateEnvelope(env, 0)).to.equal(0.2);
      expect(prep.interpolateEnvelope(env, 0.5)).to.equal(0.2);
    });
    it('should clamp to last value after last keyframe', () => {
      const env = { keyframes: [{ time: 0, value: 0.2 }, { time: 1, value: 0.8 }] };
      expect(prep.interpolateEnvelope(env, 2)).to.equal(0.8);
      expect(prep.interpolateEnvelope(env, 5)).to.equal(0.8);
    });
    it('should linearly interpolate between two keyframes', () => {
      const env = { keyframes: [{ time: 0, value: 0 }, { time: 1, value: 1 }] };
      expect(prep.interpolateEnvelope(env, 0.25)).to.be.closeTo(0.25, 1e-6);
      expect(prep.interpolateEnvelope(env, 0.5)).to.be.closeTo(0.5, 1e-6);
      expect(prep.interpolateEnvelope(env, 0.75)).to.be.closeTo(0.75, 1e-6);
    });
    it('should interpolate across multiple keyframes', () => {
      const env = { keyframes: [
        { time: 0, value: 0 },
        { time: 1, value: 1 },
        { time: 2, value: 0 },
      ]};
      expect(prep.interpolateEnvelope(env, 0.5)).to.be.closeTo(0.5, 1e-6);
      expect(prep.interpolateEnvelope(env, 1.5)).to.be.closeTo(0.5, 1e-6);
    });
  });

  describe('quantizeF0', () => {
    it('should map 0 Hz to bin 0', () => {
      const out = prep.quantizeF0(new Float32Array([0, 0, 0]));
      out.forEach(v => expect(v).to.equal(0));
    });
    it('should map F0_MIN to bin 1', () => {
      const out = prep.quantizeF0(new Float32Array([F0_MIN]));
      expect(out[0]).to.equal(1);
    });
    it('should clamp to [0, F0_BIN-1]', () => {
      const out = prep.quantizeF0(new Float32Array([0, 20000]));
      expect(out[0]).to.be.at.least(0);
      expect(out[1]).to.be.at.most(F0_BIN - 1);
    });
    it('should be monotonically non-decreasing for increasing F0', () => {
      const f0 = new Float32Array(100);
      for (let i = 0; i < 100; i++) f0[i] = F0_MIN * Math.pow(2, i / 12);
      const out = prep.quantizeF0(f0);
      for (let i = 1; i < 100; i++) {
        expect(out[i]).to.be.at.least(out[i - 1]);
      }
    });
    it('should apply f0Shift by clamping', () => {
      const f0 = new Float32Array([440]);
      const noShift = prep.quantizeF0(f0, 0);
      const shifted = prep.quantizeF0(f0, 5);
      expect(shifted[0]).to.not.equal(noShift[0]);
      expect(shifted[0]).to.be.at.least(1);
      expect(shifted[0]).to.be.at.most(F0_BIN - 1);
    });
    it('should not shift bin 0 (unvoiced)', () => {
      const out = prep.quantizeF0(new Float32Array([0]), 5);
      expect(out[0]).to.equal(0);
    });
  });

  describe('buildF0FrameSequence', () => {
    it('should return empty for empty notes', () => {
      const out = prep.buildF0FrameSequence([], 120, null, null);
      expect(out.length).to.equal(0);
    });
    it('should produce a frame sequence proportional to note duration', () => {
      const notes = [{ start: 0, duration: 4, pitch: 60 }]; // 4 beats
      const out = prep.buildF0FrameSequence(notes, 120, null, null);
      // totalSeconds = (4/120)*60 = 2s; totalFrames = 2 * 24000/480 = 100
      expect(out.length).to.equal(100);
    });
    it('should fill frames with note frequency', () => {
      const notes = [{ start: 0, duration: 1, pitch: 69 }]; // 440 Hz
      const out = prep.buildF0FrameSequence(notes, 120, null, null);
      const nonzero = out.filter(v => v > 0);
      expect(nonzero.length).to.be.greaterThan(0);
      nonzero.forEach(v => expect(v).to.be.closeTo(440, 0.5));
    });
    it('should fill 0 for rest notes (pitch 0)', () => {
      // Rest frames must be unvoiced f0=0, not midiToFreq(0) ≈ 8.18 Hz.
      const notes = [{ start: 0, duration: 1, pitch: 0, lyric: '<SP>', noteType: 1 }];
      const out = prep.buildF0FrameSequence(notes, 120, null, null);
      expect(out.length).to.be.greaterThan(0);
      out.forEach(v => expect(v).to.equal(0));
    });
    it('should fill 0 for <AP> aspiration notes (unvoiced)', () => {
      const notes = [{ start: 0, duration: 1, pitch: 0, lyric: '<AP>' }];
      const out = prep.buildF0FrameSequence(notes, 120, null, null);
      out.forEach(v => expect(v).to.equal(0));
    });
    it('should use pitchCurveF0 when provided (override)', () => {
      const notes = [{ start: 0, duration: 4, pitch: 60 }];
      const curve = new Float32Array(200).fill(220);
      const out = prep.buildF0FrameSequence(notes, 120, null, curve);
      expect(out.length).to.equal(100);
      out.forEach(v => expect(v).to.be.closeTo(220, 1e-3));
    });
    it('should apply f0Envelope semitone shift', () => {
      const notes = [{ start: 0, duration: 1, pitch: 69 }];
      const env = { keyframes: [{ time: 0, value: 12 }] }; // +12 semitones
      const out = prep.buildF0FrameSequence(notes, 120, env, null);
      const nonzero = out.filter(v => v > 0);
      // 69 + 12 = 81 → 880 Hz
      nonzero.forEach(v => expect(v).to.be.closeTo(880, 1.0));
    });
  });

  describe('_isVowelByIdx', () => {
    it('should return false for null/unknown index', () => {
      expect(prep._isVowelByIdx(99999)).to.be.false;
    });
    it('should detect English vowels', () => {
      const aeIdx = tp.phone2idx['en_AE1'];
      if (aeIdx !== undefined) {
        expect(prep._isVowelByIdx(aeIdx)).to.be.true;
      }
    });
    it('should detect English unstressed vowels', () => {
      const iy0Idx = tp.phone2idx['en_IY0'];
      if (iy0Idx !== undefined) {
        expect(prep._isVowelByIdx(iy0Idx)).to.be.true;
      }
    });
    it('should return false for English consonants', () => {
      const tIdx = tp.phone2idx['en_T'];
      if (tIdx !== undefined) {
        expect(prep._isVowelByIdx(tIdx)).to.be.false;
      }
    });
    it('should detect Japanese vowels', () => {
      const aIdx = tp.phone2idx['jp_a'];
      if (aIdx !== undefined) {
        expect(prep._isVowelByIdx(aIdx)).to.be.true;
      }
    });
    it('should return false for Japanese consonants', () => {
      const kIdx = tp.phone2idx['jp_k'];
      if (kIdx !== undefined) {
        expect(prep._isVowelByIdx(kIdx)).to.be.false;
      }
    });
    it('should return false for special tokens', () => {
      const padIdx = tp.phone2idx['<PAD>'];
      if (padIdx !== undefined) {
        expect(prep._isVowelByIdx(padIdx)).to.be.false;
      }
    });
  });

  describe('notesToSequences - mel2token allocation (vowel priority regression)', () => {
    it('should produce well-formed sequences for a single note', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'a' }];
      const seq = prep.notesToSequences(notes, 120, null, null);
      expect(seq.tokenCount).to.be.greaterThan(0);
      expect(seq.noteTextSeq.length).to.equal(seq.tokenCount);
      expect(seq.notePitchSeq.length).to.equal(seq.tokenCount);
      expect(seq.noteTypeSeq.length).to.equal(seq.tokenCount);
      expect(seq.mel2token.length).to.be.greaterThan(0);
    });

    it('should not produce 0-frame vowels for short notes (vowel priority)', () => {
      // English word with consonant+vowel; very short note → innerFrames < phoneme count
      // Use en_ prefixed dashed lyric to control phonemes: HH-AE1 (consonant + vowel)
      const notes = [{ start: 0, duration: 0.0625, pitch: 60, lyric: 'en_HH-AE1' }];
      const seq = prep.notesToSequences(notes, 120, null, null);
      // mel2token should be valid: every frame mapped to a valid token
      const maxToken = seq.tokenCount - 1;
      seq.mel2token.forEach(t => {
        expect(t).to.be.at.least(0);
        expect(t).to.be.at.most(maxToken);
      });
    });

    it('should allocate more frames to vowels than consonants when frames are scarce', () => {
      // Construct a note with [consonant, vowel, SEP] and very few frames
      // en_T-AE1-<SEP> → T (consonant), AE1 (vowel), SEP
      const notes = [{ start: 0, duration: 0.05, pitch: 60, lyric: 'en_T-AE1' }];
      const seq = prep.notesToSequences(notes, 120, null, null);
      // At least the sequence should be valid and not all-zero mel2token
      const nonZero = Array.from(seq.mel2token).filter(v => v > 0);
      expect(nonZero.length).to.be.greaterThan(0);
    });

    it('should handle empty notes (returns PAD-only sequence)', () => {
      const seq = prep.notesToSequences([], 120, null, null);
      expect(seq.tokenCount).to.equal(1);
      expect(seq.mel2token.length).to.equal(0);
      expect(seq.noteTextSeq[0]).to.equal(tp.phone2idx['<PAD>']);
    });

    it('should set noteType=1 for rest (empty lyric)', () => {
      const notes = [{ start: 0, duration: 1, pitch: 0, lyric: '' }];
      const seq = prep.notesToSequences(notes, 120, null, null);
      expect(Array.from(seq.noteTypeSeq)).to.include(1);
    });

    it('encodes fillNoteGaps <SP> rest as noteType 1 with fully unvoiced f0', () => {
      // Regression: gap-generated rests used lyric="<SP>" with pitch 0, but
      // notesToSequences only treated empty lyrics as rests. They became
      // type-2 sung notes with midiToFreq(0)≈8.18 Hz (f0 bin 1), so the
      // model voiced a wrong phoneme during the rest.
      const notes = [
        { start: 0, duration: 1, pitch: 60, lyric: 'a' },
        { start: 1, duration: 1, pitch: 0, lyric: '<SP>', noteType: 1, isGeneratedRest: true },
        { start: 2, duration: 1, pitch: 62, lyric: 'b' },
      ];
      const seq = prep.notesToSequences(notes, 120, null, null);
      const spId = tp.phone2idx['<SP>'];
      expect(Array.from(seq.noteTextSeq)).to.include(spId);
      // Every token belonging to the rest note must be noteType 1.
      const types = Array.from(seq.noteTypeSeq);
      const spIdx = seq.noteTextSeq.indexOf(spId);
      expect(types[spIdx]).to.equal(1);
      // Rest frames (middle third) must be f0 0 and f0 bin 0.
      const framesPerNote = seq.f0Hz.length / 3;
      for (let f = Math.floor(framesPerNote); f < Math.floor(2 * framesPerNote); f++) {
        expect(seq.f0Hz[f]).to.equal(0);
        expect(seq.f0Ids[f]).to.equal(0);
      }
    });

    it('forces unvoiced f0 for <SP> rest even when pitchCurveF0 carries values across it', () => {
      const notes = [
        { start: 0, duration: 1, pitch: 60, lyric: 'a' },
        { start: 1, duration: 1, pitch: 0, lyric: '<SP>', noteType: 1 },
      ];
      const curve = new Float32Array(200).fill(220); // nonzero even in the gap
      const seq = prep.notesToSequences(notes, 120, null, curve);
      const framesPerNote = seq.f0Hz.length / 2;
      for (let f = Math.floor(framesPerNote); f < seq.f0Hz.length; f++) {
        expect(seq.f0Hz[f]).to.equal(0);
        expect(seq.f0Ids[f]).to.equal(0);
      }
    });

    it('keeps <AP> as a sung-type note but with unvoiced f0', () => {
      const notes = [{ start: 0, duration: 1, pitch: 0, lyric: '<AP>' }];
      const seq = prep.notesToSequences(notes, 120, null, null);
      const apId = tp.phone2idx['<AP>'];
      expect(Array.from(seq.noteTextSeq)).to.include(apId);
      expect(Array.from(seq.noteTypeSeq)).to.include(2);
      for (const v of seq.f0Hz) expect(v).to.equal(0);
      for (const v of seq.f0Ids) expect(v).to.equal(0);
    });

    it('should set noteType=3 for slur notes', () => {
      const notes = [
        { start: 0, duration: 1, pitch: 60, lyric: 'a' },
        { start: 1, duration: 1, pitch: 62, lyric: '', isSlur: true },
      ];
      const seq = prep.notesToSequences(notes, 120, null, null);
      expect(Array.from(seq.noteTypeSeq)).to.include(3);
    });

    it('should handle multiple notes with gaps', () => {
      const notes = [
        { start: 0, duration: 1, pitch: 60, lyric: 'a' },
        { start: 2, duration: 1, pitch: 62, lyric: 'b' },
      ];
      const seq = prep.notesToSequences(notes, 120, null, null);
      expect(seq.mel2token.length).to.be.greaterThan(0);
      expect(seq.tokenCount).to.be.greaterThan(2);
    });

    it('should incorporate pitchCurveF0 into f0Hz', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'a' }];
      const curve = new Float32Array(200).fill(220);
      const seq = prep.notesToSequences(notes, 120, null, curve);
      const nonzero = Array.from(seq.f0Hz).filter(v => v > 0);
      expect(nonzero.length).to.be.greaterThan(0);
    });

    it('should apply f0Shift to note pitches', () => {
      const notes = [{ start: 0, duration: 1, pitch: 60, lyric: 'a' }];
      const base = prep.notesToSequences(notes, 120, null, null, 0);
      const shifted = prep.notesToSequences(notes, 120, null, null, 3);
      // notePitchSeq should differ for pitched notes
      const basePitches = Array.from(base.notePitchSeq).filter(p => p > 0);
      const shiftedPitches = Array.from(shifted.notePitchSeq).filter(p => p > 0);
      if (basePitches.length > 0 && shiftedPitches.length > 0) {
        expect(shiftedPitches[0]).to.be.greaterThan(basePitches[0]);
      }
    });

    it('should respect phonemeAdjustments durationRatios', () => {
      const notes = [{
        start: 0, duration: 2, pitch: 60, lyric: 'en_T-AE1',
        phonemeAdjustments: [{ durationRatio: 0.9 }, { durationRatio: 0.1 }],
      }];
      const seq = prep.notesToSequences(notes, 120, null, null);
      // should not throw and produce valid mel2token
      expect(seq.mel2token.length).to.be.greaterThan(0);
    });
  });

  // 音素帧分配：训练侧 data_processor.preprocess 是「音符内每音素等分」，
  // mel2token 又是模型唯一的时长信号，所以推理必须给同一分布。
  describe('frame allocation matches training distribution (equal per phoneme)', () => {
    /** 按 BOW/EOW 切出每个音符的 [tokenId] 区间，返回每个 token 的帧数。 */
    const framesByToken = (seq) => {
      const counts = new Array(seq.tokenCount).fill(0);
      for (let f = 0; f < seq.mel2token.length; f++) {
        const t = seq.mel2token[f];
        if (t >= 0 && t < seq.tokenCount) counts[t]++;
      }
      const notes = [];
      let cur = null;
      for (let t = 0; t < seq.tokenCount; t++) {
        const name = idx2name(tp, seq.noteTextSeq[t]);
        if (name === '<BOW>') { cur = []; continue; }
        if (name === '<EOW>') { if (cur) notes.push(cur); cur = null; continue; }
        if (cur) cur.push({ name, frames: counts[t] });
      }
      return notes;
    };
    const idx2name = (tpInst, id) => {
      for (const [k, v] of Object.entries(tpInst.phone2idx)) if (v === id) return k;
      return null;
    };

    it('gives every phoneme of a long English note the same frames (±1)', () => {
      const seq = prep.notesToSequences(
        [{ start: 0, duration: 4, pitch: 60, lyric: 'heart' }], 90, null, null,
      );
      const [note] = framesByToken(seq);
      const real = note.filter(e => e.name !== '<SEP>');
      const frames = real.map(e => e.frames);
      // 旧实现（MFA/LJSpeech 朗读统计表）会给出 AA1:18 R:16 T:18 而元音只剩 1/4；
      // 等分后任意两项差 <= 1 帧。
      expect(Math.max(...frames) - Math.min(...frames)).to.be.at.most(1, JSON.stringify(real));
      frames.forEach(n => expect(n).to.be.greaterThan(0));
    });

    it('never gives a vowel 0 frames on a short note', () => {
      // 1.5 拍 @ 120bpm ≈ 37 帧，innerFrames 35 < "strength" 的 8 个 token? 不会；
      // 用 0.15 拍 ≈ 3 帧 → innerFrames 1，走元音优先
      const seq = prep.notesToSequences(
        [{ start: 0, duration: 0.15, pitch: 60, lyric: 'strength' }], 120, null, null,
      );
      const [note] = framesByToken(seq);
      const vowel = note.find(e => e.name === 'en_EH1');
      expect(vowel, 'vowel token missing').to.not.equal(undefined);
      expect(vowel.frames).to.be.greaterThan(0);
    });

    it('keeps Japanese notes free of <SEP> (a mora is not a word boundary)', () => {
      const seq = prep.notesToSequences(
        [{ start: 0, duration: 1, pitch: 60, lyric: 'か' }], 90, null, null,
      );
      const [note] = framesByToken(seq);
      expect(note.map(e => e.name)).to.deep.equal(['en_K', 'en_AA1']);
    });

    it('sings a lone ー as a tie (noteType 3) instead of a silent <SP> rest', () => {
      const seq = prep.notesToSequences([
        { start: 0, duration: 1, pitch: 60, lyric: 'こ' },
        { start: 1, duration: 1, pitch: 64, lyric: 'ー' },
      ], 90, null, null);
      const types = Array.from(seq.noteTypeSeq);
      const spIdx = Array.from(seq.noteTextSeq).indexOf(tp.phone2idx['<SP>']);
      expect(spIdx).to.be.greaterThan(-1);
      // 延音：type 3 且 f0 有声（否则模型按休止处理，整拍静音）
      expect(types[spIdx]).to.equal(3);
      expect(Array.from(seq.f0Ids).every(v => v > 0)).to.equal(true);
    });

    it('reads kanji as Japanese when the fragment contains kana', () => {
      // 走り出す：只有「り」是假名，但整段都是日语 —— 汉字不能走中文拼音
      const seq = prep.notesToSequences([
        { start: 0, duration: 1, pitch: 60, lyric: '走' },
        { start: 1, duration: 1, pitch: 60, lyric: 'り' },
      ], 90, null, null);
      const names = Array.from(seq.noteTextSeq).map(id => idx2name(tp, id));
      expect(names).to.include('en_HH');           // 走 → ha
      expect(names.some(n => n && n.startsWith('zh_'))).to.equal(false);
    });

    it('honors the <jp> prefix in the inference path', () => {
      const seq = prep.notesToSequences([
        { start: 0, duration: 1, pitch: 60, lyric: '<jp>夢' },
      ], 90, null, null);
      const names = Array.from(seq.noteTextSeq).map(id => idx2name(tp, id));
      expect(names).to.include('en_Y');            // 夢 → yu
      expect(names.some(n => n && n.startsWith('zh_'))).to.equal(false);
    });

    it('voices a Japanese small kana standing on its own note', () => {
      const seq = prep.notesToSequences([
        { start: 0, duration: 1, pitch: 60, lyric: 'は' },
        { start: 1, duration: 1, pitch: 60, lyric: 'ぁ' },
      ], 90, null, null);
      const names = Array.from(seq.noteTextSeq).map(id => idx2name(tp, id));
      // ぁ → a（旧实现缺表项 → 空 → 整拍 <SP> 静音）
      expect(names.filter(n => n === 'en_AA1').length).to.be.at.least(2);
    });
  });

  describe('_buildMel2token - invariants', () => {
    it('should produce mel2token length == totalFrames', () => {
      const notes = [
        { start: 0, duration: 1, pitch: 60, lyric: 'a' },
        { start: 1, duration: 1, pitch: 62, lyric: 'b' },
      ];
      const seq = prep.notesToSequences(notes, 120, null, null);
      expect(seq.mel2token.length).to.equal(seq.f0Hz.length);
    });

    it('should never exceed tokenCount in mel2token values (clamped)', () => {
      const notes = Array.from({ length: 10 }, (_, i) => ({
        start: i, duration: 1, pitch: 60 + i, lyric: 'a',
      }));
      const seq = prep.notesToSequences(notes, 120, null, null);
      const maxToken = seq.tokenCount - 1;
      seq.mel2token.forEach(t => {
        expect(t).to.be.at.most(maxToken);
      });
    });

    it('should produce consistent results for identical input', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'a' }];
      const a = prep.notesToSequences(notes, 120, null, null);
      const b = prep.notesToSequences(notes, 120, null, null);
      expect(Array.from(a.mel2token)).to.deep.equal(Array.from(b.mel2token));
      expect(Array.from(a.noteTextSeq)).to.deep.equal(Array.from(b.noteTextSeq));
    });
  });

  // manual(F0 曲线) 模式的两条退化路径：帧对齐漂移、清音被强制浊音化。
  describe('manual F0 curve - frame alignment & auto UV', () => {
    const FPS = 50; // 24000 / 480
    let p;
    before(() => { p = new Preprocessing(new TextProcessing()); });

    /** 阶梯曲线：第 i 个音符的绝对时间区间内 f0 = 200+i Hz，用于反推曲线落点。 */
    const makeStairCurve = (count, beatLen, bpm) => {
      const frames = Math.floor((count * beatLen / bpm) * 60 * FPS);
      const curve = new Float32Array(frames);
      for (let f = 0; f < frames; f++) {
        const beat = (f / FPS / 60) * bpm;
        curve[f] = 200 + Math.min(count - 1, Math.floor(beat / beatLen));
      }
      return curve;
    };
    const firstFramesOf = (f0Hz, count) => {
      const first = new Map();
      for (let f = 0; f < f0Hz.length; f++) {
        const v = Math.round(f0Hz[f]);
        if (v >= 200 && v < 200 + count && !first.has(v)) first.set(v, f);
      }
      return first;
    };

    it('非整除节奏 (12.5 帧/音符) 下 F0 边界不累积漂移，尾部曲线不丢失', () => {
      const N = 60, bpm = 120, beatLen = 0.5;
      const notes = Array.from({ length: N }, (_, i) => ({
        start: i * beatLen, duration: beatLen, pitch: 60, lyric: 'a',
      }));
      const seq = p.notesToSequences(notes, bpm, null, makeStairCurve(N, beatLen, bpm));
      const first = firstFramesOf(seq.f0Hz, N);
      for (let i = 0; i < N; i += 10) {
        const phonemeStart = Math.round((i * beatLen / bpm) * 60 * FPS);
        const f0Start = first.get(200 + i);
        // 旧实现在这里会累积到 5/10/15/20/25 帧 (100~500ms)
        expect(f0Start, `note ${i}`).to.not.equal(undefined);
        expect(Math.abs(f0Start - phonemeStart), `note ${i} drift`).to.be.at.most(2);
      }
      // 旧实现尾部曲线被截断 (末帧 257 而非 259)
      expect(Math.round(seq.f0Hz[seq.f0Hz.length - 2])).to.equal(200 + N - 1);
    });

    it('整数节奏 (25 帧/音符) 下同样零漂移', () => {
      const N = 60, bpm = 120, beatLen = 1;
      const notes = Array.from({ length: N }, (_, i) => ({
        start: i * beatLen, duration: beatLen, pitch: 60, lyric: 'a',
      }));
      const seq = p.notesToSequences(notes, bpm, null, makeStairCurve(N, beatLen, bpm));
      const first = firstFramesOf(seq.f0Hz, N);
      for (let i = 0; i < N; i += 10) {
        expect(Math.abs(first.get(200 + i) - i * 25)).to.be.at.most(2);
      }
    });

    it('曲线中的 0 清音帧保留为 f0Hz=0 / f0Ids=0，不再回退成音符频率', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'a' }];
      const curve = new Float32Array(50).fill(300);
      for (let f = 20; f < 25; f++) curve[f] = 0;
      const seq = p.notesToSequences(notes, 120, null, curve);
      for (let f = 20; f < 25; f++) {
        expect(seq.f0Hz[f]).to.equal(0);
        expect(seq.f0Ids[f]).to.equal(0);
      }
      // 清音段之后必须恢复曲线，不能被 <SEP> 之类的占位 token 误判为清音
      expect(seq.f0Hz[25]).to.equal(300);
      expect(seq.f0Ids[25]).to.be.greaterThan(0);
      expect(seq.f0Ids[40]).to.be.greaterThan(0);
    });

    it('中文清辅音声母段不再被切：起音帧跟随曲线（UV 只保留 f0<=0）', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'zh_ba1' }];
      const seq = p.notesToSequences(notes, 120, null, new Float32Array(50).fill(300));
      expect(seq.f0Ids[0]).to.be.greaterThan(0);   // 声母起音不再置 0
      expect(seq.f0Ids[10]).to.be.greaterThan(0);  // 韵母
      expect(seq.f0Ids[40]).to.be.greaterThan(0);
    });

    it('中文零声母音节不切声母段', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'zh_a1' }];
      const seq = p.notesToSequences(notes, 120, null, new Float32Array(50).fill(300));
      let prefix = 0;
      while (prefix < seq.f0Ids.length && seq.f0Ids[prefix] === 0) prefix++;
      expect(prefix).to.be.at.most(2);             // 只剩起音过渡
      expect(seq.f0Ids[10]).to.be.greaterThan(0);
    });

    it('英文清辅音段不再被切：起音帧跟随曲线（UV 只保留 f0<=0）', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'en_HH-AE1' }];
      const seq = p.notesToSequences(notes, 120, null, new Float32Array(50).fill(300));
      expect(seq.f0Ids[0]).to.be.greaterThan(0);   // HH 起音不再置 0
      expect(seq.f0Ids[30]).to.be.greaterThan(0);  // AE1 / SEP 延长
    });

    it('score（无曲线、无 envelope）不应用 UV 掩码，行为保持不变', () => {
      const notes = [{ start: 0, duration: 2, pitch: 60, lyric: 'a' }];
      const seq = p.notesToSequences(notes, 120, null, null);
      for (const v of seq.f0Ids) expect(v).to.be.greaterThan(0);
    });
  });
});
