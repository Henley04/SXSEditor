#!/bin/bash
# 依赖安装 v2：LD_LIBRARY_PATH 全程干净（不污染子进程），库由 loader --library-path 提供
exec > /work1/share/henley979/svs-data/bwimg/pip_deps2.log 2>&1
set -x
date
R=/work1/share/henley979/svs-data/bwimg/rootfs
LOADER=$R/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2
PY=$R/usr/bin/python3.10
RUNPATH=$R/usr/local/lib/python3.10/dist-packages:$R/usr/lib/python3/dist-packages:$R/usr/lib/x86_64-linux-gnu:$R/lib/x86_64-linux-gnu

# 1) 纯净 env 装 soundfile/librosa/mido（预编译轮子）
unset LD_LIBRARY_PATH
"$LOADER" --library-path "$RUNPATH" "$PY" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple --no-cache-dir soundfile librosa mido
echo PIP_MAIN_EXIT=$?

# 2) Cython cp310 轮子：用 host pip 下载 + guest python zipfile 解包到 dist-packages
/usr/local/python3.12/bin/python3 -m pip download --dest /tmp/wheels --only-binary=:all: --platform manylinux2014_x86_64 --python-version 310 --implementation cp --abi cp310 Cython -i https://pypi.tuna.tsinghua.edu.cn/simple 2>&1 | tail -2
CYW=$(ls /tmp/wheels/Cython*.whl | head -1)
"$LOADER" --library-path "$RUNPATH" "$PY" -m zipfile -e "$CYW" $R/usr/local/lib/python3.10/dist-packages/
echo CYTHON_UNZIP_EXIT=$?

# 3) pyworld 源码编译（host gcc，纯净 env，构建隔离关闭）
"$LOADER" --library-path "$RUNPATH" "$PY" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple --no-cache-dir --no-build-isolation --no-binary=pyworld pyworld 2>&1 | tail -8
echo PIP_PYWORLD_EXIT=$?

# 4) 导入自检（不 import torch，纯依赖）
"$LOADER" --library-path "$RUNPATH" "$PY" -c 'import importlib
for m in ["soundfile","librosa","mido","pyworld","yaml","tqdm","scipy","numpy"]:
    try:
        importlib.import_module(m); print("OK", m)
    except Exception as e:
        print("MISS", m, type(e).__name__)'
echo DEPS_CHECK_EXIT=$?
echo PIP_V2_ALL_DONE
date
