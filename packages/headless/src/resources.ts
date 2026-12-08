/**
 * MCP resources and prompts of the headless server.
 *
 * Resources:
 * - `bbmodel://{+path}`                   outline of a model (text), listed for the models under the root
 * - `bbmodel://{+path}/textures/{name}`   a texture of a model as PNG (base64 blob)
 * - `bbmcp://reference/java-block`        Java block/item limits (text/markdown)
 * - `bbmcp://reference/bedrock-entity`    Bedrock entity limits (text/markdown)
 * - `bbmcp://guide/style`                 modeling style guide (text/markdown)
 * `{+path}` (RFC 6570 reserved expansion) lets the path keep its "/" separators. The textures
 * template is registered first: the SDK matches templates in registration order.
 *
 * Prompts (slash commands in Claude Code): new-model (subject, format), review (file), texture-pass (file).
 */
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { BbmcpError, decodeTextureImage, encodePng, formatOutline } from '@bbmcp/core';
import type { HeadlessContext } from './handlers.js';
import { STYLE_GUIDE, bedrockEntitySheet, javaBlockSheet, lintSheet } from './reference.js';

const MAX_LISTED_MODELS = 200;

export function bbmodelUri(rel: string): string {
  return 'bbmodel://' + rel.split('/').map(encodeURIComponent).join('/');
}

function decodeVar(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v.join(',') : (v ?? '');
  try {
    return decodeURIComponent(s);
  } catch {
    throw new BbmcpError('INVALID_ARGUMENT', `Malformed resource URI component "${s}".`);
  }
}

export function registerResources(server: McpServer, ctx: HeadlessContext): void {
  server.registerResource(
    'model-texture',
    new ResourceTemplate('bbmodel://{+path}/textures/{name}', { list: undefined }),
    { title: 'Model texture (PNG)', description: 'A texture of a .bbmodel under the root, as PNG. name = texture name or id.', mimeType: 'image/png' },
    async (uri, vars) => {
      const loaded = await ctx.store.load(decodeVar(vars['path']));
      const uuid = loaded.doc.resolveTexture(decodeVar(vars['name']));
      const info = loaded.doc.texture(uuid)!;
      const read = ctx.store.externalTextureReader(loaded.abs);
      const decoded = decodeTextureImage(info.data, { readExternal: (t) => read(t as { path?: string; relative_path?: string }) });
      if (!decoded.image) throw new BbmcpError('FILE_NOT_FOUND', `Texture "${info.name}" has no readable pixels: ${decoded.message}`);
      return { contents: [{ uri: uri.href, mimeType: 'image/png', blob: Buffer.from(encodePng(decoded.image)).toString('base64') }] };
    },
  );

  server.registerResource(
    'model-outline',
    new ResourceTemplate('bbmodel://{+path}', {
      list: async () => {
        const page = await ctx.store.list('**/*.bbmodel', MAX_LISTED_MODELS);
        return {
          resources: page.files.map((f) => ({ uri: bbmodelUri(f.rel), name: f.rel, title: `Outline of ${f.rel}`, mimeType: 'text/plain' })),
        };
      },
    }),
    { title: 'Model outline', description: 'Outline of a .bbmodel under the root: one line per node "name #id from→to rot pivot tex".', mimeType: 'text/plain' },
    async (uri, vars) => {
      const loaded = await ctx.store.load(decodeVar(vars['path']));
      const doc = loaded.doc;
      const c = doc.counts();
      const head = `${doc.name} (${doc.format}) ${loaded.rel} revision ${loaded.revision}: ${c.groups} groups, ${c.cubes} cubes, ${c.meshes} meshes, ${c.textures} textures`;
      const textures = doc.textures().map((t) => `texture ${t.name} #${t.id} ${t.width}x${t.height} -> ${bbmodelUri(loaded.rel)}/textures/${encodeURIComponent(t.name)}`);
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: [head, formatOutline(doc), ...textures].join('\n') }] };
    },
  );

  const text = (name: string, uri: string, title: string, description: string, body: () => string) =>
    server.registerResource(name, uri, { title, description, mimeType: 'text/markdown' }, async (u) => ({
      contents: [{ uri: u.href, mimeType: 'text/markdown', text: body() }],
    }));
  text('java-block-reference', 'bbmcp://reference/java-block', 'Java block/item reference', 'Minecraft Java block/item model limits (bounds, rotation per game version, textures) and the rules model_validate checks.', () => `${javaBlockSheet()}\n${lintSheet()}\n`);
  text('bedrock-entity-reference', 'bbmcp://reference/bedrock-entity', 'Bedrock entity reference', 'Minecraft Bedrock entity geometry limits (bones, pivots, box UV, texture size) and the rules model_validate checks.', () => `${bedrockEntitySheet()}\n${lintSheet()}\n`);
  text('style-guide', 'bbmcp://guide/style', 'Modeling style guide', 'Workflow and art direction for Blockbench models: silhouette first, 16 px per block, mirroring, small hue-shifted palettes, review checklist.', () => STYLE_GUIDE);
}

const FORMATS = ['java_block', 'java_item', 'bedrock_entity', 'generic'] as const;

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'model';
}

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'new-model',
    {
      title: 'New Blockbench model',
      description: 'Build a new model of a subject in a format, with as few tool calls as possible.',
      argsSchema: z.object({
        subject: z.string().describe('What to model, e.g. "a hanging iron lantern".'),
        format: z.enum(FORMATS).optional().describe('java_block (default), java_item, bedrock_entity or generic.'),
      }),
    },
    ({ subject, format }) => {
      const fmt = format ?? 'java_block';
      const file = `${slug(subject)}.bbmodel`;
      return {
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Create a ${fmt} Blockbench model of: ${subject}.

Work in few turns (read resource bbmcp://guide/style for the art direction):
1. model_create {file: "${file}", template: "${fmt}"} (pick a texture_size that fits the detail).
2. ONE model_edit batch that blocks out the whole shape: add_tree with nested groups and cubes, "as" labels and "$label" references, mirror:"x" for left/right parts, duplicate for repeats. 16 px = 1 block; cube from/to are absolute coordinates. Look at the image the result returns.
3. ONE texture_edit batch: a ramp of 3-5 hue-shifted tones per material, then fill/rect/pixels. Use uv_overlay to see where faces land.
4. model_render (sheet; also silhouette:true) and fix what looks wrong in one more model_edit.
5. model_validate, apply its suggested_ops with model_edit, then export with model_convert${fmt === 'bedrock_entity' ? ' {format: "bedrock_geometry"}' : fmt === 'generic' ? ' {format: "png"}' : ` {format: "${fmt}"}`}.`,
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'review',
    {
      title: 'Review a model',
      description: 'Render a contact sheet, validate, and critique a model against a checklist.',
      argsSchema: z.object({ file: z.string().describe('The .bbmodel to review, relative to the root.') }),
    },
    ({ file }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Review the Blockbench model "${file}". In ONE turn call, in parallel: model_render {file: "${file}"} (sheet), model_render {file: "${file}", views: ["iso"], silhouette: true}, and model_validate {file: "${file}"}.
Then critique it with this checklist:
- Silhouette: does the shape read clearly at thumbnail size?
- Proportions and scale: 16 px = 1 block; consistent texel density.
- Symmetry: mirrored parts really mirror each other (_l/_r names).
- Texturing: every visible face textured, small hue-shifted palettes, no pillow shading, no stretched texels.
- Technical: no z-fighting, no floating parts, pivots at joints, no validation errors.
List concrete fixes as model_edit / texture_edit ops (include the validator's suggested_ops), most important first.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'animate',
    {
      title: 'Animate a model',
      description: 'Create an animation of a Bedrock or generic model (bones = groups) and check its frames.',
      argsSchema: z.object({
        file: z.string().describe('The .bbmodel to animate, relative to the root.'),
        motion: z.string().describe('What to animate, e.g. "a looping walk cycle" or "a head-butt attack".'),
      }),
    },
    ({ file, motion }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Animate "${file}": ${motion}.
1. model_inspect {file: "${file}"} for the bones (groups) and their pivots (@x,y,z); pivots must sit at the joints (fix with model_edit set_pivot first).
2. ONE animation_edit batch: create_animation (name "animation.<model>.<action>" for Bedrock, loop "loop" for cycles, a length), then set_keyframes per bone (rotation in degrees added to the rest pose, position in px, scale factors; catmullrom for smooth motion), and copy_keyframes for symmetric parts (offset: half the length for the opposite phase, mirror: true for left/right). The first and last keyframe of a loop should match.
3. Look at the 4 frames the result returns; model_render {file: "${file}", animation, time: [...], views: ["front", "right"]} for a closer look. Fix with set_keyframes (same time = replace).
4. model_validate (lint.anim_* rules), then model_convert {format: "bedrock_animation"} to export.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'texture-pass',
    {
      title: 'Texture pass',
      description: 'Paint the textures of a model: palette ramps, per-face painting, UV check.',
      argsSchema: z.object({
        file: z.string().describe('The .bbmodel to texture, relative to the root.'),
        style: z.string().optional().describe('Optional art direction, e.g. "weathered iron, warm glow".'),
      }),
    },
    ({ file, style }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Do a texture pass on "${file}"${style ? ` (art direction: ${style})` : ''}.
1. model_inspect {file: "${file}", detail: "summary"} and model_render {file: "${file}", uv: true} to see the textures and where each face's UV lands.
2. If faces overlap or lack UVs, fix them first with model_edit auto_uv.
3. ONE texture_edit batch: a ramp (3-5 tones, hue-shifted: cooler shadows, warmer highlights) per material, then fill / rect / line / pixels using "$ramp.N" colors. Light from above; no pillow shading. Set uv_overlay: true to check the result.
4. model_render the sheet, then model_validate to catch untextured faces or unused textures.`,
          },
        },
      ],
    }),
  );
}
