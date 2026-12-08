/**
 * Headless implementations of the shared tool contract (core/contract `TOOLS`). Every handler goes
 * through the ModelStore (and so through the PathGuard): nothing outside --root is read or written.
 * Stateless: everything lives in files; the store's parse cache can be dropped at any time.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BbmcpError,
  TEMPLATE_FORMAT,
  animationId,
  animationTracksText,
  applyAnimationOps,
  applyOps,
  applyTextureOps,
  buildAnimationEditOutput,
  buildEditOutput,
  buildTextureEditOutput,
  bytesToBase64,
  createFromTemplate,
  decodePng,
  encodePng,
  exportBedrock,
  exportBedrockAnimation,
  exportJava,
  animationLine,
  formatOutline,
  importBedrock,
  importBedrockAnimation,
  importJava,
  inspectModel,
  previewTimes,
  renderModel,
  renderThumb,
  resolveAnimation,
  editHighlight,
  scaleNearest,
  texturePreview,
  validateModel,
  type AnimationEditInputT,
  type AnimationEditOutputT,
  type AppControlInputT,
  type ExportResult,
  type Image,
  type ImportResult,
  type ModelConvertInputT,
  type ModelCreateInputT,
  type ModelDoc,
  type ModelEditInputT,
  type ModelHistoryInputT,
  type ModelInspectInputT,
  type ModelRenderInputT,
  type ModelValidateInputT,
  type RenderRequest,
  type TextureEditInputT,
  type TextureImageOptions,
  type ToolHandlers,
  type ToolResultLike,
} from '@bbmcp/core';
import type { LoadedModel, ModelStore, PathGuard } from '@bbmcp/core/node';
import { defaultLaunchEnv, defaultSpawner, findBlockbench, type LaunchEnv, type Spawner } from './launcher.js';
import type { HeadlessOptions } from './options.js';

type Content = ToolResultLike['content'][number];

/** Everything the handlers need. Built once per process by `createHeadlessContext`. */
export interface HeadlessContext {
  readonly options: HeadlessOptions;
  readonly guard: PathGuard;
  readonly store: ModelStore;
  /** Bytes cap for files read outside the store (import_png reader, list peeks). */
  readonly maxFileBytes: number;
  /** Injected for tests; default: real environment and a detached, shell-less spawn. */
  readonly launch?: { env?: LaunchEnv; spawner?: Spawner };
}

/** Largest inline JSON returned by model_convert inline:true (contract maxResultSizeChars is 200 000). */
const MAX_INLINE_JSON_CHARS = 150_000;
/** Warning lines echoed in model_edit text (all of them stay in structuredContent). */
const MAX_WARNING_LINES = 15;
const PREVIEW_EDGE = 256;

export function createHeadlessHandlers(ctx: HeadlessContext): ToolHandlers {
  const queued = fileQueue(ctx);
  return {
    model_list: (input: { glob: string; limit: number; cursor?: string }) => modelList(ctx, input),
    model_create: (input: ModelCreateInputT) => modelCreate(ctx, input),
    model_inspect: (input: ModelInspectInputT) => modelInspect(ctx, input),
    model_edit: (input: ModelEditInputT) => queued(input, () => modelEdit(ctx, input)),
    texture_edit: (input: TextureEditInputT) => queued(input, () => textureEdit(ctx, input)),
    animation_edit: (input: AnimationEditInputT) => queued(input, () => animationEdit(ctx, input)),
    model_render: (input: ModelRenderInputT) => modelRender(ctx, input),
    model_validate: (input: ModelValidateInputT) => modelValidate(ctx, input),
    // Importing animations rewrites the target model: queued like the other read-modify-write tools.
    model_convert: (input: ModelConvertInputT) =>
      input.action === 'import' && input.format === 'bedrock_animation' ? queued(input, () => modelConvert(ctx, input)) : modelConvert(ctx, input),
    model_history: (input: ModelHistoryInputT) => queued(input, () => modelHistory(ctx, input)),
    app_control: (input: AppControlInputT) => appControl(ctx, input),
  };
}

/**
 * Per-file queue for the read-modify-write tools (agent-UX F5). Agents send independent calls in
 * parallel; two edits of the same file would otherwise both load revision A and the second save
 * would fail its revision check. Calls on the same canonical file now run one after another, so a
 * call without if_revision always applies to the latest state. Holds no session state (the map
 * empties as calls finish); the store's own revision check still catches other processes.
 */
function fileQueue(ctx: HeadlessContext) {
  const tails = new Map<string, Promise<unknown>>();
  return async <T>(input: { file?: string; if_revision?: string }, run: () => Promise<T>): Promise<T> => {
    let key: string;
    try {
      key = await ctx.guard.resolveRead(requireFile(input));
    } catch {
      return run(); // the handler reports the path error itself
    }
    const previous = tails.get(key) ?? Promise.resolve();
    const mine = previous.then(run, run).catch((e: unknown) => {
      // Another process wrote the file between our read and our save: when the caller gave no
      // if_revision, resending the same call is the right fix.
      if (e instanceof BbmcpError && e.code === 'REVISION_MISMATCH' && !input.if_revision) {
        throw new BbmcpError('REVISION_MISMATCH', `${e.message} The file was changed by someone else during this call.`, {
          hint: 'Retry the same call unchanged.',
        });
      }
      throw e;
    });
    const tail = mine.catch(() => undefined);
    tails.set(key, tail);
    try {
      return await mine;
    } finally {
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/** "28 ops: fill, 24 line, 2 rect" (history labels of texture batches). */
function opCounts(ops: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const o of ops) counts.set(o, (counts.get(o) ?? 0) + 1);
  const parts = [...counts].map(([o, n]) => (n > 1 ? `${n} ${o}` : o));
  return `${ops.length} op${ops.length === 1 ? '' : 's'}: ${parts.join(', ')}`;
}

// ================================================================== addressing

/** Headless addresses models by `file` (required); `project` is ignored. */
export function requireFile(input: { file?: string }): string {
  if (!input.file) {
    throw new BbmcpError('INVALID_ARGUMENT', 'This headless server needs "file" to know which model to use.', {
      hint: 'Pass "file": a .bbmodel path relative to the root (see model_list).',
    });
  }
  return input.file;
}

async function load(ctx: HeadlessContext, input: { file?: string }): Promise<LoadedModel> {
  return ctx.store.load(requireFile(input));
}

/** Root-confined reader for external (non-embedded) textures of a loaded model. */
function texturesOf(ctx: HeadlessContext, loaded: LoadedModel): TextureImageOptions {
  const read = ctx.store.externalTextureReader(loaded.abs);
  return { readExternal: (tex) => read(tex as { path?: string; relative_path?: string }) };
}

// ================================================================== model_list

async function modelList(ctx: HeadlessContext, input: { glob: string; limit: number; cursor?: string }): Promise<ToolResultLike> {
  const page = await ctx.store.list(input.glob, input.limit, input.cursor);
  const models = await Promise.all(
    page.files.map(async (f) => {
      const head = await peekModel(ctx, f.rel);
      return { file: f.rel, name: head.name ?? baseName(f.rel), format: head.format ?? 'unknown', bytes: f.bytes, modified: f.modified };
    }),
  );
  const text = models.length
    ? [`${models.length} model(s)${page.nextCursor ? ' (more: pass next_cursor)' : ''}:`, ...models.map((m) => `${m.file} (${m.format}, ${m.bytes} B)`)].join('\n')
    : `No file matches "${input.glob}" under the ${ctx.guard.roots.length > 1 ? 'roots' : 'root'}. Create one with model_create.`;
  return result(text, { models, ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}) });
}

/** Reads the first 8 KiB of a model to get its name and format without parsing the whole file. */
async function peekModel(ctx: HeadlessContext, rel: string): Promise<{ name?: string; format?: string }> {
  try {
    const abs = await ctx.guard.resolveRead(rel);
    const fd = openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, n).toString('utf8');
      const format = /"model_format"\s*:\s*"([^"]{1,64})"/.exec(head)?.[1];
      const afterMeta = head.indexOf('}', head.indexOf('"meta"'));
      const nameMatch = /"name"\s*:\s*"((?:[^"\\]|\\.){0,200})"/.exec(afterMeta > 0 ? head.slice(afterMeta) : head);
      let name: string | undefined;
      if (nameMatch) {
        try {
          name = JSON.parse(`"${nameMatch[1]}"`) as string;
        } catch {
          name = undefined;
        }
      }
      return { ...(name ? { name } : {}), ...(format ? { format } : {}) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return {};
  }
}

// ================================================================== model_create

async function modelCreate(ctx: HeadlessContext, input: ModelCreateInputT): Promise<ToolResultLike> {
  const file = ensureExt(requireFile(input), '.bbmodel');
  const name = input.name ?? baseName(file);
  const doc = createFromTemplate(input.template, {
    name,
    ...(input.texture_size !== undefined ? { textureSize: input.texture_size } : {}),
    texture: input.texture,
  });
  const saved = await ctx.store.save(file, doc, { createOnly: !input.overwrite, summary: `model_create ${input.template}` });
  const outline = formatOutline(doc);
  const out = {
    file: saved.rel,
    revision: saved.revision,
    format: TEMPLATE_FORMAT[input.template],
    template: input.template,
    outline,
    textures: textureSummaries(doc),
  };
  const text = `Created ${saved.rel} (${input.template}, ${doc.resolution.width}x${doc.resolution.height} texture space), revision ${saved.revision}.\n${outline}`;
  return result(text, out);
}

// ================================================================== model_inspect

async function modelInspect(ctx: HeadlessContext, input: ModelInspectInputT): Promise<ToolResultLike> {
  const loaded = await load(ctx, input);
  const out = { file: loaded.rel, ...inspectModel(loaded.doc, input) };
  const c = out.counts;
  const head = `${out.name} (${out.format}) ${loaded.rel} revision ${out.revision}: ${c.groups} groups, ${c.cubes} cubes, ${c.meshes} meshes, ${c.textures} textures${out.next_cursor ? `; more nodes: pass cursor "${out.next_cursor}"` : ''}`;
  // detail "full": the nodes go in the text channel too (compact JSON), for clients that only read text.
  const body = out.outline ?? (out.nodes ? JSON.stringify(out.nodes) : '');
  if (input.detail === 'animations') return result([head, animationTracksText(out.animations)].join('\n'), out);
  const anims = animationLine(out.animations);
  return result([head, ...(anims ? [anims] : []), ...(body ? [body] : [])].join('\n'), out);
}

// ================================================================== model_edit

async function modelEdit(ctx: HeadlessContext, input: ModelEditInputT): Promise<ToolResultLike> {
  const loaded = await load(ctx, input);
  const res = applyOps(loaded.doc, input.ops, { ...(input.if_revision ? { ifRevision: input.if_revision } : {}), validate: input.validate });
  const out = buildEditOutput(res, { dryRun: input.dry_run });
  if (!input.dry_run) {
    const summary = `model_edit: ${res.changes[0]?.summary ?? `${input.ops.length} ops`}${res.changes.length > 1 ? ` (+${res.changes.length - 1} more)` : ''}`;
    const saved = await ctx.store.save(loaded.rel, res.doc, { ifRevision: loaded.revision, summary: summary.slice(0, 200) });
    out.revision = saved.revision;
  }
  const structured = { file: loaded.rel, ...out };
  const warnLines = out.warnings.slice(0, MAX_WARNING_LINES).map((w) => `${w.severity} ${w.rule}${w.path ? ` ${w.path}` : ''}: ${w.message}${w.suggested_ops ? ` fix: ${JSON.stringify(w.suggested_ops)}` : ''}`);
  const hidden = Math.max(0, out.warnings.length - MAX_WARNING_LINES) + (out.warnings_omitted ?? 0);
  if (hidden) warnLines.push(`(+${hidden} more warnings; structuredContent lists ${out.warnings.length}, model_validate lists all)`);
  const b = out.bounds;
  const text = [
    `${input.dry_run ? 'Dry run: would apply' : 'Applied'} ${out.applied} op(s) to ${loaded.rel}; revision ${out.revision}.`,
    ...out.changes,
    ...(Object.keys(out.created).length ? [`Created: ${Object.entries(out.created).map(([k, v]) => `${k}=${v}`).join(', ')}`] : []),
    ...(b ? [`Bounds: ${fmtVec(b.min)} -> ${fmtVec(b.max)} (size ${fmtVec(b.size)} px)`] : []),
    ...(out.lints === 'disabled' ? [] : [`Lints: ${out.warnings.length} warning(s)${out.lints === 'ran' ? '' : ` (${out.lints})`}`]),
    ...warnLines,
  ].join('\n');
  const content: Content[] = [{ type: 'text', text }];
  const mode = input.render ?? ctx.options.renderDefault ?? 'thumb';
  if (mode !== 'none') {
    const textures = texturesOf(ctx, loaded);
    content.push(
      ...imageOrNote(() =>
        mode === 'thumb'
          ? renderThumb(res.doc, { highlightUuids: editHighlight(res.doc, res.touched), textures }).image
          : renderModel(res.doc, { highlightUuids: editHighlight(res.doc, res.touched), textures }).image,
      ),
    );
  }
  return { content, structuredContent: structured };
}

// ================================================================== texture_edit

async function textureEdit(ctx: HeadlessContext, input: TextureEditInputT): Promise<ToolResultLike> {
  const loaded = await load(ctx, input);
  const textures = texturesOf(ctx, loaded);
  const res = applyTextureOps(loaded.doc, input.ops, {
    ...(input.texture ? { defaultTexture: input.texture } : {}),
    ...(input.if_revision ? { ifRevision: input.if_revision } : {}),
    readPng: (p) => readConfinedSync(ctx, p),
    textures,
  });
  const out = buildTextureEditOutput(res, { dryRun: input.dry_run });
  if (!input.dry_run) {
    const saved = await ctx.store.save(loaded.rel, res.doc, { ifRevision: loaded.revision, summary: `texture_edit: ${opCounts(input.ops.map((o) => o.op))}${res.changes.length === 1 ? ` (${res.changes[0]!.summary})` : ''}`.slice(0, 200) });
    out.revision = saved.revision;
  }
  const ramps = Object.entries(out.ramps ?? {}).map(([k, v]) => `ramp ${k}: ${v.join(' ')}`);
  const content: Content[] = [
    {
      type: 'text',
      text: [`${input.dry_run ? 'Dry run: would apply' : 'Applied'} ${out.applied} texture op(s) to ${loaded.rel}; revision ${out.revision}.`, ...out.changes, ...ramps].join('\n'),
    },
  ];
  const previewUuid = res.touched[0] ?? res.doc.textures()[0]?.uuid;
  if (input.preview && previewUuid) {
    content.push(...imageOrNote(() => texturePreview(res.doc, previewUuid, { uvOverlay: input.uv_overlay, textures })));
  }
  return { content, structuredContent: { file: loaded.rel, ...out } };
}

// ================================================================== animation_edit

async function animationEdit(ctx: HeadlessContext, input: AnimationEditInputT): Promise<ToolResultLike> {
  const loaded = await load(ctx, input);
  const res = applyAnimationOps(loaded.doc, input.ops, {
    ...(input.if_revision ? { ifRevision: input.if_revision } : {}),
    ...(input.animation ? { defaultAnimation: input.animation } : {}),
  });
  const out = buildAnimationEditOutput(res, { dryRun: input.dry_run });
  if (!input.dry_run) {
    const summary = `animation_edit: ${res.changes[0] ?? `${input.ops.length} ops`}${res.changes.length > 1 ? ` (+${res.changes.length - 1} more)` : ''}`;
    const saved = await ctx.store.save(loaded.rel, res.doc, { ifRevision: loaded.revision, summary: summary.slice(0, 200) });
    out.revision = saved.revision;
  }
  const head = `${input.dry_run ? 'Dry run: would apply' : 'Applied'} ${out.applied} animation op(s) to ${loaded.rel}; revision ${out.revision}.`;
  const content: Content[] = [{ type: 'text', text: animationEditText(head, out) }];
  const last = res.touched[res.touched.length - 1];
  if (input.preview && last) {
    const textures = texturesOf(ctx, loaded);
    const ref = animationId(last);
    const times = previewTimes(resolveAnimation(res.doc, ref));
    content.push({ type: 'text', text: `Frames of "${out.animations[out.animations.length - 1]!.name}" (iso) at ${times.join(', ')} s:` });
    content.push(...imageOrNote(() => renderModel(res.doc, { animation: ref, time: times, views: ['iso'], size: 256, max_edge: 512, axes: false, textures }).image));
  }
  return { content, structuredContent: { file: loaded.rel, ...out } };
}

/** Text of an animation_edit result: head line, changes, tracks of each edited animation, warnings. */
function animationEditText(head: string, out: AnimationEditOutputT): string {
  return [
    head,
    ...out.changes,
    ...(out.removed?.length ? [`Deleted: ${out.removed.join(', ')}`] : []),
    ...(out.animations.length ? [animationTracksText(out.animations)] : []),
    ...out.warnings.slice(0, MAX_WARNING_LINES).map((w) => `${w.severity} ${w.rule}: ${w.message}`),
    ...(out.warnings.length > MAX_WARNING_LINES ? [`(+${out.warnings.length - MAX_WARNING_LINES} more warnings)`] : []),
  ].join('\n');
}

// ================================================================== model_render

async function modelRender(ctx: HeadlessContext, input: ModelRenderInputT): Promise<ToolResultLike> {
  const loaded = await load(ctx, input);
  const doc = loaded.doc;
  const req: RenderRequest = { ...renderOptions(input), textures: texturesOf(ctx, loaded) };
  if (input.highlight) req.highlightUuids = resolveRefs(doc, input.highlight);
  if (input.only) req.onlyUuids = resolveRefs(doc, input.only);
  if (input.uv !== undefined) {
    const uuid = input.uv === true ? doc.textures()[0]?.uuid : doc.resolveTexture(input.uv);
    if (!uuid) throw new BbmcpError('NOT_FOUND', 'The model has no texture for the UV view.', { hint: 'Create one with texture_edit {op:"create"}.' });
    req.uvTexture = uuid;
  }
  if (input.reference) req.reference = decodePng(await ctx.store.readFile(input.reference));
  if (input.compare === 'previous') req.previous = await previousRevision(ctx, loaded);
  const r = renderModel(doc, req);
  return {
    content: [
      { type: 'text', text: `${loaded.rel} revision ${doc.revision()}: ${r.summary}` },
      { type: 'image', data: bytesToBase64(encodePng(r.image)), mimeType: 'image/png' },
    ],
    structuredContent: { file: loaded.rel, revision: doc.revision(), summary: r.summary, width: r.width, height: r.height, views: r.views },
  };
}

/** The newest history snapshot whose revision differs from the current one. */
async function previousRevision(ctx: HeadlessContext, loaded: LoadedModel): Promise<ModelDoc> {
  const entries = await ctx.store.history(loaded.rel, 50);
  const prev = entries.find((e) => e.revision !== loaded.revision);
  if (!prev) {
    throw new BbmcpError('INVALID_ARGUMENT', `${loaded.rel} has no previous revision in its history.`, {
      hint: 'compare:"previous" needs at least one saved edit (model_edit / texture_edit) of this file.',
    });
  }
  return ctx.store.snapshot(loaded.rel, prev.revision);
}

type RenderInputLike = Partial<
  Pick<
    ModelRenderInputT,
    'views' | 'layout' | 'projection' | 'size' | 'max_edge' | 'background' | 'background_color' | 'grid' | 'axes' | 'bounds' | 'labels' | 'silhouette' | 'animation' | 'time'
  >
>;

function renderOptions(input: RenderInputLike): RenderRequest {
  const req: RenderRequest = {};
  const keys = ['views', 'layout', 'projection', 'size', 'max_edge', 'background', 'background_color', 'grid', 'axes', 'bounds', 'labels', 'silhouette', 'animation', 'time'] as const;
  for (const k of keys) if (input[k] !== undefined) (req as Record<string, unknown>)[k] = input[k];
  return req;
}

// ================================================================== model_validate

async function modelValidate(ctx: HeadlessContext, input: ModelValidateInputT): Promise<ToolResultLike> {
  const loaded = await load(ctx, input);
  const doc = loaded.doc;
  const out = validateModel(doc, {
    format: input.format,
    ...(input.java_version ? { javaVersion: input.java_version } : {}),
    ...(input.rules ? { rules: input.rules } : {}),
    ...(input.scope ? { scope: resolveRefs(doc, input.scope) } : {}),
    minSeverity: input.min_severity,
    limit: input.limit,
  });
  const text = [
    `${out.ok ? 'OK' : 'Problems found'} in ${loaded.rel}: ${out.counts.error} errors, ${out.counts.warning} warnings, ${out.counts.info} info (${out.format} rules).`,
    ...out.issues.map((i) => `${i.severity} ${i.rule}${i.path ? ` ${i.path}` : ''}: ${i.message}${i.suggested_ops ? ` fix: ${JSON.stringify(i.suggested_ops)}` : ''}`),
    ...(out.truncated ? [`(more issues: raise "limit")`] : []),
  ].join('\n');
  return result(text, { file: loaded.rel, ...out });
}

// ================================================================== model_convert

async function modelConvert(ctx: HeadlessContext, input: ModelConvertInputT): Promise<ToolResultLike> {
  return input.action === 'import' ? convertImport(ctx, input) : convertExport(ctx, input);
}

interface Planned {
  abs: string;
  bytes: Uint8Array;
  kind: 'model' | 'texture' | 'image' | 'bbmodel' | 'animation';
  mimeType: string;
}

async function convertExport(ctx: HeadlessContext, input: ModelConvertInputT): Promise<ToolResultLike> {
  const loaded = await load(ctx, input);
  const doc = loaded.doc;
  const textures = texturesOf(ctx, loaded);
  const base = { file: loaded.rel, revision: doc.revision(), action: 'export' as const, format: input.format };
  const stem = dirAndStem(loaded.rel).stem;

  if (input.format === 'png') {
    if (!input.inline && input.out !== undefined && !input.out.toLowerCase().endsWith('.png')) {
      throw new BbmcpError('INVALID_ARGUMENT', `A png export "out" must be a .png file (got "${input.out}").`, { hint: `For example "${stem}_render.png".` });
    }
    const r = renderModel(doc, { ...renderOptions(input.render ?? {}), textures });
    const png = encodePng(r.image);
    if (input.inline) {
      return {
        content: [{ type: 'text', text: r.summary }, { type: 'image', data: bytesToBase64(png), mimeType: 'image/png' }],
        structuredContent: { ...base, written: [], lossy: [] },
      };
    }
    const target = await ctx.guard.resolveWrite(input.out ?? `${stem}_render.png`);
    // resolveWrite follows links inside the root: a "x.png" link to a model must not get PNG bytes either.
    if (!target.toLowerCase().endsWith('.png')) {
      throw new BbmcpError('INVALID_ARGUMENT', `A png export "out" must be a .png file ("${input.out ?? ''}" leads to "${ctx.guard.toRelative(target)}").`, { hint: `For example "${stem}_render.png".` });
    }
    const plan: Planned[] = [{ abs: target, bytes: png, kind: 'image', mimeType: 'image/png' }];
    const written = await writePlanned(ctx, plan, input.overwrite);
    return {
      content: [{ type: 'text', text: `Wrote ${written[0]!.path} (${r.summary}).` }, ...links(plan, r.summary), preview(r.image)],
      structuredContent: { ...base, written, lossy: [] },
    };
  }
  if (input.format === 'bedrock_animation') return exportAnimations(ctx, input, loaded, base, stem);
  if (input.format !== 'java_block' && input.format !== 'java_item' && input.format !== 'bedrock_geometry') {
    throw new BbmcpError('INVALID_ARGUMENT', `Cannot export format "${String(input.format)}".`);
  }

  const exported: ExportResult =
    input.format === 'bedrock_geometry'
      ? exportBedrock(doc, { ...(input.identifier ? { identifier: input.identifier } : {}), textures })
      : exportJava(doc, { kind: input.format === 'java_item' ? 'item' : 'block', ...(input.java_version ? { javaVersion: input.java_version } : {}), textures });
  const lossyText = exported.lossy.map((l) => `lossy ${l.step}: ${l.detail}`);
  if (input.inline) {
    const size = JSON.stringify(exported.json).length;
    if (size > MAX_INLINE_JSON_CHARS) {
      throw new BbmcpError('LIMIT_EXCEEDED', `The exported JSON is ${size} characters, too large to return inline.`, {
        hint: 'Call again without inline: the files are written inside the root and returned as resource links.',
      });
    }
    const tex = exported.textures.length ? [`(${exported.textures.length} texture PNG(s) not included inline; export without inline to write them)`] : [];
    return result([`Exported ${input.format} inline from ${loaded.rel}.`, ...lossyText, ...tex].join('\n'), { ...base, written: [], lossy: exported.lossy, json: exported.json });
  }

  const defaultExt = input.format === 'bedrock_geometry' ? '.geo.json' : '.json';
  const outRel = input.out ?? `${stem}${defaultExt}`;
  if (!outRel.toLowerCase().endsWith('.json')) {
    throw new BbmcpError('INVALID_ARGUMENT', `Export "out" must be a .json file (got "${outRel}").`, { hint: `For example "${stem}${defaultExt}".` });
  }
  const modelAbs = await ctx.guard.resolveWrite(outRel);
  const outDir = dirAndStem(ctx.guard.toRelative(modelAbs)).dir;
  const plan: Planned[] = [{ abs: modelAbs, bytes: new TextEncoder().encode(JSON.stringify(exported.json, null, 2) + '\n'), kind: 'model', mimeType: 'application/json' }];
  for (const t of exported.textures) {
    plan.push({ abs: await ctx.guard.resolveWrite(joinRel(outDir, t.fileName)), bytes: t.png, kind: 'texture', mimeType: 'image/png' });
  }
  const written = await writePlanned(ctx, plan, input.overwrite);
  return {
    content: [{ type: 'text', text: [`Exported ${input.format} from ${loaded.rel}: ${written.map((w) => w.path).join(', ')}.`, ...lossyText].join('\n') }, ...links(plan)],
    structuredContent: { ...base, written, lossy: exported.lossy },
  };
}

/** bedrock_animation export: `<model>.animation.json` (or `out`) through the guard, or inline JSON. */
async function exportAnimations(
  ctx: HeadlessContext,
  input: ModelConvertInputT,
  loaded: LoadedModel,
  base: { file: string; revision: string; action: 'export'; format: ModelConvertInputT['format'] },
  stem: string,
): Promise<ToolResultLike> {
  const exported = exportBedrockAnimation(loaded.doc, input.animations ? { animations: input.animations } : {});
  if (!exported.animations.length) {
    throw new BbmcpError('NOT_FOUND', `${loaded.rel} has no animation to export.`, {
      hint:
        loaded.doc.format === 'java_block'
          ? 'Java block/item models have no animation mode, so there is nothing to export; use a Bedrock or generic model.'
          : 'Create some with animation_edit {ops:[{op:"create_animation", ...}]}, import some with model_convert {action:"import", format:"bedrock_animation", source:"<file>.animation.json"}, or animate the model in Blockbench.',
    });
  }
  const lossyText = exported.lossy.map((l) => `lossy ${l.step}: ${l.detail}`);
  const names = `${exported.animations.length} animation(s): ${exported.animations.join(', ')}`;
  if (input.inline) {
    const size = JSON.stringify(exported.json).length;
    if (size > MAX_INLINE_JSON_CHARS) {
      throw new BbmcpError('LIMIT_EXCEEDED', `The exported JSON is ${size} characters, too large to return inline.`, {
        hint: 'Call again without inline: the file is written inside the root and returned as a resource link.',
      });
    }
    return result([`Exported ${names} inline from ${loaded.rel}.`, ...lossyText].join('\n'), {
      ...base,
      written: [],
      lossy: exported.lossy,
      json: exported.json,
      animations: exported.animations,
    });
  }
  const outRel = input.out ?? `${stem}.animation.json`;
  if (!outRel.toLowerCase().endsWith('.json')) {
    throw new BbmcpError('INVALID_ARGUMENT', `Export "out" must be a .json file (got "${outRel}").`, { hint: `For example "${stem}.animation.json".` });
  }
  const plan: Planned[] = [
    {
      abs: await ctx.guard.resolveWrite(outRel),
      bytes: new TextEncoder().encode(JSON.stringify(exported.json, null, 2) + '\n'),
      kind: 'animation',
      mimeType: 'application/json',
    },
  ];
  const written = await writePlanned(ctx, plan, input.overwrite);
  return {
    content: [{ type: 'text', text: [`Exported ${names} from ${loaded.rel} to ${written[0]!.path}.`, ...lossyText].join('\n') }, ...links(plan)],
    structuredContent: { ...base, written, lossy: exported.lossy, animations: exported.animations },
  };
}

/**
 * bedrock_animation import: adds (or replaces) the animations of `source` in the model `file`,
 * saved as a new revision (history snapshot first). Bones map to groups by name.
 */
async function importAnimations(ctx: HeadlessContext, input: ModelConvertInputT): Promise<ToolResultLike> {
  if (!input.source) {
    throw new BbmcpError('INVALID_ARGUMENT', 'bedrock_animation import needs "source" (the .animation.json to read) and "file" (the model that receives the animations).');
  }
  if (input.out) {
    throw new BbmcpError('INVALID_ARGUMENT', '"out" is not used by bedrock_animation import: the animations are added to the model "file".', {
      hint: 'Drop "out"; model_history can restore the previous revision.',
    });
  }
  const loaded = await load(ctx, input);
  const sourceAbs = await ctx.guard.resolveRead(input.source);
  const sourceRel = ctx.guard.toRelative(sourceAbs);
  const json = await readJson(ctx, sourceRel);
  // Blockbench remembers each animation's source file; a relative path resolves against the model's folder.
  const path = relative(dirname(loaded.abs), sourceAbs).replace(/\\/g, '/');
  const res = importBedrockAnimation(json, loaded.doc, {
    ...(input.animations ? { animations: input.animations } : {}),
    mode: input.animation_mode,
    path,
  });
  if (!res.animations.length) {
    throw new BbmcpError('NOT_FOUND', `${sourceRel} contains no animation to import.`, { hint: 'The file needs an "animations" object with at least one entry.' });
  }
  const saved = await ctx.store.save(loaded.rel, res.doc, {
    ifRevision: loaded.revision,
    summary: `model_convert: imported ${res.animations.length} animation(s) from ${sourceRel}`.slice(0, 200),
  });
  const added = res.animations.filter((n) => !res.replaced.includes(n));
  const text = [
    `Imported ${res.animations.length} animation(s) from ${sourceRel} into ${saved.rel}; revision ${saved.revision}.`,
    ...(added.length ? [`Added: ${added.join(', ')}`] : []),
    ...(res.replaced.length ? [`Replaced: ${res.replaced.join(', ')}`] : []),
    ...res.lossy.map((l) => `lossy ${l.step}: ${l.detail}`),
  ].join('\n');
  return {
    content: [{ type: 'text', text }, { type: 'resource_link', uri: pathToFileURL(loaded.abs).href, name: baseFileName(saved.rel), mimeType: 'application/json' }],
    structuredContent: {
      file: saved.rel,
      revision: saved.revision,
      action: 'import',
      format: input.format,
      written: [{ path: saved.rel, kind: 'bbmodel', bytes: saved.bytes }],
      lossy: res.lossy,
      animations: res.animations,
      replaced: res.replaced,
    },
  };
}

/** Parses a JSON file inside the root. @throws PARSE_ERROR */
async function readJson(ctx: HeadlessContext, rel: string): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(await ctx.store.readFile(rel)));
  } catch (e) {
    if (e instanceof BbmcpError) throw e;
    throw new BbmcpError('PARSE_ERROR', `${rel} is not valid JSON.`);
  }
}

async function convertImport(ctx: HeadlessContext, input: ModelConvertInputT): Promise<ToolResultLike> {
  if (input.format === 'bedrock_animation') return importAnimations(ctx, input);
  if (input.format !== 'java_block' && input.format !== 'java_item' && input.format !== 'bedrock_geometry') {
    throw new BbmcpError('INVALID_ARGUMENT', `Cannot import format "${input.format}".`, { hint: 'Import supports java_block (also java_item), bedrock_geometry and bedrock_animation.' });
  }
  if (!input.source) throw new BbmcpError('INVALID_ARGUMENT', 'Import needs "source": the JSON file to read (inside the root).');
  const sourceAbs = await ctx.guard.resolveRead(input.source);
  const sourceRel = ctx.guard.toRelative(sourceAbs);
  const json = await readJson(ctx, sourceRel);
  const { dir, leaf } = dirAndStem(sourceRel);
  const name = leaf;
  let imported: ImportResult;
  if (input.format === 'bedrock_geometry') {
    const texture = await bedrockTextureFor(ctx, json, dir, leaf);
    imported = importBedrock(json, { name, ...(input.identifier ? { identifier: input.identifier } : {}), ...(texture ? { texture } : {}) });
  } else {
    imported = importJava(json, { name, textures: await javaTextureFiles(ctx, json, dir, sourceAbs) });
  }
  const outRel = ensureExt(input.out ?? joinRel(dir, `${leaf}.bbmodel`), '.bbmodel');
  const saved = await ctx.store.save(outRel, imported.doc, { createOnly: !input.overwrite, summary: `imported from ${sourceRel}` });
  const abs = await ctx.guard.resolveRead(saved.rel);
  const lines = formatOutline(imported.doc).split('\n');
  const text = [
    `Imported ${sourceRel} into ${saved.rel}, revision ${saved.revision}.`,
    ...imported.lossy.map((l) => `lossy ${l.step}: ${l.detail}`),
    ...lines.slice(0, 40),
    ...(lines.length > 40 ? [`(+${lines.length - 40} more lines: model_inspect)`] : []),
  ].join('\n');
  return {
    content: [{ type: 'text', text }, { type: 'resource_link', uri: pathToFileURL(abs).href, name: baseFileName(saved.rel), mimeType: 'application/json' }],
    structuredContent: {
      file: saved.rel,
      revision: saved.revision,
      action: 'import',
      format: input.format,
      written: [{ path: saved.rel, kind: 'bbmodel', bytes: saved.bytes }],
      lossy: imported.lossy,
    },
  };
}

/**
 * The PNG for an imported Bedrock geometry (the format has no texture reference), next to the
 * file: <stem>.png, then <identifier without "geometry.">.png, then, as model_convert export names
 * PNGs after the texture, the only PNG of the folder (fidelity F3: export then import round trip).
 */
async function bedrockTextureFor(ctx: HeadlessContext, json: unknown, dir: string, leaf: string): Promise<Uint8Array | undefined> {
  const names = [leaf, leaf.replace(/\.geo$/i, '')];
  const geos = json && typeof json === 'object' ? (json as Record<string, unknown>)['minecraft:geometry'] : undefined;
  if (Array.isArray(geos)) {
    for (const g of geos) {
      const id = (g as { description?: { identifier?: unknown } } | null)?.description?.identifier;
      if (typeof id === 'string') names.push(id.replace(/^geometry\./, '').split(':')[0]!);
    }
  }
  for (const n of [...new Set(names)]) {
    if (!n || /[\\/]/.test(n)) continue;
    const bytes = await tryRead(ctx, joinRel(dir, `${n}.png`));
    if (bytes) return bytes;
  }
  try {
    const pngs = readdirSync(await ctx.guard.resolveRead(dir || '.')).filter((f) => /\.png$/i.test(f));
    if (pngs.length === 1) return await tryRead(ctx, joinRel(dir, pngs[0]!));
  } catch {
    /* unreadable folder: import without texture */
  }
  return undefined;
}

/**
 * PNG bytes for the texture links of a Java model, looked up inside the root: next to the JSON
 * (<name>.png, <link path>.png), and in the resource-pack layout
 * (assets/<ns>/models/... -> assets/<ns>/textures/<link path>.png). Keyed by link, as importJava expects.
 * Every candidate stays in the source's own root: the resource-pack base is found on the
 * root-relative folder (a whole "models" segment), never on the displayed "@name/" path, and a
 * link with a ".." segment is not looked up (FUNC-MR-2).
 */
async function javaTextureFiles(ctx: HeadlessContext, json: unknown, dir: string, sourceAbs: string): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const raw = json && typeof json === 'object' ? (json as Record<string, unknown>)['textures'] : undefined;
  if (!raw || typeof raw !== 'object') return out;
  const { root, rel } = ctx.guard.locate(sourceAbs);
  const relDirs = rel.split('/').slice(0, -1);
  const modelsAt = relDirs.lastIndexOf('models');
  const assetsBase = modelsAt >= 0 ? relDirs.slice(0, modelsAt).join('/') : undefined;
  // Links such as "ns0:x" and "ns1:x" resolve to one PNG: each resolved file is read once, keyed by
  // its real path (realpath gives the on-disk case, so two links differing only by case share a key
  // exactly when they name one file). Each link still becomes its own texture, embedded as base64 in
  // the saved .bbmodel, which the file cap bounds: stop as soon as the links would embed more than
  // that, before importJava builds one data URL per link (40 links to a 28 MiB PNG took 1.5 GB).
  const byPath = new Map<string, Uint8Array | undefined>();
  let embedded = 0;
  for (const value of Object.values(raw as Record<string, unknown>)) {
    const link = typeof value === 'string' ? value : value && typeof value === 'object' && typeof (value as { sprite?: unknown }).sprite === 'string' ? (value as { sprite: string }).sprite : undefined;
    if (!link || link.startsWith('#') || out[link]) continue;
    const path = (link.includes(':') ? link.slice(link.indexOf(':') + 1) : link).replace(/\\/g, '/');
    if (path.split('/').includes('..')) continue;
    const leaf = path.split('/').pop() ?? path;
    const candidates = [joinRel(dir, `${leaf}.png`), joinRel(dir, `${path}.png`)];
    if (assetsBase !== undefined) candidates.push(ctx.guard.toDisplay(root, joinRel(assetsBase, `textures/${path}.png`)));
    for (const c of candidates) {
      let key = c;
      try {
        key = await ctx.guard.resolveRead(c);
      } catch {
        /* unresolvable: tryRead below reports "no texture" */
      }
      let bytes: Uint8Array | undefined;
      if (byPath.has(key)) bytes = byPath.get(key);
      else {
        bytes = await tryRead(ctx, c);
        byPath.set(key, bytes);
      }
      if (bytes) {
        embedded += bytes.length;
        if (Math.ceil(embedded / 3) * 4 > ctx.maxFileBytes) {
          throw new BbmcpError('LIMIT_EXCEEDED', `The texture links of this model would embed more than ${ctx.maxFileBytes} bytes of PNG data (base64) in the .bbmodel, over the file cap.`, {
            hint: 'Import a model with fewer or smaller textures, or raise --max-file-mb.',
          });
        }
        out[link] = bytes;
        break;
      }
    }
  }
  return out;
}

/** Best-effort read of a texture candidate: a missing, refused or unaddressable path means "no texture". */
async function tryRead(ctx: HeadlessContext, rel: string): Promise<Uint8Array | undefined> {
  try {
    return await ctx.store.readFile(rel);
  } catch (e) {
    if (e instanceof BbmcpError && (e.code === 'FILE_NOT_FOUND' || e.code === 'PATH_OUTSIDE_ROOT' || e.code === 'INVALID_ARGUMENT')) return undefined;
    throw e;
  }
}

/** Checks every target first (FILE_EXISTS before anything is written), then writes atomically. */
async function writePlanned(ctx: HeadlessContext, plan: Planned[], overwrite: boolean): Promise<Array<{ path: string; kind: Planned['kind']; bytes: number }>> {
  // Two targets that differ only by case are one file on Windows/macOS: the second write would silently replace the first.
  const seen = new Map<string, string>();
  for (const p of plan) {
    const key = p.abs.toLowerCase();
    const rel = ctx.guard.toRelative(p.abs);
    const first = seen.get(key);
    if (first !== undefined) {
      throw new BbmcpError('INVALID_ARGUMENT', `${first} and ${rel} are the same file on case-insensitive file systems; nothing was written.`, {
        hint: 'Use another "out", or rename one of the textures.',
      });
    }
    seen.set(key, rel);
  }
  if (!overwrite) {
    const existing = plan.filter((p) => existsSync(p.abs));
    if (existing.length) {
      throw new BbmcpError('FILE_EXISTS', `${existing.map((p) => ctx.guard.toRelative(p.abs)).join(', ')} already exist(s).`, { hint: 'Pass overwrite: true, or another "out".' });
    }
  }
  const written: Array<{ path: string; kind: Planned['kind']; bytes: number }> = [];
  for (const p of plan) {
    // overwrite:false goes down to the store, which checks and writes under one per-file lock: two parallel exports
    // to one target cannot both pass (the check above only gives the early, nothing-written FILE_EXISTS).
    const w = await ctx.store.writeFile(ctx.guard.toRelative(p.abs), p.bytes, { overwrite });
    written.push({ path: w.rel, kind: p.kind, bytes: w.bytes });
  }
  return written;
}

function links(plan: Planned[], description?: string): Content[] {
  return plan.map((p) => ({
    type: 'resource_link' as const,
    uri: pathToFileURL(p.abs).href,
    name: baseFileName(p.abs),
    mimeType: p.mimeType,
    ...(description ? { description } : {}),
  }));
}

/** Small inline preview (long edge <= 256 px) of an image written to disk. */
function preview(img: Image): Content {
  const long = Math.max(img.width, img.height);
  const small = long > PREVIEW_EDGE ? scaleNearest(img, Math.max(1, Math.round((img.width * PREVIEW_EDGE) / long)), Math.max(1, Math.round((img.height * PREVIEW_EDGE) / long))) : img;
  return { type: 'image', data: bytesToBase64(encodePng(small)), mimeType: 'image/png' };
}

// ================================================================== model_history

async function modelHistory(ctx: HeadlessContext, input: ModelHistoryInputT): Promise<ToolResultLike> {
  const file = requireFile(input);
  if (input.action === 'revert') {
    if (!input.revision) throw new BbmcpError('INVALID_ARGUMENT', 'revert needs "revision".', { hint: 'Pick one from model_history {action:"list"}.' });
    const r = await ctx.store.revert(file, input.revision);
    const rel = ctx.guard.toRelative(await ctx.guard.resolveRead(file));
    const from = r.revertedFrom === 'none' || r.revertedFrom === 'unreadable' ? undefined : r.revertedFrom;
    return result(`Reverted ${rel} to ${r.revision}${from ? ` (was ${from}; that state is in the history too)` : ''}.`, {
      file: rel,
      revision: r.revision,
      action: 'revert',
      ...(from ? { reverted_from: from } : {}),
    });
  }
  // The history matters most when the current file is damaged, so an unreadable file does not stop
  // the listing (D-FIX-HISTORY-CORRUPT).
  let loaded: { rel: string; revision: string } | undefined;
  let unreadable: string | undefined;
  let deleted = false;
  let rel: string | undefined;
  try {
    loaded = await ctx.store.load(file);
  } catch (e) {
    if (!(e instanceof BbmcpError)) throw e;
    if (e.code === 'FILE_NOT_FOUND') {
      // A deleted model keeps its snapshots: list them (store.history rethrows when there are none).
      deleted = true;
      rel = ctx.guard.toRelative(await ctx.guard.resolveMissing(file));
      unreadable = 'the file no longer exists';
    } else if (e.code === 'PARSE_ERROR' || e.code === 'LIMIT_EXCEEDED') {
      unreadable = e.message;
    } else throw e;
  }
  rel = loaded?.rel ?? rel ?? ctx.guard.toRelative(await ctx.guard.resolveRead(file));
  const entries = await ctx.store.history(rel, input.limit);
  const revisions = entries.map((e) => ({ revision: e.revision, time: e.time, ...(e.summary ? { summary: e.summary } : {}), bytes: e.bytes }));
  const head = loaded
    ? `${rel}: current revision ${loaded.revision}; ${revisions.length} earlier revision(s) in .bbmcp/history (newest first).`
    : `${rel}: the current file is ${deleted ? 'missing (deleted or renamed)' : `unreadable (${unreadable})`}; ${revisions.length} earlier revision(s) in .bbmcp/history (newest first). Revert to one with model_history {action:"revert", revision} to ${deleted ? 'write the file back' : 'restore it'}.`;
  const text = [head, ...revisions.map((r) => `${r.revision} ${r.time}${r.summary ? ` ${r.summary}` : ''}`)].join('\n');
  return result(text, {
    file: rel,
    ...(loaded ? { revision: loaded.revision } : { note: unreadable }),
    action: 'list',
    revisions,
  });
}

// ================================================================== app_control

async function appControl(ctx: HeadlessContext, input: AppControlInputT): Promise<ToolResultLike> {
  switch (input.action) {
    case 'open_in_desktop': {
      const file = requireFile(input);
      const abs = await ctx.guard.resolveRead(file);
      const rel = ctx.guard.toRelative(abs);
      if (!/\.(bbmodel|json)$/i.test(abs)) {
        throw new BbmcpError('INVALID_ARGUMENT', `${rel} is not a model file.`, { hint: 'open_in_desktop opens .bbmodel (or model .json) files.' });
      }
      const env = ctx.launch?.env ?? defaultLaunchEnv();
      const exe = findBlockbench(env, ctx.options.blockbenchPath);
      let pid: number | undefined;
      try {
        pid = (ctx.launch?.spawner ?? defaultSpawner)(exe, [abs]).pid;
      } catch (e) {
        throw new BbmcpError('IO_ERROR', `Could not start Blockbench: ${e instanceof Error ? e.message : String(e)}`);
      }
      return result(`Opening ${rel} in Blockbench (${exe}).`, {
        action: 'open_in_desktop',
        ok: true,
        message: `Opened ${rel} in Blockbench.`,
        file: rel,
        info: { executable: exe, ...(pid !== undefined ? { pid } : {}) },
      });
    }
    case 'project_info': {
      const loaded = await load(ctx, input);
      const doc = loaded.doc;
      const info = {
        name: doc.name,
        format: doc.format,
        box_uv: doc.boxUv,
        resolution: doc.resolution,
        counts: doc.counts(),
        bytes: loaded.size,
        modified: new Date(loaded.mtimeMs).toISOString(),
        read_only: ctx.guard.readOnly,
      };
      return result(`${loaded.rel}: ${doc.name} (${doc.format}) revision ${loaded.revision}, ${loaded.size} bytes.`, {
        action: 'project_info',
        ok: true,
        message: 'Project info.',
        file: loaded.rel,
        revision: loaded.revision,
        info,
      });
    }
    default: {
      const alt: Record<string, string> = {
        select: 'Use model_render with "highlight" to point at nodes.',
        frame: 'Use model_render with "only" or "highlight" to focus on nodes.',
        save: 'Headless saves every model_edit / texture_edit automatically.',
        save_as: 'Use model_convert to export, or model_create for a new file.',
      };
      throw new BbmcpError('WRONG_MODE', `app_control "${input.action}" needs the Blockbench desktop plugin; this is the headless server.`, {
        hint: `${alt[input.action] ?? ''} To work in the app, use app_control {action:"open_in_desktop"}.`.trim(),
      });
    }
  }
}

// ================================================================== helpers

function result(text: string, structured: Record<string, unknown>): ToolResultLike {
  return { content: [{ type: 'text', text }], structuredContent: structured };
}

/** Renders an image, or a text note when rendering fails (a failed render never fails an applied edit). */
function imageOrNote(render: () => Image): Content[] {
  try {
    return [{ type: 'image', data: bytesToBase64(encodePng(render())), mimeType: 'image/png' }];
  } catch (e) {
    return [{ type: 'text', text: `(image unavailable: ${e instanceof Error ? e.message : String(e)})` }];
  }
}

function resolveRefs(doc: ModelDoc, refs: string | string[]): string[] {
  return (Array.isArray(refs) ? refs : [refs]).map((r) => doc.resolve(r));
}

function textureSummaries(doc: ModelDoc) {
  return doc.textures().map((t) => ({ id: t.id, name: t.name, width: t.width, height: t.height, uv_width: t.uvWidth, uv_height: t.uvHeight }));
}

/** Synchronous root-confined PNG reader for texture_edit import_png. */
function readConfinedSync(ctx: HeadlessContext, userPath: string): Uint8Array {
  const abs = ctx.guard.resolveReadSync(userPath);
  const st = statSync(abs);
  if (!st.isFile()) throw new BbmcpError('INVALID_ARGUMENT', `${ctx.guard.toRelative(abs)} is not a regular file.`, { hint: 'import_png needs the path of a .png file.' });
  const size = st.size;
  if (size > ctx.maxFileBytes) {
    throw new BbmcpError('LIMIT_EXCEEDED', `${ctx.guard.toRelative(abs)} is ${size} bytes; the limit is ${ctx.maxFileBytes}.`, { hint: 'Use a smaller file or raise --max-file-mb.' });
  }
  return readFileSync(abs);
}

function fmtVec(v: readonly number[]): string {
  return `[${v.map((n) => Math.round(n * 1000) / 1000).join(', ')}]`;
}

function baseFileName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

function baseName(file: string): string {
  return baseFileName(file).replace(/\.(bbmodel|geo\.json|json)$/i, '') || 'model';
}

function ensureExt(file: string, ext: string): string {
  return file.toLowerCase().endsWith(ext) ? file : file + ext;
}

/** "a/b/c.bbmodel" -> {dir: "a/b", stem: "a/b/c", leaf: "c"}; dir "" at the root. */
function dirAndStem(rel: string): { dir: string; stem: string; leaf: string } {
  const norm = rel.replace(/\\/g, '/');
  const i = norm.lastIndexOf('/');
  const dir = i < 0 ? '' : norm.slice(0, i);
  const stem = norm.replace(/\.(bbmodel|geo\.json|json)$/i, '');
  return { dir, stem, leaf: baseName(norm) };
}

function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}
