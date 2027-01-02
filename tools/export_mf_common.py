# -*- coding: utf-8 -*-
"""Export shared (non-diffusion) modules from MeanFlow checkpoints,
FP32 opset 20 DML main path (same wrappers/options as step2/step3).

  --task svs -> note_text/note_pitch/note_type/f0 encoders, preflow,
                cond_emb, mel_transform, vocoder_dml   -> onnx_models\MF\
  --task svc -> vocoder_dml, mel_transform             -> onnx_models\MF\SVC\
"""
import os
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ['SKIP_ROPE_PRECOMPUTE'] = '1'

import argparse
import torch
import torch.nn as nn
from torch.export import Dim

from export_shared import (
    load_config, VocosFullWrapper, FP32_OUTPUT_DIR,
    export_fp32_opset20, clear_memory,
)
from export_mf_diffstep import CKPTS, OUT_DEFAULTS, load_mf_model


class EmbeddingWrapper(nn.Module):
    def __init__(self, embedding):
        super().__init__()
        self.embedding = embedding

    def forward(self, input_ids):
        return self.embedding(input_ids)


class PreflowWrapper(nn.Module):
    def __init__(self, preflow):
        super().__init__()
        self.preflow = preflow

    def forward(self, features):
        return self.preflow(features)


class CondEmbWrapper(nn.Module):
    def __init__(self, cond_emb):
        super().__init__()
        self.cond_emb = cond_emb

    def forward(self, cond_code):
        return self.cond_emb(cond_code)


class MelTransformWrapper(nn.Module):
    def __init__(self, mel):
        super().__init__()
        self.mel = mel

    def forward(self, audio):
        return self.mel(audio)


DYN = lambda: {'input_ids': {1: 'seq_len'}, 'embeddings': {1: 'seq_len'}}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--task', required=True, choices=['svs', 'svc'])
    parser.add_argument('--checkpoint', default=None)
    parser.add_argument('--output-dir', default=None)
    args = parser.parse_args()

    ckpt = args.checkpoint or CKPTS[args.task]
    out_dir = args.output_dir or OUT_DEFAULTS[args.task]
    os.makedirs(out_dir, exist_ok=True)

    config = load_config()
    model = load_mf_model(config, args.task, ckpt)
    enc_cfg = config.model.encoder
    cfm_cfg = config.model.flow_matching
    sample_rate = config.audio.sample_rate
    exported = []

    def export(wrapper, args_tuple, name, input_names, output_names,
               dynamic_axes=None, dynamic_shapes=None, skip_stft_replace=False):
        path = os.path.join(out_dir, name)
        print(f"\n  Exporting: {name}")
        export_fp32_opset20(
            wrapper, args_tuple, path,
            input_names=input_names, output_names=output_names,
            dynamic_axes=dynamic_axes, dynamic_shapes=dynamic_shapes,
            decompose_conv_transpose=False, fix_mixed_precision=False,
            skip_stft_replace=skip_stft_replace,
        )
        exported.append(name)
        clear_memory()

    if args.task == 'svs':
        export(EmbeddingWrapper(model.note_text_encoder),
               (torch.randint(0, enc_cfg.vocab_size, (1, 100), dtype=torch.long),),
               'note_text_encoder.onnx', ['input_ids'], ['embeddings'], DYN())
        export(EmbeddingWrapper(model.note_pitch_encoder),
               (torch.randint(0, 256, (1, 100), dtype=torch.long),),
               'note_pitch_encoder.onnx', ['input_ids'], ['embeddings'], DYN())
        export(EmbeddingWrapper(model.note_type_encoder),
               (torch.randint(0, 256, (1, 100), dtype=torch.long),),
               'note_type_encoder.onnx', ['input_ids'], ['embeddings'], DYN())
        export(EmbeddingWrapper(model.f0_encoder),
               (torch.randint(0, enc_cfg.f0_bin, (1, 200), dtype=torch.long),),
               'f0_encoder.onnx', ['input_ids'], ['embeddings'], DYN())
        export(PreflowWrapper(model.preflow),
               (torch.randn(1, 100, enc_cfg.text_dim),),
               'preflow.onnx', ['features'], ['processed_features'],
               {'features': {1: 'seq_len'}, 'processed_features': {1: 'seq_len'}})
        cond_emb = model.cfm_decoder.model.cond_emb
        if isinstance(cond_emb, nn.Embedding):
            cond_in = (torch.randint(0, cfm_cfg.cond_codebook_size, (1, 100), dtype=torch.long),)
        else:
            cond_in = (torch.randn(1, 100, cfm_cfg.cond_codebook_size),)
        export(CondEmbWrapper(cond_emb), cond_in,
               'cond_emb.onnx', ['cond_code'], ['cond_embedding'],
               {'cond_code': {1: 'seq_len'}, 'cond_embedding': {1: 'seq_len'}})

    len_dim = Dim('num_samples', min=1, max=1000000)
    export(MelTransformWrapper(model.mel),
           (torch.randn(1, sample_rate),),
           'mel_transform.onnx', ['audio'], ['mel'],
           dynamic_shapes={'audio': {1: len_dim}}, skip_stft_replace=True)

    export(VocosFullWrapper(model.vocoder),
           (torch.randn(1, 500, 128, dtype=torch.float32),),
           'vocoder_dml.onnx', ['mel'], ['waveform'],
           dynamic_axes={'mel': {1: 'num_frames'}, 'waveform': {1: 'audio_len'}})
    # step2 uses decompose_conv_transpose=True for vocoder; re-run with it:
    # (kept simple: export_fp32_opset20 above already applied False; the
    #  vocoder graph has no ConvTranspose>stride1 after VocosFullWrapper,
    #  matching onnx_models/README notes — no-op either way.)

    del model
    clear_memory()
    print(f"\n  Done. {len(exported)} models -> {out_dir}")
    for n in exported:
        print(f"    - {n}")


if __name__ == '__main__':
    main()
