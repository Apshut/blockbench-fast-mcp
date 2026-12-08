/**
 * Checks that only look at one element: Java bounds / rotation / texture references, Bedrock box
 * UV rules, and the local quality lints (zero size, UV problems, missing textures).
 */
import { FACE_NAMES, type BbCube, type BbCubeFace, type BbMesh, type FaceName, type Vec3 } from '../bbmodel/types.js';
import type { ModelDoc, NodeInfo, TextureInfo } from '../doc/model-doc.js';
import { round4 } from '../doc/math.js';
import type { Image } from '../image/image.js';
import { textureFrameCount } from '../texture/frames.js';
import { describeJavaRotation } from './java-version.js';
import type { Reporter } from './report.js';

// Box UV layout sizes, the same rule as ops/uv.ts `boxUvSize` / `boxFootprint` (validate may not
// import ops, which imports validate: docs/ARCHITECTURE.md "Dependency rules"). Blockbench floors
// box UV sizes (cube.js `size(undefined, !Format.box_uv_float_size)`), D-OPS-BOXUV. Only
// modded_entity sets box_uv_float_size, so it keeps the raw size.
const boxUvSize = (c: BbCube, float: boolean): Vec3 =>
  [0, 1, 2].map((i) => {
    const s = Math.abs(c.to[i]! - c.from[i]!);
    return float ? s : Math.max(0, Math.floor(c.to[i]! - c.from[i]! + 1e-7));
  }) as Vec3;
const boxFootprint = ([sx, sy, sz]: Vec3): [number, number] => [2 * (sz + sx), sz + sy];

type Op = Record<string, unknown>;

const EPS = 1e-6;
/** UV rectangles may exceed the texture by this much (float noise) before being reported. */
const UV_TOLERANCE = 1e-4;

/** Face texture state: `none` = explicitly no texture (null), `unassigned`, `dangling` (index out of range) or `ok`. */
export type FaceRef =
  | { kind: 'none' | 'unassigned' | 'dangling' }
  | { kind: 'ok'; tex: TextureInfo };

/** Resolves what a face (cube or mesh) points at. */
export function faceRef(textures: readonly TextureInfo[], face: { texture?: unknown }): FaceRef {
  const t = face.texture;
  if (t === null) return { kind: 'none' };
  if (typeof t !== 'number') return { kind: 'unassigned' };
  const tex = textures[t];
  return tex ? { kind: 'ok', tex } : { kind: 'dangling' };
}

/** Faces that render: not disabled and not explicitly texture-less. */
export function visibleFaces(c: BbCube): Array<[FaceName, BbCubeFace]> {
  const out: Array<[FaceName, BbCubeFace]> = [];
  for (const name of FACE_NAMES) {
    const f = c.faces[name];
    if (f && f.enabled !== false && f.texture !== null) out.push([name, f]);
  }
  return out;
}

/** Size [w, h, d] of a cube along x, y, z (absolute, without inflate). */
export function cubeSize(c: BbCube): Vec3 {
  return [Math.abs(c.to[0] - c.from[0]), Math.abs(c.to[1] - c.from[1]), Math.abs(c.to[2] - c.from[2])];
}

/** Model-space dimensions [a, b] of a cube face (north/south: x by y; east/west: z by y; up/down: x by z). */
export function faceDims(size: Vec3, face: FaceName): [number, number] {
  if (face === 'north' || face === 'south') return [size[0], size[1]];
  if (face === 'east' || face === 'west') return [size[2], size[1]];
  return [size[0], size[2]];
}

const AXIS_NAMES = ['x', 'y', 'z'] as const;

/** Runs every element-local check on one node. */
export function checkElement(r: Reporter, n: NodeInfo): void {
  if (n.kind === 'group') return;
  if (n.kind === 'mesh') {
    if (r.set === 'java_block' || r.set === 'java_item') {
      r.node('java.mesh_not_supported', n.uuid, `Mesh "${n.name}" cannot be exported to a Java block/item model; it will be dropped.`);
    }
    if (r.set === 'bedrock_entity') {
      r.node('bedrock.mesh_not_supported', n.uuid, `Mesh "${n.name}" has no Bedrock geometry equivalent; it will be dropped on export.`);
    }
    checkMeshFaces(r, n, n.data as BbMesh);
    return;
  }
  if (n.kind === 'other') {
    if (r.set === 'java_block' || r.set === 'java_item') {
      r.node('java.element_ignored', n.uuid, `${n.type} "${n.name}" is ignored by the Java exporter.`);
    }
    return;
  }
  const c = n.data as BbCube;
  const java = r.set === 'java_block' || r.set === 'java_item';
  if (java) {
    checkJavaBounds(r, n, c);
    checkJavaRotation(r, n, c);
    checkJavaTextureRefs(r, n, c);
  }
  if (r.set === 'bedrock_entity') checkBedrockCube(r, n, c);
  checkZeroSize(r, n, c);
  checkCubeUvs(r, n, c);
  checkFaceTextures(r, n, c, java);
  checkTransparentFaces(r, n, c);
}

// ------------------------------------------------------------------ Java

/**
 * Java from/to must stay within -16..32 (inflate included). The suggested fix keeps the cube's
 * size: an axis whose extent fits in the 48 px range is TRANSLATED back inside (a `move`, which
 * also carries the pivot); only an axis longer than the whole range is shrunk to fill it. Clamping
 * each end independently would flatten a cube lying fully outside into a plane.
 */
function checkJavaBounds(r: Reporter, n: NodeInfo, c: BbCube): void {
  const infl = typeof c.inflate === 'number' ? c.inflate : 0;
  const bad: string[] = [];
  const move: Vec3 = [0, 0, 0];
  const shrink: boolean[] = [false, false, false];
  for (let i = 0; i < 3; i++) {
    const lo = Math.min(c.from[i]!, c.to[i]!) - infl;
    const hi = Math.max(c.from[i]!, c.to[i]!) + infl;
    if (lo < -16 - EPS || hi > 32 + EPS) {
      bad.push(`${AXIS_NAMES[i]} ${round4(lo)}..${round4(hi)}`);
      if (hi - lo <= 48 + EPS) move[i] = round4(lo < -16 ? -16 - lo : 32 - hi);
      else shrink[i] = true;
    }
  }
  if (!bad.length) return;
  let op: Op;
  if (!shrink.some(Boolean)) {
    op = { op: 'update', target: n.id, move };
  } else {
    // Longer than the whole range on some axis: fill the range there (the size must change), and
    // translate the other offending axes as above.
    const from: Vec3 = [...c.from];
    const to: Vec3 = [...c.to];
    for (let i = 0; i < 3; i++) {
      if (shrink[i]) {
        const lo = Math.min(-16 + infl, 8), hi = Math.max(32 - infl, 8);
        const asc = c.from[i]! <= c.to[i]!;
        from[i] = round4(asc ? lo : hi);
        to[i] = round4(asc ? hi : lo);
      } else {
        from[i] = round4(c.from[i]! + move[i]!);
        to[i] = round4(c.to[i]! + move[i]!);
      }
    }
    op = { op: 'update', target: n.id, set: { from, to } };
  }
  r.node('java.element_bounds', n.uuid, `Cube "${n.name}" leaves the allowed -16..32 px range (${bad.join(', ')}); Minecraft rejects the model.`, {
    ops: [op],
  });
}

function checkJavaRotation(r: Reporter, n: NodeInfo, c: BbCube): void {
  const rot = c.rotation;
  if (!rot) return;
  const rules = r.rotationRules;
  const axes = rot.map((v, i) => (Math.abs(v) > 1e-9 ? i : -1)).filter((i) => i >= 0);
  if (!axes.length) return;
  if (!rules.multiAxis && axes.length > 1) {
    r.node(
      'java.rotation_axes',
      n.uuid,
      `Cube "${n.name}" rotates around ${axes.length} axes (${rot.join(', ')}); this Java version allows one axis only (multi-axis needs 1.21.11 / 25w46a).`,
    );
    return;
  }
  if (rules.multiAxis) return;
  const axis = axes[0]!;
  const angle = rot[axis]!;
  const abs = Math.abs(angle);
  const stepOk = rules.angleStep === null || Math.abs(abs / rules.angleStep - Math.round(abs / rules.angleStep)) < 1e-6;
  const rangeOk = rules.maxAngle === null || abs <= rules.maxAngle + EPS;
  if (stepOk && rangeOk) return;
  let fixed = rules.angleStep === null ? abs : Math.round(abs / rules.angleStep) * rules.angleStep;
  if (rules.maxAngle !== null) fixed = Math.min(fixed, rules.maxAngle);
  const set: Vec3 = [0, 0, 0];
  set[axis] = round4(Math.sign(angle) * fixed);
  r.node('java.rotation_angle', n.uuid, `Cube "${n.name}" rotates ${angle} deg around ${AXIS_NAMES[axis]}; allowed: ${describeJavaRotation(rules)}.`, {
    ops: [{ op: 'update', target: n.id, set: { rotation: set } }],
  });
}

function checkJavaTextureRefs(r: Reporter, n: NodeInfo, c: BbCube): void {
  const dangling = FACE_NAMES.filter((f) => c.faces[f] && faceRef(r.textures, c.faces[f]!).kind === 'dangling');
  if (!dangling.length) return;
  r.node('java.texture_ref', n.uuid, `Cube "${n.name}": faces ${dangling.join(', ')} reference a texture that does not exist.`);
}

// ------------------------------------------------------------------ Bedrock

function boxUvEnabled(doc: ModelDoc, c: BbCube): boolean {
  return c.box_uv ?? doc.boxUv;
}

function checkBedrockCube(r: Reporter, n: NodeInfo, c: BbCube): void {
  const doc = r.doc;
  if (c.rotation && c.rotation.some((v) => Math.abs(v) > 1e-9) && !Array.isArray(c.origin)) {
    // Blockbench (and this library's preview) default a missing cube origin to [0, 0, 0], while the
    // Bedrock export writes the box center, around which the game turns a cube without "pivot".
    r.node('bedrock.pivot', n.uuid, `Rotated cube "${n.name}" has no pivot: Blockbench and the preview rotate it around [0, 0, 0], but the Bedrock export (like the game for a cube without pivot) rotates it around its center, so the game would not match the preview. Set the pivot.`, {
      ops: [{ op: 'set_pivot', target: n.id, origin: 'center' }],
    });
  }
  if (!boxUvEnabled(doc, c)) return;
  const [w, h, d] = cubeSize(c);
  const [u, v] = c.uv_offset ?? [0, 0];
  const res = doc.resolution;
  // The layout uses the FLOORED size, as Blockbench and ops/uv.ts do (D-OPS-BOXUV); the raw size
  // would flag a 2.5 px cube whose floored faces fit.
  const [fw, fh] = boxFootprint(boxUvSize(c, doc.format === 'modded_entity'));
  const right = u + fw;
  const bottom = v + fh;
  if (u < -UV_TOLERANCE || v < -UV_TOLERANCE || right > res.width + UV_TOLERANCE || bottom > res.height + UV_TOLERANCE) {
    r.node(
      'bedrock.uv_bounds',
      n.uuid,
      `Box UV of "${n.name}" covers u ${round4(u)}..${round4(right)}, v ${round4(v)}..${round4(bottom)} but the texture is ${res.width}x${res.height}.`,
    );
  }
  const bad: string[] = [];
  const size: Vec3 = [w, h, d];
  for (const [name, f] of visibleFaces(c)) {
    const [fa, fb] = faceDims(size, name);
    const du = Math.abs(f.uv[2] - f.uv[0]);
    const dv = Math.abs(f.uv[3] - f.uv[1]);
    if (Math.abs(du - fa) > 1 + EPS || Math.abs(dv - fb) > 1 + EPS) bad.push(name);
  }
  if (bad.length) {
    r.node('bedrock.box_uv_size', n.uuid, `Box UV faces of "${n.name}" (${bad.join(', ')}) do not match the cube size ${round4(w)}x${round4(h)}x${round4(d)}; Bedrock only keeps the UV origin and derives the faces from the size.`, {
      ops: [{ op: 'set_uv', target: n.id, uv_offset: [u, v] }],
    });
  }
}

// ------------------------------------------------------------------ quality lints

function checkZeroSize(r: Reporter, n: NodeInfo, c: BbCube): void {
  const infl = typeof c.inflate === 'number' ? c.inflate : 0;
  const size = cubeSize(c);
  const flat = size.map((s, i) => (s + 2 * infl < EPS ? AXIS_NAMES[i] : '')).filter(Boolean);
  if (flat.length >= 2) {
    r.node('lint.zero_size', n.uuid, `Cube "${n.name}" has no size along ${flat.join(' and ')}: it is a line or a point and renders nothing.`, {
      ops: [{ op: 'delete', target: n.id }],
    });
  } else if (flat.length === 1) {
    r.node('lint.zero_size', n.uuid, `Cube "${n.name}" is flat along ${flat[0]} (a plane). Fine for crossed planes; the two faces on that axis coincide.`, { severity: 'info' });
  }
}

function checkCubeUvs(r: Reporter, n: NodeInfo, c: BbCube): void {
  const doc = r.doc;
  const box = boxUvEnabled(doc, c);
  const skipBounds = box && r.set === 'bedrock_entity';
  // Box UV cubes elsewhere: the faces follow uv_offset, so the whole layout is checked and the fix
  // moves uv_offset (a per-face set_uv is refused by model_edit on box UV cubes).
  const boxLayout = box && !skipBounds;
  let boxTex: { w: number; h: number } | null = null;
  const size = cubeSize(c);
  const degenerate: FaceName[] = [];
  const inverted: FaceName[] = [];
  const outside: FaceName[] = [];
  const shifts: Op[] = [];
  let unfixable = false;
  for (const [name, f] of visibleFaces(c)) {
    const ref = faceRef(r.textures, f);
    if (ref.kind === 'dangling') continue;
    const uvW = ref.kind === 'ok' ? ref.tex.uvWidth : doc.resolution.width;
    const uvH = ref.kind === 'ok' ? ref.tex.uvHeight : doc.resolution.height;
    const [u1, v1, u2, v2] = f.uv;
    if (!box && ref.kind === 'ok') {
      const [fa, fb] = faceDims(size, name);
      const du = u2 - u1;
      const dv = v2 - v1;
      if (fa > EPS && fb > EPS && (Math.abs(du) < EPS || Math.abs(dv) < EPS)) degenerate.push(name);
      else if (du < 0 || dv < 0) inverted.push(name);
    }
    if (skipBounds) continue;
    if (boxLayout) {
      boxTex ??= { w: uvW, h: uvH };
      continue;
    }
    if (f.uv.every((v) => v === 0)) continue; // untouched default UV: reported as degenerate when it matters
    const loU = Math.min(u1, u2), hiU = Math.max(u1, u2), loV = Math.min(v1, v2), hiV = Math.max(v1, v2);
    if (loU < -UV_TOLERANCE || hiU > uvW + UV_TOLERANCE || loV < -UV_TOLERANCE || hiV > uvH + UV_TOLERANCE) {
      outside.push(name);
      const su = shiftInto(loU, hiU, uvW);
      const sv = shiftInto(loV, hiV, uvH);
      if (su === null || sv === null) unfixable = true;
      else shifts.push({ op: 'set_uv', target: n.id, face: name, uv: [round4(u1 + su), round4(v1 + sv), round4(u2 + su), round4(v2 + sv)] });
    }
  }
  if (boxLayout && boxTex) {
    const [u, v] = c.uv_offset ?? [0, 0];
    const [fw, fh] = boxFootprint(boxUvSize(c, doc.format === 'modded_entity'));
    if (u < -UV_TOLERANCE || v < -UV_TOLERANCE || u + fw > boxTex.w + UV_TOLERANCE || v + fh > boxTex.h + UV_TOLERANCE) {
      const su = shiftInto(u, u + fw, boxTex.w);
      const sv = shiftInto(v, v + fh, boxTex.h);
      const fixable = su !== null && sv !== null;
      r.node(
        'lint.uv_out_of_bounds',
        n.uuid,
        `Cube "${n.name}": the box UV layout covers u ${round4(u)}..${round4(u + fw)}, v ${round4(v)}..${round4(v + fh)} but the texture is ${boxTex.w}x${boxTex.h}; texels outside it are undefined.${fixable ? '' : ' No uv_offset fits it: shrink the cube or enlarge the texture.'}`,
        { ops: fixable ? [{ op: 'set_uv', target: n.id, uv_offset: [round4(u + su), round4(v + sv)] }] : [] },
      );
    }
  }
  if (degenerate.length) {
    r.node('lint.uv_degenerate', n.uuid, `Cube "${n.name}": faces ${degenerate.join(', ')} have a UV rectangle without area, so the texture is smeared or invisible.`, {
      ops: [{ op: 'auto_uv', target: n.id, mode: 'per_face' }],
    });
  }
  if (inverted.length) {
    r.node('lint.uv_inverted', n.uuid, `Cube "${n.name}": faces ${inverted.join(', ')} have flipped UVs (the texture is mirrored there). Intended?`);
  }
  if (outside.length) {
    r.node('lint.uv_out_of_bounds', n.uuid, `Cube "${n.name}": UVs of ${outside.join(', ')} leave the texture; texels outside it are undefined.`, {
      ops: unfixable ? [] : shifts,
    });
  }
}

/** Shift that moves [lo, hi] inside [0, size] without resizing, or null if it cannot fit. */
function shiftInto(lo: number, hi: number, size: number): number | null {
  if (hi - lo > size + UV_TOLERANCE) return null;
  if (lo < 0) return -lo;
  if (hi > size) return size - hi;
  return 0;
}

function checkFaceTextures(r: Reporter, n: NodeInfo, c: BbCube, java: boolean): void {
  const doc = r.doc;
  if (!doc.model.textures.length) return;
  const missing: FaceName[] = [];
  const counts = new Map<string, number>();
  for (const [name, f] of visibleFaces(c)) {
    const ref = faceRef(r.textures, f);
    if (ref.kind === 'unassigned' || (ref.kind === 'dangling' && !java)) missing.push(name);
    else if (ref.kind === 'ok') counts.set(ref.tex.uuid, (counts.get(ref.tex.uuid) ?? 0) + 1);
  }
  if (!missing.length) return;
  let pick: string | undefined;
  if (doc.model.textures.length === 1) pick = doc.model.textures[0]!.uuid;
  else if (counts.size) pick = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const ops: Op[] = pick ? [{ op: 'assign_texture', target: n.id, texture: doc.shortId(pick), faces: missing }] : [];
  r.node('lint.face_without_texture', n.uuid, `Cube "${n.name}": faces ${missing.join(', ')} have no texture (rendered as missing).`, { ops });
}

/**
 * Decoded embedded textures kept between runs, keyed by source (textures rarely change between
 * edits, and model_edit lints after every batch). At most KEPT_BYTES in all, counting the RGBA
 * pixels AND the source string each entry keeps alive after its model is gone (128 MiB: a
 * 4096x4096 texture, 64 MiB, fits with a source under 64 MiB), and 16 entries; the least recently used go first. It used
 * to keep 16 images of any size, up to 1 GiB plus their sources (D-FIX-TEXTURE-BUDGET).
 */
const keptImages = new Map<string, Image | null>();
const KEPT_BYTES = 128 * 1024 * 1024;
const KEPT_ENTRIES = 16;
let keptBytes = 0;
const costOf = (key: string, img: Image | null) => key.length + (img ? img.width * img.height * 4 : 0);

function keep(key: string, img: Image | null): void {
  const cost = costOf(key, img);
  if (cost > KEPT_BYTES) return;
  for (const [old, oldImg] of keptImages) {
    if (keptBytes + cost <= KEPT_BYTES && keptImages.size < KEPT_ENTRIES) break;
    keptImages.delete(old);
    keptBytes -= costOf(old, oldImg);
  }
  keptImages.set(key, img);
  keptBytes += cost;
}

/** Pixels of an embedded texture: kept from an earlier run, else decoded within this run's budget. */
function textureImageOf(r: Reporter, tex: TextureInfo): Image | null {
  const key = typeof tex.data.source === 'string' ? tex.data.source : '';
  if (!key.startsWith('data:')) return null;
  const kept = keptImages.get(key);
  if (kept !== undefined) {
    keptImages.delete(key); // most recently used last
    keptImages.set(key, kept);
    return kept;
  }
  const decoded = r.textureImages.get(tex.data);
  if (decoded.image || decoded.reason !== 'budget') keep(key, decoded.image);
  return decoded.image;
}

/**
 * Animation frames of a texture image, stacked vertically: Blockbench `Texture.frameCount`, as
 * texture/preview.ts and the renderer count them (1 for a still texture).
 */
function framesOf(doc: ModelDoc, tex: TextureInfo, img: Image): number {
  return textureFrameCount(
    doc.format,
    img.width,
    img.height,
    doc.perTextureUvSize ? tex.uvWidth : doc.resolution.width,
    doc.perTextureUvSize ? tex.uvHeight : doc.resolution.height,
  );
}

/** Pixel rectangle of a UV rectangle (UV space uvW x uvH) within ONE frame, unclamped. */
interface FrameRect {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** Height of one frame in pixels. */
  frameHeight: number;
}

/** The UV space maps onto one frame of the strip (Blockbench, the renderer and the game all do). */
function frameRect(img: Image, uv: readonly number[], uvW: number, uvH: number, frames: number): FrameRect {
  const frameHeight = Math.floor(img.height / frames);
  const sx = img.width / uvW, sy = frameHeight / uvH;
  return {
    x0: Math.floor(Math.min(uv[0]!, uv[2]!) * sx + 1e-6),
    x1: Math.ceil(Math.max(uv[0]!, uv[2]!) * sx - 1e-6),
    y0: Math.floor(Math.min(uv[1]!, uv[3]!) * sy + 1e-6),
    y1: Math.ceil(Math.max(uv[1]!, uv[3]!) * sy - 1e-6),
    frameHeight,
  };
}

/** Whether `test` holds for the alpha of every texel of `rect` in every one of the `frames` frames. */
function alphaInEveryFrame(img: Image, rect: FrameRect, frames: number, test: (alpha: number) => boolean): boolean {
  for (let k = 0; k < frames; k++) {
    const top = k * rect.frameHeight;
    for (let y = rect.y0; y < rect.y1; y++) {
      for (let x = rect.x0; x < rect.x1; x++) if (!test(img.data[((top + y) * img.width + x) * 4 + 3]!)) return false;
    }
  }
  return true;
}

/**
 * True when every texel of the UV rectangle is fully transparent in every animation frame (the game
 * plays them all), the part outside the image ignored; false when nothing of it is inside.
 */
function rectTransparent(img: Image, uv: readonly number[], uvW: number, uvH: number, frames: number): boolean {
  const r = frameRect(img, uv, uvW, uvH, frames);
  const rect = { ...r, x0: Math.max(0, r.x0), x1: Math.min(img.width, r.x1), y0: Math.max(0, r.y0), y1: Math.min(r.frameHeight, r.y1) };
  if (rect.x1 <= rect.x0 || rect.y1 <= rect.y0) return false; // degenerate or outside: other lints report it
  return alphaInEveryFrame(img, rect, frames, (a) => a === 0);
}

/**
 * True when every texel of the UV rectangle is fully opaque in every animation frame; false when the
 * rectangle has no area or leaves the frame.
 */
function rectOpaque(img: Image, uv: readonly number[], uvW: number, uvH: number, frames: number): boolean {
  const rect = frameRect(img, uv, uvW, uvH, frames);
  if (rect.x0 < 0 || rect.y0 < 0 || rect.x1 > img.width || rect.y1 > rect.frameHeight || rect.x1 <= rect.x0 || rect.y1 <= rect.y0) return false;
  return alphaInEveryFrame(img, rect, frames, (a) => a === 255);
}

/**
 * lint.face_transparent: faces whose whole UV rectangle is transparent (in every frame of an
 * animated texture) render invisible (agent-UX F2).
 */
function checkTransparentFaces(r: Reporter, n: NodeInfo, c: BbCube): void {
  if (!r.enabled('lint.face_transparent') || !r.inScope(n.uuid)) return;
  const clear: FaceName[] = [];
  let visible = 0;
  for (const [name, f] of visibleFaces(c)) {
    const ref = faceRef(r.textures, f);
    if (ref.kind !== 'ok' || !Array.isArray(f.uv)) continue;
    visible++;
    const img = textureImageOf(r, ref.tex);
    if (img && rectTransparent(img, f.uv, ref.tex.uvWidth, ref.tex.uvHeight, framesOf(r.doc, ref.tex, img))) clear.push(name);
  }
  if (!clear.length) return;
  const all = clear.length === visible;
  r.node('lint.face_transparent', n.uuid, `Cube "${n.name}": ${all ? 'every face maps' : `faces ${clear.join(', ')} map`} onto fully transparent texels, so ${all ? 'the cube renders invisible' : 'they render invisible'}. Paint that texture area (texture_edit; model_render uv:true shows where).`);
}

/** Formats whose drawn faces all sample the default texture (as render/scene.ts; validate may not import render). */
const SINGLE_TEXTURE_FORMATS = new Set(['bedrock', 'bedrock_old', 'skin', 'modded_entity']);

/**
 * Whether a drawn face is opaque everywhere, as the renderer draws it: single-texture formats sample
 * the default texture (`use_as_default`, else the first) on every face; elsewhere a face without a
 * texture is a solid colour (Blockbench's marker colour, Minecraft's missing texture) and a textured
 * face is opaque when every texel under its UV rectangle is, in every frame of an animated texture
 * (the game plays them all). False whenever it cannot be told: a
 * dangling reference, a texture without readable pixels (external file, decode budget) or a UV
 * rectangle that leaves the texture.
 */
export function faceOpaque(r: Reporter, f: BbCubeFace): boolean {
  const doc = r.doc;
  const single = SINGLE_TEXTURE_FORMATS.has(doc.format) && !(doc.format === 'bedrock' && doc.model['multi_file_ruleset']);
  let tex: TextureInfo | undefined;
  if (single) {
    if (!r.textures.length) return true;
    tex = r.textures.find((t) => t.data.use_as_default) ?? r.textures[0];
  } else {
    const ref = faceRef(r.textures, f);
    if (ref.kind === 'unassigned') return true;
    if (ref.kind !== 'ok') return false;
    tex = ref.tex;
  }
  if (!tex || !Array.isArray(f.uv)) return false;
  const img = textureImageOf(r, tex);
  return !!img && rectOpaque(img, f.uv, tex.uvWidth, tex.uvHeight, framesOf(doc, tex, img));
}

function checkMeshFaces(r: Reporter, n: NodeInfo, m: BbMesh): void {
  const doc = r.doc;
  let unassigned = 0;
  let outside = 0;
  for (const f of Object.values(m.faces)) {
    const ref = faceRef(r.textures, f);
    if (ref.kind === 'unassigned' || ref.kind === 'dangling') unassigned++;
    if (ref.kind === 'dangling') continue;
    const uvW = ref.kind === 'ok' ? ref.tex.uvWidth : doc.resolution.width;
    const uvH = ref.kind === 'ok' ? ref.tex.uvHeight : doc.resolution.height;
    if (ref.kind !== 'none' && Object.values(f.uv).some(([u, v]) => u < -UV_TOLERANCE || u > uvW + UV_TOLERANCE || v < -UV_TOLERANCE || v > uvH + UV_TOLERANCE)) outside++;
  }
  if (unassigned && doc.model.textures.length) {
    r.node('lint.face_without_texture', n.uuid, `Mesh "${n.name}": ${unassigned} face(s) have no texture.`);
  }
  if (outside) r.node('lint.uv_out_of_bounds', n.uuid, `Mesh "${n.name}": ${outside} face(s) have UVs outside the texture.`);
}
