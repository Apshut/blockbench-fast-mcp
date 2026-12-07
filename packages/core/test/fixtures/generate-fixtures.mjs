// Regenerates the committed .bbmodel fixtures in this folder (deterministic output).
// Usage: node packages/core/test/fixtures/generate-fixtures.mjs
// The files mirror what Blockbench 5.x writes (format_version "5.0", top-level `groups`, outliner
// of uuid refs, tab-indented JSON, element/group/texture keys in Blockbench's order); see
// docs/SOURCES.md for the real-world samples they were modelled on.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const here = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- deterministic helpers
let seed = 12345;
function rnd() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed;
}
function uuid() {
  const h = () => rnd().toString(16).padStart(8, '0');
  const a = h(), b = h(), c = h(), d = h();
  return `${a}-${b.slice(0, 4)}-${b.slice(4, 8)}-${c.slice(0, 4)}-${c.slice(4, 8)}${d}`;
}
function vkey() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let s = '';
  for (let i = 0; i < 4; i++) s += chars[rnd() % chars.length];
  return s;
}
function png(width, height, painter) {
  const p = new PNG({ width, height });
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = painter(x, y);
      const i = (y * width + x) * 4;
      p.data[i] = r; p.data[i + 1] = g; p.data[i + 2] = b; p.data[i + 3] = a;
    }
  return 'data:image/png;base64,' + PNG.sync.write(p).toString('base64');
}
function texture(name, w, h, uvw, uvh, source, extra = {}) {
  return {
    name, path: '', folder: 'block', namespace: '', id: extra.id ?? '0', group: '',
    width: w, height: h, uv_width: uvw, uv_height: uvh,
    particle: extra.particle ?? false, use_as_default: false, layers_enabled: false, sync_to_project: '',
    render_mode: 'default', render_sides: 'auto', pbr_channel: 'color', fps: 7, frame_time: 1,
    frame_order_type: 'loop', frame_order: '', frame_interpolate: false,
    visible: true, internal: true, saved: true, uuid: uuid(), source,
  };
}
function javaCube(name, from, to, origin, faces, extra = {}) {
  const el = {
    name, box_uv: false, render_order: 'default', rescale: false, locked: false, shade: true,
    light_emission: 0, export: true, scope: 0, allow_mirror_modeling: true,
    from, to, autouv: 0, color: extra.color ?? 0,
  };
  if (extra.rotation) el.rotation = extra.rotation;
  el.origin = origin;
  el.faces = faces;
  el.type = 'cube';
  el.uuid = uuid();
  return el;
}
function group(name, origin, extra = {}) {
  return {
    uuid: uuid(), export: true, locked: false, origin, rotation: extra.rotation ?? [0, 0, 0],
    color: extra.color ?? 0, name, children: [], reset: false, shade: true, mirror_uv: false,
    selected: false, visibility: true, autouv: 0, isOpen: true, primary_selected: false,
    ...(extra.bedrock_binding !== undefined ? { bedrock_binding: extra.bedrock_binding } : {}),
  };
}
const node = (g, children) => ({ uuid: g.uuid, isOpen: true, children });
const write = (file, model) => {
  writeFileSync(join(here, file), JSON.stringify(model, null, '\t'));
  console.log('wrote', file);
};
const f6 = (fn) => Object.fromEntries(['north', 'east', 'south', 'west', 'up', 'down'].map((f) => [f, fn(f)]));

// ---------------------------------------------------------------- 1. Java block, 2 textures
{
  seed = 1001;
  const metal = texture('lantern.png', 16, 16, 16, 16, png(16, 16, (x, y) => {
    const edge = x === 0 || y === 0 || x === 15 || y === 15;
    const glow = x > 4 && x < 11 && y > 4 && y < 12;
    return edge ? [40, 40, 48, 255] : glow ? [255, 200, 90, 255] : [70, 72, 80, 255];
  }), { particle: true });
  const chain = texture('chain.png', 16, 16, 16, 16, png(16, 16, (x, y) => {
    const link = (x === 7 || x === 8) && y % 4 !== 3;
    return link ? [60, 62, 74, 255] : [0, 0, 0, 0];
  }), { id: '1' });
  const body = javaCube('body', [5, 0, 5], [11, 7, 11], [8, 8, 8], f6((f) =>
    f === 'up' || f === 'down' ? { uv: [0, 9, 6, 15], texture: 0 } : { uv: [0, 2, 6, 9], texture: 0 }), { color: 1 });
  const lid = javaCube('lid', [6, 7, 6], [10, 9, 10], [8, 8, 8], f6((f) =>
    f === 'up' || f === 'down' ? { uv: [0, 9, 4, 13], texture: 0 } : { uv: [0, 0, 4, 2], texture: 0 }));
  body.faces.down.cullface = 'down';
  const chainA = javaCube('chain_a', [6.5, 9, 8], [9.5, 16, 8], [8, 8, 8], {
    north: { uv: [16, 0, 13, 7], texture: 1 }, east: { uv: [0, 0, 0, 7], texture: null },
    south: { uv: [13, 0, 16, 7], texture: 1 }, west: { uv: [0, 0, 0, 7], texture: null },
    up: { uv: [0, 0, 0, 0], texture: null }, down: { uv: [0, 0, 0, 0], texture: null },
  }, { rotation: [0, 45, 0] });
  const chainB = javaCube('chain_b', [8, 9, 6.5], [8, 16, 9.5], [8, 8, 8], {
    north: { uv: [0, 0, 0, 7], texture: null }, east: { uv: [16, 0, 13, 7], texture: 1, rotation: 0 },
    south: { uv: [0, 0, 0, 7], texture: null }, west: { uv: [13, 0, 16, 7], texture: 1 },
    up: { uv: [0, 0, 0, 0], texture: null }, down: { uv: [0, 0, 0, 0], texture: null },
  }, { rotation: [0, 45, 0] });
  const gLantern = group('lantern', [8, 8, 8]);
  const gChain = group('chain', [8, 8, 8], { color: 2 });
  write('java_block_lantern.bbmodel', {
    meta: { format_version: '5.0', model_format: 'java_block', box_uv: false },
    name: 'lantern', parent: '', java_block_version: '1.21.11', ambientocclusion: true,
    front_gui_light: false, visible_box: [1, 1, 0], variable_placeholders: '', multi_file_ruleset: '',
    variable_placeholder_buttons: [], unhandled_root_fields: {},
    resolution: { width: 16, height: 16 },
    elements: [body, lid, chainA, chainB],
    groups: [gLantern, gChain],
    outliner: [node(gLantern, [body.uuid, lid.uuid, node(gChain, [chainA.uuid, chainB.uuid])])],
    textures: [metal, chain],
    display: {
      thirdperson_righthand: { rotation: [75, 45, 0], translation: [0, 2.5, 0], scale: [0.375, 0.375, 0.375] },
      gui: { rotation: [30, 225, 0], scale: [0.625, 0.625, 0.625] },
    },
  });
}

// ---------------------------------------------------------------- 2. Bedrock entity, box UV, nested bones
{
  seed = 2002;
  const tex = texture('creature.png', 64, 64, 64, 64, png(64, 64, (x, y) => {
    const n = (x * 7 + y * 13) % 5;
    return y < 32 ? [120 + n * 6, 90 + n * 4, 60, 255] : [200, 180 - n * 5, 150, 255];
  }), {});
  tex.folder = '';
  const boxFaces = (u, v, [w, h, d]) => ({
    north: { uv: [u + d, v + d, u + d + w, v + d + h], texture: 0 },
    east: { uv: [u, v + d, u + d, v + d + h], texture: 0 },
    south: { uv: [u + 2 * d + w, v + d, u + 2 * d + 2 * w, v + d + h], texture: 0 },
    west: { uv: [u + d + w, v + d, u + 2 * d + w, v + d + h], texture: 0 },
    up: { uv: [u + d + w, v + d, u + d, v], texture: 0 },
    down: { uv: [u + d + 2 * w, v, u + d + w, v + d], texture: 0 },
  });
  const bcube = (name, from, size, uvOffset, extra = {}) => {
    const to = from.map((v, i) => v + size[i]);
    const el = {
      name, box_uv: true, render_order: 'default', locked: false, allow_mirror_modeling: true,
      from, to, autouv: 0, color: extra.color ?? 0,
    };
    if (extra.mirror_uv) el.mirror_uv = true;
    if (extra.inflate) el.inflate = extra.inflate;
    if (extra.rotation) el.rotation = extra.rotation;
    el.origin = extra.origin ?? [0, 0, 0];
    el.uv_offset = uvOffset;
    el.faces = boxFaces(uvOffset[0], uvOffset[1], size);
    el.type = 'cube';
    el.uuid = uuid();
    return el;
  };
  const root = group('root', [0, 0, 0]);
  const body = group('body', [0, 10, 0]);
  const head = group('head', [0, 12, -6], { rotation: [10, 0, 0] });
  const legFL = group('leg_front_left', [3, 6, -5]);
  const legFR = group('leg_front_right', [-3, 6, -5]);
  const legBL = group('leg_back_left', [3, 6, 5]);
  const legBR = group('leg_back_right', [-3, 6, 5]);
  const torso = bcube('torso', [-4, 6, -7], [8, 6, 14], [0, 0], { origin: [0, 10, 0] });
  const skull = bcube('skull', [-3, 10, -12], [6, 6, 6], [0, 20], { origin: [0, 12, -6] });
  const snout = bcube('snout', [-1.5, 10, -14], [3, 3, 2], [24, 20], { origin: [0, 12, -6], inflate: 0.25 });
  const earL = bcube('ear_left', [2, 15, -9], [2, 2, 1], [30, 26], { origin: [3, 15, -9], rotation: [0, 0, -15] });
  const earR = bcube('ear_right', [-4, 15, -9], [2, 2, 1], [30, 26], { origin: [-3, 15, -9], rotation: [0, 0, 15], mirror_uv: true });
  const legs = [
    bcube('leg', [2, 0, -6], [2, 6, 2], [0, 40], { origin: [3, 6, -5] }),
    bcube('leg', [-4, 0, -6], [2, 6, 2], [0, 40], { origin: [-3, 6, -5], mirror_uv: true }),
    bcube('leg', [2, 0, 4], [2, 6, 2], [8, 40], { origin: [3, 6, 5] }),
    bcube('leg', [-4, 0, 4], [2, 6, 2], [8, 40], { origin: [-3, 6, 5], mirror_uv: true }),
  ];
  write('bedrock_creature.bbmodel', {
    meta: { format_version: '5.0', model_format: 'bedrock', box_uv: true },
    name: 'creature', model_identifier: 'creature', visible_box: [2, 2, 0.75],
    variable_placeholders: '', variable_placeholder_buttons: [], timeline_setups: [],
    unhandled_root_fields: {}, bedrock_animation_mode: 'entity',
    resolution: { width: 64, height: 64 },
    elements: [torso, skull, snout, earL, earR, ...legs],
    groups: [root, body, head, legFL, legFR, legBL, legBR],
    outliner: [node(root, [
      node(body, [torso.uuid, node(head, [skull.uuid, snout.uuid, earL.uuid, earR.uuid])]),
      node(legFL, [legs[0].uuid]), node(legFR, [legs[1].uuid]),
      node(legBL, [legs[2].uuid]), node(legBR, [legs[3].uuid]),
    ])],
    textures: [tex],
    animations: [{
      uuid: uuid(), name: 'animation.creature.walk', loop: 'loop', override: false, length: 1,
      snapping: 24, selected: false, saved: false, path: '', anim_time_update: '', blend_weight: '',
      start_delay: '', loop_delay: '',
      animators: {
        [legFL.uuid]: {
          name: 'leg_front_left', type: 'bone',
          keyframes: [
            { channel: 'rotation', data_points: [{ x: '30', y: '0', z: '0' }], uuid: uuid(), time: 0, color: -1, interpolation: 'linear' },
            { channel: 'rotation', data_points: [{ x: '-30', y: '0', z: '0' }], uuid: uuid(), time: 0.5, color: -1, interpolation: 'linear' },
          ],
        },
      },
    }],
  });
}

// ---------------------------------------------------------------- 3. Generic model with a mesh
{
  seed = 3003;
  const tex = texture('rock.png', 32, 32, 32, 32, png(32, 32, (x, y) => {
    const n = ((x * 31 + y * 17) ^ (x * y)) % 9;
    return [100 + n * 8, 100 + n * 7, 110 + n * 6, 255];
  }), {});
  tex.folder = '';
  // Square pyramid mesh: 4 base vertices + apex.
  const k = [vkey(), vkey(), vkey(), vkey(), vkey()];
  const vertices = {
    [k[0]]: [-6, 0, -6], [k[1]]: [6, 0, -6], [k[2]]: [6, 0, 6], [k[3]]: [-6, 0, 6], [k[4]]: [0, 10, 0],
  };
  const tri = (a, b, uvs) => ({
    uv: { [k[a]]: uvs[0], [k[b]]: uvs[1], [k[4]]: uvs[2] },
    vertices: [k[a], k[b], k[4]],
    texture: 0,
  });
  const faces = {
    [vkey()]: tri(1, 0, [[0, 16], [16, 16], [8, 0]]),
    [vkey()]: tri(2, 1, [[0, 16], [16, 16], [8, 0]]),
    [vkey()]: tri(3, 2, [[0, 16], [16, 16], [8, 0]]),
    [vkey()]: tri(0, 3, [[0, 16], [16, 16], [8, 0]]),
    [vkey()]: {
      uv: { [k[0]]: [16, 16], [k[1]]: [32, 16], [k[2]]: [32, 32], [k[3]]: [16, 32] },
      vertices: [k[0], k[1], k[2], k[3]],
      texture: 0,
    },
  };
  const mesh = {
    name: 'pyramid', color: 3, origin: [0, 4, 0], rotation: [0, 15, 0], export: true, visibility: true,
    locked: false, render_order: 'default', allow_mirror_modeling: true,
    vertices, faces, type: 'mesh', uuid: uuid(),
  };
  const base = {
    name: 'base', box_uv: false, render_order: 'default', locked: false, allow_mirror_modeling: true,
    from: [-8, 0, -8], to: [8, 4, 8], autouv: 0, color: 1, origin: [0, 0, 0],
    faces: f6((f) => ({ uv: f === 'up' || f === 'down' ? [0, 0, 16, 16] : [0, 0, 16, 4], texture: 0 })),
    type: 'cube', uuid: uuid(),
  };
  base.faces.down.texture = null;
  const locator = {
    name: 'tip', position: [0, 14, 0], rotation: [0, 0, 0], ignore_inherited_scale: false,
    export: true, visibility: true, locked: false, type: 'locator', uuid: uuid(),
  };
  const gStatue = group('statue', [0, 0, 0]);
  const gTop = group('top', [0, 4, 0], { rotation: [0, 0, 10] });
  write('generic_mesh.bbmodel', {
    meta: { format_version: '5.0', model_format: 'free', box_uv: false },
    name: 'statue', model_identifier: '', visible_box: [1, 1, 0], variable_placeholders: '',
    multi_file_ruleset: '', variable_placeholder_buttons: [], timeline_setups: [],
    unhandled_root_fields: {},
    resolution: { width: 32, height: 32 },
    elements: [base, mesh, locator],
    groups: [gStatue, gTop],
    outliner: [node(gStatue, [base.uuid, node(gTop, [mesh.uuid, locator.uuid])])],
    textures: [tex],
    collections: [{ name: 'Export set', export_codec: '', export_path: '', children: [gStatue.uuid], uuid: uuid(), visibility: true }],
  });
}

// ---------------------------------------------------------------- 4. Legacy (format 4.x) inline-group layout
{
  seed = 4004;
  const c1 = {
    name: 'post', box_uv: false, rescale: false, locked: false, render_order: 'default',
    from: [7, 0, 7], to: [9, 16, 9], autouv: 0, color: 0, origin: [8, 8, 8],
    faces: f6(() => ({ uv: [7, 0, 9, 16], texture: 0 })), type: 'cube', uuid: uuid(),
  };
  const c2 = { ...structuredClone(c1), name: 'post', from: [0, 6, 7], to: [7, 9, 9], uuid: uuid() };
  const inner = {
    name: 'arms', origin: [8, 8, 8], color: 0, uuid: uuid(), export: true, mirror_uv: false,
    isOpen: false, locked: false, visibility: true, autouv: 0, children: [c2.uuid],
  };
  write('legacy_inline_4x.bbmodel', {
    meta: { format_version: '4.10', model_format: 'java_block', box_uv: false },
    name: 'fence_bit', parent: '', ambientocclusion: true, front_gui_light: false,
    visible_box: [1, 1, 0], variable_placeholders: '', variable_placeholder_buttons: [],
    timeline_setups: [], unhandled_root_fields: {},
    resolution: { width: 16, height: 16 },
    elements: [c1, c2],
    outliner: [{
      name: 'fence', origin: [8, 8, 8], color: 2, uuid: uuid(), export: true, mirror_uv: false,
      isOpen: true, locked: false, visibility: true, autouv: 0, children: [c1.uuid, inner],
    }],
    textures: [texture('planks.png', 16, 16, 16, 16, png(16, 16, (x, y) => [150 + (y % 4) * 10, 110, 60, 255]))],
  });
}
