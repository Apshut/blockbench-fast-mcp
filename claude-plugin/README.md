# Blockbench MCP — Claude Code plugin

This plugin lets Claude Code build Blockbench models. It contains:

- **The headless Blockbench MCP server** (stdio), already bundled into one file
  (`server/blockbench-mcp-headless.mjs`). It works on the `.bbmodel` files in your project's
  `models/` folder. It can inspect, edit, texture, render, validate, export and import them without
  Blockbench installed.
- **The `blockbench-modeling` skill.** It teaches Claude the fast tool loop (one batched edit, look
  at the returned image, validate, export) and the art direction for good-looking low-poly and voxel
  models: silhouette first, 16 px = 1 block, mirroring, small hue-shifted palettes, no pillow
  shading. It also has cheat sheets for Minecraft Java and Bedrock.
- **An optional entry for the desktop server.** The Blockbench desktop plugin can serve the same
  tools over HTTP. Claude then edits the project open in Blockbench, and each batch is one Ctrl+Z.

```
claude-plugin/
├── .claude-plugin/
│   ├── plugin.json            manifest (name: blockbench-mcp)
│   ├── marketplace.json       local marketplace: this folder is both marketplace and plugin
│   └── icon.png               512 px render of examples/models/iron_lantern.bbmodel
├── .mcp.json                  the headless server (stdio)
├── mcp-desktop.example.json   optional desktop HTTP entry (not active by default)
├── server/
│   ├── launch.mjs             creates the model root if needed, then starts the server
│   └── blockbench-mcp-headless.mjs   bundled server (generated, see "Build")
├── scripts/build-server.mjs   rebuilds the bundle from packages/headless
└── skills/blockbench-modeling/
    ├── SKILL.md
    └── references/            tools.md, formats.md, art-direction.md, examples.md
```

## Requirements

- Claude Code with plugin support. This plugin was checked with v2.1.321:
  `claude plugin validate` passes, and `claude mcp list` shows the server as connected.
- **Node.js 22.12 or later on `PATH`.** The server runs as `node <file>`. Nothing is installed at
  run time and no native module is used.

## Build (until the server is published on npm)

The bundle is generated from the monorepo. Run this from the repository root after changing any
server code:

```sh
npm install            # Windows/CI: set ELECTRON_SKIP_BINARY_DOWNLOAD=1 first
npm run build
node claude-plugin/scripts/build-server.mjs
```

## Install

Pick one of these options:

**A. Try it for one session.** Nothing is installed:
```sh
cd your-project
claude --plugin-dir /path/to/repo/claude-plugin
```

**B. Install it from the local marketplace.** This folder is also a marketplace named
`blockbench-mcp-local`:
```sh
claude plugin marketplace add /path/to/repo/claude-plugin
claude plugin install blockbench-mcp@blockbench-mcp-local
```
You can also run `/plugin marketplace add /path/to/repo/claude-plugin` inside Claude Code and then
install from `/plugin`. Claude Code copies the plugin into its plugin cache. After you rebuild the
bundle, update the plugin from `/plugin` so the cache gets the new files.

**C. Install it from GitHub (no clone).** The repository root holds a marketplace named
`blockbench-fast-mcp` (`.claude-plugin/marketplace.json`, entry `"source": "./claude-plugin"`):
```sh
claude plugin marketplace add Apshut/blockbench-fast-mcp
claude plugin install blockbench-mcp@blockbench-fast-mcp
```
The bundled server is inside `claude-plugin/`, so it is copied with the plugin. Users need Node.js
22.12 or newer, but no npm install and no build. When a newer version is published (its
`plugin.json` version changes), `claude plugin update blockbench-mcp@blockbench-fast-mcp` installs it.

After you install it, `claude mcp list` should show the server as connected:
```
plugin:blockbench-mcp:blockbench: node .../claude-plugin/server/launch.mjs --root ./models - ✔ Connected
```

## Where models live

`.mcp.json` starts the server with `--root ${CLAUDE_PROJECT_DIR:-.}/models`. The server can only
read and write inside `<your project>/models`. The launcher creates that folder on first start,
because the server itself refuses a root that does not exist. Exports (`.json`, `.geo.json`,
`.animation.json`, `.png`) are written next to the models. Revision snapshots go to `models/.bbmcp/history/`; add that
folder to `.gitignore`.

To change the root or add flags, edit `args` in `.mcp.json`. `node server/launch.mjs --help`
lists every flag. Useful ones:
- `--root <dir>` again for more folders (for example a resource pack next to the project): the
  first stays the primary root, the others are addressed as `@<folder name>/path`. The launcher
  creates only the first root when it is missing; the others must exist.
- `--read-only`
- `--render-default none|thumb|sheet` (the image that `model_edit` returns)
- `--history-limit <n>`
- `--blockbench <path>` (for `app_control open_in_desktop`; `BLOCKBENCH_PATH` works too)

### How the server is launched, and the alternatives

The default entry runs `node` on a file inside the plugin:
```json
{ "mcpServers": { "blockbench": {
    "command": "node",
    "args": ["${CLAUDE_PLUGIN_ROOT}/server/launch.mjs", "--root", "${CLAUDE_PROJECT_DIR:-.}/models"] } } }
```
This is the most robust choice:
- It needs no network, no npm registry and no global install.
- It needs no `cmd /c` wrapper on Windows, because `node` is a real executable there, unlike
  `npx.cmd`.
- It survives the copy into the plugin cache.

Claude Code substitutes `${CLAUDE_PLUGIN_ROOT}` with forward slashes on Windows. Node accepts them.

Alternatives:
1. **A local checkout instead of the bundle.** Set `BBMCP_HEADLESS_CLI` to
   `/path/to/repo/packages/headless/dist/cli.js` in the environment Claude Code starts from. The
   launcher then runs that file instead, which is handy while you develop the server.
2. **The npm package, once it is published.** Replace the entry with
   `"command": "npx", "args": ["-y", "blockbench-mcp-headless", "--root", "${CLAUDE_PROJECT_DIR:-.}/models"]`.
   On native Windows, use `"command": "cmd", "args": ["/c", "npx", "-y", "blockbench-mcp-headless", ...]`,
   because `npx` is a `.cmd` batch file that cannot be spawned directly. This option downloads the
   package on first use, and the root folder must already exist.
3. **No plugin.** Put the same entry in a project `.mcp.json`, with an absolute path to `launch.mjs`
   or `cli.js`. Keep the `:-.` default: Claude Code only sets `CLAUDE_PROJECT_DIR` in the server's
   environment.

## Optional: the Blockbench desktop server (HTTP)

The Blockbench desktop plugin (`packages/plugin`, bundled as `blockbench_mcp.js`) serves the same
eleven tools at `http://127.0.0.1:37425/mcp` (default port). It requires
`Authorization: Bearer <token>` by default, and the token is shown in the plugin's panel. The panel's
"Copy config" button produces the exact command. Two ways to connect Claude Code:

```sh
claude mcp add --transport http blockbench-desktop http://127.0.0.1:37425/mcp \
  --header "Authorization: Bearer <token>"
```

You can also merge `mcp-desktop.example.json` into your project's `.mcp.json` and keep the token out
of the file:
```json
{ "mcpServers": { "blockbench-desktop": {
    "type": "http",
    "url": "http://127.0.0.1:${BLOCKBENCH_MCP_PORT:-37425}/mcp",
    "headers": { "Authorization": "Bearer ${BLOCKBENCH_MCP_TOKEN}" } } } }
```
Set `BLOCKBENCH_MCP_TOKEN` (and `BLOCKBENCH_MCP_PORT` if you changed the port) before you start
Claude Code.

The entry is not active in the plugin by default. While Blockbench is closed it would show up as a
failed server in every session. JSON has no comments, so the entry is kept in its own file. Both
servers can be enabled together because Claude Code namespaces their tools. Tell Claude which one to
use: "in Blockbench" means the desktop server, "the file models/x.bbmodel" means the headless one.

## Using it

Ask for a model in plain words. The skill loads automatically, or you can invoke it as
`/blockbench-mcp:blockbench-modeling`. For example:

> Make a Minecraft Java lantern block, 16x16 texture, wrought-iron cage with a warm flame. Export it.

> Model a small fox kit as a Bedrock entity with a 64x32 skin, hand-painted, then export the geometry.

> Give the fox a looping walk cycle and a tail wag, show me the frames, then export the animations.

Claude should:
1. create the model;
2. paint a planned texture atlas in one `texture_edit` call;
3. build the whole shape in one `model_edit` call (`add_tree` + `mirror`), with a 4-view sheet in
   the result;
4. review a silhouette sheet and `model_validate` in one turn;
5. export with `model_convert`.

For an animation it should key the bones in one `animation_edit` call (`copy_keyframes` with an
offset and `mirror` for the opposite legs), look at the 4 frames it returns, check a pose with
`model_render` `animation` + `time`, and export with `model_convert` `bedrock_animation`.

The server's MCP prompts `new-model`, `review`, `animate` and `texture-pass` also appear in the `/` menu.
See `examples/WALKTHROUGH.md` in the repository for complete runs with renders.

To allow the server's tools without a prompt each time, add them to `permissions.allow`. Check the
exact tool names in `/mcp`. For a plugin server they are prefixed with the plugin and server names.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `server not found: .../blockbench-mcp-headless.mjs` on stderr | Build the bundle (see "Build"), or set `BBMCP_HEADLESS_CLI`. |
| Server fails at once, `node` not found | Install Node 22.12+ and make sure `node` is on the `PATH` Claude Code sees. |
| `Root folder ... does not exist` | Happens only with the npx alternative. Create the folder, or use the default launcher. |
| Desktop server fails with 401 or 403 | Use the current token from the plugin panel. Browser-based clients are rejected on purpose (no `Origin` header is accepted). |
