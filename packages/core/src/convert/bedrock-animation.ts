/**
 * Bedrock animation (`.animation.json`) export and import, following Blockbench 5.2.4's codec
 * (js/formats/bedrock/bedrock_animation.js `compileAnimation` / `compileFile` / `loadFile`, and
 * js/animations/keyframe.js `compileBedrockKeyframe`). See ./README.md "Bedrock animations".
 *
 * Coordinate convention: Bedrock mirrors X. Blockbench (bbmodel 5.0) stores keyframes in display
 * space; the codec negates position X and rotation X/Y on export (`invertMolang`, which also
 * rewrites Molang expressions) and on import. Scale is unchanged.
 */
import { newUuid } from '../bbmodel/uuid.js';
import { BbmcpError, nearestNames } from '../contract/errors.js';
import type { ModelDoc } from '../doc/model-doc.js';
import {
  animatorKeyframes,
  BONE_CHANNELS,
  DEFAULT_SNAPPING,
  EFFECT_CHANNELS,
  flipLegacyPoint,
  keyframeArray,
  loadAnimations,
  mergeDataPoint,
  usesLegacyKeyframes,
  type DataPoint,
  type LoadedAnimation,
  type LoadedAnimator,
  type LoadedKeyframe,
} from './animation-data.js';
import { bbClamp, exportMolang, invertMolang, mergeMolang, roundTo, timecodeString } from './molang.js';
import { isRecord, LossyLog, parseError } from './shared.js';
import type { ImportResult, LossyStep } from './types.js';

type Json = Record<string, unknown>;

/** The `format_version` Blockbench writes in `.animation.json` files. */
export const BEDROCK_ANIMATION_FORMAT_VERSION = '1.8.0';

/** Options of {@link exportBedrockAnimation}. */
export interface BedrockAnimationExportOptions {
  /** Only these animations (names or uuids). Default: all, in model order. */
  animations?: string[];
}

/** Result of {@link exportBedrockAnimation}. */
export interface BedrockAnimationExportResult {
  /** `{ format_version: "1.8.0", animations: { <name>: {...} } }`, ready to pretty-print. */
  json: unknown;
  /** Names of the exported animations (keys of `json.animations`), in order. */
  animations: string[];
  lossy: LossyStep[];
}

/** Options of {@link importBedrockAnimation}. */
export interface BedrockAnimationImportOptions {
  /** Only these animation keys of the file. Default: all. */
  animations?: string[];
  /**
   * 'replace' (default): an animation of the model with the same name is replaced in place (its
   * uuid is kept). 'add': always appended, like Blockbench's File > Import (names may repeat).
   */
  mode?: 'replace' | 'add';
  /**
   * Stored as the animation `path` (Blockbench remembers the source file); a non-empty path also
   * stores `saved: true`, as Blockbench's own import does. Default "" (`saved: false`).
   */
  path?: string;
}

/** Result of {@link importBedrockAnimation}. */
export interface BedrockAnimationImportResult extends ImportResult {
  /** Imported animation names, in file order. */
  animations: string[];
  /** Names that replaced an existing animation. */
  replaced: string[];
}

// ====================================================================== export

const flipArray = (channel: string, arr: (number | string)[]): (number | string)[] => {
  if (channel === 'position') arr[0] = invertMolang(arr[0]!);
  if (channel === 'rotation') {
    arr[0] = invertMolang(arr[0]!);
    arr[1] = invertMolang(arr[1]!);
  }
  return arr;
};

/** `Keyframe.getPreviousKeyframe`: the latest keyframe of the channel strictly before `kf`. */
function previousKeyframe(list: LoadedKeyframe[], kf: LoadedKeyframe): LoadedKeyframe | undefined {
  return list.filter((k) => k.time < kf.time).sort((a, b) => b.time - a.time)[0];
}

/** `Keyframe.compileBedrockKeyframe` for one keyframe of `list` (its channel). */
function compileKeyframe(kf: LoadedKeyframe, list: LoadedKeyframe[]): unknown {
  const ch = kf.channel;
  if (kf.transform) {
    if (kf.interpolation === 'catmullrom') {
      const previous = previousKeyframe(list, kf);
      const includePre = (!previous && kf.time > 0) || (!!previous && previous.interpolation !== 'catmullrom');
      return {
        pre: includePre ? flipArray(ch, keyframeArray(kf, 0)) : undefined,
        post: flipArray(ch, keyframeArray(kf, includePre ? 1 : 0)),
        lerp_mode: kf.interpolation,
      };
    }
    if (kf.data_points.length === 1) {
      const previous = previousKeyframe(list, kf);
      if (previous && previous.interpolation === 'step') {
        return { pre: flipArray(ch, keyframeArray(previous, 1)), post: flipArray(ch, keyframeArray(kf)) };
      }
      return flipArray(ch, keyframeArray(kf));
    }
    return { pre: flipArray(ch, keyframeArray(kf, 0)), post: flipArray(ch, keyframeArray(kf, 1)) };
  }
  if (ch === 'timeline') {
    let scripts: string[] = [];
    for (const dp of kf.data_points) if (dp.script) scripts.push(...dp.script.split('\n'));
    scripts = scripts.filter((s) => !!s.replace(/[\n\s;.]+/g, ''));
    scripts = scripts.map((line) => (/;\s*$/.test(line) || line.startsWith('/') ? line : line + ';'));
    return scripts.length <= 1 ? scripts[0] : scripts;
  }
  const points: Json[] = [];
  for (const dp of kf.data_points) {
    if (!dp.effect) continue;
    let script = ch === 'particle' ? dp.script || undefined : undefined;
    if (script && !script.replace(/[\n\s;.]+/g, '')) script = undefined;
    if (script && !/;$/.test(script)) script += ';';
    points.push({
      effect: dp.effect,
      locator: dp.locator || undefined,
      bind_to_actor: ch === 'particle' && dp.bind_to_actor == false ? false : undefined,
      pre_effect_script: script,
    });
  }
  return points.length <= 1 ? points[0] : points;
}

/** `Keyframe.calc` for plain numbers; Molang expressions are reported and evaluated as 0. */
function calcNumeric(kf: LoadedKeyframe, axis: number, dataPoint: number, onMolang: () => void): number {
  const i = dataPoint ? bbClamp(dataPoint, 0, kf.data_points.length - 1) : 0;
  const raw = kf.data_points[i]?.[(['x', 'y', 'z'] as const)[axis]!];
  if (raw === undefined || raw.trim() === '') return 0;
  const n = Number(raw);
  if (Number.isFinite(n)) return n;
  onMolang();
  return 0;
}

const bez = (t: number, p0: number, p1: number, p2: number, p3: number): number => {
  const k = 1 - t;
  return k * k * k * p0 + 3 * k * k * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t * p3;
};

/** `Keyframe.getBezierLerp` (THREE.CubicBezierCurve sampled with getPoints(200), then nearest-pair lerp). */
function bezierLerp(before: LoadedKeyframe, after: LoadedKeyframe, axis: number, alpha: number, onMolang: () => void): number {
  const handle = (kf: LoadedKeyframe, v: number[]): number => (kf.interpolation !== 'bezier' ? 0 : v[axis] || 0);
  const vb = calcNumeric(before, axis, 1, onMolang);
  const va = calcNumeric(after, axis, 0, onMolang);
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
    pts.push({ x: bez(t, p[0][0], p[1][0], p[2][0], p[3][0]), y: bez(t, p[0][1], p[1][1], p[2][1], p[3][1]) });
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

/** Bakes the bezier segment kf -> next into `channelTag` like `compileAnimation` (sampling + pruning). */
function bakeBezier(anim: LoadedAnimation, channel: string, kf: LoadedKeyframe, next: LoadedKeyframe, channelTag: Json, timecode: string, onMolang: () => void): void {
  const interval = 1 / anim.snapping;
  const values: Record<string, number[]> = {};
  for (let time = kf.time + interval; time < next.time + interval / 2; time += interval) {
    const itc = timecodeString(time, anim.snapping);
    const lerp = (time - kf.time) / (next.time - kf.time);
    const value = [0, 1, 2].map((axis) => bezierLerp(kf, next, axis, lerp, onMolang));
    if (channel === 'position' || channel === 'rotation') value[0] = -value[0]!;
    if (channel === 'rotation') value[1] = -value[1]!;
    values[itc] = value;
  }
  const codes = Object.keys(values);
  let skipped = 0;
  const threshold = channel === 'scale' ? 0.005 : channel === 'rotation' ? 0.1 : 0.01;
  codes.forEach((itc, ti) => {
    const value = values[itc]!;
    const last = (values[codes[ti - 1]!] ?? channelTag[timecode]) as Record<number, unknown>;
    const nextValue = values[codes[ti + 1]!];
    if (!nextValue) return;
    let maxDiff = 0;
    let irrelevant = true;
    for (let axis = 0; axis < value.length; axis++) {
      const val = value[axis]!;
      // JS arithmetic on whatever `last` holds (a compiled keyframe may be a {pre, post} object -> NaN).
      const diff = Math.abs(Number(last[axis]) - val - (val - nextValue[axis]!));
      maxDiff = Math.max(maxDiff, diff);
      if (!(diff < threshold)) {
        irrelevant = false;
        break;
      }
    }
    if (irrelevant && skipped < bbClamp(2 * (threshold / maxDiff), 0, 12)) {
      skipped++;
    } else {
      channelTag[itc] = value;
      skipped = 0;
    }
  });
}

/** Blockbench `Animation.getMaxLength`. */
function maxLength(anim: LoadedAnimation): number {
  let len = anim.length || 0;
  for (const a of anim.animators) {
    let kfs = animatorKeyframes(a);
    if (kfs.some((k) => k.interpolation === 'catmullrom')) kfs = kfs.slice().sort((x, y) => x.time - y.time);
    kfs.forEach((kf, i) => {
      if (kf.interpolation === 'catmullrom' && i === kfs.length - 1) return;
      len = Math.max(len, kf.time);
    });
  }
  return len;
}

function boneLabel(doc: ModelDoc, a: LoadedAnimator): string | undefined {
  return a.group ? doc.getNode(a.group).name : a.name;
}

/** `compileAnimation` for one animation. */
function compileAnimation(doc: ModelDoc, anim: LoadedAnimation, lossy: LossyLog): Json {
  const tag: Json = {};
  if (anim.loop === 'hold') tag['loop'] = 'hold_on_last_frame';
  else if (anim.loop === 'loop' || maxLength(anim) === 0) tag['loop'] = true;
  if (anim.length) tag['animation_length'] = roundTo(anim.length, 4);
  if (anim.override) tag['override_previous_animation'] = true;
  if (anim.anim_time_update) tag['anim_time_update'] = exportMolang(anim.anim_time_update);
  if (anim.blend_weight) tag['blend_weight'] = exportMolang(anim.blend_weight);
  if (anim.start_delay) tag['start_delay'] = exportMolang(anim.start_delay);
  if (anim.loop_delay && tag['loop']) tag['loop_delay'] = exportMolang(anim.loop_delay);
  const bones: Json = {};
  tag['bones'] = bones;
  const where = `"${anim.name}"`;
  const noted = new Set<string>();
  const noteOnce = (step: string, what: string, item: string): void => {
    if (noted.has(step + '|' + item)) return;
    noted.add(step + '|' + item);
    lossy.note(step, what, item);
  };
  const onMolang = (bone: string, channel: string) => () =>
    noteOnce('bezier_molang_as_zero', 'bezier curves are baked by sampling; Molang values were evaluated as 0 (Blockbench evaluates them with its Molang parser)', `${where} ${bone}.${channel}`);
  const boneOwner = new Map<string, string>();

  for (const a of anim.animators) {
    for (const c of a.droppedChannels) lossy.note('unsupported_channel', 'keyframes on channels the animator does not have are ignored (Blockbench drops them on load)', `${where} ${a.name ?? a.key}: "${c}"`);
    const keyframes = animatorKeyframes(a);
    if (!keyframes.length && !a.rotation_global) continue;
    if (a.type === 'effect') {
      for (const [channel, out] of [['sound', 'sound_effects'], ['particle', 'particle_effects'], ['timeline', 'timeline']] as const) {
        const list = a.channels.get(channel)!;
        list.sort((x, y) => x.time - y.time);
        for (const kf of list) {
          const target = (tag[out] ??= {}) as Json;
          target[timecodeString(kf.time, anim.snapping)] = compileKeyframe(kf, list);
        }
      }
      continue;
    }
    if (a.type !== 'bone') {
      lossy.note('animator_not_exported', 'animators of non-bone elements have no Bedrock equivalent and are skipped (as in Blockbench)', `${where} ${a.type} "${a.name ?? a.key}"`);
      continue;
    }
    let name = boneLabel(doc, a);
    if (!a.group) {
      lossy.note('animator_target_missing', 'the animated bone is not in the model; exported under the animator\'s stored name', `${where} "${name ?? a.key}"`);
    }
    if (name === undefined) name = a.key;
    const prevOwner = boneOwner.get(name);
    if (prevOwner !== undefined) lossy.note('bone_name_collision', 'two animators write the same bone name; the later one wins', `${where} "${name}"`);
    boneOwner.set(name, a.key);
    const boneTag: Json = {};
    bones[name] = boneTag;
    if (a.rotation_global) {
      boneTag['relative_to'] = { rotation: 'entity' };
      boneTag['rotation'] = [0, 0, 0.01];
    }
    for (const channel of BONE_CHANNELS) {
      const stored = a.channels.get(channel);
      if (!stored?.length) continue;
      const channelTag: Json = {};
      boneTag[channel] = channelTag;
      const sorted = stored.slice().sort((x, y) => x.time - y.time);
      sorted.forEach((kf, i) => {
        const timecode = timecodeString(kf.time, anim.snapping);
        channelTag[timecode] = compileKeyframe(kf, stored);
        const compiled = channelTag[timecode];
        if (a.rotation_global && channel === 'rotation' && Array.isArray(compiled) && compiled.every((v) => v === 0)) compiled[2] = 0.01;
        const next = sorted[i + 1];
        if (next && (kf.interpolation === 'bezier' || next.interpolation === 'bezier')) {
          bakeBezier(anim, channel, kf, next, channelTag, timecode, onMolang(name!, channel));
          noteOnce('bezier_baked', 'Bedrock has no bezier interpolation; curves were baked into linear keyframes at the animation snapping (as Blockbench does)', `${where} ${name}.${channel}`);
        }
      });
      const codes = Object.keys(channelTag);
      const first = stored[0]!;
      if (codes.length === 1 && first.data_points.length === 1 && first.interpolation !== 'catmullrom') {
        const single = channelTag[codes[0]!];
        boneTag[channel] = channel === 'scale' && Array.isArray(single) && single.every((v) => v === single[0]) ? single[0] : single;
      }
    }
  }
  if (hasIkTargets(doc, anim)) {
    lossy.note('ik_not_sampled', 'inverse kinematics is baked by Blockbench from its live preview; IK chains were not sampled', where);
  }
  if (!Object.keys(bones).length) delete tag['bones'];
  return tag;
}

function hasIkTargets(doc: ModelDoc, anim: LoadedAnimation): boolean {
  const ikNulls = new Set(doc.elements().filter((e) => e.type === 'null_object' && (e.data as { ik_target?: unknown }).ik_target).map((e) => e.uuid));
  if (!ikNulls.size) return false;
  return anim.animators.some((a) => a.type === 'null_object' && ikNulls.has(a.key) && (a.channels.get('position')?.length ?? 0) > 0);
}

function pickAnimations(all: LoadedAnimation[], wanted: string[] | undefined): LoadedAnimation[] {
  if (!wanted) return all;
  const out: LoadedAnimation[] = [];
  for (const w of wanted) {
    const hits = all.filter((a) => a.name === w || a.uuid === w);
    if (!hits.length) {
      const names = all.map((a) => a.name);
      throw new BbmcpError('NOT_FOUND', `No animation "${w}" in the model.`, {
        hint: names.length ? 'Animations: ' + names.join(', ') : 'The model has no animations.',
        candidates: nearestNames(w, names),
      });
    }
    for (const h of hits) if (!out.includes(h)) out.push(h);
  }
  return all.filter((a) => out.includes(a));
}

/**
 * Exports the model's animations as a Bedrock `.animation.json` document, exactly as Blockbench
 * 5.2.4's "Export Animations" writes them (`format_version` "1.8.0", keys = animation names
 * verbatim, e.g. "animation.creature.walk").
 *
 * - Animation: `loop` (true for loop, or when the animation has no length and no keyframe;
 *   "hold_on_last_frame" for hold), `animation_length` (rounded to 4 decimals, omitted when 0),
 *   `override_previous_animation`, `anim_time_update`, `blend_weight`, `start_delay`, `loop_delay`
 *   (only when looping). Numeric Molang strings are written as numbers.
 * - Bones by group name; keyframe keys are the snapped time with 4 decimals ("0.0", "0.5").
 *   Position X and rotation X/Y are negated (Molang expressions rewritten). linear -> plain array;
 *   step -> the following keyframe gets `{pre, post}`; catmullrom -> `{pre?, post, lerp_mode}`;
 *   two data points -> `{pre, post}`; bezier -> sampled at the animation snapping and pruned. A
 *   channel with one keyframe collapses to its value (uniform scale to one number).
 *   `rotation_global` -> `relative_to: {rotation: "entity"}`.
 * - Effects: `sound_effects`, `particle_effects`, `timeline`.
 * - Lossy (reported): animators of other elements, missing bones, unsupported channels, bezier
 *   baking, IK, duplicate animation or bone names.
 *
 * @throws BbmcpError NOT_FOUND when a requested animation does not exist.
 */
export function exportBedrockAnimation(doc: ModelDoc, opts: BedrockAnimationExportOptions = {}): BedrockAnimationExportResult {
  const lossy = new LossyLog();
  const all = loadAnimations(doc);
  const chosen = pickAnimations(all, opts.animations);
  if (doc.format === 'java_block') lossy.note('format_without_animations', 'Java block/item models have no animation mode; animations were exported from the stored data', `"${doc.name}"`);
  const animations: Json = {};
  const names: string[] = [];
  for (const anim of chosen) {
    if (Object.prototype.hasOwnProperty.call(animations, anim.name)) {
      lossy.note('animation_name_collision', 'animation names are the file keys; a later animation with the same name replaces the earlier one', `"${anim.name}"`);
    } else names.push(anim.name);
    animations[anim.name] = compileAnimation(doc, anim, lossy);
  }
  // JSON round trip as Blockbench's writer (compileJSON): drops undefined members, rounds every
  // number to 5 decimals, -0 becomes 0, NaN and Infinity become null (ANIM-1).
  const json = JSON.parse(JSON.stringify({ format_version: BEDROCK_ANIMATION_FORMAT_VERSION, animations }, compileJsonNumber)) as unknown;
  return { json, animations: names, lossy: lossy.steps() };
}

/**
 * JSON.stringify replacer with the number rule of Blockbench's compileJSON
 * (`Math.round(n * 1e5) / 1e5`, NaN -> null): exported animation files carry the same values as
 * the app's "Export Animations".
 */
export function compileJsonNumber(_key: string, value: unknown): unknown {
  if (typeof value !== 'number') return value;
  if (!Number.isFinite(value)) return null;
  const r = Math.round(value * 1e5) / 1e5;
  return Object.is(r, -0) ? 0 : r;
}

// ====================================================================== import

function multilinify(v: unknown): unknown {
  return typeof v === 'string' ? v.replace(/;\s*(?!$)/g, ';\n') : v;
}

/** `getKeyframeDataPoints` of the codec: data points (5.0 convention) of a Bedrock channel value. */
function keyframeDataPoints(source: unknown, channel: string): Record<string, unknown>[] {
  const inv = (v: unknown): unknown => (typeof v === 'number' || typeof v === 'string' ? invertMolang(v) : v);
  if (Array.isArray(source)) {
    const p: Record<string, unknown> = { x: source[0], y: source[1], z: source[2] };
    if (channel === 'position' || channel === 'rotation') p['x'] = inv(p['x']);
    if (channel === 'rotation') p['y'] = inv(p['y']);
    return [p];
  }
  if (typeof source === 'number' || typeof source === 'string') return [{ x: source, y: source, z: source }];
  if (isRecord(source)) {
    const points: Record<string, unknown>[] = [];
    if (source['pre']) points.push(keyframeDataPoints(source['pre'], channel)[0]!);
    const pre = source['pre'];
    const post = source['post'];
    if (post && !(Array.isArray(pre) && Array.isArray(post) && looseEquals(post, pre))) points.push(keyframeDataPoints(post, channel)[0]!);
    return points;
  }
  return [];
}

/** Blockbench `Array.prototype.equals` (loose `!=` per element, nested arrays compared recursively). */
function looseEquals(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (Array.isArray(x) && Array.isArray(y)) {
      if (!looseEquals(x, y)) return false;
    } else if (x != y) return false;
  }
  return true;
}

interface NewKeyframe {
  channel: string;
  time: number;
  interpolation: string;
  uniform?: boolean;
  data_points: DataPoint[];
}

function makeKeyframe(channel: string, time: number, interpolation: unknown, uniform: boolean | undefined, points: Record<string, unknown>[]): NewKeyframe {
  const data_points = points.length ? points.map((p) => mergeDataPoint(channel, p)) : [mergeDataPoint(channel, {})];
  const kf: NewKeyframe = {
    channel,
    time,
    interpolation: typeof interpolation === 'string' || interpolation ? String(interpolation) : 'linear',
    data_points,
  };
  if (channel === 'scale') {
    kf.uniform = !!uniform;
    if (kf.uniform && data_points.some((d) => d.x != d.y || d.x != d.z)) kf.uniform = false;
  }
  return kf;
}

const kfArray = (kf: NewKeyframe, dp: number): (number | string)[] => {
  const i = dp ? bbClamp(dp, 0, kf.data_points.length - 1) : 0;
  const p = kf.data_points[i]!;
  return (['x', 'y', 'z'] as const).map((a) => (p[a] ? exportMolang(p[a]) : 0));
};

/** The codec's step detection: an equal post/pre pair between two keyframes means "step". */
function detectSteps(list: NewKeyframe[]): void {
  const sorted = list.slice().sort((a, b) => a.time - b.time);
  let lastWasStep = false;
  sorted.forEach((kf, i) => {
    const next = sorted[i + 1];
    if (next && next.data_points.length === 2 && looseEquals(kfArray(kf, 1), kfArray(next, 0))) {
      next.data_points.splice(0, 1);
      kf.interpolation = 'step';
      lastWasStep = true;
    } else if (!next && lastWasStep) {
      kf.interpolation = 'step';
    }
  });
}

/** Blockbench `Animation.calculateSnappingFromKeyframes`. */
function snappingFromTimes(times: number[], fallback: number): number {
  const unique = [...new Set(times)];
  if (unique.length > 1) {
    for (let i = 10; i <= 100; i++) {
      if (unique.every((t) => {
        const f = (t * i) % 1;
        return !(f > 0.01 && f < 0.99);
      })) return i;
    }
  }
  return fallback;
}

/** Serializes a keyframe in Blockbench's bbmodel layout (`Keyframe.getUndoCopy(true)`). */
function keyframeJson(kf: NewKeyframe, legacy: boolean): Json {
  const out: Json = {
    channel: kf.channel,
    data_points: kf.data_points.map((dp) => (legacy && BONE_CHANNELS.includes(kf.channel as never) ? flipLegacyPoint(kf.channel, dp) : dp)),
    uuid: newUuid(),
    time: kf.time,
    color: -1,
  };
  if (kf.uniform !== undefined) out['uniform'] = kf.uniform;
  out['interpolation'] = kf.interpolation;
  return out;
}

function readAnimation(
  doc: ModelDoc,
  key: string,
  a: Json,
  opts: BedrockAnimationImportOptions,
  lossy: LossyLog,
  legacy: boolean,
): Json {
  const where = `"${key}"`;
  const molang = (v: unknown): string => mergeMolang(multilinify(v)) ?? '';
  let length = 0;
  if (a['animation_length'] !== undefined) {
    const n = typeof a['animation_length'] === 'number' ? a['animation_length'] : parseFloat(String(a['animation_length']));
    if (!Number.isNaN(n)) length = typeof a['animation_length'] === 'number' ? bbClamp(n, 0, 1e4) : n;
  }
  const animators: Json = {};
  const times: number[] = [];

  if (isRecord(a['bones'])) {
    for (const [boneName, b] of Object.entries(a['bones'])) {
      const lower = boneName.toLowerCase();
      const group = doc.groups().find((g) => g.name.toLowerCase() === lower);
      if (!group) lossy.note('bone_not_in_model', 'bones missing from the model keep their keyframes under a new animator (as in Blockbench) and do not play until a group with that name exists', `${where} "${boneName}"`);
      const uuid = group ? group.uuid : newUuid();
      const channels = new Map<string, NewKeyframe[]>();
      let rotationGlobal = false;
      if (isRecord(b)) {
        for (const [channel, value] of Object.entries(b)) {
          if (!BONE_CHANNELS.includes(channel as never)) {
            if (channel !== 'relative_to') lossy.note('unsupported_channel', 'bone entries other than rotation, position, scale and relative_to are ignored', `${where} ${boneName}.${channel}`);
            continue;
          }
          const list = channels.get(channel) ?? [];
          channels.set(channel, list);
          if (typeof value === 'string' || typeof value === 'number' || Array.isArray(value)) {
            list.push(makeKeyframe(channel, 0, undefined, !Array.isArray(value), keyframeDataPoints(value, channel)));
          } else if (isRecord(value) && value['post']) {
            list.push(makeKeyframe(channel, 0, value['lerp_mode'], !Array.isArray(value['post']), keyframeDataPoints(value, channel)));
          } else if (isRecord(value)) {
            for (const [timestamp, v] of Object.entries(value)) {
              const time = parseFloat(timestamp);
              if (Number.isNaN(time)) {
                lossy.note('keyframe_time_invalid', 'keyframe keys that are not numbers become time 0', `${where} ${boneName}.${channel} "${timestamp}"`);
              }
              const lerp = isRecord(v) ? v['lerp_mode'] : undefined;
              list.push(makeKeyframe(channel, Number.isNaN(time) ? 0 : time, lerp, !Array.isArray(v), keyframeDataPoints(v, channel)));
            }
          }
          detectSteps(list);
        }
        const rel = b['relative_to'];
        if (isRecord(rel) && rel['rotation'] === 'entity') rotationGlobal = true;
      }
      const keyframes: Json[] = [];
      for (const channel of BONE_CHANNELS) for (const kf of channels.get(channel) ?? []) {
        times.push(kf.time);
        keyframes.push(keyframeJson(kf, legacy));
      }
      const animator: Json = { name: boneName, type: 'bone', rotation_global: rotationGlobal };
      if (keyframes.length) animator['keyframes'] = keyframes;
      if (animators[uuid]) lossy.note('bone_name_collision', 'bone names match groups case-insensitively; a later entry replaced an earlier one', `${where} "${boneName}"`);
      animators[uuid] = animator;
    }
  }

  // Blockbench lists effect keyframes by channel: particle, sound, timeline.
  const effectLists = new Map<string, NewKeyframe[]>(EFFECT_CHANNELS.map((c) => [c, []]));
  const addEffect = (channel: string, timestamp: string, points: Record<string, unknown>[]): void => {
    const time = parseFloat(timestamp);
    const kf = makeKeyframe(channel, Number.isNaN(time) ? 0 : time, undefined, undefined, points);
    times.push(kf.time);
    effectLists.get(channel)!.push(kf);
  };
  if (isRecord(a['sound_effects'])) {
    for (const [ts, v] of Object.entries(a['sound_effects'])) {
      const list = (Array.isArray(v) ? v : [v]).filter(isRecord);
      addEffect('sound', ts, list);
    }
  }
  if (isRecord(a['particle_effects'])) {
    for (const [ts, v] of Object.entries(a['particle_effects'])) {
      const list = (Array.isArray(v) ? v : [v]).filter(isRecord).map((p) => ({ ...p, script: p['pre_effect_script'] }));
      addEffect('particle', ts, list);
    }
  }
  if (isRecord(a['timeline'])) {
    for (const [ts, v] of Object.entries(a['timeline'])) {
      const script = Array.isArray(v) ? v.join('\n') : v;
      addEffect('timeline', ts, [{ script }]);
    }
  }
  const effects = EFFECT_CHANNELS.flatMap((c) => effectLists.get(c)!.map((kf) => keyframeJson(kf, false)));
  if (effects.length) animators['effects'] = { name: 'Effects', type: 'effect', keyframes: effects };
  for (const k of Object.keys(a)) {
    if (!KNOWN_ANIMATION_KEYS.has(k)) lossy.note('animation_field_ignored', 'animation fields Blockbench does not read are dropped', `${where} "${k}"`);
  }

  const loop = a['loop'] ? (a['loop'] === 'hold_on_last_frame' ? 'hold' : 'loop') : 'once';
  const out: Json = {
    uuid: newUuid(),
    name: key,
    loop,
    override: a['override_previous_animation'] === undefined ? false : !!a['override_previous_animation'],
    length,
    snapping: snappingFromTimes(times, DEFAULT_SNAPPING),
    selected: false,
    // Blockbench's import (AnimationCodec loadFile inside one "Import animations" undo step) leaves
    // `saved` at its default true: the animation matches its source file (ANIM-2).
    saved: !!opts.path,
    path: opts.path ?? '',
    scope: 0,
    anim_time_update: molang(a['anim_time_update']),
    blend_weight: molang(a['blend_weight']),
    start_delay: molang(a['start_delay']),
    loop_delay: molang(a['loop_delay']),
  };
  if (Object.keys(animators).length) out['animators'] = animators;
  return out;
}

const KNOWN_ANIMATION_KEYS = new Set([
  'loop',
  'animation_length',
  'override_previous_animation',
  'anim_time_update',
  'blend_weight',
  'start_delay',
  'loop_delay',
  'bones',
  'sound_effects',
  'particle_effects',
  'timeline',
]);

/**
 * Imports a Bedrock `.animation.json` document into a copy of `doc`, in the bbmodel layout
 * Blockbench reads (`animations[]` with uuid, name, loop, override, length, snapping, Molang
 * fields, `animators` keyed by group uuid plus "effects"), following the codec's `loadFile`:
 *
 * - Bones map to groups by name, case-insensitively. Unknown bones keep their keyframes under a new
 *   animator uuid (Blockbench does the same) and are reported (`bone_not_in_model`).
 * - Values: arrays get position X / rotation X,Y negated; a single number or string applies to all
 *   three axes unchanged (Blockbench quirk, kept); `{pre, post}` become two data points (one when
 *   equal); `lerp_mode` sets the interpolation; an equal post/pre pair between two keyframes turns
 *   the first into a step keyframe. `relative_to.rotation: "entity"` sets `rotation_global`.
 * - `loop`: "hold_on_last_frame" -> hold, other truthy -> loop, else once. Snapping is derived from
 *   the keyframe times (10..100 fps) or 24. Effects: sound, particle (`pre_effect_script`), timeline.
 * - Models saved before bbmodel 5.0 receive values in their legacy convention.
 *
 * `doc` is not modified. Animation controllers are out of scope (PARSE_ERROR).
 * @throws BbmcpError PARSE_ERROR (not an animation file) / NOT_FOUND (requested animation missing).
 */
export function importBedrockAnimation(json: unknown, doc: ModelDoc, opts: BedrockAnimationImportOptions = {}): BedrockAnimationImportResult {
  if (!isRecord(json)) parseError('A Bedrock animation file must be a JSON object.', 'Pass the parsed content of a .animation.json file.');
  if (!isRecord(json['animations'])) {
    if (json['animation_controllers'] !== undefined) parseError('Animation controller files are not supported.', 'Import a .animation.json file with an "animations" object.');
    parseError('No "animations" object in the file.', 'Expected {"format_version": "1.8.0", "animations": {"animation.<model>.<name>": {...}}}.');
  }
  const entries = json['animations'];
  const keys = Object.keys(entries);
  if (opts.animations) {
    for (const w of opts.animations) {
      if (!keys.includes(w)) {
        throw new BbmcpError('NOT_FOUND', `No animation "${w}" in the file.`, {
          hint: keys.length ? 'Animations in this file: ' + keys.join(', ') : 'The file has no animations.',
          candidates: nearestNames(w, keys),
        });
      }
    }
  }
  const lossy = new LossyLog();
  const out = doc.clone();
  const legacy = usesLegacyKeyframes(out);
  if (out.format === 'java_block') lossy.note('format_without_animations', 'Java block/item models have no animation mode; Blockbench ignores the imported animations there', `"${out.name}"`);
  const list: unknown[] = Array.isArray(out.model.animations) ? out.model.animations : [];
  const names: string[] = [];
  const replaced: string[] = [];
  for (const key of keys) {
    if (opts.animations && !opts.animations.includes(key)) continue;
    const a = entries[key];
    if (!isRecord(a)) {
      lossy.note('animation_invalid', 'entries that are not objects are skipped', `"${key}"`);
      continue;
    }
    const anim = readAnimation(out, key, a, opts, lossy, legacy);
    const mode = opts.mode ?? 'replace';
    const at = mode === 'replace' ? list.findIndex((x) => isRecord(x) && x['name'] === key) : -1;
    if (at >= 0) {
      const old = list[at] as Json;
      if (typeof old['uuid'] === 'string') anim['uuid'] = old['uuid'];
      list[at] = anim;
      replaced.push(key);
    } else list.push(anim);
    names.push(key);
  }
  out.model.animations = list;
  out.touch();
  return { doc: out, lossy: lossy.steps(), animations: names, replaced };
}
