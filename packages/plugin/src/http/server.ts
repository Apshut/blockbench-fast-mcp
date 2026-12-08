/**
 * Minimal HTTP/1.1 server on top of a Node `net` server, serving web-standard `Request` →
 * `Response` handlers (the shape of `createMcpHandler().fetch` from @modelcontextprotocol/server).
 *
 * Why not `http`: Blockbench 5 gives plugins Node modules only through `requireNativeModule`, and
 * `http` is on neither its SAFE nor its REQUESTABLE list (js/native_apis.ts), so it cannot be
 * obtained at all; `net` is requestable (one permission dialog). See ../../README.md, "Native modules".
 *
 * Scope: what MCP clients send. Request bodies with Content-Length or chunked encoding, keep-alive,
 * `Expect: 100-continue`, streamed (chunked) responses for SSE, client disconnect → abort signal.
 * No pipelining in parallel (requests on one connection are served one after another), no
 * upgrades, no trailers in responses.
 */
import type { Server as NetServer, Socket } from 'node:net';

/** The subset of Node's `net` module used here (Blockbench: `requireNativeModule('net')`). */
export interface NetModule {
  createServer(options: { allowHalfOpen?: boolean }, listener: (socket: Socket) => void): NetServer;
}

/** Parsed request line and headers, available before the body is read. */
export interface RequestHead {
  method: string;
  /** Request target as sent, e.g. "/mcp?x=1". */
  target: string;
  /** Path part of the target, e.g. "/mcp". */
  path: string;
  headers: Headers;
}

export interface HttpServerOptions {
  net: NetModule;
  /** Interface to bind. The plugin always passes "127.0.0.1". */
  host: string;
  /** Port to bind; 0 picks a free port (tests). */
  port: number;
  /** Largest accepted request body in bytes; larger bodies get 413 before they are read. */
  maxBodyBytes: number;
  /** Largest accepted request line + headers in bytes (default 16 KiB); larger heads get 431. */
  maxHeaderBytes?: number;
  /** Idle socket timeout in ms (default 120 000). Streams with keep-alive frames stay open. */
  idleTimeoutMs?: number;
  /**
   * Time allowed to send a complete request head, from connect or from the end of the previous
   * response (default 10 000 ms). Sockets that never finish a head are closed, so idle half-sent
   * heads cannot hold every connection slot (SEC-7).
   */
  headTimeoutMs?: number;
  /**
   * Runs as soon as the head is parsed, before any body byte is read. Return a Response to reject
   * the request (the connection is then closed), or undefined to continue.
   */
  guard?(head: RequestHead): Response | undefined;
  /** Serves one request. A thrown error becomes a 500. */
  handle(request: Request): Promise<Response>;
  /** Reports internal errors (socket errors, handler exceptions). */
  onError?(error: unknown): void;
}

export interface RunningHttpServer {
  /** The bound port (useful with port 0). */
  readonly port: number;
  /** Stops listening and destroys every open connection (in-flight streams are cut). */
  close(): Promise<void>;
}

const CRLF = '\r\n';
const DEFAULT_MAX_HEADER_BYTES = 16 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_HEAD_TIMEOUT_MS = 10_000;
const MAX_CONNECTIONS = 64;
/** Framing bytes allowed on top of the body cap (chunk size lines, CRLFs, trailers). */
const FRAMING_ALLOWANCE = 64 * 1024;
/** Longest chunk-size line (size + extensions) and longest trailer section accepted. */
const MAX_CHUNK_LINE = 256;
const MAX_TRAILER_BYTES = 4 * 1024;

/** Starts listening; resolves once bound, rejects on bind errors (e.g. EADDRINUSE). */
export function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const sockets = new Set<Socket>();
  // allowHalfOpen: a client that half-closes after its request still gets the response (Node's
  // default ends our side as soon as the client's FIN arrives). Connection ends our side itself.
  const server = options.net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    new Connection(socket, options);
  });
  server.maxConnections = MAX_CONNECTIONS;

  return new Promise((resolve, reject) => {
    const onListenError = (err: Error) => reject(err);
    server.once('error', onListenError);
    server.listen(options.port, options.host, () => {
      server.off('error', onListenError);
      server.on('error', (err) => options.onError?.(err));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : options.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

type ParseResult =
  | { kind: 'need-more' }
  | { kind: 'reject'; response: Response }
  | { kind: 'request'; head: RequestHead; body: Uint8Array | undefined; keepAlive: boolean };

interface PendingHead {
  head: RequestHead;
  /** Offset of the first body byte in the buffer. */
  bodyStart: number;
  contentLength: number | undefined;
  chunked: boolean;
  keepAlive: boolean;
  /** Incremental chunked-decoding state: parsing resumes here on the next data event (linear). */
  chunk?: ChunkState;
}

interface ChunkState {
  pos: number;
  parts: Uint8Array[];
  total: number;
  /** Offset where the trailer section started (after the last 0-size chunk line), if reached. */
  trailerStart?: number;
}

/** One client connection: parses requests from the byte stream and writes responses in order. */
class Connection {
  /** Received bytes not consumed yet: a view of `storage` (grown by doubling, so appends are amortized O(1)). */
  private buffer: Uint8Array = new Uint8Array(0);
  private storage: Uint8Array = new Uint8Array(0);
  private pending: PendingHead | undefined;
  private headTimer: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private closed = false;
  /** The server decided to close (rejection, `Connection: close`, client FIN): no more requests. */
  private closing = false;
  /** The client sent its FIN (half-close): nothing more can arrive. */
  private clientEnded = false;
  /** A response body is being streamed and at least one chunk of it was written. */
  private streamedBody = false;
  private abort: AbortController | undefined;

  constructor(
    private readonly socket: Socket,
    private readonly options: HttpServerOptions,
  ) {
    socket.setNoDelay(true);
    socket.setTimeout(options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS, () => socket.destroy());
    this.armHeadTimer();
    socket.on('data', (chunk: Uint8Array) => {
      // Bytes after the decision to close are not served: their response could not be sent after
      // our FIN (it was lost, and writing after end() went to onError).
      if (this.closing) return;
      this.append(chunk);
      // Hard cap on what one connection may buffer: one head + one body + framing (SEC-6).
      const cap = (options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES) + options.maxBodyBytes + FRAMING_ALLOWANCE;
      if (this.buffer.length > cap) {
        socket.destroy();
        return;
      }
      void this.pump();
    });
    socket.on('end', () => {
      // A FIN once a streamed body is flowing is a client that stopped reading and left (an
      // aborted fetch closes its socket): close as before, or a stream that writes nothing would
      // never notice. A FIN before that is a half-close: buffered requests are answered first.
      if (this.streamedBody) {
        socket.destroy();
        return;
      }
      this.clientEnded = true;
      void this.pump();
    });
    socket.on('close', () => {
      this.closed = true;
      this.clearHeadTimer();
      this.abort?.abort();
    });
    socket.on('error', (err) => {
      // A client process that exits or drops the connection resets the socket: routine, not a
      // server fault, so it is not reported (it filled the diagnostics log). 'close' cleans up.
      if (isClientDisconnect(err)) return;
      options.onError?.(err);
    });
  }

  private append(chunk: Uint8Array): void {
    const used = this.buffer.length;
    const offset = this.buffer.byteOffset - this.storage.byteOffset;
    if (offset + used + chunk.length > this.storage.length) {
      const next = new Uint8Array(Math.max(used + chunk.length, used * 2, 4096));
      next.set(this.buffer, 0);
      this.storage = next;
      this.buffer = next.subarray(0, used);
    }
    const start = this.buffer.byteOffset - this.storage.byteOffset;
    this.storage.set(chunk, start + used);
    this.buffer = this.storage.subarray(start, start + used + chunk.length);
  }

  private armHeadTimer(): void {
    this.clearHeadTimer();
    const ms = this.options.headTimeoutMs ?? DEFAULT_HEAD_TIMEOUT_MS;
    const unref = (t: ReturnType<typeof setTimeout>) => (t as { unref?: () => void }).unref?.();
    this.headTimer = setTimeout(() => {
      // Decide one turn later: when a long synchronous tool call blocked the event loop, this
      // overdue timer runs before the socket reads queued meanwhile, and destroying the socket
      // then would drop a request head that already arrived (the client sees ECONNRESET).
      this.headTimer = setTimeout(() => {
        if (!this.pending && !this.busy) this.socket.destroy();
      }, 0);
      unref(this.headTimer);
    }, ms);
    unref(this.headTimer);
  }

  private clearHeadTimer(): void {
    if (this.headTimer !== undefined) clearTimeout(this.headTimer);
    this.headTimer = undefined;
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (!this.closed && !this.closing) {
        const parsed = this.parse();
        if (parsed.kind === 'need-more') {
          // After the client's FIN no request can complete any more: end our side too.
          if (this.clientEnded) this.end();
          break;
        }
        if (parsed.kind === 'reject') {
          await this.respond(parsed.response, 'GET', false);
          break;
        }
        const keepAlive = await this.serve(parsed.head, parsed.body, parsed.keepAlive);
        if (!keepAlive) break;
        this.armHeadTimer(); // the next request's head must arrive in time too
      }
    } catch (err) {
      this.options.onError?.(err);
      this.socket.destroy();
    } finally {
      this.busy = false;
    }
  }

  /** Parses the next request from the buffer (head first, then the body). */
  private parse(): ParseResult {
    if (!this.pending) {
      const headEnd = indexOfHeadEnd(this.buffer);
      const maxHeader = this.options.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
      if (headEnd < 0) {
        if (this.buffer.length > maxHeader) return reject(431, 'Request header fields too large.');
        return { kind: 'need-more' };
      }
      if (headEnd > maxHeader) return reject(431, 'Request header fields too large.');
      const parsedHead = parseHead(latin1(this.buffer.subarray(0, headEnd)));
      if ('error' in parsedHead) return reject(400, parsedHead.error);
      const rejected = this.options.guard?.(parsedHead.head);
      if (rejected) return { kind: 'reject', response: rejected };

      const { headers } = parsedHead.head;
      const te = headers.get('transfer-encoding');
      const cl = headers.get('content-length');
      if (te !== null && te.toLowerCase() !== 'chunked') return reject(501, 'Unsupported Transfer-Encoding.');
      if (te !== null && cl !== null) return reject(400, 'Both Transfer-Encoding and Content-Length.');
      let contentLength: number | undefined;
      if (cl !== null) {
        if (!/^\d+$/.test(cl)) return reject(400, 'Invalid Content-Length.');
        contentLength = Number(cl);
        if (contentLength > this.options.maxBodyBytes) {
          return reject(413, `Request body larger than ${this.options.maxBodyBytes} bytes.`);
        }
      }
      this.pending = {
        head: parsedHead.head,
        bodyStart: headEnd + 4,
        contentLength,
        chunked: te !== null,
        keepAlive: parsedHead.keepAlive,
      };
      this.clearHeadTimer();
      if (headers.get('expect')?.toLowerCase() === '100-continue') {
        this.socket.write(`HTTP/1.1 100 Continue${CRLF}${CRLF}`);
      }
    }

    const p = this.pending;
    let body: Uint8Array | undefined;
    let consumed: number;
    if (p.chunked) {
      p.chunk ??= { pos: p.bodyStart, parts: [], total: 0 };
      const decoded = decodeChunked(this.buffer, p.chunk, this.options.maxBodyBytes);
      if (decoded === 'need-more') return { kind: 'need-more' };
      if (decoded === 'trailer-too-large') return reject(431, 'Chunked trailer section too large.');
      if (decoded === 'too-large') return reject(413, `Request body larger than ${this.options.maxBodyBytes} bytes.`);
      if (decoded === 'invalid') return reject(400, 'Invalid chunked encoding.');
      body = decoded.body;
      consumed = decoded.end;
    } else {
      const length = p.contentLength ?? 0;
      if (this.buffer.length < p.bodyStart + length) return { kind: 'need-more' };
      body = length > 0 ? this.buffer.slice(p.bodyStart, p.bodyStart + length) : undefined;
      consumed = p.bodyStart + length;
    }
    this.buffer = this.buffer.slice(consumed);
    this.storage = this.buffer;
    this.pending = undefined;
    return { kind: 'request', head: p.head, body, keepAlive: p.keepAlive };
  }

  /** Runs the handler and writes its response. Returns whether the connection stays open. */
  private async serve(head: RequestHead, body: Uint8Array | undefined, keepAlive: boolean): Promise<boolean> {
    this.abort = new AbortController();
    let response: Response;
    try {
      const hasBody = body !== undefined && head.method !== 'GET' && head.method !== 'HEAD';
      const request = new Request(`http://${this.options.host}:${this.options.port}${head.target}`, {
        method: head.method,
        headers: head.headers,
        ...(hasBody ? { body: body as BodyInit } : {}),
        signal: this.abort.signal,
      });
      response = await this.options.handle(request);
    } catch (err) {
      this.options.onError?.(err);
      response = textResponse(500, 'Internal server error.');
    }
    if (this.closed) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    await this.respond(response, head.method, keepAlive);
    this.abort = undefined;
    return keepAlive && !this.closed;
  }

  /** Writes status, headers and the (possibly streamed) body. Closes the socket unless keepAlive. */
  private async respond(response: Response, method: string, keepAlive: boolean): Promise<void> {
    if (!keepAlive) this.closing = true; // bytes arriving from now on are ignored
    const status = response.status;
    const noBody = method === 'HEAD' || status === 204 || status === 304 || response.body === null;
    let head = `HTTP/1.1 ${status} ${response.statusText || reasonPhrase(status)}${CRLF}`;
    response.headers.forEach((value, name) => {
      if (HOP_BY_HOP.has(name)) return;
      head += `${name}: ${value}${CRLF}`;
    });
    if (noBody) {
      if (status !== 204 && status !== 304) head += `content-length: 0${CRLF}`;
    } else {
      head += `transfer-encoding: chunked${CRLF}`;
    }
    head += `connection: ${keepAlive ? 'keep-alive' : 'close'}${CRLF}${CRLF}`;
    await this.write(head);

    if (!noBody && response.body) {
      const reader = response.body.getReader();
      const onClose = () => void reader.cancel().catch(() => undefined);
      this.socket.once('close', onClose);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || this.closed) break;
          if (value.length === 0) continue;
          await this.write(`${value.length.toString(16)}${CRLF}`);
          await this.write(value);
          await this.write(CRLF);
          this.streamedBody = true;
        }
        if (!this.closed) await this.write(`0${CRLF}${CRLF}`);
      } finally {
        this.streamedBody = false;
        this.socket.off('close', onClose);
      }
    } else if (response.body) {
      await response.body.cancel().catch(() => undefined);
    }
    if (!keepAlive) this.end();
  }

  /** Ends our side once (the socket closes when the client's side is ended too). */
  private end(): void {
    this.closing = true;
    if (!this.closed && !this.socket.writableEnded) this.socket.end();
  }

  /** Writes and waits for drain when the socket buffer is full. */
  private write(data: string | Uint8Array): Promise<void> {
    if (this.closed) return Promise.resolve();
    const flushed = typeof data === 'string' ? this.socket.write(data, 'latin1') : this.socket.write(data);
    if (flushed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.socket.off('drain', done);
        this.socket.off('close', done);
        resolve();
      };
      this.socket.once('drain', done);
      this.socket.once('close', done);
    });
  }
}

/** Response headers managed by this server (framing and connection handling). */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade']);

function reject(status: number, message: string): ParseResult {
  return { kind: 'reject', response: textResponse(status, message) };
}

/** Plain-text response used for transport-level errors. */
export function textResponse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(message + '\n', { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Parses the request line and header fields (RFC 9112 subset). */
function parseHead(text: string): { head: RequestHead; keepAlive: boolean } | { error: string } {
  const lines = text.split(CRLF);
  const requestLine = lines.shift() ?? '';
  const m = /^([A-Z]+) (\S+) HTTP\/1\.([01])$/.exec(requestLine);
  if (!m) return { error: 'Malformed request line.' };
  const [, method, target, minor] = m as unknown as [string, string, string, string];
  if (!target.startsWith('/')) return { error: 'Only origin-form request targets are accepted.' };
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) return { error: 'Malformed header line.' };
    const name = line.slice(0, colon);
    if (!TOKEN_RE.test(name)) return { error: 'Invalid header name.' };
    try {
      headers.append(name, line.slice(colon + 1).trim());
    } catch {
      return { error: 'Invalid header value.' };
    }
  }
  const connection = (headers.get('connection') ?? '').toLowerCase();
  const keepAlive = minor === '1' ? !/\bclose\b/.test(connection) : /\bkeep-alive\b/.test(connection);
  const q = target.indexOf('?');
  return { head: { method, target, path: q < 0 ? target : target.slice(0, q), headers }, keepAlive };
}

/** Index of the "\r\n\r\n" that ends the head, or -1. */
function indexOfHeadEnd(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

/**
 * Decodes a chunked body incrementally: `state` keeps the parse position and the chunks seen, so
 * each data event only parses the new bytes (linear, SEC-6). Chunk-size lines (with extensions)
 * are capped at MAX_CHUNK_LINE bytes and the trailer section at MAX_TRAILER_BYTES. `end` is the
 * offset after the trailer.
 */
function decodeChunked(
  buf: Uint8Array,
  state: ChunkState,
  max: number,
): { body: Uint8Array; end: number } | 'need-more' | 'too-large' | 'invalid' | 'trailer-too-large' {
  for (;;) {
    if (state.trailerStart !== undefined) {
      // Trailer section: header lines until an empty line.
      for (;;) {
        const trailerEnd = indexOfCrlf(buf, state.pos);
        if (trailerEnd < 0) return buf.length - state.trailerStart > MAX_TRAILER_BYTES ? 'trailer-too-large' : 'need-more';
        if (trailerEnd + 2 - state.trailerStart > MAX_TRAILER_BYTES) return 'trailer-too-large';
        const empty = trailerEnd === state.pos;
        state.pos = trailerEnd + 2;
        if (empty) return { body: concatAll(state.parts, state.total), end: state.pos };
      }
    }
    const lineEnd = indexOfCrlf(buf, state.pos, MAX_CHUNK_LINE + 2);
    if (lineEnd < 0) return buf.length - state.pos > MAX_CHUNK_LINE ? 'invalid' : 'need-more';
    if (lineEnd - state.pos > MAX_CHUNK_LINE) return 'invalid';
    const sizeText = latin1(buf.subarray(state.pos, lineEnd)).split(';')[0]!.trim();
    if (!/^[0-9a-fA-F]{1,8}$/.test(sizeText)) return 'invalid';
    const size = parseInt(sizeText, 16);
    if (size === 0) {
      state.pos = lineEnd + 2;
      state.trailerStart = state.pos;
      continue;
    }
    if (state.total + size > max) return 'too-large';
    const dataStart = lineEnd + 2;
    if (buf.length < dataStart + size + 2) return 'need-more'; // resume at this size line later
    if (buf[dataStart + size] !== 13 || buf[dataStart + size + 1] !== 10) return 'invalid';
    state.parts.push(buf.subarray(dataStart, dataStart + size));
    state.total += size;
    state.pos = dataStart + size + 2;
  }
}

/** Offset of the next CRLF at or after `from` (looking at most `limit` bytes ahead), or -1. */
function indexOfCrlf(buf: Uint8Array, from: number, limit = Infinity): number {
  const end = Math.min(buf.length, from + limit);
  for (let i = from; i + 1 < end; i++) if (buf[i] === 13 && buf[i + 1] === 10) return i;
  return -1;
}

function concatAll(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return s;
}

const REASONS: Record<number, string> = {
  200: 'OK', 202: 'Accepted', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 406: 'Not Acceptable', 413: 'Content Too Large',
  415: 'Unsupported Media Type', 421: 'Misdirected Request', 431: 'Request Header Fields Too Large',
  500: 'Internal Server Error', 501: 'Not Implemented', 503: 'Service Unavailable',
};

function reasonPhrase(status: number): string {
  return REASONS[status] ?? 'Unknown';
}

/** Socket errors that only mean the client went away (reset, broken pipe, aborted). */
export function isClientDisconnect(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED';
}
