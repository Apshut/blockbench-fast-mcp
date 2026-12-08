/**
 * The ONE set of esbuild settings that turns the built headless CLI into a self-contained ESM file.
 * Shared by claude-plugin/scripts/build-server.mjs (the plugin bundle), packages/headless/scripts/prepack.mjs
 * (the npm package) and scripts/check-bundle.mjs (the freshness guard), so the three can never diverge.
 */
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const cliEntry = fileURLToPath(new URL('../../packages/headless/dist/cli.js', import.meta.url));

/** esbuild options for one bundle; absWorkingDir is pinned to the repo root so embedded paths do not depend on the checkout location. */
export function bundleOptions(outfile, logLevel = 'info') {
  return {
    entryPoints: [cliEntry],
    outfile,
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // CommonJS dependencies (pngjs) call require() on Node built-ins; give the ESM bundle a require.
    banner: {
      js: "import { createRequire as __bbmcpCreateRequire } from 'node:module'; const require = __bbmcpCreateRequire(import.meta.url);",
    },
    legalComments: 'eof',
    logLevel,
  };
}
