# Decisions and deviations

Each entry: the decision, the reason, and whether it deviates from the original requirements.
New entries are appended (D-<module>-<topic>); existing ones are never rewritten silently.

## Toolchain

**D-SDK — MCP SDK v2 split packages, not `@modelcontextprotocol/sdk`.** *Deviation from the original
requirements (they named `@modelcontextprotocol/sdk` 1.32.x), in line with their intent.* `sdk@1.32.2` (latest v1)
only supports protocol revisions up to 2025-11-25. The stable v2 line (`@modelcontextprotocol/server`
/ `client` / `core` 2.4.0) implements 2026-07-28 (stateless requests, `server/discover`) and falls
back to 2025-era serving by default (`serveStdio`/`createMcpHandler`, `legacy: 'serve'`), which is
exactly "support both". Headless and plugin depend on `@modelcontextprotocol/server`; tests use
`@modelcontextprotocol/client`; the plugin may add `@modelcontextprotocol/node`. Note: the exported
`LATEST_PROTOCOL_VERSION` is still "2025-11-25" (legacy path); the modern revision list is internal
(`SUPPORTED_MODERN_PROTOCOL_VERSIONS = ["2026-07-28"]`).

**D-ZOD — zod 4.6.7.** The v2 server requires `zod ^4.2.0` (imports `zod/v4`, converts with
`~standard.jsonSchema`). All schemas use the zod 4 API (`import * as z from 'zod'`).

**D-TS — TypeScript 7.0.2, vitest 5.1.2, esbuild 0.28.2** (latest at install time). `tsc -b` with
project references; vitest runs sources through aliases (no build needed for tests).

**D-ELECTRON — install with `ELECTRON_SKIP_BINARY_DOWNLOAD=1`.** `blockbench-types` depends on
`electron`; only its type declarations are needed, not the ~100 MB binary.

**D-NO-NATIVE — pngjs for PNG.** Pure JS, but it relies on Node's `zlib`/`stream`. Core exposes a
swappable `PngCodec` (`setPngCodec`) so the plugin can use a canvas codec or provide the built-ins
(see D-PLUGIN-NATIVE). No native modules anywhere.

## bbmodel format

**D-LAYOUT — canonical in-memory layout = Blockbench 5.x layout.** Top-level `groups` array +
outliner of uuid strings and `{uuid, isOpen, children}` nodes (format "5.0"). Legacy files (inline
group data in the outliner, no `groups`) are lifted on parse: group data moves to `groups` (with
`children: []` like Blockbench writes), the outliner node keeps `uuid, isOpen, children`, and
`groups` is inserted right before `outliner`. Both layouts are read; only the current one is written.

**D-FORMAT-VERSION — `meta.format_version` is never rewritten.** A 4.x file keeps its version when
saved in the 5.0 layout: Blockbench 5 reads `groups` for any version, and keeping the old version
makes it still apply its < 5.0 animation conversions (we do not convert keyframes). New models
(templates) are written as "5.0".

**D-LOSSLESS — scope of "lossless".** Every unknown key at every level is preserved in place and
order; `serialize(parse(text))` is byte-identical for files written by Blockbench 5 with tab
indentation (tested on the fixtures), and `parse(serialize(x))` is stable. Intentional repairs, all
reported in `parseWarnings`: missing uuids generated; dangling outliner refs dropped; nodes missing
from the outliner appended at root (Blockbench's own behaviour); missing `elements/textures/
resolution/outliner` filled with defaults; `-0`/non-finite numbers serialize as `0`.
Compressed (`<lz>`) projects are rejected (UNSUPPORTED) — rare, and decompressing needs LZUTF8.

**D-FACE-TEXTURE — face `texture` stays a texture INDEX in memory**, as in the file
(`Texture.all.indexOf`), `null` = explicitly none, absent = unassigned. `ModelDoc.addTexture` /
`removeTexture` remap indices in every face. Engines use `doc.faceTextureUuid(face)` to read it.

**D-LIMITS — parse caps:** 64 MiB text, JSON depth 256, 50 000 nodes, 256 textures; images ≤ 4096 px
per side (checked from the PNG header before inflating). The node store may apply stricter caps.

## ModelDoc

**D-IDS — short ids.** Hyphen-less lowercase uuid prefix, 8 chars, lengthened until unique among
ALL nodes and textures (one namespace, so an id never means both). Ids are stable while the uuid
exists; adding a node whose uuid shares the 8-char prefix lengthens both (≈ n²/2³³ chance).
`#id` forces id lookup; full uuids and unique uuid prefixes ≥ 8 chars also resolve.

**D-PATHS — name paths.** Names joined by `/` from the root (the top-level nodes; candidates for a
path given below them: D-FIX-PATH-CANDIDATES). Duplicate sibling names: every member
of the set gets a 1-based index among same-named siblings in outliner order (`body/cube[1]`,
`body/cube[2]`); the bare name is AMBIGUOUS (error lists the indexed paths). `/` and `\` inside names
are escaped as `\/` and `\\`. A single segment without `/` matches an id first, then a node with that
exact name ANYWHERE if unique (agents can say `"head"`); a leading `/` anchors it at the root.
Glob filter (`matchPath`): `*`, `?` within a segment, `**` across segments; a segment pattern matches
the canonical segment or the plain name. Labels (`$x`) are resolved through a map the op engine passes.

**D-REVISION — revision token** = 48-bit non-cryptographic hash (two 32-bit lanes) of the canonical
compact JSON, 12 hex chars. Independent of whitespace/indentation, equal across processes and
machines; cached until a mutation. Collisions are negligible for optimistic concurrency.

**D-COORDS — transforms.** Euler order ZYX (Blockbench `Format.euler_order` default; matrix
Rz·Ry·Rx) in degrees around `origin`, for groups and elements; cube coordinates are absolute;
meshes are `origin + R·vertex`. Group rotations are applied in every format (Java groups normally
have none; validate flags them). Bounds include inflate and stretch, include hidden elements,
exclude non-geometry elements (locators, null objects). `reparent` does not compensate coordinates
(Blockbench behaviour). If a format turns out to use 'XYZ' order, it is recorded here.

**D-PRIMITIVE-DEFAULTS — doc primitives are format-agnostic:** new group origin [0,0,0], cube
origin = box center, six faces with UV [0,0,0,0] and no texture, `box_uv` = project setting. The op
engine applies format-aware defaults (Java group pivot [8,8,8], auto UV) as stated in the op schemas.

**D-CLONE — deep copies use a JSON round trip** (model data is plain JSON by invariant): ~15 ms vs
~40 ms for `structuredClone` on the 2000-element model.

## Tool contract

**D-TARGET — model addressing.** All model tools take optional `file` and `project`. Headless:
`file` (relative to `--root`) is required at runtime (INVALID_ARGUMENT with a hint naming model_list
when missing); `project` ignored. Desktop: `project` (id from model_list) > `file` (open project
saved at that path) > active project. One schema serves both modes, as the requirements ask.

**D-MODES — the tool list is identical in both modes.** `registerTools` registers all ten tools (eleven since `animation_edit`, D-ANIM-TOOL) in
the fixed order; actions that make no sense in a mode answer `WRONG_MODE` with a hint naming the
alternative (e.g. headless `app_control select`).

**D-PHASE2 — phase-2 items are absent from the schemas**, not stubbed: `model_script`, texture ops
`noise`/`dither`/`paint_face`, glTF/GLB/OBJ export, and `model_history` `diff` (phase 1 = `list`,
`revert`). An agent never sees an option that cannot work.

**D-JAVA-ROTATION — `model_validate.java_version`** (default "latest"; since integration optional, defaulting to the project's java_block_version: D-INT-JAVA-VERSION) was added because Java's
element rotation rules changed in 25w46a/1.21.11 (multi-axis, any angle). The requirements ask for "the
rules for the target game version"; Blockbench stores `java_block_version` in java_block projects,
which validate may use as the default.

**D-JAVA-ITEM — `java_item` template** uses Blockbench's single `java_block` format ("Java
Block/Item") with a flat 16x16x1 cube; there is no separate item format id.

**D-VIEWS — view names are camera positions; models face north (-Z)** like Blockbench's default
camera: `front` sees north faces, `right` sees east (+X), `iso` = front-right-top, `iso_back` =
back-left-top.

**D-RENDER-DEFAULTS — 512 px per view, sheet long edge 1024 (cap 1568), thumb 256,** background
`solid #3c3f45` (the requirements give no default; a solid mid-dark gray reads best for both light and dark
textures; `checker`/`transparent` remain options). From the vision docs: 1568 px long edge is the
standard-tier limit; 1024x1024 is never resampled.

**D-SCHEMA-DEFS — shared schemas carry zod ids** (`.meta({id})`: NodeRef, Vec3, Rotation, UV,
FaceSpec, TreeNode, Color...), so JSON Schemas use `$defs` + `$ref`. model_edit's input schema
shrank from ~40 KB to ~17 KB (it loads upfront). Consequence: `@bbmcp/core` must be loaded once per
process (zod's global registry rejects duplicate ids).

**D-ERRORS — `BbmcpError {code, message, hint?, opIndex?, candidates?}`** with a fixed code list
(contract/errors.ts). `toolErrorResult` returns `isError: true`, a one-glance text
(`CODE (op N): message / Hint / Candidates`) and the same data in `structuredContent.error`
(error results are not validated against the output schema; verified with the SDK). Stubs throw
`BbmcpError('NOT_IMPLEMENTED')` (an `Error` subclass) instead of a bare `Error('not implemented')`
so servers report them cleanly.

**D-LABELS — symbolic refs.** `as` matches `^[A-Za-z_][A-Za-z0-9_]*$`; derived labels: add_tree
mirror `$x` (original), `$x_l`, `$x_r`; duplicate `$x` = first copy, `$x_1..$x_N`; texture ramps
`$ramp.N` as colors. Results map labels to short ids.

**D-RESULT-SIZE — `anthropic/maxResultSizeChars: 200000`** on model_inspect and model_convert
(Claude Code default threshold 50 000, ceiling 500 000); inspect still paginates (default 300 nodes).

**D-ANNOTATIONS —** read-only: model_list, model_inspect, model_render, model_validate.
model_edit, texture_edit, model_history (revert): destructive. model_convert: destructive
(overwrite) and idempotent. app_control: not destructive. model_create: destructive since integration (D-INT-CREATE-DESTRUCTIVE). `openWorldHint: false`
everywhere.

**D-INSTRUCTIONS —** one `serverInstructions(mode)` (< 4000 chars, tested): what the server does,
the 5-step loop, then the rules (units, absolute coordinates, Java/Bedrock limits, axes, revisions).

## Desktop

**D-DESKTOP-ADAPTER — plan (superseded: confirmed with live patching and no codec fallback, see "plugin" below).** Compile the live project to
bbmodel JSON (`Codecs.project.compile({raw: true})`), run the same core op engine on a `ModelDoc`,
compute `diffDocs(before, after)`, then apply the structural diff to live Blockbench objects inside
one `Undo.initEdit`/`Undo.finishEdit` (one Ctrl+Z per batch). Reason: one op engine, one behaviour,
headless-testable. Fallback if patching live objects is impractical: rebuild via the project codec
inside the undo edit. The outcome is recorded here.

**D-PLUGIN-NATIVE — resolved (see "plugin" below: `net` via requireNativeModule + own HTTP/1.1 layer; pngjs with shims).** Original note: The placeholder bundle (`build.mjs`) marks Node built-ins external.
The plugin had to choose between `requireNativeModule` shims (permission prompts) and a
canvas `PngCodec` + Blockbench's own HTTP access, and record it.

## Integration (2026-12-07)

Changes made while integrating the six modules. Contract changes are listed first; each says why.

**D-INT-EDIT-LINTS — `model_edit` output gained `lints`** (`'ran' | 'disabled' | 'unavailable' |
'failed'`, optional). Contract addition needed by ops/ and flagged in review:
without it an agent cannot tell "no warnings" from "lints skipped". `buildEditOutput` copies
`ApplyOpsResult.lints`; both servers return it.

**D-INT-JAVA-VERSION — `java_version` is optional (no `"latest"` default)** in `model_validate`,
and added (optional) to `model_convert` for Java export. Supersedes the default of D-JAVA-ROTATION:
with `.default('latest')` the project's `java_block_version` was never used. Omitted = the model's
`java_block_version`, else latest (1.21.11). `java_item` export calls `exportJava({kind: 'item'})`
(writes `gui_light`, never `ambientocclusion`), `java_block` uses `kind: 'block'`.

**D-INT-ROTATION-TEXT — Java rotation wording.** `contract/model-ops.ts` (`rotation` field),
`contract/instructions.ts` and the reference resource now say: before 1.21.6 one axis, -45..45 in
22.5 steps; 1.21.6-1.21.10 one axis, any angle in -45..45; 1.21.11+ any axes, any angle. The
1.21.6 step (snapshot 25w16a) was re-checked on the Minecraft Wiki page
"Java Edition 25w16a" ("Block model rotations are no longer limited to multiplies of 22.5" ... "any
angle from -45 to +45"); the 25w46a change is in SOURCES.md.

**D-INT-CREATE-DESTRUCTIVE — `model_create` is `destructiveHint: true`.** With `overwrite: true` it
replaces an existing file (headless snapshots the old file to history first). Supersedes the
model_create part of D-ANNOTATIONS.

**D-INT-CONVERT-OUTPUT — written files come back as `resource_link`s.** Headless and desktop
`model_convert` exports return one `resource_link` per written file (`file://` URI of the real path,
name, mime type) plus the text summary; `format: "png"` also returns a small inline preview (long
edge <= 256 px, nearest) so the agent sees what was written without a second call. Default outputs
next to the model: `<name>.json` (Java), `<name>.geo.json` (Bedrock) with texture PNGs beside them,
`<name>_render.png` (render; `_render` avoids colliding with a texture PNG named after the model).
Every target is checked first (FILE_EXISTS before anything is written unless `overwrite`). Inline
JSON is refused above 150 000 characters (LIMIT_EXCEEDED, hint: write files). A Java export `out`
must end in `.json`.

**D-INT-HEADLESS-CLI — flags:** `--root` (required, realpath), `--read-only`, `--render-default
none|thumb|sheet` (default thumb), `--history-limit <n>` (default 20, 0 = off), `--max-file-mb <n>`
(default 32; the node layer's error hints were renamed from `--max-file-bytes`), `--blockbench
<path>` (also `$BLOCKBENCH_PATH`), `--allow-scripts` refused with a phase-2 message, `--help`,
`--version`. Exit codes: 2 usage, 1 bad root. Node's `enableCompileCache` was measured and rejected
(slower here: 595-656 ms vs 507-516 ms for `--version`).

**D-INT-HEADLESS-TOOLS.**
- Every tool needs `file` (INVALID_ARGUMENT with the hint "Pass "file": a .bbmodel path relative to
  the root (see model_list)."). `model_create` appends `.bbmodel` when missing.
- `model_list` reads name and format from the first 8 KiB of each file (no full parse).
- `model_edit` / `texture_edit` save with `ifRevision` = the revision just loaded (a concurrent
  change on disk between load and save gives REVISION_MISMATCH) and a one-line history summary.
- `model_render compare: "previous"` uses the newest history snapshot whose revision differs from
  the current one; this needed `ModelStore.snapshot(file, revision)` (new, read-only).
- `model_convert import`: Java texture PNGs are looked up inside the root next to the JSON
  (`<leaf>.png`, `<link path>.png`) and in the resource-pack layout
  (`assets/<ns>/models/...` -> `assets/<ns>/textures/<link>.png`); Bedrock: `<name>.png` next to the
  `.geo.json`. The new `.bbmodel` is written next to the source unless `out` is given.
- `app_control`: `open_in_desktop` (headless) and `project_info` (headless: name, format,
  resolution, counts, size, mtime); `select` / `frame` / `save` / `save_as` answer WRONG_MODE with
  the alternative.
- `texture_edit import_png` reads through `PathGuard.resolveReadSync` with the size cap.

**D-INT-OPEN-IN-DESKTOP — launching Blockbench.** Only files inside the root (PathGuard read) with
a `.bbmodel`/`.json` extension; the executable comes from `--blockbench`, `$BLOCKBENCH_PATH`, or the
standard install paths (Windows `%LOCALAPPDATA%\Programs\Blockbench\Blockbench.exe`, then Program
Files; macOS `/Applications` and `~/Applications` app bundles; Linux `blockbench` on PATH, snap,
`/opt/Blockbench`); spawned directly with `shell: false`, `detached`, `stdio: 'ignore'`, the absolute
file path as the only argument. Not found = NOT_FOUND naming the paths tried. Tests inject the
environment and the spawner; no test starts a real app. On the integration machine the Blockbench
install folder exists but is empty, so a real launch was not verified.

**D-INT-RESOURCES — URIs.** `bbmodel://{+path}` (outline, text/plain; listed for up to 200 models)
and `bbmodel://{+path}/textures/{name}` (PNG blob). `{+path}` (RFC 6570 reserved expansion) is used
instead of the originally specified `{path}` so the path keeps its `/`; the textures template is registered first
because the SDK matches templates in registration order. Text resources: `bbmcp://reference/
java-block`, `bbmcp://reference/bedrock-entity` (rule lists generated from `RULES`, so they never
drift from model_validate) and `bbmcp://guide/style`. Prompts: `new-model` (subject, format),
`review` (file), `texture-pass` (file, style).

**D-INT-PROTOCOL — negotiated versions (recorded by tests).** Headless over real stdio and the
plugin over real HTTP: a client with `versionNegotiation: {mode: 'auto'}` gets **2026-07-28**
(modern era); a default (`legacy`) client gets **2025-11-25**. Note: the SDK client's stock
`StdioClientTransport` runs the 2026-07-28 probe on a separate short-lived process, so a modern
stdio connect spawns the server twice (~950 ms here vs ~500 ms in place).

**D-INT-TEXTURE-FIXES (review findings).** `applyTextureOps` re-parses each op with the contract's
`TextureOp` (zod defaults for raw callers; `INVALID_OP`, or `LIMIT_EXCEEDED` for too-large values,
with `opIndex`). `import_png` is capped at `LIMITS.maxTextureSide` (1024) like create/resize
(supersedes the texture README's 4096). A `ramp` on a transparent base is INVALID_OP (it produced a
black ramp). `renderUvOverlay` now keeps the long edge within `size` (textures larger than `size`
are downscaled, nearest); `texturePreview` itself is unchanged (1:1 for large textures).

**D-INT-NODE — store notes.** `ModelStore.save` documents that the saved doc becomes shared with the
cache (callers must not mutate it after saving; the op engines always clone). README corrected: the
depth cap runs after `JSON.parse` (bounded by the byte cap checked before reading; V8's JSON.parse is
not recursive). Added `snapshot(file, revision)`.

**D-INT-PLUGIN-FOLDING — outliner folding no longer changes the desktop revision.** The compiled
document normalizes group/outliner `isOpen` to false; the patcher restores each group's live
`isOpen` before `Outliner.loadJSON` (which sets `isOpen = !!item.isOpen`, Blockbench
`js/outliner/outliner.js`), so edits never collapse the outliner. Resolves the plugin's
`isOpen` request without a foundation change.

**D-INT-UVSIZE — rejected for now: no format-aware `doc.uvSize` foundation helper.** The renderer
applies Blockbench's per-format UV-size rule itself (D-RENDER-UVSIZE); texture overlays and
validate use `TextureInfo.uvWidth`. They agree for every fixture and every Blockbench-written
Java/Bedrock file; they only differ for a stale `uv_width` in a non-per-texture format. Changing the
frozen `doc/` for that edge case was not worth the risk at integration time; follow-up item.

**D-INT-TESTS — test layout and commands.**
- `npm test` = `tsc -b` (builds every dist, so the stdio tests spawn a current CLI) + `vitest run`
  (all unit/integration tests, perf files excluded) + `vitest run --config vitest.perf.config.ts`
  (every `perf*.test.ts`, one file at a time). Timing budgets failed only when perf files ran in
  parallel with 30 other workers; the inspect and lint budgets were moved from `inspect.test.ts` /
  `validate.test.ts` into `inspect/perf.test.ts` / `validate/perf.test.ts`.
- `packages/plugin/test` is now a composite project referenced by the root `tsconfig.json`, so
  `npm run typecheck` covers the plugin tests (it was standalone with `paths`).
- Golden files live in `packages/core/test/render/golden/` and `packages/core/test/fixtures/convert/`
  (per module), not `test/golden/<module>/`. `test/render/__out__/` is review output
  (gitignored).
- `npm run eval` runs `packages/headless/eval/round-trip.mjs` against the built CLI and writes the
  review renders to `examples/renders/`.

**D-INT-RESULT-SIZE — inspect default page vs the 2k-token target.** The default outline page (300
lines) of the 2000-element model is 13 915 characters (about 3.5k tokens): above the "about
2k tokens by default", far below the 25k cap. Kept: a smaller page costs agents extra turns on
medium models, which the requirements rank higher; `limit` and `path` reduce it.

## Module decisions (merged from the module READMEs)

The module READMEs stay the detailed reference; their decision sections are copied here verbatim (headings demoted). Where an integration entry (D-INT-*, above) changed a module decision, the integration entry wins.

### ops/ and inspect/
#### Design decisions (D-OPS-*)

**D-OPS-VALIDATE-OPS — every op is re-parsed with the contract's `ModelOp` inside `applyOps`.**
Servers already validate, but the desktop adapter and tests pass raw objects; parsing applies zod
defaults (`count`, `padding`, `grow_texture`, `face`, `axis`, `rename`) and turns schema failures
into `INVALID_OP` with `opIndex`. Unknown op names get nearest-name candidates. Unknown extra keys
were stripped silently (zod default), not rejected; since D-STRICT-KEYS they are rejected.

**D-OPS-ERRORS — error shape.** Every failure in op *i* is a `BbmcpError` with `opIndex: i` and a
message prefixed with the op name (`update: No node "bdy" under "lantern".`). `NOT_FOUND`/`AMBIGUOUS`
keep the nearest-name `candidates` computed by `ModelDoc.resolve` (edit distance). Doc primitives
throw `INVALID_ARGUMENT`; inside a batch it is re-coded `INVALID_OP`. Other exceptions become
`INTERNAL`. `REVISION_MISMATCH` is checked before cloning and has no `opIndex`. A cap of 50 000 nodes
(the parse cap) gives `LIMIT_EXCEEDED`.

**D-OPS-LINTS — validate integration.** `lintNodes(work, touched)` runs once after the batch on the
nodes created or modified that still exist. `ApplyOpsResult.lints` reports `ran` / `disabled`
(`validate:false`) / `unavailable` (lintNodes threw `NOT_IMPLEMENTED`: lints skipped, no warning) /
`failed` (any other throw: an `info` issue `lint.unavailable` is returned; lints never fail a batch).
`options.lint` injects another function (tests use it).

**D-OPS-REFS — fast addressing.** Structural ModelDoc mutations invalidate its derived indexes;
`resolve()`, `node()`, `descendants()` rebuild them (~8 ms on 2000 nodes). The engine keeps its own
uuid → data/kind map, walks subtrees through `ModelDoc.children()`, resolves `$labels`, short ids and
uuids without a rebuild (ids from the input doc: model ops never change ids of existing nodes), and
resolves textures against the input doc (model ops never add/remove/rename textures). Name paths
still go through `ModelDoc.resolve` (one rebuild after each structural change). Change lines are
rendered after the batch so short ids of created nodes cost one index build in total.

**D-OPS-REMOVED — `removed`** lists the roots of deleted subtrees that existed before the batch,
with their path at deletion time. Nodes created and deleted in the same batch appear nowhere
(not in `created`, `labels` or `removed`).

**D-OPS-DRYRUN — dry run.** `buildEditOutput(r, {dryRun: true})` reports `revision` =
`previous_revision` (nothing was saved; an `if_revision` after a dry run must use that value).

**D-OPS-CUBE-UV — UVs of new cubes.** Faces with a texture and no explicit `uv` are packed on that
texture (per-face: one island per face at 1 texel per model px by default; box UV cubes: the box
footprint, unless `uv_offset` is given). Faces without a texture get a size-correct UV at `[0,0]`
(`[0,0,w,h]`, 1 UV px per model px) so that a later assign_texture / auto_uv has the right
proportions. Explicit face UVs on a box UV cube are refused (`INVALID_OP`, hint: uv_offset or
`box_uv:false`).

**D-OPS-BOXUV — box UV layout copied from Blockbench** (`js/outliner/types/cube.js`,
`updateUV` with `box_uv`): size floored per axis (Blockbench does unless the format sets
`box_uv_float_size`); faces east `(0,d)`, west `(d+w,d)`, up `(d+w,d)` size `(-w,-d)`, down
`(d+2w,0)` size `(-w,d)`, south `(2d+w,d)`, north `(d,d)`; `mirror_uv` flips every face and swaps
east/west. Footprint `2(d+w) x (d+h)`. Box UV faces whose texture is `null` are skipped, as in
Blockbench. Resizing a box UV cube (update set/grow) re-lays its faces.

**D-OPS-AUTOUV — auto_uv.** Mode default: box for box-UV cubes, per_face otherwise; the mode is
written to the cube's `box_uv`. Meshes always get planar per-face UVs (projection on the dominant
normal axis). Texture: `texture` is assigned to every face; otherwise faces without a texture get
the element's first face texture, else the first project texture; faces whose texture is `null`
(explicitly hidden) are skipped. Density (texels per model px, default `texture width / uv width`)
applies to per-face and mesh islands; **box mode ignores density** (box UV is 1 UV px per model px
by definition). Islands are rounded to whole texels (min 1 when the face has area) and placed on
the texel grid by a shelf packer (tallest first) that skips texels already used on the same
texture by faces outside the target; `padding` separates the packed islands (not the existing
UVs). When the islands do not fit and `grow_texture` (default true), the texture doubles on both
sides (power-of-two steps, kept square-proportional because Java reads a taller-than-wide texture as
an animation strip) up to `LIMITS.maxTextureSide` (1024):
- per-texture UV formats (`free`): the texture canvas grows (pixels stay top-left) with its
  `uv_width/uv_height`, so every existing UV samples the same pixels;
- shared-resolution formats (Java, Bedrock...): the project `resolution` doubles too, the grown
  texture is canvas-grown and every OTHER texture is upscaled (nearest) so its UVs keep mapping.
  Wrong, superseded by D-FIX-GROW-SHARED: upscaling made every face of the other textures show a
  1/f part of them.
A texture whose pixels are not embedded (external file) cannot grow: `INVALID_OP` with a hint. The
same packing (with growth) is used when add_cube / add_mesh auto-map textured faces.

**D-OPS-UVCACHE — occupancy cache.** Packing needs the texels used by every other face on the
texture; rebuilding that per add_cube cost ~5 ms on the 2000-element model. A per-batch grid per
texture is reused while a "UV generation" counter is unchanged; creations extend it; delete,
set_uv, assign_texture, auto_uv, box UV resizes, explicit UVs and texture growth invalidate it.
Copies (duplicate/mirror) reuse rectangles already marked and do not invalidate it.

**D-OPS-MIRROR — reflection.** Across the plane `axis = p`: positions reflected (`2p - x`),
rotations keep the mirror-axis component and negate the two others (S·R·S for Euler ZYX), mesh
vertices reflected with face windings reversed (outward normals), cube faces of the mirror axis
swapped (east↔west for x, north↔south for z, up↔down for y), `cullface` swapped likewise, and
face UVs flipped so the texture reads mirrored: u flips on every face for x; for z, u flips on the
four sides and v on up/down; for y, v flips everywhere. Box UV cubes mirrored on x toggle
`mirror_uv` and keep `uv_offset` (Minecraft's mirrored limbs); on y/z box UV cannot express the
mirror and is left unchanged. Default plane: 8 in `java_block` (non-centered grid), else 0
(`options.mirrorPlane` overrides).

**D-OPS-ADDTREE-MIRROR — add_tree mirror.** Each node is classified from its spec: a cube is on a
side when its from/to range lies on one side of the plane (touching allowed), a group when all its
children and its pivot (when off the plane) are on the same side. Rotations are ignored for this
classification. A one-sided subtree is created once, then mirrored as a whole right after it (UVs
shared and flipped, like the `mirror` op). Names: every node of the original half without a side
marker gets the root's marker (`_l` by default; a root named `arm_r` makes its children `hand_r`),
the copy swaps markers (`arm_r` → `arm_l`, `hand_r` → `hand_l`). Straddling nodes are created once
and their children are classified one by one. Labels: `$x` = original, `$x_l` / `$x_r` = the node
whose name carries that side. The `mirror` op renames every node of the copy the same way
(`rename: false` keeps names) and labels `$as` = first copy (`$as_1..N` when several targets).

**D-OPS-DUPLICATE — duplicate.** Copies are inserted right after the original when they stay in
the same parent (else appended). Copy *i* is rotated by `rotate_step·i` around `pivot` (default:
the target's pivot): its root's origin moves to `pivot + R(origin - pivot)`, its rotation becomes
`R ∘ rotation` (single-axis rotations about the same axis simply add, e.g. 225 rather than -135;
otherwise composed through the matrix, rounded 1e-4), and its geometry and descendants shift with
the origin so the subtree turns rigidly; then it is translated by `offset·i`. Only the root is
renamed (`name` template with `{i}`, default `<name>_<i>`).

**D-OPS-UPDATE — update.** `set` then `move`, `grow`, `rotate_by`. Allowed `set` fields per kind:
groups name/origin/rotation/color/visibility/export/mirror_uv/shade; meshes and other element
types name/origin/rotation/color/visibility/export; cubes everything. `set.from` alone keeps `to`
(it resizes; use `move` to translate); `set.size` keeps `from`; `to`+`size` together is refused;
`to < from` is refused. `move` on a group moves its subtree; `grow` only on cubes; an all-zero cube
rotation is dropped (Blockbench writes it only when non-zero).

**D-OPS-PIVOT — set_pivot.** Named pivots (`center`, `bottom_center`, `top_center`) are points of
the node's own unrotated geometry: the cube box, the mesh vertices, or a group's content expressed
in the group frame. When the node is rotated, its geometry (cube box, group descendants, mesh
vertices) is shifted by `(I - R⁻¹)·Δ` so nothing moves in world space. Coordinates are rounded to
1e-4 (world positions then match within ~1e-4).

**D-OPS-UVOPS — set_uv / assign_texture.** Group targets expand to the elements below them.
`set_uv`: per-face `uv`/`rotation` only on per-face cubes, `uv_offset`/`mirror_uv` only on box UV
cubes (else `INVALID_OP` naming the alternative); meshes targeted directly are refused.
`assign_texture`: meshes are covered only with `faces: "all"` (face names do not apply to them;
the change line counts skipped elements).

**D-OPS-DIFF — DocDiff replay protocol.** Replay in the order removed, added, moved, updated,
textures, project:
- `removed`: roots of subtrees absent from `after` (removing a node removes its subtree).
- `added` (pre-order of `after`): new nodes, plus nodes present in both whose `before` ancestor is
  removed (they die with it and are re-created with the same uuid and their final data).
- `moved`: for every parent whose final children are not exactly "surviving children in the same
  order + appended additions", ALL its final children as `(uuid, parent, index)`; replaying each as
  "move under parent at index" in array order yields the exact order. A parent that only gained
  children at the end, or only lost children, needs no entry.
- `updated`: changed top-level keys of nodes in both (deep comparison, `undefined` = deleted key).
- textures by uuid (order assumed stable: model ops never reorder textures); `project`: changed
  top-level keys other than elements/groups/outliner/textures (e.g. `resolution` after growth).
The tests replay diffs on a simulated live tree and compare with `after`.

#### inspect/ decisions (D-INSPECT-*)

- Outline line formats exactly as in the JSDoc; additions: meshes also print `r…` when rotated and
  a `t…` token, other element types print `name #id <type> @origin [r…]`. Texture names drop
  `.png` (texture refs accept both). Indentation is relative to the shallowest listed node, so a
  filtered page starts at column 0.
- `detail: "full"` data omits `uuid` (agents use short ids) and the meaningless `children: []` of
  5.0 group records; `fields` keeps `name` always. Data is a deep copy.
- Cursor = base64 of `{r: revision, o: offset, p: path}`; a cursor from another revision or
  another `path` filter → `INVALID_ARGUMENT` with "restart without cursor". `path: "**"` = all.
- `InspectRequest` keeps the contract's parsed type (`detail`, `limit` required); the function
  still defaults them (`outline`, 300) for robustness.

### render/
#### Decisions and deviations
- **D-RENDER-ALPHA — alpha test at 128/255 (1/2).** Blockbench discards texels with
  `alpha < 0.01` (`texture.frag.glsl`) and alpha-blends the rest (`transparent: true`). Without
  depth sorting, blending is order-dependent, so (as the task specifies) texels below 1/2 are
  discarded and the rest drawn opaque. The render stub's "~0.05" note is superseded.
- **D-RENDER-SHADE — cube `shade: false` disables the light (factor 1).** Blockbench's viewport
  ignores the per-cube flag (shading is a global setting) but Minecraft renders such elements
  unshaded; the task asks for no shading there.
- **D-RENDER-NGON — n-gons (> 4 vertices) are fan-triangulated.** Blockbench only draws tris and
  quads; drawing n-gons keeps imported/edited meshes visible.
- **D-RENDER-UVSIZE — UV space per Blockbench format rules** (above), not always
  `TextureInfo.uvWidth/uvHeight` (which falls back to `uv_width` whenever present). Identical for
  every file where `uv_width` equals the resolution (all fixtures and Blockbench-written Java/Bedrock
  files); differs only for stale `uv_width` values in non-per-texture formats, where Blockbench uses
  the resolution.
- **D-RENDER-REFS — `highlight` / `only` NodeRefs are resolved with `doc.resolve`** when the caller
  did not pass `highlightUuids` / `onlyUuids` (those still win), so a direct call never silently
  ignores them.
- **D-RENDER-SINGLE — `layout: "single"` with more than one tile is INVALID_ARGUMENT** (views > 1,
  uv, reference or compare).
- **composeSheet signature widened (compatible):** tiles may contain `null` (empty cell) and
  `opts.columns` fixes the column count (used by compare).
- **Golden directory:** `packages/core/test/render/golden/`, not
  `test/golden/render/` as the stub README said.
- Untextured faces: flat pastel marker color (no `missing.png` pattern).

### texture/ — D-TEXTURE
#### Behaviour and decisions
- **Atomicity.** Ops run on `doc.clone()`; pixels of every touched texture are decoded once into a working
  `Image` cache and re-embedded (PNG data URL via `textureSourcePatch`) only after the last op succeeds.
  Any throw discards the clone; the first failing op's error carries `opIndex`.
- **uv size.** `create` and `import_png` (new texture) set `uv_width/uv_height` to the *project resolution*.
  `resize` and `import_png replace` leave uv size untouched. `width/height` always equal the PNG size.
  Consequence: a 64x64 texture created in a 16x16 project covers UV space 16x16; set the project resolution
  first (model_edit) when the texture should map 1:1.
- **Texture ids.** New textures get the lowest unused numeric `id` >= texture count (Java `#0`, `#1` variables).
- **Names.** `.png` appended, `_2`, `_3` on collision.
- **Regions** (fill, outline, gradient, rect, line): clipped to the texture; a region/line/rect that lies
  entirely outside is `INVALID_OP` (almost certainly a coordinate mistake). `outline` reads the source pixels
  from a snapshot, so it does not grow recursively; outline pixels may fall just outside the region.
- **pixels.** Rows may differ in length (stub rule). `.` and space not in the palette leave the pixel
  unchanged; any other unknown character is `INVALID_OP` naming `rows[i], column j` and listing the palette keys.
  A palette key defined for `.`/space paints. Clipped pixels are counted in the change summary; if *all*
  pixels are outside the texture it is an error. Columns are counted in code points.
- **gradient.** Premultiplied-alpha interpolation (a transparent end does not darken the other color);
  `steps` quantizes to evenly spaced bands including both end colors; diagonal runs top-left → bottom-right.
- **ramp.** See `makeRamp`: OKLCH, base kept exactly at tone `floor((n-1)/2)` when the lightness window fits
  (else the window slides inside L 0.08..0.97); total spread `contrast * 0.7` L; hue rotates toward 265°
  (violet-blue, OKLCH) for shadows and 95° (yellow) for highlights by up to `hue_shift`; chroma -20 % at the ends;
  out-of-gamut tones lose chroma (not channel clipping). Neutral greys have no hue, so they are not tinted.
  The stub text says hue targets "~240°/~60°" (HSL-style); OKLCH hues were used instead.
- **import_png.** Bytes come only from `options.readPng`; absent → `WRONG_MODE`. Decoded size is capped by
  `MAX_IMAGE_SIDE` (4096), not by `maxTextureSide` (that cap applies to create/resize).
- **Preview.** Integer factor `max(1, floor(maxEdge / longEdge))` (textures bigger than `maxEdge` are returned
  1:1, never downscaled); 8 px grey checker below, source-over blend. `renderUvOverlay(doc, uuid, size)` is
  `texturePreview` with `maxEdge = size` and the overlay; the tile is not padded to a square.
- **UV overlay.** One 1 px outline per face using the texture, drawn *inside* the face rectangle
  (`[round(u1*s), round(u2*s)-1]`), color cycled per element. Box-UV cubes (`cube.box_uv ?? meta.box_uv`) use the
  unfolded layout from `uv_offset` and size (w,h,d floored like Blockbench's `size(axis, 'box_uv')`):
  up `(u+d, v, w, d)`, down `(u+d+w, v, w, d)`, east `(u, v+d, d, h)`, north `(u+d, v+d, w, h)`,
  west `(u+d+w, v+d, d, h)`, south `(u+2d+w, v+d, w, h)`; `mirror_uv` swaps east/west. The stored face uv is
  ignored in box-UV mode. Meshes: the polygon of each face. Labels use `drawText` from `../render`
  (dark shadow + element color), placed by `layoutUvLabels` after every outline is drawn:
  `element:face` inside the face when it fits (biggest faces first); an element left without one gets
  its name alone inside its biggest face with room, else next to its faces in empty space; the other
  faces get their face name, then the initial N/E/S/W/U/D. A label stays inside its face's outline box (1 px from
  the outline; for a mesh polygon, its bounding box) or, for a name placed next to the faces, clear
  of every outline, and labels keep 1 px apart (where UVs overlap, another face's outline can cross
  an inside label); a face too small for all of them keeps its outline only. `reserve` (in a sheet the overlay is
  drawn at its final cell size, `sheetCellSize`, with `captionBox('uv', cell)`) keeps the corner
  under the tile caption free of labels. (Until 0.2.0 every `element:face`
  went at the face's top-left corner, so narrow and stacked faces piled up into unreadable text.) If
  `drawText` throws `NOT_IMPLEMENTED`, labels are skipped for the whole overlay and the rectangles
  still draw.
- **Direct callers must pass zod-parsed ops** (defaults such as `x`/`y` of `pixels`, `filled`, `mode`,
  `tones` are applied by the tool schema, not here).

### validate/ — D-VALIDATE
#### Java rotation rules (looked up 2026-12-07)
| Java version | Rotation of an element |
|---|---|
| before 1.21.6 (before 25w16a) | one axis, angle in {-45, -22.5, 0, 22.5, 45} |
| 1.21.6 to 1.21.10 | one axis, any angle within -45..45 |
| 1.21.11 (25w46a) and later (also 26.x) | any axes (`x`,`y`,`z`, applied X then Y then Z), any angle; `axis`+`angle` still accepted and wins when both are present |

Element `from`/`to` stay within -16..32 on every axis in all versions. Item models follow the same
table (the wiki's older "-45..45" item note is covered by the first two rows). Group rotation does not
exist in Java models.

#### Decisions and deviations
- **Version source.** `javaVersion` omitted = the project's `java_block_version`, else `latest`
  (= 1.21.11 rules). The contract currently defaults `java_version` to `"latest"`, which makes the
  project key unreachable from the tool; see contract change request in the report. `lintNodes`
  always uses the project key.
- **`lintNodes`** runs `FAST_RULES` on the given nodes (groups expand to descendants) and returns
  error/warning only; z-fighting is checked against all neighbours through plane buckets (about 20 ms
  for 200 touched nodes on the 2000-element model).
- **Z-fighting** only compares axis-aligned cubes (no own or inherited rotation) with visible,
  same-facing faces on the same plane (1/1000 px) and positive overlap; opposite faces touching are
  fine. No suggested op (the right fix depends on the artist's intent).
- **Suggested ops** are produced only when unambiguous and are all valid `ModelOp`s (tested against
  the contract schema): clamp bounds (`update set from/to`), snap angle (`update set rotation`),
  `rename` for duplicates, `delete` for line/point cubes, `assign_texture` for unassigned faces,
  `set_uv` to shift an out-of-range UV rectangle that fits, `set_uv uv_offset` to re-derive box UV
  faces, `auto_uv per_face` for zero-area UVs, `set_pivot center`, `add_group`+`reparent` for Bedrock
  root elements, `mirror` for a missing `_l`/`_r` partner. None for z-fighting, texel density,
  floating, unused textures (not model ops). (Outdated: D-FIX-FIXES added ops for z-fighting and
  texel density and texture ops for unused textures; the z-fighting op is D-FIX-MINOR-ZFIGHT-FIX.)
- **Texel density** compares per-element medians against the model median (needs 3 measured
  elements) and gives no op: `auto_uv` repacks islands, so applying it to one element could overlap
  others. The message names the density to pass to `auto_uv`.
- **Bedrock box UV** is judged from `uv_offset` + cube size (that is all Bedrock stores); face-UV
  mismatches within 1 px are tolerated because Blockbench rounds box sizes.
- `bedrock.bone_name_unique` is case-insensitive (Blockbench keys bones by lower-case name);
  `lint.duplicate_name` skips bones in Bedrock models so the same defect is reported once.
- `lint.missing_symmetry` matches `l`/`r`/`left`/`right` tokens split on `_ - . space`, skips
  descendants of an already reported node, and tests mirror images across x or z by size and the
  other two center coordinates (tolerance 0.01 px). The suggested mirror plane is 8 for Java, 0 else.

### convert/ — D-CONVERT
#### Java (follows Blockbench `java_block.ts`)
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
  motion is not a rotation: group rotation is dropped (`group_rotation_dropped`).
- Dropped and reported: meshes (`mesh_dropped`), other element types (`element_dropped`), `stretch`;
  warned: cubes outside -16..32 (`element_out_of_bounds`), faces written as `#missing`
  (`face_without_texture`), unreadable textures (`texture_missing`).
- Import reads `axis/angle` and `x/y/z` (axis/angle wins), face `uv` (scaled from 0..16 to the project
  resolution, default UVs from the element position as vanilla does), texture aliases (`#other`),
  `particle`, `groups`, `display`, `parent` (kept, not resolved: `parent_not_resolved`),
  `texture_size`. Textures without bytes are created without pixels (`texture_missing`); undefined
  variables become empty textures (`texture_unresolved`). Generated item models (`layer0`) are not
  expanded into geometry (`generated_item_not_expanded`).

#### Bedrock (follows Blockbench `bedrock.js`)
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

#### Decisions and deviations
- Goldens live in `test/fixtures/convert/*.json` instead of `test/golden/convert`.
  Regenerate with `UPDATE_GOLDEN=1 npx vitest run packages/core/test/convert`, then review the diff.
- Texture folder: the exporter never invents `block/` or `item/`; a texture without folder is
  written as its bare name. A later version may default a folder from `kind`.
- Vanilla default face UVs on import (north `[16-x2,16-y2,16-x1,16-y1]`, ...) were written from
  knowledge of `BlockElement` and cross-checked only with the wiki sentence "generated from the
  element's position"; Blockbench uses the same idea (`autouv = 2`).
- `ExportedTexture.ref` is the JSON value (`block/lantern`, `textures/entity/creature`), not `#0`.

### node/ — D-NODE
#### Path guard: how it works
1. **Lexical screen** (before any fs access): empty, > 4096 chars, NUL; on Windows also UNC/device/
   extended prefixes (any leading double separator, so `\\?\`, `\\.\`, `\\server\share`, `//x`),
   drive-relative `C:x`, any `:` after the drive (alternate data streams), `<>"|?*` and control
   characters (this also blocks the `\??\` NT prefix), segments ending in dot or space (`...` too),
   reserved DOS names by stem (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`, the superscript
   `COM¹²³`/`LPT¹²³`, `CONIN$`, `CONOUT$`, with or without extension, case-insensitive).
2. **Canonicalization**: `path.resolve(root, p)`, then `realpath.native` of the target or of its nearest
   existing ancestor plus the missing tail. A link that exists but cannot be resolved (dangling
   symlink/junction) is refused instead of walked past, otherwise a write would create the link's
   outside target. realpath also expands 8.3 short names and fixes the case.
3. **Containment** on the canonical path, compared EXACTLY (review SEC-3: realpath already gives the
   on-disk case on both sides; folding case let a sibling "root" next to "Root" in a case-sensitive
   folder pass). Case variants of the root itself still work because realpath maps them to the real
   case. `.bbmcp` is refused as first segment (case-insensitively). All later I/O uses the canonical path, never the user string (so `link/../x`
   cannot be interpreted differently by the OS than by the check).
4. Writes: read-only mode first (WRITE_FORBIDDEN), then extension allowlist, then "nearest existing
   ancestor is a directory". Resolving never creates anything.
5. Outside-the-root paths always answer PATH_OUTSIDE_ROOT whether or not they exist (no probing).

Known limits (documented, not defended): TOCTOU between check and open (mitigated by atomic rename
writes and by reading through one handle), and hard links to outside files (the attacker would need
write access to the root already). Cross-process locking is not provided (`ifRevision` is the guard).

#### Model store: notes
- Cache keyed by canonical path, validated against `(mtimeMs, size)` on every load (one `stat`);
  bounded to 32 entries / 128 MiB of file bytes, oldest evicted. Doc objects are shared: clone first.
- Limits: the file size is checked from the open handle's `fstat` before reading (so `JSON.parse`
  never sees more than `maxFileBytes`); `parseLimits` (depth, nodes, textures) are checked in
  `ModelDoc.parse` AFTER `JSON.parse` (V8's JSON.parse is not recursive, so depth cannot overflow the
  stack; the byte cap bounds the parse cost); texture dimensions from the
  declared `width/height` AND from the embedded PNG IHDR (first 24 bytes decoded, no inflate).
  `save` applies the same checks so the store never writes what it would refuse to load.
- Saves of one file are serialized in-process (promise chain per path). `save` order: stat, `createOnly`,
  `ifRevision` (revision of the file ON DISK, not of the cache), snapshot of the current file, atomic
  write, cache update. A failed snapshot aborts the save.
- History: dir `.bbmcp/history/<sha1(rel)>/`, files `<UTC stamp>-<revision>.bbmodel`, plus `index.json`
  (`{version, summaries}`). The directory listing is the source of truth, so a lost or corrupt index
  only loses summaries. A snapshot with the same revision as the newest one is skipped. Count limit,
  then byte cap (strict, oldest first; a snapshot larger than the cap is dropped). Every component
  (`.bbmcp`, `history`, `<key>`) is lstat'd and must be a plain folder, created one at a time only
  after its parent passed, and the key folder's realpath must be exactly `<root>/.bbmcp/history/<key>`;
  a link anywhere there gives IO_ERROR before anything is created, written, pruned or read through it
  (review SEC-1: only `.bbmcp` itself was checked before). Snapshot reads refuse non-regular files.
  Snapshots and `index.json` are written atomically but without fsync (best-effort history; the
  model file itself is always fsynced). Revert snapshots the current file first and writes the snapshot's
  bytes verbatim; reverting to the current revision is a no-op.
- `list` does not follow symlinks/junctions (no escape, no cycles), skips dot folders and
  `node_modules`, caps the scan at 200 000 entries (LIMIT_EXCEEDED), starts at the literal prefix of the
  glob (validated through the guard), and matches case-insensitively where the guard does.
- `externalTextureReader`: tries `relative_path` (against the model folder) then `path`, each through
  `resolveReadSync`; only `.png`, regular files, within `maxFileBytes`; everything else is `undefined`.

#### Deviations from the stub contract (additive)
- `PathGuard` gained `caseInsensitive: boolean` (list globbing and history verification need it) and
  `resolveReadSync(path)` (the texture reader is synchronous). A test double of `PathGuard` must provide them.
- `ModelStoreOptions.maxTextureSize` (default 4096, same as D-LIMITS) enforces "texture dimensions".
- `writeFile` refuses to replace an existing file unless `overwrite: true` (default false), and snapshots a
  replaced `.bbmodel`.
- `history()` needs the model file to exist (it resolves like a read); `revert()` works on a deleted
  model (it resolves like a write) and returns `revertedFrom: "none"`. An unparsable current file gives
  `revertedFrom: "unreadable"`.
- `historyLimit: 0` disables snapshots.

### plugin — D-PLUGIN
#### Decisions and deviations (for docs/DECISIONS.md)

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
  camera, selection, mode, view mode and settings are not changed. `new Preview()` opens a
  "Blockbench GPU Information" window when it cannot create a WebGL context, so a failed creation
  is not retried: every later call uses the software renderer ("the WebGL preview could not be
  created ...; reload the plugin to retry"). After unload (`dispose`), no preview is created, even
  by a render that was still waiting for textures.
- **Capture session** (synchronous, so Blockbench's render loop cannot run in between): inside
  `Canvas.withoutGizmos` (which hides gizmos, grids, selected outlines, vertex points, locators
  and the hover/selection highlight, and restores them afterwards), the plugin also hides every
  top-level scene object except `model_3d` and the lights, every line/points/sprite object inside
  `model_3d`, the preview-scene `background` and `fog`, and per capture the elements outside
  `only`. Everything is restored in `finally`, and errors are rethrown, because
  `withoutGizmos` itself swallows them. **Billboards** (Blockbench 5 elements that face
  `Preview.selected.camera`): before each capture, `Preview.selected` is set to the offscreen
  preview and Blockbench's own `Billboard.preview_controller.updateFacingCamera` runs for every
  visible billboard, then `Preview.selected` is restored; the billboards' quaternions are restored
  when the session ends. If billboards are visible and that controller is missing, the call uses
  the software renderer.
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

**D-PLUGIN-TARGET.** Project ids are the first 8 hex chars of the project uuid (prefix of ≥ 4
chars accepted). `model_create` and imports open a new project tab; with `file` they also save it
inside the export folder.

**D-PLUGIN-MODES.** All ten tools (eleven since `animation_edit`) have desktop handlers. `app_control open_in_desktop` answers
WRONG_MODE ("this server already runs inside Blockbench"). `model_render compare:"previous"` needs
an MCP edit earlier in the session (INVALID_ARGUMENT with a hint otherwise). A failed render never
fails an applied edit: the result carries a text note instead of the image.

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

## Review fixes (2026-12-07)

Triage of the security, fidelity and agent-UX verifications. Each change has a regression test.

**D-FIX-PNG-BOMB (SEC-2).** pngjs inflates interlaced PNGs without an output limit. `pngjsCodec.decode`
now inflates the IDAT stream of an interlaced PNG itself first, with `maxOutputLength` = the exact
Adam7 size; more data is PARSE_ERROR ("decompression bomb"), so a hostile embedded texture renders
as a checker and `import_png` / `reference` refuse it. Non-interlaced PNGs were already bounded.

**D-FIX-LINE (SEC-4).** Texture pixel coordinates are bounded to ±16384 in the schema
(`LIMITS.maxPixelCoord`; widths/heights to 32768) and re-checked by `line`, so one line op walks at
most ~32k Bresenham steps. This also removed the safe-integer bounds from the texture_edit schema.

**D-FIX-NAMES (SEC-8).** Node and texture names are capped at 256 chars in the schema
(`LIMITS.maxNameLength`); outlines show at most 80 chars of a name (`shownName`), for names that come
from files. Addressing still uses the full name.

**D-FIX-PLUGIN-FS (SEC-5, SEC-9).** Blockbench's scoped fs is lexical (`createScopedFS` checks
`path.resolve(p).startsWith(scope)`), so the plugin now refuses any path whose existing components
below the export folder include a link or junction (`assertNoLinks`, using
`readdirSync(dir, {withFileTypes})`, the only link-aware call the scoped fs offers). Desktop writes go
to `<path>.<rand>.tmp` then `renameSync`, like headless. Completed by D-FIX-DESKTOP-ALIASES: short
names slipped past this check, and project saves bypassed it.

**D-FIX-HTTP (SEC-6, SEC-7).** The plugin's HTTP layer caps what one connection buffers at
head + body cap + 64 KiB (socket destroyed past it), chunk-size lines at 256 bytes and the trailer
section at 4 KiB (431), parses chunked bodies incrementally (state kept across data events) and
appends with a doubling buffer (linear). A request head must be complete within 10 s of connect or
of the previous response, else the socket is closed (frees the 64 slots).

**D-FIX-UVSPACE (fidelity F1).** `TextureInfo.uvWidth/uvHeight` is the texture's stored uv size only
when `ModelDoc.perTextureUvSize` (free, optifine_entity, bedrock with multi_file_ruleset); elsewhere
the project resolution, as Blockbench's `Texture.getUVWidth()`. Java/Bedrock export, validate,
UV overlays, auto-UV and the renderer now all use this one rule.

**D-FIX-BONERIG (fidelity F2).** `ModelDoc.boneRig` is false for java_block (Blockbench
`Format.bone_rig`). There, `worldTransform` ignores group transforms (render, bounds, lints), the Java
export no longer bakes group rotation (lossy step `group_rotation_ignored`), `java.group_rotation`
says so and suggests resetting it, and model_edit refuses to create or change a group rotation
(INVALID_OP, hint: rotate the cubes). Bone-rig sources exported to Java are still baked.

**D-FIX-JAVA-META (fidelity F4, F5).** Java export writes `color` on elements without any texture and
keeps a non-zero group `rotation` in `groups` (editor metadata, as Blockbench's codec). New rule
`java.display_limits` (warning): display translation outside ±80 or scale above 4 (Minecraft wiki,
Model page: clamped). Headless Bedrock import also finds the PNG named after the identifier, or the
only PNG of the folder (fidelity F3: export then import round trip).

**D-FIX-BOUNDS-OP (agent-UX F1).** `java.element_bounds` suggests a `move` that translates the cube back
inside -16..32 on each offending axis (size kept, pivot carried); only an axis longer than 48 px is
shrunk to the full range.

**D-FIX-GROWTH (agent-UX F2).** When packing a created element's faces grows the texture, the new
texels take the texture's dominant opaque colour (no invisible faces) and the edit result carries an
`edit.texture_grown` warning. New lint `lint.face_transparent` (warning, also at edit time): every texel
under a face's UV rectangle is transparent. Planes stay `info` for `lint.zero_size` (crossed planes are
legitimate in Java models).

**D-FIX-FIXES (agent-UX F3, F4).** texture_edit gained `delete` (faces on it become unassigned,
indices remapped) and `set` (name, particle, Java namespace/folder). Issues gained
`suggested_texture_ops` (pass to texture_edit) and `other_id` (pairwise issues). New suggested ops:
z_fighting (shrink the smaller cube by 0.01 px on the coplanar axes), texel_density (auto_uv at the
median density), unused_texture (texture delete), particle_texture (texture set particle).

**D-FIX-QUEUE (agent-UX F5, F11).** Headless runs model_edit, texture_edit and model_history on the
same canonical file one after another (per-file promise queue, emptied as calls finish), so parallel
calls without if_revision all apply. Every REVISION_MISMATCH now has one shape
(`revisionMismatch`): "<what> is at revision X, not Y", hint "Re-read only what you need, then resend
with if_revision". A cross-process race on a call without if_revision says "Retry the same call
unchanged". PATH_OUTSIDE_ROOT hints name the root and say absolute paths inside it work.

**D-FIX-BUDGETS (agent-UX F6, F10).** model_inspect pages stop at 60 000 characters (outline text, or
the nodes' JSON for detail "full"), with next_cursor; detail "full" also puts the compact JSON in the
text channel. Edit results list at most 50 warnings (`warnings_omitted` counts the rest) and 100
change lines. The edit image skips the highlight tint when the touched elements are more than half
of the model.

**D-FIX-NAMING (agent-UX F7, F8).** `duplicate` default copy names skip numbers already used by
siblings. Edit-time lints include `lint.duplicate_name` among the touched nodes' siblings. History
snapshots are labelled "Before <summary of the call that replaced them>"; texture batches are
summarized by op counts ("28 ops: fill, 24 line, 2 rect").

**D-FIX-FONT.** g, p, q and y have descenders (drawn 2 font pixels lower, inside the line gap);
"top" no longer reads "toP". Render goldens regenerated after checking the images.

**D-FIX-LAUNCH.** open_in_desktop discovery: `--blockbench` / `BLOCKBENCH_PATH`, then the standard
folders, then (Windows) `reg query` of the HKCU/HKLM/WOW6432Node Uninstall keys for a DisplayName
starting with "Blockbench" (DisplayIcon, InstallLocation, UninstallString folder). This finds
installs in custom folders, on another drive for example.

**D-FIX-PERF.** `serializeBbmodel` / `canonicalJson` use JSON.stringify without a replacer unless a
cheap scan finds NaN/Infinity (-0 already prints as 0): 19 → 9 ms on the 2000-element model, which
also speeds every revision hash. History writes skip fsync. The headless 200-op batch with atomic
save + history snapshot went from 154 ms to about 120 ms (dry run ~95 ms).

**D-FIX-CI.** CI gates on typecheck, unit/integration tests and build; the perf budgets run as an
informational step (`continue-on-error`), because shared runners are noisy.

Rejected or left as is: zero-size planes stay info; plugin import does not look
for textures; no wireframe for transparent faces in thumbnails.

## 0.2.0: several roots, Bedrock animations, desktop renderer (2026-12-07)

Three features were built in parallel and integrated here. Desktop renderer decisions are above
(D-PLUGIN-WEBGL, D-PLUGIN-HTTP-BLOCKED-LOOP, D-PLUGIN-ANIM-IMPORT, D-PLUGIN-NET-RESET,
D-PLUGIN-PROCESS-SHIM, and the "Renderer" setting in D-PLUGIN-CONFIG). Details of each feature
stay in its README: `packages/headless/README.md` "Several roots", `packages/core/src/node/README.md`
"Several roots", `packages/core/src/convert/README.md` "Bedrock animations",
`packages/core/src/validate/README.md` "Animation lints", `packages/plugin/README.md`.

### Several roots (headless)

**D-MULTIROOT-ADDRESS.** `--root` may repeat; the first is primary. With one root nothing changes
(a leading `@` is an ordinary file name, no prefixes, same instructions). With several: each root
is named by its folder basename as typed, made unique ignoring case with `-2`, `-3`... (`\ / :`
and control characters become `_`, a drive root is `root`); `@name/relative/path` addresses
another root (name matched ignoring case; the rest must be relative); relative paths resolve
against the primary root; absolute paths are accepted inside any root; `..` is normalized
lexically. Unknown names are INVALID_ARGUMENT listing the roots, with `candidates`.

**D-MULTIROOT-OWNER.** The deepest root containing a file's realpath owns it, however it was
addressed. Results print paths relative to the owning root with `@name/` unless it is the
primary (a primary-root path starting with `@` prints as `./@x/...`), so agents pass them back
unchanged. A default `out` derives from the model's own address (lands in its root); an explicit
relative `out` follows the general rule (primary root).

**D-MULTIROOT-LINKS — decision: links may not cross roots.** A path that goes through a link
leaving root A and landing in root B is PATH_OUTSIDE_ROOT ("links may not cross roots", hint
`@B/...`); links to outside folders stay refused; links inside their own root still work. The one
exception is the single-root rule: a path that reaches a root only through a link living outside
every root is judged by where it lands (test: core `node/multi-root.test.ts` "judges an absolute
path through a link that lives OUTSIDE every root by where it lands").
How it is judged (0.2.0 fix SEC-MR-1): comparing the typed (lexical) path with the root strings
missed paths whose part before the link was spelled differently (an 8.3 short name of a root or of
an ancestor, an alias junction outside the roots), so a link inside root A could reach root B. The
guard now walks the path from the filesystem root, `lstat`s and `realpath`s every existing
component, and remembers the last root it was in (also across an excursion outside every root). A
link component, or a plain component reached from outside every root, that lands in another root
is refused; descending through plain folders into a nested root is not a crossing. A path spelled
exactly like its canonical form holds no link and skips the walk. Tests: core
`node/multi-root.test.ts` "links that cross roots, however the path before the link is spelled".

**D-MULTIROOT-STORE.** One parse cache keyed by realpath; one history folder per root
(`<root>/.bbmcp/history`, keyed by the root-relative path). `model_list` globs per root, sorts by
root then path, with one opaque cursor across roots; a glob starting with `@name/` searches that
root only; links are never followed; an outer root skips folders owned by a nested root.
Resources need `%40name` in URIs (`bbmodel://%40other/x.bbmodel`), because URL parsing drops a
raw `@`. Instructions list the roots (at most 12 named) only when there are several, under 4000
characters. Startup refuses duplicate roots (also through links or case variants) and a root
inside another root's `.bbmcp`. `--read-only` covers every root.

**D-MULTIROOT-API (additive).** `HeadlessOptions.additionalRoots` (only with several roots);
`createPathGuard(string | string[])`; `PathGuard` gained `roots`, `resolveReadIn`, `locate`,
`toDisplay`, `rootByName`, `unknownRoot`; `HistoryStore` takes the root it serves.

### Bedrock animations (core, both servers)

**D-ANIM-CODEC.** `exportBedrockAnimation` / `importBedrockAnimation` (core/convert) follow
Blockbench 5.2.4's `bedrock_animation.js` and `keyframe.js`: `format_version` "1.8.0", animation
names as keys, bones by group name, snapped time codes, position X and rotation X/Y negated (Molang
rewritten), linear/step/catmullrom/two-point encodings, single-keyframe and uniform-scale
collapse, sampled and pruned bezier, `relative_to`, loop/hold, Molang fields, sound, particle and
timeline effects. Import writes the `.bbmodel` layout Blockbench saves (animators keyed by group
uuid, then `effects`), maps bones to groups by name ignoring case, keeps unknown bones under their
own animator (reported `bone_not_in_model`), and re-derives the frame rate. Every lossy step is
reported. Pure: no filesystem.

**D-ANIM-NUMBERS.** Export writes numbers with Blockbench's `compileJSON` rule
(`Math.round(n * 1e5) / 1e5`, -0 as 0, NaN/Infinity as null; bundle 5.2.4 `function dy(`), which
"Export Animations" and "Save Animation" both use. Import stores `saved: true` when the source
path is known: Blockbench's import (`importFile` -> `loadFile` inside one "Import animations" undo
step whose before-state holds no animation) leaves the `saved` property at its default `true`.

**D-ANIM-QUIRKS.** Kept on purpose, as Blockbench does: a scalar value imports unflipped; step
detection never resets within a channel; a falsy `pre` is ignored; same snapped time codes
overwrite each other; `loop` is true for an animation with neither length nor keyframes. The
import-side quirks were checked against the shipped 5.2.4 bundle's `loadFile` (scalar
values without inversion, `pre` only when truthy, step detection on equal post/pre pairs,
`relative_to.rotation == "entity"`). Models saved before bbmodel 5.0 get the load-time conversion
in both directions. Not reproduced (preview side effects): the variable placeholder panel,
particle/sound file lookup, IK sampling (`ik_not_sampled`), Molang inside baked bezier segments.

**D-ANIM-MODE.** Import defaults to `animation_mode: "replace"` (a same-named animation is
replaced in place and keeps its uuid); `"add"` appends like Blockbench's File > Import.

**D-ANIM-LINTS.** Five rules `lint.anim_empty`, `lint.anim_target_missing`,
`lint.anim_keyframe_time`, `lint.anim_duplicate_keyframe` (warnings), `lint.anim_non_finite`
(error). The `lint.anim_` prefix keeps the id scheme and the reference sheets working. They run in
every rule set, never in `lintNodes` (model_edit cannot edit animations), and carry no suggested
ops.

**D-ANIM-GOLDEN — checked against the app.** `test/fixtures/convert/animation/creature_animated.animation.json`
was derived by hand from the exporter source; the headless stdio test checks that
`model_convert` writes exactly this JSON. On 2026-12-07, Blockbench 5.2.4 saved the three
animations (imported from this file, then Save in each animation's context menu) to a file equal
to it as JSON: same keys, order and numbers; whitespace differs. It covers
linear, catmullrom, step (pre/post) and Molang values; bezier keyframes are not in it and remain
unchecked against the app (MANUAL_TEST.md 7.2).

### Integration decisions (contract and wiring)

**D-INT2-CONTRACT.** `model_convert`: `ConvertFormat` gains `bedrock_animation` (export and import);
new inputs `animations` (names to export / file keys to import) and `animation_mode`
(`replace` default, `add`); outputs gain `written[].kind` `"animation"`, `animations` and `replaced`.
`model_inspect` output gains an optional `animations` list (`name, loop, length, keyframes,
bones`; names, no uuids, at most 100) and the text a line "Animations (n): ...".
`model_render` output gains an optional `renderer` (`blockbench` | `software`, desktop only).
File parameters and `model_list` mention `@name/` (short hints; the full rules are in the
instructions with several roots). Tool order and alwaysLoad are unchanged; the upfront size of
the three alwaysLoad tools went from 29 998 to 30 568 characters, and a contract test keeps it
under 31 000. Instructions step 5 names `bedrock_animation`.
Rejected: a `renderer_note` output field (the note is already the end of `summary` and the
`Image:` line), a `renderer` field on model_edit (its output is alwaysLoad; the `Image:` line says
it), and the `@name` wording on every output `file` description (ModelRefOut is in all three
alwaysLoad output schemas; results already print the form to pass back).

**D-INT2-ANIM-HEADLESS.** Export writes `<model>.animation.json` next to the model (or `out`,
`.json` required) through the guard, returns a resource_link, supports `inline`. Import needs
`file` (the model that receives the animations) and `source`; `out` is refused
(INVALID_ARGUMENT); the result is saved as a new revision with a history snapshot (label
"model_convert: imported N animation(s) from ..."), and it runs in the per-file queue like the
other read-modify-write calls. The stored animation `path` is the source relative to the model's
folder (Blockbench resolves relative paths against the project file). Exporting a model without
animations, or importing a file without any, is NOT_FOUND.

**D-INT2-ANIM-DESKTOP.** See D-PLUGIN-ANIM-IMPORT. No refusal for formats without an animation
mode: core reports `format_without_animations` as a lossy step in both modes, the same behaviour
as headless.

**D-INT2-RENDER-SHARED.** Core render exports `makeCamera`, `viewBasis`, `RENDER_VIEW_NAMES`,
`FIT_MARGIN`, `PERSPECTIVE_FOV_DEG`, `fillBackground`, `drawGrid`, `drawAxisGizmo`,
`textScaleFor`, `createFrame`, `HIGHLIGHT_TINT`, `HIGHLIGHT_MIX` (types `Camera`, `CameraFit`,
`Projection`, `Frame`, `Background`). The plugin's WebGL path uses them instead of its ports
(camera fit, view basis, grid, gizmo, background), so both renderers frame and decorate views from
one implementation. Rejected for now: a `RenderRequest.rasterizeView` hook letting core own layout,
overlays and compare with plugin-supplied pixels. It would let `compare: "previous"` mix software
and WebGL tiles, but it changes the core renderer's structure and cannot be checked against a real
Blockbench here; compare stays on the software renderer for the whole call.

**D-INT2-VERSION.** Version 0.2.0 in the three packages, the headless `VERSION`, the plugin
`PLUGIN_VERSION` and the Claude Code plugin manifest.

**D-INT2-DEPS.** `inspect/` uses `summarizeAnimations` through `convert/index.ts`. The animation
lints in `validate/` import convert's internal `animation-data.ts` and `molang.ts` directly (a
documented exception to "through index.ts only": exporting those helpers would put them in the
public core API).

## Animation authoring (2026-12-08)

Agents could import and export Bedrock animations but not write them, and `model_render` always
drew the rest pose. This adds authoring in both servers and posed renders. Blockbench behaviour
was read from its 5.2.4 sources (commit a9603c8f: `js/animations/timeline_animators.js`,
`keyframe.js`, `animation.js`, `animation_mode.js`, `js/formats/bbmodel.js`, `js/io/format.ts`,
`js/formats/generic.ts`) and three.js r129 (`SplineCurve`, `CatmullRom`).

**D-ANIM-TOOL — a separate tool, `animation_edit`.** Placed after `texture_edit` in the fixed
order (eleven tools), not alwaysLoad. Ops inside `model_edit` were rejected: `model_edit` is
alwaysLoad and the three alwaysLoad tools were at 30 568 of the 31 000-character cap, while six
animation ops with keyframe schemas cost about 7 500 characters, upfront in every session
including those that never animate (`animation_edit` loads only when used: input 8 163, output
2 451, description 604). `texture_edit` set the precedent of one op language per domain with its
own preview image. On desktop, animations are applied by another mechanism than the outliner diff
(animation rebuild, `animations` undo aspect), so a mixed batch would need one undo edit with both.
Animations are part of the document: one revision space, so a revision from `animation_edit`
guards `model_edit` and the reverse. Also rejected: one op per keyframe (many ops for a cycle), a
Bedrock-style object keyed by time strings (no per-keyframe interpolation, and the Bedrock X
mirroring would confuse values), reading keyframes through `animation_edit` (reading belongs to
`model_inspect`, D-ANIM-RENDER).

**D-ANIM-OPS — op set and addressing.** `create_animation` (name, loop, length, snapping,
override, copy_from), `update_animation` (`set`: name, loop, length, snapping, override),
`delete_animation`, `set_keyframes` (one bone; `rotation` / `position` / `scale` tracks of
`{time, value, post?, interpolation?}`; op-level `interpolation`, default linear; `replace`),
`remove_keyframes` (bones, channels, times), `copy_keyframes` (from one bone to others, optional
`from_animation`, `channel`, `offset`, `mirror`). Interpolations: linear, catmullrom, step. Bezier
is left out of authoring (it needs handles, and the Bedrock export bakes it into linear keys);
loaded bezier keyframes are kept and previewed. Values are numbers or Molang strings, `[x, y, z]`,
or one value for the three axes (meant for uniform scale; a non-zero single rotation or position
value is reported). Defaults: `loop` "loop" (most authored animations are cycles; Blockbench's
own default is "once"; the schema describes the default; with `copy_from` the copied mode is
kept, so `loop` has no zod default), `snapping` 24 (Blockbench's default), length
= the last keyframe after the batch. An animation is addressed by exact name, by the last dotted
part of its name ("walk" for "animation.fox.walk"), or by "#id" (uuid prefix); several matches are
AMBIGUOUS with their ids. Target of an op without `animation`: the tool-level `animation`, else the
animation created last in the batch, else the only one. A bone is a group: elements are refused
with their group as candidate, and a name shared by a group and elements means the group
(`add_tree` with `mirror` names a group and its cube alike, e.g. "leg_l").

**D-ANIM-STORE — what is written.** The layout Blockbench saves and the importer writes
(D-ANIM-CODEC): see `packages/core/src/animate/README.md`. Times snap to the animation frame rate
(`Timeline.snapTime`, as Blockbench's keyframe creation does), so what is authored is what plays and
what exports; snapped times are reported (warning rule `anim.adjusted`). A keyframe of the same
channel within 0.0001 s is replaced and keeps its uuid (`Keyframe.replaceOthers`). After the batch,
an edited animation's length is raised to its last keyframe (`Animation.setLength`), reported when
the length was given. Deliberate difference: Blockbench's `getMaxLength` ignores a trailing
catmullrom keyframe (a tangent point); here every keyframe counts, so a catmullrom cycle created
without a length gets its full length (0..1 s, not 0.75 s) and `lint.anim_keyframe_time` stays
silent; Blockbench accepts such a length. The `animations` key is not added to a model that never had one (a create and
delete in one batch leaves the file as it was). Models saved before bbmodel 5.0 are refused
(UNSUPPORTED): their stored keyframes use the old axis convention, and writing new keys in the new
one would mix both in one file; saving once in Blockbench 5 converts them. Formats without an
Animate mode (`java_block`, `bedrock_block`, `image`) are refused too.

**D-ANIM-COPY — copy_keyframes.** The copied channels replace the target's. `mirror` is
Blockbench's `Keyframe.flip` across X: rotation Y and Z and position X negated (`invertMolang`, so
Molang is rewritten; bezier handle values too). `offset` shifts times; in a loop animation they
wrap into [0, L), L = the length, or the last source keyframe while no length is set; a closed
loop (keyframes at 0 and at L) keeps its closing keyframes, with a keyframe at 0 interpolated from
the source when no shifted keyframe lands there (numeric; a Molang value counts as 0 there; since D-FIX-ANIM-COPY-MOLANG Molang is evaluated or
split there, and anim_time is shifted). In
other animations, keyframes shifted before 0 are dropped and reported.

**D-ANIM-POSE — pose evaluation.** A port of the preview of ONE animation (details and the list
of what is not reproduced in the animate README): keyframe search with Blockbench's 1/1200 s
tolerance, step, the data point used on each side of a two-point keyframe, catmullrom through
three.js `SplineCurve` with neighbours wrapping in loop animations of 3+ keyframes, bezier (the
exporter's sampler, now shared as `bezierLerpWith`), no keyframe wrapping around the length
(`Format.animation_loop_wrapping` is not set by the Bedrock and generic formats), `Animation.time`
(loop, hold, once), rest pose for a finished "once" animation, `blend_weight`. bbmodel 5.0 stores
display-space values: `displayRotation/Position` add them to the bone unchanged (only the Bedrock
codec negates X / X,Y), so no sign flips. `ModelDoc.posed(pose)` is a read-only view sharing the
model (cheap per frame; same revision); a posed group's world transform is the three.js bone chain
in absolute coordinates, `rotation_global` cancels the parent rotation. Molang values are
evaluated by a small parser (arithmetic, comparisons, logic, `?:`, `??`, `math.*` in degrees,
`query.anim_time`, `query.life_time`, temporary/variable assignments, `return`); unknown names
evaluate as 0 and are named in the render summary; scripts over 4 000 characters, or nested so
deep that evaluation would overflow the stack (only possible in values loaded from files), also
evaluate as 0 with a note, so a render never fails on a value. Generic-format animators with
`quaternion_interpolation` are previewed with Euler interpolation and the summary says so.
Rejected: driving Blockbench's own Animator for
desktop renders (it changes the user's timeline, selected animation and mode; the core evaluation
is identical in both modes and testable).

**D-ANIM-RENDER — posed renders and reading tracks.** `RenderOptions` gains `animation` and `time`
(seconds, one number or up to 12), so `model_render` and `model_convert` png both pose. One tile
per time and view, labeled "iso 0.25s"; several times default to the iso view alone; several
views and times give one row per time; every frame shares one camera fit (the union), so the
motion reads against a fixed frame; at most 24 tiles. `compare: "previous"` poses the previous
revision at the same, single time (rest pose when it lacks the animation). `time` without
`animation` is INVALID_ARGUMENT. `model_inspect` gains detail "animations": every animation with
`tracks` (one line per bone channel: `bone channel [interp]: time value, ...`), no outline, within
the page budget. The alwaysLoad size grows by 410 characters (30 568 → 30 978) under the unchanged
31 000 cap: the `tracks` field has no description and `time` a short one. Instructions gain step
5 (animate); still under 4 000 characters.

**D-ANIM-DESKTOP — live application.** `animation_edit` compiles the project, runs the core engine,
then `applyAnimationsToLive` (generalised from D-PLUGIN-ANIM-IMPORT, which now uses it too):
animations added, changed or deleted (by uuid) in one `Undo.initEdit/finishEdit({animations})`,
rebuilt the way Blockbench's undo does (`new Animation()`, uuid, `extend(data).add(false)`), the
list in the document's order, the animation shown in the Animate tab shown again, the pose
refreshed when the tab is open. A Blockbench error before `finishEdit` cancels the edit and
becomes IO_ERROR (the import too); animations already added by the batch are removed first,
because they are in neither undo save and `cancelEdit` would leave them. The Animate tab refresh
(reselect, `Animator.preview`) runs after `finishEdit` in its own try: a failure there is logged
and does not turn a done change into an error. The returned frames are rendered from the live project. Revisions now ignore the
`selected` flag of animations (`withoutSelectionState`): picking an animation in the Animate tab
no longer changes the revision and so no longer fails the next `if_revision`. The live run of
2026-12-08 (MANUAL_TEST.md 8.2) showed that this was not enough: Blockbench's
`Animation.getBoneAnimator` creates an empty animator for every bone the Animate tab previews or
the user selects, and `Animation.getUndoCopy` saves every animator (`GeneralAnimator.getUndoCopy`
only omits `keyframes` when there is none). `withoutSelectionState` therefore also drops the
animators that have no keyframe and no option set to a truthy value (`rotation_global`,
`quaternion_interpolation`...), and an `animators` object left empty. They hold no animation data
and Blockbench recreates them on demand; an animation rebuilt by the adapter simply starts
without them. Checked live: after selecting both animations, two bones and playing, the revision
of the creating edit still applied as `if_revision`.

**D-ANIM-WEBGL — posed WebGL captures.** A capture with a pose first sets every group's bone
object to rest (`fix_position`, `fix_rotation`, scale 1, as `Animator.showDefaultPose`), then adds
the pose as `displayRotation/Position/Scale` do (degrees as radians added to the Euler angles, px
added, scale multiplied); the session restores every bone it touched, also after an error. Because
every bone is reset, posed renders also run while the Animate tab is open, unless the project has
armatures (their mesh deformation follows the tab's own animation); there the software renderer is
used, as for `rotation_global` bones. The camera fit is the union of the posed views' fits, like
core.

**D-ANIM-LINTS2.** The five `lint.anim_*` rules are unchanged; their messages now name the
`animation_edit` fix (no `suggested_ops`: those are `model_edit` ops, and a new
`suggested_animation_ops` field would grow the alwaysLoad `Issue` schema). `lintAnimations(doc,
indices)` runs them on the animations an `animation_edit` batch edited; its results are returned
with the adjustments. Authoring snaps times, replaces same-time keyframes and raises lengths, so it
cannot itself produce `anim_keyframe_time` or `anim_duplicate_keyframe` issues.

**D-ANIM-RESOURCES.** Headless prompt `animate` (file, motion), the Bedrock reference sheet's
animation section, `--read-only` help naming `animation_edit`. The eval gains task 4: one
`animation_edit` call gives the quadruped a walk cycle (diagonal legs by `copy_keyframes`, body bob,
tail swing, a Molang head nod); the edited animation has no lint, the Bedrock export lists its 7
bones, and `examples/renders/quadruped_walk_frames.png` and `quadruped_walk_side.png` show it.

**D-ANIM-DEPS.** `animate/` reads and writes through convert's internal `animation-data.ts`,
`molang.ts` and `shared.ts` (the documented exception of D-INT2-DEPS, extended to animate) and
uses validate through its index (`lintAnimations`). render and inspect use animate through its
index. No cycles.

## Plugin reload and several windows (2026-12-08)

Plugin README name: D-PLUGIN-HANDOVER. During the live check of animation authoring, a plugin
Reload left the old build serving on 127.0.0.1:37425. The reloaded copy's dialog said "Port 37425
is already in use", and only a Blockbench restart helped. Blockbench 5.2.4's sources (commit
a9603c8f) and the check's screenshots explain it:

- `js/plugin_loader.ts` `Plugin.reload()` calls the old copy's onunload. Then `loadFromFile` reads
  the file synchronously and evaluates it; `BBPlugin.register` runs the new onload in the same
  task.
- The old copy's stop is queued (a microtask) before the new copy's start, and Node's
  `Server.close()` closes the listening handle synchronously. So a Reload inside the serving
  window already worked: the release bundle replayed in that order with Node's `net` serves the
  new build, before this change too (`reload.test.ts`).
- `electron/main.js`: every BrowserWindow loads every installed plugin, and `second-instance`
  with no file argument calls `createWindow`. During the check, Blockbench had been started
  again while it ran, and the screenshots show several windows (different start screens, one
  with the Plugins dialog). The old build served from one of them, and a Reload in another
  window can never stop it.
- "Load Plugin from File" (`new Plugin().loadFromFile(file, true)`) replaces
  `Plugins.registered[id]` without unloading the copy already loaded, which keeps its server.

**D-HANDOVER-CLAIM — the copy that should serve claims the port from the other windows.** Windows
share localStorage (same origin), and a write in one window is a `storage` event in the others.
A start that finds the port in use writes `blockbench_mcp.claim` = `{port, at, from, nonce}` once
(`at`: Date.now()). It then retries the bind every 150 ms for up to 5 s, and a newer apply or stop
ends the retries. A copy serving that port in another window stops, unless its own last claim is
as recent or more recent. So when two windows claim at once, the later claim wins, and a tie never
leaves the port free. The shared config is not touched. The dialog of the copy that stopped says
"Stopped: another Blockbench window took over port …", and **Start server** takes the port back.
Claims come from reload, re-enable, **Start server**, turning the server on and a new port. A
token change only updates the policy of a server running here; other settings start nothing.
Before this change, any settings change restarted a stopped server. Rejected: an HTTP shutdown endpoint (new attack surface, and old builds lack it as well);
polling the port forever (it never tells another window from another program).

**D-HANDOVER-NEW-WINDOW — a window that has just opened does not claim.** Starting Blockbench
again, or an agent's computer use, opens windows. If they took the server, agents would land on a
window with no project. A per-window counter of onload calls tells "first load in this window"
from a reload or a re-enable. A new window's dialog says the port is probably used by another
Blockbench window, and **Start server** moves the server there. Rejected: newest window wins.

**D-HANDOVER-REALM — same window: a record outside module state.** `globalThis[Symbol.for(
'blockbench_mcp.realm')]` (not enumerable) holds `loads`, `current` (the copy whose onunload has
not run; other builds call its `dispose()`, so its shape stays fixed) and `released` (the
promise of the last server close). onload disposes a copy still loaded (the second "Load Plugin
from File"). The new controller then waits for `released`, at most 3 s, before its first start.
Fields another build left out are filled in.

**D-HANDOVER-CONFIG — a store per window, read through.** Each window's `ConfigStore` takes in
the stored entry on `get` and `update` when it changed, so a window that takes the server over
serves the token and port another window saved. An update in one window never writes stale
values back over another window's. Saves made by other windows notify no listener: a storage
event that restarted servers would start a takeover in every window.

**D-HANDOVER-LIMITS.** A build older than this one has no claim listener, so it keeps the port
until it is reloaded or its window closes; the error then names that case. This includes a new
build loaded with "Load Plugin from File" over an older build in the same window. Nothing starts
serving by itself when the serving window closes (**Start server**). A token regenerated in a
window that does not serve reaches the serving window's server only when that server restarts:
there is no storage listener for the config (D-HANDOVER-CONFIG). A start without a claim (a
window that has just opened) retries for 1 s, in case a server in the same window is closing.
The `storage` event between Electron windows was checked in Blockbench 5.2.4 on Windows on
2026-12-08: the server moved between two windows, both ways (MANUAL_TEST.md 5).

## Audit fixes (2026-12-08)

**D-FIX-GROW-SHARED — texture growth keeps the other textures' mapping (supersedes the
shared-resolution part of D-OPS-AUTOUV).** In shared-resolution formats Blockbench reads every UV
against the project resolution (`Texture.getUVWidth`: `Project.texture_width` unless the format has
per-texture UV size). Growth doubled that resolution and upscaled the other textures (nearest), so
each of their faces showed a 1/f part of its texture: a face with UV [0,0,16,16] on a 4-colour
texture became one colour, and the Java export wrote `uv [0,0,4,4]` with `texture_size 64`. Now the
other textures' canvases grow by the same factor, pixels kept top-left and new texels transparent,
so every existing UV samples the same texels. An animation strip grows frame by frame (frame count
as in Blockbench `Texture.frameCount`, the renderer's rule), so each frame stays at the top-left of
its own larger frame. The choice of "shared" now follows `ModelDoc.perTextureUvSize` instead of
`format !== 'free'`: optifine_entity and multi-file Bedrock (per-texture UV size) grow only the full
texture and touch neither the others nor the project resolution. The growth warning says the other
canvases grew, pixels and UVs unchanged.

**D-STRICT-KEYS — unknown input keys are rejected (supersedes the last sentence of
D-OPS-VALIDATE-OPS).** The SDK parses tool inputs with the contract schemas before any handler runs,
and zod's default `z.object` strips unknown keys, so a misspelt field succeeded without effect:
`{"group": "wing", "pivot": [3, 11, 0]}` left the bone at [0,0,0] (limbs swing around the model
origin), `set: {"pivot": ...}` changed nothing, `interp` left keyframes linear, and a top-level
`"dryrun": true` made a real edit. Every input object of the contract (the 11 tool inputs, every
model, texture and animation op, and their nested objects: tree nodes, faces, `set`, keyframes) is
now built with `strict.object` (common.ts): unknown keys fail with an issue that names the closest
accepted key (`nearestNames`, plus the synonyms pivot → origin and interp/lerp/lerp_mode →
interpolation when the object has that key; duplicate keeps its own `pivot`) and lists the accepted
keys. Through the SDK the agent reads `Input validation error: ... ops.0.nodes.0: Unknown key
"pivot" (did you mean "origin"?). Accepted: group, as, origin, ...`; raw callers of `applyOps`
(desktop adapter, tests) get INVALID_OP with `opIndex`. Output schemas stay plain objects. Cost:
`"additionalProperties":false` in every input object raises the upfront size of the three
alwaysLoad tools from 30 978 to 31 645 characters (+2.2 %); the test cap moves from 31 000 to
32 000. A test call that passed `if_revision` to model_inspect (which has no such field, so it was
ignored) was fixed.

## Audit fixes: desktop confinement and cloud files (2026-12-08)

**D-FIX-DESKTOP-ALIASES — export-folder confinement covers aliases and project saves (completes
D-FIX-PLUGIN-FS).** Two ways around the link check were found in the audit (desktop only; both need
a link or junction already inside the export folder, which no tool can create):
- `assertNoLinks` compared each path segment with the names of a directory listing, took the first
  that matched case-insensitively and treated an unlisted segment as "does not exist yet". A
  Windows 8.3 short name (`LONGJU~1`, generated by default on the system volume) never matches the
  listing, so the walk stopped there and the OS followed the junction behind it: reads of any file
  and writes of the allowed extensions outside the folder. Each segment is now matched to the entry
  the OS opens: the exact name first, else the only entry equal to it after NFC normalization
  (and lower-casing on Windows). Any other spelling the OS resolves (an 8.3 short name, a case or
  Unicode variant on a volume that folds names differently, such as case-insensitive macOS volumes
  or Greek final sigma on NTFS, or a name several entries fold to, such as the Kelvin sign) is
  matched by identity: `fs.statSync(p, {bigint: true, throwIfNoEntry: false})` (the scoped fs has
  `statSync` but no `lstat` or `realpath`), and every listed entry with the same device and inode
  is checked, so an alias of a junction is refused as that junction and an alias of a real folder
  is accepted as that folder. A name that opens nothing is new; a file system without file ids
  (inode 0) or a name that matches no listed entry is refused. The variants were run on NTFS (a
  case-sensitive comparison stands in for macOS); not run on macOS.
- `model_create` with `file`, `model_convert` import with `out` and `app_control save_as` saved
  with `Codec.write`, which writes through Blockbench's own unscoped fs: no link check (with
  `overwrite: true` not even the one `exists` made), no folder permission prompt, not atomic. And
  `codec.load` had already set `Project.save_path` (and a recent-projects entry), so even a refused
  save left the project pointing through the link, where `app_control save` (`Codec.write`) then
  wrote. Now the whole target path is link-checked before the project opens (`exists`, overwrite or
  not); the project opens without a path (`no_file`); the save creates the folder (`mkdirp`) and
  checks the path, sets `Project.save_path` before compiling, as Blockbench's Save As does
  (relative texture paths are computed from it), writes through the export-folder file layer
  (atomic), puts the previous `save_path` back if that fails, and calls the codec's `afterSave`,
  which records the save as Blockbench's Save does (`Project.save_path`, name, saved flag, recent
  projects). `app_control save` keeps `Codec.write`: like Ctrl+S, it writes the project back to
  its own path, which is now only one the user chose or a save that passed these checks.
- Limit: libuv's listing also marks OneDrive Files On-Demand files and folders as links, and
  without `lstat` they cannot be told from junctions: inside an export folder that is in a
  OneDrive-synced folder, its OneDrive files and folders are refused (exports already were; the
  saves above now are too), and only new files placed directly in the export folder pass, until
  OneDrive syncs them. The error and the README say so; choose an export folder outside OneDrive.
  Headless is not affected (D-FIX-LIST-REPARSE).
- Checked with the real handlers over a transcription of Blockbench's scoped fs (`statSync`
  passing its options, as in master): every escape through a junction, by its long or short name,
  is refused, legitimate saves and a later `save` stay in the folder (that harness is not in the
  repository; the tests cover the same cases with fakes, and the 8.3 test with a real junction runs
  only where the volume generates short names: it ran on this machine's C:, whether the CI runners
  generate them is not known). Not yet run in Blockbench: MANUAL_TEST.md section 2 lists the checks.

**D-FIX-LIST-REPARSE — model_list sees cloud files.** On Windows, libuv's directory listing marks
every reparse point as a link, including OneDrive Files On-Demand files and folders, which `lstat`
(and so the path guard) reports as plain files and folders. `model_list` (and the resource list)
skipped every entry the listing called a link, so a root inside a OneDrive-synced folder listed
nothing while `model_inspect` on the same paths worked. An entry the listing calls a link is now
checked with `lstat`: a real symlink or junction is still left out, anything else is listed or
walked like the guard sees it. Checked on Windows 11 on 2026-12-08 with a read-only server on a
OneDrive root: a top-level file was listed by the new build and not by the previous one. The test
simulates the listing (`test/node/list-reparse.test.ts`), since CI has no cloud files.

## Audit fix: texture decode budget (2026-12-08)

**D-FIX-TEXTURE-BUDGET — one call decodes a bounded number of texture pixels (foundation change in
`image/`).** Each texture was capped at 4096 px per side (D-LIMITS) and a model at 256 textures,
but nothing bounded them together. A single-colour 4096x4096 PNG is under 100 KB as a data URL and
64 MiB decoded, so a 2.2 MiB file with 24 of them took one `model_render` to a 1.8 GB peak in 8.7 s
(256 of them, about 21 MiB of file, would need about 16 GB), and `model_validate` kept up to 16
decoded images of any size between calls (about 1 GiB, plus their source strings). Changes:
- `image/texture-source.ts`: `decodeTextureImage` takes `maxPixels`. It reads the size from the PNG
  header first (the first 44 base64 characters after `;base64,`, whitespace skipped as the decoder
  skips it, or the external file's header) and returns `{image: null, reason: 'budget'}` instead of
  inflating a larger image. With a budget, a size it cannot read is refused (`invalid`, fail
  closed); a side above 4096 px still throws LIMIT_EXCEEDED, as without a budget; an image that
  decodes larger than allowed is dropped. `TEXTURE_DECODE_BUDGET` = 64 megapixels (256 MiB of
  RGBA: four 4096x4096 textures, sixteen 2048x2048). `TextureDecoder` holds one call's results,
  keyed by the embedded source (a picture shared by several texture records is decoded once) or
  by record for external files, spends the budget and names the textures it skipped.
- `image/png.ts`: the per-side cap, the interlace bound and the budget all read the first IHDR,
  while pngjs sizes the image from the last one: a second IHDR (1x1, then 4096x4096, 8192x2048 or
  an interlaced 16x16 bomb) passed all three. A PNG whose first chunk is not IHDR or that has
  another IHDR is now refused before inflating (the PNG specification allows exactly one, first).
- render: `TextureCache` wraps a `TextureDecoder`, shared by every view and pose tile of a call and
  now also by the `compare: "previous"` scene (it had its own cache, so a second budget). Skipped
  textures are drawn as the missing-texture checker and listed in `Scene.overBudgetTextures`,
  apart from `missingTextures` by their decode result (not by name); the summary says "not decoded
  (one call decodes at most 64 megapixels of textures), shown as checker: ..." (8 names, then a
  count).
- validate: each run decodes through its `Reporter`'s `TextureDecoder` (same budget; a texture
  past it is not checked by `lint.face_transparent`, silently). Pictures kept between runs
  (`model_edit` lints after every batch) count their RGBA pixels and their source string, which
  the cache keeps alive after the model is gone: at most 128 MiB (a 4096x4096 texture, 64 MiB,
  fits with a source under 64 MiB, which the default 32 MiB file cap ensures) and 16 entries, least recently used dropped first; results refused for the budget are
  not kept.
- convert: one Java or Bedrock export decodes and re-encodes each picture once (`TexturePngMemo`,
  keyed by embedded source), not once per texture record. Exports are not budgeted: they must
  write every texture. Decoded pixels stay at one texture at a time; the encoded PNG of every
  texture to write is held until the files are written, as before; time grows with the number of
  distinct pictures (about 1.3 s per 4096x4096 picture here).
- Measured with the headless CLI on 2026-12-08 (single-colour 4096x4096 textures, one cube each;
  "peak" is the server process's peak working set, about 65 MiB idle):
  - 24 copies of one picture: `model_render` 0.4 s, 326 MiB (was 8.7 s, 1.8 GB); `model_edit` with
    its thumb 0.4 s, 393 MiB (was 8.3 s, 1.87 GB); Bedrock export 1.6 s, 390 MiB (was 34 s).
  - 24 distinct pictures: render 1.4 s, 520 MiB; edit 1.8 s, 654 MiB. 48 distinct: render 1.4 s,
    528 MiB; edit 1.8 s, 659 MiB (it grew by about 75 MiB per texture before).
  - 12 distinct pictures with 40 spaces after `;base64,`: render 1.4 s, 518 MiB (before the
    whitespace fix: 4.2 s, 1.1 GB, no budget note).
  - `model_validate` on 20 distinct pictures: process working set 326 MiB after the call (was
    1095 MiB). Validating 12 or 30 models with a 20 MB texture source each, one after another:
    121 MiB kept either way (was 241 MiB and 602 MiB, growing).
  - Two-IHDR PNGs (8192x2048, interlace bomb): refused, no memory growth (was 374 and 971 MiB).
- Not bounded here (from reading the code, not measured): `texture_edit` keeps the textures one
  batch edits (one op per texture is needed, not a file alone). Embedded textures of another type
  than image/png skip the budget: they are refused as unsupported before any decoding. The desktop WebGL renderer uses Blockbench's own textures; its software
  fallback goes through `TextureCache`.

## Audit fixes: low and medium defects (2026-12-08)

**D-FIX-BOXUV-LINTS — box UV lints measure the layout Blockbench lays out.** (a) `bedrock.uv_bounds`
measured the layout from the raw cube size, but Blockbench (and ops/uv.ts, D-OPS-BOXUV) lay box UV
out with floored sizes: a 2.5x2x2.5 cube at uv_offset [56, 0] on a 64x64 texture was reported as
covering u 56..66 (error, ok:false) although its floored faces end at u 64. The rule now floors the
size. (b) `lint.uv_out_of_bounds` was skipped for box UV cubes only in the bedrock_entity rule set;
elsewhere (free, java_block, optifine_entity, modded_entity) it suggested `set_uv {face, uv}`, which
model_edit refuses on box UV cubes ("its faces follow uv_offset") and, the batch being atomic, which
blocked every other fix pasted with it. For a box UV cube outside bedrock_entity the lint now checks
the whole box layout against the texture and suggests `set_uv {uv_offset: [u, v]}` (the smallest
shift that fits, same `shiftInto` rule as the per-face fix); when no shift fits it suggests no op
and says to shrink the cube or enlarge the texture. The layout size follows Blockbench's
`box_uv_float_size`: floored for every format except modded_entity, the only one that sets it
(js/formats/java/modded_entity.ts), which keeps the raw size (the same 2.5 px cube at [56, 0] covers
u 56..66 there and is flagged, with a shift to [54, 0]). validate keeps local copies of the size
rule because it may not import ops (ops imports validate). Limits: the texture size is taken from
the first visible face's texture (the project resolution if it has none); per-face UVs of box UV
cubes are not inspected, since they follow uv_offset; ops/uv.ts still floors in modded_entity too
(pre-existing).

**D-FIX-ANIM-COPY-MOLANG — copy_keyframes shifts Molang too (completes D-ANIM-COPY).** With an
`offset`, Molang was not shifted: the usual sine walk `math.sin(query.anim_time * 360) * 30` was
copied unchanged, so a copy offset by half the length moved in phase with its source (60 degrees off
at 0.25 s), against the contract ("half the length gives the opposite phase"). The keyframe rebuilt
at 0 (and at the length) of a closed loop counted every Molang value as 0, which halved or distorted
the swing (up to 46 degrees) and turned a constant "10+10" into 0 (-15 instead of -5 at 0 s). Now
`query.anim_time` / `q.anim_time` in copied values becomes the source's time:
`math.mod(query.anim_time + L - offset, L)` in loop animations (Blockbench and Bedrock both know
`math.mod`), `(query.anim_time - offset)` otherwise. The rebuilt boundary keyframe holds a number for
numbers and constant Molang (evaluated there), and for other Molang on a linear segment the
expression `A + (B - A) * ratio` of the segment's two shifted values, which splits the segment
exactly; with `mirror` it is inverted like the other values. Numeric copies are unchanged. Limits,
reported as `anim.adjusted` warnings: on a catmullrom, bezier or step segment, or with Molang
statements or parse errors, the boundary keyframe holds the number evaluated there (exact at the
boundary, approximate next to it); `query.life_time` is not shifted. Shifted keyframe times still
snap to the frame grid while the Molang shift uses the exact offset. The expressions were checked
with the core evaluator, not played in Blockbench or Bedrock.

**D-FIX-ANIM-OFFGRID — keyframes off the frame grid are reachable by their shown time.**
`set_keyframes` and `remove_keyframes` snapped the requested time to the frame rate and compared it
with the stored time at 0.0001 s, so a keyframe stored off the grid (snapping changed by
`update_animation`, or a file imported with times like 0.333) could not be reached by its shown
time: after `snapping: 20`, `remove_keyframes times [0.125]` matched nothing and `set_keyframes` at
0.125 added a second keyframe at 0.15; `lint.anim_duplicate_keyframe` then suggested
"remove_keyframes with those times", which removed only the new one, and the agent looped. Now a
requested time matches a stored keyframe when the raw times are equal (0.0001 s) or both snap to
the same frame; `set_keyframes` replaces every match (the first keeps its uuid, as Blockbench's
`Keyframe.replaceOthers`). The duplicate lint names the stored times when they are off the grid
("0.15 s (2x) [stored at 0.125, 0.16]") and a fix that reaches all of them. Matching by frame means
one requested time reaches every keyframe on that frame (after `snapping: 10`, `set_keyframes` at
0.0417 also replaces a separate keyframe at 0); Blockbench exports them as one keyframe anyway, and
an `anim.adjusted` warning names them ("leg_l.rotation @ 0 s: replaced 2 stored keyframes on the
same 10 fps frame (0, 0.0417 s)"), for `remove_keyframes` too.

**D-FIX-PATH-CANDIDATES — a path given below the top level gets its full path as candidate
(agent-UX).** Name paths stay anchored at the top level (D-PATHS), but the bedrock_entity template
puts every bone under "root", so "body/head" (the form the instructions and NodeRef showed) failed
with "Candidates: root". A missed multi-segment path now lists first the full paths of nodes whose
path ends with it ("root/body/head", at most 5); the hint names it when there is one, else says to
use one of the listed paths. With none, the children close to the last segment of nodes ending with
the other segments come next ("body/tial" gives "root/body/tail"). Then siblings at the failing
level and names anywhere in the model, ranked together by `nearestNames`, so a distant sibling no
longer hides a close name deeper down ("tial" gives "root/body/tail"). model_inspect says when its
`path` glob matched no node (in `outline`, so the text result shows it, also for detail "full"),
with the top-level names and the match count of the same glob at any depth. The instructions,
NodeRef, the inspect `path` description and the skill's tool reference now show paths from the top
("root/body/head"); a contract test resolves every such example on a Bedrock entity. The upfront
size of the always-loaded tools stays under its cap (30 977 characters).

**D-FIX-MALFORMED-ELEMENTS — elements with missing geometry load as Blockbench loads them
(agent-UX).** Blockbench opens elements with missing geometry: it builds a default element, then
merges each valid number and listed face over it. Here bounds, inspect, render, validate,
model_edit and model_convert threw a TypeError (INTERNAL) that did not name the element, so the
agent could not tell what to delete. The parser now loads them the same way (a D-LOSSLESS repair).
Cubes: from/to components that are not finite numbers become 0 / 2 (`default_cube_size`, absolute,
not relative to from); the six faces always exist, a missing or non-object one is a default face
(uv [0,0,1,1], no texture, as CubeFace with edit_size 16), a uv that is not 4 numbers is merged
over that default. Meshes without a `vertices` object get Blockbench's default 4x4x4 box (with its
six faces when `faces` is not an object either); bad vertex components become 0; non-object faces
are dropped; face vertex keys that are not strings are removed and each key gets a uv ([0,0]), as
`MeshFace.extend` does. Each repaired element gets one parse warning with its name and index.
Files written by Blockbench or by this library (templates, add_cube, the Java and Bedrock
importers) always have the six faces and are not changed. Limits: the parse warnings are not shown
in tool results yet (the element appears in the outline and can be deleted); numeric strings are
not accepted as numbers (Blockbench's `Merge.number` may accept them); the default mesh uses fixed
keys v0..v7 / f0..f5 where Blockbench makes random ones.

**D-FIX-README-TEMPLATE — the README example deletes the template cube.** The README example session
built the lantern inside the java_block template's full 16x16x16 cube "block" (validate even
reported OK after its suggested fix). Its batch now deletes "block" first, as the skill and the eval
do, and model_create says that java_block / java_item start with one cube ("block" / "item") to
delete or reuse. A contract test applies the README batch to the template.

**D-FIX-MIRROR-UV-ROTATION — mirrored faces with a 90/270 UV rotation are mirrored.** `mirror` (and
`add_tree` with `mirror`) flipped each face UV on the mirrored axis but left a face UV rotation of 90
or 270 as it was. A reflection reverses orientation, so on those faces the copy looked turned by 180
degrees instead of mirrored: a north face with uv [0,0,16,16] mirrored on x at plane 0 differed from
its mirror image on 3888 of 32768 pixel pairs of a front render for rotations 90 and 270, and on none
for 0 and 180. A face turned by 90 or 270 shows its u axis along the cube's v direction, so the
mirror now flips the other UV coordinate on those faces and keeps the rotation, as Blockbench's own
`Cube.flip` does. The y and z axes and the up/down faces follow the same rule. Imported models are
the main exposure: 57 of the 349 vanilla Java models with elements use a 90/270 face rotation.

**D-FIX-UV-OVERLAY-FRAMES — the UV overlay and the renderer share Blockbench's frame rule.** The UV
overlay (texture_edit preview with uv_overlay, model_render `uv` tile) scaled UV px to output px
with out.height / uvHeight, ignoring animated textures (frames stacked vertically). In a java_block
project at resolution 16 with a 16x64 texture (4 frames) the uv [0,0,8,8] was outlined over 8x32
texels (frames 0 and 1) while the 3D view showed frame 0's 8x8 texels, so an agent painting from the
overlay painted the wrong pixels. Blockbench's `Texture.frameCount` (js/texturing/textures.js)
counts frames only when `Format.animated_textures` is set (free, image, bedrock, bedrock_old,
bedrock_block, java_block; not modded_entity, optifine_entity, skin): frames = ceil(uvW / uvH / ratio - 0.05) when
the image ratio differs from the UV ratio and the result is above 1, else 1. texture/frames.ts
`textureFrameCount(format, ...)` implements that rule once; the overlay divides its vertical scale
by it, and render/scene.ts `sceneTexture` uses it through texture/index.ts. This also fixes a
renderer divergence: sceneTexture applied the rule in every format, so a 64x64 texture in a 64x32
modded_entity project was drawn as 2 frames, where Blockbench maps the whole image. Still textures
are unchanged. No frame-boundary marker is drawn.

**D-FIX-EXPORT-CASE — exported texture file names are unique ignoring case, and the reference
follows the file.** Two textures named "Stone" and "stone" exported as Stone.png and stone.png; on
Windows and macOS that is one file, so the second write silently replaced the first while the JSON
still referenced both. The exporters now pick file names with `uniqueFileKey`, which compares
lower-cased names. When the file gets a suffix ("stone_2.png"), `exportTextureFile` appends the same
suffix to the reference ("stone" becomes "stone_2", "ns:block/stone" becomes "ns:block/stone_2"),
the Java export writes the returned reference into "textures" and "particle", and a lossy step
`texture_renamed` says which texture was written under which name. Texture variable ids keep the
case-sensitive `uniqueKey`; exports without a collision are unchanged (the golden fixtures pass). As
a second line of defence, the headless `writePlanned` refuses with INVALID_ARGUMENT, before writing
anything, a plan whose targets are equal ignoring case.

**D-FIX-HISTORY-CORRUPT — model_history list works when the current file is unreadable (contract
change, approved by the owner).** The handler loaded the model before listing its history, so a
corrupt file, exactly when history is needed, returned PARSE_ERROR, and only a revert with a made-up
revision showed the snapshot revisions (without times or summaries). `list` now catches PARSE_ERROR
and LIMIT_EXCEEDED from the load, lists the snapshots anyway and reports the current file as
unreadable: no `revision`, a `note` with the reason, and a text line pointing at revert. The output
schema of model_history makes `revision` optional and adds `note` for this case (model_history is
not always loaded, so the upfront size budget is unchanged). A missing current file still returns
FILE_NOT_FOUND. The desktop plugin always returns a revision.

## Audit fixes: minor defects (2026-12-08)

**D-FIX-MINOR-PATHS — a printed name path resolves to exactly its node.** `escapeSeg` escaped only
`\` and `/`, and `resolve` trimmed the whole address and matched an exact sibling name before the
`[k]` index. With siblings "leg", "leg" and a node literally named "leg[1]", the path shown for the
first "leg" ("root/leg[1]") resolved to the literal node, so acting on a path the server printed
(an AMBIGUOUS candidate, an outline line) changed the wrong node. "head " next to "head" printed as
"head " and resolved to "head". A node named " " or "" printed "root/ " or "root/", which resolved
to the parent, so a delete removed the parent subtree. Now `[`, `]` and whitespace at either end of
a name are backslash-escaped, and an empty name is `\0` (never an empty segment). `resolve` honours
the escapes: an unescaped `[k]` is an index when that name has duplicate siblings, the escaped
"leg\[1\]" is the literal name, and whitespace escaped with a backslash survives trimming (model_edit
passes the untrimmed address on; it trimmed "head\ " to "head\" first). A single segment is a
unique name anywhere unless it is the printed index of a duplicated top-level name ("leg[k]" with k
within the top-level "leg"s), so a top-level "leg[1]" is the first top-level "leg" even when a node
named "leg[1]" exists elsewhere, while "leg[5]" next to two "leg"s still finds a node so named.
When a single name matches several nodes, the AMBIGUOUS candidate of a top-level one is anchored
("/head", D-PATHS), since its bare path "head" is the ambiguous address itself. Ids, unique names,
"cube[2]" and `\/` keep working. Limits: a raw unescaped trailing space or trailing "/" typed by
hand is still trimmed or dropped, as before; a printed top-level name that also exists deeper is
AMBIGUOUS (its candidates resolve); a name starting with "$" or "#" is still read as a label or id
(use the node's id).

**D-FIX-MINOR-TEXTURE-UUID — duplicate texture uuids are repaired at parse time.** The parser
repaired duplicate element and group uuids but not texture uuids, so with two textures sharing a
uuid, texture_edit on the second one edited, renamed or deleted the first. A texture whose uuid
repeats another texture's or a node's now gets a fresh uuid and the warning "textures[i] had a
duplicate uuid; generated one."

**D-FIX-MINOR-DEEP-OBJECT — deep object input reports LIMIT_EXCEEDED.** `parseBbmodel` and
`ModelDoc.fromModel` copied object input with JSON.stringify before checking depth, and
`importJava` copied `display`, `overrides` and unknown root keys with structuredClone (which
overflows sooner, from about 1 340 levels) before it built the model, so a Java model with such a
key nested thousands deep raised a raw RangeError ("Maximum call stack size exceeded", reported as
INTERNAL). The iterative depth check (max 256), now exported as `checkJsonDepth`, runs before the
copy in `parseBbmodel` and at the start of `importJava`, giving LIMIT_EXCEEDED. The Bedrock importer
copies no unknown data and was not affected.

**D-FIX-LIVE-GROUPS — a project compiled by Blockbench is copied by JSON.stringify alone
(2026-12-09).** D-FIX-MINOR-DEEP-OBJECT ran `checkJsonDepth` on the object handed to
`parseBbmodel` before copying it. The desktop plugin hands it `Codecs.project.compile({raw: true})`,
whose saved groups are `Group` instances (`Group.getSaveCopy` → `getChildlessCopy` →
`new Group(...)`, js/outliner/types/group.js), and `Group.prototype.menu` and `.buttons` are
enumerable fields (assigned, not declared) whose menus and actions refer to each other.
`checkJsonDepth` walks with `for...in`, which also visits prototype fields, so it went round that
loop and reported "JSON is nested too deeply (max depth 256)" for every desktop project with a
group: every bone-rigged `bedrock` or `free` project failed on all tools (`model_create`
bedrock_entity created its project, then failed compiling it). JSON.stringify reads own keys only,
as Blockbench does when it saves. Object input is now walked by JSON.stringify alone; a RangeError it
throws (stack overflow on a very deep object, or a string past the maximum length) becomes
LIMIT_EXCEEDED, and `checkJsonDepth` runs on the plain copy as before. Rejected: raising the limit
(the loop is endless), and walking own keys in `checkJsonDepth` (it would have to copy
JSON.stringify's rules, `toJSON` included, to be exact). Tests: a parse of an object holding such a
group, and the desktop end-to-end test, whose fake codec now compiles groups as Blockbench does.

**D-FIX-MINOR-MOVE-DEDUP — `update.move` moves a node once.** With a target list holding a group and
one of its descendants, for example `["body", "body/head"]` with `move [0, 4, 0]`, head moved by 8.
A target that has a group ancestor in the same target set no longer moves on its own, because the
group's move already carries its subtree. `set`, `grow` and `rotate_by` still apply to every
target. Non-group ancestors do not dedupe: moving an armature never carries its bones (as in
Blockbench), so a bone listed next to its armature still moves.

**D-FIX-MINOR-JAVA-PIVOT — set_pivot on a rotated java_block group leaves its content in place.** A
java_block group with a stored rotation (an imported file) got the rotation compensation of
D-OPS-PIVOT: a cube at 0..4 in a group rotated [0, 45, 0] moved to -8..-4 when the group was pivoted
to [0, 0, 0]. Blockbench ignores group rotation in that format, so the compensation and the rotated
named-pivot transform are skipped when the format has no bone rig. Cubes keep their compensation,
since java honours cube rotation.

**D-FIX-MINOR-CONTAINER-COPY — duplicate and mirror keep the children of armature-like elements.**
`copySubtree` walked only group children, so a Blockbench 5 armature (an element with outliner
children) was copied without its bones ("rig_1 children=0"). It now walks every container node
(`BatchContext.isContainer`), and each copied container element gets an outliner node through the
new public `ModelDoc.makeElementContainer` (`addElement` stores a plain outliner entry, which cannot
hold children). `move` is unchanged, since moving an armature is a no-op in Blockbench too. Limit:
the copy's outliner node is open (`isOpen: true`) whatever the original's state.

**D-FIX-MINOR-DUP-NAME — duplicate.name is never empty.** `duplicate.name` accepted `""` and made
nameless nodes ("root/[1]"). The contract now requires at least 1 character, like the other names.

**D-FIX-MINOR-JAVA-ROTATION-INDEX — the java group-rotation refusal names the op.** The refusal ran
after the op loop and carried no `opIndex`. In formats without a bone rig the loop now remembers
which op last changed each group's rotation, and the refusal reports that index (in a batch where
op 1 is a `duplicate` of a rotated group, it reports 1). A rotation that a later op puts back to
zero is still allowed. Limit: a group touched by a later op that leaves its rotation unchanged keeps
the earlier op's index.

**D-FIX-MINOR-DELETED-LABEL — a label of a deleted node says so.** A `$label` whose node an earlier
op of the batch deleted gave "Unknown label", listed the label itself as a candidate and hinted that
labels must come from an earlier op. It now gives NOT_FOUND `"$a" refers to a node deleted by op N.`
with a matching hint, and the error carries the failing op's index.

**D-FIX-MINOR-TEXTURE (texture minor defects).** Four defects fixed. (1) The UV overlay walked
every pixel of each outline segment, so a face with uv [0,0,1e7,1e7] took 6 s and 1e12 hung
(set_uv takes any finite number). `drawLine` now clips a segment longer than 4*(w+h)+16 px to the
image (Liang-Barsky) before the Bresenham walk; shorter segments are walked unchanged, so normal
UVs draw identical pixels. (2) In single-texture formats (bedrock without multi_file_ruleset,
bedrock_old, skin, modded_entity) the overlay skipped faces with no texture index, while the
renderer draws every face whose texture is not null with the default texture (use_as_default,
else the first); the overlay now applies the same rule (the format list is copied from
render/scene.ts, no import). (3) texture_edit could create more than 256 textures, after which the
saved file failed to load (parser cap 256); create and import_png now fail with LIMIT_EXCEEDED (op
index reported) at 256, the parser's own constant. (4) gradient computed its ramp over the region
already clipped to the image, so x=-8 w=16 on an 8 px texture gave the full ramp; the factor now
comes from the requested region and only the writes are clipped, as for fill. Limits: the clipped
long segments are rounded to integer pixels, so a slanted edge far outside the image may differ by
a pixel from a full walk; the gradient's summary text still shows the clipped region.

**D-FIX-MINOR-JAVA-PARTICLE-ALIAS — a variable aliasing "particle" resolves on Java import.**
importTextures created the real textures, resolved the aliases, and created the particle texture
last, so with textures {particle: "block/stone", side: "#particle"} the alias found nothing: faces
on #side got a new empty texture "side", a false lossy step texture_unresolved, and the re-export
wrote "side": "side". The particle texture is now created (or matched to an existing link) before
the aliases are resolved, so #side lands on it and the re-export writes {"particle": "block/stone"}
with the faces on #particle. Limit: as for every alias, the alias name itself is not kept.

**D-FIX-MINOR-ZFIGHT-FIX — the z_fighting fix keeps box UV layouts and the other sides (amends
D-FIX-FIXES).** The suggested `update grow -0.01` on the smaller cube changed a box UV cube's size:
a 4 px side became 3.98, which Blockbench floors to 3, so one texel row was lost and the face
stretched; and grow acts on both sides of an axis, opening a 0.01 px gap on the side that was not
z-fighting. Now a per-face UV cube moves only its coplanar sides 0.01 px inward (its UVs are
stored per face): `move` 0.005 inward plus `grow` -0.005 on an axis with one coplanar side, `grow`
-0.01 when both are. A box UV cube is moved 0.01 px into the other cube along each axis with one
coplanar side (size and layout kept; the opposite side shifts 0.01 px outward); when its pairs
together cover both sides of an axis, each of its issues sets `inflate` 0.01 lower, which the box
UV layout ignores and the z-fight check, renderer and exports apply (it shrinks every side). The
ops are relative or repeat one absolute value, so the ops of every issue pasted into one model_edit
batch (the instructions' workflow) add up: absolute `set from/to` per issue overwrote each other
there, and a cube touched on both sides by two cubes got two opposite moves that cancelled out. The
skill no longer says "avoid tiny offsets" next to "paste suggested_ops unchanged", and
validate/README.md no longer says z-fighting and texel density get no op (outdated since
D-FIX-FIXES). Limits: no op for an inverted cube (from > to) or when a shrunk axis is 0.05 px or
thinner; the move, or an inflate's shrink of the other sides, can bring a face against a third
cube, or against a partner fixed in the same batch: validate again after pasting.

**D-FIX-MINOR-BEDROCK-PIVOT — a Bedrock cube without "pivot" turns around its center, as in game.**
The importer gave such a cube the bone pivot, Blockbench's importer gives [0, 0, 0] (bedrock.js
parseCube passes `origin: s.pivot`, Cube defaults origin to [0, 0, 0]), and the validator said
Bedrock would rotate it around [0, 0, 0]. The game rule wins because the export targets the game:
the geometry schemas 1.12.0 to 1.21.0 (bedrock.dev, Mojang bedrock-samples) say "otherwise its
rotation is around the center of the box". Example: bone pivot [0, 24, 0], cube origin [1, 0, -2],
size 4, rotation z 45 was turned around [0, 24, 0]; it now turns around [-3, 2, 0] (pivot [3, 2, 0]
on export). Every cube without pivot gets its center, also unrotated ones (like add_cube). The
bedrock.pivot message for a .bbmodel cube without origin now says what really happens: Blockbench
and the preview use [0, 0, 0], our Bedrock export writes the center (the game default), so game and
preview differ; set_pivot center fixes it. Limits: differs from Blockbench's importer for files
Blockbench did not write (Blockbench always writes pivot for rotated cubes); not checked in game.

**D-FIX-MINOR-DEVICE-NAMES — textures named like a Windows device export under a safe name.** A
texture named aux, con, nul, prn, com0-9 or lpt0-9 (any case, any extension: "nul.v2") made the
Java and Bedrock exports generate "aux.png", which the path guards refuse on Windows (the headless
guard com1-9/lpt1-9, the desktop guard also com0/lpt0), so the export failed with a misleading
PATH_OUTSIDE_ROOT ("Use a path relative to the server root") for a name the exporter itself chose.
`exportTextureFile` now prefixes "_" to such a file ("_aux.png") and to the last segment of its
reference ("block/aux" -> "block/_aux"), before the case-insensitive uniqueness suffix of
D-FIX-EXPORT-CASE, and reports `texture_renamed`. It does so on every platform, so an export made
elsewhere still works on Windows. Other names are unchanged. Limit: the texture keeps its name in
the model; only the exported file and reference change.

**D-FIX-MINOR-COPY-JUMP — copy_keyframes keeps the wrap jump of a closed loop that does not return
to its start value.** With an offset, a closed loop (keyframes at 0 and L) was copied as if
value(0) == value(L): a 0 -> 180 -> 360 spin (wheels, propellers) copied with offset 0.25 got 270 at
0, 0 at 0.25 and 180 at 0.75, so from 0 to 0.25 s the copy ran back from 270 to 0 instead of on to
360 (180 degrees off at 0.125 s), with no warning; a whole-loop offset ended the copy on 0 instead
of 360. Now, when the first data point at L differs from the one at 0 (text, number or constant
Molang), the copy of the start keyframe, where the source wraps, gets two data points (pre = the
value at L, post = the value at 0), the form Blockbench stores a jump in; a whole-loop offset ends
on the source's L keyframe. The copy then plays source(t - offset) over the whole loop. Periodic
tracks are stored as before. Limits: on a catmullrom start keyframe the jump is kept but warned
(`anim.adjusted`): the curve next to it differs from the source, Blockbench's editor does not offer
two data points there and its Bedrock export keeps one of them. If frame snapping moves another
source keyframe onto the wrap time, that keyframe replaces the jump keyframe.

**D-FIX-MINOR-COPY-BOUNDARY-INTERP — the keyframe rebuilt at 0 by a closed-loop copy takes the
interpolation of its source segment.** It was a copy of the first source keyframe with the value
replaced, so it took that keyframe's interpolation: with source 0 linear [0], 0.5 step [10], 1 [0]
and offset 0.25, the copy got a linear keyframe of 10 at 0 and ramped from 10 to 0 over 0..0.25 s
where the source holds 10 (up to 9 degrees off). It is now copied from the source keyframe that
opens the segment containing the source time it stands for (the last one at or before it), so its
interpolation (and bezier handles) follow that segment; the value is unchanged (`boundaryPoint`).
Limit: on a bezier segment the opener's handles are kept as they are, not split.

**D-FIX-MINOR-CACHE-IDENT — the model cache notices a same-size, same-mtime replacement (superseded
by D-FIX-CACHE-CONTENT).** The cache
was keyed by (mtimeMs, size) only, so D-NODE's promise that if_revision checks the file ON DISK
failed for a same-size replacement that keeps the mtime (an mtime-preserving copy, FAT/exFAT 2 s
timestamps): the stale cached revision matched and a save overwrote the external change. The key is
now (mtimeMs, size, ino, ctimeMs), from the stat that was already done; a replacement changes the
inode or the ctime even when mtime and size are equal.

**D-FIX-CACHE-CONTENT — the model cache is checked against the file's bytes, not its stat
(2026-12-09).** On Windows the (mtimeMs, size, ino, ctimeMs) key of D-FIX-MINOR-CACHE-IDENT can
miss a replacement: a rewrite in place keeps the inode, and NTFS stamps the ctime with the system
time, which moves by clock steps (15.6 ms by default, 1 ms or less while a program raises the timer
resolution). Measured on a Windows 11 PC at 1 ms steps: 3,000 utimes calls in 504 ms gave 469
distinct ctimes, and the replacement of the cache test (same size, mtime put back) left the four
fields unchanged 272 times out of 500. A GitHub Windows runner failed that test on both attempts of
run 48385465896 (the save with if_revision succeeded), as when the load and the replacement fall in
one clock step: the stale cached revision matches and the save overwrites the change on disk (the
load and the replacement take about 2 ms here). `revert` was exposed the same way
(its "already at this revision" check read the cache). Each load now reads the file, as a cache
miss already did, and compares the SHA-1 of its bytes with those the cached parse came from; only
the parse is reused. The snapshot before an overwrite reuses the bytes it read. Cost measured:
read + SHA-1 take 1.3 ms for 1 MiB and 27 ms at the 32 MiB file cap. `LoadedModel` loses `ino` and
`ctimeMs`. Rejected: checking the bytes only in save and revert (loads stay stale for a clock
step); documenting the limit and making the test wait one clock step (the overwrite stays
possible). Tests: model-store-content.test.ts freezes stat, so the unchanged stat happens on every
OS (save with ifRevision, load, revert); they failed before the change.

**D-FIX-MINOR-JAVA-TEXTURE-BUDGET — Java import stops before embedding more than a file can hold.**
Java import read every distinct texture link string, and importJava then built one base64 data URL
per link: 40 links ("ns0:x" ... "ns39:x") to one 28 MiB PNG grew the heap by 1.5 GB and ended in
INTERNAL "Invalid string length", although the saved .bbmodel could never hold them (the store
refuses to write more than the max file size). Each resolved file is now read once, keyed by the
guard's real path (realpath gives the on-disk case: links differing only by case share a key
exactly when they name one file, also in a case-sensitive folder on Windows or macOS), and the
import stops with LIMIT_EXCEEDED (hint --max-file-mb) as soon as the links would embed more base64
than the max file size, before importJava runs. importJava now takes a texture's file by its link
before its variable name (the variable name stays the fallback for callers that key files by
variable): with {"a": "b", "x": "a"}, the variable "a" got the pixels of the file a.png linked by
"x" instead of b.png, and the budget counted a file that was never embedded. Limit: the rest of the
.bbmodel is not counted, so an import just under the cap can still fail later at save, with the
store's own LIMIT_EXCEEDED.

**D-FIX-MINOR-EXPORT-ATOMIC — overwrite:false exports cannot both win a race.** overwrite:false on
exports checked existsSync and then wrote with overwrite:true, so two parallel exports to one "out"
both succeeded and the second replaced the first, against D-INT-HEADLESS-TOOLS' FILE_EXISTS. The
early check stays (nothing is written when any target exists); the writes now pass overwrite:false
to the store, whose per-file lock makes check and write one step. Limit: a race on the second file
of a multi-file export can leave the first written.

**D-FIX-MINOR-HANDLERS — headless error and hint wording.** import_png on a directory returned
INTERNAL: EISDIR; it is now INVALID_ARGUMENT naming the path. The "no animation to export" hint now
names animation_edit, and for java models says they have no animation mode. README: an issue
carries suggested_ops "when possible"; java.particle_texture carries suggested_texture_ops.

**D-FIX-MINOR-PATCH-CANCEL — a failed live patch removes what it created before cancelling.**
`Undo.cancelEdit(true)` restores only the initEdit save (updated and removed nodes, listed
textures). Nodes made by `new Group().init()` / `OutlinerElement.fromSave` and textures made by
`new Texture().add()` before a Blockbench exception were in no save: they stayed, Blockbench's
`Outliner.loadJSON` re-added them at the root, and the agent's retry ("Nothing was changed. Retry")
duplicated them (example: a model_edit adding a group "head" with a cube "eye" that fails on the
cube left "head" at the root). The catch now removes the diff's added nodes and textures that exist,
the way js/undo.js `save.load` does (children emptied first, since Group.remove also removes
children that can be existing nodes moved in; then `remove(false)`; textures `remove(true)`), and
then cancels. Limit: proven on the fake Blockbench only; the live check is in MANUAL_TEST.md §3.

**D-FIX-MINOR-HTTP-CLOSING — nothing is served after the server decides to close.** The connection
was marked closed only on 'close', so after a rejection or a `Connection: close` response, a
complete request arriving before the client saw our FIN was parsed and run (example: a second POST
written right after the first response ran its tool), its response was lost, and the write after
`end()` reached onError (ERR_STREAM_WRITE_AFTER_END). The connection is now marked closing when it
decides to end, and later bytes are ignored. Limit: a client that keeps sending after our FIN holds
the socket as long as it keeps sending (the ignored bytes still reset the idle timeout); getting
there takes a request the guard accepted, and keep-alive already lets such a client hold a socket.

**D-FIX-MINOR-HTTP-HALFCLOSE — a client that half-closes after its request gets the response.**
The `net` server used the default `allowHalfOpen: false`, so a client FIN ended our side at once:
a request written and then half-closed (raw socket write + end, a 200 ms tool call) ran but its
response was lost. The server now uses `allowHalfOpen: true`; after the client's FIN, the buffered
requests are answered and then our side is ended. A FIN that arrives once a streamed body has
written a chunk still closes the connection and aborts the request (a client that stopped reading;
a stream that writes nothing would never notice otherwise). Limits: a client that leaves before the
response starts, or before a stream's first chunk, is noticed at the next write or at the idle
timeout (120 s) instead of at once, so its request's abort signal fires later. The production
endpoint has no endless streams (stateless: GET is 405, POST SSE ends with the result).

## Audit improvements (2026-12-08)

The improvements the audit proposed besides its defects. Items 1 to 4 and the corrupt-file part of
11 were done with the fixes above (D-STRICT-KEYS, D-FIX-PATH-CANDIDATES, D-FIX-DESKTOP-ALIASES,
D-FIX-TEXTURE-BUDGET, D-FIX-HISTORY-CORRUPT); these entries cover the rest. The owner chose the
30-day rule of D-IMP-HISTORY-ORPHANS and asked for the png extension check (D-IMP-PNG-EXT), which
the audit had noted outside its list.

**D-IMP-JAVA-SCREW — group and cube rotations that combine into a screw motion export exactly
(supersedes the last sentence of the D-CONVERT group rotation rule).** Java has no group rotation,
so the exporter merges ancestor rotations into the cube's: the world map p -> M p + t is written as
one rotation M around a pivot c with (I - M) c = t. When t has a component along M's axis u (a
tilted ear on a tilted head, the commonest rig), no such pivot exists and the group rotation was
dropped (`group_rotation_dropped`): the audit's bedrock_creature fixture exported to 1.21.11 had its
ears 1.93 px off. Now the cube is first moved by s = (t . u) u, then rotated around the pivot solved
for t - s (which lies across the axis, so it exists; the pivot closest to the moved cube's own
origin is kept). Since M s = s, M (p + s - c) + c = M p + t: exact, and s is the shortest move that
works. Group rotations that cancel out (M = I) leave a plain move. `bakeGroupRotations` returns the
move as `offset`, `exportCube` adds it to from/to (before the -16..32 check), and the
`group_rotation_baked` detail names it ("moved [x, y, z] px along the rotation axis").
`group_rotation_dropped` remains only for the Euler check (angles that do not reproduce M). On the
fixture: 0 px deviation in 1.21.11 (was 1.93); targets before 1.21.11 keep their documented
one-axis loss. Not checked in game; the Euler order question of 1.21.11 (ZYX as Blockbench) is
still open.

**D-IMP-HIDDEN-ELEMENT — lint.hidden_element (warning, every rule set, also run by lintNodes).** An
element (cube or mesh) whose world points all lie strictly inside (1/1000 px) a cube that is
unrotated in world space and has six drawn faces, each fully opaque, can never be seen. Opaque:
an unassigned face is a solid colour (Blockbench's marker colour, Minecraft's missing texture); a
textured face needs alpha 255 under its whole UV rectangle in every animation frame (the game
plays them all; frames counted by `textureFrameCount`, see D-IMP-FACE-TRANSPARENT-FRAMES), read
from embedded pixels like
`lint.face_transparent` (same decode budget and cache); single-texture formats read the default
texture, as the renderer does. A cube that cannot be proven opaque (external file, budget, UV
outside the texture, dangling reference) is not an occluder. Left out in both roles, because the
rest pose does not tell where they show: elements under a node with `visibility: false` (the
renderer skips the whole subtree), elements with `export: false`, elements moved by a stored
animation through their own or an ancestor's keyframes (a tongue or claws hidden at rest), and
rotated Java cubes with `rescale` (the game and the renderer enlarge them; `worldPoints` does not).
These three cases came from the verification of this change, each shown to report a visible element
with a delete op before the fix. Elements flush with a side, and exact
duplicates, z-fight rather than hide: `lint.z_fighting` reports them, and including them would have
called a flickering face invisible. The smallest occluder is named (`other_id`). The suggested op
deletes the hidden element only when the occluder hides nothing else, since that deletion leaves
the render unchanged; when one cube hides several elements it may itself be the leftover (the
java_block template's full cube "block": the audit's README trap, where pasting a delete of the
hidden parts would have destroyed the lantern), so no op is given and the message names both
fixes. lintNodes reports touched elements that are hidden (model_edit warns while the agent builds
inside the template cube); touching only the occluder reports nothing there. Limits: rotated
occluders, meshes as occluders, and elements hidden by several cubes together are not detected;
cost is one pass over the occluders sorted by min x per element (the 2000-element perf model stays
within its budgets).

**D-IMP-TEXTURE-NAMESPACE — java.texture_namespace (info).** The Java export writes
`[namespace:][folder/]name` and drops an empty or "minecraft" namespace, so a texture created by
`texture_edit create` exports as the bare name "lantern", which Minecraft resolves to
`minecraft:textures/lantern.png`: missing in game unless a pack ships that unusual file. The fix
existed (`texture_edit set namespace/folder`) but only the skill's hand-off text mentioned it. Java
rule sets now report each texture used by a face (or marked particle) that has neither a namespace
other than "minecraft" nor a folder; a folder alone ("block/lantern") is a vanilla location and is
not reported. The message names the call (`namespace: "<your namespace>"`, folder "block", or
"item" for java_item). No suggested op: only the owner knows the namespace, and a folder alone
would silently override a vanilla texture of the same name.

**D-IMP-UV-TILE — a UV tile without pixels still renders.** `model_render {uv}` on a texture with no
readable pixels (external file missing, past the decode budget, invalid) failed with PARSE_ERROR
and returned no image, while the 3D views drew the missing-texture checker. `renderUvTile` now draws
the face outlines over the same checker (`missingChecker` of render/scene.ts), at the texture's UV
size (16x16 when unknown, capped at 256 px before scaling), with no frame split, and the summary
says "uv tile has no texture image (missing | over the decode budget of 64 megapixels | invalid),
outlines shown over the checker: <name>". The tile decodes through the call's `TextureCache`, so it
shares the per-call budget and decoded pictures; it had its own decoder, outside both. An unknown
texture is still NOT_FOUND. `texture_edit` previews (`texturePreview`, `renderUvOverlay`) still
throw: that tool edits the texture, and a placeholder there would hide the real problem. The
desktop software tile follows the same rule. `RenderRequest.textureBudget` lowers the budget for
tests.

**D-IMP-HISTORY-OVERSIZE — a model larger than the history byte cap keeps its history.**
`HistoryStore.add` wrote the snapshot, then trimmed oldest first to the count and byte limits: a
snapshot alone over the byte cap (64 MiB by default; reachable with `--max-file-mb` above 64)
popped every older snapshot and then itself, so each save erased the model's history. Now such a
snapshot is not written and the others are left untouched. The save result does not mention the
skip (no output schema has a history field; history is best-effort).

**D-IMP-HISTORY-DELETED — model_history list works for a deleted model (completes
D-FIX-HISTORY-CORRUPT).** A missing current file returned FILE_NOT_FOUND even when snapshots
existed, so a deleted model could only be found back through a revert with a known revision. Now
`list` lists them like an unreadable file: no `revision`, `note` "the file no longer exists", a text
line pointing at revert. FILE_NOT_FOUND remains when there are no snapshots. The path is resolved by
the new `PathGuard.resolveMissing` (the confinement of a read, without requiring the file, no write
mode), so it works with `--read-only`; `revert` already wrote a deleted file back and is now
tested, and stays refused read-only. Limit: the missing tail keeps the caller's spelling, so on a
case-insensitive volume a differently cased name finds no history.

**D-IMP-HISTORY-ORPHANS — history of models missing for more than 30 days is removed at start
(owner's choice).** History folders are `<root>/.bbmcp/history/<sha1 of the root-relative path>`
and were never removed, so deleted and renamed models left them forever. The owner chose to remove
the history of a vanished model after 30 days while a recently deleted model stays restorable. The
deletion time is not known, and the newest snapshot's age alone would remove at the next start the
history of a model last saved 40 days ago and deleted today (found in verification), so the clock
starts when the server first finds the model gone. The index now records the model's `path`. About
2 s after the headless server starts (an unref'd timer; never with `--read-only`),
`ModelStore.pruneOrphanHistory` asks each root's `HistoryStore.pruneOrphans` to look at a folder
only when: it is a plain folder named by 40 hex digits under a `.bbmcp/history` that is itself no
link and resolves inside that root; its index records a path whose hash is the folder name; and
resolving that path gives FILE_NOT_FOUND (any other refusal keeps it). The first pass that finds
the model gone writes `missingSince` (now) into the index and keeps the folder; a pass that finds
the model back removes the mark (a save rewrites the index without it anyway). The folder is
removed once `missingSince` is more than 30 days old and the newest snapshot, dated by the stamp in
its file name (the folder mtime when it has none), is too. So a deleted model stays restorable for
at least 30 days after the first start that notices it (longer when the server is not started).
Only snapshot files and `index.json` are deleted, then the folder with a non-recursive
`rmdir` (anything else inside keeps it). Errors are ignored; a removal is logged on stderr. Folders
written by earlier versions have no recorded path and are never touched (a folder gets its path at
the next save that writes a snapshot). At most 5000 folders are looked at per start. The desktop
plugin has no such folders (D-PLUGIN-HISTORY).

**D-IMP-PNG-EXT — a png export needs a .png `out`.** `model_convert` format "png" accepted any
allowed extension, so `out: "b.bbmodel", overwrite: true` replaced a model with PNG bytes (a
snapshot was taken, but the model was gone from the folder). Like the Java export's `.json`, a
non-inline png export now refuses an `out` that does not end in `.png` (any case) with
INVALID_ARGUMENT and an example name, before rendering, in headless and the desktop plugin.
Headless also checks the resolved target, since `resolveWrite` follows links inside the root: a
"x.png" link to a model is refused too (the test needs file links, so it runs where the OS allows
them: not on Windows without developer mode). The desktop export folder refuses links already
(D-FIX-DESKTOP-ALIASES).

**D-IMP-NPM — the npm package of the headless server is one dependency-free bundle.**
`blockbench-mcp-headless` depended on `@bbmcp/core`, which is not published, and its `files: ["dist"]`
shipped `dist/.tsbuildinfo` and `dist/.test.tsbuildinfo`, so a packed tarball could not be
installed. The package now ships `bundle/cli.mjs` (built at `prepack` from the TypeScript build with
the esbuild options shared with the plugin bundle, `claude-plugin/scripts/bundle-options.mjs`,
`absWorkingDir` pinned to the repository root) and a copy of the root LICENSE; its former
dependencies are devDependencies, so the published manifest has none. It declares `engines`
(node >= 22.12), `repository` and `license`. `@bbmcp/core` is `private`: the bundle inlines it and
an accidental publish is refused. The library entry points (`main`, `exports`) are no longer
published; nothing imported the package by name. Checked by packing, installing the tarball into an
empty folder and running `--help` and an initialize + tools/list over stdio; nothing is published.
The lockfile's entries for the two packages were edited by hand, since `npm install
--package-lock-only` on Windows dropped the other platforms' optional bindings; `npm ci` accepts it.

**D-IMP-CI-GUARDS — the committed bundle and the version are checked.** `npm run check:bundle`
(scripts/check-bundle.mjs, run by CI on ubuntu after the build) builds a fresh bundle into a temp
file with the shared options and compares it byte for byte with
`claude-plugin/server/blockbench-mcp-headless.mjs`, then starts the committed bundle through
`launch.mjs` and expects an `initialize` reply; it prints the regeneration command when stale. A
unit test checks that the version is the same in the three package.json files, `VERSION`,
`PLUGIN_VERSION`, `plugin.json` and the committed bundle. Limit: the bundle comparison assumes
esbuild's output does not depend on the OS; it is run on one OS only.

**D-IMP-FACE-TRANSPARENT-FRAMES — the opacity lints read each frame of an animated texture (fixes
lint.face_transparent, agent-UX F2; amends D-IMP-HIDDEN-ELEMENT).** An animated texture stacks its
frames vertically, and Blockbench, the renderer and the game map a face's UV space onto ONE frame
(`textureFrameCount`, the rule of D-FIX-UV-OVERLAY-FRAMES). `lint.face_transparent` scaled the UV
rectangle over the whole strip: on a 16x64 strip (4 frames) in a 16x16 java_block project,
uv [0,0,16,4] was read as image rows 0..16 (all of frame 0) instead of rows 0..4 of each frame, so a
face transparent in every frame was missed whenever frame 0 had opaque rows lower down, and the
wrong texels were read in general. The first version of `lint.hidden_element` read frame 0 only.
Both now map the UV onto one frame and test that region in every frame, since the game plays them
all: a face is transparent only if it is transparent in every frame, and an occluder is opaque
only if it is opaque in every frame. Still textures (1 frame) read exactly as before. Limits: frame
order and timing (`.mcmeta`) are not read, so a frame the animation never shows still counts; the
renderer draws frame 0, so a face transparent only in frame 0 looks invisible in `model_render`
without being reported.

## Java rotation order checked against the game (2026-12-09)

**D-JAVA-EULER-ORDER — Minecraft Java 1.21.11 composes an element's `x/y/z` rotation as
M = Rz·Ry·Rx around `origin`, the matrix of D-COORDS (closes the open point of the audit and of
D-IMP-JAVA-SCREW).** The exporter writes the Euler angles of Blockbench's ZYX order as `x/y/z`
(1.21.11+), but only the wiki's wording ("first rotated around X, then Y, then Z") said how the game
reads them, and that wording fits two different matrices (rotations about fixed axes, or about the
already rotated ones). Checked on 2026-12-09 in the game's own code: the client jars of a local
installation (1.21.11, obfuscated, and 26.2, not obfuscated), read with `javap -c`, nothing
downloaded or run in the game.
- 26.2: `CuboidModelElement$Deserializer` reads `"x"`, `"y"`, `"z"` (default 0, after
  `axis`/`angle`) into `CuboidRotation$EulerXYZRotation(x, y, z)`, whose matrix is
  `new Matrix4f().rotationZYX(z, y, x)` in radians; `SingleAxisRotation` uses
  `Matrix4f.rotation(angle, unit vector of the positive axis)`; `FaceBakery.rotateVertexBy` places a
  vertex at M (v - origin) + origin (positions in block units, a uniform 1/16 scale that does not
  change the order).
- 1.21.11: the same JOML calls under obfuscated names: the deserializer `hqb$a` reads `x`, `y`, `z`
  into `hqd$a(x, y, z)`, which returns `rotationZYX(z, y, x)`; `hqd$c` is the single-axis rotation;
  `hqd` has the record layout of 26.2's `CuboidRotation` (origin, value, rescale, matrix); the face
  baker `hqi` applies `hqd`'s matrix with the same subtract, transform, add.
- JOML defines `rotationZYX(z, y, x)` as `rotationZ(z).rotateY(y).rotateX(x)` = Rz·Ry·Rx, which is
  `eulerToMatrix` (doc/math.ts, three.js order 'ZYX').
- Numbers, with JOML 1.10.8 (the library the 1.21.11 version file declares): 507 elements exported
  by `exportJava` for 1.21.11 (307 cubes rotated on three random axes, including y = ±90, and 200
  cubes under two rotated groups, merged by D-IMP-JAVA-SCREW), placed with the game's computation,
  match the model's world corners within 0.000034 px (no groups) and 0.000162 px (groups), float
  precision; the reverse order (`rotationXYZ(x, y, z)`) misses by 22 to 23 px, so the test tells the
  two apart. The single-axis rotation matches `eulerToMatrix` with one angle (12 cases, within
  4.7e-7).
Not checked: a render in the running game, and the `rescale` path (the scaled matrix) numerically.
The scripts are outside the repository (they need the game's jar and JOML, which CI does not have).

## Distribution (2026-12-09)

**D-DIST-GITHUB — 0.2.0 is distributed from GitHub: a root marketplace for Claude Code and a
release asset for Blockbench.** Installing meant cloning, and for every path except the local
marketplace also `npm install` and a build. Now:
- `.claude-plugin/marketplace.json` at the repository root, a marketplace named
  `blockbench-fast-mcp` listing `blockbench-mcp` with `"source": "./claude-plugin"`. Claude Code
  fetches the repository and copies `claude-plugin/` (manifest, skill, `.mcp.json`, and the committed
  server bundle kept fresh by D-IMP-CI-GUARDS), so users run two commands and need Node 22.12+, no
  npm. The local marketplace inside `claude-plugin/` (`blockbench-mcp-local`) stays for
  development. Checked with `claude plugin validate` on both manifests and a real
  `marketplace add` + `install` from a local checkout into a throwaway `CLAUDE_CONFIG_DIR` (the
  plugin cache received `server/blockbench-mcp-headless.mjs`); the GitHub form is checked once
  the file is on `main`.
- The GitHub release v0.2.0 attaches `blockbench_mcp.js` built from the tagged commit, under that
  exact file name, so `releases/latest/download/blockbench_mcp.js` is a stable https URL for
  Blockbench's **Load Plugin from URL**. Loading from that URL (GitHub answers with a redirect to
  its download host) is not tested in Blockbench yet; **Load Plugin from File** with the downloaded
  file is the documented path.
- npm is still not used: publishing `blockbench-mcp-headless` (ready since D-IMP-NPM) needs the
  owner's npm account.

## CI (2026-12-09)

**D-CI-NO-MACOS — CI runs on Windows and Ubuntu only (owner's decision).** On the first four runs
the macOS job always passed and ran in 1 to 1.5 minutes, but waited 5 to 26 minutes for a GitHub
runner, while Windows and Ubuntu started within seconds; PR #2 was merged with its macOS job still
queued. The matrix is now `windows-latest, ubuntu-latest`. Lost: a run on a real macOS file system
(APFS, case-insensitive by default) and macOS Node. The case-insensitive path rules stay covered by
the tests that force that mode on any OS (path-guard), and the macOS install paths of the launcher by
unit tests. Departs from the original brief's "CI on Windows, macOS and Linux"
(prompt-blockbench-mcp.md).
