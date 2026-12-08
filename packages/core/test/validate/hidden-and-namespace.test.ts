// lint.hidden_element (D-IMP-HIDDEN-ELEMENT) and java.texture_namespace (D-IMP-TEXTURE-NAMESPACE).
import { describe, expect, it } from 'vitest';
import { newTextureRecord } from '../../src/bbmodel/defaults.js';
import { imageToDataUrl } from '../../src/image/dataurl.js';
import { createImage } from '../../src/image/image.js';
import { applyOps } from '../../src/ops/index.js';
import type { ModelOpT } from '../../src/contract/model-ops.js';
import { lintNodes, validateModel } from '../../src/validate/index.js';
import { templateDoc } from '../ops/helpers.js';
import { addBox, allFaces, assertValidOps, byRule, mini, rulesOf } from './util.js';

const hidden = (doc: Parameters<typeof validateModel>[0]) => byRule(validateModel(doc).issues, 'lint.hidden_element');
const namespaceIssues = (doc: Parameters<typeof validateModel>[0]) => byRule(validateModel(doc).issues, 'java.texture_namespace');

describe('lint.hidden_element', () => {
  it('flags an element strictly inside an opaque cube and suggests deleting it', () => {
    const doc = mini();
    const shell = addBox(doc, 'shell', [0, 0, 0], [16, 16, 16]);
    const inner = addBox(doc, 'inner', [4, 4, 4], [8, 8, 8]);
    const issues = hidden(doc);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.path).toBe('inner');
    expect(issues[0]!.severity).toBe('warning');
    expect(issues[0]!.other_id).toBe(doc.shortId(shell));
    expect(issues[0]!.message).toMatch(/lies entirely inside "shell".*can never be seen/);
    expect(issues[0]!.suggested_ops).toEqual([{ op: 'delete', target: doc.shortId(inner) }]);
    assertValidOps(issues);
  });

  it('suggests no op when one cube hides several elements (it may be the leftover)', () => {
    const doc = mini();
    addBox(doc, 'block', [0, 0, 0], [16, 16, 16]);
    addBox(doc, 'a', [2, 2, 2], [6, 6, 6]);
    addBox(doc, 'b', [8, 8, 8], [12, 12, 12]);
    const issues = hidden(doc);
    expect(issues.map((i) => i.path)).toEqual(['a', 'b']);
    for (const i of issues) {
      expect(i.suggested_ops).toBeUndefined();
      expect(i.message).toMatch(/one of 2 elements inside "block".*If "block" is a leftover/);
    }
  });

  it('leaves out elements flush with a side (they z-fight instead) and exact duplicates', () => {
    const doc = mini();
    addBox(doc, 'a', [0, 0, 0], [8, 8, 8]);
    addBox(doc, 'flush', [2, 0, 2], [6, 6, 6]);
    addBox(doc, 'twin', [0, 0, 0], [8, 8, 8]);
    expect(hidden(doc)).toEqual([]);
    expect(rulesOf(validateModel(doc).issues)).toContain('lint.z_fighting');
  });

  it('needs six drawn, fully opaque faces on an unrotated occluder', () => {
    // A texel with alpha < 255 under one face.
    const glass = mini({ textures: 0 });
    const img = createImage(16, 16, [90, 120, 200, 255]);
    img.data[(5 * 16 + 5) * 4 + 3] = 128;
    glass.addTexture(newTextureRecord('glass', { width: 16, height: 16, id: '0', source: imageToDataUrl(img) }));
    addBox(glass, 'pane', [0, 0, 0], [16, 16, 16]);
    addBox(glass, 'inner', [4, 4, 4], [8, 8, 8]);
    expect(hidden(glass)).toEqual([]);

    // One face not drawn.
    const open = mini();
    const faces = allFaces();
    faces.up = { uv: [0, 0, 16, 16], texture: null };
    addBox(open, 'box', [0, 0, 0], [16, 16, 16], { faces });
    addBox(open, 'inner', [4, 4, 4], [8, 8, 8]);
    expect(hidden(open)).toEqual([]);

    // A rotated occluder (own rotation, or through a group).
    const turned = mini();
    addBox(turned, 'box', [0, 0, 0], [16, 16, 16], { rotation: [0, 22.5, 0], origin: [8, 8, 8] });
    addBox(turned, 'inner', [6, 6, 6], [10, 10, 10]);
    expect(hidden(turned)).toEqual([]);
    const grouped = mini();
    const g = grouped.addGroup({ name: 'g', origin: [8, 8, 8], rotation: [0, 0, 30] });
    addBox(grouped, 'box', [0, 0, 0], [16, 16, 16], {}, g);
    addBox(grouped, 'inner', [6, 6, 6], [10, 10, 10]);
    expect(hidden(grouped)).toEqual([]);
  });

  it('a face without texture is a solid colour, so it occludes', () => {
    const doc = mini();
    addBox(doc, 'box', [0, 0, 0], [16, 16, 16], { faces: allFaces([0, 0, 16, 16], undefined) });
    addBox(doc, 'inner', [4, 4, 4], [8, 8, 8]);
    expect(hidden(doc).map((i) => i.path)).toEqual(['inner']);
  });

  it('rotated inner cubes and meshes are judged by all their world points', () => {
    const doc = mini();
    addBox(doc, 'shell', [0, 0, 0], [16, 16, 16]);
    addBox(doc, 'spun', [6, 6, 6], [10, 10, 10], { rotation: [0, 45, 0], origin: [8, 8, 8] });
    // Rotated, its corners reach 8 ± 2.83 on x and z: still inside. A wide one fits unrotated
    // (1..15) but its rotated corners reach 8 ± 9.9, outside the shell.
    addBox(doc, 'wide', [1, 6, 1], [15, 10, 15], { rotation: [0, 45, 0], origin: [8, 8, 8] });
    doc.addMesh({
      name: 'tri',
      origin: [8, 8, 8],
      vertices: { a: [-1, 0, 0], b: [1, 0, 0], c: [0, 1, 0] },
      faces: { f: { vertices: ['a', 'b', 'c'], uv: { a: [0, 0], b: [1, 0], c: [0, 1] }, texture: 0 } },
    } as never);
    expect(hidden(doc).map((i) => i.path).sort()).toEqual(['spun', 'tri']);
  });

  it('model_edit warns about a cube built inside the java_block template cube (README trap)', () => {
    const doc = templateDoc('java_block');
    const r = applyOps(doc, [
      { op: 'add_cube', name: 'body', from: [5, 2, 5], size: [6, 7, 6], texture: 'test' },
      { op: 'add_cube', name: 'cap', from: [6, 9, 6], size: [4, 2, 4], texture: 'test' },
    ] as ModelOpT[]);
    const w = r.warnings.filter((x) => x.rule === 'lint.hidden_element');
    expect(w.map((x) => x.path)).toEqual(['body', 'cap']);
    expect(w[0]!.message).toMatch(/If "block" is a leftover \(such as the java_block template's full cube "block"\), delete it/);
    // lintNodes only reports touched nodes: touching "block" alone reports nothing.
    const block = r.doc.elements().find((n) => n.name === 'block')!.uuid;
    expect(lintNodes(r.doc, [block]).filter((x) => x.rule === 'lint.hidden_element')).toEqual([]);
  });

  it('leaves out what the rest pose does not show: hidden subtrees, animated parts, rescaled Java cubes', () => {
    // The occluder sits in a hidden group: the renderer skips the whole subtree, so "inner" shows.
    const hiddenGroup = mini();
    const g = hiddenGroup.addGroup({ name: 'g' });
    addBox(hiddenGroup, 'shell', [0, 0, 0], [16, 16, 16], {}, g);
    addBox(hiddenGroup, 'inner', [4, 4, 4], [8, 8, 8]);
    expect(hidden(hiddenGroup).map((i) => i.path)).toEqual(['inner']);
    const shown = applyOps(hiddenGroup, [{ op: 'update', target: 'g', set: { visibility: false } }] as ModelOpT[]).doc;
    expect(hidden(shown)).toEqual([]);

    // A tongue hidden at rest that an animation moves out of the head.
    const mouth = mini();
    const body = mouth.addGroup({ name: 'body' });
    addBox(mouth, 'shell', [0, 0, 0], [16, 16, 16], {}, body);
    const tongue = mouth.addGroup({ name: 'tongue', origin: [8, 8, 8] }, { parent: body });
    addBox(mouth, 'tip', [6, 6, 6], [10, 10, 10], {}, tongue);
    expect(hidden(mouth).map((i) => i.path)).toEqual(['body/tongue/tip']);
    mouth.model.animations = [
      {
        uuid: '11111111-2222-4333-8444-555555555555', name: 'animation.lick', loop: 'loop', override: false, length: 1, snapping: 24,
        animators: { [tongue]: { name: 'tongue', type: 'bone', keyframes: [{ channel: 'position', data_points: [{ x: '0', y: '0', z: '-8' }], time: 0.5, color: -1, interpolation: 'linear' }] } },
      },
    ];
    expect(hidden(mouth)).toEqual([]);

    // Java rescale enlarges a rotated cube in game and in the renderer.
    const java = mini({ format: 'java_block' });
    addBox(java, 'shell', [0, 0, 0], [16, 16, 16]);
    addBox(java, 'inner', [3.5, 2, 3.5], [12.5, 14, 12.5], { rotation: [0, 45, 0], origin: [8, 8, 8] });
    expect(hidden(java).map((i) => i.path)).toEqual(['inner']);
    const rescaled = mini({ format: 'java_block' });
    addBox(rescaled, 'shell', [0, 0, 0], [16, 16, 16]);
    addBox(rescaled, 'inner', [3.5, 2, 3.5], [12.5, 14, 12.5], { rotation: [0, 45, 0], origin: [8, 8, 8], rescale: true });
    expect(hidden(rescaled)).toEqual([]);
  });

  it('reads every frame of an animated texture (the game plays them all)', () => {
    // 16x64 in a 16x16 java_block: 4 frames of 16x16. The UV space maps onto one frame.
    const strip = (clear: (frame: number, y: number) => boolean) => {
      const img = createImage(16, 64, [90, 120, 200, 255]);
      for (let y = 0; y < 64; y++) if (clear(Math.floor(y / 16), y % 16)) for (let x = 0; x < 16; x++) img.data[(y * 16 + x) * 4 + 3] = 0;
      return img;
    };
    const model = (clear: (frame: number, y: number) => boolean, shellUv: [number, number, number, number]) => {
      const doc = mini({ format: 'java_block', textures: 0 });
      doc.addTexture(newTextureRecord('strip', { width: 16, height: 64, id: '0', source: imageToDataUrl(strip(clear)) }));
      addBox(doc, 'shell', [0, 0, 0], [16, 16, 16], { faces: allFaces(shellUv) });
      addBox(doc, 'inner', [4, 4, 4], [8, 8, 8], { faces: allFaces([0, 0, 16, 8]) });
      return doc;
    };
    // Rows 8..16 of frame 0 are transparent: the shell's lower UV half shows through in that frame.
    expect(hidden(model((f, y) => f === 0 && y >= 8, [0, 8, 16, 16]))).toEqual([]);
    // Opaque in frame 0 but not in frame 2: still seen while frame 2 plays.
    expect(hidden(model((f, y) => f === 2 && y < 8, [0, 0, 16, 8]))).toEqual([]);
    // Opaque under the UV in every frame (the transparent rows lie elsewhere): hidden.
    expect(hidden(model((_f, y) => y >= 8, [0, 0, 16, 8])).map((i) => i.path)).toEqual(['inner']);
  });

  it('is not checked when the rule is filtered out', () => {
    const doc = mini();
    addBox(doc, 'shell', [0, 0, 0], [16, 16, 16]);
    addBox(doc, 'inner', [4, 4, 4], [8, 8, 8]);
    expect(byRule(validateModel(doc, { rules: ['lint.z_fighting'] }).issues, 'lint.hidden_element')).toEqual([]);
  });
});

describe('lint.face_transparent on an animated texture (D-IMP-FACE-TRANSPARENT-FRAMES)', () => {
  const transparent = (doc: Parameters<typeof validateModel>[0]) => byRule(validateModel(doc).issues, 'lint.face_transparent');
  /** 16x64 strip in a 16x16 java_block (4 frames); rows `clear` of each listed frame are transparent. */
  const model = (frames: number[], rows: [number, number]) => {
    const doc = mini({ format: 'java_block', textures: 0 });
    const img = createImage(16, 64, [90, 120, 200, 255]);
    for (const f of frames) for (let y = rows[0]; y < rows[1]; y++) for (let x = 0; x < 16; x++) img.data[((f * 16 + y) * 16 + x) * 4 + 3] = 0;
    doc.addTexture(newTextureRecord('strip', { width: 16, height: 64, id: '0', source: imageToDataUrl(img) }));
    addBox(doc, 'pane', [4, 0, 4], [12, 8, 12], { faces: allFaces([0, 0, 16, 4]) });
    return doc;
  };
  it('maps the UV onto one frame and flags a face transparent in every frame', () => {
    // Rows 0..4 of every frame are clear: uv [0,0,16,4] covers exactly them. The old reading mapped
    // the UV onto the whole strip (rows 0..16 of the image) and saw the opaque rows of frame 0.
    const issues = transparent(model([0, 1, 2, 3], [0, 4]));
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toMatch(/every face maps onto fully transparent texels/);
  });
  it('does not flag a face that is opaque in some frame', () => {
    expect(transparent(model([0, 1, 3], [0, 4]))).toEqual([]);
    expect(transparent(model([0], [0, 4]))).toEqual([]);
  });
});

describe('java.texture_namespace', () => {
  it('flags a used texture without namespace or folder, with the op to fix it in the message', () => {
    const doc = mini({ format: 'java_block' });
    doc.model.textures[0]!.name = 'lantern.png';
    addBox(doc, 'c', [4, 0, 4], [12, 8, 12]);
    const issues = namespaceIssues(doc);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.severity).toBe('info');
    expect(issues[0]!.id).toBe(doc.shortId(doc.model.textures[0]!.uuid));
    expect(issues[0]!.message).toContain('exported as "lantern", which Minecraft reads as "minecraft:lantern" (textures/lantern.png)');
    expect(issues[0]!.message).toContain('texture_edit {op: "set", texture: "lantern.png", namespace: "<your namespace>", folder: "block"}');
    expect(issues[0]!.suggested_texture_ops).toBeUndefined();
  });

  it('accepts a folder (vanilla location) or a namespace, and skips unused textures', () => {
    const withFolder = mini({ format: 'java_block' });
    withFolder.model.textures[0]!.folder = 'block';
    addBox(withFolder, 'c', [4, 0, 4], [12, 8, 12]);
    expect(namespaceIssues(withFolder)).toEqual([]);

    const withNamespace = mini({ format: 'java_block' });
    withNamespace.model.textures[0]!.namespace = 'mypack';
    addBox(withNamespace, 'c', [4, 0, 4], [12, 8, 12]);
    expect(namespaceIssues(withNamespace)).toEqual([]);

    const unused = mini({ format: 'java_block' });
    expect(namespaceIssues(unused)).toEqual([]);
    // A "minecraft" namespace is dropped on export, like an empty one.
    const vanillaNs = mini({ format: 'java_block' });
    vanillaNs.model.textures[0]!.namespace = 'minecraft';
    addBox(vanillaNs, 'c', [4, 0, 4], [12, 8, 12]);
    expect(namespaceIssues(vanillaNs)).toHaveLength(1);
  });

  it('only applies to Java rule sets', () => {
    const doc = mini({ format: 'free' });
    addBox(doc, 'c', [4, 0, 4], [12, 8, 12]);
    expect(namespaceIssues(doc)).toEqual([]);
  });
});
