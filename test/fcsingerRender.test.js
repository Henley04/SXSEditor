'use strict';

const { describe, it } = globalThis.describe ? globalThis : require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { encodeWav } = require('../src/audio/wavEncoder');
const { buildFCSingerScore } = require('../src/inference/fcsinger/score');

const score = buildFCSingerScore([{ lyric: 'a', start: 0, duration: 0.25, pitch: 69 }], 120);
const reference = encodeWav(new Float32Array([0.25, -0.25]), 44100);
const options = () => ({ reference, seed: 0, strictPitch: true, signal: new AbortController().signal });

function loadRenderer(execFile) {
  const id = require.resolve('../src/inference/fcsinger/render');
  const original = require.cache[id];
  const saved = childProcess.execFile;
  try {
    childProcess.execFile = execFile;
    delete require.cache[id];
    return require(id);
  } finally {
    childProcess.execFile = saved;
    if (original) require.cache[id] = original;
    else delete require.cache[id];
  }
}

async function withBundle(test) {
  const previous = process.env.SXS_FCSINGER_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sxs-fc test-'));
  try {
    process.env.SXS_FCSINGER_HOME = root;
    for (const file of [
      'fcsinger/cli.py', 'config.yaml', 'config/vae_stats.json',
      'weights/fc_singer_p1_byol_direct_8000_heldout.pt', 'weights/vaesifigan.pkl', 'weights/byol/model.ts',
    ]) {
      const name = path.join(root, file);
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, 'fixture');
    }
    await test(root);
  } finally {
    if (previous === undefined) delete process.env.SXS_FCSINGER_HOME;
    else process.env.SXS_FCSINGER_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('FCSinger local rendering', () => {
  it('passes the offline release contract and decodes exactly 120 samples per frame', () => withBundle(async root => {
    let work;
    const { renderScore } = loadRenderer((_python, args, opts, done) => {
      const arg = key => args[args.indexOf(key) + 1];
      assert.equal(opts.cwd, root);
      assert.deepEqual(args.slice(1, 3), ['-m', 'fcsinger.cli']);
      assert.equal(arg('--f0-mode'), 'strict');
      assert.equal(arg('--seed'), '0');
      assert.equal(arg('--ckpt'), path.join(root, 'weights', 'fc_singer_p1_byol_direct_8000_heldout.pt'));
      assert.equal(arg('--vae-ckpt'), path.join(root, 'weights', 'vaesifigan.pkl'));
      assert.equal(arg('--byol-ts'), path.join(root, 'weights', 'byol', 'model.ts'));
      work = path.dirname(arg('--score'));
      assert.deepEqual(JSON.parse(fs.readFileSync(arg('--score'), 'utf8')), score);
      assert.deepEqual(fs.readFileSync(arg('--ref-audio')), Buffer.from(reference));
      fs.writeFileSync(arg('--out'), encodeWav(new Float32Array(25 * 120).fill(0.5), 24000, 1, 16));
      done(null);
    });
    const audio = await renderScore(score, options());
    assert.ok(audio instanceof Float32Array);
    assert.equal(audio.length, 3000);
    assert.equal(audio[2999], 0.5);
    assert.equal(fs.existsSync(work), false);
  }));

  it('blocks missing assets before the CLI can auto-download them', () => withBundle(async root => {
    fs.unlinkSync(path.join(root, 'weights', 'byol', 'model.ts'));
    const { renderScore } = loadRenderer(() => assert.fail('unexpected process launch'));
    await assert.rejects(renderScore(score, options()), /missing or empty .*model\.ts/);
  }));

  it('rejects truncated renders and cleans up the reference on failure', () => withBundle(async () => {
    let work;
    const { renderScore } = loadRenderer((_python, args, _opts, done) => {
      const out = args[args.indexOf('--out') + 1];
      work = path.dirname(out);
      fs.writeFileSync(out, encodeWav(new Float32Array(2999), 24000));
      done(null);
    });
    await assert.rejects(renderScore(score, options()), /expected 125 ms.*2999 samples/);
    assert.equal(fs.existsSync(work), false);
  }));
});
