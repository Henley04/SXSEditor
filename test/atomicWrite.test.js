const { expect } = require('chai');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  writeFileAtomic,
  cleanupWriteArtifacts,
  _lockKey,
  _foldKeyString,
} = require('../src/main/atomicWrite.js');

/**
 * 原子写盘与残留清理。
 *
 * 这里盯的都是"偶现"类问题 —— 它们只在并发或进程中途退出时才出现，靠手工
 * 点保存复现不了，所以每条断言都直接构造出那个窗口：
 *   · 同一目标被两笔写盘同时推进 → .bak 必须是**上一版**内容，且只有一份；
 *   · 写盘中途失败 → 原文件不动、不留 .tmp-*；
 *   · 清理只删"与主文件相同"的 .bak 副本与 .tmp-*，内容不同的 .bak 是真上一版，保留；
 *   · 目标文件不在 / 目标是目录 → 一份都不删（那是仅存的恢复副本）；
 *   · 清理必须排在在途写盘之后，否则会删掉写盘正要用的兜底文件；
 *   · 不同目标不互相串行（锁的粒度是路径，不是全局）。
 */
describe('atomicWrite — 写盘与残留清理', () => {
  let dir;
  let file;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sxs-atomic-'));
    file = path.join(dir, 'proj.sxsproj');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const siblings = () => fs.readdirSync(dir).sort();

  it('首次保存（原文件不存在）不产生 .bak', async () => {
    await writeFileAtomic(file, 'first');
    expect(fs.readFileSync(file, 'utf8')).to.equal('first');
    expect(fs.existsSync(`${file}.bak`)).to.equal(false);
    expect(siblings()).to.deep.equal(['proj.sxsproj']);
  });

  it('同一目标的并发写盘串行：只留一份 .bak，且它是上一版内容', async () => {
    fs.writeFileSync(file, 'v0');
    const payloads = ['v1', 'v2', 'v3', 'v4'];
    await Promise.all(payloads.map((v) => writeFileAtomic(file, v)));

    // 落盘顺序 = 调用顺序：最后一笔写赢
    expect(fs.readFileSync(file, 'utf8')).to.equal('v4');
    // .bak 是上一版，而不是刚保存内容的副本（并发交错时会出现后者）
    expect(fs.readFileSync(`${file}.bak`, 'utf8')).to.equal('v3');
    // 没有任何 .tmp-* 留下
    expect(siblings()).to.deep.equal(['proj.sxsproj', 'proj.sxsproj.bak']);
  });

  it('写盘中途失败：原文件不动，且不留 .tmp-* 残留', async () => {
    fs.writeFileSync(file, 'old');
    const orig = fs.promises.rename;
    global.__sinonSandbox.stub(fs.promises, 'rename').callsFake(async (from, to) => {
      // 只让"临时文件就位"这一步失败，前面的 file→bak 与回滚照常走
      if (to === file && String(from).includes('.tmp-')) {
        const err = new Error('simulated lock');
        err.code = 'EACCES';
        throw err;
      }
      return orig(from, to);
    });

    let error = null;
    try {
      await writeFileAtomic(file, 'new');
    } catch (err) {
      error = err;
    }
    expect(error).to.be.an('error');
    expect(fs.readFileSync(file, 'utf8')).to.equal('old');
    // 回滚把 .bak 吃回了原位，失败路径上不该剩任何伴生文件
    expect(siblings()).to.deep.equal(['proj.sxsproj']);
  });

  it('backup:false 的写盘不产生 .bak，并顺手清掉旧 .bak', async () => {
    fs.writeFileSync(file, 'old');
    fs.writeFileSync(`${file}.bak`, 'older');

    await writeFileAtomic(file, 'new', { backup: false });

    expect(fs.readFileSync(file, 'utf8')).to.equal('new');
    expect(siblings()).to.deep.equal(['proj.sxsproj']);
  });

  it('cleanup 只删与主文件相同的 .bak 与 .tmp-*，保留真正的上一版', async () => {
    fs.writeFileSync(file, 'current');
    fs.writeFileSync(`${file}.bak`, 'previous');
    fs.writeFileSync(`${file}.tmp-4242-1700000000000`, 'half written');
    fs.writeFileSync(`${file}.tmp-1-2-abcd1234`, 'another session');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');

    const res = await cleanupWriteArtifacts(file);

    expect(res.removed).to.equal(2);
    // 内容不同的 .bak 是上一版，用户可能正打算回捞 —— 必须留着
    expect(fs.readFileSync(`${file}.bak`, 'utf8')).to.equal('previous');
    expect(siblings()).to.deep.equal(['notes.txt', 'proj.sxsproj', 'proj.sxsproj.bak']);
    expect(fs.readFileSync(file, 'utf8')).to.equal('current');
  });

  it('cleanup 删掉与主文件逐字节相同的 .bak（竞态产生的垃圾副本）', async () => {
    fs.writeFileSync(file, 'same content');
    fs.writeFileSync(`${file}.bak`, 'same content');

    const res = await cleanupWriteArtifacts(file);

    expect(res.removed).to.equal(1);
    expect(siblings()).to.deep.equal(['proj.sxsproj']);
  });

  it('大文件的 .bak 也按分块逐字节比较，不因 chunk 边界误判', async () => {
    const big = Buffer.alloc(600 * 1024, 0x5a);
    fs.writeFileSync(file, big);
    fs.writeFileSync(`${file}.bak`, big);

    const res = await cleanupWriteArtifacts(file);

    expect(res.removed).to.equal(1);
    expect(siblings()).to.deep.equal(['proj.sxsproj']);
  });

  it('目标文件不在时一份残留都不删（那是仅存的恢复副本）', async () => {
    // 闪退卡在两次 rename 之间：原文件已变成 .bak，临时文件还没就位
    fs.writeFileSync(`${file}.bak`, 'only copy');
    fs.writeFileSync(`${file}.tmp-4242-1700000000000`, 'newest copy');

    const res = await cleanupWriteArtifacts(file);

    expect(res.removed).to.equal(0);
    expect(siblings()).to.deep.equal(['proj.sxsproj.bak', 'proj.sxsproj.tmp-4242-1700000000000']);
  });

  it('目标路径是目录时早退，不删旁边的残留', async () => {
    fs.mkdirSync(file);
    fs.writeFileSync(`${file}.bak`, 'previous');
    fs.writeFileSync(`${file}.tmp-1-2`, 'half written');

    const res = await cleanupWriteArtifacts(file);

    expect(res.removed).to.equal(0);
    expect(fs.existsSync(`${file}.bak`)).to.equal(true);
    expect(fs.existsSync(`${file}.tmp-1-2`)).to.equal(true);
  });

  it('清理排在在途写盘之后执行，不会删掉写盘正要用的兜底文件', async () => {
    fs.writeFileSync(file, 'v1');
    fs.writeFileSync(`${file}.bak`, 'v0');
    fs.writeFileSync(`${file}.tmp-stale`, 'leftover from a crash');
    const orig = fs.promises.rename;
    let delayed = false;
    global.__sinonSandbox.stub(fs.promises, 'rename').callsFake(async (from, to) => {
      // 把第一处 rename（原文件 → .bak）拖住，制造"写盘进行中"的窗口
      if (!delayed) {
        delayed = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return orig(from, to);
    });

    const write = writeFileAtomic(file, 'v2');
    const clean = cleanupWriteArtifacts(file); // 写盘还没走完就发起清理
    const [, cleanRes] = await Promise.all([write, clean]);

    expect(fs.readFileSync(file, 'utf8')).to.equal('v2');
    // 若两者并发，清理会先跑完并删掉在途 tmp → 写盘第二步 rename 失败
    expect(cleanRes.removed).to.equal(1); // 只删了旧残留，没碰在途 tmp
    // 写盘新建的 .bak = v1，与 v2 不同 → 真上一版，保留
    expect(fs.readFileSync(`${file}.bak`, 'utf8')).to.equal('v1');
    expect(siblings()).to.deep.equal(['proj.sxsproj', 'proj.sxsproj.bak']);
  });

  it('不同目标的写盘不互相串行（锁粒度是路径）', async () => {
    const other = path.join(dir, 'other.sxsproj');
    const orig = fs.promises.rename;
    let writeADone = false;
    global.__sinonSandbox.stub(fs.promises, 'rename').callsFake(async (from, to) => {
      // 只拖住 A 的第二步 rename，给 B 一个插队窗口
      if (String(from).includes('proj.sxsproj.tmp-')) {
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      return orig(from, to);
    });

    const a = writeFileAtomic(file, 'a').then(() => { writeADone = true; });
    const b = writeFileAtomic(other, 'b');
    await b;

    expect(writeADone).to.equal(false); // B 没被 A 堵住
    await a;
    expect(fs.readFileSync(file, 'utf8')).to.equal('a');
    expect(fs.readFileSync(other, 'utf8')).to.equal('b');
  });

  it('锁键归一软链目录，并在 Windows / macOS 折叠大小写', () => {
    const realDir = path.join(dir, 'real');
    fs.mkdirSync(realDir);
    const linkDir = path.join(dir, 'link');
    try {
      fs.symlinkSync(realDir, linkDir, 'dir');
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
      return; // 某些 CI 不允许建目录软链，跳过软链断言
    }
    const a = _lockKey(path.join(linkDir, 'Proj.sxsproj'));
    const b = _lockKey(path.join(realDir, 'Proj.sxsproj'));
    expect(a).to.equal(b);

    expect(_foldKeyString('Proj.SXSPROJ', 'win32')).to.equal(_foldKeyString('proj.sxsproj', 'win32'));
    expect(_foldKeyString('Proj.SXSPROJ', 'darwin')).to.equal(_foldKeyString('proj.sxsproj', 'darwin'));
    expect(_foldKeyString('Proj.SXSPROJ', 'linux')).to.not.equal(_foldKeyString('proj.sxsproj', 'linux'));
  });
});
