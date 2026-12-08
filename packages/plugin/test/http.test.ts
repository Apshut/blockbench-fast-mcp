/**
 * The desktop endpoint over real local HTTP: Node's `net` (what Blockbench hands the plugin via
 * requireNativeModule('net')), the hand-written HTTP/1.1 layer, the security guard and the SDK v2
 * handler, driven by raw requests and by the SDK client over Streamable HTTP.
 */
import * as net from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { BbmcpError, TOOL_NAMES } from '@bbmcp/core';
import { ActivityLog } from '../src/activity.js';
import type { PluginConfig } from '../src/config/config.js';
import { constantTimeEqual, isAllowedHost } from '../src/http/security.js';
import { startHttpServer } from '../src/http/server.js';
import { McpServerController, withActivity } from '../src/mcp.js';

const TOKEN = 'tok_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';

function config(patch: Partial<PluginConfig> = {}): PluginConfig {
  return { enabled: true, port: 0, requireToken: true, token: TOKEN, exportFolder: '', renderDefault: 'none', renderer: 'blockbench', ...patch };
}

let controller: McpServerController | undefined;
afterEach(async () => {
  await controller?.stop();
  controller = undefined;
});

async function startEndpoint(cfg = config()) {
  const log = new ActivityLog();
  const handlers = withActivity(
    {
      model_list: () => ({ content: [{ type: 'text', text: '1 project' }], structuredContent: { models: [{ project: 'abcd1234', name: 'm', format: 'free', active: true }] } }),
      model_inspect: () => {
        throw new BbmcpError('NO_MODEL', 'No project is open in Blockbench.');
      },
    },
    log,
  );
  controller = new McpServerController({ net: () => net, handlers, version: '0.0.0-test' });
  await controller.apply(cfg);
  const status = controller.getStatus();
  if (status.state !== 'running') throw new Error(`not running: ${JSON.stringify(status)}`);
  return { port: status.port, url: status.url, log };
}

/** Sends raw bytes and returns the full response text (the server closes or we time out). */
function raw(port: number, request: string, waitMs = 1500): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(data);
    }, waitMs);
    socket.on('data', (d) => (data += d.toString('latin1')));
    socket.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    socket.on('error', reject);
    socket.write(request);
  });
}

const initBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
});

function post(port: number, headers: Record<string, string>, body = initBody): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  });
}

describe('security helpers', () => {
  it('accepts only loopback hosts on the bound port', () => {
    expect(isAllowedHost('127.0.0.1:3000', 3000)).toBe(true);
    expect(isAllowedHost('localhost:3000', 3000)).toBe(true);
    expect(isAllowedHost('[::1]:3000', 3000)).toBe(true);
    expect(isAllowedHost('127.0.0.1:3001', 3000)).toBe(false);
    expect(isAllowedHost('127.0.0.1', 3000)).toBe(false);
    expect(isAllowedHost('evil.example:3000', 3000)).toBe(false);
    expect(isAllowedHost('127.0.0.1.evil.example:3000', 3000)).toBe(false);
    expect(isAllowedHost(null, 3000)).toBe(false);
  });

  it('compares tokens exactly', () => {
    expect(constantTimeEqual(TOKEN, TOKEN)).toBe(true);
    expect(constantTimeEqual(TOKEN.slice(0, -1), TOKEN)).toBe(false);
    expect(constantTimeEqual(TOKEN + 'x', TOKEN)).toBe(false);
    expect(constantTimeEqual(TOKEN.replace(/.$/, 'H'), TOKEN)).toBe(false);
    expect(constantTimeEqual('', TOKEN)).toBe(false);
  });
});

describe('desktop HTTP endpoint', () => {
  it('serves MCP to the SDK client over Streamable HTTP with the bearer token', async () => {
    const { url, log } = await startEndpoint();
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    expect(client.getInstructions()).toContain('undo step');

    const ok = await client.callTool({ name: 'model_list', arguments: {} });
    expect(ok.isError).toBeFalsy();
    const err = await client.callTool({ name: 'model_inspect', arguments: {} });
    expect(err.isError).toBe(true);
    expect(JSON.stringify(err.content)).toContain('NO_MODEL');
    // Tools without a desktop handler still answer (same tool list in both modes).
    const missing = await client.callTool({ name: 'model_render', arguments: {} });
    expect(missing.isError).toBe(true);
    await client.close();

    expect(log.entries().map((e) => [e.tool, e.ok])).toEqual([
      ['model_inspect', false],
      ['model_list', true],
    ]);
    expect(log.entries()[1]!.summary).toBe('1 project');
  });

  it('rejects a missing or wrong token with 401 and WWW-Authenticate', async () => {
    const { port } = await startEndpoint();
    const none = await post(port, {});
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
    const wrong = await post(port, { authorization: `Bearer ${TOKEN}x` });
    expect(wrong.status).toBe(401);
    const good = await post(port, { authorization: `bearer ${TOKEN}` });
    expect(good.status).toBe(200);
    await good.text();
  });

  it('accepts requests without a token when the requirement is off', async () => {
    const { port } = await startEndpoint(config({ requireToken: false }));
    const res = await post(port, {});
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('serverInfo');
  });

  it('rejects any browser Origin, even localhost, and never sends CORS headers', async () => {
    const { port } = await startEndpoint();
    for (const origin of ['https://evil.example', `http://127.0.0.1:${port}`, 'null']) {
      const res = await post(port, { authorization: `Bearer ${TOKEN}`, origin });
      expect(res.status).toBe(403);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
    const ok = await post(port, { authorization: `Bearer ${TOKEN}` });
    expect(ok.headers.get('access-control-allow-origin')).toBeNull();
    await ok.text();
  });

  it('rejects foreign Host headers (DNS rebinding) and other paths', async () => {
    const { port } = await startEndpoint();
    const rebound = await raw(port, `POST /mcp HTTP/1.1\r\nHost: attacker.example:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 2\r\n\r\n{}`);
    expect(rebound).toMatch(/^HTTP\/1\.1 403/);
    const wrongPort = await raw(port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:1\r\nContent-Length: 0\r\n\r\n`);
    expect(wrongPort).toMatch(/^HTTP\/1\.1 403/);
    const noHost = await raw(port, `POST /mcp HTTP/1.0\r\nContent-Length: 0\r\n\r\n`);
    expect(noHost).toMatch(/^HTTP\/1\.1 403/);
    const other = await raw(port, `GET /admin HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    expect(other).toMatch(/^HTTP\/1\.1 404/);
  });

  it('refuses bodies over the limit before reading them', async () => {
    const { port } = await startEndpoint();
    const res = await raw(port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${64 * 1024 * 1024}\r\n\r\n`);
    expect(res).toMatch(/^HTTP\/1\.1 413/);
  });

  it('decodes chunked request bodies and keeps the connection alive', async () => {
    const { port } = await startEndpoint();
    const half = Math.floor(initBody.length / 2);
    const chunked = `${half.toString(16)}\r\n${initBody.slice(0, half)}\r\n${(initBody.length - half).toString(16)}\r\n${initBody.slice(half)}\r\n0\r\n\r\n`;
    const head = `POST /mcp HTTP/1.1\r\nHost: localhost:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`;
    const text = await raw(port, head + chunked + head + chunked, 1500);
    expect(text.match(/HTTP\/1\.1 200/g)?.length).toBe(2);
    expect(text).toContain('serverInfo');
  });
});

describe('HTTP layer', () => {
  it('streams a response body as chunks and aborts the request when the client goes away', async () => {
    let aborted = false;
    const server = await startHttpServer({
      net,
      host: '127.0.0.1',
      port: 0,
      maxBodyBytes: 1024,
      handle: async (request) => {
        request.signal.addEventListener('abort', () => (aborted = true));
        let n = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (n++ < 3) ctrl.enqueue(new TextEncoder().encode(`data: ${n}\n\n`));
            else return new Promise(() => undefined); // keep the stream open like SSE
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    try {
      const text = await raw(server.port, `GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`, 500);
      expect(text).toContain('transfer-encoding: chunked');
      expect(text).toContain('data: 3');
      await new Promise((r) => setTimeout(r, 100));
      expect(aborted).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('reports a busy port as an error status instead of throwing', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      controller = new McpServerController({ net: () => net, handlers: {}, version: '0' });
      await controller.apply(config({ port }));
      const s = controller.getStatus();
      expect(s.state).toBe('error');
      expect(s.state === 'error' && s.message).toContain(`Port ${port} is already in use`);
    } finally {
      blocker.close();
    }
  });

  it('reports a denied network permission', async () => {
    controller = new McpServerController({ net: () => undefined, handlers: {}, version: '0' });
    await controller.apply(config());
    expect(controller.getStatus()).toMatchObject({ state: 'error', message: expect.stringContaining('permission') });
  });
});

describe('HTTP layer hardening (SEC-6, SEC-7)', () => {
  async function echoServer(extra: Partial<Parameters<typeof startHttpServer>[0]> = {}) {
    return startHttpServer({
      net,
      host: '127.0.0.1',
      port: 0,
      maxBodyBytes: 64 * 1024,
      handle: async (request) => new Response(`got ${(await request.arrayBuffer()).byteLength}`),
      ...extra,
    });
  }
  const head = `POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`;

  it('rejects an endless trailer section instead of buffering it', async () => {
    const server = await echoServer();
    try {
      const text = await raw(server.port, head + '0\r\n' + 'X-Junk: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n'.repeat(200), 800);
      expect(text).toMatch(/^HTTP\/1\.1 431/);
    } finally {
      await server.close();
    }
  });

  it('rejects chunk-size lines with huge extensions', async () => {
    const server = await echoServer();
    try {
      const text = await raw(server.port, head + `1;${'e'.repeat(1000)}\r\na\r\n0\r\n\r\n`, 800);
      expect(text).toMatch(/^HTTP\/1\.1 400/);
    } finally {
      await server.close();
    }
  });

  it('decodes a body sent as many tiny chunks in many packets, in linear time', async () => {
    const server = await echoServer();
    try {
      const body = `${'1\r\na\r\n'.repeat(20_000)}0\r\n\r\n`;
      const t0 = Date.now();
      const text = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(server.port, '127.0.0.1');
        let data = '';
        socket.on('data', (d) => {
          data += d.toString('latin1');
          if (data.includes('got ')) socket.destroy(), resolve(data);
        });
        socket.on('error', reject);
        socket.write(head);
        for (let i = 0; i < body.length; i += 64) socket.write(body.slice(i, i + 64));
      });
      expect(text).toContain('got 20000');
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      await server.close();
    }
  });

  it('keeps a keep-alive request that arrived while a long synchronous call blocked the event loop', async () => {
    // Connection B is idle (head timer armed); connection A's handler blocks the loop longer than
    // the head timeout; B's request is written meanwhile by another process. When the loop
    // resumes, the overdue head timer must not destroy B before reading its request.
    const server = await startHttpServer({
      net,
      host: '127.0.0.1',
      port: 0,
      maxBodyBytes: 1024,
      headTimeoutMs: 400,
      handle: async (request) => {
        if (new URL(request.url).pathname === '/block') {
          const end = Date.now() + 1200;
          while (Date.now() < end) {
            /* a long synchronous tool call */
          }
        }
        return new Response('ok');
      },
    });
    try {
      const { spawn } = await import('node:child_process');
      const client = `
        const net = require('node:net');
        const s = net.connect(${server.port}, '127.0.0.1', () => {
          process.stdout.write('connected\\n');
          setTimeout(() => s.write('GET /b HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n'), 600);
        });
        let data = '';
        s.on('data', (d) => { data += d; if (data.includes('ok')) { process.stdout.write('response\\n'); process.exit(0); } });
        s.on('error', (e) => { process.stdout.write('error ' + e.code + '\\n'); process.exit(0); });
        s.on('close', () => { process.stdout.write('closed\\n'); process.exit(0); });
      `;
      const child = spawn(process.execPath, ['-e', client], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      const connected = new Promise<void>((resolve) => child.stdout.on('data', (d) => ((out += d), out.includes('connected') && resolve())));
      const done = new Promise<void>((resolve) => child.on('exit', () => resolve()));
      await connected;
      await raw(server.port, 'GET /block HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n', 3000);
      await done;
      expect(out).toContain('response');
    } finally {
      await server.close();
    }
  });

  it('closes a connection that never completes its request head', async () => {
    const server = await echoServer({ headTimeoutMs: 200 });
    try {
      const closed = await new Promise<boolean>((resolve) => {
        const socket = net.connect(server.port, '127.0.0.1');
        socket.on('connect', () => socket.write('POST /x HTTP/1.1\r\n'));
        socket.on('close', () => resolve(true));
        setTimeout(() => resolve(false), 2000);
      });
      expect(closed).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('does not report a client that resets its connection as a server error', async () => {
    const errors: unknown[] = [];
    const server = await startHttpServer({ net, host: '127.0.0.1', port: 0, maxBodyBytes: 1024, handle: async () => new Response('ok'), onError: (e) => errors.push(e) });
    try {
      await new Promise<void>((resolve) => {
        const socket = net.connect(server.port, '127.0.0.1', () => {
          socket.write('GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\n');
          // RST instead of FIN: the server's socket sees ECONNRESET (a client process that exits).
          setTimeout(() => socket.resetAndDestroy(), 50);
        });
        socket.on('close', () => setTimeout(resolve, 300));
      });
      expect(errors.map((e) => (e as { code?: string }).code)).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe('HTTP layer connection close', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const request = (path: string, body: string, connection = 'keep-alive') =>
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: ${connection}\r\nContent-Length: ${body.length}\r\n\r\n${body}`;

  /** A client that keeps its side open (allowHalfOpen) and sends `then` once the server's FIN arrives. */
  function sendAfterServerFin(port: number, first: string, then: string): Promise<string> {
    return new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
      let data = '';
      socket.on('data', (d) => (data += d.toString('latin1')));
      socket.on('end', () => {
        socket.write(then);
        setTimeout(() => socket.end(), 100);
      });
      socket.on('error', () => undefined);
      socket.on('close', () => resolve(data));
      socket.write(first);
    });
  }

  /** Writes `text`, half-closes (FIN) at once and collects everything until the server closes. */
  function halfClose(port: number, text: string): Promise<string> {
    return new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
      let data = '';
      const timer = setTimeout(() => socket.destroy(), 3000);
      socket.on('data', (d) => (data += d.toString('latin1')));
      socket.on('error', () => undefined);
      socket.on('close', () => (clearTimeout(timer), resolve(data)));
      socket.write(text);
      socket.end();
    });
  }

  it('serves nothing that arrives after the server decided to close', async () => {
    const handled: string[] = [];
    const errors: unknown[] = [];
    const server = await startHttpServer({
      net,
      host: '127.0.0.1',
      port: 0,
      maxBodyBytes: 1024,
      guard: (head) => (head.path === '/reject' ? new Response('no', { status: 401 }) : undefined),
      handle: async (req) => {
        const body = await req.text();
        handled.push(body);
        return new Response(`ok ${body}`);
      },
      onError: (e) => errors.push(e),
    });
    try {
      // A response with Connection: close, then a request sent after the server's FIN.
      const closed = await sendAfterServerFin(server.port, request('/x', 'first', 'close'), request('/x', 'second'));
      // A rejection (the server closes after it), then a valid request.
      const rejected = await sendAfterServerFin(server.port, request('/reject', 'denied'), request('/x', 'third'));
      await sleep(200);
      expect(closed.match(/HTTP\/1\.1 /g)).toHaveLength(1);
      expect(rejected).toMatch(/^HTTP\/1\.1 401/);
      expect(rejected.match(/HTTP\/1\.1 /g)).toHaveLength(1);
      expect(handled).toEqual(['first']);
      expect(errors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('answers a client that half-closes after its request, then closes', async () => {
    const server = await startHttpServer({
      net,
      host: '127.0.0.1',
      port: 0,
      maxBodyBytes: 1024,
      handle: async (req) => {
        const body = await req.text();
        await sleep(200); // a tool call: the client's FIN arrives meanwhile
        if (body !== 'stream') return new Response(`ok ${body}`);
        // Like an MCP POST answered as SSE: the head goes out at once, the event comes later.
        let sent = false;
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(ctrl) {
              if (sent) return ctrl.close();
              await sleep(200);
              ctrl.enqueue(new TextEncoder().encode('data: done\n\n'));
              sent = true;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    try {
      const one = await halfClose(server.port, request('/x', 'a'));
      expect(one).toMatch(/^HTTP\/1\.1 200/);
      expect(one).toContain('ok a');
      expect(one).toMatch(/0\r\n\r\n$/); // the whole chunked body, then the server's FIN
      const pipelined = await halfClose(server.port, request('/x', 'b') + request('/x', 'c'));
      expect(pipelined).toContain('ok b');
      expect(pipelined).toContain('ok c');
      const streamed = await halfClose(server.port, request('/x', 'stream'));
      expect(streamed).toContain('data: done');
      expect(streamed).toMatch(/0\r\n\r\n$/);
    } finally {
      await server.close();
    }
  });

  it('answers an MCP tool call from a client that half-closes', async () => {
    const handlers = {
      model_list: async () => {
        await sleep(200);
        return { content: [{ type: 'text' as const, text: 'slow list' }], structuredContent: { models: [] } };
      },
    };
    controller = new McpServerController({ net: () => net, handlers, version: '0.0.0-test' });
    await controller.apply(config());
    const status = controller.getStatus();
    if (status.state !== 'running') throw new Error(`not running: ${JSON.stringify(status)}`);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'model_list', arguments: {} } });
    const text = await halfClose(
      status.port,
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${status.port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\n` +
        `Accept: application/json, text/event-stream\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    expect(text).toMatch(/^HTTP\/1\.1 200/);
    expect(text).toContain('slow list');
  });
});
