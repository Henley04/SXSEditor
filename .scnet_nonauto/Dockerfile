# nonauto-svs R7 — SCNet AI image (DCU / DTK 26.04)
# Base image is the exact one used by the HPC R7 rootfs:
#   harbor.sourcefind.cn:5443/hcu/admin/base/pytorch:2.7.1-ubuntu22.04-dtk26.04-py3.10
FROM harbor.sourcefind.cn:5443/hcu/admin/base/pytorch:2.7.1-ubuntu22.04-dtk26.04-py3.10

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple \
    PIP_NO_CACHE_DIR=1

# SSH is the platform's mandatory access type; git/curl are useful for code sync.
RUN apt-get update && apt-get install -y --no-install-recommends \
        openssh-server sudo git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/run/sshd

COPY requirements-image.txt /tmp/requirements-image.txt
RUN python3 -m pip install --upgrade-strategy only-if-needed -r /tmp/requirements-image.txt \
    && python3 - <<'PY'
import torch
print("torch", torch.__version__)
print("hip", getattr(torch.version, "hip", None))
print("cuda_available", torch.cuda.is_available())
try:
    import torchaudio
    print("torchaudio", torchaudio.__version__)
except Exception as exc:
    print("torchaudio not importable:", repr(exc))
PY

# Jupyter is the default dev tool for Notebook; path: /usr/local/bin/jupyter
RUN python3 -m pip install --no-cache-dir jupyterlab && command -v jupyter

EXPOSE 22 8888
CMD ["/usr/sbin/sshd", "-D"]
