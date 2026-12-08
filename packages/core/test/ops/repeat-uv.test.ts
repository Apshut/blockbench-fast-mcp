import { describe, expect, it } from 'vitest';
import type { BbCube, Vec3 } from '../../src/bbmodel/types.js';
import { dataUrlToImage } from '../../src/image/dataurl.js';
import { getPixel } from '../../src/image/image.js';
import { applyTextureOps } from '../../src/texture/index.js';
import { catchError } from '../helpers.js';
import { cube, emptyDoc, group, mesh, names, run, templateDoc } from './helpers.js';

const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 3));

describe('duplicate', () => {
  it('makes N copies with cumulative offset, names and labels', () => {
    const base = run(emptyDoc(), [{ op: 'add_cube', name: 'post', from: [0, 0, 0], size: [2, 8, 2] }, { op: 'add_cube', name: 'end', from: [40, 0, 0], size: [1, 1, 1] }]).doc;
    const r = run(base, [{ op: 'duplicate', target: 'post', as: 'p', count: 3, offset: [4, 0, 0] }]);
    expect(names(r.doc)).toEqual(['post', 'post_1', 'post_2', 'post_3', 'end']);
    expect(cube(r.doc, 'post_3').from).toEqual([12, 0, 0]);
    expect(r.labels.p).toBe(r.doc.resolve('post_1'));
    expect(r.labels.p_3).toBe(r.doc.resolve('post_3'));
    expect(r.changes[0]!.summary).toMatch(/^duplicate "post" ×3 \(offset 4,0,0\): #\w+ #\w+ #\w+$/);
  });

  it('rotate_step turns each copy rigidly around the pivot (subtrees included)', () => {
    const base = run(emptyDoc(), [
      { op: 'add_tree', nodes: [{ group: 'spoke', origin: [0, 0, 0], children: [{ cube: 'bar', from: [2, -0.5, -0.5], size: [6, 1, 1] }] }] },
    ]).doc;
    const r = run(base, [{ op: 'duplicate', target: 'spoke', count: 3, rotate_step: [0, 90, 0], pivot: [0, 0, 0], name: 'spoke{i}' }]);
    expect(group(r.doc, 'spoke2').rotation).toEqual([0, 180, 0]);
    // world points of copy 1 = original rotated 90° about Y: (x, y, z) → (z, y, -x)
    const orig = base.worldPoints(base.resolve('bar'));
    const copy = r.doc.worldPoints(r.doc.resolve('spoke1/bar'));
    orig.forEach((p, i) => close(copy[i]!, [p[2], p[1], -p[0]]));
  });

  it('composes multi-axis rotations and rotates the copy position around the pivot', () => {
    const base = run(emptyDoc(), [{ op: 'add_cube', name: 'c', from: [4, 0, 0], size: [2, 2, 2], rotation: [20, 0, 0] }]).doc;
    const r = run(base, [{ op: 'duplicate', target: 'c', rotate_step: [0, 0, 90], pivot: [0, 0, 0] }]);
    const c1 = cube(r.doc, 'c_1');
    close(c1.origin!, [-1, 5, 1]);
    // world geometry equals the original rotated 90° about Z: (x, y, z) → (-y, x, z)
    const orig = base.worldPoints(base.resolve('c'));
    r.doc.worldPoints(r.doc.resolve('c_1')).forEach((p, i) => close(p, [-orig[i]![1], orig[i]![0], orig[i]![2]]));
  });

  it('can target another parent', () => {
    const base = run(emptyDoc(), [{ op: 'add_group', name: 'g' }, { op: 'add_cube', name: 'c', from: [0, 0, 0], size: [1, 1, 1] }]).doc;
    const r = run(base, [{ op: 'duplicate', target: 'c', parent: 'g', count: 2 }]);
    expect(names(r.doc)).toEqual(['g', 'g/c_1', 'g/c_2', 'c']);
  });
});

describe('auto_uv', () => {
  it('per-face: packs every face at the density on the texture, inside its bounds', () => {
    const base = run(templateDoc('generic', 32), [
      { op: 'add_cube', name: 'a', from: [0, 0, 0], size: [4, 4, 4] },
      { op: 'add_cube', name: 'b', from: [0, 0, 0], size: [2, 6, 2] },
    ]).doc;
    const r = run(base, [{ op: 'auto_uv', target: 'all', texture: 'test', padding: 1 }]);
    const rects = ['a', 'b'].flatMap((n) => Object.values(cube(r.doc, n).faces).map((f) => f!.uv));
    for (const [u1, v1, u2, v2] of rects) {
      expect(Math.min(u1, u2)).toBeGreaterThanOrEqual(0);
      expect(Math.max(u1, u2)).toBeLessThanOrEqual(32);
      expect(Math.max(v1, v2)).toBeLessThanOrEqual(32);
    }
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!, b = rects[j]!;
        expect(Math.min(a[2], b[2]) > Math.max(a[0], b[0]) && Math.min(a[3], b[3]) > Math.max(a[1], b[1])).toBe(false);
      }
    }
    expect(cube(r.doc, 'a').faces.north!.texture).toBe(0);
    expect(r.changes[0]!.summary).toBe('auto_uv: 2 elements, 12 islands on "test.png"');
  });

  it('density scales islands; grow_texture:false fails with a hint instead of growing', () => {
    const base = run(templateDoc('generic', 32), [{ op: 'add_cube', name: 'a', from: [0, 0, 0], size: [4, 4, 4] }]).doc;
    const r = run(base, [{ op: 'auto_uv', target: 'a', texture: 'test', density: 2 }]);
    const n = cube(r.doc, 'a').faces.north!.uv;
    expect([n[2] - n[0], n[3] - n[1]]).toEqual([8, 8]);
    const e = catchError(() => run(base, [{ op: 'auto_uv', target: 'a', texture: 'test', density: 8, grow_texture: false }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.hint).toMatch(/grow_texture:true/);
  });

  it('grows a free-format texture alone (canvas grow, pixels kept top-left, new texels in the main colour)', () => {
    const base = run(templateDoc('generic', 16), [{ op: 'add_cube', name: 'a', from: [0, 0, 0], size: [8, 8, 8] }]).doc;
    const r = run(base, [{ op: 'auto_uv', target: 'a', texture: 'test' }]);
    const t = r.doc.textures()[0]!;
    expect([t.width, t.height, t.uvWidth, t.uvHeight]).toEqual([32, 32, 32, 32]);
    expect(r.doc.resolution).toEqual({ width: 16, height: 16 });
    const img = dataUrlToImage(t.data.source as string);
    expect(getPixel(img, 0, 0)).toEqual([200, 200, 200, 255]);
    expect(getPixel(img, 31, 31)).toEqual([200, 200, 200, 255]); // agent-UX F2: no transparent area
    expect(r.changes[0]!.summary).toMatch(/grew "test.png" 16x16→32x32/);
  });

  // Audit R2-1: upscaling the other textures made each of their faces show a 1/f part of the texture.
  it('shared-resolution growth enlarges the canvas of the OTHER textures, so their faces keep their texels', () => {
    const painted = applyTextureOps(templateDoc('java_block'), [
      { op: 'create', name: 'planks', width: 16, height: 16, fill: '#ff0000' },
      { op: 'rect', texture: 'planks', x: 8, y: 0, w: 8, h: 8, color: '#00ff00' },
      { op: 'rect', texture: 'planks', x: 0, y: 8, w: 8, h: 8, color: '#0000ff' },
      { op: 'create', name: 'anim', width: 16, height: 32, fill: '#ff0000' },
      { op: 'rect', texture: 'anim', x: 0, y: 16, w: 16, h: 16, color: '#0000ff' },
    ] as never).doc;
    const base = run(painted, [{ op: 'assign_texture', target: 'block', texture: 'planks' }]).doc;
    const tex = (d: typeof base, name: string) => d.textures().find((t) => t.name.replace(/\.png$/, '') === name)!;
    const pixels = (d: typeof base, name: string) => dataUrlToImage(tex(d, name).data.source as string);
    const before = pixels(base, 'planks');
    const uvBefore = cube(base, 'block').faces.north!.uv;

    const r = run(base, [{ op: 'add_cube', name: 'big', from: [0, 0, 0], size: [16, 16, 16], texture: 'test' }]);
    const f = r.doc.resolution.width / 16;
    expect(f).toBeGreaterThan(1);
    expect(r.doc.resolution.height).toBe(16 * f);
    // Same UVs, read against the grown resolution, over a canvas grown by the same factor: same texels.
    expect(cube(r.doc, 'block').faces.north!.uv).toEqual(uvBefore);
    const after = pixels(r.doc, 'planks');
    expect([after.width, after.height, tex(r.doc, 'planks').uvWidth]).toEqual([16 * f, 16 * f, 16 * f]);
    for (let y = 0; y < after.height; y++) {
      for (let x = 0; x < after.width; x++) {
        expect(getPixel(after, x, y)).toEqual(x < 16 && y < 16 ? getPixel(before, x, y) : [0, 0, 0, 0]);
      }
    }
    // An animation strip (16x32 = 2 frames) keeps each frame at the top-left of its own larger frame.
    const anim = pixels(r.doc, 'anim');
    expect([anim.width, anim.height]).toEqual([16 * f, 32 * f]);
    expect(getPixel(anim, 15, 15)).toEqual([255, 0, 0, 255]);
    expect(getPixel(anim, 15, 16)).toEqual([0, 0, 0, 0]);
    expect(getPixel(anim, 0, 16 * f)).toEqual([0, 0, 255, 255]);
    expect(getPixel(anim, 15, 16 * f + 15)).toEqual([0, 0, 255, 255]);
    expect(r.warnings.find((w) => w.rule === 'edit.texture_grown')!.message).toMatch(/canvas of 2 other textures grew the same way/);
  });

  it('per-texture UV formats (optifine_entity) grow only the full texture and leave the others untouched', () => {
    const base = applyTextureOps(emptyDoc('optifine_entity'), [
      { op: 'create', name: 'a', width: 16, height: 16, fill: '#808080' },
      { op: 'create', name: 'b', width: 16, height: 16, fill: '#ff0000' },
    ] as never).doc;
    const b = () => base.textures().find((t) => t.name.startsWith('b'))!;
    const sourceB = b().data.source;
    const r = run(base, [{ op: 'add_cube', name: 'big', from: [0, 0, 0], size: [16, 16, 16], texture: 'a' }]);
    const a2 = r.doc.textures().find((t) => t.name.startsWith('a'))!;
    const b2 = r.doc.textures().find((t) => t.name.startsWith('b'))!;
    expect(a2.width).toBeGreaterThan(16);
    expect(a2.uvWidth).toBe(a2.width);
    expect(r.doc.resolution).toEqual({ width: 16, height: 16 });
    expect([b2.data.source, b2.width, b2.uvWidth]).toEqual([sourceB, 16, 16]);
  });

  it('box mode lays out the box footprint and switches the cube to box UV', () => {
    const base = run(templateDoc('generic', 64), [{ op: 'add_cube', name: 'a', from: [0, 0, 0], size: [8, 12, 4] }]).doc;
    const r = run(base, [{ op: 'auto_uv', target: 'a', mode: 'box' }]);
    const c = cube(r.doc, 'a');
    expect(c.box_uv).toBe(true);
    expect(c.uv_offset).toEqual([0, 0]);
    expect(c.faces.north!.uv).toEqual([4, 4, 12, 16]);
    expect(c.faces.north!.texture).toBe(0);
  });

  it('avoids UVs in use by elements outside the target', () => {
    const base = run(templateDoc('generic', 16), [
      { op: 'add_cube', name: 'keep', from: [0, 0, 0], size: [1, 1, 1], faces: { north: { uv: [0, 0, 8, 8], texture: 'test' } } },
      { op: 'add_cube', name: 'new', from: [0, 0, 0], size: [8, 8, 0] },
    ]).doc;
    const r = run(base, [{ op: 'auto_uv', target: 'new', texture: 'test' }]);
    const n = cube(r.doc, 'new').faces.north!.uv;
    expect(n[0] >= 8 || n[1] >= 8).toBe(true);
    expect(cube(r.doc, 'keep').faces.north!.uv).toEqual([0, 0, 8, 8]);
  });

  it('maps mesh faces with planar projection', () => {
    const base = run(templateDoc('generic', 16), [
      { op: 'add_mesh', name: 'm', vertices: [[0, 0, 0], [4, 0, 0], [4, 4, 0], [0, 4, 0]], faces: [{ vertices: [0, 1, 2, 3] }] },
    ]).doc;
    const r = run(base, [{ op: 'auto_uv', target: 'm' }]);
    const f = Object.values(mesh(r.doc, 'm').faces)[0]!;
    expect(f.texture).toBe(0);
    expect(Object.values(f.uv).map((q) => q.join(',')).sort()).toEqual(['0,0', '0,4', '4,0', '4,4']);
  });

  it('fails clearly when the target has no elements', () => {
    const base = run(emptyDoc(), [{ op: 'add_group', name: 'g' }]).doc;
    expect(catchError(() => run(base, [{ op: 'auto_uv', target: 'g' }])).message).toMatch(/no cubes or meshes/);
  });
});

describe('set_uv / assign_texture', () => {
  it('sets per-face UV and rotation; box cubes take uv_offset / mirror_uv', () => {
    const base = run(templateDoc('generic', 32), [{ op: 'add_cube', name: 'a', from: [0, 0, 0], size: [2, 2, 2] }]).doc;
    const r = run(base, [{ op: 'set_uv', target: 'a', face: ['north', 'up'], uv: [1, 2, 3, 4], rotation: 90 }]);
    expect(cube(r.doc, 'a').faces.north).toMatchObject({ uv: [1, 2, 3, 4], rotation: 90 });
    expect(cube(r.doc, 'a').faces.east!.uv).toEqual([0, 0, 2, 2]);
    expect(catchError(() => run(base, [{ op: 'set_uv', target: 'a', uv_offset: [0, 0] }])).hint).toMatch(/box_uv:true/);
    const box = run(templateDoc('bedrock_entity'), [{ op: 'add_cube', name: 'b', from: [0, 0, 0], size: [2, 2, 2] }]).doc;
    const rb = run(box, [{ op: 'set_uv', target: 'b', uv_offset: [10, 10], mirror_uv: true }]);
    expect(cube(rb.doc, 'b')).toMatchObject({ uv_offset: [10, 10], mirror_uv: true });
    expect(cube(rb.doc, 'b').faces.east!.uv).toEqual([16, 12, 14, 14]);
    expect(catchError(() => run(box, [{ op: 'set_uv', target: 'b', uv: [0, 0, 1, 1] }])).code).toBe('INVALID_OP');
  });

  it('assigns a texture per element, per face, through groups, or removes it', () => {
    const base = run(templateDoc('generic', 32), [
      { op: 'add_tree', nodes: [{ group: 'g', children: [{ cube: 'a', from: [0, 0, 0], size: [1, 1, 1] }, { cube: 'b', from: [0, 0, 0], size: [1, 1, 1] }] }] },
    ]).doc;
    const r = run(base, [
      { op: 'assign_texture', target: 'g', texture: 'test' },
      { op: 'assign_texture', target: 'b', texture: null, faces: 'up' },
    ]);
    expect(Object.values(cube(r.doc, 'a').faces).every((f) => f!.texture === 0)).toBe(true);
    expect(cube(r.doc, 'b').faces.up!.texture).toBeNull();
    expect(cube(r.doc, 'b').faces.north!.texture).toBe(0);
    expect(r.changes.map((c) => c.summary)).toEqual(['assign_texture "test.png" to 2 elements', 'assign_texture no texture to 1 element (up)']);
    const e = catchError(() => run(base, [{ op: 'assign_texture', target: 'all', texture: 'tset' }]));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.candidates).toEqual(['test.png']);
  });

  it('box UV layout matches Blockbench for mirrored cubes (east/west swapped, faces flipped)', () => {
    const r = run(templateDoc('bedrock_entity'), [{ op: 'add_cube', from: [0, 0, 0], size: [8, 12, 4], uv_offset: [0, 0], mirror_uv: true, texture: 'test' }]);
    const c = cube(r.doc, 'cube') as BbCube;
    expect(c.faces.east!.uv).toEqual([16, 4, 12, 16]);
    expect(c.faces.west!.uv).toEqual([4, 4, 0, 16]);
    expect(c.faces.north!.uv).toEqual([12, 4, 4, 16]);
  });
});
