import type { BbTexture } from './types.js';
import { newUuid } from './uuid.js';

export interface NewTextureOptions {
  /** Image pixel size. */
  width: number;
  height: number;
  /** UV space size (defaults to the pixel size). */
  uvWidth?: number;
  uvHeight?: number;
  /** PNG data URL of the pixels. */
  source?: string;
  uuid?: string;
  /** Java texture variable id ("0", "1", ...). */
  id?: string;
}

/**
 * A texture record shaped like the ones Blockbench 5.x saves (same keys and order), embedded
 * (`internal: true`, `source` = PNG data URL). Use for every texture this project creates.
 */
export function newTextureRecord(name: string, o: NewTextureOptions): BbTexture {
  const t: BbTexture = {
    name: /\.png$/i.test(name) ? name : `${name}.png`,
    path: '',
    folder: '',
    namespace: '',
    id: o.id ?? '0',
    group: '',
    width: o.width,
    height: o.height,
    uv_width: o.uvWidth ?? o.width,
    uv_height: o.uvHeight ?? o.height,
    particle: false,
    use_as_default: false,
    layers_enabled: false,
    sync_to_project: '',
    render_mode: 'default',
    render_sides: 'auto',
    pbr_channel: 'color',
    fps: 7,
    frame_time: 1,
    frame_order_type: 'loop',
    frame_order: '',
    frame_interpolate: false,
    visible: true,
    internal: true,
    saved: false,
    uuid: o.uuid ?? newUuid(),
  };
  if (o.source !== undefined) t.source = o.source;
  return t;
}

/** Project-level keys Blockbench 5.x writes for each format (after meta/name), in order. */
export function formatProjectKeys(modelFormat: string): Record<string, unknown> {
  switch (modelFormat) {
    case 'java_block':
      return {
        parent: '',
        java_block_version: '1.21.11',
        ambientocclusion: true,
        front_gui_light: false,
        visible_box: [1, 1, 0],
        variable_placeholders: '',
        multi_file_ruleset: '',
        variable_placeholder_buttons: [],
        unhandled_root_fields: {},
      };
    case 'bedrock':
      return {
        model_identifier: '',
        visible_box: [1, 1, 0],
        variable_placeholders: '',
        variable_placeholder_buttons: [],
        timeline_setups: [],
        unhandled_root_fields: {},
      };
    default:
      return {
        model_identifier: '',
        visible_box: [1, 1, 0],
        variable_placeholders: '',
        multi_file_ruleset: '',
        variable_placeholder_buttons: [],
        timeline_setups: [],
        unhandled_root_fields: {},
      };
  }
}
