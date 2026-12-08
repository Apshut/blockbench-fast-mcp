/**
 * app_control open_in_desktop: finds an installed Blockbench and opens a model file in it.
 * Security: the file is resolved through the PathGuard by the caller (inside the root only); the
 * executable is spawned directly (never through a shell), detached, with the file as its only
 * argument, so no user string is ever interpreted by a command line parser.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { BbmcpError } from '@bbmcp/core';

export interface LaunchEnv {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homedir: string;
  isFile(p: string): boolean;
  /**
   * Windows only: raw `reg query` output for the uninstall entries whose data mentions
   * "Blockbench" (see {@link UNINSTALL_KEYS}). Injected by tests; called lazily, only when no
   * standard location has the app.
   */
  queryRegistry?(): string;
}

/** Uninstall registry keys searched for a Blockbench entry (per-user first). */
export const UNINSTALL_KEYS = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
];

/** Runs `reg query <key> /s /f Blockbench /d` on each uninstall key (read-only; failures ignored). */
function queryUninstallRegistry(): string {
  let out = '';
  for (const key of UNINSTALL_KEYS) {
    try {
      out += execFileSync('reg', ['query', key, '/s', '/f', 'Blockbench', '/d'], { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) + '\n';
    } catch {
      /* reg exits 1 when nothing matches, or the key does not exist */
    }
  }
  return out;
}

export function defaultLaunchEnv(): LaunchEnv {
  return {
    platform: process.platform,
    env: process.env,
    homedir: process.env['HOME'] ?? process.env['USERPROFILE'] ?? '',
    isFile: (p) => {
      try {
        return existsSync(p) && statSync(p).isFile();
      } catch {
        return false;
      }
    },
    ...(process.platform === 'win32' ? { queryRegistry: queryUninstallRegistry } : {}),
  };
}

/** Strips quotes, a trailing ",<icon index>" and arguments after a quoted executable. */
function exeOfValue(value: string): string {
  let v = value.trim();
  const quoted = /^"([^"]+)"/.exec(v);
  if (quoted) return quoted[1]!;
  v = v.replace(/,\s*-?\d+$/, '');
  const exe = /^(.*?\.exe)\b/i.exec(v);
  return exe ? exe[1]! : v;
}

/**
 * Executable candidates from `reg query` output: for each key whose DisplayName starts with
 * "Blockbench", the DisplayIcon (when it is Blockbench.exe), InstallLocation\Blockbench.exe and the
 * folder of the UninstallString. Custom install folders (e.g. D:\Games\Blockbench) are found this way.
 */
export function registryCandidates(regOutput: string): string[] {
  const out: string[] = [];
  const entries: Array<Record<string, string>> = [];
  let cur: Record<string, string> | null = null;
  for (const raw of regOutput.split(/\r?\n/)) {
    if (/^HKEY_/i.test(raw)) {
      cur = {};
      entries.push(cur);
      continue;
    }
    const m = /^\s+(\S+)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/.exec(raw);
    if (m && cur) cur[m[1]!.toLowerCase()] = m[2]!.trim();
  }
  for (const e of entries) {
    if (!/^blockbench\b/i.test(e['displayname'] ?? '')) continue;
    const icon = e['displayicon'];
    if (icon && /^blockbench\.exe$/i.test(basename(exeOfValue(icon)))) out.push(exeOfValue(icon));
    if (e['installlocation']) out.push(join(exeOfValue(e['installlocation']), 'Blockbench.exe'));
    if (e['uninstallstring']) out.push(join(dirname(exeOfValue(e['uninstallstring'])), 'Blockbench.exe'));
  }
  return [...new Set(out)];
}

/**
 * Standard install locations of the Blockbench desktop app, most likely first.
 * - Windows (NSIS per-user installer): %LOCALAPPDATA%\Programs\Blockbench\Blockbench.exe, then the
 *   per-machine Program Files folders.
 * - macOS: /Applications and ~/Applications Blockbench.app bundles.
 * - Linux: blockbench on PATH (deb/rpm/snap), then /opt/Blockbench.
 */
export function candidatePaths(le: LaunchEnv): string[] {
  const out: string[] = [];
  const env = le.env;
  if (le.platform === 'win32') {
    const local = env['LOCALAPPDATA'] ?? (le.homedir ? join(le.homedir, 'AppData', 'Local') : undefined);
    if (local) out.push(join(local, 'Programs', 'Blockbench', 'Blockbench.exe'));
    for (const pf of [env['ProgramFiles'], env['ProgramW6432'], env['ProgramFiles(x86)']]) {
      if (pf) out.push(join(pf, 'Blockbench', 'Blockbench.exe'));
    }
  } else if (le.platform === 'darwin') {
    out.push('/Applications/Blockbench.app/Contents/MacOS/Blockbench');
    if (le.homedir) out.push(join(le.homedir, 'Applications', 'Blockbench.app', 'Contents', 'MacOS', 'Blockbench'));
  } else {
    for (const dir of (env['PATH'] ?? '').split(delimiter)) if (dir) out.push(join(dir, 'blockbench'));
    out.push('/snap/bin/blockbench', '/opt/Blockbench/blockbench', '/usr/bin/blockbench');
  }
  return [...new Set(out)];
}

/** Returns the Blockbench executable, or throws NOT_FOUND naming the places that were tried. */
export function findBlockbench(le: LaunchEnv, override?: string): string {
  const explicit = override ?? le.env['BLOCKBENCH_PATH'];
  if (explicit) {
    if (le.isFile(explicit)) return explicit;
    throw new BbmcpError('NOT_FOUND', `The Blockbench executable "${explicit}" does not exist.`, {
      hint: 'Fix --blockbench / BLOCKBENCH_PATH, or remove it to auto-detect the installed app.',
    });
  }
  const tried = candidatePaths(le);
  const hit = tried.find((p) => le.isFile(p));
  if (hit) return hit;
  if (le.platform === 'win32' && le.queryRegistry) {
    // Custom install folder: the NSIS installer records it in the uninstall registry entry.
    let reg = '';
    try {
      reg = le.queryRegistry();
    } catch {
      reg = '';
    }
    const fromRegistry = registryCandidates(reg);
    const found = fromRegistry.find((p) => le.isFile(p));
    if (found) return found;
    tried.push(...fromRegistry, '(uninstall registry entries)');
  }
  throw new BbmcpError('NOT_FOUND', 'No installed Blockbench desktop app was found.', {
    hint: `Install Blockbench (blockbench.net) or start the server with --blockbench <path to the executable>. Tried: ${tried.slice(0, 4).join('; ')}`,
  });
}

export type Spawner = (exe: string, args: string[]) => { pid?: number };

/** Detached, shell-less spawn; the server does not wait for Blockbench. */
export const defaultSpawner: Spawner = (exe, args) => {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', shell: false, windowsHide: false });
  child.on('error', () => {
    /* reported synchronously below when possible; never crash the server */
  });
  child.unref();
  return { ...(child.pid !== undefined ? { pid: child.pid } : {}) };
};
