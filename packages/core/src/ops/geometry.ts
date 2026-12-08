/**
 * Pure geometry transforms on stored node objects (absolute Blockbench coordinates, px):
 * translation, reflection across an axis-aligned plane, rotation around a pivot, Euler helpers.
 * Functions mutate the object they are given (callers pass copies or the working clone's data).
 */
import type { BbCube, BbCubeFace, BbElement, BbGroup, BbMesh, FaceName, Vec3 } from '../bbmodel/types.js';
import { DEG, applyAffine, eulerToMatrix, rotationAround, round4, type Affine } from '../doc/math.js';
import type { NodeKind } from '../doc/model-doc.js';
import { add3, isZero3, sub3 } from './context.js';
import { applyBoxUv } from './uv.js';

/** Mirror / reflection axis. */
export type Axis = 'x' | 'y' | 'z';
/** Vector component of each axis. */
export const AXIS_INDEX: Record<Axis, 0 | 1 | 2> = { x: 0, y: 1, z: 2 };

type AnyNode = BbGroup | BbElement;

// ------------------------------------------------------------------ Euler

/** Euler degrees (order ZYX, as Blockbench) of a rotation matrix; rounded to 1e-4. */
export function matrixToEuler(m: Affine['m']): Vec3 {
  // three.js Euler.setFromRotationMatrix, order 'ZYX'.
  const m11 = m[0], m12 = m[1], m21 = m[3], m22 = m[4], m31 = m[6], m32 = m[7], m33 = m[8];
  const y = Math.asin(-Math.max(-1, Math.min(1, m31)));
  let x: number, z: number;
  if (Math.abs(m31) < 0.9999999) {
    x = Math.atan2(m32, m33);
    z = Math.atan2(m21, m11);
  } else {
    x = 0;
    z = Math.atan2(-m12, m22);
  }
  return [round4(x / DEG), round4(y / DEG), round4(z / DEG)];
}

/** Index of the only non-zero component, -1 if all zero, -2 if several. */
function singleAxis(r: Vec3): number {
  let found = -1;
  for (let i = 0; i < 3; i++) {
    if (r[i] !== 0) {
      if (found !== -1) return -2;
      found = i;
    }
  }
  return found;
}

/**
 * Rotation `outer ∘ base` (apply base, then outer) as Euler degrees. When both are about the same
 * single axis (or one is zero) the angles are simply added, which keeps readable values (225, not -135).
 */
export function composeEuler(outer: Vec3, base: Vec3 | undefined): Vec3 {
  const b = base ?? [0, 0, 0];
  const so = singleAxis(outer), sb = singleAxis(b);
  if (so === -1) return [b[0], b[1], b[2]];
  if (sb === -1 || (so >= 0 && so === sb)) return [round4(b[0] + outer[0]), round4(b[1] + outer[1]), round4(b[2] + outer[2])];
  const A = eulerToMatrix(outer), B = eulerToMatrix(b);
  const m: Affine['m'] = [
    A[0] * B[0] + A[1] * B[3] + A[2] * B[6], A[0] * B[1] + A[1] * B[4] + A[2] * B[7], A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
    A[3] * B[0] + A[4] * B[3] + A[5] * B[6], A[3] * B[1] + A[4] * B[4] + A[5] * B[7], A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
    A[6] * B[0] + A[7] * B[3] + A[8] * B[6], A[6] * B[1] + A[7] * B[4] + A[8] * B[7], A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
  ];
  return matrixToEuler(m);
}

/** Inverse rotation (transpose) applied to a vector. */
export function inverseRotate(r: Vec3 | undefined, v: Vec3): Vec3 {
  const m = eulerToMatrix(r);
  return [
    m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
    m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
    m[2] * v[0] + m[5] * v[1] + m[8] * v[2],
  ];
}

/** Rotation (Euler degrees, ZYX) applied to a vector. */
export function rotate(r: Vec3 | undefined, v: Vec3): Vec3 {
  return applyAffine({ m: eulerToMatrix(r), t: [0, 0, 0] }, v);
}

/** Sets `rotation` on a stored node; cubes drop an all-zero rotation like Blockbench does. */
export function setRotation(kind: NodeKind, data: AnyNode, r: Vec3): void {
  const clean: Vec3 = [round4(r[0]), round4(r[1]), round4(r[2])];
  if (kind === 'cube' && isZero3(clean)) delete data.rotation;
  else data.rotation = clean;
}

// ------------------------------------------------------------------ translation

/** Translates one stored node by `v` (cube from/to/origin; group, mesh and other: origin). */
export function translateNode(kind: NodeKind, data: AnyNode, v: Vec3): void {
  if (kind === 'cube') {
    const c = data as BbCube;
    c.from = add3(c.from, v);
    c.to = add3(c.to, v);
  }
  if (Array.isArray(data.origin)) data.origin = add3(data.origin as Vec3, v);
}

// ------------------------------------------------------------------ reflection

const FACE_PAIR: Record<Axis, [FaceName, FaceName]> = {
  x: ['east', 'west'],
  y: ['up', 'down'],
  z: ['north', 'south'],
};

/**
 * Which UV coordinate flips on each face when mirroring across `axis` so the texture reads mirrored
 * (u runs along x on north/south/up/down and along z on east/west; v runs along -y on the sides and
 * along z on up/down).
 */
function flipsU(axis: Axis, face: FaceName): boolean {
  if (axis === 'x') return true;
  if (axis === 'z') return face !== 'up' && face !== 'down';
  return false;
}

function swapFaceName(axis: Axis, f: string): string {
  const [a, b] = FACE_PAIR[axis];
  return f === a ? b : f === b ? a : f;
}

function mirrorFaces(axis: Axis, faces: BbCube['faces']): BbCube['faces'] {
  const out: BbCube['faces'] = {};
  for (const [name, face] of Object.entries(faces) as Array<[FaceName, BbCubeFace]>) {
    if (!face) continue;
    const target = swapFaceName(axis, name) as FaceName;
    const f: BbCubeFace = { ...face };
    if (Array.isArray(face.uv)) {
      const [u1, v1, u2, v2] = face.uv;
      // Like Blockbench's Cube.flip: a face turned by 90 or 270 degrees shows its u axis along the
      // cube's v direction, so the coordinate to flip is the other one (the rotation is kept).
      const turned = f.rotation === 90 || f.rotation === 270;
      f.uv = flipsU(axis, target) !== turned ? [u2, v1, u1, v2] : [u1, v2, u2, v1];
    }
    if (typeof f.cullface === 'string' && f.cullface) f.cullface = swapFaceName(axis, f.cullface);
    out[target] = f;
  }
  // Keep Blockbench's face key order (north, east, south, west, up, down).
  const ordered: BbCube['faces'] = {};
  for (const k of Object.keys(faces) as FaceName[]) if (out[k]) ordered[k] = out[k];
  return ordered;
}

const reflect = (v: Vec3, i: number, plane: number): Vec3 => {
  const r: Vec3 = [v[0], v[1], v[2]];
  r[i] = round4(2 * plane - v[i]!);
  return r;
};

/** Reflection keeps the rotation about the mirror axis and negates the two others. */
function reflectRotation(r: Vec3, i: number): Vec3 {
  return [i === 0 ? r[0] : -r[0], i === 1 ? r[1] : -r[1], i === 2 ? r[2] : -r[2]].map((n) => (n === 0 ? 0 : n)) as Vec3;
}

/**
 * Mirrors one stored node across the plane `axis = plane` in place: positions reflected,
 * rotations negated on the two other axes, cube faces swapped and their UVs flipped (box UV cubes
 * toggle `mirror_uv` for the x axis, like Minecraft's mirrored limbs), mesh vertices reflected and
 * face windings reversed so normals keep pointing outward.
 */
export function mirrorNode(kind: NodeKind, data: AnyNode, axis: Axis, plane: number, boxUvMode: boolean): void {
  const i = AXIS_INDEX[axis];
  if (Array.isArray(data.rotation)) data.rotation = reflectRotation(data.rotation as Vec3, i);
  if (kind === 'mesh') {
    const m = data as BbMesh;
    m.origin = reflect((m.origin as Vec3 | undefined) ?? [0, 0, 0], i, plane);
    for (const [k, v] of Object.entries(m.vertices)) {
      const nv: Vec3 = [v[0], v[1], v[2]];
      nv[i] = v[i] === 0 ? 0 : -v[i]!;
      m.vertices[k] = nv;
    }
    for (const f of Object.values(m.faces)) if (Array.isArray(f.vertices)) f.vertices = [...f.vertices].reverse();
    return;
  }
  if (Array.isArray(data.origin)) data.origin = reflect(data.origin as Vec3, i, plane);
  if (kind !== 'cube') return;
  const c = data as BbCube;
  const lo = round4(2 * plane - c.to[i]!), hi = round4(2 * plane - c.from[i]!);
  c.from = [c.from[0], c.from[1], c.from[2]];
  c.to = [c.to[0], c.to[1], c.to[2]];
  c.from[i] = lo;
  c.to[i] = hi;
  if (boxUvMode) {
    if (axis === 'x') {
      c.mirror_uv = !c.mirror_uv;
      applyBoxUv(c);
    }
  } else if (c.faces) {
    c.faces = mirrorFaces(axis, c.faces);
  }
}

// ------------------------------------------------------------------ rotation around a pivot

/**
 * Rotates the ROOT of a copied subtree by `r` around `pivot`: its origin moves to
 * `pivot + R(origin - pivot)`, its rotation becomes `R ∘ rotation`, and its geometry (and, through
 * the returned delta, its descendants) shifts with the origin so the subtree turns rigidly.
 * Returns the translation to apply to every descendant.
 */
export function rotateRootAround(kind: NodeKind, data: AnyNode, r: Vec3, pivot: Vec3): Vec3 {
  const origin = (data.origin as Vec3 | undefined) ?? [0, 0, 0];
  const moved = applyAffine(rotationAround(r, pivot), origin);
  const delta = sub3(moved, origin);
  if (kind === 'cube') {
    const c = data as BbCube;
    c.from = add3(c.from, delta);
    c.to = add3(c.to, delta);
  }
  data.origin = [round4(moved[0]), round4(moved[1]), round4(moved[2])];
  setRotation(kind, data, composeEuler(r, data.rotation as Vec3 | undefined));
  return delta;
}
