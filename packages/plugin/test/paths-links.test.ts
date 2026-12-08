// SEC-5: links inside the export folder are refused (the plugin guard and Blockbench's scoped fs are lexical).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { assertNoLinks, type FileIdentity, type ReaddirTyped } from '../src/desktop/paths.js';

// .native: the long canonical form (CI's Windows TEMP is itself an 8.3 path).
const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'bbmcp-plugin-links-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const root = path.join(base, 'exports');
const outside = path.join(base, 'outside');
mkdirSync(path.join(root, 'real', 'deep'), { recursive: true });
mkdirSync(path.join(root, 'ΟΔΟΣ')); // Greek capitals: NTFS opens it by any case, JS lower-cases the last Σ to final ς
mkdirSync(outside);
writeFileSync(path.join(outside, 'secret.png'), 'x');
symlinkSync(outside, path.join(root, 'linked'), 'junction');
symlinkSync(outside, path.join(root, 'longjunctionname'), 'junction');
const readdir = (d: string) => readdirSync(d, { withFileTypes: true });
const identity: FileIdentity = (p) => statSync(p, { bigint: true, throwIfNoEntry: false });
const WIN = process.platform === 'win32';
const check = (p: string, windows = WIN) => assertNoLinks(root, p, path, readdir, windows, identity);

/** The 8.3 short name Windows gives `longjunctionname`, when the volume generates them. */
function shortName(): string | undefined {
  if (!WIN) return undefined;
  try {
    // `dir /x` prints the short name before the long one ("<JUNCTION>  LONGJU~1  longjunctionname").
    const out = execFileSync('cmd', ['/d', '/c', 'dir', '/x', root], { encoding: 'utf8' });
    return /\s(\S+~\d+\S*)\s+longjunctionname\b/i.exec(out)?.[1];
  } catch {
    return undefined;
  }
}
const SHORT = shortName();

/** A listing and file ids as a file system would show them (names → [is link, id or undefined]). */
function fakeFs(entries: Record<string, [boolean, number]>, resolves: Record<string, number>) {
  const listing: ReaddirTyped = () => Object.entries(entries).map(([name, [link]]) => ({ name, isSymbolicLink: () => link }));
  const ids: FileIdentity = (p) => {
    const name = path.basename(p);
    const ino = entries[name]?.[1] ?? resolves[name];
    return ino === undefined ? undefined : { dev: 1n, ino: BigInt(ino) };
  };
  return (name: string) => () => assertNoLinks(root, path.join(root, name, 'x.json'), path, listing, true, ids);
}

describe('assertNoLinks', () => {
  it('accepts real folders and not-yet-existing paths', () => {
    expect(() => check(path.join(root, 'real', 'deep', 'a.png'))).not.toThrow();
    expect(() => check(path.join(root, 'new', 'dir', 'a.json'))).not.toThrow();
    expect(() => check(path.join(root, 'new~1', 'a.json'))).not.toThrow(); // a new name, not an alias
  });
  it('refuses a path through a junction or symlink, whatever the case of the name', () => {
    for (const p of [path.join(root, 'linked', 'pwn.png'), path.join(root, 'linked', 'secret.png'), path.join(root, 'linked')]) {
      expect(() => check(p)).toThrow(/link/);
    }
    if (WIN) expect(() => check(path.join(root, 'LINKED', 'x.png'))).toThrow(/link/);
  });
  it('checks the entry another name opens (an 8.3 alias would hide the link behind it)', () => {
    // A junction listed as "longjunctionname" (id 5), also opened by its short name LONGJU~1.
    const at = fakeFs({ longjunctionname: [true, 5], real: [false, 7] }, { 'LONGJU~1': 5, 'REAL~1': 7 });
    expect(at('LONGJU~1')).toThrow(/another name of "longjunctionname"/);
    expect(at('REAL~1')).not.toThrow(); // the alias of a real folder is that folder
    expect(at('LONGJU~2')).not.toThrow(); // opens nothing: a new name
  });
  it('prefers the exact name, and checks every entry a name could mean', () => {
    // "caf" + U+00E9 (composed, real) and "cafe" + U+0301 (decomposed, link) are two names on NTFS;
    // "key" and "Key" are two names in a case-sensitive folder, and U+212A KELVIN SIGN + "ey" (NFC:
    // "Key") folds to both.
    const composed = `caf${String.fromCodePoint(0xe9)}`;
    const decomposed = `cafe${String.fromCodePoint(0x301)}`;
    const kelvin = `${String.fromCodePoint(0x212a)}ey`;
    const at = fakeFs({ [composed]: [false, 1], [decomposed]: [true, 2], key: [false, 3], Key: [true, 4] }, { [kelvin]: 4 });
    expect(at(composed)).not.toThrow();
    expect(at(decomposed)).toThrow(/link/);
    expect(at(kelvin)).toThrow(/another name of "Key"/);
    expect(at('key')).not.toThrow();
  });
  it.skipIf(!WIN)('accepts a case variant of a real folder when the comparison is case-sensitive (macOS rules on a case-insensitive volume)', () => {
    expect(() => check(path.join(root, 'REAL', 'Deep', 'a.png'), false)).not.toThrow();
    expect(() => check(path.join(root, 'οδοσ', 'a.png'))).not.toThrow(); // the final-sigma spelling NTFS also opens
    expect(() => check(path.join(root, 'LINKED', 'x.png'), false)).toThrow(/another name of "linked"/);
  });
  it.skipIf(!SHORT)('refuses the real 8.3 short name of a junction (volumes that generate short names)', () => {
    for (const p of [path.join(root, SHORT!, 'pwn.json'), path.join(root, SHORT!, 'secret.png'), path.join(root, SHORT!.toLowerCase(), 'sub', 'x.png')]) {
      expect(() => check(p)).toThrow(/another name of "(longjunctionname|linked)"/); // both junctions open the same folder
    }
  });
});
