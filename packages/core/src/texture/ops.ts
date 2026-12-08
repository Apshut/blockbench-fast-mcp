/** texture_edit engine: applies texture ops atomically on a clone of the document. */
import { DEFAULT_PARSE_LIMITS, newTextureRecord } from '../bbmodel/index.js';
import { BbmcpError, revisionMismatch } from '../contract/errors.js';
import { LIMITS } from '../contract/common.js';
import { TextureOp, type TextureOpT } from '../contract/texture-ops.js';
import type { TextureEditOutputT } from '../contract/tools.js';
import type { ModelDoc } from '../doc/model-doc.js';
import {
  MAX_IMAGE_SIDE,
  blit,
  cloneImage,
  createImage,
  decodePng,
  decodeTextureImage,
  fillRect,
  formatColor,
  getPixel,
  parseColor,
  scaleNearest,
  setPixel,
  textureSourcePatch,
  type Image,
  type RGBA,
  type TextureImageOptions,
} from '../image/index.js';
import { makeRamp } from './ramp.js';

export interface TextureOpsOptions {
  /** Texture ref used by ops without `texture` (tool-level `texture`). Default: first texture. */
  defaultTexture?: string;
  /** If set and != doc.revision(): REVISION_MISMATCH before anything is applied. */
  ifRevision?: string;
  /**
   * Reads a PNG for import_png. The server passes a root-confined reader (headless: PathGuard +
   * size caps). Absent → import_png fails with WRONG_MODE.
   */
  readPng?: (path: string) => Uint8Array;
  /** Reader for external (non-embedded) textures, root-confined. */
  textures?: TextureImageOptions;
}

export interface TextureOpsResult {
  /** New document; input untouched. Edited textures are re-embedded as PNG data URLs (internal). */
  doc: ModelDoc;
  previousRevision: string;
  revision: string;
  applied: number;
  /** label → texture uuid (create / import_png with `as`). */
  labels: Record<string, string>;
  /** ramp name → colors "#rrggbb", darkest first. */
  ramps: Record<string, string[]>;
  /** Uuids of textures created or modified, in first-touch order. */
  touched: string[];
  changes: Array<{ index: number; op: TextureOpT['op']; summary: string }>;
}

/** Mutable state shared by the op handlers of one batch. */
interface Ctx {
  doc: ModelDoc;
  options: TextureOpsOptions;
  /** Working pixels of every texture read or written in this batch (flushed to the doc at the end). */
  images: Map<string, Image>;
  labels: Record<string, string>;
  ramps: Record<string, string[]>;
  touched: Set<string>;
}

const invalid = (message: string, hint?: string): BbmcpError => new BbmcpError('INVALID_OP', message, hint ? { hint } : {});

/**
 * Applies texture ops atomically (on a clone; first failure throws with `opIndex`).
 *
 * Normative behaviour:
 * - Texture resolution per op: op.texture ?? options.defaultTexture ?? first texture; "$label"
 *   resolves textures created earlier in the batch. No texture at all → NOT_FOUND with hint to
 *   use {op:"create"}.
 * - Colors: contract `Color`; "$ramp.N" resolves a ramp from an EARLIER op (N out of range →
 *   INVALID_OP). Drawing overwrites pixels (alpha included); no blending except `gradient` alpha
 *   interpolation.
 * - create: new texture via bbmodel `newTextureRecord`, uv size = project resolution; name made
 *   unique by appending _2, _3... if taken. resize: canvas or nearest scale; uv size unchanged.
 * - pixels: rows may differ in length; out-of-bounds pixels are clipped, and the result reports
 *   how many were clipped in the change summary. Unknown palette characters (other than "." and
 *   space) are errors that name the row and column.
 * - ramp: deterministic (see {@link makeRamp}). Draws nothing.
 * - Pixel sizes capped at LIMITS.maxTextureSide; decoded images capped by image/ MAX_IMAGE_SIDE.
 *
 * @throws BbmcpError REVISION_MISMATCH | INVALID_OP | NOT_FOUND | AMBIGUOUS | LIMIT_EXCEEDED | WRONG_MODE
 */
export function applyTextureOps(doc: ModelDoc, ops: TextureOpT[], options: TextureOpsOptions = {}): TextureOpsResult {
  const previousRevision = doc.revision();
  if (options.ifRevision !== undefined && options.ifRevision !== previousRevision) {
    throw revisionMismatch(previousRevision, options.ifRevision);
  }
  if (ops.length > LIMITS.maxOpsPerBatch) {
    throw new BbmcpError('LIMIT_EXCEEDED', `${ops.length} ops in one batch; the maximum is ${LIMITS.maxOpsPerBatch}.`);
  }
  const ctx: Ctx = { doc: doc.clone(), options, images: new Map(), labels: {}, ramps: {}, touched: new Set() };
  const changes: TextureOpsResult['changes'] = [];
  ops.forEach((raw, index) => {
    try {
      // Re-parse against the contract so raw callers (desktop adapter, tests) get the zod defaults
      // and malformed ops fail with INVALID_OP instead of producing NaN coordinates.
      const parsed = TextureOp.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new BbmcpError(issue?.code === 'too_big' ? 'LIMIT_EXCEEDED' : 'INVALID_OP', `${String((raw as { op?: unknown } | null)?.op ?? 'op')}: ${issue ? `${issue.path.join('.') || 'op'}: ${issue.message}` : 'invalid op'}.`);
      }
      const op = parsed.data;
      changes.push({ index, op: op.op, summary: applyOne(ctx, op) });
    } catch (e) {
      throw e instanceof BbmcpError ? e.withOpIndex(index) : e;
    }
  });
  for (const uuid of ctx.touched) {
    const img = ctx.images.get(uuid);
    if (img) ctx.doc.updateTexture(uuid, textureSourcePatch(img));
  }
  return {
    doc: ctx.doc,
    previousRevision,
    revision: ctx.doc.revision(),
    applied: ops.length,
    labels: ctx.labels,
    ramps: ctx.ramps,
    touched: [...ctx.touched],
    changes,
  };
}

/** Builds the texture_edit structuredContent (without file/project); ids are short ids. */
export function buildTextureEditOutput(result: TextureOpsResult, opts: { dryRun: boolean }): Omit<TextureEditOutputT, 'file' | 'project'> {
  const { doc } = result;
  const created: Record<string, string> = {};
  for (const [label, uuid] of Object.entries(result.labels)) created[label] = doc.shortId(uuid);
  const textures = result.touched.flatMap((uuid) => {
    const t = doc.texture(uuid);
    return t ? [{ id: t.id, name: t.name, width: t.width, height: t.height, uv_width: t.uvWidth, uv_height: t.uvHeight }] : [];
  });
  const out: Omit<TextureEditOutputT, 'file' | 'project'> = {
    revision: result.revision,
    previous_revision: result.previousRevision,
    dry_run: opts.dryRun,
    applied: result.applied,
    created,
    textures,
    changes: ((l) => (l.length <= 100 ? l : [...l.slice(0, 100), `(+${l.length - 100} more)`]))(result.changes.map((c) => `#${c.index} ${c.op}: ${c.summary}`)),
  };
  if (Object.keys(result.ramps).length) out.ramps = result.ramps;
  return out;
}

// ---------------------------------------------------------------------------------------------

function applyOne(ctx: Ctx, op: TextureOpT): string {
  switch (op.op) {
    case 'create': return opCreate(ctx, op);
    case 'resize': return opResize(ctx, op);
    case 'import_png': return opImportPng(ctx, op);
    case 'delete': return opDelete(ctx, op);
    case 'set': return opSet(ctx, op);
    case 'fill': return opFill(ctx, op);
    case 'rect': return opRect(ctx, op);
    case 'line': return opLine(ctx, op);
    case 'outline': return opOutline(ctx, op);
    case 'pixels': return opPixels(ctx, op);
    case 'gradient': return opGradient(ctx, op);
    case 'ramp': return opRamp(ctx, op);
  }
}

/** Resolves the target texture of an op and returns its working image (decoded once per batch). */
function target(ctx: Ctx, ref: string | undefined): { uuid: string; img: Image; name: string } {
  const { doc } = ctx;
  const chosen = ref ?? ctx.options.defaultTexture;
  let uuid: string;
  if (chosen !== undefined) uuid = doc.resolveTexture(chosen, ctx.labels);
  else {
    const first = doc.textures()[0];
    if (!first) {
      throw new BbmcpError('NOT_FOUND', 'The model has no textures.', { hint: 'Create one first with {op:"create", name, width, height}.' });
    }
    uuid = first.uuid;
  }
  return { uuid, img: workingImage(ctx, uuid), name: doc.texture(uuid)!.name };
}

/** Like {@link target} but without decoding pixels (property-only ops work on external textures too). */
function targetInfo(ctx: Ctx, ref: string | undefined): { uuid: string; name: string } {
  const chosen = ref ?? ctx.options.defaultTexture;
  const uuid = chosen !== undefined ? ctx.doc.resolveTexture(chosen, ctx.labels) : ctx.doc.textures()[0]?.uuid;
  if (!uuid) throw new BbmcpError('NOT_FOUND', 'The model has no textures.', { hint: 'Create one first with {op:"create", name, width, height}.' });
  return { uuid, name: ctx.doc.texture(uuid)!.name };
}

function workingImage(ctx: Ctx, uuid: string): Image {
  const cached = ctx.images.get(uuid);
  if (cached) return cached;
  const info = ctx.doc.texture(uuid)!;
  const decoded = decodeTextureImage(info.data, ctx.options.textures);
  if (!decoded.image) {
    throw invalid(`Cannot edit texture "${info.name}": ${decoded.message}`, 'Re-create it with {op:"create"} or replace it with {op:"import_png", replace}.');
  }
  const img = cloneImage(decoded.image);
  ctx.images.set(uuid, img);
  return img;
}

function markTouched(ctx: Ctx, uuid: string): void {
  ctx.touched.add(uuid);
}

function checkSide(what: string, w: number, h: number): void {
  const max = LIMITS.maxTextureSide;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > max || h > max) {
    throw new BbmcpError('LIMIT_EXCEEDED', `${what} size ${w}x${h} is invalid: each side must be an integer from 1 to ${max}.`);
  }
}

const RAMP_REF = /^\$([A-Za-z_][A-Za-z0-9_]*)\.(\d+)$/;

/** Resolves a contract Color ("#hex", "transparent" or "$ramp.N") to RGBA. */
function color(ctx: Ctx, value: string): RGBA {
  const m = RAMP_REF.exec(value);
  if (!m) return parseColor(value);
  const ramp = ctx.ramps[m[1]!];
  if (!ramp) {
    throw invalid(`Unknown ramp "${m[1]}" in color "${value}".`, 'Define it first with {op:"ramp", as:"' + m[1] + '", base} earlier in the same batch.');
  }
  const tone = ramp[Number(m[2])];
  if (tone === undefined) throw invalid(`Color "${value}": ramp "${m[1]}" has tones 0..${ramp.length - 1}.`);
  return parseColor(tone);
}

function uniqueName(doc: ModelDoc, requested: string): string {
  const base = requested.replace(/\.png$/i, '');
  const taken = new Set(doc.textures().map((t) => t.name));
  let name = `${base}.png`;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}.png`;
  return name;
}

function nextTextureId(doc: ModelDoc): string {
  const used = new Set(doc.textures().map((t) => t.data.id));
  let n = doc.textures().length;
  while (used.has(String(n))) n++;
  return String(n);
}

function addTexture(ctx: Ctx, name: string, img: Image, label: string | undefined): string {
  if (label !== undefined && label in ctx.labels) throw invalid(`Label "${label}" is already used in this batch.`);
  // Same cap as the parser: a saved file with more textures could not be loaded again.
  const maxTextures = DEFAULT_PARSE_LIMITS.maxTextures;
  if (ctx.doc.textures().length >= maxTextures) {
    throw new BbmcpError('LIMIT_EXCEEDED', `The model already has ${maxTextures} textures, the maximum.`, {
      hint: 'Delete a texture you no longer need with {op:"delete"} first.',
    });
  }
  const res = ctx.doc.resolution;
  const rec = newTextureRecord(uniqueName(ctx.doc, name), {
    width: img.width,
    height: img.height,
    uvWidth: res.width,
    uvHeight: res.height,
    id: nextTextureId(ctx.doc),
  });
  const uuid = ctx.doc.addTexture(rec);
  ctx.images.set(uuid, img);
  markTouched(ctx, uuid);
  if (label !== undefined) ctx.labels[label] = uuid;
  return uuid;
}

const describe = (name: string, img: Image): string => `"${name}" (${img.width}x${img.height})`;

// ---------------------------------------------------------------------------------------------

function opCreate(ctx: Ctx, op: Extract<TextureOpT, { op: 'create' }>): string {
  checkSide('Texture', op.width, op.height);
  const img = createImage(op.width, op.height, op.fill === undefined ? [0, 0, 0, 0] : color(ctx, op.fill));
  const uuid = addTexture(ctx, op.name, img, op.as);
  return `created ${describe(ctx.doc.texture(uuid)!.name, img)}${op.fill ? ` filled ${op.fill}` : ''}`;
}

/** delete: removes a texture; face indices are remapped (faces on it become unassigned). */
function opDelete(ctx: Ctx, op: Extract<TextureOpT, { op: 'delete' }>): string {
  const uuid = ctx.doc.resolveTexture(op.texture, ctx.labels);
  const name = ctx.doc.texture(uuid)!.name;
  let faces = 0;
  const index = ctx.doc.textureIndex(uuid);
  for (const n of ctx.doc.elements()) {
    for (const f of Object.values((n.data as { faces?: Record<string, { texture?: unknown }> }).faces ?? {})) if (f.texture === index) faces++;
  }
  ctx.doc.removeTexture(uuid);
  ctx.images.delete(uuid);
  ctx.touched.delete(uuid);
  for (const [k, v] of Object.entries(ctx.labels)) if (v === uuid) delete ctx.labels[k];
  return `deleted "${name}"${faces ? ` (${faces} face${faces === 1 ? '' : 's'} lost their texture)` : ''}`;
}

/** set: texture properties (name, particle, Java namespace/folder). */
function opSet(ctx: Ctx, op: Extract<TextureOpT, { op: 'set' }>): string {
  const t = targetInfo(ctx, op.texture);
  const parts: string[] = [];
  const patch: Record<string, unknown> = {};
  if (op.name !== undefined) {
    const name = /\.png$/i.test(op.name) ? op.name : `${op.name}.png`;
    const clash = ctx.doc.textures().find((x) => x.uuid !== t.uuid && x.name.toLowerCase() === name.toLowerCase());
    if (clash) throw invalid(`Another texture is already named "${name}".`);
    patch['name'] = name;
    parts.push(`name "${name}"`);
  }
  if (op.particle !== undefined) {
    if (op.particle) for (const x of ctx.doc.textures()) if (x.uuid !== t.uuid && x.data.particle) ctx.doc.updateTexture(x.uuid, { particle: false });
    patch['particle'] = op.particle;
    parts.push(`particle ${op.particle}`);
  }
  if (op.namespace !== undefined) {
    patch['namespace'] = op.namespace;
    parts.push(`namespace "${op.namespace}"`);
  }
  if (op.folder !== undefined) {
    patch['folder'] = op.folder.replace(/^\/+|\/+$/g, '');
    parts.push(`folder "${patch['folder']}"`);
  }
  if (!parts.length) throw invalid('set needs at least one of name, particle, namespace, folder.');
  ctx.doc.updateTexture(t.uuid, patch);
  markTouched(ctx, t.uuid);
  return `set "${t.name}": ${parts.join(', ')}`;
}

function opResize(ctx: Ctx, op: Extract<TextureOpT, { op: 'resize' }>): string {
  const t = target(ctx, op.texture);
  checkSide('Texture', op.width, op.height);
  const before = `${t.img.width}x${t.img.height}`;
  let next: Image;
  if (op.mode === 'scale') next = scaleNearest(t.img, op.width, op.height);
  else {
    next = createImage(op.width, op.height);
    const dx = op.anchor === 'center' ? Math.floor((op.width - t.img.width) / 2) : 0;
    const dy = op.anchor === 'center' ? Math.floor((op.height - t.img.height) / 2) : 0;
    blit(next, t.img, dx, dy);
  }
  ctx.images.set(t.uuid, next);
  markTouched(ctx, t.uuid);
  return `resized "${t.name}" ${before} -> ${op.width}x${op.height} (${op.mode}${op.mode === 'canvas' ? `, ${op.anchor}` : ''})`;
}

function opImportPng(ctx: Ctx, op: Extract<TextureOpT, { op: 'import_png' }>): string {
  const read = ctx.options.readPng;
  if (!read) {
    throw new BbmcpError('WRONG_MODE', 'import_png is not available: this server provided no PNG reader.', {
      hint: 'Use {op:"pixels"} to paint the texture instead.',
    });
  }
  const img = decodePng(read(op.path));
  // Same cap as create/resize (contract LIMITS.maxTextureSide); MAX_IMAGE_SIDE still guards decoding.
  const cap = Math.min(MAX_IMAGE_SIDE, LIMITS.maxTextureSide);
  if (img.width > cap || img.height > cap) {
    throw new BbmcpError('LIMIT_EXCEEDED', `PNG "${op.path}" is ${img.width}x${img.height}; the maximum is ${cap} px per side.`, {
      hint: 'Downscale the image first, or import a smaller crop.',
    });
  }
  if (op.replace !== undefined) {
    const uuid = ctx.doc.resolveTexture(op.replace, ctx.labels);
    if (op.as !== undefined) {
      if (op.as in ctx.labels) throw invalid(`Label "${op.as}" is already used in this batch.`);
      ctx.labels[op.as] = uuid;
    }
    ctx.images.set(uuid, img);
    markTouched(ctx, uuid);
    return `replaced "${ctx.doc.texture(uuid)!.name}" with ${op.path} (${img.width}x${img.height})`;
  }
  const fileName = op.path.split(/[\\/]/).pop() ?? op.path;
  const uuid = addTexture(ctx, op.name ?? fileName, img, op.as);
  return `imported ${op.path} as ${describe(ctx.doc.texture(uuid)!.name, img)}`;
}

interface Region { x: number; y: number; w: number; h: number }

/** Clips an optional region to the image; throws if nothing remains. */
function region(img: Image, r: { x?: number; y?: number; w?: number; h?: number }): Region {
  const x = r.x ?? 0, y = r.y ?? 0;
  const w = r.w ?? img.width - x, h = r.h ?? img.height - y;
  const x0 = Math.max(0, x), y0 = Math.max(0, y);
  const x1 = Math.min(img.width, x + w), y1 = Math.min(img.height, y + h);
  if (x1 <= x0 || y1 <= y0) {
    throw invalid(`Region x=${x} y=${y} w=${w} h=${h} is outside the ${img.width}x${img.height} texture.`);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

const regionText = (r: Region): string => `[${r.x},${r.y} ${r.w}x${r.h}]`;

function opFill(ctx: Ctx, op: Extract<TextureOpT, { op: 'fill' }>): string {
  const t = target(ctx, op.texture);
  const r = region(t.img, op);
  fillRect(t.img, r.x, r.y, r.w, r.h, color(ctx, op.color));
  markTouched(ctx, t.uuid);
  return `filled ${regionText(r)} of "${t.name}" with ${op.color}`;
}

function opRect(ctx: Ctx, op: Extract<TextureOpT, { op: 'rect' }>): string {
  const t = target(ctx, op.texture);
  const r = region(t.img, op);
  const c = color(ctx, op.color);
  if (op.filled) fillRect(t.img, op.x, op.y, op.w, op.h, c);
  else {
    const { x, y, w, h } = op;
    fillRect(t.img, x, y, w, 1, c);
    fillRect(t.img, x, y + h - 1, w, 1, c);
    fillRect(t.img, x, y, 1, h, c);
    fillRect(t.img, x + w - 1, y, 1, h, c);
  }
  markTouched(ctx, t.uuid);
  return `${op.filled ? 'filled' : 'outlined'} rect ${regionText(r)} on "${t.name}" with ${op.color}`;
}

function opLine(ctx: Ctx, op: Extract<TextureOpT, { op: 'line' }>): string {
  const t = target(ctx, op.texture);
  const c = color(ctx, op.color);
  let [x, y] = op.from;
  const [x1, y1] = op.to;
  // Bresenham walks every step, so its cost grows with the coordinates: the schema bounds them,
  // and this re-check covers callers that bypass schema validation (SEC-4).
  if (![x, y, x1, y1].every((v) => Number.isInteger(v) && Math.abs(v) <= LIMITS.maxPixelCoord)) {
    throw invalid(`Line coordinates must be integers within ±${LIMITS.maxPixelCoord}.`);
  }
  const dx = Math.abs(x1 - x), dy = -Math.abs(y1 - y);
  const sx = x < x1 ? 1 : -1, sy = y < y1 ? 1 : -1;
  let err = dx + dy;
  let drawn = 0;
  for (;;) {
    if (x >= 0 && y >= 0 && x < t.img.width && y < t.img.height) {
      setPixel(t.img, x, y, c);
      drawn++;
    }
    if (x === x1 && y === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
  if (drawn === 0) throw invalid(`Line ${op.from} -> ${op.to} is entirely outside the ${t.img.width}x${t.img.height} texture.`);
  markTouched(ctx, t.uuid);
  return `line ${op.from[0]},${op.from[1]} -> ${op.to[0]},${op.to[1]} on "${t.name}" with ${op.color}`;
}

function opOutline(ctx: Ctx, op: Extract<TextureOpT, { op: 'outline' }>): string {
  const t = target(ctx, op.texture);
  const r = region(t.img, op);
  const c = color(ctx, op.color);
  const src = cloneImage(t.img);
  let drawn = 0;
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      if (getPixel(src, x, y)[3] === 0) continue;
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]] as const) {
        if (nx < 0 || ny < 0 || nx >= src.width || ny >= src.height) continue;
        if (getPixel(src, nx, ny)[3] !== 0) continue;
        setPixel(t.img, nx, ny, c);
        drawn++;
      }
    }
  }
  markTouched(ctx, t.uuid);
  return `outlined opaque pixels in ${regionText(r)} of "${t.name}" with ${op.color} (${drawn} pixel writes)`;
}

/** Characters that leave a pixel unchanged when they are not defined in the palette. */
const TRANSPARENT_KEYS = new Set(['.', ' ']);

function opPixels(ctx: Ctx, op: Extract<TextureOpT, { op: 'pixels' }>): string {
  const t = target(ctx, op.texture);
  const palette = new Map<string, RGBA>();
  for (const [key, value] of Object.entries(op.palette)) {
    if ([...key].length !== 1) throw invalid(`Palette key "${key}" must be exactly one character.`);
    palette.set(key, color(ctx, value));
  }
  const x0 = op.x, y0 = op.y;
  let painted = 0, clipped = 0, skipped = 0;
  op.rows.forEach((row, ry) => {
    [...row].forEach((ch, rx) => {
      const c = palette.get(ch);
      if (!c) {
        if (TRANSPARENT_KEYS.has(ch)) { skipped++; return; }
        throw invalid(
          `rows[${ry}], column ${rx}: character "${ch}" is not in the palette.`,
          `Palette keys: ${[...palette.keys()].join(' ') || '(none)'}. Use "." or a space to leave a pixel unchanged.`,
        );
      }
      const x = x0 + rx, y = y0 + ry;
      if (x < 0 || y < 0 || x >= t.img.width || y >= t.img.height) { clipped++; return; }
      setPixel(t.img, x, y, c);
      painted++;
    });
  });
  if (painted === 0 && clipped > 0) {
    throw invalid(`All ${clipped} pixels of the "pixels" op fall outside the ${t.img.width}x${t.img.height} texture (origin ${x0},${y0}).`);
  }
  markTouched(ctx, t.uuid);
  return `painted ${painted} pixels on "${t.name}" at ${x0},${y0}${clipped ? `, ${clipped} clipped outside the texture` : ''}`;
}

/** Premultiplied-alpha linear interpolation of two colors. */
function lerpColor(a: RGBA, b: RGBA, t: number): RGBA {
  const alpha = a[3] + (b[3] - a[3]) * t;
  if (alpha <= 0) return [0, 0, 0, 0];
  const wa = a[3] * (1 - t), wb = b[3] * t;
  const ch = (i: 0 | 1 | 2) => Math.round((a[i] * wa + b[i] * wb) / (wa + wb));
  return [ch(0), ch(1), ch(2), Math.round(alpha)];
}

function opGradient(ctx: Ctx, op: Extract<TextureOpT, { op: 'gradient' }>): string {
  const t = target(ctx, op.texture);
  const r = region(t.img, op);
  const from = color(ctx, op.from), to = color(ctx, op.to);
  // The ramp spans the REQUESTED region (as for fill/rect); only the writes are clipped to the
  // image, so a region hanging over an edge shows the matching part of the ramp.
  const reqX = op.x ?? 0, reqY = op.y ?? 0;
  const reqW = op.w ?? t.img.width - reqX, reqH = op.h ?? t.img.height - reqY;
  const span = (n: number) => Math.max(1, n - 1);
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      const gx = r.x - reqX + x, gy = r.y - reqY + y;
      let f: number;
      if (op.direction === 'vertical') f = gy / span(reqH);
      else if (op.direction === 'horizontal') f = gx / span(reqW);
      else f = (gx + gy) / (span(reqW) + span(reqH));
      if (op.steps !== undefined) f = Math.min(op.steps - 1, Math.floor(f * op.steps)) / (op.steps - 1);
      setPixel(t.img, r.x + x, r.y + y, lerpColor(from, to, f));
    }
  }
  markTouched(ctx, t.uuid);
  return `${op.direction} gradient ${op.from} -> ${op.to}${op.steps ? ` in ${op.steps} bands` : ''} over ${regionText(r)} of "${t.name}"`;
}

function opRamp(ctx: Ctx, op: Extract<TextureOpT, { op: 'ramp' }>): string {
  const [r, g, b, a] = color(ctx, op.base);
  if (a === 0) throw invalid('A ramp needs an opaque base color, not "transparent".');
  const colors = makeRamp(formatColor([r, g, b, 255]), op.tones, op.hue_shift, op.contrast);
  ctx.ramps[op.as] = colors;
  return `ramp "${op.as}" ${colors.join(' ')}`;
}
