/**
 * Repeat ops: duplicate (count, offset, rotate_step) and mirror of existing subtrees.
 */
import type { BbCube, BbElement, BbGroup, Vec3 } from '../bbmodel/types.js';
import type { ModelOpT } from '../contract/model-ops.js';
import type { NodeKind } from '../doc/model-doc.js';
import { add3, fmtVec, isZero3, scale3, type BatchContext, type NodeData } from './context.js';
import { mirrorNode, rotateRootAround, translateNode, type Axis } from './geometry.js';
import { mirroredName } from './names.js';

type DuplicateOpT = Extract<ModelOpT, { op: 'duplicate' }>;
type MirrorOpT = Extract<ModelOpT, { op: 'mirror' }>;

/**
 * Deep-copies the subtree of `root` with new uuids. The root copy goes under `parent` at `index`;
 * descendants keep their structure. `transform` edits each copied object before insertion (root
 * first, then pre-order). Returns original uuid → copy uuid.
 */
export function copySubtree(
  ctx: BatchContext,
  root: string,
  parent: string | null,
  index: number | undefined,
  transform: (kind: NodeKind, data: NodeData, isRoot: boolean) => void,
  rename: (name: string, isRoot: boolean) => string,
): Map<string, string> {
  // Snapshot the structure first: the copy may be inserted inside the original subtree.
  const plan: Array<{ uuid: string; parent: string | null }> = [];
  const walk = (u: string, p: string | null) => {
    plan.push({ uuid: u, parent: p });
    // Groups and armature-like elements (outliner node with children) both carry descendants.
    if (ctx.isContainer(u)) for (const c of ctx.work.children(u)) walk(c, u);
  };
  walk(root, null);

  const map = new Map<string, string>();
  for (const { uuid, parent: origParent } of plan) {
    const isRoot = origParent === null;
    const kind = ctx.kindOf(uuid);
    const data = JSON.parse(JSON.stringify(ctx.dataOf(uuid))) as NodeData;
    delete (data as { uuid?: string }).uuid;
    data.name = rename(data.name, isRoot);
    transform(kind, data, isRoot);
    const opts = isRoot ? { parent, ...(index !== undefined ? { index } : {}) } : { parent: map.get(origParent)! };
    const copy =
      kind === 'group'
        ? ctx.work.addGroup(data as BbGroup, opts)
        : ctx.work.addElement(data as BbElement, opts);
    if (kind !== 'group' && ctx.isContainer(uuid)) makeContainer(ctx, copy);
    ctx.registerCreated(copy, kind);
    map.set(uuid, copy);
  }
  return map;
}

/** A copied armature-like element gets an outliner node, so it can hold the copied children. */
function makeContainer(ctx: BatchContext, uuid: string): void {
  ctx.work.makeElementContainer(uuid);
}

function isBoxCube(ctx: BatchContext, kind: NodeKind, data: NodeData): boolean {
  return kind === 'cube' && ((data as BbCube).box_uv ?? ctx.work.boxUv) === true;
}

/**
 * Mirrored copy of a subtree across `axis = plane`, inserted right after the original. With
 * `rename`, every copied node gets its side marker swapped (or "_r" appended).
 */
export function mirrorCopy(ctx: BatchContext, uuid: string, axis: Axis, plane: number, rename: boolean): Map<string, string> {
  const parent = ctx.parentOf(uuid);
  const index = ctx.indexInParent(uuid) + 1;
  return copySubtree(
    ctx,
    uuid,
    parent,
    index,
    (kind, data) => mirrorNode(kind, data, axis, plane, isBoxCube(ctx, kind, data)),
    (name) => (rename ? mirroredName(name) : name),
  );
}

/** duplicate: `count` copies with cumulative offset / rotate_step around a pivot. */
export function opDuplicate(ctx: BatchContext, op: DuplicateOpT, i: number): void {
  const target = ctx.resolve(op.target);
  const count = op.count ?? 1;
  const ownParent = ctx.parentOf(target);
  const parent = op.parent !== undefined ? ctx.resolveParent(op.parent) : ownParent;
  const base = parent === ownParent ? ctx.indexInParent(target) + 1 : undefined;
  const targetData = ctx.dataOf(target);
  const pivot = op.pivot ?? ((targetData.origin as Vec3 | undefined) ?? [0, 0, 0]);
  const copies: string[] = [];
  // Default copy names "<name>_<n>" skip numbers already used by siblings (agent-UX F7: three
  // separate "duplicate count:1" ops used to name every copy "<name>_1").
  const taken = new Set(ctx.work.children(parent).map((u) => ctx.nameOf(u)));
  let nextIndex = 1;
  const defaultName = (name: string): string => {
    while (taken.has(`${name}_${nextIndex}`)) nextIndex++;
    const picked = `${name}_${nextIndex++}`;
    taken.add(picked);
    return picked;
  };
  for (let k = 1; k <= count; k++) {
    const rot = op.rotate_step ? scale3(op.rotate_step, k) : undefined;
    const off = op.offset ? scale3(op.offset, k) : ([0, 0, 0] as Vec3);
    let shift: Vec3 = off;
    const map = copySubtree(
      ctx,
      target,
      parent,
      base !== undefined ? base + k - 1 : undefined,
      (kind, data, isRoot) => {
        if (isRoot) {
          const delta = rot && !isZero3(rot) ? rotateRootAround(kind, data, rot, pivot) : ([0, 0, 0] as Vec3);
          translateNode(kind, data, off);
          shift = add3(delta, off);
        } else {
          translateNode(kind, data, shift);
        }
      },
      (name, isRoot) => (isRoot ? (op.name !== undefined ? op.name.replaceAll('{i}', String(k)) : defaultName(name)) : name),
    );
    copies.push(map.get(target)!);
  }
  if (op.as) {
    ctx.defineLabel(op.as, copies[0]!);
    copies.forEach((u, k) => ctx.defineLabel(`${op.as}_${k + 1}`, u));
  }
  const name = ctx.nameOf(target);
  const parts = [op.offset ? `offset ${fmtVec(op.offset)}` : '', op.rotate_step ? `rotate_step ${fmtVec(op.rotate_step)} around ${fmtVec(pivot)}` : '']
    .filter(Boolean)
    .join(', ');
  ctx.change(i, op.op, (f) => `duplicate "${name}" ×${count}${parts ? ` (${parts})` : ''}: ${copies.map((u) => '#' + f.id(u)).join(' ')}`);
}

/** mirror: mirrored copies of existing subtrees, inserted after each original. */
export function opMirror(ctx: BatchContext, op: MirrorOpT, i: number): void {
  const resolved = ctx.resolveMany(op.target);
  const set = new Set(resolved);
  // A target inside another target's subtree is copied with it already.
  const roots = resolved.filter((u) => !ctx.work.ancestors(u).some((a) => set.has(a)));
  const axis = op.axis ?? 'x';
  const plane = op.plane ?? ctx.defaultMirrorPlane;
  const copies = roots.map((u) => mirrorCopy(ctx, u, axis, plane, op.rename ?? true).get(u)!);
  if (op.as) {
    ctx.defineLabel(op.as, copies[0]!);
    if (copies.length > 1) copies.forEach((u, k) => ctx.defineLabel(`${op.as}_${k + 1}`, u));
  }
  ctx.change(i, op.op, (f) => `mirror ${axis}=${plane}: ${copies.map((u) => `"${ctx.nameOf(u)}" #${f.id(u)}`).join(', ')}`);
}
