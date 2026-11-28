import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("拼接图块时依赖区域可能跨接缝，迟到图块提供相同调查版本。", async () => {
  const { records } = await readInput();
  assert.equal(records.tiles[0].rect[2], records.tiles[1].rect[0]);
  assert.notEqual(records.tiles[1].rev, records.late.rev);
  assert.equal(records.tiles[1].grid[1][1], null);
  assert.ok(records.devices.pocket.capacity < records.devices.desk.capacity);
});
