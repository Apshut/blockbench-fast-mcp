import { ModelDoc } from '../../src/doc/model-doc.js';
import { applyOps, type ApplyOpsOptions } from '../../src/ops/index.js';
import { createFromTemplate, type TemplateName } from '../../src/templates/index.js';
import type { ModelOpT } from '../../src/contract/model-ops.js';
import type { BbCube, BbGroup, BbMesh } from '../../src/bbmodel/types.js';

/** Empty model of a Blockbench format id (no textures). */
export function emptyDoc(format = 'free', boxUv = false, resolution = 16): ModelDoc {
  return ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: format, box_uv: boxUv },
    name: 'test',
    resolution: { width: resolution, height: resolution },
  });
}

/** Template model (one blank texture unless `texture: false`). */
export function templateDoc(t: TemplateName, size?: number | [number, number], texture = true): ModelDoc {
  return createFromTemplate(t, { name: 'test', texture, ...(size !== undefined ? { textureSize: size } : {}) });
}

/** applyOps with lints disabled (validate/ is owned by another module). Ops are raw JSON objects. */
export function run(doc: ModelDoc, ops: unknown[], options: ApplyOpsOptions = {}) {
  return applyOps(doc, ops as ModelOpT[], { validate: false, ...options });
}

export function cube(doc: ModelDoc, ref: string): BbCube {
  return doc.getNode(doc.resolve(ref)).data as BbCube;
}

export function group(doc: ModelDoc, ref: string): BbGroup {
  return doc.getNode(doc.resolve(ref)).data as BbGroup;
}

export function mesh(doc: ModelDoc, ref: string): BbMesh {
  return doc.getNode(doc.resolve(ref)).data as BbMesh;
}

export function names(doc: ModelDoc): string[] {
  return doc.nodes().map((n) => n.path);
}
