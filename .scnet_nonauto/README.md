# 可控性优先的乐谱驱动非自回归歌声合成（nonauto-svs）

**当前口径（2026-12-23，R7）**：全 200 Hz 主干 + 80 维 log-mel(dB) 声学域 + 冻结 VAE-SiFiGAN + 确定性控制旋钮 + 冻结 ERes2NetV2 音色身份（V2 路线）+ `seg_1` LoRA 歌声域适配；架构已定型为音素级局部双向 Attention、延迟音色注入、F0-free 零初始化 Mel Refiner（3 块，dilation `[1,2,1]`）、one-hot `articulation_class` 帧条件、正负分别归一化的边界 BCE、严格部署时长门。R7-120k 配置：120000 步 / batch 16 / grad_accum 1 / max_valid_frames 25600 / YAML lr 3e-4（实际峰值 1.5e-4）/ warmup 2000 + cosine(120k, min_lr_ratio 0.05 → 终止 7.5e-6) / AdamW betas (0.9,0.999) / weight_decay 0.01 / grad_clip 1.0 / AMP BF16 / 分段验证（10k→50k 每10k，50k→80k 每6k，80k→100k 每4k，100k→110k 每3k，110k→120k 每1k 共 29 点；eval_max_batches=4；EMA≥20k 每10k 共 8 次；累计验证≤训练×0.25）/ 主条件 `gt_dur_pred_f0`；分层 checkpoint（save_every=1000；每 10000 里程碑永久保留 + 最近 3 个 1000 步 + best 附近±1k/全部 best 历史步；checkpoint_index.json 记录续训/选优索引）；三事件独立课程上限 `pred_f0=0.50, pred_dur=0.25, score_only=0.50`；增广关闭；歌手曝光均衡按 `valid_seconds` alpha=0.65；声学 EMA 0.9995 + `best_raw/best_ema/best_control`；训练期冻结 Mel Identity Teacher（153,536 参数）+ acoustic identity loss；独立未见歌手 dev/test 留出；完整方案见 [`docs/exp_r7.md`](docs/exp_r7.md) 与 [`docs/TRAINING_STRATEGY.md`](docs/TRAINING_STRATEGY.md)。**800 h 无标数据不可用**，Speaker 微调采用 `exp_r7.md` §5.4 R7-only 紧急配置（仅已落地数据集）。验证门：**smoke 167/167、控制门 15/15、复现契约 19/19**；`count_params.py --config 15h --mode train` 实测全模型 **28,198,462**（可训练 5,895,767 / 冻结 22,302,695 / VAE 20,684,574 / Refiner 171,734 / 部署常驻导出图 26,828,717）。旧快照（smoke 127→151→156→157→165、25.37M/25.44M/25.43M、3.31M、`f0_mode=assisted`、3 层/30k 步）仅为历史，不再作为当前口径。

## 文档地图

| 文档 | 作用 |
|---|---|
| `README.md` | 当前状态、架构、数据集与运行方式（本文件） |
| **`docs/TRAINING_STRATEGY.md`** | **单一训练策略文档**：R7 全部设定参数、val/loss/F0/mel、数据量、步数、LR、参数量、训练记录与 HPC 状态 |
| `docs/exp_r7.md` | R7 优化方案原文（配置/课程/EMA/identity/LoRA/数据审计/未关闭项） |
| `DATA_FORMAT.md` | 统一数据格式契约、64 类音素词表、全部转换器与命令 |
| `docs/HPC_BW_20261219.md` | SCNet BW-1 环境配方、首次部署/复现/续训（含历史实验结果） |
| `docs/TRAINING_DETAILS_20261219.md` | 2026-12-19 首轮训练细节与评审（历史快照） |
| `docs/r3_warp_alignment_fix_20261220.md` / `docs/exp_spk-encoder_plan.md` | r3 warp 修复 / V2 音色方案背景 |
| `TRAINING_PRE_TODO.md` / `EXPERT_IMPROVEMENT_PLAN.md` / `PAPER.md` | 训练前门禁清单 / 专家意见整合路线 / 方法论文快照 |
| `docs/expert_advisory/ROUND1..5_*.md` | 五份专家原文（原样存档，不改写；其中数值目标非实测结果） |
| `scripts/hpc_bw/README.md` | HPC 运维脚本索引 |

## 核心约束与架构

- **非自回归、乐谱驱动、显式 F0、无推理扩散**；部署只走歌词入口。
- **时间契约**：24 kHz、hop=120、200 Hz（5 ms/帧）；音素时长 ms 落盘、读取转 200 Hz 帧；边界/音高/事件按 200 Hz 硬时间索引，**音高不经过覆盖率混合**。
- **声学域**：80 维 log-mel(dB)，与 VAE-SiFiGAN vendored 提取器逐位一致（70 Hz 高通 + hann1024/hop120）；mcep(40)/bap(3) 由 WORLD 提取，仅作审计/控制反演标签；不设 mcep→mel bridge。
- **WORLD 后端**：`svs/utils/world_backend.py` 优先 `torchscriptworld`（torch 实现，SCNet 上申请计算卡运行；`SVS_WORLD_DEVICE=auto|cuda|cpu`），仅缺失时回退完整 `pyworld`；val loss/指标不调用 pyworld。
- **响度归一化**：`svs/utils/loudness.py` 在 01 入口按 BS.1770-4 将整曲归一到 **-16 LUFS / 峰值上限 -1 dBFS**，WORLD/acoustic/mel/wav/ref_mel/48k 全部同源；逐曲记录 `loudness_stats.json`（R7 新增 `target_gain_db`/`peak_limited` 与按数据集汇总 `loudness_audit_summary.json`）。
- **数据来源/去重（R7 P0）**：转换器与 01 显式写 `annotation_source/score_source/alignment_quality/audio_quality`（未验证一律 `unknown`，不默认高质量）；合并清单按三键 `(dataset, original_audio, segment)` 去重且同键异音频报错，并独立做跨路径 SHA-256 音频内容重复检查；F0/谱面偏差审计 `scripts/28_audit_f0_score.py`（525c/八度跳变、inferred score 单独统计，本地实测 642 曲 p99=587c）。
- **声码器**：VAE-SiFiGAN（20,684,574 参数；16 层 WaveNet PosteriorEncoder → 30 维 latent → 源-滤波解码器），`config/vae_stats.json` 为统计量单一真源，默认冻结；权重 `pretrained/vaesifigan/vaesifigan.pkl`（sha256 `2e905a53…ace86`，ModelScope `syxppp/vae-sifigan-svs`）。
- **主干**：`ScoreEncoder`（4 层、`d_model=160`、`local_radius=[6,8,8,10]`、相对位置偏置）→ 200 Hz 覆盖率加权展开 + 硬身份/前后音素/位置/事件/元胞/发音类别帧条件 → `AcousticDecoder`（8 残差块 + Mel Refiner 3 块）→ 归一化域预测反归一化 dB。
- **F0 权限**：训练 `f0_mode=free`（±2400 cents，`f0_head` 末层零初始化）；部署可用 `--f0-mode strict/assisted/natural` 收紧。
- **音素词表**：64 类（`PAD=0/SIL=1/PAU=2/BR=3/CL=4/N=5`，6..54 日语 IPA，55..63 英语 IPA），兼容旧数据 `0+dur>0`。
- **六旋钮**：energy、brightness、formant、vibrato、breathiness、tension（学习式 FiLM，默认关闭）；另有波形域 `gain_db`；中性值逐位恒等。
- **音色 V2**：冻结 ERes2NetV2(16k FBank80→192d) + IdentityBridge(192→256, rank16)，预计算跨曲参考 `ref_spk_raw[B,192]`，禁止参考回退目标自身；`low_blocks` 8 项 mask 与 `n_resblocks=8`/`speaker_inject_at_low_block=4` 硬校验一致、`high_timbre_rank=16` 与 `model.timbre_rank` 一致；多参考数量分布 `{1:.20,2:.20,3:.25,4:.15,5:.20}`（E[K]=2.95）；可选 `seg_1` LoRA（冻结卷积编码器，TSTP 统计缓存离线提取，未见歌手 dev/test 验收通过才合并为 `eres2netv2_ja_singing.pt`+lock）。旧 self-supervised 编码器路线保留为 `legacy`。
- **R7 训练监督**：三事件独立条件课程（score-only 不再覆盖 F0 权限，`pred_f0<=0.50`）；关闭条件扰动增广；歌手均衡按 `valid_seconds` alpha=0.65；声学 EMA(0.9995) 并保存 `best_raw.pt/best.pt`、`best_ema.pt`、`best_control.pt`；每 2000 步 `singer_audit.jsonl`（N_eff/audio share）；训练期冻结 Mel Identity Teacher（`svs/models/identity_teacher.py`）提供 `L_id=1-cos(T(M_hat),sg(T(M_gt)))`（仅 GT-duration 步，p=0.25，权重 0.10）；独立未见歌手留出（`svs/data/splits.py` + `scripts/30_split_singers.py`）；`scripts/29_audit_speaker_coverage.py` 强制审计 speaker cache 引用覆盖；真实训练不再保留 `--allow-random-spk` 绕过入口。
- **运行时**：`compile_singer` 静态编译、`RenderCache` L0/L1 缓存、SDPA 快速路径、有效帧预算组批（`max_valid_frames=25600`）；48 kHz 高频旁路能力保留、默认 `highfreq.enabled=false`。

## 数据集

- **基线（已统一并入）**：`feat15h` 9072 段 / 28.61 h valid（GTSinger-JA、Namine、Kiritan、ONIKU、PJS、JSUT-song、jaCappella、SoulX-JA 等，23 歌手）+ `Amaboshi_CipherDB2改` 645 段 / 2.217 h → 合并 **9717 段 / 30.82 h valid / 24 歌手**（`merged_feat15h_amaboshi`）。
- **新增 6 个数据集**（上传报告见资料库「数据集上传报告」，音频位于 SCNet `/public/home/henley/JA-SVS-datasets/`，ModelScope 合集「High quality JA SVS datasets」）：`enunu_kodoku_singing`(109 曲/22 歌手)、`kurotake_kouga_database`(259 曲)、`lem-singing-corpus`(9089 takes，英语 ARPABET 音素，音频需从 parquet 解包)、`nit070_db`(31 曲，F0 推音高，`score_source=inferred`)、`ofuton_p_utagoe_db`(57 曲)、`acv_001_ja`(560 分段，取 segmented 版避免与 full_length 重复)。仅下载标注文件：`scripts/download_ms_annotations.py`；统一转换与逐条核对：`scripts/convert_new_datasets.py`（每数据集 ≥2 条源标注比对，无漏音/无错位）。**本地转换 10,072 条 / 17.54 h**，与基线统一重预处理后预计约 48.9 h 名义音频；800 h 无标语料不可用，不进入 R7 训练。

## 快速开始

```bash
pip install -r requirements.txt
# VAE-SiFiGAN 权重（主链需要；smoke 小后端不需要）
python -c "from modelscope import snapshot_download; snapshot_download('syxppp/vae-sifigan-svs', local_dir='pretrained/vaesifigan')"

# 验证门（CPU）
python scripts/smoke_test.py            # 167/167
python scripts/smoke_controls.py        # 15/15
python scripts/check_repro_contract.py  # 19/19
python scripts/count_params.py --config 15h --mode train
python scripts/18_convert_align.py --self-test
python scripts/28_audit_f0_score.py --self-test

# 新数据集标注（仅标注）+ 逐条核对 + 转换
python scripts/download_ms_annotations.py --workers 8
python scripts/convert_new_datasets.py --verify
python scripts/convert_new_datasets.py --full --audio-root /public/home/henley/JA-SVS-datasets

# 统一特征提取（15h lyric-only 必须 --no-ssl；响度归一化默认开启）
python scripts/19_build_unified.py
python scripts/20_validate_unified.py --check-ja-parts-f0
python scripts/01_extract_features.py --config 15h --manifest <manifest.jsonl> --no-ssl --out <out>

# R7 数据审计与未见歌手切分（Phase A）
python scripts/28_audit_f0_score.py --manifest <feat>/manifest.jsonl --out outputs/f0_score_audit.json
python scripts/29_audit_speaker_coverage.py --manifest <feat>/manifest.jsonl \
  --cache outputs/speaker_cache/eres2netv2 --out outputs/speaker_coverage_audit.json
python scripts/30_split_singers.py --manifest <feat>/manifest.jsonl --out outputs/r7_unseen_singers.json

# R7 Phase B/C：speaker seg_1 LoRA 微调 + 适配后 cache + Mel Identity Teacher
python scripts/25_extract_tstp_cache.py --config 15h --manifest <feat>/manifest.jsonl --out outputs/speaker_r7_tstp_cache
python scripts/26_train_speaker_lora.py --config 15h --cache outputs/speaker_r7_tstp_cache \
  --out outputs/speaker_r7 --unseen-split outputs/r7_unseen_singers.json
python scripts/27_train_mel_identity_teacher.py --config 15h --manifest <feat>/manifest.jsonl \
  --out outputs/mel_identity_teacher --unseen-split outputs/r7_unseen_singers.json

# R7 Phase D：声学联合微调（R7 参数已固化在 15h.yaml；云端单任务全流程见 scripts/hpc_bw/run_r7_all.sh）
python scripts/04_joint_finetune.py --config 15h --manifest <manifest> --stats <stats> \
  --device cuda --out <out> --steps 120000 \
  --overrides data.unseen_singers_file=outputs/r7_unseen_singers.json

# 推理
python scripts/08_infer.py --config smoke --synthetic --strict-pitch \
  --energy 0.2 --brightness 0.2 --gain-db 3 --f0-mode strict
```

## 验证边界与许可

- smoke 167/167 证明 **CPU 软件契约/回归门**通过，不代表真实数据/GPU 训练/听感验收；真实重训后的波形级与听感 ABX、ROSVOT/母语者外部门禁、zero-shot ABX/COS、tension 输出侧扫描、48 kHz 实时性仍未闭合。R7 的 Speaker LoRA 验收与 Teacher 验收均为独立未见歌手门；`teacher_report.json` 为 `accepted=false` 时 identity loss 自动关闭。
- 当前已接线条件维度：`physical_f0/voicing_policy/phoneme_position/articulation_event/articulation_class/speaker_embedding`；`effort/articulation_strength/tension/register/mouth_opening/phonation/roughness/style` 仅预留接口或实现未训练。
- 主验证 `val_split_mode=track`；`singer` 用于未见歌手、`source` 仅做跨域审计。
- 许可：仓库根 `LICENSE`（MIT）；`third_party/vaesifigan/` 保留上游 MIT；新增 6 个数据集许可见上传报告（3 公开 CC BY/SA，3 私有禁再分发或授权不明）。

## HPC 与目录

SCNet 华中一区 20091、`hx1hdtest` 队列、BW-1 单卡 64 GB（CPU 组 `--ppn 12`，节点自带 DTK 25.04.4 不可用，须用镜像内 DTK 26.04 用户态 + 宿主 `/opt/hyhal`；登录节点有外网、计算节点无外网）。旧预处理作业 `1507226` 与上一版 48k 全流程作业 `1507704` 均已取消（statC）；R7-120k 通过**单任务全流程** `scripts/hpc_bw/run_r7_all.sh` 重新部署：Phase A 重预处理 → Phase B/C speaker LoRA/cache/Teacher → Phase D 120000 步（分段验证+分层 checkpoint）→ Phase E 打包可直接使用的全功能权重到 `/public/share/henley979/bw_out_r7`（并镜像 `/public/home/henley/bw_out_r7`，含推荐 `recommended_model_only.pt`、全部 `best_*_model_only.pt`、适配后 speaker 权重+lock、自包含 `config/15h_r7_deploy.yaml`、VAE、reports/checkpoint_index.json、`manifest.json`）。`1507757`（CRLF）与 `1508369`（py7zr 缺 `backports.zstd` wheel）失败均已修复；**当前作业 1508402**（`r7_120k_pipeline`，20091/hx1hdtest，`--ppn 12 --dcu 1`，36h，22:36 提交，排队中，代码包 sha256 前缀 `999b13f00a27`）状态与回收命令见 `docs/TRAINING_STRATEGY.md` §8。

```text
svs/  models/(score_encoder,timing,acoustic_decoder,vae_vocoder,control_render,timbre,speaker_encoder,style_condition,highfreq,svs_system,render_plan,identity_teacher)
      data/(dataset,synthetic,augment,control_inversion,phone_vocab,phone_map,align_convert,jacappella_convert,splits,reference)
      speaker/(config,backend,cache,projection,domain_adapter,frontend,enrollment,lora_seg1,metrics)
      train/(losses,trainer,scheduler,curriculum,metrics,audit)  utils/(audio,loudness,world_backend,duration,f0,vae_stats,cache,short_features)
scripts/ 00..30 管线 + smoke_test/smoke_controls/check_repro_contract/count_params/report_manifest_stats
          download_ms_annotations / convert_new_datasets（6 新数据集标注适配）
          25_tstp_cache / 26_speaker_lora / 27_identity_teacher / 28_f0_audit / 29_speaker_coverage / 30_split_singers
          hpc_bw/（SCNet 环境、分片并行提取、合并、R7 重预处理/Phase B+C/Phase D 训练）
config/ base.yaml / smoke.yaml / 15h.yaml / speaker_eres2netv2.yaml / speaker_r7_finetune.yaml / vae_stats.json / phone_map_ja.json / speaker_weights.lock.json
pretrained/ vaesifigan/vaesifigan.pkl、speaker/eres2netv2/pretrained_eres2netv2.ckpt
```
