# Desktop manual checklist (Blockbench 5.x)

The acceptance checklist, step by step. Record the Blockbench version, OS and result of
each step in the final report.

## 0. Build
- [ ] `npm run build` (or `node packages/plugin/build.mjs`) → `packages/plugin/dist/blockbench_mcp.js`.
- [ ] Publish it at an https URL (GitHub Release asset or raw link). Blockbench refuses plain http.

## 1. Install from URL and connect Claude Code
- [ ] Blockbench 5.x desktop: **File > Plugins > Load Plugin from URL**, paste the https URL.
- [ ] The plugin shows variant Desktop, min version 5.0.0, and the about text.
- [ ] A permission dialog asks for network access with the plugin's message. Choose
      **Always allow for this plugin**.
- [ ] **Tools > Blockbench MCP** opens the dialog: status "Running on http://127.0.0.1:37425/mcp",
      the token, six "Copy config" buttons, an empty activity log.
- [ ] **File > Preferences > Settings > Blockbench MCP**: set "Export folder" to an empty folder.
- [ ] Click "Claude Code (command)", paste in a terminal, run it. `claude mcp list` shows
      `blockbench` connected. In Claude Code, `/mcp` lists 11 tools.
- [ ] Optional: the other snippets (Cursor, VS Code, Codex, Claude Desktop) each connect.

## 2. Run the walkthrough
- [ ] Follow `examples/WALKTHROUGH.md` in Claude Code against the desktop server.
- [ ] Every model_edit result shows an image; the activity log lists each call with duration and ok.
- [ ] Edits appear live in the viewport; the user's camera does not move (except `app_control frame`).
- [ ] Exports land in the export folder only; Blockbench asks once for folder access.
- [ ] `app_control save_as` with `../outside.bbmodel` fails with PATH_OUTSIDE_ROOT.
- [ ] `model_create {file: "sub/a.bbmodel", template: "generic"}` saves into the export folder (the
  folder prompt comes first if it was never allowed); the tab is named `a`, File > Recent lists the
  file, and Ctrl+S saves it again in place (D-FIX-DESKTOP-ALIASES: saves go through the folder layer).
- [ ] With a junction inside the export folder (`mklink /J <folder>\linkedpack <elsewhere>`):
  `model_create {file: "linkedpack/x.bbmodel", overwrite: true}`, `app_control save_as` to the same
  path, and the same path through the junction's short name (`dir /x`, e.g. `LINKED~1/x.bbmodel`) all
  fail with PATH_OUTSIDE_ROOT, and nothing appears in the junction's target.

## 3. Ctrl+Z reverts exactly one agent batch
- [ ] Ask for one model_edit that adds several groups and cubes (an `add_tree` with `mirror`).
- [ ] **Edit > Undo** (Ctrl+Z) once: the whole batch disappears, nothing else changes.
- [ ] Ctrl+Y (redo) once: the whole batch comes back.
- [ ] Repeat with a texture_edit (pixels revert in one step) and with a delete op (the deleted
      nodes come back with their hierarchy).
- [ ] `model_history` list shows the MCP revisions; `revert` to the first one undoes back to it.
- [ ] A Blockbench error in the middle of a batch leaves nothing behind (D-FIX-MINOR-PATCH-CANCEL).
      Console: `_u = Canvas.updateAll; Canvas.updateAll = () => { throw new Error('forced') }`.
      A model_edit that adds a group with a cube, and moves an existing cube into it, fails with
      IO_ERROR `Blockbench rejected the change: forced`; a texture_edit that creates a texture
      fails the same way. The outliner (no new node at the root, the moved cube back in place),
      the texture list and the undo history are as before each call. Restore with
      `Canvas.updateAll = _u`, then repeat both calls: each creates its content once.

## 4. A request with a foreign Origin is rejected
- [ ] `curl -i -X POST http://127.0.0.1:37425/mcp -H "Origin: https://evil.example" -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d "{}"` → `403`, no `Access-Control-Allow-Origin`.
- [ ] Same without the Authorization header and without Origin → `401`.
- [ ] `curl -i http://127.0.0.1:37425/mcp -H "Host: evil.example:37425"` → `403`.

## 5. Settings and lifecycle
- [ ] "Stop server" in the dialog → status Stopped, clients fail to connect; "Start server" restarts.
- [ ] Change the port → the server restarts on the new port; the snippets update.
- [ ] "Regenerate token" → old token gets 401, new snippets work.
- [ ] Turn "Require token" off → requests without a token succeed.
- [ ] Disable the plugin → server stopped (connection refused), menu entry, settings and dialog gone.
      Re-enable → same token as before.
- [x] Reload. Change something a client can see (for example `PLUGIN_VERSION`), run
      `node packages/plugin/build.mjs`, then **File > Plugins**, Blockbench MCP > **Reload**
      (Actualiser) in the window that serves → the dialog says "Running on …" and a client gets the
      new build without a restart (`initialize` → `serverInfo.version`, or the tool list). One menu
      entry, one settings category.
      Run 2026-12-08 (5.2.4, Windows): 0.2.0 → a build of this fix → a second build, each reload in
      the serving window; every time the new `serverInfo.version` answered from the same process,
      with one Tools menu entry and one settings category.
- [ ] **Load Plugin from File** with the same `blockbench_mcp.js` while it is loaded (Blockbench
      never unloads the first copy then) → still one menu entry and one settings category, and
      the new copy serves.
- [x] Several windows. Each Blockbench window runs its own copy of the plugin, and only one can
      serve. Start Blockbench again while it runs, with no file (or **File > New Window**): a
      second window opens. Its dialog says "Port 37425 is in use, probably by another Blockbench
      window"; the first window keeps serving. Run 2026-12-08 with File > New Window.
- [x] In the second window, Reload the plugin → it serves (clients get its build), and the first
      window's dialog says "Stopped: another Blockbench window took over port 37425…". Changing
      another setting there (Edit image, Export folder) leaves the server where it is. **Start
      server** in the first window moves the server back. When the serving window closes, the
      other window does not start serving by itself: click **Start server** there.
      The handover between windows relies on localStorage `storage` events. Run 2026-12-08 (5.2.4,
      Windows): after the Reload in the second window, its build answered from that window's
      process at the first check (about 4 s after the click). The first window's dialog said
      "Stopped: another Blockbench window took over port 37425. Start server serves from this
      window again." Edit image set to Sheet and back in the first window left the server in the
      second. Start server in the first window took it back, and the second window's dialog then
      showed the same "Stopped" text. Not run yet: closing the serving window.
      Background (2026-12-08, Blockbench 5.2.4, Windows, before the fix): after a Reload, the dialog
      said "Port 37425 is already in use" and clients kept the old build until Blockbench was
      restarted. Several windows were open (Blockbench had been started again with no file) and
      the old build served from another window; a Reload in one window never reaches another. A
      Reload inside the serving window already worked (docs/DECISIONS.md, "Plugin reload and
      several windows").
- [ ] MCP Inspector (`npx @modelcontextprotocol/inspector`), transport Streamable HTTP, URL above,
      header Authorization, **via proxy** (direct browser mode is refused by design: Origin).

## 6. Blockbench renderer (WebGL) — model_render / model_edit images

Setup: `node packages/plugin/build.mjs`, then in Blockbench **File > Plugins**, right-click
**Blockbench MCP > Reload** (Actualiser; Ctrl+J does not reload file plugins in 5.2.4). Open the
developer tools (Ctrl+Shift+I) for the console checks. Use a bedrock_entity model with a distinct
part on each side, for example the walkthrough model or `live-test.mjs`'s critter plus
`model_edit {ops:[{op:"add_cube", name:"nose", from:[-1,12,-14], to:[1,14,-12]}]}` (a nose
on the north side, -Z).

### 6.1 Default renderer and framing
- [ ] **File > Preferences > Settings > Blockbench MCP > Renderer** shows "Blockbench (default)".
- [ ] Before each call, orbit the main viewport to an odd angle, select one cube, and leave the grid,
      the gizmo and the transform handles visible. Note the camera angle, the selection, Edit mode
      and the "textured" view mode.
- [ ] `model_render {}`: the text ends with `; renderer: Blockbench (WebGL)`. The image is
      1024x1024 with four tiles labeled front, right, top, iso.
- [ ] front shows the north face (the nose points at the viewer). right shows the +X side.
      top has north (the nose) at the top. iso looks from front-right-top.
- [ ] No grid lines from Blockbench, no transform handles, no selection outline, no pivot marker and
      no locator icons in any tile. The light floor grid (white lines, red/blue axis lines) and the
      axis gizmo in the bottom-left corner are drawn by the plugin.
- [ ] After the call: same camera angle, same selection, same mode and view mode, and the grid,
      gizmo and selection outline are back in the viewport. Hovering elements still highlights them.
- [ ] Set **Renderer** to "Software" and repeat `model_render {}`: the text ends with
      `renderer: software (Renderer setting)`. Compare the two images: the model has the same
      position and size in every tile (±1 px). Colors may differ slightly (Blockbench shading,
      tone mapping, antialiased edges). Set Renderer back to "Blockbench (default)".

### 6.2 Options
- [ ] `model_render {views:["iso"], background:"transparent", grid:false, axes:false}`: open the
      PNG in an image viewer. Everything around the model is transparent, and edges have partial
      alpha (antialiasing), not dark fringes.
- [ ] `model_render {views:["front"], background:"checker"}` shows a gray checker behind the model.
- [ ] `model_render {projection:"perspective"}`: four perspective tiles, the model fills each
      tile with a margin, and nothing is clipped.
- [ ] `model_render {views:["iso"], highlight:"<a group or cube name>"}`: only that part is tinted
      orange with a 1 px orange outline. Parts in front of it stay untinted. The renderer is Blockbench.
- [ ] `model_render {views:["front"], only:"<a group name>"}`: only that subtree is drawn and fills
      the tile. Afterwards every element is visible in the viewport again.
- [ ] `model_render {uv:true}`: the sheet has an extra `uv` tile. The text says `uv tile: software
      UV overlay`.
- [ ] `model_render {views:["front"], size:1024, layout:"single"}`: one 1024x1024 image (check the
      duration in the activity log).
- [ ] Each of `{silhouette:true}`, `{labels:true}`, `{bounds:true}` and (after an MCP edit)
      `{compare:"previous"}`: the text ends with `renderer: software (<option> drawn by the
      software renderer only)`.

### 6.3 Edit images
- [ ] `model_edit` that moves one cube: the text has `Image: renderer: Blockbench (WebGL).`, the iso
      thumbnail (256 px) shows the moved cube tinted orange, and the viewport is unchanged apart from
      the edit itself.
- [ ] The same op with `dry_run:true`: `Image: renderer: software (dry run: the result is not in the
      viewport).`, and the image shows the moved cube although the viewport does not.
- [ ] `texture_edit {ops:[{op:"fill", color:"#ff00ff"}]}`, then right away
      `model_render {views:["iso"]}`: the model is magenta (the renderer waited for the texture to
      load).
- [ ] `model_convert {action:"export", format:"png", inline:true}`: the text ends with
      `renderer: Blockbench (WebGL)`.

### 6.4 Situations that use the software renderer
- [ ] Switch to **Animate** mode, then `model_render {views:["iso"]}`: `renderer: software (Blockbench
      is in "animate" mode ...)`. The same in Display mode. Back to Edit.
- [ ] View mode **Solid** (Z menu), then `model_render {views:["iso"]}`: `renderer: software (the
      viewport view mode is "solid", not "textured")`. Back to Textured.
- [ ] **Paint** mode with the painting grid on: the render uses Blockbench, with no pixel grid
      lines on the model.
- [ ] Turn on a preview scene (View > Preview Scene, any): the render has no scene background,
      fog or scene models. The viewport still shows them afterwards.

### 6.4b Billboards (0.2.0 fix RENDER-1)
- [ ] In a Bedrock Entity project with billboards enabled, add a **Billboard** element (facing mode
      "lookat") and a second one with "rotate". Orbit the viewport so both face it at an angle.
      `model_render {views:["front","top","right"]}`: in every tile both billboards face that tile's
      camera (a flat square seen head-on, not edge-on or tilted). Afterwards they still face the
      user's viewport camera, and `Preview.selected === Preview.all[0]` (or the split-screen preview
      the user had selected) in the console.

### 6.5 Projects in other tabs
- [ ] Open two projects. With project A in front, call `model_render {project:"<id of B>"}`:
      Blockbench switches to B's tab (existing desktop behaviour) and the image shows B.

### 6.6 Fallback and diagnostics (console)
- [ ] Force a WebGL error:
      `p = Preview.all.find(x => x.id === 'bbmcp_render'); p.renderer.render = () => { throw new Error('forced') }`.
      `model_render {views:["front"]}` still returns an image, and the text ends with
      `renderer: software (Blockbench render failed: forced)`.
      `JSON.parse(localStorage.getItem('blockbench_mcp.diagnostics')).filter(d => d.step === 'render')`
      shows one entry `{ok: false, reason: "error", message: "forced"}`. A second identical call
      adds no new entry.
- [ ] Force a blank render: `p.renderer.render = () => {}`, then call
      `model_render {views:["front"], size:200}` (a new size clears the canvas). The text ends with
      `renderer: software (the Blockbench render was blank)` and a diagnostics entry has
      `reason: "blank"`.
- [ ] Reload the plugin (this deletes the forced preview), then check that
      `Preview.all.filter(x => x.id === 'bbmcp_render').length` is 0 until the next render and 1
      after it.
- [ ] Disable the plugin: `Preview.all.some(x => x.id === 'bbmcp_render')` is false.
- [ ] Failed preview creation (0.2.0 fix RENDER-2), console: reload the plugin, then before any
      render run `_P = Preview; window.Preview = class extends _P { constructor(o) { if (o.id === 'bbmcp_render') throw new Error('no gl'); super(o) } }`
      (if `Preview` cannot be reassigned, skip this check). Two `model_render` calls: both return
      a software image; the first text ends with `Blockbench render failed: no gl`, the second with
      `the WebGL preview could not be created (no gl); reload the plugin to retry`. Restore with
      `window.Preview = _P` and reload the plugin.
- [ ] `model_render {views:["iso"]}` returns `"renderer": "blockbench"` in its structured result
      (and `"software"` with the Software setting).
- [ ] Quit a client process in the middle of a session (for example `claude mcp list`, then close
      the terminal): `JSON.parse(localStorage.getItem('blockbench_mcp.diagnostics'))` gains no
      `ECONNRESET` entry (D-PLUGIN-NET-RESET).

## 7. Bedrock animations (model_convert format "bedrock_animation")

Setup: set **Export folder**, open a **Bedrock Entity** project with groups named like the bones
of the file (for example open `packages/core/test/fixtures/bedrock_creature.bbmodel`, which has the
groups `root`, `body`, `head`, `leg_front_left`... and one `animation.creature.walk`), and copy
`packages/core/test/fixtures/convert/animation/creature_animated.animation.json` into the export
folder.

### 7.1 Import as one undo step
- [ ] `model_convert {action:"import", format:"bedrock_animation", source:"creature_animated.animation.json"}`:
      the text says "Imported 3 animation(s) ... (one undo step)", lists `Replaced:
      animation.creature.walk` and `Added:` the two others.
- [ ] Open the **Animate** tab: the Animations panel lists walk (same place as before), idle and
      attack. Play each: the front legs swing and the body moves (walk), the body and a back leg
      scale (idle), the head rotates (attack). Keyframes sit on the right bones (no animator for an
      unknown bone in the timeline).
- [ ] **Ctrl+Z once**: idle and attack disappear, walk is back to the fixture's own walk.
      **Ctrl+Y**: the three imported animations are back.
- [ ] With the Animate tab open and no animation selected, import again with
      `animation_mode:"add"` and `animations:["animation.creature.idle"]`: a second idle appears
      and is selected in the timeline.
- [ ] `model_history {}` lists `MCP: import 3 animations` (and the later one); reverting to the
      revision before the first import removes them again.
- [ ] `model_inspect {detail:"summary"}` prints `Animations (n): ...` with loop, length,
      keyframe and bone counts.

### 7.2 Export, and the golden file against the real app (open point of the 0.2.0 animation work)
- [ ] Open `packages/core/test/fixtures/convert/animation/creature_animated.bbmodel` in Blockbench.
      `model_convert {format:"bedrock_animation", out:"mcp.animation.json"}` writes the file in
      the export folder.
- [ ] In Blockbench: **Animation > Export Animations** (all three) to `app.animation.json` in the
      same folder. Compare the two files as JSON (key order and number formatting may differ in
      whitespace only): `node -e "const a=require('<folder>/mcp.animation.json'),b=require('<folder>/app.animation.json');console.log(JSON.stringify(a)===JSON.stringify(b))"`
      prints `true`. If not, record the differing keys: the golden file
      `creature_animated.animation.json` was derived from the source, not from the app.
- [ ] Bezier keyframes: add one bezier keyframe in Blockbench, export with both, compare. Since the
      0.2.0 fix ANIM-1 both round every number to 5 decimals, so the sampled values should match.
- [ ] Import `app.animation.json` with Blockbench's own **File > Import > Animations**, and with
      `model_convert {action:"import", ..., animation_mode:"add"}`. In the Animations panel neither
      copy shows the "unsaved" marker (0.2.0 fix ANIM-2: imported animations are stored as saved).

## 8. Animation authoring (animation_edit) and posed renders

Setup: a **Bedrock Entity** project with leg bones whose pivots sit at the hips, for example
`examples/models/fox_kit.bbmodel` (bones `leg_front_l`, `leg_front_r`, `leg_back_l`, `leg_back_r`,
`tail`, `head`), Edit mode, view mode Textured.

Run on 2026-12-08, Blockbench 5.2.4, Windows 11, plugin built from `main` at 9b1b7e7, then with
the fix of 8.2 (results below each item).

### 8.1 One batch = one undo step, and Blockbench plays what the agent wrote
- [x] `animation_edit {ops: [{op:"create_animation", name:"animation.fox_kit.walk", loop:"loop", length:1},
      {op:"set_keyframes", bone:"leg_front_l", rotation:[{time:0, value:[25,0,0]}, {time:0.5, value:[-25,0,0]}, {time:1, value:[25,0,0]}]},
      {op:"copy_keyframes", from:"leg_front_l", to:"leg_back_r"},
      {op:"copy_keyframes", from:"leg_front_l", to:["leg_front_r","leg_back_l"], offset:0.5},
      {op:"set_keyframes", bone:"tail", interpolation:"catmullrom", rotation:[{time:0, value:[0,-12,0]}, {time:0.5, value:[0,12,0]}, {time:1, value:[0,-12,0]}]}]}`:
      the text says "(one undo step)", lists the tracks, and the image shows 4 iso frames (note
      "renderer: Blockbench (WebGL)"), legs in diagonal pairs.
      Result: applied, 15 keyframes on 5 bones, 4 frames with the legs in diagonal pairs. `bone`
      "leg_front_l" names both a group and its cube in this model; the group was keyed.
- [x] Open the **Animate** tab: the animation is there (selected when the tab was already open
      during the edit; with the tab closed it is listed, not selected); the timeline shows rotation
      keyframes on the four legs (0, 0.5, 1 s) and the tail. Play it: the legs swing forward and
      back in diagonal pairs, the tail wags smoothly. The pose in the viewport matches the
      plugin's render of the same time and view.
      Result: listed as "walk" under Unsaved; keyframes at 0, 0.5, 1 s; playback swings the legs
      in diagonal pairs. Blockbench's East view at 0.5 s and `model_render {animation:"walk",
      time:0.5, views:["right"]}` show the same leg and tail angles.
- [x] **Ctrl+Z once**: the animation disappears. **Ctrl+Y**: it is back with its keyframes.
      Result: checked on the last batch (a second animation): one Ctrl+Z removed it, Ctrl+Y
      restored it.
- [x] Keyframe values in Blockbench's keyframe panel equal the ones sent (25 / -25, no sign flip).
      Result: the 0.5 s keyframe of leg_front_l reads X -25, Y 0, Z 0.
- [x] `model_convert {format:"bedrock_animation", inline:true}`: `leg_front_l` rotation keys are
      `[-25,0,0]` / `[25,0,0]` (Bedrock mirrors X), like **Animation > Export Animations**.
      Result: "0.0": [-25,0,0], "0.5": [25,0,0], "1.0": [-25,0,0].

### 8.2 Edits of an existing animation
- [x] Select the walk in the Animate tab, then `animation_edit {ops:[{op:"update_animation", animation:"walk", set:{loop:"hold"}}]}`:
      the walk keeps its place in the list and stays selected; its loop mode shows "Hold".
      Result: first in the list, selected, properties dialog shows "Rester à la dernière image".
- [x] `animation_edit {ops:[{op:"remove_keyframes", animation:"walk", bone:"tail"}]}`: the tail
      animator is gone from the timeline. Ctrl+Z brings it back.
      Result: the tail row was empty; Ctrl+Z restored its three catmullrom keyframes.
- [x] Click another animation in the Animate tab, then pass the last returned revision as
      `if_revision` to any edit: no REVISION_MISMATCH (picking an animation is not a change).
      Result: FAILED with the 9b1b7e7 build. Selecting an animation or a bone, or playing, makes
      Blockbench create empty bone animators (`Animation.getBoneAnimator`), and
      `Animation.getUndoCopy` saves every animator, so the revision changed. Fixed in the plugin
      (D-ANIM-DESKTOP: animators without keyframes or options are left out of the revision).
      With the fix: after selecting both animations, two bones and playing, `if_revision` from
      the creating edit applied.
- [x] `animation_edit {ops:[{op:"delete_animation", animation:"walk"}]}`: removed; Ctrl+Z restores it.
      Result: removed; Ctrl+Z restored it at the end of the list (Blockbench's undo re-adds
      animations last).
- [x] `model_history {}` lists `MCP: animation_edit (...)` entries; reverting to one restores
      that state.
      Result: one entry per call; reverting to the revision after the first edit removed the later
      animation and restored the loop mode and the tail keyframes.

### 8.3 Posed renders (model_render animation + time)
- [x] Edit mode: `model_render {animation:"walk", time:[0,0.25,0.5,0.75], views:["right"]}` →
      "renderer: Blockbench (WebGL)", four labeled tiles "right 0s" ... "right 0.75s" with the
      same framing; the user's viewport does not move and the model in it stays in its rest pose
      afterwards.
      Result: run in Edit mode with the times [0, 0.125, 0.25, 0.375] and [0, 0.5] (and in the
      Animate tab with [0, 0.25, 0.5, 0.75]): WebGL, labeled tiles, one framing; afterwards the
      viewport camera had not moved and the model was at rest.
- [x] Animate tab open, timeline at some other time: the same call still renders with WebGL and
      shows the requested times (not the timeline's pose); afterwards the viewport shows the
      timeline's pose again.
      Result: timeline at 0.25 s (legs straight), render at 0.5 s showed the legs at ±25°, and
      the viewport still showed the 0.25 s pose afterwards.
- [x] A project with an armature (generic model), Animate tab open: the render says
      "renderer: software (... posed in Animate without armatures)".
      Result (2026-12-08): a new generic model with a group `arm` (one cube), an armature with one
      bone added from the outliner's add menu, and an animation rotating `arm` by 60° around Z.
      Animate tab open: `model_render {animation:"swing", time:[0,0.5], views:["front"]}` said
      "renderer: software (Blockbench is in "animate" mode (the viewport shows the model only as
      edited in Edit and Paint, or posed in Animate without armatures))", and its 0.5 s tile shows
      the stick swung by 60°. The same call in Edit mode said "renderer: Blockbench (WebGL)".
- [x] `model_render {animation:"walk", time:0.5, compare:"previous"}` after an animation edit:
      software renderer, "before:"/"after:" tiles at 0.5 s.
      Result: checked at 0.125 s: "renderer: software (compare drawn by the software renderer
      only)", tiles "before: right 0.125s" / "after: right 0.125s".
- [x] Molang: key the head with `value:["math.sin(query.anim_time * 720) * 5", 0, 0]`; frames
      show the nod; a value with an unknown query (`query.ground_speed`) is named in the summary
      ("Molang evaluated as 0").
      Result: with `* 8`, the head tilt in the plugin's render at 0.125 s matches Blockbench's
      viewport at the same time; the summary says "Molang evaluated as 0: query.ground_speed".
