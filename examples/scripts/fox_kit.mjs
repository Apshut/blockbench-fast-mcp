#!/usr/bin/env node
/**
 * Example 2: a Minecraft Bedrock entity, "fox_kit", built by driving the REAL headless MCP server
 * over stdio with the SDK v2 client, following the blockbench-modeling skill.
 *
 *   npm run build                              (once)
 *   node examples/scripts/fox_kit.mjs          (or add --plugin to start it like the plugin)
 *
 * Writes examples/models/fox_kit.bbmodel, the Bedrock export (fox_kit.geo.json + PNG), review
 * renders in examples/renders/fox_kit_*.png and the call log in examples/transcripts/fox_kit.json.
 *
 * Agent calls (not counting review renders): model_create, model_edit (whole body, ONE batch),
 * texture_edit (whole skin, ONE pixels op), model_validate, model_convert.
 */
import { connect, firstLine, summarize } from './lib.mjs';

const file = 'fox_kit.bbmodel';
const { call, render, saveImage, close, calls } = await connect('fox_kit');

// ------------------------------------------------------------------ 1. create (64x32 box-UV skin)
await call('model_create', { file, template: 'bedrock_entity', texture_size: [64, 32], overwrite: true });

// ------------------------------------------------------------------ 2. geometry, ONE batch
// Faces north (-Z). Chunky "kit" proportions: big head, short legs, a tail as long as the body.
// Every cube has an explicit box-UV origin so the skin can be painted without a round trip:
//   torso 4x5x9 @0,0   skull 6x5x5 @32,0   snout 2x2x2 @32,10   ear 2x3x1 @42,10
//   leg_front 2x4x2 @0,16   leg_back 2x4x2 @8,16   tail 3x3x7 @16,16   (mirrored parts share UVs)
const T = 'fox_kit';
const edit = await call('model_edit', {
  file,
  render: 'sheet',
  ops: [
    {
      op: 'add_tree',
      parent: 'root',
      mirror: 'x',
      nodes: [
        { group: 'body', origin: [0, 9, 0], children: [{ cube: 'torso', from: [-2, 4, -5], size: [4, 5, 9], uv_offset: [0, 0], texture: T }] },
        {
          group: 'head',
          origin: [0, 8, -5],
          children: [
            { cube: 'skull', from: [-3, 6, -10], size: [6, 5, 5], uv_offset: [32, 0], texture: T },
            { cube: 'snout', from: [-1, 6, -12], size: [2, 2, 2], uv_offset: [32, 10], texture: T },
            { cube: 'ear', from: [1, 11, -8], size: [2, 3, 1], uv_offset: [42, 10], texture: T },
          ],
        },
        { group: 'leg_front', origin: [1.5, 4, -4], children: [{ cube: 'leg_front', from: [0.5, 0, -5], size: [2, 4, 2], uv_offset: [0, 16], texture: T }] },
        { group: 'leg_back', origin: [1.5, 4, 3], children: [{ cube: 'leg_back', from: [0.5, 0, 2], size: [2, 4, 2], uv_offset: [8, 16], texture: T }] },
        {
          group: 'tail',
          origin: [0, 8, 4],
          rotation: [-25, 0, 0],
          children: [{ cube: 'tail', from: [-1.5, 6, 4], size: [3, 3, 7], uv_offset: [16, 16], texture: T }],
        },
      ],
    },
  ],
});
saveImage(edit, 'fox_kit_edit_sheet.png');
console.log(firstLine(edit), JSON.stringify(edit.structuredContent.warnings.map((w) => `${w.severity} ${w.rule} ${w.path}`)));

// ------------------------------------------------------------------ 3. skin, ONE pixels op
// Hand-picked, hue-shifted palette: fur shadows lean red-violet, highlights lean yellow; the cream
// is warm, the "black" is a plum so it sits with the orange instead of punching holes.
const palette = {
  a: '#5e2320', // fur 0 shadow (red-brown)
  b: '#9c3f25', // fur 1
  c: '#d56a2c', // fur 2 base
  d: '#ee9446', // fur 3 light
  e: '#f7bd6a', // fur 4 highlight (yellow-ward)
  f: '#d9b48f', // cream shadow
  g: '#f3dfc1', // cream
  h: '#fff6e6', // cream highlight / tail tip
  k: '#2a1824', // plum black (nose, eyes, socks, ear tips)
  m: '#4d2d33', // dark fur
  p: '#e8a39a', // inner ear pink
};
const W = 64, H = 32;
const grid = Array.from({ length: H }, () => Array(W).fill('.'));
/** Paints rows (array of strings) with the top-left at x, y. */
const put = (x, y, rows) => rows.forEach((r, j) => [...r].forEach((ch, i) => { if (ch !== '.') grid[y + j][x + i] = ch; }));
/** Fills w x h with one char. */
const fill = (x, y, w, h, ch) => put(x, y, Array.from({ length: h }, () => ch.repeat(w)));
/**
 * Box UV net of a w x h x d cube at (u, v), as Blockbench lays it out:
 *   row 1 (d tall):  [d gap] up (w) | down (w)
 *   row 2 (h tall):  east (d) | north (w) | west (d) | south (w)
 * Rows of "up" nearest the north face are at the bottom of its rectangle.
 */
const net = (u, v, w, h, d) => ({
  up: [u + d, v], down: [u + d + w, v],
  east: [u, v + d], north: [u + d, v + d], west: [u + d + w, v + d], south: [u + 2 * d + w, v + d],
});

// torso 4x5x9 (slimmer than the head, so the kit reads as a fox from the front): lit back, warm flanks, cream belly line, darker rump.
{
  const n = net(0, 0, 4, 5, 9);
  put(...n.up, ['cddc', 'cddc', 'cddc', 'cddc', 'cddc', 'cddc', 'deed', 'deed', 'cddc']); // one soft highlight on the shoulders (north end = bottom rows)
  fill(...n.down, 4, 9, 'g'); put(...n.down, ['ffff', 'fggf', 'fggf', 'fggf', 'fggf', 'fggf', 'fggf', 'fggf', 'ffff']);
  // flanks (9 wide): east face runs +Z..-Z left to right, west face -Z..+Z.
  const flank = ['ddddddddd', 'ccccccccc', 'ccccccccc', 'bbbbbbbbb', 'gggfgggfg'];
  put(...n.east, flank);
  put(...n.west, flank.map((r) => [...r].reverse().join('')));
  put(...n.north, ['dddd', 'cggc', 'ghhg', 'ghhg', 'fggf']); // chest ruff (mostly behind the head)
  put(...n.south, ['dddd', 'cccc', 'cccc', 'bccb', 'bffb']);
}
// skull 6x5x5: the face is the north side; eyes 1 px, white cheeks, darker crown edges.
{
  const n = net(32, 0, 6, 5, 5);
  put(...n.up, ['cdddde', 'cddddd', 'cdeedd', 'cddddd', 'cddddc']);
  put(...n.down, ['gggggg', 'gghhgg', 'gggggg', 'fggggf', 'ffffff']);
  put(...n.north, ['cddddc', 'cddddc', 'ckddkc', 'ghccgh', 'hhgghh']);
  put(...n.east, ['ddddd', 'ccccc', 'cccck', 'bccgh', 'bbfgg']); // wrap-around eye + cheek at the front (right side of east face = -Z)
  put(...n.west, ['ddddd', 'ccccc', 'kcccc', 'hgccb', 'ggfbb']);
  put(...n.south, ['dddddd', 'cccccc', 'cccccc', 'bccccb', 'bbbbbb']);
}
// snout 2x2x2: black nose on top of the front, cream muzzle.
{
  const n = net(32, 10, 2, 2, 2);
  put(...n.up, ['dd', 'ee']);
  put(...n.down, ['gg', 'ff']);
  put(...n.north, ['kk', 'gh']);
  put(...n.east, ['dc', 'gg']);
  put(...n.west, ['cd', 'gg']);
  put(...n.south, ['cc', 'gg']);
}
// ear 2x3x1: dark tips, pink inner ear on the front.
{
  const n = net(42, 10, 2, 3, 1);
  put(...n.up, ['kk']);
  put(...n.down, ['cc']);
  put(...n.north, ['kk', 'pk', 'gp']);
  put(...n.east, ['k', 'c', 'c']);
  put(...n.west, ['k', 'c', 'c']);
  put(...n.south, ['kk', 'cd', 'cc']);
}
// legs 2x4x2: fur at the hip fading into dark socks.
for (const u of [0, 8]) {
  const n = net(u, 16, 2, 4, 2);
  put(...n.up, ['cc', 'cc']);
  put(...n.down, ['kk', 'kk']);
  for (const side of ['east', 'north', 'west', 'south']) put(...n[side], ['cd', 'bc', 'mm', 'kk']);
}
// tail 3x3x7: fluffy, fur at the base, cream tip (the +Z end: left on east, right on west, top on up).
{
  const n = net(16, 16, 3, 3, 7);
  put(...n.up, ['hhh', 'ghg', 'ddd', 'ded', 'ded', 'ddd', 'cdc']);
  put(...n.down, ['bbb', 'bbb', 'bbb', 'bbb', 'bbb', 'ggg', 'hhh']);
  put(...n.east, ['hgddddd', 'hgccccc', 'gfbbbbb']);
  put(...n.west, ['dddddgh', 'cccccgh', 'bbbbbfg']);
  put(...n.north, ['ddd', 'cdc', 'bcb']);
  put(...n.south, ['hhh', 'hgh', 'gfg']);
}
const rows = grid.map((r) => r.join(''));

const tex = await call('texture_edit', {
  file,
  uv_overlay: true,
  ops: [
    { op: 'fill', color: 'transparent' },
    { op: 'pixels', palette, rows },
  ],
});
saveImage(tex, 'fox_kit_texture_uv.png');

// ------------------------------------------------------------------ 4. review + validate (one turn, parallel, read-only)
const [, , val] = await Promise.all([
  render(file, 'fox_kit_silhouette.png', { views: ['front', 'right', 'top', 'iso'], silhouette: true }),
  render(file, 'fox_kit_review_sheet.png', { views: ['front', 'right', 'iso', 'iso_back'] }),
  call('model_validate', { file }),
]);
const v = val.structuredContent;
console.log('validate:', v.ok, JSON.stringify(v.counts), v.issues.map((i) => `${i.severity} ${i.rule} ${i.path ?? ''}`));
const fixes = v.issues.filter((i) => i.severity !== 'info').flatMap((i) => i.suggested_ops ?? []);
if (fixes.length) console.log(firstLine(await call('model_edit', { file, ops: fixes })));

// ------------------------------------------------------------------ 5. export
const exp = await call('model_convert', { file, format: 'bedrock_geometry', identifier: 'geometry.fox_kit', overwrite: true });
console.log(firstLine(exp), JSON.stringify(exp.structuredContent.lossy));

// Final renders for the walkthrough (review only).
await render(file, 'fox_kit_sheet.png');
await render(file, 'fox_kit_iso.png', { views: ['iso'], layout: 'single', size: 512 });
await render(file, 'fox_kit_iso_back.png', { views: ['iso_back'], layout: 'single', size: 512 });
await close();
console.log(JSON.stringify(summarize(calls)));
