/**
 * Pose evaluation against Blockbench 5.2.4's preview rules (BoneAnimator.interpolate,
 * Animation.time, displayRotation/Position/Scale), and posed geometry (ModelDoc.posed).
 */
import { describe, expect, it } from 'vitest';
import { animationTime, applyAnimationOps, evaluatePose, interpolateChannel, poseFrames, previewTimes, resolveAnimation } from '../../src/animate/index.js';
import type { AnimationOpT } from '../../src/contract/animation-ops.js';
import type { LoadedKeyframe } from '../../src/convert/animation-data.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { applyOps } from '../../src/ops/index.js';
import { createFromTemplate } from '../../src/templates/index.js';
import { fixture } from '../helpers.js';

const kf = (time: number, x: number | string, interpolation = 'linear', post?: number): LoadedKeyframe => ({
  channel: 'rotation',
  transform: true,
  time,
  interpolation,
  data_points: [{ x: String(x), y: '0', z: '0' }, ...(post !== undefined ? [{ x: String(post), y: '0', z: '0' }] : [])],
  bezier_left_time: [-0.1, -0.1, -0.1],
  bezier_left_value: [0, 0, 0],
  bezier_right_time: [0.1, 0.1, 0.1],
  bezier_right_value: [0, 0, 0],
});
const numeric = (k: LoadedKeyframe, axis: number, dp: number) => {
  const i = dp ? Math.min(dp, k.data_points.length - 1) : 0;
  return Number(k.data_points[i]![(['x', 'y', 'z'] as const)[axis]!]);
};
const x = (list: LoadedKeyframe[], t: number, loop: 'once' | 'loop' | 'hold' = 'once') => interpolateChannel(list, t, loop, numeric)?.[0];

describe('interpolateChannel (BoneAnimator.interpolate)', () => {
  it('linear between keyframes, holds outside them, exact at keyframes', () => {
    const list = [kf(0, 0), kf(1, 10)];
    expect(x(list, 0.25)).toBeCloseTo(2.5);
    expect(x(list, 0)).toBe(0);
    expect(x(list, 1)).toBe(10);
    expect(x(list, 3)).toBe(10);
    expect(x([kf(1, 10)], 0)).toBe(10); // a single keyframe applies everywhere
    expect(interpolateChannel([], 0.5, 'once', numeric)).toBeNull();
  });

  it('step holds the value until the next keyframe; two data points jump at the keyframe', () => {
    expect(x([kf(0, 0, 'step'), kf(1, 10)], 0.99)).toBe(0);
    const jump = [kf(0, 0), kf(1, 10, 'linear', 50), kf(2, 50)];
    expect(x(jump, 0.5)).toBeCloseTo(5); // segment ends with "pre"
    expect(x(jump, 1.5)).toBeCloseTo(50); // starts with "post"
    expect(x(jump, 1)).toBe(10); // at the keyframe: the first data point
  });

  it('catmullrom follows three.js SplineCurve through the neighbours', () => {
    const list = [kf(0, 0, 'catmullrom'), kf(1, 10, 'catmullrom'), kf(2, 0, 'catmullrom'), kf(3, 10, 'catmullrom')];
    // Middle segment, p0..p3 = 0, 10, 0, 10 at t = 0.5: Catmull-Rom = 5.
    expect(x(list, 1.5)).toBeCloseTo(5);
    // First segment, no previous keyframe: curve over (0, 10, 0) at (0.25 + 0) / 2, i.e. three.js
    // CatmullRom(w = 0.25; p0..p3 = 0, 0, 10, 0) = -15/64 + 20/16 + 5/4 = 2.265625.
    expect(x(list, 0.25)).toBeCloseTo(2.265625);
    // In a loop with >= 3 keyframes the missing neighbour wraps (sorted[-2] before the first).
    expect(x([kf(0, 0, 'catmullrom'), kf(0.5, 10, 'catmullrom'), kf(1, 0, 'catmullrom')], 0.25, 'loop')).toBeCloseTo(5);
  });
});

describe('animationTime (Animation.time)', () => {
  it('wraps loops, clamps hold, leaves once alone', () => {
    expect(animationTime({ length: 1, loop: 'loop' }, 1.25)).toBeCloseTo(0.25);
    expect(animationTime({ length: 1, loop: 'loop' }, 1)).toBeCloseTo(1);
    expect(animationTime({ length: 1, loop: 'hold' }, 3)).toBe(1);
    expect(animationTime({ length: 1, loop: 'once' }, 3)).toBe(3);
    expect(animationTime({ length: 0, loop: 'loop' }, 3)).toBe(3);
  });

  it('previews 4 frames: a loop without its end, once/hold with it', () => {
    expect(previewTimes({ length: 1, loop: 'loop' })).toEqual([0, 0.25, 0.5, 0.75]);
    expect(previewTimes({ length: 1.5, loop: 'once' })).toEqual([0, 0.5, 1, 1.5]);
    expect(previewTimes({ length: 0, loop: 'loop' })).toEqual([0]);
  });
});

function rig(): ModelDoc {
  const doc = createFromTemplate('bedrock_entity', { name: 'rig', texture: false });
  return applyOps(
    doc,
    [
      {
        op: 'add_tree',
        parent: 'root',
        nodes: [
          {
            group: 'arm',
            origin: [0, 10, 0],
            children: [
              { cube: 'upper', from: [-1, 4, -1], to: [1, 10, 1] },
              { group: 'hand', origin: [0, 4, 0], children: [{ cube: 'fist', from: [-1, 2, -1], to: [1, 4, 1] }] },
            ],
          },
        ],
      },
    ],
    { validate: false },
  ).doc;
}
const animate = (doc: ModelDoc, ops: unknown[]) => applyAnimationOps(doc, ops as AnimationOpT[]).doc;
const round = (v: number[]) => v.map((n) => Math.round(n * 1e6) / 1e6 + 0);

describe('evaluatePose + ModelDoc.posed', () => {
  it('rotates a bone around its pivot and carries its children (degrees added to the rest rotation)', () => {
    const doc = animate(rig(), [
      { op: 'create_animation', name: 'swing', length: 1 },
      { op: 'set_keyframes', bone: 'arm', rotation: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [90, 0, 0] }] },
    ]);
    const { pose } = evaluatePose(doc, resolveAnimation(doc, 'swing'), 1);
    const posed = doc.posed(pose);
    // fist bottom-front corner (-1, 2, -1): around the pivot (0, 10, 0) by +90° about X → y = 10 + 1, z = -8.
    const fist = posed.resolve('fist');
    const corners = posed.worldPoints(fist).map(round);
    expect(corners).toContainEqual([-1, 11, -8]);
    // The document itself is not posed.
    expect(doc.worldPoints(fist).map(round)).toContainEqual([-1, 2, -1]);
    expect(posed.isPosed).toBe(true);
    expect(posed.revision()).toBe(doc.revision());
  });

  it('offsets position in px and scales around the pivot; nested bones compose', () => {
    const doc = animate(rig(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'arm', position: [{ time: 0, value: [0, 2, 0] }] },
      { op: 'set_keyframes', bone: 'hand', scale: [{ time: 0, value: 2 }] },
    ]);
    const posed = doc.posed(evaluatePose(doc, resolveAnimation(doc, 'a'), 0).pose);
    const b = posed.bounds(posed.resolve('fist'))!;
    // fist 2..4 scaled ×2 around the hand pivot y = 4 → 0..4, x -2..2; then +2 up from the arm.
    expect(round(b.min)).toEqual([-2, 2, -2]);
    expect(round(b.max)).toEqual([2, 6, 2]);
  });

  it('rotation_global cancels the parent rotation (Blockbench premultiplies by its inverse)', () => {
    const base = rig();
    const json = base.toJSON() as unknown as Record<string, any>;
    const arm = base.resolve('arm');
    const hand = base.resolve('hand');
    json['groups'].find((g: any) => g.uuid === arm).rotation = [0, 0, 90];
    json['animations'] = [
      {
        uuid: '11111111-1111-4111-8111-111111111111', name: 'g', loop: 'once', length: 1, snapping: 24,
        animators: { [hand]: { name: 'hand', type: 'bone', rotation_global: true, keyframes: [] } },
      },
    ];
    const doc = ModelDoc.fromModel(json);
    const posed = doc.posed(evaluatePose(doc, resolveAnimation(doc, 'g'), 0).pose);
    const fist = posed.bounds(posed.resolve('fist'))!;
    // The fist stays upright (2 px tall) at the hand pivot moved by the arm's 90° roll.
    expect(round([fist.max[1] - fist.min[1]])).toEqual([2]);
    expect(round([doc.bounds(doc.resolve('fist'))!.max[1] - doc.bounds(doc.resolve('fist'))!.min[1]])).toEqual([2]);
  });

  it('evaluates Molang with query.anim_time, applies blend_weight, and reports unknown names', () => {
    let doc = animate(rig(), [
      { op: 'create_animation', name: 'idle', length: 1 },
      { op: 'set_keyframes', bone: 'arm', rotation: [{ time: 0, value: ['math.sin(query.anim_time * 360) * 10', 'v.speed * 2', 0] }] },
    ]);
    let r = evaluatePose(doc, resolveAnimation(doc, 'idle'), 0.25);
    expect(round(r.pose.get(doc.resolve('arm'))!.rotation)).toEqual([10, 0, 0]);
    expect(r.notes).toEqual(['Molang evaluated as 0: variable.speed']);
    const json = doc.toJSON() as unknown as Record<string, any>;
    json['animations'][0].blend_weight = '0.5';
    doc = ModelDoc.fromModel(json);
    r = evaluatePose(doc, resolveAnimation(doc, 'idle'), 0.25);
    expect(round(r.pose.get(doc.resolve('arm'))!.rotation)).toEqual([5, 0, 0]);
  });

  it('reports quaternion interpolation (generic format) as previewed with Euler angles', () => {
    const base = createFromTemplate('generic', { name: 'g', texture: false });
    const doc0 = applyOps(base, [{ op: 'add_group', name: 'arm', origin: [0, 8, 0] }], { validate: false }).doc;
    const json = doc0.toJSON() as unknown as Record<string, any>;
    const arm = doc0.resolve('arm');
    json['animations'] = [
      {
        uuid: '11111111-1111-4111-8111-111111111112', name: 'q', loop: 'loop', length: 1, snapping: 24,
        animators: { [arm]: { name: 'arm', type: 'bone', quaternion_interpolation: true, keyframes: [
          { channel: 'rotation', time: 0, data_points: [{ x: '0', y: '0', z: '0' }], interpolation: 'linear' },
          { channel: 'rotation', time: 1, data_points: [{ x: '90', y: '0', z: '0' }], interpolation: 'linear' },
        ] } },
      },
    ];
    const doc = ModelDoc.fromModel(json);
    expect(evaluatePose(doc, resolveAnimation(doc, 'q'), 0.5).notes).toEqual(['1 bone(s) use quaternion interpolation; previewed with Euler interpolation']);
  });

  it('a "once" animation past its length shows the rest pose; loops wrap the time', () => {
    const doc = animate(rig(), [
      { op: 'create_animation', name: 'nod', loop: 'once', length: 1 },
      { op: 'set_keyframes', bone: 'arm', rotation: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [40, 0, 0] }] },
      { op: 'create_animation', name: 'spin', loop: 'loop', length: 1 },
      { op: 'set_keyframes', bone: 'arm', rotation: [{ time: 0, value: [0, 0, 0] }, { time: 1, value: [40, 0, 0] }] },
    ]);
    const once = evaluatePose(doc, resolveAnimation(doc, 'nod'), 1.5);
    expect(once.ended).toBe(true);
    expect(once.pose.size).toBe(0);
    const loop = evaluatePose(doc, resolveAnimation(doc, 'spin'), 1.5);
    expect(round(loop.pose.get(doc.resolve('arm'))!.rotation)).toEqual([20, 0, 0]);
  });

  it('matches the walk of the animated creature fixture (stored by Blockbench rules)', () => {
    const doc = ModelDoc.parse(fixture('convert/animation/creature_animated.bbmodel'));
    const frames = poseFrames(doc, 'walk', [0, 0.25, 0.5]);
    const leg = doc.groups().find((g) => g.name === 'leg_front_left')!.uuid;
    expect(frames.frames.map((f) => round(f.pose.get(leg)!.rotation))).toEqual([[30, 0, 0], [0, 0, 0], [-30, 0, 0]]);
    expect(frames.frames.map((f) => f.label)).toEqual(['0s', '0.25s', '0.5s']);
  });
});
