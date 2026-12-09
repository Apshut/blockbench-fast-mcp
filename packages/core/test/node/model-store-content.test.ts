// The model cache and replacements that stat cannot see. On Windows the ctime only moves with the
// system clock (15.6 ms steps by default), so a same-size replacement that keeps the mtime, made in
// the same clock step as the load, leaves mtime, size, inode and ctime all unchanged. The mock below
// reproduces that on every system: once a file is frozen, stat keeps reporting it as it was.
import { readFileSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelDoc } from '../../src/index.js';
import { expectCode } from './sandbox.js';
import { lanternText, setup, variant } from './store-helpers.js';

const frozen = vi.hoisted(() => new Map<string, Stats>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const stat = (async (path: string, opts?: object) => frozen.get(String(path)) ?? real.stat(path, opts)) as typeof real.stat;
  return { ...real, stat, default: { ...real, stat } };
});

afterEach(() => frozen.clear());

describe('model cache and replacements stat cannot see', () => {
  it('ifRevision and load see the new content although mtime, size, inode and ctime are unchanged', async () => {
    const { sb, store } = await setup();
    const file = join(sb.root, 'm.bbmodel');
    writeFileSync(file, lanternText);
    const first = await store.load('m.bbmodel');
    frozen.set(file, statSync(file));
    const other = lanternText.replace('lantern', 'lanterX');
    writeFileSync(file, other);
    await expectCode(store.save('m.bbmodel', variant(2), { ifRevision: first.revision }), 'REVISION_MISMATCH');
    expect(readFileSync(file, 'utf8')).toBe(other);
    expect((await store.load('m.bbmodel')).revision).toBe(ModelDoc.parse(other).revision());
  });

  it('revert restores a snapshot over such a replacement instead of reporting it already there', async () => {
    const { sb, store } = await setup();
    const file = join(sb.root, 'm.bbmodel');
    await store.save('m.bbmodel', variant(1));
    await store.save('m.bbmodel', variant(2));
    const v1 = variant(1).revision();
    await store.revert('m.bbmodel', v1); // v1 on disk and in the cache
    frozen.set(file, statSync(file));
    expect(variant(3).serialize().length).toBe(variant(1).serialize().length);
    writeFileSync(file, variant(3).serialize());
    const out = await store.revert('m.bbmodel', v1);
    expect(out).toEqual({ revision: v1, revertedFrom: variant(3).revision() });
    expect(readFileSync(file, 'utf8')).toBe(variant(1).serialize());
  });
});
