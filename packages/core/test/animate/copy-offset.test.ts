/**
 * copy_keyframes with an offset on Molang values (the copy plays source(t - offset), wrapped in
 * loop animations) and keyframes stored off the frame grid (set/remove by their shown time).
 */
import { describe, expect, it } from 'vitest';
import { applyAnimationOps, evaluatePose, resolveAnimation } from '../../src/animate/index.js';
import type { AnimationOpT } from '../../src/contract/animation-ops.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { applyOps } from '../../src/ops/index.js';
import { createFromTemplate } from '../../src/templates/index.js';
import { validateModel } from '../../src/validate/index.js';

type Json = Record<string, any>;

function mob(): ModelDoc {
  const doc = createFromTemplate('bedrock_entity', { name: 'mob', texture: false });
  return applyOps(doc, [{ op: 'add_tree', parent: 'root', mirror: 'x', nodes: [{ group: 'leg', origin: [3, 8, 0], children: [{ cube: 'shin', from: [2, 0, -1], to: [4, 8, 1] }] }] }], { validate: false }).doc;
}

const run = (doc: ModelDoc, ops: unknown[]) => applyAnimationOps(doc, ops as AnimationOpT[]);
const keys = (doc: ModelDoc, bone: string, name = 'a'): Json[] => {
  const a = (doc.model.animations as Json[]).find((x) => x['name'] === name)!;
  return (a['animators'][doc.resolve(bone)]?.['keyframes'] ?? []) as Json[];
};
const rot = (doc: ModelDoc, bone: string) => keys(doc, bone).filter((k) => k['channel'] === 'rotation').map((k) => [k['time'], k['data_points'][0]['x']]);
const copyWarnings = (r: { warnings: Array<{ message: string }> }) => r.warnings.map((w) => w.message).filter((m) => m.startsWith('copy_keyframes'));

/**
 * Largest |copy(T) - sign * source(T - offset)| over a cycle, on one rotation axis. Loop: the
 * source time wraps into [0, L); otherwise T runs over [offset, offset + L].
 */
function phaseError(doc: ModelDoc, offset: number, opts: { axis?: number; sign?: number; loop?: boolean } = {}): number {
  const anim = resolveAnimation(doc, 'a');
  const L = anim.length;
  const axis = opts.axis ?? 0, sign = opts.sign ?? 1, loop = opts.loop ?? true;
  const src = doc.resolve('leg_l'), dst = doc.resolve('leg_r');
  let worst = 0;
  for (let i = 0; i <= 48; i++) {
    // Loop: 0 .. L, so both rebuilt boundary keyframes (0 and L) are reached.
    const T = loop ? (i / 48) * L : offset + (i / 48) * (L - offset);
    const s = loop ? (((T - offset) % L) + L) % L : T - offset;
    const copy = evaluatePose(doc, anim, T).pose.get(dst)!.rotation[axis]!;
    const expected = sign * evaluatePose(doc, anim, s).pose.get(src)!.rotation[axis]!;
    worst = Math.max(worst, Math.abs(copy - expected));
  }
  return worst;
}

const SINE = 'math.sin(q.anim_time*360)*30';

describe('copy_keyframes offset: Molang follows the shifted time', () => {
  it('a single sine keyframe plays half a cycle later (anim_time wrapped with math.mod)', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [SINE, 0, 0] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.5 },
    ]);
    expect(rot(r.doc, 'leg_r')).toEqual([[0.5, 'math.sin(math.mod(q.anim_time + 0.5, 1)*360)*30']]);
    expect(phaseError(r.doc, 0.5)).toBeLessThan(1e-6);
    expect(copyWarnings(r)).toEqual([]);
  });

  it('a closed sine loop keeps its swing and phase (boundary keyframes hold the shifted Molang)', () => {
    for (const offset of [0.5, 0.25, -0.25]) {
      const r = run(mob(), [
        { op: 'create_animation', name: 'a', length: 1 },
        { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [SINE, 0, 0] }, { time: 1, value: [SINE, 0, 0] }] },
        { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset },
      ]);
      expect(phaseError(r.doc, offset)).toBeLessThan(1e-6);
      expect(copyWarnings(r)).toEqual([]);
    }
  });

  it('splits a linear segment between a number and Molang exactly at the loop boundary', () => {
    const wave = '20 + math.sin(q.anim_time*720)*5';
    const r = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [wave, 0, 0] }, { time: 0.5, value: [-30, 0, 0] }, { time: 1, value: [wave, 0, 0] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.25 },
    ]);
    const shifted = '20 + math.sin(math.mod(q.anim_time + 0.75, 1)*720)*5';
    expect(rot(r.doc, 'leg_r')).toEqual([
      [0, `(-30) + ((${shifted}) - (-30)) * 0.5`],
      [0.25, shifted],
      [0.75, '-30'],
      [1, `(-30) + ((${shifted}) - (-30)) * 0.5`],
    ]);
    expect(phaseError(r.doc, 0.25)).toBeLessThan(1e-6);
  });

  it('evaluates constant Molang at the boundary instead of counting it as 0', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: ['10+10', 0, 0] }, { time: 0.5, value: [-30, 0, 0] }, { time: 1, value: ['10+10', 0, 0] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.25 },
    ]);
    expect(rot(r.doc, 'leg_r')).toEqual([[0, '-5'], [0.25, '10+10'], [0.75, '-30'], [1, '-5']]);
    expect(phaseError(r.doc, 0.25)).toBeLessThan(1e-6);
  });

  it('mirrors the shifted Molang (rotation Y negated) with the offset', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [0, SINE, 0] }, { time: 0.5, value: [0, 10, 0] }, { time: 1, value: [0, SINE, 0] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.25, mirror: true },
    ]);
    expect(phaseError(r.doc, 0.25, { axis: 1, sign: -1 })).toBeLessThan(1e-6);
  });

  it('shifts anim_time without wrapping in a once animation', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1, loop: 'once' },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [SINE, 0, 0] }, { time: 0.5, value: [-30, 0, 0] }, { time: 1, value: [SINE, 0, 0] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.25 },
    ]);
    expect(rot(r.doc, 'leg_r')[0]).toEqual([0.25, 'math.sin((q.anim_time - 0.25)*360)*30']);
    expect(phaseError(r.doc, 0.25, { loop: false })).toBeLessThan(1e-6);
  });

  it('reports a boundary it cannot split exactly (catmullrom) and still matches the source there', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', interpolation: 'catmullrom', rotation: [{ time: 0, value: [SINE, 0, 0] }, { time: 0.5, value: [-30, 0, 0] }, { time: 1, value: [SINE, 0, 0] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.25 },
    ]);
    expect(copyWarnings(r)).toEqual([expect.stringContaining('rotation (source value at 0.75 s)')]);
    const anim = resolveAnimation(r.doc, 'a');
    const copy0 = evaluatePose(r.doc, anim, 0).pose.get(r.doc.resolve('leg_r'))!.rotation[0]!;
    const src = evaluatePose(r.doc, anim, 0.75).pose.get(r.doc.resolve('leg_l'))!.rotation[0]!;
    expect(Math.abs(copy0 - src)).toBeLessThan(1e-3);
  });

  it('warns that query.life_time does not follow the offset', () => {
    const r = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: ['math.cos(q.life_time*360)*20', 0, 0] }] },
      { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.5 },
    ]);
    expect(copyWarnings(r)).toEqual([expect.stringContaining('query.life_time is copied unchanged')]);
  });
});

describe('keyframes stored off the frame grid', () => {
  const offGrid = () =>
    run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [0, 0, 0] }, { time: 0.125, value: [30, 0, 0] }, { time: 1, value: [0, 0, 0] }] },
      { op: 'update_animation', set: { snapping: 20 } }, // 0.125 is now between two 0.05 s frames
    ]).doc;
  const dupLint = (doc: ModelDoc) => validateModel(doc).issues.filter((i) => i.rule === 'lint.anim_duplicate_keyframe');

  it('remove_keyframes reaches a keyframe left off the grid by a snapping change', () => {
    const r = run(offGrid(), [{ op: 'remove_keyframes', bone: 'leg_l', times: [0.125] }]);
    expect(rot(r.doc, 'leg_l').map(([t]) => t)).toEqual([0, 1]);
    expect(r.warnings.map((w) => w.message)).not.toContainEqual(expect.stringContaining('matched no keyframe'));
  });

  it('set_keyframes replaces it (keeping its uuid) instead of adding a duplicate', () => {
    const doc = offGrid();
    const uuid = keys(doc, 'leg_l').find((k) => k['time'] === 0.125)!['uuid'];
    const r = run(doc, [{ op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0.125, value: [45, 0, 0] }] }]);
    expect(rot(r.doc, 'leg_l')).toEqual([[0, '0'], [0.15, '45'], [1, '0']]);
    expect(keys(r.doc, 'leg_l').find((k) => k['time'] === 0.15)!['uuid']).toBe(uuid);
    expect(r.warnings.filter((w) => w.rule === 'lint.anim_duplicate_keyframe')).toEqual([]);
  });

  it('an imported time like 0.333 is reached by its shown time', () => {
    const doc = offGrid();
    const k = keys(doc, 'leg_l').find((x) => x['time'] === 0.125)!;
    k['time'] = 0.333;
    (doc.model.animations as Json[])[0]!['snapping'] = 24;
    expect(rot(run(doc, [{ op: 'remove_keyframes', bone: 'leg_l', times: [0.3333] }]).doc, 'leg_l').map(([t]) => t)).toEqual([0, 1]);
    const set = run(doc, [{ op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0.333, value: [5, 0, 0] }] }]);
    expect(rot(set.doc, 'leg_l')).toEqual([[0, '0'], [1 / 3, '5'], [1, '0']]);
  });

  it('reports a requested time that reaches several stored keyframes on one frame', () => {
    const doc = run(mob(), [
      { op: 'create_animation', name: 'a', length: 1 },
      { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [0, 0, 0] }, { time: 1 / 24, value: [10, 0, 0] }, { time: 2 / 24, value: [20, 0, 0] }, { time: 1, value: [0, 0, 0] }] },
      { op: 'update_animation', set: { snapping: 10 } }, // 0 and 1/24 now share the 0 s frame
    ]).doc;
    const set = run(doc, [{ op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0.0417, value: [99, 0, 0] }] }]);
    expect(set.warnings.map((w) => w.message)).toContainEqual('leg_l.rotation @ 0 s: replaced 2 stored keyframes on the same 10 fps frame (0, 0.0417 s).');
    const removed = run(doc, [{ op: 'remove_keyframes', bone: 'leg_l', times: [0.0417] }]);
    expect(rot(removed.doc, 'leg_l').map(([t]) => t)).toEqual([2 / 24, 1]);
    expect(removed.warnings.map((w) => w.message)).toContainEqual(expect.stringContaining('one time removed several stored keyframes on the same 10 fps frame: leg_l.rotation @ 0.0417 s: 2 (0, 0.0417 s)'));
    // A time reaching one keyframe says nothing more.
    const single = run(doc, [{ op: 'remove_keyframes', bone: 'leg_l', times: [1] }, { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 2 / 24, value: [5, 0, 0] }] }]);
    expect(single.warnings.map((w) => w.message).filter((m) => /one time removed|replaced \d+ stored/.test(m))).toEqual([]);
  });

  it('the duplicate lint names times whose fix really removes the duplicates', () => {
    const doc = offGrid();
    const list = keys(doc, 'leg_l');
    list.push({ ...list.find((x) => x['time'] === 0.125)!, uuid: 'b5f3b0d2-0000-4000-8000-000000000001', time: 0.16 });
    const [issue] = dupLint(doc);
    expect(issue!.message).toContain('several keyframes at 0.15 s (2x) [stored at 0.125, 0.16]');
    expect(issue!.message).toContain('remove_keyframes times [0.15]');
    const removed = run(doc, [{ op: 'remove_keyframes', bone: 'leg_l', times: [0.15] }]);
    expect(rot(removed.doc, 'leg_l').map(([t]) => t)).toEqual([0, 1]);
    const replaced = run(doc, [{ op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0.15, value: [45, 0, 0] }] }]);
    expect(rot(replaced.doc, 'leg_l')).toEqual([[0, '0'], [0.15, '45'], [1, '0']]);
    expect(dupLint(replaced.doc)).toEqual([]);
  });
});
