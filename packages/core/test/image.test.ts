import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import {
  ModelDoc,
  blit,
  createImage,
  crop,
  dataUrlToImage,
  decodePng,
  decodeTextureImage,
  diffRatio,
  encodePng,
  fillRect,
  formatColor,
  getPixel,
  imageToDataUrl,
  imagesEqual,
  parseColor,
  parseDataUrl,
  readPngSize,
  adam7InflatedSize,
  scaleBy,
  scaleNearest,
  setPixel,
  blendPixel,
  textureSourcePatch,
  toDataUrl,
  base64ToBytes,
} from '../src/index.js';
import { catchError, fixture } from './helpers.js';

describe('image basics', () => {
  it('create / get / set / fill', () => {
    const img = createImage(4, 3, [1, 2, 3, 4]);
    expect(img.data.length).toBe(48);
    expect(getPixel(img, 3, 2)).toEqual([1, 2, 3, 4]);
    setPixel(img, 1, 1, [255, 0, 0, 255]);
    expect(getPixel(img, 1, 1)).toEqual([255, 0, 0, 255]);
    expect(getPixel(img, 9, 9)).toEqual([0, 0, 0, 0]);
    setPixel(img, -1, 0, [9, 9, 9, 9]); // ignored
    fillRect(img, 2, 0, 10, 1, [0, 255, 0, 255]);
    expect(getPixel(img, 3, 0)).toEqual([0, 255, 0, 255]);
    expect(getPixel(img, 1, 0)).toEqual([1, 2, 3, 4]);
    expect(catchError(() => createImage(0, 1)).code).toBe('LIMIT_EXCEEDED');
    expect(catchError(() => createImage(5000, 1)).code).toBe('LIMIT_EXCEEDED');
  });

  it('blendPixel does source-over', () => {
    const img = createImage(1, 1, [0, 0, 255, 255]);
    blendPixel(img, 0, 0, [255, 0, 0, 128]);
    const [r, g, b, a] = getPixel(img, 0, 0);
    expect(a).toBe(255);
    expect(r).toBeGreaterThan(120);
    expect(b).toBeLessThan(135);
    expect(g).toBe(0);
  });

  it('blit copies and clips, crop extracts', () => {
    const src = createImage(2, 2, [10, 20, 30, 255]);
    const dst = createImage(3, 3);
    blit(dst, src, 2, 2);
    expect(getPixel(dst, 2, 2)).toEqual([10, 20, 30, 255]);
    expect(getPixel(dst, 1, 1)).toEqual([0, 0, 0, 0]);
    blit(dst, src, -1, -1);
    expect(getPixel(dst, 0, 0)).toEqual([10, 20, 30, 255]);
    expect(getPixel(dst, 1, 0)).toEqual([0, 0, 0, 0]);
    const c = crop(dst, 2, 2, 1, 1);
    expect(getPixel(c, 0, 0)).toEqual([10, 20, 30, 255]);
  });

  it('nearest-neighbor scaling keeps hard pixel edges', () => {
    const img = createImage(2, 1);
    setPixel(img, 0, 0, [255, 0, 0, 255]);
    setPixel(img, 1, 0, [0, 0, 255, 255]);
    const big = scaleBy(img, 4);
    expect([big.width, big.height]).toEqual([8, 4]);
    expect(getPixel(big, 3, 3)).toEqual([255, 0, 0, 255]);
    expect(getPixel(big, 4, 0)).toEqual([0, 0, 255, 255]);
    const small = scaleNearest(big, 2, 1);
    expect(imagesEqual(small, img)).toBe(true);
    expect(diffRatio(small, img)).toBe(0);
    expect(diffRatio(big, img)).toBe(1);
  });
});

describe('PNG and data URLs', () => {
  it('encode/decode round trip is exact (alpha included)', () => {
    const img = createImage(5, 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 5; x++) setPixel(img, x, y, [x * 50, y * 60, 7, (x + y) * 30]);
    const png = encodePng(img);
    expect(readPngSize(png)).toEqual({ width: 5, height: 4 });
    const back = decodePng(png);
    expect(imagesEqual(back, img)).toBe(true);
    const url = imageToDataUrl(img);
    expect(url.startsWith('data:image/png;base64,')).toBe(true);
    expect(imagesEqual(dataUrlToImage(url), img)).toBe(true);
  });

  it('rejects bad data', () => {
    expect(catchError(() => decodePng(new Uint8Array([1, 2, 3]))).code).toBe('PARSE_ERROR');
    expect(catchError(() => parseDataUrl('hello')).code).toBe('PARSE_ERROR');
    expect(catchError(() => dataUrlToImage(toDataUrl(new Uint8Array([1]), 'image/jpeg'))).code).toBe('UNSUPPORTED');
    // a PNG header claiming 10000x10000 is refused before inflating
    const png = encodePng(createImage(1, 1));
    const big = new Uint8Array(png);
    new DataView(big.buffer).setUint32(16, 10000);
    expect(catchError(() => decodePng(big)).code).toBe('LIMIT_EXCEEDED');
    expect(base64ToBytes('AQID')).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('decodes embedded fixture textures and builds texture patches', () => {
    const d = ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
    const t = d.textures()[0]!;
    const r = decodeTextureImage(t.data);
    expect(r.image).not.toBeNull();
    expect(r.image && [r.image.width, r.image.height]).toEqual([16, 16]);
    expect(r.image && getPixel(r.image, 0, 0)).toEqual([40, 40, 48, 255]);
    const missing = decodeTextureImage({ uuid: 'x', name: 'gone.png', path: 'C:/elsewhere/gone.png' });
    expect(missing.image).toBeNull();
    const external = decodeTextureImage({ uuid: 'x', name: 'ext.png' }, { readExternal: () => encodePng(createImage(2, 2)) });
    expect(external).toMatchObject({ from: 'external' });
    const patch = textureSourcePatch(createImage(8, 4));
    expect(patch).toMatchObject({ width: 8, height: 4, internal: true });
    d.updateTexture(t.uuid, patch);
    expect(decodeTextureImage(d.texture(t.uuid)!.data).image!.width).toBe(8);
  });

  it('colors', () => {
    expect(parseColor('#f80')).toEqual([255, 136, 0, 255]);
    expect(parseColor('#11223380')).toEqual([17, 34, 51, 128]);
    expect(parseColor('transparent')).toEqual([0, 0, 0, 0]);
    expect(formatColor([17, 34, 51, 255])).toBe('#112233');
    expect(formatColor([17, 34, 51, 128])).toBe('#11223380');
    expect(catchError(() => parseColor('red')).code).toBe('INVALID_ARGUMENT');
  });
});

describe('interlaced PNG decompression bound (SEC-2)', () => {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (const b of buf) crc = crcTable[(crc ^ b) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const interlacedPng = (w: number, h: number, raw: Buffer): Uint8Array => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[12] = 1; // Adam7
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return new Uint8Array(Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  };

  it('computes the exact Adam7 size', () => {
    // 1x1 RGBA: only pass 1 has a pixel → 1 filter byte + 4 bytes.
    expect(adam7InflatedSize(1, 1, 32)).toBe(5);
    // 8x8 RGBA: passes of 1x1,1x1,2x1,2x2,4x2,4x4,8x4 pixels.
    expect(adam7InflatedSize(8, 8, 32)).toBe(5 + 5 + 9 + 2 * 9 + 2 * 17 + 4 * 17 + 4 * 33);
  });

  it('decodes a well-formed interlaced PNG', () => {
    // 1x1 red pixel, interlaced (pass 1 only): filter 0 + RGBA.
    const img = decodePng(interlacedPng(1, 1, Buffer.from([0, 255, 0, 0, 255])));
    expect([img.width, img.height, ...img.data]).toEqual([1, 1, 255, 0, 0, 255]);
  });

  it('refuses an interlaced PNG whose data inflates past its declared size', () => {
    // 1x1 header, 8 MiB of zeros in IDAT (a scaled-down inflate bomb).
    const bomb = interlacedPng(1, 1, Buffer.alloc(8 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect(catchError(() => decodePng(bomb)).code).toBe('PARSE_ERROR');
  });
});
