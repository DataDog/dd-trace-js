'use strict'

// Experimental Bun ESM/CJS instrumentation. A single Bun onLoad plugin applies
// Orchestrion rewriting and hands the modules of instrumented packages to the
// existing hooks: CommonJS through the bundler channel, ESM through
// import-in-the-middle facades.

const { readFileSync } = require('node:fs')
const Module = require('node:module')
const { dirname, isAbsolute, join } = require('node:path')

const { publishModuleLoad } = require('../../../../dd-trace/src/esm-module-load')
const log = require('../../../../dd-trace/src/log')
const parse = require('../../../../../vendor/dist/module-details-from-path')
const hooks = require('../hooks')
const { getDisabledInstrumentations, matchesInstrumentation } = require('../instrumentation-utils')
const instrumentations = require('../instrumentations')
const { rewrite } = require('../rewriter')
const { getRewriteTarget, isRewriteTargetName } = require('../rewriter/targets')
const commonjs = require('./commonjs')
const { getFormat } = require('./format')
const esm = require('./esm')
const { getBun } = require('./runtime')

/** @typedef {import('./runtime').OnLoadArgs} OnLoadArgs */
/**
 * @typedef {object} HookedPackage
 * @property {string} name
 * @property {string} path The package name for its entry point, otherwise `name/file`.
 * @property {boolean} entry
 * @property {string|undefined} version
 * @property {string} baseDir
 */

const disabledInstrumentations = getDisabledInstrumentations()
/** @type {Set<string>} */
const loadedHooks = new Set()
/** @type {Map<string, { entryPoints: Array<string|undefined>, version: string|undefined }>} */
const packages = new Map()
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

    const canRewrite = isRewriteTargetName(name)
    const canHook = original === undefined && Object.hasOwn(hooks, name)
    if (!canRewrite && !canHook) return

    const normalized = process.platform === 'win32' ? filename.replaceAll('\\', '/') : filename
    const target = canRewrite ? getRewriteTarget(normalized) : undefined
    // The original of a facade only needs rewriting; the facade connects its hooks.
    const hooked = canHook ? getHookedPackage(filename, details) : undefined
    const instrumented = hooked !== undefined && isInstrumented(hooked)
    if (!target && !instrumented) return

    const source = readFileSync(filename, 'utf8')
    // Only the facade of an ESM module imports its original.
    const format = original === undefined ? getFormat(source, filename) : 'module'
    if (!format) return

    if (instrumented) {
      const { path, entry, version, baseDir } = hooked
      if (format === 'commonjs') {
        const contents = target ? rewrite(source, filename, format, target) : source
        return { contents: commonjs.wrap(/** @type {string} */ (contents), { package: name, path, version, baseDir }) }
      }
      if (entry || hooks[name].esmFirst === true) {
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
  if (!isInstrumented({ name, path: name, version, baseDir, entry: false })) return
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

/**
 * @param {string} filename
 * @param {{ name: string, basedir: string, path: string }} details
 * @returns {HookedPackage}
 */
function getHookedPackage (filename, { name, basedir, path }) {
  let cached = packages.get(basedir)
  if (!cached) {
    // Bun's onLoad has no specifier. A bare import or require of the package name loads an entry point.
    // For names like `undici`, the bare specifier resolves to a Bun builtin, not a file in the npm package.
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

  const entry = cached.entryPoints.includes(filename)
  // The hook path format of require-in-the-middle and the bundler plugins.
  return {
    name,
    path: entry ? name : `${name}/${path.replaceAll('\\', '/')}`,
    entry,
    version: cached.version,
    baseDir: basedir,
  }
}

/**
 * @param {() => string} resolve
 */
function resolveEntryPoint (resolve) {
  try {
    return resolve()
  } catch {
    // A package without an entry point for these conditions only has internal files.
  }
}

/**
 * Whether an instrumentation hooks this file. Only these are read, wrapped, or
 * given a facade, as both require-in-the-middle and import-in-the-middle hooks
 * only apply to files that match.
 *
 * @param {HookedPackage} hooked
 */
function isInstrumented ({ name, path, version }) {
  if (!loadedHooks.has(name)) {
    const hook = hooks[name]
    // Loading the integration adds its hooks to `instrumentations`.
    ;(typeof hook === 'function' ? hook : hook.fn)()
    loadedHooks.add(name)
  }
  return instrumentations[name]?.some(entry => matchesInstrumentation(name, version, path, entry)) === true
}

module.exports = { install }
