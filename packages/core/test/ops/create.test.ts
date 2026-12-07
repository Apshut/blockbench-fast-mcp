import { describe, expect, it } from 'vitest';
import type { BbCube } from '../../src/bbmodel/types.js';
import { catchError } from '../helpers.js';
import { cube, emptyDoc, group, mesh, names, run, templateDoc } from './helpers.js';

describe('add_group', () => {
  it('creates a group with format-aware default pivot', () => {
    const java = run(templateDoc('java_block'), [{ op: 'add_group', name: 'body' }]).doc;
    expect(group(java, 'body').origin).toEqual([8, 8, 8]);
    const free = run(emptyDoc(), [{ op: 'add_group', name: 'body', rotation: [0, 10, 0], color: 3 }]).doc;
    expect(group(free, 'body')).toMatchObject({ origin: [0, 0, 0], rotation: [0, 10, 0], color: 3 });
  });

  it('inserts at an index under a parent given by label', () => {
    const r = run(emptyDoc(), [
      { op: 'add_group', as: 'root', name: 'root' },
      { op: 'add_group', name: 'b', parent: '$root' },
      { op: 'add_group', name: 'a', parent: '$root', index: 0 },
    ]);
    expect(names(r.doc)).toEqual(['root', 'root/a', 'root/b']);
    expect(r.labels.root).toBe(r.doc.resolve('root'));
  });

  it('refuses a cube as parent', () => {
    const doc = templateDoc('java_block');
    const e = catchError(() => run(doc, [{ op: 'add_group', name: 'g', parent: 'block' }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.opIndex).toBe(0);
    expect(e.hint).toMatch(/group/);
  });
});

describe('add_cube', () => {
  it('accepts to or size, defaults origin to the center and name to "cube"', () => {
    const r = run(emptyDoc(), [
      { op: 'add_cube', from: [0, 0, 0], to: [4, 6, 2] },
      { op: 'add_cube', name: 'b', from: [1, 1, 1], size: [2, 2, 2], rotation: [0, 0, 22.5], origin: [1, 1, 1] },
    ]);
    const a = cube(r.doc, 'cube');
    expect(a).toMatchObject({ from: [0, 0, 0], to: [4, 6, 2], origin: [2, 3, 1] });
    expect(a.rotation).toBeUndefined();
    expect(cube(r.doc, 'b')).toMatchObject({ to: [3, 3, 3], rotation: [0, 0, 22.5], origin: [1, 1, 1] });
  });

  it('rejects inverted bounds without swapping them, with a hint', () => {
    const e = catchError(() => run(emptyDoc(), [{ op: 'add_cube', from: [4, 0, 0], to: [0, 2, 2] }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.message).toMatch(/"to" must be >= "from"/);
    expect(e.hint).toContain('from [0, 0, 0] to [4, 2, 2]');
    const s = catchError(() => run(emptyDoc(), [{ op: 'add_cube', from: [0, 0, 0], size: [-1, 2, 2] }]));
    expect(s.code).toBe('INVALID_OP');
  });

  it('rejects both or neither of to/size through the contract schema', () => {
    const e = catchError(() => run(emptyDoc(), [{ op: 'add_cube', from: [0, 0, 0] }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.message).toMatch(/exactly one of "to" or "size"/);
  });

  it('auto-maps per-face UVs when a texture is given, inside the texture and without overlap', () => {
    const doc = templateDoc('generic', 32);
    const r = run(doc, [
      { op: 'add_cube', as: 'a', from: [0, 0, 0], size: [4, 6, 2], texture: 'test' },
      { op: 'add_cube', as: 'b', from: [0, 0, 0], size: [3, 3, 3], texture: 'test' },
    ]);
    const rects: number[][] = [];
    for (const label of ['a', 'b']) {
      const c = r.doc.getNode(r.labels[label]!).data as BbCube;
      for (const f of Object.values(c.faces)) {
        expect(f!.texture).toBe(0);
        const [u1, v1, u2, v2] = f!.uv;
        expect(Math.min(u1, u2)).toBeGreaterThanOrEqual(0);
        expect(Math.max(u1, u2)).toBeLessThanOrEqual(32);
        expect(Math.max(v1, v2)).toBeLessThanOrEqual(32);
        rects.push([u1, v1, u2, v2]);
      }
    }
    const a = cube(r.doc, r.doc.shortId(r.labels.a!));
    expect(a.faces.north!.uv[2] - a.faces.north!.uv[0]).toBe(4);
    expect(a.faces.north!.uv[3] - a.faces.north!.uv[1]).toBe(6);
    expect(a.faces.east!.uv[2] - a.faces.east!.uv[0]).toBe(2);
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const [a1, b1, c1, d1] = rects[i]! as [number, number, number, number], [a2, b2, c2, d2] = rects[j]! as [number, number, number, number];
        const overlap = Math.min(c1, c2) > Math.max(a1, a2) && Math.min(d1, d2) > Math.max(b1, b2);
        expect(overlap).toBe(false);
      }
    }
  });

  it('keeps explicit face settings and gives untextured faces a size-correct UV', () => {
    const r = run(templateDoc('generic', 32), [
      {
        op: 'add_cube',
        from: [0, 0, 0],
        size: [4, 4, 2],
        faces: { north: { uv: [0, 0, 4, 4], texture: 'test', rotation: 90, cullface: 'north', tint: 0 }, up: { texture: null } },
      },
    ]);
    const c = cube(r.doc, 'cube');
    expect(c.faces.north).toMatchObject({ uv: [0, 0, 4, 4], texture: 0, rotation: 90, cullface: 'north', tint: 0 });
    expect(c.faces.up!.texture).toBeNull();
    expect(c.faces.east!.uv).toEqual([0, 0, 2, 4]);
    expect(c.faces.east!.texture).toBeUndefined();
  });

  it('box UV cubes: uv_offset lays out the Blockbench box; per-face uv is refused', () => {
    const r = run(templateDoc('bedrock_entity'), [
      { op: 'add_cube', from: [-4, 0, -2], size: [8, 12, 4], uv_offset: [16, 16], texture: 'test' },
    ]);
    const c = cube(r.doc, 'cube');
    expect(c.box_uv).toBe(true);
    // size 8x12x4 at [16,16]: north = [16+4, 16+4, 16+12, 16+16]
    expect(c.faces.north!.uv).toEqual([20, 20, 28, 32]);
    expect(c.faces.east!.uv).toEqual([16, 20, 20, 32]);
    expect(c.faces.west!.uv).toEqual([28, 20, 32, 32]);
    expect(c.faces.south!.uv).toEqual([32, 20, 40, 32]);
    expect(c.faces.up!.uv).toEqual([28, 20, 20, 16]);
    expect(c.faces.down!.uv).toEqual([36, 16, 28, 20]);
    const e = catchError(() =>
      run(templateDoc('bedrock_entity'), [{ op: 'add_cube', from: [0, 0, 0], size: [1, 1, 1], faces: { north: { uv: [0, 0, 1, 1] } } }]),
    );
    expect(e.code).toBe('INVALID_OP');
    expect(e.hint).toMatch(/box_uv:false/);
  });

  it('box UV cubes without uv_offset are packed next to existing boxes', () => {
    const r = run(templateDoc('bedrock_entity'), [
      { op: 'add_cube', as: 'a', from: [0, 0, 0], size: [8, 8, 8], texture: 'test' },
      { op: 'add_cube', as: 'b', from: [0, 0, 0], size: [8, 8, 8], texture: 'test' },
    ]);
    const a = r.doc.getNode(r.labels.a!).data as BbCube, b = r.doc.getNode(r.labels.b!).data as BbCube;
    // footprint 32 x 16 each, on a 64x64 texture
    expect(a.uv_offset).toEqual([0, 0]);
    expect(b.uv_offset).toEqual([32, 0]);
  });

  it('grows a full texture (canvas, uv size and Java resolution) when islands do not fit', () => {
    const doc = templateDoc('java_block');
    const r = run(doc, [{ op: 'add_cube', from: [0, 0, 0], size: [8, 8, 8], texture: 'test' }]);
    expect(r.doc.resolution).toEqual({ width: 32, height: 32 });
    const t = r.doc.textures()[0]!;
    expect([t.width, t.height, t.uvWidth, t.uvHeight]).toEqual([32, 32, 32, 32]);
    // the original block still samples its 16x16 pixels
    expect(cube(r.doc, 'block').faces.north!.uv).toEqual([0, 0, 16, 16]);
    expect(r.changes[0]!.summary).toMatch(/add_cube/);
  });
});

describe('add_mesh', () => {
  const quad = {
    op: 'add_mesh',
    name: 'plane',
    vertices: [
      [0, 0, 0],
      [4, 0, 0],
      [4, 0, 4],
      [0, 0, 4],
    ],
    faces: [{ vertices: [0, 3, 2, 1] }],
  };

  it('creates vertices and faces with planar UVs', () => {
    const r = run(emptyDoc(), [quad]);
    const m = mesh(r.doc, 'plane');
    expect(Object.keys(m.vertices)).toHaveLength(4);
    const f = Object.values(m.faces)[0]!;
    expect(f.vertices).toEqual(['v0', 'v3', 'v2', 'v1']);
    const us = Object.values(f.uv);
    expect(Math.max(...us.map((q) => q[0])) - Math.min(...us.map((q) => q[0]))).toBe(4);
    expect(Math.max(...us.map((q) => q[1])) - Math.min(...us.map((q) => q[1]))).toBe(4);
  });

  it('is refused in Java block models', () => {
    const e = catchError(() => run(templateDoc('java_block'), [quad]));
    expect(e.code).toBe('UNSUPPORTED');
    expect(e.hint).toMatch(/cubes/);
  });

  it('checks vertex indices and UV counts', () => {
    const bad = catchError(() => run(emptyDoc(), [{ ...quad, faces: [{ vertices: [0, 1, 9] }] }]));
    expect(bad.code).toBe('INVALID_OP');
    expect(bad.hint).toBe('Vertex indices are 0..3.');
    const uv = catchError(() => run(emptyDoc(), [{ ...quad, faces: [{ vertices: [0, 1, 2], uv: [[0, 0]] }] }]));
    expect(uv.message).toMatch(/3 vertices but 1 UVs/);
  });

  it('packs textured mesh faces on the texture', () => {
    const r = run(templateDoc('generic', 16), [{ ...quad, texture: 'test' }]);
    const f = Object.values(mesh(r.doc, 'plane').faces)[0]!;
    expect(f.texture).toBe(0);
    for (const q of Object.values(f.uv)) {
      expect(q[0]).toBeGreaterThanOrEqual(0);
      expect(q[0]).toBeLessThanOrEqual(16);
    }
  });
});
