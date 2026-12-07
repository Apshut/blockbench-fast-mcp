// Bundle shim: Node's "zlib" from Blockbench's plugin-scoped require. "zlib" is on Blockbench's
// SAFE_APIS list (js/native_apis.ts), so no permission dialog is shown. See ../../README.md.
/* global requireNativeModule */
module.exports = requireNativeModule('zlib');
