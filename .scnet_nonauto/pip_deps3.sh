#!/bin/bash
# 依赖收尾 v3：Cython 轮子(修正标签) + pyworld 编译 + torch 探测配置
exec > /work1/share/henley979/svs-data/bwimg/pip_deps3.log 2>&1
set -x
date
R=/work1/share/henley979/svs-data/bwimg/rootfs
LOADER=$R/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2
PY=$R/usr/bin/python3.10
RUNPATH=$R/usr/local/lib/python3.10/dist-packages:$R/usr/lib/python3/dist-packages:$R/usr/lib/x86_64-linux-gnu:$R/lib/x86_64-linux-gnu
unset LD_LIBRARY_PATH

"$LOADER" --library-path "$RUNPATH" "$PY" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple --no-cache-dir Cython
echo CYTHON_PIP_EXIT=$?
"$LOADER" --library-path "$RUNPATH" "$PY" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple --no-cache-dir --no-build-isolation --no-binary=pyworld pyworld 2>&1 | tail -6
echo PYWORLD_EXIT=$?
"$LOADER" --library-path "$RUNPATH" "$PY" -c 'import pyworld; print("pyworld ok")'
echo IMPORT_PYWORLD_EXIT=$?

# torch 探测自身配置（不 init CUDA，登录节点安全）
"$LOADER" --library-path "$RUNPATH:$R/opt/dtk-26.04/hip/lib:$R/opt/dtk-26.04/lib:$R/opt/hyhal/lib:$R/opt/dtk-26.04/.hyhal/rocm_smi/lib" "$PY" -c 'import torch; print("torch", torch.__version__); print("hip", torch.version.hip); print("archs", torch.cuda.get_arch_list())' 2>&1 | tail -5
echo TORCH_PROBE_EXIT=$?
echo DEPS_V3_DONE
date
