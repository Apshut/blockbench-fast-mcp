/**
 * MCP endpoint: the SDK v2 `createMcpHandler` (2026-07-28 per-request serving with the default
 * stateless 2025-era fallback), one `McpServer` per request from a factory that registers the
 * shared contract with desktop handlers, served over ./http/server.ts with ./http/security.ts in
 * front. `McpServerController` starts/stops it from the plugin config.
 */
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { BbmcpError, registerTools, serverInstructions, toolErrorResult, type ToolHandlers, type ToolName, type ToolResultLike } from '@bbmcp/core';
import type { ActivityLog } from './activity.js';
import type { PluginConfig } from './config/config.js';
import { MCP_PATH, checkRequestHead } from './http/security.js';
import { startHttpServer, type NetModule, type RunningHttpServer } from './http/server.js';

export const SERVER_NAME = 'blockbench-mcp';
/** Bind address: loopback only. */
export const BIND_HOST = '127.0.0.1';
/** Largest accepted request body (a 1000-op batch with long names stays far below). */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Wraps handlers so every call is timed and recorded in the activity log. */
export function withActivity(handlers: ToolHandlers, log: ActivityLog, clock: () => number = () => performance.now()): ToolHandlers {
  const wrapped: ToolHandlers = {};
  for (const [name, handler] of Object.entries(handlers) as Array<[ToolName, NonNullable<ToolHandlers[ToolName]>]>) {
    wrapped[name] = async (input: unknown, ctx: unknown) => {
      const start = clock();
      let res: ToolResultLike;
      try {
        res = await handler(input, ctx);
      } catch (e) {
        res = toolErrorResult(e);
      }
      log.record(name, res, clock() - start);
      return res;
    };
  }
  return wrapped;
}

/** A fresh McpServer with the full contract registered (one per request, as createMcpHandler expects). */
export function createDesktopMcpServer(handlers: ToolHandlers, version: string): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version }, { instructions: serverInstructions('desktop') });
  registerTools(server as never, handlers, (name) =>
    toolErrorResult(new BbmcpError('NOT_IMPLEMENTED', `${name} is not available in Blockbench desktop mode.`)),
  );
  return server;
}

export type ServerStatus =
  | { state: 'stopped' }
  | { state: 'starting'; port: number }
  | { state: 'running'; port: number; url: string }
  | { state: 'error'; port: number; message: string };

export interface ControllerDeps {
  /** Lazily obtains Node's `net` (Blockbench: `requireNativeModule('net')`, permission dialog). */
  net: () => NetModule | undefined;
  handlers: ToolHandlers;
  version: string;
  onError?: (error: unknown) => void;
}

/** Owns the running server; restarts it when the port or the token policy changes. */
export class McpServerController {
  private running: RunningHttpServer | undefined;
  private mcp: ReturnType<typeof createMcpHandler> | undefined;
  private status: ServerStatus = { state: 'stopped' };
  private policy: { port: number; token: string | undefined } = { port: 0, token: undefined };
  private readonly listeners = new Set<(s: ServerStatus) => void>();
  /** Serializes start/stop so overlapping config changes apply in order. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ControllerDeps) {}

  getStatus(): ServerStatus {
    return this.status;
  }

  onStatus(listener: (s: ServerStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Applies a config: stops, (re)starts or only updates the token policy as needed. */
  apply(config: PluginConfig): Promise<void> {
    return this.enqueue(async () => {
      const token = config.requireToken ? config.token : undefined;
      if (!config.enabled) {
        await this.stopNow();
        return;
      }
      if (this.running && this.running.port === config.port) {
        this.policy = { port: config.port, token };
        return;
      }
      await this.stopNow();
      await this.startNow(config.port, token);
    });
  }

  /** Stops the server (the "Stop server" button; config `enabled` is left to the caller). */
  stop(): Promise<void> {
    return this.enqueue(() => this.stopNow());
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async startNow(port: number, token: string | undefined): Promise<void> {
    this.setStatus({ state: 'starting', port });
    const net = this.deps.net();
    if (!net) {
      this.setStatus({ state: 'error', port, message: 'Network permission was denied. Enable the server again to be asked again.' });
      return;
    }
    this.policy = { port, token };
    const { handlers, version } = this.deps;
    this.mcp = createMcpHandler(() => createDesktopMcpServer(handlers, version), {
      maxRequestBodySize: MAX_BODY_BYTES,
      ...(this.deps.onError ? { onerror: this.deps.onError } : {}),
    });
    const mcp = this.mcp;
    try {
      this.running = await startHttpServer({
        net,
        host: BIND_HOST,
        port,
        maxBodyBytes: MAX_BODY_BYTES,
        guard: (head) => checkRequestHead(head, this.policy),
        handle: (request) => mcp.fetch(request),
        ...(this.deps.onError ? { onError: this.deps.onError } : {}),
      });
      this.policy = { port: this.running.port, token };
      this.setStatus({ state: 'running', port: this.running.port, url: endpointUrl(this.running.port) });
    } catch (e) {
      await mcp.close();
      this.mcp = undefined;
      const code = (e as { code?: string }).code;
      const message = code === 'EADDRINUSE' ? `Port ${port} is already in use; pick another port in the settings.` : String((e as Error).message ?? e);
      this.setStatus({ state: 'error', port, message });
    }
  }

  private async stopNow(): Promise<void> {
    const running = this.running;
    const mcp = this.mcp;
    this.running = undefined;
    this.mcp = undefined;
    if (running) await running.close();
    if (mcp) await mcp.close();
    if (this.status.state !== 'stopped') this.setStatus({ state: 'stopped' });
  }

  private setStatus(s: ServerStatus): void {
    this.status = s;
    for (const l of this.listeners) l(s);
  }
}

/** The client-facing URL for a port. */
export function endpointUrl(port: number): string {
  return `http://${BIND_HOST}:${port}${MCP_PATH}`;
}
