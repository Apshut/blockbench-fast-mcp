#!/usr/bin/env node
/**
 * npm "prepack" step of blockbench-mcp-headless. The published package has no dependencies: it ships
 * ONE bundled file (bundle/cli.mjs, the same esbuild output as the Claude Code plugin's server) and a
 * copy of the root LICENSE. Steps: build the TypeScript projects, bundle, copy the license.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { bundleOptions, repoRoot } from '../../../claude-plugin/scripts/bundle-options.mjs';

const pkgDir = fileURLToPath(new URL('../', import.meta.url));
const tsc = spawnSync('npm', ['run', 'typecheck'], { cwd: repoRoot, stdio: 'inherit', shell: true });
if (tsc.status !== 0) {
  console.error('prepack: "npm run typecheck" failed; fix the build before packing.');
  process.exit(tsc.status ?? 1);
}

mkdirSync(`${pkgDir}bundle`, { recursive: true });
const outfile = `${pkgDir}bundle/cli.mjs`;
await build(bundleOptions(outfile, 'warning'));
copyFileSync(`${repoRoot}LICENSE`, `${pkgDir}LICENSE`);
console.log(`prepack: wrote ${outfile} (${Math.round(statSync(outfile).size / 1024)} KiB) and LICENSE.`);
