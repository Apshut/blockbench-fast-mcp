/**
 * Pose evaluation: the bone offsets an animation gives at a timeline time, computed the way
 * Blockbench 5.2.4 previews one animation (js/animations/animation.js `Animation.time`,
 * timeline_animators.js `BoneAnimator.interpolate` / `displayFrame`, keyframe.js `getLerp`,
 * `getCatmullromLerp`, `getBezierLerp`, `calc`; animation_mode.js `stackAnimations`). See
 * ./README.md for the details kept and the known differences.
 */
import type { Vec3 } from '../bbmodel/types.js';
import { BbmcpError, nearestNames } from '../contract/errors.js';
import { bezierLerpWith, loadAnimation, rawAnimations, usesLegacyKeyframes, type LoadedAnimation, type LoadedKeyframe } from '../convert/animation-data.js';
import { isRecord } from '../convert/shared.js';
import type { BonePose, ModelDoc } from '../doc/model-doc.js';
import { evalMolang, type MolangContext, type MolangNotes } from './molang-eval.js';

/** Blockbench's keyframe time tolerance in `interpolate` (1/1200 s). */
const EPSILON = 1 / 1200;

const AXES = ['x', 'y', 'z'] as const;

// ------------------------------------------------------------------ animation lookup

/** Short display id of an animation uuid ("#" + first 8 hex chars). */
export function animationId(uuid: unknown): string {
  return typeof uuid === 'string' ? '#' + uuid.replace(/-/g, '').slice(0, 8).toLowerCase() : '#?';
}

/** The last dot-separated part of a name ("animation.fox.walk" → "walk"). */
function shortName(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1) : name;
}

/**
 * Index in the stored `animations` array of the animation `ref` names: the exact name; else a
 * unique animation whose last dotted part is `ref` ("walk" for "animation.fox.walk"); else "#id"
 * or an uuid (prefix of at least 8 hex chars).
 * @throws BbmcpError NOT_FOUND (with candidates) or AMBIGUOUS (several animations share the name).
 */
export function findAnimationIndex(raws: readonly unknown[], ref: string): number {
  const entries = raws.map((r, i) => ({ i, rec: isRecord(r) ? r : null })).filter((e): e is { i: number; rec: Record<string, unknown> } => e.rec !== null);
  const nameOf = (rec: Record<string, unknown>) => (typeof rec['name'] === 'string' ? rec['name'] : '');
  const pick = (hits: typeof entries, what: string): number | undefined => {
    if (hits.length === 1) return hits[0]!.i;
    if (hits.length > 1) {
      throw new BbmcpError('AMBIGUOUS', `${hits.length} animations ${what}.`, {
        hint: 'Address one by its id.',
        candidates: hits.map((h) => `${animationId(h.rec['uuid'])} (${nameOf(h.rec)})`),
      });
    }
    return undefined;
  };
  const a = ref.trim();
  const exact = pick(entries.filter((e) => nameOf(e.rec) === a), `are named "${a}"`);
  if (exact !== undefined) return exact;
  if (!a.startsWith('#')) {
    const bySuffix = pick(entries.filter((e) => shortName(nameOf(e.rec)) === a), `end with ".${a}"`);
    if (bySuffix !== undefined) return bySuffix;
  }
  const key = a.replace(/^#/, '').replace(/-/g, '').toLowerCase();
  if (key.length >= 8 && /^[0-9a-f]+$/.test(key)) {
    const byId = pick(entries.filter((e) => typeof e.rec['uuid'] === 'string' && e.rec['uuid'].replace(/-/g, '').toLowerCase().startsWith(key)), `have the id "${a}"`);
    if (byId !== undefined) return byId;
  }
  const names = entries.map((e) => nameOf(e.rec));
  throw new BbmcpError('NOT_FOUND', `No animation "${a}" in the model.`, {
    hint: names.length ? `Animations: ${names.slice(0, 20).join(', ')}.` : 'The model has no animations; create one with animation_edit {op:"create_animation"}.',
    candidates: nearestNames(a, [...names, ...names.map(shortName)]),
  });
}

/** Loads the animation `ref` names (see {@link findAnimationIndex}). */
export function resolveAnimation(doc: ModelDoc, ref: string): LoadedAnimation {
  const raws = rawAnimations(doc);
  const i = findAnimationIndex(raws, ref);
  return loadAnimation(doc, raws[i] as Record<string, unknown>, i, usesLegacyKeyframes(doc));
}

// ------------------------------------------------------------------ interpolation

type Calc = (kf: LoadedKeyframe, axis: number, dataPoint: number) => number;

/** `Keyframe.getLerp(other, axis, amount)` (numeric). */
function getLerp(a: LoadedKeyframe, b: LoadedKeyframe, axis: number, amount: number, calc: Calc): number {
  const thisDp = a.data_points.length > 1 && a.time < b.time ? 1 : 0;
  const otherDp = b.data_points.length > 1 && a.time > b.time ? 1 : 0;
  const v = calc(a, axis, thisDp);
  return v + (calc(b, axis, otherDp) - v) * amount;
}

/** three.js r129 `CatmullRom` (Interpolations.js). */
function catmullRom(t: number, p0: number, p1: number, p2: number, p3: number): number {
  const v0 = (p2 - p0) * 0.5;
  const v1 = (p3 - p1) * 0.5;
  const t2 = t * t;
  const t3 = t * t2;
  return (2 * p1 - 2 * p2 + v0 + v1) * t3 + (-3 * p1 + 3 * p2 - 2 * v0 - v1) * t2 + v0 * t + p1;
}

/** three.js r129 `SplineCurve.getPoint(t).y` over the values `ys`. */
function splineY(ys: readonly number[], t: number): number {
  const n = ys.length;
  const p = (n - 1) * t;
  const i = Math.floor(p);
  const w = p - i;
  const at = (k: number) => ys[Math.max(0, Math.min(n - 1, k))]!;
  return catmullRom(w, at(i === 0 ? i : i - 1), at(i), at(i > n - 2 ? n - 1 : i + 1), at(i > n - 3 ? n - 1 : i + 2));
}

/** `Keyframe.getCatmullromLerp(before_plus, before, after, after_plus, axis, alpha)`. */
function catmullromLerp(bp: LoadedKeyframe | undefined, b: LoadedKeyframe, a: LoadedKeyframe, ap: LoadedKeyframe | undefined, axis: number, alpha: number, calc: Calc): number {
  const ys: number[] = [];
  if (bp && b.data_points.length === 1) ys.push(calc(bp, axis, 1));
  ys.push(calc(b, axis, 1));
  ys.push(calc(a, axis, 0));
  if (ap && a.data_points.length === 1) ys.push(calc(ap, axis, 0));
  return splineY(ys, (alpha + (bp ? 1 : 0)) / (ys.length - 1));
}

/**
 * `BoneAnimator.interpolate(channel)` for one channel's keyframes (stored order) at animation time
 * `t`: [x, y, z], or null when the channel has no value (no keyframes). Formats with
 * `animation_loop_wrapping` do not exist among Blockbench's built-in Bedrock and generic formats,
 * so keyframes never wrap around the length here (catmullrom neighbours do, in loop animations).
 */
export function interpolateChannel(list: readonly LoadedKeyframe[], t: number, loop: LoadedAnimation['loop'], calc: Calc): Vec3 | null {
  let before: LoadedKeyframe | undefined;
  let after: LoadedKeyframe | undefined;
  for (const kf of list) {
    if (kf.time < t) {
      if (!before || kf.time > before.time) before = kf;
    } else if (!after || kf.time < after.time) after = kf;
  }
  let result: LoadedKeyframe | undefined;
  if (before && Math.abs(before.time - t) < EPSILON) result = before;
  else if (after && Math.abs(after.time - t) < EPSILON) result = after;
  else if (before && before.interpolation === 'step') result = before;
  else if (before && !after) result = before;
  else if (after && !before) result = after;
  else if (before && after) {
    const alpha = (t - before.time) / (after.time - before.time);
    const b = before, a = after;
    if (b.interpolation === 'linear' && (a.interpolation === 'linear' || a.interpolation === 'step')) {
      return [0, 1, 2].map((axis) => getLerp(b, a, axis, alpha, calc)) as Vec3;
    }
    if (b.interpolation === 'catmullrom' || a.interpolation === 'catmullrom') {
      const sorted = list.slice().sort((x, y) => x.time - y.time);
      const i = sorted.indexOf(b);
      let bp = sorted[i - 1];
      let ap = sorted[i + 2];
      if (loop === 'loop' && sorted.length >= 3) {
        bp ??= sorted[sorted.length - 2];
        ap ??= sorted[1];
      }
      return [0, 1, 2].map((axis) => catmullromLerp(bp, b, a, ap, axis, alpha, calc)) as Vec3;
    }
    if (b.interpolation === 'bezier' || a.interpolation === 'bezier') {
      return [0, 1, 2].map((axis) => bezierLerpWith(b, a, axis, alpha, calc)) as Vec3;
    }
    return null;
  }
  if (!result) return null;
  const kf = result;
  const dp = kf.time > t || Math.abs(kf.time - t) < EPSILON ? 0 : kf.data_points.length - 1;
  return [0, 1, 2].map((axis) => calc(kf, axis, dp)) as Vec3;
}

// ------------------------------------------------------------------ pose

/** `Animation.time`: the animation time shown at timeline time `T` (loop wraps, hold clamps). */
export function animationTime(anim: Pick<LoadedAnimation, 'length' | 'loop'>, T: number): number {
  if (!anim.length || anim.loop === 'once') return T;
  if (anim.loop === 'loop') return ((T - 0.001) % anim.length) + 0.001;
  return Math.min(T, anim.length);
}

/** The bone pose of one animation at one time, and what the preview could not reproduce. */
export interface PoseResult {
  /** Group uuid → offsets, for every animated bone with a value at this time. */
  pose: Map<string, BonePose>;
  /** Animation time actually shown (after loop wrapping / hold clamping). */
  animTime: number;
  /** True when a "once" animation is over at this time (Blockbench shows the rest pose). */
  ended: boolean;
  /** Short notes: Molang names evaluated as 0, animators not previewed. */
  notes: string[];
}

/**
 * Bone offsets of `anim` at timeline time `T`, like Blockbench's preview of that single
 * animation: a "once" animation past its length shows the rest pose; the animation time follows
 * `Animation.time`; each bone animator's channels are interpolated (Molang evaluated with
 * `query.anim_time` and `query.life_time`) and weighted by `blend_weight`. Only bone animators of
 * existing groups are posed; element animators (null objects, IK, armatures) are reported.
 */
export function evaluatePose(doc: ModelDoc, anim: LoadedAnimation, T: number): PoseResult {
  const notes = new Set<string>();
  const out: PoseResult = { pose: new Map(), animTime: animationTime(anim, T), ended: false, notes: [] };
  if (anim.loop === 'once' && T > anim.length && anim.length) {
    out.ended = true;
    out.notes.push(`"${anim.name}" plays once and is over at ${round(T)} s: rest pose`);
    return out;
  }
  const molang: MolangNotes = new Set();
  const ctx: MolangContext = { anim_time: out.animTime, life_time: T };
  const calc: Calc = (kf, axis, dataPoint) => {
    const i = dataPoint ? Math.max(0, Math.min(dataPoint, kf.data_points.length - 1)) : 0;
    return evalMolang(kf.data_points[i]?.[AXES[axis]!], ctx, molang);
  };
  const weight = anim.blend_weight ? Math.max(0, evalMolang(anim.blend_weight, ctx, molang)) : 1;
  let skipped = 0;
  let quaternion = 0;
  for (const a of anim.animators) {
    if (a.type !== 'bone') {
      if (a.type !== 'effect' && [...a.channels.values()].some((l) => l.length)) skipped++;
      continue;
    }
    if (!a.group || !doc.has(a.group)) continue;
    const rot = interpolateChannel(a.channels.get('rotation') ?? [], out.animTime, anim.loop, calc);
    const pos = interpolateChannel(a.channels.get('position') ?? [], out.animTime, anim.loop, calc);
    const scl = interpolateChannel(a.channels.get('scale') ?? [], out.animTime, anim.loop, calc);
    if (!rot && !pos && !scl && !a.rotation_global) continue;
    // Blockbench: Format.per_animator_rotation_interpolation (generic format) + the animator's flag.
    if (rot && a.quaternion_interpolation && doc.format === 'free') quaternion++;
    out.pose.set(a.group, {
      rotation: rot ? [rot[0] * weight, rot[1] * weight, rot[2] * weight] : [0, 0, 0],
      position: pos ? [pos[0] * weight, pos[1] * weight, pos[2] * weight] : [0, 0, 0],
      scale: scl ? (scl.map((v) => 1 + (v - 1) * weight || 0.00001) as Vec3) : [1, 1, 1],
      global: a.rotation_global,
    });
  }
  if (!doc.boneRig) notes.add(`${doc.format} has no bone rig: groups are not posed`);
  if (skipped) notes.add(`${skipped} animator(s) of null objects, locators or armature bones are not previewed`);
  if (quaternion) notes.add(`${quaternion} bone(s) use quaternion interpolation; previewed with Euler interpolation`);
  if (molang.size) notes.add(`Molang evaluated as 0: ${[...molang].slice(0, 5).join(', ')}${molang.size > 5 ? ', ...' : ''}`);
  out.notes = [...notes];
  return out;
}

/** One posed frame for rendering. */
export interface PoseFrame {
  /** Timeline time in seconds. */
  time: number;
  /** Read-only posed view of the document (see ModelDoc.posed). */
  doc: ModelDoc;
  pose: Map<string, BonePose>;
  /** Tile label suffix, e.g. "0.25s". */
  label: string;
}

/** Frames of `animation` at `times` (timeline seconds), plus the merged notes. */
export function poseFrames(doc: ModelDoc, animation: string, times: readonly number[]): { animation: LoadedAnimation; frames: PoseFrame[]; notes: string[] } {
  const anim = resolveAnimation(doc, animation);
  const notes = new Set<string>();
  const frames = times.map((time) => {
    const r = evaluatePose(doc, anim, time);
    for (const n of r.notes) notes.add(n);
    return { time, doc: doc.posed(r.pose), pose: r.pose, label: `${round(time)}s` };
  });
  return { animation: anim, frames, notes: [...notes] };
}

/** Evenly spaced preview times: loop 0, L/4, L/2, 3L/4; once/hold 0, L/3, 2L/3, L; [0] without length. */
export function previewTimes(anim: Pick<LoadedAnimation, 'length' | 'loop'>, count = 4): number[] {
  const L = anim.length;
  if (!(L > 0)) return [0];
  const out: number[] = [];
  const steps = anim.loop === 'loop' ? count : count - 1;
  for (let i = 0; i < count; i++) out.push(round((L * i) / steps));
  return out;
}

function round(n: number): number {
  const r = Math.round(n * 1e4) / 1e4;
  return Object.is(r, -0) ? 0 : r;
}
