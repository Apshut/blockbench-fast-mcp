/**
 * Desktop handler orchestration with the core engines mocked (they are built in parallel): target
 * project selection, compile → engine → diff → live patch in one undo step, revisions from the
 * re-compiled project, history mapped to Blockbench's undo stack, app_control, WRONG_MODE.
 */
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Core from '@bbmcp/core';
import { BbmcpError, ModelDoc, createImage, type DocDiff, type ToolResultLike } from '@bbmcp/core';
import type { LiveProject } from '../src/desktop/bb.js';
import { createDesktopHandlers } from '../src/desktop/handlers.js';
import { DesktopHost } from '../src/desktop/host.js';
import { DesktopRenderService } from '../src/desktop/render/service.js';
import type { PluginConfig } from '../src/config/config.js';
import { createFakeBlockbench, loadDoc, type FakeWorld } from './fake-blockbench.js';

const engine = vi.hoisted(() => ({ applyOps: vi.fn(), buildEditOutput: vi.fn(), diffDocs: vi.fn(), renderThumb: vi.fn() }));
vi.mock('@bbmcp/core', async (importOriginal) => ({ ...(await importOriginal<typeof Core>()), ...engine }));

const CUBE = '00000000-0000-4000-8000-000000000001';

function docWithCube(x: number): ModelDoc {
  const doc = ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: 'free', box_uv: false },
    name: 'test',
    resolution: { width: 16, height: 16 },
    elements: [], groups: [], outliner: [], textures: [],
  });
  doc.addCube({ name: 'cube', from: [x, 0, 0], to: [x + 4, 4, 4] }, { uuid: CUBE });
  return doc;
}

let world: FakeWorld;
let compiled: ModelDoc[];
let handlers: ReturnType<typeof createDesktopHandlers>;
const config: PluginConfig = { enabled: true, port: 1, requireToken: true, token: 'x'.repeat(43), exportFolder: '', renderDefault: 'thumb', renderer: 'blockbench' };

beforeEach(() => {
  vi.clearAllMocks();
  world = createFakeBlockbench();
  loadDoc(world, docWithCube(0));
  // Each compile returns the next document (the live state before, then after the patch).
  compiled = [docWithCube(0), docWithCube(2)];
  let i = 0;
  world.bb.Codecs.project = { compile: () => compiled[Math.min(i++, compiled.length - 1)]!.toJSON() };
  const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => config, files: () => { throw new Error('no fs in this test'); } });
  handlers = createDesktopHandlers(host);
});

async function call(name: keyof typeof handlers, input: Record<string, unknown>): Promise<ToolResultLike> {
  return handlers[name]!(input, {}) as Promise<ToolResultLike>;
}

function editResult(after: ModelDoc) {
  return {
    doc: after, previousRevision: 'x', revision: after.revision(), applied: 1, labels: {}, created: [], touched: [CUBE], removed: [], changes: [], warnings: [],
  };
}

describe('model_edit (desktop)', () => {
  it('patches the live project in one undo step and reports the re-compiled revision', async () => {
    const before = compiled[0]!;
    const after = docWithCube(2);
    engine.applyOps.mockReturnValue(editResult(after));
    engine.buildEditOutput.mockReturnValue({ revision: 'engine', previous_revision: 'engine', dry_run: false, applied: 1, created: {}, created_ids: [], changes: ['update: cube moved'], bounds: null, warnings: [] });
    const diff: DocDiff = {
      added: [], removed: [], moved: [], project: {},
      updated: [{ uuid: CUBE, changes: { from: [2, 0, 0], to: [6, 4, 4] } }],
      textures: { added: [], removed: [], updated: [] },
    };
    engine.diffDocs.mockReturnValue(diff);
    engine.renderThumb.mockImplementation(() => {
      throw new Error('renderer not ready');
    });

    const res = await call('model_edit', { ops: [{ op: 'update', target: 'cube', move: [2, 0, 0] }], dry_run: false, validate: true, if_revision: before.revision() });

    expect(engine.applyOps.mock.calls[0]![2]).toEqual({ ifRevision: before.revision(), validate: true });
    expect(world.node(CUBE).from).toEqual([2, 0, 0]);
    expect(world.undo.finish.map((f) => f.label)).toEqual(['MCP: model_edit (1 op)']);
    const sc = res.structuredContent as Record<string, unknown>;
    expect(sc.revision).toBe(compiled[1]!.revision());
    expect(sc.previous_revision).toBe(before.revision());
    expect(sc.project).toBe('11111111');
    // A failed render never fails an applied edit.
    expect(res.isError).toBeUndefined();
    expect(JSON.stringify(res.content)).toContain('image unavailable: renderer not ready');

    // The edit is listed in model_history (mapped to the undo stack) and can be reverted.
    const hist = await call('model_history', { action: 'list', limit: 20 });
    const revs = (hist.structuredContent as { revisions: Array<{ revision: string; summary: string }> }).revisions;
    expect(revs.map((r) => r.revision)).toEqual([compiled[1]!.revision(), before.revision()]);
    expect(revs[0]!.summary).toBe('MCP: model_edit (1 op) (current)');
    compiled.push(before);
    const reverted = await call('model_history', { action: 'revert', revision: before.revision(), limit: 20 });
    expect(world.bb.Undo.index).toBe(0);
    expect(reverted.structuredContent).toMatchObject({ action: 'revert', revision: before.revision() });
  });

  it('dry_run changes nothing live', async () => {
    const after = docWithCube(2);
    engine.applyOps.mockReturnValue(editResult(after));
    engine.buildEditOutput.mockReturnValue({ revision: after.revision(), previous_revision: 'x', dry_run: true, applied: 1, created: {}, created_ids: [], changes: [], bounds: null, warnings: [] });
    const res = await call('model_edit', { ops: [{ op: 'delete', target: 'cube' }], dry_run: true, validate: true, render: 'none' });
    expect(engine.diffDocs).not.toHaveBeenCalled();
    expect(world.undo.init).toHaveLength(0);
    expect((res.structuredContent as { revision: string }).revision).toBe(after.revision());
    expect(res.content).toHaveLength(1);
  });
});

describe('desktop images', () => {
  /** A Blockbench renderer stub that renders the active fake project as a solid 4x4 tile per capture. */
  function webglStub() {
    const sessions: string[] = [];
    return {
      sessions,
      webgl: {
        unavailableReason: (project: unknown) => (project === world.bb.Project ? null : 'the target project is not the active tab'),
        pendingTextures: () => 0,
        session: <T,>(fn: (capture: (req: { camera: { width: number; height: number } }) => Core.Image) => T): T => {
          sessions.push('session');
          return fn((req) => createImage(req.camera.width, req.camera.height, [10, 200, 10, 255]));
        },
        dispose: () => undefined,
      },
    };
  }

  it('model_render uses the Blockbench renderer on the target project and says so', async () => {
    const stub = webglStub();
    const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => config, files: () => { throw new Error('no fs'); } });
    const h = createDesktopHandlers(host, new DesktopRenderService({ webgl: stub.webgl as never, setting: () => 'blockbench' }));
    const res = await h.model_render!({ views: ['front'], size: 64, max_edge: 1024, projection: 'ortho', background: 'solid', background_color: '#3c3f45', grid: true, axes: true, bounds: false, labels: false, silhouette: false }, {});
    expect(stub.sessions).toEqual(['session']);
    expect(res.content[0]).toEqual({ type: 'text', text: '1 view 64x64, 1 element, bounds 4x4x4 px; renderer: Blockbench (WebGL)' });
    expect((res.structuredContent as { summary: string }).summary).toContain('renderer: Blockbench (WebGL)');
    expect(res.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  });

  it('a png export needs a .png out (it cannot write image bytes over a model file)', async () => {
    const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => ({ ...config, exportFolder: 'C:\exports' }), files: () => { throw new Error('no fs'); } });
    const h = createDesktopHandlers(host);
    await expect(h.model_convert!({ action: 'export', format: 'png', out: 'copy.bbmodel', overwrite: true, inline: false }, {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('model_edit images name their renderer; a dry run is drawn by the software renderer', async () => {
    const stub = webglStub();
    const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => config, files: () => { throw new Error('no fs'); } });
    const h = createDesktopHandlers(host, new DesktopRenderService({ webgl: stub.webgl as never, setting: () => 'blockbench' }));
    const after = docWithCube(2);
    engine.applyOps.mockReturnValue(editResult(after));
    engine.buildEditOutput.mockReturnValue({ revision: after.revision(), previous_revision: 'x', dry_run: true, applied: 1, created: {}, created_ids: [], changes: [], bounds: null, warnings: [] });
    const real = await vi.importActual<typeof Core>('@bbmcp/core');
    engine.renderThumb.mockImplementation((d: Core.ModelDoc, o: { highlightUuids?: string[] }) => real.renderThumb(d, o));
    const dry = await h.model_edit!({ ops: [{ op: 'update', target: 'cube', move: [2, 0, 0] }], dry_run: true, validate: true }, {});
    expect(JSON.stringify(dry.content)).toContain('Image: renderer: software (dry run: the result is not in the viewport).');
    expect(stub.sessions).toEqual([]);

    engine.buildEditOutput.mockReturnValue({ revision: after.revision(), previous_revision: 'x', dry_run: false, applied: 1, created: {}, created_ids: [], changes: [], bounds: null, warnings: [] });
    engine.diffDocs.mockReturnValue({ added: [], removed: [], moved: [], project: {}, updated: [], textures: { added: [], removed: [], updated: [] } });
    const live = await h.model_edit!({ ops: [{ op: 'update', target: 'cube', move: [2, 0, 0] }], dry_run: false, validate: true, render: 'thumb' }, {});
    expect(JSON.stringify(live.content)).toContain('Image: renderer: Blockbench (WebGL).');
    expect(live.content.at(-1)).toMatchObject({ type: 'image' });
    expect(stub.sessions).toEqual(['session']);
  });
});

describe('other desktop tools', () => {
  it('model_list lists open projects with short ids', async () => {
    const res = await call('model_list', { limit: 100 });
    expect(res.structuredContent).toEqual({ models: [{ project: '11111111', name: 'test', format: 'free', active: true }] });
  });

  it('targets projects by id and reports unknown ids with candidates', async () => {
    const other: LiveProject = { ...world.bb.Project!, uuid: '99999999-0000-0000-0000-000000000000', name: 'other', select: () => world.calls.push('other.select') };
    world.bb.ModelProject.all.push(other);
    const info = await call('app_control', { action: 'project_info', project: '99999999' });
    expect(world.calls).toContain('other.select');
    expect(info.structuredContent).toMatchObject({ ok: true, project: '99999999' });
    await expect(call('app_control', { action: 'project_info', project: 'abcdef12' })).rejects.toMatchObject({ code: 'NOT_FOUND', candidates: ['11111111', '99999999'] });
  });

  it('app_control select marks nodes selected; open_in_desktop is WRONG_MODE; save_as needs the folder', async () => {
    await call('app_control', { action: 'select', nodes: 'cube' });
    expect(world.calls).toEqual(['unselectAll', 'select:cube', 'updateSelection']);
    await expect(call('app_control', { action: 'open_in_desktop' })).rejects.toMatchObject({ code: 'WRONG_MODE' });
    world.bb.Codecs.project!.load = () => undefined;
    world.bb.Codecs.project!.write = () => undefined;
    await expect(call('app_control', { action: 'save_as', path: 'x.bbmodel' })).rejects.toMatchObject({ code: 'WRITE_FORBIDDEN' });
    await expect(call('app_control', { action: 'save' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('answers NO_MODEL when no project is open', async () => {
    world.bb.Project = null;
    world.bb.ModelProject.all.length = 0;
    await expect(call('model_inspect', { detail: 'outline', limit: 300 })).rejects.toMatchObject({ code: 'NO_MODEL' });
  });
});

describe('saving a project inside the export folder (audit: confinement)', () => {
  it('model_create, model_convert import and save_as write through the folder file layer, then let the codec record the save', async () => {
    const log: string[] = [];
    const java = JSON.stringify({ textures: { '0': 'block/stone' }, elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { north: { uv: [0, 0, 16, 16], texture: '#0' } } }] });
    const files = {
      exists: (p: string) => p.endsWith('.json'), // the import source exists, no save target does
      read: () => new TextEncoder().encode(java),
      write: (p: string, data: Uint8Array | string) => void log.push(`write ${p} ${typeof data === 'string' ? JSON.parse(data).name : 'bytes'}`),
      mkdirp: (d: string) => void log.push(`mkdirp ${d}`),
    };
    const codecWrite = vi.fn();
    const afterSave = vi.fn();
    world.bb.Codecs.project = { compile: () => docWithCube(0).toJSON(), load: () => undefined, write: codecWrite, afterSave };
    const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => ({ ...config, exportFolder: 'C:\\exports' }), files: () => files });
    const h = createDesktopHandlers(host);

    await h.model_create!({ template: 'generic', file: 'sub/new', overwrite: true, texture: false }, {});
    await h.model_convert!({ action: 'import', format: 'java_block', source: 'stone.json', out: 'stone.bbmodel', overwrite: true, inline: false }, {});
    await h.app_control!({ action: 'save_as', path: 'copy.bbmodel' }, {});

    // overwrite:true skips the FILE_EXISTS check, never the file layer (whose writes refuse links and aliases).
    expect(log).toEqual([
      'mkdirp C:\\exports\\sub', 'write C:\\exports\\sub\\new.bbmodel test',
      'mkdirp C:\\exports', 'write C:\\exports\\stone.bbmodel test',
      'mkdirp C:\\exports', 'write C:\\exports\\copy.bbmodel test',
    ]);
    expect(codecWrite).not.toHaveBeenCalled();
    expect(afterSave.mock.calls).toEqual([['C:\\exports\\sub\\new.bbmodel'], ['C:\\exports\\stone.bbmodel'], ['C:\\exports\\copy.bbmodel']]);
  });

  it('never leaves the project pointing at a path whose save was refused (a later save would follow it)', async () => {
    const refused = (p: string) => /linked/.test(p);
    const files = {
      exists: (p: string) => {
        if (refused(p)) throw new BbmcpError('PATH_OUTSIDE_ROOT', `Path "${p}" goes through a link.`);
        return false;
      },
      read: () => new Uint8Array(),
      write: (p: string) => {
        if (p.endsWith('fail.bbmodel')) throw new BbmcpError('IO_ERROR', 'disk full');
      },
      mkdirp: () => undefined,
    };
    const load = vi.fn();
    const afterSave = vi.fn();
    const codecWrite = vi.fn();
    world.bb.Codecs.project = { compile: () => docWithCube(0).toJSON(), load, write: codecWrite, afterSave };
    world.bb.Project!.save_path = 'C:\\exports\\before.bbmodel';
    const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => ({ ...config, exportFolder: 'C:\\exports' }), files: () => files });
    const h = createDesktopHandlers(host);
    const run = async (tool: keyof typeof h, input: Record<string, unknown>) => h[tool]!(input, {});

    // The whole path is checked before the project opens, overwrite or not.
    await expect(run('model_create', { template: 'generic', file: 'linked/x', overwrite: true, texture: false })).rejects.toMatchObject({ code: 'PATH_OUTSIDE_ROOT' });
    expect(load).not.toHaveBeenCalled();
    // A project opens without a path; a failed write puts the previous path back.
    await expect(run('app_control', { action: 'save_as', path: 'fail.bbmodel' })).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(world.bb.Project!.save_path).toBe('C:\\exports\\before.bbmodel');
    await expect(run('model_create', { template: 'generic', file: 'fail', overwrite: true, texture: false })).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(load.mock.calls[0]![1]).toMatchObject({ path: '', no_file: true });
    // A save_as refused for a link leaves the path as it was, so a later save writes there.
    await expect(run('app_control', { action: 'save_as', path: 'linked/x.bbmodel' })).rejects.toMatchObject({ code: 'PATH_OUTSIDE_ROOT' });
    expect(world.bb.Project!.save_path).toBe('C:\\exports\\before.bbmodel');
    await run('app_control', { action: 'save' });
    expect(codecWrite.mock.calls.map((c) => c[1])).toEqual(['C:\\exports\\before.bbmodel']);
    expect(afterSave).not.toHaveBeenCalled();
  });
});

describe('revision stability', () => {
  it('ignores outliner selection flags in compiled groups', async () => {
    const { withoutSelectionState } = await import('../src/desktop/host.js');
    const model = { groups: [{ uuid: 'g', name: 'body', selected: true, primary_selected: true }], elements: [{ uuid: 'e', selected: false }] };
    expect(withoutSelectionState(model)).toEqual({ groups: [{ uuid: 'g', name: 'body' }], elements: [{ uuid: 'e' }] });
  });
});
