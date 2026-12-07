/**
 * 2D work around a WebGL capture: pixel readback conversion, blank detection, and highlight
 * tint/outline from a visibility mask. Background, floor grid and axis gizmo are the core software
 * renderer's own overlays (`fillBackground`, `drawGrid`, `drawAxisGizmo` from @bbmcp/core), drawn
 * on a core `Frame` that shares the tile's pixels, so both renderers decorate a view identically.
 */
import {
  blit,
  createImage,
  drawAxisGizmo as coreAxisGizmo,
  drawGrid,
  fillBackground,
  HIGHLIGHT_MIX,
  HIGHLIGHT_TINT,
  parseColor,
  setPixel,
  type Background,
  type Frame,
  type Image,
  type RGBA,
} from '@bbmcp/core';
import type { Box, ViewCamera } from './camera.js';

export { HIGHLIGHT_MIX, HIGHLIGHT_TINT, type Background };

/** A core overlay frame drawing straight into `tile`'s pixels (no depth: overlays here ignore it). */
function frameOf(tile: Image): Frame {
  const n = tile.width * tile.height;
  return { width: tile.width, height: tile.height, color: tile.data, depth: new Float64Array(n).fill(-Infinity), ids: new Int32Array(n).fill(-1) };
}

/**
 * Converts `gl.readPixels` output (RGBA8, rows bottom-up, premultiplied alpha: Blockbench's
 * materials blend with SRC_ALPHA over a transparent clear, so the color buffer holds color·alpha)
 * into a straight-alpha, top-down core `Image`.
 * @throws Error when the buffer does not hold width·height·4 bytes.
 */
export function readbackToImage(pixels: Uint8Array, width: number, height: number): Image {
  if (pixels.length < width * height * 4) throw new Error(`readPixels returned ${pixels.length} bytes for ${width}x${height}.`);
  const out = createImage(width, height);
  const d = out.data;
  const row = width * 4;
  for (let y = 0; y < height; y++) {
    const src = (height - 1 - y) * row;
    const dst = y * row;
    for (let x = 0; x < row; x += 4) {
      const a = pixels[src + x + 3]!;
      if (a === 0) continue; // stays transparent black
      if (a === 255) {
        d[dst + x] = pixels[src + x]!;
        d[dst + x + 1] = pixels[src + x + 1]!;
        d[dst + x + 2] = pixels[src + x + 2]!;
      } else {
        const k = 255 / a;
        d[dst + x] = Math.min(255, Math.round(pixels[src + x]! * k));
        d[dst + x + 1] = Math.min(255, Math.round(pixels[src + x + 1]! * k));
        d[dst + x + 2] = Math.min(255, Math.round(pixels[src + x + 2]! * k));
      }
      d[dst + x + 3] = a;
    }
  }
  return out;
}

/** True when every pixel is fully transparent (nothing was drawn). */
export function isBlank(img: Image): boolean {
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) return false;
  return true;
}

/** A tile filled with the background: solid color, checker or transparent (core `fillBackground`). */
export function backgroundTile(width: number, height: number, mode: Background, color: string): Image {
  const img = createImage(width, height);
  fillBackground(frameOf(img), mode, parseColor(color));
  return img;
}

/** Source-over composite of `src` onto `dst` (same size). */
export function compositeOver(dst: Image, src: Image): void {
  blit(dst, src, 0, 0, { mode: 'over' });
}

/**
 * Floor grid at y = 0, one line per block (core `drawGrid`). Drawn before the model is
 * composited, so it always sits behind the geometry (as in core).
 */
export function drawFloorGrid(tile: Image, cam: ViewCamera, bounds: Box): void {
  drawGrid(frameOf(tile), cam, bounds);
}

/** Axis gizmo in the bottom-left corner (core `drawAxisGizmo`). */
export function drawAxisGizmo(tile: Image, cam: ViewCamera): void {
  coreAxisGizmo(frameOf(tile), cam);
}

/**
 * Pixels where the highlighted elements are visible: where the full capture differs from the
 * capture with those elements hidden (any channel by more than `tolerance`). Exact for opaque
 * geometry, including occlusion by other elements.
 */
export function highlightMask(full: Image, withoutHighlighted: Image, tolerance = 2): Uint8Array {
  const mask = new Uint8Array(full.width * full.height);
  const a = full.data, b = withoutHighlighted.data;
  for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
    if (a[i + 3] === 0) continue;
    if (Math.abs(a[i]! - b[i]!) > tolerance || Math.abs(a[i + 1]! - b[i + 1]!) > tolerance || Math.abs(a[i + 2]! - b[i + 2]!) > tolerance || Math.abs(a[i + 3]! - b[i + 3]!) > tolerance) mask[p] = 1;
  }
  return mask;
}

/** Mixes the core highlight tint into the masked pixels of a capture (in place). */
export function tintMasked(img: Image, mask: Uint8Array): void {
  const d = img.data;
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    const i = p * 4;
    for (let k = 0; k < 3; k++) d[i + k] = d[i + k]! * (1 - HIGHLIGHT_MIX) + HIGHLIGHT_TINT[k]! * HIGHLIGHT_MIX;
  }
}

/** 1 px outline inside the masked shape, in the highlight color (core `drawHighlightOutline`). */
export function outlineMasked(tile: Image, mask: Uint8Array): void {
  const W = tile.width, H = tile.height;
  const at = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && mask[y * W + x] === 1;
  const color: RGBA = [HIGHLIGHT_TINT[0], HIGHLIGHT_TINT[1], HIGHLIGHT_TINT[2], 255];
  const edge: Array<[number, number]> = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (at(x, y) && (!at(x - 1, y) || !at(x + 1, y) || !at(x, y - 1) || !at(x, y + 1))) edge.push([x, y]);
    }
  }
  for (const [x, y] of edge) setPixel(tile, x, y, color);
}
