/** Shared builders for render tests: tiny synthetic models and textures. */
import { newTextureRecord } from '../../src/bbmodel/defaults.js';
import type { FaceName } from '../../src/bbmodel/types.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { imageToDataUrl } from '../../src/image/dataurl.js';
import { createImage, getPixel, type Image, type RGBA } from '../../src/image/image.js';
import { makeCamera, project, projected, type Projection, type ViewName } from '../../src/render/camera.js';
import { createFrame, drawScene, type Frame } from '../../src/render/raster.js';
import { buildScene, type Scene } from '../../src/render/scene.js';

export const FACES: readonly FaceName[] = ['north', 'east', 'south', 'west', 'up', 'down'];

/** The camera that sees each face head-on. */
export const VIEW_OF_FACE: Readonly<Record<FaceName, ViewName>> = {
  north: 'front',
  south: 'back',
  east: 'right',
  west: 'left',
  up: 'top',
  down: 'bottom',
};

export function emptyDoc(format = 'free', boxUv = false): ModelDoc {
  return ModelDoc.fromModel({ meta: { format_version: '5.0', model_format: format, box_uv: boxUv } });
}

/** Image from a per-pixel painter. */
export function paint(w: number, h: number, painter: (x: number, y: number) => RGBA): Image {
  const img = createImage(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = painter(x, y);
      const i = (y * w + x) * 4;
      img.data.set(c, i);
    }
  }
  return img;
}

/** Adds an embedded texture to `doc` and returns its index. */
export function addTexture(doc: ModelDoc, name: string, img: Image, extra: Record<string, unknown> = {}): number {
  const rec = { ...newTextureRecord(name, { width: img.width, height: img.height, source: imageToDataUrl(img) }), ...extra };
  const uuid = doc.addTexture(rec);
  return doc.textureIndex(uuid);
}

export function sceneOf(doc: ModelDoc, highlight: string[] = []): Scene {
  return buildScene(doc, { only: null, highlight: new Set(highlight) });
}

/** Rasterizes `scene` alone (no overlays) and returns the frame and its camera. */
export function rasterize(scene: Scene, view: ViewName, size = 64, projection: Projection = 'ortho') {
  const frame: Frame = createFrame(size, size);
  const cam = makeCamera(view, projection, size, size, { bounds: scene.bounds!, points: scene.points });
  drawScene(frame, scene, cam, { silhouette: false });
  return { frame, cam };
}

/** RGBA of a frame pixel. */
export function framePixel(frame: Frame, x: number, y: number): RGBA {
  return getPixel({ width: frame.width, height: frame.height, data: frame.color }, Math.floor(x), Math.floor(y));
}

/** Screen position of a world point under `cam`. */
export function screenOf(cam: ReturnType<typeof makeCamera>, p: [number, number, number]): { x: number; y: number } {
  const out = project(cam, p[0], p[1], p[2], projected());
  return { x: out.x, y: out.y };
}
