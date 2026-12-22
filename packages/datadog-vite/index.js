'use strict'

const {
  createRollupHooks,
  mergeExternal,
  mergeIgnore,
} = require('../datadog-instrumentations/src/helpers/bundler-rollup-hooks')
const log = require('./src/log')

const PLUGIN_NAME = 'datadog-vite'
// Rollup leaves `require`, `__filename` and `__dirname` as free variables in ESM output, where Node.js lacks them.
// Rollup reserves these names in every chunk, so declaring them cannot collide with bundled code, and keeping them
// chunk-local resolves each chunk against its own location instead of whichever bundle loaded first.
const ESM_COMMONJS_BINDINGS = 'import { createRequire as $dd_createRequire } from \'node:module\';\n' +
  'import { fileURLToPath as $dd_fileURLToPath } from \'node:url\';\n' +
  'import { dirname as $dd_dirname } from \'node:path\';\n' +
  'const require = $dd_createRequire(import.meta.url);\n' +
  'const __filename = $dd_fileURLToPath(import.meta.url);\n' +
  'const __dirname = $dd_dirname(__filename);\n'
const ESM_FORMATS = new Set(['es', 'esm', 'module'])

/**
 * @typedef {import('../datadog-instrumentations/src/helpers/bundler-rollup-hooks').External} External
 * @typedef {string | ((chunk: object) => string | Promise<string>)} Addon
 * @typedef {{ format?: string, intro?: Addon, keepNames?: boolean }} OutputOptions
 * @typedef {{ external?: External, output?: OutputOptions | OutputOptions[] }} BundlerOptions
 * @typedef {{
 *   commonjsOptions?: { ignore?: string[] | ((id: string) => boolean) },
 *   lib?: unknown,
 *   minify?: boolean | string,
 *   rolldownOptions?: BundlerOptions,
 *   rollupOptions?: BundlerOptions,
 *   ssr?: boolean | string,
 *   terserOptions?: { keep_classnames?: unknown, keep_fnames?: unknown },
 * }} BuildOptions
 * @typedef {{
 *   build: BuildOptions,
 *   builder?: { sharedConfigBuild?: boolean },
 *   environments: Record<string, { build: BuildOptions, consumer: string } | undefined>,
 *   esbuild: false | { keepNames?: boolean },
 * }} ResolvedConfig
 * @typedef {{ meta?: { rolldownVersion?: string } } | undefined} HookContext
 * @typedef {{ name: string, config: { build: BuildOptions, consumer: string } }} Environment
 */

/**
 * Creates the Datadog plugin for Vite builds producing Node.js code.
 */
function datadogVite () {
  const { hooks, installed } = createRollupHooks('vite', log)

  return {
    name: PLUGIN_NAME,
    apply: 'build',
    enforce: 'pre',

    /**
     * Vite has normalized each environment's defaults, but has not created its CommonJS plugins yet.
     * The shared esbuild options are read later, when chunks are rendered.
     *
     * @this {HookContext}
     * @param {ResolvedConfig} config
     */
    configResolved (config) {
      // Older versions lack the Environment API hooks, so the build would silently miss required configuration.
      if (!config.environments) throw new Error('dd-trace/vite requires Vite 6 or newer. Refusing to bundle.')
      const rolldown = isRolldown(this)
      for (const [name, environment] of Object.entries(config.environments)) {
        if (environment && isNodeBuild(environment.consumer, environment.build)) {
          configureBuild(name, environment.build, rolldown, installed)
        }
      }
      if (rolldown || !config.esbuild || !needsEsbuildKeepNames(config)) return
      config.esbuild.keepNames = true
      log.debug('Enabled esbuild keepNames so minification preserves function and class names')
    },

    /**
     * Rolldown defines its own `require` in ESM output. Every chunk gets the bindings, since free variables in one
     * chunk cannot see declarations in another.
     *
     * @this {HookContext}
     * @param {OutputOptions} output
     */
    outputOptions (output) {
      if (isRolldown(this) || !ESM_FORMATS.has(output.format ?? 'es')) return
      return { ...output, intro: prependAddon(ESM_COMMONJS_BINDINGS, output.intro) }
    },

    /**
     * @param {Environment} environment
     */
    applyToEnvironment (environment) {
      const { build, consumer } = environment.config
      return isNodeBuild(consumer, build)
    },

    ...hooks,
  }
}

/**
 * @param {HookContext} context
 */
function isRolldown (context) {
  return Boolean(context?.meta?.rolldownVersion)
}

/**
 * Electron preload, renderer and other client builds are never instrumented.
 *
 * @param {string | undefined} consumer
 * @param {BuildOptions} [build]
 */
function isNodeBuild (consumer, build) {
  return consumer === 'server' || Boolean(build?.ssr) || Boolean(build?.lib)
}

/**
 * Whether a built environment producing Node.js code minifies with esbuild. A builder sharing the configuration
 * shares the esbuild options too, so client environments built alongside such an environment keep names as well.
 *
 * @param {ResolvedConfig} config
 */
function needsEsbuildKeepNames (config) {
  if (config.esbuild && config.esbuild.keepNames !== undefined) return false
  // Each environment resolves its own configuration, whose build options are the environment's.
  if (!config.builder?.sharedConfigBuild) return isMinifiedByEsbuild(undefined, config.build)
  return Object.values(config.environments).some(environment =>
    environment && isMinifiedByEsbuild(environment.consumer, environment.build))
}

/**
 * @param {string | undefined} consumer
 * @param {BuildOptions} build
 */
function isMinifiedByEsbuild (consumer, build) {
  return isNodeBuild(consumer, build) && build.minify === 'esbuild'
}

/**
 * @param {Addon} code
 * @param {Addon | undefined} addon
 * @returns {Addon}
 */
function prependAddon (code, addon) {
  if (typeof addon === 'function') return async chunk => `${code}${await addon(chunk)}`
  return addon ? `${code}${addon}` : code
}

/**
 * @param {string} name
 * @param {BuildOptions} build
 * @param {boolean} rolldown
 * @param {Set<string>} installed
 */
function configureBuild (name, build, rolldown, installed) {
  const { minify } = build
  if (rolldown) {
    // Vite 8 aliases `rollupOptions` to `rolldownOptions`; reuse whichever object the configuration already has.
    const options = build.rolldownOptions ?? build.rollupOptions ?? (build.rolldownOptions = {})
    options.external = mergeExternal(options.external, installed)
    if (minify) enableOutputKeepNames(name, options)
  } else {
    // Rollup hoists external `require` calls to the top of the chunk, which would load optional dependencies eagerly
    // and crash when they are missing. Ignored `require` calls stay where they are. The option only receives the
    // required id, so it also applies to other bundled CommonJS modules; those dependencies are native addons or
    // missing, which these modules could not bundle either.
    const commonjsOptions = build.commonjsOptions ??= {}
    commonjsOptions.ignore = mergeIgnore(commonjsOptions.ignore, installed)
  }
  if (minify === 'terser') {
    const terserOptions = build.terserOptions ??= {}
    terserOptions.keep_classnames ??= true
    terserOptions.keep_fnames ??= true
    log.debug('Enabled terser keep_classnames and keep_fnames for the %s environment', name)
  }
}

/**
 * @param {string} name
 * @param {BundlerOptions} options
 */
function enableOutputKeepNames (name, options) {
  options.output ??= {}
  for (const output of Array.isArray(options.output) ? options.output : [options.output]) {
    if (output.keepNames !== undefined) continue
    output.keepNames = true
    log.debug('Enabled output keepNames for the %s environment', name)
  }
}

module.exports = { datadogVite }
