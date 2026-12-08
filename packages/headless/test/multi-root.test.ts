/**
 * Several --root folders through the real server (SDK client over the in-memory transport):
 * CLI parsing, the instructions, addressing in every tool, results that pass back unchanged,
 * per-root history, resources with "@name", open_in_desktop, read-only and the escape classes.
 * (The same server over real stdio: stdio.test.ts.)
 */
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createImage, encodePng, serverInstructions } from '@bbmcp/core';
import { createPathGuard } from '@bbmcp/core/node';
import { HELP, bbmodelUri, headlessInstructions, parseArgs, type LaunchEnv } from '../src/index.js';
import { connectInMemory, structured, tempRoot, textOf } from './helpers.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const code = (res: unknown) => structured<{ error?: { code: string } }>(res).error?.code;
const WIN = process.platform === 'win32';

/** Two roots, "alpha" (primary) and "beta", plus an outside folder holding a secret. */
async function setup(opts: Record<string, unknown> = {}, launch?: Parameters<typeof connectInMemory>[1]) {
  const alpha = tempRoot('bbmcp-alpha-');
  const beta = tempRoot('bbmcp-beta-');
  const outside = tempRoot('bbmcp-outside-');
  writeFileSync(join(outside.dir, 'secret.bbmodel'), '{}');
  writeFileSync(join(outside.dir, 'secret.png'), 'x');
  const options = { root: alpha.dir, additionalRoots: [beta.dir], ...opts };
  const conn = await connectInMemory(options, launch);
  cleanups.push(alpha.cleanup, beta.cleanup, outside.cleanup, conn.close);
  const call = (name: string, args: Record<string, unknown>) => conn.client.callTool({ name, arguments: args });
  const names = conn.ctx.guard.roots.map((r) => r.name);
  return { alpha: alpha.dir, beta: beta.dir, outside: outside.dir, call, client: conn.client, ctx: conn.ctx, names };
}

describe('CLI: --root is repeatable', () => {
  it('collects every --root in order; the first is the primary', () => {
    expect(parseArgs(['--root', 'a', '--root=b', '--root', 'c', '--read-only'])).toEqual({
      kind: 'run',
      options: { root: 'a', additionalRoots: ['b', 'c'], readOnly: true },
    });
    expect(parseArgs(['--read-only', '--root', 'x', '--history-limit', '3', '--root', 'y'])).toEqual({
      kind: 'run',
      options: { root: 'x', additionalRoots: ['y'], readOnly: true, historyLimit: 3 },
    });
  });
  it('keeps the single-root options exactly as before (no additionalRoots key)', () => {
    const r = parseArgs(['--root', 'm']);
    expect(r).toEqual({ kind: 'run', options: { root: 'm' } });
    expect(r.kind === 'run' && 'additionalRoots' in r.options).toBe(false);
  });
  it('still requires a root, and refuses an empty or valueless one', () => {
    const none = parseArgs(['--read-only']);
    expect(none.kind === 'error' && none.message).toContain('--root <dir> is required');
    expect(parseArgs([]).kind).toBe('error');
    expect(parseArgs(['--root', 'a', '--root']).kind).toBe('error');
    expect(parseArgs(['--root', 'a', '--root', ' ']).kind).toBe('error');
    expect(parseArgs(['--root', 'a', '--root', '--read-only']).kind).toBe('error');
  });
  it('documents the repetition and the @name syntax in --help', () => {
    expect(HELP).toContain('repeatable');
    expect(HELP).toContain('@<folder name>/<path>');
    expect(HELP).toContain('--root <dir2>');
  });
  it('a root listed twice is refused at startup, naming both', async () => {
    const r = tempRoot();
    cleanups.push(r.cleanup);
    await expect(connectInMemory({ root: r.dir, additionalRoots: [r.dir] })).rejects.toThrow(/same folder/);
    await expect(connectInMemory({ root: r.dir, additionalRoots: [join(r.dir, 'missing')] })).rejects.toThrow(/does not exist/);
  });
});

describe('server instructions', () => {
  it('are the shared text, unchanged, with one root', async () => {
    const { ctx } = await setup();
    const one = await createPathGuard(ctx.guard.root);
    expect(headlessInstructions(one)).toBe(serverInstructions('headless'));
    expect(headlessInstructions(one)).not.toContain('@');
  });
  it('mention the roots and the @name/ syntax with several roots, and stay under 4000 characters', async () => {
    const { client, names } = await setup();
    const text = client.getInstructions() ?? '';
    expect(text).toContain(`@${names[0]} (primary), @${names[1]}`);
    expect(text).toContain('"@name/relative/path"');
    expect(text).toContain('Efficient loop');
    expect(text).not.toContain('under the server root:');
    expect(text.length).toBeLessThan(4000);
  });
  it('stay under 4000 characters even with a lot of roots', async () => {
    const dirs = [tempRoot('r-'), ...Array.from({ length: 30 }, () => tempRoot('r-'))];
    cleanups.push(...dirs.map((d) => d.cleanup));
    const guard = await createPathGuard(dirs.map((d) => d.dir));
    const text = headlessInstructions(guard);
    expect(text.length).toBeLessThan(4000);
    expect(text).toContain('+19 more');
  });
});

describe('addressing through the tools', () => {
  it('creates, inspects, edits and validates in either root; results use the same address form', async () => {
    const { call, names, alpha, beta } = await setup();
    const [a, b] = names as [string, string];
    const inAlpha = await call('model_create', { file: 'mobs/one.bbmodel', template: 'java_block' });
    expect(structured<{ file: string }>(inAlpha).file).toBe('mobs/one.bbmodel');
    expect(existsSync(join(alpha, 'mobs', 'one.bbmodel'))).toBe(true);
    const inBeta = await call('model_create', { file: `@${b}/props/two.bbmodel`, template: 'java_block' });
    expect(inBeta.isError, textOf(inBeta)).toBeFalsy();
    expect(structured<{ file: string }>(inBeta).file).toBe(`@${b}/props/two.bbmodel`);
    expect(textOf(inBeta)).toContain(`@${b}/props/two.bbmodel`);
    expect(existsSync(join(beta, 'props', 'two.bbmodel'))).toBe(true);
    expect(existsSync(join(alpha, 'props'))).toBe(false);

    for (const file of [`@${b}/props/two.bbmodel`, join(beta, 'props', 'two.bbmodel'), `@${b.toUpperCase()}/props/../props/two.bbmodel`]) {
      const insp = await call('model_inspect', { file, detail: 'summary' });
      expect(insp.isError, `${file}: ${textOf(insp)}`).toBeFalsy();
      expect(structured<{ file: string }>(insp).file).toBe(`@${b}/props/two.bbmodel`);
    }
    const edit = await call('model_edit', { file: `@${b}/props/two.bbmodel`, ops: [{ op: 'add_cube', name: 'c', from: [0, 0, 0], size: [4, 4, 4] }], render: 'none' });
    expect(edit.isError, textOf(edit)).toBeFalsy();
    expect(structured<{ file: string }>(edit).file).toBe(`@${b}/props/two.bbmodel`);
    const tex = await call('texture_edit', { file: `@${b}/props/two.bbmodel`, ops: [{ op: 'fill', color: '#ff0000' }], preview: false });
    expect(tex.isError, textOf(tex)).toBeFalsy();
    const val = await call('model_validate', { file: `@${b}/props/two.bbmodel` });
    expect(structured<{ file: string }>(val).file).toBe(`@${b}/props/two.bbmodel`);
    const render = await call('model_render', { file: `@${b}/props/two.bbmodel`, views: ['iso'], layout: 'single' });
    expect(render.isError, textOf(render)).toBeFalsy();
    const info = await call('app_control', { action: 'project_info', file: `@${b}/props/two.bbmodel` });
    expect(structured<{ file: string }>(info).file).toBe(`@${b}/props/two.bbmodel`);
    // The primary model is untouched and still answers to its plain path.
    const one = await call('model_inspect', { file: `@${a}/mobs/one.bbmodel`, detail: 'summary' });
    expect(structured<{ file: string }>(one).file).toBe('mobs/one.bbmodel');
  });

  it('answers an unknown @name with INVALID_ARGUMENT listing the roots, in every tool', async () => {
    const { call, names } = await setup();
    for (const [name, args] of [
      ['model_inspect', { file: '@nope/x.bbmodel' }],
      ['model_create', { file: '@nope/x.bbmodel', template: 'generic' }],
      ['model_list', { glob: '@nope/**' }],
      ['model_convert', { file: '@nope/x.bbmodel', format: 'java_block' }],
      ['app_control', { action: 'open_in_desktop', file: '@nope/x.bbmodel' }],
    ] as const) {
      const res = await call(name, args as Record<string, unknown>);
      expect(code(res), name).toBe('INVALID_ARGUMENT');
      expect(textOf(res), name).toContain(`@${names[0]} (primary), @${names[1]}`);
    }
  });

  it('lists every root, restricts with @name/ and prints paths that pass back unchanged', async () => {
    const { call, names } = await setup();
    const b = names[1]!;
    await call('model_create', { file: 'a1.bbmodel', template: 'generic' });
    await call('model_create', { file: `@${b}/b1.bbmodel`, template: 'generic' });
    await call('model_create', { file: `@${b}/sub/b2.bbmodel`, template: 'generic' });
    const all = structured<{ models: Array<{ file: string; name: string }> }>(await call('model_list', { glob: '**/*.bbmodel' }));
    expect(all.models.map((m) => m.file)).toEqual(['a1.bbmodel', `@${b}/b1.bbmodel`, `@${b}/sub/b2.bbmodel`]);
    expect(all.models.map((m) => m.name)).toEqual(['a1', 'b1', 'b2']);
    const only = structured<{ models: Array<{ file: string }> }>(await call('model_list', { glob: `@${b}/**/*.bbmodel` }));
    expect(only.models.map((m) => m.file)).toEqual([`@${b}/b1.bbmodel`, `@${b}/sub/b2.bbmodel`]);
    const text = textOf(await call('model_list', { glob: '**/*.bbmodel' }));
    expect(text).toContain(`@${b}/sub/b2.bbmodel (`);
    for (const m of all.models) expect((await call('model_inspect', { file: m.file, detail: 'summary' })).isError).toBeFalsy();
    // Pagination over both roots.
    const first = structured<{ models: Array<{ file: string }>; next_cursor?: string }>(await call('model_list', { glob: '**/*.bbmodel', limit: 2 }));
    expect(first.models).toHaveLength(2);
    const second = structured<{ models: Array<{ file: string }>; next_cursor?: string }>(await call('model_list', { glob: '**/*.bbmodel', limit: 2, cursor: first.next_cursor }));
    expect([...first.models, ...second.models].map((m) => m.file)).toEqual(all.models.map((m) => m.file));
    expect(second.next_cursor).toBeUndefined();
    const none = await call('model_list', { glob: 'zzz/**' });
    expect(textOf(none)).toContain('under the roots');
  });

  it('keeps history per root, lists and reverts through @name/', async () => {
    const { call, names, alpha, beta } = await setup();
    const b = names[1]!;
    const created = structured<{ revision: string }>(await call('model_create', { file: `@${b}/h.bbmodel`, template: 'generic' }));
    await call('model_edit', { file: `@${b}/h.bbmodel`, ops: [{ op: 'add_cube', name: 'c', from: [0, 0, 0], size: [2, 2, 2] }], render: 'none' });
    expect(existsSync(join(beta, '.bbmcp', 'history'))).toBe(true);
    expect(existsSync(join(alpha, '.bbmcp'))).toBe(false);
    const hist = await call('model_history', { file: `@${b}/h.bbmodel` });
    expect(structured<{ file: string; revisions: Array<{ revision: string }> }>(hist).file).toBe(`@${b}/h.bbmodel`);
    expect(structured<{ revisions: Array<{ revision: string }> }>(hist).revisions.map((r) => r.revision)).toContain(created.revision);
    const rev = await call('model_history', { file: `@${b}/h.bbmodel`, action: 'revert', revision: created.revision });
    expect(rev.isError, textOf(rev)).toBeFalsy();
    expect(structured<{ file: string }>(rev).file).toBe(`@${b}/h.bbmodel`);
    const cmp = await call('model_render', { file: `@${b}/h.bbmodel`, compare: 'previous', views: ['iso'] });
    expect(cmp.isError, textOf(cmp)).toBeFalsy();
  });

  it('exports next to the model in ITS root, and imports from a root', async () => {
    const { call, names, alpha, beta } = await setup();
    const b = names[1]!;
    await call('model_create', { file: `@${b}/blk/lamp.bbmodel`, template: 'java_block' });
    const ex = await call('model_convert', { file: `@${b}/blk/lamp.bbmodel`, format: 'java_block' });
    expect(ex.isError, textOf(ex)).toBeFalsy();
    expect(structured<{ written: Array<{ path: string }> }>(ex).written.map((w) => w.path)).toEqual([`@${b}/blk/lamp.json`, `@${b}/blk/lamp.png`]);
    expect(existsSync(join(beta, 'blk', 'lamp.json'))).toBe(true);
    expect(existsSync(join(alpha, 'blk'))).toBe(false);
    const png = await call('model_convert', { file: `@${b}/blk/lamp.bbmodel`, format: 'png', render: { views: ['iso'], layout: 'single' } });
    expect(structured<{ written: Array<{ path: string }> }>(png).written.map((w) => w.path)).toEqual([`@${b}/blk/lamp_render.png`]);
    const back = await call('model_convert', { action: 'import', format: 'java_block', source: `@${b}/blk/lamp.json`, out: `@${b}/blk/back.bbmodel` });
    expect(back.isError, textOf(back)).toBeFalsy();
    expect(structured<{ file: string }>(back).file).toBe(`@${b}/blk/back.bbmodel`);
    const defaultOut = await call('model_convert', { action: 'import', format: 'java_block', source: `@${b}/blk/lamp.json`, overwrite: true });
    expect(structured<{ file: string }>(defaultOut).file).toBe(`@${b}/blk/lamp.bbmodel`);
    // An explicit relative "out" resolves against the primary root, as every relative path does.
    const toPrimary = await call('model_convert', { file: `@${b}/blk/lamp.bbmodel`, format: 'java_block', out: 'exports/lamp.json', overwrite: true });
    expect(toPrimary.isError, textOf(toPrimary)).toBeFalsy();
    expect(existsSync(join(alpha, 'exports', 'lamp.json'))).toBe(true);
  });

  it('looks Java textures up in the source root only, even when roots are named "models" and "textures" (FUNC-MR-2)', async () => {
    const primary = tempRoot('bbmcp-primary-');
    const holder = tempRoot('bbmcp-holder-');
    cleanups.push(primary.cleanup, holder.cleanup);
    const models = join(holder.dir, 'models');
    const textures = join(holder.dir, 'textures');
    const pack = join(holder.dir, 'packroot');
    mkdirSync(join(textures, 'block'), { recursive: true });
    mkdirSync(join(pack, 'assets', 'mc', 'models', 'block'), { recursive: true });
    mkdirSync(join(pack, 'assets', 'mc', 'textures', 'block'), { recursive: true });
    mkdirSync(models);
    const blk = JSON.stringify({ textures: { all: 'block/stone' }, elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { north: { texture: '#all', uv: [0, 0, 16, 16] } } }] });
    const png = encodePng(createImage(16, 16, [120, 120, 120, 255]));
    writeFileSync(join(models, 'blk.json'), blk);
    writeFileSync(join(textures, 'block', 'stone.png'), png);
    writeFileSync(join(pack, 'assets', 'mc', 'models', 'block', 'blk.json'), blk);
    writeFileSync(join(pack, 'assets', 'mc', 'textures', 'block', 'stone.png'), png);
    const conn = await connectInMemory({ root: primary.dir, additionalRoots: [models, textures, pack] });
    cleanups.push(conn.close);
    const call = (name: string, args: Record<string, unknown>) => conn.client.callTool({ name, arguments: args });
    // Before the fix: INVALID_ARGUMENT 'Unknown root "@textures"' (or, with a root named "textures", its PNG was read).
    const top = await call('model_convert', { action: 'import', format: 'java_block', source: '@models/blk.json', out: '@models/blk_imp.bbmodel' });
    expect(top.isError, textOf(top)).toBeFalsy();
    expect(JSON.stringify(structured(top))).toContain('texture_missing');
    // The resource-pack layout inside a non-primary root still finds assets/<ns>/textures.
    const inPack = await call('model_convert', { action: 'import', format: 'java_block', source: '@packroot/assets/mc/models/block/blk.json' });
    expect(inPack.isError, textOf(inPack)).toBeFalsy();
    expect(JSON.stringify(structured(inPack))).not.toContain('texture_missing');
  });

  it('reads PNGs of any root for texture import and render reference; refuses the outside', async () => {
    const { call, names, beta, outside } = await setup();
    const b = names[1]!;
    writeFileSync(join(beta, 'paint.png'), encodePng(createImage(16, 16, [10, 200, 10, 255])));
    await call('model_create', { file: 'm.bbmodel', template: 'java_block' });
    const imp = await call('texture_edit', { file: 'm.bbmodel', ops: [{ op: 'import_png', path: `@${b}/paint.png`, replace: 'm' }], preview: false });
    expect(imp.isError, textOf(imp)).toBeFalsy();
    const ref = await call('model_render', { file: 'm.bbmodel', reference: `@${b}/paint.png`, views: ['iso'] });
    expect(ref.isError, textOf(ref)).toBeFalsy();
    const bad = await call('texture_edit', { file: 'm.bbmodel', ops: [{ op: 'import_png', path: join(outside, 'secret.png') }], preview: false });
    expect(code(bad)).toBe('PATH_OUTSIDE_ROOT');
  });

  it('opens files of any root in the desktop app, and refuses the outside', async () => {
    const exe = join('C:\\Program Files', 'Blockbench', 'Blockbench.exe');
    const spawned: Array<{ exe: string; args: string[] }> = [];
    const env: LaunchEnv = { platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, homedir: 'C:\\Users\\u', isFile: (p) => p === exe };
    const { call, names, beta, outside } = await setup({}, { launch: { env, spawner: (e, a) => (spawned.push({ exe: e, args: a }), { pid: 7 }) } });
    const b = names[1]!;
    await call('model_create', { file: `@${b}/lamp.bbmodel`, template: 'java_block' });
    const res = await call('app_control', { action: 'open_in_desktop', file: `@${b}/lamp.bbmodel` });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(structured<{ file: string }>(res).file).toBe(`@${b}/lamp.bbmodel`);
    expect(spawned).toEqual([{ exe, args: [join(beta, 'lamp.bbmodel')] }]);
    const out = await call('app_control', { action: 'open_in_desktop', file: join(outside, 'secret.bbmodel') });
    expect(code(out)).toBe('PATH_OUTSIDE_ROOT');
    expect(spawned).toHaveLength(1);
  });
});

describe('resources with @name', () => {
  it('lists models of every root and reads them through the encoded @ (bbmodel://%40name/...)', async () => {
    const { call, client, names } = await setup();
    const b = names[1]!;
    await call('model_create', { file: 'p.bbmodel', template: 'java_block' });
    await call('model_create', { file: `@${b}/q.bbmodel`, template: 'java_block' });
    expect(bbmodelUri(`@${b}/q.bbmodel`)).toBe(`bbmodel://%40${b}/q.bbmodel`);
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining(['bbmodel://p.bbmodel', `bbmodel://%40${b}/q.bbmodel`]));
    const outline = await client.readResource({ uri: `bbmodel://%40${b}/q.bbmodel` });
    const text = (outline.contents[0] as { text: string }).text;
    expect(text).toContain(`@${b}/q.bbmodel`);
    expect(text).toContain(`bbmodel://%40${b}/q.bbmodel/textures/`);
    const tex = await client.readResource({ uri: `bbmodel://%40${b}/q.bbmodel/textures/q` });
    expect((tex.contents[0] as { mimeType: string }).mimeType).toBe('image/png');
    const plain = await client.readResource({ uri: 'bbmodel://p.bbmodel' });
    expect((plain.contents[0] as { text: string }).text).toContain('p.bbmodel');
  });
  it('a raw "@" in a URI is dropped by URL parsing (the host), so it can only reach the primary root', async () => {
    const { call, client, names } = await setup();
    await call('model_create', { file: `@${names[1]}/q.bbmodel`, template: 'generic' });
    await expect(client.readResource({ uri: `bbmodel://@${names[1]}/q.bbmodel` })).rejects.toThrow(/does not exist/);
  });
  it('refuses an unknown root and escapes in a resource URI', async () => {
    const { client, outside, names } = await setup();
    await expect(client.readResource({ uri: 'bbmodel://%40nope/q.bbmodel' })).rejects.toThrow(/Unknown root/);
    await expect(client.readResource({ uri: `bbmodel://%40${names[1]}/..%2F..%2Fsecret.bbmodel` })).rejects.toThrow();
    await expect(client.readResource({ uri: `bbmodel://${encodeURIComponent(join(outside, 'secret.bbmodel'))}` })).rejects.toThrow();
  });
});

describe('guarantees hold for every root', () => {
  it('refuses writes in every root with --read-only, and still reads', async () => {
    const { call, names, beta } = await setup({ readOnly: true });
    const b = names[1]!;
    writeFileSync(join(beta, 'r.bbmodel'), '{}');
    for (const file of ['x.bbmodel', `@${b}/x.bbmodel`]) {
      expect(code(await call('model_create', { file, template: 'generic' })), file).toBe('WRITE_FORBIDDEN');
    }
    expect(code(await call('model_convert', { file: `@${b}/r.bbmodel`, format: 'java_block', out: `@${b}/o.json` }))).not.toBe(undefined);
    expect(existsSync(join(beta, 'x.bbmodel'))).toBe(false);
    expect(existsSync(join(beta, 'o.json'))).toBe(false);
    const list = structured<{ models: Array<{ file: string }> }>(await call('model_list', { glob: '**/*.bbmodel' }));
    expect(list.models.map((m) => m.file)).toEqual([`@${b}/r.bbmodel`]);
  });

  it('refuses .. escapes, sibling prefixes, absolute outside paths and write extensions in the second root', async () => {
    const { call, names, beta, outside } = await setup();
    const b = names[1]!;
    const sibling = `${beta}-extra`;
    mkdirSync(sibling);
    cleanups.push(() => import('node:fs').then((fs) => fs.rmSync(sibling, { recursive: true, force: true })));
    writeFileSync(join(sibling, 'x.bbmodel'), '{}');
    const attempts: Array<[string, Record<string, unknown>, string]> = [
      ['model_inspect', { file: `@${b}/../secret.bbmodel` }, 'PATH_OUTSIDE_ROOT'],
      ['model_inspect', { file: join(outside, 'secret.bbmodel') }, 'PATH_OUTSIDE_ROOT'],
      ['model_inspect', { file: join(sibling, 'x.bbmodel') }, 'PATH_OUTSIDE_ROOT'],
      ['model_inspect', { file: `@${b}/../${beta.split(/[\\/]/).pop()}-extra/x.bbmodel` }, 'PATH_OUTSIDE_ROOT'],
      ['model_create', { file: `@${b}/../escaped.bbmodel`, template: 'generic' }, 'PATH_OUTSIDE_ROOT'],
      ['model_convert', { action: 'import', format: 'java_block', source: join(outside, 'secret.bbmodel') }, 'PATH_OUTSIDE_ROOT'],
      ['model_convert', { file: 'x.bbmodel', format: 'png', out: `@${b}/evil.exe` }, 'INVALID_ARGUMENT'],
      ['model_inspect', { file: `@${b}/.bbmcp/history` }, 'PATH_OUTSIDE_ROOT'],
    ];
    await call('model_create', { file: 'x.bbmodel', template: 'java_block' });
    for (const [name, args, want] of attempts) {
      const res = await call(name, args);
      expect(code(res), `${name} ${JSON.stringify(args)}: ${textOf(res)}`).toBe(want);
    }
    expect(readdirSync(outside).sort()).toEqual(['secret.bbmodel', 'secret.png']);
  });

  it('refuses a junction inside one root that points into the other root or outside, for every tool path', async () => {
    const { call, names, alpha, beta, outside } = await setup();
    const b = names[1]!;
    writeFileSync(join(beta, 'b.bbmodel'), '{}');
    symlinkSync(beta, join(alpha, 'to-beta'), 'junction');
    symlinkSync(outside, join(alpha, 'to-outside'), 'junction');
    symlinkSync(alpha, join(beta, 'to-alpha'), 'junction');
    const res = await call('model_inspect', { file: 'to-beta/b.bbmodel' });
    expect(code(res)).toBe('PATH_OUTSIDE_ROOT');
    expect(textOf(res)).toContain('links may not cross roots');
    expect(textOf(res)).toContain(`@${b}/`);
    for (const file of ['to-beta/b.bbmodel', 'to-outside/secret.bbmodel', `@${b}/to-alpha/x.bbmodel`]) {
      expect(code(await call('model_inspect', { file })), file).toBe('PATH_OUTSIDE_ROOT');
    }
    expect(code(await call('model_create', { file: 'to-beta/new.bbmodel', template: 'generic' }))).toBe('PATH_OUTSIDE_ROOT');
    expect(code(await call('model_create', { file: 'to-outside/new.bbmodel', template: 'generic' }))).toBe('PATH_OUTSIDE_ROOT');
    expect(existsSync(join(beta, 'new.bbmodel'))).toBe(false);
    expect(existsSync(join(outside, 'new.bbmodel'))).toBe(false);
    const list = structured<{ models: Array<{ file: string }> }>(await call('model_list', { glob: '**/*.bbmodel' }));
    expect(list.models.map((m) => m.file)).toEqual([`@${b}/b.bbmodel`]);
  });

  it.runIf(WIN)('refuses Windows device, UNC, stream and reserved forms after @name/', async () => {
    const { call, names } = await setup();
    const b = names[1]!;
    for (const file of [`@${b}/CON.bbmodel`, `@${b}/a.bbmodel:evil`, `@${b}/a./b.bbmodel`, '\\\\?\\C:\\Windows\\win.ini', '\\\\server\\share\\a.bbmodel', `@${b}/C:\\Windows\\win.ini`]) {
      const res = await call('model_inspect', { file });
      expect(['PATH_OUTSIDE_ROOT', 'INVALID_ARGUMENT'], `${file}: ${textOf(res)}`).toContain(code(res));
    }
  });
});

describe('single-root behaviour is unchanged', () => {
  it('prints plain relative paths, treats "@" literally and does not mention roots', async () => {
    const root = tempRoot();
    cleanups.push(root.cleanup);
    mkdirSync(join(root.dir, '@x'));
    const conn = await connectInMemory({ root: root.dir });
    cleanups.push(conn.close);
    const call = (name: string, args: Record<string, unknown>) => conn.client.callTool({ name, arguments: args });
    const created = await call('model_create', { file: '@x/m.bbmodel', template: 'generic' });
    expect(structured<{ file: string }>(created).file).toBe('@x/m.bbmodel');
    expect(existsSync(join(root.dir, '@x', 'm.bbmodel'))).toBe(true);
    const list = structured<{ models: Array<{ file: string }> }>(await call('model_list', { glob: '**/*.bbmodel' }));
    expect(list.models.map((m) => m.file)).toEqual(['@x/m.bbmodel']);
    expect(conn.client.getInstructions()).toBe(serverInstructions('headless'));
    expect(textOf(await call('model_list', { glob: 'zzz/**' }))).toContain('under the root.');
  });
});
