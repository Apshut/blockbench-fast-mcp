import { describe, expect, it } from 'vitest';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { applyOps } from '../../src/ops/index.js';
import type { ModelOpT } from '../../src/contract/model-ops.js';
import { buildLargeModel } from '../fixtures/large.js';

/** A realistic mixed 200-op batch on the large fixture: creates, label refs, id refs, repeats, UVs. */
function batch(doc: ModelDoc): ModelOpT[] {
  const ids = doc.elements().map((n) => n.id);
  const groupIds = doc.groups().map((n) => n.id);
  const ops: unknown[] = [];
  for (let k = 0; k < 40; k++) {
    ops.push({ op: 'add_cube', as: `c${k}`, name: `new_${k}`, parent: groupIds[k % groupIds.length], from: [k, 0, 0], size: [2, 3, 2], texture: 'atlas' });
    ops.push({ op: 'update', target: `$c${k}`, move: [0, 1, 0], rotate_by: [0, 0, 22.5] });
  }
  for (let k = 0; k < 60; k++) ops.push({ op: 'update', target: ids[k * 7]!, move: [0, 0.5, 0] });
  for (let k = 0; k < 20; k++) ops.push({ op: 'set_pivot', target: ids[k * 13 + 1]!, origin: 'bottom_center' });
  for (let k = 0; k < 10; k++) ops.push({ op: 'duplicate', target: ids[k * 31 + 2]!, count: 3, offset: [0, 0, 4] });
  for (let k = 0; k < 10; k++) ops.push({ op: 'assign_texture', target: ids[k * 17 + 3]!, texture: 'atlas', faces: ['north', 'south'] });
  for (let k = 0; k < 10; k++) ops.push({ op: 'rename', target: ids[k * 19 + 4]!, name: `renamed_${k}` });
  for (let k = 0; k < 5; k++) ops.push({ op: 'mirror', target: ids[k * 23 + 5]!, axis: 'x' });
  for (let k = 0; k < 5; k++) ops.push({ op: 'delete', target: ids[k * 29 + 6]! });
  expect(ops.length).toBe(200);
  return ops as ModelOpT[];
}

function timeIt(f: () => void, runs = 5): number {
  const times: number[] = [];
  for (let r = 0; r < runs; r++) {
    const t0 = performance.now();
    f();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

describe('op engine performance (2000-element fixture)', () => {
  const doc = ModelDoc.fromModel(buildLargeModel());
  const ops = batch(doc);

  it('applies a 200-op batch in < 150 ms (median of 5, lints: injected no-op since validate/ is not ready)', () => {
    applyOps(doc, ops, { lint: () => [] });
    const ms = timeIt(() => applyOps(doc, ops, { lint: () => [] }));
    console.log(`[perf] 200-op batch on 2000 elements: ${ms.toFixed(1)} ms (median)`);
    expect(ms).toBeLessThan(150);
  });

  it('runs the real lintNodes when it is implemented, else reports lints as unavailable', () => {
    let status = '';
    const ms = timeIt(() => {
      status = applyOps(doc, ops).lints;
    });
    console.log(`[perf] 200-op batch with validate:true → lints ${status}: ${ms.toFixed(1)} ms (median)`);
    expect(['ran', 'unavailable']).toContain(status);
    expect(ms).toBeLessThan(150);
  });
});
