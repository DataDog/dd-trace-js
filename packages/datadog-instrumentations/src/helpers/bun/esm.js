'use strict'

const { readFileSync } = require('node:fs')
const Module = require('node:module')
const { dirname } = require('node:path')
const { fileURLToPath, pathToFileURL } = require('node:url')

const log = require('../../../../dd-trace/src/log')
const { isNodeBuiltinModuleName } = require('../shared-utils')
const { getBun } = require('./runtime')

/** @typedef {typeof import('import-in-the-middle/wrapper.mjs')} Wrapper */

// Bun keeps a query in a specifier as part of the module identity, so the
// facade at the file's own path can import the original without importing
// itself. Bun drops a query from a `file:` URL, so the facade imports paths.
const ORIGINAL_QUERY = '?dd-trace-bun-original'
const PLACEHOLDER = /(["'])(\.\/__iitm_[\w-]+__\.js)\1/g

/** @type {Wrapper['createWrapperModuleSync']|null|undefined} */
let createWrapperModuleSync

/**
 * Generate an import-in-the-middle facade that registers the module with the
 * existing `Hook`s. It re-exports the original, which is loaded at the same
 * path with {@link ORIGINAL_QUERY}.
 *
 * @param {string} filename
 * @param {string} source
 * @param {string} name The package name.
 * @param {boolean} entry Whether the file is the package's entry point.
 * @returns {string|undefined}
 */
function createFacade (filename, source, name, entry) {
  const create = getCreateWrapperModuleSync()
  if (!create) return

  const url = pathToFileURL(filename).href
  // import-in-the-middle matches a package hook on the importing specifier.
  const specifier = entry ? name : url
  const { code, imports } = create({ url, source, specifier, resolve, load })

  /** @type {Map<string, string>} */
  const paths = new Map()
  for (const { specifier, kind, url } of imports) {
    if (kind === 'original') {
      paths.set(specifier, filename + ORIGINAL_QUERY)
    } else {
      paths.set(specifier, url.startsWith('file:') ? fileURLToPath(url) : url)
    }
  }
  return code.replaceAll(PLACEHOLDER, (match, quote, placeholder) => {
    const path = paths.get(placeholder)
    return path === undefined ? match : JSON.stringify(path)
  })
}

/**
 * @param {string} path
 * @returns {string|undefined}
 */
function getOriginal (path) {
  if (path.endsWith(ORIGINAL_QUERY)) return path.slice(0, -ORIGINAL_QUERY.length)
}

function getCreateWrapperModuleSync () {
  if (createWrapperModuleSync === undefined) {
    try {
      ({ createWrapperModuleSync } = /** @type {Wrapper} */ (require('import-in-the-middle/wrapper.mjs')))
    } catch (error) {
      createWrapperModuleSync = null
      log.warn('Experimental Bun ESM instrumentation requires the import-in-the-middle wrapper API: %s', error)
    }
  }
  return createWrapperModuleSync
}

/**
 * Resolve re-exports the way Bun loads them: `export *` with import conditions
 * and CommonJS re-exports with require conditions.
 *
 * @param {string} specifier
 * @param {{ parentURL: string, kind: 'import'|'require' }} context
 */
function resolve (specifier, { parentURL, kind }) {
  const parent = fileURLToPath(parentURL)
  const resolved = kind === 'require'
    ? Module.createRequire(parent).resolve(specifier)
    : getBun().resolveSync(specifier, dirname(parent))

  if (isNodeBuiltinModuleName(resolved)) {
    return { url: resolved.startsWith('node:') ? resolved : `node:${resolved}`, format: 'builtin' }
  }
  return { url: pathToFileURL(resolved).href }
}

/**
 * @param {string} url
 */
function load (url) {
  return { source: readFileSync(fileURLToPath(url)) }
}

module.exports = { createFacade, getOriginal }
