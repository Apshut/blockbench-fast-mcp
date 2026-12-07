/**
 * Ports of the small Blockbench helpers the Bedrock animation codec relies on, kept bit-for-bit
 * faithful so exported files match what Blockbench 5.2.4 writes:
 * - `invertMolang`, `processMolangReturn` (js/util/molang.ts)
 * - `exportMolang` (js/util/util.js), `Merge.molang` (js/util/util.js)
 * - `trimFloatNumber`, `Math.roundTo`, `Math.clamp` (js/util/math_util.js)
 * - `Timeline.snapTime` (js/animations/timeline.js)
 * Pure functions, no Blockbench globals.
 */

const STRING_NUM_RE = /^-?\d+(\.\d+f?)?$/;
const BRACKET_OPEN = '{([';
const BRACKET_CLOSE = '})]';

/** Blockbench `Math.clamp`: NaN and values below `min` give `min`; `max` is optional. */
export function bbClamp(value: number, min: number, max?: number): number {
  let v = value;
  if (max !== undefined && v > max) v = max;
  if (v < min || Number.isNaN(v)) v = min;
  return v;
}

/** Blockbench `Math.roundTo(num, digits)`. */
export function roundTo(num: number, digits: number): number {
  const d = Math.pow(10, digits);
  return Math.round(num * d) / d;
}

/** Blockbench `trimFloatNumber(val, 4)`: fixed 4 decimals without trailing zeros, "-0" -> "0". */
export function trimFloatNumber(val: number, maxDigits = 4): string {
  let s = val.toFixed(maxDigits);
  s = s.replace(/0+$/g, '').replace(/\.$/g, '');
  return s === '-0' ? '0' : s;
}

/** Blockbench `Timeline.snapTime(time, animation)`: rounds to the animation's frame grid (fps clamped to 1..120), never below 0. */
export function snapTime(time: number, snapping: number): number {
  const fps = bbClamp(snapping, 1, 120);
  return bbClamp(Math.round(time * fps) / fps, 0);
}

/** The keyframe key Blockbench writes (`Keyframe.getTimecodeString`): snapped, 4 decimals, always with a ".". */
export function timecodeString(time: number, snapping: number): string {
  let tc = trimFloatNumber(snapTime(time, snapping));
  if (!tc.includes('.')) tc += '.0';
  return tc;
}

/**
 * Blockbench `exportMolang`: falsy -> 0; numeric strings (JS `isNaN` coercion) -> number; other
 * strings lose their newlines; numbers pass; anything else -> 0.
 */
export function exportMolang(input: unknown): number | string {
  if (!input) return 0;
  if (typeof input === 'string') {
    if (!Number.isNaN(Number(input))) {
      const num = parseFloat(input);
      return Number.isNaN(num) ? 0 : num;
    }
    return input.replace(/\n/g, '');
  }
  if (typeof input === 'number') return input;
  return 0;
}

/**
 * Blockbench `Merge.molang` applied to one value: strings are kept (tiny scientific-notation numbers
 * such as "1.2e-17" become "0"), numbers become `roundTo(n, 9).toString()`, anything else is
 * `undefined` (the caller keeps its default).
 */
export function mergeMolang(value: unknown): string | undefined {
  if (typeof value === 'string') return value.includes('e') ? value.replace(/-?\d\.\d+e-\d\d/g, '0') : value;
  if (typeof value === 'number') return roundTo(value, 9).toString();
  return undefined;
}

/** Blockbench `processMolangReturn`: applies `callback` to the returned expression of a Molang script. */
export function processMolangReturn(molang: string, callback: (expression: string) => string | number): string {
  if (molang.includes('return ')) {
    return molang.replace(/return (.+?)(;|$)/g, (_m: string, expression: string, end: string) => `return ${callback(expression)}${end}`);
  }
  const trimmed = molang.replace(/;+$/, '');
  const last = trimmed.lastIndexOf(';');
  if (last === -1) {
    if (trimmed.includes('=')) return trimmed + ';' + callback('');
    return String(callback(trimmed));
  }
  const before = trimmed.substring(0, last);
  const after = trimmed.substring(last + 1);
  if (after.includes('=')) return trimmed + ';' + callback('');
  return before + ';' + callback(after);
}

/**
 * Blockbench `invertMolang`: negates a number, a numeric string, or the result of a Molang
 * expression by rewriting its leading signs (Bedrock X/Y mirroring of position and rotation).
 */
export function invertMolang(molang: number): number;
export function invertMolang(molang: string): string;
export function invertMolang(molang: number | string): number | string;
export function invertMolang(molang: number | string): number | string {
  if (typeof molang === 'number') return -molang;
  if (molang === '' || molang === '0') return molang;
  if (STRING_NUM_RE.test(molang)) return (-parseFloat(molang)).toString();
  return processMolangReturn(molang, (expression) => {
    let invert = true;
    let depth = 0;
    let lastOperator: string | undefined;
    let result = '';
    for (const char of expression) {
      if (!depth) {
        let operator: string | undefined;
        let hadInput = true;
        if (char === '-' && lastOperator !== '*' && lastOperator !== '/') {
          if (!invert && !lastOperator) result += '+';
          invert = false;
          continue;
        } else if (char === ' ' || char === '\n') {
          hadInput = false;
        } else if (char === '+' && lastOperator !== '*' && lastOperator !== '/') {
          result += '-';
          invert = false;
          continue;
        } else if ('?:'.includes(char)) {
          invert = true;
          operator = char;
        } else if (invert) {
          result += '-';
          invert = false;
        } else if ('+-*/&|'.includes(char)) {
          operator = char;
        }
        if (hadInput) lastOperator = operator;
      }
      if (BRACKET_OPEN.includes(char)) depth++;
      else if (BRACKET_CLOSE.includes(char)) depth--;
      result += char;
    }
    return result;
  });
}

/** Dotted-version compare used for `meta.format_version` (Blockbench `VersionUtil.compare(a, '<', b)`). */
export function versionLess(a: string, b: string): boolean {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}
