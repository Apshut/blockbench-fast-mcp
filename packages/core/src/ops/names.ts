/**
 * Left/right name handling for mirrored copies (add_tree `mirror`, the `mirror` op).
 *
 * Recognised side markers (case is preserved when swapping):
 * - suffixes after a separator `_`, `.`, `-` or space: `l`/`r`, `left`/`right` (`arm_l`, `leg.R`, `ear-left`);
 * - camelCase suffixes `Left`/`Right` (`armLeft`);
 * - prefixes `left`/`right` followed by a separator or an upper-case letter (`left_arm`, `leftArm`,
 *   the Bedrock vanilla style), and `l_`/`r_`.
 */

/** Left or right marker of a name. */
export type Side = 'l' | 'r';

interface SideMatch {
  side: Side;
  /** Name with the marker replaced by the opposite side. */
  swapped: string;
}

const SUFFIX = /^(.*[^_.\-\s])([_.\-\s])(l|r|left|right)$/i;
const CAMEL_SUFFIX = /^(.*[a-z0-9])(Left|Right|LEFT|RIGHT)$/;
const PREFIX = /^(left|right|Left|Right|LEFT|RIGHT)([_.\-\s]|(?=[A-Z0-9]))(.+)$/;
const SHORT_PREFIX = /^(l|r)([_.\-])(.+)$/i;

function opposite(token: string): string {
  const lower = token.toLowerCase();
  const swapped = lower === 'l' ? 'r' : lower === 'r' ? 'l' : lower === 'left' ? 'right' : 'left';
  if (token === token.toUpperCase()) return swapped.toUpperCase();
  if (token[0] === token[0]!.toUpperCase()) return swapped[0]!.toUpperCase() + swapped.slice(1);
  return swapped;
}

function sideOfToken(token: string): Side {
  return token.toLowerCase().startsWith('l') ? 'l' : 'r';
}

function matchSide(name: string): SideMatch | undefined {
  let m = SUFFIX.exec(name);
  if (m) return { side: sideOfToken(m[3]!), swapped: m[1]! + m[2]! + opposite(m[3]!) };
  m = CAMEL_SUFFIX.exec(name);
  if (m) return { side: sideOfToken(m[2]!), swapped: m[1]! + opposite(m[2]!) };
  m = PREFIX.exec(name);
  if (m) return { side: sideOfToken(m[1]!), swapped: opposite(m[1]!) + m[2]! + m[3]! };
  m = SHORT_PREFIX.exec(name);
  if (m) return { side: sideOfToken(m[1]!), swapped: opposite(m[1]!) + m[2]! + m[3]! };
  return undefined;
}

/** Side encoded in a name (`arm_l` → 'l', `rightLeg` → 'r'), or undefined. */
export function sideOf(name: string): Side | undefined {
  return matchSide(name)?.side;
}

/** Name with its side marker swapped (`arm_l` → `arm_r`), or undefined when it has none. */
export function swapSide(name: string): string | undefined {
  return matchSide(name)?.swapped;
}

/** Name of the mirrored copy: side marker swapped, else `<name>_r`. */
export function mirroredName(name: string): string {
  return swapSide(name) ?? `${name}_r`;
}

/**
 * Name for a node of the original half of an add_tree mirror pair whose subtree is on `side`:
 * unchanged if it has a side marker, else `<name>_<side>`.
 */
export function sideName(name: string, side: Side): string {
  return matchSide(name) ? name : `${name}_${side}`;
}
