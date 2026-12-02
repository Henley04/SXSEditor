#!/usr/bin/env python3
"""Publish the exported ONNX model to a ModelScope model repository.

Implements the same LFS flow the Android app uses:
  login -> create repo -> LFS batch -> PUT with Range -> commit
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys

import requests

BASE = "https://www.modelscope.cn"
TOKEN = "ms-d5b1accc-2b8b-40c2-90ac-e55f0c16a283"


def session() -> requests.Session:
    s = requests.Session()
    s.headers.update(
        {
            "User-Agent": "melband-qnn-publisher/1.0",
            "Cookie": f"m_session_id={TOKEN}",
        }
    )
    s.cookies.set("m_session_id", TOKEN, domain=".modelscope.cn", path="/")
    return s


def sha256_file(path: str, chunk: int = 8 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def ensure_model_repo(s: requests.Session, owner: str, name: str) -> None:
    r = s.get(f"{BASE}/api/v1/models/{owner}/{name}", timeout=30)
    if r.status_code == 200 and r.json().get("Code") == 200:
        print(f"repo exists: {owner}/{name}")
        return
    body = {
        "Path": owner,
        "Name": name,
        "ChineseName": "Mel-Band RoFormer 人声分离 (QNN)",
        "Visibility": 5,
        "License": "mit",
        "OriginalModelId": "",
        "TrainId": "",
    }
    r = s.post(f"{BASE}/api/v1/models", json=body, timeout=60)
    print("create repo:", r.status_code, r.text[:300])
    r.raise_for_status()
    data = r.json()
    if data.get("Code") != 200:
        raise RuntimeError(data)


def lfs_batch(s: requests.Session, repo: str, oid: str, size: int) -> dict:
    r = s.post(
        f"{BASE}/api/v1/repos/models/{repo}/info/lfs/objects/batch",
        json={"operation": "upload", "objects": [{"oid": oid, "size": size}]},
        timeout=60,
    )
    r.raise_for_status()
    data = r.json()
    if data.get("Code") != 200:
        raise RuntimeError(data)
    return data["Data"]


def upload(s: requests.Session, repo: str, path: str, path_in_repo: str) -> None:
    size = os.path.getsize(path)
    print(f"hashing {path} ({size / 1e6:.1f} MB) ...")
    oid = sha256_file(path)
    print("sha256", oid)

    info = lfs_batch(s, repo, oid, size)
    if info.get("reused-objects"):
        print("blob already on server, skipping transfer")
        reuse = True
    else:
        reuse = False
        obj = info["objects"][0]
        href = obj["actions"]["upload"]["href"]
        offset = int(obj["actions"]["upload"].get("offset", 0) or 0)
        headers = dict(obj["actions"]["upload"].get("upload_header") or {})
        print(f"upload url offset={offset} headers={headers}")
        if offset == 0:
            # Same as the official SDK: a plain streaming PUT.
            headers = {}
        else:
            headers.setdefault("Content-Length", str(size - offset))
        with open(path, "rb") as f:
            f.seek(offset)
            r = s.put(href, data=f, headers=headers, timeout=1800)
        print("PUT:", r.status_code, r.text[:200])
        r.raise_for_status()

    action = "update" if reuse else "create"
    # If the path already exists in the repo, the commit must be an update.
    tree = s.get(
        f"{BASE}/api/v1/models/{repo}/repo/files",
        params={"Revision": "master", "Recursive": "true"},
        timeout=30,
    )
    if tree.status_code == 200:
        try:
            files = tree.json()["Data"]["Files"]
            if any(f.get("Path") == path_in_repo for f in files):
                action = "update"
        except Exception:
            pass

    payload = {
        "commit_message": f"Add {path_in_repo}",
        "actions": [
            {
                "action": action,
                "path": path_in_repo,
                "type": "lfs",
                "size": size,
                "sha256": oid,
                "content": "",
                "encoding": "",
            }
        ],
    }
    r = s.post(f"{BASE}/api/v1/repos/models/{repo}/commit/master", json=payload, timeout=120)
    print("commit:", r.status_code, r.text[:300])
    r.raise_for_status()
    if not r.json().get("Success", False):
        raise RuntimeError(r.json())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", required=True)
    ap.add_argument("--repo", default="syxppp/melband-roformer-vocals")
    ap.add_argument("--path-in-repo", default=None)
    args = ap.parse_args()

    owner, name = args.repo.split("/", 1)
    s = session()
    login = s.post(f"{BASE}/api/v1/login", json={"AccessToken": TOKEN}, timeout=30)
    print("login:", login.status_code, login.json().get("Data", {}).get("Username"))
    ensure_model_repo(s, owner, name)
    upload(s, args.repo, args.file, args.path_in_repo or os.path.basename(args.file))
    print("done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
