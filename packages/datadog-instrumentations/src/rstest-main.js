'use strict'

const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { EMPTY_EFD_RETRY_POLICY } = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const { getEnvironmentVariable } = require('../../dd-trace/src/config/helper')
const log = require('../../dd-trace/src/log')
const {
  DYNAMIC_NAME_RE,
  TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE,
  getIsFaultyEarlyFlakeDetection,
  getTestSuitePath,
  isMarkedAsUnskippable,
  logAttemptToFixTestExecution,
  recordAttemptToFixExecution,
  recordTestManagementExecution,
} = require('../../dd-trace/src/plugins/util/test')
const {
  coverageReportCh,
  createSourceMapCoverageResolver,
  getRstestCommand,
  getRstestTestName,
  globPatternToRegExp,
  itrSkippedSuitesCh,
  knownTestsCh,
  libraryConfigCh,
  mapRstestStatus,
  modifiedFilesCh,
  normalizeFilePath,
  normalizeRstestError,
  sessionConfigCh,
  sessionFinishCh,
  sessionStartCh,
  skippableSuitesCh,
  stripDatadogBootstrapFromNodeOptions,
  testErrorCh,
  testManagementTestsCh,
  testPassCh,
  testSkipCh,
  testStartCh,
  testSuiteErrorCh,
  testSuiteFinishCh,
  testSuiteStartCh,
} = require('./rstest-util')

const RSTEST_SETUP_FILE = path.join(__dirname, '..', '..', '..', 'ci', 'rstest-setup.mjs')
const RSTEST_WORKER_ENV = 'DD_RSTEST_WORKER'
const RSTEST_CONFIG_FILE_ENV = 'DD_RSTEST_CONFIG_FILE'
const RSTEST_SOURCEMAP_PLUGIN_NAME = 'datadog:rstest-tia-coverage-sourcemaps'

/** @type {WeakMap<object, { coverageLinesPct?: number }>} */
const activeRunStateByContext = new WeakMap()

let workerEnvRefCount = 0
let savedNodeOptions
let savedRstestWorker
let hadNodeOptions = false
let hadRstestWorker = false

/**
 * Returns the live process environment object for updating worker-inherited env vars.
 */
function getProcessEnv () {
  // eslint-disable-next-line eslint-rules/eslint-process-env
  return process.env
}

function enterWorkerEnvIsolation () {
  if (workerEnvRefCount === 0) {
    const env = getProcessEnv()
    savedNodeOptions = getEnvironmentVariable('NODE_OPTIONS')
    hadNodeOptions = savedNodeOptions !== undefined
    savedRstestWorker = getEnvironmentVariable(RSTEST_WORKER_ENV)
    hadRstestWorker = savedRstestWorker !== undefined

    const stripped = stripDatadogBootstrapFromNodeOptions(savedNodeOptions)
    if (stripped !== undefined) {
      env.NODE_OPTIONS = stripped
    }
    env[RSTEST_WORKER_ENV] = '1'
  }
  workerEnvRefCount++
}

function exitWorkerEnvIsolation () {
  workerEnvRefCount = Math.max(0, workerEnvRefCount - 1)
  if (workerEnvRefCount === 0) {
    const env = getProcessEnv()
    if (hadNodeOptions) {
      env.NODE_OPTIONS = savedNodeOptions
    } else {
      delete env.NODE_OPTIONS
    }
    if (hadRstestWorker) {
      env[RSTEST_WORKER_ENV] = savedRstestWorker
    } else {
      delete env[RSTEST_WORKER_ENV]
    }
  }
}

/**
 * Promisifies a diagnostic-channel request/response call expecting an `onDone` callback.
 *
 * @template T
 * @param {{ hasSubscribers: boolean, publish: (payload: object) => void }} ch
 * @param {object} [payload]
 * @returns {Promise<T|undefined>}
 */
function publishAsync (ch, payload = {}) {
  if (!ch.hasSubscribers) return Promise.resolve()
  return new Promise((resolve) => {
    ch.publish({ ...payload, onDone: resolve })
  })
}

/**
 * Checks whether a glob pattern is negated (`!...`).
 *
 * @param {string} pattern
 */
function isNegatedPattern (pattern) {
  return typeof pattern === 'string' && pattern.startsWith('!')
}

/**
 * Recursively walks `rootDir`, collecting POSIX-relative file paths while skipping
 * excluded directories such as `node_modules` and `.git`.
 *
 * @param {string} rootDir
 * @param {RegExp[]} excludeRegexes
 * @returns {string[]}
 */
function walkProjectFiles (rootDir, excludeRegexes) {
  const results = []
  const stack = ['']

  while (stack.length > 0) {
    const relDir = stack.pop()
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir
    let entries
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      const name = entry.name
      if (name === 'node_modules' || name === '.git' || name === '.rstest-temp') continue
      const relPath = relDir ? `${relDir}/${name}` : name
      if (excludeRegexes.some(re => re.test(relPath))) continue
      if (entry.isDirectory()) {
        stack.push(relPath)
      } else if (entry.isFile()) {
        results.push(relPath)
      }
    }
  }

  return results
}

/**
 * Discovers candidate test files for a single Rstest project.
 *
 * @param {object} project
 * @param {string} rootPath
 * @param {string[]} [fileFilters]
 * @returns {string[]}
 */
function discoverProjectTestFiles (project, rootPath, fileFilters) {
  const projectRoot = project.rootPath || project.normalizedConfig?.root || rootPath
  const includePatterns = project.normalizedConfig?.include || []
  const excludePatterns = project.normalizedConfig?.exclude?.patterns || []

  if (!includePatterns.length) {
    return []
  }

  const positiveIncludes = includePatterns.filter(p => typeof p === 'string' && !isNegatedPattern(p))
  if (!positiveIncludes.length) return []

  const negatedIncludes = includePatterns
    .filter(p => typeof p === 'string' && isNegatedPattern(p))
    .map(p => globPatternToRegExp(p.slice(1)))

  const includeRegexes = positiveIncludes.map(globPatternToRegExp)
  const excludeRegexes = excludePatterns
    .filter(p => typeof p === 'string' && !isNegatedPattern(p))
    .map(globPatternToRegExp)

  const files = new Set()
  for (const rel of walkProjectFiles(projectRoot, excludeRegexes)) {
    if (includeRegexes.some(re => re.test(rel)) && !negatedIncludes.some(re => re.test(rel))) {
      files.add(path.resolve(projectRoot, rel))
    }
  }

  let discovered = [...files]
  if (Array.isArray(fileFilters) && fileFilters.length > 0) {
    const normalizedFilters = fileFilters.map(f => normalizeFilePath(f).toLowerCase())
    discovered = discovered.filter((absPath) => {
      const rel = normalizeFilePath(path.relative(rootPath, absPath)).toLowerCase()
      const full = normalizeFilePath(absPath).toLowerCase()
      return normalizedFilters.some(filter => rel.includes(filter) || full.includes(filter))
    })
  }

  return discovered
}

/**
 * Writes the per-run worker setup config JSON to a private temp directory.
 *
 * @param {object} payload
 * @returns {{ tempDir: string, configPath: string } | null}
 */
function writeWorkerConfigFile (payload) {
  try {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-rstest-'))
    const configPath = path.join(tempDir, 'config.json')
    fs.writeFileSync(configPath, JSON.stringify(payload), { mode: 0o600 })
    return { tempDir, configPath }
  } catch (err) {
    log.debug('Could not write Rstest setup config file: %s', err)
    return null
  }
}

/**
 * Removes the temporary directory holding the worker setup config file.
 *
 * @param {string|undefined} tempDir
 */
function cleanupTempDir (tempDir) {
  if (!tempDir) return
  try {
    fs.rmSync(tempDir, { recursive: true, force: true })
  } catch {}
}

/**
 * Creates an Rsbuild plugin that records compiled JS assets and their source maps
 * so V8 coverage collected in workers can be mapped back to repository source files.
 *
 * @param {ReturnType<typeof createSourceMapCoverageResolver>} coverageResolver
 */
function createSourceMapCapturePlugin (coverageResolver) {
  return {
    name: RSTEST_SOURCEMAP_PLUGIN_NAME,
    setup (api) {
      api.onAfterEnvironmentCompile(({ stats }) => {
        try {
          const compilation = stats?.compilation
          const outputPath = compilation?.outputOptions?.path
          const assets = compilation?.assets
          if (!outputPath || !assets) return

          const assetNames = Object.keys(assets)
          for (const assetName of assetNames) {
            if (!assetName.endsWith('.js') && !assetName.endsWith('.mjs') && !assetName.endsWith('.cjs')) {
              continue
            }
            const jsAsset = assets[assetName]
            if (!jsAsset || typeof jsAsset.source !== 'function') continue
            const rawCode = jsAsset.source()
            const code = typeof rawCode === 'string' ? rawCode : rawCode.toString('utf8')

            let rawMap = null
            const mapAsset = assets[`${assetName}.map`]
            if (mapAsset && typeof mapAsset.source === 'function') {
              const mapContent = mapAsset.source()
              rawMap = typeof mapContent === 'string' ? mapContent : mapContent.toString('utf8')
            }

            const distPath = path.join(outputPath, assetName)
            coverageResolver.registerAsset(distPath, code, rawMap)
          }

          // Map each compiled test entrypoint to its emitted JS assets (for fallback when
          // @rstest/coverage-v8 owns the V8 inspector session).
          const entryOptions = compilation?.options?.entry
          const entrypoints = compilation?.entrypoints
          if (entryOptions && entrypoints && typeof entrypoints.entries === 'function') {
            for (const [entryName, entrypoint] of entrypoints.entries()) {
              const entryDesc = entryOptions[entryName]
              const imports = Array.isArray(entryDesc?.import)
                ? entryDesc.import
                : typeof entryDesc === 'string'
                  ? [entryDesc]
                  : []
              const testFilePath = imports[0]
              if (typeof testFilePath !== 'string') continue
              const files = typeof entrypoint.getFiles === 'function' ? entrypoint.getFiles() : []
              const distPaths = files
                .filter(f => f.endsWith('.js') || f.endsWith('.mjs') || f.endsWith('.cjs'))
                .map(f => path.join(outputPath, f))
              coverageResolver.registerEntryAssets(testFilePath, distPaths)
            }
          }
        } catch (err) {
          log.debug('Failed to capture Rstest source maps for TIA coverage: %s', err)
        }
      })
    },
  }
}

/**
 * Extracts browser metadata from a project context when Rstest browser mode is enabled.
 *
 * @param {object|undefined} project
 */
function getBrowserContextForProject (project) {
  const browserCfg = project?.normalizedConfig?.browser
  if (!browserCfg?.enabled) {
    return { isBrowserMode: false }
  }
  const driver = typeof browserCfg.provider === 'string'
    ? browserCfg.provider
    : browserCfg.provider?.name || 'playwright'
  const firstInstance = Array.isArray(browserCfg.instances) ? browserCfg.instances[0] : undefined
  const browserName = typeof firstInstance?.browser === 'string'
    ? firstInstance.browser
    : undefined

  return {
    isBrowserMode: true,
    browserDriver: driver,
    browserName,
    browserProjectName: project?.name,
  }
}

/**
 * Computes the `test.final_status` for an attempt in a multi-attempt sequence.
 *
 * @param {Array<{ status: string }>} attempts
 * @param {{
 *   mode?: string,
 *   runnerFailed?: boolean,
 *   isQuarantined?: boolean,
 *   isDisabled?: boolean,
 *   isAttemptToFix?: boolean,
 *   mustFail?: boolean,
 * }} props
 */
function computeFinalStatus (attempts, props) {
  if (props.isDisabled && !props.isAttemptToFix && !props.mustFail) {
    return 'skip'
  }
  if (!attempts.length) return 'pass'

  const lastStatus = attempts.at(-1).status
  const anyPassed = attempts.some(a => a.status === 'pass')
  const allPassed = attempts.every(a => a.status === 'pass')

  if (props.isAttemptToFix) {
    return allPassed ? 'pass' : 'fail'
  }
  if (props.mode === 'efd' || props.mode === 'atr') {
    if (anyPassed) return 'pass'
  } else if (lastStatus === 'pass' && !props.runnerFailed) {
    return 'pass'
  }
  if (props.isQuarantined && !props.mustFail && (lastStatus === 'fail' || props.runnerFailed)) {
    return 'skip'
  }
  return props.runnerFailed ? 'fail' : lastStatus
}

/**
 * Normalizes a `knownTests` response for the `rstest` module into `{ [suite]: string[] }`.
 *
 * @param {Record<string, Record<string, string[]>> | undefined} knownTestsByModule
 */
function extractKnownTestsForRstest (knownTestsByModule) {
  if (!knownTestsByModule || typeof knownTestsByModule !== 'object') return {}
  return knownTestsByModule.rstest || {}
}

/**
 * Normalizes a `testManagementTests` response for the `rstest` module into
 * `{ [suite]: { [testName]: { isQuarantined, isDisabled, isAttemptToFix } } }`.
 *
 * @param {Record<string, Record<string, Record<string, object>>> | undefined} tmTestsByModule
 */
function extractTestManagementForRstest (tmTestsByModule) {
  if (!tmTestsByModule || typeof tmTestsByModule !== 'object') return {}
  const moduleEntry = tmTestsByModule.rstest
  if (!moduleEntry || typeof moduleEntry !== 'object') return {}
  const suites = moduleEntry.suites && typeof moduleEntry.suites === 'object'
    ? moduleEntry.suites
    : moduleEntry

  const normalized = {}
  for (const [suite, suiteObj] of Object.entries(suites)) {
    if (!suiteObj || typeof suiteObj !== 'object') continue
    const tests = suiteObj.tests && typeof suiteObj.tests === 'object'
      ? suiteObj.tests
      : suiteObj
    const suiteEntry = {}
    for (const [testName, props] of Object.entries(tests)) {
      if (!props || typeof props !== 'object') continue
      suiteEntry[testName] = {
        isQuarantined: Boolean(props.properties?.quarantined),
        isDisabled: Boolean(props.properties?.disabled),
        isAttemptToFix: Boolean(props.properties?.attempt_to_fix),
      }
    }
    normalized[suite] = suiteEntry
  }
  return normalized
}

/**
 * Builds a lookup map of `{ [relativeSuitePath]: true }` from modified files returned by git diff.
 *
 * @param {Record<string, unknown> | string[] | undefined} modifiedFiles
 * @param {string} repositoryRoot
 */
function normalizeModifiedFilesMap (modifiedFiles, repositoryRoot) {
  const result = {}
  if (!modifiedFiles) return result
  if (Array.isArray(modifiedFiles)) {
    for (const file of modifiedFiles) {
      if (typeof file === 'string' && file) {
        const resolved = path.isAbsolute(file) ? file : path.resolve(repositoryRoot, file)
        result[getTestSuitePath(resolved, repositoryRoot)] = true
      }
    }
    return result
  }
  if (typeof modifiedFiles === 'object') {
    for (const file of Object.keys(modifiedFiles)) {
      const resolved = path.isAbsolute(file) ? file : path.resolve(repositoryRoot, file)
      result[getTestSuitePath(resolved, repositoryRoot)] = true
    }
  }
  return result
}

/**
 * Emits all `rstest.test` spans for a single `TestResult` within an active suite store.
 *
 * @param {object} result - Rstest `TestResult`
 * @param {object} testSuiteStore
 * @param {object} runState
 * @param {object} browserCtx
 */
function emitTestResultSpans (result, testSuiteStore, runState, browserCtx) {
  const {
    repositoryRoot,
    knownTests,
    modifiedFiles,
    testManagementTests,
    isKnownTestsEnabled,
    isImpactedTestsEnabled,
    isTestManagementTestsEnabled,
    requestErrorTags,
  } = runState

  const testSuiteAbsolutePath = result.testPath
  const suitePath = getTestSuitePath(testSuiteAbsolutePath, repositoryRoot)
  const testName = getRstestTestName(result.name, result.parentNames)
  const taskMeta = result.meta || {}
  const testStartLine = result.location?.line || taskMeta.__ddTestOptStartLine || 1
  const optMeta = taskMeta.__ddTestOptMeta || {}
  const recordedAttempts = Array.isArray(taskMeta.__ddTestOptAttempts)
    ? taskMeta.__ddTestOptAttempts
    : null

  const tmProps = isTestManagementTestsEnabled
    ? (testManagementTests[suitePath]?.[testName] || {})
    : {}
  const isAttemptToFix = Boolean(optMeta.isAttemptToFix ?? tmProps.isAttemptToFix)
  const isQuarantined = Boolean(optMeta.isQuarantined ?? tmProps.isQuarantined)
  const isDisabled = Boolean(taskMeta.__ddTestOptDisabled || optMeta.isDisabled || tmProps.isDisabled)
  const annotations = optMeta.annotations
  const mustFail = Boolean(annotations?.mustFail)

  const isKnown = Array.isArray(knownTests[suitePath]) && knownTests[suitePath].includes(testName)
  const isNew = Boolean(optMeta.isNew ?? (isKnownTestsEnabled && !isKnown))
  const hasDynamicName = Boolean(optMeta.hasDynamicName ?? (isNew && DYNAMIC_NAME_RE.test(testName)))
  const isModified = Boolean(optMeta.isModified ?? (isImpactedTestsEnabled && modifiedFiles[suitePath]))

  // Track counters for EFD faulty threshold & session status.
  runState.totalTestCount++
  if (isNew) runState.newTestCount++

  if (isAttemptToFix || isQuarantined || isDisabled) {
    recordTestManagementExecution(suitePath, testName, {
      isAttemptToFix,
      isQuarantined,
      isDisabled,
    })
  }

  // Disabled test skipped by Test Management (only when worker actually disabled it or runner skipped it).
  const workerDisabled = Boolean(taskMeta.__ddTestOptDisabled || optMeta.isDisabled)
  if (isDisabled && !isAttemptToFix && !mustFail && (workerDisabled || result.status === 'skip')) {
    const now = Date.now()
    const startCtx = {
      testName,
      testSuiteAbsolutePath,
      isRetry: false,
      isNew,
      hasDynamicName,
      isAttemptToFix: false,
      isQuarantined,
      isDisabled: true,
      annotations,
      isModified,
      requestErrorTags,
      testStartLine,
      startTime: now,
      ...browserCtx,
      currentStore: testSuiteStore,
    }
    testStartCh.runStores(startCtx, () => {
      const span = startCtx.currentStore?.span
      testSkipCh.publish({
        span,
        skipReason: 'Flaky test is disabled by Datadog',
        finalStatus: 'skip',
        finishTime: now,
      })
    })
    return { status: 'skip', failedNonQuarantined: false }
  }

  // Multi-attempt path when setup file recorded individual attempts.
  if (recordedAttempts && recordedAttempts.length > 0) {
    // Reconcile with runner-level result so failures outside the wrapped test callback
    // (such as afterEach hook throws or runner assertion count failures) are never lost.
    const runnerFailed = result.status === 'fail' || (Array.isArray(result.errors) && result.errors.length > 0)
    const lastRecorded = recordedAttempts.at(-1)
    let reconciledAttempts = recordedAttempts
    let runnerReconciledFailure = false
    if (runnerFailed && lastRecorded && lastRecorded.status !== 'fail') {
      runnerReconciledFailure = true
      reconciledAttempts = [
        ...recordedAttempts.slice(0, -1),
        {
          ...lastRecorded,
          status: 'fail',
          error: result.errors?.[0] || lastRecorded.error || new Error('Test failed'),
        },
      ]
    }

    const finalStatus = computeFinalStatus(reconciledAttempts, {
      mode: optMeta.mode || 'normal',
      runnerFailed,
      isQuarantined,
      isDisabled: workerDisabled,
      isAttemptToFix,
      mustFail,
    })
    const allFailed = reconciledAttempts.every(a => a.status === 'fail')
    const hasRetries = reconciledAttempts.length > 1
    let atfPassed
    if (isAttemptToFix) {
      const rawAtfPassed = runnerReconciledFailure
        ? reconciledAttempts.every(a => a.status === 'pass')
        : (taskMeta.__ddTestOptAtfPassed ?? reconciledAttempts.every(a => a.status === 'pass'))
      atfPassed = Boolean(rawAtfPassed)
    }

    if (isAttemptToFix) {
      recordAttemptToFixExecution(suitePath, testName, atfPassed)
      logAttemptToFixTestExecution({
        testName,
        testSuite: suitePath,
        passed: atfPassed,
        retries: reconciledAttempts.length - 1,
      })
    }

    for (let i = 0; i < reconciledAttempts.length; i++) {
      const attempt = reconciledAttempts[i]
      const isLast = i === reconciledAttempts.length - 1
      const isRetry = i > 0
      const startCtx = {
        testName,
        testSuiteAbsolutePath,
        isRetry,
        isNew,
        hasDynamicName,
        isAttemptToFix,
        isQuarantined,
        isDisabled: false,
        annotations,
        isRetryReasonAttemptToFix: attempt.retryReason === 'attempt_to_fix',
        isRetryReasonEfd: attempt.retryReason === 'early_flake_detection',
        isRetryReasonAtr: attempt.retryReason === 'auto_test_retry',
        isModified,
        requestErrorTags,
        testStartLine,
        startTime: attempt.startTime,
        ...browserCtx,
        currentStore: testSuiteStore,
      }

      testStartCh.runStores(startCtx, () => {
        const span = startCtx.currentStore?.span
        const attemptFinalStatus = isLast ? finalStatus : undefined
        if (attempt.status === 'pass') {
          testPassCh.publish({
            span,
            efdAbortReason: isLast ? optMeta.efdAbortReason : undefined,
            attemptToFixPassed: isLast ? atfPassed : undefined,
            finalStatus: attemptFinalStatus,
            finishTime: attempt.finishTime,
          })
        } else if (attempt.status === 'skip') {
          testSkipCh.publish({
            span,
            finalStatus: attemptFinalStatus,
            finishTime: attempt.finishTime,
          })
        } else {
          testErrorCh.publish({
            span,
            error: normalizeRstestError(attempt.error || result.errors?.[0]),
            efdAbortReason: isLast ? optMeta.efdAbortReason : undefined,
            hasFailedAllRetries: isLast && hasRetries && allFailed ? true : undefined,
            attemptToFixPassed: isLast ? atfPassed : undefined,
            finalStatus: attemptFinalStatus,
            finishTime: attempt.finishTime,
          })
        }
      })
    }

    const failedNonQuarantined = finalStatus === 'fail'
    return { status: finalStatus, failedNonQuarantined }
  }

  // Fallback path (test.skip, test.todo, test.each/for, beforeEach failure, or browser test).
  const mappedStatus = taskMeta.__ddTestOptQuarantinedFailed && isQuarantined && !isAttemptToFix && !mustFail
    ? 'fail'
    : mapRstestStatus(result.status)
  const finishTime = Date.now()
  const duration = typeof result.duration === 'number' && result.duration >= 0 ? result.duration : 0
  const startTime = Math.max(0, finishTime - duration)
  const finalStatus = mappedStatus === 'fail' && isQuarantined && !isAttemptToFix && !mustFail
    ? 'skip'
    : mappedStatus

  const startCtx = {
    testName,
    testSuiteAbsolutePath,
    isRetry: (result.retryCount || 0) > 0,
    isNew,
    hasDynamicName,
    isAttemptToFix,
    isQuarantined,
    isDisabled: false,
    annotations,
    isModified,
    requestErrorTags,
    testStartLine,
    startTime,
    ...browserCtx,
    currentStore: testSuiteStore,
  }

  testStartCh.runStores(startCtx, () => {
    const span = startCtx.currentStore?.span
    if (mappedStatus === 'pass') {
      testPassCh.publish({
        span,
        finalStatus,
        finishTime,
      })
    } else if (mappedStatus === 'skip') {
      testSkipCh.publish({
        span,
        finalStatus,
        finishTime,
      })
    } else {
      testErrorCh.publish({
        span,
        error: normalizeRstestError(result.errors?.[0]),
        finalStatus,
        finishTime,
      })
    }
  })

  return { status: finalStatus, failedNonQuarantined: finalStatus === 'fail' }
}

function getFileKey (projectName, testPath) {
  return `${projectName || ''}\0${testPath}`
}

/**
 * Creates the main-process Datadog reporter attached to an Rstest run.
 *
 * @param {object} context
 * @param {object} runState
 */
function createDatadogRstestReporter (context, runState) {
  const fileStartTimes = new Map()
  const projectsByName = new Map()
  if (Array.isArray(context.projects)) {
    for (const project of context.projects) {
      if (project?.name) {
        projectsByName.set(project.name, project)
      }
    }
  }

  return {
    onTestFileStart (test) {
      if (test?.testPath) {
        fileStartTimes.set(getFileKey(test.project, test.testPath), Date.now())
      }
    },

    onTestFileResult (fileResult) {
      if (!fileResult?.testPath) return
      const testSuiteAbsolutePath = fileResult.testPath
      const fileKey = getFileKey(fileResult.project, testSuiteAbsolutePath)
      if (runState.reportedFiles.has(fileKey)) return
      runState.reportedFiles.add(fileKey)
      runState.reportedSuitePaths.add(testSuiteAbsolutePath)

      const project = projectsByName.get(fileResult.project) || context.projects?.[0]
      const browserCtx = getBrowserContextForProject(project)
      const fileStartTime = fileStartTimes.get(fileKey)
      const fileDuration = typeof fileResult.duration === 'number' && fileResult.duration >= 0
        ? fileResult.duration
        : 0
      const now = Date.now()
      const suiteFinishTime = now
      const suiteStartTime = fileStartTime ?? Math.max(0, suiteFinishTime - fileDuration)

      const isUnskippable = runState.unskippableSuites.has(testSuiteAbsolutePath)
      const isForcedToRun = runState.forcedToRunSuites.has(testSuiteAbsolutePath)

      const suiteStartCtx = {
        codeOwnersEntries: runState.codeOwnersEntries,
        repositoryRoot: runState.repositoryRoot,
        requestErrorTags: runState.requestErrorTags,
        testSuiteAbsolutePath,
        frameworkVersion: runState.frameworkVersion,
        testCommand: runState.testCommand,
        testSessionId: runState.testSessionId,
        testModuleId: runState.testModuleId,
        disableTestImpactAnalysis: runState.disableTestImpactAnalysis,
        isCodeCoverageEnabled: runState.isCodeCoverageEnabled,
        coverageLibrary: 'v8',
        itrCorrelationId: runState.itrCorrelationId,
        isUnskippable,
        isForcedToRun,
        startTime: suiteStartTime,
        ...browserCtx,
      }

      testSuiteStartCh.runStores(suiteStartCtx, () => {
        const testSuiteStore = suiteStartCtx.currentStore
        const testSuiteSpan = testSuiteStore?.testSuiteSpan
        const results = Array.isArray(fileResult.results) ? fileResult.results : []

        let hasFailedTest = false
        let hasPassedTest = false
        let hasSkippedTest = false

        for (const testResult of results) {
          const outcome = emitTestResultSpans(testResult, testSuiteStore, runState, browserCtx)
          if (outcome.failedNonQuarantined) {
            hasFailedTest = true
          } else if (outcome.status === 'pass') {
            hasPassedTest = true
          } else if (outcome.status === 'skip') {
            hasSkippedTest = true
          }
        }

        const fileErrors = Array.isArray(fileResult.errors) ? fileResult.errors : []
        if (fileErrors.length > 0) {
          hasFailedTest = true
          testSuiteErrorCh.runStores({
            error: normalizeRstestError(fileErrors[0]),
            currentStore: testSuiteStore,
          }, () => {})
        }

        let suiteStatus = 'pass'
        if (hasFailedTest || (fileResult.status === 'fail' && results.length === 0)) {
          suiteStatus = 'fail'
          runState.hasAnyFailedSuite = true
        } else if (!hasPassedTest && (hasSkippedTest || fileResult.status === 'skip' || fileResult.status === 'todo')) {
          suiteStatus = 'skip'
        } else {
          runState.hasAnyPassedSuite = true
        }

        let coverageFiles
        if (runState.isCodeCoverageEnabled && !browserCtx.isBrowserMode) {
          const rawV8 = fileResult.meta?.__ddTestOptV8Coverage
          const mergedFiles = new Set(runState.coverageResolver.getStaticEntryFiles(testSuiteAbsolutePath))
          if (Array.isArray(rawV8)) {
            for (const file of runState.coverageResolver.resolveCoverageEntries(rawV8)) {
              mergedFiles.add(file)
            }
          }
          coverageFiles = [...mergedFiles]
        }

        testSuiteFinishCh.publish({
          testSuiteSpan,
          status: suiteStatus,
          coverageFiles,
          coverageLibrary: 'v8',
          testSuiteAbsolutePath,
          finishTime: suiteFinishTime,
          deferFlush: true,
        })
      })
    },
  }
}

/**
 * Matches Rstest's deterministic SHA-1 sharding algorithm (`utils/shard.ts`).
 *
 * @template {{ testPath: string }} T
 * @param {T[]} files
 * @param {{ count: number, index: number }} shard
 * @param {string} rootPath
 * @returns {T[]}
 */
function getShardedEntries (files, shard, rootPath) {
  const { count, index } = shard
  if (!count || count <= 1) return files
  const size = Math.floor(files.length / count)
  const remainder = files.length % count
  const start = (index - 1) * size + Math.min(index - 1, remainder)
  const end = start + size + (index <= remainder ? 1 : 0)

  return files
    .map(file => ({
      file,
      hash: createHash('sha1')
        .update(normalizeFilePath(path.relative(rootPath, file.testPath)))
        .digest('hex'),
    }))
    .sort((a, b) => a.hash.localeCompare(b.hash))
    .slice(start, end)
    .map(({ file }) => file)
}

/**
 * Checks whether the run uses Rstest's blob reporter (which relies on shard metadata).
 *
 * @param {object} context
 */
function hasBlobReporter (context) {
  const reporters = context.normalizedConfig?.reporters
  if (!Array.isArray(reporters)) return false
  return reporters.some(r => r === 'blob' || (Array.isArray(r) && r[0] === 'blob'))
}

/**
 * Appends a file path (both project-relative and absolute) to a project's exclude patterns.
 *
 * @param {object} project
 * @param {string} rootPath
 * @param {string} absPath
 */
function excludeFileFromProject (project, rootPath, absPath) {
  const excludePatterns = project.normalizedConfig?.exclude?.patterns
  if (!Array.isArray(excludePatterns)) return
  const relFromProject = normalizeFilePath(path.relative(project.rootPath || rootPath, absPath))
  excludePatterns.push(relFromProject, normalizeFilePath(absPath))
}

/**
 * Applies TIA suite skipping across Node projects before Rstest compiles or spawns workers.
 * When `--shard` is configured, computes Rstest's exact shard assignment on the full unskipped
 * file list first and only applies TIA exclusions within the assigned shard so impacted files
 * can never shift between shards.
 *
 * @param {object} context
 * @param {object} runState
 */
function applyTiaSuiteSkipping (context, runState) {
  const { repositoryRoot, skippableSuitesSet } = runState
  if (!skippableSuitesSet || skippableSuitesSet.size === 0) return

  const projects = Array.isArray(context.projects) ? context.projects : []
  const shard = context.normalizedConfig?.shard
  const isMultiShard = Boolean(shard && shard.count > 1)
  if (isMultiShard && hasBlobReporter(context)) {
    return
  }

  /** @type {Array<{ project: object, testPath: string }>} */
  const allEntries = []
  for (const project of projects) {
    if (!project) continue
    const projectFiles = discoverProjectTestFiles(project, context.rootPath, context.fileFilters)
    for (const absPath of projectFiles) {
      allEntries.push({ project, testPath: absPath })
    }
  }

  let targetEntries = allEntries
  if (isMultiShard) {
    const sharded = getShardedEntries(allEntries, shard, context.rootPath)
    const shardedSet = new Set(sharded)
    for (const entry of allEntries) {
      if (!shardedSet.has(entry)) {
        excludeFileFromProject(entry.project, context.rootPath, entry.testPath)
      }
    }
    runState.originalShard = shard
    runState.hadShard = true
    context.normalizedConfig.shard = undefined
    targetEntries = sharded
  }

  const skippedSuites = []
  let totalCandidateNodeFiles = 0

  for (const { project, testPath: absPath } of targetEntries) {
    if (project?.normalizedConfig?.browser?.enabled) continue
    totalCandidateNodeFiles++

    const suitePath = getTestSuitePath(absPath, repositoryRoot)
    const isUnskippable = isMarkedAsUnskippable({ path: absPath })
    if (isUnskippable) {
      runState.unskippableSuites.add(absPath)
    }

    if (skippableSuitesSet.has(suitePath)) {
      if (isUnskippable) {
        runState.forcedToRunSuites.add(absPath)
      } else {
        skippedSuites.push(suitePath)
        excludeFileFromProject(project, context.rootPath, absPath)
      }
    }
  }

  if (skippedSuites.length > 0) {
    runState.numSkippedSuites = skippedSuites.length
    runState.isSuitesSkipped = true
    itrSkippedSuitesCh.publish({
      skippedSuites,
      itrCorrelationId: runState.itrCorrelationId,
      frameworkVersion: runState.frameworkVersion,
      testCommand: runState.testCommand,
    })

    if (totalCandidateNodeFiles > 0 && skippedSuites.length >= totalCandidateNodeFiles) {
      runState.allSuitesSkippedByTia = true
      if (context.normalizedConfig) {
        context.normalizedConfig.passWithNoTests = true
      }
      for (const project of projects) {
        if (project?.normalizedConfig) {
          project.normalizedConfig.passWithNoTests = true
        }
      }
      // eslint-disable-next-line no-console
      console.log(TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE)
    }
  }
}

/**
 * Resolves the expected empty-session reason when no tests ran in the session.
 *
 * @param {object} context
 * @param {object} runState
 * @param {boolean} hasErrors
 * @returns {string|undefined}
 */
function resolveEmptySessionReason (context, runState, hasErrors) {
  if (hasErrors || runState.hasAnyPassedSuite || runState.hasAnyFailedSuite) {
    return
  }
  if (runState.totalTestCount > 0 || runState.numSkippedSuites > 0) {
    return 'all_tests_skipped'
  }
  if (runState.hadShard || context.normalizedConfig?.shard) {
    return 'zero_test_shard'
  }
  if (runState.reportedFiles.size === 0) {
    return 'zero_tests'
  }
}

/**
 * Resolves the coverage report output directory configured on the Rstest context.
 *
 * @param {object} context
 */
function getCoverageReportRootDir (context) {
  const reportsDirectory = context.normalizedConfig?.coverage?.reportsDirectory
  if (typeof reportsDirectory === 'string' && reportsDirectory) {
    return path.isAbsolute(reportsDirectory)
      ? reportsDirectory
      : path.resolve(context.rootPath || process.cwd(), reportsDirectory)
  }
  return path.resolve(context.rootPath || process.cwd(), 'coverage')
}

/**
 * Wraps `@rstest/core`'s `runTests(context)` to instrument the full Rstest lifecycle.
 *
 * @param {object} exports
 */
function instrumentRunTests (exports) {
  if (!exports || typeof exports.runTests !== 'function') return exports

  const originalRunTests = exports.runTests

  exports.runTests = async function wrappedRunTests (context) {
    if (!context || context.command === 'list' || !sessionStartCh.hasSubscribers) {
      return originalRunTests.apply(this, arguments)
    }

    const frameworkVersion = context.version || '1.0.0'
    const testCommand = getRstestCommand()
    const isWatchMode = context.command === 'watch'
    const projects = Array.isArray(context.projects) ? context.projects : []
    const isBrowserOnlyRun = projects.length > 0 && projects.every(p => p?.normalizedConfig?.browser?.enabled)
    const disableTestImpactAnalysis = isWatchMode || isBrowserOnlyRun

    sessionStartCh.publish({
      command: testCommand,
      frameworkVersion,
    })

    const [libConfigRes, sessionConfigRes] = await Promise.all([
      publishAsync(libraryConfigCh, {
        frameworkVersion,
        disableTestImpactAnalysis,
      }),
      publishAsync(sessionConfigCh),
    ])

    const libraryConfig = libConfigRes?.libraryConfig || {}
    const repositoryRoot = libConfigRes?.repositoryRoot ||
      sessionConfigRes?.repositoryRoot ||
      context.rootPath ||
      process.cwd()
    const codeOwnersEntries = libConfigRes?.codeOwnersEntries || sessionConfigRes?.codeOwnersEntries
    const requestErrorTags = { ...libConfigRes?.requestErrorTags }

    const isCodeCoverageEnabled = Boolean(
      libraryConfig.isItrEnabled && libraryConfig.isCodeCoverageEnabled
    ) && !disableTestImpactAnalysis
    const isSuitesSkippingEnabled = Boolean(
      libraryConfig.isItrEnabled && libraryConfig.isSuitesSkippingEnabled
    ) && !disableTestImpactAnalysis
    const isImpactedTestsEnabled = Boolean(libraryConfig.isImpactedTestsEnabled)
    const isTestManagementTestsEnabled = Boolean(libraryConfig.isTestManagementEnabled)
    const isFlakyTestRetriesEnabled = Boolean(libraryConfig.isFlakyTestRetriesEnabled)

    const [skippableRes, knownRes, modifiedRes, tmRes] = await Promise.all([
      isSuitesSkippingEnabled ? publishAsync(skippableSuitesCh) : Promise.resolve(),
      (libraryConfig.isEarlyFlakeDetectionEnabled || libraryConfig.isKnownTestsEnabled || isImpactedTestsEnabled)
        ? publishAsync(knownTestsCh)
        : Promise.resolve(),
      isImpactedTestsEnabled ? publishAsync(modifiedFilesCh) : Promise.resolve(),
      isTestManagementTestsEnabled ? publishAsync(testManagementTestsCh) : Promise.resolve(),
    ])

    const hasKnownTestsData = Boolean(knownRes?.knownTests) && !knownRes?.err
    const isKnownTestsEnabled = hasKnownTestsData && Boolean(libraryConfig.isKnownTestsEnabled)
    const isEarlyFlakeDetectionEnabled = hasKnownTestsData && Boolean(libraryConfig.isEarlyFlakeDetectionEnabled)
    const knownTests = extractKnownTestsForRstest(knownRes?.knownTests)
    const modifiedFiles = normalizeModifiedFilesMap(modifiedRes?.modifiedFiles, repositoryRoot)
    const testManagementTests = extractTestManagementForRstest(tmRes?.testManagementTests)
    const skippableSuitesSet = new Set(
      Array.isArray(skippableRes?.skippableSuites) ? skippableRes.skippableSuites : []
    )
    const itrCorrelationId = skippableRes?.itrCorrelationId

    const excludedCoveragePaths = new Set([normalizeFilePath(RSTEST_SETUP_FILE)])
    const coverageResolver = createSourceMapCoverageResolver(repositoryRoot, excludedCoveragePaths)

    const runState = {
      frameworkVersion,
      testCommand,
      repositoryRoot,
      codeOwnersEntries,
      testSessionId: sessionConfigRes?.testSessionId,
      testModuleId: sessionConfigRes?.testModuleId,
      requestErrorTags,
      disableTestImpactAnalysis,
      isCodeCoverageEnabled,
      isSuitesSkippingEnabled,
      isSuitesSkipped: false,
      numSkippedSuites: 0,
      allSuitesSkippedByTia: false,
      itrCorrelationId,
      skippableSuitesSet,
      unskippableSuites: new Set(),
      forcedToRunSuites: new Set(),
      knownTests,
      modifiedFiles,
      testManagementTests,
      isKnownTestsEnabled,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty: false,
      isImpactedTestsEnabled,
      isTestManagementTestsEnabled,
      isFlakyTestRetriesEnabled,
      coverageResolver,
      reportedFiles: new Set(),
      reportedSuitePaths: new Set(),
      hasAnyFailedSuite: false,
      hasAnyPassedSuite: false,
      totalTestCount: 0,
      newTestCount: 0,
      coverageLinesPct: undefined,
    }

    activeRunStateByContext.set(context, runState)

    // Apply TIA suite skipping before compiling or executing tests.
    if (isSuitesSkippingEnabled) {
      applyTiaSuiteSkipping(context, runState)
    }

    // Evaluate the EFD faulty-session threshold up front so workers do not schedule
    // EFD repetitions when new suites already exceed the threshold.
    if (isEarlyFlakeDetectionEnabled) {
      const discoveredSuitePaths = new Set()
      for (const project of projects) {
        if (!project) continue
        for (const absPath of discoverProjectTestFiles(project, context.rootPath, context.fileFilters)) {
          discoveredSuitePaths.add(getTestSuitePath(absPath, repositoryRoot))
        }
      }
      if (discoveredSuitePaths.size > 0) {
        runState.isEarlyFlakeDetectionFaulty = getIsFaultyEarlyFlakeDetection(
          [...discoveredSuitePaths],
          knownTests,
          libraryConfig.earlyFlakeDetectionFaultyThreshold
        )
      }
    }

    const userCoverageConfig = context.normalizedConfig?.coverage
    const isUserV8CoverageEnabled = Boolean(
      userCoverageConfig?.enabled && (userCoverageConfig.provider === 'v8' || !userCoverageConfig.provider)
    )

    // Write setup config file for worker processes.
    const defaultRetry = typeof context.normalizedConfig?.retry === 'number' ? context.normalizedConfig.retry : 0
    const defaultRepeats = typeof context.normalizedConfig?.repeats === 'number' ? context.normalizedConfig.repeats : 0
    const projectDefaults = projects
      .filter(Boolean)
      .map(project => ({
        name: project.name || '',
        rootPath: normalizeFilePath(project.rootPath || project.normalizedConfig?.root || context.rootPath || ''),
        retry: typeof project.normalizedConfig?.retry === 'number' ? project.normalizedConfig.retry : defaultRetry,
        repeats: typeof project.normalizedConfig?.repeats === 'number'
          ? project.normalizedConfig.repeats
          : defaultRepeats,
      }))
    const workerConfigPayload = {
      repositoryRoot,
      isCodeCoverageEnabled,
      isUserV8CoverageEnabled,
      isKnownTestsEnabled,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty: runState.isEarlyFlakeDetectionFaulty,
      earlyFlakeDetectionRetryPolicy: libraryConfig.earlyFlakeDetectionRetryPolicy || EMPTY_EFD_RETRY_POLICY,
      isFlakyTestRetriesEnabled,
      flakyTestRetriesCount: libraryConfig.flakyTestRetriesCount || 0,
      isDynamicAtrEnabled: Boolean(libraryConfig.isDynamicAtrEnabled),
      dynamicAtrBuckets: libraryConfig.dynamicAtrBuckets || null,
      isImpactedTestsEnabled,
      isTestManagementTestsEnabled,
      attemptToFixRetries: libraryConfig.testManagementAttemptToFixRetries || 0,
      knownTests,
      modifiedFiles,
      testManagementTests,
      projectRetry: defaultRetry,
      projectRepeats: defaultRepeats,
      projectDefaults,
    }

    const tempConfig = writeWorkerConfigFile(workerConfigPayload)
    if (tempConfig) {
      context.workerEnv ||= {}
      context.workerEnv[RSTEST_CONFIG_FILE_ENV] = tempConfig.configPath
      // Also expose via process.env during runTests so forked/threaded workers inherit it immediately.
      getProcessEnv()[RSTEST_CONFIG_FILE_ENV] = tempConfig.configPath
    }

    // Enable task declaration locations so Datadog reports accurate test.source.start lines
    // even when users keep Rstest's default `includeTaskLocation: false`.
    if (context.normalizedConfig) {
      context.normalizedConfig.includeTaskLocation = true
    }

    // Inject our setup file (Node projects only) and (when TIA coverage is enabled) sourcemap plugin.
    const sourceMapPlugin = isCodeCoverageEnabled
      ? createSourceMapCapturePlugin(coverageResolver)
      : null

    const injectSetupFile = (cfg) => {
      if (!cfg || cfg.browser?.enabled) return
      const setupFiles = Array.isArray(cfg.setupFiles) ? cfg.setupFiles : []
      if (!setupFiles.includes(RSTEST_SETUP_FILE)) {
        cfg.setupFiles = [RSTEST_SETUP_FILE, ...setupFiles]
      }
    }

    injectSetupFile(context.normalizedConfig)
    for (const project of projects) {
      if (project?.normalizedConfig) {
        project.normalizedConfig.includeTaskLocation = true
      }
      if (project?.runtimeConfig) {
        project.runtimeConfig.includeTaskLocation = true
      }
      injectSetupFile(project?.normalizedConfig)
      if (sourceMapPlugin && !project?.normalizedConfig?.browser?.enabled && project?.normalizedConfig) {
        if (!Array.isArray(project.normalizedConfig.plugins)) {
          project.normalizedConfig.plugins = []
        }
        const alreadyAdded = project.normalizedConfig.plugins.some(
          p => p && p.name === RSTEST_SOURCEMAP_PLUGIN_NAME
        )
        if (!alreadyAdded) {
          project.normalizedConfig.plugins.push(sourceMapPlugin)
        }
      }
    }

    // Register main-process Datadog reporter.
    const reporter = createDatadogRstestReporter(context, runState)
    if (!Array.isArray(context.reporters)) {
      context.reporters = []
    }
    context.reporters.push(reporter)

    let runError
    enterWorkerEnvIsolation()
    try {
      return await originalRunTests.apply(this, arguments)
    } catch (err) {
      runError = err
      throw err
    } finally {
      if (runState.originalShard && context.normalizedConfig) {
        context.normalizedConfig.shard = runState.originalShard
      }
      exitWorkerEnvIsolation()
      if (tempConfig) {
        delete getProcessEnv()[RSTEST_CONFIG_FILE_ENV]
        cleanupTempDir(tempConfig.tempDir)
      }

      if (
        isEarlyFlakeDetectionEnabled &&
        !runState.isEarlyFlakeDetectionFaulty &&
        runState.reportedSuitePaths.size > 0
      ) {
        const projectSuites = [...runState.reportedSuitePaths].map(
          filePath => getTestSuitePath(filePath, repositoryRoot)
        )
        runState.isEarlyFlakeDetectionFaulty = getIsFaultyEarlyFlakeDetection(
          projectSuites,
          knownTests,
          libraryConfig.earlyFlakeDetectionFaultyThreshold
        )
      }

      // Upload coverage reports if generated and enabled.
      if (libraryConfig.isCoverageReportUploadEnabled && context.normalizedConfig?.coverage?.enabled) {
        await publishAsync(coverageReportCh, {
          rootDir: getCoverageReportRootDir(context),
        })
      }

      const exitCodeValue = typeof context.exitCode?.value === 'number' ? context.exitCode.value : 0
      const hasErrors = Boolean(runError || runState.hasAnyFailedSuite || exitCodeValue !== 0)
      const emptyReason = resolveEmptySessionReason(context, runState, hasErrors)
      let sessionStatus = 'pass'
      if (hasErrors) {
        sessionStatus = 'fail'
      } else if (emptyReason) {
        sessionStatus = 'skip'
      }

      await publishAsync(sessionFinishCh, {
        status: sessionStatus,
        error: runError ? normalizeRstestError(runError) : undefined,
        testCodeCoverageLinesTotal: runState.coverageLinesPct,
        isEarlyFlakeDetectionEnabled,
        isEarlyFlakeDetectionFaulty: runState.isEarlyFlakeDetectionFaulty,
        isTestManagementTestsEnabled,
        isCodeCoverageEnabled,
        isSuitesSkippingEnabled,
        isSuitesSkipped: runState.isSuitesSkipped,
        numSkippedSuites: runState.numSkippedSuites,
        hasUnskippableSuites: runState.unskippableSuites.size > 0,
        hasForcedToRunSuites: runState.forcedToRunSuites.size > 0,
        requestErrorTags: runState.requestErrorTags,
        testSessionEmptyReason: emptyReason,
      })

      activeRunStateByContext.delete(context)
    }
  }

  return exports
}

/**
 * Wraps `@rstest/core`'s `generateCoverage(context, coverageMap, ...)` to capture the
 * session-level line coverage percentage (`test.code_coverage.lines_pct`).
 *
 * @param {object} exports
 */
function instrumentGenerateCoverage (exports) {
  if (!exports || typeof exports.generateCoverage !== 'function') return exports

  const originalGenerateCoverage = exports.generateCoverage

  exports.generateCoverage = async function wrappedGenerateCoverage (context, coverageMap) {
    const result = await originalGenerateCoverage.apply(this, arguments)
    try {
      const runState = context ? activeRunStateByContext.get(context) : undefined
      if (runState && coverageMap && typeof coverageMap.getCoverageSummary === 'function') {
        const summary = coverageMap.getCoverageSummary()
        const linesPct = summary?.lines?.pct
        if (typeof linesPct === 'number' && !Number.isNaN(linesPct)) {
          runState.coverageLinesPct = linesPct
        }
      }
    } catch (err) {
      log.debug('Failed to extract Rstest code coverage lines percentage: %s', err)
    }
    return result
  }

  return exports
}

module.exports = {
  instrumentGenerateCoverage,
  instrumentRunTests,
}
