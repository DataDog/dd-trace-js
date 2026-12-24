'use strict'

// What bundler plugins do differently for Cloudflare Workers, whose runtime has no file system and allows neither
// timers nor messages on native diagnostics channels while modules load.

// The tracer uses channels of its own, so the libraries it instruments have to publish on those for it to receive their
// messages. Other packages, and the application, import the native channels, whose messages reach Tail Workers.
const DIAGNOSTICS_CHANNEL_PATTERN = /^(?:node:)?diagnostics_channel$/

// Native addons, and packages loading files at runtime. The tracer requires these optional dependencies lazily, and the
// features that need them don't work on Cloudflare Workers.
const UNSUPPORTED_DEPENDENCY_PATTERN =
  /^(?:@datadog\/(?:libdatadog(?:-extras)?|native-appsec|native-iast-taint-tracking|native-metrics|pprof|wasm-js-rewriter)|oxc-parser)(?:\/|$)/

// Stands for `import.meta.url`, which modules of Cloudflare Workers lack before the compatibility date 2026-11-17.
const MODULE_URL = '\'file:///worker.js\''

// TODO: Fix these in the packages themselves, and remove the replacements.
const DC_POLYFILL_CHECKS = /[/\\]dc-polyfill[/\\]checks\.js$/
const IITM_REGISTER = /[/\\]import-in-the-middle[/\\]lib[/\\]register\.js$/
const REPLACED_MODULE_PATTERN = new RegExp(`${DC_POLYFILL_CHECKS.source}|${IITM_REGISTER.source}`)

/**
 * Whether a bundler builds for Cloudflare Workers, which is what the `workerd` export condition stands for.
 *
 * @param {unknown} conditions
 */
function isWorkersBuild (conditions) {
  return Array.isArray(conditions) && conditions.includes('workerd')
}

/**
 * @param {string} path Path of a module matching `REPLACED_MODULE_PATTERN`.
 * @param {string} source
 */
function replaceModule (path, source) {
  // Without native support for anything, dc-polyfill uses channels of its own. The native ones also leave bound stores
  // out of `hasSubscribers`.
  if (DC_POLYFILL_CHECKS.test(path)) return 'module.exports = new Proxy({}, { get: () => () => false })\n'
  // Exports still undefined after the first attempt are tried again with timers. In a bundle, every module has been
  // evaluated by then.
  return source.replace(/(?<=\bRETRY_DELAYS = )\[[^\]]*\]/, '[]')
}

module.exports = {
  DIAGNOSTICS_CHANNEL_PATTERN,
  MODULE_URL,
  REPLACED_MODULE_PATTERN,
  UNSUPPORTED_DEPENDENCY_PATTERN,
  isWorkersBuild,
  replaceModule,
}
