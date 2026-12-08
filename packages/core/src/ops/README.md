# ops/ + inspect/ — op engine and inspect formatter

**Status:** implemented and tested (`packages/core/test/ops/**`,
`packages/core/test/inspect/**`).

## Scope
- `applyOps(doc, ops, options)` — the atomic model_edit engine: every op of `contract/model-ops.ts`
  (`add_group`, `add_cube`, `add_mesh`, `add_tree` + mirror, `update` absolute/relative, `delete`,
  `reparent`, `rename`, `set_pivot`, `duplicate`, `mirror`, `auto_uv`, `set_uv`, `assign_texture`),
  `$label` symbolic refs, `if_revision`, lints of touched nodes (calls `lintNodes` from validate/).
- `buildEditOutput(result, {dryRun})` — model_edit `structuredContent`.
- `diffDocs(before, after)` — structural diff for the desktop adapter.
- `inspectModel(doc, req)` and `formatOutline(doc, uuids?)` in `../inspect/`.

## Files
| File | Content |
|---|---|
| `index.ts` | `applyOps` (validation, dispatch, error wrapping, lints), `buildEditOutput`, public types |
| `context.ts` | `BatchContext`: working clone, labels, created/touched/removed bookkeeping, fast resolvers |
| `create.ts` | add_group, add_cube, add_mesh, add_tree (+ mirror classification) |
| `change.ts` | update, delete, reparent, rename, set_pivot |
| `repeat.ts` | duplicate, mirror, subtree copy |
| `texturing.ts` | auto_uv, set_uv, assign_texture |
| `uv.ts` | box UV layout, natural UVs, planar mesh UVs, shelf packer, occupancy cache, texture growth |
| `geometry.ts` | translation, reflection, rotation around a pivot, Euler (ZYX) composition |
| `names.ts` | left/right name markers (`_l`/`_r`, `left`/`right`, camelCase, prefixes) |
| `diff.ts` | `diffDocs` |
| `../inspect/index.ts` | `inspectModel`, `formatOutline` |

## Must export (unchanged signatures)
`applyOps`, `ApplyOpsOptions`, `ApplyOpsResult`, `OpChange`, `buildEditOutput`, `diffDocs`, `DocDiff`,
`inspectModel`, `InspectRequest`, `formatOutline`. Additive: `LintFn`, `LintStatus`,
`ApplyOpsOptions.lint`, `ApplyOpsResult.lints`.

## Design decisions (D-OPS-*)

**D-OPS-VALIDATE-OPS — every op is re-parsed with the contract's `ModelOp` inside `applyOps`.**
Servers already validate, but the desktop adapter and tests pass raw objects; parsing applies zod
defaults (`count`, `padding`, `grow_texture`, `face`, `axis`, `rename`) and turns schema failures
into `INVALID_OP` with `opIndex`. Unknown op names get nearest-name candidates. Unknown keys
are rejected with the closest accepted key (D-STRICT-KEYS; they used to be stripped silently).

**D-OPS-ERRORS — error shape.** Every failure in op *i* is a `BbmcpError` with `opIndex: i` and a
message prefixed with the op name (`update: No node "bdy" under "lantern".`). `NOT_FOUND`/`AMBIGUOUS`
keep the nearest-name `candidates` computed by `ModelDoc.resolve` (edit distance). Doc primitives
throw `INVALID_ARGUMENT`; inside a batch it is re-coded `INVALID_OP`. Other exceptions become
`INTERNAL`. `REVISION_MISMATCH` is checked before cloning and has no `opIndex`. A cap of 50 000 nodes
(the parse cap) gives `LIMIT_EXCEEDED`.

**D-OPS-LINTS — validate integration.** `lintNodes(work, touched)` runs once after the batch on the
nodes created or modified that still exist. `ApplyOpsResult.lints` reports `ran` / `disabled`
(`validate:false`) / `unavailable` (lintNodes threw `NOT_IMPLEMENTED`: lints skipped, no warning) /
`failed` (any other throw: an `info` issue `lint.unavailable` is returned; lints never fail a batch).
`options.lint` injects another function (tests use it).

**D-OPS-REFS — fast addressing.** Structural ModelDoc mutations invalidate its derived indexes;
`resolve()`, `node()`, `descendants()` rebuild them (~8 ms on 2000 nodes). The engine keeps its own
uuid → data/kind map, walks subtrees through `ModelDoc.children()`, resolves `$labels`, short ids and
uuids without a rebuild (ids from the input doc: model ops never change ids of existing nodes), and
resolves textures against the input doc (model ops never add/remove/rename textures). Name paths
still go through `ModelDoc.resolve` (one rebuild after each structural change). Change lines are
rendered after the batch so short ids of created nodes cost one index build in total.

**D-OPS-REMOVED — `removed`** lists the roots of deleted subtrees that existed before the batch,
with their path at deletion time. Nodes created and deleted in the same batch appear nowhere
(not in `created`, `labels` or `removed`).

**D-OPS-DRYRUN — dry run.** `buildEditOutput(r, {dryRun: true})` reports `revision` =
`previous_revision` (nothing was saved; an `if_revision` after a dry run must use that value).

**D-OPS-CUBE-UV — UVs of new cubes.** Faces with a texture and no explicit `uv` are packed on that
texture (per-face: one island per face at 1 texel per model px by default; box UV cubes: the box
footprint, unless `uv_offset` is given). Faces without a texture get a size-correct UV at `[0,0]`
(`[0,0,w,h]`, 1 UV px per model px) so that a later assign_texture / auto_uv has the right
proportions. Explicit face UVs on a box UV cube are refused (`INVALID_OP`, hint: uv_offset or
`box_uv:false`).

**D-OPS-BOXUV — box UV layout copied from Blockbench** (`js/outliner/types/cube.js`,
`updateUV` with `box_uv`): size floored per axis (Blockbench does unless the format sets
`box_uv_float_size`); faces east `(0,d)`, west `(d+w,d)`, up `(d+w,d)` size `(-w,-d)`, down
`(d+2w,0)` size `(-w,d)`, south `(2d+w,d)`, north `(d,d)`; `mirror_uv` flips every face and swaps
east/west. Footprint `2(d+w) x (d+h)`. Box UV faces whose texture is `null` are skipped, as in
Blockbench. Resizing a box UV cube (update set/grow) re-lays its faces.

**D-OPS-AUTOUV — auto_uv.** Mode default: box for box-UV cubes, per_face otherwise; the mode is
written to the cube's `box_uv`. Meshes always get planar per-face UVs (projection on the dominant
normal axis). Texture: `texture` is assigned to every face; otherwise faces without a texture get
the element's first face texture, else the first project texture; faces whose texture is `null`
(explicitly hidden) are skipped. Density (texels per model px, default `texture width / uv width`)
applies to per-face and mesh islands; **box mode ignores density** (box UV is 1 UV px per model px
by definition). Islands are rounded to whole texels (min 1 when the face has area) and placed on
the texel grid by a shelf packer (tallest first) that skips texels already used on the same
texture by faces outside the target; `padding` separates the packed islands (not the existing
UVs). When the islands do not fit and `grow_texture` (default true), the texture doubles on both
sides (power-of-two steps, kept square-proportional because Java reads a taller-than-wide texture as
an animation strip) up to `LIMITS.maxTextureSide` (1024):
- per-texture UV formats (`ModelDoc.perTextureUvSize`: free, optifine_entity, multi-file Bedrock):
  the texture canvas grows (pixels stay top-left) with its `uv_width/uv_height`, so every existing
  UV samples the same pixels; the other textures are not touched;
- shared-resolution formats (Java, Bedrock entity...): the project `resolution` doubles too, and the
  canvas of every OTHER texture grows the same way (pixels kept top-left, new texels transparent,
  animation frames kept apart), so their UVs still sample the same texels (D-FIX-GROW-SHARED).
A texture whose pixels are not embedded (external file) cannot grow: `INVALID_OP` with a hint. The
same packing (with growth) is used when add_cube / add_mesh auto-map textured faces.

**D-OPS-UVCACHE — occupancy cache.** Packing needs the texels used by every other face on the
texture; rebuilding that per add_cube cost ~5 ms on the 2000-element model. A per-batch grid per
texture is reused while a "UV generation" counter is unchanged; creations extend it; delete,
set_uv, assign_texture, auto_uv, box UV resizes, explicit UVs and texture growth invalidate it.
Copies (duplicate/mirror) reuse rectangles already marked and do not invalidate it.

**D-OPS-MIRROR — reflection.** Across the plane `axis = p`: positions reflected (`2p - x`),
rotations keep the mirror-axis component and negate the two others (S·R·S for Euler ZYX), mesh
vertices reflected with face windings reversed (outward normals), cube faces of the mirror axis
swapped (east↔west for x, north↔south for z, up↔down for y), `cullface` swapped likewise, and
face UVs flipped so the texture reads mirrored: u flips on every face for x; for z, u flips on the
four sides and v on up/down; for y, v flips everywhere. Box UV cubes mirrored on x toggle
`mirror_uv` and keep `uv_offset` (Minecraft's mirrored limbs); on y/z box UV cannot express the
mirror and is left unchanged. Default plane: 8 in `java_block` (non-centered grid), else 0
(`options.mirrorPlane` overrides).

**D-OPS-ADDTREE-MIRROR — add_tree mirror.** Each node is classified from its spec: a cube is on a
side when its from/to range lies on one side of the plane (touching allowed), a group when all its
children and its pivot (when off the plane) are on the same side. Rotations are ignored for this
classification. A one-sided subtree is created once, then mirrored as a whole right after it (UVs
shared and flipped, like the `mirror` op). Names: every node of the original half without a side
marker gets the root's marker (`_l` by default; a root named `arm_r` makes its children `hand_r`),
the copy swaps markers (`arm_r` → `arm_l`, `hand_r` → `hand_l`). Straddling nodes are created once
and their children are classified one by one. Labels: `$x` = original, `$x_l` / `$x_r` = the node
whose name carries that side. The `mirror` op renames every node of the copy the same way
(`rename: false` keeps names) and labels `$as` = first copy (`$as_1..N` when several targets).

**D-OPS-DUPLICATE — duplicate.** Copies are inserted right after the original when they stay in
the same parent (else appended). Copy *i* is rotated by `rotate_step·i` around `pivot` (default:
the target's pivot): its root's origin moves to `pivot + R(origin - pivot)`, its rotation becomes
`R ∘ rotation` (single-axis rotations about the same axis simply add, e.g. 225 rather than -135;
otherwise composed through the matrix, rounded 1e-4), and its geometry and descendants shift with
the origin so the subtree turns rigidly; then it is translated by `offset·i`. Only the root is
renamed (`name` template with `{i}`, default `<name>_<i>`).

**D-OPS-UPDATE — update.** `set` then `move`, `grow`, `rotate_by`. Allowed `set` fields per kind:
groups name/origin/rotation/color/visibility/export/mirror_uv/shade; meshes and other element
types name/origin/rotation/color/visibility/export; cubes everything. `set.from` alone keeps `to`
(it resizes; use `move` to translate); `set.size` keeps `from`; `to`+`size` together is refused;
`to < from` is refused. `move` on a group moves its subtree; `grow` only on cubes; an all-zero cube
rotation is dropped (Blockbench writes it only when non-zero).

**D-OPS-PIVOT — set_pivot.** Named pivots (`center`, `bottom_center`, `top_center`) are points of
the node's own unrotated geometry: the cube box, the mesh vertices, or a group's content expressed
in the group frame. When the node is rotated, its geometry (cube box, group descendants, mesh
vertices) is shifted by `(I - R⁻¹)·Δ` so nothing moves in world space. Coordinates are rounded to
1e-4 (world positions then match within ~1e-4).

**D-OPS-UVOPS — set_uv / assign_texture.** Group targets expand to the elements below them.
`set_uv`: per-face `uv`/`rotation` only on per-face cubes, `uv_offset`/`mirror_uv` only on box UV
cubes (else `INVALID_OP` naming the alternative); meshes targeted directly are refused.
`assign_texture`: meshes are covered only with `faces: "all"` (face names do not apply to them;
the change line counts skipped elements).

**D-OPS-DIFF — DocDiff replay protocol.** Replay in the order removed, added, moved, updated,
textures, project:
- `removed`: roots of subtrees absent from `after` (removing a node removes its subtree).
- `added` (pre-order of `after`): new nodes, plus nodes present in both whose `before` ancestor is
  removed (they die with it and are re-created with the same uuid and their final data).
- `moved`: for every parent whose final children are not exactly "surviving children in the same
  order + appended additions", ALL its final children as `(uuid, parent, index)`; replaying each as
  "move under parent at index" in array order yields the exact order. A parent that only gained
  children at the end, or only lost children, needs no entry.
- `updated`: changed top-level keys of nodes in both (deep comparison, `undefined` = deleted key).
- textures by uuid (order assumed stable: model ops never reorder textures); `project`: changed
  top-level keys other than elements/groups/outliner/textures (e.g. `resolution` after growth).
The tests replay diffs on a simulated live tree and compare with `after`.

## inspect/ decisions (D-INSPECT-*)

- Outline line formats exactly as in the JSDoc; additions: meshes also print `r…` when rotated and
  a `t…` token, other element types print `name #id <type> @origin [r…]`. Texture names drop
  `.png` (texture refs accept both). Indentation is relative to the shallowest listed node, so a
  filtered page starts at column 0.
- `detail: "full"` data omits `uuid` (agents use short ids) and the meaningless `children: []` of
  5.0 group records; `fields` keeps `name` always. Data is a deep copy.
- Cursor = base64 of `{r: revision, o: offset, p: path}`; a cursor from another revision or
  another `path` filter → `INVALID_ARGUMENT` with "restart without cursor". `path: "**"` = all.
- `InspectRequest` keeps the contract's parsed type (`detail`, `limit` required); the function
  still defaults them (`outline`, 300) for robustness.

## Performance (measured, this machine, vitest, medians of 5)
- `inspectModel` outline of the 2000-element fixture (2000 lines in one page): **6.4 ms** warm,
  **32.9 ms** on a freshly parsed doc (indexes, bounds and revision computed inside; parse
  excluded); default page (300 lines): **1.2 ms**.
- 200-op mixed batch (40 textured add_cube + 40 label updates, 60 id updates, 20 set_pivot,
  10 duplicate x3, 10 assign_texture, 10 rename, 5 mirror, 5 delete) on the 2000-element fixture:
  **76.2 ms** with a no-op lint, **99.2 ms** with the real `lintNodes` (validate/ became available
  during this work). Fixed cost ~42 ms: clone ~16 ms, final revision hash ~20 ms, id index ~8 ms.

## Sources
- Blockbench box UV layout: [`js/outliner/types/cube.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/cube.js) (`updateUV`, `size(undefined, !box_uv_float_size)`).
- Euler order ZYX and matrix → Euler: Blockbench `Format.euler_order` default 'ZYX'
  ([`js/io/format.ts`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/io/format.ts));
  three.js `Euler.setFromRotationMatrix` case 'ZYX' (the formula used by `matrixToEuler`).
- Group pivot default `[8,8,8]` vs `[0,0,0]` for centered-grid formats: [`js/outliner/types/group.js`](https://github.com/JannisX11/blockbench/blob/a9603c8f144de07ef2fad03102fe0ef648ff014e/js/outliner/types/group.js).

## Rules (unchanged)
- Do NOT edit `doc/`, `bbmodel/`, `image/`, `contract/` (foundation, frozen).
- Never mutate the input doc; mutate the clone through ModelDoc primitives (or in place + `touch()`).
