/**
 * A small Molang evaluator for previews: what Blockbench's `Animator.MolangParser` computes for the
 * keyframe values agents write (arithmetic, comparisons, `?:`, `??`, `math.*` in degrees,
 * `query.anim_time` / `query.life_time`, temporary variables, `return`). Anything else evaluates to
 * 0, like an unknown query in Blockbench, and is reported through `unknown` so the caller can say
 * that a preview may differ. Pure, no `eval`.
 */

/** Values the evaluator knows. */
export interface MolangContext {
  /** `query.anim_time`: the animation time in seconds. */
  anim_time: number;
  /** `query.life_time`: the timeline time in seconds. */
  life_time: number;
}

/** Names (lower case) that evaluated as 0 because they are not known, and parse failures. */
export type MolangNotes = Set<string>;

type Node =
  | { k: 'num'; v: number }
  | { k: 'id'; name: string }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'un'; op: string; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'cond'; c: Node; a: Node; b: Node | null };

type Stmt = { k: 'ret'; e: Node } | { k: 'set'; name: string; e: Node } | { k: 'expr'; e: Node };

const TOKEN = /\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)f?|([a-z_][a-z0-9_.]*)|(&&|\|\||==|!=|<=|>=|\?\?|[-+*/<>!?:(),;=])|('[^']*'))/iy;

class ParseError extends Error {}

function tokenize(src: string): string[] {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(src);
    if (!m) throw new ParseError(`unexpected "${src.slice(pos).trim().slice(0, 12)}"`);
    out.push(m[1] !== undefined ? `#${m[1]}` : m[2] !== undefined ? m[2].toLowerCase() : m[3] ?? m[4]!);
    pos = TOKEN.lastIndex;
  }
  return out;
}

class Parser {
  private i = 0;
  constructor(private readonly t: string[]) {}

  program(): Stmt[] {
    const out: Stmt[] = [];
    while (this.i < this.t.length) {
      if (this.eat(';')) continue;
      if (this.peek() === 'return') {
        this.i++;
        out.push({ k: 'ret', e: this.expr() });
      } else if (this.isIdent(this.peek()) && this.t[this.i + 1] === '=') {
        const name = this.t[this.i]!;
        this.i += 2;
        out.push({ k: 'set', name: alias(name), e: this.expr() });
      } else out.push({ k: 'expr', e: this.expr() });
      if (this.i < this.t.length && !this.eat(';')) throw new ParseError(`unexpected "${this.peek()}"`);
    }
    return out;
  }

  private peek(): string | undefined {
    return this.t[this.i];
  }

  private eat(tok: string): boolean {
    if (this.t[this.i] === tok) {
      this.i++;
      return true;
    }
    return false;
  }

  private isIdent(tok: string | undefined): boolean {
    return tok !== undefined && /^[a-z_]/.test(tok);
  }

  private expr(): Node {
    const c = this.binary(0);
    if (this.eat('?')) {
      const a = this.expr();
      const b = this.eat(':') ? this.expr() : null;
      return { k: 'cond', c, a, b };
    }
    return c;
  }

  private static readonly LEVELS: string[][] = [['??'], ['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/']];

  private binary(level: number): Node {
    if (level >= Parser.LEVELS.length) return this.unary();
    let a = this.binary(level + 1);
    for (;;) {
      const op = this.peek();
      if (op === undefined || !Parser.LEVELS[level]!.includes(op)) return a;
      this.i++;
      a = { k: 'bin', op, a, b: this.binary(level + 1) };
    }
  }

  private unary(): Node {
    const op = this.peek();
    if (op === '-' || op === '!' || op === '+') {
      this.i++;
      return { k: 'un', op, a: this.unary() };
    }
    return this.primary();
  }

  private primary(): Node {
    const tok = this.t[this.i++];
    if (tok === undefined) throw new ParseError('unexpected end');
    if (tok.startsWith('#')) return { k: 'num', v: Number(tok.slice(1)) };
    if (tok.startsWith("'")) return { k: 'num', v: 0 };
    if (tok === '(') {
      const e = this.expr();
      if (!this.eat(')')) throw new ParseError('missing ")"');
      return e;
    }
    if (this.isIdent(tok)) {
      if (this.eat('(')) {
        const args: Node[] = [];
        if (!this.eat(')')) {
          do args.push(this.expr());
          while (this.eat(','));
          if (!this.eat(')')) throw new ParseError('missing ")"');
        }
        return { k: 'call', name: alias(tok), args };
      }
      return { k: 'id', name: alias(tok) };
    }
    throw new ParseError(`unexpected "${tok}"`);
  }
}

/** Long forms of the Molang namespace shortcuts (q. v. t. c.). */
function alias(name: string): string {
  return name.replace(/^q\./, 'query.').replace(/^v\./, 'variable.').replace(/^t\./, 'temp.').replace(/^c\./, 'context.');
}

const DEG = Math.PI / 180;
const MATH: Record<string, (...a: number[]) => number> = {
  'math.abs': Math.abs,
  'math.acos': (x) => Math.acos(x) / DEG,
  'math.asin': (x) => Math.asin(x) / DEG,
  'math.atan': (x) => Math.atan(x) / DEG,
  'math.atan2': (y, x) => Math.atan2(y, x) / DEG,
  'math.ceil': Math.ceil,
  'math.clamp': (x, lo, hi) => Math.min(Math.max(x, lo), hi),
  'math.cos': (x) => Math.cos(x * DEG),
  'math.sin': (x) => Math.sin(x * DEG),
  'math.exp': Math.exp,
  'math.floor': Math.floor,
  'math.hermite_blend': (x) => 3 * x * x - 2 * x * x * x,
  'math.lerp': (a, b, t) => a + (b - a) * t,
  'math.lerprotate': (a, b, t) => {
    const d = ((((b - a) % 360) + 540) % 360) - 180;
    return a + d * t;
  },
  'math.ln': Math.log,
  'math.max': Math.max,
  'math.min': Math.min,
  'math.min_angle': (x) => ((((x + 180) % 360) + 360) % 360) - 180,
  'math.mod': (a, b) => a % b,
  'math.pow': Math.pow,
  'math.round': Math.round,
  'math.sqrt': Math.sqrt,
  'math.trunc': Math.trunc,
};

function run(stmts: Stmt[], ctx: MolangContext, notes: MolangNotes | undefined): number {
  const vars = new Map<string, number>();
  const ev = (n: Node): number => {
    switch (n.k) {
      case 'num':
        return n.v;
      case 'id': {
        const name = n.name;
        if (name === 'query.anim_time') return ctx.anim_time;
        if (name === 'query.life_time') return ctx.life_time;
        if (name === 'math.pi') return Math.PI;
        if (name === 'true') return 1;
        if (name === 'false' || name === 'this') return 0;
        const v = vars.get(name);
        if (v !== undefined) return v;
        notes?.add(name);
        return 0;
      }
      case 'call': {
        const f = MATH[n.name];
        if (!f) {
          notes?.add(n.name + '()');
          return 0;
        }
        return f(...n.args.map(ev));
      }
      case 'un': {
        const a = ev(n.a);
        return n.op === '-' ? -a : n.op === '!' ? (a ? 0 : 1) : a;
      }
      case 'bin': {
        if (n.op === '&&') return ev(n.a) && ev(n.b) ? 1 : 0;
        if (n.op === '||') return ev(n.a) || ev(n.b) ? 1 : 0;
        if (n.op === '??') {
          const a = ev(n.a);
          return a !== 0 ? a : ev(n.b);
        }
        const a = ev(n.a), b = ev(n.b);
        switch (n.op) {
          case '+': return a + b;
          case '-': return a - b;
          case '*': return a * b;
          case '/': return a / b;
          case '<': return a < b ? 1 : 0;
          case '<=': return a <= b ? 1 : 0;
          case '>': return a > b ? 1 : 0;
          case '>=': return a >= b ? 1 : 0;
          case '==': return a === b ? 1 : 0;
          default: return a !== b ? 1 : 0;
        }
      }
      case 'cond':
        return ev(n.c) ? ev(n.a) : n.b ? ev(n.b) : 0;
    }
  };
  if (stmts.length === 1 && stmts[0]!.k === 'expr') return ev(stmts[0]!.e);
  for (const s of stmts) {
    if (s.k === 'ret') return ev(s.e);
    if (s.k === 'set') vars.set(s.name, ev(s.e));
    else ev(s.e);
  }
  return 0;
}

const compiled = new Map<string, Stmt[] | ParseError>();
const MAX_CACHE = 2000;
/** Longer scripts are not evaluated (keyframe values are short; this bounds parser recursion). */
const MAX_SCRIPT = 4000;

/** Parses a Molang script, or returns the parse error message. */
export function checkMolang(src: string): string | null {
  const c = compile(src);
  return c instanceof ParseError ? c.message : null;
}

function compile(src: string): Stmt[] | ParseError {
  let c = compiled.get(src);
  if (c) return c;
  try {
    c = new Parser(tokenize(src)).program();
  } catch (e) {
    // A RangeError (stack overflow on absurd nesting) is a parse failure too.
    c = e instanceof ParseError ? e : new ParseError(e instanceof Error ? e.message : String(e));
  }
  if (compiled.size >= MAX_CACHE) compiled.clear();
  compiled.set(src, c);
  return c;
}

/**
 * Value of a keyframe value string: a plain number, or a Molang script evaluated in `ctx`.
 * Unknown names and unparsable scripts give 0 and are added to `notes`; non-finite results give 0.
 */
export function evalMolang(src: string | undefined, ctx: MolangContext, notes?: MolangNotes): number {
  if (src === undefined) return 0;
  const s = src.trim();
  if (!s) return 0;
  const n = Number(s);
  if (Number.isFinite(n)) return n;
  const short = s.length > 40 ? s.slice(0, 37) + '...' : s;
  if (s.length > MAX_SCRIPT) {
    notes?.add(`too long "${short}"`);
    return 0;
  }
  const c = compile(s.replace(/\r?\n/g, ' '));
  if (c instanceof ParseError) {
    notes?.add(`unparsable "${short}"`);
    return 0;
  }
  let v: number;
  try {
    v = run(c, ctx, notes);
  } catch {
    // Nesting deep enough to overflow the stack (a value loaded from a file, never one written by animation_edit).
    notes?.add(`too deep "${short}"`);
    return 0;
  }
  return Number.isFinite(v) ? v : 0;
}
