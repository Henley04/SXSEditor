#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Export an SXSEditor .sxsproj (score) + .sxssinger (prompt) into the note-level
metadata format consumed by the official SoulX-Singer inference code.

Output (into --out):
  prompt.wav   : 24 kHz mono float32 prompt (timbre reference)
  prompt.json  : [{index, language, time, duration, text, phoneme, note_pitch, note_type}]
  target.json  : [segment, ...] same schema, each segment contiguous voice span
  plan.json    : segment placement info (startSec / frames) for the driver

Phoneme strings follow the official DataProcessor protocol:
  one entry per note, English multiple phonemes joined by '-' after the 'en_'
  prefix (e.g. "en_S-AH1-M-ER0"), Chinese a single "zh_<syl><tone>" token.
"""

import argparse
import base64
import io
import json
import math
import os
import re

import numpy as np
import soundfile as sf
from pypinyin import Style, lazy_pinyin

SR = 24000
HOP = 480

EN_PUNCT_RE = re.compile(r'[?.,;:!¡¿"“”‘’«»()\[\]{}<>/\\|+=*#@~^`$%&_]')
EN_WORD_SPLIT_RE = re.compile(r'[\s\-–—]+')
EN_WORD_RE = re.compile(r"^[A-Za-z]+(?:'[A-Za-z]+)*$")
CJK_RE = re.compile(r'[\u4e00-\u9fff\u3400-\u4dbf]')

LETTER_MAP = {
    'a': 'AE1', 'b': 'B', 'c': 'K', 'd': 'D', 'e': 'EH1',
    'f': 'F', 'g': 'G', 'h': 'HH', 'i': 'IH1', 'j': 'JH',
    'k': 'K', 'l': 'L', 'm': 'M', 'n': 'N', 'o': 'AA1',
    'p': 'P', 'q': 'K', 'r': 'R', 's': 'S', 't': 'T',
    'u': 'AH1', 'v': 'V', 'w': 'W', 'x': 'K S', 'y': 'Y',
    'z': 'Z',
}

ZH_ALIASES = {
    'ng': 'n', 'n': 'n', 'hm': 'm', 'hng': 'ng',
}


class Phonemizer:
    def __init__(self, repo_root):
        self.repo = repo_root
        with open(os.path.join(repo_root, 'SoulX-Singer', 'soulxsinger', 'utils',
                               'phoneme', 'phone_set.json'), encoding='utf-8') as f:
            self.phone_set = json.load(f)
        self.phone2idx = {p: i for i, p in enumerate(self.phone_set)}
        with open(os.path.join(repo_root, 'src', 'inference', 'en_g2p_dict.json'),
                  encoding='utf-8') as f:
            self.en_dict = json.load(f)
        self.missing = set()

    # ---------- English ----------
    def _english_g2p(self, word):
        low = word.lower()
        if low in self.en_dict:
            return self.en_dict[low]
        return ' '.join(LETTER_MAP[c] for c in low if c in LETTER_MAP) or None

    def english_words(self, text):
        raw = str(text or '')
        if not re.search(r'[A-Za-z]', raw):
            return None
        cleaned = re.sub(r'[’‘`´]', "'", raw)
        cleaned = EN_PUNCT_RE.sub(' ', cleaned)
        out = []
        for seg in EN_WORD_SPLIT_RE.split(cleaned):
            w = re.sub(r"^'+|'+$", '', seg)
            if not w:
                continue
            if not EN_WORD_RE.match(w):
                w = re.sub(r"[^A-Za-z']", '', w)
            if not w:
                continue
            ph = self._english_g2p(w)
            if not ph:
                continue
            parts = [p for p in ph.split(' ') if p]
            if parts:
                out.append(parts)
        return out or None

    # ---------- Chinese ----------
    def zh_syllable(self, syl):
        key = 'zh_' + syl
        if key in self.phone2idx:
            return key
        base, tone = (syl[:-1], syl[-1]) if syl[-1].isdigit() else (syl, '5')
        for alt_base in (base.replace('v', 'u'), base.replace('ü', 'u'),
                         ZH_ALIASES.get(base), base):
            if not alt_base:
                continue
            for alt_tone in (tone, '5', '1', '2', '3', '4'):
                cand = 'zh_%s%s' % (alt_base, alt_tone)
                if cand in self.phone2idx:
                    return cand
        return None

    # ---------- per note ----------
    def note_phoneme(self, lyric, zh_ctx=None):
        """Return official-format phoneme string for one note, or '<SP>'."""
        ly = (lyric or '').strip()
        if not ly or ly == '-':
            return '<SP>'
        if CJK_RE.search(ly):
            if zh_ctx and ly in zh_ctx:
                tok = zh_ctx[ly]
                if tok:
                    return tok
            syl = lazy_pinyin(ly, style=Style.TONE3, neutral_tone_with_five=True,
                              errors=lambda x: list(x))
            for s in syl:
                if re.match(r'^[a-zA-Zü]+[1-5]?$', s or ''):
                    tok = self.zh_syllable(s.lower())
                    if tok:
                        return tok
            self.missing.add(ly)
            return '<SP>'
        words = self.english_words(ly)
        if not words:
            return '<SP>'
        flat = []
        for wi, w in enumerate(words):
            if wi > 0:
                flat.append('<SEP>')
            flat.extend(w)
        return 'en_' + '-'.join(flat)

    def build_zh_context(self, tokens):
        """Whole-sentence pinyin so polyphones are disambiguated (phrase based)."""
        chars = [t for t in tokens if CJK_RE.search(t or '')]
        if not chars:
            return {}
        s = ''.join(chars)
        syl = lazy_pinyin(s, style=Style.TONE3, neutral_tone_with_five=True)
        ctx = {}
        if len(syl) == len(chars):
            for c, y in zip(chars, syl):
                ctx.setdefault(c, self.zh_syllable(y.lower()) if y else None)
        return ctx


def read_audio_b64(b64):
    raw = base64.b64decode(b64)
    data, sr = sf.read(io.BytesIO(raw), always_2d=True, dtype='float32')
    mono = data.mean(axis=1)
    if sr != SR:
        import librosa
        mono = librosa.resample(mono, orig_sr=sr, target_sr=SR)
    return np.ascontiguousarray(mono, dtype=np.float32)


def build_prompt(sxssinger_path, phon, prompt_sec):
    with open(sxssinger_path, encoding='utf-8') as f:
        d = json.load(f)
    sd = d['singerData']
    wav = read_audio_b64(d['wavBase64'])
    midi = d.get('midiNotes') or []
    dur_sec = [float(x) for x in sd['duration'].split()]
    text = sd['text'].split()
    pitch = [int(float(x)) for x in sd['note_pitch'].split()]
    ntype = [int(float(x)) for x in sd['note_type'].split()]
    trim = float(sd.get('trimOffsetSec') or 0.0)

    assert len(dur_sec) == len(text) == len(pitch) == len(ntype)

    # bpm recovered from beats vs seconds, so midiNotes give real start times
    if len(midi) == len(dur_sec):
        tb = sum(float(m.get('duration', 0)) for m in midi)
        ts = sum(dur_sec)
        bpm = tb * 60.0 / ts if tb > 0 and ts > 0 else 120.0
        starts = [float(m.get('start', 0)) * 60.0 / bpm + trim for m in midi]
    else:
        starts = []
        cur = trim
        for x in dur_sec:
            starts.append(cur)
            cur += x

    ctx = phon.build_zh_context(text)
    notes = []
    for i in range(len(dur_sec)):
        notes.append({
            'start': starts[i],
            'dur': dur_sec[i],
            'lyric': text[i],
            'pitch': pitch[i],
            'type': ntype[i],
            'ph': phon.note_phoneme(text[i], ctx),
        })

    # clip / pad to the requested prompt window
    total = notes[-1]['start'] + notes[-1]['dur']
    end = min(prompt_sec, total) if prompt_sec > 0 else total
    clipped = []
    cursor = 0.0
    for n in notes:
        s = max(n['start'], cursor, 0.0)
        e = min(n['start'] + n['dur'], end)
        if e - s <= 1e-4:
            continue
        if s - cursor > 0.02:
            clipped.append({'start': cursor, 'dur': s - cursor, 'lyric': '',
                            'pitch': 0, 'type': 1, 'ph': '<SP>'})
        clipped.append({**n, 'start': s, 'dur': e - s})
        cursor = e
    if end - cursor > 0.02:
        clipped.append({'start': cursor, 'dur': end - cursor, 'lyric': '',
                        'pitch': 0, 'type': 1, 'ph': '<SP>'})
    end = cursor

    frames = int(math.floor(end * SR / HOP))
    wav = wav[:frames * HOP]
    meta = {
        'index': 'prompt',
        'language': sd.get('language', 'Mandarin'),
        'time': [0, int(round(frames * HOP / SR * 1000))],
        'duration': ' '.join('%.3f' % n['dur'] for n in clipped),
        'text': ' '.join((n['lyric'] or '<SP>') for n in clipped),
        'phoneme': ' '.join(n['ph'] for n in clipped),
        'note_pitch': ' '.join(str(int(n['pitch'])) for n in clipped),
        'note_type': ' '.join(str(int(n['type'])) for n in clipped),
    }
    return wav, meta, frames, end


def build_target(proj_path, frag_index, phon, seg_sec, split_gap_beat, eps_beat,
                 long_gap_sec=1.2, cut_pad_sec=0.15):
    """Split the fragment into contiguous voice segments.

    Long rests are cut out (digital silence is cheaper and cleaner than letting
    the diffusion model sing <SP> for seconds on end); each cut keeps a short
    rest pad on both sides so phrase onsets stay inside the segment.
    """
    with open(proj_path, encoding='utf-8') as f:
        d = json.load(f)
    bpm = float(d['project']['bpm'])
    beat = 60.0 / bpm
    frag = d['fragments'][frag_index]
    raw = sorted(frag['notes'], key=lambda n: n['start'])

    # contiguous note list (absolute start in beats) with rest gaps
    notes = []
    cursor = 0.0
    for n in raw:
        s = float(n['start'])
        e = s + float(n['duration'])
        if s < cursor:
            s = cursor
        if e - s <= 1e-4:
            continue
        if s - cursor > eps_beat:
            notes.append({'start': cursor, 'dur': s - cursor, 'lyric': '',
                          'pitch': 0, 'type': 1, 'is_gap': True})
        notes.append({'start': s, 'dur': e - s, 'lyric': n['lyric'],
                      'pitch': int(n['pitch']), 'type': 2, 'is_gap': False})
        cursor = e
    total_beat = max(float(n['start']) + float(n['duration']) for n in raw)

    # trim leading / trailing rests, keep a short rest pad in front
    i0, i1 = 0, len(notes) - 1
    while i0 < i1 and notes[i0]['is_gap']:
        i0 += 1
    while i1 > i0 and notes[i1]['is_gap']:
        i1 -= 1
    notes = notes[i0:i1 + 1]

    lead_rest = 0.6
    audio_start_beat = max(0.0, notes[0]['start'] - lead_rest)

    long_gap_beat = long_gap_sec / beat
    cut_pad_beat = cut_pad_sec / beat
    seg_max_beat = seg_sec / beat

    segs = []
    cur = []
    seg_start = audio_start_beat
    if notes[0]['start'] - audio_start_beat > eps_beat:
        cur.append({'start': audio_start_beat,
                    'dur': notes[0]['start'] - audio_start_beat,
                    'lyric': '', 'pitch': 0, 'type': 1, 'is_gap': True})
    for n in notes:
        cut = False
        if n['is_gap'] and n['dur'] >= long_gap_beat:
            cut = True
        elif (n['is_gap'] and n['dur'] >= split_gap_beat
              and (n['start'] + n['dur'] - seg_start) > seg_max_beat):
            cut = True
        if cut:
            # keep only a short rest pad on each side of the cut; the middle of
            # the rest becomes digital silence in the merged timeline
            head = min(n['dur'] * 0.5, cut_pad_beat)
            tail = min(n['dur'] - head, cut_pad_beat)
            cur.append({'start': n['start'], 'dur': head, 'lyric': '', 'pitch': 0,
                        'type': 1, 'is_gap': True})
            segs.append((seg_start, cur))
            seg_start = n['start'] + n['dur'] - tail
            cur = ([{'start': seg_start, 'dur': tail, 'lyric': '', 'pitch': 0,
                     'type': 1, 'is_gap': True}] if tail > eps_beat else [])
            continue
        cur.append(n)
    if cur:
        segs.append((seg_start, cur))

    out = []
    plan = []
    for si, (sstart, seg) in enumerate(segs):
        ctx = phon.build_zh_context([n['lyric'] for n in seg])
        dur_sec = [n['dur'] * beat for n in seg]
        frames = int(math.floor(sum(dur_sec) * SR / HOP))
        meta = {
            'index': 'seg_%02d' % si,
            'language': 'English',
            'time': [0, int(round(frames * HOP / SR * 1000))],
            'duration': ' '.join('%.3f' % x for x in dur_sec),
            'text': ' '.join((n['lyric'] or '<SP>') for n in seg),
            'phoneme': ' '.join(phon.note_phoneme(n['lyric'], ctx) for n in seg),
            'note_pitch': ' '.join(str(int(n['pitch'])) for n in seg),
            'note_type': ' '.join(str(int(n['type'])) for n in seg),
        }
        out.append(meta)
        plan.append({'index': meta['index'], 'startSec': round(sstart * beat, 4),
                     'frames': frames})
    return out, plan, bpm, total_beat


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--repo', default=r'D:\Document\electron\SXSEditor')
    ap.add_argument('--proj', required=True)
    ap.add_argument('--fragment', type=int, default=0)
    ap.add_argument('--sxssinger', required=True)
    ap.add_argument('--prompt-sec', type=float, default=12.0)
    ap.add_argument('--seg-sec', type=float, default=20.0)
    ap.add_argument('--split-gap-beat', type=float, default=0.5)
    ap.add_argument('--eps-beat', type=float, default=0.05)
    ap.add_argument('--long-gap', type=float, default=2.0)
    ap.add_argument('--tag', default='frag0')
    ap.add_argument('--out', required=True)
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    phon = Phonemizer(args.repo)

    wav, pmeta, frames, pend = build_prompt(args.sxssinger, phon, args.prompt_sec)
    sf.write(os.path.join(args.out, 'prompt.wav'), wav, SR, subtype='FLOAT')
    with open(os.path.join(args.out, 'prompt.json'), 'w', encoding='utf-8') as f:
        json.dump([pmeta], f, ensure_ascii=False, indent=1)

    segs, plan, bpm, total_beat = build_target(
        args.proj, args.fragment, phon, args.seg_sec,
        args.split_gap_beat, args.eps_beat, long_gap_sec=args.long_gap)
    with open(os.path.join(args.out, 'target.json'), 'w', encoding='utf-8') as f:
        json.dump(segs, f, ensure_ascii=False, indent=1)
    with open(os.path.join(args.out, 'plan.json'), 'w', encoding='utf-8') as f:
        json.dump({'tag': args.tag, 'bpm': bpm, 'promptFrames': frames,
                   'promptSec': round(pend, 3), 'segments': plan}, f, indent=1)

    print('prompt: %.2fs %d frames' % (pend, frames))
    print('segments: %d' % len(segs))
    tot = 0
    for m, p in zip(segs, plan):
        tot += p['frames']
        print('  %-8s start=%7.2fs frames=%5d notes=%4d' % (
            m['index'], p['startSec'], p['frames'], len(m['duration'].split())))
    print('total generated frames: %d (%.1fs)' % (tot, tot * HOP / SR))
    if phon.missing:
        print('WARNING missing zh syllables:', sorted(phon.missing))


if __name__ == '__main__':
    main()
