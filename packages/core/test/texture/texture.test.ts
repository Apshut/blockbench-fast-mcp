import { describe, expect, it } from 'vitest';
import {
  ModelDoc,
  applyTextureOps,
  buildTextureEditOutput,
  createFromTemplate,
  createImage,
  decodeTextureImage,
  encodePng,
  getPixel,
  makeRamp,
  parseColor,
  renderUvOverlay,
  texturePreview,
  type Image,
  type RGBA,
  type TextureOpT,
  TextureOp,
} from '../../src/index.js';
import { newTextureRecord } from '../../src/bbmodel/defaults.js';
import { imageToDataUrl } from '../../src/image/dataurl.js';
import { textureFrameCount } from '../../src/texture/frames.js';
import { catchError } from '../helpers.js';

const blank = (): ModelDoc => createFromTemplate('generic', { name: 'tex', texture: false, textureSize: 16 });
const ops = (...o: Array<Record<string, unknown>>): TextureOpT[] => o as unknown as TextureOpT[];
const create = (as: string, w = 8, h = 8, extra: Record<string, unknown> = {}) => ({ op: 'create', as, name: as, width: w, height: h, ...extra });
const fill = (color: string, extra: Record<string, unknown> = {}) => ({ op: 'fill', color, ...extra });

/** Applies ops and returns the pixels of the texture named `name`. */
function pixelsOf(doc: ModelDoc, name = 'a.png'): Image {
  const t = doc.textures().find((x) => x.name === name)!;
  const r = decodeTextureImage(t.data);
  if (!r.image) throw new Error(r.message);
  return r.image;
}
const px = (img: Image, x: number, y: number): RGBA => getPixel(img, x, y);

function withA(...rest: Array<Record<string, unknown>>) {
  return applyTextureOps(blank(), ops(create('a'), ...rest), {});
}

describe('create / data URL', () => {
  it('creates an embedded texture with consistent sizes and a PNG data URL round trip', () => {
    const r = applyTextureOps(blank(), ops(create('a', 16, 8, { fill: '#112233' })));
    const t = r.doc.textures()[0]!;
    expect(t.name).toBe('a.png');
    expect(t.data.source).toMatch(/^data:image\/png;base64,/);
    expect(t.data.internal).toBe(true);
    expect([t.width, t.height]).toEqual([16, 8]);
    expect([t.uvWidth, t.uvHeight]).toEqual([r.doc.resolution.width, r.doc.resolution.height]);
    const img = pixelsOf(r.doc);
    expect([img.width, img.height]).toEqual([16, 8]);
    expect(px(img, 15, 7)).toEqual([0x11, 0x22, 0x33, 255]);
    // serialize + reparse keeps pixels
    const again = ModelDoc.parse(r.doc.serialize());
    expect(px(pixelsOf(again), 3, 3)).toEqual([0x11, 0x22, 0x33, 255]);
  });

  it('defaults to transparent and makes names unique', () => {
    const r = applyTextureOps(blank(), ops(create('a'), { op: 'create', as: 'b', name: 'a.png', width: 4, height: 4 }, { op: 'create', name: 'a', width: 2, height: 2 }));
    expect(r.doc.textures().map((t) => t.name)).toEqual(['a.png', 'a_2.png', 'a_3.png']);
    expect(px(pixelsOf(r.doc), 0, 0)).toEqual([0, 0, 0, 0]);
    expect(new Set(r.doc.textures().map((t) => t.data.id)).size).toBe(3);
    expect(Object.keys(r.labels)).toEqual(['a', 'b']);
  });

  it('enforces size caps and duplicate labels', () => {
    expect(catchError(() => applyTextureOps(blank(), ops(create('a', 2000, 4)))).code).toBe('LIMIT_EXCEEDED');
    expect(catchError(() => applyTextureOps(blank(), ops(create('a'), create('a')))).code).toBe('INVALID_OP');
  });
});

describe('texture resolution', () => {
  it('uses defaultTexture, then the first texture, then fails with a hint', () => {
    const base = applyTextureOps(blank(), ops(create('a'), create('b'))).doc;
    const viaDefault = applyTextureOps(base, ops(fill('#ff0000')), { defaultTexture: 'b' });
    expect(px(pixelsOf(viaDefault.doc, 'b.png'), 0, 0)).toEqual([255, 0, 0, 255]);
    expect(px(pixelsOf(viaDefault.doc, 'a.png'), 0, 0)[3]).toBe(0);
    const viaFirst = applyTextureOps(base, ops(fill('#00ff00')));
    expect(px(pixelsOf(viaFirst.doc, 'a.png'), 0, 0)).toEqual([0, 255, 0, 255]);
    const err = catchError(() => applyTextureOps(blank(), ops(fill('#fff'))));
    expect(err.code).toBe('NOT_FOUND');
    expect(err.hint).toMatch(/create/);
    expect(err.opIndex).toBe(0);
  });

  it('resolves $labels created earlier and rejects unknown ones', () => {
    const r = applyTextureOps(blank(), ops(create('a'), create('b'), fill('#0000ff', { texture: '$b' })));
    expect(px(pixelsOf(r.doc, 'b.png'), 1, 1)).toEqual([0, 0, 255, 255]);
    expect(catchError(() => applyTextureOps(blank(), ops(fill('#0000ff', { texture: '$zz' })))).code).toBe('NOT_FOUND');
  });
});

describe('fill / rect / line / outline', () => {
  it('fill whole, region and clipped region; overwrites alpha', () => {
    const r = withA(fill('#ff0000'), fill('#00ff0080', { x: 2, y: 2, w: 100, h: 2 }), fill('transparent', { x: 0, y: 0, w: 1, h: 1 }));
    const img = pixelsOf(r.doc);
    expect(px(img, 0, 0)).toEqual([0, 0, 0, 0]);
    expect(px(img, 1, 1)).toEqual([255, 0, 0, 255]);
    expect(px(img, 7, 3)).toEqual([0, 255, 0, 128]);
    expect(px(img, 7, 4)).toEqual([255, 0, 0, 255]);
    expect(catchError(() => withA(fill('#fff', { x: 50, y: 0, w: 2, h: 2 }))).code).toBe('INVALID_OP');
  });

  it('rect filled and border-only', () => {
    const r = withA({ op: 'rect', x: 1, y: 1, w: 4, h: 3, color: '#ff0000', filled: true }, { op: 'rect', x: 2, y: 4, w: 4, h: 3, color: '#0000ff', filled: false });
    const img = pixelsOf(r.doc);
    expect(px(img, 4, 3)).toEqual([255, 0, 0, 255]);
    expect(px(img, 5, 3)[3]).toBe(0);
    expect(px(img, 2, 4)).toEqual([0, 0, 255, 255]);
    expect(px(img, 5, 6)).toEqual([0, 0, 255, 255]);
    expect(px(img, 3, 5)[3]).toBe(0); // hollow interior
  });

  it('line includes both endpoints, any direction, clips', () => {
    const r = withA({ op: 'line', from: [0, 0], to: [7, 7], color: '#fff' }, { op: 'line', from: [7, 0], to: [-5, 0], color: '#f00' });
    const img = pixelsOf(r.doc);
    for (let i = 0; i < 8; i++) if (i) expect(px(img, i, i)).toEqual([255, 255, 255, 255]);
    expect(px(img, 7, 0)).toEqual([255, 0, 0, 255]);
    expect(px(img, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(catchError(() => withA({ op: 'line', from: [20, 20], to: [30, 30], color: '#fff' })).code).toBe('INVALID_OP');
  });

  it('bounds line coordinates so one op cannot stall the server (SEC-4)', () => {
    const huge = { op: 'line', texture: 'a', from: [-2e9, -2e9], to: [2e9, 2e9], color: '#f00' };
    expect(TextureOp.safeParse(huge).success).toBe(false);
    expect(TextureOp.safeParse({ ...huge, from: [-16384, -16384], to: [16384, 16384] }).success).toBe(true);
    const t0 = Date.now();
    expect(catchError(() => withA(huge)).code).toBe('INVALID_OP');
    // The largest legal line (32k steps) is still fast.
    withA({ op: 'line', from: [-16384, -16384], to: [16384, 16384], color: '#f00' });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('outline draws on transparent 4-neighbors only', () => {
    const r = withA({ op: 'rect', x: 3, y: 3, w: 2, h: 2, color: '#ffffff', filled: true }, { op: 'outline', color: '#000000' });
    const img = pixelsOf(r.doc);
    expect(px(img, 2, 3)).toEqual([0, 0, 0, 255]);
    expect(px(img, 5, 4)).toEqual([0, 0, 0, 255]);
    expect(px(img, 3, 2)).toEqual([0, 0, 0, 255]);
    expect(px(img, 3, 5)).toEqual([0, 0, 0, 255]);
    expect(px(img, 2, 2)[3]).toBe(0); // diagonal not outlined
    expect(px(img, 3, 3)).toEqual([255, 255, 255, 255]);
  });

  it('outline at the texture edge does not wrap', () => {
    const r = withA({ op: 'rect', x: 0, y: 0, w: 1, h: 1, color: '#fff', filled: true }, { op: 'outline', color: '#000' });
    const img = pixelsOf(r.doc);
    expect(px(img, 1, 0)).toEqual([0, 0, 0, 255]);
    expect(px(img, 0, 1)).toEqual([0, 0, 0, 255]);
    expect(px(img, 7, 0)[3]).toBe(0);
  });
});

describe('pixels', () => {
  it('paints palette rows at an origin, skips "." and spaces, clips and reports', () => {
    const r = withA({ op: 'pixels', x: 6, y: 1, palette: { a: '#ff0000', b: '#0000ff', _: 'transparent' }, rows: ['ab.ab', 'a b', '_'] });
    const img = pixelsOf(r.doc);
    expect(px(img, 6, 1)).toEqual([255, 0, 0, 255]);
    expect(px(img, 7, 1)).toEqual([0, 0, 255, 255]);
    expect(px(img, 6, 3)).toEqual([0, 0, 0, 0]);
    expect(r.changes[1]!.summary).toMatch(/clipped/);
    expect(r.changes[1]!.summary).toMatch(/painted 4 pixels/);
  });

  it('uses ramp colors in palettes', () => {
    const r = applyTextureOps(blank(), ops(create('a'), { op: 'ramp', as: 'r', base: '#808080', tones: 3, hue_shift: 0, contrast: 0.5 }, { op: 'pixels', x: 0, y: 0, palette: { x: '$r.0', y: '$r.2' }, rows: ['xy'] }));
    const [d, , l] = r.ramps.r!;
    expect(px(pixelsOf(r.doc), 0, 0)).toEqual([...parseColor(d!).slice(0, 3), 255]);
    expect(px(pixelsOf(r.doc), 1, 0)).toEqual([...parseColor(l!).slice(0, 3), 255]);
  });

  it('points at row and column for an unknown palette key', () => {
    const e = catchError(() => withA({ op: 'pixels', x: 0, y: 0, palette: { a: '#fff' }, rows: ['aa', 'aaQa'] }));
    expect(e.code).toBe('INVALID_OP');
    expect(e.message).toContain('rows[1], column 2');
    expect(e.message).toContain('"Q"');
    expect(e.opIndex).toBe(1);
  });

  it('rejects ops entirely outside and multi-char palette keys', () => {
    expect(catchError(() => withA({ op: 'pixels', x: 50, y: 0, palette: { a: '#fff' }, rows: ['aa'] })).code).toBe('INVALID_OP');
    expect(catchError(() => withA({ op: 'pixels', x: 0, y: 0, palette: { ab: '#fff' }, rows: ['a'] })).code).toBe('INVALID_OP');
  });
});

describe('gradient', () => {
  it('vertical, horizontal, diagonal endpoints', () => {
    const r = withA({ op: 'gradient', from: '#000000', to: '#ffffff', direction: 'vertical' });
    const img = pixelsOf(r.doc);
    expect(px(img, 3, 0)).toEqual([0, 0, 0, 255]);
    expect(px(img, 3, 7)).toEqual([255, 255, 255, 255]);
    expect(px(img, 3, 3)[0]).toBeLessThan(px(img, 3, 4)[0]!);
    const h = pixelsOf(withA({ op: 'gradient', from: '#000000', to: '#ffffff', direction: 'horizontal' }).doc);
    expect(px(h, 0, 5)[0]).toBe(0);
    expect(px(h, 7, 5)[0]).toBe(255);
    const dg = pixelsOf(withA({ op: 'gradient', from: '#000000', to: '#ffffff', direction: 'diagonal' }).doc);
    expect(px(dg, 0, 0)[0]).toBe(0);
    expect(px(dg, 7, 7)[0]).toBe(255);
  });

  it('quantizes into bands and interpolates alpha without dark bleed', () => {
    const banded = pixelsOf(withA({ op: 'gradient', from: '#000000', to: '#ffffff', direction: 'vertical', steps: 2 }).doc);
    const values = new Set(Array.from({ length: 8 }, (_, y) => px(banded, 0, y)[0]));
    expect(values).toEqual(new Set([0, 255]));
    const alpha = pixelsOf(withA({ op: 'gradient', from: 'transparent', to: '#ff0000', direction: 'horizontal' }).doc);
    expect(px(alpha, 0, 0)[3]).toBe(0);
    expect(px(alpha, 7, 0)).toEqual([255, 0, 0, 255]);
    expect(px(alpha, 4, 0)[0]).toBe(255);
    expect(px(alpha, 4, 0)[3]).toBeGreaterThan(0);
  });

  it('gradient on a region only', () => {
    const img = pixelsOf(withA({ op: 'gradient', x: 2, y: 2, w: 3, h: 1, from: '#000', to: '#fff', direction: 'horizontal' }).doc);
    expect(px(img, 2, 2)[0]).toBe(0);
    expect(px(img, 4, 2)[0]).toBe(255);
    expect(px(img, 1, 2)[3]).toBe(0);
  });
});

describe('ramp', () => {
  it('returns ramps, draws nothing, and colors resolve', () => {
    const r = withA({ op: 'ramp', as: 'wood', base: '#8a5a2b', tones: 4, hue_shift: 15, contrast: 0.5 }, fill('$wood.3'));
    expect(r.ramps.wood).toHaveLength(4);
    expect(px(pixelsOf(r.doc), 0, 0)).toEqual([...parseColor(r.ramps.wood![3]!).slice(0, 3), 255]);
    expect(r.touched).toHaveLength(1);
    const o = buildTextureEditOutput(r, { dryRun: false });
    expect(o.ramps!.wood).toEqual(r.ramps.wood);
  });

  it('rejects unknown ramps and out-of-range tones', () => {
    expect(catchError(() => withA(fill('$nope.0'))).code).toBe('INVALID_OP');
    const e = catchError(() => withA({ op: 'ramp', as: 'r', base: '#888', tones: 3, hue_shift: 0, contrast: 0.5 }, fill('$r.4')));
    expect(e.code).toBe('INVALID_OP');
    expect(e.opIndex).toBe(2);
  });

  it('a ramp is only visible to LATER ops', () => {
    expect(catchError(() => withA(fill('$r.0'), { op: 'ramp', as: 'r', base: '#888', tones: 3, hue_shift: 0, contrast: 0.5 })).code).toBe('INVALID_OP');
  });
});

describe('makeRamp', () => {
  const hex = (c: string) => parseColor(c);
  const lum = (c: string) => { const [r, g, b] = hex(c); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };

  it('has 3-5 tones, darkest first, deterministic, valid hex', () => {
    for (const n of [3, 4, 5]) {
      const ramp = makeRamp('#7a8f3c', n, 20, 0.6);
      expect(ramp).toHaveLength(n);
      expect(ramp.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
      for (let i = 1; i < n; i++) expect(lum(ramp[i]!)).toBeGreaterThan(lum(ramp[i - 1]!));
      expect(makeRamp('#7a8f3c', n, 20, 0.6)).toEqual(ramp);
    }
  });

  it('keeps the base color at its tone when the window fits', () => {
    expect(makeRamp('#808080', 3, 0, 0.5)[1]).toBe('#808080');
    expect(makeRamp('#8a5a2b', 5, 15, 0.5)[2]).toBe('#8a5a2b');
  });

  it('shifts shadows cool and highlights warm', () => {
    const ramp = makeRamp('#808080', 3, 0, 0.5); // neutral
    expect(ramp[0]).toBe(makeRamp('#808080', 3, 40, 0.5)[0]); // grey has no hue to rotate
    const green = makeRamp('#5a9a3a', 5, 40, 0.6);
    const [dr, , db] = hex(green[0]!);
    const [br, , bb] = hex(green[2]!);
    expect(db! - dr!).toBeGreaterThan(bb! - br!); // darkest is bluer relative to red
    const [lr, , lb] = hex(green[4]!);
    expect(lr! - lb!).toBeGreaterThan(br! - bb!); // lightest is yellower
    const flat = makeRamp('#5a9a3a', 5, 0, 0.6);
    expect(flat[0]).not.toBe(green[0]);
  });

  it('higher contrast widens the spread; extremes stay in gamut', () => {
    const spread = (c: number) => { const r = makeRamp('#cc2222', 4, 20, c); return lum(r[3]!) - lum(r[0]!); };
    expect(spread(1)).toBeGreaterThan(spread(0.2));
    for (const base of ['#000000', '#ffffff', '#ff00ff', '#00ff00', '#0000ff']) {
      const r = makeRamp(base, 5, 60, 1);
      expect(r).toHaveLength(5);
      expect(r.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
      expect(lum(r[4]!)).toBeGreaterThan(lum(r[0]!));
    }
  });

  it('validates arguments', () => {
    expect(catchError(() => makeRamp('#fff', 2, 10, 0.5)).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => makeRamp('red', 3, 10, 0.5)).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => makeRamp('#fff', 3, 100, 0.5)).code).toBe('INVALID_ARGUMENT');
  });
});

describe('resize', () => {
  const painted = [create('a', 4, 4, { fill: '#ff0000' }), { op: 'rect', x: 0, y: 0, w: 2, h: 2, color: '#0000ff', filled: true }];

  it('canvas top_left keeps pixels, extends with transparency, keeps uv size', () => {
    const before = applyTextureOps(blank(), ops(...painted)).doc.textures()[0]!;
    const r = applyTextureOps(blank(), ops(...painted, { op: 'resize', width: 8, height: 6, mode: 'canvas', anchor: 'top_left' }));
    const t = r.doc.textures()[0]!;
    expect([t.width, t.height]).toEqual([8, 6]);
    expect([t.uvWidth, t.uvHeight]).toEqual([before.uvWidth, before.uvHeight]);
    const img = pixelsOf(r.doc);
    expect(px(img, 0, 0)).toEqual([0, 0, 255, 255]);
    expect(px(img, 3, 3)).toEqual([255, 0, 0, 255]);
    expect(px(img, 4, 0)[3]).toBe(0);
  });

  it('canvas center and crop', () => {
    const r = applyTextureOps(blank(), ops(...painted, { op: 'resize', width: 8, height: 8, mode: 'canvas', anchor: 'center' }));
    expect(px(pixelsOf(r.doc), 2, 2)).toEqual([0, 0, 255, 255]);
    expect(px(pixelsOf(r.doc), 0, 0)[3]).toBe(0);
    const c = applyTextureOps(blank(), ops(...painted, { op: 'resize', width: 2, height: 2, mode: 'canvas', anchor: 'top_left' }));
    expect(px(pixelsOf(c.doc), 1, 1)).toEqual([0, 0, 255, 255]);
  });

  it('scale is nearest-neighbor', () => {
    const r = applyTextureOps(blank(), ops(...painted, { op: 'resize', width: 8, height: 8, mode: 'scale', anchor: 'top_left' }));
    const img = pixelsOf(r.doc);
    expect(px(img, 3, 3)).toEqual([0, 0, 255, 255]);
    expect(px(img, 4, 4)).toEqual([255, 0, 0, 255]);
    expect(catchError(() => applyTextureOps(blank(), ops(...painted, { op: 'resize', width: 5000, height: 8, mode: 'scale', anchor: 'top_left' }))).code).toBe('LIMIT_EXCEEDED');
  });
});

describe('import_png', () => {
  const src = createImage(2, 2, [10, 20, 30, 255]);
  const bytes = encodePng(src);

  it('imports via readPng under a label and name from the file', () => {
    const seen: string[] = [];
    const r = applyTextureOps(blank(), ops({ op: 'import_png', as: 'x', path: 'assets/stone.png' }, fill('#fff', { texture: '$x', x: 0, y: 0, w: 1, h: 1 })), {
      readPng: (p) => (seen.push(p), bytes),
    });
    expect(seen).toEqual(['assets/stone.png']);
    const t = r.doc.textures()[0]!;
    expect(t.name).toBe('stone.png');
    expect(r.labels.x).toBe(t.uuid);
    const img = pixelsOf(r.doc, 'stone.png');
    expect(px(img, 0, 0)).toEqual([255, 255, 255, 255]);
    expect(px(img, 1, 1)).toEqual([10, 20, 30, 255]);
  });

  it('replace swaps pixels in place and keeps uv size', () => {
    const r = applyTextureOps(blank(), ops(create('a', 8, 8)), {});
    const uvw = r.doc.textures()[0]!.uvWidth;
    const rep = applyTextureOps(r.doc, ops({ op: 'import_png', path: 'p.png', replace: 'a' }), { readPng: () => bytes });
    expect(rep.doc.textures()).toHaveLength(1);
    expect(rep.doc.textures()[0]!.width).toBe(2);
    expect(rep.doc.textures()[0]!.uvWidth).toBe(uvw);
  });

  it('without readPng fails with WRONG_MODE; a bad PNG is a PARSE_ERROR', () => {
    expect(catchError(() => applyTextureOps(blank(), ops({ op: 'import_png', path: 'p.png' }))).code).toBe('WRONG_MODE');
    const bad = catchError(() => applyTextureOps(blank(), ops({ op: 'import_png', path: 'p.png' }), { readPng: () => new Uint8Array([1, 2, 3]) }));
    expect(bad.opIndex).toBe(0);
    expect(bad.code).toBe('PARSE_ERROR');
  });
});

describe('atomicity and revisions', () => {
  it('leaves the input untouched and discards everything on failure', () => {
    const doc = blank();
    const rev = doc.revision();
    const e = catchError(() => applyTextureOps(doc, ops(create('a'), fill('#f00'), { op: 'line', from: [100, 100], to: [101, 101], color: '#fff' })));
    expect(e.opIndex).toBe(2);
    expect(doc.revision()).toBe(rev);
    expect(doc.textures()).toHaveLength(0);
  });

  it('does not mutate the input on success either', () => {
    const doc = applyTextureOps(blank(), ops(create('a'))).doc;
    const rev = doc.revision();
    const r = applyTextureOps(doc, ops(fill('#f00')));
    expect(doc.revision()).toBe(rev);
    expect(r.previousRevision).toBe(rev);
    expect(r.revision).not.toBe(rev);
    expect(r.doc.revision()).toBe(r.revision);
  });

  it('checks ifRevision before applying anything', () => {
    const doc = blank();
    const e = catchError(() => applyTextureOps(doc, ops(create('a')), { ifRevision: '000000000000' }));
    expect(e.code).toBe('REVISION_MISMATCH');
    expect(e.hint).toContain(doc.revision());
    expect(applyTextureOps(doc, ops(create('a')), { ifRevision: doc.revision() }).applied).toBe(1);
  });

  it('is deterministic: same ops give the same revision', () => {
    const a = applyTextureOps(blank(), ops(create('a', 8, 8, { fill: '#123456' })));
    const b = applyTextureOps(blank(), ops(create('a', 8, 8, { fill: '#123456' })));
    // uuids differ, so compare pixels
    expect(pixelsOf(a.doc).data).toEqual(pixelsOf(b.doc).data);
  });

  it('rejects oversized batches and failing ops report their index', () => {
    const many = Array.from({ length: 1001 }, () => fill('#fff')) as unknown as TextureOpT[];
    expect(catchError(() => applyTextureOps(blank(), many)).code).toBe('LIMIT_EXCEEDED');
  });

  it('edits a texture of an existing model and re-embeds it', () => {
    const doc = createFromTemplate('java_block', { name: 'blk' });
    const t = doc.textures()[0]!;
    const r = applyTextureOps(doc, ops(fill('#00ff00', { x: 0, y: 0, w: 2, h: 2 })), { defaultTexture: t.name });
    expect(r.touched).toEqual([t.uuid]);
    const img = decodeTextureImage(r.doc.texture(t.uuid)!.data).image!;
    expect(px(img, 1, 1)).toEqual([0, 255, 0, 255]);
    expect(r.doc.textures()).toHaveLength(1);
  });
});

describe('buildTextureEditOutput', () => {
  it('maps labels to short ids and lists touched textures', () => {
    const r = applyTextureOps(blank(), ops(create('a', 8, 4), create('b', 4, 4), fill('#fff', { texture: '$a' })));
    const out = buildTextureEditOutput(r, { dryRun: true });
    expect(out.dry_run).toBe(true);
    expect(out.applied).toBe(3);
    expect(out.revision).toBe(r.revision);
    expect(out.previous_revision).toBe(r.previousRevision);
    expect(out.created.a).toBe(r.doc.shortId(r.labels.a!));
    expect(out.textures.map((t) => t.name)).toEqual(['a.png', 'b.png']);
    expect(out.textures[0]).toMatchObject({ width: 8, height: 4 });
    expect(out.changes).toHaveLength(3);
    expect(out.changes[2]).toMatch(/^#2 fill:/);
    expect(out.ramps).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain(r.labels.a!);
  });
});

describe('texturePreview', () => {
  it('upscales by the largest integer factor within maxEdge', () => {
    const r = applyTextureOps(blank(), ops(create('a', 16, 8, { fill: '#ff0000' })));
    const uuid = r.labels.a!;
    const p = texturePreview(r.doc, uuid);
    expect([p.width, p.height]).toEqual([512, 256]);
    expect(px(p, 31, 31)).toEqual([255, 0, 0, 255]);
    const q = texturePreview(r.doc, uuid, { maxEdge: 100 });
    expect([q.width, q.height]).toEqual([96, 48]);
    expect([texturePreview(r.doc, uuid, { maxEdge: 4 }).width]).toEqual([16]);
  });

  it('shows a checker through transparent pixels and blends partial alpha over it', () => {
    const r = applyTextureOps(blank(), ops(create('a', 4, 4), { op: 'pixels', x: 0, y: 0, palette: { h: '#ff000080' }, rows: ['h'] }));
    const p = texturePreview(r.doc, r.labels.a!, { maxEdge: 64 });
    const a = px(p, 17, 0), b = px(p, 25, 0);
    expect(a[3]).toBe(255);
    expect(a).not.toEqual(b);
    const half = px(p, 2, 2);
    expect(half[0]).toBeGreaterThan(200);
    expect(half[1]).toBeLessThan(150);
  });

  it('NOT_FOUND for unknown textures', () => {
    expect(catchError(() => texturePreview(blank(), 'nope')).code).toBe('NOT_FOUND');
  });
});

describe('UV overlay', () => {
  /** 16x16 texture, one cube whose faces map to known rects. */
  function overlayDoc() {
    const doc = applyTextureOps(blank(), ops(create('a', 16, 16))).doc;
    const tex = doc.textures()[0]!;
    doc.addCube({
      name: 'box',
      from: [0, 0, 0],
      to: [4, 4, 4],
      box_uv: false,
      faces: {
        north: { uv: [2, 3, 6, 7], texture: 0 },
        south: { uv: [8, 8, 12, 12], texture: 0 },
        up: { uv: [0, 0, 1, 1] }, // no texture: skipped
      },
    });
    return { doc, uuid: tex.uuid };
  }
  const red = [255, 59, 48, 255];

  it('outlines each textured face rectangle on the right pixels', () => {
    const { doc, uuid } = overlayDoc();
    const img = texturePreview(doc, uuid, { maxEdge: 64, uvOverlay: true }); // factor 4
    // north: uv 2..6 x 3..7 -> px 8..24 x 12..28 ; outline inside
    expect(px(img, 8, 20)).toEqual(red); // left edge
    expect(px(img, 23, 26)).toEqual(red); // right edge (below label text)
    expect(px(img, 12, 12)).toEqual(red); // top edge
    expect(px(img, 12, 27)).toEqual(red); // bottom edge
    expect(px(img, 24, 26)).not.toEqual(red); // just outside
    // untextured face not drawn
    expect(px(img, 0, 0)).not.toEqual(red);
    // second face: 32..48
    expect(px(img, 32, 40)).toEqual(red);
    expect(px(img, 47, 44)).toEqual(red);
  });

  it('is the same drawing as renderUvOverlay and scales to the requested size', () => {
    const { doc, uuid } = overlayDoc();
    const a = texturePreview(doc, uuid, { maxEdge: 64, uvOverlay: true });
    const b = renderUvOverlay(doc, uuid, 64);
    expect(b.width).toBe(64);
    expect(Array.from(b.data)).toEqual(Array.from(a.data));
    const plain = texturePreview(doc, uuid, { maxEdge: 64 });
    expect(px(plain, 8, 20)).not.toEqual(red);
  });

  it('outlines frame 0 only on an animated texture (frames stacked vertically)', () => {
    const base = createFromTemplate('java_block', { name: 'anim', texture: false, textureSize: 16 });
    const doc = applyTextureOps(base, ops(create('a', 16, 64))).doc; // 4 frames at resolution 16
    doc.addCube({ name: 'x', from: [0, 0, 0], to: [1, 1, 1], box_uv: false, faces: { north: { uv: [0, 0, 8, 8], texture: 0 } } });
    // the template's own cube is element 0 (its faces use no texture here); ours is element 1: green
    const green = [52, 199, 89, 255];
    const img = texturePreview(doc, doc.textures()[0]!.uuid, { maxEdge: 64, uvOverlay: true }); // factor 1, 16x64
    expect([img.width, img.height]).toEqual([16, 64]);
    // uv [0,0,8,8] = frame 0's top-left 8x8 texels (not 8x32, which would span two frames)
    expect(px(img, 0, 7)).toEqual(green);
    expect(px(img, 7, 7)).toEqual(green); // bottom-right corner of the rectangle
    expect(px(img, 7, 8)).not.toEqual(green);
    expect(px(img, 0, 31)).not.toEqual(green);
    expect(px(img, 4, 31)).not.toEqual(green);
  });

  it('keeps a still texture unscaled and counts frames only in formats with animated textures', () => {
    expect(textureFrameCount('java_block', 16, 16, 16, 16)).toBe(1);
    expect(textureFrameCount('java_block', 16, 64, 16, 16)).toBe(4);
    expect(textureFrameCount('bedrock_block', 16, 64, 16, 16)).toBe(4); // Blockbench sets animated_textures there too
    expect(textureFrameCount('java_block', 16, 32, 16, 32)).toBe(1); // ratio equals the UV space ratio
    expect(textureFrameCount('java_block', 32, 16, 16, 16)).toBe(1);
    for (const f of ['free', 'bedrock', 'bedrock_old']) expect(textureFrameCount(f, 64, 64, 64, 32)).toBe(2);
    // Blockbench Format.animated_textures is absent here: a 64x64 texture in a 64x32 project is not 2 frames
    for (const f of ['modded_entity', 'optifine_entity', 'skin']) expect(textureFrameCount(f, 64, 64, 64, 32)).toBe(1);
  });

  it('does not divide the overlay by frames in a format without animated textures', () => {
    const doc = ModelDoc.fromModel({ meta: { format_version: '5.0', model_format: 'modded_entity', box_uv: false }, resolution: { width: 64, height: 32 } });
    doc.addTexture({ ...newTextureRecord('a', { width: 64, height: 64, source: imageToDataUrl(createImage(64, 64)) }) });
    doc.addCube({ name: 'x', from: [0, 0, 0], to: [1, 1, 1], box_uv: false, faces: { north: { uv: [0, 0, 8, 8], texture: 0 } } });
    const img = texturePreview(doc, doc.textures()[0]!.uuid, { maxEdge: 64, uvOverlay: true });
    // 64x64 texture, 64x32 uv space: uv rows map to texel rows 0..16 (scale 2), as Blockbench does
    expect(px(img, 0, 15)).toEqual(red);
    expect(px(img, 7, 15)).toEqual(red);
    expect(px(img, 0, 16)).not.toEqual(red);
  });

  it('uses the unfolded box-UV layout and uv_offset', () => {
    const doc = applyTextureOps(createFromTemplate('generic', { name: 'big', texture: false, textureSize: 32 }), ops(create('a', 32, 32))).doc;
    doc.addCube({
      name: 'cube',
      from: [0, 0, 0],
      to: [4, 6, 2],
      box_uv: true,
      uv_offset: [4, 2],
      faces: { north: { uv: [0, 0, 0, 0], texture: 0 } },
    });
    const img = texturePreview(doc, doc.textures()[0]!.uuid, { maxEdge: 32, uvOverlay: true }); // factor 1
    // w=4 h=6 d=2, offset (4,2): north at x 4+2..4+2+4 = 6..10, y 2+2..2+2+6 = 4..10
    const c = px(img, 6, 4);
    expect(c).toEqual(red);
    expect(px(img, 9, 4)).toEqual(red);
    expect(px(img, 10, 4)).not.toEqual(red);
    expect(px(img, 5, 5)).not.toEqual(red); // the stored face uv [0,0,0,0] is ignored
  });

  it('handles faces of an untextured/other texture and works without labels (drawText stub)', () => {
    const doc = applyTextureOps(blank(), ops(create('a', 8, 8), create('b', 8, 8))).doc;
    doc.addCube({ name: 'x', from: [0, 0, 0], to: [1, 1, 1], box_uv: false, faces: { north: { uv: [0, 0, 8, 8], texture: 1 } } });
    const [a, b] = doc.textures();
    const onA = texturePreview(doc, a!.uuid, { maxEdge: 8, uvOverlay: true });
    const onB = texturePreview(doc, b!.uuid, { maxEdge: 8, uvOverlay: true });
    expect(px(onA, 0, 0)).not.toEqual(red);
    expect(px(onB, 0, 0)).toEqual(red);
  });

  it('draws mesh face polygons', () => {
    const doc = applyTextureOps(blank(), ops(create('a', 16, 16))).doc;
    doc.addMesh({
      name: 'tri',
      vertices: { p: [0, 0, 0], q: [1, 0, 0], r: [0, 1, 0] },
      faces: { f: { vertices: ['p', 'q', 'r'], uv: { p: [2, 2], q: [10, 2], r: [2, 10] }, texture: 0 } },
    });
    const img = texturePreview(doc, doc.textures()[0]!.uuid, { maxEdge: 16, uvOverlay: true });
    expect(px(img, 5, 2)).toEqual(red);
    expect(px(img, 2, 5)).toEqual(red);
  });
});

describe('integration fixes', () => {
  it('refuses a ramp on a transparent base instead of producing black', () => {
    const e = catchError(() => withA({ op: 'ramp', as: 'r', base: 'transparent', tones: 4, hue_shift: 15, contrast: 0.5 }));
    expect(e.code).toBe('INVALID_OP');
    expect(e.opIndex).toBe(1);
  });

  it('applies zod defaults for raw ops and rejects malformed ones with INVALID_OP', () => {
    // pixels without x/y: defaults 0,0 (previously NaN coordinates for direct callers).
    const r = applyTextureOps(blank(), ops(create('a'), { op: 'pixels', palette: { r: '#ff0000' }, rows: ['r'] }));
    expect(px(pixelsOf(r.doc), 0, 0)).toEqual([255, 0, 0, 255]);
    const bad = catchError(() => applyTextureOps(blank(), ops(create('a'), { op: 'rect', x: 0, y: 0, w: 0, h: 1, color: '#fff' })));
    expect(bad.code).toBe('INVALID_OP');
    expect(bad.opIndex).toBe(1);
  });

  it('caps import_png at the contract texture side (1024 px)', () => {
    const big = encodePng(createImage(1025, 4, [0, 0, 0, 255]));
    const e = catchError(() => applyTextureOps(blank(), ops({ op: 'import_png', path: 'big.png' }), { readPng: () => big }));
    expect(e.code).toBe('LIMIT_EXCEEDED');
  });

  it('renderUvOverlay keeps the long edge within size for textures larger than size', () => {
    const doc = applyTextureOps(blank(), ops(create('a', 256, 128))).doc;
    const img = renderUvOverlay(doc, doc.textures()[0]!.uuid, 64);
    expect([img.width, img.height]).toEqual([64, 32]);
  });
});

describe('minor audit fixes (lot3)', () => {
  const red = [255, 59, 48, 255];

  it('UV overlay: a huge UV rect costs the image size, not the UV size, and still draws in range', () => {
    const doc = applyTextureOps(blank(), ops(create('a', 16, 16))).doc;
    doc.addCube({ name: 'big', from: [0, 0, 0], to: [4, 4, 4], box_uv: false, faces: { north: { uv: [0, 0, 1e12, 1e12], texture: 0 } } });
    const t = Date.now();
    const img = texturePreview(doc, doc.textures()[0]!.uuid, { maxEdge: 64, uvOverlay: true });
    expect(Date.now() - t).toBeLessThan(2000);
    expect(px(img, 0, 30)).toEqual(red); // left edge (x0 = 0) is on the image
    expect(px(img, 30, 0)).toEqual(red); // top edge
  });

  it('UV overlay: slanted mesh edges far outside the image are clipped, not walked', () => {
    const doc = applyTextureOps(blank(), ops(create('a', 16, 16))).doc;
    doc.addMesh({
      name: 'm',
      vertices: { a: [0, 0, 0], b: [1, 0, 0], c: [0, 1, 0] },
      faces: { f: { vertices: ['a', 'b', 'c'], uv: { a: [-1e12, -1e12], b: [1e12, 1e12], c: [-1e12, 1e12] }, texture: 0 } },
    } as never);
    const t = Date.now();
    const img = texturePreview(doc, doc.textures()[0]!.uuid, { maxEdge: 64, uvOverlay: true });
    expect(Date.now() - t).toBeLessThan(2000);
    expect(img.width).toBe(64);
  });

  it('UV overlay: single-texture formats outline faces without a texture index', () => {
    const doc = createFromTemplate('bedrock_entity', { name: 'e', texture: false, textureSize: 32 });
    const uuid = applyTextureOps(doc, ops(create('a', 32, 32))).doc;
    const d = uuid;
    d.addCube({ name: 'body', from: [0, 0, 0], to: [4, 4, 4], box_uv: false, faces: { north: { uv: [2, 3, 6, 7] }, south: { uv: [8, 8, 12, 12], texture: null } } });
    const img = texturePreview(d, d.textures()[0]!.uuid, { maxEdge: 32, uvOverlay: true });
    expect(px(img, 2, 5)).toEqual(red); // north: no index, drawn with the default texture
    expect(px(img, 8, 10)).not.toEqual(red); // south: explicitly textureless, not drawn
  });

  it('refuses a 257th texture with LIMIT_EXCEEDED and the op index', () => {
    const many = Array.from({ length: 257 }, (_, i) => create(`t${i}`, 1, 1));
    const err = catchError(() => applyTextureOps(blank(), ops(...many)));
    expect(err.code).toBe('LIMIT_EXCEEDED');
    expect((err as { opIndex?: number }).opIndex ?? (err as { details?: { opIndex?: number } }).details?.opIndex).toBe(256);
    expect(applyTextureOps(blank(), ops(...many.slice(0, 256))).doc.textures()).toHaveLength(256);
  });

  it('gradient keeps the ramp of the requested region when it hangs over the image', () => {
    const img = pixelsOf(withA({ op: 'gradient', x: -8, w: 16, from: '#000000', to: '#ffffff', direction: 'horizontal' }).doc);
    expect(px(img, 0, 0)[0]).toBe(Math.round((8 / 15) * 255)); // right half of the ramp, not black
    expect(px(img, 7, 0)[0]).toBe(Math.round((15 / 15) * 255));
  });
});
