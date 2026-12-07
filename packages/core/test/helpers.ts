import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BbmcpError } from '../src/contract/errors.js';

export const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));

/** Reads a fixture file as UTF-8 text. */
export function fixture(name: string): string {
  return readFileSync(FIXTURES_DIR + name, 'utf8');
}

/** Runs `f` and returns the BbmcpError it throws (fails the test if it does not throw one). */
export function catchError(f: () => unknown): BbmcpError {
  try {
    f();
  } catch (e) {
    if (e instanceof BbmcpError) return e;
    throw e;
  }
  throw new Error('expected a BbmcpError');
}
