/**
 * Animation lints (`lint.anim_*`), on the stored `animations[]` of the model, read the way
 * Blockbench loads them (convert/animation-data.ts). No suggested ops: `suggested_ops` are
 * model_edit ops, and animation fixes are animation_edit ops (remove_keyframes, update_animation),
 * which the messages name instead. animation_edit runs them on the animations it edits.
 */
import { animatorKeyframes, loadAnimation, rawAnimations, resolveElementKey, usesLegacyKeyframes, type LoadedAnimation } from '../convert/animation-data.js';
import { timecodeString, trimFloatNumber } from '../convert/molang.js';
import { isRecord } from '../convert/shared.js';
import type { Reporter } from './report.js';

/** Keyframe times may exceed the length by this much (float noise) before being reported. */
const TIME_EPSILON = 1e-6;

const label = (a: LoadedAnimation): string => (a.name ? `"${a.name}"` : `#${a.index + 1}`);

/** A numeric literal that is not finite ("Infinity", "-Infinity", "NaN"); Molang expressions pass. */
function nonFiniteLiteral(v: unknown): boolean {
  if (typeof v === 'number') return !Number.isFinite(v);
  if (typeof v === 'string') return /^\s*[-+]?(infinity|nan)\s*$/i.test(v);
  return false;
}

/** Non-finite numeric fields of one stored animation (raw data, before Blockbench's defaults hide them). */
function nonFiniteFields(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ['length', 'snapping'] as const) if (nonFiniteLiteral(raw[k]) || raw[k] === null) out.push(k);
  for (const k of ['anim_time_update', 'blend_weight', 'start_delay', 'loop_delay'] as const) if (nonFiniteLiteral(raw[k])) out.push(k);
  const animators = isRecord(raw['animators']) ? raw['animators'] : {};
  for (const [key, value] of Object.entries(animators)) {
    const a: Record<string, unknown> = Array.isArray(value) ? { keyframes: value } : isRecord(value) ? value : {};
    const name = typeof a['name'] === 'string' ? a['name'] : key;
    const kfs = Array.isArray(a['keyframes']) ? a['keyframes'] : [];
    kfs.forEach((k: unknown, i: number) => {
      if (!isRecord(k)) return;
      const where = `${name}.${String(k['channel'])}[${i}]`;
      if (nonFiniteLiteral(k['time']) || k['time'] === null) out.push(`${where}.time`);
      const points = Array.isArray(k['data_points']) ? k['data_points'] : [k];
      points.forEach((p: unknown, j: number) => {
        if (!isRecord(p)) return;
        for (const axis of ['x', 'y', 'z'] as const) if (nonFiniteLiteral(p[axis])) out.push(`${where}.data_points[${j}].${axis}`);
      });
      for (const h of ['bezier_left_time', 'bezier_left_value', 'bezier_right_time', 'bezier_right_value'] as const) {
        const vec = k[h];
        if (Array.isArray(vec) && vec.some((x) => nonFiniteLiteral(x) || x === null)) out.push(`${where}.${h}`);
      }
    });
  }
  return out;
}

/**
 * Runs the animation lints on every stored animation (model-wide; skipped in scoped runs except for
 * issues anchored on a bone inside the scope):
 * - `lint.anim_empty`: no keyframe at all (Blockbench exports an empty entry).
 * - `lint.anim_target_missing`: an animator with keyframes whose bone or element is not in the model.
 * - `lint.anim_keyframe_time`: a keyframe before 0 or after the animation length (length > 0).
 * - `lint.anim_non_finite`: NaN / Infinity in a time, length, value or bezier handle.
 * - `lint.anim_duplicate_keyframe`: two keyframes of one animator channel on the same exported time
 *   code (only the last one survives the Bedrock export).
 * `only`: stored indices of the animations to check (default: all).
 */
export function checkAnimations(r: Reporter, only?: ReadonlySet<number>): void {
  const raws = rawAnimations(r.doc);
  if (!raws.length) return;
  const legacy = usesLegacyKeyframes(r.doc);
  raws.forEach((raw, index) => {
    if (!isRecord(raw) || (only && !only.has(index))) return;
    const anim = loadAnimation(r.doc, raw, index, legacy);
    const name = label(anim);

    const bad = nonFiniteFields(raw);
    if (bad.length) {
      r.model('lint.anim_non_finite', `Animation ${name} has non-finite numbers (NaN / Infinity) in ${bad.slice(0, 6).join(', ')}${bad.length > 6 ? ` and ${bad.length - 6} more` : ''}; they export as 0 or invalid JSON.`);
    }

    let total = 0;
    for (const a of anim.animators) {
      const kfs = animatorKeyframes(a);
      total += kfs.length;
      const animatorName = a.type === 'bone' && a.group ? r.doc.getNode(a.group).name : (a.name ?? a.key);
      const anchor = a.type === 'bone' ? a.group : a.type === 'effect' ? undefined : resolveElementKey(r.doc, a.key, a.type);

      if (a.type !== 'effect' && kfs.length && !anchor) {
        const what = a.type === 'bone' ? 'bone' : a.type;
        r.model(
          'lint.anim_target_missing',
          `Animation ${name} animates ${what} "${animatorName}" (key ${a.key}), which is not in the model: ${
            a.type === 'bone' ? 'its keyframes play on nothing and export under that stored name' : 'Blockbench drops these keyframes on load'
          }.`,
        );
      }

      const report = (rule: string, message: string): void => {
        if (anchor) r.node(rule, anchor, message);
        else r.model(rule, message);
      };

      if (anim.length > 0) {
        const out = kfs.filter((k) => Number.isFinite(k.time) && (k.time < -TIME_EPSILON || k.time > anim.length + TIME_EPSILON));
        if (out.length) {
          const times = out.slice(0, 6).map((k) => `${k.channel} @ ${k.time}`).join(', ');
          report('lint.anim_keyframe_time', `Animation ${name}, ${animatorName}: keyframes outside 0..${anim.length} s (${times}); they are cut off or never reached. Fix: animation_edit update_animation set.length, or remove_keyframes.`);
        }
      }

      for (const [channel, list] of a.channels) {
        const seen = new Map<string, number[]>();
        for (const k of list) {
          if (!Number.isFinite(k.time)) continue;
          const tc = timecodeString(k.time, anim.snapping);
          seen.set(tc, [...(seen.get(tc) ?? []), k.time]);
        }
        const dups = [...seen].filter(([, times]) => times.length > 1).slice(0, 6);
        if (dups.length) {
          // Stored times off the frame grid are named too; animation_edit addresses them by the shown time.
          const shown = dups.map(([tc, times]) => {
            const off = times.some((t) => Math.abs(t - Number(tc)) >= 1e-4);
            return `${tc} s (${times.length}x)${off ? ` [stored at ${times.map((t) => trimFloatNumber(t)).join(', ')}]` : ''}`;
          });
          const fixTimes = `[${dups.map(([tc]) => Number(tc)).join(', ')}]`;
          const fix = a.type === 'bone' ? `animation_edit set_keyframes at the time (it replaces them all), or remove_keyframes times ${fixTimes} (removes them all).` : 'delete the extra keyframes in Blockbench (animation_edit edits bone keyframes only).';
          report('lint.anim_duplicate_keyframe', `Animation ${name}, ${animatorName}.${channel}: several keyframes at ${shown.join(', ')} (snapping ${anim.snapping} fps); only the last one is exported. Fix: ${fix}`);
        }
      }
    }
    if (!total && !anim.animators.some((a) => a.rotation_global)) {
      r.model('lint.anim_empty', `Animation ${name} has no keyframes; it exports as an empty animation. Fix: animation_edit set_keyframes, or delete_animation.`);
    }
  });
}
