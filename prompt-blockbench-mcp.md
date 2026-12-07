# Build: Blockbench MCP for AI agents (desktop plugin + headless server)

## Goal

Build a project that lets an AI coding agent (Claude Code first, also Cursor, VS Code, Codex and Claude Desktop) drive Blockbench through MCP, in two modes:

1. **Desktop mode**: a Blockbench desktop plugin, installable from a URL. It serves MCP over Streamable HTTP at `http://127.0.0.1:<port>/mcp` and works on the project open in the editor.
2. **Headless mode**: a stdio MCP server you can run with `npx`. It inspects, edits, validates, converts and renders `.bbmodel` files without Blockbench. It can only touch files inside a root folder given at startup.

**The main design goal:** an agent should get from an idea to a valid, good-looking model in as few model turns as possible, and it should see what it built after every step. Count round trips by model turns, not by tool count. Claude can already send several independent calls in one turn. What costs a turn is a chain of dependent calls, like "create, read back the id, use the id". Remove those chains.

## Step 0: check current docs before writing code

Look these up online instead of relying on memory. Record the versions and links in `docs/SOURCES.md`. If a doc contradicts this brief, follow the doc and write down the deviation.

- **MCP spec.** The current revision is 2026-07-28. It makes requests stateless: no initialize handshake, no `Mcp-Session-Id`, and a new `server/discover`. It adds a tasks extension and deprecates roots, sampling and logging. Check which revisions the official TypeScript SDK supports. Some clients may still speak 2025-11-25, so support both if the SDK allows it.
- **Claude Code MCP docs** (code.claude.com/docs/en/mcp). Check tool search and deferred loading, `_meta["anthropic/alwaysLoad"]`, `_meta["anthropic/maxResultSizeChars"]`, `MAX_MCP_OUTPUT_TOKENS`, how image results are handled, the length limits on descriptions and server instructions, plugin packaging, and the Windows stdio caveats (`cmd /c npx`).
- **Blockbench.** Read the plugin docs, "Upgrading plugins to 5.0" and the `blockbench-types` package. Look up the `Plugin.register` fields, how plugins access native modules (`requireNativeModule` and its permission prompts), the Undo API, the offscreen preview/camera and screenshot APIs, and the export Codecs.
- **Client config syntax.** Check the current MCP config format for Cursor, VS Code, Codex and Claude Desktop.
- **Claude vision docs.** Find the largest image size that is worth sending, and set the default render size from it.

## Architecture

- A TypeScript monorepo with workspaces:
  - `packages/core`: a pure library with few dependencies. It holds the bbmodel schema and the parser/serializer, which must round-trip losslessly and keep unknown fields. It also holds the document model, the op engine, the lints, the converters, the software renderer and the path guard. Keep Node-only code in a separate `node/` folder.
  - `packages/headless`: the stdio MCP server CLI, built on `core`.
  - `packages/plugin`: the Blockbench plugin. It runs the HTTP MCP server and an adapter that applies the same ops to the live Blockbench project.
- **Both modes share one tool contract**: the same tool names, the same input/output schemas (shared Zod schemas in `core`) and the same op language. The agent learns one API and the skill applies to both modes. If a tool makes no sense in one mode, it returns a clear error that names the alternative.
- **No session state.** The server keeps no per-connection or per-session state. The in-memory caches below are only optimizations and can be dropped at any time. State lives in files (headless) or in the open project (desktop). Every mutating result returns a `revision` token. Mutating tools accept `if_revision` for optimistic concurrency, so the agent never has to re-inspect "just in case".
- Headless keeps parsed models in memory, keyed by (realpath, mtime, size). Repeated calls do not re-parse.
- The plugin is bundled into one `.js` file with esbuild. It needs no runtime npm install, sets `variant: "desktop"`, and sets `min_version` to Blockbench 5.x. Check these fields and every API name in this brief against the 5.0 upgrade guide.
- Build order: core + headless first (fully testable without the app), then the plugin adapter, then docs, examples and evals.
- Phase 2, only once phase 1 meets its acceptance criteria: `model_script`, the texture ops `noise`/`dither` and `paint_face`, glTF/GLB and OBJ export, and `model_history` diffs.

## Tool surface: a dozen tools at most

Claude Code loads MCP tool definitions on demand through tool search. A deferred tool needs a tool-search call before its first use, and that call costs a turn. So:

- Keep the tool count small. Put the critical information in the first sentence of each description, and use the words an agent would search for (cube, bone, group, texture, UV, render, export, Minecraft, Bedrock, Java).
- Mark the core loop tools (`model_inspect`, `model_edit`, `model_render`) with `_meta["anthropic/alwaysLoad"]: true`, so the agent never has to search for them.
- Annotate every tool (`readOnlyHint`, `destructiveHint`, `idempotentHint`). Read-only tools can then run in parallel. Keep read-only tools strictly read-only: `model_render` never writes files.
- Give every tool an `outputSchema` and `structuredContent`. Also return a short text version for clients that ignore structured content.
- List tools in a fixed order.

| Tool | Purpose |
|---|---|
| `model_list` | Headless: list or glob the models under the root. Desktop: list the open projects. |
| `model_create` | Create a model from a template: format (`java_block`, `java_item`, `bedrock_entity`, `generic`), texture size, name. |
| `model_inspect` | Read a model, with filters and pagination. |
| `model_edit` | Apply an atomic batch of ops. This is the workhorse. |
| `texture_edit` | Apply a batch of texture ops. |
| `model_render` | Render images, single views or a contact sheet. |
| `model_validate` | Run format rules and quality lints, with fixes the agent can apply directly. |
| `model_convert` | Import and export. |
| `model_history` | List, diff or revert revisions. |
| `model_script` | Run sandboxed procedural JS. Opt-in, off by default. Phase 2. |
| `app_control` | Desktop: selection, framing, save, project info. Headless: open a file in Blockbench desktop. |

### `model_inspect`

- `detail` is `summary`, `outline` (the default) or `full`.
- The outline is a compact indented text tree with one line per node: `name #id from→to rot pivot tex`. That costs far fewer tokens than JSON. Return the same data in `structuredContent` too.
- Also accepts a `path` filter (`body/head/**`), `fields`, and `limit`/`cursor`.
- IDs are short and stable: the first 8 characters of the UUID, made longer if two collide. Any element can be addressed by ID or by name path (`body/head/left_eye`).
- `detail: "full"` on a large model can go past Claude Code's 50,000-character threshold, above which the result is moved to a file. Set `_meta["anthropic/maxResultSizeChars"]` on this tool, and on `model_convert` when it returns JSON inline. Paginate past that.

### `model_edit`

- `ops: Op[]` is applied **atomically**: all ops or none. On failure the result gives the index of the op that failed, the reason, and a hint: the nearest valid names or the allowed range. The agent can fix it in one try without an exploratory call.
- **Symbolic references:** any op that creates something can take `as: "head"`, and later ops in the same batch can point to it as `"$head"`. The result returns the map from each `$label` to its ID.
- In desktop mode, each call is **one undo step** (`Undo.initEdit`/`finishEdit`), so the user can undo a whole agent batch with Ctrl+Z.
- Ops, as a discriminated union on `op`:
  - **Create:** `add_group`, `add_cube`, `add_mesh`, and `add_tree`. `add_tree` builds nested groups and cubes in one op. It takes `mirror: "x" | "z"` to generate the symmetric half, named with `_l`/`_r`.
  - **Change:** `update` (absolute values, or relative ones such as `move: [0,2,0]`, `grow: 1`, `rotate_by`), `delete`, `reparent`, `rename`, `set_pivot`.
  - **Repeat:** `duplicate` with `count` plus `offset` and/or `rotate_step` (for fence posts, teeth, stairs), and `mirror` for an existing subtree.
  - **UV and textures:** `auto_uv` (box UV or per-face, with a target texel density), `set_uv`, and `assign_texture` per element or per face.
- All sizes are in pixels, with 16 px = 1 block. State this in the schema descriptions.
- Options:
  - `dry_run`.
  - `validate`: on by default. It lints the touched elements and returns warnings in the same result.
  - `render: "none" | "thumb" | "sheet"`: defaults to `thumb`, a small isometric image. The agent sees the change without another call. The server can be configured with a different default.
- The result is a compact summary: what changed, the IDs created, the new bounds, and the new `revision`. Never the whole model.

### `texture_edit`

- Ops:
  - Setup: `create`, `resize`, `import_png` (from a path inside the root).
  - Drawing: `fill`, `rect`, `line`, `outline`.
  - `pixels`: palette-indexed rows, for example `palette: {"a":"#3b2a1a","b":"#5c4129"}` with `rows: ["aabb…", …]`. This is compact and exact for pixel art.
  - Effects: `gradient`, and `noise`/`dither` with a seed so the result is deterministic.
  - `ramp`: generate a shading ramp of 3 to 5 tones from a base color, with hue shifting.
  - `paint_face`: paint in the face space of a given element's face. The server maps it to the UV.
- The result can include a preview of the texture, scaled up with nearest-neighbor. An optional UV overlay shows each face's rectangle, labeled with its element and face, so the agent sees where everything lands.

### `model_render`

- `views`: front, back, left, right, top, bottom, `iso` and `iso_back`. With `layout: "sheet"`, they are combined into **one labeled image**. The default sheet is front, right, top and iso. One image instead of four calls.
- Options:
  - `projection`: ortho or perspective.
  - `size`: 512 px per view by default, with the sheet's long edge capped at 1024 px. Adjust both to the useful maximum from the vision docs.
  - `background`: transparent, checker or solid.
  - Overlays: a floor grid in 16 px block units, an axis gizmo, bounding boxes and element labels.
  - `highlight`: tints the selected or just-changed elements.
  - `silhouette`: a flat black view, to judge whether the shape reads well.
  - `uv`: the texture with face rectangles drawn on it.
- `reference`: a path to a reference image. It is placed next to the views in the same sheet for a side-by-side comparison.
- `compare: "previous"`: before and after the last revision, in one image.
- The result is the image plus a one-line summary. `model_render` stays read-only. To save a render to disk, use `model_convert` with `format: "png"` and the same view options. It writes inside the root and returns a `resource_link`.
- Framing is automatic, and the cameras and lighting are fixed presets, so renders from different iterations can be compared.
- **Desktop:** render with Blockbench's own renderer, through an offscreen camera. Never take a screenshot of the app window, and never move the user's viewport.
- **Headless:** use a **pure-TypeScript software rasterizer**. It must handle textured, rotated cuboids, meshes (triangulated), per-face UVs, alpha testing for transparent pixels, nearest-neighbor sampling, and simple directional face shading close to Blockbench's look. Encode PNGs with a pure-JS encoder. **No native dependencies** (`gl`, `canvas`, puppeteer, Electron). It must work on Windows, macOS and Linux with nothing but `npx`.

### `model_validate`

- **Format rules:**
  - Java block/item: element bounds and rotation limits for the target game version (look up the current rules), no meshes, texture references.
  - Bedrock entity: bone hierarchy, pivots, UVs, texture size.
  - Generic.
- **Quality lints:** z-fighting (coplanar faces that overlap), zero-size cubes, inverted or out-of-bounds UVs, faces with no texture, unused textures, uneven texel density, duplicate names, floating elements not connected to the rest, and missing symmetry where a mirrored part is expected.
- Each issue has a severity, the element path and a message. When possible it also has `suggested_ops` that can be pasted straight into `model_edit`. Fixing then takes one call.

### `model_convert`

- Export: Java block/item JSON with textures, Bedrock geometry plus texture, PNG renders, and in phase 2 glTF/GLB and OBJ.
- Import: Java JSON and Bedrock geometry into bbmodel.
- Report every lossy step explicitly.
- In desktop mode, prefer Blockbench's own Codecs. Test the converters against golden files.

### `model_history`

- **Headless:** keep the last N revisions of each file as snapshots in `<root>/.bbmcp/history/`, gitignored and capped in size. Actions: `list`, compact `diff`, `revert`.
- **Desktop:** map these actions to Blockbench's undo history.

### `model_script` (opt-in "code mode")

- For procedural work (spirals, large arrays, terrain pieces), running a short JS snippet against the op API beats a 200-op JSON batch.
- Run it in a **real sandbox**: QuickJS compiled to WASM (`quickjs-emscripten`), with time and memory limits, no fs, no network and no `require`. The script only emits ops, which go through the same atomic engine and the same lints.
- **Headless:** disabled unless the server runs with `--allow-scripts`. **Desktop:** off by default and enabled in the plugin settings. Never expose a raw Blockbench `eval`.

## Guiding the agent: instructions, resources, prompts, skill

- **Server `instructions`.** Claude Code loads them up front and cuts them past 4,096 characters, so put the important rules first. Explain what the server does and when to use it, and spell out the efficient loop:
  1. Inspect once.
  2. Batch the edits with `add_tree` and `$refs`.
  3. Look at the image that comes back.
  4. Validate, and apply the `suggested_ops`.
  5. Export.
- **Resources:**
  - the outline of a model, `bbmodel://{path}`
  - its texture PNGs, `bbmodel://{path}/textures/{name}`
  - reference sheets for the formats (Java and Bedrock limits)
  - the modeling style guide
- **Prompts** (they show up as slash commands in Claude Code): `new-model` (subject, format), `review` (render a sheet, validate, go through a critique checklist), `texture-pass`.
- **A Claude Code plugin** in `claude-plugin/`. Its `.mcp.json` holds the headless server with `--root ${CLAUDE_PROJECT_DIR:-.}/models` and an optional desktop HTTP entry. Its skill `blockbench-modeling/SKILL.md` holds the workflow and the art direction:
  - Block out the silhouette first, and check it with the silhouette view.
  - 16 px = 1 block, and keep the texel density consistent.
  - Mirror parts instead of retyping them.
  - Use small palettes with ramps of 3 to 5 tones and hue shifting. No pillow shading.
  - Review a sheet after each major step, and fix the lints before export.

  Put the art direction here, in the skill, not in extra tools.

## Safety

### Headless root confinement

- `--root <dir>` is required, and the server refuses to start without it. Resolve the root with `realpath` at startup.
- For every path argument:
  - Resolve it against the root.
  - `realpath` the target, or its nearest existing parent for a new file.
  - Require the result to be inside the root after canonicalization. This defeats `..`, symlinks and junctions.
  - On Windows, also compare case-insensitively. Reject UNC and device paths (`\\?\`, `\\.\`, `\\server\share`), reserved names (CON, NUL, COM1…) and alternate data streams.
- **External textures:** a `.bbmodel` can point to texture files by absolute path. Never read one unless it resolves inside the root. Otherwise use the embedded data or report the texture as missing.
- **Writes:** only these extensions: `.bbmodel`, `.json`, `.png`, `.gltf`, `.glb`, `.bin`, `.obj`, `.mtl`. Write atomically (temp file, then rename), and support a `--read-only` mode.
- **Hostile files:** cap the file size, texture dimensions, element count and JSON depth.
- Write a unit test for each kind of escape.

### Desktop server

- Bind to `127.0.0.1` only.
- Validate the `Origin` and `Host` headers to block DNS rebinding, and reject browser origins. Never send `Access-Control-Allow-Origin: *`.
- Generate a bearer token on first run and show it in the plugin panel. It is required by default, with a setting to turn it off for local-only use.
- Settings: turn the server on or off, port, regenerate the token, allow scripts (off by default), and the folder that exports and "save as" are confined to.
- An activity panel shows a live log of tool calls (tool, summary, duration, result) and has a "Stop server" button.

## Setup, docs and example

- **README:**
  - A one-minute quickstart for each mode.
  - Copy-paste config for Claude Code (`claude mcp add` commands and `.mcp.json`), Cursor, VS Code, Codex and Claude Desktop, checked against each client's current docs.
  - The Windows notes, such as `cmd /c npx` for stdio servers.
- **Plugin panel:** "Copy config" buttons that generate each client's exact snippet with the current port and token.
- **Install from URL:** publish the built plugin file at a stable URL (GitHub Releases plus a raw link), and document File → Plugins → Load Plugin from URL.
- **Headless:** `npx -y <package> --root ./models`. Publish it to npm, or document `npx github:<owner>/<repo>`. `--help` lists every flag.
- **`examples/`:**
  - A `models/` folder with two small models: a Java block (for example a lantern) and a Bedrock entity (for example a small creature).
  - `examples/WALKTHROUGH.md`, with the exact prompts to type in Claude Code, the tool calls you should expect, and the resulting renders committed as PNGs.

## Performance budgets

Test them on a fixture with 2,000 elements.

- `model_inspect` outline: under 50 ms.
- An edit batch of 200 ops, lints included: under 150 ms.
- A headless four-view sheet at 512 px per view: under 500 ms.
- Server cold start: under 1 s.
- Text results stay under about 2k tokens by default and never go over 25k tokens, Claude Code's default cap. Paginate large data, or write it to a file inside the root and return a `resource_link`.

## Acceptance criteria

- `npm test` passes. It covers:
  - every path escape
  - the op engine, symbolic references and atomic rollback
  - the lints
  - the converters (golden files)
  - the renderer (golden PNGs, with a tolerance)
  - MCP integration tests that drive both transports with the SDK client
- MCP Inspector works against both servers.
- **Round-trip eval**, scripted against headless mode:
  - "Create a 16×16 Java lantern block with a texture, validate it, export it" takes **4 tool calls or fewer**.
  - "Build a symmetric quadruped from a spec" takes **3 `model_edit` calls or fewer**.
  - With default settings, every edit result includes an image.
- **Desktop manual checklist:**
  - Install from URL in Blockbench 5.x and connect Claude Code.
  - Run the walkthrough.
  - Ctrl+Z reverts exactly one agent batch.
  - A request with a foreign `Origin` is rejected.
- **Final report:** what works, what was verified and what was not, and every deviation from this brief with the reason.

## Notes

- `jasonjgardner/blockbench-mcp-plugin` (GPL-3.0) already covers similar ground. You may study it for ideas, but don't copy its code unless the project is meant to be GPL-compatible.
- Polish: consistent error messages, semver, a CHANGELOG, a LICENSE, and CI on Windows, macOS and Linux.
