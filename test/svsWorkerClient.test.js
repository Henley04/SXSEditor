const { expect } = require('chai');
const { SvsWorkerClient, findWorkerScript } = require('../src/main/svsWorkerClient');

describe('SvsWorkerClient', () => {
  it('finds the development worker script', () => {
    expect(findWorkerScript()).to.be.a('string').and.match(/svsWorker\.js$/);
  });

  it('exposes the pipeline compatibility surface', () => {
    const client = new SvsWorkerClient({ modelDir: '/tmp/models', pipelineOptions: {} });
    expect(client.initialized).to.equal(false);
    expect(client.sessionEPs).to.deep.equal({});
    expect(client.isModelLoaded('diffStep')).to.equal(false);
    expect(client.getHardwareInfo()).to.equal(null);
    expect(client).to.respondTo('synthesize');
    expect(client).to.respondTo('swapVocoder');
    expect(client).to.respondTo('ensureAllModelsLoaded');
  });

  it('updates local state snapshots without exposing worker internals', () => {
    const client = new SvsWorkerClient({ modelDir: '/tmp/models', pipelineOptions: {} });
    client._applyState({
      initialized: true,
      sessionEPs: { diffStep: 'dml' },
      loadedModels: ['diffStep'],
      hardwareInfo: { name: 'GPU' },
    });
    expect(client.initialized).to.equal(true);
    expect(client.isModelLoaded('diffStep')).to.equal(true);
    expect(client.sessionEPs.diffStep).to.equal('dml');
    expect(client.getHardwareInfo()).to.deep.equal({ name: 'GPU' });
  });

  /**
   * #8：取消不能误伤 init / loadModel / status 等非合成请求；
   * 也不能只对 activeSynthId 发 cancel（它是最后提交的，不一定是正在跑的）。
   */
  describe('精确取消（#8）', () => {
    function entry(command, log, name) {
      return {
        resolve() {},
        reject(err) { log.push({ name, code: err.code }); },
        command,
      };
    }

    it('只拒绝合成类 pending，init / loadModel 保持等待', async () => {
      const client = new SvsWorkerClient({ modelDir: '/tmp/models', pipelineOptions: {} });
      const posted = [];
      client.worker = { postMessage: (msg) => posted.push(msg) };
      const log = [];
      client.pending.set(1, entry('init', log, 'init'));
      client.pending.set(2, entry('synthesize', log, 'synth'));
      client.pending.set(3, entry('synthesizeMultiStreaming', log, 'multi'));
      client.pending.set(4, entry('loadModel', log, 'load'));
      client.runningSynthId = 2;

      await client.cancelActiveSynthesis();

      expect(log.map((x) => x.name).sort()).to.deep.equal(['multi', 'synth']);
      expect(log.every((x) => x.code === 'SYNTHESIS_CANCELLED')).to.equal(true);
      expect(client.pending.has(1), 'init 不能被拒绝').to.equal(true);
      expect(client.pending.has(4), 'loadModel 不能被拒绝').to.equal(true);
      expect(client.pending.has(2)).to.equal(false);
      expect(client.pending.has(3)).to.equal(false);
      expect(posted.map((m) => m.args.requestId).sort(), '对每个被取消的合成请求发 cancel')
        .to.deep.equal([2, 3]);
    });

    it('running id 缺失时用 activeSynthId；都为 null 时仍发一次无 id cancel 兜底', async () => {
      const client = new SvsWorkerClient({ modelDir: '/tmp/models', pipelineOptions: {} });
      const posted = [];
      client.worker = { postMessage: (msg) => posted.push(msg) };
      const log = [];
      client.pending.set(7, entry('synthesize', log, 'synth'));
      client.activeSynthId = 7;

      await client.cancelActiveSynthesis();
      expect(posted.map((m) => m.args.requestId)).to.deep.equal([7]);

      client.worker = { postMessage: (msg) => posted.push(msg) };
      await client.cancelActiveSynthesis();
      expect(posted[posted.length - 1].args.requestId).to.equal(undefined);
    });
  });

  describe('transfer list 去重（synthesizeMultiStreaming 同歌手多分片）', () => {
    it('多分片共享同一个 refAudioWavBuffer ArrayBuffer 时只 transfer 一次', async () => {
      const client = new SvsWorkerClient({ modelDir: '/tmp/models', pipelineOptions: {} });
      const sharedRef = new Uint8Array([1, 2, 3, 4]).buffer;
      let capturedTransfer = null;
      client.readyPromise = Promise.resolve();
      client.worker = {
        postMessage(msg, transferList) {
          capturedTransfer = transferList;
          // 真实校验 transferList 可被 structuredClone 接受（重复 ArrayBuffer 会直接抛错）
          const cloned = structuredClone(msg, { transfer: transferList });
          client.pending.get(msg.id).resolve(cloned.args.fragments.length);
        },
      };

      const res = await client.synthesizeMultiStreaming([
        { notes: [], startTimeBeat: 0, durationBeats: 4, options: { refAudioWavBuffer: sharedRef } },
        { notes: [], startTimeBeat: 4, durationBeats: 4, options: { refAudioWavBuffer: sharedRef } },
        { notes: [], startTimeBeat: 8, durationBeats: 4, options: { refAudioWavBuffer: new Uint8Array(sharedRef) } },
      ], 88);

      expect(res).to.equal(3);
      expect(capturedTransfer).to.have.lengthOf(1);
    });

    it('不同歌手使用不同 refAudioWavBuffer 时保留全部独立 ArrayBuffer', () => {
      const client = new SvsWorkerClient({ modelDir: '/tmp/models', pipelineOptions: {} });
      const bufA = new Uint8Array([1, 2]).buffer;
      const bufB = new Uint8Array([3, 4]).buffer;
      const transfers = client._collectSynthTransfers({
        options: { refAudioWavBuffer: bufA },
        fragments: [
          { options: { refAudioWavBuffer: bufA } },
          { options: { refAudioWavBuffer: bufB } },
        ],
      });
      expect(transfers).to.deep.equal([bufA, bufB]);
    });
  });

  describe('inferred-range 事件透传', () => {
    it('worker 的 {startSec,endSec} 解包为两个位置参数传给 onInferredRange', async () => {
      const client = new SvsWorkerClient({ modelDir: '/tmp/models', pipelineOptions: {} });
      const seen = { progress: [], ranges: [] };
      class FakeWorker {
        constructor() {
          this.listeners = {};
          setImmediate(() => {
            for (const fn of this.listeners.message || []) fn({ type: 'ready' });
          });
        }
        on(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
        once(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
        postMessage(msg) {
          if (msg.command !== 'synthesize') return;
          setImmediate(() => {
            for (const fn of this.listeners.message || []) fn({ type: 'event', id: msg.id, event: 'progress', data: 10 });
            for (const fn of this.listeners.message || []) fn({ type: 'event', id: msg.id, event: 'inferred-range', data: { startSec: 1.5, endSec: 2.5 } });
            for (const fn of this.listeners.message || []) fn({ type: 'result', id: msg.id, result: new Float32Array(0), state: {} });
          });
        }
      }
      client._workerCtor = FakeWorker;
      await client.synthesize([{ pitch: 60, start: 0, duration: 1, lyric: 'la' }], 120, {
        onProgress: (p) => seen.progress.push(p),
        onInferredRange: (startSec, endSec) => seen.ranges.push([startSec, endSec]),
      });
      expect(seen.progress).to.deep.equal([10]);
      expect(seen.ranges, '区间必须解包为 (startSec, endSec)，不能把对象当第一个参数').to.deep.equal([[1.5, 2.5]]);
    });
  });
});
