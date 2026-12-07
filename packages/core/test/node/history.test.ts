import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
