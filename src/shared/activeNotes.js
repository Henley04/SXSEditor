/**
 * 分片内"参与合成"的音符集合 —— **唯一真源**。
 *
 * 背景（审查报告 F2 / F3）：渲染层与主窗口各自复制了一份构造逻辑，导致三处分叉：
 *   1) 主窗口（audioPlayback / mcpAutomation）**不过滤**未激活的重叠音符，而编辑器
 *      过滤 —— 同一工程在编辑器里静音的段落，主窗口播放/导出会唱出来；
 *   2) 四处都**不排序**，而下游消费方隐式假定有序：
 *        · buildPitchCurveF0Data 取末元素当"最晚音符" → F0 数组被截断；
 *        · 音频前置偏移取 clippedNotes[0] 当"最早音符" → 音频整体平移；
 *   3) 相邻音符的"最晚结束"未必是数组末元素（长音符在前、短音符在后时），
 *      因此除了排序，总时长必须用 max(start+duration) 显式求。
 *
 * 本模块无 DOM、无 state，主窗口与分片编辑器共用。
 */

/**
 * 音符时间比较的容差（拍）—— **所有"重叠 / 未激活 / 拖拽阻挡"判定共用**。
 *
 * 为什么需要它：工程里的音符 start/duration 按 float32 精度落盘，读回后
 * `start + duration` 与相邻音符的 `start` 会差出 4e-6 ~ 3e-5 拍（随拍位置
 * 增大而增大；约 0.002~0.013 ms @120BPM）。用 1e-9 这类"精确"容差判定时，
 * 肉眼完全贴合的两个音符会被认为重叠：同音高的后一个音符被 clamp 卡住放不下，
 * 跨音高的则被标记为未激活而静音——用户看不到任何重叠，只看到音符"点不上"。
 *
 * 为什么取 1e-3 拍：
 *   · 时间上 @120BPM ≈ 0.5 ms、@60BPM ≈ 1 ms，低于或等于双起音的可辨下限
 *     （<60BPM 时本容差会放大到 1 ms 以上，注释的有效区间按 ≥60BPM 计）；
 *   · 也远小于 1 个网格像素：1/32 网格 = 0.03125 拍，容差是其 3.2%；
 *   · float32 的 ulp 随数值增大而增大：64 拍 7.6e-6、1024 拍 1.2e-4、
 *     4096 拍 4.9e-4、8192 拍 9.8e-4。分片起点在 1000 拍（≈8 分钟 @120BPM
 *     4/4）以内时余量 ≥8 倍；4096 拍仍有 2 倍余量。**不变量：单分片拍数不宜
 *     超过约 4000** —— 8192 拍时 ulp 已等于本容差，再往上就该拆分了；
 *   · MIDI 1 tick 在 ppq=480 时 = 1/480 拍 ≈ 2.08e-3 拍（大于本容差）。
 *     ppq 更高的文件 1 tick 可以更小，但那种重叠只有几十微秒、无听觉意义，
 *     被吸收是期望行为；真实可编辑音符的时长通常 ≥ 数十 tick。
 */
export const NOTE_TIME_EPS = 1e-3;

/**
 * 一次重叠判定的实际容差：取全局容差，但不超过较窄一侧区间的一半。
 *
 * 全局 1e-3 拍用来"吸收浮点误差"是对的，但它同时意味着"可忽略的重叠深度"。
 * 若被比较的两个区间本身比它还窄（亚毫秒音符、MIDI 高 ppq 导入的碎音），
 * 固定容差会把整个区间判成无重叠，让音符能整颗塞进另一个音符里。收缩到
 * 窄区间的 1/2 后，只有"重叠超过两者各一半"才算真的重叠，退化音符重新
 * 获得碰撞检测。
 *
 * @param {number} spanA 区间 A 的宽度（拍）
 * @param {number} spanB 区间 B 的宽度（拍）
 * @returns {number} 容差（拍）
 */
export function overlapEpsFor(spanA, spanB) {
  const narrow = Math.min(Math.abs(spanA), Math.abs(spanB));
  if (!Number.isFinite(narrow) || narrow <= 0) return NOTE_TIME_EPS;
  return Math.min(NOTE_TIME_EPS, narrow * 0.5);
}

/**
 * 计算未激活（被遮挡）的 note id 集合。
 *
 * 规则：同一时间点只能有一个 note 被激活，**按传入数组顺序**（先插入者优先）判定；
 * 后面的 note 只要与前面任意已激活 note 时间重叠（跨 pitch），即标记为未激活。
 *
 * 注意：这里刻意按"原始数组顺序"而非排序后顺序判定 —— 与历史行为一致
 * （同 start 多 note 时先插入者激活），换成排序序会变成"更长者激活"，
 * 属用户可见的行为变化。
 *
 * @param {Array<{id:any,start:number,duration:number}>} notes
 * @returns {Set<any>}
 */
export function computeInactiveNoteIds(notes) {
  const inactive = new Set();
  const activeRanges = []; // 已激活 note 的时间区间
  let latestEnd = -Infinity;
  for (const n of notes) {
    const nEnd = n.start + n.duration;
    let overlapped = false;
    // 顺序、不重叠的音符无需回扫。乱序或可能重叠时仍按插入顺序和原容差判定。
    if (n.start < latestEnd) {
      for (const r of activeRanges) {
        const eps = overlapEpsFor(n.duration, r.end - r.start);
        if (n.start < r.end - eps && nEnd > r.start + eps) { overlapped = true; break; }
      }
    }
    if (overlapped) {
      inactive.add(n.id);
    } else {
      activeRanges.push({ start: n.start, end: nEnd });
      if (nEnd > latestEnd) latestEnd = nEnd;
    }
  }
  return inactive;
}

/**
 * 裁剪到分片时长：起点超过分片末的丢弃，跨越末端的截断 duration。
 * @param {Array} notes
 * @param {number} fragDuration 分片时长（拍）；非正/缺省时不裁剪
 * @returns {Array}
 */
export function clipNotesToDuration(notes, fragDuration) {
  if (!(fragDuration > 0)) return notes.slice();
  const out = [];
  // 极小分片（< 4 × 容差）时容差本身会盖住整个分片，必须按分片长度收缩，
  // 否则所有音符都被当作"落在边界外"丢掉（MCP / 手改工程可绕过 UI 的
  // 0.25 拍下限）。代价：这种退化分片会丢掉终点前 25% 区域内的音符，量级在
  // 0.25 ms 以内，可接受。
  const edgeTolerance = Math.min(NOTE_TIME_EPS, fragDuration * 0.25);
  for (const note of notes) {
    // 容差内视为落在边界外：否则 float32 舍入会留下 1e-5 拍级的"残片"音符，
    // 下游按拍数采样时会得到 0 帧。
    if (note.start >= fragDuration - edgeTolerance) continue;
    const noteEnd = note.start + note.duration;
    if (noteEnd > fragDuration + edgeTolerance) out.push({ ...note, duration: fragDuration - note.start });
    else out.push(note);
  }
  return out;
}

/**
 * 参与合成的音符：过滤未激活重叠 → 裁剪到分片时长 → 按 start 升序
 * （同 start 取较长者在前，与 _getActiveSortedNotes 一致）。
 *
 * @param {object|null} fragment 分片（取 duration）；null 时按全量处理
 * @param {Array} notes 原始 notes 数组
 * @returns {Array} 新数组（元素可能是原引用或浅拷贝，调用方不要原地改）
 */
export function computeActiveClippedNotes(fragment, notes) {
  const all = Array.isArray(notes) ? notes : [];
  const inactiveIds = computeInactiveNoteIds(all);
  const active = inactiveIds.size > 0 ? all.filter((n) => !inactiveIds.has(n.id)) : all;
  const fragDuration = fragment && fragment.duration ? fragment.duration : 0;
  const clipped = clipNotesToDuration(active, fragDuration);
  return clipped.sort((a, b) => a.start - b.start || b.duration - a.duration);
}

/**
 * 一组音符的"最晚结束时间"（拍）。取 max(start+duration)，**不使用数组末元素**。
 * 无音符时返回 0。
 */
export function lastNoteEnd(notes) {
  let end = 0;
  for (const n of notes) {
    const e = n.start + n.duration;
    if (e > end) end = e;
  }
  return end;
}

/**
 * 一组音符的"最早起点"（拍）。取 min(start)，**不使用首元素**。
 * 无音符时返回 0。
 */
export function firstNoteStart(notes) {
  let start = Infinity;
  for (const n of notes) if (n.start < start) start = n.start;
  return Number.isFinite(start) ? start : 0;
}
