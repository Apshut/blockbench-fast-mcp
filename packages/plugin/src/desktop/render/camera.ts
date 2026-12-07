/**
 * View cameras for the Blockbench (WebGL) renderer. The camera itself (conventions, view basis,
 * auto-fit, perspective distance) is core's `makeCamera`, so both renderers frame a view
 * identically (D-PLUGIN-WEBGL); this file adds what WebGL needs on top of it: the framed bounds
 * radius and center (depth range), the three.js frustum, projection matrix and orientation, and
 * the document fit input (visible elements, `only`).
 *
 * - The model faces north (-Z). View names are camera positions: front = camera at -Z looking at
 *   the north face (screen right = -X), right = camera at +X, top = +Y with north up, bottom = -Y
 *   with south up, iso = "common isometric" from (+X, +Y, -Z) (front-right-top), iso_back from
 *   (-X, +Y, +Z).
 * - Auto-fit with an 8% margin. Ortho axis views share one pixel scale (largest bounds
 *   dimension); ortho iso views and every perspective view fit the projected element corners.
 *   Perspective: 45° vertical field of view, eye at R / sin(22.5°) from the bounds center.
 *
 * Everything here is pure math in model space (Blockbench pixels, +Y up); the WebGL side turns a
 * {@link ViewCamera} into three.js camera parameters (./blockbench-renderer.ts).
 */
import { makeCamera, RENDER_VIEW_NAMES, type ModelDoc, type Projection, type ViewName } from '@bbmcp/core';

export { FIT_MARGIN, PERSPECTIVE_FOV_DEG, viewBasis, type Projection, type ViewName } from '@bbmcp/core';

export type Vec3 = [number, number, number];

export const VIEW_NAMES: readonly ViewName[] = RENDER_VIEW_NAMES;

/** Axis-aligned box in model space. */
export interface Box {
  min: Vec3;
  max: Vec3;
}

/** What a camera frames: bounds and corner points of the rendered elements. */
export interface FitInput {
  bounds: Box;
  /** Flat xyz list of element corners / mesh vertices. */
  points: number[];
  /** Number of rendered elements with geometry (cubes and meshes); 0 = nothing to render. */
  elements: number;
  /** Uuids of the rendered elements (visible, inside `only`), in outliner order. */
  uuids: string[];
  /** Uuids of the elements outside `only` (hidden while capturing). */
  excluded: string[];
}

/**
 * A camera bound to a pixel viewport, identical to the core `Camera`: screen x =
 * width/2 + (vx - cx)·scale (ortho) or width/2 + (vx/vz - cx)·scale (perspective), where vx, vy,
 * vz are the coordinates of a point relative to `origin` along right, up and fwd.
 */
export interface ViewCamera {
  view: ViewName;
  perspective: boolean;
  right: Vec3;
  up: Vec3;
  /** Viewing direction (into the scene). */
  fwd: Vec3;
  /** Ortho: the bounds center (view-plane origin). Perspective: the eye. */
  origin: Vec3;
  cx: number;
  cy: number;
  scale: number;
  width: number;
  height: number;
  /** Half diagonal of the framed bounds (≥ 0.5): sizes the depth range. */
  radius: number;
  /** Bounds center. */
  center: Vec3;
}

/**
 * Framing input from a document, like the core renderer's scene: visible cubes and meshes only
 * (a hidden node hides its subtree), restricted to `only` (with subtrees) when given; cube
 * corners include inflate/stretch and Java `rescale`. An empty selection frames one 16 px block
 * (0..16 in java_block, centered elsewhere).
 */
export function fitFromDoc(doc: ModelDoc, only?: ReadonlySet<string> | null): FitInput {
  const points: number[] = [];
  const uuids: string[] = [];
  const excluded: string[] = [];
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const visit = (uuid: string, inOnly: boolean): void => {
    const node = doc.getNode(uuid);
    const data = node.data as unknown as Record<string, unknown>;
    if (data['visibility'] === false) return;
    const included = inOnly || !only || only.has(uuid);
    if (!included && node.kind !== 'group') excluded.push(uuid);
    if (included && (node.kind === 'cube' || node.kind === 'mesh')) {
      const pts = elementPoints(doc, uuid, node.kind, data);
      if (pts.length) {
        uuids.push(uuid);
        for (const p of pts) {
          points.push(p[0], p[1], p[2]);
          for (let i = 0; i < 3; i++) {
            if (p[i]! < min[i]!) min[i] = p[i]!;
            if (p[i]! > max[i]!) max[i] = p[i]!;
          }
        }
      }
    }
    for (const child of node.children) visit(child, included);
  };
  for (const root of doc.roots()) visit(root, false);
  if (uuids.length) return { bounds: { min, max }, points, elements: uuids.length, uuids, excluded };
  const block: Box = doc.format === 'java_block' ? { min: [0, 0, 0], max: [16, 16, 16] } : { min: [-8, 0, -8], max: [8, 16, 8] };
  const corners: number[] = [];
  for (const x of [block.min[0], block.max[0]]) for (const y of [block.min[1], block.max[1]]) for (const z of [block.min[2], block.max[2]]) corners.push(x, y, z);
  return { bounds: block, points: corners, elements: 0, uuids: [], excluded };
}

/** World corners of a cube (with Java `rescale`, like core scene.ts) or the vertices of a mesh. */
function elementPoints(doc: ModelDoc, uuid: string, kind: 'cube' | 'mesh', data: Record<string, unknown>): Vec3[] {
  if (kind === 'mesh') return doc.worldPoints(uuid) as Vec3[];
  let corners = doc.localPoints(uuid) as Vec3[];
  const rotation = data['rotation'] as Vec3 | undefined;
  if (data['rescale'] === true && rotation) {
    const r = rotation.map(rescaleFactor);
    const s: Vec3 = [r[1]! * r[2]!, r[0]! * r[2]!, r[0]! * r[1]!];
    const o = (data['origin'] as Vec3 | undefined) ?? [0, 0, 0];
    corners = corners.map((p) => [o[0] + (p[0] - o[0]) * s[0], o[1] + (p[1] - o[1]) * s[1], o[2] + (p[2] - o[2]) * s[2]] as Vec3);
  }
  const t = doc.worldTransform(uuid);
  return corners.map((p) => applyAffine(t.m, t.t, p));
}

function applyAffine(m: ArrayLike<number>, t: ArrayLike<number>, p: Vec3): Vec3 {
  return [
    m[0]! * p[0] + m[1]! * p[1] + m[2]! * p[2] + t[0]!,
    m[3]! * p[0] + m[4]! * p[1] + m[5]! * p[2] + t[1]!,
    m[6]! * p[0] + m[7]! * p[1] + m[8]! * p[2] + t[2]!,
  ];
}

/** Blockbench `getRescalingFactor`. */
function rescaleFactor(angle: number): number {
  let a = Math.abs(angle);
  if (a > 45) a = 90 - a;
  return 1 / Math.cos((a * Math.PI) / 180);
}

/** Union of two fit inputs (compare framing). */
export function unionFit(a: FitInput, b: FitInput): FitInput {
  if (!a.elements) return b.elements ? b : a;
  if (!b.elements) return a;
  const min: Vec3 = [0, 1, 2].map((i) => Math.min(a.bounds.min[i]!, b.bounds.min[i]!)) as Vec3;
  const max: Vec3 = [0, 1, 2].map((i) => Math.max(a.bounds.max[i]!, b.bounds.max[i]!)) as Vec3;
  return { bounds: { min, max }, points: [...a.points, ...b.points], elements: a.elements + b.elements, uuids: [...a.uuids, ...b.uuids], excluded: [...a.excluded, ...b.excluded] };
}

/**
 * The camera for `view`, auto-fitted to `fit`: core `makeCamera` (deterministic), plus the radius
 * and center of the framed bounds.
 */
export function makeViewCamera(view: ViewName, projection: Projection, width: number, height: number, fit: FitInput): ViewCamera {
  const b = fit.bounds;
  const center: Vec3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  const radius = Math.max(0.5, Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2);
  return { ...makeCamera(view, projection, width, height, { bounds: fit.bounds, points: fit.points }), radius, center };
}

/** Coordinates of a model-space point relative to the camera origin along right, up, fwd. */
export function viewCoords(cam: ViewCamera, x: number, y: number, z: number): Vec3 {
  const dx = x - cam.origin[0], dy = y - cam.origin[1], dz = z - cam.origin[2];
  return [
    dx * cam.right[0] + dy * cam.right[1] + dz * cam.right[2],
    dx * cam.up[0] + dy * cam.up[1] + dz * cam.up[2],
    dx * cam.fwd[0] + dy * cam.fwd[1] + dz * cam.fwd[2],
  ];
}

/** Screen position of view coordinates (perspective: only for vz > 0). */
export function toScreen(cam: ViewCamera, v: Vec3): [number, number] {
  const x = cam.perspective ? v[0] / v[2] : v[0];
  const y = cam.perspective ? v[1] / v[2] : v[1];
  return [cam.width / 2 + (x - cam.cx) * cam.scale, cam.height / 2 - (y - cam.cy) * cam.scale];
}

/**
 * Depth range of the WebGL camera. Ortho: symmetric around the bounds center (Blockbench's own
 * orthographic camera uses a negative near plane too). Perspective: from half the distance to the
 * nearest possible point of the bounds sphere to twice the farthest.
 */
export function depthRange(cam: ViewCamera): { near: number; far: number } {
  if (!cam.perspective) {
    const span = Math.max(64, cam.radius * 4 + 64);
    return { near: -span, far: span };
  }
  return { near: nearPlane(cam), far: (distanceToCenter(cam) + cam.radius) * 2 + 16 };
}

function nearPlane(cam: ViewCamera): number {
  return Math.max(0.01, (distanceToCenter(cam) - cam.radius) * 0.5);
}

function distanceToCenter(cam: ViewCamera): number {
  return Math.hypot(cam.center[0] - cam.origin[0], cam.center[1] - cam.origin[1], cam.center[2] - cam.origin[2]);
}

/**
 * Frustum of the camera in three.js terms (`OrthographicCamera` left/right/top/bottom, or
 * `Matrix4.makePerspective` left/right/top/bottom at the near plane) such that WebGL draws every
 * point exactly where {@link toScreen} puts it.
 */
export function frustum(cam: ViewCamera): { left: number; right: number; top: number; bottom: number; near: number; far: number } {
  const { near, far } = depthRange(cam);
  const hw = cam.width / (2 * cam.scale), hh = cam.height / (2 * cam.scale);
  const k = cam.perspective ? near : 1;
  return { left: (cam.cx - hw) * k, right: (cam.cx + hw) * k, top: (cam.cy + hh) * k, bottom: (cam.cy - hh) * k, near, far };
}

/**
 * Row-major 4x4 perspective matrix of an off-center frustum (three.js `Matrix4.makePerspective`
 * with the WebGL clip space), ready for `Matrix4.set(...)`.
 */
export function perspectiveMatrix(f: { left: number; right: number; top: number; bottom: number; near: number; far: number }): number[] {
  const { left: l, right: r, top: t, bottom: b, near: n, far: fa } = f;
  return [
    (2 * n) / (r - l), 0, (r + l) / (r - l), 0,
    0, (2 * n) / (t - b), (t + b) / (t - b), 0,
    0, 0, -(fa + n) / (fa - n), (-2 * fa * n) / (fa - n),
    0, 0, -1, 0,
  ];
}

/**
 * Unit quaternion [x, y, z, w] of the rotation whose columns are right, up and back (= -fwd):
 * the orientation of a three.js camera (looking down its local -Z) for this view.
 */
export function cameraQuaternion(right: Vec3, up: Vec3, fwd: Vec3): [number, number, number, number] {
  const m00 = right[0], m01 = up[0], m02 = -fwd[0];
  const m10 = right[1], m11 = up[1], m12 = -fwd[1];
  const m20 = right[2], m21 = up[2], m22 = -fwd[2];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s];
  }
  if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    return [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  }
  if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    return [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  }
  const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
  return [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
}
