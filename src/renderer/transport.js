/**
 * 传输控件（Play / Pause / Stop）的唯一状态机。
 *
 * 背景：此前三个按钮各自的 label 由十几次零散的 `setLabel(dom.btnPlay, …)`
 * 维护，没有任何单一真源，导致两个具体问题：
 *   1. 暂停后 btnPause 被改成"继续"（play 图标），而 btnPlay 一直是 play 图标
 *      → 界面上并排出现两个播放按钮，且两者点击行为**完全相同**（都是从
 *      playbackPauseOffset 继续播放）。
 *   2. 播放中拖拽 playhead 会先 pausePlayback()（btnPause → "继续"），松手恢复
 *      播放时没有任何代码把它改回"暂停"，按钮文案与真实状态脱节。
 *
 * 现在的约定（对齐 Logic / Reaper 一类成熟 DAW 的传输条）：
 *   · 图标**跟随语义**，而不是固定不变：
 *       idle / paused  → play
 *       playing        → play（禁用 + 激活高亮，由 Pause 接管）
 *       loading / synthesizing → close（点了就是取消，图标必须说明这一点）
 *     早期版本让 Play 在合成期间保持 play 图标但执行"取消"，图标与行为不符，
 *     用户点下去才发现是取消。图标和 title 现在必须描述**当前真实行为**。
 *   · 所有按钮状态只在本文件的 setTransport() 里派生，其他模块不得直接写
 *     btnPlay/btnPause/btnStop 的 disabled/title/icon。
 *   · "正在合成"不再占用 Play 的文本，而是右侧进度区的状态文本。
 */

import { state, dom } from './state.js';
import { t } from '../i18n/index.js';
import { setLabel } from '../icons/iconHelper.js';

export const TRANSPORT = {
    IDLE: 'idle',
    LOADING: 'loading',           // 模型加载中（pipeline init）
    SYNTHESIZING: 'synthesizing', // 推理中
    PLAYING: 'playing',
    PAUSED: 'paused',
};

let _state = TRANSPORT.IDLE;
let _progressVisible = false;

// ETA 基准：第一次收到进度时的 (时间, 百分比)。用"已用时间 / 已完成比例"
// 外推剩余时间，比逐帧差分稳定（进度回调本身是节流的、步长不均匀）。
let _etaStartAt = 0;
let _etaStartPct = -1;
let _etaSmoothedSec = -1;

export function getTransportState() {
    return _state;
}

function _isBusy() {
    return _state === TRANSPORT.LOADING || _state === TRANSPORT.SYNTHESIZING;
}

function _hasAudio() {
    return !!(state.currentAudioData && state.currentAudioData.length > 0);
}

/**
 * 派生并应用三个按钮的可用状态。
 *
 * | 状态 | Play | Pause | Stop | Retake |
 * |---|---|---|---|---|
 * | idle（无缓存音频） | 可点（合成并播放） | 禁用 | 禁用 | 可点 |
 * | loading / synthesizing | 可点（= 取消） | 禁用 | 可点 | 禁用 |
 * | playing | 禁用 | 可点 | 可点 | 可点 |
 * | paused | 可点（继续） | 禁用 | 可点 | 可点 |
 *
 * Retake 在忙态禁用：它内部先取消再重推，若允许在合成中点，会和 Play 的
 * "取消"语义撞车，用户分不清点哪个才是真的要取消。
 */
function _applyButtonState() {
    const busy = _isBusy();
    const playing = _state === TRANSPORT.PLAYING;
    const paused = _state === TRANSPORT.PAUSED;

    if (dom.btnPlay) {
        dom.btnPlay.disabled = playing;
        // 图标必须与**当前行为**一致：合成/加载期间点击是取消，就显示取消图标；
        // 播放中 Play 由 Pause 接管，保留 play 图标但禁用并高亮。
        const icon = busy ? 'close' : 'play';
        const labelKey = busy
            ? 'main.cancelSynthesis'
            : (playing ? 'main.transportPlaying' : 'main.play');
        const playLabel = t(labelKey);
        dom.btnPlay.title = playLabel;
        dom.btnPlay.setAttribute('aria-label', playLabel);
        setLabel(dom.btnPlay, '', { icon });
        dom.btnPlay.classList.toggle('is-active', playing);
    }
    if (dom.btnPause) {
        dom.btnPause.disabled = !playing;
        const pauseLabel = t('main.pause');
        dom.btnPause.title = pauseLabel;
        dom.btnPause.setAttribute('aria-label', pauseLabel);
    }
    if (dom.btnStop) {
        dom.btnStop.disabled = !playing && !paused && !busy && !_hasAudio();
        const stopLabel = t('main.stop');
        dom.btnStop.title = stopLabel;
        dom.btnStop.setAttribute('aria-label', stopLabel);
    }
    if (dom.btnRetake) {
        // 与 Stop 不同：Stop 需要"有东西可停"，Retake 在 idle 下也有意义
        // （重跑一遍拿不同噪声下的另一版演唱），因此只跟忙态互斥。
        dom.btnRetake.disabled = busy;
        const retakeLabel = t('main.retake');
        dom.btnRetake.title = t('main.retakeHint');
        dom.btnRetake.setAttribute('aria-label', retakeLabel);
        // 图标固定为 refresh；setLabel 内部按 data-icon 判等，重复调用不重建。
        setLabel(dom.btnRetake, '', { icon: 'refresh' });
    }
}

/**
 * 切换传输状态（唯一的写入口）。
 * @param {string} next TRANSPORT 之一
 */
export function setTransport(next) {
    _state = next;
    // 流式播放可以先于合成结束。反之，即使仍在 PLAYING，合成结束也要清掉进度。
    if (!_isBusy() && !state.isSynthesizing && _progressVisible) clearTransportStatus();
    _applyButtonState();
}

/**
 * 更新右侧进度区。
 *
 * @param {string|null} label 阶段名（已本地化）；时间轴已显示阶段和百分比时只显示 ETA
 * @param {number} [percent] 0–100；非有限值（含 null / undefined）→ 只显示阶段名（不确定进度）
 */
export function setTransportProgress(label, percent) {
    if (!dom.transportStatus || !dom.transportStatusText) return;
    // null / undefined is "no value", not zero: Number(null) === 0 would print
    // "Waiting for inference 0%" and yank the bar back to the left edge every
    // time playback stalls, which reads as progress being lost.
    const pct = (percent === null || percent === undefined) ? NaN : Number(percent);
    const hasPct = Number.isFinite(pct) && pct >= 0 && pct <= 100;

    let text = label || '';
    if (hasPct) {
        const eta = _updateEta(pct);
        if (!label) {
            text = eta > 0 ? t('preview.timeLeft', { time: _formatEta(eta) }) : '';
        } else {
            text = eta == null
                ? t('main.statusWithPercent', { label, percent: Math.round(pct) })
                : t('main.statusWithPercentEta', { label, percent: Math.round(pct), time: _formatEta(eta) });
        }
    }

    if (dom.transportStatusText.textContent !== text) dom.transportStatusText.textContent = text;
    dom.transportStatus.classList.add('active');
    _progressVisible = true;

    // 百分比未知（等待推理 / 不确定进度）时**不动进度条**：
    // 既不隐藏轨道，也不把填充宽度归零 —— 那两个动作都会让"进度条位置"
    // 在推理等待的瞬间自己变掉（旧实现隐藏轨道，整块区域跟着塌陷）。
    if (hasPct && dom.transportProgressFill) {
        dom.transportProgressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    }
}

/** 清空进度区并复位 ETA 基准。 */
export function clearTransportStatus() {
    _progressVisible = false;
    _etaStartAt = 0;
    _etaStartPct = -1;
    _etaSmoothedSec = -1;
    // 只清文本与填充，容器与轨道始终留在布局里（见 index.css 的 .transport-status）
    if (dom.transportStatus) dom.transportStatus.classList.remove('active');
    if (dom.transportStatusText) dom.transportStatusText.textContent = '';
    if (dom.transportProgressFill) dom.transportProgressFill.style.width = '0%';
}

/**
 * 用"已用时间 / 已完成比例"估算剩余秒数，并对结果做指数平滑。
 *
 * 为什么不用逐次差分：进度回调被主进程按 100ms / 2% 节流，步长不均匀，
 * 逐次差分会在 0%/1% 这种小步长上给出荒谬的估计（除以接近 0 的量）。
 * 用累计比例做分母天然稳定。
 *
 * @returns {number|null} 剩余秒数；样本不足时返回 null（不显示 ETA）
 */
function _updateEta(pct) {
    const now = Date.now();
    if (_etaStartPct < 0) {
        _etaStartPct = pct;
        _etaStartAt = now;
        return null;
    }
    const done = pct - _etaStartPct;
    const elapsedSec = (now - _etaStartAt) / 1000;
    // 至少完成 1%、且已过 0.4s 才值得外推，否则抖动太大
    if (done < 1 || elapsedSec < 0.4 || pct >= 100) return pct >= 100 ? 0 : null;

    const remaining = (elapsedSec / done) * (100 - pct);
    _etaSmoothedSec = _etaSmoothedSec < 0
        ? remaining
        : _etaSmoothedSec * 0.7 + remaining * 0.3;
    return _etaSmoothedSec;
}

/**
 * 剩余时间格式化：<60s 用秒，否则 m:ss。
 * @param {number} sec
 * @returns {string}
 */
function _formatEta(sec) {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, '0')}`;
}

/**
 * 在窗口尺寸/DPR 变化后重新派发一次按钮状态。
 *
 * 不需要重算布局，只是让 i18n 语言切换后 title/aria-label 回到正确语言
 * （applyLocale 会把 title 重置成静态的 data-i18n-title）。
 */
export function refreshTransportLabels() {
    _applyButtonState();
}
