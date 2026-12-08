/**
 * Scene building: turns a ModelDoc into world-space triangles with texel-space UVs and a light
 * factor, following how Blockbench builds its three.js preview (sources in ./README.md):
 * - cube faces: `BufferGeometry.setShape` vertex order, `Cube.preview_controller.updateUV` UV
 *   assignment and face rotation, box-UV re-derivation from `uv_offset` (+ the 1/64 anti-bleed
 *   margin), `updateFaces` (faces with texture `null` are not drawn);
 * - meshes: `MeshFace.getSortedVertices` + `Mesh.preview_controller.updateGeometry` (quads split
 *   (0,1,2)(0,2,3)), flat or smooth normals;
 * - lighting: the `texture.vert.glsl` formula (up 1.0, north/south 0.8, east/west 0.6, down 0.5).
 * The scene is view independent; cameras project it per view.
 */
import type { BbCube, BbCubeFace, BbElement, BbMesh, FaceName, Vec2, Vec3 } from '../bbmodel/types.js';
import { applyAffine, applyLinear, emptyAABB, expandAABB, isEmptyAABB, type AABB, type Affine } from '../doc/math.js';
import type { ModelDoc, TextureInfo } from '../doc/model-doc.js';
import type { Image } from '../image/image.js';
import { TEXTURE_DECODE_BUDGET, TextureDecoder, type TextureImageOptions, type TextureImageResult } from '../image/texture-source.js';
import { textureFrameCount } from '../texture/index.js';

/** RGB triple, 0..255 per channel. */
export type RGB = [number, number, number];

/** Decoded texture pixels plus the factors converting UV units to texel units. */
export interface SceneTexture {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  /** Texels per UV unit horizontally / vertically (vertical accounts for animation frames). */
  uScale: number;
  vScale: number;
}

/** One world-space triangle, ready to be projected by a camera. */
export interface SceneTriangle {
  /** World positions [x0,y0,z0, x1,y1,z1, x2,y2,z2]. */
  p: number[];
  /** Texel coordinates [u0,v0, u1,v1, u2,v2] (only meaningful when `tex` is set). */
  uv: number[];
  /** Light factor per vertex (Blockbench shader formula; 1 when shading is off). */
  light: [number, number, number];
  /** Texture, or null for an untextured face drawn in `color`. */
  tex: SceneTexture | null;
  /** Flat color for untextured faces (element marker color). */
  color: RGB;
  /** Index into `Scene.elements`. */
  el: number;
  /** True when back faces are culled (Blockbench FrontSide material). */
  cull: boolean;
  /** Texel rectangle the face samples from [uMin, vMin, uMax, vMax]; sampling is clamped to it. */
  clamp: [number, number, number, number];
}

/** One rendered element (cube or mesh). */
export interface SceneElement {
  uuid: string;
  name: string;
  highlighted: boolean;
  /** World AABB of the element's rendered geometry. */
  bounds: AABB;
}

export interface Scene {
  triangles: SceneTriangle[];
  elements: SceneElement[];
  /** World AABB of everything rendered, or null when nothing is. */
  bounds: AABB | null;
  /** World-space corner points of every rendered element (flat xyz list), used for framing. */
  points: number[];
  /** Names of textures that are referenced but could not be decoded (drawn as a checker). */
  missingTextures: string[];
  /** Names of textures left undecoded because the call's decode budget was spent (drawn as a checker). */
  overBudgetTextures: string[];
}

export interface SceneOptions {
  /** Render only these nodes and their subtrees (null = everything). */
  only: ReadonlySet<string> | null;
  /** Nodes (with their subtrees) to tint. */
  highlight: ReadonlySet<string>;
  textures?: TextureImageOptions;
  /** Decoded-texture cache shared between several scenes of one render call. */
  cache?: TextureCache;
}

/** Blockbench `markerColors` pastel values (js/marker_colors.ts): untextured faces use these. */
export const MARKER_COLORS: readonly RGB[] = [
  [0xa2, 0xeb, 0xff], [0xff, 0xf8, 0x99], [0xf1, 0xbb, 0x75], [0xff, 0x9b, 0x97], [0xc5, 0xa6, 0xe8],
  [0xa6, 0xc8, 0xff], [0x7b, 0xff, 0xa3], [0xbd, 0xff, 0xa6], [0xff, 0xa5, 0xd5], [0xe0, 0xe9, 0xfb],
];

/**
 * Face light factor for a unit world normal, exactly Blockbench's `texture.vert.glsl`:
 * `yLight = (1 + N.y) / 2; light = yLight * (1 - AMBIENT) + N.x² * XFAC + N.z² * ZFAC + AMBIENT`
 * with AMBIENT 0.5, XFAC -0.15, ZFAC 0.05 → up 1.0, north/south 0.8, east/west 0.6, down 0.5.
 */
export function faceLight(n: Vec3): number {
  const yLight = (1 + n[1]) * 0.5;
  return yLight * 0.5 + n[0] * n[0] * -0.15 + n[2] * n[2] * 0.05 + 0.5;
}

/**
 * Cube face → indices into the 8 box corners (doc/math `boxCorners` order: bit0 = x, bit1 = y,
 * bit2 = z, 0 = from, 1 = to), in Blockbench `setShape` vertex order v0..v3 = top-left, top-right,
 * bottom-left, bottom-right as seen from outside the face. Triangles are (0,2,1) and (2,3,1).
 */
export const CUBE_FACE_CORNERS: Readonly<Record<FaceName, readonly [number, number, number, number]>> = {
  east: [7, 3, 5, 1],
  west: [2, 6, 0, 4],
  up: [2, 3, 6, 7],
  down: [4, 5, 0, 1],
  south: [6, 7, 4, 5],
  north: [3, 2, 1, 0],
};

/** Outward unit normal of each cube face in the cube's own frame. */
export const CUBE_FACE_NORMALS: Readonly<Record<FaceName, Vec3>> = {
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
  south: [0, 0, 1],
  north: [0, 0, -1],
};

/** Blockbench `Canvas.face_order`. */
const FACE_ORDER: readonly FaceName[] = ['east', 'west', 'up', 'down', 'south', 'north'];

/**
 * Per-vertex UVs of a cube face (v0..v3 in {@link CUBE_FACE_CORNERS} order) from its
 * `[u1, v1, u2, v2]` rectangle and rotation, as in Blockbench `Cube.preview_controller.updateUV`:
 * v0 = (u1,v1), v1 = (u2,v1), v2 = (u1,v2), v3 = (u2,v2), then each 90° step rotates the
 * assignment (v0←v2, v2←v3, v3←v1, v1←v0).
 */
export function cubeFaceVertexUVs(uv: readonly [number, number, number, number], rotation = 0): Vec2[] {
  const arr: Vec2[] = [
    [uv[0], uv[1]],
    [uv[2], uv[1]],
    [uv[0], uv[3]],
    [uv[2], uv[3]],
  ];
  let rot = rotation;
  while (rot > 0) {
    const a = arr[0]!;
    arr[0] = arr[2]!;
    arr[2] = arr[3]!;
    arr[3] = arr[1]!;
    arr[1] = a;
    rot -= 90;
  }
  return arr;
}

/**
 * Box-UV face rectangles derived from `uv_offset` and the floored cube size, exactly like
 * Blockbench `Cube.preview_controller.updateUV` (which overwrites the stored face UVs on load).
 */
export function boxUvFaces(cube: Pick<BbCube, 'from' | 'to' | 'uv_offset' | 'mirror_uv'>): Record<FaceName, [number, number, number, number]> {
  const size = [0, 1, 2].map((i) => Math.floor(cube.to[i]! - cube.from[i]! + 0.0000001)) as Vec3;
  const [x, y, z] = size;
  const list: Array<{ face: FaceName; from: Vec2; size: Vec2 }> = [
    { face: 'east', from: [0, z], size: [z, y] },
    { face: 'west', from: [z + x, z], size: [z, y] },
    { face: 'up', from: [z + x, z], size: [-x, -z] },
    { face: 'down', from: [z + x * 2, 0], size: [-x, z] },
    { face: 'south', from: [z * 2 + x, z], size: [x, y] },
    { face: 'north', from: [z, z], size: [x, y] },
  ];
  if (cube.mirror_uv) {
    for (const f of list) {
      f.from[0] += f.size[0];
      f.size[0] *= -1;
    }
    const east = list[0]!, west = list[1]!;
    [east.from, west.from] = [west.from, east.from];
    [east.size, west.size] = [west.size, east.size];
  }
  const off = cube.uv_offset ?? [0, 0];
  const out = {} as Record<FaceName, [number, number, number, number]>;
  for (const f of list) {
    out[f.face] = [f.from[0] + off[0], f.from[1] + off[1], f.from[0] + f.size[0] + off[0], f.from[1] + f.size[1] + off[1]];
  }
  return out;
}

/** Blockbench `MeshFace.getSortedVertices`: reorders a quad's vertices into a non-crossing loop. */
export function sortQuadVertices(keys: readonly string[], verts: Readonly<Record<string, Vec3>>): string[] {
  if (keys.length !== 4) return keys.slice();
  const v = keys.map((k): Vec3 => verts[k] ?? [0, 0, 0]);
  // Is `check` on the other side of the line base1-base2 than `top`?
  const otherSide = (b1: Vec3, b2: Vec3, top: Vec3, check: Vec3): boolean => {
    const d = sub(b2, b1);
    const dd = dot(d, d) || 1;
    const t = dot(sub(top, b1), d) / dd;
    const closest: Vec3 = [b1[0] + d[0] * t, b1[1] + d[1] * t, b1[2] + d[2] * t];
    return dot(sub(closest, top), sub(check, b2)) > 0;
  };
  if (otherSide(v[1]!, v[2]!, v[0]!, v[3]!)) return [keys[2]!, keys[0]!, keys[1]!, keys[3]!];
  if (otherSide(v[0]!, v[1]!, v[2]!, v[3]!)) return [keys[0]!, keys[2]!, keys[1]!, keys[3]!];
  return keys.slice();
}

/**
 * Decoded textures of one render call (shared by its views and tiles): one decode per picture, all
 * of them within {@link TEXTURE_DECODE_BUDGET} (D-FIX-TEXTURE-BUDGET). A texture past the budget is
 * drawn as the missing-texture checker and named in `overBudget`.
 */
export class TextureCache {
  private readonly decoder: TextureDecoder;

  constructor(opts: TextureImageOptions = {}, budget: number = TEXTURE_DECODE_BUDGET) {
    this.decoder = new TextureDecoder(opts, budget);
  }

  /** Names of the textures left undecoded because the call's budget was spent. */
  get overBudget(): ReadonlySet<string> {
    return this.decoder.overBudget;
  }

  /** Decoded pixels of a texture, or null when it cannot be decoded. */
  get(info: TextureInfo): Image | null {
    return this.decoder.get(info.data).image;
  }

  /** The decode result of a texture, with the reason when there are no pixels. */
  result(info: TextureInfo): TextureImageResult {
    return this.decoder.get(info.data);
  }
}

const SINGLE_TEXTURE_FORMATS = new Set(['bedrock', 'bedrock_old', 'skin', 'modded_entity']);
const PER_TEXTURE_UV_FORMATS = new Set(['free', 'optifine_entity']);
const FRONT_SIDE_FORMATS = new Set(['java_block']);

/** Format behaviour flags relevant to rendering (Blockbench `ModelFormat` properties). */
interface FormatFlags {
  singleTexture: boolean;
  perTextureUvSize: boolean;
  cullByDefault: boolean;
  boxUvDefault: boolean;
}

function formatFlags(doc: ModelDoc): FormatFlags {
  const fmt = doc.format;
  const multiFile = Boolean((doc.model as Record<string, unknown>).multi_file_ruleset);
  return {
    singleTexture: SINGLE_TEXTURE_FORMATS.has(fmt) && !(fmt === 'bedrock' && multiFile),
    perTextureUvSize: PER_TEXTURE_UV_FORMATS.has(fmt) || (fmt === 'bedrock' && multiFile),
    cullByDefault: FRONT_SIDE_FORMATS.has(fmt),
    boxUvDefault: doc.boxUv,
  };
}

/** A resolved face material. */
interface Material {
  tex: SceneTexture | null;
  cull: boolean;
}

/**
 * Builds the scene of `doc`: every visible cube and mesh (hidden nodes and their subtrees are
 * skipped, like Blockbench's eye toggle), in outliner order.
 */
export function buildScene(doc: ModelDoc, opts: SceneOptions): Scene {
  const flags = formatFlags(doc);
  const cache = opts.cache ?? new TextureCache(opts.textures);
  const textures = doc.textures();
  const materials = new Map<number, Material>();
  const missing = new Set<string>();
  const overBudget = new Set<string>();
  const defaultTex = textures.find((t) => t.data.use_as_default) ?? textures[0];

  const material = (index: number | undefined): Material => {
    const key = index ?? -1;
    const known = materials.get(key);
    if (known) return known;
    const info = index === undefined ? undefined : textures[index];
    let m: Material = { tex: null, cull: flags.cullByDefault };
    if (info) {
      const sides = info.data.render_sides;
      const cull = sides === 'front' ? true : sides === 'double' ? false : flags.cullByDefault;
      m = { tex: sceneTexture(info, cache, flags, doc, missing, overBudget), cull };
    }
    materials.set(key, m);
    return m;
  };

  const scene: Scene = { triangles: [], elements: [], bounds: null, points: [], missingTextures: [], overBudgetTextures: [] };
  const box = emptyAABB();
  const visit = (uuid: string, inOnly: boolean, highlighted: boolean): void => {
    const node = doc.getNode(uuid);
    const data = node.data;
    if (data.visibility === false) return;
    const only = inOnly || !opts.only || opts.only.has(uuid);
    const hl = highlighted || opts.highlight.has(uuid);
    if (only && (node.kind === 'cube' || node.kind === 'mesh')) {
      const el = scene.elements.length;
      const elBox = emptyAABB();
      const color = MARKER_COLORS[(((data as BbElement).color as number | undefined) ?? 0) % MARKER_COLORS.length] ?? MARKER_COLORS[0]!;
      const t = doc.worldTransform(uuid);
      const ctx: ElementContext = { scene, el, color, material, flags, defaultIndex: defaultTex?.index, box: elBox };
      if (node.kind === 'cube') addCube(ctx, doc, uuid, data as BbCube, t);
      else addMesh(ctx, data as BbMesh, t);
      if (!isEmptyAABB(elBox)) {
        scene.elements.push({ uuid, name: node.name, highlighted: hl, bounds: elBox });
        expandAABB(box, elBox.min);
        expandAABB(box, elBox.max);
      }
    }
    for (const child of node.children) visit(child, only, hl);
  };
  for (const root of doc.roots()) visit(root, false, false);
  scene.bounds = isEmptyAABB(box) ? null : box;
  scene.missingTextures = [...missing].sort();
  scene.overBudgetTextures = [...overBudget].sort();
  return scene;
}

interface ElementContext {
  scene: Scene;
  el: number;
  color: RGB;
  material: (index: number | undefined) => Material;
  flags: FormatFlags;
  defaultIndex: number | undefined;
  box: AABB;
}

function sceneTexture(info: TextureInfo, cache: TextureCache, flags: FormatFlags, doc: ModelDoc, missing: Set<string>, overBudget: Set<string>): SceneTexture {
  const uvW = flags.perTextureUvSize ? info.uvWidth : doc.resolution.width;
  const uvH = flags.perTextureUvSize ? info.uvHeight : doc.resolution.height;
  const decoded = cache.result(info);
  const img = decoded.image;
  if (!img) {
    (decoded.reason === 'budget' ? overBudget : missing).add(info.name);
    return missingChecker(uvW, uvH);
  }
  // Animated textures (frames stacked vertically, only in formats with animated textures):
  // Blockbench `Texture.frameCount`; frame 0 shown.
  const frames = textureFrameCount(doc.format, img.width, img.height, uvW, uvH);
  return { width: img.width, height: img.height, data: img.data, uScale: img.width / uvW, vScale: img.height / frames / uvH };
}

/** Magenta/black checker (one cell per UV unit) standing in for an undecodable texture. */
export function missingChecker(uvW: number, uvH: number): SceneTexture {
  const w = Math.max(1, Math.min(256, Math.round(uvW)));
  const h = Math.max(1, Math.min(256, Math.round(uvH)));
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const on = (x + y) & 1;
      data[i] = on ? 255 : 0;
      data[i + 1] = 0;
      data[i + 2] = on ? 255 : 0;
      data[i + 3] = 255;
    }
  }
  return { width: w, height: h, data, uScale: w / uvW, vScale: h / uvH };
}

/** Blockbench `getRescalingFactor` (Java `rescale`: undo the shrink of a rotated element). */
function rescaleFactor(angle: number): number {
  let a = Math.abs(angle);
  if (a > 45) a = 90 - a;
  return 1 / Math.cos((a * Math.PI) / 180);
}

function addCube(ctx: ElementContext, doc: ModelDoc, uuid: string, cube: BbCube, world: Affine): void {
  let corners = doc.localPoints(uuid);
  if (cube.rescale === true && cube.rotation) {
    const r = cube.rotation.map(rescaleFactor);
    const s: Vec3 = [r[1]! * r[2]!, r[0]! * r[2]!, r[0]! * r[1]!];
    const o = cube.origin ?? [0, 0, 0];
    corners = corners.map((p) => [o[0] + (p[0] - o[0]) * s[0], o[1] + (p[1] - o[1]) * s[1], o[2] + (p[2] - o[2]) * s[2]] as Vec3);
  }
  const wc = corners.map((p) => applyAffine(world, p));
  for (const p of wc) {
    ctx.scene.points.push(p[0], p[1], p[2]);
    expandAABB(ctx.box, p);
  }
  const boxUv = cube.box_uv ?? ctx.flags.boxUvDefault;
  const derived = boxUv ? boxUvFaces(cube) : null;
  const shade = cube.shade !== false;
  for (const name of FACE_ORDER) {
    const face: BbCubeFace = cube.faces[name] ?? { uv: [0, 0, 0, 0] };
    if (face.texture === null) continue;
    const mat = ctx.material(faceTextureIndex(ctx, face.texture));
    let rect = (derived?.[name] ?? face.uv ?? [0, 0, 0, 0]) as [number, number, number, number];
    if (boxUv) rect = insetBoxUv(rect);
    const uvs = cubeFaceVertexUVs(rect, typeof face.rotation === 'number' ? face.rotation : 0);
    const n = normalize(applyLinear(world, CUBE_FACE_NORMALS[name]));
    const l = shade ? faceLight(n) : 1;
    const idx = CUBE_FACE_CORNERS[name];
    const tex = mat.tex;
    const su = tex?.uScale ?? 1, sv = tex?.vScale ?? 1;
    const clamp = clampRect(uvs, su, sv);
    for (const [a, b, c] of [[0, 2, 1], [2, 3, 1]] as const) {
      const pa = wc[idx[a]]!, pb = wc[idx[b]]!, pc = wc[idx[c]]!;
      const ua = uvs[a]!, ub = uvs[b]!, uc = uvs[c]!;
      ctx.scene.triangles.push({
        p: [pa[0], pa[1], pa[2], pb[0], pb[1], pb[2], pc[0], pc[1], pc[2]],
        uv: [ua[0] * su, ua[1] * sv, ub[0] * su, ub[1] * sv, uc[0] * su, uc[1] * sv],
        light: [l, l, l],
        tex,
        color: ctx.color,
        el: ctx.el,
        cull: mat.cull,
        clamp,
      });
    }
  }
}

/**
 * Texture index a face samples: single-texture formats (Bedrock entity, skin...) use the default
 * texture for every drawn face (Blockbench `Texture.getDefault`), others the face's own index.
 */
function faceTextureIndex(ctx: ElementContext, texture: unknown): number | undefined {
  if (ctx.flags.singleTexture) return ctx.defaultIndex;
  return typeof texture === 'number' ? texture : undefined;
}

/** Blockbench's box-UV anti-bleeding margin: 1/64 UV px toward the center on each side. */
function insetBoxUv(uv: readonly [number, number, number, number]): [number, number, number, number] {
  const out: [number, number, number, number] = [uv[0], uv[1], uv[2], uv[3]];
  for (let i = 0; i < 2; i++) {
    const m = out[i]! > out[i + 2]! ? -1 / 64 : 1 / 64;
    out[i] = out[i]! + m;
    out[i + 2] = out[i + 2]! - m;
  }
  return out;
}

/** Texel rectangle covered by a face's UVs (sampling is clamped inside it to avoid bleeding). */
function clampRect(uvs: readonly Vec2[], su: number, sv: number): [number, number, number, number] {
  let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
  for (const [u, v] of uvs) {
    u0 = Math.min(u0, u * su);
    u1 = Math.max(u1, u * su);
    v0 = Math.min(v0, v * sv);
    v1 = Math.max(v1, v * sv);
  }
  // Half-open texel range [min, max): the last sampled texel is max - epsilon (unless empty).
  return [u0, v0, Math.max(u0, u1 - 1e-4), Math.max(v0, v1 - 1e-4)];
}

function addMesh(ctx: ElementContext, mesh: BbMesh, world: Affine): void {
  const verts = mesh.vertices;
  const worldV = new Map<string, Vec3>();
  for (const [key, v] of Object.entries(verts)) {
    const p = applyAffine(world, v);
    worldV.set(key, p);
    ctx.scene.points.push(p[0], p[1], p[2]);
    expandAABB(ctx.box, p);
  }
  const faces = Object.values(mesh.faces).filter((f) => Array.isArray(f.vertices) && f.vertices.length >= 3 && f.vertices.every((k) => verts[k]));
  const sorted = faces.map((f) => (f.vertices.length === 4 ? sortQuadVertices(f.vertices, verts) : f.vertices.slice()));
  const normals = sorted.map((keys) => faceNormal(keys, verts));
  const smooth = mesh.shading === 'smooth' ? smoothNormals(sorted, normals) : null;
  faces.forEach((face, fi) => {
    const keys = sorted[fi]!;
    const mat = ctx.material(faceTextureIndex(ctx, face.texture));
    const tex = mat.tex;
    const su = tex?.uScale ?? 1, sv = tex?.vScale ?? 1;
    const uvOf = (k: string): Vec2 => (face.uv?.[k] as Vec2 | undefined) ?? [0, 0];
    const lightOf = (k: string): number => {
      const n = smooth ? smooth.get(k)! : normals[fi]!;
      return faceLight(normalize(applyLinear(world, n)));
    };
    const clamp = clampRect(keys.map(uvOf), su, sv);
    // Tris as stored; quads (0,1,2)(0,2,3) on the sorted loop; n-gons as a fan (Blockbench only
    // draws tris and quads).
    for (let i = 1; i + 1 < keys.length; i++) {
      const tri = [keys[0]!, keys[i]!, keys[i + 1]!];
      const p = tri.flatMap((k) => worldV.get(k)!);
      const uv = tri.flatMap((k) => {
        const [u, v] = uvOf(k);
        return [u * su, v * sv];
      });
      ctx.scene.triangles.push({
        p,
        uv,
        light: [lightOf(tri[0]!), lightOf(tri[1]!), lightOf(tri[2]!)],
        tex,
        color: ctx.color,
        el: ctx.el,
        cull: mat.cull,
        clamp,
      });
    }
  });
}

/** Blockbench `MeshFace.getNormal(true)`: normalized cross(v1 - v0, v2 - v0) of the sorted loop. */
function faceNormal(keys: readonly string[], verts: Readonly<Record<string, Vec3>>): Vec3 {
  const a = verts[keys[0]!]!, b = verts[keys[1]!]!, c = verts[keys[2]!]!;
  return normalize(cross(sub(b, a), sub(c, a)));
}

/** Blockbench `Mesh.calculateNormals` for smooth shading: average of adjacent face normals. */
function smoothNormals(faces: readonly string[][], normals: readonly Vec3[]): Map<string, Vec3> {
  const acc = new Map<string, Vec3>();
  faces.forEach((keys, fi) => {
    const n = normals[fi]!;
    for (const k of keys) {
      const s = acc.get(k) ?? [0, 0, 0];
      acc.set(k, [s[0] + n[0], s[1] + n[1], s[2] + n[2]]);
    }
  });
  for (const [k, v] of acc) acc.set(k, normalize(v));
  return acc;
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l > 0 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 0];
}
