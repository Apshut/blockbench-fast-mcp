#!/usr/bin/env node
/**
 * CLI entry (bin: blockbench-mcp-headless). stdout carries the MCP protocol only; every diagnostic
 * goes to stderr. Exit codes: 0 help/version, 2 usage error, 1 startup failure (bad root).
 * (Node's enableCompileCache was measured slower here on Windows: 595-656 ms vs 507-516 ms for
 * `--version`, so it is not used.)
 */
import { isBbmcpError } from '@bbmcp/core';
import { HELP, VERSION, createHeadlessContext, parseArgs, startStdio } from './index.js';

const ORPHAN_HISTORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  switch (parsed.kind) {
    case 'help':
      process.stdout.write(HELP + '\n');
      return;
    case 'version':
      process.stdout.write(VERSION + '\n');
      return;
    case 'error':
      process.stderr.write(`error: ${parsed.message}\n\n${HELP}\n`);
      process.exitCode = 2;
      return;
    case 'run': {
      let ctx;
      try {
        ctx = await createHeadlessContext(parsed.options);
      } catch (e) {
        const msg = isBbmcpError(e) ? `${e.message}${e.hint ? ` ${e.hint}` : ''}` : e instanceof Error ? e.message : String(e);
        const several = parsed.options.additionalRoots !== undefined;
        process.stderr.write(`error: cannot use ${several ? '--root' : `--root "${parsed.options.root}"`}: ${msg}\n`);
        process.exitCode = 1;
        return;
      }
      startStdio(ctx, (e) => process.stderr.write(`[blockbench-mcp-headless] ${e.message}\n`));
      const served = ctx.guard.roots.length > 1 ? ctx.guard.roots.map((r) => `@${r.name}=${r.root}${r.primary ? ' (primary)' : ''}`).join(', ') : ctx.guard.root;
      process.stderr.write(`blockbench-mcp-headless ${VERSION}: serving ${served}${ctx.guard.readOnly ? ' (read-only)' : ''} on stdio\n`);
      // Housekeeping once the server is up (D-IMP-HISTORY-ORPHANS): history of models found missing for more than 30 days.
      if (!ctx.guard.readOnly) {
        setTimeout(() => {
          ctx.store
            .pruneOrphanHistory(ORPHAN_HISTORY_MAX_AGE_MS)
            .then((n) => {
              if (n > 0) process.stderr.write(`[blockbench-mcp-headless] removed ${n} history folder(s) of models missing for more than 30 days\n`);
            })
            .catch(() => undefined);
        }, 2000).unref();
      }
    }
  }
}

void main();
