import { BbmcpError } from '../contract/errors.js';
import type {
  BbElement,
  BbGroup,
  BbModel,
  BbOutlinerEntry,
  BbOutlinerNode,
  BbTexture,
} from './types.js';
import { newUuid } from './uuid.js';

/** Hostile-input caps applied while parsing. All are inclusive maxima. */
export interface ParseLimits {
  /** Max size of the JSON text in bytes (UTF-16 length is used as a proxy). Default 64 MiB. */
  maxBytes: number;
  /** Max nesting depth of the JSON value. Default 256. */
  maxDepth: number;
  /** Max number of elements + groups. Default 50 000. */
  maxNodes: number;
  /** Max number of textures. Default 256. */
  maxTextures: number;
}

export const DEFAULT_PARSE_LIMITS: ParseLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDepth: 256,
  maxNodes: 50_000,
  maxTextures: 256,
};

/** How groups were stored in the source file. */
export type GroupLayout =
  /** Format 5.0: top-level `groups` array + outliner of `{uuid, isOpen, children}` / uuid strings. */
  | 'groups_array'
  /** Format < 5.0: group data inlined into outliner entries, no top-level `groups`. */
  | 'inline_outliner';

export interface ParseResult {
  model: BbModel;
  /** Layout found in the source. The serializer always writes `groups_array`. */
  sourceLayout: GroupLayout;
  /** Non-fatal repairs (missing uuids generated, dangling outliner refs dropped...). */
  warnings: string[];
}

/**
 * Parses a `.bbmodel` document (text, UTF-8 bytes or an already-parsed JSON value) into the
 * canonical in-memory form used by the whole project:
 *
 * - groups live in `model.groups` (lifted out of legacy inline outliner entries when needed);
 * - `model.outliner` contains only uuid strings and `{uuid, isOpen?, children, ...extra}` nodes;
 * - `elements`, `groups`, `outliner`, `textures` and `resolution` always exist;
 * - every node has a uuid; nodes missing from the outliner are appended at root (as Blockbench does);
 * - every other key, at every level, is kept as-is and in its original order.
 *
 * The input object is never mutated (a deep copy is taken for object inputs).
 *
 * @throws BbmcpError PARSE_ERROR for invalid JSON / missing `meta`, UNSUPPORTED for compressed
 *   (`<lz>`) projects, LIMIT_EXCEEDED when a cap in `limits` is hit.
 */
export function parseBbmodel(
  input: string | Uint8Array | unknown,
  limits: Partial<ParseLimits> = {},
): ParseResult {
  const lim = { ...DEFAULT_PARSE_LIMITS, ...limits };
  let raw: unknown;
  if (typeof input === 'string' || input instanceof Uint8Array) {
    let text = typeof input === 'string' ? input : new TextDecoder('utf-8').decode(input);
    if (text.length > lim.maxBytes) {
      throw new BbmcpError('LIMIT_EXCEEDED', `Model file is too large (${text.length} bytes, max ${lim.maxBytes}).`);
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.startsWith('<lz>')) {
      throw new BbmcpError('UNSUPPORTED', 'Compressed (<lz>) Blockbench projects are not supported.', {
        hint: 'Re-save the project in Blockbench with "Minify .bbmodel"/compression disabled.',
      });
    }
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw new BbmcpError('PARSE_ERROR', `Not valid JSON: ${(e as Error).message}`);
    }
  } else {
    // Deep copy (plain JSON semantics, faster than structuredClone for large models).
    raw = input === undefined ? undefined : JSON.parse(JSON.stringify(input));
  }

  checkDepth(raw, lim.maxDepth);

  if (!isObject(raw) || !isObject(raw.meta)) {
    throw new BbmcpError('PARSE_ERROR', 'Not a Blockbench project: missing "meta" object.');
  }
  const model = raw as Record<string, unknown>;
  const meta = model.meta as Record<string, unknown>;
  const warnings: string[] = [];

  if (typeof meta.format_version !== 'string') {
    // Blockbench: `if (!model.meta.format_version) model.meta.format_version = model.meta.format;`
    meta.format_version = typeof meta.format === 'string' ? meta.format : '4.0';
    warnings.push('meta.format_version was missing.');
  }
  if (typeof meta.model_format !== 'string') {
    meta.model_format = meta.bone_rig ? 'bedrock_old' : 'java_block';
    warnings.push(`meta.model_format was missing; assumed "${meta.model_format}".`);
  }

  // Legacy: very old files used "cubes".
  if (!Array.isArray(model.elements) && Array.isArray(model.cubes)) {
    model.elements = model.cubes;
    delete model.cubes;
  }
  if (!Array.isArray(model.elements)) model.elements = [];
  if (!Array.isArray(model.textures)) model.textures = [];
  if (!isObject(model.resolution)) {
    model.resolution = { width: 16, height: 16 };
  }

  const elements = model.elements as BbElement[];
  const textures = model.textures as BbTexture[];
  if (textures.length > lim.maxTextures) {
    throw new BbmcpError('LIMIT_EXCEEDED', `Too many textures (${textures.length}, max ${lim.maxTextures}).`);
  }

  const elementUuids = new Set<string>();
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!isObject(el)) throw new BbmcpError('PARSE_ERROR', `elements[${i}] is not an object.`);
    if (typeof el.uuid !== 'string' || !el.uuid || elementUuids.has(el.uuid)) {
      el.uuid = newUuid();
      warnings.push(`elements[${i}] had a missing or duplicate uuid; generated one.`);
    }
    if (typeof el.name !== 'string') el.name = el.type === 'mesh' ? 'mesh' : 'cube';
    elementUuids.add(el.uuid);
  }
  for (let i = 0; i < textures.length; i++) {
    const t = textures[i];
    if (!isObject(t)) throw new BbmcpError('PARSE_ERROR', `textures[${i}] is not an object.`);
    if (typeof t.uuid !== 'string' || !t.uuid) {
      t.uuid = newUuid();
      warnings.push(`textures[${i}] had no uuid; generated one.`);
    }
    if (typeof t.name !== 'string') t.name = `texture_${i}`;
  }

  let sourceLayout: GroupLayout;
  let groups: BbGroup[];
  if (Array.isArray(model.groups)) {
    sourceLayout = 'groups_array';
    groups = model.groups as BbGroup[];
  } else {
    sourceLayout = 'inline_outliner';
    groups = [];
    // Insert `groups` right before `outliner` to mimic Blockbench's key order.
    insertKeyBefore(model, 'groups', groups, 'outliner');
  }

  const groupByUuid = new Map<string, BbGroup>();
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!isObject(g)) throw new BbmcpError('PARSE_ERROR', `groups[${i}] is not an object.`);
    if (typeof g.uuid !== 'string' || !g.uuid || groupByUuid.has(g.uuid) || elementUuids.has(g.uuid)) {
      g.uuid = newUuid();
      warnings.push(`groups[${i}] had a missing or duplicate uuid; generated one.`);
    }
    normalizeGroup(g);
    groupByUuid.set(g.uuid, g);
  }

  // Normalize the outliner.
  const rawOutliner = Array.isArray(model.outliner) ? (model.outliner as unknown[]) : [];
  const placed = new Set<string>();
  const outliner = normalizeOutlinerList(rawOutliner, {
    elements,
    elementUuids,
    groupByUuid,
    groups,
    placed,
    warnings,
    legacy: sourceLayout === 'inline_outliner',
  });

  // Anything not placed goes to root, elements first then groups (Blockbench appends unhandled nodes).
  for (const el of elements) {
    if (!placed.has(el.uuid)) {
      outliner.push(el.uuid);
      placed.add(el.uuid);
      if (rawOutliner.length) warnings.push(`Element "${el.name}" was missing from the outliner; added at root.`);
    }
  }
  for (const g of groups) {
    if (!placed.has(g.uuid)) {
      outliner.push({ uuid: g.uuid, isOpen: g.isOpen === true, children: [] });
      placed.add(g.uuid);
      warnings.push(`Group "${g.name}" was missing from the outliner; added at root.`);
    }
  }
  if ('outliner' in model) model.outliner = outliner;
  else insertKeyBefore(model, 'outliner', outliner, 'textures');

  if (elements.length + groups.length > lim.maxNodes) {
    throw new BbmcpError(
      'LIMIT_EXCEEDED',
      `Too many nodes (${elements.length + groups.length}, max ${lim.maxNodes}).`,
    );
  }

  return { model: model as BbModel, sourceLayout, warnings };
}

interface OutlinerCtx {
  elements: BbElement[];
  elementUuids: Set<string>;
  groupByUuid: Map<string, BbGroup>;
  groups: BbGroup[];
  placed: Set<string>;
  warnings: string[];
  legacy: boolean;
}

const LEGACY_OUTLINER_ONLY_KEYS = new Set(['uuid', 'isOpen', 'children', 'content']);

function normalizeOutlinerList(list: unknown[], ctx: OutlinerCtx): BbOutlinerEntry[] {
  const out: BbOutlinerEntry[] = [];
  for (const item of list) {
    if (typeof item === 'string' || typeof item === 'number') {
      // Very old files stored element indices.
      const uuid = typeof item === 'number' ? ctx.elements[item]?.uuid : item;
      if (uuid && ctx.elementUuids.has(uuid) && !ctx.placed.has(uuid)) {
        out.push(uuid);
        ctx.placed.add(uuid);
      } else if (uuid && ctx.groupByUuid.has(uuid) && !ctx.placed.has(uuid)) {
        // A group referenced by bare uuid: give it an (empty) node.
        out.push({ uuid, isOpen: false, children: [] });
        ctx.placed.add(uuid);
      } else {
        ctx.warnings.push(`Dropped dangling outliner reference ${JSON.stringify(item)}.`);
      }
      continue;
    }
    if (!isObject(item)) {
      ctx.warnings.push('Dropped a non-object outliner entry.');
      continue;
    }
    const entry = item as Record<string, unknown>;
    let uuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : undefined;
    const isLegacyGroup = entry.name !== undefined && !(uuid && ctx.elementUuids.has(uuid));

    if (isLegacyGroup) {
      // Legacy inline group data (format < 5.0). Lift it into `groups` (also applies to stray
      // inline data in 5.0 files, matching Blockbench's "Legacy group support" branch).
      if (!uuid || ctx.placed.has(uuid) || ctx.elementUuids.has(uuid)) uuid = newUuid();
      let group = ctx.groupByUuid.get(uuid);
      if (!group) {
        group = { uuid } as BbGroup;
        for (const [k, v] of Object.entries(entry)) {
          if (k === 'children' || k === 'content') continue;
          (group as Record<string, unknown>)[k] = v;
        }
        group.uuid = uuid;
        normalizeGroup(group);
        ctx.groups.push(group);
        ctx.groupByUuid.set(uuid, group);
      } else {
        for (const [k, v] of Object.entries(entry)) {
          if (k === 'children' || k === 'content' || k === 'uuid') continue;
          (group as Record<string, unknown>)[k] = v;
        }
        normalizeGroup(group);
      }
    } else if (!uuid || ctx.placed.has(uuid) || (!ctx.groupByUuid.has(uuid) && !ctx.elementUuids.has(uuid))) {
      ctx.warnings.push(`Dropped outliner node with unknown uuid ${JSON.stringify(entry.uuid)}.`);
      // Still place its children so they are not lost.
      const kids = Array.isArray(entry.children) ? entry.children : Array.isArray(entry.content) ? entry.content : [];
      out.push(...normalizeOutlinerList(kids as unknown[], ctx));
      continue;
    }

    ctx.placed.add(uuid);
    const node: BbOutlinerNode = { uuid, children: [] };
    if (isLegacyGroup) {
      node.isOpen = entry.isOpen === true;
    } else {
      for (const [k, v] of Object.entries(entry)) {
        if (k === 'uuid' || k === 'children' || k === 'content') continue;
        node[k] = v;
      }
    }
    const kids = Array.isArray(entry.children) ? entry.children : Array.isArray(entry.content) ? entry.content : [];
    node.children = normalizeOutlinerList(kids as unknown[], ctx);
    // Keep key order uuid, isOpen, children (Blockbench's Outliner.toJSON order), extras after.
    out.push(reorder(node));
  }
  return out;
}

function reorder(node: BbOutlinerNode): BbOutlinerNode {
  const out: BbOutlinerNode = { uuid: node.uuid } as BbOutlinerNode;
  if ('isOpen' in node) out.isOpen = node.isOpen;
  out.children = node.children;
  for (const [k, v] of Object.entries(node)) {
    if (k === 'uuid' || k === 'isOpen' || k === 'children') continue;
    out[k] = v;
  }
  return out;
}

function normalizeGroup(g: BbGroup): void {
  if (typeof g.name !== 'string') g.name = 'group';
  if (!isVec3(g.origin)) g.origin = [0, 0, 0];
  // In 5.0 files group.children is always [] (the tree lives in the outliner). Legacy lifted
  // groups get the same shape so files written by us look like Blockbench's.
  if (!Array.isArray(g.children)) g.children = [];
}

function isVec3(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function insertKeyBefore(obj: Record<string, unknown>, key: string, value: unknown, before: string): void {
  if (!(before in obj)) {
    obj[key] = value;
    return;
  }
  const entries = Object.entries(obj);
  for (const k of Object.keys(obj)) delete obj[k];
  for (const [k, v] of entries) {
    if (k === before) obj[key] = value;
    obj[k] = v;
  }
}

function checkDepth(root: unknown, maxDepth: number): void {
  // Iterative to avoid stack overflows on hostile input.
  const stack: Array<[unknown, number]> = [[root, 1]];
  while (stack.length) {
    const [v, d] = stack.pop()!;
    if (typeof v !== 'object' || v === null) continue;
    if (d > maxDepth) {
      throw new BbmcpError('LIMIT_EXCEEDED', `JSON is nested too deeply (max depth ${maxDepth}).`);
    }
    if (Array.isArray(v)) for (const x of v) stack.push([x, d + 1]);
    else for (const k in v as Record<string, unknown>) stack.push([(v as Record<string, unknown>)[k], d + 1]);
  }
}
