/**
 * Geometry unit tests: view bases, projection, rotation order and hierarchy, culling, per-face UV
 * orientation (checked against Blockbench's `setShape` / `updateUV` conventions), box UV,
 * perspective-correct interpolation, alpha test, shading, meshes.
 */
import { describe, expect, it } from 'vitest';
import type { FaceName, Vec3 } from '../../src/bbmodel/types.js';
import { viewBasis, VIEW_NAMES } from '../../src/render/camera.js';
import { ALPHA_CUTOFF } from '../../src/render/raster.js';
import { boxUvFaces, cubeFaceVertexUVs, faceLight, MARKER_COLORS, sortQuadVertices } from '../../src/render/scene.js';
import { addTexture, emptyDoc, FACES, framePixel, paint, rasterize, sceneOf, screenOf, VIEW_OF_FACE } from './util.js';

const RED: [number, number, number, number] = [255, 0, 0, 255];
const GRAY: [number, number, number, number] = [100, 100, 100, 255];

/** 16x16 texture: top-left 4x4 texels red (the "marker"), the rest gray. */
const markerTexture = () => paint(16, 16, (x, y) => (x < 4 && y < 4 ? RED : GRAY));

/** A 16 px cube whose six faces all show the marker texture with the given uv/rotation. */
function markerCube(format: string, uv: [number, number, number, number], rotation = 0) {
  const doc = emptyDoc(format);
  const tex = addTexture(doc, 'marker', markerTexture());
  const faces = Object.fromEntries(FACES.map((f) => [f, { uv, texture: tex, rotation }]));
  doc.addCube({ from: [0, 0, 0], to: [16, 16, 16], faces });
  return doc;
}

const isRed = (c: number[]) => c[0]! > 120 && c[1]! < 40 && c[2]! < 40;

describe('cameras', () => {
  it('view bases follow Blockbench (model faces north; names are camera positions)', () => {
    const r = (v: string) => viewBasis(v as never);
    expect(r('front').right).toEqual([-1, 0, 0]);
    expect(r('front').fwd).toEqual([-0, -0, 1]);
    expect(r('back').right).toEqual([1, 0, 0]);
    expect(r('right').right.map((x) => x + 0)).toEqual([0, 0, -1]);
    expect(r('left').right.map((x) => x + 0)).toEqual([0, 0, 1]);
    expect(r('top').right.map((x) => x + 0)).toEqual([1, 0, 0]);
    expect(r('top').up.map((x) => x + 0)).toEqual([0, 0, -1]);
    expect(r('bottom').up.map((x) => x + 0)).toEqual([0, 0, 1]);
    // iso = camera at (+X, +Y, -Z): looks toward (-X, -Y, +Z), 30° down.
    const iso = r('iso');
    expect(iso.fwd[0]).toBeLessThan(0);
    expect(iso.fwd[2]).toBeGreaterThan(0);
    expect(Math.asin(-iso.fwd[1]) * (180 / Math.PI)).toBeCloseTo(30, 6);
    for (const v of VIEW_NAMES) {
      const b = r(v);
      const dot = (a: Vec3, c: Vec3) => a[0] * c[0] + a[1] * c[1] + a[2] * c[2];
      expect(dot(b.right, b.up)).toBeCloseTo(0, 9);
      expect(dot(b.right, b.fwd)).toBeCloseTo(0, 9);
      expect(dot(b.up, b.up)).toBeCloseTo(1, 9);
    }
  });

  it('ortho axis views share one scale and center the model', () => {
    const doc = emptyDoc();
    doc.addCube({ from: [0, 0, 0], to: [32, 16, 8] });
    const scene = sceneOf(doc);
    const front = rasterize(scene, 'front', 100).cam;
    const right = rasterize(scene, 'right', 100).cam;
    expect(front.scale).toBeCloseTo(right.scale, 9);
    // 32 px (largest dimension) spans 84% of the tile.
    expect(front.scale * 32).toBeCloseTo(84, 6);
    const c = screenOf(front, [16, 8, 4]);
    expect(c.x).toBeCloseTo(50, 6);
    expect(c.y).toBeCloseTo(50, 6);
    // Front view: +X is on screen LEFT (camera at -Z looking south), +Y is up.
    expect(screenOf(front, [32, 8, 4]).x).toBeLessThan(50);
    expect(screenOf(front, [16, 16, 4]).y).toBeLessThan(50);
    // Top view: north (-Z) is up on screen.
    const top = rasterize(scene, 'top', 100).cam;
    expect(screenOf(top, [16, 8, 0]).y).toBeLessThan(screenOf(top, [16, 8, 8]).y);
  });

  it('perspective fits the projected model inside the tile, deterministically', () => {
    const doc = emptyDoc();
    doc.addCube({ from: [-8, 0, -8], to: [8, 16, 8] });
    const scene = sceneOf(doc);
    const a = rasterize(scene, 'iso', 128, 'perspective');
    const b = rasterize(scene, 'iso', 128, 'perspective');
    expect(a.frame.color).toEqual(b.frame.color);
    for (let i = 0; i < scene.points.length; i += 3) {
      const s = screenOf(a.cam, [scene.points[i]!, scene.points[i + 1]!, scene.points[i + 2]!]);
      expect(s.x).toBeGreaterThanOrEqual(128 * 0.08 - 1e-6);
      expect(s.x).toBeLessThanOrEqual(128 * 0.92 + 1e-6);
      expect(s.y).toBeGreaterThanOrEqual(128 * 0.08 - 1e-6);
      expect(s.y).toBeLessThanOrEqual(128 * 0.92 + 1e-6);
    }
  });
});

describe('face UV orientation (Blockbench conventions)', () => {
  // Seen from its own camera, every face shows texel (u1, v1) at its screen top-left:
  // north/south/east/west: top-left = setShape v0; up: north-west corner; down: south-west corner.
  const corners = { tl: [14, 14], tr: [50, 14], bl: [14, 50], br: [50, 50] } as const;
  const cases: Array<[string, [number, number, number, number], number, keyof typeof corners]> = [
    ['plain', [0, 0, 16, 16], 0, 'tl'],
    ['rotation 90 (clockwise)', [0, 0, 16, 16], 90, 'tr'],
    ['rotation 180', [0, 0, 16, 16], 180, 'br'],
    ['rotation 270', [0, 0, 16, 16], 270, 'bl'],
    ['mirrored u (u2 < u1)', [16, 0, 0, 16], 0, 'tr'],
    ['mirrored v (v2 < v1)', [0, 16, 16, 0], 0, 'bl'],
  ];
  for (const [name, uv, rotation, where] of cases) {
    it(`${name}: marker at ${where} on every face`, () => {
      const scene = sceneOf(markerCube('free', uv, rotation));
      for (const face of FACES) {
        const { frame } = rasterize(scene, VIEW_OF_FACE[face], 64);
        for (const [k, [x, y]] of Object.entries(corners)) {
          expect(isRed(framePixel(frame, x, y)), `${face} ${k}`).toBe(k === where);
        }
      }
    });
  }

  it('cubeFaceVertexUVs matches Blockbench updateUV order and rotation loop', () => {
    expect(cubeFaceVertexUVs([1, 2, 3, 4])).toEqual([[1, 2], [3, 2], [1, 4], [3, 4]]);
    expect(cubeFaceVertexUVs([1, 2, 3, 4], 90)).toEqual([[1, 4], [1, 2], [3, 4], [3, 2]]);
    expect(cubeFaceVertexUVs([1, 2, 3, 4], 180)).toEqual([[3, 4], [1, 4], [3, 2], [1, 2]]);
  });
});

describe('transforms', () => {
  /** Cube whose north face is red and other faces gray. */
  function northRed(rotation?: Vec3, groupRotation?: Vec3) {
    const doc = emptyDoc();
    const red = addTexture(doc, 'red', paint(16, 16, () => RED));
    const gray = addTexture(doc, 'gray', paint(16, 16, () => GRAY));
    const faces = Object.fromEntries(FACES.map((f) => [f, { uv: [0, 0, 16, 16], texture: f === 'north' ? red : gray }]));
    const parent = groupRotation ? doc.addGroup({ name: 'g', origin: [8, 8, 8], rotation: groupRotation }) : null;
    doc.addCube({ from: [0, 0, 0], to: [16, 16, 16], origin: [8, 8, 8], rotation, faces }, { parent });
    return sceneOf(doc);
  }
  const seesRed = (scene: ReturnType<typeof northRed>, view: Parameters<typeof rasterize>[1]) =>
    isRed(framePixel(rasterize(scene, view, 32).frame, 16, 16));

  it('element rotation turns faces around the origin', () => {
    expect(seesRed(northRed(), 'front')).toBe(true);
    // +90° about Y (counter-clockwise seen from +Y): north (-Z) turns to west (-X).
    const s = northRed([0, 90, 0]);
    expect(seesRed(s, 'front')).toBe(false);
    expect(seesRed(s, 'left')).toBe(true);
  });

  it('Euler order is ZYX (X applied first), like Blockbench', () => {
    // X +90 sends north (-Z) to up (+Y); the following Y rotation keeps it up.
    // (With XYZ order, Y would act first and the face would end up west.)
    const s = northRed([90, 90, 0]);
    expect(seesRed(s, 'top')).toBe(true);
    expect(seesRed(s, 'left')).toBe(false);
  });

  it('group rotations apply through the hierarchy', () => {
    const s = northRed([0, 90, 0], [0, -90, 0]);
    expect(seesRed(s, 'front')).toBe(true);
    const nested = northRed(undefined, [0, 180, 0]);
    expect(seesRed(nested, 'back')).toBe(true);
  });

  it('inflate grows and stretch scales the rendered box', () => {
    const doc = emptyDoc();
    doc.addCube({ from: [0, 0, 0], to: [4, 4, 4], inflate: 1, stretch: [2, 1, 1] });
    const b = sceneOf(doc).bounds!;
    expect(b.min).toEqual([-4, -1, -1]);
    expect(b.max).toEqual([8, 5, 5]);
  });

  it('Java rescale enlarges a rotated element like Blockbench', () => {
    const doc = emptyDoc('java_block');
    doc.addCube({ from: [0, 0, 0], to: [16, 16, 16], origin: [8, 8, 8], rotation: [0, 0, 45], rescale: true });
    const b = sceneOf(doc).bounds!;
    // Rescale 1/cos(45°) on X and Y (half size 8·√2), then 45° about Z: x reaches 8 + 8·√2·√2.
    expect(b.max[0]).toBeCloseTo(8 + 16, 6);
    expect(b.max[2]).toBeCloseTo(16, 6);
  });
});

describe('culling, shading, alpha', () => {
  function singleFace(format: string, face: FaceName, texExtra: Record<string, unknown> = {}) {
    const doc = emptyDoc(format);
    const tex = addTexture(doc, 'red', paint(16, 16, () => RED), texExtra);
    const faces = Object.fromEntries(FACES.map((f) => [f, { uv: [0, 0, 16, 16], texture: f === face ? tex : null }]));
    doc.addCube({ from: [0, 0, 0], to: [16, 16, 16], faces });
    return sceneOf(doc);
  }

  it('faces with texture null are not drawn', () => {
    const { frame } = rasterize(singleFace('free', 'south'), 'top', 32);
    expect(framePixel(frame, 16, 16)[3]).toBe(0);
  });

  it('Java block format culls back faces; other formats draw both sides', () => {
    // From the front camera, the south face is seen from behind (through the null north face).
    expect(framePixel(rasterize(singleFace('java_block', 'south'), 'front', 32).frame, 16, 16)[3]).toBe(0);
    expect(isRed(framePixel(rasterize(singleFace('free', 'south'), 'front', 32).frame, 16, 16))).toBe(true);
    // Texture render_sides overrides the format.
    expect(isRed(framePixel(rasterize(singleFace('java_block', 'south', { render_sides: 'double' }), 'front', 32).frame, 16, 16))).toBe(true);
    expect(framePixel(rasterize(singleFace('free', 'south', { render_sides: 'front' }), 'front', 32).frame, 16, 16)[3]).toBe(0);
  });

  it('a front face beats the back of a coplanar face (no z-fighting on planes)', () => {
    const doc = emptyDoc();
    const red = addTexture(doc, 'red', paint(16, 16, () => RED));
    const blue = addTexture(doc, 'blue', paint(16, 16, () => [0, 0, 255, 255]));
    const faces = Object.fromEntries(FACES.map((f) => [f, { uv: [0, 0, 16, 16], texture: f === 'north' ? red : f === 'south' ? blue : null }]));
    doc.addCube({ from: [0, 0, 8], to: [16, 16, 8], faces });
    const scene = sceneOf(doc);
    for (const size of [31, 32, 64]) {
      const front = rasterize(scene, 'front', size).frame;
      const back = rasterize(scene, 'back', size).frame;
      for (let y = 8; y < size - 8; y++) {
        for (let x = 8; x < size - 8; x++) {
          expect(framePixel(front, x, y)[2]).toBe(0);
          expect(framePixel(back, x, y)[0]).toBe(0);
        }
      }
    }
  });

  it('directional light matches Blockbench (up 1, north/south 0.8, east/west 0.6, down 0.5)', () => {
    expect(faceLight([0, 1, 0])).toBeCloseTo(1, 9);
    expect(faceLight([0, 0, -1])).toBeCloseTo(0.8, 9);
    expect(faceLight([1, 0, 0])).toBeCloseTo(0.6, 9);
    expect(faceLight([0, -1, 0])).toBeCloseTo(0.5, 9);
    const doc = emptyDoc();
    const tex = addTexture(doc, 'w', paint(16, 16, () => [200, 200, 200, 255]));
    const faces = Object.fromEntries(FACES.map((f) => [f, { uv: [0, 0, 16, 16], texture: tex }]));
    doc.addCube({ from: [0, 0, 0], to: [16, 16, 16], faces });
    doc.addCube({ from: [32, 0, 0], to: [48, 16, 16], faces, shade: false });
    const { frame, cam } = rasterize(sceneOf(doc), 'front', 64);
    const shaded = screenOf(cam, [8, 8, 0]), flat = screenOf(cam, [40, 8, 0]);
    expect(framePixel(frame, shaded.x, shaded.y)[0]).toBe(160);
    expect(framePixel(frame, flat.x, flat.y)[0]).toBe(200);
    const top = rasterize(sceneOf(doc), 'bottom', 64);
    const p = screenOf(top.cam, [8, 0, 8]);
    expect(framePixel(top.frame, p.x, p.y)[0]).toBe(100);
  });

  it('alpha test discards texels with alpha below 1/2', () => {
    const doc = emptyDoc();
    const tex = addTexture(doc, 'a', paint(16, 16, (x) => [255, 0, 0, x < 8 ? ALPHA_CUTOFF - 1 : ALPHA_CUTOFF]));
    const faces = Object.fromEntries(FACES.map((f) => [f, { uv: [0, 0, 16, 16], texture: f === 'north' ? tex : null }]));
    doc.addCube({ from: [0, 0, 0], to: [16, 16, 0], faces });
    const { frame, cam } = rasterize(sceneOf(doc), 'front', 64);
    const lowAlpha = screenOf(cam, [12, 8, 0]), highAlpha = screenOf(cam, [4, 8, 0]);
    expect(framePixel(frame, lowAlpha.x, lowAlpha.y)[3]).toBe(0);
    expect(isRed(framePixel(frame, highAlpha.x, highAlpha.y))).toBe(true);
  });

  it('untextured faces use the element marker color, shaded', () => {
    const doc = emptyDoc();
    doc.addCube({ from: [0, 0, 0], to: [16, 16, 16], color: 3 });
    const { frame } = rasterize(sceneOf(doc), 'top', 32);
    expect(framePixel(frame, 16, 16).slice(0, 3)).toEqual(MARKER_COLORS[3]);
  });
});

describe('perspective-correct UVs', () => {
  it('a texel boundary halfway down a long receding face lands at the world midpoint', () => {
    const doc = emptyDoc();
    const tex = addTexture(doc, 'rb', paint(16, 16, (_x, y) => (y < 8 ? RED : [0, 0, 255, 255])));
    doc.addCube({ from: [0, 0, 0], to: [8, 1, 64], faces: { up: { uv: [0, 0, 16, 16], texture: tex } } });
    const { frame, cam } = rasterize(sceneOf(doc), 'iso', 256, 'perspective');
    for (const [z, red] of [[29, true], [35, false], [20, true], [44, false]] as const) {
      const s = screenOf(cam, [4, 1, z]);
      const c = framePixel(frame, s.x, s.y);
      expect(c[red ? 0 : 2], `z=${z}`).toBe(255);
    }
  });
});

describe('box UV', () => {
  it('derives face rectangles from uv_offset and the floored size (Blockbench updateUV)', () => {
    const f = boxUvFaces({ from: [0, 0, 0], to: [2, 3.5, 4], uv_offset: [10, 20] });
    // size floored to [2, 3, 4]
    expect(f.east).toEqual([10, 24, 14, 27]);
    expect(f.north).toEqual([14, 24, 16, 27]);
    expect(f.west).toEqual([16, 24, 20, 27]);
    expect(f.south).toEqual([20, 24, 22, 27]);
    expect(f.up).toEqual([16, 24, 14, 20]);
    expect(f.down).toEqual([18, 20, 16, 24]);
    const m = boxUvFaces({ from: [0, 0, 0], to: [2, 3, 4], uv_offset: [10, 20], mirror_uv: true });
    // Mirrored: every face flips horizontally, east and west swap rectangles.
    expect(m.east).toEqual([20, 24, 16, 27]);
    expect(m.west).toEqual([14, 24, 10, 27]);
    expect(m.north).toEqual([16, 24, 14, 27]);
  });

  it('box-UV cubes render from uv_offset, not from the stored face UVs', () => {
    const doc = emptyDoc('bedrock', true);
    const tex = addTexture(doc, 't', paint(64, 64, (x, y) => (x >= 4 && x < 8 && y >= 4 && y < 8 ? RED : GRAY)));
    // 4x4x4 cube at uv_offset [0,0]: north face = [4,4,8,8]. Stored UVs deliberately wrong.
    const faces = Object.fromEntries(FACES.map((f) => [f, { uv: [40, 40, 44, 44], texture: tex }]));
    doc.addCube({ from: [0, 0, 0], to: [4, 4, 4], box_uv: true, uv_offset: [0, 0], faces });
    doc.model.resolution.width = 64;
    doc.model.resolution.height = 64;
    const { frame } = rasterize(sceneOf(doc), 'front', 32);
    expect(isRed(framePixel(frame, 16, 16))).toBe(true);
  });
});

describe('meshes', () => {
  it('sorts crossed quads into a loop (Blockbench getSortedVertices)', () => {
    const verts = { a: [0, 0, 0], b: [16, 0, 16], c: [16, 0, 0], d: [0, 0, 16] } as Record<string, Vec3>;
    const sorted = sortQuadVertices(['a', 'b', 'c', 'd'], verts);
    // A loop never puts diagonal corners next to each other.
    const diag = new Set(['a|b', 'b|a', 'c|d', 'd|c']);
    for (let i = 0; i < 4; i++) expect(diag.has(`${sorted[i]}|${sorted[(i + 1) % 4]}`)).toBe(false);
  });

  it('renders quads, n-gons and per-vertex UVs', () => {
    const doc = emptyDoc();
    const tex = addTexture(doc, 'marker', markerTexture());
    doc.addMesh({
      origin: [0, 0, 0],
      vertices: { a: [0, 0, 0], b: [16, 0, 16], c: [16, 0, 0], d: [0, 0, 16] },
      faces: { q: { vertices: ['a', 'b', 'c', 'd'], uv: { a: [0, 0], b: [16, 16], c: [16, 0], d: [0, 16] }, texture: tex } },
    });
    const { frame } = rasterize(sceneOf(doc), 'top', 64);
    let covered = 0;
    for (let y = 12; y < 52; y++) for (let x = 12; x < 52; x++) if (framePixel(frame, x, y)[3] === 255) covered++;
    expect(covered).toBe(40 * 40);
    // Vertex a (north-west, screen top-left in the top view) carries UV (0,0) = the marker.
    expect(isRed(framePixel(frame, 14, 14))).toBe(true);
    expect(isRed(framePixel(frame, 50, 50))).toBe(false);

    const ngon = emptyDoc();
    const keys = ['p0', 'p1', 'p2', 'p3', 'p4'];
    const vertices = Object.fromEntries(keys.map((k, i) => [k, [Math.cos((i * 2 * Math.PI) / 5) * 8, 0, Math.sin((i * 2 * Math.PI) / 5) * 8] as Vec3]));
    ngon.addMesh({ vertices, faces: { f: { vertices: keys, uv: {} } } });
    const s = sceneOf(ngon);
    expect(s.triangles).toHaveLength(3);
    const top = rasterize(s, 'top', 64).frame;
    expect(framePixel(top, 32, 32)[3]).toBe(255);
  });

  it('smooth shading interpolates per-vertex light', () => {
    const doc = emptyDoc();
    const vertices = { a: [0, 0, 0], b: [16, 0, 0], c: [0, 16, 0], d: [0, 0, 16] } as Record<string, Vec3>;
    const faces = {
      f1: { vertices: ['a', 'c', 'b'], uv: {} },
      f2: { vertices: ['a', 'd', 'c'], uv: {} },
      f3: { vertices: ['a', 'b', 'd'], uv: {} },
      f4: { vertices: ['b', 'c', 'd'], uv: {} },
    };
    doc.addMesh({ vertices, faces, shading: 'smooth' });
    const lights = sceneOf(doc).triangles.map((t) => t.light);
    expect(lights.some(([a, b, c]) => a !== b || b !== c)).toBe(true);
    const flat = emptyDoc();
    flat.addMesh({ vertices, faces });
    for (const t of sceneOf(flat).triangles) expect(new Set(t.light).size).toBe(1);
  });
});

describe('animated texture frames', () => {
  /** vScale (texels per UV unit, vertical) of a cube textured with a 4-frame-tall image. */
  function vScale(format: string): number {
    const doc = emptyDoc(format);
    const { width, height } = doc.resolution;
    const tex = addTexture(doc, 'anim', paint(width, height * 4, () => GRAY));
    doc.addCube({ from: [0, 0, 0], to: [4, 4, 4], faces: { north: { uv: [0, 0, 4, 4], texture: tex } } });
    return sceneOf(doc).triangles.find((t) => t.tex)!.tex!.vScale;
  }

  it('divides the vertical scale by the frame count only in formats with animated textures', () => {
    expect(vScale('java_block')).toBe(1); // 4 frames: image height / 4 / uv height
    expect(vScale('modded_entity')).toBe(4); // Blockbench Format.animated_textures absent: whole image
  });
});
