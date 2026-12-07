import { BbmcpError } from '../contract/errors.js';

/** Version the "latest" keyword stands for (the last Java release with a block model change, 1.21.11). */
export const LATEST_JAVA_VERSION = '1.21.11';

/**
 * What a Java block/item model may do with the `rotation` of an element in one game version.
 * Source: Minecraft Wiki "Model" page history (14w07a, 25w16a, 25w46a); see validate/README.md.
 */
export interface JavaRotationRules {
  /** `x`/`y`/`z` fields (several axes at once) are accepted. */
  multiAxis: boolean;
  /** Largest absolute angle, or null when unlimited. */
  maxAngle: number | null;
  /** Angles must be multiples of this step, or null when any angle is accepted. */
  angleStep: number | null;
  /** The release the rules start in, for messages. */
  since: string;
}

const OLD: JavaRotationRules = { multiAxis: false, maxAngle: 45, angleStep: 22.5, since: '1.8' };
const ANY_ANGLE: JavaRotationRules = { multiAxis: false, maxAngle: 45, angleStep: null, since: '1.21.6' };
const MULTI_AXIS: JavaRotationRules = { multiAxis: true, maxAngle: null, angleStep: null, since: '1.21.11' };

/**
 * Rotation rules of a Java version:
 * - before 1.21.6 (25w16a): one axis, angle in {-45, -22.5, 0, 22.5, 45};
 * - 1.21.6 to 1.21.10: one axis, any angle in [-45, 45];
 * - 1.21.11 (25w46a) and later, including the year-based versions (26.x): any axes, any angle.
 * Accepts "latest", releases ("1.21.11", "1.20.1", "26.1", "1.21.11-pre1") and snapshots ("25w46a").
 * @throws BbmcpError INVALID_ARGUMENT for an unrecognized version string.
 */
export function javaRotationRules(version: string): JavaRotationRules {
  const v = version.trim().toLowerCase();
  if (v === 'latest' || v === '') return MULTI_AXIS;
  const snap = /^(\d{2})w(\d{2})[a-z]$/.exec(v);
  if (snap) {
    const key = Number(snap[1]) * 100 + Number(snap[2]);
    return key >= 2546 ? MULTI_AXIS : key >= 2516 ? ANY_ANGLE : OLD;
  }
  const rel = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/.exec(v);
  if (rel) {
    const major = Number(rel[1]);
    const minor = Number(rel[2]);
    const patch = Number(rel[3] ?? 0);
    if (major >= 26) return MULTI_AXIS;
    if (major === 1) {
      if (minor > 21 || (minor === 21 && patch >= 11)) return MULTI_AXIS;
      if (minor === 21 && patch >= 6) return ANY_ANGLE;
      return OLD;
    }
  }
  throw new BbmcpError('INVALID_ARGUMENT', `Unrecognized Java version "${version}".`, {
    hint: 'Use "latest", a release such as "1.21.11" or "1.20.1", or a snapshot such as "25w46a".',
  });
}

/** Human summary of the rules, used in issue messages. */
export function describeJavaRotation(rules: JavaRotationRules): string {
  if (rules.multiAxis) return 'any axes and any angle';
  const step = rules.angleStep === null ? 'any angle' : `multiples of ${rules.angleStep}`;
  return `one axis, ${step} within -${rules.maxAngle}..${rules.maxAngle}`;
}
