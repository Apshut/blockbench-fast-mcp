#!/usr/bin/env node
/**
 * Launcher for the Blockbench headless MCP server, used by the plugin's .mcp.json:
 *
 *   node ${CLAUDE_PLUGIN_ROOT}/server/launch.mjs --root ${CLAUDE_PROJECT_DIR:-.}/models
 *
 * 1. Creates the first --root folder when it does not exist yet (the server itself refuses a
 *    missing root, and a fresh project has no models/ folder). Further --root folders (several
 *    roots, addressed as @name/...) must exist: creating them would hide a typo.
 * 2. Starts the server in this same process (no extra child process, stdout stays the MCP channel):
 *    - $BBMCP_HEADLESS_CLI when set (e.g. a local checkout's packages/headless/dist/cli.js),
 *    - else the bundled server/blockbench-mcp-headless.mjs (built by scripts/build-server.mjs).
 * Every diagnostic goes to stderr: stdout carries the MCP protocol only.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

const rootIdx = args.findIndex((a) => a === '--root');
const rootArg = rootIdx >= 0 ? args[rootIdx + 1] : undefined;
if (rootArg && !rootArg.startsWith('-')) {
  const root = resolve(rootArg);
  if (!existsSync(root)) {
    try {
      mkdirSync(root, { recursive: true });
      process.stderr.write(`[blockbench-mcp launcher] created model root ${root}\n`);
    } catch (e) {
      process.stderr.write(`[blockbench-mcp launcher] cannot create ${root}: ${e instanceof Error ? e.message : e}\n`);
    }
  }
}

const override = process.env.BBMCP_HEADLESS_CLI?.trim();
const target = override ? (isAbsolute(override) ? override : resolve(override)) : join(here, 'blockbench-mcp-headless.mjs');
if (!existsSync(target)) {
  process.stderr.write(
    `[blockbench-mcp launcher] server not found: ${target}\n` +
      (override
        ? 'Check BBMCP_HEADLESS_CLI (it must point at packages/headless/dist/cli.js of a built checkout).\n'
        : 'Build it from the repository root: npm install && npm run build && node claude-plugin/scripts/build-server.mjs\n'),
  );
  process.exit(1);
}

// The server's CLI reads process.argv.slice(2), which is unchanged: it sees the same flags.
await import(pathToFileURL(target).href);
