/**
 * Animation authoring (animation_edit) and pose evaluation (posed renders). See ./README.md.
 * Reads and writes the bbmodel `animations[]` through convert/animation-data.ts (a documented
 * exception to "through index.ts only", like validate/).
 */
export { applyAnimationOps, buildAnimationEditOutput, type AnimationOpsOptions, type AnimationOpsResult } from './ops.js';
export {
  animationId,
  animationTime,
  evaluatePose,
  findAnimationIndex,
  interpolateChannel,
  poseFrames,
  previewTimes,
  resolveAnimation,
  type PoseFrame,
  type PoseResult,
} from './pose.js';
export { animationInfo, animationInfos, formatTracks, infoOf, tracksText } from './tracks.js';
export { checkMolang, evalMolang, type MolangContext } from './molang-eval.js';
