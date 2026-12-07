import { defineConfig } from 'vitest/config';
import { resolveConfig } from './vitest.config.js';

/** Performance budgets of the brief, one file at a time (no parallel workers): `npm run test:perf`. */
export default defineConfig({
  resolve: resolveConfig,
  test: {
    include: ['packages/*/test/**/perf*.test.ts'],
    fileParallelism: false,
    environment: 'node',
    testTimeout: 60000,
  },
});
