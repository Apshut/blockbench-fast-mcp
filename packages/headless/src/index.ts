/**
 * blockbench-mcp-headless: stdio MCP server built on @bbmcp/core. See ../README.md.
 *
 * `createHeadlessContext(options)` resolves the root (realpath) and builds the path guard and model
 * store once per process; `createServer(ctx)` builds one McpServer with the shared tool contract,
 * resources and prompts; `startStdio(ctx)` serves it with the SDK v2 `serveStdio` (2026-07-28
 * stateless requests, plus the default 2025-era fallback for older clients).
 */
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { BbmcpError, registerTools, serverInstructions, toolErrorResult } from '@bbmcp/core';
import { createModelStore, createPathGuard, type PathGuard } from '@bbmcp/core/node';
import { createHeadlessHandlers, type HeadlessContext } from './handlers.js';
import { NAME, VERSION, type HeadlessOptions } from './options.js';
import { registerPrompts, registerResources } from './resources.js';

export { HELP, NAME, VERSION, parseArgs, type HeadlessOptions, type ParseResult, type RenderDefault } from './options.js';
export { createHeadlessHandlers, requireFile, type HeadlessContext } from './handlers.js';
export { candidatePaths, findBlockbench, registryCandidates, type LaunchEnv, type Spawner } from './launcher.js';
export { bbmodelUri, registerPrompts, registerResources } from './resources.js';

const MIB = 1024 * 1024;

/**
 * Resolves the root(s) and builds the guard + store. The first root is the primary one.
 * @throws BbmcpError when a root is missing, not a folder, listed twice, or inside another root's `.bbmcp`.
 */
export async function createHeadlessContext(options: HeadlessOptions, extra: Pick<HeadlessContext, 'launch'> = {}): Promise<HeadlessContext> {
  const guard = await createPathGuard([options.root, ...(options.additionalRoots ?? [])], { readOnly: options.readOnly === true });
  const maxFileBytes = Math.floor((options.maxFileMb ?? 32) * MIB);
  const store = createModelStore(guard, {
    maxFileBytes,
    ...(options.historyLimit !== undefined ? { historyLimit: options.historyLimit } : {}),
  });
  return { options, guard, store, maxFileBytes, ...extra };
}

/** Longest instructions string the clients keep (Claude Code truncates past 4096 characters). */
const MAX_INSTRUCTIONS_CHARS = 4000;
const MAX_ROOTS_LISTED = 12;

/**
 * Server `instructions`: the shared text, and, ONLY when there is more than one root, the roots
 * and the `@name/` addressing in place of the single-root sentence. Always shorter than
 * 4000 characters.
 */
export function headlessInstructions(guard: PathGuard): string {
  const base = serverInstructions('headless');
  if (guard.roots.length < 2) return base;
  const listed = guard.roots
    .slice(0, MAX_ROOTS_LISTED)
    .map((r) => `@${r.name}${r.primary ? ' (primary)' : ''}`)
    .join(', ');
  const more = guard.roots.length > MAX_ROOTS_LISTED ? `, +${guard.roots.length - MAX_ROOTS_LISTED} more (model_list shows every root's files)` : '';
  const primary = guard.roots[0]!.name;
  const text =
    `Models are .bbmodel files under ${guard.roots.length} server roots: ${listed}${more}. Pass "file" to every model_* tool as a path relative to the primary root @${primary}, as "@name/relative/path" for another root, or as an absolute path inside a root. Results and model_list print paths in this same form, so pass them back unchanged. model_list searches every root; a glob starting with "@name/" searches only that root. Links that cross roots are refused. A primary-root folder literally named "@x" is addressed as "./@x/...".`;
  const single = 'Models are .bbmodel files under the server root: pass "file" (path relative to the root) to every model_* tool.';
  const merged = base.includes(single) ? base.replace(single, () => text) : `${base}\n\n${text}`;
  return merged.length <= MAX_INSTRUCTIONS_CHARS ? merged : base;
}

/** One MCP server instance (tools in the fixed contract order, resources, prompts). */
export function createServer(ctx: HeadlessContext): McpServer {
  const server = new McpServer(
    { name: NAME, version: VERSION, title: 'Blockbench MCP (headless)' },
    { instructions: headlessInstructions(ctx.guard) },
  );
  registerTools(server as never, createHeadlessHandlers(ctx), (name) =>
    toolErrorResult(new BbmcpError('NOT_IMPLEMENTED', `${name} is not available in the headless server.`)),
  );
  registerResources(server, ctx);
  registerPrompts(server);
  return server;
}

/** Serves the context over the process's stdio. */
export function startStdio(ctx: HeadlessContext, onerror?: (e: Error) => void): StdioServerHandle {
  return serveStdio(() => createServer(ctx), { ...(onerror ? { onerror } : {}) });
}
