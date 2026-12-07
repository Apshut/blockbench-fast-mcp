import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../../src/bbmodel/types.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { catchError, fixture } from '../helpers.js';
import { cube, emptyDoc, group, mesh, names, run, templateDoc } from './helpers.js';

// Stored coordinates are rounded to 1e-4, so compare world points at that precision.
const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 3));

function rig(): ModelDoc {
  return run(emptyDoc(), [
    {
      op: 'add_tree',
      nodes: [
        {
          group: 'body',
          origin: [0, 10, 0],
          children: [
            { cube: 'torso', from: [-2, 8, -1], size: [4, 4, 2] },
            { group: 'head', origin: [0, 12, 0], children: [{ cube: 'skull', from: [-1, 12, -1], size: [2, 2, 2] }] },
          ],
        },
      ],
    },
  ]).doc;
}

describe('update', () => {
  it('sets absolute values (size keeps from) then applies relative ones in order', () => {
    const r = run(rig(), [{ op: 'update', target: 'torso', set: { size: [6, 4, 2], inflate: 0.5, visibility: false }, move: [1, 0, 0], grow: [1, 0, 0], rotate_by: [0, 0, 10] }]);
    const t = cube(r.doc, 'torso');
    expect(t.from).toEqual([-2, 8, -1]);
    expect(t.to).toEqual([6, 12, 1]);
    expect(t).toMatchObject({ inflate: 0.5, visibility: false, rotation: [0, 0, 10] });
    expect(r.changes[0]!.summary).toMatch(/^update "torso" #[0-9a-f]{8}: set size,inflate,visibility; move 1,0,0; grow 1,0,0; rotate_by 0,0,10$/);
  });

  it('move on a group translates its whole subtree and pivot', () => {
    const r = run(rig(), [{ op: 'update', target: 'body', move: [0, 2, 0] }]);
    expect(group(r.doc, 'body').origin).toEqual([0, 12, 0]);
    expect(group(r.doc, 'head').origin).toEqual([0, 14, 0]);
    expect(cube(r.doc, 'skull')).toMatchObject({ from: [-1, 14, -1], to: [1, 16, 1], origin: [0, 15, 0] });
    expect(r.touched).toHaveLength(4);
  });

  it('rejects cube-only fields on groups, grow on groups, inverted results and empty updates', () => {
    const doc = rig();
    const bad = catchError(() => run(doc, [{ op: 'update', target: 'body', set: { from: [0, 0, 0] } }]));
    expect(bad.code).toBe('INVALID_OP');
    expect(bad.hint).toMatch(/Fields allowed on a group: name, origin/);
    expect(catchError(() => run(doc, [{ op: 'update', target: 'body', grow: 1 }])).message).toMatch(/grow only applies to cubes/);
    expect(catchError(() => run(doc, [{ op: 'update', target: 'skull', grow: -2 }])).message).toMatch(/"to" smaller than "from"/);
    expect(catchError(() => run(doc, [{ op: 'update', target: 'skull', set: { to: [1, 1, 1], size: [1, 1, 1] } }])).code).toBe('INVALID_OP');
    expect(catchError(() => run(doc, [{ op: 'update', target: 'skull' }])).message).toMatch(/at least one of/);
  });

  it('updates several targets and renames through set.name', () => {
    const r = run(rig(), [{ op: 'update', target: ['torso', 'skull'], set: { name: 'part', color: 4 } }]);
    expect(names(r.doc)).toEqual(['body', 'body/part', 'body/head', 'body/head/part']);
  });

  it('re-lays box UV faces after a resize', () => {
    const base = run(templateDoc('bedrock_entity'), [{ op: 'add_cube', from: [0, 0, 0], size: [2, 2, 2], uv_offset: [0, 0], texture: 'test' }]).doc;
    const r = run(base, [{ op: 'update', target: 'cube', set: { size: [4, 2, 2] } }]);
    expect(cube(r.doc, 'cube').faces.north!.uv).toEqual([2, 2, 6, 4]);
  });
});

describe('delete / reparent / rename', () => {
  it('deletes subtrees, tolerates already-deleted descendants and reports root paths', () => {
    const r = run(rig(), [{ op: 'delete', target: ['body/head', 'skull'] }]);
    expect(names(r.doc)).toEqual(['body', 'body/torso']);
    expect(r.removed).toEqual([{ uuid: expect.any(String), path: 'body/head' }]);
  });

  it('does not report nodes created and deleted in the same batch', () => {
    const r = run(rig(), [{ op: 'add_cube', as: 'tmp', from: [0, 0, 0], size: [1, 1, 1] }, { op: 'delete', target: '$tmp' }]);
    expect(r.removed).toEqual([]);
    expect(r.created).toEqual([]);
    expect(r.labels).toEqual({});
  });

  it('reparents without changing coordinates, at an index, and refuses cycles', () => {
    const r = run(rig(), [{ op: 'reparent', target: 'skull', parent: 'body', index: 0 }]);
    expect(names(r.doc)).toEqual(['body', 'body/skull', 'body/torso', 'body/head']);
    expect(cube(r.doc, 'skull').from).toEqual([-1, 12, -1]);
    const e = catchError(() => run(rig(), [{ op: 'reparent', target: 'body', parent: 'head' }]));
    expect(e.code).toBe('CYCLE');
    expect(e.opIndex).toBe(0);
    const root = run(rig(), [{ op: 'reparent', target: 'head', parent: null }]);
    expect(root.doc.roots().map((u) => root.doc.getNode(u).name)).toEqual(['body', 'head']);
  });

  it('renames one node', () => {
    const r = run(rig(), [{ op: 'rename', target: 'body/head', name: 'noggin' }]);
    expect(names(r.doc)).toContain('body/noggin/skull');
    expect(r.changes[0]!.summary).toMatch(/^rename "head" → "noggin" #/);
  });
});

describe('set_pivot', () => {
  it('sets an explicit or named pivot on an unrotated cube without moving it', () => {
    const r = run(rig(), [
      { op: 'set_pivot', target: 'torso', origin: 'bottom_center' },
      { op: 'set_pivot', target: 'skull', origin: [5, 5, 5] },
    ]);
    expect(cube(r.doc, 'torso')).toMatchObject({ origin: [0, 8, 0], from: [-2, 8, -1], to: [2, 12, 1] });
    expect(cube(r.doc, 'skull')).toMatchObject({ origin: [5, 5, 5], from: [-1, 12, -1] });
  });

  it('keeps world geometry of rotated cubes, groups and meshes', () => {
    const base = run(emptyDoc(), [
      { op: 'add_cube', name: 'c', from: [0, 0, 0], size: [4, 2, 2], rotation: [0, 30, 20], origin: [0, 0, 0] },
      { op: 'add_tree', nodes: [{ group: 'g', origin: [1, 1, 1], rotation: [10, 0, 45], children: [{ cube: 'k', from: [2, 0, 0], size: [2, 2, 2] }] }] },
      { op: 'add_mesh', name: 'm', origin: [1, 2, 3], rotation: [0, 90, 0], vertices: [[0, 0, 0], [2, 0, 0], [0, 2, 0]], faces: [{ vertices: [0, 1, 2] }] },
    ]).doc;
    const before = ['c', 'k', 'm'].map((n) => base.worldPoints(base.resolve(n)));
    const r = run(base, [
      { op: 'set_pivot', target: 'c', origin: 'center' },
      { op: 'set_pivot', target: 'g', origin: 'top_center' },
      { op: 'set_pivot', target: 'm', origin: 'center' },
    ]);
    ['c', 'k', 'm'].forEach((n, i) => r.doc.worldPoints(r.doc.resolve(n)).forEach((p, j) => close(p, before[i]![j]!)));
    // the mesh pivot sits at the center of its vertices: vertices are re-centered
    expect(mesh(r.doc, 'm').vertices.v0).toEqual([-1, -1, 0]);
  });

  it('refuses a named pivot on a node without geometry', () => {
    const doc = run(emptyDoc(), [{ op: 'add_group', name: 'empty' }]).doc;
    const e = catchError(() => run(doc, [{ op: 'set_pivot', target: 'empty', origin: 'center' }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.hint).toMatch(/\[x, y, z\]/);
  });
});

describe('errors carry the op index and nearest names', () => {
  it('NOT_FOUND lists candidates by edit distance', () => {
    const doc = ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
    const e = catchError(() => run(doc, [{ op: 'rename', target: 'lantern/body', name: 'x' }, { op: 'update', target: 'lantern/bdy', move: [0, 1, 0] }]));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.opIndex).toBe(1);
    expect(e.message).toMatch(/^update: /);
    expect(e.candidates).toContain('lantern/lid');
    const label = catchError(() => run(doc, [{ op: 'add_group', as: 'head', name: 'h' }, { op: 'add_cube', parent: '$haed', from: [0, 0, 0], size: [1, 1, 1] }]));
    expect(label.candidates).toEqual(['$head']);
    expect(label.opIndex).toBe(1);
  });

  it('unknown op names and bad fields are INVALID_OP with hints', () => {
    const doc = emptyDoc();
    const e = catchError(() => run(doc, [{ op: 'add_cub', from: [0, 0, 0], size: [1, 1, 1] }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.candidates).toContain('add_cube');
    const f = catchError(() => run(doc, [{ op: 'add_group', name: 'g', origin: [0, 0] }]));
    expect(f.message).toMatch(/^add_group: "origin"/);
  });

  it('a label defined twice is INVALID_OP', () => {
    const e = catchError(() => run(emptyDoc(), [{ op: 'add_group', as: 'a', name: 'a' }, { op: 'add_group', as: 'a', name: 'b' }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.opIndex).toBe(1);
  });
});
