/**
 * DesktopRenderService with the real BlockbenchRenderer over the fake GPU (./fake-webgl.ts) and
 * real documents: the setting is respected, unsupported overlays and unavailable situations use
 * the software renderer with a reason, WebGL errors and blank output fall back (reported once),
 * validation errors are never swallowed, textures still loading are awaited, and the WebGL result
 * keeps the core layout, framing, highlight and summary.
 */
import { describe, expect, it, vi } from 'vitest';
import { ModelDoc, bytesToBase64, createImage, encodePng, renderModel, type Image } from '@bbmcp/core';
import { BlockbenchRenderer } from '../src/desktop/render/blockbench-renderer.js';
import { DesktopRenderService, type RenderFallbackEvent, type RendererSetting } from '../src/desktop/render/service.js';
import { HIGHLIGHT_MIX, HIGHLIGHT_TINT } from '../src/desktop/render/compose.js';
import { createFakeWebGl } from './fake-webgl.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

function doc(): ModelDoc {
  const d = ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: 'free', box_uv: false },
    name: 't', resolution: { width: 16, height: 16 }, elements: [], groups: [], outliner: [], textures: [],
  });
  d.addCube({ name: 'left', from: [0, 0, 0], to: [8, 8, 8] }, { uuid: A });
  d.addCube({ name: 'right', from: [8, 0, 0], to: [16, 16, 8] }, { uuid: B });
  return d;
}

function setup(setting: RendererSetting = 'blockbench') {
  // Same boxes as the document; 'free' is centered (no scene offset).
  const world = createFakeWebGl(
    { [A]: { min: [0, 0, 0], max: [8, 8, 8], color: [200, 40, 40, 255] }, [B]: { min: [8, 0, 0], max: [16, 16, 8], color: [40, 40, 200, 255] } },
    [0, 0, 0],
  );
  const events: RenderFallbackEvent[] = [];
  const waits: number[] = [];
  let current = setting;
  const service = new DesktopRenderService({
    webgl: new BlockbenchRenderer(() => world.globals),
    setting: () => current,
    onFallback: (e) => events.push(e),
    wait: async (ms) => void waits.push(ms),
  });
  return { world, service, events, waits, project: world.globals.Project, set: (s: RendererSetting) => (current = s) };
}

const px = (img: Image, x: number, y: number) => Array.from(img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));

describe('renderer choice', () => {
  it('uses Blockbench by default, with the core sheet layout and summary', async () => {
    const { service, project, world } = setup();
    const r = await service.render(doc(), project, {});
    expect(r.renderer).toBe('blockbench');
    expect(r.views).toEqual(['front', 'right', 'top', 'iso']);
    expect([r.width, r.height]).toEqual([1024, 1024]);
    expect(r.summary).toBe('4 views 1024x1024, 2 elements, bounds 16x16x8 px; renderer: Blockbench (WebGL)');
    expect(world.renders).toHaveLength(4);
    expect(world.renders.every((x) => x.width === 512)).toBe(true);
  });

  it('respects the "Software" setting (no WebGL preview is created)', async () => {
    const { service, project, world, set } = setup('software');
    const r = await service.render(doc(), project, { views: ['front'] });
    expect(r.renderer).toBe('software');
    expect(r.note).toBe('renderer: software (Renderer setting)');
    expect(world.previews).toHaveLength(0);
    set('blockbench');
    expect((await service.render(doc(), project, { views: ['front'] })).renderer).toBe('blockbench');
  });

  it('draws silhouette, labels, bounds and compare with the software renderer and says so', async () => {
    const { service, project, world } = setup();
    for (const req of [{ silhouette: true }, { labels: true }, { bounds: true }, { previous: doc() }]) {
      const r = await service.render(doc(), project, { views: ['front'], ...req });
      expect(r.renderer).toBe('software');
      expect(r.summary).toMatch(/renderer: software \((silhouette|labels|bounds|compare) drawn by the software renderer only\)$/);
    }
    expect(world.renders).toHaveLength(0);
  });

  it('uses the software renderer when Blockbench cannot render this project now, or when asked to', async () => {
    const { service, world } = setup();
    expect((await service.render(doc(), { other: true }, { views: ['front'] })).note).toBe('renderer: software (the target project is not the active tab)');
    const p = world.globals.Project;
    world.globals.Modes = { id: 'animate', edit: false, paint: false };
    expect((await service.render(doc(), p, { views: ['front'] })).note).toContain('"animate" mode');
    world.globals.Modes = { id: 'edit', edit: true, paint: false };
    expect((await service.thumb(doc(), p, [], { softwareReason: 'dry run: the result is not in the viewport' })).note).toBe('renderer: software (dry run: the result is not in the viewport)');
    const none = new DesktopRenderService({ webgl: null, setting: () => 'blockbench' });
    expect((await none.render(doc(), p, { views: ['front'] })).note).toBe('renderer: software (Blockbench renderer not available)');
  });
});

describe('automatic fallback', () => {
  it('falls back when the WebGL path throws, reports it once, and recovers', async () => {
    const { service, project, world, events } = setup();
    world.failRender = new Error('CONTEXT_LOST_WEBGL');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await service.render(doc(), project, { views: ['front'] });
    expect(r.renderer).toBe('software');
    expect(r.note).toBe('renderer: software (Blockbench render failed: CONTEXT_LOST_WEBGL)');
    await service.render(doc(), project, { views: ['front'] });
    expect(events).toEqual([expect.objectContaining({ reason: 'error', message: 'CONTEXT_LOST_WEBGL' })]); // not repeated
    world.failRender = undefined;
    expect((await service.render(doc(), project, { views: ['front'] })).renderer).toBe('blockbench');
    world.failRender = new Error('CONTEXT_LOST_WEBGL');
    await service.render(doc(), project, { views: ['front'] });
    expect(events).toHaveLength(2); // reported again after a success
    expect(world.helpers.grid.visible).toBe(true);
    vi.restoreAllMocks();
  });

  it('falls back when every view comes back blank for a model with elements', async () => {
    const { service, project, world, events } = setup();
    world.blank = true;
    const r = await service.thumb(doc(), project, []);
    expect(r.renderer).toBe('software');
    expect(r.note).toBe('renderer: software (the Blockbench render was blank)');
    expect(events).toEqual([expect.objectContaining({ reason: 'blank' })]);
  });

  it('does not treat an empty model as a blank failure', async () => {
    const { service, project, world, events } = setup();
    world.blank = true;
    const empty = ModelDoc.fromModel({ meta: { format_version: '5.0', model_format: 'free', box_uv: false }, name: 'e', resolution: { width: 16, height: 16 }, elements: [], groups: [], outliner: [], textures: [] });
    const r = await service.render(empty, project, { views: ['front'] });
    expect(r.renderer).toBe('blockbench');
    expect(r.summary).toContain('0 elements, nothing to render');
    expect(events).toEqual([]);
  });

  it('never swallows validation errors (same as core)', async () => {
    const { service, project } = setup();
    await expect(service.render(doc(), project, { views: ['front', 'top'], layout: 'single' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(service.render(doc(), project, { views: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(service.render(doc(), project, { views: ['front'], uvTexture: 'nope', layout: 'sheet' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('waits for textures that are still loading, then renders with Blockbench', async () => {
    const { project, world, waits } = setup();
    const img = { complete: false };
    world.globals.Texture = { all: [{ img }] };
    let polls = 0;
    const svc = new DesktopRenderService({
      webgl: new BlockbenchRenderer(() => world.globals),
      setting: () => 'blockbench',
      wait: async (ms) => {
        waits.push(ms);
        if (++polls === 3) img.complete = true;
      },
    });
    expect((await svc.render(doc(), project, { views: ['front'] })).renderer).toBe('blockbench');
    expect(waits.length).toBe(4); // 3 polls + one settle tick
    img.complete = false;
    const slow = new DesktopRenderService({ webgl: new BlockbenchRenderer(() => world.globals), setting: () => 'blockbench', wait: async () => undefined, textureTimeoutMs: 100 });
    expect((await slow.render(doc(), project, { views: ['front'] })).note).toBe('renderer: software (textures were still loading)');
  });
});

describe('WebGL composition', () => {
  it('frames the model exactly like the core software renderer', async () => {
    const { service, project } = setup();
    const opts = { views: ['front' as const], size: 128, grid: false, axes: false, background: 'transparent' as const };
    const gl = (await service.render(doc(), project, opts)).image;
    const sw = renderModel(doc(), opts).image;
    const box = (img: Image) => {
      let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
      for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) if (img.data[(y * img.width + x) * 4 + 3]! > 0) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      return [x0, y0, x1, y1];
    };
    const [a, b] = [box(gl), box(sw)];
    a.forEach((v, i) => expect(Math.abs(v - b[i]!)).toBeLessThanOrEqual(1));
  });

  it('tints and outlines highlighted elements from a second capture without them', async () => {
    const { service, project, world } = setup();
    const r = await service.thumb(doc(), project, [A]);
    expect(world.renders).toHaveLength(2);
    expect(world.renders[1]!.visible).not.toContain(`mesh:${A}`);
    expect(world.renders[1]!.visible).toContain(`mesh:${B}`);
    expect([r.width, r.views]).toEqual([256, ['iso']]);
    // A pixel well inside the projected box of A: tinted red; B's color untouched.
    let tinted = 0, plainB = 0;
    const expected = [0, 1, 2].map((k) => Math.round([200, 40, 40][k]! * (1 - HIGHLIGHT_MIX) + HIGHLIGHT_TINT[k]! * HIGHLIGHT_MIX));
    for (let i = 0; i < r.image.data.length; i += 4) {
      const c = Array.from(r.image.data.slice(i, i + 3));
      if (c.every((v, k) => Math.abs(v - expected[k]!) <= 1)) tinted++;
      if (c[0] === 40 && c[1] === 40 && c[2] === 200) plainB++;
    }
    expect(tinted).toBeGreaterThan(100);
    expect(plainB).toBeGreaterThan(100);
  });

  it('hides elements outside "only" and frames only the rest', async () => {
    const { service, project, world } = setup();
    const r = await service.render(doc(), project, { views: ['front'], onlyUuids: [A] });
    expect(world.renders[0]!.visible).not.toContain(`mesh:${B}`);
    expect(r.summary).toContain('1 element, bounds 8x8x8 px');
  });

  it('draws background, grid and axis gizmo around the capture; transparent stays transparent', async () => {
    const { service, project } = setup();
    const solid = (await service.render(doc(), project, { views: ['front'], size: 128, grid: false, axes: false })).image;
    expect(px(solid, 0, 0)).toEqual([0x3c, 0x3f, 0x45, 255]);
    const clear = (await service.render(doc(), project, { views: ['front'], size: 128, grid: false, axes: false, background: 'transparent' })).image;
    expect(px(clear, 0, 0)[3]).toBe(0);
    const withAxes = (await service.render(doc(), project, { views: ['iso'], size: 128, grid: false, background: 'transparent' })).image;
    let colored = 0;
    for (let y = 64; y < 128; y++) for (let x = 0; x < 40; x++) if (px(withAxes, x, y)[3]! > 0) colored++;
    expect(colored).toBeGreaterThan(10); // gizmo in the bottom-left corner
    const withGrid = (await service.render(doc(), project, { views: ['iso'], size: 128, axes: false, background: 'transparent' })).image;
    let gridPx = 0;
    for (let i = 3; i < withGrid.data.length; i += 4) if (withGrid.data[i]! > 0 && withGrid.data[i]! < 255) gridPx++;
    expect(gridPx).toBeGreaterThan(50); // translucent grid lines
  });

  it('adds the uv and reference tiles and names the renderer of each', async () => {
    const d = doc();
    const png = encodePng(createImage(16, 16, [255, 255, 255, 255]));
    const tex = d.addTexture({ name: 'skin', width: 16, height: 16, source: `data:image/png;base64,${bytesToBase64(png)}` });
    const { service, project } = setup();
    const reference = { width: 8, height: 8, data: new Uint8ClampedArray(256).fill(255) };
    const r = await service.render(d, project, { views: ['front'], uvTexture: tex, reference });
    expect(r.views).toEqual(['front', 'uv', 'reference']);
    expect(r.note).toBe('renderer: Blockbench (WebGL); uv tile: software UV overlay');
  });

  it('frees the preview on dispose', async () => {
    const { service, project, world } = setup();
    await service.render(doc(), project, { views: ['front'] });
    service.dispose();
    expect(world.previews[0]!.deleted).toBe(true);
  });
});

describe('animation poses', () => {
  const G = '00000000-0000-4000-8000-0000000000aa';
  function animated(global = false): ModelDoc {
    const d = doc();
    const json = d.toJSON() as unknown as Record<string, any>;
    json['groups'] = [{ uuid: G, name: 'g', origin: [8, 8, 4], rotation: [0, 0, 0] }];
    json['outliner'] = [{ uuid: G, isOpen: true, children: [A] }, B];
    json['animations'] = [
      {
        uuid: '11111111-2222-4333-8444-555555555555', name: 'animation.t.spin', loop: 'loop', length: 1, snapping: 24,
        animators: { [G]: { name: 'g', type: 'bone', rotation_global: global, keyframes: [
          { channel: 'rotation', time: 0, data_points: [{ x: '0', y: '0', z: '0' }], interpolation: 'linear' },
          { channel: 'rotation', time: 1, data_points: [{ x: '0', y: '180', z: '0' }], interpolation: 'linear' },
        ] } },
      },
    ];
    return ModelDoc.fromModel(json);
  }
  const bone = () => {
    const log: number[][] = [];
    const xyz = (x: number, y: number, z: number, track?: boolean) => ({ x, y, z, set(a: number, b: number, c: number) { this.x = a; this.y = b; this.z = c; if (track) log.push([a, b, c]); return this; } });
    return { log, mesh: { position: xyz(0, 0, 0), rotation: xyz(0, 0, 0, true), scale: xyz(1, 1, 1), fix_position: { x: 0, y: 0, z: 0 }, fix_rotation: { x: 0, y: 0, z: 0 } } };
  };

  it('poses the live bones per time with Blockbench, one shared framing, labels like core', async () => {
    const { service, project, world } = setup();
    const b = bone();
    world.globals.Group = { all: [{ uuid: G, mesh: b.mesh }] };
    const r = await service.render(animated(), project, { animation: 'spin', time: [0, 0.5] });
    expect(r.renderer).toBe('blockbench');
    expect(r.views).toEqual(['iso 0s', 'iso 0.5s']);
    expect(r.summary).toContain('animation "animation.t.spin" at 0, 0.5 s; renderer: Blockbench (WebGL)');
    expect(world.renders).toHaveLength(2);
    // Rest for t = 0, +90° (π/2 rad) around Y for t = 0.5, then restored.
    expect(b.log.map((v) => v.map((n) => Math.round(n * 1e6) / 1e6 + 0))).toEqual([[0, 0, 0], [0, Math.round((Math.PI / 2) * 1e6) / 1e6, 0], [0, 0, 0]]);
    // The same camera for both frames.
    expect(world.renders[0]!.camera.position).toEqual(world.renders[1]!.camera.position);
    const core = renderModel(animated(), { animation: 'spin', time: [0, 0.5] });
    expect(r.views).toEqual(core.views);
    expect([r.width, r.height]).toEqual([core.width, core.height]);
  });

  it('works in the Animate tab; rotation_global bones and invalid requests behave like core', async () => {
    const { service, project, world } = setup();
    world.globals.Group = { all: [{ uuid: G, mesh: bone().mesh }] };
    world.globals.Modes = { id: 'animate', edit: false, paint: false };
    expect((await service.render(animated(), project, { animation: 'spin', time: 0.25, views: ['front'] })).renderer).toBe('blockbench');
    expect((await service.render(animated(), project, { views: ['front'] })).renderer).toBe('software');
    world.globals.Modes = { id: 'edit', edit: true, paint: false };
    const g = await service.render(animated(true), project, { animation: 'spin', views: ['front'] });
    expect(g.note).toBe('renderer: software (rotation_global bones drawn by the software renderer only)');
    await expect(service.render(animated(), project, { animation: 'spin', time: [0, 1], previous: animated() })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(service.render(animated(), project, { animation: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.render(animated(), project, { time: 1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
