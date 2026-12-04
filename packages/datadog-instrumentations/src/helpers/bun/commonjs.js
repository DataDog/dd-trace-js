'use strict'

const dc = require('dc-polyfill')

const LOADED = 'dd-trace.bun.commonjs.loaded'
const PREFIX = ';(function (exports, require, module, __filename, __dirname) {'
const SUFFIX = '\n}).call(this, exports, require, module, __filename, __dirname)\n' +
  `;globalThis[Symbol.for(${JSON.stringify(LOADED)})]?.(module, `
const SHEBANG = /^#![^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029])?/

// The dispatcher in bundler-register.js applies the hooks of each module published here.
const bundlerLoadChannel = dc.channel('dd-trace:bundler:load')

/**
 * @typedef {object} Payload
 * @property {string} package
 * @property {string} path The package name for its entry point, otherwise `name/file`.
 * @property {string} [version]
 * @property {string} baseDir
 * @property {unknown} [module]
 */

/**
 * Wrap the body to regain control after it completes, whether `import` or
 * `require()` loaded the module, including after a top-level `return`, but not
 * after an exception. The body keeps its line numbers.
 *
 * @param {string} source
 * @param {Payload} payload
 */
function wrap (source, payload) {
  const shebang = SHEBANG.exec(source)?.[0] ?? ''
  return `${shebang}${PREFIX}${source.slice(shebang.length)}${SUFFIX}${JSON.stringify(payload)})\n`
}

/**
 * Hand the exports to the same dispatcher that bundled modules use. Bun loads
 * each file once, so the hooks see each module once.
 *
 * @param {{ exports: unknown }} module
 * @param {Payload} payload
 */
function loaded (module, payload) {
  payload.module = module.exports
  bundlerLoadChannel.publish(payload)
  if (payload.module !== module.exports) module.exports = payload.module
}

function install () {
  globalThis[Symbol.for(LOADED)] = loaded
}

module.exports = { bundlerLoadChannel, install, wrap }
