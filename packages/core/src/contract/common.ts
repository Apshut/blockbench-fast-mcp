/**
 * Shared zod building blocks for the tool contract. zod v4 (the version @modelcontextprotocol/server
 * v2 depends on); every exported schema converts with `z.toJSONSchema`.
 */
import * as z from 'zod';
import { nearestNames } from './errors.js';

// ------------------------------------------------------------------ limits & defaults

export const LIMITS = {
  /** Max ops in one model_edit / texture_edit batch. */
  maxOpsPerBatch: 1000,
  /** Max copies created by one duplicate op. */
  maxDuplicateCount: 256,
  /** Max texture side created / resized by texture ops. */
  maxTextureSide: 1024,
  /** Max nodes listed by model_inspect per page. */
  maxInspectPage: 2000,
  /** Max |x| / |y| of a texture-op pixel coordinate (bounds the work of one line op, SEC-4). */
  maxPixelCoord: 16384,
  /** Max length of a node or texture name (results echo names, SEC-8). */
  maxNameLength: 256,
  /** Max animation length / keyframe time in seconds (Blockbench clamps lengths to 0..10000). */
  maxAnimationLength: 10_000,
  /** Max keyframes in one channel of one set_keyframes op. */
  maxKeyframesPerTrack: 1000,
  /** Max length of one Molang expression in a keyframe value. */
  maxMolangLength: 1000,
  /** Max animation times in one model_render call (one tile per time and view). */
  maxPoseTimes: 12,
} as const;

/**
 * Render size defaults, derived from Claude's vision limits (standard tier: long edge 1568 px,
 * ~1.15 MP; larger images are downscaled). A 2x2 sheet of 512 px views = 1024 px long edge stays
 * well under the cap with no resampling. See docs/SOURCES.md.
 */
export const RENDER_DEFAULTS = {
  viewSize: 512,
  maxViewSize: 1024,
  minViewSize: 64,
  sheetMaxEdge: 1024,
  sheetMaxEdgeCap: 1568,
  thumbSize: 256,
  sheetViews: ['front', 'right', 'top', 'iso'] as const,
  backgroundColor: '#3c3f45',
} as const;

// ------------------------------------------------------------------ strict objects

/**
 * Words agents reach for that this contract spells differently. "pivot" is the Bedrock / Blockbench
 * name of `origin`; "interp" / "lerp_mode" stand for `interpolation`. Used only when the object
 * really has the target key (duplicate has its own `pivot`).
 */
const KEY_SYNONYMS: Readonly<Record<string, string>> = {
  pivot: 'origin',
  interp: 'interpolation',
  lerp: 'interpolation',
  lerp_mode: 'interpolation',
};

/** Error text for keys an object does not accept, with the closest accepted key for each. */
export function unknownKeysMessage(keys: readonly string[], allowed: readonly string[]): string {
  const named = keys.map((k) => {
    const synonym = KEY_SYNONYMS[k.toLowerCase()];
    const guess = synonym !== undefined && allowed.includes(synonym) ? synonym : nearestNames(k, allowed, 1)[0];
    return guess !== undefined ? `"${k}" (did you mean "${guess}"?)` : `"${k}"`;
  });
  return `Unknown key${keys.length > 1 ? 's' : ''} ${named.join(', ')}. Accepted: ${allowed.join(', ')}.`;
}

/**
 * `z.strictObject` whose unknown-key error names the closest accepted key. Every INPUT object of the
 * contract uses it, so a misspelt field ("pivot" for "origin", "dryrun" for "dry_run") fails the call
 * instead of being dropped silently (D-STRICT-KEYS). Outputs stay plain `z.object`.
 */
export function strictObject<T extends z.core.$ZodLooseShape>(shape: T) {
  const allowed = Object.keys(shape);
  return z.strictObject(shape, {
    error: (iss) => (iss.code === 'unrecognized_keys' ? unknownKeysMessage(iss.keys, allowed) : undefined),
  });
}

/** `strict.object({...})` reads like `z.object({...})` in the schema files: the input-object builder. */
export const strict = { object: strictObject } as const;

// ------------------------------------------------------------------ primitives

const num = z.number();
export const zVec2 = z.tuple([num, num]).meta({ id: 'Vec2' });
/** Node or texture name: bounded, because results echo names (SEC-8). */
export const zName = z.string().min(1).max(LIMITS.maxNameLength);

export const zVec3 = z.tuple([num, num, num]).describe('[x, y, z] in pixels (16 px = 1 block).').meta({ id: 'Vec3' });
export const zDeg3 = z.tuple([num, num, num]).describe('Euler rotation [x, y, z] in degrees.').meta({ id: 'Rotation' });
export const zUV4 = z
  .tuple([num, num, num, num])
  .describe('[u1, v1, u2, v2] in UV pixels (project resolution space). u2<u1 or v2<v1 mirrors the face.').meta({ id: 'UV' });

export const zFaceName = z.enum(['north', 'south', 'east', 'west', 'up', 'down']).meta({ id: 'Face' });
export const FaceSel = z
  .union([zFaceName, z.literal('all'), z.array(zFaceName).min(1)])
  .describe('A face, a list of faces, or "all". north=-Z, south=+Z, east=+X, west=-X.').meta({ id: 'FaceSelection' });

export const Label = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .describe('Symbolic name for what this op creates. Later ops in the SAME batch refer to it as "$<as>"; the result maps it to the real id.').meta({ id: 'Label' });

export const NodeRef = z
  .string()
  .min(1)
  .describe('Node address: short id ("a1b2c3d4"), name path ("body/head/left_eye", duplicates as "cube[2]"), unique name ("head"), or "$label" from an earlier op in the batch.').meta({ id: 'NodeRef' });
export const NodeRefs = z.union([NodeRef, z.array(NodeRef).min(1)]).describe('One node address or a list of them.').meta({ id: 'NodeRefs' });
export const ParentRef = z
  .union([NodeRef, z.null()])
  .describe('Parent group address; null or omitted = model root.').meta({ id: 'ParentRef' });

export const TextureRef = z
  .string()
  .min(1)
  .describe('Texture name ("stone" or "stone.png"), short id, or "$label" from a texture create/import op.').meta({ id: 'TextureRef' });

export const Color = z
  .string()
  .regex(/^(#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|transparent|\$[A-Za-z_][A-Za-z0-9_]*\.\d)$/)
  .describe('"#rrggbb", "#rrggbbaa", "transparent", or "$ramp.N" (tone N of a ramp made earlier in the batch, 0 = darkest).').meta({ id: 'Color' });

export const Revision = z
  .string()
  .regex(/^[0-9a-f]{12}$/)
  .describe('Revision token returned by a previous call (12 hex chars).').meta({ id: 'Revision' });

export const ModelFormatName = z.enum(['java_block', 'java_item', 'bedrock_entity', 'generic']);

/**
 * How a tool addresses a model.
 * - Headless: `file` is REQUIRED (path relative to the primary --root, forward or back slashes;
 *   "@name/path" addresses another root when several are served). `project` is ignored.
 * - Desktop: both optional. `project` (id from model_list) wins; else `file` selects the open project
 *   saved at that path; else the active project.
 */
export const TargetShape = {
  file: z
    .string()
    .min(1)
    .optional()
    .describe('Headless (required): .bbmodel path relative to the server root, e.g. "blocks/lantern.bbmodel" ("@name/..." for another root). Desktop: optional, selects the open project saved at that path.'),
  project: z
    .string()
    .min(1)
    .optional()
    .describe('Desktop only: project id from model_list (default: the active project). Ignored by headless.'),
};

// ------------------------------------------------------------------ shared outputs

export const BoundsOut = z
  .object({ min: zVec3, max: zVec3, size: zVec3 })
  .describe('World-space axis-aligned bounds in px, rotations included.').meta({ id: 'Bounds' });

export const ModelRefOut = {
  file: z.string().optional().describe('Headless: path relative to root.'),
  project: z.string().optional().describe('Desktop: project id.'),
  revision: Revision,
};

export const Severity = z.enum(['error', 'warning', 'info']);

export const Issue = z.object({
  rule: z.string().describe('Rule id, e.g. "java.rotation_angle", "lint.z_fighting".'),
  severity: Severity,
  message: z.string(),
  path: z.string().optional().describe('Name path of the node concerned.'),
  id: z.string().optional().describe('Short id of the node concerned.'),
  suggested_ops: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe('Ops that fix the issue; pass them unchanged to model_edit.'),
  suggested_texture_ops: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe('texture_edit ops that fix the issue (texture problems); pass them unchanged to texture_edit.'),
  other_id: z.string().optional().describe('Pairwise issues (z_fighting): short id of the other node.'),
}).meta({ id: 'Issue' });
export type IssueT = z.infer<typeof Issue>;

export const TextureSummary = z.object({
  id: z.string(),
  name: z.string(),
  width: z.number(),
  height: z.number(),
  uv_width: z.number().optional(),
  uv_height: z.number().optional(),
}).meta({ id: 'TextureSummary' });

/**
 * View names = camera position; models face north (-Z) as in Blockbench. front: camera at -Z (sees
 * north faces); back: +Z; right: +X (east faces); left: -X; top: +Y; bottom: -Y; iso: camera at
 * (+X, +Y, -Z) seeing north/east/up; iso_back: (-X, +Y, +Z) seeing south/west/up.
 */
export const RenderView = z
  .enum(['front', 'back', 'left', 'right', 'top', 'bottom', 'iso', 'iso_back'])
  .describe('Camera position; the model faces north (-Z): front sees north faces, right sees east (+X), iso = front-right-top.').meta({ id: 'RenderView' });
