/** Shared helpers for the headless tests: temp roots, in-memory and real-stdio SDK clients. */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createHeadlessContext, createServer, type HeadlessContext, type HeadlessOptions } from '../src/index.js';

export const HEADLESS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = join(HEADLESS_DIR, 'dist', 'cli.js');
export const REPO_ROOT = resolve(HEADLESS_DIR, '..', '..');

export function tempRoot(prefix = 'bbmcp-headless-'): { dir: string; cleanup: () => void } {
  // .native: the JS realpath keeps 8.3 short names (CI Windows TEMP is C:\Users\RUNNER~1\...).
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** In-process server + client over the SDK's in-memory transport (fast; same handlers as stdio). */
export async function connectInMemory(options: HeadlessOptions, extra: Pick<HeadlessContext, 'launch'> = {}) {
  const ctx = await createHeadlessContext(options, extra);
  const server = createServer(ctx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'headless-test', version: '0.0.0' });
  await client.connect(b);
  return { ctx, client, close: async () => { await client.close(); await server.close(); } };
}

/** Spawns the BUILT CLI (dist/cli.js) and connects the SDK client over real stdio. */
export async function connectStdio(args: string[], mode: 'legacy' | 'auto' = 'auto') {
  const client = new Client({ name: 'headless-stdio-test', version: '0.0.0' }, { versionNegotiation: { mode } });
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, ...args], stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
  const t0 = performance.now();
  await client.connect(transport);
  const connectMs = performance.now() - t0;
  return { client, connectMs, stderr: () => stderr, close: () => client.close() };
}

type Content = { type: string; text?: string; data?: string; mimeType?: string; uri?: string; name?: string };

export function contentOf(res: unknown): Content[] {
  return ((res as { content?: Content[] }).content ?? []) as Content[];
}

export function textOf(res: unknown): string {
  return contentOf(res).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

export function imagesOf(res: unknown): Content[] {
  return contentOf(res).filter((c) => c.type === 'image');
}

export function structured<T = Record<string, unknown>>(res: unknown): T {
  return (res as { structuredContent: T }).structuredContent;
}

/** PNG width/height from the base64 data of an image content block. */
export function pngSize(b64: string): { width: number; height: number } {
  const buf = Buffer.from(b64, 'base64');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
