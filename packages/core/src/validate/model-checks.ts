/**
 * Checks that need the whole model: z-fighting against neighbours, texture usage, texel density,
 * names, connectivity, symmetry, and the format rules about groups and textures.
 */
import { FACE_NAMES, type BbCube, type BbGroup, type BbMesh, type FaceName, type Vec3 } from '../bbmodel/types.js';
import { animatorKeyframes, loadAnimation, rawAnimations, resolveElementKey, usesLegacyKeyframes } from '../convert/animation-data.js';
import { isRecord } from '../convert/shared.js';
import type { ModelDoc, NodeInfo } from '../doc/model-doc.js';
import { round4 } from '../doc/math.js';
import { cubeSize, faceDims, faceOpaque, faceRef, visibleFaces } from './element-checks.js';
import type { Reporter } from './report.js';

type Op = Record<string, unknown>;

const FLOAT_TOL = 1e-3;

// ------------------------------------------------------------------ z-fighting

interface FaceRect {
  uuid: string;
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

/** [face, axis index of its normal, plane on the max side?] */
const FACE_PLANES: ReadonlyArray<readonly [FaceName, number, boolean]> = [
  ['north', 2, false],
  ['south', 2, true],
  ['east', 0, true],
  ['west', 0, false],
  ['up', 1, true],
  ['down', 1, false],
];

interface ZCube {
  uuid: string;
  lo: Vec3;
  hi: Vec3;
  faces: FaceName[];
}

function isIdentityRotation(doc: ModelDoc, uuid: string): boolean {
  const m = doc.worldTransform(uuid).m;
  return (
    Math.abs(m[0] - 1) < 1e-9 && Math.abs(m[4] - 1) < 1e-9 && Math.abs(m[8] - 1) < 1e-9 &&
    Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9 && Math.abs(m[3]) < 1e-9 &&
    Math.abs(m[5]) < 1e-9 && Math.abs(m[6]) < 1e-9 && Math.abs(m[7]) < 1e-9
  );
}

const planeKey = (face: FaceName, plane: number): string => `${face}|${Math.round(plane * 1000)}`;

/**
 * Coplanar, same-facing, overlapping faces of two different axis-aligned cubes. Rotated cubes (own or
 * through a group) are not compared. With `targets`, only pairs that involve one of those nodes.
 */
export function checkZFighting(r: Reporter, targets: ReadonlySet<string> | null): void {
  if (!r.enabled('lint.z_fighting')) return;
  const doc = r.doc;
  const cubes: ZCube[] = [];
  for (const n of doc.elements()) {
    if (n.kind !== 'cube') continue;
    const c = n.data as BbCube;
    if (c.visibility === false || c.export === false) continue;
    if (!isIdentityRotation(doc, n.uuid)) continue;
    const faces = visibleFaces(c).map(([f]) => f);
    if (!faces.length) continue;
    const lo: Vec3 = [Infinity, Infinity, Infinity];
    const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of doc.localPoints(n.uuid)) {
      for (let i = 0; i < 3; i++) {
        if (p[i]! < lo[i]!) lo[i] = p[i]!;
        if (p[i]! > hi[i]!) hi[i] = p[i]!;
      }
    }
    cubes.push({ uuid: n.uuid, lo, hi, faces });
  }

  let wanted: Set<string> | null = null;
  if (targets) {
    wanted = new Set();
    for (const c of cubes) {
      if (!targets.has(c.uuid)) continue;
      for (const [f, axis, max] of FACE_PLANES) if (c.faces.includes(f)) wanted.add(planeKey(f, (max ? c.hi : c.lo)[axis]!));
    }
    if (!wanted.size) return;
  }

  const buckets = new Map<string, FaceRect[]>();
  for (const c of cubes) {
    for (const [f, axis, max] of FACE_PLANES) {
      if (!c.faces.includes(f)) continue;
      const key = planeKey(f, (max ? c.hi : c.lo)[axis]!);
      if (wanted && !wanted.has(key)) continue;
      const a = (axis + 1) % 3;
      const b = (axis + 2) % 3;
      const rect: FaceRect = { uuid: c.uuid, u0: c.lo[a]!, u1: c.hi[a]!, v0: c.lo[b]!, v1: c.hi[b]! };
      if (rect.u1 - rect.u0 < 1e-6 || rect.v1 - rect.v0 < 1e-6) continue;
      let list = buckets.get(key);
      if (!list) buckets.set(key, (list = []));
      list.push(rect);
    }
  }

  const pairs = new Map<string, { a: string; b: string; faces: FaceName[] }>();
  for (const [key, rects] of buckets) {
    if (rects.length < 2) continue;
    const face = key.slice(0, key.indexOf('|')) as FaceName;
    rects.sort((p, q) => p.u0 - q.u0);
    for (let i = 0; i < rects.length; i++) {
      const p = rects[i]!;
      for (let j = i + 1; j < rects.length && rects[j]!.u0 < p.u1 - FLOAT_TOL; j++) {
        const q = rects[j]!;
        if (targets && !targets.has(p.uuid) && !targets.has(q.uuid)) continue;
        if (Math.min(p.u1, q.u1) - q.u0 <= FLOAT_TOL) continue;
        if (Math.min(p.v1, q.v1) - Math.max(p.v0, q.v0) <= FLOAT_TOL) continue;
        const pk = p.uuid < q.uuid ? `${p.uuid}|${q.uuid}` : `${q.uuid}|${p.uuid}`;
        const hit = pairs.get(pk);
        if (hit) hit.faces.push(face);
        else pairs.set(pk, { a: p.uuid, b: q.uuid, faces: [face] });
      }
    }
  }

  // The smaller cube of each pair gets the fix. Its coplanar sides are gathered over all its pairs
  // first: a box UV cube touched on both sides of an axis by two different cubes must be deflated by
  // each of those issues (two opposite moves, pasted in one batch, cancelled out).
  const byUuid = new Map(cubes.map((c) => [c.uuid, c]));
  const smallOf = (a: string, b: string): ZCube | undefined => {
    const ca = byUuid.get(a), cb = byUuid.get(b);
    if (!ca || !cb) return undefined;
    const vol = (c: ZCube) => (c.hi[0] - c.lo[0]) * (c.hi[1] - c.lo[1]) * (c.hi[2] - c.lo[2]);
    return vol(ca) <= vol(cb) ? ca : cb;
  };
  const cubeSides = new Map<string, Sides>();
  for (const { a, b, faces } of pairs.values()) {
    const small = smallOf(a, b);
    if (small) cubeSides.set(small.uuid, sidesOf(faces, cubeSides.get(small.uuid)));
  }

  const order = doc.order();
  for (const { a, b, faces } of pairs.values()) {
    let first = order.indexOf(a) <= order.indexOf(b) ? a : b;
    let second = first === a ? b : a;
    if (targets && !targets.has(first) && targets.has(second)) [first, second] = [second, first];
    if (!r.inScope(first) && r.inScope(second)) [first, second] = [second, first];
    r.node(
      'lint.z_fighting',
      first,
      `"${doc.getNode(first).path}" and "${doc.getNode(second).path}" have coplanar overlapping ${[...new Set(faces)].join(', ')} faces facing the same way: they z-fight. Move or shrink one of them (0.01 px is enough), or remove the hidden one.`,
      { other: second, ops: zFightFix(doc, smallOf(a, b), faces, cubeSides) },
    );
  }
}

const FACE_AXIS: Record<FaceName, number> = { north: 2, south: 2, east: 0, west: 0, up: 1, down: 1 };

const MAX_SIDE: Record<FaceName, boolean> = { north: false, south: true, east: true, west: false, up: true, down: false };

/** Coplanar sides of a cube per axis (x, y, z): `low` = the from side, `high` = the to side. */
interface Sides {
  low: boolean[];
  high: boolean[];
}

function sidesOf(faces: readonly FaceName[], into: Sides = { low: [false, false, false], high: [false, false, false] }): Sides {
  for (const f of faces) (MAX_SIDE[f] ? into.high : into.low)[FACE_AXIS[f]] = true;
  return into;
}

/**
 * Suggested fix for a z-fighting pair: pull the coplanar faces of the SMALLER cube 0.01 px inward,
 * so they sit just inside the other cube. The ops add up (relative) or repeat the same value
 * (absolute), so pasting the ops of every issue into one model_edit batch, as the instructions say,
 * fixes every pair: absolute from/to per issue overwrote each other there, opposite moves cancelled.
 * - Per-face UV cube: on an axis with one coplanar side, `move` 0.005 inward plus `grow` -0.005, so
 *   that side moves 0.01 and the other stays (`grow` alone opened a gap on the other side); `grow`
 *   -0.01 when both sides are coplanar. Its UVs are stored per face.
 * - Box UV cube: its UV layout follows the floored size, so resizing it would lose a texel row
 *   (4 px -> 3.98 floors to 3). It is moved 0.01 px along each axis with one coplanar side (the
 *   opposite side shifts 0.01 px outward). When the cube's pairs together cover both sides of an
 *   axis (`cubeSides`), each of its issues sets `inflate` 0.01 lower instead (the same value, applied
 *   once however many are pasted): inflate shrinks every side, and the box UV layout is computed
 *   from from/to without it (the z-fight check, the renderer and the exports apply it).
 * Not offered for an inverted cube or one too thin to shrink.
 */
function zFightFix(doc: ModelDoc, small: ZCube | undefined, faces: readonly FaceName[], cubeSides: ReadonlyMap<string, Sides>): Op[] {
  if (!small) return [];
  const target = doc.shortId(small.uuid);
  const data = doc.getNode(small.uuid).data as BbCube;
  const thin = (i: number) => small.hi[i]! - small.lo[i]! <= 0.05;
  const { low, high } = sidesOf(faces);
  // An inverted cube (from > to) has its sides the other way round; leave it to the artist.
  if ([0, 1, 2].some((i) => data.from[i]! > data.to[i]!)) return [];
  if ((data.box_uv ?? doc.boxUv) === true) {
    const all = cubeSides.get(small.uuid) ?? { low, high };
    if ([0, 1, 2].some((i) => all.low[i] && all.high[i])) {
      if ([0, 1, 2].some(thin)) return [];
      return [{ op: 'update', target, set: { inflate: round4((typeof data.inflate === 'number' ? data.inflate : 0) - 0.01) } }];
    }
    const move = [0, 1, 2].map((i) => (low[i] ? 0.01 : high[i] ? -0.01 : 0)) as Vec3;
    return [{ op: 'update', target, move }];
  }
  if ([0, 1, 2].some((i) => (low[i] || high[i]) && thin(i))) return [];
  const move = [0, 1, 2].map((i) => (low[i] === high[i] ? 0 : low[i] ? 0.005 : -0.005)) as Vec3;
  const grow = [0, 1, 2].map((i) => (low[i] && high[i] ? -0.01 : low[i] || high[i] ? -0.005 : 0)) as Vec3;
  return [{ op: 'update', target, ...(move.some((v) => v !== 0) ? { move } : {}), grow }];
}

// ------------------------------------------------------------------ hidden elements

/** Nodes that a stored animation moves: bones and elements with keyframes (as animation-checks resolves them). */
function animatedNodes(doc: ModelDoc): Set<string> {
  const out = new Set<string>();
  const raws = rawAnimations(doc);
  if (!raws.length) return out;
  const legacy = usesLegacyKeyframes(doc);
  raws.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    for (const a of loadAnimation(doc, raw, index, legacy).animators) {
      if (!animatorKeyframes(a).length) continue;
      const anchor = a.type === 'bone' ? a.group : a.type === 'effect' ? undefined : resolveElementKey(doc, a.key, a.type);
      if (anchor) out.add(anchor);
    }
  });
  return out;
}

interface WorldBox {
  uuid: string;
  lo: Vec3;
  hi: Vec3;
  cube: boolean;
}

/** World-space bounding box of an element's points (inflate included), or null without points. */
function worldBox(doc: ModelDoc, uuid: string, cube: boolean): WorldBox | null {
  const pts = doc.worldPoints(uuid);
  if (!pts.length) return null;
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) {
    for (let i = 0; i < 3; i++) {
      if (p[i]! < lo[i]!) lo[i] = p[i]!;
      if (p[i]! > hi[i]!) hi[i] = p[i]!;
    }
  }
  return { uuid, lo, hi, cube };
}

/**
 * `e` lies strictly within `o`. An element flush with one of o's sides is not hidden: its face on
 * that plane z-fights with o's (lint.z_fighting reports it), and so does an exact duplicate.
 */
const insideBox = (e: WorldBox, o: WorldBox): boolean =>
  e.lo.every((v, i) => v > o.lo[i]! + FLOAT_TOL) && e.hi.every((v, i) => v < o.hi[i]! - FLOAT_TOL);

/**
 * lint.hidden_element: an element (cube or mesh) whose every point lies strictly inside an
 * axis-aligned cube with six drawn, fully opaque faces can never be seen. Only provable cases are
 * reported: the occluder must be unrotated in world space and every face must be opaque (see
 * {@link faceOpaque}). When the occluder hides that one element, the suggested op deletes it (the
 * render does not change); when it hides several, the occluder itself may be the leftover (the
 * java_block template's full cube "block", the audit's README trap), so no op is suggested and the
 * message names both fixes. With `targets`, only hidden elements among them are reported.
 */
export function checkHiddenElements(r: Reporter, targets: ReadonlySet<string> | null): void {
  if (!r.enabled('lint.hidden_element')) return;
  const doc = r.doc;
  // Left out in both roles, since the rest pose does not tell where they show: elements under a
  // hidden node (the renderer skips the whole subtree), elements that an animation moves (through
  // their own or an ancestor's keyframes: a tongue or claws hidden at rest), and rotated Java cubes
  // with `rescale` (the game scales them, worldPoints does not).
  const animated = animatedNodes(doc);
  const leftOut = (uuid: string, data: { export?: unknown; rescale?: unknown; rotation?: unknown }): boolean =>
    data.export === false ||
    (data.rescale === true && Array.isArray(data.rotation) && data.rotation.some((v) => typeof v === 'number' && Math.abs(v) > 1e-9)) ||
    [uuid, ...doc.ancestors(uuid)].some((u) => doc.getNode(u).data.visibility === false || animated.has(u));
  const boxes: WorldBox[] = [];
  for (const n of doc.elements()) {
    if (n.kind !== 'cube' && n.kind !== 'mesh') continue;
    if (leftOut(n.uuid, n.data as { export?: unknown; rescale?: unknown; rotation?: unknown })) continue;
    const b = worldBox(doc, n.uuid, n.kind === 'cube');
    if (b) boxes.push(b);
  }
  // Possible occluders: cubes with volume, by min x so a scan can stop at the first one past the element.
  const candidates = boxes.filter((b) => b.cube && b.hi.every((v, i) => v - b.lo[i]! > FLOAT_TOL)).sort((a, b) => a.lo[0] - b.lo[0]);
  if (!candidates.length) return;
  const opaque = new Map<string, boolean>();
  const occludes = (o: WorldBox): boolean => {
    let v = opaque.get(o.uuid);
    if (v === undefined) {
      const faces = visibleFaces(doc.getNode(o.uuid).data as BbCube);
      v = faces.length === 6 && isIdentityRotation(doc, o.uuid) && faces.every(([, f]) => faceOpaque(r, f));
      opaque.set(o.uuid, v);
    }
    return v;
  };
  const hides = (o: WorldBox, e: WorldBox): boolean => o.uuid !== e.uuid && insideBox(e, o) && occludes(o);
  const volume = (b: WorldBox) => (b.hi[0] - b.lo[0]) * (b.hi[1] - b.lo[1]) * (b.hi[2] - b.lo[2]);

  const hiddenBy = new Map<string, WorldBox>();
  for (const e of boxes) {
    if (targets && !targets.has(e.uuid)) continue;
    let best: WorldBox | undefined;
    for (const o of candidates) {
      if (o.lo[0] >= e.lo[0] - FLOAT_TOL) break;
      if (hides(o, e) && (!best || volume(o) < volume(best))) best = o;
    }
    if (best) hiddenBy.set(e.uuid, best);
  }
  if (!hiddenBy.size) return;
  const counted = new Map<string, number>();
  const hiddenCount = (o: WorldBox): number => {
    let n = counted.get(o.uuid);
    if (n === undefined) {
      n = 0;
      for (const e of boxes) if (hides(o, e)) n++;
      counted.set(o.uuid, n);
    }
    return n;
  };
  for (const [uuid, o] of hiddenBy) {
    const path = doc.getNode(uuid).path;
    const by = doc.getNode(o.uuid).path;
    const n = hiddenCount(o);
    if (n === 1) {
      r.node(
        'lint.hidden_element',
        uuid,
        `"${path}" lies entirely inside "${by}", a cube with six opaque faces, so it can never be seen. Delete it (the render does not change) or move it out; if "${by}" is the leftover, delete that cube instead.`,
        { other: o.uuid, ops: [{ op: 'delete', target: doc.shortId(uuid) }] },
      );
    } else {
      r.node(
        'lint.hidden_element',
        uuid,
        `"${path}" is one of ${n} elements inside "${by}", a cube with six opaque faces: none of them can be seen. If "${by}" is a leftover (such as the java_block template's full cube "block"), delete it; otherwise delete or move the hidden elements.`,
        { other: o.uuid },
      );
    }
  }
}

// ------------------------------------------------------------------ textures

/** Counts how many faces use each texture (by uuid). */
function textureUsage(r: Reporter): Map<string, number> {
  const used = new Map<string, number>();
  const bump = (face: { texture?: unknown }): void => {
    const ref = faceRef(r.textures, face);
    if (ref.kind === 'ok') used.set(ref.tex.uuid, (used.get(ref.tex.uuid) ?? 0) + 1);
  };
  for (const n of r.doc.elements()) {
    if (n.kind === 'cube') for (const f of FACE_NAMES) { const face = (n.data as BbCube).faces[f]; if (face) bump(face); }
    else if (n.kind === 'mesh') for (const face of Object.values((n.data as BbMesh).faces)) bump(face);
  }
  return used;
}

export function checkTextures(r: Reporter): void {
  const doc = r.doc;
  const java = r.set === 'java_block' || r.set === 'java_item';
  if (r.enabled('lint.unused_texture')) {
    const used = textureUsage(r);
    for (const t of r.textures) {
      if (used.has(t.uuid)) continue;
      if (java && t.data.particle === true) continue;
      r.texture('lint.unused_texture', t.data.uuid, `Texture "${t.name}" is not used by any face.`, { textureOps: [{ op: 'delete', texture: t.id }] });
    }
  }
  if (java) {
    const seen = new Map<string, string>();
    for (const t of r.textures) {
      const id = typeof t.data.id === 'string' ? t.data.id : '';
      if (!id) continue;
      if (!/^[A-Za-z0-9_\-./]+$/.test(id)) {
        r.texture('java.texture_id', t.uuid, `Texture "${t.name}" has the variable id "${id}", which is not a valid Java texture variable.`);
      } else if (seen.has(id)) {
        r.texture('java.texture_id', t.uuid, `Texture "${t.name}" reuses the variable id "${id}" of "${seen.get(id)}"; only one of them survives in the JSON.`);
      } else seen.set(id, t.name);
    }
    if (r.textures.length && !r.textures.some((t) => t.data.particle === true || t.data.id === 'particle')) {
      r.texture('java.particle_texture', r.textures[0]!.uuid, 'No texture is marked as particle texture; break particles use the missing texture. Enable "particle" on one texture.', {
        textureOps: [{ op: 'set', texture: r.textures[0]!.id, particle: true }],
      });
    }
    // The export writes `<namespace>:<folder>/<name>`, dropping an empty or "minecraft" namespace
    // (convert/java.ts javaTextureLink). With neither, the bare name resolves to
    // minecraft:textures/<name>.png, which neither the game nor a pack provides. No op: only the
    // owner knows the pack or mod namespace.
    const used = textureUsage(r);
    const folderOf = r.set === 'java_item' ? 'item' : 'block';
    for (const t of r.textures) {
      if (!used.has(t.uuid) && t.data.particle !== true) continue;
      const ns = typeof t.data.namespace === 'string' ? t.data.namespace : '';
      const folder = typeof t.data.folder === 'string' ? t.data.folder.replace(/[\\/]+$/, '') : '';
      if ((ns && ns !== 'minecraft') || folder) continue;
      const name = t.name.split(/[\\/]/).pop()!.replace(/\.\w{2,8}$/, '');
      r.texture(
        'java.texture_namespace',
        t.uuid,
        `Texture "${t.name}" is exported as "${name}", which Minecraft reads as "minecraft:${name}" (textures/${name}.png): no pack ships that file, so the game shows the missing texture. In a resource pack or mod, set its location: texture_edit {op: "set", texture: "${t.name}", namespace: "<your namespace>", folder: "${folderOf}"} gives "<your namespace>:${folderOf}/${name}".`,
      );
    }
  }
  if (r.set === 'bedrock_entity') {
    const res = doc.resolution;
    for (const t of r.textures) {
      if (t.width === res.width && t.height === res.height) continue;
      const kx = t.width / res.width;
      const ky = t.height / res.height;
      const multiple = Math.abs(kx - ky) < 1e-9 && Number.isInteger(kx) && kx > 1;
      r.texture(
        'bedrock.texture_size',
        t.uuid,
        multiple
          ? `Texture "${t.name}" is ${t.width}x${t.height}, ${kx}x the model texture size ${res.width}x${res.height} (works as a high-resolution texture).`
          : `Texture "${t.name}" is ${t.width}x${t.height} but the model texture size is ${res.width}x${res.height}; UVs will not line up in game.`,
        { severity: multiple ? 'info' : 'warning' },
      );
    }
  }
}

// ------------------------------------------------------------------ display

/**
 * java.display_limits: the Minecraft wiki (Model page) states that display `translation` values
 * are clamped to -80..80 and `scale` values above 4 display as 4. Values past these limits are
 * silently changed in game, so the model would not look like its Blockbench preview.
 */
export function checkDisplay(r: Reporter): void {
  if (!r.enabled('java.display_limits')) return;
  const display = (r.doc.model as Record<string, unknown>)['display'];
  if (!display || typeof display !== 'object') return;
  for (const [slot, raw] of Object.entries(display as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as { translation?: unknown; scale?: unknown };
    const bad: string[] = [];
    if (Array.isArray(s.translation) && s.translation.some((v) => typeof v === 'number' && Math.abs(v) > 80)) {
      bad.push(`translation [${s.translation.join(', ')}] (clamped to -80..80)`);
    }
    if (Array.isArray(s.scale) && s.scale.some((v) => typeof v === 'number' && v > 4)) bad.push(`scale [${s.scale.join(', ')}] (above 4 shows as 4)`);
    if (bad.length) r.model('java.display_limits', `Display slot "${slot}": ${bad.join('; ')}. The game clamps these values, so it will not match the Blockbench preview.`);
  }
}

// ------------------------------------------------------------------ texel density

export function checkTexelDensity(r: Reporter): void {
  if (!r.enabled('lint.texel_density')) return;
  const measured: Array<{ n: NodeInfo; density: number }> = [];
  for (const n of r.doc.elements()) {
    if (n.kind !== 'cube') continue;
    const c = n.data as BbCube;
    const size = cubeSize(c);
    const ds: number[] = [];
    for (const [name, f] of visibleFaces(c)) {
      const ref = faceRef(r.textures, f);
      if (ref.kind !== 'ok') continue;
      const [fa, fb] = faceDims(size, name);
      const texelsU = Math.abs(f.uv[2] - f.uv[0]) * (ref.tex.width / ref.tex.uvWidth);
      const texelsV = Math.abs(f.uv[3] - f.uv[1]) * (ref.tex.height / ref.tex.uvHeight);
      if (fa * fb < 1e-6 || texelsU * texelsV < 1e-6) continue;
      ds.push(Math.sqrt((texelsU * texelsV) / (fa * fb)));
    }
    if (ds.length) measured.push({ n, density: median(ds) });
  }
  if (measured.length < 3) return;
  const med = median(measured.map((m) => m.density));
  if (med <= 0) return;
  for (const { n, density } of measured) {
    const dev = Math.abs(density / med - 1);
    if (dev <= 0.25) continue;
    r.node(
      'lint.texel_density',
      n.uuid,
      `"${n.name}" has ${round4(density)} texels/px, the model median is ${round4(med)} (${Math.round(dev * 100)}% off). Re-run auto_uv on it with density ${round4(med)} to match.`,
      { severity: density > 2 * med || density < med / 2 ? 'warning' : 'info', ops: [{ op: 'auto_uv', target: n.id, density: round4(med) }] },
    );
  }
}

function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

// ------------------------------------------------------------------ names and structure

export function checkNames(r: Reporter, parents?: ReadonlySet<string | null>): void {
  const doc = r.doc;
  const bedrock = r.set === 'bedrock_entity';
  if (r.enabled('lint.duplicate_name')) {
    // `parents`: only these sibling lists (edit-time lints of touched nodes).
    const lists: Array<string | null> = parents ? [...parents] : [null, ...doc.groups().map((g) => g.uuid)];
    for (const parent of lists) {
      const kids = doc.children(parent).map((u) => doc.getNode(u));
      const byName = new Map<string, NodeInfo[]>();
      for (const k of kids) {
        if (bedrock && k.kind === 'group') continue; // reported as bedrock.bone_name_unique
        const key = k.name;
        const list = byName.get(key);
        if (list) list.push(k);
        else byName.set(key, [k]);
      }
      const taken = new Set(kids.map((k) => k.name));
      for (const list of byName.values()) {
        for (const dup of list.slice(1)) {
          const name = uniqueName(dup.name, taken);
          taken.add(name);
          r.node('lint.duplicate_name', dup.uuid, `"${dup.name}" shares its name with a sibling (paths become "${dup.name}[1]", "${dup.name}[2]").`, {
            ops: [{ op: 'rename', target: dup.id, name }],
          });
        }
      }
    }
  }
  if (bedrock && r.enabled('bedrock.bone_name_unique')) {
    const groups = doc.groups();
    const taken = new Set(groups.map((g) => g.name.toLowerCase()));
    const seen = new Set<string>();
    for (const g of groups) {
      const key = g.name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        continue;
      }
      const name = uniqueName(g.name, taken, true);
      taken.add(name.toLowerCase());
      r.node('bedrock.bone_name_unique', g.uuid, `Bone name "${g.name}" is used by several bones (case-insensitive); children find their parent by name.`, {
        ops: [{ op: 'rename', target: g.id, name }],
      });
    }
  }
}

function uniqueName(base: string, taken: ReadonlySet<string>, lower = false): string {
  for (let i = 2; ; i++) {
    const candidate = `${base}_${i}`;
    if (!taken.has(lower ? candidate.toLowerCase() : candidate)) return candidate;
  }
}

export function checkGroups(r: Reporter): void {
  const doc = r.doc;
  const java = r.set === 'java_block' || r.set === 'java_item';
  for (const g of doc.groups()) {
    const data = g.data as BbGroup;
    if (java && data.rotation && data.rotation.some((v) => Math.abs(v) > 1e-9)) {
      r.node('java.group_rotation', g.uuid, doc.boneRig
        ? `Group "${g.name}" is rotated; Java models have no group rotation (it is baked into the cubes on export when the result is a single rotation).`
        : `Group "${g.name}" is rotated, but java_block ignores group rotation (Blockbench shows its content unrotated, export drops it); rotate the cubes instead.`, doc.boneRig ? {} : { ops: [{ op: 'update', target: g.id, set: { rotation: [0, 0, 0] } }] });
    }
    if (r.set === 'bedrock_entity' && !(Array.isArray(data.origin) && data.origin.length === 3 && data.origin.every(Number.isFinite))) {
      r.node('bedrock.pivot', g.uuid, `Bone "${g.name}" has no valid pivot.`, { ops: [{ op: 'set_pivot', target: g.id, origin: 'center' }] });
    }
  }
  if (r.set === 'bedrock_entity' && r.enabled('bedrock.root_elements')) {
    const loose = doc.roots().map((u) => doc.getNode(u)).filter((n) => n.kind !== 'group' && r.inScope(n.uuid));
    if (loose.length) {
      const main = doc.roots().map((u) => doc.getNode(u)).find((n) => n.kind === 'group' && n.name.toLowerCase() === 'bb_main');
      const ids = loose.map((n) => n.id);
      const ops: Op[] = main
        ? [{ op: 'reparent', target: ids, parent: main.id }]
        : [
            { op: 'add_group', as: 'bb_main', name: 'bb_main', origin: [0, 0, 0] },
            { op: 'reparent', target: ids, parent: '$bb_main' },
          ];
      r.node('bedrock.root_elements', loose[0]!.uuid, `${loose.length} element(s) sit outside any bone (${loose.slice(0, 3).map((n) => `"${n.name}"`).join(', ')}${loose.length > 3 ? ', ...' : ''}); Bedrock exports them into an implicit "bb_main" bone. Put them in a named bone.`, { ops });
    }
  }
}

// ------------------------------------------------------------------ floating

const TOUCH_TOL = 0.01;

export function checkFloating(r: Reporter): void {
  if (!r.enabled('lint.floating')) return;
  const doc = r.doc;
  const all = doc.allBounds();
  const items = doc.elements()
    .filter((n) => n.kind === 'cube' || n.kind === 'mesh')
    .map((n) => ({ n, b: all.get(n.uuid) ?? null }))
    .filter((x): x is { n: NodeInfo; b: NonNullable<typeof x.b> } => x.b !== null);
  if (items.length < 3) return;
  const idx = items.map((_, i) => i).sort((a, b) => items[a]!.b.min[0] - items[b]!.b.min[0]);
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; }
    return i;
  };
  for (let a = 0; a < idx.length; a++) {
    const i = idx[a]!;
    const bi = items[i]!.b;
    for (let c = a + 1; c < idx.length; c++) {
      const j = idx[c]!;
      const bj = items[j]!.b;
      if (bj.min[0] > bi.max[0] + TOUCH_TOL) break;
      if (bj.min[1] > bi.max[1] + TOUCH_TOL || bi.min[1] > bj.max[1] + TOUCH_TOL) continue;
      if (bj.min[2] > bi.max[2] + TOUCH_TOL || bi.min[2] > bj.max[2] + TOUCH_TOL) continue;
      parent[find(i)] = find(j);
    }
  }
  const comps = new Map<number, number[]>();
  items.forEach((_, i) => {
    const root = find(i);
    const list = comps.get(root);
    if (list) list.push(i);
    else comps.set(root, [i]);
  });
  if (comps.size < 2) return;
  const volume = (members: number[]): number => {
    let sum = 0;
    for (const i of members) { const b = items[i]!.b; sum += (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]); }
    return sum;
  };
  const sorted = [...comps.values()].sort((a, b) => b.length - a.length || volume(b) - volume(a));
  for (const members of sorted.slice(1)) {
    const first = items[Math.min(...members)]!.n;
    const what = members.length === 1 ? `"${first.name}" does not touch` : `"${first.name}" and ${members.length - 1} more element(s) do not touch`;
    r.node('lint.floating', first.uuid, `${what} the main body (${sorted[0]!.length} elements). Move it against the body or group it intentionally.`);
  }
}

// ------------------------------------------------------------------ symmetry

const SIDE_SWAP: Record<string, string> = { l: 'r', r: 'l', left: 'right', right: 'left' };

/**
 * Name of the opposite side ("arm_l" -> "arm_r", "Left_Leg" -> "Right_Leg"), or null when the name
 * has no left/right token. Tokens are separated by "_", "-", "." or spaces.
 */
export function mirrorName(name: string): string | null {
  let swapped = false;
  const out = name
    .split(/([_\-.\s]+)/)
    .map((tok) => {
      const to = SIDE_SWAP[tok.toLowerCase()];
      if (!to) return tok;
      swapped = true;
      if (tok.length > 0 && tok === tok.toUpperCase()) return to.toUpperCase();
      if (tok[0] === tok[0]!.toUpperCase()) return to[0]!.toUpperCase() + to.slice(1);
      return to;
    })
    .join('');
  return swapped ? out : null;
}

export function checkSymmetry(r: Reporter): void {
  if (!r.enabled('lint.missing_symmetry')) return;
  const doc = r.doc;
  const byName = new Map<string, NodeInfo[]>();
  for (const n of doc.nodes()) {
    const key = n.name.toLowerCase();
    const list = byName.get(key);
    if (list) list.push(n);
    else byName.set(key, [n]);
  }
  const order = new Map<string, number>(doc.order().map((u, i) => [u, i]));
  const plane = r.set === 'java_block' || r.set === 'java_item' ? 8 : 0;
  const flagged = new Set<string>();
  for (const n of doc.nodes()) {
    const mirrored = mirrorName(n.name);
    if (mirrored === null) continue;
    if (doc.ancestors(n.uuid).some((a) => flagged.has(a))) continue;
    const partners = (byName.get(mirrored.toLowerCase()) ?? []).filter((p) => p.uuid !== n.uuid && p.kind === n.kind);
    const box = doc.bounds(n.uuid);
    if (!partners.length) {
      flagged.add(n.uuid);
      const cx = box ? (box.min[0] + box.max[0]) / 2 : plane;
      const ops: Op[] = box && Math.abs(cx - plane) > 0.01 ? [{ op: 'mirror', target: n.id, axis: 'x', plane, rename: true }] : [];
      r.node('lint.missing_symmetry', n.uuid, `"${n.name}" has no counterpart "${mirrored}".`, { ops });
      continue;
    }
    const partner = partners[0]!;
    if ((order.get(partner.uuid) ?? 0) < (order.get(n.uuid) ?? 0)) continue; // report each pair once, on the first
    const pb = doc.bounds(partner.uuid);
    if (!box || !pb) continue;
    if (!isMirrorImage(box, pb)) {
      r.node('lint.missing_symmetry', n.uuid, `"${n.name}" and "${partner.name}" are not mirror images (size or position differs on the other axes).`);
    }
  }
}

function isMirrorImage(a: { min: Vec3; max: Vec3 }, b: { min: Vec3; max: Vec3 }): boolean {
  const size = (v: { min: Vec3; max: Vec3 }, i: number) => v.max[i]! - v.min[i]!;
  const center = (v: { min: Vec3; max: Vec3 }, i: number) => (v.max[i]! + v.min[i]!) / 2;
  for (let i = 0; i < 3; i++) if (Math.abs(size(a, i) - size(b, i)) > 0.01) return false;
  return [0, 2].some((axis) => [0, 1, 2].filter((i) => i !== axis).every((i) => Math.abs(center(a, i) - center(b, i)) <= 0.01));
}
