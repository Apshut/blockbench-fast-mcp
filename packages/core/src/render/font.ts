/**
 * Tiny built-in bitmap font (5x7 glyphs, printable ASCII 32..126) for view labels, element labels
 * and sheet captions. No font files, no canvas: glyphs are drawn pixel by pixel into an `Image`.
 */
import { blendPixel, parseColor, type Image, type RGBA } from '../image/image.js';

/** Glyph cell width and height in font pixels (before scaling). */
export const GLYPH_WIDTH = 5;
export const GLYPH_HEIGHT = 7;
/** Horizontal advance per character and vertical advance per line, in font pixels. */
export const ADVANCE_X = GLYPH_WIDTH + 1;
export const ADVANCE_Y = GLYPH_HEIGHT + 2;

/**
 * 95 glyphs x 7 rows. Each row is one base-32 digit (0-9, a-v) whose 5 bits are the row's pixels,
 * most significant bit = leftmost pixel. Glyph i is the character with code 32 + i.
 */
const GLYPHS =
  '00000004444404aa00000aavavaa4fke5u4op248j3cik8lid448000024888428422248' +
  '04lel40044v4400000c48000v00000000cc01248g0ehjlphe4c4444eeh1248vv2421he' +
  '26aiv22vgu11he68guhhev124888ehhehheehhf12c0cc0cc00cc0c48248g84200v0v00' +
  '8421248eh12404eh1dlleehhvhhhuhhuhhuehggghesihhhisvgguggvvggugggehgnhhf' +
  'hhhvhhhe44444e72222ichikokihggggggvhrllhhhhhpljhhehhhhheuhhugggehhhlid' +
  'uhhukihfgge11uv444444hhhhhhehhhhha4hhhlllahha4ahhhha4444v1248gve88888e' +
  '0g84210e22222e4ah0000000000v842000000e1fhfggmphhu00egghe11djhhf00ehvge' +
  '698s8880fhhf1eggmphhh40c444e20622icggikokic44444e00qllhh00mphhh00ehhhe' +
  '00uhugg00djf1100mpggg00ege1u88s889600hhhjd00hhha400hhlla00ha4ah00hhf1e' +
  '00v248v244844244444448442448008l200';

const QUESTION = '?'.charCodeAt(0) - 32;

/** Font pixels a descender glyph is drawn below the normal cell top (its tail uses the line gap). */
export const DESCENDER_SHIFT = 2;

/**
 * Lowercase letters with a descender. Their 7 rows are drawn {@link DESCENDER_SHIFT} rows lower:
 * rows 0-4 sit on the x-height band (like "o") and rows 5-6 hang below the baseline, so "top"
 * no longer reads "toP". Same base-32 row encoding as GLYPHS.
 */
const DESCENDER_GLYPHS: Record<number, string> = {
  [0x67]: 'fhhhf1e', // g
  [0x70]: 'uhhhugg', // p
  [0x71]: 'fhhhf11', // q
  [0x79]: 'hhhhf1e', // y
};

/** Row bit patterns of the glyph for `code` (unknown characters render as "?"). */
function glyphRows(code: number): number[] {
  const desc = DESCENDER_GLYPHS[code];
  if (desc) return [...desc].map((d) => parseInt(d, 32));
  const index = code >= 32 && code <= 126 ? code - 32 : QUESTION;
  const rows: number[] = [];
  for (let r = 0; r < GLYPH_HEIGHT; r++) rows.push(parseInt(GLYPHS[index * GLYPH_HEIGHT + r]!, 32));
  return rows;
}

/** Size in pixels of `text` drawn at `scale` (multi-line text supported with "\n"). */
export function measureText(text: string, scale = 1): { width: number; height: number } {
  const lines = text.split('\n');
  const longest = Math.max(...lines.map((l) => l.length));
  const width = longest > 0 ? (longest * ADVANCE_X - 1) * scale : 0;
  // A descender on the last line hangs below the cell (earlier lines use the line gap).
  const last = lines[lines.length - 1] ?? '';
  const tail = [...last].some((ch) => DESCENDER_GLYPHS[ch.charCodeAt(0)] !== undefined) ? DESCENDER_SHIFT : 0;
  const height = (lines.length * ADVANCE_Y - (ADVANCE_Y - GLYPH_HEIGHT) + tail) * scale;
  return { width, height };
}

/**
 * Draws `text` with the built-in 5x7 bitmap font, top-left corner at (x, y), each font pixel
 * becoming a `scale` x `scale` block. `color` is "#rrggbb" or "#rrggbbaa" (alpha-blended).
 * Characters outside printable ASCII render as "?"; "\n" starts a new line. Clipped to the image.
 */
export function drawText(img: Image, x: number, y: number, text: string, color: string, scale = 1): void {
  drawTextRgba(img, x, y, text, parseColor(color), scale);
}

/** {@link drawText} with an already parsed color (used by overlays to avoid re-parsing). */
export function drawTextRgba(img: Image, x: number, y: number, text: string, color: RGBA, scale = 1): void {
  const s = Math.max(1, Math.floor(scale));
  const x0 = Math.round(x);
  let cy = Math.round(y);
  for (const line of text.split('\n')) {
    let cx = x0;
    for (let i = 0; i < line.length; i++) {
      const code = line.charCodeAt(i);
      const rows = glyphRows(code);
      const top = cy + (DESCENDER_GLYPHS[code] !== undefined ? DESCENDER_SHIFT * s : 0);
      for (let r = 0; r < GLYPH_HEIGHT; r++) {
        const bits = rows[r]!;
        if (!bits) continue;
        for (let c = 0; c < GLYPH_WIDTH; c++) {
          if (!(bits & (1 << (GLYPH_WIDTH - 1 - c)))) continue;
          for (let dy = 0; dy < s; dy++) {
            for (let dx = 0; dx < s; dx++) blendPixel(img, cx + c * s + dx, top + r * s + dy, color);
          }
        }
      }
      cx += ADVANCE_X * s;
    }
    cy += ADVANCE_Y * s;
  }
}
