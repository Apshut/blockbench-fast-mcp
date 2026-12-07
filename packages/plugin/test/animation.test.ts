/**
 * model_convert format "bedrock_animation" on desktop, with the real core converters: export to
 * the export folder, and import into the live project as ONE undo step, rebuilt the way
 * Blockbench's undo system rebuilds animations (`new Animation()`, uuid, `extend(data).add(false)`),
 * a replaced animation keeping its place and selection, revisions and history tags.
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

const FOLDER = 'C:\\exports';
const BONE = '00000000-0000-4000-8000-0000000000b1';

function baseDoc(): ModelDoc {
  const doc = ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: 'bedrock', box_uv: true },
    name: 'mob',
    resolution: { width: 64, height: 64 },
    elements: [], groups: [], outliner: [], textures: [],
  });
  doc.addGroup({ name: 'head', origin: [0, 24, 0] }, { uuid: BONE });
  return doc;
}

const WALK = {
  format_version: '1.8.0',
  animations: {
    'animation.mob.walk': {
      loop: true,
      animation_length: 1,
      bones: { head: { rotation: { '0.0': [0, 0, 0], '0.5': [10, 0, 0], '1.0': [0, 0, 0] } } },
    },
  },
};

interface AnimWorld extends FakeWorld {
  animations: LiveAnimation[];
  files: Map<string, Uint8Array | string>;
}

/** Fake `Animation` / `Animator` with the semantics the adapter relies on, and a compile that includes them. */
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
      if (animations.length) json['animations'] = animations.map((a) => ({ ...(a as unknown as { data: Data }).data, uuid: a.uuid, name: a.name }));
      return json;
    },
  };
  const files = new Map<string, Uint8Array | string>();
  const access: FileAccess = {
    exists: (p) => files.has(p),
    read: (p) => {
      const v = files.get(p)!;
      return typeof v === 'string' ? new TextEncoder().encode(v) : v;
    },
    write: (p, d) => void files.set(p, d),
    mkdirp: () => undefined,
  };
  const config: PluginConfig = { enabled: true, port: 1, requireToken: true, token: 'x'.repeat(43), exportFolder: FOLDER, renderDefault: 'none', renderer: 'software' };
  const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => config, files: () => access });
  const handlers = createDesktopHandlers(host);
  world.animations = animations;
  world.files = files;
  return { world, call: async (name, input) => (await handlers[name as keyof typeof handlers]!(input, {})) as ToolResultLike };
}

const sc = (r: ToolResultLike) => r.structuredContent as Data;
const text = (r: ToolResultLike) => (r.content[0] as { text: string }).text;

describe('model_convert bedrock_animation (desktop)', () => {
  let world: AnimWorld;
  let call: (name: string, input: Data) => Promise<ToolResultLike>;
  beforeEach(() => ({ world, call } = setup()));

  it('imports into the live project as one undo step, then exports the same file', async () => {
    world.files.set(`${FOLDER}\\walk.animation.json`, JSON.stringify(WALK));
    const r = await call('model_convert', { action: 'import', format: 'bedrock_animation', source: 'walk.animation.json', animation_mode: 'replace', overwrite: false, inline: false });
    expect(r.isError).toBeFalsy();
    expect(sc(r)).toMatchObject({ action: 'import', format: 'bedrock_animation', animations: ['animation.mob.walk'], replaced: [] });
    expect(text(r)).toContain('one undo step');
    // One undo step, saved with the animation aspect before (nothing replaced) and after (the new one).
    expect(world.undo.init).toEqual([{ animations: [] }]);
    expect(world.undo.finish).toHaveLength(1);
    expect(world.undo.finish[0]!.label).toBe('MCP: import 1 animation');
    expect(world.undo.finish[0]!.aspects!.animations!.map((a) => a.name)).toEqual(['animation.mob.walk']);
    expect(world.animations).toHaveLength(1);
    // The bone animator is keyed by the group uuid, like Blockbench's own import.
    const data = (world.animations[0] as unknown as { data: { animators: Record<string, unknown>; path: string } }).data;
    expect(Object.keys(data.animators)).toEqual([BONE]);
    expect(data.path).toBe(`${FOLDER}\\walk.animation.json`);
    // Shown in the open Animate tab.
    expect(world.animations[0]!.selected).toBe(true);
    expect(world.calls).toContain('Animator.preview');

    // Export round trip: the same Bedrock JSON comes back.
    const e = await call('model_convert', { action: 'export', format: 'bedrock_animation', out: 'out.animation.json', animation_mode: 'replace', overwrite: false, inline: false });
    expect(sc(e)).toMatchObject({ action: 'export', format: 'bedrock_animation', animations: ['animation.mob.walk'] });
    expect(sc(e)['written']).toEqual([{ path: 'out.animation.json', kind: 'animation', bytes: expect.any(Number) }]);
    const written = JSON.parse(world.files.get(`${FOLDER}\\out.animation.json`) as string) as typeof WALK;
    expect(written.animations['animation.mob.walk'].bones.head.rotation).toEqual(WALK.animations['animation.mob.walk'].bones.head.rotation);
    expect(e.content.some((c) => c.type === 'resource_link')).toBe(true);
  });

  it('replaces a same-named animation in place, keeping its uuid, position and selection', async () => {
    world.files.set(`${FOLDER}\\walk.animation.json`, JSON.stringify(WALK));
    const args = { action: 'import', format: 'bedrock_animation', source: 'walk.animation.json', overwrite: false, inline: false };
    await call('model_convert', { ...args, animation_mode: 'replace' });
    const idle = { format_version: '1.8.0', animations: { 'animation.mob.idle': { loop: true, bones: { head: { position: [0, 1, 0] } } } } };
    world.files.set(`${FOLDER}\\idle.animation.json`, JSON.stringify(idle));
    await call('model_convert', { ...args, source: 'idle.animation.json', animation_mode: 'replace' });
    world.animations[0]!.select!();
    const uuid = world.animations[0]!.uuid;
    const changed = structuredClone(WALK);
    changed.animations['animation.mob.walk'].animation_length = 2;
    world.files.set(`${FOLDER}\\walk.animation.json`, JSON.stringify(changed));
    const r = await call('model_convert', { ...args, animation_mode: 'replace' });
    expect(sc(r)).toMatchObject({ animations: ['animation.mob.walk'], replaced: ['animation.mob.walk'] });
    expect(world.animations.map((a) => a.name)).toEqual(['animation.mob.walk', 'animation.mob.idle']);
    expect(world.animations[0]!.uuid).toBe(uuid);
    expect(world.animations[0]!.selected).toBe(true);
    expect((world.animations[0] as unknown as { data: Data }).data['length']).toBe(2);
    // The replaced animation is saved in the "before" state of the undo step.
    expect(world.undo.init.at(-1)!.animations!.map((a) => a.uuid)).toEqual([uuid]);

    // mode "add" keeps both.
    await call('model_convert', { ...args, animation_mode: 'add' });
    expect(world.animations.map((a) => a.name).filter((n) => n === 'animation.mob.walk')).toHaveLength(2);
  });

  it('tags the undo entry so model_history lists the import', async () => {
    world.files.set(`${FOLDER}\\walk.animation.json`, JSON.stringify(WALK));
    const r = await call('model_convert', { action: 'import', format: 'bedrock_animation', source: 'walk.animation.json', animation_mode: 'replace', overwrite: false, inline: false });
    const h = await call('model_history', { action: 'list', limit: 20 });
    expect((sc(h)['revisions'] as Array<{ revision: string; summary: string }>)[0]).toMatchObject({ revision: sc(r)['revision'], summary: expect.stringContaining('MCP: import 1 animation') });
  });

  it('cancels the undo step when Blockbench throws, and reports clear errors', async () => {
    world.files.set(`${FOLDER}\\walk.animation.json`, JSON.stringify(WALK));
    const Real = world.bb.Animation!;
    world.bb.Animation = class extends (Real as unknown as new () => LiveAnimation & { add(): LiveAnimation }) {
      override add(): LiveAnimation {
        throw new Error('boom');
      }
    } as unknown as BlockbenchGlobals['Animation'];
    await expect(call('model_convert', { action: 'import', format: 'bedrock_animation', source: 'walk.animation.json', animation_mode: 'replace', overwrite: false, inline: false })).rejects.toThrow('boom');
    expect(world.undo.cancelled).toEqual([true]);

    await expect(call('model_convert', { action: 'import', format: 'bedrock_animation', animation_mode: 'replace', overwrite: false, inline: false })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(call('model_convert', { action: 'export', format: 'bedrock_animation', animation_mode: 'replace', overwrite: false, inline: false })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    world.files.set(`${FOLDER}\\bad.animation.json`, '{"animation_controllers": {}}');
    await expect(call('model_convert', { action: 'import', format: 'bedrock_animation', source: 'bad.animation.json', animation_mode: 'replace', overwrite: false, inline: false })).rejects.toMatchObject({ code: 'PARSE_ERROR' });
  });

  it('model_inspect lists the animations', async () => {
    world.files.set(`${FOLDER}\\walk.animation.json`, JSON.stringify(WALK));
    await call('model_convert', { action: 'import', format: 'bedrock_animation', source: 'walk.animation.json', animation_mode: 'replace', overwrite: false, inline: false });
    const r = await call('model_inspect', { detail: 'summary', limit: 300 });
    expect(sc(r)['animations']).toEqual([{ name: 'animation.mob.walk', loop: 'loop', length: 1, keyframes: 3, bones: 1 }]);
    expect(text(r)).toContain('Animations (1): animation.mob.walk (loop, 1 s, 3 keyframes, 1 bones)');
  });
});
