import { describe, expect, it } from 'vitest';
import {
  ModelDoc,
  computeShortIds,
  createFromTemplate,
  escapeSeg,
  splitPath,
  type BbCube,
  type Vec3,
} from '../src/index.js';
import { catchError, fixture } from './helpers.js';

const lantern = () => ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
const empty = (format = 'free'): ModelDoc =>
  ModelDoc.fromModel({ meta: { format_version: '5.0', model_format: format, box_uv: false } });
const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 6));

describe('ModelDoc: tree and ids', () => {
  it('indexes the fixture tree in outliner order', () => {
    const d = lantern();
    expect(d.format).toBe('java_block');
    expect(d.counts()).toEqual({ groups: 2, cubes: 4, meshes: 0, other: 0, textures: 2 });
    expect(d.nodes().map((n) => n.path)).toEqual([
      'lantern',
      'lantern/body',
      'lantern/lid',
      'lantern/chain',
      'lantern/chain/chain_a',
      'lantern/chain/chain_b',
    ]);
    const chain = d.getNode(d.resolve('lantern/chain'));
    expect(chain.kind).toBe('group');
    expect(chain.depth).toBe(1);
    expect(chain.children.map((u) => d.getNode(u).name)).toEqual(['chain_a', 'chain_b']);
    expect(d.getNode(chain.children[0]!).parent).toBe(chain.uuid);
    expect(d.ancestors(chain.children[0]!).map((u) => d.getNode(u).name)).toEqual(['chain', 'lantern']);
    expect(d.descendants(d.resolve('lantern')).length).toBe(5);
  });

  it('short ids are the first 8 hex chars and lengthen on collision', () => {
    const d = lantern();
    for (const n of d.nodes()) {
      expect(n.id).toBe(n.uuid.replace(/-/g, '').slice(0, 8));
      expect(d.resolve(n.id)).toBe(n.uuid);
      expect(d.resolve('#' + n.id)).toBe(n.uuid);
      expect(d.resolve(n.uuid)).toBe(n.uuid);
    }
    for (const t of d.textures()) expect(t.id).toBe(t.uuid.replace(/-/g, '').slice(0, 8));

    const { idOf } = computeShortIds([
      'abcdef12-3456-4000-8000-000000000001',
      'abcdef12-3457-4000-8000-000000000002',
      '01234567-0000-4000-8000-000000000003',
    ]);
    expect(idOf.get('abcdef12-3456-4000-8000-000000000001')).toBe('abcdef123456');
    expect(idOf.get('abcdef12-3457-4000-8000-000000000002')).toBe('abcdef123457');
    expect(idOf.get('01234567-0000-4000-8000-000000000003')).toBe('01234567');

    // In a document: adding a colliding uuid lengthens both ids, and both stay resolvable.
    const doc = empty();
    const a = doc.addGroup({ name: 'a' }, { uuid: 'abcdef12-1111-4000-8000-000000000001' });
    expect(doc.shortId(a)).toBe('abcdef12');
    const b = doc.addGroup({ name: 'b' }, { uuid: 'abcdef12-2222-4000-8000-000000000002' });
    expect(doc.shortId(a)).toBe('abcdef121');
    expect(doc.shortId(b)).toBe('abcdef122');
    expect(doc.resolve('abcdef121')).toBe(a);
    expect(doc.resolve('abcdef122')).toBe(b);
  });
});

describe('ModelDoc: addressing', () => {
  it('resolves paths, unique names, ids and labels', () => {
    const d = lantern();
    const a = d.resolve('lantern/chain/chain_a');
    expect(d.getNode(a).name).toBe('chain_a');
    expect(d.resolve('chain_a')).toBe(a); // unique name anywhere
    expect(d.resolve('/lantern')).toBe(d.resolve('lantern'));
    expect(d.resolve('  lantern/chain/chain_a  ')).toBe(a);
    expect(d.resolve('$x', { x: a })).toBe(a);
  });

  it('reports NOT_FOUND with nearest candidates', () => {
    const d = lantern();
    const e = catchError(() => d.resolve('lantern/bdy'));
    expect(e.code).toBe('NOT_FOUND');
    expect(e.candidates).toContain('lantern/body');
    const e2 = catchError(() => d.resolve('chian_a'));
    expect(e2.code).toBe('NOT_FOUND');
    expect(e2.candidates).toContain('lantern/chain/chain_a');
    const e3 = catchError(() => d.resolve('$legg', { leg: 'x' }));
    expect(e3.code).toBe('NOT_FOUND');
    expect(e3.candidates).toEqual(['$leg']);
    expect(catchError(() => d.resolve('lantern/body/x')).code).toBe('NOT_FOUND');
    expect(catchError(() => d.resolve('')).code).toBe('INVALID_ARGUMENT');
    expect(d.tryResolve('nope')).toBeUndefined();
  });

  it('offers the full paths of a path given below the top level, and close names anywhere', () => {
    // bedrock_entity puts every bone under "root": "body/head" is a miss at the top level (paths
    // stay anchored there), but the error lists "root/body/head" first.
    const d = createFromTemplate('bedrock_entity', { name: 'mob' });
    const root = d.resolve('root');
    const body = d.addGroup({ name: 'body' }, { parent: root });
    const head = d.addGroup({ name: 'head' }, { parent: body });
    d.addCube({ name: 'tail', from: [0, 0, 0], to: [1, 1, 1] }, { parent: body });
    const miss = catchError(() => d.resolve('body/head'));
    expect(miss.code).toBe('NOT_FOUND');
    expect(miss.candidates?.[0]).toBe('root/body/head');
    expect(miss.hint).toContain('"root/body/head"');
    expect(d.resolve(miss.candidates![0]!)).toBe(head);
    // A typo ranks the close name deeper in the model before the distant top-level sibling.
    for (const [typo, want] of [['tial', 'root/body/tail'], ['root/hed', 'root/body/head']] as const) {
      const e = catchError(() => d.resolve(typo));
      expect(e.candidates?.[0], typo).toBe(want);
    }
    expect(catchError(() => d.resolve('/head')).candidates?.[0]).toBe('root/body/head');
    // A typo in the last segment of a path given below the top level.
    expect(catchError(() => d.resolve('body/tial')).candidates?.[0]).toBe('root/body/tail');
    // Several full paths end with it: the hint names none of them in particular.
    d.addCube({ name: 'eye', from: [0, 0, 0], to: [1, 1, 1] }, { parent: head });
    d.addCube({ name: 'eye', from: [1, 0, 0], to: [2, 1, 1] }, { parent: head });
    const eyes = catchError(() => d.resolve('head/eye'));
    expect(eyes.candidates?.slice(0, 2)).toEqual(['root/body/head/eye[1]', 'root/body/head/eye[2]']);
    expect(eyes.hint).toContain('one of the full paths listed');
    expect(catchError(() => d.resolve('head/eye[2]')).hint).toContain('"root/body/head/eye[2]"');
  });

  it('disambiguates duplicate sibling names with 1-based [k]', () => {
    const d = lantern();
    const lan = d.resolve('lantern');
    const first = d.resolve('lantern/body');
    const second = d.addCube({ name: 'body', from: [0, 0, 0], to: [1, 1, 1] }, { parent: lan });
    expect(d.pathOf(first)).toBe('lantern/body[1]');
    expect(d.pathOf(second)).toBe('lantern/body[2]');
    const amb = catchError(() => d.resolve('lantern/body'));
    expect(amb.code).toBe('AMBIGUOUS');
    expect(amb.candidates).toEqual(['lantern/body[1]', 'lantern/body[2]']);
    expect(catchError(() => d.resolve('body')).code).toBe('AMBIGUOUS');
    expect(d.resolve('lantern/body[2]')).toBe(second);
    expect(d.resolve('lantern/body[1]')).toBe(first);
    expect(catchError(() => d.resolve('lantern/body[3]')).code).toBe('NOT_FOUND');
  });

  it('escapes "/" and "\\" in names', () => {
    const d = empty();
    const g = d.addGroup({ name: 'a/b' });
    const c = d.addCube({ name: 'x\\y', from: [0, 0, 0], to: [1, 1, 1] }, { parent: g });
    expect(d.pathOf(c)).toBe('a\\/b/x\\\\y');
    expect(d.resolve('a\\/b/x\\\\y')).toBe(c);
    expect(splitPath('a\\/b/x\\\\y')).toEqual(['a/b', 'x\\y']);
    expect(escapeSeg('a/b')).toBe('a\\/b');
  });

  it('every printed path resolves back to its node (brackets, edge whitespace, empty names)', () => {
    const d = empty();
    const root = d.addGroup({ name: 'root' });
    const cube = (name: string) => d.addCube({ name, from: [0, 0, 0], to: [1, 1, 1] }, { parent: root });
    const names = ['leg', 'leg', 'leg[1]', 'head', 'head ', ' ', '', '', ' x', 'a]', '[2]', 'leg\\'];
    const uuids = names.map(cube);
    for (const u of uuids) expect(d.resolve(d.pathOf(u))).toBe(u);
    // the first "leg" keeps its documented indexed path and is not captured by the literal "leg[1]"
    expect(d.pathOf(uuids[0]!)).toBe('root/leg[1]');
    expect(d.getNode(d.resolve('root/leg[1]')).name).toBe('leg');
    expect(d.resolve('root/leg\\[1\\]')).toBe(uuids[2]);
    // an empty or blank name never resolves to the parent
    expect(d.resolve(d.pathOf(uuids[6]!))).not.toBe(root);
    expect(splitPath('a/\\0/b')).toEqual(['a', '', 'b']);
    // existing forms keep working
    expect(d.resolve('root/head')).toBe(uuids[3]);
    expect(d.resolve('head\\ ')).toBe(uuids[4]);
  });

  it('printed paths of top-level nodes resolve back too (single segment, AMBIGUOUS candidates)', () => {
    const d = empty();
    const top = (name: string) => d.addCube({ name, from: [0, 0, 0], to: [1, 1, 1] });
    const [leg1, leg2, literal] = ['leg', 'leg', 'leg[1]'].map(top);
    const head = top('head');
    const g = d.addGroup({ name: 'g' });
    const nested = d.addCube({ name: 'head', from: [0, 0, 0], to: [1, 1, 1] }, { parent: g });
    const deepLiteral = d.addCube({ name: 'leg[2]', from: [0, 0, 0], to: [1, 1, 1] }, { parent: g });
    for (const u of [leg1!, leg2!, literal!, nested, deepLiteral]) expect(d.resolve(d.pathOf(u))).toBe(u);
    expect(d.pathOf(leg1!)).toBe('leg[1]');
    expect(d.resolve('leg[2]')).toBe(leg2);
    // an index past the duplicates is not a printed path: "leg[3]" is still a unique name anywhere
    const elsewhere = d.addCube({ name: 'leg[3]', from: [0, 0, 0], to: [1, 1, 1] }, { parent: g });
    expect(d.resolve('leg[3]')).toBe(elsewhere);
    // "head" is a name anywhere: ambiguous, and every candidate it lists resolves to its own node
    const err = catchError(() => d.resolve(d.pathOf(head!)));
    expect(err.code).toBe('AMBIGUOUS');
    expect(err.candidates).toEqual(['/head', 'g/head']);
    expect(err.candidates!.map((c) => d.resolve(c))).toEqual([head, nested]);
  });

  it('matchPath supports *, ** and plain names for indexed segments', () => {
    const d = lantern();
    const names = (glob: string) => d.matchPath(glob).map((u) => d.getNode(u).name);
    expect(names('lantern/**')).toEqual(['lantern', 'body', 'lid', 'chain', 'chain_a', 'chain_b']);
    expect(names('**/chain*')).toEqual(['chain', 'chain_a', 'chain_b']);
    expect(names('lantern/*')).toEqual(['body', 'lid', 'chain']);
    expect(names('lantern/chain/chain_?')).toEqual(['chain_a', 'chain_b']);
    d.addCube({ name: 'lid', from: [0, 0, 0], to: [1, 1, 1] }, { parent: d.resolve('lantern') });
    expect(names('lantern/lid')).toEqual(['lid', 'lid']);
  });
});

describe('ModelDoc: mutations keep indexes consistent', () => {
  it('addGroup / addCube / addMesh with parent and index', () => {
    const d = empty();
    const g = d.addGroup({ name: 'body', origin: [0, 8, 0] });
    const c1 = d.addCube({ name: 'torso', from: [-4, 0, -2], to: [4, 12, 2] }, { parent: g });
    const c0 = d.addCube({ name: 'neck', from: [-1, 12, -1], to: [1, 14, 1] }, { parent: g, index: 0 });
    const m = d.addMesh(
      { name: 'tri', vertices: { a: [0, 0, 0], b: [1, 0, 0], c: [0, 1, 0] }, faces: { f: { uv: {}, vertices: ['a', 'b', 'c'] } } },
      { parent: g },
    );
    expect(d.children(g)).toEqual([c0, c1, m]);
    expect(d.getNode(c1).data).toMatchObject({ origin: [0, 6, 0], box_uv: false, type: 'cube' });
    expect(Object.keys((d.getNode(c1).data as BbCube).faces)).toEqual(['north', 'east', 'south', 'west', 'up', 'down']);
    expect(d.getNode(m).kind).toBe('mesh');
    expect(d.model.elements.length).toBe(3);
    expect(d.model.groups.length).toBe(1);
    expect(d.resolve('body/neck')).toBe(c0);
    // round trip keeps everything
    const again = ModelDoc.parse(d.serialize());
    expect(again.nodes().map((n) => n.path)).toEqual(d.nodes().map((n) => n.path));
  });

  it('rejects invalid input', () => {
    const d = empty();
    const g = d.addGroup({ name: 'g' });
    const c = d.addCube({ from: [0, 0, 0], to: [1, 1, 1] }, { parent: g });
    expect(d.getNode(c).name).toBe('cube');
    expect(catchError(() => d.addGroup({ name: 'x' }, { uuid: g })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => d.addCube({ from: [0, 0, NaN], to: [1, 1, 1] })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => d.addCube({ from: [0, 0, 0], to: [1, 1, 1] }, { parent: c })).code).toBe('INVALID_ARGUMENT');
    expect(
      catchError(() => d.addMesh({ vertices: { a: [0, 0, 0] }, faces: { f: { uv: {}, vertices: ['a', 'b', 'c'] } } })).code,
    ).toBe('INVALID_ARGUMENT');
    expect(catchError(() => d.updateNode(c, { uuid: 'x' })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => d.updateNode(c, { from: [1, 2] })).code).toBe('INVALID_ARGUMENT');
    expect(catchError(() => d.getNode('nope')).code).toBe('NOT_FOUND');
  });

  it('removeNode removes the whole subtree from elements, groups and outliner', () => {
    const d = lantern();
    const removed = d.removeNode(d.resolve('lantern/chain'));
    expect(removed.length).toBe(3);
    expect(d.counts()).toMatchObject({ groups: 1, cubes: 2 });
    expect(d.nodes().map((n) => n.path)).toEqual(['lantern', 'lantern/body', 'lantern/lid']);
    expect(JSON.stringify(d.model.outliner)).not.toContain(removed[1]!);
    expect(d.model.elements.some((e) => removed.includes(e.uuid))).toBe(false);
    expect(catchError(() => d.resolve('chain_a')).code).toBe('NOT_FOUND');
  });

  it('reparent moves nodes, reorders, and refuses cycles', () => {
    const d = lantern();
    const lan = d.resolve('lantern');
    const chain = d.resolve('lantern/chain');
    const body = d.resolve('lantern/body');
    d.reparent(body, chain, 0);
    expect(d.pathOf(body)).toBe('lantern/chain/body');
    expect(d.children(chain)[0]).toBe(body);
    d.reparent(chain, null);
    expect(d.roots()).toEqual([lan, chain]);
    expect(d.getNode(chain).depth).toBe(0);
    expect(catchError(() => d.reparent(chain, d.resolve('lantern/lid'))).code).toBe('INVALID_ARGUMENT');
    d.reparent(lan, chain);
    expect(catchError(() => d.reparent(chain, lan)).code).toBe('CYCLE');
    expect(catchError(() => d.reparent(chain, chain)).code).toBe('CYCLE');
    const again = ModelDoc.parse(d.serialize());
    expect(again.nodes().map((n) => n.path)).toEqual(d.nodes().map((n) => n.path));
  });

  it('updateNode merges, deletes undefined keys and re-indexes names', () => {
    const d = lantern();
    const lid = d.resolve('lantern/lid');
    d.updateNode(lid, { name: 'cap', inflate: 0.5, color: undefined });
    expect(d.pathOf(lid)).toBe('lantern/cap');
    expect(d.resolve('cap')).toBe(lid);
    expect(d.getNode(lid).data).toMatchObject({ inflate: 0.5 });
    expect('color' in d.getNode(lid).data).toBe(false);
    expect(d.model.elements.find((e) => e.uuid === lid)!.name).toBe('cap'); // same live object
  });

  it('textures: add at index shifts face indices, remove remaps them', () => {
    const d = lantern();
    const body = d.getNode(d.resolve('lantern/body')).data as BbCube;
    const chainA = d.getNode(d.resolve('chain_a')).data as BbCube;
    expect(body.faces.north!.texture).toBe(0);
    expect(chainA.faces.north!.texture).toBe(1);
    const t = d.addTexture({ name: 'extra.png' }, { index: 0 });
    expect(d.textureIndex(t)).toBe(0);
    expect(body.faces.north!.texture).toBe(1);
    expect(chainA.faces.north!.texture).toBe(2);
    expect(chainA.faces.east!.texture).toBe(null);
    d.removeTexture(d.resolveTexture('lantern'));
    expect('texture' in body.faces.north!).toBe(false);
    expect(chainA.faces.north!.texture).toBe(1);
    expect(d.faceTextureUuid(chainA.faces.north!)).toBe(d.resolveTexture('chain.png'));
    expect(catchError(() => d.resolveTexture('chian')).candidates).toContain('chain.png');
    d.updateTexture(t, { name: 'renamed.png' });
    expect(d.resolveTexture('renamed')).toBe(t);
  });
});

describe('ModelDoc: clone and revision', () => {
  it('revision is a stable 12-hex content hash', () => {
    const text = fixture('bedrock_creature.bbmodel');
    const a = ModelDoc.parse(text);
    const b = ModelDoc.parse(text);
    expect(a.revision()).toMatch(/^[0-9a-f]{12}$/);
    expect(a.revision()).toBe(b.revision());
    expect(ModelDoc.parse(a.serialize({ indent: 0 })).revision()).toBe(a.revision());
    const c = a.clone();
    expect(c.revision()).toBe(a.revision());
    c.updateNode(c.resolve('torso'), { inflate: 1 });
    expect(c.revision()).not.toBe(a.revision());
    expect((a.getNode(a.resolve('torso')).data as BbCube).inflate).toBeUndefined();
    c.updateNode(c.resolve('torso'), { inflate: undefined });
    expect(c.revision()).toBe(a.revision());
  });

  it('touch() invalidates after in-place edits', () => {
    const d = lantern();
    const r = d.revision();
    (d.model.textures[0] as { source?: string }).source = 'data:image/png;base64,';
    expect(d.revision()).toBe(r); // cached
    d.touch();
    expect(d.revision()).not.toBe(r);
  });
});

describe('ModelDoc: world bounds', () => {
  it('plain, rotated, inflated cubes', () => {
    const d = empty();
    const a = d.addCube({ from: [0, 0, 0], to: [2, 2, 2] });
    expect(d.bounds(a)).toEqual({ min: [0, 0, 0], max: [2, 2, 2] });
    const b = d.addCube({ from: [0, 0, 0], to: [2, 1, 1], origin: [0, 0, 0], rotation: [0, 0, 90] });
    const bb = d.bounds(b)!;
    close(bb.min, [-1, 0, 0]);
    close(bb.max, [0, 2, 1]);
    const c = d.addCube({ from: [0, 0, 0], to: [2, 2, 2], inflate: 1 });
    expect(d.bounds(c)).toEqual({ min: [-1, -1, -1], max: [3, 3, 3] });
    const s = d.addCube({ from: [0, 0, 0], to: [2, 2, 2], stretch: [2, 1, 1] });
    expect(d.bounds(s)).toEqual({ min: [-1, 0, 0], max: [3, 2, 2] });
  });

  it('respects nested group rotations around their pivots (Euler ZYX)', () => {
    const d = empty();
    const outer = d.addGroup({ name: 'outer', origin: [0, 0, 0], rotation: [0, 0, 90] });
    const inner = d.addGroup({ name: 'inner', origin: [0, 0, 0], rotation: [0, 90, 0] }, { parent: outer });
    const c = d.addCube({ from: [1, 0, 0], to: [2, 1, 1] }, { parent: inner });
    // inner Y90: x∈[1,2],z∈[0,1] → x∈[0,1], z∈[-2,-1]; outer Z90: (x,y)→(-y,x)
    const b = d.bounds(c)!;
    close(b.min, [-1, 0, -2]);
    close(b.max, [0, 1, -1]);
    close(d.bounds(outer)!.min, b.min);
    // pivot offset: rotating 180° about Y around [8,0,8] maps x→16-x, z→16-z
    const e = empty();
    const g = e.addGroup({ name: 'g', origin: [8, 0, 8], rotation: [0, 180, 0] });
    const k = e.addCube({ from: [0, 0, 0], to: [2, 1, 3] }, { parent: g });
    const kb = e.bounds(k)!;
    close(kb.min, [14, 0, 13]);
    close(kb.max, [16, 1, 16]);
    // combined euler: x then y then z
    const f = empty();
    const r = f.addCube({ from: [0, 0, 0], to: [1, 0, 0], origin: [0, 0, 0], rotation: [90, 90, 0] });
    // (1,0,0): Rx90 → (1,0,0); Ry90 → (0,0,-1)
    close(f.worldPoints(r)[1]!, [0, 0, -1]);
  });

  it('meshes use origin + rotation, vertices are local', () => {
    const d = empty();
    const m = d.addMesh({
      origin: [10, 0, 0],
      rotation: [0, 0, 0],
      vertices: { a: [-1, 0, 0], b: [1, 0, 0], c: [0, 2, 0] },
      faces: { f: { uv: {}, vertices: ['a', 'b', 'c'] } },
    });
    expect(d.bounds(m)).toEqual({ min: [9, 0, 0], max: [11, 2, 0] });
    d.updateNode(m, { rotation: [0, 0, 90] });
    const b = d.bounds(m)!;
    close(b.min, [8, -1, 0]);
    close(b.max, [10, 1, 0]);
  });

  it('empty groups and non-geometry elements have no bounds; model bounds = union', () => {
    const d = ModelDoc.parse(fixture('generic_mesh.bbmodel'));
    const tip = d.resolve('tip');
    expect(d.getNode(tip).kind).toBe('other');
    expect(d.bounds(tip)).toBeNull();
    expect(d.bounds(d.resolve('statue/base'))).toEqual({ min: [-8, 0, -8], max: [8, 4, 8] });
    const all = d.bounds()!;
    expect(all.min[1]).toBe(0);
    expect(all.max[1]).toBeGreaterThan(13); // pyramid apex at y≈4+10 (tilted 10° by "top")
    const e = empty();
    expect(e.bounds()).toBeNull();
    expect(e.bounds(e.addGroup({ name: 'g' }))).toBeNull();
  });
});
