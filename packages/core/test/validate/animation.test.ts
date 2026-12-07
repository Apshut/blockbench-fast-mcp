import { describe, expect, it } from 'vitest';
import { ModelValidateOutput } from '../../src/contract/tools.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { RULES, lintNodes, validateModel } from '../../src/validate/index.js';
import { fixture } from '../helpers.js';
import { byRule } from './util.js';

type Json = Record<string, any>;

const ANIM_RULES = ['lint.anim_empty', 'lint.anim_target_missing', 'lint.anim_keyframe_time', 'lint.anim_non_finite', 'lint.anim_duplicate_keyframe'];

function creature(animations?: Json[]): ModelDoc {
  const m = JSON.parse(fixture('convert/animation/creature_animated.bbmodel')) as Json;
  if (animations) m['animations'] = animations;
  return ModelDoc.fromModel(m);
}
const groupUuid = (doc: ModelDoc, name: string) => doc.groups().find((g) => g.name === name)!.uuid;
const HEAD = groupUuid(creature(), 'head');
const kf = (channel: string, time: unknown, x: unknown = '0', extra: Json = {}) => ({ channel, data_points: [{ x, y: '0', z: '0' }], time, color: -1, interpolation: 'linear', ...extra });
const anim = (animators: Json, extra: Json = {}) => ({ uuid: '11111111-2222-4333-8444-555555555555', name: 'animation.t.a', loop: 'loop', override: false, length: 1, snapping: 24, animators, ...extra });
const animIssues = (doc: ModelDoc) => validateModel(doc, { rules: ANIM_RULES }).issues;

describe('animation rules', () => {
  it('are registered for every rule set with stable ids', () => {
    for (const id of ANIM_RULES) {
      const r = RULES.find((x) => x.id === id)!;
      expect(r.sets).toEqual(['java_block', 'java_item', 'bedrock_entity', 'generic']);
    }
    expect(RULES.find((r) => r.id === 'lint.anim_non_finite')!.defaultSeverity).toBe('error');
  });
  it('find nothing on the animated creature fixture', () => {
    expect(animIssues(creature())).toEqual([]);
  });
  it('are not run by lintNodes (model_edit fast lints)', () => {
    const doc = creature([anim({})]);
    expect(lintNodes(doc, [HEAD]).filter((i) => i.rule.startsWith('lint.anim_'))).toEqual([]);
  });
});

describe('lint.anim_empty', () => {
  it('flags an animation without keyframes, not one with a global-rotation animator', () => {
    const doc = creature([anim({}), anim({ [HEAD]: { name: 'head', type: 'bone', rotation_global: true } }, { name: 'animation.t.b' })]);
    const issues = byRule(animIssues(doc), 'lint.anim_empty');
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toContain('"animation.t.a"');
    expect(issues[0]!.suggested_ops).toBeUndefined();
    expect(issues[0]!.severity).toBe('warning');
  });
});

describe('lint.anim_target_missing', () => {
  it('flags bones and elements that are not in the model, only when they have keyframes', () => {
    const doc = creature([
      anim({
        [HEAD]: { name: 'head', type: 'bone', keyframes: [kf('rotation', 0)] },
        'deadbeef-0000-4000-8000-000000000001': { name: 'tail', type: 'bone', keyframes: [kf('rotation', 0)] },
        'deadbeef-0000-4000-8000-000000000002': { name: 'empty', type: 'bone' },
        wing: { name: 'wing', type: 'bone', keyframes: [kf('rotation', 0)] },
        'deadbeef-0000-4000-8000-000000000003': { name: 'target', type: 'null_object', keyframes: [kf('position', 0)] },
        Body: { type: 'bone', keyframes: [kf('rotation', 0)] },
      }),
    ]);
    const msgs = byRule(animIssues(doc), 'lint.anim_target_missing').map((i) => i.message);
    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toContain('bone "tail"');
    expect(msgs[1]).toContain('bone "wing"');
    expect(msgs[2]).toContain('null_object "target"');
    expect(msgs[2]).toContain('drops');
  });
  it('flags a uuid key that points at a cube instead of a group', () => {
    const doc = creature();
    const cube = doc.elements()[0]!.uuid;
    const d2 = creature([anim({ [cube]: { name: 'x', type: 'bone', keyframes: [kf('rotation', 0)] } })]);
    expect(byRule(animIssues(d2), 'lint.anim_target_missing')).toHaveLength(1);
  });
});

describe('lint.anim_keyframe_time', () => {
  it('flags keyframes outside 0..length on the bone node, and ignores length 0', () => {
    const doc = creature([
      anim({ [HEAD]: { name: 'head', type: 'bone', keyframes: [kf('rotation', 0), kf('rotation', 1), kf('rotation', 1.5), kf('position', -0.5)] } }),
      anim({ [HEAD]: { name: 'head', type: 'bone', keyframes: [kf('rotation', 3)] } }, { name: 'animation.t.b', length: 0 }),
    ]);
    const issues = byRule(animIssues(doc), 'lint.anim_keyframe_time');
    expect(issues).toHaveLength(1);
    expect(issues[0]!.path).toBe(doc.getNode(HEAD).path);
    expect(issues[0]!.id).toBe(doc.shortId(HEAD));
    expect(issues[0]!.message).toContain('rotation @ 1.5');
    expect(issues[0]!.message).toContain('position @ -0.5');
  });
  it('respects the scope like node issues do', () => {
    const doc = creature([anim({ [HEAD]: { name: 'head', type: 'bone', keyframes: [kf('rotation', 2)] } })]);
    const body = groupUuid(doc, 'leg_front_left');
    expect(byRule(validateModel(doc, { rules: ANIM_RULES, scope: [HEAD] }).issues, 'lint.anim_keyframe_time')).toHaveLength(1);
    expect(byRule(validateModel(doc, { rules: ANIM_RULES, scope: [body] }).issues, 'lint.anim_keyframe_time')).toHaveLength(0);
  });
});

describe('lint.anim_non_finite', () => {
  it('flags NaN / Infinity in lengths, times, values and bezier handles as errors', () => {
    const doc = creature([
      anim(
        {
          [HEAD]: {
            name: 'head',
            type: 'bone',
            keyframes: [
              kf('rotation', Infinity),
              kf('position', 0, 'Infinity'),
              kf('scale', 0.5, '1', { interpolation: 'bezier', bezier_left_value: [NaN, 0, 0] }),
              kf('rotation', 0.25, 'math.sin(q.anim_time)'),
            ],
          },
        },
        { length: NaN },
      ),
    ]);
    const issues = byRule(animIssues(doc), 'lint.anim_non_finite');
    expect(issues).toHaveLength(1);
    expect(issues[0]!.severity).toBe('error');
    expect(issues[0]!.message).toContain('length');
    expect(issues[0]!.message).toContain('head.rotation[0].time');
    expect(issues[0]!.message).toContain('head.position[1].data_points[0].x');
    expect(issues[0]!.message).toContain('head.scale[2].bezier_left_value');
    expect(issues[0]!.message).not.toContain('rotation[3]');
    expect(validateModel(doc).ok).toBe(false);
  });
});

describe('lint.anim_duplicate_keyframe', () => {
  it('flags keyframes of one channel that share an exported time code', () => {
    const doc = creature([
      anim({
        [HEAD]: { name: 'head', type: 'bone', keyframes: [kf('rotation', 0.3), kf('rotation', 0.31), kf('position', 0.3), kf('rotation', 0.5)] },
        effects: { name: 'Effects', type: 'effect', keyframes: [{ channel: 'timeline', time: 0, data_points: [{ script: 'a' }] }, { channel: 'timeline', time: 0, data_points: [{ script: 'b' }] }] },
      }),
    ]);
    const issues = byRule(animIssues(doc), 'lint.anim_duplicate_keyframe');
    expect(issues.map((i) => i.message)).toEqual([
      expect.stringContaining('head.rotation: several keyframes at 0.2917 s (2x)'),
      expect.stringContaining('Effects.timeline: several keyframes at 0.0 s (2x)'),
    ]);
    expect(issues[0]!.id).toBe(doc.shortId(HEAD));
    expect(issues[1]!.id).toBeUndefined();
  });
});

describe('validateModel output with animation issues', () => {
  it('stays valid against the model_validate output schema', () => {
    const doc = creature([anim({}), anim({ [HEAD]: { name: 'head', type: 'bone', keyframes: [kf('rotation', 2), kf('rotation', 2)] } }, { name: 'animation.t.b' })]);
    const out = validateModel(doc);
    expect(() => ModelValidateOutput.parse({ ...out })).not.toThrow();
    expect(out.issues.map((i) => i.rule)).toEqual(expect.arrayContaining(['lint.anim_empty', 'lint.anim_keyframe_time', 'lint.anim_duplicate_keyframe']));
  });
});
