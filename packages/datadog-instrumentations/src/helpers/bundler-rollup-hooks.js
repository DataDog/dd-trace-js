'use strict'

const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')

const { getValueFromEnvSources } = require('../../../dd-trace/src/config/helper')
const { createEsmResolver, createEsmWrapper } = require('./bundler-esm-exports')
const {
  classify,
  instrument,
  packagePathPattern,
} = require('./bundler-transform')
const { getGitMetadataBanner } = require('./bundler-utils')

// Relative, absolute and package `imports` specifiers may resolve to an instrumented file, bare specifiers only when
// they name an instrumented package.
const RESOLVE_ID_PATTERN = new RegExp(String.raw`^(?:[./#]|[A-Za-z]:[/\\])|${packagePathPattern.source}`)
const NODE_MODULES = '/node_modules/'
const TRACER_DIRECTORY = `${fs.realpathSync(path.join(__dirname, '..', '..', '..', '..')).replaceAll('\\', '/')}/`
// Optional dependencies of the tracer, required lazily. They must stay out of the bundle: some are native addons and
// any of them may be missing at runtime.
const OPTIONAL_DEPENDENCY_PATTERN =
  /^(@datadog\/(?:libdatadog(?:-extras)?|native-appsec|native-iast-taint-tracking|native-metrics|pprof|wasm-js-rewriter)|@opentelemetry\/api(?:-logs)?|oxc-parser)(?:\/|$)/
// Pure JavaScript optional dependencies the application may import too. When installed, they are bundled, so the
// tracer and the application share one copy that does not need to be deployed next to the bundle.
const BUNDLED_WHEN_INSTALLED = ['@opentelemetry/api', '@opentelemetry/api-logs']
const mergedFunctions = new WeakSet()

/**
 * @typedef {import('./bundler-utils').BundlerLog} BundlerLog
 * @typedef {(id: string, parentId: string | undefined, isResolved: boolean) => unknown} ExternalFunction
 * @typedef {string | RegExp | ExternalFunction | Array<string | RegExp | ExternalFunction>} External
 * @typedef {{ warn: (message: string) => void }} TransformContext
 * @typedef {{ external?: boolean | string, id: string }} ResolvedId
 * @typedef {{ isEntry?: boolean, skipSelf?: boolean }} ResolveOptions
 * @typedef {{
 *   environment?: object,
 *   resolve: (source: string, importer: string | undefined, options: ResolveOptions) => Promise<ResolvedId | null>,
 *   warn: (message: string) => void,
 * }} ResolveContext
 */

/**
 * Creates the hooks instrumenting bundled dependencies that Rollup-compatible bundlers share: Vite on Rollup or
 * Rolldown, and Rolldown on its own.
 *
 * @param {string} name The bundler name, which also reserves the ids of the generated wrappers.
 * @param {BundlerLog} log
 */
function createRollupHooks (name, log) {
  const injectGitMetadata = getValueFromEnvSources('DD_BUNDLER_INJECT_GIT_METADATA') !== false
  const installed = getInstalledDependencies(log)
  // Ids starting with this prefix are reserved for the wrappers generated to intercept the exports of ES modules,
  // followed by the id of the wrapped module.
  const prefix = `\0dd-trace-${name}:`
  const loadIdPattern = new RegExp(`^\0dd-trace-${name}:`)
  /** @type {WeakMap<object, EsmInterception>} */
  const interceptions = new WeakMap()
  const defaultEnvironment = {}
  /** @type {string|undefined} */
  let gitIntro

  if (!injectGitMetadata) log.debug('Skipping git metadata injection (DD_BUNDLER_INJECT_GIT_METADATA=false)')

  /**
   * @param {{ environment?: object }} context
   */
  function getInterception (context) {
    const environment = context.environment ?? defaultEnvironment
    let interception = interceptions.get(environment)
    if (!interception) {
      interception = new EsmInterception(prefix, log)
      interceptions.set(environment, interception)
    }
    return interception
  }

  const hooks = {
    resolveId: {
      filter: { id: RESOLVE_ID_PATTERN },
      /**
       * @this {ResolveContext}
       * @param {string} source
       * @param {string} [importer]
       * @param {ResolveOptions} [options]
       */
      handler (source, importer, options) {
        return getInterception(this).resolveId(this, source, importer, options)
      },
    },

    load: {
      filter: { id: loadIdPattern },
      /**
       * @this {ResolveContext}
       * @param {string} id
       */
      handler (id) {
        return id.startsWith(prefix) ? getInterception(this).load(this, id.slice(prefix.length)) : undefined
      },
    },

    /**
     * @this {{ environment?: object }}
     */
    buildEnd () {
      return interceptions.get(this.environment ?? defaultEnvironment)?.buildEnd()
    },

    transform: {
      // Vite versions without hook filters call the handler for every module, which checks the id again.
      filter: { id: packagePathPattern },
      /**
       * @this {TransformContext}
       * @param {string} code
       * @param {string} id
       */
      handler (code, id) {
        const result = isInstrumentable(id)
          ? instrument({ source: code, resourcePath: id, warn: warning => this.warn(warning.message) })
          : undefined
        return result && result.code !== code ? { code: result.code, map: result.map ?? null } : undefined
      },
    },

    /**
     * Runs before the chunk's own code: in CommonJS output after the strict-mode directive and before the hoisted
     * `require` calls, unlike a banner, which would precede the directive.
     *
     * @param {{ isEntry: boolean }} chunk
     */
    intro (chunk) {
      if (!injectGitMetadata || !chunk.isEntry) return ''
      gitIntro ??= getGitMetadataBanner(log)
      return gitIntro
    },
  }

  return { hooks, installed }
}

/**
 * @param {string} id
 */
function isInstrumentable (id) {
  if (id.charCodeAt(0) === 0 || id.includes('?')) return false
  const normalized = id.replaceAll('\\', '/')
  return normalized.includes(NODE_MODULES) && !isTracerModule(normalized) && packagePathPattern.test(normalized)
}

/**
 * ES module namespaces are read-only, so hooks cannot replace the exports of ES modules. Importers of ES modules that
 * hooks instrument are redirected to a wrapper module re-exporting them through bindings the hooks can replace.
 * Orchestrion targets are rewritten in place instead. State is kept per environment.
 */
class EsmInterception {
  /**
   * Kept across watch mode rebuilds, which load cached modules without resolving their imports again.
   *
   * @type {Map<string, string>}
   */
  #specifiers = new Map()
  /** @type {Map<string, Promise<string | undefined>>} */
  #wrappers = new Map()
  /** @type {Map<string, string>} */
  #moduleSources = new Map()
  /** @type {ReturnType<typeof createEsmResolver> | undefined} */
  #resolver
  /** @type {string} */
  #prefix
  /** @type {BundlerLog} */
  #log

  /**
   * @param {string} prefix The prefix of the generated wrapper ids, followed by the id of the wrapped module.
   * @param {BundlerLog} log
   */
  constructor (prefix, log) {
    this.#prefix = prefix
    this.#log = log
  }

  /**
   * @param {ResolveContext} context
   * @param {string} source
   * @param {string | undefined} importer
   * @param {ResolveOptions | undefined} options
   */
  resolveId (context, source, importer, options) {
    if (importer === undefined || options?.isEntry) return
    if (importer.startsWith(this.#prefix)) {
      // Imports from generated modules resolve relative to the original. The wrapper must reach that module unwrapped.
      return context.resolve(source, importer.slice(this.#prefix.length), { ...options, skipSelf: true })
    }
    if (!mayResolveToTarget(source, importer)) return
    return context.resolve(source, importer, { ...options, skipSelf: true })
      .then(resolved => this.#redirect(context, source, importer, resolved))
  }

  /**
   * @param {ResolveContext} context
   * @param {string} id The id of the wrapped module.
   */
  load (context, id) {
    return this.#getWrapper(context, id).then(code => {
      if (code === undefined) throw new Error(`Could not analyze the exports of ${id}`)
      return code
    })
  }

  buildEnd () {
    const resolver = this.#resolver
    this.#wrappers.clear()
    this.#moduleSources.clear()
    this.#resolver = undefined
    return resolver?.close().catch(error => {
      this.#log.debug('The ESM resolver failed: %s', error instanceof Error ? error.message : String(error))
    })
  }

  /**
   * @param {ResolveContext} context
   * @param {string} source
   * @param {string} importer
   * @param {ResolvedId | null} resolved
   */
  #redirect (context, source, importer, resolved) {
    // A module importing itself must not reach its wrapper, which would import it in turn.
    if (!resolved || resolved.external || resolved.id === importer || !isInstrumentable(resolved.id)) return resolved
    const { id } = resolved
    const kind = classify({
      resourcePath: id,
      // Package root hooks only apply to imports of the package name.
      request: isBareSpecifier(source) ? source : undefined,
      warn: warning => context.warn(warning.message),
    })
    if (kind !== 'esm-intercept') return resolved
    // The wrapper reports the specifier of the first import of the build resolving to the module.
    if (!this.#wrappers.has(id)) this.#specifiers.set(id, source)
    return this.#getWrapper(context, id).then(code => {
      if (code === undefined) return resolved
      // IITM registration must run even when importers only re-export the module.
      return { id: this.#prefix + id, moduleSideEffects: true }
    })
  }

  /**
   * @param {ResolveContext} context
   * @param {string} id
   * @returns {Promise<string | undefined>}
   */
  #getWrapper (context, id) {
    const cached = this.#wrappers.get(id)
    if (cached) return cached
    this.#resolver ??= createEsmResolver()
    const wrapper = /** @type {Promise<string | undefined>} */ (createEsmWrapper({
      path: id,
      specifier: /** @type {string} */ (this.#specifiers.get(id)),
      resolver: this.#resolver,
      moduleSources: this.#moduleSources,
    }).catch(error => {
      context.warn(`Skipped intercepting the exports of ${id}: ${error instanceof Error ? error.message : error}`)
    }))
    this.#wrappers.set(id, wrapper)
    return wrapper
  }
}

/**
 * Relative specifiers can only resolve to an instrumented file when imported from an instrumented package.
 *
 * @param {string} source
 * @param {string} importer
 */
function mayResolveToTarget (source, importer) {
  if (source.charCodeAt(0) === 0 || source.includes('?')) return false
  return source[0] === '.' || source[0] === '#'
    ? isInstrumentable(importer)
    : packagePathPattern.test(source.replaceAll('\\', '/'))
}

/**
 * @param {string} source
 */
function isBareSpecifier (source) {
  return source[0] !== '.' && source[0] !== '/' && source[0] !== '#' && !/^[A-Za-z]:[/\\]/.test(source)
}

/**
 * Resolves the optional dependencies that are bundled when installed the way the bundled tracer would.
 *
 * @param {BundlerLog} log
 * @returns {Set<string>}
 */
function getInstalledDependencies (log) {
  const tracerRequire = createRequire(`${TRACER_DIRECTORY}index.js`)
  const installed = new Set()
  for (const name of BUNDLED_WHEN_INSTALLED) {
    try {
      tracerRequire.resolve(name)
      installed.add(name)
    } catch {
      log.debug('Keeping %s external to the bundle: it is not installed', name)
    }
  }
  return installed
}

/**
 * @param {string} id
 * @param {Set<string>} installed
 */
function isOptionalDependency (id, installed) {
  const match = OPTIONAL_DEPENDENCY_PATTERN.exec(id)
  return match !== null && !installed.has(match[1])
}

/**
 * @param {string | undefined} id
 */
function isTracerModule (id) {
  if (id === undefined) return false
  const normalized = id.replaceAll('\\', '/')
  return normalized.startsWith(TRACER_DIRECTORY) || normalized.includes('/node_modules/dd-trace/')
}

/**
 * Only imports from the tracer are externalized, so the application still bundles its own imports of these packages.
 *
 * @param {External | null | undefined} external
 * @param {Set<string>} installed
 * @returns {ExternalFunction}
 */
function mergeExternal (external, installed) {
  if (typeof external === 'function' && mergedFunctions.has(external)) return external
  const user = external === undefined || external === null ? undefined : matchAny(external)
  /** @type {ExternalFunction} */
  const merged = (id, parentId, isResolved) =>
    (isOptionalDependency(id, installed) && isTracerModule(parentId)) || Boolean(user?.(id, parentId, isResolved))
  mergedFunctions.add(merged)
  return merged
}

/**
 * Vite concatenates arrays when merging configurations, so a function returned by one plugin or the user can end up
 * in an array, which the bundler rejects.
 *
 * @param {External} external
 * @returns {ExternalFunction}
 */
function matchAny (external) {
  if (typeof external === 'function') return external
  const externals = Array.isArray(external) ? external : [external]
  return (id, parentId, isResolved) => externals.some(entry => {
    if (typeof entry === 'function') return entry(id, parentId, isResolved)
    return typeof entry === 'string' ? entry === id : entry.test(id)
  })
}

/**
 * @param {string[] | ((id: string) => boolean) | undefined} ignore
 * @param {Set<string>} installed
 * @returns {(id: string) => boolean}
 */
function mergeIgnore (ignore, installed) {
  if (typeof ignore === 'function' && mergedFunctions.has(ignore)) return ignore
  let merged
  if (typeof ignore === 'function') {
    merged = (/** @type {string} */ id) => isOptionalDependency(id, installed) || ignore(id)
  } else {
    const ids = new Set(ignore)
    merged = (/** @type {string} */ id) => isOptionalDependency(id, installed) || ids.has(id)
  }
  mergedFunctions.add(merged)
  return merged
}

module.exports = { EsmInterception, createRollupHooks, isInstrumentable, mergeExternal, mergeIgnore }
