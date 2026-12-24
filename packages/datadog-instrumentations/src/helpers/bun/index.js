'use strict'

const { activate, isSupportedBun, SUPPORTED_BUN_RANGE } = require('./runtime')
const state = require('./state')

let isRequested = false

/**
 * Opt in to the experimental Bun ESM/CJS instrumentation. Only the `dd-trace/bun` entry points call this, and
 * they must run before the tracer loads: the tracer chooses between this plugin and require-in-the-middle once.
 */
function register () {
  if (state.isActive()) return true

  if (!state.isLocked()) {
    if (isRequested) return false
    isRequested = true

    if (!isSupportedBun()) {
      process.emitWarning(`dd-trace's experimental Bun loader requires Bun ${SUPPORTED_BUN_RANGE}; it is disabled.`)
      return false
    }

    if (require('./loader').install()) {
      activate()
      return true
    }
    return false
  }

  if (!isRequested) {
    process.emitWarning(
      "dd-trace's experimental Bun loader must load before the tracer, " +
      'such as with `bun --preload dd-trace/bun`; it is disabled.'
    )
  }
  return false
}

module.exports = { register }
