/**
 * Headless handlers through the SDK client over the in-memory transport (same server as stdio):
 * CLI parsing, open_in_desktop (injected launcher: never starts a real app), import with texture
 * lookup, texture import_png, compare:"previous", inline export, FILE_EXISTS, render defaults.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createImage, dataUrlToImage, encodePng } from '@bbmcp/core';
import { HELP, candidatePaths, findBlockbench, parseArgs, registryCandidates, type LaunchEnv } from '../src/index.js';
import { connectInMemory, imagesOf, pngSize, structured, tempRoot, textOf } from './helpers.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(opts: Record<string, unknown> = {}, launch?: Parameters<typeof connectInMemory>[1]) {
  const root = tempRoot();
  const conn = await connectInMemory({ root: root.dir, ...opts }, launch);
  cleanups.push(root.cleanup, conn.close);
  const call = (name: string, args: Record<string, unknown>) => conn.client.callTool({ name, arguments: args });
  return { root: root.dir, call, client: conn.client };
}

const code = (res: unknown) => structured<{ error?: { code: string } }>(res).error?.code;

describe('CLI options', () => {
  it('parses every flag and refuses bad input', () => {
    expect(parseArgs(['--root', 'm', '--read-only', '--render-default=sheet', '--history-limit', '5', '--max-file-mb', '8', '--blockbench', 'bb.exe'])).toEqual({
      kind: 'run',
      options: { root: 'm', readOnly: true, renderDefault: 'sheet', historyLimit: 5, maxFileMb: 8, blockbenchPath: 'bb.exe' },
    });
    expect(parseArgs([]).kind).toBe('error');
    expect(parseArgs(['--root']).kind).toBe('error');
    expect(parseArgs(['--root', 'm', '--render-default', 'big']).kind).toBe('error');
    expect(parseArgs(['--root', 'm', '--history-limit', '-1']).kind).toBe('error');
    expect(parseArgs(['--root', 'm', '--nope']).kind).toBe('error');
    const scripts = parseArgs(['--root', 'm', '--allow-scripts']);
    expect(scripts.kind === 'error' && scripts.message).toContain('phase-2');
    expect(parseArgs(['--help']).kind).toBe('help');
    for (const flag of ['--root', '--read-only', '--render-default', '--history-limit', '--max-file-mb', '--blockbench', '--allow-scripts', '--help', '--version']) {
      expect(HELP).toContain(flag);
    }
  });
});

describe('open_in_desktop', () => {
  const env = (files: string[], platform: NodeJS.Platform = 'win32'): LaunchEnv => ({
    platform,
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
    homedir: 'C:\\Users\\u',
    isFile: (p) => files.includes(p),
  });

  it('finds Blockbench in the standard locations per OS', () => {
    expect(candidatePaths(env([]))[0]).toBe(join('C:\\Users\\u\\AppData\\Local', 'Programs', 'Blockbench', 'Blockbench.exe'));
    expect(candidatePaths(env([], 'darwin'))[0]).toBe('/Applications/Blockbench.app/Contents/MacOS/Blockbench');
    expect(() => findBlockbench(env([]))).toThrow(/No installed Blockbench/);
    expect(() => findBlockbench(env([]), 'missing.exe')).toThrow(/does not exist/);
  });

  // Registry output holds Windows paths and is only read on Windows (node:path parses them there).
  it.runIf(process.platform === 'win32')('finds a custom install folder through the uninstall registry entries (Windows)', () => {
    // Output shape of `reg query ... /s /f Blockbench /d` (the footer line is localized).
    const reg = [
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\00000000-0000-0000-0000-000000000000',
      '    DisplayName    REG_SZ    Blockbench 5.2.4',
      '    UninstallString    REG_SZ    "D:\\Games\\Blockbench\\Uninstall Blockbench.exe" /currentuser',
      '    DisplayIcon    REG_SZ    D:\\Games\\Blockbench\\Blockbench.exe,0',
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\other',
      '    DisplayName    REG_SZ    Not Blockbench Helper',
      '    DisplayIcon    REG_SZ    C:\\evil\\Blockbench.exe',
      '',
      'End of search: 8 match(es) found.',
    ].join('\r\n');
    expect(registryCandidates(reg)).toEqual(['D:\\Games\\Blockbench\\Blockbench.exe', join('D:\\Games\\Blockbench', 'Blockbench.exe')].filter((v, i, a) => a.indexOf(v) === i));
    expect(registryCandidates('    InstallLocation    REG_SZ    D:\\Apps\\BB\n')).toEqual([]); // no key line, no entry
    expect(registryCandidates('HKEY_X\n    DisplayName    REG_SZ    Blockbench\n    InstallLocation    REG_SZ    "D:\\Apps\\BB"\n')).toEqual([join('D:\\Apps\\BB', 'Blockbench.exe')]);
    let queried = 0;
    const withReg = (files: string[]): LaunchEnv => ({ ...env(files), queryRegistry: () => (queried++, reg) });
    expect(findBlockbench(withReg(['D:\\Games\\Blockbench\\Blockbench.exe']))).toBe('D:\\Games\\Blockbench\\Blockbench.exe');
    // A standard location wins without querying the registry.
    queried = 0;
    const std = join('C:\\Users\\u\\AppData\\Local', 'Programs', 'Blockbench', 'Blockbench.exe');
    expect(findBlockbench(withReg([std, 'D:\\Games\\Blockbench\\Blockbench.exe']))).toBe(std);
    expect(queried).toBe(0);
    expect(() => findBlockbench(withReg([]))).toThrow(/No installed Blockbench/);
  });

  it('discovers the Blockbench installed on this machine (real registry, no launch)', async (ctx) => {
    const { defaultLaunchEnv } = await import('../src/launcher.js');
    if (process.platform !== 'win32') return ctx.skip();
    let exe: string;
    try {
      exe = findBlockbench(defaultLaunchEnv());
    } catch {
      return ctx.skip(); // no Blockbench on this machine (e.g. CI)
    }
    expect(exe.toLowerCase()).toMatch(/blockbench\.exe$/);
  });

  it('spawns the executable directly with the root-confined file, and refuses files outside the root', async () => {
    const exe = join('C:\\Program Files', 'Blockbench', 'Blockbench.exe');
    const spawned: Array<{ exe: string; args: string[] }> = [];
    const { call, root } = await setup({}, { launch: { env: env([exe]), spawner: (e, a) => (spawned.push({ exe: e, args: a }), { pid: 42 }) } });
    await call('model_create', { file: 'a b/lamp.bbmodel', template: 'java_block' });
    const res = await call('app_control', { action: 'open_in_desktop', file: 'a b/lamp.bbmodel' });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(spawned).toEqual([{ exe, args: [join(root, 'a b', 'lamp.bbmodel')] }]);
    const out = await call('app_control', { action: 'open_in_desktop', file: '../lamp.bbmodel' });
    expect(code(out)).toBe('PATH_OUTSIDE_ROOT');
    expect(spawned).toHaveLength(1);
  });
});

describe('headless tools', () => {
  it('honours --render-default and the per-call render option', async () => {
    const { call } = await setup({ renderDefault: 'none' });
    await call('model_create', { file: 'm.bbmodel', template: 'generic' });
    const ops = [{ op: 'add_cube', name: 'c', from: [0, 0, 0], size: [4, 4, 4] }];
    expect(imagesOf(await call('model_edit', { file: 'm.bbmodel', ops }))).toHaveLength(0);
    const sheet = imagesOf(await call('model_edit', { file: 'm.bbmodel', ops, render: 'sheet' }));
    expect(pngSize(sheet[0]!.data!)).toEqual({ width: 1024, height: 1024 });
  });

  it('model_render uv: a texture without readable pixels still gets its tile, and the summary says why', async () => {
    const { call, root } = await setup();
    await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
    await call('texture_edit', { file: 'm.bbmodel', ops: [{ op: 'create', name: 'stone', width: 16, height: 16, fill: '#c82828' }] });
    const file = join(root, 'm.bbmodel');
    const model = JSON.parse(readFileSync(file, 'utf8')) as { textures: Array<Record<string, unknown>> };
    delete model.textures[0]!.source;
    model.textures[0]!.relative_path = 'gone.png';
    writeFileSync(file, JSON.stringify(model));
    const res = await call('model_render', { file: 'm.bbmodel', views: ['iso'], uv: true });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(structured<{ views: string[] }>(res).views).toEqual(['iso', 'uv']);
    expect(imagesOf(res)).toHaveLength(1);
    expect(textOf(res)).toMatch(/uv tile has no texture image \(missing\), outlines shown over the checker: /);
    const unknown = await call('model_render', { file: 'm.bbmodel', views: ['iso'], uv: 'nothing.png' });
    expect(unknown.isError).toBe(true);
  });

  it('imports a PNG into a texture, compares with the previous revision and exports inline', async () => {
    const { call, root } = await setup();
    await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
    writeFileSync(join(root, 'paint.png'), encodePng(createImage(16, 16, [200, 40, 40, 255])));
    const tex = await call('texture_edit', { file: 'm.bbmodel', ops: [{ op: 'import_png', path: 'paint.png', replace: 'm' }] });
    expect(tex.isError, textOf(tex)).toBeFalsy();
    expect(imagesOf(tex)).toHaveLength(1);

    const cmp = await call('model_render', { file: 'm.bbmodel', compare: 'previous', views: ['iso'] });
    expect(cmp.isError, textOf(cmp)).toBeFalsy();
    expect(structured<{ views: string[] }>(cmp).views.length).toBe(2);

    const inline = await call('model_convert', { file: 'm.bbmodel', format: 'java_block', inline: true });
    expect(structured<{ json: { elements: unknown[] } }>(inline).json.elements).toHaveLength(1);

    const first = await call('model_convert', { file: 'm.bbmodel', format: 'java_block' });
    expect(structured<{ written: Array<{ path: string }> }>(first).written.map((w) => w.path)).toEqual(['m.json', 'm.png']);
    const again = await call('model_convert', { file: 'm.bbmodel', format: 'java_block' });
    expect(code(again)).toBe('FILE_EXISTS');
  });

  it('exports textures that differ only by case to distinct files', async () => {
    const { call, root } = await setup();
    await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
    for (const [name, fill] of [['Stone', '#c82828'], ['stone', '#2828c8']] as const) {
      const r = await call('texture_edit', { file: 'm.bbmodel', ops: [{ op: 'create', name, width: 16, height: 16, fill }] });
      expect(r.isError, textOf(r)).toBeFalsy();
    }
    const cubes = await call('model_edit', {
      file: 'm.bbmodel',
      ops: [
        { op: 'add_cube', name: 'a', from: [0, 0, 0], to: [4, 4, 4], texture: 'Stone' },
        { op: 'add_cube', name: 'b', from: [4, 0, 0], to: [8, 4, 4], texture: 'stone' },
      ],
    });
    expect(cubes.isError, textOf(cubes)).toBeFalsy();
    const ex = await call('model_convert', { file: 'm.bbmodel', format: 'java_block', out: 'out/m.json' });
    expect(ex.isError, textOf(ex)).toBeFalsy();
    const paths = structured<{ written: Array<{ path: string }> }>(ex).written.map((w) => w.path);
    expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(paths.length);
    expect(paths).toContain('out/stone_2.png');
    expect(readFileSync(join(root, 'out/Stone.png')).equals(Buffer.from(encodePng(createImage(16, 16, [200, 40, 40, 255]))))).toBe(true);
  });

  it('lists the history of a model whose current file is corrupt (D-FIX-HISTORY-CORRUPT)', async () => {
    const { call, root } = await setup();
    await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
    await call('model_edit', { file: 'm.bbmodel', ops: [{ op: 'add_cube', name: 'c', from: [0, 0, 0], to: [4, 4, 4] }] });
    writeFileSync(join(root, 'm.bbmodel'), '{ not json');
    const list = await call('model_history', { file: 'm.bbmodel' });
    expect(list.isError, textOf(list)).toBeFalsy();
    expect(textOf(list)).toContain('unreadable');
    const out = structured<{ revision?: string; note?: string; revisions: Array<{ revision: string }> }>(list);
    expect(out.revision).toBeUndefined();
    expect(out.note).toMatch(/JSON/);
    expect(out.revisions.length).toBeGreaterThan(0);
    const back = await call('model_history', { file: 'm.bbmodel', action: 'revert', revision: out.revisions[0]!.revision });
    expect(back.isError, textOf(back)).toBeFalsy();
  });

  it('lists and reverts the history of a deleted model; read-only lists but refuses the revert', async () => {
    const { call, root } = await setup();
    await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
    await call('model_edit', { file: 'm.bbmodel', ops: [{ op: 'add_cube', name: 'c', from: [0, 0, 0], to: [4, 4, 4] }] });
    rmSync(join(root, 'm.bbmodel'));
    const list = await call('model_history', { file: 'm.bbmodel' });
    expect(list.isError, textOf(list)).toBeFalsy();
    expect(textOf(list)).toContain('missing');
    const out = structured<{ revision?: string; note?: string; revisions: Array<{ revision: string }> }>(list);
    expect(out.revision).toBeUndefined();
    expect(out.note).toMatch(/no longer exists/);
    expect(out.revisions.length).toBeGreaterThan(0);
    const none = await call('model_history', { file: 'never.bbmodel' });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toContain('FILE_NOT_FOUND');

    const ro = await connectInMemory({ root, readOnly: true });
    cleanups.push(ro.close);
    const roCall = (name: string, args: Record<string, unknown>) => ro.client.callTool({ name, arguments: args });
    expect((await roCall('model_history', { file: 'm.bbmodel' })).isError).toBeFalsy();
    const refused = await roCall('model_history', { file: 'm.bbmodel', action: 'revert', revision: out.revisions[0]!.revision });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('WRITE_FORBIDDEN');
    expect(existsSync(join(root, 'm.bbmodel'))).toBe(false);

    const back = await call('model_history', { file: 'm.bbmodel', action: 'revert', revision: out.revisions[0]!.revision });
    expect(back.isError, textOf(back)).toBeFalsy();
    expect(existsSync(join(root, 'm.bbmodel'))).toBe(true);
  });

  it('a png export needs a .png out: it cannot replace a model file with image bytes', async () => {
    const { call, root } = await setup();
    await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
    const before = readFileSync(join(root, 'm.bbmodel'));
    const bad = await call('model_convert', { file: 'm.bbmodel', format: 'png', out: 'm.bbmodel', overwrite: true });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain('INVALID_ARGUMENT');
    expect(readFileSync(join(root, 'm.bbmodel')).equals(before)).toBe(true);
    const ok = await call('model_convert', { file: 'm.bbmodel', format: 'png', out: 'shot.PNG' });
    expect(ok.isError, textOf(ok)).toBeFalsy();
    expect(existsSync(join(root, 'shot.PNG'))).toBe(true);
    // A "x.png" link to the model is judged by where it leads (file links need developer mode on Windows).
    let linked = true;
    try {
      symlinkSync(join(root, 'm.bbmodel'), join(root, 'x.png'), 'file');
    } catch {
      linked = false;
    }
    if (linked) {
      const viaLink = await call('model_convert', { file: 'm.bbmodel', format: 'png', out: 'x.png', overwrite: true });
      expect(viaLink.isError).toBe(true);
      expect(textOf(viaLink)).toContain('INVALID_ARGUMENT');
      expect(readFileSync(join(root, 'm.bbmodel')).equals(before)).toBe(true);
    }
  });

  it('imports Java JSON with its textures from the resource-pack layout', async () => {
    const { call, root } = await setup();
    mkdirSync(join(root, 'assets/demo/models/block'), { recursive: true });
    mkdirSync(join(root, 'assets/demo/textures/block'), { recursive: true });
    writeFileSync(join(root, 'assets/demo/textures/block/crate.png'), encodePng(createImage(16, 16, [120, 80, 40, 255])));
    writeFileSync(
      join(root, 'assets/demo/models/block/crate.json'),
      JSON.stringify({ textures: { all: 'demo:block/crate' }, elements: [{ from: [2, 0, 2], to: [14, 12, 14], faces: { north: { texture: '#all', uv: [0, 0, 12, 12] } } }] }),
    );
    const res = await call('model_convert', { action: 'import', format: 'java_block', source: 'assets/demo/models/block/crate.json' });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(structured<{ file: string }>(res).file).toBe('assets/demo/models/block/crate.bbmodel');
    expect(JSON.stringify(structured(res))).not.toContain('texture_missing');
    const insp = await call('model_inspect', { file: 'assets/demo/models/block/crate.bbmodel', detail: 'summary' });
    expect(structured<{ textures: Array<{ width: number }> }>(insp).textures[0]!.width).toBe(16);
  });

  describe('minor handler defects (D-FIX-MINOR-HANDLERS)', () => {
    /** An incompressible PNG of a few KiB (a seeded generator keeps the size stable). */
    const noisePng = (seed: number) => {
      const img = createImage(40, 40, [0, 0, 0, 255]);
      let x = seed * 2654435761;
      for (let i = 0; i < img.data.length; i++) {
        x = (Math.imul(x, 1103515245) + 12345) >>> 0;
        img.data[i] = x >>> 24;
      }
      return encodePng(img);
    };
    const javaJson = (links: string[]) => ({
      textures: Object.fromEntries(links.map((l, i) => [`t${i}`, l])),
      elements: [{ from: [0, 0, 0], to: [4, 4, 4], faces: { north: { texture: '#t0', uv: [0, 0, 4, 4] } } }],
    });

    it('refuses links that would embed more PNG data than the file cap, before building the model', async () => {
      const { call, root } = await setup({ maxFileMb: 0.1 }); // file cap 104 857 B
      const one = noisePng(1);
      expect(one.length).toBeGreaterThan(5000);
      expect(one.length).toBeLessThan(10_000);
      writeFileSync(join(root, 'x.png'), one);
      // Every link is its own texture with the PNG embedded as base64: 4 links fit, 40 cannot.
      writeFileSync(join(root, 'few.json'), JSON.stringify(javaJson(Array.from({ length: 4 }, (_, i) => `ns${i}:x`))));
      const ok = await call('model_convert', { action: 'import', format: 'java_block', source: 'few.json' });
      expect(ok.isError).toBeFalsy();
      writeFileSync(join(root, 'same.json'), JSON.stringify(javaJson(Array.from({ length: 40 }, (_, i) => `ns${i}:x`))));
      const big = await call('model_convert', { action: 'import', format: 'java_block', source: 'same.json' });
      expect(code(big)).toBe('LIMIT_EXCEEDED');
      expect(textOf(big)).toContain('texture links'); // refused before the import, not by the later save cap
    });

    it('keeps two texture files that differ only by case apart on a case-sensitive root', async (ctx) => {
      const { call, root } = await setup();
      writeFileSync(join(root, 'Stone.png'), encodePng(createImage(16, 16, [200, 40, 40, 255])));
      writeFileSync(join(root, 'stone.png'), encodePng(createImage(16, 16, [40, 40, 200, 255])));
      if (readdirSync(root).filter((f) => f.toLowerCase() === 'stone.png').length < 2) return ctx.skip(); // case-insensitive file system
      writeFileSync(join(root, 'c.json'), JSON.stringify(javaJson(['Stone', 'stone'])));
      const res = await call('model_convert', { action: 'import', format: 'java_block', source: 'c.json' });
      expect(res.isError, textOf(res)).toBeFalsy();
      // The pixels, not the count: a shared (case-folded) read would give both textures the red of Stone.png.
      const saved = JSON.parse(readFileSync(join(root, 'c.bbmodel'), 'utf8')) as { textures: Array<{ name: string; source: string }> };
      const firstPixel = (i: number) => Array.from(dataUrlToImage(saved.textures[i]!.source).data.slice(0, 4));
      expect(saved.textures).toHaveLength(2);
      // Whatever the texture order: one red (Stone.png) and one blue (stone.png), never red twice.
      expect([firstPixel(0), firstPixel(1)].map((p) => p.join(',')).sort()).toEqual(['200,40,40,255', '40,40,200,255']);
    });

    it('refuses an export to a target a parallel call just created (overwrite:false is atomic)', async () => {
      const { call } = await setup();
      await call('model_create', { file: 'm.bbmodel', template: 'generic' });
      const png = () => call('model_convert', { file: 'm.bbmodel', format: 'png', out: 'r.png', render: { size: 64 } });
      const codes = (await Promise.all([png(), png(), png()])).map((r) => (r.isError ? code(r) : 'ok'));
      expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
      expect(codes.filter((c) => c === 'FILE_EXISTS')).toHaveLength(2);
    });

    it('answers import_png on a directory with INVALID_ARGUMENT naming the path', async () => {
      const { call, root } = await setup();
      await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
      mkdirSync(join(root, 'pics'));
      const res = await call('texture_edit', { file: 'm.bbmodel', ops: [{ op: 'import_png', path: 'pics', replace: 'm' }] });
      expect(code(res)).toBe('INVALID_ARGUMENT');
      expect(textOf(res)).toContain('pics');
    });

    it('points an animation-less export at animation_edit (and says Java has no animation mode)', async () => {
      const { call } = await setup();
      await call('model_create', { file: 'g.bbmodel', template: 'generic' });
      const gen = await call('model_convert', { file: 'g.bbmodel', format: 'bedrock_animation', inline: true });
      expect(code(gen)).toBe('NOT_FOUND');
      expect(textOf(gen)).toContain('animation_edit');
      await call('model_create', { file: 'j.bbmodel', template: 'java_block' });
      const java = await call('model_convert', { file: 'j.bbmodel', format: 'bedrock_animation', inline: true });
      expect(textOf(java)).toContain('no animation mode');
      expect(textOf(java)).not.toContain('animation_edit');
    });
  });

  it('validate suggestions apply unchanged through model_edit', async () => {
    const { call } = await setup();
    await call('model_create', { file: 'j.bbmodel', template: 'java_block' });
    await call('model_edit', { file: 'j.bbmodel', ops: [{ op: 'add_cube', name: 'spike', from: [6, 16, 6], to: [10, 40, 10] }], validate: false, render: 'none' });
    const v = await call('model_validate', { file: 'j.bbmodel', java_version: '1.20.1' });
    const fixes = structured<{ issues: Array<{ rule: string; suggested_ops?: unknown[] }> }>(v).issues.filter((i) => i.suggested_ops);
    expect(fixes.map((i) => i.rule)).toContain('java.element_bounds');
    const apply = await call('model_edit', { file: 'j.bbmodel', ops: fixes.flatMap((i) => i.suggested_ops!), render: 'none' });
    expect(apply.isError, textOf(apply)).toBeFalsy();
    const again = await call('model_validate', { file: 'j.bbmodel', rules: ['java.element_bounds'] });
    expect(structured<{ counts: { error: number } }>(again).counts.error).toBe(0);
  });
});

describe('parallel mutations on one file (agent-UX F5)', () => {
  it('runs model_edit and texture_edit on the same file one after another, both succeed', async () => {
    const { call } = await setup();
    await call('model_create', { file: 'par.bbmodel', template: 'java_block' });
    for (let round = 0; round < 3; round++) {
      const [a, b] = await Promise.all([
        call('model_edit', { file: 'par.bbmodel', ops: [{ op: 'add_cube', name: `c${round}`, from: [0, 0, 0], size: [1, 1, 1] }], render: 'none' }),
        call('texture_edit', { file: 'par.bbmodel', ops: [{ op: 'fill', color: round % 2 ? '#ff0000' : '#00ff00' }], preview: false }),
      ]);
      expect(a.isError, textOf(a)).toBeFalsy();
      expect(b.isError, textOf(b)).toBeFalsy();
    }
    const insp = await call('model_inspect', { file: 'par.bbmodel' });
    expect(textOf(insp)).toMatch(/c0[\s\S]*c1[\s\S]*c2/);
  });
});

describe('Bedrock export then import round trip keeps the texture (fidelity F3)', () => {
  it('finds the PNG the exporter wrote, named after the texture', async () => {
    const { call } = await setup();
    await call('model_create', { file: 'crit.bbmodel', template: 'bedrock_entity' });
    await call('model_edit', { file: 'crit.bbmodel', ops: [{ op: 'add_cube', name: 'body', parent: 'root', from: [-4, 0, -4], size: [8, 8, 8], texture: 'crit' }], render: 'none' });
    const ex = await call('model_convert', { file: 'crit.bbmodel', action: 'export', format: 'bedrock_geometry', out: 'rt/crit_model.geo.json' });
    expect(ex.isError, textOf(ex)).toBeFalsy();
    const im = await call('model_convert', { action: 'import', format: 'bedrock_geometry', source: 'rt/crit_model.geo.json', out: 'rt/back.bbmodel' });
    expect(im.isError, textOf(im)).toBeFalsy();
    const insp = structured<{ counts: { textures: number } }>(await call('model_inspect', { file: 'rt/back.bbmodel', detail: 'summary' }));
    expect(insp.counts.textures).toBe(1);
  });
});

describe('animation_edit (headless)', () => {
  it('animates, saves a revision with history, returns tracks and frames; renders and inspects the poses', async () => {
    const { call } = await setup({ renderDefault: 'none' });
    const file = 'anim/mob.bbmodel';
    await call('model_create', { file, template: 'bedrock_entity' });
    await call('model_edit', {
      file,
      ops: [{ op: 'add_tree', parent: 'root', mirror: 'x', nodes: [{ group: 'leg', origin: [2, 6, 0], children: [{ cube: 'leg', from: [1, 0, -1], to: [3, 6, 1], texture: 'mob' }] }] }],
    });
    const res = await call('animation_edit', {
      file,
      ops: [
        { op: 'create_animation', name: 'animation.mob.walk', length: 1 },
        { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [25, 0, 0] }, { time: 0.5, value: [-25, 0, 0] }, { time: 1, value: [25, 0, 0] }] },
        { op: 'copy_keyframes', from: 'leg_l', to: 'leg_r', offset: 0.5 },
      ],
    });
    expect(res.isError, textOf(res)).toBeFalsy();
    const out = structured<{ revision: string; previous_revision: string; animations: Array<{ name: string; tracks: string }> }>(res);
    expect(out.revision).not.toBe(out.previous_revision);
    expect(out.animations[0]!.tracks).toBe('leg_l rotation: 0 [25,0,0], 0.5 [-25,0,0], 1 [25,0,0]\nleg_r rotation: 0 [-25,0,0], 0.5 [25,0,0], 1 [-25,0,0]');
    expect(textOf(res)).toContain('Frames of "animation.mob.walk" (iso) at 0, 0.25, 0.5, 0.75 s:');
    const [frames] = imagesOf(res);
    expect(pngSize(frames!.data!)).toEqual({ width: 512, height: 512 });

    const hist = await call('model_history', { file });
    expect(textOf(hist)).toContain('animation_edit: create_animation "animation.mob.walk"');

    const render = await call('model_render', { file, animation: 'walk', time: [0, 0.5], views: ['right'], size: 64 });
    expect(render.isError, textOf(render)).toBeFalsy();
    expect(structured<{ views: string[] }>(render).views).toEqual(['right 0s', 'right 0.5s']);
    const insp = await call('model_inspect', { file, detail: 'animations' });
    expect(textOf(insp)).toContain('animation.mob.walk (loop, 1 s, 6 keyframes, 2 bones)\n  leg_l rotation: 0 [25,0,0]');

    // Exported as Blockbench would: X rotations negated.
    const ex = await call('model_convert', { file, format: 'bedrock_animation', inline: true });
    const json = structured<{ json: { animations: Record<string, { bones: Record<string, { rotation: unknown }> }> } }>(ex).json;
    expect(json.animations['animation.mob.walk']!.bones['leg_r']!.rotation).toEqual({ '0.0': [25, 0, 0], '0.5': [-25, 0, 0], '1.0': [25, 0, 0] });

    // A failing op changes nothing and names its index.
    const bad = await call('animation_edit', { file, ops: [{ op: 'delete_animation', animation: 'walk' }, { op: 'set_keyframes', animation: 'walk', bone: 'leg_l', rotation: [{ time: 0, value: 0 }] }] });
    expect(bad.isError).toBe(true);
    expect(structured<{ error: { code: string; opIndex: number } }>(bad).error).toMatchObject({ code: 'NOT_FOUND', opIndex: 1 });
    // Dry run: nothing saved, no frames for a deletion.
    const dry = await call('animation_edit', { file, dry_run: true, ops: [{ op: 'delete_animation', animation: 'walk' }] });
    expect(structured<{ removed: string[]; revision: string }>(dry)).toMatchObject({ removed: ['animation.mob.walk'], revision: out.revision });
    expect(imagesOf(dry)).toHaveLength(0);
  });

  it('refuses Java blocks (no Animate mode in Blockbench)', async () => {
    const { call } = await setup();
    await call('model_create', { file: 'b.bbmodel', template: 'java_block' });
    expect(code(await call('animation_edit', { file: 'b.bbmodel', ops: [{ op: 'create_animation', name: 'x' }] }))).toBe('UNSUPPORTED');
  });
});
