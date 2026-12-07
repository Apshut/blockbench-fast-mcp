/**
 * The release bundle as Blockbench runs it: esbuild output evaluated through
 * `new Function('requireNativeModule', 'require', code)` (js/plugin_loader.ts) with a scoped
 * require that, like js/native_apis.ts, only serves SAFE modules freely and records the
 * requestable ones. Checks Plugin.register fields, the PNG codec through the built-in shims,
 * onload (server + UI) and onunload (everything removed, server stopped).
 */
import { createRequire } from 'node:module';
import * as net from 'node:net';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error build.mjs is plain ESM without types
import { bundleOptions } from '../build.mjs';

const nodeRequire = createRequire(import.meta.url);
/** Blockbench js/native_apis.ts lists. */
const SAFE = ['path', 'crypto', 'events', 'zlib', 'timers', 'url', 'string_decoder', 'querystring', 'constants', 'buffer', 'stream', 'perf_hooks'];
const REQUESTABLE = ['fs', 'process', 'child_process', 'https', 'net', 'tls', 'util', 'os', 'v8', 'dialog', 'clipboard', 'shell'];

function scopedRequire(requested: string[]) {
  return (id: string) => {
    const name = id.replace(/^node:/, '');
    if (SAFE.includes(name)) return nodeRequire(name);
    if (!REQUESTABLE.includes(name)) throw new Error(`The module "${id}" is not supported`);
    requested.push(name);
    return name === 'net' ? net : nodeRequire(name);
  };
}

async function bundle(entry?: string): Promise<string> {
  const opts = bundleOptions();
  const res = await build({
    ...opts,
    ...(entry ? { entryPoints: undefined, stdin: { contents: entry, resolveDir: process.cwd() + '/packages/plugin', loader: 'ts' } } : {}),
    write: false,
    logLevel: 'error',
  });
  return res.outputFiles![0]!.text;
}

function run(code: string, requested: string[]): void {
  const req = scopedRequire(requested);
  new Function('requireNativeModule', 'require', code)(req, req);
}

const saved: Record<string, unknown> = {};
function setGlobals(values: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in saved)) saved[k] = (globalThis as Record<string, unknown>)[k];
    (globalThis as Record<string, unknown>)[k] = v;
  }
}
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) (globalThis as Record<string, unknown>)[k] = v;
  for (const k of Object.keys(saved)) delete saved[k];
});

describe('plugin bundle', () => {
  it('encodes and decodes PNG through pngjs with Blockbench-provided built-ins only', async () => {
    const code = await bundle(`
      import { createImage, encodePng, decodePng, setPixel } from '@bbmcp/core';
      const img = createImage(3, 2, [10, 20, 30, 255]);
      setPixel(img, 2, 1, [200, 100, 50, 128]);
      const back = decodePng(encodePng(img));
      (globalThis as any).__bbmcpPngProbe = { w: back.width, h: back.height, px: Array.from(back.data.slice(20, 24)) };
    `);
    const requested: string[] = [];
    run(code, requested);
    expect((globalThis as Record<string, unknown>).__bbmcpPngProbe).toEqual({ w: 3, h: 2, px: [200, 100, 50, 128] });
    expect(requested).toEqual([]); // no permission dialog for PNG
    delete (globalThis as Record<string, unknown>).__bbmcpPngProbe;
  });

  it('has no free "process" reference: pngjs nextTick calls are bound to the injected stub', async () => {
    const code = (await bundle()).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    // esbuild binds every free `process` to one module-scope variable set by the shim.
    expect(code.match(/\bvar process;/g)).toHaveLength(1);
    expect(code).toContain('src/shims/process.mjs');
    expect(code).toMatch(/process\.nextTick\(/); // pngjs async code is still bundled, now bound
    // The stub queues the callback with its arguments instead of throwing.
    const probe = await bundle(`
      const q: unknown[] = [];
      (process as any).nextTick((a: number, b: number) => q.push(a + b), 2, 3);
      (globalThis as any).__bbmcpTick = { q, stub: process !== (globalThis as any).process };
    `);
    run(probe, []);
    await new Promise((r) => setTimeout(r, 0));
    expect((globalThis as Record<string, unknown>).__bbmcpTick).toEqual({ q: [5], stub: true });
    delete (globalThis as Record<string, unknown>).__bbmcpTick;
  });

  it('registers as a desktop plugin, serves MCP after onload and cleans up on onunload', async () => {
    const code = await bundle();
    expect(code).not.toMatch(/require\("(http|util|assert|zlib|stream)"\)/);

    let registered: { id: string; data: Record<string, any> } | undefined;
    const created: string[] = [];
    const deleted: string[] = [];
    const store = new Map<string, string>();
    class Named {
      constructor(public id: string) {
        created.push(id);
      }
      delete() {
        deleted.push(this.id);
      }
    }
    setGlobals({
      BBPlugin: { register: (id: string, data: Record<string, unknown>) => (registered = { id, data }) },
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
      SystemInfo: { platform: process.platform },
      Setting: class extends Named { value: unknown; constructor(id: string, d: { value: unknown }) { super(id); this.value = d.value; } },
      Settings: { addCategory: (id: string) => created.push(`category:${id}`), structure: {}, dialog: { object: {}, sidebar: { pages: {}, build: () => undefined } } },
      Dialog: class { show() {} hide() { deleted.push('dialog.hide'); } },
      Action: Named,
      MenuBar: { addAction: (a: Named, p: string) => created.push(`menu:${a.id}@${p}`) },
      Blockbench: { showQuickMessage: () => undefined },
    });
    const requested: string[] = [];
    run(code, requested);

    expect(registered!.id).toBe('blockbench_mcp');
    expect(registered!.data).toMatchObject({ variant: 'desktop', min_version: '5.0.0', title: 'Blockbench MCP' });
    expect(registered!.data.about).toContain('model_edit');

    // Free port: the config is read from localStorage on load.
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    store.set('blockbench_mcp.config', JSON.stringify({ port }));

    registered!.data.onload();
    const config = JSON.parse(store.get('blockbench_mcp.config')!);
    expect(config.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created).toEqual(expect.arrayContaining(['category:blockbench_mcp', 'bbmcp_port', 'menu:blockbench_mcp_open@tools']));

    let res: Response | undefined;
    for (let i = 0; i < 50 && !res; i++) {
      res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }).catch(() => undefined);
      if (!res) await new Promise((r) => setTimeout(r, 20));
    }
    expect(res!.status).toBe(200);
    expect(await res!.text()).toContain('model_edit');
    expect(requested).toEqual(['net']); // one permission dialog: network

    registered!.data.onunload();
    expect(deleted).toEqual(expect.arrayContaining(['bbmcp_port', 'blockbench_mcp_open', 'dialog.hide']));
    await new Promise((r) => setTimeout(r, 50));
    const after = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: '{}' }).catch((e: Error) => e);
    expect(after).toBeInstanceOf(Error); // connection refused: server stopped
  });

  it('keeps serving when the Blockbench UI fails halfway, reports it and removes the partial UI', async () => {
    const code = await bundle();
    let registered: { id: string; data: Record<string, any> } | undefined;
    const live = new Set<string>();
    const messages: string[] = [];
    const store = new Map<string, string>();
    const structure: Record<string, unknown> = {};
    const pages: Record<string, unknown> = {};
    setGlobals({
      BBPlugin: { register: (id: string, data: Record<string, unknown>) => (registered = { id, data }) },
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
      SystemInfo: { platform: process.platform },
      Setting: class {
        constructor(public id: string) {
          if (id === 'bbmcp_require_token') throw new TypeError('Blockbench API drift');
          live.add(id);
        }
        delete() {
          live.delete(this.id);
        }
      },
      // Settings dialog never opened: no `object`, so addCategory must not be called.
      Settings: { addCategory: () => { throw new TypeError("Cannot read properties of undefined (reading 'querySelector')"); }, structure, dialog: { sidebar: { pages, build: () => { throw new Error('build before open'); } } } },
      Dialog: class { show() {} hide() {} },
      Action: class { delete() {} },
      MenuBar: { addAction: () => undefined },
      Blockbench: { showQuickMessage: () => undefined, showMessageBox: (o: { message: string }) => messages.push(o.message) },
    });
    run(code, []);
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    store.set('blockbench_mcp.config', JSON.stringify({ port }));

    expect(() => registered!.data.onload()).not.toThrow();
    expect(messages).toEqual([expect.stringContaining('Blockbench API drift')]);
    expect(live.size).toBe(0); // the two settings created before the failure were removed
    expect(structure).not.toHaveProperty('blockbench_mcp');
    expect(pages).not.toHaveProperty('blockbench_mcp');
    const diagnostics = JSON.parse(store.get('blockbench_mcp.diagnostics')!) as Array<{ step: string; ok: boolean }>;
    expect(diagnostics).toContainEqual(expect.objectContaining({ step: 'create its menu and settings', ok: false }));

    const token = JSON.parse(store.get('blockbench_mcp.config')!).token as string;
    let res: Response | undefined;
    for (let i = 0; i < 50 && !res; i++) {
      res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }).catch(() => undefined);
      if (!res) await new Promise((r) => setTimeout(r, 20));
    }
    expect(res!.status).toBe(200); // the server runs without its UI

    expect(() => registered!.data.onunload()).not.toThrow();
    await new Promise((r) => setTimeout(r, 50));
    const after = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: '{}' }).catch((e: Error) => e);
    expect(after).toBeInstanceOf(Error);
  });
});
