const { expect } = require('chai');
const sinon = require('sinon');

describe('分片编辑器自动预览', () => {
  let clock, api, audio, state, preview, watcher, settings;

  beforeEach(() => {
    for (const id of ['piano-roll', 'piano-keys', 'autoShiftCheck']) {
      if (document.getElementById(id)) continue;
      const el = document.createElement(id === 'autoShiftCheck' ? 'input' : 'canvas');
      el.id = id;
      document.body.appendChild(el);
    }
    audio = require('../src/fragmentEditor/audioPlayback.js');
    state = require('../src/fragmentEditor/state.js');
    preview = require('../src/shared/previewStatus.js');
    watcher = require('../src/fragmentEditor/autoInference.js');
    global.__sinonSandbox.stub(require('../src/fragmentEditor/canvasRenderer.js'), 'render');
    global.__sinonSandbox.stub(require('../src/fragmentEditor/uiControls.js'), 'updateFragmentPlayButton');
    clock = global.__sinonSandbox.useFakeTimers({
      now: Date.now(), toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    settings = { autoRealtimeInference: true };
    api = window.electronAPI = {
      getSettings: sinon.stub().resolves(settings),
      onFragmentSVSProgress: sinon.stub(),
      onFragmentBoundsChanged: sinon.stub(),
      synthesizeFragmentSVS: sinon.stub().resolves(new Float32Array([0.3])),
    };
    require('../src/fragmentEditor/ipcHandlers.js').setupIpcHandlers();
    state.setCurrentFragment({ id: 'test', duration: 4, singerId: 'first' });
    state.setTrackBackend({ type: 'sxs' });
    state.setNotes([{ id: 1, start: 0, duration: 4, pitch: 60, lyric: 'la' }]);
    state.setCurrentProject({ bpm: 120 });
    state.setPipelineInitialized(true);
    state.setFragmentAudioSettings(settings);
    state.setFragmentCurrentTime(1.5);
    preview.setPreviewStatus('idle');
  });

  afterEach(() => {
    watcher.stopAutoInferenceWatcher();
    state.setCurrentFragment(null);
    state.setFragmentIsExporting(false);
    state.setPipelineInitialized(false);
    preview.setPreviewStatus('idle');
    delete window.electronAPI;
  });

  function seedSuccessfulPreview() {
    state.setFragmentAudioData(new Float32Array([0.1]));
    state.setFragmentAudioDataSignature(audio.computeFragmentAudioSignature());
    preview.setPreviewStatus('ready');
  }

  it('播放时初始化失败保留加载重试；重试成功后仅模型可用，不冒充预览就绪', async () => {
    const { initPipeline } = require('../src/fragmentEditor/pipeline.js');
    state.setPipelineInitialized(false);
    api.getFragmentSVSSampleRate = sinon.stub().resolves(24000);
    api.initFragmentSVSPipeline = sinon.stub().resolves({ success: true });
    api.initFragmentSVSPipeline.onFirstCall().rejects(new Error('model init failed'));
    const play = audio.playFragment();
    expect(preview.getPreviewStatus()).to.equal('loading');
    await play;
    expect(preview.getPreviewStatus()).to.equal('load-error');
    expect(api.synthesizeFragmentSVS.called).to.equal(false);
    const retry = initPipeline();
    expect(initPipeline()).to.equal(retry);
    expect(preview.getPreviewStatus()).to.equal('loading');
    await retry;
    expect(preview.getPreviewStatus()).to.equal('idle');
  });

  it('首次手动预览前不排任务；之后即使签名被清空也自动补推', async () => {
    watcher.startAutoInferenceWatcher();
    const timers = clock.countTimers();
    await clock.tickAsync(2400);
    expect(clock.countTimers()).to.equal(timers);
    expect(api.synthesizeFragmentSVS.called).to.equal(false);

    seedSuccessfulPreview();
    state.setFragmentAudioDataSignature(null);
    await clock.tickAsync(500);
    expect(preview.getPreviewStatus()).to.equal('idle');
    await clock.tickAsync(1200);
    expect(api.synthesizeFragmentSVS.calledOnce).to.equal(true);
    expect(state.getFragmentAudioDataSignature()).to.equal(audio.computeFragmentAudioSignature());
    expect(preview.getPreviewStatus()).to.equal('ready');
  });

  it('换歌手后以新音色推理；后台进度与导出分开，过期结果不能提交', async () => {
    seedSuccessfulPreview();
    const changeSinger = api.onFragmentBoundsChanged.firstCall.args[0];
    changeSinger({ fragmentId: 'test', singerId: 'second', voice: { backend: { type: 'sxs' } } });
    expect(preview.getPreviewStatus()).to.equal('idle');
    let complete;
    api.synthesizeFragmentSVS.returns(new Promise((resolve) => { complete = resolve; }));
    watcher.startAutoInferenceWatcher();
    await clock.tickAsync(1400);
    const { options } = api.synthesizeFragmentSVS.firstCall.args[0];
    expect(options).to.include({ singerId: 'second', background: true, priorityTimeSec: 1.5 });
    expect(preview.getPreviewStatus()).to.equal('inferring');
    const status = global.__sinonSandbox.spy(preview, 'setPreviewStatus');
    const progress = api.onFragmentSVSProgress.firstCall.args[0];
    state.setFragmentIsExporting(true);
    progress({ progress: 100 });
    progress({ progress: 90, synthesisId: 'old' });
    expect(status.called).to.equal(false);
    progress({ progress: 42, synthesisId: options.streamId });
    expect(status.calledWith('inferring', 42)).to.equal(true);
    state.setFragmentIsExporting(false);

    changeSinger({ fragmentId: 'test', singerId: 'third' });
    complete(new Float32Array([0.4]));
    await clock.tickAsync(0);
    expect(state.getFragmentAudioDataSignature()).to.equal(null);
    expect(preview.getPreviewStatus()).to.equal('idle');
    api.synthesizeFragmentSVS.resolves(new Float32Array([0.5]));
    await clock.tickAsync(1500);
    expect(api.synthesizeFragmentSVS.lastCall.args[0].options.singerId).to.equal('third');
    expect(preview.getPreviewStatus()).to.equal('ready');
  });

  it('后台返回空音频时保留失败状态和冷却；关闭自动推理后编辑仍会清掉失败状态', async () => {
    seedSuccessfulPreview();
    state.getNotes()[0].pitch++;
    api.synthesizeFragmentSVS.resolves(new Float32Array(0));
    watcher.startAutoInferenceWatcher();
    await clock.tickAsync(5000);
    expect(api.synthesizeFragmentSVS.calledOnce).to.equal(true);
    expect(preview.getPreviewStatus()).to.equal('error');
    settings.autoRealtimeInference = false;
    state.getNotes()[0].pitch++;
    await clock.tickAsync(500);
    expect(preview.getPreviewStatus()).to.equal('idle');
  });
});
