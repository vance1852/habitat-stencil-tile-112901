import test from 'node:test';
import assert from 'node:assert/strict';
import {
  footprintFromWindow,
  composeFootprint,
  requiredInputRect,
  influenceRect,
  sliceByCapacity,
  classifyAgainstBounds,
  area,
  intersection,
} from '../src/geometry.mjs';

test('窗口 [a..b] 的足迹是左闭右开偏移包络', () => {
  assert.deepEqual(footprintFromWindow(-1, -1, 1, 1).box, [-1, -1, 2, 2]);
  assert.deepEqual(footprintFromWindow(-1, 0, 1, 0).box, [-1, 0, 2, 1]);
});

test('两次邻域的复合足迹按闵可夫斯基和越过单块边界', () => {
  // edge: [-1..1, -1..1]；belt 在 edge 上再取 [-1..1, 0..0]。
  const edge = footprintFromWindow(-1, -1, 1, 1);
  const beltWindow = footprintFromWindow(-1, 0, 1, 0);
  const composed = composeFootprint(beltWindow, edge);
  assert.deepEqual(composed.box, [-2, -1, 3, 2]);
});

test('需求矩形与影响范围互为逆运算', () => {
  const fp = footprintFromWindow(-1, -1, 1, 1);
  const output = [3, 1, 4, 2];
  const req = requiredInputRect(output, fp);
  assert.deepEqual(req, [2, 0, 5, 3]);
  // 更新 (2,0)-(5,3) 时，可能受影响的输出格范围（足迹的逆平移）。
  const influence = influenceRect(req, fp);
  assert.deepEqual(influence, [1, -1, 6, 4]);
  // 原始输出 (3,1) 落在影响范围内。
  assert.ok(influence[0] <= 3 && 3 < influence[2] && influence[1] <= 1 && 1 < influence[3]);
});

test('越界需求被拆成界内片段与不重叠的边带', () => {
  const pieces = classifyAgainstBounds([-1, -1, 4, 4], [0, 0, 6, 3]);
  const interior = pieces.filter(p => p.kind === 'interior');
  const outside = pieces.filter(p => p.kind === 'out-of-map');
  assert.equal(interior.length, 1);
  assert.deepEqual(interior[0].rect, [0, 0, 4, 3]);
  // 左侧、上侧、下侧三条越界边带。
  assert.equal(outside.length, 3);
  // 界内与越界片段两两不重叠。
  for (const o of outside) assert.equal(intersection(o.rect, interior[0].rect), null);
});

test('容量切片：每块中心区与实际占用都不超过容量，且完整覆盖输出', () => {
  const fp = footprintFromWindow(-2, -1, 2, 1); // belt 复合足迹
  const bounds = [0, 0, 6, 3];
  const plan = sliceByCapacity(bounds, fp, bounds, 15);
  for (const piece of plan) {
    assert.ok(area(piece.center) <= 15, '中心区不超容量');
    assert.ok(piece.occupied <= 15, '跨界依赖实际占用不超容量');
  }
  // 中心区无缝拼接覆盖整个输出。
  const merged = plan.map(p => p.center).reduce((a, b) => [
    Math.min(a[0], b[0]), Math.min(a[1], b[1]),
    Math.max(a[2], b[2]), Math.max(a[3], b[3]),
  ]);
  assert.deepEqual(merged, bounds);
});

test('容量不足以放下一列时抛出明确错误', () => {
  const fp = footprintFromWindow(0, 0, 0, 0);
  assert.throws(
    () => sliceByCapacity([0, 0, 2, 2], fp, [0, 0, 2, 2], 0),
    /容量/,
  );
});

test('交集为空时返回 null', () => {
  assert.equal(intersection([0, 0, 1, 1], [2, 2, 3, 3]), null);
});
