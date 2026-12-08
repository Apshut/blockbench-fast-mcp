/**
 * Hand-over of the MCP server between copies of the plugin. Only one copy can listen on the port,
 * but Blockbench 5 runs several:
 *
 * - One per window. Every Blockbench window is its own renderer page that loads every installed
 *   plugin, and starting Blockbench again with no file opens one more window (electron/main.js,
 *   `second-instance` → `createWindow`); so do File > New Window and dragging a tab out.
 * - One after another in a window. `Plugin.reload()` (Plugins dialog > Reload) calls the old copy's
 *   onunload, then evaluates the file again, whose `BBPlugin.register` runs the new onload in the
 *   same task (js/plugin_loader.ts). "Load Plugin from File" of a copy that is already loaded runs
 *   the new copy without ever calling the old one's onunload.
 *
 * Same window: a record on `globalThis` under a `Symbol.for` key (not module state, so every build
 * finds it) holds the copy currently loaded and the promise of the last server close. A new copy
 * disposes a copy that is still loaded and waits for that close before it listens.
 *
 * Other windows: a copy that should own the port (after a reload, "Start server", a settings change)
 * and finds it in use writes a claim to localStorage; the `storage` event reaches the other windows
 * of the app (same origin), whose copy stops serving that port. A window that has just opened does
 * not claim: the window already serving keeps the server.
 */
import { isValidPort, type KeyValueStorage } from './config/config.js';

/** A loaded copy as later copies see it. Other builds call it: keep this shape. */
export interface LoadedCopy {
  /** Tears the copy down like its onunload (server, UI, renderer). Never throws. */
  dispose(): void;
}

/** Per-window record shared by every build of the plugin loaded in that window. */
export interface RealmRecord {
  /** onload calls in this window so far (0: the window has just opened). */
  loads: number;
  /** The copy whose onunload has not run yet, if any. */
  current: LoadedCopy | undefined;
  /** Settles when the server of the last unloaded copy is closed. */
  released: Promise<unknown>;
}

const REALM_KEY = Symbol.for('blockbench_mcp.realm');

/** This window's record, created on first use. Fields another build left out are filled in. */
export function realmRecord(scope: object = globalThis): RealmRecord {
  const holder = scope as Record<symbol, unknown>;
  const found = holder[REALM_KEY];
  if (found !== null && typeof found === 'object') {
    const record = found as Partial<RealmRecord>;
    if (typeof record.loads !== 'number') record.loads = 0;
    if (typeof (record.released as Promise<unknown> | undefined)?.then !== 'function') record.released = Promise.resolve();
    if (typeof record.current?.dispose !== 'function') record.current = undefined;
    return record as RealmRecord;
  }
  const record: RealmRecord = { loads: 0, current: undefined, released: Promise.resolve() };
  Object.defineProperty(holder, REALM_KEY, { value: record, configurable: true, writable: true });
  return record;
}

/** localStorage key a copy writes to ask the other windows for its port: `{port, at, from, nonce}`. */
export const CLAIM_STORAGE_KEY = 'blockbench_mcp.claim';

/** Asks the other Blockbench windows to release a port, and hears their requests. */
export interface ClaimChannel {
  /** Asks every other window to stop serving `port`; `at` is the Date.now() of the claim. */
  claim(port: number, at: number): void;
  /** Calls `listener` when another window claims a port; returns the unsubscribe function. */
  onClaim(listener: (port: number, at: number | undefined) => void): () => void;
}

/** The part of a `storage` event used here. */
export interface StorageEventLike {
  key: string | null;
  newValue: string | null;
}

/** The part of `window` used here: localStorage and its `storage` event (fired in the OTHER windows). */
export interface StorageWindow {
  localStorage: KeyValueStorage;
  addEventListener(type: 'storage', listener: (event: StorageEventLike) => void): void;
  removeEventListener(type: 'storage', listener: (event: StorageEventLike) => void): void;
}

/** Claims through localStorage: a write here is a `storage` event in every other window. */
export function storageClaimChannel(win: StorageWindow, newId: () => string = randomId): ClaimChannel {
  const self = newId();
  const storage = win.localStorage;
  return {
    claim(port, at) {
      try {
        // A fresh nonce makes every claim a change, so the event fires even for a repeated claim.
        storage.setItem(CLAIM_STORAGE_KEY, JSON.stringify({ port, at, from: self, nonce: newId() }));
      } catch {
        /* storage unavailable: the start reports the port in use as before */
      }
    },
    onClaim(listener) {
      const handler = (event: StorageEventLike) => {
        if (event.key !== CLAIM_STORAGE_KEY || !event.newValue) return;
        let claim: { port?: unknown; at?: unknown; from?: unknown };
        try {
          claim = JSON.parse(event.newValue) as typeof claim;
        } catch {
          return;
        }
        if (claim?.from === self || !isValidPort(claim?.port)) return;
        listener(claim.port, typeof claim.at === 'number' && Number.isFinite(claim.at) ? claim.at : undefined);
      };
      win.addEventListener('storage', handler);
      return () => win.removeEventListener('storage', handler);
    },
  };
}

/** The claim channel of this window, or undefined outside a browser window (no `storage` event). */
export function windowClaimChannel(scope: object = globalThis): ClaimChannel | undefined {
  const win = scope as Partial<StorageWindow>;
  if (typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function' || !win.localStorage) return undefined;
  return storageClaimChannel(win as StorageWindow);
}

function randomId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
