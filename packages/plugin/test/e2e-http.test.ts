/**
 * Desktop endpoint end to end: the SDK v2 client over REAL local HTTP (Node `net`, the plugin's
 * HTTP/1.1 layer and security guard), the real desktop handlers and the REAL core engines, against a
 * fake Blockbench whose project codec compiles the fake live outliner (so every edit is patched
 * into live objects, then re-compiled, exactly like in Blockbench).
 */
import * as net from 'node:net';
import * as path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelDoc, TOOL_NAMES, createFromTemplate } from '@bbmcp/core';
import { ActivityLog } from '../src/activity.js';
import type { PluginConfig } from '../src/config/config.js';
import type { LiveNode } from '../src/desktop/bb.js';
import { createDesktopHandlers } from '../src/desktop/handlers.js';
import { DesktopHost } from '../src/desktop/host.js';
import { McpServerController, withActivity } from '../src/mcp.js';
import { createFakeBlockbench, loadDoc, type FakeWorld } from './fake-blockbench.js';

const TOKEN = 'tok_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
type Data = Record<string, unknown>;

/** Plain saved data of a fake live object (own enumerable data, no methods / live children). */
function saved(obj: object): Data {
  const out: Data = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'children' || k === 'preview_controller' || typeof v === 'function') continue;
    out[k] = v === undefined ? v : JSON.parse(JSON.stringify(v));
  }
  return out;
}

/**
 * Blockbench's `Group.getSaveCopy` returns a `Group` instance, not a plain object, and
 * `Group.prototype.menu` / `.buttons` are enumerable fields (assigned, js/outliner/types/group.js)
 * whose actions refer back to the menu: only JSON's own-key view of a saved group is data.
 */
class SavedGroup {}
const groupMenu: Data = {};
groupMenu['structure'] = [{ menus: [groupMenu] }];
Object.assign(SavedGroup.prototype, { menu: groupMenu, buttons: [{ menu: groupMenu }] });

/** What `Codecs.project.compile({raw: true})` returns, built from the fake live state. */
function compileFake(world: FakeWorld, meta: { format: string; boxUv: boolean; resolution: { width: number; height: number }; name: string }): Data {
  const bb = world.bb as unknown as { Texture: { all: Array<{ uuid: string }> }; Group: { all: LiveNode[] }; Outliner: { elements: LiveNode[] } };
  const texIndex = new Map(bb.Texture.all.map((t, i) => [t.uuid, i]));
  const elements = bb.Outliner.elements.map((e) => {
    const d = saved(e);
    const faces = d['faces'] as Record<string, Data> | undefined;
    for (const f of Object.values(faces ?? {})) {
      if (typeof f['texture'] === 'string') f['texture'] = texIndex.get(f['texture'] as string);
      else delete f['texture'];
    }
    return d;
  });
  const groups = bb.Group.all.map((g) => Object.assign(new SavedGroup(), saved(g), { children: [] }));
  const outline = (list: LiveNode[]): unknown[] =>
    list.map((n) => (n.children ? { uuid: n.uuid, isOpen: false, children: outline(n.children) } : n.uuid));
  return {
    meta: { format_version: '5.0', model_format: meta.format, box_uv: meta.boxUv },
    name: meta.name,
    resolution: meta.resolution,
    elements,
    groups,
    outliner: outline(world.root),
    textures: bb.Texture.all.map(saved),
  };
}

let controller: McpServerController | undefined;
afterEach(async () => {
  await controller?.stop();
  controller = undefined;
});

async function start() {
  const world = createFakeBlockbench();
  const start = createFromTemplate('bedrock_entity', { name: 'critter' });
  loadDoc(world, start);
  const project = world.bb.Project!;
  project.format = { id: 'bedrock' } as typeof project.format;
  project.box_uv = true;
  const meta = { format: 'bedrock', boxUv: true, resolution: start.resolution, name: 'critter' };
  world.bb.Codecs.project = { compile: () => compileFake(world, meta) } as unknown as (typeof world.bb.Codecs)['project'];
  const config: PluginConfig = { enabled: true, port: 0, requireToken: true, token: TOKEN, exportFolder: '', renderDefault: 'thumb', renderer: 'blockbench' };
  const host = new DesktopHost({ bb: world.bb, path: path.win32, windows: true, config: () => config, files: () => { throw new Error('no fs'); } });
  const log = new ActivityLog();
  controller = new McpServerController({ net: () => net, handlers: withActivity(createDesktopHandlers(host), log), version: '0.0.0-e2e' });
  await controller.apply(config);
  const status = controller.getStatus();
  if (status.state !== 'running') throw new Error(JSON.stringify(status));
  return { world, url: status.url, log };
}

async function connect(url: string, mode: 'legacy' | 'auto') {
  const client = new Client({ name: 'e2e', version: '0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  return client;
}

describe('desktop endpoint with the real core engines (fake Blockbench)', () => {
  it('negotiates both protocol eras over HTTP', async () => {
    const { url } = await start();
    const modern = await connect(url, 'auto');
    expect(modern.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    expect((await modern.listTools()).tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    await modern.close();
    const legacy = await connect(url, 'legacy');
    expect(legacy.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    await legacy.close();
  });

  it('edits the live project in one undo step, then inspects, renders and validates it', async () => {
    const { world, url, log } = await start();
    const client = await connect(url, 'auto');
    const before = await client.callTool({ name: 'model_inspect', arguments: {} });
    const rev0 = (before.structuredContent as { revision: string }).revision;

    const edit = await client.callTool({
      name: 'model_edit',
      arguments: {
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
          { op: 'add_cube', name: 'tail', parent: '$body', from: [-1, 10, 6], size: [2, 2, 4], texture: 'critter' },
        ],
      },
    });
    expect(edit.isError, JSON.stringify(edit.content).slice(0, 400)).toBeFalsy();
    const out = edit.structuredContent as { revision: string; created: Record<string, string> };
    expect(Object.keys(out.created)).toEqual(expect.arrayContaining(['$body', '$leg_l', '$leg_r']));
    expect((edit.content as Array<{ type: string }>).some((c) => c.type === 'image')).toBe(true);
    // One undo entry for the whole batch, and the live outliner has the new nodes.
    expect(world.undo.finish).toHaveLength(1);
    expect(world.tree()).toEqual(expect.arrayContaining(['root/body/torso', 'root/body/tail', 'root/leg_l/leg_cube_l', 'root/leg_r/leg_cube_r']));

    const after = await client.callTool({ name: 'model_inspect', arguments: {} });
    expect((after.structuredContent as { revision: string }).revision).toBe(out.revision);
    const render = await client.callTool({ name: 'model_render', arguments: { views: ['front', 'iso'] } });
    expect(render.isError).toBeFalsy();
    expect((render.structuredContent as { views: string[] }).views).toEqual(['front', 'iso']);
    const validate = await client.callTool({ name: 'model_validate', arguments: {} });
    expect((validate.structuredContent as { format: string }).format).toBe('bedrock_entity');

    // Ctrl+Z equivalent: model_history lists the MCP revision.
    const hist = await client.callTool({ name: 'model_history', arguments: {} });
    expect(JSON.stringify(hist.structuredContent)).toContain(out.revision);
    await client.close();
    expect(log.entries().map((e) => e.tool)).toContain('model_edit');
    expect(ModelDoc).toBeDefined();
  });
});
