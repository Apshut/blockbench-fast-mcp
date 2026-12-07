// Bundle shim for Node's "util": pngjs only calls util.inherits. Blockbench classes "util" as a
// requestable API (permission dialog), so a local implementation avoids an unnecessary prompt.
function inherits(ctor, superCtor) {
  Object.defineProperty(ctor, 'super_', { value: superCtor, writable: true, configurable: true });
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}
module.exports = { inherits };
