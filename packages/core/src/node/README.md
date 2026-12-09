# node/ — path guard, model store, history (Node-only)

**Status:** implemented and tested. Exported as `@bbmcp/core/node`; never
imported by the plugin or by any other core module.

## Files
| File | Role |
|---|---|
| `path-guard.ts` | `createPathGuard`, `WRITE_EXTENSIONS`: root confinement (the security boundary) |
| `model-store.ts` | `createModelStore`: cached load, atomic save, list, read/write, revert, texture reader |
| `history.ts` | snapshot store of one root under `<root>/.bbmcp/history` (count and byte caps) |
| `glob.ts` | regex-free glob matcher for `list` (`*`, `?`, `**`, `{a,b}`) |
| `fs-util.ts` | atomic write (temp + fsync + rename with retry), bounded read |

## Path guard: how it works
1. **Lexical screen** (before any fs access): empty, > 4096 chars, NUL; on Windows also UNC/device/
   extended prefixes (any leading double separator, so `\\?\`, `\\.\`, `\\server\share`, `//x`),
   drive-relative `C:x`, any `:` after the drive (alternate data streams), `<>"|?*` and control
   characters (this also blocks the `\??\` NT prefix), segments ending in dot or space (`...` too),
   reserved DOS names by stem (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`, the superscript
   `COM¹²³`/`LPT¹²³`, `CONIN$`, `CONOUT$`, with or without extension, case-insensitive).
2. **Canonicalization**: `path.resolve(root, p)`, then `realpath.native` of the target or of its nearest
   existing ancestor plus the missing tail. A link that exists but cannot be resolved (dangling
   symlink/junction) is refused instead of walked past, otherwise a write would create the link's
   outside target. realpath also expands 8.3 short names and fixes the case.
3. **Containment** on the canonical path (case-insensitive on win32/darwin), and `.bbmcp` is refused
   as first segment. All later I/O uses the canonical path, never the user string (so `link/../x`
   cannot be interpreted differently by the OS than by the check).
4. Writes: read-only mode first (WRITE_FORBIDDEN), then extension allowlist, then "nearest existing
   ancestor is a directory". Resolving never creates anything.
5. Outside-the-root paths always answer PATH_OUTSIDE_ROOT whether or not they exist (no probing).

Known limits (documented, not defended): TOCTOU between check and open (mitigated by atomic rename
writes and by reading through one handle), and hard links to outside files (the attacker would need
write access to the root already). Cross-process locking is not provided (`ifRevision` is the guard).

## Model store: notes
- Cache keyed by canonical path, validated against the SHA-1 of the file's bytes on every load
  (the file is read each time, only the parse is reused: on Windows a stat cannot see every
  replacement, D-FIX-CACHE-CONTENT); bounded to 32 entries / 128 MiB of file bytes, oldest evicted.
  Doc objects are shared: clone first.
- Limits: the file size is checked from the open handle's `fstat` before reading (so `JSON.parse`
  never sees more than `maxFileBytes`); `parseLimits` (depth, nodes, textures) are checked in
  `ModelDoc.parse` AFTER `JSON.parse` (V8's JSON.parse is not recursive, so depth cannot overflow the
  stack; the byte cap bounds the parse cost); texture dimensions from the
  declared `width/height` AND from the embedded PNG IHDR (first 24 bytes decoded, no inflate).
  `save` applies the same checks so the store never writes what it would refuse to load.
- Saves of one file are serialized in-process (promise chain per path). `save` order: stat, `createOnly`,
  `ifRevision` (revision of the file ON DISK, not of the cache), snapshot of the current file, atomic
  write, cache update. A failed snapshot aborts the save.
- History: dir `.bbmcp/history/<sha1(rel)>/`, files `<UTC stamp>-<revision>.bbmodel`, plus `index.json`
  (`{version, path, summaries}`; `path` is the root-relative model path, used to find orphans). The directory listing is the source of truth, so a lost or corrupt index
  only loses summaries. A snapshot with the same revision as the newest one is skipped. Count limit,
  then byte cap (strict, oldest first). A snapshot larger than the byte cap is not stored and the existing snapshots are left alone. Before writing,
  `.bbmcp` is realpath'd and must be exactly `<root>/.bbmcp` (a link there gives IO_ERROR before
  anything is created through it). Revert snapshots the current file first and writes the snapshot's
  bytes verbatim; reverting to the current revision is a no-op.
- `list` does not follow symlinks/junctions (no escape, no cycles; Windows cloud files, which
  the directory listing reports as links but lstat does not, are listed: D-FIX-LIST-REPARSE),
  skips dot folders and `node_modules`, caps the scan at 200 000 entries (LIMIT_EXCEEDED), starts at the literal prefix of the
  glob (validated through the guard), and matches case-insensitively where the guard does.
- `externalTextureReader`: tries `relative_path` (against the model folder) then `path`, each through
  `resolveReadSync`; only `.png`, regular files, within `maxFileBytes`; everything else is `undefined`.

## Several roots (multi-root)
`createPathGuard(roots: string | string[], opts)` serves one or several root folders; the first is the
primary. Everything below applies only with more than one root; with one root every result is as before.
- **Names:** `assignRootNames` (folder basename, unique ignoring case with -2, -3...). `@<name>/<rel>`
  addresses a root, relative paths resolve against the primary root, absolute paths against any root.
  Unknown name: INVALID_ARGUMENT listing the roots. With one root a leading "@" is an ordinary file name.
- **Ownership:** the DEEPEST root containing the canonical path owns a file (nested roots never overlap).
  `locate(abs)` gives `{root, rel}`; `toRelative`/`toDisplay` give the result path (`@name/rel` for
  non-primary roots, `./@x/...` for a primary path starting with "@"); `resolveReadIn(root, rel)` resolves
  against one given root (used by `list`).
- **Links may not cross roots:** if the lexical path (after `..`) is owned by root A and the canonical
  path by root B, the path went through a link leaving A: PATH_OUTSIDE_ROOT ("links may not cross roots").
  A lexical path in no root keeps the single-root rule (judged by where it lands).
- **Startup errors:** duplicate root (same realpath, ignoring case where the guard is case-insensitive),
  root inside another root's `.bbmcp`.
- **Store:** one cache keyed by realpath; one `HistoryStore` per root (key = root-relative path);
  `list` walks each root against its own relative paths, skips folders owned by a deeper root, sorts by
  (root order, path), cursor = result path of the last item; a glob starting with `@name/` restricts it.
  The external texture reader accepts any root, still through the link rule.
- Tests: `packages/core/test/node/multi-root.test.ts`.

## Deviations from the stub contract (additive)
- `PathGuard` gained `caseInsensitive: boolean` (list globbing and history verification need it) and
  `resolveReadSync(path)` (the texture reader is synchronous). A test double of `PathGuard` must provide them.
- `ModelStoreOptions.maxTextureSize` (default 4096, same as D-LIMITS) enforces "texture dimensions".
- `writeFile` refuses to replace an existing file unless `overwrite: true` (default false), and snapshots a
  replaced `.bbmodel`.
- `history()` of a deleted model still lists its snapshots (FILE_NOT_FOUND only when there are none; it uses
  `PathGuard.resolveMissing`, which needs no write mode). `pruneOrphanHistory(maxAgeMs)` removes the folders of
  models found missing for more than `maxAgeMs`: the first pass that finds a model gone records `missingSince`
  in its index (cleared when the model is back), and a folder goes once that time and its newest snapshot
  (stamp in the file name) are both older than `maxAgeMs`; only folders whose index records `path` are
  considered, links are never followed, read-only guards remove nothing.
- `revert()` works on a deleted
  model (it resolves like a write) and returns `revertedFrom: "none"`. An unparsable current file gives
  `revertedFrom: "unreadable"`.
- `historyLimit: 0` disables snapshots.

## Dependencies on other modules
Only the frozen foundation: `ModelDoc.parse/serialize/revision/textures`, `readPngSize`, `base64ToBytes`,
`BbmcpError`, `nearestNames`.

## Sources (looked up 2026-12-07)
- [Naming Files, Paths, and Namespaces (Microsoft Learn)](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file):
  reserved names incl. superscripts, `NUL.txt` equivalence, trailing dot/space, `\\?\` and `\\.\`,
  drive-relative `C:tmp.txt`, 8.3 aliases may be disabled (so the 8.3 test skips when none exists).
- Node `fs.realpath.native` / `fs.symlink(..., 'junction')` docs, used for canonicalization and tests.

## Tests
`packages/core/test/node/`: `path-guard.test.ts` (one test per escape kind, 58 tests), `model-store.test.ts`,
`history.test.ts`, `glob.test.ts`; helpers `sandbox.ts`, `store-helpers.ts`. Windows-only cases use
`describe.runIf(win32)`. File-symlink tests skip on EPERM; junction tests always run on Windows.
