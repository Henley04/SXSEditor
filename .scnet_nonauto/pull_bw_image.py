#!/usr/bin/env python3
"""从 Harbor 匿名拉取 BW 镜像分层并手动解包为 rootfs（不依赖容器运行时）。"""
import json, os, ssl, subprocess, sys, urllib.request

REG = "harbor.sourcefind.cn:5443"
REPO = "hcu/admin/base/pytorch"
TAG = "2.7.1-ubuntu22.04-dtk26.04-py3.10"
ROOT = "/work1/share/henley979/svs-data/bwimg"
ROOTFS = os.path.join(ROOT, "rootfs")
BLOBS = os.path.join(ROOT, "blobs")
LOG = open(os.path.join(ROOT, "pull.log"), "a")

def log(msg):
    LOG.write(str(msg) + "\n"); LOG.flush()

os.makedirs(ROOTFS, exist_ok=True)
os.makedirs(BLOBS, exist_ok=True)
ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE

def http(url, headers=None, data=None, timeout=300):
    req = urllib.request.Request(url, headers=headers or {}, data=data)
    return urllib.request.urlopen(req, context=ctx, timeout=timeout)

log("== start ==")
tok = None
try:
    tok_url = f"https://{REG}/service/token?service=harbor-registry&scope=repository:{REPO}:pull"
    with http(tok_url, timeout=60) as r:
        d = json.load(r)
        tok = d.get("token") or d.get("access_token")
    log("token ok: %s" % (bool(tok)))
except Exception as e:
    log("token err %r (try anonymous)" % e)

H = {"Authorization": "Bearer " + tok} if tok else {}
ACCEPT = ("application/vnd.docker.distribution.manifest.v2+json,"
          "application/vnd.oci.image.manifest.v1+json,"
          "application/vnd.docker.distribution.manifest.list.v2+json,"
          "application/vnd.oci.image.index.v1+json")
mH = dict(H); mH["Accept"] = ACCEPT

def fetch_manifest(ref):
    url = f"https://{REG}/v2/{REPO}/manifests/{ref}"
    with http(url, mH) as r:
        return json.load(r)

man = fetch_manifest(TAG)
if "manifests" in man:
    log("image index, selecting linux/amd64")
    for m in man["manifests"]:
        p = m.get("platform", {})
        if p.get("architecture") == "amd64" and p.get("os") == "linux":
            man = fetch_manifest(m["digest"])
            break

layers = man.get("layers", [])
cfg = man.get("config", {})
log("config digest: %s" % cfg.get("digest"))
log("layers: %d" % len(layers))
base = f"https://{REG}/v2/{REPO}/blobs/"

for i, L in enumerate(layers):
    dg = L["digest"]; size = L["size"]; mt = L.get("mediaType", "")
    log("layer %d/%d %s size=%d %s" % (i + 1, len(layers), dg, size, mt))
    p = os.path.join(BLOBS, dg.replace(":", "_"))
    if not (os.path.exists(p) and os.path.getsize(p) == size):
        ok = False
        for attempt in range(3):
            try:
                with http(base + dg, H) as r, open(p + ".tmp", "wb") as f:
                    while True:
                        c = r.read(1 << 22)
                        if not c:
                            break
                        f.write(c)
                if os.path.getsize(p + ".tmp") == size:
                    os.rename(p + ".tmp", p); ok = True; break
                log("size mismatch %d != %d" % (os.path.getsize(p + ".tmp"), size))
            except Exception as e:
                log("dl err %s attempt %d: %r" % (dg, attempt, e))
        if not ok:
            log("FATAL layer download failed: %s" % dg); sys.exit(1)
    gz = ("gzip" in mt) or mt.endswith("tar+gzip")
    cmd = ["tar", "-xzf", p, "-C", ROOTFS] if gz else ["tar", "-xf", p, "-C", ROOTFS]
    rc = subprocess.run(cmd, capture_output=True, text=True)
    log("unpack %d rc=%d %s" % (i, rc.returncode, (rc.stderr or "")[-300:]))
    if rc.returncode != 0:
        # 重试一次以 root 模式语义（忽略属主），tar 已是当前用户语义
        cmd2 = [cmd[0]] + cmd[1:-2] + ["--no-same-owner", "-C", ROOTFS]
        rc2 = subprocess.run(cmd2, capture_output=True, text=True)
        log("retry %d rc=%d %s" % (i, rc2.returncode, (rc2.stderr or "")[-300:]))

log("check dtk:")
rc = subprocess.run(["bash", "-c",
    "ls " + ROOTFS + "/opt 2>/dev/null | head; ls " + ROOTFS + "/usr/local/lib/python3.10/dist-packages 2>/dev/null | grep -iE '^torch' | head -3"],
    capture_output=True, text=True)
log(rc.stdout or "empty")
log("ALL_DONE")
