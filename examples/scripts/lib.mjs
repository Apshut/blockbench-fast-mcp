/**
 * Shared helpers for the example scripts: start the REAL headless MCP server over stdio with the
 * MCP TypeScript SDK v2 client, count and record every tool call, and save returned images.
 *
 * Server selection (first match):
 *   --plugin          start it the way the Claude Code plugin does (claude-plugin/server/launch.mjs)
 *   default           packages/headless/dist/cli.js (run "npm run build" first)
 * The model root is examples/models.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = dirname(fileURLToPath(import.meta.url));
export const repo = resolve(here, '..', '..');
export const modelsDir = join(repo, 'examples', 'models');
export const rendersDir = join(repo, 'examples', 'renders');
export const transcriptsDir = join(repo, 'examples', 'transcripts');

/** Starts the server and returns { client, call, render, close, calls }. */
export async function connect(name) {
  const usePlugin = process.argv.includes('--plugin');
  const entry = usePlugin
    ? join(repo, 'claude-plugin', 'server', 'launch.mjs')
    : join(repo, 'packages', 'headless', 'dist', 'cli.js');
  if (!existsSync(entry)) {
    console.error(`Missing ${entry}: run "npm run build"${usePlugin ? ' and "node claude-plugin/scripts/build-server.mjs"' : ''} first.`);
    process.exit(2);
  }
  mkdirSync(modelsDir, { recursive: true });
  const client = new Client({ name: `example-${name}`, version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  // --history-limit 0: keep examples/models free of .bbmcp/history snapshots.
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry, '--root', modelsDir, '--history-limit', '0'], stderr: 'pipe' }),
  );

  /** Every tool call the "agent" makes, in order (review-only renders are flagged). */
  const calls = [];

  /** Calls a tool; throws on a tool error; records the call. */
  async function call(tool, args, { review = false } = {}) {
    const t0 = performance.now();
    const res = await client.callTool({ name: tool, arguments: args });
    const ms = Math.round(performance.now() - t0);
    const textOut = (res.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const images = (res.content ?? []).filter((c) => c.type === 'image');
    calls.push({ tool, review, ms, ok: !res.isError, images: images.length, args, text: textOut });
    if (res.isError) throw new Error(`${tool} failed:\n${textOut}`);
    return res;
  }

  /** Saves the first image of a tool result to examples/renders/<file>. */
  function saveImage(res, file) {
    const img = (res.content ?? []).find((c) => c.type === 'image');
    if (!img) throw new Error(`no image in result for ${file}`);
    mkdirSync(rendersDir, { recursive: true });
    writeFileSync(join(rendersDir, file), Buffer.from(img.data, 'base64'));
    return join('examples', 'renders', file);
  }

  /** model_render (read-only) and save the image. */
  async function render(file, out, args = {}, opts = { review: true }) {
    const res = await call('model_render', { file, ...args }, opts);
    return saveImage(res, out);
  }

  /** Writes the recorded calls to examples/transcripts/<name>.json and closes the client. */
  async function close() {
    mkdirSync(transcriptsDir, { recursive: true });
    const protocol = client.getNegotiatedProtocolVersion?.();
    writeFileSync(join(transcriptsDir, `${name}.json`), JSON.stringify({ protocol, calls }, null, 2) + '\n');
    await client.close();
  }

  return { client, call, render, saveImage, close, calls };
}

/** One-line summaries of the recorded calls, for the console. */
export function summarize(calls) {
  const agent = calls.filter((c) => !c.review);
  const counts = {};
  for (const c of agent) counts[c.tool] = (counts[c.tool] ?? 0) + 1;
  return { agent_calls: agent.length, by_tool: counts, review_calls: calls.length - agent.length };
}

/** First line of a tool's text result. */
export const firstLine = (res) => ((res.content ?? []).find((c) => c.type === 'text')?.text ?? '').split('\n')[0];
