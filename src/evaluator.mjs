/**
 * 邻域语言评估器。
 *
 * 整图计算与分块计算共用同一个评估器和同一份编译产物，因此口径天然一致：
 * 分块只是限制输出矩形，并按编译足迹把跨界依赖实际读进来。
 *
 * 未知格无法保证结果时保留 NA：
 * - 算术/比较任一操作数为 NA => NA；
 * - 窗口聚合中任一参与样本为 NA => NA（严格聚合，不把未调查当 0）；
 * - 掩膜格与出界（outside-masked）格按缺席样本处理，不污染已知结果。
 */

import { NA, MASKED, aggregate, ops, branch, isMasked, isNA } from './tri.mjs';
import { requiredInputRect } from './geometry.mjs';

export class Evaluator {
  /**
   * @param {object} mod compile() 的产物
   * @param {import('./gridstore.mjs').GridStore} store
   * @param {object} [opts]
   * @param {string} [opts.channel] 主格网类别通道（如 reed）
   * @param {Map<string, number>} [opts.categoryCodes] 类别名 -> 编码
   */
  constructor(mod, store, opts = {}) {
    this.mod = mod;
    this.store = store;
    this.channel = opts.channel ?? 'reed';
    this.categoryCodes = opts.categoryCodes ?? new Map([[this.channel, 1]]);
    this.stepByName = new Map(mod.steps.map(s => [s.name, s]));
    // 跨会话中间层缓存：由 SurveyRuntime 注入，键含资料版本指纹。
    // 同一步骤同一格在相同调查版本下可复用；版本变化后键不再命中。
    this.layerCache = opts.layerCache ?? null;
    this.versionStampFn = opts.versionStampFn ?? (() => '');
  }

  /**
   * 评估单个输出格。
   * @param {string} stepName 发布步骤名
   * @param {number} x
   * @param {number} y
   * @param {object} [session] 一次计算会话（记忆化 + 溯源），不传则新建
   */
  evalCell(stepName, x, y, session = null) {
    const own = session ?? newSession();
    const value = this.evalStep(stepName, x, y, own);
    return {
      value,
      status: statusOf(value),
      trace: own.trace ? own.traceRoots.get(`${stepName}@${x},${y}`) ?? null : null,
      session: own,
    };
  }

  evalStep(name, x, y, session) {
    const key = `${name}@${x},${y}`;
    if (session.memo.has(key)) return session.memo.get(key);
    // 跨会话中间层：仅当来源版本指纹一致时复用，杜绝旧调查中间层混入。
    const cacheKey = this.layerCache
      ? `${this.versionStampFn()}#${key}`
      : null;
    if (cacheKey && this.layerCache.has(cacheKey)) {
      const cached = this.layerCache.get(cacheKey);
      session.memo.set(key, cached);
      return cached;
    }
    if (sessionGuardCycle(session, name, x, y)) {
      throw new Error(`公式相互依赖：${[...session.stack, name].join(' -> ')} @(${x},${y})`);
    }
    const step = this.stepByName.get(name);
    if (!step) throw new Error(`未知步骤 ${name}`);

    // 先看样区掩膜：被排除的格直接 MASKED，不做任何取样。
    if (step.mask) {
      const m = this.store.readMask(x, y);
      if (m.status === 'known' && !m.value) {
        session.memo.set(key, MASKED);
        if (cacheKey) this.layerCache.set(cacheKey, MASKED);
        if (session.trace) {
          session.traceRoots.set(key, {
            step: name,
            x,
            y,
            status: 'masked',
            reason: `mask ${step.mask}=0，格点不在样区内`,
            inputs: [],
          });
        }
        return MASKED;
      }
    }

    session.stack.push(key);
    let value;
    let exprTrace = null;
    try {
      value = this.evalExpr(step.expr, x, y, session);
      if (session.trace) exprTrace = session.pendingTraces.pop();
    } finally {
      session.stack.pop();
    }
    // 掩膜缺测 => 无法保证。
    let maskNA = false;
    if (step.mask) {
      const m = this.store.readMask(x, y);
      if (m.status === 'na') {
        value = NA;
        maskNA = true;
      }
    }
    session.memo.set(key, value);
    if (cacheKey) this.layerCache.set(cacheKey, value);
    if (session.trace) {
      session.traceRoots.set(key, {
        step: name,
        x,
        y,
        status: statusOf(value),
        value: symLabel(value),
        reason: maskNA ? `掩膜 ${step.mask} 缺测，结果保留未知` : undefined,
        inputs: exprTrace ? [exprTrace] : [],
      });
    }
    return value;
  }

  evalExpr(node, x, y, session) {
    const traceInputs = session.trace ? [] : null;
    let result;
    switch (node.kind) {
      case 'literal':
        result = node.value;
        break;
      case 'ref':
      case 'name':
        result = this.evalReference(node, x, y, session, traceInputs);
        break;
      case 'unary': {
        const v = this.evalExpr(node.expr, x, y, session);
        if (isMasked(v)) result = MASKED;
        else if (isNA(v)) result = NA;
        else result = node.op === 'neg' ? -v : v === 0 || v === false ? 1 : 0;
        if (session.trace) traceInputs.push(session.pendingTraces.pop());
        break;
      }
      case 'binary':
        result = this.evalBinary(node, x, y, session, traceInputs);
        break;
      case 'if': {
        const c = this.evalExpr(node.cond, x, y, session);
        const t = this.evalExpr(node.whenTrue, x, y, session);
        const f = this.evalExpr(node.whenFalse, x, y, session);
        result = branch(c, t, f);
        if (session.trace) {
          traceInputs.push(session.pendingTraces.pop(), session.pendingTraces.pop(), session.pendingTraces.pop());
        }
        break;
      }
      case 'window':
        result = this.evalWindow(node, x, y, session, traceInputs);
        break;
      default:
        throw new Error(`不支持的表达式节点 ${node.kind}`);
    }
    if (session.trace) {
      session.pendingTraces.push({
        kind: node.kind,
        op: node.op ?? null,
        x,
        y,
        value: symLabel(result),
        inputs: traceInputs ?? [],
      });
    }
    return result;
  }

  evalReference(node, x, y, session, traceInputs) {
    const binding = node._binding;
    if (binding?.kind === 'step') {
      const v = this.evalStep(binding.name, x, y, session);
      if (session.trace) traceInputs.push(this.traceRef(`step:${binding.name}`, x, y, v));
      return v;
    }
    // 外部格网通道（如 reed、habitat）或显式 grid 引用：走资料点读取。
    const sample = this.store.sample(x, y);
    let v = sample.value;
    if (binding?.kind === 'grid' || node.kind === 'ref') {
      // ref reed：类别存在性判定。编码命中为 1，其他已知编码为 0（确定没有）。
      if (!isNA(v) && !isMasked(v)) {
        const code = this.categoryCodes.get(node.name);
        v = code == null ? v : v === code ? 1 : 0;
      }
    }
    if (session.trace) {
      traceInputs.push({
        source: node.name,
        x,
        y,
        value: symLabel(v),
        tile: sample.tile,
        rev: sample.rev,
        out: sample.out,
        masked: sample.masked,
      });
    }
    return v;
  }

  evalBinary(node, x, y, session, traceInputs) {
    const a = this.evalExpr(node.left, x, y, session);
    const b = this.evalExpr(node.right, x, y, session);
    if (session.trace) {
      traceInputs.push(session.pendingTraces.pop(), session.pendingTraces.pop());
    }
    if (isMasked(a) || isMasked(b)) {
      // 样区外的格不参与逐点算术。
      if (isMasked(a) && isMasked(b)) return MASKED;
      return isMasked(a) ? b : a;
    }
    if (isNA(a) || isNA(b)) return NA;
    switch (node.op) {
      case '+':
        return a + b;
      case '-':
        return a - b;
      case '*':
        return a * b;
      case '/':
        return b === 0 ? NA : a / b;
      default:
        throw new Error(`不支持的运算符 ${node.op}`);
    }
  }

  evalWindow(node, x, y, session, traceInputs) {
    const [dx0, dx1] = node.window.dx;
    const [dy0, dy1] = node.window.dy;
    const samples = [];
    for (let dy = dy0; dy <= dy1; dy += 1) {
      for (let dx = dx0; dx <= dx1; dx += 1) {
        const v = this.evalExpr(node.expr, x + dx, y + dy, session);
        samples.push(v);
        if (session.trace) {
          traceInputs.push({
            dx,
            dy,
            x: x + dx,
            y: y + dy,
            value: symLabel(v),
            detail: session.pendingTraces.pop(),
          });
        }
      }
    }
    const op = ops[node.op];
    if (!op) throw new Error(`不支持的聚合 ${node.op}`);
    return aggregate(samples, op);
  }

  traceRef(label, x, y, v) {
    return { source: label, x, y, value: symLabel(v) };
  }

  /** 计算某输出矩形所需的实际输入矩形（供切片器使用）。 */
  requiredRect(stepName, outputRect) {
    const step = this.stepByName.get(stepName);
    return requiredInputRect(outputRect, step.footprint);
  }
}

function newSession() {
  return { memo: new Map(), stack: [], trace: false, traceRoots: new Map(), pendingTraces: [] };
}

export function tracingSession() {
  const s = newSession();
  s.trace = true;
  return s;
}

function sessionGuardCycle(session, name, x, y) {
  return session.stack.includes(`${name}@${x},${y}`);
}

function statusOf(v) {
  if (isNA(v)) return 'unknown';
  if (isMasked(v)) return 'masked';
  return 'known';
}

function symLabel(v) {
  if (v === NA) return null;
  if (v === MASKED) return 'masked';
  return v;
}
