import { describe, expect, it } from 'vitest';
import { newUuid } from '../../src/bbmodel/uuid.js';
import { ModelValidateOutput } from '../../src/contract/tools.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { RULES, lintNodes, validateModel, javaRotationRules, mirrorName } from '../../src/validate/index.js';
import { catchError, fixture } from '../helpers.js';
import { buildLargeModel } from '../fixtures/large.js';
import { addBox, allFaces, assertValidOps, byRule, mini, rulesOf } from './util.js';

const v = (doc: ModelDoc, o: Parameters<typeof validateModel>[1] = {}) => validateModel(doc, o);

describe('RULES', () => {
  it('has unique, prefixed ids and descriptions', () => {
    const ids = RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of RULES) {
      expect(r.id).toMatch(/^(java|bedrock|lint)\.[a-z_]+$/);
      expect(r.sets.length).toBeGreaterThan(0);
      expect(r.description.length).toBeGreaterThan(10);
    }
    for (const required of ['java.element_bounds', 'java.rotation_angle', 'java.mesh_not_supported', 'lint.z_fighting', 'lint.zero_size', 'lint.unused_texture', 'lint.texel_density', 'lint.duplicate_name', 'lint.floating', 'lint.missing_symmetry']) {
      expect(ids).toContain(required);
    }
  });
});

describe('javaRotationRules', () => {
  it('follows the version history', () => {
    expect(javaRotationRules('1.20.1')).toMatchObject({ multiAxis: false, angleStep: 22.5, maxAngle: 45 });
    expect(javaRotationRules('1.21.5')).toMatchObject({ multiAxis: false, angleStep: 22.5 });
    expect(javaRotationRules('1.21.6')).toMatchObject({ multiAxis: false, angleStep: null, maxAngle: 45 });
    expect(javaRotationRules('1.21.10')).toMatchObject({ multiAxis: false, angleStep: null });
    expect(javaRotationRules('1.21.11')).toMatchObject({ multiAxis: true, maxAngle: null });
    expect(javaRotationRules('1.21.11-pre1').multiAxis).toBe(true);
    expect(javaRotationRules('26.1').multiAxis).toBe(true);
    expect(javaRotationRules('latest').multiAxis).toBe(true);
    expect(javaRotationRules('25w46a').multiAxis).toBe(true);
    expect(javaRotationRules('25w45a').multiAxis).toBe(false);
    expect(javaRotationRules('25w16a').angleStep).toBeNull();
    expect(javaRotationRules('25w15a').angleStep).toBe(22.5);
  });
  it('rejects garbage', () => {
    expect(catchError(() => javaRotationRules('banana')).code).toBe('INVALID_ARGUMENT');
  });
});

describe('Java rules', () => {
  it('java.element_bounds with a clamping fix', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'big', [-20, 0, 0], [40, 16, 16]);
    const out = v(doc);
    const issue = byRule(out.issues, 'java.element_bounds')[0]!;
    expect(issue.severity).toBe('error');
    expect(issue.path).toBe('big');
    expect(issue.suggested_ops).toEqual([{ op: 'update', target: issue.id, set: { from: [-16, 0, 0], to: [32, 16, 16] } }]);
    expect(out.ok).toBe(false);
    assertValidOps(out.issues);
  });
  it('java.element_bounds fix keeps the size of a cube lying fully outside (translates it)', async () => {
    const { applyOps } = await import('../../src/ops/index.js');
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'leg', [-20, 0, 0], [-18, 12, 2]);
    addBox(doc, 'top', [0, 30, 0], [4, 36, 4]);
    const issues = byRule(v(doc).issues, 'java.element_bounds');
    expect(issues.map((i) => i.suggested_ops)).toEqual([
      [{ op: 'update', target: issues[0]!.id, move: [4, 0, 0] }],
      [{ op: 'update', target: issues[1]!.id, move: [0, -4, 0] }],
    ]);
    const fixed = applyOps(doc, issues.flatMap((i) => i.suggested_ops!) as never).doc;
    expect(byRule(v(fixed).issues, 'java.element_bounds')).toEqual([]);
    const leg = fixed.elements().find((c) => c.name === 'leg')!.data as { from: number[]; to: number[] };
    expect([leg.from, leg.to]).toEqual([[-16, 0, 0], [-14, 12, 2]]);
    const top = fixed.elements().find((c) => c.name === 'top')!.data as { from: number[]; to: number[] };
    expect([top.from, top.to]).toEqual([[0, 26, 0], [4, 32, 4]]);
  });
  it('accounts for inflate in the bounds', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'edge', [0, 0, 0], [32, 16, 16], { inflate: 1 });
    expect(byRule(v(doc).issues, 'java.element_bounds')).toHaveLength(1);
  });
  it('rotation: multi-axis before 1.21.11, fine from 1.21.11', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'twist', [4, 4, 4], [12, 12, 12], { rotation: [22.5, 45, 0] });
    expect(byRule(v(doc, { javaVersion: '1.20.1' }).issues, 'java.rotation_axes')).toHaveLength(1);
    expect(rulesOf(v(doc, { javaVersion: '1.21.11' }).issues)).not.toContain('java.rotation_axes');
    expect(rulesOf(v(doc).issues)).not.toContain('java.rotation_axes');
  });
  it('rotation angle: step before 1.21.6, range before 1.21.11, snap suggestion', () => {
    const doc = mini({ format: 'java_block' });
    const id = addBox(doc, 'tilt', [4, 4, 4], [12, 12, 12], { rotation: [0, 30, 0] });
    const old = byRule(v(doc, { javaVersion: '1.20.1' }).issues, 'java.rotation_angle');
    expect(old).toHaveLength(1);
    expect(old[0]!.suggested_ops).toEqual([{ op: 'update', target: doc.shortId(id), set: { rotation: [0, 22.5, 0] } }]);
    expect(rulesOf(v(doc, { javaVersion: '1.21.6' }).issues)).not.toContain('java.rotation_angle');
    doc.updateNode(id, { rotation: [0, -60, 0] });
    const mid = byRule(v(doc, { javaVersion: '1.21.10' }).issues, 'java.rotation_angle');
    expect(mid[0]!.suggested_ops).toEqual([{ op: 'update', target: doc.shortId(id), set: { rotation: [0, -45, 0] } }]);
    expect(rulesOf(v(doc, { javaVersion: '1.21.11' }).issues)).not.toContain('java.rotation_angle');
    assertValidOps(mid);
  });
  it('uses the project java_block_version when no version is given', () => {
    const doc = mini({ format: 'java_block', extra: { java_block_version: '1.20.1' } });
    addBox(doc, 'tilt', [4, 4, 4], [12, 12, 12], { rotation: [0, 30, 0] });
    expect(rulesOf(v(doc).issues)).toContain('java.rotation_angle');
    expect(rulesOf(v(doc, { javaVersion: 'latest' }).issues)).not.toContain('java.rotation_angle');
    expect(rulesOf(lintNodes(doc, doc.elements().map((e) => e.uuid)))).toContain('java.rotation_angle');
  });
  it('meshes, other elements and group rotation', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    doc.addMesh({ name: 'm', vertices: { a: [0, 0, 0], b: [4, 0, 0], c: [0, 4, 0] }, faces: { f: { uv: { a: [0, 0], b: [4, 0], c: [0, 4] }, vertices: ['a', 'b', 'c'], texture: 0 } } });
    doc.addElement({ type: 'locator', name: 'loc', uuid: newUuid(), position: [0, 0, 0] } as never);
    doc.addGroup({ name: 'spin', rotation: [0, 0, 10] });
    const out = v(doc);
    expect(byRule(out.issues, 'java.mesh_not_supported')[0]!.severity).toBe('error');
    expect(byRule(out.issues, 'java.element_ignored')).toHaveLength(1);
    expect(byRule(out.issues, 'java.group_rotation')).toHaveLength(1);
  });
  it('texture references: dangling index, duplicate / invalid ids, particle', () => {
    const doc = mini({ format: 'java_block', textures: 2 });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16], { faces: allFaces([0, 0, 16, 16], 7) });
    doc.updateTexture(doc.model.textures[1]!.uuid, { id: '0' });
    const out = v(doc);
    expect(byRule(out.issues, 'java.texture_ref')[0]!.severity).toBe('error');
    expect(byRule(out.issues, 'java.texture_id')).toHaveLength(1);
    expect(byRule(out.issues, 'java.particle_texture')).toHaveLength(1);
    doc.updateTexture(doc.model.textures[0]!.uuid, { particle: true, id: 'a b' });
    const again = v(doc);
    expect(again.issues.filter((i) => i.rule === 'java.texture_id').length).toBe(1);
    expect(byRule(again.issues, 'java.particle_texture')).toHaveLength(0);
  });
  it('is not applied to bedrock or generic', () => {
    const doc = mini({ format: 'free' });
    addBox(doc, 'big', [-20, 0, 0], [40, 16, 16]);
    expect(rulesOf(v(doc).issues).filter((r) => r.startsWith('java.'))).toEqual([]);
  });
  it('auto picks java_item for flat models', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'item', [0, 0, 7.5], [16, 16, 8.5]);
    expect(v(doc).format).toBe('java_item');
    const block = mini({ format: 'java_block' });
    addBox(block, 'b', [0, 0, 0], [16, 16, 16]);
    expect(v(block).format).toBe('java_block');
  });
});

describe('Bedrock rules', () => {
  it('bone names must be unique case-insensitively', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    doc.addGroup({ name: 'Head' });
    const second = doc.addGroup({ name: 'head' });
    const out = v(doc);
    const issue = byRule(out.issues, 'bedrock.bone_name_unique')[0]!;
    expect(issue.severity).toBe('error');
    expect(issue.suggested_ops).toEqual([{ op: 'rename', target: doc.shortId(second), name: 'head_2' }]);
    assertValidOps(out.issues);
  });
  it('root elements get an add_group + reparent fix', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    const a = addBox(doc, 'a', [0, 0, 0], [4, 4, 4], { box_uv: true, uv_offset: [0, 0] });
    const issue = byRule(v(doc).issues, 'bedrock.root_elements')[0]!;
    expect(issue.suggested_ops).toEqual([
      { op: 'add_group', as: 'bb_main', name: 'bb_main', origin: [0, 0, 0] },
      { op: 'reparent', target: [doc.shortId(a)], parent: '$bb_main' },
    ]);
    assertValidOps([issue]);
  });
  it('box UV must fit the texture and match the cube size', () => {
    const doc = mini({ format: 'bedrock', size: 16 });
    const g = doc.addGroup({ name: 'bone', origin: [0, 0, 0] });
    const c = doc.addCube({ name: 'big', from: [0, 0, 0], to: [8, 8, 8], box_uv: true, uv_offset: [4, 4], faces: allFaces() }, { parent: g });
    const out = v(doc);
    expect(byRule(out.issues, 'bedrock.uv_bounds')[0]!.severity).toBe('error');
    const size = byRule(out.issues, 'bedrock.box_uv_size')[0]!;
    expect(size.suggested_ops).toEqual([{ op: 'set_uv', target: doc.shortId(c), uv_offset: [4, 4] }]);
    assertValidOps(out.issues);
  });
  it('box UV faces consistent with the layout pass', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    const g = doc.addGroup({ name: 'bone', origin: [0, 0, 0] });
    const u = 0, vv = 0, w = 4, h = 4, d = 4;
    const f = (a: number, b: number, c: number, e: number) => ({ uv: [a, b, c, e] as [number, number, number, number], texture: 0 });
    doc.addCube({ name: 'ok', from: [0, 0, 0], to: [w, h, d], box_uv: true, uv_offset: [u, vv], faces: {
      north: f(d, d, d + w, d + h), east: f(0, d, d, d + h), south: f(2 * d + w, d, 2 * d + 2 * w, d + h),
      west: f(d + w, d, 2 * d + w, d + h), up: f(d + w, d, d, 0), down: f(d + 2 * w, 0, d + w, d),
    } }, { parent: g });
    expect(rulesOf(v(doc).issues)).not.toContain('bedrock.box_uv_size');
    expect(rulesOf(v(doc).issues)).not.toContain('bedrock.uv_bounds');
  });
  it('texture size vs model size, rotated cube without pivot', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    doc.updateTexture(doc.model.textures[0]!.uuid, { width: 100, height: 64 });
    const g = doc.addGroup({ name: 'bone', origin: [0, 0, 0] });
    const c = doc.addCube({ name: 'r', from: [0, 0, 0], to: [4, 4, 4], rotation: [0, 0, 10], box_uv: true, faces: allFaces() }, { parent: g });
    delete (doc.model.elements.find((e) => e.name === 'r') as { origin?: unknown }).origin;
    const out = v(doc);
    expect(byRule(out.issues, 'bedrock.texture_size')[0]!.severity).toBe('warning');
    const piv = byRule(out.issues, 'bedrock.pivot')[0]!;
    expect(piv.suggested_ops).toEqual([{ op: 'set_pivot', target: doc.shortId(c), origin: 'center' }]);
    doc.updateTexture(doc.model.textures[0]!.uuid, { width: 128, height: 128 });
    expect(byRule(v(doc).issues, 'bedrock.texture_size')[0]!.severity).toBe('info');
    assertValidOps(out.issues);
  });
  it('meshes are reported', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    doc.addMesh({ name: 'm', vertices: { a: [0, 0, 0], b: [4, 0, 0], c: [0, 4, 0] }, faces: { f: { uv: { a: [0, 0], b: [4, 0], c: [0, 4] }, vertices: ['a', 'b', 'c'], texture: 0 } } });
    expect(rulesOf(v(doc).issues)).toContain('bedrock.mesh_not_supported');
  });
});

describe('quality lints', () => {
  it('lint.z_fighting: same-facing coplanar overlap only', () => {
    const doc = mini();
    addBox(doc, 'a', [0, 0, 0], [8, 8, 8]);
    addBox(doc, 'b', [4, 0, 0], [12, 8, 8]);
    const issue = byRule(v(doc).issues, 'lint.z_fighting')[0]!;
    expect(issue.message).toContain('north');
    expect(issue.message).toContain('"b"');
    const apart = mini();
    addBox(apart, 'a', [0, 0, 0], [8, 8, 8]);
    addBox(apart, 'b', [8, 0, 0], [16, 8, 8]); // touching side by side: opposite faces, no fight on x
    addBox(apart, 'c', [0, 8, 0], [8, 16, 8]);
    expect(rulesOf(v(apart).issues)).not.toContain('lint.z_fighting');
  });
  it('z_fighting ignores rotated cubes and hidden ones', () => {
    const doc = mini();
    addBox(doc, 'a', [0, 0, 0], [8, 8, 8]);
    addBox(doc, 'b', [0, 0, 0], [8, 8, 8], { rotation: [0, 0, 45] });
    addBox(doc, 'c', [0, 0, 0], [8, 8, 8], { visibility: false });
    expect(rulesOf(v(doc).issues)).not.toContain('lint.z_fighting');
  });
  it('lint.zero_size: line is a warning with a delete fix, plane is info', () => {
    const doc = mini();
    const line = addBox(doc, 'line', [0, 0, 0], [0, 0, 8]);
    addBox(doc, 'plane', [4, 0, 4], [12, 8, 4]);
    const out = v(doc);
    const zs = byRule(out.issues, 'lint.zero_size');
    expect(zs.find((i) => i.path === 'line')!.severity).toBe('warning');
    expect(zs.find((i) => i.path === 'line')!.suggested_ops).toEqual([{ op: 'delete', target: doc.shortId(line) }]);
    expect(zs.find((i) => i.path === 'plane')!.severity).toBe('info');
    assertValidOps(out.issues);
  });
  it('lint.uv_inverted, uv_degenerate, uv_out_of_bounds with fixes', () => {
    const doc = mini();
    const c = addBox(doc, 'c', [0, 0, 0], [8, 8, 8]);
    const faces = doc.getNode(c).data as unknown as { faces: Record<string, { uv: number[] }> };
    faces.faces.north!.uv = [8, 0, 0, 8]; // flipped
    faces.faces.east!.uv = [4, 4, 4, 8]; // no width
    faces.faces.up!.uv = [10, 10, 20, 14]; // right of the texture
    faces.faces.down!.uv = [-2, 0, 6, 8]; // left of it
    doc.touch();
    const out = v(doc);
    expect(byRule(out.issues, 'lint.uv_inverted')[0]!.message).toContain('north');
    const deg = byRule(out.issues, 'lint.uv_degenerate')[0]!;
    expect(deg.suggested_ops).toEqual([{ op: 'auto_uv', target: doc.shortId(c), mode: 'per_face' }]);
    const oob = byRule(out.issues, 'lint.uv_out_of_bounds')[0]!;
    expect(oob.suggested_ops).toEqual([
      { op: 'set_uv', target: doc.shortId(c), face: 'up', uv: [6, 10, 16, 14] },
      { op: 'set_uv', target: doc.shortId(c), face: 'down', uv: [0, 0, 8, 8] },
    ]);
    assertValidOps(out.issues);
  });
  it('uv_out_of_bounds without a fix when the rectangle is larger than the texture', () => {
    const doc = mini();
    const c = addBox(doc, 'c', [0, 0, 0], [8, 8, 8]);
    (doc.getNode(c).data as unknown as { faces: Record<string, { uv: number[] }> }).faces.north!.uv = [0, 0, 20, 8];
    doc.touch();
    const oob = byRule(v(doc).issues, 'lint.uv_out_of_bounds')[0]!;
    expect(oob.suggested_ops).toBeUndefined();
  });
  it('lint.face_without_texture only in textured models, with an assign_texture fix', () => {
    const doc = mini({ textures: 2 });
    const c = addBox(doc, 'c', [0, 0, 0], [8, 8, 8]);
    const data = doc.getNode(c).data as unknown as { faces: Record<string, { texture?: number | null }> };
    delete data.faces.up!.texture;
    data.faces.down!.texture = null; // explicitly none: fine
    doc.touch();
    const out = v(doc);
    const issue = byRule(out.issues, 'lint.face_without_texture')[0]!;
    expect(issue.message).toContain('up');
    expect(issue.message).not.toContain('down');
    expect(issue.suggested_ops).toEqual([{ op: 'assign_texture', target: doc.shortId(c), texture: doc.shortId(doc.model.textures[0]!.uuid), faces: ['up'] }]);
    assertValidOps(out.issues);
    const bare = mini({ textures: 0 });
    addBox(bare, 'c', [0, 0, 0], [8, 8, 8], { faces: allFaces([0, 0, 8, 8], undefined) });
    expect(rulesOf(v(bare).issues)).not.toContain('lint.face_without_texture');
  });
  it('lint.unused_texture names the texture and has no suggestion', () => {
    const doc = mini({ textures: 2 });
    addBox(doc, 'c', [0, 0, 0], [8, 8, 8]);
    const issues = byRule(v(doc).issues, 'lint.unused_texture');
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toContain('tex1');
    expect(issues[0]!.path).toBeUndefined();
    expect(issues[0]!.id).toBe(doc.shortId(doc.model.textures[1]!.uuid));
    expect(issues[0]!.suggested_ops).toBeUndefined();
  });
  it('lint.texel_density flags outliers against the median', () => {
    const doc = mini({ size: 64 });
    for (let i = 0; i < 4; i++) addBox(doc, `n${i}`, [i * 10, 0, 0], [i * 10 + 8, 8, 8], { faces: allFaces([0, 0, 8, 8]) });
    addBox(doc, 'blurry', [60, 0, 0], [68, 8, 8], { faces: allFaces([0, 0, 2, 2]) });
    const out = v(doc);
    const dens = byRule(out.issues, 'lint.texel_density');
    expect(dens).toHaveLength(1);
    expect(dens[0]!.path).toBe('blurry');
    expect(dens[0]!.severity).toBe('warning');
  });
  it('lint.duplicate_name suggests rename', () => {
    const doc = mini();
    addBox(doc, 'cube', [0, 0, 0], [4, 4, 4]);
    const second = addBox(doc, 'cube', [4, 0, 0], [8, 4, 4]);
    const out = v(doc);
    const issue = byRule(out.issues, 'lint.duplicate_name')[0]!;
    expect(issue.path).toBe('cube[2]');
    expect(issue.suggested_ops).toEqual([{ op: 'rename', target: doc.shortId(second), name: 'cube_2' }]);
    assertValidOps(out.issues);
  });
  it('lint.floating needs 3+ elements and reports the detached cluster', () => {
    const two = mini();
    addBox(two, 'a', [0, 0, 0], [4, 4, 4]);
    addBox(two, 'b', [40, 0, 0], [44, 4, 4]);
    expect(rulesOf(v(two).issues)).not.toContain('lint.floating');
    const doc = mini();
    addBox(doc, 'a', [0, 0, 0], [4, 4, 4]);
    addBox(doc, 'b', [4, 0, 0], [8, 4, 4]);
    addBox(doc, 'far', [40, 0, 0], [44, 4, 4]);
    const issue = byRule(v(doc).issues, 'lint.floating')[0]!;
    expect(issue.path).toBe('far');
  });
  it('lint.missing_symmetry: missing counterpart (with mirror fix) and non-mirrored pair', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'body', [4, 0, 4], [12, 8, 12]);
    const arm = addBox(doc, 'arm_l', [12, 0, 6], [14, 6, 10]);
    const out = v(doc);
    const issue = byRule(out.issues, 'lint.missing_symmetry')[0]!;
    expect(issue.path).toBe('arm_l');
    expect(issue.suggested_ops).toEqual([{ op: 'mirror', target: doc.shortId(arm), axis: 'x', plane: 8, rename: true }]);
    assertValidOps(out.issues);
    addBox(doc, 'arm_r', [2, 0, 6], [4, 6, 10]);
    expect(rulesOf(v(doc).issues)).not.toContain('lint.missing_symmetry');
    doc.updateNode(doc.resolve('arm_r'), { from: [2, 0, 6], to: [4, 9, 10] });
    expect(rulesOf(v(doc).issues)).toContain('lint.missing_symmetry');
  });
  it('mirrorName swaps sides keeping case', () => {
    expect(mirrorName('arm_l')).toBe('arm_r');
    expect(mirrorName('Left_Leg')).toBe('Right_Leg');
    expect(mirrorName('LEG_R')).toBe('LEG_L');
    expect(mirrorName('right-wing')).toBe('left-wing');
    expect(mirrorName('body')).toBeNull();
    expect(mirrorName('lamp')).toBeNull();
  });
});

describe('options', () => {
  function messy() {
    const doc = mini({ format: 'java_block', textures: 2 });
    addBox(doc, 'big', [-20, 0, 0], [40, 16, 16]);
    addBox(doc, 'dup', [0, 0, 0], [0, 0, 4]);
    addBox(doc, 'dup', [0, 0, 0], [0, 0, 4]);
    return doc;
  }
  it('sorts by severity, counts, ok and truncation', () => {
    const doc = messy();
    const out = v(doc);
    const order = out.issues.map((i) => i.severity);
    expect(order).toEqual([...order].sort((a, b) => ['error', 'warning', 'info'].indexOf(a) - ['error', 'warning', 'info'].indexOf(b)));
    expect(out.counts.error + out.counts.warning + out.counts.info).toBe(out.issues.length);
    const cut = v(doc, { limit: 1 });
    expect(cut.issues).toHaveLength(1);
    expect(cut.truncated).toBe(true);
    expect(cut.counts).toEqual(out.counts);
    expect(v(doc, { limit: 500 }).truncated).toBeUndefined();
  });
  it('minSeverity filters', () => {
    const out = v(messy(), { minSeverity: 'error' });
    expect(out.issues.every((i) => i.severity === 'error')).toBe(true);
    expect(out.counts.warning + out.counts.info).toBe(0);
  });
  it('rules filter and unknown rule id', () => {
    const out = v(messy(), { rules: ['lint.duplicate_name'] });
    expect(new Set(rulesOf(out.issues))).toEqual(new Set(['lint.duplicate_name']));
    const e = catchError(() => v(messy(), { rules: ['lint.z_fightin'] }));
    expect(e.code).toBe('INVALID_ARGUMENT');
    expect(e.candidates).toContain('lint.z_fighting');
  });
  it('scope limits issues to subtrees', () => {
    const doc = mini({ format: 'java_block' });
    const g = doc.addGroup({ name: 'g' });
    addBox(doc, 'in', [-20, 0, 0], [4, 4, 4], {}, g);
    addBox(doc, 'out', [-20, 0, 0], [4, 4, 4]);
    const out = v(doc, { scope: [g] });
    expect(byRule(out.issues, 'java.element_bounds').map((i) => i.path)).toEqual(['g/in']);
  });
  it('rejects bad limit and bad version', () => {
    const doc = mini();
    expect(catchError(() => v(doc, { limit: 0 })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => v(doc, { format: 'java_block', javaVersion: 'x' })).code).toBe('INVALID_ARGUMENT');
  });
  it('forced format overrides auto', () => {
    const doc = mini({ format: 'free' });
    addBox(doc, 'big', [-20, 0, 0], [40, 16, 16]);
    expect(rulesOf(v(doc, { format: 'java_block' }).issues)).toContain('java.element_bounds');
  });
});

describe('fixtures', () => {
  it('java lantern has no errors', () => {
    const out = v(ModelDoc.parse(fixture('java_block_lantern.bbmodel')));
    expect(out.format).toBe('java_block');
    expect(out.issues.filter((i) => i.severity === 'error')).toEqual([]);
    assertValidOps(out.issues);
  });
  it('bedrock creature validates; every suggested op is schema-valid', () => {
    const out = v(ModelDoc.parse(fixture('bedrock_creature.bbmodel')));
    expect(out.format).toBe('bedrock_entity');
    expect(out.issues.filter((i) => i.severity === 'error')).toEqual([]);
    assertValidOps(out.issues);
  });
  it('generic mesh model validates', () => {
    const out = v(ModelDoc.parse(fixture('generic_mesh.bbmodel')));
    expect(out.format).toBe('generic');
    assertValidOps(out.issues);
  });
});

describe('contract', () => {
  it('results parse with the model_validate output schema', () => {
    for (const name of ['java_block_lantern', 'bedrock_creature', 'generic_mesh', 'legacy_inline_4x']) {
      const doc = ModelDoc.parse(fixture(name + '.bbmodel'));
      const out = ModelValidateOutput.parse({ file: name, ...v(doc) });
      expect(out.revision).toBe(doc.revision());
    }
  });
});

describe('lintNodes', () => {
  it('returns only warnings and errors, for the given nodes', () => {
    const doc = mini({ format: 'java_block' });
    const a = addBox(doc, 'a', [-20, 0, 0], [4, 4, 4]);
    const flat = addBox(doc, 'flat', [0, 10, 10], [4, 10, 14]);
    const other = addBox(doc, 'other', [-30, 20, 20], [-10, 24, 24]);
    const issues = lintNodes(doc, [a, flat]);
    expect(issues.every((i) => i.severity !== 'info')).toBe(true);
    expect(issues.map((i) => i.path)).toEqual(['a']);
    expect(lintNodes(doc, [other]).map((i) => i.path)).toEqual(['other']);
    expect(lintNodes(doc, [])).toEqual([]);
  });
  it('z-fighting is found against untouched neighbours', () => {
    const doc = mini();
    addBox(doc, 'a', [0, 0, 0], [8, 8, 8]);
    const b = addBox(doc, 'b', [2, 0, 0], [6, 8, 8]);
    const issues = lintNodes(doc, [b]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.rule).toBe('lint.z_fighting');
    expect(issues[0]!.path).toBe('b');
  });
  it('a group expands to its descendants', () => {
    const doc = mini({ format: 'java_block' });
    const g = doc.addGroup({ name: 'g' });
    addBox(doc, 'in', [-20, 0, 0], [4, 4, 4], {}, g);
    expect(lintNodes(doc, [g]).map((i) => i.path)).toEqual(['g/in']);
  });
});

describe('java.display_limits (fidelity F5)', () => {
  it('warns when a display translation leaves ±80 or a scale exceeds 4', () => {
    const doc = mini({ format: 'java_block' });
    addBox(doc, 'c', [0, 0, 0], [16, 16, 16]);
    doc.model['display'] = { gui: { rotation: [30, 225, 0], translation: [0, 90, 0], scale: [0.625, 0.625, 0.625] }, head: { scale: [5, 1, 1] }, ground: { translation: [0, 3, 0] } };
    const issues = byRule(v(doc).issues, 'java.display_limits');
    expect(issues.map((i) => i.message.slice(0, 20))).toEqual(['Display slot "gui": ', 'Display slot "head":']);
    expect(issues[0]!.severity).toBe('warning');
  });
});
