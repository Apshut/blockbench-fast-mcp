// D-FIX-TEXTURE-BUDGET: one call decodes a bounded number of texture pixels, and the same picture once.
import { describe, expect, it } from 'vitest';
import { createImage, decodePng, decodeTextureImage, encodePng, imageToDataUrl, ModelDoc, TEXTURE_DECODE_BUDGET, TextureDecoder, toDataUrl } from '../src/index.js';
import { catchError } from './helpers.js';
import { buildScene, TextureCache } from '../src/render/scene.js';

const png = (side: number, rgba: [number, number, number, number] = [200, 50, 50, 255]) => imageToDataUrl(createImage(side, side, rgba));

/** A free-format model with one textured cube per texture (all faces on that texture). */
function modelWith(sources: string[]): ModelDoc {
  const textures = sources.map((source, i) => ({ uuid: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, name: `t${i}.png`, width: 16, height: 16, uv_width: 16, uv_height: 16, source }));
  const face = (i: number) => ({ uv: [0, 0, 16, 16], texture: i });
  const elements = sources.map((_, i) => ({
    uuid: `00000000-0000-4000-8000-0000000002${String(i).padStart(2, '0')}`,
    name: `c${i}`,
    type: 'cube',
    from: [i * 2, 0, 0],
    to: [i * 2 + 1, 1, 1],
    faces: { north: face(i), south: face(i), east: face(i), west: face(i), up: face(i), down: face(i) },
  }));
  return ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: 'free', box_uv: false },
    name: 'budget',
    resolution: { width: 16, height: 16 },
    elements,
    outliner: elements.map((e) => e.uuid),
    textures,
  });
}

describe('texture decode budget (D-FIX-TEXTURE-BUDGET)', () => {
  it('reads the size from the PNG header and refuses an image larger than maxPixels without decoding it', () => {
    const tex = { uuid: 'x', name: 'big.png', source: png(64) };
    expect(decodeTextureImage(tex, { maxPixels: 64 * 64 }).image?.width).toBe(64);
    const r = decodeTextureImage(tex, { maxPixels: 64 * 64 - 1 });
    expect(r).toMatchObject({ image: null, reason: 'budget' });
    expect(r.image === null && r.message).toMatch(/big\.png" \(64x64\) was not decoded/);
    const external = decodeTextureImage({ uuid: 'y', name: 'ext.png' }, { readExternal: () => encodePng(createImage(32, 32)), maxPixels: 100 });
    expect(external).toMatchObject({ image: null, reason: 'budget' });
  });

  it('decodes a picture used by several textures once, and stops at the budget', () => {
    const decoder = new TextureDecoder({}, 2 * 32 * 32);
    const shared = png(32);
    const a = decoder.get({ uuid: 'a', name: 'a.png', source: shared });
    const b = decoder.get({ uuid: 'b', name: 'b.png', source: shared });
    expect(b.image).toBe(a.image); // same source: no second decode, no second spend
    expect(decoder.get({ uuid: 'c', name: 'c.png', source: png(32, [1, 2, 3, 255]) }).image).not.toBeNull();
    const d = decoder.get({ uuid: 'd', name: 'd.png', source: png(32, [4, 5, 6, 255]) });
    expect(d).toMatchObject({ image: null, reason: 'budget' });
    expect([...decoder.overBudget]).toEqual(['d.png']);
    expect(TEXTURE_DECODE_BUDGET).toBe(64 * 1024 * 1024);
  });

  it('reads the size through whitespace in the base64, and refuses a size it cannot read', () => {
    const [head, body] = png(64).split(';base64,') as [string, string];
    const spaced = `${head};base64,${' '.repeat(40)}${body.replace(/(.{4})/g, '$1 ')}`;
    expect(decodeTextureImage({ uuid: 'w', name: 'w.png', source: spaced }, { maxPixels: 100 })).toMatchObject({ image: null, reason: 'budget' });
    expect(decodeTextureImage({ uuid: 'w', name: 'w.png', source: spaced }, { maxPixels: 64 * 64 }).image?.width).toBe(64);
    expect(decodeTextureImage({ uuid: 'z', name: 'z.png', source: 'data:image/png;base64,AAAA' }, { maxPixels: 100 })).toMatchObject({ image: null, reason: 'invalid' });
    // Another type is refused as unsupported before any decoding, with or without a budget.
    expect(decodeTextureImage({ uuid: 'j', name: 'j.jpg', source: 'data:image/jpeg;base64,AAAA' }, { maxPixels: 100 })).toMatchObject({ image: null, reason: 'unsupported' });
  });

  it('refuses a PNG with a second IHDR, which would size the image past every header check', () => {
    const one = encodePng(createImage(1, 1));
    const ihdr = one.slice(8, 8 + 25); // length, "IHDR", 13 bytes of data, CRC
    new DataView(ihdr.buffer, ihdr.byteOffset).setUint32(8, 4096); // width of the second IHDR
    new DataView(ihdr.buffer, ihdr.byteOffset).setUint32(12, 4096);
    const twice = new Uint8Array([...one.slice(0, 33), ...ihdr, ...one.slice(33)]);
    expect(catchError(() => decodePng(twice))).toMatchObject({ code: 'PARSE_ERROR', message: expect.stringMatching(/more than one IHDR/) });
    const r = decodeTextureImage({ uuid: 'i', name: 'i.png', source: toDataUrl(twice) }, { maxPixels: 100 });
    expect(r).toMatchObject({ image: null, reason: 'invalid' });
  });

  it('still throws LIMIT_EXCEEDED for a texture over 4096 px per side, budget or not', () => {
    const bytes = encodePng(createImage(1, 1));
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(16, 4097); // IHDR width
    const wide = { uuid: 'l', name: 'wide.png', source: toDataUrl(bytes) };
    expect(catchError(() => decodeTextureImage(wide, { maxPixels: 10 })).code).toBe('LIMIT_EXCEEDED');
    expect(catchError(() => decodeTextureImage(wide)).code).toBe('LIMIT_EXCEEDED');
  });

  it('tells a missing texture from one past the budget even when both have the same name', () => {
    const doc = modelWith([png(16), 'data:image/png;base64,AAAA', png(16, [0, 0, 255, 255])]);
    for (const t of doc.model.textures) t.name = 'texture.png';
    const scene = buildScene(doc, { only: null, highlight: new Set(), cache: new TextureCache({}, 16 * 16) });
    expect(scene.missingTextures).toEqual(['texture.png']);
    expect(scene.overBudgetTextures).toEqual(['texture.png']);
  });

  it('draws the textures past the budget as the checker and names them apart from missing ones', () => {
    const doc = modelWith([png(16), png(16, [0, 0, 255, 255]), png(16, [0, 255, 0, 255])]);
    const cache = new TextureCache({}, 2 * 16 * 16);
    const scene = buildScene(doc, { only: null, highlight: new Set(), cache });
    expect(scene.overBudgetTextures).toEqual(['t2.png']);
    expect(scene.missingTextures).toEqual([]);
    expect(scene.triangles.length).toBe(36); // every cube is still drawn
  });
});
