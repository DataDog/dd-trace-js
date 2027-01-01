'use strict'

const satisfies = require('../../../../../vendor/dist/semifies')
const state = require('./state')

// Bun 1.5.0 includes the onLoad fixes for CommonJS source and undefined fallthrough (oven-sh/bun#44833).
const SUPPORTED_BUN_RANGE = '>=1.5.0'

function isSupportedBun () {
  const version = process.versions.bun
  return version !== undefined && satisfies(version, SUPPORTED_BUN_RANGE)
}

// Defer loading builtins until the tracer has registered its hooks.
function activate () {
  if (process.versions.bun && !state.isLocked() && !state.isActive()) {
    state.activate(() => require('./builtins').instrument())
  }
}

/** @typedef {{ path: string }} OnLoadArgs */
/**
 * @typedef {object} PluginBuilder
 * @property {(options: { filter: RegExp, namespace: string }, callback: (args: OnLoadArgs) => unknown) => void} onLoad
 */
/**
 * @typedef {object} BunTranspiler
 * @property {(code: string) => { exports: string[], imports: Array<{ kind: string, path: string }> }} scan
 */
/**
 * @typedef {object} BunRuntime
 * @property {(options: { name: string, setup(build: PluginBuilder): void }) => void} plugin
 * @property {(specifier: string, parent: string) => string} resolveSync
 * @property {new (options: { loader: string }) => BunTranspiler} Transpiler
 */

/**
 * Only call on Bun; `install()` of the loader checks for the plugin API before using it.
 */
function getBun () {
  return /** @type {typeof globalThis & { Bun: BunRuntime }} */ (globalThis).Bun
}

module.exports = { activate, getBun, isSupportedBun, SUPPORTED_BUN_RANGE }
