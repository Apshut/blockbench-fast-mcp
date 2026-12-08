/** Inspect performance budget (requirement: outline < 50 ms on 2000 elements). Runs in the serial perf pass. */
import { describe, expect, it } from 'vitest';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { inspectModel as inspectFull, type InspectRequest } from '../../src/inspect/index.js';
import { buildLargeModel } from '../fixtures/large.js';

const inspectModel = (doc: ModelDoc, req: Partial<InspectRequest>) => inspectFull(doc, { detail: 'outline', limit: 300, ...req });

describe('inspect performance (2000-element fixture)', () => {
  it('outlines the whole model in < 50 ms (every page with limit 2000, and the default page)', () => {
    const doc = ModelDoc.fromModel(buildLargeModel());
    inspectModel(doc, { limit: 2000 });
    const time = (f: () => void) => {
      const t: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        f();
        t.push(performance.now() - t0);
      }
      return t.sort((a, b) => a - b)[2]!;
    };
    // Pages also stop at PAGE_CHAR_BUDGET characters (agent-UX F6): the whole outline = follow the cursors.
    const whole = (d: ModelDoc): string => {
      const parts: string[] = [];
      let cursor: string | undefined;
      do {
        const page = inspectModel(d, { limit: 2000, ...(cursor ? { cursor } : {}) });
        parts.push(page.outline!);
        cursor = page.next_cursor;
      } while (cursor);
      return parts.join('\n');
    };
    let full = '';
    const msAll = time(() => {
      full = whole(doc);
    });
    const msDefault = time(() => inspectModel(doc, {}));
    // Cold: a freshly parsed document (indexes, bounds and revision not computed yet), parse excluded.
    const model = buildLargeModel();
    const fresh = Array.from({ length: 5 }, () => ModelDoc.fromModel(model));
    let k = 0;
    const msCold = time(() => whole(fresh[k++]!));
    console.log(`[perf] inspect outline, whole model (all pages): ${msAll.toFixed(1)} ms warm, ${msCold.toFixed(1)} ms cold; default page (300): ${msDefault.toFixed(1)} ms (medians of 5)`);
    expect(full.split('\n')).toHaveLength(doc.nodes().length); // 2000 elements + their groups
    expect(msAll).toBeLessThan(50);
    expect(msDefault).toBeLessThan(50);
    expect(msCold).toBeLessThan(50);
  });
});
