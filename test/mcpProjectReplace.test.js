'use strict';
/**
 * MCP 切换/修改工程不得静默丢掉嗓音载荷。
 *
 * 回归背景：`createSinger()` 是显式字段白名单（运行时 Buffer 不该写进工程
 * JSON），所以 `trackManager.addSinger(entry)` 只恢复名字/颜色/路径。界面的
 * `loadProject()` 之后会按 `embeddedSingerData` / `singerFilePath` 再读一次
 * 载荷，MCP 的 `project.replace` / `project.loadFrom` 却直接 addSinger 就
 * 收工：轨道名照常显示，推理时 prompt cond 退回零填充，听感变成默认音色，
 * 界面上也没有任何缺失提示。
 *
 * 这里锁住三条不变量：
 *   1. inline 载荷（embeddedSingerData）在 project.replace 后仍在；
 *   2. 引用的 .sxssinger 缺失时置 singerFileMissing（UI 会显示警告）；
 *   3. project.get → project.replace 的往返（快照按设计不含 Buffer）沿用
 *      同 id 轨道的运行时载荷，而不是把音色清空。
 */
const { expect } = require('chai');

// mcpAutomation → exportDialog.js 直接 import 了 .css，Node 没有 webpack loader。
// 用扩展名钩子而不是临时改 Module._load：其他测试文件会改写 Module.prototype.require，
// 把补丁挂在 _load 上会被它们绕过。
require.extensions['.css'] = function () {};

let mcp;
let state;
let trackManager;

const exec = (method, params) => mcp._executeForTests(method, params);

function baseDoc(singers, fragments = []) {
  return {
    project: { bpm: 120, timeSignature: [4, 4] },
    singers,
    fragments,
  };
}

describe('MCP 工程切换/修改 — 嗓音载荷不丢', () => {
  before(async () => {
    document.body.innerHTML = `
      <div id="singer-list"></div>
      <div id="fragment-canvas-container">
        <canvas id="fragment-canvas"></canvas>
        <canvas id="fragment-playhead-canvas"></canvas>
      </div>
      <div id="piano-roll-wrap">
        <canvas id="piano-roll"></canvas>
        <canvas id="piano-keys"></canvas>
      </div>
    `;
    ({ state, trackManager } = await import('../src/renderer/state.js'));
    mcp = await import('../src/renderer/mcpAutomation.js');
  });

  beforeEach(() => {
    trackManager.clearAll();
    state.selectedSingerId = null;
    state.selectedFragmentId = null;
    state.currentProjectFilePath = null;
    state.isDirty = false;
    state.project = { bpm: 120, timeSignature: [4, 4] };
    window.electronAPI = {
      closeAllFragmentEditors: async () => {},
      authorizePath: async () => ({ success: true }),
      fileExists: async () => false,
      readFileBuffer: async () => new ArrayBuffer(0),
      readFile: async () => '',
      sendMcpAutomationEvent: () => {},
    };
  });

  it('project.replace 恢复 embeddedSingerData 里的音色/标注（不再退回默认音色）', async () => {
    const wavBytes = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01]); // "RIFF.."
    const singerData = { duration: 1.5, time: [0, 500, 1000], f0: [220, 221, 222] };
    const result = await exec('project.replace', {
      project: baseDoc([{
        id: 's1',
        singerName: '甲',
        embeddedSingerData: {
          wavBase64: Buffer.from(wavBytes).toString('base64'),
          midiNotes: [{ pitch: 60, start: 0, duration: 1 }],
          f0Data: [220, 221],
          singerData,
          wavDuration: 1.5,
        },
      }]),
    });

    const singer = trackManager.getSinger('s1');
    expect(singer, '工程里的歌手应已创建').to.be.an('object');
    expect(singer.wavBuffer, 'wavBuffer 必须从 embeddedSingerData 恢复').to.be.instanceOf(ArrayBuffer);
    expect(new Uint8Array(singer.wavBuffer)).to.deep.equal(wavBytes);
    expect(singer.singerData, 'singerData 决定 prompt cond，丢了就是默认音色').to.deep.equal(singerData);
    expect(singer.midiNotes).to.deep.equal([{ pitch: 60, start: 0, duration: 1 }]);
    expect(singer.f0Data).to.deep.equal([220, 221]);
    expect(singer.wavDuration).to.equal(1.5);
    expect(result.warnings, '载荷正常时不应报缺失').to.equal(undefined);
  });

  it('project.replace 在 .sxssinger 缺失时置 singerFileMissing 并返回警告（UI 可见）', async () => {
    window.electronAPI.fileExists = async () => false;
    const result = await exec('project.replace', {
      project: baseDoc([{ id: 's2', singerName: '乙', singerFilePath: '/nonexistent/voice.sxssinger' }]),
    });

    const singer = trackManager.getSinger('s2');
    expect(singer.singerFileMissing, '缺失要落到 UI 会读的标记上').to.equal(true);
    expect(result.warnings).to.be.an('array').with.length(1);
    expect(result.warnings[0]).to.include({ code: 'SINGER_MISSING', singerId: 's2' });
  });

  it('project.get → project.replace 往返沿用同 id 轨道的运行时载荷', async () => {
    const singerData = { duration: 2, time: [0, 1000] };
    await exec('project.replace', {
      project: baseDoc([{
        id: 's3',
        singerName: '丙',
        embeddedSingerData: { wavBase64: 'AAAA', singerData },
      }]),
    });
    // 快照按设计不含 Buffer（singerData 仍在，但决定音色的 wavBuffer 被剥掉）。
    const snapshot = await exec('project.get', {});
    expect(snapshot.singers[0].wavBuffer).to.equal(undefined);

    await exec('project.replace', { project: snapshot });
    const singer = trackManager.getSinger('s3');
    expect(singer.singerData, '同 id 应沿用内存里的音色').to.deep.equal(singerData);
    expect(singer.wavBuffer).to.be.instanceOf(ArrayBuffer);
  });

  it('project.loadFrom 打开另一份工程时同样恢复载荷并清理选择态', async () => {
    const singerData = { duration: 3, time: [0, 1500] };
    const doc = baseDoc([{
      id: 's4',
      singerName: '丁',
      embeddedSingerData: { wavBase64: 'AQID', singerData },
    }]);
    window.electronAPI.readFile = async () => JSON.stringify(doc);
    state.selectedSingerId = 'stale-from-previous-project';

    const result = await exec('project.loadFrom', { path: '/tmp/another.sxsproj' });

    const singer = trackManager.getSinger('s4');
    expect(singer.singerData, 'loadFrom 与界面打开必须同一套恢复语义').to.deep.equal(singerData);
    expect(state.currentProjectFilePath).to.equal('/tmp/another.sxsproj');
    expect(state.isDirty).to.equal(false);
    expect(state.selectedSingerId, '旧工程的选择不能残留在新工程上').to.equal(null);
    expect(result.singers[0].singerName).to.equal('丁');
  });

  it('project.apply 删除选中歌手后清理选择态（不残留上一轨）', async () => {
    await exec('project.replace', {
      project: baseDoc([{ id: 's8', singerName: '辛' }, { id: 's9', singerName: '壬' }]),
    });
    state.selectedSingerId = 's8';

    await exec('project.apply', { operations: [{ op: 'remove_singer', id: 's8' }] });

    expect(trackManager.getSinger('s8')).to.equal(null);
    expect(state.selectedSingerId).to.equal(null);
  });

  it('project.replace 失败回滚时旧轨道的嗓音载荷原样保留', async () => {
    const singerData = { duration: 1, time: [0] };
    await exec('project.replace', {
      project: baseDoc([{
        id: 's5',
        singerName: '戊',
        embeddedSingerData: { wavBase64: 'AAAA', singerData },
      }]),
    });
    // 让装载中途失败：第二个歌手的载荷读取抛错。
    window.electronAPI.authorizePath = async () => { throw new Error('boom'); };
    let err = null;
    try {
      await exec('project.replace', {
        project: baseDoc([
          { id: 's6', singerName: '己', singerFilePath: '/x.sxssinger' },
          { id: 's7', singerName: '庚', singerFilePath: '/y.sxssinger' },
        ]),
      });
    } catch (e) {
      err = e;
    }
    expect(err, '失败应向上抛').to.be.an('error');
    const singer = trackManager.getSinger('s5');
    expect(singer, '回滚后旧歌手仍在').to.be.an('object');
    expect(singer.singerData).to.deep.equal(singerData);
    expect(singer.wavBuffer).to.be.instanceOf(ArrayBuffer);
  });
});
