#!/bin/bash
# R7 单任务全流程（SCNet BW 单卡，1 job）：
#   Phase A  全量重预处理（run_reprep_r7.sh）
#   Phase B/C speaker seg_1 LoRA（未见歌手验收/合并）+ 适配后 speaker cache + Mel Identity Teacher
#   Phase D  声学联合微调 120000 步（R7-120k 配置，分段验证日程 + 分层 checkpoint）
#   Phase E  打包可直接使用的全功能权重到 /public/share/henley979/bw_out_r7
# 幂等：已有完成产物会自动跳过对应阶段（可在中断后用相同命令续跑）。
set -Eeuo pipefail
LOG=${R7_FULL_LOG:-/public/home/henley/r7_full_pipeline.log}
exec > "$LOG" 2>&1
exec 2>&1
set -x
date
hostname

R=/work1/share/henley979/svs-data/bwimg/rootfs
DK=$R/opt/dtk-26.04
LOADER=$R/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2
PY=$R/usr/bin/python3.10
HLP=/opt/hyhal/hsa/lib:/opt/hyhal/lib:/opt/hyhal/lib64:$DK/.hyhal/rocm_smi/lib:$DK/.hyhal/lib:$DK/hip/lib:$DK/llvm/lib:$DK/lib:$DK/lib64:$DK/dushmem/lib:$DK/opencl/lib:$DK/dcc/gcvm/lib
GLP=$HLP:$R/usr/local/lib:$R/usr/lib/x86_64-linux-gnu:$R/lib/x86_64-linux-gnu
unset LD_LIBRARY_PATH
run_py() { LD_LIBRARY_PATH=$HLP "$LOADER" --library-path "$GLP" "$PY" "$@"; }

export R7_CODE=${R7_CODE:-/public/home/henley/nonauto-svs-code-r7}
export R7_CODE_TAR=${R7_CODE_TAR:-/public/home/henley/svs-code-r7.tar.gz}
R7=/work1/share/henley979/svs-data/r7
OUT=${R7_OUT:-/work1/share/henley979/svs-data/out/step3_joint_bw_r7}
DEST=${R7_BUNDLE_DEST:-/public/share/henley979/bw_out_r7}
PREP_LOG=${R7_PREP_LOG:-/public/home/henley/reprep_r7.log}
BC_LOG=${R7_BC_LOG:-/public/home/henley/train_bw_r7_phase_bc.log}
TRAIN_LOG=${R7_TRAIN_LOG:-/public/home/henley/train_bw_r7.log}
export R7_REPREP_LOG="$PREP_LOG"

echo "=== STAGE 0: prepare latest code package ==="
case "$R7_CODE" in
  ""|"/"|"/public/home"|"/public/home/henley"|"/work1") echo "UNSAFE_R7_CODE=$R7_CODE"; exit 1;;
esac
rm -rf "$R7_CODE"
mkdir -p "$R7_CODE"
tar -xzf "$R7_CODE_TAR" -C "$R7_CODE"
rm -f "$R7_CODE/pretrained"; ln -sfn /public/home/henley/pretrained "$R7_CODE/pretrained"
cd "$R7_CODE"
test -f scripts/04_joint_finetune.py && test -f scripts/hpc_bw/package_r7_outputs.py \
  || { echo CODE_PACKAGE_INCOMPLETE; exit 1; }
sha256sum config/15h.yaml svs/train/trainer.py scripts/04_joint_finetune.py \
  scripts/hpc_bw/run_reprep_r7.sh scripts/hpc_bw/run_r7_teacher_phase.sh \
  scripts/hpc_bw/run_train_r7.sh scripts/hpc_bw/package_r7_outputs.py | tee /public/home/henley/r7_code_sha256.txt

run_phase() {
  local name="$1" logf="$2" rc=0
  shift 2
  echo "=== START $name $(date) ==="
  "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "PHASE_FAILED $name rc=$rc log=$logf"
    tail -100 "$logf" 2>/dev/null || true
    exit "$rc"
  fi
  echo "=== DONE $name $(date) ==="
}

echo "=== PHASE A: full re-preprocess (12-way) ==="
if [ -s "$R7/feat_r7_full/manifest.jsonl" ] && [ -s "$R7/feat_r7_full/stats.json" ] \
   && [ -f "$R7/speaker_cache_r7/eres2netv2/metadata.json" ] \
   && [ -f "$R7/speaker_cache_r7/coverage_audit.json" ]; then
  echo "PHASE_A_EXISTS: skip preprocess (manifest/stats/cache/coverage_audit already present)"
else
  rm -f "$PREP_LOG"
  run_phase "Phase A preprocess" "$PREP_LOG" bash "$R7_CODE/scripts/hpc_bw/run_reprep_r7.sh"
fi
test -s "$R7/feat_r7_full/manifest.jsonl" || { echo "MISSING_FEAT_MANIFEST"; exit 1; }
test -f "$R7/feat_r7_full/stats.json" || { echo "MISSING_FEAT_STATS"; exit 1; }
if [ -f "$PREP_LOG" ]; then
  grep -q "REPREP_R7_DONE" "$PREP_LOG" || { echo "REPREP_MARKER_MISSING"; exit 1; }
fi
echo "PHASE_A_DONE manifest_rows=$(wc -l < "$R7/feat_r7_full/manifest.jsonl")"

echo "=== PHASE B/C: speaker LoRA + adapted cache + Mel Identity Teacher ==="
run_phase "Phase B/C speaker+teacher" "$BC_LOG" bash "$R7_CODE/scripts/hpc_bw/run_r7_teacher_phase.sh"
grep -q "R7_PHASE_BC_DONE" "$BC_LOG" || { echo "PHASE_BC_MARKER_MISSING"; exit 1; }
test -s "$R7/mel_identity_teacher/teacher.pt" || { echo "TEACHER_CKPT_MISSING"; exit 1; }
test -f "$R7/speaker_cache_r7/coverage_audit.json" || { echo "COVERAGE_AUDIT_MISSING"; exit 1; }
echo "PHASE_BC_DONE speaker_cache=$(readlink -f "$R7/speaker_cache_r7/active" 2>/dev/null || echo unknown)"

echo "=== PHASE D: acoustic joint finetune 120000 steps (piecewise eval + staged ckpt) ==="
run_phase "Phase D joint finetune" "$TRAIN_LOG" bash "$R7_CODE/scripts/hpc_bw/run_train_r7.sh"
grep -q "TRAIN_SCRIPT_DONE" "$TRAIN_LOG" || { echo "TRAIN_MARKER_MISSING"; exit 1; }
grep -q "TRAIN_EXIT=0" "$TRAIN_LOG" || { echo "TRAIN_EXIT_NONZERO"; exit 1; }
test -s "$OUT/train_stats.json" || { echo "TRAIN_STATS_MISSING"; exit 1; }
for _f in best_raw.pt best_control.pt last.pt; do
  test -s "$OUT/$_f" || { echo "TRAIN_ARTIFACT_MISSING: $_f"; exit 1; }
done
echo "PHASE_D_DONE out=$OUT"

echo "=== PHASE E: package deployable full-function weights ==="
mkdir -p "$DEST"
run_py "$R7_CODE/scripts/hpc_bw/package_r7_outputs.py" \
  --out-dir "$OUT" --r7-dir "$R7" --dest "$DEST" --config "$R7_CODE/config/15h.yaml" \
  || { echo PACKAGE_FAILED; exit 1; }
test -s "$DEST/recommended_model_only.pt" || { echo "BUNDLE_RECOMMENDED_MISSING"; exit 1; }
test -s "$DEST/manifest.json" || { echo "BUNDLE_MANIFEST_MISSING"; exit 1; }
# 同步一份到 home 便于 SCNet 文件管理直接查看/下载
HOME_BUNDLE=${R7_BUNDLE_HOME:-/public/home/henley/bw_out_r7}
rm -rf "$HOME_BUNDLE"; mkdir -p "$HOME_BUNDLE"
cp -a "$DEST/." "$HOME_BUNDLE"/ || { echo HOME_BUNDLE_COPY_FAILED; exit 1; }
echo "WEIGHTS_BUNDLE_HOME=$HOME_BUNDLE"

date
echo "R7_FULL_PIPELINE_DONE"
echo "WEIGHTS_BUNDLE=$DEST"
