'use strict';
/**
 * Regression tests for issue #44: the local model check must follow the
 * actual ModelScope file listing for the installed tag.
 *
 * Static precision manifests can only be an offline fallback: the same
 * precision may ship a self-contained vocoder in one tag and a split
 * .onnx + .onnx.data pair in another. When the remote list is available,
 * "missing" means "required by the tag and absent locally" — not "absent
 * from the hardcoded manifest".
 */
const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const {
  MODEL_FILE_MANIFEST,
  getManifestForPrecision,
  getLocalFilePath,
  checkMissingFilesAsync,
} = require('../src/modelManager');

function stubRemoteFiles(paths) {
  const body = JSON.stringify({
    Success: true,
    Data: { Files: paths.map((p) => ({ Type: 'blob', Path: p })) },
  });
  return sinon.stub(https, 'request').callsFake((options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = () => {
      process.nextTick(() => {
        const res = Readable.from([Buffer.from(body)]);
        res.statusCode = 200;
        res.headers = {};
        callback(res);
      });
    };
    return req;
  });
}

function writeManifestFiles(dir, precision, skip = new Set()) {
  for (const entry of getManifestForPrecision(precision)) {
    if (!entry.required || skip.has(entry.filePath)) continue;
    const fullPath = getLocalFilePath(dir, entry.filePath, precision);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, 'x');
  }
}

describe('remote-aware missing-file check (issue #44)', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sxs-remote-check-'));
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not require a vocoder .data file that the remote tag does not ship', async () => {
    const phantom = 'vocoder_dml.onnx.data';
    writeManifestFiles(dir, 'fp16', new Set([phantom]));
    // Static fallback would still report the phantom file as missing.
    const remotePaths = MODEL_FILE_MANIFEST
      .filter((f) => f.required && f.filePath !== phantom)
      .map((f) => f.filePath);
    stubRemoteFiles(remotePaths);

    const result = await checkMissingFilesAsync(dir, 'fp16', 'vtest-self-contained');

    expect(result.missing).to.deep.equal([]);
  });

  it('does require an external data file when the remote tag ships it', async () => {
    const companion = 'vocoder_dml.onnx.data';
    writeManifestFiles(dir, 'fp16', new Set([companion]));
    const remotePaths = MODEL_FILE_MANIFEST
      .filter((f) => f.required)
      .map((f) => f.filePath);
    stubRemoteFiles(remotePaths);

    const result = await checkMissingFilesAsync(dir, 'fp16', 'vtest-split-data');

    expect(result.missing.map((f) => f.filePath)).to.deep.equal([companion]);
  });
});
