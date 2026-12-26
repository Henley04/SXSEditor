'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { decodeMonoWav } = require('../../audio/wavDecoder');

const run = promisify(execFile);
const CHECKPOINT = 'fc_singer_p1_byol_direct_8000_heldout.pt';
const SAMPLE_RATE = 24000;

// The release CLI otherwise tries to download missing assets, even for explicit paths.
async function checkFCSinger() {
  const home = process.env.SXS_FCSINGER_HOME;
  if (!home || !path.isAbsolute(home)) {
    throw new Error('FCSinger: set SXS_FCSINGER_HOME to the absolute path of a trusted FCSinger-Inference checkout.');
  }
  const python = process.env.SXS_FCSINGER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const ckpt = path.join(home, 'weights', CHECKPOINT);
  const vae = path.join(home, 'weights', 'vaesifigan.pkl');
  const byol = path.join(home, 'weights', 'byol', 'model.ts');
  const files = [
    path.join(home, 'fcsinger', 'cli.py'), path.join(home, 'config.yaml'),
    path.join(home, 'config', 'vae_stats.json'), ckpt, vae, byol,
  ];
  await Promise.all(files.map(async file => {
    const info = await fs.stat(file).catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (!info?.isFile() || !info.size) throw new Error(`FCSinger: missing or empty ${path.relative(home, file)}`);
  }));
  return { home, python, ckpt, vae, byol };
}

async function renderScore(score, { reference, seed, strictPitch, signal }) {
  const { home, python, ckpt, vae, byol } = await checkFCSinger();
  const durationMs = score.phn_dur_ms.reduce((sum, ms) => sum + ms, 0);
  if (durationMs > 30 * 60 * 1000) throw new RangeError('FCSinger: split fragments longer than 30 minutes.');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sxs-fcsinger-'));
  const input = path.join(dir, 'score.json');
  const ref = path.join(dir, 'reference.wav');
  const out = path.join(dir, 'output.wav');
  try {
    await fs.writeFile(input, JSON.stringify(score), { mode: 0o600, signal });
    await fs.writeFile(ref, reference, { mode: 0o600, signal });
    try {
      await run(python, [
        '-B', '-m', 'fcsinger.cli', '--score', input, '--ref-audio', ref, '--out', out,
        '--ckpt', ckpt, '--vae-ckpt', vae, '--byol-ts', byol,
        '--seed', String(seed), '--f0-mode', strictPitch ? 'strict' : 'natural',
      ], {
        cwd: home, windowsHide: true, signal, timeout: 600000,
        env: { ...process.env, HF_HUB_OFFLINE: '1', MODELSCOPE_OFFLINE: '1' },
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err.code === 'ENOENT') throw new Error('FCSinger: Python not found. Set SXS_FCSINGER_PYTHON to the interpreter path.');
      if (err.killed) throw new Error('FCSinger: inference exceeded the 10 minute timeout.');
      const detail = err.stderr?.trim().split(/\r?\n/).at(-1) || err.message;
      throw new Error(`FCSinger: ${detail}`, { cause: err });
    }
    const { audio, sampleRate } = decodeMonoWav(await fs.readFile(out, { signal }));
    if (sampleRate !== SAMPLE_RATE || audio.length !== durationMs * SAMPLE_RATE / 1000) {
      throw new Error(`FCSinger: expected ${durationMs} ms at 24 kHz; got ${audio.length} samples at ${sampleRate} Hz.`);
    }
    return audio;
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { checkFCSinger, renderScore };
