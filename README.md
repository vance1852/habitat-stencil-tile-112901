# 湿地图块邻域公式的编译与边界复核

湿地站用公开的格网草图比较滩涂、芦苇和树地的边缘。本项目实现一套**可反复编译的格网邻域语言**：
同一套指标和同一份编译产物，既能在大图上整图计算，也能拆给容量有限的手持终端分块计算，
两者逐格同口径；未调查的格不会被当成 0 伪造出"空带"，而是保留为未知。

`fixtures/program.txt` 保存源声明，`fixtures/records.json` 保存与之对应的合成工位记录
（双图块、缺测格、迟到图块、两类设备容量）。

## 交换约定

格网读取原点为左上角。矩形用左闭右开坐标 `[x0, y0, x1, y1)`。格值含义严格区分：

- 已知值（含 `0`）：`0` 表示**确定没有某类地表**，是有效观测，参与计数/求和；
- `null`：**未调查（NA）**，没有把握得出结论，结果必须保留未知；
- 掩膜 `0`：格点不在调查样区内，按缺席样本处理，不是未知也不是零；
- 落在 `declaredBounds` 外：真实地图边界，按 `boundaryPolicy` 处理。

`mask` 独立给出。`devices` 中 `capacity` 包含中心区和跨界依赖实际同时占用的格。

## 语言一览

```text
grid habitat at 1m                          # 输入格网与尺度
boundary outside-masked                     # 边界策略：unknown | outside-masked | clamp
let edge = count(ref reed around [-1..1, -1..1]) when mask marsh
let belt = min(edge around [-1..1, 0..0])   # 连续步骤引用上一步结果
publish edge, belt
```

能力：

- **邻域位移**：`count/sum/min/max(expr around [dx0..dx1, dy0..dy1])`，以及
  `shift(expr, dx, dy)` 单格位移糖（展开为 `pick` 单格窗口）；
- **按样区掩膜取样**：`when mask <name>`，掩膜外的格不参与，掩膜缺测则结果保留未知；
- **连续几步使用前一步结果**：步骤名可直接作为后续公式的输入；
- **三值逻辑**：`if(cond, a, b)`、算术 `+ - * /`、比较；条件未知时结果保留未知；
- 注释以 `#` 开头。

### 两次邻域运算的跨块影响

`belt` 在 `edge` 上再取邻域。编译器把两层窗口的偏移包络做闵可夫斯基复合：

- `edge` 足迹 `[-1,-1, 2,2)`；
- `belt` 复合足迹 `[-2,-1, 3,2)`。

因此 `belt` 在接缝处的取样可越过一个图块宽度。切片与依赖分析都以**复合足迹**为准，
不会只按最后一步的邻域选输入。

## 编译期诊断

`compile()` 对源稿做名称解析、拓扑排序和足迹复合，并在出错时给出带行列位置的诊断：

| 诊断码 | 含义 |
| --- | --- |
| `cyclic-formula` | 公式相互依赖成环，给出环上的步骤链与位置 |
| `scale-mismatch` | 同一公式引用了不同尺度的格网/掩膜 |
| `undefined-boundary` | 带位移窗口却未声明边界策略、资料也未提供 |
| `undefined-publish` | publish 了未定义的步骤 |
| `unbound-mask` | 掩膜未在源稿或资料中声明（警告，载入时补绑定） |

编译产物含源稿 SHA-256 `fingerprint`，整图与分块运行都携带该指纹，保证口径同源。

## 运行时纪律

1. **同口径**：整图与分块共用同一个 `Evaluator` 和编译产物；`verify` 逐格比对值与状态。
2. **不造空带**：窗口内任一参与样本为 NA，聚合结果即 NA（严格聚合），绝不把缺测当 0。
3. **版本认证**：输出格依赖足迹内的图块若来自不同 `rev`，结果标注"不予认证"。
4. **切片可调整边界**：按设备容量贪心切出中心区条带，每块的实际占用（含跨界依赖）不超容量。
5. **中间层版本隔离**：跨计算复用的中间层缓存键含资料版本指纹；迟到图块使旧指纹键全部失活，
   不会把相邻图块算出的旧中间层混进新调查。
6. **增量复核**：迟到图块到达后，按复合足迹反推影响范围，只重新核定受影响的输出格。
7. **逐格溯源**：`explain` 列出一条判定实际来自哪几格、各自的图块 id 与 rev、
   哪些格仍需补调查。

## 命令行

```bash
node src/cli.mjs compile fixtures
node src/cli.mjs deps fixtures --step belt --rect 0,0,3,3      # 依赖区域与调查版本
node src/cli.mjs plan fixtures --step belt --device pocket     # 按容量切片
node src/cli.mjs run fixtures [--late] [--device pocket|desk]  # 整图或分块计算
node src/cli.mjs verify fixtures [--late]                      # 整图 vs 分块同口径核对
node src/cli.mjs recheck fixtures                              # 迟到图块增量复核
node src/cli.mjs explain fixtures --step edge --x 3 --y 1 [--late]
node src/cli.mjs explain-grid fixtures --grid examples/external-grid.json \
  --step edge --x 11 --y 21                                    # 载入另一张带坐标/缺测的格网
```

## 库用法

```js
import { compile, GridStore, SurveyRuntime, planTiles, assertSameCaliber } from './src/index.mjs';

const mod = compile(sourceText, { boundaryPolicy, grids, masks, tiles });
const runtime = new SurveyRuntime(mod, new GridStore(records), { channel: 'reed' });

const whole = runtime.compute('edge', records.declaredBounds);
const plan = planTiles(mod, 'edge', records.declaredBounds, records.declaredBounds, capacity);
const tiled = runtime.computeTiled(plan);
console.log(assertSameCaliber(whole, tiled)); // { ok: true, diffs: [] }
```

## 资料读取

使用 Node.js 24.22.2，依赖仅标准库。在项目根目录：

```bash
node --test          # 全部测试（三值域、几何、编译诊断、运行时、语言、CLI）
node input.mjs       # 查看源声明大小及记录根字段（可传入另一个同构资料目录）
```

`manifest.json` 保存源声明和记录原始字节的 SHA-256；`readInput` 会核对字节，
不符即拒绝读取。无 manifest 的外部资料目录可被 CLI 直接读取（跳过字节校验）。

## 目录结构

```
src/
  tri.mjs        三值域（已知 / NA 未调查 / MASKED 样区外）与严格聚合
  geometry.mjs   矩形、窗口足迹、足迹复合、影响范围反推、容量切片
  lexer.mjs      词法分析（含负下标范围记号）
  parser.mjs     语法分析，产带源位置的 AST
  compiler.mjs   语义分析、编译诊断、依赖与版本报告
  gridstore.mjs  图块资料载入、缺测/出界/确定无的区分、迟到图块替换
  evaluator.mjs  三值评估器、步骤记忆化、逐格溯源
  runtime.mjs    切片计划、版本认证、整图/分块执行、增量复核
  cli.mjs        命令行入口
  index.mjs      库聚合导出
examples/        编译诊断示例与外部格网
test/            node:test 测试套件
```
