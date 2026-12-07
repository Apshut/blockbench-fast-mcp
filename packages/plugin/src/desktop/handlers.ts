/**
 * Desktop implementations of the shared tool contract (core/contract `TOOLS`). Every model tool
 * compiles the live project to a `ModelDoc`, runs the SAME core engine as headless, and (for
 * mutations) patches the live project in one undo step (./patch.ts). Revisions are always the
 * revision of the re-compiled live project, so `if_revision` compares like for like.
 */
import {
  BbmcpError,
  TEMPLATE_FORMAT,
  applyOps,
  applyTextureOps,
  buildEditOutput,
  buildTextureEditOutput,
  bytesToBase64,
  createFromTemplate,
  decodePng,
  diffDocs,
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
  editHighlight,
  scaleNearest,
  texturePreview,
  validateModel,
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
  type ToolHandlers,
  type ToolResultLike,
} from '@bbmcp/core';
import type { LiveAnimation, LiveProject } from './bb.js';
import type { DesktopHost } from './host.js';
import { applyDiffToLive, isEmptyDiff } from './patch.js';
import { DesktopRenderService, type DesktopRenderResult } from './render/service.js';

type Content = ToolResultLike['content'][number];

/**
 * Builds the handler map registered with `registerTools`. `render` draws model images (Blockbench
 * WebGL renderer with software fallback); the default renders with the core software renderer
 * only (no WebGL renderer attached), following the "Renderer" setting otherwise.
 */
export function createDesktopHandlers(host: DesktopHost, render?: DesktopRenderService): ToolHandlers {
  const r = render ?? new DesktopRenderService({ webgl: null, setting: () => host.configValue().renderer ?? 'blockbench' });
  return {
    model_list: (input: { limit: number; cursor?: string }) => modelList(host, input),
    model_create: (input: ModelCreateInputT) => modelCreate(host, input),
    model_inspect: (input: ModelInspectInputT) => modelInspect(host, input),
    model_edit: (input: ModelEditInputT) => modelEdit(host, r, input),
    texture_edit: (input: TextureEditInputT) => textureEdit(host, input),
    model_render: (input: ModelRenderInputT) => modelRender(host, r, input),
    model_validate: (input: ModelValidateInputT) => modelValidate(host, input),
    model_convert: (input: ModelConvertInputT) => modelConvert(host, r, input),
    model_history: (input: ModelHistoryInputT) => modelHistory(host, input),
    app_control: (input: AppControlInputT) => appControl(host, input),
  };
}

// ================================================================== model_list

function modelList(host: DesktopHost, input: { limit: number; cursor?: string }): ToolResultLike {
  const all = host.projects();
  const offset = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > all.length) {
    throw new BbmcpError('INVALID_ARGUMENT', `Invalid cursor "${input.cursor}".`, { hint: 'Call model_list without a cursor.' });
  }
  const page = all.slice(offset, offset + input.limit);
  const models = page.map((p) => ({
    project: host.projectId(p),
    name: p.name,
    format: p.format.id,
    active: host.bb.Project === p,
    ...(p.save_path ? { file: p.save_path } : {}),
  }));
  const next = offset + page.length < all.length ? String(offset + page.length) : undefined;
  const text = models.length
    ? models.map((m) => `${m.active ? '*' : ' '} ${m.project} ${m.name} (${m.format})${m.file ? ` ${m.file}` : ''}`).join('\n')
    : 'No project is open in Blockbench.';
  return result(text, { models, ...(next ? { next_cursor: next } : {}) });
}

// ================================================================== model_create

function modelCreate(host: DesktopHost, input: ModelCreateInputT): ToolResultLike {
  const name = input.name ?? (input.file ? baseName(input.file) : 'model');
  const doc = createFromTemplate(input.template, {
    name,
    ...(input.texture_size !== undefined ? { textureSize: input.texture_size } : {}),
    texture: input.texture,
  });
  const outline = formatOutline(doc);
  let savePath: string | undefined;
  if (input.file) {
    const guard = host.guard();
    savePath = guard.resolve(ensureExt(input.file, '.bbmodel'), 'write');
    if (!input.overwrite && host.files().exists(savePath)) {
      throw new BbmcpError('FILE_EXISTS', `${guard.display(savePath)} already exists.`, { hint: 'Pass overwrite: true or another file name.' });
    }
  }
  const codec = requireCodec(host, 'project');
  codec.load!(doc.toJSON(), { path: savePath ?? '', name, no_file: savePath === undefined });
  const project = host.bb.Project;
  if (!project) throw new BbmcpError('IO_ERROR', 'Blockbench did not open the new project.');
  project.name = name;
  if (savePath) codec.write!(codec.compile(), savePath);
  const live = host.compile();
  const out = {
    project: host.projectId(project),
    ...(savePath ? { file: savePath } : {}),
    revision: live.revision(),
    format: TEMPLATE_FORMAT[input.template],
    template: input.template,
    outline,
    textures: textureSummaries(live),
  };
  return result(`Created ${input.template} project "${name}" (${out.project}), revision ${out.revision}.\n${outline}`, out);
}

// ================================================================== model_inspect

function modelInspect(host: DesktopHost, input: ModelInspectInputT): ToolResultLike {
  const project = host.activate(input);
  const doc = host.compile();
  const out = { project: host.projectId(project), ...inspectModel(doc, input) };
  const head = `${out.name} (${out.format}) revision ${out.revision}: ${out.counts.groups} groups, ${out.counts.cubes} cubes, ${out.counts.meshes} meshes, ${out.counts.textures} textures${out.next_cursor ? `; more nodes: pass cursor "${out.next_cursor}"` : ''}`;
  // detail "full": the nodes go in the text channel too (compact JSON), for clients that only read text.
  const body = out.outline ?? (out.nodes ? JSON.stringify(out.nodes) : '');
  const anims = animationLine(out.animations);
  return result([head, ...(anims ? [anims] : []), ...(body ? [body] : [])].join('\n'), out);
}

// ================================================================== model_edit

async function modelEdit(host: DesktopHost, render: DesktopRenderService, input: ModelEditInputT): Promise<ToolResultLike> {
  const project = host.activate(input);
  const before = host.compile();
  const res = applyOps(before, input.ops, { ...(input.if_revision ? { ifRevision: input.if_revision } : {}), validate: input.validate });
  const out = buildEditOutput(res, { dryRun: input.dry_run });
  let shown: ModelDoc = res.doc;
  const extraWarnings: string[] = [];
  if (!input.dry_run) {
    const diff = diffDocs(before, res.doc);
    if (!isEmptyDiff(diff)) {
      const label = `MCP: model_edit (${input.ops.length} op${input.ops.length === 1 ? '' : 's'})`;
      const patched = applyDiffToLive(host.bb, { before, after: res.doc, diff, label });
      extraWarnings.push(...patched.warnings);
      shown = host.compile();
      host.rememberPrevious(project, before);
      host.tag(patched.entry, { before: before.revision(), after: shown.revision(), summary: label });
    }
    out.revision = shown.revision();
  }
  out.previous_revision = before.revision();
  for (const w of extraWarnings) out.warnings.push({ rule: 'desktop.unpatched', severity: 'warning', message: w });
  const structured = { project: host.projectId(project), ...out };
  const text = [
    `${input.dry_run ? 'Dry run: would apply' : 'Applied'} ${out.applied} op(s); revision ${out.revision}.`,
    ...out.changes,
    ...(Object.keys(out.created).length ? [`Created: ${Object.entries(out.created).map(([k, v]) => `${k}=${v}`).join(', ')}`] : []),
    ...out.warnings.slice(0, 15).map((w) => `${w.severity}: ${w.path ? w.path + ': ' : ''}${w.message}`),
    ...(out.warnings.length > 15 || out.warnings_omitted
      ? [`(+${Math.max(0, out.warnings.length - 15) + (out.warnings_omitted ?? 0)} more warnings; model_validate lists them all)`]
      : []),
  ].join('\n');
  const mode = input.render ?? host.configValue().renderDefault;
  const content: Content[] = [{ type: 'text', text }];
  if (mode !== 'none') {
    const highlightUuids = editHighlight(shown, res.touched);
    // A dry run shows a document that is not in the viewport: only the software renderer can draw it.
    const opts = input.dry_run ? { softwareReason: 'dry run: the result is not in the viewport' } : {};
    content.push(
      ...(await imageOrNote(() =>
        mode === 'thumb' ? render.thumb(shown, project, highlightUuids, opts) : render.render(shown, project, { highlightUuids }, opts),
      )),
    );
  }
  return { content, structuredContent: structured };
}

// ================================================================== texture_edit

function textureEdit(host: DesktopHost, input: TextureEditInputT): ToolResultLike {
  const project = host.activate(input);
  const before = host.compile();
  const res = applyTextureOps(before, input.ops, {
    ...(input.texture ? { defaultTexture: input.texture } : {}),
    ...(input.if_revision ? { ifRevision: input.if_revision } : {}),
    readPng: (p) => readConfined(host, p),
  });
  const out = buildTextureEditOutput(res, { dryRun: input.dry_run });
  let shown: ModelDoc = res.doc;
  if (!input.dry_run) {
    const diff = diffDocs(before, res.doc);
    if (!isEmptyDiff(diff)) {
      const label = `MCP: texture_edit (${input.ops.length} op${input.ops.length === 1 ? '' : 's'})`;
      const patched = applyDiffToLive(host.bb, { before, after: res.doc, diff, label });
      shown = host.compile();
      host.rememberPrevious(project, before);
      host.tag(patched.entry, { before: before.revision(), after: shown.revision(), summary: label });
    }
    out.revision = shown.revision();
  }
  out.previous_revision = before.revision();
  const content: Content[] = [
    { type: 'text', text: [`${input.dry_run ? 'Dry run: would apply' : 'Applied'} ${out.applied} texture op(s); revision ${out.revision}.`, ...out.changes].join('\n') },
  ];
  const previewUuid = res.touched[0] ?? shown.textures()[0]?.uuid;
  if (input.preview && previewUuid) {
    content.push(...textureImageOrNote(() => texturePreview(shown, previewUuid, { uvOverlay: input.uv_overlay })));
  }
  return { content, structuredContent: { project: host.projectId(project), ...out } };
}

// ================================================================== model_render

async function modelRender(host: DesktopHost, render: DesktopRenderService, input: ModelRenderInputT): Promise<ToolResultLike> {
  const project = host.activate(input);
  const doc = host.compile();
  const req: RenderRequest = {
    ...(input.views ? { views: input.views } : {}),
    ...(input.layout ? { layout: input.layout } : {}),
    projection: input.projection,
    size: input.size,
    max_edge: input.max_edge,
    background: input.background,
    background_color: input.background_color,
    grid: input.grid,
    axes: input.axes,
    bounds: input.bounds,
    labels: input.labels,
    silhouette: input.silhouette,
  };
  if (input.highlight) req.highlightUuids = resolveRefs(doc, input.highlight);
  if (input.only) req.onlyUuids = resolveRefs(doc, input.only);
  if (input.uv !== undefined) {
    const uuid = input.uv === true ? doc.textures()[0]?.uuid : doc.resolveTexture(input.uv);
    if (!uuid) throw new BbmcpError('NOT_FOUND', 'The model has no texture for the UV view.', { hint: 'Create one with texture_edit {op:"create"}.' });
    req.uvTexture = uuid;
  }
  if (input.reference) req.reference = decodePng(readConfined(host, input.reference));
  if (input.compare === 'previous') {
    const previous = host.previousOf(project);
    if (!previous) {
      throw new BbmcpError('INVALID_ARGUMENT', 'No previous revision is known for this project in this session.', {
        hint: 'compare:"previous" works after a model_edit or texture_edit made through MCP since Blockbench started.',
      });
    }
    req.previous = previous;
  }
  const r = await render.render(doc, project, req);
  return {
    content: [
      { type: 'text', text: r.summary },
      { type: 'image', data: bytesToBase64(encodePng(r.image)), mimeType: 'image/png' },
    ],
    structuredContent: { project: host.projectId(project), revision: doc.revision(), summary: r.summary, width: r.width, height: r.height, views: r.views, renderer: r.renderer },
  };
}

// ================================================================== model_validate

function modelValidate(host: DesktopHost, input: ModelValidateInputT): ToolResultLike {
  const project = host.activate(input);
  const doc = host.compile();
  const out = validateModel(doc, {
    format: input.format,
    javaVersion: input.java_version,
    ...(input.rules ? { rules: input.rules } : {}),
    ...(input.scope ? { scope: resolveRefs(doc, input.scope) } : {}),
    minSeverity: input.min_severity,
    limit: input.limit,
  });
  const text = [
    `${out.ok ? 'OK' : 'Problems found'}: ${out.counts.error} errors, ${out.counts.warning} warnings, ${out.counts.info} info (${out.format}).`,
    ...out.issues.map((i) => `${i.severity} ${i.rule}${i.path ? ` ${i.path}` : ''}: ${i.message}${i.suggested_ops ? ` fix: ${JSON.stringify(i.suggested_ops)}` : ''}`),
  ].join('\n');
  return result(text, { project: host.projectId(project), ...out });
}

// ================================================================== model_convert

function modelConvert(host: DesktopHost, render: DesktopRenderService, input: ModelConvertInputT): Promise<ToolResultLike> | ToolResultLike {
  return input.action === 'import' ? convertImport(host, input) : convertExport(host, render, input);
}

async function convertExport(host: DesktopHost, render: DesktopRenderService, input: ModelConvertInputT): Promise<ToolResultLike> {
  const project = host.activate(input);
  const doc = host.compile();
  const base = { project: host.projectId(project), revision: doc.revision(), action: 'export' as const, format: input.format };

  if (input.format === 'png') {
    const r = await render.render(doc, project, { ...(input.render ?? {}) });
    const png = encodePng(r.image);
    const image: Content = { type: 'image', data: bytesToBase64(png), mimeType: 'image/png' };
    if (input.inline) return { content: [{ type: 'text', text: r.summary }, image], structuredContent: { ...base, written: [], lossy: [] } };
    const target = outputPath(host, project, input, '_render.png');
    writeChecked(host, target, png, input.overwrite);
    const shown = host.guard().display(target);
    return {
      content: [
        { type: 'text', text: `Wrote ${shown} (${r.summary}).` },
        { type: 'resource_link', uri: fileUri(target), name: baseFile(target), mimeType: 'image/png', description: r.summary },
        previewImage(r.image),
      ],
      structuredContent: { ...base, written: [{ path: shown, kind: 'image', bytes: png.length }], lossy: [] },
    };
  }

  if (input.format === 'bedrock_animation') return exportAnimations(host, project, doc, input, base);

  const exported: ExportResult =
    input.format === 'bedrock_geometry'
      ? exportBedrock(doc, { ...(input.identifier ? { identifier: input.identifier } : {}) })
      : exportJava(doc, { kind: input.format === 'java_item' ? 'item' : 'block', ...(input.java_version ? { javaVersion: input.java_version } : {}) });
  const lossyText = exported.lossy.map((l) => `lossy ${l.step}: ${l.detail}`);
  if (input.inline) {
    return result([`Exported ${input.format} inline.`, ...lossyText].join('\n'), { ...base, written: [], lossy: exported.lossy, json: exported.json });
  }
  const guard = host.guard();
  const modelPath = outputPath(host, project, input, input.format === 'bedrock_geometry' ? '.geo.json' : '.json');
  const json = JSON.stringify(exported.json, null, 2) + '\n';
  const planned = [
    { path: modelPath, data: json as Uint8Array | string, kind: 'model' as const },
    ...exported.textures.map((t) => ({ path: guard.resolve(joinDir(modelPath, t.fileName), 'write'), data: t.png as Uint8Array | string, kind: 'texture' as const })),
  ];
  if (!input.overwrite) {
    const existing = planned.filter((f) => host.files().exists(f.path));
    if (existing.length) {
      throw new BbmcpError('FILE_EXISTS', `${existing.map((f) => guard.display(f.path)).join(', ')} already exist(s).`, { hint: 'Pass overwrite: true.' });
    }
  }
  const files = host.files();
  for (const f of planned) {
    files.mkdirp(dirOf(f.path));
    files.write(f.path, f.data);
  }
  const written = planned.map((f) => ({ path: guard.display(f.path), kind: f.kind, bytes: typeof f.data === 'string' ? new TextEncoder().encode(f.data).length : f.data.length }));
  const links: Content[] = planned.map((f) => ({
    type: 'resource_link',
    uri: fileUri(f.path),
    name: baseFile(f.path),
    mimeType: f.kind === 'model' ? 'application/json' : 'image/png',
  }));
  return {
    content: [{ type: 'text', text: [`Exported ${input.format}: ${written.map((w) => w.path).join(', ')}.`, ...lossyText].join('\n') }, ...links],
    structuredContent: { ...base, written, lossy: exported.lossy },
  };
}

/** bedrock_animation export: "<project>.animation.json" (or `out`) in the export folder, or inline JSON. */
function exportAnimations(
  host: DesktopHost,
  project: LiveProject,
  doc: ModelDoc,
  input: ModelConvertInputT,
  base: { project: string; revision: string; action: 'export'; format: ModelConvertInputT['format'] },
): ToolResultLike {
  const exported = exportBedrockAnimation(doc, input.animations ? { animations: input.animations } : {});
  if (!exported.animations.length) {
    throw new BbmcpError('NOT_FOUND', 'The project has no animation to export.', {
      hint: 'Animate it in the Animate tab, or import some with model_convert {action:"import", format:"bedrock_animation", source}.',
    });
  }
  const lossyText = exported.lossy.map((l) => `lossy ${l.step}: ${l.detail}`);
  const names = `${exported.animations.length} animation(s): ${exported.animations.join(', ')}`;
  if (input.inline) {
    return result([`Exported ${names} inline.`, ...lossyText].join('\n'), { ...base, written: [], lossy: exported.lossy, json: exported.json, animations: exported.animations });
  }
  const target = outputPath(host, project, input, '.animation.json');
  if (!target.toLowerCase().endsWith('.json')) {
    throw new BbmcpError('INVALID_ARGUMENT', `Export "out" must be a .json file (got "${input.out}").`, { hint: 'For example "mob.animation.json".' });
  }
  const json = JSON.stringify(exported.json, null, 2) + '\n';
  writeChecked(host, target, json, input.overwrite);
  const shown = host.guard().display(target);
  return {
    content: [
      { type: 'text', text: [`Exported ${names} to ${shown}.`, ...lossyText].join('\n') },
      { type: 'resource_link', uri: fileUri(target), name: baseFile(target), mimeType: 'application/json' },
    ],
    structuredContent: { ...base, written: [{ path: shown, kind: 'animation', bytes: new TextEncoder().encode(json).length }], lossy: exported.lossy, animations: exported.animations },
  };
}

/**
 * bedrock_animation import into the target project, as ONE undo step: the animations the core
 * import added or changed are rebuilt live the way Blockbench's undo system does it
 * (`new Animation()`, `uuid`, `extend(data).add(false)`; a replaced animation is removed first and
 * the new one takes its place in the list), inside `Undo.initEdit/finishEdit({animations})`.
 */
function importAnimationsLive(host: DesktopHost, input: ModelConvertInputT): ToolResultLike {
  if (!input.source) {
    throw new BbmcpError('INVALID_ARGUMENT', 'bedrock_animation import needs "source" (the .animation.json in the export folder).', {
      hint: 'The animations go into the target project ("project", "file" or the active one).',
    });
  }
  if (input.out) {
    throw new BbmcpError('INVALID_ARGUMENT', '"out" is not used by bedrock_animation import: the animations are added to the project.', { hint: 'Drop "out"; Ctrl+Z undoes the import.' });
  }
  const bb = host.bb;
  const AnimationClass = bb.Animation;
  const animator = bb.Animator;
  if (!AnimationClass || !animator) throw new BbmcpError('INTERNAL', 'Blockbench animation API (Animation, Animator) not available.');
  const project = host.activate(input);
  const guard = host.guard();
  const sourcePath = guard.resolve(input.source, 'read');
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(readConfined(host, input.source)));
  } catch (e) {
    if (e instanceof BbmcpError) throw e;
    throw new BbmcpError('PARSE_ERROR', `${guard.display(sourcePath)} is not valid JSON.`);
  }
  const before = host.compile();
  const res = importBedrockAnimation(json, before, {
    ...(input.animations ? { animations: input.animations } : {}),
    mode: input.animation_mode,
    path: sourcePath,
  });
  if (!res.animations.length) {
    throw new BbmcpError('NOT_FOUND', `${guard.display(sourcePath)} contains no animation to import.`, { hint: 'The file needs an "animations" object with at least one entry.' });
  }
  // The animation records the import added or changed (compared by uuid with the live project).
  const old = new Map<string, string>();
  for (const a of animationRecords(before.model.animations)) old.set(String(a['uuid']), JSON.stringify(a));
  const changed = animationRecords(res.doc.model.animations).filter((a) => old.get(String(a['uuid'])) !== JSON.stringify(a));
  const changedUuids = new Set(changed.map((a) => String(a['uuid'])));
  const replacedLive = animator.animations.filter((a) => changedUuids.has(a.uuid));
  const label = `MCP: import ${res.animations.length} animation${res.animations.length === 1 ? '' : 's'}`;

  bb.Undo.initEdit({ animations: replacedLive });
  let entry;
  let created: LiveAnimation[];
  try {
    const slots = new Map<string, { index: number; selected: boolean }>();
    for (const a of replacedLive) {
      slots.set(a.uuid, { index: animator.animations.indexOf(a), selected: a.selected === true });
      a.remove(false, false);
    }
    created = changed.map((data) => {
      const anim = new AnimationClass();
      anim.uuid = String(data['uuid']);
      anim.extend(data).add(false);
      const slot = slots.get(anim.uuid);
      if (slot && slot.index >= 0) {
        // Keep a replaced animation at its place in the list.
        const list = animator.animations;
        const at = list.indexOf(anim);
        if (at >= 0 && at !== slot.index) {
          list.splice(at, 1);
          list.splice(Math.min(slot.index, list.length), 0, anim);
        }
      }
      return anim;
    });
    entry = bb.Undo.finishEdit(label, { animations: created });
    // Refresh the Animate tab: reselect a replaced animation that was shown, else show the first new one.
    const reselect = created.find((a) => slots.get(a.uuid)?.selected);
    if (reselect) reselect.select?.();
    else if (animator.open && !animator.animations.some((a) => a.selected)) created[0]?.select?.();
    if (animator.open) animator.preview?.();
  } catch (e) {
    bb.Undo.cancelEdit(true);
    throw e;
  }
  const live = host.compile();
  host.rememberPrevious(project, before);
  host.tag(entry, { before: before.revision(), after: live.revision(), summary: label });
  const added = res.animations.filter((n) => !res.replaced.includes(n));
  return result(
    [
      `Imported ${res.animations.length} animation(s) from ${guard.display(sourcePath)} into project ${host.projectId(project)} (one undo step); revision ${live.revision()}.`,
      ...(added.length ? [`Added: ${added.join(', ')}`] : []),
      ...(res.replaced.length ? [`Replaced: ${res.replaced.join(', ')}`] : []),
      ...res.lossy.map((l) => `lossy ${l.step}: ${l.detail}`),
    ].join('\n'),
    {
      project: host.projectId(project),
      revision: live.revision(),
      action: 'import',
      format: input.format,
      written: [],
      lossy: res.lossy,
      animations: res.animations,
      replaced: res.replaced,
      ...(project.save_path ? { file: project.save_path } : {}),
    },
  );
}

/** The object records of a bbmodel `animations` array. */
function animationRecords(list: unknown): Array<Record<string, unknown>> {
  return Array.isArray(list) ? list.filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && !Array.isArray(a)) : [];
}

function convertImport(host: DesktopHost, input: ModelConvertInputT): ToolResultLike {
  if (input.format === 'bedrock_animation') return importAnimationsLive(host, input);
  if (input.format !== 'java_block' && input.format !== 'bedrock_geometry') {
    throw new BbmcpError('INVALID_ARGUMENT', `Cannot import format "${input.format}".`, { hint: 'Import supports java_block, bedrock_geometry and bedrock_animation.' });
  }
  if (!input.source) throw new BbmcpError('INVALID_ARGUMENT', 'Import needs "source" (the JSON file to read).');
  const guard = host.guard();
  const sourcePath = guard.resolve(input.source, 'read');
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(readConfined(host, input.source)));
  } catch (e) {
    if (e instanceof BbmcpError) throw e;
    throw new BbmcpError('PARSE_ERROR', `${guard.display(sourcePath)} is not valid JSON.`);
  }
  const name = baseName(input.source).replace(/\.geo$/, '');
  const imported: ImportResult =
    input.format === 'java_block'
      ? importJava(json, { name })
      : importBedrock(json, { name, ...(input.identifier ? { identifier: input.identifier } : {}) });
  let savePath: string | undefined;
  if (input.out) {
    savePath = guard.resolve(ensureExt(input.out, '.bbmodel'), 'write');
    if (!input.overwrite && host.files().exists(savePath)) {
      throw new BbmcpError('FILE_EXISTS', `${guard.display(savePath)} already exists.`, { hint: 'Pass overwrite: true.' });
    }
  }
  const codec = requireCodec(host, 'project');
  codec.load!(imported.doc.toJSON(), { path: savePath ?? '', name, no_file: savePath === undefined });
  const project = host.bb.Project;
  if (!project) throw new BbmcpError('IO_ERROR', 'Blockbench did not open the imported project.');
  project.name = name;
  if (savePath) codec.write!(codec.compile(), savePath);
  const live = host.compile();
  const written = savePath ? [{ path: guard.display(savePath), kind: 'bbmodel' as const }] : [];
  return result(
    [`Imported ${guard.display(sourcePath)} into project ${host.projectId(project)}.`, ...imported.lossy.map((l) => `lossy ${l.step}: ${l.detail}`)].join('\n'),
    { project: host.projectId(project), revision: live.revision(), action: 'import', format: input.format, written, lossy: imported.lossy, ...(savePath ? { file: savePath } : {}) },
  );
}

// ================================================================== model_history

function modelHistory(host: DesktopHost, input: ModelHistoryInputT): ToolResultLike {
  const project = host.activate(input);
  const undo = host.bb.Undo;
  const current = host.compile().revision();

  /** Undo index each known revision corresponds to (state after `index` entries are applied). */
  const known: Array<{ revision: string; index: number; time: string; summary: string }> = [];
  undo.history.forEach((entry, i) => {
    const tag = host.tagOf(entry);
    if (!tag) return;
    const time = new Date(entry.time).toISOString();
    if (!known.some((k) => k.index === i)) known.push({ revision: tag.before, index: i, time, summary: `before ${tag.summary}` });
    const prior = known.findIndex((k) => k.index === i + 1);
    if (prior >= 0) known.splice(prior, 1);
    known.push({ revision: tag.after, index: i + 1, time, summary: tag.summary });
  });

  if (input.action === 'list') {
    const revisions = known
      .slice()
      .reverse()
      .slice(0, input.limit)
      .map((k) => ({ revision: k.revision, time: k.time, summary: k.summary + (k.index === undo.index ? ' (current)' : '') }));
    const untracked = undo.history.filter((e) => !host.tagOf(e)).length;
    const text = [
      `Current revision ${current}; ${revisions.length} MCP revision(s) in Blockbench's undo history${untracked ? `, ${untracked} other undo step(s)` : ''}.`,
      ...revisions.map((r) => `${r.revision} ${r.time} ${r.summary}`),
    ].join('\n');
    return result(text, { project: host.projectId(project), revision: current, action: 'list', revisions });
  }

  if (!input.revision) throw new BbmcpError('INVALID_ARGUMENT', 'revert needs "revision".', { hint: 'Pick one from model_history {action:"list"}.' });
  const target = [...known].reverse().find((k) => k.revision === input.revision);
  if (!target) {
    throw new BbmcpError('NOT_FOUND', `Revision ${input.revision} is not in Blockbench's undo history.`, {
      hint: 'Only revisions created by MCP edits since Blockbench started can be reverted to; see model_history list.',
      candidates: known.map((k) => k.revision),
    });
  }
  while (undo.index > target.index) undo.undo();
  while (undo.index < target.index) undo.redo();
  const now = host.compile().revision();
  const note = now === input.revision ? '' : ` (the project now has revision ${now}: later manual edits in between were also undone/redone)`;
  return result(`Reverted to ${input.revision} through Blockbench undo/redo${note}.`, {
    project: host.projectId(project),
    revision: now,
    action: 'revert',
    reverted_from: current,
  });
}

// ================================================================== app_control

function appControl(host: DesktopHost, input: AppControlInputT): ToolResultLike {
  if (input.action === 'open_in_desktop') {
    throw new BbmcpError('WRONG_MODE', 'open_in_desktop is a headless action; this server already runs inside Blockbench.', {
      hint: 'Use model_list to see the open projects, or app_control project_info.',
    });
  }
  const project = host.activate(input);
  const bb = host.bb;
  const base = { action: input.action, project: host.projectId(project) };

  switch (input.action) {
    case 'project_info': {
      const doc = host.compile();
      const info = {
        name: project.name,
        format: project.format.id,
        save_path: project.save_path || null,
        saved: project.saved,
        box_uv: project.box_uv,
        resolution: doc.resolution,
        counts: doc.counts(),
        export_folder: host.configValue().exportFolder || null,
      };
      return result(`${project.name} (${project.format.id}) revision ${doc.revision()}${project.save_path ? `, saved at ${project.save_path}` : ', not saved'}.`, {
        ...base, ok: true, message: 'Project info.', revision: doc.revision(), info, ...(project.save_path ? { file: project.save_path } : {}),
      });
    }
    case 'select':
    case 'frame': {
      const doc = host.compile();
      const uuids = input.nodes ? resolveRefs(doc, input.nodes) : [];
      if (input.action === 'select' || uuids.length) {
        bb.unselectAllElements();
        for (const u of uuids) bb.OutlinerNode.uuids[u]?.markAsSelected?.();
        bb.updateSelection();
      }
      if (input.action === 'frame') {
        const action = bb.BarItems.focus_on_selection;
        if (!action) throw new BbmcpError('IO_ERROR', 'Blockbench action "focus_on_selection" not found.');
        (action.trigger ?? action.click)?.call(action);
      }
      const what = uuids.length ? `${uuids.length} node(s)` : 'nothing';
      return result(`${input.action === 'select' ? 'Selected' : 'Framed'} ${what}.`, { ...base, ok: true, message: `${input.action}: ${what}`, revision: doc.revision() });
    }
    case 'save': {
      if (!project.save_path) {
        throw new BbmcpError('INVALID_ARGUMENT', 'The project has never been saved.', { hint: 'Use app_control {action:"save_as", path:"name.bbmodel"} (inside the export folder).' });
      }
      const codec = requireCodec(host, 'project');
      codec.write!(codec.compile(), project.save_path);
      const rev = host.compile().revision();
      return result(`Saved ${project.save_path}.`, { ...base, ok: true, message: 'Saved.', file: project.save_path, revision: rev });
    }
    case 'save_as': {
      if (!input.path) throw new BbmcpError('INVALID_ARGUMENT', 'save_as needs "path".');
      const guard = host.guard();
      const target = guard.resolve(ensureExt(input.path, '.bbmodel'), 'write');
      const codec = requireCodec(host, 'project');
      host.files().mkdirp(dirOf(target));
      codec.write!(codec.compile(), target);
      const rev = host.compile().revision();
      return result(`Saved as ${target}.`, { ...base, ok: true, message: 'Saved as.', file: target, revision: rev });
    }
  }
}

// ================================================================== helpers

/** file:// URI of an absolute path (Windows drive paths become file:///C:/...). */
function fileUri(abs: string): string {
  const p = abs.replace(/\\/g, '/');
  const segs = p.split('/').map((seg, i) => (i <= 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)));
  return 'file://' + (p.startsWith('/') ? '' : '/') + segs.join('/');
}

function baseFile(abs: string): string {
  return abs.split(/[\\/]/).pop() ?? abs;
}

/** Small inline preview of a written render (long edge <= 256 px), nearest-neighbour. */
function previewImage(img: Image): Content {
  const long = Math.max(img.width, img.height);
  const small = long > 256 ? scaleNearest(img, Math.max(1, Math.round((img.width * 256) / long)), Math.max(1, Math.round((img.height * 256) / long))) : img;
  return { type: 'image', data: bytesToBase64(encodePng(small)), mimeType: 'image/png' };
}

function result(text: string, structured: Record<string, unknown>): ToolResultLike {
  return { content: [{ type: 'text', text }], structuredContent: structured };
}

/** The texture_edit preview (a 2D image of the texture, no 3D view), or a text note when it fails. */
function textureImageOrNote(render: () => Image): Content[] {
  try {
    return [{ type: 'image', data: bytesToBase64(encodePng(render())), mimeType: 'image/png' }];
  } catch (e) {
    return [{ type: 'text', text: `(image unavailable: ${e instanceof Error ? e.message : String(e)})` }];
  }
}

/**
 * Renders an image preceded by a one-line note saying which renderer drew it, or a text note when
 * rendering fails (a failed render never fails an applied edit).
 */
async function imageOrNote(render: () => Promise<DesktopRenderResult>): Promise<Content[]> {
  try {
    const r = await render();
    return [
      { type: 'text', text: `Image: ${r.note}.` },
      { type: 'image', data: bytesToBase64(encodePng(r.image)), mimeType: 'image/png' },
    ];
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

function requireCodec(host: DesktopHost, id: string) {
  const codec = host.bb.Codecs[id];
  if (!codec || !codec.load || !codec.write) throw new BbmcpError('INTERNAL', `Blockbench codec "${id}" not available.`);
  return codec;
}

/** Reads a file inside the export folder. */
function readConfined(host: DesktopHost, input: string): Uint8Array {
  const abs = host.guard().resolve(input, 'read');
  const files = host.files();
  if (!files.exists(abs)) throw new BbmcpError('FILE_NOT_FOUND', `${host.guard().display(abs)} does not exist.`);
  return files.read(abs);
}

function writeChecked(host: DesktopHost, abs: string, data: Uint8Array | string, overwrite: boolean): void {
  const files = host.files();
  if (!overwrite && files.exists(abs)) {
    throw new BbmcpError('FILE_EXISTS', `${host.guard().display(abs)} already exists.`, { hint: 'Pass overwrite: true.' });
  }
  files.mkdirp(dirOf(abs));
  files.write(abs, data);
}

/** Export target: `out` if given, else "<project name><ext>" next to the saved model when it is inside the folder, else at the folder root. */
function outputPath(host: DesktopHost, project: LiveProject, input: ModelConvertInputT, ext: string): string {
  const guard = host.guard();
  if (input.out) return guard.resolve(input.out, 'write');
  const fileName = `${sanitizeFileName(project.name || 'model')}${ext}`;
  if (project.save_path) {
    try {
      return guard.resolve(joinDir(project.save_path, fileName), 'write');
    } catch {
      // Saved outside the export folder: fall back to the folder root.
    }
  }
  return guard.resolve(fileName, 'write');
}

function joinDir(fileInDir: string, name: string): string {
  return dirOf(fileInDir) + '/' + name;
}

function dirOf(file: string): string {
  const i = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  return i <= 0 ? file : file.slice(0, i);
}

function baseName(file: string): string {
  const b = file.split(/[\\/]/).pop() ?? file;
  return b.replace(/\.(bbmodel|json)$/i, '') || 'model';
}

function ensureExt(file: string, ext: string): string {
  return file.toLowerCase().endsWith(ext) ? file : file + ext;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'model';
}

