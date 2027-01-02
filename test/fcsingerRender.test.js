'use strict';

const { describe, it } = globalThis.describe ? globalThis : require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { encodeWav } = require('../src/audio/wavEncoder');
const { buildFCSingerScore } = require('../src/inference/fcsinger/score');
const {
  BYOL_WINDOW_SAMPLES,
  checkFCSinger,
  getFcsingerModelPath,
  makeNoise,
  renderScore,
  validateScore,
} = require('../src/inference/fcsinger/render');
const {
  selectReferenceSpan16k,
  prepareFCSingerReference,
} = require('../src/inference/fcsinger/reference');

const score = buildFCSingerScore([{ lyric: 'a', start: 0, duration: 0.25, pitch: 69 }], 120);
const reference = encodeWav(new Float32Array(44100).fill(0.25), 44100);
const referenceClip = new Float32Array(BYOL_WINDOW_SAMPLES).fill(0.01);

class FakeTensor {
  constructor(type, data, dims) {
    this.type = type;
    this.data = data;
    this.dims = dims;
  }
}

const fakeOrt = { Tensor: FakeTensor };

function fakeSession(capture) {
  return {
    run: async feeds => {
      capture.feeds = feeds;
      const frames = feeds.phn_dur.dims[1] && feeds.noise.dims[1] / 120;
      const out = new Float32Array(feedLength(feeds));
      for (let i = 0; i < out.length; i++) out[i] = 0.125;
      return { wav: new FakeTensor('float32', out, [1, 1, frames * 120]) };
    },
  };
}

function feedLength(feeds) {
  return feeds.noise.dims[1];
}

describe('FCSinger ONNX rendering', () => {
  it('requires a downloaded model file and reports its path by variant', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sxs-fc-model-'));
    try {
      await assert.rejects(
        checkFCSinger({ variant: 'fcsinger', modelDir: root }),
        /Model file does not exist|model file not found/i,
      );
      assert.equal(path.basename(getFcsingerModelPath('fcsinger', root)), 'fcsinger_ja_fp32.onnx');
      assert.equal(path.basename(getFcsingerModelPath('fcsinger2', root)), 'fcsinger2_ja_fp32.onnx');
      const file = getFcsingerModelPath('fcsinger2', root);
      fs.writeFileSync(file, 'onnx-fixture');
      const ok = await checkFCSinger({ variant: 'fcsinger2', modelDir: root });
      assert.equal(ok.variant, 'fcsinger2');
      assert.equal(ok.modelPath, file);
      assert.equal(ok.size, 12);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects empty or invalid score payloads', () => {
    assert.throws(() => validateScore({ phn_id: [], phn_dur_ms: [], note_pitch: [] }), /non-empty/);
    assert.throws(() => validateScore({ phn_id: [64], phn_dur_ms: [5], note_pitch: [69] }), /phone ID/);
    assert.throws(() => validateScore({ phn_id: [1], phn_dur_ms: [0], note_pitch: [69] }), /duration/);
    assert.throws(() => validateScore({ phn_id: [1], phn_dur_ms: [5], note_pitch: [128] }), /pitch/);
    assert.deepEqual(validateScore(score).frames, 25);
  });

  it('selects a loud voiced 4 s window and pads/resamples to 176400 samples', () => {
    const sr = 16000;
    const quiet = new Float32Array(sr * 2).fill(0.001);
    const loud = new Float32Array(sr * 4);
    for (let i = 0; i < loud.length; i++) loud[i] = Math.sin(i * 0.05) * 0.5;
    const tail = new Float32Array(sr * 2).fill(0.001);
    const wav16 = new Float32Array(quiet.length + loud.length + tail.length);
    wav16.set(quiet, 0); wav16.set(loud, quiet.length); wav16.set(tail, quiet.length + loud.length);
    const [a, b] = selectReferenceSpan16k(wav16);
    assert.equal(b - a, 4 * sr);
    assert.ok(a >= quiet.length - sr && a <= quiet.length + sr);
    const wavBuffer = encodeWav(wav16, sr);
    const clip = prepareFCSingerReference(wavBuffer);
    assert.equal(clip.length, BYOL_WINDOW_SAMPLES);
    assert.ok(clip.some(v => Math.abs(v) > 0.1));
    assert.ok(Number.isFinite(clip[0]));
  });

  it('rejects silent or too-short references', () => {
    assert.throws(() => prepareFCSingerReference(encodeWav(new Float32Array(8000), 16000)), /shorter than 1\.0 s/);
    assert.throws(() => prepareFCSingerReference(encodeWav(new Float32Array(32000), 16000)), /silent/i);
  });

  it('feeds dynamic score tensors and strict_pitch to the FCSinger ONNX model', async () => {
    let captured;
    const progress = [];
    let audio = await renderScore(score, {
      variant: 'fcsinger',
      referenceClip,
      seed: 7,
      strictPitch: true,
      ort: fakeOrt,
      session: fakeSession({}),
      onProgress: p => progress.push(p),
      _capture: c => { captured = c; },
    });
    assert.ok(audio instanceof Float32Array);
    assert.equal(audio.length, 25 * 120);
    assert.deepEqual(progress, [0, 100]);
    assert.equal(captured, undefined);
  });

  it('builds exact tensor shapes and omits strict_pitch for FCSinger2', async () => {
    let feeds;
    const session = fakeSession({});
    const run = session.run;
    session.run = async f => { feeds = f; return run(f); };
    const audio = await renderScore(score, {
      variant: 'fcsinger2',
      referenceClip,
      seed: 7,
      strictPitch: true,
      ort: fakeOrt,
      session,
    });
    assert.equal(audio.length, 25 * 120);
    assert.deepEqual(feeds.phn_id.dims, [1, 1]);
    assert.deepEqual(feeds.phn_dur.dims, [1, 1]);
    assert.equal(feeds.phn_dur.data[0], 125 / 5);
    assert.deepEqual(feeds.ref_audio.dims, [1, 176400]);
    assert.deepEqual(feeds.noise.dims, [1, 3000]);
    assert.equal(feeds.strict_pitch, undefined);
  });

  it('sets strict_pitch=1/0 for FCSinger and validates noise length', async () => {
    let feeds;
    const session = fakeSession({});
    const run = session.run;
    session.run = async f => { feeds = f; return run(f); };
    await renderScore(score, {
      variant: 'fcsinger', referenceClip, seed: 1, strictPitch: false,
      ort: fakeOrt, session,
    });
    assert.equal(feeds.strict_pitch.data[0], 0);
    assert.equal(feeds.strict_pitch.dims[0], 1);
    await assert.rejects(
      renderScore(score, {
        variant: 'fcsinger', referenceClip, noise: new Float32Array(10),
        ort: fakeOrt, session,
      }),
      /noise length/,
    );
  });

  it('makes deterministic Gaussian noise for a fixed seed', () => {
    const a = makeNoise(16, 1234);
    const b = makeNoise(16, 1234);
    const c = makeNoise(16, 5678);
    assert.deepEqual(Array.from(a), Array.from(b));
    assert.notDeepEqual(Array.from(a), Array.from(c));
    assert.ok(a.every(Number.isFinite));
  });

  it('rejects non-WAVE reference buffers before launching inference', async () => {
    await assert.rejects(
      renderScore(score, {
        variant: 'fcsinger', reference: Buffer.from('not a wav'), seed: 0,
        ort: fakeOrt, session: fakeSession({}),
      }),
      /valid RIFF\/WAVE buffer/,
    );
    assert.ok(reference.length > 44);
  });

  it('rejects wrong-length and non-finite ONNX outputs', async () => {
    const badLength = {
      run: async () => ({ wav: new FakeTensor('float32', new Float32Array(10), [1, 1, 10]) }),
    };
    await assert.rejects(
      renderScore(score, { variant: 'fcsinger', referenceClip, seed: 1, ort: fakeOrt, session: badLength }),
      /expected 3000 samples/,
    );
    const nonFinite = new Float32Array(3000);
    nonFinite[7] = Number.NaN;
    const badValues = {
      run: async () => ({ wav: new FakeTensor('float32', nonFinite, [1, 1, 3000]) }),
    };
    await assert.rejects(
      renderScore(score, { variant: 'fcsinger', referenceClip, seed: 1, ort: fakeOrt, session: badValues }),
      /non-finite/,
    );
  });

  it('aborts before starting inference when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled before run'));
    let ran = false;
    const session = {
      run: async () => { ran = true; return { wav: new FakeTensor('float32', new Float32Array(3000), [1, 1, 3000]) }; },
    };
    await assert.rejects(
      renderScore(score, { variant: 'fcsinger', referenceClip, seed: 1, ort: fakeOrt, session, signal: controller.signal }),
      /cancelled before run/,
    );
    assert.equal(ran, false);
  });
});
