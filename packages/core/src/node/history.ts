/**
 * Per-model snapshot history under `<root>/.bbmcp/history/<sha1-of-rel>/`.
 *
 * Layout: one file per snapshot named `<stamp>-<revision>.bbmodel` (stamp = compact UTC ISO time,
 * so names sort chronologically) plus `index.json` holding the optional summaries. The directory
 * listing is the source of truth: a lost or corrupt index only loses summaries.
 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { BbmcpError } from '../contract/errors.js';
import { fsError, writeFileAtomic } from './fs-util.js';
import { PRIVATE_DIR, type GuardRoot, type PathGuard } from './path-guard.js';
import type { HistoryEntry } from './model-store.js';

const FILE_RE = /^(\d{8}T\d{6}\.\d{3}Z)-([0-9a-f]+)\.bbmodel$/;
const INDEX_FILE = 'index.json';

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
   * revision), then enforces the count and byte limits, oldest first.
   */
  async add(rel: string, bytes: Uint8Array, revision: string, summary: string | undefined): Promise<void> {
    if (this.limits.count <= 0) return;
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
    await writeFileAtomic(join(dir, INDEX_FILE), new TextEncoder().encode(JSON.stringify({ version: 1, summaries: next }, null, 1)), 'the history index', { durable: false });
  }
}
