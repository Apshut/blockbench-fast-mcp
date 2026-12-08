/**
 * Confinement of desktop file paths (exports, import sources, reference images, "save as") to the
 * folder chosen in the plugin settings. Lexical checks in the spirit of core/node's PathGuard,
 * without filesystem access (core/node is Node-only and the plugin must not import it):
 * resolve against the folder, refuse anything that leaves it, and refuse Windows device, UNC,
 * reserved-name and alternate-data-stream paths. Blockbench's scoped fs (same folder) is lexical
 * too, so links are refused separately by {@link assertNoLinks} before every file access (SEC-5).
 */
import { BbmcpError } from '@bbmcp/core';

/** The `path` functions used (Node's `path` module: `requireNativeModule('path')`, no prompt). */
export interface PathModule {
  sep: string;
  isAbsolute(p: string): boolean;
  resolve(...parts: string[]): string;
  relative(from: string, to: string): string;
  extname(p: string): string;
}

/** Extensions the desktop tools may write (same allowlist as headless). */
export const WRITE_EXTENSIONS = ['.bbmodel', '.json', '.png', '.gltf', '.glb', '.bin', '.obj', '.mtl'] as const;

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

export interface ConfinedPathGuard {
  /** The confinement folder (absolute). */
  readonly root: string;
  /**
   * Resolves `input` (relative to the folder, or absolute inside it) to an absolute path.
   * @throws BbmcpError PATH_OUTSIDE_ROOT | WRITE_FORBIDDEN (write with a bad extension) | INVALID_ARGUMENT
   */
  resolve(input: string, mode: 'read' | 'write'): string;
  /** Path relative to the folder with forward slashes (for results). */
  display(absolute: string): string;
}

/** Directory listing with entry types (`fs.readdirSync(dir, { withFileTypes: true })`). */
export type ReaddirTyped = (dir: string) => Array<{ name: string; isSymbolicLink(): boolean }>;

/**
 * What a path opens, links followed: `fs.statSync(p, { bigint: true, throwIfNoEntry: false })`
 * (undefined when nothing is there). Two names open the same entry when `dev` and `ino` match.
 */
export type FileIdentity = (abs: string) => { dev: bigint | number; ino: bigint | number } | undefined;

/**
 * Refuses `abs` when any EXISTING path component below `root` is a symbolic link or junction.
 * Both the plugin's guard and Blockbench's scoped fs are lexical, so a link inside the export
 * folder would otherwise let exports and reads escape it. The scoped fs has no `lstat`, so links
 * come from the directory listing (libuv marks every Windows reparse point as a link, junctions
 * included, and also OneDrive Files On-Demand entries, which are refused the same way).
 *
 * Each name is matched to the listed entry the OS opens: the exact name first, else the only
 * entry it equals case-insensitively (Windows) after NFC normalization. Any other spelling the OS
 * still resolves (a Windows 8.3 short name such as `LONGJU~1`, a case or Unicode variant on a
 * volume that folds names differently, or a name several entries fold to) is matched by identity
 * (`identity`: device and inode, links followed): every listed entry that is the same file or
 * folder is checked, so an alias cannot hide the link behind it. A name that opens nothing does
 * not exist yet: nothing below it can be a link.
 * @throws BbmcpError PATH_OUTSIDE_ROOT
 */
export function assertNoLinks(
  root: string,
  abs: string,
  path: PathModule,
  readdir: ReaddirTyped,
  windows: boolean,
  identity: FileIdentity,
): void {
  const rel = path.relative(root, abs);
  if (!rel) return;
  const fold = (s: string) => (windows ? s.normalize('NFC').toLowerCase() : s.normalize('NFC'));
  const refuse = (why: string, hint: string) => new BbmcpError('PATH_OUTSIDE_ROOT', `Path "${rel}" ${why}.`, { hint });
  const idOf = (p: string) => {
    try {
      return identity(p);
    } catch {
      throw refuse(`cannot be checked: "${p}" could not be read`, 'Use a path inside the export folder that Blockbench can read.');
    }
  };
  let dir = root;
  for (const seg of rel.split(/[\\/]/)) {
    if (!seg) continue;
    let entries: ReturnType<ReaddirTyped>;
    try {
      entries = readdir(dir);
    } catch {
      return; // this folder does not exist yet: nothing below it can be a link
    }
    const exact = entries.filter((e) => e.name === seg);
    let hits = exact.length ? exact : entries.filter((e) => fold(e.name) === fold(seg));
    if (hits.length !== 1) {
      const target = idOf(path.resolve(dir, seg));
      if (!target) return; // the name opens nothing: it does not exist yet
      if (!target.ino) {
        throw refuse(`uses "${seg}", which this file system cannot match to a listed entry (no file ids)`, 'Use the full folder and file names, as a file explorer shows them.');
      }
      hits = entries.filter((e) => {
        const id = idOf(path.resolve(dir, e.name));
        return id !== undefined && String(id.dev) === String(target.dev) && String(id.ino) === String(target.ino);
      });
      if (!hits.length) {
        throw refuse(`uses "${seg}", which opens an entry the folder listing does not show`, 'Use the full folder and file names, as a file explorer shows them.');
      }
    }
    const link = hits.find((e) => e.isSymbolicLink());
    if (link) {
      const alias = link.name === seg ? '' : ` (another name of "${link.name}")`;
      throw windows
        ? refuse(
            `goes through "${seg}"${alias}, which Windows lists as a link: a symbolic link or junction, or a OneDrive Files On-Demand file or folder. Links inside the export folder are refused`,
            'Use a real folder inside the export folder. Inside a OneDrive-synced folder, OneDrive files and folders are listed as links: choose an export folder outside OneDrive.',
          )
        : refuse(`goes through "${seg}"${alias}, a link; links inside the export folder are refused`, 'Use a real folder inside the export folder.');
    }
    dir = path.resolve(dir, hits[0]!.name);
  }
}

/**
 * Creates the guard for `folder`. `windows` selects Windows rules (drive letters, case-insensitive,
 * device/ADS/reserved names); pass `process.platform === 'win32'`, or SystemInfo.platform in Blockbench.
 * @throws BbmcpError WRITE_FORBIDDEN when no folder is configured.
 */
export function createConfinedPathGuard(folder: string, path: PathModule, windows: boolean): ConfinedPathGuard {
  if (!folder || !path.isAbsolute(folder)) {
    throw new BbmcpError('WRITE_FORBIDDEN', 'No export folder is configured in Blockbench.', {
      hint: 'Set an absolute folder in File > Preferences > Settings > Blockbench MCP > "Export folder", then retry.',
    });
  }
  const root = path.resolve(folder);

  const outside = (input: string, why: string) =>
    new BbmcpError('PATH_OUTSIDE_ROOT', `Path "${input}" is not allowed: ${why}.`, {
      hint: `Use a path inside the export folder ${root} (relative paths are resolved against it).`,
    });

  return {
    root,
    resolve(input, mode) {
      if (typeof input !== 'string' || input.trim() === '') {
        throw new BbmcpError('INVALID_ARGUMENT', 'Empty path.');
      }
      if (input.includes('\0')) throw outside(input, 'it contains a NUL character');
      if (windows) {
        if (/^[\\/]{2}/.test(input)) throw outside(input, 'UNC and device paths (\\\\server, \\\\?\\, \\\\.\\) are refused');
        const withoutDrive = input.replace(/^[A-Za-z]:/, '');
        if (withoutDrive.includes(':')) throw outside(input, 'alternate data streams are refused');
        for (const seg of input.split(/[\\/]/)) {
          if (seg === '' || seg === '.' || seg === '..') continue;
          if (RESERVED.test(seg.trim())) throw outside(input, `"${seg}" is a reserved device name`);
          if (/[. ]$/.test(seg)) throw outside(input, 'path segments may not end with a dot or space');
        }
      }
      const abs = path.resolve(root, input);
      const rel = path.relative(root, abs);
      if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        throw outside(input, 'it resolves outside the export folder');
      }
      if (mode === 'write') {
        const ext = path.extname(abs).toLowerCase();
        if (!(WRITE_EXTENSIONS as readonly string[]).includes(ext)) {
          throw new BbmcpError('WRITE_FORBIDDEN', `Writing "${ext || '(no extension)'}" files is not allowed.`, {
            hint: `Allowed extensions: ${WRITE_EXTENSIONS.join(', ')}.`,
          });
        }
      }
      return abs;
    },
    display(absolute) {
      return path.relative(root, absolute).split(path.sep).join('/');
    },
  };
}
