# @bbmcp/plugin — Blockbench desktop plugin

Serves the shared tool contract (`@bbmcp/core` `TOOLS`) over MCP Streamable HTTP at
`http://127.0.0.1:37425/mcp` from inside Blockbench 5 desktop, and applies agent edits to the open
project with the same core engines as headless, one undo step per batch.

User-facing install steps, client configs and troubleshooting: see the [root README](../../README.md). Install: download `blockbench_mcp.js` from the [latest release](https://github.com/Apshut/blockbench-fast-mcp/releases/latest) (or build `dist/blockbench_mcp.js`), then Blockbench 5 desktop, **File > Plugins > Load Plugin from File**. Load from URL with `https://github.com/Apshut/blockbench-fast-mcp/releases/latest/download/blockbench_mcp.js` is not tested yet. Defaults: port 37425, token required, export folder unset, edit image `thumb`, renderer Blockbench (WebGL, software fallback).

Build: `node build.mjs` (or `npm run bundle -w @bbmcp/plugin`) → `dist/blockbench_mcp.js`, one file,
no runtime npm. Tests: `npx vitest run packages/plugin/test`. Typecheck: `npx tsc -p packages/plugin --noEmit`
and `npx tsc -p packages/plugin/test`. Manual checklist in Blockbench: [MANUAL_TEST.md](MANUAL_TEST.md).

## Files

| Path | What |
|---|---|
| `src/plugin.ts` | `BBPlugin.register` (variant `desktop`, `min_version` `5.0.0`, `about`), onload/onunload/onuninstall, native module wiring |
| `src/mcp.ts` | SDK v2 `createMcpHandler` + per-request `McpServer` with `registerTools`; `McpServerController` (start/stop/restart from config); activity wrapper |
| `src/handover.ts` | Moves the server between copies of the plugin: the per-window record (reload, a second "Load Plugin from File") and the localStorage claim that other Blockbench windows answer (D-PLUGIN-HANDOVER) |
| `src/http/server.ts` | Minimal HTTP/1.1 server on Node `net` (keep-alive, chunked bodies, streamed SSE responses, size limits, client-disconnect abort) |
| `src/http/security.ts` | Host / Origin / path / bearer-token admission, constant-time compare |
| `src/config/config.ts` | Config store (localStorage), defaults, token generation |
| `src/config/snippets.ts` | "Copy config" snippets for Claude Code (command and `.mcp.json`), Cursor, VS Code, Codex, Claude Desktop |
| `src/activity.ts` | Activity log (tool, summary, duration, ok/error) |
| `src/desktop/bb.ts` | Structural types of the Blockbench globals used (tests pass fakes) |
| `src/desktop/host.ts` | Target project resolution, compile to `ModelDoc`, confined file access, session caches |
| `src/desktop/patch.ts` | `DocDiff` → live Blockbench objects in one undo edit |
| `src/desktop/handlers.ts` | Desktop handlers for all eleven tools |
| `src/desktop/paths.ts` | Export-folder confinement (lexical guard) |
| `src/desktop/render/service.ts` | `DesktopRenderService`: picks the renderer per call (setting, unsupported options, availability), WebGL path with core layout/summary, automatic software fallback reported to diagnostics |
| `src/desktop/render/blockbench-renderer.ts` | `BlockbenchRenderer`: Blockbench's own offscreen `Preview`, scene preparation and restore, camera setup, `readPixels` capture |
| `src/desktop/render/camera.ts` | Core `makeCamera` plus what WebGL needs: framed radius/center, three.js frustum, projection matrix and quaternion, document fit input |
| `src/desktop/render/compose.ts` | Readback conversion, blank check, highlight mask/tint/outline; background, floor grid and axis gizmo through core's overlays |
| `src/ui/panel.ts` | Settings category, Tools menu entry, status/config/activity dialog |
| `src/shims/*.cjs`, `process.mjs` | Bundle shims for the Node built-ins pngjs imports, and the injected `process` stub (D-PLUGIN-PROCESS-SHIM) |
| `test/` | Real-HTTP security tests, SDK client over HTTP, patcher vs fake Group/Cube/Texture, handler orchestration with mocked engines, the release bundle evaluated like Blockbench loads it (also reloaded, loaded twice and in two windows: `reload.test.ts`), the WebGL renderer and render service against a fake Preview/GPU (`fake-webgl.ts`) |

## Decisions and deviations (for docs/DECISIONS.md)

**D-PLUGIN-NATIVE — resolved: `net` via `requireNativeModule`, own HTTP layer; pngjs kept, with
shims.** Blockbench 5 runs plugins through `new Function('requireNativeModule', 'require', code)`
and its scoped require only serves a SAFE list (`path, crypto, events, zlib, timers, url,
string_decoder, querystring, constants, buffer, stream, perf_hooks`, no prompt) and a REQUESTABLE
list (`fs, process, child_process, https, net, tls, util, os, v8, dialog, clipboard, shell`,
permission dialog); anything else throws "not supported" ([native_apis.ts][native]). **`http` is in
neither list**, so `@modelcontextprotocol/node`/`http.createServer` cannot work. Choices:
- Server: `requireNativeModule('net')` (one dialog, "full network access", with a message; "Always
  allow" remembers it) and a small HTTP/1.1 layer (`src/http/server.ts`) that turns requests into
  web `Request`s for `createMcpHandler().fetch` and streams the `Response` back (chunked; SSE works).
  `https` was rejected: it needs a certificate clients would not trust.
- PNG: core's pngjs codec is kept (same bytes as headless, all PNG variants decode). esbuild
  aliases pngjs's built-ins to `src/shims`: `zlib`, `stream`, `buffer` → `requireNativeModule`
  (SAFE, no dialog); `util` (only `inherits` is used) and `assert` (only `ok`) are local, because
  `util` would prompt and `assert` is not available. A canvas codec was not used: core's
  `PngCodec` is synchronous and canvas decoding is asynchronous. The bundle test evaluates the
  real bundle with a Blockbench-like scoped require and checks a PNG round trip with no prompt.
- Token randomness: Web Crypto `crypto.getRandomValues` (renderer global), no module needed.
- File I/O: `requireNativeModule('fs', {scope: exportFolder, message})`, requested on first use
  (the 5.0 guide asks for on-demand requests). Saving the project uses Blockbench's own
  `Codecs.project.write` (no plugin permission).

**D-DESKTOP-ADAPTER — confirmed, live patching, no codec-rebuild fallback.** Flow: `compile` →
`ModelDoc` → core `applyOps`/`applyTextureOps` → `diffDocs` → `applyDiffToLive` inside one
`Undo.initEdit`/`finishEdit`. The patcher uses exactly the calls Blockbench's undo system uses to
restore a save ([undo.js][undo] `UndoSystem.save.load`): `new Group(data, uuid).init()`,
`OutlinerElement.fromSave(data, true)` (picks Cube/Mesh/Locator... by `type`, [outliner_element.ts][oe]),
`node.extend(fullSavedData)` after `faces[*].reset()`, `Outliner.loadJSON(after.outliner)` for
hierarchy/order ([outliner.js][outliner]), `node.remove()`, `new Texture(data, uuid).add(false)`,
`texture.fromDataURL`, `texture.remove(true)`, `Texture.all` re-sorted. Because these are
type-agnostic, every diff kind is patched; the only unpatched change is an unknown top-level
project key (reported as a `desktop.unpatched` warning). Details:
- Undo aspects: before = updated + removed elements/groups, `outliner: true`, updated/removed
  textures, plus `texture_order`, `bitmap` (pixels changed) and `uv_mode` (resolution/box UV) when
  needed; after = updated + added. Undo recreates removed nodes and deletes added ones by comparing
  the two saves, so one Ctrl+Z reverts the batch. Any exception → `Undo.cancelEdit(true)` and
  `IO_ERROR` (atomic).
- Face textures: bbmodel stores indices, live faces store texture uuids
  ([bbmodel.js parse][bbmodel]); absent → `false`, `null` stays `null`.
- Keys that disappear from saved data (Blockbench omits defaults: `rotation`, `inflate`,
  `stretch`, `uv_offset`, `visibility`, `export`, `shade`, `mirror_uv`, `locked`) are reset to
  their default (`Property.reset` when the class registers one).
- Compile uses `Codecs.project.compile({raw: true, bitmaps: true})`, so every texture is embedded
  and no file read is needed. Group `selected`/`primary_selected` flags are stripped and outliner
  folding (`isOpen`) is normalized to false so clicking or folding in the
  outliner does not change the revision; the patcher restores the live folding state before
  `Outliner.loadJSON` (`withLiveFolding`), so edits never collapse the user's outliner. Revisions returned to the agent are always those of the
  re-compiled live project.
- Acting on a non-active project (`project` / `file`) switches Blockbench's visible tab
  (Blockbench's globals always refer to the active project).

**D-PLUGIN-WEBGL — model images use Blockbench's own WebGL renderer, with the core software
renderer as setting and fallback** (replaces the former D-PLUGIN-RENDER deviation). Applies to
`model_render`, the `model_edit` image and `model_convert format:"png"`; the `texture_edit` image
is a 2D texture preview (no 3D view) and stays on core `texturePreview`.
- **Research** (Blockbench 5.2.4, [preview.ts][preview], [screenshot.js][screenshot],
  [canvas.js][canvas], and the shipped bundle): `new Preview({id, offscreen: true, antialias})`
  creates a viewport with its own `THREE.WebGLRenderer({alpha: true, preserveDrawingBuffer: true})`
  cleared to transparent, with Blockbench's tone mapping; Blockbench creates `MediaPreview` and
  `Screencam.NoAAPreview` the same way. Its canvas is never in the DOM, so Blockbench's animation
  loop never draws it, and `delete()` disposes the context and removes it from `Preview.all`.
  `resize(w, h)` sizes an unattached preview. `Preview.render()` starts with `controls.update()`
  (OrbitControls re-aims the camera at `controls.target` with the default up vector, which breaks
  top/bottom views), so the plugin sets the camera itself and calls
  `preview.renderer.render(Canvas.scene, camera)`. `Screencam.screenshotPreview` wraps the render
  in `Canvas.withoutGizmos` and reads `canvas.toDataURL()` (asynchronous to decode); the plugin
  reads the drawing buffer synchronously with `gl.readPixels` (allowed by
  `preserveDrawingBuffer`). `Canvas.scene` holds only the active project's `model_3d`
  (`ModelProject.select` adds it), with `scene.position = (-8, 0, -8)` in non-centered formats.
  Next to it: the grid and side grids, the Transformer, `Canvas.outlines`, hover helpers, brush
  outline, motion trails, preview-scene models, plane reference images, the `lights` group, and
  `background`/`fog` from a preview scene. Inside `model_3d` are the element meshes with their
  helpers: selection outline LineSegments, mesh vertex Points, the paint grid box, locator
  sprites, and the pivot marker AxesHelper. DOM reference images are not in the WebGL canvas.
- **Own preview, never the user's viewport.** One offscreen `Preview` (`id: "bbmcp_render"`,
  MSAA on) is created on the first render, reused, and deleted on plugin unload. The user's
  camera, selection, mode, view mode and settings are not changed.
- **Capture session** (synchronous, so Blockbench's render loop cannot run in between): inside
  `Canvas.withoutGizmos` (which hides gizmos, grids, selected outlines, vertex points, locators
  and the hover/selection highlight, and restores them afterwards), the plugin also hides every
  top-level scene object except `model_3d` and the lights, every line/points/sprite object inside
  `model_3d`, the preview-scene `background` and `fog`, and per capture the elements outside
  `only`. Everything is restored in `finally`, and errors are rethrown, because
  `withoutGizmos` itself swallows them.
- **Camera:** core's own `makeCamera` (exported by @bbmcp/core since 0.2.0; the plugin first had
  a port, replaced to remove drift), so view names, conventions, auto-fit, 8%
  margin, 45° perspective and eye distance are core's by construction. The
  model-space camera goes through `model_3d.matrixWorld`. Ortho uses `camOrtho`
  left/right/top/bottom with zoom 1 and a symmetric depth range. Perspective uses an off-center
  frustum written into `camPers.projectionMatrix` (plus its inverse), so WebGL draws every point
  exactly where the core camera puts it. Layers are 0 and 4..6, like an unlocked Blockbench camera.
- **Readback:** rows flipped, premultiplied alpha divided out (Blockbench materials blend
  SRC_ALPHA over a transparent clear). The size is checked against `drawingBufferWidth/Height`.
- **Composition** with core's own overlays (`fillBackground`, `drawGrid`, `drawAxisGizmo`, drawn
  on a core `Frame` that shares the tile's pixels): background (solid/checker/transparent),
  floor grid at y = 0 drawn behind the model (as in core), the capture, the axis gizmo, sheet
  layout and captions via `composeSheet`, the `uv` tile via core `renderUvOverlay`, and the
  `reference` tile. **Highlight** is done in WebGL: a second capture hides the highlighted
  elements, and the pixels that differ are exactly the visible pixels of the highlighted elements
  (occlusion included). They get the core tint (45% orange) and a 1 px outline. The summary line
  has the core wording, followed by `; renderer: Blockbench (WebGL)` (plus `uv tile: software UV
  overlay` when present). model_edit adds `Image: renderer: ...` before its image.
- **Software renderer** (whole call, the result says why): setting "Renderer: Software";
  `silhouette`, `labels`, `bounds` (their depth-aware overlays come from the core rasterizer);
  `compare: "previous"` (the previous revision is not in the viewport, and core offers no camera
  override to share framing between mixed tiles); a model_edit dry run (the result is not live);
  no Preview API; target project not the active tab; Blockbench not in Edit or Paint mode
  (Animate/Display show posed or display-transformed models); view mode other than "textured";
  textures still loading after 2 s (the service waits for `Texture.img.complete`, then one more
  tick for Blockbench's onload handlers).
- **Automatic fallback:** if the WebGL path throws, or every view comes back fully transparent
  although the model has elements, the call is re-rendered in software. The text says
  `renderer: software (Blockbench render failed: ...)` / `(the Blockbench render was blank)`, and
  the failure goes to `blockbench_mcp.diagnostics` with step `render` (reason, message, stack).
  Identical consecutive failures are recorded once, so 20 render errors cannot push the startup
  entries out. Validation errors (BbmcpError) are never turned into a fallback.
- **Target project:** the WebGL path renders the active project. `DesktopHost.activate` already
  makes the target project the active tab (D-PLUGIN-TARGET), so a tool targeting a background
  project switches the visible tab, as every other desktop tool does. The tab is not switched
  back.
- **Known differences from the software renderer:** Blockbench's shading follows the user's
  "Shading" and brightness settings, and its tone mapping and MSAA edges apply. Blockbench's
  alpha blending is used (core uses an alpha test). Elements core does not draw (splines,
  billboards, text) appear. Framing stays identical, because it is computed from the same
  compiled document.
- **Live verification:** run in Blockbench 5.2.4 (Windows) on 2026-12-07: the model's pixel box
  measured equal to the software silhouette's in front, right, top and iso; the camera, selection
  and mode were seen unchanged; options and software fallbacks report their reason. The items not
  run yet are listed under Known limits in CHANGELOG 0.2.0.

**D-PLUGIN-HTTP-BLOCKED-LOOP — fix in the HTTP layer found while testing renders.** When a tool
call blocks the event loop longer than the head timeout (10 s), the overdue head timer of an idle
keep-alive connection used to fire before that connection's queued read. The socket was then
destroyed with a request already in it, and the client got ECONNRESET. The head timer now decides
one turn later (`setTimeout(0)` after it fires), so queued reads are handled first; slowloris
sockets still close. Test: `http.test.ts` "keeps a keep-alive request that arrived while a long
synchronous call blocked the event loop" (fails without the fix).

**D-PLUGIN-CONVERT — deviation: model_convert uses core converters**, not Blockbench codecs: same
output and the same explicit lossy-step report as headless, covered by core golden tests;
Blockbench codecs report nothing about losses. Files are written into the export folder only.
Import opens the result as a new project through `Codecs.project.load`, except
`bedrock_animation`, which adds the animations to the target project (D-PLUGIN-ANIM-IMPORT).

**D-PLUGIN-ANIM-IMPORT — Bedrock animations are imported into the live project as one undo step**
(0.2.0). The core import runs on the compiled project; the animation records it added
or changed (compared by uuid) are rebuilt live exactly the way Blockbench's undo system rebuilds
them ([undo.js][undo] `loadSave`: `new Animation()`, `uuid = ...`, `extend(data).add(false)`; a
replaced animation is `remove(false, false)`d first), inside
`Undo.initEdit({animations: replaced})` / `finishEdit(label, {animations: created})`, so Ctrl+Z
removes new animations and restores replaced ones. A replaced animation keeps its uuid, its place
in the list and its selection; with the Animate tab open, the first new animation is selected and
`Animator.preview()` runs; the animation panel follows `Animator.animations` by itself. Any
exception cancels the edit (`Undo.cancelEdit(true)`). The undo entry is tagged, so model_history
lists and reverts it. `path` is the absolute source path (what Blockbench's own import stores).
Export writes `<project name>.animation.json` (or `out`) in the export folder.
The live rebuild is `applyAnimationsToLive` in `handlers.ts`, shared with `animation_edit`
(D-PLUGIN-ANIM-EDIT); since then a Blockbench error is reported as IO_ERROR after the cancel.

**D-PLUGIN-ANIM-EDIT — animation_edit applies its result the same way** (docs/DECISIONS.md
D-ANIM-DESKTOP). The core engine edits the compiled project; the animations it added, changed or
deleted (by uuid) are applied in one `Undo.initEdit/finishEdit({animations})`: deleted and
changed ones are `remove(false, false)`d, changed and new ones rebuilt (`new Animation()`, uuid,
`extend(data).add(false)`), the list takes the document's order, the animation shown in the
Animate tab is shown again (else the first rebuilt one when the tab is open) and
`Animator.preview()` refreshes the pose. Nothing happens, and no undo entry is made, when no
animation changed. The entry is tagged for model_history. The returned frames are rendered from
the re-compiled live project. `withoutSelectionState` also resets the animations' `selected` flag
and drops the empty animators Blockbench creates while previewing (`Animation.getBoneAnimator`;
`getUndoCopy` saves them), so looking at an animation in the Animate tab does not change the
revision (found and checked live, MANUAL_TEST.md 8.2).

**D-PLUGIN-ANIM-POSE — posed WebGL renders** (D-ANIM-WEBGL). `model_render` with `animation` and
`time` (and the `animation_edit` frames) take the poses from core (`renderPoses`). For each
capture, `BlockbenchRenderer` sets every group's bone object (`Group.all[i].mesh`) to rest
(`fix_position`, `fix_rotation`, scale 1, like `Animator.showDefaultPose`), then adds the pose like
`BoneAnimator.displayRotation/Position/Scale` (radians added to the Euler angles, px added, scale
multiplied); three.js recomputes the matrices in `renderer.render`. The session restores every
bone it touched, also after an error, so the user's viewport (and the Animate tab's own pose) come
back unchanged. Since every bone is reset, posed renders are also drawn with WebGL while the
Animate tab is open, unless the project has armatures (`Armature.all`: their mesh deformation
follows the tab's animation). `rotation_global` bones use the software renderer. All frames share
one camera fit (the union of the posed documents' fits), like core.

**D-PLUGIN-NET-RESET — client resets are not errors** (0.2.0). A socket error with
code ECONNRESET, EPIPE or ECONNABORTED only means the client went away (for example a client
process that exits); it is no longer passed to `onError`, which logged it and filled the
20-entry diagnostics log. `close` still cleans up. Test: `http.test.ts` "does not report a client
that resets its connection as a server error" (fails without the filter).

**D-PLUGIN-PROCESS-SHIM — no free `process` in the bundle** (0.2.0). Blockbench
deletes `window.process` for plugins. The only remaining references were `process.nextTick` in
pngjs's async stream code (never reached: core uses the sync API). `build.mjs` injects
`src/shims/process.mjs` (esbuild `inject`), so every free `process` binds to a nextTick-only stub
(queueMicrotask). `bundle.test.ts` checks the binding and the stub.

**D-PLUGIN-HISTORY — model_history maps to Blockbench's undo stack.** Revisions are known only for
undo entries created by MCP edits in this session (tagged in memory: revision before/after).
`list` shows them newest first (plus a count of other undo steps); `revert` walks
`Undo.undo()`/`Undo.redo()` to the entry, so manual edits in between are undone/redone too (the
result says so when the final revision differs).

**D-PLUGIN-SECURITY.**
- Binds `127.0.0.1` only. Host must be `127.0.0.1|localhost|[::1]:<bound port>` (DNS rebinding).
- Any `Origin` header → 403, including localhost origins: native clients never send one, web pages
  always do. No CORS headers at all. Consequence: the MCP Inspector must connect through its proxy
  (Node), not in "direct" browser mode.
- Bearer token: 32 random bytes base64url, generated on first run, required by default
  (`Require token` setting), compared in constant time (time depends only on the expected
  length). 401 carries `WWW-Authenticate: Bearer`.
- Head checks run before the body is read; bodies over 4 MiB get 413 without being read; heads
  over 16 KiB get 431; at most 64 connections; idle sockets close after 120 s.

**D-PLUGIN-CONFIG.** Default port **37425** (unassigned, away from 3000/5173/8080 dev servers).
Values are stored in one localStorage entry `blockbench_mcp.config`; Blockbench `Setting`s are
views on it, because Blockbench drops a deleted Setting's value at its next save (disabling the
plugin would otherwise lose the token). Uninstall clears it. "Allow scripts" is not offered
(`model_script` is phase 2). "Renderer" (`renderer`: `blockbench` default, or `software`; unknown stored
values fall back to the default) selects the image renderer (D-PLUGIN-WEBGL).

**D-PLUGIN-HANDOVER — one server, several copies of the plugin** (0.2.0, docs/DECISIONS.md
"Plugin reload and several windows"). Each Blockbench window runs its own copy of the plugin, and
a reload runs a new copy in the window. A copy that should own the port (reload, re-enable,
**Start server**, turning the server on, a new port) claims it from the other windows through
localStorage, and the copy serving there stops. The later of two claims wins. A window that has just opened does not claim. Within one window, a
record on `globalThis` lets a new copy remove a copy still loaded and wait for its server to close.

**D-PLUGIN-TARGET.** Project ids are the first 8 hex chars of the project uuid (prefix of ≥ 4
chars accepted). `model_create` and imports open a new project tab; with `file` they also save it
inside the export folder.

**D-PLUGIN-MODES.** All eleven tools have desktop handlers. `app_control open_in_desktop` answers
WRONG_MODE ("this server already runs inside Blockbench"). `model_render compare:"previous"` needs
an MCP edit earlier in the session (INVALID_ARGUMENT with a hint otherwise). A failed render never
fails an applied edit: the result carries a text note instead of the image.

## Blockbench 5 API research (cited)

Source: JannisX11/blockbench, commit `a9603c8f` (package 5.2.4), and `blockbench-types` 5.2.1.
- Plugin registration: [plugin_loader.ts][loader] — `Plugin.extend` merges `title, author,
  description, about, icon, version, variant, min_version, max_version, tags (≤3), await_loading,
  contributes, onload, onunload, oninstall, onuninstall`; `min_version ≥ 4.8.0` implies the new
  repository format; plugin code runs via `new Function('requireNativeModule','require', code)`;
  `variant: 'desktop'` is installable only in the app; URLs must be https.
  Docs: [plugin docs](https://www.blockbench.net/wiki/docs/plugin),
  [Upgrading plugins to 5.0](https://github.com/JannisX11/blockbench.net/blob/HEAD/content/docs/plugin-upgrade-to-5.0.md)
  (native modules on demand, `requireNativeModule(name, {message})`, scoped fs).
- Native modules and permission prompts: [native_apis.ts][native] (lists above; "Allow once /
  Always allow / Uninstall / Deny"; saved in `plugin_permissions.json`), [scoped_fs.ts][scopedfs].
- Undo: [undo.js][undo] — `initEdit(aspects)` snapshots, `finishEdit(label, aspects)` snapshots
  again and pushes one entry; `cancelEdit(true)` restores; load() adds/removes elements, groups,
  textures by comparing saves; `bitmap` stores pixels.
- Codecs: [codec.ts][codec] (`compile`, `load`, `write` → `Blockbench.writeFile` + `afterSave`
  sets `Project.save_path`), [bbmodel.js][bbmodel] (`compile({raw, bitmaps})`, `parse`, `load`
  → `setupProject` = new tab).
- Objects: [group.js][group] (`extend`, `remove(undo)` removes children), [cube.js][cube]
  (`extend`, omitted defaults), [mesh.js][mesh] (`extend` replaces vertices/faces),
  [face.ts][face] (texture uuid/false/null), [textures.js][textures] (`add(undo)`,
  `remove(no_update)`, `fromDataURL`, `getDataURL`).
- Settings: [settings.ts][settings] (`new Setting(id, {category, type: toggle|number|text|select|click, value, onChange, click})`,
  `Settings.addCategory`, values in localStorage). Dialogs: [dialog.ts][dialog] (`component` = Vue 2 options).
- Preview/screenshot: [preview.ts][preview] (`new Preview({offscreen: true})`, `Preview.screenshot`
  → `Screencam.screenshotPreview` on a given preview; see D-PLUGIN-WEBGL), [screenshot.js][screenshot],
  [canvas.js][canvas] (`withoutGizmos`, `buildGrid`, `updateShading`).
- MCP SDK: `createMcpHandler(factory, {legacy, maxRequestBodySize, onerror})` returns
  `{fetch, close}`; it is "deliberately validation-free" (Host/Origin are the caller's job) and
  serves 2026-07-28 with the 2025-era stateless fallback (`@modelcontextprotocol/server` 2.4.0
  `dist/createMcpHandler-*.d.mts`). Bundled with the `browser` export condition (`_shims` →
  CfWorker JSON-schema validator), so no Node built-in is reached.

## Client config (checked 2026-12-07)

| Client | Snippet | Source |
|---|---|---|
| Claude Code | `claude mcp add --transport http blockbench <url> --header "Authorization: Bearer <token>"`; `.mcp.json` `{"mcpServers":{"blockbench":{"type":"http","url","headers"}}}` (`type` required) | <https://code.claude.com/docs/en/mcp> |
| Cursor | `.cursor/mcp.json` or `~/.cursor/mcp.json`: `{"mcpServers":{"blockbench":{"url","headers"}}}` | <https://cursor.com/docs/context/mcp> (now served at docs.grok.com/build/agents-window/mcp) |
| VS Code | workspace `.mcp.json`: `{"mcpServers":{"blockbench":{"type":"http","url","headers"}}}` (VS Code's docs now recommend this portable file over `.vscode/mcp.json`) | <https://code.visualstudio.com/docs/agents/reference/mcp-configuration> |
| Codex | `~/.codex/config.toml`: `[mcp_servers.blockbench]` `url = ...` `http_headers = { "Authorization" = "Bearer ..." }` | <https://developers.openai.com/codex/mcp> (now learn.chatgpt.com/docs/extend/mcp) |
| Claude Desktop | `claude_desktop_config.json`: `npx -y mcp-remote <url> --allow-http --header Authorization:${AUTH_HEADER}` with `env.AUTH_HEADER = "Bearer <token>"` (no spaces in args: Windows arg-escaping bug) | <https://github.com/geelen/mcp-remote> |

## Open points
- Not run inside a real Blockbench here: the patcher, UI and Blockbench calls are tested against
  fakes with the real classes' semantics; MANUAL_TEST.md covers the real app.
- Tool handlers depend on core `applyOps`, `diffDocs`, `buildEditOutput`, `inspectModel`,
  `formatOutline`, `applyTextureOps`, `texturePreview`, `renderModel`, `renderThumb`,
  `validateModel`, `export*/import*` (built in parallel; tests mock them).
- The export-folder guard is lexical (no realpath: Blockbench's scoped fs offers none); the
  scoped fs adds Blockbench's own prefix check.
- The bundle is not minified (~1.2 MB) to keep it reviewable for the plugin store.
- The three `process.nextTick` calls of pngjs's asynchronous stream code are bound to the injected
  stub (D-PLUGIN-PROCESS-SHIM); the bundle has no free `process` reference. Core's PNG encoder
  uses the global `Buffer` (an Electron renderer global in Blockbench).
- Animation import (D-PLUGIN-ANIM-IMPORT) is tested against a fake `Animation`/`Animator` with the
  semantics of Blockbench's undo system; MANUAL_TEST.md section 7 checks it live (run on
  2026-12-07: import, Ctrl+Z/Ctrl+Y, add mode, saved mark, comparison with Blockbench's own Save;
  playback, revert and bezier are still open).
- The WebGL renderer (D-PLUGIN-WEBGL) was checked in Blockbench 5.2.4 on 2026-12-07 (CHANGELOG
  0.2.0); the checklist items not run yet are listed there under Known limits.
- Renderer research used Blockbench tag v5.2.4 (`js/preview/preview.ts`, `screenshot.js`,
  `canvas.js`) and the shipped 5.2.4 bundle. The links below point to commit `a9603c8f`
  (package 5.2.4).

[native]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/native_apis.ts
[scopedfs]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/util/scoped_fs.ts
[loader]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/plugin_loader.ts
[undo]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/undo.js
[codec]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/io/codec.ts
[bbmodel]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/formats/bbmodel.js
[outliner]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/outliner.js
[oe]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/abstract/outliner_element.ts
[group]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/group.js
[cube]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/cube.js
[mesh]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/mesh.js
[face]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/abstract/face.ts
[textures]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/texturing/textures.js
[settings]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/interface/settings.ts
[dialog]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/interface/dialog.ts
[preview]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/preview/preview.ts
[screenshot]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/preview/screenshot.js
[canvas]: https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/preview/canvas.js
