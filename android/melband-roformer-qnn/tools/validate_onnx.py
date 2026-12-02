#!/usr/bin/env python3
"""Validate the exported fp16 ONNX against the PyTorch model."""
from __future__ import annotations

import argparse
import gc
import os
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from export_onnx import MaskExtractor, _strip_prefixes, _unwrap_state_dict, build_model  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--onnx", required=True)
    ap.add_argument("--frames", type=int, default=201)
    ap.add_argument("--input-dim", type=int, default=7916)
    args = ap.parse_args()

    torch.manual_seed(1234)
    x = torch.randn(1, args.frames, args.input_dim, dtype=torch.float32)

    print("loading model ...", flush=True)
    raw = torch.load(args.ckpt, map_location="cpu", weights_only=False, mmap=True)
    sd = _strip_prefixes(_unwrap_state_dict(raw))
    model = build_model()
    model.load_state_dict(sd, strict=False)
    del raw, sd
    gc.collect()
    model.eval()
    wrapper = MaskExtractor(model).eval()
    with torch.no_grad():
        ref = wrapper(x).numpy()
    print("ref", ref.shape, "absmax", float(np.abs(ref).max()), flush=True)
    del model, wrapper
    gc.collect()

    print("running onnxruntime ...", flush=True)
    import onnxruntime as ort
    sess = ort.InferenceSession(args.onnx, providers=["CPUExecutionProvider"])
    got = sess.run(["masks"], {"x": x.half().numpy()})[0].astype(np.float32)
    print("out", got.shape, flush=True)

    diff = float(np.max(np.abs(got - ref)))
    denom = float(np.max(np.abs(ref))) + 1e-9
    print(f"max_abs_diff={diff:.6g} relative={diff / denom:.3g}")
    print("mean_abs_diff", float(np.mean(np.abs(got - ref))))
    ok = diff / denom < 5e-3
    print("OK" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
