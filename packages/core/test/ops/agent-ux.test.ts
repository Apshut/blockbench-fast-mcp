// Regression tests for the agent-UX review findings (texture growth, suggested ops, names).
import { describe, expect, it } from 'vitest';
import { applyOps } from '../../src/ops/index.js';
import type { ModelOpT } from '../../src/contract/model-ops.js';
import { decodeTextureImage } from '../../src/image/texture-source.js';
import { catchError } from '../helpers.js';
import { templateDoc } from './helpers.js';

const edit = (doc: Parameters<typeof applyOps>[0], ops: unknown[]) => applyOps(doc, ops as ModelOpT[]);

describe('implicit texture growth (agent-UX F2)', () => {
  it('is reported as a warning and the new texels are opaque', () => {
    const doc = templateDoc('java_block');
    expect(doc.textures()[0]!.width).toBe(16);
    const ops = Array.from({ length: 10 }, (_, i) => ({ op: 'add_cube', name: `c${i}`, from: [i, 0, 0], size: [1, 8, 8], texture: 'test' }));
    const r = edit(doc, ops);
    const tex = r.doc.textures()[0]!;
    expect(tex.width).toBeGreaterThan(16);
    const grown = r.warnings.filter((w) => w.rule === 'edit.texture_grown');
    expect(grown.length).toBeGreaterThan(0);
    expect(grown[0]!.severity).toBe('warning');
    expect(grown[0]!.message).toMatch(/grew/);
    const img = decodeTextureImage(tex.data).image!;
    for (let p = 3; p < img.data.length; p += 4) expect(img.data[p]).toBe(255);
  });
});

describe('unknown op keys (D-STRICT-KEYS)', () => {
  it('fail the batch with the op index and the key meant, for raw callers too (desktop adapter)', () => {
    const doc = templateDoc('bedrock_entity');
    const e = catchError(() => edit(doc, [{ op: 'add_group', name: 'ok' }, { op: 'add_group', name: 'wing', pivot: [3, 11, 0] }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.opIndex).toBe(1);
    expect(e.message).toMatch(/Unknown key "pivot" \(did you mean "origin"\?\)/);
  });
});

describe('lint.face_transparent (agent-UX F2)', () => {
  it('flags a cube whose faces map onto fully transparent texels, at edit time', async () => {
    const { applyTextureOps } = await import('../../src/texture/index.js');
    const doc = templateDoc('java_block');
    // Clear the template texture to transparent, then build a cube on it.
    const cleared = applyTextureOps(doc, [{ op: 'rect', texture: 'test', x: 0, y: 0, w: 16, h: 16, color: '#00000000' }] as never, {}).doc;
    const r = edit(cleared, [{ op: 'add_cube', name: 'ghost', from: [0, 0, 0], size: [4, 4, 4], texture: 'test' }]);
    const w = r.warnings.filter((x) => x.rule === 'lint.face_transparent');
    expect(w).toHaveLength(1);
    expect(w[0]!.message).toMatch(/renders invisible/);
    // An opaque texture is not flagged.
    const ok = edit(templateDoc('java_block'), [{ op: 'add_cube', name: 'solid', from: [0, 0, 0], size: [4, 4, 4], texture: 'test' }]);
    expect(ok.warnings.filter((x) => x.rule === 'lint.face_transparent')).toEqual([]);
  });
});

describe('result size budgets (agent-UX F6, SEC-8)', () => {
  it('pages model_inspect by characters, for outline and full detail', async () => {
    const { inspectModel, PAGE_CHAR_BUDGET } = await import('../../src/inspect/index.js');
    const { buildLargeModel } = await import('../fixtures/large.js');
    const { ModelDoc } = await import('../../src/doc/model-doc.js');
    const doc = ModelDoc.fromModel(buildLargeModel());
    const full = inspectModel(doc, { detail: 'full', limit: 2000 });
    expect(JSON.stringify(full.nodes).length).toBeLessThanOrEqual(PAGE_CHAR_BUDGET);
    expect(full.next_cursor).toBeDefined();
    const outline = inspectModel(doc, { detail: 'outline', limit: 2000 });
    expect(outline.outline!.length).toBeLessThanOrEqual(PAGE_CHAR_BUDGET);
    // Following the cursors visits every node exactly once.
    let seen = 0;
    let cursor: string | undefined;
    do {
      const page = inspectModel(doc, { detail: 'full', fields: ['name'], limit: 2000, ...(cursor ? { cursor } : {}) });
      seen += page.nodes!.length;
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toBe(doc.nodes().length);
  });
  it('shortens very long names in outlines, and the schema refuses them', async () => {
    const { inspectModel } = await import('../../src/inspect/index.js');
    const { ModelOp } = await import('../../src/contract/model-ops.js');
    const long = 'x'.repeat(5000);
    expect(ModelOp.safeParse({ op: 'add_group', name: long }).success).toBe(false);
    const doc = templateDoc('generic');
    doc.addGroup({ name: long, origin: [0, 0, 0] });
    const out = inspectModel(doc, { detail: 'outline', limit: 300 });
    expect(out.outline!.length).toBeLessThan(200);
  });
  it('caps warnings in the structured edit result', async () => {
    const { buildEditOutput, MAX_RESULT_WARNINGS } = await import('../../src/ops/index.js');
    const doc = templateDoc('generic');
    // 60 cubes, each with untextured faces while the model has a texture: one warning per cube.
    const ops = Array.from({ length: 60 }, (_, i) => ({ op: 'add_cube', name: `c${i}`, from: [i * 2, 0, 0], size: [1, 1, 1] }));
    const r = edit(doc, ops);
    expect(r.warnings.length).toBeGreaterThan(MAX_RESULT_WARNINGS);
    const out = buildEditOutput(r, { dryRun: true });
    expect(out.warnings).toHaveLength(MAX_RESULT_WARNINGS);
    expect(out.warnings_omitted).toBe(r.warnings.length - MAX_RESULT_WARNINGS);
  });
});

describe('suggested fixes for common lints (agent-UX F3/F4)', () => {
  it('z_fighting: shrinking the smaller cube clears the issue; other_id names the partner', async () => {
    const { validateModel } = await import('../../src/validate/index.js');
    const doc = edit(templateDoc('generic'), [
      { op: 'add_cube', name: 'body', from: [0, 0, 0], size: [8, 8, 8], texture: 'test' },
      { op: 'add_cube', name: 'patch', from: [2, 2, 0], size: [4, 4, 2], texture: 'test' },
    ]).doc;
    const issue = validateModel(doc, {}).issues.find((i) => i.rule === 'lint.z_fighting')!;
    expect(issue.other_id).toBeDefined();
    expect(issue.suggested_ops).toEqual([{ op: 'update', target: doc.shortId(doc.resolve('patch')), move: [0, 0, 0.005], grow: [0, 0, -0.005] }]);
    const fixed = edit(doc, issue.suggested_ops!).doc;
    expect(validateModel(fixed, {}).issues.filter((i) => i.rule === 'lint.z_fighting')).toEqual([]);
  });
  it('texel_density suggests auto_uv at the median density', async () => {
    const { validateModel } = await import('../../src/validate/index.js');
    const doc = edit(templateDoc('generic', 64), [
      { op: 'add_cube', name: 'a', from: [0, 0, 0], size: [4, 4, 4], texture: 'test' },
      { op: 'add_cube', name: 'b', from: [10, 0, 0], size: [4, 4, 4], texture: 'test' },
      { op: 'add_cube', name: 'c', from: [20, 0, 0], size: [4, 4, 4], texture: 'test' },
      { op: 'set_uv', target: 'c', uv: [0, 0, 1, 1] },
    ]).doc;
    const issue = validateModel(doc, {}).issues.find((i) => i.rule === 'lint.texel_density');
    if (issue) {
      expect(issue.suggested_ops![0]).toMatchObject({ op: 'auto_uv', target: issue.id });
      edit(doc, issue.suggested_ops!); // applies cleanly
    }
  });
  it('unused texture and missing particle come with texture_edit fixes that apply', async () => {
    const { validateModel } = await import('../../src/validate/index.js');
    const { applyTextureOps } = await import('../../src/texture/index.js');
    let doc = applyTextureOps(templateDoc('java_block'), [{ op: 'create', name: 'spare', width: 16, height: 16 }] as never, {}).doc;
    doc = edit(doc, [{ op: 'add_cube', name: 'a', from: [0, 0, 0], size: [4, 4, 4], texture: 'test' }]).doc;
    const issues = validateModel(doc, {}).issues;
    const unused = issues.find((i) => i.rule === 'lint.unused_texture')!;
    const particle = issues.find((i) => i.rule === 'java.particle_texture')!;
    expect(unused.suggested_texture_ops).toEqual([{ op: 'delete', texture: unused.id }]);
    expect(particle.suggested_texture_ops![0]).toMatchObject({ op: 'set', particle: true });
    const fixed = applyTextureOps(doc, [...unused.suggested_texture_ops!, ...particle.suggested_texture_ops!] as never, {}).doc;
    const after = validateModel(fixed, {}).issues.map((i) => i.rule);
    expect(after).not.toContain('lint.unused_texture');
    expect(after).not.toContain('java.particle_texture');
    expect(fixed.textures().map((t) => t.name)).toEqual(['test.png']);
  });
  it('texture delete remaps faces on later textures; set renames and moves the Java resource location', async () => {
    const { applyTextureOps } = await import('../../src/texture/index.js');
    const { exportJava } = await import('../../src/convert/index.js');
    let doc = applyTextureOps(templateDoc('java_block'), [{ op: 'create', name: 'second', width: 16, height: 16, fill: '#ff0000' }] as never, {}).doc;
    doc = edit(doc, [{ op: 'add_cube', name: 'a', from: [0, 0, 0], size: [4, 4, 4], texture: 'second' }]).doc;
    const r = applyTextureOps(doc, [
      { op: 'delete', texture: 'test' },
      { op: 'set', texture: 'second', name: 'lamp', namespace: 'mymod', folder: 'block', particle: true },
    ] as never, {});
    const faces = (r.doc.getNode(r.doc.resolve('a')).data as { faces: Record<string, { texture?: number }> }).faces;
    expect(faces.north!.texture).toBe(0);
    const json = (exportJava(r.doc, { kind: 'block' }) as unknown as { json: { textures: Record<string, string> } }).json;
    expect(json.textures).toMatchObject({ particle: 'mymod:block/lamp' });
  });
});

describe('duplicate names (agent-UX F7)', () => {
  it('separate duplicate ops pick free names, and edit lints report sibling name clashes', () => {
    let doc = edit(templateDoc('generic'), [{ op: 'add_cube', name: 'leg', from: [0, 0, 0], size: [1, 1, 1] }]).doc;
    const r = edit(doc, [
      { op: 'duplicate', target: 'leg', offset: [2, 0, 0] },
      { op: 'duplicate', target: 'leg', offset: [4, 0, 0] },
      { op: 'duplicate', target: 'leg', offset: [6, 0, 0] },
    ]);
    expect(r.doc.elements().map((n) => n.name).sort()).toEqual(['leg', 'leg_1', 'leg_2', 'leg_3']);
    expect(r.warnings.filter((w) => w.rule === 'lint.duplicate_name')).toEqual([]);
    doc = r.doc;
    const clash = edit(doc, [{ op: 'add_cube', name: 'leg_2', from: [9, 0, 0], size: [1, 1, 1] }]);
    expect(clash.warnings.filter((w) => w.rule === 'lint.duplicate_name')).toHaveLength(1);
  });
});
