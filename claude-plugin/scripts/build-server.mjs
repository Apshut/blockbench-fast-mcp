#!/usr/bin/env node
/**
 * Bundles the headless MCP server (packages/headless, built by `npm run build` at the repo root)
 * into ONE self-contained ESM file inside the Claude Code plugin:
 *
 *   claude-plugin/server/blockbench-mcp-headless.mjs
 *
 * Why: the package is not on npm yet, and a plugin installed from a marketplace is copied into
 * Claude Code's plugin cache, away from this repository and its node_modules. A single bundled
 * file needs nothing but `node` (>= 22.12) at run time, and `node` is a real executable on every
 * OS, so the .mcp.json entry needs no `cmd /c` wrapper on Windows.
 *
 * Usage (from the repository root):
 *   npm install && npm run build
 *   node claude-plugin/scripts/build-server.mjs
 */
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const entry = here('../../packages/headless/dist/cli.js');
const outfile = here('../server/blockbench-mcp-headless.mjs');

if (!existsSync(entry)) {
  console.error(`Missing ${entry}. Run "npm run build" at the repository root first.`);
  process.exit(2);
}

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // CommonJS dependencies (pngjs) call require() on Node built-ins; give the ESM bundle a require.
  banner: {
    js: "import { createRequire as __bbmcpCreateRequire } from 'node:module'; const require = __bbmcpCreateRequire(import.meta.url);",
  },
  legalComments: 'eof',
  logLevel: 'info',
});

console.log(`Wrote ${outfile} (${Math.round(statSync(outfile).size / 1024)} KiB).`);
