/**
 * 格网资料库：把一次调查（可能由多个不同版本的图块拼成）包装成统一的点读取接口。
 *
 * 三种"读不到值"的情况严格区分：
 * - 出界（点在 declaredBounds 外）：真实地图边界，按 boundaryPolicy 处理；
 * - 未调查（界内但没有图块覆盖，或格值为 null）：返回 NA，结果必须保留未知；
 * - 确定没有（格值为 0 或显式类别）：正常已知值参与运算。
 *
 * 图块可以不同批复测：每个 tile 带自己的 rev，版本核对结果随读取暴露，
 * 运行时据此拒绝把不同调查版本的格混进同一份有把握结果。
 */

import { NA, MASKED } from './tri.mjs';
import { pointInRect, rectsEqual } from './geometry.mjs';

export class GridStore {
  /**
   * @param {object} records 与 fixtures/records.json 同构的资料
   * @param {object} [opts]
   * @param {string} [opts.channel] 主格网类别通道名（如 reed）
   * @param {string} [opts.maskName] 掩膜通道名（如 marsh）
   * @param {Map} [opts.categoryCodes] 类别名 -> 数值编码
   */
  constructor(records, opts = {}) {
    this.records = records;
    this.bounds = records.declaredBounds;
    this.boundaryPolicy = records.boundaryPolicy ?? 'unknown';
    this.channel = opts.channel ?? null;
    this.maskName = opts.maskName ?? 'marsh';
    this.categoryCodes = opts.categoryCodes ?? new Map();
    this.tiles = records.tiles.map(t => ({ ...t, grid: t.grid.map(row => [...row]) }));
    this.mask = records.mask ? records.mask.map(row => [...row]) : null;
    // 同一矩形被多个图块覆盖时，后载入的图块生效（迟到图块替换旧批复）。
    this.tileIndex = new Map();
    for (const tile of this.tiles) this.tileIndex.set(tile.id, tile);
  }

  /** 用迟到图块替换同 id 旧图块，返回替换前的图块（供增量复核）。 */
  applyLate(late) {
    const previous = this.tileIndex.get(late.id);
    if (!previous || !rectsEqual(previous.rect, late.rect)) {
      throw new Error(`迟到图块 ${late.id} 的矩形与现有图块不一致，拒绝替换`);
    }
    const replacement = { ...previous, rev: late.rev, grid: late.grid.map(r => [...r]) };
    this.tileIndex.set(late.id, replacement);
    this.tiles = this.tiles.map(t => (t.id === late.id ? replacement : t));
    return previous;
  }

  /** 找到覆盖 (x,y) 的图块；界内未覆盖返回 null。 */
  tileAt(x, y) {
    for (const tile of this.tiles) {
      if (pointInRect(x, y, tile.rect)) return tile;
    }
    return null;
  }

  /**
   * 读取主格网在 (x,y) 的原始三值。
   * 返回 { status: 'known'|'na'|'out', value, tile, rev }
   */
  readRaw(x, y) {
    if (!pointInRect(x, y, this.bounds)) {
      return { status: 'out', value: undefined, tile: null, rev: null };
    }
    const tile = this.tileAt(x, y);
    if (!tile) {
      return { status: 'na', value: NA, tile: null, rev: null };
    }
    const v = tile.grid[y - tile.rect[1]][x - tile.rect[0]];
    if (v === null || v === undefined) {
      return { status: 'na', value: NA, tile: tile.id, rev: tile.rev };
    }
    return { status: 'known', value: v, tile: tile.id, rev: tile.rev };
  }

  /** 读取掩膜：1 在样区内，0 在样区外；缺测掩膜按未调查处理。 */
  readMask(x, y) {
    if (!pointInRect(x, y, this.bounds)) return { status: 'out', value: undefined };
    if (!this.mask) return { status: 'known', value: 1, tile: null, rev: null };
    const v = this.mask[y - this.bounds[1]][x - this.bounds[0]];
    if (v === null || v === undefined) return { status: 'na', value: NA };
    return { status: 'known', value: v, tile: null, rev: null };
  }

  /**
   * 评估器使用的统一取点：应用边界策略与样区掩膜。
   * @returns {{value: *, tile: string|null, rev: number|null, masked: boolean, out: boolean}}
   */
  sample(x, y) {
    const mask = this.readMask(x, y);
    if (mask.status === 'known' && !mask.value) {
      return { value: MASKED, tile: null, rev: null, masked: true, out: false };
    }
    const raw = this.readRaw(x, y);
    if (raw.status === 'out') {
      if (this.boundaryPolicy === 'outside-masked') {
        return { value: MASKED, tile: null, rev: null, masked: true, out: true };
      }
      if (this.boundaryPolicy === 'clamp') {
        const cx = Math.max(this.bounds[0], Math.min(x, this.bounds[2] - 1));
        const cy = Math.max(this.bounds[1], Math.min(y, this.bounds[3] - 1));
        const clamped = this.readRaw(cx, cy);
        if (clamped.status === 'na') {
          return { value: NA, tile: clamped.tile, rev: clamped.rev, masked: false, out: true };
        }
        return { value: clamped.value, tile: clamped.tile, rev: clamped.rev, masked: false, out: true };
      }
      // unknown：真实地图边界外没有任何调查依据。
      return { value: NA, tile: null, rev: null, masked: false, out: true };
    }
    if (raw.status === 'na') {
      return { value: NA, tile: raw.tile, rev: raw.rev, masked: false, out: false };
    }
    if (mask.status === 'na') {
      return { value: NA, tile: raw.tile, rev: raw.rev, masked: false, out: false };
    }
    return { value: raw.value, tile: raw.tile, rev: raw.rev, masked: false, out: false };
  }

  /** 当前覆盖某矩形的图块版本集合；用于有把握结果的版本一致性认证。 */
  revisionsCovering(rect) {
    const found = [];
    for (let y = rect[1]; y < rect[3]; y += 1) {
      for (let x = rect[0]; x < rect[2]; x += 1) {
        const tile = this.tileAt(x, y);
        if (tile && !found.some(f => f.tile === tile.id)) {
          found.push({ tile: tile.id, rev: tile.rev });
        }
      }
    }
    return found;
  }
}

/**
 * 从任意"带坐标和缺测的格网"资料构造 GridStore。
 * 支持两种形态：
 * - 原生 records（tiles + declaredBounds + mask + boundaryPolicy）；
 * - 单张 dense grid：{ origin:[x0,y0], bounds, grid(含 null), mask? }。
 */
export function loadGridStore(records, opts = {}) {
  if (Array.isArray(records.tiles)) {
    return new GridStore(records, opts);
  }
  const origin = records.origin ?? [0, 0];
  const h = records.grid.length;
  const w = h ? records.grid[0].length : 0;
  const bounds = records.bounds ?? [origin[0], origin[1], origin[0] + w, origin[1] + h];
  const normalized = {
    declaredBounds: bounds,
    boundaryPolicy: records.boundaryPolicy ?? 'unknown',
    mask: records.mask ?? null,
    tiles: [
      {
        id: records.id ?? 'external',
        rect: bounds,
        rev: records.rev ?? 1,
        grid: records.grid,
      },
    ],
  };
  return new GridStore(normalized, opts);
}
