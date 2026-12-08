/**
 * Root confinement for every filesystem access of the headless server (the security boundary).
 *
 * Strategy (defence in depth, no single check is trusted alone):
 * 1. a lexical screen rejects hostile syntax before the filesystem is touched (NUL, UNC/device
 *    prefixes, alternate data streams, reserved DOS names, trailing dots/spaces, drive-relative
 *    paths);
 * 2. the path is resolved against the root and CANONICALIZED with `realpath` (the target itself,
 *    or its nearest existing ancestor for a file that does not exist yet), which expands `..`,
 *    symlinks, junctions and 8.3 short names;
 * 3. containment is checked on the canonical path (case-insensitively on Windows/macOS), and every
 *    later I/O uses that canonical path, never the user string.
 *
 * Several roots (multi-root, see {@link createPathGuard}): every guarantee holds for every root.
 * The canonical path decides which root owns a file (the deepest root containing it); a path that
 * goes through a link which leaves one root and lands in another is refused (PATH_OUTSIDE_ROOT) so
 * that a link planted in root A can never reach root B. The path is walked component by component
 * and each component canonicalized, so the spelling before the link (8.3 short name, an alias of an
 * ancestor) does not matter. A path inside root A is never treated as inside root B by prefix tricks: containment
 * compares canonical paths up to a separator.
 *
 * Known limits, inherent to path-based APIs: a link swapped in between the check and the open
 * (TOCTOU) is not defended against beyond the atomic-rename write strategy, and hard links to
 * files outside the root cannot be detected. Both require the attacker to already control the
 * contents of the root.
 */
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { BbmcpError, nearestNames } from '../contract/errors.js';

/** Extensions the servers may write (Safety → Writes). */
export const WRITE_EXTENSIONS = ['.bbmodel', '.json', '.png', '.gltf', '.glb', '.bin', '.obj', '.mtl'] as const;

/** Name of the private folder under the root that holds history; never a valid user path. */
export const PRIVATE_DIR = '.bbmcp';

export interface PathGuardOptions {
  /** Refuse every write with WRITE_FORBIDDEN (server --read-only). Default false. */
  readOnly?: boolean;
  /** Allowed write extensions (lowercase, with dot). Default WRITE_EXTENSIONS. */
  writeExtensions?: readonly string[];
  /** Case-insensitive containment check. Default: true on win32 (and darwin), false elsewhere. */
  caseInsensitive?: boolean;
}

/** One root folder served by a guard. */
export interface GuardRoot {
  /** Address name: `@<name>/...` addresses this root (folder basename, made unique with -2, -3...). */
  readonly name: string;
  /** realpath of the folder (resolved once at creation). */
  readonly root: string;
  /** True for the first root: relative paths resolve against it and its results carry no `@name/` prefix. */
  readonly primary: boolean;
}

export interface PathGuard {
  /** realpath of the PRIMARY (first) root (resolved once at creation). */
  readonly root: string;
  /** Every root, primary first. One entry for a single-root guard. */
  readonly roots: readonly GuardRoot[];
  readonly readOnly: boolean;
  /** Whether containment and glob comparisons ignore case. */
  readonly caseInsensitive: boolean;
  /**
   * Resolves a user path for READING an existing file: realpath the target, require it inside a
   * root. Returns the canonical path. A relative path resolves against the primary root;
   * `@<name>/<relative>` (several roots only) against root `name`; an absolute path is accepted
   * when it lies inside any root. A path that goes through a link leaving the root it starts in
   * is refused even when the link lands in another root.
   * @throws PATH_OUTSIDE_ROOT (escape via .., symlink, junction, UNC/device path, ADS, reserved
   *   name), FILE_NOT_FOUND, INVALID_ARGUMENT (unknown @name).
   */
  resolveRead(userPath: string): Promise<string>;
  /** Synchronous twin of {@link PathGuard.resolveRead}, for synchronous consumers (texture readers). */
  resolveReadSync(userPath: string): string;
  /**
   * Resolves a user path for WRITING (file may not exist): realpath the nearest existing parent,
   * require it inside a root, require an allowed extension, refuse in read-only mode. Returns the
   * canonical path (canonical parent + not-yet-existing tail); parents may need creating.
   * @throws PATH_OUTSIDE_ROOT | WRITE_FORBIDDEN | INVALID_ARGUMENT
   */
  resolveWrite(userPath: string): Promise<string>;
  /**
   * Resolves a user path whose file may no longer exist, for READ-ONLY uses (listing the history of
   * a deleted model): same confinement as {@link PathGuard.resolveRead}, but a missing file is not
   * an error and write mode is not required. The tail of a missing path keeps the caller's spelling.
   * @throws PATH_OUTSIDE_ROOT | INVALID_ARGUMENT
   */
  resolveMissing(userPath: string): Promise<string>;
  /**
   * Like {@link PathGuard.resolveRead} for a path relative to ONE given root (no `@name` parsing;
   * "" or "." is the root itself). Used to walk a root (list).
   */
  resolveReadIn(root: GuardRoot, relPath: string): Promise<string>;
  /**
   * Result path of a canonical path: relative to its owning root, forward slashes, prefixed with
   * `@<name>/` for a non-primary root (a primary path that would start with "@" gets "./"), so
   * that it can be passed back unchanged. With one root this is the plain root-relative path.
   * @throws PATH_OUTSIDE_ROOT if inside no root.
   */
  toRelative(absPath: string): string;
  /** Owning root of a canonical path (the deepest root containing it) and the path relative to it. @throws PATH_OUTSIDE_ROOT */
  locate(absPath: string): { root: GuardRoot; rel: string };
  /** Formats a root-relative path as a result path (see {@link PathGuard.toRelative}). */
  toDisplay(root: GuardRoot, rel: string): string;
  /** Looks a root up by `@name` (the name without the "@"); names are unique ignoring case. */
  rootByName(name: string): GuardRoot | undefined;
  /** INVALID_ARGUMENT naming the unknown root and listing the available ones. */
  unknownRoot(name: string, userPath?: string): BbmcpError;
}

/**
 * Names for root folders: the basename of each path, with characters that cannot appear in an
 * `@name/` address replaced by "_", made unique (ignoring case) with -2, -3... in order. A path
 * without a basename (a drive root) is named "root".
 */
export function assignRootNames(paths: readonly string[]): string[] {
  const used = new Set<string>();
  return paths.map((p) => {
    const base = basename(resolve(p)).replace(/[\\/:\u0000-\u001f]/g, '_').trim() || 'root';
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

const IS_WIN = process.platform === 'win32';
const MAX_PATH_CHARS = 4096;
/** Separators accepted between path segments (on POSIX a backslash is an ordinary file name character). */
const SEP_RE = IS_WIN ? /[\\/]/ : /\//;
const RESERVED_DOS = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i;

const outside = (userPath: string, why: string, hint?: string): BbmcpError =>
  new BbmcpError('PATH_OUTSIDE_ROOT', `Path "${shorten(userPath)}" is not allowed: ${why}.`, {
    hint: hint ?? 'Use a path relative to the server root (see model_list).',
  });

function shorten(s: string): string {
  const printable = s.replace(/[\u0000-\u001f]/g, '?');
  return printable.length > 120 ? `${printable.slice(0, 117)}...` : printable;
}

/**
 * Lexical screen run before any filesystem access. The Windows rules apply on win32 only (on
 * POSIX, `\` and `:` are ordinary filename characters).
 * @throws BbmcpError INVALID_ARGUMENT (empty / absurd) | PATH_OUTSIDE_ROOT (hostile syntax)
 */
function assertBasicSyntax(userPath: string): void {
  if (typeof userPath !== 'string' || userPath.trim() === '') {
    throw new BbmcpError('INVALID_ARGUMENT', 'The path is empty.', { hint: 'Pass a path relative to the server root.' });
  }
  if (userPath.length > MAX_PATH_CHARS) {
    throw new BbmcpError('INVALID_ARGUMENT', `The path is longer than ${MAX_PATH_CHARS} characters.`);
  }
  if (userPath.includes('\0')) throw outside(userPath, 'it contains a NUL byte');
}

/** {@link assertBasicSyntax} plus the Windows rules on `userPath`; messages quote `shown` (the full user path). */
function assertSafeSyntax(userPath: string, shown: string = userPath): void {
  assertBasicSyntax(userPath);
  if (!IS_WIN) return;

  if (/^[\\/]{2}/.test(userPath)) {
    throw outside(shown, 'UNC, device and extended-length paths (\\\\server\\share, \\\\?\\, \\\\.\\) are refused');
  }
  let rest = userPath;
  const drive = /^[A-Za-z]:/.exec(userPath);
  if (drive) {
    rest = userPath.slice(2);
    if (!/^[\\/]/.test(rest)) throw outside(shown, 'drive-relative paths (C:name) are refused');
  }
  if (rest.includes(':')) throw outside(shown, 'alternate data streams (":" in a name) are refused');
  if (/[<>"|?*\u0000-\u001f]/.test(rest)) throw outside(shown, 'it contains characters that are illegal on Windows (or a device namespace prefix)');
  for (const seg of rest.split(/[\\/]/)) {
    if (seg === '' || seg === '.' || seg === '..') continue;
    if (/[. ]$/.test(seg)) throw outside(shown, `"${seg}" ends with a dot or space, which Windows silently strips`);
    const stem = (seg.split('.')[0] ?? '').replace(/ +$/, '');
    if (RESERVED_DOS.test(stem)) throw outside(shown, `"${seg}" is a reserved DOS device name`);
  }
}

interface Canonical {
  /** Canonical existing part + not-yet-existing tail. */
  path: string;
  /** True when the full path exists. */
  exists: boolean;
  /** Number of not-yet-existing trailing segments. */
  missing: number;
}

const isMissingCode = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

const danglingLink = (userPath: string): BbmcpError =>
  outside(userPath, 'it goes through a link that cannot be resolved');

const ioFailure = (userPath: string, e: unknown): BbmcpError =>
  new BbmcpError('IO_ERROR', `Cannot access "${shorten(userPath)}": ${(e as Error).message}`);

/** realpath of `abs`, or of its nearest existing ancestor plus the missing tail. */
function canonicalizeSync(abs: string, userPath: string): Canonical {
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return { path: tail.length ? join(real, ...tail) : real, exists: tail.length === 0, missing: tail.length };
    } catch (e) {
      if (!isMissingCode(e)) throw ioFailure(userPath, e);
    }
    try {
      lstatSync(cur);
      throw danglingLink(userPath); // the entry exists but realpath failed: broken link
    } catch (e) {
      if (e instanceof BbmcpError) throw e;
      if (!isMissingCode(e)) throw ioFailure(userPath, e);
    }
    const parent = dirname(cur);
    if (parent === cur) throw outside(userPath, 'no part of it exists on this machine (unknown drive?)');
    tail.unshift(basename(cur));
    cur = parent;
  }
}

async function canonicalize(abs: string, userPath: string): Promise<Canonical> {
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(cur);
      return { path: tail.length ? join(real, ...tail) : real, exists: tail.length === 0, missing: tail.length };
    } catch (e) {
      if (!isMissingCode(e)) throw ioFailure(userPath, e);
    }
    try {
      await lstat(cur);
      throw danglingLink(userPath);
    } catch (e) {
      if (e instanceof BbmcpError) throw e;
      if (!isMissingCode(e)) throw ioFailure(userPath, e);
    }
    const parent = dirname(cur);
    if (parent === cur) throw outside(userPath, 'no part of it exists on this machine (unknown drive?)');
    tail.unshift(basename(cur));
    cur = parent;
  }
}

/** One existing component of a lexical path: whether it is a link (symlink or junction) and its realpath. */
interface Probe {
  link: boolean;
  real: string;
}

function probeSync(p: string, userPath: string): Probe | undefined {
  try {
    const link = lstatSync(p).isSymbolicLink();
    return { link, real: realpathSync.native(p) };
  } catch (e) {
    if (isMissingCode(e)) return undefined;
    throw ioFailure(userPath, e);
  }
}

async function probe(p: string, userPath: string): Promise<Probe | undefined> {
  try {
    const link = (await lstat(p)).isSymbolicLink();
    return { link, real: await realpath(p) };
  } catch (e) {
    if (isMissingCode(e)) return undefined;
    throw ioFailure(userPath, e);
  }
}

/**
 * Creates a guard for one root folder or for several (each must exist; realpath'd at startup).
 *
 * Normative checks for every user path, BEFORE touching the filesystem where possible:
 * - reject empty paths, NUL bytes, Windows device/UNC/extended prefixes (`\\?\`, `\\.\`,
 *   `\\server\share`, `//server`), alternate data streams (`file.png:stream`, any ':' after the
 *   drive letter), reserved DOS names as any path segment (CON, PRN, AUX, NUL, COM1-9, LPT1-9,
 *   with or without extension, case-insensitive), trailing dots/spaces in segments on Windows;
 * - resolve against the root; realpath the target (read) or the nearest existing ancestor (write);
 *   require `realpath === root || realpath.startsWith(root + sep)`, compared exactly on the
 *   canonical paths (realpath already maps case variants to the on-disk case); this defeats `..`,
 *   symlinks and junctions;
 * - the history folder `<root>/.bbmcp` is never a valid user path (PATH_OUTSIDE_ROOT).
 * One unit test per escape kind (packages/core/test/node/path-guard.test.ts).
 *
 * Several roots (the first is the primary): a relative path resolves against the primary root,
 * `@<name>/<relative>` against the root called `name` (folder basename, see {@link assignRootNames};
 * with ONE root a leading "@" is an ordinary file name, exactly as before), an absolute path is
 * accepted when it lies inside any root. A file belongs to the DEEPEST root that contains its
 * canonical path, so nested roots never overlap. A path that goes through a link leaving one root
 * and landing in another is refused: links may not cross roots (judged component by component). Two roots may not be the
 * same folder, and a root may not live inside another root's `.bbmcp`.
 *
 * @throws BbmcpError FILE_NOT_FOUND (root missing) | INVALID_ARGUMENT (root not a directory,
 *   duplicate root, root inside a `.bbmcp` folder)
 */
export async function createPathGuard(roots: string | readonly string[], opts: PathGuardOptions = {}): Promise<PathGuard> {
  const given = typeof roots === 'string' ? [roots] : [...roots];
  if (given.length === 0) throw new BbmcpError('INVALID_ARGUMENT', 'No root folder was given.');
  for (const r of given) {
    if (typeof r !== 'string' || r === '') throw new BbmcpError('INVALID_ARGUMENT', 'The root path is empty.');
  }
  const names = assignRootNames(given);

  const readOnly = opts.readOnly ?? false;
  const caseInsensitive = opts.caseInsensitive ?? (IS_WIN || process.platform === 'darwin');
  const extensions = new Set((opts.writeExtensions ?? WRITE_EXTENSIONS).map((e) => e.toLowerCase()));
  const fold = (s: string): string => (caseInsensitive ? s.toLowerCase() : s);
  // Containment compares CANONICAL paths exactly (SEC-3): realpath already returns the on-disk case
  // on both sides, and folding case here would let a sibling folder that differs only in case
  // ("root" next to "Root" in a case-sensitive directory or volume) pass as inside the root. Case
  // variants of the root itself are still accepted, because realpath maps them to the real case.
  // Only the drive letter is normalized (it carries no on-disk case).
  const driveNorm = (s: string): string => (IS_WIN && /^[a-z]:/.test(s) ? s[0]!.toUpperCase() + s.slice(1) : s);

  interface Entry {
    info: GuardRoot;
    /** Canonical root, drive letter normalized. */
    exact: string;
    /** `exact` plus a trailing separator. */
    prefix: string;
    foldExact: string;
    foldPrefix: string;
  }
  const entries: Entry[] = [];
  for (const [i, root] of given.entries()) {
    let realRoot: string;
    try {
      realRoot = await realpath(resolve(root));
    } catch (e) {
      if (isMissingCode(e)) throw new BbmcpError('FILE_NOT_FOUND', `Root folder "${root}" does not exist.`);
      throw new BbmcpError('IO_ERROR', `Cannot open root folder "${root}": ${(e as Error).message}`);
    }
    if (!(await stat(realRoot)).isDirectory()) {
      throw new BbmcpError('INVALID_ARGUMENT', `Root "${root}" is not a directory.`);
    }
    const exact = driveNorm(realRoot);
    const prefix = exact.endsWith(sep) ? exact : exact + sep;
    entries.push({
      info: { name: names[i]!, root: realRoot, primary: i === 0 },
      exact,
      prefix,
      foldExact: fold(exact),
      foldPrefix: fold(prefix),
    });
  }
  for (const [i, a] of entries.entries()) {
    for (const b of entries.slice(i + 1)) {
      if (a.foldExact === b.foldExact) {
        throw new BbmcpError('INVALID_ARGUMENT', `Roots "${given[i]}" and "${given[entries.indexOf(b)]}" are the same folder (${a.info.root}).`, {
          hint: 'Give every --root once.',
        });
      }
      for (const [outer, inner] of [[a, b], [b, a]] as const) {
        if (inner.foldPrefix.startsWith(`${outer.foldPrefix}${fold(PRIVATE_DIR)}${sep}`)) {
          throw new BbmcpError('INVALID_ARGUMENT', `Root "${inner.info.root}" is inside ${PRIVATE_DIR}, the private history folder of root "${outer.info.root}".`, {
            hint: `Choose a root outside "${PRIVATE_DIR}" folders.`,
          });
        }
      }
    }
  }
  const multi = entries.length > 1;
  /** A link crossing found by the walk: it leaves root `from` and lands in root `to`. */
  type Crossing = { from: Entry; to: Entry } | undefined;
  const primary = entries[0]!;
  const rootList = entries.map((e) => `@${e.info.name}${e.info.primary ? ' (primary)' : ''}`).join(', ');

  const entryOf = (g: GuardRoot): Entry => {
    const e = entries.find((x) => x.info === g || (x.info.root === g.root && x.info.name === g.name));
    if (!e) throw new BbmcpError('INVALID_ARGUMENT', 'That root does not belong to this guard.');
    return e;
  };

  /** Deepest root containing a CANONICAL path, and the path below it. */
  const ownerOf = (canonical: string): { entry: Entry; rel: string } | undefined => {
    const c = driveNorm(canonical);
    let best: { entry: Entry; rel: string } | undefined;
    for (const e of entries) {
      const rel = c === e.exact ? '' : c.startsWith(e.prefix) ? c.slice(e.prefix.length) : undefined;
      if (rel !== undefined && (!best || e.exact.length > best.entry.exact.length)) best = { entry: e, rel };
    }
    return best;
  };

  /**
   * Links that cross roots (SEC-MR-1). The path is walked one component at a time from the
   * filesystem root, and every existing component is canonicalized on its own, so the part BEFORE
   * a link is judged by where it really is, however it was spelled (8.3 short name, case, an alias
   * of an ancestor folder). The walk remembers the last root it was in ("current"), also across an
   * excursion outside every root. A link component, or a plain component reached from outside
   * every root, that lands in a root other than "current" crosses roots. Descending through plain
   * folders into a nested root is not a crossing. A link living outside every root, reached before
   * any root, is judged by where it lands (D-MULTIROOT-LINKS).
   */
  const judgeWalk = (steps: readonly (Probe | undefined)[]): Crossing => {
    let current: Entry | undefined;
    let previous: Entry | undefined;
    for (const step of steps) {
      if (!step) break; // first missing component: the rest is a lexical tail, it holds no link
      const owner = ownerOf(step.real)?.entry;
      if (owner && current && owner !== current && (step.link || previous !== current)) return { from: current, to: owner };
      if (owner) current = owner;
      previous = owner;
    }
    return undefined;
  };

  /** Every prefix of an absolute lexical path, filesystem root first. */
  const prefixesOf = (lexical: string): string[] => {
    const { root } = parse(lexical);
    const out = [root];
    let cur = root;
    for (const seg of lexical.slice(root.length).split(sep)) {
      if (seg === '') continue;
      cur = join(cur, seg);
      out.push(cur);
    }
    return out;
  };

  /** Fast path: a path spelled exactly as its canonical form went through no link and no alias. */
  const spelledCanonically = (lexical: string, c: Canonical): boolean => !multi || driveNorm(lexical) === driveNorm(c.path);

  const crossingSync = (lexical: string, c: Canonical, userPath: string): Crossing => {
    if (spelledCanonically(lexical, c)) return undefined;
    const steps: (Probe | undefined)[] = [];
    for (const p of prefixesOf(lexical)) {
      const step = probeSync(p, userPath);
      steps.push(step);
      if (!step) break;
    }
    return judgeWalk(steps);
  };

  const crossing = async (lexical: string, c: Canonical, userPath: string): Promise<Crossing> => {
    if (spelledCanonically(lexical, c)) return undefined;
    return judgeWalk(await Promise.all(prefixesOf(lexical).map((p) => probe(p, userPath))));
  };

  const rootByName = (name: string): GuardRoot | undefined => {
    const wanted = name.toLowerCase();
    return entries.find((e) => e.info.name.toLowerCase() === wanted)?.info;
  };

  const unknownRoot = (name: string, userPath?: string): BbmcpError =>
    new BbmcpError('INVALID_ARGUMENT', `Unknown root "@${shorten(name)}"${userPath === undefined ? '' : ` in path "${shorten(userPath)}"`}. Available roots: ${rootList}.`, {
      hint: `Address another root as "@name/relative/path"; a path without "@" is relative to the primary root (@${primary.info.name}). model_list shows the files of every root.`,
      candidates: entries.map((e) => `@${e.info.name}`).slice(0, 10),
    });

  const toDisplay = (root: GuardRoot, rel: string): string => {
    if (!multi) return rel;
    if (root.primary) return rel.startsWith('@') ? `./${rel}` : rel;
    return rel === '' ? `@${root.name}` : `@${root.name}/${rel}`;
  };

  const locate = (absPath: string): { root: GuardRoot; rel: string } => {
    const own = ownerOf(absPath);
    if (!own) throw outside(absPath, multi ? 'it is outside every server root' : 'it is outside the server root');
    return { root: own.entry.info, rel: own.rel.split(sep).join('/') };
  };

  // ---------------------------------------------------------------- user path -> target
  interface Target {
    start: Entry;
    /** Path below `start` (relative; or absolute, for a path with no @name). */
    inner: string;
  }

  const parseUser = (userPath: string): Target => {
    assertBasicSyntax(userPath);
    if (multi && userPath.startsWith('@')) {
      const sepAt = SEP_RE.exec(userPath);
      const name = userPath.slice(1, sepAt ? sepAt.index : userPath.length);
      const found = rootByName(name);
      if (!found) throw unknownRoot(name, userPath);
      let inner = sepAt ? userPath.slice(sepAt.index) : '';
      while (inner !== '' && SEP_RE.test(inner[0]!)) inner = inner.slice(1);
      if (inner !== '') {
        if (isAbsolute(inner) || (IS_WIN && /^[A-Za-z]:/.test(inner))) {
          throw new BbmcpError('INVALID_ARGUMENT', `"@${found.name}/" must be followed by a path relative to that root (got "${shorten(userPath)}").`, {
            hint: 'Use either "@name/relative/path" or an absolute path, not both.',
          });
        }
        assertSafeSyntax(inner, userPath);
      }
      return { start: entryOf(found), inner };
    }
    assertSafeSyntax(userPath);
    return { start: primary, inner: userPath };
  };

  const lexicalOf = (t: Target): string => resolve(t.start.info.root, t.inner);

  const outsideRoots = (userPath: string): BbmcpError =>
    multi
      ? outside(userPath, 'it resolves outside every server root', `Only files under the server roots are accessible (${rootList}): pass a path relative to the primary root, "@name/relative/path" for another root, or an absolute path inside a root; model_list shows the files.`)
      : outside(userPath, 'it resolves outside the server root', `Only files under the server root are accessible: pass a path relative to it (${primary.info.root}) or an absolute path inside it; model_list shows the files.`);

  /**
   * Admits a canonical path: it must be inside some root, must not cross roots through a link, and
   * must not enter `.bbmcp`. Returns the owning root.
   */
  const admit = (canonical: string, cross: Crossing, userPath: string): Entry => {
    const own = ownerOf(canonical);
    if (!own) throw outsideRoots(userPath);
    if (cross) {
      throw outside(userPath, `it goes through a link that leaves root @${cross.from.info.name} and lands in root @${cross.to.info.name} (links may not cross roots)`, `Address the file in its own root: "@${own.entry.info.name}/..." or its absolute path.`);
    }
    if (fold(own.rel.split(sep)[0] ?? '') === PRIVATE_DIR) {
      throw outside(userPath, `${PRIVATE_DIR} is reserved for the server's own history`);
    }
    return own.entry;
  };

  const notFound = (userPath: string, c: Canonical, listing: () => string[]): BbmcpError => {
    let candidates: string[] | undefined;
    if (c.missing === 1) {
      try {
        candidates = nearestNames(basename(c.path), listing()).slice(0, 5);
      } catch {
        candidates = undefined;
      }
    }
    return new BbmcpError('FILE_NOT_FOUND', `File "${shorten(userPath)}" does not exist.`, {
      hint: multi ? 'Use model_list to see the files under the roots.' : 'Use model_list to see the files under the root.',
      ...(candidates?.length ? { candidates } : {}),
    });
  };

  const assertWritesEnabled = (): void => {
    if (readOnly) {
      throw new BbmcpError('WRITE_FORBIDDEN', 'The server is read-only (--read-only); writes are disabled.', {
        hint: 'Restart the server without --read-only to allow writes.',
      });
    }
  };

  const assertExtension = (userPath: string, canonical: string): void => {
    const ext = extname(basename(canonical)).toLowerCase();
    if (!extensions.has(ext)) {
      throw new BbmcpError('WRITE_FORBIDDEN', `Writing "${ext || '(no extension)'}" files is not allowed (${shorten(userPath)}).`, {
        hint: `Allowed extensions: ${[...extensions].join(', ')}.`,
      });
    }
  };

  const finishRead = (c: Canonical, cross: Crossing, userPath: string): string => {
    admit(c.path, cross, userPath);
    if (!c.exists) throw notFound(userPath, c, () => readdirSync(dirname(c.path)));
    return c.path;
  };

  const inRoot = (root: GuardRoot, relPath: string): { lexical: string; shown: string } => {
    const entry = entryOf(root);
    if (relPath !== '' && relPath !== '.') {
      if (isAbsolute(relPath)) throw outside(relPath, 'a path relative to a root is expected');
      assertSafeSyntax(relPath);
    }
    return { lexical: resolve(entry.info.root, relPath), shown: toDisplay(entry.info, relPath === '.' ? '' : relPath) || '.' };
  };

  return {
    root: primary.info.root,
    roots: entries.map((e) => e.info),
    readOnly,
    caseInsensitive,
    toDisplay,
    locate,
    rootByName,
    unknownRoot,

    async resolveRead(userPath) {
      const lexical = lexicalOf(parseUser(userPath));
      const c = await canonicalize(lexical, userPath);
      return finishRead(c, await crossing(lexical, c, userPath), userPath);
    },

    resolveReadSync(userPath) {
      const lexical = lexicalOf(parseUser(userPath));
      const c = canonicalizeSync(lexical, userPath);
      return finishRead(c, crossingSync(lexical, c, userPath), userPath);
    },

    async resolveReadIn(root, relPath) {
      const { lexical, shown } = inRoot(root, relPath);
      const c = await canonicalize(lexical, shown);
      return finishRead(c, await crossing(lexical, c, shown), shown);
    },

    async resolveMissing(userPath) {
      const lexical = lexicalOf(parseUser(userPath));
      const c = await canonicalize(lexical, userPath);
      admit(c.path, await crossing(lexical, c, userPath), userPath);
      return c.path;
    },

    async resolveWrite(userPath) {
      assertWritesEnabled();
      const lexical = lexicalOf(parseUser(userPath));
      const c = await canonicalize(lexical, userPath);
      admit(c.path, await crossing(lexical, c, userPath), userPath);
      assertExtension(userPath, c.path);
      if (c.missing > 0) {
        // The nearest existing ancestor must be a directory we can create under.
        let ancestor = c.path;
        for (let i = 0; i < c.missing; i++) ancestor = dirname(ancestor);
        if (!(await stat(ancestor)).isDirectory()) {
          throw new BbmcpError('INVALID_ARGUMENT', `Cannot create "${shorten(userPath)}": a parent is a file, not a folder.`);
        }
      }
      return c.path;
    },

    toRelative(absPath) {
      const { root, rel } = locate(absPath);
      return toDisplay(root, rel);
    },
  };
}
