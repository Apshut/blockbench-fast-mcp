/**
 * Captures views of the active project with Blockbench's own WebGL renderer.
 *
 * Research (Blockbench 5.2.4, js/preview/preview.ts, js/preview/screenshot.js,
 * js/preview/canvas.js; details in ../../../README.md, D-PLUGIN-WEBGL):
 * - `new Preview({id, offscreen: true, antialias})` creates a viewport with its own
 *   `THREE.WebGLRenderer({alpha: true, preserveDrawingBuffer: true})`, cleared to transparent
 *   (`setClearColor(0x000000, 0)`), with Blockbench's tone mapping. Blockbench itself creates
 *   `MediaPreview` and `Screencam.NoAAPreview` this way. `resize(w, h)` sizes an unattached one;
 *   `delete()` disposes its WebGL context and removes it from `Preview.all` (the render loop only
 *   draws previews whose canvas is in the DOM, so an offscreen one is never drawn by Blockbench).
 * - `Preview.render()` first runs `controls.update()` (OrbitControls: re-aims the camera at
 *   `controls.target` with the default up vector), which would undo the top/bottom view
 *   orientation; this renderer therefore sets the camera itself and calls
 *   `preview.renderer.render(Canvas.scene, camera)` directly. `Screencam.screenshotPreview` reads
 *   the canvas with `toDataURL` (async to decode); here `gl.readPixels` reads it synchronously
 *   (possible because of `preserveDrawingBuffer`).
 * - `Canvas.scene` holds, besides the active project's `Project.model_3d`: the grid (`three_grid`,
 *   side grids), the Transformer gizmo, `Canvas.outlines`, hover helpers, brush outline, motion
 *   trails, preview-scene models, plane reference images, lights (a `lights` group holding the
 *   Sun); plus `scene.background` / `fog`
 *   from a preview scene. Inside `model_3d`: element meshes and their helpers (selection outline
 *   LineSegments, mesh vertex Points, the paint grid box, locator sprites, the pivot marker
 *   AxesHelper). `Canvas.withoutGizmos(cb)` is Blockbench's own "hide helpers for a screenshot"
 *   (it also turns the hover/selection highlight off); it swallows errors from `cb`.
 *
 * - Billboard elements (Blockbench 5) are turned toward `Preview.selected.camera` by
 *   `Billboard.preview_controller.updateFacingCamera`; each capture sets `Preview.selected` to the
 *   offscreen preview for that call only, then restores it and the billboards' orientation.
 * - `new Preview()` opens a "Blockbench GPU Information" window when it cannot create a WebGL
 *   context; a failed creation is therefore not retried until the plugin reloads.
 *
 * Only the active project is in `Canvas.scene` (`ModelProject.select` adds its `model_3d`), so
 * the caller makes the target project active first (the desktop host already does).
 *
 * Animation poses: a capture with `pose` sets every group's bone object to its rest transform
 * (`fix_position`, `fix_rotation`, scale 1, as `Animator.showDefaultPose`), then adds the pose the
 * way `BoneAnimator.displayRotation/Position/Scale` do (radians added to the Euler angles, px added
 * to the position, scale multiplied); the session restores every bone afterwards. Because every
 * bone is reset first, posed captures also work in the Animate tab (whatever it shows), unless the
 * project has armatures (their deformation follows the Animate tab's own animation).
 */
import type { BonePose, Image } from '@bbmcp/core';
import { cameraQuaternion, frustum, perspectiveMatrix, type Vec3, type ViewCamera } from './camera.js';
import { readbackToImage } from './compose.js';

/** The parts of a THREE.Object3D used here. */
export interface Object3DLike {
  visible: boolean;
  children?: Object3DLike[];
  isLight?: boolean;
  isLine?: boolean;
  isPoints?: boolean;
  isSprite?: boolean;
  /** THREE.Object3D.updateWorldMatrix(updateParents, updateChildren). */
  updateWorldMatrix?(updateParents: boolean, updateChildren: boolean): void;
  /** Column-major 4x4. */
  matrixWorld?: { elements: ArrayLike<number> };
}

export interface SceneLike extends Object3DLike {
  children: Object3DLike[];
  background: unknown;
  fog: unknown;
}

interface Settable3 {
  set(x: number, y: number, z: number): unknown;
}

export interface CameraLike {
  position: Settable3;
  up: Settable3;
  quaternion: { set(x: number, y: number, z: number, w: number): unknown };
  layers: { set(layer: number): void; enable(layer: number): void };
  near: number;
  far: number;
  updateMatrixWorld(force?: boolean): void;
}

export interface OrthoCameraLike extends CameraLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  zoom: number;
  updateProjectionMatrix(): void;
}

export interface PerspectiveCameraLike extends CameraLike {
  projectionMatrix: { set(...rowMajor: number[]): unknown };
  projectionMatrixInverse: { copy(m: unknown): { invert(): unknown } };
}

/** The WebGL calls used for readback. */
export interface GLLike {
  RGBA: number;
  UNSIGNED_BYTE: number;
  drawingBufferWidth: number;
  drawingBufferHeight: number;
  readPixels(x: number, y: number, w: number, h: number, format: number, type: number, pixels: Uint8Array): void;
}

export interface WebGLRendererLike {
  render(scene: SceneLike, camera: CameraLike): void;
  getContext(): GLLike;
  setClearColor(color: number, alpha?: number): void;
  setRenderTarget?(target: null): void;
}

/** `Preview` instance (js/preview/preview.ts). */
export interface PreviewLike {
  renderer: WebGLRendererLike;
  camOrtho: OrthoCameraLike;
  camPers: PerspectiveCameraLike;
  controls?: { target?: Settable3 };
  resize(width: number, height: number): unknown;
  setProjectionMode?(orthographic: boolean): unknown;
  delete(): void;
}

/** A billboard element's mesh: only its orientation is saved and restored. */
export interface BillboardMeshLike {
  quaternion: { clone(): unknown; copy(q: unknown): unknown };
}

/** `Billboard` element class (Blockbench 5): its preview controller turns the mesh toward `Preview.selected.camera`. */
export interface BillboardClassLike {
  all: Array<{ visibility?: boolean; mesh?: BillboardMeshLike }>;
  preview_controller?: { updateFacingCamera(element: unknown): void };
}

/** THREE.Vector3 / THREE.Euler: the fields and the setter used for bones. */
export interface Xyz {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): unknown;
}

/** A group's bone object (THREE.Object3D) with Blockbench's rest-transform snapshots (group.js `updateTransform`). */
export interface BoneMeshLike {
  position: Xyz;
  rotation: Xyz;
  scale: Xyz;
  fix_position?: { x: number; y: number; z: number };
  fix_rotation?: { x: number; y: number; z: number };
}

/** Blockbench globals used by the WebGL path (production: `globalThis`). */
export interface WebGlGlobals {
  /** Groups of the active project; `mesh` is the bone object. */
  Group?: { all: Array<{ uuid: string; mesh?: BoneMeshLike }> };
  /** Blockbench 5 armatures (their bones deform meshes in the Animate tab). */
  Armature?: { all: unknown[] };
  Preview?: (new (options: { id: string; offscreen: boolean; antialias?: boolean }) => PreviewLike) & { selected?: unknown };
  Billboard?: BillboardClassLike;
  Canvas?: { scene?: SceneLike; withoutGizmos?(cb: () => void): void };
  Project?: { model_3d?: Object3DLike; view_mode?: string } | null;
  Modes?: { id?: string; edit?: boolean; paint?: boolean };
  OutlinerNode?: { uuids: Record<string, { mesh?: Object3DLike } | undefined> };
  Texture?: { all: Array<{ img?: { complete?: boolean } }> };
}

/** One view to capture. */
export interface CaptureRequest {
  camera: ViewCamera;
  /** Element uuids hidden in this capture (outside `only`, or the highlight pass). */
  hide?: readonly string[];
  /** Bone poses (group uuid → offsets) to show in this capture; every other bone at rest. */
  pose?: ReadonlyMap<string, BonePose>;
}

export type Capture = (req: CaptureRequest) => Image;

/** Options of {@link BlockbenchRenderer}. */
export interface BlockbenchRendererOptions {
  /** `Preview` id (default `bbmcp_render`). */
  previewId?: string;
  /** MSAA on the offscreen preview (default true, like Blockbench's MediaPreview default). */
  antialias?: boolean;
}

/**
 * Renders the active project through one lazily created offscreen `Preview` (never the user's
 * viewport: their camera, selection, mode and view settings are not touched). Helpers are hidden
 * only while a {@link session} runs and always restored.
 */
export class BlockbenchRenderer {
  private preview: PreviewLike | undefined;
  /** Why the offscreen preview could not be created (RENDER-2): never retried until the plugin reloads. */
  private failure: string | undefined;
  /** Set by {@link dispose} (RENDER-3): no preview is created afterwards. */
  private disposed = false;

  constructor(
    private readonly globals: () => WebGlGlobals,
    private readonly options: BlockbenchRendererOptions = {},
  ) {}

  /**
   * Why the WebGL path cannot render `project` now, or null when it can. These are expected
   * situations (not failures): the caller falls back to the software renderer and says why.
   */
  unavailableReason(project: unknown, opts: { posed?: boolean } = {}): string | null {
    if (this.disposed) return 'the plugin is unloading';
    if (this.failure) return this.failure;
    const g = this.globals();
    if (typeof g.Preview !== 'function' || !g.Canvas?.scene || typeof g.Canvas.withoutGizmos !== 'function') {
      return 'Blockbench preview API not available';
    }
    if (!g.Project || g.Project !== project) return 'the target project is not the active tab';
    if (!g.Project.model_3d) return 'the project has no 3D scene';
    // A posed capture resets every bone, so the Animate tab's pose does not matter (armatures aside).
    const animate = opts.posed === true && g.Modes?.id === 'animate' && !(g.Armature?.all.length ?? 0);
    if (g.Modes && !g.Modes.edit && !g.Modes.paint && !animate) {
      return `Blockbench is in ${g.Modes.id ? `"${g.Modes.id}"` : 'another'} mode (the viewport shows the model only as edited in Edit and Paint${opts.posed ? ', or posed in Animate without armatures' : ''})`;
    }
    const mode = g.Project.view_mode;
    if (mode && mode !== 'textured') return `the viewport view mode is "${mode}", not "textured"`;
    if (visibleBillboards(g).length && typeof g.Billboard?.preview_controller?.updateFacingCamera !== 'function') {
      return 'billboard elements cannot be turned toward the render camera';
    }
    return null;
  }

  /** Number of project textures whose image is still loading (Texture.img not complete). */
  pendingTextures(): number {
    const all = this.globals().Texture?.all ?? [];
    return all.filter((t) => t.img && t.img.complete === false).length;
  }

  /**
   * Prepares the scene (Blockbench's `Canvas.withoutGizmos`, plus: every top-level scene object
   * except the project model and the lights (or groups of lights) hidden, helper lines/points/sprites inside the model
   * hidden, preview-scene background and fog removed), runs `fn` with a capture function, and
   * restores everything in `finally`, also when `fn` throws (the error is rethrown).
   */
  session<T>(fn: (capture: Capture) => T): T {
    const g = this.globals();
    const canvas = g.Canvas;
    const model = g.Project?.model_3d;
    if (!canvas?.scene || typeof canvas.withoutGizmos !== 'function' || !model) throw new Error('Blockbench preview API not available.');
    const scene = canvas.scene;
    // Billboards face `Preview.selected.camera` (the user's viewport); each capture turns them toward
    // its own camera (RENDER-1), and their orientation is restored afterwards.
    const billboards = visibleBillboards(g);
    const facing = new Map<BillboardMeshLike, unknown>();
    for (const b of billboards) facing.set(b.mesh!, b.mesh!.quaternion.clone());
    let ran = false;
    let failed = false;
    let error: unknown;
    let value: T | undefined;
    canvas.withoutGizmos(() => {
      ran = true;
      const hidden = new Map<Object3DLike, boolean>();
      const hide = (o: Object3DLike) => {
        if (!hidden.has(o)) hidden.set(o, o.visible);
        o.visible = false;
      };
      const background = scene.background;
      const fog = scene.fog;
      try {
        scene.background = null;
        scene.fog = null;
        for (const child of scene.children) if (child !== model && !isLightRig(child)) hide(child);
        traverse(model, (o) => {
          if (o !== model && (o.isLine || o.isPoints || o.isSprite)) {
            hide(o);
            return false;
          }
          return true;
        });
        const elementState = new Map<Object3DLike, boolean>();
        const boneState = new Map<BoneMeshLike, number[]>();
        const capture: Capture = (req) => {
          for (const [o, v] of elementState) o.visible = v;
          for (const uuid of req.hide ?? []) {
            const mesh = g.OutlinerNode?.uuids[uuid]?.mesh;
            if (!mesh) continue;
            if (!elementState.has(mesh)) elementState.set(mesh, mesh.visible);
            mesh.visible = false;
          }
          if (req.pose) poseBones(g, req.pose, boneState);
          return this.captureView(g, scene, model, req.camera, billboards);
        };
        try {
          value = fn(capture);
        } finally {
          for (const [o, v] of elementState) o.visible = v;
          for (const [bone, v] of boneState) {
            bone.position.set(v[0]!, v[1]!, v[2]!);
            bone.rotation.set(v[3]!, v[4]!, v[5]!);
            bone.scale.set(v[6]!, v[7]!, v[8]!);
          }
        }
      } catch (e) {
        failed = true;
        error = e;
      } finally {
        for (const [o, v] of hidden) o.visible = v;
        scene.background = background;
        scene.fog = fog;
        for (const [mesh, q] of facing) mesh.quaternion.copy(q);
      }
    });
    if (!ran) throw new Error('Canvas.withoutGizmos did not run the capture.');
    if (failed) throw error;
    return value as T;
  }

  /** Deletes the offscreen preview and its WebGL context (plugin unload). Never throws. */
  dispose(): void {
    this.disposed = true;
    const p = this.preview;
    this.preview = undefined;
    try {
      p?.delete();
    } catch (e) {
      console.warn('[Blockbench MCP] could not delete the render preview:', e);
    }
  }

  private ensurePreview(g: WebGlGlobals): PreviewLike {
    if (this.preview) return this.preview;
    // A render still waiting for textures at unload must not create a preview nobody deletes.
    if (this.disposed) throw new Error('The render preview was disposed (plugin unloaded).');
    if (this.failure) throw new Error(this.failure);
    if (typeof g.Preview !== 'function') throw new Error('Blockbench Preview class not available.');
    try {
      this.preview = new g.Preview({ id: this.options.previewId ?? 'bbmcp_render', offscreen: true, antialias: this.options.antialias ?? true });
    } catch (e) {
      // Blockbench's Preview constructor opens a "GPU Information" window when WebGL fails: one
      // attempt per plugin load, then the software renderer is used silently (RENDER-2).
      const message = e && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : String(e);
      this.failure = `the WebGL preview could not be created (${message}); reload the plugin to retry`;
      throw e;
    }
    return this.preview;
  }

  /** Turns billboards toward the capture camera with Blockbench's own controller (it reads `Preview.selected.camera`). */
  private faceBillboards(g: WebGlGlobals, preview: PreviewLike, billboards: BillboardClassLike['all']): void {
    const controller = g.Billboard?.preview_controller;
    const P = g.Preview;
    if (!billboards.length || !controller || !P) return;
    const selected = P.selected;
    try {
      P.selected = preview;
      for (const b of billboards) controller.updateFacingCamera(b);
    } finally {
      P.selected = selected;
    }
  }

  /** Sets the preview's camera for `cam` (model space → world through `model_3d`), renders, reads back. */
  private captureView(g: WebGlGlobals, scene: SceneLike, model: Object3DLike, cam: ViewCamera, billboards: BillboardClassLike['all'] = []): Image {
    const preview = this.ensurePreview(g);
    const { width, height } = cam;
    preview.resize(width, height);
    const ortho = !cam.perspective;
    preview.setProjectionMode?.(ortho);

    // Model space → world: scene.position (e.g. -8,0,-8 for Java block) and model_3d's transform.
    model.updateWorldMatrix?.(true, false);
    const m = model.matrixWorld?.elements ?? IDENTITY;
    const eye = transformPoint(m, ortho ? cam.center : cam.origin);
    const target = transformPoint(m, cam.center);
    const right = transformDirection(m, cam.right);
    const up = transformDirection(m, cam.up);
    const fwd = transformDirection(m, cam.fwd);
    const s = Math.hypot(m[0]!, m[1]!, m[2]!) || 1;
    const f = frustum(cam);

    const camera: CameraLike = ortho ? preview.camOrtho : preview.camPers;
    camera.position.set(eye[0], eye[1], eye[2]);
    camera.up.set(up[0], up[1], up[2]);
    const q = cameraQuaternion(right, up, fwd);
    camera.quaternion.set(q[0], q[1], q[2], q[3]);
    // Layers of an unlocked Blockbench camera: 0 plus 4..6 (1..3 are the side-view grids).
    camera.layers.set(0);
    for (let layer = 4; layer <= 6; layer++) camera.layers.enable(layer);
    camera.near = f.near * s;
    camera.far = f.far * s;
    if (ortho) {
      const o = preview.camOrtho;
      o.left = f.left * s;
      o.right = f.right * s;
      o.top = f.top * s;
      o.bottom = f.bottom * s;
      o.zoom = 1;
      o.updateProjectionMatrix();
    } else {
      const p = preview.camPers;
      p.projectionMatrix.set(...perspectiveMatrix({ left: f.left * s, right: f.right * s, top: f.top * s, bottom: f.bottom * s, near: f.near * s, far: f.far * s }));
      p.projectionMatrixInverse.copy(p.projectionMatrix).invert();
    }
    preview.controls?.target?.set(target[0], target[1], target[2]);
    camera.updateMatrixWorld(true);
    this.faceBillboards(g, preview, billboards);

    const renderer = preview.renderer;
    renderer.setRenderTarget?.(null);
    renderer.setClearColor(0x000000, 0);
    renderer.render(scene, camera);
    const gl = renderer.getContext();
    if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) {
      throw new Error(`WebGL drawing buffer is ${gl.drawingBufferWidth}x${gl.drawingBufferHeight}, expected ${width}x${height}.`);
    }
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return readbackToImage(pixels, width, height);
  }
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const DEG = Math.PI / 180;

/**
 * Sets every group's bone to rest, then applies `pose`. The first time a bone is touched in a
 * session its current transform is saved in `saved` (restored by the session).
 */
function poseBones(g: WebGlGlobals, pose: ReadonlyMap<string, BonePose>, saved: Map<BoneMeshLike, number[]>): void {
  for (const group of g.Group?.all ?? []) {
    const bone = group.mesh;
    if (!bone || !bone.position || !bone.rotation || !bone.scale) continue;
    if (!saved.has(bone)) {
      saved.set(bone, [bone.position.x, bone.position.y, bone.position.z, bone.rotation.x, bone.rotation.y, bone.rotation.z, bone.scale.x, bone.scale.y, bone.scale.z]);
    }
    const rest = saved.get(bone)!;
    const p = bone.fix_position ?? { x: rest[0]!, y: rest[1]!, z: rest[2]! };
    const r = bone.fix_rotation ?? { x: rest[3]!, y: rest[4]!, z: rest[5]! };
    const b = pose.get(group.uuid);
    if (b) {
      bone.position.set(p.x + b.position[0], p.y + b.position[1], p.z + b.position[2]);
      bone.rotation.set(r.x + b.rotation[0] * DEG, r.y + b.rotation[1] * DEG, r.z + b.rotation[2] * DEG);
      bone.scale.set(b.scale[0], b.scale[1], b.scale[2]);
    } else {
      bone.position.set(p.x, p.y, p.z);
      bone.rotation.set(r.x, r.y, r.z);
      bone.scale.set(1, 1, 1);
    }
  }
}

/** Billboard elements Blockbench draws (visibility not off, mesh built). */
function visibleBillboards(g: WebGlGlobals): BillboardClassLike['all'] {
  const all = g.Billboard?.all;
  return Array.isArray(all) ? all.filter((b) => b && b.visibility !== false && b.mesh) : [];
}

/**
 * A light, or a group holding only lights (Blockbench's `lights` Object3D with the Sun, added to
 * the scene when shading is on, js/preview/canvas.js `updateShading`).
 */
function isLightRig(o: Object3DLike): boolean {
  if (o.isLight) return true;
  const children = o.children ?? [];
  return children.length > 0 && children.every(isLightRig);
}

/** Depth-first walk; `visit` returning false skips the children. */
function traverse(o: Object3DLike, visit: (o: Object3DLike) => boolean): void {
  if (!visit(o)) return;
  for (const c of o.children ?? []) traverse(c, visit);
}

/** Column-major 4x4 times point. */
export function transformPoint(m: ArrayLike<number>, p: Vec3): Vec3 {
  return [
    m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!,
    m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!,
    m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!,
  ];
}

/** Column-major 4x4 linear part times direction, normalized. */
export function transformDirection(m: ArrayLike<number>, v: Vec3): Vec3 {
  const x = m[0]! * v[0] + m[4]! * v[1] + m[8]! * v[2];
  const y = m[1]! * v[0] + m[5]! * v[1] + m[9]! * v[2];
  const z = m[2]! * v[0] + m[6]! * v[1] + m[10]! * v[2];
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}
