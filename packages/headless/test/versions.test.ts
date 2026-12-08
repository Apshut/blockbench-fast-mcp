/** One version everywhere: package manifests, the two source constants, the plugin manifest and the committed bundle. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');
const manifestVersion = (rel: string): string => (JSON.parse(read(rel)) as { version: string }).version;
const match = (text: string, re: RegExp, what: string): string => {
  const m = re.exec(text);
  if (!m) throw new Error(`cannot find ${what}`);
  return m[1]!;
};

describe('version consistency', () => {
  const expected = manifestVersion('packages/headless/package.json');

  it('uses one semver everywhere', () => {
    expect(expected).toMatch(/^\d+\.\d+\.\d+/);
    const found: Record<string, string> = {
      'packages/core/package.json': manifestVersion('packages/core/package.json'),
      'packages/headless/package.json': expected,
      'packages/plugin/package.json': manifestVersion('packages/plugin/package.json'),
      'packages/headless/src/options.ts VERSION': match(read('packages/headless/src/options.ts'), /export const VERSION = '([^']+)'/, 'VERSION'),
      'packages/plugin/src/plugin.ts PLUGIN_VERSION': match(read('packages/plugin/src/plugin.ts'), /export const PLUGIN_VERSION = '([^']+)'/, 'PLUGIN_VERSION'),
      'claude-plugin/.claude-plugin/plugin.json': manifestVersion('claude-plugin/.claude-plugin/plugin.json'),
      'committed bundle': match(read('claude-plugin/server/blockbench-mcp-headless.mjs'), /^var VERSION = "([^"]+)";$/m, 'VERSION in the bundle'),
    };
    expect(found).toEqual(Object.fromEntries(Object.keys(found).map((k) => [k, expected])));
  });

  it('pins the internal dependency versions to the same release', () => {
    for (const rel of ['packages/headless/package.json', 'packages/plugin/package.json']) {
      const deps = { ...(JSON.parse(read(rel)).dependencies ?? {}), ...(JSON.parse(read(rel)).devDependencies ?? {}) } as Record<string, string>;
      expect(deps['@bbmcp/core']).toBe(expected);
    }
  });
});
