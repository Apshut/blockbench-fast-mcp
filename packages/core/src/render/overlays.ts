/**
 * Per-view overlays: background, floor grid, axis gizmo, bounding boxes, element labels and the
 * highlight outline. Everything is deterministic and drawn in fixed colors.
 */
import type { Vec3 } from '../bbmodel/types.js';
import type { AABB } from '../doc/math.js';
import { boxCorners } from '../doc/math.js';
import type { RGBA } from '../image/image.js';
import type { Camera } from './camera.js';
import { drawTextRgba, measureText } from './font.js';
import { blendFramePixel, compositeLayer, createFrame, drawLine2D, drawLine3D, HIGHLIGHT_TINT, type Frame } from './raster.js';
import type { Scene } from './scene.js';

/** Grid cell size: one Minecraft block. */
export const BLOCK = 16;

const CHECKER_CELL = 8;
const CHECKER_LIGHT: RGBA = [0x8a, 0x8d, 0x93, 255];
const CHECKER_DARK: RGBA = [0x6b, 0x6e, 0x74, 255];
const GRID_COLOR: RGBA = [255, 255, 255, 255];
const GRID_ALPHA = 0.16;
const GRID_AXIS_ALPHA = 0.6;
export const AXIS_COLORS: Readonly<Record<'x' | 'y' | 'z', RGBA>> = {
  x: [232, 72, 72, 255],
  y: [92, 200, 80, 255],
  z: [72, 132, 240, 255],
};
const BOUNDS_COLOR: RGBA = [255, 214, 64, 235];
const HIGHLIGHT_LINE: RGBA = [HIGHLIGHT_TINT[0], HIGHLIGHT_TINT[1], HIGHLIGHT_TINT[2], 255];
const LABEL_BACK: RGBA = [0, 0, 0, 170];
const LABEL_TEXT: RGBA = [255, 255, 255, 255];
const MAX_LABELS = 64;
const MIN_LABEL_PIXELS = 6;
const MAX_LABEL_CHARS = 24;

export type Background = 'transparent' | 'checker' | 'solid';

/** Fills the frame with the background (solid color, checker, or fully transparent). */
export function fillBackground(frame: Frame, mode: Background, color: RGBA): void {
  const d = frame.color;
  for (let y = 0; y < frame.height; y++) {
    for (let x = 0; x < frame.width; x++) {
      const c: RGBA =
        mode === 'transparent'
          ? [0, 0, 0, 0]
          : mode === 'checker'
            ? ((Math.floor(x / CHECKER_CELL) + Math.floor(y / CHECKER_CELL)) & 1 ? CHECKER_DARK : CHECKER_LIGHT)
            : color;
      const i = (y * frame.width + x) * 4;
      d[i] = c[0];
      d[i + 1] = c[1];
      d[i + 2] = c[2];
      d[i + 3] = c[3];
    }
  }
}

/** Font scale for a tile of `size` px (2 from 384 px up, else 1). */
export function textScaleFor(size: number): number {
  return size >= 384 ? 2 : 1;
}

/**
 * Floor grid at y = 0, one line per block (16 px), covering `bounds` plus one block, drawn
 * before the geometry (so it always sits behind it). Lines on x = 0 / z = 0 are tinted with
 * the X (red) and Z (blue) axis colors, like Blockbench's grid.
 */
export function drawGrid(frame: Frame, cam: Camera, bounds: AABB): void {
  const x0 = Math.floor(bounds.min[0] / BLOCK) * BLOCK - BLOCK;
  const x1 = Math.ceil(bounds.max[0] / BLOCK) * BLOCK + BLOCK;
  const z0 = Math.floor(bounds.min[2] / BLOCK) * BLOCK - BLOCK;
  const z1 = Math.ceil(bounds.max[2] / BLOCK) * BLOCK + BLOCK;
  const cells = Math.max((x1 - x0) / BLOCK, (z1 - z0) / BLOCK);
  const step = BLOCK * Math.max(1, Math.ceil(cells / 64));
  // Lines go to separate opaque layers, composited once: overlapping lines (edge-on views) do
  // not accumulate alpha.
  const plain = createFrame(frame.width, frame.height);
  const axes = createFrame(frame.width, frame.height);
  for (let x = Math.ceil(x0 / step) * step; x <= x1; x += step) {
    drawLine3D(x === 0 ? axes : plain, cam, [x, 0, z0], [x, 0, z1], x === 0 ? AXIS_COLORS.z : GRID_COLOR, 'none');
  }
  for (let z = Math.ceil(z0 / step) * step; z <= z1; z += step) {
    drawLine3D(z === 0 ? axes : plain, cam, [x0, 0, z], [x1, 0, z], z === 0 ? AXIS_COLORS.x : GRID_COLOR, 'none');
  }
  compositeLayer(frame, plain, GRID_ALPHA);
  compositeLayer(frame, axes, GRID_AXIS_ALPHA);
}

/** Axis gizmo in the bottom-left corner: X red, Y green, Z blue, far axes drawn first. */
export function drawAxisGizmo(frame: Frame, cam: Camera): void {
  const size = Math.min(frame.width, frame.height);
  const len = Math.max(12, Math.round(size * 0.07));
  const scale = textScaleFor(size);
  const glyph = measureText('X', scale);
  // Room for an axis of length `len` plus its letter in every direction.
  const pad = Math.max(4, Math.round(len * 0.25));
  const ox = pad + len + glyph.width * 2, oy = frame.height - pad - len - glyph.height * 2;
  const thick = len >= 24 ? 2 : 1;
  const axes: Array<{ name: 'x' | 'y' | 'z'; v: Vec3 }> = [
    { name: 'x', v: [1, 0, 0] },
    { name: 'y', v: [0, 1, 0] },
    { name: 'z', v: [0, 0, 1] },
  ];
  const items = axes.map((a) => ({
    ...a,
    sx: a.v[0] * cam.right[0] + a.v[1] * cam.right[1] + a.v[2] * cam.right[2],
    sy: -(a.v[0] * cam.up[0] + a.v[1] * cam.up[1] + a.v[2] * cam.up[2]),
    depth: a.v[0] * cam.fwd[0] + a.v[1] * cam.fwd[1] + a.v[2] * cam.fwd[2],
  }));
  items.sort((a, b) => b.depth - a.depth);
  for (const it of items) {
    const color = AXIS_COLORS[it.name];
    const ex = ox + it.sx * len, ey = oy + it.sy * len;
    const flat = Math.hypot(it.sx, it.sy) < 0.15;
    if (flat) {
      // Axis along the view direction: a dot, letter beside it.
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) blendFramePixel(frame, ox + dx, oy + dy, color);
      drawTextRgba(asImage(frame), ox + 3, oy + 3, it.name.toUpperCase(), color, scale);
      continue;
    }
    drawLine2D(frame, ox, oy, ex, ey, color, thick);
    const n = Math.hypot(it.sx, it.sy);
    const lx = ex + (it.sx / n) * (glyph.width * 0.9) - glyph.width / 2;
    const ly = ey + (it.sy / n) * (glyph.height * 0.9) - glyph.height / 2;
    drawTextRgba(asImage(frame), lx, ly, it.name.toUpperCase(), color, scale);
  }
}

/** The 12 edges of an AABB as corner index pairs (boxCorners order). */
const BOX_EDGES: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

/**
 * Bounding boxes: the whole rendered model (yellow) plus every highlighted element (highlight
 * color); hidden edges are dimmed. The model size "WxHxD px" is printed in the bottom-right corner.
 */
export function drawBounds(frame: Frame, cam: Camera, scene: Scene): void {
  if (!scene.bounds) return;
  const box = (b: AABB, color: RGBA) => {
    const c = boxCorners(b.min, b.max);
    for (const [i, j] of BOX_EDGES) drawLine3D(frame, cam, c[i]!, c[j]!, color, 'dim');
  };
  for (const el of scene.elements) if (el.highlighted) box(el.bounds, HIGHLIGHT_LINE);
  box(scene.bounds, BOUNDS_COLOR);
  const b = scene.bounds;
  const fmt = (n: number) => String(Math.round(n * 100) / 100);
  const text = `${fmt(b.max[0] - b.min[0])}x${fmt(b.max[1] - b.min[1])}x${fmt(b.max[2] - b.min[2])} px`;
  const scale = textScaleFor(Math.min(frame.width, frame.height));
  const m = measureText(text, scale);
  const pad = 3 * scale;
  const x = frame.width - m.width - pad * 2, y = frame.height - m.height - pad * 2;
  fillFrameRect(frame, x - pad, y - pad, m.width + pad * 2, m.height + pad * 2, LABEL_BACK);
  drawTextRgba(asImage(frame), x, y, text, BOUNDS_COLOR, scale);
}

/**
 * Element name labels at the centroid of each element's visible pixels (from the id buffer).
 * Bigger elements are labeled first; labels that would overlap an earlier one are skipped.
 */
export function drawLabels(frame: Frame, scene: Scene): void {
  const n = scene.elements.length;
  if (!n) return;
  const sx = new Float64Array(n), sy = new Float64Array(n), count = new Float64Array(n);
  const ids = frame.ids;
  for (let y = 0; y < frame.height; y++) {
    for (let x = 0; x < frame.width; x++) {
      const id = ids[y * frame.width + x]!;
      if (id < 0) continue;
      sx[id] = sx[id]! + x;
      sy[id] = sy[id]! + y;
      count[id] = count[id]! + 1;
    }
  }
  const order = [...Array(n).keys()].filter((i) => count[i]! >= MIN_LABEL_PIXELS).sort((a, b) => count[b]! - count[a]! || a - b);
  const scale = textScaleFor(Math.min(frame.width, frame.height));
  const pad = scale + 1;
  const placed: Array<[number, number, number, number]> = [];
  const img = asImage(frame);
  for (const i of order) {
    if (placed.length >= MAX_LABELS) break;
    const raw = scene.elements[i]!.name;
    const text = raw.length > MAX_LABEL_CHARS ? raw.slice(0, MAX_LABEL_CHARS - 1) + '~' : raw;
    const m = measureText(text, scale);
    const w = m.width + pad * 2, h = m.height + pad * 2;
    const x = clamp(Math.round(sx[i]! / count[i]! - w / 2), 0, frame.width - w);
    const y = clamp(Math.round(sy[i]! / count[i]! - h / 2), 0, frame.height - h);
    if (placed.some(([px, py, pw, ph]) => x < px + pw && px < x + w && y < py + ph && py < y + h)) continue;
    placed.push([x, y, w, h]);
    fillFrameRect(frame, x, y, w, h, LABEL_BACK);
    drawTextRgba(img, x + pad, y + pad, text, LABEL_TEXT, scale);
  }
}

/** 1 px outline (inside the shape) around every highlighted element's visible pixels. */
export function drawHighlightOutline(frame: Frame, scene: Scene): void {
  const hl = scene.elements.map((e) => e.highlighted);
  if (!hl.some(Boolean)) return;
  const { width: W, height: H, ids } = frame;
  const isHl = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return false;
    const id = ids[y * W + x]!;
    return id >= 0 && hl[id] === true;
  };
  const edge: number[] = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!isHl(x, y)) continue;
      if (!isHl(x - 1, y) || !isHl(x + 1, y) || !isHl(x, y - 1) || !isHl(x, y + 1)) edge.push(y * W + x);
    }
  }
  for (const pi of edge) {
    const i = pi * 4;
    frame.color[i] = HIGHLIGHT_LINE[0];
    frame.color[i + 1] = HIGHLIGHT_LINE[1];
    frame.color[i + 2] = HIGHLIGHT_LINE[2];
    frame.color[i + 3] = 255;
  }
}

/** Alpha-blends a rectangle into the frame. */
export function fillFrameRect(frame: Frame, x: number, y: number, w: number, h: number, c: RGBA): void {
  const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(frame.width, Math.floor(x + w)), y1 = Math.min(frame.height, Math.floor(y + h));
  for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) blendFramePixel(frame, xx, yy, c);
}

/** The frame's color buffer viewed as an image/ `Image` (shares memory). */
export function asImage(frame: Frame): { width: number; height: number; data: Uint8ClampedArray } {
  return { width: frame.width, height: frame.height, data: frame.color };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
