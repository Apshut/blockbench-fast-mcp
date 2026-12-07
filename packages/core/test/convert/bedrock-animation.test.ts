import { describe, expect, it } from 'vitest';
import { exportBedrockAnimation, importBedrockAnimation, BEDROCK_ANIMATION_FORMAT_VERSION } from '../../src/convert/index.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { catchError, fixture } from '../helpers.js';

type Json = Record<string, any>;

const animated = () => ModelDoc.parse(fixture('convert/animation/creature_animated.bbmodel'));
const expected = () => JSON.parse(fixture('convert/animation/creature_animated.animation.json')) as Json;
/** The creature without animations. */
const bare = () => {
  const m = JSON.parse(fixture('convert/animation/creature_animated.bbmodel')) as Json;
  delete m['animations'];
  return ModelDoc.fromModel(m);
};
const groupUuid = (doc: ModelDoc, name: string) => doc.groups().find((g) => g.name === name)!.uuid;

/** A bedrock doc with the creature bones and the given stored animations. */
function withAnimations(animations: Json[], meta?: Json): ModelDoc {
  const m = JSON.parse(fixture('convert/animation/creature_animated.bbmodel')) as Json;
  m['animations'] = animations;
  if (meta) Object.assign(m['meta'], meta);
  return ModelDoc.fromModel(m);
}
const kf = (channel: string, time: number, points: Json[], interpolation = 'linear', extra: Json = {}) => ({ channel, data_points: points, time, color: -1, interpolation, ...extra });
const xyz = (x: unknown, y: unknown, z: unknown) => ({ x: String(x), y: String(y), z: String(z) });
const anim = (animators: Json, extra: Json = {}) => ({ uuid: '11111111-2222-4333-8444-555555555555', name: 'animation.t.a', loop: 'loop', override: false, length: 1, snapping: 24, animators, ...extra });
const exportOne = (doc: ModelDoc) => (exportBedrockAnimation(doc).json as Json)['animations']['animation.t.a'] as Json;

describe('exportBedrockAnimation golden (creature walk / idle / attack)', () => {
  it('matches the JSON derived from Blockbench 5.2.4 compileAnimation, key order included', () => {
    const r = exportBedrockAnimation(animated());
    expect(r.json).toEqual(expected());
    expect(JSON.stringify(r.json)).toBe(JSON.stringify(expected()));
    expect(r.lossy).toEqual([]);
    expect(r.animations).toEqual(['animation.creature.walk', 'animation.creature.idle', 'animation.creature.attack']);
    expect((r.json as Json)['format_version']).toBe(BEDROCK_ANIMATION_FORMAT_VERSION);
  });
  it('exports a subset by name or uuid, in model order', () => {
    const doc = animated();
    const idleUuid = (doc.model.animations as Json[])[1]!['uuid'] as string;
    const r = exportBedrockAnimation(doc, { animations: ['animation.creature.attack', idleUuid] });
    expect(Object.keys((r.json as Json)['animations'])).toEqual(['animation.creature.idle', 'animation.creature.attack']);
  });
  it('rejects an unknown animation with candidates', () => {
    const e = catchError(() => exportBedrockAnimation(animated(), { animations: ['animation.creature.wlak'] }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.candidates).toContain('animation.creature.walk');
  });
  it('exports an empty animations object for a model without animations', () => {
    expect(exportBedrockAnimation(bare()).json).toEqual({ format_version: '1.8.0', animations: {} });
  });
});

describe('importBedrockAnimation round trip', () => {
  it('import(export(x)) exports the same JSON and maps bones to group uuids', () => {
    const json = exportBedrockAnimation(animated()).json;
    const r = importBedrockAnimation(json, bare());
    expect(r.lossy).toEqual([]);
    expect(r.animations).toEqual(['animation.creature.walk', 'animation.creature.idle', 'animation.creature.attack']);
    expect(exportBedrockAnimation(r.doc).json).toEqual(json);
    expect(JSON.stringify(exportBedrockAnimation(r.doc).json)).toBe(JSON.stringify(json));
    const walk = (r.doc.model.animations as Json[])[0]!;
    expect(Object.keys(walk['animators'])).toEqual([
      groupUuid(r.doc, 'leg_front_left'),
      groupUuid(r.doc, 'leg_front_right'),
      groupUuid(r.doc, 'body'),
      groupUuid(r.doc, 'head'),
      'effects',
    ]);
  });
  it('restores the stored keyframes: values, step and catmullrom interpolation, Molang', () => {
    const original = animated().model.animations as Json[];
    const back = importBedrockAnimation(exportBedrockAnimation(animated()).json, bare()).doc.model.animations as Json[];
    const strip = (a: Json) =>
      Object.fromEntries(
        Object.entries(a['animators'] as Json).map(([k, an]) => [
          k,
          (an['keyframes'] as Json[]).map((x) => ({ channel: x.channel, time: x.time, interpolation: x.interpolation, data_points: x.data_points })),
        ]),
      );
    // Blockbench's timeline export terminates scripts with ";" (compileBedrockKeyframe).
    const walkEffects = (original[0]!['animators'] as Json)['effects']['keyframes'] as Json[];
    walkEffects[1]!['data_points'][0].script = 'v.step = 1;';
    original.forEach((o, i) => {
      expect(back[i]!['name']).toBe(o['name']);
      expect(back[i]!['loop']).toBe(o['loop']);
      expect(back[i]!['length']).toBe(o['length']);
      expect(strip(back[i]!)).toEqual(strip(o));
    });
    // Blockbench re-derives snapping from the keyframe times (calculateSnappingFromKeyframes).
    expect(back.map((a) => a['snapping'])).toEqual([12, 10, 12]);
    expect(back[1]!['anim_time_update']).toBe('query.anim_time + query.delta_time');
    expect(back[1]!['blend_weight']).toBe('0.5');
    expect(back[2]!['override']).toBe(true);
    expect(back[2]!['start_delay']).toBe('0.1');
  });
  it('writes the bbmodel layout Blockbench saves (key order, effect data points)', () => {
    const back = importBedrockAnimation(exportBedrockAnimation(animated()).json, bare()).doc.model.animations as Json[];
    const walk = back[0]!;
    expect(Object.keys(walk)).toEqual([
      'uuid', 'name', 'loop', 'override', 'length', 'snapping', 'selected', 'saved', 'path', 'scope',
      'anim_time_update', 'blend_weight', 'start_delay', 'loop_delay', 'animators',
    ]);
    const head = walk['animators'][groupUuid(bare(), 'head')];
    expect(head).toMatchObject({ name: 'head', type: 'bone', rotation_global: false });
    expect(Object.keys(head['keyframes'][0])).toEqual(['channel', 'data_points', 'uuid', 'time', 'color', 'interpolation']);
    expect(walk['animators']['effects']['keyframes'].map((k: Json) => [k.channel, k.data_points])).toEqual([
      ['sound', [{ effect: 'mob.creature.step', locator: '', file: '' }]],
      ['timeline', [{ script: 'v.step = 1;' }]],
    ]);
    const scale = back[1]!['animators'][groupUuid(bare(), 'leg_back_left')]['keyframes'][0];
    expect(scale).toMatchObject({ channel: 'scale', uniform: true, data_points: [xyz(1.1, 1.1, 1.1)] });
  });
  it('leaves the input doc untouched', () => {
    const doc = bare();
    const rev = doc.revision();
    importBedrockAnimation(expected(), doc);
    expect(doc.revision()).toBe(rev);
    expect(doc.model.animations).toBeUndefined();
  });
});

describe('importBedrockAnimation details', () => {
  const file = (animations: Json) => ({ format_version: '1.8.0', animations });
  const firstAnim = (doc: ModelDoc) => (doc.model.animations as Json[]).at(-1)!;
  const keyframesOf = (a: Json, key: string) => a['animators'][key]['keyframes'] as Json[];

  it('keeps unknown bones under a new animator and reports them', () => {
    const r = importBedrockAnimation(file({ 'animation.t.a': { bones: { tail: { rotation: [10, 0, 0] } } } }), bare());
    expect(r.lossy.map((l) => l.step)).toEqual(['bone_not_in_model']);
    expect(r.lossy[0]!.detail).toContain('"tail"');
    const a = firstAnim(r.doc);
    const [key, animator] = Object.entries(a['animators'] as Json)[0]!;
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.doc.has(key)).toBe(false);
    expect(animator).toMatchObject({ name: 'tail', type: 'bone' });
    // Re-export keeps it under the stored name (reported as a missing target).
    const ex = exportBedrockAnimation(r.doc);
    expect((ex.json as Json)['animations']['animation.t.a']['bones']['tail']).toEqual({ rotation: [10, 0, 0] });
    expect(ex.lossy.map((l) => l.step)).toEqual(['animator_target_missing']);
  });
  it('matches bones case-insensitively', () => {
    const r = importBedrockAnimation(file({ 'animation.t.a': { bones: { HEAD: { position: [1, 2, 3] } } } }), bare());
    const a = firstAnim(r.doc);
    expect(keyframesOf(a, groupUuid(r.doc, 'head'))[0]!['data_points']).toEqual([xyz(-1, 2, 3)]);
  });
  it('negates position X and rotation X/Y (Molang rewritten), keeps scale; scalars apply to all axes unflipped', () => {
    const r = importBedrockAnimation(
      file({
        'animation.t.a': {
          bones: {
            head: { rotation: ['q.anim_time * 10', -5, 7], position: { '0.0': [1, 2, 3] }, scale: 2 },
            body: { rotation: 5 },
          },
        },
      }),
      bare(),
    );
    const a = firstAnim(r.doc);
    const head = keyframesOf(a, groupUuid(r.doc, 'head'));
    expect(head.map((k) => [k.channel, k.data_points[0]])).toEqual([
      ['rotation', xyz('-q.anim_time * 10', 5, 7)],
      ['position', xyz(-1, 2, 3)],
      ['scale', xyz(2, 2, 2)],
    ]);
    expect(head[2]!['uniform']).toBe(true);
    expect(keyframesOf(a, groupUuid(r.doc, 'body'))[0]!['data_points']).toEqual([xyz(5, 5, 5)]);
  });
  it('reads lerp_mode, pre/post pairs and detects step keyframes', () => {
    const r = importBedrockAnimation(
      file({
        'animation.t.a': {
          bones: {
            head: {
              rotation: {
                '0.0': [0, 0, 0],
                '0.5': { pre: [0, 0, 0], post: [10, 0, 0] },
                '1.0': { pre: [20, 0, 0], post: [30, 0, 0] },
                '1.5': { post: [1, 2, 3], lerp_mode: 'catmullrom' },
              },
            },
            body: { position: { post: [1, 1, 1], lerp_mode: 'catmullrom' } },
          },
        },
      }),
      bare(),
    );
    const a = firstAnim(r.doc);
    const head = keyframesOf(a, groupUuid(r.doc, 'head'));
    expect(head.map((k) => [k.time, k.interpolation, k.data_points.length])).toEqual([
      [0, 'step', 1],
      [0.5, 'linear', 1],
      [1, 'linear', 2],
      // Blockbench quirk (loadFile): once a step was detected in a channel, its last keyframe becomes step too.
      [1.5, 'step', 1],
    ]);
    expect(head[2]!['data_points']).toEqual([xyz(-20, 0, 0), xyz(-30, 0, 0)]);
    expect(keyframesOf(a, groupUuid(r.doc, 'body'))[0]).toMatchObject({ time: 0, interpolation: 'catmullrom', data_points: [xyz(-1, 1, 1)] });
  });
  it('maps loop values, Molang fields (multi-line) and relative_to', () => {
    const r = importBedrockAnimation(
      file({
        'animation.t.hold': { loop: 'hold_on_last_frame', animation_length: 2.5, anim_time_update: 'v.a = 1; v.b = 2;', bones: { head: { relative_to: { rotation: 'entity' }, rotation: [0, 0, 0.01] } } },
        'animation.t.once': { animation_length: 1 },
        'animation.t.loop': { loop: true, blend_weight: 0.25 },
      }),
      bare(),
    );
    const [hold, once, loop] = r.doc.model.animations as Json[];
    expect([hold!['loop'], once!['loop'], loop!['loop']]).toEqual(['hold', 'once', 'loop']);
    expect(hold!['length']).toBe(2.5);
    expect(hold!['anim_time_update']).toBe('v.a = 1;\nv.b = 2;');
    expect(loop!['blend_weight']).toBe('0.25');
    expect(hold!['animators'][groupUuid(r.doc, 'head')]['rotation_global']).toBe(true);
    expect(once!['animators']).toBeUndefined();
  });
  it('imports particle and sound effects with their fields', () => {
    const r = importBedrockAnimation(
      file({
        'animation.t.a': {
          particle_effects: { '0.25': [{ effect: 'smoke', locator: 'mouth', pre_effect_script: 'v.x = 1;', bind_to_actor: false }] },
          sound_effects: { '0.0': [{ effect: 'a' }, { effect: 'b', locator: 'l' }] },
          timeline: { '1.0': ['v.a = 1;', 'v.b = 2;'] },
        },
      }),
      bare(),
    );
    const effects = keyframesOf(firstAnim(r.doc), 'effects');
    expect(effects.map((k) => [k.channel, k.time, k.data_points])).toEqual([
      ['particle', 0.25, [{ effect: 'smoke', locator: 'mouth', script: 'v.x = 1;', file: '', bind_to_actor: false }]],
      ['sound', 0, [{ effect: 'a', locator: '', file: '' }, { effect: 'b', locator: 'l', file: '' }]],
      ['timeline', 1, [{ script: 'v.a = 1;\nv.b = 2;' }]],
    ]);
    const back = (exportBedrockAnimation(r.doc).json as Json)['animations']['animation.t.a'];
    expect(back['particle_effects']).toEqual({ '0.25': { effect: 'smoke', locator: 'mouth', bind_to_actor: false, pre_effect_script: 'v.x = 1;' } });
    expect(back['sound_effects']).toEqual({ '0.0': [{ effect: 'a' }, { effect: 'b', locator: 'l' }] });
    expect(back['timeline']).toEqual({ '1.0': ['v.a = 1;', 'v.b = 2;'] });
  });
  it('replaces a same-named animation in place (keeping its uuid) or appends in add mode', () => {
    const doc = animated();
    const walkUuid = (doc.model.animations as Json[])[0]!['uuid'];
    const json = file({ 'animation.creature.walk': { loop: true, bones: { head: { rotation: [1, 2, 3] } } } });
    const r = importBedrockAnimation(json, doc);
    expect(r.replaced).toEqual(['animation.creature.walk']);
    const list = r.doc.model.animations as Json[];
    expect(list).toHaveLength(3);
    expect(list[0]!['uuid']).toBe(walkUuid);
    expect(Object.keys(list[0]!['animators'])).toEqual([groupUuid(doc, 'head')]);
    const added = importBedrockAnimation(json, doc, { mode: 'add' });
    expect(added.replaced).toEqual([]);
    expect((added.doc.model.animations as Json[]).map((a) => a['name'])).toEqual([
      'animation.creature.walk', 'animation.creature.idle', 'animation.creature.attack', 'animation.creature.walk',
    ]);
  });
  it('imports a subset and stores the path', () => {
    const r = importBedrockAnimation(expected(), bare(), { animations: ['animation.creature.idle'], path: 'animations/creature.animation.json' });
    expect((r.doc.model.animations as Json[]).map((a) => [a['name'], a['path'], a['saved']])).toEqual([['animation.creature.idle', 'animations/creature.animation.json', true]]);
    // Without a source path the animation is not marked as saved to a file (ANIM-2).
    expect((importBedrockAnimation(expected(), bare()).doc.model.animations as Json[]).every((a) => a['saved'] === false)).toBe(true);
    const e = catchError(() => importBedrockAnimation(expected(), bare(), { animations: ['animation.creature.idel'] }));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.candidates).toContain('animation.creature.idle');
  });
  it('reports unsupported bone channels and unknown animation fields', () => {
    const r = importBedrockAnimation(file({ 'animation.t.a': { bones: { head: { rotation: [0, 0, 0], color: [1, 1, 1] } }, extra: 1 } }), bare());
    expect(r.lossy.map((l) => l.step)).toEqual(['unsupported_channel', 'animation_field_ignored']);
  });
  it('rejects files that are not animation files', () => {
    expect(catchError(() => importBedrockAnimation([], bare())).code).toBe('PARSE_ERROR');
    expect(catchError(() => importBedrockAnimation({ format_version: '1.10.0', animation_controllers: {} }, bare())).message).toMatch(/controller/i);
    expect(catchError(() => importBedrockAnimation({ format_version: '1.8.0' }, bare())).code).toBe('PARSE_ERROR');
  });
  it('writes the legacy (pre-5.0) convention into older models and reads it back', () => {
    const legacy = withAnimations([], { format_version: '4.10' });
    const r = importBedrockAnimation(file({ 'animation.t.a': { bones: { head: { rotation: [10, 20, 30], position: [1, 2, 3] } } } }), legacy);
    const head = keyframesOf(firstAnim(r.doc), groupUuid(legacy, 'head'));
    expect(head.map((k) => k.data_points[0])).toEqual([xyz(10, 20, 30), xyz(1, 2, 3)]);
    expect((exportBedrockAnimation(r.doc).json as Json)['animations']['animation.t.a']['bones']['head']).toEqual({ rotation: [10, 20, 30], position: [1, 2, 3] });
  });
});

describe('exportBedrockAnimation details', () => {
  it('rotation_global writes relative_to and keeps zero rotations off 0', () => {
    const head = (doc: ModelDoc) => groupUuid(doc, 'head');
    const base = withAnimations([]);
    const doc = withAnimations([anim({ [head(base)]: { name: 'head', type: 'bone', rotation_global: true, keyframes: [kf('rotation', 0, [xyz(0, 0, 0)])] } })]);
    expect(exportOne(doc)['bones']['head']).toEqual({ relative_to: { rotation: 'entity' }, rotation: [0, 0, 0.01] });
    const noKeys = withAnimations([anim({ [head(base)]: { name: 'head', type: 'bone', rotation_global: true } })]);
    expect(exportOne(noKeys)['bones']['head']).toEqual({ relative_to: { rotation: 'entity' }, rotation: [0, 0, 0.01] });
  });
  it('rounds every number to 5 decimals like Blockbench compileJSON, -0 written as 0 (ANIM-1)', () => {
    const head = groupUuid(withAnimations([]), 'head');
    const doc = withAnimations([anim({ [head]: { name: 'head', type: 'bone', keyframes: [kf('position', 0, [xyz(0.123456789, -0.5, 2.000001)]), kf('rotation', 0, [xyz(0.000001, 1 / 3, -2 / 3)])] } }, { blend_weight: '0.1234567' })]);
    const out = exportOne(doc);
    expect(out['bones']['head']).toEqual({ rotation: [0, -0.33333, -0.66667], position: [-0.12346, -0.5, 2] });
    expect(Object.is(out['bones']['head']['rotation'][0], -0)).toBe(false);
    expect(out['blend_weight']).toBe(0.12346);
  });
  it('loops an animation without length and keyframes, and drops the empty bones object', () => {
    const doc = withAnimations([anim({}, { loop: 'once', length: 0 })]);
    expect(exportOne(doc)).toEqual({ loop: true });
    const once = withAnimations([anim({}, { loop: 'once', length: 1, loop_delay: '2' })]);
    expect(exportOne(once)).toEqual({ animation_length: 1 });
    const looping = withAnimations([anim({}, { loop: 'loop', length: 1.234567, loop_delay: 'q.x', start_delay: '0' })]);
    expect(exportOne(looping)).toEqual({ loop: true, animation_length: 1.2346, start_delay: 0, loop_delay: 'q.x' });
  });
  it('snaps keyframe times to the animation snapping and keeps the last of colliding keyframes', () => {
    const base = withAnimations([]);
    const doc = withAnimations([
      anim({
        [groupUuid(base, 'head')]: {
          name: 'head',
          type: 'bone',
          keyframes: [kf('position', 0.3, [xyz(1, 0, 0)]), kf('position', 0.31, [xyz(2, 0, 0)]), kf('position', 0.75, [xyz(3, 0, 0)])],
        },
      }),
    ]);
    expect(exportOne(doc)['bones']['head']['position']).toEqual({ '0.2917': [-2, 0, 0], '0.75': [-3, 0, 0] });
  });
  it('reports non-bone animators, missing bones, dropped channels and name collisions', () => {
    const doc = withAnimations([
      anim({
        'deadbeef-0000-4000-8000-000000000001': { name: 'ghost', type: 'bone', keyframes: [kf('rotation', 0, [xyz(1, 0, 0)])] },
        'deadbeef-0000-4000-8000-000000000002': { name: 'target', type: 'null_object', keyframes: [kf('position', 0, [xyz(1, 0, 0)])] },
        head: { name: 'head', type: 'bone', keyframes: [kf('rotation', 0, [xyz(1, 0, 0)]), kf('color', 0, [xyz(1, 0, 0)])] },
      }),
      anim({}, { uuid: '99999999-2222-4333-8444-555555555555' }),
    ]);
    const r = exportBedrockAnimation(doc);
    expect(r.lossy.map((l) => l.step).sort()).toEqual(['animation_name_collision', 'animator_not_exported', 'animator_target_missing', 'unsupported_channel']);
    expect(Object.keys((r.json as Json)['animations'])).toEqual(['animation.t.a']);
  });
  it('bakes bezier segments into sampled linear keyframes like Blockbench', () => {
    const base = withAnimations([]);
    const bez = { bezier_linked: true, bezier_left_time: [-0.1, -0.1, -0.1], bezier_left_value: [0, 0, 0], bezier_right_time: [0.1, 0.1, 0.1], bezier_right_value: [0, 0, 0] };
    const doc = withAnimations([
      anim(
        {
          [groupUuid(base, 'head')]: {
            name: 'head',
            type: 'bone',
            keyframes: [kf('rotation', 0, [xyz(0, 0, 0)], 'bezier', bez), kf('rotation', 1, [xyz(90, 0, 0)], 'bezier', bez)],
          },
        },
        { snapping: 10 },
      ),
    ]);
    const r = exportBedrockAnimation(doc);
    expect(r.lossy.map((l) => l.step)).toEqual(['bezier_baked']);
    const rot = (r.json as Json)['animations']['animation.t.a']['bones']['head']['rotation'] as Json;
    const codes = Object.keys(rot);
    expect(codes[0]).toBe('0.0');
    expect(codes.at(-1)).toBe('1.0');
    expect(codes.length).toBeGreaterThan(3);
    const xs = codes.map((c) => rot[c][0] as number);
    // Rotation X is negated; the eased curve decreases monotonically from 0 to -90.
    for (let i = 1; i < xs.length; i++) expect(xs[i]!).toBeLessThanOrEqual(xs[i - 1]! + 1e-9);
    expect(xs.at(-1)).toBe(-90);
    // Symmetric handles: the curve passes through the middle at t = 0.5.
    if (rot['0.5']) expect(rot['0.5'][0]).toBeCloseTo(-45, 0);
  });
  it('reports Molang values inside baked bezier segments', () => {
    const base = withAnimations([]);
    const doc = withAnimations([
      anim({
        [groupUuid(base, 'head')]: {
          name: 'head',
          type: 'bone',
          keyframes: [kf('position', 0, [xyz('q.x', 0, 0)], 'bezier'), kf('position', 1, [xyz(1, 0, 0)], 'linear')],
        },
      }),
    ]);
    expect(exportBedrockAnimation(doc).lossy.map((l) => l.step)).toEqual(['bezier_molang_as_zero', 'bezier_baked']);
  });
  it('reads legacy (pre-5.0) stored values', () => {
    const base = withAnimations([]);
    const doc = withAnimations([anim({ [groupUuid(base, 'head')]: { name: 'head', type: 'bone', keyframes: [kf('rotation', 0, [xyz(10, 20, 30)])] } })], { format_version: '4.9' });
    expect(exportOne(doc)['bones']['head']).toEqual({ rotation: [10, 20, 30] });
  });
  it('accepts bone-name animator keys and pre-3.7 keyframe arrays', () => {
    const doc = withAnimations([anim({ Head: [kf('scale', 0, [xyz(2, 2, 2)])] })]);
    expect(exportOne(doc)['bones']['head']).toEqual({ scale: 2 });
  });
});
