/**
 * UV and texture ops: auto_uv, set_uv, assign_texture.
 */
import type { BbCube, BbCubeFace, BbMesh, FaceName } from '../bbmodel/types.js';
import { FACE_NAMES } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import type { ModelOpT } from '../contract/model-ops.js';
import { round4 } from '../doc/math.js';
import { fmtVec, type BatchContext } from './context.js';
import { applyBoxUv, layoutUvs, naturalUv, type UvItem } from './uv.js';

type AutoUvOpT = Extract<ModelOpT, { op: 'auto_uv' }>;
type SetUvOpT = Extract<ModelOpT, { op: 'set_uv' }>;
type AssignTextureOpT = Extract<ModelOpT, { op: 'assign_texture' }>;
type FaceSelT = SetUvOpT['face'];

function faceList(sel: FaceSelT | undefined): FaceName[] {
  if (sel === undefined || sel === 'all') return [...FACE_NAMES];
  return typeof sel === 'string' ? [sel] : [...new Set(sel)];
}

/** Elements addressed by a target ("all", refs; groups expand to every element below them). */
function targetElements(ctx: BatchContext, target: string | readonly string[]): string[] {
  return target === 'all' ? ctx.allElements() : ctx.elementsUnder(ctx.resolveMany(target));
}

function textureName(ctx: BatchContext, index: number): string {
  return ctx.work.model.textures[index]?.name ?? 'project resolution';
}

/** auto_uv: box or per-face layout at a texel density, packed without overlaps. */
export function opAutoUv(ctx: BatchContext, op: AutoUvOpT, i: number): void {
  const elements = targetElements(ctx, op.target).filter((u) => ctx.kindOf(u) === 'cube' || ctx.kindOf(u) === 'mesh');
  if (!elements.length) {
    throw new BbmcpError('INVALID_OP', 'auto_uv found no cubes or meshes in its target.', {
      hint: 'Target elements, groups that contain elements, or "all".',
    });
  }
  const forced = ctx.textureValue(op.texture);
  const fallback = ctx.work.model.textures.length ? 0 : -1;
  const items: UvItem[] = [];
  for (const u of elements) {
    if (ctx.kindOf(u) === 'mesh') {
      const m = ctx.dataOf(u) as BbMesh;
      const faces = Object.entries(m.faces);
      const def = forced ?? faces.map(([, f]) => f.texture).find((t): t is number => typeof t === 'number') ?? fallback;
      for (const [key, f] of faces) {
        if (forced !== undefined || (f.texture !== null && typeof f.texture !== 'number' && def >= 0)) f.texture = def;
        if (f.texture === null) continue;
        items.push({ kind: 'mesh', uuid: u, face: key, space: typeof f.texture === 'number' ? f.texture : -1 });
      }
      ctx.touch(u);
      continue;
    }
    const c = ctx.dataOf(u) as BbCube;
    const box = (op.mode ?? ((c.box_uv ?? ctx.work.boxUv) ? 'box' : 'per_face')) === 'box';
    c.box_uv = box;
    c.faces ??= {};
    for (const f of FACE_NAMES) c.faces[f] ??= { uv: [0, 0, 0, 0] };
    const faces = FACE_NAMES.map((f) => c.faces[f]!);
    const def = forced ?? faces.map((f) => f.texture).find((t): t is number => typeof t === 'number') ?? fallback;
    for (const f of faces) {
      if (forced !== undefined || (f.texture !== null && typeof f.texture !== 'number' && def >= 0)) f.texture = def;
    }
    if (box) {
      const tex = faces.map((f) => f.texture).find((t): t is number => typeof t === 'number');
      if (tex !== undefined || fallback < 0) items.push({ kind: 'box', uuid: u, space: tex ?? -1 });
    } else {
      FACE_NAMES.forEach((name, k) => {
        const t = faces[k]!.texture;
        if (t === null) return;
        items.push({ kind: 'face', uuid: u, face: name, space: typeof t === 'number' ? t : -1 });
      });
    }
    ctx.touch(u);
  }
  const report = layoutUvs(ctx, items, {
    ...(op.density !== undefined ? { density: op.density } : {}),
    padding: op.padding ?? 0,
    grow: op.grow_texture ?? true,
  });
  ctx.work.touch();
  const spaces = [...new Set(items.map((it) => it.space))].map((s) => `"${textureName(ctx, s)}"`).join(', ');
  const density = op.density !== undefined ? ` at density ${round4(op.density)}` : '';
  const notes = report.notes.length ? `; ${report.notes.join('; ')}` : '';
  ctx.change(i, op.op, () => `auto_uv: ${elements.length} element${elements.length === 1 ? '' : 's'}, ${report.islands} island${report.islands === 1 ? '' : 's'} on ${spaces || 'nothing'}${density}${notes}`);
}

/** set_uv: explicit face UV / rotation, or box UV offset / mirror. */
export function opSetUv(ctx: BatchContext, op: SetUvOpT, i: number): void {
  if (!op.uv && op.rotation === undefined && !op.uv_offset && op.mirror_uv === undefined) {
    throw new BbmcpError('INVALID_OP', 'set_uv needs at least one of "uv", "rotation", "uv_offset", "mirror_uv".', {
      hint: 'Example: {op:"set_uv", target:"head", face:"north", uv:[0,0,8,8]}.',
    });
  }
  const direct = ctx.resolveMany(op.target);
  for (const u of direct) {
    const kind = ctx.kindOf(u);
    if (kind !== 'group' && kind !== 'cube') {
      throw new BbmcpError('INVALID_OP', `set_uv works on cubes; "${ctx.nameOf(u)}" is a ${kind}.`, {
        hint: 'Mesh UVs come from add_mesh "uv" or auto_uv.',
      });
    }
  }
  const cubes = ctx.elementsUnder(direct).filter((u) => ctx.kindOf(u) === 'cube');
  const faces = faceList(op.face);
  for (const u of cubes) {
    const c = ctx.dataOf(u) as BbCube;
    const box = (c.box_uv ?? ctx.work.boxUv) === true;
    if (box && (op.uv || op.rotation !== undefined)) {
      throw new BbmcpError('INVALID_OP', `"${c.name}" uses box UV; its faces follow uv_offset.`, {
        hint: 'Use uv_offset / mirror_uv, or update set.box_uv:false first for per-face UVs.',
      });
    }
    if (!box && (op.uv_offset || op.mirror_uv !== undefined)) {
      throw new BbmcpError('INVALID_OP', `"${c.name}" uses per-face UV; uv_offset and mirror_uv only apply to box UV cubes.`, {
        hint: 'Use "uv" per face, or update set.box_uv:true first.',
      });
    }
    if (box) {
      if (op.uv_offset) c.uv_offset = [op.uv_offset[0], op.uv_offset[1]];
      if (op.mirror_uv !== undefined) c.mirror_uv = op.mirror_uv;
      applyBoxUv(c);
    } else {
      c.faces ??= {};
      for (const f of faces) {
        const face: BbCubeFace = (c.faces[f] ??= { uv: naturalUv(c, f) });
        if (op.uv) face.uv = [op.uv[0], op.uv[1], op.uv[2], op.uv[3]];
        if (op.rotation !== undefined) {
          if (op.rotation === 0) delete face.rotation;
          else face.rotation = op.rotation;
        }
      }
    }
    ctx.touch(u);
  }
  ctx.work.touch();
  ctx.uvGeneration++;
  const what = [op.uv ? `uv ${fmtVec(op.uv)}` : '', op.rotation !== undefined ? `rotation ${op.rotation}` : '', op.uv_offset ? `uv_offset ${fmtVec(op.uv_offset)}` : '', op.mirror_uv !== undefined ? `mirror_uv ${op.mirror_uv}` : '']
    .filter(Boolean)
    .join(', ');
  const faceNote = op.uv || op.rotation !== undefined ? ` (${op.face === undefined || op.face === 'all' ? 'all faces' : faces.join(',')})` : '';
  ctx.change(i, op.op, () => `set_uv on ${cubes.length} cube${cubes.length === 1 ? '' : 's'}${faceNote}: ${what}`);
}

/** assign_texture: texture (or none) on all or selected faces of elements. */
export function opAssignTexture(ctx: BatchContext, op: AssignTextureOpT, i: number): void {
  const value = op.texture === null ? null : ctx.textureValue(op.texture)!;
  const elements = targetElements(ctx, op.target);
  const faces = faceList(op.faces);
  const allFaces = op.faces === undefined || op.faces === 'all';
  let count = 0, skipped = 0;
  for (const u of elements) {
    const kind = ctx.kindOf(u);
    if (kind === 'cube') {
      const c = ctx.dataOf(u) as BbCube;
      c.faces ??= {};
      for (const f of faces) (c.faces[f] ??= { uv: naturalUv(c, f) }).texture = value;
    } else if (kind === 'mesh' && allFaces) {
      for (const f of Object.values((ctx.dataOf(u) as BbMesh).faces)) f.texture = value;
    } else {
      skipped++;
      continue;
    }
    count++;
    ctx.touch(u);
  }
  ctx.work.touch();
  ctx.uvGeneration++;
  const tex = value === null ? 'no texture' : `"${textureName(ctx, value)}"`;
  const skipNote = skipped ? ` (${skipped} skipped: meshes take whole-element assignment, other types have no faces)` : '';
  ctx.change(i, op.op, () => `assign_texture ${tex} to ${count} element${count === 1 ? '' : 's'}${allFaces ? '' : ` (${faces.join(',')})`}${skipNote}`);
}
