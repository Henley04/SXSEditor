'use strict';

const { expect } = require('chai');
const { PROJECT_APPLIED_EVENT } = require('../src/renderer/constants.js');

describe('projectManager — 打开工程只在装载成功后切换', () => {
  const originalPath = 'C:\\music\\original.sxsproj';
  const targetPath = 'C:\\music\\replacement.sxsproj';
  const replacement = {
    project: { bpm: '88', timeSignature: ['6', '8'] },
    singers: [
      { id: 'lead', embeddedSingerData: { wavBase64: 'AQID' } },
      { id: 'backing', singerFilePath: 'C:\\music\\voice.sxssinger' },
    ],
    fragments: [{ id: 'verse', singerId: 'lead' }],
    ext: { demo: { key: 'new' } },
  };
  let manager, state, dom, trackManager, history;
  let previousState, previousApi, previousInput, api, applied;
  let original, singer, fragment;

  before(async () => {
    ({ state, dom, trackManager, history } = await import('../src/renderer/state.js'));
    manager = await import('../src/renderer/projectManager.js');
  });

  beforeEach(() => {
    const sandbox = global.__sinonSandbox;
    const dialogs = require('../src/alertDialog.js');
    sandbox.stub(dialogs, 'showConfirmDialog').resolves(true);
    sandbox.stub(dialogs, 'showAlertDialog');
    previousApi = window.electronAPI;
    api = window.electronAPI = {
      readFile: sandbox.stub().resolves(JSON.stringify(replacement)),
      authorizePath: sandbox.stub().resolves({ success: true }),
      fileExists: sandbox.stub().resolves(false),
      closeAllFragmentEditors: sandbox.stub().resolves({ success: true }),
      saveFile: sandbox.stub().resolves({ success: true }),
      setDirty: sandbox.spy(),
    };
    applied = sandbox.spy();
    document.addEventListener(PROJECT_APPLIED_EVENT, applied);
    previousState = { ...state };
    previousInput = dom.bpmInput;
    original = {
      currentProjectFilePath: originalPath,
      project: { bpm: 97, timeSignature: [3, 4] },
      projectExt: { schema: null, root: { demo: { key: 'old' } } },
      projectImportSource: { pluginId: 'demo', path: 'C:\\music\\original.demo' },
      projectSaveWarnings: ['old warning'],
      selectedSingerId: 's', selectedFragmentId: 'f', isDirty: true,
      currentAudioData: new Float32Array([0.25]), playbackPauseOffset: 7, isPlaying: true,
    };
    Object.assign(state, original, { project: { ...original.project } });
    dom.bpmInput = document.createElement('input');
    dom.bpmInput.value = original.project.bpm;
    trackManager.clearAll();
    singer = trackManager.addSinger({ id: 's', trackName: 'Original' });
    fragment = trackManager.addFragment({ id: 'f', singerId: 's', notes: [{ pitch: 60 }] });
    trackManager.setActiveFragment(fragment.id);
    history.clear();
    history.push({ undo() {}, redo() {} });
  });

  afterEach(() => {
    manager.cancelPendingAutoSave();
    document.removeEventListener(PROJECT_APPLIED_EVENT, applied);
    trackManager.clearAll();
    history.clear();
    Object.assign(state, previousState);
    dom.bpmInput = previousInput;
    window.electronAPI = previousApi;
  });

  function expectOriginalProject() {
    expect(state).to.deep.include(original);
    expect(dom.bpmInput.value).to.equal('97');
    expect(trackManager.getSinger('s')).to.equal(singer);
    expect(trackManager.getFragment('f')).to.equal(fragment);
    expect(trackManager.getActiveFragment()).to.equal(fragment);
    expect(history.canUndo()).to.equal(true);
    expect(api.closeAllFragmentEditors.called).to.equal(false);
    expect(api.setDirty.called).to.equal(false);
    expect(applied.called).to.equal(false);
  }

  for (const field of ['singers', 'fragments']) {
    it(`${field} 不是数组时拒绝打开，不读取载荷或清空已有工程`, async () => {
      api.readFile.resolves(JSON.stringify({ ...replacement, [field]: {} }));
      const result = await manager.loadProject(targetPath);
      expect(result).to.include({ loaded: false, canceled: false });
      expect(api.fileExists.called).to.equal(false);
      expectOriginalProject();
    });
  }

  it('恢复第二个歌手失败：期间不暴露半份工程，随后保存仍是原路径和原内容', async () => {
    const clock = global.__sinonSandbox.useFakeTimers();
    const before = await manager.serializeProject();
    manager.autoSaveProject();
    let duringLoad;
    api.fileExists.callsFake(async () => {
      duringLoad = trackManager.getSinger('s');
      manager.autoSaveProject();
      await clock.tickAsync(500);
      throw new Error('voice lookup failed');
    });
    const result = await manager.loadProject(targetPath);
    expect(result).to.include({ loaded: false, error: 'voice lookup failed' });
    expect(duringLoad).to.equal(singer);
    expect(api.saveFile.called).to.equal(false);
    expectOriginalProject();
    expect((await manager.saveProject()).saved).to.equal(true);
    expect(api.saveFile.firstCall.args).to.deep.equal([originalPath, before]);
  });

  it('旧工程排队的插件自动保存不能把新工程写到旧路径，旧请求返回也不覆盖新状态', async () => {
    state.currentProjectFilePath = 'C:\\music\\original.demo';
    let notifyStarted, finishWrite;
    const started = new Promise((resolve) => { notifyStarted = resolve; });
    const writing = new Promise((resolve) => { finishWrite = resolve; });
    const saveDocument = global.__sinonSandbox.stub().callsFake(() => {
      notifyStarted();
      return writing;
    });
    api.pluginHost = { saveDocument };
    const submitted = manager.flushAutoSave();
    await started;
    const queued = manager.flushAutoSave();
    try {
      expect((await manager.loadProject(targetPath)).loaded).to.equal(true);
    } finally {
      finishWrite({ ok: true, warnings: ['old save'] });
      await Promise.all([submitted, queued]);
    }
    expect(saveDocument.calledOnce).to.equal(true);
    expect(state.projectSaveWarnings).to.deep.equal([]);
    expect(api.setDirty.calledOnce).to.equal(true);
  });

  it('成功后切换轨道索引、载荷、工具栏和保存路径，缺失的歌手文件只标记', async () => {
    const result = await manager.loadProject(targetPath);
    expect(result.loaded).to.equal(true);
    expect(trackManager.getSinger('s')).to.equal(null);
    expect(trackManager.getFragment('f')).to.equal(null);
    expect(trackManager.getFragment('verse').singerId).to.equal('lead');
    expect(new Uint8Array(trackManager.getSinger('lead').wavBuffer)).to.deep.equal(new Uint8Array([1, 2, 3]));
    expect(trackManager.getSinger('backing').singerFileMissing).to.equal(true);
    expect(state.project).to.deep.equal({ bpm: 88, timeSignature: [6, 8] });
    expect(dom.bpmInput.value).to.equal('88');
    expect(state.currentProjectFilePath).to.equal(targetPath);
    expect(state.projectExt.root).to.deep.equal(replacement.ext);
    expect(state.isDirty).to.equal(false);
    expect(history.canUndo()).to.equal(false);
    expect(api.closeAllFragmentEditors.calledOnce).to.equal(true);
    expect(applied.calledOnce).to.equal(true);
  });
});
