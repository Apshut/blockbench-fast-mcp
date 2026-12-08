import { describe, expect, it } from 'vitest';
import { exportBedrock, importBedrock } from '../../src/convert/index.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { catchError, fixture } from '../helpers.js';
import { addBox, allFaces, mini } from '../validate/util.js';
import { expectGolden, expectSameGeometry, goldenOf } from './util.js';

const creature = () => ModelDoc.parse(fixture('bedrock_creature.bbmodel'));
type Json = Record<string, any>;
const geo = (r: { json: unknown }): Json => (r.json as Json)['minecraft:geometry'][0];

describe('exportBedrock goldens', () => {
  it('creature (box UV, nested bones)', () => expectGolden('bedrock_creature', goldenOf(exportBedrock(creature(), {}))));
  it('creature with explicit identifier', () => {
    expect(geo(exportBedrock(creature(), { identifier: 'geometry.my_pet' })).description.identifier).toBe('geometry.my_pet');
    expect(geo(exportBedrock(creature(), { identifier: 'my_pet' })).description.identifier).toBe('geometry.my_pet');
  });
  it('java lantern (per-face UV, loose root elements, groups)', () => {
    expectGolden('bedrock_from_lantern', goldenOf(exportBedrock(ModelDoc.parse(fixture('java_block_lantern.bbmodel')), {})));
  });
  it('generic model with a mesh', () => {
    expectGolden('bedrock_from_generic_mesh', goldenOf(exportBedrock(ModelDoc.parse(fixture('generic_mesh.bbmodel')), {})));
  });
});

describe('exportBedrock details', () => {
  it('renames the reference together with a file that collides ignoring case', () => {
    const doc = mini({ format: 'bedrock', textures: 2 });
    doc.updateTexture(doc.model.textures[0]!.uuid, { name: 'Stone.png' });
    doc.updateTexture(doc.model.textures[1]!.uuid, { name: 'stone.png' });
    addBox(doc, 'c', [0, 0, 0], [4, 4, 4]);
    addBox(doc, 'd', [0, 0, 0], [2, 2, 2], { faces: allFaces(undefined, 1) });
    const out = exportBedrock(doc, {});
    expect(out.textures.map((t) => [t.fileName, t.ref])).toEqual([['Stone.png', 'textures/entity/Stone'], ['stone_2.png', 'textures/entity/stone_2']]);
    expect(out.lossy.map((l) => l.step)).toContain('texture_renamed');
  });
  it('prefixes "_" to texture files named like a Windows device, the reference follows (D-FIX-MINOR-DEVICE-NAMES)', () => {
    const doc = mini({ format: 'bedrock', textures: 2 });
    doc.updateTexture(doc.model.textures[0]!.uuid, { name: 'aux.png' });
    doc.updateTexture(doc.model.textures[1]!.uuid, { name: '_aux.png' });
    addBox(doc, 'c', [0, 0, 0], [4, 4, 4]);
    addBox(doc, 'd', [0, 0, 0], [2, 2, 2], { faces: allFaces(undefined, 1) });
    const out = exportBedrock(doc, {});
    expect(out.textures.map((t) => [t.fileName, t.ref])).toEqual([['_aux.png', 'textures/entity/_aux'], ['_aux_2.png', 'textures/entity/_aux_2']]);
    const renamed = out.lossy.find((l) => l.step === 'texture_renamed')!.detail;
    expect(renamed).toContain('written as _aux.png');
    expect(renamed).toContain('written as _aux_2.png');
  });
  function oneCube() {
    const doc = mini({ format: 'bedrock', size: 64 });
    const g = doc.addGroup({ name: 'bone', origin: [5, 2, 2], rotation: [10, 20, 30] });
    addBox(doc, 'c', [1, 2, 3], [4, 6, 9], { box_uv: true, uv_offset: [8, 4], rotation: [5, -15, 25], origin: [2, 3, 4], inflate: 0.5 }, g);
    return doc;
  }
  it('mirrors X: origin = -to.x, pivots negated, rotation [-x, -y, z]', () => {
    const bone = geo(exportBedrock(oneCube(), {})).bones[0];
    expect(bone.pivot).toEqual([-5, 2, 2]);
    expect(bone.rotation).toEqual([-10, -20, 30]);
    expect(bone.cubes[0]).toEqual({
      origin: [-4, 2, 3],
      size: [3, 4, 6],
      inflate: 0.5,
      pivot: [-2, 3, 4],
      rotation: [-5, 15, 25],
      uv: [8, 4],
    });
  });
  it('writes mirror only when the cube differs from the bone', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    const g = doc.addGroup({ name: 'plain', origin: [0, 0, 0] });
    addBox(doc, 'a', [0, 0, 0], [1, 1, 1], { box_uv: true, mirror_uv: true }, g);
    addBox(doc, 'b', [0, 0, 0], [1, 1, 1], { box_uv: true, mirror_uv: false }, g);
    const g2 = doc.addGroup({ name: 'mirrored', origin: [0, 0, 0], mirror_uv: true });
    addBox(doc, 'c', [0, 0, 0], [1, 1, 1], { box_uv: true, mirror_uv: true }, g2);
    addBox(doc, 'd', [0, 0, 0], [1, 1, 1], { box_uv: true, mirror_uv: false }, g2);
    const bones = geo(exportBedrock(doc, {})).bones;
    expect(bones[0].cubes.map((c: Json) => c.mirror)).toEqual([true, undefined]);
    expect(bones[1].mirror).toBe(true);
    expect(bones[1].cubes.map((c: Json) => c.mirror)).toEqual([undefined, false]);
  });
  it('per-face UV uses uv + uv_size with flipped corners for up/down, and picks the format version', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    const g = doc.addGroup({ name: 'bone', origin: [0, 0, 0] });
    addBox(doc, 'c', [0, 0, 0], [4, 4, 4], {
      box_uv: false,
      faces: { north: { uv: [1, 2, 5, 6], texture: 0 }, up: { uv: [10, 20, 14, 24], texture: 0 }, down: { uv: [0, 0, 4, 4], texture: null }, east: { uv: [0, 0, 4, 4] } },
    }, g);
    const out = exportBedrock(doc, {});
    expect(geo(out).bones[0].cubes[0].uv).toEqual({
      north: { uv: [1, 2], uv_size: [4, 4] },
      east: { uv: [0, 0], uv_size: [4, 4] },
      up: { uv: [14, 24], uv_size: [-4, -4] },
    });
    expect((out.json as Json).format_version).toBe('1.12.0');
    doc.updateNode(doc.resolve('c'), {});
    (doc.model.elements[0] as any).faces.north.rotation = 90;
    expect((exportBedrock(doc, {}).json as Json).format_version).toBe('1.21.0');
    delete (doc.model.elements[0] as any).faces.north.rotation;
    doc.updateNode(doc.resolve('bone'), { bedrock_binding: 'q.item_slot_to_bone_name(c.item_slot)' });
    const bound = exportBedrock(doc, {});
    expect((bound.json as Json).format_version).toBe('1.16.0');
    expect(geo(bound).bones[0].binding).toBe('q.item_slot_to_bone_name(c.item_slot)');
  });
  it('description: texture size, visible bounds (never below the project box)', () => {
    const d = geo(exportBedrock(creature(), {})).description;
    expect(d).toMatchObject({ identifier: 'geometry.creature', texture_width: 64, texture_height: 64, visible_bounds_width: 2, visible_bounds_height: 2.25 });
    expect(d.visible_bounds_offset).toEqual([0, 0.875, 0]);
    const empty = mini({ format: 'bedrock', size: 64 });
    expect(geo(exportBedrock(empty, {})).description.visible_bounds_width).toBeUndefined();
    expect(geo(exportBedrock(empty, {})).bones).toBeUndefined();
  });
  it('root elements land in bb_main, duplicate bone names are renamed, meshes dropped (reported)', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    addBox(doc, 'loose', [0, 0, 0], [2, 2, 2], { box_uv: true });
    doc.addGroup({ name: 'bb_main', origin: [0, 0, 0] });
    doc.addGroup({ name: 'Arm', origin: [0, 0, 0] });
    doc.addGroup({ name: 'arm', origin: [0, 0, 0] });
    doc.addMesh({ name: 'm', vertices: { a: [0, 0, 0], b: [1, 0, 0], c: [0, 1, 0] }, faces: { f: { uv: { a: [0, 0], b: [1, 0], c: [0, 1] }, vertices: ['a', 'b', 'c'] } } });
    const out = exportBedrock(doc, {});
    expect(geo(out).bones.map((b: Json) => b.name)).toEqual(['bb_main', 'bb_main_2', 'Arm', 'arm_2']);
    expect(geo(out).bones[0].cubes).toHaveLength(1);
    expect(out.lossy.map((l) => l.step).sort()).toEqual(['bone_renamed', 'cube_names_dropped', 'mesh_dropped']);
  });
  it('locators and null objects, stretch and display are reported', () => {
    const doc = ModelDoc.parse(fixture('generic_mesh.bbmodel'));
    (doc.model.elements.find((e) => e.name === 'base') as any).stretch = [1, 2, 1];
    doc.model.display = { gui: { scale: [1, 1, 1] } };
    const out = exportBedrock(doc, {});
    const steps = out.lossy.map((l) => l.step);
    expect(steps).toEqual(expect.arrayContaining(['mesh_dropped', 'stretch_dropped', 'display_dropped']));
    expect(geo(out).bones.find((b: Json) => b.name === 'top').locators).toEqual({ tip: [-0, 14, 0].map((v) => v + 0) });
  });
  it('exports the used texture with a textures/ path', () => {
    const out = exportBedrock(creature(), {});
    expect(out.textures.map((t) => [t.fileName, t.ref])).toEqual([['creature.png', 'textures/entity/creature']]);
  });
});

describe('importBedrock', () => {
  const file = {
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.pet', texture_width: 32, texture_height: 32, visible_bounds_width: 2, visible_bounds_height: 3, visible_bounds_offset: [0, 1, 0] },
        bones: [
          { name: 'head', parent: 'body', pivot: [0, 10, 0], rotation: [15, 25, 35], cubes: [{ origin: [-2, 8, -2], size: [4, 4, 4], uv: [0, 0], mirror: true }], locators: { tip: [1, 2, 3] } },
          { name: 'body', pivot: [0, 6, 0], mirror: true, cubes: [{ origin: [-3, 0, -2], size: [6, 6, 4], uv: [16, 16], inflate: 0.1, pivot: [-1, 2, 3], rotation: [0, 0, 45] }, { origin: [1, 1, 1], size: [2, 2, 2], uv: { north: { uv: [0, 0], uv_size: [2, 2] }, up: { uv: [4, 4], uv_size: [-2, -2], uv_rotation: 90 } } }] },
          { name: 'lost', parent: 'nowhere', pivot: [0, 0, 0] },
        ],
      },
      { description: { identifier: 'geometry.other', texture_width: 16, texture_height: 16 }, bones: [{ name: 'only', pivot: [0, 0, 0] }] },
    ],
  };
  it('reads description, bones (children listed before parents), cubes and locators', () => {
    const { doc, lossy } = importBedrock(file, { name: 'pet' });
    expect(doc.format).toBe('bedrock');
    expect(doc.resolution).toEqual({ width: 32, height: 32 });
    expect(doc.model['model_identifier']).toBe('pet');
    expect(doc.model['visible_box']).toEqual([2, 3, 1]);
    expect(doc.nodes().map((n) => n.path)).toEqual(['body', 'body/body[1]', 'body/body[2]', 'body/head', 'body/head/head', 'body/head/tip', 'lost']);
    const head = doc.getNode(doc.resolve('body/head')).data as any;
    expect(head.origin).toEqual([0, 10, 0]);
    expect(head.rotation).toEqual([-15, -25, 35]);
    const [first, second, skull] = ['body/body[1]', 'body/body[2]', 'body/head/head'].map((p) => doc.getNode(doc.resolve(p)).data as any);
    expect(first).toMatchObject({ from: [-3, 0, -2], to: [3, 6, 2], origin: [1, 2, 3], rotation: [-0, -0, 45].map((v) => v + 0), inflate: 0.1, box_uv: true, uv_offset: [16, 16], mirror_uv: true });
    expect(skull).toMatchObject({ from: [-2, 8, -2], to: [2, 12, 2], origin: [0, 10, 0], mirror_uv: true });
    expect(second).toMatchObject({ box_uv: false, from: [-3, 1, 1], to: [-1, 3, 3] });
    expect(second.faces.north.uv).toEqual([0, 0, 2, 2]);
    expect(second.faces.up).toMatchObject({ uv: [2, 2, 4, 4], rotation: 90 });
    expect(second.faces.south).toEqual({ uv: [0, 0, 0, 0], texture: null });
    expect((doc.getNode(doc.resolve('body/head/tip')).data as any).position).toEqual([-1, 2, 3]);
    expect(lossy.map((l) => l.step)).toEqual(['bone_parent_missing']);
  });
  it('a rotated cube without "pivot" turns around the center of its box, as in game (D-FIX-MINOR-BEDROCK-PIVOT)', () => {
    const one = {
      format_version: '1.12.0',
      'minecraft:geometry': [{ description: { identifier: 'geometry.t', texture_width: 64, texture_height: 64 }, bones: [{ name: 'body', pivot: [0, 24, 0], cubes: [{ origin: [1, 0, -2], size: [4, 4, 4], uv: [0, 0], rotation: [0, 0, 45] }] }] }],
    };
    const { doc } = importBedrock(one, { name: 't' });
    const c = doc.getNode(doc.resolve('body/body')).data as any;
    expect(c.from).toEqual([-5, 0, -2]);
    expect(c.origin).toEqual([-3, 2, 0]);
    // The export writes that center as the pivot (game x mirrored back).
    expect(geo(exportBedrock(doc, {})).bones[0].cubes[0]).toMatchObject({ origin: [1, 0, -2], pivot: [3, 2, 0], rotation: [0, 0, 45] });
  });
  it('selects a geometry by identifier (with or without prefix) or reports candidates', () => {
    expect(importBedrock(file, { name: 'x', identifier: 'geometry.other' }).doc.nodes().map((n) => n.name)).toEqual(['only']);
    expect(importBedrock(file, { name: 'x', identifier: 'other' }).doc.model['model_identifier']).toBe('other');
    const e = catchError(() => importBedrock(file, { name: 'x', identifier: 'geometry.pett' }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.candidates).toContain('geometry.pet');
  });
  it('reads the legacy geometry.* layout', () => {
    const legacy = { format_version: '1.8.0', 'geometry.old:geometry.base': { texturewidth: 128, textureheight: 64, bones: [{ name: 'b', pivot: [0, 0, 0], cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }] } };
    const { doc, lossy } = importBedrock(legacy, { name: 'x' });
    expect(doc.resolution).toEqual({ width: 128, height: 64 });
    expect(doc.counts().cubes).toBe(1);
    expect(lossy.map((l) => l.step)).toEqual(['inheritance_not_resolved']);
  });
  it('applies the supplied texture to textured faces', () => {
    const png = exportBedrock(creature(), {}).textures[0]!.png;
    const { doc } = importBedrock(file, { name: 'pet', texture: png });
    expect(doc.model.textures).toHaveLength(1);
    expect(doc.model.textures[0]).toMatchObject({ width: 64, height: 64, uv_width: 32, uv_height: 32 });
    expect((doc.getNode(doc.resolve('body/head/head')).data as any).faces.north.texture).toBe(0);
  });
  it('rejects malformed input with PARSE_ERROR', () => {
    expect(catchError(() => importBedrock(5, { name: 'x' })).code).toBe('PARSE_ERROR');
    expect(catchError(() => importBedrock({ foo: 1 }, { name: 'x' })).code).toBe('PARSE_ERROR');
    expect(catchError(() => importBedrock({ 'minecraft:geometry': [{ description: { identifier: 'g' }, bones: [{ pivot: [0, 0, 0] }] }] }, { name: 'x' })).code).toBe('PARSE_ERROR');
    expect(catchError(() => importBedrock({ 'minecraft:geometry': [{ description: { identifier: 'g' }, bones: [{ name: 'a', cubes: [{ origin: [0, 0], size: [1, 1, 1] }] }] }] }, { name: 'x' })).code).toBe('PARSE_ERROR');
  });
});

describe('Bedrock round trips', () => {
  it('creature: geometry, hierarchy and box UV survive export -> import -> export', () => {
    const doc = creature();
    const first = exportBedrock(doc, {});
    const back = importBedrock(first.json, { name: 'creature', texture: first.textures[0]!.png });
    expect(back.lossy).toEqual([]);
    expectSameGeometry(doc, back.doc);
    expect(back.doc.groups().map((g) => g.path)).toEqual(doc.groups().map((g) => g.path));
    const second = exportBedrock(back.doc, {});
    expect(second.json).toEqual(first.json);
    expect(second.textures[0]!.png).toEqual(first.textures[0]!.png);
  });
  it('per-face UV cubes round trip (Java model through Bedrock)', () => {
    const doc = ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
    const first = exportBedrock(doc, { identifier: 'lantern' });
    const back = importBedrock(first.json, { name: 'lantern', identifier: 'lantern' });
    // Java cubes carry rotations around the pivot; bedrock keeps them exactly
    expectSameGeometry(doc, back.doc);
    const faceUv = (d: ModelDoc, i: number, face: string) => (d.elements()[i]!.data as any).faces[face]?.uv;
    for (const [i, face] of [[0, 'north'], [0, 'up'], [1, 'down'], [2, 'south']] as const) {
      expect(faceUv(back.doc, i, face)).toEqual(faceUv(doc, i, face));
    }
    expect(exportBedrock(back.doc, { identifier: 'lantern' }).json).toEqual(first.json);
  });
  it('a box UV cube gets the Blockbench face layout on import, mirrored layouts swap east/west', () => {
    const f = { 'minecraft:geometry': [{ description: { identifier: 'geometry.b', texture_width: 64, texture_height: 64 }, bones: [{ name: 'b', pivot: [0, 0, 0], cubes: [{ origin: [0, 0, 0], size: [2, 3, 4], uv: [10, 20] }, { origin: [0, 0, 0], size: [2, 3, 4], uv: [10, 20], mirror: true }] }] }] };
    const { doc } = importBedrock(f, { name: 'x' });
    const [plain, mirrored] = doc.elements().map((n) => (n.data as any).faces);
    expect(plain.north.uv).toEqual([14, 24, 16, 27]);
    expect(plain.east.uv).toEqual([10, 24, 14, 27]);
    expect(plain.up.uv).toEqual([16, 24, 14, 20]);
    expect(mirrored.north.uv).toEqual([16, 24, 14, 27]);
    expect(mirrored.east.uv).toEqual([16 + 0, 24, 20, 27].map((v, i) => (i === 0 ? 20 : i === 2 ? 16 : v)));
  });
});
