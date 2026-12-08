/**
 * Text resources: format reference sheets and the modeling style guide. Rule lists are generated
 * from validate/ RULES so the sheets never drift from what model_validate checks.
 */
import { LATEST_JAVA_VERSION, RULES, type RuleSet } from '@bbmcp/core';

function ruleLines(set: RuleSet, prefix: string): string {
  return RULES.filter((r) => r.sets.includes(set) && r.id.startsWith(prefix))
    .map((r) => `- \`${r.id}\` (${r.defaultSeverity}): ${r.description}`)
    .join('\n');
}

export function javaBlockSheet(): string {
  return `# Minecraft Java block / item models: limits checked by model_validate

Template: model_create {template: "java_block"} (16x16x16 block) or "java_item" (flat item).
Blockbench format id: java_block (one "Java Block/Item" format). Units: 16 px = 1 block.

## Geometry
- Elements are cubes only (no meshes, no locators). from/to are absolute model coordinates.
- Every coordinate (inflate included) must stay within -16..32 px on each axis.
- Groups exist only in Blockbench: Java JSON has no bones and no group rotation
  (export bakes a group rotation into its cubes when it can, and reports it as lossy).
- Element rotation depends on the game version (latest = ${LATEST_JAVA_VERSION}):
  - 1.21.11 (snapshot 25w46a) and later: rotation around several axes, any angle.
  - 1.21.6 (snapshot 25w16a) to 1.21.10: one axis only, any angle within -45..45.
  - Before 1.21.6: one axis only, angle in {-45, -22.5, 0, 22.5, 45}.
  Pass java_version to model_validate / model_convert to target an older version
  (default: the model's java_block_version, else latest).

## Textures and UVs
- Faces reference texture variables ("#0", "#side"); per-face UV [u1, v1, u2, v2] in 0..16 units
  scaled from the project resolution. Mark one texture as particle for break particles.
- Faces with no texture are not drawn in game.

## Rules (rule id, default severity)
${ruleLines('java_block', 'java.')}

## Export
model_convert {format: "java_block" | "java_item"} writes <name>.json plus one PNG per texture,
inside the root, and lists every lossy step (meshes dropped, rotations snapped, group rotations baked).
`;
}

export function bedrockEntitySheet(): string {
  return `# Minecraft Bedrock entity geometry: limits checked by model_validate

Template: model_create {template: "bedrock_entity"}: box UV, 64x64 texture, one root bone "root".
Blockbench format id: bedrock. Units: 16 px = 1 block; the model is centered on x = 0, z = 0.

## Bones
- Bones are groups. Names must be unique (case-insensitive): children refer to the parent by name.
- Each bone has a pivot (origin); rotations happen around it. Animate bones, not cubes.
- Cubes outside any bone are exported into an implicit "bb_main" bone.
- No meshes in the classic geometry export (they are dropped and reported).

## UVs and texture
- Box UV: each cube stores only uv_offset [u, v]; the unfolded box needs 2*(w+d) by d+h pixels
  starting there, and must fit inside the texture size (resolution).
- The PNG size should match the model texture size.
- Mirrored halves: mirror_uv flips the box layout horizontally for the copy.

## Rules (rule id, default severity)
${ruleLines('bedrock_entity', 'bedrock.')}

## Export
model_convert {format: "bedrock_geometry"} writes <name>.geo.json plus the texture PNG, inside the
root, with format_version 1.12.0 (1.16.0 with bone bindings, 1.21.0 with per-face uv_rotation), as
Blockbench writes it.

## Animations
Animate bones with animation_edit: create_animation {name: "animation.<model>.walk", loop, length},
set_keyframes {bone, rotation/position/scale: [{time, value}], interpolation}, copy_keyframes
(offset half the length for the opposite legs, mirror for left/right), remove_keyframes,
update_animation, delete_animation. Rotation values are degrees added to the bone's rest rotation,
position values px offsets, scale values factors; times snap to the frame rate (24 fps default,
snapping: 20 for ticks). model_render {animation, time: [0, 0.25, 0.5, 0.75]} shows the poses.
model_convert {format: "bedrock_animation"} writes <name>.animation.json (format_version 1.8.0, as
Blockbench's Export Animations). {action: "import", format: "bedrock_animation", source} adds the
animations of a file to the model "file": bones map to groups by name (ignoring case), a
same-named animation is replaced (animation_mode "add" keeps both). model_inspect lists the
animations (detail "animations" prints every keyframe); the lint.anim_* rules check them.
`;
}

export function lintSheet(): string {
  return `## Quality lints (all formats)
${ruleLines('generic', 'lint.')}`;
}

export const STYLE_GUIDE = `# Blockbench modeling style guide (for agents)

## Workflow
1. Block out the silhouette first with a few cubes; check it with model_render {silhouette: true}.
2. Build in ONE model_edit batch: add_tree for nested groups and cubes, mirror:"x" for left/right
   halves, "as" labels + "$label" references, duplicate (count, offset, rotate_step) for repeats.
3. Look at the image every model_edit returns. Review a full sheet (model_render) after each major step.
4. Texture with texture_edit, then run model_validate and apply its suggested_ops unchanged.
5. Fix every error and warning before export (model_convert).

## Proportions and scale
- 16 px = 1 block. Keep the texel density consistent: one texture pixel per model pixel at
  16x16 per block. Avoid stretched or squashed texels (lint.texel_density flags them).
- Prefer whole-pixel coordinates; use half pixels only for thin details.
- Keep parts touching: floating pieces read as mistakes (lint.floating).

## Symmetry
- Model one side and mirror it (add_tree mirror:"x" or the mirror op) instead of retyping it.
  Name sides with _l / _r so model_validate can check the pair.

## Texturing
- Small palettes: 3 to 5 tones per material, made with texture_edit {op: "ramp"} (hue-shifted:
  shadows cooler, highlights warmer). Use "$ramp.N" colors in later ops of the same batch.
- Paint exact pixel art with {op: "pixels"} palette rows.
- Light comes from above: top faces lighter, bottom darker. Do NOT pillow-shade (dark outline on
  every face edge); shade by form instead.
- Give every visible face a texture; leave no unused textures.

## Review checklist
- Silhouette reads at thumbnail size; no z-fighting (coplanar overlapping faces).
- Proportions match the reference; symmetric parts really are mirror images.
- Pivots sit at joints (Bedrock bones), so animation rotates parts naturally.
- model_validate reports no errors.
`;
