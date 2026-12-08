/**
 * Desktop host: which project a tool acts on, compiling it to a `ModelDoc`, confined file access,
 * and the per-session caches (previous revision for `compare`, revision tags for undo entries).
 * Caches are optimizations only: dropping them loses `compare: "previous"` and the revision list
 * of model_history, never data.
 */
import { BbmcpError, ModelDoc, nearestNames } from '@bbmcp/core';
import type { PluginConfig as PluginConfigLike } from '../config/config.js';
import type { BlockbenchGlobals, LiveProject, UndoEntryLike } from './bb.js';
import { createConfinedPathGuard, type ConfinedPathGuard, type PathModule } from './paths.js';

/** File I/O inside the export folder (Blockbench's scoped fs, see ../plugin.ts). */
export interface FileAccess {
  exists(absPath: string): boolean;
  read(absPath: string): Uint8Array;
  write(absPath: string, data: Uint8Array | string): void;
  mkdirp(absDir: string): void;
}

export interface DesktopHostDeps {
  bb: BlockbenchGlobals;
  path: PathModule;
  windows: boolean;
  config: () => PluginConfigLike;
  /** Lazily obtains file access scoped to `folder` (may show Blockbench's permission dialog). */
  files: (folder: string) => FileAccess;
}

/** Revisions around an undo entry created by an MCP edit. */
export interface EditTag {
  before: string;
  after: string;
  summary: string;
}

const PROJECT_ID_LENGTH = 8;

export class DesktopHost {
  readonly bb: BlockbenchGlobals;
  /** Project uuid → document before the last MCP edit (for model_render compare). */
  private readonly previous = new Map<string, ModelDoc>();
  /** Undo entries created by MCP edits → revisions. */
  private readonly tags = new WeakMap<object, EditTag>();

  constructor(private readonly deps: DesktopHostDeps) {
    this.bb = deps.bb;
  }

  /** Short project id used in tool results ("project" field). */
  projectId(p: LiveProject): string {
    return p.uuid.replace(/-/g, '').slice(0, PROJECT_ID_LENGTH);
  }

  projects(): LiveProject[] {
    return [...this.bb.ModelProject.all];
  }

  /**
   * Resolves and activates the target project (D-TARGET): `project` id > open project saved at
   * `file` > active project. Activating another project switches the visible tab.
   * @throws BbmcpError NO_MODEL | NOT_FOUND
   */
  activate(target: { project?: string | undefined; file?: string | undefined }): LiveProject {
    const all = this.projects();
    let p: LiveProject | undefined;
    if (target.project) {
      const key = target.project.toLowerCase().replace(/-/g, '');
      p = all.find((x) => x.uuid.replace(/-/g, '').toLowerCase().startsWith(key) && key.length >= 4);
      if (!p) {
        throw new BbmcpError('NOT_FOUND', `No open project "${target.project}".`, {
          hint: 'Call model_list for the ids of the open projects.',
          candidates: all.map((x) => this.projectId(x)),
        });
      }
    } else if (target.file) {
      p = this.findProjectByFile(target.file);
      if (!p) {
        throw new BbmcpError('NOT_FOUND', `No open project is saved at "${target.file}".`, {
          hint: 'Open the file in Blockbench, or pass "project" from model_list.',
          candidates: nearestNames(target.file, all.map((x) => x.save_path).filter(Boolean)),
        });
      }
    } else {
      p = this.bb.Project ?? undefined;
    }
    if (!p) {
      throw new BbmcpError('NO_MODEL', 'No project is open in Blockbench.', {
        hint: 'Create one with model_create, or open a model in Blockbench.',
      });
    }
    if (this.bb.Project !== p) p.select();
    return p;
  }

  /**
   * Compiles the active project to a document, with every texture embedded as a PNG data URL
   * (`Codecs.project.compile({raw: true, bitmaps: true})`, js/formats/bbmodel.js) so renders and
   * texture ops need no file access.
   */
  compile(): ModelDoc {
    const codec = this.bb.Codecs.project;
    if (!codec) throw new BbmcpError('INTERNAL', 'Blockbench project codec not found.');
    const model = codec.compile({ raw: true, bitmaps: true }) as Record<string, unknown>;
    return ModelDoc.fromModel(withoutSelectionState(model));
  }

  /** Guard for the configured export folder. @throws WRITE_FORBIDDEN when unset. */
  guard(): ConfinedPathGuard {
    return createConfinedPathGuard(this.deps.config().exportFolder, this.deps.path, this.deps.windows);
  }

  /** File access scoped to the export folder. */
  files(): FileAccess {
    return this.deps.files(this.guard().root);
  }

  rememberPrevious(project: LiveProject, doc: ModelDoc): void {
    this.previous.set(project.uuid, doc);
  }

  previousOf(project: LiveProject): ModelDoc | undefined {
    return this.previous.get(project.uuid);
  }

  tag(entry: UndoEntryLike | undefined, tag: EditTag): void {
    if (entry) this.tags.set(entry, tag);
  }

  tagOf(entry: UndoEntryLike): EditTag | undefined {
    return this.tags.get(entry);
  }

  configValue(): PluginConfigLike {
    return this.deps.config();
  }

  private findProjectByFile(file: string): LiveProject | undefined {
    const norm = (s: string) => (this.deps.windows ? s.replace(/\//g, '\\').toLowerCase() : s);
    const candidates: string[] = [norm(file)];
    const folder = this.deps.config().exportFolder;
    if (folder && !this.deps.path.isAbsolute(file)) candidates.push(norm(this.deps.path.resolve(folder, file)));
    return this.projects().find((p) => p.save_path && candidates.includes(norm(p.save_path)));
  }
}

/** Selection flags Blockbench writes into saved groups (`Group.getSaveCopy` copies the instance). */
const SELECTION_KEYS = ['selected', 'primary_selected'] as const;

/**
 * Drops selection flags from compiled groups and elements, normalizes outliner `isOpen` (folding)
 * and animation `selected` to false, and drops empty animators, so that clicking or folding in the
 * outliner, or looking at an animation in the Animate tab, does not change the revision (and fail the agent's next
 * `if_revision`). Not needed for patching: `extend` keeps the live selection when the keys are
 * absent, and rebuilt animations are re-selected by the adapter. Mutates and returns `model`.
 */
export function withoutSelectionState(model: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['groups', 'elements'] as const) {
    const list = model[key];
    if (!Array.isArray(list)) continue;
    for (const item of list as Array<Record<string, unknown>>) {
      for (const k of SELECTION_KEYS) delete item[k];
      // Folding a group in the outliner is UI state: normalize it so it never changes the revision.
      if (key === 'groups' && 'isOpen' in item) item['isOpen'] = false;
    }
  }
  const closeOutliner = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const n of nodes) {
      if (n && typeof n === 'object') {
        const node = n as Record<string, unknown>;
        if ('isOpen' in node) node['isOpen'] = false;
        closeOutliner(node['children']);
      }
    }
  };
  closeOutliner(model['outliner']);
  // Picking an animation in the Animate tab is UI state too (`Animation.getUndoCopy` saves `selected`).
  const animations = model['animations'];
  if (Array.isArray(animations)) {
    for (const a of animations) {
      if (!a || typeof a !== 'object') continue;
      const anim = a as Record<string, unknown>;
      if ('selected' in anim) anim['selected'] = false;
      dropEmptyAnimators(anim);
    }
  }
  return model;
}

/**
 * Removes the animators that hold nothing: no keyframe and no option set. Blockbench creates them
 * on demand (`Animation.getBoneAnimator` runs for every bone while the Animate tab previews an
 * animation, and for the bone you select) and `Animation.getUndoCopy` saves every animator, so
 * without this, looking at an animation would change the revision. They come back by themselves
 * the next time Blockbench needs them.
 */
function dropEmptyAnimators(anim: Record<string, unknown>): void {
  const animators = anim['animators'];
  if (!animators || typeof animators !== 'object' || Array.isArray(animators)) return;
  const all = animators as Record<string, unknown>;
  for (const [key, value] of Object.entries(all)) {
    if (!value || typeof value !== 'object') continue;
    const a = value as Record<string, unknown>;
    const keyframes = a['keyframes'];
    if (Array.isArray(keyframes) && keyframes.length) continue;
    const option = Object.entries(a).some(([k, v]) => k !== 'name' && k !== 'type' && k !== 'keyframes' && !!v);
    if (!option) delete all[key];
  }
  if (!Object.keys(all).length) delete anim['animators'];
}
