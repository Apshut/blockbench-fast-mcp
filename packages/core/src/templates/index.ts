/**
 * model_create templates. Owner: foundation (small, implemented here). Each template produces a
 * ModelDoc in the exact layout Blockbench 5.x writes (format_version "5.0").
 */
import { formatProjectKeys, newTextureRecord } from '../bbmodel/defaults.js';
import { BBMODEL_FORMAT_VERSION, FACE_NAMES, type BbCubeFace, type BbModel, type FaceName } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import { ModelDoc } from '../doc/model-doc.js';
import { createImage, type RGBA } from '../image/image.js';
import { imageToDataUrl } from '../image/dataurl.js';

export type TemplateName = 'java_block' | 'java_item' | 'bedrock_entity' | 'generic';

export interface TemplateOptions {
  /** Model name (project `name`). */
  name: string;
  /** Texture & UV size: a number (square) or [width, height]. Defaults per template. */
  textureSize?: number | [number, number];
  /** Create one blank embedded texture named after the model. Default true. */
  texture?: boolean;
}

/** Blockbench `model_format` id used by each template. */
export const TEMPLATE_FORMAT: Record<TemplateName, string> = {
  java_block: 'java_block',
  java_item: 'java_block', // Blockbench has one "Java Block/Item" format.
  bedrock_entity: 'bedrock',
  generic: 'free',
};

const DEFAULT_SIZE: Record<TemplateName, number> = { java_block: 16, java_item: 16, bedrock_entity: 64, generic: 32 };

/** Placeholder texture color: light gray, opaque, so untextured-looking faces stay visible in renders. */
const BLANK: RGBA = [200, 200, 200, 255];

/**
 * Builds a new model from a template:
 * - java_block: java_block format, resolution 16, one full-block cube "block" [0,0,0]→[16,16,16],
 *   every face UV [0,0,16,16] on texture 0.
 * - java_item: java_block format, one flat cube "item" [0,0,7.5]→[16,16,8.5] (north/south faces show
 *   the full texture, edges show a 1 px strip).
 * - bedrock_entity: bedrock format, box UV, resolution 64x64, one empty root bone "root" at [0,0,0].
 * - generic: free format, per-face UV, resolution 32, empty.
 * @throws BbmcpError INVALID_ARGUMENT for an invalid size.
 */
export function createFromTemplate(template: TemplateName, opts: TemplateOptions): ModelDoc {
  const [w, h] = normalizeSize(opts.textureSize ?? DEFAULT_SIZE[template]);
  const format = TEMPLATE_FORMAT[template];
  const boxUv = template === 'bedrock_entity';
  const model: BbModel = {
    meta: { format_version: BBMODEL_FORMAT_VERSION, model_format: format, box_uv: boxUv },
    name: opts.name,
    ...formatProjectKeys(format),
    resolution: { width: w, height: h },
    elements: [],
    groups: [],
    outliner: [],
    textures: [],
  } as BbModel;
  if (template === 'bedrock_entity') model.model_identifier = opts.name;
  const doc = ModelDoc.fromModel(model);

  let texIndex: number | undefined;
  if (opts.texture !== false) {
    const img = createImage(w, h, BLANK);
    doc.addTexture(newTextureRecord(opts.name, { width: w, height: h, uvWidth: w, uvHeight: h, source: imageToDataUrl(img) }));
    texIndex = 0;
  }

  const face = (uv: [number, number, number, number]): BbCubeFace =>
    texIndex === undefined ? { uv } : { uv, texture: texIndex };

  if (template === 'java_block') {
    const faces: Partial<Record<FaceName, BbCubeFace>> = {};
    for (const f of FACE_NAMES) faces[f] = face([0, 0, 16, 16]);
    doc.addCube({ name: 'block', from: [0, 0, 0], to: [16, 16, 16], origin: [8, 8, 8], faces });
  } else if (template === 'java_item') {
    const faces: Partial<Record<FaceName, BbCubeFace>> = {
      north: face([16, 0, 0, 16]),
      south: face([0, 0, 16, 16]),
      east: face([15, 0, 16, 16]),
      west: face([0, 0, 1, 16]),
      up: face([0, 0, 16, 1]),
      down: face([0, 15, 16, 16]),
    };
    doc.addCube({ name: 'item', from: [0, 0, 7.5], to: [16, 16, 8.5], origin: [8, 8, 8], faces });
  } else if (template === 'bedrock_entity') {
    doc.addGroup({ name: 'root', origin: [0, 0, 0] });
  }
  return doc;
}

function normalizeSize(s: number | [number, number]): [number, number] {
  const [w, h] = typeof s === 'number' ? [s, s] : s;
  for (const v of [w, h]) {
    if (!Number.isInteger(v) || v < 1 || v > 1024) {
      throw new BbmcpError('INVALID_ARGUMENT', `Invalid texture size ${JSON.stringify(s)}.`, { hint: 'Use an integer 1..1024, e.g. 16 or [64, 32].' });
    }
  }
  return [w, h];
}
