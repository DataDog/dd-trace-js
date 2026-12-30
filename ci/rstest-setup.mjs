// Setup file injected into Rstest projects by Datadog Test Optimization.
// Runs in the test worker before each test file is evaluated.

import fs from 'node:fs'
import path from 'node:path'
import { format as nodeUtilFormat } from 'node:util'

const TEST_ANNOTATIONS_SYMBOL = Symbol.for('dd-trace:test-annotations')
const WRAPPED_SYMBOL = Symbol.for('dd-trace:rstest-wrapped')
const RAW_FN_SYMBOL = Symbol.for('dd-trace:rstest-raw-fn')
const PROJECT_INDEX_SYMBOL = Symbol.for('dd-trace:rstest-project-index')
const TEST_EACH_CONTEXT_SYMBOL = Symbol.for('rstest.test.each.context')
const DYNAMIC_NAME_LEADING_DIGIT_RE = /^\d/
const DYNAMIC_NAME_FOUR_DIGITS_RE = /\d{4}/
const NODE_MODULES_RE = /(?:^|[/\\])node_modules(?:[/\\]|$)/
const RSTEST_TEMP_RE = /[/\\]\.rstest-temp(?:[/\\]|$)/
const IS_NODE_ENV = typeof process !== 'undefined' && Boolean(process.versions?.node)

const RETRY_THRESHOLDS_MS = [5000, 10_000, 30_000, 300_000]

// Capture real wall-clock and monotonic timers before any test file can install fake timers.
const REAL_DATE_NOW = Date.now.bind(Date)
const INIT_WALL_MS = REAL_DATE_NOW()
const REAL_HRTIME_BIGINT = typeof process !== 'undefined' && typeof process.hrtime?.bigint === 'function'
  ? process.hrtime.bigint.bind(process.hrtime)
  : null
const INIT_HRTIME_NS = REAL_HRTIME_BIGINT ? REAL_HRTIME_BIGINT() : null
const REAL_PERF_NOW = typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now.bind(performance)
  : null
const INIT_PERF_MS = REAL_PERF_NOW ? REAL_PERF_NOW() : 0

function getMonotonicMs () {
  if (REAL_HRTIME_BIGINT && INIT_HRTIME_NS !== null) {
    return Number(REAL_HRTIME_BIGINT() - INIT_HRTIME_NS) / 1e6
  }
  if (REAL_PERF_NOW) {
    return REAL_PERF_NOW() - INIT_PERF_MS
  }
  return REAL_DATE_NOW() - INIT_WALL_MS
}

let cachedConfig
let cachedConfigPath
let inspectorSessionPromise
let usesLegacyFormatName = false
let compiledOutputRoots = []
let nextPlanId = 0
const planStatesById = new Map()

function isRstestPreV1 (frameworkVersion) {
  if (typeof frameworkVersion !== 'string' || !frameworkVersion) return false
  const major = Number.parseInt(frameworkVersion.split('.')[0], 10)
  return Number.isFinite(major) && major < 1
}

function normalizeComparablePath (input) {
  if (typeof input !== 'string' || !input) return ''
  let normalized = input
  if (normalized.startsWith('file://')) {
    try {
      const parsed = new URL(normalized)
      normalized = decodeURIComponent(parsed.pathname)
      if (parsed.hostname) {
        normalized = `//${parsed.hostname}${normalized}`
      }
    } catch {
      normalized = normalized.slice('file://'.length)
    }
  }
  normalized = normalized.replaceAll('\\', '/')
  if (/^\/[A-Za-z]:\//.test(normalized)) {
    normalized = normalized.slice(1)
  }
  if (/^[A-Za-z]:\//.test(normalized) || (IS_NODE_ENV && process.platform === 'win32')) {
    normalized = normalized.toLowerCase()
  }
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function isCompiledOutputUrl (url) {
  if (RSTEST_TEMP_RE.test(url)) return true
  if (compiledOutputRoots.length === 0) return false
  const normalizedUrl = normalizeComparablePath(url)
  for (const root of compiledOutputRoots) {
    if (!root) continue
    const prefix = `${root}/`
    if (normalizedUrl === root || normalizedUrl.startsWith(prefix)) {
      return true
    }
  }
  return false
}

function loadConfigSync () {
  if (!IS_NODE_ENV) {
    cachedConfig = null
    cachedConfigPath = undefined
    return cachedConfig
  }
  // eslint-disable-next-line eslint-rules/eslint-process-env
  const configFilePath = process.env.DD_RSTEST_CONFIG_FILE
  if (!configFilePath) {
    cachedConfig = null
    cachedConfigPath = undefined
    return cachedConfig
  }
  if (cachedConfig !== undefined && cachedConfigPath === configFilePath) {
    return cachedConfig
  }
  cachedConfigPath = configFilePath
  try {
    cachedConfig = JSON.parse(fs.readFileSync(configFilePath, 'utf8'))
  } catch {
    cachedConfig = null
  }
  return cachedConfig
}

function normalizePath (filePath) {
  if (typeof filePath !== 'string') return ''
  return filePath.replaceAll('\\', '/')
}

function getRelativeSuitePath (testPath, repositoryRoot) {
  if (!testPath) return ''
  if (!repositoryRoot) return normalizePath(testPath)
  const relativePath = testPath === repositoryRoot
    ? testPath
    : path.relative(repositoryRoot, testPath)
  return normalizePath(relativePath)
}

function serializeError (err) {
  if (!err) return
  if (err instanceof Error) {
    return {
      name: err.name || 'Error',
      message: err.message || '',
      stack: err.stack || `${err.name || 'Error'}: ${err.message || ''}`,
    }
  }
  if (typeof err === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (err)
    return {
      name: typeof obj.name === 'string' && obj.name ? obj.name : 'Error',
      message: typeof obj.message === 'string' ? obj.message : String(err),
      stack: typeof obj.stack === 'string' ? obj.stack : String(err),
    }
  }
  return {
    name: 'Error',
    message: String(err),
    stack: String(err),
  }
}

function getEfdRetryCount (durationMs, policy) {
  const counts = policy?.durationRetryCounts
  if (!Array.isArray(counts)) return 0
  for (const bucket of counts) {
    if (durationMs < bucket.durationLimitMs) {
      return bucket.retryCount
    }
  }
  return 0
}

function getDynamicAtrRetryCount (durationMs, policy, customBuckets) {
  let index = RETRY_THRESHOLDS_MS.length
  for (let i = 0; i < RETRY_THRESHOLDS_MS.length; i++) {
    if (durationMs <= RETRY_THRESHOLDS_MS[i]) {
      index = i
      break
    }
  }
  let count = 0
  if (Array.isArray(customBuckets) && customBuckets.length > index) {
    count = customBuckets[index]
  } else if (Array.isArray(policy?.durationRetryCounts) && index < policy.durationRetryCounts.length) {
    count = policy.durationRetryCounts[index].retryCount
  }
  return Math.max(1, count)
}

function getMaxDynamicAtrRetries (policy, customBuckets) {
  if (Array.isArray(customBuckets) && customBuckets.length > 0) {
    return Math.max(1, ...customBuckets)
  }
  return Math.max(1, policy?.schedulingRetryCount || 0)
}

function readAnnotations (fn, suiteAnnotations) {
  const own = fn && typeof fn === 'function' ? fn[TEST_ANNOTATIONS_SYMBOL] : undefined
  const mustFail = Boolean(suiteAnnotations?.mustFail || own?.mustFail)
  const noAutoRetry = Boolean(suiteAnnotations?.noAutoRetry || own?.noAutoRetry)
  if (!mustFail && !noAutoRetry) return
  return { mustFail, noAutoRetry }
}

function getCurrentTestPath (api) {
  try {
    const state = api?.expect?.getState?.()
    if (state?.testPath) return state.testPath
  } catch {}
  return ''
}

function lookupTestManagement (config, suitePath, testName) {
  const suiteMap = config?.testManagementTests?.[suitePath]
  if (!suiteMap) return {}
  return suiteMap[testName] || {}
}

function isKnownTest (config, suitePath, testName) {
  const known = config?.knownTests?.[suitePath]
  if (!Array.isArray(known)) return false
  return known.includes(testName)
}

function isModifiedSuite (config, suitePath) {
  if (!config?.modifiedFiles) return false
  return Boolean(config.modifiedFiles[suitePath])
}

function getInspectorSession () {
  if (!IS_NODE_ENV) return Promise.resolve(null)
  if (!inspectorSessionPromise) {
    inspectorSessionPromise = (async () => {
      try {
        const inspector = await import('node:inspector/promises')
        const session = new inspector.Session()
        session.connect()
        await session.post('Profiler.enable')
        await session.post('Profiler.startPreciseCoverage', {
          callCount: false,
          detailed: false,
        })
        return session
      } catch {
        return null
      }
    })()
  }
  return inspectorSessionPromise
}

async function drainV8Coverage () {
  const session = await getInspectorSession()
  if (!session) return
  try {
    await session.post('Profiler.takePreciseCoverage')
  } catch {}
}

async function takeV8Coverage () {
  const session = await getInspectorSession()
  if (!session) return []
  try {
    const { result } = await session.post('Profiler.takePreciseCoverage')
    if (!Array.isArray(result)) return []
    const entries = []
    for (const script of result) {
      const url = script?.url
      // Skip Node builtins and external dependencies under `node_modules`, while retaining
      // compiled test bundles emitted under `.rstest-temp` or configured `output.distPath.root`
      // so the main process can map V8 offsets back to original repository sources via source maps.
      if (!url || url.startsWith('node:')) continue
      if (NODE_MODULES_RE.test(url) && !isCompiledOutputUrl(url)) continue
      const offsets = new Set()
      if (Array.isArray(script.functions)) {
        for (const fn of script.functions) {
          if (!Array.isArray(fn.ranges)) continue
          for (const range of fn.ranges) {
            if (range.count > 0 && typeof range.startOffset === 'number') {
              offsets.add(range.startOffset)
            }
          }
        }
      }
      if (offsets.size > 0) {
        entries.push({ url, offsets: [...offsets] })
      }
    }
    return entries
  } catch {
    return []
  }
}

function preserveFnSignature (wrappedFn, originalFn) {
  if (typeof originalFn !== 'function') return wrappedFn
  const sourceFn = originalFn[TEST_ANNOTATIONS_SYMBOL]?.source || originalFn
  try {
    const props = {
      toString: {
        configurable: true,
        value: () => {
          try {
            return sourceFn.toString()
          } catch {
            return Function.prototype.toString.call(sourceFn)
          }
        },
      },
      length: {
        configurable: true,
        value: sourceFn.length,
      },
    }
    if (sourceFn.name) {
      props.name = {
        configurable: true,
        value: sourceFn.name,
      }
    }
    Object.defineProperties(wrappedFn, props)
  } catch {}
  return wrappedFn
}

function extractTestArgs (args) {
  // Signatures supported by Rstest:
  // (name, fn?, timeout?)
  // (name, options, fn?)
  const name = args[0]
  let options
  let fn
  let extraTimeout
  let optionsIndex = -1
  let fnIndex = -1

  if (typeof args[1] === 'function') {
    fn = args[1]
    fnIndex = 1
    if (typeof args[2] === 'number') {
      extraTimeout = args[2]
    }
  } else if (args[1] !== null && typeof args[1] === 'object') {
    options = { ...args[1] }
    optionsIndex = 1
    if (typeof args[2] === 'function') {
      fn = args[2]
      fnIndex = 2
    }
  }

  return { name, options, fn, extraTimeout, optionsIndex, fnIndex }
}

function buildTestArgs (originalArgs, parsed, newOptions, newFn) {
  const result = [...originalArgs]
  if (parsed.optionsIndex !== -1) {
    result[parsed.optionsIndex] = newOptions
    if (parsed.fnIndex !== -1 && newFn) {
      result[parsed.fnIndex] = newFn
    }
    return result
  }
  if (newOptions) {
    const mergedOptions = parsed.extraTimeout !== undefined && newOptions.timeout === undefined
      ? { ...newOptions, timeout: parsed.extraTimeout }
      : newOptions
    return [parsed.name, mergedOptions, newFn || parsed.fn]
  }
  if (parsed.fnIndex !== -1 && newFn) {
    result[parsed.fnIndex] = newFn
  }
  return result
}

function getSuiteContextInfo (suiteStack) {
  const parentNames = []
  const afterEachScopes = []
  if (suiteStack.rootAfterEachFixtures) {
    afterEachScopes.push(suiteStack.rootAfterEachFixtures)
  }
  let retry
  let repeats
  let mustFail = false
  let noAutoRetry = false

  for (const entry of suiteStack) {
    if (entry.name) parentNames.push(entry.name)
    if (typeof entry.retry === 'number') retry = entry.retry
    if (typeof entry.repeats === 'number') repeats = entry.repeats
    if (entry.annotations?.mustFail) mustFail = true
    if (entry.annotations?.noAutoRetry) noAutoRetry = true
    if (!entry.afterEachFixtures) {
      entry.afterEachFixtures = new Set()
    }
    afterEachScopes.push(entry.afterEachFixtures)
  }

  return {
    parentNames,
    afterEachScopes,
    retry,
    repeats,
    annotations: mustFail || noAutoRetry ? { mustFail, noAutoRetry } : undefined,
  }
}

function isSkipError (err) {
  return Boolean(
    err &&
    typeof err === 'object' &&
    (err.name === 'TestSkipError' || err.constructor?.name === 'TestSkipError')
  )
}

function extractTaskFromContext (candidate) {
  if (
    candidate &&
    (typeof candidate === 'object' || typeof candidate === 'function') &&
    candidate.task &&
    typeof candidate.task === 'object'
  ) {
    return candidate.task
  }
  return null
}

function getActiveTask (args, contextArgIndex = 0) {
  if (typeof contextArgIndex === 'number' && contextArgIndex >= 0) {
    const task = extractTaskFromContext(args[contextArgIndex])
    if (task) return task
  }
  const firstTask = extractTaskFromContext(args[0])
  if (firstTask) return firstTask
  if (args.length > 1) {
    return extractTaskFromContext(args.at(-1))
  }
  return null
}

function getContextArg (args, contextArgIndex = 0) {
  if (typeof contextArgIndex === 'number' && contextArgIndex >= 0 && extractTaskFromContext(args[contextArgIndex])) {
    return args[contextArgIndex]
  }
  if (extractTaskFromContext(args[0])) return args[0]
  if (args.length > 1 && extractTaskFromContext(args.at(-1))) return args.at(-1)
  return null
}

function createPlanState (plan) {
  const planId = ++nextPlanId
  const state = {
    planId,
    plan,
    callIndex: 0,
    repeatIndex: 0,
    repeatFailIndex: 0,
    lastAttemptPassed: false,
    lastRunnerRetryCount: undefined,
    hasOnTestFailedHook: false,
    quarantinedTerminallyFailed: false,
    efdStopped: false,
    dynamicAtrStopped: false,
    determinedEfdRetries: undefined,
    efdAbortReason: undefined,
    determinedDynamicAtrRetries: undefined,
    savedDynamicAtrError: undefined,
    attempts: [],
    currentAttempt: null,
    currentContext: null,
    currentAttemptStartMono: undefined,
    currentAttemptStartTime: undefined,
    currentAttemptRecord: null,
    currentAttemptSuppressed: false,
    skipBodyForCurrentAttempt: false,
    skipHooksForCurrentAttempt: false,
  }
  planStatesById.set(planId, state)
  return state
}

function getPlanState (taskMeta) {
  const planId = taskMeta?.__ddTestOptPlanId
  if (typeof planId !== 'number') return null
  return planStatesById.get(planId) || null
}

function buildPlanMeta (plan, efdAbortReason) {
  return {
    mode: plan.mode,
    isNew: plan.isNew,
    hasDynamicName: plan.hasDynamicName,
    isModified: plan.isModified,
    isDisabled: plan.isDisabled,
    isQuarantined: plan.isQuarantined,
    isAttemptToFix: plan.isAttemptToFix,
    annotations: plan.annotations,
    ...(efdAbortReason === undefined ? undefined : { efdAbortReason }),
  }
}

function ensurePlanMeta (planState, taskMeta) {
  if (!taskMeta) return null
  taskMeta.__ddTestOptAttempts = planState.attempts
  taskMeta.__ddTestOptMeta = buildPlanMeta(planState.plan, planState.efdAbortReason)
  return taskMeta
}

const wrappedContextProxies = new WeakMap()
const wrappedContextProxySet = new WeakSet()

function wrapContextArg (ctx) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function') || wrappedContextProxySet.has(ctx)) {
    return ctx
  }
  const existing = wrappedContextProxies.get(ctx)
  if (existing) return existing
  if (typeof ctx.onTestFinished !== 'function') {
    return ctx
  }
  const proxy = new Proxy(ctx, {
    get (target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop === 'onTestFinished' && typeof value === 'function') {
        const desc = Object.getOwnPropertyDescriptor(target, prop)
        if (desc && !desc.configurable && 'value' in desc && !desc.writable) {
          return value
        }
        return wrapLifecycleHook(value, false)
      }
      return value
    },
  })
  wrappedContextProxies.set(ctx, proxy)
  wrappedContextProxySet.add(proxy)
  return proxy
}

function wrapContextArgs (args, contextArgIndex = 0) {
  if (!Array.isArray(args) || args.length === 0) return args
  let targetIdx = -1
  if (typeof contextArgIndex === 'number' && contextArgIndex >= 0 && extractTaskFromContext(args[contextArgIndex])) {
    targetIdx = contextArgIndex
  } else if (extractTaskFromContext(args[0])) {
    targetIdx = 0
  } else if (args.length > 1 && extractTaskFromContext(args.at(-1))) {
    targetIdx = args.length - 1
  }
  if (targetIdx === -1) return args
  const wrapped = wrapContextArg(args[targetIdx])
  if (wrapped === args[targetIdx]) return args
  const nextArgs = [...args]
  nextArgs[targetIdx] = wrapped
  return nextArgs
}

function getOrAssignAttemptIdx (planState, attempt) {
  if (attempt.attemptIdx === undefined) {
    attempt.attemptIdx = planState.callIndex++
  }
  return attempt.attemptIdx
}

function serializedErrorsMatch (a, b) {
  if (!a || !b) return false
  const msgA = typeof a.message === 'string' ? a.message : ''
  const msgB = typeof b.message === 'string' ? b.message : ''
  if (!msgA || !msgB || msgA !== msgB) return false
  const nameA = typeof a.name === 'string' ? a.name : ''
  const nameB = typeof b.name === 'string' ? b.name : ''
  return !nameA || !nameB || nameA === nameB
}

function recordFailedAttemptFromRunner (planState, attempt, task, taskMeta, runnerErrors) {
  if (!planState || !attempt || attempt.shortCircuit) return
  const errors = Array.isArray(runnerErrors) ? runnerErrors : []
  const firstErr = errors[0]
  const errorCount = errors.length > 0 ? errors.length : undefined
  if (attempt.record) {
    if (attempt.record.status !== 'fail') {
      attempt.record.status = 'fail'
      attempt.record.error = firstErr ? serializeError(firstErr) : serializeError(new Error('Test failed'))
      attempt.record.finishTime = Math.round(INIT_WALL_MS + getMonotonicMs())
      planState.lastAttemptPassed = false
      if (taskMeta && planState.plan.mode === 'atf') {
        taskMeta.__ddTestOptAtfPassed = false
      }
      if (errorCount !== undefined) {
        attempt.record.errorCount = errorCount
        attempt.record.errorOffset = 0
      }
    } else if (errorCount !== undefined) {
      let matchedIdx = -1
      for (let i = 0; i < errors.length; i++) {
        if (serializedErrorsMatch(attempt.record.error, serializeError(errors[i]))) {
          matchedIdx = i
          break
        }
      }
      if (matchedIdx === -1) {
        delete attempt.record.errorCount
        delete attempt.record.errorOffset
      } else {
        attempt.record.errorCount = errorCount
        attempt.record.errorOffset = matchedIdx
      }
    }
    if (!attempt.record.hasOnTestFailedHook && attempt.hasOnTestFailedHook) {
      attempt.record.hasOnTestFailedHook = true
    }
    ensurePlanMeta(planState, taskMeta)
    return
  }
  if (planState.currentAttempt !== attempt) return
  const finishMono = getMonotonicMs()
  const finishTime = Math.round(INIT_WALL_MS + finishMono)
  const durationMs = Math.max(0, Math.round(finishMono - attempt.startMono))
  const attemptIdx = getOrAssignAttemptIdx(planState, attempt)
  const effectiveError = firstErr || new Error('Test failed')
  const record = {
    startTime: attempt.startTime,
    finishTime,
    status: 'fail',
    error: serializeError(effectiveError),
    errorCount,
    errorOffset: errorCount === undefined ? undefined : 0,
    retryIndex: attemptIdx,
    runnerRetryCount: attempt.runnerRetryCount,
    repeatIndex: attempt.repeatIndex,
    hasOnTestFailedHook: attempt.hasOnTestFailedHook,
    retryReason: getRetryReasonForMode(planState.plan.mode, attemptIdx),
  }
  planState.attempts.push(record)
  attempt.record = record
  planState.currentAttemptRecord = record
  planState.lastAttemptPassed = false
  const { suppress } = evaluateAttemptOutcome(planState, task, taskMeta, {
    attemptIdx,
    durationMs,
    effectiveFailed: true,
    effectiveError,
  })
  if (suppress) {
    attempt.suppressed = true
    planState.currentAttemptSuppressed = true
  }
}

function beginAttemptIfNeeded (planState, contextArg, task, taskMeta) {
  if (contextArg && planState.currentAttempt && planState.currentAttempt.context === contextArg) {
    return planState.currentAttempt
  }
  const runnerRetryCount = Number.isInteger(task?.retryCount) ? task.retryCount : undefined
  if (
    planState.attempts.length > 0 &&
    (
      planState.lastAttemptPassed ||
      (
        runnerRetryCount !== undefined &&
        planState.lastRunnerRetryCount !== undefined &&
        runnerRetryCount <= planState.lastRunnerRetryCount
      )
    )
  ) {
    planState.repeatIndex++
  }
  const shortCircuit = shouldShortCircuitAttempt(planState, taskMeta)
  const mono = getMonotonicMs()
  const attempt = {
    context: contextArg || {},
    repeatIndex: planState.repeatIndex,
    runnerRetryCount,
    startMono: mono,
    startTime: Math.round(INIT_WALL_MS + mono),
    attemptIdx: undefined,
    record: null,
    suppressed: false,
    shortCircuit,
    skipBody: false,
    skipPendingSetupFixtures: false,
    failedFixtureNames: null,
    skipHooks: Boolean(shortCircuit),
    hasOnTestFailedHook: false,
  }
  planState.currentAttempt = attempt
  planState.currentContext = attempt.context
  planState.currentAttemptStartMono = attempt.startMono
  planState.currentAttemptStartTime = attempt.startTime
  planState.currentAttemptRecord = null
  planState.currentAttemptSuppressed = false
  planState.lastAttemptPassed = false
  planState.lastRunnerRetryCount = runnerRetryCount
  planState.hasOnTestFailedHook = false
  planState.skipBodyForCurrentAttempt = false
  planState.skipHooksForCurrentAttempt = attempt.skipHooks
  if (taskMeta) {
    taskMeta.__ddTestOptSkipCurrentAttemptHooks = attempt.skipHooks
  }
  if (typeof contextArg?.onTestFailed === 'function') {
    try {
      contextArg.onTestFailed((failedCtx) => {
        if (attempt.shortCircuit) return
        if (planState.currentAttempt === attempt) {
          planState.lastAttemptPassed = false
        }
        recordFailedAttemptFromRunner(planState, attempt, task, taskMeta, failedCtx?.task?.result?.errors)
      })
      attempt.hasOnTestFailedHook = true
      planState.hasOnTestFailedHook = true
    } catch {}
  }
  return attempt
}

function getRetryReasonForMode (mode, attemptIdx) {
  if (attemptIdx <= 0) return
  if (mode === 'atf') return 'attempt_to_fix'
  if (mode === 'efd') return 'early_flake_detection'
  if (mode === 'atr') return 'auto_test_retry'
  return 'external'
}

function shouldShortCircuitAttempt (planState, taskMeta) {
  const { plan } = planState
  if (planState.skipError) {
    return 'rethrow-skip'
  }
  if (plan.mode === 'normal' && planState.quarantinedTerminallyFailed) {
    return 'suppress'
  }
  if (
    plan.mode === 'efd' &&
    planState.determinedEfdRetries !== undefined &&
    (
      planState.callIndex > planState.determinedEfdRetries ||
      planState.efdStopped ||
      taskMeta?.__ddTestOptStopAfterCurrentAttempt
    )
  ) {
    return 'suppress'
  }
  if (
    plan.mode === 'atr' &&
    plan.isDynamicAtrEnabled &&
    planState.determinedDynamicAtrRetries !== undefined &&
    (
      planState.callIndex > planState.determinedDynamicAtrRetries ||
      planState.dynamicAtrStopped ||
      taskMeta?.__ddTestOptStopAfterCurrentAttempt
    )
  ) {
    if (plan.isQuarantined && !plan.annotations?.mustFail) {
      return 'suppress-quarantined'
    }
    return 'rethrow-dynamic-atr'
  }
  if (plan.mode === 'atr' && planState.quarantinedTerminallyFailed) {
    return 'suppress-quarantined'
  }
  return null
}

function evaluateAttemptOutcome (
  planState,
  task,
  taskMeta,
  { attemptIdx, durationMs, effectiveFailed, effectiveError, isFromAfterEach = false }
) {
  const {
    mode,
    isQuarantined,
    annotations,
    efdPolicy,
    dynamicAtrBuckets,
    isDynamicAtrEnabled,
    effectiveMaxRetries,
    attemptToFixRetries,
    nativeRetryCount,
  } = planState.plan

  if (mode === 'efd') {
    if (attemptIdx === 0 && planState.determinedEfdRetries === undefined) {
      planState.determinedEfdRetries = getEfdRetryCount(durationMs, efdPolicy)
      if (planState.determinedEfdRetries === 0) {
        planState.efdAbortReason = 'slow'
      }
    }
    if (planState.determinedEfdRetries !== undefined && attemptIdx >= planState.determinedEfdRetries) {
      planState.efdStopped = true
      if (taskMeta) {
        taskMeta.__ddTestOptStopAfterCurrentAttempt = true
      }
    }
    ensurePlanMeta(planState, taskMeta)

    const shouldPassToRunner = isFromAfterEach
      ? attemptIdx < planState.determinedEfdRetries || Boolean(isQuarantined && !annotations?.mustFail)
      : (
          attemptIdx < planState.determinedEfdRetries ||
          planState.attempts.some(a => a.status === 'pass') ||
          Boolean(isQuarantined && !annotations?.mustFail)
        )

    if (shouldPassToRunner) {
      if (
        attemptIdx >= planState.determinedEfdRetries &&
        (!planState.attempts.some(a => a.status === 'pass') || isFromAfterEach) &&
        isQuarantined &&
        !annotations?.mustFail &&
        taskMeta
      ) {
        taskMeta.__ddTestOptQuarantinedFailed = true
      }
      return { suppress: true }
    }
    return { suppress: false }
  }

  if (mode === 'atf') {
    const totalPlanned = 1 + (attemptToFixRetries || 0)
    const isLastAtf = effectiveFailed || attemptIdx + 1 >= totalPlanned
    if (isLastAtf && taskMeta) {
      taskMeta.__ddTestOptAtfPassed = !effectiveFailed && planState.attempts.every(a => a.status === 'pass')
    }
    ensurePlanMeta(planState, taskMeta)
    return { suppress: false }
  }

  if (mode === 'atr') {
    if (planState.determinedDynamicAtrRetries === undefined && effectiveFailed && isDynamicAtrEnabled) {
      planState.determinedDynamicAtrRetries = getDynamicAtrRetryCount(durationMs, efdPolicy, dynamicAtrBuckets)
    }
    const budget = isDynamicAtrEnabled && planState.determinedDynamicAtrRetries !== undefined
      ? planState.determinedDynamicAtrRetries
      : effectiveMaxRetries
    ensurePlanMeta(planState, taskMeta)

    if (effectiveFailed) {
      planState.savedDynamicAtrError = effectiveError
      const runnerRetryIndex = task?.retryCount
      const effectiveRetryIdx = Number.isInteger(runnerRetryIndex)
        ? Math.max(attemptIdx, runnerRetryIndex)
        : attemptIdx
      if (
        isDynamicAtrEnabled &&
        planState.determinedDynamicAtrRetries !== undefined &&
        effectiveRetryIdx >= budget
      ) {
        planState.dynamicAtrStopped = true
        if (taskMeta) {
          taskMeta.__ddTestOptStopAfterCurrentAttempt = true
        }
      }
      if (effectiveRetryIdx >= budget && isQuarantined && !annotations?.mustFail) {
        planState.quarantinedTerminallyFailed = true
        if (taskMeta) {
          taskMeta.__ddTestOptQuarantinedFailed = true
          taskMeta.__ddTestOptStopAfterCurrentAttempt = true
        }
        return { suppress: true }
      }
    }
    return { suppress: false }
  }

  // Normal or native retries (with optional quarantine suppression).
  // Prefer Rstest's per-repeat `task.retryCount` (which advances even when a hook such as
  // `afterEach` fails after a passing body) and fall back to our per-repeat body failure count.
  ensurePlanMeta(planState, taskMeta)
  if (effectiveFailed) {
    const runnerRetryIndex = task?.retryCount
    const callbackFailIndex = planState.repeatFailIndex++
    const failIdx = Number.isInteger(runnerRetryIndex) ? runnerRetryIndex : callbackFailIndex
    if (isQuarantined && !annotations?.mustFail) {
      const nativeBudget = typeof nativeRetryCount === 'number' && nativeRetryCount > 0 ? nativeRetryCount : 0
      if (failIdx >= nativeBudget) {
        planState.quarantinedTerminallyFailed = true
        if (taskMeta) {
          taskMeta.__ddTestOptQuarantinedFailed = true
          taskMeta.__ddTestOptStopAfterCurrentAttempt = true
        }
        return { suppress: true }
      }
    }
  } else {
    planState.repeatFailIndex = 0
  }
  return { suppress: false }
}

function createWrappedTestFn (originalFn, planState, wrapperOptions = {}) {
  const {
    contextArgIndex = 0,
    signatureSourceFn = originalFn,
  } = wrapperOptions
  const { mode, isFails } = planState.plan

  const wrapped = async function (...args) {
    const task = getActiveTask(args, contextArgIndex)
    const taskMeta = task && task.meta && typeof task.meta === 'object' ? task.meta : null
    const contextArg = getContextArg(args, contextArgIndex)
    const attempt = beginAttemptIfNeeded(planState, contextArg, task, taskMeta)

    const shortCircuit = attempt.shortCircuit
    if (shortCircuit) {
      attempt.skipHooks = true
      planState.skipHooksForCurrentAttempt = true
      if (taskMeta) taskMeta.__ddTestOptSkipCurrentAttemptHooks = true
      ensurePlanMeta(planState, taskMeta)
      if (shortCircuit === 'rethrow-skip') {
        throw planState.skipError
      }
      if (shortCircuit === 'suppress-quarantined') {
        if (taskMeta) taskMeta.__ddTestOptQuarantinedFailed = true
        if (isFails) {
          throw new Error('__dd_rstest_fails_pass__')
        }
        return
      }
      if (shortCircuit === 'rethrow-dynamic-atr') {
        if (isFails) {
          return
        }
        throw planState.savedDynamicAtrError
      }
      if (isFails) {
        throw new Error('__dd_rstest_fails_pass__')
      }
      return
    }

    // If a per-test `beforeEach` already failed and suppressed this attempt (e.g. quarantine
    // or EFD continuation), skip the test body without recording a duplicate attempt.
    if (attempt.skipBody) {
      attempt.skipPendingSetupFixtures = false
      ensurePlanMeta(planState, taskMeta)
      if (isFails) {
        throw new Error('__dd_rstest_fails_pass__')
      }
      return
    }

    const attemptIdx = getOrAssignAttemptIdx(planState, attempt)

    const bodyStartMono = getMonotonicMs()
    const attemptStartMono = attempt.startMono ?? bodyStartMono
    const startTime = Math.round(INIT_WALL_MS + bodyStartMono)
    let thrownError
    let didThrow = false
    let didSkip = false

    try {
      await originalFn.apply(this, wrapContextArgs(args, contextArgIndex))
    } catch (err) {
      if (isSkipError(err)) {
        didSkip = true
      } else {
        didThrow = true
      }
      thrownError = err
    }

    // A body can settle after the runner recorded its timeout or started the next attempt.
    if (planState.currentAttempt !== attempt || attempt.record) {
      if (didThrow || didSkip) throw thrownError
      return
    }

    const finishMono = getMonotonicMs()
    const finishTime = Math.round(INIT_WALL_MS + finishMono)
    const durationMs = Math.max(0, Math.round(finishMono - attemptStartMono))
    const runnerRetryCount = Number.isInteger(task?.retryCount) ? task.retryCount : attempt.runnerRetryCount

    if (didSkip) {
      planState.repeatFailIndex = 0
      if (planState.plan.overrideRepeats !== undefined) {
        planState.skipError = thrownError
      }
      const skipRecord = {
        startTime,
        finishTime,
        status: 'skip',
        retryIndex: attemptIdx,
        runnerRetryCount,
        repeatIndex: attempt.repeatIndex,
      }
      planState.attempts.push(skipRecord)
      attempt.record = skipRecord
      planState.currentAttemptRecord = skipRecord
      ensurePlanMeta(planState, taskMeta)
      throw thrownError
    }

    // For `test.fails`, throwing is expected (pass) and not throwing is a failure.
    const effectiveFailed = isFails ? !didThrow : didThrow
    const effectiveError = effectiveFailed
      ? (didThrow ? thrownError : new Error('Expected test to fail, but it passed'))
      : undefined
    const retryReason = getRetryReasonForMode(mode, attemptIdx)

    const record = {
      startTime,
      finishTime,
      status: effectiveFailed ? 'fail' : 'pass',
      error: effectiveError ? serializeError(effectiveError) : undefined,
      retryIndex: attemptIdx,
      runnerRetryCount,
      repeatIndex: attempt.repeatIndex,
      hasOnTestFailedHook: attempt.hasOnTestFailedHook,
      retryReason,
    }
    planState.attempts.push(record)
    attempt.record = record
    planState.currentAttemptRecord = record
    if (!effectiveFailed) {
      planState.lastAttemptPassed = true
    }

    const { suppress } = evaluateAttemptOutcome(planState, task, taskMeta, {
      attemptIdx,
      durationMs,
      effectiveFailed,
      effectiveError,
    })

    if (suppress) {
      attempt.suppressed = true
      planState.currentAttemptSuppressed = true
      if (isFails) {
        throw new Error('__dd_rstest_fails_pass__')
      }
      return
    }

    if (didThrow) throw thrownError
  }

  return preserveFnSignature(wrapped, signatureSourceFn)
}

function getEffectiveProjectDefaults (api, config, testPath) {
  let retry = config.projectRetry ?? 0
  let repeats = config.projectRepeats ?? 0

  const defaults = Array.isArray(config.projectDefaults) ? config.projectDefaults : []
  let matchedProject = null

  const activeProjectIndex = globalThis[PROJECT_INDEX_SYMBOL]
  if (
    typeof activeProjectIndex === 'number' &&
    activeProjectIndex >= 0 &&
    activeProjectIndex < defaults.length
  ) {
    matchedProject = defaults[activeProjectIndex]
  } else if (defaults.length > 0 && testPath) {
    const normalizedPath = testPath.replaceAll('\\', '/')
    let bestLen = -1
    for (const proj of defaults) {
      if (!proj?.rootPath) continue
      const rootPrefix = proj.rootPath.endsWith('/') ? proj.rootPath : `${proj.rootPath}/`
      const isUnderRoot = normalizedPath === proj.rootPath || normalizedPath.startsWith(rootPrefix)
      if (isUnderRoot && proj.rootPath.length > bestLen) {
        matchedProject = proj
        bestLen = proj.rootPath.length
      }
    }
  }

  if (matchedProject) {
    if (typeof matchedProject.retry === 'number') retry = matchedProject.retry
    if (typeof matchedProject.repeats === 'number') repeats = matchedProject.repeats
  }

  try {
    const liveConfig = api?.rstest?.getConfig?.()
    if (typeof liveConfig?.retry === 'number') {
      retry = liveConfig.retry
    }
    if (typeof liveConfig?.repeats === 'number') {
      repeats = liveConfig.repeats
    }
  } catch {}

  return { retry, repeats }
}

function createTestPlan ({
  api,
  config,
  testPath,
  suitePath,
  testName,
  options,
  fn,
  suiteInfo,
  isFails,
  fixtureDeps,
}) {
  const annotations = readAnnotations(fn, suiteInfo.annotations)
  const tmInfo = lookupTestManagement(config, suitePath, testName)
  const isAttemptToFix = Boolean(
    config.isTestManagementTestsEnabled && tmInfo.isAttemptToFix && !annotations?.noAutoRetry
  )
  const isQuarantined = Boolean(config.isTestManagementTestsEnabled && tmInfo.isQuarantined)
  const isDisabled = Boolean(config.isTestManagementTestsEnabled && tmInfo.isDisabled)

  const hasKnownTestsData = Boolean(config.isKnownTestsEnabled && config.knownTests)
  const isNew = hasKnownTestsData && !isKnownTest(config, suitePath, testName)
  const hasDynamicName = isNew && (
    DYNAMIC_NAME_LEADING_DIGIT_RE.test(testName) || DYNAMIC_NAME_FOUR_DIGITS_RE.test(testName)
  )
  const isModified = Boolean(config.isImpactedTestsEnabled && isModifiedSuite(config, suitePath))

  const projectDefaults = getEffectiveProjectDefaults(api, config, testPath)
  const explicitRetry = typeof options?.retry === 'number' ? options.retry : undefined
  const nativeRetryCount = explicitRetry ?? suiteInfo.retry ?? projectDefaults.retry
  const hasNativeRetry = nativeRetryCount > 0

  const explicitRepeats = typeof options?.repeats === 'number' ? options.repeats : undefined
  const nativeRepeats = explicitRepeats ?? suiteInfo.repeats ?? projectDefaults.repeats
  const hasNativeRepeats = nativeRepeats > 0

  const mustFail = Boolean(annotations?.mustFail)
  const noAutoRetry = Boolean(annotations?.noAutoRetry)

  // Priority order matches Datadog Test Optimization specifications:
  // 1. Disabled (unless ATF or mustFail)
  // 2. Attempt to Fix (ATF)
  // 3. Early Flake Detection (EFD)
  // 4. Auto Test Retries (ATR)
  // 5. Normal / Native retries
  if (isDisabled && !isAttemptToFix && !mustFail) {
    return {
      mode: 'disabled',
      isDisabled: true,
      isQuarantined,
      isAttemptToFix: false,
      isNew,
      hasDynamicName,
      isModified,
      annotations,
      isFails,
    }
  }

  if (isAttemptToFix) {
    const attemptToFixRetries = Math.max(0, Number(config.attemptToFixRetries) || 0)
    return {
      mode: 'atf',
      isDisabled,
      isQuarantined,
      isAttemptToFix: true,
      isNew,
      hasDynamicName,
      isModified,
      annotations,
      isFails,
      attemptToFixRetries,
      overrideRetry: 0,
      overrideRepeats: attemptToFixRetries,
    }
  }

  const efdSchedulingCount = config.earlyFlakeDetectionRetryPolicy?.schedulingRetryCount || 0
  if (
    config.isEarlyFlakeDetectionEnabled &&
    !config.isEarlyFlakeDetectionFaulty &&
    (isNew || isModified) &&
    !hasDynamicName &&
    !hasNativeRetry &&
    !hasNativeRepeats &&
    !noAutoRetry &&
    efdSchedulingCount > 0
  ) {
    return {
      mode: 'efd',
      isDisabled,
      isQuarantined,
      isAttemptToFix: false,
      isNew,
      hasDynamicName,
      isModified,
      annotations,
      isFails,
      afterEachScopes: suiteInfo.afterEachScopes,
      fixtureDeps,
      efdPolicy: config.earlyFlakeDetectionRetryPolicy,
      overrideRetry: 0,
      overrideRepeats: efdSchedulingCount,
    }
  }

  const maxAtrRetries = config.isDynamicAtrEnabled
    ? getMaxDynamicAtrRetries(config.earlyFlakeDetectionRetryPolicy, config.dynamicAtrBuckets)
    : (config.flakyTestRetriesCount || 0)

  if (
    config.isFlakyTestRetriesEnabled &&
    !hasNativeRetry &&
    !hasNativeRepeats &&
    !noAutoRetry &&
    maxAtrRetries > 0
  ) {
    return {
      mode: 'atr',
      isDisabled,
      isQuarantined,
      isAttemptToFix: false,
      isNew,
      hasDynamicName,
      isModified,
      annotations,
      isFails,
      efdPolicy: config.earlyFlakeDetectionRetryPolicy,
      dynamicAtrBuckets: config.dynamicAtrBuckets,
      isDynamicAtrEnabled: Boolean(config.isDynamicAtrEnabled),
      effectiveMaxRetries: maxAtrRetries,
      overrideRetry: maxAtrRetries,
    }
  }

  return {
    mode: 'normal',
    isDisabled,
    isQuarantined,
    isAttemptToFix: false,
    isNew,
    hasDynamicName,
    isModified,
    annotations,
    isFails,
    nativeRetryCount,
  }
}

function isTemplateStringsArray (value) {
  return Array.isArray(value) && 'raw' in value && Array.isArray(value.raw)
}

function parseTemplateTable (strings, ...expressions) {
  const raw = strings.join('\0')
  const lines = raw.split('\n').filter(line => line.trim())
  if (lines.length === 0) return []
  const headers = lines[0].split('|').map(h => h.trim()).filter(Boolean)
  if (headers.length === 0) return []
  const result = []
  for (let i = 0; i < expressions.length; i += headers.length) {
    const row = {}
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = expressions[i + j]
    }
    result.push(row)
  }
  return result
}

function normalizeCasesArg (caseArgs) {
  if (isTemplateStringsArray(caseArgs[0])) {
    return parseTemplateTable(caseArgs[0], ...caseArgs.slice(1))
  }
  return Array.isArray(caseArgs[0]) ? caseArgs[0] : null
}

function resolveEachArgs (cases) {
  const rows = [...cases]
  return rows.every(Array.isArray) ? rows : rows.map(row => [row])
}

function normalizeTaskName (name) {
  if (typeof name === 'string') return name
  if (typeof name === 'function') return name.name || '<anonymous>'
  return null
}

function replaceIndexSpecifiers (template, index) {
  if (typeof template !== 'string') return template
  if (!template.includes('%#') && !template.includes('%$')) return template
  return template
    .replaceAll('%%', '__dd_rstest_escaped_pct__')
    .replaceAll('%#', String(index))
    .replaceAll('%$', String(index + 1))
    .replaceAll('__dd_rstest_escaped_pct__', '%%')
}

function formatParameterizedValue (spec, val, legacy = usesLegacyFormatName) {
  if (spec === 'c') return legacy ? String(val) : ''
  if (spec === 'j') {
    try {
      return JSON.stringify(val)
    } catch {
      return '[Circular]'
    }
  }
  if (spec === 's') {
    if (legacy || Array.isArray(val)) return String(val)
    if (val && typeof val === 'object' && nodeUtilFormat) {
      try {
        return nodeUtilFormat('%s', val)
      } catch {}
    }
    return String(val)
  }
  if (spec === 'o' || spec === 'O') {
    if (legacy) return String(val)
    if (nodeUtilFormat) {
      try {
        return nodeUtilFormat(`%${spec}`, val)
      } catch {}
    }
    if (typeof val === 'string') return `'${val}'`
    if (val && typeof val === 'object') {
      try {
        return JSON.stringify(val)
      } catch {
        return String(val)
      }
    }
    return String(val)
  }
  if (spec === 'i') {
    if (typeof val === 'symbol') return 'NaN'
    return typeof val === 'bigint' ? `${val}n` : String(Number.parseInt(String(val), 10))
  }
  if (spec === 'f') {
    if (typeof val === 'symbol') return 'NaN'
    return String(Number.parseFloat(String(val)))
  }
  if (spec === 'd') {
    if (typeof val === 'symbol') return 'NaN'
    if (typeof val === 'bigint') return `${val}n`
    try {
      return String(Number(val))
    } catch {
      return 'NaN'
    }
  }
  return String(val)
}

function formatParameterizedTestName (template, param, index) {
  if (typeof template !== 'string') {
    return normalizeTaskName(template) ?? String(template)
  }
  const templateWithIndex = replaceIndexSpecifiers(template, index)
  const isArrayRow = Array.isArray(param)
  const values = isArrayRow ? param : [param]
  let argIdx = 0
  const placeholders = /%([%sdifjoOc])|\$([A-Za-z0-9_$]+(?:\.[A-Za-z0-9_$]+)*)/g
  let title = ''
  let start = 0
  let match = placeholders.exec(templateWithIndex)
  while (match) {
    const [full, spec, keyPath] = match
    title += templateWithIndex.slice(start, match.index)
    if (spec !== undefined) {
      if (spec === '%') {
        title += '%'
      } else if (argIdx < values.length) {
        title += formatParameterizedValue(spec, values[argIdx++])
      } else {
        title += full
      }
    } else if (isArrayRow) {
      title += full
    } else {
      let current = param
      let found = true
      for (const segment of keyPath.split('.')) {
        if (
          current !== null &&
          current !== undefined &&
          typeof current === 'object' &&
          Object.hasOwn(current, segment)
        ) {
          current = current[segment]
        } else {
          found = false
          break
        }
      }
      if (usesLegacyFormatName) {
        title += String(found && current !== null ? current : undefined)
      } else {
        title += String(found ? current : undefined)
      }
    }
    start = placeholders.lastIndex
    match = placeholders.exec(templateWithIndex)
  }
  return title + templateWithIndex.slice(start)
}

function captureDeclarationLine (testPath) {
  if (!testPath) return
  const normalizedTestPath = testPath.replaceAll('\\', '/')
  const stack = new Error('dd-trace:location').stack
  if (Array.isArray(stack)) {
    for (const frame of stack) {
      const fileName = typeof frame?.getFileName === 'function' ? frame.getFileName() : undefined
      if (typeof fileName !== 'string' || !fileName.replaceAll('\\', '/').includes(normalizedTestPath)) continue
      const lineNum = typeof frame.getLineNumber === 'function' ? frame.getLineNumber() : undefined
      if (typeof lineNum === 'number' && lineNum > 0) return lineNum
    }
    return
  }
  if (typeof stack !== 'string') return
  for (const rawLine of stack.split('\n')) {
    const normalized = rawLine.replaceAll('\\', '/')
    if (!normalized.includes(normalizedTestPath)) continue
    const idx = normalized.indexOf(normalizedTestPath)
    const after = normalized.slice(idx + normalizedTestPath.length)
    const match = /^:(\d+)(?::\d+)?/.exec(after)
    if (match) {
      const lineNum = Number.parseInt(match[1], 10)
      if (lineNum > 0) return lineNum
    }
  }
}

function attachStartLineMeta (options, startLine, planId, plan) {
  const hasLine = Boolean(startLine && startLine > 0)
  const hasPlanId = typeof planId === 'number'
  const hasPlan = Boolean(plan)
  if (!hasLine && !hasPlanId && !hasPlan) return options
  return {
    ...options,
    meta: {
      ...options?.meta,
      ...(hasLine ? { __ddTestOptStartLine: startLine } : undefined),
      ...(hasPlanId ? { __ddTestOptPlanId: planId } : undefined),
      ...(hasPlan ? { __ddTestOptMeta: buildPlanMeta(plan) } : undefined),
    },
  }
}

function createDisabledOptions (options, plan, startLine) {
  return {
    ...options,
    meta: {
      ...options?.meta,
      ...(startLine && startLine > 0 ? { __ddTestOptStartLine: startLine } : undefined),
      __ddTestOptDisabled: true,
      __ddTestOptMeta: {
        mode: 'disabled',
        isDisabled: true,
        isNew: plan.isNew,
        hasDynamicName: plan.hasDynamicName,
        isModified: plan.isModified,
        isQuarantined: plan.isQuarantined,
        isAttemptToFix: false,
        annotations: plan.annotations,
      },
    },
  }
}

function buildPlanOptions (options, plan, startLine, planId) {
  const withLine = attachStartLineMeta(options, startLine, planId, plan)
  if (plan.overrideRetry === undefined && plan.overrideRepeats === undefined) {
    return withLine
  }
  const next = { ...withLine }
  if (plan.overrideRetry !== undefined) next.retry = plan.overrideRetry
  if (plan.overrideRepeats !== undefined) next.repeats = plan.overrideRepeats
  return next
}

function buildNamedTestArgs (originalArgs, parsed, nextName, newOptions, newFn) {
  const namedParsed = { ...parsed, name: nextName }
  const nextOriginal = [...originalArgs]
  nextOriginal[0] = nextName
  return buildTestArgs(nextOriginal, namedParsed, newOptions, newFn)
}

function createParameterizedRegistrar ({
  caseArgs,
  cases,
  origFn,
  origMethod,
  rawRegistrar,
  api,
  config,
  suiteStack,
  flags,
  isFor,
}) {
  let cachedRawRegistrar = rawRegistrar
  const getRawRegistrar = () => {
    if (cachedRawRegistrar === undefined && typeof origMethod === 'function') {
      cachedRawRegistrar = origMethod.apply(origFn, caseArgs)
    }
    return cachedRawRegistrar
  }

  const registrar = function (...regArgs) {
    if (flags.isSkip || flags.isTodo) {
      const raw = getRawRegistrar()
      return typeof raw === 'function' ? raw(...regArgs) : undefined
    }

    const parsed = extractTestArgs(regArgs)
    const normalizedName = normalizeTaskName(parsed.name)
    if (normalizedName === null || typeof parsed.fn !== 'function') {
      const raw = getRawRegistrar()
      return typeof raw === 'function' ? raw(...regArgs) : undefined
    }

    // If a custom registrar modifier had no corresponding callable on `origFn`, fall back
    // directly to the modified raw registrar while still preserving task metadata lookup.
    if (typeof origFn !== 'function' && typeof cachedRawRegistrar === 'function') {
      return cachedRawRegistrar(...regArgs)
    }

    const suiteInfo = getSuiteContextInfo(suiteStack)
    const testPath = getCurrentTestPath(api)
    const startLine = captureDeclarationLine(testPath)
    const suitePath = getRelativeSuitePath(testPath, config.repositoryRoot)
    const skipParent = typeof origFn.skip === 'function' ? origFn.skip : api.test.skip
    const skipForMethod = skipParent?.for
    const rows = [...cases]
    const argsByRow = isFor ? null : resolveEachArgs(rows)
    const passEachContext = !isFor && TEST_EACH_CONTEXT_SYMBOL in parsed.fn

    for (let i = 0; i < rows.length; i++) {
      const param = rows[i]
      const expandedName = formatParameterizedTestName(parsed.name, param, i)
      const fullTestName = suiteInfo.parentNames.length > 0
        ? `${suiteInfo.parentNames.join(' ')} ${expandedName}`
        : expandedName

      const plan = createTestPlan({
        api,
        config,
        testPath,
        suitePath,
        testName: fullTestName,
        options: parsed.options,
        fn: parsed.fn,
        suiteInfo,
        isFails: Boolean(flags.isFails),
        fixtureDeps: flags.fixtureDeps,
      })

      if (plan.mode === 'disabled') {
        const disabledOptions = createDisabledOptions(parsed.options, plan, startLine)
        if (isFor && typeof skipForMethod === 'function') {
          const nameWithIndex = replaceIndexSpecifiers(parsed.name, i)
          const singleArgs = buildNamedTestArgs(regArgs, parsed, nameWithIndex, disabledOptions, parsed.fn)
          const registerSkipped = skipForMethod.call(skipParent, [param])
          registerSkipped(...singleArgs)
        } else if (typeof skipParent === 'function') {
          const singleArgs = buildNamedTestArgs(regArgs, parsed, expandedName, disabledOptions, () => {})
          skipParent.apply(origFn, singleArgs)
        }
        continue
      }

      const planState = createPlanState(plan)
      const newOptions = buildPlanOptions(parsed.options, plan, startLine, planState.planId)

      if (isFor && typeof origMethod === 'function') {
        const nameWithIndex = replaceIndexSpecifiers(parsed.name, i)
        const wrappedFn = createWrappedTestFn(parsed.fn, planState, {
          contextArgIndex: 1,
          signatureSourceFn: parsed.fn,
        })
        const singleArgs = buildNamedTestArgs(regArgs, parsed, nameWithIndex, newOptions, wrappedFn)
        const registerCase = origMethod.call(origFn, [param])
        registerCase(...singleArgs)
      } else {
        const rowParams = isFor ? [param] : argsByRow[i]
        const rowFn = function (_context) {
          if (isFor) {
            return parsed.fn.call(this, param, _context)
          }
          return passEachContext
            ? parsed.fn.apply(this, [...rowParams, _context])
            : parsed.fn.apply(this, rowParams)
        }
        const wrappedFn = createWrappedTestFn(rowFn, planState, {
          contextArgIndex: 0,
          signatureSourceFn: rowFn,
        })
        const singleArgs = buildNamedTestArgs(regArgs, parsed, expandedName, newOptions, wrappedFn)
        origFn.apply(origFn, singleArgs)
      }
    }
  }

  return new Proxy(registrar, {
    get (target, prop) {
      if (prop === WRAPPED_SYMBOL) return true
      const raw = getRawRegistrar()
      if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) {
        return Reflect.get(target, prop)
      }
      const value = Reflect.get(raw, prop, raw)
      if (typeof value !== 'function') return value

      if (prop === 'skip' || prop === 'todo') {
        const nextOrigFn = typeof origFn?.[prop] === 'function' ? origFn[prop] : undefined
        const nextOrigMethod = nextOrigFn ? (isFor ? nextOrigFn.for : nextOrigFn.each) : undefined
        return createParameterizedRegistrar({
          caseArgs,
          cases,
          origFn: nextOrigFn,
          origMethod: nextOrigMethod,
          rawRegistrar: value,
          api,
          config,
          suiteStack,
          flags: { ...flags, isSkip: prop === 'skip', isTodo: prop === 'todo' },
          isFor,
        })
      }
      if (prop === 'fails') {
        const nextOrigFn = typeof origFn?.fails === 'function' ? origFn.fails : undefined
        const nextOrigMethod = nextOrigFn ? (isFor ? nextOrigFn.for : nextOrigFn.each) : undefined
        return createParameterizedRegistrar({
          caseArgs,
          cases,
          origFn: nextOrigFn,
          origMethod: nextOrigMethod,
          rawRegistrar: value,
          api,
          config,
          suiteStack,
          flags: { ...flags, isFails: true },
          isFor,
        })
      }
      if (prop === 'only' || prop === 'concurrent' || prop === 'sequential') {
        const nextOrigFn = typeof origFn?.[prop] === 'function' ? origFn[prop] : undefined
        const nextOrigMethod = nextOrigFn ? (isFor ? nextOrigFn.for : nextOrigFn.each) : undefined
        return createParameterizedRegistrar({
          caseArgs,
          cases,
          origFn: nextOrigFn,
          origMethod: nextOrigMethod,
          rawRegistrar: value,
          api,
          config,
          suiteStack,
          flags,
          isFor,
        })
      }
      if (prop === 'runIf' || prop === 'skipIf') {
        return (...modArgs) => {
          const derivedRaw = value.apply(raw, modArgs)
          const nextOrigFn = typeof origFn?.[prop] === 'function' ? origFn[prop](...modArgs) : undefined
          const nextOrigMethod = nextOrigFn ? (isFor ? nextOrigFn.for : nextOrigFn.each) : undefined
          const nextIsSkip = prop === 'runIf'
            ? flags.isSkip || !modArgs[0]
            : flags.isSkip || Boolean(modArgs[0])
          return createParameterizedRegistrar({
            caseArgs,
            cases,
            origFn: nextOrigFn,
            origMethod: nextOrigMethod,
            rawRegistrar: derivedRaw,
            api,
            config,
            suiteStack,
            flags: { ...flags, isSkip: nextIsSkip },
            isFor,
          })
        }
      }
      return value.bind(raw)
    },
  })
}

function wrapParameterizedMethod (origMethod, origFn, api, config, suiteStack, flags, isFor) {
  return function (...caseArgs) {
    const cases = normalizeCasesArg(caseArgs)
    if (!cases || flags.isSkip || flags.isTodo) {
      return origMethod.apply(origFn, caseArgs)
    }

    return createParameterizedRegistrar({
      caseArgs,
      cases,
      origFn,
      origMethod,
      rawRegistrar: undefined,
      api,
      config,
      suiteStack,
      flags,
      isFor,
    })
  }
}

function extractFixtureDeps (fn) {
  if (typeof fn !== 'function') return null
  const source = fn.toString()
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .replaceAll(/\/\/[^\n]*/g, '')
    .trim()
  const arrowSingleParam = /^(?:async\s+)?([$A-Z_a-z][$\w]*)\s*=>/.exec(source)
  if (arrowSingleParam) return null
  const parenStart = source.indexOf('(')
  if (parenStart === -1) return null
  let depth = 0
  let parenEnd = -1
  for (let i = parenStart; i < source.length; i++) {
    const ch = source[i]
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) {
        parenEnd = i
        break
      }
    }
  }
  if (parenEnd === -1) return null
  const params = source.slice(parenStart + 1, parenEnd).trim()
  if (!params) return []
  if (!params.startsWith('{')) return null
  let braceDepth = 0
  let braceEnd = -1
  for (let i = 0; i < params.length; i++) {
    const ch = params[i]
    if (ch === '{') braceDepth++
    else if (ch === '}') {
      braceDepth--
      if (braceDepth === 0) {
        braceEnd = i
        break
      }
    }
  }
  if (braceEnd === -1) return null
  const inner = params.slice(1, braceEnd).trim()
  if (!inner) return []
  const deps = []
  let tokenStart = 0
  let nestedDepth = 0
  for (let i = 0; i <= inner.length; i++) {
    const ch = i < inner.length ? inner[i] : ','
    if (ch === '{' || ch === '[' || ch === '(') {
      nestedDepth++
      continue
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      nestedDepth--
      continue
    }
    if (ch === ',' && nestedDepth === 0) {
      const entry = inner.slice(tokenStart, i).trim()
      tokenStart = i + 1
      if (!entry) continue
      if (entry.startsWith('...')) return null
      const colonIdx = entry.indexOf(':')
      const eqIdx = entry.indexOf('=')
      let keyEnd = entry.length
      if (colonIdx !== -1 && colonIdx < keyEnd) keyEnd = colonIdx
      if (eqIdx !== -1 && eqIdx < keyEnd) keyEnd = eqIdx
      const rawKey = entry.slice(0, keyEnd).trim()
      const unquoted = (
        (rawKey.startsWith('\'') && rawKey.endsWith('\'')) ||
        (rawKey.startsWith('"') && rawKey.endsWith('"'))
      )
        ? rawKey.slice(1, -1)
        : rawKey
      if (unquoted) deps.push(unquoted)
    }
  }
  return deps
}

function isFixtureNeededByTeardown (planState, ownerAttempt, fixtureName) {
  if (!fixtureName) return false
  const directTeardown = new Set()
  if (Array.isArray(planState?.plan?.afterEachScopes)) {
    for (const scope of planState.plan.afterEachScopes) {
      for (const name of scope) {
        if (name === fixtureName) return true
        directTeardown.add(name)
      }
    }
  }
  if (ownerAttempt?.returnedCleanupFixtures) {
    for (const name of ownerAttempt.returnedCleanupFixtures) {
      if (name === fixtureName) return true
      directTeardown.add(name)
    }
  }
  if (directTeardown.size === 0) return false
  const fixtureDepsMap = planState?.plan?.fixtureDeps
  if (!fixtureDepsMap) return false
  const visited = new Set(directTeardown)
  const queue = [...directTeardown]
  while (queue.length > 0) {
    const current = queue.shift()
    const deps = fixtureDepsMap.get(current)
    if (!deps) continue
    for (const dep of deps) {
      if (dep === fixtureName) return true
      if (!visited.has(dep)) {
        visited.add(dep)
        queue.push(dep)
      }
    }
  }
  return false
}

function shouldBypassFixtureSetup (planState, ownerAttempt, fixtureDeps, fixtureName) {
  if (!ownerAttempt) return false
  if (ownerAttempt.shortCircuit || ownerAttempt.skipHooks) return true
  const dependsOnFailedFixture = Boolean(
    ownerAttempt.failedFixtureNames &&
    Array.isArray(fixtureDeps) &&
    fixtureDeps.some(dep => ownerAttempt.failedFixtureNames.has(dep))
  )
  if (dependsOnFailedFixture) {
    if (fixtureName) {
      if (!ownerAttempt.failedFixtureNames) {
        ownerAttempt.failedFixtureNames = new Set()
      }
      ownerAttempt.failedFixtureNames.add(fixtureName)
    }
    return true
  }
  return Boolean(
    ownerAttempt.skipPendingSetupFixtures && !isFixtureNeededByTeardown(planState, ownerAttempt, fixtureName)
  )
}

function handleFixtureError (planState, ownerAttempt, task, taskMeta, err, isCleanup, fixtureName) {
  if (isSkipError(err) || !planState) {
    throw err
  }
  const attempt = ownerAttempt || planState.currentAttempt
  if (!attempt) {
    throw err
  }
  // If a newer attempt has already started (e.g. a timed-out fixture rejected late after
  // a native retry began), keep the rejection bound to its original attempt and never mutate
  // the active attempt's record or retry counters.
  if (planState.currentAttempt !== attempt) {
    if (attempt.record && attempt.record.status !== 'fail') {
      attempt.record.status = 'fail'
      attempt.record.error = serializeError(err)
      attempt.record.finishTime = Math.round(INIT_WALL_MS + getMonotonicMs())
    }
    ensurePlanMeta(planState, taskMeta)
    if (attempt.suppressed) {
      return
    }
    throw err
  }
  if (isCleanup) {
    if (attempt.record && attempt.record.status === 'fail') {
      ensurePlanMeta(planState, taskMeta)
      if (attempt.suppressed || planState.quarantinedTerminallyFailed) {
        return
      }
      throw err
    }
    return handleAfterEachError(planState, attempt, task, taskMeta, err)
  }
  planState.lastAttemptPassed = false
  if (attempt.record) {
    ensurePlanMeta(planState, taskMeta)
    if (attempt.suppressed && attempt.skipBody) {
      if (fixtureName) {
        if (!attempt.failedFixtureNames) {
          attempt.failedFixtureNames = new Set()
        }
        attempt.failedFixtureNames.add(fixtureName)
      }
      return true
    }
    throw err
  }
  const finishMono = getMonotonicMs()
  const finishTime = Math.round(INIT_WALL_MS + finishMono)
  const durationMs = Math.max(0, Math.round(finishMono - attempt.startMono))
  const attemptIdx = getOrAssignAttemptIdx(planState, attempt)
  const record = {
    startTime: attempt.startTime,
    finishTime,
    status: 'fail',
    error: serializeError(err),
    retryIndex: attemptIdx,
    runnerRetryCount: attempt.runnerRetryCount,
    repeatIndex: attempt.repeatIndex,
    hasOnTestFailedHook: attempt.hasOnTestFailedHook,
    retryReason: getRetryReasonForMode(planState.plan.mode, attemptIdx),
  }
  planState.attempts.push(record)
  attempt.record = record
  planState.currentAttemptRecord = record
  const { suppress } = evaluateAttemptOutcome(planState, task, taskMeta, {
    attemptIdx,
    durationMs,
    effectiveFailed: true,
    effectiveError: err,
  })
  if (suppress) {
    attempt.suppressed = true
    planState.currentAttemptSuppressed = true
    const shouldSuppressInWorker = planState.plan.mode === 'efd' && (
      attemptIdx < planState.determinedEfdRetries ||
      planState.attempts.some(a => a.status === 'pass')
    )
    if (shouldSuppressInWorker) {
      attempt.skipBody = true
      attempt.skipPendingSetupFixtures = true
      if (fixtureName) {
        if (!attempt.failedFixtureNames) {
          attempt.failedFixtureNames = new Set()
        }
        attempt.failedFixtureNames.add(fixtureName)
      }
      planState.skipBodyForCurrentAttempt = true
      return true
    }
  }
  throw err
}

function recordFixtureDeps (fixtureDepsMap, fixtureName, fixtureDeps) {
  if (!fixtureDepsMap || !fixtureName) return
  if (Array.isArray(fixtureDeps)) {
    fixtureDepsMap.set(fixtureName, new Set(fixtureDeps))
  } else {
    fixtureDepsMap.delete(fixtureName)
  }
}

function wrapUseFixtureFn (fn, fixtureName, fixtureDepsMap = null) {
  if (typeof fn !== 'function' || fn[WRAPPED_SYMBOL]) return fn
  const fixtureDeps = extractFixtureDeps(fn)
  recordFixtureDeps(fixtureDepsMap, fixtureName, fixtureDeps)
  const wrapped = function (...args) {
    const contextArg = getContextArg(args, 0)
    const task = getActiveTask(args, 0)
    const taskMeta = task && task.meta && typeof task.meta === 'object' ? task.meta : null
    const planState = getPlanState(taskMeta)
    const ownerAttempt = planState ? beginAttemptIfNeeded(planState, contextArg, task, taskMeta) : null
    if (shouldBypassFixtureSetup(planState, ownerAttempt, fixtureDeps, fixtureName)) {
      const use = args[1]
      if (typeof use === 'function') {
        return use()
      }
      return
    }
    const baseArgs = wrapContextArgs(args, 0)
    let useCalled = false
    let callArgs = baseArgs
    if (typeof baseArgs[1] === 'function') {
      const origUse = baseArgs[1]
      callArgs = [...baseArgs]
      callArgs[1] = function wrappedFixtureUse (...useArgs) {
        useCalled = true
        return origUse.apply(this, useArgs)
      }
    }
    const onFixtureError = (err) => {
      const suppressed = handleFixtureError(planState, ownerAttempt, task, taskMeta, err, useCalled, fixtureName)
      if (suppressed && !useCalled && typeof baseArgs[1] === 'function') {
        return baseArgs[1]()
      }
    }
    let result
    try {
      result = fn.apply(this, callArgs)
    } catch (err) {
      return onFixtureError(err)
    }
    if (result && typeof result.then === 'function') {
      return result.then(undefined, onFixtureError)
    }
    return result
  }
  Object.defineProperty(wrapped, WRAPPED_SYMBOL, { value: true })
  return preserveFnSignature(wrapped, fn)
}

function wrapNamedFixtureFn (fn, fixtureName, fixtureDepsMap = null) {
  if (typeof fn !== 'function' || fn[WRAPPED_SYMBOL]) return fn
  const fixtureDeps = extractFixtureDeps(fn)
  recordFixtureDeps(fixtureDepsMap, fixtureName, fixtureDeps)
  const wrapped = function (...args) {
    const contextArg = getContextArg(args, 0)
    const task = getActiveTask(args, 0)
    const taskMeta = task && task.meta && typeof task.meta === 'object' ? task.meta : null
    const planState = getPlanState(taskMeta)
    const ownerAttempt = planState ? beginAttemptIfNeeded(planState, contextArg, task, taskMeta) : null
    if (shouldBypassFixtureSetup(planState, ownerAttempt, fixtureDeps, fixtureName)) {
      return
    }
    const baseArgs = wrapContextArgs(args, 0)
    let callArgs = baseArgs
    if (baseArgs[1] && typeof baseArgs[1].onCleanup === 'function') {
      const origHelpers = baseArgs[1]
      const origOnCleanup = origHelpers.onCleanup
      callArgs = [...baseArgs]
      callArgs[1] = {
        ...origHelpers,
        onCleanup: (cleanupFn) => {
          if (typeof cleanupFn !== 'function') {
            return origOnCleanup.call(origHelpers, cleanupFn)
          }
          return origOnCleanup.call(origHelpers, function wrappedFixtureCleanup (...cleanupArgs) {
            let cleanupRes
            try {
              cleanupRes = cleanupFn.apply(this, cleanupArgs)
            } catch (err) {
              return handleFixtureError(planState, ownerAttempt, task, taskMeta, err, true, fixtureName)
            }
            if (cleanupRes && typeof cleanupRes.then === 'function') {
              return cleanupRes.then(
                undefined,
                (err) => handleFixtureError(planState, ownerAttempt, task, taskMeta, err, true, fixtureName)
              )
            }
            return cleanupRes
          })
        },
      }
    }
    const onFixtureError = (err) => {
      handleFixtureError(planState, ownerAttempt, task, taskMeta, err, false, fixtureName)
    }
    let result
    try {
      result = fn.apply(this, callArgs)
    } catch (err) {
      return onFixtureError(err)
    }
    if (result && typeof result.then === 'function') {
      return result.then(undefined, onFixtureError)
    }
    return result
  }
  Object.defineProperty(wrapped, WRAPPED_SYMBOL, { value: true })
  return preserveFnSignature(wrapped, fn)
}

function wrapExtendFixtureArgs (modArgs, fixtureDepsMap = null) {
  if (modArgs.length === 2 && typeof modArgs[0] === 'string' && typeof modArgs[1] === 'function') {
    return [modArgs[0], wrapNamedFixtureFn(modArgs[1], modArgs[0], fixtureDepsMap)]
  }
  if (modArgs.length === 1 && modArgs[0] && typeof modArgs[0] === 'object' && !Array.isArray(modArgs[0])) {
    const fixtures = modArgs[0]
    const wrappedFixtures = {}
    for (const key of Object.keys(fixtures)) {
      const value = fixtures[key]
      if (typeof value === 'function') {
        wrappedFixtures[key] = wrapUseFixtureFn(value, key, fixtureDepsMap)
      } else if (
        Array.isArray(value) &&
        typeof value[0] === 'function' &&
        value[1]?.scope !== 'file' &&
        value[1]?.scope !== 'worker'
      ) {
        wrappedFixtures[key] = [wrapUseFixtureFn(value[0], key, fixtureDepsMap), ...value.slice(1)]
      } else {
        if (fixtureDepsMap) fixtureDepsMap.delete(key)
        wrappedFixtures[key] = value
      }
    }
    return [wrappedFixtures]
  }
  return modArgs
}

function wrapTestCallable (origFn, api, config, suiteStack, flags = {}, callReceiver = origFn) {
  if (typeof origFn !== 'function' || origFn[WRAPPED_SYMBOL]) return origFn

  const wrappedTest = function (...args) {
    const thisArg = this === wrappedTest ? callReceiver : this
    const parsed = extractTestArgs(args)
    const normalizedName = normalizeTaskName(parsed.name)
    if (flags.isSkip || flags.isTodo || normalizedName === null) {
      return origFn.apply(thisArg, args)
    }

    const suiteInfo = getSuiteContextInfo(suiteStack)
    const testPath = getCurrentTestPath(api)
    const startLine = captureDeclarationLine(testPath)
    const suitePath = getRelativeSuitePath(testPath, config.repositoryRoot)
    const fullTestName = suiteInfo.parentNames.length > 0
      ? `${suiteInfo.parentNames.join(' ')} ${normalizedName}`
      : normalizedName

    const plan = createTestPlan({
      api,
      config,
      testPath,
      suitePath,
      testName: fullTestName,
      options: parsed.options,
      fn: parsed.fn,
      suiteInfo,
      isFails: Boolean(flags.isFails),
      fixtureDeps: flags.fixtureDeps,
    })

    if (plan.mode === 'disabled') {
      const skipTarget = typeof origFn.skip === 'function' ? origFn.skip : api.test.skip
      const disabledOptions = createDisabledOptions(parsed.options, plan, startLine)
      return skipTarget.apply(thisArg, buildTestArgs(args, parsed, disabledOptions, parsed.fn))
    }

    if (typeof parsed.fn !== 'function') {
      return origFn.apply(thisArg, args)
    }

    const planState = createPlanState(plan)
    const wrappedFn = createWrappedTestFn(parsed.fn, planState)
    const newOptions = buildPlanOptions(parsed.options, plan, startLine, planState.planId)

    return origFn.apply(thisArg, buildTestArgs(args, parsed, newOptions, wrappedFn))
  }

  Object.defineProperty(wrappedTest, WRAPPED_SYMBOL, { value: true })

  return new Proxy(wrappedTest, {
    get (target, prop, receiver) {
      if (prop === WRAPPED_SYMBOL) return true
      const value = Reflect.get(origFn, prop, origFn)
      if (typeof value !== 'function') return value

      if (prop === 'skip' || prop === 'todo') {
        return wrapTestCallable(value, api, config, suiteStack, {
          ...flags,
          isSkip: prop === 'skip',
          isTodo: prop === 'todo',
        }, origFn)
      }
      if (prop === 'fails') {
        return wrapTestCallable(value, api, config, suiteStack, {
          ...flags,
          isFails: true,
        }, origFn)
      }
      if (prop === 'only' || prop === 'concurrent' || prop === 'sequential') {
        return wrapTestCallable(value, api, config, suiteStack, flags, origFn)
      }
      if (prop === 'extend') {
        return (...modArgs) => {
          const nextFixtureDeps = new Map(flags.fixtureDeps || undefined)
          const derived = value.apply(origFn, wrapExtendFixtureArgs(modArgs, nextFixtureDeps))
          return wrapTestCallable(derived, api, config, suiteStack, {
            ...flags,
            fixtureDeps: nextFixtureDeps,
          }, derived)
        }
      }
      if (prop === 'runIf' || prop === 'skipIf') {
        return (...modArgs) => {
          const derived = value.apply(origFn, modArgs)
          return wrapTestCallable(derived, api, config, suiteStack, flags, derived)
        }
      }
      if (prop === 'each' || prop === 'for') {
        return wrapParameterizedMethod(value, origFn, api, config, suiteStack, flags, prop === 'for')
      }
      return value.bind(origFn)
    },
  })
}

function createSuiteContextWrapper (fn, suiteStack, entries) {
  return function (...suiteArgs) {
    // Replace and restore the full enclosing suite chain captured at registration time so
    // nested `describe` callbacks collected lazily after their parent callback returns still
    // see the enclosing suite names, retry/repeats defaults, and annotations.
    const previous = [...suiteStack]
    suiteStack.length = 0
    suiteStack.push(...entries)
    let restored = false
    const restore = () => {
      if (!restored) {
        restored = true
        suiteStack.length = 0
        suiteStack.push(...previous)
      }
    }
    try {
      const result = fn.apply(this, suiteArgs)
      if (result && typeof result.then === 'function') {
        return result.finally(restore)
      }
      restore()
      return result
    } catch (err) {
      restore()
      throw err
    }
  }
}

function createParameterizedDescribeRegistrar ({
  caseArgs,
  cases,
  origDescribe,
  origMethod,
  rawRegistrar,
  suiteStack,
  flags,
  isFor,
}) {
  let cachedRawRegistrar = rawRegistrar
  const getRawRegistrar = () => {
    if (cachedRawRegistrar === undefined && typeof origMethod === 'function') {
      cachedRawRegistrar = origMethod.apply(origDescribe, caseArgs)
    }
    return cachedRawRegistrar
  }

  const registrar = function (...regArgs) {
    if (flags.isSkip || flags.isTodo) {
      const raw = getRawRegistrar()
      return typeof raw === 'function' ? raw(...regArgs) : undefined
    }

    const parsed = extractTestArgs(regArgs)
    const normalizedName = normalizeTaskName(parsed.name)
    if (normalizedName === null || typeof parsed.fn !== 'function') {
      const raw = getRawRegistrar()
      return typeof raw === 'function' ? raw(...regArgs) : undefined
    }

    if (typeof origDescribe !== 'function' && typeof cachedRawRegistrar === 'function') {
      return cachedRawRegistrar(...regArgs)
    }

    const annotations = readAnnotations(parsed.fn)
    const inheritedEntries = [...suiteStack]
    const rows = [...cases]
    const argsByRow = isFor ? null : resolveEachArgs(rows)

    for (let i = 0; i < rows.length; i++) {
      const param = rows[i]
      const expandedName = formatParameterizedTestName(parsed.name, param, i)
      const entry = {
        name: expandedName,
        retry: typeof parsed.options?.retry === 'number' ? parsed.options.retry : undefined,
        repeats: typeof parsed.options?.repeats === 'number' ? parsed.options.repeats : undefined,
        annotations,
      }
      const rowArgs = isFor ? [param] : argsByRow[i]
      const rowSuiteFn = function () {
        return parsed.fn.apply(this, rowArgs)
      }
      const wrappedSuiteFn = createSuiteContextWrapper(rowSuiteFn, suiteStack, [...inheritedEntries, entry])
      const singleArgs = buildNamedTestArgs(regArgs, parsed, expandedName, parsed.options, wrappedSuiteFn)
      origDescribe.apply(origDescribe, singleArgs)
    }
  }

  return new Proxy(registrar, {
    get (target, prop) {
      if (prop === WRAPPED_SYMBOL) return true
      const raw = getRawRegistrar()
      if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) {
        return Reflect.get(target, prop)
      }
      const value = Reflect.get(raw, prop, raw)
      if (typeof value !== 'function') return value

      if (prop === 'skip' || prop === 'todo') {
        const nextOrig = typeof origDescribe?.[prop] === 'function' ? origDescribe[prop] : undefined
        const nextMethod = nextOrig ? (isFor ? nextOrig.for : nextOrig.each) : undefined
        return createParameterizedDescribeRegistrar({
          caseArgs,
          cases,
          origDescribe: nextOrig,
          origMethod: nextMethod,
          rawRegistrar: value,
          suiteStack,
          flags: { ...flags, isSkip: prop === 'skip', isTodo: prop === 'todo' },
          isFor,
        })
      }
      if (prop === 'only' || prop === 'concurrent' || prop === 'sequential') {
        const nextOrig = typeof origDescribe?.[prop] === 'function' ? origDescribe[prop] : undefined
        const nextMethod = nextOrig ? (isFor ? nextOrig.for : nextOrig.each) : undefined
        return createParameterizedDescribeRegistrar({
          caseArgs,
          cases,
          origDescribe: nextOrig,
          origMethod: nextMethod,
          rawRegistrar: value,
          suiteStack,
          flags,
          isFor,
        })
      }
      if (prop === 'runIf' || prop === 'skipIf') {
        return (...modArgs) => {
          const derivedRaw = value.apply(raw, modArgs)
          const nextOrig = typeof origDescribe?.[prop] === 'function' ? origDescribe[prop](...modArgs) : undefined
          const nextMethod = nextOrig ? (isFor ? nextOrig.for : nextOrig.each) : undefined
          const nextIsSkip = prop === 'runIf'
            ? flags.isSkip || !modArgs[0]
            : flags.isSkip || Boolean(modArgs[0])
          return createParameterizedDescribeRegistrar({
            caseArgs,
            cases,
            origDescribe: nextOrig,
            origMethod: nextMethod,
            rawRegistrar: derivedRaw,
            suiteStack,
            flags: { ...flags, isSkip: nextIsSkip },
            isFor,
          })
        }
      }
      return value.bind(raw)
    },
  })
}

function wrapParameterizedDescribeMethod (origMethod, origDescribe, suiteStack, flags, isFor) {
  return function (...caseArgs) {
    const cases = normalizeCasesArg(caseArgs)
    if (!cases || flags.isSkip || flags.isTodo) {
      return origMethod.apply(origDescribe, caseArgs)
    }

    return createParameterizedDescribeRegistrar({
      caseArgs,
      cases,
      origDescribe,
      origMethod,
      rawRegistrar: undefined,
      suiteStack,
      flags,
      isFor,
    })
  }
}

function wrapDescribeCallable (origDescribe, api, config, suiteStack, flags = {}, callReceiver = origDescribe) {
  if (typeof origDescribe !== 'function' || origDescribe[WRAPPED_SYMBOL]) return origDescribe

  const wrappedDescribe = function (...args) {
    const thisArg = this === wrappedDescribe ? callReceiver : this
    const parsed = extractTestArgs(args)
    const normalizedName = normalizeTaskName(parsed.name)
    if (flags.isSkip || flags.isTodo || normalizedName === null || typeof parsed.fn !== 'function') {
      return origDescribe.apply(thisArg, args)
    }

    const annotations = readAnnotations(parsed.fn)
    const entry = {
      name: normalizedName,
      retry: typeof parsed.options?.retry === 'number' ? parsed.options.retry : undefined,
      repeats: typeof parsed.options?.repeats === 'number' ? parsed.options.repeats : undefined,
      annotations,
    }

    const wrappedSuiteFn = createSuiteContextWrapper(parsed.fn, suiteStack, [...suiteStack, entry])
    return origDescribe.apply(thisArg, buildTestArgs(args, parsed, parsed.options, wrappedSuiteFn))
  }

  Object.defineProperty(wrappedDescribe, WRAPPED_SYMBOL, { value: true })

  return new Proxy(wrappedDescribe, {
    get (target, prop, receiver) {
      if (prop === WRAPPED_SYMBOL) return true
      const value = Reflect.get(origDescribe, prop, origDescribe)
      if (typeof value !== 'function') return value

      if (prop === 'skip' || prop === 'todo') {
        return wrapDescribeCallable(value, api, config, suiteStack, {
          ...flags,
          isSkip: prop === 'skip',
          isTodo: prop === 'todo',
        }, origDescribe)
      }
      if (prop === 'only' || prop === 'concurrent' || prop === 'sequential') {
        return wrapDescribeCallable(value, api, config, suiteStack, flags, origDescribe)
      }
      if (prop === 'runIf' || prop === 'skipIf') {
        return (...modArgs) => {
          const derived = value.apply(origDescribe, modArgs)
          return wrapDescribeCallable(derived, api, config, suiteStack, flags, derived)
        }
      }
      if (prop === 'each' || prop === 'for') {
        return wrapParameterizedDescribeMethod(value, origDescribe, suiteStack, flags, prop === 'for')
      }
      return value.bind(origDescribe)
    },
  })
}

function handleBeforeEachError (planState, ownerAttempt, task, taskMeta, err) {
  if (isSkipError(err) || !planState) {
    throw err
  }
  const attempt = ownerAttempt || planState.currentAttempt
  if (!attempt) {
    throw err
  }
  if (planState.currentAttempt !== attempt) {
    if (attempt.record && attempt.record.status !== 'fail') {
      attempt.record.status = 'fail'
      attempt.record.error = serializeError(err)
      attempt.record.finishTime = Math.round(INIT_WALL_MS + getMonotonicMs())
    }
    ensurePlanMeta(planState, taskMeta)
    if (attempt.suppressed) {
      return
    }
    throw err
  }
  // Under `sequence.hooks: 'parallel'`, multiple beforeEach hooks can reject during the
  // same runner attempt. Record and evaluate each runner attempt only once so parallel
  // setup failures do not double-increment callIndex or prematurely exhaust retry budgets.
  if (attempt.record) {
    ensurePlanMeta(planState, taskMeta)
    if (attempt.suppressed) {
      return
    }
    throw err
  }
  const finishMono = getMonotonicMs()
  const finishTime = Math.round(INIT_WALL_MS + finishMono)
  const durationMs = Math.max(0, Math.round(finishMono - attempt.startMono))
  const attemptIdx = getOrAssignAttemptIdx(planState, attempt)
  const record = {
    startTime: attempt.startTime,
    finishTime,
    status: 'fail',
    error: serializeError(err),
    retryIndex: attemptIdx,
    runnerRetryCount: attempt.runnerRetryCount,
    repeatIndex: attempt.repeatIndex,
    hasOnTestFailedHook: attempt.hasOnTestFailedHook,
    retryReason: getRetryReasonForMode(planState.plan.mode, attemptIdx),
  }
  planState.attempts.push(record)
  attempt.record = record
  planState.currentAttemptRecord = record

  const { suppress } = evaluateAttemptOutcome(planState, task, taskMeta, {
    attemptIdx,
    durationMs,
    effectiveFailed: true,
    effectiveError: err,
  })
  if (suppress) {
    attempt.suppressed = true
    attempt.skipBody = true
    planState.currentAttemptSuppressed = true
    planState.skipBodyForCurrentAttempt = true
    return
  }
  throw err
}

function handleAfterEachError (planState, ownerAttempt, task, taskMeta, err) {
  if (isSkipError(err) || !planState) {
    throw err
  }
  const attempt = ownerAttempt || planState.currentAttempt
  if (!attempt) {
    throw err
  }
  if (planState.currentAttempt !== attempt) {
    if (attempt.record && attempt.record.status !== 'fail') {
      attempt.record.status = 'fail'
      attempt.record.error = serializeError(err)
      attempt.record.finishTime = Math.round(INIT_WALL_MS + getMonotonicMs())
    }
    ensurePlanMeta(planState, taskMeta)
    if (attempt.suppressed) {
      return
    }
    throw err
  }
  planState.lastAttemptPassed = false
  // If a prior hook or body already terminally failed & suppressed this quarantined attempt,
  // suppress subsequent teardown throws too without overwriting the original failure.
  if (planState.quarantinedTerminallyFailed) {
    ensurePlanMeta(planState, taskMeta)
    return
  }

  const finishMono = getMonotonicMs()
  const finishTime = Math.round(INIT_WALL_MS + finishMono)
  const durationMs = Math.max(0, Math.round(finishMono - attempt.startMono))

  // If this attempt already failed earlier (e.g. failing body or earlier afterEach hook),
  // preserve that recorded failure and do not double-count retry indices.
  if (attempt.record && attempt.record.status === 'fail') {
    ensurePlanMeta(planState, taskMeta)
    if (attempt.suppressed) {
      return
    }
    throw err
  }

  let attemptIdx
  if (attempt.record) {
    attempt.record.status = 'fail'
    attempt.record.error = serializeError(err)
    attempt.record.finishTime = finishTime
    attemptIdx = attempt.record.retryIndex
  } else {
    attemptIdx = getOrAssignAttemptIdx(planState, attempt)
    const record = {
      startTime: attempt.startTime ?? finishTime,
      finishTime,
      status: 'fail',
      error: serializeError(err),
      retryIndex: attemptIdx,
      runnerRetryCount: attempt.runnerRetryCount,
      repeatIndex: attempt.repeatIndex,
      hasOnTestFailedHook: attempt.hasOnTestFailedHook,
      retryReason: getRetryReasonForMode(planState.plan.mode, attemptIdx),
    }
    planState.attempts.push(record)
    attempt.record = record
    planState.currentAttemptRecord = record
  }

  const { suppress } = evaluateAttemptOutcome(planState, task, taskMeta, {
    attemptIdx,
    durationMs,
    effectiveFailed: true,
    effectiveError: err,
    isFromAfterEach: true,
  })
  if (suppress) {
    attempt.suppressed = true
    planState.currentAttemptSuppressed = true
    return
  }
  throw err
}

function wrapAfterEachCallback (fn) {
  const wrappedCallback = function (...args) {
    const contextArg = getContextArg(args, 0)
    const task = getActiveTask(args, 0)
    const taskMeta = task && task.meta && typeof task.meta === 'object' ? task.meta : null
    const planState = getPlanState(taskMeta)
    const ownerAttempt = planState ? beginAttemptIfNeeded(planState, contextArg, task, taskMeta) : null
    if (ownerAttempt?.skipHooks || (!planState && taskMeta?.__ddTestOptSkipCurrentAttemptHooks)) {
      return
    }
    let result
    try {
      result = fn.apply(this, wrapContextArgs(args, 0))
    } catch (err) {
      return handleAfterEachError(planState, ownerAttempt, task, taskMeta, err)
    }
    if (result && typeof result.then === 'function') {
      return result.then(undefined, err => handleAfterEachError(planState, ownerAttempt, task, taskMeta, err))
    }
    return result
  }
  return preserveFnSignature(wrappedCallback, fn)
}

function wrapLifecycleHook (origHook, isBeforeEach, afterEachTracking = null) {
  if (typeof origHook !== 'function' || origHook[WRAPPED_SYMBOL]) return origHook
  const wrappedHookRegistrar = function (fn, ...rest) {
    if (typeof fn !== 'function') {
      return origHook.call(this, fn, ...rest)
    }
    if (!isBeforeEach) {
      if (afterEachTracking) {
        const deps = extractFixtureDeps(fn)
        if (Array.isArray(deps) && deps.length > 0) {
          const { suiteStack, rootAfterEachFixtures } = afterEachTracking
          let targetSet = rootAfterEachFixtures
          if (suiteStack.length > 0) {
            const top = suiteStack.at(-1)
            if (!top.afterEachFixtures) {
              top.afterEachFixtures = new Set()
            }
            targetSet = top.afterEachFixtures
          }
          for (const dep of deps) {
            targetSet.add(dep)
          }
        }
      }
      return origHook.call(this, wrapAfterEachCallback(fn), ...rest)
    }
    const wrappedCallback = function (...args) {
      const task = getActiveTask(args, 0)
      const taskMeta = task && task.meta && typeof task.meta === 'object' ? task.meta : null
      const planState = getPlanState(taskMeta)
      const contextArg = getContextArg(args, 0)
      const ownerAttempt = planState ? beginAttemptIfNeeded(planState, contextArg, task, taskMeta) : null
      if (ownerAttempt) {
        if (ownerAttempt.shortCircuit) {
          ownerAttempt.skipHooks = true
          ownerAttempt.skipBody = true
          planState.skipHooksForCurrentAttempt = true
          planState.skipBodyForCurrentAttempt = true
          if (taskMeta) taskMeta.__ddTestOptSkipCurrentAttemptHooks = true
          ensurePlanMeta(planState, taskMeta)
          if (ownerAttempt.shortCircuit === 'suppress-quarantined') {
            if (taskMeta) taskMeta.__ddTestOptQuarantinedFailed = true
            return
          }
          if (ownerAttempt.shortCircuit === 'rethrow-dynamic-atr') {
            throw planState.savedDynamicAtrError
          }
          return
        }
        if (ownerAttempt.skipBody) {
          return
        }
      } else if (taskMeta?.__ddTestOptStopAfterCurrentAttempt) {
        taskMeta.__ddTestOptSkipCurrentAttemptHooks = true
        return
      }

      let result
      try {
        result = fn.apply(this, wrapContextArgs(args, 0))
      } catch (err) {
        return handleBeforeEachError(planState, ownerAttempt, task, taskMeta, err)
      }
      const recordReturnedCleanup = (cleanupFn) => {
        if (typeof cleanupFn !== 'function') return cleanupFn
        if (ownerAttempt) {
          const cleanupDeps = extractFixtureDeps(cleanupFn)
          if (Array.isArray(cleanupDeps) && cleanupDeps.length > 0) {
            if (!ownerAttempt.returnedCleanupFixtures) {
              ownerAttempt.returnedCleanupFixtures = new Set()
            }
            for (const dep of cleanupDeps) {
              ownerAttempt.returnedCleanupFixtures.add(dep)
            }
          }
        }
        return wrapAfterEachCallback(cleanupFn)
      }
      if (result && typeof result.then === 'function') {
        return result.then(
          resolved => recordReturnedCleanup(resolved),
          err => handleBeforeEachError(planState, ownerAttempt, task, taskMeta, err)
        )
      }
      return recordReturnedCleanup(result)
    }
    return origHook.call(this, preserveFnSignature(wrappedCallback, fn), ...rest)
  }
  Object.defineProperties(wrappedHookRegistrar, {
    [WRAPPED_SYMBOL]: { value: true },
    [RAW_FN_SYMBOL]: { value: origHook },
  })
  return wrappedHookRegistrar
}

function getApiContainers () {
  const containers = []
  const byPkgKey = globalThis['@rstest/core']
  if (byPkgKey && typeof byPkgKey === 'object') {
    containers.push(byPkgKey)
  }
  const byLegacyKey = globalThis.RSTEST_API
  if (byLegacyKey && typeof byLegacyKey === 'object' && byLegacyKey !== byPkgKey) {
    containers.push(byLegacyKey)
  }
  return containers
}

async function installSetup () {
  const config = loadConfigSync()
  const containers = getApiContainers()
  const api = containers[0]
  if (!config || !api) return

  usesLegacyFormatName = isRstestPreV1(config.frameworkVersion)
  compiledOutputRoots = Array.isArray(config.compiledOutputRoots)
    ? config.compiledOutputRoots.map(normalizeComparablePath).filter(Boolean)
    : []

  // Install test / describe / hook wrappers synchronously BEFORE any `await` so even
  // under `sequence.setupFiles: 'parallel'` user setup files see wrapped APIs immediately.
  const suiteStack = []
  const rootAfterEachFixtures = new Set()
  suiteStack.rootAfterEachFixtures = rootAfterEachFixtures
  for (const container of containers) {
    for (const key of ['test', 'it']) {
      const orig = container[key]
      if (typeof orig === 'function' && !orig[WRAPPED_SYMBOL]) {
        const wrapped = wrapTestCallable(orig, container, config, suiteStack)
        container[key] = wrapped
        if (globalThis[key] === orig) {
          globalThis[key] = wrapped
        }
      }
    }
    for (const key of ['describe', 'suite']) {
      const orig = container[key]
      if (typeof orig === 'function' && !orig[WRAPPED_SYMBOL]) {
        const wrapped = wrapDescribeCallable(orig, container, config, suiteStack)
        container[key] = wrapped
        if (globalThis[key] === orig) {
          globalThis[key] = wrapped
        }
      }
    }
    for (const key of ['beforeEach', 'afterEach', 'onTestFinished']) {
      const orig = container[key]
      if (typeof orig === 'function' && !orig[WRAPPED_SYMBOL]) {
        const wrapped = wrapLifecycleHook(
          orig,
          key === 'beforeEach',
          key === 'afterEach' ? { suiteStack, rootAfterEachFixtures } : null
        )
        container[key] = wrapped
        if (globalThis[key] === orig) {
          globalThis[key] = wrapped
        }
      }
    }
  }

  // Observe every test attempt after execution so failures that occur outside wrapped test
  // callbacks (such as unwrapped/scoped fixture failures or timed-out setup/hooks/bodies) still
  // record their exact repeat boundary, retry count, primary error, and error count.
  const rawAfterEach = typeof api.afterEach === 'function'
    ? (api.afterEach[RAW_FN_SYMBOL] || api.afterEach)
    : null
  if (typeof rawAfterEach === 'function') {
    rawAfterEach((ctx) => {
      const task = ctx?.task
      const taskMeta = task && task.meta && typeof task.meta === 'object' ? task.meta : null
      const planState = getPlanState(taskMeta)
      if (!planState) return
      const attempt = beginAttemptIfNeeded(planState, ctx, task, taskMeta)
      if (attempt.shortCircuit) return
      const runnerResult = task?.result
      if (runnerResult?.status === 'fail') {
        recordFailedAttemptFromRunner(planState, attempt, task, taskMeta, runnerResult.errors)
      }
    })
  }

  // Per-suite V8 code coverage collection for Test Impact Analysis (Node workers only).
  // Start and drain the inspector here (before the test file module is evaluated) so top-level
  // imports and module initialization are included in the suite's coverage snapshot.
  // Skip when @rstest/coverage-v8 is enabled so we do not reset its inspector counters;
  // the main process falls back to entrypoint source-map coverage in that case.
  if (
    config.isCodeCoverageEnabled &&
    !config.isUserV8CoverageEnabled &&
    IS_NODE_ENV &&
    typeof api.beforeAll === 'function'
  ) {
    await drainV8Coverage()
    api.beforeAll((suiteContext) => {
      return async () => {
        const entries = await takeV8Coverage()
        if (suiteContext && typeof suiteContext === 'object') {
          suiteContext.meta.__ddTestOptV8Coverage = entries
        }
      }
    })
  }
}

await installSetup()
