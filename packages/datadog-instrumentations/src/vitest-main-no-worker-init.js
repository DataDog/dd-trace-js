'use strict'

const path = require('node:path')
const { fileURLToPath } = require('node:url')

const satisfies = require('../../../vendor/dist/semifies')

const { getDynamicAtrRetryCount } = require('../../dd-trace/src/ci-visibility/dynamic-atr-retries')
const { EMPTY_EFD_RETRY_POLICY, hasEfdRetries } = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const { RUM_TEST_EXECUTION_ID_COOKIE_NAME } = require('../../dd-trace/src/ci-visibility/rum')
const { getEnvironmentVariable, getValueFromEnvSources } = require('../../dd-trace/src/config/helper')
const log = require('../../dd-trace/src/log')
const {
  DYNAMIC_NAME_RE,
  getTestSuitePath,
  logAttemptToFixTestExecution,
  recordTestManagementExecution,
  recordAttemptToFixExecution,
} = require('../../dd-trace/src/plugins/util/test')
const {
  getTestName,
  getTypeTasks,
  getWorkspaceProject,
  isFileInRepository,
  isFlakyTestRetriesEnabledForTask,
  realpath,
  setProvidedContext,
  testErrorCh,
  testFinishTimeCh,
  testPassCh,
  testSkipCh,
  testStartCh,
  testSuiteErrorCh,
  testSuiteFinishCh,
  testSuiteStartCh,
} = require('./vitest-util')

// Main-process Vitest reporting used by no-worker-init and Browser Mode.
// Execution changes are applied by an instrumentation-less setup file in the test environment,
// while this module creates test spans from Vitest reporter events.
const mainProcessReporterStates = new WeakMap()
const loggedAttemptToFixTests = new Set()

const DD_TRACE_ROOT = path.resolve(__dirname, '..', '..', '..')
const DD_TRACE_REAL_ROOT = realpath(DD_TRACE_ROOT)
const DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_RELATIVE_PATHS = [
  'register',
  'register.js',
  'register.mjs',
  'loader-hook.mjs',
  'initialize.mjs',
  'init',
  'init.js',
  'ci/init',
  'ci/init.js',
]
const DATADOG_TEST_OPTIMIZATION_BOOTSTRAPS = new Set(
  DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_RELATIVE_PATHS.map(relativePath => `dd-trace/${relativePath}`)
)
const DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_PATHS = new Set()
for (const root of new Set([DD_TRACE_ROOT, DD_TRACE_REAL_ROOT])) {
  for (const relativePath of DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_RELATIVE_PATHS) {
    DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_PATHS.add(
      normalizeBootstrapFilePath(path.resolve(root, relativePath))
    )
  }
}
const DATADOG_TEST_OPTIMIZATION_NODE_OPTION_FLAGS = new Set([
  '--import',
  '--loader',
  '--experimental-loader',
  '--experimental_loader',
  '--require',
  '-r',
])
const VITEST_NO_WORKER_INIT_ACTIVE_ENV = 'DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE'
const VITEST_NO_WORKER_INIT_REQUEST_ENV = 'DD_EXPERIMENTAL_TEST_OPT_VITEST_NO_WORKER_INIT'
const VITEST_NO_WORKER_INIT_MINIMUM_VERSION = '3.2.6'
const VITEST_VM_POOL_MINIMUM_VERSION = '4.0.0'
const VITEST_DEFAULT_POOL = 'forks'
const VITEST_BROWSER_EFD_SUITE_ADMISSION_COMMAND = '__dd_vitest_efd_suite_admission'
const VITEST_NO_WORKER_INIT_SETUP_FILE = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'ci',
  'vitest-no-worker-init-setup.mjs'
)
const VITEST_NO_WORKER_INIT_NODE_SETUP_FILE = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'ci',
  'vitest-no-worker-init-node-setup.mjs'
)
const VITEST_NO_WORKER_INIT_RUNNER_SETUP_FILE = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'ci',
  'vitest-no-worker-init-runner-setup.mjs'
)
const VITEST_NO_WORKER_INIT_V5_SETUP_FILE = path.join(
  __dirname,
  '..',
  '..',
  '..',
  'ci',
  'vitest-no-worker-init-v5-setup.mjs'
)
const VITEST_NO_WORKER_INIT_ENTRYPOINTS = new Set([
  VITEST_NO_WORKER_INIT_NODE_SETUP_FILE,
  VITEST_NO_WORKER_INIT_RUNNER_SETUP_FILE,
  VITEST_NO_WORKER_INIT_V5_SETUP_FILE,
])
const VITEST_BROWSER_SETUP_FILE_PLUGIN = {
  name: 'datadog:vitest-browser-setup-file',
  config: configureVitestBrowserSetupFile,
  configResolved: allowVitestBrowserSetupFile,
}
const VITEST_NO_WORKER_INIT_ISOLATE_WARNING =
  `${VITEST_NO_WORKER_INIT_REQUEST_ENV} is ignored because Vitest isolate is disabled. ` +
  'The lighter Vitest worker path only works when each test file runs in an isolated worker.'
const VITEST_VM_POOL_UNSUPPORTED_VERSION_WARNING =
  'Vitest vmForks and vmThreads pools are only supported for vitest >=%s. ' +
  'Falling back to normal Vitest worker instrumentation for vitest %s.'
const NODE_OPTIONS_QUOTE_RE = /[\s"\\]/
const VITEST_BROWSER_STACK_LOCATION_RE = /:\d+:\d+$/
const VITEST_BROWSER_URL_RE = /https?:\/\/[^\s)"'>\]]+/g
let hasWarnedDisabledIsolate = false
let hasWarnedUnsupportedVersion = false
let hasWarnedUnsupportedVmPoolVersion = false
const DEFAULT_NODE_OPTIONS_SCOPE = {}
const nodeOptionsBeforeNoWorkerInitByScope = new WeakMap()
let reserveEarlyFlakeDetectionSuite

function noop () {}

/**
 * Removes Vite and Vitest runtime query parameters from browser error URLs.
 *
 * @param {string} url
 */
function removeVitestBrowserUrlMetadata (url) {
  const locationMatch = VITEST_BROWSER_STACK_LOCATION_RE.exec(url)
  const location = locationMatch?.[0] || ''
  const urlWithoutLocation = location ? url.slice(0, -location.length) : url
  const queryStart = urlWithoutLocation.indexOf('?')
  if (queryStart === -1) return url

  const fragmentStart = urlWithoutLocation.indexOf('#', queryStart)
  const queryEnd = fragmentStart === -1 ? urlWithoutLocation.length : fragmentStart
  const parameters = urlWithoutLocation.slice(queryStart + 1, queryEnd).split('&')
  const keptParameters = []
  let removedParameter = false

  for (const parameter of parameters) {
    const valueSeparator = parameter.indexOf('=')
    const name = valueSeparator === -1 ? parameter : parameter.slice(0, valueSeparator)
    if (name === 'import' || name === 'browserv') {
      removedParameter = true
    } else {
      keptParameters.push(parameter)
    }
  }

  if (!removedParameter) return url

  const query = keptParameters.length ? `?${keptParameters.join('&')}` : ''
  return urlWithoutLocation.slice(0, queryStart) + query + urlWithoutLocation.slice(queryEnd) + location
}

/**
 * Removes Vite and Vitest runtime URL metadata from browser error text.
 *
 * @param {string} value
 */
function normalizeVitestBrowserErrorText (value) {
  return value.replaceAll(VITEST_BROWSER_URL_RE, removeVitestBrowserUrlMetadata)
}

/**
 * Removes the ephemeral Vite server origin in addition to its runtime query parameters.
 *
 * @param {string} url
 */
function normalizeVitestBrowserStackUrl (url) {
  const normalizedUrl = removeVitestBrowserUrlMetadata(url)
  const protocolEnd = normalizedUrl.indexOf('://')
  const pathStart = normalizedUrl.indexOf('/', protocolEnd + 3)
  return pathStart === -1 ? normalizedUrl : normalizedUrl.slice(pathStart)
}

/**
 * Normalizes browser URLs in a stack when Vitest does not provide parsed frames.
 *
 * @param {string} value
 */
function normalizeVitestBrowserStackText (value) {
  return value.replaceAll(VITEST_BROWSER_URL_RE, normalizeVitestBrowserStackUrl)
}

/**
 * Rebuilds an error stack from the source-mapped frames already parsed by Vitest.
 *
 * @param {{
 *   stack?: string,
 *   stacks?: Array<{ column: number, file: string, line: number, method?: string }>
 * }} error
 * @returns {string|undefined}
 */
function normalizeVitestBrowserErrorStack (error) {
  if (typeof error.stack !== 'string') return error.stack
  if (!Array.isArray(error.stacks)) {
    return normalizeVitestBrowserStackText(error.stack)
  }

  const firstLineEnd = error.stack.indexOf('\n')
  const stackLines = new Array(error.stacks.length + 1)
  stackLines[0] = normalizeVitestBrowserErrorText(
    firstLineEnd === -1 ? error.stack : error.stack.slice(0, firstLineEnd)
  )

  for (let index = 0; index < error.stacks.length; index++) {
    const frame = error.stacks[index]
    const location = `${frame.file}:${frame.line}:${frame.column}`
    stackLines[index + 1] = frame.method
      ? `    at ${frame.method} (${location})`
      : `    at ${location}`
  }

  return stackLines.join('\n')
}

/**
 * Returns an error copy with browser-only URL metadata removed.
 *
 * @param {{
 *   message?: string,
 *   name?: string,
 *   stack?: string,
 *   stacks?: Array<{ column: number, file: string, line: number, method?: string }>
 * }|undefined} error
 * @returns {{
 *   message?: string,
 *   name?: string,
 *   stack?: string,
 *   stacks?: Array<{ column: number, file: string, line: number, method?: string }>
 * }|undefined}
 */
function normalizeVitestBrowserError (error) {
  if (!error) return error

  const message = typeof error.message === 'string'
    ? normalizeVitestBrowserErrorText(error.message)
    : error.message
  const stack = normalizeVitestBrowserErrorStack(error)
  if (message === error.message && stack === error.stack) return error

  const normalizedError = { ...error }
  if (error.name !== undefined) normalizedError.name = error.name
  if (message !== undefined) normalizedError.message = message
  if (stack !== undefined) normalizedError.stack = stack
  return normalizedError
}

/**
 * Normalizes browser errors without mutating Vitest's task result.
 *
 * @param {Array<{
 *   message?: string,
 *   name?: string,
 *   stack?: string,
 *   stacks?: Array<{ column: number, file: string, line: number, method?: string }>
 * }>|undefined} errors
 * @returns {Array<{
 *   message?: string,
 *   name?: string,
 *   stack?: string,
 *   stacks?: Array<{ column: number, file: string, line: number, method?: string }>
 * }>}
 */
function normalizeVitestBrowserErrors (errors) {
  if (!errors?.length) return []

  const normalizedErrors = new Array(errors.length)
  for (let index = 0; index < errors.length; index++) {
    normalizedErrors[index] = normalizeVitestBrowserError(errors[index])
  }
  return normalizedErrors
}

function isRequested () {
  return getValueFromEnvSources(VITEST_NO_WORKER_INIT_REQUEST_ENV) === true
}

function shouldUse (ctx, frameworkVersion, testSpecifications, options) {
  if (!isRequested()) return false
  if (!isSupportedVersion(frameworkVersion)) {
    warnUnsupportedVersion(frameworkVersion)
    return false
  }

  const config = ctx?.config
  if (!config) return false

  const { isVitestWorkerPool } = options
  if (Array.isArray(testSpecifications)) {
    return shouldUseForTestSpecifications(config, frameworkVersion, testSpecifications, isVitestWorkerPool)
  }

  const pool = getEffectiveConfigPool(config)
  if (!isNoWorkerInitPool(pool, isVitestWorkerPool, frameworkVersion)) return false
  if (getEffectiveConfigIsolate(config, pool) === false) {
    warnDisabledIsolate()
    return false
  }

  return true
}

function isSupportedVersion (frameworkVersion) {
  return !!frameworkVersion && satisfies(frameworkVersion, `>=${VITEST_NO_WORKER_INIT_MINIMUM_VERSION}`)
}

/**
 * Returns whether the Vitest version supports Datadog VM pool (`vmForks`/`vmThreads`) reporting.
 *
 * @param {string|undefined} frameworkVersion
 */
function isVmPoolSupportedVersion (frameworkVersion) {
  return !!frameworkVersion && satisfies(frameworkVersion, `>=${VITEST_VM_POOL_MINIMUM_VERSION}`)
}

function warnUnsupportedVersion (frameworkVersion) {
  if (hasWarnedUnsupportedVersion) return

  hasWarnedUnsupportedVersion = true
  log.warn(
    '%s is only supported for vitest >=%s. Falling back to normal Vitest worker instrumentation for vitest %s.',
    VITEST_NO_WORKER_INIT_REQUEST_ENV,
    VITEST_NO_WORKER_INIT_MINIMUM_VERSION,
    frameworkVersion || 'unknown'
  )
}

/**
 * Warns once when Vitest VM pools are used on an unsupported Vitest version.
 *
 * @param {string|undefined} frameworkVersion
 */
function warnUnsupportedVmPoolVersion (frameworkVersion) {
  if (hasWarnedUnsupportedVmPoolVersion) return

  hasWarnedUnsupportedVmPoolVersion = true
  log.warn(
    VITEST_VM_POOL_UNSUPPORTED_VERSION_WARNING,
    VITEST_VM_POOL_MINIMUM_VERSION,
    frameworkVersion || 'unknown'
  )
}

function warnDisabledIsolate () {
  if (hasWarnedDisabledIsolate) return

  hasWarnedDisabledIsolate = true
  log.warn(VITEST_NO_WORKER_INIT_ISOLATE_WARNING)
}

function shouldUseForTestSpecifications (config, frameworkVersion, testSpecifications, isVitestWorkerPool) {
  const defaultPool = getEffectiveConfigPool(config)
  let hasNoWorkerInitSpecification = false
  let hasNonWorkerSpecification = false

  for (const testSpecification of testSpecifications) {
    const pool = getEffectiveTestSpecificationPool(testSpecification, defaultPool)
    if (!isNoWorkerInitPool(pool, isVitestWorkerPool, frameworkVersion)) {
      hasNonWorkerSpecification = true
      continue
    }

    const defaultIsolate = getEffectiveConfigIsolate(config, pool)
    if (getEffectiveTestSpecificationIsolate(testSpecification, pool, defaultIsolate) === false) {
      warnDisabledIsolate()
      return false
    }

    hasNoWorkerInitSpecification = true
  }

  return hasNoWorkerInitSpecification && !hasNonWorkerSpecification
}

function isNoWorkerInitPool (pool, isVitestWorkerPool, frameworkVersion) {
  // VM pools are explicitly unsupported on Vitest <4.0.0 in both default and no-worker-init modes.
  if (isVmPool(pool) && !isVmPoolSupportedVersion(frameworkVersion)) {
    warnUnsupportedVmPoolVersion(frameworkVersion)
    return false
  }

  return pool === undefined || isVitestWorkerPool(pool)
}

/**
 * @param {object} state
 */
function isEarlyFlakeDetectionActive (state) {
  return state.isEarlyFlakeDetectionEnabled &&
    !state.isEarlyFlakeDetectionFaulty &&
    hasEfdRetries(state.earlyFlakeDetectionRetryPolicy)
}

function configure (ctx, frameworkVersion, testSpecifications, setupData, options) {
  const { shouldReportTestModule, state } = options
  reserveEarlyFlakeDetectionSuite = options.reserveEarlyFlakeDetectionSuite
  const setupFile = satisfies(frameworkVersion, '>=5.0.0')
    ? VITEST_NO_WORKER_INIT_V5_SETUP_FILE
    : VITEST_NO_WORKER_INIT_RUNNER_SETUP_FILE
  addSetupFileToVitestConfigs(ctx, setupFile, testSpecifications)
  addVitestBrowserSetupFileAccess(testSpecifications)

  const {
    knownTestsBySuite,
    modifiedFiles,
    repositoryRoot,
    testManagementTestsBySuite,
    testPropertiesByFilepath,
    testSessionConfiguration,
    flakyTestRetriesConfiguration,
  } = setupData
  const { earlyFlakeDetectionRetryPolicy, dynamicAtrBuckets } = state

  // Resolve the shared policy in Node; Browser Mode receives only serializable duration/count pairs.
  const dynamicAtrRetryPolicy = state.isDynamicAtrEnabled
    ? [
        ...EMPTY_EFD_RETRY_POLICY.durationRetryCounts.map(({ durationLimitMs }) => ({
          durationLimitMs,
          retryCount: getDynamicAtrRetryCount(durationLimitMs, earlyFlakeDetectionRetryPolicy, dynamicAtrBuckets),
        })),
        { retryCount: getDynamicAtrRetryCount(Infinity, earlyFlakeDetectionRetryPolicy, dynamicAtrBuckets) },
      ]
    : undefined

  setProvidedContext(ctx, {
    _ddVitestWorkerSetup: {
      isActive: true,
      attemptToFixRetries: state.testManagementAttemptToFixRetries,
      attemptToFixTests: getSelectedTestManagementTests(testManagementTestsBySuite, 'isAttemptToFix'),
      disabledTests: getSelectedTestManagementTests(testManagementTestsBySuite, 'isDisabled'),
      earlyFlakeDetectionRetryPolicy: state.earlyFlakeDetectionRetryPolicy,
      efdSuiteAdmissionBrowserCommand: VITEST_BROWSER_EFD_SUITE_ADMISSION_COMMAND,
      isEfdSuiteAdmissionEnabled: state.isEfdSuiteAdmissionEnabled,
      isEarlyFlakeDetectionEnabled: isEarlyFlakeDetectionActive(state),
      dynamicAtrRetryPolicy,
      flakyTestRetriesConfiguration,
      isRumCorrelationEnabled: !canRaceRumCorrelation(ctx, testSpecifications),
      knownTests: knownTestsBySuite || {},
      modifiedFiles: modifiedFiles || {},
      quarantinedTests: getSelectedTestManagementTests(testManagementTestsBySuite, 'isQuarantined'),
      repositoryRoot: repositoryRoot || process.cwd(),
      rumTestExecutionIdCookieName: RUM_TEST_EXECUTION_ID_COOKIE_NAME,
      testPropertiesByFilepath: testPropertiesByFilepath || {},
    },
  }, 'Could not send Vitest setup context, so main-process execution changes will not work.')

  installMainProcessReporter(ctx, frameworkVersion, testSessionConfiguration || {}, setupData, state, {
    getTestImpactAnalysisSuiteState: options.getTestImpactAnalysisSuiteState,
    shouldReportTestModule,
  })
}

function deactivate (ctx) {
  const installedReporterState = mainProcessReporterStates.get(ctx)
  if (installedReporterState) {
    installedReporterState.isActive = false
  }
  setProvidedContext(ctx, {
    _ddVitestWorkerSetup: {
      isActive: false,
    },
  }, 'Could not deactivate Vitest main-process execution changes.')
}

/**
 * Configures worker environment variables for normal or skipped `dd-trace` worker initialization.
 *
 * @param {object} workerEnv
 * @param {boolean} [shouldSkipWorkerInit]
 * @param {object} [scope]
 */
function configureWorkerEnv (workerEnv, shouldSkipWorkerInit = false, scope = DEFAULT_NODE_OPTIONS_SCOPE) {
  if (!shouldSkipWorkerInit) {
    delete workerEnv[VITEST_NO_WORKER_INIT_ACTIVE_ENV]
    restoreDatadogTestOptimizationNodeOptions(workerEnv, scope)
    return workerEnv
  }

  workerEnv[VITEST_NO_WORKER_INIT_ACTIVE_ENV] = '1'
  // Pool env objects omit inherited variables; retain the parent's non-Datadog options.
  const inheritedNodeOptions = workerEnv.NODE_OPTIONS ?? getEnvironmentVariable('NODE_OPTIONS')
  rememberDatadogTestOptimizationNodeOptions(inheritedNodeOptions, scope)

  const nodeOptions = removeDatadogTestOptimizationNodeOptions(inheritedNodeOptions)
  if (nodeOptions !== undefined) workerEnv.NODE_OPTIONS = nodeOptions
  return workerEnv
}

function rememberDatadogTestOptimizationNodeOptions (nodeOptions, scope) {
  if (scope && typeof scope === 'object' && hasDatadogTestOptimizationNodeOptions(nodeOptions)) {
    nodeOptionsBeforeNoWorkerInitByScope.set(scope, nodeOptions)
  }
}

function restoreDatadogTestOptimizationNodeOptions (workerEnv, scope) {
  if (!scope || typeof scope !== 'object') return

  const nodeOptionsBeforeNoWorkerInit = nodeOptionsBeforeNoWorkerInitByScope.get(scope)
  if (!nodeOptionsBeforeNoWorkerInit) return

  nodeOptionsBeforeNoWorkerInitByScope.delete(scope)
  if (hasDatadogTestOptimizationNodeOptions(workerEnv.NODE_OPTIONS)) return

  const strippedNodeOptions = removeDatadogTestOptimizationNodeOptions(nodeOptionsBeforeNoWorkerInit)
  if (workerEnv.NODE_OPTIONS === strippedNodeOptions || (!workerEnv.NODE_OPTIONS && !strippedNodeOptions)) {
    workerEnv.NODE_OPTIONS = nodeOptionsBeforeNoWorkerInit
  }
}

function addSetupFileToVitestConfigs (ctx, browserSetupFile, testSpecifications) {
  const configs = getNoWorkerInitVitestConfigs(ctx, testSpecifications)

  for (const [config, isBrowserMode] of configs) {
    const setupFile = isBrowserMode ? browserSetupFile : VITEST_NO_WORKER_INIT_NODE_SETUP_FILE
    config.includeTaskLocation = true
    if (config.setupFiles === undefined) {
      config.setupFiles = []
    } else if (typeof config.setupFiles === 'string') {
      config.setupFiles = [config.setupFiles]
    }

    for (let index = config.setupFiles.length - 1; index >= 0; index--) {
      if (VITEST_NO_WORKER_INIT_ENTRYPOINTS.has(config.setupFiles[index])) config.setupFiles.splice(index, 1)
    }
    config.setupFiles.unshift(setupFile)
  }
}

/**
 * Makes the annotation helper available to browser setup before Vitest creates its Vite server.
 *
 * @param {{ plugins?: object[] }|undefined} viteOverrides
 */
function addBrowserAnnotationPlugin (viteOverrides = {}) {
  if (!viteOverrides.plugins || !Object.isExtensible(viteOverrides) ||
    !Object.isExtensible(viteOverrides.plugins)) {
    viteOverrides = { ...viteOverrides, plugins: [...(viteOverrides.plugins || [])] }
  }
  viteOverrides.plugins ||= []
  if (!viteOverrides.plugins.includes(VITEST_BROWSER_SETUP_FILE_PLUGIN)) {
    viteOverrides.plugins.push(VITEST_BROWSER_SETUP_FILE_PLUGIN)
  }
  return viteOverrides
}

/**
 * Resolves the Vitest runner from the browser project's dependency tree.
 *
 * @param {{
 *   resolve?: { dedupe?: string[] }
 * }} viteConfig
 */
function configureVitestBrowserSetupFile (viteConfig) {
  viteConfig.resolve ||= {}
  viteConfig.resolve.dedupe ||= []

  if (!viteConfig.resolve.dedupe.includes('@vitest/runner')) {
    viteConfig.resolve.dedupe.push('@vitest/runner')
  }
}

/**
 * Reserves EFD retries for a suite executing in Vitest Browser Mode.
 *
 * @param {unknown} _context
 * @param {string} testSuite
 * @param {unknown} hasNewTest
 */
function handleBrowserEfdSuiteAdmission (_context, testSuite, hasNewTest) {
  return reserveEarlyFlakeDetectionSuite?.(testSuite, hasNewTest === true) === true
}

/**
 * Allows Vite to serve the Datadog setup file after its default workspace detection has run.
 *
 * @param {{ server?: { fs?: { allow?: string[] } } }} viteConfig
 */
function allowVitestBrowserSetupFile (viteConfig) {
  const allow = viteConfig.server?.fs?.allow
  if (!allow) return

  const setupFiles = [
    VITEST_NO_WORKER_INIT_SETUP_FILE,
    VITEST_NO_WORKER_INIT_RUNNER_SETUP_FILE,
    VITEST_NO_WORKER_INIT_V5_SETUP_FILE,
    require.resolve('../../../ci/vitest-no-worker-init-annotations.mjs'),
    require.resolve('../../dd-trace/src/ci-visibility/test-declaration-annotations'),
  ]
  for (const setupFile of setupFiles) {
    if (!allow.includes(setupFile)) {
      allow.push(setupFile)
    }
  }
}

/**
 * Installs the Vite access plugin on each parent project that owns a Browser Mode server.
 *
 * @param {object[]|undefined} testSpecifications
 */
function addVitestBrowserSetupFileAccess (testSpecifications) {
  if (!Array.isArray(testSpecifications)) return

  const configuredProjects = new Set()
  for (const testSpecification of testSpecifications) {
    const project = getTestSpecificationProject(testSpecification)
    if (!isBrowserTestSpecification(testSpecification)) continue

    const browserServerProject = project?._parent || project
    if (!browserServerProject) continue

    addVitestBrowserCommand(safeConfig(project))
    addVitestBrowserRuntimeCommand(project)
    if (configuredProjects.has(browserServerProject)) continue

    configuredProjects.add(browserServerProject)
    addVitestBrowserCommand(safeConfig(browserServerProject))
    browserServerProject.options ||= {}
    browserServerProject.options.browser ||= {}
    addVitestBrowserCommand(browserServerProject.options)
    browserServerProject.options.plugins ||= []
    if (!browserServerProject.options.plugins.includes(VITEST_BROWSER_SETUP_FILE_PLUGIN)) {
      browserServerProject.options.plugins.push(VITEST_BROWSER_SETUP_FILE_PLUGIN)
    }
  }
}

function addVitestBrowserRuntimeCommand (project) {
  const parentBrowser = project?._parentBrowser || project?._parent?._parentBrowser
  if (parentBrowser?.commands) {
    parentBrowser.commands[VITEST_BROWSER_EFD_SUITE_ADMISSION_COMMAND] = handleBrowserEfdSuiteAdmission
  }
}

/**
 * Adds the private EFD admission command to a Vitest Browser Mode configuration.
 *
 * @param {object|undefined} config
 */
function addVitestBrowserCommand (config) {
  const browserConfig = config?.browser
  if (!browserConfig) return

  browserConfig.commands ||= {}
  browserConfig.commands[VITEST_BROWSER_EFD_SUITE_ADMISSION_COMMAND] = handleBrowserEfdSuiteAdmission
}

function getNoWorkerInitVitestConfigs (ctx, testSpecifications) {
  const configs = new Map()
  let fallbackIsBrowserMode
  if (Array.isArray(testSpecifications)) {
    for (const testSpecification of testSpecifications) {
      const project = getTestSpecificationProject(testSpecification)
      const config = safeConfig(project)
      const isBrowserMode = isBrowserTestSpecification(testSpecification)
      if (config) {
        addNoWorkerInitConfig(configs, config, isBrowserMode)
      } else {
        fallbackIsBrowserMode ||= isBrowserMode
      }
    }

    if (fallbackIsBrowserMode === undefined && configs.size > 0) {
      return configs
    }
  }

  addNoWorkerInitConfig(configs, safeConfig(ctx), fallbackIsBrowserMode)
  addNoWorkerInitConfig(configs, safeConfig(safeWorkspaceProject(ctx)), fallbackIsBrowserMode)
  return configs
}

function addNoWorkerInitConfig (configs, config, isBrowserMode = config?.browser?.enabled === true) {
  if (config && !configs.has(config)) configs.set(config, isBrowserMode)
}

function getSelectedTestManagementTests (testManagementTestsBySuite, propertyName) {
  if (!testManagementTestsBySuite) return {}

  const selectedTests = {}
  for (const [testSuite, tests] of Object.entries(testManagementTestsBySuite)) {
    for (const [testName, properties] of Object.entries(tests)) {
      if (properties?.[propertyName]) {
        selectedTests[testSuite] ||= {}
        selectedTests[testSuite][testName] = true
      }
    }
  }
  return selectedTests
}

function installMainProcessReporter (
  ctx,
  frameworkVersion,
  testSessionConfiguration,
  testOptimizationData,
  state,
  options
) {
  if (!ctx?.reporters) return

  const reporterState = {
    frameworkVersion,
    getTestImpactAnalysisSuiteState: options.getTestImpactAnalysisSuiteState,
    isActive: true,
    shouldReportTestModule: options.shouldReportTestModule,
    state,
    testSessionConfiguration,
    testOptimizationData,
  }
  const installedReporterState = mainProcessReporterStates.get(ctx)
  if (installedReporterState) {
    Object.assign(installedReporterState, reporterState)
    if (!ctx.reporters.includes(installedReporterState.reporter)) {
      installedReporterState.reporter = createMainProcessReporter(installedReporterState)
      ctx.reporters.push(installedReporterState.reporter)
    }
    return
  }

  reporterState.reporter = createMainProcessReporter(reporterState)
  mainProcessReporterStates.set(ctx, reporterState)
  ctx.reporters.push(reporterState.reporter)
}

/**
 * Returns whether an installed main-process setup needs to be reapplied after Vitest reloads reporters or configs.
 *
 * @param {{ reporters?: unknown[] }|undefined} ctx
 * @param {unknown} testSpecifications
 */
function isMainProcessSetupInvalidated (ctx, testSpecifications) {
  const installedReporterState = mainProcessReporterStates.get(ctx)
  if (!installedReporterState) {
    return false
  }

  if (Array.isArray(ctx?.reporters) && !ctx.reporters.includes(installedReporterState.reporter)) {
    return true
  }

  const configs = getNoWorkerInitVitestConfigs(ctx, testSpecifications)
  for (const config of configs.keys()) {
    if (!Array.isArray(config.setupFiles) ||
      !config.setupFiles.some(setupFile => VITEST_NO_WORKER_INIT_ENTRYPOINTS.has(setupFile))) {
      return true
    }
  }

  return false
}

function createMainProcessReporterRunState () {
  return {
    testSuiteContexts: new Map(),
    finishedTestModules: new Set(),
    finishedTaskIds: new Set(),
    taskAttemptStatuses: new Map(),
    tasksWithRecordedFinalAttempt: new Set(),
  }
}

function createMainProcessReporter (reporterState) {
  let runState = createMainProcessReporterRunState()
  const runStateStack = []

  return {
    onTestRunStart () {
      if (!isReporterActive()) return

      runState = createMainProcessReporterRunState()
      runStateStack.push(runState)
    },

    onTestRunEnd () {
      if (runStateStack.length === 0) return

      runStateStack.pop()
      if (runStateStack.length > 0) {
        runState = runStateStack.at(-1)
      }
    },

    onTestModuleStart (testModule) {
      if (!shouldReport(testModule)) return

      runState.finishedTestModules.delete(getTestModuleId(testModule))
      const testModuleTask = getTestModuleTask(testModule)
      if (testModuleTask?.tasks) {
        for (const task of getTypeTasks(testModuleTask.tasks)) {
          runState.finishedTaskIds.delete(task.id)
          runState.taskAttemptStatuses.delete(task.id)
          runState.tasksWithRecordedFinalAttempt.delete(task.id)
        }
      }
      startTestSuite(testModule)
    },

    onTestModuleEnd (testModule) {
      if (!shouldReport(testModule)) return

      return reportTestModule(testModule)
    },

    onTestCaseResult (testCase) {
      if (!shouldReport(testCase.module || testCase.task?.file)) return

      const task = getTestCaseTask(testCase)
      recordFinalTaskAttemptResult(task)
    },

    onTaskUpdate (packs, events) {
      if (!isReporterActive() || !events) return

      for (const event of events) {
        if (event[1] === 'test-retried' && !runState.finishedTaskIds.has(event[0])) {
          recordTaskAttemptStatus(event[0], 'fail', getTaskUpdateAttemptCount(event[0], packs))
        }
      }
    },

    onWatcherRerun () {
      for (const testSuiteCtx of runState.testSuiteContexts.values()) {
        testSuiteFinishCh.publish({
          status: 'skip',
          deferFlush: true,
          onDone: noop,
          ...testSuiteCtx.currentStore,
        })
      }
      runState.testSuiteContexts.clear()
      runState.finishedTestModules.clear()
      runState.finishedTaskIds.clear()
      runState.taskAttemptStatuses.clear()
      runState.tasksWithRecordedFinalAttempt.clear()
    },

    onFinished (files) {
      if (!isReporterActive() || !files) return

      for (const file of files) {
        const testModule = createTestModuleFromFile(file)
        if (shouldReport(testModule) && !runState.finishedTestModules.has(file.id)) {
          reportTestModule(testModule)
        }
      }
    },
  }

  function isReporterActive () {
    return reporterState.isActive === true
  }

  function shouldReport (testModule) {
    return isReporterActive() &&
      (!reporterState.shouldReportTestModule || reporterState.shouldReportTestModule(testModule))
  }

  function recordTaskAttemptStatus (taskId, status, attemptCount) {
    let statuses = runState.taskAttemptStatuses.get(taskId)
    if (!statuses) {
      statuses = []
      runState.taskAttemptStatuses.set(taskId, statuses)
    }
    if (attemptCount !== undefined && statuses.length >= attemptCount) return

    if (runState.tasksWithRecordedFinalAttempt.has(taskId)) {
      statuses.splice(-1, 0, status)
      return
    }
    statuses.push(status)
  }

  function recordFinalTaskAttemptResult (task) {
    const statuses = runState.taskAttemptStatuses.get(task.id)
    if (!statuses) return

    const attemptCount = getRepeatedAttemptCount(task, statuses)
    if (statuses.length < attemptCount) {
      statuses.push(getFinalRepeatedTaskStatus(task))
      runState.tasksWithRecordedFinalAttempt.add(task.id)
    }
  }

  function reportTestModule (testModule) {
    const testModuleId = getTestModuleId(testModule)
    const testModuleTask = getTestModuleTask(testModule)
    runState.finishedTestModules.add(testModuleId)
    const testSuiteCtx = runState.testSuiteContexts.get(testModuleId) || startTestSuite(testModule)
    const testTasks = getTypeTasks(testModuleTask.tasks)
    const testReports = []
    let testSuiteError

    for (const task of testTasks) {
      const testReport = getTestReport(task, testSuiteCtx.currentStore, testSuiteCtx.browserEnvironment)
      runState.finishedTaskIds.add(task.id)
      runState.taskAttemptStatuses.delete(task.id)
      runState.tasksWithRecordedFinalAttempt.delete(task.id)
      testReports.push(testReport)

      for (const attempt of testReport.nonFinalAttempts) {
        reportTestAttempt(testReport, attempt)
      }
    }

    for (const testReport of testReports) {
      const error = reportFinalTestAttempt(testReport)
      testSuiteError ||= error
    }

    const suiteTaskError = getSuiteTaskError(testModuleTask)
    recomputeTaskState(testModuleTask)
    const testSuiteResult = testModuleTask.result
    if (testSuiteResult?.errors?.length) {
      testSuiteError = testSuiteResult.errors[0]
    } else if (suiteTaskError) {
      testSuiteError = suiteTaskError
    }

    if (testSuiteError) {
      testSuiteCtx.error = testSuiteCtx.browserEnvironment
        ? normalizeVitestBrowserError(testSuiteError)
        : testSuiteError
      testSuiteErrorCh.runStores(testSuiteCtx, () => {})
    }

    testSuiteFinishCh.publish({
      status: getDatadogStatus(testSuiteResult),
      coverageFiles: getReportedCoverageFiles(testModuleTask, testSuiteCtx),
      coverageLibrary: testSuiteCtx.coverageLibrary,
      testSuiteAbsolutePath: testSuiteCtx.testSuiteAbsolutePath,
      deferFlush: true,
      onDone: noop,
      ...testSuiteCtx.currentStore,
    })
    runState.testSuiteContexts.delete(testModuleId)
  }

  function startTestSuite (testModule) {
    const { frameworkVersion, testSessionConfiguration } = reporterState
    const testModuleId = getTestModuleId(testModule)
    const browserEnvironment = getTestModuleBrowserEnvironment(testModule)
    const testSuiteAbsolutePath = getTestModuleFilepath(testModule)
    const repositoryRoot = testSessionConfiguration.repositoryRoot
    const testImpactAnalysisState = reporterState.getTestImpactAnalysisSuiteState?.(
      getTestSuitePath(testSuiteAbsolutePath, repositoryRoot || process.cwd())
    )
    const testSuiteCtx = {
      // Suites reported from the main process support TIA only when the caller provides its state (VM pools).
      disableTestImpactAnalysis: true,
      ...testImpactAnalysisState,
      coverageLibrary: testImpactAnalysisState?.isCodeCoverageEnabled ? 'v8' : undefined,
      browserEnvironment,
      browserDriver: browserEnvironment?.browserDriver,
      browserName: browserEnvironment?.browserName,
      browserProjectName: browserEnvironment?.browserProjectName,
      testSuiteAbsolutePath,
      frameworkVersion,
      testSessionId: testSessionConfiguration.testSessionId,
      testModuleId: testSessionConfiguration.testModuleId,
      testCommand: testSessionConfiguration.testCommand,
      repositoryRoot,
      codeOwnersEntries: testSessionConfiguration.codeOwnersEntries ?? undefined,
      requestErrorTags: reporterState.state.requestErrorTags,
      isTestFrameworkWorker: true,
      isBrowserMode: browserEnvironment !== undefined,
      isVitestNoWorkerInitActive: true,
    }
    testSuiteStartCh.runStores(testSuiteCtx, () => {})
    runState.testSuiteContexts.set(testModuleId, testSuiteCtx)
    return testSuiteCtx
  }

  function getTestReport (task, testSuiteStore, browserEnvironment) {
    const result = task.result
    const testSuiteAbsolutePath = task.file?.filepath
    const testName = getTestName(task)
    const testProperties = getMainProcessTestProperties(task, testSuiteAbsolutePath, testName)
    const { state } = reporterState
    let status = getDatadogStatus(result)

    if (task.meta?.__ddTestOptQuarantinedFailed && testProperties.isQuarantined && !testProperties.isAttemptToFix) {
      status = 'fail'
    }

    if (testProperties.isAttemptToFix && task.meta?.__ddTestOptAtfStatuses?.length) {
      return getRepeatedTestReport(task, testName, testSuiteAbsolutePath, testProperties, status, {
        browserEnvironment,
        errorCounts: task.meta.__ddTestOptAtfErrorCounts,
        finalStatus: getAttemptToFixFinalStatus,
        state,
        statuses: task.meta.__ddTestOptAtfStatuses,
        testSuiteStore,
        type: 'attempt_to_fix',
      })
    }

    if (testProperties.isEarlyFlakeDetection && task.meta?.__ddTestOptEfdStatuses?.length) {
      return getRepeatedTestReport(task, testName, testSuiteAbsolutePath, testProperties, status, {
        browserEnvironment,
        errorCounts: task.meta.__ddTestOptEfdErrorCounts,
        finalStatus: getEarlyFlakeDetectionFinalStatus,
        state,
        statuses: task.meta.__ddTestOptEfdStatuses,
        testSuiteStore,
        type: 'early_flake_detection',
      })
    }

    if (!testProperties.isAttemptToFix && task.meta?.__ddTestOptRepeatStatuses?.length) {
      return getRepeatedTestReport(task, testName, testSuiteAbsolutePath, testProperties, status, {
        browserEnvironment,
        errorCounts: task.meta.__ddTestOptRepeatErrorCounts,
        finalStatus: () => getExternalFinalStatus(status, testProperties),
        state,
        statuses: task.meta.__ddTestOptRepeatStatuses,
        testSuiteStore,
        type: 'external',
      })
    }

    const attemptStatuses = runState.taskAttemptStatuses.get(task.id)
    const retryCount = task.result?.retryCount || 0
    if (
      !testProperties.isAttemptToFix &&
      !testProperties.isEarlyFlakeDetection &&
      (attemptStatuses?.length > 1 || retryCount > 0)
    ) {
      return getRepeatedTestReport(task, testName, testSuiteAbsolutePath, testProperties, status, {
        browserEnvironment,
        errorCounts: task.meta?.__ddTestOptRetryErrorCounts,
        finalStatus: () => getExternalFinalStatus(status, testProperties),
        state,
        statuses: getRetriedTaskStatuses(attemptStatuses, retryCount, status),
        testSuiteStore,
        type: 'external',
      })
    }

    if (!testProperties.isAttemptToFix && task.result?.repeatCount > 0) {
      return getRepeatedTestReport(task, testName, testSuiteAbsolutePath, testProperties, status, {
        browserEnvironment,
        finalStatus: () => status,
        state,
        statuses: getRepeatedTaskStatuses(task, status),
        testSuiteStore,
        type: 'external',
      })
    }

    if (testProperties.isAttemptToFix) {
      logAttemptToFixTestExecution(testProperties.testSuite, testName, loggedAttemptToFixTests)
    }

    if (testProperties.isDisabled && !testProperties.isAttemptToFix) {
      status = 'skip'
      if (result) result.state = 'skip'
    } else if (testProperties.isQuarantined && status === 'fail' && !testProperties.isAttemptToFix) {
      result.state = 'pass'
    }

    const errors = browserEnvironment
      ? normalizeVitestBrowserErrors(result?.errors)
      : result?.errors || []

    return {
      browserEnvironment,
      errors,
      nonFinalAttempts: [],
      state,
      status,
      task,
      testName,
      testProperties,
      testSuiteAbsolutePath,
      testSuiteStore,
    }
  }

  function getMainProcessTestProperties (task, testSuiteAbsolutePath, testName) {
    const { state, testOptimizationData, testSessionConfiguration } = reporterState
    const testProperties = testOptimizationData.testPropertiesByFilepath?.[testSuiteAbsolutePath]
    const testSuite = testProperties?.testSuite || getTestSuitePath(
      testSuiteAbsolutePath,
      testSessionConfiguration.repositoryRoot || process.cwd()
    )
    const knownTests = testProperties?.knownTests
    const testManagementProperties = testProperties?.testManagementTests?.[testName] || {}
    const annotations = task.meta?.__ddTestOptAnnotations || {}
    const isAttemptToFix = testManagementProperties.isAttemptToFix && !annotations.noAutoRetry
    const isNew = !!(
      !isAttemptToFix &&
      state.isKnownTestsEnabled &&
      knownTests &&
      (state.isEfdSuiteAdmissionEnabled || !state.isEarlyFlakeDetectionFaulty) &&
      !knownTests.includes(testName)
    )
    const isModified = testProperties?.isModified === true
    const { flakyTestRetriesConfiguration } = testOptimizationData
    const isFlakyTestRetries = !annotations.noAutoRetry && !!flakyTestRetriesConfiguration &&
      isFlakyTestRetriesEnabledForTask({
        isFlakyTestRetriesEnabled: state.isFlakyTestRetriesEnabled,
        isDynamicAtrEnabled: state.isDynamicAtrEnabled,
        flakyTestRetriesIncludesUnnamedProject: flakyTestRetriesConfiguration.includesUnnamedProject,
        flakyTestRetriesProjectNames: flakyTestRetriesConfiguration.projectNames,
        flakyTestRetriesUseRetryMarker: flakyTestRetriesConfiguration.usesRetryMarker,
      }, task)

    return {
      isAttemptToFix,
      annotations,
      assignedProperties: testManagementProperties,
      isDisabled: testManagementProperties.isDisabled && !annotations.mustFail,
      isEarlyFlakeDetection: task.meta?.__ddTestOptEfdRetries !== undefined,
      isFlakyTestRetries,
      isQuarantined: testManagementProperties.isQuarantined && !annotations.mustFail,
      isModified,
      isNew,
      testSuite,
      hasDynamicName: isNew && DYNAMIC_NAME_RE.test(testName),
    }
  }
}

function getTaskUpdateAttemptCount (taskId, packs) {
  if (!packs) return

  for (const pack of packs) {
    if (pack[0] === taskId) {
      return getRepeatedAttemptCount({
        id: taskId,
        result: pack[1],
        meta: pack[2],
      }, [])
    }
  }
}

function createTestModuleFromFile (file) {
  return {
    id: file.id,
    moduleId: file.filepath,
    project: file.project,
    projectName: file.projectName,
    task: file,
  }
}

function getTestModuleId (testModule) {
  return testModule.id || getTestModuleFilepath(testModule)
}

function getTestModuleTask (testModule) {
  if (testModule.task?.tasks) {
    return testModule.task
  }

  const task = createTaskFromReportedTask(testModule)
  task.file = task
  return task
}

function getTestCaseTask (testCase) {
  if (testCase.task) {
    return testCase.task
  }

  return createTaskFromReportedTask(testCase, {
    filepath: getTestModuleFilepath(testCase.module),
    projectName: getTestModuleProjectName(testCase.module),
  })
}

function createTaskFromReportedTask (reportedTask, file, suite) {
  const task = {
    id: reportedTask.id,
    type: reportedTask.type,
    name: reportedTask.name || reportedTask.relativeModuleId || reportedTask.moduleId,
    location: reportedTask.location,
    mode: reportedTask.options?.mode,
    meta: getReportedTaskMeta(reportedTask),
    result: getReportedTaskResult(reportedTask),
    file,
    suite,
  }

  if (reportedTask.type === 'module') {
    task.filepath = reportedTask.moduleId
    task.projectName = getTestModuleProjectName(reportedTask)
  }

  const children = getReportedTaskChildren(reportedTask)
  if (children) {
    task.tasks = []
    const taskFile = file || task
    const childSuite = task.type === 'suite' ? task : undefined
    for (const child of children) {
      task.tasks.push(createTaskFromReportedTask(child, taskFile, childSuite))
    }
  }

  return task
}

function getReportedTaskChildren (reportedTask) {
  const children = reportedTask.children
  if (!children) return

  if (typeof children.array === 'function') {
    return children.array()
  }

  if (Array.isArray(children)) {
    return children
  }

  return [...children]
}

/**
 * Returns the repository files a VM pool worker covered while running a test suite.
 *
 * @param {{ meta?: { __ddTestOptCoverageFiles?: string[] } }} testModuleTask
 * @param {{ isCodeCoverageEnabled?: boolean, repositoryRoot?: string }} testSuiteCtx
 * @returns {string[] | undefined}
 */
function getReportedCoverageFiles (testModuleTask, testSuiteCtx) {
  const reportedFiles = testModuleTask.meta?.__ddTestOptCoverageFiles
  if (!testSuiteCtx.isCodeCoverageEnabled || !Array.isArray(reportedFiles)) return

  const repositoryRoot = realpath(testSuiteCtx.repositoryRoot || process.cwd())
  const coverageFiles = []
  for (const filename of reportedFiles) {
    if (typeof filename === 'string' && isFileInRepository(filename, repositoryRoot)) {
      coverageFiles.push(filename)
    }
  }
  return coverageFiles
}

function getReportedTaskMeta (reportedTask) {
  if (typeof reportedTask.meta === 'function') {
    return reportedTask.meta()
  }

  return reportedTask.meta || {}
}

function getReportedTaskResult (reportedTask) {
  let result
  if (typeof reportedTask.result === 'function') {
    result = reportedTask.result()
  } else if (typeof reportedTask.state === 'function') {
    result = {
      errors: typeof reportedTask.errors === 'function' ? reportedTask.errors() : undefined,
      state: reportedTask.state(),
    }
  } else {
    result = reportedTask.result
  }

  const diagnostic = typeof reportedTask.diagnostic === 'function'
    ? reportedTask.diagnostic()
    : undefined

  return {
    duration: diagnostic?.duration,
    errors: result?.errors,
    note: result?.note,
    repeatCount: diagnostic?.repeatCount,
    retryCount: diagnostic?.retryCount,
    state: result?.state,
  }
}

function getTestModuleFilepath (testModule) {
  return testModule.moduleId || testModule.task?.filepath || testModule.filepath
}

function getTestModuleProjectName (testModule) {
  return normalizeProjectName(
    testModule.projectName || getProjectName(testModule.project) || testModule.task?.projectName ||
      testModule.task?.file?.projectName
  )
}

function getRepeatedTestReport (task, testName, testSuiteAbsolutePath, testProperties, status, options) {
  const result = task.result
  const { browserEnvironment, errorCounts, finalStatus, state, statuses, testSuiteStore, type } = options
  const errors = browserEnvironment
    ? normalizeVitestBrowserErrors(result?.errors)
    : result?.errors || []
  const finalAttemptStatus = finalStatus(statuses, testProperties)
  const hasFailure = finalAttemptStatus === 'fail'
  const attempts = []
  const attemptCount = getRepeatedAttemptCount(task, statuses)
  let errorIndex = 0
  let previousErrorCount = 0

  if (type === 'attempt_to_fix') {
    logAttemptToFixTestExecution(testProperties.testSuite, testName, loggedAttemptToFixTests)
  }

  for (let index = 0; index < attemptCount; index++) {
    const isFinalAttempt = index === attemptCount - 1
    const attemptStatus = statuses[index] || 'pass'
    const nextErrorCount = errorCounts?.[index]
    const error = attemptStatus === 'fail'
      ? errors[nextErrorCount === undefined ? errorIndex : previousErrorCount] || errors[errorIndex] || errors[0]
      : undefined
    if (nextErrorCount !== undefined) {
      previousErrorCount = nextErrorCount
    } else if (attemptStatus === 'fail') {
      errorIndex++
    }
    const attempt = {
      index,
      attemptToFixFailed: type === 'attempt_to_fix' && isFinalAttempt && hasFailure,
      duration: task.meta?.__ddTestOptAttemptDurations?.[index],
      earlyFlakeAbortReason: type === 'early_flake_detection' && isFinalAttempt
        ? task.meta?.__ddTestOptEfdAbortReason
        : undefined,
      error,
      finalStatus: isFinalAttempt ? finalAttemptStatus : undefined,
      hasFailedAllRetries: hasFailedAllManagedRetries(
        task,
        testProperties,
        type,
        statuses,
        isFinalAttempt
      ),
      isRetry: index > 0,
      status: attemptStatus,
    }
    if (type === 'attempt_to_fix') {
      attempt.attemptToFixPassed = isFinalAttempt && !hasFailure
    } else if (type === 'early_flake_detection') {
      attempt.isRetryReasonEfd = index > 0
    }
    attempts.push(attempt)
  }

  return {
    browserEnvironment,
    errors,
    finalAttempt: attempts.at(-1),
    nonFinalAttempts: attempts.slice(0, -1),
    state,
    status,
    task,
    testName,
    testProperties,
    testSuiteAbsolutePath,
    testSuiteStore,
  }
}

/**
 * Returns whether a final failed attempt exhausted Datadog-managed retries.
 *
 * @param {{
 *   meta?: { __ddTestOptEfdRetries?: number },
 *   repeats?: number,
 *   result?: { retryCount?: number }
 * }} task
 * @param {{ isFlakyTestRetries?: boolean }} testProperties
 * @param {'attempt_to_fix'|'early_flake_detection'|'external'} type
 * @param {string[]} statuses
 * @param {boolean} isFinalAttempt
 */
function hasFailedAllManagedRetries (task, testProperties, type, statuses, isFinalAttempt) {
  if (!isFinalAttempt || statuses.length === 0 || !statuses.every(status => status === 'fail')) {
    return false
  }

  if (type === 'attempt_to_fix') {
    return true
  }

  if (type === 'early_flake_detection') {
    return (task.meta?.__ddTestOptEfdRetries || 0) > 0
  }

  return testProperties.isFlakyTestRetries === true && (task.result?.retryCount || 0) > 0
}

function getRepeatedAttemptCount (task, statuses) {
  const retries = task.meta?.__ddTestOptAtfRetries ?? task.meta?.__ddTestOptEfdRetries ??
    Math.max(task.result?.retryCount || 0, task.repeats || 0)
  return Math.max(statuses.length, retries + 1)
}

function getAttemptToFixFinalStatus (statuses) {
  return statuses.includes('fail') ? 'fail' : 'pass'
}

function getEarlyFlakeDetectionFinalStatus (statuses, testProperties) {
  if (testProperties.isDisabled || testProperties.isQuarantined) return 'skip'
  return statuses.includes('pass') ? 'pass' : 'fail'
}

/**
 * Returns the final status for user-configured retries and repeats.
 *
 * @param {string} status
 * @param {{ isDisabled?: boolean, isQuarantined?: boolean }} testProperties
 */
function getExternalFinalStatus (status, testProperties) {
  return testProperties.isDisabled || testProperties.isQuarantined ? 'skip' : status
}

function getRepeatedTaskStatuses (task, status) {
  const repeatedStatuses = []
  const repeatCount = task.result?.repeatCount || 0
  for (let index = 0; index <= repeatCount; index++) {
    repeatedStatuses.push(status)
  }
  return repeatedStatuses
}

/**
 * Completes reporter retry events with Vitest's final retry count and status.
 *
 * @param {string[]} recordedStatuses
 * @param {number} retryCount
 * @param {string} finalStatus
 * @returns {string[]}
 */
function getRetriedTaskStatuses (recordedStatuses = [], retryCount, finalStatus) {
  const statuses = [...recordedStatuses]
  const attemptCount = Math.max(statuses.length, retryCount + 1)
  while (statuses.length < attemptCount - 1) {
    statuses.push('fail')
  }
  statuses[attemptCount - 1] = finalStatus
  return statuses
}

function reportFinalTestAttempt (testReport) {
  const {
    browserEnvironment,
    errors,
    state,
    status,
    task,
    testName,
    testProperties,
    testSuiteAbsolutePath,
    testSuiteStore,
  } = testReport

  if (status === 'skip') {
    recordTestManagementExecution({
      testSuite: testProperties.testSuite,
      testName,
      status,
      isAttemptToFix: testProperties.isAttemptToFix,
      isDisabled: testProperties.isDisabled,
      isQuarantined: testProperties.isQuarantined,
    })
    if (testProperties.isAttemptToFix) {
      recordAttemptToFixExecution(state.attemptToFixExecutions, {
        testSuite: testProperties.testSuite,
        testName,
        status,
        isDisabled: testProperties.isDisabled,
        isQuarantined: testProperties.isQuarantined,
      })
    }
    const attemptIndex = task.meta?.__ddTestOptCurrentAttemptIndex ?? 0
    const attemptStartTime = task.meta?.__ddTestOptAttemptStartTimes?.[attemptIndex]
    const {
      isRumActive,
      testExecutionId,
    } = getRumCorrelation(task, attemptIndex)
    testSkipCh.publish({
      ...browserEnvironment,
      annotations: testProperties.annotations,
      testName,
      testSuiteAbsolutePath,
      isNew: testProperties.isNew,
      isAttemptToFix: testProperties.assignedProperties.isAttemptToFix,
      isDisabled: testProperties.assignedProperties.isDisabled,
      isQuarantined: testProperties.assignedProperties.isQuarantined,
      isRumActive,
      isTestFrameworkWorker: true,
      requestErrorTags: state.requestErrorTags,
      startTime: Number.isFinite(attemptStartTime) ? attemptStartTime : undefined,
      duration: task.meta?.__ddTestOptAttemptDurations?.[attemptIndex],
      testStartLine: task.location?.line,
      testExecutionId,
      ...testSuiteStore,
    })
    return
  }

  const result = task.result
  const finalStatus = getFinalTestStatus(testReport)
  const finalAttempt = testReport.finalAttempt

  if (status === 'fail') {
    const error = finalAttempt?.error || errors[0]
    reportTestAttempt(testReport, finalAttempt || {
      error,
      finalStatus,
      hasFailedAllRetries: hasFailedAllManagedRetries(
        task,
        testProperties,
        'external',
        ['fail'],
        true
      ),
      isRetry: (result?.retryCount || 0) > 0 || (result?.repeatCount || 0) > 0,
      status: 'fail',
    })
    return finalStatus === 'skip' ? undefined : error
  }

  reportTestAttempt(testReport, finalAttempt || {
    finalStatus,
    isRetry: (result?.retryCount || 0) > 0 || (result?.repeatCount || 0) > 0,
    status: 'pass',
  })
}

function reportTestAttempt (testReport, attempt) {
  const {
    browserEnvironment,
    state,
    task,
    testName,
    testProperties,
    testSuiteAbsolutePath,
    testSuiteStore,
  } = testReport
  const result = task.result
  const status = attempt.status
  const {
    isRumActive,
    testExecutionId,
  } = getRumCorrelation(task, attempt.index)
  const attemptStartTimes = task.meta?.__ddTestOptAttemptStartTimes
  const attemptStartIndex = attempt.index ?? (attemptStartTimes?.length || 1) - 1
  const attemptStartTime = attemptStartTimes?.[attemptStartIndex]
  let duration
  if (status === 'pass') {
    if (
      attempt.duration !== undefined ||
      (!attempt.isRetry && isFinalTestAttempt(testReport, attempt) && result?.duration !== undefined)
    ) {
      duration = attempt.duration ?? result.duration
    }
  } else {
    duration = attempt.duration ??
      (shouldUseTaskDurationForFailure(testReport, attempt) ? result?.duration : undefined)
  }
  const testCtx = {
    ...browserEnvironment,
    currentStore: testSuiteStore,
    testName,
    testSuiteAbsolutePath,
    isRetry: attempt.isRetry,
    isNew: testProperties.isNew,
    hasDynamicName: testProperties.hasDynamicName,
    annotations: testProperties.annotations,
    isAttemptToFix: testProperties.assignedProperties.isAttemptToFix,
    isDisabled: testProperties.assignedProperties.isDisabled,
    isQuarantined: testProperties.assignedProperties.isQuarantined,
    isModified: testProperties.isModified,
    isRetryReasonEfd: attempt.isRetryReasonEfd,
    isRetryReasonAttemptToFix: testProperties.isAttemptToFix && attempt.isRetry,
    isRetryReasonAtr: !testProperties.isAttemptToFix && !testProperties.isEarlyFlakeDetection &&
      testProperties.isFlakyTestRetries,
    isRumActive,
    isTestFrameworkWorker: true,
    requestErrorTags: state.requestErrorTags,
    startTime: Number.isFinite(attemptStartTime)
      ? attemptStartTime
      : (Number.isFinite(duration) && duration >= 0 ? Date.now() - duration : undefined),
    testStartLine: task.location?.line,
    testExecutionId,
  }
  recordTestManagementExecution({
    testSuite: testProperties.testSuite,
    testName,
    status,
    isAttemptToFix: testProperties.isAttemptToFix,
    isDisabled: testProperties.isDisabled,
    isQuarantined: testProperties.isQuarantined,
  })
  if (testProperties.isAttemptToFix) {
    recordAttemptToFixExecution(state.attemptToFixExecutions, {
      testSuite: testProperties.testSuite,
      testName,
      status,
      isDisabled: testProperties.isDisabled,
      isQuarantined: testProperties.isQuarantined,
    })
  }
  if (testProperties.hasDynamicName) {
    state.newTestsWithDynamicNames.add(`${testProperties.testSuite} › ${testName}`)
  }
  if (attempt.attemptToFixPassed) {
    testCtx.attemptToFixPassed = true
  } else if (attempt.attemptToFixFailed) {
    testCtx.attemptToFixFailed = true
  }
  testStartCh.runStores(testCtx, () => {})
  testCtx.status = status
  testCtx.task = task
  if (status === 'pass' && duration !== undefined) {
    testCtx.duration = duration
  }
  testFinishTimeCh.runStores(testCtx, () => {})

  if (status === 'pass') {
    testPassCh.publish({
      task,
      earlyFlakeAbortReason: attempt.earlyFlakeAbortReason,
      finalStatus: attempt.finalStatus,
      ...testCtx.currentStore,
    })
    return
  }

  testErrorCh.publish({
    duration,
    error: attempt.error,
    earlyFlakeAbortReason: attempt.earlyFlakeAbortReason,
    finalStatus: attempt.finalStatus,
    hasFailedAllRetries: attempt.hasFailedAllRetries,
    attemptToFixFailed: attempt.attemptToFixFailed,
    ...testCtx.currentStore,
  })
}

/**
 * Returns the browser RUM correlation metadata for a test attempt.
 *
 * @param {object} task
 * @param {number|undefined} attemptIndex
 * @returns {{ isRumActive?: boolean, testExecutionId?: string }}
 */
function getRumCorrelation (task, attemptIndex) {
  const testExecutionIds = task.meta?.__ddTestOptRumTestExecutionIds
  if (!Array.isArray(testExecutionIds) || testExecutionIds.length === 0) return {}

  attemptIndex ??= testExecutionIds.length - 1
  return {
    isRumActive: task.meta?.__ddTestOptRumActive?.[attemptIndex] === true,
    testExecutionId: testExecutionIds[attemptIndex],
  }
}

function isFinalTestAttempt (testReport, attempt) {
  return attempt.finalStatus !== undefined || testReport.finalAttempt === undefined
}

function shouldUseTaskDurationForFailure (testReport, attempt) {
  return !attempt.isRetry && attempt.finalStatus !== undefined && testReport.finalAttempt === undefined
}

function getFinalTestStatus (testReport) {
  const testProperties = testReport.testProperties
  if (testProperties.isAttemptToFix) {
    return testReport.finalAttempt?.finalStatus
  }
  if (testProperties.isDisabled || testProperties.isQuarantined) {
    return 'skip'
  }
  return testReport.status
}

function getDatadogStatus (result) {
  const state = result?.state
  if (state === 'pass' || state === 'passed') return 'pass'
  if (state === 'fail' || state === 'failed') return 'fail'
  return 'skip'
}

function getFinalRepeatedTaskStatus (task) {
  return task.meta?.__ddTestOptQuarantinedFailed ? 'fail' : getDatadogStatus(task.result)
}

function getSuiteTaskError (task) {
  const suiteTasks = getTypeTasks(task.tasks || [], 'suite')
  for (const suiteTask of suiteTasks) {
    if (suiteTask.result?.state === 'fail' && suiteTask.result?.errors?.length) {
      return suiteTask.result.errors[0]
    }
  }
}

function recomputeTaskState (task) {
  if (!task.tasks) {
    return getDatadogStatus(task.result)
  }

  const hasErrors = task.result?.errors?.length > 0
  let hasFailed = false
  let hasPassed = false

  for (const child of task.tasks) {
    const childStatus = recomputeTaskState(child)
    hasFailed ||= childStatus === 'fail'
    hasPassed ||= childStatus === 'pass'
  }

  const status = hasErrors || hasFailed ? 'fail' : hasPassed ? 'pass' : 'skip'
  task.result ||= {}
  task.result.state = status
  return status
}

function filterDatadogTestOptimizationTokens (tokens) {
  const filteredTokens = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (typeof token !== 'string') {
      filteredTokens.push(token)
      continue
    }
    const valueSeparator = token.indexOf('=')
    if (valueSeparator !== -1) {
      const flag = token.slice(0, valueSeparator)
      const value = token.slice(valueSeparator + 1)
      if (shouldRemoveNodeOption(flag, value)) {
        continue
      }
    }

    if (token.startsWith('-r') && token.length > 2 && isDatadogTestOptimizationBootstrap(token.slice(2))) {
      continue
    }

    if (
      DATADOG_TEST_OPTIMIZATION_NODE_OPTION_FLAGS.has(token) &&
      typeof tokens[index + 1] === 'string' &&
      isDatadogTestOptimizationBootstrap(tokens[index + 1])
    ) {
      index++
      continue
    }

    filteredTokens.push(token)
  }

  return filteredTokens
}

function removeDatadogTestOptimizationNodeOptions (nodeOptions) {
  if (!nodeOptions) return nodeOptions

  const tokens = splitNodeOptions(nodeOptions)
  const filteredTokens = filterDatadogTestOptimizationTokens(tokens)
  if (filteredTokens.length === tokens.length) return nodeOptions

  return serializeNodeOptions(filteredTokens)
}

/**
 * Removes Datadog Test Optimization preload flags from a worker `execArgv` array.
 *
 * @param {string[]|undefined} execArgv
 */
function filterWorkerExecArgv (execArgv) {
  if (!Array.isArray(execArgv)) return execArgv

  return filterDatadogTestOptimizationTokens(execArgv)
}

function hasDatadogTestOptimizationNodeOptions (nodeOptions) {
  if (!nodeOptions) return false

  const tokens = splitNodeOptions(nodeOptions)
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    const valueSeparator = token.indexOf('=')
    if (valueSeparator !== -1) {
      const flag = token.slice(0, valueSeparator)
      const value = token.slice(valueSeparator + 1)
      if (shouldRemoveNodeOption(flag, value)) {
        return true
      }
    }

    if (token.startsWith('-r') && token.length > 2 && isDatadogTestOptimizationBootstrap(token.slice(2))) {
      return true
    }

    if (
      DATADOG_TEST_OPTIMIZATION_NODE_OPTION_FLAGS.has(token) &&
      isDatadogTestOptimizationBootstrap(tokens[index + 1])
    ) {
      return true
    }
  }
  return false
}

function shouldRemoveNodeOption (flag, value) {
  return DATADOG_TEST_OPTIMIZATION_NODE_OPTION_FLAGS.has(flag) &&
    isDatadogTestOptimizationBootstrap(value)
}

/**
 * Normalizes a resolved filesystem path for exact bootstrap path comparison.
 *
 * @param {string} filepath
 */
function normalizeBootstrapFilePath (filepath) {
  return process.platform === 'win32' ? filepath.toLowerCase() : filepath
}

/**
 * Resolves an explicit file path or `file:` URL option value to an absolute filesystem path.
 *
 * @param {string} value
 */
function resolveExplicitBootstrapPath (value) {
  if (value.startsWith('file:')) {
    try {
      return fileURLToPath(value)
    } catch {
      return
    }
  }

  if (
    !path.isAbsolute(value) &&
    !value.startsWith('./') &&
    !value.startsWith('../') &&
    !value.startsWith('.\\') &&
    !value.startsWith('..\\')
  ) {
    return
  }

  const lastSeparatorIndex = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  const queryIndex = value.indexOf('?', lastSeparatorIndex + 1)
  const hashIndex = value.indexOf('#', lastSeparatorIndex + 1)
  const suffixIndex = queryIndex === -1
    ? hashIndex
    : (hashIndex === -1 ? queryIndex : Math.min(queryIndex, hashIndex))
  const filepath = suffixIndex === -1 ? value : value.slice(0, suffixIndex)
  return path.resolve(filepath)
}

/**
 * Returns whether an explicit path or `file:` URL points to a Datadog Test Optimization bootstrap file.
 *
 * @param {string} value
 */
function isOwnDatadogTestOptimizationBootstrapPath (value) {
  const resolvedPath = resolveExplicitBootstrapPath(value)
  if (!resolvedPath) return false

  if (DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_PATHS.has(normalizeBootstrapFilePath(resolvedPath))) {
    return true
  }

  const normalizedResolvedPath = resolvedPath.replaceAll('\\', '/')
  for (const bootstrap of DATADOG_TEST_OPTIMIZATION_BOOTSTRAPS) {
    if (normalizedResolvedPath.endsWith(`/node_modules/${bootstrap}`)) return true
  }

  const realResolvedPath = realpath(resolvedPath)
  if (
    realResolvedPath !== resolvedPath &&
    DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_PATHS.has(normalizeBootstrapFilePath(realResolvedPath))
  ) {
    return true
  }

  const resolvedDir = path.dirname(resolvedPath)
  const realResolvedDir = realpath(resolvedDir)
  if (realResolvedDir !== resolvedDir) {
    const realParentJoinedPath = path.join(realResolvedDir, path.basename(resolvedPath))
    return DATADOG_TEST_OPTIMIZATION_BOOTSTRAP_PATHS.has(normalizeBootstrapFilePath(realParentJoinedPath))
  }

  return false
}

function isDatadogTestOptimizationBootstrap (value) {
  if (!value) return false

  const normalizedValue = value.replaceAll('\\', '/')
  if (DATADOG_TEST_OPTIMIZATION_BOOTSTRAPS.has(normalizedValue)) return true

  for (const bootstrap of DATADOG_TEST_OPTIMIZATION_BOOTSTRAPS) {
    if (normalizedValue.endsWith(`/node_modules/${bootstrap}`)) return true
  }

  return isOwnDatadogTestOptimizationBootstrapPath(value)
}

function splitNodeOptions (nodeOptions) {
  const tokens = []
  let token = ''
  let quote

  for (let index = 0; index < nodeOptions.length; index++) {
    const char = nodeOptions[index]

    if (quote) {
      // Node treats a backslash inside double quotes as escaping the next character.
      if (char === '\\' && index + 1 < nodeOptions.length) {
        token += nodeOptions[++index]
        continue
      }

      if (char === quote) {
        quote = undefined
      } else {
        token += char
      }
      continue
    }

    // NODE_OPTIONS uses double quotes for grouping; apostrophes belong to option values.
    if (char === '"') {
      quote = char
      continue
    }

    // Node's ParseNodeOptionsEnvVar splits unquoted arguments on ASCII space only.
    if (char === ' ') {
      if (token) {
        tokens.push(token)
        token = ''
      }
      continue
    }

    token += char
  }

  if (token) {
    tokens.push(token)
  }
  return tokens
}

function serializeNodeOptions (tokens) {
  let serializedTokens = ''
  let hasSerializedToken = false
  for (const token of tokens) {
    if (hasSerializedToken) serializedTokens += ' '
    if (NODE_OPTIONS_QUOTE_RE.test(token)) {
      // Escape only Node's grouping syntax; JSON would turn literal whitespace into escape letters.
      serializedTokens += `"${token.replaceAll('\\', '\\\\').replaceAll('"', String.raw`\"`)}"`
    } else {
      serializedTokens += token
    }
    hasSerializedToken = true
  }
  return serializedTokens
}

function getTestSpecificationProject (testSpecification) {
  if (Array.isArray(testSpecification)) {
    return testSpecification[0]
  }
  return testSpecification?.project
}

function getTestSpecificationFile (testSpecification) {
  if (Array.isArray(testSpecification)) {
    return testSpecification[1]
  }
  return testSpecification
}

function getTestSpecificationOptions (testSpecification) {
  if (Array.isArray(testSpecification)) {
    return testSpecification[2]
  }
  return testSpecification
}

function getTestSpecificationPool (testSpecification) {
  const options = getTestSpecificationOptions(testSpecification)
  const file = getTestSpecificationFile(testSpecification)
  const project = getTestSpecificationProject(testSpecification)
  const projectConfig = safeConfig(project)
  return options?.pool ||
    file?.pool ||
    testSpecification?.pool ||
    projectConfig?.pool ||
    project?.serializedConfig?.pool ||
    project?.pool
}

function getEffectiveTestSpecificationPool (testSpecification, defaultPool) {
  return getTestSpecificationPool(testSpecification) || defaultPool
}

/**
 * Resolves Vitest's default worker pool when the user did not configure one.
 *
 * @param {{ pool?: string }|undefined} config
 */
function getEffectiveConfigPool (config) {
  return config?.pool || VITEST_DEFAULT_POOL
}

function getPoolOptionsIsolate (config, pool) {
  if (!pool) return

  return config?.poolOptions?.[pool]?.isolate
}

/**
 * Returns whether a Vitest pool isolates each test file in its own VM context.
 *
 * @param {string|undefined} pool
 */
function isVmPool (pool) {
  return pool === 'vmForks' || pool === 'vmThreads'
}

function getEffectiveConfigIsolate (config, pool) {
  if (isVmPool(pool)) return true

  return getPoolOptionsIsolate(config, pool) ?? config?.isolate
}

function getTestSpecificationIsolate (testSpecification, pool) {
  const options = getTestSpecificationOptions(testSpecification)
  const file = getTestSpecificationFile(testSpecification)
  const project = getTestSpecificationProject(testSpecification)
  const projectConfig = safeConfig(project)
  return getPoolOptionsIsolate(options, pool) ??
    getPoolOptionsIsolate(file, pool) ??
    getPoolOptionsIsolate(projectConfig, pool) ??
    getPoolOptionsIsolate(project?.serializedConfig, pool) ??
    getPoolOptionsIsolate(project, pool) ??
    getPoolOptionsIsolate(testSpecification, pool) ??
    options?.isolate ??
    file?.isolate ??
    projectConfig?.isolate ??
    project?.serializedConfig?.isolate ??
    project?.isolate ??
    testSpecification?.isolate
}

function getEffectiveTestSpecificationIsolate (testSpecification, pool, defaultIsolate) {
  if (isVmPool(pool)) return true

  const isolate = getTestSpecificationIsolate(testSpecification, pool)
  return isolate === undefined ? defaultIsolate : isolate
}

function getProjectName (project) {
  return normalizeProjectName(project?.name || safeConfig(project)?.name || project?.test?.name)
}

function normalizeProjectName (name) {
  if (typeof name === 'string') return name

  const label = name?.label
  return typeof label === 'string' ? label : undefined
}

/**
 * Returns whether a Vitest specification runs in Browser Mode.
 *
 * @param {object} testSpecification
 */
function isBrowserTestSpecification (testSpecification) {
  return getTestSpecificationPool(testSpecification) === 'browser' ||
    isBrowserProject(getTestSpecificationProject(testSpecification))
}

/**
 * Returns whether a Vitest project has Browser Mode enabled.
 *
 * @param {object|undefined} project
 */
function isBrowserProject (project) {
  try {
    if (project?.isBrowserEnabled?.() === true) return true
  } catch {}
  return getProjectReportingConfig(project)?.browser?.enabled === true
}

/**
 * Returns whether Vitest can overlap tests or their setup and teardown.
 *
 * @param {object|undefined} config
 */
function hasConcurrentTestExecution (config) {
  const sequence = config?.sequence
  return sequence?.concurrent === true ||
    sequence?.hooks === 'parallel' ||
    sequence?.setupFiles === 'parallel'
}

/**
 * Returns whether Vitest can overlap browser execution that shares the RUM correlation cookie origin.
 *
 * @param {object} ctx
 * @param {object[]|undefined} testSpecifications
 */
function canRaceRumCorrelation (ctx, testSpecifications) {
  if (!Array.isArray(testSpecifications)) {
    return hasConcurrentTestExecution(safeConfig(ctx))
  }

  let browserFileCount = 0
  let hasBrowserProject = false
  let project
  for (const testSpecification of testSpecifications) {
    const testProject = getTestSpecificationProject(testSpecification)
    if (!isBrowserTestSpecification(testSpecification)) continue

    const config = getProjectReportingConfig(testProject) || safeConfig(ctx)
    if (hasConcurrentTestExecution(config)) return true

    browserFileCount++
    if (hasBrowserProject && testProject !== project) return true
    project = testProject
    hasBrowserProject = true
  }
  if (browserFileCount < 2) return false

  const config = getProjectReportingConfig(project) || safeConfig(ctx)
  const fileParallelism = config?.browser?.fileParallelism ?? config?.fileParallelism
  return fileParallelism !== false && config?.maxWorkers !== 1
}

function getTestModuleBrowserEnvironment (testModule) {
  const project = testModule?.project
  const config = getProjectReportingConfig(project)
  const isBrowserMode = testModule?.task?.pool === 'browser' ||
    testModule?.pool === 'browser' ||
    isBrowserProject(project)
  if (!isBrowserMode) return

  const provider = config?.browser?.provider
  const browserDriver = typeof provider === 'string' ? provider : provider?.name

  return {
    browserDriver,
    browserName: config?.browser?.name,
    browserProjectName: getTestModuleProjectName(testModule),
    isBrowserMode: true,
  }
}

/**
 * Returns the runtime or serialized project configuration used for read-only reporting metadata.
 *
 * @param {object|undefined} project
 * @returns {object|undefined}
 */
function getProjectReportingConfig (project) {
  const config = safeConfig(project)
  if (config) return config

  try {
    return project?.serializedConfig
  } catch {}
}

function safeConfig (project) {
  let config
  try {
    config = project?.config
  } catch {}
  return config
}

function safeWorkspaceProject (ctx) {
  let project
  try {
    project = getWorkspaceProject(ctx)
  } catch {}
  return project
}

module.exports = {
  addBrowserAnnotationPlugin,
  configure,
  deactivate,
  configureWorkerEnv,
  filterWorkerExecArgv,
  isMainProcessSetupInvalidated,
  isSupportedVersion,
  isVmPool,
  isVmPoolSupportedVersion,
  shouldUse,
  warnUnsupportedVmPoolVersion,
}
