/**
 * 矩形与邻域几何。
 * 约定：原点在左上角，矩形一律左闭右开 [x0, y0, x1, y1)，单位为格。
 */

export const INTERIOR = 'interior'; // 依赖落在真实地图边界以内
export const OUT_OF_MAP = 'out-of-map'; // 依赖越过真实地图边界
export const UNSURVEYED = 'unsurveyed'; // 界内但当前调查未覆盖（含缺测格）

export function width(r) {
  return r[2] - r[0];
}
export function height(r) {
  return r[3] - r[1];
}
export function area(r) {
  return width(r) * height(r);
}
export function pointInRect(x, y, r) {
  return x >= r[0] && y >= r[1] && x < r[2] && y < r[3];
}
export function intersects(a, b) {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}
export function intersection(a, b) {
  if (!intersects(a, b)) return null;
  return [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
}
export function unionRect(a, b) {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}
/** 矩形平移。 */
export function translate(r, dx, dy) {
  return [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy];
}
/** 按偏移包络扩张（dx 可为负）。 */
export function inflate(r, dx0, dy0, dx1, dy1) {
  return [r[0] + dx0, r[1] + dy0, r[2] + dx1, r[3] + dy1];
}
export function containsRect(outer, inner) {
  return (
    inner[0] >= outer[0] &&
    inner[1] >= outer[1] &&
    inner[2] <= outer[2] &&
    inner[3] <= outer[3]
  );
}
export function rectsEqual(a, b) {
  return (
    a !== null &&
    b !== null &&
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3]
  );
}

/**
 * 足迹：某一步读取输入时，相对于输出格的偏移包络。
 * box 为左闭右开 [minDx, minDy, maxDx+1, maxDy+1)。
 * 窗口 [a..b]（含端点）对应的偏移包络是 [a, b+1)。
 */
export function footprintFromWindow(dx0, dy0, dx1, dy1) {
  return { box: [dx0, dy0, dx1 + 1, dy1 + 1] };
}
export const ZERO_FOOTPRINT = { box: [0, 0, 1, 1] };

/**
 * 复合足迹：若上一步相对输出格的包络为 outer，本步在其结果上再叠加 inner，
 * 真正的原始输入包络取两者的闵可夫斯基和。
 * 这是"指标经过两次邻域运算时取样可越过一个图块"的编译期依据。
 */
export function composeFootprint(outer, inner) {
  return {
    box: [
      outer.box[0] + inner.box[0],
      outer.box[1] + inner.box[1],
      outer.box[2] + inner.box[2] - 1,
      outer.box[3] + inner.box[3] - 1,
    ],
  };
}

/** 输出矩形 output 应用足迹后，需要实际读取的输入矩形（可能越界）。 */
export function requiredInputRect(output, fp) {
  return inflate(output, fp.box[0], fp.box[1], fp.box[2] - 1, fp.box[3] - 1);
}

/**
 * 影响范围反推：输入矩形 changed 发生更新时，哪些输出格的结果可能改变。
 * 是 requiredInputRect 的逆运算：output 满足 requiredInputRect(output) 与 changed 相交。
 */
export function influenceRect(changed, fp) {
  return [
    changed[0] - (fp.box[2] - 1),
    changed[1] - (fp.box[3] - 1),
    changed[2] - fp.box[0],
    changed[3] - fp.box[1],
  ];
}

/** 把可能越界的需求矩形按真实地图边界切分，返回带分类的片段。 */
export function classifyAgainstBounds(req, bounds) {
  const pieces = [];
  const inside = intersection(req, bounds);
  if (inside && area(inside) > 0) {
    pieces.push({ rect: inside, kind: INTERIOR });
  }
  // 越界部分拆成至多四条边带，保证与界内片段不重叠。
  const strips = [
    [req[0], req[1], Math.min(req[2], bounds[0]), req[3]], // 左
    [Math.max(req[0], bounds[2]), req[1], req[2], req[3]], // 右
    [Math.max(req[0], bounds[0]), req[1], Math.min(req[2], bounds[2]), Math.min(req[3], bounds[1])], // 上
    [Math.max(req[0], bounds[0]), Math.max(req[1], bounds[3]), Math.min(req[2], bounds[2]), req[3]], // 下
  ];
  for (const r of strips) {
    if (r[2] > r[0] && r[3] > r[1]) {
      pieces.push({ rect: r, kind: OUT_OF_MAP, note: '越过真实地图边界' });
    }
  }
  return pieces;
}

/**
 * 贪心切片：把 output 沿 x 方向切成不超过容量的中心区。
 * capacity 同时约束中心区与"中心区扩张后的实际占用"，由调用方传入扩张函数检查。
 * 允许切片计划调整边界：每次取满足占用约束的最宽条带。
 */
export function sliceByCapacity(output, fp, bounds, capacity) {
  const tiles = [];
  let x = output[0];
  while (x < output[2]) {
    let hi = output[2];
    // 二分找最宽可行条带 [x, hi)
    let lo = x + 1;
    let best = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const center = [x, output[1], mid, output[3]];
      const req = requiredInputRect(center, fp);
      const clipped = intersection(req, bounds) ?? [0, 0, 0, 0];
      const occupied = area(clipped);
      if (area(center) <= capacity && occupied <= capacity) {
        best = { center, req, occupied };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (!best) {
      throw new Error(
        `容量 ${capacity} 连一列中心区（含跨界依赖）都放不下，需要更大的手持终端容量`,
      );
    }
    tiles.push(best);
    x = best.center[2];
  }
  return tiles;
}
