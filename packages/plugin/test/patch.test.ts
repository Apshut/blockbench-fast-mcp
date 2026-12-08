/**
 * Diff-to-live patcher against fake Blockbench Group/Cube/Texture objects. The diff is written by
 * hand (core diffDocs is built in parallel), with before/after documents from the frozen ModelDoc.
 */
import { describe, expect, it } from 'vitest';
import { BbmcpError, ModelDoc, newTextureRecord, type DocDiff } from '@bbmcp/core';
import { applyDiffToLive, elementData, isEmptyDiff } from '../src/desktop/patch.js';
import { createFakeBlockbench, loadDoc } from './fake-blockbench.js';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const G1 = U(1), C1 = U(2), C2 = U(3), C3 = U(4), G2 = U(5), C4 = U(6), T1 = U(7), T2 = U(8);
const PNG_URL = 'data:image/png;base64,iVBORw0KGgo=';

function beforeDoc(): ModelDoc {
  const doc = ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: 'free', box_uv: false },
    name: 'test',
    resolution: { width: 16, height: 16 },
    elements: [],
    groups: [],
    outliner: [],
    textures: [],
  });
  doc.addTexture(newTextureRecord('stone', { width: 16, height: 16, uuid: T1, source: PNG_URL }));
  doc.addGroup({ name: 'body', origin: [0, 0, 0] }, { uuid: G1 });
  const allStone = Object.fromEntries(['north', 'east', 'south', 'west', 'up', 'down'].map((f) => [f, { uv: [0, 0, 4, 4], texture: 0 }]));
  doc.addCube({ name: 'a', from: [0, 0, 0], to: [4, 4, 4], rotation: [0, 0, 22.5], faces: allStone }, { parent: G1, uuid: C1 });
  doc.addCube({ name: 'b', from: [4, 0, 0], to: [8, 4, 4] }, { parent: G1, uuid: C2 });
  doc.addCube({ name: 'c', from: [0, 8, 0], to: [2, 10, 2] }, { uuid: C3 });
  return doc;
}

/** The target state and the diff that leads to it. */
function scenario() {
  const before = beforeDoc();
  const after = before.clone();
  after.addTexture(newTextureRecord('wood', { width: 16, height: 16, uuid: T2, source: PNG_URL + 'AA' }));
  const a = after.node(C1)!.data as unknown as Record<string, unknown>;
  const faces = structuredClone(a.faces) as Record<string, { uv: number[]; texture?: number }>;
  faces.north!.texture = 1;
  after.updateNode(C1, { from: [1, 0, 0], rotation: undefined, faces });
  after.removeNode(C2);
  after.addGroup({ name: 'head', origin: [0, 4, 0] }, { parent: G1, index: 0, uuid: G2 });
  after.addCube({ name: 'eye', from: [1, 5, -1], to: [2, 6, 0] }, { parent: G2, uuid: C4 });
  after.reparent(C3, G1);
  after.updateNode(G1, { name: 'torso' });
  (after.model as { resolution: { width: number; height: number } }).resolution = { width: 32, height: 32 };
  after.touch(true);

  const diff: DocDiff = {
    added: [
      { uuid: G2, kind: 'group', parent: G1, index: 0, data: after.node(G2)!.data },
      { uuid: C4, kind: 'element', parent: G2, index: 0, data: after.node(C4)!.data },
    ] as DocDiff['added'],
    removed: [C2],
    updated: [
      { uuid: C1, changes: { from: [1, 0, 0], rotation: undefined, faces } },
      { uuid: G1, changes: { name: 'torso' } },
    ],
    moved: [{ uuid: C3, parent: G1, index: 2 }],
    textures: { added: [{ index: 1, data: after.model.textures[1]! }], removed: [], updated: [] },
    project: { resolution: { width: 32, height: 32 } },
  };
  return { before, after, diff };
}

describe('applyDiffToLive', () => {
  it('patches added, removed, updated, moved nodes, textures and project keys in one undo edit', () => {
    const world = createFakeBlockbench();
    const { before, after, diff } = scenario();
    loadDoc(world, before);
    expect(world.tree()).toEqual(['body', 'body/a', 'body/b', 'c']);

    const res = applyDiffToLive(world.bb, { before, after, diff, label: 'MCP: model_edit (7 ops)' });

    expect(res.warnings).toEqual([]);
    expect(world.tree()).toEqual(['torso', 'torso/head', 'torso/head/eye', 'torso/a', 'torso/c']);
    const a = world.node(C1);
    expect(a.from).toEqual([1, 0, 0]);
    expect(a.rotation).toEqual([0, 0, 0]); // omitted key reset to its default
    const aFaces = a.faces as unknown as Record<string, { texture: unknown; uv: number[] }>;
    expect(aFaces.north!.texture).toBe(T2); // index 1 → wood uuid
    expect(aFaces.east!.texture).toBe(T1);
    expect(world.node(C4).faces).toBeDefined();
    expect(world.bb.OutlinerNode.uuids[C2]).toBeUndefined();
    expect(world.bb.Texture.all.map((t) => t.name)).toEqual(['stone.png', 'wood.png']);
    expect((world.bb.Texture.all[1] as unknown as { source: string }).source).toBe(PNG_URL + 'AA');
    expect(world.bb.Project!.texture_width).toBe(32);

    // Exactly one undo step with the right aspects before and after.
    expect(world.undo.init).toHaveLength(1);
    expect(world.undo.finish).toHaveLength(1);
    const init = world.undo.init[0]!;
    expect(init.elements!.map((e) => e.uuid).sort()).toEqual([C1, C2].sort());
    expect(init.groups!.map((g) => g.uuid)).toEqual([G1]);
    expect(init).toMatchObject({ outliner: true, texture_order: true, bitmap: true, uv_mode: true });
    const fin = world.undo.finish[0]!;
    expect(fin.label).toBe('MCP: model_edit (7 ops)');
    expect(fin.aspects!.elements!.map((e) => e.uuid).sort()).toEqual([C1, C4].sort());
    expect(fin.aspects!.groups!.map((g) => g.uuid).sort()).toEqual([G1, G2].sort());
    expect(res.entry?.action).toBe('MCP: model_edit (7 ops)');
    expect(world.calls).toContain('Canvas.updateAll');
    expect(world.undo.cancelled).toEqual([]);
  });

  it('removes a group subtree without removing children that moved out of it', () => {
    const world = createFakeBlockbench();
    const before = beforeDoc();
    const after = before.clone();
    after.reparent(C1, null);
    after.removeNode(G1);
    loadDoc(world, before);
    const diff: DocDiff = {
      added: [],
      removed: [G1],
      updated: [],
      moved: [{ uuid: C1, parent: null, index: 1 }],
      textures: { added: [], removed: [], updated: [] },
      project: {},
    };
    applyDiffToLive(world.bb, { before, after, diff, label: 'x' });
    expect(world.tree()).toEqual(['c', 'a']);
    expect(world.bb.OutlinerNode.uuids[C2]).toBeUndefined(); // descendant of the removed group
    expect(world.bb.OutlinerNode.uuids[G1]).toBeUndefined();
    expect(world.undo.init[0]!.elements!.map((e) => e.uuid)).toEqual([C2]);
  });

  it('cancels the undo edit and reports IO_ERROR when Blockbench throws', () => {
    const world = createFakeBlockbench();
    const { before, after, diff } = scenario();
    loadDoc(world, before);
    world.bb.OutlinerElement.fromSave = () => {
      throw new Error('boom');
    };
    let err: unknown;
    try {
      applyDiffToLive(world.bb, { before, after, diff, label: 'x' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BbmcpError);
    expect((err as BbmcpError).code).toBe('IO_ERROR');
    expect((err as BbmcpError).message).toContain('boom');
    expect(world.undo.cancelled).toEqual([true]);
    expect(world.undo.finish).toHaveLength(0);
  });

  it('removes the nodes and textures created before Blockbench threw, before cancelling', () => {
    // The cancel only restores what initEdit saved; nodes and textures new in the batch are in no
    // save, so they would stay and a retry would duplicate them.
    const world = createFakeBlockbench();
    const { before, after, diff } = scenario();
    loadDoc(world, before);
    const atCancel: Array<{ tree: string[]; textures: string[]; groups: number }> = [];
    const cancel = world.bb.Undo.cancelEdit.bind(world.bb.Undo);
    world.bb.Undo.cancelEdit = (revert?: boolean) => {
      atCancel.push({ tree: world.tree(), textures: world.bb.Texture.all.map((t) => t.uuid), groups: world.bb.Group.all.length });
      cancel(revert);
    };
    // Throws once the texture, the new group "head" and its child "eye" exist (the second added node).
    const fromSave = world.bb.OutlinerElement.fromSave.bind(world.bb.OutlinerElement);
    world.bb.OutlinerElement.fromSave = (data: Record<string, unknown>, keep: boolean) => {
      fromSave(data, keep);
      throw new Error('boom');
    };
    expect(() => applyDiffToLive(world.bb, { before, after, diff, label: 'x' })).toThrow(BbmcpError);
    expect(atCancel).toEqual([{ tree: ['body', 'body/a', 'body/b', 'c'], textures: [T1], groups: 1 }]);
    expect(world.bb.OutlinerNode.uuids[G2]).toBeUndefined();
    expect(world.bb.OutlinerNode.uuids[C4]).toBeUndefined();
  });

  it('keeps existing nodes that a failed patch had moved into a new group', () => {
    const world = createFakeBlockbench();
    const before = beforeDoc();
    const after = before.clone();
    after.addGroup({ name: 'head', origin: [0, 4, 0] }, { uuid: G2 });
    after.reparent(C3, G2);
    after.addCube({ name: 'eye', from: [1, 5, -1], to: [2, 6, 0] }, { parent: G2, uuid: C4 });
    loadDoc(world, before);
    const diff: DocDiff = {
      added: [
        { uuid: G2, kind: 'group', parent: null, index: 1, data: after.node(G2)!.data },
        { uuid: C4, kind: 'element', parent: G2, index: 1, data: after.node(C4)!.data },
      ] as DocDiff['added'],
      removed: [],
      updated: [],
      moved: [{ uuid: C3, parent: G2, index: 0 }],
      textures: { added: [], removed: [], updated: [] },
      project: {},
    };
    // Fails after the outliner pass: "c" is now a child of the new group.
    world.bb.Canvas.updateAll = () => {
      throw new Error('boom');
    };
    expect(() => applyDiffToLive(world.bb, { before, after, diff, label: 'x' })).toThrow(BbmcpError);
    expect(world.bb.OutlinerNode.uuids[G2]).toBeUndefined();
    expect(world.bb.OutlinerNode.uuids[C4]).toBeUndefined();
    // Not removed with the new group (Blockbench's cancel puts it back in place; this fake's cancel
    // only records the call).
    expect(world.bb.OutlinerNode.uuids[C3]).toBeDefined();
    expect(world.bb.Outliner.elements.map((e) => e.name).sort()).toEqual(['a', 'b', 'c']);
    expect(world.undo.cancelled).toEqual([true]);
  });

  it('reports project keys it cannot apply', () => {
    const world = createFakeBlockbench();
    const before = beforeDoc();
    loadDoc(world, before);
    const diff: DocDiff = {
      added: [], removed: [], updated: [], moved: [],
      textures: { added: [], removed: [], updated: [] },
      project: { variable_placeholders: 'x' },
    };
    const res = applyDiffToLive(world.bb, { before, after: before, diff, label: 'x' });
    expect(res.warnings).toEqual(['Project field "variable_placeholders" changed but was not applied in Blockbench.']);
  });
});

describe('helpers', () => {
  it('maps face texture indices to live texture uuids', () => {
    const doc = beforeDoc();
    const data = elementData({ faces: { north: { uv: [0, 0, 1, 1], texture: 0 }, up: { uv: [0, 0, 1, 1], texture: null }, down: { uv: [0, 0, 1, 1] } } }, doc);
    expect(data.faces).toEqual({
      north: { uv: [0, 0, 1, 1], texture: T1 },
      up: { uv: [0, 0, 1, 1], texture: null },
      down: { uv: [0, 0, 1, 1], texture: false },
    });
  });

  it('detects empty diffs', () => {
    const empty: DocDiff = { added: [], removed: [], updated: [], moved: [], textures: { added: [], removed: [], updated: [] }, project: {} };
    expect(isEmptyDiff(empty)).toBe(true);
    expect(isEmptyDiff({ ...empty, removed: ['x'] })).toBe(false);
  });
});

describe('outliner folding', () => {
  it('keeps the live isOpen state of each group when the outliner is reloaded', async () => {
    const { withLiveFolding } = await import('../src/desktop/patch.js');
    const uuids = { a: { uuid: 'a', isOpen: true }, b: { uuid: 'b', isOpen: false } } as never;
    const out = withLiveFolding([{ uuid: 'a', isOpen: false, children: ['x', { uuid: 'b', isOpen: false, children: [] }, { uuid: 'new', isOpen: false, children: [] }] }, 'y'], uuids);
    expect(out).toEqual([{ uuid: 'a', isOpen: true, children: ['x', { uuid: 'b', isOpen: false, children: [] }, { uuid: 'new', isOpen: false, children: [] }] }, 'y']);
  });
});

describe('texture_edit delete / set on the live project (agent-UX F3)', () => {
  it('removes the texture, remaps faces and applies property changes in one undo step', async () => {
    const { applyTextureOps, diffDocs } = await import('@bbmcp/core');
    const world = createFakeBlockbench();
    const before = beforeDoc();
    before.addTexture(newTextureRecord('wood', { width: 16, height: 16, uuid: T2, source: PNG_URL }));
    loadDoc(world, before);
    const after = applyTextureOps(before, [
      { op: 'delete', texture: 'stone' },
      { op: 'set', texture: 'wood', particle: true, folder: 'block' },
    ] as never, {}).doc;
    applyDiffToLive(world.bb, { before, after, diff: diffDocs(before, after), label: 'MCP: texture_edit (2 ops)' });
    expect(world.bb.Texture.all.map((t) => t.name)).toEqual(['wood.png']);
    const live = world.bb.Texture.all[0] as unknown as { particle?: boolean; folder?: string };
    expect([live.particle, live.folder]).toEqual([true, 'block']);
    expect(world.undo.finish).toHaveLength(1);
  });
});
