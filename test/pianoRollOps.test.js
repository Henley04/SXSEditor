const { expect } = require('chai');
const {
  MIN_NOTE_DURATION,
  DEFAULT_NOTE_DURATION,
  snapBeat,
  durationFloor,
  quantizeNotes,
  yToPitch,
  pitchToY,
  beatToX,
  xToBeat,
  secondsToBeat,
  computeFitBeatWidth,
  computePitchCenterScroll,
  clampScroll,
  notesSnapshot,
  notesFingerprint,
  lyricDisplayValue,
  applyLyricValue,
} = require('../src/renderer/pianoRoll/ops.js');

describe('主窗口钢琴卷帘 · 纯运算', () => {
  describe('吸附与量化', () => {
    it('snapBeat 四舍五入到网格，关闭吸附时原值返回', () => {
      expect(snapBeat(0.13, 0.25)).to.equal(0.25);
      expect(snapBeat(0.11, 0.25)).to.equal(0);
      expect(snapBeat(1.37, 1)).to.equal(1);
      expect(snapBeat(1.62, 1)).to.equal(2);
      expect(snapBeat(2.333, 0)).to.equal(2.333);
      expect(snapBeat(Number.NaN, 0.25)).to.equal(0);
    });

    it('durationFloor 不低于吸附网格，也不低于十六分音符', () => {
      expect(durationFloor(0)).to.equal(MIN_NOTE_DURATION);
      expect(durationFloor(0.25)).to.equal(0.25);
      expect(durationFloor(1)).to.equal(1);
    });

    it('quantizeNotes 只返回需要改动的音符，且不改入参', () => {
      const notes = [
        { id: 1, start: 0.13, duration: 1, pitch: 60 },
        { id: 2, start: 1.0, duration: 1, pitch: 62 },
        { id: 3, start: 2.37, duration: 1, pitch: 64 },
      ];
      const snapshot = JSON.parse(JSON.stringify(notes));
      const all = quantizeNotes(notes, null, 0.25);
      expect(all.changed).to.equal(true);
      expect(all.updates).to.deep.equal([
        { id: 1, start: 0.25 },
        { id: 3, start: 2.25 },
      ]);
      expect(notes).to.deep.equal(snapshot);

      const onlyTwo = quantizeNotes(notes, new Set([2]), 0.25);
      expect(onlyTwo.changed).to.equal(false);
      expect(onlyTwo.updates).to.deep.equal([]);
    });

    it('quantizeNotes 在网格关闭时不做任何事', () => {
      const result = quantizeNotes([{ id: 1, start: 0.3 }], null, 0);
      expect(result.changed).to.equal(false);
    });
  });

  describe('坐标换算', () => {
    it('音高与 y 互为逆运算，并钳在 0..127', () => {
      const rowHeight = 12;
      expect(pitchToY(60, rowHeight)).to.equal((127 - 60) * 12);
      expect(yToPitch(pitchToY(60, rowHeight), rowHeight)).to.equal(60);
      expect(yToPitch(-100, rowHeight)).to.equal(127);
      expect(yToPitch(127 * rowHeight, rowHeight)).to.equal(0);
      expect(yToPitch(999 * rowHeight, rowHeight)).to.equal(0);
    });

    it('拍与 x 互为逆运算；秒转拍按 BPM', () => {
      expect(beatToX(4, 30)).to.equal(120);
      expect(xToBeat(120, 30)).to.equal(4);
      expect(secondsToBeat(2, 120)).to.equal(4);
      expect(secondsToBeat(2, 60)).to.equal(2);
    });
  });

  describe('视口适配', () => {
    it('computeFitBeatWidth 让分片填满内容区，并钳在 10..90', () => {
      expect(computeFitBeatWidth(16, 320)).to.equal(20);
      expect(computeFitBeatWidth(4, 320)).to.equal(80);
      expect(computeFitBeatWidth(2, 320)).to.equal(90);
      expect(computeFitBeatWidth(64, 320)).to.equal(10);
      expect(computeFitBeatWidth(0, 320)).to.equal(null);
      expect(computeFitBeatWidth(16, 0)).to.equal(null);
    });

    it('computePitchCenterScroll 让音域居中，无音符时用兜底音高', () => {
      const rowHeight = 12;
      const viewHeight = 240;
      const centered = computePitchCenterScroll(
        [{ pitch: 60 }, { pitch: 72 }],
        viewHeight,
        rowHeight,
      );
      // 中心音高 66 → 行顶 y = (127-66)*12，再减半个视口 + 半行
      expect(centered).to.equal((127 - 66) * rowHeight - viewHeight / 2 + rowHeight / 2);
      expect(computePitchCenterScroll([], viewHeight, rowHeight, 60))
        .to.equal((127 - 60) * rowHeight - viewHeight / 2 + rowHeight / 2);
    });

    it('clampScroll 把滚动量钳在 0..(内容-视口)', () => {
      expect(clampScroll(-20, 1000, 400)).to.equal(0);
      expect(clampScroll(200, 1000, 400)).to.equal(200);
      expect(clampScroll(900, 1000, 400)).to.equal(600);
      expect(clampScroll(50, 100, 400)).to.equal(0);
      expect(clampScroll(Number.NaN, 1000, 400)).to.equal(0);
    });
  });

  describe('音符快照与指纹', () => {
    const notes = [
      { id: 1, start: 0, duration: 1, pitch: 60, lyric: 'あ' },
      { id: 2, start: 1, duration: 0.5, pitch: 62, lyric: 'い' },
    ];

    it('notesSnapshot 是深拷贝（改快照不影响原数组）', () => {
      const snapshot = notesSnapshot(notes);
      snapshot[0].pitch = 40;
      expect(notes[0].pitch).to.equal(60);
    });

    it('notesFingerprint 与顺序无关，但能识别内容变化', () => {
      const base = notesFingerprint(notes);
      const reordered = notesFingerprint([notes[1], notes[0]]);
      expect(reordered).to.equal(base);

      const moved = notes.map((note) => ({ ...note }));
      moved[0].start = 0.5;
      expect(notesFingerprint(moved)).to.not.equal(base);

      const lyricChanged = notes.map((note) => ({ ...note }));
      lyricChanged[1].lyric = 'う';
      expect(notesFingerprint(lyricChanged)).to.not.equal(base);

      expect(notesFingerprint([])).to.equal('');
    });
  });

  describe('歌词取值', () => {
    it('lyricDisplayValue 把延续音显示为 -', () => {
      expect(lyricDisplayValue({ lyric: 'あ' })).to.equal('あ');
      expect(lyricDisplayValue({ lyric: '', isContinuation: true })).to.equal('-');
      expect(lyricDisplayValue({ lyric: '', isSlur: true })).to.equal('-');
      expect(lyricDisplayValue({ lyric: '', noteType: 3 })).to.equal('-');
      expect(lyricDisplayValue(null)).to.equal('');
    });

    it('applyLyricValue 与编辑器一致地处理延续音与普通歌词', () => {
      const note = { lyric: 'あ', noteType: 2, isContinuation: false, isSlur: false, phonemeAdjustments: [{ a: 1 }] };
      applyLyricValue(note, '-');
      expect(note.lyric).to.equal('');
      expect(note.isContinuation).to.equal(true);
      expect(note.isSlur).to.equal(true);
      expect(note.noteType).to.equal(3);
      expect(note.phonemeAdjustments).to.equal(null);

      applyLyricValue(note, 'か');
      expect(note.lyric).to.equal('か');
      expect(note.isContinuation).to.equal(false);
      expect(note.noteType).to.equal(2);

      applyLyricValue(note, '   ');
      expect(note.noteType).to.equal(1);
    });

    it('DEFAULT_NOTE_DURATION 不小于最小时长', () => {
      expect(DEFAULT_NOTE_DURATION).to.be.at.least(MIN_NOTE_DURATION);
    });
  });
});
