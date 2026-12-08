# Format cheat sheets

What `model_validate` checks comes from `packages/core/src/validate/` (rules.ts, java-version.ts).
The server also exposes these sheets as MCP resources: `bbmcp://reference/java-block`,
`bbmcp://reference/bedrock-entity`, `bbmcp://guide/style`.

## Minecraft Java block / item

Template `java_block` (resolution 16, one cube `block` 0..16) or `java_item` (one flat cube `item`
[0,0,7.5]→[16,16,8.5]). Both use Blockbench's single "Java Block/Item" format (`java_block`).

Geometry
- Elements are cubes only. Meshes are dropped on export (`java.mesh_not_supported`, error).
  Locators and other non-cube elements are ignored (`java.element_ignored`, warning).
- Every coordinate, `inflate` included, within **-16..32 px** on each axis (`java.element_bounds`,
  error; the suggested op moves the cube back inside, keeping its size).
- Groups exist only in Blockbench. Java JSON has no bones and no group rotation: Blockbench's
  java_block format ignores group rotation, so `model_edit` refuses to set one there (rotate the
  cubes), renders ignore it, and a rotated group in an imported file is reported
  (`java.group_rotation`) and dropped on export (`group_rotation_ignored`).
- Element rotation by target version (`java.rotation_axes`, `java.rotation_angle`, errors):

| Target (`java_version`) | Allowed rotation |
|---|---|
| 1.21.11 (snapshot 25w46a) and later, incl. 26.x — the default "latest" | any axes (applied X, then Y, then Z), any angle |
| 1.21.6 (25w16a) to 1.21.10 | one axis only, any angle within -45..45 |
| before 1.21.6 | one axis only, angle in {-45, -22.5, 0, 22.5, 45} |

  Default target: the model's `java_block_version`, else 1.21.11. Pass `java_version: "1.20.1"`
  to `model_validate` and `model_convert` to target an older game; the validator then suggests
  snapped angles.

Textures and UV
- Per-face UV `[u1, v1, u2, v2]` in project resolution space (16 = one block face at 1 texel/px).
- `java.texture_ref` (error): a face uses a texture missing from the model.
  `java.texture_id` (warning): texture ids must use letters, digits, `_ - . /`.
- `java.particle_texture` (info): no particle texture is marked (break particles use the missing
  texture). Its `suggested_texture_ops` (`texture_edit {op: "set", texture, particle: true}`) fix it.
  `set` also takes `namespace` and `folder`, so the export writes `"<namespace>:<folder>/<name>"`.
- `java.texture_namespace` (info): a used texture has neither namespace nor folder, so the export
  writes the bare name (`"lantern"`), which Minecraft reads as `minecraft:lantern`, a file no pack
  ships. Set the pack or mod location: `texture_edit {op: "set", texture, namespace, folder: "block"}`
  (`"item"` for items). No suggested op: only you know the namespace.
- Faces with `texture: null` are not drawn in game. `cullface` hides a face when the neighboring
  block covers that side: set it on faces flush with the block boundary.
- A taller-than-wide Java texture is read as an animation strip: keep textures square
  (`auto_uv` grows them square for that reason).

Export: `model_convert {format: "java_block" | "java_item"}` → `<name>.json` + one PNG per texture
next to the model; `java_item` writes `gui_light` and no `ambientocclusion`. The JSON's
`format_version` records the target version (the game ignores it). Texture references are the
texture names; in a resource pack they become `"<namespace>:block/<name>"`.

## Minecraft Bedrock entity

Template `bedrock_entity`: format `bedrock`, box UV, texture 64x64 (pass `texture_size: [64, 32]`
for the classic mob skin size), one root bone `root` at [0,0,0]. Model centered on x = 0, z = 0,
feet on y = 0, facing north (-Z).

Bones
- Bones are groups. Names unique, case-insensitive (`bedrock.bone_name_unique`, error): children
  refer to their parent by name.
- Pivot (`origin`) at the joint: neck for the head, hip/shoulder top for legs, base for tails, so
  animations rotate naturally (`bedrock.pivot`).
- Cubes outside any bone go into an implicit `bb_main` bone on export (`bedrock.root_elements`,
  warning; the suggested ops add a bone and reparent).
- Conventional names (vanilla style, helps animators): `root` > `body`, `head`, `leg0..leg3` or
  `leg_front_l` ..., `tail`, `wing_l`/`wing_r`. Mirror with `add_tree mirror: "x"`.
- No meshes in classic geometry (`bedrock.mesh_not_supported`).

<a id="box-uv-net"></a>
### Box UV net

Each cube stores only `uv_offset [u, v]`. Its net is `2*(w+d)` wide and `d+h` tall
(w = x size, h = y size, d = z size), and must fit inside the texture (`bedrock.uv_bounds`, error):

```
        u     u+d     u+d+w   u+d+2w
v       ·      [ up  ] [ down ]                 (d rows)
v+d   [east ] [north ] [ west ] [ south ]       (h rows)
        u     u+d     u+d+w   u+2d+w   u+2d+2w
```
- `east` is seen from +X: its left column is the +Z (back) end, its right column the -Z (front) end.
- `west` is seen from -X: left column = front (-Z), right column = back (+Z).
- `up`: the bottom row of its rectangle touches the north face (front); the top row is the back.
- `north` is the face looking forward (the creature's face on a head cube).
- Mirrored copies (`mirror: "x"`) keep the same `uv_offset` and toggle `mirror_uv`: paint one side.
- Sizes are floored to whole pixels by Blockbench for box UV: keep box-UV cube sizes integral
  (positions may be half pixels). `bedrock.box_uv_size` warns when face UVs do not match the size.
- `bedrock.texture_size` (warning, info for an integer multiple): the PNG size should match the
  model texture size.

Export: `model_convert {format: "bedrock_geometry", identifier: "geometry.<name>"}` →
`<name>.geo.json` (format_version 1.12.0; 1.16.0 with bone bindings; 1.21.0 with per-face UV
rotation) + PNG. Cube names are not stored by the format (reported in `lossy`).

Animations are authored with `animation_edit` (recipes: [animation.md](animation.md)). Its values
are Blockbench's own (what the Animate tab shows): never pre-negate anything for Bedrock, the
export below does the mirroring.

Animations: `model_convert {format: "bedrock_animation"}` → `<name>.animation.json`
(format_version 1.8.0, Blockbench's "Export Animations" output: keys are the animation names, e.g.
`animation.fox_kit.walk`; bones by group name; position X and rotation X/Y mirrored). Import with
`{action: "import", format: "bedrock_animation", source}` into an existing model: bones match
groups by name ignoring case (an unknown bone is kept and reported `bone_not_in_model`),
`animation_mode: "replace"` (default) or `"add"`. Lossy steps are listed (bezier curves are
sampled, IK is not sampled, animation controllers are not supported). Lints, every format:
`lint.anim_empty`, `lint.anim_target_missing` (keyframes on a bone that does not exist),
`lint.anim_keyframe_time` (outside the animation length), `lint.anim_duplicate_keyframe` (two
keyframes on the same exported time), `lint.anim_non_finite` (error: NaN or Infinity).

## Quality lints (every format)

| Rule | Default severity | Meaning / fix |
|---|---|---|
| `lint.z_fighting` | warning | coplanar same-facing faces overlap; `other_id` is the partner, the suggested op moves or shrinks the smaller cube's coplanar side by 0.01 px (box UV: move or inflate, layout kept) |
| `lint.hidden_element` | warning | an element lies strictly inside an unrotated cube with six opaque faces (`other_id`), so it never shows; when that cube hides only it, the suggested op deletes it (render unchanged); when it hides several, no op: delete the cube if it is a leftover (the java_block template's `block`), else the hidden elements |
| `lint.zero_size` | warning (info when flat on one axis) | a cube without volume; flat planes are OK for cards (bails, grass) |
| `lint.uv_inverted` | info | mirrored face UV (expected on mirrored per-face cubes) |
| `lint.uv_degenerate` | warning | textured face with a zero-area UV; suggested `auto_uv per_face` |
| `lint.uv_out_of_bounds` | warning | UV leaves the texture; suggested `set_uv` shift |
| `lint.face_without_texture` | warning | visible face has no texture; suggested `assign_texture` |
| `lint.face_transparent` | warning | every texel under a face's UV is transparent, in every frame of an animated texture (the face is invisible): paint it |
| `lint.unused_texture` | warning | a texture no face uses; `suggested_texture_ops` deletes it |
| `lint.texel_density` | info (warning beyond 2x) | element density far from the model median; suggested `auto_uv` at the median density |
| `java.display_limits` | warning | display translation outside ±80 or scale above 4 (the game clamps them) |
| `lint.duplicate_name` | warning | siblings share a name; suggested `rename` |
| `lint.floating` | warning | an element or cluster does not touch the main body |
| `lint.missing_symmetry` | warning | a `_l`/`_r` part has no mirror partner; suggested `mirror` |

`model_edit` runs the fast subset on the touched nodes (warnings in the result); `model_validate`
runs everything. Apply `suggested_ops` unchanged with `model_edit`.
