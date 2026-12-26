const { describe, it } = globalThis.describe ? globalThis : require('node:test');
const assert = require('node:assert/strict');
const { buildFCSingerScore, resolveFCSingerPhonemes } = require('../src/inference/fcsinger/score');

const note = (lyric, start = 0, duration = 1, pitch = 60) => ({ lyric, start, duration, pitch });

describe('FCSinger score frontend', () => {
    it('keeps leading and short inter-note pauses in fractional editor beats without mutating notes', () => {
        const notes = Object.freeze([
            note('い', 300 / 480, 0.5, 72),
            note('あ', 120 / 480, 160 / 480, 69),
        ]);
        assert.deepEqual(buildFCSingerScore(notes, 120), {
            phn_id: [2, 6, 2, 17],
            phn_dur_ms: [125, 165, 25, 250],
            note_pitch: [0, 69, 0, 72],
        });
    });

    it('rounds every absolute triplet boundary rather than accumulating rounded note lengths', () => {
        const notes = Array.from({ length: 300 }, (_, i) => note('か', i / 3, 1 / 3));
        const { phn_dur_ms } = buildFCSingerScore(notes, 137);
        assert.equal(phn_dur_ms.length, notes.length * 2);
        let elapsed = 0;
        for (let i = 0; i < notes.length; i++) {
            const [onset, vowel] = phn_dur_ms.slice(i * 2, i * 2 + 2);
            assert.ok(onset > 0 && onset < vowel && onset % 5 === 0 && vowel % 5 === 0);
            elapsed += onset + vowel;
            assert.equal(elapsed, Math.round((i + 1) / 3 * 12000 / 137) * 5);
        }
    });

    it('resolves Japanese digraphs, long vowels, moraic N, closures and glides to canonical IPA', () => {
        const lyric = '<jp>ｷｮｰんッじやに';
        const symbols = ['kʲ', 'o', 'oː', 'N', 'CL', 'dʑ', 'i', 'j', 'a', 'n', 'i'];
        assert.deepEqual(resolveFCSingerPhonemes(lyric).map(p => p.display), symbols);
        assert.deepEqual(resolveFCSingerPhonemes('<jp>夢').map(p => p.name), ['j', 'ɯ', 'm', 'e']);
        assert.throws(() => resolveFCSingerPhonemes('夢'), /unsupported/);
        const score = buildFCSingerScore([note(lyric)], 120);
        assert.deepEqual(score.phn_id, [21, 26, 27, 5, 4, 13, 17, 19, 6, 24, 17]);
        assert.deepEqual(score.note_pitch, [60, 60, 60, 60, 0, 60, 60, 60, 60, 60, 60]);
    });

    it('accepts explicit SoulX, IPA and ARPAbet phones, and the editor default lyric', () => {
        const lyric = 'jp_sh-i jp_n-o-k-o ɾʲ ɯ en_HH-AH1-D';
        const score = buildFCSingerScore([note(lyric), note('la', 1)], 120);
        assert.deepEqual(score.phn_id, [40, 17, 24, 26, 20, 26, 50, 46, 16, 61, 11, 49, 6]);
        assert.deepEqual(resolveFCSingerPhonemes('jp_sh-i'), [
            { name: 'ɕ', display: 'ɕ', weight: 0.35 }, { name: 'i', display: 'i', weight: 1 },
        ]);
    });

    it('holds only the nucleus across editor and MIDI continuation forms, following each new pitch', () => {
        const score = buildFCSingerScore([
            note('し'), note('-', 1, 1, 62), note('ー', 2, 1, 64),
            { ...note('し', 3, 1, 65), noteType: 3 },
            { ...note('', 4, 1, 67), isSlur: true },
            { ...note('', 5, 1, 69), isContinuation: true },
        ], 120);
        assert.deepEqual(score.phn_id, [40, 17, 17, 17, 17, 17, 17]);
        assert.deepEqual(score.note_pitch, [60, 60, 62, 64, 65, 67, 69]);
        assert.deepEqual(resolveFCSingerPhonemes('-'), [{ name: '-', display: '-' }]);
    });

    it('distinguishes pauses, breaths, closures and silence from PAD and clears pitch for each', () => {
        const score = buildFCSingerScore([
            note(''), note('<SP>', 1), note('<AP>', 2, 1, 0), note('CL', 3), note('sil', 4),
            { ...note('あ', 5), noteType: 1 }, note('あ', 6, 1, 0), note('っ', 7, 1, 0),
        ], 120);
        assert.deepEqual(score.phn_id, [2, 2, 3, 4, 1, 2, 2, 4]);
        assert.deepEqual(score.note_pitch, [0, 0, 0, 0, 0, 0, 0, 0]);
    });

    it('honors duration ratios while reserving at least one 5 ms frame per phone', () => {
        const phonemeAdjustments = [{ durationRatio: 0.8 }, { durationRatio: 0.2 }];
        const score = buildFCSingerScore([
            { ...note('か'), phonemeAdjustments },
            { ...note('か', 1, 0.02), phonemeAdjustments },
        ], 120);
        assert.deepEqual(score.phn_dur_ms, [400, 100, 5, 5]);
    });

    it('rejects unknown lyrics or phones instead of dropping characters or inventing an ID', () => {
        for (const lyric of ['你好', 'あ中', 'zh_ni3', 'jp_k-unknown', 'PAD', 'constructor']) {
            assert.throws(() => buildFCSingerScore([note(lyric)], 120), /unsupported lyric or phoneme/);
            assert.throws(() => resolveFCSingerPhonemes(lyric), /unsupported lyric or phoneme/);
        }
    });

    it('rejects impossible timing, bad MIDI, and ties without a contiguous vowel', () => {
        assert.throws(() => buildFCSingerScore([], 120), /non-empty/);
        assert.throws(() => buildFCSingerScore([note('あ')], 0), /BPM/);
        for (const bad of [note('あ', -1), note('あ', 0, NaN), note('あ', 0, 1, 128)]) {
            assert.throws(() => buildFCSingerScore([bad], 120), /invalid note/);
        }
        assert.throws(() => buildFCSingerScore([note('あ'), note('い', 0.5)], 120), /overlap/);
        assert.throws(() => buildFCSingerScore([note('か', 0, 0.01)], 120), /too short/);
        assert.throws(() => buildFCSingerScore([note('あ'), note('-', 2)], 120), /tie/);
    });
});
