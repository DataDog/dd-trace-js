'use strict'

const { runBeforeExitHandlers } = require('./before-exit')

if (!global._ddtrace) {
  const ddTraceSymbol = Symbol.for('dd-trace')

  // Set up beforeExitHandlers before loading the tracer so that modules loaded
  // during require('./src') can register handlers.
  Object.defineProperty(globalThis, ddTraceSymbol, {
    value: {
      beforeExitHandlers: new Set(),
      // Handler hooks may have populated Lambda caches before the tracer was initialized.
      lambda: globalThis[ddTraceSymbol]?.lambda,
    },
    enumerable: false,
    configurable: true,
    writable: false,
  })

  process.once('beforeExit', function mainBeforeExit () {
    if (globalThis[ddTraceSymbol]?.beforeExitHandlers) {
      runBeforeExitHandlers(globalThis[ddTraceSymbol].beforeExitHandlers)
    }
  })

  // Cold start capture must subscribe before tracer modules load; elsewhere, load none of it.
  const { getEnvironmentVariable } = require('./config/helper')
  if (getEnvironmentVariable('AWS_LAMBDA_FUNCTION_NAME') !== undefined) {
    require('./lambda/cold-start').initialize()
  }

  const TracerProxy = require('.')

  Object.defineProperty(global, '_ddtrace', {
    value: new TracerProxy(),
    enumerable: false,
    configurable: true,
    writable: true,
  })
}

module.exports = global._ddtrace
// Static aliases so cjs-module-lexer surfaces them as ESM named exports
// (`import { tracer } from 'dd-trace'`).
module.exports.tracer = global._ddtrace
module.exports.default = global._ddtrace
