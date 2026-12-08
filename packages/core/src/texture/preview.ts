/** Texture previews: nearest-neighbor upscale on a checker background, optional UV overlay. */
import type { BbCube, BbFaceTexture, BbMesh, FaceName } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import type { ModelDoc, TextureInfo } from '../doc/model-doc.js';
import {
  blit,
  createImage,
  decodeTextureImage,
  fillRect,
  parseColor,
  scaleBy,
  scaleNearest,
  setPixel,
  type Image,
  type RGBA,
  type TextureImageOptions,
  type TextureImageResult,
} from '../image/index.js';
import { drawText, measureText } from '../render/index.js';
import { missingChecker } from '../render/scene.js';
import { textureFrameCount } from './frames.js';

const DEFAULT_MAX_EDGE = 512;
const CHECKER_CELL = 8;
const CHECKER_A: RGBA = [204, 204, 204, 255];
const CHECKER_B: RGBA = [153, 153, 153, 255];
/** Overlay outline colors, cycled per element so neighbouring rectangles stay distinguishable. */
/** Formats with Blockbench `Format.single_texture` (copy of the renderer's list, render/scene.ts). */
const SINGLE_TEXTURE_FORMATS = new Set(['bedrock', 'bedrock_old', 'skin', 'modded_entity']);
const OVERLAY_COLORS = ['#ff3b30', '#34c759', '#0a84ff', '#ffcc00', '#ff2d92', '#00d4ff', '#ff9500', '#bf5af2'];

/** A face rectangle / polygon in UV pixels, plus what its label is made of. */
interface UvShape {
  /** Owning element's name. */
  name: string;
  /** Cube face name (north, up...) or mesh face key. */
  face: string;
  /** True for a cube face (its face name has a one-letter form). */
  cube: boolean;
  /** Polygon vertices in UV pixels (a rectangle has 4). */
  points: Array<[number, number]>;
  /** Index of the owning element, for color cycling. */
  element: number;
}

/**
 * Preview image of one texture, nearest-neighbor upscaled by the largest integer factor that keeps
 * the long edge ≤ `maxEdge` (default 512; textures already larger are returned at 1:1), on a
 * checker background for transparency. With `uvOverlay`, every face using this texture is outlined
 * and labeled "element:face" where it fits, else shortened ({@link layoutUvLabels}) (box-UV cubes:
 * their unfolded layout; meshes: their face polygons).
 * @throws BbmcpError NOT_FOUND (unknown texture) | PARSE_ERROR (texture has no readable pixels)
 */
export function texturePreview(doc: ModelDoc, textureUuid: string, opts: PreviewOptions = {}): Image {
  return previewOf(doc, textureUuid, opts, false).image;
}

/** Options of {@link texturePreview}. */
export interface PreviewOptions {
  maxEdge?: number;
  uvOverlay?: boolean;
  textures?: TextureImageOptions;
  /**
   * Decodes the texture instead of `textures` doing it: a render call passes its shared decoder, so
   * the tile counts against the call's decode budget and a picture is decoded once.
   */
  decode?: (info: TextureInfo) => TextureImageResult;
  /** Shrink textures larger than maxEdge (nearest). */
  downscale?: boolean;
  /** Top-left area (output px) kept free of overlay labels: a sheet caption is drawn there. */
  reserve?: { width: number; height: number };
}

/** Why a UV tile was drawn without the texture's pixels. */
export interface UvTileNote {
  /** Texture name. */
  name: string;
  reason: 'missing' | 'budget' | 'invalid';
  message: string;
}

function previewOf(doc: ModelDoc, textureUuid: string, opts: PreviewOptions, placeholder: boolean): { image: Image; note?: UvTileNote } {
  const info = doc.texture(textureUuid);
  if (!info) throw new BbmcpError('NOT_FOUND', `No texture with uuid ${textureUuid}.`);
  const decoded = opts.decode ? opts.decode(info) : decodeTextureImage(info.data, opts.textures);
  let note: UvTileNote | undefined;
  let src: Image;
  if (decoded.image) {
    src = decoded.image;
  } else if (placeholder) {
    // No pixels: the missing-texture checker the 3D views use, at the size of the texture's UV space.
    const side = (n: number) => (Number.isFinite(n) && n > 0 ? n : 16);
    src = missingChecker(side(info.uvWidth), side(info.uvHeight));
    note = { name: info.name, reason: decoded.reason === 'budget' ? 'budget' : decoded.reason === 'missing' ? 'missing' : 'invalid', message: decoded.message };
  } else {
    throw new BbmcpError('PARSE_ERROR', `Texture "${info.name}" cannot be previewed: ${decoded.message}`);
  }
  const maxEdge = opts.maxEdge ?? DEFAULT_MAX_EDGE;
  const longEdge = Math.max(src.width, src.height);
  const scaled =
    opts.downscale && longEdge > maxEdge
      ? scaleNearest(src, Math.max(1, Math.round((src.width * maxEdge) / longEdge)), Math.max(1, Math.round((src.height * maxEdge) / longEdge)))
      : scaleBy(src, Math.max(1, Math.floor(maxEdge / longEdge)));

  const out = createImage(scaled.width, scaled.height);
  for (let y = 0; y < out.height; y += CHECKER_CELL) {
    for (let x = 0; x < out.width; x += CHECKER_CELL) {
      const odd = (x / CHECKER_CELL + y / CHECKER_CELL) % 2 === 1;
      fillRect(out, x, y, CHECKER_CELL, CHECKER_CELL, odd ? CHECKER_B : CHECKER_A);
    }
  }
  blit(out, scaled, 0, 0, { mode: 'over' });
  if (opts.uvOverlay) {
    // UV px → output px. An animated texture (frames stacked vertically) maps the UV space onto
    // its first frame only, like the renderer: the vertical scale is divided by the frame count.
    const reserved: Box[] = opts.reserve ? [{ x0: 0, y0: 0, x1: opts.reserve.width - 1, y1: opts.reserve.height - 1 }] : [];
    const uvW = doc.perTextureUvSize ? info.uvWidth : doc.resolution.width;
    const uvH = doc.perTextureUvSize ? info.uvHeight : doc.resolution.height;
    const frames = note ? 1 : textureFrameCount(doc.format, src.width, src.height, uvW, uvH);
    drawOverlay(out, uvShapes(doc, textureUuid), out.width / info.uvWidth, out.height / frames / info.uvHeight, reserved);
  }
  return note ? { image: out, note } : { image: out };
}

type UvTileOptions = Pick<PreviewOptions, 'textures' | 'decode' | 'reserve'>;

function uvTileOptions(size: number, opts: UvTileOptions): PreviewOptions {
  return {
    maxEdge: size,
    uvOverlay: true,
    downscale: true,
    ...(opts.textures ? { textures: opts.textures } : {}),
    ...(opts.decode ? { decode: opts.decode } : {}),
    ...(opts.reserve ? { reserve: opts.reserve } : {}),
  };
}

/**
 * UV overlay tile for model_render `uv`: same drawing as {@link texturePreview} with
 * `uvOverlay: true`, with the long edge at most `size` px (not padded to a square).
 * @throws BbmcpError NOT_FOUND | PARSE_ERROR
 */
export function renderUvOverlay(doc: ModelDoc, textureUuid: string, size: number, opts: UvTileOptions = {}): Image {
  return previewOf(doc, textureUuid, uvTileOptions(size, opts), false).image;
}

/**
 * The same tile, degrading when the texture has no pixels (file missing, past the call's decode
 * budget, invalid): the face outlines are drawn over the missing-texture checker, at the size of
 * the texture's UV space, and `note` says which texture and why.
 * @throws BbmcpError NOT_FOUND (unknown texture)
 */
export function renderUvTile(doc: ModelDoc, textureUuid: string, size: number, opts: UvTileOptions = {}): { image: Image; note?: UvTileNote } {
  return previewOf(doc, textureUuid, uvTileOptions(size, opts), true);
}

// ---------------------------------------------------------------------------------------------

/**
 * Box-UV layout of a cube (Minecraft entity convention): with width w, height h, depth d and the
 * origin (u, v) = `uv_offset`: up/down at y=v, side faces at y=v+d. mirror_uv swaps east and west.
 */
function boxUvRects(cube: BbCube): Partial<Record<FaceName, [number, number, number, number]>> {
  const size = (i: 0 | 1 | 2) => Math.floor(Math.abs(cube.to[i] - cube.from[i]) + 1e-7);
  const w = size(0), h = size(1), d = size(2);
  const [u, v] = cube.uv_offset ?? [0, 0];
  const east: [number, number, number, number] = [u, v + d, u + d, v + d + h];
  const west: [number, number, number, number] = [u + d + w, v + d, u + 2 * d + w, v + d + h];
  return {
    up: [u + d, v, u + d + w, v + d],
    down: [u + d + w, v, u + d + 2 * w, v + d],
    east: cube.mirror_uv ? west : east,
    north: [u + d, v + d, u + d + w, v + d + h],
    west: cube.mirror_uv ? east : west,
    south: [u + 2 * d + w, v + d, u + 2 * d + 2 * w, v + d + h],
  };
}

/** Collects the UV shapes of every face that uses `textureUuid`, in document order. */
function uvShapes(doc: ModelDoc, textureUuid: string): UvShape[] {
  const shapes: UvShape[] = [];
  // Single-texture formats (Blockbench Format.single_texture, the renderer's rule): every face that
  // is not explicitly textureless samples the default texture, whatever its own index says.
  const fmt = doc.format;
  const multiFile = Boolean((doc.model as Record<string, unknown>).multi_file_ruleset);
  const single = SINGLE_TEXTURE_FORMATS.has(fmt) && !(fmt === 'bedrock' && multiFile);
  const textures = doc.textures();
  const defaultUuid = (textures.find((t) => t.data.use_as_default) ?? textures[0])?.uuid ?? null;
  const uses = (face: { texture?: BbFaceTexture }): boolean =>
    (single ? (face.texture === null ? null : defaultUuid) : doc.faceTextureUuid(face)) === textureUuid;
  doc.elements().forEach((node, element) => {
    const el = node.data;
    if (el.type === 'mesh') {
      for (const [key, face] of Object.entries((el as BbMesh).faces)) {
        if (!uses(face)) continue;
        const points = face.vertices.flatMap((vk) => (face.uv[vk] ? [face.uv[vk]] : []));
        if (points.length >= 2) shapes.push({ name: node.name, face: key, cube: false, points, element });
      }
    } else if (el.type === undefined || el.type === 'cube') {
      const cube = el as BbCube;
      const boxed = cube.box_uv ?? doc.boxUv;
      const layout = boxed ? boxUvRects(cube) : undefined;
      for (const [name, face] of Object.entries(cube.faces) as Array<[FaceName, BbCube['faces'][FaceName]]>) {
        if (!face || !uses(face)) continue;
        const uv = layout?.[name] ?? face.uv;
        const [x1, y1, x2, y2] = uv;
        shapes.push({ name: node.name, face: name, cube: true, points: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], element });
      }
    }
  });
  return shapes;
}

function drawLine(img: Image, x0: number, y0: number, x1: number, y1: number, c: RGBA): void {
  // set_uv / uv_offset take any finite number: a segment much longer than the image is clipped to
  // it first, so the walk costs at most the image size, not the UV size (like the line op, SEC-4).
  // Segments within the bound keep the exact Bresenham walk (identical output for normal UVs).
  const bound = 4 * (img.width + img.height) + 16;
  if (Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) > bound) {
    const clipped = clipSegment(x0, y0, x1, y1, img.width - 1, img.height - 1);
    if (!clipped) return;
    [x0, y0, x1, y1] = clipped;
  }
  const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    setPixel(img, x0, y0, c);
    if (x0 === x1 && y0 === y1) return;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

/** Liang-Barsky clip of a segment to [0, maxX] x [0, maxY], endpoints rounded; null when outside. */
function clipSegment(x0: number, y0: number, x1: number, y1: number, maxX: number, maxY: number): [number, number, number, number] | null {
  const dx = x1 - x0, dy = y1 - y0;
  let t0 = 0, t1 = 1;
  const edges: Array<[number, number]> = [[-dx, x0], [dx, maxX - x0], [-dy, y0], [dy, maxY - y0]];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const t = q / p;
      if (p < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
    }
  }
  if (t0 > t1) return null;
  return [Math.round(x0 + t0 * dx), Math.round(y0 + t0 * dy), Math.round(x0 + t1 * dx), Math.round(y0 + t1 * dy)];
}

/** Box in output pixels, both corners inclusive. */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** One face shape to label: its outline box on the output image and what its label is made of. */
export interface UvLabelBox extends Box {
  /** Owning element's index (one element name per index). */
  element: number;
  /** Owning element's name. */
  name: string;
  /** Cube face name (north, up...) or mesh face key. */
  face: string;
  /** True for a cube face: its face name has a one-letter form (N, E, S, W, U, D). */
  cube: boolean;
}

/** A placed label: text top-left at (x, y), plus a 1 px shadow to the right and below. */
export interface UvLabel {
  text: string;
  x: number;
  y: number;
  /** Index of the box it names (an element name: the face it sits in, or the element's biggest face when it sits next to the faces). */
  box: number;
  /** full = "element:face", element = the element name alone, face = face name, initial = N/E/S/W/U/D. */
  kind: 'full' | 'element' | 'face' | 'initial';
}

/**
 * Outlines every shape with a 1 px line lying INSIDE its rectangle (right/bottom edges at
 * `round(edge) - 1`), then draws the labels of {@link layoutUvLabels}. All outlines are drawn
 * before any label, so no outline crosses a label.
 */
function drawOverlay(img: Image, shapes: UvShape[], sx: number, sy: number, reserved: readonly Box[]): void {
  const boxes: UvLabelBox[] = [];
  for (const shape of shapes) {
    const c = parseColor(overlayColor(shape.element));
    const xs = shape.points.map((p) => p[0] * sx), ys = shape.points.map((p) => p[1] * sy);
    const x0 = Math.round(Math.min(...xs)), y0 = Math.round(Math.min(...ys));
    const x1 = Math.max(x0, Math.round(Math.max(...xs)) - 1), y1 = Math.max(y0, Math.round(Math.max(...ys)) - 1);
    if (shape.points.length === 4 && isAxisAlignedRect(shape.points)) {
      drawLine(img, x0, y0, x1, y0, c);
      drawLine(img, x0, y1, x1, y1, c);
      drawLine(img, x0, y0, x0, y1, c);
      drawLine(img, x1, y0, x1, y1, c);
    } else {
      shape.points.forEach((p, i) => {
        const q = shape.points[(i + 1) % shape.points.length]!;
        drawLine(img, Math.round(p[0] * sx), Math.round(p[1] * sy), Math.round(q[0] * sx), Math.round(q[1] * sy), c);
      });
    }
    boxes.push({ x0, y0, x1, y1, element: shape.element, name: shape.name, face: shape.face, cube: shape.cube });
  }
  for (const label of layoutUvLabels(boxes, img.width, img.height, reserved)) {
    if (!drawLabel(img, label.x, label.y, label.text, overlayColor(boxes[label.box]!.element))) return;
  }
}

function overlayColor(element: number): string {
  return OVERLAY_COLORS[element % OVERLAY_COLORS.length]!;
}

function isAxisAlignedRect(p: Array<[number, number]>): boolean {
  return p[0]![1] === p[1]![1] && p[1]![0] === p[2]![0] && p[2]![1] === p[3]![1] && p[3]![0] === p[0]![0];
}

/** Empty pixels between a label and its shape's outline, and around every label. */
const LABEL_GAP = 1;
/** Offset of an inside label from the outline: the outline pixel, then the gap. */
const LABEL_INSET = 1 + LABEL_GAP;
/** One-letter forms of the cube face names. */
const FACE_INITIALS: Record<string, string> = { north: 'N', east: 'E', south: 'S', west: 'W', up: 'U', down: 'D' };

/**
 * Places the UV overlay labels on a `width` x `height` image so that every label stays on the
 * image, no label touches another (1 px gap, shadow included), and a label drawn inside a shape
 * stays inside its outline box (a mesh polygon's bounding box: a label can cross a slanted edge).
 * Another face's outline can cross an inside label only where UVs overlap. Steps:
 * 1. "element:face" inside the shape, biggest shapes first;
 * 2. every element still without a label gets its name alone: inside its biggest shape with room,
 *    else next to its faces in empty space (clear of every outline);
 * 3. every shape still without a label gets its face name, then for a cube face its initial,
 *    inside the shape (top-left, one line lower, or centered).
 * A shape too small for all of them, or whose room is taken (overlapping UVs), keeps only its
 * outline; its color still tells the element. `reserved` areas (a sheet caption) take no label.
 * Pure: no drawing.
 */
export function layoutUvLabels(boxes: readonly UvLabelBox[], width: number, height: number, reserved: readonly Box[] = []): UvLabel[] {
  const labels: UvLabel[] = [];
  const taken = new BoxIndex();
  const outlines = new BoxIndex();
  for (const r of reserved) {
    taken.add(r);
    outlines.add(r);
  }
  for (const b of boxes) {
    // Clipped to the image plus a 1 px margin: bounds the grid walk for out-of-range UVs.
    const clip: Box = { x0: Math.max(-1, b.x0), y0: Math.max(-1, b.y0), x1: Math.min(width, b.x1), y1: Math.min(height, b.y1) };
    if (clip.x0 <= clip.x1 && clip.y0 <= clip.y1) outlines.add(clip);
  }

  /** Places `text` at (x, y) when it stays on the image and clear of other labels (and outlines). */
  const put = (x: number, y: number, text: string, box: number, kind: UvLabel['kind'], clearOfOutlines: boolean): boolean => {
    const m = measureText(text);
    const area: Box = { x0: x, y0: y, x1: x + m.width, y1: y + m.height }; // + 1 px shadow
    if (area.x0 < 0 || area.y0 < 0 || area.x1 >= width || area.y1 >= height) return false;
    if (taken.hits(area, LABEL_GAP) || (clearOfOutlines && outlines.hits(area, LABEL_GAP))) return false;
    taken.add(area);
    labels.push({ text, x, y, box, kind });
    return true;
  };
  /**
   * Tries `text` inside box `i`: the first three lines from the top-left corner (stacked faces then
   * read as a list), the center and the line below it, then the bottom-left corner.
   */
  const putInside = (i: number, text: string, kind: UvLabel['kind']): boolean => {
    const b = boxes[i]!;
    const m = measureText(text);
    const minX = b.x0 + LABEL_INSET, minY = b.y0 + LABEL_INSET;
    const maxX = b.x1 - LABEL_GAP - m.width, maxY = b.y1 - LABEL_GAP - m.height;
    if (maxX < minX || maxY < minY) return false;
    const line = m.height + 1 + LABEL_GAP;
    const cx = Math.floor((minX + maxX) / 2), cy = Math.floor((minY + maxY) / 2);
    const spots: Array<[number, number]> = [
      [minX, minY],
      [minX, minY + line],
      [minX, minY + 2 * line],
      [cx, cy],
      [cx, cy + line],
      [minX, maxY],
    ];
    return spots.some(([x, y]) => x <= maxX && y <= maxY && put(x, y, text, i, kind, false));
  };

  const area = (b: Box) => (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1);
  const bySize = boxes.map((_, i) => i).sort((a, b) => area(boxes[b]!) - area(boxes[a]!) || a - b);
  const labeled = new Set<number>();
  const elementsShown = new Set<number>();
  // 1. Full labels.
  for (const i of bySize) {
    const b = boxes[i]!;
    if (putInside(i, `${b.name}:${b.face}`, 'full')) {
      labeled.add(i);
      elementsShown.add(b.element);
    }
  }
  // 2. The element name, for elements without a full label (document order).
  const byElement = new Map<number, number[]>();
  for (const i of bySize) {
    const e = boxes[i]!.element;
    if (elementsShown.has(e)) continue;
    const members = byElement.get(e);
    if (members) members.push(i);
    else byElement.set(e, [i]);
  }
  for (const [, members] of [...byElement.entries()].sort((a, b) => a[0] - b[0])) {
    const first = members[0]!;
    const name = boxes[first]!.name;
    // Inside: the shape stays open for its face name in step 3 (one line lower or centered).
    if (members.some((i) => putInside(i, name, 'element'))) continue;
    const u = members.reduce<Box>((acc, i) => {
      const b = boxes[i]!;
      return { x0: Math.min(acc.x0, b.x0), y0: Math.min(acc.y0, b.y0), x1: Math.max(acc.x1, b.x1), y1: Math.max(acc.y1, b.y1) };
    }, { ...boxes[first]! });
    const m = measureText(name);
    const below = u.y1 + 1 + LABEL_INSET, above = u.y0 - LABEL_INSET - 1 - m.height;
    const right = u.x1 + 1 + LABEL_INSET, left = u.x0 - LABEL_INSET - 1 - m.width;
    const near: Array<[number, number]> = [
      [u.x0, below],
      [u.x1 - m.width, below],
      [u.x0, above],
      [u.x1 - m.width, above],
      [right, u.y0],
      [right, u.y1 - m.height],
      [left, u.y0],
      [left, u.y1 - m.height],
    ];
    near.some(([x, y]) => put(x, y, name, first, 'element', true));
  }
  // 3. Face name, then initial, for the remaining shapes.
  for (const i of bySize) {
    if (labeled.has(i)) continue;
    const b = boxes[i]!;
    const initial = b.cube ? FACE_INITIALS[b.face] : undefined;
    if (putInside(i, b.face, 'face') || (initial !== undefined && putInside(i, initial, 'initial'))) labeled.add(i);
  }
  return labels;
}

/** Boxes bucketed on a coarse grid, to test overlaps without comparing against every box. */
class BoxIndex {
  private static readonly CELL = 32;
  private readonly cells = new Map<string, Box[]>();

  add(b: Box): void {
    for (const key of this.keys(b)) {
      const list = this.cells.get(key);
      if (list) list.push(b);
      else this.cells.set(key, [b]);
    }
  }

  /** Whether `b`, grown by `gap` px on every side, overlaps a stored box. */
  hits(b: Box, gap: number): boolean {
    const g: Box = { x0: b.x0 - gap, y0: b.y0 - gap, x1: b.x1 + gap, y1: b.y1 + gap };
    for (const key of this.keys(g)) {
      for (const o of this.cells.get(key) ?? []) {
        if (o.x0 <= g.x1 && g.x0 <= o.x1 && o.y0 <= g.y1 && g.y0 <= o.y1) return true;
      }
    }
    return false;
  }

  private keys(b: Box): string[] {
    const c = BoxIndex.CELL;
    const out: string[] = [];
    for (let gy = Math.floor(b.y0 / c); gy <= Math.floor(b.y1 / c); gy++) {
      for (let gx = Math.floor(b.x0 / c); gx <= Math.floor(b.x1 / c); gx++) out.push(`${gx},${gy}`);
    }
    return out;
  }
}

/** Draws a label with a dark shadow; returns false when `drawText` is not implemented yet. */
function drawLabel(img: Image, x: number, y: number, text: string, color: string): boolean {
  try {
    drawText(img, x + 1, y + 1, text, '#000000');
    drawText(img, x, y, text, color);
    return true;
  } catch (e) {
    if (e instanceof BbmcpError && e.code === 'NOT_IMPLEMENTED') return false;
    throw e;
  }
}
