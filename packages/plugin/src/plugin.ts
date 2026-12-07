/// <reference types="blockbench-types" />
/**
 * Blockbench MCP desktop plugin entry (bundled by ../build.mjs into dist/blockbench_mcp.js).
 *
 * Serves the shared tool contract over MCP Streamable HTTP on 127.0.0.1 (./mcp.ts), applies ops
 * to the live project through the core engine and one undo step per batch (./desktop), and adds
 * settings, a menu entry and a status/activity dialog (./ui/panel.ts). See ../README.md.
 */
import { BbmcpError, TOOL_NAMES } from '@bbmcp/core';
import { ActivityLog } from './activity.js';
import { ConfigStore } from './config/config.js';
import { liveBlockbench } from './desktop/bb.js';
import { createDesktopHandlers } from './desktop/handlers.js';
import { DesktopHost, type FileAccess } from './desktop/host.js';
import { assertNoLinks, type PathModule } from './desktop/paths.js';
import { BlockbenchRenderer, type WebGlGlobals } from './desktop/render/blockbench-renderer.js';
import { DesktopRenderService } from './desktop/render/service.js';
import type { NetModule } from './http/server.js';
import { McpServerController, withActivity } from './mcp.js';
import { installUi, type PluginUi } from './ui/panel.js';

export const PLUGIN_ID = 'blockbench_mcp';
export const PLUGIN_VERSION = '0.2.0';

/** Everything created by onload, torn down by onunload. */
interface Session {
  store: ConfigStore;
  controller: McpServerController;
  /** Model images (Blockbench WebGL renderer, software fallback); owns an offscreen preview. */
  render: DesktopRenderService;
  /** Undefined when the menu and settings could not be created (the server still runs). */
  ui: PluginUi | undefined;
  unsubscribe: () => void;
}

let session: Session | undefined;

BBPlugin.register(PLUGIN_ID, {
  title: 'Blockbench MCP',
  author: 'blockbench-mcp',
  icon: 'smart_toy',
  version: PLUGIN_VERSION,
  variant: 'desktop',
  min_version: '5.0.0',
  tags: ['Utility'],
  description: 'Lets AI agents (Claude Code, Cursor, VS Code, Codex, Claude Desktop) build, texture, render and export the open model through MCP.',
  about: [
    `Runs a local MCP server (Streamable HTTP, 127.0.0.1 only) with ${TOOL_NAMES.length} tools: ${TOOL_NAMES.join(', ')}.`,
    '',
    'Open **Tools > Blockbench MCP** for the URL, the access token, one-click client config and the activity log. Settings are under **File > Preferences > Settings > Blockbench MCP**.',
    '',
    'Each model_edit call is one undo step: Ctrl+Z reverts a whole agent batch.',
    '',
    'Blockbench asks once for network permission (the server needs Node\'s "net" module) and, on the first export, for access to the export folder you configured.',
  ].join('\n'),
  onload() {
    try {
      session = start();
    } catch (e) {
      reportFailure('start', e);
    }
  },
  onunload() {
    const s = session;
    session = undefined;
    if (!s) return;
    // Stop the server first: it must never outlive the plugin, whatever the UI cleanup does.
    void s.controller.stop();
    s.render.dispose();
    s.unsubscribe();
    s.ui?.dispose();
  },
  onuninstall() {
    new ConfigStore(localStorage).clear();
  },
});

function start(): Session {
  const store = new ConfigStore(localStorage);
  const log = new ActivityLog();
  const path = requireNativeModule('path') as PathModule;
  const host = new DesktopHost({
    bb: liveBlockbench(),
    path,
    windows: SystemInfo.platform === 'win32',
    config: () => store.get(),
    files: scopedFiles(),
  });
  // Blockbench's own WebGL renderer through a lazily created offscreen Preview; every automatic
  // fallback to the software renderer is recorded (diagnostics step "render").
  const render = new DesktopRenderService({
    webgl: new BlockbenchRenderer(() => globalThis as unknown as WebGlGlobals),
    setting: () => store.get().renderer,
    onFallback: (event) => {
      console.warn('[Blockbench MCP] Blockbench renderer fell back to the software renderer:', event.message);
      recordDiagnostic({ step: 'render', ok: false, ...event });
    },
  });
  const controller = new McpServerController({
    net: () =>
      requireNativeModule('net', {
        message: 'Blockbench MCP runs a local server on 127.0.0.1 so AI agents on this computer can connect.',
      }) as NetModule | undefined,
    handlers: withActivity(createDesktopHandlers(host, render), log),
    version: PLUGIN_VERSION,
    onError: (e) => {
      console.warn('[Blockbench MCP]', e);
      recordDiagnostic({ step: 'request', ok: false, ...describeError(e) });
    },
  });
  // The server comes first: a UI failure (Blockbench API drift) must not keep agents out.
  const unsubscribeStatus = controller.onStatus((s) => recordDiagnostic({ step: 'server', ok: s.state !== 'error', ...s }));
  const unsubscribeConfig = store.onChange((config) => void controller.apply(config));
  void controller.apply(store.get());
  let ui: PluginUi | undefined;
  try {
    ui = installUi({ store, controller, log });
    recordDiagnostic({ step: 'ui', ok: true });
  } catch (e) {
    reportFailure('create its menu and settings', e);
  }
  const unsubscribe = () => {
    unsubscribeStatus();
    unsubscribeConfig();
  };
  return { store, controller, render, ui, unsubscribe };
}

/**
 * Startup diagnostics kept in localStorage (`blockbench_mcp.diagnostics`, last 20 entries), so a
 * failure inside Blockbench can be read back without the developer tools.
 */
const DIAGNOSTICS_KEY = 'blockbench_mcp.diagnostics';

function recordDiagnostic(entry: Record<string, unknown>): void {
  try {
    const previous: unknown = JSON.parse(localStorage.getItem(DIAGNOSTICS_KEY) ?? '[]');
    const list = Array.isArray(previous) ? previous.slice(-19) : [];
    list.push({ at: new Date().toISOString(), version: PLUGIN_VERSION, ...entry });
    localStorage.setItem(DIAGNOSTICS_KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable: diagnostics are best effort */
  }
}

function describeError(e: unknown): { message: string; stack?: string } {
  if (e instanceof Error) return { message: e.message, ...(e.stack ? { stack: e.stack } : {}) };
  return { message: String(e) };
}

/** Logs, records and shows a startup failure instead of failing silently. */
function reportFailure(what: string, e: unknown): void {
  const { message } = describeError(e);
  recordDiagnostic({ step: what, ok: false, ...describeError(e) });
  console.error(`[Blockbench MCP] could not ${what}:`, e);
  try {
    Blockbench.showMessageBox({ title: 'Blockbench MCP', icon: 'error', message: `Blockbench MCP could not ${what}: ${message}` });
  } catch {
    /* Blockbench UI not available */
  }
}

/**
 * File access through Blockbench's scoped fs (`requireNativeModule('fs', {scope})`, which asks
 * the user once per folder and refuses paths outside it). One instance per folder.
 */
function scopedFiles(): (folder: string) => FileAccess {
  const cache = new Map<string, FileAccess>();
  return (folder) => {
    const cached = cache.get(folder);
    if (cached) return cached;
    const fs = requireNativeModule('fs', {
      scope: folder,
      message: 'Blockbench MCP reads and writes exports only inside the export folder chosen in its settings.',
    });
    if (!fs) throw new BbmcpError('IO_ERROR', `Access to ${folder} was denied in Blockbench's permission dialog.`, { hint: 'Retry and choose "Allow", or change the export folder.' });
    const nodePath = requireNativeModule('path') as PathModule;
    const windows = SystemInfo.platform === 'win32';
    // Both the plugin guard and the scoped fs are lexical: refuse links below the folder (SEC-5).
    const noLinks = (p: string) => assertNoLinks(folder, p, nodePath, (d) => fs.readdirSync(d, { withFileTypes: true }), windows);
    const access: FileAccess = {
      exists: (p) => (noLinks(p), fs.existsSync(p)),
      read: (p) => (noLinks(p), new Uint8Array(fs.readFileSync(p))),
      // Atomic like headless (SEC-9): temp file in the same folder, then rename over the target.
      write: (p, data) => {
        noLinks(p);
        const tmp = `${p}.${Math.random().toString(16).slice(2, 10)}.tmp`;
        try {
          fs.writeFileSync(tmp, data);
          fs.renameSync(tmp, p);
        } catch (e) {
          try {
            fs.unlinkSync(tmp);
          } catch {
            /* temp file never created */
          }
          throw e;
        }
      },
      mkdirp: (d) => (noLinks(d), void fs.mkdirSync(d, { recursive: true })),
    };
    cache.set(folder, access);
    return access;
  };
}
