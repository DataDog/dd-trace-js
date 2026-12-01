'use strict'

const satisfies = require('../../../../../vendor/dist/semifies')

// Bun 1.4.6 fixes returning CommonJS source and falling through on undefined (oven-sh/bun#44833).
// 1.4.5 does not include the fix; until 1.4.6 is released, only its canary builds do.
const SUPPORTED_BUN_RANGE = '>=1.4.6'

let isRequested = false
/** @type {boolean|undefined} */
let installed

/**
 * Opt in to the experimental Bun ESM/CJS instrumentation. Only the `dd-trace/bun` entry points call this, and
 * they must run before the tracer loads: the tracer chooses between this plugin and require-in-the-middle once.
 */
function register () {
  if (installed === undefined) {
    isRequested = true
    if (!isSupportedBun()) {
      process.emitWarning(`dd-trace's experimental Bun loader requires Bun ${SUPPORTED_BUN_RANGE}; it is disabled.`)
    }
  } else if (!isRequested) {
    process.emitWarning(
      "dd-trace's experimental Bun loader must load before the tracer, " +
      'such as with `bun --preload dd-trace/bun`; it is disabled.'
    )
  }
  return install()
}

/**
 * Whether the experimental Bun ESM/CJS instrumentation is active. The first call decides, after which it owns the
 * CommonJS files of instrumented packages, so require-in-the-middle is not needed.
 */
function install () {
  installed ??= isRequested && isSupportedBun() && require('./loader').install()
  return installed
}

function isSupportedBun () {
  const version = process.versions.bun
  return version !== undefined && satisfies(version, SUPPORTED_BUN_RANGE)
}

/**
 * Apply the hooks of the instrumented builtins. Bun loads no file for a builtin,
 * so the onLoad plugin never sees one.
 */
function instrumentBuiltins () {
  if (install()) require('./builtins').instrument()
}

module.exports = { install, instrumentBuiltins, register }
