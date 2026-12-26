'use strict';

const { JP_HIRAGANA_MAP } = require('../../shared/jpPhonemeMap');

// FCSinger config/phone_map_ja.json v1, in ID order (canonical symbol first).
// Keep the score portable: no runtime dependency on the training checkout.
const IDS = new Map();
const SYMBOLS = [
    'PAD', 'SIL sil <SIL> xx', 'PAU pau <SP> <sp> SP',
    'BR br <AP> <ap> <BR> BD AP ap exh asp bp cr vle vf lo mlem hx axh',
    'CL cl <CL> q ʔ Edge GlottalStop', 'N ɴ ɴː ɰ̃ xn', 'a A ay aw', 'aː',
    'b', 'bʲ by', 'c', 'd', 'dz', 'dʑ jh', 'e E eh ey', 'eː',
    'h hh', 'i I i̥ iy', 'iː', 'j y', 'k', 'kʲ ky', 'm mm', 'mʲ my',
    'n nn', 'nː', 'o O ow oy ao', 'oː', 'p pː P', 'pʲ py', 's', 't',
    'ts', 'tɕ ch', 'tː', 'v vy', 'w', 'z', 'ç hy', 'ŋ ng nng',
    'ɕ sh', 'ɟ', 'ɡ g', 'ɡʲ gy', 'ɨ ɨ̥ er', 'ɨː', 'ɯ u U ɯ̥ uh uw', 'ɲ ny',
    'ɸ f', 'ɾ r rr dx', 'ɾʲ ry', 'ʑ zh', 'dʲ dy', 'tʲ ty', 'ɸʲ fy', 'l ld',
    'ɹ', 'θ th', 'ð dh', 'æ ae', 'ɑ aa', 'ʌ ah', 'ə ax', 'ɪ ih',
].map((group, id) => {
    const names = group.split(' ');
    for (const name of names) IDS.set(name, id);
    return names[0];
});
const PAU = IDS.get('PAU');
const CL = IDS.get('CL'); // SIL, PAU, BR and CL all have MIDI pitch 0.
const NUCLEI = new Set('N a aː e eː i iː o oː ɨ ɨː ɯ æ ɑ ʌ ə ɪ'.split(' '));
const FRAME_MS = 5;

// Differences between the editor's JP inventory and svs/data/jacappella_convert.py.
const KANA = {
    ...JP_HIRAGANA_MAP,
    'ん': 'N', 'ぎ': 'g i', 'に': 'n i', 'ひ': 'h i', 'び': 'b i',
    'ぴ': 'p i', 'み': 'm i', 'り': 'r i',
    'ぎゃ': 'g a', 'ぎゅ': 'g u', 'ぎょ': 'g o',
    'いぇ': 'y e', 'ちぁ': 'ch a', 'すぃ': 's i', 'くぅ': 'k w u',
};
const LONG = { a: 'aː', i: 'iː', u: 'ɨː', e: 'eː', o: 'oː', N: 'N' };
const EXTENDS = { a: 'あ', i: 'い', u: 'う', e: 'い', o: 'う' };

function unsupported(lyric) {
    throw new Error(`FCSinger: unsupported lyric or phoneme "${lyric}". Use Japanese kana or explicit phonemes (e.g. jp_k-a).`);
}

function japanesePhones(lyric, tagged) {
    // Apply compatibility normalization only to kana, never to IPA (e.g. kʲ).
    const text = lyric.normalize('NFKC').replace(/\s+/g, '')
        .replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
    // Only the explicit editor tag disambiguates kanji from unsupported Chinese lyrics.
    const kanji = tagged && /[一-鿿]/.test(text) ? require('../pipeline/jpKanjiDict.json') : null;
    const phones = [];
    let vowel;
    for (let i = 0; i < text.length;) {
        const pair = text.slice(i, i + 2);
        const mora = KANA[pair] ? pair : text[i];
        i += mora.length;
        if (mora === 'ー' || mora === EXTENDS[vowel]) {
            if (!LONG[vowel]) unsupported(lyric);
            phones.push(LONG[vowel]);
        } else {
            const reading = KANA[mora] || kanji?.[mora];
            if (!reading) unsupported(lyric);
            // The editor spells じ with j; IPA j is the glide in や.
            phones.push(...reading.split(' ').map(phone => phone === 'j' ? 'dʑ' : phone));
            vowel = phones.at(-1);
        }
    }
    return phones;
}

function explicitPhones(token) {
    return token.split('-').map(part => {
        const phone = part.replace(/^(jp_|en_)/, '');
        if (token.startsWith('en_')) return phone.toLowerCase().replace(/[012]$/, '');
        return token.startsWith('jp_') && phone === 'j' ? 'dʑ' : phone;
    });
}

function parseLyric(lyric) {
    if (typeof lyric !== 'string') throw new TypeError('FCSinger: expected a lyric string.');
    const tagged = /^<jp>/i.test(lyric.trim());
    const text = lyric.trim().replace(/^<jp>/i, '').trim();
    if (!text) return [PAU];
    if (/^(?:[-+]|ー+)$/.test(text)) return []; // Needs the preceding note.
    const phones = text === 'la' ? ['r', 'a'] // Default lyric for new notes and MIDI imports.
        : /[ぁ-ヿｦ-ﾟ一-鿿]/.test(text) ? japanesePhones(text, tagged) : text.split(/\s+/).flatMap(explicitPhones);
    return phones.map(phone => IDS.get(phone) || unsupported(lyric)); // Never emit PAD.
}

/** Show canonical symbols in the editor; a tie alone has no known pitch nucleus. */
function resolveFCSingerPhonemes(lyric) {
    const ids = parseLyric(lyric);
    if (!ids.length) return [{ name: lyric.trim(), display: lyric.trim() }];
    const weights = phoneWeights(ids);
    return ids.map((id, i) => ({ name: SYMBOLS[id], display: SYMBOLS[id], weight: weights[i] }));
}

function phoneWeights(ids, adjustments) {
    if (Array.isArray(adjustments) && adjustments.length === ids.length) {
        const ratios = Array.from(adjustments, a => a?.durationRatio);
        if (ratios.every(r => Number.isFinite(r) && r > 0 && r <= 1)) return ratios;
    }
    // paper/tools/new_songs: keep onsets shorter than vowels.
    return ids.map(id => id <= CL || NUCLEI.has(SYMBOLS[id]) ? 1 : 0.35);
}

/** Monophonic editor notes (fractional beats, MIDI) → FCSinger release score. */
function buildFCSingerScore(notes, bpm) {
    if (!Array.isArray(notes) || !notes.length) throw new TypeError('FCSinger: expected a non-empty note array.');
    if (!Number.isFinite(bpm) || bpm <= 0) throw new RangeError('FCSinger: BPM must be finite and positive.');
    const score = { phn_id: [], phn_dur_ms: [], note_pitch: [] };
    const frame = beat => Math.round(beat * 60000 / bpm / FRAME_MS);
    const epsilon = Math.min(1e-3, bpm / 60000); // activeNotes.NOTE_TIME_EPS, capped at 1 ms.
    let cursor = 0;
    let previousEnd = 0;
    function append(id, end, pitch) {
        score.phn_id.push(id);
        score.phn_dur_ms.push((end - cursor) * FRAME_MS);
        score.note_pitch.push(id <= CL ? 0 : pitch);
        cursor = end;
    }

    for (const note of [...notes].sort((a, b) => a?.start - b?.start)) {
        const { start, duration, pitch, lyric } = note || {};
        if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0
            || !Number.isFinite(pitch) || pitch < 0 || pitch > 127) {
            throw new RangeError(`FCSinger: invalid note timing or MIDI pitch at beat ${start}.`);
        }
        // Quantize absolute boundaries, not lengths. Absorb float32 project-time jitter.
        if (start < previousEnd - epsilon) throw new RangeError(`FCSinger: overlapping notes at beat ${start}.`);
        const from = Math.abs(start - previousEnd) <= epsilon ? cursor : frame(start);
        previousEnd = start + duration;
        const end = frame(previousEnd);
        if (!Number.isSafeInteger(end * FRAME_MS)) throw new RangeError('FCSinger: invalid score duration.');
        if (from > cursor) append(PAU, from, 0);

        const rest = pitch === 0 || note.noteType === 1;
        const continuation = note.isSlur || note.isContinuation || note.noteType === 3;
        let ids = continuation && !rest ? [] : parseLyric(rest && lyric == null ? '' : lyric);
        if (rest) {
            if (!ids.length || ids.some(id => id > CL)) ids = [PAU];
        } else if (!ids.length) {
            const held = score.phn_id.at(-1);
            if (!NUCLEI.has(SYMBOLS[held])) throw new Error(`FCSinger: no preceding vowel for tie at beat ${start}.`);
            ids = [held];
        }
        if (end - from < ids.length) throw new RangeError(`FCSinger: note at beat ${start} too short for ${ids.length} phonemes on the 5 ms grid.`);
        const weights = phoneWeights(ids, note.phonemeAdjustments);
        const total = weights.reduce((a, b) => a + b, 0);
        let used = 0;
        for (let i = 0; i < ids.length; i++) {
            used += weights[i];
            const target = from + Math.round((end - from) * (used / total));
            const latest = end - (ids.length - 1 - i); // Reserve one frame per remaining phone.
            append(ids[i], Math.min(latest, Math.max(cursor + 1, target)), pitch);
        }
    }
    return score;
}

module.exports = { buildFCSingerScore, resolveFCSingerPhonemes };
