#!/usr/bin/env node
/**
 * Example 1: a Minecraft Java block, "iron_lantern", built by driving the REAL headless MCP server
 * over stdio with the SDK v2 client, the way Claude Code would with the blockbench-modeling skill.
 *
 *   npm run build                                  (once)
 *   node examples/scripts/iron_lantern.mjs         (or add --plugin to start it like the plugin)
 *
 * Writes examples/models/iron_lantern.bbmodel, the Java export (iron_lantern.json + PNG),
 * review renders in examples/renders/iron_lantern_*.png and the call log in
 * examples/transcripts/iron_lantern.json.
 *
 * Agent calls (not counting review renders): model_create, texture_edit, model_edit,
 * model_validate, model_convert = 5 calls in 5 turns (the review render + validate run in parallel).
 */
import { connect, firstLine, summarize } from './lib.mjs';

const file = 'iron_lantern.bbmodel';
const { call, render, saveImage, close, calls } = await connect('iron_lantern');

// ------------------------------------------------------------------ 1. create (16x16 texture)
await call('model_create', { file, template: 'java_block', texture_size: 16, overwrite: true });

// ------------------------------------------------------------------ 2. paint the atlas
// The UV atlas is planned first (texture px = UV px at 16x16), so geometry and paint agree
// without a round trip:
//   body side 6x7 ....... 0,0     post side 1x7 ..... 6,0    post end 1x1 .... 7,0
//   base top 8x8 ........ 8,0     base side 8x1 ..... 0,7
//   lid side 6x1 ........ 0,8     lid top 6x6 ....... 0,9
//   cap side 4x1 ........ 6,8     cap top 4x4 ....... 6,9
//   knob side 2x1 ...... 10,8     knob top 2x2 ..... 10,9
//   bail side 1x4 ...... 12,8     bail top 4x1 ..... 12,12   bail end 1x1 ... 13,8
// Palette: two hand-tuned, hue-shifted ramps. Iron runs from violet-black shadows to a cool
// blue-grey highlight; the glow runs from ember red through orange to a warm cream core.
const iron = { k: '#1b1a26', d: '#2e3140', m: '#474d5e', l: '#6b7487', h: '#9aa6b5' };
const glow = { r: '#8a2d1e', o: '#d0612a', y: '#f39c3c', w: '#ffd27a', c: '#fff3c4' };
// prettier-ignore
const rows = [
  // 0         1
  // 0123456789012345
    'dmmmmdlh........', // 0  body side (cols 0-5), post side col 6, post end col 7, base top cols 8-15
    'royyorlm........', // 1  a teardrop flame: tip high, hottest core low
    'oyywyom.........', // 2
    'oywcyom.........', // 3
    'oyccyom.........', // 4
    'royyord.........', // 5
    'dkkkkdk.........', // 6
    'dmmmmmmd........', // 7  base side (cols 0-7)
    'dmmmmd' + 'dmmd' + 'lm' + 'l' + 'h', // 8  lid side 0-5 | cap side 6-9 | knob side 10-11 | bail side col 12 | bail end col 13
    'hlllll' + 'lllm' + 'hl' + 'm', // 9  lid top row 0 | cap top row 0 | knob top row 0 | bail side
    'lmmmmd' + 'lmmd' + 'lm' + 'm', // 10
    'lmddmd' + 'lmmd' + '..' + 'd', // 11
    'lmddmd' + 'mddk', // 12 (bail top 4x1 at 12,12 is painted by its own op)
    'lmmmmd', // 13
    'mddddk', // 14
  ];
const baseTop = [
  'hlllllll',
  'lmmmmmmm',
  'lmddddmm',
  'lmddddmm',
  'lmddddmm',
  'lmddddmm',
  'lmmmmmmm',
  'lmmmmmmd',
];
const tex = await call('texture_edit', {
  file,
  ops: [
    { op: 'fill', color: 'transparent' },
    { op: 'pixels', palette: { ...iron, ...glow }, rows },
    { op: 'pixels', x: 8, y: 0, palette: iron, rows: baseTop },
    { op: 'pixels', x: 12, y: 12, palette: iron, rows: ['hllm'] },
  ],
});
saveImage(tex, 'iron_lantern_texture.png');

// ------------------------------------------------------------------ 3. geometry, ONE batch
const T = 'iron_lantern';
/** Per-face UVs for a cube whose four sides share one region. */
const box = (side, up, down = up, extra = {}) => ({
  north: { uv: side }, south: { uv: side }, east: { uv: side }, west: { uv: side }, up: { uv: up }, down: { uv: down }, ...extra,
});
const edit = await call('model_edit', {
  file,
  render: 'sheet',
  ops: [
    { op: 'delete', target: 'block' },
    {
      op: 'add_tree',
      mirror: 'x', // posts and bail sides are modeled once, on the +X half, and mirrored
      nodes: [
        {
          group: 'lantern',
          origin: [8, 0, 8],
          children: [
            { cube: 'base', from: [4, 0, 4], to: [12, 1, 12], texture: T, faces: box([0, 7, 8, 8], [8, 0, 16, 8], [8, 0, 16, 8], { down: { uv: [8, 0, 16, 8], cullface: 'down' } }) },
            { cube: 'glass', from: [5, 1, 5], to: [11, 8, 11], texture: T, faces: box([0, 0, 6, 7], [1, 10, 5, 14]) },
            { cube: 'post_front', from: [11, 1, 4], to: [12, 8, 5], texture: T, faces: box([6, 0, 7, 7], [7, 0, 8, 1]) },
            { cube: 'post_back', from: [11, 1, 11], to: [12, 8, 12], texture: T, faces: box([6, 0, 7, 7], [7, 0, 8, 1]) },
            { cube: 'lid', from: [4, 8, 4], to: [12, 9, 12], texture: T, faces: box([0, 7, 8, 8], [8, 0, 16, 8]) },
            { cube: 'cap', from: [6, 9, 6], to: [10, 10, 10], texture: T, faces: box([6, 8, 10, 9], [6, 9, 10, 13]) },
            { cube: 'knob', from: [7, 10, 7], to: [9, 11, 9], texture: T, faces: box([10, 8, 12, 9], [10, 9, 12, 11]) },
            { cube: 'bail_side', from: [9, 10, 7.5], to: [10, 14, 8.5], texture: T, faces: box([12, 8, 13, 12], [13, 8, 14, 9]) },
            // Straddles the mirror plane (x 6..10 around 8): created once, not mirrored.
            { cube: 'bail_top', from: [6, 14, 7.5], to: [10, 15, 8.5], texture: T, faces: box([12, 12, 16, 13], [12, 12, 16, 13], [12, 12, 16, 13], { east: { uv: [13, 8, 14, 9] }, west: { uv: [13, 8, 14, 9] } }) },
          ],
        },
      ],
    },
  ],
});
saveImage(edit, 'iron_lantern_edit_sheet.png');
console.log(firstLine(edit), JSON.stringify(edit.structuredContent.warnings.map((w) => `${w.severity} ${w.rule} ${w.path}`)));

// ------------------------------------------------------------------ 4. review + validate (one turn, parallel, read-only)
const [, , val] = await Promise.all([
  render(file, 'iron_lantern_silhouette.png', { views: ['front', 'right', 'top', 'iso'], silhouette: true }),
  render(file, 'iron_lantern_uv.png', { views: ['iso'], uv: true }),
  call('model_validate', { file }),
]);
const v = val.structuredContent;
console.log('validate:', v.ok, JSON.stringify(v.counts), v.issues.map((i) => `${i.severity} ${i.rule} ${i.path ?? ''}`));
const fixes = v.issues.filter((i) => i.severity !== 'info').flatMap((i) => i.suggested_ops ?? []);
if (fixes.length) console.log(firstLine(await call('model_edit', { file, ops: fixes })));

// ------------------------------------------------------------------ 5. export
const exp = await call('model_convert', { file, format: 'java_block', overwrite: true });
console.log(firstLine(exp), JSON.stringify(exp.structuredContent.lossy));

// Final renders for the walkthrough (review only).
await render(file, 'iron_lantern_sheet.png');
await render(file, 'iron_lantern_iso.png', { views: ['iso'], layout: 'single', size: 512 });
await render(file, 'iron_lantern_iso_back.png', { views: ['iso_back'], layout: 'single', size: 512 });
// Transparent, no grid or axes: also used as the Claude Code plugin icon (claude-plugin/.claude-plugin/icon.png).
await render(file, 'iron_lantern_icon.png', { views: ['iso'], layout: 'single', size: 512, background: 'transparent', grid: false, axes: false });
await close();
console.log(JSON.stringify(summarize(calls)));
