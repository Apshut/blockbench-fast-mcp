// Bundle shim for the free global `process`. Blockbench deletes window.process for plugins, so
// any bundled `process.*` reference would throw "process is not defined". The only ones left are
// pngjs's async stream code (process.nextTick; core uses the sync PNG API, so it is never
// reached). esbuild `inject` points every free `process` at this object, so such a call would
// queue a microtask instead of crashing, and the bundle has no free `process` reference at all.
export const process = {
  nextTick(fn, ...args) {
    queueMicrotask(() => fn(...args));
  },
};
