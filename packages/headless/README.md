# blockbench-mcp-headless: stdio MCP server

Inspect, edit, texture, render, validate, convert and export Blockbench `.bbmodel` files without
Blockbench. Every path stays inside a `--root` folder (repeatable: [several roots](#several-roots)). Same tool contract as the desktop plugin
(`@bbmcp/core` `TOOLS`).

**Status:** implemented and tested (unit, in-memory SDK client, real-stdio SDK client, perf, eval).
Not published to npm yet: until it is, run the built file (`node packages/headless/dist/cli.js`)
instead of `npx -y blockbench-mcp-headless`. The package is ready to publish: `npm pack` in this
folder builds the sources, bundles them with esbuild into one dependency-free `bundle/cli.mjs` (the
same bundle as the Claude Code plugin) and adds the LICENSE; the tarball installs on its own with
Node >= 22.12 (`bin: blockbench-mcp-headless`, no `@bbmcp/core` needed: the core library is private).

## Quickstart
See the [root README](../../README.md) for client configs (Claude Code, Cursor, VS Code, Codex, Claude Desktop), the safety model and troubleshooting.

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install && npm run build
node packages/headless/dist/cli.js --root ./models          # stdio server
claude mcp add blockbench -- node /abs/path/packages/headless/dist/cli.js --root ./models
```
Once published: `npx -y blockbench-mcp-headless --root ./models` (Windows MCP configs:
`cmd /c npx -y blockbench-mcp-headless --root ./models`).

## Flags
| Flag | Meaning |
|---|---|
| `--root <dir>` | Required, repeatable. Realpath'd at startup; every read/write is confined to the roots (path guard: `..`, links, junctions, UNC/device paths, reserved names, ADS). The first is the primary root; see [Several roots](#several-roots). |
| `--read-only` | Refuse every write (WRITE_FORBIDDEN). |
| `--render-default none\|thumb\|sheet` | Image returned by `model_edit` when the call omits `render` (default `thumb`). |
| `--history-limit <n>` | Snapshots kept per model in `<its root>/.bbmcp/history` (default 20, 0 = off). |
| `--max-file-mb <n>` | Largest file read or written (default 32). |
| `--blockbench <path>` | Blockbench executable for `app_control open_in_desktop` (else `$BLOCKBENCH_PATH`, else the standard install paths). |
| `--allow-scripts` | Refused: `model_script` is phase 2. |
| `--help`, `--version` | |

## What it serves
- **Tools** (fixed order, annotations, `_meta`, output schemas from core): `model_list`,
  `model_create`, `model_inspect`, `model_edit`, `texture_edit`, `animation_edit`, `model_render`,
  `model_validate`, `model_convert`, `model_history`, `app_control`. Every model tool needs `file`
  (path relative to the root, `@name/...` for another root). `model_edit` returns a thumbnail by
  default; `animation_edit` saves the edited animations as a new revision and returns their tracks
  and 4 frames; `model_render` returns the image (posed with `animation` + `time`); `model_convert` writes inside the roots and returns `resource_link`s (plus a
  small preview for PNG); `bedrock_animation` exports `<model>.animation.json`, and its import adds
  the animations of `source` to the model `file` as a new revision (history snapshot first);
  `model_history` lists and reverts snapshots; `app_control` does `open_in_desktop` and
  `project_info` (desktop-only actions answer WRONG_MODE).
- **Resources:** `bbmodel://{+path}` (outline), `bbmodel://{+path}/textures/{name}` (PNG),
  `bbmcp://reference/java-block`, `bbmcp://reference/bedrock-entity`, `bbmcp://guide/style`.
- **Prompts:** `new-model` (subject, format), `review` (file), `animate` (file, motion),
  `texture-pass` (file, style).
- **Protocol:** SDK v2 `serveStdio`: 2026-07-28 for clients that negotiate it, 2025-11-25 otherwise.

## Files
| File | Role |
|---|---|
| `src/cli.ts` | bin entry: parses flags, builds the context, serves stdio |
| `src/options.ts` | flags, `--help` text |
| `src/index.ts` | `createHeadlessContext`, `createServer`, `startStdio` |
| `src/handlers.ts` | the ten tool handlers over the model store |
| `src/resources.ts`, `src/reference.ts` | resources, prompts, reference sheets, style guide |
| `src/launcher.ts` | finds and starts Blockbench (shell-less, detached) |
| `test/` | `stdio.test.ts` (spawns the built CLI, one and two roots), `handlers.test.ts`, `multi-root.test.ts`, `sdk-contract.test.ts`, `perf.test.ts` |
| `eval/round-trip.mjs` | round-trip eval (`npm run eval`), writes renders to `examples/renders/` |


## Several roots

`--root <dir>` can be given several times (`--root ./models --root D:\packs\props`). Single-root
behaviour and output are exactly as before: with one root nothing below applies (a leading `@` is an
ordinary file name, there is no prefix in results, the instructions are unchanged).

### Names and addressing
- **Names.** Each root is called by its folder basename (as typed, not the realpath), made unique
  ignoring case with `-2`, `-3`... in command-line order (`models`, `models-2`, ...). Characters
  that cannot be addressed (`\ / :`, control characters) become `_`; a drive root is `root`. The
  startup banner on stderr lists `@name=path`.
- **Primary root.** The first `--root`. A relative path resolves against it.
- **`@<name>/<relative path>`** addresses another root (the name is matched ignoring case; `@name`
  alone is the root folder). Extra separators after the name are ignored; the rest must be relative
  (`@b/C:\x` is INVALID_ARGUMENT). An unknown name is INVALID_ARGUMENT whose message lists
  `@main (primary), @other` and whose `candidates` holds the names.
- **Absolute paths** are accepted when they lie inside any root (after realpath).
- **`..` is normalized lexically**: `@b/../a/f.bbmodel` is the file `f.bbmodel` of the root whose
  folder it lands in, if any. No link is involved, so nothing is crossed.
- **Nested roots**: a file belongs to the DEEPEST root that contains its realpath, whichever way it was
  addressed (`outer` + `outer/inner`: `inner/f.bbmodel` typed against `outer` is `@inner/f.bbmodel`,
  with its history in `inner/.bbmcp`). Listing the outer root skips the inner root's folder, so a file
  is listed once.
- **Results** (every `file`, `written[].path`, model_list `file`, history, texts) are relative to the
  owning root and prefixed `@name/` unless it is the primary root, so an agent can pass them back
  unchanged. A primary-root path whose first segment starts with `@` is printed as `./@x/...`
  (and typed the same way) so that it cannot be confused with a root.
- A default `out` (export, import, PNG render) is derived from the model's own address, so it lands in
  the model's root. An explicit relative `out` follows the general rule (primary root): write
  `@name/...` to target another root.

### Guarantees, per root
Every guarantee of the single-root guard holds for every root (realpath containment, junction and
symlink escapes, UNC/device paths, reserved names, ADS, trailing dot/space, write extension allowlist,
`.bbmcp` private, external textures readable only inside some root). Containment compares CANONICAL
paths up to a separator, so a sibling folder sharing a root's name prefix (`models-extra` next to
`models`) and a case variant are never "inside". `--read-only` applies to all roots.

**Decision: links may not cross roots (safe default).** A path that goes through a link (symlink or
junction) leaving root A and landing in root B is refused with PATH_OUTSIDE_ROOT, "links may not
cross roots", and a hint to address the file as `@B/...`; links into an outside folder are refused
as before. Links that stay inside their own root still work. The guard walks the path one folder at
a time and canonicalizes each, so the spelling of the part before the link does not matter (an 8.3
short name such as `ALPHA_~1`, another case, an alias junction of an ancestor folder). It also
remembers the last root it was in across a link to an outside folder, so coming back into another
root through plain folders is refused too. The one deliberate exception is the same as with a single
root: a path that reaches a root only through a link living outside every root (and crosses no root
afterwards) is judged by where it lands. Why: a link planted in a folder one has write access to must not become a way
to reach another root the author never meant to expose through that folder.

### Store, listing, history
- One parse cache keyed by realpath (the same file reached by two addresses is one entry); one history
  folder per root, `<root>/.bbmcp/history`, keyed by the root-relative path (renaming or reordering roots
  does not orphan history; the same relative name in two roots has two histories).
- A model larger than the history byte cap (64 MiB) gets no snapshot; its older snapshots are kept.
  `model_history list` still lists the snapshots of a deleted model (no `revision`, a `note`), and
  `revert` writes the file back. About 2 s after start (never with `--read-only`) the server notes in
  the history of each model whose file is gone when it first found it missing, and removes that history
  once the model has been missing for more than 30 days (counted from that first start) and its newest
  snapshot is older than 30 days. Folders written by older versions, which do not record the model
  path, are left alone.
- `model_list` runs the glob per root against that root's relative paths and sorts by root (primary
  first), then path; the cursor is opaque and spans roots. A glob starting with `@name/` restricts to
  that root (`@name` alone = all its models). Links (and junctions) are never followed. When several
  roots are searched, a literal glob prefix that is a link leaving its root is skipped for that root; when
  one root is searched it is an error (PATH_OUTSIDE_ROOT), as with a single root.
- Resources `bbmodel://{+path}` take root addresses. **URI form:** the `@` must be percent-encoded,
  `bbmodel://%40other/mobs/fox.bbmodel` (that is what the resource list and the outlines emit), because
  URL parsing turns `bbmodel://@other/x` into the host `other`, silently dropping the `@` (it would then
  address `other/x` in the primary root).
- `app_control open_in_desktop` opens files of any root.
- **Instructions:** only with more than one root, the single-root sentence is replaced by the roots
  (`@main (primary), @other`, at most 12 named, then "+N more"), the `@name/` syntax, and the link rule;
  the whole text stays under 4000 characters (tested with 31 roots).

### Startup refusals
No root, an empty or missing root, a file as root, the same folder twice (also through a link or a case
variant), and a root inside another root's `.bbmcp` folder.

### Deviations from the original requirements
- `HeadlessOptions` keeps `root` (the primary) and adds `additionalRoots` (only when more than one
  `--root` was given), so single-root options are unchanged.
- `PathGuard` (core/node, additive) gained `roots`, `resolveReadIn`, `locate`, `toDisplay`,
  `rootByName`, `unknownRoot`; `createPathGuard` accepts one path or an array; `HistoryStore` takes the root
  it serves. See `packages/core/src/node/README.md`.
- The contract's `file` descriptions and model_list mention `@name/` since 0.2.0 (short hints; the
  full rules are in the server instructions when several roots are served).

Decisions: docs/DECISIONS.md, entries D-MULTIROOT-* (and D-INT-* for the first integration).
