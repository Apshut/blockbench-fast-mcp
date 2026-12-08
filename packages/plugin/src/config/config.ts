/**
 * Plugin configuration: values, defaults, token generation and persistence.
 *
 * The values live in one JSON entry of the renderer's localStorage (key {@link CONFIG_STORAGE_KEY}),
 * which is also where Blockbench keeps its own settings. Blockbench `Setting` objects (ui/settings.ts)
 * are views on this store. Keeping our own entry means the token survives disabling and re-enabling
 * the plugin: Blockbench drops the stored value of a deleted Setting the next time it saves.
 */

/** Default port: unassigned by IANA and away from common dev servers (3000, 5173, 8080...). */
export const DEFAULT_PORT = 37425;
/** localStorage key holding the JSON config. */
export const CONFIG_STORAGE_KEY = 'blockbench_mcp.config';

export type RenderDefault = 'none' | 'thumb' | 'sheet';
/** Which renderer draws model_render / model_edit images (see ../desktop/render/service.ts). */
export type RendererChoice = 'blockbench' | 'software';

export interface PluginConfig {
  /** Start the server when the plugin loads. */
  enabled: boolean;
  /** TCP port on 127.0.0.1. */
  port: number;
  /** Require `Authorization: Bearer <token>`. */
  requireToken: boolean;
  /** The bearer token (43 chars base64url, 256 bits). */
  token: string;
  /** Absolute folder that exports, file reads and "save as" are confined to ('' = not set). */
  exportFolder: string;
  /** model_edit image when the call does not say. */
  renderDefault: RenderDefault;
  /**
   * Renderer for model images: Blockbench's own WebGL viewport renderer (default; falls back to
   * the software renderer automatically) or always the core software renderer.
   */
  renderer: RendererChoice;
}

/** Storage used for persistence (window.localStorage in Blockbench, a Map-backed fake in tests). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Fills `bytes` with cryptographically secure random values (Web Crypto `getRandomValues`). */
export type RandomFill = (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;

/** Web Crypto, available in Blockbench's Chromium renderer and in Node 19+. */
export const webCryptoRandom: RandomFill = (bytes) => globalThis.crypto.getRandomValues(bytes);

/** New bearer token: 32 random bytes, base64url without padding. */
export function generateToken(random: RandomFill = webCryptoRandom): string {
  const bytes = random(new Uint8Array(32));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/**
 * Persistent config with change notifications. The first load generates the token (first run) and
 * saves it immediately.
 *
 * Every Blockbench window has its own store on the same localStorage entry. `get` and `update`
 * first take in what another window saved (a regenerated token, a new port), so a window that
 * takes the server over (../handover.ts) serves the current values and an update never writes
 * stale ones back. Changes saved by another window do not notify this window's listeners.
 */
export class ConfigStore {
  private value: PluginConfig;
  /** The stored JSON `value` was read from or written as (to skip parsing when nothing changed). */
  private raw: string | null = null;
  private readonly listeners = new Set<(config: PluginConfig, previous: PluginConfig) => void>();

  constructor(
    private readonly storage: KeyValueStorage,
    private readonly random: RandomFill = webCryptoRandom,
  ) {
    this.value = this.load();
  }

  /** Current values (a copy). */
  get(): PluginConfig {
    this.sync();
    return { ...this.value };
  }

  /** Merges `patch`, validates, persists and notifies listeners when something changed. */
  update(patch: Partial<PluginConfig>): PluginConfig {
    this.sync();
    const previous = this.value;
    const next = sanitize({ ...previous, ...patch }, previous.token || generateToken(this.random));
    if (JSON.stringify(next) === JSON.stringify(previous)) return this.get();
    this.value = next;
    this.raw = JSON.stringify(next);
    this.storage.setItem(CONFIG_STORAGE_KEY, this.raw);
    for (const l of this.listeners) l({ ...next }, { ...previous });
    return this.get();
  }

  /** Replaces the token with a fresh one (old clients must be reconfigured). */
  regenerateToken(): string {
    return this.update({ token: generateToken(this.random) }).token;
  }

  /** Subscribes to changes; returns the unsubscribe function. */
  onChange(listener: (config: PluginConfig, previous: PluginConfig) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Deletes the persisted config (plugin uninstall). */
  clear(): void {
    this.storage.removeItem(CONFIG_STORAGE_KEY);
  }

  /** Takes in values another window saved. Keeps the current ones when the entry is gone or unreadable. */
  private sync(): void {
    let raw: string | null;
    try {
      raw = this.storage.getItem(CONFIG_STORAGE_KEY);
    } catch {
      return;
    }
    if (raw === null || raw === this.raw) return;
    try {
      const stored = JSON.parse(raw) as Partial<PluginConfig>;
      if (stored === null || typeof stored !== 'object') return;
      this.value = sanitize({ ...this.value, ...stored }, this.value.token);
      this.raw = raw;
    } catch {
      /* corrupt entry: keep the current values (the next update rewrites it) */
    }
  }

  private load(): PluginConfig {
    let stored: Partial<PluginConfig> = {};
    try {
      const raw = this.storage.getItem(CONFIG_STORAGE_KEY);
      if (raw) stored = JSON.parse(raw) as Partial<PluginConfig>;
    } catch {
      stored = {};
    }
    const config = sanitize({ ...defaults(), ...stored }, generateToken(this.random));
    this.raw = JSON.stringify(config);
    if (this.raw !== JSON.stringify(stored)) {
      this.storage.setItem(CONFIG_STORAGE_KEY, this.raw);
    }
    return config;
  }
}

function defaults(): Omit<PluginConfig, 'token'> {
  return { enabled: true, port: DEFAULT_PORT, requireToken: true, exportFolder: '', renderDefault: 'thumb', renderer: 'blockbench' };
}

/** Coerces every field to a valid value (bad stored values fall back to defaults). */
function sanitize(c: Partial<PluginConfig>, fallbackToken: string): PluginConfig {
  const d = defaults();
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : d.enabled,
    port: isValidPort(c.port) ? c.port : d.port,
    requireToken: typeof c.requireToken === 'boolean' ? c.requireToken : d.requireToken,
    token: typeof c.token === 'string' && /^[A-Za-z0-9_-]{32,}$/.test(c.token) ? c.token : fallbackToken,
    exportFolder: typeof c.exportFolder === 'string' ? c.exportFolder.trim() : d.exportFolder,
    renderDefault: c.renderDefault === 'none' || c.renderDefault === 'sheet' || c.renderDefault === 'thumb' ? c.renderDefault : d.renderDefault,
    renderer: c.renderer === 'software' || c.renderer === 'blockbench' ? c.renderer : d.renderer,
  };
}
