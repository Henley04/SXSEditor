#!/usr/bin/env node
/**
 * 音素帧分配体检（英语 / 日语→英语）。
 *
 * 背景：SoulX-Singer 没有时长预测器，`expand_states(features, mel2note)` 按帧 gather，
 * mel2token 是**唯一**的时长/对齐信号 —— 分到几帧，模型就把这个音素唱多长：
 *   · 0 帧 → 该音素的 embedding 一次都不会被取用，整段丢失（吞字）
 *   · 1 帧 = 20ms → 听不出这个音素（元音尤其致命：它是唯一能承载音高的音素）
 *
 * 现网规则（preprocessing._allocateEqual）与训练侧 DataProcessor.preprocess 一致：
 * 音符内每个音素等分。本脚本检查实际产物是否守住了这条契约。
 *
 * 用法：
 *   node scripts/diagnose_phoneme_allocation.js <project.sxsproj> [bpm]
 *   node scripts/diagnose_phoneme_allocation.js --words
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { TextProcessing } = require(path.join(ROOT, 'src/inference/pipeline/textProcessing'));
const { Preprocessing } = require(path.join(ROOT, 'src/inference/pipeline/preprocessing'));

const FRAME_MS = 20; // hop 480 / 24000

const tp = new TextProcessing();
const prep = new Preprocessing(tp);
const idx2phone = [];
for (const [k, v] of Object.entries(tp.phone2idx)) idx2phone[v] = k;

/** 跑一遍 notesToSequences，按 BOW..EOW 还原每个音符的音素帧数。 */
function analyze(notes, bpm) {
  const out = prep.notesToSequences(notes, bpm, null, null, 0, 0);
  const { mel2token, noteTextSeq, tokenCount } = out;
  const counts = new Array(tokenCount).fill(0);
  for (let f = 0; f < mel2token.length; f++) {
    const t = mel2token[f];
    if (t >= 0 && t < tokenCount) counts[t]++;
  }
  const notesInfo = [];
  let cur = null;
  let noteIdx = 0;
  for (let t = 0; t < tokenCount; t++) {
    const nm = idx2phone[noteTextSeq[t]] || '?';
    if (nm === '<BOW>') { cur = { entries: [], noteIdx }; continue; }
    if (nm === '<EOW>') {
      if (cur && cur.entries.length) {
        const n = notes[cur.noteIdx] || {};
        const real = cur.entries.filter(e => e.name !== '<SEP>' && e.name !== '<SP>');
        const total = real.reduce((s, e) => s + e.frames, 0);
        const vowel = real.filter(e => e.isVowel).reduce((s, e) => s + e.frames, 0);
        const fs2 = real.map(e => e.frames);
        const sepFrames = cur.entries.filter(e => e.name === '<SEP>').reduce((s, e) => s + e.frames, 0);
        notesInfo.push({
          lyric: n.lyric,
          durMs: Math.round((n.duration || 0) / bpm * 60 * 1000),
          entries: cur.entries,
          real,
          total,
          vowelShare: total > 0 ? vowel / total : 0,
          vowelFrames: vowel,
          zeroFrames: cur.entries.filter(e => e.frames === 0).map(e => e.name),
          unequal: fs2.length > 1 ? Math.max(...fs2) - Math.min(...fs2) : 0,
          // 帧预算装不下所有音素：按设计只能丢尾辅音/SEP（等分或元音优先都一样）
          starvedBudget: total + sepFrames < cur.entries.length,
        });
      }
      cur = null;
      noteIdx++;
      continue;
    }
    if (cur) cur.entries.push({ name: nm, frames: counts[t], isVowel: prep._isVowelByIdx(noteTextSeq[t]) });
  }
  return { frames: mel2token.length, notesInfo };
}

const fmt = (entries) => entries.map(e => `${e.name.replace(/^en_/, '')}:${e.frames}`).join(' ');

function runWords() {
  const words = [
    ['still', 0.488], ['will', 1.75], ['thing', 0.288], ['Just', 0.318],
    ['hello', 2], ['heart', 2], ['strength', 2], ['dreamed', 1.3],
    ["don't", 1], ['hello!', 1], ['la-la', 1], ['tell me', 1],
  ];
  console.log('| lyric | note | 元音占比 | 帧数偏差 | 分配 |');
  console.log('|---|---|---|---|---|');
  for (const [word, beats] of words) {
    const { notesInfo } = analyze([{ start: 0, duration: beats, pitch: 60, lyric: word }], 90);
    const ni = notesInfo[0];
    if (!ni) { console.log(`| ${word} | - | 没有音符 | | |`); continue; }
    console.log(`| ${word} | ${Math.round(beats / 90 * 60000)}ms | ${(ni.vowelShare * 100).toFixed(0)}% | ${ni.unequal} | ${fmt(ni.entries)} |`);
  }
  console.log('\n说明：等分契约下「帧数偏差」应为 0 或 1（floor 边界），元音不再被辅音挤到 1 帧。');
}

function runProject(file, bpmArg) {
  const proj = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const bpm = bpmArg || proj.bpm || (proj.project && proj.project.bpm) || 90;
  const frags = proj.fragments || [];
  const all = [];
  const unresolved = new Set();
  for (const frag of frags) {
    const notes = frag.notes || [];
    if (!notes.length) continue;
    for (const n of notes) {
      const ly = (n.lyric || '').trim();
      if (!ly) continue;
      const r = tp.resolveLyricToPhonemes(ly);
      if (r.length === 1 && r[0].name === ly) unresolved.add(ly);
    }
    let res;
    try { res = analyze(notes, bpm); } catch (e) { console.warn(`片段跳过: ${e.message}`); continue; }
    all.push(...res.notesInfo);
  }

  console.log(`file: ${file}  bpm=${bpm}  fragments=${frags.length}  notes=${all.length}`);
  console.log(unresolved.size
    ? `未解析歌词（会落 <UNK>）: ${unresolved.size} 种 → ${[...unresolved].slice(0, 30).join(' | ')}`
    : '未解析歌词（会落 <UNK>）: 0');

  const multi = all.filter(n => n.real.length >= 2);
  const shares = multi.map(n => n.vowelShare).sort((a, b) => a - b);
  const q = (p) => (shares.length ? shares[Math.min(shares.length - 1, Math.floor(shares.length * p))] : 0);
  console.log(`\n多音素音符: ${multi.length}`);
  console.log(`元音帧占比: median=${(q(0.5) * 100).toFixed(0)}%  p10=${(q(0.1) * 100).toFixed(0)}%`);
  console.log('（等分契约下元音约占 1/音素数，这是训练分布本身；判断缺陷看"元音是否 <= 1 帧"）');

  const zero = all.filter(n => n.zeroFrames.length);
  const elision = zero.filter(n => n.starvedBudget);
  const abnormal = zero.filter(n => !n.starvedBudget);
  console.log(`\n含 0 帧音素的音符: ${zero.length}（其中帧预算不足、只能丢尾音素: ${elision.length}）`);
  for (const n of elision.slice(0, 8)) {
    console.log(`  ${String(n.lyric).padEnd(12)} ${String(n.durMs).padStart(5)}ms  丢: ${n.zeroFrames.join(',')}  ${fmt(n.entries)}`);
  }
  if (abnormal.length) {
    console.log(`帧预算充足却出现 0 帧: ${abnormal.length} ← 异常`);
    for (const n of abnormal.slice(0, 8)) {
      console.log(`  ${String(n.lyric).padEnd(12)} ${n.durMs}ms  0帧: ${n.zeroFrames.join(',')}  ${fmt(n.entries)}`);
    }
  }

  const uneven = multi.filter(n => n.unequal > 1 && !n.starvedBudget);
  console.log(`\n等分被破坏（帧数偏差 > 1）且预算充足: ${uneven.length}`);
  for (const n of uneven.slice(0, 8)) {
    console.log(`  ${String(n.lyric).padEnd(12)} ${n.durMs}ms 偏差${n.unequal}  ${fmt(n.entries)}`);
  }

  // 长音符才有条件给元音更多帧；124ms 的音符每个音素本来就只有 1 帧
  const muteVowel = multi.filter(n => n.durMs >= 400 && n.vowelFrames <= 2);
  console.log(`元音只分到 <= 1 帧（听不出，等于漏音）: ${muteVowel.length}`);
  for (const n of muteVowel.slice(0, 10)) {
    console.log(`  ${String(n.lyric).padEnd(12)} ${String(n.durMs).padStart(5)}ms  ${fmt(n.entries)}`);
  }
  console.log(`\n（1 帧 = ${FRAME_MS}ms）`);
}

const arg = process.argv[2];
if (!arg || arg === '--help') {
  console.log('用法: node scripts/diagnose_phoneme_allocation.js <project.sxsproj | --words>');
  process.exit(0);
}
if (arg === '--words') runWords();
else runProject(arg, Number(process.argv[3]) || 0);
