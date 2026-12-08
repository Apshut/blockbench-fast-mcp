/**
 * model_inspect formatter: summary, compact outline text, full JSON nodes; path glob filter,
 * field projection and cursor pagination. See ../ops/README.md.
 */
import type { BbCube, BbFaceTexture, BbMesh, Vec3 } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import type { ModelInspectInputT, ModelInspectOutputT } from '../contract/tools.js';
import { round4, roundVec } from '../doc/math.js';
import { base64ToBytes, bytesToBase64 } from '../image/dataurl.js';
import type { ModelDoc, NodeInfo } from '../doc/model-doc.js';
import { summarizeAnimations } from '../convert/index.js';
import { animationInfos } from '../animate/index.js';

/** The model_inspect input fields used by {@link inspectModel} (zod defaults applied by the server). */
export type InspectRequest = Pick<ModelInspectInputT, 'detail' | 'path' | 'fields' | 'limit' | 'cursor'>;

/** Animations listed by model_inspect (a model with more lists the first ones). */
const MAX_LISTED_ANIMATIONS = 100;

/** Default page size when the request has none (matches the contract default). */
const DEFAULT_LIMIT = 300;

/**
 * Character budget of one page (outline text, or the JSON of the nodes for detail "full"): a
 * page stops early, with next_cursor, once it reaches this size, so a result stays well under
 * ~25k tokens whatever "limit" says (agent-UX F6). At least one node is always returned.
 */
export const PAGE_CHAR_BUDGET = 60_000;

/** Names are echoed in outlines: long ones (e.g. from a hostile file) are shortened (SEC-8). */
export const MAX_SHOWN_NAME = 80;

/** `name` cut to {@link MAX_SHOWN_NAME} characters with "..." (display only; addressing is unaffected). */
export function shownName(name: string): string {
  return name.length > MAX_SHOWN_NAME ? `${name.slice(0, MAX_SHOWN_NAME - 3)}...` : name;
}

/** Number without trailing zeros, rounded to 1e-4. */
const num = (n: number): string => String(round4(n));
const vec = (v: readonly number[]): string => v.map(num).join(',');
const isZero = (v: Vec3 | undefined): boolean => !v || (v[0] === 0 && v[1] === 0 && v[2] === 0);

/** Texture index → display name (".png" stripped). */
function textureNames(doc: ModelDoc): string[] {
  return doc.model.textures.map((t) => shownName(t.name.replace(/\.png$/i, '')));
}

function texToken(names: readonly string[], faces: Iterable<{ texture?: BbFaceTexture } | undefined>): string {
  const used = new Set<string>();
  for (const f of faces) {
    if (f && typeof f.texture === 'number') used.add(names[f.texture] ?? `#${f.texture}`);
  }
  return used.size ? `t:${[...used].join(',')}` : 't-';
}

/** One outline line (without indentation) for a node. */
function outlineLine(n: NodeInfo, texNames: readonly string[]): string {
  const head = `${shownName(n.name)}${n.kind === 'group' ? '/' : ''} #${n.id}`;
  const d = n.data;
  const origin = (d.origin as Vec3 | undefined) ?? [0, 0, 0];
  const rot = d.rotation as Vec3 | undefined;
  const r = isZero(rot) ? '' : ` r${vec(rot!)}`;
  if (n.kind === 'group') return `${head} @${vec(origin)}${r}`;
  if (n.kind === 'cube') {
    const c = d as BbCube;
    const center = [0, 1, 2].map((k) => (c.from[k]! + c.to[k]!) / 2);
    const centered = center.every((v, k) => round4(v) === round4(origin[k]!));
    return `${head} ${vec(c.from)}→${vec(c.to)}${r}${centered ? '' : ` @${vec(origin)}`} ${texToken(texNames, Object.values(c.faces ?? {}))}`;
  }
  if (n.kind === 'mesh') {
    const m = d as BbMesh;
    const faces = Object.values(m.faces ?? {});
    return `${head} mesh v${Object.keys(m.vertices ?? {}).length} f${faces.length} @${vec(origin)}${r} ${texToken(texNames, faces)}`;
  }
  return `${head} ${n.type} @${vec(origin)}${r}`;
}

function outlineText(doc: ModelDoc, nodes: readonly NodeInfo[], baseDepth: number): string {
  const names = textureNames(doc);
  return nodes.map((n) => '  '.repeat(Math.max(0, n.depth - baseDepth)) + outlineLine(n, names)).join('\n');
}

/**
 * Outline text for the given node uuids (default: all, pre-order), same line format as
 * {@link inspectModel}; indentation is relative to the shallowest listed node.
 */
export function formatOutline(doc: ModelDoc, uuids?: readonly string[]): string {
  const nodes = uuids ? uuids.map((u) => doc.getNode(u)) : doc.nodes();
  if (!nodes.length) return '';
  return outlineText(doc, nodes, Math.min(...nodes.map((n) => n.depth)));
}

// ------------------------------------------------------------------ cursors

interface CursorState {
  r: string;
  o: number;
  p: string;
}

function encodeCursor(s: CursorState): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(s)));
}

function decodeCursor(cursor: string, revision: string, path: string): number {
  let s: Partial<CursorState>;
  try {
    s = JSON.parse(new TextDecoder().decode(base64ToBytes(cursor))) as Partial<CursorState>;
  } catch {
    s = {};
  }
  if (typeof s.r !== 'string' || typeof s.o !== 'number' || !Number.isInteger(s.o) || s.o < 0 || typeof s.p !== 'string') {
    throw new BbmcpError('INVALID_ARGUMENT', 'Invalid cursor.', { hint: 'Pass next_cursor from the previous page unchanged, or restart without cursor.' });
  }
  if (s.r !== revision) {
    throw new BbmcpError('INVALID_ARGUMENT', `The cursor belongs to revision ${s.r}; the model is now at ${revision}.`, {
      hint: 'The model changed since the previous page: restart without cursor.',
    });
  }
  if (s.p !== path) {
    throw new BbmcpError('INVALID_ARGUMENT', 'The cursor was made for another "path" filter.', {
      hint: 'Keep the same path when paging, or restart without cursor.',
    });
  }
  return s.o;
}

// ------------------------------------------------------------------ inspect

/** Stored fields of a node for detail=full: all but uuid/children, or `fields` (+ name). */
function projectData(n: NodeInfo, fields: readonly string[] | undefined): Record<string, unknown> {
  const src = n.data as Record<string, unknown>;
  const keys = fields ? ['name', ...fields.filter((f) => f !== 'name')] : Object.keys(src).filter((k) => k !== 'uuid' && k !== 'children');
  const out: Record<string, unknown> = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
}

/**
 * Builds the model_inspect structuredContent (without file/project).
 *
 * - Always: revision, name, format, box_uv, resolution, counts, bounds (whole model, rounded 1e-4,
 *   null if empty), textures (id, name, width, height, uv_width, uv_height).
 * - detail "outline" (default): `outline` = one line per node in pre-order, indented 2 spaces per
 *   depth below the shallowest listed node:
 *     cubes  `leg #a1b2c3d4 0,0,0→4,12,4 r0,0,22.5 @2,12,2 t:stone` (r omitted when zero, @ omitted
 *            when the origin is the box center, t lists distinct face textures without ".png",
 *            "t-" when none);
 *     groups `body/ #… @0,24,0 r…` (trailing "/" marks groups);
 *     meshes `name #id mesh v8 f6 @origin [r…] t…`; other types `name #id locator @origin [r…]`.
 *   Numbers are rounded to 1e-4 and printed without trailing zeros. `nodes` is omitted.
 * - detail "full": `nodes` = {id, path, type, parent id, data} with `data` = the stored object
 *   (without uuid/children) or only `fields` (name always kept); `outline` omitted, except for the
 *   notice of a `path` that matches nothing (below).
 * - detail "summary": neither outline nor nodes.
 * - detail "animations": neither outline nor nodes; every animation (at most 100) with `tracks`,
 *   one line per bone channel (animate/tracks.ts), within the page character budget.
 * - `path` filters nodes with doc.matchPath (ancestors of matches are NOT added); when it matches
 *   nothing, `outline` (detail outline or full) is a one-line notice naming the top-level nodes
 *   and, if it finds nodes, the same glob at any depth. Pagination:
 *   `limit` nodes per page in pre-order (default 300); `cursor` is an opaque string encoding the
 *   offset, the revision and the path filter; a cursor from another revision or filter →
 *   INVALID_ARGUMENT (hint: restart without cursor).
 *
 * @throws BbmcpError INVALID_ARGUMENT (bad cursor)
 */
export function inspectModel(doc: ModelDoc, req: InspectRequest): Omit<ModelInspectOutputT, 'file' | 'project'> {
  const revision = doc.revision();
  const res = doc.resolution;
  const b = doc.bounds();
  const out: Omit<ModelInspectOutputT, 'file' | 'project'> = {
    revision,
    name: doc.name,
    format: doc.format,
    box_uv: doc.boxUv,
    resolution: { width: res.width, height: res.height },
    counts: doc.counts(),
    bounds: b
      ? (() => {
          const min = roundVec(b.min), max = roundVec(b.max);
          return { min, max, size: roundVec([max[0] - min[0], max[1] - min[1], max[2] - min[2]]) };
        })()
      : null,
    textures: doc.textures().map((t) => ({ id: t.id, name: t.name, width: t.width, height: t.height, uv_width: t.uvWidth, uv_height: t.uvHeight })),
  };
  const detail = req.detail ?? 'outline';
  if (detail === 'animations') {
    // Every animation with its tracks; the node outline is left out (it has its own detail).
    const list: NonNullable<typeof out.animations> = [];
    let size = 0;
    for (const info of animationInfos(doc, true, MAX_LISTED_ANIMATIONS)) {
      size += (info.tracks?.length ?? 0) + 1;
      if (list.length && size > PAGE_CHAR_BUDGET) {
        info.tracks = '(not listed: the page is full; animation_edit results show the tracks of what they edit)';
      }
      list.push(info);
    }
    if (list.length) out.animations = list;
    return out;
  }
  const animations = summarizeAnimations(doc);
  if (animations.length) out.animations = animations.slice(0, MAX_LISTED_ANIMATIONS);
  if (detail === 'summary') return out;

  const path = req.path?.trim() ?? '';
  const offset = req.cursor ? decodeCursor(req.cursor, revision, path) : 0;
  const limit = req.limit ?? DEFAULT_LIMIT;
  let matched: NodeInfo[];
  if (path && path !== '**') {
    matched = doc.matchPath(path).map((u) => doc.getNode(u));
  } else {
    matched = doc.nodes();
  }
  const page = matched.slice(offset, offset + limit);
  let taken = page.length;
  if (detail === 'full') {
    const nodes: NonNullable<typeof out.nodes> = [];
    let size = 0;
    for (const n of page) {
      const node = { id: n.id, path: n.path, type: n.type, parent: n.parent ? doc.shortId(n.parent) : null, data: projectData(n, req.fields) };
      size += JSON.stringify(node).length + 1;
      if (nodes.length && size > PAGE_CHAR_BUDGET) break;
      nodes.push(node);
    }
    taken = nodes.length;
    out.nodes = nodes;
  } else {
    const base = matched.length ? Math.min(...matched.map((n) => n.depth)) : 0;
    const names = textureNames(doc);
    const lines: string[] = [];
    let size = 0;
    for (const n of page) {
      const line = '  '.repeat(Math.max(0, n.depth - base)) + outlineLine(n, names);
      size += line.length + 1;
      if (lines.length && size > PAGE_CHAR_BUDGET) break;
      lines.push(line);
    }
    taken = lines.length;
    out.outline = lines.join('\n');
  }
  // An empty page used to come back with no word of why: say so in the outline (the text result),
  // with the top-level names, since paths are anchored there (D-PATHS).
  if (path && !matched.length) out.outline = noMatchNotice(doc, path);
  if (offset + taken < matched.length) out.next_cursor = encodeCursor({ r: revision, o: offset + taken, p: path });
  return out;
}

/**
 * Text for a `path` glob that matched no node: the top-level nodes (paths start there, e.g.
 * "root/..." on Bedrock entities) and, when it finds nodes, the same glob at any depth.
 */
function noMatchNotice(doc: ModelDoc, path: string): string {
  const tops = doc.model.outliner.map((e) => doc.pathOf(typeof e === 'string' ? e : e.uuid));
  const shown = tops.slice(0, 5).map((p) => `"${shownName(p)}"`).join(', ') + (tops.length > 5 ? ', ...' : '');
  const anyDepth = `**/${path.replace(/^\/+/, '')}`;
  const deeper = path.startsWith('**') ? 0 : doc.matchPath(anyDepth).length;
  return (
    `No node matches path "${shownName(path)}". Paths start at a top-level node` +
    (tops.length ? ` (${shown})` : ' (the model is empty)') +
    (deeper ? `; "${shownName(anyDepth)}" matches ${deeper} node(s).` : '.')
  );
}

/**
 * Text of the animations of a model_inspect result with detail "animations": per animation a
 * header line, then its tracks indented by two spaces.
 */
export function animationTracksText(list: ModelInspectOutputT['animations']): string {
  if (!list?.length) return 'No animations.';
  return list
    .map((a) => {
      const head = `${shownName(a.name)} (${a.loop}, ${a.length} s, ${a.keyframes} keyframes, ${a.bones} bones)`;
      const tracks = a.tracks ? a.tracks.split('\n').map((l) => `  ${l}`) : [];
      return [head, ...tracks].join('\n');
    })
    .join('\n');
}

/**
 * One text line for the animations of a model_inspect result: "Animations (2): walk (loop,
 * 1.5 s, 24 keyframes, 6 bones), ..." (first 20), or '' when there are none.
 */
export function animationLine(list: ModelInspectOutputT['animations']): string {
  if (!list?.length) return '';
  const shown = list.slice(0, 20).map((a) => `${shownName(a.name)} (${a.loop}, ${a.length} s, ${a.keyframes} keyframes, ${a.bones} bones)`);
  return `Animations (${list.length}): ${shown.join(', ')}${list.length > 20 ? ', ...' : ''}`;
}
