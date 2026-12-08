/**
 * The model op language (`model_edit.ops`), a discriminated union on "op".
 * Semantics are specified here (descriptions) and implemented by core/src/ops.
 * All positions/sizes are pixels: 16 px = 1 block. Rotations are degrees.
 */
import * as z from 'zod';
import {
  zDeg3,
  zFaceName,
  FaceSel,
  LIMITS,
  zName,
  Label,
  NodeRef,
  NodeRefs,
  ParentRef,
  strict,
  TextureRef,
  zUV4,
  zVec2,
  zVec3,
} from './common.js';

const Rot90 = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).meta({ id: 'UvRotation' });
const MarkerColor = z.number().int().min(0).max(7).describe('Outliner marker color index 0..7.').meta({ id: 'MarkerColor' });
const Index = z.number().int().min(0).max(100_000).describe('Position among the parent\'s children (0 = first). Default: last.').meta({ id: 'ChildIndex' });

export const FaceSpec = strict
  .object({
    uv: zUV4.optional(),
    texture: z.union([TextureRef, z.null()]).optional().describe('Texture for this face; null = no texture (face hidden).'),
    rotation: Rot90.optional().describe('UV rotation in degrees.'),
    cullface: z.union([zFaceName, z.literal('')]).optional().describe('Java: cull this face when that side is covered.'),
    tint: z.number().int().min(-1).max(255).optional().describe('Java tint index (-1 = none).'),
    enabled: z.boolean().optional(),
  })
  .describe('Per-face settings. Faces not listed keep their defaults.').meta({ id: 'FaceSpec' });

export const FacesSpec = strict
  .object({
    north: FaceSpec.optional(),
    south: FaceSpec.optional(),
    east: FaceSpec.optional(),
    west: FaceSpec.optional(),
    up: FaceSpec.optional(),
    down: FaceSpec.optional(),
  })
  .describe('Per-face overrides, keyed by face name.').meta({ id: 'Faces' });

/** Cube fields shared by add_cube and add_tree cube nodes. */
const cubeFields = {
  from: zVec3.describe('Min corner [x, y, z] in px (absolute model coordinates, not relative to the parent).'),
  to: zVec3.optional().describe('Max corner in px. Give "to" or "size".'),
  size: zVec3.optional().describe('Size [w, h, d] in px, used instead of "to" (to = from + size).'),
  origin: zVec3.optional().describe('Pivot for rotation. Default: the cube center.'),
  rotation: zDeg3.optional().describe('Rotation around origin, degrees. Java: before 1.21.6 one axis, -45..45 in 22.5 steps; 1.21.6-1.21.10 one axis, -45..45 any angle; 1.21.11+ any axes and any angle.'),
  inflate: z.number().optional().describe('Grow the rendered box by this many px per side without changing from/to.'),
  texture: z.union([TextureRef, z.null()]).optional().describe('Texture for all faces. UVs are auto-packed on free texture space unless "faces" gives them; when the texture is full it grows (power of two, new texels in its main colour) and a warning says so.'),
  faces: FacesSpec.optional(),
  box_uv: z.boolean().optional().describe('Box UV (Minecraft entity layout). Default: the project setting.'),
  uv_offset: zVec2.optional().describe('Box UV origin [u, v] in UV px. Default: auto-packed.'),
  mirror_uv: z.boolean().optional().describe('Box UV: mirror the texture horizontally.'),
  color: MarkerColor.optional(),
  shade: z.boolean().optional().describe('Java: apply directional shading (default true).'),
};

const toOrSize = (v: { to?: unknown; size?: unknown }, ctx: z.RefinementCtx) => {
  if ((v.to === undefined) === (v.size === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'Give exactly one of "to" or "size".' });
  }
};

// ------------------------------------------------------------------ create

export const AddGroupOp = strict
  .object({
    op: z.literal('add_group'),
    as: Label.optional(),
    name: zName,
    parent: ParentRef.optional(),
    index: Index.optional(),
    origin: zVec3.optional().describe('Pivot (bone origin) in px. Default [0,0,0] (Java formats: [8,8,8]).'),
    rotation: zDeg3.optional(),
    color: MarkerColor.optional(),
  })
  .describe('Create an empty group (bone). Use add_tree to create a group with its content in one op.');

export const AddCubeOp = strict
  .object({
    op: z.literal('add_cube'),
    as: Label.optional(),
    name: zName.optional().describe('Default "cube".'),
    parent: ParentRef.optional(),
    index: Index.optional(),
    ...cubeFields,
  })
  .superRefine(toOrSize)
  .describe('Create one cube (cuboid element) from "from" + "to"/"size".');

export const MeshFaceSpec = strict.object({
  vertices: z.array(z.number().int().min(0).max(100_000)).min(3).max(4).describe('Indices into "vertices", counter-clockwise seen from outside.'),
  uv: z.array(zVec2).optional().describe('UV per vertex (same order), in UV px. Default: planar auto UV.'),
  texture: z.union([TextureRef, z.null()]).optional(),
}).meta({ id: 'MeshFace' });

export const AddMeshOp = strict
  .object({
    op: z.literal('add_mesh'),
    as: Label.optional(),
    name: zName.optional().describe('Default "mesh".'),
    parent: ParentRef.optional(),
    index: Index.optional(),
    origin: zVec3.optional().describe('Mesh position; vertices are relative to it. Default [0,0,0].'),
    rotation: zDeg3.optional(),
    vertices: z.array(zVec3).min(3).describe('Vertex positions relative to origin, px.'),
    faces: z.array(MeshFaceSpec).min(1).describe('Triangles or quads.'),
    texture: z.union([TextureRef, z.null()]).optional().describe('Texture for all faces without their own.'),
  })
  .describe('Create a polygon mesh (generic / Bedrock formats only; Java block models cannot contain meshes).');

/** A node of add_tree: `{group: name, children: [...]}` or `{cube: name, from, to|size, ...}`. */
export type TreeNodeT =
  | {
      group: string;
      as?: string;
      origin?: [number, number, number];
      rotation?: [number, number, number];
      color?: number;
      children?: TreeNodeT[];
    }
  | ({ cube: string; as?: string } & Omit<z.infer<typeof AddCubeOp>, 'op' | 'as' | 'name' | 'parent' | 'index'>);

export const TreeGroupNode: z.ZodType<Extract<TreeNodeT, { group: string }>> = z.lazy(() =>
  strict.object({
    group: zName.describe('Group (bone) name.'),
    as: Label.optional(),
    origin: zVec3.optional().describe('Pivot in px.'),
    rotation: zDeg3.optional(),
    color: MarkerColor.optional(),
    children: z.array(TreeNode).optional(),
  }).meta({ id: 'TreeGroup' }),
);

export const TreeCubeNode = strict
  .object({
    cube: zName.describe('Cube name.'),
    as: Label.optional(),
    ...cubeFields,
  })
  .superRefine(toOrSize)
  .meta({ id: 'TreeCube' });

export const TreeNode: z.ZodType<TreeNodeT> = z.lazy(() => z.union([TreeGroupNode, TreeCubeNode])).meta({ id: 'TreeNode' }) as z.ZodType<TreeNodeT>;

export const AddTreeOp = strict
  .object({
    op: z.literal('add_tree'),
    parent: ParentRef.optional(),
    index: Index.optional(),
    nodes: z.array(TreeNode).min(1).describe('Nodes to create: {group, origin?, rotation?, children?} or {cube, from, to|size, ...}.'),
    mirror: z
      .enum(['x', 'z'])
      .optional()
      .describe('Also create the mirrored half across the center plane. Mirrored copies are named "<name>_r" and originals "<name>_l" (existing _l/_r/left/right suffixes are swapped instead). Nodes that straddle the plane are created once, unmirrored. A group is mirrored as a unit (group_l/group_r) unless its content straddles the plane; to mirror only its children, create the group first and pass it as "parent".'),
    mirror_plane: z
      .number()
      .optional()
      .describe('Coordinate of the mirror plane in px. Default: 8 for Java formats, 0 otherwise.'),
  })
  .describe('Create a nested hierarchy of groups and cubes in ONE op. Labels on mirrored nodes: "$x" = original, "$x_l" / "$x_r" = each side.');

// ------------------------------------------------------------------ change

export const UpdateSet = strict
  .object({
    name: zName,
    from: zVec3,
    to: zVec3,
    size: zVec3.describe('New size in px, keeping "from".'),
    origin: zVec3,
    rotation: zDeg3,
    inflate: z.number(),
    color: MarkerColor,
    visibility: z.boolean(),
    export: z.boolean(),
    box_uv: z.boolean(),
    uv_offset: zVec2,
    mirror_uv: z.boolean(),
    shade: z.boolean(),
  })
  .partial()
  .describe('Absolute values to set. Cube-only fields are rejected on groups.');

export const UpdateOp = strict
  .object({
    op: z.literal('update'),
    target: NodeRefs,
    set: UpdateSet.optional(),
    move: zVec3.optional().describe('Relative translation in px. On a group, moves its whole subtree and pivot.'),
    grow: z.union([z.number(), zVec3]).optional().describe('Cubes: px added on EACH side (negative shrinks). [x,y,z] per axis.'),
    rotate_by: zDeg3.optional().describe('Degrees added to the current rotation.'),
  })
  .describe('Change nodes with absolute ("set") and/or relative (move, grow, rotate_by) values. Relative values apply after "set".');

export const DeleteOp = strict
  .object({ op: z.literal('delete'), target: NodeRefs })
  .describe('Delete nodes; deleting a group deletes its subtree.');

export const ReparentOp = strict
  .object({
    op: z.literal('reparent'),
    target: NodeRefs,
    parent: ParentRef,
    index: Index.optional(),
  })
  .describe('Move nodes under another group (null = root). Coordinates are kept as-is (they are absolute).');

export const RenameOp = strict
  .object({ op: z.literal('rename'), target: NodeRef, name: zName })
  .describe('Rename one node.');

export const SetPivotOp = strict
  .object({
    op: z.literal('set_pivot'),
    target: NodeRef,
    origin: z.union([zVec3, z.enum(['center', 'bottom_center', 'top_center'])]).describe('New pivot in px, or a point of the node bounds.'),
  })
  .describe('Set the rotation pivot (origin) without moving the geometry.');

// ------------------------------------------------------------------ repeat

export const DuplicateOp = strict
  .object({
    op: z.literal('duplicate'),
    target: NodeRef,
    as: Label.optional().describe('Copies get "$<as>_1".."$<as>_N"; "$<as>" = the first copy.'),
    count: z.number().int().min(1).max(LIMITS.maxDuplicateCount).default(1),
    offset: zVec3.optional().describe('Translation per copy in px (copy i moves i*offset).'),
    rotate_step: zDeg3.optional().describe('Rotation per copy in degrees (copy i rotates i*rotate_step around "pivot").'),
    pivot: zVec3.optional().describe('Center for rotate_step. Default: the target pivot.'),
    parent: ParentRef.optional().describe('Default: same parent as the target.'),
    name: z.string().min(1).max(LIMITS.maxNameLength).optional().describe('Name template; "{i}" = copy number from 1. Default: original name + "_" + i.'),
  })
  .describe('Copy a node or subtree N times with cumulative offset/rotation (fence posts, teeth, stairs, wheel spokes).');

export const MirrorOp = strict
  .object({
    op: z.literal('mirror'),
    target: NodeRefs,
    axis: z.enum(['x', 'y', 'z']).default('x'),
    plane: z.number().optional().describe('Mirror plane coordinate in px. Default: 8 for Java formats, 0 otherwise.'),
    as: Label.optional(),
    rename: z.boolean().default(true).describe('Swap _l/_r (left/right) suffixes on the copy, or append "_r".'),
  })
  .describe('Create mirrored copies of existing nodes/subtrees (UVs mirrored too).');

// ------------------------------------------------------------------ UV and textures

export const AutoUvOp = strict
  .object({
    op: z.literal('auto_uv'),
    target: z.union([NodeRefs, z.literal('all')]),
    mode: z.enum(['box', 'per_face']).optional().describe('Default: box for box-UV cubes, per_face otherwise.'),
    texture: TextureRef.optional().describe('Also assign this texture. Default: the texture already on the faces, else the first texture.'),
    density: z.number().positive().optional().describe('Texels per model px. Default: texture width / project UV width (1 for a 16 px texture on a 16 px UV space).'),
    padding: z.number().int().min(0).max(8).default(0).describe('Empty texels between packed islands.'),
    grow_texture: z.boolean().default(true).describe('Enlarge the texture (power of two) when the islands do not fit; otherwise fail.'),
  })
  .describe('Lay out non-overlapping UVs for elements on a texture at a consistent texel density.');

export const SetUvOp = strict
  .object({
    op: z.literal('set_uv'),
    target: NodeRefs,
    face: FaceSel.default('all'),
    uv: zUV4.optional(),
    rotation: Rot90.optional(),
    uv_offset: zVec2.optional().describe('Box UV cubes: the box UV origin.'),
    mirror_uv: z.boolean().optional(),
  })
  .describe('Set UV rectangles / rotation explicitly (per face) or the box UV offset.');

export const AssignTextureOp = strict
  .object({
    op: z.literal('assign_texture'),
    target: z.union([NodeRefs, z.literal('all')]),
    texture: z.union([TextureRef, z.null()]).describe('null removes the texture (face hidden).'),
    faces: FaceSel.default('all'),
  })
  .describe('Assign a texture to elements (all faces or selected faces). Groups apply to every element below them.');

// ------------------------------------------------------------------ union

export const ModelOp = z.discriminatedUnion('op', [
  AddGroupOp,
  AddCubeOp,
  AddMeshOp,
  AddTreeOp,
  UpdateOp,
  DeleteOp,
  ReparentOp,
  RenameOp,
  SetPivotOp,
  DuplicateOp,
  MirrorOp,
  AutoUvOp,
  SetUvOp,
  AssignTextureOp,
]);

export type ModelOpT = z.infer<typeof ModelOp>;
export type ModelOpName = ModelOpT['op'];
export const MODEL_OP_NAMES = ModelOp.options.map((o) => o.shape.op.value) as ModelOpName[];
