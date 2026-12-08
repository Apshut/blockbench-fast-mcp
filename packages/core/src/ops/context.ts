/**
 * Per-batch state of the op engine: the working clone, label map, bookkeeping of created /
 * touched / removed nodes, and fast accessors that avoid rebuilding ModelDoc's derived indexes.
 *
 * Why the fast paths: every structural ModelDoc mutation invalidates its derived indexes (paths,
 * short ids), and `node()`, `resolve()` or `descendants()` rebuild them (O(n)). In a 200-op batch on
 * a 2000-element model that would cost ~200 rebuilds. The context therefore keeps its own
 * uuid → data/kind map, walks children through `ModelDoc.children()` (no rebuild), and resolves
 * short ids and full uuids from a map taken once from the input document. Name paths still go
 * through `ModelDoc.resolve` (one rebuild after each structural change).
 */
import type { BbElement, BbGroup, Vec3 } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import type { ModelDoc, NodeKind } from '../doc/model-doc.js';

/** Stored object of an outliner node. */
export type NodeData = BbGroup | BbElement;

/** Formats whose grid is not centered (Blockbench `Format.centered_grid` false): pivots/planes at 8. */
export function isJavaFormat(format: string): boolean {
  return format === 'java_block';
}

/** A short-id or uuid-looking reference (`#a1b2c3d4`, `a1b2c3d4`, full uuid). */
const HEXISH = /^#?[0-9a-f-]{8,}$/i;

/** Texels in use on one texture, valid while `generation` equals the context's uvGeneration. */
export interface OccupancyGrid {
  generation: number;
  width: number;
  height: number;
  grid: Uint8Array;
}

/** Lazily rendered change line: ids are only known once the batch is done. */
export interface PendingChange {
  index: number;
  op: string;
  render: (f: IdFormatter) => string;
}

/** Turns uuids into the short ids of the final document (or a uuid prefix if the node is gone). */
export interface IdFormatter {
  id(uuid: string): string;
}

/** Mutable state of one applyOps call (never shared between calls). */
export class BatchContext {
  readonly labels: Record<string, string> = {};
  readonly created: string[] = [];
  readonly touched = new Set<string>();
  readonly removed: Array<{ uuid: string; path: string }> = [];
  readonly changes: PendingChange[] = [];
  /** Index of the op being applied (set by applyOps); used to say which op deleted a node. */
  opIndex = 0;
  /** Nodes removed by this batch → index of the op that removed them. */
  private readonly deletedBy = new Map<string, number>();
  /** Per node of a format without bone rig: the op that last changed its group rotation. */
  readonly rotationOp = new Map<string, number>();
  /** Last group rotation seen per node (JSON), to detect which op changed it. */
  readonly lastRotation = new Map<string, string | undefined>();
  private opTouched = new Set<string>();
  /**
   * Side effects the agent did not ask for explicitly (implicit texture/resolution growth when a
   * created element's faces are packed). Reported as `edit.*` warnings (agent-UX F2).
   */
  readonly notices: Array<{ rule: string; message: string }> = [];
  readonly java: boolean;
  readonly defaultMirrorPlane: number;
  private readonly createdSet = new Set<string>();
  private readonly data = new Map<string, NodeData>();
  private readonly groups = new Set<string>();
  private readonly idIndex = new Map<string, string>();
  private readonly textureCache = new Map<string, string>();
  /**
   * Bumped by every change that can free or move UV space of existing faces (delete, set_uv,
   * assign_texture, auto_uv, box UV resizes, texture growth). Copies (duplicate, mirror) reuse
   * rectangles already in use and creations extend the cache, so they do not bump it.
   */
  uvGeneration = 0;
  /** Per-batch texel occupancy grids by texture index (see uv.ts `layoutUvs`). */
  readonly uvCache = new Map<number, OccupancyGrid>();

  constructor(
    readonly work: ModelDoc,
    /** The untouched input document (read-only): id map and texture resolution. */
    readonly source: ModelDoc,
    mirrorPlane: number | undefined,
  ) {
    this.java = isJavaFormat(work.format);
    this.defaultMirrorPlane = mirrorPlane ?? (this.java ? 8 : 0);
    for (const g of work.model.groups) {
      this.data.set(g.uuid, g);
      this.groups.add(g.uuid);
    }
    for (const e of work.model.elements) this.data.set(e.uuid, e);
    for (const u of source.order()) this.idIndex.set(source.shortId(u), u);
  }

  // ---------------------------------------------------------------- node access

  has(uuid: string): boolean {
    return this.work.has(uuid);
  }

  /** Live stored object of a node. */
  dataOf(uuid: string): NodeData {
    const d = this.data.get(uuid);
    if (!d || !this.work.has(uuid)) throw new BbmcpError('NOT_FOUND', `No node with uuid ${uuid}.`);
    return d;
  }

  kindOf(uuid: string): NodeKind {
    if (this.groups.has(uuid)) return 'group';
    const t = (this.dataOf(uuid) as BbElement).type;
    if (t === undefined || t === 'cube') return 'cube';
    return t === 'mesh' ? 'mesh' : 'other';
  }

  parentOf(uuid: string): string | null {
    return this.work.ancestors(uuid)[0] ?? null;
  }

  /** The node and all its descendants, pre-order (no index rebuild). */
  subtree(uuid: string): string[] {
    const out: string[] = [];
    const visit = (u: string) => {
      out.push(u);
      if (this.groups.has(u) || (this.kindOf(u) === 'other' && this.hasChildren(u))) {
        for (const c of this.work.children(u)) visit(c);
      }
    };
    visit(uuid);
    return out;
  }

  /** Element uuids (cubes, meshes, others) in the subtrees of `uuids`, each once, outliner order per root. */
  elementsUnder(uuids: readonly string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const u of uuids) {
      for (const s of this.subtree(u)) {
        if (seen.has(s) || this.groups.has(s)) continue;
        seen.add(s);
        out.push(s);
      }
    }
    return out;
  }

  /** All element uuids of the working document. */
  allElements(): string[] {
    return this.work.model.elements.map((e) => e.uuid);
  }

  /** Index of a node among its parent's children. */
  indexInParent(uuid: string): number {
    return this.work.children(this.parentOf(uuid)).indexOf(uuid);
  }

  /** Display name of a node for change lines. */
  nameOf(uuid: string): string {
    return this.data.get(uuid)?.name ?? '?';
  }

  // ---------------------------------------------------------------- resolution

  /** Resolves a NodeRef (see ModelDoc.resolve) with fast paths for labels, ids and uuids. */
  resolve(ref: string): string {
    const a = ref.trim();
    if (a.startsWith('$')) return this.resolveLabel(a);
    if (HEXISH.test(a)) {
      const key = (a.startsWith('#') ? a.slice(1) : a).toLowerCase();
      const byId = this.idIndex.get(key);
      if (byId && this.work.has(byId)) return byId;
      if (this.work.has(a)) return a;
    }
    // The untrimmed ref: ModelDoc.resolve keeps a trailing space escaped with "\" ("head\ ").
    return this.work.resolve(ref, this.labels);
  }

  /** `$label`: a label whose node an earlier op deleted gets its own message (not "unknown"). */
  private resolveLabel(a: string): string {
    const u = this.labels[a.slice(1)];
    const by = u === undefined ? undefined : this.deletedBy.get(u);
    if (by !== undefined && !this.work.has(u!)) {
      throw new BbmcpError('NOT_FOUND', `"${a}" refers to a node deleted by op ${by}.`, {
        hint: 'A label cannot be used after its node is deleted; use it before the delete, or re-create the node and give it a new "as".',
      });
    }
    return this.work.resolve(a, this.labels);
  }

  /** Resolves one ref or a list, dropping duplicates (order kept). */
  resolveMany(refs: string | readonly string[]): string[] {
    const list = typeof refs === 'string' ? [refs] : refs;
    return [...new Set(list.map((r) => this.resolve(r)))];
  }

  /** Resolves a parent reference: undefined/null = root; must be a group. */
  resolveParent(ref: string | null | undefined): string | null {
    if (ref === undefined || ref === null) return null;
    const u = this.resolve(ref);
    if (this.kindOf(u) !== 'group') {
      throw new BbmcpError('INVALID_OP', `"${this.nameOf(u)}" is a ${this.kindOf(u)} and cannot have children.`, {
        hint: 'Use a group (bone) as parent, or null for the model root.',
      });
    }
    return u;
  }

  /**
   * Texture uuid of a TextureRef. Model ops never add, remove or rename textures, so the input
   * document answers (its indexes are already built) and results are cached per batch.
   */
  resolveTexture(ref: string): string {
    const hit = this.textureCache.get(ref);
    if (hit) return hit;
    const u = this.source.resolveTexture(ref, this.labels);
    this.textureCache.set(ref, u);
    return u;
  }

  /** Face `texture` value for a TextureRef / null / undefined (index into model.textures). */
  textureValue(ref: string | null | undefined): number | null | undefined {
    if (ref === undefined || ref === null) return ref;
    return this.work.textureIndex(this.resolveTexture(ref));
  }

  // ---------------------------------------------------------------- bookkeeping

  /** Registers a node created by this batch. */
  registerCreated(uuid: string, kind: NodeKind): void {
    this.data.set(uuid, this.findStored(uuid, kind));
    if (kind === 'group') this.groups.add(uuid);
    this.created.push(uuid);
    this.createdSet.add(uuid);
    this.touched.add(uuid);
    this.opTouched.add(uuid);
  }

  /** Nodes touched since the last call (one op's worth). */
  takeOpTouched(): string[] {
    const out = [...this.opTouched];
    this.opTouched = new Set();
    return out;
  }

  wasCreated(uuid: string): boolean {
    return this.createdSet.has(uuid);
  }

  touch(uuid: string): void {
    this.touched.add(uuid);
    this.opTouched.add(uuid);
  }

  /** Defines `$label` (no "$"). A label may be defined once per batch. */
  defineLabel(label: string, uuid: string): void {
    if (label in this.labels) {
      throw new BbmcpError('INVALID_OP', `Label "$${label}" is already defined in this batch.`, {
        hint: 'Give every "as" a distinct name (derived labels such as "$x_l", "$x_r", "$x_1" are taken too).',
      });
    }
    this.labels[label] = uuid;
  }

  /** Removes a subtree, recording its root's path (unless created in this batch). */
  removeSubtree(uuid: string): number {
    const path = this.wasCreated(uuid) ? undefined : this.work.pathOf(uuid);
    const gone = this.work.removeNode(uuid);
    for (const u of gone) {
      this.data.delete(u);
      this.groups.delete(u);
      this.touched.delete(u);
      this.deletedBy.set(u, this.opIndex);
    }
    if (path !== undefined) this.removed.push({ uuid, path });
    this.uvGeneration++;
    return gone.length;
  }

  change(index: number, op: string, render: (f: IdFormatter) => string): void {
    this.changes.push({ index, op, render });
  }

  /** True for groups and for other nodes stored with an outliner children list (e.g. armatures). */
  isContainer(uuid: string): boolean {
    if (this.groups.has(uuid)) return true;
    if (this.kindOf(uuid) !== 'other') return false;
    try {
      this.work.children(uuid);
      return true;
    } catch {
      return false;
    }
  }

  /** Non-group nodes stored with children (e.g. armatures) answer through ModelDoc.children(). */
  private hasChildren(uuid: string): boolean {
    try {
      return this.work.children(uuid).length > 0;
    } catch {
      return false;
    }
  }

  private findStored(uuid: string, kind: NodeKind): NodeData {
    const list: NodeData[] = kind === 'group' ? this.work.model.groups : this.work.model.elements;
    for (let i = list.length - 1; i >= 0; i--) if (list[i]!.uuid === uuid) return list[i]!;
    throw new BbmcpError('INTERNAL', `Created node ${uuid} not found in the model.`);
  }
}

// ------------------------------------------------------------------ small vector helpers

/** Component-wise a + b. */
export const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
/** Component-wise a - b. */
export const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
/** a * k. */
export const scale3 = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
/** True for undefined or [0, 0, 0]. */
export const isZero3 = (a: Vec3 | undefined): boolean => !a || (a[0] === 0 && a[1] === 0 && a[2] === 0);

/** Formats a vector compactly for change lines: `1,2,3`. */
export function fmtVec(v: readonly number[]): string {
  return v.map((n) => String(Math.round(n * 1e4) / 1e4)).join(',');
}
