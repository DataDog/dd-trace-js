const { afterEach, beforeAll, beforeEach, inject } =
  globalThis[Symbol.for('dd-trace.vitest.api')] || await import('vitest')

/**
 * Registers execution hooks with fresh state for each spec, while keeping the implementation module cached.
 */
export function setup () {
  // Instrumentation-less setup for DD_EXPERIMENTAL_TEST_OPT_VITEST_NO_WORKER_INIT.
  // It applies Test Optimization execution changes without initializing dd-trace and also supports Browser Mode.
  const VITEST_NO_WORKER_INIT_ACTIVE_ENV = 'DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE'
  const SERIALIZED_CONTEXT_PREFIX = '\0dd-vitest-context:'
  const providedContext = getProvidedContext()
  const isNoWorkerInitActive = providedContext.isActive ?? getIsNoWorkerInitActive()
  const attemptToFixTests = providedContext.attemptToFixTests || {}
  const attemptToFixRetries = providedContext.attemptToFixRetries || 0
  const disabledTests = providedContext.disabledTests || {}
  const efdSuiteAdmissionBrowserCommand = providedContext.efdSuiteAdmissionBrowserCommand
  const earlyFlakeDetectionRetryPolicy = providedContext.earlyFlakeDetectionRetryPolicy || {
    durationRetryCounts: [],
    schedulingRetryCount: 0,
  }
  const earlyFlakeDetectionRetries = earlyFlakeDetectionRetryPolicy.schedulingRetryCount
  const dynamicAtrRetryPolicy = providedContext.dynamicAtrRetryPolicy
  const flakyTestRetriesConfiguration = providedContext.flakyTestRetriesConfiguration
  const isEfdSuiteAdmissionEnabled = providedContext.isEfdSuiteAdmissionEnabled === true
  const isEarlyFlakeDetectionEnabled = providedContext.isEarlyFlakeDetectionEnabled === true
  const knownTests = providedContext.knownTests || {}
  const quarantinedTests = providedContext.quarantinedTests || {}
  const isRumCorrelationEnabled = providedContext.isRumCorrelationEnabled !== false
  const rumTestExecutionIdCookieName = providedContext.rumTestExecutionIdCookieName
  const testPropertiesByFilepath = providedContext.testPropertiesByFilepath || {}
  const setVitestTaskFn = globalThis[Symbol.for('dd-trace.vitest.set-fn')]
  const getVitestSuiteHooks = globalThis[Symbol.for('dd-trace.vitest.get-hooks')]
  const getCurrentVitestSuite = globalThis[Symbol.for('dd-trace.vitest.get-current-suite')]
  const skipVitestTask = globalThis[Symbol.for('dd-trace.vitest.skip-task')]
  const importVitestBrowserContext = globalThis[Symbol.for('dd-trace.vitest.browser-context-importer')]
  const earlyFlakeDetectionRetriesByTask = new WeakMap()
  const earlyFlakeDetectionSkippedResults = new WeakMap()
  const attemptToFixSkippedResults = new WeakMap()
  const attemptToFixSkippedAttemptByTask = new WeakMap()
  const ddSetupHooks = new WeakSet()
  const wrappedUserHooks = new WeakSet()
  let activeWrappedHook
  const earlyFlakeDetectionStartByTask = new WeakMap()
  const nextAttemptIndexByTask = new WeakMap()
  const retryAttemptIndexByTask = new WeakMap()
  const dynamicAtrExecutionStartByTask = new WeakMap()
  const usedRumTestExecutionIds = new Set()
  let browserCommands
  let now
  let timeOrigin
  // Use an unfaked monotonic clock in Node and Vitest's parent frame in Browser Mode.
  if (typeof globalThis.process?.uptime === 'function') {
    now = () => globalThis.process.uptime() * 1000
    timeOrigin = Date.now() - now()
  } else {
    const clock = globalThis.window?.parent && globalThis.window.parent !== globalThis.window
      ? globalThis.window.parent.performance
      : globalThis.performance
    now = clock ? clock.now.bind(clock) : Date.now
    timeOrigin = Number.isFinite(clock?.timeOrigin) ? clock.timeOrigin : Date.now() - now()
  }

  /**
   * Requests permission from the Vitest main process to schedule Browser Mode EFD retries for one suite.
   *
   * @param {string} testSuite
   * @param {boolean} hasNewTest
   * @returns {Promise<boolean>}
   */
  async function requestBrowserEfdSuiteAdmission (testSuite, hasNewTest) {
    try {
      if (!browserCommands) {
        const vitestBrowser = await importVitestBrowserContext()
        browserCommands = vitestBrowser.commands
      }
      return await browserCommands[efdSuiteAdmissionBrowserCommand](testSuite, hasNewTest) === true
    } catch (error) {
      // Browser Mode setup runs without dd-trace, so the tracer logger is unavailable.
      globalThis.console?.error('Datadog Test Optimization could not request Vitest EFD suite admission.', error)
      return false
    }
  }

  if (isNoWorkerInitActive) {
    // eslint-disable-next-line no-empty-pattern
    beforeAll(async function ({}, suite) {
      suite ||= arguments[0]
      const efdSuiteCandidate = getEarlyFlakeDetectionSuiteCandidate(suite)
      const isEfdSuiteAdmissionAllowed = !efdSuiteCandidate || !isEfdSuiteAdmissionEnabled ||
        typeof importVitestBrowserContext !== 'function' ||
        await requestBrowserEfdSuiteAdmission(efdSuiteCandidate.testSuite, efdSuiteCandidate.hasNewTest)
      applyExecutionChanges(suite, isEfdSuiteAdmissionAllowed)
    })

    const registerSetupHook = (register, hookType, hookFn) => {
      ddSetupHooks.add(hookFn)
      const currentSuite = typeof getCurrentVitestSuite === 'function' ? getCurrentVitestSuite() : undefined
      const previousLength = getSuiteHooks(currentSuite)?.[hookType]?.length ?? 0
      register(hookFn)
      const updatedSuite = currentSuite ||
        (typeof getCurrentVitestSuite === 'function' ? getCurrentVitestSuite() : undefined)
      const updatedHooks = getSuiteHooks(updatedSuite)?.[hookType]
      if (Array.isArray(updatedHooks) && updatedHooks.length > previousLength) {
        ddSetupHooks.add(updatedHooks.at(-1))
      }
    }

    registerSetupHook(beforeEach, 'beforeEach', function ({ onTestFinished, task, skip }) {
      if (activeWrappedHook) ddSetupHooks.add(activeWrappedHook)
      const testSuite = getTestSuite(task)
      const testName = getTestName(task)
      const annotations = task.meta?.__ddTestOptAnnotations || {}
      const isAttemptToFixTest = attemptToFixTests[testSuite]?.[testName] && !annotations.noAutoRetry
      const isEarlyFlakeDetectionTestAttempt = isEarlyFlakeDetectionTask(task)
      const isQuarantinedTest = quarantinedTests[testSuite]?.[testName] &&
        !annotations.mustFail && !isAttemptToFixTest
      const attemptIndex = getNextAttemptIndex(task)
      const attemptStart = now()
      if (task.retry?.__ddTestOptAtr && retryAttemptIndexByTask.get(task).index === 0) {
        const executionStart = task.result.repeatCount > 0 ? attemptStart : task.result.startTime - timeOrigin
        dynamicAtrExecutionStartByTask.set(task, executionStart)
        task.meta.__ddTestOptAtrRetries = undefined
      }
      if (attemptIndex > 0) {
        recordTestOptimizationStatus(task, attemptIndex - 1)
      }

      if (!isAttemptToFixTest && !annotations.mustFail && disabledTests[testSuite]?.[testName]) {
        skip('Skipped by Datadog Test Optimization')
      } else if (isAttemptToFixTest && attemptIndex > 0) {
        const isSkippedRepeat = prepareAttemptToFixAttempt(task, attemptIndex, skip)
        if (!isSkippedRepeat) {
          task.result.state = 'run'
        }
      } else if (isEarlyFlakeDetectionTestAttempt) {
        const isSkippedRepeat = prepareEarlyFlakeDetectionAttempt(task, attemptIndex, skip)
        if (!isSkippedRepeat && attemptIndex > 0) {
          task.result.state = 'run'
        }
      }

      prepareRumCorrelation(task, attemptIndex)

      onTestFinished(() => {
        if (task.meta.__ddTestOptAtfSkipCurrentAttempt) {
          return
        }
        recordTestAttemptTiming(task, attemptIndex, attemptStart)
        recordRetryErrorCount(task)
        if (isEarlyFlakeDetectionTestAttempt || isQuarantinedTest || isAttemptToFixTest) {
          if (isAttemptToFixTest) {
            recordTestOptimizationStatus(task, attemptIndex, false)
          } else if (isEarlyFlakeDetectionTestAttempt) {
            recordTestOptimizationStatus(task, attemptIndex, attemptIndex === getFinalAttemptIndex(task))
          }
          switchQuarantinedFinalFailure(task)
        }
        finishRumCorrelation(task, attemptIndex)
      })
    })

    registerSetupHook(afterEach, 'afterEach', function ({ task }) {
      if (activeWrappedHook) ddSetupHooks.add(activeWrappedHook)
      const attemptIndex = task.meta.__ddTestOptCurrentAttemptIndex
      const restoredSkippedResult = restoreEarlyFlakeDetectionSkippedResult(task) ||
        restoreAttemptToFixSkippedResult(task)
      const testSuite = getTestSuite(task)
      const testName = getTestName(task)
      const isAttemptToFixTest = attemptToFixTests[testSuite]?.[testName] &&
        !task.meta?.__ddTestOptAnnotations?.noAutoRetry
      if (!restoredSkippedResult && (attemptIndex === getFinalAttemptIndex(task) || isAttemptToFixTest)) {
        recordTestOptimizationStatus(task, attemptIndex)
      }
      if (!restoredSkippedResult) {
        switchQuarantinedFinalFailure(task)
      }
    })
  }

  function getSuiteHooks (suite) {
    if (!suite) return
    if (typeof getVitestSuiteHooks === 'function') {
      try {
        return getVitestSuiteHooks(suite)
      } catch {}
    }
    return suite.hooks
  }

  function isAttemptToFixSkippedAttempt (task) {
    if (!task) return false
    if (task.meta?.__ddTestOptAtfSkipCurrentAttempt) return true
    const skippedAttemptIndex = attemptToFixSkippedAttemptByTask.get(task)
    return skippedAttemptIndex !== undefined &&
      skippedAttemptIndex === task.meta?.__ddTestOptCurrentAttemptIndex
  }

  function wrapSuiteHooksForAttemptToFix (suite) {
    const hooks = getSuiteHooks(suite)
    if (!hooks) return
    for (const hookType of ['beforeEach', 'afterEach']) {
      const hookList = hooks[hookType]
      if (!Array.isArray(hookList)) continue
      for (let i = 0; i < hookList.length; i++) {
        const hook = hookList[i]
        if (typeof hook !== 'function' || ddSetupHooks.has(hook) || wrappedUserHooks.has(hook)) continue
        const wrapped = function (...args) {
          const task = args[0]?.task
          if (!ddSetupHooks.has(hook) && isAttemptToFixSkippedAttempt(task)) {
            return
          }
          const previousWrappedHook = activeWrappedHook
          activeWrappedHook = hook
          try {
            return hook.apply(this, args)
          } finally {
            activeWrappedHook = previousWrappedHook
          }
        }
        wrappedUserHooks.add(wrapped)
        hookList[i] = wrapped
      }
    }
  }

  function applyExecutionChanges (suite, isEfdSuiteAdmissionAllowed) {
    const tasks = suite?.tasks
    let hasAttemptToFixTest = false
    if (tasks) {
      for (const task of tasks) {
        if (task.type === 'suite') {
          if (applyExecutionChanges(task, isEfdSuiteAdmissionAllowed)) {
            hasAttemptToFixTest = true
          }
          continue
        }

        const testSuite = getTestSuite(task)
        const testName = getTestName(task)
        const annotations = task.meta?.__ddTestOptAnnotations || {}
        if (annotations.noAutoRetry && !annotations.hasFrameworkRetry &&
          (task.retry?.__ddTestOptAtr || isAutomaticRetryProject(task))) {
          task.retry = 0
        }
        if (attemptToFixTests[testSuite]?.[testName] && !annotations.noAutoRetry) {
          task.retry = 0
          task.repeats = attemptToFixRetries
          task.meta.__ddTestOptAtfRetries = attemptToFixRetries
          hasAttemptToFixTest = true
        } else if (disabledTests[testSuite]?.[testName] && !annotations.mustFail) {
          task.mode = 'skip'
        } else if (!annotations.noAutoRetry && isEfdSuiteAdmissionAllowed &&
          isEarlyFlakeDetectionTest(task, testSuite, testName)) {
          task.retry = 0
          task.repeats = earlyFlakeDetectionRetries
          task.meta.__ddTestOptEfdRetries = earlyFlakeDetectionRetries
        }
        configureDynamicAtr(task)
        wrapRetryCondition(task)
      }
    }
    if (hasAttemptToFixTest) {
      wrapSuiteHooksForAttemptToFix(suite)
    }
    return hasAttemptToFixTest
  }

  /** @param {object} task */
  function isAutomaticRetryProject (task) {
    if (!flakyTestRetriesConfiguration) return false
    const projectName = task.file.projectName
    return projectName
      ? flakyTestRetriesConfiguration.projectNames.includes(projectName)
      : flakyTestRetriesConfiguration.includesUnnamedProject
  }

  /**
   * Stops Datadog-managed retries at the initial attempt's duration budget, after the complete lifecycle.
   *
   * @param {object} task
   */
  function configureDynamicAtr (task) {
    if (!dynamicAtrRetryPolicy || !flakyTestRetriesConfiguration) return
    const projectName = task.file.projectName
    const isManagedProject = projectName
      ? flakyTestRetriesConfiguration.projectNames.includes(projectName)
      : flakyTestRetriesConfiguration.includesUnnamedProject
    if (!isManagedProject || !task.retry?.__ddTestOptAtr || task.retry.count <= 0) return

    task.retry = {
      ...task.retry,
      condition () {
        // AroundEach fixture teardown can fail after onTestFinished recorded the attempt's errors.
        recordRetryErrorCount(task)
        if (task.meta.__ddTestOptAtrRetries === undefined) {
          const executionStart = dynamicAtrExecutionStartByTask.get(task) ?? task.result.startTime - timeOrigin
          const duration = now() - executionStart
          task.meta.__ddTestOptAtrRetries = dynamicAtrRetryPolicy.find(
            ({ durationLimitMs }) => durationLimitMs === undefined || duration <= durationLimitMs
          ).retryCount
        }
        const retryIndex = retryAttemptIndexByTask.get(task)?.index ?? task.result.retryCount
        return retryIndex < task.meta.__ddTestOptAtrRetries
      },
    }
  }

  function getNextAttemptIndex (task) {
    const attemptIndex = nextAttemptIndexByTask.get(task) || 0
    nextAttemptIndexByTask.set(task, attemptIndex + 1)
    task.meta.__ddTestOptCurrentAttemptIndex = attemptIndex

    const repeatCount = task.result?.repeatCount || 0
    const retryAttempt = retryAttemptIndexByTask.get(task)
    const retryAttemptIndex = retryAttempt?.repeatCount === repeatCount ? retryAttempt.index + 1 : 0
    retryAttemptIndexByTask.set(task, {
      index: retryAttemptIndex,
      repeatCount,
    })

    return attemptIndex
  }

  /**
   * Sets the RUM correlation cookie for a sequential browser test attempt.
   *
   * @param {object} task
   * @param {number} attemptIndex
   */
  function prepareRumCorrelation (task, attemptIndex) {
    // A per-origin cookie cannot identify overlapping attempts without racing.
    if (
      !isRumCorrelationEnabled || isConcurrentTask(task) ||
      typeof importVitestBrowserContext !== 'function' ||
      typeof window === 'undefined' ||
      typeof document === 'undefined' ||
      typeof rumTestExecutionIdCookieName !== 'string'
    ) {
      return
    }

    const testExecutionId = generateTestExecutionId()
    if (
      !testExecutionId ||
      usedRumTestExecutionIds.has(testExecutionId) ||
      !setRumCorrelationCookie(testExecutionId)
    ) {
      return
    }

    usedRumTestExecutionIds.add(testExecutionId)
    task.meta.__ddTestOptRumTestExecutionIds ||= []
    task.meta.__ddTestOptRumTestExecutionIds[attemptIndex] = testExecutionId
    recordRumActivity(task, attemptIndex)
  }

  /**
   * Records whether RUM was active and clears the attempt cookie.
   *
   * @param {object} task
   * @param {number} attemptIndex
   */
  function finishRumCorrelation (task, attemptIndex) {
    const testExecutionId = task.meta.__ddTestOptRumTestExecutionIds?.[attemptIndex]
    if (!testExecutionId) return

    recordRumActivity(task, attemptIndex)
    clearRumCorrelationCookie(testExecutionId)
  }

  /**
   * Generates a positive 63-bit decimal test execution ID.
   *
   * @returns {string|undefined}
   */
  function generateTestExecutionId () {
    // This setup file executes in a browser even though lint validates it against the package's Node.js target.
    // eslint-disable-next-line n/no-unsupported-features/node-builtins
    if (typeof globalThis.crypto?.getRandomValues !== 'function') return

    const words = new Uint32Array(2)
    try {
      // eslint-disable-next-line n/no-unsupported-features/node-builtins
      globalThis.crypto.getRandomValues(words)
    } catch {
      return
    }

    words[0] &= 0x7F_FF_FF_FF
    if (words[0] === 0 && words[1] === 0) return

    return ((BigInt(words[0]) << 32n) | BigInt(words[1])).toString(10)
  }

  /**
   * Sets and verifies the RUM correlation cookie for the current origin.
   *
   * @param {string} testExecutionId
   */
  function setRumCorrelationCookie (testExecutionId) {
    try {
      // eslint-disable-next-line unicorn/no-document-cookie
      document.cookie = `${rumTestExecutionIdCookieName}=${testExecutionId}; path=/`
      return getRumCorrelationCookie() === testExecutionId
    } catch {
      return false
    }
  }

  /**
   * Clears the RUM correlation cookie if it still belongs to this attempt.
   *
   * @param {string} testExecutionId
   */
  function clearRumCorrelationCookie (testExecutionId) {
    try {
      if (getRumCorrelationCookie() === testExecutionId) {
        // eslint-disable-next-line unicorn/no-document-cookie
        document.cookie = `${rumTestExecutionIdCookieName}=; path=/; max-age=0`
      }
    } catch {}
  }

  /**
   * Returns the current RUM correlation cookie value.
   *
   * @returns {string|undefined}
   */
  function getRumCorrelationCookie () {
    const prefix = `${rumTestExecutionIdCookieName}=`
    for (const cookie of document.cookie.split(';')) {
      const normalizedCookie = cookie.trim()
      if (normalizedCookie.startsWith(prefix)) {
        return normalizedCookie.slice(prefix.length)
      }
    }
  }

  function recordTestOptimizationStatus (task, attemptIndex = task.result?.repeatCount || 0, onlyIfNewErrors = false) {
    const testSuite = getTestSuite(task)
    const testName = getTestName(task)

    if (attemptToFixTests[testSuite]?.[testName] && !task.meta?.__ddTestOptAnnotations?.noAutoRetry) {
      recordAttemptToFixStatus(task, attemptIndex, onlyIfNewErrors)
    } else if (isEarlyFlakeDetectionTask(task)) {
      recordEarlyFlakeDetectionStatus(task, attemptIndex, onlyIfNewErrors)
    } else if (task.repeats > 0) {
      recordManualRepeatStatus(task, attemptIndex)
    }
  }

  function recordEarlyFlakeDetectionStatus (task, attemptIndex, onlyIfNewErrors) {
    if (restoreEarlyFlakeDetectionSkippedResult(task)) {
      return
    }

    const retryCount = earlyFlakeDetectionRetriesByTask.get(task)
    if (retryCount !== undefined && attemptIndex > retryCount) {
      return
    }

    if (onlyIfNewErrors && !hasNewErrors(task.meta.__ddTestOptEfdErrorCounts, attemptIndex, task)) {
      return
    }

    // onTestFinished runs before aroundEach fixture teardown. Select the budget
    // when the next attempt records the completed attempt instead.
    const isCompletedAttempt = attemptIndex < task.meta.__ddTestOptCurrentAttemptIndex
    if (isCompletedAttempt && !earlyFlakeDetectionRetriesByTask.has(task)) {
      const retryCount = getEarlyFlakeDetectionRetryCount(task)
      earlyFlakeDetectionRetriesByTask.set(task, retryCount)
      task.repeats = retryCount
      task.meta.__ddTestOptEfdRetries = retryCount
      if (retryCount === 0) {
        task.meta.__ddTestOptEfdAbortReason = 'slow'
      }
    }

    task.meta.__ddTestOptEfdStatuses ||= []
    task.meta.__ddTestOptEfdErrorCounts ||= []
    task.meta.__ddTestOptEfdStatuses[attemptIndex] = getAttemptStatus(
      task,
      task.meta.__ddTestOptEfdErrorCounts,
      attemptIndex
    )
    task.meta.__ddTestOptEfdErrorCounts[attemptIndex] = task.result?.errors?.length || 0

    // Vitest 5.0.3 retains failures across repeats. Defer EFD's overall failure until
    // the last attempt, while keeping each attempt's actual outcome in the metadata.
    if (attemptIndex < getEarlyFlakeDetectionRetryCountForTask(task) ||
      task.meta.__ddTestOptEfdStatuses.includes('pass')) {
      task.result.state = 'pass'
    } else if (isCompletedAttempt) {
      // A zero retry budget cancels repeats after we suppressed the initial failure.
      task.result.state = 'fail'
      markQuarantinedFailure(task)
    }
  }

  /**
   * Records the wall-clock start and elapsed time for one retry or repeat execution.
   *
   * @param {object} task
   * @param {number} attemptIndex
   * @param {number} attemptStart
   */
  function recordTestAttemptTiming (task, attemptIndex, attemptStart) {
    task.meta.__ddTestOptAttemptStartTimes ||= []
    task.meta.__ddTestOptAttemptDurations ||= []
    task.meta.__ddTestOptAttemptStartTimes[attemptIndex] = timeOrigin + attemptStart
    task.meta.__ddTestOptAttemptDurations[attemptIndex] = now() - attemptStart
  }

  /**
   * Wraps Vitest's retry condition so final-attempt handling follows the condition's actual result.
   *
   * @param {object} task
   */
  function wrapRetryCondition (task) {
    if (typeof task.retry !== 'object' || !task.retry?.condition || getRetryLimit(task) === 0) return

    const condition = task.retry.condition
    task.retry = {
      ...task.retry,
      condition (error) {
        let shouldRetry = false
        if (condition instanceof RegExp) {
          shouldRetry = condition.test(error?.message || '')
        } else if (typeof condition === 'function') {
          shouldRetry = condition(error)
        }

        if (!shouldRetry) {
          const attemptIndex = task.meta.__ddTestOptCurrentAttemptIndex
          recordTestOptimizationStatus(task, attemptIndex)
          markQuarantinedFailure(task)
        }
        return shouldRetry
      },
    }
  }

  function restoreEarlyFlakeDetectionSkippedResult (task) {
    if (!task.meta.__ddTestOptEfdSkipCurrentAttempt) {
      return false
    }

    delete task.meta.__ddTestOptEfdSkipCurrentAttempt
    const skippedResult = earlyFlakeDetectionSkippedResults.get(task)
    if (skippedResult) {
      task.result = skippedResult
      earlyFlakeDetectionSkippedResults.delete(task)
    }
    return true
  }

  function restoreAttemptToFixSkippedResult (task) {
    if (!task.meta.__ddTestOptAtfSkipCurrentAttempt) {
      return false
    }

    delete task.meta.__ddTestOptAtfSkipCurrentAttempt
    const skippedState = attemptToFixSkippedResults.get(task)
    if (skippedState) {
      if (skippedState.mode !== undefined) {
        task.mode = skippedState.mode
      }
      if (skippedState.result) {
        task.result = skippedState.result
      }
      attemptToFixSkippedResults.delete(task)
    }
    return true
  }

  function prepareAttemptToFixAttempt (task, attemptIndex, skip) {
    if (!task.meta.__ddTestOptAtfStatuses?.includes('fail')) {
      return false
    }

    const canReplaceTaskFn = canReplaceVitestTaskFn()
    if (!canReplaceTaskFn && typeof skipVitestTask !== 'function') {
      return false
    }

    attemptToFixSkippedResults.set(task, {
      mode: task.mode,
      result: task.result
        ? {
            ...task.result,
            state: 'fail',
            pending: undefined,
            errors: task.result.errors?.slice(),
          }
        : undefined,
    })
    task.meta.__ddTestOptAtfSkipCurrentAttempt = true
    attemptToFixSkippedAttemptByTask.set(task, attemptIndex)
    if (canReplaceTaskFn) {
      replaceVitestTaskFnWithNoop(task)
    } else {
      skipVitestTask(skip)
    }
    return true
  }

  function getFinalAttemptIndex (task) {
    const testSuite = getTestSuite(task)
    const testName = getTestName(task)

    if (attemptToFixTests[testSuite]?.[testName] && !task.meta?.__ddTestOptAnnotations?.noAutoRetry) {
      return getAttemptToFixRetryCount(task)
    }
    if (isEarlyFlakeDetectionTask(task)) {
      return getEarlyFlakeDetectionRetryCountForTask(task)
    }

    const attemptIndex = task.meta.__ddTestOptCurrentAttemptIndex
    const repeatCount = task.result?.repeatCount || 0
    const repeatLimit = task.repeats || 0
    const retryAttemptIndex = retryAttemptIndexByTask.get(task)?.index || 0
    const retryLimit = getRetryLimit(task)
    const retriesRemaining = task.result?.state === 'fail' || task.result?.state === 'run'
      ? Math.max(retryLimit - retryAttemptIndex, 0)
      : 0
    const repeatsRemaining = Math.max(repeatLimit - repeatCount, 0)

    return attemptIndex + retriesRemaining + (repeatsRemaining * (retryLimit + 1))
  }

  function switchQuarantinedFinalFailure (task) {
    const testSuite = getTestSuite(task)
    const testName = getTestName(task)
    if (
      !quarantinedTests[testSuite]?.[testName] ||
      task.meta?.__ddTestOptAnnotations?.mustFail ||
      (attemptToFixTests[testSuite]?.[testName] && !task.meta?.__ddTestOptAnnotations?.noAutoRetry) ||
      task.result?.state !== 'fail'
    ) {
      return
    }

    // Finish the retries in this repetition before suppressing its failure. A later
    // repetition cannot undo a failure that Vitest has already aggregated.
    const retryAttemptIndex = retryAttemptIndexByTask.get(task)?.index || 0
    if (retryAttemptIndex < getRetryLimit(task)) {
      return
    }

    markQuarantinedFailure(task)
  }

  /**
   * Converts a quarantined failure into the passing runner state expected by Vitest.
   *
   * @param {object} task
   */
  function markQuarantinedFailure (task) {
    const testSuite = getTestSuite(task)
    const testName = getTestName(task)
    if (
      !quarantinedTests[testSuite]?.[testName] ||
      task.meta?.__ddTestOptAnnotations?.mustFail ||
      (attemptToFixTests[testSuite]?.[testName] && !task.meta?.__ddTestOptAnnotations?.noAutoRetry) ||
      task.result?.state !== 'fail'
    ) {
      return
    }

    task.meta.__ddTestOptQuarantinedFailed = true
    task.result.state = 'pass'
  }

  function getEarlyFlakeDetectionRetryCountForTask (task) {
    return earlyFlakeDetectionRetriesByTask.get(task) ?? task.meta.__ddTestOptEfdRetries ?? task.repeats
  }

  function prepareEarlyFlakeDetectionAttempt (task, attemptIndex, skip) {
    if (attemptIndex === 0) {
      earlyFlakeDetectionStartByTask.set(task, now())
      return false
    }

    let retryCount = earlyFlakeDetectionRetriesByTask.get(task)
    if (retryCount === undefined) {
      retryCount = getEarlyFlakeDetectionRetryCount(task)
      earlyFlakeDetectionRetriesByTask.set(task, retryCount)
      task.repeats = retryCount
      task.meta.__ddTestOptEfdRetries = retryCount
      if (retryCount === 0) {
        task.meta.__ddTestOptEfdAbortReason = 'slow'
      }
    }

    if (attemptIndex <= retryCount) {
      earlyFlakeDetectionStartByTask.set(task, now())
      return false
    }

    const canReplaceTaskFn = canReplaceVitestTaskFn()
    if (!canReplaceTaskFn && typeof skipVitestTask !== 'function') {
      earlyFlakeDetectionStartByTask.set(task, now())
      return false
    }

    if (task.result) {
      earlyFlakeDetectionSkippedResults.set(task, {
        ...task.result,
        errors: task.result.errors?.slice(),
      })
    }
    task.meta.__ddTestOptEfdSkipCurrentAttempt = true
    if (canReplaceTaskFn) {
      replaceVitestTaskFnWithNoop(task)
    } else {
      skipVitestTask(skip)
    }
    return true
  }

  function getEarlyFlakeDetectionRetryCount (task) {
    const executionStart = earlyFlakeDetectionStartByTask.get(task)
    const duration = executionStart === undefined ? task.result?.duration ?? 0 : now() - executionStart
    for (const { durationLimitMs, retryCount } of earlyFlakeDetectionRetryPolicy.durationRetryCounts) {
      if (duration < durationLimitMs) return retryCount
    }
    return 0
  }

  /**
   * Returns whether Vitest's private task function setter is available.
   *
   */
  function canReplaceVitestTaskFn () {
    return typeof setVitestTaskFn === 'function'
  }

  /**
   * Replaces the function Vitest runs for a task with a no-op.
   *
   * @param {object} task
   */
  function replaceVitestTaskFnWithNoop (task) {
    setVitestTaskFn(task, noopTest)
  }

  function isEarlyFlakeDetectionTest (task, testSuite, testName) {
    if (!isEarlyFlakeDetectionEnabled || earlyFlakeDetectionRetries <= 0) return false
    // Browser Mode cannot import vitest-util. Match getVitestTestProperties in the reporter.
    const unchangedTitles = getFileProperties(task)?.unchangedTitles
    const title = unchangedTitles && task.location && unchangedTitles[task.location.line]
    const unchanged = typeof title === 'string'
      ? title === task.name
      : title && task.location.column >= title.start && task.location.column <= title.open + (task.each ? 1 : 0) &&
        task.name.startsWith(title.prefix) && !unchangedTitles.changed.includes(task.name)
    return (unchangedTitles && !unchanged) || isNewTest(testSuite, testName)
  }

  /**
   * Returns suite admission data when a collected suite contains an EFD candidate.
   *
   * @param {object} suite
   * @returns {{ hasNewTest: boolean, testSuite: string }|undefined}
   */
  function getEarlyFlakeDetectionSuiteCandidate (suite) {
    const tasks = suite?.tasks
    if (!tasks) return

    let candidate
    for (const task of tasks) {
      if (task.type === 'suite') {
        const nestedCandidate = getEarlyFlakeDetectionSuiteCandidate(task)
        if (nestedCandidate) {
          candidate ||= nestedCandidate
          candidate.hasNewTest ||= nestedCandidate.hasNewTest
        }
        continue
      }

      if (task.mode === 'skip' || task.mode === 'todo') continue

      const testSuite = getTestSuite(task)
      const testName = getTestName(task)
      const annotations = task.meta?.__ddTestOptAnnotations || {}
      if (
        annotations.noAutoRetry ||
        attemptToFixTests[testSuite]?.[testName] ||
        (disabledTests[testSuite]?.[testName] && !annotations.mustFail) ||
        !isEarlyFlakeDetectionTest(task, testSuite, testName)
      ) {
        continue
      }

      candidate ||= {
        hasNewTest: false,
        testSuite,
      }
      candidate.hasNewTest ||= isNewTest(testSuite, testName)
    }
    return candidate
  }

  /**
   * Returns whether a collected test is absent from the known-tests response.
   *
   * @param {string} testSuite
   * @param {string} testName
   */
  function isNewTest (testSuite, testName) {
    return !(knownTests[testSuite] || []).includes(testName)
  }

  /** @param {{ file: { filepath: string } }} task */
  function getFileProperties (task) {
    const filepath = task.file.filepath
    return testPropertiesByFilepath[filepath] || testPropertiesByFilepath[normalizePath(filepath)]
  }

  function getTestSuite (task) {
    return getFileProperties(task)?.testSuite || normalizePath(task.file.filepath)
  }

  function getIsNoWorkerInitActive () {
    try {
      // eslint-disable-next-line eslint-rules/eslint-process-env
      const value = process.env[VITEST_NO_WORKER_INIT_ACTIVE_ENV]
      return value === '1' || value === 'true'
    } catch {
      return false
    }
  }

  function getProvidedContext () {
    try {
      return parseProvidedContextValue(inject('_ddVitestWorkerSetup'))
    } catch {
      try {
        return parseProvidedContextValue(globalThis.__vitest_worker__.providedContext._ddVitestWorkerSetup)
      } catch {
        return {}
      }
    }
  }

  /**
   * Restore context serialized to keep Vitest's inline browser bootstrap script valid.
   *
   * @param {object|string|undefined} value
   * @returns {object}
   */
  function parseProvidedContextValue (value) {
    if (typeof value !== 'string' || !value.startsWith(SERIALIZED_CONTEXT_PREFIX)) return value || {}

    try {
      return JSON.parse(value.slice(SERIALIZED_CONTEXT_PREFIX.length))
    } catch {
      return {}
    }
  }
}

/**
 * Returns the RUM public API without letting application-defined accessors fail a test.
 *
 * @returns {object|undefined}
 */
function getRum () {
  try {
    return window.DD_RUM
  } catch {}
}

/**
 * Returns whether the current RUM session is active.
 *
 * @param {object|undefined} rum
 */
function getIsRumActive (rum) {
  if (!rum || typeof rum.getInternalContext !== 'function') return false

  try {
    return !!rum.getInternalContext()
  } catch {
    return false
  }
}

/**
 * Returns whether a task or any containing suite is concurrent.
 *
 * @param {object} task
 */
function isConcurrentTask (task) {
  let currentTask = task
  while (currentTask) {
    if (currentTask.concurrent === true) return true
    currentTask = currentTask.suite
  }
  return false
}

/**
 * Returns the configured retry count for numeric and object-form retry options.
 *
 * @param {object} task
 */
function getRetryLimit (task) {
  return task.meta.__ddTestOptAtrRetries ?? (typeof task.retry === 'number' ? task.retry : task.retry?.count || 0)
}

function getAttemptToFixRetryCount (task) {
  return task.meta.__ddTestOptAtfRetries ?? task.repeats
}

function getPreviousErrorCount (errorCounts, repeatCount) {
  for (let index = repeatCount - 1; index >= 0; index--) {
    if (errorCounts[index] !== undefined) {
      return errorCounts[index]
    }
  }
  return 0
}

function noopTest () {}

/**
 * Returns whether Datadog admitted this task for EFD retries.
 *
 * @param {object} task
 */
function isEarlyFlakeDetectionTask (task) {
  return task.meta.__ddTestOptEfdRetries !== undefined
}

function getTestName (task) {
  let testName = task.name
  let currentTask = task.suite

  while (currentTask) {
    if (currentTask.name) {
      testName = `${currentTask.name} ${testName}`
    }
    currentTask = currentTask.suite
  }

  return testName
}

function normalizePath (filepath) {
  return filepath.replaceAll('\\', '/')
}

/**
 * Retains evidence that RUM was active at any point observed during the attempt.
 *
 * @param {object} task
 * @param {number} attemptIndex
 */
function recordRumActivity (task, attemptIndex) {
  if (!getIsRumActive(getRum())) return

  task.meta.__ddTestOptRumActive ||= []
  task.meta.__ddTestOptRumActive[attemptIndex] = true
}

/**
 * Records cumulative errors at the end of each configured retry attempt.
 *
 * @param {object} task
 */
function recordRetryErrorCount (task) {
  const retryLimit = getRetryLimit(task)
  if (retryLimit <= 0) return

  const retryCount = task.result?.retryCount || 0
  task.meta.__ddTestOptRetryErrorCounts ||= []
  task.meta.__ddTestOptRetryErrorCounts[retryCount] = task.result?.errors?.length || 0
}

function hasNewErrors (errorCounts, attemptIndex, task) {
  const recordedErrorCount = errorCounts?.[attemptIndex]
  const previousErrorCount = recordedErrorCount ?? getPreviousErrorCount(errorCounts, attemptIndex)
  return (task.result?.errors?.length || 0) > previousErrorCount
}

function getAttemptStatus (task, errorCounts, repeatCount) {
  const errorCount = task.result?.errors?.length || 0
  if (errorCount > getPreviousErrorCount(errorCounts, repeatCount)) {
    return 'fail'
  }
  return task.result?.state === 'fail' ? 'fail' : 'pass'
}

function getManualRepeatStatus (task, errorCounts, repeatCount) {
  const errorCount = task.result?.errors?.length || 0
  return errorCount > getPreviousErrorCount(errorCounts, repeatCount) ? 'fail' : 'pass'
}

function recordAttemptToFixStatus (task, attemptIndex, onlyIfNewErrors) {
  if (task.meta.__ddTestOptAtfSkipCurrentAttempt || task.result?.state === 'skip' || task.mode === 'skip') {
    return
  }
  if (
    task.meta.__ddTestOptAtfStatuses?.includes('fail') &&
    attemptIndex >= task.meta.__ddTestOptAtfStatuses.length
  ) {
    return
  }
  if (onlyIfNewErrors && !hasNewErrors(task.meta.__ddTestOptAtfErrorCounts, attemptIndex, task)) {
    return
  }

  const status = getAttemptStatus(
    task,
    task.meta.__ddTestOptAtfErrorCounts,
    attemptIndex
  )

  task.meta.__ddTestOptAtfStatuses ||= []
  task.meta.__ddTestOptAtfErrorCounts ||= []
  task.meta.__ddTestOptAtfStatuses[attemptIndex] = status
  task.meta.__ddTestOptAtfErrorCounts[attemptIndex] = task.result?.errors?.length || 0

  if (status === 'fail') {
    task.repeats = attemptIndex
    task.meta.__ddTestOptAtfRetries = attemptIndex
  }

  if (
    attemptIndex === getAttemptToFixRetryCount(task) &&
    task.meta.__ddTestOptAtfStatuses.includes('fail') &&
    task.result?.state === 'pass'
  ) {
    task.result.state = 'fail'
  }
}

function recordManualRepeatStatus (task, attemptIndex) {
  task.meta.__ddTestOptRepeatStatuses ||= []
  task.meta.__ddTestOptRepeatErrorCounts ||= []
  task.meta.__ddTestOptRepeatStatuses[attemptIndex] = getManualRepeatStatus(
    task,
    task.meta.__ddTestOptRepeatErrorCounts,
    attemptIndex
  )
  task.meta.__ddTestOptRepeatErrorCounts[attemptIndex] = task.result?.errors?.length || 0
}
