# render/ — headless software rasterizer

**Status:** implemented, tested (`packages/core/test/render`).

## Scope
`renderModel(doc, req)`, `renderThumb(doc, opts)`, `composeSheet(tiles, opts)`, `drawText(...)`:
textured rotated cuboids (inflate/stretch/rescale), triangulated meshes, per-face UV (rotation,
mirroring, box UV), nearest-neighbour sampling, alpha test, z-buffer, Blockbench face shading,
ortho/perspective, views + contact sheet with labels, overlays (block grid, axis gizmo, bounds,
labels), highlight, silhouette, compare/reference/UV tiles. Pure TypeScript, deterministic, no
native deps, no DOM. Never writes files.

## Files
| File | Content |
|---|---|
| `index.ts` | public API: `renderModel`, `renderThumb`, re-exports `composeSheet`, `drawText`, types `RenderRequest`, `RenderResult`, `ViewName`, `SheetTile`, `SheetOptions` |
| `scene.ts` | ModelDoc → world triangles (texel UVs, light, material), box UV, mesh quad sorting, texture decoding cache |
| `camera.ts` | view presets, auto-fit, ortho/perspective projection |
| `raster.ts` | z-buffered triangle fill (perspective-correct), element-id buffer, depth-aware 3D lines |
| `overlays.ts` | background, grid, axis gizmo, bounds, labels, highlight outline |
| `sheet.ts` | `composeSheet` grid layout and captions |
| `font.ts` | embedded 5x7 bitmap font (ASCII 32..126), `drawText`, `measureText` |

## Behaviour (what Blockbench does, and what we do)
All Blockbench facts below were read from `JannisX11/blockbench` at commit
`a9603c8f144de07ef2fad03102fe0ef648ff014e` (5.2.4, the commit pinned in docs/SOURCES.md).

- **Cube geometry**: corners from `from/to` grown by `inflate` and scaled by `stretch` around the
  center (`adjustFromAndToForInflateAndStretch`, already in `ModelDoc.localPoints`). Java
  `rescale: true` scales the box in its own frame by `getRescalingFactor` (Blockbench applies it
  in every format with `rotate_cubes`). Element and group rotations: `doc.worldTransform`
  (Euler ZYX around `origin`, confirmed: no format overrides `euler_order`).
- **Face vertex order and UVs**: `BufferGeometry.setShape` (`js/util/three_custom.js`) defines
  v0..v3 = top-left, top-right, bottom-left, bottom-right as seen from outside; triangles
  (0,2,1)(2,3,1). `Cube.preview_controller.updateUV` assigns (u1,v1),(u2,v1),(u1,v2),(u2,v2) and
  rotates the assignment once per 90° of `face.rotation` (the texture turns clockwise on screen).
  Consequence, tested for every face: seen from its own camera a face shows texel (u1,v1) at its
  top-left; `up` has north at the top, `down` has south at the top. u2 < u1 / v2 < v1 mirror.
- **UV space**: UV units are scaled to texels by `image.width / uvWidth`. The UV size is
  per-texture (`uv_width/uv_height`) only in formats with `per_texture_uv_size` (`free`,
  `optifine_entity`, `bedrock` with `multi_file_ruleset`); otherwise the project `resolution`
  (`Texture.getUVWidth`). Animated textures (frames stacked vertically, `Texture.frameCount`)
  show frame 0. Sampling is clamped inside the face's UV rectangle (no bleeding at edges).
- **Box UV**: the file DOES store per-face `uv` for box-UV cubes (`Cube.getSaveCopy` always writes
  `faces`), but Blockbench re-derives them from `uv_offset`, the floored cube size and
  `mirror_uv` in `updateUV` on load and overwrites the stored values. We do the same
  (`boxUvFaces`), including the 1/64 UV px anti-bleeding inset. Effective flag: cube `box_uv`,
  else `meta.box_uv` (the Cube constructor default).
- **Textures per face**: `face.texture === null` → cube face not drawn (`updateFaces` leaves it out
  of the index). Absent/false → untextured: Blockbench's empty material = the element's marker
  color (`markerColors[color].pastel`, `js/marker_colors.ts`) times the light; we draw the flat
  pastel (Blockbench overlays a faint `missing.png` pattern we do not have). Single-texture formats
  (`bedrock`, `bedrock_old`, `skin`, `modded_entity`) draw every face with the default texture
  (`use_as_default`, else the first), like `Format.single_texture`. A texture that cannot be
  decoded is drawn as a magenta/black checker and named in the summary. One render call (all its
  views, tiles and the compared revision) decodes each embedded picture once and at most
  `TEXTURE_DECODE_BUDGET` (64 megapixels) in all; textures past it get the checker too, named
  apart in the summary (D-FIX-TEXTURE-BUDGET).
- **Meshes**: faces with < 3 vertices skipped; triangles kept in stored order; quads reordered by
  `MeshFace.getSortedVertices` and split (0,1,2)(0,2,3) (`Mesh.preview_controller.updateGeometry`).
  Flat normal = `getNormal` of the sorted loop; `shading: "smooth"` uses averaged vertex normals
  (`calculateNormals`) with per-vertex light. Mesh faces with texture null are drawn untextured
  (mesh materials do not skip them).
- **Lighting**: exactly `js/shaders/texture.vert.glsl`:
  `light = (1+N.y)/2 * 0.5 + N.x²·(-0.15) + N.z²·0.05 + 0.5` on the world normal → up 1.0,
  north/south 0.8, east/west 0.6, down 0.5, any rotation in between.
- **Culling**: Blockbench materials use `Canvas.getRenderSide`: a texture's `render_sides`
  `front`/`double` wins; `auto` follows `Format.render_sides`, which is `front` only for
  `java_block`; everything else is double-sided. Untextured faces follow the format.
  Double-sided back faces get a tiny depth bias so a face beats the back of a coplanar face
  (zero-thickness planes, touching cubes) instead of z-fighting.
- **Visibility**: nodes with `visibility: false` are skipped with their subtree (group objects
  hide their children in Blockbench). Locators/null objects have no geometry.
- **Cameras** (`camera.ts`): names are camera positions, the model faces north (contract
  `RenderView`); orientation of axis views from `Preview.setLockedAngle` (top: north up; bottom:
  south up). `iso`/`iso_back` = Blockbench "common isometric" presets (30° elevation, 45° azimuth;
  `iso` from (+X,+Y,-Z) like `isometric_left`). Perspective: 45° vertical FOV (Blockbench `fov`
  setting default), eye at R / sin(22.5°) from the bounds center, then fitted.
- **Framing**: deterministic, 8% margin. The six axis views share one pixel scale (largest bounds
  dimension) so front/right/top proportions compare directly; iso and perspective views fit the
  projected element corners. Compare renders both revisions with the cameras of the union.
  Nothing rendered → a 16 px block (0..16 in `java_block`, centered elsewhere).
- **Sheet**: square tiles, `cols = ceil(sqrt(n))`; tile = min(size, max_edge / max(cols, rows)),
  ≥ 64. Compare: "before" block left, "after" block right (each laid out like a normal sheet),
  labels `before: <view>` / `after: <view>`; extra tiles (`uv`, `reference`) follow. Captions top-left,
  1 px separators. Single layout: no caption.
- **Overlays**: grid at y = 0 every 16 px over the bounds + 1 block, drawn before the geometry
  (always behind it), lines through x = 0 / z = 0 tinted blue / red; axis gizmo bottom-left
  (X red, Y green, Z blue; an axis along the view direction is a dot); bounds = whole-model AABB
  (yellow) plus every highlighted element's AABB, hidden edges dimmed, size text bottom-right;
  labels = element names at the centroid of their visible pixels (id buffer), biggest first,
  overlapping labels skipped (max 64); highlight = 45% mix with orange + 1 px outline;
  silhouette = flat black, alpha test kept so cut-outs stay open.

## Decisions and deviations
- **D-RENDER-ALPHA — alpha test at 128/255 (1/2).** Blockbench discards texels with
  `alpha < 0.01` (`texture.frag.glsl`) and alpha-blends the rest (`transparent: true`). Without
  depth sorting, blending is order-dependent, so (as the task specifies) texels below 1/2 are
  discarded and the rest drawn opaque. The render stub's "~0.05" note is superseded.
- **D-RENDER-SHADE — cube `shade: false` disables the light (factor 1).** Blockbench's viewport
  ignores the per-cube flag (shading is a global setting) but Minecraft renders such elements
  unshaded; the task asks for no shading there.
- **D-RENDER-NGON — n-gons (> 4 vertices) are fan-triangulated.** Blockbench only draws tris and
  quads; drawing n-gons keeps imported/edited meshes visible.
- **D-RENDER-UVSIZE — UV space per Blockbench format rules** (above), not always
  `TextureInfo.uvWidth/uvHeight` (which falls back to `uv_width` whenever present). Identical for
  every file where `uv_width` equals the resolution (all fixtures and Blockbench-written Java/Bedrock
  files); differs only for stale `uv_width` values in non-per-texture formats, where Blockbench uses
  the resolution.
- **D-RENDER-REFS — `highlight` / `only` NodeRefs are resolved with `doc.resolve`** when the caller
  did not pass `highlightUuids` / `onlyUuids` (those still win), so a direct call never silently
  ignores them.
- **D-RENDER-SINGLE — `layout: "single"` with more than one tile is INVALID_ARGUMENT** (views > 1,
  uv, reference or compare).
- **composeSheet signature widened (compatible):** tiles may contain `null` (empty cell) and
  `opts.columns` fixes the column count (used by compare).
- **Golden directory:** `packages/core/test/render/golden/`, not
  `test/golden/render/` as the stub README said.
- Untextured faces: flat pastel marker color (no `missing.png` pattern).

## Tests (`packages/core/test/render`)
- `geometry.test.ts`: view bases, projection/fit, Euler order, rotation hierarchy, inflate/stretch,
  rescale, null faces, culling rules, coplanar planes, light values, alpha test, marker colors,
  perspective-correct UVs (verified to fail with affine interpolation), box UV derivation and use,
  mesh quad sorting / n-gons / per-vertex UVs / smooth shading, UV orientation of all six faces for
  rotation 0/90/180/270 and mirrored u/v.
- `render.test.ts`: layout and size caps, errors, determinism, compare/reference/uv tiles, only,
  hidden nodes, highlight, silhouette, backgrounds, overlays, missing textures, thumb,
  `composeSheet`, `drawText`.
- `golden.test.ts`: 7 golden PNGs in `test/render/golden/` (tolerance 2 per channel, ≤ 0.1% of
  pixels). Update with `UPDATE_GOLDEN=1 npx vitest run packages/core/test/render` and look at them.
  `letter_cube_views.png` shows every face's orientation (letter + yellow (u1,v1) texel).
- `perf.test.ts`: 4-view 512 px sheet of the 2000-cube model < 500 ms (median of 5 warm runs).
- `samples.test.ts`: writes `test/render/__out__/<fixture>.{sheet,thumb,silhouette}.png` (+ a
  lantern UV tile) for visual review.

## Sources
- Blockbench (commit above): `js/util/three_custom.js` (setShape), `js/outliner/types/cube.js`
  (updateGeometry/updateFaces/updateUV, box UV, getRescalingFactor, getSaveCopy, size),
  `js/outliner/types/mesh.js` (getSortedVertices, getNormal, calculateNormals, updateGeometry,
  updateUV), `js/shaders/texture.vert.glsl` + `texture.frag.glsl` (light, alpha discard),
  `js/shaders/marker.*.glsl` + `js/marker_colors.ts` (untextured faces), `js/preview/canvas.js`
  (`face_order`, `getRenderSide`), `js/texturing/textures.js` (material, frameCount, getUVWidth,
  getDefault), `js/io/format.ts`, `js/formats/java/java_block.ts` (`render_sides: 'front'`),
  `js/formats/bedrock/bedrock.js`, `js/formats/generic.ts`, `js/formats/bedrock/bedrock_old.js`,
  `js/formats/minecraft/skin.ts`, `js/formats/java/modded_entity.ts`,
  `js/formats/optifine/optifine_jem.js` (format flags), `js/preview/preview.ts`
  (`DefaultCameraPresets`, `setLockedAngle`), `js/interface/setup_settings.js` (`fov` 45).
  Base URL: <https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/>
