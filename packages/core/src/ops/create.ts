/**
 * Create ops: add_group, add_cube, add_mesh, add_tree (with mirror).
 */
import type { BbCube, BbCubeFace, BbMesh, BbMeshFace, FaceName, Vec2, Vec3 } from '../bbmodel/types.js';
import { FACE_NAMES } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import type { ModelOpT, TreeNodeT } from '../contract/model-ops.js';
import { add3, fmtVec, isZero3, type BatchContext } from './context.js';
import { AXIS_INDEX, type Axis } from './geometry.js';
import { sideName, sideOf } from './names.js';
import { mirrorCopy } from './repeat.js';
import { applyBoxUv, layoutUvs, naturalMeshUv, naturalUv, type UvItem } from './uv.js';

type AddGroupOpT = Extract<ModelOpT, { op: 'add_group' }>;
type AddCubeOpT = Extract<ModelOpT, { op: 'add_cube' }>;
type AddMeshOpT = Extract<ModelOpT, { op: 'add_mesh' }>;
type AddTreeOpT = Extract<ModelOpT, { op: 'add_tree' }>;
type TreeGroupT = Extract<TreeNodeT, { group: string }>;
type TreeCubeT = Extract<TreeNodeT, { cube: string }>;

/** Cube fields shared by add_cube and add_tree cube nodes. */
export type CubeFields = Omit<AddCubeOpT, 'op' | 'as' | 'name' | 'parent' | 'index'>;

interface Place {
  parent: string | null;
  index?: number;
}

const where = (ctx: BatchContext, parent: string | null) => (parent ? `under "${ctx.nameOf(parent)}"` : 'at root');

// ------------------------------------------------------------------ groups

/** Creates a group. Default pivot: [8,8,8] in Java block models, else [0,0,0]. */
export function createGroup(
  ctx: BatchContext,
  spec: { name: string; origin?: Vec3 | undefined; rotation?: Vec3 | undefined; color?: number | undefined },
  place: Place,
): string {
  const origin = spec.origin ?? (ctx.java ? [8, 8, 8] : [0, 0, 0]);
  const uuid = ctx.work.addGroup(
    {
      name: spec.name,
      origin: [...origin] as Vec3,
      rotation: spec.rotation ? ([...spec.rotation] as Vec3) : [0, 0, 0],
      ...(spec.color !== undefined ? { color: spec.color } : {}),
    },
    { parent: place.parent, ...(place.index !== undefined ? { index: place.index } : {}) },
  );
  ctx.registerCreated(uuid, 'group');
  return uuid;
}

/** add_group: one empty group (bone). */
export function opAddGroup(ctx: BatchContext, op: AddGroupOpT, i: number): void {
  const parent = ctx.resolveParent(op.parent);
  const uuid = createGroup(ctx, op, { parent, ...(op.index !== undefined ? { index: op.index } : {}) });
  if (op.as) ctx.defineLabel(op.as, uuid);
  ctx.change(i, op.op, (f) => `add_group "${op.name}" #${f.id(uuid)} ${where(ctx, parent)}`);
}

// ------------------------------------------------------------------ cubes

function resolveTo(fields: CubeFields): Vec3 {
  const { from } = fields;
  if (fields.size) {
    if (fields.size.some((s) => s < 0)) {
      throw new BbmcpError('INVALID_OP', `size must be >= 0 on every axis (got ${fmtVec(fields.size)}).`, {
        hint: 'Give a positive size [w, h, d] in px, starting at "from" (the min corner).',
      });
    }
    return add3(from, fields.size);
  }
  const to = fields.to!;
  if (to.some((v, k) => v < from[k]!)) {
    throw new BbmcpError('INVALID_OP', `"to" must be >= "from" on every axis (from ${fmtVec(from)}, to ${fmtVec(to)}).`, {
      hint: `"from" is the min corner and "to" the max corner; use from [${from.map((v, k) => Math.min(v, to[k]!)).join(', ')}] to [${from.map((v, k) => Math.max(v, to[k]!)).join(', ')}], or "size".`,
    });
  }
  return [to[0], to[1], to[2]];
}

/**
 * Creates one cube. UVs: box UV cubes use `uv_offset` (or are packed on their texture); per-face
 * cubes keep explicit face UVs, pack the faces that have a texture, and give untextured faces a
 * size-correct UV at [0, 0].
 */
export function createCube(ctx: BatchContext, name: string, fields: CubeFields, place: Place): string {
  const to = resolveTo(fields);
  const box = fields.box_uv ?? ctx.work.boxUv;
  const cubeTex = ctx.textureValue(fields.texture);
  const faces: Partial<Record<FaceName, BbCubeFace>> = {};
  const explicitUv = new Set<FaceName>();
  for (const f of FACE_NAMES) {
    const spec = fields.faces?.[f];
    const face: BbCubeFace = { uv: spec?.uv ? [...spec.uv] : [0, 0, 0, 0] };
    if (spec?.uv) explicitUv.add(f);
    const tex = spec?.texture !== undefined ? ctx.textureValue(spec.texture) : cubeTex;
    if (tex !== undefined) face.texture = tex;
    if (spec?.rotation) face.rotation = spec.rotation;
    if (spec?.cullface !== undefined) face.cullface = spec.cullface;
    if (spec?.tint !== undefined) face.tint = spec.tint;
    if (spec?.enabled !== undefined) face.enabled = spec.enabled;
    faces[f] = face;
  }
  if (box && explicitUv.size) {
    throw new BbmcpError('INVALID_OP', 'Box UV cubes take "uv_offset", not per-face "uv".', {
      hint: 'Remove faces.*.uv, or set box_uv:false for per-face UVs.',
    });
  }
  const spec: Partial<BbCube> & { from: Vec3; to: Vec3 } = {
    name,
    box_uv: box,
    from: [...fields.from] as Vec3,
    to,
    faces,
  };
  if (fields.origin) spec.origin = [...fields.origin] as Vec3;
  if (fields.rotation && !isZero3(fields.rotation)) spec.rotation = [...fields.rotation] as Vec3;
  if (fields.inflate !== undefined) spec.inflate = fields.inflate;
  if (fields.uv_offset) spec.uv_offset = [...fields.uv_offset] as Vec2;
  if (fields.mirror_uv !== undefined) spec.mirror_uv = fields.mirror_uv;
  if (fields.color !== undefined) spec.color = fields.color;
  if (fields.shade !== undefined) spec.shade = fields.shade;
  const uuid = ctx.work.addCube(spec, { parent: place.parent, ...(place.index !== undefined ? { index: place.index } : {}) });
  ctx.registerCreated(uuid, 'cube');
  const cube = ctx.dataOf(uuid) as BbCube;

  // Explicitly placed UVs are not in the per-batch occupancy cache: invalidate it.
  if (explicitUv.size || (box && fields.uv_offset)) ctx.uvGeneration++;
  const items: UvItem[] = [];
  if (box) {
    const tex = FACE_NAMES.map((f) => faces[f]!.texture).find((t): t is number => typeof t === 'number');
    if (fields.uv_offset || tex === undefined) applyBoxUv(cube);
    else items.push({ kind: 'box', uuid, space: tex });
  } else {
    for (const f of FACE_NAMES) {
      if (explicitUv.has(f)) continue;
      const tex = cube.faces[f]!.texture;
      if (typeof tex === 'number') items.push({ kind: 'face', uuid, face: f, space: tex });
      else cube.faces[f]!.uv = naturalUv(cube, f);
    }
  }
  if (items.length) noteGrowth(ctx, layoutUvs(ctx, items, { padding: 0, grow: true, fresh: true }).notes, cube.name);
  return uuid;
}

/** Reports texture/resolution growth caused implicitly by packing a new element's faces. */
function noteGrowth(ctx: BatchContext, notes: readonly string[], name: string): void {
  for (const note of notes) {
    ctx.notices.push({
      rule: 'edit.texture_grown',
      message: `Packing the faces of "${name}" ${note}. New texels are filled with the texture's main colour; paint them with texture_edit (model_render uv:true shows the layout).`,
    });
  }
}

/** add_cube: one cube from from + to|size. */
export function opAddCube(ctx: BatchContext, op: AddCubeOpT, i: number): void {
  const parent = ctx.resolveParent(op.parent);
  const { op: _op, as, name, parent: _p, index, ...fields } = op;
  const uuid = createCube(ctx, name ?? 'cube', fields, { parent, ...(index !== undefined ? { index } : {}) });
  if (as) ctx.defineLabel(as, uuid);
  const c = ctx.dataOf(uuid) as BbCube;
  ctx.change(i, op.op, (f) => `add_cube "${c.name}" #${f.id(uuid)} ${fmtVec(c.from)}→${fmtVec(c.to)} ${where(ctx, parent)}`);
}

// ------------------------------------------------------------------ meshes

/** add_mesh: one polygon mesh (refused in Java block models). */
export function opAddMesh(ctx: BatchContext, op: AddMeshOpT, i: number): void {
  if (ctx.java) {
    throw new BbmcpError('UNSUPPORTED', 'Java block models cannot contain meshes.', {
      hint: 'Build the shape from cubes (add_cube / add_tree), or use a generic or Bedrock model.',
    });
  }
  const parent = ctx.resolveParent(op.parent);
  const keys = op.vertices.map((_, k) => `v${k}`);
  const vertices: Record<string, Vec3> = {};
  op.vertices.forEach((v, k) => (vertices[keys[k]!] = [v[0], v[1], v[2]]));
  const meshTex = ctx.textureValue(op.texture);
  const faces: Record<string, BbMeshFace> = {};
  const explicit = new Set<string>();
  op.faces.forEach((spec, k) => {
    const bad = spec.vertices.find((v) => v >= keys.length);
    if (bad !== undefined) {
      throw new BbmcpError('INVALID_OP', `Face ${k} uses vertex ${bad}, but there are only ${keys.length} vertices.`, {
        hint: `Vertex indices are 0..${keys.length - 1}.`,
      });
    }
    if (new Set(spec.vertices).size !== spec.vertices.length) {
      throw new BbmcpError('INVALID_OP', `Face ${k} repeats a vertex.`, { hint: 'Each face lists 3 or 4 distinct vertex indices.' });
    }
    if (spec.uv && spec.uv.length !== spec.vertices.length) {
      throw new BbmcpError('INVALID_OP', `Face ${k} has ${spec.vertices.length} vertices but ${spec.uv.length} UVs.`, {
        hint: 'Give one [u, v] per vertex, in the same order, or omit "uv" for automatic UVs.',
      });
    }
    const vk = spec.vertices.map((v) => keys[v]!);
    const uv: Record<string, Vec2> = {};
    if (spec.uv) {
      explicit.add(`f${k}`);
      spec.uv.forEach((q, j) => (uv[vk[j]!] = [q[0], q[1]]));
    }
    const face: BbMeshFace = { uv, vertices: vk };
    const tex = spec.texture !== undefined ? ctx.textureValue(spec.texture) : meshTex;
    if (tex !== undefined) face.texture = tex;
    faces[`f${k}`] = face;
  });
  const uuid = ctx.work.addMesh(
    {
      name: op.name ?? 'mesh',
      ...(op.origin ? { origin: [...op.origin] as Vec3 } : {}),
      ...(op.rotation ? { rotation: [...op.rotation] as Vec3 } : {}),
      vertices,
      faces,
    },
    { parent, ...(op.index !== undefined ? { index: op.index } : {}) },
  );
  ctx.registerCreated(uuid, 'mesh');
  const mesh = ctx.dataOf(uuid) as BbMesh;
  if (explicit.size) ctx.uvGeneration++;
  const items: UvItem[] = [];
  for (const [key, face] of Object.entries(mesh.faces)) {
    if (explicit.has(key)) continue;
    if (typeof face.texture === 'number') items.push({ kind: 'mesh', uuid, face: key, space: face.texture });
    else face.uv = naturalMeshUv(mesh, key);
  }
  if (items.length) noteGrowth(ctx, layoutUvs(ctx, items, { padding: 0, grow: true, fresh: true }).notes, mesh.name);
  if (op.as) ctx.defineLabel(op.as, uuid);
  ctx.change(i, op.op, (f) => `add_mesh "${mesh.name}" #${f.id(uuid)} v${keys.length} f${op.faces.length} ${where(ctx, parent)}`);
}

// ------------------------------------------------------------------ trees

interface MirrorSpec {
  axis: Axis;
  plane: number;
}

/** Side of the mirror plane a tree node lies on: -1 / +1, or 0 when it straddles (or sits on) it. */
function classify(node: TreeNodeT, m: MirrorSpec, java: boolean, memo: Map<TreeNodeT, number>): number {
  const hit = memo.get(node);
  if (hit !== undefined) return hit;
  const i = AXIS_INDEX[m.axis];
  let side: number;
  if ('cube' in node) {
    const a = node.from[i]!;
    const b = node.size ? a + node.size[i]! : (node.to?.[i] ?? a);
    const lo = Math.min(a, b), hi = Math.max(a, b);
    side = hi <= m.plane && lo < m.plane ? -1 : lo >= m.plane && hi > m.plane ? 1 : 0;
  } else {
    const origin = node.origin ?? (java ? [8, 8, 8] : [0, 0, 0]);
    const sides = (node.children ?? []).map((c) => classify(c, m, java, memo));
    const o = origin[i]!;
    if (o !== m.plane) sides.push(o < m.plane ? -1 : 1);
    side = sides.length && !sides.includes(0) && sides.every((s) => s === sides[0]) ? sides[0]! : 0;
  }
  memo.set(node, side);
  return side;
}

/**
 * add_tree: creates the nodes depth-first. With `mirror`, every subtree that lies entirely on one
 * side of the plane is created once (unmarked names get the root's side marker, "_l" by default) and then
 * mirrored right after it (named "_r", UVs shared and mirrored); subtrees that straddle the plane
 * are created once and their children are considered one by one.
 */
export function opAddTree(ctx: BatchContext, op: AddTreeOpT, i: number): void {
  const parent = ctx.resolveParent(op.parent);
  const mirror: MirrorSpec | undefined = op.mirror ? { axis: op.mirror, plane: op.mirror_plane ?? ctx.defaultMirrorPlane } : undefined;
  const memo = new Map<TreeNodeT, number>();
  const firstCreated = ctx.created.length;
  let pairs = 0;

  /** Creates `node` (and its subtree) as given; returns its uuid. Labels only when `label`. */
  const createPlain = (node: TreeNodeT, place: Place, rename: ((n: string) => string) | undefined, made: Map<TreeNodeT, string>, label: boolean): string => {
    let uuid: string;
    if ('group' in node) {
      const g = node as TreeGroupT;
      uuid = createGroup(ctx, { name: rename ? rename(g.group) : g.group, origin: g.origin, rotation: g.rotation, color: g.color }, place);
      made.set(node, uuid);
      if (label && g.as) ctx.defineLabel(g.as, uuid);
      for (const child of g.children ?? []) createPlain(child, { parent: uuid }, rename, made, label);
    } else {
      const { cube, as, ...fields } = node as TreeCubeT;
      uuid = createCube(ctx, rename ? rename(cube) : cube, fields, place);
      made.set(node, uuid);
      if (label && as) ctx.defineLabel(as, uuid);
    }
    return uuid;
  };

  /** Creates `node` honouring the mirror; returns how many siblings were inserted (1 or 2). */
  const emit = (node: TreeNodeT, place: Place): number => {
    if (!mirror) {
      createPlain(node, place, undefined, new Map(), true);
      return 1;
    }
    const side = classify(node, mirror, ctx.java, memo);
    if (side === 0) {
      if ('cube' in node) {
        createPlain(node, place, undefined, new Map(), true);
        return 1;
      }
      const g = node as TreeGroupT;
      const uuid = createGroup(ctx, { name: g.group, origin: g.origin, rotation: g.rotation, color: g.color }, place);
      if (g.as) ctx.defineLabel(g.as, uuid);
      for (const child of g.children ?? []) emit(child, { parent: uuid });
      return 1;
    }
    const made = new Map<TreeNodeT, string>();
    const marker = sideOf('group' in node ? node.group : node.cube) ?? 'l';
    const original = createPlain(node, place, (n) => sideName(n, marker), made, false);
    const copies = mirrorCopy(ctx, original, mirror.axis, mirror.plane, true);
    pairs++;
    for (const [spec, uuid] of made) {
      if (!spec.as) continue;
      const copy = copies.get(uuid)!;
      ctx.defineLabel(spec.as, uuid);
      for (const u of [uuid, copy]) {
        const s = sideOf(ctx.nameOf(u));
        if (s) ctx.defineLabel(`${spec.as}_${s}`, u);
      }
    }
    return 2;
  };

  let index = op.index;
  for (const node of op.nodes) {
    const n = emit(node, { parent, ...(index !== undefined ? { index } : {}) });
    if (index !== undefined) index += n;
  }
  const made = ctx.created.slice(firstCreated);
  const groups = made.filter((u) => ctx.has(u) && ctx.kindOf(u) === 'group').length;
  const cubes = made.length - groups;
  const mirrorNote = mirror ? `, mirror ${mirror.axis}=${mirror.plane} (${pairs} pair${pairs === 1 ? '' : 's'})` : '';
  ctx.change(i, op.op, () => `add_tree: ${groups} group${groups === 1 ? '' : 's'}, ${cubes} cube${cubes === 1 ? '' : 's'}${mirrorNote} ${where(ctx, parent)}`);
}
