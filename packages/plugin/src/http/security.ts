/**
 * Request admission for the desktop MCP endpoint: DNS-rebinding protection (Host), browser
 * rejection (Origin), path, and bearer-token authentication. Runs on the request head, before the
 * body is read (see `HttpServerOptions.guard`).
 */
import type { RequestHead } from './server.js';

/** Endpoint path served by the plugin. */
export const MCP_PATH = '/mcp';

/** Host names accepted in the Host header (the server only binds 127.0.0.1). */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export interface SecurityPolicy {
  /** The port the server is bound to; the Host header must name exactly this port. */
  port: number;
  /** Bearer token to require, or undefined when the user turned the requirement off. */
  token: string | undefined;
}

/**
 * Returns a rejection Response, or undefined when the request may proceed.
 *
 * - Host must be a loopback name with the bound port (blocks DNS rebinding: a rebound domain
 *   arrives with its own name in Host).
 * - Any Origin header is rejected: native MCP clients (Claude Code, Cursor, VS Code, Codex,
 *   mcp-remote) do not send one, and a web page always does. No CORS headers are ever sent, so
 *   browsers cannot read responses either.
 * - Only `/mcp` exists.
 * - With a token, `Authorization: Bearer <token>` is required (constant-time comparison).
 */
export function checkRequestHead(head: RequestHead, policy: SecurityPolicy): Response | undefined {
  if (!isAllowedHost(head.headers.get('host'), policy.port)) {
    return jsonRpcError(403, 'Forbidden: invalid Host header (only 127.0.0.1/localhost on the configured port).');
  }
  if (head.headers.has('origin')) {
    return jsonRpcError(403, 'Forbidden: browser requests (Origin header) are not accepted.');
  }
  if (head.path !== MCP_PATH) {
    return jsonRpcError(404, `Not found: the MCP endpoint is ${MCP_PATH}.`);
  }
  if (policy.token !== undefined) {
    const presented = bearerToken(head.headers.get('authorization'));
    if (presented === undefined || !constantTimeEqual(presented, policy.token)) {
      return jsonRpcError(401, 'Unauthorized: missing or invalid bearer token (see the Blockbench MCP panel).', {
        'www-authenticate': 'Bearer realm="blockbench-mcp"',
      });
    }
  }
  return undefined;
}

/** True when `host` is "<loopback name>:<port>" with exactly the bound port. */
export function isAllowedHost(host: string | null, port: number): boolean {
  if (!host) return false;
  const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(host.trim().toLowerCase());
  if (!m) return false;
  return LOOPBACK_HOSTS.has(m[1]!) && Number(m[2]) === port;
}

/** Extracts the token from "Bearer <token>" (scheme case-insensitive), else undefined. */
export function bearerToken(header: string | null): string | undefined {
  if (!header) return undefined;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m ? m[1] : undefined;
}

/**
 * Compares two strings in time that depends only on the length of `expected` (the secret's
 * length is not secret; its content is). Length mismatch still walks the whole expected value.
 */
export function constantTimeEqual(presented: string, expected: string): boolean {
  const a = new TextEncoder().encode(presented);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i]!;
  return diff === 0;
}

/** A JSON-RPC style error body (what MCP clients expect from a rejected request). */
function jsonRpcError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
