/**
 * SVS_INIT / FRAGMENT_SVS_INIT 的 needsBuiltin:false 短路。
 *
 * 真跑主进程 handler：把 ipcSafe.safeHandle 换成"收集 handler"，把
 * svsPipelineLazy.get 打桩计数。短路路径必须零调用 get，且不进
 * _withLoadProgress（连进度条都不该出现）；未传 options 时原逻辑逐字不变。
 */
const { expect } = require('chai');
const path = require('node:path');
const Module = require('node:module');
const sinon = require('sinon');

const CHANNELS = ['svs:init', 'fragment-svs:init'];

describe('svs init 守卫 — 纯插件工程不加载内置模型', function () {
  this.timeout(30000);

  const handlers = new Map();
  const fakeEvent = { sender: { isDestroyed: () => false, send() {} } };
  let svsIpc;
  let getStub;
  let originalLoad;
  let settings;

  before(function () {
    originalLoad = Module._load;
    Module._load = function (request, parent) {
      const fromSvsIpc = parent && parent.filename
        && parent.filename.endsWith(path.join('main', 'svsIpc.js'));
      if (fromSvsIpc && request === './settings') {
        return { loadSettings: () => settings };
      }
      if (fromSvsIpc && request === './ipcSafe') {
        return { ...originalLoad.apply(this, arguments), safeHandle: (channel, listener) => { handlers.set(channel, listener); } };
      }
      if (fromSvsIpc && request === './pluginIpc') {
        return { runPluginBackend: async () => ({ ok: false }), registerPluginIpc() {} };
      }
      return originalLoad.apply(this, arguments);
    };
    // 其它测试可能已用真实 ipcSafe 加载过 svsIpc，删缓存才能让上面的拦截生效。
    try {
      delete require.cache[require.resolve('../src/main/svsIpc.js')];
      svsIpc = require('../src/main/svsIpc.js');
    } finally {
      Module._load = originalLoad;
    }
    svsIpc.registerSvsIpc();
  });

  after(function () {
    sinon.restore();
    delete require.cache[require.resolve('../src/main/svsIpc.js')];
  });

  beforeEach(function () {
    settings = { inferenceProvider: 'ortnode' };
    getStub = sinon.stub(svsIpc.svsPipelineLazy, 'get').resolves({});
  });

  afterEach(function () {
    getStub.restore();
  });

  /** _withLoadProgress 会动态 require('electron')，只在调用期间拦成"无窗口"。 */
  async function callHandler(channel, options) {
    const handler = handlers.get(channel);
    expect(handler, `未注册 ${channel}`).to.be.a('function');
    const saved = Module._load;
    Module._load = function (request) {
      if (request === 'electron') {
        return { BrowserWindow: { fromWebContents: () => null } };
      }
      return saved.apply(this, arguments);
    };
    try {
      return await handler(fakeEvent, options);
    } finally {
      Module._load = saved;
    }
  }

  for (const channel of CHANNELS) {
    it(`${channel} 收到 needsBuiltin:false → skipped 且 lazy.get 零调用`, async function () {
      const r = await callHandler(channel, { needsBuiltin: false });
      expect(r).to.deep.include({
        success: true, skipped: true, diffStepLegacyInt8Incompatible: false,
      });
      expect(getStub.callCount).to.equal(0);
    });

    it(`${channel} 未传 options → 仍走原逻辑初始化`, async function () {
      const r = await callHandler(channel, undefined);
      expect(r.success).to.equal(true);
      expect(r.skipped).to.equal(undefined);
      expect(getStub.callCount).to.equal(1);
    });

    it(`${channel} 传 needsBuiltin:true → 仍走原逻辑`, async function () {
      const r = await callHandler(channel, { needsBuiltin: true });
      expect(r.success).to.equal(true);
      expect(r.skipped).to.equal(undefined);
      expect(getStub.callCount).to.equal(1);
    });
  }

  it('两个通道注册的是同一套跳过语义', function () {
    for (const channel of CHANNELS) expect(handlers.has(channel)).to.equal(true);
  });

  it('keeps preview progress and chunks distinct from export on the same window', async () => {
    const { IPC_CHANNELS } = require('../src/shared/ipcChannels');
    const pcm = new Float32Array([0.25]);
    const notes = [{ lyric: 'a', pitch: 60, start: 0, duration: 1 }];
    const send = global.__sinonSandbox.spy(fakeEvent.sender, 'send');
    global.__sinonSandbox.stub(svsIpc.svsPipelineLazy, 'getInstance').returns({
      initialized: true,
      synthesize: async (_notes, _bpm, opts) => { opts.onProgress(33); return pcm; },
      synthesizeMultiStreaming: async (_fragments, _bpm, opts) => {
        opts.onProgress(57);
        opts.onChunkAudio({ trackId: 'lead', sampleOffset: 0, audio: pcm });
        return pcm;
      },
    });
    await callHandler('svs:synthesize', { synthesisId: 'A', notes, bpm: 120 });
    await callHandler('svs:synthesize', { notes, bpm: 120 });
    await callHandler('svs:synthesizeMultiStreaming', {
      synthesisId: 'B', bpm: 120, fragments: [{ notes, trackId: 'lead', startTimeBeat: 0 }],
    });
    expect(send.args.map(([channel, data]) => [channel, data.synthesisId, data.progress ?? data.sampleOffset]))
      .to.deep.equal([
        [IPC_CHANNELS.SVS_PROGRESS, 'A', 33],
        [IPC_CHANNELS.SVS_PROGRESS, undefined, 33],
        [IPC_CHANNELS.SVS_PROGRESS, 'B', 57],
        [IPC_CHANNELS.SVS_CHUNK_AUDIO, 'B', 0],
      ]);
  });

  it('FCSinger bypasses SoulX and places the first note exactly once in a multi-fragment render', async function () {
    settings = { inferenceProvider: 'fcsinger', japaneseVocalization: 'jp-lora' };
    const fc = require('../src/inference/fcsinger/render');
    const { encodeWav } = require('../src/audio/wavEncoder');
    const check = sinon.stub(fc, 'ensureFCSingerSession').resolves({ ep: 'cpu' });
    const audio = new Float32Array(3000).fill(0.25);
    const render = sinon.stub(fc, 'renderScore').resolves(audio);
    const notes = [{ lyric: 'あ', pitch: 69, start: 0.5, duration: 0.25 }];
    const options = { refAudioWavBuffer: encodeWav(new Float32Array(100), 44100), seed: 0 };
    try {
      for (const channel of CHANNELS) await callHandler(channel, { needsBuiltin: true });
      expect(check.callCount).to.equal(2);
      const fragment = await callHandler('fragment-svs:synthesize', { notes, bpm: 120, options: { ...options } });
      expect(fragment.data).to.equal(audio);
      const result = await callHandler('svs:synthesizeMultiStreaming', {
        fragments: [{ notes, options, startTimeBeat: 1, trackId: 'fc' }], bpm: 120,
      });
      expect(render.secondCall.args[0]).to.deep.equal({ phn_id: [6], phn_dur_ms: [125], note_pitch: [69] });
      expect(result.segments[0]).to.deep.include({ trackId: 'fc', startSample: 18000 });
      expect(result.audio[17999]).to.equal(0);
      expect(result.audio[18000]).to.equal(0.25);
      expect(getStub.called).to.equal(false);
    } finally {
      check.restore();
      render.restore();
    }
  });
});
