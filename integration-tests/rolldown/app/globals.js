'use strict'

// Bundled CommonJS code reads these at runtime, which Node.js does not define in ES modules.
const builtin = ['node', 'path'].join(':')

module.exports = {
  dirname: __dirname,
  filename: __filename,
  separator: require(builtin).sep,
  tracer: require.resolve('dd-trace'),
}
