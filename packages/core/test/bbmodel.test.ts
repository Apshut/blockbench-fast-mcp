import { describe, expect, it } from 'vitest';
import { parseBbmodel, serializeBbmodel, BbmcpError, type BbGroup, type BbOutlinerNode } from '../src/index.js';
import { fixture as fx } from './helpers.js';
const CURRENT = ['java_block_lantern.bbmodel', 'bedrock_creature.bbmodel', 'generic_mesh.bbmodel'];

describe('bbmodel parse/serialize', () => {
  it.each(CURRENT)('%s: serialize(parse(text)) reproduces the file byte for byte', (name) => {
    const text = fx(name);
    const { model, sourceLayout, warnings } = parseBbmodel(text);
    expect(sourceLayout).toBe('groups_array');
    expect(warnings).toEqual([]);
    expect(serializeBbmodel(model)).toBe(text);
  });

  it.each([...CURRENT, 'legacy_inline_4x.bbmodel'])('%s: parse(serialize(x)) is stable', (name) => {
    const a = parseBbmodel(fx(name)).model;
    const s1 = serializeBbmodel(a);
    const b = parseBbmodel(s1).model;
    expect(b).toEqual(a);
    expect(serializeBbmodel(b)).toBe(s1);
    expect(serializeBbmodel(b, { indent: 0 })).toBe(JSON.stringify(a));
  });

  it('preserves unknown keys at every level', () => {
    const raw = JSON.parse(fx('bedrock_creature.bbmodel'));
    raw.custom_top = { nested: [1, { deep: true }] };
    raw.meta.custom_meta = 'm';
    raw.elements[0].custom_el = 42;
    raw.elements[0].faces.north.custom_face = 'f';
    raw.groups[0].custom_group = [1, 2];
    raw.outliner[0].custom_node = 'n';
    raw.textures[0].custom_tex = null;
    raw.resolution.custom_res = 1;
    const { model } = parseBbmodel(JSON.stringify(raw));
    const out = JSON.parse(serializeBbmodel(model));
    expect(out.custom_top).toEqual({ nested: [1, { deep: true }] });
    expect(out.meta.custom_meta).toBe('m');
    expect(out.elements[0].custom_el).toBe(42);
    expect(out.elements[0].faces.north.custom_face).toBe('f');
    expect(out.groups[0].custom_group).toEqual([1, 2]);
    expect(out.outliner[0].custom_node).toBe('n');
    expect(out.textures[0]).toHaveProperty('custom_tex', null);
    expect(out.resolution.custom_res).toBe(1);
    // untouched top-level keys keep their order
    expect(Object.keys(out)).toEqual(Object.keys(raw));
    // animations are preserved verbatim
    expect(out.animations).toEqual(raw.animations);
  });

  it('lifts legacy inline outliner groups into a top-level groups array', () => {
    const text = fx('legacy_inline_4x.bbmodel');
    const raw = JSON.parse(text);
    const { model, sourceLayout } = parseBbmodel(text);
    expect(sourceLayout).toBe('inline_outliner');
    expect(model.meta.format_version).toBe('4.10'); // not rewritten (see DECISIONS)
    expect(model.groups.map((g: BbGroup) => g.name)).toEqual(['fence', 'arms']);
    const fence = model.groups[0]!;
    expect(fence.uuid).toBe(raw.outliner[0].uuid);
    expect(fence.origin).toEqual([8, 8, 8]);
    expect(fence.color).toBe(2);
    expect(fence.children).toEqual([]);
    const root = model.outliner[0] as BbOutlinerNode;
    expect(Object.keys(root)).toEqual(['uuid', 'isOpen', 'children']);
    expect(root.children[0]).toBe(raw.elements[0].uuid);
    const arms = root.children[1] as BbOutlinerNode;
    expect(arms.uuid).toBe(model.groups[1]!.uuid);
    expect(arms.isOpen).toBe(false);
    expect(arms.children).toEqual([raw.elements[1].uuid]);
    // groups key is placed right before outliner, like Blockbench
    const keys = Object.keys(model);
    expect(keys.indexOf('groups')).toBe(keys.indexOf('outliner') - 1);
  });

  it('repairs: dangling refs dropped, missing nodes appended at root, uuids generated', () => {
    const raw = JSON.parse(fx('java_block_lantern.bbmodel'));
    const lid = raw.elements[1].uuid;
    // remove lid from the outliner, add a dangling ref, remove a uuid
    raw.outliner[0].children = raw.outliner[0].children.filter((c: unknown) => c !== lid);
    raw.outliner.push('ffffffff-0000-0000-0000-000000000000');
    delete raw.textures[1].uuid;
    const { model, warnings } = parseBbmodel(raw);
    expect(model.outliner.at(-1)).toBe(lid);
    expect(typeof model.textures[1]!.uuid).toBe('string');
    expect(warnings.some((w) => w.includes('dangling'))).toBe(true);
    expect(warnings.some((w) => w.includes('missing from the outliner'))).toBe(true);
    // input object not mutated
    expect(raw.textures[1].uuid).toBeUndefined();
  });

  it('repairs missing or malformed element geometry as Blockbench loads it, naming the element', () => {
    const E = 'aaaaaaaa-0000-4000-8000-00000000000';
    const six = (uv: number[]) => ({ north: { uv }, east: { uv }, south: { uv }, west: { uv }, up: { uv }, down: { uv } });
    const full = six([0, 0, 4, 4]);
    const elements = [
      { uuid: E + '1', name: 'no_to', type: 'cube', from: [1, 2, 3] },
      { uuid: E + '2', name: 'bad_vecs', from: '0,0,0', to: [1, 'x', 1], faces: null },
      { uuid: E + '3', name: 'face_no_uv', from: [0, 0, 0], to: [4, 4, 4], faces: { ...full, north: { texture: 0 }, up: { uv: [0, 'a', 4, 4] }, down: 'x' } },
      { uuid: E + '4', name: 'no_verts', type: 'mesh' },
      { uuid: E + '5', name: 'verts_only', type: 'mesh', vertices: { a: [0, 0, 0], b: [1, 0, null] }, faces: { f: null, g: { vertices: ['a', 7, 'b'] } } },
      { uuid: E + '6', name: 'good', type: 'cube', from: [4, 0, 0], to: [5, 1, 1], faces: full },
      { uuid: E + '7', name: 'loc', type: 'locator' },
    ];
    const meta = { format_version: '5.0', model_format: 'free', box_uv: false };
    const { model, warnings } = parseBbmodel({ meta, elements, outliner: elements.map((e) => e.uuid) });
    const [a, b, c, m, v, d, l] = model.elements as unknown as Record<string, unknown>[];
    // Blockbench: from defaults to [0,0,0], to to [2,2,2] (default_cube_size, absolute), and a cube
    // always has six faces, uv [0,0,1,1] and no texture unless listed.
    expect(a).toMatchObject({ from: [1, 2, 3], to: [2, 2, 2], faces: six([0, 0, 1, 1]) });
    expect(b).toMatchObject({ from: [0, 0, 0], to: [1, 2, 1], faces: six([0, 0, 1, 1]) });
    expect(c!.faces).toEqual({ ...full, north: { texture: 0, uv: [0, 0, 1, 1] }, up: { uv: [0, 0, 4, 4] }, down: { uv: [0, 0, 1, 1] } });
    expect(Object.keys(m!.vertices as object)).toHaveLength(8);
    expect(Object.keys(m!.faces as object)).toHaveLength(6);
    expect((m!.faces as Record<string, unknown>).f0).toEqual({ uv: { v0: [0, 0], v2: [0, 16], v1: [16, 0], v3: [16, 16] }, vertices: ['v0', 'v2', 'v1', 'v3'] });
    expect(v).toMatchObject({ vertices: { a: [0, 0, 0], b: [1, 0, 0] }, faces: { g: { vertices: ['a', 'b'], uv: { a: [0, 0], b: [0, 0] } } } });
    expect(d).toEqual(elements[5]);
    expect(l).toEqual(elements[6]);
    const pre = (name: string, i: number, kind: string) => `Element "${name}" (elements[${i}], ${kind}) had missing or malformed geometry; loaded with Blockbench's defaults: `;
    expect(warnings).toEqual([
      pre('no_to', 0, 'cube') + 'to [2,2,2], default faces north east south west up down.',
      pre('bad_vecs', 1, 'cube') + 'from [0,0,0], to [1,2,1], default faces north east south west up down.',
      pre('face_no_uv', 2, 'cube') + 'default faces down, uv of north up.',
      pre('no_verts', 3, 'mesh') + 'vertices (4x4x4 box), faces (its six faces).',
      pre('verts_only', 4, 'mesh') + 'vertices b, faces dropped f, face vertices/uv g.',
    ]);
  });

  it('keeps every tool working on repaired elements', async () => {
    const { ModelDoc, renderModel, validateModel, applyOps, inspectModel, exportJava, exportBedrock } = await import('../src/index.js');
    const E = 'aaaaaaaa-0000-4000-8000-00000000000';
    const elements = [
      { uuid: E + '1', name: 'no_from', type: 'cube', to: [1, 1, 1], faces: {} },
      { uuid: E + '2', name: 'faces_null', type: 'cube', from: [0, 0, 0], to: [1, 1, 1], faces: null },
      { uuid: E + '3', name: 'face_no_uv', type: 'cube', from: [0, 0, 0], to: [4, 4, 4], faces: { north: { texture: 0 }, south: { uv: [0, 0, 4, 4], texture: 0 } } },
      { uuid: E + '4', name: 'no_verts', type: 'mesh', faces: {} },
      { uuid: E + '5', name: 'bad_face', type: 'mesh', vertices: { a: [0, 0, 0], b: [1, 0, 0], c: [0, 1, 0] }, faces: { f1: { vertices: ['a', 'b', 'zz'], uv: {} }, f2: { texture: 0 } } },
      { uuid: E + '6', name: 'good', type: 'cube', from: [4, 0, 0], to: [5, 1, 1], faces: {} },
    ];
    const tex = { uuid: E + '9', name: 't.png', width: 16, height: 16, source: '' };
    for (const format of ['free', 'bedrock', 'java_block']) {
      const els = format === 'java_block' ? elements.filter((e) => e.type !== 'mesh') : elements;
      const doc = ModelDoc.parse({ meta: { format_version: '5.0', model_format: format, box_uv: false }, elements: els, outliner: els.map((e) => e.uuid), textures: [tex] });
      expect(doc.parseWarnings.length, format).toBeGreaterThanOrEqual(4);
      // The mesh without vertices is Blockbench's default box, -2..2 around its origin.
      expect(doc.bounds()!.min, format).toEqual(format === 'java_block' ? [0, 0, 0] : [-2, 0, -2]);
      expect(inspectModel(doc, { detail: 'outline', limit: 300 }).outline).toContain('face_no_uv #');
      expect(inspectModel(doc, { detail: 'full', limit: 300 }).nodes).toHaveLength(els.length);
      expect(renderModel(doc, { views: ['iso'], size: 64 }).width).toBe(64);
      expect(Array.isArray(validateModel(doc, {}).issues)).toBe(true);
      if (format === 'java_block') exportJava(doc, { kind: 'block' });
      else exportBedrock(doc, {});
      const del = els.filter((e) => e.name !== 'good').map((e) => e.name);
      const res = applyOps(doc, [{ op: 'update', target: 'good', move: [1, 0, 0] }, { op: 'auto_uv', target: 'all', padding: 0, grow_texture: true }, { op: 'delete', target: del }], { validate: true });
      expect(res.doc.counts().cubes).toBe(1);
    }
  });

  it('fills defaults for minimal files', () => {
    const { model } = parseBbmodel({ meta: { format_version: '5.0', model_format: 'free' } });
    expect(model.elements).toEqual([]);
    expect(model.groups).toEqual([]);
    expect(model.outliner).toEqual([]);
    expect(model.textures).toEqual([]);
    expect(model.resolution).toEqual({ width: 16, height: 16 });
  });

  it('rejects invalid input with precise codes', () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as BbmcpError).code;
      }
      return 'no error';
    };
    expect(code(() => parseBbmodel('not json'))).toBe('PARSE_ERROR');
    expect(code(() => parseBbmodel('{"elements": []}'))).toBe('PARSE_ERROR');
    expect(code(() => parseBbmodel('<lz>abc'))).toBe('UNSUPPORTED');
    let deep: unknown = 1;
    for (let i = 0; i < 300; i++) deep = [deep];
    expect(code(() => parseBbmodel({ meta: { format_version: '5.0', model_format: 'free' }, x: deep }))).toBe('LIMIT_EXCEEDED');
    expect(code(() => parseBbmodel(fx('bedrock_creature.bbmodel'), { maxNodes: 5 }))).toBe('LIMIT_EXCEEDED');
    expect(code(() => parseBbmodel(fx('bedrock_creature.bbmodel'), { maxBytes: 100 }))).toBe('LIMIT_EXCEEDED');
  });

  it('accepts UTF-8 bytes with a BOM', () => {
    const bytes = new TextEncoder().encode('﻿' + fx('generic_mesh.bbmodel'));
    expect(parseBbmodel(bytes).model.name).toBe('statue');
  });
});

describe('parse repairs and limits (minor)', () => {
  const base = () => ({
    meta: { format_version: '5.0', model_format: 'free', box_uv: false },
    elements: [{ uuid: 'e1', type: 'cube', name: 'c', from: [0, 0, 0], to: [1, 1, 1] }],
    outliner: ['e1'],
    textures: [
      { uuid: 't1', name: 'a' },
      { uuid: 't1', name: 'b' },
      { uuid: 'e1', name: 'c' },
    ],
  });

  it('gives a fresh uuid to a texture repeating another texture or a node', () => {
    const { model, warnings } = parseBbmodel(base());
    const ids = model.textures.map((t) => t.uuid);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe('t1');
    expect(ids).not.toContain('e1');
    expect(warnings.filter((w) => w.includes('duplicate uuid')).length).toBe(2);
  });

  it('reports an object nested too deeply as LIMIT_EXCEEDED, not a RangeError', () => {
    const m: Record<string, unknown> = base();
    let cur: Record<string, unknown> = {};
    m.unknown_key = cur;
    for (let i = 0; i < 20000; i++) {
      const n: Record<string, unknown> = {};
      cur.a = n;
      cur = n;
    }
    try {
      parseBbmodel(m);
      expect.unreachable();
    } catch (e) {
      expect((e as BbmcpError).code).toBe('LIMIT_EXCEEDED');
    }
  });

  it('copies an object as JSON does: enumerable prototype fields that loop (a compiled Blockbench Group) are not data', () => {
    // Blockbench's Group.getSaveCopy returns a Group instance; Group.prototype.menu and .buttons are
    // enumerable (assigned, not declared), and the menu's actions refer back to it.
    class SavedGroup {}
    const menu: Record<string, unknown> = {};
    menu.structure = [{ menus: [menu] }];
    Object.assign(SavedGroup.prototype, { menu, buttons: [{ menu }] });
    const group = Object.assign(new SavedGroup(), { uuid: 'g1', name: 'bone', origin: [0, 0, 0], children: [] });
    const m = { ...base(), groups: [group], outliner: [{ uuid: 'g1', isOpen: false, children: ['e1'] }] };
    const { model } = parseBbmodel(m);
    expect(model.groups.map((g) => g.name)).toEqual(['bone']);
    expect(model.groups[0]).not.toHaveProperty('menu');
  });
});

describe('serializer fast path (perf)', () => {
  it('writes NaN/Infinity as 0 through the replacer and -0 as 0 natively', async () => {
    const { hasNonFinite, canonicalJson, serializeBbmodel } = await import('../src/bbmodel/serialize.js');
    const base = { meta: { format_version: '5.0', model_format: 'free', box_uv: false }, elements: [{ from: [-0, 1, 2] }] } as never;
    expect(hasNonFinite(base)).toBe(false);
    expect(canonicalJson(base)).toBe('{"meta":{"format_version":"5.0","model_format":"free","box_uv":false},"elements":[{"from":[0,1,2]}]}');
    const bad = { a: [1, { b: Number.NaN }], c: Infinity } as never;
    expect(hasNonFinite(bad)).toBe(true);
    expect(canonicalJson(bad)).toBe('{"a":[1,{"b":0}],"c":0}');
    expect(serializeBbmodel(bad, { indent: 0 })).toBe('{"a":[1,{"b":0}],"c":0}');
  });
});
