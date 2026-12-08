/**
 * Server `instructions` string, shared by both modes. Claude Code truncates instructions past
 * 4096 chars (docs/SOURCES.md), so the most important rules come first and a test keeps it < 4000.
 */
export function serverInstructions(mode: 'headless' | 'desktop'): string {
  const target =
    mode === 'headless'
      ? 'Models are .bbmodel files under the server root: pass "file" (path relative to the root) to every model_* tool.'
      : 'Tools act on the project open in Blockbench (or "project" from model_list). Each model_edit call is one undo step (Ctrl+Z).';
  return `Blockbench MCP: build, texture, render, validate and export Blockbench models (Minecraft Java blocks/items, Bedrock entities, generic low-poly) with few calls.

${target}

Efficient loop (minimize model turns):
1. model_inspect once (outline). Ids ("#a1b2c3d4"), unique names ("head") and name paths from the top level ("root/body/head") are addresses; no need to re-inspect after edits.
2. model_edit with ONE batch: add_tree builds nested groups + cubes (mirror:"x" makes the symmetric half); give created nodes "as":"name" and reference them as "$name" in later ops of the same batch. Use duplicate (count, offset, rotate_step) for repeats. The batch is atomic; an error names the failing op index and close matches, so fix that op and resend.
3. Look at the image returned by model_edit (thumb by default). Use model_render with layout "sheet" (front/right/top/iso), silhouette or highlight for a closer review.
4. Paint with texture_edit (palette "pixels" rows, ramp for 3-5 hue-shifted tones), then model_validate and pass its suggested_ops straight to model_edit.
5. Animate bones (Bedrock / generic) with ONE animation_edit batch: create_animation, set_keyframes per bone (rotation degrees added to the rest pose), copy_keyframes for opposite legs (offset, mirror). model_render with "animation" and "time" shows poses.
6. Export with model_convert (Java block/item JSON, Bedrock geometry, PNG; bedrock_animation exports or imports .animation.json).

Rules:
- Units are pixels: 16 px = 1 block. Cube "from"/"to" are absolute model coordinates (not relative to the parent group). Rotations are degrees around "origin" (the pivot).
- Java block/item: elements within -16..32 px, no meshes, no group rotation; cube rotation limits depend on the game version (1.21.11+: any axes and angles; 1.21.6-1.21.10: one axis within -45..45; older: one axis, -45..45 in 22.5 steps) - model_validate checks them. Bedrock entity: bones (groups) with pivots, box UV, texture size from the model.
- Axes: +Y up, north = -Z, south = +Z, east = +X, west = -X. "front" view looks at the north face.
- Every mutating result returns "revision"; pass it as if_revision to guard against concurrent edits. Results are compact summaries, never the whole model.
- model_render and model_inspect are read-only and can run in parallel. To save an image, use model_convert format "png".
- Prefer one larger batch over many small calls; use dry_run to check a risky batch.`;
}
