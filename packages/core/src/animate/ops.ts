/**
 * Animation op engine (animation_edit): atomic application of a batch of animation ops on the
 * stored `animations[]` of a model, in the bbmodel layout Blockbench 5.2.4 saves
 * (`Animation.getUndoCopy(.., true)`: animators keyed by group uuid, keyframes with string data
 * points, grouped by channel). See ./README.md.
 */
import { newUuid } from '../bbmodel/uuid.js';
import type { IssueT } from '../contract/common.js';
import { BbmcpError, nearestNames, revisionMismatch } from '../contract/errors.js';
import { ANIMATION_CHANNELS, ANIMATION_OP_NAMES, AnimationOp, type AnimationChannel, type AnimationOpT, type KeyValueT, type KeyframeSpecT } from '../contract/animation-ops.js';
import type { AnimationEditOutputT, AnimationInfoT } from '../contract/tools.js';
import { DEFAULT_SNAPPING, loadAnimation, resolveBoneKey, usesLegacyKeyframes, type LoadedKeyframe } from '../convert/animation-data.js';
import { invertMolang, mergeMolang, snapTime } from '../convert/molang.js';
import { isRecord } from '../convert/shared.js';
import type { ModelDoc } from '../doc/model-doc.js';
import { lintAnimations } from '../validate/index.js';
import { checkMolang } from './molang-eval.js';
import { findAnimationIndex, interpolateChannel } from './pose.js';
import { animationInfo } from './tracks.js';

type Json = Record<string, unknown>;

/** Keyframes closer than this are the same keyframe (Blockbench `Keyframe.replaceOthers`). */
const SAME_TIME = 1e-4;

/** Formats with no Animate mode in Blockbench (`Format.animation_mode` false). */
const NO_ANIMATION_FORMATS = new Set(['java_block', 'bedrock_block', 'image']);

export interface AnimationOpsOptions {
  /** Fail with REVISION_MISMATCH before applying anything when the document is at another revision. */
  ifRevision?: string;
  /** The tool-level "animation" (default target of ops without one). */
  defaultAnimation?: string;
}

export interface AnimationOpsResult {
  /** A NEW document; the input is never mutated. */
  doc: ModelDoc;
  previousRevision: string;
  revision: string;
  applied: number;
  /** Uuids of the animations created or changed that still exist, in model order. */
  touched: string[];
  /** Names of deleted animations (that existed before the batch). */
  removed: string[];
  changes: string[];
  /** Adjustments (snapped times, raised lengths, empty selections) then animation lints of the touched animations. */
  warnings: IssueT[];
}

interface Ctx {
  work: ModelDoc;
  list: unknown[];
  defaultRef: string | undefined;
  /** Uuid of the animation created last in the batch. */
  lastCreated: string | undefined;
  touched: Set<string>;
  /** Uuids whose length was set explicitly (raised lengths are reported for those). */
  explicitLength: Set<string>;
  existedBefore: Set<string>;
  removed: string[];
  changes: string[];
  notices: IssueT[];
  legacy: boolean;
}

// ------------------------------------------------------------------ helpers

function notice(ctx: Ctx, message: string): void {
  ctx.notices.push({ rule: 'anim.adjusted', severity: 'warning', message });
}

function recordAt(ctx: Ctx, i: number): Json {
  return ctx.list[i] as Json;
}

function nameOf(rec: Json): string {
  return typeof rec['name'] === 'string' ? rec['name'] : '';
}

function uuidOf(rec: Json): string {
  if (typeof rec['uuid'] !== 'string' || !rec['uuid']) rec['uuid'] = newUuid();
  return rec['uuid'] as string;
}

/** The target animation of an op: its own ref, the tool-level ref, the last created, or the only one. */
function target(ctx: Ctx, ref: string | undefined): Json {
  const wanted = ref ?? ctx.defaultRef;
  if (wanted !== undefined) return recordAt(ctx, findAnimationIndex(ctx.list, wanted));
  if (ctx.lastCreated) {
    const rec = ctx.list.find((r) => isRecord(r) && r['uuid'] === ctx.lastCreated);
    if (rec) return rec as Json;
  }
  const recs = ctx.list.filter(isRecord);
  if (recs.length === 1) return recs[0]!;
  throw new BbmcpError('INVALID_OP', 'Which animation? Pass "animation".', {
    hint: recs.length ? `Animations: ${recs.map((r) => nameOf(r)).slice(0, 20).join(', ')}.` : 'Create one first with {op:"create_animation", name}.',
  });
}

function snappingOf(rec: Json): number {
  const s = typeof rec['snapping'] === 'number' && Number.isFinite(rec['snapping']) ? rec['snapping'] : DEFAULT_SNAPPING;
  return Math.max(10, Math.min(500, s));
}

/** Snaps a time to the animation frame rate (Blockbench `Timeline.snapTime`). */
function snap(rec: Json, time: number): number {
  return snapTime(time, snappingOf(rec));
}

function fmt(n: number): string {
  const r = Math.round(n * 1e4) / 1e4;
  return String(Object.is(r, -0) ? 0 : r);
}

function animators(rec: Json): Json {
  if (!isRecord(rec['animators'])) rec['animators'] = {};
  return rec['animators'] as Json;
}

function keyframesOf(animator: Json): Json[] {
  if (!Array.isArray(animator['keyframes'])) animator['keyframes'] = [];
  return animator['keyframes'] as Json[];
}

/**
 * Uuid of the group a node ref names. A name shared by a group and elements (add_tree mirror
 * names a group "leg_l" and its cube "leg_l") means the group: bones are groups.
 * @throws for elements and unknown names.
 */
function boneUuid(ctx: Ctx, ref: string): string {
  let u: string;
  try {
    u = ctx.work.resolve(ref);
  } catch (e) {
    if (!(e instanceof BbmcpError) || e.code !== 'AMBIGUOUS' || !e.candidates) throw e;
    const groups = e.candidates.map((c) => ctx.work.tryResolve(c)).filter((c): c is string => c !== undefined && ctx.work.getNode(c).kind === 'group');
    if (groups.length !== 1) throw e;
    u = groups[0]!;
  }
  const n = ctx.work.getNode(u);
  if (n.kind !== 'group') {
    const parent = n.parent ? ctx.work.getNode(n.parent) : undefined;
    throw new BbmcpError('INVALID_OP', `"${n.path}" is a ${n.type}, not a bone: animations move groups.`, {
      hint: parent ? `Animate its group "${parent.path}".` : 'Put it in a group (model_edit add_group + reparent) and animate the group.',
      ...(parent ? { candidates: [parent.path] } : {}),
    });
  }
  return u;
}

/** Key of the bone animator driving `group` (uuid key, or a legacy name key), if any. */
function findAnimatorKey(ctx: Ctx, rec: Json, group: string): string | undefined {
  const all = animators(rec);
  let found: string | undefined;
  for (const [key, value] of Object.entries(all)) {
    const type = isRecord(value) && typeof value['type'] === 'string' ? value['type'] : 'bone';
    if (key === 'effects' || type !== 'bone') continue;
    if (resolveBoneKey(ctx.work, key) === group) found = key; // the last one wins, as in Blockbench
  }
  return found;
}

function ensureAnimator(ctx: Ctx, rec: Json, group: string): Json {
  const all = animators(rec);
  const key = findAnimatorKey(ctx, rec, group);
  if (key !== undefined) {
    const a = all[key];
    if (isRecord(a)) return a;
    const upgraded: Json = { name: ctx.work.getNode(group).name, type: 'bone', rotation_global: false, keyframes: Array.isArray(a) ? a : [] };
    all[key] = upgraded;
    return upgraded;
  }
  const created: Json = { name: ctx.work.getNode(group).name, type: 'bone', rotation_global: false, keyframes: [] };
  all[group] = created;
  return created;
}

/** Stored axis value: numbers as Blockbench's `Merge.molang` writes them, strings trimmed. */
function axisString(v: number | string, where: string, ctx: Ctx): string {
  if (typeof v === 'number') return mergeMolang(v)!;
  const s = v.trim();
  const n = Number(s);
  if (s && Number.isFinite(n)) return s;
  const err = checkMolang(s);
  if (err) notice(ctx, `${where}: Molang "${s.length > 40 ? s.slice(0, 37) + '...' : s}" does not parse (${err}); previews use 0 and Blockbench may reject it.`);
  return s;
}

function dataPoint(value: KeyValueT, channel: AnimationChannel, where: string, ctx: Ctx): { x: string; y: string; z: string } {
  if (Array.isArray(value)) {
    return { x: axisString(value[0], where, ctx), y: axisString(value[1], where, ctx), z: axisString(value[2], where, ctx) };
  }
  if (channel !== 'scale' && typeof value === 'number' && value !== 0) {
    notice(ctx, `${where}: one value ${value} was applied to x, y and z.`);
  }
  const s = axisString(value, where, ctx);
  return { x: s, y: s, z: s };
}

/** A keyframe in Blockbench's bbmodel layout (`Keyframe.getUndoCopy(true)` key order). */
function keyframeJson(channel: AnimationChannel, time: number, points: Array<{ x: string; y: string; z: string }>, interpolation: string, uniform: boolean, uuid?: string): Json {
  const out: Json = { channel, data_points: points, uuid: uuid ?? newUuid(), time, color: -1 };
  if (channel === 'scale') out['uniform'] = uniform;
  out['interpolation'] = interpolation;
  return out;
}

/** Keeps keyframes grouped by channel (rotation, position, scale), each in stored order, like Blockbench's save. */
function regroup(list: Json[]): Json[] {
  return ANIMATION_CHANNELS.flatMap((c) => list.filter((k) => k['channel'] === c)).concat(list.filter((k) => !ANIMATION_CHANNELS.includes(k['channel'] as AnimationChannel)));
}

/** Drops bone animators left without keyframes (Blockbench saves only animators with keyframes). */
function pruneAnimators(rec: Json): void {
  const all = animators(rec);
  for (const [key, a] of Object.entries(all)) {
    if (isRecord(a) && Array.isArray(a['keyframes']) && a['keyframes'].length === 0 && !a['rotation_global'] && key !== 'effects') delete all[key];
  }
}

function latestTime(rec: Json): number {
  let max = 0;
  for (const a of Object.values(animators(rec))) {
    if (!isRecord(a) || !Array.isArray(a['keyframes'])) continue;
    for (const k of a['keyframes']) if (isRecord(k) && typeof k['time'] === 'number' && Number.isFinite(k['time'])) max = Math.max(max, k['time']);
  }
  return max;
}

function channels(sel: AnimationChannel | AnimationChannel[] | undefined): AnimationChannel[] {
  if (sel === undefined) return [...ANIMATION_CHANNELS];
  return Array.isArray(sel) ? [...new Set(sel)] : [sel];
}

function refs(r: string | string[]): string[] {
  return Array.isArray(r) ? r : [r];
}

function checkUniqueName(ctx: Ctx, name: string, except?: Json): void {
  const clash = ctx.list.find((r) => isRecord(r) && r !== except && nameOf(r) === name);
  if (clash) {
    throw new BbmcpError('INVALID_OP', `An animation named "${name}" already exists.`, {
      hint: 'Edit it (ops without create_animation address it), pick another name, or delete it first.',
    });
  }
}

// ------------------------------------------------------------------ ops

type Handler<T> = (ctx: Ctx, op: T) => string;
type OpOf<K extends AnimationOpT['op']> = Extract<AnimationOpT, { op: K }>;

const createAnimation: Handler<OpOf<'create_animation'>> = (ctx, op) => {
  checkUniqueName(ctx, op.name);
  let rec: Json;
  if (op.copy_from !== undefined) {
    rec = JSON.parse(JSON.stringify(recordAt(ctx, findAnimationIndex(ctx.list, op.copy_from)))) as Json;
    for (const a of Object.values(animators(rec))) {
      if (isRecord(a) && Array.isArray(a['keyframes'])) for (const k of a['keyframes']) if (isRecord(k)) k['uuid'] = newUuid();
    }
    rec['selected'] = false;
    rec['saved'] = false;
    rec['path'] = '';
  } else {
    rec = {
      uuid: '',
      name: op.name,
      loop: op.loop ?? 'loop',
      override: false,
      length: 0,
      snapping: DEFAULT_SNAPPING,
      selected: false,
      saved: false,
      path: '',
      scope: 0,
      anim_time_update: '',
      blend_weight: '',
      start_delay: '',
      loop_delay: '',
      animators: {},
    };
  }
  rec['uuid'] = newUuid();
  rec['name'] = op.name;
  if (op.loop !== undefined) rec['loop'] = op.loop;
  else if (rec['loop'] !== 'once' && rec['loop'] !== 'hold') rec['loop'] = 'loop';
  if (op.length !== undefined) rec['length'] = op.length;
  if (op.snapping !== undefined) rec['snapping'] = op.snapping;
  if (op.override !== undefined) rec['override'] = op.override;
  ctx.list.push(rec);
  const u = uuidOf(rec);
  ctx.lastCreated = u;
  ctx.touched.add(u);
  if (op.length !== undefined) ctx.explicitLength.add(u);
  return `create_animation "${op.name}" (${String(rec['loop'])}${op.length !== undefined ? `, ${fmt(op.length)} s` : ''}, ${snappingOf(rec)} fps)${op.copy_from ? ` from "${op.copy_from}"` : ''}`;
};

const updateAnimation: Handler<OpOf<'update_animation'>> = (ctx, op) => {
  const rec = target(ctx, op.animation);
  const old = nameOf(rec);
  const s = op.set;
  const parts: string[] = [];
  if (s.name !== undefined && s.name !== old) {
    checkUniqueName(ctx, s.name, rec);
    rec['name'] = s.name;
    parts.push(`name "${s.name}"`);
  }
  if (s.loop !== undefined) {
    rec['loop'] = s.loop;
    parts.push(`loop ${s.loop}`);
  }
  if (s.length !== undefined) {
    rec['length'] = s.length;
    ctx.explicitLength.add(uuidOf(rec));
    parts.push(`length ${fmt(s.length)} s`);
  }
  if (s.snapping !== undefined) {
    rec['snapping'] = s.snapping;
    parts.push(`${s.snapping} fps`);
  }
  if (s.override !== undefined) {
    rec['override'] = s.override;
    parts.push(`override ${s.override}`);
  }
  ctx.touched.add(uuidOf(rec));
  return `update_animation "${old}": ${parts.length ? parts.join(', ') : 'nothing to change'}`;
};

const deleteAnimation: Handler<OpOf<'delete_animation'>> = (ctx, op) => {
  const i = findAnimationIndex(ctx.list, op.animation);
  const rec = recordAt(ctx, i);
  const u = uuidOf(rec);
  ctx.list.splice(i, 1);
  ctx.touched.delete(u);
  if (ctx.lastCreated === u) ctx.lastCreated = undefined;
  if (ctx.existedBefore.has(u)) ctx.removed.push(nameOf(rec));
  return `delete_animation "${nameOf(rec)}"`;
};

const setKeyframes: Handler<OpOf<'set_keyframes'>> = (ctx, op) => {
  const rec = target(ctx, op.animation);
  const group = boneUuid(ctx, op.bone);
  const boneName = ctx.work.getNode(group).name;
  const animator = ensureAnimator(ctx, rec, group);
  let list = keyframesOf(animator).filter(isRecord);
  const parts: string[] = [];
  const snapped: string[] = [];
  for (const channel of ANIMATION_CHANNELS) {
    const track = op[channel];
    if (!track) continue;
    if (op.replace) list = list.filter((k) => k['channel'] !== channel);
    const seen = new Set<number>();
    for (const spec of track as KeyframeSpecT[]) {
      const time = snap(rec, spec.time);
      if (Math.abs(time - spec.time) > 1e-9) snapped.push(`${fmt(spec.time)}→${fmt(time)}`);
      const where = `${boneName}.${channel} @ ${fmt(time)} s`;
      if ([...seen].some((t) => Math.abs(t - time) < SAME_TIME)) notice(ctx, `${where}: several keyframes of the op fall on this time; the last one is kept.`);
      seen.add(time);
      const points = [dataPoint(spec.value, channel, where, ctx), ...(spec.post !== undefined ? [dataPoint(spec.post, channel, where, ctx)] : [])];
      const scalar = !Array.isArray(spec.value) && (spec.post === undefined || !Array.isArray(spec.post));
      const uniform = channel === 'scale' && scalar && points.every((p) => p.x === p.y && p.x === p.z);
      const interpolation = spec.interpolation ?? op.interpolation;
      const at = list.findIndex((k) => k['channel'] === channel && typeof k['time'] === 'number' && Math.abs(k['time'] - time) < SAME_TIME);
      if (at >= 0) {
        const old = list[at]!;
        list[at] = keyframeJson(channel, time, points, interpolation, uniform, typeof old['uuid'] === 'string' ? old['uuid'] : undefined);
      } else list.push(keyframeJson(channel, time, points, interpolation, uniform));
    }
    parts.push(`${channel} ${track.length}`);
  }
  animator['keyframes'] = regroup(list);
  if (snapped.length) {
    notice(ctx, `${nameOf(rec)}: ${boneName} keyframe times snapped to the ${snappingOf(rec)} fps grid: ${snapped.slice(0, 6).join(', ')}${snapped.length > 6 ? ', ...' : ''} (create_animation snapping: 20 gives 0.05 s steps).`);
  }
  ctx.touched.add(uuidOf(rec));
  return `set_keyframes "${nameOf(rec)}" ${boneName}: ${parts.join(', ')} keyframe(s) (${op.interpolation}${op.replace ? ', replaced' : ''})`;
};

const removeKeyframes: Handler<OpOf<'remove_keyframes'>> = (ctx, op) => {
  const rec = target(ctx, op.animation);
  const chans = channels(op.channel);
  const all = animators(rec);
  const groups = op.bone !== undefined ? new Set(refs(op.bone).map((r) => boneUuid(ctx, r))) : null;
  const times = op.times?.map((t) => snap(rec, t));
  let count = 0;
  for (const [key, a] of Object.entries(all)) {
    if (!isRecord(a) || key === 'effects') continue;
    const type = typeof a['type'] === 'string' ? a['type'] : 'bone';
    if (type !== 'bone') continue;
    if (groups) {
      const g = resolveBoneKey(ctx.work, key);
      if (!g || !groups.has(g)) continue;
    }
    const list = keyframesOf(a).filter(isRecord);
    const kept = list.filter((k) => {
      const hit =
        chans.includes(k['channel'] as AnimationChannel) &&
        (!times || (typeof k['time'] === 'number' && times.some((t) => Math.abs(t - (k['time'] as number)) < SAME_TIME)));
      return !hit;
    });
    count += list.length - kept.length;
    a['keyframes'] = kept;
  }
  pruneAnimators(rec);
  if (!count) notice(ctx, `remove_keyframes on "${nameOf(rec)}" matched no keyframe.`);
  ctx.touched.add(uuidOf(rec));
  return `remove_keyframes "${nameOf(rec)}": ${count} keyframe(s)`;
};

/** A copy of a stored keyframe at `time`, mirrored left/right when asked, with a new uuid. */
function copiedKeyframe(k: Json, time: number, mirror: boolean): Json {
  const c = JSON.parse(JSON.stringify(k)) as Json;
  c['uuid'] = newUuid();
  c['time'] = time;
  if (mirror) {
    const channel = c['channel'];
    const flip = channel === 'rotation' ? (['y', 'z'] as const) : channel === 'position' ? (['x'] as const) : [];
    const flipIdx = channel === 'rotation' ? [1, 2] : channel === 'position' ? [0] : [];
    if (Array.isArray(c['data_points'])) {
      for (const p of c['data_points']) {
        if (!isRecord(p)) continue;
        for (const axis of flip) {
          const v = p[axis];
          if (typeof v === 'string' || typeof v === 'number') p[axis] = String(invertMolang(typeof v === 'number' ? String(v) : v));
        }
      }
    }
    for (const h of ['bezier_left_value', 'bezier_right_value'] as const) {
      const vec = c[h];
      if (Array.isArray(vec)) for (const i of flipIdx) if (typeof vec[i] === 'number') vec[i] = -vec[i];
    }
  }
  return c;
}

/** Numeric value of a stored channel at time t (for a loop boundary keyframe), Molang as 0. */
function valueAt(ctx: Ctx, rec: Json, list: Json[], t: number): { x: string; y: string; z: string } {
  const loaded = loadAnimation(ctx.work, { ...rec, animators: { k: { type: 'bone', keyframes: list } } }, 0, false);
  const kfs: LoadedKeyframe[] = [...(loaded.animators[0]?.channels.values() ?? [])].flat();
  const v = interpolateChannel(kfs, t, 'loop', (kf, axis, dp) => {
    const i = dp ? Math.max(0, Math.min(dp, kf.data_points.length - 1)) : 0;
    const n = Number(kf.data_points[i]?.[(['x', 'y', 'z'] as const)[axis]!]);
    return Number.isFinite(n) ? n : 0;
  }) ?? [0, 0, 0];
  const s = (n: number) => mergeMolang(Math.round(n * 1e4) / 1e4)!;
  return { x: s(v[0]), y: s(v[1]), z: s(v[2]) };
}

const copyKeyframes: Handler<OpOf<'copy_keyframes'>> = (ctx, op) => {
  const rec = target(ctx, op.animation);
  const srcRec = op.from_animation !== undefined ? recordAt(ctx, findAnimationIndex(ctx.list, op.from_animation)) : rec;
  const from = boneUuid(ctx, op.from);
  const fromName = ctx.work.getNode(from).name;
  const srcKey = findAnimatorKey(ctx, srcRec, from);
  const srcAnimator = srcKey !== undefined ? animators(srcRec)[srcKey] : undefined;
  const srcList = isRecord(srcAnimator) ? keyframesOf(srcAnimator).filter(isRecord) : [];
  const chans = channels(op.channel).filter((c) => srcList.some((k) => k['channel'] === c));
  if (!chans.length) {
    throw new BbmcpError('INVALID_OP', `"${fromName}" has no ${channels(op.channel).join('/')} keyframes in "${nameOf(srcRec)}".`, {
      hint: 'Set keyframes on the source bone first (set_keyframes), or pick the bone that has them.',
    });
  }
  const targets = refs(op.to).map((r) => boneUuid(ctx, r));
  if (targets.includes(from) && srcRec === rec && op.offset === 0 && !op.mirror) {
    throw new BbmcpError('INVALID_OP', `Copying "${fromName}" onto itself changes nothing.`, { hint: 'Pass another bone in "to", an offset or mirror: true.' });
  }
  const loopLength = rec['loop'] === 'loop' ? (typeof rec['length'] === 'number' && rec['length'] > 0 ? rec['length'] : latestTime(srcRec)) : 0;
  const dropped: string[] = [];
  const perChannel = new Map<AnimationChannel, Json[]>();
  for (const channel of chans) {
    const src = srcList.filter((k) => k['channel'] === channel && typeof k['time'] === 'number').sort((a, b) => (a['time'] as number) - (b['time'] as number));
    const out: Json[] = [];
    const put = (k: Json) => {
      const i = out.findIndex((o) => Math.abs((o['time'] as number) - (k['time'] as number)) < SAME_TIME);
      if (i >= 0) out[i] = k;
      else out.push(k);
    };
    if (loopLength > 0 && op.offset !== 0) {
      const L = loopLength;
      const near = (a: number, b: number) => Math.abs(a - b) < SAME_TIME;
      const closed = src.some((k) => near(k['time'] as number, 0)) && src.some((k) => near(k['time'] as number, L));
      const base = closed ? src.filter((k) => !near(k['time'] as number, L)) : src;
      for (const k of base) {
        let t = ((((k['time'] as number) + op.offset) % L) + L) % L;
        t = snap(rec, t);
        if (near(t, L)) t = 0;
        put(copiedKeyframe(k, t, op.mirror));
      }
      if (closed) {
        if (!out.some((k) => near(k['time'] as number, 0))) {
          const at = (((0 - op.offset) % L) + L) % L;
          const first = copiedKeyframe(src[0]!, 0, false);
          first['data_points'] = [valueAt(ctx, srcRec, src, at)];
          const mirrored = copiedKeyframe(first, 0, op.mirror);
          put(mirrored);
        }
        const zero = out.find((k) => near(k['time'] as number, 0))!;
        put(copiedKeyframe(zero, L, false));
      }
    } else {
      for (const k of src) {
        const t = snap(rec, (k['time'] as number) + op.offset);
        if ((k['time'] as number) + op.offset < -SAME_TIME) {
          dropped.push(`${channel} @ ${fmt(k['time'] as number)}`);
          continue;
        }
        put(copiedKeyframe(k, t, op.mirror));
      }
    }
    out.sort((a, b) => (a['time'] as number) - (b['time'] as number));
    perChannel.set(channel, out);
  }
  const names: string[] = [];
  for (const g of targets) {
    const animator = ensureAnimator(ctx, rec, g);
    let list = keyframesOf(animator).filter(isRecord).filter((k) => !chans.includes(k['channel'] as AnimationChannel));
    for (const c of chans) list = list.concat(perChannel.get(c)!.map((k) => ({ ...(JSON.parse(JSON.stringify(k)) as Json), uuid: newUuid() })));
    animator['keyframes'] = regroup(list);
    names.push(ctx.work.getNode(g).name);
  }
  if (dropped.length) notice(ctx, `copy_keyframes: keyframes shifted before 0 s were dropped (${dropped.slice(0, 6).join(', ')}).`);
  ctx.touched.add(uuidOf(rec));
  const how = [op.offset ? `offset ${fmt(op.offset)} s${loopLength > 0 ? ` (wrapped at ${fmt(loopLength)} s)` : ''}` : '', op.mirror ? 'mirrored' : ''].filter(Boolean).join(', ');
  return `copy_keyframes "${nameOf(rec)}" ${fromName} → ${names.join(', ')}: ${chans.join(', ')}${how ? ` (${how})` : ''}`;
};

const HANDLERS: { [K in AnimationOpT['op']]: Handler<OpOf<K>> } = {
  create_animation: createAnimation,
  update_animation: updateAnimation,
  delete_animation: deleteAnimation,
  set_keyframes: setKeyframes,
  remove_keyframes: removeKeyframes,
  copy_keyframes: copyKeyframes,
};

function checkOp(raw: unknown): AnimationOpT {
  const r = AnimationOp.safeParse(raw);
  if (r.success) return r.data;
  const name = (raw as { op?: unknown } | null)?.op;
  if (typeof name !== 'string' || !(ANIMATION_OP_NAMES as string[]).includes(name)) {
    throw new BbmcpError('INVALID_OP', `Unknown animation op ${JSON.stringify(name)}.`, {
      hint: `Valid ops: ${ANIMATION_OP_NAMES.join(', ')}.`,
      candidates: typeof name === 'string' ? nearestNames(name, ANIMATION_OP_NAMES) : [],
    });
  }
  const issue = r.error.issues[0]!;
  const at = issue.path.length ? `"${issue.path.join('.')}"` : 'op';
  throw new BbmcpError('INVALID_OP', `${name}: ${at}: ${issue.message}`, { hint: 'Fix this field; see the animation_edit schema for the op.' });
}

function asOpError(e: unknown, index: number, op: string): BbmcpError {
  if (e instanceof BbmcpError) {
    const code = e.code === 'INVALID_ARGUMENT' ? 'INVALID_OP' : e.code;
    const message = e.message.startsWith(op) ? e.message : `${op}: ${e.message}`;
    return new BbmcpError(code, message, {
      ...(e.hint !== undefined ? { hint: e.hint } : {}),
      ...(e.candidates !== undefined ? { candidates: e.candidates } : {}),
      opIndex: index,
    });
  }
  return new BbmcpError('INTERNAL', `${op}: ${e instanceof Error ? e.message : String(e)}`, { opIndex: index });
}

/**
 * Applies a batch of animation ops ATOMICALLY on a clone of `doc` (the first failing op throws
 * with its `opIndex`; nothing is changed).
 *
 * Behaviour (normative; see contract/animation-ops.ts):
 * - Formats without an Animate mode (java_block, bedrock_block, image) are refused (UNSUPPORTED).
 * - Animations are addressed by name, by the last dotted part of the name, or by "#id"; ops
 *   without one use the tool-level animation, else the animation created last in the batch,
 *   else the only animation.
 * - Keyframe times snap to the animation frame rate (`Timeline.snapTime`); a keyframe of the same
 *   channel within 0.0001 s is replaced (keeping its uuid), as Blockbench's `replaceOthers`.
 *   Snapped times are reported. Values: numbers stored like `Merge.molang`, Molang strings kept
 *   (a parse failure is reported, not refused).
 * - Bone animators are keyed by the group uuid; keyframes stay grouped by channel. Animators left
 *   empty are dropped (Blockbench only saves animators with keyframes).
 * - copy_keyframes in a loop animation wraps shifted times into [0, length) (length, or the last
 *   source keyframe time when no length is set yet); a closed loop (keyframes at 0 and at the
 *   length) gets boundary keyframes at 0 and at the length again, the one at 0 interpolated from
 *   the source when no shifted keyframe lands there (Molang evaluated as 0 for that one).
 * - After the batch, every edited animation's length is raised to its last keyframe time (as
 *   Blockbench's `setLength`); a length given explicitly and raised is reported.
 *
 * @throws BbmcpError REVISION_MISMATCH | INVALID_OP | NOT_FOUND | AMBIGUOUS | UNSUPPORTED
 */
export function applyAnimationOps(doc: ModelDoc, ops: AnimationOpT[], options: AnimationOpsOptions = {}): AnimationOpsResult {
  const previousRevision = doc.revision();
  if (options.ifRevision !== undefined && options.ifRevision !== previousRevision) throw revisionMismatch(previousRevision, options.ifRevision);
  if (NO_ANIMATION_FORMATS.has(doc.format)) {
    throw new BbmcpError('UNSUPPORTED', `${doc.format} models have no animations in Blockbench (no Animate mode).`, {
      hint: 'Animate a Bedrock entity or a generic model (model_create template bedrock_entity or generic).',
    });
  }
  const work = doc.clone();
  const hadKey = Array.isArray(work.model.animations);
  const list: unknown[] = hadKey ? (work.model.animations as unknown[]) : [];
  const ctx: Ctx = {
    work,
    list,
    defaultRef: options.defaultAnimation,
    lastCreated: undefined,
    touched: new Set(),
    explicitLength: new Set(),
    existedBefore: new Set(list.filter(isRecord).map((r) => r['uuid']).filter((u): u is string => typeof u === 'string')),
    removed: [],
    changes: [],
    notices: [],
    legacy: usesLegacyKeyframes(work),
  };
  if (ctx.legacy) {
    throw new BbmcpError('UNSUPPORTED', `This model was saved by Blockbench before bbmodel 5.0 (format_version ${String(work.model.meta.format_version)}); its keyframes use the old axis convention.`, {
      hint: 'Open and save it once in Blockbench 5, then edit its animations.',
    });
  }
  ops.forEach((raw, index) => {
    const tag = typeof raw === 'object' && raw !== null ? (raw as { op?: unknown }).op : undefined;
    const name = typeof tag === 'string' ? tag : 'op';
    try {
      const op = checkOp(raw);
      ctx.changes.push((HANDLERS[op.op] as Handler<AnimationOpT>)(ctx, op));
    } catch (e) {
      throw asOpError(e, index, name);
    }
  });

  // Lengths: raised to the last keyframe, like Blockbench's setLength.
  const touched: string[] = [];
  const indices: number[] = [];
  list.forEach((r, i) => {
    if (!isRecord(r) || typeof r['uuid'] !== 'string' || !ctx.touched.has(r['uuid'])) return;
    pruneAnimators(r);
    if (!Object.keys(animators(r)).length) delete r['animators'];
    const last = latestTime(r);
    const length = typeof r['length'] === 'number' && Number.isFinite(r['length']) ? r['length'] : 0;
    if (last > length + 1e-9) {
      r['length'] = last;
      if (ctx.explicitLength.has(r['uuid'])) notice(ctx, `"${nameOf(r)}": length ${fmt(length)} s raised to ${fmt(last)} s, the time of its last keyframe (as Blockbench does).`);
    }
    touched.push(r['uuid']);
    indices.push(i);
  });
  if (hadKey || list.length) work.model.animations = list;
  work.touch();
  const warnings = [...ctx.notices, ...lintAnimations(work, indices)];
  return {
    doc: work,
    previousRevision,
    revision: work.revision(),
    applied: ops.length,
    touched,
    removed: ctx.removed,
    changes: ctx.changes,
    warnings,
  };
}

/** Result size caps. */
const MAX_WARNINGS = 50;

/**
 * The animation_edit structuredContent (without file/project): the touched animations with their
 * tracks, removed names, change lines and warnings. A dry run reports `revision` =
 * `previous_revision`.
 */
export function buildAnimationEditOutput(result: AnimationOpsResult, opts: { dryRun: boolean }): Omit<AnimationEditOutputT, 'file' | 'project'> {
  const animations: AnimationInfoT[] = result.touched.map((u) => animationInfo(result.doc, u, true));
  return {
    revision: opts.dryRun ? result.previousRevision : result.revision,
    previous_revision: result.previousRevision,
    dry_run: opts.dryRun,
    applied: result.applied,
    animations,
    ...(result.removed.length ? { removed: result.removed } : {}),
    changes: result.changes,
    warnings: result.warnings.slice(0, MAX_WARNINGS),
  };
}
