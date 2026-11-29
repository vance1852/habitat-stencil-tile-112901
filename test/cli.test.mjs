import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, cp, writeFile, rm, rm as rmFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
const CLI = 'src/cli.mjs';

async function run(args) {
  const { stdout, stderr } = await exec(process.execPath, [CLI, ...args]);
  if (stderr) throw new Error(stderr);
  return JSON.parse(stdout);
}

test('compile 命令输出指纹、足迹与发布步骤', async () => {
  const out = await run(['compile', 'fixtures']);
  assert.match(out.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(out.published, ['edge', 'belt']);
  assert.deepEqual(out.steps.find(s => s.name === 'belt').footprint, [-2, -1, 3, 2]);
});

test('plan 命令按 pocket 容量产出多块，desk 一块装下', async () => {
  const pocket = await run(['plan', 'fixtures', '--step', 'belt', '--device', 'pocket']);
  assert.ok(pocket.tileCount >= 2);
  assert.equal(pocket.oneLoad, false);
});

test('verify 命令证明整图与分块同口径，迟到资料后通过认证', async () => {
  const before = await run(['verify', 'fixtures']);
  assert.equal(before.edge.ok, true);
  assert.equal(before.belt.ok, true);
  assert.equal(before.edge.tiledCertified, false);
  const after = await run(['verify', 'fixtures', '--late']);
  assert.equal(after.edge.tiledCertified, true);
  assert.equal(after.belt.tiledCertified, true);
});

test('recheck 命令只复核迟到图块影响范围', async () => {
  const out = await run(['recheck', 'fixtures']);
  assert.deepEqual(out.replaced, { tile: 'R', fromRev: 1, toRev: 2 });
  const edge = out.recheck.find(r => r.step === 'edge');
  const belt = out.recheck.find(r => r.step === 'belt');
  assert.deepEqual(edge.recheckRect, [2, 0, 6, 3]);
  assert.deepEqual(belt.recheckRect, [1, 0, 6, 3]);
});

test('explain 命令给出溯源与补调查清单，--late 后转为已知', async () => {
  const before = await run(['explain', 'fixtures', '--step', 'edge', '--x', '3', '--y', '1']);
  assert.equal(before.status, 'unknown');
  assert.equal(before.needsMoreSurvey, true);
  const after = await run(['explain', 'fixtures', '--step', 'edge', '--x', '3', '--y', '1', '--late']);
  assert.equal(after.status, 'known');
  assert.equal(after.value, 7);
});

test('explain-grid 可载入另一张带坐标和缺测的格网', async () => {
  const out = await run([
    'explain-grid', 'fixtures',
    '--grid', 'examples/external-grid.json',
    '--step', 'edge', '--x', '11', '--y', '21',
  ]);
  assert.equal(out.status, 'unknown');
  assert.ok(out.sourceCells.some(c => c.x === 11 && c.y === 21));
});

test('编译错误命令以非零状态退出并打印诊断码', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wetland-cli-'));
  try {
    await cp('fixtures', dir, { recursive: true });
    // 两个 grid 尺度不同且在同一公式混用；这是纯源稿错误，与资料绑定无关。
    await writeFile(
      join(dir, 'program.txt'),
      'grid habitat at 1m\ngrid canopy at 2m\nboundary outside-masked\n' +
        'let a = count(ref reed around [-1..0, 0..0])\n' +
        'let mixed = a + count(canopy around [0..1, 0..1])\npublish mixed\n',
    );
    await rmFile(join(dir, 'manifest.json'));
    const err = await exec(process.execPath, [CLI, 'compile', dir]).catch(e => e);
    assert.ok(err.stderr.includes('scale-mismatch'), err.stderr);
    assert.notEqual(err.code, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
