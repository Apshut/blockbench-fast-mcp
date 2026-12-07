/**
 * Small fakes of the Blockbench globals the desktop adapter touches, with the semantics of the
 * real classes that matter to the patcher: `extend` merges saved data (absent keys are kept),
 * `init`/`fromSave` register nodes in OutlinerNode.uuids and append them at the root,
 * `Outliner.loadJSON` rebuilds the hierarchy, `remove` unregisters, faces `reset` to no texture.
 */
import type { ModelDoc } from '@bbmcp/core';
import type { BlockbenchGlobals, LiveNode, LiveProject, LiveTexture, UndoAspects, UndoEntryLike } from '../src/desktop/bb.js';
import { elementData } from '../src/desktop/patch.js';

type Data = Record<string, unknown>;

class FakeFace {
  [key: string]: unknown;
  uv: number[] = [0, 0, 0, 0];
  texture: unknown = false;
  reset(): this {
    for (const k of Object.keys(this)) delete this[k];
    this.uv = [0, 0, 0, 0];
    this.texture = false;
    return this;
  }
}

export interface FakeWorld {
  bb: BlockbenchGlobals;
  root: LiveNode[];
  calls: string[];
  undo: { init: UndoAspects[]; finish: Array<{ label: string; aspects: UndoAspects | undefined }>; cancelled: boolean[] };
  /** Name tree "a/b" per node in outliner order, for assertions. */
  tree(): string[];
  node(uuid: string): FakeNodeT;
}

export type FakeNodeT = LiveNode & Data;

export function createFakeBlockbench(): FakeWorld {
  const uuids: Record<string, LiveNode | undefined> = {};
  const root: LiveNode[] = [];
  const groups: LiveNode[] = [];
  const elements: LiveNode[] = [];
  const textures: LiveTexture[] = [];
  const calls: string[] = [];
  const undoLog: FakeWorld['undo'] = { init: [], finish: [], cancelled: [] };
  let parentOf = new Map<string, LiveNode | null>();

  const detach = (node: LiveNode) => {
    const parent = parentOf.get(node.uuid);
    const list = parent ? parent.children! : root;
    const i = list.indexOf(node);
    if (i >= 0) list.splice(i, 1);
  };

  abstract class FakeNode {
    [key: string]: unknown;
    uuid: string;
    name = '';
    abstract type: string;
    preview_controller = { updateAll: (n: LiveNode) => void calls.push(`updateAll:${n.name}`) };
    constructor(data: Data, uuid?: string) {
      this.uuid = uuid ?? (data.uuid as string);
    }
    extend(data: Data): this {
      for (const [k, v] of Object.entries(data)) {
        if (k === 'faces' && v && typeof v === 'object') {
          const faces = (this.faces ??= {}) as Record<string, FakeFace>;
          for (const [f, fd] of Object.entries(v as Record<string, Data>)) Object.assign((faces[f] ??= new FakeFace()), structuredClone(fd));
        } else if (k !== 'uuid' && k !== 'children') {
          this[k] = structuredClone(v);
        }
      }
      return this;
    }
    markAsSelected(): void {
      calls.push(`select:${this.name}`);
    }
  }

  class FakeGroup extends FakeNode {
    type = 'group';
    children: LiveNode[] = [];
    static all = groups;
    constructor(data: Data, uuid?: string) {
      super(data, uuid);
      this.extend(data);
    }
    init(): LiveNode {
      const self = this as unknown as LiveNode;
      uuids[this.uuid] = self;
      groups.push(self);
      root.push(self);
      parentOf.set(this.uuid, null);
      return self;
    }
    remove(): void {
      const self = this as unknown as LiveNode;
      detach(self);
      for (const c of [...this.children]) c.remove(false);
      delete uuids[this.uuid];
      groups.splice(groups.indexOf(self), 1);
      calls.push(`remove:${this.name}`);
    }
  }

  class FakeElement extends FakeNode {
    type: string;
    faces: Record<string, FakeFace> = {};
    constructor(data: Data, uuid?: string) {
      super(data, uuid);
      this.type = (data.type as string) ?? 'cube';
      this.extend(data);
    }
    remove(): void {
      const self = this as unknown as LiveNode;
      detach(self);
      delete uuids[this.uuid];
      elements.splice(elements.indexOf(self), 1);
      calls.push(`remove:${this.name}`);
    }
    static properties = {};
  }

  class FakeTexture implements LiveTexture {
    [key: string]: unknown;
    uuid: string;
    name = '';
    static all = textures;
    constructor(data: Data, uuid?: string) {
      this.uuid = uuid ?? (data.uuid as string);
      this.extend(data);
    }
    extend(data: Data): this {
      Object.assign(this, structuredClone(data));
      return this;
    }
    fromDataURL(url: string): this {
      this.source = url;
      this.internal = true;
      return this;
    }
    add(): this {
      textures.push(this);
      return this;
    }
    remove(): void {
      textures.splice(textures.indexOf(this), 1);
    }
  }

  const project: LiveProject = {
    uuid: '11111111-2222-3333-4444-555555555555',
    name: 'test',
    save_path: '',
    saved: true,
    box_uv: false,
    texture_width: 16,
    texture_height: 16,
    format: { id: 'free' },
    select: () => calls.push('project.select'),
  };

  const bb: BlockbenchGlobals = {
    Group: FakeGroup as unknown as BlockbenchGlobals['Group'],
    OutlinerElement: {
      fromSave(data: Data, keepUuid: boolean) {
        const el = new FakeElement(data, keepUuid ? (data.uuid as string) : undefined) as unknown as LiveNode;
        uuids[el.uuid] = el;
        elements.push(el);
        root.push(el);
        parentOf.set(el.uuid, null);
        return el;
      },
    },
    OutlinerNode: { uuids },
    Outliner: {
      elements,
      loadJSON(outliner: unknown) {
        calls.push('loadJSON');
        root.length = 0;
        for (const g of groups) g.children!.length = 0;
        parentOf = new Map();
        const walk = (list: unknown[], target: LiveNode[], parent: LiveNode | null) => {
          for (const item of list) {
            const uuid = typeof item === 'string' ? item : (item as { uuid: string }).uuid;
            const node = uuids[uuid];
            if (!node) continue;
            target.push(node);
            parentOf.set(uuid, parent);
            if (typeof item !== 'string') walk((item as { children: unknown[] }).children ?? [], node.children!, node);
          }
        };
        walk(outliner as unknown[], root, null);
        // Like Blockbench: nodes missing from the outliner are appended at the root.
        for (const n of [...groups, ...elements]) if (!parentOf.has(n.uuid)) {
          root.push(n);
          parentOf.set(n.uuid, null);
        }
      },
    },
    Texture: FakeTexture as unknown as BlockbenchGlobals['Texture'],
    Undo: {
      history: [] as UndoEntryLike[],
      index: 0,
      initEdit(aspects: UndoAspects) {
        undoLog.init.push(aspects);
        return {};
      },
      finishEdit(label: string, aspects?: UndoAspects) {
        undoLog.finish.push({ label, aspects });
        const entry = { action: label, time: 0, type: 'edit' };
        this.history.push(entry);
        this.index = this.history.length;
        return entry;
      },
      cancelEdit(revert?: boolean) {
        undoLog.cancelled.push(revert === true);
      },
      undo() {
        this.index--;
      },
      redo() {
        this.index++;
      },
    },
    Canvas: { updateAll: () => void calls.push('Canvas.updateAll') },
    Project: project,
    ModelProject: { all: [project] },
    Codecs: {},
    Formats: {},
    newProject: () => true,
    unselectAllElements: () => void calls.push('unselectAll'),
    updateSelection: () => void calls.push('updateSelection'),
    BarItems: {},
  };

  return {
    bb,
    root,
    calls,
    undo: undoLog,
    tree() {
      const out: string[] = [];
      const walk = (list: LiveNode[], prefix: string) => {
        for (const n of list) {
          out.push(prefix + n.name);
          if (n.children) walk(n.children, prefix + n.name + '/');
        }
      };
      walk(root, '');
      return out;
    },
    node(uuid) {
      const n = uuids[uuid];
      if (!n) throw new Error(`no live node ${uuid}`);
      return n as FakeNodeT;
    },
  };
}

/** Loads `doc` into the fake project, the way Blockbench's bbmodel codec parses a model. */
export function loadDoc(world: FakeWorld, doc: ModelDoc): void {
  const { bb } = world;
  for (const t of doc.model.textures) new bb.Texture({ ...t }, t.uuid).add(false);
  for (const el of doc.model.elements) bb.OutlinerElement.fromSave(elementData(el as unknown as Data, doc), true);
  for (const g of doc.model.groups ?? []) new bb.Group({ ...g } as unknown as Data, g.uuid).init();
  bb.Outliner.loadJSON(doc.model.outliner);
  world.calls.length = 0;
}
