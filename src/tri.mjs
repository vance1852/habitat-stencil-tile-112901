/**
 * 三值域。
 *
 * 格点可能处于三种互斥状态：
 * - 已知值：任意 JSON 值（0、1、计数结果……）。0 是"确定没有某类地表"，不是缺测。
 * - NA：未调查，没有任何把握得出结论。参与严格聚合时必须保留为 NA，禁止当成 0。
 * - MASKED：被样区掩膜排除（落在调查样区之外，或按 outside-masked 边界策略出界）。
 *   掩膜不是未知：它表示"这里不属于样区"，聚合时按缺席样本处理。
 */

export const NA = Symbol.for('grid.na');
export const MASKED = Symbol.for('grid.masked');

export function isNA(v) {
  return v === NA;
}

export function isMasked(v) {
  return v === MASKED;
}

export function isKnown(v) {
  return v !== NA && v !== MASKED;
}

/** 三值相等：未知格与任何东西都不能判定相等（返回 NA），掩膜格保持掩膜。 */
export function eq(a, b) {
  if (a === MASKED || b === MASKED) return MASKED;
  if (a === NA || b === NA) return NA;
  return a === b;
}

/**
 * 条件：if(cond, then, otherwise)
 * - cond 为 NA 时结果无法保证，保留 NA（即使两个分支同值，也不做推断）。
 * - cond 为 MASKED 时整个格点不在样区内，传播 MASKED。
 */
export function branch(cond, whenTrue, whenFalse) {
  if (cond === MASKED) return MASKED;
  if (cond === NA) return NA;
  return cond ? whenTrue : whenFalse;
}

/**
 * 严格聚合。samples 为当前格窗口内各位移格点的三值结果。
 * - 任一参与样本为 NA => 结果 NA（未调查不能被当成 0 参与计数/求和）。
 * - 全部被掩膜 => 结果 MASKED。
 * - 否则只对已知样本做聚合。
 */
export function aggregate(samples, op) {
  let sawNA = false;
  let sawKnown = false;
  let acc = op.identity !== undefined ? op.identity : undefined;
  let knownCount = 0;
  for (const s of samples) {
    if (s === MASKED) continue;
    if (s === NA) {
      sawNA = true;
      continue;
    }
    sawKnown = true;
    knownCount += 1;
    acc = op.combine(acc, s);
  }
  if (sawNA) return NA;
  if (!sawKnown) return MASKED;
  return op.finalize ? op.finalize(acc, knownCount) : acc;
}

export const ops = {
  // count 统计已知真值样本数；NA 样本使结果保留未知，MASKED 样本缺席。
  count: {
    identity: 0,
    combine: (acc, v) => acc + (v ? 1 : 0),
  },
  sum: {
    identity: 0,
    combine: (acc, v) => acc + v,
  },
  min: {
    combine: (acc, v) => (acc === undefined ? v : Math.min(acc, v)),
  },
  max: {
    combine: (acc, v) => (acc === undefined ? v : Math.max(acc, v)),
  },
  pick: {
    // 单样本窗口（shift）：原样取唯一已知样本。
    combine: (acc, v) => (acc === undefined ? v : acc),
  },};

/** 把三值结果序列化为交换用 JSON：NA -> null，MASKED -> "masked"。 */
export function toJSON(v) {
  if (v === NA) return null;
  if (v === MASKED) return 'masked';
  return v;
}

/** 交换 JSON 反序列化回三值。 */
export function fromJSON(v) {
  if (v === null) return NA;
  if (v === 'masked') return MASKED;
  return v;
}
