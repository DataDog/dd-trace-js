'use strict'

const {
  createRollupHooks,
  mergeExternal,
} = require('../datadog-instrumentations/src/helpers/bundler-rollup-hooks')
const log = require('./src/log')

const PLUGIN_NAME = 'datadog-rolldown'

/**
 * @typedef {import('../datadog-instrumentations/src/helpers/bundler-rollup-hooks').External} External
 * @typedef {{ external?: External, platform?: string }} InputOptions
 * @typedef {{ keepNames?: boolean, minify?: boolean | string | object }} OutputOptions
 */

/**
 * Creates the Datadog plugin for Rolldown builds producing Node.js code.
 */
function datadogRolldown () {
  const { hooks, installed } = createRollupHooks('rolldown', log)

  return {
    name: PLUGIN_NAME,

    /**
     * Rolldown targets browsers unless the output format is CommonJS. Browser builds cannot load the tracer: they
     * resolve the browser entries of packages and leave `require`, `__filename` and `__dirname` undefined in ESM
     * output.
     *
     * @param {InputOptions} options
     */
    options (options) {
      const { platform = 'node' } = options
      if (platform !== 'node') {
        throw new Error(`dd-trace/rolldown requires platform: 'node', but the build targets '${platform}'. ` +
          'Refusing to bundle.')
      }
      if (options.platform === undefined) log.debug('Set platform to node')
      return { ...options, external: mergeExternal(options.external, installed), platform }
    },

    /**
     * @param {OutputOptions} output
     */
    outputOptions (output) {
      if (!output.minify || output.minify === 'dce-only' || output.keepNames !== undefined) return
      log.debug('Enabled output keepNames so minification preserves function and class names')
      return { ...output, keepNames: true }
    },

    ...hooks,
  }
}

module.exports = { datadogRolldown }
