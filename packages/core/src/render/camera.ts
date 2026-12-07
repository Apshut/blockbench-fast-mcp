/**
 * Fixed view presets and deterministic auto-fitted cameras (orthographic and perspective).
 *
 * Conventions (contract/common.ts `RenderView`, Blockbench `DefaultCameraPresets` and
 * `Preview.setLockedAngle`): the model faces north (-Z). View names are camera positions:
 * front = camera at -Z (screen right = -X), back = +Z (right = +X), right = +X (right = -Z),
 * left = -X (right = +Z), top = +Y (screen up = north), bottom = -Y (screen up = south),
 * iso = Blockbench "common isometric" from (+X, +Y, -Z) (30° elevation, 45° azimuth),
 * iso_back = the same from (-X, +Y, +Z).
 */
import type { Vec3 } from '../bbmodel/types.js';
import type { AABB } from '../doc/math.js';

export type ViewName = 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom' | 'iso' | 'iso_back';
export type Projection = 'ortho' | 'perspective';

export const VIEW_NAMES: readonly ViewName[] = ['front', 'back', 'left', 'right', 'top', 'bottom', 'iso', 'iso_back'];

interface ViewSpec {
  /** Unit vector from the target toward the camera. */
  dir: Vec3;
  /** World direction that should point up on screen. */
  up: Vec3;
  /** Axis-aligned views share one pixel scale so proportions compare across tiles. */
  axis: boolean;
}

const ISO_H = Math.cos(Math.PI / 6) * Math.SQRT1_2; // horizontal component per axis at 30° elevation
const ISO_V = Math.sin(Math.PI / 6);

const VIEWS: Readonly<Record<ViewName, ViewSpec>> = {
  front: { dir: [0, 0, -1], up: [0, 1, 0], axis: true },
  back: { dir: [0, 0, 1], up: [0, 1, 0], axis: true },
  right: { dir: [1, 0, 0], up: [0, 1, 0], axis: true },
  left: { dir: [-1, 0, 0], up: [0, 1, 0], axis: true },
  top: { dir: [0, 1, 0], up: [0, 0, -1], axis: true },
  bottom: { dir: [0, -1, 0], up: [0, 0, 1], axis: true },
  iso: { dir: [ISO_H, ISO_V, -ISO_H], up: [0, 1, 0], axis: false },
  iso_back: { dir: [-ISO_H, ISO_V, ISO_H], up: [0, 1, 0], axis: false },
};

/** Fraction of the tile left empty on each side around the fitted model. */
export const FIT_MARGIN = 0.08;
/** Blockbench's default vertical field of view (setting `fov`, 45°). */
export const PERSPECTIVE_FOV_DEG = 45;

/** A camera bound to a square or rectangular pixel viewport. */
export interface Camera {
  view: ViewName;
  perspective: boolean;
  /** Orthonormal basis: screen right, screen up, viewing direction (into the scene). */
  right: Vec3;
  up: Vec3;
  fwd: Vec3;
  /** Ortho: point mapped to the view-plane origin. Perspective: the eye. */
  origin: Vec3;
  /** View-plane offset of the image center (ortho: px of model space; perspective: tangent units). */
  cx: number;
  cy: number;
  /** Screen pixels per view-plane unit. */
  scale: number;
  width: number;
  height: number;
}

/** One projected point. `key` grows toward the camera and is linear in screen space. */
export interface Projected {
  x: number;
  y: number;
  /** Depth key: -distance (ortho) or 1/distance (perspective). Larger = closer. */
  key: number;
  /** Perspective weight for attribute interpolation: 1 (ortho) or 1/distance. */
  q: number;
  /** Distance along the viewing direction (perspective: from the eye). */
  dist: number;
}

/** View basis for a view name. */
export function viewBasis(view: ViewName): { right: Vec3; up: Vec3; fwd: Vec3 } {
  const spec = VIEWS[view];
  const fwd: Vec3 = [-spec.dir[0], -spec.dir[1], -spec.dir[2]];
  const right = normalize(cross(fwd, spec.up));
  const up = cross(right, fwd);
  return { right, up, fwd };
}

/** Everything a camera fit depends on: the bounds and corner points of what is framed. */
export interface FitInput {
  bounds: AABB;
  /** Flat xyz list of the points to frame (element corners / mesh vertices). */
  points: ArrayLike<number>;
}

/**
 * Builds the camera for `view`, auto-fitted to `fit` with {@link FIT_MARGIN}. Deterministic:
 * the same input always yields the same camera.
 * - Ortho axis views: one shared scale = usable pixels / largest bounds dimension, centered on
 *   the bounds, so front/right/top of one model have identical pixel sizes.
 * - Ortho iso views: scale and center fitted to the projected points.
 * - Perspective: eye on the view direction at R / sin(fov/2) from the bounds center (R = bounds
 *   half-diagonal, so the whole model is in front of the camera), then the image is fitted to
 *   the projected points (off-center projection).
 */
export function makeCamera(view: ViewName, projection: Projection, width: number, height: number, fit: FitInput): Camera {
  const { right, up, fwd } = viewBasis(view);
  const b = fit.bounds;
  const center: Vec3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  const usable = Math.min(width, height) * (1 - 2 * FIT_MARGIN);
  const cam: Camera = { view, perspective: projection === 'perspective', right, up, fwd, origin: center, cx: 0, cy: 0, scale: 1, width, height };

  if (cam.perspective) {
    const radius = Math.max(0.5, Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2);
    const dist = radius / Math.sin(((PERSPECTIVE_FOV_DEG / 2) * Math.PI) / 180);
    cam.origin = [center[0] - fwd[0] * dist, center[1] - fwd[1] * dist, center[2] - fwd[2] * dist];
    fitToPoints(cam, fit.points, usable, 1e-4);
    return cam;
  }
  if (VIEWS[view].axis) {
    const maxDim = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2], 1);
    cam.scale = usable / maxDim;
    return cam;
  }
  fitToPoints(cam, fit.points, usable, 1);
  return cam;
}

/** Sets cx/cy/scale so the projected points fill `usable` pixels (minimum extent `minRange`). */
function fitToPoints(cam: Camera, points: ArrayLike<number>, usable: number, minRange: number): void {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  const [o0, o1, o2] = cam.origin;
  const { right: r, up: u, fwd: f } = cam;
  for (let i = 0; i + 2 < points.length; i += 3) {
    const dx = points[i]! - o0, dy = points[i + 1]! - o1, dz = points[i + 2]! - o2;
    let x = dx * r[0] + dy * r[1] + dz * r[2];
    let y = dx * u[0] + dy * u[1] + dz * u[2];
    if (cam.perspective) {
      const z = dx * f[0] + dy * f[1] + dz * f[2];
      x /= z;
      y /= z;
    }
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!(x0 <= x1 && y0 <= y1)) return;
  cam.cx = (x0 + x1) / 2;
  cam.cy = (y0 + y1) / 2;
  cam.scale = usable / Math.max(x1 - x0, y1 - y0, minRange);
}

/** Projects a world point (writes into `out`, returns it). */
export function project(cam: Camera, x: number, y: number, z: number, out: Projected): Projected {
  const dx = x - cam.origin[0], dy = y - cam.origin[1], dz = z - cam.origin[2];
  const { right: r, up: u, fwd: f } = cam;
  const vx = dx * r[0] + dy * r[1] + dz * r[2];
  const vy = dx * u[0] + dy * u[1] + dz * u[2];
  const vz = dx * f[0] + dy * f[1] + dz * f[2];
  if (cam.perspective) {
    const inv = 1 / vz;
    out.x = cam.width / 2 + (vx * inv - cam.cx) * cam.scale;
    out.y = cam.height / 2 - (vy * inv - cam.cy) * cam.scale;
    out.key = inv;
    out.q = inv;
  } else {
    out.x = cam.width / 2 + (vx - cam.cx) * cam.scale;
    out.y = cam.height / 2 - (vy - cam.cy) * cam.scale;
    out.key = -vz;
    out.q = 1;
  }
  out.dist = vz;
  return out;
}

/** Distance of a world point along the viewing direction (perspective: from the eye). */
export function viewDepth(cam: Camera, p: Vec3): number {
  return (p[0] - cam.origin[0]) * cam.fwd[0] + (p[1] - cam.origin[1]) * cam.fwd[1] + (p[2] - cam.origin[2]) * cam.fwd[2];
}

/** A fresh scratch {@link Projected}. */
export function projected(): Projected {
  return { x: 0, y: 0, key: 0, q: 1, dist: 0 };
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}
