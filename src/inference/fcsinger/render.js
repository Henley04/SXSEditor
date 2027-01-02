'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { prepareFCSingerReference, BYOL_WINDOW_SAMPLES, clearReferenceCache } = require('./reference');
const { getOrt } = require('../ortRuntime');

const SAMPLE_RATE = 24000;
const FRAME_MS = 5;
const HOP_SIZE = 120;
const MAX_DURATION_MS = 30 * 60 * 1000;

const FCSINGER_MODELS = Object.freeze({
  fcsinger: Object.freeze({
    id: 'fcsinger',
    provider: 'fcsinger',
    sessionKey: 'fcsinger',
    file: 'fcsinger_ja_fp32.onnx',
    repoId: 'syxppp/FCSinger-onnx',
    label: 'FCSinger',
    hasStrictPitch: true,
  }),
  fcsinger2: Object.freeze({
    id: 'fcsinger2',
    provider: 'fcsinger2',
    sessionKey: 'fcsinger2',
    file: 'fcsinger2_ja_fp32.onnx',
    repoId: 'syxppp/FCSinger2-onnx',
    label: 'FCSinger2',
    hasStrictPitch: false,
  }),
});

let activeSession = null; // { key, variant, session, ep, modelPath, size, mtimeMs, inFlight, releasePending }

function normalizeVariant(variant) {
  return variant === 'fcsinger2' ? 'fcsinger2' : 'fcsinger';
}

function getFCSingerModelSpec(variant) {
  return FCSINGER_MODELS[normalizeVariant(variant)];
}

function getModelDir(modelDir) {
  if (modelDir) return modelDir;
  const { getModelDir: resolve } = require('../../main/modelDir');
  return resolve();
}

function getFcsingerModelPath(variant, modelDir) {
  const spec = getFCSingerModelSpec(variant);
  return path.join(getModelDir(modelDir), spec.file);
}

function missingModelError(spec) {
  return new Error(
    `FCSinger: model file not found or empty (${spec.file}). `
    + `Open Model Download and download the Japanese ${spec.label} model.`
  );
}

/** Verify that the single-file ONNX model is present on disk. */
async function checkFCSinger(options = {}) {
  const spec = getFCSingerModelSpec(options.variant ?? options.provider);
  const modelPath = getFcsingerModelPath(spec.id, options.modelDir);
  let stat;
  try {
    stat = await fs.promises.stat(modelPath);
  } catch (err) {
    if (err.code === 'ENOENT') throw missingModelError(spec);
    throw err;
  }
  if (!stat.isFile() || stat.size <= 0) throw missingModelError(spec);
  return { variant: spec.id, spec, modelPath, size: stat.size, mtimeMs: stat.mtimeMs };
}

function settingsDeviceKey(settings, variant) {
  const s = settings || {};
  const mapping = s.modelDeviceMapping || {};
  return JSON.stringify({
    variant,
    nativeInferenceBackend: s.nativeInferenceBackend || 'auto',
    deviceMode: s.deviceMode || 'smart',
    preferredDeviceId: s.preferredDeviceId ?? s.deviceId ?? null,
    preferredDeviceType: s.preferredDeviceType ?? null,
    winmlEnabled: s.winmlEnabled === true,
    winmlPreferredEp: s.winmlPreferredEp || '',
    winmlPreferredDevice: s.winmlPreferredDevice || '',
    mapping: mapping[variant] ?? mapping[normalizeVariant(variant)] ?? null,
  });
}

async function resolveDeviceOptions(settings, modelDir, variant) {
  const s = settings || {};
  if ((s.nativeInferenceBackend || 'auto') === 'cpu') {
    return { dmlDeviceId: undefined, gpuDeviceName: '', cpuOnly: true };
  }
  const mode = s.deviceMode || 'smart';
  let { enumerateDMLDevices, detectBestGPU } = require('../pipeline/modelLoader');
  let targetId;
  let gpuName = '';
  if (mode === 'manual') {
    const id = s.preferredDeviceId ?? s.deviceId;
    if (Number.isInteger(id)) targetId = id;
    else if (typeof id === 'string' && /^\d+$/.test(id)) targetId = parseInt(id, 10);
    else if (id === 'cpu' || id === 'npu' || id === 'webnn-gpu') {
      // FCSinger has no WebNN/NPU execution path; treat unsupported targets as CPU.
      return { dmlDeviceId: undefined, gpuDeviceName: '', cpuOnly: true };
    } else return { dmlDeviceId: undefined, gpuDeviceName: '', cpuOnly: false };
  } else if (mode === 'advanced') {
    const mapping = s.modelDeviceMapping || {};
    const raw = mapping[variant] ?? mapping[normalizeVariant(variant)];
    const val = raw && typeof raw === 'object' ? raw.deviceId : raw;
    if (Number.isInteger(val)) targetId = val;
    else if (typeof val === 'string' && /^\d+$/.test(val)) targetId = parseInt(val, 10);
    else if (val === 'cpu' || val === 'npu' || val === 'webnn-gpu') {
      return { dmlDeviceId: undefined, gpuDeviceName: '', cpuOnly: true };
    }
  }
  if (targetId === undefined) {
    try {
      const best = await detectBestGPU(modelDir);
      targetId = best?.deviceId;
      gpuName = best?.name || '';
    } catch (err) {
      console.warn('[FCSinger] GPU detection failed; using CPU:', err.message);
    }
  }
  if (Number.isInteger(targetId)) {
    let name = gpuName;
    if (!name) {
      try {
        const devices = await enumerateDMLDevices(modelDir);
        const dev = devices.find(d => d.dxgiAdapterNumber === targetId);
        if (dev) name = `${dev.name}${dev.vram ? ` (${dev.vram})` : ''}`;
      } catch (_) { /* keep fallback name */ }
    }
    return { dmlDeviceId: targetId, gpuDeviceName: name || `deviceId=${targetId}`, cpuOnly: false };
  }
  return { dmlDeviceId: undefined, gpuDeviceName: '', cpuOnly: false };
}

function buildDummyFeeds(ort, spec) {
  const L = 3;
  const frames = 30;
  const Ta = frames * HOP_SIZE;
  const ref = new Float32Array(BYOL_WINDOW_SAMPLES);
  for (let i = 0; i < ref.length; i++) ref[i] = Math.sin(i * 0.01) * 0.01;
  const noise = new Float32Array(Ta);
  for (let i = 0; i < noise.length; i++) noise[i] = ((i % 7) - 3) * 0.05;
  const feeds = {
    phn_id: new ort.Tensor('int64', BigInt64Array.from([1n, 6n, 7n]), [1, L]),
    phn_dur: new ort.Tensor('float32', Float32Array.from([10, 10, 10]), [1, L]),
    note_pitch: new ort.Tensor('float32', Float32Array.from([60, 62, 64]), [1, L]),
    ref_audio: new ort.Tensor('float32', ref, [1, BYOL_WINDOW_SAMPLES]),
    noise: new ort.Tensor('float32', noise, [1, Ta]),
  };
  if (spec.hasStrictPitch) {
    feeds.strict_pitch = new ort.Tensor('float32', Float32Array.from([1]), [1]);
  }
  return feeds;
}

function releaseSessionObject(session) {
  try {
    if (session && typeof session.release === 'function') {
      const result = session.release();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    }
  } catch (_) { /* best effort */ }
}

function releaseActiveSession() {
  if (!activeSession) return;
  const current = activeSession;
  activeSession = null;
  // Never dispose an ORT session while a run() is still using it. The run's
  // finally block will release it once inFlight drops to zero.
  if (current.inFlight > 0) {
    current.releasePending = true;
    return;
  }
  releaseSessionObject(current.session);
}

function resetFCSingerSessions() {
  releaseActiveSession();
  clearReferenceCache();
}

/**
 * Lazily create (and cache) the ONNX Runtime session for FCSinger/FCSinger2.
 * Uses the same DirectML / CPU fallback and ORT session options as the SoulX
 * pipeline, honoring deviceMode / preferredDeviceId / nativeInferenceBackend.
 */
async function ensureFCSingerSession(options = {}) {
  const spec = getFCSingerModelSpec(options.variant ?? options.provider);
  const modelDir = getModelDir(options.modelDir);
  const info = await checkFCSinger({ variant: spec.id, modelDir });
  const settings = options.settings || {};
  const deviceKey = settingsDeviceKey(settings, spec.id);
  const key = `${spec.id}|${info.modelPath}|${info.size}|${info.mtimeMs}|${deviceKey}`;
  if (activeSession && activeSession.key === key) {
    return activeSession;
  }

  const ort = options.ort || getOrt();
  const { dmlDeviceId, gpuDeviceName, cpuOnly } = await resolveDeviceOptions(settings, modelDir, spec.id);
  const { createSessionWithValidation } = require('../pipeline/modelLoader');
  const dummyInputs = buildDummyFeeds(ort, spec);
  let created;
  try {
    created = await createSessionWithValidation(
      info.modelPath, spec.sessionKey, gpuDeviceName, dmlDeviceId,
      false, false, dummyInputs, true, cpuOnly ? { cpuOnly: true } : {},
    );
  } catch (err) {
    throw new Error(`FCSinger: failed to load ${spec.file}: ${err.message}`, { cause: err });
  }
  releaseActiveSession();
  activeSession = {
    key,
    variant: spec.id,
    session: created.session,
    ep: created.ep || 'unknown',
    modelPath: info.modelPath,
    size: info.size,
    mtimeMs: info.mtimeMs,
    inFlight: 0,
    releasePending: false,
  };
  console.log(`[FCSinger] ${spec.label} session loaded [${activeSession.ep}] ${spec.file}${gpuDeviceName ? ` (${gpuDeviceName})` : ''}`);
  return activeSession;
}

function makeNoise(length, seed) {
  const out = new Float32Array(length);
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) + 0.5) / 4294967296;
  };
  for (let i = 0; i < length; i += 2) {
    const u1 = Math.max(next(), 1e-12);
    const u2 = next();
    const r = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    out[i] = r * Math.cos(theta);
    if (i + 1 < length) out[i + 1] = r * Math.sin(theta);
  }
  return out;
}

function validateScore(score) {
  if (!score || !Array.isArray(score.phn_id) || !Array.isArray(score.phn_dur_ms) || !Array.isArray(score.note_pitch)) {
    throw new TypeError('FCSinger: invalid score payload.');
  }
  const L = score.phn_id.length;
  if (!L || score.phn_dur_ms.length !== L || score.note_pitch.length !== L) {
    throw new RangeError('FCSinger: score fields must be non-empty and equal length.');
  }
  for (let i = 0; i < L; i++) {
    const id = score.phn_id[i];
    const dur = score.phn_dur_ms[i];
    const pitch = score.note_pitch[i];
    if (!Number.isInteger(id) || id < 0 || id >= 64) {
      throw new RangeError(`FCSinger: phone ID out of range at index ${i}.`);
    }
    if (!Number.isFinite(dur) || dur <= 0) {
      throw new RangeError(`FCSinger: invalid phone duration at index ${i}.`);
    }
    if (!Number.isFinite(pitch) || pitch < 0 || pitch > 127) {
      throw new RangeError(`FCSinger: invalid MIDI pitch at index ${i}.`);
    }
  }
  const totalMs = score.phn_dur_ms.reduce((sum, v) => sum + v, 0);
  if (totalMs > MAX_DURATION_MS) throw new RangeError('FCSinger: split fragments longer than 30 minutes.');
  const frames = Math.round(totalMs / FRAME_MS);
  if (frames < 1) throw new RangeError('FCSinger: score is too short.');
  return { L, frames, totalMs };
}

function buildFeeds(score, referenceClip, noise, options, ort) {
  const { L, frames } = options;
  const feeds = {
    phn_id: new ort.Tensor('int64', BigInt64Array.from(score.phn_id, v => BigInt(v)), [1, L]),
    phn_dur: new ort.Tensor('float32', Float32Array.from(score.phn_dur_ms, v => v / FRAME_MS), [1, L]),
    note_pitch: new ort.Tensor('float32', Float32Array.from(score.note_pitch, v => v), [1, L]),
    ref_audio: new ort.Tensor('float32', referenceClip, [1, BYOL_WINDOW_SAMPLES]),
    noise: new ort.Tensor('float32', noise, [1, frames * HOP_SIZE]),
  };
  if (options.spec.hasStrictPitch) {
    feeds.strict_pitch = new ort.Tensor('float32', Float32Array.from([options.strictPitch ? 1 : 0]), [1]);
  }
  return feeds;
}

async function renderScore(score, options = {}) {
  const spec = getFCSingerModelSpec(options.variant ?? options.provider);
  const meta = validateScore(score);
  const expectedSamples = meta.frames * HOP_SIZE;
  if (options.signal?.aborted) throw options.signal.reason || new Error('Synthesis cancelled');
  options.onProgress?.(0);

  const referenceClip = options.referenceClip instanceof Float32Array && options.referenceClip.length === BYOL_WINDOW_SAMPLES
    ? options.referenceClip
    : prepareFCSingerReference(options.reference);
  if (referenceClip.length !== BYOL_WINDOW_SAMPLES) {
    throw new Error(`FCSinger: expected ${BYOL_WINDOW_SAMPLES} reference samples, got ${referenceClip.length}.`);
  }
  const noise = options.noise instanceof Float32Array
    ? options.noise
    : makeNoise(expectedSamples, options.seed ?? 1234);
  if (noise.length !== expectedSamples) {
    throw new RangeError(`FCSinger: noise length ${noise.length} does not match ${expectedSamples}.`);
  }

  let session = options.session;
  let ownedMeta = null;
  const ort = options.ort || getOrt();
  const feeds = buildFeeds(score, referenceClip, noise, {
    ...meta,
    spec,
    strictPitch: options.strictPitch === true,
  }, ort);
  if (options.signal?.aborted) throw options.signal.reason || new Error('Synthesis cancelled');
  let outputs;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!session) {
        const loaded = await ensureFCSingerSession({
          variant: spec.id,
          settings: options.settings,
          modelDir: options.modelDir,
        });
        session = loaded.session;
        ownedMeta = activeSession && activeSession.session === session ? activeSession : null;
        if (ownedMeta) ownedMeta.inFlight += 1;
      }
      try {
        outputs = await session.run(feeds);
        break;
      } catch (err) {
        const meta = activeSession && activeSession.session === session ? activeSession : null;
        const isWinml = meta && typeof meta.ep === 'string' && meta.ep.startsWith('winml:');
        // A WinML vendor EP (e.g. TensorRT-RTX) can compile successfully with
        // the warm-up dummy but reject real dynamic shapes. Pin the model to
        // the DML/CPU fallback chain and retry once with a fresh session.
        if (attempt === 0 && !options.session && isWinml && meta === ownedMeta && !options.signal?.aborted) {
          try {
            require('../winml/winmlProvider').reportRuntimeFailure(meta.modelPath, err.message);
          } catch (_) { /* best effort */ }
          resetFCSingerSessions();
          meta.inFlight = Math.max(0, meta.inFlight - 1);
          if (meta.inFlight === 0 && meta.releasePending) releaseSessionObject(meta.session);
          ownedMeta = null;
          session = null;
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    throw new Error(`FCSinger inference failed: ${err.message}`, { cause: err });
  } finally {
    if (ownedMeta) {
      ownedMeta.inFlight = Math.max(0, ownedMeta.inFlight - 1);
      if (ownedMeta.inFlight === 0 && ownedMeta.releasePending) releaseSessionObject(ownedMeta.session);
    }
  }
  if (options.signal?.aborted) throw options.signal.reason || new Error('Synthesis cancelled');
  const out = outputs?.wav || outputs?.[Object.keys(outputs || {})[0]];
  if (!out || !out.data) throw new Error('FCSinger: ONNX model returned no wav output.');
  const data = out.data instanceof Float32Array ? out.data : Float32Array.from(out.data);
  if (data.length !== expectedSamples) {
    throw new Error(`FCSinger: expected ${expectedSamples} samples, got ${data.length}.`);
  }
  for (let i = 0; i < data.length; i++) {
    if (!Number.isFinite(data[i])) throw new Error('FCSinger: ONNX model returned non-finite audio.');
  }
  options.onProgress?.(100);
  return data;
}

module.exports = {
  FCSINGER_MODELS,
  SAMPLE_RATE,
  FRAME_MS,
  HOP_SIZE,
  BYOL_WINDOW_SAMPLES,
  normalizeVariant,
  getFCSingerModelSpec,
  getFcsingerModelPath,
  checkFCSinger,
  ensureFCSingerSession,
  resetFCSingerSessions,
  makeNoise,
  validateScore,
  renderScore,
};
