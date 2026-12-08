# Tool and op reference

Source of truth: `packages/core/src/contract/` (tools.ts, model-ops.ts, texture-ops.ts, animation-ops.ts, common.ts).
Every tool except `model_list` takes `file` (headless: required, path relative to the root; with
several roots, `"@name/path"` addresses another root, and results print paths in the form to pass
back), and every tool except `model_list` and `model_create` takes `project` (desktop: optional id
from `model_list`). Unknown keys are rejected, with the key meant. Units: px, 16 px = 1 block.

## Tools (fixed order)

| Tool | Read-only | Key inputs | Returns |
|---|---|---|---|
| `model_list` | yes | `glob` (default `**/*.bbmodel`; `"@name/**"` searches one root), `limit`, `cursor` | files (`@name/` prefix outside the primary root) / open projects |
| `model_create` | no | `file`, `template`: `java_block` \| `java_item` \| `bedrock_entity` \| `generic`, `name`, `texture_size` (`16` or `[64, 32]`), `texture` (default true: one blank texture named after the model), `overwrite` | outline, textures, `revision` |
| `model_inspect` | yes | `detail`: `summary` \| `outline` (default) \| `full` \| `animations` (every keyframe); `path` glob from the top level (`"root/body/head/**"`, `"**/leg*"`); `fields` (full only); `limit` (300), `cursor` | outline text `name #id from→to rot pivot tex`, counts, bounds, textures, `animations` (name, loop, length, keyframes, bones; `tracks` with detail `animations`) |
| `model_edit` | no | `ops[]` (atomic), `if_revision`, `dry_run`, `validate` (true), `render`: `none` \| `thumb` (default) \| `sheet` | `revision`, `created` ($label → id), `created_ids`, `changes`, `bounds`, `warnings` (+`suggested_ops`), `lints`, image |
| `texture_edit` | no | `ops[]` (atomic), `texture` (default target), `if_revision`, `dry_run`, `preview` (true), `uv_overlay` (false) | `textures`, `ramps` (name → colors, darkest first), `changes`, preview image |
| `animation_edit` | no | `ops[]` (atomic), `animation` (default target), `if_revision`, `dry_run`, `preview` (true: 4 iso frames) | `animations` (edited, with `tracks`), `removed`, `changes`, `warnings` (snapped times, raised lengths, `lint.anim_*`), frames image |
| `model_render` | yes | `views` (front, back, left, right, top, bottom, iso, iso_back), `layout`: `single` \| `sheet`, `projection`: `ortho` \| `perspective`, `size` (512, 64..1024), `max_edge` (1024, max 1568), `background`: `solid` \| `checker` \| `transparent`, `background_color`, `grid`, `axes`, `bounds`, `labels`, `highlight`, `only`, `silhouette`, `uv` (true or a texture), `reference` (PNG path inside the root), `compare: "previous"`, `animation` + `time` (seconds, or a list of up to 12: one tile per time, default view iso) | one image + summary (desktop: `renderer` = `blockbench` WebGL or `software`, with the reason in the text) |
| `model_validate` | yes | `format`: `auto` \| `java_block` \| `java_item` \| `bedrock_entity` \| `generic`; `java_version` (`"1.21.11"`, `"1.20.1"`, `"25w46a"`); `rules`; `scope`; `min_severity`; `limit` | `ok`, `counts`, `issues[]` {rule, severity, message, path, id, suggested_ops} |
| `model_convert` | no | `action`: `export` \| `import`; `format`: `java_block` \| `java_item` \| `bedrock_geometry` \| `bedrock_animation` \| `png`; `out`; `source` (import); `inline`; `identifier` (Bedrock); `java_version`; `overwrite`; `render` (png: model_render options); `animations` (bedrock_animation: names to export / file keys to import); `animation_mode`: `replace` (default) \| `add` | `written[]` (+ resource links), `lossy[]`, `json` (inline), `animations`, `replaced` |
| `model_history` | no | `action`: `list` \| `revert`; `revision`; `limit` | revisions newest first |
| `app_control` | no | `action`: `project_info` \| `select` \| `frame` \| `save` \| `save_as` \| `open_in_desktop`; `nodes`; `path` | ok + message |

`bedrock_animation`: export writes `<model>.animation.json` (or `out`); import reads `source` and
adds its animations to the model `file` (new revision; on desktop one undo step), `out` is refused.

Defaults: default sheet views are front, right, top, iso. `model_render` is read-only; to write a
PNG use `model_convert {format: "png", render: {...}}`. Views are camera positions: `front` looks at
north (-Z) faces, `right` at east (+X), `iso` = front-right-top, `iso_back` = back-left-top.

Headless only: `app_control open_in_desktop` (launches an installed Blockbench on the file);
`select`, `frame`, `save`, `save_as` answer `WRONG_MODE`. Desktop: `open_in_desktop` answers
`WRONG_MODE`.

## Addresses

- Node: short id (`"a1b2c3d4"`, shown as `#a1b2c3d4` in outlines), name path from the top level
  (`"root/body/head/left_eye"` on a Bedrock entity, whose bones sit under `root`; duplicates as
  `"cube[2]"`), unique name (`"head"`), or `"$label"` from an earlier op of the batch.
- Parent: a node address, or `null` / omitted = model root.
- Texture: name (`"stone"` or `"stone.png"`), short id, or `"$label"` from `create` / `import_png`.
- Color: `"#rgb"`, `"#rgba"`, `"#rrggbb"`, `"#rrggbbaa"`, `"transparent"`, or `"$ramp.N"`.
- Face names: north (-Z), south (+Z), east (+X), west (-X), up, down. Face selection: a face, a list,
  or `"all"`.

## Model ops (`model_edit.ops`, discriminated on `op`)

| Op | Fields |
|---|---|
| `add_group` | `name`, `as`, `parent`, `index`, `origin` (default [0,0,0]; Java [8,8,8]), `rotation`, `color` (0-7) |
| `add_cube` | `name` (default "cube"), `as`, `parent`, `index`, `from`, `to` \| `size`, `origin` (default: center), `rotation`, `inflate`, `texture` (or null), `faces`, `box_uv`, `uv_offset`, `mirror_uv`, `color`, `shade` |
| `add_mesh` | `name`, `as`, `parent`, `index`, `origin`, `rotation`, `vertices` (relative to origin), `faces[]` {`vertices` (3-4 indices, CCW from outside), `uv` per vertex, `texture`}, `texture` — not for Java |
| `add_tree` | `parent`, `index`, `nodes[]`, `mirror`: `x` \| `z`, `mirror_plane` (default 8 Java, 0 otherwise) |
| `update` | `target` (one or many), `set` {name, from, to, size, origin, rotation, inflate, color, visibility, export, box_uv, uv_offset, mirror_uv, shade}, `move`, `grow` (per side, number or [x,y,z]), `rotate_by` |
| `delete` | `target` (groups delete their subtree) |
| `reparent` | `target`, `parent`, `index` (coordinates are kept: they are absolute) |
| `rename` | `target`, `name` |
| `set_pivot` | `target`, `origin`: [x,y,z] \| `center` \| `bottom_center` \| `top_center` (geometry does not move) |
| `duplicate` | `target`, `as`, `count` (1-256), `offset`, `rotate_step`, `pivot`, `parent`, `name` (`"{i}"` = copy number) |
| `mirror` | `target`, `axis` (x), `plane`, `as`, `rename` (true: swap `_l`/`_r`) |
| `auto_uv` | `target` (or `"all"`), `mode`: `box` \| `per_face`, `texture`, `density` (texels per model px), `padding` (0-8), `grow_texture` (true) |
| `set_uv` | `target`, `face` (default all), `uv` [u1,v1,u2,v2], `rotation` (0/90/180/270), `uv_offset` (box UV), `mirror_uv` |
| `assign_texture` | `target` (or `"all"`), `texture` (null = hide), `faces` |

`add_tree` node shapes:
```json
{"group": "head", "as": "head", "origin": [0, 8, -5], "rotation": [0, 0, 0], "children": [ ... ]}
{"cube": "skull", "as": "skull", "from": [-3, 6, -10], "size": [6, 5, 5], "texture": "fox_kit", "uv_offset": [32, 0]}
```
Face spec (per-face UV cubes): `{"uv": [u1, v1, u2, v2], "texture": "name" | null, "rotation": 0|90|180|270, "cullface": "down", "tint": 0, "enabled": true}`.
A u2 < u1 or v2 < v1 mirrors the face. Explicit face UVs on a box UV cube are refused: use
`uv_offset` or `box_uv: false`.

Labels: `as` matches `^[A-Za-z_][A-Za-z0-9_]*$`. Derived labels: add_tree mirror `$x` (original),
`$x_l` / `$x_r` (each side); duplicate `$x` = first copy, `$x_1..$x_N`.

## Animation ops (`animation_edit.ops`)

Animations: exact name, the last dotted part (`"walk"` for `"animation.fox.walk"`), or `"#id"`.
An op without `animation` uses the tool-level `animation`, else the one created earlier in the
batch, else the only one. Bones: a group address (a name shared by a group and its cube means the
group).

| Op | Fields |
|---|---|
| `create_animation` | `name`, `loop`: `loop` (default; with `copy_from`: the copied mode) \| `once` \| `hold`, `length` (s; default: last keyframe), `snapping` (fps, default 24), `override`, `copy_from` |
| `update_animation` | `animation`, `set` {name, loop, length, snapping, override} (a length shorter than the last keyframe is raised) |
| `delete_animation` | `animation` |
| `set_keyframes` | `animation`, `bone`, `rotation` / `position` / `scale`: [{`time`, `value`, `post`?, `interpolation`?}], `interpolation`: `linear` (default) \| `catmullrom` \| `step`, `replace` (false) |
| `remove_keyframes` | `animation`, `bone` (default all), `channel` (default all), `times` (default all) |
| `copy_keyframes` | `animation`, `from`, `to` (one or many), `from_animation`, `channel`, `offset` (s; wraps in loops), `mirror` (left/right) |

Values: `[x, y, z]` of numbers or Molang strings, or one value for x, y and z. Rotation = degrees
added to the rest rotation, position = px offset, scale = factor. `post` = the value right after
the keyframe (a jump). Times snap to 1/snapping s.

## Texture ops (`texture_edit.ops`)

| Op | Fields |
|---|---|
| `create` | `as`, `name`, `width`, `height` (1-1024), `fill` |
| `resize` | `texture`, `width`, `height`, `mode`: `canvas` \| `scale`, `anchor`: `top_left` \| `center` |
| `import_png` | `as`, `path` (inside the root, or `@name/...`), `name`, `replace` |
| `delete` | `texture` (faces using it lose their texture) |
| `set` | `texture`, `name`, `particle` (Java break particles; clears it elsewhere), `namespace`, `folder` (Java resource location) |
| `fill` | `texture`, `color`, region `x, y, w, h` (omitted = whole texture) |
| `rect` | `texture`, `x, y, w, h`, `color`, `filled` (true) |
| `line` | `texture`, `from` [x,y], `to` [x,y], `color` (1 px, endpoints included) |
| `outline` | `texture`, `color`, region (1 px around opaque pixels, on transparent neighbors) |
| `pixels` | `texture`, `x`, `y`, `palette` {char: color}, `rows` [string] |
| `gradient` | `texture`, region, `from`, `to`, `direction`: `vertical` \| `horizontal` \| `diagonal`, `steps` (2-32, banded) |
| `ramp` | `as`, `base`, `tones` (3-5, default 4), `hue_shift` (0-60, default 15), `contrast` (0.1-1, default 0.5) — draws nothing |

Not available (phase 2): `noise`, `dither`, `paint_face`, `model_script`, glTF/OBJ export,
history diffs.

## Errors

Error results read `CODE (op N): message / Hint / Candidates`. Codes you will meet:
`NOT_FOUND`, `AMBIGUOUS`, `INVALID_OP`, `INVALID_ARGUMENT`, `REVISION_MISMATCH` (re-read the
revision or drop `if_revision`; calls on the same file run one after another, so parallel edits
without `if_revision` are fine), `FILE_EXISTS` (pass `overwrite: true`), `WRONG_MODE` (the hint
names the alternative), `LIMIT_EXCEEDED`.
