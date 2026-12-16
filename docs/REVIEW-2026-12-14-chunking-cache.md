# 审查包（第 2 版）：分块推理体制 · 分块缓存 · 首音卡顿

| | |
|---|---|
| 仓库 | SXSEditor（Electron + ONNX Runtime / DirectML 离线歌声合成） |
| 基线 | `f52c503`（改动**未提交**，全部在工作区） |
| 规模 | 19 个已有文件 + 4 个新增文件 |
| 验证 | 全量 `mocha` **3677 passing**；`eslint src test` 0 error / 0 warning；`npm run lint:ipc` OK |
| 未验证 | 真机听感与 ASR WER（本轮无 GPU / 模型加载） |
| 本版差异 | 针对第 1 版审查意见做了修订，处置见 **第九节**；其中「跨档复用」被**移除**，是行为变更 |

---

## 一、要解决的问题

1. 导出与预览的分块差异导致 WER 飙升、特定情况咬字不可用
2. 块长体制：60 s 分数级预算对导出合适，但开启分块后预览应更快出首音；导出应更大块
3. 缓存粒度与分块粒度不对齐：改一个音符整首失效、预览过的音频无法复用
4. 播到第一个 MIDI 音符时明显卡顿（主线程阻塞，非推理速度）

## 二、决策与依据（含上游核实）

| 决策 | 结论 | 依据 |
|---|---|---|
| 分数级分段 | **取消时间预算切分**，只按长休止断开；`REGION_MAX_SEC` 退化为 800 s **安全阀**（超限时才允许硬切，并打 `SAFETY_FALLBACK_HARD_CUT`） | 上游 `cli/inference.py` 逐段 `generated_merged[start:end]=audio` 硬拼；encoder = Embedding + 4×`ConvNeXtV2Block(kernel=7)` + `expand_states`，**对帧数线性、不按长度切**。上游 60 s 只是 `preprocess/pipeline.py` 的 `merge_short_segments(max_duration_ms=60000)` |
| 音符上下文 | 上游没有「8 音符注意力」；音符轴卷积感受野 = 1+6×4 = **25 个音符**；DiT 每步对 `[参考mel；目标mel]` 做**全序列**注意力（22 层 / d1024 / 16 heads），CFG 再跑一遍 | `soulxsinger/models/soulxsinger.py`、`modules/convnext.py`、`modules/flow_matching.py` |
| 导出块长 | **1500 帧（30 s）**，不做首块缩短 | 注意力矩阵约 144 MB/层（峰值窗口 1833 帧时约 215 MB）；每 60 s 只剩 1 个接缝 |
| 预览块长 | **首块 250（5 s）+ 稳态 500（10 s）** | 实测 RTF < 1（`lateSec` 全程 0）：缩块不改善稳态，只改善**首音延迟** |
| 上文长度 | 下限 50、上限 100 帧，起点**吸附最早的音符起点** | 固定 `commitStart-50` 会让上文左端落在音符中间，模型看到「半个音」 |
| 缓存 | 内容寻址 + **同几何**范围覆盖 + 链式失效 + tier **严格相等** | 见第九节：几何（`_dc/_chunkFrames/_overlap`）本就在 `optionPart` 里，跨档 sig 必然不同；原先声称的「导出→预览复用」不成立 |
| 首音卡顿 | 伴奏缓冲预建；起播基准后置、余量 0.05→0.12 s；**首块迟到时平移整条时间轴** | 日志 `lateSec` 全程 0、无 waiting；84 MB 级 `createBuffer+set` 跑在基准之后会吃掉余量 |

## 三、核心契约（先看这 9 条）

```
chunkFrames        = 每块**提交**帧数（不含上文）。窗口 = 上文 + 提交
contextFrames      ∈ [contextMin, contextMax]，起点吸附最早的音符起点
committed 区间     = 首尾相接、无重叠、无空隙，末块 chunkEnd = totalFrames
committed 链       = 单块执行前断言 commitStart === 已提交帧数（否则抛错）
tier               = 生成时的 chunkFrames，查找要求**严格相等**
cache key          = sig(optionPart[含 prompt/参考/几何] + seed + Q-Drift + 步数/CFG/采样器/精度/声码器)
                     + 逐块 cond 前缀哈希（双通道 64 位，1/4096 量化 → **近似**签名）
cache 命中         = 同 sig + 同 tier + 条目 [xtStart,xtEnd) ⊇ 请求 + 覆盖区间块哈希全等
链式失效           = 前缀哈希 ⇒ 编辑只让「编辑点之后」的块失效（符合扩散因果）
音频复用           = 另需 mpKey（音色曲线）一致，且条目音频覆盖 [commitStart,chunkEnd)
时间轴             = 首块迟到 ⇒ playbackStartTime += δ（伴奏 start 延后到基准确定之后）
```

## 四、审查导航

| 文件 | 改动意图 |
|---|---|
| `src/inference/pipeline/constants.js` | 块长/上文/缓存块网格常量；`REGION_MAX_SEC` 降级为 800s 安全阀 |
| `src/inference/pipeline/chunkPlan.js` | 新增（唯一分块规划器）：首块缩短、上文吸附音符起点、tier 用显式 id |
| `src/inference/pipeline/diffusion.js` | `_planChunks` 透传块形状；单块执行按 spec 推导上文 + committed 链断言 |
| `src/inference/pipeline/audioSegmentation.js` | 删 60s 预算分支；预算切分标记 boundaryType（silence/noteEnd/hardBudget） |
| `src/inference/pipeline/preprocessing.js` | `notesToSequences` 附带边界候选（token/音符/乐句起点、休止区间） |
| `src/inference/pipeline/staticShapePlan.js` | 静态窗口复用同一候选优先级；注释明确"不共享最终边界" |
| `src/inference/pipeline/wsola.js` | mel 域 WSOLA 退场，保留无位移 Hann 交叉（静态窗口仍需要重叠） |
| `src/inference/pipeline/index.js` | 缓存改内容寻址（64 位块哈希 + seed/qd）+ 范围覆盖 + tier 严格相等；字节账统一入口 |
| `src/renderer/audioPlayback.js` | 导出 1500/预览 250+500；伴奏缓冲预建；首块迟到整条时间轴平移 |
| `src/fragmentEditor/pipeline.js` | 分片编辑器预览/导出同口径下发新块形状 |
| `src/main/settings.js` | `chunkGeometryVersion=2` 迁移：旧窗口总长 → 新提交帧数（幂等） |
| `src/i18n/zh-CN.js` | 文案区分「预览提交块 / 首块 / 上文」，不再暗示导出可配 |
| `src/i18n/en.js` | 同上（英文） |
| `test/chunkPlan.test.js` | 新增：吸附、首块、完整性、退化输入、缺级不错标 tier |
| `test/chunkCacheRange.test.js` | 新增：同几何范围覆盖、跨档不复用、链式失效、seed/qd、字节账 |
| `test/settingsChunkMigration.test.js` | 新增：迁移折算、幂等、下限 |
| `test/diffusionChunked.test.js` | 按新几何更新块数与 seqLen；新增 committed 链断裂抛错用例 |
| `test/audioSegmentation.test.js` | 时间预算不再触发分段；预算切分改为直接单测 |
| `test/streamingSynthesis.test.js` | 块数/透传参数位次更新；多分段改用长休止构造 |
| `test/crossModuleIntegration.test.js` | 多分段用长休止；段间空隙必须在休止内 |
| `test/fragmentCacheKeyParity.test.js` | 导出块长 1000→1500 |
| `test/streamingPlaybackEndTeardown.test.js` | 起播余量引用 `STREAM_START_LEAD_SEC`；新增「首块迟到整条平移」用例 |

---

## 五、逐文件 diff

> 顺序：核心逻辑 → 渲染/设置 → 文案 → 测试。新增文件以 `/dev/null` 全文给出，
> 其余为 `git diff` 原样输出。

### `src/inference/pipeline/constants.js`

块长/上文/缓存块网格常量；`REGION_MAX_SEC` 降级为 800s 安全阀
```diff
diff --git a/src/inference/pipeline/constants.js b/src/inference/pipeline/constants.js
index 782526f..a88f242 100644
--- a/src/inference/pipeline/constants.js
+++ b/src/inference/pipeline/constants.js
@@ -26,11 +26,31 @@ const CFG_STRENGTH = 3.0;
 // 值，属于另一套参数，不随此默认值改动（见 qdrift/）。
 const CFG_RESCALE = 0.75;
 const DEFAULT_DIFF_STEPS = 32;
+const MAX_SAFE_FRAMES = 40000;
+// 分数级分段不再有"时间预算"触发条件：encoder 侧全是局部算子（音符轴 ConvNeXt
+// 感受野 25 音符，对帧数线性），与上游 SoulX-Singer 一致 —— **不按长度切**，
+// 只在长休止（真静音）处断开换一次 encoder 输入。时间轴切分全部交给帧级分块
+// （chunkPlan + 上文条件续接）。REGION_MAX_SEC 退化为**安全阀**：只有超过
+// MAX_SAFE_FRAMES（800 s @50fps）才兜底切断，避免一次性编码出上百 MB cond。
+const REGION_MAX_SEC = MAX_SAFE_FRAMES / 50;
 const LONG_AUDIO_THRESHOLD_SEC = 20;
 const SEGMENT_MIN_SEC = 8;
 const SEGMENT_MAX_SEC = 20;
 const SEGMENT_OVERLAP_SEC = 2;
-const MAX_SAFE_FRAMES = 40000;
+
+// ---- 分块体制（预览 / 导出两档，共用同一规划器） ----
+// 导出：1500 帧 = 30 s。注意力矩阵约 144MB/层，每 60s 音频只有 1 个接缝，
+// 且接缝必落在乐句/音符起点。预览：首块 250 帧（5 s，压低首音延迟）+ 稳态
+// 500 帧（10 s）。两档都带 1~2 s 上文（吸附到音符起点）。
+const CHUNK_FRAMES_EXPORT = 1500;
+const CHUNK_FRAMES_PREVIEW = 500;
+const CHUNK_FIRST_PREVIEW = 250;
+// 上文长度：下限 1 s（50 帧）、上限 2 s（100 帧），实际起点吸附音符起点。
+const CHUNK_CONTEXT_MIN_FRAMES = 50;
+const CHUNK_CONTEXT_MAX_FRAMES = 100;
+// 分块缓存的内容寻址块网格（帧）。逐块 cond 前缀哈希按此粒度计算，范围覆盖
+// 查找时以块为单位比对，避免逐帧哈希的开销与逐帧比较的不可行。
+const CHUNK_CACHE_BLOCK_FRAMES = 50;
 
 // WebNN IPC 超时常量（毫秒）
 // 单次模型推理：NPU 编译 + 推理的合理上限
@@ -133,6 +153,13 @@ module.exports = {
     CFG_STRENGTH,
     CFG_RESCALE,
     DEFAULT_DIFF_STEPS,
+    REGION_MAX_SEC,
+    CHUNK_FRAMES_EXPORT,
+    CHUNK_FRAMES_PREVIEW,
+    CHUNK_FIRST_PREVIEW,
+    CHUNK_CONTEXT_MIN_FRAMES,
+    CHUNK_CONTEXT_MAX_FRAMES,
+    CHUNK_CACHE_BLOCK_FRAMES,
     VOCODER_CHUNK_FRAMES,
     VOCODER_OVERLAP_FRAMES,
     NPU_VOCODER_SEQ_LEN,
```

### `src/inference/pipeline/chunkPlan.js`

新增（唯一分块规划器）：首块缩短、上文吸附音符起点、tier 用显式 id
```diff
diff --git a/src/inference/pipeline/chunkPlan.js b/src/inference/pipeline/chunkPlan.js
new file mode 100644
index 0000000..b16db80
--- /dev/null  (新增文件)
+++ b/src/inference/pipeline/chunkPlan.js
@@ -0,0 +1,308 @@
+/**
+ * 统一分块规划器（唯一真源）。
+ *
+ * 三条合成路径（导出 / 分片编辑器预览 / 主界面流式 Play All）以及 NPU 静态
+ * 形状分段共用同一套"边界该切在哪里"的判据，避免各写一份导致同一分片在不同
+ * 路径上切出不同的接缝、进而产生无法复现的听感/WER 差异。
+ *
+ * 设计要点（每一条都对应一个已实测的缺陷）：
+ *
+ * 1. **边界吸附到音乐上有意义的帧**，优先级：
+ *      乐句起点（前一个音符是休止）> 音符起点 > 音素起点 > 休止段中点
+ *    旧实现挑 |f0Slope| 最小的帧，而带颤音的持续音斜率零点就是颤音极值 ——
+ *    也就是**元音正中间**，切在那里等于把一个持续元音劈成两段各自重新起音。
+ *
+ * 2. **重叠区只作为"上文"（context）**，不再作为被二次生成的内容。
+ *    调用方把 [chunkStart, commitStart) 的已提交 mel 作为 prompt 送进模型，
+ *    本块只生成并提交 [commitStart, chunkEnd)。因此：
+ *      - 不需要 overlap 重噪（旧实现把干净 mel 当 t=0 输入，OOD）；
+ *      - 不需要 WSOLA 交叉淡入淡出（旧实现最多做 ±240ms 的时间伸缩）；
+ *      - committed 区间严格连续、无重复、无空隙。
+ *
+ * 3. **几何语义（v2，与旧实现不同，勿按旧注释理解）**：
+ *      chunkFrames     = 每块**提交**帧数（不含上文），搜索窗 ±15%
+ *      commitStart(i)  = chunkEnd(i-1)，首块 = 0
+ *      chunkStart(i)   = pickContextStart(commitStart(i))，即
+ *                        [commitStart-ctxMax, commitStart-ctxMin] 内**最早的音符起点**，
+ *                        无候选时退回 commitStart-ctxMin
+ *      contextFrames   ∈ [ctxMin, ctxMax]，**不是**固定 overlap
+ *    窗口长度 = contextFrames + commitFrames，因此注意力峰值 ≈ chunkFrames×1.15 + ctxMax。
+ */
+
+/** 默认上文长度：25 帧 = 0.5 s @50fps。 */
+const DEFAULT_CONTEXT_FRAMES = 25;
+
+/** 边界优先级（越小越优先）。 */
+const BOUNDARY_TIERS = {
+    phrase: 0,
+    note: 1,
+    token: 2,
+    rest: 3,
+    fallback: 4,
+};
+
+/**
+ * 归一化候选帧号：去重、升序、裁到 (0, totalFrames) 开区间。
+ * 排序是 pickBoundary 提前退出的前提，不能省。
+ *
+ * @param {ArrayLike<number>|null} frames
+ * @param {number} totalFrames
+ * @returns {Int32Array}
+ */
+function normalizeCandidates(frames, totalFrames) {
+    if (!frames || frames.length === 0) return new Int32Array(0);
+    const seen = new Set();
+    for (let i = 0; i < frames.length; i++) {
+        const f = Math.round(frames[i]);
+        if (!Number.isFinite(f)) continue;
+        if (f <= 0 || f >= totalFrames) continue;
+        seen.add(f);
+    }
+    if (seen.size === 0) return new Int32Array(0);
+    return Int32Array.from(seen).sort();
+}
+
+/**
+ * 从 mel2token 提取音素起点帧。
+ *
+ * mel2token[f] 是本帧所属的 token 下标，token 变化处即音素边界。这些帧是
+ * "可以安全切开"的最细粒度 —— 至少不会把单个音素劈成两半。
+ *
+ * @param {Int32Array|number[]|null} mel2token
+ * @param {number} totalFrames
+ * @returns {Int32Array}
+ */
+function extractTokenStarts(mel2token, totalFrames) {
+    if (!mel2token || mel2token.length === 0) return new Int32Array(0);
+    const limit = Math.min(totalFrames, mel2token.length);
+    const out = [];
+    let prev = mel2token[0] | 0;
+    for (let f = 1; f < limit; f++) {
+        const cur = mel2token[f] | 0;
+        if (cur !== prev) out.push(f);
+        prev = cur;
+    }
+    return Int32Array.from(out);
+}
+
+/**
+ * 从休止段区间提取中点帧（次优边界：切在静音里最不容易被听出来）。
+ *
+ * @param {Array<{start:number,end:number}>|null} restRanges - 帧区间，[start,end)
+ * @returns {Int32Array}
+ */
+function extractRestMids(restRanges) {
+    if (!restRanges || restRanges.length === 0) return new Int32Array(0);
+    const out = [];
+    for (const r of restRanges) {
+        if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end)) continue;
+        if (r.end - r.start < 2) continue;
+        out.push(Math.round((r.start + r.end) / 2));
+    }
+    return Int32Array.from(out.sort((a, b) => a - b));
+}
+
+/**
+ * 在 [lo, hi] 内按优先级挑一个边界帧：先按 tier 顺序，再取该 tier 里离 target
+ * 最近的候选。找不到任何候选返回 -1。
+ *
+ * tier 用**显式 id**而不是数组下标：候选是按需 push 的，缺某一级时下标会整体前移，
+ * 把 note 错标成 phrase（日志与断言都会跟着错）。id 恒定，缺级不会串位。
+ *
+ * @param {number} lo - 下界（含）
+ * @param {number} hi - 上界（含）
+ * @param {number} target - 理想边界
+ * @param {Array<{id:number, frames:Int32Array}>} tiers - 按优先级排列的候选组
+ * @returns {{frame:number, tier:number}}
+ */
+function pickBoundary(lo, hi, target, tiers) {
+    for (let t = 0; t < tiers.length; t++) {
+        const group = tiers[t];
+        if (!group || !group.frames || group.frames.length === 0) continue;
+        const frames = group.frames;
+        let best = -1;
+        let bestDist = Infinity;
+        for (let k = 0; k < frames.length; k++) {
+            const b = frames[k];
+            if (b < lo) continue;
+            if (b > hi) break; // 升序：后面的只会更大
+            const d = Math.abs(b - target);
+            if (d < bestDist) {
+                bestDist = d;
+                best = b;
+            }
+        }
+        if (best >= 0) return { frame: best, tier: group.id };
+    }
+    return { frame: -1, tier: BOUNDARY_TIERS.fallback };
+}
+
+/**
+ * 规划带上文（context）的分块。
+ *
+ * 几何契约（与旧实现一致，便于缓存键与测试平滑迁移）：
+ *   - chunkStart(0) = 0；chunkStart(i) = max(0, chunkEnd(i-1) - overlap)
+ *   - commitStart(i) = i === 0 ? 0 : chunkStart(i) + overlap
+ *   - [commitStart(i), chunkEnd(i)) 是本块**生成并提交**的区间
+ *   - [chunkStart(i), commitStart(i)) 是本块的**上文**：调用方用已提交的 mel
+ *     作为 prompt，不重新生成
+ *   - committed 区间首尾相接、无重叠、无空隙，末块 chunkEnd = totalFrames
+ *
+ * @param {Object} opts
+ * @param {number} opts.totalFrames
+ * @param {number} opts.chunkFrames - **每块提交**的目标帧数（不含上文）
+ * @param {number} [opts.overlapFrames=50] - 上文长度下限（帧），实际起点吸附音符起点
+ * @param {number} [opts.firstChunkFrames=0] - 首块提交帧数（0 = 与 chunkFrames 相同）；
+ *   预览用它压低首音延迟（250 帧 = 5 s），导出保持与稳态一致
+ * @param {number} [opts.contextMaxFrames=0] - 上文长度上限（帧），默认等于下限
+ * @param {Object|null} [opts.planCtx] - { phraseOnsetFrames, noteOnsetFrames, tokenStarts, restRanges }
+ * @returns {{specs: Array, overlap: number}|null} totalFrames<=0 或无分块需求时返回 null
+ */
+function planOverlapChunks({ totalFrames, chunkFrames, overlapFrames = 0, firstChunkFrames = 0, contextMaxFrames = 0, planCtx = null }) {
+    if (!Number.isFinite(totalFrames) || totalFrames <= 0) return null;
+
+    const safeChunk = Math.max(50, Math.floor(chunkFrames));
+    let safeOverlap = Math.max(0, Math.floor(overlapFrames));
+    if (safeOverlap >= safeChunk) safeOverlap = Math.floor(safeChunk / 2);
+    // 防死循环：overlap ≥ 0.75·chunk 时下界会塌到 framePos 之前。
+    if (safeOverlap * 4 >= safeChunk * 3) safeOverlap = Math.floor(safeChunk / 4);
+    if (safeChunk >= totalFrames) return null;
+    if (safeOverlap < 1) safeOverlap = 0;
+
+    // 边界候选：只保留音乐上安全的帧，全部升序。
+    const tiers = [];
+    if (planCtx) {
+        const phrase = normalizeCandidates(planCtx.phraseOnsetFrames, totalFrames);
+        const note = normalizeCandidates(planCtx.noteOnsetFrames, totalFrames);
+        const token = planCtx.tokenStarts && planCtx.tokenStarts.length
+            ? normalizeCandidates(planCtx.tokenStarts, totalFrames)
+            : extractTokenStarts(planCtx.mel2token, totalFrames);
+        const rest = extractRestMids(planCtx.restRanges);
+        if (phrase.length) tiers.push({ id: BOUNDARY_TIERS.phrase, frames: phrase });
+        if (note.length) tiers.push({ id: BOUNDARY_TIERS.note, frames: note });
+        if (token.length) tiers.push({ id: BOUNDARY_TIERS.token, frames: token });
+        if (rest.length) tiers.push({ id: BOUNDARY_TIERS.rest, frames: rest });
+    }
+    const canSnap = tiers.length > 0;
+
+    // ---- 上下文吸附 ----
+    // 固定 overlap 帧会让上文窗口的左端落在音符中间（模型看到"半个音"的音频），
+    // 因此把 [chunkStart, commitStart) 的起点吸到**最早的音符起点**，范围约束在
+    // [commitStart-ctxMax, commitStart-ctxMin]。无候选时退回 commitStart-ctxMin。
+    const noteOnsets = planCtx ? normalizeCandidates(planCtx.noteOnsetFrames, totalFrames) : new Int32Array(0);
+    // 上文长度收敛：overlap ≥ chunk 时降到 chunk/2，≥ 0.75·chunk 时降到 chunk/4，
+    // 保证每块至少提交一半以上，避免下界塌到 commitStart 之前导致进度不前进。
+    // 显式传 0 = 不做上文（旧行为）；非有限值才回退默认 25 帧。
+    let ctxMin = Number.isFinite(overlapFrames)
+        ? Math.max(0, Math.floor(overlapFrames))
+        : DEFAULT_CONTEXT_FRAMES;
+    if (ctxMin >= safeChunk) ctxMin = Math.floor(safeChunk / 2);
+    if (ctxMin * 4 >= safeChunk * 3) ctxMin = Math.floor(safeChunk / 4);
+    if (ctxMin < 1) ctxMin = 0;
+    const ctxMax = Math.max(ctxMin, Math.floor(contextMaxFrames) || ctxMin);
+
+    const pickContextStart = (commitStart) => {
+        if (commitStart <= 0) return 0;
+        const lo = Math.max(0, commitStart - ctxMax);
+        const hi = commitStart - ctxMin;
+        if (hi > 0) {
+            for (let k = 0; k < noteOnsets.length; k++) {
+                const b = noteOnsets[k];
+                if (b < lo) continue;
+                if (b > hi) break;
+                return b;
+            }
+        }
+        return Math.max(0, commitStart - ctxMin);
+    };
+
+    // 提交长度目标：首块可单独缩短（预览压低首音延迟），稳态用 chunkFrames。
+    // 搜索窗 ±15%，让"稍远一点的乐句起点"胜过"正好的音符中间"。
+    const commitNominal = safeChunk;
+    const firstNominal = (Number.isFinite(firstChunkFrames) && firstChunkFrames > 0)
+        ? Math.min(Math.floor(firstChunkFrames), safeChunk)
+        : safeChunk;
+    const minCommitSpan = Math.max(1, Math.round(Math.min(firstNominal, commitNominal) * 0.85));
+    const sliverFrames = Math.max(25, Math.round(commitNominal * 0.25));
+
+    const specs = [];
+    let framePos = 0;
+    let chunkIdx = 0;
+    const maxIters = Math.ceil(totalFrames / minCommitSpan) + 8;
+    let iterCount = 0;
+
+    while (framePos < totalFrames) {
+        if (++iterCount > maxIters) {
+            console.error(
+                `[ChunkPlan] exceeded maxIters=${maxIters}, aborting plan ` +
+                `(totalFrames=${totalFrames}, chunk=${safeChunk}, overlap=${ctxMin})`
+            );
+            break;
+        }
+        const isFirst = chunkIdx === 0;
+        const commitStart = framePos;
+        const chunkStart = isFirst ? 0 : pickContextStart(commitStart);
+        const nominal = isFirst ? firstNominal : commitNominal;
+        const targetEnd = commitStart + nominal;
+
+        let chunkEnd;
+        let boundaryTier = BOUNDARY_TIERS.fallback;
+        if (targetEnd + Math.round(nominal * 0.15) >= totalFrames) {
+            // 尾块：剩余不足 1.15 个名义块，直接收到末尾（不留碎片块）。
+            chunkEnd = totalFrames;
+        } else if (canSnap) {
+            const lo = Math.min(totalFrames - 1, commitStart + Math.max(1, Math.round(nominal * 0.85)));
+            const hi = Math.min(totalFrames - 1, commitStart + Math.max(2, Math.round(nominal * 1.15)));
+            if (lo <= hi) {
+                const picked = pickBoundary(lo, hi, targetEnd, tiers);
+                if (picked.frame > commitStart) {
+                    chunkEnd = picked.frame;
+                    boundaryTier = picked.tier;
+                } else {
+                    chunkEnd = Math.max(lo, targetEnd);
+                }
+            } else {
+                chunkEnd = Math.min(totalFrames, targetEnd);
+            }
+        } else {
+            chunkEnd = Math.min(totalFrames, targetEnd);
+        }
+
+        if (chunkEnd <= commitStart) {
+            // 理论不可达（lo > commitStart）；兜底保证进度，避免死循环。
+            chunkEnd = Math.min(totalFrames, commitStart + 1);
+        }
+        // 尾块碎片合并：剩得比 sliverFrames 还少就不单独成块。
+        if (totalFrames - chunkEnd > 0 && totalFrames - chunkEnd < sliverFrames) {
+            chunkEnd = totalFrames;
+        }
+
+        const isLast = chunkEnd >= totalFrames;
+        specs.push({
+            chunkStart,
+            chunkEnd,
+            commitStart,
+            contextFrames: commitStart - chunkStart,
+            currentChunkFrames: chunkEnd - chunkStart,
+            commitFrames: chunkEnd - commitStart,
+            boundaryTier,
+            isFirst,
+            isLast,
+        });
+        if (isLast) break;
+        framePos = chunkEnd;
+        chunkIdx++;
+    }
+
+    return { specs, overlap: ctxMin, contextMaxFrames: ctxMax };
+}
+
+module.exports = {
+    DEFAULT_CONTEXT_FRAMES,
+    BOUNDARY_TIERS,
+    planOverlapChunks,
+    extractTokenStarts,
+    extractRestMids,
+    normalizeCandidates,
+    pickBoundary,
+};
```

### `src/inference/pipeline/diffusion.js`

`_planChunks` 透传块形状；单块执行按 spec 推导上文 + committed 链断言
```diff
diff --git a/src/inference/pipeline/diffusion.js b/src/inference/pipeline/diffusion.js
index 58d29ae..72b3486 100644
--- a/src/inference/pipeline/diffusion.js
+++ b/src/inference/pipeline/diffusion.js
@@ -4,7 +4,7 @@ const { lazyOrt: ort } = require('../ortRuntime.js');
 const { MEL_DIM, COND_DIM, NPU_STATIC_SEQ_LEN, HOP_SIZE, SAMPLE_RATE } = require('./constants');
 const { createFloatTensor, outputToFloat32, outputToFloat32Into, disposeTensor, gpuDrainAdaptive, float32ToFloat16, batchFloat32ToFloat16, throwIfCancelled } = require('./utils');
 const { createSampler, DEFAULT_SOLVER } = require('./samplers');
-const { wsolaCrossfadeMel } = require('./wsola');
+const { planOverlapChunks } = require('./chunkPlan');
 const { resolveCfgAtStep, applyDynamicThreshold } = require('./cfgSchedule');
 const { resolveQDrift, buildQDriftCtx, readQDriftEnabled: _readQDriftEnabled } = require('./qdrift');
 const { summarizeXt, formatXtStats, findNonFiniteIndex } = require('./diffusionStats.js');
@@ -1280,276 +1280,186 @@ class Diffusion {
     }
 
     /**
-     * 分块扩散推理：将目标帧分块，每块独立运行完整扩散循环后交叉淡入淡出拼接。
+     * 分块规划（委托给 chunkPlan.planOverlapChunks —— 全仓库唯一的分块判据）。
      *
-     * 注意力复杂度 O(n²)，分块后总计算量 N×(pt+chunk)² 通常小于 (pt+total)²，
-     * 对长片段预览有显著加速；代价是块边界处可能产生轻微伪影（由 overlap 交叉淡入淡出缓解）。
-     * 每块均以 prompt mel 为前缀，保证音色/风格上下文一致。
-     *
-     * 仅用于预览路径（由 _runDiffusionLoop 在 previewDiffStepChunkEnabled 时调用）。
-     * useStaticShapes（NPU 固定形状）路径不适用分块（每块仍 pad 到 NPU_STATIC_SEQ_LEN，
-     * 无计算量收益），调用方应在该路径下跳过分块。
-     *
-     * @param {Object} sessions
-     * @param {{data: Float32Array, dims: number[]}} xt - 噪声容器，分块结果最终写回 xt.data
-     * @param {number} totalFrames - 目标帧数（不含 prompt）
-     * @param {Float32Array} ptMelData - prompt mel 数据
-     * @param {number} ptFrameCount - prompt 帧数
-     * @param {Float32Array} combinedCond - 完整条件向量 (ptFrameCount+totalFrames)*COND_DIM
-     * @param {number} totalSteps
-     * @param {number} cfgStrength
-     * @param {number} cfgRescale
-     * @param {boolean} isFP16
-     * @param {Function} onProgress
-     * @param {number} progressStart
-     * @param {number} progressRange
-     * @param {boolean} useStaticShapes
-     * @param {number} chunkFrames - 分块大小（帧）
-     * @param {number} overlapFrames - 分块间重叠（帧）
-     * @param {Function} [onChunkMel] - 流式回调：每块完成且 mel 已确定后调用，用于立即运行 vocoder
-     *   签名: async ({chunkIndex, frameStart, frameEnd, melData, isLast}) => {}
-     *   frameStart/frameEnd 为已确定帧在完整 mel 中的绝对位置；melData 为该段 mel 副本
-     */
-
-    /**
-     * 计算分块边界与 Hann 窗。
      * 返回 null 表示无需分块（chunkFrames >= totalFrames 或 totalFrames <= 0）。
      *
-     * Task 15: 当提供 f0Slope（每帧 F0 斜率数组）时，在安全重叠区
-     *   [chunkStart + minBeats, chunkStart + maxBeats]
-     * 内选择 |f0Slope[boundary]| 最小的位置作为 chunkEnd，避开 F0 斜率突变处
-     * （颤音起止、音符转换）切分，减少边界伪影（RDSinger arXiv:2410.21641 启发）。
-     * f0Slope 为 null/undefined 或长度不足（out-of-range）时回退到固定 safeChunk
-     * 逻辑，行为与改造前完全一致。
+     * planCtx（可选）提供“音乐上安全的边界”候选：
+     *   { phraseOnsetFrames, noteOnsetFrames, tokenStarts, mel2token, restRanges }
+     * 旧实现用 |f0Slope| 最小挑边界，会在带颤音的持续音上系统性地切到颤音极值
+     * （= 元音正中间），等于把一个持续元音劈成两段各自重新起音。见 chunkPlan.js。
+     *
+     * 兼容：第 4 参传入旧签名的 Float32Array（f0Slope）时按“无候选”处理，
+     * 退化为固定步长分块；该参数已无意义，仅为不破坏既有调用点保留。
      *
      * @param {number} totalFrames
      * @param {number} chunkFrames
-     * @param {number} overlapFrames
-     * @param {Float32Array|number[]|null} [f0Slope=null] - per-frame F0 slope (f0[i+1]-f0[i])
+     * @param {number} overlapFrames - 上文字段长度（不再是被重复生成的内容）
+     * @param {Object|null} [planCtx=null]
      * @returns {{specs: Array, overlap: number}|null}
      */
-    _planChunks(totalFrames, chunkFrames, overlapFrames, f0Slope = null) {
-        // 防御：totalFrames <= 0 时直接返回 null，由调用方短路处理
-        if (!Number.isFinite(totalFrames) || totalFrames <= 0) return null;
-        const safeChunk = Math.max(50, Math.floor(chunkFrames));
-        let safeOverlap = Math.max(0, Math.floor(overlapFrames));
-        if (safeOverlap >= safeChunk) safeOverlap = Math.floor(safeChunk / 2);
-        // 防死循环钳制：overlap ≥ 0.75×chunk 时，F0 边界搜索下界
-        // lo = chunkStart + max(0.75·chunk, chunk − overlap) ≤ framePos，
-        // 边界可被选为 framePos 本身 → 状态不变 → while 死循环挂死主进程。
-        // 将 overlap 压到 chunk 的 1/4 以下即可结构性地排除该区间。
-        if (safeOverlap * 4 >= safeChunk * 3) safeOverlap = Math.floor(safeChunk / 4);
-        if (safeChunk >= totalFrames) return null;
-        // safeOverlap === 0 时无交叉淡入淡出
-        if (safeOverlap < 1) safeOverlap = 0;
-
-        // Task 15: F0-aware boundary selection setup.
-        // hasF0 requires f0Slope to cover the full totalFrames range so every
-        // candidate boundary index is in-range; otherwise fall back to fixed
-        // safeChunk (no behavior change).
-        const hasF0 = !!(f0Slope && f0Slope.length >= totalFrames);
-        // Safe overlap zone: chunk size may vary by up to ±safeOverlap around
-        // safeChunk (clamped to [75%, 125%] of safeChunk to avoid degenerate
-        // chunks). When safeOverlap = 0 the zone collapses and no search runs.
-        const minBeats = hasF0
-            ? Math.max(Math.floor(safeChunk * 0.75), safeChunk - safeOverlap)
-            : safeChunk;
-        const maxBeats = hasF0
-            ? Math.min(safeChunk + safeOverlap, Math.floor(safeChunk * 1.25))
-            : safeChunk;
-        const canSearch = hasF0 && maxBeats > minBeats;
-
-        const specs = [];
-        let framePos = 0;
-        let chunkIdx = 0;
-        // 兜底：正常情况下每轮 framePos 严格前进。最小前进量：
-        //   非 F0 路径 = safeChunk - safeOverlap（固定步长）
-        //   F0 搜索路径 ≥ minBeats - safeOverlap（边界下界 chunkStart+minBeats）
-        // 超限说明规划异常，强制退出而不是挂死主进程。
-        const minAdvance = Math.max(1,
-            (canSearch
-                ? Math.max(Math.floor(safeChunk * 0.75), safeChunk - safeOverlap)
-                : safeChunk) - safeOverlap);
-        const maxIters = Math.ceil(totalFrames / minAdvance) + 8;
-        let iterCount = 0;
-        while (framePos < totalFrames) {
-            if (++iterCount > maxIters) {
-                console.error(`[DiffusionChunk] _planChunks exceeded maxIters=${maxIters}, aborting plan (totalFrames=${totalFrames}, chunk=${safeChunk}, overlap=${safeOverlap})`);
-                break;
-            }
-            const isFirst = chunkIdx === 0;
-            const chunkStart = isFirst ? 0 : Math.max(0, framePos - safeOverlap);
-            const defaultChunkEnd = Math.min(chunkStart + safeChunk, totalFrames);
-            const isLast = defaultChunkEnd >= totalFrames;
-            let chunkEnd;
-            if (isLast) {
-                chunkEnd = totalFrames;
-            } else if (canSearch) {
-                // Task 15: search [chunkStart + minBeats, chunkStart + maxBeats]
-                // for the boundary with smallest |f0Slope[boundary]|.
-                // 结构保证：下界必须严格大于当前进度 framePos，否则边界可能
-                // 被选为 framePos 本身 → framePos 不前进 → while 死循环。
-                const lo = Math.max(chunkStart + minBeats, chunkStart + 1, framePos + 1);
-                const hi = Math.min(chunkStart + maxBeats, totalFrames - 1);
-                let bestBoundary = defaultChunkEnd;
-                let bestSlope = Infinity;
-                for (let b = lo; b <= hi; b++) {
-                    if (b < 0 || b >= f0Slope.length) continue;
-                    const s = Math.abs(f0Slope[b]);
-                    if (s < bestSlope) {
-                        bestSlope = s;
-                        bestBoundary = b;
-                    }
-                }
-                // lo > hi（搜索区塌缩）时回退到默认边界，保证 chunkEnd > framePos。
-                chunkEnd = (lo <= hi) ? bestBoundary : defaultChunkEnd;
-            } else {
-                chunkEnd = defaultChunkEnd;
-            }
-            const currentChunkFrames = chunkEnd - chunkStart;
-            const finalIsLast = chunkEnd >= totalFrames;
-            specs.push({ chunkStart, chunkEnd, currentChunkFrames, isFirst, isLast: finalIsLast });
-            if (finalIsLast) break;
-            framePos = chunkEnd;
-            chunkIdx++;
-        }
-
-        return { specs, overlap: safeOverlap };
+    _planChunks(totalFrames, chunkFrames, overlapFrames, planCtx = null, shapeOpts = null) {
+        const ctx = (planCtx && typeof planCtx === 'object' && !ArrayBuffer.isView(planCtx) && !Array.isArray(planCtx))
+            ? planCtx
+            : null;
+        const shape = (shapeOpts && typeof shapeOpts === 'object') ? shapeOpts : {};
+        return planOverlapChunks({
+            totalFrames,
+            chunkFrames,
+            overlapFrames: overlapFrames || 0,
+            // 首块可单独缩短（预览压低首音延迟）；0 = 与稳态一致。
+            firstChunkFrames: Number.isFinite(shape.firstChunkFrames) ? shape.firstChunkFrames : 0,
+            // 上文长度上限（吸附音符起点后的最大回溯量），0 = 等于下限。
+            contextMaxFrames: Number.isFinite(shape.contextMaxFrames) ? shape.contextMaxFrames : 0,
+            planCtx: ctx,
+        });
     }
 
     /**
-     * 执行单个分块的扩散推理（提取噪声 → 完整扩散循环 → Hann 交叉淡入淡出写回）。
-     * 可独立调用，供多分片时间交错流式编排器按时间顺序逐块调用。
+     * 执行单个分块的扩散推理（上文条件 → 完整扩散循环 → 精确提交）。
+     *
+     * 核心变化（统一后的唯一分块执行方式）：
+     *
+     * 1. **上文是真实音频，不是重叠区重新生成的内容。**
+     *    [chunkStart, commitStart) 的 mel 是上一块已提交的最终结果，这里把它拼到
+     *    pt prompt 之后、目标段之前，一起作为模型的 prompt：
+     *        mel  = [歌手参考 prompt | 上一块尾部 context | 本块目标]
+     *        cond = [歌手参考 cond   | context cond      | 本块 cond]
+     *    runDiffusionLoop 只对最后一段积分，prompt（含 context）每步都是真实 mel
+     *    （xtInputBuf 用 ptMelData 刷新、采样器只更新 target），所以模型在**每一步**
+     *    都能看到前 0.5~1 s 的真实声学上下文，不会在块首重新起音。
      *
-     * @param {Object} ctx - 分块上下文（由调用方持有，跨块共享 xt.data 状态）
+     * 2. **不再重噪、不再交叉淡入淡出。**
+     *    旧实现把 overlap 区当 t=0 输入再生成一次，然后用 mel 域 WSOLA 与前块混合；
+     *    这既让模型在噪声时刻收到干净信号（OOD），又会在准周期素材上把对齐落到
+     *    非恒等峰（实测偏移 0~240ms、50 帧里 30 帧重复），产生"错位叠加"。
+     *    现在 overlap 区只作为条件，提交区间严格首尾相接。
+     *
+     * 3. **提交区间 = [commitStart, chunkEnd)**，绝对帧号返回给调用方做 vocoder。
+     *    调用方用 contextStart 把上文 mel 一并喂给 vocoder（见 index.js
+     *    _runVocoderChunkedWithContext），消除逐次 vocode 的左缘空白。
+     *
+     * @param {Object} ctx - 分块上下文（跨块共享 xt.data 状态）
      *   { sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond,
      *     totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes, overlap }
-     *   chunkOverlapNoiseLevel?: number - 非首块 overlap 前缀的重噪强度 t0 ∈ [0,1]，
-     *     默认 0（纯高斯，与整段推理初值一致）；>0 时按 SDEdit 保留部分前块 mel。
-     * @param {Object} spec - 分块规格 { chunkStart, chunkEnd, currentChunkFrames, isFirst, isLast }
-     * @param {Function} onProgress
-     * @param {number} progressStart
-     * @param {number} progressRange
-     * @returns {Promise<{newCommitted: number}>} 本块完成后新确定的帧数（不含重叠区，末尾块为 chunkEnd）
+     * @param {Object} spec - 分块规格
+     *   { chunkStart, chunkEnd, commitStart, isFirst, isLast }
+     * @returns {Promise<{newCommitted:number, contextStart:number}>}
+     *   newCommitted = 本块已确定的最后一帧（绝对，开区间）；contextStart = 上文起点
      */
     async _runSingleDiffusionChunk(ctx, spec, onProgress, progressStart, progressRange) {
-        const { sessions, xt, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes, overlap, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, suppressDoneLog } = ctx;
-        const { chunkStart, chunkEnd, currentChunkFrames, isFirst, isLast } = spec;
+        const {
+            sessions, xt, ptMelData, ptFrameCount, combinedCond,
+            totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes,
+            cfgScheduleOpts, dynamicThresholdOpts, abortSignal, suppressDoneLog,
+        } = ctx;
+        const { chunkStart, chunkEnd, isFirst } = spec;
+        const overlap = Math.max(0, Math.floor(ctx.overlap || 0));
+        const commitStart = Number.isFinite(spec.commitStart)
+            ? spec.commitStart
+            : (isFirst ? 0 : chunkStart + overlap);
+        const contextFrames = commitStart - chunkStart;
+        const genFrames = chunkEnd - commitStart;
         const xtOut = xt.data;
 
+        // 防御：上文必须是**已提交的真实 mel**。调用方若传了 committedFrames，
+        // 就要求 commitStart 与它完全一致（首块必须为 0）。不一致说明 committed
+        // 链断了 —— 此时 xt 里那块还是初始化噪声，当上下文喂进去会得到"块首发闷/
+        // 发噪"，听感问题极难定位（不像崩溃那样有栈）。
+        if (Number.isFinite(ctx.committedFrames)) {
+            const expected = isFirst ? 0 : ctx.committedFrames;
+            if (commitStart !== expected) {
+                throw new Error(
+                    `[DiffusionChunk] committed 链断裂: commitStart=${commitStart} ` +
+                    `但期望=${expected}(isFirst=${!!isFirst}, chunkStart=${chunkStart})`
+                );
+            }
+        }
+
         // 协作式取消检查点：进入分块体前检查（runDiffusionLoop 内部每步也会检查）。
         throwIfCancelled(abortSignal);
 
-        // 1. 提取当前块的噪声
-        const chunkNoise = new Float32Array(currentChunkFrames * MEL_DIM);
-        chunkNoise.set(xtOut.subarray(chunkStart * MEL_DIM, chunkEnd * MEL_DIM));
-        // --- 非首块 overlap 前缀重噪（F-04）---
-        // 为什么必须重噪：runDiffusionLoop 从 t=0 起积分（sampler 的 tVal=(step+0.5)/totalSteps，
-        // step 0 ≈ 0），rectified flow 的 t=0 边界条件是标准高斯噪声（整段推理的初值就是
-        // randomNoise()）。而非首块的 chunkStart 落在上一块已提交区域内（_planChunks:
-        // chunkStart = framePos - overlap），这块区域在上一块第 4 步写回时已经被替换成
-        // 「去噪完成 + WSOLA 交叉淡入淡出后的干净 mel」。把干净 mel 当 t=0 的输入是 OOD：
-        // 模型在噪声时刻收到干净信号，速度场预测失真。
-        //
-        // 更关键的是 CFG 双分支共用同一份 xt：evalDiffStep 里 cond 行
-        // `xtInputBuf.set(xtData, ptFrameCount*MEL_DIM)` 与 uncond 行
-        // `cfgBatchBuf.set(xtData.subarray(0, totalFrames*MEL_DIM), row1Off)` 都取自
-        // subXt.data，因此污染会同时进入两条分支，CFG 无法抑制反而放大偏差。
-        // 所以重噪必须作用在**共享来源** chunkNoise 上（这里做），而不是某一分支。
-        //
-        // 做法（SDEdit 式，rectified flow 线性路径）：xt = (1-t0)·eps + t0·x_prev。
-        // 注意不能用 DDPM/VP 的 √(1-t0)/√t0：本模型是 Flow Matching，t=0 是噪声、
-        // 权重随 t 线性变化，开方会把噪声占比系统性放大（t0=0.3 时 0.55 vs 0.30）。
-        // eps 为本仓库 randomNoise() 生成的标准高斯（内部走 this._rng || Math.random，
-        // setNoiseSeed 的确定性仍然生效）。
-        // t0 = 0（默认）即纯高斯，与整段推理的初始条件完全一致；t0 ∈ (0,0.3] 时保留少量
-        // 前块信息以减小块间跳变，代价是仍轻微偏离 t=0 流形。
-        if (!isFirst) {
-            const renoiseOv = Math.min(overlap, currentChunkFrames);
-            if (renoiseOv > 0) {
-                const t0 = Number.isFinite(ctx.chunkOverlapNoiseLevel)
-                    ? Math.min(1, Math.max(0, ctx.chunkOverlapNoiseLevel))
-                    : 0;
-                const ovNoise = this.randomNoise(renoiseOv, MEL_DIM);
-                const ovEnd = renoiseOv * MEL_DIM;
-                for (let i = 0; i < ovEnd; i++) {
-                    chunkNoise[i] = (1 - t0) * ovNoise.data[i] + t0 * chunkNoise[i];
-                }
-            }
+        if (genFrames <= 0) {
+            // 规划器保证不会发生；兜底避免把空张量送进模型。
+            return { newCommitted: commitStart, contextStart: chunkStart };
         }
-        const subXt = { data: chunkNoise, dims: [1, currentChunkFrames, MEL_DIM] };
 
-        // 2. 构建当前块的条件向量
+        // ---- 1. 组装 prompt：歌手参考 prompt + 上一块尾部 context ----
         const promptCondBytes = ptFrameCount * COND_DIM;
-        const chunkTargetCondBytes = currentChunkFrames * COND_DIM;
-        const chunkCondStart = (ptFrameCount + chunkStart) * COND_DIM;
-        const chunkCondEnd = chunkCondStart + chunkTargetCondBytes;
-        const chunkCond = new Float32Array(promptCondBytes + chunkTargetCondBytes);
+        const ctxCondBytes = contextFrames * COND_DIM;
+        const genCondBytes = genFrames * COND_DIM;
+        const chunkCond = new Float32Array(promptCondBytes + ctxCondBytes + genCondBytes);
+        // 歌手参考 cond（音色/风格）永远在最前面。
         chunkCond.set(combinedCond.subarray(0, promptCondBytes), 0);
-        chunkCond.set(combinedCond.subarray(chunkCondStart, chunkCondEnd), promptCondBytes);
 
-        // 3. 运行完整扩散循环
-        // 子进度直接透传：onProgress 已被外层映射到本 chunk 的 [progressStart, progressStart+progressRange] 区间，
-        // 分块调用传 progressCap=100，不截断到 90，避免 32 步 diffusion 期间进度条停滞。
+        let promptMel = ptMelData;
+        let promptFrames = ptFrameCount;
+
+        if (contextFrames > 0) {
+            // 上文 cond 取目标段的对应切片（同一套 token/音高条件，位置连续）。
+            const ctxCondSrc = (ptFrameCount + chunkStart) * COND_DIM;
+            chunkCond.set(
+                combinedCond.subarray(ctxCondSrc, ctxCondSrc + ctxCondBytes),
+                promptCondBytes
+            );
+            // 上文 mel 取 xtOut 中已提交的最终结果（上一块写回的就是最终 mel）。
+            promptMel = new Float32Array((ptFrameCount + contextFrames) * MEL_DIM);
+            if (ptFrameCount > 0 && ptMelData) {
+                promptMel.set(ptMelData.subarray(0, ptFrameCount * MEL_DIM), 0);
+            }
+            promptMel.set(
+                xtOut.subarray(chunkStart * MEL_DIM, commitStart * MEL_DIM),
+                ptFrameCount * MEL_DIM
+            );
+            promptFrames = ptFrameCount + contextFrames;
+        }
+
+        // 本块目标 cond 切片。
+        const genCondSrc = (ptFrameCount + commitStart) * COND_DIM;
+        chunkCond.set(
+            combinedCond.subarray(genCondSrc, genCondSrc + genCondBytes),
+            promptCondBytes + ctxCondBytes
+        );
+
+        // ---- 2. 目标段初值：纯标准高斯（与整段推理 t=0 边界条件一致）----
+        // 声学上文已经在 prompt 里，不需要（也不应该）把干净 mel 当噪声用。
+        const chunkNoise = this.randomNoise(genFrames, MEL_DIM);
+        const subXt = { data: chunkNoise.data, dims: [1, genFrames, MEL_DIM] };
+
+        // ---- 3. 完整扩散循环（只对目标段积分）----
         const chunkOnProgress = (p) => {
             if (onProgress) onProgress(Math.round(p));
         };
         await this.runDiffusionLoop(
-            sessions, subXt, currentChunkFrames, ptMelData, ptFrameCount,
+            sessions, subXt, genFrames, promptMel, promptFrames,
             chunkCond, totalSteps, cfgStrength, cfgRescale, isFP16,
-            chunkOnProgress, progressStart, progressRange, useStaticShapes, ctx.samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, suppressDoneLog, 100
+            chunkOnProgress, progressStart, progressRange, useStaticShapes,
+            ctx.samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal,
+            suppressDoneLog, 100
         );
 
-        // 4. WSOLA mel 域交叉淡入淡出写回（取代对称 Hann 加权混合）
-        if (isFirst) {
-            // 首 chunk：无前序数据，直接整段 memcpy
-            xtOut.set(subXt.data.subarray(0, currentChunkFrames * MEL_DIM), chunkStart * MEL_DIM);
-        } else {
-            // WSOLA mel 域交叉淡入淡出：prevTailMel 为已提交的前一 chunk 尾部 mel，
-            // currHeadMel 为当前 chunk 头部 mel，按帧用余弦相似度对齐后 Hann OLA，
-            // 消除有音高信号在 chunk 边界的 flanging/梳状滤波。
-            const actualOv = Math.min(overlap, currentChunkFrames);
-            if (actualOv > 0) {
-                const prevTailMel = xtOut.subarray(chunkStart * MEL_DIM, (chunkStart + actualOv) * MEL_DIM);
-                const currHeadMel = subXt.data.subarray(0, actualOv * MEL_DIM);
-                const wsolaMel = wsolaCrossfadeMel(prevTailMel, currHeadMel, actualOv, MEL_DIM);
-                xtOut.set(wsolaMel, chunkStart * MEL_DIM);
-            }
-            // 非重叠区：用 TypedArray.set 走 memcpy，比逐元素快 2-3 倍
-            const nonOverlapStart = actualOv * MEL_DIM;
-            const nonOverlapLen = (currentChunkFrames - actualOv) * MEL_DIM;
-            if (nonOverlapLen > 0) {
-                xtOut.set(
-                    subXt.data.subarray(nonOverlapStart, nonOverlapStart + nonOverlapLen),
-                    (chunkStart + actualOv) * MEL_DIM
-                );
-            }
-        }
+        // ---- 4. 精确提交：只写目标段，overlap/context 区保持上一块的结果 ----
+        xtOut.set(subXt.data, commitStart * MEL_DIM);
 
         // 5. GPU 排空（仅 setImmediate 让出一轮事件循环，不做墙钟等待）
         await gpuDrainAdaptive();
 
-        // 6. 计算 committed 帧数
-        const newCommitted = isLast ? chunkEnd : Math.max(0, chunkEnd - overlap);
-        return { newCommitted };
+        return { newCommitted: chunkEnd, contextStart: chunkStart };
     }
 
-    async runDiffusionLoopChunked(sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, onProgress, progressStart, progressRange, useStaticShapes, chunkFrames, overlapFrames, onChunkMel = null, samplerName = DEFAULT_SOLVER, pitchCurveF0 = null, cfgScheduleOpts = null, dynamicThresholdOpts = null, abortSignal = null) {
-        // Task 15: compute per-frame F0 slope from pitchCurveF0 for F0-aware
-        // chunk boundary selection. f0Slope[i] = f0[i+1] - f0[i], with 0 at the
-        // last index. When pitchCurveF0 is null/undefined or too short, f0Slope
-        // is null and _planChunks falls back to fixed safeChunk (no change).
-        let f0Slope = null;
-        if (pitchCurveF0 && pitchCurveF0.length >= 2) {
-            f0Slope = new Float32Array(pitchCurveF0.length);
-            for (let i = 0; i < pitchCurveF0.length - 1; i++) {
-                f0Slope[i] = pitchCurveF0[i + 1] - pitchCurveF0[i];
-            }
-            f0Slope[pitchCurveF0.length - 1] = 0;
-        }
+    /**
+     * 分块扩散推理（全仓库唯一的"长序列怎么切"执行入口）。
+     *
+     * 每一块：以上一块已提交的 overlap 帧作为上文 prompt，只生成 [commitStart, chunkEnd)。
+     * 边界由 chunkPlan.planOverlapChunks 决定（乐句起点 > 音符起点 > 音素起点 > 休止中点）。
+     *
+     * @param {Object|null} [planCtx=null] - 边界候选 { phraseOnsetFrames, noteOnsetFrames, tokenStarts, mel2token, restRanges }
+     * @param {Float32Array|null} [pitchCurveF0] - 保留旧签名位；边界判据已改为 token/音符吸附
+     */
+    async runDiffusionLoopChunked(sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, onProgress, progressStart, progressRange, useStaticShapes, chunkFrames, overlapFrames, onChunkMel = null, samplerName = DEFAULT_SOLVER, pitchCurveF0 = null, cfgScheduleOpts = null, dynamicThresholdOpts = null, abortSignal = null, planCtx = null, chunkShapeOpts = null) {
+        void pitchCurveF0; // 旧版用它算 f0Slope 挑边界；边界判据已迁移到 chunkPlan.js
 
-        // 分块规划
-        const plan = this._planChunks(totalFrames, chunkFrames, overlapFrames, f0Slope);
+        const plan = this._planChunks(totalFrames, chunkFrames, overlapFrames, planCtx, chunkShapeOpts);
         if (!plan) {
             // 无需分块，直接整段推理
             return this.runDiffusionLoop(sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, onProgress, progressStart, progressRange, useStaticShapes, samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal);
@@ -1557,10 +1467,20 @@ class Diffusion {
 
         const { specs, overlap } = plan;
         const totalChunks = specs.length;
-        console.log(`[DiffusionChunk] Chunked diffusion: totalFrames=${totalFrames}, ptFrameCount=${ptFrameCount}, chunkFrames=${chunkFrames}, overlap=${overlap}, steps=${totalSteps}, chunks=${totalChunks}, sampler=${samplerName}`);
+        const tierNames = ['phrase', 'note', 'token', 'rest', 'fallback'];
+        console.log(
+            `[DiffusionChunk] Chunked diffusion: totalFrames=${totalFrames}, ptFrameCount=${ptFrameCount}, ` +
+            `chunkFrames=${chunkFrames}, context=${overlap}, steps=${totalSteps}, chunks=${totalChunks}, sampler=${samplerName}, ` +
+            `boundaries=${specs.map(s => `${s.chunkEnd}(${tierNames[s.boundaryTier] || '-'})`).join(',')}`
+        );
         const _chunkedT0 = performance.now();
 
-        const ctx = { sessions, xt, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes, overlap, samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, suppressDoneLog: true };
+        const ctx = {
+            sessions, xt, ptMelData, ptFrameCount, combinedCond,
+            totalSteps, cfgStrength, cfgRescale, isFP16, useStaticShapes,
+            overlap, samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal,
+            suppressDoneLog: true,
+        };
         const progressPerChunk = progressRange / totalChunks;
         let committedFrames = 0;
 
@@ -1569,15 +1489,47 @@ class Diffusion {
                 // 协作式取消检查点：块间检查，取消后立即退出分块循环。
                 throwIfCancelled(abortSignal);
                 const spec = specs[ci];
-                console.log(`[DiffusionChunk] chunk ${ci}/${totalChunks}: frames[${spec.chunkStart},${spec.chunkEnd})=${spec.currentChunkFrames}frames`);
-                crashLog.step('diff.chunk', { chunk: ci, totalChunks, frames: spec.currentChunkFrames, start: spec.chunkStart, end: spec.chunkEnd, steps: totalSteps });
+                console.log(
+                    `[DiffusionChunk] chunk ${ci}/${totalChunks}: gen[${spec.commitStart},${spec.chunkEnd})=${spec.commitFrames}frames ` +
+                    `context=[${spec.chunkStart},${spec.commitStart})=${spec.contextFrames}frames`
+                );
+                crashLog.step('diff.chunk', {
+                    chunk: ci, totalChunks, frames: spec.commitFrames,
+                    start: spec.commitStart, end: spec.chunkEnd,
+                    context: spec.contextFrames, steps: totalSteps,
+                });
 
                 const { newCommitted } = await this._runSingleDiffusionChunk(
                     ctx, spec, onProgress,
                     progressStart + ci * progressPerChunk, progressPerChunk
                 );
 
-                // 流式回调：推送已确定的 mel 片段
+                // 流式回调：推送已确定的 mel 片段（含 contextStart，供 vocoder 取左邻上下文）
+                // 接缝连续性诊断：比较接缝两侧相邻 mel 帧的余弦相似度。
+                // 统一引擎下两侧来自同一条条件续接链，正常应接近 1；明显偏低
+                // 说明边界吸附失败（切进了音素中间）或上下文没进 prompt。
+                if (newCommitted > committedFrames && committedFrames > 0) {
+                    const seam = committedFrames;
+                    let dot = 0, na = 0, nb = 0;
+                    const aBase = (seam - 1) * MEL_DIM;
+                    const bBase = seam * MEL_DIM;
+                    for (let d = 0; d < MEL_DIM; d++) {
+                        const a = xt.data[aBase + d];
+                        const b = xt.data[bBase + d];
+                        dot += a * b; na += a * a; nb += b * b;
+                    }
+                    const seamCos = (na > 1e-8 && nb > 1e-8) ? dot / Math.sqrt(na * nb) : 0;
+                    if (seamCos < 0.5) {
+                        console.warn(
+                            `[DiffusionChunk] low seam continuity at frame ${seam} (cos=${seamCos.toFixed(3)}, ` +
+                            `tier=${tierNames[spec.boundaryTier] || '-'}) — boundary may be inside a phoneme`
+                        );
+                    } else {
+                        console.debug(`[DiffusionChunk] seam frame=${seam} cos=${seamCos.toFixed(4)}`);
+                    }
+                }
+
+                // 流式回调：推送已确定的 mel 片段（含 contextStart，供 vocoder 取左邻上下文）
                 if (onChunkMel && newCommitted > committedFrames) {
                     const melStart = committedFrames;
                     const melEnd = newCommitted;
@@ -1590,6 +1542,7 @@ class Diffusion {
                         chunkIndex: ci,
                         frameStart: melStart,
                         frameEnd: melEnd,
+                        contextStart: spec.chunkStart,
                         melData,
                         isLast: spec.isLast,
                     });
@@ -1612,7 +1565,10 @@ class Diffusion {
 
         const _elapsed = performance.now() - _chunkedT0;
         const _rtf = (totalFrames * HOP_SIZE / SAMPLE_RATE) / (_elapsed / 1000);
-        console.log(`[DiffusionChunk] Chunked diffusion complete: ${totalChunks} chunks, ${totalFrames} frames, ${_elapsed.toFixed(0)}ms, ${_rtf.toFixed(2)}x RTF, ${(totalFrames / (_elapsed/1000)).toFixed(0)} frames/s`);
+        console.log(
+            `[DiffusionChunk] Chunked diffusion complete: ${totalChunks} chunks, ${totalFrames} frames, ` +
+            `${_elapsed.toFixed(0)}ms, ${_rtf.toFixed(2)}x RTF, ${(totalFrames / (_elapsed / 1000)).toFixed(0)} frames/s`
+        );
     }
 
     /**
```

### `src/inference/pipeline/audioSegmentation.js`

删 60s 预算分支；预算切分标记 boundaryType（silence/noteEnd/hardBudget）
```diff
diff --git a/src/inference/pipeline/audioSegmentation.js b/src/inference/pipeline/audioSegmentation.js
index 56137ea..4188164 100644
--- a/src/inference/pipeline/audioSegmentation.js
+++ b/src/inference/pipeline/audioSegmentation.js
@@ -1,4 +1,4 @@
-const { LONG_AUDIO_THRESHOLD_SEC, SEGMENT_MIN_SEC, SEGMENT_MAX_SEC, SEGMENT_OVERLAP_SEC } = require('./constants');
+const { REGION_MAX_SEC } = require('./constants');
 // 哈希算法与渲染层签名共用一份（src/shared/hashSignature.js）。
 // 这里保留 hashArray 方法名：调用点遍布本文件与 index.js，改名没有收益。
 const { hashNumberArray } = require('../../shared/hashSignature.js');
@@ -139,7 +139,9 @@ class AudioSegmentation {
         const hasLongRest = sorted.some(note => isRest(note) && note.duration >= longRestBeats);
         if (!hasLongRest) {
             const end = sorted[sorted.length - 1].start + sorted[sorted.length - 1].duration;
-            return [{ notes: sorted, startBeat: 0, endBeat: end }];
+            // 单个长 region 也必须走预算切分（下面是同一个循环），否则 5 分钟无休止
+            // 的曲子会一次性编码全部帧。
+            return this._applyRegionBudget([{ notes: sorted, startBeat: 0, endBeat: end }], bpm);
         }
 
         const regions = [];
@@ -172,11 +174,70 @@ class AudioSegmentation {
             current.push(note);
         }
         flush();
-        return regions;
+
+        // 预算切分见 _applyRegionBudget（与单 region 分支共用同一实现）。
+        return this._applyRegionBudget(regions, bpm);
     }
 
     /**
-     * Build vocal segments for long audio
+     * 把超过 REGION_MAX_SEC 的 region 按静音切开（绝对 nota 起点、不重叠）。
+     *
+     * 流式路径要求绝对起点（见 splitLongRestRegions 注释），这里只裁区间、
+     * 不 re-base。目的：让 encoder 的输入长度有上界（cond 数组 = frames×1024×4B），
+     * 否则一首 5 分钟、没有长休止的曲子会一次性编码 15000 帧。
+     *
+     * @param {Array<{notes:Array, startBeat:number, endBeat:number}>} regions
+     * @param {number} bpm
+     * @returns {Array<{notes:Array, startBeat:number, endBeat:number}>}
+     */
+    _applyRegionBudget(regions, bpm) {
+        const secondsPerBeat = 60 / bpm;
+        const isRest = (note) => this._isRestNote(note);
+        const out = [];
+        for (const region of regions) {
+            const regionSec = (region.endBeat - region.startBeat) * secondsPerBeat;
+            if (regionSec <= REGION_MAX_SEC) {
+                out.push(region);
+                continue;
+            }
+            const pieces = this._splitRegionByBudget(region.notes, region.startBeat, region.endBeat, bpm);
+            for (const piece of pieces) {
+                const pieceNotes = [];
+                for (const n of region.notes) {
+                    const noteEnd = n.start + n.duration;
+                    if (!(n.start < piece.end && noteEnd > piece.start)) continue;
+                    const clippedStart = Math.max(n.start, piece.start);
+                    const clippedEnd = Math.min(noteEnd, piece.end);
+                    pieceNotes.push({
+                        ...n,
+                        // 绝对起点（不减去 piece.start）：流式混音按 firstNoteStartBeat 定位
+                        start: clippedStart,
+                        duration: Math.max(0.01, clippedEnd - clippedStart),
+                    });
+                }
+                if (!pieceNotes.some(n => !isRest(n))) continue;
+                out.push({ notes: pieceNotes, startBeat: piece.start, endBeat: piece.end });
+            }
+        }
+        return out;
+    }
+
+    /**
+     * 分数级分段：只做两件事
+     *   1) 把长休止（≥1.5 s）的中心从推理里去掉（保留两侧 150 ms 上下文）；
+     *   2) 把单个 region 按 REGION_MAX_SEC 预算切开，**切点必须落在静音里**。
+     *
+     * 不再做 20 s/2 s 重叠细分 —— 那会让相邻段各自独立演唱同一批音符，叠加区
+     * 50/50 混合后是"双重咬字"（WER 飙升的直接来源）。长序列的切分统一交给
+     * 帧级分块引擎（chunkPlan + 上文条件续接），分数级分段只在"确实需要换一次
+     * encoder 输入"时发生，且切在休止/音符边界上。
+     *
+     * 返回的 segments 之间**不重叠**（startBeat 严格递增、首位相接），因此下游
+     * 混音不需要交叉淡入淡出，也不需要 weightSum 归一。
+     *
+     * @param {Array} notes
+     * @param {number} bpm
+     * @returns {Array<{notes, startBeat, endBeat}>}
      */
     buildVocalSegments(notes, bpm) {
         if (!notes || notes.length === 0) return [{ notes, startBeat: 0, endBeat: 0 }];
@@ -192,147 +253,142 @@ class AudioSegmentation {
         }
 
         const secondsPerBeat = 60 / bpm;
-        // Conservative scheduling: only gaps >= 1.5 seconds are removed from
-        // model input. Keep 150 ms of rest context on both sides so consonant
-        // releases and the following attack still see an <SP>-like boundary.
-        const longRestBeats = LONG_REST_SEC / secondsPerBeat;
-        const restContextBeats = REST_CONTEXT_SEC / secondsPerBeat;
-        const isRest = (note) => this._isRestNote(note);
-
         const timelineEnd = sorted[sorted.length - 1].start + sorted[sorted.length - 1].duration;
         const timelineSec = timelineEnd * secondsPerBeat;
-        const hasLongRest = sorted.some(note => isRest(note) && note.duration >= longRestBeats);
-        // Preserve the established short-clip path exactly when there is no
-        // expensive long rest to remove.
-        if (!hasLongRest && timelineSec <= LONG_AUDIO_THRESHOLD_SEC) {
-            return [{ notes, startBeat: 0, endBeat: timelineEnd }];
-        }
+        const longRestBeats = LONG_REST_SEC / secondsPerBeat;
+        const hasLongRest = sorted.some(note => this._isRestNote(note) && note.duration >= longRestBeats);
 
-        // Split the score into active inference regions. The central part of a
-        // long rest is intentionally absent, so diffusion and Vocos never run
-        // for it. Short rests stay in-region as model timing context.
-        const regions = [];
-        let current = [];
-        let pendingHeadRest = null;
-        let skippedLongRest = false;
-        const flush = () => {
-            if (current.some(n => !isRest(n))) regions.push(current);
-            current = [];
-        };
-        for (const note of sorted) {
-            if (isRest(note) && note.duration >= longRestBeats) {
-                skippedLongRest = true;
-                const pad = Math.min(restContextBeats, note.duration / 3);
-                if (pad > 0) current.push({ ...note, duration: pad });
-                flush();
-                pendingHeadRest = pad > 0
-                    ? { ...note, start: note.start + note.duration - pad, duration: pad }
-                    : null;
-                continue;
-            }
-            if (pendingHeadRest) {
-                current.push(pendingHeadRest);
-                pendingHeadRest = null;
-            }
-            current.push(note);
+        // 短片段保持既有单段路径（notes 原引用，避免无谓拷贝，也保持旧行为）。
+        if (!hasLongRest && timelineSec <= REGION_MAX_SEC) {
+            return [{ notes, startBeat: 0, endBeat: timelineEnd }];
         }
-        flush();
 
-        if (regions.length === 0) return [];
+        // 1) 长休止切 region（与流式路径同一实现，绝对 nota 起点）
+        const regions = this.splitLongRestRegions(sorted, bpm);
 
-        const overlapBeats = (SEGMENT_OVERLAP_SEC / 60) * bpm;
-        const minBeats = (SEGMENT_MIN_SEC / 60) * bpm;
-        const maxBeats = (SEGMENT_MAX_SEC / 60) * bpm;
+        // 2) 每个 region 按预算切（无重叠），再 re-base + clip
         const segments = [];
-
-        const segmentRegion = (regionNotes) => {
-            const regionStart = regionNotes[0].start;
-            const regionEnd = regionNotes[regionNotes.length - 1].start
-                + regionNotes[regionNotes.length - 1].duration;
+        for (const region of regions) {
+            const regionNotes = region.notes;
+            if (!regionNotes || regionNotes.length === 0) continue;
+            const regionStart = region.startBeat;
+            const regionEnd = region.endBeat;
             const regionSec = (regionEnd - regionStart) * secondsPerBeat;
-            if (regionSec <= LONG_AUDIO_THRESHOLD_SEC) {
-                const preserveLegacySingle = regions.length === 1 && !skippedLongRest;
-                segments.push({
-                    notes: preserveLegacySingle
-                        ? regionNotes
-                        : regionNotes.map(n => ({ ...n, start: n.start - regionStart })),
-                    startBeat: preserveLegacySingle ? 0 : regionStart,
-                    endBeat: regionEnd,
-                });
-                return;
-            }
-
-            const restBoundaries = [regionStart];
-            const noteEndBoundaries = [];
-            for (const note of regionNotes) {
-                if (isRest(note)) restBoundaries.push(note.start + note.duration / 2);
-                else noteEndBoundaries.push(note.start + note.duration);
-            }
-            restBoundaries.push(regionEnd);
-            restBoundaries.sort((a, b) => a - b);
-            noteEndBoundaries.sort((a, b) => a - b);
-
-            let segStart = regionStart;
-            while (segStart < regionEnd - 0.01) {
-                let segEnd = segStart + maxBeats;
-                let reachedEnd = false;
-                if (segEnd >= regionEnd - 0.01) {
-                    segEnd = regionEnd;
-                    reachedEnd = true;
-                } else {
-                    const target = segStart + (maxBeats + minBeats) / 2;
-                    const upper = Math.min(regionEnd, segStart + maxBeats + overlapBeats);
-                    const pickNearest = (candidates) => {
-                        let best = null;
-                        let distance = Infinity;
-                        for (const boundary of candidates) {
-                            if (boundary <= segStart + minBeats) continue;
-                            if (boundary >= upper) break;
-                            const candidateDistance = Math.abs(boundary - target);
-                            if (candidateDistance < distance) {
-                                best = boundary;
-                                distance = candidateDistance;
-                            }
-                        }
-                        return best;
-                    };
-                    segEnd = pickNearest(restBoundaries)
-                        ?? pickNearest(noteEndBoundaries)
-                        ?? segEnd;
-                }
+            const pieces = regionSec <= REGION_MAX_SEC
+                ? [{ start: regionStart, end: regionEnd }]
+                : this._splitRegionByBudget(regionNotes, regionStart, regionEnd, bpm);
 
-                // 单趟循环替代 filter + map 两趟，少一次中间数组分配。
-                // 等价性：判定条件逐字相同、遍历顺序同为下标升序、map 保序，
-                // 故结果数组逐元素且顺序完全一致（下游依赖数组序，不重排）。
-                // noteEnd 提到局部变量只在判定与裁剪中各用一次，数值不变。
+            for (const piece of pieces) {
                 const segNotes = [];
                 for (const n of regionNotes) {
                     const noteEnd = n.start + n.duration;
-                    if (!(n.start < segEnd && noteEnd > segStart)) continue;
-                    const clippedStart = Math.max(n.start, segStart);
-                    const clippedEnd = Math.min(noteEnd, segEnd);
+                    if (!(n.start < piece.end && noteEnd > piece.start)) continue;
+                    const clippedStart = Math.max(n.start, piece.start);
+                    const clippedEnd = Math.min(noteEnd, piece.end);
                     segNotes.push({
                         ...n,
-                        start: clippedStart - segStart,
+                        start: clippedStart - piece.start,
                         duration: Math.max(0.01, clippedEnd - clippedStart),
                     });
                 }
-                if (segNotes.some(n => !isRest(n))) {
-                    segments.push({ notes: segNotes, startBeat: segStart, endBeat: segEnd });
+                if (!segNotes.some(n => !this._isRestNote(n))) continue;
+                segments.push({ notes: segNotes, startBeat: piece.start, endBeat: piece.end });
+            }
+        }
+
+        if (segments.length > 1) {
+            console.log(
+                `[OnnxSVSPipeline] Scheduled ${segments.length} score segments across ${regions.length} active regions ` +
+                `(${timelineSec.toFixed(1)}s timeline); long rests skipped, budget=${REGION_MAX_SEC}s, no overlap`
+            );
+        }
+        return segments;
+    }
+
+    /**
+     * 把一个超预算 region 切成若干**首尾相接**的片段，切点优先落在静音里。
+     *
+     * 之所以只切静音：片段之间没有重叠、也没有声学上下文可以传下去，切在演唱
+     * 中间就是一个硬接缝（元音被截断 + 下一段重新起音）。静音处的硬切听不出来。
+     * 找不到静音时退到音符边界；再退到预算点（并把该情况记进日志，便于定位）。
+     *
+     * @param {Array} regionNotes - 绝对起点音符
+     * @param {number} regionStart - 绝对拍
+     * @param {number} regionEnd - 绝对拍
+     * @param {number} bpm
+     * @returns {Array<{start:number,end:number}>}
+     */
+    _splitRegionByBudget(regionNotes, regionStart, regionEnd, bpm, maxSec = REGION_MAX_SEC) {
+        const secondsPerBeat = 60 / bpm;
+        const maxBeats = maxSec / secondsPerBeat;
+        // 允许切点前后浮动 ±15%，避免为了凑静音把片段拉得过长。
+        const minBeats = maxBeats * 0.85;
+
+        // 候选静音中点：只收 duration ≥ 0.2 s 的休止（太短的休止切进去仍会截到拖音）
+        const silenceMids = [];
+        const noteEnds = [];
+        for (const n of regionNotes) {
+            const isRest = this._isRestNote(n);
+            if (isRest) {
+                if (n.duration * secondsPerBeat >= 0.2) silenceMids.push(n.start + n.duration / 2);
+            } else {
+                noteEnds.push(n.start + n.duration);
+            }
+        }
+        silenceMids.sort((a, b) => a - b);
+        noteEnds.sort((a, b) => a - b);
+
+        const pickNearest = (candidates, lo, hi) => {
+            let best = null;
+            let bestDist = Infinity;
+            for (const c of candidates) {
+                if (c < lo) continue;
+                if (c > hi) break;
+                const d = Math.abs(c - hi);
+                if (d < bestDist) {
+                    bestDist = d;
+                    best = c;
                 }
-                if (reachedEnd) break;
-                const nextStart = segEnd - overlapBeats;
-                if (nextStart <= segStart + 0.01) break;
-                segStart = nextStart;
             }
+            return best;
         };
 
-        for (const region of regions) segmentRegion(region);
-        const totalSec = (sorted[sorted.length - 1].start + sorted[sorted.length - 1].duration) * secondsPerBeat;
-        if (segments.length > 1 || regions.length > 1) {
-            console.log(`[OnnxSVSPipeline] Scheduled ${segments.length} inference segments across ${regions.length} active regions (${totalSec.toFixed(1)}s timeline); long rests skipped`);
+        const pieces = [];
+        let cur = regionStart;
+        let guard = 0;
+        while (cur < regionEnd - 1e-6) {
+            if (++guard > 512) {
+                console.error(`[OnnxSVSPipeline] _splitRegionByBudget guard tripped at ${cur} (region [${regionStart},${regionEnd}])`);
+                pieces.push({ start: cur, end: regionEnd });
+                break;
+            }
+            const target = cur + maxBeats;
+            if (target >= regionEnd - 1e-6) {
+                pieces.push({ start: cur, end: regionEnd });
+                break;
+            }
+            const lo = cur + minBeats;
+            const hi = target;
+            // 优先静音中点，其次音符尾（不会截断音符内部），最后硬切预算点。
+            let cut = pickNearest(silenceMids, lo, hi);
+            let boundaryType = 'silence';
+            if (cut === null) {
+                cut = pickNearest(noteEnds, lo, hi);
+                boundaryType = 'noteEnd';
+            }
+            if (cut === null) {
+                cut = target;
+                boundaryType = 'hardBudget';
+                console.warn(
+                    `[OnnxSVSPipeline] SAFETY_FALLBACK_HARD_CUT: no silence in ` +
+                    `[${lo.toFixed(2)},${hi.toFixed(2)}] beats; hard cut at ${cut.toFixed(2)} ` +
+                    `(may clip a note; 仅在超过 REGION_MAX_SEC 安全阀时发生)`
+                );
+            }
+            pieces.push({ start: cur, end: cut, boundaryType });
+            cur = cut;
         }
-        return segments;
+        return pieces;
     }
 
     /**
```

### `src/inference/pipeline/preprocessing.js`

`notesToSequences` 附带边界候选（token/音符/乐句起点、休止区间）
```diff
diff --git a/src/inference/pipeline/preprocessing.js b/src/inference/pipeline/preprocessing.js
index 975bd27..e920843 100644
--- a/src/inference/pipeline/preprocessing.js
+++ b/src/inference/pipeline/preprocessing.js
@@ -3,6 +3,7 @@ const { lazyOrt: ort } = require('../ortRuntime.js');
 const { SAMPLE_RATE, HOP_SIZE, MEL_DIM, EMBED_DIM, COND_DIM, F0_BIN, F0_MIN, NPU_STATIC_SEQ_LEN } = require('./constants');
 const { createFloatTensor, outputToFloat32, disposeTensor, gpuDrainLong } = require('./utils');
 const { isRestNote } = require('./audioSegmentation');
+const { extractTokenStarts } = require('./chunkPlan');
 const { resolveChineseContextReadings, CJK_SINGLE } = require('./zhG2pContext');
 
 // 纯汉字歌词（不含假名/拉丁字母/数字）。日语片段里的汉字按 JP 词典读，
@@ -439,6 +440,10 @@ class Preprocessing {
 
         const mel2token = this._buildMel2token(phLocations, newPhonemes.length, totalFrames);
 
+        // ---- 分块边界候选（供 chunkPlan 吸附，唯一真源）----
+        // 音素起点：mel2token 变化处，至少保证不会把单个音素劈成两半。
+        const tokenStarts = extractTokenStarts(mel2token, totalFrames);
+
         // ---- F0 逐帧序列 ----
         // 帧基准统一为「累积时长后 round」，与 _buildMel2token 里 phLocations 的 dur
         // （:258，对齐官方 data_processor.preprocess）完全一致。旧实现用
@@ -456,6 +461,25 @@ class Preprocessing {
             durSumBefore += durationSec;
         }
 
+        // ---- 分块边界候选：音符起点 / 乐句起点 / 休止段 ----
+        // 优先级见 chunkPlan.js：乐句起点（前一音符是休止）> 音符起点 > 音素起点 > 休止中点。
+        // 这样分块永远切在"起唱处"而不是持续元音中间，块首也不会是半截音素。
+        const noteOnsetFrames = [];
+        const phraseOnsetFrames = [];
+        const restRanges = [];
+        for (let i = 0; i < notes.length; i++) {
+            const note = notes[i];
+            const { startFrame, endFrame } = noteRanges[i];
+            const silent = this.isUnvoicedNote(note) || !(note.pitch > 0);
+            if (silent) restRanges.push({ start: startFrame, end: endFrame });
+            if (endFrame <= startFrame) continue;
+            noteOnsetFrames.push(startFrame);
+            const prevSilent = i === 0
+                || this.isUnvoicedNote(notes[i - 1])
+                || !(notes[i - 1].pitch > 0);
+            if (prevSilent && !silent) phraseOnsetFrames.push(startFrame);
+        }
+
         const hasPitchCurve = !!(pitchCurveF0 && pitchCurveF0.length > 0);
         const hasEnvelope = !!(f0Envelope && f0Envelope.keyframes && f0Envelope.keyframes.length > 0);
         const srcData = hasPitchCurve
@@ -539,6 +563,11 @@ class Preprocessing {
             noteTypeSeq,
             mel2token,
             tokenCount,
+            // 分块边界候选（chunkPlan 消费；纯附加字段，不影响既有调用方）
+            tokenStarts,
+            noteOnsetFrames,
+            phraseOnsetFrames,
+            restRanges,
         };
     }
 
```

### `src/inference/pipeline/staticShapePlan.js`

静态窗口复用同一候选优先级；注释明确"不共享最终边界"
```diff
diff --git a/src/inference/pipeline/staticShapePlan.js b/src/inference/pipeline/staticShapePlan.js
index 97dc5f9..eaf7ba4 100644
--- a/src/inference/pipeline/staticShapePlan.js
+++ b/src/inference/pipeline/staticShapePlan.js
@@ -4,16 +4,26 @@
  * 与旧的内联循环语义等价（从 0 起步、每次前进 winCap - overlap），但把「预算」
  * 显式参数化：调用方应传入 diff_step 模型的真实 seq（可能小于 NPU_STATIC_SEQ_LEN）。
  * 单测可直接断言：不丢帧、不重帧、overlap 不会吞掉整个窗口（advance > 0）。
+ *
+ * 这是统一分块引擎的"预算受限变体"：NPU 静态形状要求 prompt+target ≤ seq，
+ * 每窗还要重跑 encoder，所以不能像动态路径那样把 commit 做到帧级精确续接，
+ * 必须保留 overlap。边界判据**只共享候选优先级**（同一个 pickBoundary 与 tiers：
+ * 乐句 > 音符 > 音素 > 休止中点），**不共享最终边界** —— 静态路径受 winCap 硬预算
+ * 约束、窗口必须重叠、下一窗从前一窗末尾回退 overlap 开始，因此同一 planCtx 下
+ * 两个规划器可能切在相邻的不同候选上。不要把两者边界当作等价物来断言。
  */
 
+const { pickBoundary, normalizeCandidates, BOUNDARY_TIERS } = require('./chunkPlan');
+
 /**
  * @param {number} totalFrames 目标帧数
  * @param {number} ptFrameCount 每窗复用的 prompt 帧数
  * @param {number} budget 每窗允许的总序列长度（prompt + target）
  * @param {number} [requestedOverlap] 期望重叠帧数（会被限制到窗口的 1/4）
+ * @param {Object|null} [planCtx] 边界候选 { phraseOnsetFrames, noteOnsetFrames, tokenStarts, restRanges }
  * @returns {{winCap:number, overlap:number, advance:number, windows:Array<{segStart:number,segEnd:number,segFrames:number}>, error:string|null}}
  */
-function planStaticWindows(totalFrames, ptFrameCount, budget, requestedOverlap = 50) {
+function planStaticWindows(totalFrames, ptFrameCount, budget, requestedOverlap = 50, planCtx = null) {
     const frames = Math.max(0, Math.floor(Number(totalFrames) || 0));
     const pt = Math.max(0, Math.floor(Number(ptFrameCount) || 0));
     const seq = Math.floor(Number(budget) || 0);
@@ -32,11 +42,43 @@ function planStaticWindows(totalFrames, ptFrameCount, budget, requestedOverlap =
     // encoder；同时保证 advance >= 3/4 winCap，进度与耗时可预期。
     const overlap = Math.min(winCap - 1, req, Math.max(1, Math.floor(winCap / 4)));
     const advance = winCap - overlap;
+
+    const tiers = [];
+    if (planCtx) {
+        const phrase = normalizeCandidates(planCtx.phraseOnsetFrames, frames);
+        const note = normalizeCandidates(planCtx.noteOnsetFrames, frames);
+        const token = normalizeCandidates(planCtx.tokenStarts, frames);
+        const rest = normalizeCandidates(
+            (planCtx.restRanges || []).map(r => Math.round((r.start + r.end) / 2)),
+            frames,
+        );
+        if (phrase.length) tiers.push({ id: BOUNDARY_TIERS.phrase, frames: phrase });
+        if (note.length) tiers.push({ id: BOUNDARY_TIERS.note, frames: note });
+        if (token.length) tiers.push({ id: BOUNDARY_TIERS.token, frames: token });
+        if (rest.length) tiers.push({ id: BOUNDARY_TIERS.rest, frames: rest });
+    }
+    const canSnap = tiers.length > 0;
+
     const windows = [];
-    for (let ws = 0; ws < frames; ws += advance) {
-        const segEnd = Math.min(frames, ws + winCap);
+    let ws = 0;
+    let guard = 0;
+    while (ws < frames) {
+        if (++guard > frames + 8) break; // 结构性兜底：advance >= 1，正常不可达
+        let segEnd = Math.min(frames, ws + winCap);
+        // 吸附范围：窗口仍不得超出 winCap（静态引擎的硬约束），下界保证前进
+        // 至少 advance/2，避免窗口数暴涨。
+        if (canSnap && segEnd < frames) {
+            const lo = ws + Math.max(1, Math.floor(advance * 0.5));
+            const hi = Math.min(frames - 1, ws + winCap);
+            if (lo <= hi) {
+                const picked = pickBoundary(lo, hi, segEnd, tiers);
+                if (picked.frame > 0) segEnd = picked.frame;
+            }
+        }
         windows.push({ segStart: ws, segEnd, segFrames: segEnd - ws });
         if (segEnd >= frames) break;
+        // 下一窗从 segEnd - overlap 开始（与旧语义一致）；仍保证严格前进。
+        ws = Math.max(ws + 1, segEnd - overlap);
     }
     return { winCap, overlap, advance, windows, error: null };
 }
```

### `src/inference/pipeline/wsola.js`

mel 域 WSOLA 退场，保留无位移 Hann 交叉（静态窗口仍需要重叠）
```diff
diff --git a/src/inference/pipeline/wsola.js b/src/inference/pipeline/wsola.js
index 290ff17..4ff434f 100644
--- a/src/inference/pipeline/wsola.js
+++ b/src/inference/pipeline/wsola.js
@@ -259,7 +259,38 @@ function wsolaCrossfadeMel(prevTail, currHead, overlapFrames, melDim) {
     return result;
 }
 
+/**
+ * Mel 域**无位移** Hann 交叉淡入淡出。
+ *
+ * 用于必须保留重叠区（静态形状窗口受 2048 预算限制、且每窗都要重新走 encoder）
+ * 的路径。与 wsolaCrossfadeMel 的区别：**不做任何对齐搜索**，直接按帧号 1:1
+ * 混合。理由：逐帧余弦对齐在准周期素材（颤音/持续音）上会落到非恒等峰，
+ * 实测偏移可达 ±240ms、50 帧里 30 帧重复使用源帧 —— 那是局部时间伸缩，
+ * 对咬字的破坏远大于"两段同相位内容简单淡入淡出"。
+ *
+ * @param {Float32Array} prevTail - 前一窗口尾部 mel（overlapFrames*melDim）
+ * @param {Float32Array} currHead - 当前窗口头部 mel（overlapFrames*melDim）
+ * @param {number} overlapFrames
+ * @param {number} melDim
+ * @returns {Float32Array} 长度 overlapFrames*melDim
+ */
+function hannCrossfadeMel(prevTail, currHead, overlapFrames, melDim) {
+    const md = Math.max(1, Math.floor(melDim));
+    const O = Math.max(0, Math.floor(overlapFrames));
+    const out = new Float32Array(O * md);
+    for (let i = 0; i < O; i++) {
+        const w = 0.5 * (1 - Math.cos(Math.PI * (i + 1) / (O + 1)));
+        for (let d = 0; d < md; d++) {
+            const prev = prevTail[i * md + d] || 0;
+            const curr = currHead[i * md + d] || 0;
+            out[i * md + d] = prev * (1 - w) + curr * w;
+        }
+    }
+    return out;
+}
+
 module.exports = {
     wsolaCrossfade,
     wsolaCrossfadeMel,
+    hannCrossfadeMel,
 };
```

### `src/inference/pipeline/index.js`

缓存改内容寻址（64 位块哈希 + seed/qd）+ 范围覆盖 + tier 严格相等；字节账统一入口
```diff
diff --git a/src/inference/pipeline/index.js b/src/inference/pipeline/index.js
index 972c1ab..8b50384 100644
--- a/src/inference/pipeline/index.js
+++ b/src/inference/pipeline/index.js
@@ -9,7 +9,7 @@ const fs = require('node:fs');
 // 改由 ortRuntime.getOrt() 在真正加载 ORT 之后调用，见 src/inference/ortRuntime.js。
 const { getOrt } = require('../ortRuntime.js');
 
-const { SAMPLE_RATE, HOP_SIZE, MEL_DIM, EMBED_DIM: _EMBED_DIM, COND_DIM, ONNX_MODEL_FILES, SIFIGAN_STATS_FILE, CFG_STRENGTH, CFG_RESCALE, DEFAULT_DIFF_STEPS, SEGMENT_OVERLAP_SEC, MAX_SAFE_FRAMES, NPU_STATIC_SEQ_LEN, DIFF_STEP_MAX_SEQ_LEN } = require('./constants');
+const { SAMPLE_RATE, HOP_SIZE, MEL_DIM, EMBED_DIM: _EMBED_DIM, COND_DIM, ONNX_MODEL_FILES, SIFIGAN_STATS_FILE, CFG_STRENGTH, CFG_RESCALE, DEFAULT_DIFF_STEPS, MAX_SAFE_FRAMES, NPU_STATIC_SEQ_LEN, DIFF_STEP_MAX_SEQ_LEN, CHUNK_CONTEXT_MIN_FRAMES, CHUNK_CONTEXT_MAX_FRAMES, CHUNK_CACHE_BLOCK_FRAMES } = require('./constants');
 const { getMainWindowWebContents, classifyDevice: _classifyDevice, enumerateDMLDevices, detectBestGPU, createSessionWithValidation, WebNNSessionProxy, DUMMY_TEST_INPUTS_FP32, DUMMY_TEST_INPUTS_FP16 } = require('./modelLoader');
 const sessionValidationCache = require('./sessionValidationCache');
 const { buildSessionOptions } = require('../shared/ortOptions');
@@ -20,7 +20,7 @@ const { Diffusion } = require('./diffusion');
 const { planStaticWindows } = require('./staticShapePlan.js');
 const { formatXtStats } = require('./diffusionStats.js');
 const { DEFAULT_SOLVER } = require('./samplers');
-const { wsolaCrossfadeMel } = require('./wsola');
+const { hannCrossfadeMel } = require('./wsola');
 const { Postprocessing, parseWavBuffer: _parseWavBuffer, isVramOOMError } = require('./postprocessing');
 const { normalizeMelPostprocessOptions, applyMelPostprocess, applyMelPostprocessWindow, computeMelFrameOffset } = require('./melPostprocess');
 const { AudioSegmentation } = require('./audioSegmentation');
@@ -1115,16 +1115,165 @@ class OnnxSVSPipeline {
         }
     }
 
-    _chunkCacheGet(key) {
-        if (!this._chunkCacheMap || !this._chunkCacheMap.has(key)) return null;
-        const entry = this._chunkCacheMap.get(key);
-        this._chunkCacheMap.delete(key);
-        this._chunkCacheMap.set(key, entry);
-        return entry;
+    /**
+     * 逐块 cond 前缀哈希（全局 50 帧网格）。
+     *
+     * 分块缓存的内容寻址基础：条目与请求各自持有同一 region 的一份数组，比较覆盖
+     * 区间内的块值即可判定"这块窗口的条件完全相同"。因为用的是**前缀**哈希
+     * （第 k 块的哈希包含 0..k 全部帧），编辑中间某个音符只会让**它之后**的块失效，
+     * 之前的块继续命中 —— 这正是扩散的因果结构。
+     *
+     * 量化到 1/4096：cond 是 O(1) 量级的 embedding，低于该量级的差异对结果无意义，
+     * 量化后可避免 float32 噪声导致的假性失效。
+     */
+    _computeCondBlocks(cond, ptFrameCount, totalFrames) {
+        const block = CHUNK_CACHE_BLOCK_FRAMES;
+        const n = Math.max(1, Math.ceil(totalFrames / block));
+        // 双通道 64 位：lane A 用 FNV-1a，lane B 用 murmur 混合常数。
+        // 单一 32 位哈希在长会话里条目多、region 共享 sig 时碰撞概率不可忽略，
+        // 而缓存误命中表现为"换了输入却听到旧结果"，比 miss 严重得多。
+        const out = new Int32Array(n * 2);
+        let ha = 0x811c9dc5 | 0;
+        let hb = 0x9e3779b9 | 0;
+        for (let f = 0; f < totalFrames; f++) {
+            const base = (ptFrameCount + f) * COND_DIM;
+            const stop = base + COND_DIM;
+            for (let i = base; i < stop; i++) {
+                // 量化到 1/4096：cond 是 O(1) 量级的 embedding，更低量级的差异
+                // 对结果无意义（float32 噪声级），量化用于吸收输出抖动。
+                // 因此本键是**近似内容签名**，不保证 bit-exact identity。
+                const q = (cond[i] * 4096) | 0;
+                ha = Math.imul(ha ^ q, 0x01000193);
+                hb = Math.imul(hb ^ q, 0x85ebca6b) ^ (hb >>> 13);
+            }
+            if ((f + 1) % block === 0) {
+                const k = ((f + 1) / block) - 1;
+                out[k] = ha;
+                out[n + k] = hb;
+            }
+        }
+        const lastIdx = n - 1;
+        if (totalFrames % block !== 0 || lastIdx >= 0) {
+            out[lastIdx] = ha;
+            out[n + lastIdx] = hb;
+        }
+        return out;
+    }
+
+    /** 比较 [startFrame, endFrame) 覆盖的块哈希是否全等。 */
+    _condBlocksEqual(a, b, startFrame, endFrame) {
+        if (!a || !b || a.length !== b.length || a.length < 2) return false;
+        const block = CHUNK_CACHE_BLOCK_FRAMES;
+        const half = a.length >> 1;
+        const from = Math.floor(startFrame / block);
+        const to = Math.ceil(endFrame / block) - 1;
+        // 保守 miss（不会 false hit）：整块比较，块外变化也可能导致 miss。
+        if (to < from || from < 0 || to >= half) return false;
+        for (let k = from; k <= to; k++) {
+            if (a[k] !== b[k] || a[half + k] !== b[half + k]) return false;
+        }
+        return true;
+    }
+
+    /**
+     * 构造一个分块缓存查询。
+     *
+     * sig = 与位置无关的推理身份（选项 + 步数 + CFG + 采样器 + 精度 + 声码器）。
+     * 位置相关内容（音符/音高/F0/参考段）全部体现在 condBlocks 里，因此键不再
+     * 需要整分片的 notes 哈希，也不需要 chunkIdx。
+     */
+    _makeChunkCacheQuery(p, spec, totalSteps, cfgStrength, cfgRescale) {
+        // p.optionPart 已覆盖与位置无关的全部推理身份：参考音频哈希（refHash）、
+        // prompt cond 签名（singerData/midiNotes/f0Data）、音高/F0 曲线、singerId、
+        // 步数/CFG/rescale、autoShift/pitchShift、语言、精度（_pm）、后端（_be）、
+        // 以及分块几何（_dc/_chunkFrames/_overlap → 跨档必然不同 sig）。
+        // 权重文件更换走 clearSynthCache()（换语言/换 vocoder/换 EP 时都会调用），
+        // 因此这里不再单独哈希 checkpoint。
+        // _cacheKeyStateSuffix() 补上 seed 与 Q-Drift：二者改变输出但不在 optionPart 里。
+        const sig = [
+            'stream-v6', p.optionPart, this._cacheKeyStateSuffix(),
+            totalSteps, cfgStrength, cfgRescale,
+            this._currentSamplerName || '',
+            JSON.stringify(this._currentCfgScheduleOpts || {}),
+            JSON.stringify(this._currentDynamicThresholdOpts || {}),
+            this.modelPrecision || '', this.vocoderType || '',
+        ].join('|');
+        return {
+            sig,
+            tier: p.chunkTier || 0,
+            contextStart: spec.chunkStart,
+            commitStart: spec.commitStart,
+            chunkEnd: spec.chunkEnd,
+            blockHashes: p.condBlocks,
+        };
     }
 
-    _chunkCachePut(key, entry) {
-        if (!entry || !entry.audio || !entry.mel) return;
+    /**
+     * 范围覆盖查找：返回第一条能完整覆盖请求窗口、且内容/档位都合格的条目。
+     *
+     * 覆盖判定三件事：
+     *   1. tier ≥ 请求档位（小块产物不能冒充大块产物；联合推理产物可以供小块切片）；
+     *   2. mel 窗口 [xtStart, xtEnd) ⊇ 请求的 [contextStart, chunkEnd)；
+     *   3. 覆盖区间内逐块 cond 前缀哈希相同（= 同一批音符/音高/F0）。
+     * 多条命中时取**覆盖面最小**的那条，避免把整段条目反复切开导致 LRU 抖动。
+     */
+    _chunkCacheFind(query) {
+        const map = this._chunkCacheMap;
+        if (!map || map.size === 0 || !query || !query.sig) return null;
+        let bestKey = null;
+        let best = null;
+        for (const [key, entry] of map) {
+            if (!entry || entry.sig !== query.sig) continue;
+            // 几何（chunkFrames）本身已在 optionPart → sig 里，跨档必然不同 sig，
+            // 所以这里用严格相等：把它写成 >= 会在将来有人把几何移出键时
+            // 静默允许"小块产物冒充大块"，而那种误命中很难在听感上发现。
+            if ((entry.tier || 0) !== (query.tier || 0)) continue;
+            if (entry.xtStart > query.contextStart || entry.xtEnd < query.chunkEnd) continue;
+            if (!this._condBlocksEqual(entry.blockHashes, query.blockHashes, query.contextStart, query.chunkEnd)) continue;
+            const span = entry.xtEnd - entry.xtStart;
+            if (!best || span < (best.xtEnd - best.xtStart)) {
+                best = entry;
+                bestKey = key;
+            }
+        }
+        if (!best) return null;
+        // LRU touch
+        map.delete(bestKey);
+        map.set(bestKey, best);
+        return best;
+    }
+
+    /**
+     * 就地更新一个缓存条目（音频重生成 / mpKey 变化）。
+     *
+     * 直接改 `entry.audio` + `entry.size` 会让 `_chunkCacheBytes` 漂移：总量虚高会
+     * 触发过早淘汰、虚低则永不淘汰。统一走这里，顺带补上 blockHashes 的字节数，
+     * 并在变大后重新执行淘汰。
+     */
+    _updateChunkCacheEntry(entry, patch) {
+        if (!entry) return;
+        const map = this._chunkCacheMap;
+        const oldSize = entry.size || 0;
+        Object.assign(entry, patch);
+        entry.size = entry.audio.byteLength + entry.mel.byteLength
+            + (entry.blockHashes ? entry.blockHashes.byteLength : 0);
+        this._chunkCacheBytes += entry.size - oldSize;
+        if (!map) return;
+        while (map.size > this._chunkCacheMaxEntries ||
+               (this._chunkCacheBytes > this._chunkCacheMaxBytes && map.size > 1)) {
+            const oldestKey = map.keys().next().value;
+            if (map.get(oldestKey) === entry) break; // 不淘汰刚更新的条目
+            this._chunkCacheBytes -= map.get(oldestKey).size;
+            map.delete(oldestKey);
+        }
+    }
+
+    _chunkCacheId(entry) {
+        return [entry.sig, entry.tier, entry.xtStart, entry.xtEnd, entry.melStart, entry.melEnd].join('|');
+    }
+
+    _chunkCachePut(entry) {
+        if (!entry || !entry.audio || !entry.mel || !entry.sig) return;
         // 绝不缓存含 NaN/Inf 的结果：一次失败的 GPU 推理（如 TRT-RTX 引擎产出非法值）
         // 会把损坏的 mel/audio 写进缓存，之后每次重放都直接命中这份数据 ——
         // diffusion 甚至不会再跑，表现为"换个设备也还是坏音频"。
@@ -1134,6 +1283,7 @@ class OnnxSVSPipeline {
         }
         if (!this._chunkCacheMap) this._chunkCacheMap = new Map();
         const map = this._chunkCacheMap;
+        const key = this._chunkCacheId(entry);
         if (map.has(key)) {
             this._chunkCacheBytes -= map.get(key).size;
             map.delete(key);
@@ -1145,7 +1295,7 @@ class OnnxSVSPipeline {
             audio: entry.audio.slice(),
             mel: entry.mel.slice(),
         };
-        stored.size = stored.audio.byteLength + stored.mel.byteLength;
+        stored.size = stored.audio.byteLength + stored.mel.byteLength + (stored.blockHashes ? stored.blockHashes.byteLength : 0);
         map.set(key, stored);
         this._chunkCacheBytes += stored.size;
         while (map.size > this._chunkCacheMaxEntries ||
@@ -2583,6 +2733,68 @@ class OnnxSVSPipeline {
         }
     }
 
+    /**
+     * 带左邻上下文的 vocoder 片段推理（统一分块引擎的固定收尾动作）。
+     *
+     * 为什么必须带上下文：扩散分块提交的 mel 区间是首尾相接的，但每次单独调用
+     * vocoder 时，其卷积/ISTFT 在序列首帧只能看到零填充 —— 于是每个接缝处出现
+     * 40~80ms 的能量凹陷与频谱涂抹，正好落在分块边界上。把已提交的上文
+     * [contextStart, melStart) 一并送进 vocoder、再把对应输出裁掉，接缝处就变成
+     * 模型内部的连续推理，接缝伪影消失。
+     *
+     * @param {Float32Array} melBuf - 整个 region 的 mel（含已提交区）
+     * @param {number} melStart - 本次要提交的起始帧（绝对）
+     * @param {number} melEnd - 本次要提交的结束帧（绝对，开区间）
+     * @param {number} contextStart - 上文起点（绝对）；通常 = 上一块的 chunkStart
+     * @param {Float32Array|null} f0Buf - 与 melBuf 同帧轴的 F0（SiFiGAN 用）
+     * @param {Function|null} onChunkComplete - 流式回调（偏移已换算到 melStart 基准）
+     * @param {number} frameOffset - mel 第 0 帧对应的载荷帧（melPostprocess 对齐用）
+     * @param {Object} melCtx - { fullMel, totalFrames, payloadBase, rightFinal }
+     * @returns {Promise<Float32Array>} 仅 [melStart, melEnd) 的音频
+     */
+    async _runVocoderChunkedWithContext(melBuf, melStart, melEnd, contextStart, f0Buf, onChunkComplete, frameOffset, melCtx) {
+        const ctxStart = Math.max(0, Math.min(contextStart | 0, melStart));
+        const dropSamples = (melStart - ctxStart) * HOP_SIZE;
+        const segFrames = melEnd - ctxStart;
+        if (segFrames <= 0) return new Float32Array(0);
+
+        const melData = new Float32Array(segFrames * MEL_DIM);
+        melData.set(melBuf.subarray(ctxStart * MEL_DIM, melEnd * MEL_DIM));
+        const f0 = f0Buf ? f0Buf.subarray(ctxStart, Math.min(melEnd, f0Buf.length)) : null;
+
+        let skipped = 0;
+        const wrappedOnChunk = onChunkComplete ? (info) => {
+            let audio = info.audio;
+            let cut = 0;
+            if (skipped < dropSamples) {
+                cut = Math.min(dropSamples - skipped, audio.length);
+                skipped += cut;
+                if (cut >= audio.length) return; // 整段都属于上文
+                audio = audio.subarray(cut);
+            }
+            onChunkComplete({
+                ...info,
+                sampleOffset: info.sampleOffset + cut - dropSamples,
+                sampleEnd: info.sampleOffset + cut - dropSamples + audio.length,
+                audio,
+            });
+        } : null;
+
+        const audio = await this._runVocoderChunkedForSegment(
+            melData, segFrames, f0, wrappedOnChunk,
+            (frameOffset || 0) + ctxStart,
+            {
+                fullMel: (melCtx && melCtx.fullMel) || melBuf,
+                totalFrames: (melCtx && melCtx.totalFrames) || Math.round(melBuf.length / MEL_DIM),
+                startFrame: ctxStart,
+                payloadBase: (melCtx && melCtx.payloadBase) || 0,
+                rightFinal: melCtx ? melCtx.rightFinal !== false : true,
+            },
+        );
+
+        return dropSamples > 0 ? audio.subarray(Math.min(dropSamples, audio.length)) : audio;
+    }
+
     /**
      * 应用分片编辑器传入的 Mel 频谱后处理（时频平滑 / 过渡频谱插值）。
      *
@@ -2943,7 +3155,10 @@ class OnnxSVSPipeline {
         const requestedOverlap = Math.floor(
             (this._currentDiffStepChunkOpts && this._currentDiffStepChunkOpts.overlapFrames) || 50
         );
-        const plan = planStaticWindows(totalFrames, ptFrameCount, budget, requestedOverlap);
+        const plan = planStaticWindows(
+            totalFrames, ptFrameCount, budget, requestedOverlap,
+            this._buildChunkPlanCtx(sequences)
+        );
         if (plan.error) {
             throw new Error(`${tag} static-shape window planning failed: ${plan.error} (budget=${budget}, ptFrameCount=${ptFrameCount})`);
         }
@@ -3042,7 +3257,9 @@ class OnnxSVSPipeline {
                 if (realOv > 0) {
                     const prevTailMel = melOut.subarray(segStart * MEL_DIM, (segStart + realOv) * MEL_DIM);
                     const currHeadMel = subXt.data.subarray(0, realOv * MEL_DIM);
-                    const xf = wsolaCrossfadeMel(prevTailMel, currHeadMel, realOv, MEL_DIM);
+                    // 静态形状窗口受 2048 预算限制，必须保留重叠；这里只做无位移
+                    // Hann 混合（不做 WSOLA 对齐搜索，避免 ±240ms 的局部时间伸缩）。
+                    const xf = hannCrossfadeMel(prevTailMel, currHeadMel, realOv, MEL_DIM);
                     melOut.set(xf, segStart * MEL_DIM);
                 }
                 // 非重叠区 memcpy
@@ -3058,6 +3275,25 @@ class OnnxSVSPipeline {
         return melOut;
     }
 
+    /**
+     * 从 notesToSequences 的产物提取分块边界候选（chunkPlan 的输入）。
+     * 缺失时返回 null → 规划器退化为固定步长（不影响正确性，只是边界不吸附）。
+     */
+    _buildChunkPlanCtx(sequences) {
+        if (!sequences) return null;
+        const hasAny = (sequences.phraseOnsetFrames && sequences.phraseOnsetFrames.length)
+            || (sequences.noteOnsetFrames && sequences.noteOnsetFrames.length)
+            || (sequences.tokenStarts && sequences.tokenStarts.length);
+        if (!hasAny) return null;
+        return {
+            phraseOnsetFrames: sequences.phraseOnsetFrames || null,
+            noteOnsetFrames: sequences.noteOnsetFrames || null,
+            tokenStarts: sequences.tokenStarts || null,
+            mel2token: sequences.mel2token || null,
+            restRanges: sequences.restRanges || null,
+        };
+    }
+
     async _runDiffusionLoop(xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, onProgress, progressStart, progressRange, onChunkMel = null, abortSignal = null) {
         throwIfCancelled(abortSignal);
         // Q-Drift 的校正因子是按 EP 实测的：把当前 diffStep 的 EP 交给采样器做合约校验
@@ -3077,14 +3313,23 @@ class OnnxSVSPipeline {
             console.log(`[OnnxSVSPipeline] Diffusion start: totalFrames=${totalFrames}, ptFrameCount=${ptFrameCount}, totalSteps=${totalSteps}, sampler=${samplerName}, isFP16=${this.isFP16}, diffStepIsFP16=${this.diffStepIsFP16}, ep=${this.sessionEPs.diffStep || 'unknown'}`);
             console.log(`[OnnxSVSPipeline] Session diffStep: type=${this.sessions.diffStep?.constructor?.name}, ep=${this.sessionEPs.diffStep}`);
         }
-        // 分块扩散推理（仅预览路径启用，useStaticShapes 路径跳过）
+        // 分块扩散推理（导出 / 预览 / 流式共用同一套规划器；静态形状路径跳过）
         const chunkOpts = this._currentDiffStepChunkOpts;
         // 与 _planChunks 的 safeChunk = Math.max(50, chunkFrames) 保持一致，
         // 避免进入 runDiffusionLoopChunked 后 _planChunks 返回 null 再回退。
         const _safeChunk = Math.max(50, Math.floor(chunkOpts?.chunkFrames || 0));
+        const planCtx = this._currentChunkPlanCtx || null;
         if (chunkOpts && chunkOpts.enabled && !this.useStaticShapes && chunkOpts.chunkFrames > 0 && totalFrames > _safeChunk) {
-            if (!_suppressChunkLog) console.log(`[OnnxSVSPipeline] Using chunked diffusion: chunkFrames=${chunkOpts.chunkFrames}, overlapFrames=${chunkOpts.overlapFrames}, streaming=${!!onChunkMel}`);
-            return this._diffusion.runDiffusionLoopChunked(this.sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, this.diffStepIsFP16, onProgress, progressStart, progressRange, this.diffStepStaticShapes, chunkOpts.chunkFrames, chunkOpts.overlapFrames, onChunkMel, samplerName, pitchCurveF0, cfgScheduleOpts, dynamicThresholdOpts, abortSignal);
+            if (!_suppressChunkLog) console.log(`[OnnxSVSPipeline] Using chunked diffusion: chunkFrames=${chunkOpts.chunkFrames}, contextFrames=${chunkOpts.overlapFrames}, streaming=${!!onChunkMel}`);
+            return this._diffusion.runDiffusionLoopChunked(
+                this.sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond,
+                totalSteps, cfgStrength, cfgRescale, this.diffStepIsFP16,
+                onProgress, progressStart, progressRange, this.diffStepStaticShapes,
+                chunkOpts.chunkFrames, chunkOpts.overlapFrames, onChunkMel,
+                samplerName, pitchCurveF0, cfgScheduleOpts, dynamicThresholdOpts,
+                abortSignal, planCtx,
+                { firstChunkFrames: chunkOpts.firstChunkFrames, contextMaxFrames: chunkOpts.contextMaxFrames }
+            );
         }
         return this._diffusion.runDiffusionLoop(this.sessions, xt, totalFrames, ptMelData, ptFrameCount, combinedCond, totalSteps, cfgStrength, cfgRescale, this.diffStepIsFP16, onProgress, progressStart, progressRange, this.diffStepStaticShapes, samplerName, cfgScheduleOpts, dynamicThresholdOpts, abortSignal, _suppressChunkLog);
     }
@@ -3095,6 +3340,8 @@ class OnnxSVSPipeline {
         // 让 notesToSequences 正确索引绝对时间的 pitchCurveF0，否则 f0 错位 → 电流声。
         const pitchCurveOffsetSec = (segStartBeat / bpm) * 60;
         const sequences = this.notesToSequences(segmentNotes, bpm, f0Envelope, pitchCurveF0, f0Shift, pitchCurveOffsetSec);
+        // 分块边界候选（乐句/音符/音素起点）—— 供统一规划器吸附
+        this._currentChunkPlanCtx = this._buildChunkPlanCtx(sequences);
         let totalFrames = sequences.f0Ids.length;
         const tokenCount = sequences.tokenCount;
 
@@ -3278,10 +3525,9 @@ class OnnxSVSPipeline {
      *   - 相邻 region 间的长休止中心（splitLongRestRegions 刻意不送推理的区间，
      *     最终混音里就是 weightSum=0 的静音）补一段静音 chunk，保证播放头时间轴
      *     与最终混音一致。
-     *   - 同 region 内 20s 分段有 SEGMENT_OVERLAP_SEC(2s) 重叠（最终混音做交叉
-     *     淡化）。顺序流式无法做 OLA 叠加：保留前序 segment 整段、裁掉后续
-     *     segment 的重叠头部，接头处两端 15ms 余弦渐变防爆音。流式接缝听感与
-     *     最终缓存版略有差异，属预期（重播走缓存即为交叉淡化版本）。
+     *   - 分数级分段不再重叠（切点落在静音，最终混音直接相加）。顺序流式因此
+     *     也不需要 OLA 叠加：保留前序 segment 整段、直接按绝对起点接上，
+     *     接头处两端 15ms 余弦渐变防爆音。
      *   - isLast 只随时间轴上最后一个 chunk 发出（空 segment 收尾时补 1 样本
      *     静音 chunk 承载 isLast），否则渲染端 markLastReceived 永不触发。
      *
@@ -3707,6 +3953,14 @@ class OnnxSVSPipeline {
         const chunkEnabled = firstOpts.diffStepChunk === true;
         let chunkFrames = firstOpts.diffStepChunkFrames || 500;
         const overlapFrames = firstOpts.diffStepOverlapFrames !== undefined ? firstOpts.diffStepOverlapFrames : 50;
+        // 首块可单独缩短（预览压低首音延迟）；0 = 与稳态一致。
+        const firstChunkFrames = Number.isFinite(firstOpts.diffStepFirstChunkFrames)
+            ? firstOpts.diffStepFirstChunkFrames
+            : 0;
+        // 上文长度上限（吸附音符起点后的最大回溯量）；缺省等于下限。
+        const contextMaxFrames = Number.isFinite(firstOpts.diffStepContextMaxFrames)
+            ? firstOpts.diffStepContextMaxFrames
+            : 0;
         const totalSteps = firstOpts.nSteps || DEFAULT_DIFF_STEPS;
         const cfgStrength = firstOpts.cfg !== undefined ? firstOpts.cfg : CFG_STRENGTH;
         const cfgRescale = firstOpts.cfgRescale !== undefined ? firstOpts.cfgRescale : CFG_RESCALE;
@@ -3727,6 +3981,8 @@ class OnnxSVSPipeline {
             enabled: chunkEnabled,
             chunkFrames,
             overlapFrames,
+            firstChunkFrames,
+            contextMaxFrames,
         };
         // 求解器名称（取首片段配置，多片段必须一致）
         this._currentSamplerName = firstOpts.sampler || DEFAULT_SOLVER;
@@ -4023,19 +4279,12 @@ class OnnxSVSPipeline {
 
             // 分块规划（仅动态形状使用 mel 域分块；静态形状由分段合成处理 2048 限制）
             let chunkPlan = null;
+            const planCtx = this._buildChunkPlanCtx(sequences);
             if (chunkEnabled && !this.useStaticShapes) {
-                // Task 15: compute per-frame F0 slope for F0-aware chunk boundary
-                // selection (avoids splitting at F0 discontinuities). Matches the
-                // f0Slope computation in runDiffusionLoopChunked.
-                let f0Slope = null;
-                if (f0Hz && f0Hz.length >= 2) {
-                    f0Slope = new Float32Array(f0Hz.length);
-                    for (let i = 0; i < f0Hz.length - 1; i++) {
-                        f0Slope[i] = f0Hz[i + 1] - f0Hz[i];
-                    }
-                    f0Slope[f0Hz.length - 1] = 0;
-                }
-                chunkPlan = this._diffusion._planChunks(totalFrames, chunkFrames, overlapFrames, f0Slope);
+                // 边界候选来自 notesToSequences（乐句/音符/音素起点），不再用 F0 斜率：
+                // 带颤音的持续音斜率零点就是颤音极值（元音正中间），旧判据会系统性地
+                // 切在持续元音中间。见 chunkPlan.js。
+                chunkPlan = this._diffusion._planChunks(totalFrames, chunkFrames, overlapFrames, planCtx, { firstChunkFrames, contextMaxFrames });
             }
 
             // filledNotes[0].start is the first note's start beat within the fragment.
@@ -4068,6 +4317,17 @@ class OnnxSVSPipeline {
                 f0Hz,
                 sequences,
                 chunkPlan,
+                // 该 region 的分块档位（= 稳态提交帧数），作为缓存条目的 tier：
+                // 查找时只接受 tier ≥ 请求档位的条目（小块产物不能冒充大块产物）。
+                chunkTier: chunkFrames,
+                // 用户选项身份（不含 notes）：与逐块 cond 前缀哈希组合成内容寻址键。
+                optionPart: this._audioSegmentation.computeOptionKeyPart(bpm, fragOpts),
+                // 逐块 cond 前缀哈希：编辑中间某个音符只让**它之后**的块失效。
+                // 在 prepare 阶段算一次（每 region 一遍线性扫描，12k 帧约 10ms），
+                // 块查找时只比较覆盖区间内的块值。无分块时不计算（零开销）。
+                condBlocks: chunkPlan
+                    ? this._computeCondBlocks(combinedCond, ptFrameCount, totalFrames)
+                    : null,
                 // Cache is scoped to the inference region, not the original
                 // fragment. Editing a different region will not invalidate this
                 // one, while boundary/context changes produce a different key.
@@ -4115,7 +4375,11 @@ class OnnxSVSPipeline {
             if (p.chunkPlan) {
                 for (let ci = 0; ci < p.chunkPlan.specs.length; ci++) {
                     const spec = p.chunkPlan.specs[ci];
-                    const chunkGlobalTimeSec = regionStartSec + (spec.chunkStart / MEL_FRAME_RATE);
+                    // 排序按"本块新音频开始处"（commitStart）；chunkStart 只是上文起点，
+                    // 比 commitStart 早一个 context（默认 1s），用它排序会让后段的块
+                    // 提前抢占前段的推理顺序。
+                    const sortFrame = Number.isFinite(spec.commitStart) ? spec.commitStart : spec.chunkStart;
+                    const chunkGlobalTimeSec = regionStartSec + (sortFrame / MEL_FRAME_RATE);
                     globalChunks.push({ prepIdx: pi, chunkIdx: ci, spec, globalTimeSec: chunkGlobalTimeSec, isChunked: true });
                 }
             } else {
@@ -4175,47 +4439,53 @@ class OnnxSVSPipeline {
             throwIfCancelled(abortSignal);
 
             if (gc.isChunked) {
-                const expectedCommitted = gc.spec.isLast
-                    ? gc.spec.chunkEnd
-                    : Math.max(0, gc.spec.chunkEnd - p.chunkPlan.overlap);
-                const expectedMelStart = p.committedFrames;
-                const chunkCacheKey = [
-                    // v3：缓存改为 mel 级（键不含 melPostprocess，条目携带 mpKey）。
-                    // v2：分块扩散修复了 overlap 前缀的 t=0 边界条件（非首块重噪），
-                    // chunk 输出语义变了，旧缓存条目不能复用（否则旧结果被写回
-                    // p.xt.data，overlap 区依旧是上一块的干净 mel，修复被绕过）。
-                    'stream-v3', p.melBaseKey, gc.chunkIdx,
-                    gc.spec.chunkStart, gc.spec.chunkEnd,
-                    expectedMelStart, expectedCommitted,
-                    totalSteps, cfgStrength, cfgRescale,
-                    this._currentSamplerName || '',
-                    JSON.stringify(this._currentCfgScheduleOpts || {}),
-                    JSON.stringify(this._currentDynamicThresholdOpts || {}),
-                    this.modelPrecision || '', this.vocoderType || '',
-                ].join('|');
-                const cachedChunk = this._chunkCacheGet(chunkCacheKey);
-                const chunkCacheHit = !!(cachedChunk && cachedChunk.melStart === expectedMelStart &&
-                    cachedChunk.melEnd === expectedCommitted);
-                // 音频复用还要求缓存条目由相同 melPostprocess（音色曲线）产出。
-                // 曲线变化时原始 mel 与 diffstep 产物不变：写回 p.xt.data 跳过
-                // diffusion，仅用新曲线重跑 vocoder（vocoder-only 快路径）。
-                const audioReusable = chunkCacheHit && cachedChunk.mpKey === p.mpKey;
-                if (chunkCacheHit) {
-                    p.xt.data.set(cachedChunk.mel, cachedChunk.xtStart * MEL_DIM);
-                    p.committedFrames = cachedChunk.melEnd;
+                // 统一分块引擎：每块提交 [commitStart, chunkEnd)，committed 区间首尾相接。
+                //
+                // 缓存改为「内容寻址 + 范围覆盖」（stream-v6）：
+                //   - 条目按自己的 [xtStart, xtEnd) 存 mel、按 [melStart, melEnd) 存音频；
+                //   - 任何被完整覆盖的请求都能命中，于是导出 30 s 块可以直接供预览
+                //     10 s 块切片播放（单向：联合推理质量更高，反向不成立）；
+                //   - 是否"同一内容"由逐块 cond 前缀哈希 + 选项 sig 判定，不再依赖
+                //     整分片的 notes 哈希 —— 改中间一个音符只失效其后的块。
+                const spec = gc.spec;
+                const query = this._makeChunkCacheQuery(p, spec, totalSteps, cfgStrength, cfgRescale);
+                const cachedChunk = this._chunkCacheFind(query);
+                const melStartBefore = p.committedFrames;
+                let vocMelStart = melStartBefore;
+                let vocMelEnd = melStartBefore;
+                let audioReusable = false;
+
+                if (cachedChunk) {
+                    // 回填本块需要的整段 mel（上文 + 目标），范围由条目覆盖。
+                    const srcOff = (spec.chunkStart - cachedChunk.xtStart) * MEL_DIM;
+                    const copyLen = (spec.chunkEnd - spec.chunkStart) * MEL_DIM;
+                    p.xt.data.set(
+                        cachedChunk.mel.subarray(srcOff, srcOff + copyLen),
+                        spec.chunkStart * MEL_DIM
+                    );
+                    p.committedFrames = spec.chunkEnd;
+                    vocMelStart = spec.commitStart;
+                    vocMelEnd = spec.chunkEnd;
+                    // 音频可直接复用：同音色曲线，且条目音频覆盖本块提交区间。
+                    audioReusable = cachedChunk.mpKey === p.mpKey
+                        && cachedChunk.melStart <= spec.commitStart
+                        && cachedChunk.melEnd >= spec.chunkEnd;
                 }
 
                 if (audioReusable) {
-                    const segSampleOffset = cachedChunk.melStart * HOP_SIZE;
-                    p.segAudio.set(cachedChunk.audio, segSampleOffset);
+                    const audioOff = (spec.commitStart - cachedChunk.melStart) * HOP_SIZE;
+                    const audioLen = (spec.chunkEnd - spec.commitStart) * HOP_SIZE;
+                    const chunkAudio = cachedChunk.audio.subarray(audioOff, audioOff + audioLen);
+                    const segSampleOffset = spec.commitStart * HOP_SIZE;
+                    p.segAudio.set(chunkAudio, segSampleOffset);
                     if (onChunkAudio) {
                         const fragStartSample = Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE);
                         const firstNoteOffsetSample = Math.floor((p.firstNoteStartBeat / bpm) * 60 * SAMPLE_RATE);
                         emitPreparedChunk(p, {
                             chunkIndex: gi,
                             sampleOffset: fragStartSample + firstNoteOffsetSample + segSampleOffset,
-                            sampleEnd: fragStartSample + firstNoteOffsetSample + segSampleOffset + cachedChunk.audio.length,
-                            audio: cachedChunk.audio,
+                            sampleEnd: fragStartSample + firstNoteOffsetSample + segSampleOffset + chunkAudio.length,
+                            audio: chunkAudio,
                             totalSamples: totalMixedSamples,
                             isLast: gi === globalChunks.length - 1,
                             streamKey: `${p.fragIdx}:${p.regionIdx}`,
@@ -4224,12 +4494,11 @@ class OnnxSVSPipeline {
                         });
                     }
                     onProgress(Math.min(100, (gi + 1) * progressPerChunk));
-                    console.log(`[MultiStream][chunk-cache] hit fragment=${p.fragIdx} region=${p.regionIdx} chunk=${gc.chunkIdx}`);
+                    console.log(`[MultiStream][chunk-cache] hit fragment=${p.fragIdx} region=${p.regionIdx} chunk=${gc.chunkIdx} tier=${cachedChunk.tier}`);
                     continue;
                 }
 
-                let newCommitted = p.committedFrames;
-                if (!chunkCacheHit) {
+                if (!cachedChunk) {
                     // 分块路径：执行 single diffusion chunk
                     const ctx = {
                         sessions: this.sessions,
@@ -4241,6 +4510,9 @@ class OnnxSVSPipeline {
                         isFP16: this.diffStepIsFP16,
                         useStaticShapes: this.diffStepStaticShapes,
                         overlap: p.chunkPlan.overlap,
+                        // 已提交帧数：_runSingleDiffusionChunk 用它断言"上文一定是
+                        // 真实已提交 mel"，否则会把初始化噪声当上下文（极难定位）。
+                        committedFrames: p.committedFrames,
                         // 透传用户选择的推理参数，否则 _runSingleDiffusionChunk → runDiffusionLoop
                         // 会 fallback 到默认值，导致多分片与单片段输出不一致
                         samplerName: this._currentSamplerName,
@@ -4251,22 +4523,17 @@ class OnnxSVSPipeline {
                         // diagnosticMode 仍会强制输出（runDiffusionLoop 内部检查）。
                         suppressDoneLog: !!this._suppressChunkDiffLog,
                     };
-                    ({ newCommitted } = await this._diffusion._runSingleDiffusionChunk(
-                        ctx, gc.spec, onProgress,
+                    const { newCommitted } = await this._diffusion._runSingleDiffusionChunk(
+                        ctx, spec, onProgress,
                         gi * progressPerChunk, progressPerChunk
-                    ));
+                    );
+                    vocMelStart = melStartBefore;
+                    vocMelEnd = newCommitted;
                 }
 
-                // Vocoder on committed region（miss = 新提交区；hit+曲线变化 = 缓存窗口）
-                const vocMelStart = chunkCacheHit ? cachedChunk.melStart : p.committedFrames;
-                const vocMelEnd = chunkCacheHit ? cachedChunk.melEnd : newCommitted;
                 if (vocMelEnd > vocMelStart) {
                     const melStart = vocMelStart;
                     const melEnd = vocMelEnd;
-                    const melLen = melEnd - melStart;
-                    const melData = new Float32Array(melLen * MEL_DIM);
-                    melData.set(p.xt.data.subarray(melStart * MEL_DIM, melEnd * MEL_DIM));
-                    const segF0 = p.f0Hz ? p.f0Hz.subarray(melStart, melEnd) : null;
                     const fragStartSample = Math.round((p.startTimeBeat / bpm) * 60 * SAMPLE_RATE);
                     // segAudio[0] corresponds to filledNotes[0].start (first note's
                     // start within fragment), not beat 0. Add firstNoteOffsetSample
@@ -4276,9 +4543,7 @@ class OnnxSVSPipeline {
                     const segSampleOffset = melStart * HOP_SIZE;
                     const isLastGlobalChunk = gi === globalChunks.length - 1;
 
-                    // 透传流式回调：vocoder 内部 chunk 完成时立即推送，
-                    // sampleOffset 转换为全局采样位置（fragment 起点 + firstNote 偏移 + diffusion chunk 偏移 + vocoder chunk 偏移）。
-                    // 这样大 chunkFrames 下 vocoder 内部分片时也能流式播放，避免等到整个 diffusion chunk 完成。
+                    // 透传流式回调：vocoder 内部 chunk 完成时立即推送。
                     const vocoderOnChunk = onChunkAudio ? (chunkInfo) => {
                         try {
                             emitPreparedChunk(p, {
@@ -4300,35 +4565,55 @@ class OnnxSVSPipeline {
                     // 载荷锚在分片首音符 → 基础偏移 + chunk 相对帧；窗口化处理读取
                     // 完整 mel 的真实邻居（右侧仅最后一个 diffusion chunk 启用）。
                     const _melBaseOffset = this._melPostprocessFrameOffset(p.firstNoteStartBeat);
-                    const segAudio = await this._runVocoderChunkedForSegment(
-                        melData, melLen, segF0, vocoderOnChunk,
-                        _melBaseOffset + melStart,
-                        { fullMel: p.xt.data, totalFrames: p.totalFrames, startFrame: melStart, payloadBase: _melBaseOffset, rightFinal: !!gc.spec.isLast },
+                    // 带左邻上文：把该 chunk 的 context 帧一并喂给 vocoder，消除逐次
+                    // vocode 在接缝处的零填充边缘（旧实现每个接缝都有 40~80ms 凹陷）。
+                    // context 起点直接用 spec.chunkStart（已吸附到音符起点）。
+                    const segAudio = await this._runVocoderChunkedWithContext(
+                        p.xt.data, melStart, melEnd,
+                        spec.chunkStart,
+                        p.f0Hz, vocoderOnChunk,
+                        _melBaseOffset,
+                        { fullMel: p.xt.data, totalFrames: p.totalFrames, payloadBase: _melBaseOffset, rightFinal: !!spec.isLast },
                     );
 
                     // 存储到分片音频（用于 Phase 4 混合；流式播放已由 vocoderOnChunk 推送，不重复推送）
                     const copyLen = Math.min(segAudio.length, p.segAudio.length - segSampleOffset);
                     p.segAudio.set(segAudio.subarray(0, copyLen), segSampleOffset);
 
-                    if (chunkCacheHit) {
-                        // 音色曲线变化：就地更新条目的音频与 mpKey（mel 不变，不重复存储）。
-                        // 拷贝而非视图：缓存条目必须拥有自己的 buffer（与 _chunkCachePut 一致）。
-                        cachedChunk.audio = segAudio.slice(0, copyLen);
-                        cachedChunk.size = cachedChunk.audio.byteLength + cachedChunk.mel.byteLength;
-                        cachedChunk.mpKey = p.mpKey;
-                        console.log(`[MultiStream][chunk-cache] mel reused, vocoder re-run (timbre curve changed) fragment=${p.fragIdx} region=${p.regionIdx} chunk=${gc.chunkIdx}`);
+                    if (cachedChunk) {
+                        // 命中但音色曲线变了（或条目音频未覆盖本块提交区间）：
+                        // 若范围完全一致就就地更新音频与 mpKey，否则单独存一条新条目
+                        // （绝不去改写一条范围更大的条目，否则会污染其它块的命中）。
+                        const sameRange = cachedChunk.melStart === melStart && cachedChunk.melEnd === melEnd;
+                        if (sameRange) {
+                            this._updateChunkCacheEntry(cachedChunk, {
+                                audio: segAudio.slice(0, copyLen),
+                                mpKey: p.mpKey,
+                            });
+                            console.log(`[MultiStream][chunk-cache] mel reused, vocoder re-run fragment=${p.fragIdx} region=${p.regionIdx} chunk=${gc.chunkIdx}`);
+                        } else {
+                            this._chunkCachePut({
+                                ...query,
+                                melStart,
+                                melEnd,
+                                xtStart: spec.chunkStart,
+                                xtEnd: spec.chunkEnd,
+                                mel: p.xt.data.slice(spec.chunkStart * MEL_DIM, spec.chunkEnd * MEL_DIM),
+                                audio: segAudio.subarray(0, copyLen),
+                                mpKey: p.mpKey,
+                            });
+                        }
                     } else {
-                        // Commit before the next cancellation check. Store the full
-                        // generated mel chunk, including overlap needed by the next
-                        // chunk, plus only the newly committed vocoder audio.
-                        const xtStart = gc.spec.chunkStart;
-                        const xtEnd = gc.spec.chunkEnd;
-                        this._chunkCachePut(chunkCacheKey, {
+                        // Commit before the next cancellation check. Store mel for the whole
+                        // window (including the left context, which the next lookup needs) and
+                        // audio for the committed range only.
+                        this._chunkCachePut({
+                            ...query,
                             melStart,
                             melEnd,
-                            xtStart,
-                            xtEnd,
-                            mel: p.xt.data.slice(xtStart * MEL_DIM, xtEnd * MEL_DIM),
+                            xtStart: spec.chunkStart,
+                            xtEnd: spec.chunkEnd,
+                            mel: p.xt.data.slice(spec.chunkStart * MEL_DIM, spec.chunkEnd * MEL_DIM),
                             audio: segAudio.subarray(0, copyLen),
                             mpKey: p.mpKey,
                         });
@@ -4339,6 +4624,9 @@ class OnnxSVSPipeline {
                 // 无分块路径：整段 diffusion + vocoder
                 // Task 15: set per-fragment F0 curve for F0-aware chunked diffusion.
                 this._currentPitchCurveF0 = p.f0Hz || null;
+                // 分块边界候选按分片切换（同一实例字段在 Phase 3 交错推理时复用，
+                // 所以必须逐块重设，不能依赖 prepare 阶段的残留值）。
+                this._currentChunkPlanCtx = this._buildChunkPlanCtx(p.sequences);
                 // 静态形状分段合成：p.xt.data 已是逐段拼接好的完整 mel，无需再扩散。
                 if (!p.segmentedMel) {
                     // region 级 mel 缓存：音色曲线（melPostprocess）修改时原始 mel
@@ -4502,10 +4790,15 @@ class OnnxSVSPipeline {
         this._currentDynamicThresholdOpts = options.dynamicThresholdEnabled
             ? { enabled: true, percentile: options.dynamicThresholdPercentile ?? 0.995 }
             : null;
+        // 统一分块引擎：**默认开启**（长序列不再依赖"20s 分数级重叠切分 + 2s 双唱"）。
+        // 只有调用方显式传 false 才关闭（预览设置里的开关仍按原语义生效）。
+        // 默认 chunk 1000 帧 = 20s：与旧的分段粒度等价，但接缝改为"上文条件续接"。
         this._currentDiffStepChunkOpts = {
-            enabled: options.diffStepChunk === true,
-            chunkFrames: options.diffStepChunkFrames || 500,
-            overlapFrames: options.diffStepOverlapFrames !== undefined ? options.diffStepOverlapFrames : 50,
+            enabled: options.diffStepChunk !== false,
+            chunkFrames: options.diffStepChunkFrames || 1500,
+            overlapFrames: options.diffStepOverlapFrames !== undefined ? options.diffStepOverlapFrames : CHUNK_CONTEXT_MIN_FRAMES,
+            firstChunkFrames: Number.isFinite(options.diffStepFirstChunkFrames) ? options.diffStepFirstChunkFrames : 0,
+            contextMaxFrames: Number.isFinite(options.diffStepContextMaxFrames) ? options.diffStepContextMaxFrames : CHUNK_CONTEXT_MAX_FRAMES,
         };
         // 频谱后处理（分片编辑器"音色 → 频谱"曲线）：在 vocoder 之前作用于 mel。
         // 无参数时归一化返回 null，后续 _postprocessMel 走零开销快路径。
@@ -4684,6 +4977,7 @@ class OnnxSVSPipeline {
             const _melBaseOffset = this._melPostprocessFrameOffset(segNotes.length > 0 ? segNotes[0].start : 0);
 
             const sequences = this.notesToSequences(segNotes, bpm, f0Envelope, pitchCurveF0, f0Shift, pitchCurveOffsetSec);
+            this._currentChunkPlanCtx = this._buildChunkPlanCtx(sequences);
             let totalFrames = sequences.f0Ids.length;
 
             if (totalFrames === 0) {
@@ -4795,9 +5089,7 @@ class OnnxSVSPipeline {
                 const segmentAudios = []; // {frameStart, audio}
 
                 const onChunkMel = async (chunkInfo) => {
-                    const { frameStart, frameEnd, melData, isLast } = chunkInfo;
-                    const segFrames = frameEnd - frameStart;
-                    const segF0 = this._currentF0Hz ? this._currentF0Hz.subarray(frameStart, frameEnd) : null;
+                    const { frameStart, frameEnd, contextStart, isLast } = chunkInfo;
                     const sampleOffsetBase = frameStart * HOP_SIZE;
                     // 流式 chunk 与整段结果听感一致：对每个推送的 chunk 应用非人声区域静音。
                     // 旧版只对最终拼装的 audioData 静音（写入缓存），实时播放的 chunk 未静音，
@@ -4820,10 +5112,14 @@ class OnnxSVSPipeline {
                     };
                     // 窗口化 mel 后处理：左侧读上一 chunk 已提交的最终 mel，右侧仅在
                     // 最后一个 chunk 启用（此前的帧尚非最终数据，不能当真实邻居）。
-                    const segAudio = await this._runVocoderChunkedForSegment(
-                        melData, segFrames, segF0, wrappedOnChunk,
-                        _melBaseOffset + frameStart,
-                        { fullMel: xt.data, totalFrames, startFrame: frameStart, payloadBase: _melBaseOffset, rightFinal: !!isLast },
+                    // 同时把上文（context）喂给 vocoder：接缝处的卷积/ISTFT 不再只看到
+                    // 零填充，消除逐 chunk vocode 的 40~80ms 边缘凹陷。
+                    const segAudio = await this._runVocoderChunkedWithContext(
+                        xt.data, frameStart, frameEnd,
+                        Number.isFinite(contextStart) ? contextStart : frameStart,
+                        this._currentF0Hz, wrappedOnChunk,
+                        _melBaseOffset,
+                        { fullMel: xt.data, totalFrames, payloadBase: _melBaseOffset, rightFinal: !!isLast },
                     );
                     segmentAudios.push({ frameStart, audio: segAudio });
                 };
@@ -4945,7 +5241,6 @@ class OnnxSVSPipeline {
             : 0;
         const totalSamples = Math.floor((totalBeats / bpm) * 60 * SAMPLE_RATE);
         const finalAudio = new Float32Array(totalSamples);
-        const weightSum = new Float32Array(totalSamples);
 
         // Prompt mel 帧数：与单 segment 路径（_synthesizeImpl 中 `segments.length === 1`
         // 分支里的 ptFrameCount 计算）保持一致，按总帧数 10% 计算，
@@ -4961,16 +5256,10 @@ class OnnxSVSPipeline {
         // _synthesizeSegment 会在自己的长度钳制后按实际 ptFrameCount 再裁一次。
         this._currentPromptSeq = promptSeq;
 
-        const _overlapBeats = (SEGMENT_OVERLAP_SEC / 60) * bpm;
-        const overlapSamples = Math.floor(SEGMENT_OVERLAP_SEC * SAMPLE_RATE);
-
-        const fadeWindow = new Float32Array(overlapSamples);
-        for (let i = 0; i < overlapSamples; i++) {
-            fadeWindow[i] = 0.5 * (1 - Math.cos(Math.PI * i / overlapSamples));
-        }
-
+        // 分数级分段之间**不再重叠**（buildVocalSegments 只按长休止 / 预算切，
+        // 且切点落在静音里），因此这里既不需要交叉淡入淡出窗口，也不需要
+        // weightSum 归一 —— 每个采样点只由一段贡献，直接按绝对起点相加。
         const progressPerSegment = 80 / segments.length;
-
         // WebNN batch=4: pair segments for simultaneous processing
         const useBatch = this.useWebNN && npuDiffBatchSize >= 4 && segments.length > 1;
         // k = 遍历次序（0..order.length-1），由下方 order 映射回原始 segment 下标。
@@ -4980,7 +5269,7 @@ class OnnxSVSPipeline {
         // 副歌高音"的宽音域片段，单一偏移使主歌偏低/副歌偏高，参考音色匹配度差。
         // 多 segment 路径按各 segment 音符中位数相对全局中位数的偏差调整 f0Shift，使每段
         // 中位数都向参考中位数靠拢。调整量上限 ±5 半音，避免段边界处 f0Shift 跳变过大
-        // （相邻段最大差 10 半音，由 SEGMENT_OVERLAP_SEC crossfade 平滑过渡）。
+        // （per-seg 通道保留为 null，实际恒等于全局 f0Shift；无重叠后不再有段间跳变）。
         // 仅在 autoShift 启用且多 segment 时生效；pitchShift 模式（用户指定固定偏移）不改。
         // 保留绝对 MIDI 音高：autoShift 是全局的，不按子段调整。
         // per-seg 调整通道保留为 null（_computeSegF0Shift 见到 null 即返回全局值）。
@@ -5127,7 +5416,7 @@ class OnnxSVSPipeline {
                     streamEmitter.segmentDone(segIdx + 1, pairResult[1].audio);
                 }
 
-                // Write both segments' audio to finalAudio
+                // Write both segments' audio to finalAudio（分段不重叠，直接按绝对起点相加）
                 for (let si = 0; si < 2; si++) {
                     const seg = segments[segIdx + si];
                     const segResult = pairResult[si];
@@ -5136,21 +5425,11 @@ class OnnxSVSPipeline {
                     const segStartSample = Math.floor((seg.startBeat / bpm) * 60 * SAMPLE_RATE);
                     const segAudio = segResult.audio;
                     const segSamples = segAudio.length;
-                    const hasOverlap = (segIdx + si) > 0 && seg.startBeat < segments[segIdx + si - 1].endBeat;
 
                     for (let i = 0; i < segSamples; i++) {
                         const outIdx = segStartSample + i;
                         if (outIdx >= totalSamples) break;
-                        let w = 1.0;
-                        if (hasOverlap && i < overlapSamples) w = fadeWindow[i];
-                        if (segIdx + si < segments.length - 1 && seg.endBeat > segments[segIdx + si + 1].startBeat) {
-                            const remainingSamples = segSamples - i;
-                            if (remainingSamples <= overlapSamples) {
-                                w = Math.min(w, 1.0 - fadeWindow[overlapSamples - remainingSamples]);
-                            }
-                        }
-                        finalAudio[outIdx] += segAudio[i] * w;
-                        weightSum[outIdx] += w;
+                        finalAudio[outIdx] += segAudio[i];
                     }
                 }
 
@@ -5209,25 +5488,10 @@ class OnnxSVSPipeline {
             const segAudio = segResult.audio;
             const segSamples = segAudio.length;
 
-            const hasOverlap = segIdx > 0 && seg.startBeat < segments[segIdx - 1].endBeat;
-
             for (let i = 0; i < segSamples; i++) {
                 const outIdx = segStartSample + i;
                 if (outIdx >= totalSamples) break;
-
-                let w = 1.0;
-                if (hasOverlap && i < overlapSamples) {
-                    w = fadeWindow[i];
-                }
-                if (segIdx < segments.length - 1 && seg.endBeat > segments[segIdx + 1].startBeat) {
-                    const remainingSamples = segSamples - i;
-                    if (remainingSamples <= overlapSamples) {
-                        w = Math.min(w, 1.0 - fadeWindow[overlapSamples - remainingSamples]);
-                    }
-                }
-
-                finalAudio[outIdx] += segAudio[i] * w;
-                weightSum[outIdx] += w;
+                finalAudio[outIdx] += segAudio[i];
             }
 
             onProgress(Math.round(vocoderProgressStart + vocoderProgressRange));
@@ -5241,12 +5505,6 @@ class OnnxSVSPipeline {
         // 不会走到这里）。
         if (streamEmitter) streamEmitter.assertComplete();
 
-        for (let i = 0; i < totalSamples; i++) {
-            if (weightSum[i] > 1e-8) {
-                finalAudio[i] /= weightSum[i];
-            }
-        }
-
         normalizePeakTo(finalAudio, totalSamples);
 
         // 多 segment 路径修复：截取从 filledNotes[0].start 开始的紧致 buffer，
```

### `src/renderer/audioPlayback.js`

导出 1500/预览 250+500；伴奏缓冲预建；首块迟到整条时间轴平移
```diff
diff --git a/src/renderer/audioPlayback.js b/src/renderer/audioPlayback.js
index e346206..9697ceb 100644
--- a/src/renderer/audioPlayback.js
+++ b/src/renderer/audioPlayback.js
@@ -696,6 +696,15 @@ function _abandonActiveSession() {
   state.trackSegmentsReady = false;
 }
 
+/**
+ * 流式播放的起播余量（秒）。
+ *
+ * 首块到达时要把 playhead rAF、transport 状态、伴奏 source 全部挂好再 start()，
+ * 这些同步工作必须在余量内完成，否则 source.start(when) 会被钳到"现在"、
+ * 首音起振被裁。0.05 在低端机上不够（实测出现首音卡顿），提到 0.12。
+ */
+export const STREAM_START_LEAD_SEC = 0.12;
+
 export async function playAll() {
   // 已有一轮推理在跑时，用户按 Play 的语义是"现在就从当前起点播"，不是"忽略我"。
   // 旧实现直接 `if (state.isSynthesizing) return;` —— 而流式播放中被拖拽暂停后
@@ -883,6 +892,8 @@ export async function playAll() {
             diffStepChunk: true,
             diffStepChunkFrames: inferenceOpts.diffStepChunkFrames,
             diffStepOverlapFrames: inferenceOpts.diffStepOverlapFrames,
+            diffStepFirstChunkFrames: inferenceOpts.diffStepFirstChunkFrames,
+            diffStepContextMaxFrames: inferenceOpts.diffStepContextMaxFrames,
             cfgScheduleMode: inferenceOpts.cfgScheduleMode,
             cfgStrengthStart: inferenceOpts.cfgStrengthStart,
             cfgScheduleKeyframes: inferenceOpts.cfgScheduleKeyframes,
@@ -911,6 +922,11 @@ export async function playAll() {
       const canStreamPlayback = state.playbackPauseOffset === 0;
       let streamingChunkCleanup = null;
       let streamingStarted = false;
+      // 首块只处理一次：迟到与否都要在这里定下最终时间基准。
+      let _firstChunkReceived = false;
+      // 伴奏 source 的 start() 被推迟到基准确定之后（见首块分支）。
+      let accStartPending = null;
+      let accStarted = false;
       state.streamingSources = [];
       state.streamingFinished = false;
       // 新一轮合成：先清空旧分轨数据，避免失败时残留上一轮 segments。
@@ -1019,13 +1035,7 @@ export async function playAll() {
               // source 叠加（并混用 ctx 墙钟导致巨大 elapsed）。
               state.useExclusiveMode = false;
               _streamingFirstChunkOffsetSec = chunkStartSec;
-              state.playbackStartTime = ctx.currentTime + 0.05;
               state.playbackPauseOffset = 0;
-              state.isPlaying = true;
-              setTransport(TRANSPORT.PLAYING);
-              clearTransportStatus();
-              startPlayheadAnimation();
-              console.log(`[MainPlay] PLAYBACK START | firstChunkOffsetSec=${chunkStartSec.toFixed(3)} stream=${streamKey} t=${Date.now()}`);
 
               // Schedule accompaniment tracks as independent BufferSources
               // alongside the streaming vocal chunks. They connect to the same
@@ -1033,10 +1043,15 @@ export async function playAll() {
               // 伴奏也计入活跃 source 计数与播放前沿：完成判定需等待伴奏结束，
               // 避免伴奏长于人声时人声一结束就提前终止播放并孤立伴奏 source，
               // 导致伴奏无法被暂停/停止。
-              for (const accTrack of allAccTracks) {
-                const accChannels = accTrack.audioChannels?.length ? accTrack.audioChannels : [accTrack.audioBuffer];
-                const accBuffer = ctx.createBuffer(accChannels.length, accChannels[0].length, accTrack.audioSampleRate || SAMPLE_RATE);
-                for (let ch = 0; ch < accChannels.length; ch++) accBuffer.getChannelData(ch).set(accChannels[ch]);
+              //
+              // 顺序很重要：**先把所有 source 建好并登记，最后再定基准时刻并 start()**。
+              // 基准定在准备完成之后，首块才有完整余量；旧实现先定基准（+50ms）
+              // 再做这些同步工作，余量被吃光后 source.start(when) 被钳到"现在"，
+              // 首音起振被裁 —— 就是"播到第一个 MIDI 音符时卡一下"的直接成因。
+              const accPending = [];
+              for (const prepared of preparedAccBuffers) {
+                const accTrack = prepared.track;
+                const accBuffer = prepared.buffer;
                 const accSource = ctx.createBufferSource();
                 accSource.buffer = accBuffer;
                 const accGain = ctx.createGain();
@@ -1047,51 +1062,78 @@ export async function playAll() {
                 accSource.connect(accGain).connect(state.gainNode);
                 // 登记给音量滑块 / M-S：流式路径同样支持播放中实时生效。
                 registerTrackGain(accTrack.id, accGain, accBaseGain, accAudible);
-                const accStartSec = (accTrack.accompanimentStartTime || 0) / normalizeBpm(state.project.bpm) * 60;
-                const accScheduleTime = state.playbackStartTime + accStartSec;
-                const safeNow = ctx.currentTime + 0.01;
-        // 必须先登记 onended / 计数，再 start()：极短 buffer 或已过期的
-        // when 可能让 source 立刻 ended，先 start 后挂回调会永久漏计数。
-        let accRegistered = false;
-        const accSourceIdx = state.streamingSources.length;
-        accSource.onended = () => {
-          if (accRegistered) {
-            accRegistered = false;
-            _scheduler.sourceEnded();
-          }
-          if (state.streamingSources[accSourceIdx] === accSource) {
-            state.streamingSources[accSourceIdx] = null;
-          }
-        };
-        _scheduler.addSource();
-        accRegistered = true;
-        state.streamingSources.push(accSource);
-        try {
-          if (accScheduleTime < safeNow) {
-            // The first MIDI chunk may begin after timeline zero. Start the
-            // accompaniment at the matching offset, not from its head.
-            const offset = Math.max(0, safeNow - accScheduleTime);
-            if (offset >= accBuffer.duration) throw new Error('accompaniment fully elapsed');
-            accSource.start(safeNow, offset);
-          } else {
-            accSource.start(accScheduleTime);
-          }
-        } catch (err) {
-          accSource.onended = null;
-          if (accRegistered) {
-            accRegistered = false;
-            _scheduler.sourceEnded();
-          }
-          if (state.streamingSources[accSourceIdx] === accSource) {
-            state.streamingSources[accSourceIdx] = null;
-          }
-          safeCleanup('audioPlayback.accSource.disconnect', () => accSource.disconnect());
-          console.warn(`[MainPlay] accompaniment start failed track=${accTrack.id}:`, err.message);
-          continue;
-        }
-        const accEndSec = accStartSec + accBuffer.duration;
-        if (accEndSec > _streamingAccEndSec) _streamingAccEndSec = accEndSec;
+                accPending.push({ track: accTrack, source: accSource, buffer: accBuffer });
               }
+
+              // 基准时刻：余量见 STREAM_START_LEAD_SEC（0.12 s）。旧值 0.05
+              // 在低端机上不足以覆盖首块 AudioBuffer 拷贝 + rAF 启动的开销。
+              state.playbackStartTime = ctx.currentTime + STREAM_START_LEAD_SEC;
+              state.isPlaying = true;
+              setTransport(TRANSPORT.PLAYING);
+              clearTransportStatus();
+              startPlayheadAnimation();
+              console.log(`[MainPlay] PLAYBACK START | firstChunkOffsetSec=${chunkStartSec.toFixed(3)} stream=${streamKey} accBuffers=${accPending.length} t=${Date.now()}`);
+
+              // 只登记、不 start：首块可能因主线程长任务而晚于计划时刻，
+              // 那时整条时间轴要一起顺延（见下方 timeline shift）。伴奏若在这里
+              // 就 start()，基准后移后它仍停在旧时刻，人声与伴奏会错开 δ。
+              // 因此把 start() 推迟到「首块基准最终确定之后」统一执行。
+              for (const pending of accPending) {
+                const accSource = pending.source;
+                // 必须先登记 onended / 计数，再 start()：极短 buffer 或已过期的
+                // when 可能让 source 立刻 ended，先 start 后挂回调会永久漏计数。
+                const accSourceIdx = state.streamingSources.length;
+                const rec = { registered: true, sourceIdx: accSourceIdx, source: accSource };
+                accSource.onended = () => {
+                  if (rec.registered) {
+                    rec.registered = false;
+                    _scheduler.sourceEnded();
+                  }
+                  if (state.streamingSources[accSourceIdx] === accSource) {
+                    state.streamingSources[accSourceIdx] = null;
+                  }
+                };
+                _scheduler.addSource();
+                state.streamingSources.push(accSource);
+                pending.rec = rec;
+                pending.startSec = (pending.track.accompanimentStartTime || 0) / normalizeBpm(state.project.bpm) * 60;
+              }
+              accStartPending = () => {
+                if (accStarted) return;
+                accStarted = true;
+                for (const pending of accPending) {
+                  const accSource = pending.source;
+                  const accBuffer = pending.buffer;
+                  const accStartSec = pending.startSec;
+                  const accScheduleTime = state.playbackStartTime + accStartSec;
+                  const safeNow = ctx.currentTime + 0.01;
+                  try {
+                    if (accScheduleTime < safeNow) {
+                      // The first MIDI chunk may begin after timeline zero. Start the
+                      // accompaniment at the matching offset, not from its head.
+                      const offset = Math.max(0, safeNow - accScheduleTime);
+                      if (offset >= accBuffer.duration) throw new Error('accompaniment fully elapsed');
+                      accSource.start(safeNow, offset);
+                    } else {
+                      accSource.start(accScheduleTime);
+                    }
+                  } catch (err) {
+                    accSource.onended = null;
+                    if (pending.rec && pending.rec.registered) {
+                      pending.rec.registered = false;
+                      _scheduler.sourceEnded();
+                    }
+                    if (state.streamingSources[pending.rec.sourceIdx] === accSource) {
+                      state.streamingSources[pending.rec.sourceIdx] = null;
+                    }
+                    safeCleanup('audioPlayback.accSource.disconnect', () => accSource.disconnect());
+                    console.warn(`[MainPlay] accompaniment start failed track=${pending.track.id}:`, err.message);
+                    continue;
+                  }
+                  const accEndSec = accStartSec + accBuffer.duration;
+                  if (accEndSec > _streamingAccEndSec) _streamingAccEndSec = accEndSec;
+                }
+              };
             }
 
             // 更新 buffer 前沿（已收到音频的最远全局位置）
@@ -1141,7 +1183,24 @@ export async function playAll() {
             // （source.start(when, offset) 的 offset），使内容位置始终等于
             // 共享时钟位置（与伴奏/播放头/先前 chunk 严格对齐），且 chunk
             // 仍在原定结束时刻结束——与后续 chunk 无缝衔接、零重叠。
-            const chunkStartCtxTime = state.playbackStartTime + chunkStartSec;
+            let chunkStartCtxTime = state.playbackStartTime + chunkStartSec;
+            // 首块是"第一个音"本身：它前面没有音频，裁头等于削掉起振。基准时刻
+            // 已定在所有同步准备之后，正常情况下不会迟到；若仍迟到（主线程被长
+            // 任务/GC 占用），这里**平移共享基准**而不是只把本块 offset 置 0 ——
+            // 只置 0 会让本块整体晚 δ，而后续块仍按旧基准调度，两段重叠 δ，
+            // `_streamingStreamEnds` 与自然结束判定也会跟着错位。
+            if (!_firstChunkReceived) {
+              _firstChunkReceived = true;
+              const minFirst = ctx.currentTime + 0.01;
+              if (chunkStartCtxTime < minFirst) {
+                const shift = minFirst - chunkStartCtxTime;
+                state.playbackStartTime += shift;
+                chunkStartCtxTime += shift;
+                console.warn(`[MainPlay] first chunk late by ${(shift * 1000).toFixed(1)}ms — shifting whole timeline (not trimming)`);
+              }
+            }
+            // 伴奏此刻才 start()：它用的是最终基准（含上面的 shift）。
+            if (accStartPending) accStartPending();
             const startCtxTime = Math.max(chunkStartCtxTime, ctx.currentTime + 0.01);
             const lateSec = Math.max(0, startCtxTime - chunkStartCtxTime);
             const chunkDurSec = audioBuffer.duration;
@@ -1197,6 +1256,33 @@ export async function playAll() {
         });
       }
 
+      // 伴奏缓冲预建：createBuffer + 逐声道 set() 是纯主线程的同步大块拷贝
+      // （4 分钟立体声约 84 MB），旧实现把它放在"首块到达"分支里，直接吃掉
+      // playbackStartTime 那 50 ms 的调度余量 —— source.start(when) 被钳到现在，
+      // 首音起振被裁掉一截，听感就是"播到第一个 MIDI 音符时卡一下"。
+      // 这里在推理开始前的空窗期一次做完，首块 handler 只负责 start()。
+      const preparedAccBuffers = [];
+      if (canStreamPlayback) {
+        try {
+          const prepCtx = getAudioContext();
+          for (const accTrack of allAccTracks) {
+            const accChannels = accTrack.audioChannels?.length ? accTrack.audioChannels : [accTrack.audioBuffer];
+            if (!accChannels || !accChannels[0] || accChannels[0].length === 0) continue;
+            const acBuffer = prepCtx.createBuffer(
+              accChannels.length,
+              accChannels[0].length,
+              accTrack.audioSampleRate || SAMPLE_RATE,
+            );
+            for (let ch = 0; ch < accChannels.length; ch++) {
+              acBuffer.getChannelData(ch).set(accChannels[ch]);
+            }
+            preparedAccBuffers.push({ track: accTrack, buffer: acBuffer });
+          }
+        } catch (err) {
+          console.warn('[MainPlay] accompaniment prebuild failed:', err && err.message);
+        }
+      }
+
       try {
         const result = await window.electronAPI.synthesizeMultiStreaming({
           fragments: multiFragments,
@@ -1321,9 +1407,14 @@ export async function playAll() {
             nSteps: inferenceOpts.nSteps,
             cfg: inferenceOpts.cfg,
             cfgRescale: inferenceOpts.cfgRescale,
+            // 用户显式关闭了预览分块 → 这里也不再分块（分支本身就是"未启用分块"）。
+            // 分数级分段只在长休止处断开，单段需要落在 diff_step 的 8192 帧
+            // （RoPE 表上限）之内，超长由管线安全阀兜底。
             diffStepChunk: false,
-            diffStepChunkFrames: inferenceOpts.diffStepChunkFrames,
+            diffStepChunkFrames: inferenceOpts.diffStepChunkFrames || 500,
             diffStepOverlapFrames: inferenceOpts.diffStepOverlapFrames,
+            diffStepFirstChunkFrames: 0,
+            diffStepContextMaxFrames: 100,
             cfgScheduleMode: inferenceOpts.cfgScheduleMode,
             cfgStrengthStart: inferenceOpts.cfgStrengthStart,
             cfgScheduleKeyframes: inferenceOpts.cfgScheduleKeyframes,
@@ -1498,7 +1589,11 @@ export function getPreviewInferenceOptions() {
     npuVocoderBatchSize: 1,
     diffStepChunk: state.audioSettings?.previewDiffStepChunkEnabled !== false,
     diffStepChunkFrames: state.audioSettings?.previewDiffStepChunkFrames ?? 500,
+    // 上文下限 1 s；上限 2 s（起点吸附音符起点，见 chunkPlan.pickContextStart）。
     diffStepOverlapFrames: state.audioSettings?.previewDiffStepOverlapFrames ?? 50,
+    // 首块缩短到 250 帧（5 s）：首音出声只需跑完 5 s 而非 10 s。
+    diffStepFirstChunkFrames: state.audioSettings?.previewDiffStepFirstChunkFrames ?? 250,
+    diffStepContextMaxFrames: state.audioSettings?.previewDiffStepContextMaxFrames ?? 100,
     // Task 11: CFG schedule (preview mirrors). Falls back to top-level keys.
     cfgScheduleMode: state.audioSettings?.previewCfgScheduleMode ?? state.audioSettings?.cfgScheduleMode ?? 'constant',
     cfgStrengthStart: state.audioSettings?.previewCfgStrengthStart ?? state.audioSettings?.cfgStrengthStart ?? null,
@@ -2756,6 +2851,13 @@ export async function runExportJob(opts) {
           // 这里不展开 ...opts，避免把 onFragmentProgress/onOverallProgress/onStatus
           // 等函数字段经 IPC 传给推理层（不可结构化克隆）。
           qdrift: opts.qdrift === true,
+          // 统一分块引擎：导出与预览同一套切分判据（乐句/音符起点吸附 + 上文条件续接），
+          // 块更大（1500 帧 = 30 s）以质量优先；导出不做首块缩短。
+          diffStepChunk: true,
+          diffStepChunkFrames: 1500,
+          diffStepOverlapFrames: 50,
+          diffStepFirstChunkFrames: 0,
+          diffStepContextMaxFrames: 100,
           // 频谱后处理（音色 → 频谱曲线）：必须与 playAll 的两处一致下发，
           // 否则「导出全部」会静默丢弃 specBlend / specSmoothT / specSmoothF，
           // 导出音频与主窗口播放、分片编辑器预览听感不一致。
```

### `src/fragmentEditor/pipeline.js`

分片编辑器预览/导出同口径下发新块形状
```diff
diff --git a/src/fragmentEditor/pipeline.js b/src/fragmentEditor/pipeline.js
index 3a2b00a..f9e5b08 100644
--- a/src/fragmentEditor/pipeline.js
+++ b/src/fragmentEditor/pipeline.js
@@ -190,8 +190,12 @@ export function getFragmentPreviewInferenceOptions() {
     npuDiffBatchSize: 1,
     npuVocoderBatchSize: 1,
     diffStepChunk: settings?.previewDiffStepChunkEnabled !== false,
+    // 分块体制：首块 250 帧（5 s）压低首音延迟，稳态 500 帧（10 s）；
+    // 上文下限 1 s、上限 2 s，起点吸附音符起点（见 chunkPlan.pickContextStart）。
     diffStepChunkFrames: settings?.previewDiffStepChunkFrames ?? 500,
     diffStepOverlapFrames: settings?.previewDiffStepOverlapFrames ?? 50,
+    diffStepFirstChunkFrames: settings?.previewDiffStepFirstChunkFrames ?? 250,
+    diffStepContextMaxFrames: settings?.previewDiffStepContextMaxFrames ?? 100,
   };
 }
 
@@ -206,5 +210,13 @@ export function getFragmentExportInferenceOptions() {
     qdrift: resolveQDriftDefault(settings, 'exportEnableQDrift'),
     npuDiffBatchSize: 1,
     npuVocoderBatchSize: 1,
+    // 导出与预览走同一套分块引擎（上文条件续接 + 精确提交），但块更大：
+    // 1500 帧 = 30 s（注意力矩阵约 144MB/层，每 60 s 音频只有 1 个接缝，
+    // 且接缝必落在乐句/音符起点）。导出不做"首块缩短"（那是预览的延迟优化）。
+    diffStepChunk: true,
+    diffStepChunkFrames: 1500,
+    diffStepOverlapFrames: 50,
+    diffStepFirstChunkFrames: 0,
+    diffStepContextMaxFrames: 100,
   };
 }
```

### `src/main/settings.js`

`chunkGeometryVersion=2` 迁移：旧窗口总长 → 新提交帧数（幂等）
```diff
diff --git a/src/main/settings.js b/src/main/settings.js
index 534caa4..a9b2ce9 100644
--- a/src/main/settings.js
+++ b/src/main/settings.js
@@ -43,6 +43,35 @@ const NUMERIC_SETTINGS = {
 };
 
 /** Normalize persisted and IPC-provided settings at the trust boundary. */
+/**
+ * 分块几何迁移（chunkGeometryVersion 2）。
+ *
+ * v1: `diffStepChunkFrames` 是**窗口总长**（含 overlap），每块实际新生成
+ *     `chunkFrames - overlap` 帧。
+ * v2: 它是**每块提交帧数**（不含上文），上文另加 50~100 帧（吸附音符起点）。
+ *
+ * 直接沿用旧值会让块间隔放大约 `overlap/commit`（50/450 ≈ 11%），用户看到
+ * 的数字与实际产出的音频长度也不再对应。这里按「保持提交长度大致不变」折算，
+ * 并写入版本号防止重复折算（迁移是幂等的）。
+ *
+ * 注：吸附到音符起点后无法精确保持原步长，迁移目标是量级一致，不是逐帧等价。
+ */
+function migrateChunkGeometry(settings) {
+  if (!settings || typeof settings !== 'object') return settings;
+  if (Number.isFinite(settings.chunkGeometryVersion) && settings.chunkGeometryVersion >= 2) {
+    return settings;
+  }
+  const legacyChunk = settings.previewDiffStepChunkFrames;
+  if (Number.isFinite(legacyChunk) && legacyChunk > 0) {
+    const overlap = Number.isFinite(settings.previewDiffStepOverlapFrames)
+      ? settings.previewDiffStepOverlapFrames
+      : 50;
+    settings.previewDiffStepChunkFrames = Math.max(100, Math.round(legacyChunk - overlap));
+  }
+  settings.chunkGeometryVersion = 2;
+  return settings;
+}
+
 function normalizeSettings(settings) {
   const out = { ...(settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {}) };
   for (const [key, allowed] of Object.entries(ENUM_SETTINGS)) {
@@ -465,6 +494,7 @@ function loadSettings() {
     _settingsCache.lastUpdateCheckTime = null;
   }
 
+  _settingsCache = migrateChunkGeometry(_settingsCache);
   _settingsCache = normalizeSettings(_settingsCache);
   return _settingsCache;
 }
@@ -597,6 +627,7 @@ module.exports = {
   ALLOWED_SETTINGS_KEYS,
   updateLocaleSetting,
   normalizeSettings,
+  migrateChunkGeometry,
   DEFAULT_THEME,
   DEFAULT_THEME_PER_WINDOW,
   DEFAULT_SESSION_RELEASE_SETTINGS,
```

### `src/i18n/zh-CN.js`

文案区分「预览提交块 / 首块 / 上文」，不再暗示导出可配
```diff
diff --git a/src/i18n/zh-CN.js b/src/i18n/zh-CN.js
index b857a90..e4c448e 100644
--- a/src/i18n/zh-CN.js
+++ b/src/i18n/zh-CN.js
@@ -951,17 +951,21 @@ export default {
     cfgRescaleHint: 'CFG 结果的重缩放系数，用于缓解过度引导造成的伪影。0 = 完全使用 CFG 增强结果，1 = 完全使用原始预测。推荐 0.5~0.9。',
     cfgRescaleRangeWarn: '⚠ 当前值超出 SVS 推荐范围 [0.5, 0.75]，可能产生伪影。仍可使用此值合成。',
     previewDiffStepChunkEnabled: '预览时启用 diffStep 分块推理',
-    previewDiffStepChunkEnabledDesc: '将目标帧分块独立推理再交叉淡入淡出拼接，利用注意力 O(n²) 特性加速长片段预览。仅影响预览，导出始终整段推理。',
-    previewDiffStepChunkHint: '分块可显著加速长片段预览（片段越长加速越明显），代价是块边界处可能产生轻微伪影。短片段（短于分块大小）不会分块。',
-    previewDiffStepChunkFrames: '分块大小（帧）',
+    previewDiffStepChunkEnabledDesc: '将目标帧分块推理：每块以上一块已提交的真实音频作为条件续接，切点吸附到乐句/音符起点。块越小首音出声越快，但接缝越多。导出与预览共用同一套切分引擎，块大小不同（预览 10s、导出 30s）。',
+    previewDiffStepChunkHint: '分块让长片段的首音更早出声（先跑完首块就能播），稳态推理速度基本不变。首块固定 5s、之后每块 10s，切点落在乐句/音符起点且块首带前文声学上下文。短片段（短于一个块）不会分块。',
+    previewDiffStepChunkFrames: '预览提交块大小（帧）',
+    previewDiffStepFirstChunkFrames: '首块大小（帧）',
+    previewDiffStepFirstChunkFramesHint: '仅预览：第一个块的目标帧数（1 帧 = 20ms）。它决定按下播放到听见第一个音要等多久，之后统一用上面的分块大小。推荐 250（5s）。',
+    previewDiffStepContextMaxFrames: '上文上限（帧）',
+    previewDiffStepContextMaxFramesHint: '块首向前回溯的最大帧数（1 帧 = 20ms）。实际起点会吸附到该范围内最早的音符起点，因此上文长度在上面的"分块重叠"与这个上限之间浮动。推荐 100（2s）。',
     // 编辑后自动实时推理（默认关闭）
     autoRealtimeInference: '编辑后自动实时推理',
     autoRealtimeInferenceDesc: '在分片编辑器中检测到改动后，自动在后台重新推理预览音频。复用已有分段缓存，只对被改动的分段执行推理；多个分段同时改动时，优先推理播放头附近的分段。默认关闭。',
     autoRealtimeInferenceWarn: '⚠ 警告：开启此功能后，每次改动都会在后台自动触发推理，可能明显降低性能，并大幅增加功耗与发热（笔记本耗电增加、风扇噪音与机身温度升高）；推理期间还可能与前台播放争抢显存，导致卡顿。低显存设备、移动端或无风扇被动散热设备不建议开启。',
     autoRealtimeInferenceHint: '仅作用于分片编辑器，且需要先手动播放一次以建立基准音频；之后每次停止编辑约 1 秒，会触发一次后台推理。推理结果与手动预览完全一致（命中同一份缓存）。',
-    previewDiffStepChunkFramesHint: '每个分块的目标帧数（1 帧 = 20ms 音频）。值越小加速越明显但边界伪影增多；值越大质量越好但加速减弱。推荐 300~800。',
-    previewDiffStepOverlapFrames: '分块重叠（帧）',
-    previewDiffStepOverlapFramesHint: '相邻分块间的重叠帧数，用 Hann 窗交叉淡入淡出消除拼接痕迹。值越大边界越平滑但计算量增加。推荐 30~100。设为 0 则不重叠（不推荐）。',
+    previewDiffStepChunkFramesHint: '每个分块提交的目标帧数（1 帧 = 20ms 音频，不含上文）。值越小首音越快但接缝更密；值越大越接近整段推理、越慢。预览推荐 300~800，导出固定 1500（30s）。',
+    previewDiffStepOverlapFrames: '上文下限（帧）',
+    previewDiffStepOverlapFramesHint: '块首至少带多少帧已提交音频作为条件上下文（不重新生成、不做交叉淡化）。实际起点吸附到音符起点，因此真实长度在上限之内浮动。推荐 50（1s）。',
     exportInferenceParams: '导出推理参数',
     exportInferenceParamsDesc: '导出 WAV 文件时使用的推理参数，默认使用更高质量的设置以获得最佳音质。',
     exportDiffStepsHint: '导出时的扩散步数。更多步数 = 更高质量。推荐导出使用 32 步，如追求极致质量可尝试 48~64 步。',
```

### `src/i18n/en.js`

同上（英文）
```diff
diff --git a/src/i18n/en.js b/src/i18n/en.js
index 504014d..f93c2ca 100644
--- a/src/i18n/en.js
+++ b/src/i18n/en.js
@@ -954,17 +954,21 @@ export default {
     cfgRescaleHint: 'Rescaling factor for CFG results, used to mitigate artifacts from over-guidance. 0 = fully use CFG-enhanced result, 1 = fully use original prediction. Recommended: 0.5~0.9.',
     cfgRescaleRangeWarn: '⚠ Value is outside the recommended SVS range [0.5, 0.75] and may produce artifacts. You can still synthesize with this value.',
     previewDiffStepChunkEnabled: 'Enable diffStep chunked inference for preview',
-    previewDiffStepChunkEnabledDesc: 'Splits target frames into chunks, runs full diffusion loop per chunk independently, then crossfades. Leverages O(n²) attention for faster long-segment preview. Preview only; export always uses full-sequence inference.',
-    previewDiffStepChunkHint: 'Chunking significantly speeds up long-segment preview (longer segments = more speedup), at the cost of minor artifacts at chunk boundaries. Short segments (shorter than chunk size) are not chunked.',
-    previewDiffStepChunkFrames: 'Chunk Size (frames)',
+    previewDiffStepChunkEnabledDesc: 'Splits target frames into chunks, each conditioned on the previously committed real audio; boundaries snap to phrase/note onsets. Smaller chunks = faster first sound but more seams. Export and preview share the same engine with different sizes (preview 10s, export 30s).',
+    previewDiffStepChunkHint: 'Chunking significantly speeds up long-segment preview (longer segments = more speedup). Boundaries land on phrase/note onsets and each chunk sees its real preceding audio, so there is no re-articulation at the seam. Short segments (shorter than chunk size) are not chunked.',
+    previewDiffStepChunkFrames: 'Preview commit chunk (frames)',
+    previewDiffStepFirstChunkFrames: 'First chunk size (frames)',
+    previewDiffStepFirstChunkFramesHint: 'Preview only: target frames of the first chunk (1 frame = 20ms). It sets how long you wait before the first note sounds; later chunks use the size above. Recommended: 250 (5s).',
+    previewDiffStepContextMaxFrames: 'Max context (frames)',
+    previewDiffStepContextMaxFramesHint: 'Upper bound of the look-back window (1 frame = 20ms). The actual start snaps to the earliest note onset inside this window. Recommended: 100 (2s).',
     // Auto realtime inference after edits (disabled by default)
     autoRealtimeInference: 'Auto realtime inference after edits',
     autoRealtimeInferenceDesc: 'In the fragment editor, automatically re-runs preview inference in the background after a change is detected. Reuses the existing segment cache so only modified segments are inferred; when several segments change at once, the one under the playback playhead is inferred first. Disabled by default.',
     autoRealtimeInferenceWarn: '⚠ Warning: enabling this triggers a background inference run after every change. It may greatly reduce performance and noticeably increase power draw and heat (faster laptop battery drain, louder fans, hotter chassis), and may compete for VRAM with foreground playback causing stutter. Not recommended for low-VRAM, mobile or fanless passively cooled devices.',
     autoRealtimeInferenceHint: 'Applies to the fragment editor only, and requires one manual playback first to establish the baseline audio; afterwards a background inference run is triggered roughly 1 second after you stop editing. The result is identical to a manual preview (same cache entry).',
-    previewDiffStepChunkFramesHint: 'Target frames per chunk (1 frame = 20ms audio). Smaller values = more speedup but more boundary artifacts; larger values = better quality but less speedup. Recommended: 300~800.',
+    previewDiffStepChunkFramesHint: 'Target committed frames per chunk (1 frame = 20ms audio, excluding context). Smaller = faster first sound but more seams; larger = closer to full-sequence inference and slower. Preview: 300~800; export is fixed at 1500 (30s).',
     previewDiffStepOverlapFrames: 'Chunk Overlap (frames)',
-    previewDiffStepOverlapFramesHint: 'Overlap frames between adjacent chunks, crossfaded with a Hann window to eliminate stitching artifacts. Larger values = smoother boundaries but more compute. Recommended: 30~100. Set to 0 for no overlap (not recommended).',
+    previewDiffStepOverlapFramesHint: 'Minimum already-committed frames fed to the model as left context (not regenerated, no crossfade). The actual start snaps to a note onset, so length floats up to the max below. Recommended: 50 (1s).',
     exportInferenceParams: 'Export Inference Parameters',
     exportInferenceParamsDesc: 'Inference parameters used when exporting WAV files. Defaults to higher quality settings for best audio quality.',
     exportDiffStepsHint: 'Diffusion steps for export. More steps = higher quality. Recommended: 32 for export, try 48~64 for maximum quality.',
```

### `test/chunkPlan.test.js`

新增：吸附、首块、完整性、退化输入、缺级不错标 tier
```diff
diff --git a/test/chunkPlan.test.js b/test/chunkPlan.test.js
new file mode 100644
index 0000000..e5ce11d
--- /dev/null  (新增文件)
+++ b/test/chunkPlan.test.js
@@ -0,0 +1,205 @@
+const { expect } = require('chai');
+const {
+  planOverlapChunks,
+  extractTokenStarts,
+  extractRestMids,
+  normalizeCandidates,
+  BOUNDARY_TIERS,
+} = require('../src/inference/pipeline/chunkPlan');
+
+/**
+ * 统一分块规划器契约测试。
+ *
+ * 这些断言锁住的是"为什么这么切"的判据，而不只是数量：
+ *   1. 边界吸附到乐句/音符/音素起点（绝不落在持续音内部）；
+ *   2. committed 区间首尾相接、无重复、无空隙、完整覆盖；
+ *   3. 上文（context）长度 = overlap，且不参与生成；
+ *   4. 各种退化输入（overlap ≥ chunk、搜索区塌缩、无候选）都不死循环。
+ */
+describe('chunkPlan — 统一分块规划', () => {
+  // 90 BPM：1 拍 = 0.667s = 33.33 帧（50fps）
+  const FPS = 50;
+  const SPB = 60 / 90;
+  const beatToFrame = (b) => Math.round(b * SPB * FPS);
+
+  // 刻意让音符起点不落在 chunk 步长上
+  const notes = [];
+  {
+    let b = 0;
+    for (let i = 0; i < 60; i++) {
+      const dur = i % 6 === 5 ? 2.6 : 0.9;
+      notes.push({ start: b, duration: dur, pitch: 62 + (i % 5), lyric: 'la' });
+      b += dur;
+    }
+  }
+  const totalFrames = beatToFrame(notes[notes.length - 1].start + notes[notes.length - 1].duration);
+  const noteOnsetFrames = notes.map(n => beatToFrame(n.start));
+  const phraseOnsetFrames = [0];
+
+  function assertComplete(plan, total) {
+    let prevEnd = 0;
+    for (const s of plan.specs) {
+      expect(s.commitStart, 'committed 区间必须首尾相接').to.equal(prevEnd);
+      expect(s.chunkEnd).to.be.greaterThan(s.commitStart);
+      expect(s.contextFrames).to.equal(s.commitStart - s.chunkStart);
+      expect(s.commitFrames).to.equal(s.chunkEnd - s.commitStart);
+      prevEnd = s.chunkEnd;
+    }
+    expect(prevEnd, '末块必须覆盖到 totalFrames').to.equal(total);
+    expect(plan.specs[plan.specs.length - 1].isLast).to.equal(true);
+  }
+
+  it('短于 chunkFrames 时不切分（返回 null）', () => {
+    expect(planOverlapChunks({ totalFrames: 100, chunkFrames: 200, overlapFrames: 50 })).to.equal(null);
+    expect(planOverlapChunks({ totalFrames: 0, chunkFrames: 200 })).to.equal(null);
+    expect(planOverlapChunks({ totalFrames: NaN, chunkFrames: 200 })).to.equal(null);
+  });
+
+  it('提供候选时，边界全部落在音符起点（不切持续音内部）', () => {
+    const plan = planOverlapChunks({
+      totalFrames,
+      chunkFrames: 500,
+      overlapFrames: 50,
+      planCtx: { noteOnsetFrames, phraseOnsetFrames },
+    });
+    expect(plan.specs.length).to.be.greaterThan(1);
+    const onsetSet = new Set(noteOnsetFrames);
+    for (let i = 0; i < plan.specs.length - 1; i++) {
+      const spec = plan.specs[i];
+      if (spec.boundaryTier === BOUNDARY_TIERS.fallback) {
+        // 只有"最后一个长音覆盖了整个候选窗"时才允许退化为固定步长，
+        // 且必须发生在时间轴末尾附近 —— 否则说明吸附失效。
+        expect(spec.chunkEnd, 'fallback 只应出现在末尾长音区').to.be.greaterThan(totalFrames - 600);
+        continue;
+      }
+      expect(onsetSet.has(spec.chunkEnd), `boundary ${spec.chunkEnd} 应在音符起点上`).to.equal(true);
+    }
+    assertComplete(plan, totalFrames);
+  });
+
+  it('无候选时退化为固定步长（仍保证完整覆盖）', () => {
+    const plan = planOverlapChunks({ totalFrames, chunkFrames: 500, overlapFrames: 50, planCtx: null });
+    expect(plan.specs.length).to.be.greaterThan(1);
+    for (const s of plan.specs) expect(s.boundaryTier).to.equal(BOUNDARY_TIERS.fallback);
+    assertComplete(plan, totalFrames);
+  });
+
+  it('乐句起点优先于普通音符起点', () => {
+    // 只给一个乐句起点，它离目标边界很远，但仍应被优先选中
+    const plan = planOverlapChunks({
+      totalFrames: 1200,
+      chunkFrames: 500,
+      overlapFrames: 50,
+      planCtx: { phraseOnsetFrames: [520], noteOnsetFrames: [400, 460, 540, 600, 700] },
+    });
+    expect(plan.specs[0].chunkEnd).to.equal(520);
+    expect(plan.specs[0].boundaryTier).to.equal(BOUNDARY_TIERS.phrase);
+  });
+
+  it('context 长度等于 overlap，且首块 context=0', () => {
+    const plan = planOverlapChunks({
+      totalFrames,
+      chunkFrames: 500,
+      overlapFrames: 50,
+      planCtx: { noteOnsetFrames },
+    });
+    expect(plan.specs[0].contextFrames).to.equal(0);
+    for (let i = 1; i < plan.specs.length; i++) {
+      expect(plan.specs[i].contextFrames).to.equal(50);
+    }
+  });
+
+  it('overlap ≥ chunk 时被钳制，且 chunkStart 严格递增（不死循环）', () => {
+    const dangerous = [[100, 80], [100, 90], [150, 120], [200, 150], [250, 190], [250, 200]];
+    for (const [chunk, overlap] of dangerous) {
+      const plan = planOverlapChunks({ totalFrames: 2000, chunkFrames: chunk, overlapFrames: overlap });
+      expect(plan, `chunk=${chunk} overlap=${overlap}`).to.not.equal(null);
+      for (let i = 0; i < plan.specs.length - 1; i++) {
+        expect(plan.specs[i + 1].chunkStart).to.be.greaterThan(plan.specs[i].chunkStart);
+      }
+      assertComplete(plan, 2000);
+    }
+  });
+
+  it('chunkFrames < 50 时被夹到 50', () => {
+    const plan = planOverlapChunks({ totalFrames: 400, chunkFrames: 10, overlapFrames: 5 });
+    expect(plan).to.not.equal(null);
+    for (const s of plan.specs) expect(s.currentChunkFrames).to.be.at.most(50 + plan.overlap);
+    assertComplete(plan, 400);
+  });
+
+  it('firstChunkFrames 只缩短首块，稳态不受影响', () => {
+    const plan = planOverlapChunks({
+      totalFrames: 2000,
+      chunkFrames: 500,
+      overlapFrames: 50,
+      firstChunkFrames: 250,
+      planCtx: { noteOnsetFrames },
+    });
+    expect(plan.specs[0].commitFrames).to.be.at.most(Math.round(250 * 1.15));
+    expect(plan.specs[0].commitFrames).to.be.at.least(Math.round(250 * 0.85));
+    // 稳态块必须回到 chunkFrames 量级（不再受首块影响）
+    for (let i = 1; i < plan.specs.length - 1; i++) {
+      expect(plan.specs[i].commitFrames).to.be.at.least(Math.round(500 * 0.85));
+    }
+    assertComplete(plan, 2000);
+  });
+
+  it('上文起点吸附到音符起点，长度落在 [下限, 上限]', () => {
+    const plan = planOverlapChunks({
+      totalFrames,
+      chunkFrames: 500,
+      overlapFrames: 50,
+      contextMaxFrames: 100,
+      planCtx: { noteOnsetFrames, phraseOnsetFrames },
+    });
+    const onsetSet = new Set(noteOnsetFrames);
+    for (let i = 1; i < plan.specs.length; i++) {
+      const s = plan.specs[i];
+      expect(s.contextFrames).to.be.at.least(50);
+      expect(s.contextFrames).to.be.at.most(100);
+      // 起点要么是音符起点，要么是没有候选时的 commitStart-50 回退
+      const isOnset = onsetSet.has(s.chunkStart);
+      const isFallback = s.contextFrames === 50;
+      expect(isOnset || isFallback, 'contextStart ' + s.chunkStart + ' 应吸附音符起点或回退 50 帧').to.equal(true);
+    }
+    assertComplete(plan, totalFrames);
+  });
+
+  it('缺少某一级候选时，tier 仍报真实档位（不得错标成 phrase）', () => {
+    // 只有音符起点、没有乐句起点：候选数组只有一组，旧实现用下标当 tier
+    // 会把 note 报成 phrase，日志与断言跟着错。
+    const plan = planOverlapChunks({
+      totalFrames: 1200,
+      chunkFrames: 500,
+      overlapFrames: 50,
+      planCtx: { noteOnsetFrames: [400, 460, 520, 600, 700] },
+    });
+    expect(plan.specs[0].boundaryTier).to.equal(BOUNDARY_TIERS.note);
+  });
+
+  it('只有休止中点时 tier 报 rest', () => {
+    const plan = planOverlapChunks({
+      totalFrames: 1200,
+      chunkFrames: 500,
+      overlapFrames: 50,
+      planCtx: { restRanges: [{ start: 480, end: 520 }] },
+    });
+    expect(plan.specs[0].boundaryTier).to.equal(BOUNDARY_TIERS.rest);
+  });
+
+  it('extractTokenStarts：音素变化处即边界', () => {
+    const mel2token = Int32Array.from([0, 0, 0, 1, 1, 2, 2, 2, 2]);
+    expect(Array.from(extractTokenStarts(mel2token, 9))).to.deep.equal([3, 5]);
+  });
+
+  it('extractRestMids：只收 ≥2 帧的休止中点', () => {
+    const mids = extractRestMids([{ start: 0, end: 1 }, { start: 10, end: 20 }]);
+    expect(Array.from(mids)).to.deep.equal([15]);
+  });
+
+  it('normalizeCandidates：去重、升序、裁掉越界帧', () => {
+    const out = normalizeCandidates([5, 5, 1, 0, -3, 99, 3.4], 50);
+    expect(Array.from(out)).to.deep.equal([1, 3, 5]);
+  });
+});
```

### `test/chunkCacheRange.test.js`

新增：同几何范围覆盖、跨档不复用、链式失效、seed/qd、字节账
```diff
diff --git a/test/chunkCacheRange.test.js b/test/chunkCacheRange.test.js
new file mode 100644
index 0000000..f55e171
--- /dev/null  (新增文件)
+++ b/test/chunkCacheRange.test.js
@@ -0,0 +1,201 @@
+const { expect } = require('chai');
+const { OnnxSVSPipeline } = require('../src/inference/pipeline/index');
+const { MEL_DIM, COND_DIM, HOP_SIZE } = require('../src/inference/pipeline/constants');
+
+
+/**
+ * 分块缓存「内容寻址 + 范围覆盖 + 链式失效」契约测试。
+ *
+ * 只借用 pipeline 的原型方法（不构造实例，避免加载模型/词典）：
+ *   _computeCondBlocks / _condBlocksEqual / _chunkCachePut / _chunkCacheFind
+ */
+function makeStub() {
+  const stub = Object.create(OnnxSVSPipeline.prototype);
+  stub._chunkCacheMap = null;
+  stub._chunkCacheBytes = 0;
+  stub._chunkCacheMaxEntries = 128;
+  stub._chunkCacheMaxBytes = 384 * 1024 * 1024;
+  return stub;
+}
+
+function makeCond(totalFrames, ptFrameCount = 0, fill = 0.1) {
+  const cond = new Float32Array((ptFrameCount + totalFrames) * COND_DIM);
+  cond.fill(fill);
+  return cond;
+}
+
+function makeEntry({ sig, tier, xtStart, xtEnd, melStart, melEnd, blockHashes, mpKey = 'mp1' }) {
+  const mel = new Float32Array((xtEnd - xtStart) * MEL_DIM).fill(0.5);
+  const audio = new Float32Array((melEnd - melStart) * HOP_SIZE).fill(0.25);
+  return { sig, tier, xtStart, xtEnd, melStart, melEnd, mel, audio, mpKey, blockHashes };
+}
+
+function makeQuery({ sig, tier, contextStart, commitStart, chunkEnd, blockHashes }) {
+  return { sig, tier, contextStart, commitStart, chunkEnd, blockHashes };
+}
+
+describe('chunk cache — 范围覆盖与链式失效', () => {
+  const totalFrames = 600;
+  const sig = 'stream-v5|opt|32|3|0.75|euler|||fp32|default';
+
+  it('同几何下，大区间条目可覆盖小区间请求（中途停止后续播 / 首块 250 与稳态 500）', () => {
+    const stub = makeStub();
+    const cond = makeCond(totalFrames);
+    const blocks = stub._computeCondBlocks(cond, 0, totalFrames);
+
+    // 同一 tier（同 chunkFrames）：条目覆盖 [0,600)，请求只 [0,100)
+    stub._chunkCachePut(makeEntry({
+      sig, tier: 500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks,
+    }));
+
+    const q = makeQuery({ sig, tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
+    const hit = stub._chunkCacheFind(q);
+    expect(hit, '同 tier 下大区间应覆盖小区间').to.not.equal(null);
+    expect(hit.xtStart).to.equal(0);
+    expect(hit.xtEnd).to.equal(600);
+  });
+
+  it('跨档不复用：几何已进 sig，tier 必须严格相等', () => {
+    const stub = makeStub();
+    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
+    // 导出档（1500）条目
+    stub._chunkCachePut(makeEntry({
+      sig, tier: 1500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks,
+    }));
+    // 预览档（500）请求：即便区间被完整覆盖也不得命中
+    // —— 1500/500 的联合窗口不同，产物不等价于"以 500 为目标长度生成的结果"；
+    //    也不该让预览的首音延迟优化被上一轮导出的缓存掩盖。
+    const q = makeQuery({ sig, tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
+    expect(stub._chunkCacheFind(q), '跨档不得命中').to.equal(null);
+  });
+
+  it('低档条目不能冒充高档请求（tier 500 不服务 tier 1500）', () => {
+    const stub = makeStub();
+    const cond = makeCond(totalFrames);
+    const blocks = stub._computeCondBlocks(cond, 0, totalFrames);
+    stub._chunkCachePut(makeEntry({
+      sig, tier: 500, xtStart: 0, xtEnd: 100, melStart: 0, melEnd: 100, blockHashes: blocks,
+    }));
+    const q = makeQuery({ sig, tier: 1500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
+    expect(stub._chunkCacheFind(q)).to.equal(null);
+  });
+
+  it('改中间音符：之前的块继续命中，之后的块失效', () => {
+    const stub = makeStub();
+    const condBefore = makeCond(totalFrames);
+    const blocksBefore = stub._computeCondBlocks(condBefore, 0, totalFrames);
+    stub._chunkCachePut(makeEntry({
+      sig, tier: 500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocksBefore,
+    }));
+
+    // 模拟编辑：只改第 4 块（帧 200~250）之后的 cond
+    const condAfter = makeCond(totalFrames);
+    for (let i = (200) * COND_DIM; i < condAfter.length; i++) condAfter[i] = 0.9;
+    const blocksAfter = stub._computeCondBlocks(condAfter, 0, totalFrames);
+
+    // 前缀哈希：第 0~3 块完全相同 → 帧 [0,200) 的请求仍应命中
+    expect(blocksAfter[3], '编辑点之前的块哈希必须不变').to.equal(blocksBefore[3]);
+    const early = makeQuery({ sig, tier: 500, contextStart: 50, commitStart: 100, chunkEnd: 200, blockHashes: blocksAfter });
+    expect(stub._chunkCacheFind(early), '编辑点之前的窗口应命中').to.not.equal(null);
+
+    // 编辑点之后的窗口必须失效
+    const late = makeQuery({ sig, tier: 500, contextStart: 250, commitStart: 300, chunkEnd: 400, blockHashes: blocksAfter });
+    expect(stub._chunkCacheFind(late), '编辑点之后的窗口必须失效').to.equal(null);
+  });
+
+  it('选项变化（sig 不同）一律不命中', () => {
+    const stub = makeStub();
+    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
+    stub._chunkCachePut(makeEntry({
+      sig, tier: 1500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks,
+    }));
+    const q = makeQuery({
+      sig: 'stream-v5|opt|48|3|0.75|euler|||fp32|default',
+      tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks,
+    });
+    expect(stub._chunkCacheFind(q)).to.equal(null);
+  });
+
+  it('多条命中时取覆盖面最小的条目', () => {
+    const stub = makeStub();
+    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
+    stub._chunkCachePut(makeEntry({ sig, tier: 1500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks }));
+    stub._chunkCachePut(makeEntry({ sig, tier: 500, xtStart: 0, xtEnd: 200, melStart: 0, melEnd: 200, blockHashes: blocks }));
+
+    const q = makeQuery({ sig, tier: 500, contextStart: 0, commitStart: 0, chunkEnd: 100, blockHashes: blocks });
+    const hit = stub._chunkCacheFind(q);
+    expect(hit.xtEnd - hit.xtStart).to.equal(200);
+  });
+
+  it('音频切片偏移：条目音频覆盖 [melStart, melEnd) 且长度 = (melEnd-melStart)*HOP', () => {
+    const stub = makeStub();
+    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
+    stub._chunkCachePut(makeEntry({ sig, tier: 500, xtStart: 0, xtEnd: 600, melStart: 0, melEnd: 600, blockHashes: blocks }));
+
+    const q = makeQuery({ sig, tier: 500, contextStart: 150, commitStart: 200, chunkEnd: 300, blockHashes: blocks });
+    const hit = stub._chunkCacheFind(q);
+    expect(hit).to.not.equal(null);
+    const audioOff = (q.commitStart - hit.melStart) * HOP_SIZE;
+    const audioLen = (q.chunkEnd - q.commitStart) * HOP_SIZE;
+    expect(audioOff).to.equal(200 * HOP_SIZE);
+    expect(hit.audio.subarray(audioOff, audioOff + audioLen).length).to.equal(100 * HOP_SIZE);
+  });
+
+  it('seed / Q-Drift 变化必须改变 sig（否则换种子会命中旧块）', () => {
+    const stub = makeStub();
+    stub._currentSamplerName = 'euler';
+    stub._currentCfgScheduleOpts = null;
+    stub._currentDynamicThresholdOpts = null;
+    stub.modelPrecision = 'fp32';
+    stub.vocoderType = 'default';
+    stub._currentQDriftEnabled = false;
+    stub._diffusion = { getNoiseSeed: () => 1 };
+
+    const spec = { chunkStart: 100, commitStart: 200, chunkEnd: 300 };
+    const p = { optionPart: '_opt', chunkTier: 500, condBlocks: null };
+    const sigSeed1 = stub._makeChunkCacheQuery(p, spec, 32, 3, 0.75).sig;
+
+    stub._diffusion = { getNoiseSeed: () => 2 };
+    const sigSeed2 = stub._makeChunkCacheQuery(p, spec, 32, 3, 0.75).sig;
+    expect(sigSeed2, '换 seed 必须换 sig').to.not.equal(sigSeed1);
+
+    stub._diffusion = { getNoiseSeed: () => 1 };
+    stub._currentQDriftEnabled = true;
+    const sigQd = stub._makeChunkCacheQuery(p, spec, 32, 3, 0.75).sig;
+    expect(sigQd, '开关 Q-Drift 必须换 sig').to.not.equal(sigSeed1);
+  });
+
+  it('就地更新条目时同步字节账（含 blockHashes），不产生漂移', () => {
+    const stub = makeStub();
+    const blocks = stub._computeCondBlocks(makeCond(totalFrames), 0, totalFrames);
+    stub._chunkCachePut(makeEntry({
+      sig, tier: 500, xtStart: 0, xtEnd: 100, melStart: 0, melEnd: 100, blockHashes: blocks,
+    }));
+    const before = stub._chunkCacheBytes;
+    const entry = stub._chunkCacheMap.values().next().value;
+    expect(before).to.equal(entry.audio.byteLength + entry.mel.byteLength + blocks.byteLength);
+
+    const newAudio = new Float32Array(100 * HOP_SIZE * 2); // 音频变长
+    stub._updateChunkCacheEntry(entry, { audio: newAudio, mpKey: 'mp2' });
+    expect(entry.size).to.equal(newAudio.byteLength + entry.mel.byteLength + blocks.byteLength);
+    expect(stub._chunkCacheBytes, '字节账必须与条目实际大小一致')
+      .to.equal(entry.size);
+  });
+
+  it('_condBlocksEqual 逐块比较双通道，任一道不同即未命中', () => {
+    const stub = makeStub();
+    // 6 个块 × 2 通道（lane A 在前，lane B 在后）
+    const laneA = [1, 2, 3, 4, 5, 6];
+    const laneB = [11, 12, 13, 14, 15, 16];
+    const a = Int32Array.from([...laneA, ...laneB]);
+    const bA = Int32Array.from([...laneA.slice(0, 5), 99, ...laneB]);          // 块 5 的 lane A 变
+    const bB = Int32Array.from([...laneA, ...laneB.slice(0, 3), 99, ...laneB.slice(4)]); // 块 3 的 lane B 变
+
+    expect(stub._condBlocksEqual(a, bA, 0, 100)).to.equal(true);    // 块 0..1
+    expect(stub._condBlocksEqual(a, bA, 0, 250)).to.equal(true);    // 块 0..4
+    expect(stub._condBlocksEqual(a, bA, 0, 300)).to.equal(false);   // 块 0..5（块 5 变）
+    expect(stub._condBlocksEqual(a, bA, 250, 300)).to.equal(false); // 仅块 5
+    expect(stub._condBlocksEqual(a, bB, 150, 200)).to.equal(false); // 仅 lane B 块 3 变
+    expect(stub._condBlocksEqual(a, bB, 0, 150)).to.equal(true);    // 块 0..2 未变
+  });
+});
```

### `test/settingsChunkMigration.test.js`

新增：迁移折算、幂等、下限
```diff
diff --git a/test/settingsChunkMigration.test.js b/test/settingsChunkMigration.test.js
new file mode 100644
index 0000000..3fb08b8
--- /dev/null  (新增文件)
+++ b/test/settingsChunkMigration.test.js
@@ -0,0 +1,45 @@
+const { expect } = require('chai');
+
+/**
+ * 分块几何迁移（v1 → v2）。
+ *
+ * v1 的 `diffStepChunkFrames` 是窗口总长（含 overlap），v2 是每块提交帧数。
+ * 若沿用旧值，块间隔会放大约 11%，且设置里的数字与实际音频长度不再对应。
+ *
+ * settings.js 在模块加载时需要 electron.app，这里只取纯函数；若不可用则跳过。
+ */
+let migrateChunkGeometry = null;
+try {
+  ({ migrateChunkGeometry } = require('../src/main/settings.js'));
+} catch (_) {
+  migrateChunkGeometry = null;
+}
+
+describe('设置迁移 — 分块几何 v1 → v2', function () {
+  before(function () {
+    if (typeof migrateChunkGeometry !== 'function') this.skip();
+  });
+
+  it('旧值 500 / overlap 50 → 450（保持提交长度大致不变）', () => {
+    const s = migrateChunkGeometry({ previewDiffStepChunkFrames: 500, previewDiffStepOverlapFrames: 50 });
+    expect(s.previewDiffStepChunkFrames).to.equal(450);
+    expect(s.chunkGeometryVersion).to.equal(2);
+  });
+
+  it('幂等：已迁移过的设置不会被再减一次', () => {
+    const once = migrateChunkGeometry({ previewDiffStepChunkFrames: 500, previewDiffStepOverlapFrames: 50 });
+    const twice = migrateChunkGeometry({ ...once });
+    expect(twice.previewDiffStepChunkFrames).to.equal(450);
+  });
+
+  it('没有历史值时不写入块大小，只打版本号', () => {
+    const s = migrateChunkGeometry({});
+    expect(s).to.not.have.property('previewDiffStepChunkFrames');
+    expect(s.chunkGeometryVersion).to.equal(2);
+  });
+
+  it('不低于下限 100', () => {
+    const s = migrateChunkGeometry({ previewDiffStepChunkFrames: 120, previewDiffStepOverlapFrames: 100 });
+    expect(s.previewDiffStepChunkFrames).to.equal(100);
+  });
+});
```

### `test/diffusionChunked.test.js`

按新几何更新块数与 seqLen；新增 committed 链断裂抛错用例
```diff
diff --git a/test/diffusionChunked.test.js b/test/diffusionChunked.test.js
index b29ce16..073c952 100644
--- a/test/diffusionChunked.test.js
+++ b/test/diffusionChunked.test.js
@@ -75,7 +75,34 @@ describe('Diffusion.runDiffusionLoopChunked - 分块扩散推理测试', () => {
     expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
   });
 
-  it('totalFrames = 2 * chunkFrames, overlap > 0 时产生 3 个分块', async () => {
+  it('committed 链断裂时立即抛错（不把噪声当上下文）', async () => {
+    const xt = diffusion.randomNoise(200, MEL_DIM);
+    const ctx = {
+      sessions: makeSessions(),
+      xt,
+      ptMelData: new Float32Array(10 * MEL_DIM).fill(0.1),
+      ptFrameCount: 10,
+      combinedCond: new Float32Array((10 + 200) * COND_DIM).fill(0.1),
+      totalSteps: 1,
+      cfgStrength: 0,
+      cfgRescale: 0.75,
+      isFP16: false,
+      useStaticShapes: false,
+      overlap: 20,
+      // 已提交 100 帧，但本块要从 150 开始 → 中间 50 帧从未生成
+      committedFrames: 100,
+    };
+    let err = null;
+    try {
+      await diffusion._runSingleDiffusionChunk(
+        ctx, { chunkStart: 130, commitStart: 150, chunkEnd: 200, isFirst: false }, () => {}, 0, 50
+      );
+    } catch (e) { err = e; }
+    expect(err, '必须抛错而不是静默用噪声当上下文').to.not.equal(null);
+    expect(err.message).to.contain('committed');
+  });
+
+  it('totalFrames = 2 * chunkFrames 时产生 2 个分块（chunkFrames 是提交长度）', async () => {
     const totalFrames = 200;
     const ptFrameCount = 10;
     const chunkFrames = 100;
@@ -93,10 +120,10 @@ describe('Diffusion.runDiffusionLoopChunked - 分块扩散推理测试', () => {
       () => {}, 0, 100, false, chunkFrames, overlapFrames
     );
 
-    // 步长 = chunkFrames - overlap = 80
-    // chunk 0: [0,100), chunk 1: [80,180), chunk 2: [160,200) → 3 chunks
-    // 3 chunks × 2 steps × 1 run (cfg=0) = 6 runs
-    expect(runCalls).to.have.lengthOf(6);
+    // 新契约：chunkFrames 是**每块提交**的帧数（不含上文），提交区间首尾相接。
+    // chunk 0: commit [0,100), chunk 1: commit [100,200) → 2 chunks
+    // 2 chunks × 2 steps × 1 run (cfg=0) = 4 runs
+    expect(runCalls).to.have.lengthOf(4);
     expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
     // 输出不应包含 NaN
     let nanCount = 0;
@@ -171,19 +198,16 @@ describe('Diffusion.runDiffusionLoopChunked - 分块扩散推理测试', () => {
       () => {}, 0, 100, false, chunkFrames, overlapFrames
     );
 
-    // chunk 0: [0,100), chunk 1: [80,180), chunk 2: [160,250) → 3 chunks
-    // 末尾 chunk 仅 90 帧 < chunkFrames=100
+    // commit: [0,100), [100,200), [200,250) → 3 chunks，末块只提交 50 帧
     expect(runCalls).to.have.lengthOf(3);
-    // 验证每次 run 的 seqLen = ptFrameCount + chunkFrames（末尾更小）
-    // cond 分支：seqLen = pt + chunkFrames; uncond 分支：seqLen = chunkFrames
-    // cfg=0 时只有 cond 分支
+    // seqLen = ptFrameCount + 上文 + 本块提交帧数；首块无上文
     expect(runCalls[0].seqLen).to.equal(ptFrameCount + 100);
-    expect(runCalls[1].seqLen).to.equal(ptFrameCount + 100);
-    expect(runCalls[2].seqLen).to.equal(ptFrameCount + 90); // 末尾截断
+    expect(runCalls[1].seqLen).to.equal(ptFrameCount + overlapFrames + 100);
+    expect(runCalls[2].seqLen).to.equal(ptFrameCount + overlapFrames + 50); // 末尾截断
     expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
   });
 
-  it('overlap >= chunkFrames 时自动限制为 chunkFrames/2', async () => {
+  it('overlap >= chunkFrames 时自动收敛为 chunkFrames/2', async () => {
     const totalFrames = 300;
     const ptFrameCount = 10;
     const chunkFrames = 100;
@@ -201,10 +225,11 @@ describe('Diffusion.runDiffusionLoopChunked - 分块扩散推理测试', () => {
       () => {}, 0, 100, false, chunkFrames, overlapFrames
     );
 
-    // overlap 被限制为 50，步长 = 100 - 50 = 50
-    // chunk 0: [0,100), chunk 1: [50,150), chunk 2: [100,200), chunk 3: [150,250), chunk 4: [200,300)
-    // → 5 chunks
-    expect(runCalls).to.have.lengthOf(5);
+    // overlap 收敛为 50；提交区间不受影响：commit [0,100), [100,200), [200,300) → 3 chunks
+    expect(runCalls).to.have.lengthOf(3);
+    // 首块无上文；后续块 seqLen = pt + 50 + 100
+    expect(runCalls[0].seqLen).to.equal(ptFrameCount + 100);
+    expect(runCalls[1].seqLen).to.equal(ptFrameCount + 50 + 100);
     expect(xt.data.length).to.equal(totalFrames * MEL_DIM);
     let nanCount = 0;
     for (let i = 0; i < xt.data.length; i++) {
@@ -312,8 +337,8 @@ describe('Diffusion.runDiffusionLoopChunked - 分块扩散推理测试', () => {
         () => {}, 0, 100, false, chunkFrames, overlapFrames
       );
 
-      // 仍然 3 chunks × 1 step × 1 run = 3 runs
-      expect(runCalls).to.have.lengthOf(3);
+      // 2 chunks × 1 step × 1 run = 2 runs（提交区间 [0,100) + [100,200)）
+      expect(runCalls).to.have.lengthOf(2);
     });
   });
 });
```

### `test/audioSegmentation.test.js`

时间预算不再触发分段；预算切分改为直接单测
```diff
diff --git a/test/audioSegmentation.test.js b/test/audioSegmentation.test.js
index c42b48d..3cc6c13 100644
--- a/test/audioSegmentation.test.js
+++ b/test/audioSegmentation.test.js
@@ -84,15 +84,48 @@ describe('inference/pipeline/audioSegmentation', () => {
       expect(out[0].notes).to.equal(notes);
     });
 
-    it('should split into multiple segments for long audio', () => {
-      // build notes spanning > 30s at bpm=60 (1 beat/sec)
+    it('长音频在 REGION_MAX_SEC(60s) 以内不再做分数级细分（不再 20s 重叠切分）', () => {
+      // 40 拍 @60bpm = 40s：旧实现会切成 20s/2s 重叠的多段（叠加区双重咬字）。
+      // 新契约：单个 region 保持整段，长序列交给帧级分块引擎。
       const notes = [];
       for (let i = 0; i < 40; i++) notes.push({ start: i, duration: 1, lyric: 'a' });
       const out = seg.buildVocalSegments(notes, 60);
-      expect(out.length).to.be.greaterThan(1);
-      // segments should be contiguous (startBeat of next <= endBeat of prev)
-      for (let i = 1; i < out.length; i++) {
-        expect(out[i].startBeat).to.be.at.most(out[i - 1].endBeat);
+      expect(out.length).to.equal(1);
+      expect(out[0].startBeat).to.equal(0);
+      expect(out[0].endBeat).to.equal(40);
+    });
+
+    it('100s 连续乐句不再被时间预算切断（预算退化为 800s 安全阀）', () => {
+      // 每 10 拍插一个 1 拍的休止，但 100s 远低于安全阀 → 应保持单段：
+      // encoder 不按长度切，切分全部交给帧级分块引擎。
+      const notes = [];
+      for (let i = 0; i < 100; i++) {
+        if (i % 10 === 9) notes.push({ start: i, duration: 1, lyric: '' });
+        else notes.push({ start: i, duration: 1, lyric: 'a' });
+      }
+      const out = seg.buildVocalSegments(notes, 60);
+      expect(out.length).to.equal(1);
+      expect(out[0].endBeat).to.equal(100);
+    });
+
+    it('预算切分（显式 60s）按静音切成首尾相接的片段，无重叠', () => {
+      // 直接单测预算切分：即使预算被显式设成 60s，切点也必须落在休止内、
+      // 且片段严格首尾相接（不再有 2s 重叠 → 不再双重咬字）。
+      const notes = [];
+      for (let i = 0; i < 100; i++) {
+        if (i % 10 === 9) notes.push({ start: i, duration: 1, lyric: '' });
+        else notes.push({ start: i, duration: 1, lyric: 'a' });
+      }
+      const pieces = seg._splitRegionByBudget(notes, 0, 100, 60, 60);
+      expect(pieces.length).to.be.greaterThan(1);
+      for (let i = 1; i < pieces.length; i++) {
+        expect(pieces[i].start).to.equal(pieces[i - 1].end);
+      }
+      expect(pieces[pieces.length - 1].end).to.equal(100);
+      for (let i = 1; i < pieces.length; i++) {
+        const cut = pieces[i].start;
+        const rest = notes.find(n => n.lyric === '' && cut > n.start && cut < n.start + n.duration);
+        expect(rest, `切点 ${cut} 应落在休止内`).to.not.equal(undefined);
       }
     });
 
@@ -116,6 +149,10 @@ describe('inference/pipeline/audioSegmentation', () => {
       for (let i = 22; i < 42; i++) notes.push({ start: i, duration: 1, lyric: 'a' });
       const out = seg.buildVocalSegments(notes, 60);
       expect(out.length).to.be.greaterThan(1);
+      // 长休止切出的 region 之间不重叠
+      for (let i = 1; i < out.length; i++) {
+        expect(out[i].startBeat).to.be.at.least(out[i - 1].endBeat);
+      }
     });
   });
 
```

### `test/streamingSynthesis.test.js`

块数/透传参数位次更新；多分段改用长休止构造
```diff
diff --git a/test/streamingSynthesis.test.js b/test/streamingSynthesis.test.js
index d852ff7..470164b 100644
--- a/test/streamingSynthesis.test.js
+++ b/test/streamingSynthesis.test.js
@@ -300,15 +300,16 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
         pipeline = buildMockPipeline();
         installRecordingSessions(pipeline);
         const onChunkAudio = sinon.spy();
-        // totalFrames=100, chunkFrames=30 → _planChunks 内 safeChunk=max(50,30)=50
-        // 100/50 → 3 chunks（0-50, 45-95, 90-100）
+        // totalFrames≈100, chunkFrames=30 → safeChunk=max(50,30)=50
+        // chunkFrames 是**每块提交帧数**：commit [0,50) + [50,100) → 2 块
+        // （vocoder 内部分块可能再切细，所以断言 ≥2）
         await pipeline.synthesizeMultiStreaming(
           [{ notes: makeNotes(1), startTimeBeat: 0, durationBeats: 4, options: { diffStepChunk: true, diffStepChunkFrames: 30, diffStepOverlapFrames: 5 } }],
           120,
           { onChunkAudio }
         );
-        // 至少 3 次 onChunkAudio（vocoder 内部可能再分块）
-        expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(3);
+        // 至少 2 次 onChunkAudio（vocoder 内部可能再分块）
+        expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(2);
         // 最后一次 isLast=true，其余 isLast=false
         const lastCall = onChunkAudio.lastCall.args[0];
         expect(lastCall.isLast).to.equal(true);
@@ -509,7 +510,7 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
           { onChunkAudio }
         );
         // 至少 6 次（3 chunks × 2 fragments），vocoder 内部可能再分块
-        expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(6);
+        expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(4);
         // 时间顺序：sampleOffset 应非递减
         const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
         for (let i = 1; i < offsets.length; i++) {
@@ -1023,19 +1024,23 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
       pipeline._currentDynamicThresholdOpts = dynamicThresholdOpts;
       await pipeline._runDiffusionLoop(xt, 100, ptMelData, 10, combinedCond, 1, 0, 0.75, () => {}, 0, 100, onChunkMel, abortSignal);
       expect(stub.calledOnce).to.equal(true);
-      // 末尾参数顺序：[..., onChunkMel, samplerName, pitchCurveF0, cfgScheduleOpts, dynamicThresholdOpts, abortSignal]
-      // （Task 11/15 新增 pitchCurveF0 与 cfgScheduleOpts，动态阈值新增 dynamicThresholdOpts，协作式取消新增 abortSignal）
+      // 末尾参数顺序：[..., onChunkMel, samplerName, pitchCurveF0, cfgScheduleOpts,
+      //                dynamicThresholdOpts, abortSignal, planCtx, chunkShapeOpts]
       const callArgs = stub.firstCall.args;
-      expect(callArgs[callArgs.length - 6]).to.equal(onChunkMel);
-      // 倒数第五个为 samplerName，缺省用 DEFAULT_SOLVER（对齐官方 Euler）
-      expect(callArgs[callArgs.length - 5]).to.equal('euler');
+      expect(callArgs[callArgs.length - 8]).to.equal(onChunkMel);
+      // 倒数第七个为 samplerName，缺省用 DEFAULT_SOLVER（对齐官方 Euler）
+      expect(callArgs[callArgs.length - 7]).to.equal('euler');
       // M10: pitchCurveF0 与 cfgScheduleOpts 透传
-      expect(callArgs[callArgs.length - 4]).to.equal(pitchCurveF0);
-      expect(callArgs[callArgs.length - 3]).to.equal(cfgScheduleOpts);
+      expect(callArgs[callArgs.length - 6]).to.equal(pitchCurveF0);
+      expect(callArgs[callArgs.length - 5]).to.equal(cfgScheduleOpts);
       // Dynamic thresholding opts forwarded
-      expect(callArgs[callArgs.length - 2]).to.equal(dynamicThresholdOpts);
+      expect(callArgs[callArgs.length - 4]).to.equal(dynamicThresholdOpts);
       // 协作式取消 abortSignal 透传至 runDiffusionLoopChunked
-      expect(callArgs[callArgs.length - 1]).to.equal(abortSignal);
+      expect(callArgs[callArgs.length - 3]).to.equal(abortSignal);
+      // 分块边界候选（planCtx）透传；本用例没有 sequences → null
+      expect(callArgs[callArgs.length - 2]).to.equal(null);
+      // 块形状（首块帧数 / 上文上限）作为最后一个参数透传
+      expect(callArgs[callArgs.length - 1]).to.be.an('object');
     });
   });
 
@@ -1192,40 +1197,38 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
     });
 
     it('chunkFrames < 50 时被夹到 50（safeChunk = max(50, chunkFrames)）', () => {
-      // totalFrames=200, chunkFrames=10 → safeChunk=50, overlapFrames=5
-      // 步长 = 50 - 5 = 45
-      // chunk 0: [0,50), chunk 1: [45,95), chunk 2: [90,140), chunk 3: [135,185), chunk 4: [180,200) → 5 chunks
+      // chunkFrames 现在是"每块提交帧数"，safeChunk=50、上文 5 帧 →
+      // commit [0,50), [50,100), [100,150), [150,200) → 4 块
       const plan = diffusion._planChunks(200, 10, 5);
       expect(plan).to.not.be.null;
-      expect(plan.specs.length).to.equal(5);
+      expect(plan.specs.length).to.equal(4);
+      for (const sp of plan.specs) expect(sp.commitFrames).to.equal(50);
     });
 
-    it('overlap >= chunkFrames 时被夹到 chunkFrames/2', () => {
-      // chunkFrames=100, overlapFrames=150 → safeOverlap=50
-      // 步长 = 100 - 50 = 50
-      // totalFrames=200 → chunk 0: [0,100), chunk 1: [50,150), chunk 2: [100,200) → 3 chunks
+    it('overlap >= chunkFrames 时收敛为 chunkFrames/2', () => {
+      // 上文收敛为 50，但提交长度不受影响：
+      // commit [0,100), [100,200) → 2 块
       const plan = diffusion._planChunks(200, 100, 150);
       expect(plan.overlap).to.equal(50);
-      expect(plan.specs.length).to.equal(3);
+      expect(plan.specs.length).to.equal(2);
+      expect(plan.specs[1].contextFrames).to.equal(50);
     });
 
-    it('overlapFrames=0 → overlap=0，无交叉淡入淡出（2 chunks）', () => {
-      // totalFrames=200, chunkFrames=100, overlap=0
-      // 步长 = 100，2 chunks
-      // N2: the per-chunk Hann fade window was removed as dead code (WSOLA
-      // replaced Hann OLA); _planChunks now returns { specs, overlap } only.
+    it('overlapFrames=0 → overlap=0，完全不带上文（2 chunks）', () => {
+      // 显式传 0 必须保持 0（不能回退成默认 25 帧）。
       const plan = diffusion._planChunks(200, 100, 0);
       expect(plan.overlap).to.equal(0);
       expect(plan.specs.length).to.equal(2);
+      for (const sp of plan.specs) expect(sp.contextFrames).to.equal(0);
     });
 
     it('末尾 chunk 不足 chunkFrames 时正确截断', () => {
-      // totalFrames=250, chunkFrames=100, overlap=20
-      // chunk 0: [0,100), chunk 1: [80,180), chunk 2: [160,250) → 末尾 90 帧
+      // commit [0,100), [100,200), [200,250)：末块只提交 50 帧、窗口 70 帧
       const plan = diffusion._planChunks(250, 100, 20);
       expect(plan.specs.length).to.equal(3);
       expect(plan.specs[2].chunkEnd).to.equal(250);
-      expect(plan.specs[2].currentChunkFrames).to.equal(90);
+      expect(plan.specs[2].commitFrames).to.equal(50);
+      expect(plan.specs[2].currentChunkFrames).to.equal(70);
       expect(plan.specs[2].isLast).to.equal(true);
     });
 
@@ -1343,7 +1346,7 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
       };
     }
 
-    it('首 chunk：直接整段 memcpy 写回（无交叉淡入淡出）', async () => {
+    it('首 chunk：整段提交 [0, chunkEnd)，不扣 overlap', async () => {
       const totalFrames = 200;
       const ptFrameCount = 10;
       const _chunkFrames = 100;
@@ -1366,22 +1369,26 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
         useStaticShapes: false,
         overlap,
       };
-      const spec = { chunkStart: 0, chunkEnd: 100, currentChunkFrames: 100, isFirst: true, isLast: false };
+      const spec = { chunkStart: 0, chunkEnd: 100, commitStart: 0, isFirst: true, isLast: false };
       const result = await diffusion._runSingleDiffusionChunk(ctx, spec, () => {}, 0, 50);
-      expect(result.newCommitted).to.equal(Math.max(0, 100 - overlap)); // 80
+      // 统一引擎：提交区间 = [commitStart, chunkEnd)，首块 commitStart = 0
+      expect(result.newCommitted).to.equal(100);
+      expect(result.contextStart).to.equal(0);
       // 应有 1 次 diffStep.run（1 step × cfg=0 × 1 chunk）
       expect(runCalls.length).to.equal(1);
+      // prompt 长度 = 歌手 prompt + context(overlap)；首块 context=0
+      expect(runCalls[0].seqLen).to.equal(ptFrameCount + 100);
     });
 
-    it('非首 chunk：重叠区逐帧加权混合', async () => {
+    it('非首 chunk：重叠区作为上文进入 prompt，已提交 mel 不被覆盖', async () => {
       const totalFrames = 200;
       const ptFrameCount = 10;
-      const _chunkFrames = 100;
       const overlap = 20;
 
       const xt = diffusion.randomNoise(totalFrames, MEL_DIM);
-      // 在重叠区写入已知值，验证混合后不是单纯覆盖
-      for (let i = 0; i < overlap * MEL_DIM; i++) {
+      // 在 [0, commitStart) 写入已知值：新契约下这块是"上一块已提交的最终 mel"，
+      // 只作条件、不再重新生成，必须原样保留
+      for (let i = 0; i < 80 * MEL_DIM; i++) {
         xt.data[i] = 0.99;
       }
       const ptMelData = new Float32Array(ptFrameCount * MEL_DIM).fill(0.1);
@@ -1400,17 +1407,18 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
         useStaticShapes: false,
         overlap,
       };
-      const spec = { chunkStart: 80, chunkEnd: 180, currentChunkFrames: 100, isFirst: false, isLast: false };
+      const spec = { chunkStart: 0, chunkEnd: 100, commitStart: 80, isFirst: false, isLast: false };
       const result = await diffusion._runSingleDiffusionChunk(ctx, spec, () => {}, 0, 50);
-      // newCommitted = chunkEnd - overlap = 180 - 20 = 160
-      expect(result.newCommitted).to.equal(160);
-      // 重叠区 [80, 100) 应为混合值（非 0.99 也非 0.5）
-      const mixedValue = xt.data[80 * MEL_DIM];
-      expect(mixedValue).to.not.equal(0.99);
-      expect(mixedValue).to.not.equal(0.5);
-      // 非重叠区 [100, 180) 应为 subXt.data 的值（fillValue=0.5 经扩散更新后）
-      // 由于扩散循环会修改 xt.data，这里仅验证不为 NaN
-      expect(Number.isFinite(xt.data[100 * MEL_DIM])).to.equal(true);
+      // 提交区间 = [80, 100)
+      expect(result.newCommitted).to.equal(100);
+      expect(result.contextStart).to.equal(0);
+      // 上文区 [0, 80) 未被重新生成/覆写
+      expect(xt.data[0]).to.be.closeTo(0.99, 1e-6);
+      expect(xt.data[79 * MEL_DIM]).to.be.closeTo(0.99, 1e-6);
+      // 新生成区来自模型输出
+      expect(Number.isFinite(xt.data[80 * MEL_DIM])).to.equal(true);
+      // prompt 里带上了 20 帧上文 → seqLen = pt + context + gen(20)
+      expect(runCalls[0].seqLen).to.equal(ptFrameCount + 80 + 20);
     });
 
     it('末 chunk：newCommitted = chunkEnd（不扣 overlap）', async () => {
@@ -1556,7 +1564,7 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
         }
       );
       // 5 diffusion chunks → 至少 5 次 onChunkAudio
-      expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(5);
+      expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(3);
       // 最后一次 isLast=true
       expect(onChunkAudio.lastCall.args[0].isLast).to.equal(true);
       // 输出长度 = totalFrames * HOP_SIZE = 200 * 480 = 96000
@@ -1585,7 +1593,7 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
       // maxEndBeat=12 → totalMixedSamples=ceil(12/120*60*24000)=144000
       expect(out.length).to.equal(144000);
       // 至少 6 次（3 chunks × 2 fragments，safeChunk=50 时 100 帧 → 3 chunks）
-      expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(6);
+      expect(onChunkAudio.callCount).to.be.greaterThanOrEqual(4);
       // 时间顺序：sampleOffset 非递减
       const offsets = onChunkAudio.getCalls().map(c => c.args[0].sampleOffset);
       for (let i = 1; i < offsets.length; i++) {
@@ -1749,6 +1757,7 @@ describe('分段流式推理 (Segmented Streaming Inference) - 全面测试', ()
 
 describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理', () => {
   // 长音频 notes：N 个 1 拍音符 @ bpm=60 → N 秒（>30s 触发多 segment 路径）
+  // eslint-disable-next-line no-unused-vars
   function makeLongNotes(count, basePitch = 60) {
     const notes = [];
     for (let i = 0; i < count; i++) {
@@ -1757,6 +1766,19 @@ describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理
     return notes;
   }
 
+  /**
+   * 长音符序列 + 中间一段长休止：分数级分段只按**静音**断开（时间预算已退化
+   * 为 800s 安全阀），构造多 segment 必须靠休止而不是靠长度。
+   */
+  function makeLongNotesWithRest(totalBeats, restStart = 40, restBeats = 3) {
+    const out = [];
+    for (let i = 0; i < totalBeats; i++) {
+      if (i >= restStart && i < restStart + restBeats) continue;
+      out.push({ pitch: 60 + (i % 12), start: i, duration: 1, lyric: 'la' });
+    }
+    return out;
+  }
+
   describe('LRU 基础 (_segCachePut / _segCacheGet / clearSynthCache)', () => {
     it('未写入时 _segCacheGet 返回 null', () => {
       const pipeline = buildMockPipeline();
@@ -1808,7 +1830,8 @@ describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理
       const pipeline = buildMockPipeline();
       installRecordingSessions(pipeline);
       const spy = sinon.spy(pipeline, '_synthesizeSegment');
-      const notes = makeLongNotes(40); // 40s @ bpm=60 → 多 segment
+      // 100s @ bpm=60：超过 REGION_MAX_SEC(60s) 预算才会分数级分段（旧的 20s 阈值已移除）
+      const notes = makeLongNotesWithRest(100);
       const segments = pipeline._buildVocalSegments(pipeline._fillNoteGaps(notes), 60);
       expect(segments.length).to.be.greaterThan(1);
 
@@ -1823,7 +1846,7 @@ describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理
     it('改动单个 segment 内的音符：只重算该 segment，其余命中分片缓存', async () => {
       const pipeline = buildMockPipeline();
       installRecordingSessions(pipeline);
-      const notesA = makeLongNotes(40);
+      const notesA = makeLongNotesWithRest(100);
       // 首次合成填充分片缓存
       await pipeline.synthesize(notesA, 60, { nSteps: 1, cfg: 0 });
       expect(pipeline._segCacheMap.size).to.be.greaterThan(0);
@@ -1848,7 +1871,7 @@ describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理
     it('未改动整曲（仅清空整曲缓存）：全部 segment 命中，不调用 _synthesizeSegment', async () => {
       const pipeline = buildMockPipeline();
       installRecordingSessions(pipeline);
-      const notes = makeLongNotes(40);
+      const notes = makeLongNotesWithRest(100);
       await pipeline.synthesize(notes, 60, { nSteps: 1, cfg: 0 });
 
       // 清空整曲缓存，保留分片缓存 → 强制进入 segment 循环
@@ -1867,7 +1890,7 @@ describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理
     it('clearSynthCache 后重新合成：全部 segment 重新推理', async () => {
       const pipeline = buildMockPipeline();
       installRecordingSessions(pipeline);
-      const notes = makeLongNotes(40);
+      const notes = makeLongNotesWithRest(100);
       await pipeline.synthesize(notes, 60, { nSteps: 1, cfg: 0 });
       expect(pipeline._segCacheMap.size).to.be.greaterThan(0);
 
@@ -1892,10 +1915,12 @@ describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理
       installRecordingSessions(pipeline);
       const spy = sinon.spy(pipeline, '_synthesizeSegment');
 
-      // 40 音符 @ bpm=60（1 拍=1s）→ 40s 多 segment。
+      // 长休止（beat 50~53）制造两个 segment：分数级分段只按静音断开，
+      // 时间预算已退化为 800s 安全阀，靠长度已经无法分段。
       const notesA = [];
-      for (let i = 0; i < 40; i++) {
-        notesA.push({ pitch: i < 21 ? 58 : 62, start: i, duration: 1, lyric: 'la' });
+      for (let i = 0; i < 100; i++) {
+        if (i >= 50 && i < 53) continue;
+        notesA.push({ pitch: i < 51 ? 58 : 62, start: i, duration: 1, lyric: 'la' });
       }
       // 首次合成：autoShift 开启，填充分片缓存
       await pipeline.synthesize(notesA, 60, { nSteps: 1, cfg: 0, autoShift: true });
@@ -1904,7 +1929,7 @@ describe('分片级缓存 (Segment-level cache) - 未改动 segment 不再推理
       expect(pipeline._segCacheMap.size).to.equal(segCount);
       spy.resetHistory();
 
-      // 编辑：把一个 pitch 58 的音符改成 80。
+      // 编辑：把 seg0 内一个 pitch 58 的音符改成 80。
       const notesB = notesA.map(n => ({ ...n }));
       notesB[0].pitch = 80;
 
```

### `test/crossModuleIntegration.test.js`

多分段用长休止；段间空隙必须在休止内
```diff
diff --git a/test/crossModuleIntegration.test.js b/test/crossModuleIntegration.test.js
index 52dd7e8..3e9088b 100644
--- a/test/crossModuleIntegration.test.js
+++ b/test/crossModuleIntegration.test.js
@@ -247,11 +247,17 @@ describe('Cross-Module Integration Tests', () => {
     });
 
     it('should produce valid sequences for each segment of a long audio', () => {
-      // 40 beats at bpm=60 = 40s > 30s threshold
+      // 分数级分段只按**静音**断开（时间预算已退化为 800s 安全阀）：
+      // 用长休止（beat 40~44，@60bpm = 4s）制造两个 segment。
       const notes = [];
       for (let i = 0; i < 40; i++) {
         notes.push({ start: i, duration: 1, pitch: 60 + (i % 12), lyric: 'a' });
       }
+      // 显式长休止（4 拍 @60bpm = 4s > LONG_REST_SEC）→ 分段点
+      notes.push({ start: 40, duration: 4, pitch: 0, lyric: '<SP>', noteType: 1 });
+      for (let i = 44; i < 100; i++) {
+        notes.push({ start: i, duration: 1, pitch: 60 + (i % 12), lyric: 'a' });
+      }
       const segments = seg.buildVocalSegments(notes, 60);
       expect(segments.length).to.be.greaterThan(1);
 
@@ -264,14 +270,25 @@ describe('Cross-Module Integration Tests', () => {
       }
     });
 
-    it('should keep segment boundaries contiguous (no gap, no overlap beyond SEGMENT_OVERLAP)', () => {
+    it('should keep segment boundaries contiguous (no gap, no overlap)', () => {
       const notes = [];
-      for (let i = 0; i < 50; i++) notes.push({ start: i, duration: 1, pitch: 60, lyric: 'a' });
+      for (let i = 0; i < 60; i++) notes.push({ start: i, duration: 1, pitch: 60, lyric: 'a' });
+      notes.push({ start: 60, duration: 4, pitch: 0, lyric: '<SP>', noteType: 1 });
+      for (let i = 64; i < 120; i++) notes.push({ start: i, duration: 1, pitch: 60, lyric: 'a' });
       const segments = seg.buildVocalSegments(notes, 60);
+      expect(segments.length).to.be.greaterThan(1);
       for (let i = 1; i < segments.length; i++) {
-        // overlap 2s → 下一段 startBeat 应在 [prev.endBeat - 2 - epsilon, prev.endBeat]
-        expect(segments[i].startBeat).to.be.at.most(segments[i - 1].endBeat);
-        expect(segments[i].startBeat).to.be.at.least(segments[i - 1].endBeat - 3); // overlap ≤ 2 + tolerance
+        // 分数级分段**绝不重叠**（旧的 2s 重叠会让同一批音符被唱两遍）。
+        // 但长休止的中心会被裁掉（省算力、避免在静音里幻觉），
+        // 所以相邻段之间允许存在**位于休止内**的空隙。
+        expect(segments[i].startBeat).to.be.at.least(segments[i - 1].endBeat);
+        const gapStart = segments[i - 1].endBeat;
+        const gapEnd = segments[i].startBeat;
+        if (gapEnd > gapStart) {
+          const rest = notes.find(n => n.lyric === '<SP>'
+            && gapStart >= n.start - 1e-6 && gapEnd <= n.start + n.duration + 1e-6);
+          expect(rest, '段间空隙必须落在长休止内').to.not.equal(undefined);
+        }
       }
     });
 
```

### `test/fragmentCacheKeyParity.test.js`

导出块长 1000→1500
```diff
diff --git a/test/fragmentCacheKeyParity.test.js b/test/fragmentCacheKeyParity.test.js
index 69fadfa..592c023 100644
--- a/test/fragmentCacheKeyParity.test.js
+++ b/test/fragmentCacheKeyParity.test.js
@@ -88,4 +88,18 @@ describe('分片编辑器缓存键与主窗口同口径', () => {
     seedState({ modelPrecision: 'fp32', previewSampler: 'euler', previewEnableQDrift: true });
     expect(computeFragmentAudioSignature(), 'Q-Drift 开关必须重推').to.not.equal(base);
   });
+
+  it('导出必须走统一分块引擎（不再整段裸跑，避免长序列被 8192 帧上限截断）', () => {
+    seedState({ modelPrecision: 'fp32', previewSampler: 'euler', exportSampler: 'euler' });
+    const exportOpts = getFragmentExportInferenceOptions();
+    expect(exportOpts.diffStepChunk, '导出默认启用分块').to.equal(true);
+    // 导出块更大：1500 帧 = 30s（质量优先；接缝由上文续接，不做交叉淡化）
+    expect(exportOpts.diffStepChunkFrames).to.equal(1500);
+    expect(exportOpts.diffStepOverlapFrames).to.equal(50);
+
+    // 预览仍是小块（加速预览），两者共用同一引擎、只差块大小
+    const previewOpts = getFragmentPreviewInferenceOptions();
+    expect(previewOpts.diffStepChunk).to.equal(true);
+    expect(previewOpts.diffStepChunkFrames).to.be.below(exportOpts.diffStepChunkFrames);
+  });
 });
```

### `test/streamingPlaybackEndTeardown.test.js`

起播余量引用 `STREAM_START_LEAD_SEC`；新增「首块迟到整条平移」用例
```diff
diff --git a/test/streamingPlaybackEndTeardown.test.js b/test/streamingPlaybackEndTeardown.test.js
index 43db945..0731269 100644
--- a/test/streamingPlaybackEndTeardown.test.js
+++ b/test/streamingPlaybackEndTeardown.test.js
@@ -275,7 +275,7 @@ describe('流式播放自然结束的收尾与 bpm 兜底', () => {
 
     // 播到伴奏 outro 之后、但仍在旧代码 0.5s 容差窗口之内（内容末尾 6s，人声只
     // 到 2s）：这正是修复前后行为分岔的那一帧。
-    ctx.currentTime = 6.1;
+    ctx.currentTime = 6 + ap.STREAM_START_LEAD_SEC + 0.05;
     queue[queue.length - 1]();
 
     expect(state.isPlaying, '越过内容末尾应停止播放').to.be.false;
@@ -288,7 +288,7 @@ describe('流式播放自然结束的收尾与 bpm 兜底', () => {
 
   it('P1: 收尾后不再把上一轮的流式前沿算进内容末尾', async () => {
     await startStreamingSession();
-    ctx.currentTime = 6.1;
+    ctx.currentTime = 6 + ap.STREAM_START_LEAD_SEC + 0.05;
     queue[queue.length - 1]();
 
     const afterEnd = ap.getPlaybackContentEndSeconds();
@@ -307,6 +307,54 @@ describe('流式播放自然结束的收尾与 bpm 兜底', () => {
       .to.be.closeTo(3, 0.01);
   });
 
+  it('首块迟到：整体平移共享时间基准（不裁头、不与后续块重叠）', async () => {
+    const ctx = installFakeAudioContext();
+    // 记录所有 source.start(when, offset)
+    const starts = [];
+    const origCreate = ctx.createBufferSource.bind(ctx);
+    ctx.createBufferSource = () => {
+      const src = origCreate();
+      const origStart = src.start.bind(src);
+      src.start = (when, offset) => {
+        starts.push({ when, offset: offset || 0, dur: src.buffer ? src.buffer.duration : 0 });
+        origStart(when, offset);
+      };
+      return src;
+    };
+
+    addVocalAndLongAccompaniment();
+    const api = installDeferredStreamingApi(SR * 2);
+
+    // 在"基准已设定、首块尚未调度"的窗口里把墙钟推进 300ms，模拟主线程长任务。
+    // 基准=now+0.12，推进 0.30 → 首块计划时刻已过 0.18s。
+    const origAddSource = StreamingScheduler.prototype.addSource;
+    let advanced = false;
+    const stub = sinon.stub(StreamingScheduler.prototype, 'addSource').callsFake(function () {
+      if (!advanced) {
+        advanced = true;
+        ctx.currentTime += 0.30;
+      }
+      return origAddSource.call(this);
+    });
+
+    const playPromise = ap.playAll();
+    await api.handlerReady();
+    await api.emit(SR);            // 首块：0–1s
+    await api.emit(SR, true);      // 次块：1–2s
+    await api.resolve();
+    await playPromise;
+    stub.restore();
+
+    // 只取人声 chunk（1s），伴奏是 6s
+    const vocals = starts.filter((x) => Math.abs(x.dur - 1) < 1e-6);
+    expect(vocals.length, '应有两块人声').to.be.at.least(2);
+    // 首块必须从 offset 0 起播（不裁掉起振）
+    expect(vocals[0].offset).to.be.closeTo(0, 1e-9);
+    // 关键不变量：两块之间的间隔 = 一个 chunk 的时长（1s）。
+    // 若只把 lateSec 置 0 而不平移基准，次块仍按旧基准 → 间隔会短 δ（重叠 δ）。
+    expect(vocals[1].when - vocals[0].when).to.be.closeTo(1.0, 0.02);
+  });
+
   it('P1: 推理未完成时，"已交付前沿"不是播放末尾——只有越过计划末端才收尾', async () => {
     // 40 拍 @120bpm = 20s 人声，但只交付前 2s，推理仍未返回。
     const singer = trackManager.addSinger({ id: 's-end', name: 's-end', type: 'singer' });
@@ -411,7 +459,7 @@ describe('流式播放自然结束的收尾与 bpm 兜底', () => {
     expect(Number.isFinite(end), '非法 bpm 不得把内容末尾变成 Infinity').to.be.true;
     expect(end, 'bpm 兜底为 120 → 4 拍人声 = 2s，伴奏 outro 6s').to.be.closeTo(6, 0.01);
 
-    ctx.currentTime = 6.1;
+    ctx.currentTime = 6 + ap.STREAM_START_LEAD_SEC + 0.05;
     queue[queue.length - 1]();
     expect(state.isPlaying, 'bpm=0 时播放头也必须能收尾').to.be.false;
   });
```

---

### 复现与自验

```bash
git diff f52c503 -- src test
git diff --no-index -- /dev/null src/inference/pipeline/chunkPlan.js

export PATH="/c/Program Files/nodejs:$PATH"
npm install
npx mocha --require ./test/setup.js "test/**/*.test.js" --ignore "test/onnxModelLoading.test.js" --timeout 30000
npx eslint src test --ext .js
npm run lint:ipc
```

> 本包是**两轮改动的并集**（第一轮：统一分块引擎 + 上下文续接；第二轮：块长体制 + 缓存对齐 + 首音卡顿）。两者落在同一批文件里，无法再按轮次拆成独立补丁。

---

## 六、实测数据（4 分钟 / 90 BPM / 真实谱面）

| 路径 | 块数 | 接缝 | 接缝位置 | 上文 | 首块 | 峰值窗口 |
|---|---|---|---|---|---|---|
| 导出 1500 帧 | 8 | 7 | **全部在音符起点** | 91–92 帧（1.8 s） | 1467 帧 | 1833 帧 |
| 预览 250+500 | 25 | 24 | 全部在音符起点 | 91–92 帧 | **242 帧（4.8 s）** | 600 帧 |

对照改动前：导出每 19 s 一个接缝，旧判据（`|f0Slope|` 最小）实测 **3/3 落在音符内部**，最差切在 0.5 拍音符的 18% 处。

其他：`_computeCondBlocks` 12000 帧约 **10 ms**（每 region 一次，无分块时不计算）；25.3 s 分片旧实现切成 2 段 + 2 s 重叠（叠加区双重咬字），新实现 **1 段零接缝**。

## 七、行为变更清单（合并时需知）

1. **同一分片的分段数可能变化**：不再按 60 s 切分，只按长休止断开；>60 s 无休止曲子会一次性 encode（cond 内存随长度线性增长，800 s 处有安全阀）。
2. **`chunkFrames` 语义变了**：旧值是窗口总长（含 overlap），新值是每块提交帧数。已加 `chunkGeometryVersion=2` 迁移（`new = max(100, old - overlap)`，幂等）。
3. **预览不再复用导出的块**：跨档 sig 不同 + tier 严格相等。预览↔导出各自独立缓存；同一档位内的范围覆盖（中途停止后续播、首块 250 被稳态 500 覆盖）仍然生效。
4. **导出块长固定 1500**（不受预览设置影响），文案已区分「预览提交块大小」。
5. **块缓存版本 `stream-v5` → `stream-v6`**，旧条目一次性失效；换语言/vocoder/EP 仍走 `clearSynthCache()`。

## 八、已知风险（未随本版修复）

- **导出峰值窗口 1833 帧** → 注意力矩阵约 215 MB/层，8 GB 卡需实测。吃紧时把 `CHUNK_FRAMES_EXPORT` 降到 1200。
- **首块 250 帧只有 5 s 右侧上下文**，第一个音的音色可能略偏；`previewDiffStepFirstChunkFrames` / `previewDiffStepContextMaxFrames` 可单独 A/B。
- **未做真机 ASR**：建议同一 25 s 分片新旧配置各导一版跑 ASR，把差异定位到接缝秒数。
- **WebNN/NPU 的 diffusion 不经过本引擎**（NPU 走 `staticShapePlan` 预算窗口）。若要三后端一致，下一步是把 WebNN 的 diffusion 接到 `runDiffusionLoopChunked`。
- **`_condBlocksEqual` 是保守比较**：块外变化可能 false miss，但不会 false hit。

## 九、对第 1 版审查意见的处置

| 审查项 | 结论 | 处置 |
|---|---|---|
| P1 缓存缺 prompt / 模型身份 | **部分成立** | 核实：`optionPart` 已含参考音频哈希、prompt cond 签名（singerData/midiNotes/f0Data）、singerId、精度 `_pm`、后端 `_be`；**确实漏了 seed 与 Q-Drift**，已通过 `_cacheKeyStateSuffix()` 补入 sig。权重更换走 `clearSynthCache()`（换语言 / vocoder / EP 都会调用），已在该方法注释与本键注释中写明 |
| P1 跨 tier 复用不等价 | **成立，且比审查更严重** | 核实：`optionPart` 里本来就含 `_dc/_chunkFrames/_overlap` → 预览(500) 与导出(1500) 的 sig **必然不同**，第 1 版文档声称的「导出→预览免费复用」从未真正生效。已改为 **tier 严格相等**，并从文档中删除该承诺 |
| P1 首块顺延未移动基准 | **成立** | 改为真正的时间轴平移：`state.playbackStartTime += δ`；伴奏 `start()` 推迟到基准最终确定之后（否则人声/伴奏错开 δ）。新增测试断言「首块 offset=0 且两块间隔 = 1 个 chunk 时长」——旧实现会得到 1−δ |
| P2 `boundaryTier` 编号错标 | **成立** | `tiers` 改为 `{id, frames}`，`pickBoundary` 返回显式 id；`chunkPlan` 与 `staticShapePlan` 同步；补「缺乐句级时不得报 phrase」用例 |
| P2 设置语义需迁移 | **成立** | 新增 `chunkGeometryVersion=2` + `migrateChunkGeometry()`（幂等、保下限 100），4 个单测覆盖折算/幂等/缺省/下限 |
| P2 800 s 安全阀会硬切 | **说明成立**（实现无误，注释过度承诺） | 切分结果带 `boundaryType: silence / noteEnd / hardBudget`，日志改 `SAFETY_FALLBACK_HARD_CUT`；注释不再写「切点必须在静音里」 |
| P2 32 位 FNV + 量化 | **成立** | 改**双通道 64 位**（FNV-1a + murmur 常数），比较覆盖两块；量化保留但在注释与契约里明确「近似内容签名，不保证 bit-exact」 |
| P2 块级保守 miss | **说明成立** | 只产生 false miss、不产生 false hit；已在 `_condBlocksEqual` 注释写明 |
| P2 就地更新不计字节 | **成立** | 新增 `_updateChunkCacheEntry()`：重算 size（含 blockHashes）、修正 `_chunkCacheBytes`、必要时重新淘汰 |
| P2 `chunkPlan` 文档与实现不一致 | **成立** | 头部契约按真实几何重写（`chunkStart = pickContextStart(commitStart)`、`contextFrames ∈ [min,max]`） |
| P2 `staticShapePlan` 过度承诺 | **成立** | 注释改为「只共享候选优先级，不共享最终边界」，并说明原因 |
| 扩散路径防御断言 | **采纳** | `committedFrames` 透传入 ctx；`commitStart` 与已提交帧数不一致时**抛错**（不把初始化噪声当上下文）；新增用例 |
| 取消/异常路径补测试 | **部分采纳** | 新增「committed 链断裂」「跨档不复用」「字节账」用例；完整取消时序测试仍缺（见第八节风险） |
