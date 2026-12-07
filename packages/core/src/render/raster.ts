/**
 * Triangle rasterizer with a z-buffer: edge functions over the triangle's pixel bounding box,
 * pixel centers at (x + 0.5, y + 0.5), perspective-correct UV and light interpolation,
 * nearest-neighbour texel sampling, alpha test, back-face culling and an element-id buffer
 * (used by labels and highlight outlines).
 */
import type { Vec3 } from '../bbmodel/types.js';
import type { RGBA } from '../image/image.js';
import { project, projected, viewDepth, type Camera } from './camera.js';
import type { RGB, Scene } from './scene.js';

/** Render target: color + depth key + element id per pixel. */
export interface Frame {
  width: number;
  height: number;
  /** Straight RGBA8, row-major, top-left origin (same layout as image/ `Image`). */
  color: Uint8ClampedArray;
  /** Depth key per pixel (larger = closer, -Infinity = empty). */
  depth: Float64Array;
  /** Scene element index per pixel (-1 = background). */
  ids: Int32Array;
}

/** Texels with alpha below this (0..255) are discarded (alpha test, see README). */
export const ALPHA_CUTOFF = 128;

/** Highlight tint and mix factor (tinted = color * (1 - HIGHLIGHT_MIX) + tint * HIGHLIGHT_MIX). */
export const HIGHLIGHT_TINT: RGB = [255, 170, 40];
export const HIGHLIGHT_MIX = 0.45;

/**
 * Back faces drawn by double-sided materials are pushed back by this much (ortho: px along the
 * view axis; perspective: relative), so a face always wins against the back of a coplanar face
 * (zero-thickness planes, touching cubes) instead of z-fighting.
 */
const BACKFACE_BIAS_ORTHO = 0.01;
const BACKFACE_BIAS_PERSPECTIVE = 1e-4;

export function createFrame(width: number, height: number): Frame {
  return {
    width,
    height,
    color: new Uint8ClampedArray(width * height * 4),
    depth: new Float64Array(width * height).fill(-Infinity),
    ids: new Int32Array(width * height).fill(-1),
  };
}

export interface DrawOptions {
  /** Flat black geometry (alpha test still applies, so texture cut-outs stay open). */
  silhouette: boolean;
}

/** Rasterizes every scene triangle into `frame` with depth testing. */
export function drawScene(frame: Frame, scene: Scene, cam: Camera, opts: DrawOptions): void {
  const a = projected(), b = projected(), c = projected();
  const v = new Float64Array(21);
  const highlighted = scene.elements.map((e) => e.highlighted);
  for (const tri of scene.triangles) {
    const p = tri.p;
    project(cam, p[0]!, p[1]!, p[2]!, a);
    project(cam, p[3]!, p[4]!, p[5]!, b);
    project(cam, p[6]!, p[7]!, p[8]!, c);
    // Screen y points down: a counter-clockwise (front-facing, GL convention) triangle has a
    // negative signed area here.
    const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (Math.abs(area) < 1e-9) continue;
    const front = area < 0;
    if (!front && tri.cull) continue;
    let bias = 0;
    if (!front) bias = cam.perspective ? -BACKFACE_BIAS_PERSPECTIVE : -BACKFACE_BIAS_ORTHO;
    // Vertex attributes: x, y, key, q, u*q, v*q, light*q.
    const verts = [a, b, c];
    for (let i = 0; i < 3; i++) {
      const pv = verts[i]!;
      const o = i * 7;
      v[o] = pv.x;
      v[o + 1] = pv.y;
      v[o + 2] = cam.perspective ? pv.key * (1 + bias) : pv.key + bias;
      v[o + 3] = pv.q;
      v[o + 4] = tri.uv[i * 2]! * pv.q;
      v[o + 5] = tri.uv[i * 2 + 1]! * pv.q;
      v[o + 6] = tri.light[i]! * pv.q;
    }
    fillTriangle(frame, v, area > 0, tri, highlighted[tri.el] === true, opts.silhouette);
  }
}

/**
 * Fills one projected triangle. `v` holds 3 x 7 attributes (see drawScene); `positive` tells the
 * winding so edge functions can be oriented to be positive inside.
 */
function fillTriangle(
  frame: Frame,
  v: Float64Array,
  positive: boolean,
  tri: Scene['triangles'][number],
  highlight: boolean,
  silhouette: boolean,
): void {
  // Orient so that the signed area is positive (swap vertices 1 and 2 otherwise).
  const i0 = 0, i1 = positive ? 7 : 14, i2 = positive ? 14 : 7;
  const x0 = v[i0]!, y0 = v[i0 + 1]!, x1 = v[i1]!, y1 = v[i1 + 1]!, x2 = v[i2]!, y2 = v[i2 + 1]!;
  const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
  const W = frame.width, H = frame.height;
  const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
  const maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
  const maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
  if (minX > maxX || minY > maxY) return;

  const inv = 1 / area;
  const k0 = v[i0 + 2]!, k1 = v[i1 + 2]!, k2 = v[i2 + 2]!;
  const q0 = v[i0 + 3]!, q1 = v[i1 + 3]!, q2 = v[i2 + 3]!;
  const u0 = v[i0 + 4]!, u1 = v[i1 + 4]!, u2 = v[i2 + 4]!;
  const t0 = v[i0 + 5]!, t1 = v[i1 + 5]!, t2 = v[i2 + 5]!;
  const l0 = v[i0 + 6]!, l1 = v[i1 + 6]!, l2 = v[i2 + 6]!;

  const tex = tri.tex;
  const [cu0, cv0, cu1, cv1] = tri.clamp;
  const color = tri.color;
  const el = tri.el;
  const out = frame.color, depth = frame.depth, ids = frame.ids;

  // Edge functions w0 (edge 1→2), w1 (2→0), w2 (0→1) at the first pixel center, and their steps.
  const px0 = minX + 0.5, py0 = minY + 0.5;
  const e0dx = -(y2 - y1), e0dy = x2 - x1;
  const e1dx = -(y0 - y2), e1dy = x0 - x2;
  const e2dx = -(y1 - y0), e2dy = x1 - x0;
  let r0 = (x2 - x1) * (py0 - y1) - (y2 - y1) * (px0 - x1);
  let r1 = (x0 - x2) * (py0 - y2) - (y0 - y2) * (px0 - x2);
  let r2 = (x1 - x0) * (py0 - y0) - (y1 - y0) * (px0 - x0);

  for (let y = minY; y <= maxY; y++) {
    let w0 = r0, w1 = r1, w2 = r2;
    let pi = y * W + minX;
    for (let x = minX; x <= maxX; x++, pi++, w0 += e0dx, w1 += e1dx, w2 += e2dx) {
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const b0 = w0 * inv, b1 = w1 * inv, b2 = w2 * inv;
      const key = b0 * k0 + b1 * k1 + b2 * k2;
      if (key <= depth[pi]!) continue;
      const q = b0 * q0 + b1 * q1 + b2 * q2;
      let r: number, g: number, bl: number;
      if (tex) {
        let u = (b0 * u0 + b1 * u1 + b2 * u2) / q;
        let t = (b0 * t0 + b1 * t1 + b2 * t2) / q;
        u = u < cu0 ? cu0 : u > cu1 ? cu1 : u;
        t = t < cv0 ? cv0 : t > cv1 ? cv1 : t;
        let tx = Math.floor(u), ty = Math.floor(t);
        if (tx < 0) tx = 0;
        else if (tx >= tex.width) tx = tex.width - 1;
        if (ty < 0) ty = 0;
        else if (ty >= tex.height) ty = tex.height - 1;
        const ti = (ty * tex.width + tx) * 4;
        if (tex.data[ti + 3]! < ALPHA_CUTOFF) continue;
        r = tex.data[ti]!;
        g = tex.data[ti + 1]!;
        bl = tex.data[ti + 2]!;
      } else {
        r = color[0];
        g = color[1];
        bl = color[2];
      }
      const oi = pi * 4;
      depth[pi] = key;
      ids[pi] = el;
      if (silhouette) {
        out[oi] = 0;
        out[oi + 1] = 0;
        out[oi + 2] = 0;
      } else {
        const light = (b0 * l0 + b1 * l1 + b2 * l2) / q;
        r *= light;
        g *= light;
        bl *= light;
        if (highlight) {
          r = r * (1 - HIGHLIGHT_MIX) + HIGHLIGHT_TINT[0] * HIGHLIGHT_MIX;
          g = g * (1 - HIGHLIGHT_MIX) + HIGHLIGHT_TINT[1] * HIGHLIGHT_MIX;
          bl = bl * (1 - HIGHLIGHT_MIX) + HIGHLIGHT_TINT[2] * HIGHLIGHT_MIX;
        }
        out[oi] = r;
        out[oi + 1] = g;
        out[oi + 2] = bl;
      }
      out[oi + 3] = 255;
    }
    r0 += e0dy;
    r1 += e1dy;
    r2 += e2dy;
  }
}

// ------------------------------------------------------------------ lines

/** Blends `c` onto frame pixel (x, y) (source-over). */
export function blendFramePixel(frame: Frame, x: number, y: number, c: RGBA): void {
  if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) return;
  const i = (y * frame.width + x) * 4;
  const d = frame.color;
  const a = c[3] / 255;
  if (a <= 0) return;
  const da = d[i + 3]! / 255;
  const oa = a + da * (1 - a);
  for (let k = 0; k < 3; k++) d[i + k] = oa > 0 ? (c[k]! * a + d[i + k]! * da * (1 - a)) / oa : 0;
  d[i + 3] = oa * 255;
}

/** Perspective near-plane distance (model px) for clipping overlay lines. */
const NEAR_PLANE = 0.05;

/** Composites `layer` onto `frame` (source-over), scaling the layer's alpha by `alpha` (0..1). */
export function compositeLayer(frame: Frame, layer: Frame, alpha: number): void {
  const src = layer.color;
  const c: RGBA = [0, 0, 0, 0];
  for (let pi = 0, n = frame.width * frame.height; pi < n; pi++) {
    const i = pi * 4;
    if (!src[i + 3]) continue;
    c[0] = src[i]!;
    c[1] = src[i + 1]!;
    c[2] = src[i + 2]!;
    c[3] = src[i + 3]! * alpha;
    blendFramePixel(frame, pi % frame.width, Math.floor(pi / frame.width), c);
  }
}

/** How a 3D line interacts with the depth buffer. */
export type LineDepthMode = 'none' | 'dim';

/**
 * Draws a world-space segment. Perspective segments are clipped against a near plane.
 * `dim`: pixels hidden behind geometry are drawn at a third of the alpha (hidden-line hint).
 * `thickness` 1 or 2 px.
 */
export function drawLine3D(frame: Frame, cam: Camera, a: Vec3, b: Vec3, color: RGBA, mode: LineDepthMode, thickness = 1): void {
  let pa = a, pb = b;
  if (cam.perspective) {
    const da = viewDepth(cam, a) - NEAR_PLANE, db = viewDepth(cam, b) - NEAR_PLANE;
    if (da <= 0 && db <= 0) return;
    if (da <= 0 || db <= 0) {
      const t = da / (da - db);
      const cut: Vec3 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
      if (da <= 0) pa = cut;
      else pb = cut;
    }
  }
  const p = project(cam, pa[0], pa[1], pa[2], projected());
  const q = project(cam, pb[0], pb[1], pb[2], projected());
  const dim: RGBA = [color[0], color[1], color[2], Math.round(color[3] / 3)];
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(q.x - p.x), Math.abs(q.y - p.y))));
  if (steps > 4 * (frame.width + frame.height)) return;
  const tolerance = cam.perspective ? 1e-6 : 0.05;
  let lastX = NaN, lastY = NaN;
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const x = Math.floor(p.x + (q.x - p.x) * t);
    const y = Math.floor(p.y + (q.y - p.y) * t);
    if (x === lastX && y === lastY) continue;
    lastX = x;
    lastY = y;
    if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) continue;
    let c = color;
    if (mode === 'dim') {
      const key = p.key + (q.key - p.key) * t;
      if (frame.depth[y * frame.width + x]! > key + tolerance) c = dim;
    }
    blendFramePixel(frame, x, y, c);
    if (thickness > 1) {
      blendFramePixel(frame, x + 1, y, c);
      blendFramePixel(frame, x, y + 1, c);
      blendFramePixel(frame, x + 1, y + 1, c);
    }
  }
}

/** Draws a 2D screen-space segment (used by the axis gizmo). */
export function drawLine2D(frame: Frame, x0: number, y0: number, x1: number, y1: number, color: RGBA, thickness = 1): void {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const x = Math.floor(x0 + (x1 - x0) * t);
    const y = Math.floor(y0 + (y1 - y0) * t);
    for (let dy = 0; dy < thickness; dy++) for (let dx = 0; dx < thickness; dx++) blendFramePixel(frame, x + dx, y + dy, color);
  }
}
