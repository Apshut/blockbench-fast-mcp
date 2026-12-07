import type { ModelDoc } from '../doc/model-doc.js';

/** One lossy step, reported to the agent verbatim (contract: model_convert `lossy`). */
export interface LossyStep {
  /** Short id of the step, e.g. "mesh_dropped", "group_rotation_baked", "uv_rounded". */
  step: string;
  /** Human detail naming the affected nodes (paths), e.g. 'mesh "body/tail" has no Java equivalent'. */
  detail: string;
}

export interface ExportedTexture {
  /** File name relative to the export output folder, e.g. "lantern.png". */
  fileName: string;
  /** Texture reference used in the JSON (Java: the variable's value such as "block/lantern"; Bedrock: the texture path). */
  ref: string;
  png: Uint8Array;
}

export interface ExportResult {
  /** The JSON document to write (pretty-printed by the server). */
  json: unknown;
  textures: ExportedTexture[];
  lossy: LossyStep[];
}

export interface ImportResult {
  doc: ModelDoc;
  lossy: LossyStep[];
}
