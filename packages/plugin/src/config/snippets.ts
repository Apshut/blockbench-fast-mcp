/**
 * "Copy config" snippets for each MCP client, built from the live URL and token. Formats checked
 * against each client's documentation on 2026-12-07 (links in ../../README.md, "Client config").
 */

export interface SnippetInput {
  /** Endpoint, e.g. "http://127.0.0.1:37425/mcp". */
  url: string;
  /** Bearer token, or undefined when the server does not require one. */
  token: string | undefined;
  /** Server name in the client config. Default "blockbench". */
  name?: string;
}

export interface ClientSnippet {
  id: 'claude-code-cli' | 'claude-code-json' | 'cursor' | 'vscode' | 'codex' | 'claude-desktop';
  /** Button label. */
  label: string;
  language: 'shell' | 'json' | 'toml';
  /** Where the snippet goes, shown under the button. */
  where: string;
  text: string;
}

/** Builds every client snippet, in the order the panel shows them. */
export function buildClientSnippets(input: SnippetInput): ClientSnippet[] {
  const name = input.name ?? 'blockbench';
  const auth = input.token === undefined ? undefined : `Bearer ${input.token}`;
  const headers = auth === undefined ? {} : { headers: { Authorization: auth } };
  const json = (servers: Record<string, unknown>, key = 'mcpServers') => JSON.stringify({ [key]: { [name]: servers } }, null, 2);

  return [
    {
      id: 'claude-code-cli',
      label: 'Claude Code (command)',
      language: 'shell',
      where: 'Run in a terminal. The default local scope keeps the token out of shared files (--scope project would write it into .mcp.json).',
      text:
        `claude mcp add --transport http ${shellQuote(name)} ${shellQuote(input.url)}` +
        (auth === undefined ? '' : ` --header ${shellQuote(`Authorization: ${auth}`)}`),
    },
    {
      id: 'claude-code-json',
      label: 'Claude Code (.mcp.json)',
      language: 'json',
      where: '.mcp.json at the project root ("type": "http" is required). It holds the token: do not commit it (prefer the command above).',
      text: json({ type: 'http', url: input.url, ...headers }),
    },
    {
      id: 'cursor',
      label: 'Cursor',
      language: 'json',
      where: '~/.cursor/mcp.json (or .cursor/mcp.json in the project, not committed). Cursor also accepts "Authorization": "Bearer ${env:BLOCKBENCH_MCP_TOKEN}" to keep the token in an environment variable.',
      text: json({ url: input.url, ...headers }),
    },
    {
      id: 'vscode',
      label: 'VS Code',
      language: 'json',
      where: '.mcp.json at the workspace root (the portable format VS Code recommends over .vscode/mcp.json). It holds the token: do not commit it; VS Code docs advise against literal credentials in shared files.',
      text: json({ type: 'http', url: input.url, ...headers }),
    },
    {
      id: 'codex',
      label: 'Codex',
      language: 'toml',
      where: '~/.codex/config.toml (or .codex/config.toml in a trusted project, not committed). To keep the token out of the file, use bearer_token_env_var = "BLOCKBENCH_MCP_TOKEN" instead of http_headers.',
      text:
        `[mcp_servers.${tomlKey(name)}]\nurl = ${tomlString(input.url)}` +
        (auth === undefined ? '' : `\nhttp_headers = { "Authorization" = ${tomlString(auth)} }`),
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      language: 'json',
      where:
        'claude_desktop_config.json (Settings > Developer > Edit Config). Claude Desktop starts local servers as commands, so the mcp-remote bridge (Node.js required) forwards to this HTTP endpoint.',
      text: json({
        command: 'npx',
        args: ['-y', 'mcp-remote', input.url, '--allow-http', ...(auth === undefined ? [] : ['--header', 'Authorization:${AUTH_HEADER}'])],
        ...(auth === undefined ? {} : { env: { AUTH_HEADER: auth } }),
      }),
    },
  ];
}

/** Quotes for POSIX shells and PowerShell alike when the value has no quotes in it. */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@-]+$/.test(value)) return value;
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}

function tomlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}
