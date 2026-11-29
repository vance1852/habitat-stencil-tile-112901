import test from 'node:test';
import assert from 'node:assert/strict';
import { NA, MASKED, aggregate, ops, eq, branch, toJSON, fromJSON } from '../src/tri.mjs';

test('0 是确定没有，与未调查 NA 严格区分', () => {
  assert.notEqual(0, NA);
  assert.equal(toJSON(0), 0);
  assert.equal(toJSON(NA), null);
  assert.equal(fromJSON(null), NA);
  assert.equal(fromJSON('masked'), MASKED);
});

test('严格聚合：任一参与样本为 NA 时结果保留未知，不把缺测当 0', () => {
  assert.equal(aggregate([1, 0, NA], ops.count), NA);
  assert.equal(aggregate([1, 1, NA], ops.sum), NA);
  // 全部被掩膜 => MASKED，而不是 NA，也不是 0。
  assert.equal(aggregate([MASKED, MASKED], ops.count), MASKED);
  // 掩膜样本缺席，已知样本正常计数。
  assert.equal(aggregate([1, MASKED, 1], ops.count), 2);
  assert.equal(aggregate([1, MASKED, 2], ops.sum), 3);
});

test('count 统计真值样本，min/max 不会因首个样本产生 NaN', () => {
  assert.equal(aggregate([1, 0, 1, 1], ops.count), 3);
  assert.equal(aggregate([3, 1, 2], ops.min), 1);
  assert.equal(aggregate([3, 1, 2], ops.max), 3);
  assert.equal(aggregate([5], ops.pick), 5);
});

test('三值条件：条件未知时结果保留未知，即使两分支同值', () => {
  assert.equal(branch(NA, 1, 1), NA);
  assert.equal(branch(1, 1, 0), 1);
  assert.equal(branch(0, 1, 0), 0);
  assert.equal(branch(MASKED, 1, 0), MASKED);
});

test('三值相等：与未知格不能判定相等', () => {
  assert.equal(eq(NA, 1), NA);
  assert.equal(eq(1, 1), true);
  assert.equal(eq(MASKED, 1), MASKED);
});
