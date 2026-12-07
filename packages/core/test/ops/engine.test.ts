import { describe, expect, it } from 'vitest';
import type { BbElement, BbGroup, BbModel, BbOutlinerEntry } from '../../src/bbmodel/types.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { applyOps, buildEditOutput, diffDocs, type DocDiff } from '../../src/ops/index.js';
import type { ModelOpT } from '../../src/contract/model-ops.js';
import { ModelEditOutput } from '../../src/contract/tools.js';
import { BbmcpError } from '../../src/contract/errors.js';
import { catchError, fixture } from '../helpers.js';
import { emptyDoc, run, templateDoc } from './helpers.js';

const lantern = () => ModelDoc.parse(fixture('java_block_lantern.bbmodel'));

describe('atomicity', () => {
  it('a failing op leaves the input document untouched (content and revision)', () => {
    const doc = lantern();
    const before = doc.serialize();
    const rev = doc.revision();
    const e = catchError(() =>
      run(doc, [
        { op: 'add_cube', name: 'x', from: [0, 0, 0], size: [1, 1, 1] },
        { op: 'update', target: 'lantern/body', move: [0, 3, 0] },
        { op: 'delete', target: 'lantern/chain' },
        { op: 'auto_uv', target: 'all' },
        { op: 'rename', target: 'nope', name: 'y' },
      ]),
    );
    expect(e.opIndex).toBe(4);
    expect(doc.serialize()).toBe(before);
    expect(doc.revision()).toBe(rev);
    expect(doc.counts().cubes).toBe(4);
  });

  it('success returns a new document; the input is never mutated', () => {
    const doc = lantern();
    const before = doc.serialize();
    const r = run(doc, [{ op: 'update', target: 'lantern/body', move: [0, 1, 0] }]);
    expect(doc.serialize()).toBe(before);
    expect(r.doc).not.toBe(doc);
    expect(r.previousRevision).toBe(doc.revision());
    expect(r.revision).toBe(r.doc.revision());
    expect(r.revision).not.toBe(r.previousRevision);
  });

  it('if_revision mismatch fails before anything is applied, naming the current revision', () => {
    const doc = lantern();
    const e = catchError(() => run(doc, [{ op: 'rename', target: 'nope', name: 'x' }], { ifRevision: '000000000000' }));
    expect(e.code).toBe('REVISION_MISMATCH');
    expect(e.opIndex).toBeUndefined();
    expect(e.hint).toBe(`Re-read only what you need, then resend with if_revision "${doc.revision()}".`);
    expect(run(doc, [{ op: 'rename', target: 'lantern/lid', name: 'cap' }], { ifRevision: doc.revision() }).applied).toBe(1);
  });

  it('unexpected exceptions become INTERNAL with the op index', () => {
    const doc = emptyDoc();
    const ops = [{ op: 'add_group', name: 'g' }, { op: 'add_group', name: 'h', get origin() { throw new Error('boom'); } }];
    const e = catchError(() => run(doc, ops));
    expect(e).toBeInstanceOf(BbmcpError);
    expect(e.code).toBe('INTERNAL');
    expect(e.opIndex).toBe(1);
  });
});

describe('symbolic refs', () => {
  it('labels resolve in later ops and map to ids in the output', () => {
    const r = run(templateDoc('bedrock_entity'), [
      { op: 'add_group', as: 'body', name: 'body', parent: 'root', origin: [0, 12, 0] },
      { op: 'add_cube', as: 'torso', name: 'torso', parent: '$body', from: [-4, 12, -2], size: [8, 12, 4] },
      { op: 'duplicate', as: 'copy', target: '$torso', count: 2, offset: [0, 0, 10] },
      { op: 'update', target: ['$copy_2', '$torso'], move: [0, 1, 0] },
    ]);
    expect(Object.keys(r.labels).sort()).toEqual(['body', 'copy', 'copy_1', 'copy_2', 'torso']);
    const out = buildEditOutput(r, { dryRun: false });
    expect(out.created.$torso).toBe(r.doc.shortId(r.labels.torso!));
    expect(out.created_ids).toHaveLength(4);
    expect(r.created.every((u) => r.doc.has(u))).toBe(true);
  });

  it('a label from a later op is not visible earlier', () => {
    const e = catchError(() => run(emptyDoc(), [{ op: 'add_cube', parent: '$g', from: [0, 0, 0], size: [1, 1, 1] }, { op: 'add_group', as: 'g', name: 'g' }]));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.opIndex).toBe(0);
    expect(e.hint).toMatch(/EARLIER op/);
  });
});

describe('edit output', () => {
  it('is compact, schema-valid, and reports bounds, counts and removed paths', () => {
    const doc = lantern();
    const r = run(doc, [
      { op: 'add_cube', as: 'knob', name: 'knob', parent: 'lantern', from: [7, 16, 7], size: [2, 2, 2] },
      { op: 'delete', target: 'lantern/chain' },
    ]);
    const out = buildEditOutput(r, { dryRun: false });
    expect(ModelEditOutput.omit({ file: true, project: true }).safeParse(out).success).toBe(true);
    expect(out).toMatchObject({ applied: 2, dry_run: false, previous_revision: doc.revision(), revision: r.revision, removed: ['lantern/chain'] });
    expect(out.bounds!.size).toEqual([out.bounds!.max[0] - out.bounds!.min[0], out.bounds!.max[1] - out.bounds!.min[1], out.bounds!.max[2] - out.bounds!.min[2]]);
    expect(out.changes).toHaveLength(2);
    expect(JSON.stringify(out).length).toBeLessThan(1500);
    expect(JSON.stringify(out)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it('dry run reports the unchanged revision', () => {
    const doc = lantern();
    const r = run(doc, [{ op: 'rename', target: 'lantern/lid', name: 'cap' }]);
    const out = buildEditOutput(r, { dryRun: true });
    expect(out.dry_run).toBe(true);
    expect(out.revision).toBe(doc.revision());
    expect(out.previous_revision).toBe(doc.revision());
    expect(out.removed).toBeUndefined();
  });
});

describe('validate integration', () => {
  const ops: ModelOpT[] = [{ op: 'add_cube', from: [0, 0, 0], size: [0, 1, 1] } as ModelOpT];

  it('passes touched uuids to the lint function and returns its issues', () => {
    let seen: readonly string[] = [];
    const r = applyOps(emptyDoc(), ops, {
      lint: (_d, uuids) => {
        seen = uuids;
        return [{ rule: 'lint.zero_size', severity: 'warning', message: 'zero size' }];
      },
    });
    expect(seen).toEqual(r.touched);
    expect(r.lints).toBe('ran');
    expect(r.warnings).toHaveLength(1);
  });

  it('skips lints when lintNodes is not implemented, and never fails the batch on lint errors', () => {
    const unavailable = applyOps(emptyDoc(), ops, { lint: () => { throw new BbmcpError('NOT_IMPLEMENTED', 'later'); } });
    expect(unavailable.lints).toBe('unavailable');
    expect(unavailable.warnings).toEqual([]);
    const broken = applyOps(emptyDoc(), ops, { lint: () => { throw new Error('bug'); } });
    expect(broken.lints).toBe('failed');
    expect(broken.warnings[0]).toMatchObject({ rule: 'lint.unavailable', severity: 'info' });
    expect(applyOps(emptyDoc(), ops, { validate: false }).lints).toBe('disabled');
  });

  it('uses validate/lintNodes by default (ran, or unavailable while it is a stub)', () => {
    expect(['ran', 'unavailable']).toContain(applyOps(emptyDoc(), ops).lints);
  });
});

// ------------------------------------------------------------------ diffDocs

interface LiveNode {
  data: BbGroup | BbElement;
  group: boolean;
  children: string[];
}

/** Replays a DocDiff the way the desktop adapter would on live objects, then exports a model. */
function replay(before: ModelDoc, diff: DocDiff): BbModel {
  const m = before.toJSON();
  const nodes = new Map<string, LiveNode>();
  const parentOf = new Map<string, string | null>();
  const roots: string[] = [];
  const read = (list: BbOutlinerEntry[], p: string | null, into: string[]) => {
    for (const e of list) {
      const u = typeof e === 'string' ? e : e.uuid;
      const g = m.groups.find((x) => x.uuid === u);
      const node: LiveNode = { data: g ?? m.elements.find((x) => x.uuid === u)!, group: !!g, children: [] };
      nodes.set(u, node);
      parentOf.set(u, p);
      into.push(u);
      if (typeof e !== 'string') read(e.children, u, node.children);
    }
  };
  read(m.outliner, null, roots);
  const list = (p: string | null) => (p === null ? roots : nodes.get(p)!.children);
  const detach = (u: string) => {
    const l = list(parentOf.get(u) ?? null);
    l.splice(l.indexOf(u), 1);
  };
  const drop = (u: string) => {
    for (const c of nodes.get(u)!.children) drop(c);
    nodes.delete(u);
  };
  for (const u of diff.removed) {
    detach(u);
    drop(u);
  }
  for (const a of diff.added) {
    nodes.set(a.uuid, { data: JSON.parse(JSON.stringify(a.data)), group: a.kind === 'group', children: [] });
    parentOf.set(a.uuid, a.parent);
    list(a.parent).splice(a.index, 0, a.uuid);
  }
  for (const mv of diff.moved) {
    detach(mv.uuid);
    parentOf.set(mv.uuid, mv.parent);
    list(mv.parent).splice(mv.index, 0, mv.uuid);
  }
  for (const up of diff.updated) {
    const d = nodes.get(up.uuid)!.data as Record<string, unknown>;
    for (const [k, v] of Object.entries(up.changes)) {
      if (v === undefined) delete d[k];
      else d[k] = v;
    }
  }
  for (const t of diff.textures.added) m.textures.splice(t.index, 0, t.data);
  for (const t of m.textures) {
    const up = diff.textures.updated.find((x) => x.uuid === t.uuid);
    if (up) Object.assign(t, up.changes);
  }
  Object.assign(m, diff.project);
  const outliner = (ids: string[]): BbOutlinerEntry[] =>
    ids.map((u) => (nodes.get(u)!.group ? { uuid: u, isOpen: true, children: outliner(nodes.get(u)!.children) } : u));
  m.outliner = outliner(roots);
  m.groups = [...nodes.values()].filter((n) => n.group).map((n) => n.data as BbGroup);
  m.elements = [...nodes.values()].filter((n) => !n.group).map((n) => n.data as BbElement);
  return m;
}

/** Comparable view: tree of (uuid, data) in outliner order + textures + project keys. */
function canonical(doc: ModelDoc) {
  return {
    tree: doc.nodes().map((n) => [n.uuid, n.parent, n.depth, JSON.stringify(n.data)]),
    textures: JSON.stringify(doc.model.textures),
    resolution: doc.model.resolution,
    name: doc.model.name,
  };
}

describe('diffDocs', () => {
  it('is empty for identical documents', () => {
    const doc = lantern();
    const d = diffDocs(doc, doc.clone());
    expect(d).toEqual({ added: [], removed: [], updated: [], moved: [], textures: { added: [], removed: [], updated: [] }, project: {} });
  });

  it('describes adds, removes, updates and texture growth; replaying it yields the after document', () => {
    const before = templateDoc('java_block');
    const after = run(before, [
      { op: 'add_tree', nodes: [{ group: 'g', children: [{ cube: 'c', from: [0, 0, 0], size: [8, 8, 8], texture: 'test' }] }] },
      { op: 'update', target: 'block', set: { name: 'base' }, move: [0, 1, 0] },
    ]).doc;
    const d = diffDocs(before, after);
    expect(d.added.map((a) => a.kind)).toEqual(['group', 'element']);
    expect(d.moved).toEqual([]);
    expect(d.updated).toHaveLength(1);
    expect(Object.keys(d.updated[0]!.changes).sort()).toEqual(['from', 'name', 'origin', 'to']);
    expect(d.textures.updated).toHaveLength(1);
    expect(d.project.resolution).toEqual({ width: 32, height: 32 });
    expect(canonical(ModelDoc.fromModel(replay(before, d)))).toEqual(canonical(after));
  });

  it('handles reorders, moves into new groups and survivors of deleted groups', () => {
    const before = run(emptyDoc(), [
      {
        op: 'add_tree',
        nodes: [
          { group: 'a', children: [{ cube: 'a1', from: [0, 0, 0], size: [1, 1, 1] }, { cube: 'a2', from: [0, 0, 0], size: [1, 1, 1] }] },
          { group: 'b', children: [{ cube: 'b1', from: [0, 0, 0], size: [1, 1, 1] }, { group: 'b2', children: [{ cube: 'b21', from: [0, 0, 0], size: [1, 1, 1] }] }] },
          { cube: 'loose', from: [0, 0, 0], size: [1, 1, 1] },
        ],
      },
    ]).doc;
    const after = run(before, [
      { op: 'add_group', as: 'n', name: 'n', index: 0 },
      { op: 'reparent', target: 'b2', parent: '$n' },
      { op: 'reparent', target: 'a2', parent: 'a', index: 0 },
      { op: 'reparent', target: 'loose', parent: 'b', index: 0 },
      { op: 'delete', target: 'b' },
      { op: 'add_cube', name: 'tail', parent: 'a', from: [0, 0, 0], size: [1, 1, 1] },
    ]).doc;
    const d = diffDocs(before, after);
    // 'loose' was moved into b before b was deleted: in `before` it is its own removed root.
    expect(d.removed).toEqual([before.resolve('b'), before.resolve('loose')]);
    expect(canonical(ModelDoc.fromModel(replay(before, d)))).toEqual(canonical(after));

    const after2 = run(before, [
      { op: 'reparent', target: 'b1', parent: null, index: 0 },
      { op: 'delete', target: 'b' },
      { op: 'duplicate', target: 'a', count: 2 },
    ]).doc;
    expect(canonical(ModelDoc.fromModel(replay(before, diffDocs(before, after2))))).toEqual(canonical(after2));
  });
});

describe('one-call builds', () => {
  it('builds a symmetric box-UV quadruped in one batch, and the result round-trips through .bbmodel', () => {
    const doc = templateDoc('bedrock_entity');
    const leg = (name: string, z: number) => ({
      group: name,
      as: name,
      origin: [3, 12, z],
      children: [{ cube: `${name}_cube`, from: [1, 0, z - 2], size: [4, 12, 4], texture: 'test' }],
    });
    const r = run(doc, [
      {
        op: 'add_tree',
        parent: 'root',
        mirror: 'x',
        nodes: [
          {
            group: 'body',
            as: 'body',
            origin: [0, 12, 0],
            children: [{ cube: 'torso', from: [-5, 12, -8], size: [10, 10, 16], texture: 'test' }, leg('front_leg', -6), leg('back_leg', 6)],
          },
          { group: 'head', origin: [0, 18, -8], children: [{ cube: 'skull', from: [-4, 16, -16], size: [8, 8, 8], texture: 'test' }] },
        ],
      },
      { op: 'update', target: ['$front_leg_l', '$back_leg_r'], rotate_by: [10, 0, 0] },
    ]);
    const out = buildEditOutput(r, { dryRun: false });
    expect(Object.keys(out.created).sort()).toEqual(['$back_leg', '$back_leg_l', '$back_leg_r', '$body', '$front_leg', '$front_leg_l', '$front_leg_r']);
    expect(r.doc.counts()).toMatchObject({ groups: 7, cubes: 6 });
    const again = ModelDoc.parse(r.doc.serialize());
    expect(again.revision()).toBe(r.doc.revision());
    expect(again.parseWarnings).toEqual([]);
  });
});

describe('group rotation in formats without a bone rig (fidelity F2)', () => {
  it('java_block refuses to create or change a group rotation', () => {
    const doc = emptyDoc('java_block');
    expect(catchError(() => run(doc, [{ op: 'add_group', name: 'g', origin: [8, 0, 8], rotation: [0, 45, 0] }])).code).toBe('INVALID_OP');
    const withGroup = run(doc, [{ op: 'add_group', name: 'g', origin: [8, 0, 8] }]).doc;
    const e = catchError(() => run(withGroup, [{ op: 'update', target: 'g', rotate_by: [0, 0, 22.5] }]));
    expect(e.code).toBe('INVALID_OP');
    expect(e.hint).toMatch(/Rotate the cubes/);
    // Cube rotation stays fine, and so does an unchanged group.
    run(withGroup, [{ op: 'add_cube', name: 'c', parent: 'g', from: [0, 0, 0], to: [4, 4, 4], rotation: [0, 22.5, 0] }]);
  });
  it('bone-rig formats keep group rotation', () => {
    const r = run(emptyDoc('free'), [{ op: 'add_group', name: 'g', origin: [8, 0, 8], rotation: [0, 45, 0] }]);
    expect((r.doc.getNode(r.doc.resolve('g')).data as BbGroup).rotation).toEqual([0, 45, 0]);
  });
});
