/**
 * 编译器：AST -> 可反复执行的编译产物（module）。
 *
 * 编译期负责：
 * 1. 名称解析与拓扑排序，定位相互依赖（环）的公式位置；
 * 2. 复合邻域足迹：两次邻域运算的取样范围按闵可夫斯基和越过单块边界；
 * 3. 尺度一致性检查，指出引用不同尺度格网的公式位置；
 * 4. 边界处理检查：带位移却未声明边界策略的公式位置；
 * 5. 输出区依赖：依赖哪些实际区域、哪些调查版本，以及未调查/出界片段；
 * 6. 源稿指纹，保证整图与分块使用同一套编译口径。
 */

import { createHash } from 'node:crypto';
import { parse } from './parser.mjs';
import {
  ZERO_FOOTPRINT,
  composeFootprint,
  unionRect,
  requiredInputRect,
  classifyAgainstBounds,
  influenceRect,
  pointInRect,
} from './geometry.mjs';
import { INTERIOR, UNSURVEYED } from './geometry.mjs';

export class CompileError extends Error {
  constructor(diagnostics) {
    super(diagnostics.map(d => d.message).join('\n'));
    this.name = 'CompileError';
    this.diagnostics = diagnostics;
  }
}

function locText(loc) {
  return loc ? `（${loc.line}:${loc.column}）` : '';
}

function walkExpr(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  switch (node.kind) {
    case 'window':
      walkExpr(node.expr, fn);
      break;
    case 'binary':
      walkExpr(node.left, fn);
      walkExpr(node.right, fn);
      break;
    case 'unary':
      walkExpr(node.expr, fn);
      break;
    case 'if':
      walkExpr(node.cond, fn);
      walkExpr(node.whenTrue, fn);
      walkExpr(node.whenFalse, fn);
      break;
    default:
  }
}

function referencesOf(node) {
  const refs = [];
  walkExpr(node, n => {
    if (n.kind === 'ref' || n.kind === 'name') refs.push(n);
  });
  return refs;
}

/**
 * @param {string|Buffer} source 源声明文本
 * @param {object} [binding] 资料绑定信息（可在编译后再补）：
 *        { grids: {name: {scale, rect}}, masks: {name: {scale}}, boundaryPolicy, tiles }
 */
export function compile(source, binding = null) {
  const sourceText = Buffer.isBuffer(source) ? source.toString('utf8') : source;
  const ast = parse(sourceText);
  const diagnostics = [];
  const fingerprint = createHash('sha256').update(sourceText).digest('hex');

  const grids = new Map(); // name -> {scale, loc}
  const maskDecls = new Map(); // name -> {scale, loc}
  const steps = new Map(); // name -> {stmt, expr}
  const published = [];
  let declaredBoundary = null;
  let boundaryLoc = null;
  let mainGrid = null;

  for (const stmt of ast.statements) {
    if (stmt.kind === 'grid') {
      if (grids.has(stmt.name)) {
        diagnostics.push({
          level: 'error',
          code: 'duplicate-grid',
          message: `格网 ${stmt.name} 重复声明${locText(stmt.loc)}`,
          loc: stmt.loc,
        });
      }
      grids.set(stmt.name, { scale: stmt.scale.value, loc: stmt.loc });
      mainGrid ??= stmt.name;
    } else if (stmt.kind === 'maskDecl') {
      maskDecls.set(stmt.name, { scale: stmt.scale.value, loc: stmt.loc });
    } else if (stmt.kind === 'boundary') {
      declaredBoundary = stmt.policy;
      boundaryLoc = stmt.loc;
    } else if (stmt.kind === 'let') {
      if (steps.has(stmt.name)) {
        diagnostics.push({
          level: 'error',
          code: 'duplicate-step',
          message: `步骤 ${stmt.name} 重复定义${locText(stmt.loc)}`,
          loc: stmt.loc,
        });
      }
      steps.set(stmt.name, { stmt, expr: stmt.expr });
    } else if (stmt.kind === 'publish') {
      for (const name of stmt.names) published.push({ name, loc: stmt.loc });
    }
  }

  // 资料侧绑定：records 中的 boundaryPolicy、tiles、mask。
  const boundGrids = new Map();
  const boundMasks = new Map();
  let dataBoundary = null;
  if (binding) {
    dataBoundary = binding.boundaryPolicy ?? null;
    for (const [name, info] of Object.entries(binding.grids ?? {})) {
      boundGrids.set(name, info);
    }
    for (const [name, info] of Object.entries(binding.masks ?? {})) {
      boundMasks.set(name, info);
    }
  }
  const boundaryPolicy = declaredBoundary ?? dataBoundary;

  function resolveScale(refNode) {
    const name = refNode.name;
    if (steps.has(name)) return steps.get(name).stmt._scale ?? null;
    if (grids.has(name)) return grids.get(name).scale;
    if (boundGrids.has(name)) return boundGrids.get(name).scale ?? null;
    return null; // 未绑定外部通道，尺度由资料载入时兜底
  }

  // 先拓扑排序并检测相互依赖（环），并给每个步骤表达式复合足迹。
  const order = [];
  const state = new Map(); // name -> visiting | done
  function visitStep(name, stack) {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') {
      const cycle = [...stack.slice(stack.indexOf(name)), name];
      const loc = steps.get(name).stmt.loc;
      diagnostics.push({
        level: 'error',
        code: 'cyclic-formula',
        message: `公式相互依赖，存在环：${cycle.join(' -> ')}${locText(loc)}`,
        loc,
      });
      return;
    }
    state.set(name, 'visiting');
    const { stmt } = steps.get(name);
    for (const ref of referencesOf(stmt.expr)) {
      if (steps.has(ref.name)) visitStep(ref.name, [...stack, name]);
    }
    state.set(name, 'done');
    order.push(name);
  }
  for (const name of steps.keys()) visitStep(name, []);

  // 逐步骤语义检查与足迹复合。
  for (const name of order) {
    const { stmt } = steps.get(name);
    const stepScales = new Set();

    function check(node) {
      switch (node.kind) {
        case 'literal':
          node._fp = ZERO_FOOTPRINT;
          return null;
        case 'ref':
        case 'name': {
          const refName = node.name;
          if (steps.has(refName)) {
            node._binding = { kind: 'step', name: refName };
            // 引用上一步结果 = 继承上一步的完整取样足迹，
            // 这样本层窗口再叠加时才能把跨块影响传递下去。
            node._fp = steps.get(refName).stmt._fp ?? ZERO_FOOTPRINT;
            const s = steps.get(refName).stmt;
            if (s._scale != null) stepScales.add(s._scale);
          } else if (grids.has(refName)) {
            node._binding = { kind: 'grid', name: refName };
            node._fp = ZERO_FOOTPRINT;
            stepScales.add(grids.get(refName).scale);
          } else if (boundGrids.has(refName)) {
            node._binding = { kind: 'grid', name: refName };
            node._fp = ZERO_FOOTPRINT;
            const sc = boundGrids.get(refName).scale;
            if (sc != null) stepScales.add(sc);
          } else if (maskDecls.has(refName) || boundMasks.has(refName)) {
            node._binding = { kind: 'mask', name: refName };
            node._fp = ZERO_FOOTPRINT;
            const sc = maskDecls.get(refName)?.scale ?? boundMasks.get(refName)?.scale;
            if (sc != null) stepScales.add(sc);
          } else {
            // 未绑定通道（如 reed、marsh）：默认归属主格网尺度，
            // 资料载入时若发现实际尺度不同会再次核对。
            node._binding = { kind: 'external', name: refName };
            node._fp = ZERO_FOOTPRINT;
            const mainScale = grids.get(mainGrid)?.scale;
            if (mainScale != null) stepScales.add(mainScale);
          }
          return node._binding;
        }
        case 'unary':
          check(node.expr);
          node._fp = node.expr._fp;
          return null;
        case 'binary': {
          check(node.left);
          check(node.right);
          node._fp = unionFootprints([node.left._fp, node.right._fp]);
          collectScales(node.left, stepScales);
          collectScales(node.right, stepScales);
          return null;
        }
        case 'if': {
          check(node.cond);
          check(node.whenTrue);
          check(node.whenFalse);
          node._fp = unionFootprints([
            node.cond._fp,
            node.whenTrue._fp,
            node.whenFalse._fp,
          ]);
          collectScales(node.cond, stepScales);
          collectScales(node.whenTrue, stepScales);
          collectScales(node.whenFalse, stepScales);
          return null;
        }
        case 'window': {
          check(node.expr);
          // 关键复合：内层取样包络先于本层窗口发生。
          // 输出格 c 经本层窗口到 s=c+w1，再经内层足迹到 s+w2，
          // 总偏移 w1+w2，即 composeFootprint(本层窗口, 内层足迹)。
          node._fp = composeFootprint(node.window.footprint, node.expr._fp);
          collectScales(node.expr, stepScales);
          const hasDisplacement =
            node.window.dx[0] !== 0 ||
            node.window.dx[1] !== 0 ||
            node.window.dy[0] !== 0 ||
            node.window.dy[1] !== 0;
          if (hasDisplacement && !boundaryPolicy) {
            diagnostics.push({
              level: 'error',
              code: 'undefined-boundary',
              message:
                `步骤 ${name} 的邻域窗口 [${node.window.dx[0]}..${node.window.dx[1]}, ` +
                `${node.window.dy[0]}..${node.window.dy[1]}] 会越过格点取样，但既未在源稿声明 ` +
                `boundary 策略，资料也未提供 boundaryPolicy${locText(node.loc)}`,
              loc: node.loc,
            });
          }
          return null;
        }
        default:
          node._fp = ZERO_FOOTPRINT;
          return null;
      }
    }

    function collectScales(node, acc) {
      walkExpr(node, n => {
        const b = n._binding;
        if (!b) return;
        if (b.kind === 'step') {
          const s = steps.get(b.name).stmt;
          if (s._scale != null) acc.add(s._scale);
        } else if (b.kind === 'grid' && grids.has(b.name)) {
          acc.add(grids.get(b.name).scale);
        } else if (b.kind === 'grid' && boundGrids.has(b.name)) {
          const sc = boundGrids.get(b.name).scale;
          if (sc != null) acc.add(sc);
        } else if (b.kind === 'mask') {
          const sc = maskDecls.get(b.name)?.scale ?? boundMasks.get(b.name)?.scale;
          if (sc != null) acc.add(sc);
        }
      });
    }

    check(stmt.expr);
    stmt._fp = stmt.expr._fp;

    // 尺度一致性：同一公式引用了不同尺度的格网/掩膜。
    if (stepScales.size > 1) {
      diagnostics.push({
        level: 'error',
        code: 'scale-mismatch',
        message: `步骤 ${name} 同时引用不同尺度的资料：${[...stepScales].join('、')}${locText(stmt.loc)}`,
        loc: stmt.loc,
      });
    }
    stmt._scale = stepScales.size === 1 ? [...stepScales][0] : grids.get(mainGrid)?.scale ?? null;

    // 掩膜检查。
    if (stmt.mask) {
      const maskName = stmt.mask;
      if (!maskDecls.has(maskName) && !boundMasks.has(maskName)) {
        diagnostics.push({
          level: 'warning',
          code: 'unbound-mask',
          message: `步骤 ${name} 引用的掩膜 ${maskName} 未在源稿或资料中声明，载入资料时必须补绑定${locText(stmt.loc)}`,
          loc: stmt.loc,
        });
      }
    }
  }

  // publish 检查。
  for (const { name, loc } of published) {
    if (!steps.has(name)) {
      diagnostics.push({
        level: 'error',
        code: 'undefined-publish',
        message: `publish 引用了未定义的步骤 ${name}${locText(loc)}`,
        loc,
      });
    }
  }

  // 主格网通道（如 ref reed）在无显式 grid 声明时按主格网尺度兜底。
  for (const name of order) {
    const stmt = steps.get(name).stmt;
    if (stmt._scale == null) stmt._scale = grids.get(mainGrid)?.scale ?? null;
  }

  const hasErrors = diagnostics.some(d => d.level === 'error');
  if (hasErrors) throw new CompileError(diagnostics);

  const module = {
    version: 1,
    fingerprint,
    sourceHash: fingerprint,
    mainGrid,
    boundaryPolicy,
    boundaryDeclaredInSource: declaredBoundary != null,
    boundaryLoc,
    steps: order.map(name => {
      const { stmt } = steps.get(name);
      return {
        name,
        expr: stmt.expr,
        mask: stmt.mask,
        scale: stmt._scale,
        footprint: stmt._fp,
        loc: stmt.loc,
      };
    }),
    stepNames: order,
    published: published.map(p => p.name),
    grids: [...grids.entries()].map(([name, info]) => ({ name, scale: info.scale })),
    diagnostics,
  };

  module.dependenciesFor = function (outputRect, records = null) {
    return dependenciesFor(module, outputRect, records);
  };
  module.influenceOf = function (changedRect, stepName) {
    const step = module.steps.find(s => s.name === stepName);
    if (!step) throw new Error(`未知步骤 ${stepName}`);
    return influenceRect(changedRect, step.footprint);
  };
  module.recheckTargets = function (changedRect) {
    return recheckTargets(module, changedRect);
  };
  return module;
}

function unionFootprints(fps) {
  // 足迹均为轴对齐包络，包络的并仍取外包矩形。
  let box = null;
  for (const fp of fps) {
    box = box === null ? [...fp.box] : unionRect(box, fp.box);
  }
  return { box: box ?? [...ZERO_FOOTPRINT.box] };
}

/**
 * 输出区依赖报告：实际区域、调查版本、未调查/出界片段。
 * records 可为空：此时只给几何依赖，不给版本结论。
 */
export function dependenciesFor(module, outputRect, records = null) {
  const bounds = records?.declaredBounds ?? null;
  const tiles = records?.tiles ?? [];
  const report = {
    outputRect: [...outputRect],
    boundaryPolicy: module.boundaryPolicy,
    steps: [],
  };
  for (const step of module.steps) {
    const req = requiredInputRect(outputRect, step.footprint);
    const entry = {
      step: step.name,
      footprint: step.footprint,
      requiredRect: req,
      pieces: [],
      tileVersions: [],
      missing: [],
    };
    if (!bounds) {
      entry.pieces.push({ rect: req, kind: INTERIOR });
    } else {
      for (const piece of classifyAgainstBounds(req, bounds)) {
        entry.pieces.push(piece);
      }
      // 界内部分与图块覆盖核对。
      const inside = req[0] < bounds[2] &&
        req[1] < bounds[3] &&
        req[2] > bounds[0] &&
        req[3] > bounds[1]
        ? [
            Math.max(req[0], bounds[0]),
            Math.max(req[1], bounds[1]),
            Math.min(req[2], bounds[2]),
            Math.min(req[3], bounds[3]),
          ]
        : null;
      if (inside) {
        for (const tile of tiles) {
          if (
            inside[0] < tile.rect[2] &&
            tile.rect[0] < inside[2] &&
            inside[1] < tile.rect[3] &&
            tile.rect[1] < inside[3]
          ) {
            entry.tileVersions.push({ tile: tile.id, rev: tile.rev, rect: [...tile.rect] });
          }
        }
        // 未被任何图块覆盖的界内格点（逐格缺测由运行时 NA 处理）。
        const covered = tiles.map(t => t.rect);
        const gaps = findGaps(inside, covered, bounds);
        for (const gap of gaps) entry.missing.push({ rect: gap, kind: UNSURVEYED });
      }
    }
    // 版本一致性结论。
    const revs = new Set(entry.tileVersions.map(t => t.rev));
    entry.consistentRevision = revs.size <= 1 ? (revs.values().next().value ?? null) : false;
    report.steps.push(entry);
  }
  return report;
}

/** 找出 inside 中未被 covered 矩形覆盖的条带（简单逐格扫描，资料规模小）。 */
function findGaps(inside, covered, bounds) {
  const gaps = [];
  for (let y = inside[1]; y < inside[3]; y += 1) {
    for (let x = inside[0]; x < inside[2]; x += 1) {
      const isCovered = covered.some(r => pointInRect(x, y, r));
      if (!isCovered) gaps.push([x, y, x + 1, y + 1]);
    }
  }
  return mergeCells(gaps);
}

function mergeCells(cells) {
  if (cells.length === 0) return [];
  const merged = [];
  let cur = [...cells[0]];
  for (let i = 1; i < cells.length; i += 1) {
    const r = cells[i];
    if (r[1] === cur[1] && r[3] === cur[3] && r[0] === cur[2]) {
      cur[2] = r[2];
    } else {
      merged.push(cur);
      cur = [...r];
    }
  }
  merged.push(cur);
  return merged;
}

/**
 * 迟到图块影响复核：changedRect 是更新图块的矩形，
 * 返回每个发布步骤需要重新核定的输出格矩形（可能为空）。
 */
export function recheckTargets(module, changedRect) {
  const targets = [];
  for (const step of module.steps) {
    const rect = influenceRect(changedRect, step.footprint);
    targets.push({ step: step.name, recheckRect: rect, footprint: step.footprint });
  }
  return targets;
}
