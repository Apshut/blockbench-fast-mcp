/**
 * Reading of the `.bbmodel` `animations[]` array the way Blockbench 5.2.4 loads it
 * (`Animation.prototype.extend`, `GeneralAnimator.addKeyframe`, `Keyframe.extend`,
 * `KeyframeDataPoint.extend` and the `Property` defaults), plus the bbmodel layout Blockbench writes
 * (`Animation.getUndoCopy(.., true)`). Shared by the Bedrock animation codec and the animation lints.
 *
 * Coordinate convention: since bbmodel format 5.0, keyframe values are stored in Blockbench's
 * display space; files older than 5.0 store position X and rotation X/Y negated (Blockbench converts
 * them on load). {@link loadAnimations} always returns 5.0-convention values.
 */
import { UUID_RE } from '../bbmodel/uuid.js';
import type { ModelDoc } from '../doc/model-doc.js';
import { bbClamp, exportMolang, invertMolang, mergeMolang, versionLess } from './molang.js';
import { isRecord } from './shared.js';

/** Channels of a bone animator (Blockbench `BoneAnimator.prototype.channels`, in this order). */
export const BONE_CHANNELS = ['rotation', 'position', 'scale'] as const;
/** Channels of the effects animator (`EffectAnimator.prototype.channels`). */
export const EFFECT_CHANNELS = ['particle', 'sound', 'timeline'] as const;
export type BoneChannel = (typeof BONE_CHANNELS)[number];
export type EffectChannel = (typeof EFFECT_CHANNELS)[number];

/** Blockbench's default animation snapping (setting `animation_snap`). */
export const DEFAULT_SNAPPING = 24;

/** One keyframe data point: x/y/z Molang strings for transform channels, effect fields otherwise. */
export interface DataPoint {
  x?: string;
  y?: string;
  z?: string;
  effect?: string;
  locator?: string;
  script?: string;
  file?: string;
  bind_to_actor?: unknown;
}

/** A keyframe as Blockbench holds it after loading. */
export interface LoadedKeyframe {
  channel: string;
  /** Transform channel (rotation / position / scale). */
  transform: boolean;
  time: number;
  interpolation: string;
  uniform?: boolean;
  data_points: DataPoint[];
  bezier_left_time: number[];
  bezier_left_value: number[];
  bezier_right_time: number[];
  bezier_right_value: number[];
}

/** An animator as Blockbench holds it after loading. */
export interface LoadedAnimator {
  /** Key in `animators` (group uuid, bone name, element uuid or "effects"). */
  key: string;
  /** 'bone', 'effect', or the element animator type ('null_object', 'armature_bone'...). */
  type: string;
  /** Stored animator name (used when the group no longer exists). */
  name: string | undefined;
  /** Group the bone animator drives (resolved like Blockbench: uuid key, else name, case-insensitive). */
  group: string | undefined;
  rotation_global: boolean;
  /** Generic-format option: rotations interpolate as quaternions (Blockbench `quaternion_interpolation`). */
  quaternion_interpolation: boolean;
  /** Keyframes per channel, in stored order. Only the channels the animator type supports. */
  channels: Map<string, LoadedKeyframe[]>;
  /** Keyframes Blockbench drops on load because the channel does not exist on this animator. */
  droppedChannels: string[];
}

/** An animation as Blockbench holds it after loading. */
export interface LoadedAnimation {
  index: number;
  uuid: string | undefined;
  name: string;
  loop: 'once' | 'loop' | 'hold';
  override: boolean;
  length: number;
  snapping: number;
  anim_time_update: string;
  blend_weight: string;
  start_delay: string;
  loop_delay: string;
  animators: LoadedAnimator[];
}

const TRANSFORM = new Set<string>(BONE_CHANNELS);

/** True when the stored keyframe values use the pre-5.0 convention (position X, rotation X/Y negated). */
export function usesLegacyKeyframes(doc: ModelDoc): boolean {
  const v = doc.model.meta.format_version;
  return typeof v === 'string' && versionLess(v, '5.0');
}

/** The raw `animations` array of the model (non-records are skipped by the readers). */
export function rawAnimations(doc: ModelDoc): unknown[] {
  const a = doc.model.animations;
  return Array.isArray(a) ? a : [];
}

function mergeNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && !Number.isNaN(value)) return value;
  if (value === undefined) return fallback;
  const n = parseFloat(String(value));
  return Number.isNaN(n) ? fallback : n;
}

function mergeString(value: unknown, fallback: string): string {
  if (value || typeof value === 'string') return String(value);
  return fallback;
}

function vec(value: unknown, fallback: number[]): number[] {
  return Array.isArray(value) ? value.map((v) => (typeof v === 'number' ? v : Number(v))) : fallback.slice();
}

/** Inverts the stored X (position, rotation) and Y (rotation) values: the bbmodel 4.x <-> 5.0 conversion. */
export function flipLegacyPoint(channel: string, dp: DataPoint): DataPoint {
  const out = { ...dp };
  if ((channel === 'position' || channel === 'rotation') && out.x) out.x = invertMolang(out.x);
  if (channel === 'rotation' && out.y) out.y = invertMolang(out.y);
  return out;
}

/** Default data point of a channel (Blockbench `KeyframeDataPoint` property defaults). */
export function defaultDataPoint(channel: string): DataPoint {
  if (TRANSFORM.has(channel)) {
    const d = channel === 'scale' ? '1' : '0';
    return { x: d, y: d, z: d };
  }
  if (channel === 'sound') return { effect: '', locator: '', file: '' };
  if (channel === 'particle') return { effect: '', locator: '', script: '', file: '', bind_to_actor: true };
  return { script: '' };
}

/** `KeyframeDataPoint.extend` for one stored point. */
export function mergeDataPoint(channel: string, raw: Record<string, unknown>, into?: DataPoint): DataPoint {
  const dp: DataPoint = into ?? defaultDataPoint(channel);
  const src: Record<string, unknown> = isRecord(raw['values']) ? { ...raw, ...raw['values'] } : raw;
  if (TRANSFORM.has(channel)) {
    for (const axis of ['x', 'y', 'z'] as const) {
      const m = mergeMolang(src[axis]);
      if (m !== undefined) dp[axis] = m;
    }
    return dp;
  }
  if (channel === 'sound' || channel === 'particle') {
    for (const key of ['effect', 'locator', 'file'] as const) if (src[key] !== undefined) dp[key] = mergeString(src[key], dp[key] ?? '');
  }
  if (channel === 'particle' || channel === 'timeline') {
    const m = mergeMolang(src['script']);
    if (m !== undefined) dp.script = m;
  }
  if (channel === 'particle' && src['bind_to_actor'] !== undefined) dp.bind_to_actor = src['bind_to_actor'];
  return dp;
}

function loadKeyframe(channel: string, raw: Record<string, unknown>, legacy: boolean): LoadedKeyframe {
  const transform = TRANSFORM.has(channel);
  const kf: LoadedKeyframe = {
    channel,
    transform,
    time: mergeNumber(raw['time'], 0),
    interpolation: mergeString(raw['interpolation'], 'linear'),
    data_points: [],
    bezier_left_time: vec(raw['bezier_left_time'], [-0.1, -0.1, -0.1]),
    bezier_left_value: vec(raw['bezier_left_value'], [0, 0, 0]),
    bezier_right_time: vec(raw['bezier_right_time'], [0.1, 0.1, 0.1]),
    bezier_right_value: vec(raw['bezier_right_value'], [0, 0, 0]),
  };
  if (channel === 'scale') kf.uniform = raw['uniform'] === undefined ? false : !!raw['uniform'];
  const points = Array.isArray(raw['data_points']) ? raw['data_points'] : [];
  if (points.length) {
    for (const p of points) kf.data_points.push(mergeDataPoint(channel, isRecord(p) ? p : {}));
  } else {
    kf.data_points.push(mergeDataPoint(channel, raw));
  }
  if (legacy && transform) {
    kf.data_points = kf.data_points.map((dp) => flipLegacyPoint(channel, dp));
    if (kf.interpolation === 'bezier') {
      if (channel === 'position' || channel === 'rotation') {
        kf.bezier_left_value[0] = -kf.bezier_left_value[0]!;
        kf.bezier_right_value[0] = -kf.bezier_right_value[0]!;
      }
      if (channel === 'rotation') {
        kf.bezier_left_value[1] = -kf.bezier_left_value[1]!;
        kf.bezier_right_value[1] = -kf.bezier_right_value[1]!;
      }
    }
  }
  if (kf.uniform && kf.data_points.some((d) => d.x != d.y || d.x != d.z)) kf.uniform = false;
  return kf;
}

/** Group a bone animator key refers to: a group uuid, else a group name (case-insensitive), like Blockbench. */
export function resolveBoneKey(doc: ModelDoc, key: string): string | undefined {
  if (UUID_RE.test(key)) {
    const n = doc.node(key);
    return n && n.kind === 'group' ? n.uuid : undefined;
  }
  const lower = key.toLowerCase();
  return doc.groups().find((g) => g.name.toLowerCase() === lower)?.uuid;
}

/** Element an element animator key refers to (uuid, else name, case-insensitive). */
export function resolveElementKey(doc: ModelDoc, key: string, type: string): string | undefined {
  if (UUID_RE.test(key)) {
    const n = doc.node(key);
    return n && n.kind !== 'group' ? n.uuid : undefined;
  }
  const lower = key.toLowerCase();
  return doc.elements().find((e) => e.type === type && e.name.toLowerCase() === lower)?.uuid;
}

/**
 * Loads one stored animation like Blockbench (`new Animation().extend(data)`): defaults, loop
 * validation, snapping clamped to 10..500, length clamped to 0..10000, animators keyed by uuid,
 * bone name or "effects", unknown channels dropped. Values come back in the 5.0 convention.
 */
export function loadAnimation(doc: ModelDoc, raw: Record<string, unknown>, index: number, legacy = usesLegacyKeyframes(doc)): LoadedAnimation {
  const loopRaw = raw['loop'];
  const loop = typeof loopRaw === 'string' && (loopRaw === 'once' || loopRaw === 'loop' || loopRaw === 'hold') ? loopRaw : 'once';
  let length = mergeNumber(raw['length'], 0);
  if (typeof raw['length'] === 'number') length = bbClamp(length, 0, 1e4);
  const molang = (key: string): string => mergeMolang(raw[key]) ?? '';
  const anim: LoadedAnimation = {
    index,
    uuid: typeof raw['uuid'] === 'string' ? raw['uuid'] : undefined,
    name: mergeString(raw['name'], ''),
    loop,
    override: raw['override'] === undefined ? false : !!raw['override'],
    length,
    snapping: bbClamp(mergeNumber(raw['snapping'], DEFAULT_SNAPPING), 10, 500),
    anim_time_update: molang('anim_time_update'),
    blend_weight: molang('blend_weight'),
    start_delay: molang('start_delay'),
    loop_delay: molang('loop_delay'),
    animators: [],
  };
  const animators = isRecord(raw['animators']) ? raw['animators'] : isRecord(raw['bones']) ? raw['bones'] : {};
  for (const [key, value] of Object.entries(animators)) {
    const blueprint: Record<string, unknown> = Array.isArray(value) ? { keyframes: value } : isRecord(value) ? value : {};
    const declared = typeof blueprint['type'] === 'string' ? blueprint['type'] : undefined;
    const type = key === 'effects' ? 'effect' : declared && declared !== 'bone' ? declared : 'bone';
    const animator: LoadedAnimator = {
      key,
      type,
      name: typeof blueprint['name'] === 'string' ? blueprint['name'] : undefined,
      group: type === 'bone' ? resolveBoneKey(doc, key) : undefined,
      rotation_global: type === 'bone' && !!blueprint['rotation_global'],
      quaternion_interpolation: !!blueprint['quaternion_interpolation'],
      channels: new Map(),
      droppedChannels: [],
    };
    const allowed: readonly string[] = type === 'effect' ? EFFECT_CHANNELS : type === 'bone' ? BONE_CHANNELS : type === 'null_object' ? ['position'] : BONE_CHANNELS;
    for (const c of allowed) animator.channels.set(c, []);
    const kfs = Array.isArray(blueprint['keyframes']) ? blueprint['keyframes'] : [];
    for (const k of kfs) {
      if (!isRecord(k)) continue;
      const channel = typeof k['channel'] === 'string' ? k['channel'] : typeof k['channel'] === 'number' ? allowed[k['channel']] : undefined;
      const list = channel === undefined ? undefined : animator.channels.get(channel);
      if (!list || channel === undefined) {
        animator.droppedChannels.push(String(k['channel']));
        continue;
      }
      list.push(loadKeyframe(channel, k, legacy));
    }
    anim.animators.push(animator);
  }
  return anim;
}

/** Loads every animation of the model (records only), in stored order. */
export function loadAnimations(doc: ModelDoc): LoadedAnimation[] {
  const legacy = usesLegacyKeyframes(doc);
  const out: LoadedAnimation[] = [];
  rawAnimations(doc).forEach((raw, i) => {
    if (isRecord(raw)) out.push(loadAnimation(doc, raw, i, legacy));
  });
  return out;
}

/** All keyframes of an animator (channel order, then stored order), as Blockbench's `animator.keyframes`. */
export function animatorKeyframes(a: LoadedAnimator): LoadedKeyframe[] {
  return [...a.channels.values()].flat();
}

/** `Keyframe.get(axis, data_point)`: the exported value of one axis (0 when unset). */
export function keyframeGet(kf: LoadedKeyframe, axis: 'x' | 'y' | 'z', dataPoint = 0): number | string {
  const i = dataPoint ? bbClamp(dataPoint, 0, kf.data_points.length - 1) : 0;
  const dp = kf.data_points[i];
  if (!dp || !dp[axis]) return kf.transform ? 0 : '';
  return exportMolang(dp[axis]);
}

/** `Keyframe.getArray(data_point)`. */
export function keyframeArray(kf: LoadedKeyframe, dataPoint = 0): (number | string)[] {
  return (['x', 'y', 'z'] as const).map((a) => {
    const v = keyframeGet(kf, a, dataPoint);
    return typeof v === 'string' ? v.replace(/\n/g, '') : v;
  });
}

const cubicBezier = (t: number, p0: number, p1: number, p2: number, p3: number): number => {
  const k = 1 - t;
  return k * k * k * p0 + 3 * k * k * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t * p3;
};

/**
 * `Keyframe.getBezierLerp(before, after, axis, alpha)`: THREE.CubicBezierCurve through the two
 * keyframes and their handles, sampled with getPoints(200), then linear between the two samples
 * closest in time. `calc(kf, axis, dataPoint)` gives a keyframe's numeric value.
 */
export function bezierLerpWith(
  before: LoadedKeyframe,
  after: LoadedKeyframe,
  axis: number,
  alpha: number,
  calc: (kf: LoadedKeyframe, axis: number, dataPoint: number) => number,
): number {
  const handle = (kf: LoadedKeyframe, v: number[]): number => (kf.interpolation !== 'bezier' ? 0 : v[axis] || 0);
  const vb = calc(before, axis, 1);
  const va = calc(after, axis, 0);
  const gap = after.time - before.time;
  const thb = bbClamp(handle(before, before.bezier_right_time), 0, gap);
  const tha = bbClamp(handle(after, after.bezier_left_time), -gap, 0);
  const p = [
    [before.time, vb],
    [before.time + thb, vb + handle(before, before.bezier_right_value)],
    [after.time + tha, va + handle(after, after.bezier_left_value)],
    [after.time, va],
  ] as const;
  const time = before.time + (after.time - before.time) * alpha;
  const pts: { x: number; y: number }[] = [];
  for (let d = 0; d <= 200; d++) {
    const t = d / 200;
    pts.push({ x: cubicBezier(t, p[0][0], p[1][0], p[2][0], p[3][0]), y: cubicBezier(t, p[0][1], p[1][1], p[2][1], p[3][1]) });
  }
  let closest = pts[0]!;
  let diffMin = Infinity;
  for (const q of pts) {
    const diff = Math.abs(q.x - time);
    if (diff < diffMin) {
      diffMin = diff;
      closest = q;
    }
  }
  let second = pts[0]!;
  diffMin = Infinity;
  for (const q of pts) {
    if (q === closest) continue;
    const diff = Math.abs(q.x - time);
    if (diff < diffMin) {
      diffMin = diff;
      second = q;
    }
  }
  const m = bbClamp((time - closest.x) / (second.x - closest.x), 0, 1);
  return closest.y + (second.y - closest.y) * m;
}

/** One line of the model_inspect `animations` list. */
export interface AnimationSummary {
  name: string;
  loop: 'once' | 'loop' | 'hold';
  /** Stored length in seconds (rounded to 1e-4). */
  length: number;
  /** Keyframes of every animator, effects included. */
  keyframes: number;
  /** Bone animators with at least one keyframe. */
  bones: number;
}

/** Compact summary of the model's animations, in model order (empty when it has none). */
export function summarizeAnimations(doc: ModelDoc): AnimationSummary[] {
  return loadAnimations(doc).map((a) => {
    let keyframes = 0;
    let bones = 0;
    for (const an of a.animators) {
      const n = animatorKeyframes(an).length;
      keyframes += n;
      if (an.type === 'bone' && n > 0) bones++;
    }
    return { name: a.name, loop: a.loop, length: Math.round(a.length * 1e4) / 1e4, keyframes, bones };
  });
}
