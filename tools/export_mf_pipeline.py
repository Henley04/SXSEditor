# -*- coding: utf-8 -*-
"""MeanFlow ONNX pipeline: 4 isolated steps (diff_step SVS/SVC + common modules).

Usage: python export_mf_pipeline.py [--skip-common]
Output: onnx_models\MF\ (SVS set), onnx_models\MF\SVC\ (SVC set)
"""
import os
import subprocess
import sys
import time

TOOLS = os.path.dirname(os.path.abspath(__file__))

STEPS = [
    ('diff_step SVS (MF)', ['export_mf_diffstep.py', '--task', 'svs']),
    ('diff_step SVC (MF)', ['export_mf_diffstep.py', '--task', 'svc']),
    ('common modules SVS (MF)', ['export_mf_common.py', '--task', 'svs']),
    ('common modules SVC (MF)', ['export_mf_common.py', '--task', 'svc']),
]


def main():
    env = os.environ.copy()
    env['PYTHONIOENCODING'] = 'utf-8'
    env['PYTHONUTF8'] = '1'
    env.setdefault('HF_HUB_OFFLINE', '1')
    env.setdefault('TRANSFORMERS_OFFLINE', '1')
    if '--skip-common' in sys.argv:
        steps = STEPS[:2]
    else:
        steps = STEPS
    failed = []
    for name, argv in steps:
        print(f"\n{'=' * 60}\nSTEP: {name}\n{'=' * 60}", flush=True)
        t0 = time.time()
        r = subprocess.run([sys.executable, os.path.join(TOOLS, argv[0])] + argv[1:], cwd=TOOLS, env=env)
        print(f"  {name}: rc={r.returncode} in {time.time() - t0:.1f}s", flush=True)
        if r.returncode != 0:
            failed.append(name)
    print("\nSummary:", "ALL PASS" if not failed else f"FAILED: {failed}")
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
