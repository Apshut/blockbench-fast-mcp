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
