import { BbmcpError } from '../contract/errors.js';

/**
 * Straight (non-premultiplied) RGBA8 image, row-major, top-left origin.
 * `data.length === width * height * 4`.
 */
export interface Image {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** RGBA color, each channel 0..255. */
export type RGBA = [number, number, number, number];

/** Hard cap on image dimensions accepted anywhere (hostile files, op arguments). */
export const MAX_IMAGE_SIDE = 4096;

/** Creates an image filled with `fill` (default fully transparent). */
export function createImage(width: number, height: number, fill: RGBA = [0, 0, 0, 0]): Image {
  checkSize(width, height);
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill[0] || fill[1] || fill[2] || fill[3]) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = fill[0];
      data[i + 1] = fill[1];
      data[i + 2] = fill[2];
      data[i + 3] = fill[3];
    }
  }
  return { width, height, data };
}

export function cloneImage(img: Image): Image {
  return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
}

export function inBounds(img: Image, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < img.width && y < img.height;
}

/** Pixel at integer (x, y); out-of-bounds returns transparent black. */
export function getPixel(img: Image, x: number, y: number): RGBA {
  if (!inBounds(img, x, y)) return [0, 0, 0, 0];
  const i = (y * img.width + x) * 4;
  const d = img.data;
  return [d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!];
}

/** Overwrites the pixel at integer (x, y); out-of-bounds writes are ignored. */
export function setPixel(img: Image, x: number, y: number, c: RGBA): void {
  if (!inBounds(img, x, y)) return;
  const i = (y * img.width + x) * 4;
  img.data[i] = c[0];
  img.data[i + 1] = c[1];
  img.data[i + 2] = c[2];
  img.data[i + 3] = c[3];
}

/** Source-over alpha blend of `c` onto the pixel at (x, y). */
export function blendPixel(img: Image, x: number, y: number, c: RGBA): void {
  if (!inBounds(img, x, y)) return;
  const a = c[3] / 255;
  if (a >= 1) return setPixel(img, x, y, c);
  if (a <= 0) return;
  const i = (y * img.width + x) * 4;
  const d = img.data;
  const da = d[i + 3]! / 255;
  const oa = a + da * (1 - a);
  for (let k = 0; k < 3; k++) {
    d[i + k] = oa > 0 ? (c[k]! * a + d[i + k]! * da * (1 - a)) / oa : 0;
  }
  d[i + 3] = oa * 255;
}

/** Fills the rectangle [x, x+w) x [y, y+h) (clipped) with `c` (overwrite, no blending). */
export function fillRect(img: Image, x: number, y: number, w: number, h: number, c: RGBA): void {
  const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(img.width, Math.floor(x + w)), y1 = Math.min(img.height, Math.floor(y + h));
  for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) setPixel(img, xx, yy, c);
}

export interface BlitOptions {
  /** Source rectangle (default: whole source). */
  sx?: number;
  sy?: number;
  sw?: number;
  sh?: number;
  /** `copy` overwrites destination pixels (default); `over` alpha-blends. */
  mode?: 'copy' | 'over';
}

/** Copies (or blends) a source rectangle into `dst` at (dx, dy). Clipped on both sides. */
export function blit(dst: Image, src: Image, dx: number, dy: number, opts: BlitOptions = {}): void {
  const sx = opts.sx ?? 0, sy = opts.sy ?? 0;
  const sw = opts.sw ?? src.width - sx, sh = opts.sh ?? src.height - sy;
  const over = opts.mode === 'over';
  for (let y = 0; y < sh; y++) {
    const syy = sy + y, dyy = dy + y;
    if (syy < 0 || syy >= src.height || dyy < 0 || dyy >= dst.height) continue;
    for (let x = 0; x < sw; x++) {
      const sxx = sx + x, dxx = dx + x;
      if (sxx < 0 || sxx >= src.width || dxx < 0 || dxx >= dst.width) continue;
      const si = (syy * src.width + sxx) * 4;
      const c: RGBA = [src.data[si]!, src.data[si + 1]!, src.data[si + 2]!, src.data[si + 3]!];
      if (over) blendPixel(dst, dxx, dyy, c);
      else setPixel(dst, dxx, dyy, c);
    }
  }
}

/** Nearest-neighbor resize to exactly `width` x `height`. */
export function scaleNearest(src: Image, width: number, height: number): Image {
  checkSize(width, height);
  const out = createImage(width, height);
  const d = out.data, s = src.data;
  for (let y = 0; y < height; y++) {
    const sy = Math.min(src.height - 1, Math.floor((y * src.height) / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(src.width - 1, Math.floor((x * src.width) / width));
      const si = (sy * src.width + sx) * 4, di = (y * width + x) * 4;
      d[di] = s[si]!;
      d[di + 1] = s[si + 1]!;
      d[di + 2] = s[si + 2]!;
      d[di + 3] = s[si + 3]!;
    }
  }
  return out;
}

/** Integer nearest-neighbor upscale by `factor` (≥ 1). */
export function scaleBy(src: Image, factor: number): Image {
  const f = Math.max(1, Math.floor(factor));
  return scaleNearest(src, src.width * f, src.height * f);
}

/** Copies a sub-rectangle into a new image (clipped to the source). */
export function crop(src: Image, x: number, y: number, w: number, h: number): Image {
  const out = createImage(Math.max(1, w), Math.max(1, h));
  blit(out, src, 0, 0, { sx: x, sy: y, sw: w, sh: h });
  return out;
}

/** True when both images have the same size and identical bytes. */
export function imagesEqual(a: Image, b: Image): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) return false;
  return true;
}

/**
 * Fraction (0..1) of pixels whose max channel difference exceeds `tolerance` (0..255).
 * Used by golden-image tests. Images of different sizes differ completely (returns 1).
 */
export function diffRatio(a: Image, b: Image, tolerance = 0): number {
  if (a.width !== b.width || a.height !== b.height) return 1;
  let bad = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    let m = 0;
    for (let k = 0; k < 4; k++) m = Math.max(m, Math.abs(a.data[i + k]! - b.data[i + k]!));
    if (m > tolerance) bad++;
  }
  return bad / (a.width * a.height);
}

/**
 * Parses a color: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` (case-insensitive) or `transparent`.
 * @throws BbmcpError INVALID_ARGUMENT
 */
export function parseColor(s: string): RGBA {
  const t = s.trim().toLowerCase();
  if (t === 'transparent') return [0, 0, 0, 0];
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(t);
  if (!m) throw new BbmcpError('INVALID_ARGUMENT', `Invalid color "${s}".`, { hint: 'Use "#rrggbb", "#rrggbbaa" or "transparent".' });
  let h = m[1]!;
  if (h.length <= 4) h = [...h].map((c) => c + c).join('');
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h.length === 8 ? n(6) : 255];
}

/** Formats a color as `#rrggbb` (alpha 255) or `#rrggbbaa`. */
export function formatColor(c: RGBA): string {
  const hex = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
  return '#' + hex(c[0]) + hex(c[1]) + hex(c[2]) + (c[3] === 255 ? '' : hex(c[3]));
}

function checkSize(w: number, h: number): void {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) {
    throw new BbmcpError('LIMIT_EXCEEDED', `Image size ${w}x${h} is invalid (1..${MAX_IMAGE_SIDE} px per side).`);
  }
}
