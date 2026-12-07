import { formatProjectKeys, newTextureRecord } from '../../src/bbmodel/defaults.js';
import { imageToDataUrl } from '../../src/image/dataurl.js';
import { createImage } from '../../src/image/image.js';
import { FACE_NAMES, type BbCubeFace, type FaceName, type Vec3 } from '../../src/bbmodel/types.js';
import { ModelOp } from '../../src/contract/model-ops.js';
import type { IssueT } from '../../src/contract/common.js';
import { ModelDoc, type CubeSpec } from '../../src/doc/model-doc.js';

export interface MiniOptions {
  format?: 'java_block' | 'bedrock' | 'free';
  size?: number | [number, number];
  /** Number of blank textures (default 1). */
  textures?: number;
  extra?: Record<string, unknown>;
}

/** Empty model of a format with `textures` blank textures (ids "0", "1", ...). */
export function mini(opts: MiniOptions = {}): ModelDoc {
  const format = opts.format ?? 'free';
  const [w, h] = Array.isArray(opts.size) ? opts.size : [opts.size ?? 16, opts.size ?? 16];
  const doc = ModelDoc.fromModel({
    meta: { format_version: '5.0', model_format: format, box_uv: format === 'bedrock' },
    name: 'mini',
    resolution: { width: w, height: h },
    elements: [],
    groups: [],
    outliner: [],
    textures: [],
    ...(format === 'java_block' ? formatProjectKeys('java_block') : {}),
    ...opts.extra,
  });
  for (let i = 0; i < (opts.textures ?? 1); i++) {
    doc.addTexture(newTextureRecord(`tex${i}`, { width: w, height: h, id: String(i), source: imageToDataUrl(createImage(w, h, [200, 180, 160, 255])) }));
  }
  return doc;
}

/** Faces for a cube, all on texture 0 with the given UV (default the full 16x16). */
export function allFaces(uv: [number, number, number, number] = [0, 0, 16, 16], texture: number | null | undefined = 0): Partial<Record<FaceName, BbCubeFace>> {
  const faces: Partial<Record<FaceName, BbCubeFace>> = {};
  for (const f of FACE_NAMES) faces[f] = texture === undefined ? { uv: [...uv] } : { uv: [...uv], texture };
  return faces;
}

/** Adds a textured cube and returns its uuid. */
export function addBox(doc: ModelDoc, name: string, from: Vec3, to: Vec3, extra: Partial<CubeSpec> = {}, parent?: string): string {
  return doc.addCube({ name, from, to, faces: allFaces(), ...extra }, parent ? { parent } : {});
}

export function rulesOf(issues: IssueT[]): string[] {
  return issues.map((i) => i.rule);
}

export function byRule(issues: IssueT[], rule: string): IssueT[] {
  return issues.filter((i) => i.rule === rule);
}

/** Asserts that every suggested op parses with the contract's ModelOp schema; returns the ops. */
export function assertValidOps(issues: IssueT[]): unknown[] {
  const all: unknown[] = [];
  for (const issue of issues) {
    for (const op of issue.suggested_ops ?? []) {
      const parsed = ModelOp.safeParse(op);
      if (!parsed.success) throw new Error(`Invalid suggested op for ${issue.rule}: ${JSON.stringify(op)}: ${parsed.error.message}`);
      all.push(op);
    }
  }
  return all;
}
