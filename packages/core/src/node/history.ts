/**
 * Per-model snapshot history under `<root>/.bbmcp/history/<sha1-of-rel>/`.
 *
 * Layout: one file per snapshot named `<stamp>-<revision>.bbmodel` (stamp = compact UTC ISO time,
 * so names sort chronologically) plus `index.json` holding the optional summaries. The directory
 * listing is the source of truth: a lost or corrupt index only loses summaries.
 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { BbmcpError } from '../contract/errors.js';
import { fsError, writeFileAtomic } from './fs-util.js';
import { PRIVATE_DIR, type GuardRoot, type PathGuard } from './path-guard.js';
import type { HistoryEntry } from './model-store.js';

const FILE_RE = /^(\d{8}T\d{6}\.\d{3}Z)-([0-9a-f]+)\.bbmodel$/;
const INDEX_FILE = 'index.json';
const KEY_RE = /^[0-9a-f]{40}$/;

interface Entry extends HistoryEntry {
  file: string;
}

/** Snapshot limits for one model. */
export interface HistoryLimits {
  /** Max snapshots kept (oldest dropped first); 0 disables history. */
  count: number;
  /** Max total bytes of the snapshots (oldest dropped first). */
  bytes: number;
}

let lastStamp = 0;

/** Strictly increasing millisecond clock, so two snapshots in the same millisecond keep their order. */
function uniqueNow(): Date {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return new Date(lastStamp);
}

const stampOf = (d: Date): string => d.toISOString().replace(/[-:]/g, '');

const timeOf = (stamp: string): string =>
  `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13)}`;

/** Snapshot store of ONE root of a guard (history lives in `<that root>/.bbmcp/history`, keyed by the root-relative path). */
export class HistoryStore {
  constructor(
    private readonly guard: PathGuard,
    private readonly root: GuardRoot,
    private readonly limits: HistoryLimits,
  ) {}

  private keyOf(rel: string): string {
    return createHash('sha1').update(rel).digest('hex');
  }

  /**
   * Returns `<root>/.bbmcp/history/<key>` after proving that every component is a plain folder
   * (not a symlink or junction) and that the folder's realpath is exactly that path (SEC-1). With
   * `create`, missing components are created ONE AT A TIME, each only after its parent passed the
   * check, so nothing is ever created, written, pruned or read through a link. Without `create`, a
   * missing component means "no history yet" (undefined).
   * @throws BbmcpError IO_ERROR when a component is a link, a file, or resolves elsewhere.
   */
  private async checkedDir(rel: string, create: boolean): Promise<string | undefined> {
    const key = this.keyOf(rel);
    const parts = [PRIVATE_DIR, 'history', key];
    let cur = this.root.root;
    try {
      for (const part of parts) {
        cur = join(cur, part);
        let st;
        try {
          st = await lstat(cur);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          if (!create) return undefined;
          try {
            await mkdir(cur);
          } catch (e2) {
            if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw e2;
          }
          st = await lstat(cur);
        }
        if (st.isSymbolicLink()) throw new Error(`${parts.slice(0, parts.indexOf(part) + 1).join('/')} is a link`);
        if (!st.isDirectory()) throw new Error(`${parts.slice(0, parts.indexOf(part) + 1).join('/')} is not a folder`);
      }
      // Belt and braces: the canonical path must be exactly the expected one (catches reparse
      // points lstat does not report as links, and 8.3/case tricks).
      const real = await realpath(cur);
      const at = this.guard.locate(real);
      if (at.root.root !== this.root.root || at.rel !== parts.join('/')) throw new Error(`${PRIVATE_DIR} resolves outside its expected place`);
      return cur;
    } catch (e) {
      if (e instanceof BbmcpError) {
        if (e.code !== 'PATH_OUTSIDE_ROOT') throw e;
      }
      throw new BbmcpError('IO_ERROR', `The history folder is unusable: ${(e as Error).message}`, {
        hint: `Delete or fix "${PRIVATE_DIR}" under the root (links are refused).`,
      });
    }
  }

  private async readSummaries(dir: string): Promise<Record<string, string>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(dir, INDEX_FILE), 'utf8'));
      const s = (parsed as { summaries?: unknown } | null)?.summaries;
      return s && typeof s === 'object' && !Array.isArray(s) ? (s as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private async entries(dir: string, summariesOut?: { value: Record<string, string> }): Promise<Entry[]> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw fsError(e, 'the history folder');
    }
    const summaries = await this.readSummaries(dir);
    if (summariesOut) summariesOut.value = summaries;
    const out: Entry[] = [];
    for (const file of names) {
      const m = FILE_RE.exec(file);
      if (!m) continue;
      let bytes: number;
      try {
        bytes = (await stat(join(dir, file))).size;
      } catch {
        continue;
      }
      const summary = summaries[file];
      out.push({ file, revision: m[2]!, time: timeOf(m[1]!), bytes, ...(typeof summary === 'string' ? { summary } : {}) });
    }
    return out.sort((a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  }

  /** Snapshots of `rel`, newest first. */
  async list(rel: string): Promise<HistoryEntry[]> {
    const dir = await this.checkedDir(rel, false);
    if (!dir) return [];
    return (await this.entries(dir)).map(({ file: _file, ...entry }) => entry);
  }

  /** Revision of the newest snapshot, if any. */
  async latestRevision(rel: string): Promise<string | undefined> {
    const dir = await this.checkedDir(rel, false);
    return dir ? (await this.entries(dir))[0]?.revision : undefined;
  }

  /** Bytes of the newest snapshot carrying `revision`, or recent revisions (for NOT_FOUND candidates). */
  async read(rel: string, revision: string): Promise<{ bytes: Uint8Array } | { recent: string[] }> {
    const dir = await this.checkedDir(rel, false);
    const all = dir ? await this.entries(dir) : [];
    const hit = all.find((e) => e.revision === revision);
    if (!dir || !hit) return { recent: all.slice(0, 5).map((e) => e.revision) };
    try {
      const file = join(dir, hit.file);
      if (!(await lstat(file)).isFile()) throw new Error('the snapshot is not a regular file (links are refused)');
      return { bytes: new Uint8Array(await readFile(file)) };
    } catch (e) {
      throw fsError(e, 'the history snapshot');
    }
  }

  /**
   * Stores `bytes` as a snapshot of `rel` (skipped when the newest snapshot already has this
   * revision, or when `bytes` alone exceed the byte limit), then enforces the count and byte limits, oldest first.
   */
  async add(rel: string, bytes: Uint8Array, revision: string, summary: string | undefined): Promise<void> {
    if (this.limits.count <= 0) return;
    // A snapshot larger than the byte cap can never be kept: skip it and leave the existing
    // snapshots alone (the trim below would otherwise pop every one of them, then the new file).
    if (bytes.length > this.limits.bytes) return;
    const dir = (await this.checkedDir(rel, true))!;
    const read = { value: {} as Record<string, string> };
    const existing = await this.entries(dir, read);
    if (existing[0]?.revision === revision) return;

    const file = `${stampOf(uniqueNow())}-${revision}.bbmodel`;
    // History is best-effort: atomic (no torn snapshot) but not fsynced, which keeps a save's cost
    // close to one durable write (the model file itself is always fsynced).
    await writeFileAtomic(join(dir, file), bytes, 'a history snapshot', { durable: false });
    const kept = [{ file, bytes: bytes.length }, ...existing].slice(0, this.limits.count);
    let total = kept.reduce((n, e) => n + e.bytes, 0);
    while (kept.length > 0 && total > this.limits.bytes) total -= kept.pop()!.bytes;
    const keptNames = new Set(kept.map((e) => e.file));
    for (const e of [{ file }, ...existing]) {
      if (!keptNames.has(e.file)) await rm(join(dir, e.file), { force: true });
    }

    const summaries = read.value;
    const next: Record<string, string> = {};
    for (const name of keptNames) {
      const s = name === file ? summary : summaries[name];
      if (typeof s === 'string') next[name] = s;
    }
    await writeFileAtomic(join(dir, INDEX_FILE), new TextEncoder().encode(JSON.stringify({ version: 1, path: rel, summaries: next }, null, 1)), 'the history index', { durable: false });
  }

  /**
   * Removes the history folders of this root that belong to a model found missing for more than
   * `maxAgeMs` (D-IMP-HISTORY-ORPHANS). The first pass that finds a model gone records `missingSince`
   * in its index (a later pass that finds it back clears it); a folder is removed once that time and
   * the stamp of its newest snapshot are both older than `maxAgeMs`. Best-effort: every error is
   * swallowed. Only `<root>/.bbmcp/history/<40 hex>` folders that are plain folders (never links)
   * and whose `index.json` records the model's root-relative path (hash-checked) are considered;
   * folders from older versions (no recorded path) are never touched. Inside a folder only the
   * snapshot files and `index.json` are deleted, then the empty folder; nothing is followed or
   * removed recursively.
   * @returns the number of folders removed.
   */
  async pruneOrphans(maxAgeMs: number, now: number = Date.now(), maxFolders = 5000): Promise<number> {
    if (this.guard.readOnly) return 0;
    let removed = 0;
    try {
      let base = this.root.root;
      for (const part of [PRIVATE_DIR, 'history']) {
        base = join(base, part);
        const st = await lstat(base);
        if (st.isSymbolicLink() || !st.isDirectory()) return 0;
      }
      const real = await realpath(base);
      const at = this.guard.locate(real);
      if (at.root.root !== this.root.root || at.rel !== `${PRIVATE_DIR}/history`) return 0;
      const keys = (await readdir(base)).filter((k) => KEY_RE.test(k)).slice(0, maxFolders);
      for (const key of keys) {
        try {
          if (await this.pruneOne(join(base, key), key, maxAgeMs, now)) removed++;
        } catch {
          // best-effort
        }
      }
    } catch {
      // best-effort
    }
    return removed;
  }

  private async pruneOne(dir: string, key: string, maxAgeMs: number, now: number): Promise<boolean> {
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const indexFile = join(dir, INDEX_FILE);
    const ist = await lstat(indexFile);
    if (!ist.isFile() || ist.size > 4 * 1024 * 1024) return false;
    const parsed: unknown = JSON.parse(await readFile(indexFile, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const index = parsed as { path?: unknown; missingSince?: unknown };
    const rel = index.path;
    if (typeof rel !== 'string' || rel === '' || this.keyOf(rel) !== key) return false;
    const writeIndex = (value: object): Promise<void> =>
      writeFileAtomic(indexFile, new TextEncoder().encode(JSON.stringify(value, null, 1)), 'the history index', { durable: false });
    // The model must be provably gone: only FILE_NOT_FOUND counts (any other refusal keeps the folder).
    try {
      await this.guard.resolveReadIn(this.root, rel);
      if (index.missingSince !== undefined) {
        // Back again (restored or copied in): forget when it was found missing.
        const { missingSince: _gone, ...rest } = index;
        await writeIndex(rest);
      }
      return false;
    } catch (e) {
      if (!(e instanceof BbmcpError) || e.code !== 'FILE_NOT_FOUND') return false;
    }
    // The deletion time is unknown: the age counts from the first start that found the model gone,
    // so a model deleted today stays restorable for maxAgeMs however old its last snapshot is.
    const since = index.missingSince;
    if (typeof since !== 'number' || !Number.isFinite(since) || since > now) {
      await writeIndex({ ...index, missingSince: now });
      return false;
    }
    if (now - since <= maxAgeMs) return false;
    const snapshots = (await readdir(dir)).filter((f) => FILE_RE.test(f));
    let newest = 0;
    for (const f of snapshots) {
      const m = FILE_RE.exec(f)!;
      const t = Date.parse(timeOf(m[1]!));
      if (!Number.isFinite(t)) return false;
      newest = Math.max(newest, t);
    }
    if (snapshots.length === 0) newest = st.mtimeMs; // nothing to date it by: the folder's own time
    if (now - newest <= maxAgeMs) return false;
    for (const f of [...snapshots, INDEX_FILE]) {
      const fst = await lstat(join(dir, f));
      if (fst.isFile()) await rm(join(dir, f), { force: true });
    }
    await rmdir(dir); // fails (and is ignored) when something else is inside
    return true;
  }
}
