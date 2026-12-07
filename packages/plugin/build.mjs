// Bundles the plugin into ONE file with no runtime npm install: dist/blockbench_mcp.js.
//
// Blockbench 5 runs plugin code through `new Function('requireNativeModule', 'require', code)`
// (js/plugin_loader.ts) and gives Node modules only through that scoped require
// (js/native_apis.ts). Node built-ins imported by bundled packages (only pngjs, through core's
// PNG codec) are therefore aliased to shims in src/shims: zlib/stream/buffer come from
// requireNativeModule (SAFE_APIS, no prompt), util/assert are tiny local implementations.
// The HTTP server needs `net`, requested at runtime (one permission dialog). See README.md.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

/** Node built-in → shim file. Every built-in reached by the bundle must be listed here. */
export const NODE_SHIMS = {
  zlib: here('./src/shims/zlib.cjs'),
  stream: here('./src/shims/stream.cjs'),
  buffer: here('./src/shims/buffer.cjs'),
  util: here('./src/shims/util.cjs'),
  assert: here('./src/shims/assert.cjs'),
};

/** esbuild options shared by the release build and the bundle test. */
export function bundleOptions() {
  return {
    entryPoints: [here('./src/plugin.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    // Electron 3x+ Chromium: ES2022 is safe.
    target: 'es2022',
    legalComments: 'inline',
    logLevel: 'warning',
    // Bundle core from sources (no separate tsc build needed for the plugin).
    alias: { '@bbmcp/core': here('../core/src/index.ts'), ...NODE_SHIMS },
    // Free `process` references (pngjs async code) resolve to a nextTick-only stub: Blockbench
    // hides the real one from plugins.
    inject: [here('./src/shims/process.mjs')],
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await build({ ...bundleOptions(), outfile: here('./dist/blockbench_mcp.js'), logLevel: 'info' });
}
