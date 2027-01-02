'use strict';

const crypto = require('node:crypto');
const { decodeMonoWav } = require('../../audio/wavDecoder');
const { resampleAudio } = require('../../utils/resampleAudio');

const BYOL_SAMPLE_RATE = 44100;
const BYOL_WINDOW_SECONDS = 4;
const BYOL_WINDOW_SAMPLES = BYOL_SAMPLE_RATE * BYOL_WINDOW_SECONDS; // 176400
const SELECT_SAMPLE_RATE = 16000;
const MIN_REFERENCE_SECONDS = 1;
const MAX_CACHE_ENTRIES = 8;

const referenceCache = new Map();

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw new TypeError('FCSinger: reference audio must be a WAV buffer.');
}

function rmsOf(samples, start = 0, end = samples.length) {
  let sum = 0;
  const n = Math.max(0, end - start);
  if (!n) return 0;
  for (let i = start; i < end; i++) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

/**
 * Pick the loudest 4-second window on the 16 kHz grid (stride 2 s), matching
 * FCSinger's BYOL reference encoder. Returns [start, end] in 16 kHz samples.
 */
function selectReferenceSpan16k(wav16) {
  const n = wav16.length;
  const duration = n / SELECT_SAMPLE_RATE;
  if (duration < MIN_REFERENCE_SECONDS) {
    throw new Error(`FCSinger: reference audio is shorter than 1.0 s (${duration.toFixed(3)} s).`);
  }
  const target = BYOL_WINDOW_SECONDS * SELECT_SAMPLE_RATE;
  const stride = 2 * SELECT_SAMPLE_RATE;
  if (n <= target) return [0, n];
  const candidates = [];
  for (let start = 0; start <= n - target; start += stride) {
    const rms = rmsOf(wav16, start, start + target);
    if (rms > 0) candidates.push({ rms, start, end: start + target });
  }
  if (!candidates.length) return [0, target];
  // Highest RMS wins; ties prefer the earlier window (same as Python's
  // sort(key=(-rms, start)) on the 16 kHz grid).
  candidates.sort((a, b) => (b.rms - a.rms) || (a.start - b.start));
  if (candidates[0].rms < 1e-5) {
    throw new Error('FCSinger: reference audio is nearly silent; select a voiced reference recording.');
  }
  return [candidates[0].start, candidates[0].end];
}

function clipReferenceFromDecoded(audio, sampleRate) {
  const duration = audio.length / sampleRate;
  if (duration < MIN_REFERENCE_SECONDS) {
    throw new Error(`FCSinger: reference audio is shorter than 1.0 s (${duration.toFixed(3)} s).`);
  }
  if (rmsOf(audio) < 1e-5) {
    throw new Error('FCSinger: reference audio is nearly silent; select a voiced reference recording.');
  }
  const wav16 = resampleAudio(audio, sampleRate, SELECT_SAMPLE_RATE);
  const [start16, end16] = selectReferenceSpan16k(wav16);
  const firstSec = start16 / SELECT_SAMPLE_RATE;
  const lastSec = end16 / SELECT_SAMPLE_RATE;
  const start = Math.round(firstSec * sampleRate);
  const end = Math.min(audio.length, Math.round(lastSec * sampleRate));
  const part = audio.subarray(start, end);
  if (end - start < sampleRate) {
    throw new Error('FCSinger: selected reference clip is shorter than 1 s.');
  }
  if (rmsOf(part) < 1e-5) {
    throw new Error('FCSinger: selected reference clip is silent.');
  }
  const resampled = resampleAudio(part, sampleRate, BYOL_SAMPLE_RATE);
  const clip = new Float32Array(BYOL_WINDOW_SAMPLES);
  const copyLength = Math.min(BYOL_WINDOW_SAMPLES, resampled.length);
  clip.set(resampled.subarray(0, copyLength));
  for (let i = copyLength; i < clip.length; i++) clip[i] = 0;
  return clip;
}

/**
 * Decode a .sxssinger reference WAV, pick its most energetic voiced ~4 s
 * segment, resample it to 44.1 kHz and pad/truncate to exactly 176400 samples.
 */
function prepareFCSingerReference(referenceWav, cache = true) {
  const buf = toBuffer(referenceWav);
  if (buf.byteLength < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('FCSinger: reference audio must be a valid RIFF/WAVE buffer.');
  }
  const key = cache ? crypto.createHash('sha1').update(buf).digest('hex') : null;
  if (key && referenceCache.has(key)) {
    const hit = referenceCache.get(key);
    referenceCache.delete(key);
    referenceCache.set(key, hit);
    return hit;
  }
  const { audio, sampleRate } = decodeMonoWav(buf);
  const clip = clipReferenceFromDecoded(audio, sampleRate);
  if (key) {
    referenceCache.set(key, clip);
    while (referenceCache.size > MAX_CACHE_ENTRIES) {
      referenceCache.delete(referenceCache.keys().next().value);
    }
  }
  return clip;
}

function clearReferenceCache() {
  referenceCache.clear();
}

module.exports = {
  BYOL_SAMPLE_RATE,
  BYOL_WINDOW_SAMPLES,
  SELECT_SAMPLE_RATE,
  selectReferenceSpan16k,
  prepareFCSingerReference,
  clearReferenceCache,
};
