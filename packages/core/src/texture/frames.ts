/** Formats with Blockbench `Format.animated_textures` (generic/free, image, bedrock, bedrock_old, bedrock_block, java_block). */
const ANIMATED_TEXTURE_FORMATS = new Set(['free', 'image', 'bedrock', 'bedrock_old', 'bedrock_block', 'java_block']);

/**
 * Animation frame count of a texture whose frames are stacked vertically: Blockbench
 * `Texture.frameCount`, the rule the renderer and the UV overlay both apply. Only formats with
 * animated textures count frames (modded_entity, optifine_entity and skin do not: always 1).
 * `uvW` / `uvH` are the UV size the texture is mapped with (its own size only in per-texture-UV
 * formats, else the project resolution). A texture whose aspect ratio matches the UV space is
 * still (1 frame).
 */
export function textureFrameCount(format: string, imgWidth: number, imgHeight: number, uvW: number, uvH: number): number {
  if (!ANIMATED_TEXTURE_FORMATS.has(format)) return 1;
  const ratio = imgWidth / imgHeight;
  const framesRaw = Math.ceil(uvW / uvH / ratio - 0.05);
  return ratio !== uvW / uvH && framesRaw > 1 ? framesRaw : 1;
}
