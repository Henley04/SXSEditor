# High-Pitch Recovery Plan: MIDI 82-84 (C6 / High C)

Target: make MIDI 82-84 recognizable and stable, with mora-CER <= 0.20 on a
high-pitch Japanese test set. This plan is written for fast execution on a fresh
instance of the existing SoulX-Singer JA pipeline.

Current status: `S3E5_50.pt` gets CER 0.3929 on two MIDI-79 segments, but at MIDI 84
(C6, 1046.5 Hz) it collapses to 80-105 Hz (MIDI 39-44). MIDI 82 is also unstable.

---

## 0. TL;DR decision tree

Do not start with a large architecture rewrite. The catastrophic 84 output looks like
**prompt-register / prior dominance**, not random noise. Run Phase 0 first; it is cheap
and can change the whole plan.

```
Phase 0 (2 hours)
├─ Prompt shifted to target register?  ──yes──> Prompt-register router + prompt-shift
│                                               augmentation (1-2k updates). Ship.
├─ Vocoder fails on ground-truth C6?   ──yes──> Source-filter/NSF vocoder fine-tune.
├─ Base model beats C at 84?           ──yes──> Forgetting; distill/adapt from base,
│                                               do not continue from C.
└─ All above fail                      ──> Data + architecture phases below.
```

Priority order for model work:

1. Prompt register decoupling (cheapest, highest probability).
2. Real high-register data + pitch-balanced sampling (must-have).
3. Factorized pitch + continuous F0 conditioning (architecture).
4. Register/technique conditioning (falsetto / mixed voice).
5. Soft MoE high expert with frame-level routing (not the hard segment-level LoRA).
6. Auxiliary F0 loss / pitch-shift consistency.
7. Vocoder fix (source-filter / NSF) only if isolation shows it is the bottleneck.

---

## 1. What we already know

### 1.1 Data

- Original GTSinger Japanese subset: 1,999 segments, **maximum note MIDI 77**; only
  **2 segments** contain a note >= MIDI 76.
- WORLD augmentation added 500 segments up to about MIDI 82, and 200 segments targeted
  at 84-86. The latter failed after 250 updates.
- GTSinger overall has 7 sopranos and 9 languages, but its note distribution is mostly
  MIDI 50-70; high notes are sparse even in the full corpus.
- Kiritan's recommended range is roughly B3-D5 (MIDI 59-74), so it does not solve C6
  without shifting.

### 1.2 Model

- Base SoulX-Singer is trained on 42k hours of Mandarin, English, and Cantonese; it is
  **not a Japanese-native model**. The Japanese fine-tune is low-resource.
- Current checkpoint uses:
  - absolute MIDI note embedding (`nn.Embedding(256)`);
  - discrete F0 embedding with 361 bins (C1-B6, 20 cents/bin);
  - LoRA rank 16 on q/v;
  - a second high-pitch LoRA expert with hard segment-level routing;
  - prompt = raw reference mel + prompt condition concatenated before the target.
- Experiments showed:
  - unfreezing pitch encoders for 1,000 updates moved them by only 0.037% / 0.061%;
  - the second expert's B-weight norm stayed tiny (0.029 vs 5.36 for the main LoRA);
  - the 84 failure remained after 800 expert updates and 250 targeted 84-86 updates.

### 1.3 Observed failure

At 2:36.2-2:37.0 s in *Tell Your World*, the score is MIDI 84 (1046.5 Hz, "は").
The SOTA render produced 80-88 Hz (MIDI 39-41), voiced 0.24-0.34. At MIDI 82 the model
often stayed around MIDI 75. This is much lower than a simple "flat high note"; it looks
like the model falls back to a low-register prior.

### 1.4 Caveats

- All CER numbers and audio so far used `n_steps=24`; the base default is 32. Re-run the
  baseline at 32 before making architecture conclusions.
- CER was measured on only 2 segments / 28 mora; the soup ratio was selected on the same
  data. This is not a reliable high-pitch benchmark.
- The prompt was Luo Tianyi (a mid-range voice). A low/mid prompt may dominate the
  high-pitch target. This has not been tested at 84.

---

## 2. Research review: what to borrow

### 2.1 Vocal-range enhancement via multi-singer pre-training

**Paper:** *Enhancing the vocal range of single-speaker singing voice synthesis with
melody-unsupervised pre-training* (arXiv:2309.00284).

Key idea: out-of-range pitch is a data-coverage problem. Pre-train on a large multi-singer
dataset without phoneme timing or pitch annotation, using a phoneme predictor, a speaker
encoder, and frame-level F0 estimation; then fine-tune the target singer. This improves
vocal range without degrading timbre similarity.

Borrow:
- Two-stage training: high-register multi-singer/register pre-training -> Japanese
  target fine-tune.
- Speaker encoder to separate timbre from pitch.
- Do not rely on one singer's pitch range.

### 2.2 Range-melody decoupled pitch representation

**Paper:** *Prompt-Singer: Controllable Singing-Voice-Synthesis with Natural Language
Prompt* (arXiv:2403.11780, NAACL 2024).

Key idea: decouple **vocal range** from **melody**. A range-melody decoupled pitch
representation allows explicit vocal-range control while keeping melodic accuracy.

Borrow:
- Add a **vocal-range / register token** separate from the note F0.
- Condition the decoder on "high register" independently of the exact note, so the model
  can switch production mode before following F0.
- At inference, expose `register=high/falsetto` for high notes.

### 2.3 Technique / register conditioning

**Paper:** *TechSinger: Technique Controllable Multilingual Singing Voice Synthesis via
Flow Matching* (arXiv:2502.12572).

Key idea: phoneme-level technique labels (intensity, mixed voice, falsetto, breathy,
etc.) with a flow-matching model; a technique detector can auto-annotate data.

Borrow:
- Parse GTSinger technique labels (`Mixed_Voice_and_Falsetto`, `Falsetto`, `Breathy`,
  `Pharyngeal`, etc.).
- Add a register/technique embedding to the note encoder and CFM conditioning.
- Oversample falsetto/mixed-voice high notes; a pitch-shifted modal voice is **not** the
  same production as a soprano high C.

### 2.4 MoE conditioned on attributes

**Paper:** *TCSinger 2: Customizable Multilingual Zero-shot Singing Voice Synthesis*
(arXiv:2505.14910).

Key idea: Cus-MOE with expert groups routed by language/style conditions.

Borrow:
- Use a **soft, frame-level** pitch/register router over 2-3 experts.
- Add a load-balancing loss; do not use our hard segment-level gate with a tiny expert.
- High expert should have real capacity (rank 32+ or full-rank), not a 0.029-norm adapter.

### 2.5 Timbre-preserving pitch augmentation

**Papers:**
- *Enhancement of Pitch Controllability using Timbre-Preserving Pitch Augmentation in
  FastPitch* (arXiv:2204.05753).
- *SPA-SVC: Self-supervised Pitch Augmentation for Singing Voice Conversion*
  (arXiv:2406.05692).

Key ideas:
- Pitch-shift must preserve timbre/formants; naive shifting creates unnatural "chipmunk"
  data.
- Cycle pitch shifting (up then down) and SSIM/consistency losses improve robustness in
  unseen pitch regions.
- Training with the same sentence at multiple pitch ranges improves pitch controllability.

Borrow:
- WORLD formant-preserving shift (already used) but with **target-aware 80-88** coverage,
  not a single 82 cap.
- Cycle consistency: synthesize/supervise the same content at p and p+12; encourage shared
  spectral envelope / timbre.
- Add a pitch-shift consistency or SSIM loss between low/high versions.

### 2.6 Factorized pitch representation

**Paper:** *Pitch Class and Octave-Based Pitch Embedding Training Strategies for Symbolic
Music Generation* (CMMR 2023).

Key idea: replace flat MIDI-number embeddings with **pitch class (12) + octave**; musically
similar pitches share embedding components, improving extrapolation and pitch
distributions.

Borrow:
- `note_pitch_encoder`: 12-way pitch-class embedding + octave embedding + a small
  absolute residual.
- This is especially relevant for C6: the model has seen C5 and C4; pitch-class C and
  octave 6 can share statistics.
- Add a continuous cents/log-F0 MLP branch alongside the discrete F0 bins.

### 2.7 Source-filter / pitch-aware vocoder

**Papers/models:**
- *SiFiSinger: A High-Fidelity End-to-End Singing Voice Synthesizer based on Source-Filter
  Model* (arXiv:2410.12536): source-filter model, differentiable F0/mcep reconstruction
  loss, better pitch accuracy.
- Source-filter HiFi-GAN and NSF (neural source-filter) vocoders: explicit periodic
  excitation improves pitch controllability and reduces pitch distortion on unseen data.

Borrow:
- First isolate the vocoder (Phase 0). If ground-truth C6 mel vocodes badly, the model is
  not the only problem.
- If needed, fine-tune a source-filter/NSF vocoder on high-pitch data; or add a harmonic
  excitation branch. Do not retrain the flow model to compensate for a vocoder defect.

### 2.8 Pitch-invariant content / disentanglement

**Papers:**
- *PitchNet: Unsupervised Singing Voice Conversion with Pitch Adversarial Network*
  (arXiv:1912.01852).
- *Self-supervised representations for singing voice conversion* (arXiv:2303.12197).

Key idea: adversarially remove pitch from the content/speaker representation, then inject
pitch separately at the decoder.

Borrow:
- If prompt pitch leakage is confirmed, add a **prompt F0 normalization / speaker
  embedding** path so timbre does not drag the target pitch.
- This can be a smaller change than full PitchNet: strip prompt F0 mean/contour, or use a
  speaker encoder trained with pitch adversarial loss.

---

## 3. Phase 0: isolate the failure (about 2 hours)

### 3.1 Re-run at `n_steps=32`

All current numbers are 24-step. Re-run S50, E3, and base at 32 steps on the same two
segments and on the 84 segment. Keep 24 as an ablation, not as the release number.

### 3.2 Prompt-register A/B (highest priority)

For the 84 segment (segment 23), compare:

1. Low/mid prompt (Luo Tianyi as-is).
2. Prompt pitch-shifted +5, +7, +10 semitones with WORLD, with prompt note pitches and F0
   shifted by the same amount.
3. A real high-register prompt (GTSinger/M4Singer soprano; Japanese if available).
4. No prompt / 1-frame zero prompt.

Measure generated F0, voiced ratio, and CER. If any high-register prompt or shifted prompt
fixes 84, the main problem is prompt-register leakage, not the decoder's pitch range.

Implementation: add `--prompt_shift` to `synth_tyw_lt.py`; shift prompt audio with WORLD
(pyworld) and update prompt `ep_pitches`, `f0_frames`, and `note_pitch_note`.

### 3.3 Vocoder isolation

Take a real soprano C6 recording (or a high-pitch GTSinger clip). Run the model's mel
extractor and vocoder only. Compare F0 and spectrum. If the vocoder cannot reproduce a
ground-truth C6 mel, fix the vocoder before touching the flow model.

### 3.4 Base-vs-C forgetting test

Evaluate official SoulX-Singer base, `soupB35`, `soupC_step_16000`, E3, and S50 on the 84
segment. If the base is better, the Japanese fine-tune has caused catastrophic forgetting
of the high register. In that case:
- train the high path from the base, not from C;
- add L2-SP / EWC regularization to the base high-pitch behavior;
- or distill high-pitch outputs from the base into the Japanese model.

### 3.5 F0 label audit

Compare RMVPE F0 and note F0 for all frames >= MIDI 80:
- octave-error rate;
- voiced/unvoiced errors;
- cents deviation.
If RMVPE is octave-wrong at high pitch, high frames should use note F0 (or note-guided
octave correction). Do not train high pitch on corrupted F0 labels.

### 3.6 Octave-down + pitch-up fallback

Transpose the 84 phrase down 5 or 12 semitones, synthesize in-distribution, then shift the
audio up with WORLD/Rubber Band (formant-preserving). If this is intelligible, it gives a
production fallback and confirms that the decoder can handle the phonemes when the pitch
is in range.

---

## 4. Phase 1: data (the must-have)

### 4.1 Real high-register data

Priority:
1. Japanese high-pitch recordings (best; any soprano C5-C6).
2. GTSinger sopranos (7 singers): filter notes >= MIDI 80; use technique labels; treat
   non-Japanese languages as high-register pretraining data, not as Japanese target data.
3. M4Singer Soprano-1 (Mandarin) and VocalSet soprano (English vowels) for register
   pretraining.
4. PJS (phoneme-balanced Japanese, CC BY-SA 4.0) for Japanese coverage; check range.
5. Kiritan: B3-D5; shift +7..+12 with WORLD for synthetic C6 variants.

Do not rely on pitch-shifted modal voices as the only C6 data. A soprano high C uses
different vocal-fold behavior and formant tuning; real high-register data is required for
natural production.

### 4.2 Synthetic coverage

- WORLD-shift Japanese segments to target maxima 84, 86, 88, not a single 82 cap.
- Generate multiple shifted variants per segment (+3, +5, +7, +9) and keep the original.
- Use formant-preserving shift; verify with F0 and spectral envelope.
- Add pitch-balanced sampling: equal mass per semitone bin 76-88; high frames 10x, not
  3-5x.

### 4.3 Register/technique labels

- Parse GTSinger names for `Mixed_Voice_and_Falsetto`, `Falsetto`, `Breathy`,
  `Pharyngeal`, etc.
- Add `register_id` per note/segment: modal, mixed, falsetto, breathy.
- Oversample falsetto/mixed high notes; at inference, set `register=falsetto/mixed` for
  notes >= 80 or let a small classifier predict it from pitch/energy.

### 4.4 Prompt bank and prompt augmentation

- Build a bank of high-register prompts (soprano, mixed, falsetto).
- During training, randomly shift the prompt by -12..+12 semitones independently of the
  target; update prompt audio, note pitches, and F0.
- Include 10-20% zero-prompt and 10-20% mismatched-register prompt to force the model to
  follow the score F0 rather than the prompt's pitch.
- This is the model-side fix for the prompt-register hypothesis and should be the first
  training change even if Phase 0 shows only a partial effect.

---

## 5. Phase 2: architecture changes (ranked)

### 5.1 Prompt-F0 decoupling (no new heavy module)

- Normalize/remove the prompt F0 contour before the prompt mel is used as a condition, or
  pass a separate timbre embedding.
- Add prompt pitch-shift augmentation (above).
- At inference, expose a prompt-register router: choose/shift the prompt to the target
  register.

This is the cheapest architecture change and directly targets the observed low-register
fallback.

### 5.2 Factorized pitch + continuous F0 conditioning

Add adapters without breaking the base checkpoint:

- `pitch_class_emb(12)` + `octave_emb(10)` + `abs_pitch_residual`; sum into the note
  encoder with a zero-initialized scale.
- `f0_mlp(log_f0_normalized, voiced_flag)` fused via FiLM/AdaLN alongside the existing
  361-bin F0 embedding.
- `relative_pitch = note_pitch - median(prompt_pitch)` as an extra feature; at inference
  use the prompt's median pitch.

This addresses the sparse absolute embeddings at MIDI 84 and improves extrapolation from
C5 to C6.

### 5.3 Register/technique conditioning

- Add `register_emb` to the note encoder and CFM conditioning (FiLM).
- Predict register from pitch/energy if no label; for high notes default to mixed/falsetto.
- TechSinger-style phoneme-level technique labels; GTSinger already provides technique
  tags.

### 5.4 Soft MoE with frame-level routing

Replace the hard segment-level second LoRA with:
- 2-3 experts (normal / high / falsetto) at the decoder or FFN level;
- router conditioned on continuous pitch + register;
- top-2 soft routing, load-balancing loss;
- high expert rank 32 or full-rank; train 3-5k updates.

Our previous hard gate updated the high expert only for high segments; its B norm stayed
at 0.029. The expert never got enough gradient/capacity. A frame-level soft router gives
high frames gradient even in mixed phrases.

### 5.5 Auxiliary F0 / pitch-consistency losses

Options, from cheapest to most expensive:
1. Add an F0 prediction head on the decoder hidden state; supervise with note F0 and
   cleaned real F0; weight high frames 5-10x.
2. Add a differentiable F0 estimator (CREPE/diffsptk) on the generated waveform, as in
   SiFiSinger; back-propagate an F0 L1 loss. This requires a vocoder in the training loop;
   expensive but directly targets pitch.
3. Pitch-shift consistency: same content at p and p+12 should share timbre/spectral
   envelope; use an SSIM/consistency loss (SPA-SVC style).

### 5.6 Vocoder

Only if Phase 0 shows a vocoder failure:
- fine-tune a source-filter/NSF vocoder on high-pitch data;
- add harmonic excitation / pitch-aware source;
- verify C6 ground-truth mel reconstruction before blaming the flow model.

---

## 6. Phase 3: training recipes

### Recipe A (fast, 2-3 hours): prompt + data + expert

Start from `S3E5_50.pt` or E3.

- Freeze main LoRA; train high expert + pitch adapters.
- Data: original + real high-register + WORLD 80-88; 70% high samples.
- Prompt shift augmentation p=0.5; zero prompt p=0.1.
- `high_loss_w=5`, `moe_pitch=78`, pitch-balanced sampler.
- 2-3k updates, lr 1e-4 (expert) / 5e-5 (pitch), n_steps=32 eval.
- Keep 20-30% mid-pitch data to avoid forgetting.

### Recipe B (2-stage, 1 day): high-register pretraining

- Stage 1: multi-singer high-register (GTSinger sopranos, M4Singer soprano, VocalSet)
  with speaker encoder; 5-10k updates; learn high-register production.
- Stage 2: Japanese target fine-tune with LoRA; freeze high-register path; 2-3k updates.
- Inspired by arXiv:2309.00284.

### Recipe C (high specialist, 1 day): separate model + soup

- Train a high-pitch specialist from the base (not C) on 80-88 data, 3-5k updates.
- Soup with S50 (e.g., 50/50 or 70/30) and route high segments to the specialist.
- Soup is cheap and was the only method that improved our CER so far.

### What not to do

- 250-800 updates with a tiny expert, then conclude architecture doesn't work.
- Freeze pitch encoders and expect high-pitch adaptation.
- Use only pitch-shifted modal data for C6.
- Evaluate on 28 mora and select the soup on the same set.
- Use `n_steps=24` for final claims.
- Sweep cfg on two segments as a substitute for model work.

---

## 7. Phase 4: evaluation and acceptance

Build a high-pitch test set:
- *Tell Your World* segment 23 (contains MIDI 84 at 2:36.2-2:37.0).
- Japanese phrases at MIDI 82 and 84, long tones and short notes, with varied consonants.
- Real soprano high-register clips for vocoder/F0 checks.
- At least 100 mora; split dev/test by song/singer.

Metrics:
- mora-CER (primary; target <= 0.20 on 82-84).
- F0 octave-error rate (<5%), median/p90 cents, voiced ratio (>0.9).
- HNR / spectral centroid / harmonic energy above 2 kHz.
- MOS/ABX and "recognizable" binary judgment.
- Ablations: n_steps 24 vs 32; prompt low vs high vs shifted; with/without register
  conditioning; with/without F0 loss.

Acceptance:
- 82 and 84 are intelligible and stable, no 40-Hz collapse.
- CER <= 0.20 on the high-pitch test set.
- No regression on MIDI <= 79 (CER and timbre).
- Release only after n_steps=32 evaluation and a held-out test.

---

## 8. Suggested first-day schedule on a new instance

| Time | Task |
|---|---|
| 0:00-0:30 | Setup, download base + S50, confirm GPU, n_steps=32 |
| 0:30-1:30 | Phase 0: prompt A/B, vocoder, base-vs-C, F0 audit |
| 1:30-2:00 | Decide: prompt fix / vocoder / forgetting / architecture |
| 2:00-4:00 | Data: real high-register + WORLD 80-88 + prompt bank + register labels |
| 4:00-6:00 | Recipe A: prompt-shift aug + pitch-balanced high data + expert 2-3k updates |
| 6:00-7:00 | Evaluate 82/84 at n_steps=32; compare to S50; soup if useful |

If Phase 0 shows prompt shift fixes 84, skip most of the architecture work and ship the
prompt-register router first; then train prompt augmentation for robustness.

---

## 9. References

- SoulX-Singer: <https://arxiv.org/abs/2602.07803>
- GTSinger: <https://arxiv.org/abs/2409.13832>
- Vocal-range pretraining: <https://arxiv.org/abs/2309.00284>
- Prompt-Singer: <https://arxiv.org/abs/2403.11780>
- TechSinger: <https://arxiv.org/abs/2502.12572>
- TCSinger 2: <https://arxiv.org/abs/2505.14910>
- FastPitch timbre-preserving pitch augmentation: <https://arxiv.org/abs/2204.05753>
- SPA-SVC: <https://arxiv.org/abs/2406.05692>
- SiFiSinger: <https://arxiv.org/abs/2410.12536>
- PitchNet: <https://arxiv.org/abs/1912.01852>
- Pitch class + octave embedding: <https://zenodo.org/records/10110056>
- M4Singer: <https://m4singer.github.io/>
- PJS: <https://arxiv.org/pdf/2006.02959>
- Kiritan range: <https://studio-neutrino.com/character/tohoku-kiritan/>
- NSF samples: <https://nii-yamagishilab.github.io/samples-nsf/index.html>
