# texture/ — texture ops, previews, UV overlay

**Status:** implemented, tested (`packages/core/test/texture`).

## Files
- `ops.ts` — `applyTextureOps`, `buildTextureEditOutput`, `TextureOpsOptions`, `TextureOpsResult`
- `preview.ts` — `texturePreview`, `renderUvOverlay`
- `ramp.ts` — `makeRamp` (OKLCH)
- `index.ts` — re-exports (the only entry point other modules may import)

## Behaviour and decisions
- **Atomicity.** Ops run on `doc.clone()`; pixels of every touched texture are decoded once into a working
  `Image` cache and re-embedded (PNG data URL via `textureSourcePatch`) only after the last op succeeds.
  Any throw discards the clone; the first failing op's error carries `opIndex`.
- **uv size.** `create` and `import_png` (new texture) set `uv_width/uv_height` to the *project resolution*.
  `resize` and `import_png replace` leave uv size untouched. `width/height` always equal the PNG size.
  Consequence: a 64x64 texture created in a 16x16 project covers UV space 16x16; set the project resolution
  first (model_edit) when the texture should map 1:1.
- **Texture ids.** New textures get the lowest unused numeric `id` >= texture count (Java `#0`, `#1` variables).
- **Names.** `.png` appended, `_2`, `_3` on collision.
- **Regions** (fill, outline, gradient, rect, line): clipped to the texture; a region/line/rect that lies
  entirely outside is `INVALID_OP` (almost certainly a coordinate mistake). `outline` reads the source pixels
  from a snapshot, so it does not grow recursively; outline pixels may fall just outside the region.
- **pixels.** Rows may differ in length (stub rule). `.` and space not in the palette leave the pixel
  unchanged; any other unknown character is `INVALID_OP` naming `rows[i], column j` and listing the palette keys.
  A palette key defined for `.`/space paints. Clipped pixels are counted in the change summary; if *all*
  pixels are outside the texture it is an error. Columns are counted in code points.
- **gradient.** Premultiplied-alpha interpolation (a transparent end does not darken the other color);
  `steps` quantizes to evenly spaced bands including both end colors; diagonal runs top-left → bottom-right.
- **ramp.** See `makeRamp`: OKLCH, base kept exactly at tone `floor((n-1)/2)` when the lightness window fits
  (else the window slides inside L 0.08..0.97); total spread `contrast * 0.7` L; hue rotates toward 265°
  (violet-blue, OKLCH) for shadows and 95° (yellow) for highlights by up to `hue_shift`; chroma -20 % at the ends;
  out-of-gamut tones lose chroma (not channel clipping). Neutral greys have no hue, so they are not tinted.
  The stub text says hue targets "~240°/~60°" (HSL-style); OKLCH hues were used instead.
- **import_png.** Bytes come only from `options.readPng`; absent → `WRONG_MODE`. Decoded size is capped by
  `MAX_IMAGE_SIDE` (4096), not by `maxTextureSide` (that cap applies to create/resize).
- **Preview.** Integer factor `max(1, floor(maxEdge / longEdge))` (textures bigger than `maxEdge` are returned
  1:1, never downscaled); 8 px grey checker below, source-over blend. `renderUvOverlay(doc, uuid, size)` is
  `texturePreview` with `maxEdge = size` and the overlay; the tile is not padded to a square.
- **UV overlay.** One 1 px outline per face using the texture, drawn *inside* the face rectangle
  (`[round(u1*s), round(u2*s)-1]`), color cycled per element. An animated texture (frames stacked vertically,
  `frames.ts` `textureFrameCount`, the renderer's rule) maps the UV space onto frame 0: the vertical scale `s` is
  divided by the frame count. Box-UV cubes (`cube.box_uv ?? meta.box_uv`) use the
  unfolded layout from `uv_offset` and size (w,h,d floored like Blockbench's `size(axis, 'box_uv')`):
  up `(u+d, v, w, d)`, down `(u+d+w, v, w, d)`, east `(u, v+d, d, h)`, north `(u+d, v+d, w, h)`,
  west `(u+d+w, v+d, d, h)`, south `(u+2d+w, v+d, w, h)`; `mirror_uv` swaps east/west. The stored face uv is
  ignored in box-UV mode. Meshes: the polygon of each face. Labels use `drawText` from `../render`
  (dark shadow + element color), placed by `layoutUvLabels` after every outline is drawn:
  `element:face` inside the face when it fits (biggest faces first); an element left without one gets
  its name alone inside its biggest face with room, else next to its faces in empty space; the other
  faces get their face name, then the initial N/E/S/W/U/D. A label stays inside its face's outline box (1 px from
  the outline; for a mesh polygon, its bounding box) or, for a name placed next to the faces, clear
  of every outline, and labels keep 1 px apart (where UVs overlap, another face's outline can cross
  an inside label); a face too small for all of them keeps its outline only. `reserve` (in a sheet the overlay is
  drawn at its final cell size, `sheetCellSize`, with `captionBox('uv', cell)`) keeps the corner
  under the tile caption free of labels. (Until 0.2.0 every `element:face`
  went at the face's top-left corner, so narrow and stacked faces piled up into unreadable text.) If
  `drawText` throws `NOT_IMPLEMENTED`, labels are skipped for the whole overlay and the rectangles
  still draw.
- **Direct callers must pass zod-parsed ops** (defaults such as `x`/`y` of `pixels`, `filled`, `mode`,
  `tones` are applied by the tool schema, not here).

## Sources
- OKLab/OKLCH: https://bottosson.github.io/posts/oklab/
- Blockbench cube sizing for box UV (`size(axis, floored)`): https://github.com/JannisX11/blockbench/blob/master/js/outliner/types/cube.js
- Minecraft box-UV unfolded layout: https://minecraft.wiki/w/Model#Entity_models (and Blockbench Box UV mode)
- Bresenham line: https://en.wikipedia.org/wiki/Bresenham%27s_line_algorithm
