// Regression tests for the minor audit defects of validate/ (D-FIX-MINOR-ZFIGHT-FIX, D-FIX-MINOR-BEDROCK-PIVOT).
import { describe, expect, it } from 'vitest';
import { validateModel } from '../../src/validate/index.js';
import { cube, run, templateDoc } from '../ops/helpers.js';
import { addBox, allFaces, assertValidOps, byRule, mini } from './util.js';
import type { ModelDoc } from '../../src/doc/model-doc.js';

const zfight = (doc: ModelDoc) => byRule(validateModel(doc, {}).issues, 'lint.z_fighting');
const faceUvs = (doc: ModelDoc, ref: string) => Object.fromEntries(Object.entries(cube(doc, ref).faces).map(([f, d]) => [f, d!.uv]));

describe('z_fighting suggested fix keeps the rest of the cube (D-FIX-MINOR-ZFIGHT-FIX)', () => {
  it('per-face cube: only the coplanar side moves', () => {
    const doc = run(templateDoc('generic'), [
      { op: 'add_cube', name: 'body', from: [0, 0, 0], size: [8, 8, 8], texture: 'test' },
      { op: 'add_cube', name: 'patch', from: [2, 2, 0], size: [4, 4, 2], texture: 'test' },
    ]).doc;
    const issue = zfight(doc)[0]!;
    assertValidOps([issue]);
    expect(issue.suggested_ops).toEqual([{ op: 'update', target: doc.shortId(doc.resolve('patch')), move: [0, 0, 0.005], grow: [0, 0, -0.005] }]);
    const fixed = run(doc, issue.suggested_ops!).doc;
    expect(cube(fixed, 'patch')).toMatchObject({ from: [2, 2, 0.01], to: [6, 6, 2] });
    expect(zfight(fixed)).toEqual([]);
  });

  // Pasting the ops of every issue into one batch is the documented workflow: they must add up.
  const pasteAll = (doc: ModelDoc) => run(doc, zfight(doc).flatMap((i) => i.suggested_ops ?? [])).doc;

  it('per-face cube coplanar with two cubes on two axes: the ops of both issues add up', () => {
    const doc = run(templateDoc('generic'), [
      { op: 'add_cube', name: 'b', from: [0, -4, -4], to: [8, 8, 8], texture: 'test' },
      { op: 'add_cube', name: 'c', from: [-4, 0, -4], to: [8, 8, 8], texture: 'test' },
      { op: 'add_cube', name: 'small', from: [0, 0, 0], to: [4, 4, 4], texture: 'test' },
    ]).doc;
    expect(zfight(doc).filter((i) => i.suggested_ops?.some((o) => o.target === doc.shortId(doc.resolve('small'))))).toHaveLength(2);
    const fixed = pasteAll(doc);
    expect(cube(fixed, 'small')).toMatchObject({ from: [0.01, 0.01, 0], to: [4, 4, 4] });
    expect(zfight(fixed)).toEqual([]);
  });

  it('box UV cube coplanar with two cubes on opposite sides: every issue deflates it, once', () => {
    const doc = run(templateDoc('bedrock_entity', 64), [
      { op: 'add_cube', name: 'b', parent: 'root', from: [0, -4, -4], to: [8, 8, 8], uv_offset: [0, 0], texture: 'test' },
      { op: 'add_cube', name: 'c', parent: 'root', from: [-4, -2, -2], to: [4, 6, 6], uv_offset: [0, 32], texture: 'test' },
      { op: 'add_cube', name: 'small', parent: 'root', from: [0, 0, 0], to: [4, 4, 4], uv_offset: [48, 0], texture: 'test' },
    ]).doc;
    const target = doc.shortId(doc.resolve('root/small'));
    const own = zfight(doc).flatMap((i) => i.suggested_ops ?? []).filter((o) => o.target === target);
    expect(own).toEqual([
      { op: 'update', target, set: { inflate: -0.01 } },
      { op: 'update', target, set: { inflate: -0.01 } },
    ]);
    const before = faceUvs(doc, 'root/small');
    const fixed = pasteAll(doc);
    expect(cube(fixed, 'root/small')).toMatchObject({ from: [0, 0, 0], to: [4, 4, 4], inflate: -0.01 });
    expect(faceUvs(fixed, 'root/small')).toEqual(before);
    expect(zfight(fixed)).toEqual([]);
  });

  it('box UV cube with one coplanar side: moved, so its floored size and UV layout stay', () => {
    const doc = run(templateDoc('bedrock_entity', 64), [
      { op: 'add_cube', name: 'body', parent: 'root', from: [-4, 0, -4], size: [8, 8, 8], uv_offset: [0, 0], texture: 'test' },
      { op: 'add_cube', name: 'plate', parent: 'root', from: [-2, 0, -2], size: [4, 4, 4], uv_offset: [32, 0], texture: 'test' },
    ]).doc;
    const before = faceUvs(doc, 'root/plate');
    const issue = zfight(doc)[0]!;
    assertValidOps([issue]);
    expect(issue.suggested_ops).toEqual([{ op: 'update', target: doc.shortId(doc.resolve('root/plate')), move: [0, 0.01, 0] }]);
    const fixed = run(doc, issue.suggested_ops!).doc;
    const plate = cube(fixed, 'root/plate');
    expect(plate.to.map((v, i) => v - plate.from[i]!).map((s) => Math.round(s * 1e6) / 1e6)).toEqual([4, 4, 4]);
    expect(faceUvs(fixed, 'root/plate')).toEqual(before);
    expect(zfight(fixed)).toEqual([]);
    expect(byRule(validateModel(fixed, {}).issues, 'bedrock.box_uv_size')).toEqual([]);
  });

  it('box UV cube with both sides of an axis coplanar: inflate, which box UV ignores', () => {
    const doc = run(templateDoc('bedrock_entity', 64), [
      { op: 'add_cube', name: 'body', parent: 'root', from: [-4, 0, -4], size: [8, 8, 8], uv_offset: [0, 0], texture: 'test' },
      { op: 'add_cube', name: 'plate', parent: 'root', from: [-2, 2, -4], size: [4, 4, 8], uv_offset: [32, 0], texture: 'test' },
    ]).doc;
    const before = faceUvs(doc, 'root/plate');
    const issue = zfight(doc)[0]!;
    expect(issue.suggested_ops).toEqual([{ op: 'update', target: doc.shortId(doc.resolve('root/plate')), set: { inflate: -0.01 } }]);
    const fixed = run(doc, issue.suggested_ops!).doc;
    expect(cube(fixed, 'root/plate')).toMatchObject({ from: [-2, 2, -4], to: [2, 6, 4], inflate: -0.01 });
    expect(faceUvs(fixed, 'root/plate')).toEqual(before);
    expect(zfight(fixed)).toEqual([]);
  });
});

describe('bedrock.pivot names what each side does (D-FIX-MINOR-BEDROCK-PIVOT)', () => {
  it('a rotated cube without origin: the preview uses [0, 0, 0], the export the box center', () => {
    const doc = mini({ format: 'bedrock', size: 64 });
    const g = doc.addGroup({ name: 'bone', origin: [0, 0, 0] });
    addBox(doc, 'r', [0, 0, 0], [4, 4, 4], { rotation: [0, 0, 10], box_uv: true, faces: allFaces() }, g);
    delete (doc.model.elements.find((e) => e.name === 'r') as { origin?: unknown }).origin;
    const msg = byRule(validateModel(doc, {}).issues, 'bedrock.pivot')[0]!.message;
    expect(msg).toContain('[0, 0, 0]');
    expect(msg).toContain('center');
    expect(msg).not.toContain('Bedrock would rotate it around [0, 0, 0]');
  });
});
