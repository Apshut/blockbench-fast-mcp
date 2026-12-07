/**
 * Contact sheet layout: labeled tiles in a grid of square cells, long edge capped.
 */
import { RENDER_DEFAULTS } from '../contract/common.js';
import { blendPixel, blit, createImage, parseColor, scaleNearest, setPixel, type Image, type RGBA } from '../image/image.js';
import { drawTextRgba, measureText } from './font.js';
import { textScaleFor } from './overlays.js';

/** One sheet cell: an image and its caption ("" = no caption). */
export interface SheetTile {
  label: string;
  image: Image;
}

export interface SheetOptions {
  /** Cap on the long edge of the sheet; cells shrink to fit (never below 64 px). */
  maxEdge: number;
  /** Fill of empty space: "#rrggbb[aa]" or "transparent" (default: the render background color). */
  background?: string;
  /** Number of columns (default: ceil(sqrt(cell count))). */
  columns?: number;
}

const SEPARATOR: RGBA = [0x1b, 0x1c, 0x1f, 255];
const CAPTION_BACK: RGBA = [0, 0, 0, 150];
const CAPTION_TEXT: RGBA = [255, 255, 255, 255];

/** Grid shape for `count` cells: columns = ceil(sqrt(count)) unless given. */
export function gridShape(count: number, columns?: number): { cols: number; rows: number } {
  const cols = Math.max(1, columns ?? Math.ceil(Math.sqrt(count)));
  return { cols, rows: Math.max(1, Math.ceil(count / cols)) };
}

/** Square cell size so that the grid's long edge stays ≤ maxEdge (≥ 64, ≤ `wanted`). */
export function cellSize(wanted: number, cols: number, rows: number, maxEdge: number): number {
  return Math.max(RENDER_DEFAULTS.minViewSize, Math.min(wanted, Math.floor(maxEdge / Math.max(cols, rows))));
}

/**
 * Size in px of a cell caption box (text plus padding, drawn over the cell's top-left corner) for a
 * `cell` px cell. Tiles whose own labels must stay readable (the UV overlay) keep this area free.
 */
export function captionBox(label: string, cell: number): { width: number; height: number } {
  const scale = textScaleFor(cell);
  const m = measureText(label, scale);
  const pad = 3 * scale;
  return { width: m.width + pad * 2, height: m.height + pad * 2 };
}

/**
 * Cell size {@link composeSheet} uses for `count` cells (empty ones included) whose present tiles
 * have the long edges `longEdges`. Lets a caller draw a tile at its final cell size before composing
 * (the UV overlay keeps its caption corner free at that size).
 */
export function sheetCellSize(longEdges: readonly number[], count: number, opts: Pick<SheetOptions, 'maxEdge' | 'columns'>): number {
  const { cols, rows } = gridShape(count, opts.columns);
  return cellSize(Math.max(1, ...longEdges), cols, rows, opts.maxEdge);
}

/**
 * Lays out labeled tiles in a grid (used for sheets, compare and reference tiles). Cells are
 * square, sized to the largest tile but shrunk so the long edge is ≤ `maxEdge`; each tile is
 * scaled with nearest-neighbour to fit its cell (aspect kept, integer factors when enlarging) and
 * centered. `null` entries leave a cell empty. Captions go in the top-left corner of each cell;
 * 1 px separators are drawn between cells.
 */
export function composeSheet(tiles: Array<SheetTile | null>, opts: SheetOptions): Image {
  const present = tiles.filter((t): t is SheetTile => t !== null);
  const { cols, rows } = gridShape(tiles.length, opts.columns);
  const cell = sheetCellSize(present.map((t) => Math.max(t.image.width, t.image.height)), tiles.length, opts);
  const fill = parseColor(opts.background ?? RENDER_DEFAULTS.backgroundColor);
  const out = createImage(cols * cell, rows * cell, fill);
  const scale = textScaleFor(cell);
  tiles.forEach((tile, i) => {
    if (!tile) return;
    const cx = (i % cols) * cell, cy = Math.floor(i / cols) * cell;
    const img = fitImage(tile.image, cell);
    blit(out, img, cx + Math.floor((cell - img.width) / 2), cy + Math.floor((cell - img.height) / 2));
    if (tile.label) {
      const box = captionBox(tile.label, cell);
      const pad = 3 * scale;
      for (let y = 0; y < box.height; y++) {
        for (let x = 0; x < box.width; x++) blendPixel(out, cx + x, cy + y, CAPTION_BACK);
      }
      drawTextRgba(out, cx + pad, cy + pad, tile.label, CAPTION_TEXT, scale);
    }
  });
  for (let c = 1; c < cols; c++) for (let y = 0; y < out.height; y++) setPixel(out, c * cell, y, SEPARATOR);
  for (let r = 1; r < rows; r++) for (let x = 0; x < out.width; x++) setPixel(out, x, r * cell, SEPARATOR);
  return out;
}

/** Scales `img` to fit a `cell` x `cell` square (nearest; integer factor when enlarging). */
function fitImage(img: Image, cell: number): Image {
  if (img.width === cell && img.height === cell) return img;
  const f = Math.min(cell / img.width, cell / img.height);
  const factor = f >= 1 ? Math.floor(f) : f;
  const w = Math.max(1, Math.round(img.width * factor)), h = Math.max(1, Math.round(img.height * factor));
  return w === img.width && h === img.height ? img : scaleNearest(img, w, h);
}
