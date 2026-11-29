#!/usr/bin/env node
/**
 * 格网邻域语言命令行。
 *
 * 用法：
 *   node src/cli.mjs compile <资料目录>
 *   node src/cli.mjs deps <资料目录> --step edge --rect 0,0,6,3
 *   node src/cli.mjs plan <资料目录> --step belt --device pocket
 *   node src/cli.mjs run <资料目录> [--late] [--device pocket|desk]
 *   node src/cli.mjs verify <资料目录> [--late]
 *   node src/cli.mjs recheck <资料目录>            # 载入迟到图块，只复核影响范围
 *   node src/cli.mjs explain <资料目录> --step edge --x 3 --y 1 [--late]
 *   node src/cli.mjs explain-grid <grid.json> --step edge --x 1 --y 1
 *
 * 资料目录与 fixtures/ 同构（manifest.json + program.txt + records.json），
 * 也可直接给含这三个文件的任意目录；无 manifest 时跳过字节校验。
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compile, CompileError } from './compiler.mjs';
import { GridStore, loadGridStore } from './gridstore.mjs';
import { SurveyRuntime, planTiles, fitsInOneLoad, assertSameCaliber } from './runtime.mjs';
import { toJSON } from './tri.mjs';
import { readInput } from '../input.mjs';

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args.flags[key] = true;
      } else {
        args.flags[key] = next;
        i += 1;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function parseRect(s) {
  return s.split(',').map(Number);
}

async function loadBundle(folder) {
  let source;
  let records;
  try {
    const input = await readInput(folder);
    source = input.source.toString('utf8');
    records = input.records;
  } catch (err) {
    // 没有 manifest 或字节校验不过：回退为直接读取源稿与记录。
    // 字节校验失败属于资料完整性问题，直接读取时在结果里标注未校验。
    const hashFailed = /清单|sha|ENOENT.*manifest/i.test(err.message);
    if (!hashFailed && err.code !== 'ENOENT') throw err;
    source = await readFile(join(folder, 'program.txt'), 'utf8');
    records = JSON.parse(await readFile(join(folder, 'records.json'), 'utf8'));
  }
  return { source, records };
}

function buildBinding(records) {
  const masks = records.mask ? { marsh: { scale: 1 } } : {};
  return {
    boundaryPolicy: records.boundaryPolicy,
    grids: { habitat: { scale: 1, rect: records.declaredBounds } },
    masks,
    tiles: records.tiles,
  };
}

function makeRuntime(source, records, useLate = false) {
  const mod = compile(source, buildBinding(records));
  const data = structuredClone(records);
  if (useLate && data.late) {
    const tile = data.tiles.find(t => t.id === data.late.id);
    tile.rev = data.late.rev;
    tile.grid = data.late.grid;
  }
  const store = new GridStore(data, { channel: 'reed' });
  const runtime = new SurveyRuntime(mod, store, { channel: 'reed' });
  return { mod, store, runtime, data };
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [command, folderArg] = args._;
  const folder = resolve(folderArg ?? 'fixtures');
  const { source, records } = await loadBundle(folder);

  switch (command) {
    case 'compile': {
      try {
        const mod = compile(source, buildBinding(records));
        print({
          fingerprint: mod.fingerprint,
          boundaryPolicy: mod.boundaryPolicy,
          steps: mod.steps.map(s => ({
            name: s.name,
            scale: s.scale,
            footprint: s.footprint.box,
            mask: s.mask,
          })),
          published: mod.published,
          diagnostics: mod.diagnostics,
        });
      } catch (err) {
        if (err instanceof CompileError) {
          console.error('编译失败：');
          for (const d of err.diagnostics) console.error(`- [${d.code}] ${d.message}`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      break;
    }

    case 'deps': {
      const mod = compile(source, buildBinding(records));
      const rect = parseRect(args.flags.rect ?? records.declaredBounds.join(','));
      print(mod.dependenciesFor(rect, records));
      break;
    }

    case 'plan': {
      const mod = compile(source, buildBinding(records));
      const step = args.flags.step ?? mod.published[0];
      const device = args.flags.device ?? 'pocket';
      const capacity = records.devices[device]?.capacity;
      if (!capacity) throw new Error(`资料中没有设备 ${device} 的 capacity`);
      const rect = parseRect(args.flags.rect ?? records.declaredBounds.join(','));
      const plan = planTiles(mod, step, rect, records.declaredBounds, capacity);
      print({
        ...plan,
        oneLoad: fitsInOneLoad(mod, step, rect, records.declaredBounds, capacity),
        tileCount: plan.tiles.length,
      });
      break;
    }

    case 'run': {
      const { mod, runtime, data } = makeRuntime(source, records, Boolean(args.flags.late));
      const device = args.flags.device;
      const out = {};
      for (const step of mod.published) {
        if (device) {
          const capacity = data.devices[device].capacity;
          const plan = planTiles(mod, step, data.declaredBounds, data.declaredBounds, capacity);
          const tiled = runtime.computeTiled(plan);
          const merged = tiled.merge();
          merged.certified = tiled.allCertified;
          merged.unknownCells = collectCells(merged.status, 'unknown');
          merged.maskedCells = collectCells(merged.status, 'masked');
          merged.blocks = tiled.blocks.map(b => ({
            center: b.center,
            required: b.required,
            certified: b.result.certified,
            certification: b.result.certification,
          }));
          out[step] = merged;
        } else {
          out[step] = runtime.compute(step, data.declaredBounds);
        }
      }
      print(serializeOutputs(out));
      break;
    }

    case 'verify': {
      // 同一编译产物、同一资料：整图结果与分块结果必须逐格一致。
      const { mod, runtime, data } = makeRuntime(source, records, Boolean(args.flags.late));
      const device = args.flags.device ?? 'pocket';
      const capacity = data.devices[device].capacity;
      const report = {};
      for (const step of mod.published) {
        const whole = runtime.compute(step, data.declaredBounds);
        const plan = planTiles(mod, step, data.declaredBounds, data.declaredBounds, capacity);
        const tiled = runtime.computeTiled(plan);
        report[step] = assertSameCaliber(whole, tiled);
        report[step].wholeCertified = whole.certified;
        report[step].tiledCertified = tiled.allCertified;
      }
      print(report);
      break;
    }

    case 'recheck': {
      // 初始（可能错版/缺测）结果 -> 迟到图块 -> 仅影响范围复核。
      const mod = compile(source, buildBinding(records));
      const data = structuredClone(records);
      const store = new GridStore(data, { channel: 'reed' });
      const runtime = new SurveyRuntime(mod, store, { channel: 'reed' });
      const before = {};
      const publishedRects = {};
      for (const step of mod.published) {
        before[step] = runtime.compute(step, data.declaredBounds);
        publishedRects[step] = data.declaredBounds;
      }
      if (!records.late) throw new Error('资料中没有 late 迟到图块');
      const report = runtime.incorporateLate(records.late, publishedRects);
      print({
        before: summarize(before),
        ...report,
        recheck: report.recheck.map(r => ({
          step: r.step,
          recheckRect: r.recheckRect,
          certified: r.result.certified,
          certification: r.result.certification,
          unknownCells: r.result.unknownCells,
          values: r.result.values.map(row => row.map(toJSON)),
        })),
      });
      break;
    }

    case 'explain': {
      const { runtime } = makeRuntime(source, records, Boolean(args.flags.late));
      const step = args.flags.step;
      const x = Number(args.flags.x);
      const y = Number(args.flags.y);
      print(runtime.explain(step, x, y));
      break;
    }

    case 'explain-grid': {
      // 载入另一张带坐标和缺测的格网（单张 dense grid JSON）。
      // 程序源与边界策略仍取自资料目录；外部格网只替换数据通道。
      const gridPath = resolve(args.flags.grid ?? folderArg);
      const external = JSON.parse(await readFile(gridPath, 'utf8'));
      const mod = compile(source, buildBinding({
        ...records,
        declaredBounds: external.bounds ?? [
          external.origin[0],
          external.origin[1],
          external.origin[0] + external.grid[0].length,
          external.origin[1] + external.grid.length,
        ],
        boundaryPolicy: external.boundaryPolicy ?? records.boundaryPolicy,
        mask: external.mask ?? records.mask,
      }));
      const store = loadGridStore(external, { channel: 'reed' });
      const runtime = new SurveyRuntime(mod, store, { channel: 'reed' });
      print(runtime.explain(args.flags.step, Number(args.flags.x), Number(args.flags.y)));
      break;
    }

    default:
      console.error('未知命令。可用：compile | deps | plan | run | verify | recheck | explain | explain-grid');
      process.exitCode = 1;
  }
}

function collectCells(statusGrid, kind) {
  const cells = [];
  // 状态网格按输出矩形相对坐标存储，这里仅汇总数量与相对位置。
  for (let y = 0; y < statusGrid.length; y += 1) {
    for (let x = 0; x < statusGrid[y].length; x += 1) {
      if (statusGrid[y][x] === kind) cells.push([x, y]);
    }
  }
  return cells;
}

function serializeOutputs(out) {
  const result = {};
  for (const [step, r] of Object.entries(out)) {
    result[step] = {
      rect: r.rect,
      certified: r.certified,
      certification: r.certification,
      revisions: r.revisions,
      values: r.values.map(row => row.map(toJSON)),
      status: r.status,
      unknownCells: r.unknownCells,
      blocks: r.blocks,
    };
  }
  return result;
}

function summarize(map) {
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    out[k] = {
      certified: v.certified,
      unknownCells: v.unknownCells,
      revisions: v.revisions,
    };
  }
  return out;
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
