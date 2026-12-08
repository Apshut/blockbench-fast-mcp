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
  | { state: 'stopped'; reason?: string }
  | { state: 'starting'; port: number }
  | { state: 'running'; port: number; url: string }
  | { state: 'error'; port: number; message: string };

export interface ControllerDeps {
  /** Lazily obtains Node's `net` (Blockbench: `requireNativeModule('net')`, permission dialog). */
  net: () => NetModule | undefined;
  handlers: ToolHandlers;
  version: string;
  onError?: (error: unknown) => void;
  /**
   * Asks the other Blockbench windows to release a port (./handover.ts). Called once by a start
   * that may take the port over and finds it in use (`at`: Date.now() of the claim); the start
   * then retries the bind.
   */
  claimPort?: (port: number, at: number) => void;
  /**
   * Bind retries on a port in use: `timeoutMs` after a claim (default 5000), `graceMs` without one
   * (default 1000: a server closing in this window), every `intervalMs` (default 150).
   */
  takeover?: { timeoutMs?: number; graceMs?: number; intervalMs?: number };
}

export interface StartOptions {
  /**
   * When the port is in use, claim it from the other Blockbench windows and retry (default true).
   * False for the first start in a window that has just opened: the window already serving keeps
   * the server.
   */
  claim?: boolean;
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
  /** Bumped by every apply/stop: a takeover retry loop gives up once a newer request is queued. */
  private generation = 0;
  /** Date.now() of this controller's latest claim: older claims of other windows lose to it. */
  private claimedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: ControllerDeps) {}

  getStatus(): ServerStatus {
    return this.status;
  }

  onStatus(listener: (s: ServerStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Applies a config: stops, (re)starts or only updates the token policy as needed. */
  apply(config: PluginConfig, options: StartOptions = {}): Promise<void> {
    const generation = ++this.generation;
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
      await this.startNow(config.port, token, options.claim ?? true, generation);
    });
  }

  /** Stops the server (the "Stop server" button; config `enabled` is left to the caller). */
  stop(): Promise<void> {
    this.generation++;
    return this.enqueue(() => this.stopNow());
  }

  /** Applies a new token policy to a server that runs here; starts nothing. */
  updatePolicy(config: PluginConfig): Promise<void> {
    return this.enqueue(async () => {
      if (this.running) this.policy = { port: this.running.port, token: config.requireToken ? config.token : undefined };
    });
  }

  /**
   * Another Blockbench window claimed `port` at `at`: stop serving it, without touching the config
   * (shared by every window). A claim that is not newer than this controller's own claim loses, so
   * two windows claiming at once never both give the port up. "Start server" takes it back.
   */
  release(port: number, at?: number): Promise<void> {
    return this.enqueue(async () => {
      if (this.running?.port !== port) return;
      if (at !== undefined && at <= this.claimedAt) return;
      await this.stopNow(`another Blockbench window took over port ${port}. Start server serves from this window again.`);
    });
  }

  /**
   * Holds the starts queued after this call until `done` settles, at most `maxMs`: a new copy of the
   * plugin waits for the previous copy's server to close (./handover.ts).
   */
  waitFor(done: Promise<unknown>, maxMs = 3000): Promise<void> {
    return this.enqueue(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, maxMs)));
      await Promise.race([done.then(noop, noop), limit]);
      clearTimeout(timer);
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async startNow(port: number, token: string | undefined, claim: boolean, generation: number): Promise<void> {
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
    const claimPort = claim ? this.deps.claimPort : undefined;
    const retryMs = claimPort ? (this.deps.takeover?.timeoutMs ?? 5000) : (this.deps.takeover?.graceMs ?? 1000);
    const intervalMs = this.deps.takeover?.intervalMs ?? 150;
    let deadline: number | undefined;
    for (;;) {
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
        return;
      } catch (e) {
        const inUse = (e as { code?: string }).code === 'EADDRINUSE';
        // Port in use: ask the other windows once (when allowed), then retry while a server closes.
        if (inUse && generation === this.generation) {
          if (deadline === undefined) {
            deadline = Date.now() + retryMs;
            if (claimPort) {
              this.claimedAt = Date.now();
              claimPort(port, this.claimedAt);
            }
          }
          if (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
            if (generation === this.generation) continue;
          }
        }
        await mcp.close();
        this.mcp = undefined;
        // A newer apply/stop is queued: it sets the status.
        if (generation !== this.generation) return;
        this.setStatus({ state: 'error', port, message: startError(e, port, inUse, claim, claimPort !== undefined) });
        return;
      }
    }
  }

  private async stopNow(reason?: string): Promise<void> {
    const running = this.running;
    const mcp = this.mcp;
    this.running = undefined;
    this.mcp = undefined;
    if (running) await running.close();
    if (mcp) await mcp.close();
    // A plain stop also clears the reason of an earlier takeover.
    if (this.status.state !== 'stopped' || this.status.reason !== reason) this.setStatus(reason ? { state: 'stopped', reason } : { state: 'stopped' });
  }

  private setStatus(s: ServerStatus): void {
    this.status = s;
    for (const l of this.listeners) l(s);
  }
}

function noop(): void {}

/** Status message for a failed start. */
function startError(e: unknown, port: number, inUse: boolean, claim: boolean, claimed: boolean): string {
  if (!inUse) return String((e as Error).message ?? e);
  if (claimed) {
    return `Port ${port} is still in use: another program holds it, or a Blockbench window with an older Blockbench MCP (reload the plugin there or close that window). Otherwise pick another port in the settings.`;
  }
  if (!claim) {
    return `Port ${port} is in use, probably by another Blockbench window (one window serves at a time). Start server moves the server to this window; otherwise pick another port in the settings.`;
  }
  return `Port ${port} is already in use; pick another port in the settings.`;
}

/** The client-facing URL for a port. */
export function endpointUrl(port: number): string {
  return `http://${BIND_HOST}:${port}${MCP_PATH}`;
}
