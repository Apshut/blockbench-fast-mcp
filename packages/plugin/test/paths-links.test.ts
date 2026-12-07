// SEC-5: links inside the export folder are refused (the plugin guard and Blockbench's scoped fs are lexical).
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { assertNoLinks } from '../src/desktop/paths.js';

const base = mkdtempSync(path.join(tmpdir(), 'bbmcp-plugin-links-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const root = path.join(base, 'exports');
const outside = path.join(base, 'outside');
mkdirSync(path.join(root, 'real', 'deep'), { recursive: true });
mkdirSync(outside);
writeFileSync(path.join(outside, 'secret.png'), 'x');
symlinkSync(outside, path.join(root, 'linked'), 'junction');
const readdir = (d: string) => readdirSync(d, { withFileTypes: true });
const WIN = process.platform === 'win32';

describe('assertNoLinks', () => {
  it('accepts real folders and not-yet-existing paths', () => {
    expect(() => assertNoLinks(root, path.join(root, 'real', 'deep', 'a.png'), path, readdir, WIN)).not.toThrow();
    expect(() => assertNoLinks(root, path.join(root, 'new', 'dir', 'a.json'), path, readdir, WIN)).not.toThrow();
  });
  it('refuses a path through a junction or symlink, whatever the case of the name', () => {
    for (const p of [path.join(root, 'linked', 'pwn.png'), path.join(root, 'linked', 'secret.png'), path.join(root, 'linked')]) {
      expect(() => assertNoLinks(root, p, path, readdir, WIN)).toThrow(/link or junction/);
    }
    if (WIN) expect(() => assertNoLinks(root, path.join(root, 'LINKED', 'x.png'), path, readdir, WIN)).toThrow(/link or junction/);
  });
});
