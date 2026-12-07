/**
 * Minimal, regex-free glob matcher for `ModelStore.list`: `*` and `?` within a path segment, `**`
 * across segments, `{a,b}` alternation (no nesting). Matching is O(pattern x path), so a hostile
 * pattern cannot trigger catastrophic backtracking.
 */
import { BbmcpError } from '../contract/errors.js';

const MAX_GLOB_CHARS = 512;
const MAX_ALTERNATIVES = 64;

export interface CompiledGlob {
  /** True when the root-relative, forward-slash path matches. */
  test(rel: string): boolean;
  /** Literal leading folders shared by the whole pattern (walk can start there); [] if none. */
  prefix: string[];
}

function expandBraces(glob: string): string[] {
  const open = glob.indexOf('{');
  if (open < 0) return [glob];
  const close = glob.indexOf('}', open);
  if (close < 0) return [glob];
  const head = glob.slice(0, open);
  const tail = glob.slice(close + 1);
  const out: string[] = [];
  for (const alt of glob.slice(open + 1, close).split(',')) {
    for (const rest of expandBraces(head + alt + tail)) {
      out.push(rest);
      if (out.length > MAX_ALTERNATIVES) {
        throw new BbmcpError('INVALID_ARGUMENT', `The glob expands to more than ${MAX_ALTERNATIVES} alternatives.`);
      }
    }
  }
  return out;
}

/** Wildcard match of one segment (`*`, `?`), iterative with single-star backtracking. */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const pc = pattern[p];
    if (pc === '*') {
      star = p++;
      mark = t;
    } else if (pc === '?' || (pc !== undefined && pc === text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/** Segment-list match where a `**` segment consumes zero or more whole segments. */
function matchSegments(pat: string[], segs: string[]): boolean {
  // reach[j]: pattern prefix consumed so far can end exactly after j path segments.
  let reach = new Array<boolean>(segs.length + 1).fill(false);
  reach[0] = true;
  for (const p of pat) {
    const next = new Array<boolean>(segs.length + 1).fill(false);
    if (p === '**') {
      let on = false;
      for (let j = 0; j <= segs.length; j++) {
        on = on || reach[j]!;
        next[j] = on;
      }
    } else {
      for (let j = 0; j < segs.length; j++) if (reach[j] && matchSegment(p, segs[j]!)) next[j + 1] = true;
    }
    reach = next;
  }
  return reach[segs.length]!;
}

/**
 * Compiles a glob relative to the root.
 * @throws BbmcpError INVALID_ARGUMENT for absolute globs, `..`, drive/stream characters, NUL or
 *   oversized patterns.
 */
export function compileGlob(glob: string, caseInsensitive: boolean): CompiledGlob {
  let g = glob.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
  if (g.length > MAX_GLOB_CHARS) throw new BbmcpError('INVALID_ARGUMENT', `The glob is longer than ${MAX_GLOB_CHARS} characters.`);
  if (g.includes('\0') || g.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/.test(g) || g.includes(':')) {
    throw new BbmcpError('INVALID_ARGUMENT', `Invalid glob "${glob}": use a relative pattern such as "**/*.bbmodel" (no "..", drive letters or leading "/").`);
  }
  if (g === '') g = '**/*.bbmodel';
  const fold = (s: string): string => (caseInsensitive ? s.toLowerCase() : s);
  const alternatives = expandBraces(fold(g)).map((a) => a.split('/').filter((s) => s !== '' && s !== '.'));
  const prefix: string[] = [];
  if (alternatives.length === 1) {
    const original = g.split('/').filter((s) => s !== '' && s !== '.');
    for (let i = 0; i < original.length - 1 && !/[*?{}]/.test(original[i]!); i++) prefix.push(original[i]!);
  }
  return {
    prefix,
    test: (rel) => {
      const segs = fold(rel).split('/');
      return alternatives.some((a) => matchSegments(a, segs));
    },
  };
}
