/**
 * Reloading the plugin and several Blockbench windows (../src/handover.ts), on the release bundle
 * and Node's `net`, in the call order of Blockbench 5.2.4 (commit a9603c8f):
 *
 * - js/plugin_loader.ts `Plugin.reload()`: `unload()` calls the old copy's onunload, then
 *   `loadFromFile()` → `#runPluginFile` → `fs.readFileSync` → `#runCode` → `new Function(...)` →
 *   `BBPlugin.register` → `extend` (the new onload/onunload) → `runOnLoad` → onload, all in the
 *   same task: no await between the old onunload and the new onload.
 * - "Load Plugin from File" (action `load_plugin`): `new Plugin().loadFromFile(file, true)` takes
 *   over `Plugins.registered[id]` without ever unloading the copy already loaded.
 * - electron/main.js: every BrowserWindow is a page of its own that loads every installed plugin;
 *   starting Blockbench again with no file opens another one (`second-instance`). Windows share
 *   localStorage (same origin) and see each other's writes as `storage` events.
 *
 * One Node realm stands in for each window: `inWindow` installs that window's globals and its
 * per-window record (the `Symbol.for` key on `globalThis`) before calling into the plugin.
 */
import { createRequire } from 'node:module';
import * as net from 'node:net';
import { build } from 'esbuild';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error build.mjs is plain ESM without types
import { bundleOptions } from '../build.mjs';
import type { PluginConfig } from '../src/config/config.js';
import { CLAIM_STORAGE_KEY, realmRecord, storageClaimChannel, type RealmRecord, type StorageEventLike } from '../src/handover.js';
import { McpServerController } from '../src/mcp.js';

const nodeRequire = createRequire(import.meta.url);
const REALM = Symbol.for('blockbench_mcp.realm');
const CONFIG_KEY = 'blockbench_mcp.config';

/** The release bundle with PLUGIN_VERSION replaced, to tell builds apart over HTTP. */
let source = '';
function buildOf(version: string): string {
  const code = source.replace(/var PLUGIN_VERSION = "[^"]*";/, `var PLUGIN_VERSION = "${version}";`);
  if (code === source) throw new Error('PLUGIN_VERSION not found in the bundle');
  return code;
}

beforeAll(async () => {
  const res = await build({ ...bundleOptions(), write: false, logLevel: 'error' });
  source = res.outputFiles![0]!.text;
});

/** Blockbench's plugin object for one id in one window (Plugins.registered[id]). */
interface PluginObject {
  onload?: () => void;
  onunload?: () => void;
}

/** The status dialog of one copy: its Vue state and methods (Start/Stop server). */
interface Panel {
  state: { status: string; running: boolean };
  methods: { start(): void; stop(): void };
}

interface FakeWindow {
  name: string;
  /** The plugin object `BBPlugin.register` extends (what the loader is loading). */
  registered: PluginObject | undefined;
  /** Every plugin object created in this window (a stale one stays after a second load). */
  objects: PluginObject[];
  /** Ids of the settings and menu actions currently shown. */
  live: string[];
  /** The options of the latest Setting created per id (its onChange is the user's edit). */
  settings: Map<string, { onChange?: (value: unknown) => void }>;
  panels: Panel[];
  realm: unknown;
  globals: Record<string, unknown>;
  listeners: Set<(event: StorageEventLike) => void>;
}

/** One Blockbench process: shared localStorage, windows. */
interface FakeApp {
  storage: Map<string, string>;
  windows: FakeWindow[];
}

function createApp(port: number): FakeApp {
  const app: FakeApp = { storage: new Map(), windows: [] };
  app.storage.set(CONFIG_KEY, JSON.stringify({ port }));
  return app;
}

function openWindow(app: FakeApp, name: string): FakeWindow {
  const w: FakeWindow = { name, registered: undefined, objects: [], live: [], settings: new Map(), panels: [], realm: undefined, globals: {}, listeners: new Set() };
  /** Writes reach the other windows as `storage` events, in a later task as in a browser. */
  const broadcast = (key: string, newValue: string | null) => {
    for (const other of app.windows) {
      if (other === w) continue;
      for (const l of other.listeners) setTimeout(() => l({ key, newValue }), 0);
    }
  };
  const keep = (id: string) => w.live.push(id);
  const drop = (id: string) => w.live.splice(w.live.indexOf(id), 1);
  class Named {
    constructor(public id: string) {
      keep(id);
    }
    delete() {
      drop(this.id);
    }
  }
  w.globals = {
    BBPlugin: {
      register(_id: string, data: PluginObject) {
        const plugin = w.registered!;
        plugin.onload = data.onload;
        plugin.onunload = data.onunload;
        plugin.onload?.();
      },
    },
    localStorage: {
      getItem: (k: string) => app.storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        app.storage.set(k, v);
        broadcast(k, v);
      },
      removeItem: (k: string) => {
        app.storage.delete(k);
        broadcast(k, null);
      },
    },
    addEventListener: (type: string, l: (event: StorageEventLike) => void) => type === 'storage' && w.listeners.add(l),
    removeEventListener: (type: string, l: (event: StorageEventLike) => void) => type === 'storage' && w.listeners.delete(l),
    SystemInfo: { platform: process.platform },
    Setting: class extends Named {
      value: unknown;
      constructor(id: string, d: { value: unknown; onChange?: (value: unknown) => void }) {
        super(id);
        this.value = d.value;
        w.settings.set(id, d);
      }
    },
    Settings: { addCategory: () => undefined, structure: {}, dialog: { object: {}, sidebar: { pages: {}, build: () => undefined } } },
    Dialog: class {
      constructor(options: { component: { data(): Panel['state']; methods: Panel['methods'] } }) {
        w.panels.push({ state: options.component.data(), methods: options.component.methods });
      }
      show() {}
      hide() {}
    },
    Action: Named,
    MenuBar: { addAction: () => undefined },
    Blockbench: { showQuickMessage: () => undefined, showMessageBox: () => undefined },
  };
  app.windows.push(w);
  return w;
}

const saved = new Map<PropertyKey, PropertyDescriptor | undefined>();
/** Makes `w` the current window: its globals and its per-window record. */
function inWindow<T>(w: FakeWindow, fn: () => T): T {
  const g = globalThis as Record<PropertyKey, unknown>;
  for (const [k, v] of Object.entries(w.globals)) {
    if (!saved.has(k)) saved.set(k, Object.getOwnPropertyDescriptor(g, k));
    g[k] = v;
  }
  if (!saved.has(REALM)) saved.set(REALM, Object.getOwnPropertyDescriptor(g, REALM));
  if (w.realm === undefined) delete g[REALM];
  else g[REALM] = w.realm;
  try {
    return fn();
  } finally {
    w.realm = g[REALM];
  }
}

/** Unloads every copy still loaded and waits for the servers to close, then restores the globals. */
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  const g = globalThis as Record<PropertyKey, unknown>;
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d);
    else delete g[k];
  }
  saved.clear();
});
function unloadAllLater(app: FakeApp): void {
  cleanups.push(async () => {
    for (const w of app.windows) for (const p of w.objects) inWindow(w, () => p.onunload?.());
    await Promise.all(app.windows.map((w) => (w.realm as RealmRecord | undefined)?.released));
  });
}

/** Scoped require as js/native_apis.ts hands it to plugins (permission granted). */
const scopedRequire = (id: string) => (id.replace(/^node:/, '') === 'net' ? net : nodeRequire(id));
function evaluate(code: string): void {
  new Function('requireNativeModule', 'require', code)(scopedRequire, scopedRequire);
}

/** Window start-up, or File > Plugins > Load Plugin from File: a new plugin object runs the file. */
function loadFromFile(w: FakeWindow, code: string): PluginObject {
  return inWindow(w, () => {
    const plugin: PluginObject = {};
    w.objects.push(plugin);
    w.registered = plugin;
    evaluate(code);
    return plugin;
  });
}

/** Plugins dialog > Reload (Plugin.reload): old onunload, then the file again, same task. */
function reload(w: FakeWindow, code: string): void {
  inWindow(w, () => {
    w.registered!.onunload?.();
    evaluate(code);
  });
}

/** A click on a button of the latest status dialog of the window. */
function click(w: FakeWindow, button: 'start' | 'stop'): void {
  inWindow(w, () => w.panels.at(-1)!.methods[button]());
}

function status(w: FakeWindow): string {
  return w.panels.at(-1)!.state.status;
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

/** serverInfo.version of the MCP server answering on the port, or undefined if none answers. */
async function servedVersion(app: FakeApp, port: number): Promise<string | undefined> {
  const token = (JSON.parse(app.storage.get(CONFIG_KEY)!) as PluginConfig).token;
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }),
  }).catch(() => undefined);
  if (!res) return undefined;
  const text = await res.text();
  const json = text.startsWith('{') ? text : /^data: (.*)$/m.exec(text)?.[1];
  return (JSON.parse(json ?? '{}') as { result?: { serverInfo?: { version?: string } } }).result?.serverInfo?.version;
}

/** Polls until `check` returns true (5 s at most: slow CI machines). */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const serves = (app: FakeApp, port: number, version: string) => until(async () => (await servedVersion(app, port)) === version, `${version} on port ${port}`);

const SETTINGS = 'bbmcp_port';

describe('reloading the plugin in one window (Blockbench 5.2.4 call order)', () => {
  it('Plugins dialog > Reload: the new build serves on the same port, the old UI is gone', async () => {
    const port = await freePort();
    const app = createApp(port);
    unloadAllLater(app);
    const w = openWindow(app, 'main');
    loadFromFile(w, buildOf('1.0.0-old'));
    await serves(app, port, '1.0.0-old');

    reload(w, buildOf('2.0.0-new'));
    await serves(app, port, '2.0.0-new');
    expect(status(w)).toBe(`Running on http://127.0.0.1:${port}/mcp`);
    expect(w.live.filter((id) => id === SETTINGS)).toHaveLength(1); // the old copy's settings are deleted
  });

  it('Load Plugin from File while a copy is loaded: the new copy unloads the old one and serves', async () => {
    const port = await freePort();
    const app = createApp(port);
    unloadAllLater(app);
    const w = openWindow(app, 'main');
    const stale = loadFromFile(w, buildOf('1.0.0-old'));
    await serves(app, port, '1.0.0-old');

    // Blockbench never calls the first copy's onunload here.
    loadFromFile(w, buildOf('2.0.0-new'));
    await serves(app, port, '2.0.0-new');
    expect(status(w)).toBe(`Running on http://127.0.0.1:${port}/mcp`);
    expect(w.live.filter((id) => id === SETTINGS)).toHaveLength(1);

    // Its plugin object is still listed; unloading it later leaves the new copy serving.
    inWindow(w, () => stale.onunload?.());
    await new Promise((r) => setTimeout(r, 100));
    expect(await servedVersion(app, port)).toBe('2.0.0-new');
  });
});

describe('several Blockbench windows (one copy of the plugin each)', () => {
  it('a new window leaves the server where it is; a reload there takes it over; Start server takes it back', async () => {
    const port = await freePort();
    const app = createApp(port);
    unloadAllLater(app);
    const first = openWindow(app, 'first');
    loadFromFile(first, buildOf('1.0.0-old'));
    await serves(app, port, '1.0.0-old');

    // Blockbench started again: a second window opens and loads the plugin (already rebuilt).
    const second = openWindow(app, 'second');
    loadFromFile(second, buildOf('2.0.0-new'));
    await until(() => status(second).startsWith('Error'), 'the second window to give up');
    expect(status(second)).toContain('probably by another Blockbench window');
    expect(await servedVersion(app, port)).toBe('1.0.0-old');

    // The incident of 2026-12-08: Reload in the second window must serve the new build.
    reload(second, buildOf('2.0.0-new'));
    await serves(app, port, '2.0.0-new');
    expect(status(second)).toBe(`Running on http://127.0.0.1:${port}/mcp`);
    await until(() => status(first).startsWith('Stopped'), 'the first window to yield');
    expect(status(first)).toBe(`Stopped: another Blockbench window took over port ${port}. Start server serves from this window again.`);
    expect(JSON.parse(app.storage.get(CONFIG_KEY)!)).toMatchObject({ enabled: true }); // shared config untouched

    // Another setting changed in the first window does not take the server back.
    inWindow(first, () => first.settings.get('bbmcp_render_default')!.onChange!('sheet'));
    await new Promise((r) => setTimeout(r, 300));
    expect(await servedVersion(app, port)).toBe('2.0.0-new');
    expect(status(first)).toContain('took over');

    // Start server in the first window moves the server back.
    click(first, 'start');
    await serves(app, port, '1.0.0-old');
    await until(() => status(second).startsWith('Stopped'), 'the second window to yield');
  });
});

describe('McpServerController takeover', () => {
  function config(port: number): PluginConfig {
    return { enabled: true, port, requireToken: true, token: 'tok_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG', exportFolder: '', renderDefault: 'none', renderer: 'blockbench' };
  }
  const controllers: McpServerController[] = [];
  afterEach(async () => {
    await Promise.all(controllers.splice(0).map((c) => c.stop()));
  });
  function controller(deps: Partial<ConstructorParameters<typeof McpServerController>[0]> = {}): McpServerController {
    const c = new McpServerController({ net: () => net, handlers: {}, version: '0', ...deps });
    controllers.push(c);
    return c;
  }

  it('gives up with a clear message when nothing releases the port (another program)', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const claims: number[] = [];
      const c = controller({ claimPort: (p) => claims.push(p), takeover: { timeoutMs: 300, intervalMs: 50 } });
      await c.apply(config(port));
      expect(claims).toEqual([port]); // asked once
      expect(c.getStatus()).toMatchObject({ state: 'error', message: expect.stringContaining(`Port ${port} is still in use`) });
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('does not claim the port for a window that has just opened', async () => {
    const holder = controller();
    const port = await freePort();
    await holder.apply(config(port));
    const claims: number[] = [];
    const c = controller({ claimPort: (p) => claims.push(p), takeover: { graceMs: 200 } });
    await c.apply(config(port), { claim: false });
    expect(claims).toEqual([]);
    expect(c.getStatus()).toMatchObject({ state: 'error', message: expect.stringContaining('Start server moves the server to this window') });
    expect(holder.getStatus().state).toBe('running');
  });

  it('Stop during a takeover ends the retries at once', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const c = controller({ claimPort: () => undefined, takeover: { timeoutMs: 10_000, intervalMs: 20 } });
      const starting = c.apply(config(port));
      await until(() => c.getStatus().state === 'starting', 'the start');
      const t0 = Date.now();
      await c.stop();
      await starting;
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(c.getStatus()).toEqual({ state: 'stopped' });
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('release only stops a server on the claimed port', async () => {
    const c = controller();
    const port = await freePort();
    await c.apply(config(port));
    await c.release(port + 1);
    expect(c.getStatus().state).toBe('running');
    await c.release(port);
    expect(c.getStatus()).toMatchObject({ state: 'stopped', reason: expect.stringContaining('took over') });
    await c.stop(); // a plain stop clears the reason
    expect(c.getStatus()).toEqual({ state: 'stopped' });
  });

  it('a start without a claim still waits a moment for a server closing in this window', async () => {
    const port = await freePort();
    const closing = net.createServer();
    await new Promise<void>((r) => closing.listen(port, '127.0.0.1', () => r()));
    setTimeout(() => closing.close(), 200);
    const c = controller({ takeover: { graceMs: 2000, intervalMs: 50 } });
    await c.apply(config(port), { claim: false });
    expect(c.getStatus().state).toBe('running');
  });

  it('two windows claiming at once: exactly one ends up serving', async () => {
    const port = await freePort();
    const windows: McpServerController[] = [];
    // Claims reach every other window in a later task, like `storage` events.
    const bus = (from: McpServerController) => (p: number, at: number) => {
      for (const w of windows) if (w !== from) setTimeout(() => void w.release(p, at), 0);
    };
    const make = () => {
      const w: McpServerController = controller({ claimPort: (p, at) => bus(w)(p, at), takeover: { timeoutMs: 1000, intervalMs: 20 } });
      windows.push(w);
      return w;
    };
    const holder = make();
    await holder.apply(config(port));
    const a = make();
    const b = make();
    await Promise.all([a.apply(config(port)), b.apply(config(port))]);
    await new Promise((r) => setTimeout(r, 200)); // queued releases
    const serving = windows.filter((w) => w.getStatus().state === 'running');
    expect(serving).toHaveLength(1);
    expect(serving[0]).not.toBe(holder);
  });

  it('waitFor holds the next start until the previous server is closed (or the limit passes)', async () => {
    const c = controller();
    const port = await freePort();
    let release!: () => void;
    const closed = new Promise<void>((r) => (release = r));
    void c.waitFor(closed);
    const started = c.apply(config(port));
    await new Promise((r) => setTimeout(r, 100));
    expect(c.getStatus().state).toBe('stopped');
    release();
    await started;
    expect(c.getStatus().state).toBe('running');

    const limited = controller();
    const t0 = Date.now();
    void limited.waitFor(new Promise(() => undefined), 100);
    await limited.apply(config(await freePort()));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
    expect(limited.getStatus().state).toBe('running');
  });
});

describe('handover helpers', () => {
  it('realmRecord keeps one record per window and repairs fields another build left out', () => {
    const scope = {};
    const a = realmRecord(scope);
    a.loads++;
    expect(realmRecord(scope)).toBe(a);
    expect(Object.getOwnPropertyDescriptor(scope, REALM)?.enumerable).toBe(false);

    const other = {};
    (other as Record<symbol, unknown>)[REALM] = { current: { dispose: 'not a function' } };
    const repaired = realmRecord(other);
    expect(repaired.loads).toBe(0);
    expect(repaired.current).toBeUndefined();
    expect(typeof repaired.released.then).toBe('function');
  });

  it('the storage claim channel ignores its own claims, other keys and malformed values', () => {
    const storage = new Map<string, string>();
    let listener: ((e: StorageEventLike) => void) | undefined;
    const win = {
      localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) },
      addEventListener: (_t: 'storage', l: (e: StorageEventLike) => void) => (listener = l),
      removeEventListener: () => (listener = undefined),
    };
    let n = 0;
    const channel = storageClaimChannel(win, () => `id${n++}`);
    const heard: Array<[number, number | undefined]> = [];
    const off = channel.onClaim((p, at) => heard.push([p, at]));
    channel.claim(40000, 1);
    listener!({ key: CLAIM_STORAGE_KEY, newValue: storage.get(CLAIM_STORAGE_KEY)! }); // own claim
    listener!({ key: 'other', newValue: JSON.stringify({ port: 40001, from: 'x' }) });
    listener!({ key: CLAIM_STORAGE_KEY, newValue: '{not json' });
    listener!({ key: CLAIM_STORAGE_KEY, newValue: JSON.stringify({ port: 80, from: 'x' }) });
    listener!({ key: CLAIM_STORAGE_KEY, newValue: null });
    listener!({ key: CLAIM_STORAGE_KEY, newValue: JSON.stringify({ port: 40002, from: 'x' }) });
    listener!({ key: CLAIM_STORAGE_KEY, newValue: JSON.stringify({ port: 40003, at: 1765200000000.5, from: 'x' }) });
    expect(heard).toEqual([[40002, undefined], [40003, 1765200000000.5]]);
    off();
    expect(listener).toBeUndefined();
  });
});
