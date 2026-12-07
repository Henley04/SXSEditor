'use strict';
/**
 * Regression tests for issue #8 / #44 (nightly update channel).
 *
 * The `nightly` release tag is reused for every build: `published_at` stays at
 * the very first nightly, while `assets[].updated_at` / `release.updated_at`
 * move with each replacement installer. Comparing against `published_at`
 * therefore reported "no update" forever on any build made after 2026-06-30.
 */
const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('node:fs');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const INSTALLER = 'sxsinstaller_x64_no_models.exe';
const PUBLISHED_AT = '2026-06-30T14:08:24Z';

function stubGithubRelease(release) {
  return sinon.stub(https, 'request').callsFake((url, options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = () => {
      process.nextTick(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.resume = () => {};
        callback(res);
        res.emit('data', Buffer.from(JSON.stringify(release)));
        res.emit('end');
      });
    };
    return req;
  });
}

describe('nightly update detection (issue #8 / #44)', () => {
  let updateChecker;
  const originalReadFileSync = fs.readFileSync;

  before(() => {
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function patched(request) {
      if (request === 'electron') {
        return { app: { getVersion: () => '3.0.0' } };
      }
      return originalLoad.apply(this, arguments);
    };
    try {
      const target = require.resolve('../src/main/updateChecker');
      delete require.cache[target];
      updateChecker = require(target);
    } finally {
      Module._load = originalLoad;
    }
  });

  afterEach(() => {
    sinon.restore();
    fs.readFileSync = originalReadFileSync;
  });

  it('uses the installer asset updated_at instead of the stale published_at', async () => {
    const updatedAt = '2026-12-05T06:00:00Z';
    const buildTimestamp = Date.parse('2026-12-01T00:00:00Z');
    sinon.stub(fs, 'readFileSync').callsFake((filePath, ...args) => {
      if (String(filePath).endsWith('build-info.json')) {
        return JSON.stringify({ buildTimestamp });
      }
      return originalReadFileSync.call(fs, filePath, ...args);
    });
    stubGithubRelease({
      tag_name: 'nightly',
      target_commitish: 'main',
      published_at: PUBLISHED_AT,
      updated_at: updatedAt,
      html_url: 'https://github.com/Henley04/SXSEditor/releases/tag/nightly',
      body: 'nightly_2026-12-05_abcdef0',
      assets: [{
        name: INSTALLER,
        created_at: updatedAt,
        updated_at: updatedAt,
        browser_download_url: `https://example.test/${INSTALLER}`,
      }],
    });

    const result = await updateChecker.checkAppUpdate('nightly');

    expect(result.updateAvailable).to.equal(true);
    expect(result.publishedAt).to.equal(updatedAt);
    expect(result.latestVersion).to.equal(`nightly-${Date.parse(updatedAt)}`);
  });

  it('does not report an update when the asset predates the local build', async () => {
    const updatedAt = '2026-11-01T00:00:00Z';
    const buildTimestamp = Date.parse('2026-12-01T00:00:00Z');
    sinon.stub(fs, 'readFileSync').callsFake((filePath, ...args) => {
      if (String(filePath).endsWith('build-info.json')) {
        return JSON.stringify({ buildTimestamp });
      }
      return originalReadFileSync.call(fs, filePath, ...args);
    });
    stubGithubRelease({
      tag_name: 'nightly',
      target_commitish: 'main',
      published_at: PUBLISHED_AT,
      updated_at: updatedAt,
      html_url: 'https://github.com/Henley04/SXSEditor/releases/tag/nightly',
      assets: [{
        name: INSTALLER,
        created_at: updatedAt,
        updated_at: updatedAt,
        browser_download_url: `https://example.test/${INSTALLER}`,
      }],
    });

    const result = await updateChecker.checkAppUpdate('nightly');

    expect(result.updateAvailable).to.equal(false);
  });
});
