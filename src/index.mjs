/**
 * 格网邻域语言库入口。
 * 同一套编译产物与评估器同时服务整图计算、手持终端分块计算与逐格溯源。
 */

export { tokenize } from './lexer.mjs';
export { parse } from './parser.mjs';
export {
  compile,
  CompileError,
  dependenciesFor,
  recheckTargets,
} from './compiler.mjs';
export { GridStore, loadGridStore } from './gridstore.mjs';
export {
  SurveyRuntime,
  planTiles,
  fitsInOneLoad,
  mergeBlocks,
  assertSameCaliber,
} from './runtime.mjs';
export { Evaluator, tracingSession } from './evaluator.mjs';
export { NA, MASKED, toJSON, fromJSON, aggregate, ops, eq, branch } from './tri.mjs';
export * from './geometry.mjs';
