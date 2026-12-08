/**
 * The animation op language (`animation_edit.ops`), a discriminated union on "op".
 * Semantics are specified here (descriptions) and implemented by core/src/animate.
 *
 * Units: times in seconds; rotation values are degrees ADDED to the bone's rest rotation (Euler
 * ZYX around its pivot, the convention of model_edit); position values are px offsets from the
 * rest position; scale values are factors around the pivot (1 = rest size). Values are stored the
 * way Blockbench 5 stores them (bbmodel 5.0 "display space"), so what model_render shows is what
 * Blockbench plays.
 */
import * as z from 'zod';
import { LIMITS, NodeRef, NodeRefs, strict, zName } from './common.js';

/** Bone channels, in Blockbench's order. */
export const ANIMATION_CHANNELS = ['rotation', 'position', 'scale'] as const;
export type AnimationChannel = (typeof ANIMATION_CHANNELS)[number];

const Seconds = z.number().min(0).max(LIMITS.maxAnimationLength);

export const AnimationRef = z
  .string()
  .min(1)
  .max(LIMITS.maxNameLength)
  .describe('Animation name ("walk" also matches a Bedrock name like "animation.fox.walk"), or "#id".')
  .meta({ id: 'AnimationRef' });

export const LoopMode = z
  .enum(['once', 'loop', 'hold'])
  .describe('once: plays once, then the rest pose; loop: repeats; hold: stays on the last frame.')
  .meta({ id: 'LoopMode' });

export const Interpolation = z
  .enum(['linear', 'catmullrom', 'step'])
  .describe('linear; catmullrom: smooth curve through the keyframes; step: holds the value until the next keyframe.')
  .meta({ id: 'Interpolation' });

const AxisValue = z.union([z.number(), z.string().min(1).max(LIMITS.maxMolangLength)]);

export const KeyValue = z
  .union([z.tuple([AxisValue, AxisValue, AxisValue]), AxisValue])
  .describe('[x, y, z]: numbers or Molang strings ("math.sin(query.anim_time * 360) * 10"). One value = all three axes (uniform scale).')
  .meta({ id: 'KeyValue' });

export const KeyframeSpec = strict
  .object({
    time: Seconds.describe('Seconds from the start; snapped to the animation frame rate (1/snapping s).'),
    value: KeyValue,
    post: KeyValue.optional().describe('Value right after "time" (a jump): "value" ends the segment before, "post" starts the next one.'),
    interpolation: Interpolation.optional().describe('Default: the op interpolation.'),
  })
  .meta({ id: 'Keyframe' });

const Track = z.array(KeyframeSpec).min(1).max(LIMITS.maxKeyframesPerTrack);

export const ChannelSel = z
  .union([z.enum(ANIMATION_CHANNELS), z.array(z.enum(ANIMATION_CHANNELS)).min(1)])
  .describe('rotation, position, scale, or a list. Default: all three.')
  .meta({ id: 'ChannelSelection' });

const Target = AnimationRef.optional().describe('Default: the tool-level "animation", else the one created earlier in the batch, else the only one.');
const Snapping = z.number().int().min(10).max(500).describe('Frame rate in fps: keyframe times snap to 1/snapping s. Default 24; 20 = Minecraft ticks.');

// ------------------------------------------------------------------ animations

export const CreateAnimationOp = strict
  .object({
    op: z.literal('create_animation'),
    name: zName.describe('Unique name. Bedrock entities usually use "animation.<model>.<action>".'),
    loop: LoopMode.optional().describe('Default "loop" (with copy_from: the copied loop mode).'),
    length: Seconds.optional().describe('Seconds. Default: the time of the last keyframe once the batch is done.'),
    snapping: Snapping.optional(),
    override: z.boolean().optional().describe('Bedrock override_previous_animation. Default false.'),
    copy_from: AnimationRef.optional().describe('Start as a copy of this animation (keyframes and settings).'),
  })
  .describe('Create an animation. Later ops of the batch address it by default.');

export const UpdateAnimationOp = strict
  .object({
    op: z.literal('update_animation'),
    animation: Target,
    set: strict
      .object({ name: zName, loop: LoopMode, length: Seconds, snapping: Snapping, override: z.boolean() })
      .partial()
      .describe('New values. A length shorter than the last keyframe is raised to it (as Blockbench does).'),
  })
  .describe('Rename an animation or change its loop mode, length, frame rate or override flag.');

export const DeleteAnimationOp = strict.object({ op: z.literal('delete_animation'), animation: AnimationRef }).describe('Delete an animation.');

// ------------------------------------------------------------------ keyframes

export const SetKeyframesOp = strict
  .object({
    op: z.literal('set_keyframes'),
    animation: Target,
    bone: NodeRef.describe('The group (bone) to animate.'),
    rotation: Track.optional().describe('Degrees added to the rest rotation (Euler, around the pivot).'),
    position: Track.optional().describe('Px offset from the rest position.'),
    scale: Track.optional().describe('Factor around the pivot (1 = rest size).'),
    interpolation: Interpolation.default('linear'),
    replace: z.boolean().default(false).describe('Clear the given channels of the bone first. Default: a keyframe at the same time is replaced, the others are kept.'),
  })
  .superRefine((v, ctx) => {
    if (!v.rotation && !v.position && !v.scale) ctx.addIssue({ code: 'custom', message: 'Give at least one of "rotation", "position", "scale".' });
  })
  .describe('Add or replace keyframes of one bone, per channel.');

export const RemoveKeyframesOp = strict
  .object({
    op: z.literal('remove_keyframes'),
    animation: Target,
    bone: NodeRefs.optional().describe('Default: every bone.'),
    channel: ChannelSel.optional(),
    times: z.array(Seconds).min(1).optional().describe('Only keyframes at these times (snapped like set_keyframes). Default: all.'),
  })
  .describe('Remove keyframes (of some bones, channels or times).');

export const CopyKeyframesOp = strict
  .object({
    op: z.literal('copy_keyframes'),
    animation: Target,
    from: NodeRef.describe('Source bone.'),
    to: NodeRefs.describe('Target bones; the copied channels replace theirs.'),
    from_animation: AnimationRef.optional().describe('Source animation. Default: the target animation.'),
    channel: ChannelSel.optional(),
    offset: z
      .number()
      .min(-LIMITS.maxAnimationLength)
      .max(LIMITS.maxAnimationLength)
      .default(0)
      .describe('Seconds added to every time. In a loop animation times wrap around the length: half the length gives the opposite phase of a walk cycle.'),
    mirror: z.boolean().default(false).describe('Mirror left/right (across X): rotation Y and Z and position X are negated.'),
  })
  .describe('Copy the keyframes of one bone to others, shifted in time and/or mirrored (legs of a walk cycle).');

// ------------------------------------------------------------------ union

export const AnimationOp = z.discriminatedUnion('op', [
  CreateAnimationOp,
  UpdateAnimationOp,
  DeleteAnimationOp,
  SetKeyframesOp,
  RemoveKeyframesOp,
  CopyKeyframesOp,
]);

export type AnimationOpT = z.infer<typeof AnimationOp>;
export type AnimationOpName = AnimationOpT['op'];
export type KeyframeSpecT = z.infer<typeof KeyframeSpec>;
export type KeyValueT = z.infer<typeof KeyValue>;
export const ANIMATION_OP_NAMES = AnimationOp.options.map((o) => o.shape.op.value) as AnimationOpName[];
