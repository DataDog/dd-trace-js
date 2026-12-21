'use strict'

const Module = require('module')
const shimmer = require('../../../../datadog-shimmer')
const { getRewriteTarget } = require('./targets')
const { rewrite } = require('./')

/** @type {(() => void) | undefined} */
let onFirstRequireEsm

/** @param {() => void} register */
exports.onFirstRequireEsm = function (register) {
  onFirstRequireEsm = register
}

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

if (process.versions.bun) {
  // Bun compiles CommonJS natively without calling `Module.prototype._compile`, and only consults
  // `Module._extensions` for `.cjs` files once a handler is registered for that extension. Its native
  // handler does compile through `module._compile` once that is overridden, so rewrite targets wrap
  // the module's current `_compile`, keeping any wrapper another hook installed before this one.
  const compileJs = Module._extensions['.js']

  for (const extension of ['.js', '.cjs']) {
    const compileExtension = Module._extensions[extension] ?? compileJs

    Module._extensions[extension] = function (module, filename) {
      if (getRewriteTarget(filename.replaceAll('\\', '/'))) {
        const compile = module._compile

        module._compile = function (content, filename, format) {
          return compile.call(this, rewrite(content, filename, format), filename, format)
        }
      }
      return compileExtension.call(this, module, filename)
    }
  }
}
