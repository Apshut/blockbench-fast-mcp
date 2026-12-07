/**
 * Deterministic large-model builder for performance tests (brief: budgets on a 2000-element model).
 * Produces a canonical Blockbench 5.x bbmodel object: `groupCount` nested groups (depth up to 3)
 * holding `elementCount` cubes, some rotated, all textured with one embedded 64x64 texture.
 */
import { BBMODEL_FORMAT_VERSION, type BbCube, type BbGroup, type BbModel, type BbOutlinerNode } from '../../src/bbmodel/types.js';
import { seededUuids } from '../../src/bbmodel/uuid.js';
import { newTextureRecord } from '../../src/bbmodel/defaults.js';
import { createImage } from '../../src/image/image.js';
import { imageToDataUrl } from '../../src/image/dataurl.js';

export interface LargeModelOptions {
  elementCount?: number;
  groupCount?: number;
  seed?: number;
  format?: 'java_block' | 'bedrock' | 'free';
}

export function buildLargeModel(opts: LargeModelOptions = {}): BbModel {
  const elementCount = opts.elementCount ?? 2000;
  const groupCount = opts.groupCount ?? 100;
  const uuid = seededUuids(opts.seed ?? 7);
  const format = opts.format ?? 'free';

  const tex = newTextureRecord('atlas', {
    width: 64,
    height: 64,
    uuid: uuid(),
    source: imageToDataUrl(createImage(64, 64, [180, 160, 140, 255])),
  });

  const groups: BbGroup[] = [];
  const nodes: BbOutlinerNode[] = [];
  const outliner: BbOutlinerNode[] = [];
  for (let g = 0; g < groupCount; g++) {
    const grp: BbGroup = {
      name: `group_${g}`,
      origin: [(g % 10) * 20, Math.floor(g / 10) * 20, 0],
      rotation: g % 7 === 0 ? [0, 15, 0] : [0, 0, 0],
      color: g % 8,
      uuid: uuid(),
      export: true,
      mirror_uv: false,
      isOpen: false,
      locked: false,
      visibility: true,
      autouv: 0,
      children: [],
    };
    groups.push(grp);
    const node: BbOutlinerNode = { uuid: grp.uuid, isOpen: false, children: [] };
    nodes.push(node);
    // Nest: every group g>0 with g%3 != 0 goes under group g-1, others at root (depth ≤ 3).
    if (g % 3 === 0) outliner.push(node);
    else nodes[g - 1]!.children.push(node);
  }

  const elements: BbCube[] = [];
  for (let i = 0; i < elementCount; i++) {
    const g = i % groupCount;
    const o = groups[g]!.origin;
    const x = o[0] + (i % 5) * 3, y = o[1] + (Math.floor(i / 5) % 4) * 3, z = o[2] + Math.floor(i / 20) % 5;
    const cube: BbCube = {
      name: `cube_${i}`,
      box_uv: false,
      render_order: 'default',
      locked: false,
      from: [x, y, z],
      to: [x + 2, y + 2, z + 2],
      autouv: 0,
      color: i % 8,
      origin: [x + 1, y + 1, z + 1],
      faces: {
        north: { uv: [0, 0, 2, 2], texture: 0 },
        east: { uv: [2, 0, 4, 2], texture: 0 },
        south: { uv: [4, 0, 6, 2], texture: 0 },
        west: { uv: [6, 0, 8, 2], texture: 0 },
        up: { uv: [8, 0, 10, 2], texture: 0 },
        down: { uv: [10, 0, 12, 2], texture: 0 },
      },
      type: 'cube',
      uuid: uuid(),
    };
    if (i % 11 === 0) cube.rotation = [0, 0, 22.5];
    elements.push(cube);
    nodes[g]!.children.push(cube.uuid);
  }

  return {
    meta: { format_version: BBMODEL_FORMAT_VERSION, model_format: format, box_uv: false },
    name: 'large',
    model_identifier: '',
    visible_box: [1, 1, 0],
    resolution: { width: 64, height: 64 },
    elements,
    groups,
    outliner,
    textures: [tex],
  };
}
