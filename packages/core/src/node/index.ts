/**
 * Node-only code (filesystem): root confinement and the model store with history.
 * Import as `@bbmcp/core/node` (never from the plugin). See ./README.md.
 */
export { WRITE_EXTENSIONS, assignRootNames, createPathGuard, type GuardRoot, type PathGuard, type PathGuardOptions } from './path-guard.js';
export {
  createModelStore,
  type HistoryEntry,
  type LoadedModel,
  type ModelStore,
  type ModelStoreOptions,
} from './model-store.js';
