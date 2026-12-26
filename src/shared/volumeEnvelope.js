// Snapshot only what playback reads. Sorting and resolving ties must not edit
// the project, and the default unity envelope needs neither PCM work nor a key.
export function normalizeVolumeEnvelope(envelope) {
  const raw = envelope?.keyframes;
  if (!Array.isArray(raw) || !raw.length || (raw.length === 1 && raw[0]?.value === 1)) return null;
  const points = raw
    .filter(p => Number.isFinite(p?.time) && Number.isFinite(p.value))
    .map(({ time, value, smoothness }) => ({
      time,
      value,
      smoothness: Number.isFinite(smoothness) ? Math.max(0, Math.min(100, smoothness)) : 0,
    }))
    .sort((a, b) => a.time - b.time);
  const keyframes = points.filter((p, i) => p.time !== points[i + 1]?.time);
  return keyframes.some(p => p.value !== 1) ? { keyframes } : null;
}

// Only call on private PCM. startSample is relative to the fragment, not the
// first note, region or project. Integer offsets keep adjacent chunks in phase.
export function applyVolumeEnvelopeInPlace(audio, envelope, bpm, sampleRate, startSample = 0) {
  const points = envelope?.keyframes;
  if (!points?.length) return audio;
  if (points.length === 1) {
    const gain = points[0].value;
    for (let i = 0; i < audio.length; i++) audio[i] *= gain;
    return audio;
  }
  const beatsPerSample = bpm / (60 * sampleRate);
  let segment = 0;
  for (let i = 0; i < audio.length; i++) {
    const beat = (startSample + i) * beatsPerSample;
    while (segment + 1 < points.length && beat >= points[segment + 1].time) segment++;
    const left = points[segment];
    const right = points[segment + 1];
    let gain = left.value;
    if (right && beat > left.time) {
      const t = (beat - left.time) / (right.time - left.time);
      const smooth = t + (t * t * (3 - 2 * t) - t) * ((left.smoothness || 0) / 100);
      gain += smooth * (right.value - left.value);
    }
    audio[i] *= gain;
  }
  return audio;
}
