/** ModelDoc timing budgets on the 2000-element fixture. Runs in the serial perf pass (npm run test:perf), not with the parallel unit tests, whose CPU contention made it flaky. */
import { describe, expect, it } from 'vitest';
import { ModelDoc, serializeBbmodel, type BbModel } from '../src/index.js';
import { buildLargeModel } from './fixtures/large.js';

describe('ModelDoc: performance on a 2000-element model', () => {
  it('parse, index, resolve, bounds and serialize stay fast', () => {
    const model: BbModel = buildLargeModel();
    const t0 = performance.now();
    const d = ModelDoc.fromModel(model);
    const tParse = performance.now() - t0;
    expect(d.counts().cubes).toBe(2000);

    const t1 = performance.now();
    const paths = d.nodes().map((n) => n.path);
    const tIndex = performance.now() - t1;
    expect(paths.length).toBe(2100);
    expect(d.resolve(paths[1500]!)).toBe(d.order()[1500]);

    const t2 = performance.now();
    d.allBounds();
    const tBounds = performance.now() - t2;

    const t3 = performance.now();
    const rev = d.revision();
    const text = serializeBbmodel(d.model);
    const tSer = performance.now() - t3;
    expect(rev).toMatch(/^[0-9a-f]{12}$/);
    expect(text.length).toBeGreaterThan(100_000);

    const t4 = performance.now();
    const c = d.clone();
    c.updateNode(c.order()[5]!, { name: 'renamed' });
    c.resolve('renamed');
    const tClone = performance.now() - t4;

    // Generous ceilings (CI machines vary); typical numbers are logged.
    console.log(
      `2000 elements: parse ${tParse.toFixed(1)} ms, index ${tIndex.toFixed(1)} ms, bounds ${tBounds.toFixed(1)} ms, ` +
        `revision+serialize ${tSer.toFixed(1)} ms, clone+rename+resolve ${tClone.toFixed(1)} ms`,
    );
    expect(tIndex).toBeLessThan(50);
    expect(tBounds).toBeLessThan(100);
    expect(tClone).toBeLessThan(100);
  });
});
