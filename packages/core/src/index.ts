/**
 * @bbmcp/core — pure library (no filesystem). Node-only code lives in `@bbmcp/core/node`.
 *
 * Module map (details in docs/ARCHITECTURE.md):
 *   bbmodel/   file format types, lossless parse/serialize          (foundation, frozen)
 *   doc/       ModelDoc: indexes, addressing, mutations, bounds     (foundation, frozen)
 *   image/     RGBA images, PNG, data URLs                          (foundation, frozen)
 *   contract/  zod schemas, tool metadata, instructions, errors     (foundation, frozen)
 *   templates/ model_create templates                              (foundation)
 *   ops/ + inspect/  op engine, diff, inspect formatter
 *   render/    software rasterizer
 *   texture/   texture ops, previews, UV overlay
 *   validate/ + convert/  rules, lints, converters
 *   animate/   animation ops, pose evaluation, Molang preview evaluator
 */
export * from './bbmodel/index.js';
export * from './doc/index.js';
export * from './image/index.js';
export * from './contract/index.js';
export * from './templates/index.js';
export * from './ops/index.js';
export * from './inspect/index.js';
export * from './render/index.js';
export * from './texture/index.js';
export * from './validate/index.js';
export * from './convert/index.js';
export * from './animate/index.js';
