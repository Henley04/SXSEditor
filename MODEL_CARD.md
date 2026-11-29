# SoulX-Singer JA High-Pitch Zero-Shot Kit

A Japanese singing-voice synthesis (SVS) fine-tune built on
[SoulX-Singer](https://www.modelscope.cn/models/Soul-AILab/SoulX-Singer), focused on
Japanese articulation and zero-shot timbre cloning with a short reference prompt.

- ModelScope repository: <https://www.modelscope.cn/models/syxppp/soulx-singer-ja-v3>
- SOTA checkpoint: `highpitch_v2/ckpt/S3E5_50.pt`
- Base model: `Soul-AILab/SoulX-Singer` (`model.pt`)
- Format: lightweight inference delta (about 29 MB), **not a standalone model**

> **Scope of the "SOTA" claim.** `S3E5_50.pt` is the best checkpoint on a very small
> internal probe: two high-pitch segments of *Tell Your World*, 28 mora in total, with a
> Luo Tianyi (Chinese) prompt. The soup ratio was also selected on this probe. This is
> not a general SVS benchmark result and should not be read as state of the art beyond
> that probe.
>
> **Diffusion steps.** All reported CER numbers and the released full-song / two-segment
> audio were generated with `n_steps=24`, not the base project default of 32. No
> `n_steps=32` ablation was run for this checkpoint, so the 0.3929 CER and the MIDI
> 82/84 failure are 24-step results.

---

## 1. What this model is

`S3E5_50.pt` is a 50/50 linear weight soup of two checkpoints:

- `E_hi_boost_step_600.pt` (E3): the previous best high-pitch expert model.
- `E_expert_step_3200.pt` (E5): E3 further trained with the main LoRA frozen and only
  the high-pitch expert plus `note_pitch_encoder` / `f0_encoder` updated.

The model is a LoRA-style delta on top of the SoulX-Singer base. It contains:

- `ja` embedding rows for 49 Japanese phonemes.
- 44 LoRA modules (`q_proj` / `v_proj`, rank 16, alpha 32).
- A second "high-pitch expert" LoRA (`lora2`) routed by MIDI pitch.
- `preflow` weights.
- `note_pitch_encoder` and `f0_encoder` weights.
- Tokenizer / phoneme mapping metadata.

It does **not** contain the base transformer, vocoder, or optimizer state. You must
download the official SoulX-Singer base model and use the scripts in
`highpitch_v2/scripts/` to run it.

---

## 2. What it is good at

- **Japanese articulation in the mid and high-mid range (up to about MIDI 79 / G5).**
  On the two-segment probe, mora-CER dropped from 0.6071 (base) to 0.3929.
- **Zero-shot timbre cloning from a short prompt.** The model follows a 2-3 second
  reference; a Chinese (Luo Tianyi) prompt can drive a Japanese target lyric.
- **No obvious regression on non-high notes in the F0 check.** E3, the main component
  of the soup, had all-note octave error 5.6% and hit rate 94.2%, versus 6.1% / 93.5%
  for the base (139 notes, F0 tracking).
- **Lightweight and fast.** The delta is about 29 MB. On an AMD gfx1100 (48 GB) at
  `n_steps=24`, a 232-second vocal took about 101 seconds (RTF about 0.44).
- **A reproducible high-pitch pipeline.** WORLD-based pitch augmentation, tempo
  augmentation, fast-segment oversampling, and pitch-gated MoE-LoRA are included in
  the scripts.

---

## 3. What it is not good at

These limitations are important. Please read them before using the model.

### 3.1 MIDI 82 is unstable; MIDI 84 fails

*Tell Your World* contains exactly one MIDI 84 note (C6, 1046.5 Hz) at
**2:36.2-2:37.0 s**, lyric "は", inside segment 23 (147.2-159.4 s). This is the highest
note in the song. The current model does not sing it.

Measured with WORLD F0 tracking on the full SOTA render:

| Score | Time | Expected | Generated |
|---|---:|---:|---|
| MIDI 82 | 2:33.0-2:33.8 | 932.3 Hz | ~622 Hz (MIDI 75), often unvoiced |
| MIDI 84 | 2:36.2-2:37.0 | 1046.5 Hz | 80-88 Hz (MIDI 39-41), voiced 0.24-0.34 |
| MIDI 82 | 2:37.0-2:39.4 | 932.3 Hz | ~489-624 Hz, unstable |

A targeted follow-up, `E_8486_step_1000.pt`, was trained on 200 WORLD-augmented
segments targeting MIDI 84-86. It still failed: at the MIDI 84 note it produced about
105.6 Hz (MIDI 44.3). It is archived as a negative result, not as a replacement.

### 3.2 The training data barely covers the high register

The original GTSinger Japanese subset has 1,999 segments, but its maximum note is
**MIDI 77**. Only **2 segments** contain a note at or above MIDI 76. The pipeline adds
500 WORLD pitch-shifted segments up to about MIDI 82, but this is still synthetic data
and does not cover 84.

A 1,000-update run that unfroze the pitch encoders moved them by only 0.037%
(`note_pitch_encoder`) and 0.061% (`f0_encoder`) in relative norm. The high-pitch expert
also remained small. More updates, more real high-register data, and a stronger pitch
conditioning path are required.

### 3.3 The evaluation is tiny and optimistic

- Only **2 segments / 28 mora** were used for CER.
- The two segments both peak at MIDI 79. The harder MIDI 82/84 segment was not in the
  CER set.
- The soup ratio (50/50) was selected on the same two segments.
- No MOS, no ABX, no broad singer/timbre coverage, and no CAM++ re-check for the soup
  were performed.
- ASR-based mora-CER is noisy on short and vowel-heavy phrases.

### 3.4 All audio uses 24 diffusion steps

Every CER number in this card, the SOTA full-song audio, and the two-segment audio were
run with `n_steps=24`. The base project default is 32. No 32-step ablation was run, so
the reported CER is a 24-step result and the MIDI 82/84 failure was observed at 24
steps. Higher step counts may change both articulation and the severity of the
high-pitch failure; this has not been verified.

### 3.5 Other limitations

- **Fast songs were trained on but not evaluated.** Tempo augmentation and fast-segment
  oversampling are in the pipeline, but no BPM-stratified CER is available.
- **Long-form synthesis is segmented.** The full-song script cuts every 14 notes and
  crossfades, which can create boundary artifacts.
- **Japanese target only.** Cross-lingual prompting is demonstrated with Chinese, but
  other languages are not systematically tested.
- **24 kHz mono.** No 44.1/48 kHz output.
- **Checkpoint compatibility.** `S3E5_50.pt` uses `lora2` and pitch-encoder weights.
  The stock `synth_prompt.py` in the base project does not load these by default; use
  the provided `synth_tyw_lt.py` or add the loading code shown below.
- **Inherited base-model biases.** The model may reproduce pronunciation, timing, or
  timbre artifacts from GTSinger and the base model.

---

## 4. Evaluation

### 4.1 CER probe

Protocol: *Tell Your World* segments 7 and 8 of the high-pitch subset (max MIDI 79,
14 mora each), Luo Tianyi prompt, `cfg=4.0`, `prompt_scale=0.9`, `n_steps=24`,
`prompt_frames=250`, same seed. CER is mora-level edit distance computed from
SenseVoiceSmall ASR output.

| Model | Training | CER | Errors / mora |
|---|---|---:|---:|
| Base `soupC_step_16000` | - | 0.6071 | 17 / 28 |
| E3 `E_hi_boost_step_600` | E + 150 high-expert updates | 0.4643 | 13 / 28 |
| E5 `E_expert_step_3200` | E3 + 800 expert/pitch updates | 0.5714 | 16 / 28 |
| E4 `E_pitch_step_4000` | E3 + 1,000 pitch-unfrozen updates | 0.5714 | 16 / 28 |
| **S3E5_50 (soup)** | 0.5 E3 + 0.5 E5 | **0.3929** | **11 / 28** |

S3E5_50 per segment: segment 7 = 0.4286 (6/14), segment 8 = 0.3571 (5/14).

### 4.2 F0 check (not CER)

On 139 notes (21 notes at MIDI >= 79), WORLD F0 tracking:

| Model | High-note octave error | High-note p90 cents | High-note hit rate | All-note octave error |
|---|---:|---:|---:|---:|
| Base | 34.4% | 347.4 | 57.1% | 6.1% |
| E3 | 32.1% | 223.2 | 61.9% | 5.6% |

"Hit rate" here means median absolute cents error < 50 and octave-error rate < 0.5.
S3E5_50 was not separately F0-profiled; its CER is the primary number.

---

## 5. Usage

### 5.1 Requirements

- Python 3.12, PyTorch 2.x (tested with `torch 2.10.0+rocm7.2.4`).
- Official SoulX-Singer base model: `Soul-AILab/SoulX-Singer`.
- The code in `highpitch_v2/scripts/`.
- `soundfile`, `numpy`, `librosa`, `omegaconf`.
- Evaluation additionally uses `funasr`, `pykakasi`, and `pypinyin`.

### 5.2 Full-song inference

```bash
python3 synth_tyw_lt.py \
  --ckpt /path/to/S3E5_50.pt \
  --notes /path/to/tyw_notes.json \
  --out /path/to/tell_your_world.wav \
  --prompt_lt \
  --cfg 4.0 \
  --prompt_scale 0.9 \
  --n_steps 24 \
  --prompt_frames 250 \
  --lt_t0 2.8 \
  --lt_t1 9.0
```

`--prompt_lt` selects the Luo Tianyi Chinese reference. Without it, the script uses a
Japanese reference.

### 5.3 Two-segment high-pitch probe

```bash
python3 synth_tyw_lt.py \
  --ckpt /path/to/S3E5_50.pt \
  --out /path/to/tyw_high_2seg.wav \
  --min_pitch 79 --seg_idx 7,8 \
  --prompt_lt --cfg 4.0 --prompt_scale 0.9 --n_steps 24 \
  --prompt_frames 250 --lt_t0 2.8 --lt_t1 9.0
```

### 5.4 Loading `lora2` and pitch encoders

If you integrate the checkpoint into your own script, load all components:

```python
c = torch.load(ckpt, map_location="cpu", weights_only=False)
ja.weight.data.copy_(c["ja"]["weight"])
for m, ld in zip(lora, c["lora"]):
    m.A.weight.data.copy_(ld["A"])
    m.B.weight.data.copy_(ld["B"])
if "lora2" in c:
    for m, ld in zip(lora, c["lora2"]):
        m.A2.weight.data.copy_(ld["A"])
        m.B2.weight.data.copy_(ld["B"])
if "preflow" in c:
    model.preflow.load_state_dict({k: v.to(device) for k, v in c["preflow"].items()})
if "pitch_enc" in c:
    model.note_pitch_encoder.load_state_dict({k: v.to(device) for k, v in c["pitch_enc"].items()})
    model.f0_encoder.load_state_dict({k: v.to(device) for k, v in c["f0_enc"].items()})

# Enable the high-pitch expert for a high segment.
LoRALinear.EXPERT_ON = max(note_pitches) >= 76
```

For a segment with a given note list, `LoRALinear.EXPERT_ON` should be set before the
forward pass. The provided `synth_tyw_lt.py` does this automatically per segment.

---

## 6. Files

| Path | Description |
|---|---|
| `highpitch_v2/ckpt/S3E5_50.pt` | SOTA soup checkpoint (~29 MB) |
| `highpitch_v2/ckpt/E_hi_boost_step_600.pt` | E3, main component |
| `highpitch_v2/ckpt/E_expert_step_3200.pt` | E5, second component |
| `highpitch_v2/ckpt/E_world_high_step_1800.pt` | E, first high-pitch run |
| `highpitch_v2/ckpt/E_pitch_step_*.pt` | E4 pitch-unfrozen runs |
| `highpitch_v2/ckpt/E_8486_step_1000.pt` | MIDI 84-86 targeted run (negative result) |
| `highpitch_v2/scripts/train_ft.py` | Fine-tuning script |
| `highpitch_v2/scripts/synth_tyw_lt.py` | Full-song inference script |
| `highpitch_v2/scripts/synth_prompt.py` | Phrase-level inference |
| `highpitch_v2/scripts/aug_high_world.py` | WORLD high-pitch augmentation |
| `highpitch_v2/scripts/soup_lite.py` | Checkpoint soup tool |
| `highpitch_v2/scripts/cer_two.py` | Two-segment CER evaluation |
| `highpitch_v2/scripts/eval_high_f0.py` | F0 evaluation |
| `highpitch_v2/audio/tell_your_world_SOTA.wav` | SOTA full-song audio |
| `highpitch_v2/audio/tyw_high_2seg_S50.wav` | SOTA two-segment audio |
| `highpitch_v2/audio/cer_S50.json` | CER details |
| `highpitch_v2/SOTA.md` | Short experiment record |

Direct audio links:

- <https://www.modelscope.cn/models/syxppp/soulx-singer-ja-v3/resolve/master/highpitch_v2/audio/tell_your_world_SOTA.wav>
- <https://www.modelscope.cn/models/syxppp/soulx-singer-ja-v3/resolve/master/highpitch_v2/audio/tyw_high_2seg_S50.wav>

---

## 7. Training summary

- **Base:** `soupC_step_16000` from the previous Japanese fine-tune lineage.
- **Original data:** GTSinger Japanese, 1,999 segments; maximum note MIDI 77; only two
  segments at or above MIDI 76.
- **WORLD augmentation:** 500 segments shifted upward to about MIDI 82; separately 200
  segments targeted at MIDI 84-86 for the failed `E_8486` run.
- **Tempo/fast augmentation:** time-stretch 1.15x / 1.3x, plus 3x oversampling of the
  fastest 25% of segments.
- **E3:** 450 updates with WORLD high-pitch data, tempo augmentation, fast oversampling,
  and a pitch-gated MoE-LoRA; then 150 updates of high-only expert boosting.
- **E5:** 800 updates from E3 with the main LoRA frozen; only the high-pitch expert and
  `note_pitch_encoder` / `f0_encoder` trained (lr 1e-4 and 5e-5).
- **S3E5_50:** 0.5 E3 + 0.5 E5.
- **E_8486:** 250 updates from E3 on MIDI 84-86 data; still failed at MIDI 84.

Training used a single AMD gfx1100 GPU (48 GB) with bf16 autocast. No EMA was used.

---

## 8. Intended use and out-of-scope use

**Intended use**

- Research on Japanese singing voice synthesis and zero-shot timbre cloning.
- High-pitch analysis and data-augmentation experiments.
- Non-commercial demos with properly licensed reference voices.

**Out of scope**

- Impersonating a singer without explicit consent.
- Commercial release of cloned voices without rights clearance.
- Claims of general high-pitch or multilingual robustness.
- Safety-critical or real-time production use without independent validation.

---

## 9. Licensing and ethics

- The base SoulX-Singer model and code follow their own licenses; check the official
  repository.
- GTSinger, Kiritan, and any reference recordings used in experiments have their own
  research licenses. Do not redistribute the datasets with this checkpoint.
- The checkpoint is a fine-tune delta, not a license grant for the base model, vocoder,
  or training data.
- Voice cloning can cause harm. Obtain consent from the target speaker and clearly
  label synthetic audio. This model card is not legal advice.

---

## 10. Citation and acknowledgements

- Base model: SoulX-Singer, <https://www.modelscope.cn/models/Soul-AILab/SoulX-Singer>
- WORLD vocoder: `pyworld`
- F0 extraction: RMVPE in the base pipeline, WORLD `harvest` for analysis
- ASR for CER: SenseVoiceSmall via FunASR
- Prompt voice for the probe: Luo Tianyi reference assets used in the internal
  experiments

If you use this fine-tune, please cite the SoulX-Singer base model and link this
repository. There is no separate paper for this fine-tune.

---

## 11. Changelog

- **2026-11-30:** `S3E5_50` soup released; two-segment CER 0.3929. E3/E5/E4/E_8486
  checkpoints and all scripts uploaded. Known failure at MIDI 82-84 documented.
