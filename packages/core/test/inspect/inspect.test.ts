import { describe, expect, it } from 'vitest';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { formatOutline, inspectModel as inspectFull, type InspectRequest } from '../../src/inspect/index.js';
import { ModelInspectOutput } from '../../src/contract/tools.js';
import { applyOps } from '../../src/ops/index.js';
import type { ModelOpT } from '../../src/contract/model-ops.js';
import { buildLargeModel } from '../fixtures/large.js';
import { catchError, fixture } from '../helpers.js';

/** Servers pass zod-parsed input (defaults applied); tests give partial requests. */
const inspectModel = (doc: ModelDoc, req: Partial<InspectRequest>) => inspectFull(doc, { detail: 'outline', limit: 300, ...req });
const lantern = () => ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
const schema = ModelInspectOutput.omit({ file: true, project: true });

function sample(): ModelDoc {
  const doc = ModelDoc.fromModel({ meta: { format_version: '5.0', model_format: 'free', box_uv: false }, name: 'm', resolution: { width: 16, height: 16 } });
  return applyOps(
    doc,
    [
      {
        op: 'add_tree',
        nodes: [
          {
            group: 'body',
            origin: [0, 24, 0],
            rotation: [0, 15, 0],
            children: [
              { cube: 'leg', from: [0, 0, 0], to: [4, 12, 4], rotation: [0, 0, 22.5], origin: [2, 12, 2] },
              { cube: 'plain', from: [0.5, 0, 0], size: [1, 1, 1] },
            ],
          },
        ],
      },
      { op: 'add_mesh', name: 'tri', origin: [1, 2, 3], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [{ vertices: [0, 1, 2] }] },
    ] as ModelOpT[],
    { validate: false },
  ).doc;
}

describe('outline lines', () => {
  it('formats groups, cubes and meshes compactly', () => {
    const doc = sample();
    const id = (p: string) => doc.shortId(doc.resolve(p));
    expect(formatOutline(doc).split('\n')).toEqual([
      `body/ #${id('body')} @0,24,0 r0,15,0`,
      `  leg #${id('leg')} 0,0,0→4,12,4 r0,0,22.5 @2,12,2 t-`,
      `  plain #${id('plain')} 0.5,0,0→1.5,1,1 t-`,
      `tri #${id('tri')} mesh v3 f1 @1,2,3 t-`,
    ]);
  });

  it('lists distinct face textures by name without .png', () => {
    const out = formatOutline(lantern());
    expect(out).toMatch(/^lantern\/ #\w+ @/);
    expect(out).toMatch(/\n {2}body #\w+ [\d.,]+→[\d.,]+ .*t:lantern/);
  });

  it('formats a subset relative to its shallowest node', () => {
    const doc = sample();
    expect(formatOutline(doc, [doc.resolve('leg')])).toMatch(/^leg #/);
  });
});

describe('inspectModel', () => {
  it('summary: header only, schema-valid', () => {
    const out = inspectModel(lantern(), { detail: 'summary' });
    expect(schema.safeParse(out).success).toBe(true);
    expect(out.outline).toBeUndefined();
    expect(out.nodes).toBeUndefined();
    expect(out.counts).toEqual({ groups: 2, cubes: 4, meshes: 0, other: 0, textures: 2 });
    expect(out.textures[0]).toMatchObject({ name: expect.any(String), width: expect.any(Number), uv_width: expect.any(Number) });
    expect(out.bounds!.size[1]).toBeGreaterThan(0);
  });

  it('outline is the default and mirrors formatOutline', () => {
    const doc = lantern();
    const out = inspectModel(doc, {});
    expect(schema.safeParse(out).success).toBe(true);
    expect(out.outline).toBe(formatOutline(doc));
    expect(out.next_cursor).toBeUndefined();
  });

  it('full: nodes with parent ids and projected fields (name always kept)', () => {
    const doc = sample();
    const out = inspectModel(doc, { detail: 'full', fields: ['from', 'rotation'] });
    expect(schema.safeParse(out).success).toBe(true);
    const leg = out.nodes!.find((n) => n.path === 'body/leg')!;
    expect(leg).toMatchObject({ type: 'cube', parent: doc.shortId(doc.resolve('body')) });
    expect(leg.data).toEqual({ name: 'leg', from: [0, 0, 0], rotation: [0, 0, 22.5] });
    const all = inspectModel(doc, { detail: 'full' }).nodes!.find((n) => n.path === 'body')!;
    expect(all.data).not.toHaveProperty('uuid');
    expect(all.data).not.toHaveProperty('children');
    expect(all.parent).toBeNull();
  });

  it('path globs filter without adding ancestors', () => {
    const doc = sample();
    const out = inspectModel(doc, { path: 'body/**', detail: 'full' });
    expect(out.nodes!.map((n) => n.path)).toEqual(['body', 'body/leg', 'body/plain']);
    const legs = inspectModel(doc, { path: '**/l*' });
    expect(legs.outline).toMatch(/^leg #/);
    expect(legs.outline!.split('\n')).toHaveLength(1);
  });

  it('says when the path glob matches no node, with the top-level names', () => {
    const doc = sample();
    // "leg" is under "body": a glob that starts below the top level matches nothing.
    const miss = inspectModel(doc, { path: 'leg/**' });
    expect(miss.outline).toBe('No node matches path "leg/**". Paths start at a top-level node ("body", "tri"); "**/leg/**" matches 1 node(s).');
    expect(schema.safeParse(miss).success).toBe(true);
    const full = inspectModel(doc, { path: 'nothing*', detail: 'full' });
    expect(full.nodes).toEqual([]);
    expect(full.outline).toBe('No node matches path "nothing*". Paths start at a top-level node ("body", "tri").');
  });

  it('paginates with an opaque cursor bound to the revision and the filter', () => {
    const doc = ModelDoc.fromModel(buildLargeModel({ elementCount: 50, groupCount: 5 }));
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const out = inspectModel(doc, { detail: 'full', limit: 20, ...(cursor ? { cursor } : {}) });
      seen.push(...out.nodes!.map((n) => n.id));
      cursor = out.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(doc.nodes().map((n) => n.id));

    const first = inspectModel(doc, { limit: 10 });
    const changed = applyOps(doc, [{ op: 'rename', target: 'cube_0', name: 'x' }] as ModelOpT[], { validate: false }).doc;
    const stale = catchError(() => inspectModel(changed, { limit: 10, cursor: first.next_cursor! }));
    expect(stale.code).toBe('INVALID_ARGUMENT');
    expect(stale.hint).toMatch(/restart without cursor/);
    expect(catchError(() => inspectModel(doc, { limit: 10, path: 'group_1/**', cursor: first.next_cursor! })).message).toMatch(/another "path"/);
    expect(catchError(() => inspectModel(doc, { cursor: 'garbage!' })).code).toBe('INVALID_ARGUMENT');
  });
});

describe('inspect animations summary', () => {
  it('lists the animations with loop, length, keyframes and animated bones, and validates against the contract', async () => {
    const { animationLine } = await import('../../src/inspect/index.js');
    const doc = ModelDoc.parse(fixture('convert/animation/creature_animated.bbmodel'));
    const out = inspectFull(doc, { detail: 'summary', limit: 300 });
    expect(out.animations!.map((a) => a.name)).toEqual(['animation.creature.walk', 'animation.creature.idle', 'animation.creature.attack']);
    for (const a of out.animations!) {
      expect(a.keyframes).toBeGreaterThan(0);
      expect(a.bones).toBeGreaterThan(0);
      expect(['once', 'loop', 'hold']).toContain(a.loop);
    }
    expect(out.animations![0]).toMatchObject({ loop: 'loop', length: 1 });
    expect(ModelInspectOutput.safeParse(out).success).toBe(true);
    expect(animationLine(out.animations)).toMatch(/^Animations \(3\): animation\.creature\.walk \(loop, 1 s, \d+ keyframes, \d+ bones\)/);
    // No animations: no field, no line.
    const plain = JSON.parse(fixture('bedrock_creature.bbmodel')) as Record<string, unknown>;
    delete plain['animations'];
    const none = inspectFull(ModelDoc.fromModel(plain as never), { detail: 'outline', limit: 300 });
    expect(none.animations).toBeUndefined();
    expect(animationLine(none.animations)).toBe('');
  });
});
