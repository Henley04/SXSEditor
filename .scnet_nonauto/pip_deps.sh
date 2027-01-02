#!/bin/bash
exec > /work1/share/henley979/svs-data/bwimg/pip_deps.log 2>&1
R=/work1/share/henley979/svs-data/bwimg/rootfs
LOADER=$R/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2
PY=$R/usr/bin/python3.10
GLP=$R/usr/local/lib:$R/usr/lib/x86_64-linux-gnu:$R/lib/x86_64-linux-gnu
export LD_LIBRARY_PATH=$GLP
"$LOADER" --library-path "$GLP" "$PY" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple --no-cache-dir soundfile librosa mido
echo PIP_MAIN_EXIT=$?
"$LOADER" --library-path "$GLP" "$PY" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple --no-cache-dir setuptools==69.5.1 wheel
echo PIP_SETUPTOOLS_EXIT=$?
cd /tmp && "$LOADER" --library-path "$GLP" "$PY" -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple --no-cache-dir --no-binary=pyworld pyworld 2>&1 | tail -6
echo PIP_PYWORLD_EXIT=$?
echo PIP_ALL_DONE
