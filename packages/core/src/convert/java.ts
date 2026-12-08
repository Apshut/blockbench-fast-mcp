/**
 * Java block / item model JSON export and import, following Blockbench's java_block codec
 * (js/formats/java/java_block.ts, see docs/SOURCES.md) and the Minecraft Wiki "Model" page.
 */
import { formatProjectKeys, newTextureRecord } from '../bbmodel/defaults.js';
import { checkJsonDepth } from '../bbmodel/parse.js';
import {
  BBMODEL_FORMAT_VERSION,
  FACE_NAMES,
  type BbCube,
  type BbCubeFace,
  type BbModel,
  type FaceName,
  type Vec3,
} from '../bbmodel/types.js';
import { round4 } from '../doc/math.js';
import { ModelDoc, type CubeSpec, type TextureInfo } from '../doc/model-doc.js';
import { toDataUrl } from '../image/dataurl.js';
import { readPngSize } from '../image/png.js';
import type { TextureImageOptions } from '../image/texture-source.js';
import { javaRotationRules, LATEST_JAVA_VERSION, type JavaRotationRules } from '../validate/index.js';
import {
  bakeGroupRotations,
  exportTextureFile,
  type TexturePngMemo,
  isRecord,
  LossyLog,
  parseError,
  readVec,
  stripExtension,
  uniqueKey,
} from './shared.js';
import type { ExportedTexture, ExportResult, ImportResult } from './types.js';

type Json = Record<string, unknown>;

/** Texture infos and their variable keys, indexed like face `texture` values. */
interface TexLookup {
  infos: readonly TextureInfo[];
  keys: string[];
}

const AXES = ['x', 'y', 'z'] as const;

function projectVersion(doc: ModelDoc, requested: string | undefined): string {
  const v = doc.model['java_block_version'];
  return requested ?? (typeof v === 'string' && v ? v : LATEST_JAVA_VERSION);
}

/** `<namespace>:<folder>/<name>` of a texture (namespace omitted for "minecraft" / empty, folder when known). */
function javaTextureLink(name: string, folder: unknown, namespace: unknown): string {
  let link = stripExtension(name.split(/[\\/]/).pop() ?? name);
  if (typeof folder === 'string' && folder) link = folder.replace(/\\/g, '/').replace(/\/$/, '') + '/' + link;
  if (typeof namespace === 'string' && namespace && namespace !== 'minecraft') link = namespace + ':' + link;
  return link;
}

// ====================================================================== export

/**
 * Exports a Java block/item model JSON (`elements`, `textures`, `display`, `parent`,
 * `ambientocclusion`, `gui_light`, `groups`...), like Blockbench's java_block codec.
 *
 * - Textures become variables named by the texture `id` (or its index), valued
 *   `<namespace>:<folder>/<name>` when known, else the file name without extension; the texture
 *   flagged `particle` also becomes the `particle` variable. PNGs are returned in `textures`.
 * - Elements: `from`/`to` include `inflate`; UVs are converted from project UV space to 0..16; faces
 *   with texture `null` are omitted, faces without texture become `#missing`.
 * - Rotation follows the target version (`javaVersion`, else the project's `java_block_version`,
 *   else 1.21.11): `angle`/`axis` for one axis within the allowed range, `x`/`y`/`z` for 1.21.11+
 *   multi-axis rotations. Rotations of ancestor groups are merged into the cube's rotation when the
 *   result is a single rotation around a point, else dropped (reported).
 * - Dropped (reported): meshes and non-cube elements, `stretch`; clamped (reported): rotations the
 *   target version cannot express.
 * - `format_version` records the target Java version (Blockbench writes its `java_block_version` there; the game ignores it).
 * - Kept: `parent`, `display`, `overrides`, `credit`, unknown root fields, `texture_size` when the
 *   project resolution is not 16x16, editor `groups` (names, pivots, colors, nesting).
 */
export function exportJava(
  doc: ModelDoc,
  opts: { kind: 'block' | 'item'; javaVersion?: string; textures?: TextureImageOptions },
): ExportResult {
  const lossy = new LossyLog();
  const version = projectVersion(doc, opts.javaVersion);
  const rules = javaRotationRules(version);
  const elements: Json[] = [];
  const indexOf = new Map<string, number>();
  const usedTextures = new Set<number>();
  const infos = doc.textures();
  const texKey = textureKeys(infos);
  let missingFaces = 0;

  for (const n of doc.elements()) {
    if (n.kind === 'mesh') {
      lossy.note('mesh_dropped', 'meshes have no Java equivalent and were dropped', `"${n.path}"`);
      continue;
    }
    if (n.kind === 'other') {
      lossy.note('element_dropped', 'non-cube elements are not part of Java models and were dropped', `${n.type} "${n.path}"`);
      continue;
    }
    const c = n.data as BbCube;
    if (c.export === false) continue;
    const el = exportCube(doc, n.uuid, n.path, c, rules, { infos, keys: texKey }, usedTextures, lossy);
    missingFaces += el.missing;
    if (el.json) {
      indexOf.set(n.uuid, elements.length);
      elements.push(el.json);
    }
  }
  if (missingFaces) lossy.note('face_without_texture', 'faces without texture are written as "#missing"', `${missingFaces} face(s)`);

  // Textures: variable -> link, PNG files.
  const textures: Json = {};
  const files: ExportedTexture[] = [];
  const takenFiles = new Set<string>();
  const model = doc.model;
  const pngs: TexturePngMemo = new Map();
  infos.forEach((t, i) => {
    const link = javaTextureLink(t.name, t.data.folder, t.data.namespace);
    const particle = t.data.particle === true;
    const used = usedTextures.has(i);
    if (!used && !particle) return;
    const file = exportTextureFile(t.data, link, takenFiles, opts.textures, lossy, pngs);
    if (file) files.push(file);
    const ref = file ? file.ref : link;
    if (particle) textures['particle'] = ref;
    if (used) textures[texKey[i]!] = ref;
  });

  const json: Json = { format_version: version };
  if (typeof model['credit'] === 'string' && model['credit']) json['credit'] = model['credit'];
  if (typeof model['parent'] === 'string' && model['parent']) json['parent'] = model['parent'];
  if (model['ambientocclusion'] === false) {
    if (opts.kind === 'block') json['ambientocclusion'] = false;
    else lossy.note('ambientocclusion_dropped', 'ambientocclusion applies to block models only', 'set to false');
  }
  const unhandled = isRecord(model['unhandled_root_fields']) ? model['unhandled_root_fields'] : {};
  if (unhandled['render_type'] !== undefined) json['render_type'] = unhandled['render_type'];
  const res = doc.resolution;
  if (res.width !== 16 || res.height !== 16) json['texture_size'] = [res.width, res.height];
  if (Object.keys(textures).length) json['textures'] = textures;
  if (elements.length) json['elements'] = elements;
  if (model['front_gui_light'] === true) {
    if (opts.kind === 'item') json['gui_light'] = 'front';
    else lossy.note('gui_light_dropped', 'gui_light applies to item models only', 'front');
  }
  if (Array.isArray(model['overrides']) && model['overrides'].length) json['overrides'] = structuredClone(model['overrides']);
  if (isRecord(model.display) && Object.keys(model.display).length) json['display'] = structuredClone(model.display);
  const groups = exportGroups(doc, indexOf);
  if (groups) json['groups'] = groups;
  for (const [k, v] of Object.entries(unhandled)) if (json[k] === undefined) json[k] = structuredClone(v);
  return { json, textures: files, lossy: lossy.steps() };
}

/** Texture variable key per texture index: its `id`, else the index; unique. */
function textureKeys(infos: readonly TextureInfo[]): string[] {
  const taken = new Set<string>();
  return infos.map((t, i) => {
    const id = typeof t.data.id === 'string' && t.data.id ? t.data.id : String(i);
    return uniqueKey(id, taken);
  });
}

function exportCube(
  doc: ModelDoc,
  uuid: string,
  path: string,
  c: BbCube,
  rules: JavaRotationRules,
  tex: TexLookup,
  used: Set<number>,
  lossy: LossyLog,
): { json: Json | null; missing: number } {
  const el: Json = {};
  if (c.name !== 'cube') el['name'] = c.name;
  const infl = typeof c.inflate === 'number' ? c.inflate : 0;
  const baked = bakeGroupRotations(doc, uuid);
  // A screw motion (rotation plus a slide along its axis) is written as a moved, then rotated, cube.
  const shift = baked.offset ?? [0, 0, 0];
  const from = c.from.map((v, i) => round4(v - infl + shift[i]!)) as Vec3;
  const to = c.to.map((v, i) => round4(v + infl + shift[i]!)) as Vec3;
  el['from'] = from;
  el['to'] = to;
  if ([...from, ...to].some((v) => v < -16 || v > 32)) {
    lossy.note('element_out_of_bounds', 'cubes outside -16..32 px are written unchanged but Minecraft rejects them', `"${path}"`);
  }
  if (c.shade === false) el['shade'] = false;
  if (typeof c.light_emission === 'number' && c.light_emission) el['light_emission'] = c.light_emission;
  if (Array.isArray(c.stretch) && c.stretch.some((v) => v !== 1)) lossy.note('stretch_dropped', 'cube stretch has no Java equivalent', `"${path}"`);

  if (baked.baked) {
    const moved = baked.offset ? ` moved [${baked.offset.map(round4).join(', ')}] px along the rotation axis` : '';
    lossy.note('group_rotation_baked', 'group rotations were merged into the cube rotation', `"${path}"${moved}`);
  }
  if (baked.ignored) lossy.note('group_rotation_ignored', 'java_block ignores group rotation (as Blockbench and Minecraft do); rotate the cubes instead', `"${path}"`);
  if (!baked.ok) lossy.note('group_rotation_dropped', 'Euler angles cannot reproduce the merged group and cube rotation; group rotation dropped', `"${path}"`);
  const rotation = exportRotation(baked.rotation, baked.origin, c.rescale === true, rules, path, lossy);
  if (rotation) el['rotation'] = rotation;

  const faces: Json = {};
  let missing = 0;
  for (const name of FACE_NAMES) {
    const f = c.faces[name];
    if (!f || f.texture === null) continue;
    const exported = exportFace(doc, f, tex, used);
    if (exported.missing) missing++;
    faces[name] = exported.json;
  }
  const count = Object.keys(faces).length;
  if (!count) return { json: null, missing: 0 };
  // Like Blockbench's codec: an element without any texture keeps its marker colour (editor-only).
  if (missing === count) el['color'] = typeof c.color === 'number' ? c.color : 0;
  el['faces'] = faces;
  return { json: el, missing };
}

function exportFace(doc: ModelDoc, f: BbCubeFace, lookup: TexLookup, used: Set<number>): { json: Json; missing: boolean } {
  const tag: Json = {};
  const idx = typeof f.texture === 'number' && doc.model.textures[f.texture] ? f.texture : undefined;
  const tex = idx === undefined ? undefined : lookup.infos[idx];
  if (f.enabled !== false) {
    const uw = tex ? tex.uvWidth : doc.resolution.width;
    const uh = tex ? tex.uvHeight : doc.resolution.height;
    tag['uv'] = [f.uv[0] * 16 / uw, f.uv[1] * 16 / uh, f.uv[2] * 16 / uw, f.uv[3] * 16 / uh].map(round4);
  }
  if (f.rotation) tag['rotation'] = f.rotation;
  if (idx !== undefined) {
    tag['texture'] = '#' + lookup.keys[idx]!;
    used.add(idx);
  } else {
    tag['texture'] = '#missing';
  }
  if (typeof f.cullface === 'string' && f.cullface) tag['cullface'] = f.cullface;
  if (typeof f.tint === 'number' && f.tint >= 0) tag['tintindex'] = f.tint;
  return { json: tag, missing: idx === undefined };
}

/** The `rotation` object of an element for the target version, or null for no rotation. */
function exportRotation(rot: Vec3, origin: Vec3, rescale: boolean, rules: JavaRotationRules, path: string, lossy: LossyLog): Json | null {
  const axes = rot.map((v, i) => (Math.abs(v) > 1e-9 ? i : -1)).filter((i) => i >= 0);
  if (!axes.length) {
    return rescale ? { angle: 0, axis: 'y', origin: origin.map(round4), rescale: true } : null;
  }
  const out: Json = {};
  const bigAngle = axes.some((i) => Math.abs(rot[i]!) > 45 + 1e-9);
  if (rules.multiAxis && (axes.length > 1 || bigAngle)) {
    out['x'] = round4(rot[0]);
    out['y'] = round4(rot[1]);
    out['z'] = round4(rot[2]);
  } else {
    let axis = axes[0]!;
    if (axes.length > 1) {
      axis = axes.reduce((best, i) => (Math.abs(rot[i]!) > Math.abs(rot[best]!) ? i : best), axes[0]!);
      lossy.note('rotation_multi_axis', 'this Java version allows one rotation axis; only the dominant axis was kept (1.21.11+ supports several)', `"${path}" [${rot.join(', ')}]`);
    }
    let angle = rot[axis]!;
    if (!rules.multiAxis) {
      let fixed = rules.angleStep === null ? Math.abs(angle) : Math.round(Math.abs(angle) / rules.angleStep) * rules.angleStep;
      if (rules.maxAngle !== null) fixed = Math.min(fixed, rules.maxAngle);
      fixed *= Math.sign(angle);
      if (Math.abs(fixed - angle) > 1e-9) {
        lossy.note('rotation_adjusted', `the target version only allows ${describeLimits(rules)}; angles were snapped`, `"${path}" ${angle} -> ${fixed}`);
        angle = fixed;
      }
    }
    out['angle'] = round4(angle);
    out['axis'] = AXES[axis];
  }
  out['origin'] = origin.map(round4);
  if (rescale) out['rescale'] = true;
  return out;
}

function describeLimits(r: JavaRotationRules): string {
  return `${r.angleStep === null ? 'angles' : `multiples of ${r.angleStep}`} within -${r.maxAngle}..${r.maxAngle}`;
}

/** Editor `groups` like Blockbench writes them: nested {name, origin, color, children}, elements by index. */
function exportGroups(doc: ModelDoc, indexOf: Map<string, number>): Json[] | null {
  const walk = (parent: string | null): Array<number | Json> => {
    const out: Array<number | Json> = [];
    for (const u of doc.children(parent)) {
      const n = doc.getNode(u);
      if (n.kind === 'group') {
        const g = n.data as { origin: Vec3; rotation?: Vec3; color?: number; export?: boolean };
        if (g.export === false) continue;
        // Blockbench Group.compile keeps rotation when non-zero (editor metadata; the game ignores groups).
        const rot = g.rotation && g.rotation.some((v) => Math.abs(v) > 1e-9) ? { rotation: g.rotation.map(round4) } : {};
        out.push({ name: n.name, origin: g.origin.map(round4), ...rot, color: g.color ?? 0, children: walk(u) });
      } else {
        const i = indexOf.get(u);
        if (i !== undefined) out.push(i);
      }
    }
    return out;
  };
  const tree = walk(null);
  return tree.some((e) => typeof e === 'object') ? (tree as Json[]) : null;
}

// ====================================================================== import

const JAVA_SUPPORTED_ROOT = new Set(['format_version', 'textures', 'elements', 'groups', 'parent', 'display', '__comment', 'credit', 'texture_size', 'overrides', 'ambientocclusion', 'gui_light']);

/** Vanilla default face UV (0..16) when a face has no `uv`: derived from the element's position. */
function defaultFaceUv(face: FaceName, from: Vec3, to: Vec3): [number, number, number, number] {
  switch (face) {
    case 'down': return [from[0], 16 - to[2], to[0], 16 - from[2]];
    case 'up': return [from[0], from[2], to[0], to[2]];
    case 'north': return [16 - to[0], 16 - to[1], 16 - from[0], 16 - from[1]];
    case 'south': return [from[0], 16 - to[1], to[0], 16 - from[1]];
    case 'west': return [from[2], 16 - to[1], to[2], 16 - from[1]];
    case 'east': return [16 - to[2], 16 - to[1], 16 - from[2], 16 - from[1]];
  }
}

/**
 * Imports a Java block/item model JSON into a new java_block ModelDoc. `textures` maps texture
 * variable (or texture link) -> PNG bytes when the caller could read them; textures without bytes
 * are created without pixels (reported as "texture_missing"). `parent` is kept but not resolved
 * (reported). Rotation `x`/`y`/`z` and `axis`/`angle` forms are both read (axis/angle wins, as in
 * the game). Face UVs are scaled from 0..16 to the project resolution (`texture_size`).
 * @throws BbmcpError PARSE_ERROR
 */
export function importJava(json: unknown, opts: { name: string; textures?: Record<string, Uint8Array> }): ImportResult {
  if (!isRecord(json)) parseError('A Java model must be a JSON object.', 'Pass the parsed content of a model .json file.');
  // Before the structuredClone copies of display, overrides and unknown keys below, which recurse:
  // a key nested a few thousand deep would overflow the stack (an INTERNAL RangeError).
  checkJsonDepth(json);
  if (json['elements'] === undefined && json['parent'] === undefined && json['textures'] === undefined && json['display'] === undefined) {
    parseError('This JSON is not a Java block/item model (no elements, parent, textures or display).');
  }
  if (json['elements'] !== undefined && !Array.isArray(json['elements'])) parseError('"elements" must be an array.');
  const lossy = new LossyLog();
  let resW = 16, resH = 16;
  if (json['texture_size'] !== undefined) {
    const ts = readVec(json['texture_size'], 2, '"texture_size"');
    resW = Math.max(1, Math.round(ts[0]!));
    resH = Math.max(1, Math.round(ts[1]!));
  }

  const model: BbModel = {
    meta: { format_version: BBMODEL_FORMAT_VERSION, model_format: 'java_block', box_uv: false },
    name: opts.name,
    ...formatProjectKeys('java_block'),
    resolution: { width: resW, height: resH },
    elements: [],
    groups: [],
    outliner: [],
    textures: [],
  } as BbModel;
  if (typeof json['parent'] === 'string') model['parent'] = json['parent'];
  if (typeof json['ambientocclusion'] === 'boolean') model['ambientocclusion'] = json['ambientocclusion'];
  if (json['gui_light'] === 'front') model['front_gui_light'] = true;
  if (typeof json['format_version'] === 'string' && json['format_version']) model['java_block_version'] = json['format_version'];
  if (typeof json['credit'] === 'string') model['credit'] = json['credit'];
  if (Array.isArray(json['overrides'])) model['overrides'] = structuredClone(json['overrides']);
  if (isRecord(json['display'])) model.display = structuredClone(json['display']);
  const unhandled: Json = {};
  for (const [k, v] of Object.entries(json)) if (!JAVA_SUPPORTED_ROOT.has(k)) unhandled[k] = structuredClone(v);
  model['unhandled_root_fields'] = unhandled;
  const doc = ModelDoc.fromModel(model);

  if (typeof json['parent'] === 'string' && json['parent']) {
    lossy.note('parent_not_resolved', 'the parent model is kept as a reference; its elements, textures and display are not inherited', `"${json['parent']}"`);
  }

  const texIndex = importTextures(doc, json['textures'], opts.textures, resW, resH, lossy);
  const refToIndex = (ref: string): number | false => {
    const key = ref.replace(/^#/, '');
    if (key === 'missing') return false;
    const found = texIndex.get(key);
    if (found !== undefined) return found;
    const rec = newTextureRecord(key, { width: resW, height: resH, id: key, uvWidth: resW, uvHeight: resH });
    rec.internal = false;
    const idx = doc.textureIndex(doc.addTexture(rec));
    texIndex.set(key, idx);
    lossy.note('texture_unresolved', 'a face uses a texture variable that the model does not define; an empty texture was created', `#${key}`);
    return idx;
  };

  const specs: CubeSpec[] = [];
  const rawElements = (json['elements'] as unknown[] | undefined) ?? [];
  rawElements.forEach((raw, i) => {
    if (!isRecord(raw)) parseError(`elements[${i}] must be an object.`);
    specs.push(importElement(raw, i, resW, resH, refToIndex));
  });

  const placed = new Set<number>();
  const groupTree = Array.isArray(json['groups']) ? (json['groups'] as unknown[]) : [];
  const placeInto = (entries: unknown[], parent: string | null): void => {
    for (const e of entries) {
      if (typeof e === 'number') {
        const spec = specs[e];
        if (spec && !placed.has(e)) {
          placed.add(e);
          doc.addCube(spec, parent ? { parent } : {});
        } else lossy.note('group_index_invalid', 'a group lists an element index that does not exist or is listed twice', String(e));
      } else if (isRecord(e)) {
        const origin = Array.isArray(e['origin']) ? (readVec(e['origin'], 3, 'group origin') as Vec3) : ([8, 8, 8] as Vec3);
        const g = doc.addGroup(
          { name: typeof e['name'] === 'string' && e['name'] ? e['name'] : 'group', origin, ...(typeof e['color'] === 'number' ? { color: e['color'] } : {}) },
          parent ? { parent } : {},
        );
        if (Array.isArray(e['children'])) placeInto(e['children'], g);
      }
    }
  };
  const looseFirst = specs.map((_, i) => i).filter((i) => !referencedIndices(groupTree).has(i));
  for (const i of looseFirst) {
    placed.add(i);
    doc.addCube(specs[i]!);
  }
  placeInto(groupTree, null);
  for (let i = 0; i < specs.length; i++) if (!placed.has(i)) doc.addCube(specs[i]!);

  if (typeof json['parent'] === 'string' && /^(minecraft:)?item\/generated$|^(minecraft:)?builtin\/generated$/.test(json['parent']) && !specs.length) {
    lossy.note('generated_item_not_expanded', 'a generated item model (layerN textures) is imported as its texture variables only; no flat geometry was created', `"${json['parent']}"`);
  }
  return { doc, lossy: lossy.steps() };
}

function referencedIndices(tree: unknown[]): Set<number> {
  const out = new Set<number>();
  const walk = (entries: unknown[]): void => {
    for (const e of entries) {
      if (typeof e === 'number') out.add(e);
      else if (isRecord(e) && Array.isArray(e['children'])) walk(e['children']);
    }
  };
  walk(tree);
  return out;
}

/** Creates the model textures; returns variable key -> texture index (aliases share their target). */
function importTextures(
  doc: ModelDoc,
  raw: unknown,
  files: Record<string, Uint8Array> | undefined,
  resW: number,
  resH: number,
  lossy: LossyLog,
): Map<string, number> {
  const index = new Map<string, number>();
  if (raw === undefined) return index;
  if (!isRecord(raw)) parseError('"textures" must be an object.');
  const links = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    const link = typeof value === 'string' ? value : isRecord(value) && typeof value['sprite'] === 'string' ? value['sprite'] : null;
    if (link === null) parseError(`textures.${key} must be a string or an object with "sprite".`);
    links.set(key, link);
  }
  const resolve = (key: string): string => {
    let link = links.get(key)!;
    for (let depth = 0; link.startsWith('#') && depth < 16; depth++) {
      const next = links.get(link.slice(1));
      if (next === undefined) break;
      link = next;
    }
    return link;
  };
  const byLink = new Map<string, number>();
  const make = (key: string, link: string): number => {
    const ns = link.includes(':') ? link.slice(0, link.indexOf(':')) : '';
    const rest = link.includes(':') ? link.slice(link.indexOf(':') + 1) : link;
    const parts = rest.replace(/\\/g, '/').split('/');
    const name = parts.pop() || key;
    // The link first: it names the file (headless passes files keyed by link). With {a: "b", x: "a"}
    // the variable "a" looked up files["a"] first and got the pixels of the file linked by "x".
    // The variable name is the fallback, for callers that key the files by variable.
    const bytes = files?.[link] ?? files?.[key];
    const rec = newTextureRecord(name, { width: resW, height: resH, uvWidth: resW, uvHeight: resH, id: key });
    rec.folder = parts.join('/');
    rec.namespace = ns;
    if (bytes) {
      const size = readPngSize(bytes);
      rec.width = size.width;
      rec.height = size.height;
      rec.source = toDataUrl(bytes);
    } else {
      rec.internal = false;
      lossy.note('texture_missing', 'texture image not available, texture imported without pixels', `#${key} -> ${link}`);
    }
    return doc.textureIndex(doc.addTexture(rec));
  };
  // Real textures first (so aliases and "particle" can point at them), then "particle", then the
  // aliases: an alias may point at "particle" ({particle: "block/stone", side: "#particle"}), so
  // the particle texture must exist before the aliases are resolved.
  const keys = [...links.keys()].filter((k) => k !== 'particle');
  for (const key of keys) {
    const link = links.get(key)!;
    if (link.startsWith('#')) continue;
    let idx = byLink.get(link);
    if (idx === undefined) {
      idx = make(key, link);
      byLink.set(link, idx);
    }
    index.set(key, idx);
  }
  if (links.has('particle')) {
    const link = resolve('particle');
    let idx = byLink.get(link) ?? index.get(link.replace(/^#/, ''));
    if (idx === undefined) {
      idx = make('particle', link);
      byLink.set(link, idx);
    }
    index.set('particle', idx);
    doc.updateTexture(doc.model.textures[idx]!.uuid, { particle: true });
  }
  for (const key of keys) {
    const link = links.get(key)!;
    if (!link.startsWith('#')) continue;
    const target = resolve(key);
    const idx = byLink.get(target) ?? index.get(target.replace(/^#/, ''));
    if (idx !== undefined) index.set(key, idx);
  }
  return index;
}

function importElement(
  raw: Json,
  i: number,
  resW: number,
  resH: number,
  refToIndex: (ref: string) => number | false,
): CubeSpec {
  const from = readVec(raw['from'], 3, `elements[${i}].from`) as Vec3;
  const to = readVec(raw['to'], 3, `elements[${i}].to`) as Vec3;
  const name = typeof raw['__comment'] === 'string' && raw['__comment'] ? raw['__comment'] : typeof raw['name'] === 'string' && raw['name'] ? raw['name'] : 'cube';
  const spec: CubeSpec = {
    name,
    from,
    to,
    box_uv: false,
    shade: raw['shade'] !== false,
    autouv: 0,
    origin: [8, 8, 8],
  };
  if (typeof raw['light_emission'] === 'number') spec.light_emission = raw['light_emission'];
  const rot = raw['rotation'];
  if (isRecord(rot)) {
    if (Array.isArray(rot['origin'])) spec.origin = readVec(rot['origin'], 3, `elements[${i}].rotation.origin`) as Vec3;
    if (rot['rescale'] === true) spec.rescale = true;
    if (typeof rot['axis'] === 'string' && typeof rot['angle'] === 'number') {
      const axis = AXES.indexOf(rot['axis'] as 'x');
      if (axis >= 0) {
        const r: Vec3 = [0, 0, 0];
        r[axis] = rot['angle'];
        spec.rotation = r;
      }
    } else if (typeof rot['axis'] !== 'string' && (rot['x'] || rot['y'] || rot['z'])) {
      spec.rotation = [Number(rot['x']) || 0, Number(rot['y']) || 0, Number(rot['z']) || 0];
    }
  }
  const rawFaces = isRecord(raw['faces']) ? raw['faces'] : {};
  const faces: Partial<Record<FaceName, BbCubeFace>> = {};
  for (const face of FACE_NAMES) {
    const f = rawFaces[face];
    if (!isRecord(f)) {
      faces[face] = { uv: [0, 0, 0, 0], texture: null };
      continue;
    }
    const uv16 = Array.isArray(f['uv']) ? (readVec(f['uv'], 4, `elements[${i}].faces.${face}.uv`) as [number, number, number, number]) : defaultFaceUv(face, from, to);
    const out: BbCubeFace = {
      uv: [uv16[0] * resW / 16, uv16[1] * resH / 16, uv16[2] * resW / 16, uv16[3] * resH / 16].map(round4) as [number, number, number, number],
    };
    if (typeof f['texture'] === 'string') out.texture = refToIndex(f['texture']);
    if (typeof f['rotation'] === 'number' && f['rotation']) out.rotation = f['rotation'];
    if (typeof f['cullface'] === 'string') out.cullface = f['cullface'];
    if (typeof f['tintindex'] === 'number') out.tint = f['tintindex'];
    faces[face] = out;
  }
  spec.faces = faces;
  return spec;
}
