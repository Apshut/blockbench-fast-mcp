/** Small filesystem helpers shared by the model store and its history (atomic writes, bounded reads). */
import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname } from 'node:path';
import { BbmcpError } from '../contract/errors.js';

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_DELAYS_MS = [10, 25, 50, 100, 200];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Maps a Node fs error to a BbmcpError (FILE_NOT_FOUND for ENOENT, IO_ERROR otherwise). */
export function fsError(e: unknown, what: string): BbmcpError {
  if (e instanceof BbmcpError) return e;
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return new BbmcpError('FILE_NOT_FOUND', `${what} does not exist.`);
  return new BbmcpError('IO_ERROR', `Cannot access ${what}: ${(e as Error).message}`);
}

/** Renames, retrying a few times on the transient EPERM/EBUSY/EACCES that antivirus and indexers cause on Windows. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      const delay = RENAME_DELAYS_MS[attempt];
      if (delay === undefined || !RENAME_RETRY_CODES.has(code)) throw e;
      await sleep(delay);
    }
  }
}

/**
 * Writes `bytes` to `abs` atomically: `<abs>.<random>.tmp` in the same folder, fsync, rename. The
 * temp file is removed on any failure, so a failed write never leaves debris or a torn target.
 * Missing parent folders are created. `abs` must already be a guard-canonical path.
 * `durable: false` skips the fsync: the rename is still atomic (no torn file), but a power loss
 * right after may lose the new content. Used for best-effort data (history snapshots and index),
 * never for the user's files.
 * @throws BbmcpError IO_ERROR
 */
export async function writeFileAtomic(abs: string, bytes: Uint8Array, what: string, opts: { durable?: boolean } = {}): Promise<void> {
  const tmp = `${abs}.${randomBytes(6).toString('hex')}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(dirname(abs), { recursive: true });
    handle = await open(tmp, 'wx');
    await handle.writeFile(bytes);
    if (opts.durable !== false) await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithRetry(tmp, abs);
  } catch (e) {
    await handle?.close().catch(() => undefined);
    await rm(tmp, { force: true }).catch(() => undefined);
    throw new BbmcpError('IO_ERROR', `Cannot write ${what}: ${(e as Error).message}`);
  }
}

/**
 * Reads a regular file through one handle: the size cap is checked on the same handle's fstat,
 * before any byte is allocated or read, so a file that grows or is swapped cannot slip past it.
 * @throws BbmcpError FILE_NOT_FOUND | IO_ERROR | INVALID_ARGUMENT (not a regular file) | LIMIT_EXCEEDED
 */
export async function readFileCapped(
  abs: string,
  maxBytes: number,
  what: string,
): Promise<{ bytes: Uint8Array; stat: Stats }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(abs, 'r');
    const st = await handle.stat();
    if (!st.isFile()) throw new BbmcpError('INVALID_ARGUMENT', `${what} is not a regular file.`);
    if (st.size > maxBytes) {
      throw new BbmcpError('LIMIT_EXCEEDED', `${what} is too large (${st.size} bytes, max ${maxBytes}).`, {
        hint: 'Raise --max-file-mb or use a smaller file.',
      });
    }
    const buf = new Uint8Array(st.size);
    let filled = 0;
    while (filled < st.size) {
      const { bytesRead } = await handle.read(buf, filled, st.size - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { bytes: filled === st.size ? buf : buf.subarray(0, filled), stat: st };
  } catch (e) {
    throw fsError(e, what);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
