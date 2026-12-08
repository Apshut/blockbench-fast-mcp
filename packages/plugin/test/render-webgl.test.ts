/**
 * BlockbenchRenderer against a fake Preview / scene / GPU (./fake-webgl.ts): camera setup per view
 * (orientation, framing and projection must put every model point exactly where the core camera
 * conventions do), helpers hidden only during capture and restored after success and after an
 * exception, readback conversion, preview lifecycle and the availability checks.
 */
import { describe, expect, it, vi } from 'vitest';
import { BlockbenchRenderer } from '../src/desktop/render/blockbench-renderer.js';
import { makeViewCamera, toScreen, viewCoords, VIEW_NAMES, type FitInput, type Vec3 } from '../src/desktop/render/camera.js';
import { readbackToImage } from '../src/desktop/render/compose.js';
import { cameraAxes, createFakeWebGl, projectWorld, type FakeCamera } from './fake-webgl.js';

const RED: [number, number, number, number] = [255, 0, 0, 255];

function fitOf(min: Vec3, max: Vec3): FitInput {
  const points: number[] = [];
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) points.push(x, y, z);
  return { bounds: { min, max }, points, elements: 1, uuids: ['a'], excluded: [] };
}

function corners(min: Vec3, max: Vec3): Vec3[] {
  const out: Vec3[] = [];
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) out.push([x, y, z]);
  return out;
}

describe('BlockbenchRenderer camera setup', () => {
  const min: Vec3 = [0, 0, 2], max: Vec3 = [16, 24, 10];
  for (const projection of ['ortho', 'perspective'] as const) {
    for (const view of VIEW_NAMES) {
      it(`${view} ${projection}: WebGL puts every corner where the core camera does`, () => {
        const world = createFakeWebGl({ a: { min, max, color: RED } });
        const r = new BlockbenchRenderer(() => world.globals);
        const cam = makeViewCamera(view, projection, 200, 160, fitOf(min, max));
        r.session((capture) => capture({ camera: cam }));
        const rec = world.renders[0]!;
        expect(rec.camera.kind).toBe(projection);
        for (const p of corners(min, max)) {
          const expected = toScreen(cam, viewCoords(cam, p[0], p[1], p[2]));
          // The fake GPU projects world points; the model sits at scene offset (-8, 0, -8).
          const got = projectWorld(rec.camera, [p[0] - 8, p[1], p[2] - 8], 200, 160);
          expect(got[0]).toBeCloseTo(expected[0], 6);
          expect(got[1]).toBeCloseTo(expected[1], 6);
        }
        expect(rec.camera.layerCalls).toEqual(['set0', 'enable4', 'enable5', 'enable6']);
      });
    }
  }

  it('orients the views like the core renderer (front looks at the north face, right sees +X, iso is front-right-top)', () => {
    const world = createFakeWebGl({ a: { min: [0, 0, 0], max: [16, 16, 16], color: RED } });
    const r = new BlockbenchRenderer(() => world.globals);
    const fit = fitOf([0, 0, 0], [16, 16, 16]);
    const axes = (view: (typeof VIEW_NAMES)[number]) => {
      world.renders.length = 0;
      r.session((capture) => capture({ camera: makeViewCamera(view, 'perspective', 64, 64, fit) }));
      const c = world.renders[0]!.camera;
      return { ...cameraAxes(c), eye: [c.position.x + 8, c.position.y, c.position.z + 8] as Vec3 };
    };
    const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 6));
    const front = axes('front');
    close(front.fwd, [0, 0, 1]); // camera at -Z looking toward +Z: sees the north face
    close(front.right, [-1, 0, 0]);
    expect(front.eye[2]).toBeLessThan(0);
    const right = axes('right');
    close(right.fwd, [-1, 0, 0]);
    expect(right.eye[0]).toBeGreaterThan(16);
    const top = axes('top');
    close(top.fwd, [0, -1, 0]);
    close(top.up, [0, 0, -1]); // north up
    const iso = axes('iso');
    expect(iso.eye[0]).toBeGreaterThan(16);
    expect(iso.eye[1]).toBeGreaterThan(16);
    expect(iso.eye[2]).toBeLessThan(0);
    const isoBack = axes('iso_back');
    expect(isoBack.eye[0]).toBeLessThan(0);
    expect(isoBack.eye[2]).toBeGreaterThan(16);
  });

  it('sets an orthographic frustum with zoom 1 and a perspective projection matrix (plus its inverse)', () => {
    const world = createFakeWebGl({ a: { min: [0, 0, 0], max: [16, 16, 16], color: RED } });
    const r = new BlockbenchRenderer(() => world.globals);
    const fit = fitOf([0, 0, 0], [16, 16, 16]);
    r.session((capture) => {
      capture({ camera: makeViewCamera('front', 'ortho', 64, 64, fit) });
      capture({ camera: makeViewCamera('front', 'perspective', 64, 64, fit) });
    });
    const [o, p] = world.renders.map((x) => x.camera) as [FakeCamera, FakeCamera];
    expect(o.zoom).toBe(1);
    expect(o.projectionUpdates).toBe(1);
    expect(o.near).toBeLessThan(0); // symmetric depth range around the model, like Blockbench's ortho camera
    expect(p.rows).toHaveLength(16);
    expect(p.inverted).toBe(1);
    expect(p.near).toBeGreaterThan(0);
  });
});

describe('BlockbenchRenderer scene state', () => {
  const elements = { a: { min: [0, 0, 0] as Vec3, max: [8, 8, 8] as Vec3, color: RED }, b: { min: [8, 0, 0] as Vec3, max: [16, 8, 8] as Vec3, color: [0, 0, 255, 255] as [number, number, number, number] } };
  const cam = () => makeViewCamera('front', 'ortho', 64, 64, fitOf([0, 0, 0], [16, 8, 8]));

  it('hides grid, gizmos, outlines and preview-scene objects only during capture, then restores them', () => {
    const world = createFakeWebGl(elements);
    const r = new BlockbenchRenderer(() => world.globals);
    r.session((capture) => capture({ camera: cam() }));
    const seen = world.renders[0]!;
    expect(seen.visible).toEqual(expect.arrayContaining(['scene', 'light', 'lights', 'sun', 'model_3d', 'mesh:a', 'mesh:b']));
    for (const name of ['grid', 'transformer', 'preview_scene_model', 'canvas_gizmo', 'outline:a', 'pivot_marker', 'locator_sprite', 'vertex_points', 'already_hidden']) {
      expect(seen.visible).not.toContain(name);
    }
    expect(seen.background).toBeNull();
    expect(seen.fog).toBeNull();
    expect(world.withoutGizmosCalls).toBe(1);
    // Restored.
    for (const o of [world.helpers.grid, world.helpers.transformer, world.helpers.previewSceneModel, world.helpers.gizmo, world.helpers.pivot, world.helpers.locator, world.helpers.vertices]) {
      expect(o.visible).toBe(true);
    }
    expect(world.helpers.alreadyHidden.visible).toBe(false);
    expect(world.meshes.a!.children[0]!.visible).toBe(true);
    expect(world.scene.background).toBe('cubemap');
    expect(world.scene.fog).toBe('fog');
  });

  it('hides the requested elements per capture and restores them', () => {
    const world = createFakeWebGl(elements);
    const r = new BlockbenchRenderer(() => world.globals);
    r.session((capture) => {
      capture({ camera: cam(), hide: ['a'] });
      capture({ camera: cam() });
    });
    expect(world.renders[0]!.visible).not.toContain('mesh:a');
    expect(world.renders[1]!.visible).toContain('mesh:a'); // shown again for the next capture
    expect(world.meshes.a!.visible).toBe(true);
  });

  it('restores everything and rethrows when rendering throws (Canvas.withoutGizmos would swallow it)', () => {
    const world = createFakeWebGl(elements);
    world.failRender = new Error('CONTEXT_LOST_WEBGL');
    const r = new BlockbenchRenderer(() => world.globals);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => r.session((capture) => capture({ camera: cam(), hide: ['b'] }))).toThrow('CONTEXT_LOST_WEBGL');
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    expect(world.helpers.grid.visible).toBe(true);
    expect(world.helpers.pivot.visible).toBe(true);
    expect(world.meshes.b!.visible).toBe(true);
    expect(world.scene.background).toBe('cubemap');
  });

  it('restores everything when the caller fails after a capture', () => {
    const world = createFakeWebGl(elements);
    const r = new BlockbenchRenderer(() => world.globals);
    expect(() =>
      r.session((capture) => {
        capture({ camera: cam(), hide: ['a'] });
        throw new Error('compose failed');
      }),
    ).toThrow('compose failed');
    expect(world.meshes.a!.visible).toBe(true);
    expect(world.helpers.transformer.visible).toBe(true);
  });

  it('refuses a drawing buffer of the wrong size', () => {
    const world = createFakeWebGl(elements);
    world.bufferOverride = [32, 32];
    const r = new BlockbenchRenderer(() => world.globals);
    expect(() => r.session((capture) => capture({ camera: cam() }))).toThrow('drawing buffer is 32x32, expected 64x64');
    expect(world.helpers.grid.visible).toBe(true);
  });

  it('creates one offscreen preview lazily, reuses it, and deletes it on dispose', () => {
    const world = createFakeWebGl(elements);
    const r = new BlockbenchRenderer(() => world.globals);
    expect(world.previews).toHaveLength(0);
    r.session((capture) => capture({ camera: cam() }));
    r.session((capture) => capture({ camera: cam() }));
    expect(world.previews).toHaveLength(1);
    expect(world.previews[0]!.options).toEqual({ id: 'bbmcp_render', offscreen: true, antialias: true });
    r.dispose();
    expect(world.previews[0]!.deleted).toBe(true);
    r.dispose(); // idempotent
  });
});

describe('BlockbenchRenderer readback and availability', () => {
  it('converts premultiplied bottom-up pixels into a straight-alpha top-down image', () => {
    // 1x2: bottom row (first in the buffer) is half-transparent red premultiplied, top row opaque blue.
    const img = readbackToImage(new Uint8Array([128, 0, 0, 128, 0, 0, 255, 255]), 1, 2);
    expect(Array.from(img.data)).toEqual([0, 0, 255, 255, 255, 0, 0, 128]);
    expect(() => readbackToImage(new Uint8Array(4), 2, 2)).toThrow('readPixels returned 4 bytes');
  });

  it('reads the rendered element back at its screen position', () => {
    const world = createFakeWebGl({ a: { min: [0, 8, 0], max: [16, 16, 16], color: [0, 255, 0, 128] } });
    const r = new BlockbenchRenderer(() => world.globals);
    const cam = makeViewCamera('front', 'ortho', 32, 32, fitOf([0, 0, 0], [16, 16, 16]));
    const img = r.session((capture) => capture({ camera: cam }));
    const at = (x: number, y: number) => Array.from(img.data.slice((y * 32 + x) * 4, (y * 32 + x) * 4 + 4));
    expect(at(16, 8)).toEqual([0, 255, 0, 128]); // upper half (y = 8..16 is the top of the model)
    expect(at(16, 24)).toEqual([0, 0, 0, 0]);
  });

  it('says why it cannot render: missing API, another tab, another mode, view mode', () => {
    const world = createFakeWebGl({});
    const r = new BlockbenchRenderer(() => world.globals);
    const project = world.globals.Project;
    expect(r.unavailableReason(project)).toBeNull();
    expect(r.unavailableReason({})).toBe('the target project is not the active tab');
    world.globals.Modes = { id: 'animate', edit: false, paint: false };
    expect(r.unavailableReason(project)).toContain('"animate" mode');
    world.globals.Modes = { id: 'paint', edit: false, paint: true };
    world.globals.Project!.view_mode = 'solid';
    expect(r.unavailableReason(project)).toBe('the viewport view mode is "solid", not "textured"');
    const bare = new BlockbenchRenderer(() => ({}));
    expect(bare.unavailableReason(project)).toBe('Blockbench preview API not available');
  });

  it('counts textures whose image is still loading', () => {
    const world = createFakeWebGl({});
    world.globals.Texture = { all: [{ img: { complete: true } }, { img: { complete: false } }, {}] };
    expect(new BlockbenchRenderer(() => world.globals).pendingTextures()).toBe(1);
  });
});

describe('BlockbenchRenderer billboards, failed preview creation and unload', () => {
  /** A billboard whose fake controller records which preview and camera it faced. */
  function withBillboard() {
    const world = createFakeWebGl({ a: { min: [0, 0, 0], max: [16, 16, 16], color: RED } });
    const userPreview = { name: 'user viewport' };
    const P = world.globals.Preview as unknown as { selected?: unknown };
    P.selected = userPreview;
    const mesh = { facing: 'user camera', quaternion: { owner: undefined as unknown, clone() { return { facing: mesh.facing }; }, copy(q: { facing: string }) { mesh.facing = q.facing; } } };
    const faced: Array<{ selectedIsUser: boolean; position: [number, number, number]; quaternion: number[] }> = [];
    world.globals.Billboard = {
      all: [{ visibility: true, mesh }, { visibility: false, mesh: { quaternion: { clone: () => ({}), copy: () => undefined } } }],
      preview_controller: {
        updateFacingCamera(el: unknown) {
          const sel = P.selected as { camera: FakeCamera };
          expect((el as { visibility: boolean }).visibility).toBe(true);
          faced.push({ selectedIsUser: (sel as unknown) === userPreview, position: [sel.camera.position.x, sel.camera.position.y, sel.camera.position.z], quaternion: [sel.camera.quaternion.x, sel.camera.quaternion.y, sel.camera.quaternion.z, sel.camera.quaternion.w] });
          mesh.facing = 'render camera';
        },
      },
    };
    return { world, P, userPreview, mesh, faced };
  }

  it('turns visible billboards toward each capture camera, then restores Preview.selected and their orientation (RENDER-1)', () => {
    const { world, P, userPreview, mesh, faced } = withBillboard();
    const r = new BlockbenchRenderer(() => world.globals);
    const fit = fitOf([0, 0, 0], [16, 16, 16]);
    r.session((capture) => {
      capture({ camera: makeViewCamera('front', 'ortho', 32, 32, fit) });
      expect(mesh.facing).toBe('render camera');
      capture({ camera: makeViewCamera('top', 'ortho', 32, 32, fit) });
    });
    expect(faced).toHaveLength(2); // once per capture, hidden billboards skipped
    expect(faced.every((f) => !f.selectedIsUser)).toBe(true);
    expect(faced[0]!.position).toEqual([world.renders[0]!.camera.position.x, world.renders[0]!.camera.position.y, world.renders[0]!.camera.position.z]);
    expect(faced[1]!.quaternion).not.toEqual(faced[0]!.quaternion); // the top view camera, not the front one
    expect(P.selected).toBe(userPreview);
    expect(mesh.facing).toBe('user camera');
  });

  it('falls back when billboards are visible but cannot be turned', () => {
    const { world } = withBillboard();
    delete world.globals.Billboard!.preview_controller;
    expect(new BlockbenchRenderer(() => world.globals).unavailableReason(world.globals.Project)).toBe('billboard elements cannot be turned toward the render camera');
  });

  it('tries to create the preview once: after a failure it reports the reason and never constructs again (RENDER-2)', () => {
    const world = createFakeWebGl({ a: { min: [0, 0, 0], max: [16, 16, 16], color: RED } });
    let attempts = 0;
    world.globals.Preview = class {
      constructor() {
        attempts++;
        throw new Error('Error creating WebGL context.');
      }
    } as never;
    const r = new BlockbenchRenderer(() => world.globals);
    const cam = makeViewCamera('front', 'ortho', 32, 32, fitOf([0, 0, 0], [16, 16, 16]));
    expect(() => r.session((capture) => capture({ camera: cam }))).toThrow('Error creating WebGL context.');
    expect(r.unavailableReason(world.globals.Project)).toBe('the WebGL preview could not be created (Error creating WebGL context.); reload the plugin to retry');
    expect(() => r.session((capture) => capture({ camera: cam }))).toThrow('could not be created');
    expect(attempts).toBe(1);
    expect(world.helpers.grid.visible).toBe(true);
  });

  it('never creates a preview after dispose, e.g. for a render that waited on textures (RENDER-3)', () => {
    const world = createFakeWebGl({ a: { min: [0, 0, 0], max: [16, 16, 16], color: RED } });
    const r = new BlockbenchRenderer(() => world.globals);
    r.dispose();
    expect(r.unavailableReason(world.globals.Project)).toBe('the plugin is unloading');
    const cam = makeViewCamera('front', 'ortho', 32, 32, fitOf([0, 0, 0], [16, 16, 16]));
    expect(() => r.session((capture) => capture({ camera: cam }))).toThrow('disposed');
    expect(world.previews).toHaveLength(0);
  });
});

describe('BlockbenchRenderer bone poses (animation renders)', () => {
  const cam = () => makeViewCamera('front', 'ortho', 32, 32, fitOf([0, 0, 0], [16, 8, 8]));
  const xyz = (x: number, y: number, z: number) => ({ x, y, z, set(a: number, b: number, c: number) { this.x = a; this.y = b; this.z = c; return this; } });
  const vals = (v: { x: number; y: number; z: number }) => [v.x, v.y, v.z].map((n) => Math.round(n * 1e6) / 1e6 + 0);
  const bones = () => {
    // "arm" is at rest; "tail" shows the Animate tab's own pose (current values differ from the rest).
    const arm = { position: xyz(0, 10, 0), rotation: xyz(0, 0, 0), scale: xyz(1, 1, 1), fix_position: { x: 0, y: 10, z: 0 }, fix_rotation: { x: 0, y: 0, z: 0 } };
    const tail = { position: xyz(1, 2, 3), rotation: xyz(0.5, 0, 0), scale: xyz(1.5, 1.5, 1.5), fix_position: { x: 0, y: 5, z: 4 }, fix_rotation: { x: 0.1, y: 0, z: 0 } };
    return { arm, tail };
  };

  it('sets every bone to rest, adds the pose (degrees as radians, px, scale), and restores all bones after the session', () => {
    const world = createFakeWebGl({ a: { min: [0, 0, 0], max: [16, 8, 8], color: RED } });
    const { arm, tail } = bones();
    world.globals.Group = { all: [{ uuid: 'arm', mesh: arm }, { uuid: 'tail', mesh: tail }] };
    const r = new BlockbenchRenderer(() => world.globals);
    const seen: number[][][] = [];
    r.session((capture) => {
      capture({ camera: cam(), pose: new Map([['arm', { rotation: [90, 0, -45], position: [0, 2, 0], scale: [2, 2, 2], global: false }]]) });
      seen.push([vals(arm.rotation), vals(arm.position), vals(arm.scale), vals(tail.rotation), vals(tail.position), vals(tail.scale)]);
      capture({ camera: cam(), pose: new Map() });
      seen.push([vals(arm.rotation), vals(arm.position), vals(arm.scale)]);
    });
    expect(seen[0]).toEqual([[Math.round((Math.PI / 2) * 1e6) / 1e6, 0, -Math.round((Math.PI / 4) * 1e6) / 1e6], [0, 12, 0], [2, 2, 2], [0.1, 0, 0], [0, 5, 4], [1, 1, 1]]);
    expect(seen[1]).toEqual([[0, 0, 0], [0, 10, 0], [1, 1, 1]]);
    expect(world.renders).toHaveLength(2);
    // Restored, including the Animate tab's pose of "tail".
    expect([vals(tail.rotation), vals(tail.position), vals(tail.scale)]).toEqual([[0.5, 0, 0], [1, 2, 3], [1.5, 1.5, 1.5]]);
    expect(vals(arm.rotation)).toEqual([0, 0, 0]);
  });

  it('restores the bones when rendering throws; captures without a pose leave bones alone', () => {
    const world = createFakeWebGl({ a: { min: [0, 0, 0], max: [16, 8, 8], color: RED } });
    const { arm, tail } = bones();
    world.globals.Group = { all: [{ uuid: 'arm', mesh: arm }, { uuid: 'tail', mesh: tail }] };
    const r = new BlockbenchRenderer(() => world.globals);
    r.session((capture) => capture({ camera: cam() }));
    expect(vals(tail.position)).toEqual([1, 2, 3]);
    world.failRender = new Error('gpu lost');
    expect(() => r.session((capture) => capture({ camera: cam(), pose: new Map([['arm', { rotation: [10, 0, 0], position: [0, 0, 0], scale: [1, 1, 1], global: false }]]) }))).toThrow('gpu lost');
    expect(vals(arm.rotation)).toEqual([0, 0, 0]);
    expect(vals(tail.scale)).toEqual([1.5, 1.5, 1.5]);
  });

  it('renders poses in the Animate tab (every bone is reset), unless armatures deform meshes there', () => {
    const world = createFakeWebGl({});
    const r = new BlockbenchRenderer(() => world.globals);
    const project = world.globals.Project;
    world.globals.Modes = { id: 'animate', edit: false, paint: false };
    expect(r.unavailableReason(project)).toContain('"animate" mode');
    expect(r.unavailableReason(project, { posed: true })).toBeNull();
    world.globals.Armature = { all: [{}] };
    expect(r.unavailableReason(project, { posed: true })).toContain('posed in Animate without armatures');
    world.globals.Modes = { id: 'display', edit: false, paint: false };
    world.globals.Armature = { all: [] };
    expect(r.unavailableReason(project, { posed: true })).toContain('"display" mode');
  });
});
