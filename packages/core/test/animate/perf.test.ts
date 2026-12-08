/**
 * Budgets on the 2000-element model (100 groups): an animation_edit batch keying every group
 * (100 set_keyframes ops, 5 keyframes each, lints included) < 150 ms, and 4 posed iso frames at
 * 256 px (the animation_edit preview) < 500 ms.
 */
import { describe, expect, it } from 'vitest';
import { applyAnimationOps } from '../../src/animate/index.js';
import type { AnimationOpT } from '../../src/contract/animation-ops.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { renderModel } from '../../src/render/index.js';
import { buildLargeModel } from '../fixtures/large.js';

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe('animation performance', () => {
  it('100 set_keyframes ops < 150 ms; 4 posed frames < 500 ms (2000 cubes)', () => {
    const doc = ModelDoc.fromModel(buildLargeModel());
    const ops: unknown[] = [{ op: 'create_animation', name: 'wave', length: 1 }];
    for (const g of doc.groups()) {
      ops.push({
        op: 'set_keyframes',
        bone: g.id,
        interpolation: 'catmullrom',
        rotation: [0, 0.25, 0.5, 0.75, 1].map((time, i) => ({ time, value: [i % 2 ? 10 : -10, 0, 0] })),
      });
    }
    const edit: number[] = [];
    let result = applyAnimationOps(doc, ops as AnimationOpT[]); // cold
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      result = applyAnimationOps(doc, ops as AnimationOpT[]);
      edit.push(performance.now() - t0);
    }
    expect(result.warnings).toEqual([]);
    const render: number[] = [];
    renderModel(result.doc, { animation: 'wave', time: [0, 0.25, 0.5, 0.75], views: ['iso'], size: 256, max_edge: 512 }); // cold
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const r = renderModel(result.doc, { animation: 'wave', time: [0, 0.25, 0.5, 0.75], views: ['iso'], size: 256, max_edge: 512 });
      render.push(performance.now() - t0);
      expect(r.views).toHaveLength(4);
    }
    console.log(`animation_edit 101 ops on 2000 cubes: median ${median(edit).toFixed(1)} ms; 4 posed frames: median ${median(render).toFixed(1)} ms`);
    expect(median(edit)).toBeLessThan(150);
    expect(median(render)).toBeLessThan(500);
  });
});
