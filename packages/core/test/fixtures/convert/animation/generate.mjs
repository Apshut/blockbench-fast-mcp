// Regenerates creature_animated.bbmodel: the bedrock_creature fixture with hand-authored walk, idle
// and attack animations stored the way Blockbench 5.x saves them (Animation.getUndoCopy(.., true):
// data point values as strings, animators keyed by group uuid, "effects" animator last).
// Usage: node packages/core/test/fixtures/convert/animation/generate.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(readFileSync(join(here, '..', '..', 'bedrock_creature.bbmodel'), 'utf8'));

let n = 0;
const uuid = () => {
  n++;
  const h = n.toString(16).padStart(12, '0');
  return `a0a0a0a0-0000-4000-8000-${h}`;
};
const group = (name) => model.groups.find((g) => g.name === name).uuid;
const v = (x, y, z) => ({ x: String(x), y: String(y), z: String(z) });
const kf = (channel, time, points, interpolation = 'linear', extra = {}) => {
  const k = { channel, data_points: points, uuid: uuid(), time, color: -1 };
  if (channel === 'scale') k.uniform = extra.uniform ?? false;
  k.interpolation = interpolation;
  return k;
};
const bone = (name, keyframes) => [group(name), { name, type: 'bone', rotation_global: false, keyframes }];
const animation = (props, animators) => ({
  uuid: uuid(),
  name: props.name,
  loop: props.loop,
  override: props.override ?? false,
  length: props.length,
  snapping: 24,
  selected: false,
  saved: false,
  path: '',
  scope: 0,
  anim_time_update: props.anim_time_update ?? '',
  blend_weight: props.blend_weight ?? '',
  start_delay: props.start_delay ?? '',
  loop_delay: props.loop_delay ?? '',
  animators: Object.fromEntries(animators),
});

const walk = animation({ name: 'animation.creature.walk', loop: 'loop', length: 1 }, [
  bone('leg_front_left', [
    kf('rotation', 0, [v(30, 0, 0)]),
    kf('rotation', 0.5, [v(-30, 0, 0)]),
    kf('rotation', 1, [v(30, 0, 0)]),
  ]),
  bone('leg_front_right', [
    kf('rotation', 0, [v(-30, 0, 0)]),
    kf('rotation', 0.5, [v(30, 0, 0)]),
    kf('rotation', 1, [v(-30, 0, 0)]),
  ]),
  bone('body', [
    kf('position', 0, [v(0, 0, 0)], 'catmullrom'),
    kf('position', 0.25, [v(0.2, 0.5, 0)], 'catmullrom'),
    kf('position', 0.5, [v(0, 0, 0)], 'catmullrom'),
    kf('position', 0.75, [v(-0.2, 0.5, 0)], 'catmullrom'),
    kf('position', 1, [v(0, 0, 0)], 'catmullrom'),
  ]),
  bone('head', [
    kf('rotation', 0, [v(2, 'math.sin(query.anim_time * 360) * 5', 0)]),
    kf('position', 0, [v(0, 0, 0)], 'step'),
    kf('position', 0.5, [v(0, 1, 0)], 'step'),
  ]),
  ['effects', {
    name: 'Effects',
    type: 'effect',
    keyframes: [
      kf('sound', 0, [{ effect: 'mob.creature.step', locator: '', file: '' }]),
      kf('timeline', 0.5, [{ script: 'v.step = 1' }]),
    ],
  }],
]);

const idle = animation(
  { name: 'animation.creature.idle', loop: 'loop', length: 2, anim_time_update: 'query.anim_time + query.delta_time', blend_weight: '0.5' },
  [
    bone('body', [
      kf('scale', 0, [v(1, 1, 1)], 'linear', { uniform: true }),
      kf('scale', 1, [v(1.05, 1.05, 1.05)], 'linear', { uniform: true }),
      kf('scale', 2, [v(1, 1, 1)], 'linear', { uniform: true }),
    ]),
    bone('head', [
      kf('rotation', 0.5, [v(5, 10, 0)], 'catmullrom'),
      kf('rotation', 1.5, [v(-5, -10, 0)], 'catmullrom'),
    ]),
    bone('root', [kf('rotation', 0, [v(0, 10, 0)])]),
    bone('leg_back_left', [kf('scale', 0, [v(1.1, 1.1, 1.1)], 'linear', { uniform: true })]),
  ],
);

const attack = animation(
  { name: 'animation.creature.attack', loop: 'hold', length: 0.5, override: true, start_delay: '0.1' },
  [
    bone('head', [
      kf('rotation', 0, [v(0, 0, 0)]),
      kf('rotation', 0.25, [v(-20, 0, 0), v(10, 0, 0)]),
      kf('rotation', 0.5, [v(0, 0, 0)]),
    ]),
  ],
);

model.animations = [walk, idle, attack];
writeFileSync(join(here, 'creature_animated.bbmodel'), JSON.stringify(model, null, '\t') + '\n');
