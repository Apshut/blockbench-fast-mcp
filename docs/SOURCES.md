# Sources

Everything here was looked up on 2026-12-07 (not from memory). Versions are the ones installed in
`package-lock.json`. New sources are added at the end of the matching section.

## Blockbench `.bbmodel` format

Blockbench repository `JannisX11/blockbench`, branch `master` at commit
`a9603c8f144de07ef2fad03102fe0ef648ff014e` (`package.json` version **5.2.4**). Files read:

| File | What it settles |
|---|---|
| [`js/formats/bbmodel.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/formats/bbmodel.js) | `FORMATV = '5.0'`; `compile()` writes `meta {format_version, model_format, box_uv}`, project properties, `resolution {width,height}`, `elements` (`getSaveCopy`), **top-level `groups`** (`group.getSaveCopy(false)`), `outliner = Outliner.toJSON()`, `textures` (`source` data URL when embedded, `internal: true`), then optional `texture_groups`, `collections`, `animations`, `animation_controllers`, `animation_variable_placeholders`, `display`, `reference_images`, `export_options`, `history`. `parse()` loads `groups` then `outliner`; legacy `processCompatibility` (format_version < 5.0 inverts animation x/y; < 4.5 box-UV `shade`; < 3.2 z rotation; `cubes` → `elements`). Face textures are compiled as **indices** into `textures` (`Texture.all.indexOf`). `<lz>` prefix = LZUTF8-compressed project. "Export Legacy Project" writes format 4.10 with inline groups (`compileGroups(true)` → `group.compile(undo)`) and no `groups`. |
| [`js/outliner/outliner.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/outliner.js) | `Outliner.toJSON()` → nodes with children as `{uuid, isOpen, children}`, leaves as uuid strings; `loadJSON` "Legacy group support": an outliner object with `name` is inline group data; unhandled nodes are appended at root. |
| [`js/outliner/types/group.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/group.js) | Group fields (`name, origin, rotation, color, export, locked, visibility, isOpen, shade, mirror_uv, reset, autouv, bedrock_binding, texture...`); `getSaveCopy` serializes the whole Group instance (hence extra keys like `selected`, `primary_selected`, `_static`, `children: []`). Group origin default `[8,8,8]`, or `[0,0,0]` for `centered_grid` formats. |
| [`js/outliner/types/cube.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/cube.js) | Cube `getSaveCopy`: properties (`name, box_uv, render_order, rescale, locked, shade, light_emission...`), `from, to, autouv, color`, `visibility/export/shade` only when false, `mirror_uv` when true, `inflate` when set, `stretch` when not 1, `rotation` when non-zero, `origin`, `uv_offset` when non-zero, `faces`, `type`, `uuid`. CubeFace: `uv [x1,y1,x2,y2]`, `rotation` (default 0), `tint` (-1), `cullface`, `material_name`, `enabled` (true). `adjustFromAndToForInflateAndStretch`. |
| [`js/outliner/types/mesh.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/mesh.js) | Mesh `getSaveCopy`: properties (`name, color, origin, rotation, shading, export, visibility, locked, render_order`), `seams`, `vertices {key: [x,y,z]}` (relative to origin), `faces {key: {uv: {vkey: [u,v]}, vertices: [keys], texture}}`, `type: 'mesh'`. |
| [`js/outliner/abstract/face.ts`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/abstract/face.ts) | Face `getSaveCopy`: `texture` = index while compiling a bbmodel, `null` = explicitly none, absent = none. |
| [`js/outliner/abstract/outliner_element.ts`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/abstract/outliner_element.ts) | `fromSave` picks the class by `type` (default Cube); other element types (locator, null_object, texture_mesh, billboard, spline, armature...) are preserved as their own objects. |
| [`js/texturing/textures.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/texturing/textures.js) | Texture properties (`path, name, folder, namespace, id, group, scope, width, height, uv_width, uv_height, particle, use_as_default, layers_enabled, sync_to_project, file_format, render_mode, render_sides, wrap_mode, pbr_channel, fps, frame_time, frame_order_type, frame_order, frame_interpolate`), plus `visible, internal, saved, uuid, layers, source`. |
| [`js/io/format.ts`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/io/format.ts) | `euler_order` property default **'ZYX'** (three.js order). |
| [`js/formats/generic.ts`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/formats/generic.ts), [`js/formats/bedrock/bedrock.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/formats/bedrock/bedrock.js) | Format ids `free` (meshes, centered grid, optional box UV, per-texture UV size), `bedrock` (box UV, bone rig, centered grid). Java: `java_block` (one "Java Block/Item" format). |
| [`js/outliner/outliner.js` NodePreviewController.updateTransform](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/outliner.js) | `mesh.position = origin`, `mesh.rotation = degToRad(rotation)` with `rotation.order = Format.euler_order`. |
| [`js/preview/preview.ts`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/preview/preview.ts) | Camera presets named by camera position (`south` = +Z, `north` = -Z...), default perspective camera on the -Z side: models face north. |

Real files written by Blockbench 5.x (format_version "5.0"), used to confirm key order and the
`groups` array shape (not copied into the repo):
- [mekanism/Mekanism `transporter_box.bbmodel`](https://github.com/mekanism/Mekanism/blob/HEAD/src/main/resources/assets/mekanism/models/block/transporter_box.bbmodel) — java_block, project keys `parent, java_block_version: "1.21.11", ambientocclusion, front_gui_light, visible_box, variable_placeholders, multi_file_ruleset, variable_placeholder_buttons, unhandled_root_fields`.
- [TeamLapen/Vampirism `base_humanoid.bbmodel`](https://github.com/TeamLapen/Vampirism/blob/HEAD/resources/models/armor/base_humanoid.bbmodel) — nested `{uuid, isOpen, children}` outliner, group objects in `groups`.
- [Gakuto1112/FiguraBlueArchiveCrafters `ex_skill_1.bbmodel`](https://github.com/Gakuto1112/FiguraBlueArchiveCrafters/blob/HEAD/src/avatars/03a_Mari/models/ex_skill_1.bbmodel) — `free` format group objects incl. `_static`, `primary_selected`.

`blockbench-types` **5.2.1** on npm (installed, used by the plugin typecheck).

## MCP TypeScript SDK

| Package | Version | Protocol support (read from the installed dist) |
|---|---|---|
| `@modelcontextprotocol/sdk` (v1 line) | **1.32.2** (latest, 2026-10-23) | `LATEST_PROTOCOL_VERSION = "2025-11-25"`, `SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25","2025-06-18","2025-03-26","2024-11-05","2024-10-07"]`. **No 2026-07-28.** |
| `@modelcontextprotocol/server`, `/client`, `/core` (v2 line) | **2.4.0** (stable; README: "v2 of the MCP TypeScript SDK, the stable release line, implementing the 2026-07-28 MCP spec") | Exported `LATEST_PROTOCOL_VERSION = "2025-11-25"` and the same `SUPPORTED_PROTOCOL_VERSIONS` for the legacy (2025-era) path; internal `FIRST_MODERN_PROTOCOL_VERSION = "2026-07-28"`, `SUPPORTED_MODERN_PROTOCOL_VERSIONS = ["2026-07-28"]` (`server/dist/src-*.mjs`). `serveStdio(factory, {legacy: 'serve' \| 'reject'})` and `createMcpHandler` serve 2026-07-28 (per-request envelope, `server/discover`) and by default fall back to 2025-era stateless serving. |
| `@modelcontextprotocol/node` | 2.1.2 | Node HTTP adapter (`toNodeHandler`, host/origin validation helpers) for the plugin. |

- `McpServer.registerTool(name, {title, description, inputSchema, outputSchema, annotations, icons, _meta}, cb)`
  takes Standard Schema objects (zod `z.object(...)`); raw shapes are deprecated
  (`server/dist/mcp-*.d.mts`).
- JSON Schema is produced through `schema['~standard'].jsonSchema.input/output` (zod ≥ 4.2), with a
  `z.toJSONSchema` fallback (`server/dist/src-*.mjs`).
- Docs: <https://ts.sdk.modelcontextprotocol.io/v2/>, migration
  <https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2>, spec
  <https://modelcontextprotocol.io/specification/2026-07-28>.

## zod

`@modelcontextprotocol/server@2.4.0` depends on `zod ^4.2.0` and imports `zod/v4`; v1 `sdk@1.32.2`
accepted `^3.25 || ^4.0`. Installed: **zod 4.6.7** (one deduped copy). Schemas use `import * as z from 'zod'`
(zod 4 API) and `.meta({ id })` so shared pieces become `$defs`.

## Claude Code (MCP client behaviour) — <https://code.claude.com/docs/en/mcp> (`.md` variant read)

- Server instructions and the description of a tool that loads upfront: cut at **4,096 chars**; a
  deferred (tool-search) description: 16,384 chars. Put search words near the start.
- `_meta["anthropic/alwaysLoad"]: true` per tool loads it upfront (users can override per server).
- `_meta["anthropic/maxResultSizeChars"]`: raises the persist-to-disk threshold (default **50,000**
  chars) up to a hard ceiling of **500,000**; text only — image results stay under the token limit.
- `MAX_MCP_OUTPUT_TOKENS` default **25,000** tokens.
- PNG/JPEG/GIF/WebP image results are shown inline (possibly downscaled) and saved to a file.

## Claude vision — <https://platform.claude.com/docs/en/build-with-claude/vision>

- Standard tier: long edge **1,568 px**, max 1,568 visual tokens; Claude 4.7+ high-res tier: 2,576 px.
  1000x1000 ≈ 1,296 tokens, 1092x1092 ≈ 1,521 tokens, not resized.
- Decision: 512 px per view, sheet long edge 1024 px by default (2x2 sheet = 1024x1024, no
  resampling on any tier), cap 1568 (`RENDER_DEFAULTS` in `contract/common.ts`).

## Minecraft Java block model rules

- [Minecraft snapshot 25w46a](https://www.minecraft.net/en-us/article/minecraft-snapshot-25w46a)
  (→ 1.21.11): block model elements can rotate around several axes with new `x/y/z` fields; the
  `[-45, 45]` angle restriction was removed; old `axis/angle` still accepted. Older versions: one
  axis, angle in {-45, -22.5, 0, 22.5, 45}. validate/ implements these rules per version; the
  1.21.6 step is confirmed in the next section.
- The game's client code (1.21.11 and 26.2 jars of a local installation, read with `javap -c`):
  `x/y/z` give `Matrix4f.rotationZYX(z, y, x)` (JOML), applied around `origin`, the same matrix as
  doc/math.ts. Details and the numeric check in DECISIONS.md, D-JAVA-EULER-ORDER.

## Tooling versions

Node 22.18.0, npm 11.5.2, TypeScript **7.0.2**, vitest **5.1.2**, esbuild **0.28.2**, pngjs **7.0.0**,
@types/pngjs 6.0.5, @types/node 22.20.7.

## Added during integration (2026-12-07)

- Minecraft Wiki, [Java Edition 25w16a](https://minecraft.wiki/w/Java_Edition_25w16a) (a 1.21.6
  snapshot), read: "Block model rotations are no longer limited to multiplies of
  22.5" and `elements[].rotation.angle` "can now be any angle from -45 to +45". Confirms the 1.21.6
  row of the validate/ rotation table (contract text D-INT-ROTATION-TEXT).
- Blockbench `js/outliner/outliner.js` at commit a9603c8 (raw file read):
  `Outliner.loadJSON` sets `isOpen = !!item.isOpen` on every node, `Outliner.toJSON` writes `isOpen`
  for nodes with children (D-INT-PLUGIN-FOLDING).
- MCP TypeScript SDK 2.4.0 (installed dist): `ResourceTemplate` matching is regex-based, `{+var}`
  matches `(.+)` and templates are tried in registration order; `serveStdio(factory, {legacy})`;
  client `versionNegotiation` modes `legacy` / `auto` / `{pin}`; the stock `StdioClientTransport`
  probes 2026-07-28 on a short-lived sibling process, subclasses probe in place
  (`client/dist/client-*.d.mts`, `server/dist/stdio.d.mts`).

### Module sources (copied from the module READMEs)
- validate/convert: Minecraft Wiki [Model](https://minecraft.wiki/w/Model) (page history 14w07a,
  25w16a, 25w46a), [Java Edition 25w46a](https://minecraft.wiki/w/Java_Edition_25w46a),
  [Java Edition 1.21.11](https://minecraft.wiki/w/Java_Edition_1.21.11); Blockbench
  [`js/formats/java/java_block.ts`](https://github.com/JannisX11/blockbench/blob/master/js/formats/java/java_block.ts)
  and [`js/formats/bedrock/bedrock.js`](https://github.com/JannisX11/blockbench/blob/master/js/formats/bedrock/bedrock.js);
  Microsoft geometry schemas
  [1.12.0](https://learn.microsoft.com/en-us/minecraft/creator/reference/content/schemasreference/schemas/minecraftschema_geometry_1.12.0)
  and 1.16.0. Not verified against a source (stated in convert/README.md): vanilla default face UVs
  on Java import, and Blockbench `mapAutoUV` with `mirror` on Bedrock import.
- node: Microsoft Learn [Naming Files, Paths, and Namespaces](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file)
  (reserved names incl. superscript digits, trailing dot/space, `\\?\` and `\\.\`, drive-relative
  paths, 8.3 aliases); Node `fs.realpath.native` and `fs.symlink(..., 'junction')` docs.
- ops: Blockbench `js/outliner/types/cube.js` (box UV layout, `updateUV`), `js/io/format.ts`
  (Euler ZYX), `js/outliner/types/group.js` (pivot defaults), three.js `Euler.setFromRotationMatrix`.
- render: Blockbench files listed in packages/core/src/render/README.md "Sources" (cube/mesh
  geometry and UV, texture shaders, canvas face order and render sides, preview camera presets).
  It was checked that the texture module's box-UV face rectangles equal the renderer's
  cube.js-derived ones (`boxUvFaces`), including the mirror_uv east/west swap.
- texture: OKLab/OKLCH (<https://bottosson.github.io/posts/oklab/>); Bresenham line.
- plugin: Blockbench files and client config docs cited in packages/plugin/README.md. Export-folder
  saves (D-FIX-DESKTOP-ALIASES): Blockbench
  [`js/io/codec.ts`](https://github.com/JannisX11/blockbench/blob/master/js/io/codec.ts) (`write`,
  `afterSave`), [`js/util/scoped_fs.ts`](https://github.com/JannisX11/blockbench/blob/master/js/util/scoped_fs.ts)
  (lexical scope check) and [`js/file_system.ts`](https://github.com/JannisX11/blockbench/blob/master/js/file_system.ts)
  (`Blockbench.writeFile` uses the unscoped `fs`), [`js/formats/bbmodel.js`](https://github.com/JannisX11/blockbench/blob/master/js/formats/bbmodel.js)
  (`load` sets `save_path` unless `no_file`; Save As sets it before compiling).
