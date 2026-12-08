# animate/

Animation authoring (`animation_edit`) and pose evaluation (posed renders). Decisions:
`docs/DECISIONS.md`, section "Animation authoring" (D-ANIM-TOOL ... D-ANIM-WEBGL).

| File | Exports | What |
|---|---|---|
| `ops.ts` | `applyAnimationOps`, `buildAnimationEditOutput` | Atomic batch of animation ops on the stored `animations[]` (Blockbench 5 bbmodel layout). |
| `pose.ts` | `evaluatePose`, `poseFrames`, `interpolateChannel`, `animationTime`, `previewTimes`, `resolveAnimation`, `findAnimationIndex`, `animationId` | Bone offsets of an animation at a time, ported from Blockbench 5.2.4's preview. |
| `tracks.ts` | `formatTracks`, `tracksText`, `infoOf`, `animationInfo`, `animationInfos` | Compact keyframe text ("tracks") and result entries. |
| `molang-eval.ts` | `evalMolang`, `checkMolang` | Small Molang evaluator for previews (no `eval`). |

## Storage (ops.ts)

The layout Blockbench saves (`Animation.getUndoCopy(.., true)`), the same as the Bedrock
animation import writes:

- animation: `uuid, name, loop, override, length, snapping, selected, saved, path, scope,
  anim_time_update, blend_weight, start_delay, loop_delay, animators`;
- `animators` keyed by group uuid: `{name, type: "bone", rotation_global, keyframes}`; animators
  without keyframes are dropped;
- keyframe: `{channel, data_points: [{x, y, z}], uuid, time, color: -1, uniform (scale only),
  interpolation}`, values as strings (numbers written like `Merge.molang`), grouped by channel
  (rotation, position, scale).

Times snap to the animation frame rate (`Timeline.snapTime`); a keyframe of the same channel
within 0.0001 s is replaced and keeps its uuid (`Keyframe.replaceOthers`); after the batch an
edited animation's length is raised to its last keyframe (`Animation.setLength`). Every adjustment
is reported as an `anim.adjusted` warning. `set_keyframes` and `remove_keyframes` address a stored
keyframe by its raw time (0.0001 s) or by the frame both times snap to, so keyframes stored off
the grid (snapping changed later, imported times like 0.333) are reached by the time shown;
`set_keyframes` replaces every keyframe it matches. A requested time that reaches several stored
keyframes of a channel (one frame) is reported, for `remove_keyframes` too.

`copy_keyframes` with an offset rewrites `query.anim_time` in copied Molang values to the source's
time: `math.mod(query.anim_time + L - offset, L)` in loop animations (L = the length),
`(query.anim_time - offset)` otherwise. The keyframe rebuilt at 0 (and L) of a closed loop holds
the source value there: a number for numbers and constant Molang, and, for other Molang on a
linear segment, the expression `A + (B - A) * ratio` of the segment's two shifted values, which
splits the segment exactly. On catmullrom, bezier or step segments, or with Molang statements, it
holds the number evaluated there (exact at the boundary only) and a warning says so;
`query.life_time` is not shifted (warned too). The rebuilt keyframe at 0 takes the interpolation
of the source keyframe that opens the segment it falls in (a step segment keeps holding). A closed
track that does not return to its start value (a 0 -> 360 spin) jumps where the source wraps: the
copy of the start keyframe gets two data points (pre = the value at L, post = the value at 0); on a
catmullrom keyframe that is warned (the curve and the Bedrock export cannot follow it). Models saved before bbmodel 5.0 are refused (their
keyframes use the old axis convention), and so are formats without an Animate mode.

## Poses (pose.ts)

Ported from Blockbench 5.2.4 (commit a9603c8f): `BoneAnimator.interpolate` (before/after search
with a 1/1200 s tolerance, step, the data point used on each side of a keyframe, catmullrom
neighbours wrapping in loop animations with 3+ keyframes, bezier), `Keyframe.getLerp`,
`getCatmullromLerp` over three.js r129 `SplineCurve`, `getBezierLerp` (shared with the exporter as
`bezierLerpWith`), `Animation.time` (loop wraps `((T - 0.001) % length) + 0.001`, hold clamps),
`stackAnimations` (a "once" animation past its length shows the rest pose; `blend_weight`), and
`displayRotation / displayPosition / displayScale` (Euler degrees and px added to the bone,
scale multiplied; no axis negation in bbmodel 5.0 display space).

`ModelDoc.posed(pose)` turns the offsets into geometry: a read-only view sharing the stored model
whose `worldTransform` of a posed group is `parent ∘ T(origin + dp) ∘ R(rest + dr) ∘ S ∘ T(-origin)`
(the three.js bone chain written in absolute coordinates); `rotation_global` cancels the parent's
rotation.

Not reproduced (reported in render summaries where it applies): quaternion interpolation (an
option of generic-format animators; previewed with Euler interpolation), animators of null
objects, locators and armature bones (IK), effects, several animations playing at once, and
Molang names the evaluator does not know (they evaluate as 0, as unknown queries do in
Blockbench). Scripts over 4 000 characters or nested too deep for the stack evaluate as 0 too.
Lengths count every keyframe, including a trailing catmullrom one that Blockbench's
`getMaxLength` ignores (D-ANIM-STORE).
