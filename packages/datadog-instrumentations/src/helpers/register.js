'use strict'

const path = require('path')
const { channel } = require('dc-polyfill')
const { IS_CLOUDFLARE_WORKERS } = require('../../../datadog-core/src/cloudflare-workers')
const log = require('../../../dd-trace/src/log')
const telemetry = require('../../../dd-trace/src/guardrails/telemetry')
const { IS_SERVERLESS } = require('../../../dd-trace/src/serverless')
const { getValueFromEnvSources } = require('../../../dd-trace/src/config/helper')
const checkRequireCache = require('./check-require-cache')
const Hook = require('./hook')
const {
  filename,
  getDisabledInstrumentations,
  matchesInstrumentation,
} = require('./instrumentation-utils')
const rewriter = require('./rewriter')
const { getActivationSetup } = require('./rewriter/instrumentation-registry')
const { isNodeBuiltinModuleName } = require('./shared-utils')

const DD_TRACE_DEBUG = getValueFromEnvSources('DD_TRACE_DEBUG')

const hooks = require('./hooks')
const instrumentations = require('./instrumentations')
const names = Object.keys(hooks)
const pathSepExpr = new RegExp(`\\${path.sep}`, 'g')

const disabledInstrumentations = getDisabledInstrumentations()

if (process.versions.bun && !disabledInstrumentations.has('http')) {
  require('../bun-serve')
}

const loadChannel = channel('dd-trace:instrumentation:load')
const orchestrionLoadChannel = channel('dd-trace:instrumentation:load:orchestrion')

// Globals
if (!disabledInstrumentations.has('fetch')) {
  require('../fetch')
}

// Only for AppSec, and Cloudflare Workers can't apply it to `import` statements.
if (!disabledInstrumentations.has('process') && !IS_CLOUDFLARE_WORKERS) {
  require('../process')
}

if (!disabledInstrumentations.has('console')) {
  require('../console')
}

const debugEnabled = DD_TRACE_DEBUG
// The bundle of a Cloudflare Worker has no `require` cache to check.
if (!IS_CLOUDFLARE_WORKERS) {
  checkRequireCache.checkForRequiredModules()
  if (debugEnabled) {
    setImmediate(checkRequireCache.checkForPotentialConflicts)
  }
}

for (const inst of disabledInstrumentations) {
  rewriter.disable(inst)
}

/** @type {Map<string, object>} */
const instrumentedNodeModules = new Map()
/** @type {Map<string, boolean>} */
const instrumentedIntegrationsSuccess = new Map()
/** @type {Set<string>} */
const alreadyLoggedIncompatibleIntegrations = new Set()
/** @type {Set<string>} */
const compatibleOrchestrionTargets = new Set()
/** @type {Set<(activation: import('./rewriter/instrumentation-registry').Activation) => void>} */
const blockedActivationSetups = new Set()
/**
 * Node.js built-ins that passed the disabled and serverless checks and received a hook.
 * @type {string[]}
 */
const registeredBuiltinNames = []

/**
 * @param {string} moduleName
 * @param {string} [version]
 */
function activate (moduleName, version) {
  const setup = getActivationSetup(moduleName)
  if (setup) {
    if (blockedActivationSetups.has(setup)) return
    // Block re-entrant activation until setup completes, and never retry a failed setup.
    blockedActivationSetups.add(setup)
    try {
      setup({ moduleName, version })
      blockedActivationSetups.delete(setup)
    } catch (error) {
      const message = String(error?.message ?? error)
      log.error('Error during activation setup of %s: %s', moduleName, message, error)
      telemetry('error', [
        `error_type:${error?.constructor?.name ?? typeof error}`,
        `integration:${moduleName}`,
        `integration_version:${version ?? 'unknown'}`,
      ], {
        result: 'error',
        result_class: 'internal_error',
        result_reason: `Error during activation of ${moduleName}: ${message}`,
      })
      return
    }
  }
  loadChannel.publish({ name: moduleName })
}

orchestrionLoadChannel.subscribe(({ moduleName, version, result }) => {
  const nameVersion = `${moduleName}@${version}`

  if (result === 'unsupported') {
    if (!compatibleOrchestrionTargets.has(nameVersion) && !instrumentedIntegrationsSuccess.has(nameVersion)) {
      instrumentedIntegrationsSuccess.set(nameVersion, false)
    }
    return
  }

  if (result === 'matched' || result === 'rewritten') {
    compatibleOrchestrionTargets.add(nameVersion)
    instrumentedIntegrationsSuccess.set(nameVersion, true)
    if (result === 'rewritten') activate(moduleName, version)
  }
})

for (const name of names) {
  if (disabledInstrumentations.has(name)) continue

  const hookOptions = {}

  let hook = hooks[name]

  if (hook !== null && typeof hook === 'object') {
    if (hook.serverless === false && IS_SERVERLESS) continue

    hookOptions.internals = hook.esmFirst
    hook = hook.fn
  }

  if (isNodeBuiltinModuleName(name)) registeredBuiltinNames.push(name)

  Hook([name], hookOptions, (moduleExports, moduleName, moduleBaseDir, moduleVersion, isIitm) => {
    // All loaded versions are first expected to fail instrumentation.
    if (!instrumentedIntegrationsSuccess.has(`${name}@${moduleVersion}`)) {
      instrumentedIntegrationsSuccess.set(`${name}@${moduleVersion}`, false)
    }

    // This executes the integration file thus adding its entries to `instrumentations`
    hook()

    if (!instrumentations[name] || moduleExports === instrumentedNodeModules.get(name)) {
      return moduleExports
    }

    // Used for node: prefixed modules to prevent double instrumentation.
    if (moduleBaseDir) {
      moduleName = moduleName.replace(pathSepExpr, '/')
    } else {
      instrumentedNodeModules.set(name, moduleExports)
    }

    for (const instrumentation of instrumentations[name]) {
      if (matchesInstrumentation(name, moduleVersion, moduleName, instrumentation)) {
        const { hook, patchDefault } = instrumentation
        // IITM invokes this callback for every module in the package. Only unwrap the namespace after its file and
        // version match, otherwise a default export from an unrelated internal module can replace that module.
        if (isIitm && patchDefault === !!moduleExports.default) {
          if (patchDefault) {
            moduleExports = moduleExports.default
          } else {
            return moduleExports
          }
        }

        // Do not log in case of an error to prevent duplicate telemetry for the same integration version.
        instrumentedIntegrationsSuccess.set(`${name}@${moduleVersion}`, true)
        try {
          loadChannel.publish({ name })

          moduleExports = hook(moduleExports, moduleVersion, isIitm, { moduleBaseDir, moduleName }) ?? moduleExports
        } catch (error) {
          log.info('Error during ddtrace instrumentation of application, aborting.', error)
          telemetry('error', [
            `error_type:${error.constructor.name}`,
            `integration:${name}`,
            `integration_version:${moduleVersion}`,
          ], {
            result: 'error',
            result_class: 'internal_error',
            result_reason: `Error during instrumentation of ${name}@${moduleVersion}: ${error.message}`,
          })
        }
      }
    }

    return moduleExports
  })
}

globalThis[Symbol.for('dd-trace')]?.beforeExitHandlers.add(logAbortedIntegrations)
// TODO: check if we want to stop using channels for single subscriber tasks
channel('dd-trace:exporter:first-flush').subscribe(logAbortedIntegrations)

function logAbortedIntegrations () {
  for (const [nameVersion, success] of instrumentedIntegrationsSuccess) {
    // Only ever log a single version of an integration, even if it is loaded later.
    if (!success && !alreadyLoggedIncompatibleIntegrations.has(nameVersion)) {
      const lastAtPosition = nameVersion.lastIndexOf('@')
      const name = nameVersion.slice(0, lastAtPosition)
      const version = nameVersion.slice(lastAtPosition + 1)
      telemetry('abort.integration', [
        `integration:${name}`,
        `integration_version:${version}`,
      ], {
        result: 'abort',
        result_class: 'incompatible_library',
        result_reason: `Incompatible integration version: ${name}@${version}`,
      })
      log.info('Found incompatible integration version: %s', nameVersion)
      alreadyLoggedIncompatibleIntegrations.add(nameVersion)
    }
  }
  // Clear the map to avoid reporting the same integration version again.
  instrumentedIntegrationsSuccess.clear()
}

module.exports = {
  activate,
  filename,
  pathSepExpr,
  loadChannel,
  registeredBuiltinNames,
}
