---
name: blockbench-modeling
description: Build, texture, animate, review and export good-looking Blockbench models (Minecraft Java block/item models, Bedrock entities, generic low-poly/voxel props) with the Blockbench MCP tools in very few turns. Use when the user asks to create, edit, texture, animate, fix, validate, render or export a .bbmodel, a Minecraft block/item/mob model, a Bedrock geometry or animation, or any blocky low-poly asset.
when_to_use: Triggers include "make a Minecraft lantern/chair/sword", "model a small creature for Bedrock", "texture this bbmodel", "make it walk / give it an idle / attack animation", "animate the tail", "why does my block model look wrong", "export to Java JSON / geo.json", "export or import Bedrock animations (.animation.json)", "render a sheet of the model", or any request that names Blockbench, bbmodel, cubes, bones, keyframes, box UV, texture atlas, pixel-art texture for a 3D model.
---

# Blockbench modeling

You drive Blockbench through the `blockbench` MCP server (tools `model_*`, `texture_edit`,
`animation_edit`, `app_control`). The same tools work in two modes:
- **Headless** (this plugin's default server): `.bbmodel` files under the project's `models/`
  folder. Pass `file` (path relative to that root, e.g. `"lantern.bbmodel"`) to EVERY call. When
  the server has several roots (the instructions list them), another root is addressed as
  `"@name/path"`; paths printed by `model_list` and results are already in that form: pass them
  back unchanged.
- **Desktop** (optional HTTP server of the Blockbench plugin): tools act on the project open in
  Blockbench; `file` is optional, each `model_edit` / `animation_edit` call is one Ctrl+Z step.

Goal: idea → valid, good-looking model in as few **turns** as possible, looking at an image after
every step. Count turns, not tools: independent read-only calls go in the SAME turn (parallel).

## The efficient loop (5-6 turns for a whole model)

| Turn | Call(s) | Notes |
|---|---|---|
| 1 | `model_create` (new) or `model_inspect` (existing, once) | Never re-inspect "just in case": ids, `$labels` and `revision` come back in every result. |
| 2 | `texture_edit` | Plan the UV atlas FIRST (see "UV plan"), then paint it in ONE batch: `ramp` per material, `fill`, `pixels` rows. |
| 3 | `model_edit` with `render: "sheet"` | ONE batch: `delete` template cube if needed + `add_tree` (nested groups + cubes, `mirror: "x"`, explicit face UVs or box `uv_offset`). Read the returned image. |
| 4 | `model_render {silhouette: true}` + `model_render {uv: true}` + `model_validate` | All read-only: send them together in one turn. |
| 5 | `model_edit` / `texture_edit` fixes | Paste `suggested_ops` from validate unchanged; fix what the images show. Skip if clean. |
| 6 | `model_convert` | `java_block` / `java_item` / `bedrock_geometry` / `bedrock_animation` / `png`. Lists every lossy step. |

Turns 2 and 3 can come in either order. Texture first suits a Java model with a planned per-face
atlas: the first `model_edit` image already shows the painted model. Geometry first suits Bedrock
box UV (the `uv_offset`s fix where each net lands, then you paint the nets with `uv_overlay: true`)
and quick block-outs whose shape is still unknown (review the clay sheet and silhouette, then paint).

Writes to the same file must be sequential (each write returns a new `revision`; concurrent writes
fail with `REVISION_MISMATCH`). Reads (`model_render`, `model_inspect`, `model_validate`) are safe in
parallel.

## model_edit essentials

- Units: **px, 16 px = 1 block.** Cube `from`/`to` are ABSOLUTE model coordinates (never relative
  to the parent group). Rotations are degrees around `origin` (pivot). +Y up, north = -Z, east = +X.
  Models face north: the `front` view looks at north faces.
- Give a cube exactly one of `to` or `size`.
- **Always set `texture`** on cubes (or `assign_texture` at the end): a cube created without one
  has untextured faces even when the model has a single texture (`lint.face_without_texture`).
- `add_tree` nodes: `{group, origin?, rotation?, children?}` or `{cube, from, to|size, texture?,
  faces?, uv_offset?, rotation?, origin?, inflate?}`; put `as: "name"` on anything later ops need,
  refer to it as `"$name"` in the SAME batch; the result maps labels to ids.
- `mirror: "x"` builds the other half: one-sided nodes are copied with `_l` (original) / `_r`
  (copy) names; nodes that straddle the plane (Java: x = 8, others: x = 0) are created once. A group
  whose children are all on one side is mirrored as a whole (it becomes `name_l` / `name_r`), so
  attach a straddling part to the straddling parent group, not to a one-sided one.
- Repeats: `duplicate {target, count, offset, rotate_step, pivot, name: "post_{i}"}`; labels
  `$as_1..$as_N`.
- Change: `update {target, set: {...}, move, grow, rotate_by}`, `set_pivot {origin: "bottom_center"}`,
  `reparent`, `rename`, `delete`, `mirror {target, axis, plane}`.
- UV: `auto_uv {target: "all", mode, density, padding}`, `set_uv {target, face, uv | uv_offset}`,
  `assign_texture {target, texture, faces}`.
- Options: `dry_run`, `validate` (default true: lints come back as `warnings` with
  `suggested_ops`), `render: "none" | "thumb" | "sheet"`, `if_revision`.
- On error the batch is rolled back and the message names the failing op index and close matches
  (`NOT_FOUND (op 2) ... Candidates: lantern/bail_l, ...`): fix that op and resend the batch.

Full option tables: [references/tools.md](references/tools.md).

## Animating (one turn for a whole cycle)

Bedrock entities and generic models only (Java blocks/items have no animations). Bones are
GROUPS; they rotate and scale around their pivot (`origin`), so put pivots at the joints first
(`model_edit set_pivot`, e.g. hip at the top of a leg). Then ONE `animation_edit` batch:

```json
{"file": "fox.bbmodel", "ops": [
  {"op": "create_animation", "name": "animation.fox.walk", "loop": "loop", "length": 1},
  {"op": "set_keyframes", "bone": "leg_front_l", "rotation": [
    {"time": 0, "value": [25, 0, 0]}, {"time": 0.5, "value": [-25, 0, 0]}, {"time": 1, "value": [25, 0, 0]}]},
  {"op": "copy_keyframes", "from": "leg_front_l", "to": "leg_back_r"},
  {"op": "copy_keyframes", "from": "leg_front_l", "to": ["leg_front_r", "leg_back_l"], "offset": 0.5},
  {"op": "set_keyframes", "bone": "body", "interpolation": "catmullrom", "position": [
    {"time": 0, "value": [0, 0, 0]}, {"time": 0.25, "value": [0, 0.5, 0]}, {"time": 0.5, "value": [0, 0, 0]},
    {"time": 0.75, "value": [0, 0.5, 0]}, {"time": 1, "value": [0, 0, 0]}]}
]}
```

- Values ADD to the rest pose: `rotation` degrees [x, y, z] around the pivot (x = pitch: a leg
  swings forward/back; y = turn; z = roll), `position` px, `scale` factors (`1.05` = one value for
  all axes). Molang strings work: `"math.sin(query.anim_time * 360) * 5"` (degrees).
- Loops: the last keyframe equals the first; `copy_keyframes` `offset: length / 2` gives the
  opposite phase (other legs, arms), `mirror: true` copies left to right (rotation Y/Z and
  position X negated).
- Interpolation per op or per keyframe: `linear`, `catmullrom` (smooth: bobbing, tails, breathing),
  `step` (snaps). Same time = replace; `replace: true` clears the bone's channel first.
- Times snap to the frame rate (24 fps; `snapping: 20` for 0.05 s ticks); the result says so.
- The result lists every track and shows 4 frames (iso). Look at them, then
  `model_render {animation: "walk", time: [0, 0.25, 0.5, 0.75], views: ["right"]}` for a side view.
  `model_inspect {detail: "animations"}` prints every keyframe of an existing model.
- Bedrock names: `"animation.<model>.<action>"`; ops may address it as `"walk"`. Export with
  `model_convert {format: "bedrock_animation"}`.

Motion recipes (walk, idle, attack, fly, swim) and amplitudes: [references/animation.md](references/animation.md).

## UV plan (decide it before painting)

- **Java block/item (per-face UV):** the texture is usually 16x16 and UV px = texture px. Draw a
  small atlas map in your head or as a comment: one rectangle per distinct face look
  (e.g. `body side 6x7 @0,0`, `post side 1x7 @6,0`, `top 8x8 @8,0`). Faces with the same look SHARE
  a rectangle. Give every cube `faces: {north: {uv: [u1,v1,u2,v2]}, ...}` pointing at it.
  Rectangle size = face size in px (texel density 1). The atlas for a 14-cube lantern fits 16x16.
- **Bedrock entity (box UV):** give each cube `uv_offset: [u, v]`; its net needs `2*(w+d)` by `d+h`
  texels. Mirrored limbs share the offset (`mirror_uv` is toggled for you). The net layout is in
  [references/formats.md](references/formats.md#box-uv-net). Pack nets left to right, top to bottom.
- **Unknown layout / many parts:** `auto_uv {target: "all", padding: 1}` packs islands at a
  consistent density, then `model_render {uv: true}` (or `texture_edit {uv_overlay: true}`) shows
  each face's rectangle labeled `element:face` (small faces: element name, face name or initial
  N/E/S/W/U/D). Costs one extra turn before painting.

## texture_edit essentials

- Coordinates are TEXTURE pixels, origin top-left, y down.
- `ramp {as: "iron", base: "#474d5e", tones: 4-5, hue_shift: 10-25, contrast: 0.4-0.6}` returns
  colors darkest first; later ops use `"$iron.0"` .. `"$iron.4"`. Hand-picked hex colors are fine
  too (often better for skin tones, glow, and accents).
- `pixels {x, y, palette: {"k": "#1b1a26", ...}, rows: ["kddk", ...]}` paints exact pixel art; a
  character missing from the palette (".") leaves the pixel unchanged, so you can paint several
  regions with separate `pixels` ops or one big 64-char-wide grid.
- `fill` (whole texture or region; start with `{op: "fill", color: "transparent"}` for a clean
  atlas), `rect`, `line`, `outline`, `gradient {steps}` for banded gradients, `create`, `resize`,
  `import_png`.
- `uv_overlay: true` draws every textured face's rectangle on the preview. Faces with no texture
  assigned are not drawn: assign textures first.

## Art direction (what makes it look good)

1. **Silhouette first.** Block out big shapes; check `model_render {silhouette: true}` with
   front/right/top/iso. The shape must read as the object in black alone. Exaggerate the one
   feature that identifies it (fox: ears + tail; lantern: cage + bail). Make the head or key part
   wider/bigger than the body for cute creatures.
2. **Scale and proportions.** 16 px = 1 block. A Java block lives in 0..16 (max -16..32). A
   player is 32 px tall; most small mobs fit inside one block (16 px). Whole-pixel sizes; half pixels only for thin
   details (bails, handles) - never for box-UV cube sizes.
3. **Consistent texel density.** 1 texel per model px everywhere (16x16 texture per block face).
   Do not stretch a 4 px texture strip over a 10 px face. `lint.texel_density` flags outliers.
4. **Mirror, don't retype.** Model one side, `mirror: "x"`. Same for UVs: mirrored parts share the
   texture region.
5. **Small palettes, ramps.** 2-4 materials, 3-5 tones each, hue-shifted: shadows cooler and more
   saturated toward red/violet/blue, highlights warmer toward yellow. Avoid pure black/white: use a
   plum/indigo "black" and a cream "white".
6. **Shade by form, light from above.** Top faces lightest, sides mid, bottoms darkest; the
   renderer adds face shading too, so keep texture shading gentle. **No pillow shading** (a dark
   ring on every face edge, light in the middle). Rims and seams only where the object really has
   them.
7. **No noise soup.** Random speckles and alternating dashes read as dirt at game scale. Use
   clusters of 2-4 pixels, a few deliberate details (eyes, rivets, a seam) and large calm areas.
8. **Readable contrast.** The key feature (face, flame, gem) gets the highest value contrast;
   the rest stays within a narrow value range. Check the `front` view at thumbnail size.
9. **Outlines sparingly.** A darker edge row where two materials meet or at a silhouette edge is
   enough; never outline every face.
10. **Faces and eyes.** For mobs put eyes on the north face of the head; wrap a 1 px eye around
    the front corner of the side faces so the side view has an eye too.

Palette and pixel recipes: [references/art-direction.md](references/art-direction.md).

## Format cheat sheet (short)

**Java block / item** (`template: "java_block"` or `"java_item"`, one Blockbench format):
- Cubes only (no meshes), coordinates within -16..32 px, no group rotation (Blockbench ignores it in
  this format; `model_edit` refuses it: rotate the cubes).
- Element rotation by target version (`java_version` on validate/convert; default: the model's
  version, else latest 1.21.11): **1.21.11+** any axes, any angle; **1.21.6-1.21.10** one axis,
  any angle in -45..45; **before 1.21.6** one axis, -45/-22.5/0/22.5/45.
- Use `cullface` on faces flush with the block boundary (e.g. the bottom of a lantern: `down`).
- The template cube is named `block` (`item` for java_item): `delete` it in your first batch.

**Bedrock entity** (`template: "bedrock_entity"`, root bone `root`, box UV, 64x64 by default):
- Bones = groups with pivots at the joint (neck, hip, shoulder, tail base); unique bone names
  (case-insensitive). Put every cube in a bone. Animate bones, not cubes.
- `texture_size: [64, 32]` or `[64, 64]`; each box UV net must fit inside it.
- Export `model_convert {format: "bedrock_geometry", identifier: "geometry.<name>"}`.
- Animations: author them with `animation_edit` (see "Animating"). `model_convert {format:
  "bedrock_animation"}` writes `<name>.animation.json`; `{action: "import", format:
  "bedrock_animation", source: "walk.animation.json"}` adds a file's animations to the model `file`
  (bones matched to groups by name, a same-named animation is replaced; `animation_mode: "add"`
  keeps both). `model_inspect` lists the animations; `model_validate` checks them (`lint.anim_*`).
  Name bones before exporting: Bedrock files match bones by name.

Details, rule ids and the box UV net: [references/formats.md](references/formats.md).

## Self-review checklist (before export)

Run in ONE turn: `model_render` (sheet), `model_render {silhouette: true}`, `model_validate`.
- [ ] Silhouette reads as the object from front, side and iso; nothing floats.
- [ ] Proportions: key feature exaggerated; size fits the target (block inside 0..16).
- [ ] Every visible face textured; no transparent holes where you expected paint (check
      `model_render {uv: true}`); no texture stretched or squashed.
- [ ] Palette: 3-5 tones per material, hue-shifted; no pillow shading, no noise soup;
      the focal feature has the most contrast.
- [ ] Symmetric parts are real mirrors (`_l`/`_r` names; `lint.missing_symmetry` silent).
- [ ] Pivots at joints (Bedrock), no group rotation in Java, rotation limits of the target version.
- [ ] `model_validate` has no error or warning left (info such as `lint.uv_inverted` on mirrored
      Java faces is acceptable); its `suggested_ops` (model_edit) and `suggested_texture_ops`
      (texture_edit) were applied.
- [ ] Export with `model_convert`; read its `lossy` list and tell the user about each item.

## Common fixes

| Symptom | Fix |
|---|---|
| Faces render as untextured placeholders | `assign_texture {target: "all", texture: "<name>"}` or the validator's `suggested_ops`. |
| Texture lands in the wrong place | `model_render {uv: true}`; correct `faces.*.uv` (Java) or `uv_offset` (Bedrock). |
| `lint.z_fighting` (coplanar faces overlap) | The validator's `suggested_ops` move or shrink the smaller cube by 0.01 px so its coplanar faces sit inside the other cube (UV layout kept); paste them when those faces should be hidden. If it should show, make the part really stick out instead (1 px, or 0.5 px for trims), or hide the covered face (`texture: null`). |
| A mirrored group lands in the wrong place | It was classified as one-sided: create the part after the tree with `add_cube {parent: "<straddling group>"}` or keep it under a straddling parent. |
| Error `NOT_FOUND (op N)` | Use one of the listed candidates (paths are `group/child`). |
| A limb swings around the wrong point | Its group's pivot is not at the joint: `model_edit set_pivot {target: "leg_l", origin: [x, y, z]}` (or `"top_center"`), then re-render the pose. |
| `animation_edit` says "not a bone" | Keys go on groups: use the group named in the candidates (cubes do not animate). |

## Exporting and handing off

- Java: `model_convert {format: "java_block"}` writes `<name>.json` + `<name>.png` next to the
  model. The JSON references the texture by its name (e.g. `"0": "iron_lantern"`): in a resource
  pack, tell the user to place the PNG under `assets/<ns>/textures/block/` and change the reference
  to `"<ns>:block/<name>"`.
- Bedrock: `<name>.geo.json` + PNG; cube names are not stored by the format (reported lossy).
  Animations: `<name>.animation.json` (`format: "bedrock_animation"`), for the pack's
  `animations/` folder.
- Images for the user: `model_convert {format: "png", render: {views: ["iso"], size: 512}}` writes
  a PNG inside the root (`model_render` never writes files).
- Desktop mode: `app_control {action: "save"}`; headless mode: `app_control {action:
  "open_in_desktop"}` opens the file in an installed Blockbench.

## Worked examples

[references/examples.md](references/examples.md) holds two complete runs made with the real server:
a Java `iron_lantern` (5 calls) and a Bedrock `fox_kit` (5 calls), with the exact batches.
