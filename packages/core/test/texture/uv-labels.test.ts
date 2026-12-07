/** UV overlay label layout: labels stay readable (inside their face, never touching each other). */
import { describe, expect, it } from 'vitest';
import {
  applyTextureOps,
  captionBox,
  composeSheet,
  createFromTemplate,
  createImage,
  getPixel,
  measureText,
  renderModel,
  renderUvOverlay,
  sheetCellSize,
  type TextureOpT,
} from '../../src/index.js';
import { layoutUvLabels, type UvLabel, type UvLabelBox } from '../../src/texture/preview.js';

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A face box of w x h px at (x0, y0) (corners inclusive, like the overlay outline). */
const box = (x0: number, y0: number, w: number, h: number, element: number, name: string, face = 'north', cube = true): UvLabelBox => ({
  x0, y0, x1: x0 + w - 1, y1: y0 + h - 1, element, name, face, cube,
});
/** Pixels a label covers, its 1 px shadow included. */
const areaOf = (l: UvLabel): Box => {
  const m = measureText(l.text);
  return { x0: l.x, y0: l.y, x1: l.x + m.width, y1: l.y + m.height };
};
const overlaps = (a: Box, b: Box, gap = 0): boolean => a.x0 - gap <= b.x1 && b.x0 - gap <= a.x1 && a.y0 - gap <= b.y1 && b.y0 - gap <= a.y1;
/** Inside the outline with a 1 px gap on every side. */
const inInterior = (a: Box, b: Box): boolean => a.x0 >= b.x0 + 2 && a.y0 >= b.y0 + 2 && a.x1 <= b.x1 - 1 && a.y1 <= b.y1 - 1;

function expectReadable(boxes: UvLabelBox[], labels: UvLabel[], width: number, height: number): void {
  const areas = labels.map(areaOf);
  areas.forEach((a, i) => {
    const l = labels[i]!;
    expect(a.x0 >= 0 && a.y0 >= 0 && a.x1 < width && a.y1 < height, `${l.text} on the image`).toBe(true);
    for (let j = i + 1; j < areas.length; j++) {
      expect(overlaps(a, areas[j]!, 1), `"${l.text}" and "${labels[j]!.text}" do not touch`).toBe(false);
    }
    const own = boxes[l.box]!;
    if (l.kind === 'element' && !inInterior(a, own)) {
      // An element name placed next to its faces stays clear of every outline.
      expect(boxes.some((b) => overlaps(a, b, 1)), `${l.text} clear of the outlines`).toBe(false);
    } else {
      expect(inInterior(a, own), `${l.text} inside its face`).toBe(true);
    }
  });
}

describe('UV overlay labels', () => {
  it('writes element:face when it fits', () => {
    const boxes = [box(0, 0, 120, 30, 0, 'body')];
    const labels = layoutUvLabels(boxes, 128, 128);
    expect(labels).toEqual([{ text: 'body:north', x: 2, y: 2, box: 0, kind: 'full' }]);
  });

  it('falls back to the element name with the face name one line lower', () => {
    const boxes = [box(0, 0, 40, 30, 0, 'skull')]; // "skull:north" (65 px) does not fit; "skull" (29 px) does
    const labels = layoutUvLabels(boxes, 64, 64);
    expect(labels.map((l) => [l.text, l.kind])).toEqual([
      ['skull', 'element'],
      ['north', 'face'],
    ]);
    expectReadable(boxes, labels, 64, 64);
  });

  it('puts an initial in a narrow face and the element name next to the face', () => {
    const boxes = [box(50, 50, 10, 30, 0, 'leg')];
    const labels = layoutUvLabels(boxes, 200, 200);
    expect(labels.map((l) => [l.text, l.kind])).toEqual([
      ['leg', 'element'],
      ['N', 'initial'],
    ]);
    expect(labels[0]).toMatchObject({ x: 50, y: 50 + 30 + 2 }); // just below the face, 1 px gap
    expectReadable(boxes, labels, 200, 200);
  });

  it('labels each of a few stacked faces and never piles labels up', () => {
    const boxes = [0, 1, 2, 3].map((e) => box(0, 0, 200, 24, e, 'abcd'[e]!));
    const labels = layoutUvLabels(boxes, 256, 256);
    expect(labels.map((l) => [l.text, l.kind])).toEqual([
      ['a:north', 'full'], // top-left
      ['b:north', 'full'], // one line lower
      ['c:north', 'full'], // centered
      ['d', 'element'], // no room left inside: its name goes next to the faces
    ]);
    expectReadable(boxes, labels, 256, 256);
  });

  it('keeps a reserved area (the sheet caption) free of labels', () => {
    const boxes = [box(0, 0, 200, 60, 0, 'glass'), box(0, 60, 12, 30, 1, 'pin')];
    const reserved = { x0: 0, y0: 0, x1: 23, y1: 18 }; // "uv" caption box of a 512 px cell
    const labels = layoutUvLabels(boxes, 256, 256, [reserved]);
    expect(labels.find((l) => l.text === 'glass:north')).toBeDefined();
    for (const l of labels) expect(overlaps(areaOf(l), reserved, 1), `${l.text} clear of the caption`).toBe(false);
    expectReadable(boxes, labels, 256, 256);
  });

  it('renderUvOverlay keeps the "uv" sheet caption corner free when asked', () => {
    const base = createFromTemplate('generic', { name: 'r', texture: false, textureSize: 16 });
    const doc = applyTextureOps(base, [{ op: 'create', as: 'a', name: 'a', width: 16, height: 16 }] as unknown as TextureOpT[]).doc;
    doc.addCube({ name: 'box', from: [0, 0, 0], to: [4, 4, 4], box_uv: false, faces: { north: { uv: [0, 0, 16, 8], texture: 0 } } });
    const uuid = doc.textures()[0]!.uuid;
    const caption = captionBox('uv', 256);
    // Label shadows are the only pure black pixels (transparent texture on a grey checker).
    const blackInCaption = (reserve: boolean) => {
      const img = renderUvOverlay(doc, uuid, 256, reserve ? { reserve: caption } : {});
      let n = 0;
      for (let y = 0; y < caption.height; y++) for (let x = 0; x < caption.width; x++) if (getPixel(img, x, y).join() === '0,0,0,255') n++;
      return n;
    };
    expect(blackInCaption(false)).toBeGreaterThan(0); // the label used to sit under the caption
    expect(blackInCaption(true)).toBe(0);
  });

  it('sheetCellSize is the cell composeSheet uses', () => {
    type Tile = { label: string; image: ReturnType<typeof createImage> };
    const tile = (w: number, h: number): Tile => ({ label: 'x', image: createImage(w, h) });
    const cases: Array<{ tiles: Array<Tile | null>; maxEdge: number; columns?: number }> = [
      { tiles: [tile(380, 380), tile(384, 384), tile(100, 50)], maxEdge: 1024 },
      { tiles: [tile(512, 512), null, tile(700, 300)], maxEdge: 1024, columns: 3 },
      { tiles: [tile(64, 64)], maxEdge: 1568 },
    ];
    for (const { tiles, maxEdge, columns } of cases) {
      const opts = { maxEdge, ...(columns ? { columns } : {}) };
      const present = tiles.filter((t): t is Tile => t !== null);
      const cell = sheetCellSize(present.map((t) => Math.max(t.image.width, t.image.height)), tiles.length, opts);
      const cols = columns ?? Math.ceil(Math.sqrt(tiles.length));
      expect(composeSheet(tiles, opts).width).toBe(cols * cell);
    }
  });

  it('model_render draws the uv tile at its final cell size when a larger reference enlarges the cells', () => {
    const base = createFromTemplate('generic', { name: 'r', texture: false, textureSize: 16 });
    const doc = applyTextureOps(base, [{ op: 'create', as: 'a', name: 'a', width: 16, height: 16 }] as unknown as TextureOpT[]).doc;
    doc.addCube({ name: 'box', from: [0, 0, 0], to: [4, 4, 4], box_uv: false, faces: { north: { uv: [0, 0, 16, 8], texture: 0 } } });
    const reference = createImage(384, 384, [40, 90, 160, 255]);
    // Views at 380 px, reference 384 px: the cells grow to 384 and the caption to text scale 2.
    const r = renderModel(doc, { views: ['iso'], size: 380, uvTexture: doc.textures()[0]!.uuid, reference });
    const cell = r.image.width / 2;
    expect(cell).toBe(384);
    // The overlay fills its cell (a 380 px overlay would leave an 8 px band of sheet background).
    const [red, green, blue] = getPixel(r.image, cell + 3, 200);
    expect(red === green && green === blue && (red === 204 || red === 153), `checker at the cell's left edge, got ${red},${green},${blue}`).toBe(true);
    // No label shadow (pure black) under the caption.
    const caption = captionBox('uv', cell);
    for (let y = 0; y < caption.height; y++) {
      for (let x = cell + 1; x < cell + caption.width; x++) expect(getPixel(r.image, x, y).join()).not.toBe('0,0,0,255');
    }
  });

  it('leaves a face too small for any label with its outline only', () => {
    expect(layoutUvLabels([box(0, 0, 4, 4, 0, 'tiny')], 5, 5)).toEqual([]);
  });

  it('never shortens a mesh face key to an initial', () => {
    const labels = layoutUvLabels([box(0, 0, 10, 40, 0, 'blob', 'north', false)], 12, 42);
    expect(labels.some((l) => l.kind === 'initial')).toBe(false);
  });

  it('keeps every label readable on random layouts (overlapping faces, edges, tiny faces)', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const faces = ['north', 'east', 'south', 'west', 'up', 'down'];
    for (let round = 0; round < 40; round++) {
      const size = 64 + Math.floor(rnd() * 448);
      const boxes: UvLabelBox[] = [];
      const n = 1 + Math.floor(rnd() * 90);
      for (let i = 0; i < n; i++) {
        const w = 1 + Math.floor(rnd() * 80), h = 1 + Math.floor(rnd() * 50);
        // Some faces hang over the image edge (out-of-range UVs).
        const x0 = Math.floor(rnd() * (size + 20)) - 10, y0 = Math.floor(rnd() * (size + 20)) - 10;
        boxes.push(box(x0, y0, w, h, Math.floor(i / 6), `el_${Math.floor(i / 6)}`, faces[i % 6], rnd() > 0.2));
      }
      const labels = layoutUvLabels(boxes, size, size);
      expectReadable(boxes, labels, size, size);
      expect(labels.every((l) => l.box >= 0 && l.box < boxes.length)).toBe(true);
    }
  });

  it('labels a packed box-UV layout completely: every element named, every face labeled', () => {
    // Two 2x6x2 legs and a 2x2x2 nose in box-UV layout at 8 px per texel (the case that piled up).
    const boxes: UvLabelBox[] = [];
    const cube = (element: number, name: string, u: number, v: number, w: number, h: number, d: number) => {
      const s = 8;
      const r = (x0: number, y0: number, x1: number, y1: number, face: string) => boxes.push({ x0: x0 * s, y0: y0 * s, x1: x1 * s - 1, y1: y1 * s - 1, element, name, face, cube: true });
      r(u + d, v, u + d + w, v + d, 'up');
      r(u + d + w, v, u + d + 2 * w, v + d, 'down');
      r(u, v + d, u + d, v + d + h, 'east');
      r(u + d, v + d, u + d + w, v + d + h, 'north');
      r(u + d + w, v + d, u + 2 * d + w, v + d + h, 'west');
      r(u + 2 * d + w, v + d, u + 2 * d + 2 * w, v + d + h, 'south');
    };
    cube(0, 'leg_fl_l', 0, 0, 2, 6, 2);
    cube(1, 'leg_fl_r', 8, 0, 2, 6, 2);
    cube(2, 'nose', 16, 0, 2, 2, 2);
    const labels = layoutUvLabels(boxes, 256, 256);
    expectReadable(boxes, labels, 256, 256);
    expect(labels.filter((l) => l.kind === 'element').map((l) => l.text).sort()).toEqual(['leg_fl_l', 'leg_fl_r', 'nose']);
    const facesLabeled = new Set(labels.filter((l) => l.kind !== 'element').map((l) => l.box));
    expect(facesLabeled.size).toBe(boxes.length);
  });
});
