import type { BbTexture } from '../bbmodel/types.js';
import { BbmcpError } from '../contract/errors.js';
import { dataUrlToImage, imageToDataUrl } from './dataurl.js';
import { decodePng } from './png.js';
import type { Image } from './image.js';

export interface TextureImageOptions {
  /**
   * Reads an external texture file (`relative_path` / `path`) when the texture has no embedded
   * source. MUST enforce root confinement (headless: PathGuard) and return undefined when the file
   * is missing or outside the root. Omit to only use embedded data.
   */
  readExternal?: (tex: BbTexture) => Uint8Array | undefined;
}

export type TextureImageResult =
  | { image: Image; from: 'embedded' | 'external' }
  | { image: null; reason: 'missing' | 'unsupported' | 'invalid'; message: string };

/**
 * Decodes a texture's pixels: the embedded `source` data URL first (Blockbench embeds PNGs as
 * `data:image/png;base64,...`), then `readExternal`. Never throws for bad texture data: returns
 * `{image: null, reason}` so renderers/lints can report "missing texture" instead of failing.
 * LIMIT_EXCEEDED (oversized image) is still thrown.
 */
export function decodeTextureImage(tex: BbTexture, opts: TextureImageOptions = {}): TextureImageResult {
  if (typeof tex.source === 'string' && tex.source.startsWith('data:')) {
    try {
      return { image: dataUrlToImage(tex.source), from: 'embedded' };
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'LIMIT_EXCEEDED') throw e;
      const unsupported = e instanceof BbmcpError && e.code === 'UNSUPPORTED';
      return { image: null, reason: unsupported ? 'unsupported' : 'invalid', message: (e as Error).message };
    }
  }
  const bytes = opts.readExternal?.(tex);
  if (bytes) {
    try {
      return { image: decodePng(bytes), from: 'external' };
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'LIMIT_EXCEEDED') throw e;
      return { image: null, reason: 'invalid', message: (e as Error).message };
    }
  }
  return { image: null, reason: 'missing', message: `Texture "${tex.name}" has no embedded image and no readable file.` };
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
