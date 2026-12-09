/**
 * Model store: cached loading, atomic saving, listing, history and the confined texture reader.
 * Every path goes through the {@link PathGuard}; parse limits are enforced before heavy work.
 * With several roots the store serves all of them: one parse cache keyed by realpath, one history
 * folder per root (`<root>/.bbmcp/history`), and listing runs per root.
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, type Stats } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import type { ParseLimits } from '../bbmodel/parse.js';
import { BbmcpError, revisionMismatch } from '../contract/errors.js';
import { ModelDoc } from '../doc/model-doc.js';
import { base64ToBytes, readPngSize } from '../image/index.js';
import { compileGlob } from './glob.js';
import { fsError, readFileCapped, writeFileAtomic } from './fs-util.js';
import { HistoryStore } from './history.js';
import type { GuardRoot, PathGuard } from './path-guard.js';

export interface ModelStoreOptions {
  /** Max .bbmodel / PNG / JSON file size read, bytes. Default 32 MiB. */
  maxFileBytes?: number;
  /** Parse caps forwarded to ModelDoc.parse. */
  parseLimits?: Partial<ParseLimits>;
  /** Max width/height of any texture (declared or embedded PNG), checked before decoding. Default 4096. */
  maxTextureSize?: number;
  /** Snapshots kept per model in <its root>/.bbmcp/history. Default 20. */
  historyLimit?: number;
  /** Total size cap of a model's history folder, bytes. Default 64 MiB (oldest dropped first). */
  historyMaxBytes?: number;
}

export interface LoadedModel {
  doc: ModelDoc;
  /** Absolute realpath. */
  abs: string;
  /** Result path: root-relative with forward slashes, prefixed `@<name>/` for a non-primary root (see PathGuard.toRelative). */
  rel: string;
  revision: string;
  mtimeMs: number;
  size: number;
}

export interface HistoryEntry {
  revision: string;
  /** ISO time of the snapshot. */
  time: string;
  summary?: string;
  bytes: number;
}

/**
 * Loads and saves models under a PathGuard. Stateless from the protocol's point of view: the cache
 * is an optimization keyed by realpath and checked against the SHA-1 of the bytes on disk (every
 * load reads the file; only the parse is reused) and may be dropped at any time.
 */
export interface ModelStore {
  readonly guard: PathGuard;
  /**
   * Loads (or returns the cached) document. The returned doc is SHARED with the cache: callers
   * must `clone()` before mutating (the op engines already do).
   * @throws PATH_OUTSIDE_ROOT | FILE_NOT_FOUND | LIMIT_EXCEEDED | PARSE_ERROR | UNSUPPORTED
   */
  load(file: string): Promise<LoadedModel>;
  /**
   * Saves atomically (write `<file>.<rand>.tmp` in the same folder, fsync, rename; on Windows
   * retry rename on EPERM/EBUSY a few times). Before overwriting, snapshots the CURRENT file into
   * history (with `summary`). `ifRevision`: compare with the revision of the file on disk →
   * REVISION_MISMATCH. `createOnly`: FILE_EXISTS if present (model_create without overwrite).
   * Updates the cache with `doc` BY REFERENCE: after `save`, `doc` is shared with the cache and the
   * caller must not mutate it (clone first, as the op engines do). Returns the new revision. Saves of one file are serialized
   * within the process; there is no cross-process locking (use `ifRevision`).
   * @throws PATH_OUTSIDE_ROOT | WRITE_FORBIDDEN | REVISION_MISMATCH | FILE_EXISTS | LIMIT_EXCEEDED | IO_ERROR
   */
  save(file: string, doc: ModelDoc, opts?: { ifRevision?: string; summary?: string; createOnly?: boolean }): Promise<{ revision: string; rel: string; bytes: number }>;
  /**
   * Writes non-model output (PNG, JSON) atomically through the guard. Existing files are only
   * replaced with `overwrite: true` (FILE_EXISTS otherwise); replacing a `.bbmodel` snapshots it.
   */
  writeFile(file: string, bytes: Uint8Array, opts?: { overwrite?: boolean }): Promise<{ rel: string; bytes: number }>;
  /** Reads any file through the guard with the size cap. */
  readFile(file: string): Promise<Uint8Array>;
  /**
   * Lists files matching a glob (default "**\/*.bbmodel") under the roots, skipping `.bbmcp`,
   * `node_modules`, dot-folders and symlinks/junctions; paginated with an opaque cursor. The glob
   * runs against each root's own relative paths; with several roots a glob starting with `@name/`
   * restricts the search to that root. Sorted by root (primary first), then path; `rel` is the
   * result path (prefixed `@name/` for non-primary roots). A folder that is another root's folder
   * (nested roots) is left to that root, so a file is listed once.
   */
  list(glob: string, limit: number, cursor?: string): Promise<{ files: Array<{ rel: string; bytes: number; modified: string }>; nextCursor?: string }>;
  /**
   * History snapshots of a model, newest first. A model whose file was deleted still lists its
   * snapshots (FILE_NOT_FOUND only when there are none).
   */
  history(file: string, limit: number): Promise<HistoryEntry[]>;
  /**
   * Removes the history folders of models found missing for more than `maxAgeMs` (see
   * HistoryStore.pruneOrphans); 0 and nothing touched when the guard is read-only. Best-effort.
   */
  pruneOrphanHistory(maxAgeMs: number): Promise<number>;
  /**
   * Restores a snapshot (the current content is snapshotted first, so a revert can be reverted).
   * @throws NOT_FOUND (unknown revision, candidates = recent revisions)
   */
  revert(file: string, revision: string): Promise<{ revision: string; revertedFrom: string }>;
  /**
   * Parses a history snapshot without restoring it (model_render compare:"previous").
   * @throws NOT_FOUND (unknown revision, candidates = recent revisions) | PARSE_ERROR
   */
  snapshot(file: string, revision: string): Promise<ModelDoc>;
  /**
   * Synchronous root-confined reader for external textures (`relative_path` resolved against the
   * model folder, else `path`); returns undefined if missing, outside root or too large.
   */
  externalTextureReader(modelAbs: string): (tex: { path?: string; relative_path?: string }) => Uint8Array | undefined;
}

const MIB = 1024 * 1024;
const MAX_CACHE_ENTRIES = 32;
const MAX_CACHE_FILE_BYTES = 128 * MIB;
const MAX_LIST_SCANNED = 200_000;
const MAX_LIST_PAGE = 1000;
const TEXTURE_EXTENSIONS = new Set(['.png']);
/** 24 PNG bytes (signature + IHDR width/height) = 32 base64 characters. */
const PNG_HEADER_B64_CHARS = 32;

interface CacheEntry {
  loaded: LoadedModel;
  /** SHA-1 of the file bytes `loaded` was parsed from (or saved as). */
  digest: string;
}

const positive = (name: string, v: number): number => {
  if (!Number.isFinite(v) || v < 0) throw new BbmcpError('INVALID_ARGUMENT', `${name} must be a non-negative number.`);
  return Math.floor(v);
};

const digestOf = (bytes: Uint8Array): string => createHash('sha1').update(bytes).digest('hex');

/** Creates a ModelStore. History lives in `<root>/.bbmcp/history/<sha1-of-rel>/<time>-<revision>.bbmodel` + index.json. */
export function createModelStore(guard: PathGuard, opts: ModelStoreOptions = {}): ModelStore {
  const maxFileBytes = positive('maxFileBytes', opts.maxFileBytes ?? 32 * MIB);
  const maxTextureSize = positive('maxTextureSize', opts.maxTextureSize ?? 4096);
  const parseLimits: Partial<ParseLimits> = { maxBytes: maxFileBytes, ...opts.parseLimits };
  const historyLimits = {
    count: positive('historyLimit', opts.historyLimit ?? 20),
    bytes: positive('historyMaxBytes', opts.historyMaxBytes ?? 64 * MIB),
  };
  const histories = new Map<string, HistoryStore>(guard.roots.map((r) => [r.root, new HistoryStore(guard, r, historyLimits)]));
  /** The history store of the root that owns `abs`, and `abs` relative to that root (the history key). */
  const historyOf = (abs: string): { history: HistoryStore; key: string } => {
    const at = guard.locate(abs);
    return { history: histories.get(at.root.root)!, key: at.rel };
  };

  const fold = (s: string): string => (guard.caseInsensitive ? s.toLowerCase() : s);

  // ---------------------------------------------------------------- cache and locks
  const cache = new Map<string, CacheEntry>();
  let cachedBytes = 0;

  const cacheDrop = (abs: string): void => {
    const old = cache.get(abs);
    if (old) {
      cachedBytes -= old.loaded.size;
      cache.delete(abs);
    }
  };
  const cachePut = (loaded: LoadedModel, digest: string): void => {
    cacheDrop(loaded.abs);
    cache.set(loaded.abs, { loaded, digest });
    cachedBytes += loaded.size;
    for (const key of cache.keys()) {
      if (cache.size <= MAX_CACHE_ENTRIES && cachedBytes <= MAX_CACHE_FILE_BYTES) break;
      if (key !== loaded.abs) cacheDrop(key);
    }
  };

  const locks = new Map<string, Promise<void>>();
  /** Runs `fn` after every earlier task on the same file (save/revert/write must not interleave). */
  const withLock = async <T>(abs: string, fn: () => Promise<T>): Promise<T> => {
    const key = fold(abs);
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = previous.then(() => mine);
    locks.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === tail) locks.delete(key);
    }
  };

  // ---------------------------------------------------------------- checks
  /** Texture dimension caps, from the declared size and from the embedded PNG header (no inflate). */
  const checkTextures = (doc: ModelDoc, rel: string): void => {
    for (const t of doc.textures()) {
      const tooBig = (w: number, h: number, kind: string): BbmcpError =>
        new BbmcpError('LIMIT_EXCEEDED', `Texture "${t.name}" in ${rel} is ${w}x${h} (${kind}); the maximum is ${maxTextureSize} px per side.`);
      if (t.width > maxTextureSize || t.height > maxTextureSize) throw tooBig(t.width, t.height, 'declared size');
      const source = t.data.source;
      if (typeof source !== 'string' || !source.startsWith('data:')) continue;
      const comma = source.indexOf(',');
      if (comma < 0 || !/^data:image\/png[;,]/.test(source)) continue;
      try {
        const { width, height } = readPngSize(base64ToBytes(source.slice(comma + 1, comma + 1 + PNG_HEADER_B64_CHARS)));
        if (width > maxTextureSize || height > maxTextureSize) throw tooBig(width, height, 'embedded PNG');
      } catch (e) {
        if (e instanceof BbmcpError && e.code === 'LIMIT_EXCEEDED') throw e;
        // Not a readable PNG header: the texture is reported as invalid when decoded, not here.
      }
    }
  };

  const checkSize = (bytes: Uint8Array, rel: string): void => {
    if (bytes.length > maxFileBytes) {
      throw new BbmcpError('LIMIT_EXCEEDED', `Refusing to write ${rel}: ${bytes.length} bytes exceeds the ${maxFileBytes}-byte file cap.`, {
        hint: 'Reduce the model or raise --max-file-mb.',
      });
    }
  };

  // ---------------------------------------------------------------- load
  /**
   * The model in `bytes`, just read from `abs`: the cached parse when the bytes are those it came
   * from, else a new parse (cached). Not a stat check: on Windows the ctime only moves with the
   * system clock, so a same-size replacement that keeps the mtime can leave every stat field as it
   * was (D-FIX-CACHE-CONTENT).
   */
  const fromBytes = (abs: string, rel: string, bytes: Uint8Array, st: Stats): LoadedModel => {
    const digest = digestOf(bytes);
    const hit = cache.get(abs);
    if (hit?.digest === digest) {
      const loaded = hit.loaded.mtimeMs === st.mtimeMs ? hit.loaded : { ...hit.loaded, mtimeMs: st.mtimeMs };
      cachePut(loaded, digest); // also refreshes recency
      return loaded;
    }
    const doc = ModelDoc.parse(bytes, parseLimits);
    checkTextures(doc, rel);
    const loaded: LoadedModel = { doc, abs, rel, revision: doc.revision(), mtimeMs: st.mtimeMs, size: st.size };
    cachePut(loaded, digest);
    return loaded;
  };

  const loadAbs = async (abs: string): Promise<LoadedModel> => {
    const rel = guard.toRelative(abs);
    const { bytes, stat: read } = await readFileCapped(abs, maxFileBytes, rel);
    return fromBytes(abs, rel, bytes, read);
  };

  // ---------------------------------------------------------------- commit (save / write / revert)
  /** Snapshots the file currently at `abs`, if any, under `rel`. */
  const snapshotCurrent = async (abs: string, rel: string, summary: string | undefined): Promise<void> => {
    let current;
    try {
      current = await readFileCapped(abs, maxFileBytes, rel);
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'FILE_NOT_FOUND') return;
      throw e;
    }
    let revision: string;
    try {
      revision = fromBytes(abs, rel, current.bytes, current.stat).revision;
    } catch (e) {
      if (!(e instanceof BbmcpError)) throw e;
      revision = digestOf(current.bytes).slice(0, 12); // unparsable: keep it anyway
    }
    const at = historyOf(abs);
    await at.history.add(at.key, current.bytes, revision, summary);
  };

  const statIfExists = async (abs: string, rel: string) => {
    try {
      const st = await stat(abs);
      if (!st.isFile()) throw new BbmcpError('INVALID_ARGUMENT', `${rel} exists and is not a regular file.`);
      return st;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw fsError(e, rel);
    }
  };

  const fileExists = (rel: string): BbmcpError =>
    new BbmcpError('FILE_EXISTS', `${rel} already exists.`, { hint: 'Pass overwrite: true to replace it, or choose another file name.' });

  return {
    guard,

    async load(file) {
      return loadAbs(await guard.resolveRead(file));
    },

    async save(file, doc, saveOpts = {}) {
      const abs = await guard.resolveWrite(file);
      const rel = guard.toRelative(abs);
      const bytes = new TextEncoder().encode(doc.serialize());
      checkSize(bytes, rel);
      checkTextures(doc, rel);
      const revision = doc.revision();
      return withLock(abs, async () => {
        const existing = await statIfExists(abs, rel);
        if (existing && saveOpts.createOnly) throw fileExists(rel);
        if (saveOpts.ifRevision !== undefined) {
          if (!existing) throw new BbmcpError('FILE_NOT_FOUND', `${rel} does not exist, so revision ${saveOpts.ifRevision} cannot match.`);
          const current = (await loadAbs(abs)).revision;
          if (current !== saveOpts.ifRevision) {
            throw revisionMismatch(current, saveOpts.ifRevision, rel);
          }
        }
        // The snapshot holds the state BEFORE this save, so its label says so (agent-UX F8).
        if (existing) await snapshotCurrent(abs, rel, saveOpts.summary ? `Before ${saveOpts.summary}` : undefined);
        await writeFileAtomic(abs, bytes, rel);
        const st = await stat(abs);
        cachePut({ doc, abs, rel, revision, mtimeMs: st.mtimeMs, size: st.size }, digestOf(bytes));
        return { revision, rel, bytes: bytes.length };
      });
    },

    async writeFile(file, bytes, writeOpts = {}) {
      const abs = await guard.resolveWrite(file);
      const rel = guard.toRelative(abs);
      checkSize(bytes, rel);
      return withLock(abs, async () => {
        const existing = await statIfExists(abs, rel);
        if (existing && !writeOpts.overwrite) throw fileExists(rel);
        if (existing && extname(abs).toLowerCase() === '.bbmodel') await snapshotCurrent(abs, rel, 'Before overwrite');
        await writeFileAtomic(abs, bytes, rel);
        cacheDrop(abs);
        return { rel, bytes: bytes.length };
      });
    },

    async readFile(file) {
      const abs = await guard.resolveRead(file);
      return (await readFileCapped(abs, maxFileBytes, guard.toRelative(abs))).bytes;
    },

    async list(glob, limit, cursor) {
      const multi = guard.roots.length > 1;
      // With several roots, a leading "@name/" restricts the search to that root.
      let only: GuardRoot | undefined;
      let pattern = glob;
      if (multi && pattern.startsWith('@')) {
        const cut = pattern.search(/[\\/]/);
        const name = pattern.slice(1, cut < 0 ? pattern.length : cut);
        only = guard.rootByName(name);
        if (!only) throw guard.unknownRoot(name, glob);
        pattern = cut < 0 ? '' : pattern.slice(cut + 1);
      }
      const compiled = compileGlob(pattern, guard.caseInsensitive);
      const searched = only ? [only] : guard.roots;
      const pageSize = Math.max(1, Math.min(MAX_LIST_PAGE, Number.isFinite(limit) ? Math.floor(limit) : 100));
      const after = cursor === undefined ? undefined : decodeCursor(cursor, guard);
      const skipped = (name: string): boolean => name.startsWith('.') || fold(name) === 'node_modules';

      const matches: Array<{ idx: number; rel: string }> = [];
      let scanned = 0;
      for (const root of searched) {
        const idx = guard.roots.indexOf(root);
        let startAbs = root.root;
        if (compiled.prefix.length) {
          if (compiled.prefix.some(skipped)) continue;
          try {
            startAbs = await guard.resolveReadIn(root, compiled.prefix.join('/'));
          } catch (e) {
            if (e instanceof BbmcpError) {
              if (e.code === 'FILE_NOT_FOUND') continue;
              // One root with a hostile link must not hide the files of the others.
              if (e.code === 'PATH_OUTSIDE_ROOT' && searched.length > 1) continue;
            }
            throw e;
          }
          // A prefix folder that belongs to a nested root is listed by that root, not by this one.
          if (guard.locate(startAbs).root.root !== root.root) continue;
        }

        const pending = [startAbs];
        while (pending.length) {
          const dir = pending.pop()!;
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            continue; // unreadable folder: skip it
          }
          for (const ent of entries) {
            if (++scanned > MAX_LIST_SCANNED) {
              throw new BbmcpError('LIMIT_EXCEEDED', `More than ${MAX_LIST_SCANNED} entries scanned.`, { hint: 'Use a more specific glob such as "models/**/*.bbmodel".' });
            }
            // Symlinks and junctions are neither folders nor files here. But on Windows, libuv's
            // directory listing marks EVERY reparse point as a link, including cloud files and
            // folders (OneDrive Files On-Demand) that lstat, like the path guard, sees as plain
            // files and folders: ask lstat for those.
            let kind = ent.isDirectory() ? 'dir' : ent.isFile() ? 'file' : undefined;
            if (ent.isSymbolicLink()) {
              const st = await lstat(join(dir, ent.name)).catch(() => undefined);
              kind = st && !st.isSymbolicLink() ? (st.isDirectory() ? 'dir' : st.isFile() ? 'file' : undefined) : undefined;
            }
            if (kind === 'dir') {
              if (skipped(ent.name)) continue;
              const child = join(dir, ent.name);
              // A folder owned by a deeper root (nested roots) is that root's business.
              if (multi && guard.locate(child).root.root !== root.root) continue;
              pending.push(child);
            } else if (kind === 'file') {
              const rel = guard.locate(join(dir, ent.name)).rel;
              if (!compiled.test(rel)) continue;
              if (after !== undefined && !(idx > after.idx || (idx === after.idx && rel > after.rel))) continue;
              matches.push({ idx, rel });
            }
          }
        }
      }
      matches.sort((a, b) => a.idx - b.idx || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
      const page = matches.slice(0, pageSize);
      const files: Array<{ rel: string; bytes: number; modified: string }> = [];
      for (const m of page) {
        const root = guard.roots[m.idx]!;
        try {
          const st = await stat(join(root.root, ...m.rel.split('/')));
          files.push({ rel: guard.toDisplay(root, m.rel), bytes: st.size, modified: st.mtime.toISOString() });
        } catch {
          // vanished between scan and stat
        }
      }
      const last = page[page.length - 1];
      return matches.length > pageSize && last !== undefined
        ? { files, nextCursor: Buffer.from(guard.toDisplay(guard.roots[last.idx]!, last.rel), 'utf8').toString('base64url') }
        : { files };
    },

    async history(file, limit) {
      let abs: string;
      let missing: BbmcpError | undefined;
      try {
        abs = await guard.resolveRead(file);
      } catch (e) {
        if (!(e instanceof BbmcpError) || e.code !== 'FILE_NOT_FOUND') throw e;
        missing = e;
        abs = await guard.resolveMissing(file);
      }
      const at = historyOf(abs);
      const entries = await at.history.list(at.key);
      if (missing && entries.length === 0) throw missing;
      return entries.slice(0, Math.max(0, Math.floor(limit)));
    },

    async pruneOrphanHistory(maxAgeMs) {
      let n = 0;
      for (const h of histories.values()) n += await h.pruneOrphans(maxAgeMs);
      return n;
    },

    async snapshot(file, revision) {
      const abs = await guard.resolveRead(file);
      const rel = guard.toRelative(abs);
      const at = historyOf(abs);
      const found = await at.history.read(at.key, revision);
      if (!('bytes' in found)) {
        throw new BbmcpError('NOT_FOUND', `No history snapshot with revision "${revision}" for ${rel}.`, {
          hint: 'Call model_history with action "list" to see the available revisions.',
          candidates: found.recent,
        });
      }
      const doc = ModelDoc.parse(found.bytes, parseLimits);
      checkTextures(doc, rel);
      return doc;
    },

    async revert(file, revision) {
      const abs = await guard.resolveWrite(file);
      const rel = guard.toRelative(abs);
      const at = historyOf(abs);
      return withLock(abs, async () => {
        const found = await at.history.read(at.key, revision);
        if (!('bytes' in found)) {
          throw new BbmcpError('NOT_FOUND', `No history snapshot with revision "${revision}" for ${rel}.`, {
            hint: 'Call model_history with action "list" to see the available revisions.',
            candidates: found.recent,
          });
        }
        const doc = ModelDoc.parse(found.bytes, parseLimits);
        checkTextures(doc, rel);
        let revertedFrom = 'none';
        if (await statIfExists(abs, rel)) {
          try {
            revertedFrom = (await loadAbs(abs)).revision;
          } catch (e) {
            if (!(e instanceof BbmcpError)) throw e;
            revertedFrom = 'unreadable';
          }
          if (revertedFrom === revision) return { revision, revertedFrom };
          await snapshotCurrent(abs, rel, `Before revert to ${revision}`);
        }
        await writeFileAtomic(abs, found.bytes, rel);
        const st = await stat(abs);
        const restored = doc.revision();
        cachePut({ doc, abs, rel, revision: restored, mtimeMs: st.mtimeMs, size: st.size }, digestOf(found.bytes));
        return { revision: restored, revertedFrom };
      });
    },

    externalTextureReader(modelAbs) {
      const folder = dirname(modelAbs);
      const readConfined = (candidate: string): Uint8Array | undefined => {
        let abs: string;
        try {
          abs = guard.resolveReadSync(candidate);
        } catch {
          return undefined;
        }
        if (!TEXTURE_EXTENSIONS.has(extname(abs).toLowerCase())) return undefined;
        let fd: number | undefined;
        try {
          fd = openSync(abs, 'r');
          const st = fstatSync(fd);
          if (!st.isFile() || st.size > maxFileBytes) return undefined;
          const buf = new Uint8Array(st.size);
          let filled = 0;
          while (filled < st.size) {
            const n = readSync(fd, buf, filled, st.size - filled, filled);
            if (n === 0) break;
            filled += n;
          }
          return filled === st.size ? buf : buf.subarray(0, filled);
        } catch {
          return undefined;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      };
      return (tex) => {
        for (const candidate of [tex.relative_path, tex.path]) {
          if (typeof candidate !== 'string' || candidate === '') continue;
          if (candidate.includes('\0')) continue;
          const bytes = readConfined(resolve(folder, candidate));
          if (bytes) return bytes;
        }
        return undefined;
      };
    },
  };
}

/**
 * Decodes a list cursor (the result path of the last file of the previous page) into the position
 * after which the next page starts: the root's index and the root-relative path.
 */
function decodeCursor(cursor: string, guard: PathGuard): { idx: number; rel: string } {
  const invalid = (): BbmcpError =>
    new BbmcpError('INVALID_ARGUMENT', 'Invalid cursor.', { hint: 'Pass the nextCursor value from the previous model_list call.' });
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  if (text === '' || Buffer.from(text, 'utf8').toString('base64url') !== cursor) throw invalid();
  if (guard.roots.length < 2) return { idx: 0, rel: text };
  if (text.startsWith('@')) {
    const cut = text.indexOf('/');
    const root = guard.rootByName(text.slice(1, cut < 0 ? text.length : cut));
    if (!root) throw invalid();
    return { idx: guard.roots.indexOf(root), rel: cut < 0 ? '' : text.slice(cut + 1) };
  }
  return { idx: 0, rel: text.startsWith('./') ? text.slice(2) : text };
}
