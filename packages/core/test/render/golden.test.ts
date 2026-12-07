/**
 * Golden-image tests. Each case renders a PNG and compares it with test/render/golden/<name>.png:
 * a pixel differs when any channel is off by more than PIXEL_TOLERANCE; the case fails when more
 * than MAX_DIFF_RATIO of the pixels differ. `UPDATE_GOLDEN=1 npx vitest run packages/core/test/render`
 * rewrites the goldens (look at them before committing).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { FaceName } from '../../src/bbmodel/types.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { diffRatio, fillRect, type Image, type RGBA } from '../../src/image/image.js';
import { decodePng, encodePng } from '../../src/image/png.js';
import { drawText, renderModel, renderThumb } from '../../src/render/index.js';
import { fixture } from '../helpers.js';
import { addTexture, emptyDoc, FACES, paint } from './util.js';

const GOLDEN = fileURLToPath(new URL('./golden/', import.meta.url));
const UPDATE = process.env.UPDATE_GOLDEN === '1';
const PIXEL_TOLERANCE = 2;
const MAX_DIFF_RATIO = 0.001;

function checkGolden(name: string, img: Image): void {
  const file = GOLDEN + name + '.png';
  if (UPDATE) {
    mkdirSync(GOLDEN, { recursive: true });
    writeFileSync(file, encodePng(img));
    return;
  }
  expect(existsSync(file), `golden ${name}.png is missing: run with UPDATE_GOLDEN=1`).toBe(true);
  const golden = decodePng(readFileSync(file));
  expect([img.width, img.height]).toEqual([golden.width, golden.height]);
  expect(diffRatio(img, golden, PIXEL_TOLERANCE)).toBeLessThanOrEqual(MAX_DIFF_RATIO);
}

const parse = (f: string) => ModelDoc.parse(fixture(f));

/**
 * A 16 px cube whose faces carry their initial (N, E, S, W, U, D) on a 96x16 atlas, with a
 * yellow texel in each face's top-left corner: every view shows how the face is oriented.
 */
function letterCube(): ModelDoc {
  const doc = emptyDoc('free');
  const colors: Record<FaceName, RGBA> = {
    north: [200, 60, 60, 255], east: [60, 160, 60, 255], south: [60, 90, 200, 255],
    west: [190, 120, 40, 255], up: [150, 60, 170, 255], down: [60, 160, 160, 255],
  };
  const atlas = paint(96, 16, () => [0, 0, 0, 0]);
  FACES.forEach((f, i) => {
    fillRect(atlas, i * 16, 0, 16, 16, colors[f]);
    drawText(atlas, i * 16 + 6, 5, f[0]!.toUpperCase(), '#ffffff');
    fillRect(atlas, i * 16, 0, 2, 2, [255, 230, 0, 255]);
  });
  const tex = addTexture(doc, 'letters', atlas);
  const faces = Object.fromEntries(FACES.map((f, i) => [f, { uv: [i * 16, 0, i * 16 + 16, 16], texture: tex }]));
  doc.addCube({ name: 'letters', from: [-8, 0, -8], to: [8, 16, 8], faces });
  return doc;
}

describe('golden renders', () => {
  it('letter cube: all views (face orientation)', () => {
    const r = renderModel(letterCube(), { views: ['front', 'back', 'left', 'right', 'top', 'bottom', 'iso', 'iso_back'], size: 192, max_edge: 576 });
    checkGolden('letter_cube_views', r.image);
  });

  it('lantern: default sheet at 256 px', () => {
    checkGolden('lantern_sheet', renderModel(parse('java_block_lantern.bbmodel'), { size: 256 }).image);
  });

  it('creature: perspective iso with bounds and labels', () => {
    const r = renderModel(parse('bedrock_creature.bbmodel'), { views: ['iso'], projection: 'perspective', bounds: true, labels: true, size: 384 });
    checkGolden('creature_perspective_overlays', r.image);
  });

  it('creature: thumb with the head highlighted', () => {
    const doc = parse('bedrock_creature.bbmodel');
    checkGolden('creature_thumb_highlight', renderThumb(doc, { highlightUuids: [doc.resolve('head')] }).image);
  });

  it('mesh statue: silhouette sheet', () => {
    checkGolden('mesh_silhouette', renderModel(parse('generic_mesh.bbmodel'), { silhouette: true, size: 192 }).image);
  });

  it('mesh statue: checker background, iso_back perspective', () => {
    const r = renderModel(parse('generic_mesh.bbmodel'), { views: ['iso_back'], background: 'checker', projection: 'perspective', size: 256 });
    checkGolden('mesh_iso_back_checker', r.image);
  });

  it('compare with previous revision', () => {
    const before = parse('legacy_inline_4x.bbmodel');
    const after = before.clone();
    after.addCube({ name: 'cap', from: [6, 16, 6], to: [10, 18, 10] });
    checkGolden('compare_previous', renderModel(after, { previous: before, views: ['front', 'iso'], size: 256 }).image);
  });
});
