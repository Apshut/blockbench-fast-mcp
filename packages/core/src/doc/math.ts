/**
 * Small 3D math helpers shared by doc/, ops/, render/, validate/ and convert/.
 *
 * Conventions (match Blockbench's three.js scene):
 * - right-handed, +Y up; north = -Z, south = +Z, east = +X, west = -X;
 * - rotations are Euler angles in DEGREES, order "ZYX" (Blockbench `Format.euler_order` default),
 *   i.e. the matrix is Rz * Ry * Rx: X is applied first, then Y, then Z (extrinsic axes);
 * - positive angle = counter-clockwise looking from the positive axis toward the origin.
 */
import type { Vec3 } from '../bbmodel/types.js';

/** Row-major 3x3 rotation + translation: p' = M * p + t. */
export interface Affine {
  m: [number, number, number, number, number, number, number, number, number];
  t: Vec3;
}

export interface AABB {
  min: Vec3;
  max: Vec3;
}

export const DEG = Math.PI / 180;

export function identity(): Affine {
  return { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };
}

export function isZeroRotation(r: Vec3 | undefined): boolean {
  return !r || (r[0] === 0 && r[1] === 0 && r[2] === 0);
}

/** Rotation matrix for Euler degrees [x, y, z], order ZYX (M = Rz * Ry * Rx). */
export function eulerToMatrix(r: Vec3 | undefined): Affine['m'] {
  if (isZeroRotation(r)) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const [x, y, z] = r!;
  const a = Math.cos(x * DEG), b = Math.sin(x * DEG);
  const c = Math.cos(y * DEG), d = Math.sin(y * DEG);
  const e = Math.cos(z * DEG), f = Math.sin(z * DEG);
  // three.js makeRotationFromEuler, order 'ZYX'
  const ae = a * e, af = a * f, be = b * e, bf = b * f;
  return [
    c * e, be * d - af, ae * d + bf,
    c * f, bf * d + ae, af * d - be,
    -d, b * c, a * c,
  ];
}

/** Transform rotating by Euler degrees `r` around `pivot`: p' = R (p - pivot) + pivot. */
export function rotationAround(r: Vec3 | undefined, pivot: Vec3): Affine {
  const m = eulerToMatrix(r);
  const t: Vec3 = [
    pivot[0] - (m[0] * pivot[0] + m[1] * pivot[1] + m[2] * pivot[2]),
    pivot[1] - (m[3] * pivot[0] + m[4] * pivot[1] + m[5] * pivot[2]),
    pivot[2] - (m[6] * pivot[0] + m[7] * pivot[1] + m[8] * pivot[2]),
  ];
  return { m, t };
}

/** Transform "rotate by `r` then translate by `offset`": p' = R p + offset (mesh local → parent). */
export function rotateThenTranslate(r: Vec3 | undefined, offset: Vec3): Affine {
  return { m: eulerToMatrix(r), t: [offset[0], offset[1], offset[2]] };
}

/** Composition: (a ∘ b)(p) = a(b(p)). */
export function compose(a: Affine, b: Affine): Affine {
  const A = a.m, B = b.m;
  const m: Affine['m'] = [
    A[0] * B[0] + A[1] * B[3] + A[2] * B[6], A[0] * B[1] + A[1] * B[4] + A[2] * B[7], A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
    A[3] * B[0] + A[4] * B[3] + A[5] * B[6], A[3] * B[1] + A[4] * B[4] + A[5] * B[7], A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
    A[6] * B[0] + A[7] * B[3] + A[8] * B[6], A[6] * B[1] + A[7] * B[4] + A[8] * B[7], A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
  ];
  const t = applyAffine(a, b.t);
  return { m, t };
}

export function applyAffine(a: Affine, p: Vec3): Vec3 {
  const m = a.m;
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + a.t[0],
    m[3] * p[0] + m[4] * p[1] + m[5] * p[2] + a.t[1],
    m[6] * p[0] + m[7] * p[1] + m[8] * p[2] + a.t[2],
  ];
}

/** Applies only the linear part (for directions / normals of rigid transforms). */
export function applyLinear(a: Affine, v: Vec3): Vec3 {
  const m = a.m;
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

/** Inverse of a rigid (rotation + translation) transform. */
export function invertRigid(a: Affine): Affine {
  const m = a.m;
  const mt: Affine['m'] = [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
  const t = applyLinear({ m: mt, t: [0, 0, 0] }, a.t);
  return { m: mt, t: [-t[0], -t[1], -t[2]] };
}

export function emptyAABB(): AABB {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

export function isEmptyAABB(b: AABB): boolean {
  return !(b.min[0] <= b.max[0] && b.min[1] <= b.max[1] && b.min[2] <= b.max[2]);
}

export function expandAABB(b: AABB, p: Vec3): void {
  for (let i = 0; i < 3; i++) {
    if (p[i]! < b.min[i]!) b.min[i] = p[i]!;
    if (p[i]! > b.max[i]!) b.max[i] = p[i]!;
  }
}

export function unionAABB(a: AABB, b: AABB): AABB {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

/** Rounds to 1e-4 to hide float noise in results shown to agents (e.g. 7.999999999 → 8). */
export function round4(n: number): number {
  const r = Math.round(n * 1e4) / 1e4;
  return Object.is(r, -0) ? 0 : r;
}

export function roundVec(v: Vec3): Vec3 {
  return [round4(v[0]), round4(v[1]), round4(v[2])];
}

export function roundAABB(b: AABB): AABB {
  return { min: roundVec(b.min), max: roundVec(b.max) };
}

/** The 8 corners of an axis-aligned box, in the fixed order used by the renderer and lints. */
export function boxCorners(from: Vec3, to: Vec3): Vec3[] {
  const [x0, y0, z0] = from;
  const [x1, y1, z1] = to;
  return [
    [x0, y0, z0], [x1, y0, z0], [x0, y1, z0], [x1, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x0, y1, z1], [x1, y1, z1],
  ];
}
