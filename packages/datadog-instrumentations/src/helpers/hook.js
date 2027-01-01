'use strict'

const { setTimeout } = require('node:timers')
const { pathToFileURL } = require('node:url')
const path = require('path')

const { IS_CLOUDFLARE_WORKERS } = require('../../../datadog-core/src/cloudflare-workers')
const iitm = require('../../../dd-trace/src/iitm')
const ritm = require('../../../dd-trace/src/ritm')
const log = require('../../../dd-trace/src/log')
const requirePackageJson = require('../../../dd-trace/src/require-package-json')
const { BUNDLED_VERSIONS, isNodeBuiltinModuleName } = require('./shared-utils')

const VERSION_CACHE_IDLE_TIMEOUT_MS = 1000
// The experimental Bun ESM/CJS instrumentation loads the CommonJS files of instrumented packages itself.
const isRequireHookEnabled = process.versions.bun === undefined || !require('./bun/state').lock()

/**
 * @param {string} moduleBaseDir
 * @returns {string|undefined}
 */
function getVersion (moduleBaseDir) {
  if (moduleBaseDir) {
    return requirePackageJson(moduleBaseDir, /** @type {import('module').Module} */ (module)).version
  }

  // In a packaged Electron binary, built-in modules (like 'electron', 'electron/main') have no
  // moduleBaseDir. Use the Electron version for version checks when available, otherwise fall back
  // to the Node.js version.
  return process.versions?.electron ?? process.version
}

/**
 * @param {string|undefined} moduleBaseDir
 * @returns {string|undefined}
 */
function getBundledVersion (moduleBaseDir) {
  const versions = globalThis[BUNDLED_VERSIONS]
  if (versions && moduleBaseDir) return versions[pathToFileURL(moduleBaseDir).href]
}

/**
 * This is called for every package/internal-module that dd-trace supports instrumentation for
 * In practice, `modules` is always an array with a single entry.
 *
 * @overload
 * @param {string[]} modules list of modules to hook into
 * @param {object} hookOptions hook options
 * @param {Function} onrequire callback to be executed upon encountering module
 */
/**
 * @overload
 * @param {string[]} modules list of modules to hook into
 * @param {object} hookOptions hook options
 * @param {Function} onrequire callback to be executed upon encountering module
 */
function Hook (modules, hookOptions, onrequire) {
  // TODO: Rewrite this to use class syntax. The same should be done for ritm.
  if (!(this instanceof Hook)) return new Hook(modules, hookOptions, onrequire)

  if (typeof hookOptions === 'function') {
    onrequire = hookOptions
    hookOptions = {}
  }

  this._patched = Object.create(null)
  const patched = new WeakMap()
  /** @type {Map<string|undefined, string|undefined>|undefined} */
  let versions
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let clearVersionsTimer

  /**
   * @param {object|Function|undefined} moduleExports
   * @param {string} moduleName
   * @param {string|undefined} moduleBaseDir
   * @param {string|undefined} moduleVersion
   * @param {boolean|undefined} isIitm
   */
  const safeHook = (moduleExports, moduleName, moduleBaseDir, moduleVersion, isIitm) => {
    const parts = [moduleBaseDir, moduleName].filter(Boolean)
    const filename = path.join(...parts)

    const defaultExport = isIitm && moduleExports.default
    let defaultExportAliases
    let defaultWrapResult

    const wrappedOnrequire = (moduleExports, ...args) => {
      if (this._patched[filename] && patched.has(moduleExports)) {
        return patched.get(moduleExports)
      }

      const result = onrequire(moduleExports, ...args)
      if (result && (typeof result === 'object' || typeof result === 'function')) {
        patched.set(moduleExports, result)
        patched.set(result, result)
      }

      return result
    }

    try {
      if (!moduleVersion) {
        moduleVersion = versions?.get(moduleBaseDir)
        if (!moduleVersion) {
          moduleVersion = getVersion(moduleBaseDir)
          if (moduleBaseDir) {
            versions ??= new Map()
            versions.set(moduleBaseDir, moduleVersion)
          }
        }
        if (versions) {
          if (clearVersionsTimer) {
            clearVersionsTimer.refresh()
          } else {
            const cache = versions
            clearVersionsTimer = setTimeout(() => {
              cache.clear()
              clearVersionsTimer = undefined
            }, VERSION_CACHE_IDLE_TIMEOUT_MS)
            clearVersionsTimer.unref?.()
          }
        }
      }
    } catch (error) {
      log.error('Error getting version for "%s": %s', moduleName, error.message, error)
      return moduleExports
    }

    if (
      defaultExport &&
      (typeof defaultExport === 'object' ||
      typeof defaultExport === 'function')
    ) {
      defaultWrapResult = wrappedOnrequire(defaultExport, moduleName, moduleBaseDir, moduleVersion, isIitm)
      if (defaultWrapResult && defaultWrapResult !== defaultExport) {
        defaultExportAliases = []
        for (const exportName of Object.keys(moduleExports)) {
          if (exportName !== 'default' && moduleExports[exportName] === defaultExport) {
            defaultExportAliases.push(exportName)
          }
        }
      }
    }

    // A builtin's named ESM exports are a second view of what `default` already points at, and
    // `patched` cannot relate them because it keys on the object the hook ran against.
    let newExports
    if (defaultWrapResult && isNodeBuiltinModuleName(moduleName)) {
      // Accessor exports are read, not skipped: `replaceGetter` leaves Node 20's `fs.opendir`
      // an accessor, and Node's ESM facade resolved every export before handing us this view.
      for (const key of Object.keys(defaultWrapResult)) {
        const wrapped = defaultWrapResult[key]
        const existing = moduleExports[key]
        if (existing !== wrapped && existing !== undefined) {
          moduleExports[key] = wrapped
        }
      }
      newExports = moduleExports
    } else {
      newExports = wrappedOnrequire(moduleExports, moduleName, moduleBaseDir, moduleVersion, isIitm)
    }

    if (defaultWrapResult && defaultExportAliases) {
      newExports.default = defaultWrapResult
      for (const exportName of defaultExportAliases) {
        moduleExports[exportName] = defaultWrapResult
      }
    }

    this._patched[filename] = true

    return newExports
  }

  if (IS_CLOUDFLARE_WORKERS) {
    // There is no `require` to hook. Builtins are part of the runtime and can be hooked right away, while bundled
    // packages announce themselves to `bundler-register.js` and `iitm`.
    for (const name of modules) {
      if (!isNodeBuiltinModuleName(name)) continue
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Workers have it.
      const builtin = process.getBuiltinModule(name)
      if (builtin) safeHook(builtin, name)
    }
  } else if (isRequireHookEnabled) {
    this._ritmHook = ritm(modules, {}, safeHook)
  }
  this._iitmHook = iitm(modules, hookOptions, (moduleExports, moduleName, moduleBaseDir) => {
    return safeHook(moduleExports, moduleName, moduleBaseDir, getBundledVersion(moduleBaseDir), true)
  })
}

module.exports = Hook
