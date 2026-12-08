/**
 * Op engine (model_edit): atomic application of a batch of model ops, the compact edit result,
 * and the structural diff used by the desktop adapter. See ./README.md for design notes.
 */
import { DEFAULT_PARSE_LIMITS } from '../bbmodel/parse.js';
import type { IssueT } from '../contract/common.js';
import { BbmcpError, nearestNames, revisionMismatch } from '../contract/errors.js';
import { MODEL_OP_NAMES, ModelOp, type ModelOpT } from '../contract/model-ops.js';
import type { ModelEditOutputT } from '../contract/tools.js';
import { roundVec } from '../doc/math.js';
import type { ModelDoc } from '../doc/model-doc.js';
import { lintNodes } from '../validate/index.js';
import { opDelete, opRename, opReparent, opSetPivot, opUpdate } from './change.js';
import { BatchContext } from './context.js';
import { opAddCube, opAddGroup, opAddMesh, opAddTree } from './create.js';
import { opDuplicate, opMirror } from './repeat.js';
import { opAssignTexture, opAutoUv, opSetUv } from './texturing.js';

export { diffDocs, type DocDiff } from './diff.js';

/** Lint function used for `validate` (default: validate/`lintNodes`). */
export type LintFn = (doc: ModelDoc, uuids: readonly string[]) => IssueT[];

/** Options of {@link applyOps}. */
export interface ApplyOpsOptions {
  /**
   * If set and different from `doc.revision()`, fail BEFORE applying anything with
   * BbmcpError REVISION_MISMATCH (contract/errors `revisionMismatch`).
   */
  ifRevision?: string;
  /**
   * Lint the touched nodes after applying (via validate/`lintNodes`) and return the issues in
   * `warnings`. Default true. Lints never make the batch fail.
   */
  validate?: boolean;
  /** Mirror plane default for add_tree/mirror when the op has none. Default: 8 for java_block, else 0. */
  mirrorPlane?: number;
  /** Replaces validate/`lintNodes` (tests, or a server that wants other lints). */
  lint?: LintFn;
}

/** One change line per applied op. */
export interface OpChange {
  /** Index of the op in the batch. */
  index: number;
  op: ModelOpT['op'];
  /** One short human line, e.g. `add_tree: 7 groups, 12 cubes under "body"`. Ids, not uuids. */
  summary: string;
}

/**
 * What happened to lints: `ran`; `disabled` (validate:false); `unavailable` (lintNodes threw
 * NOT_IMPLEMENTED, so they were skipped); `failed` (lint code threw; an info issue says why).
 */
export type LintStatus = 'ran' | 'disabled' | 'unavailable' | 'failed';

/** Result of {@link applyOps}: the new document plus everything model_edit reports. */
export interface ApplyOpsResult {
  /** A NEW document with all ops applied. The input doc is never mutated. */
  doc: ModelDoc;
  previousRevision: string;
  revision: string;
  applied: number;
  /** label (without "$") → uuid, for every op that had `as` (plus derived labels: _l/_r, _1.._N). */
  labels: Record<string, string>;
  /** Uuids of every created node, in creation order. */
  created: string[];
  /** Uuids of every node created or modified (for lints, highlight and the desktop diff). */
  touched: string[];
  /** Nodes removed: uuid + their path BEFORE removal (roots of deleted subtrees that existed before the batch). */
  removed: Array<{ uuid: string; path: string }>;
  changes: OpChange[];
  warnings: IssueT[];
  lints: LintStatus;
}

type Handler = (ctx: BatchContext, op: never, index: number) => void;

const HANDLERS: Record<ModelOpT['op'], Handler> = {
  add_group: opAddGroup,
  add_cube: opAddCube,
  add_mesh: opAddMesh,
  add_tree: opAddTree,
  update: opUpdate,
  delete: opDelete,
  reparent: opReparent,
  rename: opRename,
  set_pivot: opSetPivot,
  duplicate: opDuplicate,
  mirror: opMirror,
  auto_uv: opAutoUv,
  set_uv: opSetUv,
  assign_texture: opAssignTexture,
};

/** Parses one op against the contract (applies zod defaults); INVALID_OP with the first issue. */
function checkOp(raw: unknown): ModelOpT {
  const r = ModelOp.safeParse(raw);
  if (r.success) return r.data;
  const name = (raw as { op?: unknown } | null)?.op;
  if (typeof name !== 'string' || !(MODEL_OP_NAMES as string[]).includes(name)) {
    throw new BbmcpError('INVALID_OP', `Unknown op ${JSON.stringify(name)}.`, {
      hint: `Valid ops: ${MODEL_OP_NAMES.join(', ')}.`,
      candidates: typeof name === 'string' ? nearestNames(name, MODEL_OP_NAMES) : [],
    });
  }
  const issue = r.error.issues[0]!;
  const at = issue.path.length ? `"${issue.path.join('.')}"` : 'op';
  throw new BbmcpError('INVALID_OP', `${name}: ${at}: ${issue.message}`, {
    hint: 'Fix this field; see the model_edit schema for the op.',
  });
}

function asOpError(e: unknown, index: number, op: string): BbmcpError {
  if (e instanceof BbmcpError) {
    const code = e.code === 'INVALID_ARGUMENT' ? 'INVALID_OP' : e.code;
    const message = e.message.startsWith(`${op}`) ? e.message : `${op}: ${e.message}`;
    return new BbmcpError(code, message, {
      ...(e.hint !== undefined ? { hint: e.hint } : {}),
      ...(e.candidates !== undefined ? { candidates: e.candidates } : {}),
      opIndex: index,
    });
  }
  const msg = e instanceof Error ? e.message : String(e);
  return new BbmcpError('INTERNAL', `${op}: ${msg || 'unexpected error'}`, { opIndex: index });
}

const rotated = (r: unknown): boolean => Array.isArray(r) && r.some((v) => Math.abs(Number(v)) > 1e-9);

/**
 * In formats without a bone rig (java_block) Blockbench and Minecraft ignore group rotation, so an
 * edit must not create one: the stored file would disagree with what Blockbench shows (fidelity F2).
 * Existing rotations (from imported files) are left alone; validate reports them.
 * @throws BbmcpError INVALID_OP naming the group.
 */
function refuseGroupRotation(work: ModelDoc, before: ModelDoc, touched: readonly string[], opOf: ReadonlyMap<string, number>): void {
  for (const u of touched) {
    const n = work.node(u);
    if (!n || n.kind !== 'group') continue;
    const rot = (n.data as { rotation?: unknown }).rotation;
    if (!rotated(rot)) continue;
    const old = before.node(u);
    if (old && JSON.stringify((old.data as { rotation?: unknown }).rotation) === JSON.stringify(rot)) continue;
    throw new BbmcpError('INVALID_OP', `Group "${n.path}" would get rotation [${(rot as number[]).join(', ')}], but ${work.format} ignores group rotation (Blockbench and Minecraft show the content unrotated).`, {
      hint: 'Rotate the cubes instead (each cube has one rotation around its own origin), or use a format with bones (bedrock, free).',
      ...(opOf.has(u) ? { opIndex: opOf.get(u)! } : {}),
    });
  }
}

/** Records `index` for every group whose rotation this op changed (relative to the previous value). */
function trackGroupRotations(ctx: BatchContext, before: ModelDoc, index: number): void {
  for (const u of ctx.takeOpTouched()) {
    if (!ctx.has(u) || ctx.kindOf(u) !== 'group') continue;
    const now = JSON.stringify((ctx.dataOf(u) as { rotation?: unknown }).rotation);
    const prev = ctx.lastRotation.get(u) ?? (before.has(u) ? JSON.stringify((before.getNode(u).data as { rotation?: unknown }).rotation) : undefined);
    ctx.lastRotation.set(u, now);
    if (now !== prev) ctx.rotationOp.set(u, index);
  }
}

/**
 * Applies a batch of model ops ATOMICALLY: works on `doc.clone()`, and on the first failing op
 * throws (the input doc is untouched, nothing to roll back).
 *
 * Behaviour (normative; see contract/model-ops.ts descriptions for each op):
 * - Every op is parsed against the contract first (zod defaults applied; INVALID_OP otherwise).
 * - Ops run in order. `as` labels are registered as soon as the op succeeds; any later NodeRef
 *   `"$label"` resolves through them. A label defined twice is INVALID_OP.
 * - add_cube: exactly one of to/size; `to` must be >= `from` on every axis, else INVALID_OP with a
 *   hint (no silent swap). Default origin = center. Faces with a texture and no explicit UV are
 *   packed on that texture (box UV cubes: the box footprint, unless uv_offset is given); faces
 *   without a texture get a size-correct UV at [0,0].
 * - add_tree: creates nodes depth-first; with `mirror`, subtrees lying on one side of the plane are
 *   created ("_l") then mirrored ("_r", UVs shared and mirrored); nodes straddling the plane are
 *   created once. Labels: "$x" original, "$x_l"/"$x_r" sides.
 * - update: `set` first, then move, grow, rotate_by. move on a group translates every descendant
 *   and the group origin. grow on a group or mesh → INVALID_OP. Box UV cubes re-layout after resizes.
 * - delete: removes subtrees; deleting an already-deleted descendant in the same op is not an error.
 * - reparent: no coordinate compensation (coordinates are absolute). CYCLE errors propagate.
 * - duplicate: copy i (1-based) of the subtree gets offset*i and rotate_step*i around pivot
 *   (rotation composed into each copied root's rotation and its position rotated around pivot).
 * - mirror: copies with coordinates reflected across the plane, rotations negated on the two other
 *   axes, faces swapped and UVs flipped (box UV, x axis: mirror_uv toggled), names swapped _l/_r.
 * - auto_uv: shelf-packs islands at the requested texel density next to UVs already in use; grows
 *   the texture (and, in shared-resolution formats, the project resolution) when grow_texture.
 * - Errors: every failure in op i is a BbmcpError with `opIndex: i` (INVALID_ARGUMENT from doc
 *   primitives becomes INVALID_OP); NOT_FOUND/AMBIGUOUS keep their `candidates`. Unknown exceptions
 *   become INTERNAL with opIndex.
 * - Performance budget: 200 ops on a 2000-element model, lints included, < 150 ms.
 *
 * @throws BbmcpError REVISION_MISMATCH | INVALID_OP | NOT_FOUND | AMBIGUOUS | CYCLE | UNSUPPORTED | LIMIT_EXCEEDED
 */
export function applyOps(doc: ModelDoc, ops: ModelOpT[], options: ApplyOpsOptions = {}): ApplyOpsResult {
  const previousRevision = doc.revision();
  if (options.ifRevision !== undefined && options.ifRevision !== previousRevision) {
    throw revisionMismatch(previousRevision, options.ifRevision);
  }
  const work = doc.clone();
  const ctx = new BatchContext(work, doc, options.mirrorPlane);
  const maxNodes = DEFAULT_PARSE_LIMITS.maxNodes;

  ops.forEach((raw, index) => {
    const tag = typeof raw === 'object' && raw !== null ? (raw as { op?: unknown }).op : undefined;
    const name = typeof tag === 'string' ? tag : 'op';
    ctx.opIndex = index;
    try {
      const op = checkOp(raw);
      (HANDLERS[op.op] as (c: BatchContext, o: ModelOpT, i: number) => void)(ctx, op, index);
      // Remember which op last changed each group's rotation, so the refusal below can name it.
      if (!work.boneRig) trackGroupRotations(ctx, doc, index);
      if (work.model.elements.length + work.model.groups.length > maxNodes) {
        throw new BbmcpError('LIMIT_EXCEEDED', `The model would exceed ${maxNodes} nodes.`, {
          hint: 'Use fewer copies (count) or split the model.',
        });
      }
    } catch (e) {
      throw asOpError(e, index, name);
    }
  });

  const exists = (u: string) => work.has(u);
  const touched = [...ctx.touched].filter(exists);
  if (!work.boneRig) refuseGroupRotation(work, doc, touched, ctx.rotationOp);
  const labels: Record<string, string> = {};
  for (const [k, u] of Object.entries(ctx.labels)) if (exists(u)) labels[k] = u;

  let warnings: IssueT[] = [];
  let lints: LintStatus = 'disabled';
  if (options.validate !== false) {
    try {
      warnings = touched.length ? (options.lint ?? lintNodes)(work, touched) : [];
      lints = 'ran';
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'NOT_IMPLEMENTED') lints = 'unavailable';
      else {
        lints = 'failed';
        warnings = [{ rule: 'lint.unavailable', severity: 'info', message: `Lints could not run: ${e instanceof Error ? e.message : String(e)}` }];
      }
    }
  }

  // Implicit side effects first: they explain surprising images (e.g. a grown texture).
  if (ctx.notices.length) warnings = [...ctx.notices.map((n): IssueT => ({ rule: n.rule, severity: 'warning', message: n.message })), ...warnings];

  const fmt = { id: (u: string) => (work.has(u) ? work.shortId(u) : u.replace(/-/g, '').slice(0, 8)) };
  return {
    doc: work,
    previousRevision,
    revision: work.revision(),
    applied: ops.length,
    labels,
    created: ctx.created.filter(exists),
    touched,
    removed: ctx.removed,
    changes: ctx.changes.map((c) => ({ index: c.index, op: c.op as ModelOpT['op'], summary: c.render(fmt) })),
    warnings,
    lints,
  };
}

/** Result size caps (results stay small, never past ~25k tokens in either channel). */
export const MAX_RESULT_WARNINGS = 50;
export const MAX_RESULT_CHANGES = 100;

/** First `max` lines plus one "(+N more)" line. */
export function capLines(lines: string[], max: number): string[] {
  return lines.length <= max ? lines : [...lines.slice(0, max), `(+${lines.length - max} more)`];
}

/**
 * Builds the model_edit structuredContent from a result (ids are short ids of `result.doc`;
 * `created` maps "$label" → short id; bounds rounded to 1e-4). `file`/`project` are added by the
 * server. A dry run reports `revision` = `previous_revision`: nothing was saved.
 */
export function buildEditOutput(result: ApplyOpsResult, opts: { dryRun: boolean }): Omit<ModelEditOutputT, 'file' | 'project'> {
  const doc = result.doc;
  const created: Record<string, string> = {};
  for (const [label, uuid] of Object.entries(result.labels)) created[`$${label}`] = doc.shortId(uuid);
  const b = doc.bounds();
  const bounds = b
    ? (() => {
        const min = roundVec(b.min), max = roundVec(b.max);
        return { min, max, size: roundVec([max[0] - min[0], max[1] - min[1], max[2] - min[2]]) };
      })()
    : null;
  return {
    revision: opts.dryRun ? result.previousRevision : result.revision,
    previous_revision: result.previousRevision,
    dry_run: opts.dryRun,
    applied: result.applied,
    created,
    created_ids: result.created.map((u) => doc.shortId(u)),
    changes: capLines(result.changes.map((c) => c.summary), MAX_RESULT_CHANGES),
    ...(result.removed.length ? { removed: capLines(result.removed.map((r) => r.path), MAX_RESULT_CHANGES) } : {}),
    bounds,
    warnings: result.warnings.slice(0, MAX_RESULT_WARNINGS),
    ...(result.warnings.length > MAX_RESULT_WARNINGS ? { warnings_omitted: result.warnings.length - MAX_RESULT_WARNINGS } : {}),
    lints: result.lints,
  };
}
