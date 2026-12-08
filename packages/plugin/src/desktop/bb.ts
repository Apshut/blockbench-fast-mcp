/**
 * Structural view of the Blockbench 5 globals the desktop adapter uses. Production code passes
 * `globalThis` (see {@link liveBlockbench}); tests pass small fakes with the same shapes. Each
 * member is documented with the Blockbench source it mirrors (JannisX11/blockbench, commit
 * a9603c8f, package 5.2.4; links in ../../README.md).
 */

/** A node in Blockbench's outliner: Group or OutlinerElement (Cube, Mesh, Locator...). */
export interface LiveNode {
  uuid: string;
  name: string;
  /** 'group' for groups; element type ('cube', 'mesh', ...) for elements. */
  type: string;
  /** Groups: child nodes in outliner order. */
  children?: LiveNode[];
  /** Merges saved data into the node (`Group.extend`, `Cube.extend`, `Mesh.extend`). */
  extend(data: Record<string, unknown>): unknown;
  /** Removes the node from the project (`OutlinerNode.remove`; `Group.remove(undo)`). */
  remove(undo?: boolean): unknown;
  /** Cube/Mesh faces (`CubeFace`/`MeshFace`), reset before re-applying saved face data. */
  faces?: Record<string, { reset(): unknown }>;
  /** Redraws the node in the 3D preview (`NodePreviewController.updateAll`). */
  preview_controller?: { updateAll(node: LiveNode): void };
  /** `OutlinerNode.markAsSelected`. */
  markAsSelected?(descendants?: boolean): unknown;
  /** Class with its `Property` registry (`Cube.properties`, `Group.properties`...). */
  constructor: { properties?: Record<string, { reset(target: object): void }> };
}

/** `Texture` instance. */
export interface LiveTexture {
  uuid: string;
  name: string;
  extend(data: Record<string, unknown>): unknown;
  /** Sets `source`, marks the texture internal and reloads the image. */
  fromDataURL(dataUrl: string): unknown;
  /** Adds to the project's texture list; `add(false)` records no undo step of its own. */
  add(undo?: boolean): unknown;
  /** Removes from the project; `remove(true)` records no undo step of its own. */
  remove(noUpdate?: boolean): unknown;
}

/**
 * `Animation` instance (js/animations/animation.js). Blockbench's undo system rebuilds one from
 * saved data with `new Animation()`, `uuid = ...`, `extend(data).add(false)` and drops one with
 * `remove(false)`; the adapter does the same.
 */
export interface LiveAnimation {
  uuid: string;
  name: string;
  selected?: boolean;
  /** Merges saved (bbmodel) animation data: properties, animators and keyframes. */
  extend(data: Record<string, unknown>): LiveAnimation;
  /** Adds to `Animator.animations`; `add(false)` records no undo step of its own. */
  add(undo?: boolean): LiveAnimation;
  /** Removes from `Animator.animations`; `remove(false)` records no undo step and asks nothing. */
  remove(undo?: boolean, removeFromFile?: boolean): unknown;
  /** Makes it the animation shown in the timeline. */
  select?(): unknown;
}

/** Arguments of `Undo.initEdit` / `finishEdit` used by the adapter (js/undo.js `UndoSystem.save`). */
export interface UndoAspects {
  elements?: LiveNode[];
  groups?: LiveNode[];
  outliner?: boolean;
  textures?: LiveTexture[];
  texture_order?: boolean;
  bitmap?: boolean;
  uv_mode?: boolean;
  selection?: boolean;
  /** Animations saved before / after the edit (added, changed or removed by uuid on undo). */
  animations?: LiveAnimation[];
}

export interface UndoEntryLike {
  action: string;
  time: number;
  type: string;
}

export interface LiveProject {
  uuid: string;
  name: string;
  save_path: string;
  saved: boolean;
  box_uv: boolean;
  texture_width: number;
  texture_height: number;
  format: { id: string; name?: string };
  /** Makes this project the active tab. */
  select(): unknown;
}

/** One export / load codec (`Codec` in js/io/codec.ts). */
export interface LiveCodec {
  compile(options?: Record<string, unknown>): unknown;
  load?(model: unknown, file: { path: string; name?: string; no_file?: boolean }): unknown;
  write?(content: unknown, path: string): unknown;
  /** What `write` runs once the file is written: Project.save_path, name, saved flag, recent projects. */
  afterSave?(path: string): void;
}

/** The Blockbench globals used by the adapter. */
export interface BlockbenchGlobals {
  Group: (new (data: Record<string, unknown>, uuid?: string) => LiveNode & { init(): LiveNode }) & { all: LiveNode[] };
  OutlinerElement: { fromSave(data: Record<string, unknown>, keepUuid: boolean): LiveNode };
  OutlinerNode: { uuids: Record<string, LiveNode | undefined> };
  Outliner: { loadJSON(outliner: unknown, addToProject?: boolean): void; elements: LiveNode[] };
  Texture: (new (data: Record<string, unknown>, uuid?: string) => LiveTexture) & { all: LiveTexture[] };
  Undo: {
    initEdit(aspects: UndoAspects): unknown;
    finishEdit(action: string, aspects?: UndoAspects): UndoEntryLike | undefined;
    cancelEdit(revertChanges?: boolean): void;
    undo(): void;
    redo(): void;
    history: UndoEntryLike[];
    index: number;
  };
  Canvas: { updateAll(): void };
  /** The active project, or null/undefined when none is open. */
  Project: LiveProject | null | undefined;
  ModelProject: { all: LiveProject[] };
  Codecs: Record<string, LiveCodec | undefined>;
  Formats: Record<string, unknown>;
  /** `newProject(format)` from js/io/project.ts. */
  newProject(format: unknown): boolean;
  unselectAllElements(): void;
  updateSelection(): void;
  /** `Animation` class; optional in the type because fakes without animation support omit it. */
  Animation?: new () => LiveAnimation;
  /** Animation mode state: the project's animations, whether the Animate tab is open, and the pose preview. */
  Animator?: { animations: LiveAnimation[]; open?: boolean; preview?(): void };
  /** Actions; `BarItems.focus_on_selection` frames the selection in the main viewport. */
  BarItems: Record<string, { trigger?(event?: unknown): unknown; click?(event?: unknown): unknown } | undefined>;
}

/** The real globals, typed structurally. Call only inside Blockbench. */
export function liveBlockbench(): BlockbenchGlobals {
  return globalThis as unknown as BlockbenchGlobals;
}
