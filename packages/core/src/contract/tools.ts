/**
 * The single tool contract shared by the headless server and the desktop plugin: names, titles,
 * descriptions, zod input/output schemas, annotations and _meta, in a fixed order.
 *
 * Servers register `TOOLS` in array order with `server.registerTool(t.name, {title, description,
 * inputSchema, outputSchema, annotations, _meta}, handler)`. Every successful result carries
 * `structuredContent` matching `outputSchema` plus a short text summary (and image content where
 * stated). Failures use `toolErrorResult` (contract/errors.ts).
 */
import * as z from 'zod';
import {
  BoundsOut,
  Color,
  Issue,
  LIMITS,
  ModelFormatName,
  zName,
  ModelRefOut,
  NodeRefs,
  RENDER_DEFAULTS,
  RenderView,
  Revision,
  Severity,
  strict,
  TargetShape,
  TextureRef,
  TextureSummary,
} from './common.js';
import { AnimationOp, AnimationRef } from './animation-ops.js';
import { ModelOp } from './model-ops.js';
import { TextureOp } from './texture-ops.js';

// ================================================================== render options (shared)

export const RenderOptionsShape = {
  views: z
    .array(RenderView)
    .min(1)
    .max(8)
    .optional()
    .describe(`Views to render. Default sheet: ${RENDER_DEFAULTS.sheetViews.join(', ')}.`),
  layout: z
    .enum(['single', 'sheet'])
    .optional()
    .describe('sheet = all views in ONE labeled image (default when several views); single = one view.'),
  projection: z.enum(['ortho', 'perspective']).default('ortho'),
  size: z
    .number()
    .int()
    .min(RENDER_DEFAULTS.minViewSize)
    .max(RENDER_DEFAULTS.maxViewSize)
    .default(RENDER_DEFAULTS.viewSize)
    .describe('Pixels per view.'),
  max_edge: z
    .number()
    .int()
    .min(256)
    .max(RENDER_DEFAULTS.sheetMaxEdgeCap)
    .default(RENDER_DEFAULTS.sheetMaxEdge)
    .describe('Cap on the long edge of the whole image; views shrink to fit.'),
  background: z.enum(['transparent', 'checker', 'solid']).default('solid'),
  background_color: Color.default(RENDER_DEFAULTS.backgroundColor),
  grid: z.boolean().default(true).describe('Floor grid, one line per block (16 px).'),
  axes: z.boolean().default(true).describe('Axis gizmo (X red, Y green, Z blue).'),
  bounds: z.boolean().default(false).describe('Draw bounding boxes.'),
  labels: z.boolean().default(false).describe('Label elements with their names.'),
  highlight: NodeRefs.optional().describe('Tint these nodes so they stand out.'),
  only: NodeRefs.optional().describe('Render only these nodes (and their subtrees).'),
  silhouette: z.boolean().default(false).describe('Flat black shape, to judge the silhouette.'),
  animation: z.string().min(1).optional().describe('Pose the bones with this animation.'),
  time: z
    .union([z.number().min(0), z.array(z.number().min(0)).min(1).max(LIMITS.maxPoseTimes)])
    .optional()
    .describe('Seconds into "animation" (default 0); a list = one tile per time (default view iso).'),
};
export const RenderOptions = strict.object(RenderOptionsShape);
export type RenderOptionsT = z.infer<typeof RenderOptions>;

// ================================================================== model_list

export const ModelListInput = strict.object({
  glob: z.string().default('**/*.bbmodel').describe('Headless: glob relative to each root; "@name/<glob>" searches one root. Desktop: ignored.'),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().optional().describe('From next_cursor of the previous page.'),
});
export const ModelListOutput = z.object({
  models: z.array(
    z.object({
      file: z.string().optional().describe('Headless: path relative to its root, "@name/"-prefixed outside the primary root; pass it unchanged. Desktop: save path if saved.'),
      project: z.string().optional().describe('Desktop: project id.'),
      name: z.string(),
      format: z.string().describe('Blockbench model_format id, e.g. java_block, bedrock, free.'),
      active: z.boolean().optional().describe('Desktop: the project in front.'),
      bytes: z.number().optional(),
      modified: z.string().optional().describe('ISO time.'),
    }),
  ),
  next_cursor: z.string().optional(),
});

// ================================================================== model_create

export const ModelCreateInput = strict.object({
  file: z
    .string()
    .min(1)
    .optional()
    .describe('Headless (required): new .bbmodel path relative to the root ("@name/..." for another root). Desktop: optional save path; a new project tab opens either way.'),
  template: ModelFormatName.describe('java_block: 16x16x16 block (1 cube); java_item: flat item; bedrock_entity: root bone, box UV, 64x64; generic: empty free-form model.'),
  name: zName.optional().describe('Model name. Default: file name.'),
  texture_size: z
    .union([z.number().int().min(1).max(LIMITS.maxTextureSide), z.tuple([z.number().int().min(1), z.number().int().min(1)])])
    .optional()
    .describe('Texture/UV size in px: 16 or [64, 32]. Default: 16 (Java), 64 (Bedrock), 32 (generic).'),
  texture: z.boolean().default(true).describe('Create one blank embedded texture named after the model: opaque light gray, texture_size pixels. Paint it with texture_edit.'),
  overwrite: z.boolean().default(false),
});
export const ModelCreateOutput = z.object({
  ...ModelRefOut,
  format: z.string(),
  template: ModelFormatName,
  outline: z.string().describe('Outline of the new model (same format as model_inspect).'),
  textures: z.array(TextureSummary),
});

// ================================================================== model_inspect

/** One animation in results (model_inspect, animation_edit); `tracks` only where stated. */
export const AnimationInfoShape = {
  name: z.string(),
  loop: z.enum(['once', 'loop', 'hold']),
  length: z.number(),
  keyframes: z.number(),
  bones: z.number(),
  tracks: z.string().optional(),
};

export const ModelInspectInput = strict.object({
  ...TargetShape,
  detail: z
    .enum(['summary', 'outline', 'full', 'animations'])
    .default('outline')
    .describe('summary: counts/bounds/textures; outline: one line per node; full: JSON fields per node; animations: keyframes.'),
  path: z.string().optional().describe('Glob on paths from the top: "root/body/**", "**/leg*". Default: all.'),
  fields: z
    .array(z.string())
    .optional()
    .describe('detail=full: only these fields (e.g. ["from","to","rotation","faces"]).'),
  limit: z.number().int().min(1).max(LIMITS.maxInspectPage).default(300).describe('Max nodes per page.'),
  cursor: z.string().optional().describe('From next_cursor of the previous page.'),
});
export const InspectNode = z.object({
  id: z.string(),
  path: z.string(),
  type: z.string().describe('group, cube, mesh, locator...'),
  parent: z.string().nullable().describe('Parent id.'),
  data: z.record(z.string(), z.unknown()).optional().describe('detail=full: stored fields (filtered by "fields").'),
});
export const ModelInspectOutput = z.object({
  ...ModelRefOut,
  name: z.string(),
  format: z.string(),
  box_uv: z.boolean(),
  resolution: z.object({ width: z.number(), height: z.number() }),
  counts: z.object({ groups: z.number(), cubes: z.number(), meshes: z.number(), other: z.number(), textures: z.number() }),
  bounds: BoundsOut.nullable(),
  textures: z.array(TextureSummary),
  animations: z
    .array(z.object(AnimationInfoShape))
    .optional()
    .describe('Animations, if any (length in s).'),
  outline: z
    .string()
    .optional()
    .describe('One line per node, indented by depth: "name #id from→to rot pivot tex".'),
  nodes: z.array(InspectNode).optional(),
  next_cursor: z.string().optional(),
});

// ================================================================== model_edit

export const ModelEditInput = strict.object({
  ...TargetShape,
  ops: z.array(ModelOp).min(1).max(LIMITS.maxOpsPerBatch).describe('Applied in order, atomically: all or nothing.'),
  if_revision: Revision.optional().describe('Fail with REVISION_MISMATCH if the model changed since this revision.'),
  dry_run: z.boolean().default(false).describe('Validate and report without saving.'),
  validate: z.boolean().default(true).describe('Lint the touched nodes and return warnings.'),
  render: z
    .enum(['none', 'thumb', 'sheet'])
    .optional()
    .describe('Image returned with the result. Default: thumb (small iso view), unless the server is configured otherwise.'),
});
export const ModelEditOutput = z.object({
  ...ModelRefOut,
  previous_revision: Revision,
  dry_run: z.boolean(),
  applied: z.number().int().describe('Number of ops applied.'),
  created: z.record(z.string(), z.string()).describe('Map "$label" → id for every labeled node created.'),
  created_ids: z.array(z.string()).describe('Ids of all created nodes, in creation order.'),
  changes: z.array(z.string()).describe('One short line per op.'),
  removed: z.array(z.string()).optional().describe('Paths of deleted nodes.'),
  bounds: BoundsOut.nullable(),
  warnings: z.array(Issue),
  warnings_omitted: z.number().int().optional().describe('Warnings beyond the first 50, not listed here (model_validate lists them all).'),
  lints: z
    .enum(['ran', 'disabled', 'unavailable', 'failed'])
    .optional()
    .describe('Whether lint warnings were computed (disabled = validate:false).'),
});

// ================================================================== texture_edit

export const TextureEditInput = strict.object({
  ...TargetShape,
  texture: TextureRef.optional().describe('Default texture for ops without their own. Default: the first texture.'),
  ops: z.array(TextureOp).min(1).max(LIMITS.maxOpsPerBatch).describe('Applied in order, atomically.'),
  if_revision: Revision.optional(),
  dry_run: z.boolean().default(false),
  preview: z.boolean().default(true).describe('Return a nearest-neighbor enlarged image of the edited texture.'),
  uv_overlay: z.boolean().default(false).describe('Draw each face\'s UV rectangle on the preview, labeled element:face (on small faces: element name, face name or initial N/E/S/W/U/D; labels never overlap).'),
});
export const TextureEditOutput = z.object({
  ...ModelRefOut,
  previous_revision: Revision,
  dry_run: z.boolean(),
  applied: z.number().int(),
  created: z.record(z.string(), z.string()).describe('"$label" → texture id.'),
  textures: z.array(TextureSummary),
  ramps: z.record(z.string(), z.array(z.string())).optional().describe('Ramp name → colors, darkest first.'),
  changes: z.array(z.string()),
});

// ================================================================== animation_edit

export const AnimationEditInput = strict.object({
  ...TargetShape,
  animation: AnimationRef.optional().describe('Default animation for ops without their own.'),
  ops: z.array(AnimationOp).min(1).max(LIMITS.maxOpsPerBatch).describe('Applied in order, atomically: all or nothing.'),
  if_revision: Revision.optional(),
  dry_run: z.boolean().default(false),
  preview: z.boolean().default(true).describe('Return an image: 4 frames of the last edited animation (iso view).'),
});
export const AnimationEditOutput = z.object({
  ...ModelRefOut,
  previous_revision: Revision,
  dry_run: z.boolean(),
  applied: z.number().int(),
  animations: z.array(z.object(AnimationInfoShape)).describe('The animations created or changed, with their tracks.'),
  removed: z.array(z.string()).optional().describe('Names of deleted animations.'),
  changes: z.array(z.string()).describe('One short line per op.'),
  warnings: z.array(Issue).describe('Animation lints of the edited animations, and adjustments (snapped times, raised lengths).'),
});

// ================================================================== model_render

export const ModelRenderInput = strict.object({
  ...TargetShape,
  ...RenderOptionsShape,
  uv: z
    .union([z.literal(true), TextureRef])
    .optional()
    .describe('Add a UV view: the texture (true = first) with every face rectangle drawn on it.'),
  reference: z.string().optional().describe('Reference image path (PNG, inside the root) placed next to the views.'),
  compare: z.literal('previous').optional().describe('Show the previous revision next to the current one.'),
});
export const ModelRenderOutput = z.object({
  ...ModelRefOut,
  summary: z.string(),
  width: z.number().int(),
  height: z.number().int(),
  views: z.array(z.string()),
  renderer: z.enum(['blockbench', 'software']).optional().describe('Desktop: renderer used.'),
});

// ================================================================== model_validate

export const ModelValidateInput = strict.object({
  ...TargetShape,
  format: z
    .enum(['auto', 'java_block', 'java_item', 'bedrock_entity', 'generic'])
    .default('auto')
    .describe('Rule set. auto = from the model format.'),
  java_version: z
    .string()
    .optional()
    .describe('Java rules target, e.g. "1.21.11", "1.20.1" or "25w46a" (rotation limits differ). Default: the model java_block_version, else latest (1.21.11).'),
  rules: z.array(z.string()).optional().describe('Only these rule ids (default: all).'),
  scope: NodeRefs.optional().describe('Only check these nodes and their subtrees.'),
  min_severity: Severity.default('info'),
  limit: z.number().int().min(1).max(500).default(50),
});
export const ModelValidateOutput = z.object({
  ...ModelRefOut,
  format: z.string(),
  ok: z.boolean().describe('true when there is no error-severity issue.'),
  counts: z.object({ error: z.number(), warning: z.number(), info: z.number() }),
  issues: z.array(Issue),
  truncated: z.boolean().optional(),
});

// ================================================================== model_convert

export const ConvertFormat = z.enum(['java_block', 'java_item', 'bedrock_geometry', 'bedrock_animation', 'png']);
export const ModelConvertInput = strict.object({
  ...TargetShape,
  action: z.enum(['export', 'import']).default('export'),
  format: ConvertFormat.describe('export: java_block / java_item (Java model JSON + PNGs), bedrock_geometry (.geo.json + PNG), bedrock_animation (.animation.json), png (render). import: java_block or bedrock_geometry (creates a .bbmodel); bedrock_animation adds the animations to the model "file" (bones matched to groups by name).'),
  out: z.string().optional().describe('Export: output path (default: next to the model). Import: the .bbmodel to create (not used by bedrock_animation). Headless: inside the root, "@name/..." for another root.'),
  source: z.string().optional().describe('Import: the JSON file to read (headless: inside the root, or "@name/...").'),
  animations: z.array(z.string().min(1)).optional().describe('bedrock_animation: only these animations (export: names; import: keys in the file). Default: all.'),
  animation_mode: z.enum(['replace', 'add']).default('replace').describe('bedrock_animation import: replace a same-named animation, or add alongside.'),
  inline: z.boolean().default(false).describe('Export JSON inline in the result instead of writing files.'),
  identifier: z.string().optional().describe('Bedrock geometry identifier. Default: "geometry.<model name>".'),
  java_version: z
    .string()
    .optional()
    .describe('Export java_block / java_item: target Java version (rotation limits). Default: the model java_block_version, else latest.'),
  overwrite: z.boolean().default(false),
  render: RenderOptions.partial().optional().describe('format=png: the same options as model_render.'),
});
export const ModelConvertOutput = z.object({
  file: z.string().optional(),
  project: z.string().optional(),
  revision: Revision.optional(),
  action: z.enum(['export', 'import']),
  format: ConvertFormat,
  written: z.array(z.object({ path: z.string(), kind: z.enum(['model', 'texture', 'image', 'bbmodel', 'animation']), bytes: z.number().optional() })),
  lossy: z.array(z.object({ step: z.string(), detail: z.string() })).describe('Every lossy conversion step.'),
  json: z.unknown().optional().describe('inline=true: the exported JSON.'),
  animations: z.array(z.string()).optional().describe('bedrock_animation: exported or imported animation names.'),
  replaced: z.array(z.string()).optional().describe('bedrock_animation import: names that replaced an existing animation.'),
});

// ================================================================== model_history

export const ModelHistoryInput = strict.object({
  ...TargetShape,
  action: z.enum(['list', 'revert']).default('list'),
  revision: Revision.optional().describe('revert: the revision to restore.'),
  limit: z.number().int().min(1).max(100).default(20),
});
export const ModelHistoryOutput = z.object({
  ...ModelRefOut,
  // list works when the current file is unreadable (D-FIX-HISTORY-CORRUPT): no revision then.
  revision: Revision.optional().describe('Current revision; absent when list found the current file unreadable (see note).'),
  note: z.string().optional().describe('list: why the current file is unreadable.'),
  action: z.enum(['list', 'revert']),
  revisions: z
    .array(z.object({ revision: Revision, time: z.string(), summary: z.string().optional(), bytes: z.number().optional() }))
    .optional()
    .describe('Newest first.'),
  reverted_from: Revision.optional(),
});

// ================================================================== app_control

export const AppControlInput = strict.object({
  ...TargetShape,
  action: z
    .enum(['project_info', 'select', 'frame', 'save', 'save_as', 'open_in_desktop'])
    .describe('Desktop: project_info, select, frame (focus camera), save, save_as. Headless: open_in_desktop (launch Blockbench on the file), project_info.'),
  nodes: NodeRefs.optional().describe('select / frame: nodes to act on.'),
  path: z.string().optional().describe('save_as: destination path (inside the allowed folder).'),
});
export const AppControlOutput = z.object({
  action: z.string(),
  ok: z.boolean(),
  message: z.string(),
  file: z.string().optional(),
  project: z.string().optional(),
  revision: Revision.optional(),
  info: z.record(z.string(), z.unknown()).optional(),
});

// ================================================================== metadata

export interface ToolAnnotationsT {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export type ToolName =
  | 'model_list'
  | 'model_create'
  | 'model_inspect'
  | 'model_edit'
  | 'texture_edit'
  | 'animation_edit'
  | 'model_render'
  | 'model_validate'
  | 'model_convert'
  | 'model_history'
  | 'app_control';

/** How a mode supports a tool: full, partial (some actions return WRONG_MODE), or none. */
export type ModeSupport = 'full' | 'partial' | 'none';

export interface ToolDef<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: I;
  outputSchema: O;
  annotations: ToolAnnotationsT;
  _meta?: Record<string, unknown>;
  modes: { headless: ModeSupport; desktop: ModeSupport };
}

/** Upper bound we declare for inspect / convert results (Claude Code ceiling is 500 000). */
export const MAX_RESULT_SIZE_CHARS = 200_000;

const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function def<I extends z.ZodObject, O extends z.ZodObject>(d: ToolDef<I, O>): ToolDef<I, O> {
  return d;
}

export const TOOLS = [
  def({
    name: 'model_list',
    title: 'List models',
    description:
      'List Blockbench models: headless lists .bbmodel files under the root or roots (glob, paginated; files in other roots than the first are prefixed "@name/"); desktop lists the projects open in Blockbench. Returns file/project ids to pass as "file"/"project" to the other model_* tools.',
    inputSchema: ModelListInput,
    outputSchema: ModelListOutput,
    annotations: { title: 'List models', ...ro },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'model_create',
    title: 'Create model',
    description:
      'Create a new Blockbench model from a template: java_block (Minecraft Java block, 16x16x16), java_item, bedrock_entity (Bedrock bones, box UV) or generic; with a blank texture by default. java_block and java_item start with one cube ("block" / "item"): delete or reuse it. Returns the outline and revision; then build it with model_edit. Units: 16 px = 1 block.',
    inputSchema: ModelCreateInput,
    outputSchema: ModelCreateOutput,
    // destructiveHint: overwrite:true replaces an existing file (it is snapshotted to history first).
    annotations: { title: 'Create model', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'model_inspect',
    title: 'Inspect model',
    description:
      'Read a Blockbench model (bones/groups, cubes, meshes, textures, UV): summary, compact outline (default: one line per node "name #id from→to rot pivot tex") or full JSON fields, filtered by a name-path glob and paginated. Call it once before editing; ids and name paths it shows are valid addresses for model_edit. Units: px, 16 px = 1 block.',
    inputSchema: ModelInspectInput,
    outputSchema: ModelInspectOutput,
    annotations: { title: 'Inspect model', ...ro },
    _meta: { 'anthropic/alwaysLoad': true, 'anthropic/maxResultSizeChars': MAX_RESULT_SIZE_CHARS },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'model_edit',
    title: 'Edit model',
    description: [
      'Apply an atomic batch of ops to a Blockbench model (Minecraft Java/Bedrock or generic): add/move/rotate/resize cubes, groups (bones) and meshes, duplicate, mirror, UV mapping, texture assignment. All ops succeed or none do; one call = one undo step in Blockbench.',
      'Build in ONE call: use add_tree (nested groups + cubes, mirror:"x" for symmetric halves) and "as" labels; later ops reference "$label" and the result maps labels to ids.',
      'Units: px, 16 px = 1 block; cube from/to are absolute model coordinates; rotations in degrees around origin (pivot).',
      'The result has the new revision, created ids, bounds, lint warnings and, by default, a small rendered image of the model. On failure it names the failing op index and close matches.',
    ].join(' '),
    inputSchema: ModelEditInput,
    outputSchema: ModelEditOutput,
    annotations: { title: 'Edit model', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    _meta: { 'anthropic/alwaysLoad': true },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'texture_edit',
    title: 'Edit textures',
    description:
      'Create and paint Blockbench model textures in an atomic batch: create/resize/import PNG, fill, rect, line, outline, palette pixel rows (exact pixel art), gradients and 3-5 tone hue-shifted color ramps. Returns an enlarged preview, optionally with every face\'s UV rectangle drawn on it. Coordinates are texture pixels from the top-left.',
    inputSchema: TextureEditInput,
    outputSchema: TextureEditOutput,
    annotations: { title: 'Edit textures', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'animation_edit',
    title: 'Edit animations',
    description: [
      'Animate a Blockbench model (Bedrock entity or generic, bones = groups) in an atomic batch: create, rename or delete animations (loop mode, length) and set, remove or copy keyframes per bone channel (rotation, position, scale) with linear, catmullrom or step interpolation.',
      'Values add to the rest pose: rotation in degrees around the bone pivot, position in px, scale as a factor; Molang strings are allowed.',
      'Returns the tracks of the edited animations and an image of 4 frames; one undo step in Blockbench. model_render with "animation" and "time" shows any pose; model_convert bedrock_animation exports.',
    ].join(' '),
    inputSchema: AnimationEditInput,
    outputSchema: AnimationEditOutput,
    annotations: { title: 'Edit animations', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'model_render',
    title: 'Render model',
    description:
      'Render a Blockbench model to an image: views front/back/left/right/top/bottom/iso/iso_back, combined into ONE labeled contact sheet by default (front, right, top, iso). Options: ortho/perspective, block grid, axes, bounds, labels, highlight nodes, silhouette, UV view of a texture, reference image side by side, compare with the previous revision, animation poses. Read-only: never writes files (export a PNG with model_convert format "png").',
    inputSchema: ModelRenderInput,
    outputSchema: ModelRenderOutput,
    annotations: { title: 'Render model', ...ro },
    _meta: { 'anthropic/alwaysLoad': true },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'model_validate',
    title: 'Validate model',
    description:
      'Check a Blockbench model against Minecraft Java block/item or Bedrock entity rules (element bounds, rotation limits, meshes, bones, pivots, UVs, texture size) and quality lints (z-fighting, zero-size cubes, bad UVs, untextured faces, unused textures, uneven texel density, duplicate names, floating parts, missing symmetry). Each issue has a path and, when possible, suggested_ops to paste into model_edit.',
    inputSchema: ModelValidateInput,
    outputSchema: ModelValidateOutput,
    annotations: { title: 'Validate model', ...ro },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'model_convert',
    title: 'Export / import model',
    description:
      'Export a Blockbench model to Minecraft Java block/item model JSON + texture PNGs, Bedrock geometry (.geo.json) + PNG, Bedrock animations (.animation.json), or a rendered PNG image; or import Java model JSON / Bedrock geometry into a new .bbmodel, or Bedrock animations into an existing model (one undo step on desktop). Writes inside the root only and lists every lossy step.',
    inputSchema: ModelConvertInput,
    outputSchema: ModelConvertOutput,
    annotations: { title: 'Export / import model', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    _meta: { 'anthropic/maxResultSizeChars': MAX_RESULT_SIZE_CHARS },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'model_history',
    title: 'Model history',
    description:
      'List the saved revisions of a Blockbench model or revert to one (headless: snapshots in <root>/.bbmcp/history; desktop: Blockbench undo history). Use the revision tokens returned by model_edit.',
    inputSchema: ModelHistoryInput,
    outputSchema: ModelHistoryOutput,
    annotations: { title: 'Model history', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    modes: { headless: 'full', desktop: 'full' },
  }),
  def({
    name: 'app_control',
    title: 'Blockbench app control',
    description:
      'Control the Blockbench desktop app: project info, select or frame nodes, save, save as. Headless: open_in_desktop opens the model file in an installed Blockbench.',
    inputSchema: AppControlInput,
    outputSchema: AppControlOutput,
    annotations: { title: 'Blockbench app control', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    modes: { headless: 'partial', desktop: 'full' },
  }),
] as const;

/** Tool names in registration order. */
export const TOOL_NAMES: readonly ToolName[] = TOOLS.map((t) => t.name);

export function getTool(name: ToolName): (typeof TOOLS)[number] {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`Unknown tool ${name}`);
  return t;
}

export type ModelListInputT = z.infer<typeof ModelListInput>;
export type ModelCreateInputT = z.infer<typeof ModelCreateInput>;
export type ModelInspectInputT = z.infer<typeof ModelInspectInput>;
export type ModelInspectOutputT = z.infer<typeof ModelInspectOutput>;
export type ModelEditInputT = z.infer<typeof ModelEditInput>;
export type ModelEditOutputT = z.infer<typeof ModelEditOutput>;
export type TextureEditInputT = z.infer<typeof TextureEditInput>;
export type TextureEditOutputT = z.infer<typeof TextureEditOutput>;
export type AnimationEditInputT = z.infer<typeof AnimationEditInput>;
export type AnimationEditOutputT = z.infer<typeof AnimationEditOutput>;
export type AnimationInfoT = z.infer<z.ZodObject<typeof AnimationInfoShape>>;
export type ModelRenderInputT = z.infer<typeof ModelRenderInput>;
export type ModelValidateInputT = z.infer<typeof ModelValidateInput>;
export type ModelValidateOutputT = z.infer<typeof ModelValidateOutput>;
export type ModelConvertInputT = z.infer<typeof ModelConvertInput>;
export type ModelConvertOutputT = z.infer<typeof ModelConvertOutput>;
export type ModelHistoryInputT = z.infer<typeof ModelHistoryInput>;
export type AppControlInputT = z.infer<typeof AppControlInput>;
