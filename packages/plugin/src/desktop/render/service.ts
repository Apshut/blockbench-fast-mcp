/**
 * Desktop rendering: Blockbench's own WebGL renderer by default (./blockbench-renderer.ts), the
 * core software renderer as the setting "Renderer: Software", for what the WebGL path cannot draw
 * faithfully, and as the automatic fallback when the WebGL path throws or returns a blank image
 * (reported through `onFallback`, recorded by the plugin in its diagnostics, step "render").
 *
 * The WebGL path keeps the core contract: same views, camera conventions and auto-fit
 * (./camera.ts), same tile sizes, sheet layout and captions (core `composeSheet`), same floor
 * grid, axis gizmo, background and highlight look (./compose.ts), same summary line. Every
 * result says which renderer produced the image (`renderer`, and the `note` appended to the
 * summary). Animation poses (`animation`, `time`) come from core (`renderPoses`): the WebGL path
 * sets the bones of the live scene to each pose for its captures, then restores them.
 */
import {
  BbmcpError,
  MAX_RENDER_TILES,
  RENDER_DEFAULTS,
  captionBox,
  composeSheet,
  defaultRenderViews,
  sheetCellSize,
  parseColor,
  poseSummary,
  renderModel,
  renderPoses,
  renderThumb,
  renderUvTile,
  uvTileNoteText,
  type BonePose,
  type Image,
  type ModelDoc,
  type RenderPoses,
  type RenderRequest,
  type SheetTile,
} from '@bbmcp/core';
import type { BlockbenchRenderer } from './blockbench-renderer.js';
import { fitFromDoc, makeViewCamera, VIEW_NAMES, type FitInput, type Projection, type ViewCamera, type ViewName } from './camera.js';
import {
  backgroundTile,
  compositeOver,
  drawAxisGizmo,
  drawFloorGrid,
  highlightMask,
  isBlank,
  outlineMasked,
  tintMasked,
  type Background,
} from './compose.js';

/** Plugin setting "Renderer". */
export type RendererSetting = 'blockbench' | 'software';

/** One rendered image and how it was produced. */
export interface DesktopRenderResult {
  image: Image;
  width: number;
  height: number;
  views: string[];
  /** Core-style summary line, followed by the renderer note. */
  summary: string;
  /** Which renderer drew the model views. */
  renderer: 'blockbench' | 'software';
  /** "renderer: ..." text (also at the end of `summary`). */
  note: string;
}

/** A WebGL failure that made the service fall back to the software renderer. */
export interface RenderFallbackEvent {
  /** `error`: the WebGL path threw; `blank`: it returned an empty image for a non-empty model. */
  reason: 'error' | 'blank';
  message: string;
  stack?: string;
}

export interface RenderServiceDeps {
  /** The WebGL renderer, or null when unavailable (tests, no Blockbench). */
  webgl: Pick<BlockbenchRenderer, 'unavailableReason' | 'pendingTextures' | 'session' | 'dispose'> | null;
  /** Current value of the "Renderer" setting. */
  setting: () => RendererSetting;
  /**
   * Called on an automatic fallback caused by a WebGL failure; a failure identical to the
   * previous one is not reported again (diagnostics keep only the last 20 entries).
   */
  onFallback?: (event: RenderFallbackEvent) => void;
  /** Delay used while textures load (default: setTimeout). */
  wait?: (ms: number) => Promise<void>;
  /** How long to wait for loading textures before falling back (default 2000 ms). */
  textureTimeoutMs?: number;
}

/** Per-call options. */
export interface RenderCallOptions {
  /**
   * Use the software renderer for this call, with this reason (e.g. a dry run: the document to
   * show is not what the viewport contains).
   */
  softwareReason?: string;
}

/** Thrown inside the WebGL path when every view came back empty for a model with geometry. */
class BlankRenderError extends Error {}

const TEXTURE_POLL_MS = 25;

/** Chooses the renderer per call and produces the image. */
export class DesktopRenderService {
  private lastFallback: string | undefined;

  constructor(private readonly deps: RenderServiceDeps) {}

  /**
   * Renders like core `renderModel(doc, req)` (same options, errors and layout) for the live
   * `project` (which must be the active one for the WebGL path).
   * @throws BbmcpError INVALID_ARGUMENT / NOT_FOUND exactly like core `renderModel`
   */
  render(doc: ModelDoc, project: unknown, req: RenderRequest, opts: RenderCallOptions = {}): Promise<DesktopRenderResult> {
    return this.run(doc, project, req, () => renderModel(doc, req), opts);
  }

  /**
   * The model_edit thumbnail (core `renderThumb`): one iso view at the thumb size, grid on, axes
   * off, the given nodes highlighted.
   */
  thumb(doc: ModelDoc, project: unknown, highlightUuids: string[], opts: RenderCallOptions = {}): Promise<DesktopRenderResult> {
    const req: RenderRequest = { views: ['iso'], layout: 'single', size: RENDER_DEFAULTS.thumbSize, grid: true, axes: false, highlightUuids };
    return this.run(doc, project, req, () => renderThumb(doc, { highlightUuids }), opts);
  }

  /** Releases the WebGL preview. */
  dispose(): void {
    this.deps.webgl?.dispose();
  }

  private async run(
    doc: ModelDoc,
    project: unknown,
    req: RenderRequest,
    software: () => { image: Image; views: string[]; summary: string },
    opts: RenderCallOptions,
  ): Promise<DesktopRenderResult> {
    const poses = renderPoses(doc, req);
    const s = settingsOf(req, poses);
    const soft = (why: string): DesktopRenderResult => {
      const r = software();
      const note = `renderer: software (${why})`;
      return { image: r.image, width: r.image.width, height: r.image.height, views: r.views, summary: `${r.summary}; ${note}`, renderer: 'software', note };
    };
    if (this.deps.setting() === 'software') return soft('Renderer setting');
    if (opts.softwareReason) return soft(opts.softwareReason);
    const global = poses?.frames.some((f) => [...f.pose.values()].some((b) => b.global));
    const unsupported = [s.silhouette && 'silhouette', s.labels && 'labels', s.bounds && 'bounds', req.previous && 'compare', global && 'rotation_global bones'].filter(Boolean);
    if (unsupported.length) return soft(`${unsupported.join(', ')} drawn by the software renderer only`);
    const webgl = this.deps.webgl;
    if (!webgl) return soft('Blockbench renderer not available');
    const posed = poses !== null;
    let why = webgl.unavailableReason(project, { posed });
    if (why) return soft(why);
    if (webgl.pendingTextures() > 0) {
      const wait = this.deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      const deadline = this.deps.textureTimeoutMs ?? 2000;
      for (let waited = 0; webgl.pendingTextures() > 0 && waited < deadline; waited += TEXTURE_POLL_MS) await wait(TEXTURE_POLL_MS);
      if (webgl.pendingTextures() > 0) return soft('textures were still loading');
      await wait(TEXTURE_POLL_MS); // let Blockbench's image onload handlers update the materials
      why = webgl.unavailableReason(project, { posed }); // the user may have switched tabs meanwhile
      if (why) return soft(why);
    }
    try {
      const out = renderWebGl(webgl, doc, req, s, poses);
      this.lastFallback = undefined;
      return out;
    } catch (e) {
      if (e instanceof BbmcpError) throw e;
      const blank = e instanceof BlankRenderError;
      // Duck-typed: errors thrown by Blockbench code may come from another realm.
      const err = e as { message?: unknown; stack?: unknown } | null;
      const message = err && typeof err.message === 'string' ? err.message : String(e);
      const key = `${blank ? 'blank' : 'error'}:${message}`;
      if (key !== this.lastFallback) {
        this.lastFallback = key;
        this.deps.onFallback?.({ reason: blank ? 'blank' : 'error', message, ...(err && typeof err.stack === 'string' ? { stack: err.stack } : {}) });
      }
      return soft(blank ? 'the Blockbench render was blank' : `Blockbench render failed: ${message}`);
    }
  }
}

// ------------------------------------------------------------------ WebGL path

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

function renderWebGl(webgl: NonNullable<RenderServiceDeps['webgl']>, doc: ModelDoc, req: RenderRequest, s: Settings, poses: RenderPoses | null): DesktopRenderResult {
  const only = req.onlyUuids ?? (req.only !== undefined ? refs(doc, req.only) : undefined);
  const onlySet = only ? new Set(only) : null;
  // One frame per animation time (posed views of the document), one unposed frame otherwise; every
  // frame shares the camera fit of their union, so the motion shows against a fixed frame.
  const frames: Array<{ label: string; pose: ReadonlyMap<string, BonePose> | undefined; fit: FitInput }> = poses
    ? poses.frames.map((f) => ({ label: f.label, pose: f.pose, fit: fitFromDoc(f.doc, onlySet) }))
    : [{ label: '', pose: undefined, fit: fitFromDoc(doc, onlySet) }];
  const fit = unionFit(frames.map((f) => f.fit));
  const highlighted = highlightedElements(doc, new Set(req.highlightUuids ?? refs(doc, req.highlight)), fit);
  if (req.uvTexture !== undefined && !doc.texture(req.uvTexture)) {
    throw new BbmcpError('NOT_FOUND', `No texture with uuid ${req.uvTexture}.`, { hint: 'Pass the uuid of one of the model textures.' });
  }
  const extras = (req.uvTexture !== undefined ? 1 : 0) + (req.reference ? 1 : 0);
  const tileCount = s.views.length * frames.length + extras;
  const layout = s.layout ?? (tileCount > 1 ? 'sheet' : 'single');
  const columns = frames.length > 1 && s.views.length > 1 ? s.views.length : undefined;
  const tile = layout === 'single' ? Math.min(s.size, s.maxEdge) : cellSize(s.size, tileCount, s.maxEdge, columns);
  const tag = (view: string, frameLabel: string) => (frameLabel ? `${view} ${frameLabel}` : view);

  const shots = webgl.session((capture) =>
    frames.flatMap((frame) =>
      s.views.map((view) => {
        const cam = makeViewCamera(view, s.projection, tile, tile, fit);
        const pose = frame.pose ? { pose: frame.pose } : {};
        const full = capture({ camera: cam, hide: fit.excluded, ...pose });
        const without = highlighted.length ? capture({ camera: cam, hide: [...fit.excluded, ...highlighted], ...pose }) : null;
        return { label: tag(view, frame.label), cam, full, without };
      }),
    ),
  );
  if (fit.elements > 0 && shots.every((sh) => isBlank(sh.full))) {
    throw new BlankRenderError(`all ${shots.length} view(s) came back empty for ${fit.elements} element(s)`);
  }
  const tiles = shots.map((sh) => ({ label: sh.label, image: composeTile(sh.cam, sh.full, sh.without, fit, s) }));

  let image: Image;
  const views: string[] = tiles.map((t) => t.label);
  const notes = ['renderer: Blockbench (WebGL)'];
  if (layout === 'single') {
    image = tiles[0]!.image;
  } else {
    const cells: SheetTile[] = [...tiles];
    if (req.uvTexture !== undefined) {
      // Drawn at its final cell size: a larger reference tile enlarges every cell, and its caption.
      const refEdge = req.reference ? [Math.max(req.reference.width, req.reference.height)] : [];
      const uvCell = sheetCellSize([tile, ...refEdge], cells.length + 1 + refEdge.length, { maxEdge: s.maxEdge, ...(columns ? { columns } : {}) });
      const uvOpts = { reserve: captionBox('uv', uvCell), ...(req.textures ? { textures: req.textures } : {}) };
      const uv = renderUvTile(doc, req.uvTexture, uvCell, uvOpts);
      cells.push({ label: 'uv', image: uv.image });
      views.push('uv');
      notes.push('uv tile: software UV overlay');
      if (uv.note) notes.push(uvTileNoteText(uv.note));
    }
    if (req.reference) {
      cells.push({ label: 'reference', image: req.reference });
      views.push('reference');
    }
    image = composeSheet(cells, { maxEdge: s.maxEdge, background: s.background === 'transparent' ? 'transparent' : s.backgroundColor, ...(columns ? { columns } : {}) });
  }
  const note = notes.join('; ');
  const summary = `${summaryOf(image, views, frames[0]!.fit, s)}${poses ? `, ${poseSummary(poses)}` : ''}`;
  return { image, width: image.width, height: image.height, views, summary: `${summary}; ${note}`, renderer: 'blockbench', note };
}

/** Union of several camera fits (bounds and points); counts and uuids of the first. */
function unionFit(fits: FitInput[]): FitInput {
  if (fits.length === 1) return fits[0]!;
  const first = fits[0]!;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const points: number[] = [];
  for (const f of fits) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, f.bounds.min[i]!);
      max[i] = Math.max(max[i]!, f.bounds.max[i]!);
    }
    for (const p of f.points) points.push(p);
  }
  return { ...first, bounds: { min, max }, points };
}

/** Background, floor grid, the capture (highlight-tinted), highlight outline and axis gizmo. */
function composeTile(cam: ViewCamera, full: Image, without: Image | null, fit: FitInput, s: Settings): Image {
  const tile = backgroundTile(cam.width, cam.height, s.background, s.backgroundColor);
  if (s.grid) drawFloorGrid(tile, cam, fit.bounds);
  const mask = without ? highlightMask(full, without) : null;
  if (mask) tintMasked(full, mask);
  compositeOver(tile, full);
  if (mask) outlineMasked(tile, mask);
  if (s.axes) drawAxisGizmo(tile, cam);
  return tile;
}

/** Rendered elements inside the highlight set (a highlighted group highlights its subtree). */
function highlightedElements(doc: ModelDoc, highlight: ReadonlySet<string>, fit: FitInput): string[] {
  if (!highlight.size) return [];
  const out = new Set<string>();
  const rendered = new Set(fit.uuids);
  const visit = (uuid: string, on: boolean): void => {
    const node = doc.getNode(uuid);
    const hl = on || highlight.has(uuid);
    if (hl && rendered.has(uuid)) out.add(uuid);
    for (const c of node.children) visit(c, hl);
  };
  for (const r of doc.roots()) visit(r, false);
  return [...out];
}

/** Same wording as the core summary ("4 views 1024x1024, 37 elements, bounds 16x24x16 px"). */
function summaryOf(image: Image, views: string[], fit: FitInput, s: Settings): string {
  const parts = [`${views.length} ${views.length === 1 ? 'view' : 'views'} ${image.width}x${image.height}`];
  parts.push(`${fit.elements} ${fit.elements === 1 ? 'element' : 'elements'}`);
  const b = fit.bounds;
  const r = (n: number) => String(Math.round(n * 100) / 100);
  parts.push(fit.elements ? `bounds ${r(b.max[0] - b.min[0])}x${r(b.max[1] - b.min[1])}x${r(b.max[2] - b.min[2])} px` : 'nothing to render');
  if (s.projection === 'perspective') parts.push('perspective');
  return parts.join(', ');
}

/** Core sheet cell size: square cells in `columns` (default ceil(sqrt(n))) columns, long edge ≤ maxEdge, ≥ 64 px. */
function cellSize(wanted: number, count: number, maxEdge: number, columns?: number): number {
  const cols = Math.max(1, columns ?? Math.ceil(Math.sqrt(count)));
  const rows = Math.max(1, Math.ceil(count / cols));
  return Math.max(RENDER_DEFAULTS.minViewSize, Math.min(wanted, Math.floor(maxEdge / Math.max(cols, rows))));
}

function refs(doc: ModelDoc, r: string | string[] | undefined): string[] {
  if (r === undefined) return [];
  return (Array.isArray(r) ? r : [r]).map((x) => doc.resolve(x));
}

/** Defaults and validation identical to core `renderModel` (same messages). */
function settingsOf(req: RenderRequest, poses: RenderPoses | null): Settings {
  const views = defaultRenderViews(req) as ViewName[];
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
  const s: Settings = {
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
  if (poses && poses.frames.length > 1 && req.previous) {
    throw new BbmcpError('INVALID_ARGUMENT', 'compare:"previous" poses one time only.', { hint: 'Pass one "time" with compare, or drop compare.' });
  }
  const tiles = views.length * (req.previous ? 2 : (poses?.frames.length ?? 1)) + (req.uvTexture !== undefined ? 1 : 0) + (req.reference ? 1 : 0);
  if (tiles > MAX_RENDER_TILES) {
    throw new BbmcpError('INVALID_ARGUMENT', `${tiles} tiles requested; at most ${MAX_RENDER_TILES} fit in one image.`, {
      hint: 'Pass fewer views or times (several times default to the iso view alone).',
    });
  }
  if (s.layout === 'single' && tiles > 1) {
    throw new BbmcpError('INVALID_ARGUMENT', `layout "single" renders one view, but ${tiles} tiles were requested.`, {
      hint: 'Use layout "sheet", or request one view without uv/reference/compare.',
    });
  }
  return s;
}

function checkInt(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BbmcpError('INVALID_ARGUMENT', `${name} must be an integer in [${min}, ${max}], got ${value}.`);
  }
}
