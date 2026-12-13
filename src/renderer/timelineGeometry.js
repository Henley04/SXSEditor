/**
 * 时间轴纯几何工具 —— 表头命中判定、平移换算、边缘自动滚屏。
 *
 * 历史：这些函数原本和「MIDI 检视放大镜（loupe）」放在同一个模块里。
 * 放大镜已整条删除（分片内预览改为底部常驻钢琴卷帘），但其中的命中与
 * 滚动运算和时间轴本身无关，仍然被 eventHandlers 使用，因此单独留在这里。
 *
 * 本模块不碰 DOM、不持有状态：输入是坐标与数组，输出是判定结果。
 */

import { HEADER_HEIGHT } from './constants.js';

function _clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/** 指针是否落在时间轴表头（顶部标尺）区域。 */
export function isTimelineHeaderAt(y) {
  return y >= 0 && y <= HEADER_HEIGHT;
}

/**
 * 右键拖拽平移：位移小于阈值时视为点击（不滚动），否则按 1:1 反向推开视口。
 * 返回 null 表示"还在点击阈值内"。
 */
export function computeTimelinePanScroll(originalScrollX, originalScrollY, startClientX, startClientY, clientX, clientY, threshold) {
  const deltaX = clientX - startClientX;
  const deltaY = clientY - startClientY;
  if (Math.abs(deltaX) < threshold && Math.abs(deltaY) < threshold) return null;
  return {
    x: Math.max(0, originalScrollX - deltaX),
    y: Math.max(0, originalScrollY - deltaY),
  };
}

/** 指针贴近视口左右边缘时的自动滚屏方向与速度（越靠边越快）。 */
export function computeTimelineEdgeScroll(clientX, left, right, zone = 32, maxSpeed = 1500) {
  if (clientX < left + zone) {
    const depth = _clamp(left + zone - clientX, 0, zone);
    return { dir: -1, speed: (depth / zone) * maxSpeed };
  }
  if (clientX > right - zone) {
    const depth = _clamp(clientX - (right - zone), 0, zone);
    return { dir: 1, speed: (depth / zone) * maxSpeed };
  }
  return { dir: 0, speed: 0 };
}
