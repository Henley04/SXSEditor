'use strict';

const { t } = require('./locale');

// Direct frontends render one fragment to mono PCM without a SoulX session.
// Keep the API provider and local model dependencies lazy and mutually exclusive.
let apiText;
function createApiFrontend(settings) {
  // Pin the endpoint for the entire group, even if settings change between fragments.
  let runtime;
  return {
    concurrent: true,
    synthesize(notes, bpm, options) {
      runtime ??= require('./apiProviderStore').getActiveRuntime();
      if (!runtime) throw new Error(t('error.apiNoProvider'));
      return require('./apiInference').synthesize({ runtime, notes, bpm, options, onProgress: options.onProgress });
    },
    resolvePhonemes(lyrics) {
      const { TextProcessing } = require('../inference/pipeline/textProcessing');
      apiText ??= new TextProcessing(settings);
      apiText.japaneseVocalization = settings.japaneseVocalization || 'en-phonemes';
      return lyrics.map(lyric => apiText.resolveLyricToPhonemes(lyric));
    },
    cancelActiveSynthesis() {
      require('./apiInference').cancelAll();
    },
  };
}

function createFCSingerFrontend(settings) {
  const { firstNoteStart } = require('../shared/activeNotes');
  const { buildFCSingerScore, resolveFCSingerPhonemes } = require('../inference/fcsinger/score');
  const { checkFCSinger, renderScore } = require('../inference/fcsinger/render');
  let active = null;

  return {
    init: checkFCSinger,
    audioOrigin: firstNoteStart,
    resolvePhonemes: lyrics => lyrics.map(resolveFCSingerPhonemes),
    cancelActiveSynthesis() {
      active?.abort();
    },
    async synthesize(notes, bpm, options = {}) {
      const wav = options.refAudioWavBuffer;
      if (!(wav instanceof ArrayBuffer || ArrayBuffer.isView(wav)) || wav.byteLength < 44) {
        throw new Error(t('error.fcsingerReference'));
      }
      const reference = wav instanceof ArrayBuffer ? Buffer.from(wav) : Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
      if (reference.toString('ascii', 0, 4) !== 'RIFF' || reference.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error(t('error.fcsingerReference'));
      }
      // Playback adds the first note's offset itself. Only internal rests belong in the score.
      const origin = firstNoteStart(notes);
      const relative = origin > 0 ? notes.map(n => ({ ...n, start: n.start - origin })) : notes;
      const score = buildFCSingerScore(relative, bpm);
      const seed = Number.isInteger(options.seed) ? options.seed
        : settings.fixedNoiseSeedEnabled ? settings.fixedNoiseSeed : Math.floor(Math.random() * 0x100000000);
      active = new AbortController();
      const { signal } = active;
      try {
        options.onProgress?.(0);
        const audio = await renderScore(score, { reference, seed, strictPitch: options.pitchControl === 'manual', signal });
        signal.throwIfAborted();
        options.onProgress?.(100);
        return audio;
      } catch (err) {
        if (signal.aborted) throw Object.assign(new Error('Synthesis cancelled'), { code: 'SYNTHESIS_CANCELLED' });
        throw err;
      } finally {
        active = null;
      }
    },
  };
}

function createDirectFrontend(settings) {
  if (settings.inferenceProvider === 'api') return createApiFrontend(settings);
  if (settings.inferenceProvider === 'fcsinger') return createFCSingerFrontend(settings);
  return null;
}

module.exports = { createDirectFrontend, createFCSingerFrontend };
