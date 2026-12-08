# Animation recipes

Tool: `animation_edit` (ops in [tools.md](tools.md#animation-ops-animation_editops)). Bones are
groups; values add to the rest pose. Axes: +Y up, the model faces north (-Z).

- `rotation` [x, y, z] in degrees around the bone pivot. **x** pitches (a leg swings forward and
  back, a head nods), **y** turns left/right (head shake, tail wag), **z** rolls (a wing flaps, a
  body sways side to side). Positive x tips the bottom of a hanging limb toward north (forward).
- `position` [x, y, z] in px (16 px = 1 block); `scale` factors around the pivot.
- A pivot not at the joint makes a limb slide instead of swing: fix it with `model_edit set_pivot`
  before animating (hip = top of the leg, neck = back of the head, tail base, wing root).

## Before keying

1. `model_inspect` (outline): bone names and pivots (`@x,y,z` on group lines).
2. Pick `length` and `loop`: cycles `loop` (walk 1 s, run 0.5-0.6 s, idle 2-4 s, fly 0.5-1 s);
   one-shots `once` (attack 0.4-0.8 s, hurt 0.3 s) or `hold` (death: stays on the last frame).
3. Keep amplitudes small for blocky models; the motion reads from the silhouette.

## Walk cycle (quadruped)

- Legs: rotation x ±20..30°, keys at 0, L/2, L (first = last). Diagonal pairs move together:
  key `leg_front_l`, `copy_keyframes` to `leg_back_r` (offset 0), then to `leg_front_r` and
  `leg_back_l` with `offset: L/2`.
- Body: position y +0.5 px at L/4 and 3L/4 (two bobs per cycle), `catmullrom`.
- Head: small counter-nod, rotation x ±2..4° (or Molang `"math.sin(query.anim_time * 720) * 3"`).
- Tail: rotation y ±10..15°, keys at 0, L/2, L, `catmullrom`; a tail tip bone lags: copy the tail
  keys to it with a small `offset` (L/8).

Biped: arms swing opposite to the legs on the same side: key `leg_l`, copy to `arm_r` (offset 0)
and to `leg_r`, `arm_l` (`offset: L/2`); arms ±15..25°.

## Idle

- Breathing: body `scale` keys `1` → `1.03` → `1` (or position y +0.3 px), `catmullrom`, 2-3 s.
- Look around: head rotation y 0 → 15 → 0 → -15 → 0 over 4 s, `catmullrom`; ears/antennae
  rotation z ±5° lagging the head (`offset` L/8).
- Blink: a lid bone `scale` y 1 → 0.1 → 1 within 0.15 s, `step` or linear, once per idle.

## Attack (once)

- Anticipation then strike then recover: head or arm rotation x 0 (0 s) → -20 (0.15 s, wind-up)
  → 35 (0.25 s, strike) → 0 (0.6 s). Use `linear` for the strike, `catmullrom` for the recovery.
- Body lunge: position z -1.5 px at the strike (north = forward).

## Fly / swim

- Wings: rotation z ±30..45° (left and right opposite: `copy_keyframes` with `mirror: true`),
  0.5 s loop; body bob y ±1 px half a cycle later.
- Fish tail: rotation y ±20°, each segment lagging the previous (`offset` L/8 per segment).

## Check

- The returned 4 frames (iso) show the poses at 0, L/4, L/2, 3L/4 (loop) or 0, L/3, 2L/3, L.
- `model_render {animation, time: [...], views: ["right"]}` is the clearest view for walks;
  `["front"]` for wings and sways.
- `model_validate` runs the `lint.anim_*` rules; `model_convert {format: "bedrock_animation"}`
  exports.
