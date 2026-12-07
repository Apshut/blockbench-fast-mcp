/** lintNodes performance budget (part of the 150 ms edit budget). Runs in the serial perf pass. */
import { describe, expect, it } from 'vitest';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { lintNodes } from '../../src/validate/index.js';
import { buildLargeModel } from '../fixtures/large.js';

describe('lint performance (2000-element fixture)', () => {
  it('fits the 150 ms edit budget on the 2000-element model', () => {
    const doc = ModelDoc.fromModel(buildLargeModel({ format: 'java_block' }));
    const targets = doc.elements().slice(0, 200).map((e) => e.uuid);
    lintNodes(doc, targets); // warm indexes
    const t0 = performance.now();
    lintNodes(doc, targets);
    const dt = performance.now() - t0;
    console.log(`[perf] lintNodes on 200 of 2000 elements: ${dt.toFixed(1)} ms`);
    expect(dt).toBeLessThan(150);
  });
});
