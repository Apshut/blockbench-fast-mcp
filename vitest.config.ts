import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/** Shared resolve settings (also used by vitest.perf.config.ts). */
export const resolveConfig = {
  // Tests run against sources, never against dist/. Order matters: most specific first.
  alias: [
    { find: /^@bbmcp\/core\/node$/, replacement: r('./packages/core/src/node/index.ts') },
    { find: /^@bbmcp\/core$/, replacement: r('./packages/core/src/index.ts') },
  ],
};

export default defineConfig({
  resolve: resolveConfig,
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    // Timing budgets run in a separate serial pass (vitest.perf.config.ts) so that parallel workers
    // competing for the CPU do not distort them.
    exclude: ['**/node_modules/**', '**/perf*.test.ts'],
    environment: 'node',
    testTimeout: 20000,
  },
});
