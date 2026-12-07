import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WRITE_EXTENSIONS, createPathGuard } from '../../src/node/index.js';
import { expectCode, linkDir, makeSandbox, tryLinkFile } from './sandbox.js';

const WIN = process.platform === 'win32';
const sb = makeSandbox();
mkdirSync(join(sb.root, 'models', 'sub'), { recursive: true });
writeFileSync(join(sb.root, 'models', 'a.bbmodel'), '{}');
writeFileSync(join(sb.root, 'models', 'sub', 'b.bbmodel'), '{}');
mkdirSync(join(sb.root, '.bbmcp'));
writeFileSync(join(sb.root, '.bbmcp', 'index.json'), '{}');

const guard = await createPathGuard(sb.root);

describe('createPathGuard: creation', () => {
  it('canonicalizes the root', () => {
    expect(guard.root).toBe(sb.root);
    expect(guard.readOnly).toBe(false);
  });
  it('rejects a missing root with FILE_NOT_FOUND', async () => {
    await expectCode(createPathGuard(join(sb.base, 'nope')), 'FILE_NOT_FOUND');
  });
  it('rejects a file as root with INVALID_ARGUMENT', async () => {
    await expectCode(createPathGuard(join(sb.root, 'models', 'a.bbmodel')), 'INVALID_ARGUMENT');
  });
  it('resolves a junctioned root once at creation', async () => {
    const alias = join(sb.base, 'root-alias');
    linkDir(sb.root, alias);
    const g = await createPathGuard(alias);
    expect(g.root).toBe(sb.root);
    expect(await g.resolveRead('models/a.bbmodel')).toBe(join(sb.root, 'models', 'a.bbmodel'));
  });
});

describe('resolveRead: allowed', () => {
  it('resolves relative paths, with either separator, and normalizes dots', async () => {
    const want = join(sb.root, 'models', 'a.bbmodel');
    expect(await guard.resolveRead('models/a.bbmodel')).toBe(want);
    expect(await guard.resolveRead('./models/./a.bbmodel')).toBe(want);
    expect(await guard.resolveRead('models/sub/../a.bbmodel')).toBe(want);
    if (WIN) expect(await guard.resolveRead('models\\a.bbmodel')).toBe(want);
  });
  it('accepts an absolute path inside the root', async () => {
    const want = join(sb.root, 'models', 'a.bbmodel');
    expect(await guard.resolveRead(want)).toBe(want);
  });
  it('has a synchronous twin with the same behaviour', async () => {
    expect(guard.resolveReadSync('models/a.bbmodel')).toBe(await guard.resolveRead('models/a.bbmodel'));
    expect(() => guard.resolveReadSync('../outside/secret.png')).toThrow(/outside/);
  });
  it('reports a missing file with FILE_NOT_FOUND and nearest names', async () => {
    const e = await expectCode(guard.resolveRead('models/a.bbmodle'), 'FILE_NOT_FOUND');
    expect(e.candidates).toContain('a.bbmodel');
  });
  it('toRelative returns forward-slash root-relative paths and refuses outside paths', () => {
    expect(guard.toRelative(join(sb.root, 'models', 'sub', 'b.bbmodel'))).toBe('models/sub/b.bbmodel');
    expect(guard.toRelative(sb.root)).toBe('');
    expect(() => guard.toRelative(join(sb.outside, 'secret.png'))).toThrow(/outside/);
  });
});

describe('escapes: traversal and absolute paths', () => {
  it('rejects ..', async () => {
    await expectCode(guard.resolveRead('../outside/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveRead('models/../../outside/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveWrite('../outside/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveRead('..'), 'PATH_OUTSIDE_ROOT');
  });
  it('rejects an absolute path outside the root, existing or not', async () => {
    await expectCode(guard.resolveRead(join(sb.outside, 'secret.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveRead(join(sb.outside, 'missing.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveWrite(join(sb.outside, 'new.bbmodel')), 'PATH_OUTSIDE_ROOT');
  });
  it('rejects a sibling folder that merely shares the root name as prefix', async () => {
    const sibling = sb.root + '-evil';
    mkdirSync(sibling);
    writeFileSync(join(sibling, 'x.bbmodel'), '{}');
    await expectCode(guard.resolveRead(join(sibling, 'x.bbmodel')), 'PATH_OUTSIDE_ROOT');
  });
  it('rejects empty and NUL paths', async () => {
    await expectCode(guard.resolveRead(''), 'INVALID_ARGUMENT');
    await expectCode(guard.resolveRead('   '), 'INVALID_ARGUMENT');
    await expectCode(guard.resolveRead('models/a.bbmodel\0.png'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveWrite('a\0.png'), 'PATH_OUTSIDE_ROOT');
  });
  it('treats a leading slash as an absolute path outside the root', async () => {
    await expectCode(guard.resolveRead('/models/a.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('refuses the private history folder', async () => {
    await expectCode(guard.resolveRead('.bbmcp/index.json'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveRead('.bbmcp'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveWrite('.bbmcp/history/x.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveWrite('models/../.bbmcp/x.json'), 'PATH_OUTSIDE_ROOT');
    if (WIN) await expectCode(guard.resolveRead('.BBMCP/index.json'), 'PATH_OUTSIDE_ROOT');
  });
});

describe('escapes: links', () => {
  it('rejects a junction pointing outside (read and nested)', async () => {
    linkDir(sb.outside, join(sb.root, 'jct'));
    await expectCode(guard.resolveRead('jct/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveRead('jct'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveRead('models/../jct/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('rejects a NEW file under a junctioned parent (write)', async () => {
    await expectCode(guard.resolveWrite('jct/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveWrite('jct/deeper/still/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    expect(existsSync(join(sb.outside, 'new.bbmodel'))).toBe(false);
  });
  it('rejects an existing outside file reached through the junction for write', async () => {
    await expectCode(guard.resolveWrite('jct/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('allows a junction that stays inside the root', async () => {
    linkDir(join(sb.root, 'models'), join(sb.root, 'alias'));
    expect(await guard.resolveRead('alias/a.bbmodel')).toBe(join(sb.root, 'models', 'a.bbmodel'));
    expect(await guard.resolveWrite('alias/new.bbmodel')).toBe(join(sb.root, 'models', 'new.bbmodel'));
  });
  it('rejects a junction to the private history folder', async () => {
    linkDir(join(sb.root, '.bbmcp'), join(sb.root, 'sneaky'));
    await expectCode(guard.resolveRead('sneaky/index.json'), 'PATH_OUTSIDE_ROOT');
  });
  it('rejects a broken junction (target removed) instead of trusting it', async () => {
    const gone = join(sb.base, 'gone');
    mkdirSync(gone);
    linkDir(gone, join(sb.root, 'broken'));
    const { rmSync } = await import('node:fs');
    rmSync(gone, { recursive: true });
    await expectCode(guard.resolveWrite('broken/new.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveRead('broken/x.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('rejects a file symlink pointing outside (skipped when the OS refuses symlinks)', async (ctx) => {
    if (!tryLinkFile(join(sb.outside, 'secret.bbmodel'), join(sb.root, 'link.bbmodel'))) return ctx.skip();
    await expectCode(guard.resolveRead('link.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(guard.resolveWrite('link.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('rejects a dangling file symlink on write (would create the outside target)', async (ctx) => {
    if (!tryLinkFile(join(sb.outside, 'not-yet.bbmodel'), join(sb.root, 'dangling.bbmodel'))) return ctx.skip();
    await expectCode(guard.resolveWrite('dangling.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
});

describe.runIf(WIN)('escapes: Windows-specific syntax', () => {
  const rejected = [
    ['UNC share', '\\\\server\\share\\a.bbmodel'],
    ['UNC with forward slashes', '//server/share/a.bbmodel'],
    ['extended-length prefix', '\\\\?\\C:\\Windows\\win.ini'],
    ['device namespace', '\\\\.\\C:\\a.bbmodel'],
    ['NT object prefix', '\\??\\C:\\a.bbmodel'],
    ['alternate data stream', 'models/a.bbmodel:stream'],
    ['ADS with $DATA', 'models/a.bbmodel::$DATA'],
    ['ADS on a folder', 'models:x/a.bbmodel'],
    ['drive-relative', 'C:a.bbmodel'],
    ['reserved CON', 'CON'],
    ['reserved nul with extension', 'models/nul.bbmodel'],
    ['reserved lowercase aux', 'aux.png'],
    ['reserved com1 mid-path', 'models/com1/a.bbmodel'],
    ['reserved LPT9', 'LPT9.json'],
    ['reserved PRN with extra extension', 'prn.tar.png'],
    ['reserved with trailing space before dot', 'con .png'],
    ['reserved CONIN$', 'CONIN$'],
    ['superscript COM', 'COM\u00b9.png'],
    ['trailing dot', 'models/a.bbmodel.'],
    ['trailing space', 'models/a.bbmodel '],
    ['trailing dot on a folder', 'models./a.bbmodel'],
    ['three dots', 'models/.../a.bbmodel'],
    ['wildcard', 'models/*.bbmodel'],
    ['question mark', 'models/a?.bbmodel'],
    ['pipe', 'a|b.bbmodel'],
  ] as const;
  for (const [name, path] of rejected) {
    it(`rejects ${name}: ${JSON.stringify(path)}`, async () => {
      await expectCode(guard.resolveRead(path), 'PATH_OUTSIDE_ROOT');
      await expectCode(guard.resolveWrite(path), 'PATH_OUTSIDE_ROOT');
      expect(() => guard.resolveReadSync(path)).toThrow();
    });
  }

  it('accepts a drive-letter absolute path inside the root and rejects other drives', async () => {
    const inside = join(sb.root, 'models', 'a.bbmodel');
    expect(await guard.resolveRead(inside.replaceAll('\\', '/'))).toBe(inside);
    await expectCode(guard.resolveRead('Z:\\anything.bbmodel'), 'PATH_OUTSIDE_ROOT');
  });
  it('compares case-insensitively and returns the real case', async () => {
    const want = join(sb.root, 'models', 'a.bbmodel');
    expect(await guard.resolveRead('MODELS/A.BBMODEL')).toBe(want);
    expect(await guard.resolveRead(want.toUpperCase())).toBe(want);
    expect(await guard.resolveWrite('Models/New.BBMODEL')).toBe(join(sb.root, 'models', 'New.BBMODEL'));
    // The history folder cannot be reached by changing case either.
    await expectCode(guard.resolveRead(join(sb.root, '.BbMcp', 'index.json')), 'PATH_OUTSIDE_ROOT');
  });
  it('still rejects case variants of outside paths', async () => {
    await expectCode(guard.resolveRead(join(sb.outside, 'secret.bbmodel').toUpperCase()), 'PATH_OUTSIDE_ROOT');
  });
  it('expands 8.3 short names before the containment check', async (ctx) => {
    const { execFileSync } = await import('node:child_process');
    const long = join(sb.root, 'models');
    let short = '';
    try {
      short = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${long}').ShortPath`],
        { encoding: 'utf8' },
      ).trim();
    } catch {
      return ctx.skip();
    }
    if (!short || short.toLowerCase() === long.toLowerCase()) return ctx.skip(); // 8.3 names disabled on this volume
    expect(await guard.resolveRead(join(short, 'a.bbmodel'))).toBe(join(long, 'a.bbmodel'));
  });
});

describe('resolveWrite', () => {
  it('returns canonical paths for new files, including missing parent folders', async () => {
    expect(await guard.resolveWrite('models/new.bbmodel')).toBe(join(sb.root, 'models', 'new.bbmodel'));
    expect(await guard.resolveWrite('brand/new/dir/x.png')).toBe(join(sb.root, 'brand', 'new', 'dir', 'x.png'));
    expect(existsSync(join(sb.root, 'brand'))).toBe(false); // resolving never creates anything
  });
  it('enforces the extension allowlist (case-insensitively)', async () => {
    for (const ext of WRITE_EXTENSIONS) expect(await guard.resolveWrite(`out${ext}`)).toBe(join(sb.root, `out${ext}`));
    expect(await guard.resolveWrite('OUT.BBMODEL')).toBe(join(sb.root, 'OUT.BBMODEL'));
    for (const bad of ['evil.exe', 'run.bat', 'x.js', 'x.ps1', 'noext', '.bbmodel', 'x.bbmodel.exe', 'x.png.lnk', 'x.bbmodel~']) {
      await expectCode(guard.resolveWrite(bad), 'WRITE_FORBIDDEN');
    }
  });
  it('honours a custom allowlist', async () => {
    const g = await createPathGuard(sb.root, { writeExtensions: ['.png'] });
    expect(await g.resolveWrite('a.png')).toBe(join(sb.root, 'a.png'));
    await expectCode(g.resolveWrite('a.bbmodel'), 'WRITE_FORBIDDEN');
  });
  it('refuses every write in read-only mode but still reads', async () => {
    const g = await createPathGuard(sb.root, { readOnly: true });
    expect(g.readOnly).toBe(true);
    await expectCode(g.resolveWrite('models/new.bbmodel'), 'WRITE_FORBIDDEN');
    await expectCode(g.resolveWrite('../outside/x.bbmodel'), 'WRITE_FORBIDDEN');
    expect(await g.resolveRead('models/a.bbmodel')).toBe(join(sb.root, 'models', 'a.bbmodel'));
  });
  it('rejects a path whose parent is a file with INVALID_ARGUMENT', async () => {
    await expectCode(guard.resolveWrite('models/a.bbmodel/child.png'), 'INVALID_ARGUMENT');
  });
});

describe('case sensitivity option', () => {
  it('can be forced case-sensitive (containment is then exact)', async () => {
    const g = await createPathGuard(sb.root, { caseInsensitive: true });
    expect(g.caseInsensitive).toBe(true);
    const s = await createPathGuard(sb.root, { caseInsensitive: false });
    expect(s.caseInsensitive).toBe(false);
    // On a case-insensitive FS the real-case realpath keeps this inside either way.
    expect(s.toRelative(join(sb.root, 'models'))).toBe('models');
    expect(() => s.toRelative(sb.root.toUpperCase() + 'x')).toThrow();
  });
});

describe('case-variant sibling folders (SEC-3)', () => {
  it('does not treat a sibling that differs only in case as inside the root', async (ctx) => {
    const { execFileSync } = await import('node:child_process');
    const parent = join(sb.base, 'cs');
    mkdirSync(parent);
    if (WIN) {
      // Per-directory case sensitivity (no admin needed); skip when the volume does not support it.
      try {
        execFileSync('fsutil', ['file', 'setCaseSensitiveInfo', parent, 'enable'], { stdio: 'ignore' });
      } catch {
        return ctx.skip();
      }
    } else if (process.platform === 'darwin') {
      return ctx.skip(); // default APFS is case-insensitive; cannot create both folders
    }
    mkdirSync(join(parent, 'Root'));
    mkdirSync(join(parent, 'root'));
    writeFileSync(join(parent, 'root', 'secret.bbmodel'), '{}');
    // Forced case-insensitive mode is what Windows/macOS use by default.
    const g = await createPathGuard(join(parent, 'Root'), { caseInsensitive: true });
    await expectCode(g.resolveRead('../root/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(g.resolveRead(join(parent, 'root', 'secret.bbmodel')), 'PATH_OUTSIDE_ROOT');
    await expectCode(g.resolveWrite('../root/pwn.bbmodel'), 'PATH_OUTSIDE_ROOT');
    expect(() => g.toRelative(join(parent, 'root', 'secret.bbmodel'))).toThrow(/outside/);
  });
});
