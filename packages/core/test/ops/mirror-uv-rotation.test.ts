import { describe, expect, it } from 'vitest';
import { renderModel } from '../../src/render/index.js';
import { applyTextureOps } from '../../src/texture/ops.js';
import { cube, emptyDoc, run } from './helpers.js';

/** Counts non-background pixel pairs that differ from their reflection (x: left/right, y: up/down). */
function asymmetry(axis: 'x' | 'y', rot: number): { diff: number; total: number } {
  let doc = emptyDoc('free', false, 16);
  doc = applyTextureOps(doc, [
    { op: 'create', name: 'tex', width: 16, height: 16, fill: '#ffffff' },
    { op: 'rect', texture: 'tex', x: 0, y: 0, w: 4, h: 12, color: '#ff0000', filled: true },
    { op: 'rect', texture: 'tex', x: 0, y: 12, w: 12, h: 4, color: '#0000ff', filled: true },
  ]).doc;
  const faces = { north: { uv: [0, 0, 16, 16], texture: 'tex', ...(rot ? { rotation: rot } : {}) } };
  const from: [number, number, number] = axis === 'x' ? [-12, 0, 0] : [0, -12, 0];
  const to: [number, number, number] = axis === 'x' ? [-4, 8, 1] : [8, -4, 1];
  const r = run(doc, [
    { op: 'add_cube', name: 'a_l', from, to, texture: null, faces },
    { op: 'mirror', target: 'a_l', axis, plane: 0 },
  ]);
  const img = renderModel(r.doc, { views: ['front'], grid: false, axes: false, size: 256, background_color: '#000000' }).image;
  let diff = 0;
  let total = 0;
  const at = (x: number, y: number) => (y * img.width + x) * 4;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      // each unordered pair once: first half along the mirrored screen axis
      const [mx, my] = axis === 'x' ? [img.width - 1 - x, y] : [x, img.height - 1 - y];
      if (axis === 'x' ? x >= img.width / 2 : y >= img.height / 2) continue;
      const p = at(x, y);
      const q = at(mx, my);
      const d = img.data;
      if (d[p]! + d[p + 1]! + d[p + 2]! === 0 && d[q]! + d[q + 1]! + d[q + 2]! === 0) continue;
      total++;
      if (Math.abs(d[p]! - d[q]!) + Math.abs(d[p + 1]! - d[q + 1]!) + Math.abs(d[p + 2]! - d[q + 2]!) > 30) diff++;
    }
  }
  return { diff, total };
}

describe('mirror keeps textured faces mirrored when the face UV is rotated', () => {
  for (const axis of ['x', 'y'] as const) {
    for (const rot of [0, 90, 180, 270]) {
      it(`axis ${axis}, face rotation ${rot}: the copy is the exact mirror image`, () => {
        const { diff, total } = asymmetry(axis, rot);
        expect(total).toBeGreaterThan(1000);
        expect(diff).toBe(0);
      });
    }
  }

  it('flips the other UV coordinate on 90/270 faces and keeps the rotation (Blockbench Cube.flip)', () => {
    const doc = emptyDoc('free', false, 16);
    const faces = {
      north: { uv: [1, 2, 5, 9], rotation: 90 },
      up: { uv: [1, 2, 5, 9], rotation: 270 },
      south: { uv: [1, 2, 5, 9], rotation: 180 },
    };
    const r = run(doc, [
      { op: 'add_cube', name: 'a_l', from: [-4, 0, 0], to: [-2, 2, 2], texture: null, faces },
      { op: 'mirror', target: 'a_l', axis: 'x', plane: 0 },
    ]);
    const x = cube(r.doc, 'a_r').faces;
    expect(x.north).toMatchObject({ uv: [1, 9, 5, 2], rotation: 90 });
    expect(x.up).toMatchObject({ uv: [1, 9, 5, 2], rotation: 270 });
    expect(x.south).toMatchObject({ uv: [5, 2, 1, 9], rotation: 180 });
  });
});

