/**
 * Bedrock geometry export and import, following Blockbench's bedrock codec
 * (js/formats/bedrock/bedrock.js, see docs/SOURCES.md).
 *
 * Coordinate convention (from the codec): Blockbench X is the mirror of Bedrock X. On export a cube
 * `origin` is `[-to.x, from.y, from.z]`, every pivot is `[-x, y, z]`, and rotations are
 * `[-rx, -ry, rz]`; import applies the inverse. Y and Z are unchanged.
 */
import { formatProjectKeys, newTextureRecord } from '../bbmodel/defaults.js';
import { BBMODEL_FORMAT_VERSION, FACE_NAMES, type BbOtherElement, type BbCube, type BbCubeFace, type BbGroup, type BbModel, type FaceName, type Vec3 } from '../bbmodel/types.js';
import { newUuid } from '../bbmodel/uuid.js';
import { BbmcpError, nearestNames } from '../contract/errors.js';
import { round4 } from '../doc/math.js';
import { ModelDoc, type NodeInfo } from '../doc/model-doc.js';
import { toDataUrl } from '../image/dataurl.js';
import { readPngSize } from '../image/png.js';
import type { TextureImageOptions } from '../image/texture-source.js';
import { exportTextureFile, isRecord, LossyLog, parseError, readVec, stripExtension, type TexturePngMemo } from './shared.js';
import type { ExportedTexture, ExportResult, ImportResult } from './types.js';

type Json = Record<string, unknown>;

/** Bedrock negates X; this also normalizes -0 to 0. */
const neg = (v: number): number => (v === 0 ? 0 : -v);

// ====================================================================== export

/**
 * Exports Bedrock geometry (`minecraft:geometry` with `description` identifier / texture size /
 * visible bounds, and bones with pivot, rotation, parent, cubes and locators).
 *
 * - `format_version`: "1.12.0", "1.16.0" when a bone has a binding, "1.21.0" when a per-face UV has a
 *   rotation (the same selection as Blockbench).
 * - Cubes: box UV cubes write `uv: [u, v]` (+ `mirror` when it differs from the bone), others write a
 *   per-face `uv`/`uv_size` object (faces with texture `null` are omitted; up/down use Bedrock's
 *   flipped corner convention). `inflate` is kept.
 * - Root elements go into a "bb_main" bone like Blockbench does. Duplicate bone names are made unique
 *   (reported). Dropped (reported): meshes and other element types except locators / null objects,
 *   `stretch`, `display`.
 * - `visible_bounds_*` is computed like Blockbench's `calculateVisibleBox`.
 */
export function exportBedrock(doc: ModelDoc, opts: { identifier?: string; textures?: TextureImageOptions }): ExportResult {
  const lossy = new LossyLog();
  const res = doc.resolution;
  const boxUv = doc.boxUv;
  const modelId = typeof doc.model.model_identifier === 'string' ? doc.model.model_identifier : '';
  const raw = opts.identifier ?? (modelId || doc.name || 'unknown');
  const identifier = /^geometry\./.test(raw) ? raw : 'geometry.' + (opts.identifier ? raw : raw.replace(/[^\w.\-]/g, '_'));

  // Bones in outliner pre-order, with root elements gathered into bb_main first (Blockbench behaviour).
  const taken = new Set<string>();
  const nameOf = new Map<string, string>();
  const unique = (name: string, uuid: string): string => {
    let out = name;
    for (let i = 2; taken.has(out.toLowerCase()); i++) out = `${name}_${i}`;
    taken.add(out.toLowerCase());
    if (out !== name) lossy.note('bone_renamed', 'bone names must be unique; duplicates were renamed', `"${name}" -> "${out}"`);
    nameOf.set(uuid, out);
    return out;
  };
  const looseRoots = doc.roots().map((u) => doc.getNode(u)).filter((n) => n.kind !== 'group');
  const groups = doc.groups().filter((g) => g.data.export !== false || hasExportedDescendant(doc, g.uuid));
  const bones: Json[] = [];
  let version = '1.12.0';
  let needsRotationVersion = false;
  let needsBindingVersion = false;

  const bounds = exportedBounds(doc);
  const exportCubes = (children: NodeInfo[], boneMirror: boolean, boneName: string, boneJson: Json): void => {
    const cubes: Json[] = [];
    const locators: Json = {};
    for (const n of children) {
      if (n.data.export === false) continue;
      if (n.kind === 'cube') {
        const c = n.data as BbCube;
        const cube = exportCube(doc, c, boneMirror, boxUv, n.path, lossy);
        if (c.name !== boneName) lossy.note('cube_names_dropped', 'Bedrock geometry stores no cube names (cubes import under their bone name)', `"${c.name}"`);
        if (cube.faceRotation) needsRotationVersion = true;
        cubes.push(cube.json);
      } else if (n.kind === 'other' && (n.type === 'locator' || n.type === 'null_object')) {
        const p = ((n.data['position'] ?? n.data['from']) as Vec3 | undefined) ?? [0, 0, 0];
        const key = n.type === 'null_object' ? '_null_' + n.name : n.name;
        const rot = n.data['rotation'] as Vec3 | undefined;
        const offset = [neg(p[0]), p[1], p[2]].map(round4);
        if (n.type === 'locator' && rot && rot.some((v) => v !== 0)) locators[key] = { offset, rotation: [neg(rot[0]), neg(rot[1]), rot[2]].map(round4) };
        else locators[key] = offset;
      } else if (n.kind === 'mesh') {
        lossy.note('mesh_dropped', 'meshes are not part of Bedrock geometry and were dropped', `"${n.path}" (bone "${boneName}")`);
      } else if (n.kind === 'other') {
        lossy.note('element_dropped', 'this element type has no Bedrock geometry equivalent and was dropped', `${n.type} "${n.path}"`);
      }
    }
    if (cubes.length) boneJson['cubes'] = cubes;
    if (Object.keys(locators).length) boneJson['locators'] = locators;
  };

  if (looseRoots.length) {
    const name = unique('bb_main', 'bb_main');
    const bone: Json = { name, pivot: [0, 0, 0] };
    exportCubes(looseRoots, false, name, bone);
    bones.push(bone);
  }
  for (const g of groups) {
    const gd = g.data as BbGroup;
    const name = unique(g.name, g.uuid);
    const bone: Json = { name };
    const parent = g.parent ? nameOf.get(g.parent) : undefined;
    if (parent) bone['parent'] = parent;
    bone['pivot'] = [neg(gd.origin[0]), gd.origin[1], gd.origin[2]].map(round4);
    if (gd.rotation && gd.rotation.some((v) => v !== 0)) bone['rotation'] = [neg(gd.rotation[0]), neg(gd.rotation[1]), gd.rotation[2]].map(round4);
    if (gd.bedrock_binding) {
      bone['binding'] = gd.bedrock_binding;
      needsBindingVersion = true;
    }
    if (gd.reset) bone['reset'] = true;
    const boneMirror = gd.mirror_uv === true && boxUv;
    if (boneMirror) bone['mirror'] = true;
    if (typeof gd['material'] === 'string' && gd['material']) bone['material'] = gd['material'];
    exportCubes(doc.children(g.uuid).map((u) => doc.getNode(u)).filter((n) => n.kind !== 'group'), boneMirror, name, bone);
    bones.push(bone);
  }
  if (needsRotationVersion) version = '1.21.0';
  else if (needsBindingVersion) version = '1.16.0';

  if (isRecord(doc.model.display) && Object.keys(doc.model.display).length) {
    lossy.note('display_dropped', 'item display transforms are not exported to Bedrock geometry', 'display');
  }

  const description: Json = { identifier, texture_width: res.width, texture_height: res.height };
  if (bones.length) {
    const box = visibleBox(doc, bounds);
    description['visible_bounds_width'] = box[0];
    description['visible_bounds_height'] = box[1];
    description['visible_bounds_offset'] = [0, box[2], 0];
  }
  const geometry: Json = { description };
  if (bones.length) geometry['bones'] = bones;
  const json: Json = { format_version: version, 'minecraft:geometry': [geometry] };

  const files: ExportedTexture[] = [];
  const takenFiles = new Set<string>();
  const used = usedTextureIndices(doc);
  const textures = doc.textures();
  const exportAll = used.size === 0;
  const pngs: TexturePngMemo = new Map();
  textures.forEach((t, i) => {
    if (!exportAll && !used.has(i)) return;
    const folder = typeof t.data.folder === 'string' && t.data.folder ? t.data.folder.replace(/\\/g, '/') : 'entity';
    const ref = `textures/${folder}/${stripExtension(t.name.split(/[\\/]/).pop() ?? t.name)}`;
    const file = exportTextureFile(t.data, ref, takenFiles, opts.textures, lossy, pngs);
    if (file) files.push(file);
  });
  if (files.length > 1) {
    lossy.note('multiple_textures', 'a Bedrock geometry pairs with one texture; each texture was exported as its own PNG', files.map((f) => f.fileName).join(', '));
  }
  return { json, textures: files, lossy: lossy.steps() };
}

function hasExportedDescendant(doc: ModelDoc, uuid: string): boolean {
  return doc.descendants(uuid).some((u) => doc.getNode(u).data.export !== false && doc.getNode(u).kind !== 'group');
}

function usedTextureIndices(doc: ModelDoc): Set<number> {
  const used = new Set<number>();
  for (const n of doc.elements()) {
    if (n.kind !== 'cube') continue;
    for (const f of Object.values((n.data as BbCube).faces)) if (f && typeof f.texture === 'number') used.add(f.texture);
  }
  return used;
}

interface CubeOut {
  json: Json;
  /** A per-face UV with rotation was written (needs format 1.21.0). */
  faceRotation: boolean;
}

function exportCube(doc: ModelDoc, c: BbCube, boneMirror: boolean, projectBoxUv: boolean, path: string, lossy: LossyLog): CubeOut {
  if (Array.isArray(c.stretch) && c.stretch.some((v) => v !== 1)) lossy.note('stretch_dropped', 'cube stretch has no Bedrock equivalent', `"${path}"`);
  const size: Vec3 = [c.to[0] - c.from[0], c.to[1] - c.from[1], c.to[2] - c.from[2]];
  const out: Json = {
    origin: [neg(c.from[0] + size[0]), c.from[1], c.from[2]].map(round4),
    size: size.map(round4),
  };
  if (c.inflate) out['inflate'] = c.inflate;
  if (c.rotation && c.rotation.some((v) => v !== 0)) {
    const o = c.origin ?? [(c.from[0] + c.to[0]) / 2, (c.from[1] + c.to[1]) / 2, (c.from[2] + c.to[2]) / 2];
    out['pivot'] = [neg(o[0]), o[1], o[2]].map(round4);
    out['rotation'] = [neg(c.rotation[0]), neg(c.rotation[1]), c.rotation[2]].map(round4);
  }
  let faceRotation = false;
  if (c.box_uv ?? projectBoxUv) {
    out['uv'] = (c.uv_offset ?? [0, 0]).map(round4);
    if ((c.mirror_uv === true) === !boneMirror) out['mirror'] = c.mirror_uv === true;
  } else {
    const uv: Json = {};
    const infos = doc.textures();
    const res = doc.resolution;
    for (const name of FACE_NAMES) {
      const f = c.faces[name];
      if (!f || f.texture === null) continue;
      const tex = typeof f.texture === 'number' ? infos[f.texture] : undefined;
      const sx = res.width / (tex?.uvWidth ?? res.width);
      const sy = res.height / (tex?.uvHeight ?? res.height);
      let u = f.uv[0] * sx, v = f.uv[1] * sy;
      let su = (f.uv[2] - f.uv[0]) * sx, sv = (f.uv[3] - f.uv[1]) * sy;
      if (name === 'up' || name === 'down') {
        u += su;
        v += sv;
        su = -su;
        sv = -sv;
      }
      const entry: Json = { uv: [round4(u), round4(v)], uv_size: [round4(su), round4(sv)] };
      if (f.rotation) {
        entry['uv_rotation'] = f.rotation;
        faceRotation = true;
      }
      if (typeof f.material_name === 'string' && f.material_name) entry['material_instance'] = f.material_name;
      uv[name] = entry;
    }
    out['uv'] = uv;
  }
  return { json: out, faceRotation };
}

/** World bounds of the exported cubes (rotations and inflate included), or null if there are none. */
function exportedBounds(doc: ModelDoc): { min: Vec3; max: Vec3 } | null {
  const all = doc.allBounds();
  let acc: { min: Vec3; max: Vec3 } | null = null;
  for (const n of doc.elements()) {
    if (n.kind !== 'cube' || n.data.export === false) continue;
    const b = all.get(n.uuid);
    if (!b) continue;
    acc = acc
      ? { min: [Math.min(acc.min[0], b.min[0]), Math.min(acc.min[1], b.min[1]), Math.min(acc.min[2], b.min[2])], max: [Math.max(acc.max[0], b.max[0]), Math.max(acc.max[1], b.max[1]), Math.max(acc.max[2], b.max[2])] }
      : { min: [...b.min], max: [...b.max] };
  }
  return acc;
}

/**
 * Blockbench `calculateVisibleBox`: [width, height, y offset] in blocks, never smaller than the
 * project's `visible_box` (default [1, 1, 0]). Like Blockbench it measures the cube bounds shifted
 * by (8, 8, 8), which only makes the box more generous.
 */
function visibleBox(doc: ModelDoc, b: { min: Vec3; max: Vec3 } | null): [number, number, number] {
  const current = Array.isArray(doc.model['visible_box']) ? (doc.model['visible_box'] as number[]) : [1, 1, 0];
  const [w0 = 1, h0 = 1, o0 = 0] = current;
  let radius = 0;
  let yMin = 0;
  let yMax = 0;
  if (b) {
    radius = Math.max(b.max[0] + 8, b.max[2] + 8, -(b.min[0] + 8), -(b.min[2] + 8));
    yMin = Math.floor((b.min[1] + 8) / 16);
    yMax = Math.ceil((b.max[1] + 8) / 16);
  }
  const width = Math.max(Math.ceil((radius * 2) / 16), w0);
  yMin = Math.min(yMin, o0 - h0 / 2);
  yMax = Math.max(yMax, o0 + h0 / 2);
  return [width, yMax - yMin, (yMax + yMin) / 2];
}

// ====================================================================== import

interface GeometrySource {
  identifier: string;
  description: Json;
  bones: unknown[];
  textureWidth: number | undefined;
  textureHeight: number | undefined;
  /** Legacy "geometry.a:geometry.b" parent geometry. */
  inherits: string | undefined;
}

/** Geometries of a file: "minecraft:geometry" array (1.12+) or legacy top-level "geometry.*" objects. */
function listGeometries(json: Json): GeometrySource[] {
  const out: GeometrySource[] = [];
  const modern = json['minecraft:geometry'];
  if (Array.isArray(modern)) {
    for (const g of modern) {
      if (!isRecord(g) || !isRecord(g['description'])) continue;
      const d = g['description'];
      out.push({
        identifier: typeof d['identifier'] === 'string' ? d['identifier'] : '',
        description: d,
        bones: Array.isArray(g['bones']) ? g['bones'] : [],
        textureWidth: typeof d['texture_width'] === 'number' ? d['texture_width'] : undefined,
        textureHeight: typeof d['texture_height'] === 'number' ? d['texture_height'] : undefined,
        inherits: undefined,
      });
    }
  }
  for (const [key, value] of Object.entries(json)) {
    if (!key.startsWith('geometry.') || !isRecord(value)) continue;
    out.push({
      identifier: key.split(':')[0]!,
      description: value,
      bones: Array.isArray(value['bones']) ? value['bones'] : [],
      textureWidth: typeof value['texturewidth'] === 'number' ? value['texturewidth'] : undefined,
      textureHeight: typeof value['textureheight'] === 'number' ? value['textureheight'] : undefined,
      inherits: key.split(':')[1],
    });
  }
  return out;
}

/**
 * Imports Bedrock geometry (first geometry in the file, or the one matching `identifier`, with or
 * without the "geometry." prefix) into a new bedrock ModelDoc. `texture` (PNG bytes) becomes the
 * model texture and is applied to every textured face. Reads the 1.12+ `minecraft:geometry` layout
 * and the legacy top-level `geometry.<name>` layout. Box UV cubes get the face UVs Blockbench would
 * compute (including the east/west swap of `mirror`). Reported: bone parents that do not exist,
 * duplicate bone names, texture meshes, poly meshes and geometry inheritance.
 * @throws BbmcpError PARSE_ERROR / NOT_FOUND (identifier).
 */
export function importBedrock(json: unknown, opts: { name: string; identifier?: string; texture?: Uint8Array }): ImportResult {
  if (!isRecord(json)) parseError('Bedrock geometry must be a JSON object.', 'Pass the parsed content of a .geo.json file.');
  const geos = listGeometries(json);
  if (!geos.length) parseError('No geometry found: expected "minecraft:geometry" or a "geometry.<name>" object.');
  let geo = geos[0]!;
  if (opts.identifier !== undefined) {
    const want = opts.identifier.replace(/^geometry\./, '');
    const hit = geos.find((g) => g.identifier.replace(/^geometry\./, '') === want);
    if (!hit) {
      throw new BbmcpError('NOT_FOUND', `No geometry "${opts.identifier}" in the file.`, {
        hint: 'Identifiers in this file: ' + geos.map((g) => g.identifier).join(', '),
        candidates: nearestNames(opts.identifier, geos.map((g) => g.identifier)),
      });
    }
    geo = hit;
  }
  const lossy = new LossyLog();
  const legacy = json['minecraft:geometry'] === undefined;
  const resW = geo.textureWidth ?? (legacy ? 64 : 16);
  const resH = geo.textureHeight ?? (legacy ? 32 : 16);
  const identifier = geo.identifier.replace(/^geometry\./, '');

  const model: BbModel = {
    meta: { format_version: BBMODEL_FORMAT_VERSION, model_format: 'bedrock', box_uv: true },
    name: opts.name,
    ...formatProjectKeys('bedrock'),
    resolution: { width: resW, height: resH },
    elements: [],
    groups: [],
    outliner: [],
    textures: [],
  } as BbModel;
  model.model_identifier = identifier;
  const d = geo.description;
  if (typeof d['visible_bounds_width'] === 'number' && typeof d['visible_bounds_height'] === 'number') {
    const offset = Array.isArray(d['visible_bounds_offset']) && typeof d['visible_bounds_offset'][1] === 'number' ? d['visible_bounds_offset'][1] : 0;
    model['visible_box'] = [d['visible_bounds_width'], d['visible_bounds_height'], offset];
  }
  const doc = ModelDoc.fromModel(model);

  let texIndex: number | undefined;
  if (opts.texture) {
    const size = readPngSize(opts.texture);
    const rec = newTextureRecord(opts.name, { width: size.width, height: size.height, uvWidth: resW, uvHeight: resH, source: toDataUrl(opts.texture) });
    texIndex = doc.textureIndex(doc.addTexture(rec));
  }

  type BoneRec = { raw: Json; name: string; parentName: string | undefined; uuid?: string };
  const bones: BoneRec[] = [];
  const byName = new Map<string, BoneRec>();
  geo.bones.forEach((b, i) => {
    if (!isRecord(b) || typeof b['name'] !== 'string' || !b['name']) parseError(`bones[${i}] must be an object with a "name".`);
    let name = b['name'];
    for (let k = 2; byName.has(name.toLowerCase()); k++) name = `${b['name']}_${k}`;
    if (name !== b['name']) lossy.note('bone_renamed', 'bone names must be unique; duplicates were renamed', `"${b['name']}" -> "${name}"`);
    const rec: BoneRec = { raw: b, name, parentName: typeof b['parent'] === 'string' ? b['parent'].toLowerCase() : undefined };
    bones.push(rec);
    byName.set(name.toLowerCase(), rec);
  });

  const state = new Map<BoneRec, 'visiting' | 'done'>();
  let colorIndex = 0;
  const create = (rec: BoneRec): void => {
    if (state.get(rec) === 'done') return;
    if (state.get(rec) === 'visiting') return;
    state.set(rec, 'visiting');
    let parentUuid: string | undefined;
    if (rec.parentName !== undefined) {
      const parent = byName.get(rec.parentName);
      if (!parent || parent === rec) {
        lossy.note('bone_parent_missing', 'a bone names a parent that does not exist; it was moved to the root', `"${rec.name}" -> "${String(rec.raw['parent'])}"`);
      } else {
        create(parent);
        parentUuid = parent.uuid;
        if (!parentUuid) lossy.note('bone_parent_cycle', 'bone parents form a cycle; the bone was moved to the root', `"${rec.name}"`);
      }
    }
    rec.uuid = importBone(doc, rec.raw, rec.name, parentUuid, colorIndex++, texIndex, lossy);
    state.set(rec, 'done');
  };
  for (const b of bones) create(b);

  const boxCubes = doc.elements().filter((n) => n.kind === 'cube' && (n.data as BbCube).box_uv === true).length;
  const cubeCount = doc.counts().cubes;
  doc.model.meta.box_uv = cubeCount === 0 || boxCubes > cubeCount / 2;
  if (geo.inherits) lossy.note('inheritance_not_resolved', 'the parent geometry is not resolved; only the bones of this geometry were imported', `${geo.identifier} inherits ${geo.inherits}`);
  doc.touch();
  return { doc, lossy: lossy.steps() };
}

function importBone(doc: ModelDoc, b: Json, name: string, parent: string | undefined, color: number, texIndex: number | undefined, lossy: LossyLog): string {
  const pivot = b['pivot'] !== undefined ? (readVec(b['pivot'], 3, `bone "${name}" pivot`) as Vec3) : ([0, 0, 0] as Vec3);
  const rot = b['rotation'] !== undefined ? (readVec(b['rotation'], 3, `bone "${name}" rotation`) as Vec3) : ([0, 0, 0] as Vec3);
  const mirror = b['mirror'] === true;
  const origin: Vec3 = [neg(pivot[0]), pivot[1], pivot[2]];
  const spec: Parameters<ModelDoc['addGroup']>[0] = {
    name,
    origin,
    rotation: [neg(rot[0]), neg(rot[1]), rot[2]],
    color: color % 8,
    mirror_uv: mirror,
  };
  if (b['reset'] === true) spec.reset = true;
  if (typeof b['binding'] === 'string') spec.bedrock_binding = b['binding'];
  if (typeof b['material'] === 'string') spec['material'] = b['material'];
  const g = doc.addGroup(spec, parent ? { parent } : {});
  const cubes = Array.isArray(b['cubes']) ? b['cubes'] : [];
  cubes.forEach((raw, i) => {
    if (!isRecord(raw)) parseError(`Bone "${name}": cubes[${i}] must be an object.`);
    doc.addCube(importCube(raw, `${name}.cubes[${i}]`, name, mirror, typeof b['inflate'] === 'number' ? b['inflate'] : undefined, texIndex), { parent: g });
  });
  if (isRecord(b['locators'])) {
    for (const [key, value] of Object.entries(b['locators'])) {
      const arr = Array.isArray(value) ? value : isRecord(value) ? value['offset'] : undefined;
      const p = readVec(arr, 3, `locator "${key}"`);
      const isNull = key.startsWith('_null_') && Array.isArray(value);
      const position: Vec3 = [neg(p[0]!), p[1]!, p[2]!];
      const el: Record<string, unknown> = isNull
        ? { type: 'null_object', name: key.slice(6), from: position, export: true, visibility: true, locked: false }
        : { type: 'locator', name: key, position, rotation: [0, 0, 0], export: true, visibility: true, locked: false };
      if (!isNull && isRecord(value) && Array.isArray(value['rotation'])) {
        const r = readVec(value['rotation'], 3, `locator "${key}" rotation`);
        el['rotation'] = [neg(r[0]!), neg(r[1]!), r[2]!];
      }
      doc.addElement({ uuid: newUuid(), ...el } as BbOtherElement, { parent: g });
    }
  }
  if (Array.isArray(b['texture_meshes']) && b['texture_meshes'].length) lossy.note('texture_mesh_dropped', 'texture meshes are not imported', `bone "${name}"`);
  if (Array.isArray(b['poly_mesh']) || isRecord(b['poly_mesh'])) lossy.note('poly_mesh_dropped', 'poly meshes are not imported', `bone "${name}"`);
  return g;
}

function importCube(raw: Json, where: string, boneName: string, boneMirror: boolean, boneInflate: number | undefined, texIndex: number | undefined): Parameters<ModelDoc['addCube']>[0] {
  const o = raw['origin'] !== undefined ? (readVec(raw['origin'], 3, `${where}.origin`) as Vec3) : ([0, 0, 0] as Vec3);
  const size = raw['size'] !== undefined ? (readVec(raw['size'], 3, `${where}.size`) as Vec3) : ([0, 0, 0] as Vec3);
  const from: Vec3 = [neg(o[0] + size[0]), o[1], o[2]];
  const to: Vec3 = [from[0] + size[0], from[1] + size[1], from[2] + size[2]];
  const spec: Parameters<ModelDoc['addCube']>[0] = { name: typeof raw['name'] === 'string' && raw['name'] ? raw['name'] : boneName, from, to, autouv: 0 };
  if (raw['pivot'] !== undefined) {
    const p = readVec(raw['pivot'], 3, `${where}.pivot`);
    spec.origin = [neg(p[0]!), p[1]!, p[2]!];
  } else {
    // The game rotates a cube without "pivot" around the center of the box (geometry schemas
    // 1.12.0 to 1.21.0). Blockbench's importer leaves [0, 0, 0], which the game does not do.
    spec.origin = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2, (from[2] + to[2]) / 2].map(round4) as Vec3;
  }
  if (raw['rotation'] !== undefined) {
    const r = readVec(raw['rotation'], 3, `${where}.rotation`);
    spec.rotation = [neg(r[0]!), neg(r[1]!), r[2]!];
  }
  const inflate = typeof raw['inflate'] === 'number' ? raw['inflate'] : boneInflate;
  if (typeof inflate === 'number') spec.inflate = inflate;
  const mirror = raw['mirror'] === undefined ? boneMirror : raw['mirror'] === true;
  spec.mirror_uv = mirror;
  const tex = texIndex === undefined ? {} : { texture: texIndex };
  const uv = raw['uv'];
  if (Array.isArray(uv)) {
    const [u, v] = readVec(uv, 2, `${where}.uv`);
    spec.box_uv = true;
    spec.uv_offset = [u!, v!];
    spec.faces = boxUvFaces(u!, v!, [size[0], size[1], size[2]], mirror, texIndex);
  } else {
    spec.box_uv = false;
    const faces: Partial<Record<FaceName, BbCubeFace>> = {};
    const entries = isRecord(uv) ? uv : {};
    for (const name of FACE_NAMES) {
      const e = entries[name];
      if (!isRecord(e)) {
        faces[name] = { uv: [0, 0, 0, 0], texture: null };
        continue;
      }
      const [u, v] = readVec(e['uv'], 2, `${where}.uv.${name}.uv`) as [number, number];
      const dims = faceSize(size, name);
      const [su, sv] = e['uv_size'] !== undefined ? (readVec(e['uv_size'], 2, `${where}.uv.${name}.uv_size`) as [number, number]) : dims;
      const rect: [number, number, number, number] = name === 'up' || name === 'down' ? [u + su, v + sv, u, v] : [u, v, u + su, v + sv];
      const face: BbCubeFace = { uv: rect.map(round4) as [number, number, number, number], ...tex };
      if (typeof e['uv_rotation'] === 'number' && e['uv_rotation']) face.rotation = e['uv_rotation'];
      if (typeof e['material_instance'] === 'string') face.material_name = e['material_instance'];
      faces[name] = face;
    }
    spec.faces = faces;
  }
  return spec;
}

function faceSize(size: Vec3, face: FaceName): [number, number] {
  if (face === 'north' || face === 'south') return [size[0], size[1]];
  if (face === 'east' || face === 'west') return [size[2], size[1]];
  return [size[0], size[2]];
}

/** Face UVs of a box UV cube (Blockbench layout; `mirror` flips every face and swaps east/west). */
function boxUvFaces(u: number, v: number, [w, h, d]: Vec3, mirror: boolean, texture: number | undefined): Partial<Record<FaceName, BbCubeFace>> {
  const base: Record<FaceName, [number, number, number, number]> = {
    north: [u + d, v + d, u + d + w, v + d + h],
    east: [u, v + d, u + d, v + d + h],
    south: [u + 2 * d + w, v + d, u + 2 * d + 2 * w, v + d + h],
    west: [u + d + w, v + d, u + 2 * d + w, v + d + h],
    up: [u + d + w, v + d, u + d, v],
    down: [u + d + 2 * w, v, u + d + w, v + d],
  };
  const flip = (r: [number, number, number, number]): [number, number, number, number] => [r[2], r[1], r[0], r[3]];
  const rects = mirror
    ? { north: flip(base.north), south: flip(base.south), up: flip(base.up), down: flip(base.down), east: flip(base.west), west: flip(base.east) }
    : base;
  const faces: Partial<Record<FaceName, BbCubeFace>> = {};
  for (const name of FACE_NAMES) faces[name] = { uv: rects[name].map(round4) as [number, number, number, number], ...(texture === undefined ? {} : { texture }) };
  return faces;
}
