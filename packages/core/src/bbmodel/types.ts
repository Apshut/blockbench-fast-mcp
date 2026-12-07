/**
 * TypeScript types for the Blockbench project file (`.bbmodel`), as written by Blockbench 5.x
 * (`meta.format_version: "5.0"`). Source of truth: JannisX11/blockbench `js/formats/bbmodel.js`
 * (codec `compile`/`parse`), `js/outliner/types/{cube,group,mesh}.js`, `js/outliner/abstract/face.ts`,
 * `js/texturing/textures.js`. See docs/SOURCES.md for the exact commit.
 *
 * Every object type carries an index signature: unknown keys are legal and MUST be preserved
 * untouched by every module (lossless round trip). Only the fields listed here are interpreted.
 *
 * Units: positions are Blockbench pixels (16 px = 1 block). Rotations are Euler degrees.
 * UVs are in "UV pixels": [0, resolution.width] x [0, resolution.height] (or the texture's
 * uv_width/uv_height in formats with per-texture UV size, such as `free`).
 */

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
/** [x1, y1, x2, y2] in UV pixels. x2 < x1 or y2 < y1 means the face is mirrored. */
export type UV4 = [number, number, number, number];

export type FaceName = 'north' | 'south' | 'east' | 'west' | 'up' | 'down';
export const FACE_NAMES: readonly FaceName[] = ['north', 'east', 'south', 'west', 'up', 'down'];

/** Known `meta.model_format` ids (Blockbench `Formats`). Others are preserved as strings. */
export type KnownModelFormat =
  | 'free' // "Generic Model"
  | 'java_block' // "Java Block/Item"
  | 'bedrock' // "Bedrock Entity"
  | 'bedrock_block'
  | 'bedrock_old' // legacy Bedrock entity
  | 'modded_entity'
  | 'optifine_entity'
  | 'skin'
  | 'image';

export interface BbMeta {
  [key: string]: unknown;
  /** "5.0" for Blockbench 5.x. Older files: "4.x", "3.x". */
  format_version: string;
  model_format: KnownModelFormat | (string & {});
  /** Project-wide box UV (Minecraft entity style). Cubes may override with their own `box_uv`. */
  box_uv?: boolean;
  backup?: boolean;
}

export interface BbResolution {
  [key: string]: unknown;
  width: number;
  height: number;
}

/**
 * A face texture reference as stored IN THE FILE: the index of the texture in the top-level
 * `textures` array (Blockbench compiles `Texture.all.indexOf(tex)`), `null` for "explicitly no
 * texture" (face invisible in most formats), or absent / `false` for "no texture assigned".
 */
export type BbFaceTexture = number | null | false | undefined;

export interface BbCubeFace {
  [key: string]: unknown;
  uv: UV4;
  texture?: BbFaceTexture;
  /** 0 | 90 | 180 | 270. Omitted when 0. */
  rotation?: number;
  /** Java tint index; default -1 (omitted). */
  tint?: number;
  /** '' | FaceName. */
  cullface?: string;
  material_name?: string;
  /** Default true; written only when false. */
  enabled?: boolean;
}

export interface BbElementBase {
  [key: string]: unknown;
  uuid: string;
  name: string;
  /** 'cube' | 'mesh' | 'locator' | 'null_object' | 'texture_mesh' | 'billboard' | 'spline' | 'armature' ... */
  type?: string;
  /** Pivot point. Cubes: absolute model coords. Meshes: position of the mesh; vertices are relative to it. */
  origin?: Vec3;
  /** Euler degrees around `origin`. Omitted when all zero. */
  rotation?: Vec3;
  visibility?: boolean;
  export?: boolean;
  locked?: boolean;
  /** Marker color index (0..7). */
  color?: number;
}

export interface BbCube extends BbElementBase {
  type?: 'cube';
  /** Absolute model coordinates (NOT relative to the parent group). */
  from: Vec3;
  to: Vec3;
  /** Grows the rendered box by this many px on every side without changing from/to. */
  inflate?: number;
  /** Per-axis scale of the rendered box around its center. Written only when != [1,1,1]. */
  stretch?: Vec3;
  /** Per-cube box UV flag (overrides meta.box_uv when the format has optional box UV). */
  box_uv?: boolean;
  /** Box UV origin [u, v]. Omitted when [0, 0]. */
  uv_offset?: Vec2;
  mirror_uv?: boolean;
  shade?: boolean;
  rescale?: boolean;
  /** 0 = off, 1 = auto UV, 2 = relative auto UV. */
  autouv?: number;
  light_emission?: number;
  render_order?: string;
  faces: Partial<Record<FaceName, BbCubeFace>>;
}

export interface BbMeshFace {
  [key: string]: unknown;
  /** UV per vertex key: { [vertexKey]: [u, v] } in UV pixels. */
  uv: Record<string, Vec2>;
  /** 3 or 4 vertex keys (Blockbench supports n-gons but writes sorted keys). */
  vertices: string[];
  texture?: BbFaceTexture;
}

export interface BbMesh extends BbElementBase {
  type: 'mesh';
  /** Vertex positions relative to `origin`, keyed by short random ids. */
  vertices: Record<string, Vec3>;
  faces: Record<string, BbMeshFace>;
  shading?: string;
  seams?: Record<string, string>;
}

/** Any other element type (locator, null_object, texture_mesh, billboard, spline, armature...). Preserved as-is. */
export interface BbOtherElement extends BbElementBase {
  type: string;
}

export type BbElement = BbCube | BbMesh | BbOtherElement;

/**
 * A group ("bone" in Bedrock) as stored in the top-level `groups` array (format 5.0).
 * Blockbench serializes the whole Group instance, so real files contain extra keys
 * (`selected`, `primary_selected`, `_static`, `children: []`...) which are preserved untouched.
 */
export interface BbGroup {
  [key: string]: unknown;
  uuid: string;
  name: string;
  /** Pivot point, absolute model coordinates. */
  origin: Vec3;
  /** Euler degrees around `origin`; applied to all descendants. */
  rotation?: Vec3;
  color?: number;
  export?: boolean;
  visibility?: boolean;
  locked?: boolean;
  isOpen?: boolean;
  shade?: boolean;
  mirror_uv?: boolean;
  reset?: boolean;
  autouv?: number;
  /** Bedrock: binding expression. */
  bedrock_binding?: string;
  /** Per-group texture uuid (formats with per_group_texture). */
  texture?: string;
}

/**
 * Outliner entry (format 5.0): an element uuid string, or a node with children (`{uuid, isOpen,
 * children}`) — normally a group, but any node type with children (e.g. armatures) uses this form.
 * Legacy files (format < 5.0) inline full group data here (`name`, `origin`, ... ) and have no
 * top-level `groups` array; the parser lifts that data into `groups`.
 */
export type BbOutlinerEntry = string | BbOutlinerNode;
export interface BbOutlinerNode {
  [key: string]: unknown;
  uuid: string;
  isOpen?: boolean;
  children: BbOutlinerEntry[];
}

export interface BbTexture {
  [key: string]: unknown;
  uuid: string;
  name: string;
  /** Absolute path on the author's machine. NEVER read unless it resolves inside the headless root. */
  path?: string;
  /** Path relative to the .bbmodel file (forward slashes). */
  relative_path?: string;
  folder?: string;
  namespace?: string;
  /** Java texture variable key, e.g. "0", "particle"... */
  id?: string;
  group?: string;
  /** Pixel size of the image. */
  width?: number;
  height?: number;
  /** UV space size of this texture (formats with per-texture UV size). */
  uv_width?: number;
  uv_height?: number;
  particle?: boolean;
  use_as_default?: boolean;
  layers_enabled?: boolean;
  render_mode?: string;
  render_sides?: string;
  wrap_mode?: string;
  pbr_channel?: string;
  file_format?: string;
  frame_time?: number;
  frame_order_type?: string;
  frame_order?: string;
  frame_interpolate?: boolean;
  visible?: boolean;
  internal?: boolean;
  saved?: boolean;
  /** Embedded image as a data URL (`data:image/png;base64,...`) when `internal` / embedded. */
  source?: string;
  layers?: unknown[];
}

/**
 * The whole file. Top-level keys this project does not interpret (animations,
 * animation_controllers, display, texture_groups, collections, reference_images, export_options,
 * editor_state, history, overrides, timeline_setups, unhandled_root_fields, format-specific
 * properties such as `parent`, `ambientocclusion`, `front_gui_light`, `visible_box`,
 * `model_identifier`, `variable_placeholders`...) are preserved untouched and in order.
 */
export interface BbModel {
  [key: string]: unknown;
  meta: BbMeta;
  name?: string;
  model_identifier?: string;
  resolution: BbResolution;
  elements: BbElement[];
  groups: BbGroup[];
  outliner: BbOutlinerEntry[];
  textures: BbTexture[];
  animations?: unknown[];
  display?: Record<string, unknown>;
}

export function isCube(el: BbElement): el is BbCube {
  return el.type === undefined || el.type === 'cube';
}

export function isMesh(el: BbElement): el is BbMesh {
  return el.type === 'mesh';
}

/** The `meta.format_version` this project writes. */
export const BBMODEL_FORMAT_VERSION = '5.0';
