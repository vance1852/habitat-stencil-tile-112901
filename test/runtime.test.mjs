import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from '../input.mjs';
import { compile } from '../src/compiler.mjs';
import { GridStore, loadGridStore } from '../src/gridstore.mjs';
import { SurveyRuntime, planTiles, assertSameCaliber, mergeBlocks } from '../src/runtime.mjs';
import { NA, MASKED, toJSON } from '../src/tri.mjs';

const PROGRAM = `grid habitat at 1m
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

async function setup(useLate = false) {
  const input = await readInput();
  const records = structuredClone(input.records);
  if (useLate && records.late) {
    const tile = records.tiles.find(t => t.id === records.late.id);
    tile.rev = records.late.rev;
    tile.grid = records.late.grid;
  }
  const mod = compile(PROGRAM, binding(records));
  const store = new GridStore(records, { channel: 'reed' });
  const runtime = new SurveyRuntime(mod, store, { channel: 'reed' });
  return { mod, records, store, runtime };
}

test('接缝缺测不会被当成空带：边缘格保留未知而不是少计为 0', async () => {
  const { runtime, records } = await setup(false);
  const out = runtime.compute('edge', records.declaredBounds);
  // R 图块 (4,1) 为 null：所有取样到它的边缘格必须是 unknown。
  assert.equal(out.status[1][3], 'unknown');
  assert.equal(out.values[1][3], NA);
  // 左侧不依赖缺测格的结果仍是确定计数。
  assert.equal(out.values[1][0], 2);
  assert.equal(out.status[1][0], 'known');
});

test('确定没有（编码 0）与未调查（null）产出不同状态', async () => {
  const { runtime, records } = await setup(true);
  const out = runtime.compute('edge', records.declaredBounds);
  // 迟到资料里 (4,1)=0 是确定无芦苇，结果可得，不再是未知。
  assert.equal(out.status[1][3], 'known');
  assert.equal(out.values[1][3], 7);
});

test('不同批复测的图块拼在一起时结果不予认证', async () => {
  const { runtime, records } = await setup(false);
  const out = runtime.compute('edge', records.declaredBounds);
  assert.equal(out.certified, false);
  assert.match(out.certification.reason, /多个调查版本/);
  const revs = new Set(out.revisions.map(r => r.rev));
  assert.deepEqual([...revs].sort(), [1, 2]);
});

test('同批复测后整幅结果获得认证', async () => {
  const { runtime, records } = await setup(true);
  const out = runtime.compute('edge', records.declaredBounds);
  assert.equal(out.certified, true);
  assert.deepEqual([...new Set(out.revisions.map(r => r.rev))], [2]);
});

test('整图与手持终端分块计算逐格同值同状态', async () => {
  const { mod, runtime, records } = await setup(true);
  for (const step of mod.published) {
    const whole = runtime.compute(step, records.declaredBounds);
    const plan = planTiles(mod, step, records.declaredBounds, records.declaredBounds,
      records.devices.pocket.capacity);
    const tiled = runtime.computeTiled(plan);
    const verdict = assertSameCaliber(whole, tiled);
    assert.equal(verdict.ok, true, `${step} 口径不一致：${JSON.stringify(verdict.diffs)}`);
  }
});

test('分块计划尊重手持终端容量，且 desk 容量可一次装下整幅', async () => {
  const { mod, records } = await setup(true);
  const pocket = planTiles(mod, 'belt', records.declaredBounds, records.declaredBounds,
    records.devices.pocket.capacity);
  assert.ok(pocket.tiles.length >= 2);
  for (const piece of pocket.tiles) {
    assert.ok(piece.occupied <= records.devices.pocket.capacity);
  }
  const deskPlan = planTiles(mod, 'belt', records.declaredBounds, records.declaredBounds,
    records.devices.desk.capacity);
  assert.equal(deskPlan.tiles.length, 1);
});

test('迟到图块到达后只复核影响范围内的输出', async () => {
  const { mod, runtime, records } = await setup(false);
  // 先产出初始结果。
  for (const step of mod.published) runtime.compute(step, records.declaredBounds);
  const publishedRects = Object.fromEntries(mod.published.map(n => [n, records.declaredBounds]));
  const report = runtime.incorporateLate(records.late, publishedRects);
  assert.deepEqual(report.replaced, { tile: 'R', fromRev: 1, toRev: 2 });
  const edgeRecheck = report.recheck.find(r => r.step === 'edge');
  const beltRecheck = report.recheck.find(r => r.step === 'belt');
  // edge 影响范围从接缝前一格开始；belt 因两次邻域再前移一格。
  assert.deepEqual(edgeRecheck.recheckRect, [2, 0, 6, 3]);
  assert.deepEqual(beltRecheck.recheckRect, [1, 0, 6, 3]);
  assert.ok(edgeRecheck.result.certified);
  assert.equal(edgeRecheck.result.unknownCells.length, 0);
});

test('迟到图块矩形不一致时拒绝替换，防止错版污染', async () => {
  const { store } = await setup(false);
  assert.throws(
    () => store.applyLate({ id: 'R', rect: [0, 0, 3, 3], rev: 9, grid: [] }),
    /矩形与现有图块不一致/,
  );
});

test('逐格溯源列出实际来源格、图块版本与仍需补调查的位置', async () => {
  const { runtime } = await setup(false);
  const explanation = runtime.explain('edge', 3, 1);
  assert.equal(explanation.status, 'unknown');
  assert.equal(explanation.needsMoreSurvey, true);
  // 缺测格 (4,1) 必须出现在补调查清单里。
  assert.ok(explanation.missingInvestigation.some(c => c.x === 4 && c.y === 1));
  // 来源格带图块 id 与 rev。
  assert.ok(explanation.sourceCells.some(c => c.tile === 'L' && c.rev === 2));
});

test('同一点在迟到资料补齐后溯源变为已知且通过认证', async () => {
  const { runtime } = await setup(true);
  const explanation = runtime.explain('edge', 3, 1);
  assert.equal(explanation.status, 'known');
  assert.equal(explanation.value, 7);
  assert.equal(explanation.needsMoreSurvey, false);
  assert.equal(explanation.certified, true);
});

test('可载入另一张带坐标和缺测的外部格网，缺测格保留未知', async () => {
  const mod = compile(PROGRAM, {
    boundaryPolicy: 'outside-masked',
    grids: { habitat: { scale: 1 } },
    masks: { marsh: { scale: 1 } },
  });
  const external = {
    id: 'ext',
    origin: [10, 20],
    rev: 3,
    grid: [
      [0, 1, 1, 0, 1, 0],
      [1, null, 1, 0, 1, 1],
      [0, 1, 0, 0, 0, 1],
      [1, 1, 0, 1, 0, 0],
      [0, 0, 1, 1, 1, 0],
    ],
    mask: [
      [1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1],
      [1, 1, 1, 1, 1, 1],
    ],
  };
  const store = loadGridStore(external, { channel: 'reed' });
  const runtime = new SurveyRuntime(mod, store, { channel: 'reed' });
  // (11,21) 邻域含缺测中心 (11,21) => 未知，并指出需要补调查的格。
  const missing = runtime.explain('edge', 11, 21);
  assert.equal(missing.status, 'unknown');
  assert.ok(missing.sourceCells.some(c => c.x === 11 && c.y === 21));
  // (14,23) 的 3x3 邻域全部在界内且无缺测 => 确定计数。
  const corner = runtime.explain('edge', 14, 23);
  assert.equal(corner.status, 'known');
  assert.equal(corner.needsMoreSurvey, false);
});

test('样区掩膜外的格标记为 masked，不产生伪零', async () => {
  const { runtime, records } = await setup(true);
  const out = runtime.compute('edge', records.declaredBounds);
  // 最右一列 mask=0。
  assert.equal(out.status[0][5], 'masked');
  assert.equal(out.values[0][5], MASKED);
  assert.equal(toJSON(out.values[0][5]), 'masked');
});

test('独立可用的地图指标：不依赖其他步骤的单步公式可直接巡查计算', async () => {
  const src = `grid habitat at 1m
boundary outside-masked
let reed_here = count(ref reed around [0..0, 0..0]) when mask marsh
publish reed_here
`;
  const { records } = await setup(true);
  const mod = compile(src, binding(records));
  const store = new GridStore(structuredClone(records), { channel: 'reed' });
  const runtime = new SurveyRuntime(mod, store, { channel: 'reed' });
  const out = runtime.compute('reed_here', [0, 0, 1, 1]);
  assert.equal(out.values[0][0], 0); // (0,0) 编码 0：确定无芦苇。
  assert.equal(out.status[0][0], 'known');
});

test('分块拼接结果与整图矩形一致且无遗漏格', async () => {
  const { mod, runtime, records } = await setup(true);
  const plan = planTiles(mod, 'edge', records.declaredBounds, records.declaredBounds,
    records.devices.pocket.capacity);
  const tiled = runtime.computeTiled(plan);
  const merged = mergeBlocks(tiled.blocks);
  assert.deepEqual(merged.rect, records.declaredBounds);
  const flat = merged.status.flat();
  assert.equal(flat.length, 18);
  assert.ok(flat.every(s => ['known', 'unknown', 'masked'].includes(s)));
});

test('相同调查版本下中间层可跨计算复用', async () => {
  const { runtime, records } = await setup(true);
  runtime.compute('edge', [0, 0, 2, 2]);
  const cacheSizeAfterFirst = runtime.intermediateCache.size;
  assert.ok(cacheSizeAfterFirst > 0);
  // 再次计算重叠区域：命中缓存，缓存条目数不应增长。
  runtime.compute('edge', [0, 0, 2, 2]);
  assert.equal(runtime.intermediateCache.size, cacheSizeAfterFirst);
});

test('夹具 requests 作为局部输出：纯左图块请求可认证，跨接缝请求保留未知', async () => {
  const { runtime, records } = await setup(false);
  const edgeReq = records.requests.find(q => q.layer === 'edge');
  const beltReq = records.requests.find(q => q.layer === 'belt');
  // 左条带 edge 只依赖 rev2 的 L 图块。
  const edgeOut = runtime.compute(edgeReq.layer, edgeReq.rect);
  assert.equal(edgeOut.certified, true);
  assert.deepEqual([...new Set(edgeOut.revisions.map(r => r.rev))], [2]);
  // belt 复合足迹越过接缝触及 R 图块（rev1），不予认证且接缝列保留未知。
  const beltOut = runtime.compute(beltReq.layer, beltReq.rect);
  assert.equal(beltOut.certified, false);
  assert.ok(beltOut.unknownCells.length > 0);
});

test('迟到图块后旧版本中间层全部失活，不会混入新调查', async () => {
  const { mod, runtime, records } = await setup(false);
  for (const step of mod.published) runtime.compute(step, records.declaredBounds);
  const oldStamp = runtime.versionStamp();
  assert.ok([...runtime.intermediateCache.keys()].every(k => k.startsWith(`${oldStamp}#`)));
  const publishedRects = Object.fromEntries(mod.published.map(n => [n, records.declaredBounds]));
  runtime.incorporateLate(records.late, publishedRects);
  const newStamp = runtime.versionStamp();
  assert.notEqual(oldStamp, newStamp);
  // 旧指纹键已清空，留存的都是新指纹。
  assert.ok([...runtime.intermediateCache.keys()].every(k => k.startsWith(`${newStamp}#`)));
  // 重算接缝格得到的是新调查值，而不是缓存的旧未知。
  const fresh = runtime.compute('edge', [3, 1, 4, 2]);
  assert.equal(fresh.status[0][0], 'known');
  assert.equal(fresh.values[0][0], 7);
});
