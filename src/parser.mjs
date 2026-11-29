/**
 * 邻域语言语法分析。
 *
 * program     := statement+
 * statement   := gridDecl | maskDecl | boundaryDecl | letDecl | publishDecl
 * gridDecl    := 'grid' IDENT 'at' scale
 * maskDecl    := 'mask' IDENT 'at' scale
 * boundaryDecl:= 'boundary' ('unknown' | 'outside-masked' | 'clamp')
 * letDecl     := 'let' IDENT '=' expr ('when' 'mask' IDENT)?
 * publishDecl := 'publish' IDENT (',' IDENT)*
 * expr        := addExpr
 * addExpr     := mulExpr (('+' | '-') mulExpr)*
 * mulExpr     := unary (('*' | '/') unary)*
 * unary       := ('-' | 'not') unary | primary
 * primary     := NUMBER
 *              | refExpr
 *              | IDENT                      # 已声明步骤或主格网通道
 *              | agg '(' expr 'around' window ')'
 *              | 'if' '(' expr ',' expr ',' expr ')'
 *              | '(' expr ')'
 * refExpr     := 'ref' IDENT
 * agg        := 'count' | 'sum' | 'min' | 'max' | 'pick'
 * window     := '[' range ',' range ']'
 * range      := NUMBER '..' NUMBER
 * scale      := NUMBER_UNIT | NUMBER
 */

import { tokenize } from './lexer.mjs';
import { footprintFromWindow, ZERO_FOOTPRINT } from './geometry.mjs';

const AGG = new Set(['count', 'sum', 'min', 'max', 'pick']);
const BOUNDARY_POLICIES = new Set(['unknown', 'outside-masked', 'clamp']);

export function parse(source) {
  const tokens = tokenize(source);
  let p = 0;
  const peek = (k = 0) => tokens[p + k];
  const at = type => peek().type === type;
  const atIdent = value => peek().type === 'IDENT' && peek().value === value;

  function eat(type) {
    const t = peek();
    if (t.type !== type) {
      const err = new SyntaxError(
        `语法错误（${t.start.line}:${t.start.column}）：期望 ${type}，实际得到 ${JSON.stringify(t.value || t.type)}`,
      );
      err.location = t.start;
      throw err;
    }
    p += 1;
    return t;
  }
  function eatIdent(value) {
    const t = eat('IDENT');
    if (t.value !== value) {
      const err = new SyntaxError(
        `语法错误（${t.start.line}:${t.start.column}）：期望关键字 ${value}，实际得到 ${JSON.stringify(t.value)}`,
      );
      err.location = t.start;
      throw err;
    }
    return t;
  }
  function maybeIdent(value) {
    if (atIdent(value)) {
      p += 1;
      return true;
    }
    return false;
  }

  function parseScale() {
    const t = peek();
    if (t.type === 'NUMBER_UNIT') {
      eat('NUMBER_UNIT');
      return { value: Number(t.value.replace(/m$/, '')), unit: 'm', loc: t.start };
    }
    const n = eat('NUMBER');
    return { value: Number(n.value), unit: null, loc: n.start };
  }
  function parseSignedNumber() {
    if (at('-')) {
      eat('-');
      return -Number(eat('NUMBER').value);
    }
    return Number(eat('NUMBER').value);
  }

  function parseWindowBound() {
    // 负下标起点已被词法合并为 NEG_RANGE（含尾部 ..），返回数值并告知是否已消费范围号。
    if (at('NEG_RANGE')) {
      const t = eat('NEG_RANGE');
      return { value: Number(t.value.replace(/\.\.$/, '')), consumedRange: true };
    }
    let sign = 1;
    if (at('-')) {
      eat('-');
      sign = -1;
    }
    const value = sign * Number(eat('NUMBER').value);
    return { value, consumedRange: false };
  }

  function parseWindow() {
    eat('[');
    const x0b = parseWindowBound();
    const x0 = x0b.value;
    if (!x0b.consumedRange) eat('RANGE');
    const x1 = parseSignedNumber();
    eat(',');
    const y0b = parseWindowBound();
    const y0 = y0b.value;
    if (!y0b.consumedRange) eat('RANGE');
    const y1 = parseSignedNumber();
    eat(']');
    if (x0 > x1 || y0 > y1) {
      const err = new SyntaxError('邻域窗口必须左下标不大于右下标');
      err.location = peek().start;
      throw err;
    }
    return {
      dx: [x0, x1],
      dy: [y0, y1],
      footprint: footprintFromWindow(x0, y0, x1, y1),
    };
  }

  function parsePrimary() {
    const t = peek();
    if (t.type === 'NUMBER') {
      eat('NUMBER');
      return { kind: 'literal', value: Number(t.value), loc: t.start, footprint: ZERO_FOOTPRINT };
    }
    if (t.type === '(') {
      eat('(');
      const e = parseExpr();
      eat(')');
      return e;
    }
    if (t.type === 'IDENT' && AGG.has(t.value)) {
      eat('IDENT');
      eat('(');
      const inner = parseExpr();
      eatIdent('around');
      const win = parseWindow();
      eat(')');
      return {
        kind: 'window',
        op: t.value,
        expr: inner,
        window: win,
        loc: t.start,
        footprint: win.footprint, // 子表达式足迹在语义阶段复合
      };
    }
    if (atIdent('if')) {
      eat('IDENT');
      eat('(');
      const cond = parseExpr();
      eat(',');
      const whenTrue = parseExpr();
      eat(',');
      const whenFalse = parseExpr();
      eat(')');
      return {
        kind: 'if',
        cond,
        whenTrue,
        whenFalse,
        loc: t.start,
        footprint: ZERO_FOOTPRINT,
      };
    }
    if (atIdent('shift')) {
      // shift(expr, dx, dy) 糖：单格 pick 窗口，表达纯邻域位移。
      eat('IDENT');
      eat('(');
      const inner = parseExpr();
      eat(',');
      const dx = parseSignedNumber();
      eat(',');
      const dy = parseSignedNumber();
      eat(')');
      return {
        kind: 'window',
        op: 'pick',
        expr: inner,
        window: {
          dx: [dx, dx],
          dy: [dy, dy],
          footprint: footprintFromWindow(dx, dy, dx, dy),
        },
        loc: t.start,
        footprint: footprintFromWindow(dx, dy, dx, dy),
      };
    }
    if (atIdent('ref')) {
      eat('IDENT');
      const name = eat('IDENT').value;
      return { kind: 'ref', name, loc: t.start, footprint: ZERO_FOOTPRINT };
    }
    if (t.type === 'IDENT') {
      eat('IDENT');
      return { kind: 'name', name: t.value, loc: t.start, footprint: ZERO_FOOTPRINT };
    }
    const err = new SyntaxError(
      `语法错误（${t.start.line}:${t.start.column}）：意外的记号 ${JSON.stringify(t.value || t.type)}`,
    );
    err.location = t.start;
    throw err;
  }

  function parseUnary() {
    if (at('-') || atIdent('not')) {
      const t = peek();
      p += 1;
      const operand = parseUnary();
      return {
        kind: 'unary',
        op: t.type === '-' ? 'neg' : 'not',
        expr: operand,
        loc: t.start,
        footprint: ZERO_FOOTPRINT,
      };
    }
    return parsePrimary();
  }

  function makeBinary(left, opTok, right) {
    return {
      kind: 'binary',
      op: opTok.value,
      left,
      right,
      loc: opTok.start,
      footprint: ZERO_FOOTPRINT,
    };
  }

  function parseMul() {
    let left = parseUnary();
    while (at('*') || at('/')) {
      const op = peek();
      p += 1;
      left = makeBinary(left, op, parseUnary());
    }
    return left;
  }

  function parseAdd() {
    let left = parseMul();
    while (at('+') || at('-')) {
      const op = peek();
      p += 1;
      left = makeBinary(left, op, parseMul());
    }
    return left;
  }

  function parseExpr() {
    return parseAdd();
  }

  function parseStatement() {
    if (atIdent('grid')) {
      const loc = peek().start;
      eat('IDENT');
      const name = eat('IDENT').value;
      eatIdent('at');
      const scale = parseScale();
      return { kind: 'grid', name, scale, loc };
    }
    if (atIdent('mask')) {
      const loc = peek().start;
      eat('IDENT');
      const name = eat('IDENT').value;
      eatIdent('at');
      const scale = parseScale();
      return { kind: 'maskDecl', name, scale, loc };
    }
    if (atIdent('boundary')) {
      const loc = peek().start;
      eat('IDENT');
      // outside-masked 会被词法拆成 IDENT '-' IDENT，在这里重组。
      let policy = eat('IDENT').value;
      if (at('-') && policy === 'outside') {
        eat('-');
        policy = `${policy}-${eat('IDENT').value}`;
      }
      if (!BOUNDARY_POLICIES.has(policy)) {
        const err = new SyntaxError(
          `边界策略必须是 ${[...BOUNDARY_POLICIES].join(' / ')} 之一（${loc.line}:${loc.column}）`,
        );
        err.location = loc;
        throw err;
      }
      return { kind: 'boundary', policy, loc };
    }
    if (atIdent('let')) {
      const loc = peek().start;
      eat('IDENT');
      const name = eat('IDENT').value;
      eat('=');
      const expr = parseExpr();
      let mask = null;
      if (maybeIdent('when')) {
        eatIdent('mask');
        mask = eat('IDENT').value;
      }
      return { kind: 'let', name, expr, mask, loc };
    }
    if (atIdent('publish')) {
      const loc = peek().start;
      eat('IDENT');
      const names = [eat('IDENT').value];
      while (at(',')) {
        eat(',');
        names.push(eat('IDENT').value);
      }
      return { kind: 'publish', names, loc };
    }
    const t = peek();
    const err = new SyntaxError(
      `语法错误（${t.start.line}:${t.start.column}）：语句必须以 grid / mask / boundary / let / publish 开头`,
    );
    err.location = t.start;
    throw err;
  }

  const statements = [];
  while (!at('EOF')) {
    statements.push(parseStatement());
  }
  return { kind: 'program', statements };
}
