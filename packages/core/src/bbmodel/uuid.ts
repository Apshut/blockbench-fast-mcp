/**
 * UUID generation. Blockbench uses random `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` hex ids; RFC 4122 v4
 * uuids have the same shape and are accepted everywhere.
 *
 * Tests and deterministic generators may swap the source with {@link setUuidSource}.
 */
let source: () => string = () => globalThis.crypto.randomUUID();

export function newUuid(): string {
  return source();
}

/**
 * Replaces the uuid generator (pass `undefined` to restore the default random source).
 * Returns the previous generator so callers can restore it.
 */
export function setUuidSource(fn: (() => string) | undefined): () => string {
  const prev = source;
  source = fn ?? (() => globalThis.crypto.randomUUID());
  return prev;
}

/** A deterministic uuid generator for tests: `seededUuids(1)()` → `00000001-0000-4000-8000-000000000001`... */
export function seededUuids(seed = 1): () => string {
  let n = seed >>> 0;
  return () => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    const a = n.toString(16).padStart(8, '0');
    const b = (n ^ 0x5bd1e995) >>> 0;
    const hex = b.toString(16).padStart(8, '0');
    return `${a}-${hex.slice(0, 4)}-4${hex.slice(5, 8)}-8${a.slice(1, 4)}-${hex}${a.slice(0, 4)}`;
  };
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
