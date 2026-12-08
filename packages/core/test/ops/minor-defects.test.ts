import { describe, expect, it } from 'vitest';
import type { BbCube } from '../../src/bbmodel/types.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { ModelOp } from '../../src/contract/model-ops.js';
import { catchError } from '../helpers.js';
import { cube, emptyDoc, group, run } from './helpers.js';

const body = (format = 'free') =>
  run(emptyDoc(format), [
    { op: 'add_tree', nodes: [{ group: 'body', origin: [0, 0, 0], children: [{ cube: 'head', from: [0, 0, 0], size: [2, 2, 2] }] }] },
  ]).doc;

describe('update move with a group and its descendant', () => {
  it('moves the descendant once', () => {
    const r = run(body(), [{ op: 'update', target: ['body', 'body/head'], move: [0, 4, 0] }]);
    expect(cube(r.doc, 'head').from).toEqual([0, 4, 0]);
    expect(group(r.doc, 'body').origin).toEqual([0, 4, 0]);
  });
});

describe('set_pivot on a java_block group with a stored rotation', () => {
  it('does not displace the content', () => {
    const C = 'bbbbbbbb-0000-4000-8000-000000000002', G = 'aaaaaaaa-0000-4000-8000-000000000001';
    const doc = ModelDoc.fromModel({
      meta: { format_version: '5.0', model_format: 'java_block', box_uv: false },
      name: 'j',
      resolution: { width: 16, height: 16 },
      groups: [{ name: 'g', uuid: G, origin: [8, 8, 8], rotation: [0, 45, 0], children: [] }],
      elements: [{ name: 'c', type: 'cube', uuid: C, from: [0, 0, 0], to: [4, 4, 4], origin: [2, 2, 2], faces: {} }],
      outliner: [{ uuid: G, isOpen: true, children: [C] }],
      textures: [],
    });
    const r = run(doc, [{ op: 'set_pivot', target: 'g', origin: [0, 0, 0] }]);
    expect((r.doc.getNode(C).data as BbCube).from).toEqual([0, 0, 0]);
    expect(group(r.doc, 'g').origin).toEqual([0, 0, 0]);
  });
});

describe('duplicate / mirror of an armature', () => {
  const A = '11111111-0000-4000-8000-000000000001', B = '22222222-0000-4000-8000-000000000002';
  const armature = () =>
    ModelDoc.fromModel({
      meta: { format_version: '5.0', model_format: 'free', box_uv: false },
      name: 'arm',
      resolution: { width: 16, height: 16 },
      elements: [
        { name: 'rig', type: 'armature', uuid: A, origin: [4, 0, 0], rotation: [0, 0, 0] },
        { name: 'bone', type: 'armature_bone', uuid: B, origin: [4, 4, 0], rotation: [0, 0, 0] },
      ],
      groups: [],
      outliner: [{ uuid: A, isOpen: true, children: [B] }],
      textures: [],
    });
  it('duplicate copies the children', () => {
    const r = run(armature(), [{ op: 'duplicate', target: 'rig', offset: [0, 0, 8], as: 'c' }]);
    const copy = r.labels.c!;
    const kids = r.doc.children(copy);
    expect(kids).toHaveLength(1);
    expect(r.doc.getNode(kids[0]!).data.origin).toEqual([4, 4, 8]);
    expect(r.doc.getNode(B).data.origin).toEqual([4, 4, 0]);
  });
  it('mirror copies the children', () => {
    const r = run(armature(), [{ op: 'mirror', target: 'rig', as: 'm' }]);
    expect(r.doc.children(r.labels.m!)).toHaveLength(1);
  });
});

describe('duplicate name', () => {
  it('refuses an empty name', () => {
    expect(ModelOp.safeParse({ op: 'duplicate', target: 'a', name: '' }).success).toBe(false);
    expect(ModelOp.safeParse({ op: 'duplicate', target: 'a', name: 'x{i}' }).success).toBe(true);
  });
});

describe('java group rotation refusal', () => {
  it('names the op that rotated the group', () => {
    const doc = run(emptyDoc('java_block'), [{ op: 'add_tree', nodes: [{ group: 'spoke', children: [{ cube: 'bar', from: [7, 7, 0], size: [2, 2, 6] }] }] }]).doc;
    const e = catchError(() =>
      run(doc, [
        { op: 'add_cube', name: 'a', from: [0, 0, 0], size: [1, 1, 1] },
        { op: 'duplicate', target: 'spoke', rotate_step: [0, 22.5, 0], pivot: [8, 8, 8] },
        { op: 'add_cube', name: 'c', from: [0, 0, 0], size: [1, 1, 1] },
      ]),
    );
    expect(e.opIndex).toBe(1);
  });
});

describe('label of a deleted node', () => {
  it('says which op deleted it', () => {
    const e = catchError(() =>
      run(emptyDoc(), [
        { op: 'add_cube', as: 'a', from: [0, 0, 0], size: [1, 1, 1] },
        { op: 'delete', target: '$a' },
        { op: 'update', target: '$a', move: [1, 0, 0] },
      ]),
    );
    expect(e.message).toContain('deleted by op 1');
    expect(e.opIndex).toBe(2);
  });
});

describe('printed paths in model_edit (D-FIX-MINOR-PATHS)', () => {
  it('keeps a trailing space escaped with a backslash, and a top-level "leg[1]" is the first leg', () => {
    const doc = run(emptyDoc(), [
      { op: 'add_cube', name: 'head', from: [0, 0, 0], size: [1, 1, 1] },
      { op: 'add_cube', name: 'head ', from: [2, 0, 0], size: [1, 1, 1] },
      { op: 'add_cube', name: 'leg', from: [4, 0, 0], size: [1, 1, 1] },
      { op: 'add_cube', name: 'leg', from: [6, 0, 0], size: [1, 1, 1] },
      { op: 'add_cube', name: 'leg[1]', from: [8, 0, 0], size: [1, 1, 1] },
    ]).doc;
    const spaced = doc.order().find((u) => doc.getNode(u).name === 'head ')!;
    expect(doc.pathOf(spaced)).toBe('head\\ ');
    const r = run(doc, [
      { op: 'rename', target: 'head\\ ', name: 'visor' },
      { op: 'delete', target: 'leg[1]' },
    ]);
    expect(r.doc.order().map((u) => r.doc.getNode(u).name)).toEqual(['head', 'visor', 'leg', 'leg[1]']);
    expect(cube(r.doc, 'leg').from).toEqual([6, 0, 0]);
  });
});
