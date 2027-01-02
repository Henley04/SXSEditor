const path = require('node:path');
const fs = require('node:fs');
const https = require('node:https');
const http = require('node:http');
const os = require('node:os');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { execFile } = require('node:child_process');
const { URL } = require('node:url');

const MODEL_IDS = {
  fp32: 'syxppp/SoulX-Singer-onnx-directml',
  fp16: 'syxppp/SoulX-Singer-onnx-directml-fp16',
  int8: 'syxppp/SoulX-Singer-onnx-directml-int8',
  'int8-npu': 'syxppp/SoulX-Singer-onnx-directml-int8-dynamic',
  // SiFiGAN ONNX 模型仓库 (FP32 DML 兼容版 + stats)
  sifigan: 'syxppp/sifigan-onnx',
  // FCPE ONNX 模型仓库 (Fully Convolutional Pitch Estimator, 音高 F0 提取)
  fcpe: 'syxppp/FCPE',
  // FCSinger / FCSinger2 单文件 ONNX（BYOL 身份编码器 + 声学模型 + 声码器）
  fcsinger: 'syxppp/FCSinger-onnx',
  fcsinger2: 'syxppp/FCSinger2-onnx',
};

// FCSinger 系列存放在 onnx_models/ 根目录（单文件、仅 FP32）。
const FCSINGER_MODEL_FILES = Object.freeze({
  fcsinger: 'fcsinger_ja_fp32.onnx',
  fcsinger2: 'fcsinger2_ja_fp32.onnx',
});

function getFcsingerLocalFilePath(modelDir, kind) {
  const file = FCSINGER_MODEL_FILES[kind];
  if (!file) return null;
  return path.join(modelDir, file);
}

function getFcsingerFileDownloadUrl(kind, revision) {
  if (!revision) return null;
  const modelId = MODEL_IDS[kind];
  const file = FCSINGER_MODEL_FILES[kind];
  if (!modelId || !file) return null;
  return `${MODELSCOPE_ENDPOINT}/api/v1/models/${modelId}/repo?Revision=${encodeURIComponent(revision)}&FilePath=${encodeURIComponent(file)}`;
}

function getFcsingerVersionPath(modelDir, kind) {
  return path.join(modelDir, `${kind}_version.json`);
}

async function getFcsingerTags(kind) {
  return _fetchTagsCached(MODEL_IDS[kind]);
}

async function getFcsingerRevision(kind) {
  const tags = await getFcsingerTags(kind);
  return getLatestTag(tags) || 'master';
}

function getLocalFcsingerVersion(modelDir, kind) {
  try {
    const data = JSON.parse(fs.readFileSync(getFcsingerVersionPath(modelDir, kind), 'utf-8'));
    return data.version || null;
  } catch (_) { return null; }
}

function getLocalFcsingerRevision(modelDir, kind) {
  try {
    const data = JSON.parse(fs.readFileSync(getFcsingerVersionPath(modelDir, kind), 'utf-8'));
    return data.revision || null;
  } catch (_) { return null; }
}

async function checkFcsingerVersion(modelDir, kind) {
  const localVersion = getLocalFcsingerVersion(modelDir, kind);
  const localRevision = getLocalFcsingerRevision(modelDir, kind);
  let hasModelFiles = false;
  try {
    const fullPath = getFcsingerLocalFilePath(modelDir, kind);
    hasModelFiles = !!fullPath && fs.existsSync(fullPath) && fs.statSync(fullPath).size > 0;
  } catch (_) {}
  return {
    updateAvailable: false,
    localVersion,
    latestVersion: localRevision || localVersion || 'master',
    hasModelFiles,
    localRevision,
    isLatestV0OrNull: true,
  };
}

function saveFcsingerVersion(modelDir, kind, revision) {
  if (!revision) return;
  try {
    _atomicWriteJsonSync(getFcsingerVersionPath(modelDir, kind), {
      version: revision,
      revision,
      model: kind,
      updatedAt: new Date().toISOString(),
    });
    console.log(`[ModelManager] Saved ${kind} ONNX version (revision: ${revision})`);
  } catch (err) {
    console.warn(`[ModelManager] Failed to save ${kind} version:`, err.message);
  }
}

// FCPE 文件的远程仓库路径 → 本地相对路径映射。
// 仓库里 fcpe_model.onnx 位于根目录，但应用统一把该模型放到
// onnx_models/preprocess/ 下（与 rmvpe 等共享预处理模型同目录）。
const FCPE_REMOTE_TO_LOCAL = {
  'fcpe_model.onnx': 'preprocess/fcpe_model.onnx',
};

// JP (Japanese) language-specific model repos
// These contain only the modified models: note_text_encoder, preflow,
// cond_emb and (v3+) diff_step_dml —— 与 JP_MODEL_FILE_MANIFEST 的 4 项一一对应。
const JP_MODEL_IDS = {
  fp16: 'syxppp/SoulX-Singer-onnx-fp16-lora-jp',
};
const DEFAULT_PRECISION = 'fp32';
const MODELSCOPE_ENDPOINT = 'https://modelscope.cn';
const TEMP_SUFFIX = '.download';
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// ===== Model version management =====
// Model versions are determined solely by ModelScope tags (e.g. 'v0', 'v1').
// Downloads always use a specific tag — branch-based downloads ('master')
// are no longer supported. When a model is downloaded, a version.json file
// is written to the precision subdirectory recording the tag. If version.json
// is missing or records 'master' (legacy), an update is flagged as available.
const VERSION_FILE_NAME = 'version.json';

// 分片多线程下载相关常量
const MAX_GLOBAL_CONCURRENCY = 16;
const MIN_FILE_SIZE_FOR_CHUNKING = 16 * 1024 * 1024; // 16MB 以下不分片
const CHUNK_META_SUFFIX = '.download.meta';
const CHUNK_PART_SUFFIX = '.download.part';

/**
 * W7: atomically write a JSON file by writing to a temp file then renaming.
 * A crash mid-write of the direct fs.writeFileSync would leave the file
 * truncated to invalid JSON, and the next read returns {} (lost data).
 * fs.rename is atomic on POSIX; on Windows it's atomic when both files are
 * on the same filesystem (which they are, since the temp is in the same dir).
 */
function _atomicWriteJsonSync(filePath, data) {
  const tmpPath = filePath + '.tmp';
  const content = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, content, 'utf-8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    // Windows can fail with EPERM if an AV scanner has the file open.
    // Retry once after a short sleep, then give up and try direct write.
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    if (e.code === 'EPERM' || e.code === 'EACCES') {
      // Best-effort fallback: direct write (non-atomic, but better than losing data).
      fs.writeFileSync(filePath, content, 'utf-8');
    } else {
      throw e;
    }
  }
}

// 完整性元数据说明（_verifyFileIntegrity 会用到）：
//   size   —— 可选。声明了就做 ±10% 的大小比对（清单里的数值多为四舍五入后的
//             近似值）。未声明时，HTTP 下载路径会用下载前取得的远端
//             Content-Length 精确兜底；两条都没有且也没有 sha256 时只会做
//             "非空"检查，并显式告警（不再静默通过）。
//   sha256 —— 可选。一旦填入即做全量哈希比对（无需改动调用点）。
// 注意：同一 file 在不同 precision 下字节数不同，因此不要为 required 条目
// 硬编码一个"猜"出来的 size；要么从 ModelScope 取真实值，要么留空交给
// 远端 Content-Length 兜底。
const MODEL_FILE_MANIFEST = [
  { filePath: 'note_text_encoder.onnx', required: true },
  { filePath: 'note_text_encoder.onnx.data', required: true },
  { filePath: 'note_pitch_encoder.onnx', required: true },
  { filePath: 'note_pitch_encoder.onnx.data', required: true },
  { filePath: 'note_type_encoder.onnx', required: true },
  { filePath: 'note_type_encoder.onnx.data', required: true },
  { filePath: 'f0_encoder.onnx', required: true },
  { filePath: 'f0_encoder.onnx.data', required: true },
  { filePath: 'preflow.onnx', required: true },
  { filePath: 'preflow.onnx.data', required: true },
  { filePath: 'cond_emb.onnx', required: true },
  { filePath: 'cond_emb.onnx.data', required: true },
  { filePath: 'diff_step_dml.onnx', required: true },
  { filePath: 'vocoder_dml.onnx', required: true },
  // fp16 v4 的 vocoder 是 W16A32：graph 与权重分离，下载器按 <file>.onnx.data 找伴生文件。
  // fp32/int8 是自包含单文件，由 getManifestForPrecision 剔除该条目；
  // v3 及更早的 fp16 若远端没有该文件，会由 filterMissingByRemote 的阶段 1 过滤掉。
  { filePath: 'vocoder_dml.onnx.data', required: true },
  { filePath: 'sifigan_vocoder_dml_fp16.onnx', required: false, size: 0.3 * 1024 * 1024, group: 'sifigan-vocoder' },
  { filePath: 'sifigan_vocoder_dml_fp16.onnx.data', required: false, size: 22.7 * 1024 * 1024, group: 'sifigan-vocoder' },
  { filePath: 'sifigan_vocoder_dml.onnx', required: false, size: 340 * 1024, group: 'sifigan-vocoder' },
  { filePath: 'sifigan_vocoder_dml.onnx.data', required: false, size: 47 * 1024 * 1024, group: 'sifigan-vocoder' },
  { filePath: 'sifigan_stats.joblib', required: false, size: 2.5 * 1024, group: 'sifigan-vocoder' },
  { filePath: 'mel_transform.onnx', required: true },
  { filePath: 'mel_transform.onnx.data', required: true },
  { filePath: 'preprocess/rmvpe_model.onnx', required: true },
  { filePath: 'preprocess/rmvpe_mel.onnx', required: false },
  { filePath: 'preprocess/rosvot_model.onnx', required: false },
  { filePath: 'basic_pitch_model/model.json', required: true },
  { filePath: 'basic_pitch_model/group1-shard1of1.bin', required: true },
];

// ===== SVS model classification (base vs diffusion) =====
// SVS 模型按精度管理需求分为两类：
//   1. base (基础模型): 7 个轻量模型，统一精度检测（probe preflow），共用 isFP16 标志
//      - note_text_encoder / note_pitch_encoder / note_type_encoder / f0_encoder
//      - preflow / cond_emb / mel_transform
//   2. diffusion (扩散模型): 2 个大模型，各自独立精度检测
//      - diff_step_dml (diffStepIsFP16)
//      - vocoder_dml  (vocoderIsFP16)
//
// 这三类模型的精度在 pipeline 中分别用 baseModelsIsFP16 / diffStepIsFP16 /
// vocoderIsFP16 跟踪，互不影响（例如 W16A32 diff_step 回退 FP32 时
// baseModelsIsFP16 仍可为 true）。
//
// 文件夹与版本管理：所有 SVS 模型（base + diffusion）仍共用同一精度子目录
// （fp16/ int8/ int8/optimized_npu/），共用同一 version.json —— 这里只是
// 在代码层面区分模型类别，不改变磁盘布局。
const BASE_SVS_MODEL_FILES = new Set([
  'note_text_encoder.onnx',
  'note_pitch_encoder.onnx',
  'note_type_encoder.onnx',
  'f0_encoder.onnx',
  'preflow.onnx',
  'cond_emb.onnx',
  'mel_transform.onnx',
]);

// diff_step 有 _dml 与非 _dml 两种导出变体（后者为 JP v1/v2 旧包回退用），
// 以及 int8 目录下 QDIT 量化的新模型 diffstep.onnx（cond=1024 + bool mask）。
const DIFF_STEP_MODEL_FILES = new Set([
  'diff_step_dml.onnx',
  'diff_step.onnx',
  'diffstep.onnx',
]);

// vocoder 有 _dml 与非 _dml 两种导出变体（后者为 DML 不兼容时的回退）
const VOCODER_MODEL_FILES = new Set([
  'vocoder_dml.onnx',
  'vocoder.onnx',
]);

/**
 * 判断是否为 SVS 基础模型文件（除 vocoder 和 diffstep 外的 SVS 模型）。
 * 基础模型共用 preflow probe 检测精度（baseModelsIsFP16）。
 */
function isBaseSvsModelFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  // 排除 .onnx.data 外部数据文件（基础模型的 .data 与 .onnx 同名）
  const baseName = filePath.replace(/\.onnx\.data$/, '.onnx');
  return BASE_SVS_MODEL_FILES.has(baseName);
}

/**
 * 判断是否为 diff_step 模型文件（独立精度检测 diffStepIsFP16）。
 */
function isDiffStepModelFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const baseName = filePath.replace(/\.onnx\.data$/, '.onnx');
  return DIFF_STEP_MODEL_FILES.has(baseName);
}

/**
 * 判断是否为 vocoder 模型文件（独立精度检测 vocoderIsFP16）。
 * 注意：SiFiGAN 变体（sifigan_vocoder_*）不属于此类别，SiFiGAN 由
 * sifiganPrecision 单独管理，与主模型精度完全解耦。
 */
function isVocoderModelFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const baseName = filePath.replace(/\.onnx\.data$/, '.onnx');
  return VOCODER_MODEL_FILES.has(baseName);
}

// JP language models: fine-tuned files (note_text_encoder + preflow + cond_emb + diff_step_dml).
// All four are required for correct JP inference (v3+): cond_emb must match the
// JP fine-tuned preflow+embedding, and diff_step_dml must contain the merged
// DiffLlama LoRA weights for proper JP acoustic modeling.
const JP_MODEL_FILE_MANIFEST = [
  { filePath: 'note_text_encoder.onnx', required: true },
  { filePath: 'preflow.onnx', required: true },
  { filePath: 'cond_emb.onnx', required: true },
  // diff_step_dml.onnx: v3+ 日语微调对 22 层 DiffLlama attention 注入了 LoRA，
  // 合并后的 cfm_decoder 权重必须随 JP 模式切换才能让 DiffLlama LoRA 生效。
  // v1/v2 仅微调 preflow+cond_emb，此文件可选；v3+ 必需。
  { filePath: 'diff_step_dml.onnx', required: true },
  // note_pitch_encoder is intentionally NOT in this manifest: JP LoRA shares
  // the base model's pitch encoder (MIDI pitch is language-agnostic).
];

function getModelId(precision) {
  if (precision && precision in MODEL_IDS) return MODEL_IDS[precision];
  return MODEL_IDS[DEFAULT_PRECISION];
}

function isPrecisionDownloadable(precision) {
  const id = MODEL_IDS[precision];
  return id && id.length > 0;
}

function getJpModelId(precision) {
  return JP_MODEL_IDS[precision] || JP_MODEL_IDS[DEFAULT_PRECISION] || null;
}

const PRECISION_SUBDIR_PRECESIONS = new Set(['int8', 'fp16', 'int8-npu']);

const PRECISION_SUBDIR_MAP = {
  'int8': 'int8',
  'fp16': 'fp16',
  'int8-npu': path.join('int8', 'optimized_npu'),
};

// 这些精度的全部模型都把外部数据自包含到 .onnx 中（int8-npu 当前没有 .data）。
const PRECISION_NO_EXTERNAL_DATA = new Set(['int8-npu']);

// vocoder 外部数据的精度差异（issue #44）：
//   · fp16 v4：vocoder_dml.onnx 是 graph，权重在同名 .onnx.data 里；
//   · fp32 v2：vocoder_dml.onnx 是 1,053,635,812 字节的自包含单文件，远端没有 .data；
//   · int8 v2：vocoder_dml.onnx 同样是自包含单文件，远端没有 .data。
// 本地校验若仍按基础清单要求 .data，会永远报 "Missing ... vocoder_dml.onnx.data"，
// 下载器按远端清单过滤掉它后，下一次启动又报缺失，形成下载死循环。
// 基础清单保留该条目给 fp16；这里按精度把不适用的条目剔除。
const PRECISION_NO_VOCODER_EXTERNAL_DATA = new Set(['fp32', 'int8']);

// 注意：这里的精度过滤只用于离线/远端不可用时的兜底。在线检查与下载
// （checkMissingFilesAsync / filterMissingByRemote）始终以 ModelScope
// 实际文件列表为准：远端有就下，没有就不要求。
function getManifestForPrecision(precision) {
  let manifest = MODEL_FILE_MANIFEST;
  if (PRECISION_NO_EXTERNAL_DATA.has(precision)) {
    manifest = manifest.filter(f => !f.filePath.endsWith('.onnx.data'));
  }
  if (PRECISION_NO_VOCODER_EXTERNAL_DATA.has(precision)) {
    manifest = manifest.filter(f => f.filePath !== 'vocoder_dml.onnx.data');
  }
  return manifest;
}

function isSvsModelFile(filePath) {
  return !filePath.startsWith('preprocess/') && !filePath.startsWith('basic_pitch_model/');
}

function getLocalFilePath(baseDir, filePath, precision) {
  if (precision && PRECISION_SUBDIR_PRECESIONS.has(precision) && isSvsModelFile(filePath)) {
    const subdir = PRECISION_SUBDIR_MAP[precision] || precision;
    return path.join(baseDir, subdir, filePath);
  }
  return path.join(baseDir, filePath);
}

/**
 * Get the local file path for a JP language model.
 * JP models are stored in a JP subdirectory under the precision directory.
 * e.g., onnx_models/fp16/JP/note_text_encoder.onnx
 */
function getJpLocalFilePath(baseDir, filePath, precision) {
  if (precision && PRECISION_SUBDIR_PRECESIONS.has(precision) && isSvsModelFile(filePath)) {
    const subdir = PRECISION_SUBDIR_MAP[precision] || precision;
    return path.join(baseDir, subdir, 'JP', filePath);
  }
  return path.join(baseDir, 'JP', filePath);
}

// 缓存 checkJpModelsExist 结果，避免每次日文合成时 4 次 fs.statSync 阻塞主线程。
// 通过 invalidateJpModelsCache() 在 JP 模型下载/删除后失效。
const _jpModelsExistCache = new Map(); // key: `${baseDir}|${precision}` → boolean

/**
 * Check if JP models are available for the given precision.
 * 结果会被缓存直到 invalidateJpModelsCache() 被调用。
 */
function checkJpModelsExist(baseDir, precision) {
  const cacheKey = `${baseDir}|${precision}`;
  if (_jpModelsExistCache.has(cacheKey)) {
    return _jpModelsExistCache.get(cacheKey);
  }
  const manifest = JP_MODEL_FILE_MANIFEST;
  let allExist = true;
  for (const file of manifest) {
    const fullPath = getJpLocalFilePath(baseDir, file.filePath, precision);
    try {
      const stats = fs.statSync(fullPath);
      if (stats.size <= 0) { allExist = false; break; }
    } catch (_) {
      allExist = false; break;
    }
  }
  _jpModelsExistCache.set(cacheKey, allExist);
  return allExist;
}

/**
 * 失效 JP 模型存在性缓存。在 JP 模型下载完成或删除后调用。
 * 不传参数时清空全部缓存。
 */
function invalidateJpModelsCache(baseDir, precision) {
  if (baseDir && precision) {
    _jpModelsExistCache.delete(`${baseDir}|${precision}`);
  } else {
    _jpModelsExistCache.clear();
  }
}

function getFileDownloadUrl(filePath, precision, revision) {
  if (!revision) return null;
  // Preprocess and basic_pitch models use int8 repo (dynamic shapes),
  // not int8-npu repo (static shapes with fixed input dimensions)
  const effectivePrecision = (!isSvsModelFile(filePath) && precision === 'int8-npu') ? 'int8' : precision;
  const modelId = getModelId(effectivePrecision);
  if (!modelId) return null;  // precision not yet available for download
  const encoded = encodeURIComponent(filePath);
  return `${MODELSCOPE_ENDPOINT}/api/v1/models/${modelId}/repo?Revision=${encodeURIComponent(revision)}&FilePath=${encoded}`;
}

/**
 * 列出 ModelScope 仓库中所有 blob 文件的路径。
 * 用于智能检测远程模型是「分开的 onnx+data」还是「单 onnx 文件」。
 *
 * 策略：
 *   1. 首选查询指定 revision（如 v1）的文件列表
 *   2. 若该 revision 返回空（部分 tag 的 Files 字段为 null），
 *      回退到 master 分支查询（文件结构通常一致）
 *   3. 若仍失败，返回 null —— 调用方应回退到本地硬编码清单
 *
 * @param {string} modelId  ModelScope 仓库 ID（如 'syxppp/SoulX-Singer-onnx-directml-fp16'）
 * @param {string} revision tag 名（如 'v1'）
 * @returns {Promise<Set<string>|null>} 文件路径集合，null 表示无法确定
 */
// 远程文件列表缓存：一次启动流程里 checkMissingFilesAsync 与下载前过滤会
// 各查一次同一个 tag，缓存后只发一轮请求。失败结果不缓存，下次仍可重试。
const REMOTE_FILE_LIST_TTL_MS = 5 * 60 * 1000;
const _remoteFileListCache = new Map();

async function listModelFiles(modelId, revision) {
  if (!modelId || !revision) return null;
  const fetch = async (rev) => {
    const cacheKey = `${modelId}|${rev}`;
    const cached = _remoteFileListCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.files;
    // Recursive=true is required so subdirectory files (preprocess/*.onnx,
    // basic_pitch_model/*) are included. Without it ModelScope only returns
    // root-level blobs, causing required manifest files in subdirectories
    // to be wrongly skipped by filterMissingByRemote.
    const url = `${MODELSCOPE_ENDPOINT}/api/v1/models/${modelId}/repo/files?Revision=${encodeURIComponent(rev)}&Recursive=true`;
    const data = await _fetchModelScopeJson(url);
    if (data && data.Success && data.Data && Array.isArray(data.Data.Files)) {
      const set = new Set();
      for (const f of data.Data.Files) {
        if (f && f.Type === 'blob' && typeof f.Path === 'string') {
          set.add(f.Path);
        }
      }
      _remoteFileListCache.set(cacheKey, {
        files: set,
        expiresAt: Date.now() + REMOTE_FILE_LIST_TTL_MS,
      });
      return set;
    }
    return null;
  };
  // 1. 指定 revision
  let files = null;
  try { files = await fetch(revision); } catch (_) { files = null; }
  if (files && files.size > 0) return files;
  // 2. 回退 master（仅当 revision 本身不是 master 时）
  if (revision !== 'master') {
    console.warn(`[ModelManager] Remote file list for revision "${revision}" empty/unavailable (${modelId}), falling back to master branch`);
    try { files = await fetch('master'); } catch (_) { files = null; }
    if (files && files.size > 0) return files;
  }
  // 3. 无法确定 —— 调用方将回退到本地硬编码清单
  console.warn(`[ModelManager] Remote file list unavailable for ${modelId} (revision "${revision}" and master both empty), falling back to local manifest`);
  return null;
}

/**
 * 根据 ModelScope 远程文件列表，智能调整缺失文件清单：
 *
 * 1. 过滤：移除远程不存在的文件（如「单 onnx 文件」仓库中清单里的 .onnx.data）
 * 2. 补充：对于清单中缺失的 .onnx 文件，若远程存在对应 .onnx.data 且本地也没有，
 *          则将 .onnx.data 加入下载列表（「连带 data 一起下载」）
 *
 * 这让下载逻辑不再依赖硬编码的 PRECISION_NO_EXTERNAL_DATA：
 *   - 若远程存在 xxx.onnx 与 xxx.onnx.data → 保留两者（连带下载）
 *   - 若远程只有 xxx.onnx（权重自包含）→ 移除 xxx.onnx.data，避免下载失败
 *   - 若清单因 PRECISION_NO_EXTERNAL_DATA 过滤了 data，但远程实际有 data → 补回
 *
 * 注意：preprocess/ 与 basic_pitch_model/ 前缀的文件使用 int8 仓库，
 *       而主 SVS 模型文件使用 precision 对应的仓库，因此需要分别查询。
 *
 * 容错：若远程文件列表获取失败（返回 null），返回原清单不变，
 *       回退到当前硬编码清单行为。
 *
 * @param {Array} missingFiles  缺失文件数组（元素含 filePath 字段）
 * @param {string} modelDir     模型根目录（用于检查本地 data 文件是否存在）
 * @param {string} precision    当前精度
 * @param {string} revision     ModelScope tag
 * @returns {Promise<{files: Array, remoteAvailable: boolean}>}
 *          调整后的缺失文件数组，以及远程列表是否至少有一个仓库可用。
 */
async function filterMissingByRemoteDetailed(missingFiles, modelDir, precision, revision) {
  if (!missingFiles || missingFiles.length === 0) {
    return { files: missingFiles || [], remoteAvailable: true };
  }

  // 主 SVS 模型仓库（precision 对应）与 preprocess/basic_pitch 仓库（int8）可能不同，
  // 分别查询。int8-npu 的 preprocess/basic_pitch 走 int8 仓库（getFileDownloadUrl 逻辑）。
  const svsModelId = getModelId(precision);
  const auxPrecision = precision === 'int8-npu' ? 'int8' : precision;
  const auxModelId = getModelId(auxPrecision);
  const sameRepo = !auxModelId || auxModelId === svsModelId;

  const [svsSet, auxSetRaw] = await Promise.all([
    svsModelId ? listModelFiles(svsModelId, revision) : Promise.resolve(null),
    auxModelId && !sameRepo ? listModelFiles(auxModelId, revision) : Promise.resolve(null),
  ]);
  // 仓库相同时复用同一结果
  const auxSet = sameRepo ? svsSet : auxSetRaw;

  // 两个列表都拿不到 → 回退到原清单
  if (!svsSet && !auxSet) {
    console.warn('[ModelManager] Remote file list unavailable for both SVS and aux repos, falling back to local manifest as-is');
    return { files: missingFiles, remoteAvailable: false };
  }

  // 阶段 1：过滤掉远程不存在的文件
  const filtered = [];
  const skipped = [];
  // 预先检测单仓库回退场景（避免在循环内重复打印 warn）
  const hasSvsFiles = missingFiles.some(f => isSvsModelFile(f.filePath));
  const hasAuxFiles = missingFiles.some(f => !isSvsModelFile(f.filePath));
  if (hasSvsFiles && !svsSet) {
    console.warn(`[ModelManager] SVS remote file list unavailable (${svsModelId}), keeping SVS files from manifest without filtering`);
  }
  if (hasAuxFiles && !auxSet) {
    console.warn(`[ModelManager] Aux remote file list unavailable (${auxModelId}), keeping aux files from manifest without filtering`);
  }
  for (const file of missingFiles) {
    const isSvs = isSvsModelFile(file.filePath);
    const remoteSet = isSvs ? svsSet : auxSet;
    if (!remoteSet) {
      // 该仓库的远程列表拿不到 → 保留原文件（不因探测失败而丢弃）
      filtered.push(file);
      continue;
    }
    if (remoteSet.has(file.filePath)) {
      filtered.push(file);
    } else {
      skipped.push(file.filePath);
    }
  }

  // 阶段 2：补充远程存在但清单中没有的 .onnx.data（连带 data 一起下载）
  // 典型场景：int8-npu 的 PRECISION_NO_EXTERNAL_DATA 过滤了所有 data，
  // 但远程实际有小模型的 data 文件 → 补回
  const existingPaths = new Set(filtered.map(f => f.filePath));
  const added = [];
  for (const file of filtered) {
    // 只对 .onnx 文件（非 .onnx.data 自身）检查是否有配套 data
    if (!file.filePath.endsWith('.onnx')) continue;
    const dataPath = file.filePath + '.data';
    if (existingPaths.has(dataPath)) continue; // 已在列表中
    const isSvs = isSvsModelFile(file.filePath);
    const remoteSet = isSvs ? svsSet : auxSet;
    if (!remoteSet || !remoteSet.has(dataPath)) continue; // 远程没有 data
    // 检查本地是否已有该 data 文件（避免重复下载）
    const localDataPath = getLocalFilePath(modelDir, dataPath, precision);
    let localExists = false;
    try {
      const stats = fs.statSync(localDataPath);
      if (stats.size > 0) localExists = true;
    } catch (_) {}
    if (localExists) continue;
    // 远程有 data 且本地缺失 → 连带下载
    added.push({ ...file, filePath: dataPath, required: true });
    existingPaths.add(dataPath);
  }

  if (skipped.length > 0) {
    console.log(`[ModelManager] Remote check: skipped ${skipped.length} file(s) not present on ModelScope:`, skipped);
  }
  if (added.length > 0) {
    console.log(`[ModelManager] Remote check: added ${added.length} external data file(s) for bundled download:`, added.map(f => f.filePath));
  }
  // 只有"所有涉及到的仓库列表都拿到了"才算完整远程结果。缺少任何一个仓库
  // 的列表时，该仓库下的文件会按原清单保留，不能据此断言远端已无该文件。
  const remoteComplete = (!hasSvsFiles || !!svsSet) && (!hasAuxFiles || !!auxSet);
  return { files: filtered.concat(added), remoteAvailable: remoteComplete };
}

/**
 * 包装 filterMissingByRemoteDetailed，保持原有调用方拿数组的行为。
 */
async function filterMissingByRemote(missingFiles, modelDir, precision, revision) {
  const { files } = await filterMissingByRemoteDetailed(missingFiles, modelDir, precision, revision);
  return files;
}

/**
 * Get the download URL for a JP language model file.
 */
function getJpFileDownloadUrl(filePath, precision, revision) {
  if (!revision) return null;
  const modelId = getJpModelId(precision);
  if (!modelId) return null;
  const encoded = encodeURIComponent(filePath);
  return `${MODELSCOPE_ENDPOINT}/api/v1/models/${modelId}/repo?Revision=${encodeURIComponent(revision)}&FilePath=${encoded}`;
}

/**
 * Get the download URL for a SiFiGAN model file.
 * SiFiGAN files live in their own ModelScope repo (MODEL_IDS.sifigan)
 * and are stored at the root of onnx_models/ (not in precision subdirs).
 */
function getSifiganFileDownloadUrl(filePath, revision) {
  if (!revision) return null;
  const modelId = MODEL_IDS.sifigan;
  if (!modelId) return null;
  const encoded = encodeURIComponent(filePath);
  return `${MODELSCOPE_ENDPOINT}/api/v1/models/${modelId}/repo?Revision=${encodeURIComponent(revision)}&FilePath=${encoded}`;
}

/**
 * Get the download URL for a FCPE model file.
 * FCPE files live in their own ModelScope repo (MODEL_IDS.fcpe).
 * The remote repo path (e.g. 'fcpe_model.onnx') maps to a local relative
 * path under onnx_models/ (e.g. 'preprocess/fcpe_model.onnx') — see
 * FCPE_REMOTE_TO_LOCAL.
 */
function getFcpeFileDownloadUrl(filePath, revision) {
  if (!revision) return null;
  const modelId = MODEL_IDS.fcpe;
  if (!modelId) return null;
  if (!(filePath in FCPE_REMOTE_TO_LOCAL)) return null;
  const encoded = encodeURIComponent(filePath);
  return `${MODELSCOPE_ENDPOINT}/api/v1/models/${modelId}/repo?Revision=${encodeURIComponent(revision)}&FilePath=${encoded}`;
}

// ===== ModelScope tag (version) listing =====
// ModelScope model repos are git-based. Downloads are tag-only — the default
// branch ('master') is NOT used. Tags represent specific released versions
// (e.g. 'v0', 'v1', 'v2').
// The revisions API: GET /api/v1/models/{model_id}/revisions
//   → { Data: { RevisionMap: { Branches: [...], Tags: [...] } } }
// Only tags are surfaced as selectable versions; branches are NOT shown.

/**
 * Fetch a JSON document from ModelScope API via GET request.
 * Returns parsed JSON object or null on failure.
 */
async function _fetchModelScopeJson(url) {
  try {
    const { response } = await resolveRedirects(url, 5, 'GET');
    const chunks = [];
    for await (const chunk of response) {
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString('utf-8');
    return JSON.parse(body);
  } catch (err) {
    console.warn('[ModelManager] ModelScope API request failed:', err.message);
    return null;
  }
}

/**
 * Extract tag names from a ModelScope revisions API response.
 * Returns an array of tag name strings (e.g. ['v2', 'v1.0']).
 * Returns [] if no tags exist or the response shape is unexpected.
 */
function _extractTags(data) {
  if (!data || !data.Success || !data.Data) return [];
  const revisionMap = (data.Data.RevisionMap) || {};
  const tags = Array.isArray(revisionMap.Tags) ? revisionMap.Tags : [];
  return tags
    .map((t) => (t && typeof t === 'object' && t.Revision) ? t.Revision : null)
    .filter((t) => typeof t === 'string' && t.length > 0);
}

// ===== P14: 版本检查缓存 =====
// checkModelVersion 会被资源管理器/更新检查反复调用，每次都要：
//   1. 实时请求 ModelScope revisions API（跨网络，~100ms~数秒）；
//   2. 同步 stat 整个 precision 的 manifest（10+ 次 fs.statSync 阻塞主线程）。
// 这里加两层缓存：
//   · tags 缓存：按 modelId 缓存 TTL 3 分钟（1~5 分钟区间）；请求失败不缓存，
//     避免一次网络抖动把"看起来没有新版本"钉住。
//   · 文件存在性缓存：按 `${modelDir}|${precision}` 缓存 checkMissingFiles 结果，
//     失效条件是相关目录的 mtime 变化（下载/删除都会更新目录 mtime），因此
//     下载完成后无需显式失效也能自愈；invalidateModelCache() 用于强制刷新。
const TAGS_CACHE_TTL_MS = 3 * 60 * 1000;
const _tagsCache = new Map(); // modelId → { at, tags }
const _modelFilesCache = new Map(); // `${modelDir}|${precision}` → { sig, result }

async function _fetchTagsCached(modelId) {
  if (!modelId) return [];
  const now = Date.now();
  const hit = _tagsCache.get(modelId);
  if (hit && now - hit.at < TAGS_CACHE_TTL_MS) {
    return hit.tags;
  }
  const url = `${MODELSCOPE_ENDPOINT}/api/v1/models/${modelId}/revisions`;
  const data = await _fetchModelScopeJson(url);
  const tags = _extractTags(data);
  // 仅缓存成功响应；失败（data === null）保持原语义：下次调用重试。
  if (data) _tagsCache.set(modelId, { at: now, tags });
  return tags;
}

/**
 * 精度目录的 mtime 签名。下载/删除文件会改变所在目录的 mtime，因此它足以
 * 判断"文件集合可能变了"。只 stat 若干目录，而不是整个 manifest。
 */
function _modelDirsSignature(modelDir, precision) {
  const manifest = getManifestForPrecision(precision);
  const dirs = new Set();
  for (const file of manifest) {
    if (!file.required) continue;
    dirs.add(path.dirname(getLocalFilePath(modelDir, file.filePath, precision)));
  }
  let sig = '';
  for (const dir of [...dirs].sort()) {
    try {
      sig += `${dir}:${fs.statSync(dir).mtimeMs};`;
    } catch (_) {
      sig += `${dir}:-;`;
    }
  }
  return sig;
}

/** checkMissingFiles 的缓存版本，仅在 checkModelVersion 中使用（下载流程必须走实时版本）。 */
function _checkMissingFilesCached(modelDir, precision) {
  const key = `${modelDir}|${precision}`;
  const sig = _modelDirsSignature(modelDir, precision);
  const hit = _modelFilesCache.get(key);
  if (hit && hit.sig === sig) return hit.result;
  const result = checkMissingFiles(modelDir, precision);
  _modelFilesCache.set(key, { sig, result });
  return result;
}

/**
 * 清空版本检查缓存。下载完成/删除模型后可调用；不调用也会因目录 mtime
 * 变化而自然失效。
 */
function invalidateModelCache() {
  _tagsCache.clear();
  _modelFilesCache.clear();
}

/**
 * Fetch available tags (versions) for a main model precision from ModelScope.
 * Returns an array of tag names, e.g. ['v2', 'v1.0']. On failure returns [].
 * The default (latest, no tag) is represented separately as 'master'.
 */
async function getModelTags(precision) {
  return _fetchTagsCached(getModelId(precision));
}

/**
 * Fetch available tags for a JP model precision from ModelScope.
 */
async function getJpModelTags(precision) {
  return _fetchTagsCached(getJpModelId(precision));
}

/**
 * Fetch available tags for the SiFiGAN model from ModelScope.
 */
async function getSifiganTags() {
  return _fetchTagsCached(MODEL_IDS.sifigan);
}

/**
 * Resolve the revision to use when downloading FCPE.
 * The FCPE repo has no version tags — only the default 'master' branch — so
 * this returns the latest tag if any tag exists, otherwise falls back to
 * 'master' (which the download API accepts as a branch reference).
 */
async function getFcpeRevision() {
  const tags = await getFcpeTags();
  return getLatestTag(tags) || 'master';
}

/**
 * Fetch available tags for the FCPE model from ModelScope.
 * Currently the FCPE repo publishes no tags, so this typically returns [].
 */
async function getFcpeTags() {
  return _fetchTagsCached(MODEL_IDS.fcpe);
}

// ===== Version management functions =====

/**
 * Get the path to the version.json file for a given precision.
 * fp32 → modelDir/version.json
 * fp16 → modelDir/fp16/version.json
 * int8 → modelDir/int8/version.json
 * int8-npu → modelDir/int8/optimized_npu/version.json
 */
function getModelVersionPath(modelDir, precision) {
  if (precision && PRECISION_SUBDIR_PRECESIONS.has(precision)) {
    const subdir = PRECISION_SUBDIR_MAP[precision] || precision;
    return path.join(modelDir, subdir, VERSION_FILE_NAME);
  }
  return path.join(modelDir, VERSION_FILE_NAME);
}

/**
 * Get the path to the version.json file for JP models.
 * fp16 → modelDir/fp16/JP/version.json
 */
function getJpModelVersionPath(modelDir, precision) {
  if (precision && PRECISION_SUBDIR_PRECESIONS.has(precision)) {
    const subdir = PRECISION_SUBDIR_MAP[precision] || precision;
    return path.join(modelDir, subdir, 'JP', VERSION_FILE_NAME);
  }
  return path.join(modelDir, 'JP', VERSION_FILE_NAME);
}

/**
 * Get the path to the SiFiGAN version file.
 * SiFiGAN lives at the root of onnx_models/, uses a dedicated file to avoid
 * collision with the main model version.json.
 */
function getSifiganVersionPath(modelDir) {
  return path.join(modelDir, 'sifigan_version.json');
}

/**
 * Normalize a version string into an array of integers.
 * Handles 'v' prefix (e.g. 'v1' → [1]) and dot-separated segments
 * (e.g. '1.0.0' → [1, 0, 0], 'v2.1' → [2, 1]).
 */
function _normalizeVersion(v) {
  return String(v)
    .replace(/^v/i, '')
    .split('.')
    .map(n => parseInt(n, 10) || 0);
}

/**
 * Compare two version strings (e.g. '1.0.0' vs '1.2.0', 'v0' vs 'v1').
 * Returns: -1 if a < b, 0 if a == b, 1 if a > b
 */
function compareVersions(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const pa = _normalizeVersion(a);
  const pb = _normalizeVersion(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  return 0;
}

/**
 * Pick the latest tag from a list of ModelScope version tags.
 * Tags are expected in 'v0', 'v1', ... format. Non-matching tags are ignored.
 * Returns the latest tag string (e.g. 'v2'), or null if none match.
 */
function getLatestTag(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return null;
  const valid = tags.filter(t => typeof t === 'string' && /^v?\d+/i.test(t));
  if (valid.length === 0) return null;
  valid.sort((a, b) => compareVersions(b, a)); // descending
  return valid[0];
}

/**
 * Read the local model version for a given precision.
 * Returns the version string (e.g. '1.0.0'), or null if version.json
 * does not exist (treated as a legacy model).
 */
function getLocalModelVersion(modelDir, precision) {
  const versionPath = getModelVersionPath(modelDir, precision);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.version || null;
  } catch (_) {
    return null;
  }
}

/**
 * Read the local model revision (ModelScope tag) for a given precision.
 * Returns the tag name (e.g. 'v1'), or null if not recorded.
 * A 'master' value indicates a legacy branch-based install.
 */
function getLocalModelRevision(modelDir, precision) {
  const versionPath = getModelVersionPath(modelDir, precision);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.revision || null;
  } catch (_) {
    return null;
  }
}

/**
 * Check if a model update is available for the given precision.
 * - Legacy models (no version.json or revision='master') are flagged for
 *   update as soon as any remote version tag exists. The latest tag is also
 *   fetched so the UI can display the version the user would update to.
 * - Tag-based installs (e.g. 'v1') are compared against the latest remote tag.
 * - Network failures do NOT flag an update (avoids false positives), but for
 *   legacy models the update flag stays true (legacy always needs updating).
 * Returns { updateAvailable, localVersion, latestVersion, hasModelFiles, localRevision }
 */
async function checkModelVersion(modelDir, precision) {
  const localVersion = getLocalModelVersion(modelDir, precision);
  const localRevision = getLocalModelRevision(modelDir, precision);
  // P14: 走缓存（目录 mtime 签名失效），避免每次版本检查都同步 stat 整个 manifest。
  const { existing } = _checkMissingFilesCached(modelDir, precision);
  const hasModelFiles = existing.length > 0;

  let updateAvailable = false;
  let latestVersion = null;

  if (hasModelFiles) {
    const isLegacy = !localVersion || !localRevision || localRevision === 'master';
    if (isLegacy) {
      // Legacy model: flag for update only when a real remote version exists.
      // v0 or null latestVersion means no meaningful update (v0 is the
      // initial/legacy version with the same content), so we do NOT notify.
      updateAvailable = true;
      try {
        const tags = await getModelTags(precision);
        latestVersion = getLatestTag(tags);
      } catch (err) {
        console.warn(`[ModelManager] Failed to fetch remote tags for legacy ${precision}:`, err.message);
      }
    } else {
      // Specific tag installed → fetch remote tags and compare
      try {
        const tags = await getModelTags(precision);
        latestVersion = getLatestTag(tags);
        if (latestVersion && compareVersions(localRevision, latestVersion) < 0) {
          updateAvailable = true;
        }
      } catch (err) {
        console.warn(`[ModelManager] Failed to fetch remote tags for ${precision}:`, err.message);
      }
    }
  }

  // v0 or null latest means no real update available — v0 is the initial
  // version whose content is identical to legacy installs. Suppress the
  // update flag even for legacy models to avoid false notifications.
  const isLatestV0OrNull = !latestVersion || latestVersion === 'v0';
  if (isLatestV0OrNull) {
    updateAvailable = false;
  }

  return {
    updateAvailable,
    localVersion,
    latestVersion,
    hasModelFiles,
    localRevision,
    isLatestV0OrNull,
  };
}

/**
 * Save the model version to version.json after a successful download.
 * revision is the ModelScope tag (e.g. 'v1') that was downloaded.
 * The version field mirrors the revision so checkModelVersion can compare
 * localRevision against the latest remote tag.
 */
function saveModelVersion(modelDir, precision, revision) {
  if (!revision) {
    console.warn(`[ModelManager] saveModelVersion: revision is required`);
    return;
  }
  const versionPath = getModelVersionPath(modelDir, precision);
  try {
    const dir = path.dirname(versionPath);
    fs.mkdirSync(dir, { recursive: true });
    const data = {
      version: revision,
      precision,
      revision,
      updatedAt: new Date().toISOString(),
    };
    _atomicWriteJsonSync(versionPath, data);
    console.log(`[ModelManager] Saved version ${revision} (revision: ${revision}) for precision ${precision}`);
  } catch (err) {
    console.warn(`[ModelManager] Failed to save version for ${precision}:`, err.message);
  }
}

// ===== JP model version management =====

function getLocalJpModelVersion(modelDir, precision) {
  const versionPath = getJpModelVersionPath(modelDir, precision);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.version || null;
  } catch (_) {
    return null;
  }
}

function getLocalJpModelRevision(modelDir, precision) {
  const versionPath = getJpModelVersionPath(modelDir, precision);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.revision || null;
  } catch (_) {
    return null;
  }
}

async function checkJpModelVersion(modelDir, precision) {
  const localVersion = getLocalJpModelVersion(modelDir, precision);
  const localRevision = getLocalJpModelRevision(modelDir, precision);
  const hasModelFiles = checkJpModelsExist(modelDir, precision);

  let updateAvailable = false;
  let latestVersion = null;

  if (hasModelFiles) {
    const isLegacy = !localVersion || !localRevision || localRevision === 'master';
    if (isLegacy) {
      // Legacy JP model: flag for update only when a real remote version
      // exists. v0 or null latestVersion means no meaningful update.
      updateAvailable = true;
      try {
        const tags = await getJpModelTags(precision);
        latestVersion = getLatestTag(tags);
      } catch (err) {
        console.warn(`[ModelManager] Failed to fetch remote JP tags for legacy ${precision}:`, err.message);
      }
    } else {
      // Specific tag installed → fetch remote tags and compare
      try {
        const tags = await getJpModelTags(precision);
        latestVersion = getLatestTag(tags);
        if (latestVersion && compareVersions(localRevision, latestVersion) < 0) {
          updateAvailable = true;
        }
      } catch (err) {
        console.warn(`[ModelManager] Failed to fetch remote JP tags for ${precision}:`, err.message);
      }
    }
  }

  // v0 or null latest means no real update available — suppress notification
  // even for legacy models (v0 content is identical to legacy).
  const isLatestV0OrNull = !latestVersion || latestVersion === 'v0';
  if (isLatestV0OrNull) {
    updateAvailable = false;
  }

  return {
    updateAvailable,
    localVersion,
    latestVersion,
    hasModelFiles,
    localRevision,
    isLatestV0OrNull,
  };
}

function saveJpModelVersion(modelDir, precision, revision) {
  if (!revision) {
    console.warn(`[ModelManager] saveJpModelVersion: revision is required`);
    return;
  }
  const versionPath = getJpModelVersionPath(modelDir, precision);
  try {
    const dir = path.dirname(versionPath);
    fs.mkdirSync(dir, { recursive: true });
    const data = {
      version: revision,
      precision,
      revision,
      language: 'jp',
      updatedAt: new Date().toISOString(),
    };
    _atomicWriteJsonSync(versionPath, data);
    console.log(`[ModelManager] Saved JP version ${revision} (revision: ${revision}) for precision ${precision}`);
  } catch (err) {
    console.warn(`[ModelManager] Failed to save JP version for ${precision}:`, err.message);
  }
}

// ===== SiFiGAN version management =====

function getLocalSifiganVersion(modelDir) {
  const versionPath = getSifiganVersionPath(modelDir);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.version || null;
  } catch (_) {
    return null;
  }
}

function getLocalSifiganRevision(modelDir) {
  const versionPath = getSifiganVersionPath(modelDir);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.revision || null;
  } catch (_) {
    return null;
  }
}

async function checkSifiganVersion(modelDir) {
  const localVersion = getLocalSifiganVersion(modelDir);
  const localRevision = getLocalSifiganRevision(modelDir);
  // Check if SiFiGAN files exist by looking for stats + at least one variant
  let hasModelFiles = false;
  try {
    const statsPath = path.join(modelDir, 'sifigan_stats.joblib');
    const stats = fs.statSync(statsPath);
    const fp16Onnx = path.join(modelDir, 'sifigan_vocoder_dml_fp16.onnx');
    const fp32Onnx = path.join(modelDir, 'sifigan_vocoder_dml.onnx');
    const hasFp16 = fs.existsSync(fp16Onnx) && fs.statSync(fp16Onnx).size > 0;
    const hasFp32 = fs.existsSync(fp32Onnx) && fs.statSync(fp32Onnx).size > 0;
    hasModelFiles = stats.size > 0 && (hasFp16 || hasFp32);
  } catch (_) {}

  let updateAvailable = false;
  let latestVersion = null;

  if (hasModelFiles) {
    const isLegacy = !localVersion || !localRevision || localRevision === 'master';
    if (isLegacy) {
      // Legacy SiFiGAN model: flag for update only when a real remote
      // version exists. v0 or null latestVersion means no meaningful update.
      updateAvailable = true;
      try {
        const tags = await getSifiganTags();
        latestVersion = getLatestTag(tags);
      } catch (err) {
        console.warn(`[ModelManager] Failed to fetch remote SiFiGAN tags for legacy:`, err.message);
      }
    } else {
      // Specific tag installed → fetch remote tags and compare
      try {
        const tags = await getSifiganTags();
        latestVersion = getLatestTag(tags);
        if (latestVersion && compareVersions(localRevision, latestVersion) < 0) {
          updateAvailable = true;
        }
      } catch (err) {
        console.warn(`[ModelManager] Failed to fetch remote SiFiGAN tags:`, err.message);
      }
    }
  }

  // v0 or null latest means no real update available — suppress notification
  // even for legacy models (v0 content is identical to legacy).
  const isLatestV0OrNull = !latestVersion || latestVersion === 'v0';
  if (isLatestV0OrNull) {
    updateAvailable = false;
  }

  return {
    updateAvailable,
    localVersion,
    latestVersion,
    hasModelFiles,
    localRevision,
    isLatestV0OrNull,
  };
}

function saveSifiganVersion(modelDir, revision) {
  if (!revision) {
    console.warn(`[ModelManager] saveSifiganVersion: revision is required`);
    return;
  }
  const versionPath = getSifiganVersionPath(modelDir);
  try {
    const data = {
      version: revision,
      revision,
      model: 'sifigan',
      updatedAt: new Date().toISOString(),
    };
    _atomicWriteJsonSync(versionPath, data);
    console.log(`[ModelManager] Saved SiFiGAN version ${revision} (revision: ${revision})`);
  } catch (err) {
    console.warn(`[ModelManager] Failed to save SiFiGAN version:`, err.message);
  }
}

// ===== FCPE version management =====
// FCPE is an optional shared model stored at onnx_models/preprocess/.
// Its own ModelScope repo currently has no version tags — the download uses
// the 'master' branch — so versioning here is informational only (records
// the downloaded revision) and never flags an update (rolling branch).

function getFcpeVersionPath(modelDir) {
  return path.join(modelDir, 'fcpe_version.json');
}

function getFcpeLocalFilePath(modelDir, remotePath) {
  const local = FCPE_REMOTE_TO_LOCAL[remotePath];
  if (!local) return null;
  return path.join(modelDir, local);
}

function getLocalFcpeVersion(modelDir) {
  const versionPath = getFcpeVersionPath(modelDir);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.version || null;
  } catch (_) {
    return null;
  }
}

function getLocalFcpeRevision(modelDir) {
  const versionPath = getFcpeVersionPath(modelDir);
  try {
    const data = JSON.parse(fs.readFileSync(versionPath, 'utf-8'));
    return data.revision || null;
  } catch (_) {
    return null;
  }
}

async function checkFcpeVersion(modelDir) {
  const localVersion = getLocalFcpeVersion(modelDir);
  const localRevision = getLocalFcpeRevision(modelDir);
  // FCPE is installed when preprocess/fcpe_model.onnx exists (non-empty)
  let hasModelFiles = false;
  try {
    const fullPath = path.join(modelDir, 'preprocess', 'fcpe_model.onnx');
    hasModelFiles = fs.existsSync(fullPath) && fs.statSync(fullPath).size > 0;
  } catch (_) {}

  // FCPE has no version tags (rolling master branch) → no update detection.
  return {
    updateAvailable: false,
    localVersion,
    latestVersion: 'master',
    hasModelFiles,
    localRevision,
    isLatestV0OrNull: true,
  };
}

function saveFcpeVersion(modelDir, revision) {
  if (!revision) {
    console.warn(`[ModelManager] saveFcpeVersion: revision is required`);
    return;
  }
  const versionPath = getFcpeVersionPath(modelDir);
  try {
    const data = {
      version: revision,
      revision,
      model: 'fcpe',
      updatedAt: new Date().toISOString(),
    };
    _atomicWriteJsonSync(versionPath, data);
    console.log(`[ModelManager] Saved FCPE version (revision: ${revision})`);
  } catch (err) {
    console.warn(`[ModelManager] Failed to save FCPE version:`, err.message);
  }
}

function _scanMissingFiles(modelDir, precision, manifest) {
  const missing = [];
  const existing = [];

  for (const file of manifest) {
    if (!file.required) continue;
    const fullPath = getLocalFilePath(modelDir, file.filePath, precision);
    let exists = false;
    let localSize = 0;
    try {
      const stats = fs.statSync(fullPath);
      if (stats.size > 0) {
        exists = true;
        localSize = stats.size;
      }
    } catch (_) {}

    if (exists) {
      existing.push({ ...file, localSize });
    } else {
      let downloadedBytes = 0;
      try {
        const tempStats = fs.statSync(fullPath + TEMP_SUFFIX);
        downloadedBytes = tempStats.size;
      } catch (_) {}
      missing.push({ ...file, downloadedBytes });
    }
  }

  return { missing, existing };
}

function checkMissingFiles(modelDir, precision) {
  return _scanMissingFiles(modelDir, precision, getManifestForPrecision(precision));
}

/**
 * Check for missing JP language model files.
 */
function checkMissingJpFiles(modelDir, precision) {
  const missing = [];
  const existing = [];
  const manifest = JP_MODEL_FILE_MANIFEST;

  for (const file of manifest) {
    if (!file.required) continue;
    const fullPath = getJpLocalFilePath(modelDir, file.filePath, precision);
    let exists = false;
    let localSize = 0;
    try {
      const stats = fs.statSync(fullPath);
      if (stats.size > 0) {
        exists = true;
        localSize = stats.size;
      }
    } catch (_) {}

    if (exists) {
      existing.push({ ...file, localSize });
    } else {
      let downloadedBytes = 0;
      try {
        const tempStats = fs.statSync(fullPath + TEMP_SUFFIX);
        downloadedBytes = tempStats.size;
      } catch (_) {}
      missing.push({ ...file, downloadedBytes });
    }
  }

  return { missing, existing };
}

/**
 * 缺失文件检查（远程优先，issue #44）。
 *
 * 静态清单只是"期望文件"的候选集：不同精度、不同 ModelScope tag 下
 * vocoder 等模型可能是自包含单文件，也可能拆成 .onnx + .onnx.data。
 * 因此只要知道已安装 tag，就以远端文件列表为准取交集：
 *   · 远端有、本地缺 → 报告缺失并下载；
 *   · 远端没有 → 不再要求，避免"下载 → 仍缺 → 再下载"的死循环。
 * 远端不可用时退回静态清单，保持离线可用。
 *
 * @param {string} modelDir
 * @param {string} precision
 * @param {string|null} [revisionOverride] 下载窗口已选定的 tag（更新流程用）；
 *        缺省读取本地 version.json 的 revision。
 */
async function checkMissingFilesAsync(modelDir, precision, revisionOverride = null) {
  // 用完整清单做候选（不预先按精度剔除 .data），交给远端决定哪些真实存在。
  const full = _scanMissingFiles(modelDir, precision, MODEL_FILE_MANIFEST);
  if (full.missing.length === 0) return full;

  // 静态清单只用于"拿不到远端 / 不知道 tag"时的离线兜底。
  const fallback = checkMissingFiles(modelDir, precision);
  const revision = revisionOverride || getLocalModelRevision(modelDir, precision);
  // 没有已安装版本（全新安装）或旧版 master 安装：无法确定对应远端结构，
  // 交给下载窗口按用户选择的 tag 再做远程过滤。
  if (!revision || revision === 'master') return fallback;

  const { files, remoteAvailable } = await filterMissingByRemoteDetailed(
    full.missing, modelDir, precision, revision,
  );
  if (!remoteAvailable) return fallback;
  return { missing: files, existing: full.existing };
}

function deleteModelFiles(modelDir, precision) {
  if (!modelDir || typeof modelDir !== 'string') return { deleted: [], errors: [] };
  const deleted = [];
  const errors = [];
  const manifest = getManifestForPrecision(precision);

  for (const file of manifest) {
    const fullPath = getLocalFilePath(modelDir, file.filePath, precision);
    // 删除主文件
    for (const suffix of ['', TEMP_SUFFIX, CHUNK_META_SUFFIX]) {
      try {
        fs.unlinkSync(fullPath + suffix);
        if (!suffix) deleted.push(file.filePath);
      } catch (_) {}
    }
    // 删除分片下载的 part 文件
    for (let i = 0; i < MAX_GLOBAL_CONCURRENCY; i++) {
      try { fs.unlinkSync(fullPath + CHUNK_PART_SUFFIX + i); } catch (_) {}
    }
  }

  return { deleted, errors };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 根据硬件环境智能配置最佳并发数
 * - CPU 核心数 * 2 作为基础并发
 * - 内存不足时降低并发
 * - 最大不超过 16
 */
function getOptimalConcurrency() {
  const cpus = os.cpus().length;
  const totalMemGB = os.totalmem() / (1024 * 1024 * 1024);

  let concurrency = Math.max(4, Math.min(cpus * 2, MAX_GLOBAL_CONCURRENCY));

  if (totalMemGB < 4) {
    concurrency = Math.min(concurrency, 4);
  } else if (totalMemGB < 8) {
    concurrency = Math.min(concurrency, 8);
  }

  return concurrency;
}

/**
 * 根据文件大小动态计算最优分片大小
 * 分片太小会导致 HTTP 连接开销大、性能差；分片太大会导致单片失败重传代价高
 * 目标：分片数量控制在 4~16 之间，大文件使用更大的分片
 */
function getOptimalChunkSize(fileSize) {
  const MB = 1024 * 1024;
  if (fileSize < 64 * MB) return 16 * MB;       // 16~64MB: 16MB/片, 1~4片
  if (fileSize < 256 * MB) return 32 * MB;      // 64~256MB: 32MB/片, 2~8片
  if (fileSize < 1024 * MB) return 64 * MB;     // 256MB~1GB: 64MB/片, 4~16片
  return 128 * MB;                               // >1GB: 128MB/片, 8+片
}

/**
 * 并发池 - 控制全局最大并发连接数
 * 文件级和分片级共享同一个池，自然平衡并发
 */
class ConcurrencyPool {
  constructor(max) {
    this.max = max;
    this.running = 0;
    this.queue = [];
  }

  async acquire() {
    if (this.running < this.max) {
      this.running++;
      return;
    }
    return new Promise(resolve => this.queue.push(resolve));
  }

  release() {
    this.running--;
    if (this.queue.length > 0) {
      this.running++;
      const next = this.queue.shift();
      next();
    }
  }
}

function httpRequest(urlStr, options = {}) {
  return new Promise((resolve, reject) => {
    let urlObj;
    try {
      urlObj = new URL(urlStr);
    } catch (_e) {
      reject(new Error(`Invalid URL: ${urlStr}`));
      return;
    }

    const isHttps = urlObj.protocol === 'https:';
    const lib = isHttps ? https : http;
    const defaultPort = isHttps ? 443 : 80;

    const reqOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port || defaultPort,
      path: urlObj.pathname + urlObj.search,
      method: options.method || 'GET',
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        ...options.headers,
      },
    };

    const request = lib.request(reqOptions, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        const redirectUrl = new URL(response.headers.location, urlStr).href;
        resolve({ redirectUrl, response });
        return;
      }
      resolve({ redirectUrl: null, response });
    });

    request.on('error', reject);

    if (options.timeout) {
      request.setTimeout(options.timeout, () => {
        request.destroy(new Error('Connection timeout'));
      });
    }

    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        request.destroy();
        reject(new Error('Download cancelled'));
        return;
      }
      options.abortSignal.addEventListener('abort', () => {
        request.destroy();
      }, { once: true });
    }

    request.end();
  });
}

// Host whitelist for model downloads and every redirect hop. ModelScope CDN
// redirects to Alibaba OSS and other backends, so include the known CDN
// domains. S7: every redirect hop is validated against this list to prevent
// MITM/off-host redirects to attacker-controlled servers.
const ALLOWED_DOWNLOAD_HOSTS = [
  'modelscope.cn',
  'www.modelscope.cn',
  'cdn.modelscope.cn',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  // Alibaba OSS / CDN backends that ModelScope redirects to
  'oss-cn-beijing.aliyuncs.com',
  'oss-cn-hangzhou.aliyuncs.com',
  'oss-cn-shanghai.aliyuncs.com',
  'oss-cn-shenzhen.aliyuncs.com',
  'oss-cn-zhangjiakou.aliyuncs.com',
  'oss-cn-huhehaote.aliyuncs.com',
  'oss-cn-wulanchabu.aliyuncs.com',
  'oss-cn-chengdu.aliyuncs.com',
  'oss-cn-hongkong.aliyuncs.com',
  'oss-ap-southeast-1.aliyuncs.com',
  'oss-accelerate.aliyuncs.com',
  'oss-accelerate-overseas.aliyuncs.com',
  // Generic OSS wildcard suffixes (oss-<region>.aliyuncs.com are matched by the
  // subdomain rule below, so this is just a safety net for new regions).
];

function isAllowedDownloadHost(urlStr) {
  try {
    const u = new URL(urlStr);
    // S7: require HTTPS for model downloads. Plain HTTP can be MITM'd.
    if (u.protocol !== 'https:') return false;
    const host = u.hostname;
    return ALLOWED_DOWNLOAD_HOSTS.some(allowed => host === allowed || host.endsWith('.' + allowed));
  } catch (_) {
    return false;
  }
}

/**
 * Permanent error codes that should NOT be retried. Retrying wastes time and
 * can leave partial temp files around forever (W6).
 */
const PERMANENT_ERROR_CODES = new Set([
  'ENOSPC',   // disk full
  'EACCES',   // permission denied
  'EPERM',    // operation not permitted
  'EROFS',    // read-only file system
  'ENOTDIR',  // path component not a directory
  'EISDIR',   // path is a directory
]);

function _isPermanentError(err) {
  if (!err) return false;
  if (err.code && PERMANENT_ERROR_CODES.has(err.code)) return true;
  // Some HTTP errors are permanent
  const msg = err.message || '';
  if (/^HTTP 4\d\d/.test(msg) && !/^HTTP 4(08|29)/.test(msg)) return true; // 4xx except 408/429
  return false;
}

async function resolveRedirects(url, maxRedirects = 5, method = 'GET', headers = {}) {
  let currentUrl = url;
  for (let i = 0; i < maxRedirects; i++) {
    const { redirectUrl, response } = await httpRequest(currentUrl, { method, timeout: 10000, headers });
    if (!redirectUrl) {
      return { finalUrl: currentUrl, response };
    }
    if (!isAllowedDownloadHost(redirectUrl)) {
      throw new Error(`Redirect target not allowed: ${redirectUrl}`);
    }
    // Drain response body before following redirect
    response.resume();
    currentUrl = redirectUrl;
  }
  throw new Error('Too many redirects');
}

function downloadFromStream(response, destPath, startByte, expectedTotal, options = {}) {
  const { onProgress, abortSignal } = options;
  const tempPath = destPath + TEMP_SUFFIX;

  return new Promise((resolve, reject) => {
    const isResume = startByte > 0 && response.statusCode === 206;
    const effectiveStartByte = isResume ? startByte : 0;

    const flags = effectiveStartByte > 0 ? 'a' : 'w';
    const fileStream = fs.createWriteStream(tempPath, { flags });
    let currentBytes = effectiveStartByte;
    let lastProgressTime = 0;

    const contentLength = parseInt(response.headers['content-length'] || '0', 10);
    const totalSize = effectiveStartByte > 0 && response.statusCode === 206
      ? effectiveStartByte + contentLength
      : contentLength;

    response.on('data', (chunk) => {
      currentBytes += chunk.length;
      const now = Date.now();
      if (onProgress && (now - lastProgressTime > 100 || currentBytes === totalSize)) {
        lastProgressTime = now;
        onProgress(currentBytes, totalSize > 0 ? totalSize : currentBytes);
      }
    });

    response.pipe(fileStream);

    fileStream.on('finish', () => {
      fileStream.close(() => {
        if (totalSize > 0 && currentBytes < totalSize) {
          reject(new Error(`Incomplete download: ${currentBytes}/${totalSize} bytes`));
          return;
        }
        try {
          if (fs.existsSync(destPath)) {
            fs.unlinkSync(destPath);
          }
          fs.renameSync(tempPath, destPath);
          resolve({ size: currentBytes });
        } catch (err) {
          reject(err);
        }
      });
    });

    fileStream.on('error', (err) => {
      try { fileStream.close(); } catch (_) {}
      reject(err);
    });

    response.on('error', (err) => {
      try { fileStream.close(); } catch (_) {}
      reject(err);
    });

    if (abortSignal) {
      if (abortSignal.aborted) {
        response.destroy();
        fileStream.close();
        reject(new Error('Download cancelled'));
        return;
      }
      abortSignal.addEventListener('abort', () => {
        response.destroy();
      }, { once: true });
    }
  });
}

async function downloadFileWithResume(url, destPath, options = {}) {
  const { onProgress, abortSignal, startByte: forceStartByte } = options;

  const tempPath = destPath + TEMP_SUFFIX;
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });

  let startByte = 0;
  try {
    const tempStats = fs.statSync(tempPath);
    startByte = tempStats.size;
  } catch (_) {}

  if (startByte === 0 && forceStartByte > 0) {
    startByte = forceStartByte;
  }

  const headers = {};
  if (startByte > 0) {
    headers['Range'] = `bytes=${startByte}-`;
  }

  let currentUrl = url;
  let redirectCount = 0;

  // S7: validate the initial URL and every redirect hop against the host
  // whitelist. Prevents off-host / MITM redirects during model downloads.
  if (!isAllowedDownloadHost(currentUrl)) {
    throw new Error(`Download URL not allowed: ${currentUrl}`);
  }

  while (redirectCount < 5) {
    const { redirectUrl, response } = await httpRequest(currentUrl, {
      headers,
      timeout: 60000,
      abortSignal,
    });

    if (redirectUrl) {
      if (!isAllowedDownloadHost(redirectUrl)) {
        response.resume();
        throw new Error(`Redirect target not allowed: ${redirectUrl}`);
      }
      currentUrl = redirectUrl;
      redirectCount++;
      continue;
    }

    if (response.statusCode === 416) {
      try { fs.unlinkSync(tempPath); } catch (_) {}
      if (headers['Range']) delete headers['Range'];
      startByte = 0;
      currentUrl = url;
      redirectCount = 0;
      continue;
    }

    if (response.statusCode !== 200 && response.statusCode !== 206) {
      response.resume();
      throw new Error(`HTTP ${response.statusCode}`);
    }

    if (startByte > 0 && response.statusCode !== 206) {
      startByte = 0;
      delete headers['Range'];
    }

    return await downloadFromStream(response, destPath, startByte, 0, {
      onProgress,
      abortSignal,
    });
  }

  throw new Error('Too many redirects');
}

async function downloadFileWithRetry(url, destPath, options = {}) {
  const { maxRetries = MAX_RETRIES, ...rest } = options;
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await downloadFileWithResume(url, destPath, rest);
    } catch (err) {
      lastError = err;
      if (err.message === 'Download cancelled') throw err;
      // W6: don't retry permanent errors (disk full, permission denied, 4xx).
      // Retrying these wastes time and leaves stale temp files around.
      if (_isPermanentError(err)) {
        // Clean up temp file on permanent failure so a later run doesn't
        // mistake a partial download for resumable progress.
        try { fs.unlinkSync(destPath + TEMP_SUFFIX); } catch (_) {}
        throw err;
      }
      if (attempt < maxRetries) {
        console.warn(`[ModelManager] Download attempt ${attempt + 1} failed: ${err.message}, retrying...`);
        await sleep(RETRY_DELAY_MS * (attempt + 1));
      }
    }
  }

  throw lastError;
}

/**
 * 下载单个分片
 * 支持 Range 请求、重定向跟踪、断点续传（检查已完成的分片文件）
 */
async function downloadChunk(url, destPath, chunkIndex, start, end, options = {}) {
  const { abortSignal, onProgress } = options;
  const chunkPath = destPath + CHUNK_PART_SUFFIX + chunkIndex;
  const expectedSize = end - start + 1;

  // 检查分片是否已下载完成
  try {
    const stats = fs.statSync(chunkPath);
    if (stats.size === expectedSize) {
      if (onProgress) onProgress(chunkIndex, expectedSize, expectedSize);
      return { chunkIndex, size: expectedSize, resumed: true };
    }
  } catch (_) {}

  const headers = { 'Range': `bytes=${start}-${end}` };
  let currentUrl = url;
  let redirectCount = 0;

  // S7: validate the initial URL and every redirect hop against the host
  // whitelist. Prevents off-host / MITM redirects during chunked downloads.
  if (!isAllowedDownloadHost(currentUrl)) {
    throw new Error(`Download URL not allowed: ${currentUrl}`);
  }

  while (redirectCount < 5) {
    if (abortSignal && abortSignal.aborted) {
      throw new Error('Download cancelled');
    }

    const { redirectUrl, response } = await httpRequest(currentUrl, {
      headers,
      timeout: 60000,
      abortSignal,
    });

    if (redirectUrl) {
      if (!isAllowedDownloadHost(redirectUrl)) {
        response.resume();
        throw new Error(`Redirect target not allowed: ${redirectUrl}`);
      }
      currentUrl = redirectUrl;
      redirectCount++;
      continue;
    }

    // 服务器不支持 Range 请求，返回 200 而非 206
    if (response.statusCode === 200) {
      response.resume();
      throw new Error('NO_RANGE_SUPPORT');
    }

    if (response.statusCode !== 206) {
      response.resume();
      throw new Error(`HTTP ${response.statusCode}`);
    }

    // 下载分片
    return new Promise((resolve, reject) => {
      const fileStream = fs.createWriteStream(chunkPath, { flags: 'w' });
      let downloaded = 0;
      let lastProgressTime = 0;

      response.on('data', (data) => {
        downloaded += data.length;
        const now = Date.now();
        if (onProgress && (now - lastProgressTime > 200 || downloaded >= expectedSize)) {
          lastProgressTime = now;
          onProgress(chunkIndex, downloaded, expectedSize);
        }
      });

      response.pipe(fileStream);

      fileStream.on('finish', () => {
        fileStream.close(() => {
          if (downloaded < expectedSize) {
            reject(new Error(`Chunk ${chunkIndex} incomplete: ${downloaded}/${expectedSize}`));
            return;
          }
          resolve({ chunkIndex, size: downloaded, resumed: false });
        });
      });

      fileStream.on('error', (err) => {
        try { fileStream.close(); } catch (_) {}
        reject(err);
      });

      response.on('error', (err) => {
        try { fileStream.close(); } catch (_) {}
        reject(err);
      });

      if (abortSignal) {
        if (abortSignal.aborted) {
          response.destroy();
          fileStream.close();
          reject(new Error('Download cancelled'));
          return;
        }
        abortSignal.addEventListener('abort', () => {
          response.destroy();
        }, { once: true });
      }
    });
  }

  throw new Error('Too many redirects');
}

/**
 * 合并所有分片到目标文件（流式合并，内存友好）
 */
async function mergeChunks(destPath, numChunks) {
  // 不能对同一个 finalStream 反复调用 pipeline(..., { end: false })：
  // 每轮都会再挂一组 error/close/finish/end 监听器，16 个分片就会触发
  // MaxListenersExceededWarning（issue #45 的日志）。
  // 这里只建立一条 pipeline：async generator 依次读取每个分片，Readable.from
  // 负责背压，pipeline 负责错误传播与清理，监听器不会按分片数量累积。
  async function* readChunks() {
    for (let i = 0; i < numChunks; i++) {
      const chunkPath = destPath + CHUNK_PART_SUFFIX + i;
      const chunkStream = fs.createReadStream(chunkPath);
      for await (const chunk of chunkStream) {
        yield chunk;
      }
      try { fs.unlinkSync(chunkPath); } catch (_) {}
    }
  }

  await pipeline(
    Readable.from(readChunks()),
    fs.createWriteStream(destPath, { flags: 'w' }),
  );
}

/**
 * 分片多线程下载大文件
 * - 将文件分成多个分片并行下载
 * - 每个分片使用全局并发池中的槽位
 * - 支持断点续传（通过 .download.meta 记录分片状态）
 * - 如果服务器不支持 Range 请求，抛出 NO_RANGE_SUPPORT 错误
 */
async function downloadFileChunked(url, destPath, fileSize, options = {}) {
  const { onProgress, abortSignal, pool } = options;
  const metaPath = destPath + CHUNK_META_SUFFIX;
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });

  // 根据文件大小动态计算分片布局
  const chunkSize = getOptimalChunkSize(fileSize);
  const maxChunks = Math.min(
    pool ? pool.max : MAX_GLOBAL_CONCURRENCY,
    Math.ceil(fileSize / chunkSize)
  );
  const numChunks = Math.max(1, maxChunks);
  const actualChunkSize = Math.ceil(fileSize / numChunks);

  // 构建分片列表
  const chunks = [];
  for (let i = 0; i < numChunks; i++) {
    const start = i * actualChunkSize;
    const end = Math.min(start + actualChunkSize - 1, fileSize - 1);
    chunks.push({ index: i, start, end, completed: false });
  }

  // 检查已有的元数据文件（断点续传）
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta.fileSize === fileSize && meta.chunks && meta.chunks.length === numChunks) {
      for (let i = 0; i < numChunks; i++) {
        if (meta.chunks[i].completed) {
          // 验证分片文件确实存在且大小正确
          const chunkPath = destPath + CHUNK_PART_SUFFIX + i;
          try {
            const stats = fs.statSync(chunkPath);
            if (stats.size === (chunks[i].end - chunks[i].start + 1)) {
              chunks[i].completed = true;
            }
          } catch (_) {}
        }
      }
    }
  } catch (_) {}

  // 保存元数据
  // P15: 两个问题 —— (1) writeFileSync 直接写 metaPath，崩溃/断电会留下半截 JSON，
  // 下次续传 JSON.parse 失败 → 全部分片进度丢失；(2) 每个分片完成都同步写一次，
  // 并发分片多时是小写入风暴。改为 _atomicWriteJsonSync（tmp + rename）+ 500ms
  // 节流：分片完成走节流写入，下载结束强制 flush。崩溃后 meta 要么是旧的完整
  // 快照、要么是新的完整快照（最多丢掉 500ms 内的少量完成标记，重下即可）。
  const META_FLUSH_INTERVAL_MS = 500;
  let lastMetaFlushAt = 0;

  const buildMeta = () => ({
    fileSize,
    numChunks,
    chunks: chunks.map(c => ({
      index: c.index,
      start: c.start,
      end: c.end,
      completed: c.completed,
    })),
  });

  const flushMeta = (force) => {
    const now = Date.now();
    if (!force && now - lastMetaFlushAt < META_FLUSH_INTERVAL_MS) {
      return;
    }
    lastMetaFlushAt = now;
    try {
      _atomicWriteJsonSync(metaPath, buildMeta());
    } catch (err) {
      // 续传元数据写失败不应中断下载本身
      console.warn('[ModelManager] Failed to write chunk meta:', err.message);
    }
  };

  const saveMeta = () => flushMeta(false);
  flushMeta(true);

  // 跟踪每个分片的下载进度
  const chunkDownloaded = new Array(numChunks).fill(0);
  for (const chunk of chunks) {
    if (chunk.completed) {
      chunkDownloaded[chunk.index] = chunk.end - chunk.start + 1;
    }
  }

  let lastProgressTime = 0;
  const reportProgress = () => {
    if (!onProgress) return;
    const now = Date.now();
    if (now - lastProgressTime < 100) return;
    lastProgressTime = now;
    const totalDownloaded = chunkDownloaded.reduce((a, b) => a + b, 0);
    onProgress(totalDownloaded, fileSize);
  };

  // 带重试的分片下载
  const downloadChunkWithRetry = async (chunk) => {
    if (chunk.completed) return;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        if (pool) await pool.acquire();
        try {
          await downloadChunk(url, destPath, chunk.index, chunk.start, chunk.end, {
            abortSignal,
            onProgress: (chunkIdx, downloaded, _total) => {
              chunkDownloaded[chunkIdx] = downloaded;
              reportProgress();
            },
          });
          chunk.completed = true;
          chunkDownloaded[chunk.index] = chunk.end - chunk.start + 1;
          saveMeta(); // 节流写入（≤2 次/秒）
          reportProgress();
          return;
        } finally {
          if (pool) pool.release();
        }
      } catch (err) {
        if (err.message === 'Download cancelled') throw err;
        if (err.message === 'NO_RANGE_SUPPORT') throw err;
        // W6: don't retry permanent errors (disk full, permission denied, 4xx).
        if (_isPermanentError(err)) throw err;
        if (attempt < MAX_RETRIES) {
          console.warn(`[ModelManager] Chunk ${chunk.index} attempt ${attempt + 1} failed: ${err.message}, retrying...`);
          await sleep(RETRY_DELAY_MS * (attempt + 1));
        } else {
          throw err;
        }
      }
    }
  };

  try {
    // 并行下载所有未完成的分片
    await Promise.all(chunks.map(chunk => downloadChunkWithRetry(chunk)));
  } catch (err) {
    if (err.message === 'NO_RANGE_SUPPORT') {
      // 服务器不支持 Range，清理分片文件，让调用方回退到单线程
      for (let i = 0; i < numChunks; i++) {
        try { fs.unlinkSync(destPath + CHUNK_PART_SUFFIX + i); } catch (_) {}
      }
      try { fs.unlinkSync(metaPath); } catch (_) {}
      throw err;
    }
    throw err;
  }

  // 下载结束：强制落盘最后一个完整快照（节流窗口内跳过的写入在这里补齐）
  flushMeta(true);

  // 合并分片
  await mergeChunks(destPath, numChunks);

  // 清理临时文件
  try { fs.unlinkSync(metaPath); } catch (_) {}
  try { fs.unlinkSync(destPath + TEMP_SUFFIX); } catch (_) {}

  return { size: fileSize };
}

async function checkModelScopeCLIAvailable() {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'modelscope.exe' : 'modelscope';
    execFile(cmd, ['--version'], { timeout: 5000 }, (error) => {
      resolve(!error);
    });
  });
}

async function downloadWithModelScopeCLI(modelDir, missingFiles, options = {}) {
  const { abortSignal, precision, revision = 'master' } = options;
  const modelId = getModelId(precision);
  const args = ['download', '--model', modelId, '--local_dir', modelDir];
  if (revision && revision !== 'master') {
    args.push('--revision', revision);
  }

  for (const file of missingFiles) {
    args.push('--include', file.filePath);
  }

  return new Promise((resolve, reject) => {
    const cmd = process.platform === 'win32' ? 'modelscope.exe' : 'modelscope';
    const child = execFile(cmd, args, { timeout: 0, maxBuffer: 50 * 1024 * 1024 }, (error, stdout, _stderr) => {
      if (error) {
        if (error.killed) {
          reject(new Error('Download cancelled'));
        } else {
          reject(error);
        }
        return;
      }
      resolve(stdout);
    });

    if (abortSignal) {
      if (abortSignal.aborted) {
        child.kill();
        reject(new Error('Download cancelled'));
        return;
      }
      abortSignal.addEventListener('abort', () => {
        child.kill();
      }, { once: true });
    }
  });
}

async function getRemoteFileSize(filePath, precision, revision = 'master') {
  const url = getFileDownloadUrl(filePath, precision, revision);
  return getRemoteFileSizeByUrl(url);
}

/**
 * S6: verify the integrity of a downloaded model file.
 *
 * - If the manifest entry declares a `size`, the local file size must match it
 *   within a 10% tolerance (manifest values are rounded approximations).
 * - Otherwise, if the caller passes the remote Content-Length it downloaded
 *   from (`expectedSize`), the local size must match it exactly. This is what
 *   gives the multi-GB core ONNX files a real check while the manifest has no
 *   published sizes.
 * - If the manifest entry declares a `sha256`, recompute and compare.
 *   (No hashes are currently published in MODEL_FILE_MANIFEST, but the
 *   plumbing is here so hashes can be added without touching call sites.)
 * - If none of the above is available the file only gets the "non-empty"
 *   check below. That is NOT a real integrity check, so it is logged as a
 *   warning instead of passing silently.
 *
 * Returns { ok: boolean, error?: string }.
 */
async function _verifyFileIntegrity(destPath, manifestEntry, expectedSize = 0) {
  if (!manifestEntry) return { ok: true };
  let stats;
  try {
    stats = await fs.promises.stat(destPath);
  } catch (_) {
    return { ok: false, error: 'file_missing' };
  }
  if (stats.size === 0) {
    return { ok: false, error: 'empty_file' };
  }
  const hasHash = typeof manifestEntry.sha256 === 'string' && manifestEntry.sha256.length === 64;
  const declaredSize = (typeof manifestEntry.size === 'number' && manifestEntry.size > 0)
    ? manifestEntry.size
    : 0;
  const remoteSize = (typeof expectedSize === 'number' && expectedSize > 0) ? expectedSize : 0;

  if (declaredSize > 0) {
    // Allow a 10% size tolerance for platforms where the manifest size was
    // rounded. A 5x size difference (the kind a MITM replacement produces)
    // still trips the check.
    const actual = stats.size;
    if (actual < declaredSize * 0.9 || actual > declaredSize * 1.1) {
      return { ok: false, error: `size_mismatch: expected ~${declaredSize}, got ${actual}` };
    }
  } else if (remoteSize > 0) {
    // 清单未声明 size：用下载前从远端取到的 Content-Length 精确比对。
    // 否则一个被替换成任意非空内容的 vocoder_dml.onnx 也会通过校验并直接
    // 喂给 ONNX Runtime。
    if (stats.size !== remoteSize) {
      return { ok: false, error: `size_mismatch: expected ${remoteSize}, got ${stats.size}` };
    }
  } else if (!hasHash) {
    console.warn(
      `[ModelManager] No integrity metadata for ${manifestEntry.filePath || destPath} ` +
      `(${stats.size} bytes): only the non-empty check applies. ` +
      'Declare `size` or `sha256` in MODEL_FILE_MANIFEST to get a real check.'
    );
  }
  if (hasHash) {
    try {
      const { createHash } = require('node:crypto');
      const hash = createHash('sha256');
      await new Promise((resolve, reject) => {
        const stream = fs.createReadStream(destPath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      const digest = hash.digest('hex');
      if (digest !== manifestEntry.sha256.toLowerCase()) {
        return { ok: false, error: 'sha256_mismatch' };
      }
    } catch (e) {
      return { ok: false, error: `hash_error: ${e.message}` };
    }
  }
  return { ok: true };
}

/**
 * Get the real remote file size by issuing a Range: bytes=0-0 request.
 *
 * ModelScope CDN behavior:
 *   - HEAD returns 404
 *   - GET returns 302 redirect with wrong content-length (redirect page size)
 *   - GET + Range: bytes=0-0 returns 206 with correct size in Content-Range header
 *
 * Parses the real file size from `Content-Range: bytes 0-0/<real_size>` header.
 * Falls back to `Content-Length` if the server doesn't support Range.
 *
 * @param {string} url  Download URL (will follow redirects)
 * @returns {Promise<number>}  File size in bytes, or 0 on failure
 */
async function getRemoteFileSizeByUrl(url) {
  try {
    const { response } = await resolveRedirects(url, 5, 'GET', { Range: 'bytes=0-0' });
    const contentRange = response.headers['content-range'];
    if (contentRange) {
      // Format: bytes 0-0/<real_size>
      const match = contentRange.match(/\/(\d+)/);
      if (match) {
        response.resume();
        return parseInt(match[1], 10);
      }
    }
    // Fallback to Content-Length if server doesn't support Range
    const contentLength = parseInt(response.headers['content-length'] || '0', 10);
    response.resume();
    return contentLength;
  } catch (_) {
    return 0;
  }
}

/**
 * 下载缺失的模型文件
 * - 多文件并发下载
 * - 大文件（>=16MB）自动分片多线程下载
 * - 全局并发池控制最大连接数（智能配置，最大16）
 * - 支持断点续传
 */
async function downloadMissingFiles(modelDir, missingFiles, options = {}) {
  const { onProgress, onFileStart, onFileComplete, onFilesResolved, abortSignal, precision = DEFAULT_PRECISION, revision = 'master' } = options;

  if (missingFiles.length === 0) return;

  // 智能检测远程仓库实际文件结构：
  //   - 移除远程不存在的 .onnx.data（单 onnx 文件仓库）
  //   - 补充远程存在但清单中没有的 .onnx.data（连带 data 一起下载）
  // 远程列表不可用时回退到本地清单。
  missingFiles = await filterMissingByRemote(missingFiles, modelDir, precision, revision);
  if (missingFiles.length === 0) {
    console.log('[ModelManager] All missing files filtered out by remote check (single onnx, no external data)');
    // W9: only record the version if at least one required manifest file
    // actually exists on disk. filterMissingByRemote can return an empty
    // list when the remote listing is unavailable but the manifest files
    // are also missing locally; recording the version in that state would
    // trick checkModelVersion into thinking the model is installed.
    const manifest = getManifestForPrecision(precision);
    let anyLocalExists = false;
    for (const entry of manifest) {
      try {
        const localPath = getLocalFilePath(modelDir, entry.filePath, precision);
        if (fs.existsSync(localPath)) { anyLocalExists = true; break; }
      } catch (_) {}
    }
    if (anyLocalExists) {
      saveModelVersion(modelDir, precision, revision);
    }
    return;
  }
  // 通知调用方调整后的最终文件列表（让 UI 显示补充的 data 文件）
  if (onFilesResolved) onFilesResolved(missingFiles);

  const usePrecisionSubdir = precision && PRECISION_SUBDIR_PRECESIONS.has(precision);
  const cliAvailable = !usePrecisionSubdir && await checkModelScopeCLIAvailable();
  if (cliAvailable) {
    console.log('[ModelManager] ModelScope CLI available, using CLI download');
    try {
      await downloadWithModelScopeCLI(modelDir, missingFiles, { abortSignal, precision, revision });
      // CLI 下载此前完全不经过完整性校验（HTTP 才有）。这里与 HTTP 路径对齐：
      // 校验失败时抛出，由下面的 catch 回退到 HTTP 重新下载，而不是把可疑文件
      // 直接交给 ONNX Runtime。
      const manifest = getManifestForPrecision(precision);
      const cliIntegrityErrors = [];
      for (const file of missingFiles) {
        const localPath = getLocalFilePath(modelDir, file.filePath, precision);
        const entry = manifest.find(e => e.filePath === file.filePath);
        const integrity = await _verifyFileIntegrity(localPath, entry);
        if (!integrity.ok) cliIntegrityErrors.push(`${file.filePath}: ${integrity.error}`);
      }
      if (cliIntegrityErrors.length > 0) {
        throw new Error(`Integrity check failed after ModelScope CLI download: ${cliIntegrityErrors.join('; ')}`);
      }
      console.log('[ModelManager] ModelScope CLI download complete');
      saveModelVersion(modelDir, precision, revision);
      return;
    } catch (err) {
      if (err.message === 'Download cancelled') throw err;
      console.warn('[ModelManager] ModelScope CLI download failed, falling back to HTTP:', err.message);
    }
  }

  const globalConcurrency = getOptimalConcurrency();
  console.log(`[ModelManager] Using HTTP download with concurrent chunked support (concurrency: ${globalConcurrency}, revision: ${revision})`);
  const pool = new ConcurrencyPool(globalConcurrency);

  // 获取所有文件的远程大小（并行 HEAD 请求）
  const fileSizes = {};
  let overallTotal = 0;
  const sizeResults = await Promise.all(
    missingFiles.map(file => getRemoteFileSize(file.filePath, precision, revision))
  );
  for (let i = 0; i < missingFiles.length; i++) {
    fileSizes[missingFiles[i].filePath] = sizeResults[i];
    overallTotal += sizeResults[i];
  }

  // 跟踪每个文件的下载进度
  const fileDownloadedMap = new Map();
  const fileIndexMap = new Map();
  missingFiles.forEach((file, index) => {
    fileDownloadedMap.set(file.filePath, 0);
    fileIndexMap.set(file.filePath, index);
  });

  let lastProgressTime = 0;
  const reportOverallProgress = (filePath) => {
    if (!onProgress) return;
    const now = Date.now();
    if (now - lastProgressTime < 100) return;
    lastProgressTime = now;

    let totalDownloaded = 0;
    for (const [, downloaded] of fileDownloadedMap) {
      totalDownloaded += downloaded;
    }

    onProgress({
      currentFile: filePath,
      fileIndex: fileIndexMap.get(filePath),
      totalFiles: missingFiles.length,
      bytesDownloaded: fileDownloadedMap.get(filePath) || 0,
      bytesTotal: fileSizes[filePath] || 0,
      overallDownloaded: totalDownloaded,
      overallTotal,
    });
  };

  // 并发下载所有文件
  const downloadPromises = missingFiles.map((file, index) => {
    return (async () => {
      if (abortSignal && abortSignal.aborted) {
        throw new Error('Download cancelled');
      }

      const destPath = getLocalFilePath(modelDir, file.filePath, precision);
      const url = getFileDownloadUrl(file.filePath, precision, revision);
      const fileSize = fileSizes[file.filePath];

      if (onFileStart) {
        onFileStart(file.filePath, index, missingFiles.length);
      }

      // 检查是否有旧的单线程临时文件（兼容旧版断点续传）
      const tempPath = destPath + TEMP_SUFFIX;
      let hasOldTempFile = false;
      try {
        const stats = fs.statSync(tempPath);
        if (stats.size > 0) hasOldTempFile = true;
      } catch (_) {}

      // 决定是否使用分片下载
      // 条件：文件 >= 16MB 且没有旧的单线程临时文件（有旧临时文件则继续单线程续传）
      let useChunked = fileSize >= MIN_FILE_SIZE_FOR_CHUNKING && !hasOldTempFile && fileSize > 0;

      if (useChunked) {
        try {
          await downloadFileChunked(url, destPath, fileSize, {
            onProgress: (downloaded, _total) => {
              fileDownloadedMap.set(file.filePath, downloaded);
              reportOverallProgress(file.filePath);
            },
            abortSignal,
            pool,
          });
        } catch (err) {
          if (err.message === 'NO_RANGE_SUPPORT') {
            console.warn(`[ModelManager] Server doesn't support Range for ${file.filePath}, falling back to single-threaded`);
            useChunked = false;
          } else {
            throw err;
          }
        }
      }

      if (!useChunked) {
        await downloadFileWithRetry(url, destPath, {
          onProgress: (downloaded, _total) => {
            fileDownloadedMap.set(file.filePath, downloaded);
            reportOverallProgress(file.filePath);
          },
          abortSignal,
          startByte: file.downloadedBytes || 0,
        });
      }

      // S6: verify downloaded file integrity (size and hash, if declared in
      // the manifest). A MITM-replaced model would land here and get rejected
      // before being loaded by ONNX Runtime.
      const manifestEntry = getManifestForPrecision(precision).find(
        (e) => e.filePath === file.filePath
      );
      // fileSizes[filePath] 是下载前从远端 Content-Length 取到的真实字节数；
      // 清单里没有 size 的核心 ONNX（GB 级权重）靠它兜底精确比对。
      const integrity = await _verifyFileIntegrity(destPath, manifestEntry, fileSizes[file.filePath]);
      if (!integrity.ok) {
        // Remove the bad file so the next run re-downloads instead of
        // trusting the corrupted local copy.
        try { fs.unlinkSync(destPath); } catch (_) {}
        try { fs.unlinkSync(destPath + TEMP_SUFFIX); } catch (_) {}
        try { fs.unlinkSync(destPath + CHUNK_META_SUFFIX); } catch (_) {}
        throw new Error(`Integrity check failed for ${file.filePath}: ${integrity.error}`);
      }

      // 更新最终下载量
      try {
        const finalSize = (await fs.promises.stat(destPath)).size;
        fileDownloadedMap.set(file.filePath, finalSize);
      } catch (_) {}

      if (onFileComplete) {
        onFileComplete(file.filePath, index, missingFiles.length);
      }
    })();
  });

  const results = await Promise.allSettled(downloadPromises);

  // 检查是否有失败的下载
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
  if (errors.length > 0) {
    throw errors[0];
  }

  // 下载成功后保存模型版本信息
  saveModelVersion(modelDir, precision, revision);
}

module.exports = {
  MODEL_FILE_MANIFEST,
  MODEL_IDS,
  FCSINGER_MODEL_FILES,
  JP_MODEL_IDS,
  JP_MODEL_FILE_MANIFEST,
  DEFAULT_PRECISION,
  MODELSCOPE_ENDPOINT,
  PRECISION_SUBDIR_MAP,
  PRECISION_SUBDIR_PRECESIONS,
  MIN_FILE_SIZE_FOR_CHUNKING,
  checkMissingFiles,
  checkMissingFilesAsync,
  checkMissingJpFiles,
  checkJpModelsExist,
  invalidateJpModelsCache,
  invalidateModelCache,
  deleteModelFiles,
  downloadMissingFiles,
  downloadFileWithResume,
  downloadFileWithRetry,
  downloadFileChunked,
  mergeChunks,
  checkModelScopeCLIAvailable,
  getFileDownloadUrl,
  getJpFileDownloadUrl,
  getSifiganFileDownloadUrl,
  getFcpeFileDownloadUrl,
  getFcsingerLocalFilePath,
  getFcsingerFileDownloadUrl,
  getFcsingerVersionPath,
  getFcsingerTags,
  getFcsingerRevision,
  getLocalFcsingerVersion,
  getLocalFcsingerRevision,
  checkFcsingerVersion,
  saveFcsingerVersion,
  getModelId,
  getJpModelId,
  getRemoteFileSize,
  getRemoteFileSizeByUrl,
  getOptimalConcurrency,
  getLocalFilePath,
  getJpLocalFilePath,
  getManifestForPrecision,
  isSvsModelFile,
  isBaseSvsModelFile,
  isDiffStepModelFile,
  isVocoderModelFile,
  BASE_SVS_MODEL_FILES,
  DIFF_STEP_MODEL_FILES,
  VOCODER_MODEL_FILES,
  isPrecisionDownloadable,
  isAllowedDownloadHost,
  TEMP_SUFFIX,
  CHUNK_META_SUFFIX,
  CHUNK_PART_SUFFIX,
  MAX_GLOBAL_CONCURRENCY,
  // Remote file list (smart onnx+data detection)
  listModelFiles,
  filterMissingByRemote,
  // Tag (version) listing
  getModelTags,
  getJpModelTags,
  getSifiganTags,
  getFcpeTags,
  getFcpeRevision,
  // Version management
  getModelVersionPath,
  getJpModelVersionPath,
  getSifiganVersionPath,
  getFcpeVersionPath,
  getFcpeLocalFilePath,
  compareVersions,
  getLatestTag,
  getLocalModelVersion,
  getLocalModelRevision,
  checkModelVersion,
  saveModelVersion,
  getLocalJpModelVersion,
  getLocalJpModelRevision,
  checkJpModelVersion,
  saveJpModelVersion,
  getLocalSifiganVersion,
  getLocalSifiganRevision,
  checkSifiganVersion,
  saveSifiganVersion,
  getLocalFcpeVersion,
  getLocalFcpeRevision,
  checkFcpeVersion,
  saveFcpeVersion,
};
