'use strict';
/**
 * Regression test for issue #45: mergeChunks used to call pipeline() on the
 * same WriteStream once per chunk, accumulating listeners and triggering
 * `MaxListenersExceededWarning: 11 error listeners added to [WriteStream]`.
 */
const { expect } = require('chai');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mergeChunks } = require('../src/modelManager');

describe('mergeChunks (issue #45)', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sxs-merge-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('merges 16 chunks in order, deletes them, and emits no listener warning', async () => {
    const dest = path.join(dir, 'model.onnx');
    const expected = [];

    for (let i = 0; i < 16; i++) {
      const data = `chunk-${i};`;
      expected.push(data);
      fs.writeFileSync(dest + '.download.part' + i, data);
    }

    const warnings = [];
    const onWarning = (warning) => warnings.push(warning);
    process.on('warning', onWarning);
    try {
      await mergeChunks(dest, 16);
    } finally {
      process.off('warning', onWarning);
    }

    expect(fs.readFileSync(dest, 'utf8')).to.equal(expected.join(''));
    for (let i = 0; i < 16; i++) {
      expect(fs.existsSync(dest + '.download.part' + i), `part ${i} removed`).to.equal(false);
    }
    expect(warnings.filter((w) => w && w.name === 'MaxListenersExceededWarning')).to.have.length(0);
  });
});
