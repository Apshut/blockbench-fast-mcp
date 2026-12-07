# Walkthrough: two models in Claude Code with the Blockbench MCP plugin

This walkthrough builds two small models with the plugin in `claude-plugin/`: a Minecraft Java
lantern block and a Bedrock fox kit. For each model it gives the prompt you type, the tool calls
the agent should make, and the renders that come out.

Every image below was made by the real headless server. The scripts in `examples/scripts/` start
it over stdio with the MCP TypeScript SDK v2 client and send exactly the calls listed here.
Rerunning a script reproduces its model, its exports and its images. The scripts stand in for the
agent's turns, so the numbers below are what Claude Code should get when it follows the
`blockbench-modeling` skill.

## 1. Setup in Claude Code

From the repository root:

```sh
npm install                 # set ELECTRON_SKIP_BINARY_DOWNLOAD=1 first (only the types of electron are needed)
npm run build               # core + headless server + desktop plugin
node claude-plugin/scripts/build-server.mjs   # bundles the server into the Claude Code plugin
```

Then open your project with the plugin. To try it without installing anything:

```sh
cd my-project
claude --plugin-dir /path/to/repo/claude-plugin
```

To install it permanently:

```sh
claude plugin marketplace add /path/to/repo/claude-plugin
claude plugin install blockbench-mcp@blockbench-mcp-local
```

Check that the server is up with `claude mcp list` or `/mcp`:

```
plugin:blockbench-mcp:blockbench: node .../claude-plugin/server/launch.mjs --root ./models - ✔ Connected
```

The server works in `my-project/models/`. The launcher creates that folder on first start. Every
tool takes `file` relative to that folder. The skill (`/blockbench-mcp:blockbench-modeling`) loads
by itself when you ask for a Blockbench or Minecraft model.

To reproduce these examples without Claude Code, run:

```sh
node examples/scripts/iron_lantern.mjs           # add --plugin to start the server through claude-plugin/server/launch.mjs
node examples/scripts/fox_kit.mjs
```

The scripts write these files:
- `examples/models/*.bbmodel` and the exports: `iron_lantern.json` + `.png`, `fox_kit.geo.json` + `.png`;
- the renders: `examples/renders/<name>_*.png`;
- the complete call logs: `examples/transcripts/<name>.json`, with arguments, text results and timings.

These runs use `--history-limit 0`, so `examples/models` gets no `.bbmcp/` folder. The plugin
keeps the default (20 revisions).

## 2. A Java block: the iron lantern

### Prompt

> Make a Minecraft Java lantern block in models/iron_lantern.bbmodel: a wrought-iron cage with a
> base plate, corner posts, a stepped lid with a knob and a hanging bail, and a warm teardrop flame
> behind the glass. 16x16 texture, hand-painted with small hue-shifted palettes. Validate it and
> export the Java model.

### Expected tool calls: 5 calls in 5 turns

| Turn | Call | What it does | Result |
|---|---|---|---|
| 1 | `model_create {file: "iron_lantern.bbmodel", template: "java_block", texture_size: 16}` | 16x16 block with a blank texture `iron_lantern` and the template cube `block` | revision, outline |
| 2 | `texture_edit` (4 ops) | `fill transparent`, then three `pixels` ops paint a planned 16x16 atlas with two 5-tone ramps: iron (violet-black to blue-grey) and glow (ember to cream) | preview image |
| 3 | `model_edit {render: "sheet"}` (2 ops) | `delete block` + ONE `add_tree` with `mirror: "x"`: base, glass, 2 posts, lid, cap, knob, bail side and bail top, every face mapped to its atlas rectangle | 12 cubes, 0 lint warnings, a 4-view sheet |
| 4 | `model_render {silhouette: true}` + `model_render {views: ["iso"], uv: true}` + `model_validate`, **in parallel** | review the shape and the UV mapping, run all rules | `ok`, 0 errors, 0 warnings, 4 info |
| 5 | `model_convert {format: "java_block"}` | writes `iron_lantern.json` + `iron_lantern.png` | nothing lossy |

Counting tools instead of turns, that is 7 calls, 2 of which are read-only renders that share
turn 4. The texture comes before the geometry on purpose. The skill has the agent plan the UV
atlas first (one rectangle per distinct face look, shared by identical faces), so the first
`model_edit` image already shows the painted lantern. The atlas is in the skill's
`references/examples.md` and in the script's comments.

The `mirror: "x"` in turn 3 types each corner post and the bail side once; the mirror creates the
`_r` copies. `bail_top` straddles the mirror plane (x = 8), so it is created once. Because the
batch is atomic, one bad op would have rolled everything back, and the error would name the op
index and the closest names.

The 4 info issues are expected:
- `lint.uv_inverted` on the three mirrored copies: their UVs are flipped on purpose;
- `java.particle_texture`: when this example was recorded no tool op marked a particle texture.
  Since then the issue carries `suggested_texture_ops`
  (`texture_edit {op: "set", texture: "iron_lantern", particle: true}`); apply it if the block is
  placed in the world.

### Renders

The image `model_edit` returned in turn 3 (no highlight tint: the edit touched most of the model):

![lantern edit sheet](renders/iron_lantern_edit_sheet.png)

Silhouette review (turn 4):

![lantern silhouette](renders/iron_lantern_silhouette.png)

Final sheet and isometric views:

![lantern sheet](renders/iron_lantern_sheet.png)

| iso | iso_back |
|---|---|
| ![lantern iso](renders/iron_lantern_iso.png) | ![lantern iso back](renders/iron_lantern_iso_back.png) |

UV check, with each face rectangle labeled `element:face`:

![lantern uv](renders/iron_lantern_uv.png)

Painted texture preview from turn 2: `renders/iron_lantern_texture.png`.

### What the review loop caught

The first runs fed these fixes back into the batches above:
- the posts overlapped the glass, so they moved to the outside corners;
- the bail floated 1 px above the cap, so it now starts on the cap top;
- the bail first sat in its own group, which `mirror` copied as `bail_l`/`bail_r`. The server
  answered `NOT_FOUND (op 2) ... Candidates: lantern/bail_l, lantern/bail_r`, and the bail cubes
  moved under the straddling `lantern` group;
- a square hot spot was repainted as a teardrop flame.

Each fix cost one more call to the same tool. None needed a new inspect.

## 3. A Bedrock entity: the fox kit

### Prompt

> Model a small fox kit as a Bedrock entity in models/fox_kit.bbmodel with a 64x32 box-UV skin:
> big head with tall dark-tipped ears and a short snout, slim body, short legs with dark socks, a
> long tail with a cream tip lifted a little. Bones at the joints for animation. Hand-paint the
> skin with a warm hue-shifted palette (no flat colors), then validate and export the geometry as
> geometry.fox_kit.

### Expected tool calls: 5 calls in 5 turns

| Turn | Call | What it does | Result |
|---|---|---|---|
| 1 | `model_create {file: "fox_kit.bbmodel", template: "bedrock_entity", texture_size: [64, 32]}` | box UV, 64x32, root bone `root` | revision |
| 2 | `model_edit {render: "sheet"}` (1 op) | ONE `add_tree` under `root` with `mirror: "x"`: bones `body`, `head` (skull, snout, ear), `leg_front`, `leg_back`, `tail` (rotated -25 deg on x), each cube with an explicit `uv_offset` | 7 bones, 10 cubes, 0 lint warnings, a clay sheet of the new parts (untinted: they are the whole model) |
| 3 | `texture_edit {uv_overlay: true}` (2 ops) | `fill transparent` + ONE `pixels` op: a 64x32 grid with an 11-color palette (5 fur tones, 3 cream tones, plum black, dark fur, pink) | preview with each net labeled |
| 4 | `model_render {silhouette: true}` + `model_render {views: ["front", "right", "iso", "iso_back"]}` + `model_validate`, **in parallel** | review | `ok`, 0 issues |
| 5 | `model_convert {format: "bedrock_geometry", identifier: "geometry.fox_kit"}` | writes `fox_kit.geo.json` + `fox_kit.png` | lossy: cube names (Bedrock does not store them) |

Bedrock uses box UV, so the geometry comes first here. Each cube's `uv_offset` fixes where its net
lands: torso `0,0`, skull `32,0`, snout `32,10`, ear `42,10`, legs `0,16` / `8,16`, tail `16,16`.
The net layout (`references/formats.md#box-uv-net` in the skill) then tells the agent which
rectangle is which face. The mirrored ear and legs share their UVs, with `mirror_uv` toggled.

### Renders

The image `model_edit` returned in turn 2 (blank texture; no tint, since every part is new):

![fox edit sheet](renders/fox_kit_edit_sheet.png)

The painted skin with each face's rectangle labeled (turn 3):

![fox texture](renders/fox_kit_texture_uv.png)

Review renders (turn 4):

![fox silhouette](renders/fox_kit_silhouette.png)

![fox review](renders/fox_kit_review_sheet.png)

Final sheet and isometric views:

![fox sheet](renders/fox_kit_sheet.png)

| iso | iso_back |
|---|---|
| ![fox iso](renders/fox_kit_iso.png) | ![fox iso back](renders/fox_kit_iso_back.png) |

### What the review loop caught

- **Noise soup.** In the first skin, alternating dark/light pixels on the flanks and tail read as
  tabby stripes. Calm rows replaced them.
- **Silhouette.** The body was as wide as the head (6 px), so from the front it read as a brick.
  Narrowing it to 4 px made the head the widest part. Kits are drawn that way.
- **Side view.** Wrapping a 1 px eye onto the front column of the head's side faces gives the side
  view an eye.

## 4. Other prompts worth trying

- `Review models/fox_kit.bbmodel` uses the server's `review` prompt. The agent should send one turn
  with a sheet, a silhouette and `model_validate` in parallel, then list fixes as ops.
- `Repaint the lantern as copper with a green flame` needs 1 `texture_edit` (new ramps, same
  atlas). No geometry call is needed.
- `Make the fox sit` needs 1 `model_edit` with `update {target: "leg_back_l", rotate_by: [...]}`-style
  ops on the bones (pivots are at the joints), then a sheet.
- `Export the lantern for Minecraft 1.20.1` uses
  `model_convert {format: "java_block", java_version: "1.20.1"}`. The lantern has no rotations, so
  nothing is lossy.

## 5. Desktop mode

With the Blockbench desktop plugin loaded and its HTTP endpoint added to Claude Code (see
`claude-plugin/README.md`), use the same prompts with "in Blockbench" instead of a file path. The
tool calls are the same, without `file`. Each `model_edit` is one Ctrl+Z in Blockbench. The
desktop path was not run for this walkthrough: Blockbench's GUI cannot be driven from the machine
these examples were made on.
