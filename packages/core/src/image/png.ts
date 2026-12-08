// 'zlib' (not 'node:zlib'): the plugin bundle aliases this specifier to Blockbench's native zlib.
import { inflateSync } from 'zlib';
import pngjs from 'pngjs';
import { BbmcpError } from '../contract/errors.js';
import { MAX_IMAGE_SIDE, type Image } from './image.js';

/**
 * PNG encoder/decoder. The default implementation is pure JS (pngjs, sync API; it uses Node's
 * zlib). The Blockbench plugin may install a canvas-based codec with {@link setPngCodec} if bundling
 * pngjs into the browser context is not desirable (see docs/DECISIONS.md).
 */
export interface PngCodec {
  encode(img: Image): Uint8Array;
  decode(bytes: Uint8Array): Image;
}

const { PNG } = pngjs;

export const pngjsCodec: PngCodec = {
  encode(img) {
    // The sync packer only reads width/height/data. Constructing `new PNG()` would start pngjs's
    // async ChunkStream, which calls `process.nextTick`: Blockbench hides `process` from plugins.
    const png = { width: img.width, height: img.height, data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength) };
    const out = PNG.sync.write(png as unknown as InstanceType<typeof PNG>, { colorType: 6, inputHasAlpha: true });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  },
  decode(bytes) {
    const header = readPngSize(bytes); // signature first
    assertSingleIhdr(bytes);
    if (header.width > MAX_IMAGE_SIDE || header.height > MAX_IMAGE_SIDE) {
      throw new BbmcpError('LIMIT_EXCEEDED', `PNG is ${header.width}x${header.height}; max ${MAX_IMAGE_SIDE} px per side.`);
    }
    assertInterlacedBounded(bytes, header.width, header.height);
    let png: InstanceType<typeof PNG>;
    try {
      png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    } catch (e) {
      throw new BbmcpError('PARSE_ERROR', `Invalid PNG: ${(e as Error).message}`);
    }
    // pngjs always returns RGBA8 (16-bit and palette images are converted).
    return {
      width: png.width,
      height: png.height,
      data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength).slice(),
    };
  },
};

/**
 * The size cap, the interlace bound and the texture budget all read the FIRST IHDR, but pngjs sizes
 * the image from the LAST one: a second IHDR (1x1, then 4096x4096 or 8192x2048) slipped past all
 * three. The PNG specification allows exactly one IHDR, as the first chunk; anything else is
 * refused before inflating (D-FIX-TEXTURE-BUDGET). Walks the chunk headers only (no data read).
 * @throws BbmcpError PARSE_ERROR
 */
function assertSingleIhdr(bytes: Uint8Array): void {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = (at: number) => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
  let at = 8; // after the signature
  let first = true;
  while (at + 8 <= bytes.length) {
    const kind = type(at + 4);
    if (first !== (kind === 'IHDR')) {
      throw new BbmcpError('PARSE_ERROR', first ? 'Invalid PNG: the first chunk is not IHDR.' : 'Invalid PNG: more than one IHDR chunk.');
    }
    if (kind === 'IEND') return;
    first = false;
    at += 12 + dv.getUint32(at); // length, type, data, CRC
  }
}

/** Bits per pixel of a PNG colour type at a bit depth, or 0 when the pair is invalid. */
function bitsPerPixel(colorType: number, depth: number): number {
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  return channels ? channels * depth : 0;
}

/** Exact inflated size of an Adam7-interlaced image (filter byte per row of each pass). */
export function adam7InflatedSize(width: number, height: number, bpp: number): number {
  const passes: Array<[number, number, number, number]> = [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
  ];
  let total = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const w = width > x0 ? Math.ceil((width - x0) / dx) : 0;
    const h = height > y0 ? Math.ceil((height - y0) / dy) : 0;
    if (w > 0 && h > 0) total += (Math.ceil((w * bpp) / 8) + 1) * h;
  }
  return total;
}

/**
 * pngjs inflates INTERLACED images without an output limit (only non-interlaced ones get
 * `maxLength`), so a tiny file could inflate to gigabytes. For interlaced PNGs, inflate the IDAT
 * stream here first with a hard `maxOutputLength` equal to the exact Adam7 size; pngjs only runs
 * once that bound is proven.
 * @throws BbmcpError PARSE_ERROR (corrupt, or inflating past the declared size: such a file is
 *   treated like any other invalid PNG, so a hostile embedded texture renders as a checker).
 */
function assertInterlacedBounded(bytes: Uint8Array, width: number, height: number): void {
  if (bytes.length < 29 || bytes[28] === 0) return;
  const bpp = bitsPerPixel(bytes[25]!, bytes[24]!);
  if (bpp === 0) throw new BbmcpError('PARSE_ERROR', 'Invalid PNG: bad colour type or bit depth.');
  const parts: Uint8Array[] = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 8 <= bytes.length; ) {
    const len = dv.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    const end = at + 12 + len;
    if (end > bytes.length) break;
    if (type === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + len));
    if (type === 'IEND') break;
    at = end;
  }
  const limit = adam7InflatedSize(width, height, bpp);
  try {
    inflateSync(Buffer.concat(parts), { maxOutputLength: Math.max(1, limit) });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError) {
      throw new BbmcpError('PARSE_ERROR', `Invalid PNG: interlaced data inflates past its declared ${width}x${height} size (decompression bomb).`);
    }
    throw new BbmcpError('PARSE_ERROR', `Invalid PNG: ${(e as Error).message}`);
  }
}

let codec: PngCodec = pngjsCodec;

/** Replaces the PNG codec (returns the previous one). */
export function setPngCodec(next: PngCodec): PngCodec {
  const prev = codec;
  codec = next;
  return prev;
}

/** Encodes an image as an RGBA PNG. */
export function encodePng(img: Image): Uint8Array {
  return codec.encode(img);
}

/**
 * Decodes PNG bytes to RGBA8. Rejects images larger than MAX_IMAGE_SIDE before inflating.
 * @throws BbmcpError PARSE_ERROR (not a PNG / corrupt), LIMIT_EXCEEDED.
 */
export function decodePng(bytes: Uint8Array): Image {
  return codec.decode(bytes);
}

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Reads width/height from the IHDR chunk without decoding. @throws PARSE_ERROR if not a PNG. */
export function readPngSize(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 24 || SIG.some((b, i) => bytes[i] !== b)) {
    throw new BbmcpError('PARSE_ERROR', 'Not a PNG file (bad signature).');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}
