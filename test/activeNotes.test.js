'use strict';
/**
 * 参与合成音符的共享真源（shared/activeNotes.js）。
 *
 * 重点锁定 **float32 时间精度容差**：工程落盘的 start/duration 是 float32，
 * 读回后 start + duration 会比相邻音符的 start 多出 1e-5 拍级（64 拍附近约
 * 4e-6，随拍位置增大）。若不设容差，这些"假重叠"会让后一个音符被静音
 * （跨音高判未激活）或被裁剪成零长度残片。
 */
const { expect } = require('chai');
const {
  NOTE_TIME_EPS,
  computeInactiveNoteIds,
  clipNotesToDuration,
  computeActiveClippedNotes,
  lastNoteEnd,
  firstNoteStart,
} = require('../src/shared/activeNotes.js');

const f32 = (v) => Math.fround(v);

// 一段"从磁盘读回"的相邻音符：A [64, 64.2)，B 从 64.2 开始。
// f32(64) + f32(0.2) = 64.2000030547…，f32(64.2) = 64.19999999… → 假重叠 3.05e-6 拍。
const A_START = f32(64);
const A_DUR = f32(0.2);
const A_END = A_START + A_DUR;
const B_START = f32(64.2);
const FAKE_GAP = A_END - B_START;

function makeNote(id, start, duration, pitch = 60) {
  return { id, start, duration, pitch, lyric: 'la' };
}

describe('shared/activeNotes', () => {
  describe('NOTE_TIME_EPS 的取值依据', () => {
    it('容差覆盖 float32 假重叠，但小于最小真实重叠（1 MIDI tick）', () => {
      expect(FAKE_GAP).to.be.greaterThan(0);
      expect(FAKE_GAP).to.be.lessThan(NOTE_TIME_EPS);
      expect(NOTE_TIME_EPS).to.be.lessThan(1 / 480);
      // 下限：要盖住工程上限附近的 float32 ulp（4096 拍约 4.9e-4）。
      expect(NOTE_TIME_EPS).to.be.greaterThan(4.9e-4);
    });
  });

  describe('computeInactiveNoteIds', () => {
    it('float32 假重叠不产生未激活音符（跨音高）', () => {
      const notes = [
        makeNote(1, A_START, A_DUR, 60),
        makeNote(2, B_START, f32(0.16), 62),
      ];
      expect(computeInactiveNoteIds(notes).size).to.equal(0);
    });

    it('真实重叠仍然标记后一个为未激活', () => {
      const notes = [
        makeNote(1, A_START, A_DUR, 60),
        makeNote(2, f32(64.1), f32(0.5), 62), // 与 A 重叠 0.06 拍
      ];
      expect([...computeInactiveNoteIds(notes)]).to.deep.equal([2]);
    });

    it('保留原始顺序语义：同 start 时先插入者激活', () => {
      const notes = [
        makeNote(1, 1, 0.5, 60),
        makeNote(2, 1, 1, 62), // 更长，但后插入 → 未激活
      ];
      expect([...computeInactiveNoteIds(notes)]).to.deep.equal([2]);
      const reversed = [notes[1], notes[0]];
      expect([...computeInactiveNoteIds(reversed)]).to.deep.equal([1]);
    });

    it('checks earlier active notes after an out-of-order insertion, ignoring inactive tails', () => {
      const notes = [
        makeNote(1, 4, 2),
        makeNote(2, 0, 1),
        makeNote(3, 5, 4),
        makeNote(4, 6, 1),
        makeNote(5, 0.5, 0.25),
      ];
      expect([...computeInactiveNoteIds(notes)]).to.deep.equal([3, 5]);
    });

    it('容差内相接（end = next.start + 5e-4 拍）不判重叠', () => {
      const notes = [
        makeNote(1, 0, 1, 60),
        makeNote(2, 1 - NOTE_TIME_EPS / 2, 1, 62),
      ];
      expect(computeInactiveNoteIds(notes).size).to.equal(0);
    });

    it('超出容差的相接（end = next.start + 2e-3 拍）判为重叠', () => {
      const notes = [
        makeNote(1, 0, 1, 60),
        makeNote(2, 1 - 2 * NOTE_TIME_EPS, 1, 62),
      ];
      expect([...computeInactiveNoteIds(notes)]).to.deep.equal([2]);
    });

    it('亚毫秒音符之间仍能判定真实重叠（容差按区间宽度收缩）', () => {
      const notes = [
        makeNote(1, 5, 4e-4, 60),
        makeNote(2, 5.0001, 4e-4, 62),
      ];
      expect([...computeInactiveNoteIds(notes)]).to.deep.equal([2]);
    });
  });

  describe('clipNotesToDuration', () => {
    it('float32 造成的末端溢出（< 容差）不裁剪，不留残片', () => {
      const fragDuration = A_END - FAKE_GAP; // 恰好等于 B_START
      const note = makeNote(1, A_START, A_DUR);
      const out = clipNotesToDuration([note], fragDuration);
      expect(out).to.have.length(1);
      expect(out[0]).to.equal(note);
      expect(out[0].duration).to.equal(A_DUR);
    });

    it('真实溢出仍然裁剪到分片末', () => {
      const out = clipNotesToDuration([makeNote(1, 2, 2)], 3);
      expect(out).to.have.length(1);
      expect(out[0].duration).to.be.closeTo(1, 1e-12);
      expect(out[0]).to.not.equal(undefined);
    });

    it('起点落在分片末容差内视为越界，直接丢弃', () => {
      const out = clipNotesToDuration([makeNote(1, 4 - NOTE_TIME_EPS / 2, 0.5)], 4);
      expect(out).to.deep.equal([]);
    });

    it('起点明显早于分片末的音符保留', () => {
      const out = clipNotesToDuration([makeNote(1, 3.5, 0.1)], 4);
      expect(out).to.have.length(1);
    });

    it('极小分片（< 4 × 容差）不会把全部音符当成越界丢掉', () => {
      // 分片 5e-4 拍，音符 [1e-4, 3e-4)：绝对容差会盖住整个分片。
      const out = clipNotesToDuration([makeNote(1, 1e-4, 2e-4)], 5e-4);
      expect(out).to.have.length(1);
      expect(out[0].duration).to.equal(2e-4);
    });
  });

  describe('computeActiveClippedNotes', () => {
    it('float32 假重叠的两音都保留，并按 start 排序', () => {
      const notes = [
        makeNote(2, B_START, f32(0.16), 62),
        makeNote(1, A_START, A_DUR, 60),
      ];
      const out = computeActiveClippedNotes({ duration: 100 }, notes);
      expect(out.map((n) => n.id)).to.deep.equal([1, 2]);
    });

    it('真实跨音高重叠只保留先激活的音符', () => {
      const notes = [
        makeNote(1, A_START, A_DUR, 60),
        makeNote(2, f32(64.05), f32(0.3), 62),
      ];
      const out = computeActiveClippedNotes({ duration: 100 }, notes);
      expect(out.map((n) => n.id)).to.deep.equal([1]);
    });
  });

  describe('lastNoteEnd / firstNoteStart', () => {
    it('取 max(start+duration) 与 min(start)，不依赖数组顺序', () => {
      const notes = [
        makeNote(1, 5, 1),
        makeNote(2, 0.5, 10), // 更早开始、更晚结束
        makeNote(3, 2, 0.1),
      ];
      expect(lastNoteEnd(notes)).to.equal(10.5);
      expect(firstNoteStart(notes)).to.equal(0.5);
    });

    it('空数组返回 0', () => {
      expect(lastNoteEnd([])).to.equal(0);
      expect(firstNoteStart([])).to.equal(0);
    });
  });
});
