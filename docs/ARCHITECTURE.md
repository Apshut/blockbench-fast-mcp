# Architecture

This file maps the design onto code; `DECISIONS.md`
records every choice and deviation; `SOURCES.md` lists what was looked up.

## Packages

```
packages/
  core/      @bbmcp/core — pure library (no fs). Node-only code under src/node, exported as @bbmcp/core/node
  headless/  blockbench-mcp-headless — stdio MCP server CLI (bin), built on core + core/node
  plugin/    @bbmcp/plugin — Blockbench desktop plugin, bundled by esbuild into dist/blockbench_mcp.js
```

npm workspaces; TypeScript project references (`tsc -b`); one vitest config at the root running
`packages/*/test/**/*.test.ts` against **sources** (aliases in `vitest.config.ts`).

## Module map (packages/core/src)

| Module | Purpose | Status |
|---|---|---|
| `bbmodel/` | `.bbmodel` types, lossless `parseBbmodel` / `serializeBbmodel`, uuid helpers, `newTextureRecord`, per-format project keys | implemented, tested |
| `doc/` | `ModelDoc`: indexes, short ids, name paths, `resolve`, `matchPath`, traversal, mutation primitives, `clone`, `revision`, world transforms & bounds; `math.ts` (Euler ZYX, affine, AABB) | implemented, tested |
| `image/` | RGBA `Image`, pixels/blit/scale, PNG (pngjs, swappable `PngCodec`), data URLs, `decodeTextureImage` (with `maxPixels`), `TextureDecoder` (per-call budget), `textureSourcePatch` | implemented, tested |
| `contract/` | zod schemas of every tool input/output, model & texture op unions, tool metadata (`TOOLS`), `serverInstructions`, `BbmcpError` + `toolErrorResult`, `registerTools` | implemented, tested (incl. against the real SDK) |
| `templates/` | `createFromTemplate` for model_create | implemented, tested |
| `ops/` + `inspect/` | `applyOps`, `buildEditOutput`, `diffDocs`; `inspectModel`, `formatOutline` | implemented, tested |
| `render/` | software rasterizer: `renderModel`, `renderThumb`, `composeSheet`, `drawText`; cameras and overlays shared with the plugin's WebGL path (`makeCamera`, `drawGrid`, `drawAxisGizmo`...) | implemented, tested |
| `texture/` | `applyTextureOps`, `buildTextureEditOutput`, `texturePreview`, `renderUvOverlay`, `makeRamp` | implemented, tested |
| `validate/` + `convert/` | `RULES` (incl. `lint.anim_*`), `validateModel`, `lintNodes`, `lintAnimations`; `exportJava`, `exportBedrock`, `importJava`, `importBedrock`, `exportBedrockAnimation`, `importBedrockAnimation`, `summarizeAnimations` | implemented, tested |
| `animate/` | `applyAnimationOps`, `buildAnimationEditOutput` (animation_edit); `evaluatePose`, `poseFrames` (posed renders, with `ModelDoc.posed`); `formatTracks`; a small Molang evaluator | implemented, tested |
| `node/` | `createPathGuard` (one or several roots, `@name/` addressing), `createModelStore` (cache, atomic save, history per root) | implemented, tested |

Outside core: `packages/headless` (stdio server: CLI, handlers, resources, prompts, Blockbench
launcher; integrated) and `packages/plugin` (desktop plugin; implemented, unit-tested against fakes
and checked in Blockbench 5.2.4). Each module's README holds its details; `DECISIONS.md` holds every decision.

**Shared foundation:** `doc/`, `bbmodel/`, `image/` and `contract/` are the foundation every other
module builds on. Change them deliberately and record each change, with its reason, in
`DECISIONS.md`. Each module directory has a README stating its scope and what it exports.

### Dependency rules
- `bbmodel/` → contract/errors only. `doc/` → bbmodel, contract/errors. `image/` → bbmodel types,
  contract/errors, pngjs. `contract/` → zod only (errors.ts has no deps).
- Feature modules (ops, inspect, render, texture, validate, convert, templates) depend on the
  foundation and on each other **only through their `index.ts`**. ops → validate (`lintNodes`);
  render → texture (`renderUvOverlay`); convert → image; inspect → convert
  (`summarizeAnimations`); animate → validate (`lintAnimations`); render and inspect → animate
  (`poseFrames`, `animationInfos`). Exception: validate's animation lints and animate read
  convert's internal animation-data/molang helpers (D-INT2-DEPS, D-ANIM-DEPS). No cycles.
- `node/` may import anything in core; nothing in core imports `node/`. The plugin never imports it.
- core never imports the MCP SDK (structural `ToolRegistrar` / `ToolResultLike` types instead).

## Data flow

### Headless (stdio)
```
client ──stdio──► serveStdio(McpServer)            (SDK v2: 2026-07-28 + 2025-era fallback)
                    └ registerTools(TOOLS, handlers) (zod validation by the SDK)
handler(model_edit): store.load(file) ─► ModelDoc (cached by realpath+mtime+size)
                     applyOps(doc, ops, {ifRevision}) ─► new ModelDoc (clone), labels, changes
                     lintNodes (inside applyOps) ─► warnings
                     store.save(file, result.doc, {ifRevision, summary}) ─► history snapshot + atomic write
                     renderThumb(result.doc, {highlight touched}) ─► PNG ─► image content
                     buildEditOutput(result) ─► structuredContent + one-line text
```
Every path goes through the `PathGuard`; external textures are read only inside the roots. With
several `--root`s, the first is primary, `@name/path` addresses another root, each root keeps its
own `.bbmcp/history`, and links may not cross roots (D-MULTIROOT-*). No session state: everything
lives in files; caches can be dropped.

### Desktop (plugin, Streamable HTTP on 127.0.0.1)
Confirmed adapter strategy (D-DESKTOP-ADAPTER, D-PLUGIN-*). Blockbench 5 does not let plugins load
`http`, so the plugin obtains `net` through `requireNativeModule('net')` and runs its own HTTP/1.1
layer in front of the SDK's `createMcpHandler` (`@modelcontextprotocol/node` is not used):
```
HTTP /mcp ─► createMcpHandler (Origin/Host checks, bearer token)
handler(model_edit): before = ModelDoc.fromModel(Codecs.project.compile({raw: true}))
                     result = applyOps(before, ops)            (same core engine as headless)
                     diff   = diffDocs(before, result.doc)
                     Undo.initEdit({elements, outliner: true, textures, ...})
                       apply diff to live objects (new Cube/Group/Mesh(...).init(), remove(), extend(),
                       Texture.fromDataURL...), Canvas.updateAll*
                     Undo.finishEdit('MCP: <summary>')        (one Ctrl+Z = one batch)
                     render with Blockbench's WebGL renderer in an offscreen Preview (core cameras,
                     overlays and sheet layout), software renderer as setting and fallback
                     (D-PLUGIN-WEBGL); revision = hash of the re-compiled project
model_convert bedrock_animation import, animation_edit: core import / applyAnimationOps on the
                     compiled project, then the added, changed and deleted animations applied
                     live in one Undo edit (D-PLUGIN-ANIM-IMPORT, D-ANIM-DESKTOP)
model_render with animation + time: core poseFrames; the WebGL path sets the bones of the live
                     scene per capture and restores them (D-ANIM-WEBGL)
```
No codec-rebuild fallback was needed: the patcher uses the same calls as Blockbench's own undo
system. `model_convert` uses the core converters in both modes (D-PLUGIN-CONVERT).

## Conventions
- ESM everywhere (`"type": "module"`), TypeScript `module`/`moduleResolution` **NodeNext**: relative
  imports carry the **`.js` suffix** (`import { x } from './y.js'`).
- `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` (use `import type`).
- Units: Blockbench pixels, 16 px = 1 block; rotations in degrees, Euler order ZYX around `origin`;
  +Y up, north = -Z, east = +X; models face north. Cube `from`/`to` are absolute model coordinates.
- Errors: throw `BbmcpError(code, message, {hint, candidates})`; servers turn them into tool
  results with `toolErrorResult`. Never throw plain `Error` for expected failures.
- Pure functions return new docs; never mutate an input `ModelDoc` (clone first). Mutate through
  ModelDoc primitives; call `doc.touch()` after editing stored objects in place.
- Results: compact summaries, short ids (never uuids) toward the agent, numbers rounded to 1e-4.
- Tests: `packages/<pkg>/test/<module>/*.test.ts` (foundation tests sit directly in
  `packages/core/test/`). Fixtures: `packages/core/test/fixtures/` (`*.bbmodel` real-format files,
  `generate-fixtures.mjs` regenerates them deterministically, `large.ts` builds the 2000-element
  model). Golden files: `packages/core/test/render/golden/` (render) and
  `packages/core/test/fixtures/convert/` (converters). Shared helpers: `test/helpers.ts`
  (`fixture(name)`, `catchError(fn)`).
- Commands: `npm run typecheck` (tsc -b, incl. every test project), `npm test` (tsc -b, then all
  tests, then the perf budgets one file at a time), `npm run test:unit`, `npm run test:perf`,
  `npm run build` (tsc -b + plugin bundle), `npm run eval` (round-trip eval on the built CLI).
- Headless integration tests (`packages/headless/test/stdio.test.ts`) spawn `packages/headless/dist/cli.js`
  over real stdio; `npm test` rebuilds dist first.
- Install: `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install` (blockbench-types depends on electron; only
  its types are needed).

## Performance budgets and where they are tested
| Budget | Fixture |
|---|---|
| inspect outline < 50 ms | `large.ts` |
| 200-op batch with lints < 150 ms | `large.ts` |
| 4-view sheet at 512 px < 500 ms | `large.ts` |
| animation_edit keying 100 bones (101 ops, lints) < 150 ms; 4 posed iso frames at 256 px < 500 ms | `large.ts` (`test/animate/perf.test.ts`) |
| server cold start < 1 s | `packages/headless/test/perf.test.ts` (spawned CLI) |
| text results ≲ 2k tokens default, never > 25k | — |

Measured foundation costs on the 2000-element model (this machine): parse ~50 ms (cold),
index ~9 ms, all bounds ~16 ms, revision+serialize ~38 ms cold / ~19 ms warm, clone ~15 ms warm.

Budgets measured through the headless server (SDK client, in-memory transport, real store and
saves) are in `packages/headless/test/perf.test.ts`; the perf tests print the measured numbers.
