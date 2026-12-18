// 惰性 ORT：见 ortRuntime.js。
const { lazyOrt: ort } = require('../ortRuntime.js');
const { SAMPLE_RATE, HOP_SIZE, MEL_DIM, EMBED_DIM, COND_DIM, F0_BIN, F0_MIN, NPU_STATIC_SEQ_LEN } = require('./constants');
const { createFloatTensor, outputToFloat32, disposeTensor, gpuDrainLong } = require('./utils');
const { isRestNote } = require('./audioSegmentation');
const { extractTokenStarts } = require('./chunkPlan');
const { resolveChineseContextReadings, CJK_SINGLE } = require('./zhG2pContext');

// 纯汉字歌词（不含假名/拉丁字母/数字）。日语片段里的汉字按 JP 词典读，
// 中文片段里的汉字照旧走 pinyin —— 判据在 notesToSequences 的 fragmentIsJapanese。
const CJK_ONLY_RE = /^[\u4e00-\u9fff\u3400-\u4dbf]+$/;
// 含任意汉字：这类歌词即使夹着拉丁字母也不走英文 G2P（否则"我love你"会被读成 love）
const CJK_ANY_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

// 清浊（UV）判定只保留官方那条：f0 <= 0（见 quantizeF0，与 f0_to_coarse 的
// uv_mask = f0 <= 0 同构）。休止/换气音符整段 0、曲线自身的 0、音符外 0。
// 不再按音素结构推导声母/辅音清音段 —— 那会把用户曲线在起音处强行切掉，
// 与官方真实 F0 分布（擦音起音带短暂音高痕迹）不一致。

/**
 * Pre-processing: note encoding, pitch encoding, F0 encoding, condition embedding
 */
class Preprocessing {
    constructor(textProcessing) {
        this.textProcessing = textProcessing;
        this._buildIdx2Phone();
        // ARPAbet 元音基名（不含重音后缀 0/1/2）
        this._enVowelBases = new Set(['AA', 'AE', 'AH', 'AO', 'AW', 'AY', 'EH', 'ER', 'EY', 'IH', 'IY', 'OW', 'OY', 'UH', 'UW']);
        this._jpVowels = new Set(['a', 'i', 'u', 'e', 'o']);
    }

    _buildIdx2Phone() {
        const phone2idx = this.textProcessing.phone2idx || {};
        const maxIdx = Object.values(phone2idx).reduce((m, v) => Math.max(m, v), 0);
        this._idx2phone = new Array(maxIdx + 1).fill(null);
        for (const [phone, idx] of Object.entries(phone2idx)) {
            this._idx2phone[idx] = phone;
        }
    }

    /**
     * 判断 phonemeId 是否对应元音。
     * 用于短音符下帧分配时元音优先（元音是发音核心）。
     */
    _isVowelByIdx(phonemeIdx) {
        const name = this._idx2phone[phonemeIdx];
        if (!name) return false;
        if (name.startsWith('en_')) {
            const base = name.slice(3).replace(/[012]$/, '');
            return this._enVowelBases.has(base);
        }
        if (name.startsWith('jp_')) {
            return this._jpVowels.has(name.slice(3));
        }
        return false;
    }

    midiToFreq(pitch) {
        return 440 * Math.pow(2, (pitch - 69) / 12);
    }

    /**
     * Rest predicate — delegates to audioSegmentation.isRestNote(), the single
     * shared definition used by AudioSegmentation (region splitting) and
     * index.js _silenceNonVocalRegions(). Keeping one implementation prevents
     * the three call sites from disagreeing.
     */
    isRestNote(note) {
        return isRestNote(note);
    }

    /**
     * Unvoiced predicate for F0 assignment. Rests carry no f0 at all;
     * <AP> aspiration is audible but has no harmonic pitch, so its f0 must
     * also be 0 (f0 bin 0 = unvoiced). Previously a pitch-0 <SP> gap note
     * fell through to midiToFreq(0) ≈ 8.18 Hz → quantized f0 bin 1, which
     * conditioned the model to voice a near-DC "sung" SP during rests.
     */
    isUnvoicedNote(note) {
        if (this.isRestNote(note)) return true;
        return String(note.lyric || '').trim() === '<AP>';
    }

    interpolateEnvelope(envelope, beatTime) {
        const kfs = envelope.keyframes;
        const len = kfs.length;
        if (len === 0) return 0;
        if (len === 1) return kfs[0].value;
        if (beatTime <= kfs[0].time) return kfs[0].value;
        if (beatTime >= kfs[len - 1].time) return kfs[len - 1].value;

        // Binary search for the segment
        let lo = 0, hi = len - 1;
        while (lo < hi - 1) {
            const mid = (lo + hi) >>> 1;
            if (kfs[mid].time <= beatTime) lo = mid;
            else hi = mid;
        }
        const t = (beatTime - kfs[lo].time) / (kfs[lo + 1].time - kfs[lo].time);
        return kfs[lo].value + t * (kfs[lo + 1].value - kfs[lo].value);
    }

    buildF0FrameSequence(notes, bpm, f0Envelope, pitchCurveF0) {
        if (notes.length === 0) return new Float32Array(0);
        // F2：总时长取 max(start+duration)，不再取 notes[notes.length-1]。
        // 渲染层新建音符是 push 到数组末尾的，数组末元素未必是最晚结束的音符；
        // 用它算 totalFrames 会让整段 F0 被截断（实测 150 帧 vs 应有 300 帧，
        // 尾部 3 秒的音高 conditioning 全部变成 unvoiced）。
        let totalBeats = 0;
        for (const n of notes) {
            const end = n.start + n.duration;
            if (end > totalBeats) totalBeats = end;
        }
        const totalSeconds = (totalBeats / bpm) * 60;
        const totalFrames = Math.floor(totalSeconds * SAMPLE_RATE / HOP_SIZE);

        // Precompute beat-to-frame conversion factor
        const framesPerBeat = (60 / bpm) * (SAMPLE_RATE / HOP_SIZE);

        if (pitchCurveF0 && pitchCurveF0.length > 0) {
            const srcData = pitchCurveF0 instanceof Float32Array ? pitchCurveF0 : new Float32Array(pitchCurveF0);
            const f0 = new Float32Array(totalFrames);
            const copyLen = Math.min(srcData.length, totalFrames);
            f0.set(copyLen === srcData.length ? srcData : srcData.subarray(0, copyLen));
            // Force rest / aspiration gaps to unvoiced even when the extracted
            // curve carries interpolated f0 across a gap (used for autoShift
            // median statistics — stray voiced values in rests skew it).
            for (const note of notes) {
                if (!this.isUnvoicedNote(note) && note.pitch > 0) continue;
                const startFrame = Math.round(note.start * framesPerBeat);
                const endFrame = Math.min(totalFrames, Math.round((note.start + note.duration) * framesPerBeat));
                const fillStart = Math.max(0, startFrame);
                if (fillStart < endFrame) f0.fill(0, fillStart, endFrame);
            }
            return f0;
        }
        const f0 = new Float32Array(totalFrames); // auto-zeroed
        for (const note of notes) {
            // Rest / aspiration frames stay 0 (unvoiced). Previously pitch-0
            // rest notes were filled with midiToFreq(0) ≈ 8.18 Hz, which made
            // downstream quantizeF0 emit voiced bin 1 during silence.
            if (this.isUnvoicedNote(note) || !(note.pitch > 0)) continue;
            let effectivePitch = note.pitch;
            if (f0Envelope && f0Envelope.keyframes && f0Envelope.keyframes.length > 0) {
                const noteCenterBeat = note.start + note.duration / 2;
                const semitoneShift = this.interpolateEnvelope(f0Envelope, noteCenterBeat);
                effectivePitch = note.pitch + semitoneShift;
            }
            const freq = this.midiToFreq(effectivePitch);
            const startFrame = Math.round(note.start * framesPerBeat);
            const endFrame = Math.min(totalFrames, Math.round((note.start + note.duration) * framesPerBeat));
            // TypedArray.fill 走原生填充；钳制起点兼容音符起点为负/越界的情况
            // （旧标量循环对越界区间自然不迭代，fill 越界会抛 RangeError）。
            const fillStart = Math.max(0, startFrame);
            if (fillStart < endFrame) {
                f0.fill(freq, fillStart, endFrame);
            }
        }
        return f0;
    }

    quantizeF0(f0Frames, f0Shift = 0) {
        const seq = new Int32Array(f0Frames.length);
        for (let i = 0; i < f0Frames.length; i++) {
            const f = f0Frames[i];
            if (f <= 0) {
                seq[i] = 0;
            } else {
                const f0Cents = 1200 * Math.log2(Math.max(f, F0_MIN) / F0_MIN);
                let bin = Math.round(f0Cents / 20) + 1;
                if (f0Shift !== 0 && bin > 0) {
                    bin = Math.max(1, Math.min(F0_BIN - 1, bin + f0Shift * 5));
                }
                seq[i] = Math.max(1, Math.min(F0_BIN - 1, bin));
            }
        }
        return seq;
    }

    notesToSequences(notes, bpm, f0Envelope, pitchCurveF0, f0Shift = 0, pitchCurveOffsetSec = 0) {
        const PAD_ID = this.textProcessing.phone2idx['<PAD>'] || 0;
        const BOW_ID = this.textProcessing.phone2idx['<BOW>'] || 4;
        const EOW_ID = this.textProcessing.phone2idx['<EOW>'] || 5;
        const SEP_ID = this.textProcessing.phone2idx['<SEP>'] || 9;

        const noteDurations = [];
        for (let i = 0; i < notes.length; i++) {
            noteDurations.push((notes[i].duration / bpm) * 60);
        }

        const totalDuration = noteDurations.reduce((a, b) => a + b, 0);
        const totalFrames = Math.floor(totalDuration * SAMPLE_RATE / HOP_SIZE);

        if (totalFrames === 0) {
            return {
                f0Ids: new Int32Array(0),
                f0Hz: new Float32Array(0),
                noteTextSeq: new Int32Array([PAD_ID]),
                notePitchSeq: new Int32Array([0]),
                noteTypeSeq: new Int32Array([1]),
                mel2token: new Int32Array(0),
                tokenCount: 1,
            };
        }

        const phLocations = [];
        const newPhonemes = [PAD_ID];
        const note2origin = [];
        const notePitches = [0];
        const noteTypes = [1];

        let durSum = 0;

        // 整句上下文 G2P：把连续的中文单字歌词拼成句子一次性转写，对齐官方
        // 预处理 g2pM(sent) 的多音字消歧。逐字 pinyin(char, multiple) 只能按
        // 常用度取首读音，会把「银行」读成 yin2 xing2、「音乐」读成 yin1 le4。
        // contextReadings 以 note 索引给出消歧后的读音；命中失败或非单字歌词
        // 一律回退到 _lookupPhonemeId 的原有逐字 / 显式标注路径。
        const contextReadings = resolveChineseContextReadings(
            notes.map((n) => (n && n.lyric) || ''),
        );
        const lookupLyric = (phIdx, lyricText) => {
            if (CJK_SINGLE.test(lyricText)) {
                const syllable = contextReadings.get(phIdx);
                if (syllable) {
                    const ctxId = this.textProcessing._zhSyllableToPhonemeId(syllable);
                    if (ctxId !== null && ctxId !== undefined) return ctxId;
                }
            }
            return this.textProcessing._lookupPhonemeId(lyricText);
        };

        // 产物格式：en-phonemes / hybrid 走英语音素（base 模型），jp-lora 走 jp_ 音素
        const jpMode = this.textProcessing.japaneseVocalization === 'en-phonemes'
            || this.textProcessing.japaneseVocalization === 'hybrid';
        // 片段级日语判定：本片段只要有**一个**音符是假名或 jp_ 音素，整段就按日语读。
        // 这样汉字歌词（夢、走り出す 的汉字）会走 JP 词典而不是中文拼音；中文歌曲
        // 不含假名，不会误判。纯汉字日语歌词无法与中文区分，需要 <jp> 前缀显式标注
        // ——注意 <jp> 只是**逐音符**标记，不能参与这里的片段判定，否则一句中文里
        // 出现一个 <jp>音符会把整句汉字都读成日语。
        const fragmentIsJapanese = notes.some((n) => {
            const ly = String((n && n.lyric) || '').trim();
            if (!ly) return false;
            return /^jp_/.test(ly) || this.textProcessing._isJapanese(ly);
        });

        for (let phIdx = 0; phIdx < notes.length; phIdx++) {
            const note = notes[phIdx];
            const rawLyric = note.lyric || '';
            // '-' 是"连音"标记，不是音素。
            // 编辑器输入 '-' 会存成 lyric='' + isContinuation（见 fragmentEditor/
            // eventHandlers.applyLyricEditorValue），但上游 midi_parser 的历史行为是
            // "第一个音符就是 '-'，或前一个音符没有歌词时，把字面 '-' 原样当歌词存下来"。
            // 这条路径上的 '-' 以前会直接送进词表 → `Unknown phoneme: "-"` → <UNK>，
            // 模型于是在这个音节上唱一个未知音素。这里统一归一成空歌词（后续解析为
            // <SP>），音符类型仍然靠下面的 slur 判定变成 3（不重新起音）。
            const isSlurMarker = rawLyric.trim() === '-';
            // <jp> 前缀：显式声明"这段歌词按日语读"。纯汉字歌词（夢 / 走り出す）
            // 无法与中文区分，只能由用户标注。此前只有 UI 预览
            // （resolveLyricToPhonemes）认这个前缀，推理侧不认 —— 预览显示日语
            // 音素、实际渲染却走中文拼音（夢 → zh_meng4）。
            const forceJp = /^<jp>/i.test(rawLyric.trim());
            const lyric = isSlurMarker
                ? ''
                : (forceJp ? rawLyric.trim().slice(4).trim() : rawLyric);
            // 長音符号 ー 独占一个音符 = 延长前一个音的韵核。
            // 单独一个 ー 在 G2P 里没有可复制的元音，旧实现返回空串 → 整拍
            // <SP> 静音（こ + ー 的 ー 音符 100% 无声）。按延音（noteType=3）
            // 交给模型继续前一个音素的发声，与训练里 MIDI "-" 的约定一致
            // （SoulX-Singer/preprocess/tools/midi_parser.py:304）。
            const isChoonOnly = /^ー+$/.test(lyric.trim());
            // 本音符是否必须走日语路径：显式 <jp> 或歌词自带假名
            const jpText = forceJp || this.textProcessing._isJapanese(lyric);
            const pitch = note.pitch;
            let noteType;
            // 注意: slur/continuation 检查必须优先于空歌词检查。slur 音符通常
            // 歌词为空（延续前一个音节的发音），若先判空歌词会把 slur 误分类
            // 为休止符（type 1），导致模型把连音当成静音处理。
            //
            // 判定条件必须与 audioSegmentation.isRestNote() 对齐（那边是
            // `noteType === 3 || isSlur || isContinuation`）：此前这里漏了
            // noteType===3，MIDI 导入的连音音符（只带 noteType，没有 isSlur 标志）
            // 会被当成普通音符**重新起音**唱一遍；歌词是 '-' 时还会变成 <UNK>。
            if (note.isSlur || note.isContinuation || note.noteType === 3 || isSlurMarker || isChoonOnly) {
                noteType = 3;
            } else if (this.isRestNote(note)) {
                // 休止：空歌词、显式 <SP>、pitch<=0 或 noteType=1
                // （fillNoteGaps 为音符间空隙合成的 <SP> 休止以前因歌词非空
                // 被误判成 type 2 唱音，模型便在休止段“唱”出错误音素）。
                noteType = 1;
            } else {
                noteType = 2;
            }

            let dur = Math.round(durSum * SAMPLE_RATE / HOP_SIZE);
            dur = Math.min(dur, totalFrames - 1);

            newPhonemes.push(BOW_ID);
            note2origin.push(phIdx);
            notePitches.push(pitch);
            noteTypes.push(noteType);

            const adj = note.phonemeAdjustments;
            const hasAdj = Array.isArray(adj) && adj.length > 0;
            const durationRatios = hasAdj ? adj.map(a => a.durationRatio) : null;

            if (lyric.startsWith('en_') && lyric.includes('-')) {
                const subParts = lyric.slice(3).split('-');
                const enPhIds = [];
                for (let s = 0; s < subParts.length; s++) {
                    enPhIds.push(this.textProcessing._lookupPhonemeId('en_' + subParts[s].trim()));
                }
                enPhIds.push(SEP_ID);
                phLocations.push([dur, Math.max(1, enPhIds.length), durationRatios, enPhIds]);
                for (let e = 0; e < enPhIds.length; e++) {
                    newPhonemes.push(enPhIds[e]);
                    note2origin.push(phIdx);
                    notePitches.push(pitch);
                    noteTypes.push(noteType);
                }
            } else if (jpText || (fragmentIsJapanese && CJK_ONLY_RE.test(lyric))) {
                // en-phonemes / hybrid 模式：日语假名/汉字 → 英语 ARPAbet 音素，
                // 跑在 base 多语言模型上（不是 JP LoRA）。两种模式共用同一张映射表
                // （ら行 L、お段 AO1、い段去 Y、ん 部位同化、っ 同化），hybrid 只多
                // 一个"优先取粤语音节"的分支。
                //
                // 不再逐 mora 追加 <SEP>：SEP 在训练数据里是**词边界**（一个英文
                // 词一个），而这里的单位是 mora，不是词。多塞一个 SEP 会让一个
                // 音拍被切成 3 份（辅音/元音/SEP 各 1/3），长音符上等于白让出 1/3
                // 时长；官方日语音素序列（jp_*）本身也不用 SEP。
                if (jpMode) {
                    const nextNote = notes[phIdx + 1];
                    const nextLyric = nextNote && nextNote.lyric ? String(nextNote.lyric).trim() : '';
                    // 末尾 ん / っ 需要后一个音符的首音做同化；<jp> 前缀要去掉再喂 G2P
                    const nextKana = nextLyric
                        ? nextLyric.replace(/^<jp>/i, '').trim() || null
                        : null;
                    const enPhonemeObjs = this.textProcessing._japaneseToEnglishPhonemes(lyric, nextKana);
                    const enPhIds = [];
                    for (const obj of enPhonemeObjs) {
                        enPhIds.push(this.textProcessing._lookupPhonemeId(obj.name));
                    }
                    phLocations.push([dur, Math.max(1, enPhIds.length), durationRatios, enPhIds]);
                    for (let e = 0; e < enPhIds.length; e++) {
                        newPhonemes.push(enPhIds[e]);
                        note2origin.push(phIdx);
                        notePitches.push(pitch);
                        noteTypes.push(noteType);
                    }
                } else {
                    // jp-lora mode: use jp_ phonemes (no SEP, consistent with JP training data)
                    const phonemeStr = this.textProcessing._japaneseG2p(lyric);
                    if (phonemeStr) {
                        const phParts = phonemeStr.split(' ').filter(s => s);
                        const jpPhIds = [];
                        for (let s = 0; s < phParts.length; s++) {
                            jpPhIds.push(this.textProcessing._lookupPhonemeId('jp_' + phParts[s].trim()));
                        }
                        phLocations.push([dur, Math.max(1, jpPhIds.length), durationRatios, jpPhIds]);
                        for (let e = 0; e < jpPhIds.length; e++) {
                            newPhonemes.push(jpPhIds[e]);
                            note2origin.push(phIdx);
                            notePitches.push(pitch);
                            noteTypes.push(noteType);
                        }
                    } else {
                        const phId = lookupLyric(phIdx, lyric);
                        phLocations.push([dur, 1, durationRatios, [phId]]);
                        newPhonemes.push(phId);
                        note2origin.push(phIdx);
                        notePitches.push(pitch);
                        noteTypes.push(noteType);
                    }
                }
            } else if (/[A-Za-z]/.test(lyric) && !CJK_ANY_RE.test(lyric) && !/^(en_|zh_|yue_|jp_)/.test(lyric) && !/^<[A-Za-z]+>$/.test(lyric.trim())) {
                // 英文歌词：标点剥离 / 缩写（don't, I'm）/ 连字符 / 多词都在
                // textProcessing._englishTextToPhonemeWords 里处理，与 UI 预览同源。
                // 旧写法用 /^[a-zA-Z]+$/ 直接判词，don't、hello!、la-la、tell me
                // 全部掉到 <UNK>（整词一个未知 embedding → 咬字不清、整段漏音）；
                // 官方 g2p.py:47 是先剥离 ? . ! , 再按 ^[A-Za-z]+(?:'[A-Za-z]+)*$ 判词。
                const words = this.textProcessing._englishTextToPhonemeWords(lyric);
                if (words && words.length > 0) {
                    const enPhIds = [];
                    for (let w = 0; w < words.length; w++) {
                        if (w > 0) enPhIds.push(SEP_ID); // 词边界（官方每个词一个 SEP）
                        for (const ph of words[w]) {
                            enPhIds.push(this.textProcessing._lookupPhonemeId('en_' + ph));
                        }
                    }
                    enPhIds.push(SEP_ID);
                    phLocations.push([dur, Math.max(1, enPhIds.length), durationRatios, enPhIds]);
                    for (let e = 0; e < enPhIds.length; e++) {
                        newPhonemes.push(enPhIds[e]);
                        note2origin.push(phIdx);
                        notePitches.push(pitch);
                        noteTypes.push(noteType);
                    }
                } else {
                    // 转写不出音素（纯符号等）：落 <SP> 静音。官方 g2p_transform 同样
                    // 把不成词的 token 变成 <SP>，不会造 <UNK>。
                    const phId = this.textProcessing._lookupPhonemeId('');
                    phLocations.push([dur, 1, durationRatios, [phId]]);
                    newPhonemes.push(phId);
                    note2origin.push(phIdx);
                    notePitches.push(pitch);
                    noteTypes.push(noteType);
                }
            } else if (lyric.startsWith('jp_') && (this.textProcessing.japaneseVocalization === 'en-phonemes' || this.textProcessing.japaneseVocalization === 'hybrid')) {
                // jp_ 前缀音素 → 英语 ARPAbet（jp_k → en_K、jp_ts → en_T+en_S、jp_ky → en_K+en_Y）
                // 与假名歌词一样不再追加 SEP（见上面日语分支的说明）。
                const jpPhone = lyric.slice(3);
                const enPhonemeObjs = this.textProcessing._japanesePhoneToEnglishPhonemes(jpPhone);
                const enPhIds = [];
                for (const obj of enPhonemeObjs) {
                    enPhIds.push(this.textProcessing._lookupPhonemeId(obj.name));
                }
                phLocations.push([dur, Math.max(1, enPhIds.length), durationRatios, enPhIds]);
                for (let e = 0; e < enPhIds.length; e++) {
                    newPhonemes.push(enPhIds[e]);
                    note2origin.push(phIdx);
                    notePitches.push(pitch);
                    noteTypes.push(noteType);
                }
            } else {
                const phId = lookupLyric(phIdx, lyric);
                phLocations.push([dur, 1, durationRatios, [phId]]);
                newPhonemes.push(phId);
                note2origin.push(phIdx);
                notePitches.push(pitch);
                noteTypes.push(noteType);
            }

            newPhonemes.push(EOW_ID);
            note2origin.push(phIdx);
            notePitches.push(pitch);
            noteTypes.push(noteType);

            durSum += noteDurations[phIdx];
        }

        const mel2token = this._buildMel2token(phLocations, newPhonemes.length, totalFrames);

        // ---- 分块边界候选（供 chunkPlan 吸附，唯一真源）----
        // 音素起点：mel2token 变化处，至少保证不会把单个音素劈成两半。
        const tokenStarts = extractTokenStarts(mel2token, totalFrames);

        // ---- F0 逐帧序列 ----
        // 帧基准统一为「累积时长后 round」，与 _buildMel2token 里 phLocations 的 dur
        // （:258，对齐官方 data_processor.preprocess）完全一致。旧实现用
        // frameOffset += round(单音符时长) 逐音符累加，误差单调累积：120BPM 八分音符
        // （12.5 帧）每音符多 0.5 帧，60 音符后 F0 领先音素 30 帧（600ms）且尾部曲线
        // 因越界被丢弃 —— 这是 manual 模式后半段糊掉的主因。
        const fps = SAMPLE_RATE / HOP_SIZE;
        const noteRanges = new Array(notes.length);
        let durSumBefore = 0;
        for (let i = 0; i < notes.length; i++) {
            const durationSec = noteDurations[i];
            const startFrame = Math.round(durSumBefore * fps);
            const endFrame = Math.max(startFrame, Math.min(totalFrames, Math.round((durSumBefore + durationSec) * fps)));
            noteRanges[i] = { startFrame, endFrame };
            durSumBefore += durationSec;
        }

        // ---- 分块边界候选：音符起点 / 乐句起点 / 休止段 ----
        // 优先级见 chunkPlan.js：乐句起点（前一音符是休止）> 音符起点 > 音素起点 > 休止中点。
        // 这样分块永远切在"起唱处"而不是持续元音中间，块首也不会是半截音素。
        const noteOnsetFrames = [];
        const phraseOnsetFrames = [];
        const restRanges = [];
        for (let i = 0; i < notes.length; i++) {
            const note = notes[i];
            const { startFrame, endFrame } = noteRanges[i];
            const silent = this.isUnvoicedNote(note) || !(note.pitch > 0);
            if (silent) restRanges.push({ start: startFrame, end: endFrame });
            if (endFrame <= startFrame) continue;
            noteOnsetFrames.push(startFrame);
            const prevSilent = i === 0
                || this.isUnvoicedNote(notes[i - 1])
                || !(notes[i - 1].pitch > 0);
            if (prevSilent && !silent) phraseOnsetFrames.push(startFrame);
        }

        const hasPitchCurve = !!(pitchCurveF0 && pitchCurveF0.length > 0);
        const hasEnvelope = !!(f0Envelope && f0Envelope.keyframes && f0Envelope.keyframes.length > 0);
        const srcData = hasPitchCurve
            ? (pitchCurveF0 instanceof Float32Array ? pitchCurveF0 : new Float32Array(pitchCurveF0))
            : null;

        const f0Hz = new Float32Array(totalFrames);
        for (let i = 0; i < notes.length; i++) {
            const note = notes[i];
            const range = noteRanges[i];
            let effectivePitch = note.pitch;
            // envelope 是「无曲线」路径的半音偏移；有曲线时曲线优先，行为保持原样。
            if (!hasPitchCurve && hasEnvelope) {
                effectivePitch += this.interpolateEnvelope(f0Envelope, note.start + note.duration / 2);
            }
            // 休止 / <AP> 换气 / 无有效音高：整段清音
            const noteUnvoiced = this.isUnvoicedNote(note) || !(effectivePitch > 0);
            if (noteUnvoiced) continue; // f0Hz 保持 0（官方 UV 规则：f0 <= 0）

            const noteFreq = this.midiToFreq(effectivePitch);
            if (!hasPitchCurve) {
                for (let f = range.startFrame; f < range.endFrame; f++) f0Hz[f] = noteFreq;
                continue;
            }

            const noteStartSec = (note.start / bpm) * 60;
            // 与 noteRanges 同一取整口径：音符起点先 round 到帧，再按帧内偏移
            // 直接索引。旧实现对带小数的绝对时间戳 floor，BPM 非整除时（如 90
            // BPM 第 2/5/8 拍）整段 F0 曲线滞后 1 帧（20 ms），字头拿到上一帧
            // 音高/颤音相位。
            const baseSrcFrame = Math.round((noteStartSec + pitchCurveOffsetSec) * fps);
            for (let f = range.startFrame; f < range.endFrame; f++) {
                // 多 segment 路径：segmentNotes.start 相对 segStart，需加
                // pitchCurveOffsetSec 才是 pitchCurveF0 的绝对时间轴。
                const relFrame = f - range.startFrame;
                const srcFrame = baseSrcFrame + relFrame;
                // 曲线里的 0 是清音，必须保留：f0-import 导入的真实 F0 自带 0。
                // 旧实现在这里回退 noteFreq，把辅音/声母强制浊音化，同时堵死了
                // 唯一能携带清音信息的入口。越界同样按清音处理，不再填平直音高。
                f0Hz[f] = (srcFrame >= 0 && srcFrame < srcData.length && srcData[srcFrame] > 0)
                    ? srcData[srcFrame]
                    : 0;
            }
        }

        // 对 f0Hz 应用 f0Shift（半音偏移）。f0Hz 同时用于：
        //   1. quantizeF0 → f0Ids（diffusion 条件）
        //   2. SiFiGAN vocoder 的 f0 输入（_currentF0Hz → effectiveF0）
        // 在源头统一偏移，quantizeF0 传 f0Shift=0，避免双重偏移。
        if (f0Shift !== 0) {
            const shiftFactor = Math.pow(2, f0Shift / 12);
            for (let i = 0; i < f0Hz.length; i++) {
                if (f0Hz[i] > 0) {
                    f0Hz[i] = f0Hz[i] * shiftFactor;
                }
            }
        }

        const f0Ids = this.quantizeF0(f0Hz, 0); // f0Hz 已偏移，不再传 f0Shift

        const tokenCount = newPhonemes.length;
        const noteTextSeq = new Int32Array(tokenCount);
        const notePitchSeq = new Int32Array(tokenCount);
        const noteTypeSeq = new Int32Array(tokenCount);

        for (let t = 0; t < tokenCount; t++) {
            noteTextSeq[t] = newPhonemes[t];
            notePitchSeq[t] = notePitches[t];
            noteTypeSeq[t] = noteTypes[t];
        }

        if (f0Shift !== 0) {
            for (let t = 0; t < tokenCount; t++) {
                if (notePitchSeq[t] > 0) {
                    notePitchSeq[t] = Math.max(0, Math.min(255, notePitchSeq[t] + f0Shift));
                }
            }
        }

        return {
            f0Ids,
            f0Hz,
            noteTextSeq,
            notePitchSeq,
            noteTypeSeq,
            mel2token,
            tokenCount,
            // 分块边界候选（chunkPlan 消费；纯附加字段，不影响既有调用方）
            tokenStarts,
            noteOnsetFrames,
            phraseOnsetFrames,
            restRanges,
        };
    }

    _buildMel2token(phLocations, tokenCount, totalFrames) {
        const mel2token = new Int32Array(totalFrames);
        mel2token.fill(0);

        if (phLocations.length === 0) return mel2token;

        let phIdx = 1;
        for (let idx = 0; idx < phLocations.length; idx++) {
            let i = phLocations[idx][0];
            const j = phLocations[idx][1];
            const ratios = phLocations[idx][2]; // optional durationRatios array
            const nextPhonemeStart = idx < phLocations.length - 1 ? phLocations[idx + 1][0] : totalFrames;
            if (i >= totalFrames) {
                break;
            }
            if (i < totalFrames && mel2token[i] > 0) {
                while (i < totalFrames && mel2token[i] > 0) {
                    i += 1;
                }
            }
            if (i >= totalFrames) break;
            mel2token[i] = phIdx;

            const innerFrames = Math.max(0, nextPhonemeStart - i - 2);
            const phonemeIds = phLocations[idx][3] || [];
            let allocation;

            if (innerFrames >= j) {
                // 帧数充足
                if (ratios && ratios.length === j) {
                    // 用户自定义音素边界（phonemeAdjustments）优先：手动意图覆盖默认分配
                    allocation = this._allocateByRatios(ratios, j, innerFrames);
                } else {
                    // 默认：音符内每音素等分。与训练侧 data_processor.preprocess 一致
                    // （mel2token 是模型唯一的时长信号，f0/mel 之外的时长全靠它）。
                    allocation = this._allocateEqual(j, innerFrames);
                }
            } else if (phonemeIds.length === j) {
                // 帧数不足：元音优先（等分会给尾音素 0 帧 = 整段丢失）
                allocation = this._allocateVowelFirst(phonemeIds, j, innerFrames);
            } else {
                // 无音素信息：回退到等分（兼容旧 phLocations 结构）
                allocation = this._allocateEqual(j, innerFrames);
            }

            // 按位置顺序写入 mel2token
            let offset = 0;
            for (let p = 0; p < j; p++) {
                const pFrames = allocation[p];
                const pStart = i + 1 + offset;
                const pEnd = Math.min(pStart + pFrames, totalFrames);
                for (let f = pStart; f < pEnd; f++) {
                    mel2token[f] = phIdx + 1 + p;
                }
                offset += pFrames;
            }

            if (nextPhonemeStart - 1 > i && nextPhonemeStart - 1 < totalFrames) {
                mel2token[nextPhonemeStart - 1] = phIdx + j + 1;
            }
            phIdx += j + 2;
        }

        let maxVal = 0;
        for (let f = 0; f < totalFrames; f++) {
            if (mel2token[f] > maxVal) maxVal = mel2token[f];
        }
        if (maxVal > tokenCount - 1) {
            for (let f = 0; f < totalFrames; f++) {
                mel2token[f] = Math.min(mel2token[f], tokenCount - 1);
            }
        }

        return mel2token;
    }

    /**
     * 音符内音素帧分配 —— mel2token 的时长模型。
     *
     * 上游 SoulX-Singer 没有时长预测器：soulxsinger.py 的
     * `expand_states(features, mel2note)` 按帧 gather，mel2token 是**唯一**的
     * 时长/对齐信号 —— 一个音素分到几帧，模型就把它唱多长；0 帧等于整段丢失
     * （吞字），1 帧（20ms）听不出。
     *
     * 训练侧（DataProcessor.preprocess，origin/main）的规则是「音符内每个音素
     * 等分」：在音符的 token 区间里按 1 帧/音素循环填满，等效于等分。推理必须
     * 给出同一分布，否则音素身份与帧位置的对应关系整体错位 —— 实测过按
     * MFA/LJSpeech 朗读统计表分配会让 /l/ 拿到 320ms、元音只剩 8%（咬字不清、
     * 长音符也漏音），这正是要避免的 OOD。
     *
     * 与官方实现的两点差异（都是严格改进）：
     *   1. 用 floor 边界等分，每音素帧数与官方差 <= 1，但不会像官方
     *      `while k + j < next_start` 那样在音符尾部漏掉最多 j-1 帧 <PAD> 空洞；
     *   2. 帧数不足时（innerFrames < j）走元音优先，官方那里直接 break，
     *      尾音素连 token 区间都分不到。
     *
     * @param {number} j 音素个数
     * @param {number} innerFrames 可分配帧数（不含 BOW/EOW 各 1 帧）
     * @returns {number[]} 每个音素的帧数，长度 == j
     */
    _allocateEqual(j, innerFrames) {
        const allocation = new Array(j);
        for (let p = 0; p < j; p++) {
            allocation[p] = Math.floor((p + 1) * innerFrames / j) - Math.floor(p * innerFrames / j);
        }
        return allocation;
    }

    /**
     * 按用户自定义比例分配（fragmentEditor 的音素边界拖动 / phonemeAdjustments）。
     *
     * 这是显式的人工意图，覆盖默认等分：按 ratios 比例 round 分配，每项保底
     * 1 帧，再修正总和使 sum(allocation) == innerFrames。
     *
     * @param {number[]} ratios 归一化的时长比例（长度 == j）
     * @param {number} j 音素个数
     * @param {number} innerFrames 可分配帧数
     * @returns {number[]} 每个音素的帧数，长度 == j
     */
    _allocateByRatios(ratios, j, innerFrames) {
        const allocation = new Array(j);
        for (let p = 0; p < j; p++) {
            allocation[p] = Math.max(1, Math.round(innerFrames * ratios[p]));
        }
        const used = allocation.reduce((s, v) => s + v, 0);
        const diff = innerFrames - used;
        if (diff > 0) {
            const order = [...Array(j).keys()].sort((a, b) => ratios[b] - ratios[a]);
            for (let k = 0; k < diff; k++) allocation[order[k % j]]++;
        } else if (diff < 0) {
            const order = [...Array(j).keys()].sort((a, b) => ratios[a] - ratios[b]);
            let toRemove = -diff;
            for (let k = 0; k < j && toRemove > 0; k++) {
                const idx2 = order[k];
                while (allocation[idx2] > 1 && toRemove > 0) {
                    allocation[idx2]--;
                    toRemove--;
                }
            }
        }
        return allocation;
    }

    /**
     * 帧数不足时的分配（innerFrames < j）：元音优先。
     *
     * 等分在这种情况下会给尾音素 0 帧 —— 该音素的 embedding 一次都不会被
     * gather，等于这个音根本没发出来。这里按「元音（承载音高）> 辅音 > SEP」
     * 发帧，元音先保 2 帧再往其他音素摊。
     *
     * @param {Int32Array|number[]} phonemeIds 当前音符的音素 ID
     * @param {number} j 音素个数
     * @param {number} innerFrames 可分配帧数（< j）
     * @returns {number[]} 每个音素的帧数，长度 == j
     */
    _allocateVowelFirst(phonemeIds, j, innerFrames) {
        const allocation = new Array(j).fill(0);
        const SEP_ID = this.textProcessing.phone2idx['<SEP>'] || 9;
        const vowelPositions = [];
        const consonantPositions = [];
        const sepPositions = [];
        for (let p = 0; p < j; p++) {
            if (this._isVowelByIdx(phonemeIds[p])) vowelPositions.push(p);
            else if (phonemeIds[p] === SEP_ID) sepPositions.push(p);
            else consonantPositions.push(p);
        }
        let used = 0;
        for (const p of vowelPositions) {
            if (used < innerFrames) { allocation[p] = 1; used++; }
        }
        let remaining = innerFrames - used;
        while (remaining > 0 && vowelPositions.length > 0) {
            let gaveAny = false;
            for (const p of vowelPositions) {
                if (remaining <= 0) break;
                if (allocation[p] < 2) {
                    allocation[p]++;
                    remaining--;
                    used++;
                    gaveAny = true;
                }
            }
            if (!gaveAny) break;
        }
        for (const p of consonantPositions) {
            if (used < innerFrames) { allocation[p] = 1; used++; }
        }
        for (const p of sepPositions) {
            if (used < innerFrames) { allocation[p] = 1; used++; }
        }
        remaining = innerFrames - used;
        while (remaining > 0) {
            let gaveAny = false;
            for (const p of vowelPositions) {
                if (remaining <= 0) break;
                allocation[p]++;
                remaining--;
                gaveAny = true;
            }
            if (!gaveAny) {
                for (let p = 0; p < j; p++) {
                    if (remaining <= 0) break;
                    allocation[p]++;
                    remaining--;
                    gaveAny = true;
                }
            }
            if (!gaveAny) break;
        }
        return allocation;
    }

    /**
     * 从 .sxssinger 的 MIDI / 歌词 / F0 标注构建 prompt 段 token 序列，并把
     * 参考 mel 裁剪到与 token 序列严格对齐的时间窗。
     *
     * 背景：仓库的官方对比脚本 scripts/verify_e2e_precision.py 会把 prompt token
     * + target token 拼在一起送 encoder/preflow，prompt 段拿到的是参考片段真实
     * 的 phoneme/pitch/type/F0。app 过去只编码 target，prompt 段 cond 全 0。
     * 这里用歌手文件里已经强制保存的 singerData（歌词 + MIDI + F0）补齐。
     *
     * 时间轴：singerData / f0Data / midiNotes 都以"裁掉前导静音后的 0 点"为
     * 原点，而参考 mel 是从原始 wav 提取的；因此统一加 trimOffsetSec 回到原始
     * 时间轴，再按 50Hz 帧号对齐。
     *
     * @param {Object|null} refSingerData - singer.singerData
     * @param {Array|null} refMidiNotes - singer.midiNotes（start/duration 单位是拍）
     * @param {Array|null} refF0Data - singer.f0Data（[{time, f0}]，50Hz，相对裁剪后音频）
     * @param {Float32Array|null} ptMelData - 完整参考音频的 mel
     * @param {number} ptFrameCount - 参考 mel 帧数
     * @param {{maxPromptFrames?: number, promptFramesCap?: number, f0Shift?: number}} [opts]
     *        0/undefined = 使用完整参考音频；>0 = 从第 0 帧起截断到该帧数；
     *        f0Shift = 与 target 相同的 note_pitch 半音偏移（prompt f0 不偏移）
     * @returns {{promptSeq: Object|null, ptMelData: Float32Array|null, ptFrameCount: number}}
     */
    buildPromptSequence(refSingerData, refMidiNotes, refF0Data, ptMelData, ptFrameCount, opts = {}) {
        const unchanged = { promptSeq: null, ptMelData, ptFrameCount };
        if (!refSingerData || typeof refSingerData !== 'object') return unchanged;
        if (!ptMelData || !(ptFrameCount > 0)) return unchanged;

        const notes = this._promptNotesFromSingerData(refSingerData, refMidiNotes);
        if (!notes || notes.length === 0) return unchanged;

        const trimOffsetSec = Math.max(0,
            this._finiteOr(refSingerData.trimOffsetSec, 0)
            || (Array.isArray(refSingerData.time) ? this._finiteOr(refSingerData.time[0], 0) / 1000 : 0)
        );

        // 回到原始 wav 时间轴
        for (const n of notes) {
            n.startSec += trimOffsetSec;
            n.endSec = n.startSec + n.durSec;
        }

        const f0Source = this._buildPromptF0Source(refSingerData, refF0Data);
        const trimOffsetFrame = Math.round(trimOffsetSec * SAMPLE_RATE / HOP_SIZE);

        // 参考音频长度行为保持原样：默认使用完整 prompt（上游 infer() 也是用
        // 整段 prompt metadata；其 example prompt 约 10s）。只有显式
        // maxPromptFrames > 0 时才截断，且与旧实现一样从第 0 帧开始截。
        const capRaw = opts.promptFramesCap !== undefined ? opts.promptFramesCap : opts.maxPromptFrames;
        const capFrames = Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : 0;
        const promptFrames = Math.min(
            capFrames > 0 ? capFrames : ptFrameCount,
            ptFrameCount,
            Math.floor(ptMelData.length / MEL_DIM)
        );
        if (promptFrames <= 0) return unchanged;

        const promptStartSec = 0;
        const promptEndSec = promptFrames * HOP_SIZE / SAMPLE_RATE;

        // notesToSequences 按 duration 累加打包，不读 start；必须把
        // [0, promptEndSec] 之间的空隙（含前导静音/尾静音）补成 <SP> rest，
        // 保证 token 时间轴与 prompt mel 严格对齐。
        //
        // 先在 50Hz 帧网格上量化每个音符的起止帧，再按帧差生成连续片段：
        // 旧实现用 gap > 0.02s 才补休止，≤1 帧的小空隙会被直接丢弃并让后续
        // token 整体前移（多个小空隙累积成可感知错位）。量化到帧后任何非零
        // 空隙都以一整帧/多帧休止保留，token 帧位与参考 mel 一一对齐。
        const fps = SAMPLE_RATE / HOP_SIZE;
        const clipped = [];
        let cursorFrame = 0;
        const sorted = notes
            .filter(n => n.endSec > promptStartSec && n.startSec < promptEndSec)
            .sort((a, b) => a.startSec - b.startSec);
        for (const n of sorted) {
            const rawStartFrame = Math.round(n.startSec * fps);
            const rawEndFrame = Math.round(n.endSec * fps);
            const s = Math.max(rawStartFrame, cursorFrame, 0);
            const e = Math.min(rawEndFrame, promptFrames);
            if (e <= s) continue;
            if (s > cursorFrame) {
                clipped.push({
                    lyric: '', pitch: 0,
                    start: cursorFrame / fps,
                    duration: (s - cursorFrame) / fps,
                    noteType: 1,
                });
            }
            clipped.push({
                lyric: n.lyric,
                pitch: n.pitch,
                start: s / fps,
                duration: (e - s) / fps,
                noteType: n.noteType,
                isSlur: n.isSlur,
                isContinuation: n.isContinuation,
            });
            cursorFrame = e;
        }
        if (cursorFrame < promptFrames) {
            clipped.push({
                lyric: '', pitch: 0,
                start: cursorFrame / fps,
                duration: (promptFrames - cursorFrame) / fps,
                noteType: 1,
            });
        }
        if (clipped.length === 0) return unchanged;
        // 没有任何歌词（只有 <SP>/空 lyric）时，prompt token 会全部是休止，
        // 与参考 mel 里的真实歌声矛盾；这种情况下退回旧的 cond=0 更安全。
        const hasAnyLyric = clipped.some(n => {
            const l = String(n.lyric || '').trim();
            return l && l !== '<SP>';
        });
        if (!hasAnyLyric) return unchanged;

        // bpm=60 → notesToSequences 的 beat 单位就是秒，mel2token 帧数 = 窗口时长 * 50
        // 注意：这里用 f0Shift=0 生成基础序列，随后只偏移 note_pitch。上游
        // infer() 对拼接后的 note_pitch 做 += f0_shift，但 prompt 的 f0_course
        // 仍由未偏移的 pt_f0 量化；两者不能一起偏移。
        const seq = this.notesToSequences(clipped, 60, null, null, 0, 0);
        const f0Shift = Number.isFinite(opts.f0Shift) ? Math.round(opts.f0Shift) : 0;
        const promptNotePitchSeq = new Int32Array(seq.notePitchSeq.length);
        for (let i = 0; i < seq.notePitchSeq.length; i++) {
            const p = seq.notePitchSeq[i];
            promptNotePitchSeq[i] = p > 0 ? Math.max(0, Math.min(255, p + f0Shift)) : p;
        }
        // notesToSequences 对总时长做 floor，可能比 promptFrames 少 1 帧；以
        // promptFrames 为准补齐/裁剪，保证与参考 mel 等长。
        const mel2token = new Int32Array(promptFrames);
        const copyLen = Math.min(promptFrames, seq.mel2token.length);
        if (copyLen > 0) {
            mel2token.set(seq.mel2token.subarray(0, copyLen));
            if (copyLen < promptFrames) mel2token.fill(mel2token[copyLen - 1], copyLen);
        }
        let tokenCount = seq.tokenCount;
        let maxToken = 0;
        for (let i = 0; i < promptFrames; i++) {
            if (mel2token[i] > maxToken) maxToken = mel2token[i];
        }
        tokenCount = Math.min(tokenCount, maxToken + 1);
        if (tokenCount <= 1) return unchanged;

        // prompt mel 从第 0 帧开始，长度与原始参考一致（或显式 maxPromptFrames）。
        const croppedMel = ptMelData.subarray(0, promptFrames * MEL_DIM);

        let f0Ids = null;
        if (f0Source && f0Source.length > 0) {
            const f0Hz = new Float32Array(promptFrames);
            const srcStart = -trimOffsetFrame;
            for (let i = 0; i < promptFrames; i++) {
                const src = srcStart + i;
                if (src >= 0 && src < f0Source.length) f0Hz[i] = f0Source[src];
            }
            const quantized = this.quantizeF0(f0Hz, 0);
            let voiced = false;
            for (let i = 0; i < quantized.length; i++) {
                if (quantized[i] > 0) { voiced = true; break; }
            }
            if (voiced) f0Ids = quantized;
        }
        // 没有可用 F0 标注时退回 note pitch，至少保证 prompt 段不是全 unvoiced。
        if (!f0Ids) {
            f0Ids = this._padInt32(seq.f0Ids.subarray(0, Math.min(promptFrames, seq.f0Ids.length)), promptFrames);
        }

        const promptSeq = {
            noteTextSeq: seq.noteTextSeq.subarray(0, tokenCount),
            notePitchSeq: promptNotePitchSeq.subarray(0, tokenCount),
            noteTypeSeq: seq.noteTypeSeq.subarray(0, tokenCount),
            f0Ids: f0Ids.length === promptFrames ? f0Ids : this._padInt32(f0Ids, promptFrames),
            mel2token,
            tokenCount,
        };
        console.log(`[PromptCond] aligned prompt: ${promptFrames}f, ${promptSeq.tokenCount}tok, cap=${capFrames || 'none'}`);
        return { promptSeq, ptMelData: croppedMel, ptFrameCount: promptFrames };
    }

    /**
     * 把 promptSeq 裁到 frames 帧（静态形状/序列长度钳制后调用）。token 数组
     * 也按最大被引用 token 收缩，避免 preflow 看到已不存在的尾部音符上下文。
     */
    slicePromptSeq(promptSeq, frames) {
        if (!promptSeq) return null;
        if (frames <= 0) return null;
        if (frames >= promptSeq.mel2token.length) return promptSeq;
        const mel2token = promptSeq.mel2token.subarray(0, frames);
        let maxToken = 0;
        for (let i = 0; i < frames; i++) {
            if (mel2token[i] > maxToken) maxToken = mel2token[i];
        }
        const tokenCount = Math.min(promptSeq.tokenCount, maxToken + 1);
        if (tokenCount <= 1) return null;
        return {
            noteTextSeq: promptSeq.noteTextSeq.subarray(0, tokenCount),
            notePitchSeq: promptSeq.notePitchSeq.subarray(0, tokenCount),
            noteTypeSeq: promptSeq.noteTypeSeq.subarray(0, tokenCount),
            f0Ids: promptSeq.f0Ids.subarray(0, frames),
            mel2token,
            tokenCount,
        };
    }

    /** 解析 .sxssinger 的标注为 {startSec, durSec, lyric, pitch, noteType, isSlur}。 */
    _promptNotesFromSingerData(sd, refMidiNotes) {
        const splitNums = (s) => (typeof s === 'string' && s.trim() ? s.trim().split(/\s+/).map(Number) : []);
        const splitToks = (s) => (typeof s === 'string' && s.trim() ? s.trim().split(/\s+/) : []);
        const sdDur = splitNums(sd.duration);
        const sdText = splitToks(sd.text);
        const sdPitch = splitNums(sd.note_pitch);
        const sdType = splitNums(sd.note_type);
        const midi = Array.isArray(refMidiNotes) ? refMidiNotes : [];
        const notes = [];

        if (midi.length > 0) {
            // midiNotes 的 start/duration 是拍；singerData.duration 是秒。
            // 两者必须一一对应，否则无法可靠换算出原始音频时间轴 —— 静默按
            // bpm=120 猜会让 prompt token 和参考 mel 错位，宁可退回 cond=0。
            if (sdDur.length !== midi.length) {
                console.warn(`[PromptCond] singerData.duration (${sdDur.length}) != midiNotes (${midi.length}); skip prompt cond to avoid misalignment`);
                return [];
            }
            const beats = midi.map(n => this._finiteOr(n && n.duration, 0));
            let totalBeats = 0, totalSec = 0;
            for (let i = 0; i < midi.length; i++) {
                totalBeats += beats[i];
                totalSec += sdDur[i];
            }
            const bpm = totalBeats > 0 && totalSec > 0 ? totalBeats * 60 / totalSec : 120;
            for (let i = 0; i < midi.length; i++) {
                const n = midi[i] || {};
                const durSec = sdDur[i];
                if (!(durSec > 0)) continue;
                notes.push({
                    startSec: this._finiteOr(n.start, 0) * 60 / bpm,
                    durSec,
                    lyric: String(n.lyric || (sdText.length === midi.length ? sdText[i] : '') || ''),
                    pitch: this._finiteOr(n.pitch, sdPitch.length === midi.length ? sdPitch[i] : 0),
                    noteType: this._finiteOr(n.noteType, sdType.length === midi.length ? sdType[i] : 0),
                    isSlur: !!(n.isSlur || n.isContinuation || n.noteType === 3),
                    isContinuation: !!n.isContinuation,
                });
            }
        } else if (sdDur.length > 0) {
            let t = 0;
            for (let i = 0; i < sdDur.length; i++) {
                const d = sdDur[i];
                if (!(d > 0)) continue;
                notes.push({
                    startSec: t,
                    durSec: d,
                    lyric: sdText.length === sdDur.length ? String(sdText[i] || '') : '',
                    pitch: sdPitch.length === sdDur.length ? this._finiteOr(sdPitch[i], 0) : 0,
                    noteType: sdType.length === sdDur.length ? this._finiteOr(sdType[i], 0) : 0,
                    isSlur: sdType.length === sdDur.length && sdType[i] === 3,
                    isContinuation: false,
                });
                t += d;
            }
        }

        notes.sort((a, b) => a.startSec - b.startSec);
        return notes;
    }

    /** 参考 F0 优先取 f0Data（精确时间），其次 singerData.f0 字符串。 */
    _buildPromptF0Source(sd, refF0Data) {
        if (Array.isArray(refF0Data) && refF0Data.length > 0) {
            const out = new Float32Array(refF0Data.length);
            for (let i = 0; i < refF0Data.length; i++) {
                out[i] = this._finiteOr(refF0Data[i] && refF0Data[i].f0, 0);
            }
            return out;
        }
        if (typeof sd.f0 === 'string' && sd.f0.trim()) {
            const parts = sd.f0.trim().split(/\s+/);
            const out = new Float32Array(parts.length);
            for (let i = 0; i < parts.length; i++) out[i] = this._finiteOr(parts[i], 0);
            return out;
        }
        return null;
    }

    _padInt32(src, len) {
        if (!src || src.length === len) return src || new Int32Array(len);
        const out = new Int32Array(len);
        out.set(src.subarray(0, Math.min(src.length, len)));
        return out;
    }

    _finiteOr(v, fallback) {
        const n = Number(v);
        return Number.isFinite(n) ? n : fallback;
    }

    /**
     * Run all encoders and produce the combined condition embedding
     */
    async runEncoder(sessions, sequences, tokenCount, totalFrames, isFP16, ptFrameCount = 0, useStaticShapes = false, scoreMode = false, promptSeq = null) {
        // 静态形状的 4 个 encoder / preflow 固定 [1, NPU_STATIC_SEQ_LEN]。prompt
        // token 与 target token 合起来放不下时，退回旧的 prompt cond 置零路径，
        // 而不是把超长张量喂给静态引擎。
        if (promptSeq && promptSeq.tokenCount > 0 && ptFrameCount > 0
            && useStaticShapes && promptSeq.tokenCount + tokenCount > NPU_STATIC_SEQ_LEN) {
            console.warn(`[Preprocessing] prompt ${promptSeq.tokenCount}tok + target ${tokenCount}tok > static ${NPU_STATIC_SEQ_LEN}; prompt cond will be zero-filled`);
            promptSeq = null;
        }
        const hasPrompt = !!(promptSeq && promptSeq.tokenCount > 0 && ptFrameCount > 0);
        const ptTokenCount = hasPrompt ? promptSeq.tokenCount : 0;
        const combinedTokenCount = ptTokenCount + tokenCount;
        const combinedFrames = ptFrameCount + totalFrames;

        const phonemeIds = new BigInt64Array(combinedTokenCount);
        const pitchIds = new BigInt64Array(combinedTokenCount);
        const typeIds = new BigInt64Array(combinedTokenCount);
        const f0IdsArr = new BigInt64Array(combinedFrames);

        if (hasPrompt) {
            for (let i = 0; i < ptTokenCount; i++) {
                phonemeIds[i] = BigInt(promptSeq.noteTextSeq[i]);
                pitchIds[i] = BigInt(promptSeq.notePitchSeq[i]);
                typeIds[i] = BigInt(promptSeq.noteTypeSeq[i]);
            }
        }
        for (let i = 0; i < tokenCount; i++) {
            const o = ptTokenCount + i;
            phonemeIds[o] = BigInt(sequences.noteTextSeq[i]);
            pitchIds[o] = BigInt(sequences.notePitchSeq[i]);
            typeIds[o] = BigInt(sequences.noteTypeSeq[i]);
        }
        if (scoreMode) {
            // score 模式：f0 条件整条置 0（bin 0 = unvoiced），与官方
            // SoulXSinger.infer(control="score") 中 gt_f0/pt_f0 被 zeros_like
            // 覆盖后的结果逐位一致。音高只由 note_pitch_encoder 提供，F0 曲线
            // 交给 diffusion 自己生成。注意序列里的 f0Hz（真实频率）不能清 ——
            // SiFiGAN vocoder 与分块边界选择都还要用它。
            f0IdsArr.fill(0n);
        } else {
            // manual 对应官方 control="melody"：官方把 gt_note_pitch /
            // pt_note_pitch 置 None（全 0），只保留 F0 条件；score 与 melody
            // 两种音高条件互斥。此前这里无条件下发 note_pitch，导致 manual
            // 变成 note_pitch + F0 双条件，偏离训练时的条件分布。
            // 只清送入 note_pitch_encoder 的局部 pitchIds（含 prompt 段）；
            // sequences.notePitchSeq 仍供 autoShift 参考中位数与分块边界
            // F0 斜率统计使用，不能就地改写。
            pitchIds.fill(0n);
            if (hasPrompt) {
                for (let i = 0; i < ptFrameCount; i++) {
                    f0IdsArr[i] = BigInt(i < promptSeq.f0Ids.length ? promptSeq.f0Ids[i] : 0);
                }
            }
            for (let i = 0; i < totalFrames; i++) {
                f0IdsArr[ptFrameCount + i] = BigInt(sequences.f0Ids[i]);
            }
        }

        const encSeqLen = useStaticShapes ? NPU_STATIC_SEQ_LEN : combinedTokenCount;
        const encF0Len = useStaticShapes ? NPU_STATIC_SEQ_LEN : combinedFrames;

        const padInt64 = (src, len) => {
            if (src.length === len) return src;
            if (src.length > len) return src.subarray(0, len);
            const padded = new BigInt64Array(len);
            padded.set(src);
            return padded;
        };

        const encText = useStaticShapes ? padInt64(phonemeIds, encSeqLen) : phonemeIds;
        const encPitch = useStaticShapes ? padInt64(pitchIds, encSeqLen) : pitchIds;
        const encType = useStaticShapes ? padInt64(typeIds, encSeqLen) : typeIds;
        const encF0 = useStaticShapes ? padInt64(f0IdsArr, encF0Len) : f0IdsArr;

        const textInput = new ort.Tensor('int64', encText, [1, encSeqLen]);
        const pitchInput = new ort.Tensor('int64', encPitch, [1, encSeqLen]);
        const typeInput = new ort.Tensor('int64', encType, [1, encSeqLen]);
        const f0Input = new ort.Tensor('int64', encF0, [1, encF0Len]);

        // 四个编码器并行执行（与 WebNN 路径一致），减少串行 JS 调度开销。
        // SXS_SERIAL_ENCODERS=1：排查"并行 TRT-RTX 编码器 → CPU preflow"竞态时
        // 改为串行，并在 preflow 前让出一个事件循环轮次；只影响诊断，默认不变。
        const _serialEncoders = process.env.SXS_SERIAL_ENCODERS === '1';
        const _encoderCalls = [
            () => sessions.noteTextEncoder.run({ input_ids: textInput }),
            () => sessions.notePitchEncoder.run({ input_ids: pitchInput }),
            () => sessions.noteTypeEncoder.run({ input_ids: typeInput }),
            () => sessions.f0Encoder.run({ input_ids: f0Input }),
        ];
        // 使用 allSettled：任一分支 reject 时，先释放所有已产生的输入/输出张量，
        // 再抛出第一个错误，避免成功分支的 GPU 张量泄漏（Promise.all 无此机会）。
        const _encoderInputs = [textInput, pitchInput, typeInput, f0Input];
        let settled;
        try {
            if (_serialEncoders) {
                settled = [];
                for (const call of _encoderCalls) {
                    try { settled.push({ status: 'fulfilled', value: await call() }); }
                    catch (e) { settled.push({ status: 'rejected', reason: e }); }
                }
            } else {
                settled = await Promise.allSettled(_encoderCalls.map(call => call()));
            }
        } finally {
            // run 已全部结束，输入张量无论成功/失败都可释放。
            for (const t of _encoderInputs) disposeTensor(t);
        }
        const _failed = settled.find(s => s.status === 'rejected');
        if (_failed) {
            for (const s of settled) {
                if (s.status !== 'fulfilled' || !s.value) continue;
                for (const k of Object.keys(s.value)) disposeTensor(s.value[k]);
            }
            throw _failed.reason;
        }
        const [textResults, pitchResults, typeResults, f0Results] = settled.map(s => s.value);

        // 输出名自适应：optimized_npu 输出 'embeddings'，plain int8 量化模型输出重命名为
        // 'output'。按候选顺序取第一个存在的 key，避免硬编码只匹配一种命名。
        const pickOutput = (res, keys) => {
            if (!res) return undefined;
            const cands = keys || ['embeddings', 'output'];
            for (const k of cands) if (res[k]) return res[k];
            const ks = Object.keys(res);
            return ks.length ? res[ks[0]] : undefined;
        };
        const textOut = pickOutput(textResults);
        const pitchOut = pickOutput(pitchResults);
        const typeOut = pickOutput(typeResults);
        const f0Out = pickOutput(f0Results);
        const textEmb = useStaticShapes ? outputToFloat32(textOut).subarray(0, combinedTokenCount * EMBED_DIM) : outputToFloat32(textOut);
        const pitchEmb = useStaticShapes ? outputToFloat32(pitchOut).subarray(0, combinedTokenCount * EMBED_DIM) : outputToFloat32(pitchOut);
        const typeEmb = useStaticShapes ? outputToFloat32(typeOut).subarray(0, combinedTokenCount * EMBED_DIM) : outputToFloat32(typeOut);
        const f0Emb = useStaticShapes ? outputToFloat32(f0Out).subarray(0, combinedFrames * EMBED_DIM) : outputToFloat32(f0Out);
        // 释放 4 个 encoder 的输出张量（输入张量已在 finally 中释放；
        // outputToFloat32 已拷贝数据）
        disposeTensor(textOut);
        disposeTensor(pitchOut);
        disposeTensor(typeOut);
        disposeTensor(f0Out);

        const tokenEmb = new Float32Array(combinedTokenCount * EMBED_DIM);
        for (let t = 0; t < combinedTokenCount; t++) {
            const tBase = t * EMBED_DIM;
            for (let d = 0; d < EMBED_DIM; d++) {
                tokenEmb[tBase + d] = textEmb[tBase + d] + pitchEmb[tBase + d] + typeEmb[tBase + d];
            }
        }

        const floatType = isFP16 ? 'float16' : 'float32';
        const preflowSeqLen = useStaticShapes ? NPU_STATIC_SEQ_LEN : combinedTokenCount;
        const preflowTokenEmb = useStaticShapes ? (() => { const p = new Float32Array(preflowSeqLen * EMBED_DIM); p.set(tokenEmb); return p; })() : tokenEmb;
        const featuresTensor = createFloatTensor(floatType, preflowTokenEmb, [1, preflowSeqLen, EMBED_DIM]);
        // 串行诊断模式下给 EP 一个完整的回收轮次，再进入 CPU preflow。
        if (_serialEncoders) await gpuDrainLong();
        const preflowResults = await sessions.preflow.run({ features: featuresTensor });
        const preflowOut = pickOutput(preflowResults, ['processed_features', 'output']);
        const processedTokenEmb = useStaticShapes ? outputToFloat32(preflowOut).subarray(0, combinedTokenCount * EMBED_DIM) : outputToFloat32(preflowOut);
        // 释放 preflow 输入和输出张量
        disposeTensor(featuresTensor);
        disposeTensor(preflowOut);

        // 长片段时在 preflow → expandedEmb 之间 yield 一次，避免连续 CPU 循环阻塞主线程
        if (combinedFrames > 256) {
            await new Promise(r => setImmediate(r));
        }

        // mel2token 展开：prompt 段用 promptSeq 自己的映射，target 段整体偏移
        // ptTokenCount。没有 promptSeq 时 prompt 段保持全 0（旧行为，cond_emb
        // 后是一个常数 bias），不会被 PAD/f0-bin0 的 embedding 意外污染。
        const mel2token = sequences.mel2token;
        const combinedMel2token = new Int32Array(combinedFrames);
        if (hasPrompt) {
            for (let f = 0; f < ptFrameCount; f++) {
                const raw = f < promptSeq.mel2token.length ? (promptSeq.mel2token[f] | 0) : 0;
                combinedMel2token[f] = Math.max(0, Math.min(ptTokenCount - 1, raw));
            }
        }
        for (let f = 0; f < totalFrames; f++) {
            const raw = mel2token[f] | 0;
            combinedMel2token[ptFrameCount + f] = ptTokenCount + Math.max(0, Math.min(tokenCount - 1, raw));
        }

        const combinedFeatures = new Float32Array(combinedFrames * EMBED_DIM);
        const firstCondFrame = hasPrompt ? 0 : ptFrameCount;
        for (let f = firstCondFrame; f < combinedFrames; f++) {
            const tokenIdx = combinedMel2token[f];
            combinedFeatures.set(
                processedTokenEmb.subarray(tokenIdx * EMBED_DIM, (tokenIdx + 1) * EMBED_DIM),
                f * EMBED_DIM
            );
        }

        // 展开 → f0 相加之间 yield
        if (combinedFrames > 256) {
            await new Promise(r => setImmediate(r));
        }

        for (let i = firstCondFrame * EMBED_DIM; i < combinedFeatures.length; i++) {
            combinedFeatures[i] += f0Emb[i];
        }

        const condSeqLen = useStaticShapes ? NPU_STATIC_SEQ_LEN : combinedFrames;
        const paddedCondCode = useStaticShapes ? (() => { const p = new Float32Array(condSeqLen * EMBED_DIM); p.set(combinedFeatures); return p; })() : combinedFeatures;
        const condCodeTensor = createFloatTensor(floatType, paddedCondCode, [1, condSeqLen, EMBED_DIM]);
        const condEmbResults = await sessions.condEmb.run({ cond_code: condCodeTensor });
        const condOut = pickOutput(condEmbResults, ['cond_embedding', 'output']);
        const cond = useStaticShapes ? outputToFloat32(condOut).subarray(0, combinedFrames * COND_DIM) : outputToFloat32(condOut);
        // 释放 condEmb 输入和输出张量
        disposeTensor(condCodeTensor);
        disposeTensor(condOut);

        return cond;
    }
}

module.exports = { Preprocessing };
