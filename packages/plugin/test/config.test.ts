/** Config store, token generation, client snippets, export-folder path guard, activity log. */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BbmcpError } from '@bbmcp/core';
import { ActivityLog } from '../src/activity.js';
import { CONFIG_STORAGE_KEY, ConfigStore, DEFAULT_PORT, generateToken, type KeyValueStorage } from '../src/config/config.js';
import { buildClientSnippets } from '../src/config/snippets.js';
import { createConfinedPathGuard } from '../src/desktop/paths.js';

function memoryStorage(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

function catchError(fn: () => unknown): BbmcpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof BbmcpError) return e;
    throw e;
  }
  throw new Error('expected a BbmcpError');
}

describe('config store', () => {
  it('generates a 256-bit token on first run and persists it', () => {
    const storage = memoryStorage();
    const store = new ConfigStore(storage);
    const c = store.get();
    expect(c).toMatchObject({ enabled: true, port: DEFAULT_PORT, requireToken: true, exportFolder: '', renderDefault: 'thumb', renderer: 'blockbench' });
    expect(c.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(storage.map.get(CONFIG_STORAGE_KEY)!).token).toBe(c.token);
    // Second run: same token.
    expect(new ConfigStore(storage).get().token).toBe(c.token);
  });

  it('validates updates, notifies listeners and regenerates the token', () => {
    const store = new ConfigStore(memoryStorage());
    const seen: number[] = [];
    store.onChange((c) => seen.push(c.port));
    store.update({ port: 40000 });
    store.update({ port: 80 }); // invalid: falls back to the default
    store.update({ port: DEFAULT_PORT }); // no change: no notification
    expect(seen).toEqual([40000, DEFAULT_PORT]);
    const old = store.get().token;
    expect(store.regenerateToken()).not.toBe(old);
  });

  it('keeps the Renderer setting (blockbench by default, software when chosen, default for bad values)', () => {
    const storage = memoryStorage();
    storage.map.set(CONFIG_STORAGE_KEY, JSON.stringify({ renderer: 'webgpu' }));
    const store = new ConfigStore(storage);
    expect(store.get().renderer).toBe('blockbench');
    store.update({ renderer: 'software' });
    expect(new ConfigStore(storage).get().renderer).toBe('software');
  });

  it('recovers from corrupt storage', () => {
    const storage = memoryStorage();
    storage.setItem(CONFIG_STORAGE_KEY, '{not json');
    expect(new ConfigStore(storage).get().port).toBe(DEFAULT_PORT);
  });

  it('takes in what another window saved, and never writes stale values back', () => {
    const storage = memoryStorage();
    const first = new ConfigStore(storage); // one store per Blockbench window, same localStorage
    const second = new ConfigStore(storage);
    const heard: string[] = [];
    first.onChange((c) => heard.push(c.exportFolder));
    const token = second.regenerateToken();
    second.update({ port: 40100 });
    expect(first.get()).toMatchObject({ token, port: 40100 });
    expect(heard).toEqual([]); // other windows' saves do not notify
    first.update({ exportFolder: 'C:/exports' });
    expect(JSON.parse(storage.getItem(CONFIG_STORAGE_KEY)!)).toMatchObject({ token, port: 40100, exportFolder: 'C:/exports' });
    expect(heard).toEqual(['C:/exports']);
    storage.setItem(CONFIG_STORAGE_KEY, '{not json'); // unreadable: keep the values
    expect(first.get().token).toBe(token);
  });

  it('builds tokens from the random source', () => {
    expect(generateToken((b) => b.fill(255))).toBe('_'.repeat(42) + '8');
    expect(generateToken((b) => b.fill(0))).toBe('A'.repeat(43));
  });
});

describe('client snippets', () => {
  const url = 'http://127.0.0.1:37425/mcp';
  const token = 'abc_DEF-123';
  const byId = Object.fromEntries(buildClientSnippets({ url, token }).map((s) => [s.id, s]));

  it('Claude Code command and .mcp.json', () => {
    expect(byId['claude-code-cli']!.text).toBe(`claude mcp add --transport http blockbench ${url} --header "Authorization: Bearer ${token}"`);
    expect(JSON.parse(byId['claude-code-json']!.text)).toEqual({
      mcpServers: { blockbench: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } },
    });
  });

  it('Cursor, VS Code, Codex, Claude Desktop', () => {
    expect(JSON.parse(byId.cursor!.text)).toEqual({ mcpServers: { blockbench: { url, headers: { Authorization: `Bearer ${token}` } } } });
    expect(JSON.parse(byId.vscode!.text)).toEqual({ mcpServers: { blockbench: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } });
    expect(byId.codex!.text).toBe(`[mcp_servers.blockbench]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${token}" }`);
    expect(JSON.parse(byId['claude-desktop']!.text)).toEqual({
      mcpServers: {
        blockbench: {
          command: 'npx',
          args: ['-y', 'mcp-remote', url, '--allow-http', '--header', 'Authorization:${AUTH_HEADER}'],
          env: { AUTH_HEADER: `Bearer ${token}` },
        },
      },
    });
  });

  it('omits auth when no token is required', () => {
    const s = Object.fromEntries(buildClientSnippets({ url, token: undefined }).map((x) => [x.id, x.text]));
    expect(s['claude-code-cli']).toBe(`claude mcp add --transport http blockbench ${url}`);
    expect(s.codex).toBe(`[mcp_servers.blockbench]\nurl = "${url}"`);
    expect(s['claude-desktop']).not.toContain('AUTH_HEADER');
    expect(JSON.parse(s.cursor!)).toEqual({ mcpServers: { blockbench: { url } } });
  });
});

describe('export folder guard', () => {
  const root = 'C:\\Users\\me\\exports';
  const guard = createConfinedPathGuard(root, path.win32, true);

  it('resolves relative and absolute paths inside the folder', () => {
    expect(guard.resolve('lantern.json', 'write')).toBe('C:\\Users\\me\\exports\\lantern.json');
    expect(guard.resolve('sub/a.png', 'write')).toBe('C:\\Users\\me\\exports\\sub\\a.png');
    expect(guard.resolve('c:\\users\\ME\\exports\\x.bbmodel', 'write')).toBe('c:\\users\\ME\\exports\\x.bbmodel');
    expect(guard.display(guard.resolve('sub/a.png', 'read'))).toBe('sub/a.png');
  });

  it.each([
    ['..\\secret.json', 'outside'],
    ['C:\\Users\\me\\exports-evil\\a.json', 'outside'],
    ['D:\\a.json', 'outside'],
    ['\\\\server\\share\\a.json', 'UNC'],
    ['\\\\?\\C:\\Users\\me\\exports\\a.json', 'UNC'],
    ['a.json:stream', 'data streams'],
    ['sub\\CON.json', 'reserved'],
    ['nul', 'reserved'],
    ['a.json.', 'dot or space'],
  ])('refuses %s', (input, why) => {
    const e = catchError(() => guard.resolve(input, 'read'));
    expect(e.code).toBe('PATH_OUTSIDE_ROOT');
    expect(e.message).toContain(why);
  });

  it('refuses the folder itself, disallowed extensions and an unset folder', () => {
    expect(catchError(() => guard.resolve('.', 'read')).code).toBe('PATH_OUTSIDE_ROOT');
    expect(catchError(() => guard.resolve('x.exe', 'write')).code).toBe('WRITE_FORBIDDEN');
    expect(guard.resolve('notes.txt', 'read')).toBe('C:\\Users\\me\\exports\\notes.txt');
    expect(catchError(() => createConfinedPathGuard('', path.win32, true)).code).toBe('WRITE_FORBIDDEN');
    expect(catchError(() => createConfinedPathGuard('relative', path.posix, false)).code).toBe('WRITE_FORBIDDEN');
  });

  it('applies POSIX rules on macOS/Linux', () => {
    const g = createConfinedPathGuard('/home/me/exports', path.posix, false);
    expect(g.resolve('a/b.json', 'write')).toBe('/home/me/exports/a/b.json');
    expect(catchError(() => g.resolve('/etc/passwd', 'read')).code).toBe('PATH_OUTSIDE_ROOT');
    expect(catchError(() => g.resolve('../x.json', 'read')).code).toBe('PATH_OUTSIDE_ROOT');
  });
});

describe('activity log', () => {
  it('keeps the newest entries first with a one-line summary', () => {
    const log = new ActivityLog(2);
    log.record('model_edit', { content: [{ type: 'text', text: 'Applied 3 op(s)\nmore' }] }, 12.6);
    log.record('model_render', { isError: true, content: [{ type: 'text', text: 'NO_MODEL: none' }] }, 3);
    log.record('model_list', { content: [] }, 1);
    expect(log.entries().map((e) => [e.tool, e.summary, e.ok])).toEqual([
      ['model_list', 'ok', true],
      ['model_render', 'NO_MODEL: none', false],
    ]);
  });
});
