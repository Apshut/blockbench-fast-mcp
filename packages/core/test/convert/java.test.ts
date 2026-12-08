import { describe, expect, it } from 'vitest';
import { exportJava, importJava } from '../../src/convert/index.js';
import { matrixToEuler, pivotOfRotation } from '../../src/convert/shared.js';
import { eulerToMatrix } from '../../src/doc/math.js';
import { dataUrlToImage } from '../../src/image/dataurl.js';
import { createImage } from '../../src/image/image.js';
import { encodePng } from '../../src/image/png.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { catchError, fixture } from '../helpers.js';
import { addBox, allFaces, mini } from '../validate/util.js';
import { expectGolden, expectSameGeometry, goldenOf } from './util.js';

const lantern = () => ModelDoc.parse(fixture('java_block_lantern.bbmodel'));

type Out = { json: Record<string, any>; lossy: Array<{ step: string; detail: string }> };
const exp = (doc: ModelDoc, o: Partial<Parameters<typeof exportJava>[1]> = {}): Out =>
  exportJava(doc, { kind: 'block', ...o }) as unknown as Out;

describe('exportJava goldens', () => {
  it('lantern block', () => expectGolden('java_lantern_block', goldenOf(exportJava(lantern(), { kind: 'block' }))));
  it('lantern as item (block-only fields dropped, gui_light kept)', () => {
    const doc = lantern();
    doc.model['front_gui_light'] = true;
    doc.model['ambientocclusion'] = false;
    expectGolden('java_lantern_item', goldenOf(exportJava(doc, { kind: 'item' })));
  });
  it('legacy inline fixture', () => expectGolden('java_legacy_fence', goldenOf(exportJava(ModelDoc.parse(fixture('legacy_inline_4x.bbmodel')), { kind: 'block' }))));
  it('generic model reports dropped meshes, locators and group rotation', () => {
    expectGolden('java_generic_mesh', goldenOf(exportJava(ModelDoc.parse(fixture('generic_mesh.bbmodel')), { kind: 'block' })));
  });
});

describe('exportJava details', () => {
  it('writes variables, particle, links with namespace and folder', () => {
    const doc = lantern();
    doc.updateTexture(doc.model.textures[1]!.uuid, { namespace: 'mymod', folder: 'blocks/deco' });
    const { json, textures } = exportJava(doc, { kind: 'block' }) as unknown as { json: any; textures: any[] };
    expect(json.textures).toEqual({ particle: 'block/lantern', '0': 'block/lantern', '1': 'mymod:blocks/deco/chain' });
    expect(textures.map((t) => t.ref)).toEqual(['block/lantern', 'mymod:blocks/deco/chain']);
    expect(textures.map((t) => t.fileName)).toEqual(['lantern.png', 'chain.png']);
  });
  it('gives textures whose names differ only by case distinct file names', () => {
    const doc = mini({ format: 'java_block', textures: 2 });
    doc.updateTexture(doc.model.textures[0]!.uuid, { name: 'Stone.png' });
    doc.updateTexture(doc.model.textures[1]!.uuid, { name: 'stone.png' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    addBox(doc, 'd', [0, 0, 0], [8, 8, 8], { faces: allFaces(undefined, 1) });
    const { json, textures, lossy } = exportJava(doc, { kind: 'block' }) as unknown as { json: any; textures: any[]; lossy: any[] };
    expect(textures.map((t) => t.fileName)).toEqual(['Stone.png', 'stone_2.png']);
    expect(new Set(textures.map((t) => t.fileName.toLowerCase())).size).toBe(2);
    expect(json.textures).toEqual({ '0': 'Stone', '1': 'stone_2' });
    expect(textures.map((t) => t.ref)).toEqual(['Stone', 'stone_2']);
    expect(lossy.map((l) => l.step)).toContain('texture_renamed');
  });
  it('prefixes "_" to texture files named like a Windows device, the reference follows (D-FIX-MINOR-DEVICE-NAMES)', () => {
    const doc = mini({ format: 'java_block', textures: 3 });
    doc.updateTexture(doc.model.textures[0]!.uuid, { name: 'aux.png', folder: 'block', namespace: 'mymod' });
    doc.updateTexture(doc.model.textures[1]!.uuid, { name: 'COM0.png', particle: true });
    doc.updateTexture(doc.model.textures[2]!.uuid, { name: 'nul.v2.png' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    addBox(doc, 'd', [0, 0, 0], [8, 8, 8], { faces: allFaces(undefined, 2) });
    const { json, textures, lossy } = exportJava(doc, { kind: 'block' }) as unknown as { json: any; textures: any[]; lossy: any[] };
    expect(textures.map((t) => [t.fileName, t.ref])).toEqual([['_aux.png', 'mymod:block/_aux'], ['_COM0.png', '_COM0'], ['_nul.v2.png', '_nul.v2']]);
    expect(json.textures).toEqual({ '0': 'mymod:block/_aux', particle: '_COM0', '2': '_nul.v2' });
    const renamed = lossy.find((l) => l.step === 'texture_renamed')!.detail;
    for (const f of ['_aux.png', '_COM0.png', '_nul.v2.png']) expect(renamed).toContain(`written as ${f}`);
  });
  it('falls back to the bare name without folder and uses the index without id', () => {
    const doc = mini({ format: 'java_block' });
    doc.updateTexture(doc.model.textures[0]!.uuid, { id: '', name: 'my tex.png' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    const { json, textures } = exportJava(doc, { kind: 'block' }) as unknown as { json: any; textures: any[] };
    expect(json.textures).toEqual({ '0': 'my tex' });
    expect(textures[0].fileName).toBe('my_tex.png');
  });
  it('converts UVs to 0..16 and writes texture_size for non-16 projects', () => {
    const doc = mini({ format: 'java_block', size: 32 });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16], { faces: { north: { uv: [0, 0, 16, 8], texture: 0 } } });
    const { json } = exp(doc);
    expect(json.texture_size).toEqual([32, 32]);
    expect(json.elements[0].faces.north.uv).toEqual([0, 0, 8, 4]);
    expect(Object.keys(json.elements[0].faces)).toEqual(['north']);
  });
  it('omits faces with texture null and writes #missing for unassigned faces', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16], { faces: { north: { uv: [0, 0, 16, 16], texture: null }, south: { uv: [0, 0, 16, 16] }, up: { uv: [0, 0, 16, 16], texture: 0, tint: 1, rotation: 90, cullface: 'up' } } });
    const { json, lossy } = exp(doc);
    expect(json.elements[0].faces).toEqual({
      south: { uv: [0, 0, 16, 16], texture: '#missing' },
      up: { uv: [0, 0, 16, 16], rotation: 90, texture: '#0', cullface: 'up', tintindex: 1 },
    });
    expect(lossy.map((l) => l.step)).toContain('face_without_texture');
  });
  it('applies inflate, shade, light_emission and reports out-of-bounds cubes', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [0, 0, 0], [40, 16, 16], { inflate: 0.5, shade: false, light_emission: 7 });
    const { json, lossy } = exp(doc);
    expect(json.elements[0]).toMatchObject({ from: [-0.5, -0.5, -0.5], to: [40.5, 16.5, 16.5], shade: false, light_emission: 7 });
    expect(lossy.map((l) => l.step)).toContain('element_out_of_bounds');
  });
  it('keeps parent, display, credit, overrides and unknown root fields', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    doc.model['parent'] = 'minecraft:block/block';
    doc.model['credit'] = 'me';
    doc.model['overrides'] = [{ predicate: { custom_model_data: 1 }, model: 'item/x' }];
    doc.model.display = { gui: { rotation: [30, 225, 0] } };
    (doc.model['unhandled_root_fields'] as Record<string, unknown>)['render_type'] = 'cutout';
    const { json } = exp(doc);
    expect(json).toMatchObject({ parent: 'minecraft:block/block', credit: 'me', render_type: 'cutout', display: { gui: { rotation: [30, 225, 0] } } });
    expect(json.overrides).toHaveLength(1);
  });
  it('textures-only model keeps its particle texture', () => {
    const doc = mini({ format: 'java_block' });
    doc.updateTexture(doc.model.textures[0]!.uuid, { particle: true });
    doc.model['parent'] = 'block/cube_all';
    const { json, lossy } = exportJava(doc, { kind: 'block' }) as unknown as Out;
    expect(json.elements).toBeUndefined();
    expect(json.textures).toEqual({ particle: 'tex0' });
    expect(lossy).toEqual([]);
  });
  it('reports textures without pixels and still writes the JSON', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    delete doc.model.textures[0]!.source;
    const out = exportJava(doc, { kind: 'block' });
    expect(out.textures).toHaveLength(0);
    expect(out.lossy.map((l) => l.step)).toEqual(['texture_missing']);
  });
  it('reads external textures through readExternal', () => {
    const doc = ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
    const png = exportJava(doc, { kind: 'block' }).textures[0]!.png;
    for (const t of doc.model.textures) delete t.source;
    const out = exportJava(doc, { kind: 'block', textures: { readExternal: () => png } });
    expect(out.textures).toHaveLength(2);
    expect(out.lossy).toEqual([]);
  });
});

describe('rotation per version', () => {
  const rotated = (rot: [number, number, number]) => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [4, 4, 4], [12, 12, 12], { rotation: rot, origin: [8, 8, 8] });
    return doc;
  };
  it('one axis within range uses axis/angle on every version', () => {
    for (const v of ['1.20.1', '1.21.6', '1.21.11']) {
      expect(exp(rotated([0, 22.5, 0]), { javaVersion: v }).json.elements[0].rotation).toEqual({ angle: 22.5, axis: 'y', origin: [8, 8, 8] });
    }
  });
  it('multi-axis uses x/y/z from 1.21.11, one dominant axis (reported) before', () => {
    const modern = exp(rotated([10, 30, 0]));
    expect(modern.json.elements[0].rotation).toEqual({ x: 10, y: 30, z: 0, origin: [8, 8, 8] });
    expect(modern.lossy).toEqual([]);
    const old = exp(rotated([10, 30, 0]), { javaVersion: '1.20.1' });
    expect(old.json.elements[0].rotation).toEqual({ angle: 22.5, axis: 'y', origin: [8, 8, 8] });
    expect(old.lossy.map((l) => l.step).sort()).toEqual(['rotation_adjusted', 'rotation_multi_axis']);
  });
  it('angles beyond 45 need 1.21.11; older versions clamp and snap (reported)', () => {
    expect(exp(rotated([0, 60, 0])).json.elements[0].rotation).toEqual({ x: 0, y: 60, z: 0, origin: [8, 8, 8] });
    const mid = exp(rotated([0, 60, 0]), { javaVersion: '1.21.8' });
    expect(mid.json.elements[0].rotation.angle).toBe(45);
    expect(mid.lossy[0]!.step).toBe('rotation_adjusted');
    const odd = exp(rotated([0, 30, 0]), { javaVersion: '1.20.4' });
    expect(odd.json.elements[0].rotation.angle).toBe(22.5);
    expect(exp(rotated([0, 30, 0]), { javaVersion: '1.21.8' }).json.elements[0].rotation.angle).toBe(30);
  });
  it('uses the project java_block_version by default and rescale is kept', () => {
    const doc = rotated([0, 30, 0]);
    doc.model['java_block_version'] = '1.20.1';
    expect(exp(doc).json.elements[0].rotation.angle).toBe(22.5);
    const flat = mini({ format: 'java_block' });
    addBox(flat, 'c', [4, 4, 4], [12, 12, 12], { rescale: true });
    expect(exp(flat).json.elements[0].rotation).toEqual({ angle: 0, axis: 'y', origin: [8, 8, 8], rescale: true });
  });
});

describe('group rotation (bone-rig source formats are baked; java_block ignores it, fidelity F2)', () => {
  function rotatedGroup(cubeRot?: [number, number, number], format: 'free' | 'java_block' = 'free') {
    const doc = mini({ format });
    const g = doc.addGroup({ name: 'g', origin: [8, 0, 8], rotation: [0, 45, 0] });
    addBox(doc, 'c', [2, 0, 2], [6, 8, 6], cubeRot ? { rotation: cubeRot, origin: [4, 4, 4] } : {}, g);
    return doc;
  }
  it('a single rotated group is merged into the cube (pivot = group origin)', () => {
    const out = exp(rotatedGroup());
    expect(out.json.elements[0].rotation).toEqual({ angle: 45, axis: 'y', origin: [8, 0, 8] });
    expect(out.lossy.map((l) => l.step)).toEqual(['group_rotation_baked']);
  });
  it('baked export re-imports to the same world geometry', () => {
    const doc = rotatedGroup();
    expectSameGeometry(doc, importJava(exp(doc).json, { name: 'x' }).doc);
  });
  it('group + cube rotation on the same axis combine into one rotation', () => {
    const doc = rotatedGroup([0, 15, 0]);
    const out = exp(doc);
    expect(out.json.elements[0].rotation.y).toBeCloseTo(60, 3);
    expectSameGeometry(doc, importJava(out.json, { name: 'x' }).doc);
  });
  it('java_block: group rotation is ignored, as in Blockbench (no baking, reported)', () => {
    const doc = rotatedGroup(undefined, 'java_block');
    const out = exp(doc);
    expect(out.json.elements[0].rotation).toBeUndefined();
    expect(out.lossy.map((l) => l.step)).toEqual(['group_rotation_ignored']);
    // The world geometry (render, bounds) ignores the group rotation too.
    expect(doc.bounds()).toEqual({ min: [2, 0, 2], max: [6, 8, 6] });
  });
  it('a screw motion (rotations around different axes and pivots) is written as a moved, then rotated cube', () => {
    const doc = mini({ format: 'free' });
    const g = doc.addGroup({ name: 'g', origin: [0, 0, 0], rotation: [0, 0, 90] });
    addBox(doc, 'c', [2, 0, 2], [6, 8, 6], { rotation: [45, 0, 0], origin: [14, 3, 1] }, g);
    const out = exp(doc);
    expect(out.lossy.map((l) => l.step)).toEqual(['group_rotation_baked']);
    expect(out.lossy[0]!.detail).toMatch(/"g\/c" moved \[[^\]]+\] px along the rotation axis/);
    expectSameGeometry(doc, importJava(out.json, { name: 'x' }).doc);
  });
  it('a tilted ear on a tilted head (nested rotated groups) keeps its world geometry', () => {
    const doc = mini({ format: 'free' });
    const head = doc.addGroup({ name: 'head', origin: [8, 16, 6], rotation: [12, 0, 0] });
    const ear = doc.addGroup({ name: 'ear', origin: [11, 22, 6], rotation: [0, 0, -20] }, { parent: head });
    addBox(doc, 'lobe', [10, 22, 5], [13, 26, 7], { rotation: [0, 15, 0], origin: [11.5, 24, 6] }, ear);
    const out = exp(doc);
    expect(out.lossy.map((l) => l.step)).toEqual(['group_rotation_baked']);
    expect(out.lossy[0]!.detail).toMatch(/"head\/ear\/lobe" moved \[[^\]]+\] px along the rotation axis/);
    expectSameGeometry(doc, importJava(out.json, { name: 'x' }).doc);
  });
  it('group rotations that cancel out leave a moved, unrotated cube', () => {
    const doc = mini({ format: 'free' });
    const a = doc.addGroup({ name: 'a', origin: [0, 0, 0], rotation: [0, 0, 30] });
    const b = doc.addGroup({ name: 'b', origin: [6, 0, 0], rotation: [0, 0, -30] }, { parent: a });
    addBox(doc, 'c', [2, 0, 2], [6, 8, 6], {}, b);
    const out = exp(doc);
    expect(out.json.elements[0].rotation).toBeUndefined();
    expect(out.json.elements[0].from).not.toEqual([2, 0, 2]);
    expectSameGeometry(doc, importJava(out.json, { name: 'x' }).doc);
  });
});

describe('Euler / pivot helpers', () => {
  it('matrixToEuler inverts eulerToMatrix, also near gimbal lock', () => {
    for (const r of [[10, 20, 30], [-45, 80, 12], [0, 90, 0], [30, -90, 0], [170, 5, -160]] as Array<[number, number, number]>) {
      const m = eulerToMatrix(r);
      const back = eulerToMatrix(matrixToEuler(m));
      m.forEach((v, i) => expect(back[i]!).toBeCloseTo(v, 6));
    }
  });
  it('pivotOfRotation finds the point fixed by the map', () => {
    const m = eulerToMatrix([0, 0, 90]);
    const pivot: [number, number, number] = [3, 4, 5];
    const t: [number, number, number] = [pivot[0] - (m[0] * 3 + m[1] * 4 + m[2] * 5), pivot[1] - (m[3] * 3 + m[4] * 4 + m[5] * 5), pivot[2] - (m[6] * 3 + m[7] * 4 + m[8] * 5)];
    const p = pivotOfRotation(m, t, [0, 0, 9])!;
    expect(p[0]).toBeCloseTo(3, 6);
    expect(p[1]).toBeCloseTo(4, 6);
    expect(p[2]).toBeCloseTo(9, 6);
    expect(pivotOfRotation(m, [0, 0, 5], [0, 0, 0])).toBeNull();
  });
});

describe('importJava', () => {
  it('reports an unknown key or display nested thousands deep as LIMIT_EXCEEDED (D-FIX-MINOR-DEEP-OBJECT)', () => {
    const deep = (n: number) => {
      let v: unknown = 1;
      for (let i = 0; i < n; i++) v = { a: v };
      return v;
    };
    for (const extra of [{ zzz: deep(20_000) }, { display: deep(20_000) }]) {
      const e = catchError(() => importJava({ elements: [], ...extra }, { name: 'deep' }));
      expect(e.code).toBe('LIMIT_EXCEEDED');
    }
  });

  it('takes a texture file by its link before its variable name (D-FIX-MINOR-JAVA-TEXTURE-BUDGET)', () => {
    const red = encodePng(createImage(2, 2, [200, 0, 0, 255]));
    const blue = encodePng(createImage(2, 2, [0, 0, 200, 255]));
    // variable "a" links file "b"; variable "x" links file "a": files keyed by link, as headless passes them
    const json = { textures: { a: 'b', x: 'a' }, elements: [{ from: [0, 0, 0], to: [4, 4, 4], faces: { north: { texture: '#a', uv: [0, 0, 4, 4] }, south: { texture: '#x', uv: [0, 0, 4, 4] } } }] };
    const { doc } = importJava(json, { name: 'm', textures: { a: red, b: blue } });
    const pixel = (id: string) => Array.from(dataUrlToImage(doc.model.textures.find((t) => t.id === id)!.source!).data.slice(0, 4));
    expect(pixel('a')).toEqual([0, 0, 200, 255]);
    expect(pixel('x')).toEqual([200, 0, 0, 255]);
  });

  const basic = {
    textures: { '0': 'block/stone', particle: 'block/stone', alias: '#0' },
    elements: [
      { name: 'a', from: [0, 0, 0], to: [16, 8, 16], faces: { north: { texture: '#0' }, up: { uv: [0, 0, 8, 8], texture: '#alias', tintindex: 0, cullface: 'up', rotation: 90 } } },
      { from: [4, 8, 4], to: [12, 16, 12], rotation: { origin: [8, 8, 8], axis: 'y', angle: 45, rescale: true }, shade: false, faces: { down: { texture: '#missing', uv: [0, 0, 16, 16] } } },
      { from: [0, 0, 0], to: [4, 4, 4], rotation: { origin: [2, 2, 2], x: 10, y: 20, z: 30 }, faces: {} },
    ],
  };
  it('reads textures, aliases, particle, faces and rotation forms', () => {
    const { doc, lossy } = importJava(basic, { name: 'm' });
    expect(doc.format).toBe('java_block');
    expect(doc.name).toBe('m');
    const texs = doc.model.textures;
    expect(texs).toHaveLength(1);
    expect(texs[0]).toMatchObject({ id: '0', name: 'stone.png', folder: 'block', particle: true });
    expect(lossy.map((l) => l.step)).toEqual(['texture_missing']);
    const [a, b, c] = doc.elements().map((n) => n.data as any);
    expect(a.faces.north.texture).toBe(0);
    expect(a.faces.north.uv).toEqual([0, 8, 16, 16]);
    expect(a.faces.up).toMatchObject({ texture: 0, tint: 0, cullface: 'up', rotation: 90, uv: [0, 0, 8, 8] });
    expect(a.faces.south).toEqual({ uv: [0, 0, 0, 0], texture: null });
    expect(b.rotation).toEqual([0, 45, 0]);
    expect(b.rescale).toBe(true);
    expect(b.shade).toBe(false);
    expect(b.faces.down.texture).toBe(false);
    expect(c.rotation).toEqual([10, 20, 30]);
    expect(c.origin).toEqual([2, 2, 2]);
  });
  it('computes the vanilla default UV for faces without uv', () => {
    const { doc } = importJava({ elements: [{ from: [2, 4, 6], to: [10, 12, 14], faces: { north: {}, south: {}, east: {}, west: {}, up: {}, down: {} } }] }, { name: 'm' });
    const f = (doc.elements()[0]!.data as any).faces;
    expect(f.north.uv).toEqual([6, 4, 14, 12]);
    expect(f.south.uv).toEqual([2, 4, 10, 12]);
    expect(f.east.uv).toEqual([2, 4, 10, 12]);
    expect(f.west.uv).toEqual([6, 4, 14, 12]);
    expect(f.up.uv).toEqual([2, 6, 10, 14]);
    expect(f.down.uv).toEqual([2, 2, 10, 10]);
  });
  it('embeds supplied PNG bytes and scales UVs to texture_size', () => {
    const png = exportJava(lantern(), { kind: 'block' }).textures[0]!.png;
    const { doc, lossy } = importJava({ texture_size: [32, 32], textures: { '0': 'block/lantern' }, elements: [{ from: [0, 0, 0], to: [8, 8, 8], faces: { north: { uv: [0, 0, 16, 16], texture: '#0' } } }] }, { name: 'm', textures: { '0': png } });
    expect(lossy).toEqual([]);
    expect(doc.resolution).toEqual({ width: 32, height: 32 });
    expect(doc.model.textures[0]!.source).toMatch(/^data:image\/png;base64,/);
    expect(doc.model.textures[0]).toMatchObject({ width: 16, height: 16, uv_width: 32, uv_height: 32 });
    expect((doc.elements()[0]!.data as any).faces.north.uv).toEqual([0, 0, 32, 32]);
  });
  it('resolves a variable aliasing "particle" to the particle texture (D-FIX-MINOR-JAVA-PARTICLE-ALIAS)', () => {
    const json = {
      textures: { particle: 'block/stone', side: '#particle' },
      elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { north: { uv: [0, 0, 16, 16], texture: '#side' }, up: { texture: '#particle' } } }],
    };
    const { doc, lossy } = importJava(json, { name: 'm' });
    expect(doc.model.textures).toHaveLength(1);
    expect(doc.model.textures[0]).toMatchObject({ name: 'stone.png', folder: 'block', particle: true });
    const c = doc.elements()[0]!.data as any;
    expect(c.faces.north.texture).toBe(0);
    expect(c.faces.up.texture).toBe(0);
    expect(lossy.map((l) => l.step)).toEqual(['texture_missing']);
    const out = exp(doc);
    expect(Object.values(out.json['textures'])).toEqual(['block/stone']);
  });
  it('creates an empty texture for undefined variables (reported)', () => {
    const { doc, lossy } = importJava({ elements: [{ from: [0, 0, 0], to: [1, 1, 1], faces: { north: { uv: [0, 0, 1, 1], texture: '#nope' } } }] }, { name: 'm' });
    expect(doc.model.textures[0]!.id).toBe('nope');
    expect(lossy.map((l) => l.step)).toEqual(['texture_unresolved']);
  });
  it('keeps groups, display, parent (reported) and unknown root fields', () => {
    const { doc, lossy } = importJava(
      { parent: 'block/block', ambientocclusion: false, gui_light: 'front', display: { gui: { scale: [1, 1, 1] } }, render_type: 'cutout', elements: [{ from: [0, 0, 0], to: [1, 1, 1], faces: {} }, { from: [2, 2, 2], to: [3, 3, 3], faces: {} }], groups: [{ name: 'g', origin: [1, 2, 3], color: 3, children: [1] }] },
      { name: 'm' },
    );
    expect(doc.model['parent']).toBe('block/block');
    expect(doc.model['ambientocclusion']).toBe(false);
    expect(doc.model['front_gui_light']).toBe(true);
    expect(doc.model.display).toEqual({ gui: { scale: [1, 1, 1] } });
    expect(doc.model['unhandled_root_fields']).toEqual({ render_type: 'cutout' });
    expect(doc.roots().map((u) => doc.getNode(u).name)).toEqual(['cube', 'g']);
    expect(doc.resolve('g')).toBeTruthy();
    expect(doc.getNode(doc.resolve('g')).children).toHaveLength(1);
    expect(lossy.map((l) => l.step)).toEqual(['parent_not_resolved']);
  });
  it('generated item models are reported', () => {
    const { lossy } = importJava({ parent: 'item/generated', textures: { layer0: 'item/stick' } }, { name: 'm' });
    expect(lossy.map((l) => l.step)).toContain('generated_item_not_expanded');
  });
  it('rejects non-models and malformed fields with PARSE_ERROR', () => {
    expect(catchError(() => importJava([], { name: 'm' })).code).toBe('PARSE_ERROR');
    expect(catchError(() => importJava({ foo: 1 }, { name: 'm' })).code).toBe('PARSE_ERROR');
    expect(catchError(() => importJava({ elements: [{ from: [0, 0], to: [1, 1, 1] }] }, { name: 'm' })).code).toBe('PARSE_ERROR');
    expect(catchError(() => importJava({ elements: 5 }, { name: 'm' })).code).toBe('PARSE_ERROR');
    expect(catchError(() => importJava({ textures: { a: 5 } }, { name: 'm' })).code).toBe('PARSE_ERROR');
  });
});

describe('Java round trips', () => {
  it('lantern: export -> import -> export is stable and keeps geometry', () => {
    const doc = lantern();
    const first = exportJava(doc, { kind: 'block' });
    const back = importJava(first.json, { name: 'lantern', textures: Object.fromEntries(first.textures.map((t, i) => [String(i), t.png])) });
    expect(back.lossy).toEqual([]);
    expectSameGeometry(doc, back.doc);
    const second = exportJava(back.doc, { kind: 'block' });
    expect(second.json).toEqual(first.json);
    expect(second.textures.map((t) => t.png)).toEqual(first.textures.map((t) => t.png));
  });
  it('legacy fixture round trip keeps group nesting', () => {
    const doc = ModelDoc.parse(fixture('legacy_inline_4x.bbmodel'));
    const back = importJava(exportJava(doc, { kind: 'block' }).json, { name: 'x' }).doc;
    expectSameGeometry(doc, back);
    expect(back.nodes().map((n) => n.path)).toEqual(doc.nodes().map((n) => n.path));
  });
  it('multi-axis rotation survives on 1.21.11', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [4, 4, 4], [12, 12, 12], { rotation: [10, 60, 20], origin: [8, 8, 8] });
    expectSameGeometry(doc, importJava(exp(doc).json, { name: 'x' }).doc);
  });
});

describe('UV space follows the format, not a stale texture uv_width (fidelity F1)', () => {
  it('java_block scales face UVs by the project resolution', () => {
    const doc = mini({ format: 'java_block', size: 32 });
    const t = doc.textures()[0]!;
    doc.updateTexture(t.uuid, { width: 64, height: 64, uv_width: 64, uv_height: 64 });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    expect(doc.textures()[0]!.uvWidth).toBe(32);
    const out = exp(doc);
    expect(out.json.texture_size).toEqual([32, 32]);
    expect(out.json.elements[0].faces.north.uv).toEqual([0, 0, 8, 8]);
  });
  it('free format keeps the per-texture UV size', () => {
    const doc = mini({ format: 'free', size: 32 });
    const t = doc.textures()[0]!;
    doc.updateTexture(t.uuid, { uv_width: 64, uv_height: 64 });
    expect(doc.perTextureUvSize).toBe(true);
    expect(doc.textures()[0]!.uvWidth).toBe(64);
  });
});

describe('editor metadata like Blockbench (fidelity F4)', () => {
  it('untextured elements keep their marker color; textured ones do not', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'tex', [0, 0, 0], [4, 4, 4], { color: 3 });
    doc.addCube({ name: 'bare', from: [4, 0, 0], to: [8, 4, 4], color: 5, faces: { north: { uv: [0, 0, 4, 4] } } });
    const els = exp(doc).json.elements as Array<Record<string, unknown>>;
    expect(els[0]!['color']).toBeUndefined();
    expect(els[1]!['color']).toBe(5);
  });
});
