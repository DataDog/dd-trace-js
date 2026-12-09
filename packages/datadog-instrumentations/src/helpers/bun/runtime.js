'use strict'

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

module.exports = { getBun }
