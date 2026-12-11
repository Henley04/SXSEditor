const { expect } = require('chai');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  writeFileAtomic,
  cleanupWriteArtifacts,
} = require('../src/main/atomicWrite.js');

/**
 * 原子写盘与残留清理。
 *
 * 这里盯的都是"偶现"类问题 —— 它们只在并发或进程中途退出时才出现，靠手工
 * 点保存复现不了，所以每条断言都直接构造出那个窗口：
 *   · 同一目标被两笔写盘同时推进 → .bak 必须是**上一版**内容，且只有一份；
 *   · 写盘中途失败 → 原文件不动、不留 .tmp-*；
 *   · 闪退残留（.bak / .tmp-*）→ 工程打开成功后由 cleanupWriteArtifacts 清掉，
 *     但目标文件不在时一份都不许删（那是仅存的恢复副本）；
 *   · 清理必须排在在途写盘之后，否则会删掉写盘正要用的兜底文件。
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

  it('cleanupWriteArtifacts 清掉 .bak 与闪退残留的 .tmp-*，不碰别的文件', async () => {
    fs.writeFileSync(file, 'current');
    fs.writeFileSync(`${file}.bak`, 'previous');
    fs.writeFileSync(`${file}.tmp-4242-1700000000000`, 'half written');
    fs.writeFileSync(`${file}.tmp-1-2`, 'another session');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');

    const res = await cleanupWriteArtifacts(file);

    expect(res.removed).to.equal(3);
    expect(siblings()).to.deep.equal(['notes.txt', 'proj.sxsproj']);
    expect(fs.readFileSync(file, 'utf8')).to.equal('current');
  });

  it('目标文件不在时一份残留都不删（那是仅存的恢复副本）', async () => {
    // 闪退卡在两次 rename 之间：原文件已变成 .bak，临时文件还没就位
    fs.writeFileSync(`${file}.bak`, 'only copy');
    fs.writeFileSync(`${file}.tmp-4242-1700000000000`, 'newest copy');

    const res = await cleanupWriteArtifacts(file);

    expect(res.removed).to.equal(0);
    expect(siblings()).to.deep.equal(['proj.sxsproj.bak', 'proj.sxsproj.tmp-4242-1700000000000']);
  });

  it('清理排在在途写盘之后执行，不会删掉写盘正要用的兜底文件', async () => {
    fs.writeFileSync(file, 'v1');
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
    await Promise.all([write, clean]);

    expect(fs.readFileSync(file, 'utf8')).to.equal('v2');
    // 清理排在写盘之后 → 这一轮新建的 .bak 也被清掉；
    // 若两者并发，清理会先跑完（当时还没有 .bak），最终 .bak 反而会留下来
    expect(fs.existsSync(`${file}.bak`)).to.equal(false);
    expect(siblings()).to.deep.equal(['proj.sxsproj']);
  });
});
