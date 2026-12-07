import type * as z from 'zod';
import { toolErrorResult, type ToolResultLike } from './errors.js';
import { TOOLS, type ToolName } from './tools.js';

/**
 * Structural subset of `McpServer` from @modelcontextprotocol/server v2 (kept local so core does
 * not depend on the SDK). Both servers pass their McpServer instance.
 */
export interface ToolRegistrar {
  registerTool(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: z.ZodObject;
      outputSchema?: z.ZodObject;
      annotations?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cb: (args: any, ctx: any) => unknown,
  ): unknown;
}

/** Tool implementations, keyed by name. Each receives the zod-PARSED input (defaults applied). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolHandlers = Partial<Record<ToolName, (input: any, ctx: unknown) => Promise<ToolResultLike> | ToolResultLike>>;

/**
 * Registers every contract tool on `server` in the fixed TOOLS order with full metadata
 * (title, description, input/output schemas, annotations, _meta). A tool without a handler is
 * still registered (same tool list in both modes) and answers with a WRONG_MODE / NOT_IMPLEMENTED
 * error from `fallback`. Any exception thrown by a handler becomes `toolErrorResult(err)`.
 */
export function registerTools(
  server: ToolRegistrar,
  handlers: ToolHandlers,
  fallback: (name: ToolName) => ToolResultLike,
): void {
  for (const t of TOOLS) {
    const handler = handlers[t.name];
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        outputSchema: t.outputSchema,
        annotations: { ...t.annotations },
        ...(t._meta ? { _meta: { ...t._meta } } : {}),
      },
      async (args: unknown, ctx: unknown) => {
        if (!handler) return fallback(t.name);
        try {
          return await handler(args, ctx);
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    );
  }
}
