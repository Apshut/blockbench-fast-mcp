/**
 * Shading-ramp generation in OKLCH (Ottosson, https://bottosson.github.io/posts/oklab/).
 * Pure and deterministic.
 */
import { BbmcpError } from '../contract/errors.js';
import { formatColor, parseColor, type RGBA } from '../image/image.js';

type Vec3 = [number, number, number];

/** OKLCH hue (degrees) that reads as a cool shadow tint (blue/violet). */
const SHADOW_HUE = 265;
/** OKLCH hue (degrees) that reads as a warm highlight tint (yellow). */
const HIGHLIGHT_HUE = 95;
/** Total OKLab lightness spread of a ramp at contrast 1. */
const MAX_LIGHTNESS_SPREAD = 0.7;
/** Tones stay inside this lightness window so the darkest is not pure black nor the lightest pure white. */
const L_MIN = 0.08;
const L_MAX = 0.97;
/** Fraction of chroma removed at the extremes of the ramp. */
const EXTREME_DESATURATION = 0.2;

const srgbToLinear = (v: number): number => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const linearToSrgb = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function rgbToOklab(r: number, g: number, b: number): Vec3 {
  const lr = srgbToLinear(r), lg = srgbToLinear(g), lb = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Linear sRGB (unclamped) of an OKLab color. */
function oklabToLinear(L: number, a: number, b: number): Vec3 {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const inGamut = (v: Vec3): boolean => v.every((c) => c >= -1e-4 && c <= 1 + 1e-4);

/** OKLCH → 8-bit sRGB; chroma is reduced until the color fits the sRGB gamut. */
function oklchToRgb(L: number, C: number, hueDeg: number): [number, number, number] {
  const h = (hueDeg * Math.PI) / 180;
  const at = (chroma: number) => oklabToLinear(L, chroma * Math.cos(h), chroma * Math.sin(h));
  let lin = at(C);
  if (!inGamut(lin)) {
    let lo = 0, hi = C;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(at(mid))) lo = mid;
      else hi = mid;
    }
    lin = at(lo);
  }
  const to8 = (c: number) => Math.round(Math.min(1, Math.max(0, linearToSrgb(Math.min(1, Math.max(0, c))))) * 255);
  return [to8(lin[0]), to8(lin[1]), to8(lin[2])];
}

/** Rotates `hue` toward `target` by at most `maxDeg`, along the shorter arc. */
function rotateToward(hue: number, target: number, maxDeg: number): number {
  const diff = ((target - hue + 540) % 360) - 180;
  return hue + Math.sign(diff) * Math.min(Math.abs(diff), maxDeg);
}

/**
 * Pure ramp generator used by the `ramp` op.
 *
 * Works in OKLCH. The base color sits at tone index `floor((tones-1)/2)`; lightness is spread
 * evenly over `contrast * 0.7` (OKLab L) and the whole window is slid to stay within [0.08, 0.97].
 * Tones darker than the base rotate their hue toward violet-blue, lighter ones toward yellow, by up
 * to `hueShift` degrees at the ends; chroma drops by up to 20 % at the ends and is reduced as
 * needed to stay in sRGB.
 *
 * @param base `#rgb`/`#rrggbb` (alpha ignored)
 * @param tones 3..5
 * @param hueShift degrees, 0..60
 * @param contrast 0.1..1
 * @returns `tones` colors "#rrggbb", darkest first
 * @throws BbmcpError INVALID_ARGUMENT for a bad base color or out-of-range numbers
 */
export function makeRamp(base: string, tones: number, hueShift: number, contrast: number): string[] {
  if (!Number.isInteger(tones) || tones < 3 || tones > 5) {
    throw new BbmcpError('INVALID_ARGUMENT', `Ramp tones must be an integer from 3 to 5, got ${tones}.`);
  }
  if (!(hueShift >= 0 && hueShift <= 60)) throw new BbmcpError('INVALID_ARGUMENT', `hue_shift must be 0..60 degrees, got ${hueShift}.`);
  if (!(contrast >= 0.1 && contrast <= 1)) throw new BbmcpError('INVALID_ARGUMENT', `contrast must be 0.1..1, got ${contrast}.`);
  const [r, g, b]: RGBA = parseColor(base);
  const [L0, a0, b0] = rgbToOklab(r, g, b);
  const chroma = Math.hypot(a0, b0);
  const hue = ((Math.atan2(b0, a0) * 180) / Math.PI + 360) % 360;

  const step = (contrast * MAX_LIGHTNESS_SPREAD) / (tones - 1);
  const baseIndex = Math.floor((tones - 1) / 2);
  let bottom = L0 - baseIndex * step;
  const top = () => bottom + (tones - 1) * step;
  if (bottom < L_MIN) bottom = L_MIN;
  else if (top() > L_MAX) bottom = Math.max(L_MIN, L_MAX - (tones - 1) * step);
  const reach = Math.max(baseIndex, tones - 1 - baseIndex);

  const out: string[] = [];
  for (let k = 0; k < tones; k++) {
    const rel = (k - baseIndex) / reach; // -1 .. 1, 0 at the base
    const exact = k === baseIndex && Math.abs(bottom + baseIndex * step - L0) < 1e-9;
    if (exact) {
      out.push(formatColor([r, g, b, 255]));
      continue;
    }
    const L = bottom + k * step;
    const h = rel === 0 ? hue : rotateToward(hue, rel < 0 ? SHADOW_HUE : HIGHLIGHT_HUE, hueShift * Math.abs(rel));
    const c = chroma * (1 - EXTREME_DESATURATION * Math.abs(rel));
    const [cr, cg, cb] = oklchToRgb(L, c, h);
    out.push(formatColor([cr, cg, cb, 255]));
  }
  return out;
}
