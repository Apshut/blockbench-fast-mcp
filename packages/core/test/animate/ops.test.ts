/**
 * animation_edit op engine: the stored layout (Blockbench 5 bbmodel), addressing, atomicity,
 * snapping and replacement, lengths, remove/copy semantics, and the round trip through the
 * Bedrock animation codec.
 */
import { describe, expect, it } from 'vitest';
import { applyAnimationOps, buildAnimationEditOutput } from '../../src/animate/index.js';
import type { AnimationOpT } from '../../src/contract/animation-ops.js';
import { AnimationEditOutput } from '../../src/contract/tools.js';
import { BbmcpError } from '../../src/contract/errors.js';
import { exportBedrockAnimation, importBedrockAnimation } from '../../src/convert/index.js';
import { loadAnimations } from '../../src/convert/animation-data.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { applyOps } from '../../src/ops/index.js';
import { createFromTemplate } from '../../src/templates/index.js';
import { validateModel } from '../../src/validate/index.js';

type Json = Record<string, any>;

/** A Bedrock entity with a body, two legs and a cube directly under "root". */
function mob(): ModelDoc {
  const doc = createFromTemplate('bedrock_entity', { name: 'mob', texture: false });
  return applyOps(
    doc,
    [
      {
        op: 'add_tree',
        parent: 'root',
        mirror: 'x',
        nodes: [
          { group: 'body', origin: [0, 12, 0], children: [{ cube: 'torso', from: [-4, 8, -6], to: [4, 14, 6] }] },
          { group: 'leg', origin: [3, 8, 0], children: [{ cube: 'shin', from: [2, 0, -1], to: [4, 8, 1] }] },
        ],
      },
    ],
    { validate: false },
  ).doc;
}

const run = (doc: ModelDoc, ops: unknown[], opts: { defaultAnimation?: string; ifRevision?: string } = {}) => applyAnimationOps(doc, ops as AnimationOpT[], opts);
const anims = (doc: ModelDoc) => doc.model.animations as Json[];
const animatorOf = (doc: ModelDoc, name: string, bone: string) => {
  const a = anims(doc).find((x) => x['name'] === name)!;
  return a['animators'][doc.resolve(bone)] as Json;
};
const fail = (fn: () => unknown): BbmcpError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof BbmcpError) return e;
    throw e;
  }
  throw new Error('did not throw');
};

const WALK = [
  { op: 'create_animation', name: 'animation.mob.walk', length: 1 },
  { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [30, 0, 0] }, { time: 0.5, value: [-30, 0, 0] }, { time: 1, value: [30, 0, 0] }] },
];

describe('create_animation + set_keyframes', () => {
  it('stores animations the way Blockbench 5 saves them', () => {
    const doc = mob();
    const r = run(doc, [
      ...WALK,
      { op: 'set_keyframes', bone: 'body', position: [{ time: 0.25, value: [0, 0.5, 0] }], scale: [{ time: 0, value: 1.2 }], interpolation: 'catmullrom' },
    ]);
    expect(doc.model.animations).toBeUndefined(); // input untouched
    const [a] = anims(r.doc);
    expect(Object.keys(a!)).toEqual(['uuid', 'name', 'loop', 'override', 'length', 'snapping', 'selected', 'saved', 'path', 'scope', 'anim_time_update', 'blend_weight', 'start_delay', 'loop_delay', 'animators']);
    expect(a).toMatchObject({ name: 'animation.mob.walk', loop: 'loop', override: false, length: 1, snapping: 24, selected: false, saved: false });
    const leg = animatorOf(r.doc, 'animation.mob.walk', 'leg_l');
    expect(leg).toMatchObject({ name: 'leg_l', type: 'bone', rotation_global: false });
    expect(leg['keyframes'][1]).toEqual({ channel: 'rotation', data_points: [{ x: '-30', y: '0', z: '0' }], uuid: expect.any(String), time: 0.5, color: -1, interpolation: 'linear' });
    const body = animatorOf(r.doc, 'animation.mob.walk', 'body');
    // Grouped by channel (rotation, position, scale); a scalar scale is uniform.
    expect(body['keyframes'].map((k: Json) => k['channel'])).toEqual(['position', 'scale']);
    expect(body['keyframes'][1]).toMatchObject({ data_points: [{ x: '1.2', y: '1.2', z: '1.2' }], uniform: true, interpolation: 'catmullrom' });
    expect(r.touched).toEqual([a!['uuid']]);
    expect(r.changes).toEqual([
      'create_animation "animation.mob.walk" (loop, 1 s, 24 fps)',
      'set_keyframes "animation.mob.walk" leg_l: rotation 3 keyframe(s) (linear)',
      'set_keyframes "animation.mob.walk" body: position 1, scale 1 keyframe(s) (catmullrom)',
    ]);
    expect(r.warnings).toEqual([]);
    expect(validateModel(r.doc).issues.filter((i) => i.rule.startsWith('lint.anim_'))).toEqual([]);
  });

  it('exports to Bedrock like Blockbench and imports back to the same keyframes', () => {
    const r = run(mob(), [...WALK, { op: 'set_keyframes', bone: 'body', position: [{ time: 0, value: [1, 2, 3] }, { time: 0.5, value: [0, 'math.sin(query.anim_time * 360)', 0], interpolation: 'step' }, { time: 1, value: [1, 2, 3] }] }]);
    const exported = exportBedrockAnimation(r.doc).json as Json;
    const walk = exported['animations']['animation.mob.walk'];
    expect(walk).toMatchObject({ loop: true, animation_length: 1 });
    // Bedrock mirrors X: rotation X/Y and position X are negated on export.
    expect(walk['bones']['leg_l']['rotation']).toEqual({ '0.0': [-30, 0, 0], '0.5': [30, 0, 0], '1.0': [-30, 0, 0] });
    expect(walk['bones']['body']['position']).toEqual({ '0.0': [-1, 2, 3], '0.5': [0, 'math.sin(query.anim_time * 360)', 0], '1.0': { pre: [0, 'math.sin(query.anim_time * 360)', 0], post: [-1, 2, 3] } });
    const back = importBedrockAnimation(exported, mob()).doc;
    const leg = loadAnimations(back)[0]!.animators.find((a) => a.name === 'leg_l')!;
    expect(leg.channels.get('rotation')!.map((k) => [k.time, k.data_points[0]])).toEqual([
      [0, { x: '30', y: '0', z: '0' }],
      [0.5, { x: '-30', y: '0', z: '0' }],
      [1, { x: '30', y: '0', z: '0' }],
    ]);
  });

  it('defaults: loop "loop", length = the last keyframe, the animation created last, else the only one', () => {
    let r = run(mob(), [{ op: 'create_animation', name: 'idle' }, { op: 'set_keyframes', bone: 'body', rotation: [{ time: 2.5, value: [0, 5, 0] }] }]);
    expect(anims(r.doc)[0]).toMatchObject({ loop: 'loop', length: 2.5 });
    r = run(r.doc, [{ op: 'set_keyframes', bone: 'body', rotation: [{ time: 3, value: [0, 0, 0] }] }]);
    expect(anims(r.doc)[0]!['length']).toBe(3);
    r = run(r.doc, [{ op: 'create_animation', name: 'run' }]);
    const e = fail(() => run(r.doc, [{ op: 'set_keyframes', bone: 'body', rotation: [{ time: 0, value: 0 }] }]));
    expect(e).toMatchObject({ code: 'INVALID_OP', opIndex: 0 });
    expect(e.message).toContain('Which animation');
    expect(run(r.doc, [{ op: 'set_keyframes', bone: 'body', rotation: [{ time: 0, value: [1, 0, 0] }] }], { defaultAnimation: 'run' }).changes[0]).toContain('"run"');
  });

  it('addresses animations by name, by the last dotted part, and by #id', () => {
    const r = run(mob(), WALK);
    const id = '#' + String(anims(r.doc)[0]!['uuid']).replace(/-/g, '').slice(0, 8);
    for (const ref of ['animation.mob.walk', 'walk', id]) {
      expect(run(r.doc, [{ op: 'update_animation', animation: ref, set: { loop: 'hold' } }]).changes[0]).toBe('update_animation "animation.mob.walk": loop hold');
    }
    const e = fail(() => run(r.doc, [{ op: 'update_animation', animation: 'wlak', set: { loop: 'once' } }]));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.candidates).toContain('walk');
  });

  it('replaces a keyframe at the same (snapped) time, keeps its uuid, and reports snapped times', () => {
    const r1 = run(mob(), WALK);
    const uuid0 = animatorOf(r1.doc, 'animation.mob.walk', 'leg_l')['keyframes'][1]['uuid'];
    const r2 = run(r1.doc, [{ op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0.5, value: [-45, 0, 0], interpolation: 'step' }, { time: 0.1, value: [10, 0, 0] }] }]);
    const kfs = animatorOf(r2.doc, 'animation.mob.walk', 'leg_l')['keyframes'] as Json[];
    expect(kfs).toHaveLength(4);
    expect(kfs[1]).toMatchObject({ uuid: uuid0, time: 0.5, interpolation: 'step', data_points: [{ x: '-45' }] });
    expect(kfs[3]!['time']).toBeCloseTo(2 / 24, 10); // 0.1 s on the 24 fps grid
    expect(r2.warnings.map((w) => w.message)).toEqual([expect.stringContaining('snapped to the 24 fps grid: 0.1→0.0833')]);
    // replace: true clears the channel first.
    const r3 = run(r2.doc, [{ op: 'set_keyframes', bone: 'leg_l', replace: true, rotation: [{ time: 0, value: 0 }] }]);
    expect(animatorOf(r3.doc, 'animation.mob.walk', 'leg_l')['keyframes']).toHaveLength(1);
    // snapping 20: 0.05 s steps are exact.
    const r4 = run(mob(), [{ op: 'create_animation', name: 'tick', snapping: 20 }, { op: 'set_keyframes', bone: 'body', rotation: [{ time: 0.15, value: 0 }] }]);
    expect(r4.warnings).toEqual([]);
  });

  it('keeps Molang strings, stores numbers like Blockbench, and reports Molang that does not parse', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'idle', length: 2 },
      { op: 'set_keyframes', bone: 'body', rotation: [{ time: 0, value: [0.1 + 0.2, ' math.cos(q.anim_time * 180) * 3 ', 'math.sin('] }] },
    ]);
    expect(animatorOf(r.doc, 'idle', 'body')['keyframes'][0]['data_points'][0]).toEqual({ x: '0.3', y: 'math.cos(q.anim_time * 180) * 3', z: 'math.sin(' });
    expect(r.warnings.map((w) => w.message)).toEqual([expect.stringContaining('Molang "math.sin(" does not parse')]);
  });

  it('accepts pre/post values (two data points) and warns when one number fills a rotation', () => {
    const r = run(mob(), [{ op: 'create_animation', name: 'hit' }, { op: 'set_keyframes', bone: 'body', rotation: [{ time: 0.5, value: [0, 0, 0], post: [0, 0, 20] }, { time: 1, value: 15 }] }]);
    const kfs = animatorOf(r.doc, 'hit', 'body')['keyframes'] as Json[];
    expect(kfs[0]!['data_points']).toEqual([{ x: '0', y: '0', z: '0' }, { x: '0', y: '0', z: '20' }]);
    expect(kfs[1]!['data_points']).toEqual([{ x: '15', y: '15', z: '15' }]);
    expect(r.warnings.map((w) => w.message)).toEqual([expect.stringContaining('one value 15 was applied to x, y and z')]);
  });
});

describe('bone addressing', () => {
  it('a bone name shared by a group and its cube (add_tree mirror) means the group', () => {
    const doc = applyOps(
      createFromTemplate('bedrock_entity', { name: 'm', texture: false }),
      [{ op: 'add_tree', parent: 'root', mirror: 'x', nodes: [{ group: 'arm', origin: [4, 10, 0], children: [{ cube: 'arm', from: [3, 4, -1], to: [5, 10, 1] }] }] }],
      { validate: false },
    ).doc;
    const r = run(doc, [{ op: 'create_animation', name: 'wave' }, { op: 'set_keyframes', bone: 'arm_l', rotation: [{ time: 0, value: [0, 0, 20] }] }]);
    const group = doc.groups().find((g) => g.name === 'arm_l')!.uuid;
    expect(Object.keys(anims(r.doc)[0]!['animators'])).toEqual([group]);
  });
});

describe('errors and atomicity', () => {
  it('fails the whole batch on the first bad op, with its index; the input is untouched', () => {
    const doc = mob();
    const before = doc.revision();
    const e = fail(() => run(doc, [...WALK, { op: 'set_keyframes', bone: 'lge_l', rotation: [{ time: 0, value: 0 }] }]));
    expect(e).toMatchObject({ code: 'NOT_FOUND', opIndex: 2 });
    expect(e.candidates).toContain('root/leg_l');
    expect(doc.revision()).toBe(before);
    expect(doc.model.animations).toBeUndefined();
  });

  it('refuses cubes as bones (names the group), duplicate names, unknown ops, bad revisions', () => {
    const r = run(mob(), WALK);
    const cubeErr = fail(() => run(r.doc, [{ op: 'set_keyframes', bone: 'torso', rotation: [{ time: 0, value: 0 }] }]));
    expect(cubeErr.code).toBe('INVALID_OP');
    expect(cubeErr.message).toContain('not a bone');
    expect(cubeErr.candidates).toEqual(['root/body']);
    expect(fail(() => run(r.doc, [{ op: 'create_animation', name: 'animation.mob.walk' }])).message).toContain('already exists');
    expect(fail(() => run(r.doc, [{ op: 'update_animation', set: { name: 'x' } }, { op: 'create_animation', name: 'x' }])).opIndex).toBe(1);
    const unknown = fail(() => run(r.doc, [{ op: 'set_keyframe', bone: 'body' }]));
    expect(unknown.code).toBe('INVALID_OP');
    expect(unknown.candidates).toContain('set_keyframes');
    expect(fail(() => run(r.doc, WALK, { ifRevision: '000000000000' })).code).toBe('REVISION_MISMATCH');
  });

  it('refuses formats without an Animate mode and models saved before bbmodel 5.0', () => {
    const block = createFromTemplate('java_block', { name: 'b' });
    expect(fail(() => run(block, WALK)).code).toBe('UNSUPPORTED');
    const legacy = mob().toJSON();
    legacy.meta.format_version = '4.10';
    expect(fail(() => run(ModelDoc.fromModel(legacy), WALK)).message).toContain('before bbmodel 5.0');
  });
});

describe('update_animation / delete_animation', () => {
  it('renames, changes loop and fps, raises a too short length (reported)', () => {
    const r = run(run(mob(), WALK).doc, [{ op: 'update_animation', set: { name: 'animation.mob.walk2', loop: 'hold', length: 0.5, snapping: 30, override: true } }]);
    expect(anims(r.doc)[0]).toMatchObject({ name: 'animation.mob.walk2', loop: 'hold', length: 1, snapping: 30, override: true });
    expect(r.warnings.map((w) => w.message)).toEqual([expect.stringContaining('length 0.5 s raised to 1 s')]);
  });

  it('deletes, reports the names, and leaves no empty "animations" key behind a create + delete', () => {
    const r1 = run(mob(), [...WALK, { op: 'create_animation', name: 'idle' }]);
    const r2 = run(r1.doc, [{ op: 'delete_animation', animation: 'walk' }]);
    expect(anims(r2.doc).map((a) => a['name'])).toEqual(['idle']);
    expect(r2.removed).toEqual(['animation.mob.walk']);
    const r3 = run(mob(), [{ op: 'create_animation', name: 'tmp' }, { op: 'delete_animation', animation: 'tmp' }]);
    expect(r3.doc.model.animations).toBeUndefined();
    expect(r3.removed).toEqual([]);
  });

  it('copy_from starts a new animation as a copy with fresh uuids', () => {
    const r1 = run(mob(), WALK);
    const r2 = run(r1.doc, [{ op: 'create_animation', name: 'animation.mob.run', copy_from: 'walk', length: 0.5, loop: 'loop' }]);
    const [walk, runA] = anims(r2.doc);
    expect(runA!['uuid']).not.toBe(walk!['uuid']);
    const k1 = animatorOf(r2.doc, 'animation.mob.walk', 'leg_l')['keyframes'];
    const k2 = animatorOf(r2.doc, 'animation.mob.run', 'leg_l')['keyframes'];
    expect(k2.map((k: Json) => k['data_points'])).toEqual(k1.map((k: Json) => k['data_points']));
    expect(k2[0]['uuid']).not.toBe(k1[0]['uuid']);
    expect(runA!['length']).toBe(1); // raised: its keyframes go to 1 s
  });

  it('copy_from keeps the copied loop mode unless "loop" is given', () => {
    const r1 = run(mob(), [{ op: 'create_animation', name: 'kick', loop: 'hold' }]);
    const r2 = run(r1.doc, [{ op: 'create_animation', name: 'kick2', copy_from: 'kick' }, { op: 'create_animation', name: 'kick3', copy_from: 'kick', loop: 'once' }]);
    expect(anims(r2.doc).map((a) => [a['name'], a['loop']])).toEqual([['kick', 'hold'], ['kick2', 'hold'], ['kick3', 'once']]);
    expect(r2.changes[0]).toBe('create_animation "kick2" (hold, 24 fps) from "kick"');
  });
});

describe('remove_keyframes', () => {
  it('removes by bone, channel and time; drops emptied animators; reports a miss', () => {
    const r1 = run(mob(), [...WALK, { op: 'set_keyframes', bone: 'body', position: [{ time: 0, value: [0, 1, 0] }], rotation: [{ time: 0.5, value: [0, 10, 0] }] }]);
    const r2 = run(r1.doc, [{ op: 'remove_keyframes', bone: 'leg_l', times: [0.5] }]);
    expect(animatorOf(r2.doc, 'animation.mob.walk', 'leg_l')['keyframes'].map((k: Json) => k['time'])).toEqual([0, 1]);
    const r3 = run(r2.doc, [{ op: 'remove_keyframes', channel: 'position' }]);
    expect(animatorOf(r3.doc, 'animation.mob.walk', 'body')['keyframes'].map((k: Json) => k['channel'])).toEqual(['rotation']);
    const r4 = run(r3.doc, [{ op: 'remove_keyframes', bone: ['body'] }]);
    expect(animatorOf(r4.doc, 'animation.mob.walk', 'body')).toBeUndefined();
    expect(r4.changes).toEqual(['remove_keyframes "animation.mob.walk": 1 keyframe(s)']);
    expect(run(r4.doc, [{ op: 'remove_keyframes', times: [0.25] }]).warnings.map((w) => w.message)).toEqual([expect.stringContaining('matched no keyframe')]);
  });
});

describe('copy_keyframes', () => {
  const values = (doc: ModelDoc, bone: string, channel = 'rotation') =>
    (animatorOf(doc, 'animation.mob.walk', bone)['keyframes'] as Json[]).filter((k) => k['channel'] === channel).map((k) => [k['time'], k['data_points'][0]['x'], k['data_points'][0]['y'], k['data_points'][0]['z']]);

  it('shifts a closed loop by half the length: the opposite phase, with boundary keyframes', () => {
    const r = run(mob(), [...WALK, { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.5 }]);
    expect(values(r.doc, 'leg_r')).toEqual([[0, '-30', '0', '0'], [0.5, '30', '0', '0'], [1, '-30', '0', '0']]);
    expect(r.changes[2]).toBe('copy_keyframes "animation.mob.walk" leg_l → leg_r: rotation (offset 0.5 s (wrapped at 1 s))');
  });

  it('adds an interpolated keyframe at 0 (and the length) when no shifted keyframe lands there', () => {
    const r = run(mob(), [...WALK, { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.25 }]);
    // Source value at 0.75 s (linear between -30 and 30) = 0.
    expect(values(r.doc, 'leg_r')).toEqual([[0, '0', '0', '0'], [0.25, '30', '0', '0'], [0.75, '-30', '0', '0'], [1, '0', '0', '0']]);
  });

  it('mirrors left/right: rotation Y/Z and position X negated (Molang rewritten)', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'animation.mob.walk', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [10, 20, 'math.sin(q.anim_time * 360) * 5'] }], position: [{ time: 0, value: [1, 2, 3] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', mirror: true },
    ]);
    expect(values(r.doc, 'leg_r')).toEqual([[0, '10', '-20', '-math.sin(q.anim_time * 360) * 5']]);
    expect(values(r.doc, 'leg_r', 'position')).toEqual([[0, '-1', '2', '3']]);
  });

  it('copies from another animation, shifts once animations without wrapping, and refuses empty sources', () => {
    const r1 = run(mob(), [...WALK, { op: 'create_animation', name: 'animation.mob.kick', loop: 'once' }]);
    const r2 = run(r1.doc, [{ op: 'copy_keyframes', animation: 'kick', from_animation: 'walk', from: 'leg_l', to: 'leg_l', offset: -0.5 }]);
    const kick = (anims(r2.doc).find((a) => a['name'] === 'animation.mob.kick')!['animators'][r2.doc.resolve('leg_l')]['keyframes'] as Json[]).map((k) => k['time']);
    expect(kick).toEqual([0, 0.5]);
    expect(r2.warnings.map((w) => w.message)).toEqual([expect.stringContaining('shifted before 0 s were dropped (rotation @ 0)')]);
    expect(fail(() => run(r1.doc, [{ op: 'copy_keyframes', animation: 'walk', from: 'body', to: 'leg_r' }])).message).toContain('has no rotation/position/scale keyframes');
    expect(fail(() => run(r1.doc, [{ op: 'copy_keyframes', animation: 'walk', from: 'leg_l', to: 'leg_l' }])).message).toContain('onto itself');
  });
});

describe('buildAnimationEditOutput', () => {
  it('matches the output schema, lists tracks, and reports dry runs at the previous revision', () => {
    const r = run(mob(), [...WALK, { op: 'create_animation', name: 'empty' }]);
    const out = buildAnimationEditOutput(r, { dryRun: true });
    expect(() => AnimationEditOutput.parse({ file: 'm.bbmodel', ...out })).not.toThrow();
    expect(out.revision).toBe(out.previous_revision);
    expect(out.animations.map((a) => [a.name, a.keyframes, a.bones])).toEqual([['animation.mob.walk', 3, 1], ['empty', 0, 0]]);
    expect(out.animations[0]!.tracks).toBe('leg_l rotation: 0 [30,0,0], 0.5 [-30,0,0], 1 [30,0,0]');
    // The edited animations are linted: the empty one is reported.
    expect(out.warnings.map((w) => w.rule)).toEqual(['lint.anim_empty']);
    expect(out.warnings[0]!.message).toContain('animation_edit set_keyframes');
  });
});
