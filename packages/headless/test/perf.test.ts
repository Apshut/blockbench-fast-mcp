/**
 * Brief performance budgets measured THROUGH THE HEADLESS SERVER (SDK client over the in-memory
 * transport: zod validation, handler, model store with its cache and atomic saves, result
 * serialization) on a 2000-element model, plus the stdio cold start of the built CLI.
 * Runs in the serial perf pass (vitest.perf.config.ts). Numbers are printed as [perf] lines.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { CLI, connectInMemory, structured, tempRoot, textOf } from './helpers.js';

const root = tempRoot('bbmcp-perf-');
let conn: Awaited<ReturnType<typeof connectInMemory>>;
const FILE = 'large.bbmodel';
const call = (name: string, args: Record<string, unknown>) => conn.client.callTool({ name, arguments: args });

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

async function time(f: () => Promise<unknown>, runs = 5): Promise<{ median: number; all: number[] }> {
  await f(); // warm-up
  const all: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await f();
    all.push(performance.now() - t0);
  }
  return { median: median(all), all };
}

const faces = (u: number) => Object.fromEntries(['north', 'south', 'east', 'west', 'up', 'down'].map((f) => [f, { uv: [u, 0, u + 8, 8], texture: 'large' }]));

/** 100 groups x 20 textured cubes (every 7th rotated), built with one add_tree op. */
function bigTree() {
  const nodes = [];
  for (let g = 0; g < 100; g++) {
    const children = [];
    for (let c = 0; c < 20; c++) {
      const i = g * 20 + c;
      children.push({
        cube: `cube_${i}`,
        from: [(g % 10) * 20 + c, Math.floor(g / 10) * 10, c * 2],
        size: [4, 6, 3],
        ...(i % 7 === 0 ? { rotation: [0, 22.5, 0] } : {}),
        faces: faces((i % 7) * 8),
      });
    }
    nodes.push({ group: `group_${g}`, origin: [(g % 10) * 20, 0, 0], children });
  }
  return { op: 'add_tree', nodes };
}

/** A mixed 200-op batch that stays valid when repeated (deletes only what it duplicated). */
function batch(ids: string[], groupIds: string[]) {
  const ops: unknown[] = [];
  for (let k = 0; k < 40; k++) {
    ops.push({ op: 'add_cube', as: `c${k}`, name: `new_${k}`, parent: groupIds[k % groupIds.length], from: [k, 0, 0], size: [2, 3, 2], texture: 'large' });
    ops.push({ op: 'update', target: `$c${k}`, move: [0, 1, 0], rotate_by: [0, 0, 22.5] });
  }
  for (let k = 0; k < 60; k++) ops.push({ op: 'update', target: ids[k * 7]!, move: [0, 0.5, 0] });
  for (let k = 0; k < 20; k++) ops.push({ op: 'set_pivot', target: ids[k * 13 + 1]!, origin: 'bottom_center' });
  for (let k = 0; k < 10; k++) ops.push({ op: 'duplicate', as: `d${k}`, target: ids[k * 31 + 2]!, count: 3, offset: [0, 0, 4] });
  for (let k = 0; k < 10; k++) ops.push({ op: 'assign_texture', target: ids[k * 17 + 3]!, texture: 'large', faces: ['north', 'south'] });
  for (let k = 0; k < 10; k++) ops.push({ op: 'rename', target: ids[k * 19 + 4]!, name: `renamed_${k}` });
  for (let k = 0; k < 5; k++) ops.push({ op: 'mirror', target: ids[k * 23 + 5]!, axis: 'x' });
  for (let k = 0; k < 5; k++) ops.push({ op: 'delete', target: `$d${k}_1` });
  expect(ops).toHaveLength(200);
  return ops;
}

beforeAll(async () => {
  conn = await connectInMemory({ root: root.dir });
  await call('model_create', { file: FILE, template: 'generic', texture_size: 64 });
  const built = await call('model_edit', { file: FILE, ops: [bigTree()], render: 'none', validate: false });
  expect(built.isError, textOf(built)).toBeFalsy();
}, 60000);

afterAll(async () => {
  await conn?.close();
  root.cleanup();
});

describe('headless performance budgets (2000-element model, through the server)', () => {
  it('model_inspect outline < 50 ms', async () => {
    const summary = await call('model_inspect', { file: FILE, detail: 'summary' });
    expect(structured<{ counts: { cubes: number } }>(summary).counts.cubes).toBe(2000);
    const page = await time(() => call('model_inspect', { file: FILE }));
    const all = await time(() => call('model_inspect', { file: FILE, limit: 2000 }));
    const text = textOf(await call('model_inspect', { file: FILE }));
    console.log(`[perf] headless model_inspect outline: default page (300 lines) ${page.median.toFixed(1)} ms, 2000 lines ${all.median.toFixed(1)} ms (medians of 5); default page text ${text.length} chars`);
    expect(page.median).toBeLessThan(50);
    expect(all.median).toBeLessThan(50);
  });

  it('model_edit 200-op batch with lints < 150 ms', async () => {
    const insp = structured<{ nodes?: unknown }>(await call('model_inspect', { file: FILE, detail: 'full', fields: ['name'], limit: 2000 }));
    const nodes = (insp.nodes as Array<{ id: string; type: string }>) ?? [];
    const ids = nodes.filter((n) => n.type === 'cube').map((n) => n.id);
    const groupIds = nodes.filter((n) => n.type === 'group').map((n) => n.id);
    const ops = batch(ids, groupIds);
    const dry = await time(async () => {
      const r = await call('model_edit', { file: FILE, ops, dry_run: true, render: 'none' });
      expect(r.isError, textOf(r)).toBeFalsy();
      expect(structured<{ lints: string }>(r).lints).toBe('ran');
    });
    const saved = await time(async () => {
      const r = await call('model_edit', { file: FILE, ops, render: 'none' });
      expect(r.isError, textOf(r)).toBeFalsy();
    });
    const thumb = await time(() => call('model_edit', { file: FILE, ops, dry_run: true }));
    console.log(
      `[perf] headless model_edit 200 ops + lints: dry_run ${dry.median.toFixed(1)} ms; with atomic save + history snapshot ${saved.median.toFixed(1)} ms; dry_run + default thumb ${thumb.median.toFixed(1)} ms (medians of 5)`,
    );
    expect(dry.median).toBeLessThan(150);
  });

  it('model_render 4-view sheet at 512 px < 500 ms', async () => {
    const r = await time(async () => {
      const res = await call('model_render', { file: FILE });
      expect(res.isError, textOf(res)).toBeFalsy();
    });
    console.log(`[perf] headless model_render sheet 4x512 (incl. PNG encode + base64): ${r.median.toFixed(1)} ms (median of 5; runs ${r.all.map((x) => x.toFixed(0)).join(', ')})`);
    expect(r.median).toBeLessThan(500);
  });

  it('stdio cold start < 1 s', async () => {
    // The SDK client's stock StdioClientTransport runs the 2026-07-28 probe on a separate, short-lived
    // sibling process (two spawns); a subclass probes in place on the session process. The server's
    // own cold start is the in-place figure; the stock-client figure is reported for information.
    class InPlaceStdio extends StdioClientTransport {}
    const once = async (mode: 'legacy' | 'auto', inPlace: boolean) => {
      const client = new Client({ name: 'cold', version: '0' }, { versionNegotiation: { mode } });
      const params = { command: process.execPath, args: [CLI, '--root', root.dir], stderr: 'pipe' as const };
      const t0 = performance.now();
      await client.connect(inPlace ? new InPlaceStdio(params) : new StdioClientTransport(params));
      await client.listTools();
      const ms = performance.now() - t0;
      const version = client.getNegotiatedProtocolVersion();
      await client.close();
      return { ms, version };
    };
    const runs = { legacy: [] as number[], modern: [] as number[], stock: [] as number[] };
    for (let i = 0; i < 3; i++) {
      const l = await once('legacy', false);
      const m = await once('auto', true);
      const s = await once('auto', false);
      expect([l.version, m.version, s.version]).toEqual(['2025-11-25', '2026-07-28', '2026-07-28']);
      runs.legacy.push(l.ms);
      runs.modern.push(m.ms);
      runs.stock.push(s.ms);
    }
    const [legacy, modern, stock] = [median(runs.legacy), median(runs.modern), median(runs.stock)];
    console.log(
      `[perf] stdio cold start (spawn + connect + tools/list, medians of 3): 2025-11-25 ${legacy.toFixed(0)} ms; 2026-07-28 ${modern.toFixed(0)} ms (probe in place); 2026-07-28 with the stock client transport (extra probe process) ${stock.toFixed(0)} ms`,
    );
    expect(legacy).toBeLessThan(1000);
    expect(modern).toBeLessThan(1000);
  }, 60000);
});
