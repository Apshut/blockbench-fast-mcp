# Blockbench MCP

Let an AI agent (Claude Code, Cursor, VS Code, Codex, Claude Desktop) build, texture, render,
validate and export [Blockbench](https://www.blockbench.net/) models through
[MCP](https://modelcontextprotocol.io/). Two modes, one tool contract:

| Mode | What it is | Transport |
|---|---|---|
| **Headless** | `blockbench-mcp-headless`: works on `.bbmodel` files inside a folder you choose, no Blockbench needed | stdio |
| **Desktop** | `blockbench_mcp.js`: a Blockbench 5 plugin that works on the project open in the editor | Streamable HTTP on `127.0.0.1` |

Status: version 0.2.0, released on GitHub: the Claude Code plugin installs from this repository
(no clone), and the Blockbench plugin file `blockbench_mcp.js` is attached to the
[latest release](https://github.com/Apshut/blockbench-fast-mcp/releases/latest). Not on npm yet:
other MCP clients run the headless server from a clone (`npm pack` in `packages/headless` already
produces a self-contained tarball: one bundled file, no dependencies, Node >= 22.12). The desktop plugin was run in Blockbench 5.2.4 on Windows, including the main paths of the 0.2.0
WebGL renderer and animation import; several items of the
[manual checklist](packages/plugin/MANUAL_TEST.md) (fallback modes, billboards, forced failures,
bezier keyframes) are still to run. Animation authoring and posed renders were checked in Blockbench
5.2.4 on 2026-12-08 (section 8 of the checklist). What is new:
[CHANGELOG](CHANGELOG.md).

## Why it is built for agents

The goal is few model turns from idea to a valid, good-looking model.

- **Batched, atomic edits.** `model_edit` takes a list of ops that all succeed or none do.
  `add_tree` builds nested groups and cubes in one op (`mirror: "x"` makes the symmetric half), and
  later ops reference earlier ones with `$labels`, so there is no "create, read the id, use it" chain.
  A failure names the failing op index and close matches.
- **The agent sees its work.** Every `model_edit` result carries a small rendered image by default,
  and `model_render` makes one labeled contact sheet (front, right, top, iso) in a single image. On
  desktop the images come from Blockbench's own WebGL renderer (hidden preview, the user's view is
  untouched), with the same framing as headless.
- **Texturing in a few calls.** `texture_edit` paints exact pixel art from palette rows and builds
  hue-shifted colour ramps, with an enlarged preview and optional UV overlay.
- **Validation that fixes itself.** `model_validate` checks Minecraft Java and Bedrock rules plus
  quality lints; when possible, an issue carries `suggested_ops` that go straight into `model_edit` (or
  `suggested_texture_ops` for `texture_edit`, as for the Java particle texture).
- **Animation in plain words.** `animation_edit` creates animations and keys bones (rotation,
  position, scale; linear, catmullrom or step; Molang allowed) in one atomic batch;
  `copy_keyframes` with a time offset and `mirror` turns one leg into a whole walk cycle. The
  result shows 4 frames of the motion, and `model_render` with `animation` + `time` poses the model
  at any moment (Blockbench's own interpolation; on desktop, its own renderer). One undo step on
  desktop.
- **Bedrock animations in and out.** `model_convert` exports a model's animations as a Bedrock
  `.animation.json` and imports one into an existing model (bones matched by name; one undo step on
  desktop). `model_inspect` lists the animations (detail `"animations"`: every keyframe); lints
  check them.
- **Several folders at once (headless).** Repeat `--root`; other roots are addressed as
  `@name/path`, each with the same confinement and its own history.
- **No session state.** State lives in files (headless) or in the open project (desktop). Mutating
  results return a `revision`; pass it as `if_revision` to guard against concurrent edits.
- **Desktop edits are undoable.** One `model_edit` call is one Ctrl+Z.

## Quickstart: Claude Code plugin (1 minute)

Requires Node.js 22.12 or newer (the plugin starts the bundled headless server with `node`). No
clone, no npm install:

```sh
claude plugin marketplace add Apshut/blockbench-fast-mcp
claude plugin install blockbench-mcp@blockbench-fast-mcp
```

Inside Claude Code, `/plugin marketplace add Apshut/blockbench-fast-mcp` then `/plugin` does the
same. The plugin brings the headless server (models live in `<your project>/models`) and the
`blockbench-modeling` skill; see [claude-plugin/README.md](claude-plugin/README.md).

## Quickstart: headless (2 minutes)

For other MCP clients, or to run from source. Requires Node.js 22.12 or newer.

```sh
# from a clone
git clone <this repository> blockbench-mcp && cd blockbench-mcp
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install     # blockbench-types pulls in electron; only its types are used
npm run build
mkdir models                                     # the folder the agent may read and write

# register with Claude Code (use absolute paths)
claude mcp add --transport stdio blockbench -- node /abs/path/to/blockbench-mcp/packages/headless/dist/cli.js --root /abs/path/to/models
```

PowerShell: `$env:ELECTRON_SKIP_BINARY_DOWNLOAD = "1"; npm install`. Windows paths in the
`claude mcp add` command look like `C:\path\to\...\dist\cli.js`.

Check it: `claude mcp list`, then ask Claude: "Create a 16x16 Java lantern block in lantern.bbmodel."

**Several folders.** Repeat `--root` (the first is the primary root):

```sh
claude mcp add --transport stdio blockbench -- node /abs/path/to/blockbench-mcp/packages/headless/dist/cli.js --root /abs/models --root /abs/packs/props
```

Paths are relative to the primary root (`blocks/lantern.bbmodel`); another root is addressed by
its folder name: `@props/chair.bbmodel`. Results and `model_list` print paths in that same form,
so the agent passes them back unchanged; absolute paths inside any root work too. Each root keeps
its own `.bbmcp/history`, `--read-only` applies to all of them, and a link from one root into
another is refused. Same-named folders become `@models`, `@models-2`. In resource URIs write the
`@` as `%40` (`bbmodel://%40props/chair.bbmodel`). Details: [headless README](packages/headless/README.md#several-roots).

**After publishing (not available yet):**

```sh
claude mcp add --transport stdio blockbench -- npx -y blockbench-mcp-headless --root /abs/path/to/models
```

## Quickstart: desktop (Blockbench 5)

> Tested once in a running Blockbench 5.2.4 on Windows: install from file, the network permission
> prompt, the Tools > Blockbench MCP panel, a Claude Code connection, the 10 tools of 0.2.0 over HTTP (`animation_edit`, the eleventh, came later), and
> Ctrl+Z/Ctrl+Y undoing and redoing one MCP batch per step. Install from URL is not tested yet.
> In Blockbench 5.2.4, Ctrl+J does not reload file plugins: use
> File > Plugins, right-click Blockbench MCP > Reload.

1. Download `blockbench_mcp.js` from the
   [latest release](https://github.com/Apshut/blockbench-fast-mcp/releases/latest). From a clone,
   `npm run build` produces the same file at `packages/plugin/dist/blockbench_mcp.js`.
2. In Blockbench 5 (desktop app): **File > Plugins**, then **Load Plugin from File**, and pick that file.
   **Load Plugin from URL** with
   `https://github.com/Apshut/blockbench-fast-mcp/releases/latest/download/blockbench_mcp.js` should
   work too (Blockbench requires an https URL), but it is not tested yet.
3. Blockbench asks for network permission (the plugin needs Node's `net` module to listen on
   localhost). Choose **Always allow** to avoid being asked again.
4. Open **Tools > Blockbench MCP**. The dialog shows the URL (`http://127.0.0.1:37425/mcp` by
   default), the access token, one **Copy config** button per client, and an activity log with Start
   and Stop. Settings are under **File > Preferences > Settings > Blockbench MCP**.
5. Click **Claude Code (command)**, paste it into a terminal. It looks like:

```sh
claude mcp add --transport http blockbench http://127.0.0.1:37425/mcp --header "Authorization: Bearer <token>"
```

6. Optional: set **Export folder** in the settings. Exports, "save as", PNG and animation imports
   and reference images are confined to that folder and are disabled until it is set.
7. Optional: **Renderer** (same settings page). "Blockbench" (default) draws model images with
   Blockbench's own WebGL renderer in a hidden preview; "Software" uses the core renderer, the same
   as headless. Calls that need `silhouette`, `labels`, `bounds` or `compare`, dry runs, and
   Animate/Display mode or a non-textured view mode use the software renderer automatically, and a
   failed WebGL render falls back to it (recorded in the `blockbench_mcp.diagnostics` localStorage
   entry). Every image result names its renderer.

## Client configuration

Replace `<abs>` with absolute paths. Use the **Copy config** buttons for desktop mode: they fill in
the live URL and token. Formats were checked against each client's docs on 2026-12-07.

### Headless (stdio)

**Claude Code** ([docs](https://code.claude.com/docs/en/mcp)): the command above, or `.mcp.json` in the project:

```json
{
  "mcpServers": {
    "blockbench": {
      "command": "node",
      "args": ["<abs>/packages/headless/dist/cli.js", "--root", "<abs>/models"]
    }
  }
}
```

Add `--scope user` or `--scope project` to `claude mcp add` to change the scope (default `local`).
Because these configs call `node` with an absolute path, no `npx` wrapper is needed. After
publishing, with `npx`: some Windows setups cannot start `npx` directly as a stdio command; if the
server fails to connect there, use `"command": "cmd", "args": ["/c", "npx", "-y", "blockbench-mcp-headless", "--root", "<dir>"]`
(this is what the server's `--help` recommends; the current Claude Code docs do not mention it, so
treat it as a fallback).

**Cursor** ([docs](https://cursor.com/docs/context/mcp)): `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for all projects:

```json
{
  "mcpServers": {
    "blockbench": {
      "command": "node",
      "args": ["<abs>/packages/headless/dist/cli.js", "--root", "<abs>/models"]
    }
  }
}
```

**VS Code** ([docs](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)): `.mcp.json` at the workspace root (the portable format the docs recommend for new setups):

```json
{
  "mcpServers": {
    "blockbench": {
      "type": "stdio",
      "command": "node",
      "args": ["<abs>/packages/headless/dist/cli.js", "--root", "<abs>/models"]
    }
  }
}
```

**Codex** ([docs](https://developers.openai.com/codex/mcp)): `~/.codex/config.toml` (or `.codex/config.toml` in a trusted project), or `codex mcp add blockbench -- node <abs>/packages/headless/dist/cli.js --root <abs>/models`:

```toml
[mcp_servers.blockbench]
command = "node"
args = ["<abs>/packages/headless/dist/cli.js", "--root", "<abs>/models"]
```

**Claude Desktop** ([docs](https://modelcontextprotocol.io/docs/develop/connect-local-servers)): `claude_desktop_config.json` (**Settings > Developer > Edit Config**; `%APPDATA%\Claude\` on Windows, `~/Library/Application Support/Claude/` on macOS). Restart the app afterwards. Use absolute paths; on Windows double the backslashes in JSON.

```json
{
  "mcpServers": {
    "blockbench": {
      "command": "node",
      "args": ["<abs>/packages/headless/dist/cli.js", "--root", "<abs>/models"]
    }
  }
}
```

### Desktop (HTTP, port 37425 by default)

Replace `<token>` with the token from the Blockbench MCP dialog (or drop the headers if you turned
**Require token** off).

**Claude Code**: the command above, or `.mcp.json` (`"type": "http"` is required for URL entries):

```json
{
  "mcpServers": {
    "blockbench": {
      "type": "http",
      "url": "http://127.0.0.1:37425/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

**Cursor**: `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "blockbench": {
      "url": "http://127.0.0.1:37425/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

**VS Code**: `.mcp.json` at the workspace root:

```json
{
  "mcpServers": {
    "blockbench": {
      "type": "http",
      "url": "http://127.0.0.1:37425/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

**Codex**: `~/.codex/config.toml`:

```toml
[mcp_servers.blockbench]
url = "http://127.0.0.1:37425/mcp"
http_headers = { "Authorization" = "Bearer <token>" }
```

**Claude Desktop** starts local commands, so it needs the [`mcp-remote`](https://github.com/geelen/mcp-remote) bridge (Node.js required). The token goes in `env` because spaces in `args` break on Windows:

```json
{
  "mcpServers": {
    "blockbench": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://127.0.0.1:37425/mcp", "--allow-http", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer <token>" }
    }
  }
}
```

## Tools

Eleven tools, listed in this fixed order, the same in both modes.

| Tool | Purpose | Headless | Desktop |
|---|---|---|---|
| `model_list` | List `.bbmodel` files under the root(s) / list open projects | files (`glob`, paginated, `@name/` prefix per root) | open projects |
| `model_create` | New model from a template: `java_block`, `java_item`, `bedrock_entity`, `generic` | writes `file` | opens a new project tab (optional `file`) |
| `model_inspect` | Summary, compact outline (`name #id from→to rot pivot tex`) or full JSON; path glob, paging; lists animations, or every keyframe (detail `"animations"`) | yes | yes |
| `model_edit` | Atomic batch of ops, `dry_run`, `if_revision`, lint warnings, image | yes | yes, one undo step |
| `texture_edit` | Atomic batch of texture ops with enlarged preview and optional UV overlay | yes | yes |
| `animation_edit` | Atomic batch of animation ops (create/update/delete animations; set, remove, copy keyframes per bone channel); returns the tracks and 4 frames | yes | yes, one undo step |
| `model_render` | Views or one labeled sheet; silhouette, highlight, UV view, reference image, compare with previous, animation poses (`animation`, `time`). Never writes files | software renderer | Blockbench WebGL renderer (bones posed for the capture), software fallback |
| `model_validate` | Java block/item and Bedrock entity rules plus lints, `suggested_ops` | yes | yes |
| `model_convert` | Export Java block/item JSON, Bedrock geometry, Bedrock animations, PNG; import Java / Bedrock geometry into a new model, Bedrock animations into an existing one; lists lossy steps | inside the roots | inside export folder; animation import = one undo step |
| `model_history` | List or revert revisions | snapshots in `<root>/.bbmcp/history` | Blockbench undo stack |
| `app_control` | `project_info`, `select`, `frame`, `save`, `save_as`; headless: `open_in_desktop` | partial | full |

Actions that make no sense in a mode return a `WRONG_MODE` error that names the alternative.
Headless also serves resources (`bbmodel://{+path}` outline, `bbmodel://{+path}/textures/{name}` PNG,
`bbmcp://reference/java-block`, `bbmcp://reference/bedrock-entity`, `bbmcp://guide/style`) and
prompts (`new-model`, `review`, `animate`, `texture-pass`).

Units are Blockbench pixels, 16 px = 1 block; rotations in degrees; +Y up, north = -Z.

## Example session

A prompt: "Make a small stone lantern block, check it, and export it for Java."

1. `model_create` `{ "file": "lantern.bbmodel", "template": "java_block" }` returns the outline and a revision.
2. `model_edit` with one batch (the result includes an image); it first deletes the template's
   full-block cube "block", which would hide the lantern:

```json
{
  "file": "lantern.bbmodel",
  "ops": [
    { "op": "delete", "target": "block" },
    { "op": "add_tree", "nodes": [
      { "group": "lantern", "children": [
        { "cube": "base","from": [5, 0, 5],  "size": [6, 2, 6], "texture": "lantern" },
        { "cube": "body",  "from": [6, 2, 6],  "size": [4, 6, 4], "texture": "lantern" },
        { "cube": "cap",   "from": [5, 8, 5],  "size": [6, 2, 6], "texture": "lantern" }
      ] }
    ] }
  ]
}
```

3. `texture_edit` paints it with `pixels` rows or a `ramp`, and returns an enlarged preview.
4. `model_validate` reports issues; `suggested_ops` are pasted into `model_edit`.
5. `model_convert` `{ "file": "lantern.bbmodel", "format": "java_block" }` writes the JSON and PNGs
   and lists anything lossy.

Animations (Bedrock entity or generic model; bones are groups). A prompt: "Give the fox a walk
cycle." One `animation_edit` batch:

```json
{
  "file": "fox.bbmodel",
  "ops": [
    { "op": "create_animation", "name": "animation.fox.walk", "loop": "loop", "length": 1 },
    { "op": "set_keyframes", "bone": "leg_front_l", "rotation": [
      { "time": 0, "value": [25, 0, 0] }, { "time": 0.5, "value": [-25, 0, 0] }, { "time": 1, "value": [25, 0, 0] } ] },
    { "op": "copy_keyframes", "from": "leg_front_l", "to": "leg_back_r" },
    { "op": "copy_keyframes", "from": "leg_front_l", "to": ["leg_front_r", "leg_back_l"], "offset": 0.5 },
    { "op": "set_keyframes", "bone": "tail", "interpolation": "catmullrom", "rotation": [
      { "time": 0, "value": [0, -12, 0] }, { "time": 0.5, "value": [0, 12, 0] }, { "time": 1, "value": [0, -12, 0] } ] }
  ]
}
```

Rotation values are degrees added to the bone's rest rotation (around its pivot), position values
px, scale values factors. The result lists the tracks and shows 4 frames; `model_render`
`{ "file": "fox.bbmodel", "animation": "walk", "time": [0, 0.25, 0.5, 0.75], "views": ["right"] }`
draws any pose. `model_convert` `{ "file": "fox.bbmodel", "format": "bedrock_animation" }`
writes `fox.animation.json`; `{ "action": "import", "format": "bedrock_animation", "file": "fox.bbmodel",
"source": "walk.animation.json" }` adds the file's animations to `fox.bbmodel` (a same-named animation
is replaced; `"animation_mode": "add"` keeps both; `"animations": [...]` picks some).

Rendered examples are in [`examples/renders/`](examples/renders/) (written by `npm run eval` and
by the scripts of [`examples/WALKTHROUGH.md`](examples/WALKTHROUGH.md)).

## Safety model

**Headless**
- `--root <dir>` is required (repeatable) and resolved with `realpath` at startup. Every read and
  write goes through a path guard: `..` escapes, symlinks, junctions, UNC and device paths, reserved
  Windows names and alternate data streams are rejected (`PATH_OUTSIDE_ROOT`). With several roots
  every guarantee holds per root, and a link from one root into another is refused too.
- `--read-only` refuses every write (`WRITE_FORBIDDEN`): `model_edit`, `texture_edit`, `animation_edit`, exports, history revert.
- Paths are compared exactly after `realpath` (a sibling folder that differs only in case is outside).
  The history folder `<root>/.bbmcp` refuses links anywhere inside it.
- Saves are atomic, history snapshots keep the previous revisions, files above `--max-file-mb` are refused.
- PNG decoding is bounded (dimension cap, a single IHDR chunk, and interlaced data may not inflate
  past its declared size), and one call decodes at most 64 megapixels of textures in all (a
  picture shared by several textures once); texture coordinates and names are bounded in the tool
  schemas.
- Calls that change the same file run one after another, so parallel edits do not conflict.
- stdout carries the MCP protocol only; diagnostics go to stderr.
- `--allow-scripts` is refused: sandboxed scripting is a phase-2 feature.

**Desktop**
- The server binds `127.0.0.1` only. The `Host` header must be `127.0.0.1`, `localhost` or `[::1]` on
  the bound port (DNS rebinding protection).
- Any `Origin` header is rejected with 403, even from localhost: native MCP clients do not send one,
  web pages always do. No CORS headers are sent. (The MCP Inspector must connect through its proxy,
  not in direct browser mode.)
- A bearer token (256 random bits, generated on first run) is required by default, compared in
  constant time. Missing or wrong token: 401. Turn **Require token** off only for local experiments.
- Request bodies over 4 MiB, heads over 16 KiB and more than 64 connections are refused. A request
  head must arrive within 10 s; chunked bodies are parsed linearly with capped framing and trailers.
- File access (exports, projects saved by `model_create`, imports and "save as", PNG imports,
  reference images) is limited to the **Export folder** and goes through Blockbench's own permission
  prompt. Links or junctions inside that folder are refused, also when reached through another name
  of a folder (a Windows 8.3 short name such as `LONGJU~1`), and every write is atomic (temp file,
  then rename). The one exception is `app_control save`: like Ctrl+S, it writes the project back to
  its own file through Blockbench (that path was chosen by the user, or by one of the confined
  saves above). Windows lists OneDrive files as links too, so keep the export folder outside
  OneDrive (see Troubleshooting).
- The **Copy config** snippets contain the token: keep files that hold it out of version control
  (the panel says where each one goes and how to use an environment variable instead).

## Troubleshooting

- **Windows: server does not start from npx.** Run it with `node <abs>\packages\headless\dist\cli.js`,
  or wrap npx in `cmd /c` (see above). Paths in JSON need doubled backslashes. Use absolute paths.
- **`--root` error at startup.** The folder must exist; the CLI exits with code 1 and prints the reason
  on stderr. Exit code 2 means a usage error (unknown flag, missing value).
- **Port in use (desktop).** One Blockbench window serves at a time: every window runs its own copy
  of the plugin, and starting Blockbench again while it runs opens another window. A window that
  finds the port taken says "Port 37425 is in use, probably by another Blockbench window".
  **Start server** in its dialog moves the server to that window, and so does reloading the plugin
  there. "Port 37425 is still in use" means another program holds the port, or a window runs an
  older Blockbench MCP (reload the plugin in that window or close it). Otherwise change **Port**
  (1024-65535) and re-copy the config.
- **401 Unauthorized.** The client's token is missing or stale. Copy the config again from the dialog
  (regenerating the token invalidates every configured client).
- **403 Forbidden.** Wrong `Host`, or the client sent an `Origin` header (a browser page, or the MCP
  Inspector in direct mode).
- **Blockbench shows a permission prompt for network access.** Expected: the plugin needs Node's
  `net` module. Choose **Always allow**. If you denied it, reload the plugin. A second prompt asks
  for folder access on the first export.
- **Exports fail on desktop.** Set **Export folder** to an absolute path first.
- **Desktop: "... which Windows lists as a link" inside the export folder.** The path goes through a
  junction or symbolic link, or through a OneDrive file or folder (an export folder inside a
  OneDrive-synced folder): Windows lists OneDrive Files On-Demand files and folders as links, and the
  plugin cannot tell them apart from junctions, so it refuses them. Only new files placed directly
  in the export folder pass, until OneDrive syncs them. Choose an export folder outside OneDrive.
- **`PATH_OUTSIDE_ROOT`.** The path resolved outside `--root` (or the export folder). Use a path relative to the root, or
  `@name/...` for another root. "links may not cross roots": address the file through its own root (`@name/...`).
- **Desktop image says `renderer: software (...)`.** Expected for silhouette/labels/bounds/compare, dry runs,
  Animate/Display mode or a non-textured view mode; the reason is in the text. A WebGL failure is also
  recorded in `localStorage` `blockbench_mcp.diagnostics` (step `render`).
- **`open_in_desktop` cannot find Blockbench.** Pass `--blockbench <path-to-exe>` or set `BLOCKBENCH_PATH`.
- **Image not shown.** Some clients ignore image results; pass `render: "none"` and use
  `model_render` or export a PNG with `model_convert` format `png`.

## Development

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install
npm run typecheck    # tsc -b, includes the test projects
npm test             # tsc -b, all tests, then the perf budgets one file at a time
npm run test:unit    # vitest only
npm run build        # tsc -b + plugin bundle
npm run eval         # round-trip eval on the built headless CLI (writes examples/renders/)
```

Details and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/DECISIONS.md](docs/DECISIONS.md),
[docs/SOURCES.md](docs/SOURCES.md), [headless README](packages/headless/README.md),
[plugin README](packages/plugin/README.md), [CHANGELOG](CHANGELOG.md).

## Project layout

```
packages/
  core/      @bbmcp/core: bbmodel parser, document model, ops, renderer, textures, validation,
             converters, tool contract (pure library; Node-only code in src/node)
  headless/  blockbench-mcp-headless: stdio server CLI
  plugin/    @bbmcp/plugin: Blockbench 5 plugin, bundled to dist/blockbench_mcp.js
docs/        architecture, decisions, sources
examples/    rendered eval output
.github/     CI (Windows, macOS, Ubuntu on Node 22)
```

## License

[MIT](LICENSE)
