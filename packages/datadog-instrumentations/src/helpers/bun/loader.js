'use strict'

// Experimental Bun ESM/CJS instrumentation. A single Bun onLoad plugin applies
// Orchestrion rewriting and hands the modules of instrumented packages to the
// existing hooks: CommonJS through the bundler channel, ESM through
// import-in-the-middle facades.

const { readFileSync } = require('node:fs')
const { dirname, isAbsolute, join } = require('node:path')

const { publishModuleLoad } = require('../../../../dd-trace/src/esm-module-load')
const log = require('../../../../dd-trace/src/log')
const parse = require('../../../../../vendor/dist/module-details-from-path')
const { getDisabledInstrumentations } = require('../instrumentation-utils')
const { rewrite } = require('../rewriter')
const { getRewriteTarget, isRewriteTargetName } = require('../rewriter/targets')
const commonjs = require('./commonjs')
const { getFormat } = require('./format')
const esm = require('./esm')
const { createPackageMatcher, isInstrumented } = require('./packages')
const { getBun } = require('./runtime')

/** @typedef {import('./runtime').OnLoadArgs} OnLoadArgs */

const disabledInstrumentations = getDisabledInstrumentations()
const matchPackage = createPackageMatcher()
/** @type {Set<string>} */
const reportedPackages = new Set()

let installed = false

function install () {
  if (installed) return true
  const Bun = getBun()
  if (typeof Bun?.plugin !== 'function') return false

  try {
    commonjs.install()
    Bun.plugin({
      name: 'dd-trace',
      setup ({ onLoad }) {
        // A query is only handled for the original of an ESM facade.
        const filter = /[/\\](?:node_modules[/\\].+\.[cm]?js(?:\?|$)|runtime[/\\]library\.js$)/
        onLoad({ filter, namespace: 'file' }, load)
      },
    })
    installed = true
  } catch (error) {
    log.error('Could not register the experimental Bun ESM/CJS instrumentation: %s', error)
  }
  return installed
}

/**
 * @param {OnLoadArgs} args
 */
function load ({ path }) {
  if (!isAbsolute(path)) return

  const original = esm.getOriginal(path)
  if (original === undefined && path.includes('?')) return
  const filename = original ?? path

  try {
    const details = parse(filename)
    if (!details) return loadGeneratedPrismaClient(filename)
    if (original === undefined) reportPackage(filename, details.basedir)

    const { name } = details
    if (disabledInstrumentations.has(name)) return

    const target = isRewriteTargetName(name)
      ? getRewriteTarget(process.platform === 'win32' ? filename.replaceAll('\\', '/') : filename)
      : undefined
    // The original of a facade only needs rewriting; the facade connects its hooks.
    const hooked = original === undefined ? matchPackage(filename, details) : undefined
    if (!target && !hooked) return

    const source = readFileSync(filename, 'utf8')
    // Only the facade of an ESM module imports its original.
    const format = original === undefined ? getFormat(source, filename) : 'module'
    if (!format) return

    if (hooked) {
      const { path, entry, version, baseDir } = hooked
      if (format === 'commonjs') {
        const contents = target ? rewrite(source, filename, format, target) : source
        return { contents: commonjs.wrap(/** @type {string} */ (contents), { package: name, path, version, baseDir }) }
      }
      if (hooked.wrapEsm) {
        // The original loads separately and is rewritten then.
        const facade = createFacade(filename, source, name, entry)
        if (facade) return { contents: facade }
      }
    }
    if (!target) return

    const contents = rewrite(source, filename, format, target)
    // Let Bun choose the loader for the file, including any import attributes.
    if (contents !== source) return { contents }
  } catch (error) {
    log.debug('Could not instrument Bun module %s: %s', filename, error)
  }
}

/**
 * Prisma's custom output uses require('./runtime/library.js') outside node_modules.
 * Bun only gives us the resolved path, so verify the generated package name before wrapping.
 *
 * @param {string} filename
 */
function loadGeneratedPrismaClient (filename) {
  const name = './runtime/library.js'
  if (disabledInstrumentations.has(name)) return

  const baseDir = dirname(dirname(filename))
  const pkg = JSON.parse(readFileSync(join(baseDir, 'package.json'), 'utf8'))
  if (!/^prisma-client-[a-f0-9]{64}$/.test(pkg.name) || !pkg.version) return

  const { version } = pkg
  if (!isInstrumented(name, name, version)) return
  const source = readFileSync(filename, 'utf8')
  return { contents: commonjs.wrap(source, { package: name, path: name, version, baseDir }) }
}

/**
 * Without a facade, the module loads unwrapped, but keeps any rewrite.
 *
 * @param {string} filename
 * @param {string} source
 * @param {string} name
 * @param {boolean} entry
 */
function createFacade (filename, source, name, entry) {
  try {
    return esm.createFacade(filename, source, name, entry)
  } catch (error) {
    log.debug('Could not create an ESM facade for Bun module %s: %s', filename, error)
  }
}

/**
 * Report the first loaded file of each package, as require-in-the-middle and
 * the Node.js loader do, for consumers such as dependency telemetry.
 *
 * @param {string} filename
 * @param {string} basedir
 */
function reportPackage (filename, basedir) {
  if (reportedPackages.has(basedir)) return
  reportedPackages.add(basedir)
  publishModuleLoad(filename)
}

module.exports = { install }
