import type { BbModel } from './types.js';

export interface SerializeOptions {
  /**
   * Indentation. Blockbench writes tab-indented JSON unless "Minify .bbmodel" is on.
   * Use `0` / `''` for minified output. Default `'\t'`.
   */
  indent?: string | number;
}

/**
 * Serializes a canonical in-memory model (as produced by {@link parseBbmodel} and kept by
 * `ModelDoc`) to `.bbmodel` text, in the layout Blockbench 5.x writes: top-level `groups` array +
 * outliner of uuid strings / `{uuid, isOpen, children}` nodes.
 *
 * Key order is the insertion order of the in-memory objects, so unknown keys stay where they were.
 * `meta.format_version` is NOT rewritten: a file parsed from 4.x keeps its version so Blockbench
 * still applies its legacy animation conversions on load (see docs/DECISIONS.md).
 *
 * Guarantees: `parseBbmodel(serializeBbmodel(m)).model` deep-equals `m`, and
 * `serializeBbmodel(parseBbmodel(serializeBbmodel(m)).model) === serializeBbmodel(m)`.
 */
export function serializeBbmodel(model: BbModel, options: SerializeOptions = {}): string {
  const indent = options.indent === undefined ? '\t' : options.indent;
  return hasNonFinite(model) ? JSON.stringify(model, jsonReplacer, indent || undefined) : JSON.stringify(model, null, indent || undefined);
}

/** Canonical compact JSON (no whitespace) used for hashing / revisions. */
export function canonicalJson(model: BbModel): string {
  return hasNonFinite(model) ? JSON.stringify(model, jsonReplacer) : JSON.stringify(model);
}

/**
 * True when a NaN/Infinity number occurs anywhere in `value`. A replacer function disables
 * JSON.stringify's fast path (about 2.5x slower on a 2 MB model), and it is only needed for these:
 * `-0` already serializes as `0` natively. So the replacer runs only when this cheap scan finds one.
 */
export function hasNonFinite(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length) {
    const x = stack.pop();
    if (Array.isArray(x)) {
      for (let i = 0; i < x.length; i++) {
        const e: unknown = x[i];
        if (typeof e === 'number') {
          if (!Number.isFinite(e)) return true;
        } else if (e !== null && typeof e === 'object') stack.push(e);
      }
    } else if (x !== null && typeof x === 'object') {
      for (const k in x) {
        const e: unknown = (x as Record<string, unknown>)[k];
        if (typeof e === 'number') {
          if (!Number.isFinite(e)) return true;
        } else if (e !== null && typeof e === 'object') stack.push(e);
      }
    } else if (typeof x === 'number' && !Number.isFinite(x)) return true;
  }
  return false;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0;
    if (Object.is(value, -0)) return 0;
  }
  return value;
}
