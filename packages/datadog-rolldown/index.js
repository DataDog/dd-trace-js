'use strict'

const { createRollupHooks, mergeExternal } = require('../datadog-instrumentations/src/helpers/bundler-rollup-hooks')
const log = require('./src/log')

/**
 * @typedef {import('../datadog-instrumentations/src/helpers/bundler-rollup-hooks').External} External
 * @typedef {{ external?: External, platform?: string }} InputOptions
 * @typedef {{ keepNames?: boolean, minify?: boolean | string | object }} OutputOptions
 */

function datadogRolldown () {
  const { hooks, installed } = createRollupHooks('rolldown', log)

  return {
    name: 'datadog-rolldown',

    // Apply defaults after other plugins have configured the platform, externals and minification.
    options: {
      order: 'post',
      /** @param {InputOptions} options */
      handler (options) {
        // Rolldown defaults to the browser for ESM output.
        const { platform = 'node' } = options
        if (platform !== 'node') {
          throw new Error(`dd-trace/rolldown requires platform: 'node', but the build targets '${platform}'. ` +
            'Refusing to bundle.')
        }
        if (options.platform === undefined) log.debug('Set platform to node')
        return { ...options, external: mergeExternal(options.external, installed), platform }
      },
    },

    outputOptions: {
      order: 'post',
      /** @param {OutputOptions} output */
      handler (output) {
        if (!output.minify || output.minify === 'dce-only' || output.keepNames !== undefined) return
        log.debug('Enabled output keepNames so minification preserves function and class names')
        return { ...output, keepNames: true }
      },
    },

    ...hooks,
    // Intercept imports and instrument the original source before other plugins handle them.
    resolveId: { order: 'pre', ...hooks.resolveId },
    transform: { order: 'pre', ...hooks.transform },
  }
}

module.exports = { datadogRolldown }
