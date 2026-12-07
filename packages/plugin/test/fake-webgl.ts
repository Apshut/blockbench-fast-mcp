/**
 * A fake of the Blockbench WebGL pieces used by the BlockbenchRenderer: `Preview` (offscreen, with
 * a renderer, cameras and controls), `Canvas.scene` with helpers around `Project.model_3d`,
 * `Canvas.withoutGizmos` (hides its gizmos and swallows errors like the real one), element
 * meshes in `OutlinerNode.uuids`, and a "GPU" that projects every visible element's world-space
 * box with the camera's actual position, quaternion and projection (same math as three.js) and
 * fills its screen rectangle with the element's color, premultiplied, rows bottom-up like
 * `gl.readPixels`.
 */
import type { WebGlGlobals } from '../src/desktop/render/blockbench-renderer.js';

export type V3 = [number, number, number];

export class FakeObj {
  visible = true;
  children: FakeObj[] = [];
  isLight?: boolean;
  isLine?: boolean;
  isPoints?: boolean;
  isSprite?: boolean;
  /** Element geometry: model-space box and straight RGBA color. */
  box?: { min: V3; max: V3 };
  color?: [number, number, number, number];
  matrixWorld = { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
  updates = 0;
  constructor(public name: string, props: Partial<FakeObj> = {}) {
    Object.assign(this, props);
  }
  add(...c: FakeObj[]): this {
    this.children.push(...c);
    return this;
  }
  updateWorldMatrix(): void {
    this.updates++;
  }
}

class Vec {
  x = 0;
  y = 0;
  z = 0;
  set(x: number, y: number, z: number) {
    this.x = x;
    this.y = y;
    this.z = z;
    return this;
  }
}

export class FakeCamera {
  position = new Vec();
  up = new Vec();
  quaternion = { x: 0, y: 0, z: 0, w: 1, set(x: number, y: number, z: number, w: number) { Object.assign(this, { x, y, z, w }); return this; } };
  layerCalls: string[] = [];
  layers = { set: (n: number) => void this.layerCalls.push(`set${n}`), enable: (n: number) => void this.layerCalls.push(`enable${n}`) };
  near = 1;
  far = 1000;
  left = -1;
  right = 1;
  top = 1;
  bottom = -1;
  zoom = 0.5;
  projectionUpdates = 0;
  rows: number[] = [];
  projectionMatrix = { set: (...r: number[]) => { this.rows = r; return this.projectionMatrix; } };
  inverted = 0;
  projectionMatrixInverse = { copy: () => ({ invert: () => void this.inverted++ }) };
  constructor(public kind: 'ortho' | 'perspective') {}
  updateProjectionMatrix() {
    this.projectionUpdates++;
  }
  updateMatrixWorld() {}
}

/** Rotates v by unit quaternion q. */
function rotate(q: { x: number; y: number; z: number; w: number }, v: V3): V3 {
  const { x, y, z, w } = q;
  const ix = w * v[0] + y * v[2] - z * v[1];
  const iy = w * v[1] + z * v[0] - x * v[2];
  const iz = w * v[2] + x * v[1] - y * v[0];
  const iw = -x * v[0] - y * v[1] - z * v[2];
  return [ix * w + iw * -x + iy * -z - iz * -y, iy * w + iw * -y + iz * -x - ix * -z, iz * w + iw * -z + ix * -y - iy * -x];
}

/** Camera axes in world space from its quaternion (three.js: looks down local -Z). */
export function cameraAxes(c: FakeCamera): { right: V3; up: V3; fwd: V3 } {
  return { right: rotate(c.quaternion, [1, 0, 0]), up: rotate(c.quaternion, [0, 1, 0]), fwd: rotate(c.quaternion, [0, 0, -1]) };
}

/** Pixel position of a world point through the fake camera (three.js conventions). */
export function projectWorld(c: FakeCamera, p: V3, width: number, height: number): [number, number] {
  const { right, up, fwd } = cameraAxes(c);
  const d: V3 = [p[0] - c.position.x, p[1] - c.position.y, p[2] - c.position.z];
  const ex = d[0] * right[0] + d[1] * right[1] + d[2] * right[2];
  const ey = d[0] * up[0] + d[1] * up[1] + d[2] * up[2];
  const ez = -(d[0] * fwd[0] + d[1] * fwd[1] + d[2] * fwd[2]); // eye space: -Z forward
  let nx: number, ny: number;
  if (c.kind === 'ortho') {
    const l = c.left / c.zoom, r = c.right / c.zoom, t = c.top / c.zoom, b = c.bottom / c.zoom;
    nx = (2 * ex - (r + l)) / (r - l);
    ny = (2 * ey - (t + b)) / (t - b);
  } else {
    const m = c.rows; // row-major
    const cx = m[0]! * ex + m[1]! * ey + m[2]! * ez + m[3]!;
    const cy = m[4]! * ex + m[5]! * ey + m[6]! * ez + m[7]!;
    const cw = m[12]! * ex + m[13]! * ey + m[14]! * ez + m[15]!;
    nx = cx / cw;
    ny = cy / cw;
  }
  return [((nx + 1) / 2) * width, ((1 - ny) / 2) * height];
}

export interface RenderRecord {
  camera: FakeCamera;
  width: number;
  height: number;
  /** Names of visible objects at render time (scene traversal). */
  visible: string[];
  background: unknown;
  fog: unknown;
}

export interface FakeWebGlWorld {
  globals: WebGlGlobals & { Project: { model_3d: FakeObj; view_mode?: string } | null; Modes: { id: string; edit: boolean; paint: boolean } };
  scene: FakeObj & { background: unknown; fog: unknown };
  model: FakeObj;
  helpers: Record<'grid' | 'transformer' | 'previewSceneModel' | 'light' | 'lights' | 'pivot' | 'locator' | 'vertices' | 'gizmo' | 'alreadyHidden', FakeObj>;
  meshes: Record<string, FakeObj>;
  previews: Array<{ options: Record<string, unknown>; deleted: boolean }>;
  renders: RenderRecord[];
  withoutGizmosCalls: number;
  /** Throw from renderer.render when set. */
  failRender?: Error;
  /** Draw nothing when true. */
  blank?: boolean;
  /** Drawing buffer size override (simulates a clamped canvas). */
  bufferOverride?: [number, number];
}

/**
 * Builds the fake world. `elements`: uuid → model-space box and color. The model is offset by
 * `offset` in the world (Blockbench: scene.position = (-8, 0, -8) for non-centered formats).
 */
export function createFakeWebGl(elements: Record<string, { min: V3; max: V3; color: [number, number, number, number] }>, offset: V3 = [-8, 0, -8]): FakeWebGlWorld {
  const model = new FakeObj('model_3d');
  model.matrixWorld.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, offset[0], offset[1], offset[2], 1];
  const meshes: Record<string, FakeObj> = {};
  for (const [uuid, e] of Object.entries(elements)) {
    const mesh = new FakeObj(`mesh:${uuid}`, { box: { min: e.min, max: e.max }, color: e.color });
    mesh.add(new FakeObj(`outline:${uuid}`, { isLine: true }));
    meshes[uuid] = mesh;
    model.add(mesh);
  }
  const helpers = {
    grid: new FakeObj('grid'),
    transformer: new FakeObj('transformer'),
    previewSceneModel: new FakeObj('preview_scene_model'),
    light: new FakeObj('light', { isLight: true }),
    lights: new FakeObj('lights').add(new FakeObj('sun', { isLight: true })),
    pivot: new FakeObj('pivot_marker', { isLine: true }),
    locator: new FakeObj('locator_sprite', { isSprite: true }),
    vertices: new FakeObj('vertex_points', { isPoints: true }),
    gizmo: new FakeObj('canvas_gizmo'),
    alreadyHidden: new FakeObj('already_hidden', { visible: false }),
  };
  model.add(helpers.pivot, helpers.locator, helpers.vertices);
  const scene = Object.assign(new FakeObj('scene'), { background: 'cubemap', fog: 'fog' });
  scene.add(helpers.grid, helpers.transformer, helpers.previewSceneModel, helpers.light, helpers.lights, helpers.gizmo, helpers.alreadyHidden, model);

  const world: FakeWebGlWorld = {
    globals: undefined as never,
    scene,
    model,
    helpers,
    meshes,
    previews: [],
    renders: [],
    withoutGizmosCalls: 0,
  };

  class FakePreview {
    camOrtho = new FakeCamera('ortho');
    camPers = new FakeCamera('perspective');
    controls = { target: new Vec() };
    width = 0;
    height = 0;
    isOrtho = false;
    /** Blockbench's `Preview#camera` getter. */
    get camera() {
      return this.isOrtho ? this.camOrtho : this.camPers;
    }
    record: { options: Record<string, unknown>; deleted: boolean };
    private buffer = new Uint8Array(0);
    private bw = 0;
    private bh = 0;
    renderer = {
      clear: [] as Array<[number, number | undefined]>,
      setRenderTarget: (_t: null) => undefined,
      setClearColor: (c: number, a?: number) => void this.renderer.clear.push([c, a]),
      render: (sc: FakeObj, camera: FakeCamera) => this.draw(sc, camera),
      getContext: () => ({
        RGBA: 0x1908,
        UNSIGNED_BYTE: 0x1401,
        drawingBufferWidth: this.bw,
        drawingBufferHeight: this.bh,
        readPixels: (_x: number, _y: number, w: number, h: number, _f: number, _t: number, out: Uint8Array) => out.set(this.buffer.subarray(0, w * h * 4)),
      }),
    };
    constructor(options: Record<string, unknown>) {
      this.record = { options, deleted: false };
      world.previews.push(this.record);
    }
    resize(w: number, h: number) {
      this.width = w;
      this.height = h;
      return this;
    }
    setProjectionMode(ortho: boolean) {
      this.isOrtho = ortho;
      return this;
    }
    delete() {
      this.record.deleted = true;
    }
    private draw(sc: FakeObj, camera: FakeCamera) {
      if (world.failRender) throw world.failRender;
      const w = this.width, h = this.height;
      [this.bw, this.bh] = world.bufferOverride ?? [w, h];
      this.buffer = new Uint8Array(w * h * 4);
      const visible: string[] = [];
      const walk = (o: FakeObj, parentVisible: boolean) => {
        const v = parentVisible && o.visible;
        if (v) visible.push(o.name);
        if (v && o.box && o.color && !world.blank) this.fillBox(camera, o.box, o.color, w, h);
        for (const c of o.children) walk(c, v);
      };
      walk(sc, true);
      world.renders.push({ camera, width: w, height: h, visible, background: (sc as typeof scene).background, fog: (sc as typeof scene).fog });
    }
    /** Fills the screen bounding rectangle of the box (later elements overwrite earlier ones). */
    private fillBox(camera: FakeCamera, box: { min: V3; max: V3 }, color: [number, number, number, number], w: number, h: number) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const x of [box.min[0], box.max[0]]) for (const y of [box.min[1], box.max[1]]) for (const z of [box.min[2], box.max[2]]) {
        const [px, py] = projectWorld(camera, [x + offset[0], y + offset[1], z + offset[2]], w, h);
        x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
      }
      const a = color[3] / 255;
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) {
          const i = ((h - 1 - y) * w + x) * 4; // bottom-up rows
          this.buffer[i] = Math.round(color[0] * a);
          this.buffer[i + 1] = Math.round(color[1] * a);
          this.buffer[i + 2] = Math.round(color[2] * a);
          this.buffer[i + 3] = color[3];
        }
      }
    }
  }

  world.globals = {
    Preview: FakePreview as never,
    Canvas: {
      scene: scene as never,
      withoutGizmos(cb: () => void) {
        world.withoutGizmosCalls++;
        helpers.gizmo.visible = false;
        try {
          cb();
        } catch (e) {
          console.error(e); // Blockbench swallows errors from the callback
        }
        helpers.gizmo.visible = true;
      },
    },
    Project: { model_3d: model, view_mode: 'textured' },
    Modes: { id: 'edit', edit: true, paint: false },
    OutlinerNode: { uuids: Object.fromEntries(Object.entries(meshes).map(([u, m]) => [u, { mesh: m }])) },
    Texture: { all: [] },
  } as FakeWebGlWorld['globals'];
  return world;
}
