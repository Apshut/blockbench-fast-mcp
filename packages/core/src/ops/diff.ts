/**
 * Structural diff between two ModelDocs (by uuid), replayable on live Blockbench objects.
 */
import type { BbElement, BbGroup, BbModel, BbOutlinerEntry, BbTexture } from '../bbmodel/types.js';
import type { ModelDoc } from '../doc/model-doc.js';

/** Structural difference between two documents, used by the desktop adapter to patch live objects. */
export interface DocDiff {
  /**
   * Nodes to create, in pre-order of `after` (parents before children): nodes present only in
   * `after`, plus nodes present in both whose `before` ancestor is removed (they are deleted with
   * that ancestor and re-created with the same uuid). `index` = final position among the parent's
   * children; `data` = the full stored object (face `texture` values index `after.model.textures`).
   */
  added: Array<{ uuid: string; kind: 'group' | 'element'; parent: string | null; index: number; data: BbGroup | BbElement }>;
  /** Roots of removed subtrees (removing a node removes its whole subtree), in `before` pre-order. */
  removed: string[];
  /** Nodes in both whose stored fields differ: only changed top-level keys (undefined = deleted key). */
  updated: Array<{ uuid: string; changes: Record<string, unknown> }>;
  /**
   * Sibling placement: for every parent (null = root) whose children cannot be reached by the
   * removals and appended additions alone, ALL its final children in order. Replaying each entry
   * as "move uuid under parent at index" in array order gives the exact final order.
   */
  moved: Array<{ uuid: string; parent: string | null; index: number }>;
  textures: {
    added: Array<{ index: number; data: BbTexture }>;
    removed: string[];
    updated: Array<{ uuid: string; changes: Record<string, unknown> }>;
  };
  /** Changed top-level project keys other than elements/groups/outliner/textures (undefined = deleted). */
  project: Record<string, unknown>;
}

interface Tree {
  parent: Map<string, string | null>;
  children: Map<string | null, string[]>;
  order: string[];
  data: Map<string, BbGroup | BbElement>;
  groups: Set<string>;
}

function readTree(model: BbModel): Tree {
  const data = new Map<string, BbGroup | BbElement>();
  const groups = new Set<string>();
  for (const g of model.groups) {
    data.set(g.uuid, g);
    groups.add(g.uuid);
  }
  for (const e of model.elements) if (!data.has(e.uuid)) data.set(e.uuid, e);
  const parent = new Map<string, string | null>();
  const children = new Map<string | null, string[]>();
  const order: string[] = [];
  const visit = (list: BbOutlinerEntry[], p: string | null) => {
    const kids: string[] = [];
    children.set(p, kids);
    for (const entry of list) {
      const u = typeof entry === 'string' ? entry : entry.uuid;
      if (!data.has(u)) continue;
      kids.push(u);
      parent.set(u, p);
      order.push(u);
      if (typeof entry !== 'string') visit(entry.children, u);
    }
  };
  visit(model.outliner, null);
  return { parent, children, order, data, groups };
}

const STRUCTURAL = new Set(['elements', 'groups', 'outliner', 'textures']);

const json = (v: unknown): string => (v === undefined ? '\u0000undefined' : JSON.stringify(v));
const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** Changed top-level keys of `b` relative to `a` (deep comparison; deleted keys → undefined). */
function keyChanges(a: Record<string, unknown>, b: Record<string, unknown>, skip?: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (skip?.has(k)) continue;
    if (json(a[k]) !== json(b[k])) out[k] = copy(b[k]);
  }
  return out;
}

/**
 * Computes the structural diff `before → after` (by uuid). Pure; O(n). Replay order: removed,
 * added, moved, updated, textures, project. Texture order is assumed stable (model ops never
 * reorder textures); face texture indices in node data refer to `after`'s texture list.
 */
export function diffDocs(before: ModelDoc, after: ModelDoc): DocDiff {
  const A = readTree(before.model), B = readTree(after.model);

  // Removed roots: absent from `after`, whose parent is kept (or root).
  const absent = new Set(A.order.filter((u) => !B.data.has(u)));
  const removed = A.order.filter((u) => absent.has(u) && !absent.has(A.parent.get(u) as string));
  // Nodes kept but deleted with a removed ancestor must be re-created.
  const recreated = new Set<string>();
  for (const u of A.order) {
    if (absent.has(u)) continue;
    const p = A.parent.get(u) ?? null;
    if (p !== null && (absent.has(p) || recreated.has(p))) recreated.add(u);
  }

  const added: DocDiff['added'] = [];
  const updated: DocDiff['updated'] = [];
  for (const u of B.order) {
    const p = B.parent.get(u) ?? null;
    if (!A.data.has(u) || recreated.has(u)) {
      added.push({
        uuid: u,
        kind: B.groups.has(u) ? 'group' : 'element',
        parent: p,
        index: B.children.get(p)!.indexOf(u),
        data: copy(B.data.get(u)!),
      });
      continue;
    }
    const changes = keyChanges(A.data.get(u)!, B.data.get(u)!);
    if (Object.keys(changes).length) updated.push({ uuid: u, changes });
  }
  const addedSet = new Set(added.map((a) => a.uuid));

  // Sibling order: a parent needs explicit placement unless its final children are exactly its
  // surviving children (same relative order) followed by appended additions.
  const moved: DocDiff['moved'] = [];
  const parents: Array<string | null> = [null, ...B.order.filter((u) => B.children.has(u))];
  for (const p of parents) {
    const final = B.children.get(p) ?? [];
    const recreatedParent = p !== null && addedSet.has(p);
    const prior = recreatedParent ? [] : (A.children.get(p) ?? []).filter((u) => !absent.has(u));
    let ok = prior.length <= final.length && prior.every((u, k) => final[k] === u);
    if (ok) ok = final.slice(prior.length).every((u) => addedSet.has(u) && (B.parent.get(u) ?? null) === p);
    if (ok) continue;
    final.forEach((u, index) => moved.push({ uuid: u, parent: p, index }));
  }

  const texA = new Map(before.model.textures.map((t) => [t.uuid, t]));
  const texB = new Set(after.model.textures.map((t) => t.uuid));
  const textures: DocDiff['textures'] = { added: [], removed: [], updated: [] };
  after.model.textures.forEach((t, index) => {
    const old = texA.get(t.uuid);
    if (!old) textures.added.push({ index, data: copy(t) });
    else {
      const changes = keyChanges(old, t);
      if (Object.keys(changes).length) textures.updated.push({ uuid: t.uuid, changes });
    }
  });
  for (const t of before.model.textures) if (!texB.has(t.uuid)) textures.removed.push(t.uuid);

  return {
    added,
    removed,
    updated,
    moved,
    textures,
    project: keyChanges(before.model, after.model, STRUCTURAL),
  };
}
