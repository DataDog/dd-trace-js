'use strict'

const { readFileSync } = require('node:fs')
const Module = require('node:module')
const { join } = require('node:path')

const hooks = require('../hooks')
const { matchesInstrumentation } = require('../instrumentation-utils')
const instrumentations = require('../instrumentations')
const { getBun } = require('./runtime')

const loadedHooks = new Set()

/**
 * @typedef {object} HookedPackage
 * @property {string} name
 * @property {string} path The package name for its entry point, otherwise `name/file`.
 * @property {boolean} entry
 * @property {boolean} wrapEsm Whether an ESM file needs an import-in-the-middle facade.
 * @property {string|undefined} version
 * @property {string} baseDir
 */

/**
 * @param {string} name
 * @param {string} path
 * @param {string|undefined} version
 */
function isInstrumented (name, path, version) {
  if (!loadedHooks.has(name)) {
    const hook = hooks[name]
    // Loading the integration adds its hooks to `instrumentations`.
    ;(typeof hook === 'function' ? hook : hook.fn)()
    loadedHooks.add(name)
  }
  return instrumentations[name]?.some(entry => matchesInstrumentation(name, version, path, entry)) === true
}

/** @param {() => string} resolve */
function resolveEntryPoint (resolve) {
  let entryPoint
  try {
    entryPoint = resolve()
  } catch {
    // A package without an entry point for these conditions only has internal files.
  }
  return entryPoint
}

/**
 * Bun's onLoad only gives us a filename. Resolve both entry points once per package,
 * keeping each build's resolution cache independent of the runtime and other builds.
 */
function createPackageMatcher () {
  /** @type {Map<string, { entryPoints: Array<string|undefined>, version: string|undefined }>} */
  const packages = new Map()

  /**
   * @param {string} filename
   * @param {{ name: string, basedir: string, path: string }} details
   * @returns {HookedPackage|undefined}
   */
  return function matchPackage (filename, { name, basedir, path }) {
    if (!Object.hasOwn(hooks, name)) return
    let cached = packages.get(basedir)
    if (!cached) {
      const packageJsonPath = join(basedir, 'package.json')
      const entryPoints = [
        resolveEntryPoint(() => getBun().resolveSync(name, basedir)),
        resolveEntryPoint(() => Module.createRequire(packageJsonPath).resolve(name)),
      ]
      cached = { entryPoints, version: undefined }
      try {
        cached.version = JSON.parse(readFileSync(packageJsonPath, 'utf8')).version
      } catch {
        // Without a version, the bundler dispatcher matches every version range.
      }
      packages.set(basedir, cached)
    }

    const { version } = cached
    const entry = cached.entryPoints.includes(filename)
    const modulePath = entry ? name : `${name}/${path.replaceAll('\\', '/')}`
    if (!isInstrumented(name, modulePath, version)) return
    const wrapEsm = entry || hooks[name].esmFirst === true
    return { name, path: modulePath, entry, version, baseDir: basedir, wrapEsm }
  }
}

module.exports = { createPackageMatcher, isInstrumented }
