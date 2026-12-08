import { BbmcpError, nearestNames } from '../contract/errors.js';
import { parseBbmodel, type GroupLayout, type ParseLimits } from '../bbmodel/parse.js';
import { canonicalJson, serializeBbmodel, type SerializeOptions } from '../bbmodel/serialize.js';
import {
  FACE_NAMES,
  type BbCube,
  type BbCubeFace,
  type BbElement,
  type BbFaceTexture,
  type BbGroup,
  type BbMesh,
  type BbModel,
  type BbOutlinerEntry,
  type BbOutlinerNode,
  type BbTexture,
  type Vec3,
} from '../bbmodel/types.js';
import { newUuid } from '../bbmodel/uuid.js';
import { hash48 } from './hash.js';
import {
  applyAffine,
  boxCorners,
  compose,
  emptyAABB,
  eulerToMatrix,
  expandAABB,
  identity,
  isEmptyAABB,
  rotateThenTranslate,
  rotationAround,
  type AABB,
  type Affine,
} from './math.js';

/** Node categories. `other` = any element type that is neither cube nor mesh (locator, null_object...). */
export type NodeKind = 'group' | 'cube' | 'mesh' | 'other';

/** Read-only view of one outliner node. Fresh object per call; `data` is the LIVE stored object. */
export interface NodeInfo {
  readonly uuid: string;
  /** Short id: first 8 hex chars of the uuid, longer if needed to be unique in this model. */
  readonly id: string;
  readonly kind: NodeKind;
  /** 'group' for groups, else the element `type` ('cube' when absent). */
  readonly type: string;
  readonly name: string;
  /** Parent uuid, or null at root. */
  readonly parent: string | null;
  /** Child uuids in outliner order ([] for leaves). */
  readonly children: readonly string[];
  /** Canonical name path, e.g. "body/head/left_eye" or "body/cube[2]". See {@link ModelDoc.resolve}. */
  readonly path: string;
  /** 0 at root. */
  readonly depth: number;
  /** The live stored object. Do not mutate directly; use ModelDoc mutation methods (or call `touch()`). */
  readonly data: BbGroup | BbElement;
}

export interface TextureInfo {
  readonly uuid: string;
  readonly id: string;
  /** Position in `model.textures` — the value stored in face `texture` fields. */
  readonly index: number;
  readonly name: string;
  /** Pixel size of the image (falls back to project resolution if unknown). */
  readonly width: number;
  readonly height: number;
  /**
   * UV space size used by faces that reference this texture: the texture's stored uv_width/height
   * when the format has per-texture UV size ({@link ModelDoc.perTextureUvSize}), else the project
   * resolution (a stale stored uv_width is ignored, as in Blockbench).
   */
  readonly uvWidth: number;
  readonly uvHeight: number;
  readonly data: BbTexture;
}

export interface InsertOptions {
  /** Parent node uuid (a group, or any node stored with children). null/undefined = root. */
  parent?: string | null;
  /** Position among the parent's children (clamped). Default: append. */
  index?: number;
  /** Use this uuid instead of a random one (must be unused). */
  uuid?: string;
}

export type GroupSpec = Partial<BbGroup> & { name: string };
export type CubeSpec = Partial<BbCube> & { from: Vec3; to: Vec3 };
export type MeshSpec = Partial<BbMesh> & Pick<BbMesh, 'vertices' | 'faces'>;

/** Visitor return value: `false` stops the walk, `'skip'` skips this node's children. */
export type WalkControl = void | boolean | 'skip';

/**
 * Animated offsets of one bone (group) at one moment, applied the way Blockbench's
 * `BoneAnimator.displayRotation/Position/Scale` apply them to the bone's rest transform: Euler
 * degrees ADDED to the group rotation, px added to its position, per-axis scale around its pivot.
 * `global` = Blockbench `rotation_global` (the bone ignores its ancestors' rotation).
 */
export interface BonePose {
  rotation: Vec3;
  position: Vec3;
  scale: Vec3;
  global: boolean;
}

interface Rec {
  uuid: string;
  kind: NodeKind;
  data: BbGroup | BbElement;
  parent: string | null;
  /** Outliner node for nodes stored as `{uuid, children}`; null for leaf entries (uuid strings). */
  onode: BbOutlinerNode | null;
}

interface Derived {
  order: string[];
  depth: Map<string, number>;
  seg: Map<string, string>;
  path: Map<string, string>;
  idOf: Map<string, string>;
  uuidOfId: Map<string, string>;
  byName: Map<string, string[]>;
}

const ID_MIN = 8;

/**
 * The in-memory document every module works on: a canonical bbmodel (see `parseBbmodel`) plus
 * indexes (uuid → node, short ids, name paths) that the mutation primitives keep consistent.
 *
 * Addressing rules (shared by every tool through {@link resolve}):
 * - **uuid**: the full uuid.
 * - **short id**: first 8 hex chars of the uuid (hyphens removed), lengthened one char at a time
 *   while another node or texture shares the prefix. A leading `#` forces id lookup (`#a1b2c3d4`).
 *   Ids are stable while the uuid exists, except that adding a node whose uuid shares the
 *   8-char prefix lengthens both ids (probability ~n²/2³³).
 * - **name path**: names joined with `/` from the root, e.g. `body/head/left_eye`. A `/` or `\`
 *   inside a name is escaped as `\/` or `\\`. Siblings with the SAME name are disambiguated by a
 *   1-based index among the same-named siblings in outliner order: `body/cube[1]`, `body/cube[2]`;
 *   when names collide, the bare name is AMBIGUOUS (error lists the indexed candidates).
 *   A path without `/` (e.g. `left_eye`) first matches a short id, then a node with that exact name
 *   ANYWHERE in the model if it is unique. A leading `/` anchors a single segment at the root.
 * - **label**: `$name` resolves through the `labels` map passed by the op engine (symbolic refs).
 *
 * Mutations invalidate the cached revision; structural ones (add/remove/reparent/rename) also
 * rebuild the derived indexes lazily on next read. Code that mutates `data` objects in place
 * (e.g. texture pixels) must call {@link touch}.
 */
export class ModelDoc {
  private _model: BbModel;
  private recs = new Map<string, Rec>();
  private derived: Derived | null = null;
  private _revision: string | undefined;
  private worldCache = new Map<string, Affine>();
  private boundsCache: Map<string, AABB | null> | null = null;
  /** Bone poses of a {@link posed} view (null for a normal document). */
  private pose: ReadonlyMap<string, BonePose> | null = null;
  /** Layout of the file this doc was parsed from. */
  readonly sourceLayout: GroupLayout;
  /** Non-fatal repairs made while parsing. */
  readonly parseWarnings: readonly string[];

  private constructor(model: BbModel, sourceLayout: GroupLayout, warnings: readonly string[]) {
    this._model = model;
    this.sourceLayout = sourceLayout;
    this.parseWarnings = warnings;
    this.rebuildRecs();
  }

  // ---------------------------------------------------------------- construction / IO

  /** Parses `.bbmodel` text, bytes or a JSON value (deep-copied). See `parseBbmodel` for errors. */
  static parse(input: string | Uint8Array | unknown, limits?: Partial<ParseLimits>): ModelDoc {
    const r = parseBbmodel(input, limits);
    return new ModelDoc(r.model, r.sourceLayout, r.warnings);
  }

  /** Same as {@link parse} for an in-memory model object (deep-copied, normalized). */
  static fromModel(model: BbModel | Record<string, unknown>): ModelDoc {
    return ModelDoc.parse(model);
  }

  /** The live canonical model. Treat as read-only; use mutation methods. */
  get model(): BbModel {
    return this._model;
  }

  /** `.bbmodel` text in the current Blockbench layout. */
  serialize(options?: SerializeOptions): string {
    return serializeBbmodel(this._model, options);
  }

  /** Deep copy of the model. */
  toJSON(): BbModel {
    return JSON.parse(JSON.stringify(this._model)) as BbModel;
  }

  /** Independent deep copy (for atomic apply: mutate the clone, swap on success). A posed view clones unposed. */
  clone(): ModelDoc {
    // JSON round trip: the model is plain JSON data by invariant, and this is ~3x faster than
    // structuredClone on large models (2000 elements: ~15 ms vs ~40 ms).
    const d = new ModelDoc(JSON.parse(JSON.stringify(this._model)) as BbModel, this.sourceLayout, this.parseWarnings);
    d._revision = this._revision;
    return d;
  }

  /**
   * A READ-ONLY view of this document with bones posed (group uuid → {@link BonePose}), sharing
   * the stored model (no copy, so cheap for one render frame). Geometry queries (`worldTransform`,
   * `worldPoints`, `bounds`) include the pose; everything else is the document's. Never mutate a
   * view or the document while a view is in use. Formats without a bone rig (java_block) ignore it.
   */
  posed(pose: ReadonlyMap<string, BonePose>): ModelDoc {
    const d = new ModelDoc(this._model, this.sourceLayout, this.parseWarnings);
    d._revision = this._revision;
    d.pose = pose.size ? pose : null;
    return d;
  }

  /** True for a {@link posed} view with at least one posed bone. */
  get isPosed(): boolean {
    return this.pose !== null;
  }

  /**
   * Short stable content hash (12 hex chars) of the canonical compact JSON. Same content → same
   * revision on every machine and process; used for `revision` / `if_revision`.
   */
  revision(): string {
    if (this._revision === undefined) this._revision = hash48(canonicalJson(this._model));
    return this._revision;
  }

  /** Signals that a stored object was mutated in place (invalidates revision and geometry caches). */
  touch(structural = false): void {
    this._revision = undefined;
    this.worldCache.clear();
    this.boundsCache = null;
    if (structural) this.derived = null;
  }

  // ---------------------------------------------------------------- project info

  /** `meta.model_format` (e.g. 'java_block', 'bedrock', 'free'). */
  get format(): string {
    return this._model.meta.model_format;
  }

  /** Project-level box UV flag (`meta.box_uv`). */
  get boxUv(): boolean {
    return this._model.meta.box_uv === true;
  }

  /** Project texture resolution (`resolution`), i.e. the default UV space. */
  get resolution(): { width: number; height: number } {
    const r = this._model.resolution;
    return { width: r.width || 16, height: r.height || 16 };
  }

  /**
   * Whether faces use each texture's own `uv_width`/`uv_height` as their UV space (Blockbench
   * `Format.per_texture_uv_size`: free and optifine_entity, and bedrock with multi_file_ruleset).
   * Elsewhere every face uses the project resolution, whatever the texture's stored uv size says
   * (Blockbench `Texture.getUVWidth()`).
   */
  /**
   * Whether group transforms apply to their content (Blockbench `Format.bone_rig`). False only
   * for java_block: there, group rotation is ignored by Blockbench's viewport and by Minecraft.
   */
  get boneRig(): boolean {
    return this.format !== 'java_block';
  }

  get perTextureUvSize(): boolean {
    const fmt = this.format;
    return fmt === 'free' || fmt === 'optifine_entity' || (fmt === 'bedrock' && Boolean((this._model as Record<string, unknown>).multi_file_ruleset));
  }

  get name(): string {
    return typeof this._model.name === 'string' ? this._model.name : '';
  }

  counts(): { groups: number; cubes: number; meshes: number; other: number; textures: number } {
    let groups = 0, cubes = 0, meshes = 0, other = 0;
    for (const r of this.recs.values()) {
      if (r.kind === 'group') groups++;
      else if (r.kind === 'cube') cubes++;
      else if (r.kind === 'mesh') meshes++;
      else other++;
    }
    return { groups, cubes, meshes, other, textures: this._model.textures.length };
  }

  // ---------------------------------------------------------------- tree access

  has(uuid: string): boolean {
    return this.recs.has(uuid);
  }

  /** Node info by uuid, or undefined. */
  node(uuid: string): NodeInfo | undefined {
    const r = this.recs.get(uuid);
    return r ? this.info(r) : undefined;
  }

  /** Node info by uuid; throws NOT_FOUND. */
  getNode(uuid: string): NodeInfo {
    const n = this.node(uuid);
    if (!n) throw new BbmcpError('NOT_FOUND', `No node with uuid ${uuid}.`);
    return n;
  }

  /** Root-level node uuids in outliner order. */
  roots(): string[] {
    return this._model.outliner.map(entryUuid);
  }

  /** Child uuids of `uuid` (or of the root when null). */
  children(uuid: string | null): string[] {
    return this.childList(uuid).map(entryUuid);
  }

  /** All node uuids in depth-first outliner order. */
  order(): readonly string[] {
    return this.d().order;
  }

  /** All nodes in depth-first outliner order. */
  nodes(): NodeInfo[] {
    return this.d().order.map((u) => this.info(this.recs.get(u)!));
  }

  /** Element nodes (cubes, meshes, other) in outliner order. */
  elements(): NodeInfo[] {
    return this.nodes().filter((n) => n.kind !== 'group');
  }

  groups(): NodeInfo[] {
    return this.nodes().filter((n) => n.kind === 'group');
  }

  /**
   * Depth-first pre-order walk from `from` (inclusive) or from the root. Visitor gets the node and
   * its depth; return `false` to stop, `'skip'` to skip children.
   */
  walk(visitor: (node: NodeInfo, depth: number) => WalkControl, from?: string): void {
    const start = from === undefined ? this.roots() : [this.requireRec(from).uuid];
    const stack: Array<[string, number]> = start
      .map((u): [string, number] => [u, from === undefined ? 0 : this.d().depth.get(u) ?? 0])
      .reverse();
    while (stack.length) {
      const [u, depth] = stack.pop()!;
      const r = this.recs.get(u)!;
      const res = visitor(this.info(r), depth);
      if (res === false) return;
      if (res === 'skip' || !r.onode) continue;
      const kids = r.onode.children;
      for (let i = kids.length - 1; i >= 0; i--) stack.push([entryUuid(kids[i]!), depth + 1]);
    }
  }

  /** All descendant uuids of `uuid` (excluding itself), pre-order. */
  descendants(uuid: string): string[] {
    const out: string[] = [];
    this.walk((n) => {
      if (n.uuid !== uuid) out.push(n.uuid);
    }, uuid);
    return out;
  }

  /** Ancestor uuids, nearest parent first. */
  ancestors(uuid: string): string[] {
    const out: string[] = [];
    let p = this.requireRec(uuid).parent;
    while (p) {
      out.push(p);
      p = this.recs.get(p)!.parent;
    }
    return out;
  }

  isAncestor(ancestor: string, uuid: string): boolean {
    return this.ancestors(uuid).includes(ancestor);
  }

  // ---------------------------------------------------------------- ids, paths, resolution

  /** Short id of a node or texture uuid. */
  shortId(uuid: string): string {
    const id = this.d().idOf.get(uuid);
    if (!id) throw new BbmcpError('NOT_FOUND', `No node or texture with uuid ${uuid}.`);
    return id;
  }

  /** Canonical name path of a node. */
  pathOf(uuid: string): string {
    const p = this.d().path.get(uuid);
    if (p === undefined) throw new BbmcpError('NOT_FOUND', `No node with uuid ${uuid}.`);
    return p;
  }

  /**
   * Resolves a node address (uuid, short id, `#id`, name path, or `$label` via `labels`) to a uuid.
   * @throws BbmcpError NOT_FOUND (with nearest candidates), AMBIGUOUS (with candidate paths),
   *   INVALID_ARGUMENT for an empty address.
   */
  resolve(address: string, labels?: Readonly<Record<string, string>>): string {
    const a = trimAddress(address);
    if (!a) throw new BbmcpError('INVALID_ARGUMENT', 'Empty node address.', { hint: 'Use a short id, a unique name, a name path from the top level like "root/body/head", or "$label".' });

    if (a.startsWith('$')) {
      const key = a.slice(1);
      const u = labels?.[key];
      if (u !== undefined && this.recs.has(u)) return u;
      throw new BbmcpError('NOT_FOUND', `Unknown label "${a}".`, {
        hint: 'Labels are defined with "as" by an EARLIER op in the same batch.',
        candidates: nearestNames(key, Object.keys(labels ?? {})).map((k) => '$' + k),
      });
    }
    const d = this.d();
    if (a.startsWith('#')) {
      const u = d.uuidOfId.get(a.slice(1).toLowerCase());
      if (u && this.recs.has(u)) return u;
      throw new BbmcpError('NOT_FOUND', `No node with id "${a}".`, {
        candidates: nearestNames(a.slice(1), [...d.idOf.entries()].filter(([u2]) => this.recs.has(u2)).map(([, id]) => id)).map((x) => '#' + x),
      });
    }
    if (this.recs.has(a)) return a;
    const byId = d.uuidOfId.get(a.toLowerCase());
    if (byId && this.recs.has(byId)) return byId;
    const prefixed = this.uuidByPrefix(a);
    if (prefixed) return prefixed;

    const anchored = a.startsWith('/');
    const segs = parsePath(anchored ? a.slice(1) : a);
    if (segs.length === 1 && !anchored) {
      const s0 = segs[0]!;
      // "leg[1]" printed for a duplicated top-level "leg" is that index, not a node literally named
      // "leg[1]" somewhere else: the walk below resolves it.
      const topSame = s0.index === undefined ? 0 : this._model.outliner.filter((e) => this.recs.get(entryUuid(e))?.data.name === s0.name).length;
      const topIndexed = topSame > 1 && s0.index! >= 1 && s0.index! <= topSame;
      const hits = topIndexed ? [] : d.byName.get(s0.text) ?? [];
      if (hits.length === 1) return hits[0]!;
      if (hits.length > 1) {
        throw new BbmcpError('AMBIGUOUS', `${hits.length} nodes are named "${s0.text}".`, {
          hint: 'Use one of the full paths or ids below.',
          // A top-level node's path is its bare name, ambiguous again here: anchor it with "/".
          candidates: hits.map((u) => (this.recs.get(u)!.parent === null ? '/' : '') + d.path.get(u)!),
        });
      }
    }
    let level = this._model.outliner;
    let current: string | null = null;
    for (let i = 0; i < segs.length; i++) {
      const ps = segs[i]!;
      const seg = ps.text;
      const kids = level.map(entryUuid);
      // An unescaped "[k]" is the index of a duplicated name (the path pathOf prints): it wins when
      // that name has duplicates, so a sibling literally named "leg[1]" cannot capture "leg[1]".
      const same = ps.index === undefined ? [] : kids.filter((u) => this.recs.get(u)!.data.name === ps.name);
      const byIndex = ps.index !== undefined && same.length > 1 && ps.index >= 1 && ps.index <= same.length ? same[ps.index - 1] : undefined;
      const exact = byIndex ? [] : kids.filter((u) => this.recs.get(u)!.data.name === seg);
      let hit: string | undefined = byIndex;
      if (exact.length === 1) hit = exact[0];
      else if (exact.length > 1) {
        throw new BbmcpError('AMBIGUOUS', `${exact.length} siblings are named "${seg}"${current ? ` under "${d.path.get(current)}"` : ' at root'}.`, {
          hint: 'Add a 1-based index: "name[2]", or use an id.',
          candidates: exact.map((u) => d.path.get(u)!),
        });
      } else {
        if (ps.index !== undefined && ps.index >= 1 && ps.index <= same.length) hit = same[ps.index - 1];
      }
      if (!hit) {
        const where = current ? `under "${d.path.get(current)}"` : 'at root';
        const deeper = segs.length > 1 ? this.endingWith(segs).map((u) => d.path.get(u)!) : [];
        // "body/tial": no full path ends with it, but one ends with "body/" + a name close to "tial".
        const nearDeeper = segs.length > 1 && !deeper.length ? this.nearChildPaths(segs) : [];
        let hint = 'Paths are names joined with "/" from a top-level node; check model_inspect outline.';
        if (deeper.length === 1) hint = `Paths start at a top-level node: use "${deeper[0]}" (or the id or a unique name).`;
        else if (deeper.length > 1) hint = 'Paths start at a top-level node: use one of the full paths listed (or an id).';
        throw new BbmcpError('NOT_FOUND', `No node "${seg}" ${where}.`, {
          hint,
          candidates: [...new Set([...deeper, ...nearDeeper, ...this.nearestPaths(seg, kids)])].slice(0, 10),
        });
      }
      current = hit;
      const r = this.recs.get(hit)!;
      if (i < segs.length - 1) {
        if (!r.onode) {
          throw new BbmcpError('NOT_FOUND', `"${d.path.get(hit)}" is an element and has no children.`);
        }
        level = r.onode.children;
      }
    }
    return current!;
  }

  /**
   * Nodes (at most `max`, outliner order) whose path ends with `segs` but starts below the top
   * level, e.g. "root/body/head" for "body/head". Name paths stay anchored at the top level
   * (D-PATHS), and the bedrock_entity template puts everything under one "root" bone, so the short
   * form is a common miss; listing the full paths lets the agent retry with the right one.
   */
  private endingWith(segs: readonly PathSeg[], max = 5): string[] {
    const d = this.d();
    const out: string[] = [];
    for (const u of d.order) {
      let cur: string | null = u;
      let ok = true;
      for (let k = segs.length - 1; k >= 0 && ok; k--) {
        if (!cur) {
          ok = false;
          break;
        }
        const r: Rec = this.recs.get(cur)!;
        const name = r.data.name;
        // The segment as typed: plain name, or name + "[k]" when it has same-named siblings.
        const indexed = name + d.seg.get(cur)!.slice(escapeSeg(name).length);
        ok = segs[k]!.text === name || segs[k]!.text === indexed;
        cur = r.parent;
      }
      if (ok && cur) out.push(u);
      if (out.length >= max) break;
    }
    return out;
  }

  /**
   * Full paths of the children close to the last segment (`nearestNames`) of the nodes whose path
   * ends with all the other segments, below the top level: "root/body/tail" for "body/tial".
   */
  private nearChildPaths(segs: readonly PathSeg[]): string[] {
    const d = this.d();
    const out: string[] = [];
    for (const p of this.endingWith(segs.slice(0, -1))) {
      const kids = this.recs.get(p)!.onode?.children.map(entryUuid) ?? [];
      const bySeg = new Map(kids.map((u) => [d.seg.get(u)!, u] as const));
      for (const n of nearestNames(segs[segs.length - 1]!.text, bySeg.keys())) out.push(d.path.get(bySeg.get(n)!)!);
    }
    return out;
  }

  /**
   * Candidate paths for a missing segment: the siblings at the failing level and the names anywhere
   * in the model, ranked together by closeness. Ranking siblings alone first let a distant one
   * ("root" for "tial") hide a close name deeper in the model ("root/body/tail").
   */
  private nearestPaths(seg: string, siblings: readonly string[]): string[] {
    const d = this.d();
    const bySeg = new Map(siblings.map((u) => [d.seg.get(u)!, u] as const));
    const out: string[] = [];
    for (const n of nearestNames(seg, [...bySeg.keys(), ...d.byName.keys()])) {
      const sib = bySeg.get(n);
      if (sib !== undefined) out.push(d.path.get(sib)!);
      for (const u of d.byName.get(n) ?? []) out.push(d.path.get(u)!);
    }
    return out;
  }

  /** Like {@link resolve} but returns undefined instead of throwing NOT_FOUND/AMBIGUOUS. */
  tryResolve(address: string, labels?: Readonly<Record<string, string>>): string | undefined {
    try {
      return this.resolve(address, labels);
    } catch (e) {
      if (e instanceof BbmcpError) return undefined;
      throw e;
    }
  }

  /**
   * Node uuids whose canonical path matches a glob, in outliner order. `*` matches within one
   * segment, `**` matches any number of segments (including zero), `?` one char. A segment pattern
   * is tested against both the canonical segment (`cube[2]`) and the plain name (`cube`).
   * Example: `body/head/**` = head and everything below it; `**​/eye*` = any node named eye*.
   */
  matchPath(glob: string): string[] {
    const pat = splitPath(glob.replace(/^\/+/, '')).map(globSegToRegex);
    const d = this.d();
    const out: string[] = [];
    for (const u of d.order) {
      const segs = splitPath(d.path.get(u)!);
      const names: string[] = [];
      let cur: string | null = u;
      while (cur) {
        names.push(this.recs.get(cur)!.data.name);
        cur = this.recs.get(cur)!.parent;
      }
      names.reverse();
      if (globMatch(pat, 0, segs, names, 0)) out.push(u);
    }
    return out;
  }

  // ---------------------------------------------------------------- textures

  textures(): TextureInfo[] {
    return this._model.textures.map((t, i) => this.texInfo(t, i));
  }

  texture(uuid: string): TextureInfo | undefined {
    const i = this._model.textures.findIndex((t) => t.uuid === uuid);
    return i < 0 ? undefined : this.texInfo(this._model.textures[i]!, i);
  }

  /** Index of a texture in `model.textures` (the value stored in faces), or -1. */
  textureIndex(uuid: string): number {
    return this._model.textures.findIndex((t) => t.uuid === uuid);
  }

  /**
   * Resolves a texture reference: uuid, `#id`, short id, exact name (also without ".png"), or
   * `$label` through `labels`.
   * @throws BbmcpError NOT_FOUND (with candidates) / AMBIGUOUS.
   */
  resolveTexture(ref: string, labels?: Readonly<Record<string, string>>): string {
    const a = ref.trim();
    const texs = this._model.textures;
    if (a.startsWith('$')) {
      const u = labels?.[a.slice(1)];
      if (u && texs.some((t) => t.uuid === u)) return u;
      throw new BbmcpError('NOT_FOUND', `Unknown texture label "${a}".`, {
        hint: 'Labels come from "as" on an earlier op in the same batch.',
      });
    }
    const d = this.d();
    const idKey = (a.startsWith('#') ? a.slice(1) : a).toLowerCase();
    const byId = d.uuidOfId.get(idKey);
    if (byId && texs.some((t) => t.uuid === byId)) return byId;
    if (!a.startsWith('#')) {
      const exact = texs.filter((t) => t.uuid === a);
      if (exact.length) return exact[0]!.uuid;
      for (const match of [(t: BbTexture) => t.name === a, (t: BbTexture) => stripExt(t.name) === stripExt(a)]) {
        const hits = texs.filter(match);
        if (hits.length === 1) return hits[0]!.uuid;
        if (hits.length > 1) {
          throw new BbmcpError('AMBIGUOUS', `${hits.length} textures are named "${a}".`, {
            hint: 'Use the texture id instead.',
            candidates: hits.map((t) => '#' + d.idOf.get(t.uuid)),
          });
        }
      }
    }
    throw new BbmcpError('NOT_FOUND', `No texture "${a}".`, {
      hint: texs.length ? 'Use a texture name or id from model_inspect.' : 'The model has no textures; create one with texture_edit {op:"create"}.',
      candidates: nearestNames(a, texs.map((t) => t.name)),
    });
  }

  /** Texture uuid referenced by a face (`texture` index in the file), or null if none. */
  faceTextureUuid(face: { texture?: BbFaceTexture }): string | null {
    const t = face.texture;
    if (typeof t !== 'number') return null;
    return this._model.textures[t]?.uuid ?? null;
  }

  /** Adds a texture (default: appended). Returns its uuid. Face indices are remapped when inserting. */
  addTexture(tex: Partial<BbTexture> & { name: string }, opts: { index?: number; uuid?: string } = {}): string {
    const uuid = opts.uuid ?? tex.uuid ?? newUuid();
    this.assertFreeUuid(uuid);
    const texs = this._model.textures;
    const index = clampIndex(opts.index, texs.length);
    const t: BbTexture = { ...structuredClone(tex), uuid } as BbTexture;
    if (index < texs.length) this.remapFaceTextures((i) => (i >= index ? i + 1 : i));
    texs.splice(index, 0, t);
    this.touch(true);
    return uuid;
  }

  /** Shallow-merges `patch` into a texture (undefined values delete keys). `uuid` cannot change. */
  updateTexture(uuid: string, patch: Partial<BbTexture>): void {
    const t = this._model.textures.find((x) => x.uuid === uuid);
    if (!t) throw new BbmcpError('NOT_FOUND', `No texture with uuid ${uuid}.`);
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'uuid') throw new BbmcpError('INVALID_ARGUMENT', 'A texture uuid cannot be changed.');
      if (v === undefined) delete t[k];
      else t[k] = structuredClone(v);
    }
    this.touch('name' in patch);
  }

  /**
   * Removes a texture. Faces that used it lose their texture (key deleted = unassigned); faces using
   * later textures are re-indexed.
   */
  removeTexture(uuid: string): void {
    const index = this.textureIndex(uuid);
    if (index < 0) throw new BbmcpError('NOT_FOUND', `No texture with uuid ${uuid}.`);
    this._model.textures.splice(index, 1);
    this.remapFaceTextures((i) => (i === index ? undefined : i > index ? i - 1 : i));
    this.touch(true);
  }

  // ---------------------------------------------------------------- mutation primitives

  /** Adds a group. Defaults: origin [0,0,0], rotation [0,0,0]. Returns the uuid. */
  addGroup(spec: GroupSpec, opts: InsertOptions = {}): string {
    const uuid = opts.uuid ?? (spec.uuid as string | undefined) ?? newUuid();
    this.assertFreeUuid(uuid);
    const { uuid: _u, children: _c, name, ...rest } = structuredClone(spec);
    const g: BbGroup = {
      name,
      origin: [0, 0, 0],
      rotation: [0, 0, 0],
      color: 0,
      uuid,
      export: true,
      mirror_uv: false,
      isOpen: true,
      locked: false,
      visibility: true,
      autouv: 0,
      ...rest,
      children: [],
    } as BbGroup;
    g.uuid = uuid;
    checkVecs(g, ['origin', 'rotation']);
    const onode: BbOutlinerNode = { uuid, isOpen: g.isOpen === true, children: [] };
    const parentList = this.childList(opts.parent ?? null);
    parentList.splice(clampIndex(opts.index, parentList.length), 0, onode);
    this._model.groups.push(g);
    this.recs.set(uuid, { uuid, kind: 'group', data: g, parent: opts.parent ?? null, onode });
    this.touch(true);
    return uuid;
  }

  /**
   * Adds a cube. Defaults: name "cube", origin = box center, project box_uv, six faces with
   * uv [0,0,0,0] and no texture (ops/ assigns UVs). Returns the uuid.
   */
  addCube(spec: CubeSpec, opts: InsertOptions = {}): string {
    const s = structuredClone(spec);
    const center: Vec3 = [(s.from[0] + s.to[0]) / 2, (s.from[1] + s.to[1]) / 2, (s.from[2] + s.to[2]) / 2];
    const faces: Partial<Record<(typeof FACE_NAMES)[number], BbCubeFace>> = {};
    for (const f of FACE_NAMES) faces[f] = { uv: [0, 0, 0, 0] };
    const { uuid: _u, type: _t, from, to, ...rest } = s;
    const el: BbCube = {
      name: 'cube',
      box_uv: this.boxUv,
      render_order: 'default',
      locked: false,
      from,
      to,
      autouv: 0,
      color: 0,
      origin: center,
      faces,
      ...rest,
      type: 'cube',
      uuid: '',
    } as BbCube;
    if (el.name === undefined) el.name = 'cube';
    checkVecs(el, ['from', 'to', 'origin', 'rotation']);
    return this.insertElement(el, opts, spec.uuid);
  }

  /** Adds a mesh (vertices relative to `origin`). Defaults: name "mesh", origin/rotation zero. */
  addMesh(spec: MeshSpec, opts: InsertOptions = {}): string {
    const s = structuredClone(spec);
    const { uuid: _u, type: _t, ...rest } = s;
    const el: BbMesh = {
      name: 'mesh',
      color: 0,
      origin: [0, 0, 0],
      rotation: [0, 0, 0],
      export: true,
      visibility: true,
      locked: false,
      render_order: 'default',
      ...rest,
      type: 'mesh',
      uuid: '',
    } as BbMesh;
    if (el.name === undefined) el.name = 'mesh';
    checkVecs(el, ['origin', 'rotation']);
    for (const [k, v] of Object.entries(el.vertices)) {
      if (!isFiniteVec(v, 3)) throw new BbmcpError('INVALID_ARGUMENT', `Mesh vertex "${k}" must be 3 finite numbers.`);
    }
    for (const [k, f] of Object.entries(el.faces)) {
      if (!Array.isArray(f.vertices) || f.vertices.length < 3 || f.vertices.some((v) => !(v in el.vertices))) {
        throw new BbmcpError('INVALID_ARGUMENT', `Mesh face "${k}" must list at least 3 existing vertex keys.`);
      }
    }
    return this.insertElement(el, opts, spec.uuid);
  }

  /** Adds any element object as-is (deep-copied). Used for unknown element types and imports. */
  addElement(element: BbElement, opts: InsertOptions = {}): string {
    return this.insertElement(structuredClone(element), opts, element.uuid);
  }

  /**
   * Removes a node and its whole subtree. Returns removed uuids (the node first, then descendants
   * in pre-order). Animation data referencing removed uuids is left untouched (lossless).
   */
  removeNode(uuid: string): string[] {
    const r = this.requireRec(uuid);
    const removed = [uuid, ...this.descendants(uuid)];
    const list = this.childList(r.parent);
    list.splice(this.entryIndex(list, uuid), 1);
    const set = new Set(removed);
    this._model.elements = this._model.elements.filter((e) => !set.has(e.uuid));
    this._model.groups = this._model.groups.filter((g) => !set.has(g.uuid));
    for (const u of removed) this.recs.delete(u);
    this.touch(true);
    return removed;
  }

  /**
   * Moves a node under `parent` (null = root) at `index` (default append). Coordinates are NOT
   * compensated (Blockbench stores absolute coordinates, so the node keeps its position unless the
   * new ancestors are rotated). Moving within the same parent reorders.
   * @throws CYCLE when `parent` is the node or one of its descendants; INVALID_ARGUMENT when the
   *   parent cannot have children (cube, mesh...).
   */
  reparent(uuid: string, parent: string | null, index?: number): void {
    const r = this.requireRec(uuid);
    if (parent !== null) {
      this.requireRec(parent);
      if (parent === uuid || this.isAncestor(uuid, parent)) {
        throw new BbmcpError('CYCLE', `Cannot move "${r.data.name}" into itself or its own descendant.`);
      }
    }
    const from = this.childList(r.parent);
    const to = this.childList(parent);
    const i = this.entryIndex(from, uuid);
    const [entry] = from.splice(i, 1);
    to.splice(clampIndex(index, to.length), 0, entry!);
    r.parent = parent;
    this.touch(true);
  }

  /**
   * Shallow-merges `patch` into a node's stored object. `undefined` deletes a key. `uuid`, `type`
   * and `children` cannot be changed. Vector fields (from, to, origin, rotation, uv_offset,
   * stretch) must be finite.
   */
  updateNode(uuid: string, patch: Record<string, unknown>): void {
    const r = this.requireRec(uuid);
    const data = r.data as Record<string, unknown>;
    for (const k of Object.keys(patch)) {
      if (k === 'uuid' || k === 'type' || k === 'children') {
        throw new BbmcpError('INVALID_ARGUMENT', `Field "${k}" cannot be changed with update.`);
      }
    }
    const next = { ...data };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = structuredClone(v);
    }
    checkVecs(next, ['from', 'to', 'origin', 'rotation', 'stretch']);
    if (next.uv_offset !== undefined && !isFiniteVec(next.uv_offset, 2)) {
      throw new BbmcpError('INVALID_ARGUMENT', 'uv_offset must be 2 finite numbers.');
    }
    if (typeof next.name !== 'string') throw new BbmcpError('INVALID_ARGUMENT', 'name must be a string.');
    for (const k of Object.keys(data)) if (!(k in next)) delete data[k];
    Object.assign(data, next);
    if (r.onode && 'isOpen' in patch) r.onode.isOpen = data.isOpen === true;
    this.touch('name' in patch);
  }

  // ---------------------------------------------------------------- geometry

  /**
   * World transform of the node's own coordinate frame: maps the node's stored coordinates
   * (cube from/to, mesh vertices) to world space, including all ancestor group rotations.
   * Groups/cubes/others: rotation around `origin` (coords are absolute). Meshes: rotate then
   * translate by `origin` (vertices are relative to origin).
   */
  worldTransform(uuid: string): Affine {
    const cached = this.worldCache.get(uuid);
    if (cached) return cached;
    const r = this.requireRec(uuid);
    const parentT = r.parent ? this.worldTransform(r.parent) : identity();
    const data = r.data as BbElement;
    // Without a bone rig (java_block), Blockbench does not parent elements to group meshes, so a
    // group's rotation has no effect on its content (NodePreviewController.updateTransform).
    if (r.kind === 'group' && !this.boneRig) {
      this.worldCache.set(uuid, parentT);
      return parentT;
    }
    const origin = (data.origin as Vec3 | undefined) ?? [0, 0, 0];
    const bone = r.kind === 'group' ? this.pose?.get(uuid) : undefined;
    let t: Affine;
    if (bone) {
      t = posedBoneTransform(parentT, data.rotation, origin, bone);
    } else {
      const local = r.kind === 'mesh' ? rotateThenTranslate(data.rotation, origin) : rotationAround(data.rotation, origin);
      t = r.parent ? compose(parentT, local) : local;
    }
    this.worldCache.set(uuid, t);
    return t;
  }

  /**
   * Local-space points of an element's geometry: cube = 8 corners of from/to grown by `inflate`
   * and scaled by `stretch` around the center; mesh = all vertices; groups and other element types
   * (locator, null_object...) = [] (no geometry).
   */
  localPoints(uuid: string): Vec3[] {
    const r = this.requireRec(uuid);
    if (r.kind === 'cube') {
      const c = r.data as BbCube;
      const inflate = typeof c.inflate === 'number' ? c.inflate : 0;
      const st = (c.stretch as Vec3 | undefined) ?? [1, 1, 1];
      const from: Vec3 = [0, 0, 0], to: Vec3 = [0, 0, 0];
      for (let i = 0; i < 3; i++) {
        const half = (c.to[i]! - c.from[i]!) / 2;
        const center = c.from[i]! + half;
        from[i] = center - (half + inflate) * st[i]!;
        to[i] = center + (half + inflate) * st[i]!;
      }
      return boxCorners(from, to);
    }
    if (r.kind === 'mesh') return Object.values((r.data as BbMesh).vertices).map((v) => [v[0], v[1], v[2]] as Vec3);
    // Groups and non-geometry elements (locators, null objects...) have no points: they never
    // contribute to bounds.
    return [];
  }

  /** World-space points of an element (see {@link localPoints}). [] for groups. */
  worldPoints(uuid: string): Vec3[] {
    const pts = this.localPoints(uuid);
    if (!pts.length) return pts;
    const t = this.worldTransform(uuid);
    return pts.map((p) => applyAffine(t, p));
  }

  /**
   * World-space axis-aligned bounds. With a uuid: the element's bounds, or for a group the union of
   * all descendant elements (null if it has none). Without: the whole model (null if empty).
   * Respects every rotation (element and ancestor groups) around its pivot, plus inflate/stretch.
   * Hidden elements are included. Units: px.
   */
  bounds(uuid?: string): AABB | null {
    const all = this.allBounds();
    if (uuid !== undefined) {
      this.requireRec(uuid);
      return all.get(uuid) ?? null;
    }
    let acc: AABB | null = null;
    for (const u of this.roots()) {
      const b = all.get(u);
      if (!b) continue;
      acc = acc ? unionBox(acc, b) : { min: [...b.min], max: [...b.max] };
    }
    return acc;
  }

  /** Bounds of every node in one pass (uuid → AABB, null for empty groups). Cached until mutation. */
  allBounds(): Map<string, AABB | null> {
    if (this.boundsCache) return this.boundsCache;
    const out = new Map<string, AABB | null>();
    const visit = (u: string): AABB | null => {
      const r = this.recs.get(u)!;
      let box: AABB | null = null;
      if (r.kind !== 'group') {
        const b = emptyAABB();
        for (const p of this.worldPoints(u)) expandAABB(b, p);
        box = isEmptyAABB(b) ? null : b;
      }
      if (r.onode) {
        for (const c of r.onode.children) {
          const cb = visit(entryUuid(c));
          if (cb) box = box ? unionBox(box, cb) : { min: [...cb.min], max: [...cb.max] };
        }
      }
      out.set(u, box);
      return box;
    };
    for (const u of this.roots()) visit(u);
    this.boundsCache = out;
    return out;
  }

  /**
   * Lets an element hold outliner children (Blockbench 5 armatures and other `parent` types):
   * `addElement` stores an element as a plain outliner entry, which cannot; this swaps that entry
   * for an outliner node `{uuid, isOpen, children: []}` and re-indexes (D-FIX-MINOR-CONTAINER-COPY).
   * No-op when the element already has a node. @throws BbmcpError NOT_FOUND
   */
  makeElementContainer(uuid: string, isOpen = true): void {
    const node = this.getNode(uuid);
    if (node.kind === 'group') return;
    const swap = (list: BbOutlinerEntry[]): boolean => {
      for (let k = 0; k < list.length; k++) {
        const e = list[k]!;
        if (e === uuid) {
          list[k] = { uuid, isOpen, children: [] };
          return true;
        }
        if (typeof e !== 'string' && swap(e.children)) return true;
      }
      return false;
    };
    if (swap(this._model.outliner)) {
      this.rebuildRecs();
      this.touch();
    }
  }

  // ---------------------------------------------------------------- internals

  private rebuildRecs(): void {
    this.recs.clear();
    const els = new Map<string, BbElement>();
    for (const e of this._model.elements) els.set(e.uuid, e);
    const grs = new Map<string, BbGroup>();
    for (const g of this._model.groups) grs.set(g.uuid, g);
    const visit = (list: BbOutlinerEntry[], parent: string | null) => {
      for (const entry of list) {
        if (typeof entry === 'string') {
          const e = els.get(entry);
          if (e) this.recs.set(entry, { uuid: entry, kind: elementKind(e), data: e, parent, onode: null });
        } else {
          const g = grs.get(entry.uuid);
          const e = g ? undefined : els.get(entry.uuid);
          const data = g ?? e;
          if (!data) continue;
          this.recs.set(entry.uuid, { uuid: entry.uuid, kind: g ? 'group' : elementKind(e!), data, parent, onode: entry });
          visit(entry.children, entry.uuid);
        }
      }
    };
    visit(this._model.outliner, null);
    this.touch(true);
  }

  private insertElement(el: BbElement, opts: InsertOptions, specUuid: string | undefined): string {
    const uuid = opts.uuid ?? specUuid ?? newUuid();
    this.assertFreeUuid(uuid);
    el.uuid = uuid;
    if (typeof el.name !== 'string') throw new BbmcpError('INVALID_ARGUMENT', 'name must be a string.');
    const list = this.childList(opts.parent ?? null);
    list.splice(clampIndex(opts.index, list.length), 0, uuid);
    this._model.elements.push(el);
    this.recs.set(uuid, { uuid, kind: elementKind(el), data: el, parent: opts.parent ?? null, onode: null });
    this.touch(true);
    return uuid;
  }

  private childList(parent: string | null): BbOutlinerEntry[] {
    if (parent === null) return this._model.outliner;
    const r = this.requireRec(parent);
    if (!r.onode) {
      throw new BbmcpError('INVALID_ARGUMENT', `"${r.data.name}" is a ${r.kind} and cannot have children.`, {
        hint: 'Use a group as parent.',
      });
    }
    return r.onode.children;
  }

  private entryIndex(list: BbOutlinerEntry[], uuid: string): number {
    const i = list.findIndex((e) => entryUuid(e) === uuid);
    if (i < 0) throw new BbmcpError('INTERNAL', `Outliner index out of sync for ${uuid}.`);
    return i;
  }

  private requireRec(uuid: string): Rec {
    const r = this.recs.get(uuid);
    if (!r) throw new BbmcpError('NOT_FOUND', `No node with uuid ${uuid}.`);
    return r;
  }

  private assertFreeUuid(uuid: string): void {
    if (!uuid || this.recs.has(uuid) || this._model.textures.some((t) => t.uuid === uuid)) {
      throw new BbmcpError('INVALID_ARGUMENT', `uuid "${uuid}" is empty or already used.`);
    }
  }

  private uuidByPrefix(a: string): string | undefined {
    const key = a.toLowerCase().replace(/-/g, '');
    if (key.length < ID_MIN || !/^[0-9a-f]+$/.test(key)) return undefined;
    let found: string | undefined;
    for (const u of this.recs.keys()) {
      if (u.toLowerCase().replace(/-/g, '').startsWith(key)) {
        if (found) return undefined;
        found = u;
      }
    }
    return found;
  }

  private remapFaceTextures(map: (i: number) => number | undefined): void {
    for (const el of this._model.elements) {
      const faces = (el as { faces?: Record<string, { texture?: BbFaceTexture }> }).faces;
      if (!faces || typeof faces !== 'object') continue;
      for (const f of Object.values(faces)) {
        if (f && typeof f.texture === 'number') {
          const n = map(f.texture);
          if (n === undefined) delete f.texture;
          else f.texture = n;
        }
      }
    }
  }

  private texInfo(t: BbTexture, index: number): TextureInfo {
    const res = this.resolution;
    const own = this.perTextureUvSize;
    const width = typeof t.width === 'number' && t.width > 0 ? t.width : res.width;
    const height = typeof t.height === 'number' && t.height > 0 ? t.height : res.height;
    return {
      uuid: t.uuid,
      id: this.d().idOf.get(t.uuid) ?? t.uuid.slice(0, ID_MIN),
      index,
      name: t.name,
      width,
      height,
      uvWidth: own && typeof t.uv_width === 'number' && t.uv_width > 0 ? t.uv_width : res.width,
      uvHeight: own && typeof t.uv_height === 'number' && t.uv_height > 0 ? t.uv_height : res.height,
      data: t,
    };
  }

  private info(r: Rec): NodeInfo {
    const d = this.d();
    return {
      uuid: r.uuid,
      id: d.idOf.get(r.uuid)!,
      kind: r.kind,
      type: r.kind === 'group' ? 'group' : (r.data as BbElement).type ?? 'cube',
      name: r.data.name,
      parent: r.parent,
      children: r.onode ? r.onode.children.map(entryUuid) : [],
      path: d.path.get(r.uuid)!,
      depth: d.depth.get(r.uuid)!,
      data: r.data,
    };
  }

  private d(): Derived {
    if (this.derived) return this.derived;
    const order: string[] = [];
    const depth = new Map<string, number>();
    const seg = new Map<string, string>();
    const path = new Map<string, string>();
    const byName = new Map<string, string[]>();
    const visit = (list: BbOutlinerEntry[], prefix: string, dep: number) => {
      const counts = new Map<string, number>();
      for (const e of list) {
        const n = this.recs.get(entryUuid(e))!.data.name;
        counts.set(n, (counts.get(n) ?? 0) + 1);
      }
      const seen = new Map<string, number>();
      for (const e of list) {
        const u = entryUuid(e);
        const r = this.recs.get(u)!;
        const name = r.data.name;
        let s = escapeSeg(name);
        if ((counts.get(name) ?? 0) > 1) {
          const k = (seen.get(name) ?? 0) + 1;
          seen.set(name, k);
          s += `[${k}]`;
        }
        const p = prefix ? `${prefix}/${s}` : s;
        order.push(u);
        depth.set(u, dep);
        seg.set(u, s);
        path.set(u, p);
        const arr = byName.get(name);
        if (arr) arr.push(u);
        else byName.set(name, [u]);
        if (r.onode) visit(r.onode.children, p, dep + 1);
      }
    };
    visit(this._model.outliner, '', 0);
    const { idOf, uuidOfId } = computeShortIds([...this.recs.keys(), ...this._model.textures.map((t) => t.uuid)]);
    this.derived = { order, depth, seg, path, idOf, uuidOfId, byName };
    return this.derived;
  }
}

// ------------------------------------------------------------------ helpers

/**
 * World transform of a posed bone: Blockbench's bone object sits at its pivot `o` with position
 * += pose.position, Euler rotation (ZYX) = rest rotation + pose.rotation and scale = pose.scale,
 * so in absolute model coordinates p → parent(o + dp + R·S·(p − o)). With `global`
 * (`rotation_global`), Blockbench premultiplies the bone by the inverse of its parent's world
 * rotation: the parent's rotation is cancelled, its translation and scale are kept.
 */
function posedBoneTransform(parent: Affine, rest: Vec3 | undefined, o: Vec3, bone: BonePose): Affine {
  const r0 = rest ?? [0, 0, 0];
  const rot = eulerToMatrix([r0[0] + bone.rotation[0], r0[1] + bone.rotation[1], r0[2] + bone.rotation[2]]);
  const s = bone.scale;
  let m = rot.map((v, i) => v * s[i % 3]!) as Affine['m'];
  const pivot = applyAffine(parent, [o[0] + bone.position[0], o[1] + bone.position[1], o[2] + bone.position[2]]);
  if (bone.global) {
    // parent.m · inverse(rotation of parent.m) · R·S
    const q = orthonormalColumns(parent.m);
    const qt: Affine['m'] = [q[0], q[3], q[6], q[1], q[4], q[7], q[2], q[5], q[8]];
    m = compose({ m: compose({ m: parent.m, t: [0, 0, 0] }, { m: qt, t: [0, 0, 0] }).m, t: [0, 0, 0] }, { m, t: [0, 0, 0] }).m;
  } else {
    m = compose({ m: parent.m, t: [0, 0, 0] }, { m, t: [0, 0, 0] }).m;
  }
  const mo = applyAffine({ m, t: [0, 0, 0] }, o);
  return { m, t: [pivot[0] - mo[0], pivot[1] - mo[1], pivot[2] - mo[2]] };
}

/** Rotation part of a 3x3 matrix (Gram-Schmidt on its columns; exact for rotation · scale). */
function orthonormalColumns(m: Affine['m']): Affine['m'] {
  const col = (j: number): Vec3 => [m[j]!, m[3 + j]!, m[6 + j]!];
  const norm = (v: Vec3): Vec3 => {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const x = norm(col(0));
  const y0 = col(1);
  const y = norm([y0[0] - x[0] * dot(x, y0), y0[1] - x[1] * dot(x, y0), y0[2] - x[2] * dot(x, y0)]);
  const z: Vec3 = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  return [x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]];
}

function entryUuid(e: BbOutlinerEntry): string {
  return typeof e === 'string' ? e : e.uuid;
}

function elementKind(e: BbElement): NodeKind {
  if (e.type === undefined || e.type === 'cube') return 'cube';
  if (e.type === 'mesh') return 'mesh';
  return 'other';
}

function clampIndex(index: number | undefined, length: number): number {
  if (index === undefined || !Number.isFinite(index)) return length;
  return Math.max(0, Math.min(length, Math.trunc(index)));
}

function isFiniteVec(v: unknown, n: number): boolean {
  return Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

function checkVecs(obj: Record<string, unknown>, keys: string[]): void {
  for (const k of keys) {
    if (obj[k] !== undefined && !isFiniteVec(obj[k], 3)) {
      throw new BbmcpError('INVALID_ARGUMENT', `${k} must be 3 finite numbers [x, y, z] (px).`);
    }
  }
}

function unionBox(a: AABB, b: AABB): AABB {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

function stripExt(name: string): string {
  return name.replace(/\.png$/i, '');
}

/** Escapes a node name for use as a path segment (`\` → `\\`, `/` → `\/`). */
export function escapeSeg(name: string): string {
  // "[" "]" are escaped so a literal "leg[1]" never reads as the index of "leg"; whitespace at
  // either end is escaped so trimming cannot change a name; an empty name is `\0` so its segment
  // is never empty (an empty segment collapsed to the parent).
  if (name === '') return '\\0';
  return name
    .replace(/[\\/[\]]/g, '\\$&')
    .replace(/^\s|\s$/g, (c) => '\\' + c);
}

interface PathSeg {
  /** The segment unescaped, as typed (including a `[k]` suffix). */
  text: string;
  /** The unescaped name without an unescaped `[k]` suffix. */
  name: string;
  /** The 1-based index of an unescaped `[k]` suffix. */
  index?: number;
}

/** Parses a path into segments, keeping which `[k]` suffix was unescaped. Empty segments are dropped. */
function parsePath(path: string): PathSeg[] {
  const out: PathSeg[] = [];
  let toks: Array<{ c: string; esc: boolean }> = [];
  const join = (a: number, b: number) => toks.slice(a, b).map((t) => t.c).join('');
  const flush = () => {
    if (toks.length) {
      let n = toks.length;
      let index: number | undefined;
      if (n >= 3 && !toks[n - 1]!.esc && toks[n - 1]!.c === ']') {
        let j = n - 2;
        while (j >= 0 && !toks[j]!.esc && /[0-9]/.test(toks[j]!.c)) j--;
        if (j < n - 2 && j >= 0 && !toks[j]!.esc && toks[j]!.c === '[') {
          index = Number(join(j + 1, n - 1));
          n = j;
        }
      }
      out.push({ text: join(0, toks.length), name: join(0, n), ...(index === undefined ? {} : { index }) });
    }
    toks = [];
  };
  for (let i = 0; i < path.length; i++) {
    const c = path[i]!;
    if (c === '\\' && i + 1 < path.length) {
      const nx = path[i + 1]!;
      const after = path[i + 2];
      // `\0` alone in a segment (then "/", "[" or the end) is the empty name.
      if (nx === '0' && toks.length === 0 && (after === undefined || after === '/' || after === '[')) {
        i++;
        if (after === '[') toks.push({ c: '', esc: true });
        else out.push({ text: '', name: '' });
        continue;
      }
      toks.push({ c: nx, esc: true });
      i++;
    } else if (c === '/') flush();
    else toks.push({ c, esc: false });
  }
  flush();
  return out;
}

/** Splits a path on unescaped `/` and unescapes segments. Empty segments are dropped. */
export function splitPath(path: string): string[] {
  return parsePath(path).map((s) => s.text);
}

/** `trim()` that keeps whitespace escaped by a backslash at the end ("head\ "). */
function trimAddress(a: string): string {
  let end = a.length;
  while (end > 0 && /\s/.test(a[end - 1]!)) {
    let bs = 0;
    while (end - 2 - bs >= 0 && a[end - 2 - bs] === '\\') bs++;
    if (bs % 2 === 1) break;
    end--;
  }
  return a.slice(0, end).trimStart();
}

/**
 * Short ids for a set of uuids: hyphen-less lowercase prefix of length ≥ 8, extended until unique.
 */
export function computeShortIds(uuids: string[]): { idOf: Map<string, string>; uuidOfId: Map<string, string> } {
  const keyed = uuids.map((u) => ({ u, k: u.toLowerCase().replace(/-/g, '') }));
  keyed.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const idOf = new Map<string, string>();
  const uuidOfId = new Map<string, string>();
  const lcp = (a: string, b: string) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };
  for (let i = 0; i < keyed.length; i++) {
    const { u, k } = keyed[i]!;
    const prev = i > 0 ? lcp(k, keyed[i - 1]!.k) : 0;
    const next = i < keyed.length - 1 ? lcp(k, keyed[i + 1]!.k) : 0;
    const len = Math.max(ID_MIN, Math.max(prev, next) + 1);
    const id = len >= k.length ? k : k.slice(0, len);
    idOf.set(u, id);
    uuidOfId.set(id, u);
  }
  return { idOf, uuidOfId };
}

function globSegToRegex(seg: string): RegExp | '**' {
  if (seg === '**') return '**';
  const re = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`);
}

function globMatch(pat: Array<RegExp | '**'>, pi: number, segs: string[], names: string[], si: number): boolean {
  if (pi === pat.length) return si === segs.length;
  const p = pat[pi]!;
  if (p === '**') {
    for (let k = si; k <= segs.length; k++) if (globMatch(pat, pi + 1, segs, names, k)) return true;
    return false;
  }
  if (si >= segs.length) return false;
  if (!p.test(segs[si]!) && !p.test(names[si]!)) return false;
  return globMatch(pat, pi + 1, segs, names, si + 1);
}
