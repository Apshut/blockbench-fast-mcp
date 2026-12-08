import type { BbTexture } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import { base64ToBytes, dataUrlToImage, imageToDataUrl } from './dataurl.js';
import { decodePng, readPngSize } from './png.js';
import { MAX_IMAGE_SIDE, type Image } from './image.js';

/**
 * Texture pixels one call may decode, all textures together (D-FIX-TEXTURE-BUDGET): 64 megapixels,
 * 256 MiB of RGBA, e.g. four 4096x4096 textures or sixteen 2048x2048. Each texture is already
 * capped at 4096 px per side (D-LIMITS), but up to 256 of them fit in a small file (a single-colour
 * 4096x4096 PNG is under 100 KB).
 */
export const TEXTURE_DECODE_BUDGET = 64 * 1024 * 1024;

export interface TextureImageOptions {
  /**
   * Reads an external texture file (`relative_path` / `path`) when the texture has no embedded
   * source. MUST enforce root confinement (headless: PathGuard) and return undefined when the file
   * is missing or outside the root. Omit to only use embedded data.
   */
  readExternal?: (tex: BbTexture) => Uint8Array | undefined;
  /**
   * Decode only images of at most this many pixels, read from the PNG header before inflating;
   * a larger one returns `{image: null, reason: 'budget'}`. {@link TextureDecoder} passes what is
   * left of its budget. Default: no limit beyond the per-side cap.
   */
  maxPixels?: number;
}

export type TextureImageResult =
  | { image: Image; from: 'embedded' | 'external' }
  | { image: null; reason: 'missing' | 'unsupported' | 'invalid' | 'budget'; message: string };

type Size = { width: number; height: number };

/**
 * Width and height from the PNG header of a base64 data URL, without decoding the rest: the first
 * 44 base64 characters (33 bytes) after ";base64,", whitespace skipped as the decoder skips it.
 */
function embeddedPngSize(source: string): Size | undefined {
  const at = source.indexOf(';base64,');
  if (at < 0) return undefined;
  let head = '';
  for (let i = at + 8; i < source.length && head.length < 44; i++) {
    const ch = source[i]!;
    if (!/\s/.test(ch)) head += ch;
  }
  try {
    return readPngSize(base64ToBytes(head));
  } catch {
    return undefined;
  }
}

function overBudget(tex: BbTexture, size: Size): TextureImageResult {
  return {
    image: null,
    reason: 'budget',
    message: `Texture "${tex.name}" (${size.width}x${size.height}) was not decoded: one call decodes at most ${TEXTURE_DECODE_BUDGET / (1024 * 1024)} megapixels of textures.`,
  };
}

/**
 * Checks a texture against `max` before decoding it. A size above the per-side cap is left to the
 * decoder, which throws LIMIT_EXCEEDED as it does without a budget. With a budget, a size that cannot
 * be read is refused (fail closed): the decoder reads the same header.
 */
function budgetCheck(tex: BbTexture, size: Size | undefined, max: number | undefined): TextureImageResult | undefined {
  if (max === undefined) return undefined;
  if (!size) return { image: null, reason: 'invalid', message: `Texture "${tex.name}" is not a readable PNG.` };
  if (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE || size.width * size.height <= max) return undefined;
  return overBudget(tex, size);
}

/** A decoded image larger than its header said is dropped too (the PNG checks should prevent it). */
function withinBudget(tex: BbTexture, image: Image, from: 'embedded' | 'external', max: number | undefined): TextureImageResult {
  if (max !== undefined && image.width * image.height > max) return overBudget(tex, image);
  return { image, from };
}

/**
 * Decodes a texture's pixels: the embedded `source` data URL first (Blockbench embeds PNGs as
 * `data:image/png;base64,...`), then `readExternal`. Never throws for bad texture data: returns
 * `{image: null, reason}` so renderers/lints can report "missing texture" instead of failing.
 * LIMIT_EXCEEDED (oversized image) is still thrown.
 */
export function decodeTextureImage(tex: BbTexture, opts: TextureImageOptions = {}): TextureImageResult {
  const max = opts.maxPixels;
  if (typeof tex.source === 'string' && tex.source.startsWith('data:')) {
    // Other types are refused as unsupported before any decoding (dataUrlToImage): no budget needed.
    const png = tex.source.startsWith('data:image/png;');
    const refused = png ? budgetCheck(tex, max === undefined ? undefined : embeddedPngSize(tex.source), max) : undefined;
    if (refused) return refused;
    try {
      return withinBudget(tex, dataUrlToImage(tex.source), 'embedded', max);
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'LIMIT_EXCEEDED') throw e;
      const unsupported = e instanceof BbmcpError && e.code === 'UNSUPPORTED';
      return { image: null, reason: unsupported ? 'unsupported' : 'invalid', message: (e as Error).message };
    }
  }
  const bytes = opts.readExternal?.(tex);
  if (bytes) {
    let size: Size | undefined;
    try {
      size = max === undefined ? undefined : readPngSize(bytes);
    } catch {
      size = undefined;
    }
    const refused = budgetCheck(tex, size, max);
    if (refused) return refused;
    try {
      return withinBudget(tex, decodePng(bytes), 'external', max);
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'LIMIT_EXCEEDED') throw e;
      return { image: null, reason: 'invalid', message: (e as Error).message };
    }
  }
  return { image: null, reason: 'missing', message: `Texture "${tex.name}" has no embedded image and no readable file.` };
}

/**
 * The textures one call decodes, within a pixel budget (D-FIX-TEXTURE-BUDGET). Results are kept for
 * the call and keyed by the embedded source, so a picture used by several texture records is decoded
 * once; external textures are keyed by record. All decoded pixels together stay within `budget`: a
 * texture that would pass it is not decoded (`reason: 'budget'`), and its name is in `overBudget`.
 */
export class TextureDecoder {
  private readonly results = new Map<unknown, TextureImageResult>();
  private remaining: number;
  /** Names of the textures left undecoded because the budget was spent. */
  readonly overBudget = new Set<string>();

  constructor(
    private readonly opts: TextureImageOptions = {},
    budget: number = TEXTURE_DECODE_BUDGET,
  ) {
    this.remaining = budget;
  }

  get(tex: BbTexture): TextureImageResult {
    const key = typeof tex.source === 'string' && tex.source.startsWith('data:') ? tex.source : tex;
    let result = this.results.get(key);
    if (!result) {
      result = decodeTextureImage(tex, { ...this.opts, maxPixels: this.remaining });
      if (result.image) this.remaining = Math.max(0, this.remaining - result.image.width * result.image.height);
      this.results.set(key, result);
    }
    if (!result.image && result.reason === 'budget') this.overBudget.add(tex.name);
    return result;
  }
}

/**
 * Fields to merge into a texture (via `ModelDoc.updateTexture`) to store `img` as its embedded
 * pixels, the way Blockbench saves internal textures.
 */
export function textureSourcePatch(img: Image): Partial<BbTexture> {
  return {
    width: img.width,
    height: img.height,
    source: imageToDataUrl(img),
    internal: true,
  };
}
