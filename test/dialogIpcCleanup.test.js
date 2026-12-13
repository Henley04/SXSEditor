const { expect } = require('chai');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');

const { IPC_CHANNELS } = require('../src/shared/ipcChannels');

/**
 * file:cleanupWriteArtifacts 的 IPC 授权边界。
 *
 * 这是渲染层第一次拿到"删文件"能力，除了 isPathAllowed 之外还要把入参收窄到
 * 工程/素材扩展名。这里用 ipcMain.handle 的捕获 stub 直接调用真正注册上去的
 * handler，避免为了测一行判断去起 Electron。
 */
describe('dialogIpc — file:cleanupWriteArtifacts 授权边界', () => {
  let handlers;
  let dialogIpc;
  let originalLoad;

  before(() => {
    handlers = {};
    const securityStub = {
      isPathAllowed: () => true, // 隔离掉路径授权，单测只关心扩展名收窄这一层
      authorizePath: () => {},
      authorizePathExact: () => {},
      isAuthorizedAncestor: () => false,
    };
    const electronStub = {
      ipcMain: {
        handle: (channel, listener) => { handlers[channel] = listener; },
        removeHandler: () => {},
      },
      dialog: {},
      BrowserWindow: { fromWebContents: () => null },
      shell: {},
      app: { getPath: () => '/tmp/sxseditor-test', getLocale: () => 'zh-CN' },
    };

    originalLoad = Module._load;
    Module._load = function (request, parent, _isMain) {
      if (request === 'electron') return electronStub;
      if (request === './security' && parent && parent.filename.endsWith('dialogIpc.js')) {
        return securityStub;
      }
      return originalLoad.apply(this, arguments);
    };
    try {
      delete require.cache[require.resolve('../src/main/dialogIpc.js')];
      dialogIpc = require('../src/main/dialogIpc.js');
      dialogIpc.registerDialogIpc();
    } finally {
      Module._load = originalLoad;
    }
  });

  after(() => {
    delete require.cache[require.resolve('../src/main/dialogIpc.js')];
  });

  const invoke = (filePath) => handlers[IPC_CHANNELS.FILE_CLEANUP_ARTIFACTS]({}, filePath);

  it('非工程扩展名被拒绝，且磁盘上一份都不删', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sxs-ipc-'));
    try {
      const file = path.join(dir, 'notes.txt');
      fs.writeFileSync(file, 'same');
      fs.writeFileSync(`${file}.bak`, 'same');
      fs.writeFileSync(`${file}.tmp-1-2`, 'leftover');

      const res = await invoke(file);

      expect(res.success).to.equal(false);
      expect(fs.existsSync(`${file}.bak`)).to.equal(true);
      expect(fs.existsSync(`${file}.tmp-1-2`)).to.equal(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('工程扩展名允许清理，并返回删除数量', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sxs-ipc-'));
    try {
      const file = path.join(dir, 'proj.sxsproj');
      fs.writeFileSync(file, 'current');
      fs.writeFileSync(`${file}.bak`, 'current'); // 竞态垃圾副本
      fs.writeFileSync(`${file}.tmp-1-2`, 'leftover');

      const res = await invoke(file);

      expect(res.success).to.equal(true);
      expect(res.removed).to.equal(2);
      expect(fs.readdirSync(dir).sort()).to.deep.equal(['proj.sxsproj']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
