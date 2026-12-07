/**
 * Several roots: naming, addressing (relative / @name / absolute), nested roots, every escape class
 * against a two-root setup (including links that cross roots), the model store over roots
 * (cache, history per root, list, pagination, textures) and read-only mode.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assignRootNames, createModelStore, createPathGuard, type PathGuard } from '../../src/node/index.js';
import { expectCode, linkDir, makeSandbox, tryLinkFile } from './sandbox.js';
import { allFiles, lanternText, variant } from './store-helpers.js';

const WIN = process.platform === 'win32';

/**
 * base/
 *   main/      primary root   models/a.bbmodel  docs/n.json  tex/t.png  @weird/w.bbmodel
 *   other/     second root    o.bbmodel  sub/p.bbmodel  tex/u.png
 *   other-extra/  NOT a root, name shares the prefix "other"      x.bbmodel
 *   outside/   not a root     secret.bbmodel secret.png
 */
async function twoRoots(guardOpts: Parameters<typeof createPathGuard>[1] = {}, storeOpts: Parameters<typeof createModelStore>[1] = {}) {
  const sb = makeSandbox();
  const main = join(sb.base, 'main');
  const other = join(sb.base, 'other');
  const extra = join(sb.base, 'other-extra');
  for (const d of [main, other, extra]) mkdirSync(d);
  for (const d of ['models', 'docs', 'tex', '@weird']) mkdirSync(join(main, d));
  mkdirSync(join(other, 'sub'));
  mkdirSync(join(other, 'tex'));
  writeFileSync(join(main, 'models', 'a.bbmodel'), lanternText);
  writeFileSync(join(main, 'docs', 'n.json'), '{}');
  writeFileSync(join(main, 'tex', 't.png'), 'png-main');
  writeFileSync(join(main, '@weird', 'w.bbmodel'), lanternText);
  writeFileSync(join(other, 'o.bbmodel'), lanternText);
  writeFileSync(join(other, 'sub', 'p.bbmodel'), lanternText);
  writeFileSync(join(other, 'tex', 'u.png'), 'png-other');
  writeFileSync(join(extra, 'x.bbmodel'), lanternText);
  const guard = await createPathGuard([main, other], guardOpts);
  const store = createModelStore(guard, storeOpts);
  return { sb, main, other, extra, outside: sb.outside, guard, store };
}

const names = (g: PathGuard) => g.roots.map((r) => r.name);

describe('assignRootNames', () => {
  it('uses the folder basename and makes collisions unique with -2, -3...', () => {
    expect(assignRootNames(['/x/models', '/y/models', '/z/models', '/w/props'])).toEqual(['models', 'models-2', 'models-3', 'props']);
  });
  it('treats names that differ only by case as a collision', () => {
    expect(assignRootNames(['/x/Models', '/y/models'])).toEqual(['Models', 'models-2']);
  });
  it('skips a suffixed name that is already taken', () => {
    expect(assignRootNames(['/a/m', '/b/m', '/c/m-2'])).toEqual(['m', 'm-2', 'm-2-2']);
  });
  it('names a path without a basename "root" and replaces characters that cannot be addressed', () => {
    expect(assignRootNames([WIN ? 'C:\\' : '/'])).toEqual(['root']);
    expect(assignRootNames(['/a/b:c'])).toEqual(['b_c']);
  });
});

describe('createPathGuard: several roots', () => {
  it('exposes the roots, the first one as primary, with unique names', async () => {
    const t = await twoRoots();
    expect(t.guard.root).toBe(t.main);
    expect(t.guard.roots.map((r) => [r.name, r.root, r.primary])).toEqual([
      ['main', t.main, true],
      ['other', t.other, false],
    ]);
    const same = makeSandbox();
    mkdirSync(join(same.base, 'a', 'models'), { recursive: true });
    mkdirSync(join(same.base, 'b', 'models'), { recursive: true });
    const g = await createPathGuard([join(same.base, 'a', 'models'), join(same.base, 'b', 'models')]);
    expect(names(g)).toEqual(['models', 'models-2']);
  });
  it('a single root (string or one-element array) behaves as before', async () => {
    const sb = makeSandbox();
    const g = await createPathGuard([sb.root]);
    expect(names(g)).toEqual(['root']);
    expect(g.toRelative(join(sb.root, 'a.bbmodel'))).toBe('a.bbmodel');
    expect(g.toRelative(sb.root)).toBe('');
  });
  it('rejects no root, an empty root, a missing root, a file and a duplicate (also through a junction)', async () => {
    const t = await twoRoots();
    await expectCode(createPathGuard([]), 'INVALID_ARGUMENT');
    await expectCode(createPathGuard([t.main, '']), 'INVALID_ARGUMENT');
    await expectCode(createPathGuard([t.main, join(t.sb.base, 'nope')]), 'FILE_NOT_FOUND');
    await expectCode(createPathGuard([t.main, join(t.other, 'o.bbmodel')]), 'INVALID_ARGUMENT');
    await expectCode(createPathGuard([t.main, t.main]), 'INVALID_ARGUMENT');
    const alias = join(t.sb.base, 'main-alias');
    linkDir(t.main, alias);
    const e = await expectCode(createPathGuard([t.main, alias]), 'INVALID_ARGUMENT');
    expect(e.message).toContain('same folder');
  });
  it('rejects a root inside another root\'s .bbmcp', async () => {
    const t = await twoRoots();
    mkdirSync(join(t.main, '.bbmcp', 'history', 'k'), { recursive: true });
    await expectCode(createPathGuard([t.main, join(t.main, '.bbmcp', 'history', 'k')]), 'INVALID_ARGUMENT');
  });
});

describe('addressing', () => {
  it('resolves a relative path against the primary root', async () => {
    const t = await twoRoots();
    expect(await t.guard.resolveRead('models/a.bbmodel')).toBe(join(t.main, 'models', 'a.bbmodel'));
    expect(await t.guard.resolveRead('./models/../models/a.bbmodel')).toBe(join(t.main, 'models', 'a.bbmodel'));
    await expectCode(t.guard.resolveRead('o.bbmodel'), 'FILE_NOT_FOUND'); // that file lives in the other root
  });
  it('resolves @name/<relative> against that root, with either separator and any case of the name', async () => {
    const t = await twoRoots();
    const want = join(t.other, 'sub', 'p.bbmodel');
    expect(await t.guard.resolveRead('@other/sub/p.bbmodel')).toBe(want);
    expect(await t.guard.resolveRead('@OTHER/sub/p.bbmodel')).toBe(want);
    expect(await t.guard.resolveRead('@other//sub///p.bbmodel')).toBe(want);
    expect(t.guard.resolveReadSync('@other/sub/p.bbmodel')).toBe(want);
    if (WIN) expect(await t.guard.resolveRead('@other\\sub\\p.bbmodel')).toBe(want);
    expect(await t.guard.resolveRead('@main/models/a.bbmodel')).toBe(join(t.main, 'models', 'a.bbmodel'));
    expect(await t.guard.resolveRead('@other')).toBe(t.other); // the root itself
  });
  it('accepts an absolute path inside any root, and normalizes ".." lexically', async () => {
    const t = await twoRoots();
    expect(await t.guard.resolveRead(join(t.other, 'o.bbmodel'))).toBe(join(t.other, 'o.bbmodel'));
    expect(await t.guard.resolveRead(join(t.main, 'models', 'a.bbmodel'))).toBe(join(t.main, 'models', 'a.bbmodel'));
    expect(await t.guard.resolveRead('@other/../main/models/a.bbmodel')).toBe(join(t.main, 'models', 'a.bbmodel'));
  });
  it('an unknown @name is INVALID_ARGUMENT listing the root names', async () => {
    const t = await twoRoots();
    for (const p of ['@nope/x.bbmodel', '@/x.bbmodel', '@']) {
      const e = await expectCode(t.guard.resolveRead(p), 'INVALID_ARGUMENT');
      expect(e.message).toContain('@main (primary), @other');
      expect(e.candidates).toEqual(['@main', '@other']);
    }
    await expectCode(t.guard.resolveWrite('@nope/x.bbmodel'), 'INVALID_ARGUMENT');
    expect(() => t.guard.resolveReadSync('@nope/x')).toThrow(/Unknown root/);
  });
  it('refuses an absolute or drive path after @name/', async () => {
    const t = await twoRoots();
    if (WIN) await expectCode(t.guard.resolveRead(`@other/${join(t.main, 'models', 'a.bbmodel')}`), 'INVALID_ARGUMENT');
    // Extra separators never turn the rest into an absolute path.
    await expectCode(t.guard.resolveRead(`@other//${join(t.main, 'models', 'a.bbmodel').replace(/\\/g, '/')}`), WIN ? 'INVALID_ARGUMENT' : 'FILE_NOT_FOUND');
  });
  it('a primary-root folder named "@x" is reached with "./@x", and results say so', async () => {
    const t = await twoRoots();
    const want = join(t.main, '@weird', 'w.bbmodel');
    expect(await t.guard.resolveRead('./@weird/w.bbmodel')).toBe(want);
    await expectCode(t.guard.resolveRead('@weird/w.bbmodel'), 'INVALID_ARGUMENT');
    expect(t.guard.toRelative(want)).toBe('./@weird/w.bbmodel');
    expect(await t.guard.resolveRead(t.guard.toRelative(want))).toBe(want);
  });
  it('with ONE root a leading "@" is an ordinary file name (unchanged behaviour)', async () => {
    const sb = makeSandbox();
    mkdirSync(join(sb.root, '@x'));
    writeFileSync(join(sb.root, '@x', 'f.bbmodel'), '{}');
    const g = await createPathGuard(sb.root);
    expect(await g.resolveRead('@x/f.bbmodel')).toBe(join(sb.root, '@x', 'f.bbmodel'));
    expect(g.toRelative(join(sb.root, '@x', 'f.bbmodel'))).toBe('@x/f.bbmodel');
  });
  it('toRelative prefixes non-primary roots and round-trips through resolveRead', async () => {
    const t = await twoRoots();
    expect(t.guard.toRelative(join(t.main, 'models', 'a.bbmodel'))).toBe('models/a.bbmodel');
    expect(t.guard.toRelative(t.main)).toBe('');
    expect(t.guard.toRelative(join(t.other, 'sub', 'p.bbmodel'))).toBe('@other/sub/p.bbmodel');
    expect(t.guard.toRelative(t.other)).toBe('@other');
    for (const abs of [join(t.other, 'sub', 'p.bbmodel'), join(t.main, 'models', 'a.bbmodel')]) {
      expect(await t.guard.resolveRead(t.guard.toRelative(abs))).toBe(abs);
    }
    expect(() => t.guard.toRelative(join(t.outside, 'secret.bbmodel'))).toThrow(/outside/);
    expect(t.guard.locate(join(t.other, 'sub', 'p.bbmodel'))).toEqual({ root: t.guard.roots[1], rel: 'sub/p.bbmodel' });
  });
});

describe('escapes against a two-root setup', () => {
  it('refuses .. escapes from either root, whatever the spelling', async () => {
    const t = await twoRoots();
    for (const p of [
      '../outside/secret.bbmodel',
      '@other/../outside/secret.bbmodel',
      '@other/../../outside/secret.bbmodel',
      '@main/../outside/secret.bbmodel',
      '..',
      '@other/..',
      join(t.outside, 'secret.bbmodel'),
    ]) {
      await expectCode(t.guard.resolveRead(p), 'PATH_OUTSIDE_ROOT');
    }
    await expectCode(t.guard.resolveWrite('@other/../outside/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite(join(t.outside, 'new.bbmodel')), 'PATH_OUTSIDE_ROOT');
    expect(readdirSync(t.outside).sort()).toEqual(['secret.bbmodel', 'secret.png']);
  });
  it('never treats a sibling folder sharing a root name prefix as inside the root', async () => {
    const t = await twoRoots();
    await expectCode(t.guard.resolveRead(join(t.extra, 'x.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('@other/../other-extra/x.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('../other-extra/x.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite('@other/../other-extra/n.bbmodel'), 'PATH_OUTSIDE_ROOT');
    expect(() => t.guard.toRelative(join(t.extra, 'x.bbmodel'))).toThrow(/outside/);
    // Same with a root and a sibling sharing a prefix, both roots: files go to the longest match only.
    const g = await createPathGuard([t.other, t.extra]);
    expect(g.toRelative(join(t.extra, 'x.bbmodel'))).toBe('@other-extra/x.bbmodel');
    expect(g.toRelative(join(t.other, 'o.bbmodel'))).toBe('o.bbmodel');
  });
  it('compares canonical case exactly: a case variant of a root resolves to the real folder, a case-different sibling is outside', async () => {
    const t = await twoRoots();
    if (WIN || process.platform === 'darwin') {
      const variantPath = join(t.sb.base, 'OTHER', 'o.bbmodel');
      expect(await t.guard.resolveRead(variantPath)).toBe(join(t.other, 'o.bbmodel')); // same folder, realpath fixes the case
      return;
    }
    mkdirSync(join(t.sb.base, 'Other'));
    writeFileSync(join(t.sb.base, 'Other', 'o.bbmodel'), '{}');
    await expectCode(t.guard.resolveRead(join(t.sb.base, 'Other', 'o.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('@other/../Other/o.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('refuses empty and NUL paths, also after @name/', async () => {
    const t = await twoRoots();
    await expectCode(t.guard.resolveRead(''), 'INVALID_ARGUMENT');
    await expectCode(t.guard.resolveRead('@other/  '), 'INVALID_ARGUMENT');
    await expectCode(t.guard.resolveRead('@other/a\0b'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('x'.repeat(5000)), 'INVALID_ARGUMENT');
  });
  it('keeps .bbmcp private in every root', async () => {
    const t = await twoRoots();
    for (const root of [t.main, t.other]) {
      mkdirSync(join(root, '.bbmcp'));
      writeFileSync(join(root, '.bbmcp', 'index.json'), '{}');
    }
    await expectCode(t.guard.resolveRead('.bbmcp/index.json'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('@other/.bbmcp/index.json'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead(join(t.other, '.bbmcp', 'index.json')), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite('@other/.bbmcp/x.json'), 'PATH_OUTSIDE_ROOT');
    if (t.guard.caseInsensitive) {
      await expectCode(t.guard.resolveWrite('@other/.BBMCP/x.json'), 'PATH_OUTSIDE_ROOT');
    } else {
      // Case-sensitive file system (Linux): ".BBMCP" is another folder, not the history.
      expect(await t.guard.resolveWrite('@other/.BBMCP/x.json')).toBe(join(t.other, '.BBMCP', 'x.json'));
    }
  });
  it('enforces the write extension allowlist in every root', async () => {
    const t = await twoRoots();
    await expectCode(t.guard.resolveWrite('@other/evil.exe'), 'WRITE_FORBIDDEN');
    await expectCode(t.guard.resolveWrite('@other/noext'), 'WRITE_FORBIDDEN');
    await expectCode(t.guard.resolveWrite('evil.bat'), 'WRITE_FORBIDDEN');
    expect(await t.guard.resolveWrite('@other/new/dir/ok.bbmodel')).toBe(join(t.other, 'new', 'dir', 'ok.bbmodel'));
    expect(await t.guard.resolveWrite('@other/Ok.BBMODEL')).toBe(join(t.other, 'Ok.BBMODEL'));
    const own = await createPathGuard([t.main, t.other], { writeExtensions: ['.json'] });
    await expectCode(own.resolveWrite('@other/a.bbmodel'), 'WRITE_FORBIDDEN');
    expect(await own.resolveWrite('@other/a.json')).toBe(join(t.other, 'a.json'));
  });
  it('refuses to write below a file parent', async () => {
    const t = await twoRoots();
    await expectCode(t.guard.resolveWrite('@other/o.bbmodel/x.bbmodel'), 'INVALID_ARGUMENT');
  });
  it('applies read-only mode to every root', async () => {
    const t = await twoRoots({ readOnly: true });
    for (const p of ['x.bbmodel', '@other/x.bbmodel', join(t.other, 'x.bbmodel')]) await expectCode(t.guard.resolveWrite(p), 'WRITE_FORBIDDEN');
    expect(await t.guard.resolveRead('@other/o.bbmodel')).toBe(join(t.other, 'o.bbmodel'));
    await expectCode(t.store.save('@other/x.bbmodel', variant(1)), 'WRITE_FORBIDDEN');
    await expectCode(t.store.save('x.bbmodel', variant(1)), 'WRITE_FORBIDDEN');
    await expectCode(t.store.writeFile('@other/x.png', new Uint8Array(1)), 'WRITE_FORBIDDEN');
    await expectCode(t.store.revert('@other/o.bbmodel', 'abc'), 'WRITE_FORBIDDEN');
    expect(existsSync(join(t.other, 'x.bbmodel'))).toBe(false);
    expect((await t.store.load('@other/o.bbmodel')).rel).toBe('@other/o.bbmodel');
  });

  it.runIf(WIN)('refuses UNC, device, ADS, reserved names and trailing dots in every form', async () => {
    const t = await twoRoots();
    for (const p of [
      '\\\\?\\C:\\Windows\\win.ini',
      '\\\\.\\C:\\Windows\\win.ini',
      '\\\\server\\share\\a.bbmodel',
      '//server/share/a.bbmodel',
      '@other/CON.bbmodel',
      '@other/nul',
      '@other/o.bbmodel:evil',
      '@other/o.bbmodel::$DATA',
      '@other/sub./p.bbmodel',
      '@other/sub /p.bbmodel',
      '@other/..../x',
      '@other/a|b',
      'C:o.bbmodel',
      `${t.other}\\o.bbmodel:stream`,
      `${t.other}\\COM1.bbmodel`,
    ]) {
      await expectCode(t.guard.resolveRead(p), 'PATH_OUTSIDE_ROOT');
      await expectCode(t.guard.resolveWrite(p.endsWith('.bbmodel') ? p : `${p}.bbmodel`), 'PATH_OUTSIDE_ROOT');
    }
  });
});

describe('links that cross roots', () => {
  it('refuses a junction inside root A that points into root B, and one into an outside folder', async () => {
    const t = await twoRoots();
    linkDir(t.other, join(t.main, 'to-other'));
    linkDir(t.outside, join(t.main, 'to-outside'));
    const e = await expectCode(t.guard.resolveRead('to-other/o.bbmodel'), 'PATH_OUTSIDE_ROOT');
    expect(e.message).toContain('links may not cross roots');
    expect(e.hint).toContain('@other/');
    expect(() => t.guard.resolveReadSync('to-other/o.bbmodel')).toThrow(/cross roots/);
    await expectCode(t.guard.resolveRead(join(t.main, 'to-other', 'o.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('@main/to-other/o.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('to-outside/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite('to-other/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite('to-other/newdir/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite('to-outside/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    expect(existsSync(join(t.other, 'new.bbmodel'))).toBe(false);
    expect(existsSync(join(t.outside, 'new.bbmodel'))).toBe(false);
  });
  it('refuses a junction inside the second root that points into the first, or outside', async () => {
    const t = await twoRoots();
    linkDir(t.main, join(t.other, 'to-main'));
    linkDir(t.outside, join(t.other, 'to-outside'));
    await expectCode(t.guard.resolveRead('@other/to-main/models/a.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveRead('@other/to-outside/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite('@other/to-main/n.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('still follows a link that stays inside its own root', async () => {
    const t = await twoRoots();
    linkDir(join(t.other, 'sub'), join(t.other, 'alias'));
    expect(await t.guard.resolveRead('@other/alias/p.bbmodel')).toBe(join(t.other, 'sub', 'p.bbmodel'));
  });
  it('refuses dangling links and file symlinks to the other root', async () => {
    const t = await twoRoots();
    linkDir(join(t.sb.base, 'nowhere'), join(t.main, 'dangling'));
    await expectCode(t.guard.resolveWrite('dangling/x.bbmodel'), 'PATH_OUTSIDE_ROOT');
    if (tryLinkFile(join(t.other, 'o.bbmodel'), join(t.main, 'file-link.bbmodel'))) {
      await expectCode(t.guard.resolveRead('file-link.bbmodel'), 'PATH_OUTSIDE_ROOT');
    }
  });
  it('judges an absolute path through a link that lives OUTSIDE every root by where it lands (as with one root)', async () => {
    const t = await twoRoots();
    const bridge = join(t.sb.base, 'bridge');
    linkDir(t.other, bridge);
    expect(await t.guard.resolveRead(join(bridge, 'o.bbmodel'))).toBe(join(t.other, 'o.bbmodel'));
    const toOutside = join(t.sb.base, 'bridge2');
    linkDir(t.outside, toOutside);
    await expectCode(t.guard.resolveRead(join(toOutside, 'secret.bbmodel')), 'PATH_OUTSIDE_ROOT');
  });
});

describe('links that cross roots, however the path before the link is spelled (SEC-MR-1)', () => {
  /** 8.3 short name of a folder, or undefined when 8.3 names are off (or not on Windows). */
  async function shortName(long: string): Promise<string | undefined> {
    if (!WIN) return undefined;
    const { execFileSync } = await import('node:child_process');
    try {
      const short = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${long}').ShortPath`],
        { encoding: 'utf8' },
      ).trim();
      return short && short.toLowerCase() !== long.toLowerCase() ? short : undefined;
    } catch {
      return undefined;
    }
  }
  async function longRoots() {
    const sb = makeSandbox();
    const alpha = join(sb.base, 'alpha_primary_root');
    const beta = join(sb.base, 'beta');
    mkdirSync(alpha);
    mkdirSync(beta);
    writeFileSync(join(alpha, 'a.bbmodel'), lanternText);
    writeFileSync(join(beta, 'b.bbmodel'), lanternText);
    linkDir(beta, join(alpha, 'jB'));
    linkDir(alpha, join(beta, 'jA'));
    const guard = await createPathGuard([alpha, beta]);
    return { sb, alpha, beta, guard };
  }
  it('refuses a cross-root link reached through the 8.3 short name of the root (read, sync read, write)', async (ctx) => {
    const t = await longRoots();
    const short = await shortName(t.alpha);
    if (!short) return ctx.skip();
    const e = await expectCode(t.guard.resolveRead(join(short, 'jB', 'b.bbmodel')), 'PATH_OUTSIDE_ROOT');
    expect(e.message).toContain('leaves root @alpha_primary_root and lands in root @beta');
    expect(() => t.guard.resolveReadSync(join(short, 'jB', 'b.bbmodel'))).toThrow(/cross roots/);
    await expectCode(t.guard.resolveWrite(join(short, 'jB', 'evil.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite(join(short, 'jB', 'newdir', 'evil.bbmodel')), 'PATH_OUTSIDE_ROOT');
    expect(existsSync(join(t.beta, 'evil.bbmodel'))).toBe(false);
    // The short name itself is still a valid way to reach the root's own files.
    expect(await t.guard.resolveRead(join(short, 'a.bbmodel'))).toBe(join(t.alpha, 'a.bbmodel'));
  });
  it('refuses a cross-root link reached through the 8.3 short name of an ANCESTOR of the root', async (ctx) => {
    const sb = makeSandbox();
    const parent = join(sb.base, 'a_rather_long_parent_name');
    const alpha = join(parent, 'alpha');
    const beta = join(sb.base, 'beta');
    mkdirSync(alpha, { recursive: true });
    mkdirSync(beta);
    writeFileSync(join(beta, 'b.bbmodel'), lanternText);
    linkDir(beta, join(alpha, 'jB'));
    const guard = await createPathGuard([alpha, beta]);
    const short = await shortName(parent);
    if (!short) return ctx.skip();
    await expectCode(guard.resolveRead(join(short, 'alpha', 'jB', 'b.bbmodel')), 'PATH_OUTSIDE_ROOT');
  });
  it('refuses an in-root cross link reached through an alias junction that lives outside every root', async () => {
    const t = await longRoots();
    const alias = join(t.sb.base, 'linkToBeta');
    linkDir(t.beta, alias);
    // The alias alone is judged by where it lands (D-MULTIROOT-LINKS)...
    expect(await t.guard.resolveRead(join(alias, 'b.bbmodel'))).toBe(join(t.beta, 'b.bbmodel'));
    // ...but the link jA inside beta still may not lead into alpha.
    await expectCode(t.guard.resolveRead(join(alias, 'jA', 'a.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(t.guard.resolveWrite(join(alias, 'jA', 'evil.bbmodel')), 'PATH_OUTSIDE_ROOT');
    expect(existsSync(join(t.alpha, 'evil.bbmodel'))).toBe(false);
  });
  it('refuses a link to an outside folder that leads back into ANOTHER root through plain folders', async () => {
    const t = await longRoots();
    linkDir(t.sb.base, join(t.alpha, 'jBase')); // the parent folder of both roots
    await expectCode(t.guard.resolveRead('jBase/beta/b.bbmodel'), 'PATH_OUTSIDE_ROOT');
    expect(() => t.guard.resolveReadSync('jBase/beta/b.bbmodel')).toThrow(/cross roots/);
    // Coming back into the same root is not a crossing.
    expect(await t.guard.resolveRead('jBase/alpha_primary_root/a.bbmodel')).toBe(join(t.alpha, 'a.bbmodel'));
  });
});

describe('nested roots', () => {
  async function nested() {
    const sb = makeSandbox();
    const outer = join(sb.base, 'outer');
    const inner = join(outer, 'inner');
    mkdirSync(join(inner, 'deep'), { recursive: true });
    mkdirSync(join(outer, 'other'));
    writeFileSync(join(outer, 'a.bbmodel'), lanternText);
    writeFileSync(join(outer, 'other', 'b.bbmodel'), lanternText);
    writeFileSync(join(inner, 'i.bbmodel'), lanternText);
    writeFileSync(join(inner, 'deep', 'd.bbmodel'), lanternText);
    const guard = await createPathGuard([outer, inner]);
    return { sb, outer, inner, guard, store: createModelStore(guard) };
  }
  it('gives a file to the deepest root containing it', async () => {
    const n = await nested();
    expect(n.guard.toRelative(join(n.inner, 'i.bbmodel'))).toBe('@inner/i.bbmodel');
    expect(n.guard.toRelative(join(n.outer, 'a.bbmodel'))).toBe('a.bbmodel');
    expect(n.guard.toRelative(join(n.outer, 'other', 'b.bbmodel'))).toBe('other/b.bbmodel');
    expect(n.guard.toRelative(n.inner)).toBe('@inner');
    // Reached through the outer root, it is still an inner file.
    expect(await n.guard.resolveRead('inner/i.bbmodel')).toBe(join(n.inner, 'i.bbmodel'));
    expect(n.guard.toRelative(await n.guard.resolveRead('inner/deep/d.bbmodel'))).toBe('@inner/deep/d.bbmodel');
    expect(n.guard.toRelative(await n.guard.resolveRead(join(n.inner, 'deep', 'd.bbmodel')))).toBe('@inner/deep/d.bbmodel');
  });
  it('is order independent for ownership (inner first)', async () => {
    const n = await nested();
    const g = await createPathGuard([n.inner, n.outer]);
    expect(g.toRelative(join(n.inner, 'i.bbmodel'))).toBe('i.bbmodel');
    expect(g.toRelative(join(n.outer, 'a.bbmodel'))).toBe('@outer/a.bbmodel');
    expect(g.toRelative(join(n.outer, 'other', 'b.bbmodel'))).toBe('@outer/other/b.bbmodel');
  });
  it('refuses a link from the outer root into the inner one, and the inner root cannot reach the outer files', async () => {
    const n = await nested();
    linkDir(join(n.inner, 'deep'), join(n.outer, 'to-deep'));
    await expectCode(n.guard.resolveRead('to-deep/d.bbmodel'), 'PATH_OUTSIDE_ROOT');
    // ".." is normalized lexically: leaving the inner root lands on the outer file, no link involved.
    expect(await n.guard.resolveRead('@inner/../a.bbmodel')).toBe(join(n.outer, 'a.bbmodel'));
    linkDir(n.outer, join(n.inner, 'up'));
    await expectCode(n.guard.resolveRead('@inner/up/a.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('lists every file once: the outer root leaves the inner folder to the inner root', async () => {
    const n = await nested();
    const all = (await n.store.list('**/*.bbmodel', 100)).files.map((f) => f.rel);
    expect(all).toEqual(['a.bbmodel', 'other/b.bbmodel', '@inner/deep/d.bbmodel', '@inner/i.bbmodel']);
    expect((await n.store.list('inner/**/*.bbmodel', 100)).files).toEqual([]); // prefix folder owned by the inner root
    expect((await n.store.list('@inner/**', 100)).files.map((f) => f.rel)).toEqual(['@inner/deep/d.bbmodel', '@inner/i.bbmodel']);
  });
  it('keeps history in the owning root, whichever way the file was addressed', async () => {
    const n = await nested();
    await n.store.save('inner/i.bbmodel', variant(7)); // through the outer root
    await n.store.save('@inner/i.bbmodel', variant(8));
    expect(existsSync(join(n.inner, '.bbmcp', 'history'))).toBe(true);
    expect(existsSync(join(n.outer, '.bbmcp'))).toBe(false);
    expect((await n.store.history('@inner/i.bbmodel', 10)).length).toBe(2);
    expect((await n.store.history('inner/i.bbmodel', 10)).length).toBe(2);
  });
});

describe('model store over several roots', () => {
  it('loads from both roots; one cache keyed by realpath whatever the address', async () => {
    const t = await twoRoots();
    const a = await t.store.load('@other/o.bbmodel');
    expect(a.rel).toBe('@other/o.bbmodel');
    expect(a.abs).toBe(join(t.other, 'o.bbmodel'));
    const b = await t.store.load(join(t.other, 'o.bbmodel'));
    const c = await t.store.load('@OTHER/sub/../o.bbmodel');
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect((await t.store.load('models/a.bbmodel')).rel).toBe('models/a.bbmodel');
    await expectCode(t.store.load('@other/models/a.bbmodel'), 'FILE_NOT_FOUND');
    await expectCode(t.store.load('@nope/o.bbmodel'), 'INVALID_ARGUMENT');
  });
  it('saves and writes in the second root; the result path is prefixed and passes back unchanged', async () => {
    const t = await twoRoots();
    const saved = await t.store.save('@other/new/m.bbmodel', variant(1), { createOnly: true });
    expect(saved.rel).toBe('@other/new/m.bbmodel');
    expect(readFileSync(join(t.other, 'new', 'm.bbmodel'), 'utf8')).toBe(variant(1).serialize());
    expect((await t.store.load(saved.rel)).revision).toBe(variant(1).revision());
    await expectCode(t.store.save('@other/new/m.bbmodel', variant(2), { createOnly: true }), 'FILE_EXISTS');
    expect(await t.store.writeFile('@other/tex/new.png', new Uint8Array([1, 2]))).toEqual({ rel: '@other/tex/new.png', bytes: 2 });
    expect(Array.from(await t.store.readFile('@other/tex/new.png'))).toEqual([1, 2]);
    expect(allFiles(t.main).filter((f) => /[\\/](new\.png|m\.bbmodel)$/.test(f))).toEqual([]);
    expect(allFiles(t.other).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
  it('keeps history in the root of the file and never in the other root', async () => {
    const t = await twoRoots();
    await t.store.save('@other/h.bbmodel', variant(1));
    await t.store.save('@other/h.bbmodel', variant(2), { summary: 'second' });
    await t.store.save('hm.bbmodel', variant(3));
    await t.store.save('hm.bbmodel', variant(4));
    const otherHistory = allFiles(join(t.other, '.bbmcp')).filter((f) => f.endsWith('.bbmodel'));
    const mainHistory = allFiles(join(t.main, '.bbmcp')).filter((f) => f.endsWith('.bbmodel'));
    expect(otherHistory).toHaveLength(1);
    expect(mainHistory).toHaveLength(1);
    expect(otherHistory[0]).toContain(variant(1).revision());
    expect(mainHistory[0]).toContain(variant(3).revision());
    const entries = await t.store.history('@other/h.bbmodel', 10);
    expect(entries.map((e) => e.revision)).toEqual([variant(1).revision()]);
    // Two files with the same root-relative name in different roots have separate histories.
    await t.store.save('same.bbmodel', variant(5));
    await t.store.save('same.bbmodel', variant(6));
    await t.store.save('@other/same.bbmodel', variant(7));
    await t.store.save('@other/same.bbmodel', variant(8));
    expect((await t.store.history('same.bbmodel', 10)).map((e) => e.revision)).toEqual([variant(5).revision()]);
    expect((await t.store.history('@other/same.bbmodel', 10)).map((e) => e.revision)).toEqual([variant(7).revision()]);
  });
  it('reverts and snapshots in the second root', async () => {
    const t = await twoRoots();
    await t.store.save('@other/r.bbmodel', variant(1));
    await t.store.save('@other/r.bbmodel', variant(2));
    const r = await t.store.revert('@other/r.bbmodel', variant(1).revision());
    expect(r).toEqual({ revision: variant(1).revision(), revertedFrom: variant(2).revision() });
    expect((await t.store.load('@other/r.bbmodel')).revision).toBe(variant(1).revision());
    expect((await t.store.snapshot('@other/r.bbmodel', variant(2).revision())).revision()).toBe(variant(2).revision());
    const e = await expectCode(t.store.revert('@other/r.bbmodel', 'deadbeef'), 'NOT_FOUND');
    expect(e.message).toContain('@other/r.bbmodel');
  });
  it('refuses a history folder that is a link in the second root', async () => {
    const t = await twoRoots();
    linkDir(t.outside, join(t.other, '.bbmcp'));
    await expectCode(t.store.save('@other/o.bbmodel', variant(9)), 'IO_ERROR');
    expect(readdirSync(t.outside).sort()).toEqual(['secret.bbmodel', 'secret.png']);
  });

  describe('list', () => {
    it('lists every root: primary first, then each root; non-primary paths are prefixed', async () => {
      const t = await twoRoots();
      const rels = (await t.store.list('**/*.bbmodel', 100)).files.map((f) => f.rel);
      expect(rels).toEqual(['./@weird/w.bbmodel', 'models/a.bbmodel', '@other/o.bbmodel', '@other/sub/p.bbmodel']);
      for (const f of (await t.store.list('**/*.bbmodel', 100)).files) {
        expect(await t.guard.resolveRead(f.rel)).toBeTruthy(); // every listed path can be passed back
      }
    });
    it('applies a glob to each root\'s own relative paths', async () => {
      const t = await twoRoots();
      expect((await t.store.list('sub/*.bbmodel', 100)).files.map((f) => f.rel)).toEqual(['@other/sub/p.bbmodel']);
      expect((await t.store.list('tex/*.png', 100)).files.map((f) => f.rel)).toEqual(['tex/t.png', '@other/tex/u.png']);
      expect((await t.store.list('*.bbmodel', 100)).files.map((f) => f.rel)).toEqual(['@other/o.bbmodel']);
    });
    it('restricts the search to one root with a leading @name/', async () => {
      const t = await twoRoots();
      expect((await t.store.list('@other/**/*.bbmodel', 100)).files.map((f) => f.rel)).toEqual(['@other/o.bbmodel', '@other/sub/p.bbmodel']);
      expect((await t.store.list('@other/sub/*.bbmodel', 100)).files.map((f) => f.rel)).toEqual(['@other/sub/p.bbmodel']);
      expect((await t.store.list('@other', 100)).files.map((f) => f.rel)).toEqual(['@other/o.bbmodel', '@other/sub/p.bbmodel']);
      expect((await t.store.list('@main/**/*.bbmodel', 100)).files.map((f) => f.rel)).toEqual(['./@weird/w.bbmodel', 'models/a.bbmodel']);
      expect((await t.store.list('@OTHER/*.bbmodel', 100)).files).toHaveLength(1);
      const e = await expectCode(t.store.list('@nope/**', 100), 'INVALID_ARGUMENT');
      expect(e.message).toContain('@main (primary), @other');
    });
    it('treats a leading "@" literally with ONE root', async () => {
      const sb = makeSandbox();
      mkdirSync(join(sb.root, '@x'));
      writeFileSync(join(sb.root, '@x', 'f.bbmodel'), '{}');
      const store = createModelStore(await createPathGuard(sb.root));
      expect((await store.list('@x/*.bbmodel', 10)).files.map((f) => f.rel)).toEqual(['@x/f.bbmodel']);
    });
    it('still refuses absolute globs and ..', async () => {
      const t = await twoRoots();
      await expectCode(t.store.list('../**', 10), 'INVALID_ARGUMENT');
      await expectCode(t.store.list('@other/../**', 10), 'INVALID_ARGUMENT');
      await expectCode(t.store.list('/etc/*', 10), 'INVALID_ARGUMENT');
    });
    it('paginates across roots with an opaque cursor, without gaps or repeats', async () => {
      const t = await twoRoots();
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await t.store.list('**/*.bbmodel', 1, cursor);
        seen.push(...page.files.map((f) => f.rel));
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toEqual(['./@weird/w.bbmodel', 'models/a.bbmodel', '@other/o.bbmodel', '@other/sub/p.bbmodel']);
      await expectCode(t.store.list('**', 10, Buffer.from('@nope/x', 'utf8').toString('base64url')), 'INVALID_ARGUMENT');
      await expectCode(t.store.list('**', 10, 'not a cursor!'), 'INVALID_ARGUMENT');
    });
    it('does not follow links, including links into another root', async () => {
      const t = await twoRoots();
      linkDir(t.other, join(t.main, 'to-other'));
      linkDir(t.outside, join(t.main, 'to-outside'));
      linkDir(t.main, join(t.other, 'to-main'));
      const rels = (await t.store.list('**/*', 100)).files.map((f) => f.rel);
      expect(rels.some((r) => r.includes('to-other') || r.includes('to-outside') || r.includes('to-main') || r.includes('secret'))).toBe(false);
      expect(rels).toContain('@other/o.bbmodel');
      // A literal prefix that is a link out of its root: skipped when other roots are searched, an error when it is the only one.
      expect((await t.store.list('to-other/*.bbmodel', 10)).files).toEqual([]);
      await expectCode(t.store.list('@main/to-other/*.bbmodel', 10), 'PATH_OUTSIDE_ROOT');
      expect((await t.store.list('to-main/**', 10)).files).toEqual([]);
    });
    it('skips .bbmcp, dot folders and node_modules in every root', async () => {
      const t = await twoRoots();
      for (const root of [t.main, t.other]) {
        for (const d of ['.bbmcp', '.hidden', 'node_modules']) {
          mkdirSync(join(root, d), { recursive: true });
          writeFileSync(join(root, d, 'z.bbmodel'), '{}');
        }
      }
      const rels = (await t.store.list('**/*.bbmodel', 100)).files.map((f) => f.rel);
      expect(rels.filter((r) => /bbmcp|hidden|node_modules/.test(r))).toEqual([]);
    });
    it('reports size and modified time for files of both roots', async () => {
      const t = await twoRoots();
      const f = (await t.store.list('@other/o.bbmodel', 10)).files[0]!;
      expect(f.bytes).toBe(Buffer.byteLength(lanternText));
      expect(Number.isNaN(Date.parse(f.modified))).toBe(false);
    });
  });

  describe('external textures', () => {
    const tex = (store: ReturnType<typeof createModelStore>, model: string, t: { path?: string; relative_path?: string }) =>
      store.externalTextureReader(model)(t);
    const pngBytes = (v: Uint8Array | undefined) => (v ? Buffer.from(v).toString() : undefined);

    it('reads a texture inside any root: next to the model, in the other root (absolute or relative) ', async () => {
      const t = await twoRoots();
      const model = join(t.main, 'models', 'a.bbmodel');
      writeFileSync(join(t.main, 'models', 'next.png'), 'next');
      expect(pngBytes(tex(t.store, model, { relative_path: 'next.png' }))).toBe('next');
      expect(pngBytes(tex(t.store, model, { relative_path: '../tex/t.png' }))).toBe('png-main');
      expect(pngBytes(tex(t.store, model, { path: join(t.other, 'tex', 'u.png') }))).toBe('png-other');
      expect(pngBytes(tex(t.store, model, { relative_path: '../../other/tex/u.png' }))).toBe('png-other');
    });
    it('refuses textures outside every root, in a sibling that shares a prefix, and through a link crossing roots', async () => {
      const t = await twoRoots();
      const model = join(t.main, 'models', 'a.bbmodel');
      writeFileSync(join(t.extra, 'e.png'), 'extra');
      expect(tex(t.store, model, { path: join(t.outside, 'secret.png') })).toBeUndefined();
      expect(tex(t.store, model, { relative_path: '../../outside/secret.png' })).toBeUndefined();
      expect(tex(t.store, model, { path: join(t.extra, 'e.png') })).toBeUndefined();
      expect(tex(t.store, model, { relative_path: '../../other-extra/e.png' })).toBeUndefined();
      linkDir(t.other, join(t.main, 'models', 'lnk'));
      linkDir(t.outside, join(t.main, 'models', 'out'));
      expect(tex(t.store, model, { relative_path: 'lnk/tex/u.png' })).toBeUndefined();
      expect(tex(t.store, model, { relative_path: 'out/secret.png' })).toBeUndefined();
      expect(tex(t.store, model, { path: join(t.main, 'docs', 'n.json') })).toBeUndefined(); // not a PNG
    });
  });
});

