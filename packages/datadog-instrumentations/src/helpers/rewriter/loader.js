'use strict'

const Module = require('module')
const shimmer = require('../../../../datadog-shimmer')
const { rewrite } = require('./')

/** @type {(() => void) | undefined} */
let onFirstRequireEsm

/** @param {() => void} register */
exports.onFirstRequireEsm = function (register) {
  onFirstRequireEsm = register
}

// Bun's CommonJS loader never calls `Module.prototype._compile`; rewriting there is owned by the Bun onLoad plugin.
if (process.versions.bun === undefined) {
  shimmer.wrap(Module.prototype, '_compile', compile => function (content, filename, format) {
    // The entry point is already loaded, but Node hasn't linked its ESM dependencies yet.
    if (onFirstRequireEsm && (format === 'module' || format === 'module-typescript')) {
      const register = onFirstRequireEsm
      onFirstRequireEsm = undefined
      try {
        register()
      } catch (error) {
        require('../../../../dd-trace/src/log').error('Error registering ESM rewrite hook', error)
      }
    }
    return compile.call(this, rewrite(content, filename, format), filename, format)
  })
}
