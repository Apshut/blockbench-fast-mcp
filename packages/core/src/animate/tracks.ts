/**
 * Compact text of an animation's keyframes ("tracks"), shown by model_inspect detail "animations"
 * and in animation_edit results: one line per bone channel, keyframes sorted by time.
 *
 *   leg_front_left rotation: 0 [30,0,0], 0.5 [-30,0,0], 1 [30,0,0]
 *   body position catmullrom: 0 [0,0,0], 0.25 [0.2,0.5,0], ...
 *   head rotation: 0 [2,"math.sin(query.anim_time * 360) * 5",0]
 *   tail scale: 0 1, 0.5 1.2 step, 1 1
 *
 * Values are the stored ones (numbers when numeric, Molang as JSON strings); a uniform scale is one
 * number; two data points print as "pre>post"; the interpolation follows the channel name when all
 * keyframes share it (linear is not printed), else each keyframe that is not linear names its own.
 */
import type { AnimationInfoT } from '../contract/tools.js';
import { animatorKeyframes, loadAnimation, rawAnimations, usesLegacyKeyframes, type DataPoint, type LoadedAnimation, type LoadedKeyframe } from '../convert/animation-data.js';
import { isRecord } from '../convert/shared.js';
import type { ModelDoc } from '../doc/model-doc.js';

/** Character cap of one animation's tracks text (a model_inspect page stays small). */
export const MAX_TRACKS_CHARS = 20_000;

/** Names are echoed: long ones are shortened like model_inspect's outline (SEC-8). */
function shownName(name: string): string {
  return name.length > 80 ? `${name.slice(0, 77)}...` : name;
}

function fmt(n: number): string {
  const r = Math.round(n * 1e4) / 1e4;
  return String(Object.is(r, -0) ? 0 : r);
}

function axis(v: string | undefined): string {
  if (v === undefined || v.trim() === '') return '0';
  const n = Number(v);
  return Number.isFinite(n) ? fmt(n) : JSON.stringify(v.length > 120 ? v.slice(0, 117) + '...' : v);
}

function point(p: DataPoint | undefined, uniform: boolean): string {
  const x = axis(p?.x), y = axis(p?.y), z = axis(p?.z);
  return uniform && x === y && x === z ? x : `[${x},${y},${z}]`;
}

function keyframeText(kf: LoadedKeyframe, showInterp: boolean): string {
  const uniform = kf.channel === 'scale' && kf.uniform === true;
  const value = kf.data_points.map((p) => point(p, uniform)).join('>');
  return `${fmt(kf.time)} ${value}${showInterp && kf.interpolation !== 'linear' ? ` ${kf.interpolation}` : ''}`;
}

/** Track lines of one loaded animation (bone channels, then other animators as a count). */
export function formatTracks(doc: ModelDoc, anim: LoadedAnimation): string[] {
  const lines: string[] = [];
  for (const a of anim.animators) {
    if (a.type !== 'bone') {
      const n = animatorKeyframes(a).length;
      if (n) lines.push(`${a.type === 'effect' ? 'effects' : `${a.type} ${shownName(a.name ?? a.key)}`}: ${n} keyframe(s)`);
      continue;
    }
    const label = a.group && doc.has(a.group) ? shownName(doc.getNode(a.group).name) : `${shownName(a.name ?? a.key)} (not in the model)`;
    for (const [channel, list] of a.channels) {
      if (!list.length) continue;
      const sorted = list.slice().sort((x, y) => x.time - y.time);
      const kinds = new Set(sorted.map((k) => k.interpolation));
      const shared = kinds.size === 1 ? [...kinds][0]! : undefined;
      const head = `${label} ${channel}${shared && shared !== 'linear' ? ` ${shared}` : ''}${a.rotation_global && channel === 'rotation' ? ' (global)' : ''}`;
      lines.push(`${head}: ${sorted.map((k) => keyframeText(k, shared === undefined)).join(', ')}`);
    }
  }
  return lines;
}

/** Tracks text capped at {@link MAX_TRACKS_CHARS}. */
export function tracksText(doc: ModelDoc, anim: LoadedAnimation): string {
  const lines = formatTracks(doc, anim);
  let size = 0;
  const out: string[] = [];
  for (const [i, l] of lines.entries()) {
    size += l.length + 1;
    if (out.length && size > MAX_TRACKS_CHARS) {
      out.push(`(+${lines.length - i} more channels)`);
      break;
    }
    out.push(l);
  }
  return out.join('\n');
}

/** Result entry of one loaded animation (`tracks` included when asked). */
export function infoOf(doc: ModelDoc, anim: LoadedAnimation, withTracks: boolean): AnimationInfoT {
  let keyframes = 0;
  let bones = 0;
  for (const a of anim.animators) {
    const n = animatorKeyframes(a).length;
    keyframes += n;
    if (a.type === 'bone' && n > 0) bones++;
  }
  const info: AnimationInfoT = { name: anim.name, loop: anim.loop, length: Math.round(anim.length * 1e4) / 1e4, keyframes, bones };
  if (withTracks) info.tracks = tracksText(doc, anim);
  return info;
}

/** Result entries of every stored animation, in model order (at most `max`). */
export function animationInfos(doc: ModelDoc, withTracks: boolean, max = Infinity): AnimationInfoT[] {
  const legacy = usesLegacyKeyframes(doc);
  const out: AnimationInfoT[] = [];
  for (const [i, raw] of rawAnimations(doc).entries()) {
    if (out.length >= max) break;
    if (isRecord(raw)) out.push(infoOf(doc, loadAnimation(doc, raw, i, legacy), withTracks));
  }
  return out;
}

/** Result entry of the stored animation with this uuid. */
export function animationInfo(doc: ModelDoc, uuid: string, withTracks: boolean): AnimationInfoT {
  const raws = rawAnimations(doc);
  const i = raws.findIndex((r) => isRecord(r) && r['uuid'] === uuid);
  return infoOf(doc, loadAnimation(doc, raws[i] as Record<string, unknown>, i, usesLegacyKeyframes(doc)), withTracks);
}
