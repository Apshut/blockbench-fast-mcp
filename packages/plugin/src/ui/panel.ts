/**
 * Blockbench UI: the "Blockbench MCP" settings category (File > Preferences > Settings), a menu
 * entry (Tools > Blockbench MCP) and the dialog with server status, URL, token, "Copy config"
 * buttons and the live activity log with Start/Stop.
 *
 * Blockbench APIs used (js/interface/settings.ts `Setting`/`Settings.addCategory`,
 * js/interface/dialog.ts `Dialog` with a Vue 2 `component`, js/interface/actions.ts `Action`,
 * `MenuBar.addAction`): see ../../README.md. Everything created here is removed by `dispose()`.
 */
import type { ActivityEntry, ActivityLog } from '../activity.js';
import { DEFAULT_PORT, type ConfigStore, type PluginConfig, type RenderDefault, type RendererChoice } from '../config/config.js';
import { buildClientSnippets, type ClientSnippet } from '../config/snippets.js';
import { endpointUrl, type McpServerController, type ServerStatus } from '../mcp.js';

/** Minimal shapes of the Blockbench UI globals used here. */
interface UiGlobals {
  Setting: new (id: string, data: Record<string, unknown>) => { value: unknown; set?(v: unknown): void; delete(): void };
  Settings: { addCategory(id: string, data: { name: string; open?: boolean }): void; structure: Record<string, unknown>; dialog?: { object?: unknown; sidebar?: { pages: Record<string, unknown>; build(): void } } };
  Dialog: new (options: Record<string, unknown>) => { show(): unknown; hide(): unknown; delete?(): void };
  Action: new (id: string, options: Record<string, unknown>) => { delete(): void };
  MenuBar: { addAction(action: unknown, path?: string): void };
  Blockbench: { showQuickMessage(message: string, time?: number): void };
}

const CATEGORY = 'blockbench_mcp';
const LOG_ROWS = 100;

/** Reactive state shown by the dialog (Vue 2 observes this object in place). */
interface PanelState {
  status: string;
  running: boolean;
  url: string;
  token: string;
  requireToken: boolean;
  exportFolder: string;
  snippets: ClientSnippet[];
  entries: ActivityEntry[];
  copied: string;
}

export interface PluginUi {
  /** Opens the dialog. */
  open(): void;
  /** Removes settings, menu entry and dialog. */
  dispose(): void;
}

/** Creates the settings, menu action and dialog; keeps them in sync with config, server and log. */
export function installUi(deps: { store: ConfigStore; controller: McpServerController; log: ActivityLog }): PluginUi {
  const ui = globalThis as unknown as UiGlobals;
  const { store, controller, log } = deps;
  const disposers: Array<() => void> = [];

  // ---------------------------------------------------------------- state
  const state: PanelState = {
    status: '',
    running: false,
    url: '',
    token: '',
    requireToken: true,
    exportFolder: '',
    snippets: [],
    entries: [],
    copied: '',
  };
  const refresh = () => {
    const c = store.get();
    const s = controller.getStatus();
    state.status = describeStatus(s);
    state.running = s.state === 'running';
    state.url = endpointUrl(s.state === 'running' ? s.port : c.port);
    state.token = c.token;
    state.requireToken = c.requireToken;
    state.exportFolder = c.exportFolder;
    state.snippets = buildClientSnippets({ url: state.url, token: c.requireToken ? c.token : undefined });
  };
  refresh();
  disposers.push(store.onChange(refresh), controller.onStatus(refresh));
  disposers.push(log.subscribe((entries) => (state.entries = entries.slice(0, LOG_ROWS))));

  const settings: Array<InstanceType<UiGlobals['Setting']>> = [];
  let dialog: InstanceType<UiGlobals['Dialog']> | undefined;
  let action: InstanceType<UiGlobals['Action']> | undefined;
  /** Removes whatever exists, also after a failure halfway through creation. Never throws. */
  const teardown = (): void => {
    const steps: Array<() => void> = [
      ...disposers,
      () => dialog?.hide(),
      () => dialog?.delete?.(),
      () => action?.delete(),
      ...settings.map((s) => () => s.delete()),
      () => void delete ui.Settings.structure[CATEGORY],
      () => {
        const sidebar = ui.Settings.dialog?.sidebar;
        if (!sidebar) return;
        delete sidebar.pages[CATEGORY];
        // Same constraint as at install: build() throws before the dialog was first opened.
        if (ui.Settings.dialog?.object) sidebar.build();
      },
    ];
    for (const step of steps) {
      try {
        step();
      } catch (e) {
        console.warn('[Blockbench MCP] cleanup step failed:', e);
      }
    }
  };

  try {
    // ---------------------------------------------------------------- settings
    // Settings.addCategory rebuilds the settings dialog's sidebar, which throws in Blockbench 5.2.4
    // until that dialog has been opened once (`dialog.object` is created on first open). Before
    // that, register the category and its sidebar page directly; the first open builds them.
    const settingsDialog = ui.Settings.dialog;
    if (settingsDialog?.object) {
      ui.Settings.addCategory(CATEGORY, { name: 'Blockbench MCP', open: false });
    } else {
      ui.Settings.structure[CATEGORY] = { name: 'Blockbench MCP', open: false, items: {} };
      if (settingsDialog?.sidebar) settingsDialog.sidebar.pages[CATEGORY] = 'Blockbench MCP';
    }
    const c0 = store.get();
    // Each Setting is recorded as soon as it exists, so a later failure can remove it.
    const addSetting = (id: string, data: Record<string, unknown>) => {
      const s = new ui.Setting(id, data);
      settings.push(s);
      return s;
    };
    void [
      addSetting('bbmcp_enabled', {
        category: CATEGORY, name: 'MCP server', description: 'Serve MCP on 127.0.0.1 for AI agents.', type: 'toggle',
        value: c0.enabled, onChange: (v: boolean) => store.update({ enabled: v }),
      }),
      addSetting('bbmcp_port', {
        category: CATEGORY, name: 'Port', description: `TCP port on 127.0.0.1 (default ${DEFAULT_PORT}).`, type: 'number',
        value: c0.port, min: 1024, max: 65535, step: 1, onChange: (v: number) => store.update({ port: v }),
      }),
      addSetting('bbmcp_require_token', {
        category: CATEGORY, name: 'Require token', description: 'Clients must send "Authorization: Bearer <token>". Turn off only for local experiments.', type: 'toggle',
        value: c0.requireToken, onChange: (v: boolean) => store.update({ requireToken: v }),
      }),
      addSetting('bbmcp_export_folder', {
        category: CATEGORY, name: 'Export folder', description: 'Absolute folder that exports, "save as", texture imports and reference images are confined to.', type: 'text',
        value: c0.exportFolder, onChange: (v: string) => store.update({ exportFolder: v }),
      }),
      addSetting('bbmcp_render_default', {
        category: CATEGORY, name: 'Edit image', description: 'Image returned by model_edit when the call does not choose.', type: 'select',
        value: c0.renderDefault, options: { thumb: 'Thumbnail', sheet: 'Sheet', none: 'None' },
        onChange: (v: RenderDefault) => store.update({ renderDefault: v }),
      }),
      addSetting('bbmcp_renderer', {
        category: CATEGORY, name: 'Renderer', description: 'Draws model_render and model_edit images. Blockbench uses the WebGL renderer of the viewport, in a hidden view (falls back to Software automatically); Software is the deterministic built-in renderer.', type: 'select',
        value: c0.renderer, options: { blockbench: 'Blockbench (default)', software: 'Software' },
        onChange: (v: RendererChoice) => store.update({ renderer: v }),
      }),
      addSetting('bbmcp_regenerate_token', {
        category: CATEGORY, name: 'Regenerate token', description: 'Creates a new token; reconfigure your clients afterwards.', type: 'click', icon: 'key',
        click: () => {
          store.regenerateToken();
          ui.Blockbench.showQuickMessage('New MCP token generated');
        },
      }),
      addSetting('bbmcp_open_panel', {
        category: CATEGORY, name: 'Status and client config', description: 'Open the Blockbench MCP panel.', type: 'click', icon: 'smart_toy',
        click: () => open(),
      }),
    ];
    // Mirror changes made elsewhere (dialog buttons) into the value-carrying Setting objects
    // (the first six, in the order of `settingValues`).
    const settingValues = (c: PluginConfig): unknown[] => [c.enabled, c.port, c.requireToken, c.exportFolder, c.renderDefault, c.renderer];
    disposers.push(
      store.onChange((c) => {
        settingValues(c).forEach((value, i) => {
          const s = settings[i]!;
          if (s.value !== value) s.value = value;
        });
      }),
    );

    // ---------------------------------------------------------------- dialog
    dialog = new ui.Dialog({
      id: 'blockbench_mcp_panel',
      title: 'Blockbench MCP',
      icon: 'smart_toy',
      width: 760,
      singleButton: true,
      component: {
        data: () => state,
        methods: {
          copy(this: PanelState, id: string, text: string) {
            void navigator.clipboard.writeText(text).then(
              () => {
                this.copied = id;
                ui.Blockbench.showQuickMessage('Copied to clipboard');
              },
              () => ui.Blockbench.showQuickMessage('Could not access the clipboard'),
            );
          },
          start: () => store.get().enabled ? void controller.apply(store.get()) : store.update({ enabled: true }),
          stop: () => {
            store.update({ enabled: false });
            void controller.stop();
          },
          regenerate: () => store.regenerateToken(),
          clearLog: () => log.clear(),
          time: (iso: string) => iso.slice(11, 19),
        },
        template: TEMPLATE,
      },
    });

    // ---------------------------------------------------------------- menu
    action = new ui.Action('blockbench_mcp_open', {
      name: 'Blockbench MCP',
      description: 'MCP server status, client config and activity log',
      icon: 'smart_toy',
      click: () => open(),
    });
    ui.MenuBar.addAction(action, 'tools');
  } catch (e) {
    teardown();
    throw e;
  }

  function open(): void {
    refresh();
    dialog?.show();
  }

  return { open, dispose: teardown };
}

function describeStatus(s: ServerStatus): string {
  switch (s.state) {
    case 'stopped':
      return s.reason ? `Stopped: ${s.reason}` : 'Stopped';
    case 'starting':
      return `Starting on port ${s.port}…`;
    case 'running':
      return `Running on ${s.url}`;
    case 'error':
      return `Error: ${s.message}`;
  }
}

const TEMPLATE = /* html */ `
<div class="bbmcp_panel">
  <style>
    .bbmcp_panel .row { display: flex; gap: 8px; align-items: center; margin: 4px 0; }
    .bbmcp_panel code { user-select: text; word-break: break-all; }
    .bbmcp_panel .snippets { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin: 8px 0; }
    .bbmcp_panel .snippet { border: 1px solid var(--color-border); padding: 6px; }
    .bbmcp_panel .snippet small { display: block; opacity: 0.7; }
    .bbmcp_panel table { width: 100%; border-collapse: collapse; font-size: 0.9em; }
    .bbmcp_panel td { padding: 2px 6px; border-bottom: 1px solid var(--color-border); }
    .bbmcp_panel .err { color: var(--color-close); }
    .bbmcp_panel .log { max-height: 260px; overflow-y: auto; }
  </style>
  <div class="row"><b>Status:</b> <span>{{ status }}</span>
    <button v-if="running" @click="stop()">Stop server</button>
    <button v-else @click="start()">Start server</button>
  </div>
  <div class="row"><b>URL:</b> <code>{{ url }}</code> <button @click="copy('url', url)">Copy</button></div>
  <div class="row" v-if="requireToken"><b>Token:</b> <code>{{ token }}</code>
    <button @click="copy('token', token)">Copy</button> <button @click="regenerate()">Regenerate</button></div>
  <div class="row" v-else><b>Token:</b> not required (any local program can connect)</div>
  <div class="row"><b>Export folder:</b> <code>{{ exportFolder || 'not set (exports and save as are disabled)' }}</code></div>
  <h3>Copy config</h3>
  <div class="snippets">
    <div class="snippet" v-for="s in snippets" :key="s.id">
      <button @click="copy(s.id, s.text)">{{ s.label }}{{ copied === s.id ? ' ✓' : '' }}</button>
      <small>{{ s.where }}</small>
    </div>
  </div>
  <h3>Activity <button @click="clearLog()">Clear</button></h3>
  <div class="log">
    <table>
      <tr v-for="e in entries" :key="e.id">
        <td>{{ time(e.time) }}</td><td>{{ e.tool }}</td>
        <td :class="{ err: !e.ok }">{{ e.ok ? 'ok' : 'error' }}</td>
        <td>{{ e.durationMs }} ms</td><td>{{ e.summary }}</td>
      </tr>
      <tr v-if="!entries.length"><td>No tool calls yet.</td></tr>
    </table>
  </div>
</div>`;
