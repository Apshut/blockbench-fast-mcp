import { BbmcpError } from '../contract/errors.js';
import type { Image } from './image.js';
import { decodePng, encodePng } from './png.js';

/** Base64 encode bytes (Node Buffer when available, portable fallback otherwise). */
export function bytesToBase64(bytes: Uint8Array): string {
  const B = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (B) return B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Base64 decode (whitespace tolerated). @throws PARSE_ERROR on invalid input. */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new BbmcpError('PARSE_ERROR', 'Invalid base64 data.');
  const B = (globalThis as { Buffer?: typeof Buffer }).Buffer;
  if (B) {
    const buf = B.from(clean, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface DataUrl {
  mimeType: string;
  bytes: Uint8Array;
}

/**
 * Parses a base64 data URL (`data:image/png;base64,...`).
 * @throws BbmcpError PARSE_ERROR when it is not a base64 data URL.
 */
export function parseDataUrl(url: string): DataUrl {
  const m = /^data:([^;,]*)((?:;[^;,]*)*?);base64,(.*)$/s.exec(url);
  if (!m) throw new BbmcpError('PARSE_ERROR', 'Not a base64 data URL.');
  return { mimeType: m[1] || 'application/octet-stream', bytes: base64ToBytes(m[3]!) };
}

/** Bytes → `data:<mime>;base64,...`. */
export function toDataUrl(bytes: Uint8Array, mimeType = 'image/png'): string {
  return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

/** Image → PNG data URL, as Blockbench embeds textures (`texture.source`). */
export function imageToDataUrl(img: Image): string {
  return toDataUrl(encodePng(img), 'image/png');
}

/**
 * PNG data URL → Image.
 * @throws BbmcpError PARSE_ERROR / UNSUPPORTED (non-PNG mime type) / LIMIT_EXCEEDED.
 */
export function dataUrlToImage(url: string): Image {
  const { mimeType, bytes } = parseDataUrl(url);
  if (mimeType !== 'image/png') {
    throw new BbmcpError('UNSUPPORTED', `Texture data URL has type ${mimeType}; only image/png is supported.`);
  }
  return decodePng(bytes);
}
