/** Budget (brief): a 4-view sheet at 512 px per view on the 2000-element model in < 500 ms. */
import { describe, expect, it } from 'vitest';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { encodePng } from '../../src/image/png.js';
import { renderModel } from '../../src/render/index.js';
import { buildLargeModel } from '../fixtures/large.js';

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe('render performance', () => {
  it('4-view sheet at 512 px on 2000 elements < 500 ms', () => {
    const doc = ModelDoc.fromModel(buildLargeModel());
    expect(doc.counts().cubes).toBe(2000);
    const c0 = performance.now();
    renderModel(doc); // cold call (JIT warm-up), reported but not budgeted
    const cold = performance.now() - c0;
    const render: number[] = [], png: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r = renderModel(doc);
      const t1 = performance.now();
      encodePng(r.image);
      png.push(performance.now() - t1);
      render.push(t1 - t0);
      expect([r.width, r.height]).toEqual([1024, 1024]);
    }
    console.log(`render 4x512 sheet, 2000 cubes: cold ${cold.toFixed(1)} ms, warm median ${median(render).toFixed(1)} ms (runs ${render.map((t) => t.toFixed(0)).join(', ')}); PNG encode median ${median(png).toFixed(1)} ms`);
    expect(median(render)).toBeLessThan(500);
  });
});
