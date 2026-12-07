import { describe, expect, it } from 'vitest';
import { ModelDoc, createFromTemplate, decodeTextureImage, type BbCube } from '../src/index.js';
import { catchError } from './helpers.js';

describe('model_create templates', () => {
  it('java_block: one textured full block', () => {
    const d = createFromTemplate('java_block', { name: 'lantern' });
    expect(d.model.meta).toEqual({ format_version: '5.0', model_format: 'java_block', box_uv: false });
    expect(d.model.java_block_version).toBe('1.21.11');
    expect(d.counts()).toMatchObject({ cubes: 1, groups: 0, textures: 1 });
    const block = d.getNode(d.resolve('block')).data as BbCube;
    expect(block.from).toEqual([0, 0, 0]);
    expect(block.to).toEqual([16, 16, 16]);
    expect(block.faces.north).toEqual({ uv: [0, 0, 16, 16], texture: 0 });
    expect(d.bounds()).toEqual({ min: [0, 0, 0], max: [16, 16, 16] });
    const tex = d.textures()[0]!;
    expect(tex.name).toBe('lantern.png');
    expect(decodeTextureImage(tex.data).image?.width).toBe(16);
  });

  it('java_item, bedrock_entity, generic', () => {
    const item = createFromTemplate('java_item', { name: 'sword' });
    expect(item.format).toBe('java_block');
    expect(item.bounds()).toEqual({ min: [0, 0, 7.5], max: [16, 16, 8.5] });

    const mob = createFromTemplate('bedrock_entity', { name: 'fox', textureSize: [64, 32] });
    expect(mob.format).toBe('bedrock');
    expect(mob.boxUv).toBe(true);
    expect(mob.resolution).toEqual({ width: 64, height: 32 });
    expect(mob.model.model_identifier).toBe('fox');
    expect(mob.getNode(mob.resolve('root')).kind).toBe('group');

    const gen = createFromTemplate('generic', { name: 'thing', texture: false });
    expect(gen.format).toBe('free');
    expect(gen.counts()).toEqual({ groups: 0, cubes: 0, meshes: 0, other: 0, textures: 0 });
    expect(gen.resolution).toEqual({ width: 32, height: 32 });
  });

  it('round-trips through serialize/parse and rejects bad sizes', () => {
    for (const t of ['java_block', 'java_item', 'bedrock_entity', 'generic'] as const) {
      const d = createFromTemplate(t, { name: 'x' });
      const again = ModelDoc.parse(d.serialize());
      expect(again.revision()).toBe(d.revision());
      expect(again.parseWarnings).toEqual([]);
    }
    expect(catchError(() => createFromTemplate('generic', { name: 'x', textureSize: 0 })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => createFromTemplate('generic', { name: 'x', textureSize: [16, 5000] })).code).toBe('INVALID_ARGUMENT');
  });
});
