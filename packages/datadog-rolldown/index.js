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

    options: {
      // Run after other plugins' `options` hooks so the final platform is validated and their `external` is preserved.
      order: 'post',
      /**
       * Rolldown targets browsers unless the output format is CommonJS. Browser builds cannot load the tracer: they
       * resolve the browser entries of packages and leave `require`, `__filename` and `__dirname` undefined in ESM
       * output.
       *
       * @param {InputOptions} options
       */
      handler (options) {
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
      // Run after other plugins' `outputOptions` hooks so minification enabled by another plugin still keeps names.
      order: 'post',
      /**
       * @param {OutputOptions} output
       */
      handler (output) {
        if (!output.minify || output.minify === 'dce-only' || output.keepNames !== undefined) return
        log.debug('Enabled output keepNames so minification preserves function and class names')
        return { ...output, keepNames: true }
      },
    },

    ...hooks,
    // Run ahead of other resolvers and transforms so ESM targets are intercepted before another plugin resolves them
    // and instrumentation sees the original package source.
    resolveId: { order: 'pre', ...hooks.resolveId },
    transform: { order: 'pre', ...hooks.transform },
  }
}

module.exports = { datadogRolldown }
