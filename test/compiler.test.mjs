import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compile, CompileError, dependenciesFor, recheckTargets } from '../src/compiler.mjs';
import { readInput } from '../input.mjs';

const FIXTURE_PROGRAM = `grid habitat at 1m
let edge = count(ref reed around [-1..1, -1..1]) when mask marsh
let belt = min(edge around [-1..1, 0..0])
publish edge, belt
`;

function binding(records) {
  return {
    boundaryPolicy: records.boundaryPolicy,
    grids: { habitat: { scale: 1, rect: records.declaredBounds } },
    masks: { marsh: { scale: 1 } },
    tiles: records.tiles,
  };
}

test('夹具规程可编译，belt 复合足迹跨越两个邻域半径', async () => {
  const { records } = await readInput();
  const mod = compile(FIXTURE_PROGRAM, binding(records));
  const edge = mod.steps.find(s => s.name === 'edge');
  const belt = mod.steps.find(s => s.name === 'belt');
  assert.deepEqual(edge.footprint.box, [-1, -1, 2, 2]);
  assert.deepEqual(belt.footprint.box, [-2, -1, 3, 2]);
  assert.equal(mod.boundaryPolicy, 'outside-masked');
  assert.deepEqual(mod.published, ['edge', 'belt']);
});

test('编译产物带源稿 SHA-256 指纹，重复编译稳定', () => {
  const a = compile(FIXTURE_PROGRAM, { boundaryPolicy: 'outside-masked', masks: { marsh: {} } });
  const b = compile(FIXTURE_PROGRAM, { boundaryPolicy: 'outside-masked', masks: { marsh: {} } });
  assert.match(a.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(a.fingerprint, b.fingerprint);
});

test('尺度混用在公式位置报错', async () => {
  const src = await readFile('examples/scale-mismatch.txt', 'utf8');
  assert.throws(() => compile(src, {}), err => {
    assert.ok(err instanceof CompileError);
    const d = err.diagnostics.find(x => x.code === 'scale-mismatch');
    assert.ok(d, '应包含 scale-mismatch 诊断');
    assert.match(d.message, /mixed/);
    assert.equal(d.loc.line, 7);
    return true;
  });
});

test('带位移却未定义边界处理时在窗口位置报错', async () => {
  const src = await readFile('examples/undefined-boundary.txt', 'utf8');
  assert.throws(() => compile(src, {}), err => {
    const d = err.diagnostics.find(x => x.code === 'undefined-boundary');
    assert.ok(d);
    assert.equal(d.loc.line, 3);
    return true;
  });
});

test('相互依赖的公式报环并给出位置', async () => {
  const src = await readFile('examples/cyclic.txt', 'utf8');
  assert.throws(() => compile(src, {}), err => {
    const d = err.diagnostics.find(x => x.code === 'cyclic-formula');
    assert.ok(d);
    assert.match(d.message, /a -> b -> a/);
    return true;
  });
});

test('依赖报告区分真实地图边界、界内区域与图块调查版本', async () => {
  const { records } = await readInput();
  const mod = compile(FIXTURE_PROGRAM, binding(records));
  const report = dependenciesFor(mod, [0, 0, 3, 3], records);
  const edgeEntry = report.steps.find(s => s.step === 'edge');
  assert.ok(edgeEntry.pieces.some(p => p.kind === 'out-of-map'));
  assert.ok(edgeEntry.pieces.some(p => p.kind === 'interior'));
  const revs = new Set(edgeEntry.tileVersions.map(t => t.rev));
  assert.ok(revs.size >= 1);
});

test('迟到图块影响范围：belt 的复核矩形比 edge 更深入邻块', async () => {
  const { records } = await readInput();
  const mod = compile(FIXTURE_PROGRAM, binding(records));
  const targets = recheckTargets(mod, records.late.rect);
  const edge = targets.find(t => t.step === 'edge');
  const belt = targets.find(t => t.step === 'belt');
  // edge 足迹 [-1..1]：接缝 x=3 的影响从 x=2 开始。
  assert.equal(edge.recheckRect[0], 2);
  // belt 复合足迹 [-2..2]：影响从 x=1 开始，越过一个图块宽度。
  assert.equal(belt.recheckRect[0], 1);
});
