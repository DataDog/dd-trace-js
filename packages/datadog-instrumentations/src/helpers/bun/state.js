'use strict'

// Lightweight coordination between the tracer's CJS/builtin startup and the opt-in
// `dd-trace/bun` entry points. Kept free of loader dependencies so bundlers tracing
// `dd-trace` do not pull in the Bun plugin or `import-in-the-middle/wrapper.mjs`.

let active = false
let locked = false
/** @type {(() => void)|undefined} */
let instrumentBuiltinsFn
/** @type {Map<string, string>|undefined} */
let bundledVersions

/**
 * Standalone builds have no package.json on disk for import-in-the-middle hooks.
 * @param {string} baseDir
 * @param {string} version
 */
function registerVersion (baseDir, version) {
  bundledVersions ??= new Map()
  bundledVersions.set(baseDir, version)
}

/** @param {string} baseDir */
function getBundledVersion (baseDir) {
  return bundledVersions?.get(baseDir)
}

function isActive () {
  return active
}

function isLocked () {
  return locked
}

/**
 * Mark the experimental Bun loader active and record its startup builtin patcher.
 *
 * @param {() => void} onInstrumentBuiltins
 */
function activate (onInstrumentBuiltins) {
  active = true
  instrumentBuiltinsFn = onInstrumentBuiltins
}

/**
 * Freeze the choice between the Bun onLoad plugin and require-in-the-middle.
 * Returns whether the Bun loader is active.
 */
function lock () {
  locked = true
  return active
}

/**
 * Apply the registered builtin instrumentation once, if the Bun loader is active.
 */
function instrumentBuiltins () {
  const fn = instrumentBuiltinsFn
  instrumentBuiltinsFn = undefined
  fn?.()
}

module.exports = { activate, instrumentBuiltins, isActive, isLocked, lock, registerVersion, getBundledVersion }
