/**
 * The texture op language (`texture_edit.ops`), a discriminated union on "op".
 * Coordinates are TEXTURE pixels (x right, y down, origin top-left), not UV px.
 * Phase 2 (not here): noise, dither, paint_face.
 */
import * as z from 'zod';
import { Color, LIMITS, Label, strict, TextureRef, zName } from './common.js';

const Side = z.number().int().min(1).max(LIMITS.maxTextureSide);
const Px = z.number().int().min(-LIMITS.maxPixelCoord).max(LIMITS.maxPixelCoord).describe('Texture pixel coordinate.');
const Len = z.number().int().min(1).max(2 * LIMITS.maxPixelCoord);
const Point = z.tuple([Px, Px]).describe('[x, y] in texture pixels.');
const TexSel = TextureRef.optional().describe('Texture to draw on. Default: the tool-level "texture", else the first texture.');

/** Optional region; omitted = the whole texture. */
const region = {
  x: Px.optional(),
  y: Px.optional(),
  w: Len.optional(),
  h: Len.optional(),
};

export const TexCreateOp = strict
  .object({
    op: z.literal('create'),
    as: Label.optional(),
    name: zName.describe('Texture name, e.g. "lantern" (".png" optional).'),
    width: Side,
    height: Side,
    fill: Color.optional().describe('Initial color. Default transparent.'),
  })
  .describe('Create a new embedded texture. Its UV space is the project resolution.');

export const TexResizeOp = strict
  .object({
    op: z.literal('resize'),
    texture: TexSel,
    width: Side,
    height: Side,
    mode: z.enum(['canvas', 'scale']).default('canvas').describe('canvas: keep pixels, crop/extend; scale: nearest-neighbor resample.'),
    anchor: z.enum(['top_left', 'center']).default('top_left'),
  })
  .describe('Change the pixel size of a texture.');

export const TexImportPngOp = strict
  .object({
    op: z.literal('import_png'),
    as: Label.optional(),
    path: z.string().min(1).describe('Headless: PNG path relative to the root ("@name/..." for another root). Desktop: absolute path inside the allowed folder.'),
    name: zName.optional().describe('Default: file name.'),
    replace: TextureRef.optional().describe('Replace the pixels of this texture instead of adding a new one.'),
  })
  .describe('Embed a PNG file as a texture.');

export const TexDeleteOp = strict
  .object({ op: z.literal('delete'), texture: TextureRef })
  .describe('Remove a texture. Faces that used it lose their texture (lint.face_without_texture tells which); other faces keep theirs.');

export const TexSetOp = strict
  .object({
    op: z.literal('set'),
    texture: TexSel,
    name: zName.optional().describe('Rename the texture (".png" optional).'),
    particle: z.boolean().optional().describe('Java: use this texture for break particles (only one texture can have it; setting it clears the others).'),
    namespace: z.string().max(64).regex(/^[a-z0-9_.-]*$/).optional().describe('Java resource namespace, e.g. "mymod" ("" or "minecraft" = vanilla).'),
    folder: z.string().max(128).regex(/^[a-z0-9_./-]*$/).optional().describe('Java folder under textures/, e.g. "block" → "<namespace>:block/<name>".'),
  })
  .describe('Change texture properties: name, particle flag, Java resource location.');

export const TexFillOp = strict
  .object({ op: z.literal('fill'), texture: TexSel, color: Color, ...region })
  .describe('Fill the texture or a region with one color (overwrites, alpha included).');

export const TexRectOp = strict
  .object({
    op: z.literal('rect'),
    texture: TexSel,
    x: Px,
    y: Px,
    w: Len,
    h: Len,
    color: Color,
    filled: z.boolean().default(true).describe('false = 1 px border only.'),
  })
  .describe('Draw a rectangle.');

export const TexLineOp = strict
  .object({ op: z.literal('line'), texture: TexSel, from: Point, to: Point, color: Color })
  .describe('Draw a 1 px line (Bresenham), endpoints included.');

export const TexOutlineOp = strict
  .object({ op: z.literal('outline'), texture: TexSel, color: Color, ...region })
  .describe('Draw a 1 px outline around the opaque pixels in the region (on transparent neighbors, 4-connected).');

export const TexPixelsOp = strict
  .object({
    op: z.literal('pixels'),
    texture: TexSel,
    x: Px.default(0).describe('Left of the first row.'),
    y: Px.default(0).describe('Top of the first row.'),
    palette: z
      .record(z.string().length(1), Color)
      .describe('One character → color, e.g. {"a":"#3b2a1a","b":"#5c4129","_":"transparent"}.'),
    rows: z
      .array(z.string())
      .min(1)
      .describe('Pixel rows, one char per pixel, top to bottom. Characters not in the palette ("." or space) leave the pixel unchanged.'),
  })
  .describe('Paint exact pixel art from palette-indexed rows. The most compact way to draw textures.');

export const TexGradientOp = strict
  .object({
    op: z.literal('gradient'),
    texture: TexSel,
    ...region,
    from: Color,
    to: Color,
    direction: z.enum(['vertical', 'horizontal', 'diagonal']).default('vertical').describe('vertical = top→bottom.'),
    steps: z.number().int().min(2).max(32).optional().describe('Quantize into this many bands (pixel-art banding). Default: smooth.'),
  })
  .describe('Fill a region with a linear gradient.');

export const TexRampOp = strict
  .object({
    op: z.literal('ramp'),
    as: Label.describe('Ramp name; later ops use "$<as>.0" (darkest) .. "$<as>.N".'),
    base: Color.describe('Mid tone.'),
    tones: z.number().int().min(3).max(5).default(4),
    hue_shift: z.number().min(0).max(60).default(15).describe('Degrees: shadows shift toward blue/purple, highlights toward yellow.'),
    contrast: z.number().min(0.1).max(1).default(0.5).describe('Lightness spread between darkest and lightest tone.'),
  })
  .describe('Generate a 3-5 tone shading ramp with hue shifting; draws nothing, returns the colors.');

export const TextureOp = z.discriminatedUnion('op', [
  TexCreateOp,
  TexResizeOp,
  TexImportPngOp,
  TexDeleteOp,
  TexSetOp,
  TexFillOp,
  TexRectOp,
  TexLineOp,
  TexOutlineOp,
  TexPixelsOp,
  TexGradientOp,
  TexRampOp,
]);

export type TextureOpT = z.infer<typeof TextureOp>;
export type TextureOpName = TextureOpT['op'];
export const TEXTURE_OP_NAMES = TextureOp.options.map((o) => o.shape.op.value) as TextureOpName[];
