# Art direction for low-poly / voxel models

The rules in SKILL.md, with recipes. Everything here was used for the two example models
(`examples/models/iron_lantern.bbmodel`, `examples/models/fox_kit.bbmodel` in the repository).

## 1. Shape before paint

- Start from 3-8 big cubes. Render `{silhouette: true, views: ["front", "right", "top", "iso"]}`.
  Ask: would a player name the object from the black shape alone?
- Identify the 1-2 features that sell the object and exaggerate them:
  lantern → cage with corner posts + bail on top; fox → tall ears, long tail with a light tip,
  narrow snout; sword → long blade, wide guard; chest → lid seam + latch.
- Cute creatures: head as wide as or wider than the body, short legs, big readable eyes,
  1-2 px gaps between legs so they read separately in the front view.
- Break boxes: a 1 px base plate wider than the body, a lid that overhangs by 1 px, a knob on top.
  Overhangs make a shape read as an object instead of a crate.
- Corner details (posts, feet) at the outside corners make a silhouette crisp in iso.

## 2. Proportion and density

- 16 px = 1 block, 1 texel per px. A face of 6 x 7 px gets a 6 x 7 texel rectangle.
- Java props stay inside 0..16 on x and z when they stand in a block; up to 16 tall unless the
  model deliberately overflows (max -16..32).
- Prefer even sizes centered on the mirror plane (Java: 8; Bedrock: 0): 4, 6, 8 wide from 6, 5, 4.
- Half pixels only for thin trims (a bail, a handle, a ring). Never for Bedrock box-UV cube sizes.

## 3. Palettes and ramps

A material = one ramp of 3-5 tones. Shift the hue along the ramp:
- shadows: darker, more saturated, hue rotated toward red/violet/blue (cool),
- highlights: lighter, less saturated, hue rotated toward yellow (warm),
- never pure `#000000` or `#ffffff`; use a plum/indigo dark and a cream light.

With the tool: `{op: "ramp", as: "fur", base: "#d56a2c", tones: 5, hue_shift: 15, contrast: 0.5}`
then use `"$fur.0"` (darkest) .. `"$fur.4"` (lightest) as colors or in a `pixels` palette.

Hand-tuned ramps used by the examples (darkest first):

| Material | Tones |
|---|---|
| Iron (cool) | `#1b1a26` `#2e3140` `#474d5e` `#6b7487` `#9aa6b5` |
| Glow / fire | `#8a2d1e` `#d0612a` `#f39c3c` `#ffd27a` `#fff3c4` |
| Fox fur | `#5e2320` `#9c3f25` `#d56a2c` `#ee9446` `#f7bd6a` |
| Cream | `#d9b48f` `#f3dfc1` `#fff6e6` |
| Plum "black" | `#2a1824` `#4d2d33` |

Other starting points (base tones for `ramp`): oak `#9a6b3f`, spruce `#5d3f26`, stone `#8a8a8a`
(hue_shift 8), moss `#5f8a3a`, copper `#c46e45`, gold `#e0b13a`, slime `#6fc05a`, cloth red
`#b0383a`, water `#3f76e4`.

Total palette per model: 2-4 materials (8-20 colors). A model reads better with fewer colors
used deliberately than with many.

## 4. Shading by form

- Light from above. Per face: top faces use the light end of the ramp, sides the middle, bottoms
  the dark end. Within a side, a lighter top row and a darker bottom row are enough.
- The renderer and the game already darken side and bottom faces. Keep the texture's own
  value range moderate so the model does not turn muddy.
- **Pillow shading** (dark ring along every face border, light center) flattens forms: avoid it.
  Put dark pixels where the shape really turns away or where two parts meet (a rim under a lid,
  the seam between glass and frame).
- One focal highlight per material (a spine highlight on a back, a hot core in a flame) beats
  highlights everywhere.

## 5. Detail without noise

- Use clusters: 2-4 pixel shapes with a reason (a rivet, a knot, a patch of fur).
- Alternating single pixels (`bcbcb`) and dashes along a long face read as stripes or dirt.
  The first fox draft had them on the flanks and tail; smooth rows (`bbbbb`) looked much better.
- Leave large calm areas, especially on big flat faces.
- Repeat a motif on shared UV rectangles instead of painting each face differently.

## 6. Contrast and focal point

- The focal feature gets the full value range (flame core near-white next to ember red; eyes
  plum-black on orange fur). Everything else stays within 2-3 steps of its ramp.
- Check the `front` view small: the face or the glow must still read.

## 7. Outlines

- No outline around every face. A darker row only where materials meet (glass to iron frame),
  or at the bottom of an object resting on something (lantern base rim).
- Dark ear tips, socks, a nose: these are local color, not outlines.

## 8. Faces and characters

- Eyes: 1 px (cute) or 2 px tall (alert) on the head's north face; same row, symmetric columns.
- Wrap the eye around the front corner: also paint 1 px on the front column of the east and west
  faces (east: rightmost column; west: leftmost column) so the side view shows an eye.
- Cheeks/muzzle in the light cream ramp below the eyes; nose in the darkest tone on the snout's
  north face top row.
- Inner ears in a desaturated pink or the cream ramp; tips in the dark tone.

## 9. Pixel-row recipes

Java lantern glass side (6 x 7, ramps iron `k d m l h`, glow `r o y w c`): a teardrop flame,
tip high, hottest core low, iron rims top and bottom:
```
dmmmmd
royyor
oyywyo
oywcyo
oyccyo
royyor
dkkkkd
```
Bedrock head front (6 x 5, fur `a b c d e`, cream `f g h`, plum `k`): eyes, white cheeks (the
snout covers the bottom center):
```
cddddc
cddddc
ckddkc
ghccgh
hhgghh
```
Long side of a body (9 x 5): lit top row, mid fur, darker lower row, cream belly line:
```
ddddddddd
ccccccccc
ccccccccc
bbbbbbbbb
gggfgggfg
```
Tail side (7 x 3, tip at the +Z end = left on the east face): cream tip, fur, darker underside:
```
hgddddd
hgccccc
gfbbbbb
```

## 10. Review in pictures

- After geometry: the `model_edit` sheet (touched parts are tinted, unless they are most of the model) + a silhouette sheet.
- After paint: `model_render` sheet with `views: ["front", "right", "iso", "iso_back"]` to see the
  back too, and `uv: true` to catch faces mapped to empty texels.
- Compare iterations with `model_render {compare: "previous"}` (headless needs history enabled).
