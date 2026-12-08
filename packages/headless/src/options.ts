/**
 * Command-line options of blockbench-mcp-headless. Pure parsing (no fs): `parseArgs` returns the
 * options or a usage error; the CLI prints `HELP` for --help.
 */
export const NAME = 'blockbench-mcp-headless';
export const VERSION = '0.2.0';

export type RenderDefault = 'none' | 'thumb' | 'sheet';

export interface HeadlessOptions {
  /**
   * --root <dir> (required, repeatable): the PRIMARY root, the first one given. Every path is
   * confined to the roots (realpath at startup); relative paths resolve against this one.
   */
  root: string;
  /**
   * The other --root folders, in order (set only when more than one was given). Each is addressed
   * as `@<folder name>/<path>`; see the README, "Several roots".
   */
  additionalRoots?: readonly string[];
  /** --read-only: refuse every write (WRITE_FORBIDDEN). */
  readOnly?: boolean;
  /** --render-default none|thumb|sheet: image returned by model_edit when the call omits `render`. Default thumb. */
  renderDefault?: RenderDefault;
  /** --history-limit <n>: snapshots kept per model in <its root>/.bbmcp/history (0 disables). Default 20. */
  historyLimit?: number;
  /** --max-file-mb <n>: largest .bbmodel / PNG / JSON read or written, in MiB. Default 32. */
  maxFileMb?: number;
  /** --blockbench <path>: Blockbench executable for app_control open_in_desktop (default: auto-detect, or $BLOCKBENCH_PATH). */
  blockbenchPath?: string;
}

export const HELP = `${NAME} ${VERSION}
Headless MCP server (stdio) for Blockbench .bbmodel files: inspect, edit, texture, render,
validate, convert and export models without Blockbench. Every path stays inside a --root folder.

Usage:
  ${NAME} --root <dir> [--root <dir2> ...] [options]
  npx -y ${NAME} --root ./models

Options:
  --root <dir>               Required, repeatable. Folder the server may read and write (resolved with
                             realpath). With several roots the first is the primary: relative paths
                             resolve against it, and another root is addressed as "@<folder name>/<path>"
                             (names are the folder basenames, made unique with -2, -3...).
  --read-only                Refuse every write (model_edit, texture_edit, animation_edit, exports, history revert).
  --render-default <mode>    Image returned by model_edit when the call omits "render":
                             none | thumb (default, small iso view) | sheet (4-view contact sheet).
  --history-limit <n>        Revisions kept per model in <its root>/.bbmcp/history (default 20, 0 = off).
  --max-file-mb <n>          Largest model / PNG / JSON file read or written, in MiB (default 32).
  --blockbench <path>        Blockbench executable for app_control open_in_desktop
                             (default: $BLOCKBENCH_PATH, else the standard install locations,
                             then the Windows uninstall registry entries).
  --allow-scripts            Not available: model_script is a phase-2 feature (the server refuses this flag).
  -h, --help                 Show this help and exit.
  -v, --version              Print the version and exit.

Windows: npx is a .cmd file, so clients that start commands without a shell need
"cmd /c npx -y ${NAME} --root <dir>" (or run "node <path to cli.js>" directly).`;

export type ParseResult =
  | { kind: 'run'; options: HeadlessOptions }
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'error'; message: string };

const VALUE_FLAGS = new Set(['--root', '--render-default', '--history-limit', '--max-file-mb', '--blockbench']);

/** Parses argv (without node and script). Accepts "--flag value" and "--flag=value"; `--root` may be repeated. */
export function parseArgs(argv: readonly string[]): ParseResult {
  const opts: Partial<HeadlessOptions> = {};
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i]!;
    let inline: string | undefined;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (arg === '-h' || arg === '--help') return { kind: 'help' };
    if (arg === '-v' || arg === '--version') return { kind: 'version' };
    if (arg === '--allow-scripts') {
      return { kind: 'error', message: '--allow-scripts is not available: model_script (sandboxed scripts) is a phase-2 feature of this server.' };
    }
    if (arg === '--read-only') {
      if (inline !== undefined) return { kind: 'error', message: '--read-only takes no value.' };
      opts.readOnly = true;
      continue;
    }
    if (!VALUE_FLAGS.has(arg)) return { kind: 'error', message: `Unknown option "${arg}". Run with --help to see every flag.` };
    const value = inline ?? argv[++i];
    if (value === undefined || (inline === undefined && value.startsWith('--'))) return { kind: 'error', message: `${arg} needs a value.` };
    switch (arg) {
      case '--root':
        if (!value.trim()) return { kind: 'error', message: '--root must not be empty.' };
        roots.push(value);
        break;
      case '--render-default':
        if (value !== 'none' && value !== 'thumb' && value !== 'sheet') {
          return { kind: 'error', message: `--render-default must be none, thumb or sheet (got "${value}").` };
        }
        opts.renderDefault = value;
        break;
      case '--history-limit': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 1000) return { kind: 'error', message: '--history-limit must be an integer from 0 to 1000.' };
        opts.historyLimit = n;
        break;
      }
      case '--max-file-mb': {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0 || n > 1024) return { kind: 'error', message: '--max-file-mb must be a number above 0 and at most 1024.' };
        opts.maxFileMb = n;
        break;
      }
      case '--blockbench':
        opts.blockbenchPath = value;
        break;
    }
  }
  if (roots.length === 0) return { kind: 'error', message: '--root <dir> is required: the server only touches files inside that folder.' };
  opts.root = roots[0]!;
  if (roots.length > 1) opts.additionalRoots = roots.slice(1);
  return { kind: 'run', options: opts as HeadlessOptions };
}
