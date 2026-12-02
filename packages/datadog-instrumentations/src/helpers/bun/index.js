'use strict'

const satisfies = require('../../../../../vendor/dist/semifies')
const state = require('./state')

// Bun 1.4.6 fixes returning CommonJS source and falling through on undefined (oven-sh/bun#44833).
// 1.4.5 does not include the fix; until 1.4.6 is released, only its canary builds do.
const SUPPORTED_BUN_RANGE = '>=1.4.6'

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
      state.activate(() => require('./builtins').instrument())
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

function isSupportedBun () {
  const version = process.versions.bun
  return version !== undefined && satisfies(version, SUPPORTED_BUN_RANGE)
}

module.exports = { register }
