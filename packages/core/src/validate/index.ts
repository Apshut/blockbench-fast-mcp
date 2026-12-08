/**
 * Format rules and quality lints (model_validate, and model_edit's `validate`). See ./README.md.
 */
import type { IssueT } from '../contract/common.js';
import { BbmcpError, nearestNames } from '../contract/errors.js';
import type { ModelValidateOutputT } from '../contract/tools.js';
import type { ModelDoc } from '../doc/model-doc.js';
import { checkAnimations } from './animation-checks.js';
import { checkElement } from './element-checks.js';
import { javaRotationRules, type JavaRotationRules } from './java-version.js';
import {
  checkFloating,
  checkGroups,
  checkNames,
  checkDisplay,
  checkSymmetry,
  checkTexelDensity,
  checkTextures,
  checkHiddenElements,
  checkZFighting,
} from './model-checks.js';
import { Reporter, severityRank } from './report.js';
import { FAST_RULES, RULES, type RuleInfo, type RuleSet } from './rules.js';

export { RULES, type RuleInfo, type RuleSet } from './rules.js';
export { javaRotationRules, describeJavaRotation, LATEST_JAVA_VERSION, type JavaRotationRules } from './java-version.js';
export { mirrorName } from './model-checks.js';

export interface ValidateOptions {
  /** 'auto' maps java_block → java_block (java_item if the model looks like an item), bedrock → bedrock_entity, else generic. */
  format?: RuleSet | 'auto';
  /**
   * Java target version ("latest", "1.21.11", "1.20.1", "25w46a"...). Rotation rules depend on it.
   * Omitted: the project's `java_block_version` when it has one, else "latest".
   */
  javaVersion?: string;
  /** Only these rule ids (unknown id → INVALID_ARGUMENT with candidates). */
  rules?: string[];
  /** Only nodes in these subtrees (uuids). */
  scope?: string[];
  minSeverity?: IssueT['severity'];
  limit?: number;
}

/** The rule set `format: 'auto'` picks for a model. */
export function resolveRuleSet(doc: ModelDoc): RuleSet {
  switch (doc.format) {
    case 'java_block':
      return looksLikeItem(doc) ? 'java_item' : 'java_block';
    case 'bedrock':
    case 'bedrock_old':
    case 'bedrock_block':
      return 'bedrock_entity';
    default:
      return 'generic';
  }
}

/** A Java model is an item when it is flat (at most 1.5 px thick along z) or inherits an "item/" parent. */
function looksLikeItem(doc: ModelDoc): boolean {
  const parent = doc.model['parent'];
  if (typeof parent === 'string' && /^(minecraft:)?item\//.test(parent)) return true;
  const b = doc.bounds();
  return b !== null && b.max[2] - b.min[2] <= 1.5 && b.max[0] - b.min[0] >= 4 && b.max[1] - b.min[1] >= 4;
}

function projectJavaVersion(doc: ModelDoc): string | undefined {
  const v = doc.model['java_block_version'];
  return typeof v === 'string' && v ? v : undefined;
}

function rotationRulesFor(doc: ModelDoc, requested: string | undefined, strict: boolean): JavaRotationRules {
  const wanted = requested ?? projectJavaVersion(doc) ?? 'latest';
  if (strict) return javaRotationRules(wanted);
  try {
    return javaRotationRules(wanted);
  } catch {
    return javaRotationRules('latest');
  }
}

function withDescendants(doc: ModelDoc, uuids: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const u of uuids) {
    if (!doc.has(u)) continue;
    out.add(u);
    for (const d of doc.descendants(u)) out.add(d);
  }
  return out;
}

/**
 * Runs format rules + quality lints.
 *
 * Behaviour:
 * - Format rules per rule set (see {@link RULES}): Java block/item (bounds -16..32, rotation by
 *   target version, no meshes, texture references, variables and locations, group rotation), Bedrock
 *   entity (unique bone names, pivots, box UV inside the texture and consistent with the cube size,
 *   texture size), generic (lints only).
 * - Quality lints: z_fighting, hidden_element, zero_size, uv_inverted, uv_degenerate, uv_out_of_bounds,
 *   face_without_texture, unused_texture, texel_density, duplicate_name, floating, missing_symmetry.
 * - Animation lints (every rule set, no suggested ops): anim_empty, anim_target_missing,
 *   anim_keyframe_time, anim_non_finite, anim_duplicate_keyframe.
 * - Issues carry the canonical path, the short id and `suggested_ops` (valid `ModelOp`s addressing
 *   nodes by short id) whenever the fix is unambiguous.
 * - Sorted by severity (error, warning, info), then outliner order. `counts` covers every issue that
 *   passes `minSeverity`; `issues` holds at most `limit` of them and `truncated` says whether more
 *   exist. `ok` is true when there is no error-severity issue.
 *
 * @throws BbmcpError INVALID_ARGUMENT for an unknown rule id, a bad limit or an unrecognized Java version.
 */
export function validateModel(doc: ModelDoc, options: ValidateOptions = {}): Omit<ModelValidateOutputT, 'file' | 'project'> {
  const requested = options.format ?? 'auto';
  const set: RuleSet = requested === 'auto' ? resolveRuleSet(doc) : requested;
  const java = set === 'java_block' || set === 'java_item';
  const rules = rotationRulesFor(doc, options.javaVersion, java || options.javaVersion !== undefined);
  let filter: Set<string> | null = null;
  if (options.rules) {
    const known = RULES.map((r) => r.id);
    const unknown = options.rules.filter((id) => !known.includes(id));
    if (unknown.length) {
      throw new BbmcpError('INVALID_ARGUMENT', `Unknown rule id "${unknown[0]}".`, {
        hint: 'Rule ids: ' + known.join(', '),
        candidates: nearestNames(unknown[0]!, known),
      });
    }
    filter = new Set(options.rules);
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) {
    throw new BbmcpError('INVALID_ARGUMENT', 'limit must be a positive integer.');
  }
  const scope = options.scope ? withDescendants(doc, options.scope) : null;

  const r = new Reporter(doc, set, rules, filter, scope);
  for (const n of doc.nodes()) {
    if (scope && !scope.has(n.uuid)) continue;
    checkElement(r, n);
  }
  checkZFighting(r, scope);
  checkHiddenElements(r, scope);
  checkGroups(r);
  checkNames(r);
  checkTextures(r);
  checkDisplay(r);
  checkTexelDensity(r);
  checkFloating(r);
  checkSymmetry(r);
  checkAnimations(r);

  const min = severityRank(options.minSeverity ?? 'info');
  const all = r.sorted().filter((i) => severityRank(i.severity) <= min);
  const counts = { error: 0, warning: 0, info: 0 };
  for (const i of all) counts[i.severity]++;
  const limit = options.limit ?? Infinity;
  const out: Omit<ModelValidateOutputT, 'file' | 'project'> = {
    revision: doc.revision(),
    format: set,
    ok: counts.error === 0,
    counts,
    issues: all.slice(0, limit),
  };
  if (all.length > limit) out.truncated = true;
  return out;
}

/**
 * Animation lints (`lint.anim_*`, warnings and errors) of the stored animations at `indices`
 * (default: all), as model_validate reports them; used by animation_edit for the animations it
 * edited.
 */
export function lintAnimations(doc: ModelDoc, indices?: readonly number[]): IssueT[] {
  const r = new Reporter(doc, resolveRuleSet(doc), rotationRulesFor(doc, undefined, false), null, null);
  checkAnimations(r, indices ? new Set(indices) : undefined);
  return r.sorted().filter((i) => i.severity !== 'info');
}

/**
 * Fast lints for model_edit (`validate: true`): runs the lints that are local to the given nodes
 * (and the descendants of groups among them): zero_size, uv_degenerate, uv_out_of_bounds,
 * face_without_texture, z_fighting against neighbours, hidden_element (touched nodes inside an
 * opaque cube), Java bounds / rotation / mesh / texture-ref
 * rules and Bedrock box UV bounds. Returns warnings (severity error|warning only), sorted like
 * {@link validateModel}. Uses the project's `java_block_version` for the rotation rules.
 */
export function lintNodes(doc: ModelDoc, uuids: readonly string[]): IssueT[] {
  const targets = withDescendants(doc, uuids);
  if (!targets.size) return [];
  const set = resolveRuleSet(doc);
  const r = new Reporter(doc, set, rotationRulesFor(doc, undefined, false), FAST_RULES, targets);
  for (const u of targets) {
    const n = doc.node(u);
    if (n) checkElement(r, n);
  }
  checkZFighting(r, targets);
  checkHiddenElements(r, targets);
  // Duplicate names among the siblings of touched nodes (agent-UX F7); the bedrock bone rule stays model-wide.
  const parents = new Set<string | null>();
  for (const u of targets) {
    const n = doc.node(u);
    if (n) parents.add(n.parent);
  }
  checkNames(r, parents);
  return r.sorted().filter((i) => i.severity !== 'info');
}
