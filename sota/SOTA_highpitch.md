# High-pitch SOTA (2026-11-30)

## SOTA
`highpitch_v2/ckpt/S3E5_50.pt`

- 0.5 * `E_hi_boost_step_600.pt` + 0.5 * `E_expert_step_3200.pt`
- E3: previous high-expert boost (soupC -> WORLD high aug -> 150 updates expert boost)
- E5: E3 -> frozen main LoRA, expert + pitch/f0 encoders, 800 updates (lr 1e-4 / 5e-5)

## CER (Tell Your World idx7/8, Luo Tianyi prompt, 28 mora)
| Model | CER |
|---|---:|
| baseline soupC | 0.6071 |
| E3 | 0.4643 |
| E5 | 0.5714 |
| E4 (pitch unfreeze, 1000 upd) | 0.5714 |
| **S3E5_50 (SOTA)** | **0.3929** |

## Reproduce
```bash
python3 synth_tyw_lt.py \
  --ckpt /root/work/ckpt_from0/S3E5_50.pt \
  --out /workspace_out/tell_your_world_SOTA.wav \
  --prompt_lt --cfg 4.0 --prompt_scale 0.9 --n_steps 24 \
  --prompt_frames 250 --lt_t0 2.8 --lt_t1 9.0
```

## Files
- scripts: `highpitch_v2/scripts/`
- weights: `highpitch_v2/ckpt/`
- repo: https://www.modelscope.cn/models/syxppp/soulx-singer-ja-v3
