import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ModelDoc, type BbModel } from '../../src/index.js';
import { createModelStore, createPathGuard } from '../../src/node/index.js';
import { expectCode, linkDir } from './sandbox.js';
import { allFiles, setup, variant } from './store-helpers.js';

const snapshotFiles = (root: string): string[] => allFiles(join(root, '.bbmcp')).filter((f) => f.endsWith('.bbmodel'));

describe('history', () => {
  it('snapshots the previous content on each overwrite, newest first, with summaries', async () => {
    const { store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2), { summary: 'second' });
    await store.save('m.bbmodel', variant(3), { summary: 'third' });
    const h = await store.history('m.bbmodel', 10);
    expect(h.map((e) => e.revision)).toEqual([variant(2).revision(), variant(1).revision()]);
    expect(h.map((e) => e.summary)).toEqual(['Before third', 'Before second']);
    expect(h[0]!.bytes).toBe(Buffer.byteLength(variant(2).serialize()));
    expect(new Date(h[0]!.time).getTime()).toBeLessThanOrEqual(Date.now());
    expect(h[0]!.time >= h[1]!.time).toBe(true);
    expect(await store.history('m.bbmodel', 1)).toHaveLength(1);
  });
  it('does not snapshot a brand-new file, nor an unchanged resave', async () => {
    const { store } = await setup();
    await store.save('m.bbmodel', variant(1));
    expect(await store.history('m.bbmodel', 10)).toEqual([]);
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(1));
    expect((await store.history('m.bbmodel', 10)).length).toBeLessThanOrEqual(1);
  });
  it('keeps at most historyLimit snapshots, dropping the oldest', async () => {
    const { sb, store } = await setup({ historyLimit: 3 });
    for (let i = 0; i < 8; i++) await store.save('m.bbmodel', variant(i));
    const h = await store.history('m.bbmodel', 50);
    expect(h.map((e) => e.revision)).toEqual([6, 5, 4].map((n) => variant(n).revision()));
    expect(snapshotFiles(sb.root)).toHaveLength(3);
  });
  it('keeps the history folder under historyMaxBytes', async () => {
    const size = Buffer.byteLength(variant(0).serialize());
    const cap = Math.floor(size * 2.5);
    const { sb, store } = await setup({ historyMaxBytes: cap });
    for (let i = 0; i < 6; i++) await store.save('m.bbmodel', variant(i));
    expect(await store.history('m.bbmodel', 50)).toHaveLength(2);
    const total = snapshotFiles(sb.root).reduce((n, f) => n + statSync(f).size, 0);
    expect(total).toBeLessThanOrEqual(cap);
  });
  it('historyLimit 0 disables snapshots', async () => {
    const { sb, store } = await setup({ historyLimit: 0 });
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    expect(await store.history('m.bbmodel', 5)).toEqual([]);
    expect(existsSync(join(sb.root, '.bbmcp'))).toBe(false);
  });
  it('keeps separate histories per file', async () => {
    const { store } = await setup();
    for (const f of ['a.bbmodel', 'sub/a.bbmodel']) {
      await store.save(f, variant(1));
      await store.save(f, variant(2));
    }
    expect(await store.history('a.bbmodel', 9)).toHaveLength(1);
    expect(await store.history('sub/a.bbmodel', 9)).toHaveLength(1);
  });
  it('survives a corrupt index.json (only the summaries are lost)', async () => {
    const { sb, store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2), { summary: 'x' });
    for (const f of allFiles(join(sb.root, '.bbmcp')).filter((p) => p.endsWith('index.json'))) writeFileSync(f, '{{{');
    const h = await store.history('m.bbmodel', 9);
    expect(h).toHaveLength(1);
    expect(h[0]!.summary).toBeUndefined();
  });
  it('refuses to write history through a .bbmcp that escapes the root', async () => {
    const { sb, store } = await setup();
    await store.save('m.bbmodel', variant(1));
    linkDir(sb.outside, join(sb.root, '.bbmcp'));
    await expectCode(store.save('m.bbmodel', variant(2)), 'IO_ERROR');
    expect(readdirSync(sb.outside).sort()).toEqual(['secret.bbmodel', 'secret.png']);
    // The save did not happen without its snapshot.
    expect(readFileSync(join(sb.root, 'm.bbmodel'), 'utf8')).toBe(variant(1).serialize());
  });
  for (const where of ['history', 'key'] as const) {
    it(`refuses a link at .bbmcp/${where === 'history' ? 'history' : 'history/<key>'}: nothing outside is created, replaced, pruned or read (SEC-1)`, async () => {
      const { sb, store } = await setup({ historyLimit: 1 });
      await store.save('m.bbmodel', variant(1));
      await store.save('m.bbmodel', variant(2)); // creates .bbmcp/history/<key>
      const historyDir = join(sb.root, '.bbmcp', 'history');
      const keyDir = join(historyDir, readdirSync(historyDir)[0]!);
      const linkAt = where === 'history' ? historyDir : keyDir;
      rmSync(linkAt, { recursive: true, force: true });
      // Outside folder planted with a precious index.json and a decoy snapshot name.
      writeFileSync(join(sb.outside, 'index.json'), '{"precious":"user data"}');
      writeFileSync(join(sb.outside, '20200101T000000.000Z-aaaaaaaaaaaa.bbmodel'), 'decoy');
      const before = readdirSync(sb.outside).sort();
      linkDir(sb.outside, linkAt);
      await expectCode(store.save('m.bbmodel', variant(3)), 'IO_ERROR');
      await expectCode(store.history('m.bbmodel', 10), 'IO_ERROR');
      expect(readdirSync(sb.outside).sort()).toEqual(before);
      expect(readFileSync(join(sb.outside, 'index.json'), 'utf8')).toBe('{"precious":"user data"}');
      expect(readFileSync(join(sb.root, 'm.bbmodel'), 'utf8')).toBe(variant(2).serialize());
    });
  }
});

describe('revert', () => {
  it('restores a snapshot byte for byte and is itself revertible', async () => {
    const { sb, store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    const v1 = variant(1).revision();
    const out = await store.revert('m.bbmodel', v1);
    expect(out).toEqual({ revision: v1, revertedFrom: variant(2).revision() });
    expect(readFileSync(join(sb.root, 'm.bbmodel'), 'utf8')).toBe(variant(1).serialize());
    expect((await store.load('m.bbmodel')).revision).toBe(v1);
    const back = await store.revert('m.bbmodel', variant(2).revision());
    expect(back).toEqual({ revision: variant(2).revision(), revertedFrom: v1 });
    expect(allFiles(sb.root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
  it('reverting to the current revision is a no-op', async () => {
    const { store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    await store.save('m.bbmodel', variant(1)); // history: v2, v1; current: v1
    const before = await store.history('m.bbmodel', 10);
    const out = await store.revert('m.bbmodel', variant(1).revision());
    expect(out.revision).toBe(out.revertedFrom);
    expect(await store.history('m.bbmodel', 10)).toEqual(before);
  });
  it('reports NOT_FOUND with recent revisions as candidates', async () => {
    const { store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    const e = await expectCode(store.revert('m.bbmodel', 'deadbeef0000'), 'NOT_FOUND');
    expect(e.candidates).toEqual([variant(1).revision()]);
    await expectCode(store.revert('../outside/m.bbmodel', 'x'), 'PATH_OUTSIDE_ROOT');
  });
  it('can restore a model whose file was deleted', async () => {
    const { sb, store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    rmSync(join(sb.root, 'm.bbmodel'));
    const out = await store.revert('m.bbmodel', variant(1).revision());
    expect(out.revertedFrom).toBe('none');
    expect((await store.load('m.bbmodel')).revision).toBe(variant(1).revision());
  });
});

const DAY = 24 * 3600 * 1000;
const stampOf = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, '');

/** The only history key folder of the sandbox. */
const keyDirOf = (root: string): string => {
  const base = join(root, '.bbmcp', 'history');
  return join(base, readdirSync(base)[0]!);
};

/** Renames every snapshot of `dir` so that its stamp is `ageMs` old. */
function ageSnapshots(dir: string, ageMs: number): void {
  let i = 0;
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.bbmodel'))) {
    const rev = /-([0-9a-f]+)\.bbmodel$/.exec(f)![1]!;
    renameSync(join(dir, f), join(dir, `${stampOf(Date.now() - ageMs + i++)}-${rev}.bbmodel`));
  }
}

describe('history: oversized snapshot (D-IMP-HISTORY-ORPHANS 11b)', () => {
  it('writes nothing for a model larger than the byte cap and keeps the older snapshots', async () => {
    const small = Buffer.byteLength(variant(0).serialize());
    const { sb, store } = await setup({ historyMaxBytes: small + 200 });
    const big = ModelDoc.fromModel({ ...variant(3).toJSON(), name: 'x'.repeat(small * 2) } as BbModel);
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    await store.save('m.bbmodel', big); // snapshots v2 (fits)
    const before = await store.history('m.bbmodel', 9);
    expect(before.map((e) => e.revision)).toEqual([variant(2).revision()]);
    await store.save('m.bbmodel', variant(4)); // would snapshot the big model: skipped, v2 kept
    await store.save('m.bbmodel', big); // snapshots v4 (fits): the big one is still never stored
    expect((await store.history('m.bbmodel', 9)).map((e) => e.revision)).toEqual([variant(4).revision()]);
    await store.save('m.bbmodel', variant(5)); // big again: skipped
    expect((await store.history('m.bbmodel', 9)).map((e) => e.revision)).toEqual([variant(4).revision()]);
    expect(snapshotFiles(sb.root)).toHaveLength(1);
  });
});

describe('history: orphan folders (D-IMP-HISTORY-ORPHANS 11c)', () => {
  const orphan = async () => {
    const t = await setup();
    await t.store.save('m.bbmodel', variant(1));
    await t.store.save('m.bbmodel', variant(2));
    return { ...t, dir: keyDirOf(t.sb.root) };
  };
  it('records the model path in the index', async () => {
    const { dir } = await orphan();
    expect(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).path).toBe('m.bbmodel');
  });
  const indexOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as Record<string, unknown>;
  /** Pretends the model was first found missing `ageMs` ago. */
  const missingFor = (dir: string, ageMs: number) => writeFileSync(join(dir, 'index.json'), JSON.stringify({ ...indexOf(dir), missingSince: Date.now() - ageMs }));
  it('removes the folder of a model found missing for more than 30 days', async () => {
    const { sb, store, dir } = await orphan();
    rmSync(join(sb.root, 'm.bbmodel'));
    ageSnapshots(dir, 31 * DAY);
    // The first pass only records when the model was found missing.
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    expect(typeof indexOf(dir).missingSince).toBe('number');
    missingFor(dir, 31 * DAY);
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });
  it('keeps a model deleted today however old its last snapshot is', async () => {
    const { sb, store, dir } = await orphan();
    rmSync(join(sb.root, 'm.bbmodel'));
    ageSnapshots(dir, 40 * DAY);
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    missingFor(dir, 10 * DAY);
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });
  it('keeps a recent orphan, a live model and a folder without a recorded path', async () => {
    const { sb, store, dir } = await orphan();
    rmSync(join(sb.root, 'm.bbmodel'));
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0); // recent
    ageSnapshots(dir, 31 * DAY);
    missingFor(dir, 31 * DAY);
    const index = join(dir, 'index.json');
    const full = readFileSync(index, 'utf8');
    writeFileSync(index, JSON.stringify({ version: 1, summaries: {}, missingSince: 0 })); // older version: no path
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    rmSync(index);
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    writeFileSync(index, full);
    writeFileSync(join(sb.root, 'm.bbmodel'), variant(2).serialize()); // live again
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    expect(existsSync(dir)).toBe(true);
    expect(indexOf(dir).missingSince).toBeUndefined(); // forgotten once the model is back
  });
  it('removes nothing on a read-only guard', async () => {
    const { sb, store, dir } = await orphan();
    rmSync(join(sb.root, 'm.bbmodel'));
    ageSnapshots(dir, 31 * DAY);
    const ro = createModelStore(await createPathGuard(sb.root, { readOnly: true }));
    expect(await ro.pruneOrphanHistory(30 * DAY)).toBe(0);
    expect(indexOf(dir).missingSince).toBeUndefined(); // not even the mark is written
    missingFor(dir, 31 * DAY);
    expect(await ro.pruneOrphanHistory(30 * DAY)).toBe(0);
    expect(existsSync(dir)).toBe(true);
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(1);
  });
  it('does not follow a link inside .bbmcp/history', async () => {
    const { sb, store, dir } = await orphan();
    rmSync(join(sb.root, 'm.bbmodel'));
    ageSnapshots(dir, 31 * DAY);
    missingFor(dir, 31 * DAY);
    // Move the real folder's content outside and put a link in its place.
    const target = join(sb.outside, 'elsewhere');
    mkdirSync(target);
    for (const f of readdirSync(dir)) renameSync(join(dir, f), join(target, f));
    rmSync(dir, { recursive: true, force: true });
    linkDir(target, dir);
    const before = readdirSync(target).sort();
    expect(await store.pruneOrphanHistory(30 * DAY)).toBe(0);
    expect(readdirSync(target).sort()).toEqual(before);
    expect(existsSync(dir)).toBe(true);
  });
});

describe('history of a deleted model (D-IMP-HISTORY-ORPHANS 11d)', () => {
  it('lists the snapshots of a deleted model and still says FILE_NOT_FOUND when there are none', async () => {
    const { sb, store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    rmSync(join(sb.root, 'm.bbmodel'));
    expect((await store.history('m.bbmodel', 9)).map((e) => e.revision)).toEqual([variant(1).revision()]);
    await expectCode(store.history('never.bbmodel', 9), 'FILE_NOT_FOUND');
    const ro = createModelStore(await createPathGuard(sb.root, { readOnly: true }));
    expect(await ro.history('m.bbmodel', 9)).toHaveLength(1);
  });
});
