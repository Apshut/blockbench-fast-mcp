// Bundle shim: Node's "buffer" from Blockbench's plugin-scoped require. "buffer" is on Blockbench's
// SAFE_APIS list (js/native_apis.ts), so no permission dialog is shown. See ../../README.md.
/* global requireNativeModule */
module.exports = requireNativeModule('buffer');
