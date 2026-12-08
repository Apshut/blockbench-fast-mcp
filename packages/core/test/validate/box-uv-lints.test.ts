import { describe, expect, it } from 'vitest';
import { applyOps } from '../../src/ops/index.js';
import type { ModelOpT } from '../../src/contract/model-ops.js';
import { validateModel } from '../../src/validate/index.js';
import { addBox, allFaces, assertValidOps, byRule, mini, rulesOf } from './util.js';

describe('box UV layout bounds use the floored size', () => {
  it('bedrock.uv_bounds: a 2.5x2x2.5 cube whose floored layout ends at u 64 passes', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    const g = doc.addGroup({ name: 'bone', origin: [0, 0, 0] });
    // Floored 2x2x2: u 56..64. The raw size would claim 56..66.
    doc.addCube({ name: 'frac', from: [0, 0, 0], to: [2.5, 2, 2.5], box_uv: true, uv_offset: [56, 0], faces: allFaces() }, { parent: g });
    const out = validateModel(doc, {});
    expect(rulesOf(out.issues)).not.toContain('bedrock.uv_bounds');
    expect(out.ok).toBe(true);
  });
  it('bedrock.uv_bounds still fires when the floored layout leaves the texture', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    const g = doc.addGroup({ name: 'bone', origin: [0, 0, 0] });
    doc.addCube({ name: 'far', from: [0, 0, 0], to: [2.5, 2, 2.5], box_uv: true, uv_offset: [57, 0], faces: allFaces() }, { parent: g });
    expect(byRule(validateModel(doc, {}).issues, 'bedrock.uv_bounds')[0]!.message).toContain('57..65');
  });
});

describe('lint.uv_out_of_bounds on box UV cubes', () => {
  it('suggests a uv_offset shift that applyOps accepts and that clears the lint', () => {
    const doc = mini({ format: 'free', size: 32, extra: { meta: { format_version: '5.0', model_format: 'free', box_uv: true } } });
    const c = addBox(doc, 'boxy', [0, 0, 0], [4, 4, 4], { box_uv: true, uv_offset: [20, 0] });
    const out = validateModel(doc, {});
    const issue = byRule(out.issues, 'lint.uv_out_of_bounds')[0]!;
    expect(issue.suggested_ops).toEqual([{ op: 'set_uv', target: doc.shortId(c), uv_offset: [16, 0] }]);
    const ops = assertValidOps(out.issues) as ModelOpT[];
    const fixed = applyOps(doc, ops).doc;
    expect(rulesOf(validateModel(fixed, {}).issues)).not.toContain('lint.uv_out_of_bounds');
  });
  it('suggests nothing when no shift fits', () => {
    const doc = mini({ format: 'free', size: 16, extra: { meta: { format_version: '5.0', model_format: 'free', box_uv: true } } });
    addBox(doc, 'big', [0, 0, 0], [8, 8, 8], { box_uv: true, uv_offset: [0, 0] });
    const issue = byRule(validateModel(doc, {}).issues, 'lint.uv_out_of_bounds')[0]!;
    expect(issue.suggested_ops ?? []).toEqual([]);
    expect(issue.message).toContain('No uv_offset fits');
  });
});

describe('modded_entity box UV uses float sizes (box_uv_float_size)', () => {
  it('flags a fractional cube whose float layout leaves the texture, with a shift that fits', () => {
    const doc = mini({ format: 'free', size: 64, extra: { meta: { format_version: '5.0', model_format: 'modded_entity', box_uv: true } } });
    const c = addBox(doc, 'frac', [0, 0, 0], [2.5, 2, 2.5], { box_uv: true, uv_offset: [56, 0] });
    const out = validateModel(doc, {});
    const issue = byRule(out.issues, 'lint.uv_out_of_bounds')[0]!;
    // Float footprint 2*(2.5+2.5)=10 wide: u 56..66.
    expect(issue.message).toContain('56..66');
    expect(issue.suggested_ops).toEqual([{ op: 'set_uv', target: doc.shortId(c), uv_offset: [54, 0] }]);
  });
});
