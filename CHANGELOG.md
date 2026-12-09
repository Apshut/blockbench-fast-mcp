# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/).

## 0.2.1 - 2026-12-09

Bug-fix release on GitHub: the Blockbench plugin file `blockbench_mcp.js` is attached to the v0.2.1
release, and the Claude Code plugin gets the new headless server on its next update. Not on npm yet.

### Changed
- CI runs on Windows and Ubuntu; macOS is dropped, its runners kept every run waiting up to
  26 minutes (D-CI-NO-MACOS).

### Fixed
- **Desktop: projects with groups failed on every tool** with `LIMIT_EXCEEDED: JSON is nested too
  deeply (max depth 256)`, so no Bedrock entity or generic model with bones could be inspected,
  edited or animated (regression of 0.2.0). The depth check walked the project compiled by
  Blockbench before copying it, and followed the menus of the `Group` class; the copy now reads
  only the data, as Blockbench's own save does (D-FIX-LIVE-GROUPS).
- **Windows: `if_revision` could miss a change made on disk, and the save then overwrote it.** The
  model cache was checked against the file's mtime, size, inode and ctime; on Windows the ctime
  moves by clock steps (15.6 ms by default), so a same-size replacement that keeps the mtime, made
  in the clock step of the load, changed none of them. `model_history` revert could likewise report
  the file already at the requested revision. The cache is now checked against the file's bytes
  (SHA-1): every load reads the file and only the parse is reused (D-FIX-CACHE-CONTENT).

## 0.2.0 - 2026-12-09

Released on GitHub: the Claude Code plugin installs from this repository's marketplace, and the
Blockbench plugin file `blockbench_mcp.js` is attached to the v0.2.0 release. Not on npm yet.

### Added
- **Distribution.** A marketplace at the repository root (`.claude-plugin/marketplace.json`,
  named `blockbench-fast-mcp`): `claude plugin marketplace add Apshut/blockbench-fast-mcp` then
  `claude plugin install blockbench-mcp@blockbench-fast-mcp`, no clone and no build. The GitHub
  release v0.2.0 carries `blockbench_mcp.js` for Blockbench's **Load Plugin from File** (from URL:
  `releases/latest/download/blockbench_mcp.js`, not tested yet).
- **Animation authoring.** New tool `animation_edit` (both modes): an atomic batch of
  `create_animation`, `update_animation`, `delete_animation`, `set_keyframes` (per bone:
  rotation, position, scale tracks; linear, catmullrom, step; Molang values), `remove_keyframes`
  and `copy_keyframes` (time offset that wraps around loops, left/right mirror: one op makes the
  opposite legs of a walk cycle). Keyframes are stored the way Blockbench 5 saves them, times snap
  to the animation frame rate, and the result lists every edited animation's tracks plus an image
  of 4 frames. Desktop: one undo step, the Animate tab refreshed. Formats without an Animate mode
  are refused.
- **Posed renders.** `model_render` (and `model_convert` png) take `animation` and `time` (one time
  or a list): one tile per time, a shared camera, Blockbench's interpolation (catmullrom, step,
  bezier, loop/hold timing, Molang evaluated). Desktop poses the bones of Blockbench's own WebGL
  scene for the capture and puts them back, also while the Animate tab is open.
- `model_inspect` detail `"animations"` prints every keyframe of every animation, one line per
  bone channel.
- Headless prompt `animate`; the Bedrock reference sheet and the instructions describe animating;
  the eval animates the quadruped with one call.
- **Several roots (headless).** `--root` can be repeated. The first root is primary; another root
  is addressed as `@name/relative/path` (name = folder basename, made unique with `-2`, `-3`);
  absolute paths inside any root work. Results and `model_list` print paths in that form, so they
  can be passed back unchanged; a glob starting with `@name/` lists one root. Every single-root
  guarantee holds per root, each root keeps its own `.bbmcp/history`, and links may not cross
  roots. With one root nothing changes.
- **Bedrock animations.** `model_convert` format `bedrock_animation`: export writes
  `<model>.animation.json` (Blockbench 5.2.4's "Export Animations" format, `format_version`
  1.8.0) and import adds the animations of a `.animation.json` to an existing model, bones matched
  to groups by name (`animations` picks some, `animation_mode` `replace` (default) or `add`).
  Headless saves the import as a new revision; desktop applies it to the open project as one undo
  step and refreshes the Animate tab. Every lossy step is listed.
- `model_inspect` lists a model's animations (name, loop, length, keyframes, bones), in the
  structured result and as one text line.
- Five animation lints: `lint.anim_empty`, `lint.anim_target_missing`, `lint.anim_keyframe_time`,
  `lint.anim_duplicate_keyframe`, `lint.anim_non_finite`.
- **Desktop renderer.** `model_render`, the `model_edit` image and `model_convert` format `png`
  are drawn by Blockbench's own WebGL renderer in a hidden offscreen preview (the user's viewport,
  camera and selection are untouched), framed and decorated exactly like the software renderer.
  New setting **Renderer: Blockbench (default) / Software**. The software renderer is used for
  `silhouette`, `labels`, `bounds`, `compare`, dry runs, other modes and view modes, and as an
  automatic fallback (recorded in the diagnostics). Results name the renderer (`renderer` in
  `model_render`'s structured result).
- Integration tests over real stdio for two roots (create, edit, list, history, exports, cross-root
  reads, escapes) and for the animation round trip through `model_convert`.
- **Audit improvements.**
  - New lint `lint.hidden_element` (warning, also at edit time): an element strictly inside an
    unrotated cube whose six faces are opaque can never be seen. When that cube hides only it, the
    suggested op deletes it (the render does not change); when it hides several, the message says
    to delete the cube if it is a leftover, such as the java_block template's "block" (the trap the
    README example fell into). See D-IMP-HIDDEN-ELEMENT.
  - New rule `java.texture_namespace` (info): a used texture with neither namespace nor folder is
    exported as a bare name ("lantern"), which Minecraft reads as `minecraft:lantern`, a file no
    pack ships; the message gives the `texture_edit set` call that fixes it.
  - `model_history list` works for a deleted model: it lists the snapshots (no `revision`, a
    `note`), and `revert` writes the file back. The history index records the model path, and at
    start the headless server (not `--read-only`) removes the history of models missing for more
    than 30 days, counted from the first start that found them gone; folders written before this
    version are left alone.
  - Packaging: `npm pack` in `packages/headless` gives a self-contained tarball (one bundled file,
    no dependencies, `engines`, `repository`, LICENSE, no `.tsbuildinfo`); `@bbmcp/core` is
    private. CI checks that the committed plugin bundle equals a fresh build and answers
    `initialize` through `launch.mjs` (`npm run check:bundle`), and a test pins one version across
    the manifests, the constants and the bundle.

### Changed
- Eleven tools: `animation_edit` comes after `texture_edit` (it is not always loaded).
- Desktop: picking an animation in the Animate tab no longer changes the revision; a Blockbench
  error during an animation import is reported as `IO_ERROR` after the undo step is cancelled.
- The animation lints name the `animation_edit` op that fixes them.
- Tool descriptions mention `@name/` addressing and Bedrock animations; the instructions name
  `bedrock_animation` and the animation step. The upfront size of the three always-loaded tools
  grew by 980 characters (29 998 to 30 978, 3.3 %: `@name/` hints, the animations list, the
  render `renderer` field, the render pose options and the inspect detail "animations"), and a
  test caps it at 31 000.
- The plugin bundle binds pngjs's `process.nextTick` calls to an injected stub: no free `process`
  reference is left (Blockbench hides it from plugins).
- **Unknown keys are rejected.** Every tool input and every model, texture and animation op
  (nested objects included) refuses keys it does not know, and the error names the key meant:
  `ops.0.nodes.0: Unknown key "pivot" (did you mean "origin"?)`. They used to be dropped
  silently: `pivot` left a bone's pivot at [0,0,0], `interp` left keyframes linear, and a
  top-level `"dryrun": true` made a real edit. The JSON Schemas now say
  `"additionalProperties": false`, which brings the three always-loaded tools to 31 645
  characters (test cap 32 000). See D-STRICT-KEYS.

### Fixed
- **Texture growth no longer scrambles the other textures.** When `add_cube`, `add_mesh` or
  `auto_uv` grew a full texture in a Java or Bedrock entity model, the other textures were
  upscaled while their faces kept their UVs, so each of those faces showed a quarter (or less) of
  its texture, in renders and in exports. Their canvases now grow instead (pixels and UVs
  unchanged, animation frames kept apart), and optifine_entity and multi-file Bedrock models,
  which have per-texture UV sizes, only grow the full texture. See D-FIX-GROW-SHARED.
- **Desktop: the export folder can no longer be left through a link.** A junction inside the
  export folder was refused by its name but not by its Windows short name (`LONGJU~1`), which
  allowed reads and writes outside the folder; such aliases are now refused. `model_create` with
  `file`, `model_convert` import with `out` and `app_control save_as` saved through Blockbench's
  own unconfined writer: they now go through the export-folder file layer like every other
  write (links refused on the whole path, atomic write, folder permission prompt), then record
  the save as Blockbench's Save does. The project now points at the new path only once that
  save has passed its checks, so a refused save can no longer leave a later `save` writing
  through the link. Case and Unicode variants of a real folder's name are accepted (the entry
  they open is checked). In an export folder inside a OneDrive-synced folder, OneDrive files and
  folders are refused, as exports already were: Windows lists them as links. See
  D-FIX-DESKTOP-ALIASES.
- **Headless: `model_list` sees OneDrive files.** Windows reports OneDrive Files On-Demand files
  and folders as links in directory listings, so a root in a OneDrive-synced folder listed no
  model while the same paths opened fine. Such entries are now listed; real links and junctions
  are still left out. See D-FIX-LIST-REPARSE.
- **Bounded texture memory.** One call decodes at most 64 megapixels of textures (four
  4096x4096), and a picture shared by several textures once. A crafted model with 24 large
  textures in 2.2 MiB took one render to 1.8 GB; with 24 or 48 distinct ones a render now peaks
  at about 520 MiB (an edit with its image at about 655 MiB), and the textures past the budget are drawn
  as the missing-texture checker and named in the result. PNGs with a second IHDR chunk, which got
  past the 4096 px per-side cap and the decompression-bomb check, are refused. Validation keeps at
  most 128 MiB of decoded textures and their sources between calls (it could keep about 1 GiB, plus up to 512 MiB of
  source strings). An export decodes each picture once (24 copies: 1.6 s instead of 34 s). See
  D-FIX-TEXTURE-BUDGET.
- **Minor audit defects.**
  - A name path printed by the server resolves back to its own node: `[`, `]`, whitespace at
    either end and empty names are escaped, so "leg[1]", "head " or "" no longer resolve to a
    sibling or to the parent (a delete could remove the parent subtree), also in model_edit and at
    the top level; the AMBIGUOUS candidate of a top-level node is anchored ("/head").
  - Textures with a duplicate uuid get a fresh one at parse time, with a warning; a model, or a
    Java model JSON, nested thousands deep gives LIMIT_EXCEEDED instead of an INTERNAL stack
    overflow.
  - `update` with `move` moves a node listed with its group once, not twice; `set_pivot` on a
    rotated java_block group no longer shifts its content; `duplicate` and `mirror` keep the
    children of armatures; `duplicate.name` must not be empty; the java group-rotation refusal
    names the op that rotated the group; a label of a node deleted earlier in the batch says which
    op deleted it.
  - The UV overlay no longer hangs on huge UVs and outlines unassigned faces in single-texture
    formats; texture_edit refuses a 257th texture (the parser could not load the file);
    `gradient` keeps the ramp of a region that hangs over the texture edge.
  - Java import resolves a texture variable that aliases `#particle` instead of creating an empty
    texture.
  - The `lint.z_fighting` fix no longer resizes box UV cubes (it moves them, or lowers `inflate`)
    and moves only the coplanar side of per-face cubes; the ops of several issues pasted in one
    batch add up instead of overwriting or cancelling each other.
  - Bedrock import rotates a cube without "pivot" around its center, as the game does; the
    `bedrock.pivot` message says what the preview and the export do.
  - Textures named like Windows devices (aux, con, nul, com0...) export as "_aux.png" with the
    reference renamed, instead of failing with PATH_OUTSIDE_ROOT.
  - `copy_keyframes` with an offset keeps the jump of a closed loop that does not return to its
    start value (a 0 -> 360 spin no longer runs back the long way round), and the keyframe
    rebuilt at 0 takes the interpolation of the source segment it falls in.
  - Headless: the model cache also compares inode and ctime, so a same-size, same-mtime
    replacement no longer hides an external edit from `if_revision`; Java import reads each
    texture file once and stops with LIMIT_EXCEEDED before embedding more PNG data than a file can
    hold (40 links to one big PNG used 1.5 GB of memory); parallel `overwrite: false` exports to one
    file give one success and FILE_EXISTS; `import_png` on a directory gives INVALID_ARGUMENT;
    the "no animation to export" hint names `animation_edit`.
  - Desktop: a Blockbench error in the middle of model_edit or texture_edit no longer leaves the
    new groups, cubes or textures behind (a retry duplicated them).
  - Desktop HTTP: requests sent after the server decided to close a connection are no longer run
    with their response lost, and a client that half-closes after its request gets the response.
- `model_history` list works when the current model file is corrupt: it lists the snapshots and
  reports the current file as unreadable (no `revision`, a `note` with the reason) instead of
  failing with PARSE_ERROR. The output schema makes `revision` optional for that case.
- **Name paths on Bedrock entities.** A path given without the top-level "root" bone ("body/head")
  now lists the full paths ending with it ("root/body/head") first, a typo in its last segment
  ("body/tial") is matched too, and other typos get the close name anywhere in the model before a
  distant sibling. model_inspect says when its `path` glob matched no node. The
  examples in the instructions, schemas and skill now start at the top level.
- Cubes without `from`/`to`, with `faces: null`, missing faces or a face without `uv`, and meshes
  without `vertices`/`faces`, load as Blockbench loads them (`to` [2,2,2], six default faces, a
  default 4x4x4 mesh box) instead of every tool failing with INTERNAL; the element shows in the
  outline and can be deleted (the parse warning naming it is not shown in tool results yet).
- The README example session deletes the java_block template's "block" cube, which hid the
  lantern; model_create says that java_block/java_item start with one cube to delete or reuse.
- `mirror` (and `add_tree` with `mirror`) on faces with a UV rotation of 90 or 270: the copy is now
  the exact mirror image instead of appearing rotated by 180 degrees.
- Box UV validation: `bedrock.uv_bounds` no longer reports a false error for fractional-size cubes
  (the layout uses floored sizes, as Blockbench does, except in modded_entity, which keeps raw
  sizes), and `lint.uv_out_of_bounds` suggests a
  `uv_offset` shift for box UV cubes instead of a per-face `set_uv` that `model_edit` rejects.
- `copy_keyframes` with an offset shifts Molang `query.anim_time` (wrapped with `math.mod` in loop
  animations), and the keyframes rebuilt at the start and end of a closed loop evaluate or split
  Molang values instead of counting them as 0: a walk copied half a cycle later is now in the
  opposite phase; what cannot be copied exactly is reported.
- `set_keyframes` and `remove_keyframes` reach keyframes stored off the frame grid (after a
  snapping change, or imported) by their shown time, and the duplicate-keyframe lint suggests times
  that really match.
- The UV overlay of an animated texture (frames stacked vertically) outlines faces on frame 0, as
  the 3D view shows them, instead of stretching them over several frames. Frames are counted only
  in formats where Blockbench has animated textures (free, bedrock, bedrock_block, java_block), in the overlay and
  in the renderer, which drew modded_entity, optifine_entity and skin textures as animated.
- Textures whose names differ only by case ("Stone" and "stone") no longer overwrite each other on
  export: the second file becomes `stone_2.png`, the JSON reference is renamed to match (a
  `texture_renamed` lossy note says so), and a write plan with case-colliding targets is refused.
- Desktop: previewing an animation, selecting a bone or playing in the Animate tab no longer
  changes the revision. Blockbench creates empty bone animators for that and saves them; the
  revision now leaves out animators without keyframes or options, so an `if_revision` taken
  before looking at the animation still applies. Found in the live run of MANUAL_TEST.md 8.2.
- Desktop: a plugin reload serves the new build without restarting Blockbench, in whichever
  window it is reloaded (checked in Blockbench 5.2.4 on 2026-12-08, see below).
  Every Blockbench window runs its own copy of the plugin, and only one copy can listen on the
  port. On 2026-12-08, with several windows open, a reload left the old build answering, with
  "Port 37425 is already in use" in the dialog. Now:
  - A reload, a re-enable, **Start server**, turning the server on or a new port asks the other
    windows to release the port (localStorage `storage` event), then retries the bind for up to
    5 s. When two windows ask at once, the later one wins. Other settings start nothing.
  - A window that has just opened leaves the server where it is and says so in its dialog. It
    still retries for 1 s, in case a server in the same window is closing.
  - Each window's settings take in what the other windows saved, so the window that takes the
    server over serves the current token and port.
  - A copy loaded again with "Load Plugin from File" (Blockbench never unloads the first one)
    removes the first copy and waits for its server to close.
  - The dialog says when another window took the server over.
- Several roots: a link inside one root could reach another root when the path before the link
  was spelled differently (8.3 short name such as `ALPHA_~1`, an alias junction living outside the
  roots), for reads and writes. The guard now judges every component of the path where it really is.
- Several roots: a Java model imported from the top of a root whose name contains "models" failed
  with "Unknown root" (or read a PNG from a root named "textures"); texture lookup now stays in the
  source's own root.
- Bedrock animation export rounds every number to 5 decimals like Blockbench's writer (baked bezier
  curves were written with 17 digits).
- Imported animations are stored as saved to their source file (`saved: true`), as Blockbench's own
  import leaves them.
- Desktop renderer: billboard elements face each render camera (they faced the user's viewport
  camera); a WebGL preview that cannot be created is tried once per plugin load (Blockbench opens a
  "GPU Information" window on each failure); no render preview is created after the plugin unloads.
- Desktop HTTP: a request on an idle keep-alive connection was dropped (ECONNRESET) when a tool
  call blocked the event loop longer than the head timeout.
- Desktop: a client that resets its connection is no longer logged as an error (it filled the
  diagnostics log).
- UV overlay (`texture_edit {uv_overlay}`, `model_render {uv}`): labels no longer spill out of narrow
  faces or pile up on stacked ones. `element:face` is written only where it fits; otherwise the
  element name, then the face name or its initial (N/E/S/W/U/D). Labels stay inside their face's
  outline box (or, for an element name next to its faces, clear of every outline), never touch each
  other, and are drawn after all outlines. In a render
  sheet, the corner under the "uv" caption takes no label.
- **Audit improvements (fixes).**
  - Java export of rotations that combine into a screw motion (a tilted ear on a tilted head: the
    combined motion also slides along its axis) no longer drops the group rotation: the cube is
    moved along the axis by that slide, then rotated, which is exact (the audit's creature ears
    were 1.93 px off, now 0 in 1.21.11). See D-IMP-JAVA-SCREW.
  - `model_render` with `uv` on a texture without readable pixels (file missing, over the decode
    budget, invalid) draws the tile as outlines over the missing-texture checker and says why,
    instead of failing with no image at all. The tile now shares the call's decode budget.
  - A model larger than the history byte cap no longer erases its whole history on each save: its
    snapshot is skipped and the older ones are kept.
  - A png export (`model_convert format "png"`) requires an `out` ending in `.png`
    (`out: "b.bbmodel", overwrite: true` replaced a model with PNG bytes).
  - `lint.face_transparent` on an animated texture maps the face UV onto one frame, as Blockbench
    and the game do, and reports the face only when it is transparent in every frame (it read the
    UV over the whole strip). `lint.hidden_element` needs every frame opaque. See
    D-IMP-FACE-TRANSPARENT-FRAMES.

### Checked in real Blockbench 5.2.4 (Windows, 2026-12-08)
- Plugin reload and several windows (MANUAL_TEST.md 5), with builds tagged by version and read
  back through `initialize` → `serverInfo.version`. Two reloads in the serving window, the first
  from the released 0.2.0: the new build answered each time from the same process, with one menu
  entry and one settings category.
- A second window (File > New Window) left the server in the first window and said so. A Reload
  in the second window moved the server there (checked about 4 s after the click), and the first
  window's dialog said another window took it over. Changing Edit image in the first window did not move it
  back; Start server there did.

### Checked in real Blockbench 5.2.4 (Windows, 2026-12-07)
- Script checks over HTTP: `model_render`, the `model_edit` image and the PNG export report
  "Blockbench (WebGL)"; in front, right, top and iso the model's pixel box on a transparent
  background equals the software silhouette's (the script allows 2 px; the boxes measured equal);
  transparent background with antialiased edges; perspective, `highlight` and `only` keep the
  WebGL renderer and highlight tints pixels orange; the `uv` sheet notes its software overlay;
  silhouette, labels, bounds and dry run fall back to software with their reason; a texture filled
  just before a render shows in it.
- Seen in the saved images: highlight leaves the part hidden behind the body untinted; `only`
  draws just the chosen group.
- Observed on screen: the camera angle, selection and Edit mode were unchanged after the renders;
  the Renderer setting shows "Blockbench (default)".
- Animations, script: import of the golden file into a live Bedrock project (3 animations, nothing
  lossy); `model_inspect` and `model_history` list them; re-export equals the golden file bone for
  bone; add mode. Observed: Ctrl+Z undoes each import in one step (checked with `model_inspect`
  between key presses; Blockbench switched back from Animate to Edit mode on undo), Ctrl+Y
  restores both; imported animations show the "saved" mark.
- Golden file: Blockbench's own Save of the three imported animations (Save in the animation's
  context menu, not Animation > Export Animations) wrote a file equal to
  `creature_animated.animation.json` as JSON: same keys, order and numbers; whitespace differs.

### Checked in real Blockbench 5.2.4 (Windows, 2026-12-08): animation authoring
- MANUAL_TEST.md section 8 on `examples/models/fox_kit.bbmodel`: one `animation_edit` batch made a
  walk cycle; Ctrl+Z / Ctrl+Y undo and redo an `animation_edit` batch in one step (checked on a
  later batch that added a second animation); the keyframe panel shows the values
  sent; playback swings the legs in diagonal pairs; Blockbench's East view at 0.5 s and the
  plugin's render of the same time show the same pose, and so do a Molang head nod at 0.125 s;
  `update_animation` keeps the animation's place and selection; `remove_keyframes` and
  `delete_animation` undo in one step; `model_history` lists and reverts the edits.
- Posed renders use Blockbench's WebGL renderer in Edit mode and in the Animate tab; afterwards the
  viewport shows its own pose again (rest in Edit mode, the timeline's pose in Animate).
- Found and fixed: previewing an animation in the Animate tab changed the desktop revision (see
  Fixed).
- Armatures (8.3): a generic model with an armature and an animated bone renders its poses with the
  software renderer while the Animate tab is open, and the summary gives the reason; in Edit mode
  the same model renders with WebGL.

### Checked against the game's code (Minecraft Java 1.21.11 and 26.2, 2026-12-09)
- The `x/y/z` element rotation of 1.21.11 is composed like this library's: the game's code builds
  `rotationZYX(z, y, x)` (M = Rz·Ry·Rx around `origin`). 507 exported elements, placed with the
  game's computation and its JOML library, match the model within float precision (0.00016 px),
  while the reverse order misses by about 23 px. Not checked in the running game. See
  D-JAVA-EULER-ORDER.

### Known limits
- Not yet run in real Blockbench (MANUAL_TEST.md): the Renderer setting set to Software (6.1; the
  comparison above used the software silhouette path), the checker background and
  `compare: "previous"` (6.2), Animate/Display mode and Solid view fallbacks, Paint mode and
  preview scenes (6.4), billboards (6.4b), projects in other tabs (6.5), forced WebGL error, blank
  render and failed preview creation (6.6), playback in the Animate tab and reverting an import
  through `model_history` (7.1), and bezier keyframes against Blockbench's export (7.2).
- Not yet run in real Blockbench: "Load Plugin from File" over a loaded copy, and closing the
  serving window (MANUAL_TEST.md 5). When the serving window closes, the other windows do not
  start serving by themselves (**Start server**). A window running a build older than this one
  never releases the port: reload the plugin there or close that window.
- Animation controllers are not supported.
- `compare: "previous"` still uses the software renderer on desktop.

## 0.1.0 - unreleased

First version. Not published to npm and no plugin release URL exists yet.

### Fixed after the first run in real Blockbench 5.2.4 (Windows)
- Plugin startup: `Settings.addCategory` rebuilds the settings sidebar and throws until the settings
  dialog has been opened once; the category is now registered directly in that case. The menu and
  settings were missing and the server never started.
- PNG encoding no longer constructs `new PNG()` (pngjs starts an async stream that calls
  `process.nextTick`, and Blockbench hides `process` from plugins): `model_create` and every image
  failed with "process is not defined" in the desktop plugin.
- Startup is now fault tolerant: the server starts before the UI, a UI failure is shown in a dialog,
  and startup events are recorded in localStorage (`blockbench_mcp.diagnostics`).
- Edit results in the desktop plugin printed created labels as `$$name`.
- Verified live over HTTP: auth (401), foreign Origin (403), the 10 tools, create, add_tree with
  mirror, texture, render, validate, history, live viewport update, and Ctrl+Z / Ctrl+Y undoing and
  redoing one whole MCP batch per step.

### Fixed after review (see docs/DECISIONS.md, "Review fixes")
- Security: history refuses links anywhere under `.bbmcp`; exact path containment after realpath;
  bounded inflate for interlaced PNGs; bounded texture coordinates and names; desktop exports refuse
  links in the export folder and are written atomically; the desktop HTTP layer caps buffering,
  chunk lines and trailers, parses chunked bodies linearly and times out incomplete heads.
- Fidelity: UV space follows Blockbench (per-texture UV size only in free/optifine/multi-file
  Bedrock); java_block ignores group rotation like Blockbench; Java export keeps editor metadata
  (element colour, group rotation); new `java.display_limits` rule; Bedrock export/import round trip
  keeps the texture.
- Agent experience: size-preserving `java.element_bounds` fix; implicit texture growth is reported
  and fills new texels; new `lint.face_transparent`; texture_edit `delete` and `set` ops; more
  suggested fixes (`suggested_texture_ops`, `other_id`); per-file queue for parallel edits; one
  REVISION_MISMATCH shape; character-budget paging; capped edit results; no highlight tint on a
  first build; unique duplicate names; clearer history labels.
- Font descenders ("top" no longer reads "toP"); Blockbench discovery through the Windows
  uninstall registry; faster serialization (200-op save path about 120 ms).

### Added
- **Shared core** (`@bbmcp/core`): lossless `.bbmodel` parser/serializer that keeps unknown fields, a
  document model with short ids and name paths, the atomic op engine (`add_group`, `add_cube`,
  `add_mesh`, `add_tree`, `update`, `delete`, `reparent`, `rename`, `set_pivot`, `duplicate`, `mirror`,
  `auto_uv`, `set_uv`, `assign_texture`) with `$label` references, a software renderer (single views
  and labeled contact sheets), texture ops (`create`, `resize`, `import_png`, `fill`, `rect`, `line`,
  `outline`, `pixels`, `gradient`, `ramp`), validation rules and lints with `suggested_ops`, and
  Java block/item and Bedrock geometry export/import with a list of every lossy step.
- **One tool contract** for both modes, ten tools: `model_list`, `model_create`, `model_inspect`,
  `model_edit`, `texture_edit`, `model_render`, `model_validate`, `model_convert`, `model_history`,
  `app_control`. Zod input and output schemas, annotations, `structuredContent` plus a text summary,
  and a rendered image in every `model_edit` result by default.
- **Headless server** (`blockbench-mcp-headless`): stdio MCP server confined to `--root`, with
  `--read-only`, `--render-default`, `--history-limit`, `--max-file-mb`, `--blockbench`; parsed-model
  cache, atomic saves, history snapshots, resources (`bbmodel://`, reference sheets, style guide)
  and prompts (`new-model`, `review`, `texture-pass`).
- **Desktop plugin** (`blockbench_mcp.js`, Blockbench 5): MCP over Streamable HTTP on
  `127.0.0.1:37425/mcp`, bearer token, Host/Origin checks, one undo step per `model_edit`, settings
  category, Tools menu dialog with "Copy config" snippets and an activity log.
- Round-trip eval (`npm run eval`), unit/integration/perf tests, GitHub Actions CI.

### Known limits
- `model_script`, noise/dither texture ops, `paint_face`, glTF/OBJ export and history diffs are
  phase 2 and not included.
- The plugin was run once in a real Blockbench 5.2.4 (Windows) for the checks listed above; the
  rest of `packages/plugin/MANUAL_TEST.md` (install from URL, port change, export folder, the other
  clients' snippets, MCP Inspector) has not been run yet.
