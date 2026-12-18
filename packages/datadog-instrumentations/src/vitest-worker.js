'use strict'

// Capture real timers at module load time, before any test can install fake timers.
const realClearTimeout = clearTimeout
const realSetTimeout = setTimeout

const fs = require('node:fs')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { fileURLToPath } = require('node:url')
const { deserialize } = require('node:v8')
const { isMainThread, parentPort } = require('node:worker_threads')

const { channel } = require('dc-polyfill')
const shimmer = require('../../datadog-shimmer')
const log = require('../../dd-trace/src/log')
const {
  getEfdRetryCountForDuration,
  EMPTY_EFD_RETRY_POLICY,
} = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const { getDynamicAtrRetryCount } = require('../../dd-trace/src/ci-visibility/dynamic-atr-retries')
const {
  DYNAMIC_NAME_RE,
  getTestSuitePath,
  recordAttemptToFixExecution,
  logAttemptToFixTestExecution,
  VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE,
  VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE,
} = require('../../dd-trace/src/plugins/util/test')
const { getChannelPromise } = require('./helpers/channel')
const { addHook } = require('./helpers/instrument')
const {
  testStartCh,
  testFinishTimeCh,
  testPassCh,
  testErrorCh,
  testDiWaitCh,
  testSkipCh,
  testFnCh,
  testSuiteStartCh,
  testSuiteFinishCh,
  testSuiteErrorCh,
  findExportByName,
  getTestRunnerExport,
  getTypeTasks,
  getTestName,
  getProvidedContext,
  realpath,
  isFlakyTestRetriesEnabledForTask,
  getVitestTestProperties,
} = require('./vitest-util')

const emptyAnnotations = { mustFail: false, noAutoRetry: false }

/** @param {object} task */
function getAnnotations (task) {
  return task.meta?.__ddTestOptAnnotations || emptyAnnotations
}

/** @param {object} task */
function getReportedProperties (task) {
  const properties = taskToTestProperties.get(task) || getVitestTestProperties(
    getProvidedContext(), task.file.filepath, getTestName(task)
  )
  return {
    isAttemptToFix: properties.isAttemptToFix,
    isDisabled: properties.isDisabled,
    isQuarantined: properties.isQuarantined,
    annotations: getAnnotations(task),
  }
}

const EFD_SUITE_ADMISSION_TIMEOUT_MS = 5000
const logSubmissionFlushCh = channel('ci:log-submission:flush')
const wrappedTestRunners = new WeakSet()
const taskToCtx = new WeakMap()
const taskToTestProperties = new WeakMap()
const taskToStatuses = new WeakMap()
const taskToReportedErrorCount = new WeakMap()
const runnersWithLogSubmissionCleanup = new WeakSet()
const attemptToFixTaskToStatuses = new WeakMap()
const fileToHasConcurrentTests = new WeakMap()
const fileToEfdSuiteAdmission = new WeakMap()
const pendingEfdSuiteAdmissionRequests = new Map()
const originalHookFns = new WeakMap()
const newTasks = new WeakSet()
const dynamicNameTasks = new WeakSet()
const disabledTasks = new WeakSet()
const quarantinedTasks = new WeakSet()
const attemptToFixTasks = new WeakSet()
const attemptToFixRetryTasks = new WeakSet()
const modifiedTasks = new WeakSet()
const efdRetryTasks = new WeakSet()
const efdDeterminedRetries = new WeakMap()
const efdSlowAbortedTasks = new WeakSet()
// Each native repetition selects its own budget from its first attempt.
const dynamicAtrStateByTask = new WeakMap()
const efdExecutionStartByTask = new WeakMap()
const efdSkippedRetryResults = new WeakMap()
const attemptToFixExecutions = new Map()
const loggedAttemptToFixTests = new Set()
const switchedStatuses = new WeakMap()
let vitestGetFn = null
let vitestSetFn = null
let vitestGetHooks = null
let preciseCoverageSession
let didInitializeEfdSuiteAdmissionTransport = false
let nextEfdSuiteAdmissionRequestId = 0
let sendEfdSuiteAdmissionMessage
let isPreciseCoverageUnavailable = false
let vitestCoverageSnapshot
const wrappedCoverageWorkerStates = new WeakSet()
const wrappedModuleRunners = new WeakSet()
let activeSuiteImportedModules
const VIRTUAL_MODULE_PREFIXES = ['\0', 'virtual:', '/@vite/', '/@id/', 'data:', 'node:']
const WINDOWS_DRIVE_PREFIX_RE = /^\/[A-Za-z]:[\\/]/

/**
 * Sends a command to a Node.js inspector session.
 *
 * @param {import('node:inspector').Session} session
 * @param {string} method
 * @param {object} [params]
 * @returns {Promise<object>}
 */
function postInspectorCommand (session, method, params) {
  return new Promise((resolve, reject) => {
    session.post(method, params, (error, result) => {
      if (error) {
        reject(error)
      } else {
        resolve(result || {})
      }
    })
  })
}

async function startPreciseCoverage () {
  if (preciseCoverageSession) return true
  if (isPreciseCoverageUnavailable) return false

  let session
  try {
    const inspector = require('node:inspector')
    session = new inspector.Session()
    session.connect()
    await postInspectorCommand(session, 'Profiler.enable')
    await postInspectorCommand(session, 'Profiler.startPreciseCoverage', {
      callCount: false,
      detailed: false,
    })
    preciseCoverageSession = session
    return true
  } catch (error) {
    isPreciseCoverageUnavailable = true
    try {
      session?.disconnect()
    } catch {}
    log.warn('Could not start Vitest TIA code coverage: %s', error?.message)
    return false
  }
}

/** @param {string} value */
function isVirtualOrInternalModule (value) {
  for (const prefix of VIRTUAL_MODULE_PREFIXES) {
    if (value.startsWith(prefix)) return true
  }
  return false
}

/** @param {string} value */
function stripQueryAndHash (value) {
  const hashIndex = value.indexOf('#')
  const withoutHash = hashIndex === -1 ? value : value.slice(0, hashIndex)
  const queryIndex = withoutHash.indexOf('?')
  return queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex)
}

/** @param {string} value */
function stripFsPrefix (value) {
  if (!value.startsWith('/@fs/')) return value

  const stripped = value.slice(4)
  return WINDOWS_DRIVE_PREFIX_RE.test(stripped) ? stripped.slice(1) : stripped
}

function getCoverageFilename (url) {
  if (typeof url !== 'string' || !url || isVirtualOrInternalModule(url)) return

  if (url.startsWith('file://')) {
    try {
      return fileURLToPath(url)
    } catch {
      return
    }
  }

  const normalized = stripFsPrefix(stripQueryAndHash(url))
  if (!normalized || isVirtualOrInternalModule(normalized)) return

  if (path.isAbsolute(normalized)) return normalized
}

function isFileInRepository (filename, repositoryRoot) {
  const relativeFilename = path.relative(repositoryRoot, filename)
  return relativeFilename !== '..' &&
    !relativeFilename.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativeFilename) &&
    !relativeFilename.startsWith(`node_modules${path.sep}`) &&
    !relativeFilename.includes(`${path.sep}node_modules${path.sep}`)
}

/**
 * @param {string | undefined} value
 * @param {string} repositoryRoot
 */
function resolveRepositoryFilename (value, repositoryRoot) {
  const coverageFilename = getCoverageFilename(value)
  if (!coverageFilename) return

  const filename = realpath(coverageFilename)
  if (isFileInRepository(filename, repositoryRoot)) return filename
}

function isV8ScriptCovered (scriptCoverage) {
  for (const functionCoverage of scriptCoverage.functions) {
    for (const range of functionCoverage.ranges) {
      if (range.count > 0) return true
    }
  }
  return false
}

function getCoveredFilesFromV8Result (coverage, repositoryRoot) {
  const coveredFiles = new Set()
  const scriptCoverageResults = coverage?.result
  if (scriptCoverageResults) {
    for (const scriptCoverage of scriptCoverageResults) {
      if (!isV8ScriptCovered(scriptCoverage)) continue

      const filename = resolveRepositoryFilename(scriptCoverage.url, repositoryRoot)
      if (filename) {
        coveredFiles.add(filename)
      }
    }
  }
  return [...coveredFiles]
}

function getVitestCoverageOptions () {
  return globalThis.__vitest_worker__?.config?.coverage
}

/** @param {object | undefined} [runner] */
function isNonIsolatedRun (runner) {
  const config = globalThis.__vitest_worker__?.config || runner?.config
  if (config?.isolate === false) return true

  return config?.poolOptions?.[config.pool]?.isolate === false
}

/** @param {object | undefined} runner */
function wrapModuleRunnerImport (runner) {
  const moduleRunner = globalThis.__vitest_worker__?.moduleRunner || runner?.moduleRunner
  if (!moduleRunner || typeof moduleRunner.import !== 'function' || wrappedModuleRunners.has(moduleRunner)) return

  wrappedModuleRunners.add(moduleRunner)
  try {
    shimmer.wrap(moduleRunner, 'import', originalImport => function (url) {
      if (activeSuiteImportedModules && typeof url === 'string' && url) {
        activeSuiteImportedModules.add(url)
      }
      return originalImport.apply(this, arguments)
    })
  } catch (error) {
    log.warn('Could not wrap Vitest moduleRunner.import for TIA coverage: %s', error?.message)
  }
}

/** @param {string} value */
function getModuleLookupCandidates (value) {
  const candidates = new Set()
  if (typeof value !== 'string' || !value) return candidates

  const addVariants = (candidate) => {
    if (!candidate) return
    candidates.add(candidate)
    if (candidate.includes('\\')) {
      candidates.add(candidate.replaceAll('\\', '/'))
    }
  }

  addVariants(value)
  addVariants(stripFsPrefix(stripQueryAndHash(value)))

  const coverageFilename = getCoverageFilename(value)
  if (coverageFilename) {
    addVariants(coverageFilename)
    addVariants(realpath(coverageFilename))
  }

  return candidates
}

/**
 * @param {object | undefined} config
 * @param {string} repositoryRoot
 */
function getSetupFilePaths (config, repositoryRoot) {
  const setupFiles = config?.setupFiles
  if (!setupFiles) return []

  const rawSetupFiles = Array.isArray(setupFiles) ? setupFiles : [setupFiles]
  const rootDir = typeof config?.root === 'string' && config.root ? config.root : repositoryRoot
  const resolved = []
  for (const setupFile of rawSetupFiles) {
    if (typeof setupFile !== 'string' || !setupFile) continue
    resolved.push(path.isAbsolute(setupFile) ? setupFile : path.resolve(rootDir, setupFile))
  }
  return resolved
}

/**
 * @param {object} evaluatedModules
 * @param {string} key
 */
function lookupEvaluatedModuleNodes (evaluatedModules, key) {
  const nodes = new Set()
  const addNode = (node) => {
    if (node && typeof node === 'object') nodes.add(node)
  }

  for (const candidate of getModuleLookupCandidates(key)) {
    const byFile = typeof evaluatedModules.getModulesByFile === 'function'
      ? evaluatedModules.getModulesByFile(candidate)
      : evaluatedModules.fileToModulesMap?.get?.(candidate)
    if (byFile) {
      for (const node of byFile) addNode(node)
    }

    const byId = typeof evaluatedModules.getModuleById === 'function'
      ? evaluatedModules.getModuleById(candidate)
      : evaluatedModules.idToModuleMap?.get?.(candidate)
    addNode(byId)

    const byUrl = typeof evaluatedModules.getModuleByUrl === 'function'
      ? evaluatedModules.getModuleByUrl(candidate)
      : evaluatedModules.urlToIdModuleMap?.get?.(candidate)
    addNode(byUrl)
  }

  return nodes
}

/** @param {object} node */
function isMockedOrUnevaluatedNode (node) {
  return node.evaluated === false ||
    Boolean(node.meta?.mockedModule) ||
    (typeof node.id === 'string' && node.id.startsWith('mock:'))
}

/**
 * @param {object} node
 * @param {string} repositoryRoot
 */
function getEvaluatedNodeFilename (node, repositoryRoot) {
  const rawCandidates = [
    node.meta?.file === null ? undefined : node.meta?.file,
    node.file,
    node.meta?.externalize,
    node.id,
  ]
  for (const candidate of rawCandidates) {
    const filename = resolveRepositoryFilename(candidate, repositoryRoot)
    if (filename) return filename
  }
}

/**
 * @param {object} evaluatedModules
 * @param {Iterable<string>} seedKeys
 * @param {string} repositoryRoot
 * @param {Set<string>} coveredFiles
 */
function collectFromEvaluatedModules (evaluatedModules, seedKeys, repositoryRoot, coveredFiles) {
  const visitedNodes = new Set()
  const visitedKeys = new Set()
  const queue = []

  const enqueueKey = (key) => {
    if (typeof key !== 'string' || !key || visitedKeys.has(key)) return
    visitedKeys.add(key)
    for (const node of lookupEvaluatedModuleNodes(evaluatedModules, key)) {
      if (!visitedNodes.has(node)) {
        visitedNodes.add(node)
        queue.push(node)
      }
    }
  }

  for (const seed of seedKeys) {
    enqueueKey(seed)
  }

  let index = 0
  while (index < queue.length) {
    const node = queue[index++]
    if (isMockedOrUnevaluatedNode(node)) continue

    const filename = getEvaluatedNodeFilename(node, repositoryRoot)
    if (filename) {
      coveredFiles.add(filename)
    }

    if (node.imports && typeof node.imports[Symbol.iterator] === 'function') {
      for (const importedKey of node.imports) {
        enqueueKey(importedKey)
      }
    }
  }
}

/**
 * Reads an entry from vite-node ModuleCacheMap without triggering its mutating get() on cache misses.
 *
 * @param {Map<string, object> | object} moduleCache
 * @param {string} key
 */
function readModuleCacheEntry (moduleCache, key) {
  if (moduleCache instanceof Map) {
    return Map.prototype.get.call(moduleCache, key)
  }
  if (typeof moduleCache.has === 'function' && typeof moduleCache.get === 'function') {
    return moduleCache.has(key) ? moduleCache.get(key) : undefined
  }
}

/**
 * @param {Map<string, object> | object} moduleCache
 * @param {string} key
 */
function lookupModuleCacheEntry (moduleCache, key) {
  const candidates = new Set()
  for (const candidate of getModuleLookupCandidates(key)) {
    candidates.add(candidate)
    if (typeof moduleCache.normalizePath === 'function') {
      const normalized = moduleCache.normalizePath(candidate)
      if (typeof normalized === 'string' && normalized) {
        candidates.add(normalized)
      }
    }
  }

  for (const candidate of candidates) {
    const entry = readModuleCacheEntry(moduleCache, candidate)
    if (entry && typeof entry === 'object') {
      return { key: candidate, entry }
    }
  }
}

/** @param {object} entry */
function isMockedOrUnevaluatedCacheEntry (entry) {
  if (entry.evaluated === false || entry.meta?.mockedModule) return true

  return entry.evaluated !== true &&
    entry.exports === undefined &&
    entry.promise === undefined &&
    entry.code === undefined &&
    !(entry.imports?.size > 0)
}

/**
 * @param {Map<string, object> | object} moduleCache
 * @param {Iterable<string>} seedKeys
 * @param {string} repositoryRoot
 * @param {Set<string>} coveredFiles
 */
function collectFromModuleCache (moduleCache, seedKeys, repositoryRoot, coveredFiles) {
  const visitedEntries = new Set()
  const visitedKeys = new Set()
  const queue = []

  const enqueueKey = (key) => {
    if (typeof key !== 'string' || !key || visitedKeys.has(key)) return
    visitedKeys.add(key)

    const match = lookupModuleCacheEntry(moduleCache, key)
    if (!match || visitedEntries.has(match.entry)) return

    visitedEntries.add(match.entry)
    queue.push(match)
  }

  for (const seed of seedKeys) {
    enqueueKey(seed)
  }

  let index = 0
  while (index < queue.length) {
    const { key, entry } = queue[index++]
    if (key.startsWith('mock:') || isMockedOrUnevaluatedCacheEntry(entry)) continue

    const rawCandidates = [entry.meta?.file, entry.externalize, entry.meta?.externalize, key]
    for (const candidate of rawCandidates) {
      const filename = resolveRepositoryFilename(candidate, repositoryRoot)
      if (filename) {
        coveredFiles.add(filename)
        break
      }
    }

    if (entry.imports && typeof entry.imports[Symbol.iterator] === 'function') {
      for (const importedKey of entry.imports) {
        enqueueKey(importedKey)
      }
    }
  }
}

/**
 * @param {string[] | undefined} coverageFiles
 * @param {string | undefined} testSuiteAbsolutePath
 * @param {string} repositoryRoot
 * @param {object | undefined} runner
 * @param {Set<string> | undefined} suiteImportedModules
 */
function getNonIsolatedCoverageFiles (
  coverageFiles,
  testSuiteAbsolutePath,
  repositoryRoot,
  runner,
  suiteImportedModules
) {
  if (!coverageFiles || !isNonIsolatedRun(runner)) return coverageFiles

  const mergedFiles = new Set(coverageFiles)
  try {
    const workerState = globalThis.__vitest_worker__
    const config = workerState?.config || runner?.config
    const seedKeys = new Set()

    if (typeof testSuiteAbsolutePath === 'string' && testSuiteAbsolutePath) {
      seedKeys.add(testSuiteAbsolutePath)
    }

    for (const setupFile of getSetupFilePaths(config, repositoryRoot)) {
      seedKeys.add(setupFile)
    }

    if (suiteImportedModules) {
      for (const importedUrl of suiteImportedModules) {
        seedKeys.add(importedUrl)
      }
    }

    const evaluatedModules = workerState?.evaluatedModules ||
      workerState?.moduleRunner?.evaluatedModules ||
      runner?.moduleRunner?.evaluatedModules
    const moduleCache = workerState?.moduleCache || runner?.moduleCache

    if (evaluatedModules) {
      collectFromEvaluatedModules(evaluatedModules, seedKeys, repositoryRoot, mergedFiles)
    } else if (moduleCache) {
      collectFromModuleCache(moduleCache, seedKeys, repositoryRoot, mergedFiles)
    }
  } catch (error) {
    log.warn('Could not collect Vitest non-isolated module dependencies: %s', error?.message)
  }

  return [...mergedFiles]
}

function usesVitestV8CoverageSnapshot (coverageOptions) {
  return coverageOptions?.enabled === true &&
    coverageOptions.provider === 'v8'
}

async function getPreciseCoverageFiles (repositoryRoot) {
  if (!await startPreciseCoverage()) return

  try {
    const coverage = await postInspectorCommand(preciseCoverageSession, 'Profiler.takePreciseCoverage')
    return getCoveredFilesFromV8Result(coverage, repositoryRoot)
  } catch (error) {
    isPreciseCoverageUnavailable = true
    try {
      preciseCoverageSession.disconnect()
    } catch {}
    preciseCoverageSession = undefined
    log.warn('Could not collect Vitest TIA code coverage: %s', error?.message)
  }
}

function getVitestCoverageFiles (repositoryRoot) {
  return getCoveredFilesFromV8Result(vitestCoverageSnapshot, repositoryRoot)
}

function wrapVitestCoverageRpc () {
  const workerState = globalThis.__vitest_worker__
  if (!workerState?.rpc || wrappedCoverageWorkerStates.has(workerState)) return

  wrappedCoverageWorkerStates.add(workerState)
  workerState.rpc = new Proxy(workerState.rpc, {
    get (target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (property !== 'onAfterSuiteRun' || typeof value !== 'function') return value

      return function (metadata) {
        const coverage = metadata?.coverage
        if (typeof coverage === 'string') {
          try {
            vitestCoverageSnapshot = JSON.parse(fs.readFileSync(coverage, 'utf8'))
          } catch (error) {
            log.warn('Could not read Vitest V8 coverage: %s', error?.message)
            vitestCoverageSnapshot = undefined
          }
        } else {
          vitestCoverageSnapshot = coverage
        }
        return value.apply(this, arguments)
      }
    },
  })
}

function waitForHitProbe () {
  const promises = {}
  testDiWaitCh.publish({ promises })
  return promises.hitBreakpointPromise
}

function getVitestTestStatus (test, retryCount) {
  if (test.result.state !== 'fail' && (!test.repeats || (test.retry ?? 0) === retryCount)) {
    return 'pass'
  }
  return 'fail'
}

function getFinalAttemptToFixStatus (task, state, isSwitchedStatus, testCtx) {
  if (isSwitchedStatus && attemptToFixTasks.has(task) && testCtx?.status) {
    return testCtx.status
  }

  return state === 'fail' ? 'fail' : 'pass'
}

/**
 * Return the normalized test suite path prepared by the main process for a Vitest task.
 *
 * @param {{ file: { filepath: string } }} task
 */
function getTaskTestSuite (task) {
  return taskToTestProperties.get(task)?.testSuite || task.file.filepath
}

function recordFinalAttemptToFixExecution (task, status, providedContext) {
  const statuses = attemptToFixTaskToStatuses.get(task)
  if (statuses && statuses.length <= providedContext.testManagementAttemptToFixRetries) {
    statuses.push(status)
  }

  recordAttemptToFixExecution(attemptToFixExecutions, {
    testSuite: getTaskTestSuite(task),
    testName: getTestName(task),
    status,
    isDisabled: disabledTasks.has(task),
    isQuarantined: quarantinedTasks.has(task),
  })
}

function disableFrameworkRetries (task) {
  task.retry = 0
}

function getCurrentAttemptTestError (task, errors) {
  if (!errors?.length) return

  const previousErrorCount = taskToReportedErrorCount.get(task) ?? 0
  const testError = errors[previousErrorCount] ?? errors[0]
  taskToReportedErrorCount.set(task, errors.length)
  return testError
}

function wrapTestScopedFn (task, fn) {
  return shimmer.wrapFunction(fn, fn => function (...args) {
    return testFnCh.runStores(taskToCtx.get(task), () => fn.apply(this, args))
  })
}

function wrapBeforeEachCleanupResult (task, result) {
  if (typeof result === 'function') {
    return wrapTestScopedFn(task, result)
  }

  if (result && typeof result.then === 'function') {
    return result.then(cleanupFn => wrapBeforeEachCleanupResult(task, cleanupFn))
  }

  return result
}

/**
 * Returns whether a Vitest task tree includes any concurrent task.
 *
 * @param {Array<{ type?: string, concurrent?: boolean, tasks?: object[] }>|undefined} tasks
 */
function hasConcurrentTask (tasks) {
  if (!tasks) return false

  for (const task of tasks) {
    if (task.concurrent === true || hasConcurrentTask(task.tasks)) return true
  }

  return false
}

/**
 * Returns whether a Vitest file includes any concurrent test.
 *
 * @param {{ tasks?: object[] }} file
 */
function hasConcurrentTests (file) {
  const cached = fileToHasConcurrentTests.get(file)
  if (cached !== undefined) return cached

  const hasConcurrent = hasConcurrentTask(file.tasks)
  fileToHasConcurrentTests.set(file, hasConcurrent)
  return hasConcurrent
}

/**
 * Returns whether a collected Vitest file contains a runnable new test eligible for EFD.
 *
 * @param {{ filepath: string, tasks?: object[] }} file
 * @param {object} providedContext
 */
function hasRunnableNewTest (file, providedContext) {
  for (const task of getTypeTasks(file.tasks)) {
    if (task.mode === 'skip' || task.mode === 'todo' || getAnnotations(task).noAutoRetry) continue

    const testProperties = getVitestTestProperties(providedContext, file.filepath, getTestName(task))
    if (testProperties.isNew && !testProperties.isAttemptToFix &&
      (!testProperties.isDisabled || getAnnotations(task).mustFail)) {
      return true
    }
  }
  return false
}

/**
 * Resolves and removes one pending EFD suite admission request.
 *
 * @param {number} requestId
 * @param {boolean} allowed
 */
function finishEfdSuiteAdmissionRequest (requestId, allowed) {
  const request = pendingEfdSuiteAdmissionRequests.get(requestId)
  if (!request) return

  realClearTimeout(request.timeout)
  pendingEfdSuiteAdmissionRequests.delete(requestId)
  request.resolve(allowed)
}

/**
 * Handles an EFD suite admission response from the Vitest main process.
 *
 * @param {unknown} message
 */
function handleEfdSuiteAdmissionResponse (message) {
  // Older Vitest 4 forks serialize parent messages explicitly; newer forks and threads send plain values.
  if (Buffer.isBuffer(message) || (message?.type === 'Buffer' && Array.isArray(message.data))) {
    try {
      message = deserialize(Buffer.from(message))
    } catch {
      return
    }
  }
  if (!Array.isArray(message) || message[0] !== VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE) return

  const { allowed, requestId } = message[1] || {}
  if (Number.isSafeInteger(requestId)) {
    finishEfdSuiteAdmissionRequest(requestId, allowed === true)
  }
}

/**
 * Returns the child-process or worker-thread sender used by the current Vitest worker.
 *
 * @returns {((message: unknown, onError: () => void) => void)|undefined}
 */
function getEfdSuiteAdmissionSender () {
  if (didInitializeEfdSuiteAdmissionTransport) return sendEfdSuiteAdmissionMessage
  didInitializeEfdSuiteAdmissionTransport = true

  if (typeof process.send === 'function') {
    process.on('message', handleEfdSuiteAdmissionResponse)
    sendEfdSuiteAdmissionMessage = (message, onError) => {
      process.send(message, (error) => {
        if (error) onError()
      })
    }
  } else if (!isMainThread && parentPort) {
    parentPort.on('message', handleEfdSuiteAdmissionResponse)
    sendEfdSuiteAdmissionMessage = message => parentPort.postMessage(message)
  }
  return sendEfdSuiteAdmissionMessage
}

/**
 * Requests permission from the Vitest main process to schedule EFD retries for one suite.
 *
 * @param {string} testSuite
 * @param {boolean} hasNewTest
 * @returns {Promise<boolean>}
 */
function requestEfdSuiteAdmission (testSuite, hasNewTest) {
  const sendMessage = getEfdSuiteAdmissionSender()
  if (!sendMessage) return Promise.resolve(false)

  const requestId = ++nextEfdSuiteAdmissionRequestId
  return new Promise(resolve => {
    const timeout = realSetTimeout(
      () => finishEfdSuiteAdmissionRequest(requestId, false),
      EFD_SUITE_ADMISSION_TIMEOUT_MS
    )
    timeout.unref?.()
    pendingEfdSuiteAdmissionRequests.set(requestId, { resolve, timeout })

    try {
      sendMessage(
        [VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE, { hasNewTest, requestId, testSuite }],
        () => finishEfdSuiteAdmissionRequest(requestId, false)
      )
    } catch {
      finishEfdSuiteAdmissionRequest(requestId, false)
    }
  })
}

/**
 * Requests a single EFD admission decision for all tests collected in a Vitest file.
 *
 * @param {{ file: { filepath: string, tasks?: object[] } }} task
 * @param {object} providedContext
 * @param {string|undefined} testSuite
 * @returns {Promise<boolean>}
 */
function isEfdSuiteAdmissionAllowed (task, providedContext, testSuite) {
  let admission = fileToEfdSuiteAdmission.get(task.file)
  if (admission) return admission

  admission = requestEfdSuiteAdmission(
    testSuite || task.file.filepath,
    hasRunnableNewTest(task.file, providedContext)
  )
  fileToEfdSuiteAdmission.set(task.file, admission)
  return admission
}

/**
 * Gets the task associated with a Vitest hook invocation.
 *
 * @param {unknown[]} args
 * @param {object} fallbackTask
 * @returns {object}
 */
function getTaskFromHookArgs (args, fallbackTask) {
  return args[0]?.task || fallbackTask
}

/**
 * Wraps a Vitest hook so it runs inside the span context for the current test.
 *
 * @param {'beforeEach'|'afterEach'} hookType
 * @param {Function} fn
 * @param {object} fallbackTask
 * @returns {Function}
 */
function wrapSuiteHookFn (hookType, fn, fallbackTask) {
  return shimmer.wrapFunction(fn, fn => function (...args) {
    const task = getTaskFromHookArgs(args, fallbackTask)
    const result = testFnCh.runStores(taskToCtx.get(task), () => fn.apply(this, args))

    if (hookType === 'beforeEach') {
      return wrapBeforeEachCleanupResult(task, result)
    }

    return result
  })
}

function wrapVitestTestRunner (VitestTestRunner) {
  // ESM hooks can expose the same runner through multiple module identities.
  // Wrapping its lifecycle methods twice would report each retry twice.
  if (wrappedTestRunners.has(VitestTestRunner)) return
  wrappedTestRunners.add(VitestTestRunner)

  // `onBeforeRunTask` is run before any repetition or attempt is run
  // `onBeforeRunTask` is an async function
  shimmer.wrap(VitestTestRunner.prototype, 'onBeforeRunTask', onBeforeRunTask => async function (task) {
    const testName = getTestName(task)

    const providedContext = getProvidedContext()
    const {
      isEarlyFlakeDetectionEnabled,
      isKnownTestsEnabled,
      earlyFlakeDetectionRetryPolicy,
      isTestManagementTestsEnabled,
      testManagementAttemptToFixRetries,
      isImpactedTestsEnabled,
    } = providedContext
    const testProperties = getVitestTestProperties(providedContext, task.file.filepath, testName)
    taskToTestProperties.set(task, testProperties)
    const annotations = getAnnotations(task)
    if (annotations.noAutoRetry && !annotations.hasFrameworkRetry &&
      isFlakyTestRetriesEnabledForTask(providedContext, task)) {
      task.retry = 0
    }

    if (isTestManagementTestsEnabled) {
      const {
        isAttemptToFix,
        isDisabled,
        isQuarantined,
      } = testProperties
      if (isAttemptToFix && !annotations.noAutoRetry) {
        if (task.repeats !== testManagementAttemptToFixRetries) {
          attemptToFixRetryTasks.add(task)
        }
        disableFrameworkRetries(task)
        task.repeats = testManagementAttemptToFixRetries
        attemptToFixTasks.add(task)
        attemptToFixTaskToStatuses.set(task, [])
      }
      if (isQuarantined && !annotations.mustFail) {
        quarantinedTasks.add(task)
      }
      if (isDisabled && !annotations.mustFail) {
        disabledTasks.add(task)
        if (!attemptToFixTasks.has(task)) {
          // we only actually skip if the test is not being attempted to be fixed
          task.mode = 'skip'
        }
      }
    }

    if (isImpactedTestsEnabled && testProperties.isModified) {
      modifiedTasks.add(task)
    }

    if (isKnownTestsEnabled && testProperties.isNew && !attemptToFixTasks.has(task)) {
      newTasks.add(task)
      if (DYNAMIC_NAME_RE.test(testName)) {
        dynamicNameTasks.add(task)
      }
    }

    const isEfdCandidate = !annotations.noAutoRetry && isEarlyFlakeDetectionEnabled &&
      !attemptToFixTasks.has(task) &&
      !disabledTasks.has(task) &&
      (modifiedTasks.has(task) || newTasks.has(task))
    if (isEfdCandidate) {
      const isAdmissionAllowed = !providedContext.isEfdSuiteAdmissionEnabled ||
        await isEfdSuiteAdmissionAllowed(task, providedContext, testProperties.testSuite)
      if (isAdmissionAllowed) {
        efdRetryTasks.add(task)
        disableFrameworkRetries(task)
        task.repeats = earlyFlakeDetectionRetryPolicy.schedulingRetryCount
        taskToStatuses.set(task, [])
      }
    }

    if (
      !annotations.noAutoRetry &&
      providedContext.isDynamicAtrEnabled &&
      isFlakyTestRetriesEnabledForTask(providedContext, task) &&
      !attemptToFixTasks.has(task) &&
      !efdRetryTasks.has(task) &&
      task.retry?.__ddTestOptAtr && task.retry.count > 0
    ) {
      const state = { executionStart: process.uptime(), retryOffset: 0, retryCount: undefined }
      dynamicAtrStateByTask.set(task, state)
      // The runner caches count, but evaluates condition after hooks and fixture cleanup.
      task.retry = {
        ...task.retry,
        condition () {
          if (state.retryCount === undefined) {
            state.retryCount = getDynamicAtrRetryCount(
              (process.uptime() - state.executionStart) * 1000,
              earlyFlakeDetectionRetryPolicy ?? EMPTY_EFD_RETRY_POLICY,
              providedContext.dynamicAtrBuckets
            )
          }
          return task.result.retryCount - state.retryOffset < state.retryCount
        },
      }
    }

    return onBeforeRunTask.apply(this, arguments)
  })

  // `onAfterRunTask` is run after all repetitions or attempts are run
  // `onAfterRunTask` is an async function
  shimmer.wrap(VitestTestRunner.prototype, 'onAfterRunTask', onAfterRunTask => function (task) {
    const { isTestManagementTestsEnabled } = getProvidedContext()

    // Vitest 5 aggregates failed repetitions into the final state. Preserve the last attempt's actual result.
    if ((attemptToFixTasks.has(task) || efdRetryTasks.has(task)) &&
        task.result.state === 'fail' && taskToCtx.get(task)?.status === 'pass' &&
        (task.result.errors?.length ?? 0) === (taskToReportedErrorCount.get(task) ?? 0)) {
      task.result.state = 'pass'
    }

    if (isTestManagementTestsEnabled) {
      const isAttemptingToFix = attemptToFixTasks.has(task)
      const isQuarantined = quarantinedTasks.has(task)

      if (isAttemptingToFix) {
        const statuses = attemptToFixTaskToStatuses.get(task)
        if (task.result.state === 'pass' && statuses?.includes('fail')) {
          switchedStatuses.set(task, task.result.state)
          task.result.state = 'fail'
        }
      }

      if (!isAttemptingToFix && isQuarantined) {
        if (task.result.state === 'fail') {
          switchedStatuses.set(task, task.result.state)
        }
        task.result.state = 'pass'
      }
    }

    if (efdRetryTasks.has(task)) {
      const statuses = taskToStatuses.get(task)
      // If the test has passed at least once, we consider it passed
      if (statuses.includes('pass')) {
        if (task.result.state === 'fail') {
          switchedStatuses.set(task, task.result.state)
        }
        task.result.state = 'pass'
      }
    }

    return onAfterRunTask.apply(this, arguments)
  })

  // test start (only tests that are not marked as skip or todo)
  // `onBeforeTryTask` is run for every repetition and attempt of the test
  shimmer.wrap(VitestTestRunner.prototype, 'onBeforeTryTask', onBeforeTryTask => async function (task, retryInfo) {
    if (!testPassCh.hasSubscribers && !testErrorCh.hasSubscribers && !testSkipCh.hasSubscribers) {
      return onBeforeTryTask.apply(this, arguments)
    }
    const testName = getTestName(task)
    let isNew = false
    const providedContext = getProvidedContext()
    const {
      isKnownTestsEnabled,
      isDiEnabled,
      earlyFlakeDetectionRetryPolicy,
    } = providedContext

    if (isKnownTestsEnabled) {
      isNew = newTasks.has(task)
    }

    const { retry: numAttempt, repeats: numRepetition } = retryInfo
    const dynamicAtrState = dynamicAtrStateByTask.get(task)
    if (dynamicAtrState && numAttempt === 0) {
      if (numRepetition > 0) dynamicAtrState.executionStart = process.uptime()
      // Vitest accumulates result.retryCount across native repetitions.
      dynamicAtrState.retryOffset = task.result.retryCount
      dynamicAtrState.retryCount = undefined
    }
    const isFailedTestReplayAllowed = !hasConcurrentTests(task.file)
    const isEfdManagedTask = efdRetryTasks.has(task)

    if (isEfdManagedTask && numRepetition > 0 && !efdDeterminedRetries.has(task)) {
      const previousExecutionStart = efdExecutionStartByTask.get(task)
      const duration = previousExecutionStart === undefined
        ? task.result?.duration ?? 0
        : performance.now() - previousExecutionStart
      const retryCount = getEfdRetryCountForDuration(duration, earlyFlakeDetectionRetryPolicy)
      efdDeterminedRetries.set(task, retryCount)
      task.repeats = retryCount
      if (retryCount === 0) {
        efdSlowAbortedTasks.add(task)
      }
    }

    const efdRetryCount = efdDeterminedRetries.get(task)
    if (isEfdManagedTask && efdRetryCount !== undefined && numRepetition > efdRetryCount) {
      if (task.result) {
        efdSkippedRetryResults.set(task, {
          ...task.result,
          errors: task.result.errors?.slice(),
        })
      }
      if (vitestSetFn) {
        const noop = function () {}
        noop.__ddTraceWrapped = true
        vitestSetFn(task, noop)
      }
      return onBeforeTryTask.apply(this, arguments)
    }
    if (isEfdManagedTask) {
      efdExecutionStartByTask.set(task, performance.now())
    }

    // We finish the previous test here because we know it has failed already
    if (numAttempt > 0) {
      const shouldWaitForHitProbe = isDiEnabled && isFailedTestReplayAllowed && numAttempt > 1
      if (shouldWaitForHitProbe) {
        await waitForHitProbe()
      }

      const promises = {}
      const shouldSetProbe = isDiEnabled && isFailedTestReplayAllowed && numAttempt === 1
      const ctx = taskToCtx.get(task)
      const testError = getCurrentAttemptTestError(task, task.result?.errors)
      if (ctx) {
        testErrorCh.publish({
          error: testError,
          shouldSetProbe,
          shouldWaitForHitProbe,
          promises,
          ...ctx.currentStore,
        })
        // We wait for the probe to be set
        if (promises.setProbePromise) {
          await promises.setProbePromise
        }
      }
    }

    let lastExecutionStatus = task.result.state
    if (lastExecutionStatus === 'run' && numRepetition > 0) {
      // Vitest 5 resets the state before each repetition but retains errors from earlier attempts.
      const reportedErrorCount = taskToReportedErrorCount.get(task) ?? 0
      lastExecutionStatus = (task.result.errors?.length ?? 0) > reportedErrorCount ? 'fail' : 'pass'
    }
    const isAtf = attemptToFixTasks.has(task)
    const isEfd = efdRetryTasks.has(task)
    const shouldTrackStatuses = isEfd || isAtf
    const shouldResetStatus = isEfd || isAtf
    const statuses = isAtf ? attemptToFixTaskToStatuses.get(task) : taskToStatuses.get(task)

    // These clauses handle task.repeats, whether EFD is enabled or not
    // The only thing that EFD does is to forcefully pass the test if it has passed at least once
    if (numRepetition > 0 && numRepetition < task.repeats) { // it may or may have not failed
      // Here we finish the earlier iteration,
      // as long as it's not the _last_ iteration (which will be finished normally)

      const ctx = taskToCtx.get(task)
      if (ctx) {
        if (lastExecutionStatus === 'fail') {
          const testError = getCurrentAttemptTestError(task, task.result?.errors)
          testErrorCh.publish({ error: testError, ...ctx.currentStore })
        } else {
          testPassCh.publish({ task, ...ctx.currentStore })
        }
        if (shouldTrackStatuses && statuses) {
          statuses.push(lastExecutionStatus)
        }
        if (shouldResetStatus) {
          // Reset to Vitest's neutral state so a previous failure does not affect the next repetition.
          // A terminal pass state can leak into reporters before the next repetition determines its status.
          task.result.state = 'run'
        }
      }
    } else if (numRepetition === task.repeats) {
      if (shouldTrackStatuses && statuses) {
        statuses.push(lastExecutionStatus)
      }

      const ctx = taskToCtx.get(task)
      if (lastExecutionStatus === 'fail') {
        const testError = getCurrentAttemptTestError(task, task.result?.errors)
        testErrorCh.publish({ error: testError, ...ctx.currentStore })
      } else {
        testPassCh.publish({ task, ...ctx.currentStore })
      }
      if (shouldResetStatus) {
        task.result.state = 'run'
      }
    }

    const isRetryReasonAtr = !getAnnotations(task).noAutoRetry && numAttempt > 0 &&
      isFlakyTestRetriesEnabledForTask(providedContext, task) &&
      !attemptToFixRetryTasks.has(task) &&
      !efdRetryTasks.has(task)

    const ctx = {
      testName,
      testSuiteAbsolutePath: task.file.filepath,
      isRetry: numAttempt > 0 || numRepetition > 0,
      isRetryReasonEfd: efdRetryTasks.has(task),
      isRetryReasonAttemptToFix: attemptToFixRetryTasks.has(task) && numRepetition > 0,
      isNew,
      hasDynamicName: dynamicNameTasks.has(task),
      mightHitProbe: isDiEnabled && isFailedTestReplayAllowed && numAttempt > 0,
      ...getReportedProperties(task),
      isRetryReasonAtr,
      isModified: modifiedTasks.has(task),
    }
    taskToCtx.set(task, ctx)

    if (attemptToFixTasks.has(task)) {
      logAttemptToFixTestExecution(
        getTaskTestSuite(task),
        testName,
        loggedAttemptToFixTests
      )
    }

    testStartCh.runStores(ctx, () => {})

    // Wrap the test function so it runs inside the test span context.
    // Without this, HTTP requests during test execution become orphaned root spans.
    if (vitestGetFn && vitestSetFn) {
      const originalFn = vitestGetFn(task)
      if (originalFn && !originalFn.__ddTraceWrapped) {
        const wrappedFn = wrapTestScopedFn(task, originalFn)
        wrappedFn.__ddTraceWrapped = true
        vitestSetFn(task, wrappedFn)
      }
    }

    // Wrap beforeEach/afterEach hooks so they also run inside the test span context.
    // In vitest 4+, hooks are in a WeakMap accessed via getHooks(). In older versions, they're on suite.hooks.
    let currentSuite = task.suite
    while (currentSuite) {
      const hooks = vitestGetHooks ? vitestGetHooks(currentSuite) : currentSuite.hooks
      if (hooks) {
        for (const hookType of ['beforeEach', 'afterEach']) {
          const hookArray = hooks[hookType]
          if (!hookArray) continue
          for (let i = 0; i < hookArray.length; i++) {
            const currentFn = hookArray[i]
            if (originalHookFns.has(currentFn)) continue
            const wrappedFn = wrapSuiteHookFn(hookType, currentFn, task)
            originalHookFns.set(wrappedFn, currentFn)
            hookArray[i] = wrappedFn
          }
        }
      }
      currentSuite = currentSuite.suite
    }

    return onBeforeTryTask.apply(this, arguments)
  })

  // test finish (only passed tests)
  shimmer.wrap(VitestTestRunner.prototype, 'onAfterTryTask', onAfterTryTask =>
    async function (task, retryInfo) {
      if (!testPassCh.hasSubscribers && !testErrorCh.hasSubscribers && !testSkipCh.hasSubscribers) {
        return onAfterTryTask.apply(this, arguments)
      }
      const result = await onAfterTryTask.apply(this, arguments)

      const providedContext = getProvidedContext()
      const {
        testManagementAttemptToFixRetries,
        earlyFlakeDetectionRetryPolicy,
      } = providedContext

      const status = getVitestTestStatus(task, retryInfo.retry)
      const ctx = taskToCtx.get(task)

      const { isDiEnabled } = providedContext
      const isFailedTestReplayAllowed = !hasConcurrentTests(task.file)

      if (efdSkippedRetryResults.has(task)) {
        task.result = efdSkippedRetryResults.get(task)
        efdSkippedRetryResults.delete(task)
        return result
      }

      if (isDiEnabled && isFailedTestReplayAllowed && retryInfo.retry > 1) {
        await waitForHitProbe()
      }

      if (
        efdRetryTasks.has(task) &&
        (retryInfo.repeats ?? 0) === 0 &&
        !efdDeterminedRetries.has(task)
      ) {
        const executionStart = efdExecutionStartByTask.get(task)
        const duration = executionStart === undefined ? task.result?.duration ?? 0 : performance.now() - executionStart
        const retryCount = getEfdRetryCountForDuration(duration, earlyFlakeDetectionRetryPolicy)
        efdDeterminedRetries.set(task, retryCount)
        task.repeats = retryCount
        if (retryCount === 0) {
          efdSlowAbortedTasks.add(task)
        }
      }

      let attemptToFixPassed = false
      let attemptToFixFailed = false
      if (attemptToFixTasks.has(task)) {
        const statuses = attemptToFixTaskToStatuses.get(task)
        if (statuses.length === testManagementAttemptToFixRetries) {
          if (status === 'pass' && statuses.every(status => status === 'pass')) {
            attemptToFixPassed = true
          } else if (status === 'fail' || statuses.includes('fail')) {
            attemptToFixFailed = true
          }
        }
      }

      if (ctx) {
        // We don't finish here because the test might fail in a later hook (afterEach)
        ctx.status = status
        ctx.task = task
        ctx.attemptToFixPassed = attemptToFixPassed
        ctx.attemptToFixFailed = attemptToFixFailed
        testFinishTimeCh.runStores(ctx, () => {})
      }

      return result
    })
}

function captureRunnerFunctions (pkg) {
  const getFnExport = findExportByName(pkg, 'getFn')
  const setFnExport = findExportByName(pkg, 'setFn')
  if (!vitestGetFn && getFnExport) {
    vitestGetFn = getFnExport.value
  }
  if (!vitestSetFn && setFnExport) {
    vitestSetFn = setFnExport.value
  }
  const getHooksExport = findExportByName(pkg, 'getHooks')
  if (!vitestGetHooks && getHooksExport) {
    vitestGetHooks = getHooksExport.value
  }
}

function installTestScopedRunTask (VitestTestRunner) {
  if (VitestTestRunner.prototype.runTask) return

  VitestTestRunner.prototype.runTask = function (task) {
    const fn = vitestGetFn?.(task)
    if (!fn) {
      throw new Error('Test function is not found. Did you add it using setFn?')
    }
    const testFn = wrapTestScopedFn(task, fn)
    return testFn()
  }
}

addHook({
  name: 'vitest',
  versions: ['>=4.0.0 <5.0.0'],
  filePattern: 'dist/chunks/test.*',
}, (testPackage) => {
  const testRunner = getTestRunnerExport(testPackage)
  if (!testRunner) {
    return testPackage
  }

  captureRunnerFunctions(testPackage)
  wrapVitestTestRunner(testRunner.value)

  return testPackage
})

// Vitest 5 bundled the former @vitest/runner implementation into separate index and run chunks.
addHook({
  name: 'vitest',
  versions: ['>=5.0.0'],
  filePattern: 'dist/chunks/index.*',
}, (testPackage) => {
  const testRunner = getTestRunnerExport(testPackage)
  if (testRunner) {
    wrapVitestTestRunner(testRunner.value)
    installTestScopedRunTask(testRunner.value)
  }
  return testPackage
})

addHook({
  name: 'vitest',
  versions: ['>=5.0.0'],
  filePattern: 'dist/chunks/run.*',
}, (runnerPackage, frameworkVersion) => {
  captureRunnerFunctions(runnerPackage)
  wrapStartTests(runnerPackage, frameworkVersion)
  return runnerPackage
})

addHook({
  name: '@vitest/runner',
  versions: ['>=1.6.0'],
}, (runnerModule) => {
  if (!vitestGetFn && runnerModule.getFn && runnerModule.setFn) {
    vitestGetFn = runnerModule.getFn
    vitestSetFn = runnerModule.setFn
  }
  if (!vitestGetHooks && runnerModule.getHooks) {
    vitestGetHooks = runnerModule.getHooks
  }
  return runnerModule
})

addHook({
  name: 'vitest',
  versions: ['>=1.6.0 <4.0.0'],
  file: 'dist/runners.js',
}, (vitestPackage) => {
  const { VitestTestRunner } = vitestPackage

  wrapVitestTestRunner(VitestTestRunner)

  return vitestPackage
})

function getStartTestsWrapper (frameworkVersion) {
  return startTests => async function (testPaths) {
    let testSuiteError = null
    if (!testSuiteFinishCh.hasSubscribers) {
      return startTests.apply(this, arguments)
    }
    const runner = arguments[1]
    // Vitest 3+ exposes the only awaited worker-shutdown boundary; older versions keep timer/before-exit behavior.
    if (logSubmissionFlushCh.hasSubscribers &&
        typeof runner?.onCleanupWorkerContext === 'function' &&
        !runnersWithLogSubmissionCleanup.has(runner)) {
      runnersWithLogSubmissionCleanup.add(runner)
      runner.onCleanupWorkerContext(() => getChannelPromise(logSubmissionFlushCh))
    }
    // From >=3.0.1, the first arguments changes from a string to an object containing the filepath
    const testSuiteAbsolutePath = testPaths[0]?.filepath || testPaths[0]
    const providedContext = getProvidedContext()
    const repositoryRoot = providedContext.repositoryRoot || process.cwd()
    const testSuite = getTestSuitePath(testSuiteAbsolutePath, repositoryRoot)
    const coverageOptions = getVitestCoverageOptions()
    const shouldUseVitestCoverage = usesVitestV8CoverageSnapshot(coverageOptions)
    const coverageLibrary = 'v8'
    vitestCoverageSnapshot = undefined
    if (providedContext.isCodeCoverageEnabled) {
      if (shouldUseVitestCoverage) {
        wrapVitestCoverageRpc()
      } else {
        await startPreciseCoverage()
      }
    }

    const testSuiteCtx = {
      testSuiteAbsolutePath,
      frameworkVersion,
      testSessionId: providedContext.testSessionId,
      testModuleId: providedContext.testModuleId,
      testCommand: providedContext.testCommand,
      repositoryRoot,
      codeOwnersEntries: providedContext.codeOwnersEntries,
      isCodeCoverageEnabled: providedContext.isCodeCoverageEnabled,
      coverageLibrary,
      itrCorrelationId: providedContext.itrCorrelationId,
      isUnskippable: providedContext.unskippableSuites?.[testSuite] === true,
      isForcedToRun: providedContext.forcedToRunSuites?.[testSuite] === true,
    }
    let suiteImportedModules
    const previousSuiteImportedModules = activeSuiteImportedModules
    if (providedContext.isCodeCoverageEnabled && isNonIsolatedRun(runner)) {
      wrapModuleRunnerImport(runner)
      suiteImportedModules = new Set()
      activeSuiteImportedModules = suiteImportedModules
    }

    testSuiteStartCh.runStores(testSuiteCtx, () => {})
    let startTestsResponse
    try {
      startTestsResponse = await startTests.apply(this, arguments)
    } finally {
      activeSuiteImportedModules = previousSuiteImportedModules
    }

    const testTasks = getTypeTasks(startTestsResponse[0].tasks)
    const testEventPromises = []

    // Only one test task per test, even if there are retries
    for (const task of testTasks) {
      const testCtx = taskToCtx.get(task)
      const { result } = task
      // We have to trick vitest into thinking that the test has passed
      // but we want to report it as failed if it did fail
      const switchedStatus = switchedStatuses.get(task)
      const isSwitchedStatus = switchedStatus !== undefined

      if (result) {
        const { state, duration, errors } = result
        const testError = getCurrentAttemptTestError(task, errors)
        if (attemptToFixTasks.has(task)) {
          const attemptToFixStatus = getFinalAttemptToFixStatus(task, state, isSwitchedStatus, testCtx)
          recordFinalAttemptToFixExecution(task, attemptToFixStatus, providedContext)
        }

        if (state === 'skip') { // programmatic skip
          testSkipCh.publish({
            testName: getTestName(task),
            testSuiteAbsolutePath: task.file.filepath,
            isNew: newTasks.has(task),
            ...getReportedProperties(task),
          })
        } else if ((state === 'pass' && !isSwitchedStatus) || switchedStatus === 'pass') {
          // Attempt-to-fix can pass its last attempt while an earlier failure still fails the suite.
          if (switchedStatus === 'pass' && errors?.length) {
            testSuiteError = testError
          }
          if (testCtx) {
            const isSkippedByTestManagement =
              !attemptToFixTasks.has(task) && (disabledTasks.has(task) || quarantinedTasks.has(task))
            const promises = {}
            testPassCh.publish({
              task,
              finalStatus: isSkippedByTestManagement ? 'skip' : state,
              earlyFlakeAbortReason: efdSlowAbortedTasks.has(task) ? 'slow' : undefined,
              promises,
              ...testCtx.currentStore,
            })
            if (promises.hitBreakpointPromise) {
              testEventPromises.push(promises.hitBreakpointPromise)
            }
          }
        } else if (state === 'fail' || isSwitchedStatus) {
          let hasFailedAllRetries = false
          let attemptToFixFailed = false
          if (attemptToFixTasks.has(task)) {
            const statuses = attemptToFixTaskToStatuses.get(task)
            if (statuses.includes('fail')) {
              attemptToFixFailed = true
            }
            if (statuses.every(status => status === 'fail')) {
              hasFailedAllRetries = true
            }
          }

          // Check if all EFD retries failed
          const isEfdRetry = efdRetryTasks.has(task)
          if (isEfdRetry) {
            const statuses = taskToStatuses.get(task)
            const efdRetryCount = efdDeterminedRetries.get(task) ??
              providedContext.earlyFlakeDetectionRetryPolicy.schedulingRetryCount
            // statuses only includes repetitions (not the initial run), so we check against retry count (not +1)
            if (efdRetryCount > 0 && statuses && statuses.length === efdRetryCount &&
              statuses.every(status => status === 'fail')) {
              hasFailedAllRetries = true
            }
          }

          // ATR: set hasFailedAllRetries when all auto test retries were exhausted and every attempt failed
          const isAtrRetry = !getAnnotations(task).noAutoRetry &&
            isFlakyTestRetriesEnabledForTask(providedContext, task) && !attemptToFixTasks.has(task) &&
            !efdRetryTasks.has(task)
          if (isAtrRetry) {
            // Dynamic ATR: use the per-test duration-based count instead of the flat limit.
            const dynamicAtrState = dynamicAtrStateByTask.get(task)
            const maxRetries = dynamicAtrState?.retryCount === undefined
              ? (providedContext.flakyTestRetriesCount ?? 0)
              : dynamicAtrState.retryOffset + dynamicAtrState.retryCount
            if (maxRetries > 0 && task.result?.retryCount >= maxRetries) {
              hasFailedAllRetries = true
            }
          }

          if (testCtx) {
            const isRetry = task.result?.retryCount > 0
            const promises = {}
            // `duration` is the duration of all the retries, so it can't be used if there are retries

            let finalStatus
            if (isSwitchedStatus) {
              if (!attemptToFixTasks.has(task) && (disabledTasks.has(task) || quarantinedTasks.has(task))) {
                finalStatus = 'skip'
              } else if (isAtrRetry || isEfdRetry) {
                finalStatus = hasFailedAllRetries ? 'fail' : 'pass'
              } else if (attemptToFixTasks.has(task)) {
                finalStatus = attemptToFixFailed ? 'fail' : 'pass'
              } else {
                finalStatus = undefined
              }
            } else {
              finalStatus = 'fail'
            }

            testErrorCh.publish({
              duration: isRetry ? undefined : duration,
              error: testError,
              hasFailedAllRetries,
              attemptToFixFailed,
              finalStatus,
              earlyFlakeAbortReason: efdSlowAbortedTasks.has(task) ? 'slow' : undefined,
              promises,
              ...testCtx.currentStore,
            })
            if (promises.hitBreakpointPromise) {
              testEventPromises.push(promises.hitBreakpointPromise)
            }
          }
          if (errors?.length) {
            testSuiteError = testError // we store the error to bubble it up to the suite
          }
        }
      } else { // test.skip or test.todo
        testSkipCh.publish({
          testName: getTestName(task),
          testSuiteAbsolutePath: task.file.filepath,
          isNew: newTasks.has(task),
          ...getReportedProperties(task),
        })
      }
    }

    await Promise.all(testEventPromises)

    const testSuiteResult = startTestsResponse[0].result

    if (testSuiteResult.errors?.length) { // Errors from root level hooks
      testSuiteError = testSuiteResult.errors[0]
    } else if (testSuiteResult.state === 'fail') { // Errors from `describe` level hooks
      const suiteTasks = getTypeTasks(startTestsResponse[0].tasks, 'suite')
      const failedSuites = suiteTasks.filter(task => task.result?.state === 'fail')
      if (failedSuites.length && failedSuites[0].result?.errors?.length) {
        testSuiteError = failedSuites[0].result.errors[0]
      }
    }

    if (testSuiteError) {
      testSuiteCtx.error = testSuiteError
      testSuiteErrorCh.runStores(testSuiteCtx, () => {})
    }

    let coverageFiles
    if (providedContext.isCodeCoverageEnabled) {
      const currentCoverageFiles = shouldUseVitestCoverage
        ? getVitestCoverageFiles(repositoryRoot)
        : await getPreciseCoverageFiles(repositoryRoot)
      coverageFiles = getNonIsolatedCoverageFiles(
        currentCoverageFiles,
        testSuiteAbsolutePath,
        repositoryRoot,
        runner,
        suiteImportedModules
      )
    }

    await getChannelPromise(testSuiteFinishCh, {
      status: testSuiteResult.state,
      coverageFiles,
      coverageLibrary,
      testSuiteAbsolutePath,
      ...testSuiteCtx.currentStore,
    })

    return startTestsResponse
  }
}

function wrapStartTests (vitestPackage, frameworkVersion) {
  const startTests = findExportByName(vitestPackage, 'startTests')
  if (startTests) {
    shimmer.wrap(vitestPackage, startTests.key, getStartTestsWrapper(frameworkVersion))
  }
  return vitestPackage
}

// test suite start and finish
// only relevant for workers
addHook({
  name: '@vitest/runner',
  versions: ['>=1.6.0'],
}, wrapStartTests)
