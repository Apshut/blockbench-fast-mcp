import type { IssueT } from '../contract/common.js';

export type RuleSet = 'java_block' | 'java_item' | 'bedrock_entity' | 'generic';

export interface RuleInfo {
  /** Stable id, e.g. "java.element_bounds", "lint.z_fighting", "lint.anim_empty". Prefix: java. / bedrock. / lint. */
  id: string;
  /** Rule sets it applies to. */
  sets: RuleSet[];
  /** Severity most issues of the rule carry (a rule may lower it for milder cases, see its description). */
  defaultSeverity: IssueT['severity'];
  description: string;
}

const JAVA: RuleSet[] = ['java_block', 'java_item'];
const BEDROCK: RuleSet[] = ['bedrock_entity'];
const ALL: RuleSet[] = ['java_block', 'java_item', 'bedrock_entity', 'generic'];

/**
 * All rules, in a fixed order. Ids are stable: agents may pass them in `rules` and tests pin them.
 * Severities: errors make the export wrong or rejected by the game; warnings are probable mistakes;
 * infos are hints. Lints that need the whole model (`unused_texture`, `texel_density`, `floating`,
 * `missing_symmetry`, `duplicate_name`) are not run by `lintNodes`.
 */
export const RULES: readonly RuleInfo[] = [
  { id: 'java.element_bounds', sets: JAVA, defaultSeverity: 'error', description: 'Cube from/to (inflate included) must stay within -16..32 px on every axis.' },
  { id: 'java.rotation_axes', sets: JAVA, defaultSeverity: 'error', description: 'Before Java 1.21.11 an element rotates around one axis only.' },
  { id: 'java.rotation_angle', sets: JAVA, defaultSeverity: 'error', description: 'Before 1.21.11 the angle is within -45..45 (and a multiple of 22.5 before 1.21.6).' },
  { id: 'java.mesh_not_supported', sets: JAVA, defaultSeverity: 'error', description: 'Java block/item models contain cubes only; meshes are dropped on export.' },
  { id: 'java.element_ignored', sets: JAVA, defaultSeverity: 'warning', description: 'Locators, null objects and other non-cube elements are ignored by the Java exporter.' },
  { id: 'java.group_rotation', sets: JAVA, defaultSeverity: 'warning', description: 'Java models have no group rotation; it is baked into the cubes on export when possible.' },
  { id: 'java.texture_ref', sets: JAVA, defaultSeverity: 'error', description: 'A face references a texture that does not exist in the model.' },
  { id: 'java.texture_id', sets: JAVA, defaultSeverity: 'warning', description: 'Texture variable ids must be unique and use letters, digits, "_", "-", "." or "/".' },
  { id: 'java.display_limits', sets: JAVA, defaultSeverity: 'warning', description: 'A display slot translation leaves -80..80 or a scale exceeds 4; the game clamps these silently.' },
  { id: 'java.particle_texture', sets: JAVA, defaultSeverity: 'info', description: 'No texture is marked as particle; break particles will use the missing texture.' },
  { id: 'java.texture_namespace', sets: JAVA, defaultSeverity: 'info', description: 'A texture with neither namespace nor folder is exported as a bare reference ("lantern"), which Minecraft reads as minecraft:lantern (textures/lantern.png), a file no pack ships.' },
  { id: 'bedrock.bone_name_unique', sets: BEDROCK, defaultSeverity: 'error', description: 'Bone names must be unique (case-insensitive); children refer to their parent by name.' },
  { id: 'bedrock.root_elements', sets: BEDROCK, defaultSeverity: 'warning', description: 'Elements outside any bone are exported into an implicit "bb_main" bone.' },
  { id: 'bedrock.pivot', sets: BEDROCK, defaultSeverity: 'warning', description: 'Bones need a pivot; rotated cubes need an explicit pivot.' },
  { id: 'bedrock.mesh_not_supported', sets: BEDROCK, defaultSeverity: 'warning', description: 'Bedrock geometry export has no meshes; they are dropped.' },
  { id: 'bedrock.uv_bounds', sets: BEDROCK, defaultSeverity: 'error', description: 'The box UV layout (u, v, 2*(w+d) by d+h) must fit inside the texture size.' },
  { id: 'bedrock.box_uv_size', sets: BEDROCK, defaultSeverity: 'warning', description: 'Face UV sizes of a box UV cube do not match the cube size (Bedrock only stores the UV origin).' },
  { id: 'bedrock.texture_size', sets: BEDROCK, defaultSeverity: 'warning', description: 'Texture pixel size does not match the model texture size (resolution).' },
  { id: 'lint.z_fighting', sets: ALL, defaultSeverity: 'warning', description: 'Coplanar, same-facing faces of two elements overlap and flicker.' },
  { id: 'lint.hidden_element', sets: ALL, defaultSeverity: 'warning', description: 'An element lies entirely inside an unrotated cube whose six faces are opaque, so it can never be seen.' },
  { id: 'lint.zero_size', sets: ALL, defaultSeverity: 'warning', description: 'Cube with zero size on two or more axes (info when flat on one axis).' },
  { id: 'lint.uv_inverted', sets: ALL, defaultSeverity: 'info', description: 'Per-face UV is flipped (u2 < u1 or v2 < v1): the texture is mirrored on that face.' },
  { id: 'lint.uv_degenerate', sets: ALL, defaultSeverity: 'warning', description: 'A textured face has a UV rectangle without area.' },
  { id: 'lint.uv_out_of_bounds', sets: ALL, defaultSeverity: 'warning', description: 'A UV rectangle leaves the texture.' },
  { id: 'lint.face_transparent', sets: ALL, defaultSeverity: 'warning', description: 'Every texel under the UV rectangle of a face is fully transparent, so the face renders invisible.' },
  { id: 'lint.face_without_texture', sets: ALL, defaultSeverity: 'warning', description: 'A visible face has no texture while the model has textures.' },
  { id: 'lint.unused_texture', sets: ALL, defaultSeverity: 'warning', description: 'A texture is not used by any face.' },
  { id: 'lint.texel_density', sets: ALL, defaultSeverity: 'info', description: 'Texel density of an element deviates more than 25% from the model median (warning beyond 2x).' },
  { id: 'lint.duplicate_name', sets: ALL, defaultSeverity: 'warning', description: 'Siblings share a name, so name paths need an index.' },
  { id: 'lint.floating', sets: ALL, defaultSeverity: 'warning', description: 'An element or cluster does not touch the main body (needs 3+ elements).' },
  { id: 'lint.missing_symmetry', sets: ALL, defaultSeverity: 'warning', description: 'A left/right (_l/_r) part has no counterpart, or its counterpart is not its mirror image.' },
  { id: 'lint.anim_empty', sets: ALL, defaultSeverity: 'warning', description: 'An animation has no keyframes; it exports as an empty animation.' },
  { id: 'lint.anim_target_missing', sets: ALL, defaultSeverity: 'warning', description: 'An animator with keyframes targets a bone or element that is not in the model.' },
  { id: 'lint.anim_keyframe_time', sets: ALL, defaultSeverity: 'warning', description: 'A keyframe lies before 0 or after the animation length (when the length is set).' },
  { id: 'lint.anim_non_finite', sets: ALL, defaultSeverity: 'error', description: 'An animation length, keyframe time, value or bezier handle is NaN or Infinity.' },
  { id: 'lint.anim_duplicate_keyframe', sets: ALL, defaultSeverity: 'warning', description: 'Two keyframes of one animator channel fall on the same exported time code; only the last one is exported.' },
];

/** Rules `lintNodes` runs (local to the touched nodes, cheap). */
export const FAST_RULES: ReadonlySet<string> = new Set([
  'lint.face_transparent',
  'lint.duplicate_name',
  'java.element_bounds',
  'java.rotation_axes',
  'java.rotation_angle',
  'java.mesh_not_supported',
  'java.texture_ref',
  'bedrock.uv_bounds',
  'lint.z_fighting',
  'lint.hidden_element',
  'lint.zero_size',
  'lint.uv_degenerate',
  'lint.uv_out_of_bounds',
  'lint.face_without_texture',
]);

/** Looks up a rule by id (throws for ids that are not in RULES: internal programming error). */
export function ruleInfo(id: string): RuleInfo {
  const r = RULES.find((x) => x.id === id);
  if (!r) throw new Error(`Unknown rule ${id}`);
  return r;
}
