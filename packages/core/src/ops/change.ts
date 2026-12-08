/**
 * Change ops: update (absolute + relative), delete, reparent, rename, set_pivot.
 */
import type { BbCube, BbMesh, Vec3 } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import type { ModelOpT } from '../contract/model-ops.js';
import { applyAffine, invertRigid, rotationAround, round4 } from '../doc/math.js';
import type { NodeKind } from '../doc/model-doc.js';
import { add3, fmtVec, sub3, type BatchContext, type NodeData } from './context.js';
import { inverseRotate, rotate, setRotation, translateNode } from './geometry.js';
import { applyBoxUv } from './uv.js';

type UpdateOpT = Extract<ModelOpT, { op: 'update' }>;
type UpdateSetT = NonNullable<UpdateOpT['set']>;
type DeleteOpT = Extract<ModelOpT, { op: 'delete' }>;
type ReparentOpT = Extract<ModelOpT, { op: 'reparent' }>;
type RenameOpT = Extract<ModelOpT, { op: 'rename' }>;
type SetPivotOpT = Extract<ModelOpT, { op: 'set_pivot' }>;

const ALLOWED: Record<NodeKind, ReadonlySet<string>> = {
  group: new Set(['name', 'origin', 'rotation', 'color', 'visibility', 'export', 'mirror_uv', 'shade']),
  cube: new Set(['name', 'from', 'to', 'size', 'origin', 'rotation', 'inflate', 'color', 'visibility', 'export', 'box_uv', 'uv_offset', 'mirror_uv', 'shade']),
  mesh: new Set(['name', 'origin', 'rotation', 'color', 'visibility', 'export']),
  other: new Set(['name', 'origin', 'rotation', 'color', 'visibility', 'export']),
};

const BOX_LAYOUT_KEYS = ['from', 'to', 'size', 'box_uv', 'uv_offset', 'mirror_uv'];
const round3 = (v: Vec3): Vec3 => [round4(v[0]), round4(v[1]), round4(v[2])];

function isBox(ctx: BatchContext, c: BbCube): boolean {
  return (c.box_uv ?? ctx.work.boxUv) === true;
}

function checkOrdered(from: Vec3, to: Vec3, what: string): void {
  if (to.some((v, k) => v < from[k]!)) {
    throw new BbmcpError('INVALID_OP', `${what} would make "to" smaller than "from" (from ${fmtVec(from)}, to ${fmtVec(to)}).`, {
      hint: '"from" is the min corner and "to" the max corner on every axis.',
    });
  }
}

function applySet(ctx: BatchContext, uuid: string, kind: NodeKind, set: UpdateSetT): void {
  const keys = Object.keys(set).filter((k) => (set as Record<string, unknown>)[k] !== undefined);
  const bad = keys.filter((k) => !ALLOWED[kind].has(k));
  if (bad.length) {
    throw new BbmcpError('INVALID_OP', `Cannot set ${bad.map((k) => `"${k}"`).join(', ')} on ${kind} "${ctx.nameOf(uuid)}".`, {
      hint: `Fields allowed on a ${kind}: ${[...ALLOWED[kind]].join(', ')}.`,
    });
  }
  const data = ctx.dataOf(uuid) as Record<string, unknown>;
  if (kind === 'cube') {
    const c = data as BbCube;
    if (set.to && set.size) {
      throw new BbmcpError('INVALID_OP', 'Give "to" or "size", not both.', { hint: '"size" keeps "from" and sets to = from + size.' });
    }
    if (set.from || set.to || set.size) {
      const from: Vec3 = set.from ? [...set.from] : c.from;
      const to: Vec3 = set.to ? [...set.to] : set.size ? add3(from, set.size) : c.to;
      checkOrdered(from, to, 'This update');
      c.from = from;
      c.to = to;
    }
  }
  if (set.name !== undefined) {
    ctx.work.updateNode(uuid, { name: set.name });
  }
  if (set.origin) data.origin = [...set.origin];
  if (set.rotation) setRotation(kind, data as NodeData, set.rotation);
  for (const k of ['color', 'visibility', 'export', 'inflate', 'box_uv', 'mirror_uv', 'shade'] as const) {
    if (set[k] !== undefined) data[k] = set[k];
  }
  if (set.uv_offset) data.uv_offset = [...set.uv_offset];
  if (kind === 'cube' && isBox(ctx, data as BbCube) && BOX_LAYOUT_KEYS.some((k) => keys.includes(k))) {
    applyBoxUv(data as BbCube);
    ctx.uvGeneration++;
  }
}

/** update: `set` (absolute) then move, grow, rotate_by on one or more nodes. */
export function opUpdate(ctx: BatchContext, op: UpdateOpT, i: number): void {
  if (!op.set && !op.move && op.grow === undefined && !op.rotate_by) {
    throw new BbmcpError('INVALID_OP', 'update needs at least one of "set", "move", "grow", "rotate_by".', {
      hint: 'Example: {op:"update", target:"head", move:[0,2,0]}.',
    });
  }
  const targets = ctx.resolveMany(op.target);
  const targetSet = new Set(targets);
  let affected = 0;
  for (const t of targets) {
    const kind = ctx.kindOf(t);
    const data = ctx.dataOf(t);
    if (op.set) applySet(ctx, t, kind, op.set);
    // A group's move already carries its subtree: a target below another moved group must not move twice.
    if (op.move && !ctx.work.ancestors(t).some((a) => targetSet.has(a) && ctx.kindOf(a) === 'group')) {
      const nodes = kind === 'group' ? ctx.subtree(t) : [t];
      for (const u of nodes) {
        translateNode(ctx.kindOf(u), ctx.dataOf(u), op.move);
        ctx.touch(u);
      }
      affected += nodes.length - 1;
    }
    if (op.grow !== undefined) {
      if (kind !== 'cube') {
        throw new BbmcpError('INVALID_OP', `grow only applies to cubes; "${ctx.nameOf(t)}" is a ${kind}.`, {
          hint: kind === 'group' ? 'Target the cubes inside the group (e.g. "body/**" is not a ref; list their ids), or use set.size.' : 'Edit mesh vertices with a new add_mesh.',
        });
      }
      const g: Vec3 = typeof op.grow === 'number' ? [op.grow, op.grow, op.grow] : op.grow;
      const c = data as BbCube;
      const from = sub3(c.from, g), to = add3(c.to, g);
      checkOrdered(from, to, `grow ${fmtVec(g)}`);
      c.from = round3(from);
      c.to = round3(to);
      if (isBox(ctx, c)) {
        applyBoxUv(c);
        ctx.uvGeneration++;
      }
    }
    if (op.rotate_by) setRotation(kind, data, add3((data.rotation as Vec3 | undefined) ?? [0, 0, 0], op.rotate_by));
    ctx.touch(t);
  }
  ctx.work.touch();
  const parts = [
    op.set ? `set ${Object.keys(op.set).join(',')}` : '',
    op.move ? `move ${fmtVec(op.move)}` : '',
    op.grow !== undefined ? `grow ${typeof op.grow === 'number' ? op.grow : fmtVec(op.grow)}` : '',
    op.rotate_by ? `rotate_by ${fmtVec(op.rotate_by)}` : '',
  ].filter(Boolean);
  const label = targets.length === 1 ? `"${ctx.nameOf(targets[0]!)}"` : `${targets.length} nodes`;
  const extra = affected ? ` (+${affected} descendants moved)` : '';
  ctx.change(i, op.op, (f) => `update ${label}${targets.length === 1 ? ` #${f.id(targets[0]!)}` : ''}: ${parts.join('; ')}${extra}`);
}

/** delete: removes subtrees. */
export function opDelete(ctx: BatchContext, op: DeleteOpT, i: number): void {
  const targets = ctx.resolveMany(op.target);
  const names = targets.map((u) => ctx.nameOf(u));
  let total = 0;
  for (const u of targets) if (ctx.has(u)) total += ctx.removeSubtree(u);
  const label = targets.length === 1 ? `"${names[0]}"` : `${targets.length} nodes`;
  ctx.change(i, op.op, () => `delete ${label}${total > targets.length ? ` (${total} nodes with descendants)` : ''}`);
}

/** reparent: moves nodes under a group (or root) without coordinate compensation. */
export function opReparent(ctx: BatchContext, op: ReparentOpT, i: number): void {
  const targets = ctx.resolveMany(op.target);
  const parent = ctx.resolveParent(op.parent);
  targets.forEach((u, k) => {
    ctx.work.reparent(u, parent, op.index === undefined ? undefined : op.index + k);
    ctx.touch(u);
  });
  const label = targets.length === 1 ? `"${ctx.nameOf(targets[0]!)}"` : `${targets.length} nodes`;
  ctx.change(i, op.op, () => `reparent ${label} → ${parent ? `"${ctx.nameOf(parent)}"` : 'root'}`);
}

/** rename: renames one node. */
export function opRename(ctx: BatchContext, op: RenameOpT, i: number): void {
  const u = ctx.resolve(op.target);
  const before = ctx.nameOf(u);
  ctx.work.updateNode(u, { name: op.name });
  ctx.touch(u);
  ctx.change(i, op.op, (f) => `rename "${before}" → "${op.name}" #${f.id(u)}`);
}

/** Point of the node's own (unrotated) geometry for a named pivot, in the node's coordinate frame. */
function namedPivot(ctx: BatchContext, uuid: string, kind: NodeKind, which: 'center' | 'bottom_center' | 'top_center'): Vec3 {
  let min: Vec3 | undefined, max: Vec3 | undefined;
  const grow = (p: Vec3) => {
    if (!min || !max) {
      min = [...p];
      max = [...p];
      return;
    }
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, p[k]!);
      max[k] = Math.max(max[k]!, p[k]!);
    }
  };
  if (kind === 'cube') {
    const c = ctx.dataOf(uuid) as BbCube;
    grow(c.from);
    grow(c.to);
  } else if (kind === 'mesh') {
    for (const v of Object.values((ctx.dataOf(uuid) as BbMesh).vertices)) grow(v);
  } else if (kind === 'group') {
    const toGroup = invertRigid(ctx.work.worldTransform(uuid));
    for (const u of ctx.subtree(uuid)) {
      if (u === uuid || ctx.kindOf(u) === 'group') continue;
      for (const p of ctx.work.worldPoints(u)) grow(applyAffine(toGroup, p));
    }
  }
  if (!min || !max) {
    throw new BbmcpError('INVALID_OP', `"${ctx.nameOf(uuid)}" has no geometry to take "${which}" from.`, {
      hint: 'Give the pivot as [x, y, z] in px.',
    });
  }
  const c: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  if (which === 'bottom_center') c[1] = min[1];
  if (which === 'top_center') c[1] = max[1];
  return c;
}

/**
 * set_pivot: new origin without moving the geometry. A named pivot is a point of the node's own
 * unrotated geometry (cube box, mesh vertices, or a group's content in the group frame). When the
 * node is rotated, its geometry is shifted so the world-space result is unchanged.
 */
export function opSetPivot(ctx: BatchContext, op: SetPivotOpT, i: number): void {
  const u = ctx.resolve(op.target);
  const kind = ctx.kindOf(u);
  const data = ctx.dataOf(u);
  const rot = data.rotation as Vec3 | undefined;
  const o: Vec3 = (data.origin as Vec3 | undefined) ?? [0, 0, 0];
  let next: Vec3;
  if (Array.isArray(op.origin)) next = [...op.origin] as Vec3;
  else {
    const local = namedPivot(ctx, u, kind, op.origin);
    // java_block ignores group rotation: a group's content is already in world coordinates.
    const ignoresRot = kind === 'group' && !ctx.work.boneRig;
    next = kind === 'mesh' ? add3(rotate(rot, local), o) : ignoresRot ? local : applyAffine(rotationAround(rot, o), local);
  }
  next = round3(next);
  const d = sub3(next, o);
  if (kind === 'mesh') {
    // Vertices are relative to the origin: keep world positions (R v + o) unchanged.
    const back = inverseRotate(rot, sub3(o, next));
    const m = data as BbMesh;
    for (const [k, v] of Object.entries(m.vertices)) m.vertices[k] = round3(add3(v, back));
  } else {
    // Rotation around a moved pivot shifts the geometry by (I - R⁻¹)·d; compensate.
    // No compensation where the format ignores the (stored) group rotation.
    const shift = kind === 'group' && !ctx.work.boneRig ? ([0, 0, 0] as Vec3) : round3(sub3(d, inverseRotate(rot, d)));
    if (shift.some((v) => v !== 0)) {
      if (kind === 'cube') translateNode('cube', data, shift);
      if (kind === 'group') {
        for (const s of ctx.subtree(u)) {
          if (s === u) continue;
          translateNode(ctx.kindOf(s), ctx.dataOf(s), shift);
          ctx.touch(s);
        }
      }
    }
  }
  data.origin = next;
  ctx.touch(u);
  ctx.work.touch();
  ctx.change(i, op.op, (f) => `set_pivot "${ctx.nameOf(u)}" #${f.id(u)} @${fmtVec(next)}`);
}
