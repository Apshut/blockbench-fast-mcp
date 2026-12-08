/**
 * UV layout: Blockbench box UV, natural per-face UVs, planar mesh UVs, a shelf packer that keeps
 * islands inside the texture and away from UVs already in use, and texture growth.
 *
 * Units: UV rectangles are in UV px (the texture's uv_width x uv_height space, or the project
 * resolution); packing happens on the texture's PIXEL grid (texels) so islands land on whole texels.
 * Density = texels per model px (16 px = 1 block).
 */
import type { BbCube, BbCubeFace, BbMesh, BbTexture, FaceName, UV4, Vec2, Vec3 } from '../bbmodel/types.js';
import { FACE_NAMES } from '../bbmodel/types.js';
import { LIMITS } from '../contract/common.js';
import { BbmcpError } from '../contract/errors.js';
import { round4 } from '../doc/math.js';
import { blit, createImage, type Image } from '../image/image.js';
import { decodeTextureImage, textureSourcePatch } from '../image/texture-source.js';
import type { BatchContext } from './context.js';

// ------------------------------------------------------------------ cube helpers

/** Box UV size: cube size floored per axis (Blockbench `size(undefined, true)` unless float box UV). */
export function boxUvSize(c: BbCube): Vec3 {
  return [0, 1, 2].map((i) => Math.max(0, Math.floor(c.to[i]! - c.from[i]! + 1e-7))) as Vec3;
}

/** Footprint [width, height] in UV px of a box UV layout for a cube of `size`. */
export function boxFootprint(size: Vec3): Vec2 {
  const [sx, sy, sz] = size;
  return [2 * (sz + sx), sz + sy];
}

/**
 * Face rectangles of Blockbench's box UV layout (js/outliner/types/cube.js, `updateUV` with
 * `box_uv`): east, west, up, down, south, north around `offset`; `mirror` flips every face
 * horizontally and swaps east/west.
 */
export function boxUvRects(size: Vec3, offset: Vec2, mirror: boolean): Record<FaceName, UV4> {
  const [sx, sy, sz] = size;
  const list: Array<{ face: FaceName; from: Vec2; size: Vec2 }> = [
    { face: 'east', from: [0, sz], size: [sz, sy] },
    { face: 'west', from: [sz + sx, sz], size: [sz, sy] },
    { face: 'up', from: [sz + sx, sz], size: [-sx, -sz] },
    { face: 'down', from: [sz + 2 * sx, 0], size: [-sx, sz] },
    { face: 'south', from: [2 * sz + sx, sz], size: [sx, sy] },
    { face: 'north', from: [sz, sz], size: [sx, sy] },
  ];
  if (mirror) {
    for (const f of list) {
      f.from[0] += f.size[0];
      f.size[0] *= -1;
    }
    const east = list[0]!, west = list[1]!;
    [east.from, west.from] = [west.from, east.from];
    [east.size, west.size] = [west.size, east.size];
  }
  const out = {} as Record<FaceName, UV4>;
  for (const f of list) {
    out[f.face] = [
      f.from[0] + offset[0],
      f.from[1] + offset[1],
      f.from[0] + f.size[0] + offset[0],
      f.from[1] + f.size[1] + offset[1],
    ];
  }
  return out;
}

/** Recomputes the face UVs of a box UV cube from `uv_offset` / `mirror_uv` (faces with texture null are skipped, as in Blockbench). */
export function applyBoxUv(c: BbCube): void {
  const offset = (c.uv_offset as Vec2 | undefined) ?? [0, 0];
  const rects = boxUvRects(boxUvSize(c), offset, c.mirror_uv === true);
  c.faces ??= {};
  for (const f of FACE_NAMES) {
    const face = c.faces[f];
    if (!face) c.faces[f] = { uv: rects[f] };
    else if (face.texture !== null) face.uv = rects[f];
  }
}

/** Face size in model px: [u extent, v extent] (north/south: x,y; east/west: z,y; up/down: x,z). */
export function faceDims(c: BbCube, face: FaceName): Vec2 {
  const s = [0, 1, 2].map((i) => Math.abs(c.to[i]! - c.from[i]!));
  if (face === 'north' || face === 'south') return [s[0]!, s[1]!];
  if (face === 'east' || face === 'west') return [s[2]!, s[1]!];
  return [s[0]!, s[2]!];
}

/** Size-correct UV at the origin: [0, 0, u extent, v extent] (1 UV px per model px). */
export function naturalUv(c: BbCube, face: FaceName): UV4 {
  const [w, h] = faceDims(c, face);
  return [0, 0, round4(w), round4(h)];
}

// ------------------------------------------------------------------ mesh projection

interface Projection {
  coords: Map<string, Vec2>;
  min: Vec2;
  range: Vec2;
}

/** Planar projection of a mesh face onto the plane of its dominant normal axis (v grows downward). */
export function projectMeshFace(mesh: BbMesh, faceKey: string): Projection {
  const face = mesh.faces[faceKey]!;
  const pts = face.vertices.map((k) => mesh.vertices[k] ?? ([0, 0, 0] as Vec3));
  const n: Vec3 = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!, b = pts[(i + 1) % pts.length]!;
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const ax = [Math.abs(n[0]), Math.abs(n[1]), Math.abs(n[2])];
  const k = ax[1]! >= ax[0]! && ax[1]! >= ax[2]! ? 1 : ax[2]! >= ax[0]! ? 2 : 0;
  const sign = n[k]! >= 0 ? 1 : -1;
  const project = (p: Vec3): Vec2 => {
    if (k === 1) return [p[0], sign > 0 ? p[2] : -p[2]];
    if (k === 2) return [sign > 0 ? p[0] : -p[0], -p[1]];
    return [sign > 0 ? -p[2] : p[2], -p[1]];
  };
  const coords = new Map<string, Vec2>();
  const min: Vec2 = [Infinity, Infinity], max: Vec2 = [-Infinity, -Infinity];
  face.vertices.forEach((key, i) => {
    const q = project(pts[i]!);
    coords.set(key, q);
    for (let j = 0; j < 2; j++) {
      if (q[j]! < min[j]!) min[j] = q[j]!;
      if (q[j]! > max[j]!) max[j] = q[j]!;
    }
  });
  return { coords, min, range: [max[0] - min[0], max[1] - min[1]] };
}

/** Size-correct planar UVs at the origin for one mesh face (1 UV px per model px). */
export function naturalMeshUv(mesh: BbMesh, faceKey: string): Record<string, Vec2> {
  const p = projectMeshFace(mesh, faceKey);
  const uv: Record<string, Vec2> = {};
  for (const [k, q] of p.coords) uv[k] = [round4(q[0] - p.min[0]), round4(q[1] - p.min[1])];
  return uv;
}

// ------------------------------------------------------------------ UV spaces

/** A texture's UV space (or the project resolution when `index` is -1: no textures). */
interface UvSpace {
  index: number;
  name: string;
  /** Pixel size (packing grid). */
  texW: number;
  texH: number;
  uvW: number;
  uvH: number;
}

function spaceOf(ctx: BatchContext, index: number): UvSpace {
  const res = ctx.work.resolution;
  if (index < 0) return { index, name: 'project resolution', texW: res.width, texH: res.height, uvW: res.width, uvH: res.height };
  const t = ctx.work.model.textures[index];
  if (!t) {
    throw new BbmcpError('INVALID_OP', `A face references texture index ${index}, which does not exist.`, {
      hint: 'Assign an existing texture first (assign_texture), or pass "texture" to this op.',
    });
  }
  const pos = (v: unknown, d: number) => (typeof v === 'number' && v > 0 ? v : d);
  return {
    index,
    name: t.name,
    texW: pos(t.width, res.width),
    texH: pos(t.height, res.height),
    // UV space: the texture's own uv size only in per-texture-UV formats (ModelDoc.perTextureUvSize).
    uvW: ctx.work.perTextureUvSize ? pos(t.uv_width, res.width) : res.width,
    uvH: ctx.work.perTextureUvSize ? pos(t.uv_height, res.height) : res.height,
  };
}

// ------------------------------------------------------------------ layout requests

/** One thing to place: a cube face, a whole box UV cube, or a mesh face. `space` = texture index or -1. */
export type UvItem =
  | { kind: 'face'; uuid: string; face: FaceName; space: number }
  | { kind: 'box'; uuid: string; space: number }
  | { kind: 'mesh'; uuid: string; face: string; space: number };

/** Options of {@link layoutUvs}. */
export interface LayoutOptions {
  /** Texels per model px. Default: texture pixel width / UV width. */
  density?: number;
  /** Empty texels between packed islands. */
  padding: number;
  /** Enlarge the texture (x2 steps) when islands do not fit; else fail. */
  grow: boolean;
  /**
   * The items all belong to elements created by the current op (add_cube / add_mesh). Their
   * faces are in no occupancy grid yet, so the per-batch grid cache can be reused and extended
   * instead of rescanning every element.
   */
  fresh?: boolean;
}

/** What {@link layoutUvs} did. */
export interface LayoutReport {
  islands: number;
  /** Human notes such as `grew "skin.png" 16x16→32x32`. */
  notes: string[];
}

interface Island {
  item: UvItem;
  w: number;
  h: number;
  align: number;
  /** Mesh faces: projection to map vertices. */
  proj?: Projection;
  x?: number;
  y?: number;
}

const texels = (len: number, d: number): number => (len <= 1e-9 ? 0 : Math.max(1, Math.round(len * d)));

/**
 * Lays out the given items without overlapping each other or any UV already used on the same
 * texture by faces that are not being laid out. Islands are packed on the texel grid by a shelf
 * packer (tallest first). When they do not fit and `grow` is set, the texture is doubled (power of
 * two steps, both sides, up to LIMITS.maxTextureSide): pixels stay at the top-left, the UV size
 * doubles with it so existing UVs keep sampling the same pixels.
 *
 * @throws BbmcpError INVALID_OP (does not fit / cannot grow)
 */
export function layoutUvs(ctx: BatchContext, items: readonly UvItem[], opts: LayoutOptions): LayoutReport {
  const notes: string[] = [];
  const bySpace = new Map<number, UvItem[]>();
  for (const it of items) {
    const list = bySpace.get(it.space);
    if (list) list.push(it);
    else bySpace.set(it.space, [it]);
  }
  const exclude = new Set<string>();
  for (const it of items) exclude.add(it.kind === 'box' ? `${it.uuid}:*` : `${it.uuid}:${it.face}`);
  const owners = [...new Set(items.map((it) => it.uuid))];

  for (const [index, list] of bySpace) {
    const space = spaceOf(ctx, index);
    const d = opts.density ?? space.texW / space.uvW;
    const sx = space.uvW / space.texW, sy = space.uvH / space.texH;
    const islands = list.map((item) => makeIsland(ctx, item, d, sx, sy));
    let W = space.texW, H = space.texH, factor = 1;
    let grid: Uint8Array;
    for (;;) {
      grid = occupancy(ctx, index, W, H, sx, sy, exclude, opts.fresh ? owners : undefined);
      if (shelfPack(islands, W, H, opts.padding, grid)) break;
      const need = islands.reduce((a, i) => a + i.w * i.h, 0);
      if (!opts.grow || W * 2 > LIMITS.maxTextureSide || H * 2 > LIMITS.maxTextureSide) {
        throw new BbmcpError('INVALID_OP', `${islands.length} UV islands (${need} texels at density ${round4(d)}) do not fit in "${space.name}" (${W}x${H} px)${opts.grow ? ` and it cannot grow past ${LIMITS.maxTextureSide} px` : ''}.`, {
          hint: opts.grow
            ? 'Lower "density", or lay out fewer elements per texture.'
            : 'Set grow_texture:true, lower "density", or enlarge the texture with texture_edit resize.',
        });
      }
      W *= 2;
      H *= 2;
      factor *= 2;
    }
    if (factor > 1) {
      notes.push(growSpace(ctx, index, factor));
      ctx.uvGeneration++;
    }
    for (const isl of islands) {
      placeIsland(ctx, isl, d, sx, sy);
      fill(grid, W, isl.x!, isl.y!, isl.x! + isl.w, isl.y! + isl.h);
    }
    if (opts.fresh && factor === 1) ctx.uvCache.set(index, { generation: ctx.uvGeneration, width: W, height: H, grid });
  }
  if (!opts.fresh && items.length) ctx.uvGeneration++;
  return { islands: items.length, notes };
}

function makeIsland(ctx: BatchContext, item: UvItem, d: number, sx: number, sy: number): Island {
  if (item.kind === 'face') {
    const [u, v] = faceDims(ctx.dataOf(item.uuid) as BbCube, item.face);
    return { item, w: texels(u, d), h: texels(v, d), align: 1 };
  }
  if (item.kind === 'box') {
    const [fw, fh] = boxFootprint(boxUvSize(ctx.dataOf(item.uuid) as BbCube));
    // Box UV is 1 UV px per model px by definition; keep offsets on whole UV px.
    const align = sx < 1 ? Math.max(1, Math.round(1 / sx)) : 1;
    return { item, w: Math.ceil(fw / sx - 1e-9), h: Math.ceil(fh / sy - 1e-9), align };
  }
  const proj = projectMeshFace(ctx.dataOf(item.uuid) as BbMesh, item.face);
  const cell = (len: number) => (len <= 1e-9 ? 0 : Math.max(1, Math.ceil(len * d - 1e-9)));
  return { item, w: cell(proj.range[0]), h: cell(proj.range[1]), align: 1, proj };
}

function placeIsland(ctx: BatchContext, isl: Island, d: number, sx: number, sy: number): void {
  const x = isl.x!, y = isl.y!;
  const item = isl.item;
  if (item.kind === 'face') {
    const face = (ctx.dataOf(item.uuid) as BbCube).faces[item.face]!;
    face.uv = [round4(x * sx), round4(y * sy), round4((x + isl.w) * sx), round4((y + isl.h) * sy)];
    delete face.rotation;
  } else if (item.kind === 'box') {
    const c = ctx.dataOf(item.uuid) as BbCube;
    c.uv_offset = [round4(x * sx), round4(y * sy)];
    applyBoxUv(c);
  } else {
    const mesh = ctx.dataOf(item.uuid) as BbMesh;
    const p = isl.proj!;
    const uv: Record<string, Vec2> = {};
    for (const [k, q] of p.coords) {
      uv[k] = [round4((x + (q[0] - p.min[0]) * d) * sx), round4((y + (q[1] - p.min[1]) * d) * sy)];
    }
    mesh.faces[item.face]!.uv = uv;
  }
  ctx.touch(item.uuid);
  ctx.work.touch();
}

function fill(grid: Uint8Array, W: number, x0: number, y0: number, x1: number, y1: number): void {
  for (let y = y0; y < y1; y++) grid.fill(1, y * W + x0, y * W + x1);
}

/**
 * Texels used on texture `index` (W x H texel grid) by faces not in `exclude`. With `owners`
 * (fresh elements), a cached grid of the current UV generation is reused and only the owners'
 * other faces are added; otherwise every element is scanned.
 */
function occupancy(
  ctx: BatchContext,
  index: number,
  W: number,
  H: number,
  sx: number,
  sy: number,
  exclude: ReadonlySet<string>,
  owners: readonly string[] | undefined,
): Uint8Array {
  const cached = owners ? ctx.uvCache.get(index) : undefined;
  const reuse = cached && cached.generation === ctx.uvGeneration && cached.width === W && cached.height === H;
  const grid = reuse ? cached.grid : new Uint8Array(W * H);
  const mark = (u1: number, v1: number, u2: number, v2: number) => {
    const x0 = Math.max(0, Math.floor(Math.min(u1, u2) / sx + 1e-9));
    const x1 = Math.min(W, Math.ceil(Math.max(u1, u2) / sx - 1e-9));
    const y0 = Math.max(0, Math.floor(Math.min(v1, v2) / sy + 1e-9));
    const y1 = Math.min(H, Math.ceil(Math.max(v1, v2) / sy - 1e-9));
    if (x1 > x0 && y1 > y0) fill(grid, W, x0, y0, x1, y1);
  };
  const inSpace = (t: unknown) => (index < 0 ? true : t === index);
  const scan = (el: { uuid: string; type?: string; faces?: unknown }) => {
    if (exclude.has(`${el.uuid}:*`)) return;
    const faces = el.faces;
    if (!faces || typeof faces !== 'object') return;
    if (el.type === 'mesh') {
      for (const [key, f] of Object.entries((el as BbMesh).faces)) {
        if (!inSpace(f.texture) || exclude.has(`${el.uuid}:${key}`) || !f.uv) continue;
        const us = Object.values(f.uv);
        if (!us.length) continue;
        mark(Math.min(...us.map((q) => q[0])), Math.min(...us.map((q) => q[1])), Math.max(...us.map((q) => q[0])), Math.max(...us.map((q) => q[1])));
      }
      return;
    }
    for (const [key, f] of Object.entries(faces as Record<string, BbCubeFace | undefined>)) {
      if (!f || !Array.isArray(f.uv) || f.enabled === false || !inSpace(f.texture)) continue;
      if (exclude.has(`${el.uuid}:${key}`)) continue;
      mark(f.uv[0], f.uv[1], f.uv[2], f.uv[3]);
    }
  };
  if (reuse) for (const u of owners!) scan(ctx.dataOf(u) as { uuid: string; type?: string; faces?: unknown });
  else for (const el of ctx.work.model.elements) scan(el);
  return grid;
}

/**
 * Shelf packer: islands sorted tallest first; each goes into the first shelf tall enough with room
 * left, else opens a new shelf below. Positions skip blocked texels (`grid`, W x H, row-major). Sets `x`/`y` on every
 * island and returns true, or false if they do not all fit in W x H.
 */
function shelfPack(islands: Island[], W: number, H: number, pad: number, grid: Uint8Array): boolean {
  const order = islands.map((_, i) => i).sort((a, b) => islands[b]!.h - islands[a]!.h || islands[b]!.w - islands[a]!.w || a - b);
  const shelves: Array<{ y: number; h: number; x: number }> = [];
  let nextY = 0;
  const up = (v: number, a: number) => Math.ceil(v / a) * a;
  /** Rightmost blocked column inside the rect, or -1. */
  const blocked = (x: number, y: number, w: number, h: number): number => {
    for (let c = x + w - 1; c >= x; c--) for (let r = y; r < y + h; r++) if (grid[r * W + c]) return c;
    return -1;
  };
  const findX = (x0: number, y: number, w: number, h: number, align: number): number => {
    let x = up(x0, align);
    while (x + w <= W) {
      const c = blocked(x, y, w, h);
      if (c < 0) return x;
      x = up(c + 1, align);
    }
    return -1;
  };
  for (const i of order) {
    const isl = islands[i]!;
    if (isl.w > W || isl.h > H) return false;
    let placed = false;
    for (const s of shelves) {
      if (isl.h > s.h) continue;
      const x = findX(s.x, s.y, isl.w, isl.h, isl.align);
      if (x >= 0) {
        isl.x = x;
        isl.y = s.y;
        s.x = x + isl.w + pad;
        placed = true;
        break;
      }
    }
    if (placed) continue;
    for (let y = up(nextY, isl.align); y + isl.h <= H; y += isl.align) {
      const x = findX(0, y, isl.w, isl.h, isl.align);
      if (x >= 0) {
        isl.x = x;
        isl.y = y;
        shelves.push({ y, h: isl.h, x: x + isl.w + pad });
        nextY = y + isl.h + pad;
        placed = true;
        break;
      }
    }
    if (!placed) return false;
  }
  return true;
}

// ------------------------------------------------------------------ texture growth

function textureImage(t: BbTexture): Image {
  const r = decodeTextureImage(t);
  if (!r.image) {
    throw new BbmcpError('INVALID_OP', `Texture "${t.name}" must grow but its pixels are not embedded (${r.message}).`, {
      hint: 'Use grow_texture:false with a lower density, or resize the texture with texture_edit first.',
    });
  }
  return r.image;
}

/** Most frequent opaque colour of an image (transparent when it has no opaque pixel). */
export function dominantColor(img: Image): [number, number, number, number] {
  const counts = new Map<number, number>();
  const d = img.data;
  let best = -1, bestN = 0;
  for (let p = 0; p < d.length; p += 4) {
    if (d[p + 3]! < 255) continue;
    const key = (d[p]! << 16) | (d[p + 1]! << 8) | d[p + 2]!;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > bestN) (bestN = n), (best = key);
  }
  return best < 0 ? [0, 0, 0, 0] : [(best >> 16) & 255, (best >> 8) & 255, best & 255, 255];
}

/**
 * Number of animation frames stacked vertically in a texture, as Blockbench counts them
 * (`Texture.frameCount`; same rule as the renderer's `sceneTexture`). 1 for a still texture.
 */
function frameCount(img: Image, uvW: number, uvH: number): number {
  const ratio = img.width / img.height;
  const raw = Math.ceil(uvW / uvH / ratio - 0.05);
  return ratio !== uvW / uvH && raw > 1 ? raw : 1;
}

/**
 * Canvas `f` times larger with transparent new texels, each animation frame kept at the top-left of
 * its own (larger) frame. Faces then sample the same texels once the UV space grows by `f` too.
 */
function growCanvasPerFrame(img: Image, f: number, frames: number): Image {
  const next = createImage(img.width * f, img.height * f);
  const rows = img.height / frames;
  if (frames === 1 || !Number.isInteger(rows)) {
    blit(next, img, 0, 0);
    return next;
  }
  const rowBytes = img.width * 4;
  for (let k = 0; k < frames; k++) {
    for (let r = 0; r < rows; r++) {
      const src = (k * rows + r) * rowBytes;
      next.data.set(img.data.subarray(src, src + rowBytes), (k * rows * f + r) * next.width * 4);
    }
  }
  return next;
}

/**
 * Enlarges a UV space by `f`: the texture's canvas grows (pixels kept top-left, new texels in its
 * dominant opaque colour). Per-texture UV formats (ModelDoc.perTextureUvSize: free,
 * optifine_entity, multi-file Bedrock): only that texture changes, with its uv size.
 * Shared-resolution formats (Java, Bedrock entity...): the project resolution grows too, and since
 * Blockbench reads every UV against it (`Texture.getUVWidth`), every OTHER texture's canvas grows by
 * `f` as well (new texels transparent, frames kept apart), so all existing UVs sample the same
 * texels. Upscaling them instead would make each face show a 1/f part of its texture.
 */
function growSpace(ctx: BatchContext, index: number, f: number): string {
  const work = ctx.work;
  const res = work.model.resolution;
  const before = `${res.width}x${res.height}`;
  if (index < 0) {
    res.width = work.resolution.width * f;
    res.height = work.resolution.height * f;
    work.touch();
    return `grew the UV space ${before}→${res.width}x${res.height}`;
  }
  const shared = !work.perTextureUvSize;
  const targets = shared ? work.model.textures.map((_, i) => i) : [index];
  let note = '';
  const sizes = targets.map((i) => {
    const s = spaceOf(ctx, i);
    return { i, s, img: textureImage(work.model.textures[i]!) };
  });
  for (const { i, s, img } of sizes) {
    const t = work.model.textures[i]!;
    let next: Image;
    if (i === index) {
      // New texels take the texture's dominant opaque colour: faces packed there stay visible
      // (transparent texels are dropped by the alpha test, so parts would vanish from renders).
      next = createImage(img.width * f, img.height * f, dominantColor(img));
      blit(next, img, 0, 0);
      note = `grew "${t.name}" ${img.width}x${img.height}→${next.width}x${next.height}`;
    } else {
      next = growCanvasPerFrame(img, f, frameCount(img, s.uvW, s.uvH));
    }
    work.updateTexture(t.uuid, { ...textureSourcePatch(next), uv_width: s.uvW * f, uv_height: s.uvH * f });
  }
  if (shared) {
    res.width = work.resolution.width * f;
    res.height = work.resolution.height * f;
    work.touch();
    const others = targets.length - 1;
    note += ` (project resolution ${before}→${res.width}x${res.height}${others ? `; the canvas of ${others} other texture${others > 1 ? 's' : ''} grew the same way, pixels and UVs unchanged` : ''})`;
  }
  return note;
}
