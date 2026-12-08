/**
 * Applies a structural `DocDiff` (core ops/diffDocs) to the live Blockbench project inside ONE
 * undo edit, so one Ctrl+Z reverts a whole agent batch (docs/DECISIONS.md D-DESKTOP-ADAPTER).
 *
 * Every diff kind is patched in place with the same Blockbench calls its undo system uses to
 * restore a save (js/undo.js `UndoSystem.save.load`): `new Group(data, uuid).init()`,
 * `OutlinerElement.fromSave(data, true)`, `node.extend(data)` after resetting faces,
 * `node.remove()`, `Outliner.loadJSON(outliner)`, `new Texture(data, uuid).add(false)`,
 * `texture.fromDataURL`, `texture.remove(true)`. Those calls are type-agnostic (cubes, meshes,
 * locators... all go through `fromSave`/`extend`), so no codec-rebuild fallback is needed. The only
 * change kind not patched is an unknown top-level project key; it is reported as a warning.
 * If anything throws, the nodes and textures created so far are removed and the edit is cancelled
 * with `Undo.cancelEdit(true)` (project restored).
 */
import { BbmcpError, type BbTexture, type DocDiff, type ModelDoc } from '@bbmcp/core';
import type { BlockbenchGlobals, LiveNode, LiveTexture, UndoAspects, UndoEntryLike } from './bb.js';

export interface PatchRequest {
  /** Document compiled from the live project before the change. */
  before: ModelDoc;
  /** Target document (op engine result). */
  after: ModelDoc;
  diff: DocDiff;
  /** Undo history label, e.g. "MCP: model_edit (3 ops)". */
  label: string;
}

export interface PatchResult {
  /** The undo entry created (undefined if Blockbench returned none). */
  entry: UndoEntryLike | undefined;
  /** Changes that could not be applied to the live project (shown to the agent as warnings). */
  warnings: string[];
}

/**
 * Values to apply when a key disappears from an element's or group's saved data. Blockbench's
 * `getSaveCopy` omits these keys when they hold the default (js/outliner/types/cube.js), and
 * `extend` ignores absent keys, so they must be reset explicitly.
 */
const OMITTED_DEFAULTS: Record<string, unknown> = {
  rotation: [0, 0, 0],
  inflate: 0,
  stretch: [1, 1, 1],
  uv_offset: [0, 0],
  visibility: true,
  export: true,
  shade: true,
  mirror_uv: false,
  locked: false,
};

/** Project keys the adapter knows how to patch. */
const PATCHABLE_PROJECT_KEYS = new Set(['resolution', 'meta', 'name']);

/** True when the diff changes nothing. */
export function isEmptyDiff(diff: DocDiff): boolean {
  return (
    diff.added.length === 0 &&
    diff.removed.length === 0 &&
    diff.updated.length === 0 &&
    diff.moved.length === 0 &&
    diff.textures.added.length === 0 &&
    diff.textures.removed.length === 0 &&
    diff.textures.updated.length === 0 &&
    Object.keys(diff.project).length === 0
  );
}

/**
 * Patches the live project from `before` to `after` in one undo step.
 * @throws BbmcpError IO_ERROR when a Blockbench call fails (the edit is cancelled first).
 */
export function applyDiffToLive(bb: BlockbenchGlobals, req: PatchRequest): PatchResult {
  const { before, after, diff } = req;
  const warnings: string[] = [];
  const uuids = bb.OutlinerNode.uuids;

  // Everything removed, including descendants the diff may list only through their root.
  const removed = new Set<string>();
  for (const u of diff.removed) {
    removed.add(u);
    if (before.has(u)) for (const d of before.descendants(u)) if (!after.has(d)) removed.add(d);
  }
  const updatedUuids = diff.updated.map((u) => u.uuid);
  const textureOrderChanged =
    diff.textures.added.length > 0 ||
    diff.textures.removed.length > 0 ||
    before.textures().map((t) => t.uuid).join() !== after.textures().map((t) => t.uuid).join();
  const bitmapChanged =
    diff.textures.added.length > 0 || diff.textures.removed.length > 0 || diff.textures.updated.some((t) => 'source' in t.changes);
  const uvModeChanged = 'resolution' in diff.project || ('meta' in diff.project && boxUvChanged(before, after));

  // ------------------------------------------------------------------ undo: state before
  const liveBefore = partition(bb, [...updatedUuids, ...removed]);
  const texturesBefore = [...diff.textures.updated.map((t) => t.uuid), ...diff.textures.removed]
    .map((u) => findTexture(bb, u))
    .filter((t): t is LiveTexture => t !== undefined);
  const aspects = (elements: LiveNode[], groups: LiveNode[], textures: LiveTexture[]): UndoAspects => ({
    elements,
    groups,
    outliner: true,
    textures,
    ...(textureOrderChanged ? { texture_order: true } : {}),
    ...(bitmapChanged ? { bitmap: true } : {}),
    ...(uvModeChanged ? { uv_mode: true } : {}),
  });
  bb.Undo.initEdit(aspects(liveBefore.elements, liveBefore.groups, texturesBefore));

  try {
    // Textures first: element faces reference them by uuid.
    patchTextures(bb, diff, after);
    patchProject(bb, diff, after, warnings);

    // New nodes (pre-order; parents before children). Placement is set by loadJSON below.
    for (const a of diff.added) {
      const data = a.kind === 'group' ? groupData(a.data as unknown as Record<string, unknown>) : elementData(a.data as unknown as Record<string, unknown>, after);
      if (a.kind === 'group') new bb.Group(data, a.uuid).init();
      else bb.OutlinerElement.fromSave({ ...data, uuid: a.uuid }, true);
    }

    // Changed nodes: re-apply the full saved data, like undo does.
    for (const u of diff.updated) {
      const node = uuids[u.uuid];
      const info = after.node(u.uuid);
      if (!node || !info) continue;
      const full = info.kind === 'group' ? groupData(info.data as unknown as Record<string, unknown>) : elementData(info.data as unknown as Record<string, unknown>, after);
      for (const [key, value] of Object.entries(u.changes)) {
        if (value !== undefined) continue;
        const prop = node.constructor.properties?.[key];
        if (prop) prop.reset(node);
        else if (key in OMITTED_DEFAULTS) full[key] = structuredCloneJson(OMITTED_DEFAULTS[key]);
        else warnings.push(`Could not clear "${key}" on ${info.path}.`);
      }
      if (node.faces && 'faces' in u.changes) for (const f of Object.values(node.faces)) f.reset();
      node.extend(full);
    }

    // Hierarchy and order: one authoritative pass from the target outliner.
    if (diff.added.length || diff.moved.length || removed.size) {
      bb.Outliner.loadJSON(withLiveFolding(after.model.outliner, uuids));
    }

    // Removals last: removed groups lose their (stale) children first so that only nodes that
    // are really gone are removed.
    for (const u of removed) {
      const node = uuids[u];
      if (!node) continue;
      if (node.children) node.children.splice(0, node.children.length);
      node.remove(false);
    }

    bb.Canvas.updateAll();
  } catch (e) {
    removeCreated(bb, diff);
    bb.Undo.cancelEdit(true);
    throw new BbmcpError('IO_ERROR', `Blockbench rejected the change: ${e instanceof Error ? e.message : String(e)}`, {
      hint: 'Nothing was changed. Retry; if it persists, report the ops that triggered it.',
    });
  }

  const liveAfter = partition(bb, [...updatedUuids, ...diff.added.map((a) => a.uuid)]);
  const texturesAfter = [...diff.textures.updated.map((t) => t.uuid), ...diff.textures.added.map((t) => t.data.uuid)]
    .map((u) => findTexture(bb, u))
    .filter((t): t is LiveTexture => t !== undefined);
  const entry = bb.Undo.finishEdit(req.label, aspects(liveAfter.elements, liveAfter.groups, texturesAfter));
  return { entry, warnings };
}

/**
 * Removes the nodes and textures a failed patch had already created. `Undo.cancelEdit` only
 * restores the initEdit save (updated and removed nodes, listed textures): new ones are in no save,
 * so they would stay (its `Outliner.loadJSON` even re-adds them at the root) and the retry the
 * agent is told to make would duplicate them. Done like js/undo.js `save.load` removes nodes missing
 * from the restored save: children emptied first (they can be existing nodes that loadJSON moved in;
 * the cancel puts those back), then `remove(false)` (no undo step, as for removed nodes below);
 * textures with `remove(true)` (no undo step).
 */
function removeCreated(bb: BlockbenchGlobals, diff: DocDiff): void {
  const uuids = bb.OutlinerNode.uuids;
  for (const { uuid } of [...diff.added].reverse()) {
    try {
      const node = uuids[uuid];
      if (!node) continue;
      if (node.children) node.children.splice(0, node.children.length);
      node.remove(false);
    } catch {
      // keep cancelling
    }
  }
  for (const { data } of diff.textures.added) {
    try {
      findTexture(bb, data.uuid)?.remove(true);
    } catch {
      // keep cancelling
    }
  }
}

function patchTextures(bb: BlockbenchGlobals, diff: DocDiff, after: ModelDoc): void {
  for (const u of diff.textures.removed) findTexture(bb, u)?.remove(true);
  for (const { data } of diff.textures.added) {
    const { source, ...rest } = data as BbTexture & { source?: unknown };
    const tex = new bb.Texture(rest as Record<string, unknown>, data.uuid);
    tex.add(false);
    if (typeof source === 'string' && source.startsWith('data:')) tex.fromDataURL(source);
  }
  for (const { uuid, changes } of diff.textures.updated) {
    const tex = findTexture(bb, uuid);
    if (!tex) continue;
    const { source, ...rest } = changes;
    const defined = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    if (Object.keys(defined).length) tex.extend(defined);
    if (typeof source === 'string' && source.startsWith('data:')) tex.fromDataURL(source);
  }
  // Order of Texture.all = order of model.textures (face texture indices depend on it).
  const order = after.textures().map((t) => t.uuid);
  bb.Texture.all.sort((a, b) => order.indexOf(a.uuid) - order.indexOf(b.uuid));
}

function patchProject(bb: BlockbenchGlobals, diff: DocDiff, after: ModelDoc, warnings: string[]): void {
  const project = bb.Project;
  if (!project) return;
  if ('resolution' in diff.project) {
    project.texture_width = after.resolution.width;
    project.texture_height = after.resolution.height;
  }
  if ('meta' in diff.project) project.box_uv = after.boxUv;
  if ('name' in diff.project) project.name = after.name;
  for (const key of Object.keys(diff.project)) {
    if (!PATCHABLE_PROJECT_KEYS.has(key)) warnings.push(`Project field "${key}" changed but was not applied in Blockbench.`);
  }
}

function boxUvChanged(before: ModelDoc, after: ModelDoc): boolean {
  return before.boxUv !== after.boxUv;
}

/** Splits live nodes into elements and groups (the two undo aspects), skipping unknown uuids. */
function partition(bb: BlockbenchGlobals, list: Iterable<string>): { elements: LiveNode[]; groups: LiveNode[] } {
  const elements: LiveNode[] = [];
  const groups: LiveNode[] = [];
  const seen = new Set<string>();
  for (const u of list) {
    if (seen.has(u)) continue;
    seen.add(u);
    const node = bb.OutlinerNode.uuids[u];
    if (!node) continue;
    (node.type === 'group' ? groups : elements).push(node);
  }
  return { elements, groups };
}

function findTexture(bb: BlockbenchGlobals, uuid: string): LiveTexture | undefined {
  return bb.Texture.all.find((t) => t.uuid === uuid);
}

/** Saved group data without the `children` placeholder (hierarchy comes from the outliner). */
function groupData(data: Record<string, unknown>): Record<string, unknown> {
  const { children: _children, ...rest } = structuredCloneJson(data);
  return rest;
}

/**
 * Saved element data with face texture INDICES (bbmodel file convention) turned into texture
 * UUIDS (Blockbench's live convention, see js/formats/bbmodel.js `parse`). Absent texture = false
 * (no texture), null stays null (explicitly none).
 */
/**
 * Copy of the target outliner JSON whose `isOpen` values are the LIVE folding state of each group.
 * The compiled document normalizes folding (host.ts `withoutSelectionState`, so folding never changes
 * the revision), and Blockbench's `Outliner.loadJSON` applies `isOpen = !!item.isOpen` to every node;
 * without this, every edit would collapse the user's outliner. New groups stay closed (Blockbench's default).
 */
export function withLiveFolding(outliner: unknown, uuids: Readonly<Record<string, LiveNode | undefined>>): unknown {
  if (!Array.isArray(outliner)) return outliner;
  return outliner.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const node = item as Record<string, unknown>;
    const live = uuids[node['uuid'] as string] as (LiveNode & { isOpen?: unknown }) | undefined;
    return { ...node, isOpen: live?.isOpen === true, children: withLiveFolding(node['children'], uuids) };
  });
}

export function elementData(data: Record<string, unknown>, doc: ModelDoc): Record<string, unknown> {
  const copy = structuredCloneJson(data);
  const faces = copy.faces as Record<string, Record<string, unknown>> | undefined;
  if (faces && typeof faces === 'object') {
    const textures = doc.model.textures;
    for (const face of Object.values(faces)) {
      const t = face.texture;
      if (typeof t === 'number') face.texture = textures[t]?.uuid ?? false;
      else if (t === undefined) face.texture = false;
    }
  }
  return copy;
}

function structuredCloneJson<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}
