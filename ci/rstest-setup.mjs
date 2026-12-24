// Setup file injected into Rstest projects by Datadog Test Optimization.
// Runs in the test worker before each test file is evaluated.

const TEST_ANNOTATIONS_SYMBOL = Symbol.for('dd-trace:test-annotations')
const WRAPPED_SYMBOL = Symbol.for('dd-trace:rstest-wrapped')
const DYNAMIC_NAME_LEADING_DIGIT_RE = /^\d/
const DYNAMIC_NAME_FOUR_DIGITS_RE = /\d{4}/
const NODE_MODULES_RE = /(?:^|[/\\])node_modules(?:[/\\]|$)/
const IS_NODE_ENV = typeof process !== 'undefined' && Boolean(process.versions?.node)

const RETRY_THRESHOLDS_MS = [5000, 10_000, 30_000, 300_000]

let cachedConfig
let inspectorSessionPromise

async function loadConfig () {
  if (cachedConfig !== undefined) return cachedConfig
  if (!IS_NODE_ENV) {
    cachedConfig = null
    return cachedConfig
  }
  // eslint-disable-next-line eslint-rules/eslint-process-env
  const configFilePath = process.env.DD_RSTEST_CONFIG_FILE
  if (!configFilePath) {
    cachedConfig = null
    return cachedConfig
  }
  try {
    const fs = await import('node:fs')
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
  const normTest = normalizePath(testPath)
  const normRoot = normalizePath(repositoryRoot || '')
  if (normRoot) {
    const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`
    if (normTest.startsWith(prefix)) {
      return normTest.slice(prefix.length)
    }
  }
  return normTest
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
      if (!url || url.startsWith('node:') || NODE_MODULES_RE.test(url)) continue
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
  try {
    const props = {
      toString: {
        configurable: true,
        value: () => Function.prototype.toString.call(originalFn),
      },
      length: {
        configurable: true,
        value: originalFn.length,
      },
    }
    if (originalFn.name) {
      props.name = {
        configurable: true,
        value: originalFn.name,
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
  }

  return {
    parentNames,
    retry,
    repeats,
    annotations: mustFail || noAutoRetry ? { mustFail, noAutoRetry } : undefined,
  }
}

function isSkipError (err) {
  return Boolean(err && typeof err === 'object' && err.name === 'TestSkipError')
}

function getActiveTaskMeta (args) {
  const firstArg = args[0]
  if (
    firstArg &&
    (typeof firstArg === 'object' || typeof firstArg === 'function') &&
    firstArg.task &&
    typeof firstArg.task === 'object'
  ) {
    return firstArg.task.meta
  }
  return null
}

function createWrappedTestFn (originalFn, plan) {
  const {
    mode,
    isFails,
    isQuarantined,
    isAttemptToFix,
    isNew,
    hasDynamicName,
    isModified,
    annotations,
    efdPolicy,
    dynamicAtrBuckets,
    isDynamicAtrEnabled,
    effectiveMaxRetries,
    attemptToFixRetries,
    nativeRetryCount,
  } = plan

  let callIndex = 0
  let determinedEfdRetries
  let efdAbortReason
  let determinedDynamicAtrRetries
  let savedDynamicAtrError
  const attempts = []

  const wrapped = async function (...args) {
    const attemptIdx = callIndex
    callIndex++

    const taskMeta = getActiveTaskMeta(args)
    const ensureMeta = () => {
      if (!taskMeta) return null
      taskMeta.__ddTestOptAttempts = attempts
      taskMeta.__ddTestOptMeta = {
        mode,
        isNew,
        hasDynamicName,
        isModified,
        isQuarantined,
        isAttemptToFix,
        annotations,
        efdAbortReason,
      }
      return taskMeta
    }

    // EFD short-circuit for extra scheduled repeats beyond duration-determined count.
    if (mode === 'efd' && determinedEfdRetries !== undefined && attemptIdx > determinedEfdRetries) {
      ensureMeta()
      return
    }

    // Dynamic ATR short-circuit for extra scheduled retries beyond duration-determined budget.
    if (mode === 'atr' && isDynamicAtrEnabled && determinedDynamicAtrRetries !== undefined &&
      attemptIdx > determinedDynamicAtrRetries) {
      ensureMeta()
      if (isQuarantined && !annotations?.mustFail) {
        if (taskMeta) taskMeta.__ddTestOptQuarantinedFailed = true
        return
      }
      throw savedDynamicAtrError
    }

    const startTime = Date.now()
    let thrownError
    let didThrow = false
    let didSkip = false

    try {
      await originalFn.apply(this, args)
    } catch (err) {
      if (isSkipError(err)) {
        didSkip = true
      } else {
        didThrow = true
      }
      thrownError = err
    }

    const finishTime = Date.now()
    const durationMs = Math.max(0, finishTime - startTime)

    if (didSkip) {
      attempts.push({
        startTime,
        finishTime,
        status: 'skip',
        retryIndex: attemptIdx,
      })
      ensureMeta()
      throw thrownError
    }

    // For `test.fails`, throwing is expected (pass) and not throwing is a failure.
    const effectiveFailed = isFails ? !didThrow : didThrow
    const effectiveError = effectiveFailed
      ? (didThrow ? thrownError : new Error('Expected test to fail, but it passed'))
      : undefined

    let retryReason
    if (attemptIdx > 0) {
      if (mode === 'atf') {
        retryReason = 'attempt_to_fix'
      } else if (mode === 'efd') {
        retryReason = 'early_flake_detection'
      } else if (mode === 'atr') {
        retryReason = 'auto_test_retry'
      } else {
        retryReason = 'external'
      }
    }

    attempts.push({
      startTime,
      finishTime,
      status: effectiveFailed ? 'fail' : 'pass',
      error: effectiveError ? serializeError(effectiveError) : undefined,
      retryIndex: attemptIdx,
      retryReason,
    })

    if (mode === 'efd') {
      if (attemptIdx === 0) {
        determinedEfdRetries = getEfdRetryCount(durationMs, efdPolicy)
        if (determinedEfdRetries === 0) {
          efdAbortReason = 'slow'
        }
      }
      ensureMeta()

      const shouldPassToRunner = attemptIdx < determinedEfdRetries ||
        attempts.some(a => a.status === 'pass') ||
        (isQuarantined && !annotations?.mustFail)

      if (shouldPassToRunner) {
        if (
          attemptIdx >= determinedEfdRetries &&
          !attempts.some(a => a.status === 'pass') &&
          isQuarantined &&
          !annotations?.mustFail &&
          taskMeta
        ) {
          taskMeta.__ddTestOptQuarantinedFailed = true
        }
        if (isFails) {
          throw new Error('__dd_rstest_fails_pass__')
        }
        return
      }
      if (didThrow) throw thrownError
      return
    }

    if (mode === 'atf') {
      const totalPlanned = 1 + (attemptToFixRetries || 0)
      const isLastAtf = effectiveFailed || attemptIdx + 1 >= totalPlanned
      if (isLastAtf && taskMeta) {
        taskMeta.__ddTestOptAtfPassed = !effectiveFailed && attempts.every(a => a.status === 'pass')
      }
      ensureMeta()
      if (didThrow) throw thrownError
      return
    }

    if (mode === 'atr') {
      if (attemptIdx === 0 && effectiveFailed && isDynamicAtrEnabled) {
        determinedDynamicAtrRetries = getDynamicAtrRetryCount(durationMs, efdPolicy, dynamicAtrBuckets)
      }
      const budget = isDynamicAtrEnabled && determinedDynamicAtrRetries !== undefined
        ? determinedDynamicAtrRetries
        : effectiveMaxRetries
      ensureMeta()

      if (effectiveFailed) {
        savedDynamicAtrError = thrownError
        if (attemptIdx >= budget && isQuarantined && !annotations?.mustFail) {
          if (taskMeta) taskMeta.__ddTestOptQuarantinedFailed = true
          if (isFails) {
            throw new Error('__dd_rstest_fails_pass__')
          }
          return
        }
      }
      if (didThrow) throw thrownError
      return
    }

    // Normal or native retries (with optional quarantine suppression).
    ensureMeta()
    if (effectiveFailed && isQuarantined && !annotations?.mustFail) {
      const nativeBudget = typeof nativeRetryCount === 'number' && nativeRetryCount > 0 ? nativeRetryCount : 0
      if (attemptIdx >= nativeBudget) {
        if (taskMeta) taskMeta.__ddTestOptQuarantinedFailed = true
        if (isFails) {
          throw new Error('__dd_rstest_fails_pass__')
        }
        return
      }
    }

    if (didThrow) throw thrownError
  }

  return preserveFnSignature(wrapped, originalFn)
}

function createTestPlan ({ config, suitePath, testName, options, fn, suiteInfo, isFails }) {
  const annotations = readAnnotations(fn, suiteInfo.annotations)
  const tmInfo = lookupTestManagement(config, suitePath, testName)
  const isAttemptToFix = Boolean(config.isTestManagementTestsEnabled && tmInfo.isAttemptToFix)
  const isQuarantined = Boolean(config.isTestManagementTestsEnabled && tmInfo.isQuarantined)
  const isDisabled = Boolean(config.isTestManagementTestsEnabled && tmInfo.isDisabled)

  const hasKnownTestsData = Boolean(config.isKnownTestsEnabled && config.knownTests)
  const isNew = hasKnownTestsData && !isKnownTest(config, suitePath, testName)
  const hasDynamicName = isNew && (
    DYNAMIC_NAME_LEADING_DIGIT_RE.test(testName) || DYNAMIC_NAME_FOUR_DIGITS_RE.test(testName)
  )
  const isModified = Boolean(config.isImpactedTestsEnabled && isModifiedSuite(config, suitePath))

  const explicitRetry = typeof options?.retry === 'number' ? options.retry : undefined
  const nativeRetryCount = explicitRetry ?? suiteInfo.retry ?? config.projectRetry ?? 0
  const hasNativeRetry = nativeRetryCount > 0

  const explicitRepeats = typeof options?.repeats === 'number' ? options.repeats : undefined
  const nativeRepeats = explicitRepeats ?? suiteInfo.repeats ?? config.projectRepeats ?? 0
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

  if (isAttemptToFix && (config.attemptToFixRetries || 0) > 0) {
    return {
      mode: 'atf',
      isDisabled: false,
      isQuarantined,
      isAttemptToFix: true,
      isNew,
      hasDynamicName,
      isModified,
      annotations,
      isFails,
      attemptToFixRetries: config.attemptToFixRetries,
      overrideRetry: 0,
      overrideRepeats: config.attemptToFixRetries,
    }
  }

  const efdSchedulingCount = config.earlyFlakeDetectionRetryPolicy?.schedulingRetryCount || 0
  if (
    config.isEarlyFlakeDetectionEnabled &&
    !config.isEarlyFlakeDetectionFaulty &&
    isNew &&
    !hasDynamicName &&
    !hasNativeRetry &&
    !hasNativeRepeats &&
    !noAutoRetry &&
    efdSchedulingCount > 0
  ) {
    return {
      mode: 'efd',
      isDisabled: false,
      isQuarantined,
      isAttemptToFix: false,
      isNew,
      hasDynamicName,
      isModified,
      annotations,
      isFails,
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
      isDisabled: false,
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
    isDisabled: false,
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

function wrapTestCallable (origFn, api, config, suiteStack, flags = {}) {
  if (typeof origFn !== 'function' || origFn[WRAPPED_SYMBOL]) return origFn

  const wrappedTest = function (...args) {
    const parsed = extractTestArgs(args)
    if (flags.isSkip || flags.isTodo || typeof parsed.name !== 'string') {
      return origFn.apply(this, args)
    }

    const suiteInfo = getSuiteContextInfo(suiteStack)
    const testPath = getCurrentTestPath(api)
    const suitePath = getRelativeSuitePath(testPath, config.repositoryRoot)
    const fullTestName = suiteInfo.parentNames.length > 0
      ? `${suiteInfo.parentNames.join(' ')} ${parsed.name}`
      : parsed.name

    const plan = createTestPlan({
      config,
      suitePath,
      testName: fullTestName,
      options: parsed.options,
      fn: parsed.fn,
      suiteInfo,
      isFails: Boolean(flags.isFails),
    })

    if (plan.mode === 'disabled') {
      const skipTarget = typeof origFn.skip === 'function' ? origFn.skip : api.test.skip
      const disabledOptions = {
        ...parsed.options,
        meta: {
          ...parsed.options?.meta,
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
      return skipTarget.apply(this, buildTestArgs(args, parsed, disabledOptions, parsed.fn))
    }

    if (typeof parsed.fn !== 'function') {
      return origFn.apply(this, args)
    }

    const wrappedFn = createWrappedTestFn(parsed.fn, plan)
    let newOptions = parsed.options
    if (plan.overrideRetry !== undefined || plan.overrideRepeats !== undefined) {
      newOptions = { ...parsed.options }
      if (plan.overrideRetry !== undefined) newOptions.retry = plan.overrideRetry
      if (plan.overrideRepeats !== undefined) newOptions.repeats = plan.overrideRepeats
    }

    return origFn.apply(this, buildTestArgs(args, parsed, newOptions, wrappedFn))
  }

  Object.defineProperty(wrappedTest, WRAPPED_SYMBOL, { value: true })

  return new Proxy(wrappedTest, {
    get (target, prop, receiver) {
      if (prop === WRAPPED_SYMBOL) return true
      const value = Reflect.get(origFn, prop, origFn)
      if (typeof value !== 'function') return value

      if (prop === 'skip' || prop === 'todo') {
        return wrapTestCallable(value.bind(origFn), api, config, suiteStack, {
          ...flags,
          isSkip: prop === 'skip',
          isTodo: prop === 'todo',
        })
      }
      if (prop === 'fails') {
        return wrapTestCallable(value.bind(origFn), api, config, suiteStack, {
          ...flags,
          isFails: true,
        })
      }
      if (prop === 'only' || prop === 'concurrent' || prop === 'sequential') {
        return wrapTestCallable(value.bind(origFn), api, config, suiteStack, flags)
      }
      if (prop === 'runIf' || prop === 'skipIf' || prop === 'extend') {
        return (...modArgs) => {
          const derived = value.apply(origFn, modArgs)
          return wrapTestCallable(derived, api, config, suiteStack, flags)
        }
      }
      if (prop === 'each' || prop === 'for') {
        // Leave `each`/`for` intact; their callbacks still register tasks and are reported via reporter.
        return value.bind(origFn)
      }
      return value.bind(origFn)
    },
  })
}

function wrapDescribeCallable (origDescribe, api, config, suiteStack) {
  if (typeof origDescribe !== 'function' || origDescribe[WRAPPED_SYMBOL]) return origDescribe

  const wrappedDescribe = function (...args) {
    const parsed = extractTestArgs(args)
    if (typeof parsed.name !== 'string' || typeof parsed.fn !== 'function') {
      return origDescribe.apply(this, args)
    }

    const annotations = readAnnotations(parsed.fn)
    const entry = {
      name: parsed.name,
      retry: typeof parsed.options?.retry === 'number' ? parsed.options.retry : undefined,
      repeats: typeof parsed.options?.repeats === 'number' ? parsed.options.repeats : undefined,
      annotations,
    }

    const wrappedSuiteFn = function (...suiteArgs) {
      suiteStack.push(entry)
      try {
        return parsed.fn.apply(this, suiteArgs)
      } finally {
        suiteStack.pop()
      }
    }

    return origDescribe.apply(this, buildTestArgs(args, parsed, parsed.options, wrappedSuiteFn))
  }

  Object.defineProperty(wrappedDescribe, WRAPPED_SYMBOL, { value: true })

  return new Proxy(wrappedDescribe, {
    get (target, prop, receiver) {
      if (prop === WRAPPED_SYMBOL) return true
      const value = Reflect.get(origDescribe, prop, origDescribe)
      if (typeof value !== 'function') return value

      if (prop === 'only' || prop === 'concurrent' || prop === 'sequential') {
        return wrapDescribeCallable(value.bind(origDescribe), api, config, suiteStack)
      }
      if (prop === 'runIf' || prop === 'skipIf') {
        return (...modArgs) => {
          const derived = value.apply(origDescribe, modArgs)
          return wrapDescribeCallable(derived, api, config, suiteStack)
        }
      }
      return value.bind(origDescribe)
    },
  })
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
  const config = await loadConfig()
  const containers = getApiContainers()
  const api = containers[0]
  if (!config || !api) return

  // Per-suite V8 code coverage collection for Test Impact Analysis (Node workers only).
  // Skip when @rstest/coverage-v8 is enabled so we do not reset its inspector counters;
  // the main process falls back to entrypoint source-map coverage in that case.
  if (
    config.isCodeCoverageEnabled &&
    !config.isUserV8CoverageEnabled &&
    IS_NODE_ENV &&
    typeof api.beforeAll === 'function'
  ) {
    api.beforeAll(async (suiteContext) => {
      await drainV8Coverage()
      return async () => {
        const entries = await takeV8Coverage()
        if (suiteContext && typeof suiteContext === 'object') {
          suiteContext.meta.__ddTestOptV8Coverage = entries
        }
      }
    })
  }

  // Wrap test / it / describe / suite on every active Rstest API container (and globals if `globals: true`).
  const suiteStack = []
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
  }
}

await installSetup()
