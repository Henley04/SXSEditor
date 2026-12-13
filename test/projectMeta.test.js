const { expect } = require('chai');
const {
  parsePositiveBpm,
  normalizeBpm,
  parseTimeSignature,
  normalizeTimeSignature,
} = require('../src/shared/projectMeta');

describe('shared/projectMeta & project BPM normalization', () => {
  let state;
  let dom;
  let applyProjectDocument;
  let executeMcp;
  let prevCssHook;
  let hadCssHook;

  before(async () => {
    hadCssHook = Object.prototype.hasOwnProperty.call(require.extensions, '.css');
    prevCssHook = require.extensions['.css'];
    require.extensions['.css'] = () => {};
    ({ state, dom } = await import('../src/renderer/state.js'));
    ({ applyProjectDocument } = await import('../src/renderer/projectManager.js'));
    ({ _executeForTests: executeMcp } = await import('../src/renderer/mcpAutomation.js'));
  });

  after(() => {
    if (hadCssHook) require.extensions['.css'] = prevCssHook;
    else delete require.extensions['.css'];
  });

  it('parsePositiveBpm parses positive numbers and numeric strings', () => {
    expect(parsePositiveBpm(88)).to.equal(88);
    expect(parsePositiveBpm(127.5)).to.equal(127.5);
    expect(parsePositiveBpm('88')).to.equal(88);
    expect(parsePositiveBpm(' 96.25 ')).to.equal(96.25);

    for (const bad of [0, -88, NaN, Infinity, -Infinity, '', '   ', 'abc', true, false, null, undefined, {}, [88]]) {
      expect(parsePositiveBpm(bad), `bad=${JSON.stringify(bad)}`).to.equal(null);
    }
  });

  it('normalizeBpm falls back to 120 only when invalid', () => {
    expect(normalizeBpm('88')).to.equal(88);
    expect(normalizeBpm(0)).to.equal(120);
    expect(normalizeBpm('abc', 100)).to.equal(100);
  });

  it('parseTimeSignature & normalizeTimeSignature handle numeric strings and invalid inputs', () => {
    expect(parseTimeSignature([3, 4])).to.deep.equal([3, 4]);
    expect(parseTimeSignature(['4', '4'])).to.deep.equal([4, 4]);
    expect(parseTimeSignature([' 6 ', '8'])).to.deep.equal([6, 8]);

    for (const bad of [null, undefined, '4/4', [4], [4, 4, 4], [0, 4], [4, -2], [3.5, 4], ['a', '4']]) {
      expect(parseTimeSignature(bad), `bad=${JSON.stringify(bad)}`).to.equal(null);
    }
    expect(normalizeTimeSignature(['4', '4'])).to.deep.equal([4, 4]);
    expect(normalizeTimeSignature('4/4')).to.deep.equal([4, 4]);
  });

  it('applyProjectDocument coerces string bpm and timeSignature to numbers', async () => {
    const prevProject = { ...state.project };
    const prevPath = state.currentProjectFilePath;
    const prevApi = window.electronAPI;
    window.electronAPI = { ...(prevApi || {}), setDirty() {} };
    try {
      await applyProjectDocument({
        project: { bpm: '88', timeSignature: ['4', '4'] },
        singers: [],
        fragments: [],
      }, 'test.sxsproj');
      expect(state.project.bpm).to.equal(88);
      expect(state.project.bpm).to.be.a('number');
      expect(state.project.timeSignature).to.deep.equal([4, 4]);
    } finally {
      state.project = prevProject;
      state.currentProjectFilePath = prevPath;
      window.electronAPI = prevApi;
    }
  });

  it('MCP set_project coerces string bpm/timeSignature and rejects invalid bpm', async () => {
    const prevProject = { ...state.project };
    const prevApi = window.electronAPI;
    const prevBody = document.body.innerHTML;
    const prevDom = {
      singerListEl: dom.singerListEl,
      fragmentContainer: dom.fragmentContainer,
      fragmentCanvas: dom.fragmentCanvas,
      fragmentPlayheadCanvas: dom.fragmentPlayheadCanvas,
    };
    document.body.innerHTML = `
      <div id="singer-list"></div>
      <div id="fragment-canvas-container">
        <canvas id="fragment-canvas"></canvas>
        <canvas id="fragment-playhead-canvas"></canvas>
      </div>
    `;
    const container = document.getElementById('fragment-canvas-container');
    Object.defineProperty(container, 'clientWidth', { value: 1200, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 460, configurable: true });
    dom.singerListEl = document.getElementById('singer-list');
    dom.fragmentContainer = container;
    dom.fragmentCanvas = document.getElementById('fragment-canvas');
    dom.fragmentPlayheadCanvas = document.getElementById('fragment-playhead-canvas');
    window.electronAPI = { ...(prevApi || {}), setDirty() {}, sendMcpAutomationEvent() {} };
    try {
      await executeMcp('project.apply', {
        operations: [{ op: 'set_project', value: { bpm: '88', timeSignature: ['4', '4'] } }],
      });
      expect(state.project.bpm).to.equal(88);
      expect(state.project.timeSignature).to.deep.equal([4, 4]);

      let err = null;
      try {
        await executeMcp('project.apply', {
          operations: [{ op: 'set_project', value: { bpm: 'abc' } }],
        });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.an('error');
      expect(err.code).to.equal('VALIDATION_ERROR');
      expect(err.field).to.equal('operations[0].value.bpm');
      // Failed op must not corrupt state.project.bpm
      expect(state.project.bpm).to.equal(88);
    } finally {
      state.project = prevProject;
      window.electronAPI = prevApi;
      document.body.innerHTML = prevBody;
      Object.assign(dom, prevDom);
    }
  });
});
