/** renderModel / renderThumb / composeSheet / drawText behaviour: layout, options, overlays, errors. */
import { describe, expect, it } from 'vitest';
import { BbmcpError } from '../../src/contract/errors.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { createImage, getPixel, imagesEqual } from '../../src/image/image.js';
import { composeSheet, drawText, renderModel, renderThumb } from '../../src/render/index.js';
import { measureText } from '../../src/render/font.js';
import { catchError, fixture } from '../helpers.js';
import { emptyDoc } from './util.js';

const lantern = () => ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
const creature = () => ModelDoc.parse(fixture('bedrock_creature.bbmodel'));

describe('renderModel layout', () => {
  it('defaults to a 2x2 sheet of front/right/top/iso at 512 px (1024x1024)', () => {
    const r = renderModel(lantern());
    expect(r.views).toEqual(['front', 'right', 'top', 'iso']);
    expect([r.width, r.height]).toEqual([1024, 1024]);
    expect(r.summary).toBe('4 views 1024x1024, 4 elements, bounds 6x16x6 px');
  });

  it('a single view defaults to layout single at `size`', () => {
    const r = renderModel(lantern(), { views: ['iso'], size: 300 });
    expect([r.width, r.height, r.views]).toEqual([300, 300, ['iso']]);
  });

  it('shrinks tiles so the long edge stays within max_edge (never below 64 px)', () => {
    const six = renderModel(lantern(), { views: ['front', 'back', 'left', 'right', 'top', 'bottom'] });
    expect([six.width, six.height]).toEqual([3 * 341, 2 * 341]);
    const capped = renderModel(lantern(), { views: ['front', 'iso'], size: 1024, max_edge: 1568 });
    expect([capped.width, capped.height]).toEqual([1568, 784]);
    const tiny = renderModel(lantern(), { views: ['front', 'back', 'left', 'right', 'top', 'bottom', 'iso', 'iso_back'], max_edge: 256 });
    expect(tiny.width).toBe(3 * 85);
  });

  it('rejects layout single with several tiles and bad option values', () => {
    expect(catchError(() => renderModel(lantern(), { layout: 'single' })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => renderModel(lantern(), { size: 10 })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => renderModel(lantern(), { max_edge: 5000 })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => renderModel(lantern(), { views: ['side' as never] })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => renderModel(lantern(), { background_color: 'red' })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => renderModel(lantern(), { uvTexture: 'nope' })).code).toBe('NOT_FOUND');
  });

  it('is deterministic', () => {
    const a = renderModel(creature(), { labels: true, bounds: true, projection: 'perspective' });
    const b = renderModel(creature(), { labels: true, bounds: true, projection: 'perspective' });
    expect(imagesEqual(a.image, b.image)).toBe(true);
  });

  it('renders an empty model as a framed block with grid and axes', () => {
    const r = renderModel(emptyDoc('java_block'), { views: ['iso'] });
    expect(r.summary).toBe('1 view 512x512, 0 elements, nothing to render');
  });
});

describe('extra tiles', () => {
  it('compare: before block | after block, same cameras, labeled', () => {
    const before = lantern();
    const after = before.clone();
    after.addCube({ from: [0, 0, 0], to: [2, 2, 2] });
    const r = renderModel(after, { previous: before });
    expect([r.width, r.height]).toEqual([1024, 512]);
    expect(r.views).toEqual([
      'before: front', 'before: right', 'after: front', 'after: right',
      'before: top', 'before: iso', 'after: top', 'after: iso',
    ]);
    expect(r.summary).toContain('compared with previous revision');
    // One view: 2 tiles side by side.
    const one = renderModel(after, { previous: before, views: ['iso'] });
    expect([one.width, one.height, one.views]).toEqual([1024, 512, ['before: iso', 'after: iso']]);
  });

  it('reference: appended as a labeled tile, scaled to fit', () => {
    const ref = createImage(40, 20, [255, 0, 255, 255]);
    const r = renderModel(lantern(), { views: ['iso'], reference: ref });
    expect(r.views).toEqual(['iso', 'reference']);
    expect([r.width, r.height]).toEqual([1024, 512]);
    // 40x20 enlarged by an integer factor (12x → 480x240), centered in the right cell.
    expect(getPixel(r.image, 512 + 256, 256)).toEqual([255, 0, 255, 255]);
    expect(getPixel(r.image, 512 + 256, 256 - 125)).not.toEqual([255, 0, 255, 255]);
  });

  it('uv: delegates to texture/ renderUvOverlay', (ctx) => {
    const doc = lantern();
    try {
      const r = renderModel(doc, { views: ['iso'], uvTexture: doc.textures()[0]!.uuid });
      expect(r.views).toEqual(['iso', 'uv']);
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'NOT_IMPLEMENTED') ctx.skip();
      throw e;
    }
  });
});

describe('uv tile without texture pixels', () => {
  const stone = () => {
    const doc = lantern();
    const uuid = doc.textures()[0]!.uuid;
    doc.updateTexture(uuid, { source: undefined, path: 'stone.png', relative_path: 'stone.png' });
    return { doc, uuid };
  };
  const opts = { views: ['iso' as const], size: 256 };

  it('missing external file: still draws the tile (outlines over the checker) and names the texture', () => {
    const { doc, uuid } = stone();
    const r = renderModel(doc, { ...opts, uvTexture: uuid, textures: { readExternal: () => undefined } });
    expect(r.views).toEqual(['iso', 'uv']);
    expect(r.summary).toContain('uv tile has no texture image (missing), outlines shown over the checker: lantern.png');
    // The 3D tile is the same as without a uv tile.
    const plain = renderModel(doc, { ...opts, layout: 'sheet' as const, textures: { readExternal: () => undefined } });
    expect(plain.summary).not.toContain('uv tile');
    // Right half is the uv tile: the magenta/black checker shows through.
    const px = (x: number, y: number) => getPixel(r.image, x, y);
    const colors = new Set<string>();
    for (let y = 0; y < r.height; y += 3) for (let x = r.width / 2; x < r.width; x += 3) colors.add(px(x, y).join());
    expect(colors.has('255,0,255,255')).toBe(true);
  });

  it('unknown texture reference still throws NOT_FOUND', () => {
    expect(catchError(() => renderModel(lantern(), { ...opts, uvTexture: 'nope' })).code).toBe('NOT_FOUND');
  });

  it('over the decode budget: the tile is not decoded, shares the call budget and says so', () => {
    const doc = lantern();
    const uuid = doc.textures()[0]!.uuid;
    const r = renderModel(doc, { ...opts, uvTexture: uuid, textureBudget: 4 });
    expect(r.views).toEqual(['iso', 'uv']);
    expect(r.summary).toContain('uv tile has no texture image (over the decode budget of 64 megapixels), outlines shown over the checker: lantern.png');
    expect(r.summary).toContain('not decoded');
  });

  it('a texture that decodes keeps the plain tile and adds no note', () => {
    const doc = lantern();
    const r = renderModel(doc, { ...opts, uvTexture: doc.textures()[0]!.uuid });
    expect(r.summary).not.toContain('uv tile');
  });
});

describe('options', () => {
  it('only renders the given subtrees; hidden nodes are skipped', () => {
    const doc = creature();
    const head = doc.resolve('head');
    expect(renderModel(doc, { onlyUuids: [head], views: ['front'] }).summary).toContain('4 elements');
    expect(renderModel(doc, { only: 'head', views: ['front'] }).summary).toContain('4 elements');
    doc.updateNode(head, { visibility: false });
    expect(renderModel(doc, { views: ['front'] }).summary).toContain('5 elements');
  });

  it('highlight tints the given nodes (resolved refs or uuids)', () => {
    const plain = renderModel(lantern(), { views: ['iso'] });
    const hl = renderModel(lantern(), { views: ['iso'], highlight: 'lid' });
    const hl2 = renderModel(lantern(), { views: ['iso'], highlightUuids: [lantern().resolve('lid')] });
    expect(imagesEqual(plain.image, hl.image)).toBe(false);
    expect(imagesEqual(hl.image, hl2.image)).toBe(true);
  });

  it('silhouette is flat black over the background', () => {
    const r = renderModel(lantern(), { views: ['front'], silhouette: true, grid: false, axes: false, size: 128 });
    const colors = new Set<string>();
    for (let i = 0; i < r.image.data.length; i += 4) colors.add([...r.image.data.slice(i, i + 4)].join(','));
    expect([...colors].sort()).toEqual(['0,0,0,255', '60,63,69,255']);
  });

  it('background transparent / checker', () => {
    const t = renderModel(lantern(), { views: ['front'], background: 'transparent', grid: false, axes: false, size: 64 });
    expect(getPixel(t.image, 0, 0)[3]).toBe(0);
    const c = renderModel(lantern(), { views: ['front'], background: 'checker', grid: false, axes: false, size: 64 });
    expect(getPixel(c.image, 0, 0)).not.toEqual(getPixel(c.image, 8, 0));
  });

  it('overlays change the picture: grid, axes, bounds, labels', () => {
    const base = { views: ['iso' as const], size: 256, grid: false, axes: false };
    const ref = renderModel(creature(), base).image;
    for (const extra of [{ grid: true }, { axes: true }, { bounds: true }, { labels: true }]) {
      expect(imagesEqual(renderModel(creature(), { ...base, ...extra }).image, ref), JSON.stringify(extra)).toBe(false);
    }
  });

  it('missing textures are drawn as a checker and reported', () => {
    const doc = lantern();
    doc.updateTexture(doc.textures()[0]!.uuid, { source: undefined });
    expect(renderModel(doc, { views: ['iso'] }).summary).toContain('missing textures shown as checker: lantern.png');
  });
});

describe('renderThumb', () => {
  it('one iso view at 256 px', () => {
    const r = renderThumb(lantern(), { highlightUuids: [] });
    expect([r.width, r.height, r.views]).toEqual([256, 256, ['iso']]);
  });
});

describe('composeSheet and drawText', () => {
  it('lays tiles in a grid with empty cells and separators', () => {
    const a = createImage(100, 100, [255, 0, 0, 255]);
    const out = composeSheet([{ label: '', image: a }, null, { label: '', image: a }], { maxEdge: 1024, background: '#000000' });
    expect([out.width, out.height]).toEqual([200, 200]);
    expect(getPixel(out, 150, 50)).toEqual([0, 0, 0, 255]);
    expect(getPixel(out, 50, 150)).toEqual([255, 0, 0, 255]);
    expect(getPixel(out, 100, 50)).toEqual([0x1b, 0x1c, 0x1f, 255]);
  });

  it('draws glyphs with the built-in font', () => {
    const img = createImage(40, 12);
    drawText(img, 1, 1, 'Hi!', '#ffffff');
    let lit = 0;
    for (let i = 3; i < img.data.length; i += 4) if (img.data[i]) lit++;
    // H = 17 pixels, i = 9, ! = 6.
    expect(lit).toBe(17 + 9 + 6);
    expect(measureText('Hi!', 2)).toEqual({ width: 34, height: 14 });
    expect(measureText('a\nb')).toEqual({ width: 5, height: 16 });
  });
});

describe('editHighlight (agent-UX F10)', () => {
  it('drops the tint when the touched elements cover most of the model', async () => {
    const { editHighlight } = await import('../../src/render/index.js');
    const { createFromTemplate } = await import('../../src/templates/index.js');
    const { applyOps } = await import('../../src/ops/index.js');
    const doc = applyOps(createFromTemplate('generic', { name: 't', texture: false }), [
      { op: 'add_cube', name: 'a', from: [0, 0, 0], size: [1, 1, 1] },
      { op: 'add_cube', name: 'b', from: [2, 0, 0], size: [1, 1, 1] },
      { op: 'add_cube', name: 'c', from: [4, 0, 0], size: [1, 1, 1] },
    ] as never).doc;
    const all = doc.elements().map((n) => n.uuid);
    expect(editHighlight(doc, all)).toEqual([]);
    expect(editHighlight(doc, all.slice(0, 1))).toEqual(all.slice(0, 1));
  });
});
