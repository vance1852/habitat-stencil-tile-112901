/**
 * 计算运行时。
 *
 * 核心纪律：
 * 1. 整图与分块走同一个 Evaluator、同一份 compile() 产物，输出逐格可比；
 * 2. 手持终端按容量切片，跨界依赖（含两次邻域复合后的足迹）整体读入，
 *    绝不在接缝处把缺失格当 0 —— 读不到就出 NA，不会伪造"空带"；
 * 3. 每份结果按实际取样到的图块 rev 认证：同一输出格混入多个调查版本 => 不予认证；
 * 4. 中间层缓存按"步骤+格+来源版本指纹"建键，迟到图块使旧版本中间层自动失效，
 *    不会把相邻图块算出的旧中间层混进新调查；
 * 5. 迟到图块到达后，只复核编译足迹影响范围内的输出格。
 */

import { Evaluator, tracingSession } from './evaluator.mjs';
import { sliceByCapacity, requiredInputRect, influenceRect, intersection, area, rectsEqual } from './geometry.mjs';
import { NA, MASKED, toJSON } from './tri.mjs';

/**
 * 切片计划：为每个请求/步骤生成不超过 capacity 的中心区条带。
 * 返回 { step, tiles: [{ center, required, occupied }] }
 */
export function planTiles(mod, stepName, outputRect, bounds, capacity) {
  const step = mod.steps.find(s => s.name === stepName);
  if (!step) throw new Error(`未知步骤 ${stepName}`);
  const pieces = sliceByCapacity(outputRect, step.footprint, bounds, capacity);
  return {
    step: stepName,
    footprint: step.footprint,
    capacity,
    tiles: pieces.map(p => ({
      center: p.center,
      required: p.req,
      occupied: p.occupied,
    })),
  };
}

/** 设备容量可行性：整幅需求是否超过设备容量（desk 场景的判断依据）。 */
export function fitsInOneLoad(mod, stepName, outputRect, bounds, capacity) {
  const step = mod.steps.find(s => s.name === stepName);
  const req = requiredInputRect(outputRect, step.footprint);
  const clipped = intersection(req, bounds);
  return area(clipped) <= capacity && area(outputRect) <= capacity;
}

function makeBlankGrid(rect, fill) {
  const w = rect[2] - rect[0];
  const h = rect[3] - rect[1];
  return Array.from({ length: h }, () => Array.from({ length: w }, () => fill));
}

/**
 * 一次计算会话。store 可变（applyLate），但缓存键含版本指纹，
 * store 变化后旧键自然不再命中。
 */
export class SurveyRuntime {
  constructor(mod, store, opts = {}) {
    this.mod = mod;
    this.store = store;
    // 中间层缓存跨多次 compute 复用，但键含版本指纹，资料更新后旧键自动失活。
    this.intermediateCache = opts.intermediateCache ?? new Map();
    this.evaluator = new Evaluator(mod, store, {
      channel: opts.channel ?? 'reed',
      layerCache: this.intermediateCache,
      versionStampFn: () => this.versionStamp(),
    });
    this.channel = opts.channel ?? 'reed';
  }

  /** 当前资料库状态的版本指纹：每个图块 id -> rev。 */
  versionStamp() {
    return this.store.tiles
      .map(t => `${t.id}@${t.rev}`)
      .sort()
      .join('|');
  }

  /**
   * 在输出矩形上计算一个发布步骤。
   * @returns {object} { step, rect, values, status, certified, revisions, unknownCells, maskedCells }
   */
  compute(stepName, outputRect, opts = {}) {
    const step = this.mod.steps.find(s => s.name === stepName);
    if (!step) throw new Error(`未知步骤 ${stepName}`);
    const session = opts.trace ? tracingSession() : undefined;
    const values = makeBlankGrid(outputRect, NA);
    const status = makeBlankGrid(outputRect, 'unknown');
    const touchedRevisions = new Map(); // tile id -> rev
    const unknownCells = [];
    const maskedCells = [];

    for (let y = outputRect[1]; y < outputRect[3]; y += 1) {
      for (let x = outputRect[0]; x < outputRect[2]; x += 1) {
        const stampBefore = this.versionStamp();
        const out = this.evaluator.evalCell(stepName, x, y, session);
        const stampAfter = this.versionStamp();
        if (stampBefore !== stampAfter) {
          throw new Error('计算过程中资料版本发生变化，拒绝出具结果');
        }
        const ix = x - outputRect[0];
        const iy = y - outputRect[1];
        values[iy][ix] = out.value;
        status[iy][ix] = out.status;
        if (out.status === 'unknown') unknownCells.push([x, y]);
        if (out.status === 'masked') maskedCells.push([x, y]);
        this.collectRevisions(step, x, y, touchedRevisions);
      }
    }

    // 版本认证：该输出矩形的依赖足迹内，所有被取样图块必须同 rev。
    const cert = this.certify(step, outputRect, touchedRevisions);
    return {
      step: stepName,
      rect: [...outputRect],
      sourceHash: this.mod.sourceHash,
      values,
      status,
      certified: cert.certified,
      certification: cert,
      revisions: [...touchedRevisions.entries()].map(([tile, rev]) => ({ tile, rev })),
      unknownCells,
      maskedCells,
      traceRoots: session?.traceRoots ?? null,
      toJSON() {
        return {
          step: this.step,
          rect: this.rect,
          sourceHash: this.sourceHash,
          certified: this.certified,
          certification: this.certification,
          revisions: this.revisions,
          values: this.values.map(row => row.map(toJSON)),
          status: this.status,
          unknownCells: this.unknownCells,
          maskedCells: this.maskedCells,
        };
      },
    };
  }

  /** 收集输出格足迹内实际覆盖的图块版本。 */
  collectRevisions(step, x, y, acc) {
    const req = requiredInputRect([x, y, x + 1, y + 1], step.footprint);
    for (const tile of this.store.tiles) {
      if (
        req[0] < tile.rect[2] &&
        tile.rect[0] < req[2] &&
        req[1] < tile.rect[3] &&
        tile.rect[1] < req[3]
      ) {
        const prior = acc.get(tile.id);
        if (prior != null && typeof prior === 'number' && prior !== tile.rev) {
          acc.set(tile.id, `conflict:${prior}/${tile.rev}`);
        } else if (prior == null) {
          acc.set(tile.id, tile.rev);
        }
      }
    }
  }

  certify(step, outputRect, touchedRevisions) {
    const req = requiredInputRect(outputRect, step.footprint);
    const covering = this.store.revisionsCovering(req);
    const revs = new Set(covering.map(c => c.rev));
    const conflicts = [...touchedRevisions.entries()].filter(([, rev]) =>
      typeof rev === 'string' && rev.startsWith('conflict:'),
    );
    const certified = revs.size === 1 && conflicts.length === 0;
    return {
      certified,
      reason: certified
        ? `依赖范围内图块同为 rev ${[...revs][0]}`
        : `依赖范围内存在多个调查版本 ${[...revs].join(',')}，结果仅供参考、不予认证`,
      requiredRect: req,
      coveringTiles: covering,
    };
  }

  /**
   * 分块执行：按切片计划逐块计算并拼接。
   * 每个中心区独立取样、独立认证；未认证块保留但标注，绝不跨块借旧中间层。
   */
  computeTiled(plan) {
    const blocks = [];
    for (const piece of plan.tiles) {
      const result = this.compute(plan.step, piece.center);
      blocks.push({ ...piece, result });
    }
    return {
      step: plan.step,
      footprint: plan.footprint,
      capacity: plan.capacity,
      blocks,
      allCertified: blocks.every(b => b.result.certified),
      merge() {
        return mergeBlocks(blocks);
      },
    };
  }

  /**
   * 迟到图块增量处理：
   * 1. applyLate 替换资料；旧版本指纹下的中间层缓存全部不再命中；
   * 2. 按编译足迹反推每个发布步骤的复核矩形；
   * 3. 只重新核定这些矩形内的输出。
   */
  incorporateLate(late, publishedRects) {
    const previous = this.store.applyLate(late);
    const stamp = this.versionStamp();
    // 双保险：显式清掉所有旧版本指纹下的中间层，
    // 即使键结构变化也不会把相邻图块算出的旧中间层混进新调查。
    for (const key of [...this.intermediateCache.keys()]) {
      if (!key.startsWith(`${stamp}#`)) this.intermediateCache.delete(key);
    }
    const recheck = [];
    for (const step of this.mod.steps) {
      const rect = influenceRect(late.rect, step.footprint);
      const clipped = intersection(rect, this.store.bounds);
      if (!clipped) continue;
      const target = publishedRects[step.name];
      const scope = target ? intersection(clipped, target) : clipped;
      if (!scope || area(scope) === 0) continue;
      const result = this.compute(step.name, scope);
      recheck.push({
        step: step.name,
        recheckRect: scope,
        influenceRect: rect,
        result,
      });
    }
    return {
      replaced: { tile: late.id, fromRev: previous.rev, toRev: late.rev },
      versionStamp: stamp,
      recheck,
    };
  }

  /** 逐格溯源：一条边缘判定来自哪几格、哪些图块版本、为何仍是未知。 */
  explain(stepName, x, y) {
    const result = this.compute(stepName, [x, y, x + 1, y + 1], { trace: true });
    const trace = result.traceRoots?.get(`${stepName}@${x},${y}`) ?? null;
    const leaves = [];
    if (trace) collectLeaves(trace, leaves);
    const missing = leaves.filter(l => l.value === null || l.out === true);
    return {
      step: stepName,
      x,
      y,
      value: result.values[0][0] === NA ? null : result.values[0][0] === MASKED ? 'masked' : result.values[0][0],
      status: result.status[0][0],
      certified: result.certified,
      certification: result.certification,
      trace,
      sourceCells: leaves,
      missingInvestigation: missing,
      needsMoreSurvey: missing.length > 0,
    };
  }
}

function collectLeaves(node, acc) {
  if (!node) return;
  if (node.source) {
    acc.push({
      source: node.source,
      x: node.x,
      y: node.y,
      value: node.value,
      tile: node.tile ?? null,
      rev: node.rev ?? null,
      out: node.out ?? false,
      masked: node.masked ?? false,
    });
    return;
  }
  // 窗口条目把内层表达式树放在 detail 里。
  if (node.detail) collectLeaves(node.detail, acc);
  for (const child of node.inputs ?? []) collectLeaves(child, acc);
}

/** 把多个中心区结果拼成整幅输出网格（用于与整图计算逐格比对）。 */
export function mergeBlocks(blocks) {
  const rects = blocks.map(b => b.center);
  const x0 = Math.min(...rects.map(r => r[0]));
  const y0 = Math.min(...rects.map(r => r[1]));
  const x1 = Math.max(...rects.map(r => r[2]));
  const y1 = Math.max(...rects.map(r => r[3]));
  const merged = makeBlankGrid([x0, y0, x1, y1], NA);
  const status = makeBlankGrid([x0, y0, x1, y1], 'unknown');
  for (const b of blocks) {
    for (let y = b.center[1]; y < b.center[3]; y += 1) {
      for (let x = b.center[0]; x < b.center[2]; x += 1) {
        merged[y - y0][x - x0] = b.result.values[y - b.center[1]][x - b.center[0]];
        status[y - y0][x - x0] = b.result.status[y - b.center[1]][x - b.center[0]];
      }
    }
  }
  return { rect: [x0, y0, x1, y1], values: merged, status };
}

/** 整图 vs 分块口径核对：逐格值与状态必须完全一致。 */
export function assertSameCaliber(whole, tiled) {
  const a = whole;
  const b = tiled.merge ? tiled.merge() : tiled;
  if (!rectsEqual(a.rect, b.rect)) {
    return { ok: false, reason: `输出矩形不一致 ${a.rect} vs ${b.rect}` };
  }
  const diffs = [];
  for (let y = 0; y < a.values.length; y += 1) {
    for (let x = 0; x < a.values[y].length; x += 1) {
      const va = a.values[y][x];
      const vb = b.values[y][x];
      const sa = a.status?.[y]?.[x];
      const sb = b.status?.[y]?.[x];
      // Symbol（NA/MASKED）按身份比较，已知值按结构相等比较。
      const sameValue = va === vb || (typeof va !== 'symbol' && typeof vb !== 'symbol' && va === vb);
      if (!sameValue || sa !== sb) {
        diffs.push({
          x: a.rect[0] + x,
          y: a.rect[1] + y,
          whole: toJSON(va),
          tiled: toJSON(vb),
        });
      }
    }
  }
  return { ok: diffs.length === 0, diffs: diffs.slice(0, 20), diffCount: diffs.length };
}
