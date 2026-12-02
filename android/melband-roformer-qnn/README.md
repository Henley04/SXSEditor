# MelBand QNN — Android 人声分离流水线

在 Android 上使用 **Qualcomm QNN (Hexagon HTP NPU)** 运行 **Mel-Band RoFormer**，把
[`syxppp/ja-singing-voice-base`](https://www.modelscope.cn/datasets/syxppp/ja-singing-voice-base)
中的歌声 tar 分片转换为**纯净人声**，按原格式重新打包为 tar 并上传回 ModelScope。

下载 / 推理 / 上传三个阶段互相独立、可分别暂停与续传，三段流水线并行推进。

---

## 数据集结论（先看这里）

| 事实 | 结论 |
|---|---|
| `data/train-0000.tar` ~ `train-0077.tar` | 78 个 WebDataset 分片，每个约 1 GB，内含 `{video_id}.json` + `{video_id}.mp3` |
| `audio/` | 只是前 12 个分片的**解包子集**（2,386 首）。抽样比对 `audio/--0fvYUtDas.mp3` 与 tar 内同名条目，大小完全一致（4,508,045 字节） |
| 推理范围 | **只处理 `data/*.tar`，不处理 `audio/`**，避免重复推理 |

输出 tar 与原始 tar 结构一致：每个条目仍是 `{video_id}.json`（原样复制）+ `{video_id}.mp3`（替换为人声，
192 kbps CBR MP3）。

---

## 功能

- **QNN NPU 推理**：`onnxruntime-android-qnn:1.22.0` + `com.qualcomm.qti:qnn-runtime:2.33.0`，
  QNN Execution Provider 直接编译并运行在 Hexagon HTP（v68/v69/v73/v75/v79 skel 全部打包）。
  首次加载会把编译结果写入 context cache，后续启动直接复用。失败时自动回退 CPU。
- **三阶段独立控制**：下载 / 推理 / 上传各自有开始/暂停按钮，也可"全部开始/暂停"。
- **进度**：每阶段显示已完成 tar 数、当前 tar 进度、速度；推理额外显示 **×实时倍率** 和 **当前 tar ETA**。
- **断点续传**：
  - 下载：HTTP `Range` + `If-Range`，以 `.part` 文件实际长度为准；暂停/杀进程后继续。
  - 推理：逐条目 checkpoint（输入 tar 偏移 + 输出 tar 偏移 + 失败数），恢复时截断输出并 seek 输入。
  - 上传：按 **tar 粒度**续传（已提交的 tar 永久跳过）；LFS offset 已实现并在服务端支持时使用，
    但实测 ModelScope 会在失败的 PUT 后把 offset 归零，因此未完成的 tar 需要整包重传。
- **自动清理**：一个 tar 推理 + 打包完成后立刻删除源 tar（需求要求）；上传成功后可选择删除输出 tar。
- **模型管理**：首次启动自动从 `syxppp/melband-roformer-vocals` 下载 439 MB fp16 ONNX（支持断点），
  也可从本地文件导入。
- **存储保护**：下载前检查剩余空间；下载预取数和待上传数可配置，避免撑爆手机。

---

## 构建

要求：JDK 17、Android SDK 35（build-tools 35）、`ANDROID_HOME` 已配置。

```bash
cd android/melband-roformer-qnn
# local.properties: sdk.dir=/path/to/android-sdk
./gradlew :app:assembleDebug
# 输出: app/build/outputs/apk/debug/app-debug.apk
```

只打包 `arm64-v8a`（QNN 只支持 64 位 ARM）。Debug 包约 69 MB，主要来自 QNN HTP skel 库。

单元测试（STFT/ISTFT 与 PyTorch 对照、tar 读写、MP3 编码、half-float）：

```bash
./gradlew :app:testDebugUnitTest
```

---

## 使用

1. 安装 APK，授予通知权限（前台服务通知）。
2. 点击 **下载模型 (439MB)**，或 **本地导入 ONNX**（需要与内置 `model_spec.json` 匹配的模型）。
3. 三个卡片分别点 **开始**（或"全部开始"）。
4. 默认上传目标：`syxppp/ja-singing-voice-vocals`（不存在会自动创建，可在设置中修改）。
5. 建议插电 + 散热；NPU 长时间满载会降频，速度会波动。可先点 **自检 NPU** 查看 backend 与单块耗时。
   长跑前建议关闭系统电池优化，避免前台服务被杀。

设置项：上传目标、模型仓库/文件名、Token、是否使用 NPU、上传后是否删除输出、下载预取数。

---

## 流水线状态与文件布局

应用私有目录（`Android/data/com.syxppp.melbandqnn/files/melband/`）：

```
state/manifest.json          分片清单（名称/大小）
state/shard-0000.json        单个分片状态（阶段、偏移、计数、sha256、错误）
in/train-0000.tar(.part)     源 tar
out/train-0000.tar(.part)    人声 tar
tmp/                         单曲临时文件（mp3/pcm/人声 pcm/输出 mp3）
models/model.onnx(.part)     ONNX 模型
logs/pipeline.log            运行日志（UI 同时展示）
```

分片状态机：`NEW → DOWNLOADED → INFERRED → DONE`。启动时根据磁盘上的文件与状态文件自动校正。

### 推理续传细节

- 顺序读取输入 tar；每完成一首：写 json（原样）+ 人声 mp3 → `flush + fsync` → 保存
  `inferInputOffset / inferOutputOffset / tracksDone`。
- 恢复时把输出 tar 截断到 checkpoint 长度，输入 seek 到 checkpoint 偏移，继续追加。
- 单曲解码/推理失败时把原始 mp3 原样写入输出（保证 tar 完整），并在日志与 `failedTracks` 中记录。

### 上传续传细节

1. 计算输出 tar 的 SHA-256（结果持久化）。
2. `POST /api/v1/repos/datasets/{repo}/info/lfs/objects/batch` 获取上传地址与 `offset`。
3. `PUT` 到 LFS 地址，body 从 `offset` 开始；成功后提交
   `POST /api/v1/repos/datasets/{repo}/commit/master`（`data/train-XXXX.tar`）。
4. 如果进程被杀，下次重新 batch；已完成 tar 直接进入 `DONE`。
   实测 ModelScope LFS **不接受分段 PUT**（返回 `invalid size` 并把 offset 归零），因此未完成的 tar 需要整包重传；
   “上传续传”的实际粒度是 **tar**（已提交的 tar 永不重传），进度与 SHA-256 会持久化。

---

## QNN 实现说明

- 模型：KimberleyJSN Mel-Band RoFormer（vocals, dim=384, depth=6, 60 mel bands）导出为
  **固定 2 秒分块** 的纯 mask 网络：
  - 输入 `x`：`[1, 201, 7916]`，float16
  - 输出 `masks`：`[1, 3958, 201, 2]`，float16
  - STFT/ISTFT、mel band 平均、25% 重叠相加、整曲 mean/std 归一化均在 App 端完成。
- QNN Provider 选项：`backend_path=libQnnHtp.so`、`htp_performance_mode=burst`、
  `qnn_context_cache_enable=1`、`enable_htp_fp16_precision=1`。
- HTP 不支持的算子由 ORT 自动切到 CPU EP；若 QNN session 创建失败则整体回退 CPU（UI 日志会标注 backend）。

### 模型导出 / 发布（可选，仓库已包含成品）

```bash
cd tools
pip install -r requirements.txt
python export_onnx.py --ckpt MelBandRoformer.ckpt \
  --out melband_roformer_vocals_2s_fp16.onnx

python publish_model.py --file melband_roformer_vocals_2s_fp16.onnx \
  --repo syxppp/melband-roformer-vocals
```

- 权重来源：`KimberleyJSN/melbandroformer`（MIT）。
- 架构代码：`ZFTurbo/Music-Source-Separation-Training`（MIT），已 vendor 到 `tools/vendor/`。
- `export_onnx.py` 会在 fp16 下 tracing（fp32 tracing 需要 >6 GB 内存），输出单文件 fp16 ONNX，
  并用 ONNX Runtime CPU 与 PyTorch 结果做数值校验。
- 已发布模型：`https://www.modelscope.cn/models/syxppp/melband-roformer-vocals`
  - 文件：`melband_roformer_vocals_2s_fp16.onnx`（460,166,681 字节）
  - SHA-256：`421858d3fb027e3271349947ccb5179b480b21f8c95ef43d331375acab2dee41`

---

## 性能预期

单块 2 秒音频需要一次 201 帧 transformer 前向。以中端骁龙（HTP v69）估算：

- 推理速度约 `0.1–0.3× 实时`（即 1 小时音频需要 3–10 小时）；
- 一个约 1 GB、200 首、约 12 小时的 tar，推理约 1.5–4 天；
- 78 个分片总计 991.9 小时音频，按该速度全量需要数月（实际取决于芯片、散热与降频）。

App 里显示的是**当前 tar 的 ETA**，方便判断单个分片何时完成；建议按 tar 分批运行。

---

## 已知限制

- 本仓库的 QNN 路径在 CI 沙箱中无法用真机验证（无 Hexagon 硬件）；代码按 ORT QNN EP 官方 Android
  用法实现，并在 UI/日志中暴露 backend 与错误。请在目标骁龙设备上先跑一个小 tar 验证。
- 上传的“续传”依赖服务端保留部分 blob；当前 ModelScope 在 PUT 失败后会把 offset 重置为 0，
  因此实际上传按 **tar 粒度** 重试（已提交的 tar 不会重传）。
- 输入若不是 44.1 kHz 会做线性重采样（数据集本身是 44.1 kHz，通常不会触发）。
- 输出 MP3 为 192 kbps CBR，不保留原始 VBR 码率；容器/条目格式与原 tar 一致。
- 仅输出 vocals 单轨；不处理 `audio/`；不修改源数据集。
- 内嵌 Token 仅用于该账号的数据读写，公开分发前请轮换。

---

## 许可

- App 代码：MIT。
- 数据集：CC BY-NC 4.0（仅限非商业研究）。音频版权归原权利人。
- Mel-Band RoFormer 权重/代码：MIT（KimberleyJSN / ZFTurbo）。
- jump3r（LAME Java 移植）：LGPL；`javax.sound.sampled.AudioFormat` 为兼容 Android 的最小 stub。
- ONNX Runtime：MIT；QNN Runtime：Qualcomm AI Hub Model License（随 AAR 分发）。
