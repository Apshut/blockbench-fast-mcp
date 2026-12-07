import { describe, expect, it } from 'vitest';
import type { BbCube, Vec3 } from '../../src/bbmodel/types.js';
import { mirroredName, sideName, sideOf, swapSide } from '../../src/ops/names.js';
import { cube, emptyDoc, group, mesh, names, run, templateDoc } from './helpers.js';

const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 6));

describe('side names', () => {
  it('swaps suffixes and prefixes, preserving case', () => {
    expect(swapSide('arm_l')).toBe('arm_r');
    expect(swapSide('leg.R')).toBe('leg.L');
    expect(swapSide('ear-left')).toBe('ear-right');
    expect(swapSide('armLeft')).toBe('armRight');
    expect(swapSide('leftLeg')).toBe('rightLeg');
    expect(swapSide('RIGHT_WING')).toBe('LEFT_WING');
    expect(swapSide('r_eye')).toBe('l_eye');
    expect(swapSide('barrel')).toBeUndefined();
    expect(swapSide('leftover')).toBeUndefined();
    expect(sideOf('rightArm')).toBe('r');
    expect(mirroredName('wheel')).toBe('wheel_r');
    expect(sideName('wheel', 'l')).toBe('wheel_l');
    expect(sideName('wheel', 'r')).toBe('wheel_r');
    expect(sideName('wheel_r', 'l')).toBe('wheel_r');
  });
});

describe('add_tree', () => {
  it('builds nested groups and cubes depth-first with labels', () => {
    const r = run(emptyDoc(), [
      {
        op: 'add_tree',
        nodes: [
          {
            group: 'body',
            as: 'body',
            origin: [0, 12, 0],
            children: [
              { cube: 'torso', as: 'torso', from: [-4, 12, -2], size: [8, 12, 4] },
              { group: 'head', origin: [0, 24, 0], children: [{ cube: 'skull', from: [-4, 24, -4], size: [8, 8, 8] }] },
            ],
          },
        ],
      },
      { op: 'update', target: '$torso', move: [0, 1, 0] },
    ]);
    expect(names(r.doc)).toEqual(['body', 'body/torso', 'body/head', 'body/head/skull']);
    expect(cube(r.doc, 'torso').from).toEqual([-4, 13, -2]);
    expect(Object.keys(r.labels).sort()).toEqual(['body', 'torso']);
    expect(r.changes[0]!.summary).toBe('add_tree: 2 groups, 2 cubes at root');
  });

  it('mirror x around 0: one-sided subtrees become _l/_r pairs, straddling nodes are created once', () => {
    const r = run(emptyDoc('bedrock', true, 64), [
      {
        op: 'add_tree',
        mirror: 'x',
        nodes: [
          {
            group: 'body',
            origin: [0, 12, 0],
            children: [
              { cube: 'torso', from: [-4, 12, -2], size: [8, 12, 4] },
              {
                group: 'leg',
                as: 'leg',
                origin: [2, 12, 0],
                rotation: [10, 5, 3],
                children: [{ cube: 'foot', as: 'foot', from: [1, 0, -2], size: [3, 12, 4] }],
              },
              { group: 'arm_r', as: 'arm', origin: [-5, 22, 0], children: [{ cube: 'hand', from: [-8, 12, -2], size: [3, 10, 4] }] },
            ],
          },
        ],
      },
    ]);
    expect(names(r.doc)).toEqual([
      'body',
      'body/torso',
      'body/leg_l',
      'body/leg_l/foot_l',
      'body/leg_r',
      'body/leg_r/foot_r',
      'body/arm_r',
      'body/arm_r/hand_r',
      'body/arm_l',
      'body/arm_l/hand_l',
    ]);
    const l = group(r.doc, 'leg_l'), rr = group(r.doc, 'leg_r');
    expect(rr.origin).toEqual([-2, 12, 0]);
    expect(rr.rotation).toEqual([10, -5, -3]);
    expect(l.rotation).toEqual([10, 5, 3]);
    expect(cube(r.doc, 'foot_r')).toMatchObject({ from: [-4, 0, -2], to: [-1, 12, 2] });
    // labels: $x original, $x_l / $x_r by side
    expect(r.labels.leg).toBe(r.doc.resolve('leg_l'));
    expect(r.labels.leg_l).toBe(r.doc.resolve('leg_l'));
    expect(r.labels.leg_r).toBe(r.doc.resolve('leg_r'));
    expect(r.labels.foot_r).toBe(r.doc.resolve('foot_r'));
    expect(r.labels.arm).toBe(r.doc.resolve('arm_r'));
    expect(r.labels.arm_l).toBe(r.doc.resolve('arm_l'));
    expect(r.changes[0]!.summary).toMatch(/mirror x=0 \(2 pairs\)/);
  });

  it('mirrored geometry is the exact reflection in world space (rotations included)', () => {
    const r = run(emptyDoc(), [
      {
        op: 'add_tree',
        mirror: 'x',
        nodes: [
          {
            group: 'wing',
            origin: [3, 10, 0],
            rotation: [15, 30, -20],
            children: [{ cube: 'feather', from: [4, 8, -1], size: [6, 1, 3], rotation: [0, 22.5, 10], origin: [4, 8, 0] }],
          },
        ],
      },
    ]);
    const a = r.doc.worldPoints(r.doc.resolve('feather_l'));
    const b = r.doc.worldPoints(r.doc.resolve('feather_r'));
    const reflected = a.map((p) => [-p[0], p[1], p[2]] as Vec3);
    // same point set (corner order differs after reflection)
    for (const p of reflected) expect(b.some((q) => q.every((v, i) => Math.abs(v - p[i]!) < 1e-6))).toBe(true);
  });

  it('uses plane 8 by default in Java block models and honours mirror_plane / mirror z', () => {
    const java = run(templateDoc('java_block'), [{ op: 'add_tree', mirror: 'x', nodes: [{ cube: 'post', from: [1, 0, 1], size: [2, 16, 2] }] }]).doc;
    expect(cube(java, 'post_r')).toMatchObject({ from: [13, 0, 1], to: [15, 16, 3] });
    const z = run(emptyDoc(), [{ op: 'add_tree', mirror: 'z', mirror_plane: 4, nodes: [{ cube: 'p', from: [0, 0, 5], size: [1, 1, 2] }] }]).doc;
    expect(cube(z, 'p_r')).toMatchObject({ from: [0, 0, 1], to: [1, 1, 3] });
  });

  it('per-face UVs of the copy reuse the original rectangles, flipped, with east/west swapped', () => {
    const r = run(templateDoc('generic', 32), [
      { op: 'add_tree', mirror: 'x', nodes: [{ cube: 'ear', from: [2, 0, 0], size: [2, 3, 1], texture: 'test', faces: { east: { cullface: 'east' } } }] },
    ]);
    const l = cube(r.doc, 'ear_l'), rr = cube(r.doc, 'ear_r');
    const flip = (uv: number[]) => [uv[2], uv[1], uv[0], uv[3]];
    expect(rr.faces.north!.uv).toEqual(flip(l.faces.north!.uv));
    expect(rr.faces.west!.uv).toEqual(flip(l.faces.east!.uv));
    expect(rr.faces.east!.uv).toEqual(flip(l.faces.west!.uv));
    expect(rr.faces.west!.cullface).toBe('west');
  });

  it('box UV copies toggle mirror_uv and share the uv_offset', () => {
    const r = run(templateDoc('bedrock_entity'), [
      { op: 'add_tree', mirror: 'x', nodes: [{ cube: 'leg', from: [1, 0, -2], size: [4, 12, 4], uv_offset: [0, 16], texture: 'test' }] },
    ]);
    const l = cube(r.doc, 'leg_l'), rr = cube(r.doc, 'leg_r');
    expect(rr.uv_offset).toEqual([0, 16]);
    expect(rr.mirror_uv).toBe(true);
    expect(l.mirror_uv).toBeFalsy();
    expect(rr.faces.north!.uv).toEqual([8, 20, 4, 32]);
  });

  it('inserts pairs consecutively at the requested index', () => {
    const r = run(emptyDoc(), [
      { op: 'add_group', name: 'a' },
      { op: 'add_group', name: 'z' },
      { op: 'add_tree', index: 1, mirror: 'x', nodes: [{ cube: 'c', from: [1, 0, 0], size: [1, 1, 1] }, { cube: 'mid', from: [-1, 0, 0], size: [2, 1, 1] }] },
    ]);
    expect(names(r.doc)).toEqual(['a', 'c_l', 'c_r', 'mid', 'z']);
  });
});

describe('mirror op', () => {
  it('copies an existing subtree across the plane, renaming every node', () => {
    const base = run(emptyDoc(), [
      { op: 'add_tree', nodes: [{ group: 'arm_left', origin: [5, 20, 0], children: [{ cube: 'hand', from: [4, 10, -1], size: [2, 10, 2], rotation: [0, 0, 10] }] }] },
    ]).doc;
    const r = run(base, [{ op: 'mirror', target: 'arm_left', as: 'm' }]);
    expect(names(r.doc)).toEqual(['arm_left', 'arm_left/hand', 'arm_right', 'arm_right/hand_r']);
    expect(group(r.doc, 'arm_right').origin).toEqual([-5, 20, 0]);
    expect(cube(r.doc, 'hand_r')).toMatchObject({ from: [-6, 10, -1], to: [-4, 20, 1], rotation: [0, 0, -10] });
    expect(r.labels.m).toBe(r.doc.resolve('arm_right'));
  });

  it('mirrors meshes (vertices reflected, windings reversed) and supports rename:false', () => {
    const base = run(emptyDoc(), [
      { op: 'add_mesh', name: 'tri', origin: [3, 0, 0], vertices: [[0, 0, 0], [2, 0, 0], [0, 2, 1]], faces: [{ vertices: [0, 1, 2] }] },
    ]).doc;
    const r = run(base, [{ op: 'mirror', target: 'tri', rename: false, plane: 1 }]);
    const [orig, copy] = r.doc.elements().map((n) => n.uuid);
    const m = mesh(r.doc, r.doc.shortId(copy!));
    expect(m.name).toBe('tri');
    expect(m.origin).toEqual([-1, 0, 0]);
    expect(m.vertices.v1).toEqual([-2, 0, 0]);
    expect(Object.values(m.faces)[0]!.vertices).toEqual(['v2', 'v1', 'v0']);
    const reflected = r.doc.worldPoints(orig!).map((p) => [2 - p[0], p[1], p[2]] as Vec3);
    r.doc.worldPoints(copy!).forEach((p, i) => close(p, reflected[i]!));
  });

  it('copies each target once when one target contains another', () => {
    const base = run(emptyDoc(), [{ op: 'add_tree', nodes: [{ group: 'g', children: [{ cube: 'c', from: [1, 0, 0], size: [1, 1, 1] }] }] }]).doc;
    const r = run(base, [{ op: 'mirror', target: ['g', 'g/c'] }]);
    expect(r.doc.counts().cubes).toBe(2);
  });

  it('mirror y swaps up/down and flips v', () => {
    const base = run(templateDoc('generic', 32), [{ op: 'add_cube', from: [0, 1, 0], size: [2, 2, 2], texture: 'test' }]).doc;
    const r = run(base, [{ op: 'mirror', target: 'cube', axis: 'y' }]);
    const a = cube(r.doc, 'cube'), b = cube(r.doc, 'cube_r') as BbCube;
    expect(b.from).toEqual([0, -3, 0]);
    expect(b.faces.down!.uv).toEqual([a.faces.up!.uv[0], a.faces.up!.uv[3], a.faces.up!.uv[2], a.faces.up!.uv[1]]);
  });
});
