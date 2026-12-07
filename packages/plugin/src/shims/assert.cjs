// Bundle shim for Node's "assert": pngjs only uses assert.ok. Blockbench does not expose "assert".
function ok(value, message) {
  if (!value) throw new Error(message || 'Assertion failed');
}
module.exports = ok;
module.exports.ok = ok;
