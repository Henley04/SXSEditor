#!/bin/bash
# 昆山节点环境探测：卡型/显存/torch/数据完整性
exec > /public/home/henley/probe_out_$(hostname)_$SLURM_JOB_ID.txt 2>&1
echo "=== node $(hostname) $(date) ==="
echo "--- gpu/dcu ---"
nvidia-smi 2>/dev/null | head -14 || echo "no nvidia-smi"
ls /opt/dtk* /public/software/compiler/rocm 2>/dev/null | head -5
rocm-smi --showproductname 2>/dev/null | head -8 || true
hy-smi 2>/dev/null | head -12 || true
echo "--- python/torch ---"
which python3; python3 -V
python3 - <<'PYEOF'
import torch
print("torch", torch.__version__, "cuda", torch.cuda.is_available())
if torch.cuda.is_available():
    p = torch.cuda.get_device_properties(0)
    print("device0", p.name, "mem_GB", round(p.total_memory / 1024 ** 3, 1), "cap", p.major, p.minor)
    print("bf16 ok:", bool(torch.randn(64, 64, device="cuda").bf16().sum().isfinite()))
    with torch.autocast("cuda", dtype=torch.bfloat16):
        print("autocast bf16 matmul:", bool((torch.randn(64, 64, device="cuda") @ torch.randn(64, 64, device="cuda")).isfinite().all()))
for m in ("numpy", "scipy", "soundfile", "yaml", "tqdm", "librosa"):
    try:
        mod = __import__(m)
        print("OK", m, getattr(mod, "__version__", ""))
    except Exception as e:
        print("MISSING", m, repr(e))
PYEOF
echo "--- data integrity ---"
D=/public/share/henley979/svs-data/r7/feat_r7_full
echo "npz count: $(ls $D/npz | wc -l)"
ls $D/npz | head -2
du -sh $D/npz 2>/dev/null | tail -1
echo "manifest lines: $(wc -l < $D/manifest.jsonl)"
python3 - <<'PYEOF'
import json, numpy as np
rows = [json.loads(l) for l in open("/public/share/henley979/svs-data/r7/feat_r7_full/manifest.jsonl") if l.strip()]
print("manifest rows", len(rows), "singers", len({str(r['singer_id']) for r in rows}))
import os
sample = rows[0]["feature_path"]
alt = "/public/share/henley979/svs-data/r7/feat_r7_full/npz/" + os.path.basename(sample)
print("sample npz exists:", os.path.isfile(alt))
z = np.load(alt, allow_pickle=False)
print("keys:", sorted(z.files))
print("valid_len", int(z["valid_len"]), "acoustic", z["acoustic"].shape, "wav" in z.files)
PYEOF
echo "--- disk ---"
df -h /public/share /public/home /tmp | tail -4
echo PROBE_DONE
