/**
 * Headless software renderer. OWNER: render engineer. See ./README.md.
 * Pure TypeScript: no canvas, no WebGL, no native deps. Output is an RGBA `Image` (image/).
 */
import { RENDER_DEFAULTS } from '../contract/common.js';
import { BbmcpError } from '../contract/errors.js';
import type { RenderOptionsT } from '../contract/tools.js';
import type { AABB } from '../doc/math.js';
import type { ModelDoc } from '../doc/model-doc.js';
import { parseColor, type Image } from '../image/image.js';
import type { TextureImageOptions } from '../image/texture-source.js';
import { renderUvOverlay } from '../texture/index.js';
import { makeCamera, VIEW_NAMES, type FitInput, type Projection, type ViewName } from './camera.js';
import { drawAxisGizmo, drawBounds, drawGrid, drawHighlightOutline, drawLabels, fillBackground, type Background } from './overlays.js';
import { createFrame, drawScene } from './raster.js';
import { buildScene, TextureCache, type Scene } from './scene.js';
import { captionBox, cellSize, composeSheet, gridShape, sheetCellSize, type SheetTile } from './sheet.js';

export type { ViewName } from './camera.js';
export { drawText, measureText } from './font.js';
/**
 * Building blocks for other rasterizers (the desktop plugin's Blockbench WebGL path): the same
 * cameras, auto-fit, background, floor grid and axis gizmo as {@link renderModel}, so both
 * renderers frame and decorate a view identically.
 */
export { makeCamera, viewBasis, VIEW_NAMES as RENDER_VIEW_NAMES, FIT_MARGIN, PERSPECTIVE_FOV_DEG } from './camera.js';
export type { Camera, FitInput as CameraFit, Projection } from './camera.js';
export { drawAxisGizmo, drawGrid, fillBackground, textScaleFor, type Background } from './overlays.js';
export { createFrame, HIGHLIGHT_MIX, HIGHLIGHT_TINT, type Frame } from './raster.js';
export { captionBox, composeSheet, sheetCellSize } from './sheet.js';
export type { SheetOptions, SheetTile } from './sheet.js';

export interface RenderRequest extends Partial<RenderOptionsT> {
  /** Node uuids to tint (already resolved by the caller). Wins over `highlight`. */
  highlightUuids?: string[];
  /** Node uuids to render exclusively (with subtrees). Wins over `only`. */
  onlyUuids?: string[];
  /** Add a UV tile: texture uuid whose face rectangles are drawn (see texture/ `renderUvOverlay`). */
  uvTexture?: string;
  /** Reference image placed as an extra labeled tile ("reference"). */
  reference?: Image;
  /** Previous revision for compare: rendered with the same cameras as extra tiles labeled "before". */
  previous?: ModelDoc;
  /** External texture reader (root-confined). Embedded textures need nothing. */
  textures?: TextureImageOptions;
}

export interface RenderResult {
  image: Image;
  width: number;
  height: number;
  /** View labels in tile order (e.g. ["front","right","top","iso"]). */
  views: string[];
  /** One line, e.g. "4 views 1024x1024, 37 elements, bounds 16x24x16 px". */
  summary: string;
}

/** Fully defaulted render options. */
interface Settings {
  views: ViewName[];
  layout: 'single' | 'sheet' | undefined;
  projection: Projection;
  size: number;
  maxEdge: number;
  background: Background;
  backgroundColor: string;
  grid: boolean;
  axes: boolean;
  bounds: boolean;
  labels: boolean;
  silhouette: boolean;
}

/**
 * Renders views of a model.
 *
 * - Views and camera conventions: contract/common.ts `RenderView` (model faces north = -Z).
 *   Default views: a sheet of RENDER_DEFAULTS.sheetViews when `views` is omitted. `layout`
 *   default: sheet if more than one tile, else single; `single` with several tiles is rejected.
 * - Framing is automatic and deterministic (see camera.ts `makeCamera`): it fits the rendered
 *   nodes (a 16 px block when nothing is rendered); compare tiles share the cameras of the union.
 * - Rasterization follows Blockbench's preview (see ./README.md): cube face/UV conventions, box UV
 *   derived from `uv_offset`, face rotation, mirrored UVs, meshes (tris, sorted quads, n-gon fans),
 *   nearest-neighbour sampling, alpha test (alpha < 128 discarded), z-buffer, back-face culling
 *   where Blockbench uses FrontSide materials (Java block format, or a texture's render_sides
 *   "front"), Blockbench's directional light formula (none when a cube has shade false).
 *   Untextured faces use the element's marker color; undecodable textures a magenta/black
 *   checker; cube faces with texture null are not drawn; hidden nodes are skipped.
 * - Overlays: floor grid, axis gizmo, bounding boxes, element labels, highlight tint + outline,
 *   silhouette (flat black). Extra tiles: UV view, reference image, "before" views.
 * - Sheet: square tiles in a grid, each labeled; long edge ≤ max_edge (tiles shrink, ≥ 64 px).
 *
 * @throws BbmcpError INVALID_ARGUMENT (bad option value or combination), NOT_FOUND (unknown
 *   highlight/only/uv reference)
 */
export function renderModel(doc: ModelDoc, req: RenderRequest = {}): RenderResult {
  const s = settingsOf(req);
  const highlight = new Set(req.highlightUuids ?? resolveRefs(doc, req.highlight));
  const onlyList = req.onlyUuids ?? (req.only !== undefined ? resolveRefs(doc, req.only) : undefined);
  const only = onlyList ? new Set(onlyList) : null;
  if (req.uvTexture !== undefined && !doc.texture(req.uvTexture)) {
    throw new BbmcpError('NOT_FOUND', `No texture with uuid ${req.uvTexture}.`, { hint: 'Pass the uuid of one of the model textures.' });
  }

  const cache = new TextureCache(req.textures);
  const scene = buildScene(doc, { only, highlight, textures: req.textures, cache });
  const before = req.previous ? buildScene(req.previous, { only, highlight, textures: req.textures }) : null;
  const fit = fitInput(doc, before ? [scene, before] : [scene]);

  // Layout: views (before block | after block for compare), then extra tiles.
  const extras = (req.uvTexture !== undefined ? 1 : 0) + (req.reference ? 1 : 0);
  const viewBlock = gridShape(s.views.length);
  const tileCount = s.views.length * (before ? 2 : 1) + extras;
  const layout = s.layout ?? (tileCount > 1 ? 'sheet' : 'single');
  if (layout === 'single' && tileCount > 1) {
    throw new BbmcpError('INVALID_ARGUMENT', `layout "single" renders one view, but ${tileCount} tiles were requested.`, {
      hint: 'Use layout "sheet", or request one view without uv/reference/compare.',
    });
  }

  if (layout === 'single') {
    const size = Math.min(s.size, s.maxEdge);
    const image = renderView(scene, s.views[0]!, size, fit, s);
    return result(image, [s.views[0]!], scene, s, req);
  }

  const columns = before ? viewBlock.cols * 2 : undefined;
  const cells: Array<SheetTile | null> = [];
  const labels: string[] = [];
  let tile: number;
  if (before) {
    const rows = viewBlock.rows + Math.ceil(extras / columns!);
    tile = cellSize(s.size, columns!, rows, s.maxEdge);
    for (let r = 0; r < viewBlock.rows; r++) {
      for (const [sideScene, side] of [[before, 'before'], [scene, 'after']] as const) {
        for (let c = 0; c < viewBlock.cols; c++) {
          const view = s.views[r * viewBlock.cols + c];
          if (!view) {
            cells.push(null);
            continue;
          }
          const label = `${side}: ${view}`;
          cells.push({ label, image: renderView(sideScene, view, tile, fit, s) });
          labels.push(label);
        }
      }
    }
  } else {
    const { cols, rows } = gridShape(tileCount);
    tile = cellSize(s.size, cols, rows, s.maxEdge);
    for (const view of s.views) {
      cells.push({ label: view, image: renderView(scene, view, tile, fit, s) });
      labels.push(view);
    }
  }
  if (req.uvTexture !== undefined) {
    // Drawn at its final cell size: a larger reference tile enlarges every cell, and its caption.
    const uvCell = sheetCellSize([tile, ...(req.reference ? [Math.max(req.reference.width, req.reference.height)] : [])], cells.length + 1 + (req.reference ? 1 : 0), { maxEdge: s.maxEdge, ...(columns ? { columns } : {}) });
    cells.push({ label: 'uv', image: renderUvOverlay(doc, req.uvTexture, uvCell, { textures: req.textures, reserve: captionBox('uv', uvCell) }) });
    labels.push('uv');
  }
  if (req.reference) {
    cells.push({ label: 'reference', image: req.reference });
    labels.push('reference');
  }
  const sheetBackground = s.background === 'transparent' ? 'transparent' : s.backgroundColor;
  const image = composeSheet(cells, { maxEdge: s.maxEdge, background: sheetBackground, columns });
  return result(image, labels, scene, s, req);
}

/**
 * Nodes to tint in an edit image: the touched nodes, unless they cover more than half of the
 * model's elements (a first build, a global change). Then the tint would only hide the real
 * colours and textures, so nothing is highlighted (agent-UX F10).
 */
export function editHighlight(doc: ModelDoc, touched: readonly string[]): string[] {
  const elements = doc.elements().length;
  if (!elements) return [...touched];
  let hit = 0;
  for (const u of touched) if (doc.node(u)?.kind !== 'group') hit++;
  return hit * 2 > elements ? [] : [...touched];
}

/**
 * Small isometric thumbnail used by model_edit (`render: "thumb"`): one `iso` view at
 * RENDER_DEFAULTS.thumbSize, grid on, axes off, touched nodes highlighted.
 */
export function renderThumb(doc: ModelDoc, opts: { highlightUuids?: string[]; textures?: TextureImageOptions } = {}): RenderResult {
  return renderModel(doc, {
    views: ['iso'],
    layout: 'single',
    size: RENDER_DEFAULTS.thumbSize,
    grid: true,
    axes: false,
    highlightUuids: opts.highlightUuids ?? [],
    textures: opts.textures,
  });
}

// ------------------------------------------------------------------ internals

function settingsOf(req: RenderRequest): Settings {
  const views = (req.views ?? [...RENDER_DEFAULTS.sheetViews]) as ViewName[];
  if (!views.length) throw new BbmcpError('INVALID_ARGUMENT', 'views must not be empty.', { hint: `Views: ${VIEW_NAMES.join(', ')}.` });
  for (const v of views) {
    if (!VIEW_NAMES.includes(v)) {
      throw new BbmcpError('INVALID_ARGUMENT', `Unknown view "${String(v)}".`, { hint: `Views: ${VIEW_NAMES.join(', ')}.`, candidates: [...VIEW_NAMES] });
    }
  }
  const size = req.size ?? RENDER_DEFAULTS.viewSize;
  checkInt('size', size, RENDER_DEFAULTS.minViewSize, RENDER_DEFAULTS.maxViewSize);
  const maxEdge = req.max_edge ?? RENDER_DEFAULTS.sheetMaxEdge;
  checkInt('max_edge', maxEdge, 256, RENDER_DEFAULTS.sheetMaxEdgeCap);
  const backgroundColor = req.background_color ?? RENDER_DEFAULTS.backgroundColor;
  parseColor(backgroundColor);
  return {
    views,
    layout: req.layout,
    projection: req.projection ?? 'ortho',
    size,
    maxEdge,
    background: req.background ?? 'solid',
    backgroundColor,
    grid: req.grid ?? true,
    axes: req.axes ?? true,
    bounds: req.bounds ?? false,
    labels: req.labels ?? false,
    silhouette: req.silhouette ?? false,
  };
}

function checkInt(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BbmcpError('INVALID_ARGUMENT', `${name} must be an integer in [${min}, ${max}], got ${value}.`);
  }
}

/** Resolves NodeRefs (a ref or a list) to uuids through ModelDoc addressing. */
function resolveRefs(doc: ModelDoc, refs: string | string[] | undefined): string[] {
  if (refs === undefined) return [];
  return (Array.isArray(refs) ? refs : [refs]).map((r) => doc.resolve(r));
}

/** What the cameras frame: union of the scenes, or a 16 px block when nothing is rendered. */
function fitInput(doc: ModelDoc, scenes: Scene[]): FitInput {
  let bounds: AABB | null = null;
  const points: number[] = [];
  for (const sc of scenes) {
    if (!sc.bounds) continue;
    bounds = bounds
      ? {
          min: [Math.min(bounds.min[0], sc.bounds.min[0]), Math.min(bounds.min[1], sc.bounds.min[1]), Math.min(bounds.min[2], sc.bounds.min[2])],
          max: [Math.max(bounds.max[0], sc.bounds.max[0]), Math.max(bounds.max[1], sc.bounds.max[1]), Math.max(bounds.max[2], sc.bounds.max[2])],
        }
      : { min: [...sc.bounds.min], max: [...sc.bounds.max] };
    for (const p of sc.points) points.push(p);
  }
  if (bounds) return { bounds, points };
  // Empty: one block, where the format puts it (Java block space is 0..16, others are centered).
  const block: AABB = doc.format === 'java_block' ? { min: [0, 0, 0], max: [16, 16, 16] } : { min: [-8, 0, -8], max: [8, 16, 8] };
  const corners: number[] = [];
  for (const x of [block.min[0], block.max[0]]) for (const y of [block.min[1], block.max[1]]) for (const z of [block.min[2], block.max[2]]) corners.push(x, y, z);
  return { bounds: block, points: corners };
}

/** Renders one view tile of `scene` with all enabled overlays. */
function renderView(scene: Scene, view: ViewName, size: number, fit: FitInput, s: Settings): Image {
  const frame = createFrame(size, size);
  fillBackground(frame, s.background, parseColor(s.backgroundColor));
  const cam = makeCamera(view, s.projection, size, size, fit);
  if (s.grid) drawGrid(frame, cam, fit.bounds);
  drawScene(frame, scene, cam, { silhouette: s.silhouette });
  drawHighlightOutline(frame, scene);
  if (s.bounds) drawBounds(frame, cam, scene);
  if (s.labels) drawLabels(frame, scene);
  if (s.axes) drawAxisGizmo(frame, cam);
  return { width: size, height: size, data: frame.color };
}

function result(image: Image, views: string[], scene: Scene, s: Settings, req: RenderRequest): RenderResult {
  const parts = [`${views.length} ${views.length === 1 ? 'view' : 'views'} ${image.width}x${image.height}`];
  parts.push(`${scene.elements.length} ${scene.elements.length === 1 ? 'element' : 'elements'}`);
  const b = scene.bounds;
  const r = (n: number) => String(Math.round(n * 100) / 100);
  parts.push(b ? `bounds ${r(b.max[0] - b.min[0])}x${r(b.max[1] - b.min[1])}x${r(b.max[2] - b.min[2])} px` : 'nothing to render');
  if (s.projection === 'perspective') parts.push('perspective');
  if (s.silhouette) parts.push('silhouette');
  if (req.previous) parts.push('compared with previous revision');
  if (scene.missingTextures.length) parts.push(`missing textures shown as checker: ${scene.missingTextures.join(', ')}`);
  return { image, width: image.width, height: image.height, views, summary: parts.join(', ') };
}
