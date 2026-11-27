/* ============================================================
   GRAPHCALC ENGINE — tokenizer + recursive-descent parser.

   Nothing here uses eval() or new Function(). Expressions are
   parsed into an AST and compiled into a tree of numeric closures,
   which is safe and fast enough to resample several curves on every
   pan frame.

   Supported:
     · numbers, x, pi/π, e, tau/τ, phi/φ, infinity
     · + - * / ^, unary signs, postfix ! and %
     · implicit multiplication: 2x, 3(x+1), x(x-1), 2sin(x)
     · |x| absolute value
     · trig with radians/degrees, inverse trig, hyperbolics
     · sqrt, cbrt, abs, ln, log (base 10), log2, exp, floor,
       ceil, round, trunc, sign, min, max, mod, gcd, lcm,
       atan2, hypot, pow, nroot
     · y= and f(x)= prefixes are ignored
   ============================================================ */

export class GraphError extends Error {}

const NUMBER_RE = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const IDENT_RE = /[\p{L}_][\p{L}\p{N}_]*/uy;

const CONSTANTS = Object.freeze({
  pi: Math.PI,
  tau: Math.PI * 2,
  e: Math.E,
  phi: (1 + Math.sqrt(5)) / 2,
  inf: Infinity,
  infinity: Infinity
});

const gcd2 = (a, b) => {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { const t = a % b; a = b; b = t; }
  return a;
};

const FUNCTIONS = Object.freeze({
  // trig — v is converted to radians with k
  sin:   { min: 1, max: 1, fn1: (v, k) => Math.sin(v * k) },
  cos:   { min: 1, max: 1, fn1: (v, k) => Math.cos(v * k) },
  tan:   { min: 1, max: 1, fn1: (v, k) => Math.tan(v * k) },
  sec:   { min: 1, max: 1, fn1: (v, k) => 1 / Math.cos(v * k) },
  csc:   { min: 1, max: 1, fn1: (v, k) => 1 / Math.sin(v * k) },
  cot:   { min: 1, max: 1, fn1: (v, k) => Math.cos(v * k) / Math.sin(v * k) },

  // inverse trig — result is converted back from radians
  asin:  { min: 1, max: 1, fn1: (v, k) => Math.asin(v) / k },
  acos:  { min: 1, max: 1, fn1: (v, k) => Math.acos(v) / k },
  atan:  { min: 1, max: 1, fn1: (v, k) => Math.atan(v) / k },
  arcsin:{ min: 1, max: 1, fn1: (v, k) => Math.asin(v) / k },
  arccos:{ min: 1, max: 1, fn1: (v, k) => Math.acos(v) / k },
  arctan:{ min: 1, max: 1, fn1: (v, k) => Math.atan(v) / k },

  // hyperbolics
  sinh:  { min: 1, max: 1, fn1: (v) => Math.sinh(v) },
  cosh:  { min: 1, max: 1, fn1: (v) => Math.cosh(v) },
  tanh:  { min: 1, max: 1, fn1: (v) => Math.tanh(v) },
  asinh: { min: 1, max: 1, fn1: (v) => Math.asinh(v) },
  acosh: { min: 1, max: 1, fn1: (v) => Math.acosh(v) },
  atanh: { min: 1, max: 1, fn1: (v) => Math.atanh(v) },

  // roots and powers
  sqrt:  { min: 1, max: 1, fn1: (v) => Math.sqrt(v) },
  cbrt:  { min: 1, max: 1, fn1: (v) => Math.cbrt(v) },
  nroot: {
    min: 2, max: 2,
    fn2: (v, n) => (n === 0 ? NaN : (v < 0 && Math.abs(n % 2) === 1 ? -Math.pow(-v, 1 / n) : Math.pow(v, 1 / n)))
  },
  pow:   { min: 2, max: 2, fn2: (a, b) => Math.pow(a, b) },

  // logs
  ln:    { min: 1, max: 1, fn1: (v) => Math.log(v) },
  log:   { min: 1, max: 1, fn1: (v) => Math.log10(v) },
  log10: { min: 1, max: 1, fn1: (v) => Math.log10(v) },
  lg:    { min: 1, max: 1, fn1: (v) => Math.log10(v) },
  log2:  { min: 1, max: 1, fn1: (v) => Math.log2(v) },
  exp:   { min: 1, max: 1, fn1: (v) => Math.exp(v) },

  // rounding / sign
  abs:   { min: 1, max: 1, fn1: (v) => Math.abs(v) },
  floor: { min: 1, max: 1, fn1: (v) => Math.floor(v) },
  ceil:  { min: 1, max: 1, fn1: (v) => Math.ceil(v) },
  ceiling:{ min: 1, max: 1, fn1: (v) => Math.ceil(v) },
  round: { min: 1, max: 1, fn1: (v) => Math.round(v) },
  trunc: { min: 1, max: 1, fn1: (v) => Math.trunc(v) },
  sign:  { min: 1, max: 1, fn1: (v) => Math.sign(v) },
  sgn:   { min: 1, max: 1, fn1: (v) => Math.sign(v) },

  // variadic
  min:   { min: 1, max: Infinity, fnN: (args) => Math.min(...args) },
  max:   { min: 1, max: Infinity, fnN: (args) => Math.max(...args) },
  hypot: { min: 1, max: Infinity, fnN: (args) => Math.hypot(...args) },

  // binary utilities
  atan2: { min: 2, max: 2, fn2: (y, x, k) => Math.atan2(y, x) / k },
  mod:   { min: 2, max: 2, fn2: (a, b) => a % b },
  gcd:   { min: 2, max: 2, fn2: (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? gcd2(a, b) : NaN) },
  lcm:   {
    min: 2, max: 2,
    fn2: (a, b) => {
      if (!Number.isFinite(a) || !Number.isFinite(b) || a === 0 || b === 0) return 0;
      return Math.abs(a * b) / gcd2(a, b);
    }
  },

  // angle helpers
  deg:   { min: 1, max: 1, fn1: (v, k) => v / k },
  rad:   { min: 1, max: 1, fn1: (v, k) => v * k }
});

function normalize(src) {
  return String(src)
    .replace(/[−–—]/g, '-')
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/π/g, 'pi')
    .replace(/τ/g, 'tau')
    .replace(/φ/g, 'phi')
    .replace(/√/g, 'sqrt')
    .replace(/∞/g, 'infinity')
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/[\[\{]/g, '(')
    .replace(/[\]\}]/g, ')');
}

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }

    NUMBER_RE.lastIndex = i;
    const num = NUMBER_RE.exec(src);
    if (num) {
      tokens.push({ t: 'num', v: parseFloat(num[0]), pos: i });
      i += num[0].length;
      continue;
    }

    IDENT_RE.lastIndex = i;
    const id = IDENT_RE.exec(src);
    if (id) {
      tokens.push({ t: 'id', v: id[0].toLowerCase(), raw: id[0], pos: i });
      i += id[0].length;
      continue;
    }

    if ('+-*/^%!,'.includes(c)) {
      tokens.push({ t: 'op', v: c, pos: i });
      i++;
      continue;
    }
    if (c === '(' || c === ')' || c === '|') {
      tokens.push({ t: c, pos: i });
      i++;
      continue;
    }
    throw new GraphError(`Unexpected character “${c}” at position ${i + 1}`);
  }
  return tokens;
}

function parse(tokens) {
  let p = 0;
  let absDepth = 0;

  const peek = () => tokens[p];
  const next = () => tokens[p++];
  const isOp = (...ops) => {
    const t = peek();
    return t?.t === 'op' && ops.includes(t.v);
  };
  const startsOperand = () => {
    const t = peek();
    if (!t) return false;
    if (t.t === 'num' || t.t === 'id' || t.t === '(') return true;
    // Outside an absolute-value pair, a bar can start a new factor: 2|x|.
    // Inside one, it closes the pair instead.
    return t.t === '|' && absDepth === 0;
  };
  const fail = (msg, token = peek()) => {
    throw new GraphError(token ? `${msg} at position ${token.pos + 1}` : msg);
  };

  function expression() {
    let left = additive();
    return left;
  }

  function additive() {
    let left = multiplicative();
    while (isOp('+', '-')) {
      const op = next().v;
      left = { k: 'bin', op, l: left, r: multiplicative() };
    }
    return left;
  }

  function multiplicative() {
    let left = unary();
    for (;;) {
      if (isOp('*', '/')) {
        const op = next().v;
        left = { k: 'bin', op, l: left, r: unary() };
      } else if (startsOperand()) {
        // Implicit multiplication: 2x, 3(x+1), x sin(x)
        left = { k: 'bin', op: '*', l: left, r: unary() };
      } else {
        return left;
      }
    }
  }

  function unary() {
    if (isOp('+', '-')) {
      const op = next().v;
      const arg = unary();
      return op === '-' ? { k: 'neg', a: arg } : arg;
    }
    return power();
  }

  function power() {
    const base = postfix();
    if (isOp('^')) {
      next();
      return { k: 'bin', op: '^', l: base, r: unary() };
    }
    return base;
  }

  function postfix() {
    let node = primary();
    for (;;) {
      if (isOp('!')) {
        next();
        node = { k: 'fact', a: node };
      } else if (isOp('%')) {
        next();
        node = { k: 'pct', a: node };
      } else {
        return node;
      }
    }
  }

  function primary() {
    const tok = peek();
    if (!tok) fail('Expected a number, x, or function');

    if (tok.t === 'num') {
      next();
      return { k: 'num', v: tok.v };
    }

    if (tok.t === '(') {
      next();
      const node = expression();
      if (peek()?.t !== ')') fail('Expected “)”');
      next();
      return node;
    }

    if (tok.t === '|') {
      next();
      absDepth++;
      const node = expression();
      if (peek()?.t !== '|') fail('Expected a closing “|”');
      next();
      absDepth--;
      return { k: 'abs', a: node };
    }

    if (tok.t === 'id') {
      next();
      const name = tok.v;

      if (name === 'x') return { k: 'var' };

      if (Object.prototype.hasOwnProperty.call(CONSTANTS, name)) {
        return { k: 'num', v: CONSTANTS[name] };
      }

      const fn = FUNCTIONS[name];
      if (!fn) fail(`Unknown name “${tok.raw}”`, tok);

      if (peek()?.t === '(') {
        next();
        const args = [];
        if (peek()?.t !== ')') {
          for (;;) {
            args.push(expression());
            if (isOp(',')) { next(); continue; }
            break;
          }
        }
        if (peek()?.t !== ')') fail(`Expected “)” after ${tok.raw}(`);
        next();
        if (args.length < fn.min || args.length > fn.max) {
          const want = fn.min === fn.max ? `${fn.min}` : `${fn.min}–${fn.max === Infinity ? 'many' : fn.max}`;
          fail(`${tok.raw}() takes ${want} argument${fn.max === 1 ? '' : 's'}`, tok);
        }
        return { k: 'call', name, fn, args };
      }

      // A function without parentheses: sin x, sqrt x, ln x
      if (fn.min !== 1) fail(`${tok.raw}() needs parentheses`, tok);
      const arg = power();
      return { k: 'call', name, fn, args: [arg] };
    }

    return fail('Expected a number, x, or function', tok);
  }

  const ast = expression();
  if (p < tokens.length) fail('Unexpected input', tokens[p]);
  return ast;
}

function factorial(n) {
  if (!Number.isInteger(n) || n < 0 || n > 170) return NaN;
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function build(node, k) {
  switch (node.k) {
    case 'num':
      return () => node.v;
    case 'var':
      return (x) => x;
    case 'neg': {
      const a = build(node.a, k);
      return (x) => -a(x);
    }
    case 'abs': {
      const a = build(node.a, k);
      return (x) => Math.abs(a(x));
    }
    case 'fact': {
      const a = build(node.a, k);
      return (x) => factorial(a(x));
    }
    case 'pct': {
      const a = build(node.a, k);
      return (x) => a(x) / 100;
    }
    case 'bin': {
      const a = build(node.l, k);
      const b = build(node.r, k);
      switch (node.op) {
        case '+': return (x) => a(x) + b(x);
        case '-': return (x) => a(x) - b(x);
        case '*': return (x) => a(x) * b(x);
        case '/': return (x) => a(x) / b(x);
        case '^': return (x) => Math.pow(a(x), b(x));
      }
      break;
    }
    case 'call': {
      const args = node.args.map((arg) => build(arg, k));
      const fn = node.fn;
      if (args.length === 1 && fn.fn1) {
        const a = args[0];
        return (x) => fn.fn1(a(x), k);
      }
      if (args.length === 2 && fn.fn2) {
        const [a, b] = args;
        return (x) => fn.fn2(a(x), b(x), k);
      }
      return (x) => fn.fnN(args.map((a) => a(x)));
    }
  }
  throw new GraphError('Invalid expression');
}

/**
 * Parse and compile an expression.
 * → { ok: true, fn(x) }
 * → { ok: false, error }
 */
export function compileExpression(src, { angle = 'rad' } = {}) {
  try {
    let text = normalize(src).trim();
    text = text
      .replace(/^y\s*=/i, '')
      .replace(/^f\s*\(\s*x\s*\)\s*=/i, '')
      .trim();

    if (!text) return { ok: false, error: 'Enter an expression' };

    const ast = parse(tokenize(text));
    const k = angle === 'deg' ? Math.PI / 180 : 1;
    return { ok: true, fn: build(ast, k) };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof GraphError ? e.message : 'Invalid expression'
    };
  }
}
