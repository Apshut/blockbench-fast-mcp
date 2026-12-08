# Worked examples (real runs)

Both were produced by driving the real headless server over stdio (scripts:
`examples/scripts/iron_lantern.mjs`, `examples/scripts/fox_kit.mjs` in the repository; full call
logs in `examples/transcripts/*.json`; renders in `examples/renders/`). Each took **5 agent calls
in 5 turns**, plus read-only review renders that ran in parallel with `model_validate`.
A `"…"` entry marks a part left out of the excerpt: it is not a key (the server rejects unknown keys).

## A. Java block: iron lantern (16x16 texture, 12 cubes)

1. `model_create {file: "iron_lantern.bbmodel", template: "java_block", texture_size: 16}`
2. `texture_edit` — the atlas is planned first, then painted in one batch:
   ```
   body side 6x7 @0,0   post side 1x7 @6,0   post end 1x1 @7,0   base/lid top 8x8 @8,0
   base side 8x1 @0,7   lid side 6x1 @0,8    cap side 4x1 @6,8   cap top 4x4 @6,9
   knob side 2x1 @10,8  knob top 2x2 @10,9   bail side 1x4 @12,8 bail end 1x1 @13,8  bail top 4x1 @12,12
   ```
   ```json
   {"file": "iron_lantern.bbmodel", "ops": [
     {"op": "fill", "color": "transparent"},
     {"op": "pixels",
      "palette": {"k": "#1b1a26", "d": "#2e3140", "m": "#474d5e", "l": "#6b7487", "h": "#9aa6b5",
                  "r": "#8a2d1e", "o": "#d0612a", "y": "#f39c3c", "w": "#ffd27a", "c": "#fff3c4"},
      "rows": ["dmmmmdlh", "royyorlm", "oyywyom", "oywcyom", "oyccyom", "royyord", "dkkkkdk",
               "dmmmmmmd", "dmmmmddmmdlmlh", "hllllllllmhlm", "lmmmmdlmmdlmm", "lmddmdlmmd..d",
               "lmddmdmddk", "lmmmmd", "mddddk"]},
     {"op": "pixels", "x": 8, "y": 0, "palette": {"…": "iron ramp"},
      "rows": ["hlllllll", "lmmmmmmm", "lmddddmm", "lmddddmm", "lmddddmm", "lmddddmm", "lmmmmmmm", "lmmmmmmd"]},
     {"op": "pixels", "x": 12, "y": 12, "palette": {"…": "iron ramp"}, "rows": ["hllm"]}]}
   ```
3. `model_edit {render: "sheet"}` — delete the template cube and build everything in one
   `add_tree` with `mirror: "x"` (posts and bail sides typed once) and explicit face UVs:
   ```json
   {"op": "delete", "target": "block"},
   {"op": "add_tree", "mirror": "x", "nodes": [{"group": "lantern", "origin": [8, 0, 8], "children": [
     {"cube": "base", "from": [4, 0, 4], "to": [12, 1, 12], "texture": "iron_lantern",
      "faces": {"north": {"uv": [0, 7, 8, 8]}, "…": "same for east/south/west",
                "up": {"uv": [8, 0, 16, 8]}, "down": {"uv": [8, 0, 16, 8], "cullface": "down"}}},
     {"cube": "glass", "from": [5, 1, 5], "to": [11, 8, 11], "…": "sides [0,0,6,7]"},
     {"cube": "post_front", "from": [11, 1, 4], "to": [12, 8, 5], "…": "sides [6,0,7,7], ends [7,0,8,1]"},
     {"cube": "post_back", "from": [11, 1, 11], "to": [12, 8, 12], "…": "same"},
     {"cube": "lid", "from": [4, 8, 4], "to": [12, 9, 12], "…": "sides [0,7,8,8], top [8,0,16,8]"},
     {"cube": "cap", "from": [6, 9, 6], "to": [10, 10, 10], "…": "sides [6,8,10,9], top [6,9,10,13]"},
     {"cube": "knob", "from": [7, 10, 7], "to": [9, 11, 9], "…": "sides [10,8,12,9], top [10,9,12,11]"},
     {"cube": "bail_side", "from": [9, 10, 7.5], "to": [10, 14, 8.5], "…": "sides [12,8,13,12]"},
     {"cube": "bail_top", "from": [6, 14, 7.5], "to": [10, 15, 8.5], "…": "straddles x = 8: created once"}]}]}
   ```
   Result: 12 cubes (posts and bail sides mirrored to `_l`/`_r`), no lint warning, a 4-view sheet.
4. In one turn: `model_render {silhouette: true}`, `model_render {views: ["iso"], uv: true}`,
   `model_validate` → `ok`, 0 errors, 0 warnings, 4 info (`lint.uv_inverted` on the mirrored
   copies, expected; `java.particle_texture`).
5. `model_convert {format: "java_block"}` → `iron_lantern.json` + `iron_lantern.png`, nothing lossy.

## B. Bedrock entity: fox kit (64x32 box-UV skin, 10 cubes, 7 bones)

1. `model_create {file: "fox_kit.bbmodel", template: "bedrock_entity", texture_size: [64, 32]}`
2. `model_edit {render: "sheet"}` — one `add_tree` under the template's `root` bone, mirrored:
   ```json
   {"op": "add_tree", "parent": "root", "mirror": "x", "nodes": [
     {"group": "body", "origin": [0, 9, 0], "children": [
       {"cube": "torso", "from": [-2, 4, -5], "size": [4, 5, 9], "uv_offset": [0, 0], "texture": "fox_kit"}]},
     {"group": "head", "origin": [0, 8, -5], "children": [
       {"cube": "skull", "from": [-3, 6, -10], "size": [6, 5, 5], "uv_offset": [32, 0], "texture": "fox_kit"},
       {"cube": "snout", "from": [-1, 6, -12], "size": [2, 2, 2], "uv_offset": [32, 10], "texture": "fox_kit"},
       {"cube": "ear", "from": [1, 11, -8], "size": [2, 3, 1], "uv_offset": [42, 10], "texture": "fox_kit"}]},
     {"group": "leg_front", "origin": [1.5, 4, -4], "children": [
       {"cube": "leg_front", "from": [0.5, 0, -5], "size": [2, 4, 2], "uv_offset": [0, 16], "texture": "fox_kit"}]},
     {"group": "leg_back", "origin": [1.5, 4, 3], "children": [
       {"cube": "leg_back", "from": [0.5, 0, 2], "size": [2, 4, 2], "uv_offset": [8, 16], "texture": "fox_kit"}]},
     {"group": "tail", "origin": [0, 8, 4], "rotation": [-25, 0, 0], "children": [
       {"cube": "tail", "from": [-1.5, 6, 4], "size": [3, 3, 7], "uv_offset": [16, 16], "texture": "fox_kit"}]}]}
   ```
   Body, head and tail straddle x = 0 (created once); the ear and the two leg bones are mirrored
   (`ear_l`/`ear_r`, `leg_front_l`/`leg_front_r`, ...), sharing their UV nets.
3. `texture_edit {uv_overlay: true}` — `fill transparent` + ONE `pixels` op: a 64-wide, 32-row
   grid with an 11-color palette (fur `a-e`, cream `f-h`, plum `k m`, pink `p`). Excerpt (rows 5-9,
   the head net at x = 32: east | north (the face) | west | south):
   ```
   dddddcddddcddddddddddd
   ccccccddddcccccccccccc
   cccckckddkckcccccccccc
   bccghghccghhgccbbccccb
   bbfgghhgghhggfbbbbbbbb
   ```
4. In one turn: `model_render {silhouette: true}`, `model_render {views: ["front", "right", "iso", "iso_back"]}`,
   `model_validate` → `ok`, 0 issues.
5. `model_convert {format: "bedrock_geometry", identifier: "geometry.fox_kit"}` → `fox_kit.geo.json`
   + `fox_kit.png`; lossy: cube names are not stored by Bedrock geometry.

What the review changed (iterations made before the final run):
- lantern: posts first overlapped the glass (moved to the outside corners), the bail floated 1 px
  above the cap (started it at the cap top), a square hotspot was repainted as a teardrop flame;
- fox: dashed flank/tail rows were noise (smoothed to calm rows); the body was as wide as the
  head (narrowed from 6 to 4 px so the front silhouette reads as a fox); an eye was wrapped
  onto the side faces so the side view has one.
