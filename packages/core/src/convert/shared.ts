/** Helpers shared by the Java and Bedrock converters. */
import type { BbTexture, Vec3 } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import { eulerToMatrix, round4, type Affine } from '../doc/math.js';
import type { ModelDoc } from '../doc/model-doc.js';
import { encodePng } from '../image/png.js';
import { decodeTextureImage, type TextureImageOptions } from '../image/texture-source.js';
import type { ExportedTexture, LossyStep } from './types.js';

/** Collects lossy steps, merging repeated ones: one step per id, details joined (first few shown). */
export class LossyLog {
  private readonly groups = new Map<string, { what: string; items: string[] }>();

  /** Records that `item` was affected by the step `step`; `what` explains the step (first call wins). */
  note(step: string, what: string, item: string): void {
    const g = this.groups.get(step);
    if (g) g.items.push(item);
    else this.groups.set(step, { what, items: [item] });
  }

  steps(): LossyStep[] {
    const shown = 6;
    return [...this.groups].map(([step, { what, items }]) => ({
      step,
      detail: `${what}: ${items.slice(0, shown).join('; ')}${items.length > shown ? ` (and ${items.length - shown} more)` : ''}`,
    }));
  }
}

/** Euler degrees [x, y, z] (order ZYX, as in doc/math) of a rotation matrix. */
export function matrixToEuler(m: Affine['m']): Vec3 {
  const deg = 180 / Math.PI;
  const y = Math.asin(Math.max(-1, Math.min(1, -m[6])));
  if (Math.abs(m[6]) < 0.999999) {
    return [Math.atan2(m[7], m[8]) * deg, y * deg, Math.atan2(m[3], m[0]) * deg];
  }
  return [Math.atan2(-m[5], m[4]) * deg, y * deg, 0];
}

/** Solves the 3x3 system `a x = b` (row-major) by Cramer's rule; null when singular. */
function solve3(a: number[], b: Vec3): Vec3 | null {
  const det = (m: number[]) =>
    m[0]! * (m[4]! * m[8]! - m[5]! * m[7]!) - m[1]! * (m[3]! * m[8]! - m[5]! * m[6]!) + m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);
  const d = det(a);
  if (Math.abs(d) < 1e-12) return null;
  const col = (i: number): number[] => a.map((v, k) => (k % 3 === i ? b[Math.floor(k / 3)]! : v));
  return [det(col(0)) / d, det(col(1)) / d, det(col(2)) / d];
}

/**
 * Expresses the rigid map p -> M p + t (M a rotation) as a rotation around a pivot: returns the pivot
 * closest to `near` on the rotation axis, or null when the map has a translation along its axis
 * (a screw motion, not a rotation).
 */
export function pivotOfRotation(m: Affine['m'], t: Vec3, near: Vec3): Vec3 | null {
  // (I - M) o = t. I - M is singular along the axis: regularize, then verify.
  const a = [1 - m[0], -m[1], -m[2], -m[3], 1 - m[4], -m[5], -m[6], -m[7], 1 - m[8]];
  const ata = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) ata[i * 3 + j]! += a[k * 3 + i]! * a[k * 3 + j]!;
  for (let i = 0; i < 3; i++) ata[i * 4]! += 1e-9;
  const atb: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) atb[i]! += a[k * 3 + i]! * t[k]!;
  const o = solve3(ata, atb);
  if (!o) return null;
  const residual = [0, 1, 2].map((r) => a[r * 3]! * o[0] + a[r * 3 + 1]! * o[1] + a[r * 3 + 2]! * o[2] - t[r]!);
  if (residual.some((v) => Math.abs(v) > 1e-4)) return null;
  const u = rotationAxis(m);
  if (!u) return o;
  const s = (near[0] - o[0]) * u[0] + (near[1] - o[1]) * u[1] + (near[2] - o[2]) * u[2];
  return [o[0] + u[0] * s, o[1] + u[1] * s, o[2] + u[2] * s];
}

/** Unit axis of the rotation matrix `m`, or null when `m` is (numerically) the identity. */
export function rotationAxis(m: Affine['m']): Vec3 | null {
  // The axis is the direction I - M maps to zero: the cross product of two independent rows.
  const a = [1 - m[0], -m[1], -m[2], -m[3], 1 - m[4], -m[5], -m[6], -m[7], 1 - m[8]];
  const rows = [[0, 1], [1, 2], [2, 0]].map(([p, q]) => cross(a.slice(p! * 3, p! * 3 + 3) as Vec3, a.slice(q! * 3, q! * 3 + 3) as Vec3));
  const axis = rows.sort((x, y) => norm(y) - norm(x))[0]!;
  const len = norm(axis);
  if (len < 1e-9) return null;
  return [axis[0] / len, axis[1] / len, axis[2] / len];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function norm(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

export interface BakedRotation {
  rotation: Vec3;
  origin: Vec3;
  /** Group rotations were merged into the element rotation. */
  baked: boolean;
  /**
   * Translation (px) to add to the element's from/to before applying `rotation` around `origin`.
   * Set when the merged motion also slides along its own axis (a screw motion: a tilted ear on a
   * tilted head), which no rotation around a point reproduces alone.
   */
  offset?: Vec3;
  /** False when Euler angles cannot reproduce the merged rotation; the element rotation alone is returned. */
  ok: boolean;
  /** The format has no bone rig (java_block): ancestor group rotations are ignored, as in Blockbench. */
  ignored?: boolean;
}

const isRotated = (r: Vec3 | undefined): boolean => !!r && r.some((v) => Math.abs(v) > 1e-9);

/**
 * World rotation of a cube as a single rotation around a pivot, merging the rotations of its ancestor
 * groups (Java models have no group rotation). With no rotated ancestor the cube's own rotation and
 * origin are returned unchanged.
 */
export function bakeGroupRotations(doc: ModelDoc, uuid: string): BakedRotation {
  const node = doc.getNode(uuid);
  const data = node.data as { rotation?: Vec3; origin?: Vec3; from: Vec3; to: Vec3 };
  const own: Vec3 = data.rotation ?? [0, 0, 0];
  const ownOrigin: Vec3 = data.origin ?? [(data.from[0] + data.to[0]) / 2, (data.from[1] + data.to[1]) / 2, (data.from[2] + data.to[2]) / 2];
  const rotatedGroups = doc.ancestors(uuid).map((a) => doc.getNode(a)).filter((g) => isRotated((g.data as { rotation?: Vec3 }).rotation));
  // Without a bone rig (java_block) group rotation has no effect anywhere: nothing to bake.
  if (rotatedGroups.length && !doc.boneRig) return { rotation: own, origin: ownOrigin, baked: false, ok: true, ignored: true };
  if (!rotatedGroups.length) return { rotation: own, origin: ownOrigin, baked: false, ok: true };
  if (!isRotated(own) && rotatedGroups.length === 1) {
    const g = rotatedGroups[0]!.data as { rotation: Vec3; origin: Vec3 };
    return { rotation: g.rotation, origin: g.origin, baked: true, ok: true };
  }
  const t = doc.worldTransform(uuid);
  const dropped: BakedRotation = { rotation: own, origin: ownOrigin, baked: false, ok: false };
  const rotation = matrixToEuler(t.m).map(round4) as Vec3;
  // Verify the merged rotation reproduces the world matrix (Euler extraction is exact, this guards gimbal cases).
  const back = eulerToMatrix(rotation);
  if (back.some((v, i) => Math.abs(v - t.m[i]!) > 1e-3)) return dropped;
  const pivot = pivotOfRotation(t.m, t.t, ownOrigin);
  if (pivot) return { rotation, origin: pivot.map(round4) as Vec3, baked: true, ok: true };
  // p -> M p + t has a translation along the rotation axis u (a screw motion). Moving the element by
  // s = (t . u) u first leaves t - s, which lies across the axis, so a pivot c with (I - M) c = t - s
  // exists, and M (p + s - c) + c = M p + t, since M s = s. s is the shortest such move.
  const u = rotationAxis(t.m);
  if (!u) {
    // The group rotations cancel out (M = I): only a translation is left.
    const offset = t.t.map(round4) as Vec3;
    return { rotation: [0, 0, 0], origin: ownOrigin.map((v, i) => round4(v + offset[i]!)) as Vec3, baked: true, offset, ok: true };
  }
  const along = t.t[0] * u[0] + t.t[1] * u[1] + t.t[2] * u[2];
  const s: Vec3 = [u[0] * along, u[1] * along, u[2] * along];
  const near: Vec3 = [ownOrigin[0] + s[0], ownOrigin[1] + s[1], ownOrigin[2] + s[2]];
  const screwPivot = pivotOfRotation(t.m, [t.t[0] - s[0], t.t[1] - s[1], t.t[2] - s[2]], near);
  if (!screwPivot) return dropped;
  return { rotation, origin: screwPivot.map(round4) as Vec3, baked: true, offset: s, ok: true };
}

/** Last path segment without a file extension, e.g. "textures/block/stone.png" -> "stone". */
export function stripExtension(name: string): string {
  return name.replace(/\.\w{2,8}$/, '');
}

/** Picks `base` or `base_2`, `base_3`... so that it is not in `taken`; records the result. */
export function uniqueKey(base: string, taken: Set<string>): string {
  let key = base;
  for (let i = 2; taken.has(key); i++) key = `${base}_${i}`;
  taken.add(key);
  return key;
}

/**
 * Like {@link uniqueKey} for exported FILE names: names that differ only by case count as taken,
 * because Windows and macOS file systems would map them to one file ("Stone" and "stone" ->
 * "stone_2"). `taken` holds the lower-cased names.
 */
export function uniqueFileKey(base: string, taken: Set<string>): string {
  let key = base;
  for (let i = 2; taken.has(key.toLowerCase()); i++) key = `${base}_${i}`;
  taken.add(key.toLowerCase());
  return key;
}

/**
 * Windows device names, as the path guards refuse them as a path segment stem: node/path-guard.ts
 * `RESERVED_DOS` (headless) and plugin desktop/paths.ts `RESERVED`, which also refuses com0/lpt0.
 * Only the ASCII forms: the exporter's file names keep only [A-Za-z0-9_.-].
 */
const RESERVED_FILE_STEM = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** PNG bytes of a texture (embedded or external), or undefined when the pixels are unavailable. */
export function texturePngBytes(tex: BbTexture, opts: TextureImageOptions | undefined): { png?: Uint8Array; problem?: string } {
  const r = decodeTextureImage(tex, opts);
  if (!r.image) return { problem: r.message };
  return { png: encodePng(r.image) };
}

/** One export's PNG bytes, keyed by embedded source: a picture used by several textures is decoded once. */
export type TexturePngMemo = Map<string, { png?: Uint8Array; problem?: string }>;

/**
 * Builds the exported PNG list entry for a texture; `ref` is what the JSON points at. Unreadable
 * pixels are reported through `lossy` and the texture is skipped.
 */
export function exportTextureFile(
  tex: BbTexture,
  ref: string,
  taken: Set<string>,
  opts: TextureImageOptions | undefined,
  lossy: LossyLog,
  memo?: TexturePngMemo,
): ExportedTexture | null {
  const source = typeof tex.source === 'string' && tex.source.startsWith('data:') ? tex.source : undefined;
  let bytes = source === undefined ? undefined : memo?.get(source);
  if (!bytes) {
    bytes = texturePngBytes(tex, opts);
    if (source !== undefined) memo?.set(source, bytes);
  }
  const { png, problem } = bytes;
  if (!png) {
    lossy.note('texture_missing', 'texture pixels unavailable, PNG not written', `"${tex.name}" (${problem ?? 'no image'})`);
    return null;
  }
  const base = stripExtension(tex.name.split(/[\\/]/).pop() || 'texture') || 'texture';
  let wanted = base.replace(/[^\w.\-]/g, '_');
  let renamed = ref;
  // Windows reserves device names whatever the extension ("aux.png", "nul.v2.png"), and the path
  // guards refuse them on Windows, so such a file could not be written there: prefix "_" to the
  // file and to the last segment of its reference ("block/aux" -> "block/_aux"), on every platform
  // so an export made elsewhere still works on Windows.
  if (RESERVED_FILE_STEM.test(wanted.split('.')[0] ?? '')) {
    wanted = '_' + wanted;
    renamed = ref.replace(/[^/:]*$/, (last) => '_' + last);
  }
  const key = uniqueFileKey(wanted, taken);
  const fileName = key + '.png';
  if (key === wanted && renamed === ref) return { fileName, ref, png };
  // The file got a suffix ("stone_2"): the reference must point at the renamed file.
  renamed += key.slice(wanted.length);
  lossy.note('texture_renamed', 'texture file names must be unique ignoring case and must not be a Windows device name (aux, con, nul, com1...), so the file and its reference were renamed', `"${tex.name}" written as ${fileName} (${renamed})`);
  return { fileName, ref: renamed, png };
}

/** Throws the standard PARSE_ERROR for malformed import input. */
export function parseError(message: string, hint?: string): never {
  throw new BbmcpError('PARSE_ERROR', message, hint ? { hint } : {});
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads a finite-number array of the given length or throws PARSE_ERROR naming `what`. */
export function readVec(value: unknown, length: 2 | 3 | 4, what: string): number[] {
  if (!Array.isArray(value) || value.length !== length || value.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    parseError(`${what} must be an array of ${length} numbers.`, `Got ${JSON.stringify(value)?.slice(0, 60)}.`);
  }
  return value as number[];
}
