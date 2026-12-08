import { mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ModelDoc } from '../../src/index.js';
import { createModelStore } from '../../src/node/index.js';
import { writeFileAtomic } from '../../src/node/fs-util.js';
import { expectCode, linkDir, rejection } from './sandbox.js';
import { allFiles, lanternText, setup, variant } from './store-helpers.js';

const WIN = process.platform === 'win32';

describe('load', () => {
  it('parses a model, reports rel/abs/revision, and caches by (realpath, mtime, size)', async () => {
    const { sb, store } = await setup();
    mkdirSync(join(sb.root, 'models'));
    writeFileSync(join(sb.root, 'models', 'lantern.bbmodel'), lanternText);
    const a = await store.load('models/lantern.bbmodel');
    expect(a.rel).toBe('models/lantern.bbmodel');
    expect(a.abs).toBe(join(sb.root, 'models', 'lantern.bbmodel'));
    expect(a.revision).toBe(a.doc.revision());
    expect(a.size).toBe(Buffer.byteLength(lanternText));
    const b = await store.load('./models/../models/lantern.bbmodel');
    expect(b).toBe(a); // same cached object, whatever the spelling of the path
  });

  it('invalidates the cache when mtime changes (same size) and when size changes', async () => {
    const { sb, store } = await setup();
    const file = join(sb.root, 'm.bbmodel');
    writeFileSync(file, lanternText);
    const first = await store.load('m.bbmodel');
    const later1 = new Date(Date.now() + 5000);
    utimesSync(file, later1, later1);
    const second = await store.load('m.bbmodel');
    expect(second).not.toBe(first);
    expect(second.mtimeMs).not.toBe(first.mtimeMs);
    expect(second.revision).toBe(first.revision);
    // Different content of identical byte length: only the mtime tells them apart.
    const other = lanternText.replace('lantern', 'lanterX');
    expect(other.length).toBe(lanternText.length);
    writeFileSync(file, other);
    const later2 = new Date(Date.now() + 10_000);
    utimesSync(file, later2, later2);
    const third = await store.load('m.bbmodel');
    expect(third.revision).not.toBe(first.revision);
    writeFileSync(file, lanternText + '\n');
    expect((await store.load('m.bbmodel')).size).toBe(first.size + 1);
  });

  it('bounds the cache without breaking correctness', async () => {
    const { sb, store } = await setup();
    for (let i = 0; i < 40; i++) writeFileSync(join(sb.root, `m${i}.bbmodel`), lanternText);
    for (let i = 0; i < 40; i++) expect((await store.load(`m${i}.bbmodel`)).rel).toBe(`m${i}.bbmodel`);
    expect((await store.load('m0.bbmodel')).rel).toBe('m0.bbmodel');
  });

  it('reports missing, outside and unparsable files with the right codes', async () => {
    const { sb, store } = await setup();
    writeFileSync(join(sb.root, 'bad.bbmodel'), 'not json');
    writeFileSync(join(sb.root, 'nometa.bbmodel'), '{"a":1}');
    await expectCode(store.load('nope.bbmodel'), 'FILE_NOT_FOUND');
    await expectCode(store.load('../outside/secret.bbmodel'), 'PATH_OUTSIDE_ROOT');
    await expectCode(store.load('bad.bbmodel'), 'PARSE_ERROR');
    await expectCode(store.load('nometa.bbmodel'), 'PARSE_ERROR');
    mkdirSync(join(sb.root, 'dir.bbmodel'));
    await expectCode(store.load('dir.bbmodel'), 'INVALID_ARGUMENT');
  });

  it('refuses a file over maxFileBytes before reading it', async () => {
    const { sb, store } = await setup({ maxFileBytes: 1000 });
    writeFileSync(join(sb.root, 'big.bbmodel'), lanternText);
    const e = await expectCode(store.load('big.bbmodel'), 'LIMIT_EXCEEDED');
    expect(e.message).toMatch(/too large/);
  });

  it('enforces element-count and JSON-depth caps from parseLimits', async () => {
    const nodes = await setup({ parseLimits: { maxNodes: 2 } });
    writeFileSync(join(nodes.sb.root, 'm.bbmodel'), lanternText);
    await expectCode(nodes.store.load('m.bbmodel'), 'LIMIT_EXCEEDED');
    const deep = await setup();
    const hostile = '{"meta":{"format_version":"5.0","model_format":"free"},"x":' + '['.repeat(300) + ']'.repeat(300) + '}';
    writeFileSync(join(deep.sb.root, 'deep.bbmodel'), hostile);
    await expectCode(deep.store.load('deep.bbmodel'), 'LIMIT_EXCEEDED');
  });

  it('refuses compressed projects with UNSUPPORTED', async () => {
    const { sb, store } = await setup();
    writeFileSync(join(sb.root, 'lz.bbmodel'), '<lz>abcdef');
    await expectCode(store.load('lz.bbmodel'), 'UNSUPPORTED');
  });

  describe('texture dimension caps', () => {
    /** A model whose first texture claims the given declared size and embeds a PNG header of the given size. */
    const withTexture = (declared: [number, number], embedded?: [number, number]): string => {
      const model = JSON.parse(lanternText) as { textures: Array<Record<string, unknown>> };
      const tex = model.textures[0]!;
      tex.width = declared[0];
      tex.height = declared[1];
      if (embedded) {
        const header = Buffer.alloc(33);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
        header.writeUInt32BE(13, 8);
        header.write('IHDR', 12, 'ascii');
        header.writeUInt32BE(embedded[0], 16);
        header.writeUInt32BE(embedded[1], 20);
        tex.source = `data:image/png;base64,${header.toString('base64')}`;
      }
      return JSON.stringify(model);
    };

    it('rejects an oversized declared size', async () => {
      const { sb, store } = await setup();
      writeFileSync(join(sb.root, 'm.bbmodel'), withTexture([5000, 16]));
      const e = await expectCode(store.load('m.bbmodel'), 'LIMIT_EXCEEDED');
      expect(e.message).toMatch(/5000x16/);
    });
    it('rejects an oversized embedded PNG even when the declared size lies', async () => {
      const { sb, store } = await setup();
      writeFileSync(join(sb.root, 'm.bbmodel'), withTexture([16, 16], [100000, 100000]));
      const e = await expectCode(store.load('m.bbmodel'), 'LIMIT_EXCEEDED');
      expect(e.message).toMatch(/embedded PNG/);
    });
    it('accepts the cap exactly, and honours a custom maxTextureSize', async () => {
      const ok = await setup();
      writeFileSync(join(ok.sb.root, 'm.bbmodel'), withTexture([4096, 4096], [4096, 4096]));
      await ok.store.load('m.bbmodel');
      const small = await setup({ maxTextureSize: 64 });
      writeFileSync(join(small.sb.root, 'm.bbmodel'), withTexture([65, 16]));
      await expectCode(small.store.load('m.bbmodel'), 'LIMIT_EXCEEDED');
    });
    it('does not let save write what load would refuse', async () => {
      const { store } = await setup({ maxTextureSize: 8 });
      await expectCode(store.save('m.bbmodel', ModelDoc.parse(lanternText)), 'LIMIT_EXCEEDED');
    });
  });
});

describe('save', () => {
  it('writes atomically: the file is complete and no temp files remain', async () => {
    const { sb, store } = await setup();
    const doc = variant(1);
    const r = await store.save('out/new.bbmodel', doc);
    expect(r).toEqual({ revision: doc.revision(), rel: 'out/new.bbmodel', bytes: Buffer.byteLength(doc.serialize()) });
    expect(readFileSync(join(sb.root, 'out', 'new.bbmodel'), 'utf8')).toBe(doc.serialize());
    expect(allFiles(sb.root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect((await store.load('out/new.bbmodel')).revision).toBe(doc.revision());
  });

  it('updates the cache so the next load costs no parse', async () => {
    const { store } = await setup();
    const doc = variant(1);
    await store.save('m.bbmodel', doc);
    expect((await store.load('m.bbmodel')).doc).toBe(doc);
  });

  it('cleans its temp file when the write fails', async () => {
    const { sb } = await setup();
    mkdirSync(join(sb.root, 'target.bbmodel')); // a folder: the final rename must fail
    const e = await rejection(writeFileAtomic(join(sb.root, 'target.bbmodel'), new Uint8Array([1, 2, 3]), 'target'));
    expect(e.code).toBe('IO_ERROR');
    expect(readdirSync(sb.root)).toEqual(['target.bbmodel']);
  });

  it('createOnly refuses an existing file and leaves it untouched', async () => {
    const { sb, store } = await setup();
    await store.save('m.bbmodel', variant(1), { createOnly: true });
    const before = readFileSync(join(sb.root, 'm.bbmodel'), 'utf8');
    await expectCode(store.save('m.bbmodel', variant(2), { createOnly: true }), 'FILE_EXISTS');
    expect(readFileSync(join(sb.root, 'm.bbmodel'), 'utf8')).toBe(before);
  });

  it('ifRevision: accepts the current revision, refuses a stale one naming the current', async () => {
    const { store } = await setup();
    const first = await store.save('m.bbmodel', variant(1));
    const second = await store.save('m.bbmodel', variant(2), { ifRevision: first.revision });
    const e = await expectCode(store.save('m.bbmodel', variant(3), { ifRevision: first.revision }), 'REVISION_MISMATCH');
    expect(e.hint).toContain(second.revision);
    expect((await store.load('m.bbmodel')).revision).toBe(second.revision);
    await expectCode(store.save('absent.bbmodel', variant(3), { ifRevision: first.revision }), 'FILE_NOT_FOUND');
  });

  it('ifRevision sees an external edit (the disk, not the cache, is the truth)', async () => {
    const { sb, store } = await setup();
    const first = await store.save('m.bbmodel', variant(1));
    writeFileSync(join(sb.root, 'm.bbmodel'), variant(9).serialize());
    const later = new Date(Date.now() + 5000);
    utimesSync(join(sb.root, 'm.bbmodel'), later, later);
    await expectCode(store.save('m.bbmodel', variant(2), { ifRevision: first.revision }), 'REVISION_MISMATCH');
  });

  it('ifRevision sees a same-size replacement that keeps the mtime (ino/ctime in the cache check)', async () => {
    const { sb, store } = await setup();
    const file = join(sb.root, 'm.bbmodel');
    writeFileSync(file, lanternText);
    const whole = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000); // a coarse timestamp survives a round trip exactly
    utimesSync(file, whole, whole);
    const first = await store.load('m.bbmodel');
    const old = statSync(file);
    const other = lanternText.replace('lantern', 'lanterX');
    expect(other.length).toBe(lanternText.length);
    writeFileSync(file, other);
    utimesSync(file, old.atime, old.mtime); // mtime and size identical to the cached ones
    await expectCode(store.save('m.bbmodel', variant(2), { ifRevision: first.revision }), 'REVISION_MISMATCH');
    expect(readFileSync(file, 'utf8')).toBe(other);
  });

  it('serializes concurrent saves of one file (no torn writes, no temp debris)', async () => {
    const { sb, store } = await setup();
    await store.save('m.bbmodel', variant(0));
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.save('m.bbmodel', variant(i + 1))));
    const loaded = await store.load('m.bbmodel');
    expect(loaded.doc.revision()).toBe(loaded.revision);
    expect(allFiles(sb.root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('refuses writes in read-only mode, bad extensions and outside paths, creating nothing', async () => {
    const ro = await setup({}, { readOnly: true });
    await expectCode(ro.store.save('m.bbmodel', variant(1)), 'WRITE_FORBIDDEN');
    await expectCode(ro.store.writeFile('a.png', new Uint8Array(1)), 'WRITE_FORBIDDEN');
    await expectCode(ro.store.revert('m.bbmodel', 'abc'), 'WRITE_FORBIDDEN');
    expect(readdirSync(ro.sb.root)).toEqual([]);
    const rw = await setup();
    await expectCode(rw.store.save('m.exe', variant(1)), 'WRITE_FORBIDDEN');
    await expectCode(rw.store.save('../outside/m.bbmodel', variant(1)), 'PATH_OUTSIDE_ROOT');
    linkDir(rw.sb.outside, join(rw.sb.root, 'jct'));
    await expectCode(rw.store.save('jct/new/m.bbmodel', variant(1)), 'PATH_OUTSIDE_ROOT');
    expect(readdirSync(rw.sb.outside).sort()).toEqual(['secret.bbmodel', 'secret.png']);
  });

  it('refuses to write a file larger than maxFileBytes', async () => {
    const { sb, store } = await setup({ maxFileBytes: 1000 });
    await expectCode(store.save('m.bbmodel', variant(1)), 'LIMIT_EXCEEDED');
    expect(readdirSync(sb.root)).toEqual([]);
  });
});

describe('writeFile / readFile', () => {
  it('round-trips bytes through the guard', async () => {
    const { sb, store } = await setup();
    const bytes = new Uint8Array([137, 80, 78, 71, 0, 255]);
    expect(await store.writeFile('tex/a.png', bytes)).toEqual({ rel: 'tex/a.png', bytes: 6 });
    expect(Array.from(await store.readFile('tex/a.png'))).toEqual(Array.from(bytes));
    expect(allFiles(sb.root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
  it('refuses to replace a file unless overwrite is set', async () => {
    const { store } = await setup();
    await store.writeFile('a.json', new Uint8Array([1]));
    await expectCode(store.writeFile('a.json', new Uint8Array([2])), 'FILE_EXISTS');
    await store.writeFile('a.json', new Uint8Array([3]), { overwrite: true });
    expect(Array.from(await store.readFile('a.json'))).toEqual([3]);
  });
  it('overwriting a .bbmodel snapshots it first', async () => {
    const { store } = await setup();
    await store.save('m.bbmodel', variant(1));
    await store.writeFile('m.bbmodel', new TextEncoder().encode(variant(2).serialize()), { overwrite: true });
    expect((await store.history('m.bbmodel', 10)).map((h) => h.revision)).toEqual([variant(1).revision()]);
    expect((await store.load('m.bbmodel')).revision).toBe(variant(2).revision());
  });
  it('enforces the size cap both ways and the guard on reads', async () => {
    const { sb, store } = await setup({ maxFileBytes: 10 });
    await expectCode(store.writeFile('a.png', new Uint8Array(11)), 'LIMIT_EXCEEDED');
    writeFileSync(join(sb.root, 'big.png'), Buffer.alloc(11));
    await expectCode(store.readFile('big.png'), 'LIMIT_EXCEEDED');
    await expectCode(store.readFile('../outside/secret.png'), 'PATH_OUTSIDE_ROOT');
    await expectCode(store.readFile('missing.png'), 'FILE_NOT_FOUND');
    await expectCode(store.readFile('.bbmcp/x'), 'PATH_OUTSIDE_ROOT');
  });
});

describe('list', () => {
  async function populated() {
    const ctx = await setup();
    const files = [
      'a.bbmodel', 'b.bbmodel', 'sub/c.bbmodel', 'sub/deep/d.bbmodel', 'sub/notes.json',
      'node_modules/pkg/x.bbmodel', '.hidden/y.bbmodel', '.bbmcp/h.bbmodel', 'Z.bbmodel',
    ];
    for (const rel of files) {
      mkdirSync(join(ctx.sb.root, rel, '..'), { recursive: true });
      writeFileSync(join(ctx.sb.root, rel), '{}');
    }
    return ctx;
  }
  const rels = async (store: Awaited<ReturnType<typeof populated>>['store'], glob: string, limit = 100) =>
    (await store.list(glob, limit)).files.map((f) => f.rel);

  it('lists **/*.bbmodel sorted, skipping .bbmcp, node_modules and dot folders', async () => {
    const { store } = await populated();
    const out = await store.list('**/*.bbmodel', 100);
    expect(out.files.map((f) => f.rel)).toEqual(['Z.bbmodel', 'a.bbmodel', 'b.bbmodel', 'sub/c.bbmodel', 'sub/deep/d.bbmodel']);
    expect(out.files[0]).toMatchObject({ bytes: 2 });
    expect(new Date(out.files[0]!.modified).toISOString()).toBe(out.files[0]!.modified);
    expect(out.nextCursor).toBeUndefined();
    expect(await rels(store, '')).toHaveLength(5); // empty glob = default
  });
  it('supports prefixes, *, ?, and braces', async () => {
    const { store } = await populated();
    expect(await rels(store, 'sub/*.bbmodel')).toEqual(['sub/c.bbmodel']);
    expect(await rels(store, 'sub/**')).toEqual(['sub/c.bbmodel', 'sub/deep/d.bbmodel', 'sub/notes.json']);
    expect(await rels(store, '?.bbmodel')).toHaveLength(3);
    expect(await rels(store, '**/*.{json,bbmodel}')).toHaveLength(6);
    expect(await rels(store, 'nothing/**')).toEqual([]);
    expect(await rels(store, 'node_modules/**')).toEqual([]);
    expect(await rels(store, '.bbmcp/**')).toEqual([]);
  });
  it('paginates with an opaque cursor', async () => {
    const { store } = await populated();
    const p1 = await store.list('**/*.bbmodel', 2);
    expect(p1.files).toHaveLength(2);
    expect(p1.nextCursor).toEqual(expect.any(String));
    const p2 = await store.list('**/*.bbmodel', 2, p1.nextCursor);
    const p3 = await store.list('**/*.bbmodel', 2, p2.nextCursor);
    expect([...p1.files, ...p2.files, ...p3.files].map((f) => f.rel)).toEqual(['Z.bbmodel', 'a.bbmodel', 'b.bbmodel', 'sub/c.bbmodel', 'sub/deep/d.bbmodel']);
    expect(p3.nextCursor).toBeUndefined();
    await expectCode(store.list('**', 2, '%%%'), 'INVALID_ARGUMENT');
  });
  it('rejects globs that try to leave the root', async () => {
    const { store } = await populated();
    for (const g of ['../**', '/etc/*', 'C:/**', 'sub/../../outside/*', '**/../x']) await expectCode(store.list(g, 10), 'INVALID_ARGUMENT');
  });
  it('does not follow junctions (no escape, no cycles)', async () => {
    const { sb, store } = await populated();
    linkDir(sb.outside, join(sb.root, 'jct'));
    linkDir(sb.root, join(sb.root, 'sub', 'loop'));
    const found = await rels(store, '**/*.bbmodel');
    expect(found.some((r) => r.startsWith('jct') || r.includes('loop'))).toBe(false);
  });
  it('a junctioned glob prefix is checked by the guard', async () => {
    const { sb, store } = await populated();
    linkDir(sb.outside, join(sb.root, 'jct'));
    await expectCode(store.list('jct/*.bbmodel', 10), 'PATH_OUTSIDE_ROOT');
  });
  it.runIf(WIN)('matches case-insensitively on Windows', async () => {
    const { store } = await populated();
    expect(await rels(store, 'SUB/*.BBMODEL')).toEqual(['sub/c.bbmodel']);
  });
  it('survives a hostile glob without catastrophic backtracking', async () => {
    const { store } = await populated();
    const started = Date.now();
    await store.list('*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b', 10);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('externalTextureReader', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  async function textured() {
    const ctx = await setup();
    const { sb } = ctx;
    mkdirSync(join(sb.root, 'models'));
    mkdirSync(join(sb.root, 'textures'));
    writeFileSync(join(sb.root, 'textures', 'a.png'), png);
    writeFileSync(join(sb.outside, 'evil.png'), png);
    const model = join(sb.root, 'models', 'm.bbmodel');
    return { ...ctx, model, read: ctx.store.externalTextureReader(model) };
  }

  it('reads relative_path against the model folder and absolute path inside the root', async () => {
    const { sb, read } = await textured();
    expect(Buffer.from(read({ relative_path: '../textures/a.png' })!)).toEqual(png);
    expect(Buffer.from(read({ path: join(sb.root, 'textures', 'a.png') })!)).toEqual(png);
    expect(Buffer.from(read({ relative_path: '../nope.png', path: join(sb.root, 'textures', 'a.png') })!)).toEqual(png);
  });
  it('reports missing textures as undefined, never as errors', async () => {
    const { read } = await textured();
    expect(read({})).toBeUndefined();
    expect(read({ relative_path: '../textures/none.png' })).toBeUndefined();
    expect(read({ path: '' })).toBeUndefined();
  });
  it('refuses a texture outside the root, by absolute path or by ..', async () => {
    const { sb, read } = await textured();
    expect(read({ path: join(sb.outside, 'evil.png') })).toBeUndefined();
    expect(read({ relative_path: '../../outside/evil.png' })).toBeUndefined();
    expect(read({ path: join(sb.outside, 'secret.png') })).toBeUndefined();
    expect(read({ path: '/etc/passwd' })).toBeUndefined();
    expect(read({ relative_path: join(sb.outside, 'evil.png') })).toBeUndefined();
  });
  it('refuses a texture reached through a junction that leaves the root', async () => {
    const { sb, read } = await textured();
    linkDir(sb.outside, join(sb.root, 'textures', 'jct'));
    expect(read({ relative_path: '../textures/jct/evil.png' })).toBeUndefined();
    expect(read({ path: join(sb.root, 'textures', 'jct', 'evil.png') })).toBeUndefined();
  });
  it('refuses the history folder, non-PNG files, directories and oversized files', async () => {
    const { sb, store, model, read } = await textured();
    mkdirSync(join(sb.root, '.bbmcp'));
    writeFileSync(join(sb.root, '.bbmcp', 'h.png'), png);
    writeFileSync(join(sb.root, 'textures', 'notes.txt'), 'x');
    mkdirSync(join(sb.root, 'textures', 'dir.png'));
    expect(read({ relative_path: '../.bbmcp/h.png' })).toBeUndefined();
    expect(read({ relative_path: '../textures/notes.txt' })).toBeUndefined();
    expect(read({ relative_path: '../textures/dir.png' })).toBeUndefined();
    const tiny = createModelStore(store.guard, { maxFileBytes: 4 }).externalTextureReader(model);
    expect(tiny({ relative_path: '../textures/a.png' })).toBeUndefined();
  });
  it.runIf(WIN)('refuses UNC, device, ADS and reserved-name texture paths', async () => {
    const { sb, read } = await textured();
    const hostile = ['\\\\server\\share\\a.png', '\\\\?\\C:\\Windows\\a.png', '\\\\.\\C:\\a.png', join(sb.root, 'textures', 'a.png') + ':stream', 'NUL.png', 'CON'];
    for (const path of hostile) {
      expect(read({ path })).toBeUndefined();
      expect(read({ relative_path: path })).toBeUndefined();
    }
  });
});
