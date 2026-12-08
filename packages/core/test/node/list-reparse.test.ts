// model_list and Windows cloud files (OneDrive Files On-Demand): libuv's directory listing marks
// every reparse point as a link, while lstat (and the path guard) see plain files and folders.
// The listing below reproduces that for entries whose name starts with "cloud".
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { linkDir } from './sandbox.js';
import { setup } from './store-helpers.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = async (dir: string, opts?: { withFileTypes?: boolean }) => {
    const entries = await real.readdir(dir, { withFileTypes: true });
    if (!opts?.withFileTypes) return entries.map((e) => e.name);
    return entries.map((e) => {
      const cloud = e.name.startsWith('cloud');
      return {
        name: e.name,
        parentPath: e.parentPath,
        isFile: () => !cloud && e.isFile(),
        isDirectory: () => !cloud && e.isDirectory(),
        isSymbolicLink: () => cloud || e.isSymbolicLink(),
      };
    });
  };
  return { ...real, readdir, default: { ...real, readdir } };
});

describe('model_list with entries the directory listing reports as links', () => {
  it('lists cloud files and folders (lstat: not links) and still skips real junctions', async () => {
    const { sb, store } = await setup();
    mkdirSync(join(sb.root, 'cloud-folder', 'sub'), { recursive: true });
    writeFileSync(join(sb.root, 'cloud-folder', 'sub', 'a.bbmodel'), '{}');
    writeFileSync(join(sb.root, 'cloud.bbmodel'), '{}');
    writeFileSync(join(sb.root, 'plain.bbmodel'), '{}');
    linkDir(sb.outside, join(sb.root, 'linked'));
    linkDir(sb.outside, join(sb.root, 'cloud-linked'));
    const out = await store.list('**/*.bbmodel', 100);
    expect(out.files.map((f) => f.rel)).toEqual(['cloud-folder/sub/a.bbmodel', 'cloud.bbmodel', 'plain.bbmodel']);
  });
});
