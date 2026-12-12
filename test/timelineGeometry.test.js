const { expect } = require('chai');
const {
  isTimelineHeaderAt,
  computeTimelinePanScroll,
  computeTimelineEdgeScroll,
} = require('../src/renderer/timelineGeometry.js');

describe('主时间轴几何工具', () => {
  it('表头命中区域与进度条拖动一致', () => {
    expect(isTimelineHeaderAt(0)).to.equal(true);
    expect(isTimelineHeaderAt(12)).to.equal(true);
    expect(isTimelineHeaderAt(24)).to.equal(true);
    expect(isTimelineHeaderAt(25)).to.equal(false);
    expect(isTimelineHeaderAt(-1)).to.equal(false);
  });

  it('右键拖动平移视角，点击阈值内不滚动', () => {
    expect(computeTimelinePanScroll(100, 50, 200, 200, 202, 201, 3)).to.equal(null);
    expect(computeTimelinePanScroll(100, 50, 200, 200, 250, 220, 3)).to.deep.equal({ x: 50, y: 30 });
    expect(computeTimelinePanScroll(10, 0, 200, 200, 250, 220, 3)).to.deep.equal({ x: 0, y: 0 });
  });

  it('边缘自动滚动与进度条使用相同的方向和速度规则', () => {
    expect(computeTimelineEdgeScroll(400, 100, 700)).to.deep.equal({ dir: 0, speed: 0 });
    const left = computeTimelineEdgeScroll(110, 100, 700);
    const right = computeTimelineEdgeScroll(690, 100, 700);
    expect(left.dir).to.equal(-1);
    expect(left.speed).to.be.greaterThan(0);
    expect(right.dir).to.equal(1);
    expect(right.speed).to.be.greaterThan(0);
    expect(computeTimelineEdgeScroll(50, 100, 700).speed).to.equal(1500);
  });
});
