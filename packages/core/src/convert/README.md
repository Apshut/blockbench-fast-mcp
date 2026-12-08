# convert/ - Java and Bedrock converters

**Status:** implemented, tested (`packages/core/test/convert`,
goldens in `packages/core/test/fixtures/convert`). Pure: no filesystem. PNG render export belongs to
the servers.

Exports: `exportJava`, `exportBedrock`, `importJava`, `importBedrock`, `exportBedrockAnimation`,
`importBedrockAnimation`, `BEDROCK_ANIMATION_FORMAT_VERSION`, `ExportResult`, `ExportedTexture`,
`ImportResult`, `LossyStep`, `BedrockAnimation{Export,Import}{Options,Result}`. Every lossy step is returned in `lossy` (one entry per
step id, details name the nodes, at most 6 shown).

## Files
`types.ts`, `shared.ts` (lossy log, rotation baking, texture PNG export), `java.ts`, `bedrock.ts`,
`bedrock-animation.ts` (animation codec), `animation-data.ts` (reads `animations[]` like Blockbench;
shared with the animation lints), `molang.ts` (ports of `invertMolang`, `exportMolang`,
`Merge.molang`, `trimFloatNumber`, `Timeline.snapTime`).

## Java (follows Blockbench `java_block.ts`)
- Output keys: `format_version` (target version, as Blockbench writes `java_block_version`), `credit`,
  `parent`, `ambientocclusion` (only `false`, blocks only), `render_type`/unknown root fields,
  `texture_size` (when the resolution is not 16x16), `textures`, `elements`, `gui_light` (items only),
  `overrides`, `display`, editor `groups`.
- Textures: variable = texture `id` (else index, made unique); value = `[namespace:][folder/]name`
  without extension (no folder invented when unknown); `particle` = the texture flagged particle.
  PNGs come back in `textures[]` (`fileName`, `ref`).
- Rotation per target version (see validate/README.md): `angle`/`axis` for one axis within the
  limits, `x/y/z` for 1.21.11+ multi-axis or angles beyond 45; older targets keep the dominant axis
  and snap/clamp the angle (reported as `rotation_multi_axis` / `rotation_adjusted`).
- Group rotation: Java has none. Rotations of ancestor groups are merged into the cube's rotation
  (`group_rotation_baked`); one rotated group alone reuses its pivot, several are composed and the
  pivot solved on the rotation axis (nearest to the cube's own pivot). A composition that is a screw
  motion (it also slides along its axis, e.g. a tilted ear on a tilted head) is written as the cube
  moved along the axis by that slide, then rotated: exact, and the move is named in the
  `group_rotation_baked` detail. Group rotations that cancel out leave only the move. Group rotation
  is dropped (`group_rotation_dropped`) only if Euler angles cannot reproduce the merged rotation.
- Dropped and reported: meshes (`mesh_dropped`), other element types (`element_dropped`), `stretch`;
  warned: cubes outside -16..32 (`element_out_of_bounds`), faces written as `#missing`
  (`face_without_texture`), unreadable textures (`texture_missing`).
- Import reads `axis/angle` and `x/y/z` (axis/angle wins), face `uv` (scaled from 0..16 to the project
  resolution, default UVs from the element position as vanilla does), texture aliases (`#other`),
  `particle`, `groups`, `display`, `parent` (kept, not resolved: `parent_not_resolved`),
  `texture_size`. Textures without bytes are created without pixels (`texture_missing`); undefined
  variables become empty textures (`texture_unresolved`). Generated item models (`layer0`) are not
  expanded into geometry (`generated_item_not_expanded`).

## Bedrock (follows Blockbench `bedrock.js`)
- X mirroring: cube `origin = [-to.x, from.y, from.z]`, bone/cube `pivot = [-x, y, z]`, rotation
  `[-rx, -ry, rz]`; import applies the inverse.
- `format_version` 1.12.0; 1.16.0 when a bone has a binding; 1.21.0 when a per-face UV has a rotation
  (Blockbench's selection). Description: `identifier` (`geometry.<id>`, default
  `model_identifier`/name), `texture_width/height` (= resolution), `visible_bounds_*` (Blockbench's
  `calculateVisibleBox`, never below the project `visible_box`).
- Bones: outliner pre-order with `parent` by name; loose root elements go into `bb_main`; duplicate
  names are made unique (`bone_renamed`). Cubes: box UV -> `uv: [u, v]` (+ `mirror` when it differs
  from the bone), else per-face `uv`/`uv_size` (faces with texture `null` omitted, up/down with the
  flipped corner convention). `inflate`, locators and null objects are kept.
- Reported: cube names (Bedrock stores none; import names cubes after their bone) as
  `cube_names_dropped`, meshes, other elements, `stretch`, `display`, several textures
  (`multiple_textures`).
- Import reads `minecraft:geometry` and legacy top-level `geometry.*` (default 64x32), selects by
  identifier (NOT_FOUND with candidates), tolerates bones listed before their parent, missing or
  cyclic parents (`bone_parent_missing`), reports texture meshes, poly meshes and inheritance. Box UV
  cubes get Blockbench's face layout (north/east/south/west/up/down at u,v offsets; `mirror` flips
  each face and swaps east/west - reconstructed from `mapAutoUV`, not verified against the source).

## Bedrock animations (follows Blockbench 5.2.4 `bedrock_animation.js` + `keyframe.js`)
Read from GitHub tag v5.2.4 (`js/formats/bedrock/bedrock_animation.js` `compileAnimation`,
`compileFile`, `loadFile`; `js/animations/keyframe.js` `compileBedrockKeyframe`, `getArray`,
`getBezierLerp`; `js/animations/animation.js` `extend`, `getUndoCopy`, `getMaxLength`,
`calculateSnappingFromKeyframes`; `js/formats/bbmodel.js` 4.x -> 5.0 keyframe conversion; `js/util/*`)
and checked against the minified 5.2.4 app bundle (`compileAnimation`, `compileBedrockKeyframe`,
`exportMolang`, `trimFloatNumber` are identical). Animation controllers are out of scope.

Export (`exportBedrockAnimation(doc, {animations?})` -> `{json, animations, lossy}`):
- `{format_version: "1.8.0", animations: {<name>: ...}}`. The key is the animation name verbatim
  (Blockbench names new animations `animation.<geometry>.<name>` but never rewrites the key).
- `loop`: `"hold_on_last_frame"` for hold, `true` for loop **or** when the animation has neither a
  length nor keyframes (`getMaxLength() == 0`); omitted for once. `animation_length` =
  `roundTo(length, 4)` when non-zero; `override_previous_animation`; `anim_time_update`,
  `blend_weight`, `start_delay` and `loop_delay` (only when looping) through `exportMolang`
  (numeric strings become numbers, newlines removed).
- Bones by group name (a missing group: the animator's stored name). Keyframe keys:
  `trimFloatNumber(snapTime(t))` + ".0" when integral, snapping clamped to 1..120 fps for the key.
  Values: `exportMolang` per axis; position X and rotation X/Y through `invertMolang`.
  linear -> array; after a step keyframe -> `{pre: previous post, post}`; catmullrom ->
  `{pre?, post, lerp_mode: "catmullrom"}` (`pre` only for the first catmullrom keyframe of a run,
  or a first keyframe after 0); two data points -> `{pre, post}`. One keyframe in a channel (one
  data point, not catmullrom) collapses to its value; a uniform scale array to one number.
  `rotation_global` -> `relative_to: {rotation: "entity"}` plus a `[0, 0, 0.01]` placeholder and
  all-zero rotations nudged to z = 0.01.
- Bezier: sampled every 1/snapping s between the keyframes (THREE `CubicBezierCurve`, 200 points,
  nearest-pair lerp) and pruned with Blockbench's thresholds (0.1 rotation, 0.01 position, 0.005
  scale). Reported (`bezier_baked`).
- Effects: `sound_effects` / `particle_effects` (`effect`, `locator`, `bind_to_actor: false`,
  `pre_effect_script` terminated by ";") and `timeline` (lines terminated by ";", one string or an
  array).
- Numbers are written with Blockbench's compileJSON rule: rounded to 5 decimals, -0 as 0, NaN
  and Infinity as null.
- Lossy steps: `animator_not_exported` (null objects, armature bones...), `animator_target_missing`,
  `unsupported_channel`, `bezier_baked`, `bezier_molang_as_zero`, `ik_not_sampled`,
  `bone_name_collision`, `animation_name_collision`, `format_without_animations` (java_block).

Import (`importBedrockAnimation(json, doc, {animations?, mode?, path?})` -> `{doc, lossy, animations,
replaced}`; `doc` is cloned, never mutated):
- One bbmodel animation per key in Blockbench's `getUndoCopy` layout: `uuid, name, loop, override,
  length, snapping, selected, saved, path, scope, anim_time_update, blend_weight, start_delay,
  loop_delay, animators`; `saved` is true when a source `path` is given (Blockbench's import
  leaves it at its default true). Animators keyed by group uuid (`{name, type: "bone", rotation_global,
  keyframes}`) then `effects` (`{name: "Effects", type: "effect", keyframes}`, keyframes ordered
  particle, sound, timeline as Blockbench's `keyframes` getter lists them). Keyframes: `channel,
  data_points, uuid, time, color: -1, uniform (scale only), interpolation`; values stored as strings.
- Bones match groups by name, case-insensitively. Unknown bones keep their keyframes under a fresh
  animator uuid with the bone name (what Blockbench does) and are reported `bone_not_in_model`.
- Snapping = `calculateSnappingFromKeyframes` (first fps in 10..100 that puts every keyframe on a
  frame), else 24 (Blockbench's default `animation_snap`).
- Also reported: `unsupported_channel`, `animation_field_ignored`, `keyframe_time_invalid`,
  `animation_invalid`, `bone_name_collision`, `format_without_animations`.

### Blockbench quirks kept on purpose (faithful output)
- A scalar bone value (`"rotation": 5`) is imported as x = y = z = 5 **without** the X/Y inversion
  that arrays get, so it re-exports as `[-5, -5, 5]`.
- Step detection never resets: once a channel had a step pair, its last keyframe becomes step even
  if it was catmullrom.
- `{pre: 0, post: ...}`: a falsy `pre` is ignored.
- Exported keyframes with the same snapped time code overwrite each other (last wins); the lint
  `lint.anim_duplicate_keyframe` reports them.

### Decisions and deviations
- `mode: "replace"` (default) replaces a same-named animation in place and keeps its uuid;
  Blockbench's import always appends (`mode: "add"`).
- Models saved before bbmodel 5.0 store position X / rotation X,Y negated; Blockbench converts on
  load. Both directions apply that conversion so old files stay consistent.
- Not reproduced (preview-only side effects): the variable placeholders panel that Blockbench fills
  with `slider()`/`toggle()` lines on import, particle/sound file lookup, IK sampling
  (reported `ik_not_sampled`), Molang evaluation inside baked bezier segments (values evaluated as
  0, reported).
- `saved: false`, `selected: false`, `scope: 0`; `quaternion_interpolation` is not written
  (its default is the format's, undefined for Bedrock); `group_name` (custom grouping only) not
  written. Unsure points: whether Blockbench writes `saved`/`path` for every format (they are
  conditional on `Format.animation_files`); Blockbench reads either way.
- A bone animator with neither a group nor a stored name exports under its key (Blockbench would
  write the bone "undefined").
- Golden `test/fixtures/convert/animation/creature_animated.animation.json` was written by hand
  from the codec, not generated by this code; the fixture `creature_animated.bbmodel` is generated
  by `generate.mjs` in the same folder. Not yet compared with a file exported by the real app.

## Decisions and deviations
- Goldens live in `test/fixtures/convert/*.json` instead of `test/golden/convert`.
  Regenerate with `UPDATE_GOLDEN=1 npx vitest run packages/core/test/convert`, then review the diff.
- Texture folder: the exporter never invents `block/` or `item/`; a texture without folder is
  written as its bare name. A later version may default a folder from `kind`.
- Vanilla default face UVs on import (north `[16-x2,16-y2,16-x1,16-y1]`, ...) were written from
  knowledge of `BlockElement` and cross-checked only with the wiki sentence "generated from the
  element's position"; Blockbench uses the same idea (`autouv = 2`).
- `ExportedTexture.ref` is the JSON value (`block/lantern`, `textures/entity/creature`), not `#0`.

## Sources
See validate/README.md (Minecraft Wiki Model page and 25w46a changelog, Blockbench `java_block.ts`
and `bedrock.js`) and Microsoft's geometry schema pages
(https://learn.microsoft.com/en-us/minecraft/creator/reference/content/schemasreference/schemas/minecraftschema_geometry_1.12.0,
`..._1.16.0`; `uv_rotation` appears with 1.21.0 per the block geometry documentation).
