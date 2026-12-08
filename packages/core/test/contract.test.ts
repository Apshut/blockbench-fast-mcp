import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as z from 'zod';
import { describe, expect, it } from 'vitest';
import {
  ANIMATION_OP_NAMES,
  applyOps,
  AnimationEditInput,
  AnimationOp,
  BbmcpError,
  createFromTemplate,
  ModelEditInput,
  ModelInspectInput,
  NodeRef,
  ModelOp,
  MODEL_OP_NAMES,
  TEXTURE_OP_NAMES,
  TextureEditInput,
  TOOLS,
  TOOL_NAMES,
  ModelRenderInput,
  nearestNames,
  serverInstructions,
  toolErrorResult,
} from '../src/index.js';

describe('tool contract metadata', () => {
  it('has the phase-1 tools in a fixed order', () => {
    expect(TOOL_NAMES).toEqual([
      'model_list',
      'model_create',
      'model_inspect',
      'model_edit',
      'texture_edit',
      'animation_edit',
      'model_render',
      'model_validate',
      'model_convert',
      'model_history',
      'app_control',
    ]);
  });

  it('marks the core loop tools alwaysLoad and sizes large results', () => {
    const meta = (n: string) => TOOLS.find((t) => t.name === n)!._meta ?? {};
    for (const n of ['model_inspect', 'model_edit', 'model_render']) expect(meta(n)['anthropic/alwaysLoad']).toBe(true);
    for (const n of ['model_list', 'model_create', 'texture_edit', 'animation_edit', 'model_validate', 'model_convert', 'model_history', 'app_control']) {
      expect(meta(n)['anthropic/alwaysLoad']).toBeUndefined();
    }
    expect(meta('model_inspect')['anthropic/maxResultSizeChars']).toBeLessThanOrEqual(500_000);
    expect(meta('model_convert')['anthropic/maxResultSizeChars']).toBeGreaterThan(50_000);
  });

  it('keeps the upfront definitions of the alwaysLoad tools small (0.2.0 budget)', () => {
    // Input + output JSON Schema + description, as the SDK sends them in tools/list. 0.1.0 was
    // 29 998 characters; 0.2.0 adds the inspect animations list, the render "renderer" field and
    // the "@name/" hint of "file" (30 568), then the render "animation"/"time" options and the
    // inspect detail "animations" with its "tracks" (30 978; animation_edit itself is not
    // alwaysLoad). Strict input objects (D-STRICT-KEYS) add `"additionalProperties":false` to every
    // input object (31 645): a misspelt key now fails the call instead of being ignored. Grow this
    // budget only on purpose.
    type Std = { '~standard': { jsonSchema: Record<'input' | 'output', (o: { target: string }) => Record<string, unknown>> } };
    const conv = (s: unknown, io: 'input' | 'output') => (s as Std)['~standard'].jsonSchema[io]({ target: 'draft-2020-12' });
    let total = 0;
    for (const t of TOOLS) {
      if (!t._meta?.['anthropic/alwaysLoad']) continue;
      total += JSON.stringify(conv(t.inputSchema, 'input')).length + JSON.stringify(conv(t.outputSchema, 'output')).length + t.description.length;
    }
    expect(total).toBeLessThan(32_000);
  });

  describe('strict input objects (D-STRICT-KEYS)', () => {
    const issues = (r: { success: boolean; error?: z.ZodError }) => (r.error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`).join(' | ');
    const edit = (ops: unknown[], extra: Record<string, unknown> = {}) => ModelEditInput.safeParse({ file: 'm.bbmodel', ops, ...extra });

    it('refuses a misspelt key and names the key meant, at every level', () => {
      expect(issues(edit([{ op: 'add_tree', nodes: [{ group: 'wing', pivot: [3, 11, 0] }] }]))).toMatch(/^ops\.0\.nodes\.0: Unknown key "pivot" \(did you mean "origin"\?\)\. Accepted: group, as, origin,/);
      expect(issues(edit([{ op: 'add_tree', nodes: [{ group: 'g', children: [{ cube: 'c', from: [0, 0, 0], size: [1, 1, 1], rotaton: [0, 0, 30] }] }] }]))).toMatch(/children\.0: Unknown key "rotaton" \(did you mean "rotation"\?\)/);
      expect(issues(edit([{ op: 'update', target: 'tail', set: { pivot: [0, 9, 5] } }]))).toMatch(/^ops\.0\.set: Unknown key "pivot" \(did you mean "origin"\?\)/);
      expect(issues(edit([{ op: 'delete', target: 'x' }], { dryrun: true }))).toMatch(/^: Unknown key "dryrun" \(did you mean "dry_run"\?\)/);
      expect(issues(TextureEditInput.safeParse({ file: 'm.bbmodel', ops: [{ op: 'fill', colour: '#ff0000' }] }))).toMatch(/Unknown key "colour" \(did you mean "color"\?\)/);
      const keys = AnimationEditInput.safeParse({ file: 'm.bbmodel', ops: [{ op: 'set_keyframes', bone: 'leg', interp: 'catmullrom', rotation: [{ time: 0, value: [0, 0, 0] }] }] });
      expect(issues(keys)).toMatch(/Unknown key "interp" \(did you mean "interpolation"\?\)/);
      const convert = TOOLS.find((t) => t.name === 'model_convert')!.inputSchema;
      expect(issues(convert.safeParse({ file: 'm.bbmodel', format: 'png', render: { veiws: ['top'] } }))).toMatch(/^render: Unknown key "veiws" \(did you mean "views"\?\)/);
    });

    it('keeps the real keys, including duplicate\'s own "pivot"', () => {
      expect(edit([{ op: 'duplicate', target: 'spoke', count: 2, rotate_step: [0, 90, 0], pivot: [0, 0, 0] }]).success).toBe(true);
      expect(edit([{ op: 'add_tree', nodes: [{ group: 'wing', origin: [3, 11, 0], children: [{ cube: 'c', from: [0, 0, 0], size: [1, 1, 1] }] }] }]).success).toBe(true);
    });
  });

  it('model_convert knows the Bedrock animation format in both directions', () => {
    const convert = TOOLS.find((t) => t.name === 'model_convert')!;
    expect(convert.inputSchema.safeParse({ file: 'm.bbmodel', format: 'bedrock_animation' }).data).toMatchObject({ action: 'export', animation_mode: 'replace' });
    expect(convert.inputSchema.safeParse({ action: 'import', format: 'bedrock_animation', source: 'a.animation.json', animations: ['walk'], animation_mode: 'add' }).success).toBe(true);
    expect(convert.inputSchema.safeParse({ format: 'bedrock_animation', animation_mode: 'merge' }).success).toBe(false);
    expect(convert.outputSchema.safeParse({ action: 'import', format: 'bedrock_animation', written: [{ path: 'a.animation.json', kind: 'animation' }], lossy: [], animations: ['walk'], replaced: [] }).success).toBe(true);
    expect(convert.description).toContain('Bedrock animations');
  });

  it('animation_edit: ops, defaults and the render pose options', () => {
    const t = TOOLS.find((x) => x.name === 'animation_edit')!;
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    const input = AnimationEditInput.parse({
      file: 'mob.bbmodel',
      ops: [
        { op: 'create_animation', name: 'animation.mob.walk', length: 1 },
        { op: 'set_keyframes', bone: 'leg_l', rotation: [{ time: 0, value: [30, 0, 0] }, { time: 0.5, value: ['math.sin(q.anim_time*360)*30', 0, 0], interpolation: 'step' }] },
        { op: 'set_keyframes', bone: 'body', scale: [{ time: 0, value: 1.1, post: 1 }] },
        { op: 'copy_keyframes', from: 'leg_l', to: ['leg_r'], offset: 0.5, mirror: true },
        { op: 'remove_keyframes', bone: 'tail', channel: ['position'], times: [0.25] },
        { op: 'update_animation', set: { loop: 'hold', length: 2 } },
        { op: 'delete_animation', animation: 'idle' },
      ],
    });
    expect(input).toMatchObject({ dry_run: false, preview: true });
    expect((input.ops[0] as { loop?: string }).loop).toBeUndefined(); // "loop" applied by the engine (copy_from keeps the copied mode)
    expect(input.ops[1]).toMatchObject({ interpolation: 'linear', replace: false });
    expect(input.ops[3]).toMatchObject({ offset: 0.5, mirror: true });
    const bad = (op: unknown) => AnimationOp.safeParse(op).success;
    expect(bad({ op: 'set_keyframes', bone: 'leg' })).toBe(false); // no channel
    expect(bad({ op: 'set_keyframes', bone: 'leg', rotation: [{ time: -1, value: 0 }] })).toBe(false);
    expect(bad({ op: 'set_keyframes', bone: 'leg', rotation: [{ time: 0, value: [1, 2] }] })).toBe(false);
    expect(bad({ op: 'set_keyframes', bone: 'leg', rotation: [{ time: 0, value: 0, interpolation: 'bezier' }] })).toBe(false);
    expect(bad({ op: 'create_animation', name: 'a', loop: 'forever' })).toBe(false);
    expect(bad({ op: 'create_animation', name: 'a', snapping: 5 })).toBe(false);
    const schema = JSON.stringify((t.inputSchema as unknown as { '~standard': { jsonSchema: { input: (o: { target: string }) => unknown } } })['~standard'].jsonSchema.input({ target: 'draft-2020-12' }));
    for (const op of ANIMATION_OP_NAMES) expect(schema).toContain(`"${op}"`);
    for (const id of ['Keyframe', 'KeyValue', 'AnimationRef', 'Interpolation']) expect(schema).toContain(`"#/$defs/${id}"`);
    // model_render: one time or a list (at most 12), never without range checks.
    expect(ModelRenderInput.safeParse({ animation: 'walk', time: [0, 0.5] }).success).toBe(true);
    expect(ModelRenderInput.safeParse({ animation: 'walk', time: -1 }).success).toBe(false);
    expect(ModelRenderInput.safeParse({ animation: 'walk', time: Array(13).fill(0) }).success).toBe(false);
    const inspect = TOOLS.find((x) => x.name === 'model_inspect')!;
    expect(inspect.inputSchema.safeParse({ detail: 'animations' }).success).toBe(true);
  });

  it('annotates every tool; read-only tools are strictly read-only', () => {
    for (const t of TOOLS) {
      const a = t.annotations;
      expect(typeof a.readOnlyHint).toBe('boolean');
      expect(typeof a.destructiveHint).toBe('boolean');
      expect(typeof a.idempotentHint).toBe('boolean');
      expect(a.openWorldHint).toBe(false);
      if (a.readOnlyHint) expect(a.destructiveHint).toBe(false);
    }
    const ro = TOOLS.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
    expect(ro).toEqual(['model_list', 'model_inspect', 'model_render', 'model_validate']);
  });

  it('descriptions are concise, keyword-rich and within Claude Code limits', () => {
    const all = TOOLS.map((t) => t.description).join(' ');
    for (const kw of ['cube', 'bone', 'group', 'texture', 'UV', 'render', 'export', 'Minecraft', 'Java', 'Bedrock', '16 px = 1 block']) {
      expect(all).toContain(kw);
    }
    for (const t of TOOLS) {
      const first = t.description.split(/(?<=\.)\s/)[0]!;
      expect(first.length, t.name).toBeLessThan(500);
      expect(first).toMatch(/Blockbench/);
      expect(t.description.length, t.name).toBeLessThan(1200); // far under 4096 (alwaysLoad) / 16384
      expect(t.title.length).toBeGreaterThan(3);
    }
  });

  it('every input/output schema converts to JSON Schema the way the MCP SDK does it', () => {
    // @modelcontextprotocol/server v2 calls schema['~standard'].jsonSchema.input/output (zod >= 4.2).
    type Std = { '~standard': { jsonSchema: Record<'input' | 'output', (o: { target: string }) => Record<string, unknown>> } };
    const conv = (s: unknown, io: 'input' | 'output') => (s as Std)['~standard'].jsonSchema[io]({ target: 'draft-2020-12' });
    for (const t of TOOLS) {
      const input = conv(t.inputSchema, 'input');
      const output = conv(t.outputSchema, 'output');
      expect(input.type, t.name).toBe('object');
      expect(output.type, t.name).toBe('object');
      // Tool definitions cost context tokens: shared pieces are $defs, budgets keep them small.
      const budget = t.name === 'model_edit' ? 20_000 : 12_000;
      expect(JSON.stringify(input).length, t.name).toBeLessThan(budget);
      // z.toJSONSchema agrees
      expect(z.toJSONSchema(t.inputSchema, { io: 'input' })).toMatchObject({ type: 'object' });
    }
    const editSchema = JSON.stringify(conv(ModelEditInput, 'input'));
    for (const op of MODEL_OP_NAMES) expect(editSchema).toContain(`"${op}"`);
    for (const id of ['NodeRef', 'Vec3', 'TreeNode', 'FaceSpec']) expect(editSchema).toContain(`"#/$defs/${id}"`);
    const texSchema = JSON.stringify(conv(TextureEditInput, 'input'));
    for (const op of TEXTURE_OP_NAMES) expect(texSchema).toContain(`"${op}"`);
  });

  it('server instructions stay under 4000 chars with the loop first', () => {
    for (const mode of ['headless', 'desktop'] as const) {
      const s = serverInstructions(mode);
      expect(s.length).toBeLessThan(4000);
      expect(s.indexOf('Efficient loop')).toBeLessThan(800);
      for (const kw of ['add_tree', '$', 'suggested_ops', 'model_convert', '16 px = 1 block', 'if_revision']) expect(s).toContain(kw);
    }
  });

  it('the README example session builds a visible lantern on the java_block template', () => {
    // The template starts with a full 16x16x16 cube "block" that hid the lantern built inside it.
    const readme = readFileSync(fileURLToPath(new URL('../../../README.md', import.meta.url)), 'utf8');
    const section = readme.slice(readme.indexOf('## Example session'));
    const json = /```json\n([\s\S]*?)\n```/.exec(section)![1]!;
    const input = ModelEditInput.parse(JSON.parse(json));
    const doc = createFromTemplate('java_block', { name: 'lantern' });
    const res = applyOps(doc, input.ops, { validate: true });
    expect(res.doc.tryResolve('block')).toBeUndefined();
    expect(res.doc.bounds()).toEqual({ min: [5, 0, 5], max: [11, 10, 11] });
  });

  it('name-path examples work on a bedrock_entity model (everything under "root")', () => {
    // Paths are anchored at the top level (D-PATHS); examples without the template's "root" bone
    // ("body/head") failed there with NOT_FOUND, and the inspect glob matched nothing.
    const d = createFromTemplate('bedrock_entity', { name: 'mob' });
    const body = d.addGroup({ name: 'body' }, { parent: d.resolve('root') });
    d.addGroup({ name: 'head' }, { parent: body });
    d.addCube({ name: 'leg', from: [0, 0, 0], to: [1, 1, 1] }, { parent: body });
    const texts = [
      serverInstructions('headless'),
      NodeRef.description ?? '',
      ModelInspectInput.shape.path.description ?? '',
      TOOLS.find((t) => t.name === 'model_inspect')!.description,
    ];
    const examples = texts.flatMap((s) => [...s.matchAll(/"([^"\s]*\/[^"\s]*)"/g)].map((m) => m[1]!));
    expect(examples.length).toBeGreaterThanOrEqual(3);
    for (const ex of examples) {
      if (ex.includes('*')) expect(d.matchPath(ex).length, ex).toBeGreaterThan(0);
      else expect(d.tryResolve(ex), ex).toBeDefined();
    }
  });
});

describe('op schemas', () => {
  it('accepts a full one-call build with add_tree, mirror, labels, duplicate and UV ops', () => {
    const input = ModelEditInput.parse({
      file: 'mobs/fox.bbmodel',
      ops: [
        {
          op: 'add_tree',
          mirror: 'x',
          nodes: [
            {
              group: 'body',
              as: 'body',
              origin: [0, 10, 0],
              children: [
                { cube: 'torso', from: [-3, 6, -6], size: [6, 6, 12] },
                { group: 'leg', as: 'leg', origin: [2, 6, -4], children: [{ cube: 'leg', from: [1, 0, -5], to: [3, 6, -3] }] },
              ],
            },
          ],
        },
        { op: 'duplicate', target: '$leg_l', count: 1, offset: [0, 0, 8], as: 'back_leg' },
        { op: 'update', target: ['$body', 'body/torso'], move: [0, 1, 0], rotate_by: [0, 0, 5] },
        { op: 'auto_uv', target: 'all', mode: 'box' },
        { op: 'assign_texture', target: '$body', texture: 'fox', faces: ['north', 'south'] },
        { op: 'set_uv', target: 'body/torso', face: 'up', uv: [0, 0, 6, 12], rotation: 90 },
        { op: 'set_pivot', target: '$leg', origin: 'top_center' },
        { op: 'reparent', target: '$back_leg', parent: null },
      ],
      if_revision: '0123456789ab',
    });
    expect(input.dry_run).toBe(false);
    expect(input.validate).toBe(true);
    expect(input.ops[1]).toMatchObject({ op: 'duplicate', count: 1 });
    expect(input.ops[3]).toMatchObject({ padding: 0, grow_texture: true });
  });

  it('rejects malformed ops with a useful path', () => {
    const bad = (op: unknown) => ModelOp.safeParse(op);
    expect(bad({ op: 'add_cube', from: [0, 0, 0], to: [1, 1, 1], size: [1, 1, 1] }).success).toBe(false);
    expect(bad({ op: 'add_cube', from: [0, 0, 0] }).success).toBe(false);
    expect(bad({ op: 'add_cube', from: [0, 0], to: [1, 1, 1] }).success).toBe(false);
    expect(bad({ op: 'explode', target: 'x' }).success).toBe(false);
    expect(bad({ op: 'add_group', name: 'g', as: '$bad' }).success).toBe(false);
    expect(bad({ op: 'duplicate', target: 'x', count: 1000 }).success).toBe(false);
    expect(bad({ op: 'add_tree', nodes: [{ cube: 'c', from: [0, 0, 0] }] }).success).toBe(false);
    expect(ModelEditInput.safeParse({ ops: [] }).success).toBe(false);
  });

  it('texture ops parse with defaults and ramp color refs', () => {
    const t = TextureEditInput.parse({
      file: 'a.bbmodel',
      texture: 'lantern',
      ops: [
        { op: 'ramp', as: 'metal', base: '#5c6370' },
        { op: 'fill', color: '$metal.1' },
        { op: 'pixels', palette: { a: '#3b2a1a', _: 'transparent' }, rows: ['aa__', '_aa_'] },
        { op: 'gradient', from: '#000', to: '#fff', steps: 4 },
      ],
    });
    expect(t.ops[0]).toMatchObject({ tones: 4, hue_shift: 15 });
    expect(t.ops[2]).toMatchObject({ x: 0, y: 0 });
    expect(t.preview).toBe(true);
    expect(TextureEditInput.safeParse({ ops: [{ op: 'fill', color: 'red' }] }).success).toBe(false);
  });

  it('render defaults follow the vision-size decision', () => {
    const r = ModelRenderInput.parse({});
    expect(r).toMatchObject({ size: 512, max_edge: 1024, projection: 'ortho', grid: true, silhouette: false });
    expect(ModelRenderInput.safeParse({ size: 4096 }).success).toBe(false);
  });
});

describe('errors', () => {
  it('toolErrorResult formats code, op index, hint and candidates', () => {
    const e = new BbmcpError('NOT_FOUND', 'No node "hed" under "body".', { hint: 'Check the outline.', candidates: ['body/head'] }).withOpIndex(3);
    const r = toolErrorResult(e);
    expect(r.isError).toBe(true);
    expect(r.content[0]).toEqual({
      type: 'text',
      text: 'NOT_FOUND (op 3): No node "hed" under "body".\nHint: Check the outline.\nCandidates: body/head',
    });
    expect(r.structuredContent).toEqual({
      error: { code: 'NOT_FOUND', message: 'No node "hed" under "body".', hint: 'Check the outline.', opIndex: 3, candidates: ['body/head'] },
    });
    expect(toolErrorResult(new Error('boom')).structuredContent).toEqual({ error: { code: 'INTERNAL', message: 'boom' } });
  });

  it('nearestNames ranks close names first', () => {
    expect(nearestNames('hed', ['body', 'head', 'heart', 'tail'])[0]).toBe('head');
    expect(nearestNames('zzzzzz', ['body', 'head'])).toEqual([]);
  });
});
