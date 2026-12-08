/**
 * animation_edit on desktop: the core engine's result applied to the live project as ONE undo
 * step (Blockbench's own animation rebuild: `new Animation()`, uuid, `extend(data).add(false)`),
 * changed animations keeping their place and selection, deletions, dry runs, history tags, and
 * revisions that ignore which animation the Animate tab shows.
 */
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ModelDoc, type ToolResultLike } from '@bbmcp/core';
import type { PluginConfig } from '../src/config/config.js';
import type { BlockbenchGlobals, LiveAnimation } from '../src/desktop/bb.js';
import { createDesktopHandlers } from '../src/desktop/handlers.js';
import { DesktopHost, type FileAccess } from '../src/desktop/host.js';
import { createFakeBlockbench, loadDoc, type FakeWorld } from './fake-blockbench.js';

type Data = Record<string, unknown>;

const HEAD = '00000000-0000-4000-8000-0000000000b1';
const TAIL = '00000000-0000-4000-8000-0000000000b2';

function baseDoc(): ModelDoc {
  const doc = ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: 'bedrock', box_uv: true },
    name: 'mob',
    resolution: { width: 64, height: 64 },
    elements: [], groups: [], outliner: [], textures: [],
  });
  doc.addGroup({ name: 'head', origin: [0, 24, 0] }, { uuid: HEAD });
  doc.addCube({ name: 'skull', from: [-4, 24, -4], to: [4, 32, 4] }, { parent: HEAD, uuid: '00000000-0000-4000-8000-0000000000c1' });
  doc.addGroup({ name: 'tail', origin: [0, 12, 8] }, { uuid: TAIL });
  return doc;
}

interface AnimWorld extends FakeWorld {
  animations: LiveAnimation[];
}

function setup(): { world: AnimWorld; call: (name: string, input: Data) => Promise<ToolResultLike> } {
  const world = createFakeBlockbench() as AnimWorld;
  loadDoc(world, baseDoc());
  const animations: LiveAnimation[] = [];
  class FakeAnimation implements LiveAnimation {
    uuid = '';
    name = '';
    selected = false;
    data: Data = {};
    extend(d: Data): this {
      this.data = structuredClone(d);
      if (typeof d['name'] === 'string') this.name = d['name'];
      return this;
    }
    add(): this {
      if (!animations.includes(this)) animations.push(this);
      return this;
    }
    remove(): void {
      animations.splice(animations.indexOf(this), 1);
      this.selected = false;
    }
    select(): void {
      for (const a of animations) a.selected = false;
      this.selected = true;
    }
  }
  world.bb.Animation = FakeAnimation as unknown as BlockbenchGlobals['Animation'];
  world.bb.Animator = { animations, open: true, preview: () => void world.calls.push('Animator.preview') };
  world.bb.Codecs.project = {
    compile: () => {
      const json = baseDoc().toJSON() as unknown as Data;
      // Like Animation.getUndoCopy: the "selected" flag is saved.
      if (animations.length) json['animations'] = animations.map((a) => ({ ...(a as unknown as { data: Data }).data, uuid: a.uuid, name: a.name, selected: a.selected === true }));
      return json;
    },
  };
  const access: FileAccess = { exists: () => false, read: () => new Uint8Array(), write: () => undefined, mkdirp: () => undefined };
  const config: PluginConfig = { enabled: true, port: 1, requireToken: true, token: 'x'.repeat(43), exportFolder: 'C:\\exports', renderDefault: 'none', renderer: 'software' };
  const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => config, files: () => access });
  const handlers = createDesktopHandlers(host);
  world.animations = animations;
  return { world, call: async (name, input) => (await handlers[name as keyof typeof handlers]!(input, {})) as ToolResultLike };
}

const sc = (r: ToolResultLike) => r.structuredContent as Data;
const texts = (r: ToolResultLike) => r.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('\n');
const images = (r: ToolResultLike) => r.content.filter((c) => c.type === 'image');
const dataOf = (a: LiveAnimation) => (a as unknown as { data: Data }).data;
const edit = (ops: unknown[], extra: Data = {}) => ({ ops, dry_run: false, preview: true, ...extra });

const WALK = [
  { op: 'create_animation', name: 'animation.mob.walk', loop: 'loop', length: 1 },
  { op: 'set_keyframes', bone: 'head', interpolation: 'linear', replace: false, rotation: [{ time: 0, value: [0, 0, 0] }, { time: 0.5, value: [20, 0, 0] }, { time: 1, value: [0, 0, 0] }] },
];

describe('animation_edit (desktop)', () => {
  let world: AnimWorld;
  let call: (name: string, input: Data) => Promise<ToolResultLike>;
  beforeEach(() => ({ world, call } = setup()));

  it('creates the animation live as one undo step, with tracks, frames and a revision of the live project', async () => {
    const r = await call('animation_edit', edit(WALK));
    expect(r.isError).toBeFalsy();
    expect(world.undo.init).toEqual([{ animations: [] }]);
    expect(world.undo.finish).toHaveLength(1);
    expect(world.undo.finish[0]!.label).toBe('MCP: animation_edit (2 ops)');
    expect(world.undo.finish[0]!.aspects!.animations!.map((a) => a.name)).toEqual(['animation.mob.walk']);
    expect(world.animations).toHaveLength(1);
    expect(Object.keys(dataOf(world.animations[0]!)['animators'] as Data)).toEqual([HEAD]);
    // Shown in the open Animate tab, pose refreshed.
    expect(world.animations[0]!.selected).toBe(true);
    expect(world.calls).toContain('Animator.preview');
    const out = sc(r);
    expect(out['revision']).not.toBe(out['previous_revision']);
    expect(out['animations']).toEqual([{ name: 'animation.mob.walk', loop: 'loop', length: 1, keyframes: 3, bones: 1, tracks: 'head rotation: 0 [0,0,0], 0.5 [20,0,0], 1 [0,0,0]' }]);
    expect(texts(r)).toContain('(one undo step)');
    expect(texts(r)).toContain('Frames of "animation.mob.walk" (iso) at 0, 0.25, 0.5, 0.75 s:');
    expect(texts(r)).toContain('renderer: software');
    expect(images(r)).toHaveLength(1);
    // The same revision as model_inspect reports, and the inspect detail lists the tracks.
    const insp = await call('model_inspect', { detail: 'animations', limit: 300 });
    expect(sc(insp)['revision']).toBe(out['revision']);
    expect(texts(insp)).toContain('head rotation: 0 [0,0,0], 0.5 [20,0,0], 1 [0,0,0]');
  });

  it('rebuilds a changed animation in place: same uuid, place in the list and selection', async () => {
    await call('animation_edit', edit(WALK));
    await call('animation_edit', edit([{ op: 'create_animation', name: 'animation.mob.idle', loop: 'loop' }, { op: 'set_keyframes', bone: 'tail', interpolation: 'linear', replace: false, position: [{ time: 0, value: [0, 1, 0] }] }]));
    world.animations[0]!.select!();
    const uuid = world.animations[0]!.uuid;
    const r = await call('animation_edit', edit([{ op: 'update_animation', animation: 'walk', set: { loop: 'hold' } }]));
    expect(sc(r)['changes']).toEqual(['update_animation "animation.mob.walk": loop hold']);
    expect(world.animations.map((a) => a.name)).toEqual(['animation.mob.walk', 'animation.mob.idle']);
    expect(world.animations[0]!.uuid).toBe(uuid);
    expect(world.animations[0]!.selected).toBe(true);
    expect(dataOf(world.animations[0]!)['loop']).toBe('hold');
    // Only the changed animation is in the undo step, before and after.
    expect(world.undo.init.at(-1)!.animations!.map((a) => a.uuid)).toEqual([uuid]);
    expect(world.undo.finish.at(-1)!.aspects!.animations!.map((a) => a.uuid)).toEqual([uuid]);
  });

  it('deletes live, tags the undo entry for model_history, and leaves a dry run untouched', async () => {
    const created = await call('animation_edit', edit(WALK));
    const dry = await call('animation_edit', edit([{ op: 'delete_animation', animation: 'walk' }], { dry_run: true }));
    expect(sc(dry)).toMatchObject({ dry_run: true, removed: ['animation.mob.walk'], revision: sc(created)['revision'] });
    expect(world.animations).toHaveLength(1);
    expect(world.undo.finish).toHaveLength(1);

    const del = await call('animation_edit', edit([{ op: 'delete_animation', animation: 'walk' }]));
    expect(world.animations).toHaveLength(0);
    expect(world.undo.init.at(-1)!.animations!.map((a) => a.name)).toEqual(['animation.mob.walk']);
    expect(world.undo.finish.at(-1)!.aspects).toEqual({ animations: [] });
    expect(images(del)).toHaveLength(0);
    const h = await call('model_history', { action: 'list', limit: 20 });
    expect((sc(h)['revisions'] as Array<{ summary: string }>).map((x) => x.summary)).toEqual(
      expect.arrayContaining([expect.stringContaining('MCP: animation_edit (1 op)'), expect.stringContaining('MCP: animation_edit (2 ops)')]),
    );
  });

  it('picking an animation in the Animate tab does not change the revision', async () => {
    const r = await call('animation_edit', edit([...WALK, { op: 'create_animation', name: 'animation.mob.idle', loop: 'loop' }]));
    world.animations[0]!.select!();
    const a = sc(await call('model_inspect', { detail: 'summary', limit: 300 }))['revision'];
    world.animations[1]!.select!();
    const b = sc(await call('model_inspect', { detail: 'summary', limit: 300 }))['revision'];
    expect(a).toBe(b);
    expect(a).toBe(sc(r)['revision']);
    // ... so if_revision from the edit still applies.
    const next = await call('animation_edit', edit([{ op: 'delete_animation', animation: 'idle' }], { if_revision: a }));
    expect(next.isError).toBeFalsy();
  });

  it('previewing in the Animate tab does not change the revision (empty animators Blockbench adds on demand)', async () => {
    const r = await call('animation_edit', edit(WALK));
    // Animation.getBoneAnimator creates an animator for every previewed or selected bone, and
    // Animation.getUndoCopy saves it: no "keyframes" key, its options at their defaults.
    const animators = dataOf(world.animations[0]!)['animators'] as Data;
    animators[TAIL] = { name: 'tail', type: 'bone', rotation_global: false, quaternion_interpolation: false };
    const rev = sc(await call('model_inspect', { detail: 'summary', limit: 300 }))['revision'];
    expect(rev).toBe(sc(r)['revision']);
    // An animator with an option set is data: it counts.
    animators[TAIL] = { name: 'tail', type: 'bone', rotation_global: true };
    expect(sc(await call('model_inspect', { detail: 'summary', limit: 300 }))['revision']).not.toBe(rev);
  });

  it('cancels the undo step when Blockbench throws; nothing changes', async () => {
    const Real = world.bb.Animation!;
    world.bb.Animation = class extends (Real as unknown as new () => LiveAnimation & { add(): LiveAnimation }) {
      override add(): LiveAnimation {
        throw new Error('boom');
      }
    } as unknown as BlockbenchGlobals['Animation'];
    await expect(call('animation_edit', edit(WALK))).rejects.toMatchObject({ code: 'IO_ERROR', message: expect.stringContaining('boom') });
    expect(world.undo.cancelled).toEqual([true]);
  });

  it('removes animations added before a failure (they are in no undo save); a failed tab refresh is not an error', async () => {
    const Real = world.bb.Animation!;
    let adds = 0;
    world.bb.Animation = class extends (Real as unknown as new () => LiveAnimation & { add(): LiveAnimation }) {
      override add(): LiveAnimation {
        if (++adds === 2) throw new Error('second add failed');
        return super.add();
      }
    } as unknown as BlockbenchGlobals['Animation'];
    await expect(call('animation_edit', edit([...WALK, { op: 'create_animation', name: 'animation.mob.idle', loop: 'loop' }]))).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(world.animations).toHaveLength(0);
    expect(world.undo.cancelled).toEqual([true]);

    world.bb.Animation = Real;
    world.bb.Animator!.preview = () => {
      throw new Error('preview broke');
    };
    const r = await call('animation_edit', edit(WALK));
    expect(r.isError).toBeFalsy();
    expect(world.animations).toHaveLength(1);
    expect(world.undo.finish).toHaveLength(1);
  });

  it('model_render poses the bones (software renderer here) and names the animation', async () => {
    await call('animation_edit', edit(WALK));
    const r = await call('model_render', { animation: 'walk', time: [0, 0.5], projection: 'ortho', size: 64, max_edge: 1024, background: 'solid', background_color: '#3c3f45', grid: true, axes: true, bounds: false, labels: false, silhouette: false });
    expect(sc(r)['views']).toEqual(['iso 0s', 'iso 0.5s']);
    expect(String(sc(r)['summary'])).toContain('animation "animation.mob.walk" at 0, 0.5 s');
  });
});
