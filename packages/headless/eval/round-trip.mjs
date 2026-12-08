#!/usr/bin/env node
/**
 * Round-trip eval (the acceptance criteria), scripted against the BUILT headless server over
 * real stdio with the SDK v2 client. Counts every tool call of each task:
 *   1. "Create a 16x16 Java lantern block with a texture, validate it, export it" (target <= 4 calls).
 *      The "validate" step is the edit-time lints in the model_edit result (touched nodes only);
 *      a full model_validate runs afterwards for the record and is NOT counted (agent-UX F7).
 *   2. "Build a symmetric quadruped from a spec" (target <= 3 model_edit calls)
 *   3. With default settings, every model_edit result includes an image.
 *   4. "Give the quadruped a looping walk cycle" (target: 1 animation_edit call): the result shows
 *      the frames, the animation lints find nothing, and it exports as Bedrock animation JSON.
 * Review renders (not counted) are written to examples/renders/ for people to look at.
 *
 * Usage: npm run build && node packages/headless/eval/round-trip.mjs [--keep]
 * Exit code 1 if a target is missed.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const cli = join(here, '..', 'dist', 'cli.js');
const rendersDir = join(repo, 'examples', 'renders');
if (!existsSync(cli)) {
  console.error(`Missing ${cli}: run "npm run build" first.`);
  process.exit(2);
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'bbmcp-eval-')));
const client = new Client({ name: 'round-trip-eval', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, '--root', root], stderr: 'pipe' }));
const protocol = client.getNegotiatedProtocolVersion();

/** Counts calls per task; fails loudly on a tool error. */
function counter() {
  const calls = [];
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    calls.push({ name, ok: !res.isError, images: (res.content ?? []).filter((c) => c.type === 'image').length });
    if (res.isError) throw new Error(`${name} failed: ${res.content?.[0]?.text}`);
    return res;
  };
  return { calls, call };
}

/** Review-only calls (renders for people), not part of any task count. */
async function saveRender(file, name, args = {}) {
  const res = await client.callTool({ name: 'model_render', arguments: { file, ...args } });
  if (res.isError) throw new Error(`render ${file}: ${res.content?.[0]?.text}`);
  const img = res.content.find((c) => c.type === 'image');
  mkdirSync(rendersDir, { recursive: true });
  writeFileSync(join(rendersDir, name), Buffer.from(img.data, 'base64'));
  return join('examples', 'renders', name);
}

const text = (res) => (res.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const report = { protocol, tasks: {}, renders: [] };

// ------------------------------------------------------------------ task 1: lantern (<= 4 calls)
{
  const { calls, call } = counter();
  const file = 'lantern.bbmodel';
  // 1. A 16x16 Java block with one embedded 16x16 texture ("lantern").
  await call('model_create', { file, template: 'java_block', texture_size: 16 });
  // 2. Paint the texture: two hue-shifted ramps, then exact pixel rows. Layout (texture px):
  //    body side 0,0-6,7 | body top/bottom 0,7-6,13 | cap side 6,0-10,2 | cap top 6,2-10,6 | handle 10,0-13,2
  const rows = [
    'kddddklmmdmlm',
    'dyyoodmddkk.k',
    'dyoordlmmd',
    'doorrdmkkd',
    'dorrrdmkkd',
    'drrrrddddk',
    'kddddk',
    'kddddk',
    'dmmmmd',
    'dmllmd',
    'dmllmd',
    'dmmmmd',
    'kddddk',
  ];
  await call('texture_edit', {
    file,
    ops: [
      { op: 'ramp', as: 'iron', base: '#4a4f5c', tones: 4 },
      { op: 'ramp', as: 'glow', base: '#f0a040', tones: 4, hue_shift: 20 },
      { op: 'fill', color: 'transparent' },
      {
        op: 'pixels',
        palette: { k: '$iron.0', d: '$iron.1', m: '$iron.2', l: '$iron.3', r: '$glow.1', o: '$glow.2', y: '$glow.3' },
        rows,
      },
    ],
  });
  // 3. Geometry with explicit per-face UVs on the painted regions; validate:true (default) lints
  //    every touched element against the Java rules (bounds, rotation, textures, z-fighting...).
  const side = { uv: [0, 0, 6, 7] }, plate = { uv: [0, 7, 6, 13] }, capSide = { uv: [6, 0, 10, 2] }, capTop = { uv: [6, 2, 10, 6] };
  const handle = { uv: [10, 0, 13, 2] }, none = { texture: null };
  const edit = await call('model_edit', {
    file,
    ops: [
      { op: 'delete', target: 'block' },
      {
        op: 'add_tree',
        nodes: [
          {
            group: 'lantern',
            origin: [8, 8, 8],
            children: [
              { cube: 'body', from: [5, 0, 5], to: [11, 7, 11], texture: 'lantern', faces: { north: side, south: side, east: side, west: side, up: plate, down: plate } },
              { cube: 'cap', from: [6, 7, 6], to: [10, 9, 10], texture: 'lantern', faces: { north: capSide, south: capSide, east: capSide, west: capSide, up: capTop, down: capTop } },
              { cube: 'handle_a', from: [6.5, 9, 8], to: [9.5, 11, 8], origin: [8, 10, 8], rotation: [0, 45, 0], texture: 'lantern', faces: { north: handle, south: handle, east: none, west: none, up: none, down: none } },
              { cube: 'handle_b', from: [8, 9, 6.5], to: [8, 11, 9.5], origin: [8, 10, 8], rotation: [0, 45, 0], texture: 'lantern', faces: { east: handle, west: handle, north: none, south: none, up: none, down: none } },
            ],
          },
        ],
      },
    ],
  });
  const editOut = edit.structuredContent;
  // 4. Export Java block JSON + PNG inside the root.
  const exp = await call('model_convert', { file, format: 'java_block' });
  report.tasks.lantern = {
    calls: calls.map((c) => c.name),
    count: calls.length,
    target: 4,
    validation_counted: "edit-time lints of model_edit (full model_validate below is not counted)",
    edit_lints: editOut.lints,
    edit_warnings: editOut.warnings.map((w) => `${w.severity} ${w.rule} ${w.path ?? ''}`),
    edit_image: calls.find((c) => c.name === 'model_edit').images > 0,
    exported: exp.structuredContent.written.map((w) => w.path),
    lossy: exp.structuredContent.lossy,
  };
  // Not counted: a full model_validate for the record.
  const v = await client.callTool({ name: 'model_validate', arguments: { file } });
  report.tasks.lantern.full_validate = { ok: v.structuredContent.ok, counts: v.structuredContent.counts, issues: v.structuredContent.issues.map((i) => `${i.severity} ${i.rule} ${i.path ?? ''}`) };
  report.renders.push(await saveRender(file, 'lantern_sheet.png'));
  report.renders.push(await saveRender(file, 'lantern_iso.png', { views: ['iso'], layout: 'single', size: 512 }));
}

// ------------------------------------------------------------------ task 2: quadruped (<= 3 model_edit)
{
  const { calls, call } = counter();
  const file = 'quadruped.bbmodel';
  /** The spec an agent would receive (px, Bedrock entity, faces north = -Z). */
  const spec = {
    body: { size: [8, 7, 14], height: 7 },
    head: { size: [7, 7, 6], snout: [4, 3, 3], ears: [2, 2, 1] },
    legs: { size: [3, 7, 3], inset: 0, front_z: -6, back_z: 3 },
    tail: { size: [2, 2, 6], lift: 30 },
  };
  const tex = 'quadruped';
  const [bw, bh, bd] = spec.body.size, y0 = spec.body.height;
  const [hw, hh, hd] = spec.head.size, [sw, sh, sd] = spec.head.snout, [ew, eh, ed] = spec.head.ears;
  const [lw, lh, ld] = spec.legs.size;
  const [tw, th, tdp] = spec.tail.size;
  const lx = -bw / 2 + spec.legs.inset; // legs at the body corners, a gap between left and right
  await call('model_create', { file, template: 'bedrock_entity', texture_size: 64 });
  const edit = await call('model_edit', {
    file,
    ops: [
      {
        op: 'add_tree',
        parent: 'root',
        mirror: 'x',
        nodes: [
          { group: 'body', as: 'body', origin: [0, y0 + bh / 2, 0], children: [{ cube: 'torso', from: [-bw / 2, y0, -bd / 2], to: [bw / 2, y0 + bh, bd / 2], texture: tex }] },
          {
            group: 'head',
            as: 'head',
            origin: [0, y0 + bh - 1, -bd / 2],
            children: [
              { cube: 'skull', from: [-hw / 2, y0 + bh - 3, -bd / 2 - hd + 1], to: [hw / 2, y0 + bh - 3 + hh, -bd / 2 + 1], texture: tex },
              { cube: 'snout', from: [-sw / 2, y0 + bh - 3, -bd / 2 - hd + 1 - sd], to: [sw / 2, y0 + bh - 3 + sh, -bd / 2 - hd + 1], texture: tex },
              { cube: 'ear', from: [-hw / 2, y0 + bh - 3 + hh, -bd / 2 - 2], to: [-hw / 2 + ew, y0 + bh - 3 + hh + eh, -bd / 2 - 2 + ed], texture: tex },
            ],
          },
          { group: 'leg_front', as: 'leg_front', origin: [lx + lw / 2, lh, spec.legs.front_z + ld / 2], children: [{ cube: 'leg_front', from: [lx, 0, spec.legs.front_z], to: [lx + lw, lh, spec.legs.front_z + ld], texture: tex }] },
          { group: 'leg_back', as: 'leg_back', origin: [lx + lw / 2, lh, spec.legs.back_z + ld / 2], children: [{ cube: 'leg_back', from: [lx, 0, spec.legs.back_z], to: [lx + lw, lh, spec.legs.back_z + ld], texture: tex }] },
          { group: 'tail', as: 'tail', origin: [0, y0 + bh - 2, bd / 2], rotation: [-spec.tail.lift, 0, 0], children: [{ cube: 'tail', from: [-tw / 2, y0 + bh - 2 - th, bd / 2], to: [tw / 2, y0 + bh - 2, bd / 2 + tdp], texture: tex }] },
        ],
      },
    ],
  });
  await call('texture_edit', {
    file,
    ops: [
      { op: 'ramp', as: 'fur', base: '#c8763a', tones: 4 },
      { op: 'fill', color: '$fur.2' },
    ],
  });
  const val = await call('model_validate', { file });
  const fixes = val.structuredContent.issues.flatMap((i) => i.suggested_ops ?? []);
  let fixEdit;
  if (fixes.length) fixEdit = await call('model_edit', { file, ops: fixes });
  const editCalls = calls.filter((c) => c.name === 'model_edit');
  report.tasks.quadruped = {
    calls: calls.map((c) => c.name),
    model_edit_calls: editCalls.length,
    target: 3,
    created: edit.structuredContent.created,
    bounds: edit.structuredContent.bounds,
    validate: { ok: val.structuredContent.ok, counts: val.structuredContent.counts, issues: val.structuredContent.issues.map((i) => `${i.severity} ${i.rule} ${i.path ?? ''}`) },
    applied_fixes: fixes.length,
    edit_images: editCalls.map((c) => c.images),
    fix_result: fixEdit ? text(fixEdit).split('\n')[0] : undefined,
  };
  report.renders.push(await saveRender(file, 'quadruped_sheet.png'));
  report.renders.push(await saveRender(file, 'quadruped_iso.png', { views: ['iso'], layout: 'single', size: 512 }));
  report.renders.push(await saveRender(file, 'quadruped_silhouette.png', { views: ['front', 'right', 'top', 'iso'], silhouette: true }));
}

// ------------------------------------------------------------------ task 4: walk cycle (1 animation_edit)
{
  const { calls, call } = counter();
  const file = 'quadruped.bbmodel';
  // Diagonal legs move together; the other pair is half a cycle later. Bones are the groups built
  // by task 2 (add_tree mirror names the leg groups and their cubes alike: "bone" means the group).
  const swing = [{ time: 0, value: [25, 0, 0] }, { time: 0.5, value: [-25, 0, 0] }, { time: 1, value: [25, 0, 0] }];
  const anim = await call('animation_edit', {
    file,
    ops: [
      { op: 'create_animation', name: 'animation.quadruped.walk', loop: 'loop', length: 1 },
      { op: 'set_keyframes', bone: 'leg_front_l', rotation: swing },
      { op: 'copy_keyframes', from: 'leg_front_l', to: 'leg_back_r' },
      { op: 'copy_keyframes', from: 'leg_front_l', to: ['leg_front_r', 'leg_back_l'], offset: 0.5 },
      {
        op: 'set_keyframes',
        bone: 'body',
        interpolation: 'catmullrom',
        position: [0, 0.25, 0.5, 0.75, 1].map((time, i) => ({ time, value: [0, i % 2 ? 0.5 : 0, 0] })),
      },
      { op: 'set_keyframes', bone: 'tail', interpolation: 'catmullrom', rotation: [{ time: 0, value: [0, -12, 0] }, { time: 0.5, value: [0, 12, 0] }, { time: 1, value: [0, -12, 0] }] },
      { op: 'set_keyframes', bone: 'head', rotation: [{ time: 0, value: ['math.sin(query.anim_time * 720) * 3', 0, 0] }] },
    ],
  });
  const out = anim.structuredContent;
  const val = await client.callTool({ name: 'model_validate', arguments: { file, rules: ['lint.anim_empty', 'lint.anim_target_missing', 'lint.anim_keyframe_time', 'lint.anim_non_finite', 'lint.anim_duplicate_keyframe'] } });
  const exp = await client.callTool({ name: 'model_convert', arguments: { file, format: 'bedrock_animation', inline: true } });
  const walk = exp.structuredContent?.json?.animations?.['animation.quadruped.walk'];
  report.tasks.walk = {
    calls: calls.map((c) => c.name),
    animation_edit_calls: calls.filter((c) => c.name === 'animation_edit').length,
    target: 1,
    frames_image: calls[0].images > 0,
    animations: out.animations.map((a) => ({ name: a.name, loop: a.loop, length: a.length, keyframes: a.keyframes, bones: a.bones })),
    tracks: out.animations[0]?.tracks.split('\n'),
    warnings: out.warnings.map((w) => `${w.severity} ${w.rule}: ${w.message}`),
    anim_lints: val.structuredContent.issues.map((i) => `${i.severity} ${i.rule} ${i.path ?? ''}`),
    exported_bones: walk ? Object.keys(walk.bones ?? {}) : [],
  };
  report.renders.push(await saveRender(file, 'quadruped_walk_frames.png', { animation: 'walk', time: [0, 0.25, 0.5, 0.75] }));
  report.renders.push(await saveRender(file, 'quadruped_walk_side.png', { animation: 'walk', time: [0, 0.25, 0.5, 0.75], views: ['right'] }));
}

await client.close();
if (!process.argv.includes('--keep')) rmSync(root, { recursive: true, force: true });
else report.root = root;

const lantern = report.tasks.lantern, quad = report.tasks.quadruped, walk = report.tasks.walk;
const everyEditHasImage = lantern.edit_image && quad.edit_images.every((n) => n > 0);
report.pass = {
  lantern_calls: lantern.count <= lantern.target,
  quadruped_edits: quad.model_edit_calls <= quad.target,
  every_edit_has_image: everyEditHasImage,
  walk_cycle: walk.animation_edit_calls <= walk.target && walk.frames_image && walk.anim_lints.length === 0 && walk.exported_bones.length === 7,
};
console.log(JSON.stringify(report, null, 2));
process.exitCode = Object.values(report.pass).every(Boolean) ? 0 : 1;
