/** The npm manifest of blockbench-mcp-headless must describe a package that installs and runs on its own. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const readJson = (rel: string): Record<string, any> => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8'));

describe('npm package manifest', () => {
  const pkg = readJson('packages/headless/package.json');

  it('has no runtime dependencies (everything is bundled)', () => {
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
  });

  it('ships the bundle as the bin and keeps build metadata out', () => {
    expect(pkg.bin['blockbench-mcp-headless']).toBe('./bundle/cli.mjs');
    expect(pkg.files).toEqual(['bundle', 'LICENSE']);
    expect(pkg.scripts.prepack).toContain('prepack.mjs');
  });

  it('declares engines, repository and license like the root', () => {
    expect(pkg.engines).toEqual(readJson('package.json').engines);
    expect(pkg.license).toBe('MIT');
    expect(pkg.repository).toMatchObject({ type: 'git', url: expect.stringContaining('Apshut/blockbench-fast-mcp'), directory: 'packages/headless' });
  });

  it('keeps the unpublished core library private', () => {
    expect(readJson('packages/core/package.json').private).toBe(true);
  });
});
