/**
 * Shared error type for every module and both servers.
 *
 * This file has no zod dependency so low-level modules (bbmodel/, doc/, image/) can throw it.
 * Every expected failure (bad input, unknown name, revision conflict, path escape...) MUST be a
 * `BbmcpError`; anything else is treated as an internal bug by the servers.
 */

/** Stable machine-readable error codes. Agents and tests may branch on these. */
export const ERROR_CODES = [
  /** Input failed schema or semantic validation (bad value, wrong combination of fields). */
  'INVALID_ARGUMENT',
  /** An op inside a batch is invalid; `opIndex` is set. */
  'INVALID_OP',
  /** A node / texture / label / file reference did not resolve. `candidates` lists nearest names. */
  'NOT_FOUND',
  /** A name path matched several nodes. `candidates` lists the unambiguous addresses. */
  'AMBIGUOUS',
  /** `if_revision` did not match the current revision. `hint` names the current revision. */
  'REVISION_MISMATCH',
  /** A reparent or tree op would create a cycle. */
  'CYCLE',
  /** A path argument resolves outside the root, or is a device/UNC/ADS/reserved path. */
  'PATH_OUTSIDE_ROOT',
  /** Write refused: extension not on the allowlist, or server is in --read-only mode. */
  'WRITE_FORBIDDEN',
  /** The target file does not exist. */
  'FILE_NOT_FOUND',
  /** The target file exists and `overwrite` was not set. */
  'FILE_EXISTS',
  /** The file is not a parseable model / image / JSON document. */
  'PARSE_ERROR',
  /** A hostile-input cap was hit (file size, texture size, element count, JSON depth, batch size). */
  'LIMIT_EXCEEDED',
  /** The format / feature is not supported (e.g. compressed bbmodel, mesh in a Java block). */
  'UNSUPPORTED',
  /** The tool or action makes no sense in this mode (headless vs desktop). `hint` names the alternative. */
  'WRONG_MODE',
  /** No open project / no model addressed. */
  'NO_MODEL',
  /** Filesystem or Blockbench API failure. */
  'IO_ERROR',
  /** Feature intentionally not built yet (phase 2). */
  'NOT_IMPLEMENTED',
  /** Unexpected bug. The message should still be useful. */
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface BbmcpErrorData {
  code: ErrorCode;
  message: string;
  /** One actionable sentence: what to do instead, the allowed range, the current revision... */
  hint?: string;
  /** Index of the failing op inside `ops` (model_edit / texture_edit). */
  opIndex?: number;
  /** Nearest valid names / ids / paths (at most 10), best first. */
  candidates?: string[];
}

export class BbmcpError extends Error implements BbmcpErrorData {
  readonly code: ErrorCode;
  readonly hint?: string;
  opIndex?: number;
  readonly candidates?: string[];

  constructor(code: ErrorCode, message: string, extra: Omit<BbmcpErrorData, 'code' | 'message'> = {}) {
    super(message);
    this.name = 'BbmcpError';
    this.code = code;
    if (extra.hint !== undefined) this.hint = extra.hint;
    if (extra.opIndex !== undefined) this.opIndex = extra.opIndex;
    if (extra.candidates !== undefined) this.candidates = extra.candidates.slice(0, 10);
  }

  /** Returns a copy of this error tagged with the index of the op that failed. */
  withOpIndex(opIndex: number): BbmcpError {
    const e = new BbmcpError(this.code, this.message, {
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.candidates !== undefined ? { candidates: this.candidates } : {}),
      opIndex,
    });
    return e;
  }

  toJSON(): BbmcpErrorData {
    const out: BbmcpErrorData = { code: this.code, message: this.message };
    if (this.hint !== undefined) out.hint = this.hint;
    if (this.opIndex !== undefined) out.opIndex = this.opIndex;
    if (this.candidates !== undefined && this.candidates.length) out.candidates = this.candidates;
    return out;
  }
}

/**
 * The one REVISION_MISMATCH shape used by every tool (agent-UX F11): `what` is at `current`, not
 * the `expected` if_revision. The hint tells how to retry in one call.
 */
export function revisionMismatch(current: string, expected: string, what = 'The model'): BbmcpError {
  return new BbmcpError('REVISION_MISMATCH', `${what} is at revision ${current}, not ${expected}.`, {
    hint: `Re-read only what you need, then resend with if_revision "${current}".`,
  });
}

export function isBbmcpError(e: unknown): e is BbmcpError {
  return e instanceof BbmcpError;
}

/** Wraps any thrown value as a BbmcpError (unknown errors become INTERNAL). */
export function toBbmcpError(e: unknown): BbmcpError {
  if (e instanceof BbmcpError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new BbmcpError('INTERNAL', msg || 'Unexpected error');
}

/**
 * Minimal structural type of an MCP `CallToolResult` (kept local so core does not depend on the SDK).
 * Compatible with `@modelcontextprotocol/server` tool callbacks.
 */
export interface ToolResultLike {
  [key: string]: unknown;
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string }
  >;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Formats an error as a one-glance text block for the agent:
 * `NOT_FOUND (op 3): No node named "hed" under "body". Hint: ... Candidates: head, hat`.
 */
export function formatErrorText(err: BbmcpErrorData): string {
  let text = `${err.code}${err.opIndex !== undefined ? ` (op ${err.opIndex})` : ''}: ${err.message}`;
  if (err.hint) text += `\nHint: ${err.hint}`;
  if (err.candidates && err.candidates.length) text += `\nCandidates: ${err.candidates.join(', ')}`;
  return text;
}

/**
 * Turns any thrown value into an MCP tool error result (`isError: true`).
 * The text is human/agent readable; the same data is attached under `structuredContent.error`
 * so programmatic clients can branch on `code` without parsing text.
 */
export function toolErrorResult(e: unknown): ToolResultLike {
  const err = toBbmcpError(e).toJSON();
  return {
    isError: true,
    content: [{ type: 'text', text: formatErrorText(err) }],
    structuredContent: { error: err as unknown as Record<string, unknown> },
  };
}

/**
 * Ranks `pool` by similarity to `query` (case-insensitive edit distance, prefix bonus) and returns
 * the best `max` entries. Used to build `candidates` for NOT_FOUND errors.
 */
export function nearestNames(query: string, pool: Iterable<string>, max = 5): string[] {
  const q = query.toLowerCase();
  const scored: Array<[string, number]> = [];
  const seen = new Set<string>();
  for (const name of pool) {
    if (seen.has(name)) continue;
    seen.add(name);
    const n = name.toLowerCase();
    const bare = n.replace(/\.[a-z0-9]+$/, '');
    let score = Math.min(levenshtein(q, n), levenshtein(q, bare));
    if (n.startsWith(q) || q.startsWith(n)) score -= 1.5;
    if (n.includes(q)) score -= 1;
    scored.push([name, score]);
  }
  scored.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  const limit = Math.max(2, Math.ceil(q.length * 0.6) + 1);
  return scored.filter(([, s]) => s <= limit).slice(0, max).map(([n]) => n);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array<number>(b.length + 1);
  let cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length]!;
}
