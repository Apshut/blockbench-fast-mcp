import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { BbmcpError, type ErrorCode } from '../../src/contract/errors.js';

export interface Sandbox {
  /** Canonical temp folder holding `root/` and `outside/`. */
  base: string;
  root: string;
  outside: string;
}

/** Creates a temp folder holding `root` and `outside` subfolders (removed after the file's tests). */
export function makeSandbox(): Sandbox {
  // .native: the JS realpath keeps 8.3 short names (CI Windows TEMP is C:\Users\RUNNER~1\...),
  // while the guard returns the long canonical form.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'bbmcp-node-')));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.bbmodel'), '{"secret":true}');
  writeFileSync(join(outside, 'secret.png'), 'png');
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  return { base, root, outside };
}

/** Creates a junction (Windows, no admin) or directory symlink. */
export function linkDir(target: string, path: string): void {
  symlinkSync(target, path, 'junction');
}

/** Creates a file symlink; returns false when the platform refuses (EPERM without developer mode). */
export function tryLinkFile(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw e;
  }
}

/** Awaits `p`, expects a BbmcpError and returns it. */
export async function rejection(p: Promise<unknown>): Promise<BbmcpError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BbmcpError) return e;
    throw e;
  }
  throw new Error('expected a BbmcpError, but the call succeeded');
}

export async function expectCode(p: Promise<unknown>, code: ErrorCode): Promise<BbmcpError> {
  const e = await rejection(p);
  if (e.code !== code) throw new Error(`expected ${code}, got ${e.code}: ${e.message}`);
  return e;
}
