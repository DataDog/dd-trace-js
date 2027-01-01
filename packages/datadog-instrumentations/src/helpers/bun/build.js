'use strict'

const { readFileSync } = require('node:fs')
const { dirname } = require('node:path')

const parse = require('../../../../../vendor/dist/module-details-from-path')
const createBundlerLog = require('../bundler-log')
const { instrument, packagePathPattern } = require('../bundler-transform')
const { getDisabledInstrumentations } = require('../instrumentation-utils')
const { createFacade, getOriginal } = require('./esm')
const { getFormat } = require('./format')
const { createPackageMatcher } = require('./packages')
const { isSupportedBun, SUPPORTED_BUN_RANGE } = require('./runtime')

const state = JSON.stringify(require.resolve('./state'))
const ORIGINAL = 'dd-trace-original'
const log = createBundlerLog('bun/plugin')

/**
 * @typedef {{ filter: RegExp, namespace: string }} Filter
 * @typedef {{ path: string, suffix?: string, loader: string }} LoadArgs
 * @typedef {{ identifiers?: boolean, syntax?: boolean, whitespace?: boolean, keepNames?: boolean }} MinifyOptions
 * @typedef {object} Builder
 * @property {{ target?: string, compile?: unknown, minify?: boolean|MinifyOptions }} config
 * @property {(filter: Filter, callback: (args: LoadArgs) => unknown) => void} onLoad
 * @property {(filter: Filter, callback: (args: {path: string, importer: string}) => unknown) => void} onResolve
 */

/**
 * @param {string} path
 * @param {string} source
 * @param {import('./packages').HookedPackage} target
 */
function wrapEsm (path, source, target) {
  if (!target.version || !target.wrapEsm || getFormat(source, path) !== 'module') return
  const facade = createFacade(path, source, target.name, target.entry)
  if (!facade) return
  // IITM looks up the package version when the facade registers, before application code runs.
  const args = `${JSON.stringify(target.baseDir)}, ${JSON.stringify(target.version)}`
  return `require(${state}).registerVersion(${args})\n${facade}`
}

module.exports = function ddTracePlugin () {
  return {
    name: 'dd-trace',
    /** @param {Builder} build */
    setup (build) {
      if (build.config.target !== 'bun' && !build.config.compile) return
      if (!isSupportedBun()) {
        process.emitWarning(`dd-trace/bun/plugin requires Bun ${SUPPORTED_BUN_RANGE}; instrumentation is disabled.`)
        return
      }
      // AWS SDK operations and LangChain resources depend on constructor names.
      const { minify } = build.config
      if (minify === true) {
        build.config.minify = { identifiers: true, syntax: true, whitespace: true, keepNames: true }
      } else if (minify && minify.identifiers) {
        if (minify.keepNames === undefined) {
          build.config.minify = { ...minify, keepNames: true }
        } else if (!minify.keepNames) {
          process.emitWarning('dd-trace/bun/plugin: minify.keepNames: false can change AWS and LangChain span names.')
        }
      }

      const disabled = getDisabledInstrumentations()
      const matchPackage = createPackageMatcher()
      // AOT can reuse the facade for a query-suffixed import of the same file. Give the
      // original a separate identity while resolving its dependencies from its own directory.
      const originals = new Map()
      build.onResolve({ filter: /\?/, namespace: 'file' }, ({ path, importer }) => {
        const original = getOriginal(path)
        if (original !== importer || !originals.has(original)) return
        return { path: original, namespace: ORIGINAL }
      })
      build.onLoad({ filter: /.*/, namespace: ORIGINAL }, ({ path }) => originals.get(path))

      build.onLoad({ filter: /\.[cm]?js$/, namespace: 'file' }, ({ path, suffix, loader }) => {
        if (suffix || !packagePathPattern.test(path.replaceAll('\\', '/'))) return
        if (loader !== 'js' && loader !== 'jsx') return

        let result
        try {
          const details = parse(path)
          if (!details || disabled.has(details.name)) return
          const source = readFileSync(path, 'utf8')
          result = instrument({ source, resourcePath: path, warn: log.warn })
          const target = path.endsWith('.cjs') ? undefined : matchPackage(path, details)
          const contents = target && wrapEsm(path, source, target)
          if (contents) {
            originals.set(path, { contents: result?.code ?? source, loader, resolveDir: dirname(path) })
            return { contents, loader }
          }
        } catch (error) {
          log.warn('Could not instrument %s: %s', path, error)
        }
        return result ? { contents: result.code, loader } : undefined
      })
    },
  }
}
