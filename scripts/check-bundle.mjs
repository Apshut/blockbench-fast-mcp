#!/usr/bin/env node
/**
 * Guard for the committed plugin bundle (claude-plugin/server/blockbench-mcp-headless.mjs):
 *  1. builds a fresh bundle from the built sources (packages/headless/dist, run "npm run build" first)
 *     into a temp file with the shared esbuild options and compares it byte for byte with the committed one;
 *  2. starts the committed bundle through claude-plugin/server/launch.mjs and runs an MCP initialize over stdio.
 * Usage: npm run check:bundle   (exit 0 = fine, 1 = stale or broken, 2 = sources not built)
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { bundleOptions, cliEntry, repoRoot } from '../claude-plugin/scripts/bundle-options.mjs';

const committed = join(repoRoot, 'claude-plugin', 'server', 'blockbench-mcp-headless.mjs');
const launcher = join(repoRoot, 'claude-plugin', 'server', 'launch.mjs');
const REGEN = 'Run "npm run build && node claude-plugin/scripts/build-server.mjs" and commit the result.';

if (!existsSync(cliEntry)) {
  console.error(`Missing ${cliEntry}. Run "npm run build" first.`);
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), 'bbmcp-bundle-'));
let failed = false;
try {
  const fresh = join(work, 'fresh.mjs');
  await build(bundleOptions(fresh, 'silent'));
  const a = readFileSync(fresh);
  const b = readFileSync(committed);
  if (a.equals(b)) {
    console.log(`bundle: up to date (${Math.round(b.length / 1024)} KiB).`);
  } else {
    failed = true;
    console.error(`bundle: claude-plugin/server/blockbench-mcp-headless.mjs differs from a fresh build (${b.length} vs ${a.length} bytes). ${REGEN}`);
  }

  const reply = await initialize(join(work, 'models'));
  if (reply?.result?.serverInfo?.name) {
    console.log(`launcher: ${reply.result.serverInfo.name} ${reply.result.serverInfo.version} answered initialize.`);
  } else {
    failed = true;
    console.error(`launcher: no valid initialize reply from launch.mjs: ${JSON.stringify(reply)}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

/** Spawns launch.mjs on a fresh root, sends one initialize request, returns the parsed reply (or an error object). */
function initialize(root) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [launcher, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const done = (v) => {
      clearTimeout(timer);
      child.kill();
      resolve(v);
    };
    const timer = setTimeout(() => done({ error: `timeout; stderr: ${err}` }), 15000);
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => done({ error: String(e) }));
    child.on('exit', (code) => done({ error: `exited with ${code}; stderr: ${err}` }));
    child.stdout.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.includes('"id":1'));
      if (line) {
        try {
          done(JSON.parse(line));
        } catch (e) {
          done({ error: `unparsable reply: ${line}` });
        }
      }
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check-bundle', version: '0.0.0' } },
      }) + '\n',
    );
  });
}
