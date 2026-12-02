#!/usr/bin/env python3
"""Export the VOCALS-only Mel-Band RoFormer to a fixed-shape ONNX graph.

The exported graph does NOT contain STFT/ISTFT.  It takes the band-sorted
complex spectrogram rows and returns the per-band masks:

    x     : float16 [1, FRAMES, INPUT_ROWS*2]
    masks : float16 [1, INPUT_ROWS, FRAMES, 2]

STFT / mask averaging / ISTFT are implemented by the Android application so
that the graph stays a pure transformer that runs on the QNN HTP backend.

Memory note: tracing fp32 needs > 6 GB of RAM, so the default path traces in
fp16 (the weights are fp16 anyway) and stores a single-file fp16 ONNX.  Use
--fp32 only on a big machine.

Usage:
    python export_onnx.py --ckpt MelBandRoformer.ckpt --out melband_roformer_vocals_2s_fp16.onnx
"""
from __future__ import annotations

import argparse
import gc
import json
import os
import sys

import numpy as np
import torch
from torch import nn

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))

from einops import pack, rearrange, unpack  # noqa: E402

from mel_band_roformer import MelBandRoformer  # noqa: E402
import attend as attend_mod  # noqa: E402


# The reference Attend module uses einsum + softmax for flash=False.  Replace it
# with explicit matmuls so the exported graph only uses MatMul/Softmax, both of
# which the QNN HTP backend supports.
def _attend_forward_matmul(self, q, k, v):
    scale = q.shape[-1] ** -0.5 if self.scale is None else self.scale
    sim = torch.matmul(q, k.transpose(-1, -2)) * scale
    attn = sim.softmax(dim=-1)
    attn = self.attn_dropout(attn)
    return torch.matmul(attn, v)


attend_mod.Attend.forward = _attend_forward_matmul


class MaskExtractor(nn.Module):
    """Runs MelBandRoformer from the band-split input up to the raw masks."""

    def __init__(self, model: MelBandRoformer):
        super().__init__()
        self.model = model

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        m = self.model
        x = m.band_split(x)
        store = [None] * len(m.layers)
        for i, block in enumerate(m.layers):
            if len(block) == 3:
                linear_transformer, time_transformer, freq_transformer = block
                x, ft_ps = pack([x], "b * d")
                x = linear_transformer(x)
                (x,) = unpack(x, ft_ps, "b * d")
            else:
                time_transformer, freq_transformer = block

            if m.skip_connection:
                for j in range(i):
                    x = x + store[j]

            x = rearrange(x, "b t f d -> b f t d")
            x, ps = pack([x], "* t d")
            x = time_transformer(x)
            (x,) = unpack(x, ps, "* t d")

            x = rearrange(x, "b f t d -> b t f d")
            x, ps = pack([x], "* f d")
            x = freq_transformer(x)
            (x,) = unpack(x, ps, "* f d")

            if m.skip_connection:
                store[i] = x

        masks = torch.stack([head(x) for head in m.mask_estimators], dim=1)
        masks = rearrange(masks, "b n t (f c) -> b n f t c", c=2)
        return masks[:, 0]


def _unwrap_state_dict(obj):
    if isinstance(obj, dict):
        for key in ("state_dict", "model_state_dict", "model"):
            value = obj.get(key)
            if isinstance(value, dict) and any(k.endswith(".weight") or k == "weight" for k in value):
                return value
        return obj
    return obj


def _strip_prefixes(sd):
    prefixes = ("model.", "module.", "_orig_mod.")
    changed = True
    while changed:
        changed = False
        for prefix in prefixes:
            if sd and all(k.startswith(prefix) for k in sd):
                sd = {k[len(prefix):]: v for k, v in sd.items()}
                changed = True
    return sd


def build_model() -> MelBandRoformer:
    return MelBandRoformer(
        dim=384,
        depth=6,
        stereo=True,
        num_stems=1,
        time_transformer_depth=1,
        freq_transformer_depth=1,
        linear_transformer_depth=0,
        num_bands=60,
        dim_head=64,
        heads=8,
        attn_dropout=0.0,
        ff_dropout=0.0,
        flash_attn=False,          # eager math (Attend is patched to matmuls)
        dim_freqs_in=1025,
        sample_rate=44100,
        stft_n_fft=2048,
        stft_hop_length=441,
        stft_win_length=2048,
        stft_normalized=False,
        zero_dc=True,
        mask_estimator_depth=2,
        mlp_expansion_factor=4,
        use_torch_checkpoint=False,
        skip_connection=False,
        use_pope=False,
    )


def export_spec(model: MelBandRoformer, chunk_samples: int, frames: int) -> dict:
    freq_indices = model.freq_indices.detach().cpu().numpy().astype(np.int64)
    num_freqs_per_band = model.num_freqs_per_band.detach().cpu().numpy().astype(np.int64)
    num_bands_per_freq = model.num_bands_per_freq.detach().cpu().numpy()
    num_bands_per_freq = np.repeat(num_bands_per_freq, 2).astype(np.int64)
    return {
        "format_version": 1,
        "kind": "mel_band_roformer_vocals",
        "sample_rate": 44100,
        "channels": 2,
        "n_fft": 2048,
        "hop_length": 441,
        "win_length": 2048,
        "chunk_samples": int(chunk_samples),
        "frames": int(frames),
        "freq_bins": 1025,
        "num_bands": int(len(num_freqs_per_band)),
        "input_rows": int(len(freq_indices)),
        "input_dim": int(len(freq_indices) * 2),
        "band_dims": [int(v) * 4 for v in num_freqs_per_band.tolist()],
        "freq_indices": [int(v) for v in freq_indices.tolist()],
        "num_bands_per_freq": [int(v) for v in num_bands_per_freq.tolist()],
        "zero_dc": True,
        "normalize": "track_mean_std",
        "input_name": "x",
        "output_name": "masks",
        "model": "KimberleyJSN/melbandroformer (vocals, dim=384, depth=6)",
        "license": "MIT (weights: see upstream)",
    }


def upcast_fp16_to_fp32(src: str, dst: str) -> None:
    """Rewrite every fp16 initializer/constant as fp32 (needs a lot of RAM)."""
    import onnx
    from onnx import numpy_helper

    model = onnx.load(src)
    for init in model.graph.initializer:
        if init.data_type == onnx.TensorProto.FLOAT16:
            arr = numpy_helper.to_array(init).astype(np.float32)
            init.CopyFrom(numpy_helper.from_array(arr, init.name))
    for node in model.graph.node:
        if node.op_type != "Constant":
            continue
        for attr in node.attribute:
            if attr.type == onnx.AttributeProto.TENSOR and attr.t.data_type == onnx.TensorProto.FLOAT16:
                arr = numpy_helper.to_array(attr.t).astype(np.float32)
                attr.t.CopyFrom(numpy_helper.from_array(arr))
    for vi in list(model.graph.input) + list(model.graph.output):
        if vi.type.tensor_type.elem_type == onnx.TensorProto.FLOAT16:
            vi.type.tensor_type.elem_type = onnx.TensorProto.FLOAT
    onnx.save(model, dst)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--spec", default=None)
    ap.add_argument("--chunk-samples", type=int, default=88200, help="2 s @ 44.1 kHz")
    ap.add_argument("--opset", type=int, default=17)
    ap.add_argument("--fp32", action="store_true", help="upcast weights to fp32 (needs >6 GB RAM)")
    ap.add_argument("--no-dynamo", dest="dynamo", action="store_false", default=True)
    args = ap.parse_args()

    frames = 1 + args.chunk_samples // 441
    print(f"chunk_samples={args.chunk_samples} frames={frames}")

    print("loading checkpoint ...", flush=True)
    raw = torch.load(args.ckpt, map_location="cpu", weights_only=False, mmap=True)
    sd = _strip_prefixes(_unwrap_state_dict(raw))
    print(f"checkpoint tensors: {len(sd)}")

    model = build_model()
    missing, unexpected = model.load_state_dict(sd, strict=False)
    del raw, sd
    gc.collect()
    if missing:
        print(f"WARNING missing keys ({len(missing)}): {missing[:8]}")
    if unexpected:
        print(f"WARNING unexpected keys ({len(unexpected)}): {unexpected[:8]}")
    if len(missing) == len(model.state_dict()):
        print("ERROR: state dict does not match the model")
        return 2
    model.eval()

    spec = export_spec(model, args.chunk_samples, frames)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    spec_path = args.spec or os.path.splitext(args.out)[0] + "_spec.json"
    with open(spec_path, "w", encoding="utf-8") as f:
        json.dump(spec, f, ensure_ascii=False, indent=1)
    print("spec:", spec_path, "input_dim", spec["input_dim"], flush=True)

    wrapper = MaskExtractor(model).eval()
    dummy = torch.randn(1, frames, spec["input_dim"], dtype=torch.float32)
    with torch.no_grad():
        ref = wrapper(dummy)
    print("reference mask shape:", tuple(ref.shape), flush=True)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    tmp = os.path.splitext(args.out)[0] + ".tmp.onnx"
    if args.fp32:
        export_model, export_dummy = wrapper, dummy
    else:
        print("tracing in fp16 ...", flush=True)
        export_model, export_dummy = wrapper.half(), dummy.half()
    gc.collect()

    print("exporting ONNX ...", flush=True)
    torch.onnx.export(
        export_model,
        export_dummy,
        tmp,
        opset_version=args.opset,
        input_names=["x"],
        output_names=["masks"],
        do_constant_folding=False,
        dynamo=args.dynamo,
    )
    gc.collect()

    if args.fp32:
        os.replace(tmp, args.out)
    else:
        import onnx
        m = onnx.load(tmp)
        onnx.save(m, args.out)
        del m
        gc.collect()
        for suffix in ("", ".data"):
            try:
                os.remove(tmp + suffix)
            except OSError:
                pass
    print("onnx size:", os.path.getsize(args.out) / 1e6, "MB", flush=True)

    print("validating with onnxruntime (CPU) ...", flush=True)
    import onnxruntime as ort
    sess = ort.InferenceSession(args.out, providers=["CPUExecutionProvider"])
    feed = dummy.numpy() if args.fp32 else dummy.half().numpy()
    got = sess.run(["masks"], {"x": feed})[0].astype(np.float32)
    diff = float(np.max(np.abs(got - ref.numpy())))
    denom = float(np.max(np.abs(ref.numpy()))) + 1e-9
    print(f"max_abs_diff={diff:.6g} relative={diff / denom:.3g}")
    if diff / denom > 1.5e-2:
        print("ERROR: ONNX output deviates from PyTorch")
        return 3
    print("OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
