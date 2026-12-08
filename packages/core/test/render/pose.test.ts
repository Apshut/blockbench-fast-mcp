/**
 * Posed renders: model_render "animation" + "time" in the software renderer (tiles, labels,
 * shared framing, compare, errors), and model_inspect detail "animations".
 */
import { describe, expect, it } from 'vitest';
import { applyAnimationOps, animationTracksText, inspectModel, renderModel } from '../../src/index.js';
import type { AnimationOpT } from '../../src/contract/animation-ops.js';
import { BbmcpError } from '../../src/contract/errors.js';
import type { ModelDoc } from '../../src/doc/model-doc.js';
import { applyOps } from '../../src/ops/index.js';
import { createFromTemplate } from '../../src/templates/index.js';

function swinging(): ModelDoc {
  const doc = applyOps(
    createFromTemplate('bedrock_entity', { name: 'pole', texture: false }),
    [{ op: 'add_tree', parent: 'root', nodes: [{ group: 'arm', origin: [0, 16, 0], children: [{ cube: 'stick', from: [-1, 0, -1], to: [1, 16, 1] }] }] }],
    { validate: false },
  ).doc;
  const ops = [
    { op: 'create_animation', name: 'animation.pole.swing', length: 1 },
    { op: 'set_keyframes', bone: 'arm', rotation: [{ time: 0, value: [0, 0, 0] }, { time: 0.5, value: [0, 0, 90] }, { time: 1, value: [0, 0, 0] }] },
  ];
  return applyAnimationOps(doc, ops as AnimationOpT[]).doc;
}

const opaque = (img: { width: number; height: number; data: Uint8ClampedArray }, bg: [number, number, number]) => {
  let n = 0;
  for (let i = 0; i < img.data.length; i += 4) if (img.data[i] !== bg[0] || img.data[i + 1] !== bg[1] || img.data[i + 2] !== bg[2]) n++;
  return n;
};
const fail = (fn: () => unknown): BbmcpError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof BbmcpError) return e;
    throw e;
  }
  throw new Error('did not throw');
};

describe('renderModel with animation and time', () => {
  it('one tile per time, iso by default, labeled with the time; the pose changes the picture', () => {
    const doc = swinging();
    const r = renderModel(doc, { animation: 'swing', time: [0, 0.5], size: 128, grid: false, axes: false });
    expect(r.views).toEqual(['iso 0s', 'iso 0.5s']);
    expect(r.summary).toContain('animation "animation.pole.swing" at 0, 0.5 s');
    // Same camera for both frames: the rest frame equals an unposed render of the same framing.
    const front0 = renderModel(doc, { animation: 'swing', time: 0, views: ['front'], layout: 'single', size: 128, grid: false, axes: false, background: 'transparent' });
    const front5 = renderModel(doc, { animation: 'swing', time: 0.5, views: ['front'], layout: 'single', size: 128, grid: false, axes: false, background: 'transparent' });
    expect(front0.views).toEqual(['front 0s']);
    expect(Buffer.from(front0.image.data).equals(Buffer.from(front5.image.data))).toBe(false);
    // The swung stick (rotated 90° about Z) is wider than tall in the front view.
    const box = (img: typeof front5.image) => {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) if (img.data[(y * img.width + x) * 4 + 3]! > 0) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      return { w: x1 - x0, h: y1 - y0 };
    };
    expect(box(front0.image).h).toBeGreaterThan(box(front0.image).w * 4);
    expect(box(front5.image).w).toBeGreaterThan(box(front5.image).h * 4);
    expect(opaque(r.image, [0x3c, 0x3f, 0x45])).toBeGreaterThan(0);
  });

  it('several views and times: one row per time', () => {
    const r = renderModel(swinging(), { animation: 'swing', time: [0, 0.25, 0.5], views: ['front', 'right'], size: 64 });
    expect(r.views).toEqual(['front 0s', 'right 0s', 'front 0.25s', 'right 0.25s', 'front 0.5s', 'right 0.5s']);
    expect(r.image.width / r.image.height).toBeCloseTo(2 / 3, 1);
  });

  it('compare poses the previous revision at the same time; errors are explicit', () => {
    const doc = swinging();
    const cmp = renderModel(doc, { animation: 'swing', time: 0.5, views: ['front'], previous: doc, size: 64 });
    expect(cmp.views).toEqual(['before: front 0.5s', 'after: front 0.5s']);
    expect(fail(() => renderModel(doc, { animation: 'swing', time: [0, 1], previous: doc })).message).toContain('one time only');
    expect(fail(() => renderModel(doc, { time: 1 })).message).toContain('"time" needs "animation"');
    expect(fail(() => renderModel(doc, { animation: 'swing', time: Array(7).fill(0), views: ['front', 'back', 'left', 'right'] })).message).toContain('at most 24');
    const missing = fail(() => renderModel(doc, { animation: 'swim' }));
    expect(missing.code).toBe('NOT_FOUND');
    expect(missing.candidates).toContain('swing');
  });
});

describe('model_inspect detail "animations"', () => {
  it('lists every animation with its tracks and no outline', () => {
    const out = inspectModel(swinging(), { detail: 'animations', limit: 300 });
    expect(out.outline).toBeUndefined();
    expect(out.animations).toEqual([
      { name: 'animation.pole.swing', loop: 'loop', length: 1, keyframes: 3, bones: 1, tracks: 'arm rotation: 0 [0,0,0], 0.5 [0,0,90], 1 [0,0,0]' },
    ]);
    expect(animationTracksText(out.animations)).toBe('animation.pole.swing (loop, 1 s, 3 keyframes, 1 bones)\n  arm rotation: 0 [0,0,0], 0.5 [0,0,90], 1 [0,0,0]');
    // Other details keep the short list without tracks.
    expect(inspectModel(swinging(), { detail: 'summary', limit: 300 }).animations![0]!.tracks).toBeUndefined();
  });
});
