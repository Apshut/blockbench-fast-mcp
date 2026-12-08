# validate/ - rules and lints

**Status:** implemented, tested (`packages/core/test/validate`).

Exports: `RULES`, `RuleInfo`, `RuleSet`, `ValidateOptions`, `validateModel`, `lintNodes`, plus
`resolveRuleSet`, `javaRotationRules`, `describeJavaRotation`, `LATEST_JAVA_VERSION`, `mirrorName`
(`convert/` uses `javaRotationRules`).

## Files
- `rules.ts` the rule table (ids are stable) and `FAST_RULES` (what `lintNodes` runs).
- `java-version.ts` rotation rules per Java version.
- `report.ts` collects issues: rule filter, scope, path/short id, sorting.
- `element-checks.ts` per-element rules (Java bounds / rotation / texture refs, Bedrock box UV, zero
  size, UV problems, faces without texture).
- `model-checks.ts` whole-model rules (z-fighting, textures, texel density, names, groups, floating,
  symmetry).
- `animation-checks.ts` animation lints (stored `animations[]`, read through convert/animation-data).
- `index.ts` `validateModel`, `lintNodes`.

## Rules (id, default severity)
Java block/item: `java.element_bounds` (error), `java.rotation_axes` (error), `java.rotation_angle`
(error), `java.mesh_not_supported` (error), `java.element_ignored` (warning), `java.group_rotation`
(warning), `java.texture_ref` (error), `java.texture_id` (warning), `java.particle_texture` (info),
`java.texture_namespace` (info).
Bedrock entity: `bedrock.bone_name_unique` (error), `bedrock.root_elements`, `bedrock.pivot`,
`bedrock.mesh_not_supported`, `bedrock.box_uv_size`, `bedrock.texture_size` (warnings, the last is
info for an integer multiple), `bedrock.uv_bounds` (error). Lints (every set): `lint.z_fighting`,
`lint.hidden_element`, `lint.zero_size` (info when flat on one axis), `lint.uv_inverted` (info), `lint.uv_degenerate`,
`lint.uv_out_of_bounds`, `lint.face_without_texture`, `lint.unused_texture`, `lint.texel_density`
(info, warning beyond 2x), `lint.duplicate_name`, `lint.floating`, `lint.missing_symmetry`.
Animation lints (every set): `lint.anim_empty`, `lint.anim_target_missing`, `lint.anim_keyframe_time`,
`lint.anim_duplicate_keyframe` (warnings), `lint.anim_non_finite` (error).
Generic models only get the lints.

## Java rotation rules (looked up 2026-12-07)
| Java version | Rotation of an element |
|---|---|
| before 1.21.6 (before 25w16a) | one axis, angle in {-45, -22.5, 0, 22.5, 45} |
| 1.21.6 to 1.21.10 | one axis, any angle within -45..45 |
| 1.21.11 (25w46a) and later (also 26.x) | any axes (`x`,`y`,`z`, applied X then Y then Z), any angle; `axis`+`angle` still accepted and wins when both are present |

Element `from`/`to` stay within -16..32 on every axis in all versions. Item models follow the same
table (the wiki's older "-45..45" item note is covered by the first two rows). Group rotation does not
exist in Java models.

## Decisions and deviations
- **Version source.** `javaVersion` omitted = the project's `java_block_version`, else `latest`
  (= 1.21.11 rules). The contract currently defaults `java_version` to `"latest"`, which makes the
  project key unreachable from the tool; see contract change request in the report. `lintNodes`
  always uses the project key.
- **`lintNodes`** runs `FAST_RULES` on the given nodes (groups expand to descendants) and returns
  error/warning only; z-fighting is checked against all neighbours through plane buckets (about 20 ms
  for 200 touched nodes on the 2000-element model).
- **Z-fighting** only compares axis-aligned cubes (no own or inherited rotation) with visible,
  same-facing faces on the same plane (1/1000 px) and positive overlap; opposite faces touching are
  fine. Its suggested op is described under "Suggested ops" below.
- **Hidden elements** (`lint.hidden_element`): an element (cube or mesh) whose world points all lie
  strictly inside a cube (1/1000 px) that is unrotated in world space and has six drawn faces, each
  fully opaque: an unassigned face is a solid colour; a textured face needs every texel under its UV
  at alpha 255 in every animation frame, read like `lint.face_transparent` (embedded pixels
  within the decode budget; otherwise the cube is not counted as an occluder). Single-texture
  formats read the default texture, as the renderer does. Elements under a hidden node, not
  exported, moved by a stored animation (own or ancestor keyframes) or rotated with Java `rescale`
  are left out in both roles. Flush elements and exact duplicates are left to `lint.z_fighting`.
  The smallest occluder is named (`other_id`). A `delete` of the hidden element is suggested only
  when that occluder hides nothing else (the render does not change); when it hides several, the
  occluder may itself be the leftover (the java_block template's cube "block"), so the message names
  both fixes and no op is given. `lintNodes` reports touched elements that are hidden.
- **Texture locations** (`java.texture_namespace`, info): a texture used by a face (or marked
  particle) with neither a namespace (other than "minecraft") nor a folder exports as a bare name,
  which Minecraft resolves to `minecraft:textures/<name>.png`. The message gives the
  `texture_edit set` call; no op, since only the owner knows the namespace.
- **Suggested ops** are produced only when unambiguous and are all valid `ModelOp`s (tested against
  the contract schema): clamp bounds (`update set from/to`), snap angle (`update set rotation`),
  `rename` for duplicates, `delete` for line/point cubes, `assign_texture` for unassigned faces,
  `set_uv` to shift an out-of-range UV rectangle that fits, `set_uv uv_offset` to re-derive box UV
  faces, `auto_uv per_face` for zero-area UVs, `set_pivot center`, `add_group`+`reparent` for Bedrock
  root elements, `mirror` for a missing `_l`/`_r` partner, `auto_uv` at the median density for
  texel density, and for z-fighting an `update` on the smaller cube that moves only its coplanar
  sides 0.01 px inward (`move` 0.005 plus `grow` -0.005 per one-sided axis, `grow` -0.01 when both
  sides are coplanar); a box UV cube is moved 0.01 px instead, or deflated with `set inflate` 0.01
  lower when its pairs cover both sides of an axis, so its UV layout is kept. These ops add up or
  repeat one value, so the ops of every issue can be pasted in one batch. None for floating; unused
  textures get `suggested_texture_ops` (not model ops).
- **Texel density** compares per-element medians against the model median (needs 3 measured
  elements). Its `auto_uv` op repacks that element's islands, which could then overlap others';
  the message names the density to pass to `auto_uv`.
- **Bedrock box UV** is judged from `uv_offset` + cube size (that is all Bedrock stores); face-UV
  mismatches within 1 px are tolerated because Blockbench rounds box sizes.
- `bedrock.bone_name_unique` is case-insensitive (Blockbench keys bones by lower-case name);
  `lint.duplicate_name` skips bones in Bedrock models so the same defect is reported once.
- `lint.missing_symmetry` matches `l`/`r`/`left`/`right` tokens split on `_ - . space`, skips
  descendants of an already reported node, and tests mirror images across x or z by size and the
  other two center coordinates (tolerance 0.01 px). The suggested mirror plane is 8 for Java, 0 else.

## Animation lints
- Ids use the `lint.anim_` prefix so the existing id scheme (java. / bedrock. / lint.) and the
  generated reference sheets keep working. They run in every rule set (bedrock and free models have
  an animation mode; a java_block model with stored animations is checked too) and never in
  `lintNodes` (model_edit cannot edit animations).
- No suggested ops: model_edit has no animation op, so no mechanical fix exists.
- Issues about a bone that exists carry its path and short id (and obey `scope`); issues about the
  animation as a whole, a missing target or the effects animator are model-level (skipped in scoped
  runs).
- `anim_target_missing` only reports animators that have keyframes; bone keys may be uuids or names
  (case-insensitive), as Blockbench resolves them.
- `anim_keyframe_time` tolerates 1e-6 s; only when length > 0.
- `anim_duplicate_keyframe` compares the exported time code (time snapped at the animation snapping,
  4 decimals), i.e. exactly the keyframes the Bedrock export would merge.
- `anim_non_finite` reads the raw stored values (NaN, Infinity, null in numeric fields, and numeric
  literals "Infinity"/"NaN" in value strings); Molang expressions are not evaluated.

## Sources
- Minecraft Wiki, Model: https://minecraft.wiki/w/Model (raw: `?action=raw`; history lines 14w07a,
  25w16a, 25w46a)
- Minecraft Wiki, 25w46a / 1.21.11 changelog: https://minecraft.wiki/w/Java_Edition_25w46a
  ("first rotated around X, then Y, then Z"; old `axis`/`angle` wins when both are present) and
  https://minecraft.wiki/w/Java_Edition_1.21.11
- Snapshot article: https://www.minecraft.net/en-us/article/minecraft-snapshot-25w46a (not
  reachable from the sandbox; the wiki transcription was used)
- The game's client code, 1.21.11 and 26.2 (read with `javap -c`): `x/y/z` become
  `Matrix4f.rotationZYX(z, y, x)` (JOML) applied around `origin`, i.e. M = Rz·Ry·Rx, the order of the
  table above ("X then Y then Z" about fixed axes) and of doc/math.ts (DECISIONS.md D-JAVA-EULER-ORDER)
- Blockbench `js/formats/java/java_block.ts`: https://github.com/JannisX11/blockbench/blob/master/js/formats/java/java_block.ts
- Blockbench `js/formats/bedrock/bedrock.js`: https://github.com/JannisX11/blockbench/blob/master/js/formats/bedrock/bedrock.js
