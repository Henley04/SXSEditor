# -*- coding: utf-8 -*-
"""Export MeanFlow diff_estimator to FP32 opset 20 ONNX (DML main path).

MeanFlow specifics (vs CFM export_step1_diffstep.py):
  - checkpoint loaded via load_singer_weights -> auto-adds
    diff_estimator.interval = Linear(1024, 1024, bias=False)
  - diffusion time input is a (t, h) pair: exported ONNX takes two
    float32 (1,) inputs `t` and `h` so one graph serves n_steps in
    {1, 2, 4, 8} (h = 1/n_steps, t = step_index * h). cfg is distilled
    in (cfg=0), so no uncond branch is exported.
  - same dynamo=True native Range RoPE path (SKIP_ROPE_PRECOMPUTE=1)

Usage:
  python export_mf_diffstep.py --task svs --output-dir ..\onnx_models\MF
  python export_mf_diffstep.py --task svc --output-dir ..\onnx_models\MF\SVC
"""
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ['SKIP_ROPE_PRECOMPUTE'] = '1'

import argparse
import time
import torch
import torch.nn as nn
from torch.export import Dim

from export_shared import (
    load_config, FP32_OUTPUT_DIR, export_fp32_opset20, clear_memory,
)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MF_DIR = os.path.join(BASE_DIR, 'SoulX-Singer', 'pretrained_models', 'SoulX-Singer-MeanFlow')
CKPTS = {
    'svs': os.path.join(MF_DIR, 'model-mf.pt'),
    'svc': os.path.join(MF_DIR, 'model-svc-mf.pt'),
}
OUT_DEFAULTS = {
    'svs': os.path.join(FP32_OUTPUT_DIR, 'MF'),
    'svc': os.path.join(FP32_OUTPUT_DIR, 'MF', 'SVC'),
}


class DiffStepMFWrapper(nn.Module):
    """Wrap MeanFlow diff_estimator for ONNX export.

    Inputs mirror CFM diff_step_dml.onnx plus the fixed step size h:
      xt_input : (1, seq, 128) float32  prompt+target mel
      t        : (1,) float32           left endpoint of this step
      h        : (1,) float32           step size = 1 / n_steps
      cond     : (1, seq, 1024) float32 cond_embedding (SVS) / features (SVC)
      xt_mask  : (1, seq) float32
    Output:
      velocity : (1, seq, 128) float32
    """

    def __init__(self, cfm_decoder):
        super().__init__()
        self.diff_estimator = cfm_decoder.model.diff_estimator

    def forward(self, xt_input, t, h, cond, xt_mask):
        diffusion_step = torch.stack((t.reshape(-1), h.reshape(-1)), dim=1)  # (1, 2)
        return self.diff_estimator(xt_input, diffusion_step, cond, xt_mask)


def load_mf_model(config, task, checkpoint):
    import importlib
    from soulxsinger.models.modules.decoder import load_singer_weights
    if task == 'svs':
        cls = importlib.import_module('soulxsinger.models.soulxsinger').SoulXSinger
    else:
        cls = importlib.import_module('soulxsinger.models.soulxsinger_svc').SoulXSingerSVC
    model = cls(config).cpu()
    load_singer_weights(model, checkpoint)
    assert getattr(model, 'meanflow', False), f'{checkpoint} is not a MeanFlow checkpoint'
    model.eval()
    return model


def verify(wrapper, onnx_path, cond_dim, seq_len=1024):
    """Module-level precision check vs docs thresholds: COS >= 0.99, SNR >= 30dB."""
    import numpy as np
    import onnxruntime as ort
    sess = ort.InferenceSession(onnx_path, providers=['CPUExecutionProvider'])
    results = []
    for sl in (seq_len, 997):  # export length + unseen length for dynamic shape check
        torch.manual_seed(0)
        xt = torch.randn(1, sl, 128)
        t = torch.tensor([0.5])
        h = torch.tensor([0.25])
        cond = torch.randn(1, sl, cond_dim)
        mask = torch.ones(1, sl)
        with torch.no_grad():
            ref = wrapper(xt, t, h, cond, mask).numpy().astype(np.float64)
        got = sess.run(None, {
            'xt_input': xt.numpy(), 't': t.numpy(), 'h': h.numpy(),
            'cond': cond.numpy(), 'xt_mask': mask.numpy(),
        })[0].astype(np.float64)
        cos = float((ref.ravel() @ got.ravel()) /
                    (np.linalg.norm(ref) * np.linalg.norm(got) + 1e-12))
        diff = ref - got
        snr = float(20 * np.log10(np.linalg.norm(ref) / (np.linalg.norm(diff) + 1e-12)))
        ok = cos >= 0.99 and snr >= 30
        results.append((sl, cos, snr, ok))
        print(f"  [verify] seq={sl:5d}  COS={cos:.6f}  SNR={snr:.1f}dB  {'OK' if ok else 'FAIL'}")
    return all(r[3] for r in results)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--task', required=True, choices=['svs', 'svc'])
    parser.add_argument('--checkpoint', default=None)
    parser.add_argument('--output-dir', default=None)
    args = parser.parse_args()

    ckpt = args.checkpoint or CKPTS[args.task]
    out_dir = args.output_dir or OUT_DEFAULTS[args.task]
    os.makedirs(out_dir, exist_ok=True)

    print(f"MeanFlow diff_step export: task={args.task} ckpt={ckpt}")
    t0 = time.time()
    config = load_config()
    model = load_mf_model(config, args.task, ckpt)
    wrapper = DiffStepMFWrapper(model.cfm_decoder).eval()
    print(f"  params: {sum(p.numel() for p in wrapper.parameters()) / 1e6:.1f}M")

    cond_dim = config.model.flow_matching.hidden_size
    seq_len = 2048
    args_tuple = (
        torch.randn(1, seq_len, 128, dtype=torch.float32),
        torch.tensor([0.5], dtype=torch.float32),
        torch.tensor([0.25], dtype=torch.float32),
        torch.randn(1, seq_len, cond_dim, dtype=torch.float32),
        torch.ones(1, seq_len, dtype=torch.float32),
    )
    seq_len_dim = Dim('seq_len', min=1, max=10000)
    output_path = os.path.join(out_dir, 'diff_step_mf.onnx')

    export_fp32_opset20(
        wrapper, args_tuple, output_path,
        input_names=['xt_input', 't', 'h', 'cond', 'xt_mask'],
        output_names=['velocity'],
        dynamic_shapes={
            'xt_input': {1: seq_len_dim},
            't': None, 'h': None,
            'cond': {1: seq_len_dim},
            'xt_mask': {1: seq_len_dim},
        },
        decompose_conv_transpose=False,
        fix_mixed_precision=False,
        skip_dml_fixes=True,
    )
    ok = verify(wrapper, output_path, cond_dim)
    del wrapper, model
    clear_memory()
    print(f"  Done in {time.time() - t0:.1f}s -> {output_path} (verify {'PASS' if ok else 'FAIL'})")
    if not ok:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
