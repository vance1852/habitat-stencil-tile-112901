/**
 * 邻域语言词法分析。
 * 关键字不是保留字：标识符是否作为关键字由语法位置决定，
 * 因此 let、mask 等仍可作为通道名出现（仅在无歧义位置）。
 *
 * 记号识别顺序很重要：窗口里的负下标范围（-1..1）必须在单字符标点 '-' 之前识别，
 * 否则会被拆成 '-'、'1'、'..' 三个记号。
 */

const PUNCTUATORS = new Set(['(', ')', '[', ']', ',', '..', '=', '+', '-', '*', '/']);

const TOKEN_SPEC = [
  ['NEG_RANGE', /-\d+(?:\.\d+)?\.\.(?=\s*\d)/y],
  ['NUMBER_UNIT', /\d+(?:\.\d+)?m\b/y],
  ['NUMBER', /\d+(?:\.\d+)?/y],
  ['IDENT', /[A-Za-z_一-鿿][A-Za-z0-9_一-鿿]*/y],
  ['RANGE', /\.\./y],
];

export function tokenize(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const at = () => ({ line, column: col });

  const advance = text => {
    for (const ch of text) {
      if (ch === '\n') {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
      i += 1;
    }
  };

  while (i < source.length) {
    const ch = source[i];
    // 空白
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance(ch);
      continue;
    }
    // 行注释：# 到行尾
    if (ch === '#') {
      let j = i;
      while (j < source.length && source[j] !== '\n') j += 1;
      advance(source.slice(i, j));
      continue;
    }
    const start = at();

    // 正则记号优先（负下标范围、数字、标识符、范围号）。
    let matched = false;
    for (const [type, re] of TOKEN_SPEC) {
      re.lastIndex = i;
      const m = re.exec(source);
      if (m && m.index === i) {
        advance(m[0]);
        tokens.push({ type, value: m[0], start, end: at() });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    // 双字符标点
    const two = source.slice(i, i + 2);
    if (PUNCTUATORS.has(two)) {
      advance(two);
      tokens.push({ type: two, value: two, start, end: at() });
      continue;
    }
    if (PUNCTUATORS.has(ch)) {
      advance(ch);
      tokens.push({ type: ch, value: ch, start, end: at() });
      continue;
    }
    const err = new SyntaxError(`无法识别的字符 ${JSON.stringify(ch)}（${line}:${col}）`);
    err.location = start;
    throw err;
  }
  tokens.push({ type: 'EOF', value: '', start: at(), end: at() });
  return tokens;
}
