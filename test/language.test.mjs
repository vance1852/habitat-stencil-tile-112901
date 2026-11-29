import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.mjs';
import { compile } from '../src/compiler.mjs';
import { GridStore } from '../src/gridstore.mjs';
import { SurveyRuntime } from '../src/runtime.mjs';
import { NA, MASKED } from '../src/tri.mjs';

test('解析窗口负下标、注释与多行声明', () => {
  const ast = parse(`# 头部注释
grid habitat at 1m
boundary outside-masked
let edge = count(ref reed around [-1..1, -1..1]) when mask marsh
publish edge
`);
  assert.equal(ast.statements.length, 4);
  const letStmt = ast.statements.find(s => s.kind === 'let');
  assert.equal(letStmt.expr.kind, 'window');
  assert.deepEqual(letStmt.expr.window.dx, [-1, 1]);
  assert.equal(letStmt.mask, 'marsh');
});

test('位移语法糖 shift 展开为单格 pick 窗口', () => {
  const mod = compile(`grid habitat at 1m
boundary clamp
let east = shift(ref reed, 1, 0)
publish east
`, {});
  const step = mod.steps[0];
  assert.equal(step.expr.kind, 'window');
  assert.equal(step.expr.op, 'pick');
  assert.deepEqual(step.footprint.box, [1, 0, 2, 1]);
});

test('if 与算术表达式可编译并按三值语义求值', () => {
  const src = `grid habitat at 1m
boundary outside-masked
let doubled = ref reed + ref reed
let guarded = if(ref reed, doubled, 0)
publish guarded
`;
  const mod = compile(src, { boundaryPolicy: 'outside-masked', grids: { habitat: { scale: 1 } } });
  const records = {
    declaredBounds: [0, 0, 2, 1],
    boundaryPolicy: 'outside-masked',
    mask: [[1, 1]],
    tiles: [{ id: 'A', rect: [0, 0, 2, 1], rev: 1, grid: [[1, null]] }],
  };
  const runtime = new SurveyRuntime(mod, new GridStore(records, { channel: 'reed' }), { channel: 'reed' });
  const out = runtime.compute('guarded', [0, 0, 2, 1]);
  assert.equal(out.values[0][0], 2); // 1+1=2，条件为真。
  assert.equal(out.values[0][1], NA); // 缺测格保留未知，不会落到 else 的 0。
});

test('clamp 边界策略把出界读取夹到边界格', () => {
  const src = `grid habitat at 1m
boundary clamp
let east = shift(ref reed, 1, 0)
publish east
`;
  const mod = compile(src, {});
  const records = {
    declaredBounds: [0, 0, 2, 1],
    boundaryPolicy: 'clamp',
    mask: [[1, 1]],
    tiles: [{ id: 'A', rect: [0, 0, 2, 1], rev: 1, grid: [[1, 0]] }],
  };
  const runtime = new SurveyRuntime(mod, new GridStore(records, { channel: 'reed' }), { channel: 'reed' });
  const out = runtime.compute('east', [0, 0, 2, 1]);
  // (1,0) 东侧出界，夹回 (1,0)=0。
  assert.equal(out.values[0][1], 0);
  assert.equal(out.status[0][1], 'known');
});

test('unknown 边界策略下出界读取保留未知', () => {
  const src = `grid habitat at 1m
boundary unknown
let east = shift(ref reed, 1, 0)
publish east
`;
  const mod = compile(src, {});
  const records = {
    declaredBounds: [0, 0, 2, 1],
    boundaryPolicy: 'unknown',
    mask: [[1, 1]],
    tiles: [{ id: 'A', rect: [0, 0, 2, 1], rev: 1, grid: [[1, 0]] }],
  };
  const runtime = new SurveyRuntime(mod, new GridStore(records, { channel: 'reed' }), { channel: 'reed' });
  const out = runtime.compute('east', [0, 0, 2, 1]);
  assert.equal(out.values[0][1], NA);
  assert.equal(out.status[0][1], 'unknown');
});

test('语法错误带行列位置', () => {
  assert.throws(
    () => parse('grid habitat at 1m\nlet x = count(\n'),
    err => err.location && err.location.line >= 2,
  );
});

test('publish 未定义步骤时报错并定位', () => {
  assert.throws(
    () => compile('grid habitat at 1m\nboundary outside-masked\npublish ghost\n', {}),
    err => err.diagnostics.some(d => d.code === 'undefined-publish'),
  );
});

test('MASKED 与 NA 是稳定的符号单例', () => {
  assert.equal(MASKED, Symbol.for('grid.masked'));
  assert.equal(NA, Symbol.for('grid.na'));
});
