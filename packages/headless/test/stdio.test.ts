/**
 * End-to-end: spawns the BUILT CLI (packages/headless/dist/cli.js, rebuilt by `npm test`'s
 * `tsc -b`) on a temp root and drives it over REAL stdio with the SDK v2 client.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES } from '@bbmcp/core';
import { CLI, REPO_ROOT, connectStdio, contentOf, imagesOf, pngSize, structured, tempRoot, textOf } from './helpers.js';

const FIXTURES = join(REPO_ROOT, 'packages', 'core', 'test', 'fixtures');
const errorCode = (res: unknown) => structured<{ error?: { code: string } }>(res).error?.code;

type Conn = Awaited<ReturnType<typeof connectStdio>>;

const root = tempRoot();
const outside = tempRoot('bbmcp-outside-');
let conn: Conn;

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing: run "npm run build" (npm test runs tsc -b first).`);
  writeFileSync(join(outside.dir, 'secret.bbmodel'), '{}');
  writeFileSync(join(outside.dir, 'secret.png'), 'x');
  conn = await connectStdio(['--root', root.dir]);
}, 30000);

afterAll(async () => {
  await conn?.close();
  root.cleanup();
  outside.cleanup();
});

const call = (name: string, args: Record<string, unknown>) => conn.client.callTool({ name, arguments: args });

describe('headless server over real stdio', () => {
  it('negotiates 2026-07-28 with a probing client and 2025-11-25 with a legacy client', async () => {
    expect(conn.client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect(conn.client.getProtocolEra()).toBe('modern');
    const legacy = await connectStdio(['--root', root.dir], 'legacy');
    try {
      expect(legacy.client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
      expect((await legacy.client.listTools()).tools.length).toBe(TOOL_NAMES.length);
    } finally {
      await legacy.close();
    }
  });

  it('lists the tools in the fixed order with annotations, _meta and output schemas', async () => {
    const { tools } = await conn.client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ['model_list', 'model_inspect', 'model_render', 'model_validate']) {
      expect(by[name]!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
    for (const name of ['model_create', 'model_edit', 'texture_edit', 'model_convert', 'model_history']) {
      expect(by[name]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    expect(by['app_control']!.annotations?.destructiveHint).toBe(false);
    for (const name of ['model_inspect', 'model_edit', 'model_render']) expect(by[name]!._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(by['model_inspect']!._meta?.['anthropic/maxResultSizeChars']).toBe(200000);
    expect(by['model_convert']!._meta?.['anthropic/maxResultSizeChars']).toBe(200000);
    for (const t of tools) expect(t.outputSchema?.type).toBe('object');
    expect(conn.client.getInstructions()).toContain('Efficient loop');
  });

  it('creates, edits with add_tree + $refs + mirror, renders, validates, converts and reverts', async () => {
    const created = await call('model_create', { file: 'mobs/critter.bbmodel', template: 'bedrock_entity' });
    expect(created.isError).toBeFalsy();
    const rev0 = structured<{ revision: string; outline: string }>(created).revision;
    expect(structured<{ outline: string }>(created).outline).toContain('root');

    const edit = await call('model_edit', {
      file: 'mobs/critter.bbmodel',
      if_revision: rev0,
      ops: [
        {
          op: 'add_tree',
          parent: 'root',
          mirror: 'x',
          nodes: [
            { group: 'body', as: 'body', origin: [0, 8, 0], children: [{ cube: 'torso', from: [-4, 6, -6], to: [4, 12, 6], texture: 'critter' }] },
            { group: 'leg', as: 'leg', origin: [-2.5, 6, -4], children: [{ cube: 'leg_cube', from: [-4, 0, -6], to: [-1, 6, -3], texture: 'critter' }] },
          ],
        },
        { op: 'update', target: '$leg_r', rotate_by: [10, 0, 0] },
        { op: 'add_cube', name: 'tail', parent: '$body', from: [-1, 10, 6], size: [2, 2, 4], texture: 'critter' },
      ],
    });
    expect(edit.isError, textOf(edit)).toBeFalsy();
    const out = structured<{ revision: string; created: Record<string, string>; applied: number; lints: string }>(edit);
    expect(out.applied).toBe(3);
    expect(Object.keys(out.created)).toEqual(expect.arrayContaining(['$body', '$leg_l', '$leg_r']));
    expect(out.lints).toBe('ran');
    const thumb = imagesOf(edit);
    expect(thumb).toHaveLength(1); // default render: thumb
    expect(pngSize(thumb[0]!.data!)).toEqual({ width: 256, height: 256 });

    const inspect = await call('model_inspect', { file: 'mobs/critter.bbmodel', path: 'root/**' });
    expect(textOf(inspect)).toMatch(/leg_l[\s\S]*leg_r/);

    const sheet = await call('model_render', { file: 'mobs/critter.bbmodel' });
    expect(structured<{ views: string[] }>(sheet).views).toEqual(['front', 'right', 'top', 'iso']);
    expect(pngSize(imagesOf(sheet)[0]!.data!)).toEqual({ width: 1024, height: 1024 });

    const validate = await call('model_validate', { file: 'mobs/critter.bbmodel' });
    expect(validate.isError).toBeFalsy();
    expect(structured<{ format: string }>(validate).format).toBe('bedrock_entity');

    const exp = await call('model_convert', { file: 'mobs/critter.bbmodel', format: 'bedrock_geometry' });
    expect(exp.isError, textOf(exp)).toBeFalsy();
    const links = contentOf(exp).filter((c) => c.type === 'resource_link');
    expect(links.map((l) => l.name)).toEqual(expect.arrayContaining(['critter.geo.json']));
    for (const l of links) expect(existsSync(fileURLToPath(l.uri!))).toBe(true);
    expect(existsSync(join(root.dir, 'mobs', 'critter.geo.json'))).toBe(true);

    const png = await call('model_convert', { file: 'mobs/critter.bbmodel', format: 'png', render: { views: ['iso'], layout: 'single' } });
    expect(contentOf(png).some((c) => c.type === 'resource_link' && c.mimeType === 'image/png')).toBe(true);
    const preview = imagesOf(png)[0]!;
    expect(Math.max(...Object.values(pngSize(preview.data!)))).toBeLessThanOrEqual(256);
    expect(existsSync(join(root.dir, 'mobs', 'critter_render.png'))).toBe(true);

    const hist = await call('model_history', { file: 'mobs/critter.bbmodel' });
    const revisions = structured<{ revisions: Array<{ revision: string }> }>(hist).revisions.map((r) => r.revision);
    expect(revisions).toContain(rev0);
    const revert = await call('model_history', { file: 'mobs/critter.bbmodel', action: 'revert', revision: rev0 });
    expect(revert.isError, textOf(revert)).toBeFalsy();
    expect(structured<{ revision: string; reverted_from: string }>(revert)).toMatchObject({ revision: rev0, reverted_from: out.revision });
    const after = await call('model_inspect', { file: 'mobs/critter.bbmodel', detail: 'summary' });
    expect(structured<{ revision: string }>(after).revision).toBe(rev0);
  });

  it('rejects root escapes end to end', async () => {
    await call('model_create', { file: 'mobs/critter.bbmodel', template: 'bedrock_entity', overwrite: true });
    const secret = join(outside.dir, 'secret.bbmodel');
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['model_inspect', { file: '../secret.bbmodel' }],
      ['model_inspect', { file: secret }],
      // A backslash separates folders only on Windows (elsewhere it is part of a file name).
      ...(process.platform === 'win32' ? [['model_inspect', { file: '..\\..\\secret.bbmodel' }] as [string, Record<string, unknown>]] : []),
      ['model_create', { file: '../escaped.bbmodel', template: 'generic' }],
      ['model_list', { glob: '../**/*.bbmodel' }],
      ['model_render', { file: 'mobs/critter.bbmodel', reference: join(outside.dir, 'secret.png') }],
      ['model_convert', { file: 'mobs/critter.bbmodel', format: 'java_block', out: '../../escaped.json' }],
      ['model_convert', { action: 'import', format: 'java_block', source: secret }],
      ['texture_edit', { file: 'mobs/critter.bbmodel', ops: [{ op: 'import_png', path: join(outside.dir, 'secret.png') }] }],
      ['app_control', { action: 'open_in_desktop', file: secret }],
    ];
    if (process.platform === 'win32') {
      attempts.push(['model_inspect', { file: '\\\\?\\C:\\Windows\\win.ini' }], ['model_inspect', { file: 'CON.bbmodel' }], ['model_inspect', { file: 'mobs/critter.bbmodel:evil' }]);
    }
    for (const [name, args] of attempts) {
      const res = await call(name, args);
      expect(res.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      if (process.env['BBMCP_DEBUG']) console.log(name, JSON.stringify(args), '=>', textOf(res).split('\n')[0]);
      expect(structured<{ error: { code: string } }>(res).error.code, `${name} ${JSON.stringify(args)}: ${textOf(res)}`).toBe(
        name === 'model_list' ? 'INVALID_ARGUMENT' : 'PATH_OUTSIDE_ROOT',
      );
    }
    await expect(conn.client.readResource({ uri: `bbmodel://..%2F${'secret.bbmodel'}` })).rejects.toThrow();
  });

  it('exports and imports Bedrock animations through model_convert: round trip, replace/add, history, escapes', async () => {
    mkdirSync(join(root.dir, 'anim'), { recursive: true });
    copyFileSync(join(FIXTURES, 'convert', 'animation', 'creature_animated.bbmodel'), join(root.dir, 'anim', 'creature.bbmodel'));
    // The same creature without its animations.
    const plain = JSON.parse(readFileSync(join(FIXTURES, 'bedrock_creature.bbmodel'), 'utf8')) as Record<string, unknown>;
    delete plain['animations'];
    writeFileSync(join(root.dir, 'anim', 'plain.bbmodel'), JSON.stringify(plain));
    const golden = JSON.parse(readFileSync(join(FIXTURES, 'convert', 'animation', 'creature_animated.animation.json'), 'utf8')) as { animations: Record<string, unknown> };
    const names = Object.keys(golden.animations);
    type AnimList = { animations?: Array<{ name: string; keyframes: number; bones: number }> };

    // model_inspect lists them (text and structured).
    const inspect = await call('model_inspect', { file: 'anim/creature.bbmodel', detail: 'summary' });
    expect(structured<AnimList>(inspect).animations!.map((a) => a.name)).toEqual(names);
    expect(textOf(inspect)).toContain(`Animations (${names.length}): ${names[0]} (`);

    // Export: <model>.animation.json next to the model, identical to the hand-derived golden file.
    const exp = await call('model_convert', { file: 'anim/creature.bbmodel', format: 'bedrock_animation' });
    expect(exp.isError, textOf(exp)).toBeFalsy();
    expect(structured(exp)).toMatchObject({ action: 'export', format: 'bedrock_animation', animations: names, written: [{ path: 'anim/creature.animation.json', kind: 'animation' }] });
    const link = contentOf(exp).find((c) => c.type === 'resource_link')!;
    expect(link.name).toBe('creature.animation.json');
    expect(fileURLToPath(link.uri!)).toBe(join(root.dir, 'anim', 'creature.animation.json'));
    expect(JSON.parse(readFileSync(join(root.dir, 'anim', 'creature.animation.json'), 'utf8'))).toEqual(golden);
    expect(errorCode(await call('model_convert', { file: 'anim/creature.bbmodel', format: 'bedrock_animation' }))).toBe('FILE_EXISTS');

    // Import into the same creature without animations: a new revision of that file.
    const before = structured<{ revision: string }>(await call('model_inspect', { file: 'anim/plain.bbmodel', detail: 'summary' })).revision;
    const imp = await call('model_convert', { action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: 'anim/creature.animation.json' });
    expect(imp.isError, textOf(imp)).toBeFalsy();
    const impOut = structured<{ file: string; revision: string; animations: string[]; replaced: string[]; written: unknown[] }>(imp);
    expect(impOut).toMatchObject({ file: 'anim/plain.bbmodel', action: 'import', animations: names, replaced: [], written: [{ path: 'anim/plain.bbmodel', kind: 'bbmodel' }] });
    expect(impOut.revision).not.toBe(before);
    // Round trip: the imported animations export to the same JSON.
    const again = await call('model_convert', { file: 'anim/plain.bbmodel', format: 'bedrock_animation', inline: true });
    expect(structured<{ json: unknown }>(again).json).toEqual(golden);

    // replace (default) keeps the count; add appends; a subset by name.
    const replaced = await call('model_convert', { action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: 'anim/creature.animation.json' });
    expect(structured<{ replaced: string[] }>(replaced).replaced).toEqual(names);
    const added = await call('model_convert', { action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: 'anim/creature.animation.json', animations: [names[0]!], animation_mode: 'add' });
    expect(structured(added)).toMatchObject({ animations: [names[0]], replaced: [] });
    const list = structured<AnimList>(await call('model_inspect', { file: 'anim/plain.bbmodel', detail: 'summary' })).animations!;
    expect(list.map((a) => a.name)).toEqual([...names, names[0]]);

    // History: the import is a revision like any edit, and can be reverted.
    const hist = structured<{ revisions: Array<{ revision: string; summary?: string }> }>(await call('model_history', { file: 'anim/plain.bbmodel' }));
    expect(hist.revisions[0]!.summary).toContain('imported 1 animation(s) from anim/creature.animation.json');
    const revert = await call('model_history', { file: 'anim/plain.bbmodel', action: 'revert', revision: before });
    expect(revert.isError, textOf(revert)).toBeFalsy();
    expect(structured<AnimList>(await call('model_inspect', { file: 'anim/plain.bbmodel', detail: 'summary' })).animations).toBeUndefined();

    // Errors and escapes.
    writeFileSync(join(outside.dir, 'secret.animation.json'), JSON.stringify(golden));
    const failures: Array<[Record<string, unknown>, string]> = [
      [{ action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: join(outside.dir, 'secret.animation.json') }, 'PATH_OUTSIDE_ROOT'],
      [{ action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: '../secret.animation.json' }, 'PATH_OUTSIDE_ROOT'],
      [{ format: 'bedrock_animation', file: 'anim/creature.bbmodel', out: '../../escaped.animation.json' }, 'PATH_OUTSIDE_ROOT'],
      [{ action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel' }, 'INVALID_ARGUMENT'],
      [{ action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: 'anim/creature.animation.json', out: 'x.bbmodel' }, 'INVALID_ARGUMENT'],
      [{ action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: 'anim/creature.bbmodel' }, 'PARSE_ERROR'],
      [{ action: 'import', format: 'bedrock_animation', file: 'anim/plain.bbmodel', source: 'anim/creature.animation.json', animations: ['nope'] }, 'NOT_FOUND'],
      [{ format: 'bedrock_animation', file: 'anim/plain.bbmodel' }, 'NOT_FOUND'],
    ];
    for (const [args, code] of failures) expect(errorCode(await call('model_convert', args)), JSON.stringify(args)).toBe(code);
    expect(existsSync(join(root.dir, '..', 'escaped.animation.json'))).toBe(false);
  });

  it('needs "file", answers WRONG_MODE for desktop-only actions, and serves resources and prompts', async () => {
    const noFile = await call('model_inspect', {});
    expect(textOf(noFile)).toContain('Pass "file"');
    const wrong = await call('app_control', { action: 'select', file: 'mobs/critter.bbmodel', nodes: 'body' });
    expect(structured<{ error: { code: string } }>(wrong).error.code).toBe('WRONG_MODE');

    const { resources } = await conn.client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining(['bbmodel://mobs/critter.bbmodel', 'bbmcp://reference/java-block', 'bbmcp://reference/bedrock-entity', 'bbmcp://guide/style']));
    const outline = await conn.client.readResource({ uri: 'bbmodel://mobs/critter.bbmodel' });
    expect((outline.contents[0] as { text: string }).text).toContain('root');
    const tex = await conn.client.readResource({ uri: 'bbmodel://mobs/critter.bbmodel/textures/critter' });
    expect((tex.contents[0] as { mimeType: string; blob: string }).mimeType).toBe('image/png');
    expect(pngSize((tex.contents[0] as { blob: string }).blob)).toEqual({ width: 64, height: 64 });
    const java = await conn.client.readResource({ uri: 'bbmcp://reference/java-block' });
    expect((java.contents[0] as { text: string }).text).toContain('java.element_bounds');

    const { prompts } = await conn.client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(['new-model', 'review', 'animate', 'texture-pass']);
    const p = await conn.client.getPrompt({ name: 'new-model', arguments: { subject: 'a small fox', format: 'bedrock_entity' } });
    expect((p.messages[0]!.content as { text: string }).text).toContain('model_create {file: "a_small_fox.bbmodel", template: "bedrock_entity"}');
  });

  it('refuses writes in --read-only mode and refuses to start without --root', async () => {
    mkdirSync(join(root.dir, 'ro'), { recursive: true });
    const ro = await connectStdio(['--root', root.dir, '--read-only']);
    try {
      const res = await ro.client.callTool({ name: 'model_create', arguments: { file: 'ro/x.bbmodel', template: 'generic' } });
      expect(structured<{ error: { code: string } }>(res).error.code).toBe('WRITE_FORBIDDEN');
      const read = await ro.client.callTool({ name: 'model_inspect', arguments: { file: 'mobs/critter.bbmodel' } });
      expect(read.isError).toBeFalsy();
    } finally {
      await ro.close();
    }
    await expect(connectStdio([])).rejects.toThrow();
  });
});

describe('headless server over real stdio with two roots', () => {
  const a = tempRoot('bbmcp-two-a-');
  const b = tempRoot('bbmcp-two-b-');
  const folderName = (p: string) => p.split(/[\\/]/).pop()!;
  let two: Conn;

  beforeAll(async () => {
    writeFileSync(join(b.dir, 'seed.bbmodel'), '{}');
    two = await connectStdio(['--root', a.dir, '--root', b.dir]);
  }, 30000);

  afterAll(async () => {
    await two?.close();
    a.cleanup();
    b.cleanup();
  });

  const callTwo = (name: string, args: Record<string, unknown>) => two.client.callTool({ name, arguments: args });

  it('announces the roots in the instructions and on stderr', async () => {
    const instructions = two.client.getInstructions() ?? '';
    expect(instructions).toContain(`@${folderName(a.dir)} (primary), @${folderName(b.dir)}`);
    expect(instructions).toContain('"@name/relative/path"');
    expect(instructions.length).toBeLessThan(4000);
    await vi.waitFor(() => expect(two.stderr()).toContain(`@${folderName(a.dir)}=`));
    expect(two.stderr()).toContain('(primary)');
  });

  it('creates, edits, lists, renders and reverts across the two roots', async () => {
    const nameB = folderName(b.dir);
    const created = await callTwo('model_create', { file: 'one.bbmodel', template: 'java_block' });
    expect(created.isError, textOf(created)).toBeFalsy();
    expect(structured<{ file: string }>(created).file).toBe('one.bbmodel');
    const inB = await callTwo('model_create', { file: `@${nameB}/two.bbmodel`, template: 'bedrock_entity' });
    expect(inB.isError, textOf(inB)).toBeFalsy();
    const rev0 = structured<{ file: string; revision: string }>(inB);
    expect(rev0.file).toBe(`@${nameB}/two.bbmodel`);
    expect(existsSync(join(b.dir, 'two.bbmodel'))).toBe(true);
    expect(existsSync(join(a.dir, 'two.bbmodel'))).toBe(false);

    const edit = await callTwo('model_edit', { file: `@${nameB}/two.bbmodel`, if_revision: rev0.revision, ops: [{ op: 'add_cube', name: 'c', parent: 'root', from: [0, 0, 0], size: [4, 4, 4] }] });
    expect(edit.isError, textOf(edit)).toBeFalsy();
    expect(imagesOf(edit)).toHaveLength(1);
    const list = structured<{ models: Array<{ file: string }> }>(await callTwo('model_list', { glob: '**/*.bbmodel' }));
    expect(list.models.map((m) => m.file)).toEqual(['one.bbmodel', `@${nameB}/seed.bbmodel`, `@${nameB}/two.bbmodel`]);
    const onlyB = structured<{ models: Array<{ file: string }> }>(await callTwo('model_list', { glob: `@${nameB}/t*.bbmodel` }));
    expect(onlyB.models.map((m) => m.file)).toEqual([`@${nameB}/two.bbmodel`]);
    expect(structured<{ views: string[] }>(await callTwo('model_render', { file: `@${nameB}/two.bbmodel` })).views).toEqual(['front', 'right', 'top', 'iso']);

    const revert = await callTwo('model_history', { file: `@${nameB}/two.bbmodel`, action: 'revert', revision: rev0.revision });
    expect(revert.isError, textOf(revert)).toBeFalsy();
    expect(existsSync(join(b.dir, '.bbmcp', 'history'))).toBe(true);
    expect(existsSync(join(a.dir, '.bbmcp'))).toBe(false);

    const outline = await two.client.readResource({ uri: `bbmodel://%40${nameB}/two.bbmodel` });
    expect((outline.contents[0] as { text: string }).text).toContain(`@${nameB}/two.bbmodel`);
    const { resources } = await two.client.listResources();
    expect(resources.map((r) => r.uri)).toContain(`bbmodel://%40${nameB}/two.bbmodel`);
  });

  it('edits both roots end to end: history per root, exports next to each model, cross-root reads, animations', async () => {
    const nameA = folderName(a.dir);
    const nameB = folderName(b.dir);
    const pA = await callTwo('model_create', { file: 'edit-a.bbmodel', template: 'bedrock_entity' });
    const pB = await callTwo('model_create', { file: `@${nameB}/sub/edit-b.bbmodel`, template: 'bedrock_entity' });
    expect(pA.isError || pB.isError, textOf(pA) + textOf(pB)).toBeFalsy();
    const add = (file: string, name: string) =>
      callTwo('model_edit', { file, ops: [{ op: 'add_tree', parent: 'root', nodes: [{ group: name, origin: [0, 8, 0], children: [{ cube: `${name}_c`, from: [-2, 0, -2], size: [4, 8, 4] }] }] }], render: 'none' });
    for (const [file, name] of [['edit-a.bbmodel', 'head'], [`@${nameB}/sub/edit-b.bbmodel`, 'head'], [`@${nameB}/sub/edit-b.bbmodel`, 'tail']] as const) {
      const r = await add(file, name);
      expect(r.isError, textOf(r)).toBeFalsy();
    }
    // An absolute path inside the second root is shown in the @name form.
    const abs = await callTwo('model_inspect', { file: join(b.dir, 'sub', 'edit-b.bbmodel'), detail: 'summary' });
    expect(structured<{ file: string; counts: { groups: number } }>(abs)).toMatchObject({ file: `@${nameB}/sub/edit-b.bbmodel`, counts: { groups: 3 } });
    // History is kept per root, in that root's .bbmcp.
    const histA = structured<{ revisions: unknown[] }>(await callTwo('model_history', { file: 'edit-a.bbmodel' })).revisions;
    const histB = structured<{ revisions: unknown[] }>(await callTwo('model_history', { file: `@${nameB}/sub/edit-b.bbmodel` })).revisions;
    // Earlier revisions only: one edit in the primary root, two in the second.
    expect(histA).toHaveLength(1);
    expect(histB).toHaveLength(2);
    expect(existsSync(join(a.dir, '.bbmcp', 'history'))).toBe(true);
    expect(existsSync(join(b.dir, '.bbmcp', 'history'))).toBe(true);
    // Default export goes next to the model, in its own root; the result path keeps the @name form.
    const geo = await callTwo('model_convert', { file: `@${nameB}/sub/edit-b.bbmodel`, format: 'bedrock_geometry' });
    expect(structured<{ written: Array<{ path: string }> }>(geo).written.map((w) => w.path)).toContain(`@${nameB}/sub/edit-b.geo.json`);
    expect(existsSync(join(b.dir, 'sub', 'edit-b.geo.json'))).toBe(true);
    // An explicit "out" in the primary root, written from a model of the second root.
    const png = await callTwo('model_convert', { file: `@${nameB}/sub/edit-b.bbmodel`, format: 'png', out: 'renders/b.png', render: { views: ['iso'], layout: 'single', size: 64 } });
    expect(png.isError, textOf(png)).toBeFalsy();
    expect(existsSync(join(a.dir, 'renders', 'b.png'))).toBe(true);
    // Reads across roots are fine: a reference image from the primary root next to a model of the second.
    const ref = await callTwo('model_render', { file: `@${nameB}/sub/edit-b.bbmodel`, reference: `@${nameA}/renders/b.png`, views: ['front'], size: 64 });
    expect(structured<{ views: string[] }>(ref).views).toEqual(['front', 'reference']);
    // Animations across roots: the file exported in root B is imported into the model of root A.
    writeFileSync(
      join(b.dir, 'sub', 'nod.animation.json'),
      JSON.stringify({ format_version: '1.8.0', animations: { 'animation.nod': { loop: true, animation_length: 1, bones: { head: { rotation: { '0.0': [0, 0, 0], '0.5': [20, 0, 0], '1.0': [0, 0, 0] } } } } } }),
    );
    const imp = await callTwo('model_convert', { action: 'import', format: 'bedrock_animation', file: 'edit-a.bbmodel', source: `@${nameB}/sub/nod.animation.json` });
    expect(imp.isError, textOf(imp)).toBeFalsy();
    expect(textOf(imp)).toContain(`from @${nameB}/sub/nod.animation.json into edit-a.bbmodel`);
    const exp = await callTwo('model_convert', { file: 'edit-a.bbmodel', format: 'bedrock_animation' });
    expect(structured<{ written: Array<{ path: string }> }>(exp).written[0]!.path).toBe('edit-a.animation.json');
    const back = JSON.parse(readFileSync(join(a.dir, 'edit-a.animation.json'), 'utf8')) as { animations: Record<string, { bones: Record<string, unknown> }> };
    expect(Object.keys(back.animations['animation.nod']!.bones)).toEqual(['head']);
    // Escapes from the second root are still refused for every new path argument.
    for (const args of [
      { file: `@${nameB}/sub/edit-b.bbmodel`, format: 'bedrock_geometry', out: `@${nameB}/../escaped.geo.json` },
      { file: 'edit-a.bbmodel', format: 'bedrock_animation', out: `@${nameB}/../../escaped.animation.json`, overwrite: true },
      { action: 'import', format: 'bedrock_animation', file: 'edit-a.bbmodel', source: `@${nameB}/../${folderName(outside.dir)}/secret.animation.json` },
    ]) {
      const res = await callTwo('model_convert', args);
      expect(errorCode(res), `${JSON.stringify(args)}: ${textOf(res)}`).toBe('PATH_OUTSIDE_ROOT');
    }
  });

  it('keeps every guarantee for both roots: unknown @name, escapes, links crossing roots', async () => {
    const nameB = folderName(b.dir);
    const unknown = await callTwo('model_inspect', { file: '@nope/x.bbmodel' });
    expect(structured<{ error: { code: string } }>(unknown).error.code).toBe('INVALID_ARGUMENT');
    expect(textOf(unknown)).toContain(`@${folderName(a.dir)} (primary), @${nameB}`);

    symlinkSync(b.dir, join(a.dir, 'to-b'), 'junction');
    symlinkSync(outside.dir, join(b.dir, 'to-outside'), 'junction');
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['model_inspect', { file: 'to-b/seed.bbmodel' }],
      ['model_inspect', { file: `@${nameB}/to-outside/secret.bbmodel` }],
      ['model_inspect', { file: `@${nameB}/../${folderName(outside.dir)}/secret.bbmodel` }],
      ['model_inspect', { file: join(outside.dir, 'secret.bbmodel') }],
      ['model_create', { file: 'to-b/new.bbmodel', template: 'generic' }],
      ['model_create', { file: `@${nameB}/../escaped.bbmodel`, template: 'generic' }],
      ['app_control', { action: 'open_in_desktop', file: 'to-b/seed.bbmodel' }],
    ];
    for (const [name, args] of attempts) {
      const res = await callTwo(name, args);
      expect(res.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(structured<{ error: { code: string } }>(res).error.code, `${name} ${JSON.stringify(args)}: ${textOf(res)}`).toBe('PATH_OUTSIDE_ROOT');
    }
    expect(existsSync(join(b.dir, 'new.bbmodel'))).toBe(false);
    await expect(two.client.readResource({ uri: `bbmodel://%40${nameB}/..%2F..%2Fsecret.bbmodel` })).rejects.toThrow();
  });

  it('applies --read-only to every root and names colliding folders with -2', async () => {
    const x = tempRoot('bbmcp-x-');
    const y = tempRoot('bbmcp-y-');
    try {
      mkdirSync(join(x.dir, 'models'));
      mkdirSync(join(y.dir, 'models'));
      writeFileSync(join(y.dir, 'models', 'm.bbmodel'), '{}');
      const ro = await connectStdio(['--root', join(x.dir, 'models'), '--root', join(y.dir, 'models'), '--read-only']);
      try {
        expect(ro.client.getInstructions()).toContain('@models (primary), @models-2');
        for (const file of ['n.bbmodel', '@models-2/n.bbmodel']) {
          const res = await ro.client.callTool({ name: 'model_create', arguments: { file, template: 'generic' } });
          expect(structured<{ error: { code: string } }>(res).error.code, file).toBe('WRITE_FORBIDDEN');
        }
        const read = await ro.client.callTool({ name: 'model_list', arguments: { glob: '**/*.bbmodel' } });
        expect(structured<{ models: Array<{ file: string }> }>(read).models.map((m) => m.file)).toEqual(['@models-2/m.bbmodel']);
        await vi.waitFor(() => expect(ro.stderr()).toContain('(read-only)'));
      } finally {
        await ro.close();
      }
    } finally {
      x.cleanup();
      y.cleanup();
    }
  });

  it('refuses to start when a root is missing or listed twice', async () => {
    await expect(connectStdio(['--root', a.dir, '--root', join(a.dir, 'missing')])).rejects.toThrow();
    await expect(connectStdio(['--root', a.dir, '--root', a.dir])).rejects.toThrow();
  });
});
