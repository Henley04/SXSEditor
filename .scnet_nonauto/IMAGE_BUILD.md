# nonauto-svs R7 —— SCNet AI 环境镜像构建单

## 1. 基础镜像（来自你 HPC 的同一 rootfs）

`harbor.sourcefind.cn:5443/hcu/admin/base/pytorch:2.7.1-ubuntu22.04-dtk26.04-py3.10`

依据：`/public/home/henley/pull_bw_image.py` 里拉的就是这个 tag；R7 的 HPC 作业用它的
`/usr/bin/python3.10` + 镜像内 DTK 26.04 用户态，所以 AI 侧用同一底座最稳。

- PyTorch 2.7.1（DTK 构建）
- Python 3.10 / Ubuntu 22.04
- DTK 26.04

## 2. 已放到集群的构建上下文（华中一区 20091）

- `/public/home/henley/dockerFileTemp/Dockerfile`
- `/public/home/henley/dockerFileTemp/requirements-image.txt`

Dockerfile 做三件事：装 openssh-server/sudo/git/curl；装 R7 的 Python 依赖（不含
torch/torchaudio，避免覆盖 DTK 版）；装 jupyterlab。构建时打印 torch/hip 版本，构建日志里就能看到底座是否正常。

## 3. 控制台创建镜像（需要你点一次，客户端没有开放这个写接口）

容器服务 → 镜像管理 → 我的镜像 → 创建镜像：

| 字段 | 值 |
|---|---|
| 镜像名称 | `nonauto-svs-r7` |
| 适配加速卡 | **异构加速卡**（创建后不可改） |
| 使用区域 | 华中一区【D003】（原A区）20091（数据所在区） |
| 版本名称 | `r7-dtk26.04` |
| 镜像来源 | Dockerfile |
| Dockerfile 路径 | `/public/home/henley/dockerFileTemp/Dockerfile` |
| SSH 服务 | 已安装 |
| 开发工具 | Jupyter → `/usr/local/bin/jupyter` |
| 环境标签 | PyTorch 2.7.1 / py3.10 / DTK 26.04 / Ubuntu 22.04 |

创建后在版本卡片看构建日志，重点看 `torch ... hip ... cuda_available` 与 `jupyter` 路径。

## 4. 如果平台拉不动 Harbor（FROM 失败）

改用“先导入底座、再保存镜像”：

1. 创建镜像 → 镜像来源选 **光源导入/外部仓库**，只填上面的 base image，版本 `base-dtk26.04`。
2. 用这个镜像开一个 Notebook（1×异构加速卡 64GB）。
3. 在 Notebook 终端执行：
   ```bash
   pip install -r /public/home/henley/dockerFileTemp/requirements-image.txt
   pip install jupyterlab
   cd /public/home/henley/nonauto-svs-code-r7
   python scripts/smoke_test.py
   python scripts/smoke_controls.py
   ```
4. Notebook → 更多 → 保存镜像，名称 `nonauto-svs-r7`，版本 `r7-dtk26.04`。
   （保存镜像时当前可写层不要超过 10GB；本方案只装 pip 包，远小于限额。）

## 5. 建好后先验证（Notebook 或训练任务启动命令）

```bash
python3 -c "import torch; print(torch.__version__, torch.version.hip, torch.cuda.is_available())"
python3 -c "import torchaudio; print(torchaudio.__version__)"
cd /public/home/henley/nonauto-svs-code-r7
python3 scripts/smoke_test.py
python3 scripts/smoke_controls.py
python3 scripts/check_repro_contract.py
ls /public/share/henley979/svs-data/r7/feat_r7_full/manifest.jsonl
```

`torch.cuda.is_available()` 在 DCU 上走 HIP，返回 True 即正常。
若 `/public/share` 在容器里不可见，先 `cp` 到 `/public/home` 或给训练任务加自定义挂载。

## 6. 对应 AI 模型训练任务

- 镜像：`nonauto-svs-r7:r7-dtk26.04`
- 加速卡：异构加速卡 64GB，每实例 1 张，实例数 1
- 运行时限：≤72 小时（BW 队列上限）
- 工作空间：`/public/home/henley/nonauto-svs-code-r7`
- 启动命令（容器内直接用系统 python，不再需要 HPC 那套 rootfs loader）：
  ```bash
  cd /public/home/henley/nonauto-svs-code-r7 && \
  python3 scripts/04_joint_finetune.py --config 15h \
    --manifest /public/share/henley979/svs-data/r7/feat_r7_full/manifest.jsonl \
    --stats   /public/share/henley979/svs-data/r7/feat_r7_full/stats.json \
    --device cuda --steps 120000 \
    --out /public/share/henley979/svs-data/out/step3_joint_bw_r7_ai \
    --overrides data.unseen_singers_file=outputs/r7_unseen_singers.json
  ```
- 建议打开“自动容错”，并确认代码已支持断点续训。
