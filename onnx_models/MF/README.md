# SoulX-Singer MeanFlow ONNX（FP32 / Opset 20 / DirectML 兼容）

[SoulX-Singer](https://github.com/Soul-AILab/SoulX-Singer) 官方 **MeanFlow 蒸馏权重**（[SVS + SVC checkpoint 备份](https://www.modelscope.cn/models/syxppp/SoulX-Singer-MeanFlow)）的 ONNX 导出，覆盖歌声合成（SVS）与歌声转换（SVC）两条推理管线，面向 **非 PyTorch 环境部署**（DirectML / TensorRT / CPU onnxruntime 均可加载）。

## 为什么是 MeanFlow

原版 SoulX-Singer 的扩散声学生成器（CFM / flow matching）推理需要 **32 步采样 + CFG=3**（每步还要跑一次无条件前向，实际 64 次网络评估）。MeanFlow 把 classifier-free guidance **蒸馏进网络权重**，采样时：

| | 原版 CFM | MeanFlow（本仓库） |
|---|---|---|
| 采样步数 | 32 | **1 / 2 / 4 / 8**（默认 4） |
| CFG | 3（每步 2 次前向） | **0**（已蒸馏，每步 1 次前向） |
| 每序列网络评估次数 | 64 | **4**（默认） |
| 结构差异 | — | `diff_estimator` 新增 `interval` Linear(1024×1024)，时间条件从标量 `t` 变为区间 `(t, h)` |

配合 ONNX FP32 静态/动态形状图，端到端合成速度提升一个数量级，且主观/客观指标接近无损（模块级精度见下文）。适配代码即官方仓库 PR #52（`cli/inference.py`、`soulxsinger/models/modules/{decoder,flow_matching,llama}.py`）。

## 目录结构

```
/                 # SVS 全套（9 个模型，来自 model-mf.pt）
├── diff_step_mf.onnx(.data)     MeanFlow 单步速度预测（核心，含 interval 层）
├── note_text_encoder.onnx       歌词音素嵌入
├── note_pitch_encoder.onnx      音符音高嵌入
├── note_type_encoder.onnx       音符类型嵌入
├── f0_encoder.onnx              F0 轮廓嵌入
├── preflow.onnx                 ConvNeXtV2 预处理流
├── cond_emb.onnx                条件嵌入（512→1024）
├── mel_transform.onnx           波形→Mel（STFT，参考/对齐用）
├── vocoder_dml.onnx             Vocos 声码器（含完整 ISTFT，输出 waveform）
└── SVC/              # SVC 套（来自 model-svc-mf.pt）
    ├── diff_step_mf.onnx(.data)
    ├── mel_transform.onnx
    └── vocoder_dml.onnx
```

全部模型：**FP32、opset 20**；权重外置为同名 `.onnx.data`（下载需与 `.onnx` 同目录）。不含 STFT/DFT/Col2Im/大 stride ConvTranspose 等 DML 不支持算子（mel_transform 使用原生 STFT 算子，供带 STFT 支持的 runtime；DML 场景可换用 [SoulX-Singer-onnx-directml](https://www.modelscope.cn/models/syxppp/SoulX-Singer-onnx-directml) 的同名文件）。

## 模型输入 / 输出

### diff_step_mf.onnx（SVS 与 SVC 同名图，权重不同）

| 名称 | 类型 | 形状 | 说明 |
|---|---|---|---|
| `xt_input` | float32 | `(1, seq, 128)` | prompt mel + 当前步目标 mel 拼接（seq 动态，≤10000） |
| `t` | float32 | `(1,)` | 当前区间左端点：`t = i · h` |
| `h` | float32 | `(1,)` | 步长：`h = 1 / n_steps` |
| `cond` | float32 | `(1, seq, 1024)` | SVS：`cond_emb.onnx` 输出；SVC：内容特征+F0 特征 |
| `xt_mask` | float32 | `(1, seq)` | 有效帧掩码 |
| **输出** `velocity` | float32 | `(1, seq, 128)` | 速度场预测，取 `[:, prompt_len:, :]` 累加 |

### 其余模块（与 CFM 管线接口一致，可互相替换）

| 模型 | 输入 | 输出 |
|---|---|---|
| `note_text_encoder` | `input_ids (1,T) int64` | `embeddings (1,T,512)` |
| `note_pitch_encoder` / `note_type_encoder` | `input_ids (1,T) int64` | `embeddings (1,T,512)` |
| `f0_encoder` | `input_ids (1,T) int64` | `embeddings (1,T,512)` |
| `preflow` | `features (1,T,512)` | `processed_features (1,T,512)` |
| `cond_emb` | `cond_code (1,T,512)` | `cond_embedding (1,T,1024)` |
| `mel_transform` | `audio (1,N) float32`（24 kHz） | `mel (1,⌈N/480⌉,128)` |
| `vocoder_dml` | `mel (1,T,128)` | `waveform (1,T×480)` 24 kHz |

## MeanFlow 采样循环（推理端唯一变化）

```python
h = 1.0 / n_steps                       # n_steps ∈ {1, 2, 4, 8}，默认 4
xt = np.random.randn(1, target_len, 128).astype(np.float32)
for i in range(n_steps):
    t = np.float32(i * h)
    joint = np.concatenate([prompt_mel, xt], axis=1)
    velocity = sess.run(None, {
        "xt_input": joint, "t": np.array([t], np.float32),
        "h": np.array([h], np.float32), "cond": cond_full, "xt_mask": ones,
    })[0]
    xt = xt + velocity[:, prompt_len:, :] * h   # FP32 累加
waveform = vocoder.run(mel=xt)          # cfg 恒为 0：无需无条件前向
```

## 精度验证

导出时逐模块对比 PyTorch 原始 wrapper（CPU，随机真实分布输入），阈值 **余弦相似度 ≥ 0.99、SNR ≥ 30 dB**：

| 模型 | seq=1024 | seq=997（动态形状） |
|---|---|---|
| SVS `diff_step_mf` | COS = 1.000000，SNR = 118.7 dB | COS = 1.000000，SNR = 118.7 dB |
| SVC `diff_step_mf` | COS = 1.000000，SNR = 118.3 dB | COS = 1.000000，SNR = 118.2 dB |

静态模块（编码器 / 声码器等）复用已验证的 FP32 opset 20 导出路径，权重直接取自 MeanFlow checkpoint，无任何量化。

## 下载

```bash
pip install modelscope
modelscope download --model syxppp/SoulX-Singer-MeanFlow-ONNX --local_dir ./soulx-mf-onnx
```

```bash
git lfs install
git clone https://www.modelscope.cn/syxppp/SoulX-Singer-MeanFlow-ONNX.git
```

## 说明与许可

- 采样率 24 kHz，hop_size 480，n_fft/win_length 1920，mel 128 维，hidden 1024。
- 代码适配：官方仓库 PR #52；编辑器实现：SXSEditor（DirectML 运行时）。
- 权属于 [Soul-AILab/SoulX-Singer](https://github.com/Soul-AILab/SoulX-Singer) 官方 MeanFlow 蒸馏产物；本仓库仅做 ONNX 格式转换。
- License: **Apache-2.0**。使用请遵守原项目许可与音频内容合规要求。

```bibtex
@misc{soulxsinger,
      title={SoulX-Singer: Towards High-Quality Zero-Shot Singing Voice Synthesis},
      author={Jiale Qian and Hao Meng and Tian Zheng and Pengcheng Zhu and Haopeng Lin and others},
      year={2026}, eprint={2602.07803}, archivePrefix={arXiv}}
```
