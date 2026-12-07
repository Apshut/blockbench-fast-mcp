/**
 * Checks that need the whole model: z-fighting against neighbours, texture usage, texel density,
 * names, connectivity, symmetry, and the format rules about groups and textures.
 */
import { FACE_NAMES, type BbCube, type BbGroup, type BbMesh, type FaceName, type Vec3 } from '../bbmodel/types.js';
import type { ModelDoc, NodeInfo } from '../doc/model-doc.js';
import { round4 } from '../doc/math.js';
import { cubeSize, faceDims, faceRef, visibleFaces } from './element-checks.js';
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
      { other: second, ops: zFightFix(doc, cubes, a, b, faces) },
    );
  }
}

const FACE_AXIS: Record<FaceName, number> = { north: 2, south: 2, east: 0, west: 0, up: 1, down: 1 };

/**
 * Suggested fix for a z-fighting pair: shrink the SMALLER cube by 0.01 px on each side along the
 * axes of the coplanar faces (`grow` with negative values), so its faces sit just inside the
 * other cube's. Not offered when that cube is too thin to shrink.
 */
function zFightFix(doc: ModelDoc, cubes: readonly ZCube[], a: string, b: string, faces: readonly FaceName[]): Op[] {
  const ca = cubes.find((c) => c.uuid === a), cb = cubes.find((c) => c.uuid === b);
  if (!ca || !cb) return [];
  const vol = (c: ZCube) => (c.hi[0] - c.lo[0]) * (c.hi[1] - c.lo[1]) * (c.hi[2] - c.lo[2]);
  const small = vol(ca) <= vol(cb) ? ca : cb;
  const grow: Vec3 = [0, 0, 0];
  for (const f of faces) grow[FACE_AXIS[f]] = -0.01;
  if (grow.some((g, i) => g < 0 && small.hi[i]! - small.lo[i]! <= 0.05)) return [];
  return [{ op: 'update', target: doc.shortId(small.uuid), grow }];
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
