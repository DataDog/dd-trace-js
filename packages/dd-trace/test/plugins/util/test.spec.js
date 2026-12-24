'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const context = describe
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const istanbul = require('../../../../../vendor/dist/istanbul-lib-coverage')
const { SPAN_TYPE } = require('../../../../../ext/tags')
require('../../setup/core')
const getConfig = require('../../../src/config')
const Span = require('../../../src/opentracing/span')

const {
  getTestParametersString,
  getTestLevelsMetadataTags,
  getTestSuitePath,
  getCodeOwnersFileEntries,
  getCodeOwnersForFilename,
  getCoveredFilenamesFromCoverage,
  getCoveredFilesFromCoverage,
  getExecutableFilesFromCoverage,
  getLineCoverageBitmap,
  getTestCoverageLinesData,
  getTestCoverageLinesPercentage,
  applySkippedCoverageToCoverage,
  detachPriorSessionCoverage,
  finalizeSessionGlobalCoverage,
  mergeCoverage,
  resetCoverage,
  restoreCoverage,
  removeInvalidMetadata,
  parseAnnotations,
  getIsFaultyEarlyFlakeDetection,
  getTestSessionName,
  getNumFromKnownTests,
  getModifiedFilesFromDiff,
  isModifiedTest,
  recordTestManagementExecution,
  recordAttemptToFixExecution,
  collectAttemptToFixExecutionsFromTraces,
  collectTestOptimizationSummariesFromTraces,
  formatTestManagementSummary,
  formatAttemptToFixSummary,
  logAttemptToFixTestExecution,
  logTestOptimizationSummary,
  getTestOptimizationRequestResults,
  getLibraryCapabilitiesTags,
  finishAllTraceSpans,
  getTestParentSpan,
  setRumTestCorrelation,
  setRumTestTags,
  setExpectedEmptyTestSessionTags,
  TEST_SESSION_EMPTY_REASON,
  TEST_SKIP_REASON,
  TEST_STATUS,
  TEST_BROWSER_VERSION,
  TEST_IS_RUM_ACTIVE,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  getTestLocation,
  getFileAndLineNumberFromError,
  getNonDependencyStackFramesFromError,
} = require('../../../src/plugins/util/test')

const {
  CI_GIT_MERGE_COMMIT_SHA,
  CI_JOB_NAME,
  CI_PIPELINE_DISPLAY_NAME,
  CI_PIPELINE_URL,
  CI_PROVIDER_NAME,
  GIT_COMMIT_SHA,
  GIT_REPOSITORY_URL,
} = require('../../../src/plugins/util/tags')
const {
  TELEMETRY_GIT_COMMIT_SHA_DISCREPANCY,
  TELEMETRY_GIT_SHA_MATCH,
} = require('../../../src/ci-visibility/telemetry')

describe('finishAllTraceSpans', () => {
  it('does not finish completed spans twice', () => {
    const tracer = { _config: getConfig() }
    const processor = { process () {} }
    const prioritySampler = { sample () {} }
    const rootSpan = new Span(tracer, processor, prioritySampler, { operationName: 'root' })
    const completedSpan = new Span(tracer, processor, prioritySampler, {
      operationName: 'completed',
      parent: rootSpan.context(),
    })
    const activeSpan = new Span(tracer, processor, prioritySampler, {
      operationName: 'active',
      parent: rootSpan.context(),
    })
    sinon.spy(completedSpan, 'finish')
    sinon.spy(activeSpan, 'finish')
    completedSpan.finish()
    completedSpan.finish.resetHistory()

    finishAllTraceSpans(rootSpan)

    sinon.assert.notCalled(completedSpan.finish)
    sinon.assert.calledOnceWithExactly(activeSpan.finish)
  })
})

describe('setExpectedEmptyTestSessionTags', () => {
  for (const [reason, explanation] of [
    ['zero_tests', 'No tests were detected'],
    ['all_tests_skipped', 'All tests were skipped'],
    ['zero_test_shard', 'No tests were assigned to this shard'],
    ['test_discovery', 'Test discovery only (--list)'],
  ]) {
    it(`explains ${reason} on both the session and module`, () => {
      const testSessionSpan = { setTag: sinon.spy() }
      const testModuleSpan = { setTag: sinon.spy() }

      setExpectedEmptyTestSessionTags(testSessionSpan, testModuleSpan, reason)

      for (const span of [testSessionSpan, testModuleSpan]) {
        sinon.assert.calledWithExactly(span.setTag, TEST_STATUS, 'skip')
        sinon.assert.calledWithExactly(span.setTag, TEST_SKIP_REASON, explanation)
        sinon.assert.calledWithExactly(span.setTag, TEST_SESSION_EMPTY_REASON, reason)
      }
    })
  }

  it('marks the session when an empty run does not create a module', () => {
    const testSessionSpan = { setTag: sinon.spy() }

    setExpectedEmptyTestSessionTags(testSessionSpan, undefined, 'zero_tests')

    sinon.assert.calledWithExactly(testSessionSpan.setTag, TEST_STATUS, 'skip')
    sinon.assert.calledWithExactly(testSessionSpan.setTag, TEST_SKIP_REASON, 'No tests were detected')
    sinon.assert.calledWithExactly(testSessionSpan.setTag, TEST_SESSION_EMPTY_REASON, 'zero_tests')
  })
})

describe('library capabilities', () => {
  it('advertises TIA for Vitest unless the execution mode does not support it', () => {
    assert.strictEqual(
      getLibraryCapabilitiesTags('vitest', '4.0.0')[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS],
      '1'
    )
    assert.strictEqual(
      getLibraryCapabilitiesTags('vitest', '4.0.0', {
        omitTestImpactAnalysis: true,
      })[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS],
      undefined
    )
  })
})

describe('RUM test correlation', () => {
  const tracer = { _config: getConfig() }
  const processor = { process () {} }
  const prioritySampler = { sample () {} }

  /**
   * @param {import('../../../src/opentracing/span_context')|undefined} parent
   * @param {Record<string, string>} [tags]
   */
  function createSpan (parent, tags) {
    return new Span(tracer, processor, prioritySampler, {
      operationName: 'test',
      parent,
      tags,
    })
  }

  it('sets correlation metadata on an active test span', () => {
    const testSpan = createSpan(undefined, { [SPAN_TYPE]: 'test' })
    const context = {
      isRumActive: false,
      browserVersion: undefined,
      testExecutionId: undefined,
    }

    assert.strictEqual(setRumTestCorrelation(context, testSpan), testSpan)
    assert.strictEqual(context.testExecutionId, testSpan.context().toTraceId())
    assert.strictEqual(testSpan.context().getTag(TEST_IS_RUM_ACTIVE), undefined)
    assert.strictEqual(testSpan.context().getTag(TEST_BROWSER_VERSION), undefined)
  })

  it('sets correlation metadata on the test ancestor of an active child span', () => {
    const testSpan = createSpan(undefined, { [SPAN_TYPE]: 'test' })
    const childSpan = createSpan(testSpan.context())
    const context = {
      isRumActive: true,
      browserVersion: '1.2.3',
      testExecutionId: undefined,
    }

    assert.strictEqual(setRumTestCorrelation(context, childSpan), testSpan)
    assert.strictEqual(context.testExecutionId, testSpan.context().toTraceId())
    assert.strictEqual(testSpan.context().getTag(TEST_IS_RUM_ACTIVE), 'true')
    assert.strictEqual(testSpan.context().getTag(TEST_BROWSER_VERSION), '1.2.3')
    assert.strictEqual(childSpan.context().getTag(TEST_IS_RUM_ACTIVE), undefined)
    assert.strictEqual(childSpan.context().getTag(TEST_BROWSER_VERSION), undefined)
  })

  it('does not mutate context without an active span', () => {
    const context = {
      isRumActive: true,
      browserVersion: '1.2.3',
      testExecutionId: undefined,
    }

    assert.strictEqual(setRumTestCorrelation(context, undefined), undefined)
    assert.strictEqual(context.testExecutionId, undefined)
  })

  it('does not mutate context when the active trace has no test span', () => {
    const span = createSpan()
    const context = {
      isRumActive: true,
      browserVersion: '1.2.3',
      testExecutionId: undefined,
    }

    assert.strictEqual(setRumTestCorrelation(context, span), undefined)
    assert.strictEqual(context.testExecutionId, undefined)
    assert.strictEqual(span.context().getTag(TEST_IS_RUM_ACTIVE), undefined)
    assert.strictEqual(span.context().getTag(TEST_BROWSER_VERSION), undefined)
  })

  it('sets only the available RUM tags', () => {
    const testSpan = createSpan(undefined, { [SPAN_TYPE]: 'test' })

    setRumTestTags(testSpan, true, undefined)

    assert.strictEqual(testSpan.context().getTag(TEST_IS_RUM_ACTIVE), 'true')
    assert.strictEqual(testSpan.context().getTag(TEST_BROWSER_VERSION), undefined)
  })

  it('uses a preallocated test execution ID for the test trace', () => {
    const parentSpan = {}
    const extract = sinon.stub().returns(parentSpan)

    assert.strictEqual(getTestParentSpan({ extract }, '123456789'), parentSpan)
    sinon.assert.calledOnceWithExactly(extract, 'text_map', {
      'x-datadog-trace-id': '123456789',
      'x-datadog-parent-id': '0000000000000000',
    })
  })

  it('generates a test execution ID when none is preallocated', () => {
    const parentSpan = {}
    const extract = sinon.stub().returns(parentSpan)

    assert.strictEqual(getTestParentSpan({ extract }), parentSpan)
    sinon.assert.calledOnce(extract)
    assert.match(extract.firstCall.args[1]['x-datadog-trace-id'], /^\d+$/)
    assert.strictEqual(extract.firstCall.args[1]['x-datadog-parent-id'], '0000000000000000')
  })
})

describe('getTestOptimizationRequestResults', () => {
  it('starts known tests, test management, skippable, and modified files requests together when enabled', async () => {
    const startedRequests = []
    let resolveKnownTests
    let resolveTestManagementTests
    let resolveSkippableSuites
    let resolveModifiedFiles

    const getKnownTests = sinon.stub().callsFake(() => new Promise(resolve => {
      startedRequests.push('known-tests')
      resolveKnownTests = resolve
    }))
    const getTestManagementTests = sinon.stub().callsFake(() => new Promise(resolve => {
      startedRequests.push('test-management-tests')
      resolveTestManagementTests = resolve
    }))
    const getSkippableSuites = sinon.stub().callsFake(() => new Promise(resolve => {
      startedRequests.push('skippable-suites')
      resolveSkippableSuites = resolve
    }))
    const getModifiedFiles = sinon.stub().callsFake(() => new Promise(resolve => {
      startedRequests.push('modified-files')
      resolveModifiedFiles = resolve
    }))

    const requestResultsPromise = getTestOptimizationRequestResults({
      isKnownTestsEnabled: true,
      isTestManagementTestsEnabled: true,
      isSuitesSkippingEnabled: true,
      isImpactedTestsEnabled: true,
      getKnownTests,
      getTestManagementTests,
      getSkippableSuites,
      getModifiedFiles,
    })

    assert.deepStrictEqual(startedRequests, [
      'known-tests',
      'test-management-tests',
      'skippable-suites',
      'modified-files',
    ])
    sinon.assert.calledOnce(getKnownTests)
    sinon.assert.calledOnce(getTestManagementTests)
    sinon.assert.calledOnce(getSkippableSuites)
    sinon.assert.calledOnce(getModifiedFiles)

    resolveModifiedFiles({ err: null, modifiedFiles: { 'test/a.spec.js': [1] } })
    resolveSkippableSuites({ skippableSuites: [] })
    resolveTestManagementTests({ testManagementTests: { jest: {} } })
    resolveKnownTests({ knownTests: { jest: {} } })

    assert.deepStrictEqual(await requestResultsPromise, {
      knownTestsResponse: { knownTests: { jest: {} } },
      testManagementTestsResponse: { testManagementTests: { jest: {} } },
      skippableSuitesResponse: { skippableSuites: [] },
      modifiedFilesResponse: { err: null, modifiedFiles: { 'test/a.spec.js': [1] } },
    })
  })

  it('starts each supported request only when its feature is enabled', async () => {
    const getKnownTests = sinon.stub().resolves({ knownTests: { jest: {} } })
    const getTestManagementTests = sinon.stub().resolves({ testManagementTests: { jest: {} } })
    const getSkippableSuites = sinon.stub().resolves({ skippableSuites: [] })

    const requestResults = await getTestOptimizationRequestResults({
      isKnownTestsEnabled: true,
      isTestManagementTestsEnabled: false,
      isSuitesSkippingEnabled: true,
      getKnownTests,
      getTestManagementTests,
      getSkippableSuites,
    })

    assert.deepStrictEqual(requestResults, {
      knownTestsResponse: { knownTests: { jest: {} } },
      skippableSuitesResponse: { skippableSuites: [] },
    })

    sinon.assert.calledOnce(getKnownTests)
    sinon.assert.notCalled(getTestManagementTests)
    sinon.assert.calledOnce(getSkippableSuites)
  })

  it('does not start skippable requests for frameworks without a skippable request factory', async () => {
    const getKnownTests = sinon.stub()
    const getTestManagementTests = sinon.stub()

    assert.deepStrictEqual(
      await getTestOptimizationRequestResults({
        isKnownTestsEnabled: false,
        isTestManagementTestsEnabled: false,
        isSuitesSkippingEnabled: true,
        getKnownTests,
        getTestManagementTests,
      }),
      {}
    )

    sinon.assert.notCalled(getKnownTests)
    sinon.assert.notCalled(getTestManagementTests)
  })

  it('uses successful responses when another request rejects before the caller awaits results', async () => {
    const rejection = new Error('test optimization request failed')
    const getKnownTests = sinon.stub().returns(new Promise(resolve => {
      setImmediate(() => resolve({ knownTests: { jest: {} } }))
    }))
    const getTestManagementTests = sinon.stub().rejects(rejection)
    const getSkippableSuites = sinon.stub().throws(rejection)

    const requestResultsPromise = getTestOptimizationRequestResults({
      isKnownTestsEnabled: true,
      isTestManagementTestsEnabled: true,
      isSuitesSkippingEnabled: true,
      getKnownTests,
      getTestManagementTests,
      getSkippableSuites,
    })

    await new Promise(resolve => setImmediate(resolve))

    const requestResults = await requestResultsPromise
    assert.deepStrictEqual(requestResults.knownTestsResponse, { knownTests: { jest: {} } })
    assert.strictEqual(requestResults.testManagementTestsResponse.err, rejection)
    assert.strictEqual(requestResults.skippableSuitesResponse.err, rejection)
  })
})

describe('getTestParametersString', () => {
  it('returns formatted test parameters and removes params from input', () => {
    const input = { test_stuff: [['params'], [{ b: 'c' }]] }
    assert.strictEqual(getTestParametersString(input, 'test_stuff'),
      JSON.stringify({ arguments: ['params'], metadata: {} })
    )
    assert.deepStrictEqual(input, { test_stuff: [[{ b: 'c' }]] })
    assert.strictEqual(getTestParametersString(input, 'test_stuff'),
      JSON.stringify({ arguments: [{ b: 'c' }], metadata: {} })
    )
    assert.deepStrictEqual(input, { test_stuff: [] })
  })

  it('does not crash when test name is not found and does not modify input', () => {
    const input = { test_stuff: [['params'], ['params2']] }
    assert.strictEqual(getTestParametersString(input, 'test_not_present'), '')
    assert.deepStrictEqual(input, { test_stuff: [['params'], ['params2']] })
  })

  it('does not crash when parameters can not be serialized and removes params from input', () => {
    const circular = { a: 'b' }
    circular.b = circular

    const input = { test_stuff: [[circular], ['params2']] }
    assert.strictEqual(getTestParametersString(input, 'test_stuff'), '')
    assert.deepStrictEqual(input, { test_stuff: [['params2']] })
    assert.strictEqual(getTestParametersString(input, 'test_stuff'),
      JSON.stringify({ arguments: ['params2'], metadata: {} })
    )
  })
})

describe('getTestLevelsMetadataTags', () => {
  it('keeps only allowlisted CI and Git tags', () => {
    const testLevelsMetadataTags = getTestLevelsMetadataTags({
      [CI_JOB_NAME]: 'test',
      [CI_PIPELINE_DISPLAY_NAME]: 'Pipeline Display Name',
      [CI_PIPELINE_URL]: 'https://github.com/DataDog/dd-trace-js/actions/runs/1',
      [CI_PROVIDER_NAME]: 'github',
      [GIT_COMMIT_SHA]: '1234567890abcdef',
      [GIT_REPOSITORY_URL]: 'https://github.com/DataDog/dd-trace-js.git',
      'ci.custom': 'custom-ci-value',
      'git.custom': 'custom-git-value',
      'test.command': 'npm test',
    })

    assert.deepStrictEqual(testLevelsMetadataTags, {
      [CI_JOB_NAME]: 'test',
      [CI_PIPELINE_DISPLAY_NAME]: 'Pipeline Display Name',
      [CI_PIPELINE_URL]: 'https://github.com/DataDog/dd-trace-js/actions/runs/1',
      [CI_PROVIDER_NAME]: 'github',
      [GIT_COMMIT_SHA]: '1234567890abcdef',
      [GIT_REPOSITORY_URL]: 'https://github.com/DataDog/dd-trace-js.git',
    })
  })
})

describe('getTestSuitePath', () => {
  it('returns sourceRoot if the test path is falsy', () => {
    const sourceRoot = '/users/opt'
    const testSuitePath = getTestSuitePath(undefined, sourceRoot)
    assert.strictEqual(testSuitePath, sourceRoot)
  })

  it('returns sourceRoot if the test path has the same value', () => {
    const sourceRoot = '/users/opt'
    const testSuiteAbsolutePath = sourceRoot
    const testSuitePath = getTestSuitePath(testSuiteAbsolutePath, sourceRoot)
    assert.strictEqual(testSuitePath, sourceRoot)
  })
})

describe('getTestSessionName', () => {
  let originalEnv

  function getTestSessionNameWithMajor (ddMajor) {
    const loadLage = proxyquire.noPreserveCache()
    const lage = loadLage('../../../src/ci-visibility/lage', {
      '../../../../version': { DD_MAJOR: ddMajor },
    })

    const loadTest = proxyquire.noPreserveCache()
    return loadTest('../../../src/plugins/util/test', {
      '../../ci-visibility/lage': lage,
    }).getTestSessionName
  }

  beforeEach(() => {
    originalEnv = { ...process.env }
    delete process.env.DD_ENABLE_LAGE_PACKAGE_NAME
    delete process.env.LAGE_PACKAGE_NAME
    delete process.env.DD_TEST_SESSION_NAME
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('returns the explicit test optimization session name from config', () => {
    process.env.DD_ENABLE_LAGE_PACKAGE_NAME = 'true'
    process.env.LAGE_PACKAGE_NAME = 'lage-package'

    const testSessionName = getTestSessionName({ DD_TEST_SESSION_NAME: 'explicit-session' }, 'jest', {})

    assert.strictEqual(testSessionName, 'explicit-session')
  })

  it('returns the current Lage package name when enabled', () => {
    process.env.DD_ENABLE_LAGE_PACKAGE_NAME = 'true'
    process.env.LAGE_PACKAGE_NAME = 'lage-package-a'

    assert.strictEqual(getTestSessionName({}, 'jest', {}), 'lage-package-a')

    process.env.LAGE_PACKAGE_NAME = 'lage-package-b'

    assert.strictEqual(getTestSessionName({}, 'jest', {}), 'lage-package-b')
  })

  it('returns the current Lage package name by default in v6', () => {
    process.env.LAGE_PACKAGE_NAME = 'lage-package'
    const getTestSessionName = getTestSessionNameWithMajor(6)

    assert.strictEqual(getTestSessionName({}, 'jest', {}), 'lage-package')
  })

  it('does not return the current Lage package name by default in v5', () => {
    process.env.LAGE_PACKAGE_NAME = 'lage-package'
    const getTestSessionName = getTestSessionNameWithMajor(5)

    assert.strictEqual(getTestSessionName({}, 'jest', {}), 'jest')
  })
})

describe('attempt to fix summary', () => {
  it('reports when every attempt to fix execution passes', () => {
    const executions = new Map()

    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'passes',
      status: 'pass',
    })
    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'passes',
      status: 'pass',
    })

    assert.strictEqual(
      formatAttemptToFixSummary(executions),
      'Attempt to fix passed: all 2 execution(s) passed for 1 test(s).'
    )
  })

  it('reports failed executions without error messages', () => {
    const executions = new Map()

    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'fails',
      status: 'fail',
    })

    const summary = formatAttemptToFixSummary(executions)

    assert.match(summary, /Attempt to fix failed: 1 of 1 execution\(s\) failed across 1 of 1 test\(s\)\./)
    assert.match(summary, /suite\.js › fails/)
    assert.ok(!summary.includes('Errors are suppressed because'), `Got: ${inspect(summary)}`)
    assert.ok(!summary.includes('Error:'), `Got: ${inspect(summary)}`)
    assert.ok(!summary.includes('execution 1:'), `Got: ${inspect(summary)}`)
  })

  it('reports when quarantine and disabled were ignored for attempt to fix', () => {
    const executions = new Map()

    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'passes',
      status: 'pass',
      isDisabled: true,
    })
    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'fails',
      status: 'fail',
      isQuarantined: true,
    })

    const summary = formatAttemptToFixSummary(executions)

    assert.match(summary, /Attempt to fix failed: 1 of 2 execution\(s\) failed across 1 of 2 test\(s\)\./)
    assert.match(summary, /suite\.js › fails/)
    assert.match(summary, /suite\.js › passes/)
    assert.match(summary, /Test was marked as quarantined but was not quarantined because it is attempt to fix\./)
    assert.match(summary, /Test was marked as disabled but was run because it is attempt to fix\./)
  })

  it('reports ignored quarantine and disabled for passing attempt to fix tests', () => {
    const executions = new Map()

    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'passes',
      status: 'pass',
      isDisabled: true,
      isQuarantined: true,
    })

    const summary = formatAttemptToFixSummary(executions)

    assert.match(summary, /Attempt to fix passed: all 1 execution\(s\) passed for 1 test\(s\)\./)
    assert.match(summary, /suite\.js › passes/)
    assert.match(summary, /Test was marked as disabled but was run because it is attempt to fix\./)
    assert.match(summary, /Test was marked as quarantined but was not quarantined because it is attempt to fix\./)
  })

  it('lists each failed test once', () => {
    const executions = new Map()

    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'fails sometimes',
      status: 'fail',
    })
    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'fails sometimes',
      status: 'pass',
    })
    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'fails sometimes',
      status: 'fail',
    })
    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'always fails',
      status: 'fail',
    })

    const summary = formatAttemptToFixSummary(executions)

    assert.match(summary, /Attempt to fix failed: 3 of 4 execution\(s\) failed across 2 of 2 test\(s\)\./)
    assert.match(summary, /suite\.js › fails sometimes/)
    assert.match(summary, /suite\.js › always fails/)
    assert.strictEqual(summary.match(/suite\.js › fails sometimes/g).length, 1)
    assert.doesNotMatch(summary, /execution \d+:/)
  })

  it('keeps colliding suite and test display names as separate attempt to fix tests', () => {
    const executions = new Map()

    recordAttemptToFixExecution(executions, {
      testSuite: 'a › b',
      testName: 'c',
      status: 'pass',
      isDisabled: true,
    })
    recordAttemptToFixExecution(executions, {
      testSuite: 'a',
      testName: 'b › c',
      status: 'fail',
      isQuarantined: true,
    })

    const summary = formatAttemptToFixSummary(executions)

    assert.strictEqual(executions.size, 2)
    assert.match(summary, /Attempt to fix failed: 1 of 2 execution\(s\) failed across 1 of 2 test\(s\)\./)
    assert.strictEqual(summary.match(/a › b › c/g).length, 2)
  })

  it('collects attempt to fix executions from worker traces', () => {
    const executions = new Map()
    const traces = [
      [
        {
          meta: {
            'test.test_management.is_attempt_to_fix': 'true',
            'test.suite': 'worker-suite.js',
            'test.name': 'worker test',
            'test.status': 'fail',
            'test.test_management.is_quarantined': 'true',
            'error.message': 'worker failure',
            'error.stack': 'Error: worker failure\n    at worker-suite.js:10:5',
          },
        },
      ],
    ]

    collectAttemptToFixExecutionsFromTraces(traces, executions)

    const summary = formatAttemptToFixSummary(executions)
    assert.match(summary, /worker-suite\.js › worker test/)
    assert.ok(!summary.includes('worker failure'), `Got: ${inspect(summary)}`)
    assert.ok(!summary.includes('worker-suite.js:10:5'), `Got: ${inspect(summary)}`)
    assert.ok(!summary.includes('Errors are suppressed because'), `Got: ${inspect(summary)}`)
    assert.match(summary, /Test was marked as quarantined but was not quarantined because it is attempt to fix\./)
  })

  it('collects attempt to fix executions and dynamic names from the same worker traces', () => {
    const executions = new Map()
    const newTestsWithDynamicNames = new Set()
    const traces = [
      [
        {
          meta: {
            'test.test_management.is_attempt_to_fix': 'true',
            'test.test_management.is_test_disabled': 'true',
            'test.suite': 'worker-suite.js',
            'test.name': 'worker test',
            'test.status': 'pass',
          },
        },
        {
          meta: {
            '_dd.has_dynamic_name': 'true',
            'test.suite': 'dynamic-suite.js',
            'test.name': 'dynamic 123',
          },
        },
      ],
    ]

    collectTestOptimizationSummariesFromTraces(traces, {
      attemptToFixExecutions: executions,
      newTestsWithDynamicNames,
    })

    assert.deepStrictEqual([...newTestsWithDynamicNames], ['dynamic-suite.js › dynamic 123'])
    assert.match(formatAttemptToFixSummary(executions), /worker-suite\.js › worker test/)
  })

  it('logs and clears the attempt to fix summary', () => {
    const executions = new Map()
    const consoleWarn = sinon.stub(console, 'warn')

    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'passes',
      status: 'pass',
    })

    try {
      logTestOptimizationSummary({ attemptToFixExecutions: executions })
    } finally {
      consoleWarn.restore()
    }

    assert.strictEqual(executions.size, 0)
    assert.strictEqual(consoleWarn.callCount, 1)
    assert.match(consoleWarn.firstCall.args[0], /Datadog Test Optimization/)
    assert.match(consoleWarn.firstCall.args[0], /Attempt to fix passed/)
  })

  it('logs a compact progress line when an attempt to fix execution starts', () => {
    const consoleWarn = sinon.stub(console, 'warn')

    try {
      logAttemptToFixTestExecution('suite.js', 'test name')
    } finally {
      consoleWarn.restore()
    }

    assert.strictEqual(consoleWarn.callCount, 1)
    assert.strictEqual(
      consoleWarn.firstCall.args[0],
      'Datadog Test Optimization: attempting to fix suite.js › test name'
    )
  })

  it('does not split Unicode test names when truncating the start', () => {
    const consoleWarn = sinon.stub(console, 'warn')
    const suite = `a😀${'b'.repeat(58)}`
    const testName = 'c'.repeat(100)

    try {
      logAttemptToFixTestExecution(suite, testName)
    } finally {
      consoleWarn.restore()
    }

    assert.strictEqual(consoleWarn.callCount, 1)
    assert.strictEqual(
      consoleWarn.firstCall.args[0],
      `Datadog Test Optimization: attempting to fix …${'b'.repeat(58)} › ` +
      `${'c'.repeat(48)}…${'c'.repeat(48)}`
    )
  })

  it('logs the attempt to fix progress line once for a test effort', () => {
    const consoleWarn = sinon.stub(console, 'warn')
    const loggedAttemptToFixTests = new Set()

    try {
      logAttemptToFixTestExecution('suite.js', 'test name', loggedAttemptToFixTests)
      logAttemptToFixTestExecution('suite.js', 'test name', loggedAttemptToFixTests)
      logAttemptToFixTestExecution('suite.js', 'other test', loggedAttemptToFixTests)
    } finally {
      consoleWarn.restore()
    }

    assert.strictEqual(consoleWarn.callCount, 2)
    assert.strictEqual(
      consoleWarn.firstCall.args[0],
      'Datadog Test Optimization: attempting to fix suite.js › test name'
    )
    assert.strictEqual(
      consoleWarn.secondCall.args[0],
      'Datadog Test Optimization: attempting to fix suite.js › other test'
    )
  })

  it('uses the suite and test tuple to deduplicate attempt to fix progress lines', () => {
    const consoleWarn = sinon.stub(console, 'warn')
    const loggedAttemptToFixTests = new Set()

    try {
      logAttemptToFixTestExecution('a › b', 'c', loggedAttemptToFixTests)
      logAttemptToFixTestExecution('a', 'b › c', loggedAttemptToFixTests)
    } finally {
      consoleWarn.restore()
    }

    assert.strictEqual(consoleWarn.callCount, 2)
    assert.strictEqual(loggedAttemptToFixTests.size, 2)
  })

  it('combines attempt to fix and dynamic name sections into one session report', () => {
    const executions = new Map()
    const newTestsWithDynamicNames = new Set(['dynamic-suite.js › dynamic test 123'])
    const consoleWarn = sinon.stub(console, 'warn')

    recordAttemptToFixExecution(executions, {
      testSuite: 'suite.js',
      testName: 'passes',
      status: 'pass',
    })

    try {
      logTestOptimizationSummary({ attemptToFixExecutions: executions, newTestsWithDynamicNames })
    } finally {
      consoleWarn.restore()
    }

    assert.strictEqual(consoleWarn.callCount, 1)
    assert.strictEqual(executions.size, 0)
    assert.strictEqual(newTestsWithDynamicNames.size, 0)
    assert.match(consoleWarn.firstCall.args[0], /Attempt to fix passed/)
    assert.match(consoleWarn.firstCall.args[0], /dynamic-suite\.js › dynamic test 123/)
  })
})

describe('test management summary', () => {
  it('does not read report configuration for unmanaged tests', () => {
    const getValueFromEnvSources = sinon.stub()
    const loadTest = proxyquire.noPreserveCache()
    const { recordTestManagementExecution: recordExecution } = loadTest(
      '../../../src/plugins/util/test',
      {
        '../../config/helper': {
          getValueFromEnvSources,
        },
      }
    )
    const executions = new Map()

    recordExecution({
      testSuite: 'unmanaged.spec.js',
      testName: 'passes',
      status: 'pass',
    }, executions)

    assert.strictEqual(getValueFromEnvSources.callCount, 0)
    assert.strictEqual(executions.size, 0)
  })

  it('reports effective disabled and quarantined actions once per test', () => {
    const executions = new Map()

    recordTestManagementExecution({
      testSuite: 'disabled.spec.js',
      testName: 'is skipped',
      status: 'skip',
      isDisabled: true,
      isQuarantined: true,
    }, executions)
    recordTestManagementExecution({
      testSuite: 'quarantined.spec.js',
      testName: 'does not fail the session',
      status: 'fail',
      isQuarantined: true,
    }, executions)
    recordTestManagementExecution({
      testSuite: 'quarantined.spec.js',
      testName: 'does not fail the session',
      status: 'fail',
      isQuarantined: true,
    }, executions)
    recordTestManagementExecution({
      testSuite: 'attempt-to-fix.spec.js',
      testName: 'takes precedence',
      status: 'fail',
      isAttemptToFix: true,
      isDisabled: true,
      isQuarantined: true,
    }, executions)

    assert.strictEqual(executions.size, 2)
    assert.strictEqual(
      formatTestManagementSummary(executions),
      'Test Management\n' +
      '  Disabled: 1 test skipped.\n' +
      '  Quarantined: 1 test run; 1 failure did not affect the test session.\n' +
      '\n' +
      '  Affected tests:\n' +
      '  • [disabled] disabled.spec.js › is skipped\n' +
      '  • [quarantined, failed] quarantined.spec.js › does not fail the session'
    )
  })

  it('keeps colliding suite and test display names as separate managed tests', () => {
    const executions = new Map()

    recordTestManagementExecution({
      testSuite: 'a › b',
      testName: 'c',
      status: 'skip',
      isDisabled: true,
    }, executions)
    recordTestManagementExecution({
      testSuite: 'a',
      testName: 'b › c',
      status: 'fail',
      isQuarantined: true,
    }, executions)

    const summary = formatTestManagementSummary(executions)

    assert.strictEqual(executions.size, 2)
    assert.match(summary, /Disabled: 1 test skipped\./)
    assert.match(summary, /Quarantined: 1 test run; 1 failure did not affect the test session\./)
    assert.strictEqual(summary.match(/a › b › c/g).length, 2)
  })

  it('collects disabled and quarantined actions from worker traces', () => {
    const executions = new Map()
    const traces = [
      [
        {
          meta: {
            'test.test_management.is_test_disabled': 'true',
            'test.suite': 'disabled.spec.js',
            'test.name': 'is skipped',
            'test.status': 'skip',
          },
        },
        {
          meta: {
            'test.test_management.is_quarantined': 'true',
            'test.suite': 'quarantined.spec.js',
            'test.name': 'fails',
            'test.status': 'fail',
          },
        },
      ],
    ]

    collectTestOptimizationSummariesFromTraces(traces, { testManagementExecutions: executions })

    assert.match(formatTestManagementSummary(executions), /Disabled: 1 test skipped\./)
    assert.match(
      formatTestManagementSummary(executions),
      /Quarantined: 1 test run; 1 failure did not affect the test session\./
    )
  })

  it('reports when every quarantined test passes', () => {
    const executions = new Map()

    recordTestManagementExecution({
      testSuite: 'quarantined.spec.js',
      testName: 'passes',
      status: 'pass',
      isQuarantined: true,
    }, executions)

    assert.strictEqual(
      formatTestManagementSummary(executions),
      'Test Management\n' +
      '  Quarantined: 1 test run; all passed.\n' +
      '\n' +
      '  Affected tests:\n' +
      '  • [quarantined, passed] quarantined.spec.js › passes'
    )
  })

  it('does not report quarantined tests that did not run', () => {
    const executions = new Map()

    recordTestManagementExecution({
      testSuite: 'quarantined.spec.js',
      testName: 'is skipped',
      status: 'skip',
      isQuarantined: true,
    }, executions)
    recordTestManagementExecution({
      testSuite: 'quarantined.spec.js',
      testName: 'is pending',
      isQuarantined: true,
    }, executions)

    assert.strictEqual(executions.size, 0)
    assert.strictEqual(formatTestManagementSummary(executions), '')
  })

  it('omits names when more than five tests are affected', () => {
    const executions = new Map()
    const consoleWarn = sinon.stub(console, 'warn')

    for (let index = 0; index < 6; index++) {
      recordTestManagementExecution({
        testSuite: 'suite.js',
        testName: `disabled ${index}`,
        status: 'skip',
        isDisabled: true,
      }, executions)
    }

    try {
      logTestOptimizationSummary({ testManagementExecutions: executions })
    } finally {
      consoleWarn.restore()
    }

    assert.strictEqual(consoleWarn.callCount, 1)
    assert.match(consoleWarn.firstCall.args[0], /Disabled: 6 tests skipped\./)
    assert.match(consoleWarn.firstCall.args[0], /Individual test names omitted because 6 tests were affected\./)
    assert.doesNotMatch(consoleWarn.firstCall.args[0], /disabled 0/)
    assert.match(consoleWarn.firstCall.args[0], /DD_TEST_MANAGEMENT_REPORT_ENABLED=false/)
  })

  it('keeps every displayed test on one bounded line', () => {
    const executions = new Map()
    const longSuite = `packages/${'nested/'.repeat(30)}long.spec.js`
    const longName = `outer context ${'middle '.repeat(30)}\nunique suffix`

    recordTestManagementExecution({
      testSuite: longSuite,
      testName: longName,
      status: 'skip',
      isDisabled: true,
    }, executions)

    const summary = formatTestManagementSummary(executions)
    const detailLine = summary.split('\n').find(line => line.includes('[disabled]'))

    assert.ok(detailLine)
    assert.ok(detailLine.length <= 177, `Got line with ${detailLine.length} characters: ${detailLine}`)
    assert.ok(!detailLine.includes('\n'))
    assert.match(detailLine, /…/)
    assert.match(detailLine, /unique suffix/)
  })

  it('does not split Unicode test names when truncating the middle', () => {
    const executions = new Map()
    const testName = `${'a'.repeat(79)}😀${'b'.repeat(80)}`

    recordTestManagementExecution({
      testName,
      status: 'skip',
      isDisabled: true,
    }, executions)

    const summary = formatTestManagementSummary(executions)
    const detailLine = summary.split('\n').find(line => line.includes('[disabled]'))

    assert.strictEqual(detailLine, `  • [disabled] ${'a'.repeat(79)}…${'b'.repeat(79)}`)
  })

  it('strips terminal control sequences from displayed test names', () => {
    const executions = new Map()

    recordTestManagementExecution({
      testSuite: '\x1b[2Jsuite.js',
      testName: '\x1b]8;;https://example.com\x07linked\x1b]8;;\x07 \x07name',
      status: 'skip',
      isDisabled: true,
    }, executions)

    const summary = formatTestManagementSummary(executions)
    const detailLine = summary.split('\n').find(line => line.includes('[disabled]'))

    assert.strictEqual(detailLine, '  • [disabled] suite.js › linked name')
  })

  it('can disable the end-of-session report without retaining results', () => {
    const executions = new Map()
    const attemptToFixExecutions = new Map()
    const newTestsWithDynamicNames = new Set()
    const consoleWarn = sinon.stub(console, 'warn')
    process.env.DD_TEST_MANAGEMENT_REPORT_ENABLED = 'false'

    recordTestManagementExecution({
      testSuite: 'suite.js',
      testName: 'disabled',
      status: 'skip',
      isDisabled: true,
    }, executions)
    assert.strictEqual(executions.size, 0)

    recordAttemptToFixExecution(attemptToFixExecutions, {
      testSuite: 'suite.js',
      testName: 'attempt to fix',
      status: 'pass',
    })
    assert.strictEqual(attemptToFixExecutions.size, 0)

    try {
      logTestOptimizationSummary({
        attemptToFixExecutions,
        newTestsWithDynamicNames,
        testManagementExecutions: executions,
      })
    } finally {
      delete process.env.DD_TEST_MANAGEMENT_REPORT_ENABLED
      consoleWarn.restore()
    }

    assert.strictEqual(consoleWarn.callCount, 0)
    assert.strictEqual(attemptToFixExecutions.size, 0)
    assert.strictEqual(newTestsWithDynamicNames.size, 0)
    assert.strictEqual(executions.size, 0)
  })
})

describe('getCodeOwnersFileEntries', () => {
  it('returns code owners entries', () => {
    const rootDir = path.join(__dirname, '__test__')
    const codeOwnersFileEntries = getCodeOwnersFileEntries(rootDir)

    assert.deepStrictEqual(codeOwnersFileEntries[0], {
      pattern: 'packages/dd-trace/test/plugins/util/test.spec.js',
      owners: ['@datadog-ci-app'],
    })
    assert.deepStrictEqual(codeOwnersFileEntries[1], {
      pattern: 'packages/dd-trace/test/plugins/util/*',
      owners: ['@datadog-dd-trace-js'],
    })
  })

  it('returns null if CODEOWNERS can not be found', () => {
    const rootDir = path.join(__dirname, '__not_found__')
    // We have to change the working directory,
    // otherwise it will find the CODEOWNERS file in the root of dd-trace-js
    const oldCwd = process.cwd()
    process.chdir(path.join(__dirname))
    const codeOwnersFileEntries = getCodeOwnersFileEntries(rootDir)
    assert.strictEqual(codeOwnersFileEntries, null)
    process.chdir(oldCwd)
  })

  it('tries both input rootDir and process.cwd()', () => {
    const rootDir = path.join(__dirname, '__not_found__')
    const oldCwd = process.cwd()

    process.chdir(path.join(__dirname, '__test__'))
    const codeOwnersFileEntries = getCodeOwnersFileEntries(rootDir)

    assert.deepStrictEqual(codeOwnersFileEntries[0], {
      pattern: 'packages/dd-trace/test/plugins/util/test.spec.js',
      owners: ['@datadog-ci-app'],
    })
    assert.deepStrictEqual(codeOwnersFileEntries[1], {
      pattern: 'packages/dd-trace/test/plugins/util/*',
      owners: ['@datadog-dd-trace-js'],
    })
    process.chdir(oldCwd)
  })
})

describe('getCodeOwnersForFilename', () => {
  it('returns null if entries is empty', () => {
    const codeOwners = getCodeOwnersForFilename('filename', undefined)

    assert.strictEqual(codeOwners, null)
  })

  it('matches supported GitHub CODEOWNERS patterns', () => {
    const patternTests = [
      {
        pattern: '*',
        matches: ['index.js', 'packages/dd-trace/src/index.js'],
      },
      {
        pattern: '*.js',
        matches: ['index.js', 'packages/dd-trace/src/index.js'],
        misses: ['index.jsx', 'packages/dd-trace/src/index.js.map'],
      },
      {
        pattern: 'README.md',
        matches: ['README.md', 'packages/dd-trace/README.md'],
        misses: ['README.txt', 'packages/dd-trace/readme.md'],
      },
      {
        pattern: '/package.json',
        matches: ['package.json'],
        misses: ['packages/dd-trace/package.json'],
      },
      {
        pattern: '/docs/',
        matches: ['docs/README.md', 'docs/api/reference.md'],
        misses: ['src/docs/README.md'],
      },
      {
        pattern: 'apps/',
        matches: ['apps/api/index.js', 'packages/apps/api/index.js'],
        misses: ['applications/api/index.js'],
      },
      {
        pattern: 'docs/*',
        matches: ['docs/getting-started.md'],
        misses: ['docs/build-app/troubleshooting.md', 'src/docs/getting-started.md'],
      },
      {
        pattern: '**/logs',
        matches: ['logs/app.log', 'build/logs/app.log', 'deeply/nested/logs/app.log'],
        misses: ['build/logs-old/app.log'],
      },
      {
        pattern: 'logs/**',
        matches: ['logs/app.log', 'logs/deeply/nested/app.log'],
        misses: ['src/logs/app.log'],
      },
      {
        pattern: '/packages/**/dsm.spec.js',
        matches: ['packages/dsm.spec.js', 'packages/datadog-plugin-kafkajs/test/dsm.spec.js'],
        misses: ['src/packages/datadog-plugin-kafkajs/test/dsm.spec.js'],
      },
      {
        pattern: 'file?.js',
        matches: ['file1.js', 'packages/dd-trace/fileA.js'],
        misses: ['file10.js', 'packages/dd-trace/file/name.js'],
      },
      {
        pattern: String.raw`file\*.js`,
        matches: ['file*.js', 'packages/dd-trace/file*.js'],
        misses: ['file1.js', 'packages/dd-trace/fileA.js'],
      },
    ]

    for (const { pattern, matches = [], misses = [] } of patternTests) {
      const entries = [{ pattern, owners: [`@owner-${pattern}`] }]
      const expectedCodeOwners = JSON.stringify([`@owner-${pattern}`])

      for (const filename of matches) {
        assert.strictEqual(getCodeOwnersForFilename(filename, entries), expectedCodeOwners)
      }

      for (const filename of misses) {
        assert.strictEqual(getCodeOwnersForFilename(filename, entries), null)
      }
    }
  })

  it('treats a trailing backslash as a literal instead of throwing', () => {
    const codeOwnersFileEntries = [
      { pattern: 'docs\\', owners: ['@datadog-docs'] },
    ]

    assert.strictEqual(getCodeOwnersForFilename('docs/README.md', codeOwnersFileEntries), null)
  })

  it('keeps CODEOWNERS matching case-sensitive', () => {
    const codeOwnersFileEntries = [
      { pattern: '/Docs/', owners: ['@datadog-docs'] },
    ]

    assert.strictEqual(
      getCodeOwnersForFilename('Docs/reference.md', codeOwnersFileEntries),
      JSON.stringify(['@datadog-docs'])
    )
    assert.strictEqual(getCodeOwnersForFilename('docs/reference.md', codeOwnersFileEntries), null)
  })

  it('uses the last matching CODEOWNERS entry', () => {
    const codeOwnersFileEntries = [
      { pattern: '*.js', owners: ['@datadog-default-js'] },
      { pattern: '/packages/dd-trace/', owners: ['@datadog-dd-trace-js'] },
    ].reverse()

    const codeOwners = getCodeOwnersForFilename(
      'packages/dd-trace/src/index.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwners, JSON.stringify(['@datadog-dd-trace-js']))
  })

  it('preserves multiple CODEOWNERS owners and email owners', () => {
    const codeOwnersFileEntries = [
      {
        pattern: '*.js',
        owners: ['@datadog-team-a', '@datadog/team-b', 'user@example.com'],
      },
    ]

    const codeOwners = getCodeOwnersForFilename('index.js', codeOwnersFileEntries)

    assert.strictEqual(codeOwners, JSON.stringify(['@datadog-team-a', '@datadog/team-b', 'user@example.com']))
  })

  it('supports empty owner overrides', () => {
    const codeOwnersFileEntries = [
      { pattern: '*', owners: ['@datadog-default'] },
      { pattern: '/apps/github', owners: [] },
    ].reverse()

    const codeOwners = getCodeOwnersForFilename('apps/github/index.js', codeOwnersFileEntries)

    assert.strictEqual(codeOwners, JSON.stringify([]))
  })

  it('returns the code owners for a given file path', () => {
    const rootDir = path.join(__dirname, '__test__')
    const codeOwnersFileEntries = getCodeOwnersFileEntries(rootDir)

    const codeOwnersForGitSpec = getCodeOwnersForFilename(
      'packages/dd-trace/test/plugins/util/git.spec.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForGitSpec, JSON.stringify(['@datadog-dd-trace-js']))

    const codeOwnersForTestSpec = getCodeOwnersForFilename(
      'packages/dd-trace/test/plugins/util/test.spec.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForTestSpec, JSON.stringify(['@datadog-ci-app']))
  })

  it('does not let root-level fallbacks override integration test directories', () => {
    const codeOwnersFileEntries = [
      { pattern: '/*', owners: ['@datadog-lang-platform-js'] },
      { pattern: '/integration-tests/mocha/', owners: ['@datadog-ci-app-libraries'] },
      { pattern: '/integration-tests/playwright/', owners: ['@datadog-ci-app-libraries'] },
    ]

    const codeOwnersForMochaSpec = getCodeOwnersForFilename(
      'integration-tests/mocha/codeowners-root-pattern.spec.js',
      codeOwnersFileEntries
    )
    const codeOwnersForPlaywrightSpec = getCodeOwnersForFilename(
      'integration-tests/playwright/codeowners-root-pattern.spec.js',
      codeOwnersFileEntries
    )
    const codeOwnersForRootFile = getCodeOwnersForFilename('root-level-codeowners-test.js', codeOwnersFileEntries)

    assert.strictEqual(codeOwnersForMochaSpec, JSON.stringify(['@datadog-ci-app-libraries']))
    assert.strictEqual(codeOwnersForPlaywrightSpec, JSON.stringify(['@datadog-ci-app-libraries']))
    assert.strictEqual(codeOwnersForRootFile, JSON.stringify(['@datadog-lang-platform-js']))
  })

  it('matches directory patterns against descendants', () => {
    const codeOwnersFileEntries = [
      { pattern: '/packages/dd-trace/src/ci-visibility/', owners: ['@datadog-ci-app-libraries'] },
    ]

    const codeOwnersForCiVisibilityFile = getCodeOwnersForFilename(
      'packages/dd-trace/src/ci-visibility/exporters/agentless/writer.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForCiVisibilityFile, JSON.stringify(['@datadog-ci-app-libraries']))
  })

  it('matches wildcard directory patterns against descendants', () => {
    const codeOwnersFileEntries = [
      { pattern: '/*', owners: ['@datadog-lang-platform-js'] },
      { pattern: '/packages/datadog-plugin-*/', owners: ['@datadog-apm-idm-js'] },
    ]

    const codeOwnersForPluginFile = getCodeOwnersForFilename(
      'packages/datadog-plugin-http/test/codeowners-wildcard-directory.spec.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForPluginFile, JSON.stringify(['@datadog-apm-idm-js']))
  })

  it('does not match single-star wildcards across directories', () => {
    const codeOwnersFileEntries = [
      { pattern: '/packages/dd-trace/*/standalone', owners: ['@datadog-lang-platform-js'] },
    ]

    const codeOwnersForDirectMatch = getCodeOwnersForFilename(
      'packages/dd-trace/src/standalone/codeowners-single-star.js',
      codeOwnersFileEntries
    )
    const codeOwnersForNestedMismatch = getCodeOwnersForFilename(
      'packages/dd-trace/src/profiling/standalone/codeowners-single-star.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForDirectMatch, JSON.stringify(['@datadog-lang-platform-js']))
    assert.strictEqual(codeOwnersForNestedMismatch, null)
  })

  it('matches double-star patterns across directories', () => {
    const codeOwnersFileEntries = [
      { pattern: '/packages/**/dsm.spec.js', owners: ['@datadog-data-streams-monitoring'] },
      { pattern: '/packages/**/*.dsm.spec.js', owners: ['@datadog-data-streams-monitoring'] },
    ]

    const codeOwnersForDsmSpec = getCodeOwnersForFilename(
      'packages/datadog-plugin-kafkajs/test/dsm.spec.js',
      codeOwnersFileEntries
    )
    const codeOwnersForTopLevelDsmSpec = getCodeOwnersForFilename(
      'packages/dsm.spec.js',
      codeOwnersFileEntries
    )
    const codeOwnersForSuffixDsmSpec = getCodeOwnersForFilename(
      'packages/datadog-plugin-kafkajs/test/codeowners.dsm.spec.js',
      codeOwnersFileEntries
    )
    const codeOwnersForTopLevelSuffixDsmSpec = getCodeOwnersForFilename(
      'packages/codeowners.dsm.spec.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForDsmSpec, JSON.stringify(['@datadog-data-streams-monitoring']))
    assert.strictEqual(codeOwnersForTopLevelDsmSpec, JSON.stringify(['@datadog-data-streams-monitoring']))
    assert.strictEqual(codeOwnersForSuffixDsmSpec, JSON.stringify(['@datadog-data-streams-monitoring']))
    assert.strictEqual(codeOwnersForTopLevelSuffixDsmSpec, JSON.stringify(['@datadog-data-streams-monitoring']))
  })

  it('matches slashless patterns in any directory', () => {
    const codeOwnersFileEntries = [
      { pattern: 'github_event_payload.json', owners: ['@datadog-ci-app-libraries'] },
    ]

    const codeOwnersForNestedFixture = getCodeOwnersForFilename(
      'packages/dd-trace/test/plugins/util/fixtures/github_event_payload.json',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForNestedFixture, JSON.stringify(['@datadog-ci-app-libraries']))
  })

  it('matches patterns with middle slashes from the repository root', () => {
    const codeOwnersFileEntries = [
      { pattern: 'fixtures/codeowners-middle-slash.json', owners: ['@datadog-ci-app-libraries'] },
    ]

    const codeOwnersForRootFixture = getCodeOwnersForFilename(
      'fixtures/codeowners-middle-slash.json',
      codeOwnersFileEntries
    )
    const codeOwnersForNestedFixture = getCodeOwnersForFilename(
      'packages/dd-trace/test/plugins/util/fixtures/codeowners-middle-slash.json',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForRootFixture, JSON.stringify(['@datadog-ci-app-libraries']))
    assert.strictEqual(codeOwnersForNestedFixture, null)
  })

  it('does not let a root-level wildcard match nested files', () => {
    const codeOwnersFileEntries = [
      { pattern: '/*', owners: ['@datadog-lang-platform-js'] },
    ]

    const codeOwnersForNestedFile = getCodeOwnersForFilename(
      'packages/dd-trace/test/plugins/util/root-wildcard-check.spec.js',
      codeOwnersFileEntries
    )
    const codeOwnersForRootFile = getCodeOwnersForFilename(
      'root-wildcard-check.spec.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForNestedFile, null)
    assert.strictEqual(codeOwnersForRootFile, JSON.stringify(['@datadog-lang-platform-js']))
  })

  it('matches paths with Windows separators', () => {
    const codeOwnersFileEntries = [
      { pattern: '/integration-tests/vitest/', owners: ['@datadog-ci-app-libraries'] },
    ]

    const codeOwnersForWindowsPath = getCodeOwnersForFilename(
      'integration-tests\\vitest\\vitest.spec.js',
      codeOwnersFileEntries
    )

    assert.strictEqual(codeOwnersForWindowsPath, JSON.stringify(['@datadog-ci-app-libraries']))
  })

  it('preserves first-match precedence across indexed literal, suffix, and wildcard rules', () => {
    const entries = [
      { pattern: '/a/b/c/d.js', owners: ['@exact-highest'] },
      { pattern: '/a/*/c/d.js', owners: ['@wildcard-mid'] },
      { pattern: '/a/b/', owners: ['@dir-mid'] },
      { pattern: '*.js', owners: ['@ext-low'] },
      { pattern: '/a/b/c/', owners: ['@dir-lower'] },
      { pattern: '/a/b/', owners: ['@dir-duplicate-lower'] },
      { pattern: '/a/', owners: ['@top-dir'] },
      { pattern: '/*', owners: ['@root-wild'] },
      { pattern: 'apps/', owners: ['@unanchored-dir'] },
      { pattern: '!ignored/', owners: ['@negated'] },
      { pattern: '', owners: ['@empty'] },
    ]

    assert.strictEqual(getCodeOwnersForFilename('a/b/c/d.js', entries), JSON.stringify(['@exact-highest']))
    assert.strictEqual(getCodeOwnersForFilename('/a/b/c/d.js', entries), JSON.stringify(['@exact-highest']))
    assert.strictEqual(getCodeOwnersForFilename('a/x/c/d.js', entries), JSON.stringify(['@wildcard-mid']))
    assert.strictEqual(getCodeOwnersForFilename('a/b/c/e.ts', entries), JSON.stringify(['@dir-mid']))
    assert.strictEqual(getCodeOwnersForFilename('a/b/c/e.js', entries), JSON.stringify(['@dir-mid']))
    assert.strictEqual(getCodeOwnersForFilename('a/other.js', entries), JSON.stringify(['@ext-low']))
    assert.strictEqual(getCodeOwnersForFilename('a/other.ts', entries), JSON.stringify(['@top-dir']))
    assert.strictEqual(getCodeOwnersForFilename('root.ts', entries), JSON.stringify(['@root-wild']))
    assert.strictEqual(getCodeOwnersForFilename('root.js', entries), JSON.stringify(['@ext-low']))
    assert.strictEqual(getCodeOwnersForFilename('packages/apps/api.ts', entries), JSON.stringify(['@unanchored-dir']))
    assert.strictEqual(
      getCodeOwnersForFilename('applications/apps/api.ts', entries),
      JSON.stringify(['@unanchored-dir'])
    )
    assert.strictEqual(getCodeOwnersForFilename('applications/api.ts', entries), null)
    assert.strictEqual(getCodeOwnersForFilename('ignored/file.ts', entries), null)
    assert.strictEqual(getCodeOwnersForFilename('', entries), null)
    assert.strictEqual(getCodeOwnersForFilename(null, entries), null)
    assert.deepStrictEqual(Object.keys(entries[0]), ['pattern', 'owners'])
  })

  it('stops matching cleanly when an indexed entry list contains an invalid entry', () => {
    const entries = [
      { pattern: '/first/', owners: ['@first'] },
      { pattern: '/second/', owners: ['@second'] },
      { pattern: '/third/', owners: ['@third'] },
      null,
      { pattern: '/after-broken/', owners: ['@after'] },
      { pattern: '/p5/', owners: ['@p5'] },
      { pattern: '/p6/', owners: ['@p6'] },
      { pattern: '/p7/', owners: ['@p7'] },
      { pattern: '/p8/', owners: ['@p8'] },
    ]

    assert.strictEqual(getCodeOwnersForFilename('first/a.js', entries), JSON.stringify(['@first']))
    assert.strictEqual(getCodeOwnersForFilename('after-broken/a.js', entries), null)
    assert.strictEqual(getCodeOwnersForFilename('other/a.js', entries), null)
  })
})

describe('coverage utils', () => {
  let coverage

  beforeEach(() => {
    delete require.cache[require.resolve('./fixtures/istanbul-map-fixture.json')]
    coverage = require('./fixtures/istanbul-map-fixture.json')
  })

  describe('getCoveredFilenamesFromCoverage', () => {
    it('returns the list of files the code coverage includes', () => {
      const coverageFiles = getCoveredFilenamesFromCoverage(coverage)
      assert.deepStrictEqual(coverageFiles, ['subtract.js', 'add.js'])
    })

    it('returns an empty list if coverage is empty', () => {
      const coverageFiles = getCoveredFilenamesFromCoverage({})
      assert.deepStrictEqual(coverageFiles, [])
    })
  })

  describe('getCoveredFilesFromCoverage', () => {
    const getPartialCoverage = (filename = 'file.js') => ({
      [filename]: {
        path: filename,
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
          1: { start: { line: 2, column: 0 }, end: { line: 2, column: 1 } },
          2: { start: { line: 3, column: 0 }, end: { line: 3, column: 1 } },
          3: { start: { line: 4, column: 0 }, end: { line: 4, column: 1 } },
        },
        s: {
          0: 1,
          1: 0,
          2: 0,
          3: 0,
        },
        fnMap: {},
        f: {},
        branchMap: {},
        b: {},
      },
    })

    it('returns a bitmap for covered lines', () => {
      const lineCoverage = {
        30: 1,
        32: 1,
        45: 1,
        46: 1,
      }
      const bitmap = getLineCoverageBitmap(lineCoverage, true)

      assert.strictEqual(bitmap.toString('base64'), 'AAAAQAFg')
    })

    it('returns covered and executable files with bitmaps', () => {
      const coveredFiles = getCoveredFilesFromCoverage(coverage)
      const executableFiles = getExecutableFilesFromCoverage(coverage)

      assert.deepStrictEqual(coveredFiles.map(({ filename }) => filename), ['subtract.js', 'add.js'])
      assert.deepStrictEqual(executableFiles.map(({ filename }) => filename), ['subtract.js', 'add.js'])
      assert.ok(coveredFiles.every(({ bitmap }) => Buffer.isBuffer(bitmap)), inspect(coveredFiles))
      assert.ok(executableFiles.every(({ bitmap }) => Buffer.isBuffer(bitmap)), inspect(executableFiles))
    })

    it('returns exact covered and executable line bitmaps', () => {
      const partialCoverage = getPartialCoverage()
      const [coveredFile] = getCoveredFilesFromCoverage(partialCoverage)
      const [executableFile] = getExecutableFilesFromCoverage(partialCoverage)

      assert.deepStrictEqual(coveredFile, {
        filename: 'file.js',
        bitmap: Buffer.from('Ag==', 'base64'),
      })
      assert.deepStrictEqual(executableFile, {
        filename: 'file.js',
        bitmap: Buffer.from('Hg==', 'base64'),
      })
    })

    it('coalesces statements on the same line and sizes each bitmap to its last included line', () => {
      const data = getPartialCoverage()
      const file = data['file.js']
      file.statementMap[0].start.line = 8
      file.statementMap[1].start.line = 8
      file.statementMap[2].start.line = 0
      file.statementMap[3].start.line = 17
      file.s[5] = 3 // No matching statement location.

      assert.deepStrictEqual(getCoveredFilesFromCoverage(data), [{ filename: 'file.js', bitmap: Buffer.from([0, 1]) }])
      assert.deepStrictEqual(getExecutableFilesFromCoverage(data), [
        { filename: 'file.js', bitmap: Buffer.from([0, 1, 2]) },
      ])
      assert.deepStrictEqual(getTestCoverageLinesData(data, undefined, undefined, true), {
        percentage: 50,
        executableFiles: [{ filename: 'file.js', bitmap: Buffer.from([0, 1, 2]) }],
      })
    })

    it('respects the line coverage reported by other coverage providers', () => {
      const map = {
        files: () => ['file.js'],
        fileCoverageFor: () => ({ getLineCoverage: () => ({ 7: 1, 8: 0 }) }),
      }

      assert.deepStrictEqual(getCoveredFilesFromCoverage(map), [{ filename: 'file.js', bitmap: Buffer.from([128]) }])
      assert.deepStrictEqual(getExecutableFilesFromCoverage(map), [
        { filename: 'file.js', bitmap: Buffer.from([128, 1]) },
      ])
      assert.deepStrictEqual(getTestCoverageLinesData(map, undefined, undefined, true), {
        percentage: 50,
        executableFiles: [{ filename: 'file.js', bitmap: Buffer.from([128, 1]) }],
      })
    })

    it('calculates total coverage using skipped-suite coverage bitmaps', () => {
      const partialCoverage = getPartialCoverage()
      const skippedCoverage = {
        'file.js': getLineCoverageBitmap({
          2: 1,
          3: 1,
        }, true).toString('base64'),
      }

      assert.strictEqual(getTestCoverageLinesPercentage(partialCoverage, skippedCoverage), 75)
    })

    it('calculates coverage and executable-line files together', () => {
      const partialCoverage = getPartialCoverage()
      const skippedCoverage = {
        'file.js': getLineCoverageBitmap({
          2: 1,
          3: 1,
        }, true).toString('base64'),
      }

      assert.deepStrictEqual(getTestCoverageLinesData(partialCoverage, skippedCoverage, undefined, true), {
        percentage: 75,
        executableFiles: [{
          filename: 'file.js',
          bitmap: Buffer.from('Hg==', 'base64'),
        }],
      })
    })

    it('uses rootDir to match skipped coverage to absolute coverage paths', () => {
      const rootDir = path.join(path.sep, 'repo')
      const coverage = getPartialCoverage(path.join(rootDir, 'file.js'))
      const skippedCoverage = {
        'file.js': getLineCoverageBitmap({
          2: 1,
          3: 1,
        }, true).toString('base64'),
      }

      assert.strictEqual(getTestCoverageLinesPercentage(coverage, skippedCoverage, rootDir), 75)
    })

    it('merges coverage paths that normalize to the same file', () => {
      const rootDir = path.join(path.sep, 'repo')
      const filename = path.join(rootDir, 'file.js')
      const alias = `${path.join(rootDir, 'sub')}${path.sep}..${path.sep}file.js`
      const aliasedCoverage = getPartialCoverage(alias)
      aliasedCoverage[alias].s[0] = 0

      assert.deepStrictEqual(getTestCoverageLinesData({
        ...getPartialCoverage(filename),
        ...aliasedCoverage,
      }, undefined, rootDir, true), {
        percentage: 25,
        executableFiles: [{
          filename: 'file.js',
          bitmap: Buffer.from('Hg==', 'base64'),
        }],
      })
    })

    it('ignores skipped coverage for files outside the executable coverage map', () => {
      const partialCoverage = getPartialCoverage()
      const skippedCoverage = {
        'other-file.js': getLineCoverageBitmap({
          1: 1,
          2: 1,
          3: 1,
          4: 1,
        }, true).toString('base64'),
      }

      assert.strictEqual(getTestCoverageLinesPercentage(partialCoverage, skippedCoverage), 25)
    })

    it('applies skipped-suite coverage to an Istanbul coverage map', () => {
      const partialCoverage = getPartialCoverage()
      const coverageMap = istanbul.createCoverageMap(partialCoverage)
      const skippedCoverage = {
        'file.js': getLineCoverageBitmap({
          2: 1,
          3: 1,
        }, true).toString('base64'),
      }

      assert.strictEqual(applySkippedCoverageToCoverage(coverageMap, skippedCoverage), true)
      assert.strictEqual(getTestCoverageLinesPercentage(coverageMap), 75)
    })

    it('reports skipped-suite coverage as applied when covered lines overlap', () => {
      const partialCoverage = getPartialCoverage()
      partialCoverage['file.js'].s[1] = 1
      partialCoverage['file.js'].s[2] = 1
      const coverageMap = istanbul.createCoverageMap(partialCoverage)
      const skippedCoverage = {
        'file.js': getLineCoverageBitmap({
          2: 1,
          3: 1,
        }, true).toString('base64'),
      }

      assert.strictEqual(applySkippedCoverageToCoverage(coverageMap, skippedCoverage), true)
      assert.strictEqual(getTestCoverageLinesPercentage(coverageMap), 75)
    })

    it('does not alter coverage when skipped coverage is missing', () => {
      const partialCoverage = getPartialCoverage()
      const coverageMap = istanbul.createCoverageMap(partialCoverage)

      assert.strictEqual(applySkippedCoverageToCoverage(coverageMap, {}), false)
      assert.strictEqual(getTestCoverageLinesPercentage(coverageMap), 25)
    })
  })

  describe('resetCoverage', () => {
    it('resets the code coverage', () => {
      resetCoverage(coverage)
      const coverageFiles = getCoveredFilenamesFromCoverage(coverage)
      assert.deepStrictEqual(coverageFiles, [])
    })
  })

  describe('mergeCoverage', () => {
    for (const key of [undefined, 'statementMap', 'fnMap', 'branchMap']) {
      const layout = key ? `reordered ${key} entries` : 'unchanged locations'
      it(`matches Istanbul across suite resets with ${layout}`, () => {
        const session = istanbul.createCoverageMap()
        const expected = istanbul.createCoverageMap(structuredClone(coverage))
        mergeCoverage(coverage, session)
        resetCoverage(coverage)

        const file = coverage['subtract.js']
        if (key) {
          const map = file[key]
          ;[map[0], map[1]] = [map[1], map[0]]
        }
        file.s[0] = 3
        file.f[0] = 4
        file.b[0][1] = 5
        expected.merge(structuredClone(coverage))
        mergeCoverage(coverage, session)
        resetCoverage(coverage)

        assert.deepStrictEqual(session, expected)
      })
    }

    it('lets Istanbul coalesce duplicate locations before accumulating hits', () => {
      const session = istanbul.createCoverageMap()
      const file = coverage['subtract.js']
      file.statementMap[1] = file.statementMap[0]
      file.s[0] = 3
      file.s[1] = 5
      mergeCoverage(coverage, session)
      mergeCoverage(coverage, session)

      assert.strictEqual(session.fileCoverageFor(file.path).s[0], 10)
    })

    it('copies the code coverage', () => {
      const newCoverageMap = istanbul.createCoverageMap()
      // At first it's different, then it is the same after copying
      assert.notStrictEqual(JSON.stringify(coverage), JSON.stringify(newCoverageMap.toJSON()))
      mergeCoverage(coverage, newCoverageMap)
      assert.strictEqual(JSON.stringify(coverage), JSON.stringify(newCoverageMap.toJSON()))
    })

    it('returns a copy that is not affected by other copies being reset', () => {
      const newCoverageMap = istanbul.createCoverageMap()

      assert.notStrictEqual(JSON.stringify(coverage), JSON.stringify(newCoverageMap.toJSON()))
      mergeCoverage(coverage, newCoverageMap)

      const originalCoverageJson = JSON.stringify(coverage)
      const copiedCoverageJson = JSON.stringify(newCoverageMap.toJSON())
      assert.strictEqual(originalCoverageJson, copiedCoverageJson)

      // The original coverage is reset
      resetCoverage(coverage)

      // The original coverage JSON representation changes
      assert.notStrictEqual(originalCoverageJson, JSON.stringify(coverage))

      // The original coverage JSON representation is not the same as the copied coverage
      assert.notStrictEqual(JSON.stringify(coverage), JSON.stringify(newCoverageMap.toJSON()))

      // The copied coverage remains the same after the original reset
      assert.strictEqual(copiedCoverageJson, JSON.stringify(newCoverageMap.toJSON()))
    })
  })

  describe('restoreCoverage and in-process session separation', () => {
    it('restores hits in place while preserving live file, counter, and branch references', () => {
      const liveFile = {
        path: '/repo/src/live.js',
        statementMap: {
          10: { start: { line: 5, column: 0 }, end: { line: 5, column: 10 } },
          2: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
        },
        fnMap: {
          5: {
            name: 'fn',
            decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
            loc: { start: { line: 1, column: 0 }, end: { line: 3, column: 1 } },
          },
        },
        branchMap: {
          3: {
            type: 'if',
            loc: { start: { line: 2, column: 0 }, end: { line: 2, column: 5 } },
            locations: [
              { start: { line: 2, column: 0 }, end: { line: 2, column: 5 } },
              { start: { line: 2, column: 6 }, end: { line: 2, column: 10 } },
            ],
          },
        },
        s: { 10: 3, 2: 1 },
        f: { 5: 2 },
        b: { 3: [1, 4] },
      }
      const liveGlobal = { '/repo/src/live.js': liveFile }
      const originalS = liveFile.s
      const originalF = liveFile.f
      const originalB = liveFile.b
      const originalBranchArray = liveFile.b[3]

      const sessionMap = istanbul.createCoverageMap()
      mergeCoverage(liveGlobal, sessionMap)
      resetCoverage(liveGlobal)
      assert.deepStrictEqual(liveFile.s, { 10: 0, 2: 0 })
      assert.deepStrictEqual(liveFile.f, { 5: 0 })
      assert.deepStrictEqual(liveFile.b[3], [0, 0])

      const restored = restoreCoverage(liveGlobal, sessionMap)
      assert.strictEqual(restored, liveGlobal)
      assert.strictEqual(restored['/repo/src/live.js'], liveFile)
      assert.strictEqual(liveFile.s, originalS)
      assert.strictEqual(liveFile.f, originalF)
      assert.strictEqual(liveFile.b, originalB)
      assert.strictEqual(liveFile.b[3], originalBranchArray)
      assert.deepStrictEqual(liveFile.s, { 10: 3, 2: 1 })
      assert.deepStrictEqual(liveFile.f, { 5: 2 })
      assert.deepStrictEqual(liveFile.b[3], [1, 4])
    })

    it('separates prior session totals before a rerun and accumulates totals across sessions', () => {
      const liveFile = {
        path: '/repo/src/math.js',
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
          1: { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
        },
        fnMap: {},
        branchMap: {},
        s: { 0: 2, 1: 0 },
        f: {},
        b: {},
      }
      const liveGlobal = { '/repo/src/math.js': liveFile }

      // Session 1 collects line 1 and resets live counters
      const session1Map = istanbul.createCoverageMap()
      mergeCoverage(liveGlobal, session1Map)
      resetCoverage(liveGlobal)
      const afterSession1 = finalizeSessionGlobalCoverage(liveGlobal, session1Map, {
        hasSessionCoverage: true,
        shouldRestoreCoverage: true,
      })
      assert.strictEqual(afterSession1, liveGlobal)
      assert.strictEqual(liveGlobal['/repo/src/math.js'], liveFile)
      assert.deepStrictEqual(liveFile.s, { 0: 2, 1: 0 })

      // Session 2 detaches Session 1 totals, executes line 2 on the same live object
      const detached = detachPriorSessionCoverage(liveGlobal)
      assert.ok(detached)
      assert.deepStrictEqual(liveFile.s, { 0: 0, 1: 0 })

      liveFile.s[1]++
      const session2Map = istanbul.createCoverageMap()
      mergeCoverage(liveGlobal, session2Map)
      resetCoverage(liveGlobal)

      const afterSession2 = finalizeSessionGlobalCoverage(liveGlobal, session2Map, {
        hasSessionCoverage: true,
        shouldRestoreCoverage: true,
        detachedPriorEntry: detached,
      })
      assert.strictEqual(afterSession2, liveGlobal)
      assert.strictEqual(liveGlobal['/repo/src/math.js'], liveFile)
      assert.deepStrictEqual(liveFile.s, { 0: 2, 1: 1 })
    })

    it('detaches backfilled hits on nyc --all placeholders before a rerun', () => {
      const liveGlobal = {}
      const session1Map = istanbul.createCoverageMap({
        '/repo/src/skipped.js': {
          path: '/repo/src/skipped.js',
          all: true,
          statementMap: {
            0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
          },
          fnMap: {},
          branchMap: {},
          s: { 0: 1 },
          f: {},
          b: {},
        },
      })

      finalizeSessionGlobalCoverage(liveGlobal, session1Map, {
        hasSessionCoverage: true,
        shouldRestoreCoverage: true,
      })
      assert.strictEqual(liveGlobal['/repo/src/skipped.js'].s[0], 1)

      const detached = detachPriorSessionCoverage(liveGlobal)
      assert.ok(detached)
      assert.strictEqual(liveGlobal['/repo/src/skipped.js'].s[0], 0)
    })
  })
})

describe('metadata validation', () => {
  it('should remove invalid metadata', () => {
    const invalidMetadata1 = {
      [GIT_REPOSITORY_URL]: 'www.datadog.com',
      [CI_PIPELINE_URL]: 'www.datadog.com',
      [GIT_COMMIT_SHA]: 'abc123',
    }
    const invalidMetadata2 = {
      [GIT_REPOSITORY_URL]: 'htps://datadog.com/repo',
      [CI_PIPELINE_URL]: 'datadog.com',
      [GIT_COMMIT_SHA]: 'abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123',
    }
    const invalidMetadata3 = {
      [GIT_REPOSITORY_URL]: 'datadog.com',
      [CI_PIPELINE_URL]: 'datadog.com',
      [GIT_COMMIT_SHA]: 'abc123',
    }
    const invalidMetadata4 = {
      [GIT_REPOSITORY_URL]: 'datadog.com/repo.git',
      [CI_PIPELINE_URL]: 'www.datadog.com5',
      [GIT_COMMIT_SHA]: 'abc123',
    }
    const invalidMetadata5 = { [GIT_REPOSITORY_URL]: '', [CI_PIPELINE_URL]: '', [GIT_COMMIT_SHA]: '' }
    const invalidMetadatas = [invalidMetadata1, invalidMetadata2, invalidMetadata3, invalidMetadata4, invalidMetadata5]
    invalidMetadatas.forEach((invalidMetadata) => {
      // A malformed commit SHA is reported as provided; an empty one is removed.
      const { [GIT_COMMIT_SHA]: sha } = invalidMetadata
      assert.deepStrictEqual(removeInvalidMetadata(invalidMetadata), sha ? { [GIT_COMMIT_SHA]: sha } : {})
    })
  })

  it('removes a malformed merge commit SHA', () => {
    assert.deepStrictEqual(removeInvalidMetadata({
      [GIT_COMMIT_SHA]: 'invalid',
      [CI_GIT_MERGE_COMMIT_SHA]: 'invalid',
    }), { [GIT_COMMIT_SHA]: 'invalid' })
  })

  it('should keep valid metadata', () => {
    const validMetadata1 = {
      [GIT_REPOSITORY_URL]: 'https://datadoghq.com/myrepo/repo.git',
      [CI_PIPELINE_URL]: 'https://datadog.com',
      [GIT_COMMIT_SHA]: 'cb466452bfe18d4f6be2836c2a5551843013cf381234223920318230492823f3',
    }
    const validMetadata2 = {
      [GIT_REPOSITORY_URL]: 'http://datadoghq.com/myrepo/repo.git',
      [CI_PIPELINE_URL]: 'http://datadog.com',
      [GIT_COMMIT_SHA]: 'cb466452bfe18d4f6be2836c2a5551843013cf38',
    }
    const validMetadata3 = {
      [GIT_REPOSITORY_URL]: 'git@github.com:DataDog/dd-trace-js.git',
      [CI_PIPELINE_URL]: 'https://datadog.com/pipeline',
      [GIT_COMMIT_SHA]: 'cb466452bfe18d4f6be2836c2a5551843013cf381234223920318230492823f3',
    }
    const validMetadatas = [validMetadata1, validMetadata2, validMetadata3]
    validMetadatas.forEach((validMetadata) => {
      assert.strictEqual(JSON.stringify(removeInvalidMetadata(validMetadata)), JSON.stringify(validMetadata))
    })
  })
})

describe('parseAnnotations', () => {
  it('parses correctly shaped annotations', () => {
    const tags = parseAnnotations([
      {
        type: 'DD_TAGS[test.requirement]',
        description: 'high',
      },
      {
        type: 'DD_TAGS[test.responsible_team]',
        description: 'sales',
      },
    ])
    assert.deepStrictEqual(tags, {
      'test.requirement': 'high',
      'test.responsible_team': 'sales',
    })
  })

  it('does not crash with invalid arguments', () => {
    const tags = parseAnnotations([
      // @ts-expect-error: intentionally passing invalid types to test robustness
      {},
      // @ts-expect-error: intentionally passing invalid types to test robustness
      'invalid',
      { type: 'DD_TAGS', description: 'yeah' },
      { type: 'DD_TAGS[v', description: 'invalid' },
      { type: 'test.requirement', description: 'sure' },
    ])
    assert.deepStrictEqual(tags, {})
  })
})

describe('getIsFaultyEarlyFlakeDetection', () => {
  it('returns false if the absolute number of new suites is smaller or equal than the threshold', () => {
    const faultyThreshold = 30

    // Session has 50 tests and 25 are marked as new (50%): not faulty.
    const projectSuites = Array.from({ length: 50 }).map((_, i) => `test${i}.spec.js`)
    const knownSuites = Array.from({ length: 25 }).reduce((acc, _, i) => {
      acc[`test${i}.spec.js`] = ['test']
      return acc
    }, {})

    const isFaulty = getIsFaultyEarlyFlakeDetection(
      projectSuites,
      knownSuites,
      faultyThreshold
    )
    assert.strictEqual(isFaulty, false)

    // Session has 60 tests and 30 are marked as new (50%): not faulty.
    const projectSuites2 = Array.from({ length: 60 }).map((_, i) => `test${i}.spec.js`)
    const knownSuites2 = Array.from({ length: 30 }).reduce((acc, _, i) => {
      acc[`test${i}.spec.js`] = ['test']
      return acc
    }, {})
    const isFaulty2 = getIsFaultyEarlyFlakeDetection(
      projectSuites2,
      knownSuites2,
      faultyThreshold
    )
    assert.strictEqual(isFaulty2, false)
  })

  it('returns true if the percentage is above the threshold', () => {
    const faultyThreshold = 30

    // Session has 100 tests and 31 are marked as new (31%): faulty.
    const projectSuites = Array.from({ length: 100 }).map((_, i) => `test${i}.spec.js`)
    const knownSuites = Array.from({ length: 69 }).reduce((acc, _, i) => {
      acc[`test${i}.spec.js`] = ['test']
      return acc
    }, {})

    const isFaulty = getIsFaultyEarlyFlakeDetection(
      projectSuites,
      knownSuites,
      faultyThreshold
    )
    assert.strictEqual(isFaulty, true)
  })
})

describe('getNumFromKnownTests', () => {
  it('calculates the number of tests from the known tests', () => {
    const knownTests = {
      testModule: {
        'test1.spec.js': ['test1', 'test2'],
        'test2.spec.js': ['test3'],
      },
    }

    const numTests = getNumFromKnownTests(knownTests)
    assert.strictEqual(numTests, 3)
  })

  it('does not crash with empty dictionaries', () => {
    const knownTests = {}

    const numTests = getNumFromKnownTests(knownTests)
    assert.strictEqual(numTests, 0)
  })

  it('does not crash if known tests is undefined or null', () => {
    const numTestsUndefined = getNumFromKnownTests(undefined)
    assert.strictEqual(numTestsUndefined, 0)

    const numTestsNull = getNumFromKnownTests(null)
    assert.strictEqual(numTestsNull, 0)
  })
})

describe('getModifiedFilesFromDiff', () => {
  it('should parse git diff and return modified lines per file', () => {
    const diff = `diff --git a/test/file1.js b/test/file1.js
index 1234567..89abcde 100644
--- a/test/file1.js
+++ b/test/file1.js
@@ -2 +2 @@
-line2
+line2 modified
@@ -4,0 +4,1 @@
+new line
diff --git a/test/file2.js b/test/file2.js
index 1234567..89abcde 100644
--- a/test/file2.js
+++ b/test/file2.js
@@ -5,0 +5,1 @@
+new line`

    const expected = {
      'test/file1.js': [2, 4],
      'test/file2.js': [5],
    }

    assert.deepStrictEqual(getModifiedFilesFromDiff(diff), expected)
  })

  it('should return null for empty or invalid diff', () => {
    assert.strictEqual(getModifiedFilesFromDiff(''), null)
    assert.strictEqual(getModifiedFilesFromDiff(null), null)
    assert.strictEqual(getModifiedFilesFromDiff(undefined), null)
    assert.strictEqual(getModifiedFilesFromDiff('not a diff\n@@ -1 +1 @@\n'), null)
  })

  it('should handle multiple line changes in a single hunk', () => {
    const diff = `diff --git a/test/file.js b/test/file.js
index 1234567..89abcde 100644
--- a/test/file.js
+++ b/test/file.js
@@ -2 +2 @@
-line2
+line2 modified
@@ -4,0 +4,1 @@
+new line
@@ -6,0 +6,1 @@
+another new line`

    const expected = {
      'test/file.js': [2, 4, 6],
    }

    assert.deepStrictEqual(getModifiedFilesFromDiff(diff), expected)
  })

  it('distinguishes a deletion after the anchor from an edit to the anchor', () => {
    const diff = `diff --git a/test/file.js b/test/file.js
index 1234567..89abcde 100644
--- a/test/file.js
+++ b/test/file.js
@@ -2,2 +1,0 @@
-deleted line 1
-deleted line 2`

    const files = getModifiedFilesFromDiff(diff)
    assert.deepStrictEqual(files, { 'test/file.js': [1.5] })
    assert.strictEqual(isModifiedTest('test/file.js', 1, 1, files, 'jest'), false)
    assert.strictEqual(isModifiedTest('test/file.js', 1, 2, files, 'jest'), true)
    assert.strictEqual(isModifiedTest('test/file.js', 1, 1, files, 'cucumber'), true)
  })
})

describe('isModifiedTest', () => {
  describe('when tests come from local diff', () => {
    const testFramework = 'jest'

    it('should return true when test lines overlap with modified lines', () => {
      const modifiedFiles = {
        'test/file.js': [2, 4, 6],
      }
      // Overlaps with lines 2, 4, 6
      assert.strictEqual(isModifiedTest('test/file.js', 1, 3, modifiedFiles, testFramework), true)
      assert.strictEqual(isModifiedTest('test/file.js', 3, 5, modifiedFiles, testFramework), true)
      assert.strictEqual(isModifiedTest('test/file.js', 5, 7, modifiedFiles, testFramework), true)
    })

    it('should return false when test lines do not overlap with modified lines', () => {
      const modifiedFiles = {
        'test/file.js': [2, 4, 6],
      }
      assert.strictEqual(isModifiedTest('test/file.js', 7, 9, modifiedFiles, testFramework), false)
      assert.strictEqual(isModifiedTest('test/file.js', 0, 1, modifiedFiles, testFramework), false)
    })

    it('should return false when file is not in modified tests', () => {
      const modifiedFiles = {
        'test/file.js': [2, 4, 6],
      }
      assert.strictEqual(isModifiedTest('test/other.js', 1, 3, modifiedFiles, testFramework), false)
    })

    it('should handle single line tests', () => {
      const modifiedFiles = {
        'test/file.js': [2, 4, 6],
      }
      assert.strictEqual(isModifiedTest('test/file.js', 2, 2, modifiedFiles, testFramework), true)
      assert.strictEqual(isModifiedTest('test/file.js', 3, 3, modifiedFiles, testFramework), false)
    })
  })

  describe('when no framework is specified', () => {
    it('should return true when test file is in modifiedFiles', () => {
      const modifiedFiles = {
        'test/file.js': [2, 4, 6],
        'test/other.js': [2, 4, 6],
      }
      assert.strictEqual(isModifiedTest('test/file.js', 7, 10, modifiedFiles), true)
      assert.strictEqual(isModifiedTest('test/other.js', 7, 10, modifiedFiles), true)
    })

    it('should return false when test file is not in modifiedFiles', () => {
      const modifiedFiles = {
        'test/file.js': [2, 4, 6],
      }
      assert.strictEqual(isModifiedTest('test/other.js', 1, 10, modifiedFiles), false)
    })
  })

  it('should handle empty modifiedFiles object', () => {
    assert.strictEqual(isModifiedTest('test/file.js', 1, 10, {}, 'jest'), false)
  })
})

describe('getPullRequestBaseBranch', () => {
  context('there is a pull request base branch', () => {
    it('uses the local branch directly without fetching when it already exists locally', () => {
      const getMergeBaseStub = sinon.stub().returns('1234af')
      const checkAndFetchBranchStub = sinon.stub()
      const getLocalBranchesStub = sinon.stub()
      const { getPullRequestBaseBranch } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitRemoteName: () => 'origin',
          getSourceBranch: () => 'feature-branch',
          hasLocalGitObject: () => true,
          getMergeBase: getMergeBaseStub,
          checkAndFetchBranch: checkAndFetchBranchStub,
          getLocalBranches: getLocalBranchesStub,
        },
      })
      const baseBranch = getPullRequestBaseBranch('trunk')
      assert.strictEqual(baseBranch, '1234af')
      sinon.assert.notCalled(checkAndFetchBranchStub)
      sinon.assert.calledWith(getMergeBaseStub, 'trunk', 'feature-branch')
      sinon.assert.notCalled(getLocalBranchesStub)
    })

    it('fetches and uses the remote branch when absent locally', () => {
      const getMergeBaseStub = sinon.stub().returns('1234af')
      const checkAndFetchBranchStub = sinon.stub()
      const getLocalBranchesStub = sinon.stub()
      const { getPullRequestBaseBranch } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitRemoteName: () => 'origin',
          getSourceBranch: () => 'feature-branch',
          hasLocalGitObject: () => false,
          getMergeBase: getMergeBaseStub,
          checkAndFetchBranch: checkAndFetchBranchStub,
          getLocalBranches: getLocalBranchesStub,
        },
      })
      const baseBranch = getPullRequestBaseBranch('trunk')
      assert.strictEqual(baseBranch, '1234af')
      sinon.assert.calledWith(checkAndFetchBranchStub, 'trunk', 'origin')
      sinon.assert.calledWith(getMergeBaseStub, 'origin/trunk', 'feature-branch')
      sinon.assert.notCalled(getLocalBranchesStub)
    })
  })

  context('there is no pull request base branch', () => {
    it('batches missing base branch fetches and selects the best base branch using sourceBranch ahead count', () => {
      const checkAndFetchBranchesStub = sinon.stub()
      const getLocalBranchesStub = sinon.stub().returns(['origin/trunk', 'origin/master', 'origin/feature-branch'])

      const getMergeBaseStub = sinon.stub()
      getMergeBaseStub.withArgs('origin/trunk', 'feature-branch').returns('1234af')
      getMergeBaseStub.withArgs('origin/master', 'feature-branch').returns('fa4321')

      const getCountsStub = sinon.stub()
      // Default branch with 1 commit ahead beats non-default trunk with 1 commit ahead
      getCountsStub.withArgs('feature-branch', 'origin/trunk').returns({ ahead: 1, behind: 0 })
      getCountsStub.withArgs('feature-branch', 'origin/master').returns({ ahead: 1, behind: 5 })

      const { getPullRequestBaseBranch, POSSIBLE_BASE_BRANCHES } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitRemoteName: () => 'origin',
          getSourceBranch: () => 'feature-branch',
          getMergeBase: getMergeBaseStub,
          checkAndFetchBranches: checkAndFetchBranchesStub,
          getLocalBranches: getLocalBranchesStub,
          getCounts: getCountsStub,
        },
      })
      const baseBranch = getPullRequestBaseBranch()
      assert.strictEqual(baseBranch, 'fa4321')

      sinon.assert.calledOnce(checkAndFetchBranchesStub)
      assert.deepStrictEqual(checkAndFetchBranchesStub.firstCall.args[0], POSSIBLE_BASE_BRANCHES)
      assert.strictEqual(checkAndFetchBranchesStub.firstCall.args[1], 'origin')
      sinon.assert.calledWith(getMergeBaseStub, 'origin/master', 'feature-branch')
      sinon.assert.calledWith(getMergeBaseStub, 'origin/trunk', 'feature-branch')
      sinon.assert.calledWith(getCountsStub, 'feature-branch', 'origin/master')
      sinon.assert.calledWith(getCountsStub, 'feature-branch', 'origin/trunk')
    })

    it('short-circuits on a default branch with zero commits ahead and caps release candidates', async () => {
      const releaseBranches = Array.from({ length: 15 }, (_, i) => `origin/release/1.${i}`)
      const getMergeBaseAsyncStub = sinon.stub().resolves('base-sha')
      const getCountsAsyncStub = sinon.stub()
      getCountsAsyncStub.withArgs('feature-branch', 'origin/main').resolves({ ahead: 0, behind: 2 })
      getCountsAsyncStub.resolves({ ahead: 3, behind: 0 })

      const { getPullRequestBaseBranchAsync } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitRemoteNameAsync: sinon.stub().resolves('origin'),
          getSourceBranchAsync: sinon.stub().resolves('feature-branch'),
          getLocalBranchesAsync: sinon.stub().resolves(['origin/main', 'origin/dev', ...releaseBranches]),
          checkAndFetchBranchesAsync: sinon.stub().resolves(),
          getMergeBaseAsync: getMergeBaseAsyncStub,
          getCountsAsync: getCountsAsyncStub,
          getRevParseAsync: sinon.stub().resolves(''),
        },
      })

      assert.strictEqual(await getPullRequestBaseBranchAsync(undefined, '/repo'), 'base-sha')
      // Short-circuited after checking origin/main without evaluating dev or any release/* branches.
      sinon.assert.calledOnceWithExactly(getMergeBaseAsyncStub, 'origin/main', 'feature-branch', '/repo')
    })

    it('caps release and hotfix candidates to the ten most recent branches', async () => {
      const releaseBranches = Array.from({ length: 15 }, (_, i) => `origin/release/2.${i}`)
      const getMergeBaseAsyncStub = sinon.stub().resolves('sha')
      const getCountsAsyncStub = sinon.stub().resolves({ ahead: 4, behind: 1 })
      getCountsAsyncStub.withArgs('feature-branch', 'origin/release/2.3').resolves({ ahead: 1, behind: 0 })
      getMergeBaseAsyncStub.withArgs('origin/release/2.3', 'feature-branch').resolves('best-release-sha')

      const { getPullRequestBaseBranchAsync } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitRemoteNameAsync: sinon.stub().resolves('origin'),
          getSourceBranchAsync: sinon.stub().resolves('feature-branch'),
          getLocalBranchesAsync: sinon.stub().resolves(['origin/main', ...releaseBranches]),
          checkAndFetchBranchesAsync: sinon.stub().resolves(),
          getMergeBaseAsync: getMergeBaseAsyncStub,
          getCountsAsync: getCountsAsyncStub,
          getRevParseAsync: sinon.stub().resolves(''),
        },
      })

      assert.strictEqual(await getPullRequestBaseBranchAsync(undefined, '/repo'), 'best-release-sha')
      // 1 mainline (origin/main) + 10 capped release/* branches = 11 total evaluations
      sinon.assert.callCount(getMergeBaseAsyncStub, 11)
      sinon.assert.neverCalledWith(getMergeBaseAsyncStub, 'origin/release/2.10', 'feature-branch', '/repo')
    })

    it('excludes a detached release ref pointing to HEAD with or without branch metadata', async () => {
      const headSha = 'c'.repeat(40)
      const mainSha = 'd'.repeat(40)
      const getMergeBaseAsyncStub = sinon.stub()
      getMergeBaseAsyncStub.withArgs('origin/main', 'HEAD', '/repo').resolves(mainSha)
      getMergeBaseAsyncStub.withArgs('origin/release/1.0', 'HEAD', '/repo').resolves(headSha)
      const getRevParseAsyncStub = sinon.stub()
      getRevParseAsyncStub.withArgs('HEAD', '/repo').resolves(headSha)
      getRevParseAsyncStub.withArgs('origin/release/1.0', '/repo').resolves(headSha)
      getRevParseAsyncStub.withArgs('origin/main', '/repo').resolves(mainSha)

      const { getPullRequestBaseBranchAsync } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitRemoteNameAsync: sinon.stub().resolves('origin'),
          getSourceBranchAsync: sinon.stub().resolves('HEAD'),
          getLocalBranchesAsync: sinon.stub().resolves(['origin/main', 'origin/release/1.0']),
          checkAndFetchBranchesAsync: sinon.stub().resolves(),
          getMergeBaseAsync: getMergeBaseAsyncStub,
          getCountsAsync: sinon.stub().resolves({ ahead: 1, behind: 0 }),
          getRevParseAsync: getRevParseAsyncStub,
        },
      })

      assert.strictEqual(
        await getPullRequestBaseBranchAsync(undefined, '/repo', { currentBranch: 'release/1.0' }),
        mainSha
      )
      assert.strictEqual(await getPullRequestBaseBranchAsync(undefined, '/repo'), mainSha)
      sinon.assert.neverCalledWith(getMergeBaseAsyncStub, 'origin/release/1.0', 'HEAD', '/repo')
    })

    it('returns null when no candidate branch has a merge base', () => {
      const { getPullRequestBaseBranch } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitRemoteName: () => 'origin',
          getSourceBranch: () => 'feature-branch',
          getMergeBase: sinon.stub().returns(undefined),
          checkAndFetchBranches: sinon.stub(),
          getLocalBranches: sinon.stub().returns(['origin/trunk', 'origin/master', 'origin/feature-branch']),
          getCounts: sinon.stub().returns({ ahead: 0, behind: 0 }),
        },
      })

      assert.strictEqual(getPullRequestBaseBranch(), null)
    })
  })
})

describe('getModifiedFilesForCheckout', () => {
  for (const candidateFiles of [undefined, ['test/spec.js']]) {
    it(`keeps files with missing or empty patches eligible (scoped=${!!candidateFiles})`, async () => {
      const getGitDiffAsync = sinon.stub()
      getGitDiffAsync.onFirstCall().resolves('test/spec.js\nother.js\n')
      getGitDiffAsync.onSecondCall().resolves('diff --git a/test/spec.js b/test/spec.js\nold mode 100644\n')
      const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
        './git': { getGitDiffAsync },
        '../../ci-visibility/requests/fs-cache': { isCacheEnabled: () => false },
      })
      const files = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': 'b'.repeat(40) },
        gitRoot: '/repo',
        testFramework: 'playwright',
        candidateFiles,
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(files, candidateFiles
        ? { 'test/spec.js': [0] }
        : { 'test/spec.js': [0], 'other.js': [0] })
    })

    it(`retains file-wide impact when the patch exceeds the buffer (scoped=${!!candidateFiles})`, async () => {
      const getGitDiffAsync = sinon.stub()
      getGitDiffAsync.onFirstCall().resolves('test/spec.js\nother.txt\n')
      getGitDiffAsync.onSecondCall().rejects(new Error('stdout maxBuffer length exceeded'))
      const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
        './git': { getGitDiffAsync },
        '../../ci-visibility/requests/fs-cache': { isCacheEnabled: () => false },
      })
      const files = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': 'b'.repeat(40) },
        gitRoot: '/repo',
        testFramework: 'playwright',
        candidateFiles,
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(files, candidateFiles
        ? { 'test/spec.js': [0] }
        : { 'test/spec.js': [0], 'other.txt': [0] })
      assert.strictEqual(isModifiedTest('test/spec.js', 20, 25, files, 'playwright'), true)
    })
  }

  it('keeps the selected PR files but uses working-tree lines if the checkout is dirty', async () => {
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const getGitDiffAsync = sinon.stub()
    getGitDiffAsync.onFirstCall().resolves('test/spec.js\n')
    getGitDiffAsync.onSecondCall().resolves('diff --git a/test/spec.js b/test/spec.js\n@@ -8,0 +9 @@\n+  check()\n')
    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitDiffAsync,
        getRevParseAsync: sinon.stub().resolves(head),
        hasWorkingTreeChangesAsync: sinon.stub().resolves(true),
      },
      '../../ci-visibility/requests/fs-cache': { isCacheEnabled: () => false },
    })
    const files = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': base, 'git.commit.head.sha': head },
      gitRoot: '/repo',
      testFramework: 'jest',
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(files, { 'test/spec.js': [9] })
    sinon.assert.calledWithMatch(getGitDiffAsync.firstCall, base, head, '/repo', { nameOnly: true })
    sinon.assert.calledWithMatch(getGitDiffAsync.secondCall, base, undefined, '/repo', { paths: ['test/spec.js'] })
  })

  it('uses a name-only diff when the caller does not request framework-specific lines', async () => {
    const getGitDiffAsyncStub = sinon.stub().resolves('test/a.spec.js\ntest/b.spec.js\n')
    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitDiffAsync: getGitDiffAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const modifiedFiles = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': 'a'.repeat(40),
        'git.pull_request.base_branch_sha': 'b'.repeat(40),
      },
      gitRoot: '/repo',
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.deepStrictEqual(modifiedFiles, {
      'test/a.spec.js': [1],
      'test/b.spec.js': [1],
    })
    sinon.assert.calledOnceWithMatch(getGitDiffAsyncStub, 'b'.repeat(40), undefined, '/repo', {
      nameOnly: true,
      throwOnError: true,
    })
  })

  for (const testFramework of ['jest', 'mocha', 'webdriverio', 'playwright', 'cypress', 'vitest']) {
    it(`gets changed lines for ${testFramework} instead of treating the whole file as modified`, async () => {
      const id = 'e'.repeat(40)
      const getGitBlobsAsync = sinon.stub().resolves(new Map([[id, '\n'.repeat(11) + 'it("original", fn)\n']]))
      const getGitDiffAsync = sinon.stub()
      getGitDiffAsync.onFirstCall().resolves('src/other.js\ntest/spec.js\n')
      getGitDiffAsync.onSecondCall().resolves([
        'diff --git a/test/spec.js b/test/spec.js',
        `index ${id}..${'f'.repeat(40)} 100644`,
        '@@ -12 +12,2 @@',
        '-it("original", fn)',
        '+it("changed", () => {',
        '+})',
      ].join('\n'))
      const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
        './git': { getGitDiffAsync, getGitBlobsAsync },
        '../../ci-visibility/requests/fs-cache': { isCacheEnabled: () => false },
      })
      const files = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': 'b'.repeat(40) },
        gitRoot: '/repo',
        testFramework,
        candidateFiles: ['test/spec.js'],
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(files, { 'test/spec.js': [12, 13] })
      assert.deepStrictEqual(getGitDiffAsync.secondCall.args[3].paths, ['test/spec.js'])
      assert.strictEqual(getGitDiffAsync.secondCall.args[3].fullIndex, true)
      sinon.assert.calledOnceWithExactly(getGitBlobsAsync, [id], '/repo')
    })
  }

  it('batches original sources across files and hunks, keeping missing originals eligible', async () => {
    const first = '1'.repeat(40)
    const missing = '2'.repeat(40)
    const getGitBlobsAsync = sinon.stub().resolves(new Map([[first, 'it("one", fn)\nit("two", fn)']]))
    const getGitDiffAsync = sinon.stub()
    const names = ['one.js', 'copy.js', 'missing.js', 'new.js']
    getGitDiffAsync.onFirstCall().resolves(names.join('\n'))
    getGitDiffAsync.onSecondCall().resolves(names.map((name, index) => [
      `diff --git a/${name} b/${name}`,
      `index ${[first, first, missing, '0'.repeat(40)][index]}..${'f'.repeat(40)} 100644`,
      name === 'new.js' ? '@@ -0,0 +1 @@' : '@@ -1 +1 @@\n@@ -2 +2 @@',
    ].join('\n')).join('\n'))
    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': { getGitDiffAsync, getGitBlobsAsync },
      '../../ci-visibility/requests/fs-cache': { isCacheEnabled: () => false },
    })
    const files = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': 'b'.repeat(40) },
      gitRoot: '/repo',
      testFramework: 'jest',
      getUserProvidedGitMetadata: () => ({}),
    })
    sinon.assert.calledOnceWithExactly(getGitBlobsAsync, [first, missing], '/repo')
    assert.deepStrictEqual(files, { 'one.js': [1, 2], 'copy.js': [1, 2], 'missing.js': [0], 'new.js': [1] })
  })

  it('retains file-wide eligibility for replacements when the original source batch fails', async () => {
    const getGitDiffAsync = sinon.stub()
    getGitDiffAsync.onFirstCall().resolves('test.js\n')
    getGitDiffAsync.onSecondCall().resolves(
      `diff --git a/test.js b/test.js\nindex ${'e'.repeat(40)}..${'f'.repeat(40)} 100644\n@@ -1 +1 @@\n`
    )
    const getGitBlobsAsync = sinon.stub().rejects(new Error('output too large'))
    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': { getGitDiffAsync, getGitBlobsAsync },
      '../../ci-visibility/requests/fs-cache': { isCacheEnabled: () => false },
    })
    const files = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': 'b'.repeat(40) },
      gitRoot: '/repo',
      testFramework: 'mocha',
      getUserProvidedGitMetadata: () => ({}),
    })
    sinon.assert.calledOnce(getGitBlobsAsync)
    assert.deepStrictEqual(files, { 'test.js': [0] })
  })

  it('uses two-stage diffs for line-level frameworks and scopes stage 2 to candidateFiles', async () => {
    const getGitBlobsAsync = sinon.stub()
    const getGitDiffAsyncStub = sinon.stub()
    getGitDiffAsyncStub.onCall(0).resolves('src/unrelated.js\nfeatures/login.feature\nsteps/login.js\n')
    getGitDiffAsyncStub.onCall(1).resolves(
      'diff --git a/features/login.feature b/features/login.feature\n@@ -1 +5,2 @@\n'
    )
    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitBlobsAsync,
        getGitDiffAsync: getGitDiffAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const modifiedFiles = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': 'a'.repeat(40),
        'git.pull_request.base_branch_sha': 'b'.repeat(40),
      },
      gitRoot: '/repo',
      testFramework: 'cucumber',
      candidateFiles: ['features/login.feature', 'features/other.feature'],
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.deepStrictEqual(modifiedFiles, { 'features/login.feature': [5, 6] })
    sinon.assert.notCalled(getGitBlobsAsync)
    sinon.assert.calledTwice(getGitDiffAsyncStub)
    sinon.assert.calledWithMatch(getGitDiffAsyncStub.secondCall, 'b'.repeat(40), undefined, '/repo', {
      paths: ['features/login.feature'],
      skipFetchCheck: true,
      throwOnError: true,
    })
  })

  it('skips stage 2 for line-level frameworks when stage 1 reports no matching files', async () => {
    const getGitDiffAsyncStub = sinon.stub().resolves('README.md\n')
    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitDiffAsync: getGitDiffAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const modifiedFiles = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': 'a'.repeat(40),
        'git.pull_request.base_branch_sha': 'b'.repeat(40),
      },
      gitRoot: '/repo',
      testFramework: 'cucumber',
      candidateFiles: ['features/login.feature'],
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.deepStrictEqual(modifiedFiles, {})
    sinon.assert.calledOnce(getGitDiffAsyncStub)
  })

  it('uses the PR merge-commit fast path without calling ls-remote or branch discovery', async () => {
    const mergeSha = '1'.repeat(40)
    const baseTipSha = '2'.repeat(40)
    const prHeadSha = '3'.repeat(40)
    const getCommitParentsAsyncStub = sinon.stub().resolves([baseTipSha, prHeadSha])
    const getGitDiffAsyncStub = sinon.stub().resolves('test/pr.spec.js\n')
    const getGitRemoteNameAsyncStub = sinon.stub()

    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getCommitParentsAsync: getCommitParentsAsyncStub,
        getGitDiffAsync: getGitDiffAsyncStub,
        getGitRemoteNameAsync: getGitRemoteNameAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const modifiedFiles = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': mergeSha,
        'ci.git.merge_commit_sha': mergeSha,
        'git.commit.head.sha': prHeadSha,
        'git.pull_request.base_branch_head_sha': baseTipSha,
        'git.pull_request.base_branch': 'main',
      },
      gitRoot: '/repo',
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.deepStrictEqual(modifiedFiles, { 'test/pr.spec.js': [1] })
    sinon.assert.calledOnceWithExactly(getCommitParentsAsyncStub, mergeSha, '/repo')
    sinon.assert.notCalled(getGitRemoteNameAsyncStub)
    sinon.assert.calledOnceWithMatch(getGitDiffAsyncStub, baseTipSha, mergeSha, '/repo', {
      nameOnly: true,
      throwOnError: true,
    })
  })

  it('skips branch discovery on the default branch tip while preserving working-tree diffs', async () => {
    const tipSha = '4'.repeat(40)
    const getGitDiffAsyncStub = sinon.stub().resolves('test/edited.spec.js\n')
    const checkAndFetchBranchesAsyncStub = sinon.stub()

    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitRemoteNameAsync: sinon.stub().resolves('origin'),
        getSourceBranchAsync: sinon.stub().resolves('main'),
        getDefaultRemoteBranchAsync: sinon.stub().resolves('main'),
        getRevParseAsync: sinon.stub().resolves(tipSha),
        getGitDiffAsync: getGitDiffAsyncStub,
        checkAndFetchBranchesAsync: checkAndFetchBranchesAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const modifiedFiles = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': tipSha,
        'git.branch': 'main',
      },
      gitRoot: '/repo',
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.deepStrictEqual(modifiedFiles, { 'test/edited.spec.js': [1] })
    sinon.assert.notCalled(checkAndFetchBranchesAsyncStub)
    sinon.assert.calledOnceWithMatch(getGitDiffAsyncStub, tipSha, undefined, '/repo', {
      nameOnly: true,
      skipFetchCheck: true,
      throwOnError: true,
    })

    getGitDiffAsyncStub.resetHistory()
    const explicitTargetResult = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': tipSha,
        'git.commit.head.sha': tipSha,
        'git.branch': 'main',
      },
      gitRoot: '/repo',
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(explicitTargetResult, {})
    sinon.assert.notCalled(getGitDiffAsyncStub)
  })

  it('caches clean or commit-targeted diffs when fs-cache is enabled and invalidates on dirty tree or new HEAD',
    async () => {
      const cacheStore = new Map()
      const getGitDiffAsyncStub = sinon.stub()
      getGitDiffAsyncStub.onCall(0).rejects(new Error('diff failed'))
      getGitDiffAsyncStub.onCall(1).resolves('test/cached.spec.js\n')
      getGitDiffAsyncStub.onCall(2).resolves('test/dirty.spec.js\n')
      getGitDiffAsyncStub.onCall(3).resolves('test/committed.spec.js\n')
      const hasWorkingTreeChangesAsyncStub = sinon.stub().resolves(false)
      const getRevParseAsyncStub = sinon.stub().resolves('5'.repeat(40))

      const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          getGitDiffAsync: getGitDiffAsyncStub,
          hasWorkingTreeChangesAsync: hasWorkingTreeChangesAsyncStub,
          getRevParseAsync: getRevParseAsyncStub,
        },
        '../../ci-visibility/requests/fs-cache': {
          isCacheEnabled: () => true,
          buildCacheKey: (prefix, parts) => `${prefix}:${JSON.stringify(parts)}`,
          writeToCache: (key, data) => cacheStore.set(key, data),
          withCache: (key, fetchFn, done) => {
            if (cacheStore.has(key)) {
              return done(null, cacheStore.get(key))
            }
            fetchFn(key, done)
          },
        },
      })

      const options = {
        testEnvironmentMetadata: {
          'git.commit.sha': '5'.repeat(40),
          'git.pull_request.base_branch_sha': '6'.repeat(40),
        },
        gitRoot: '/repo',
        getUserProvidedGitMetadata: () => ({}),
      }

      await assert.rejects(
        getModifiedFilesForCheckout(options),
        /No modified tests could have been retrieved/
      )
      assert.strictEqual(cacheStore.size, 0)

      const firstSuccess = await getModifiedFilesForCheckout(options)
      const secondSuccess = await getModifiedFilesForCheckout(options)
      assert.deepStrictEqual(firstSuccess, { 'test/cached.spec.js': [1] })
      assert.deepStrictEqual(secondSuccess, { 'test/cached.spec.js': [1] })
      sinon.assert.calledTwice(getGitDiffAsyncStub)

      // When tracked working-tree edits exist and no explicit target commit is set, bypass the cache.
      hasWorkingTreeChangesAsyncStub.resolves(true)
      const dirtySuccess = await getModifiedFilesForCheckout(options)
      assert.deepStrictEqual(dirtySuccess, { 'test/dirty.spec.js': [1] })
      sinon.assert.calledThrice(getGitDiffAsyncStub)

      // When HEAD advances in a reused process while metadata retains the original commit SHA, key must miss.
      hasWorkingTreeChangesAsyncStub.resolves(false)
      getRevParseAsyncStub.resolves('8'.repeat(40))
      const newHeadSuccess = await getModifiedFilesForCheckout(options)
      assert.deepStrictEqual(newHeadSuccess, { 'test/committed.spec.js': [1] })
      sinon.assert.callCount(getGitDiffAsyncStub, 4)
    })

  it('passes a validator to fs-cache that rejects corrupt cached modified-files payloads', async () => {
    const getGitDiffAsyncStub = sinon.stub().resolves('test/fresh.spec.js\n')
    const hasWorkingTreeChangesAsyncStub = sinon.stub().resolves(false)
    const getRevParseAsyncStub = sinon.stub().resolves('5'.repeat(40))
    let capturedValidate

    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitDiffAsync: getGitDiffAsyncStub,
        hasWorkingTreeChangesAsync: hasWorkingTreeChangesAsyncStub,
        getRevParseAsync: getRevParseAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => true,
        buildCacheKey: (prefix, parts) => `${prefix}:${JSON.stringify(parts)}`,
        writeToCache: () => {},
        withCache: (key, fetchFn, done, _cacheTtlMs, validate) => {
          capturedValidate = validate
          fetchFn(key, done)
        },
      },
    })

    const result = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': '5'.repeat(40),
        'git.pull_request.base_branch_sha': '6'.repeat(40),
      },
      gitRoot: '/repo',
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.deepStrictEqual(result, { 'test/fresh.spec.js': [1] })
    assert.strictEqual(typeof capturedValidate, 'function')
    assert.strictEqual(capturedValidate({ 'a.js': [1, 42], 'b.js': [] }), true)
    assert.strictEqual(capturedValidate({}), true)
    assert.strictEqual(capturedValidate(null), false)
    assert.strictEqual(capturedValidate([]), false)
    assert.strictEqual(capturedValidate('bad'), false)
    assert.strictEqual(capturedValidate({ 'a.js': 'not-an-array' }), false)
    assert.strictEqual(capturedValidate({ 'a.js': [-1] }), false)
    assert.strictEqual(capturedValidate({ 'a.js': [1.5] }), true)
    assert.strictEqual(capturedValidate({ 'a.js': [1.25] }), false)
    assert.strictEqual(capturedValidate({ 'a.js': ['1'] }), false)
  })

  it('bypasses fs-cache when base SHA is unpinned so moved base refs are never served stale', async () => {
    const cacheStore = new Map()
    const headSha = '5'.repeat(40)
    const oldBaseSha = '6'.repeat(40)
    const getMergeBaseAsyncStub = sinon.stub()
    getMergeBaseAsyncStub.onCall(0).resolves(oldBaseSha)
    getMergeBaseAsyncStub.onCall(1).resolves(headSha)
    const getGitDiffAsyncStub = sinon.stub()
    getGitDiffAsyncStub.onCall(0).resolves('test/impacted.spec.js\n')
    getGitDiffAsyncStub.onCall(1).resolves('')

    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitRemoteNameAsync: sinon.stub().resolves('origin'),
        getSourceBranchAsync: sinon.stub().resolves('feature'),
        hasLocalGitObjectAsync: sinon.stub().resolves(true),
        getMergeBaseAsync: getMergeBaseAsyncStub,
        hasWorkingTreeChangesAsync: sinon.stub().resolves(false),
        getRevParseAsync: sinon.stub().resolves(headSha),
        getGitDiffAsync: getGitDiffAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => true,
        buildCacheKey: (prefix, parts) => `${prefix}:${JSON.stringify(parts)}`,
        writeToCache: (key, data) => cacheStore.set(key, data),
        withCache: (key, fetchFn, done) => {
          if (cacheStore.has(key)) {
            return done(null, cacheStore.get(key))
          }
          fetchFn(key, done)
        },
      },
    })

    const unpinnedOptions = {
      testEnvironmentMetadata: {
        'git.commit.sha': headSha,
        'git.pull_request.base_branch': 'main',
      },
      gitRoot: '/repo',
      getUserProvidedGitMetadata: () => ({}),
    }

    assert.deepStrictEqual(await getModifiedFilesForCheckout(unpinnedOptions), { 'test/impacted.spec.js': [1] })
    assert.strictEqual(cacheStore.size, 0)
    // After the base ref advances to HEAD, the second call must recompute {} instead of reusing stale results.
    assert.deepStrictEqual(await getModifiedFilesForCheckout(unpinnedOptions), {})
    sinon.assert.calledTwice(getMergeBaseAsyncStub)
    sinon.assert.calledTwice(getGitDiffAsyncStub)
  })

  it('skips waiting for history recovery on shallow checkouts when local ancestry is complete', async () => {
    const waitForGitHistoryRecoveryStub = sinon.stub().returns(new Promise(() => {}))
    const checkAndFetchBranchesAsyncStub = sinon.stub().resolves()
    const getMergeBaseAsyncStub = sinon.stub().resolves('7'.repeat(40))
    const hasShallowBoundaryInRangeAsyncStub = sinon.stub().resolves(false)
    const getGitDiffAsyncStub = sinon.stub().resolves('test/local-shallow.spec.js\n')

    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        isShallowRepositoryAsync: sinon.stub().resolves(true),
        getGitRemoteNameAsync: sinon.stub().resolves('origin'),
        getSourceBranchAsync: sinon.stub().resolves('feature'),
        checkAndFetchBranchesAsync: checkAndFetchBranchesAsyncStub,
        getMergeBaseAsync: getMergeBaseAsyncStub,
        hasShallowBoundaryInRangeAsync: hasShallowBoundaryInRangeAsyncStub,
        hasLocalGitObjectAsync: sinon.stub().resolves(true),
        getGitDiffAsync: getGitDiffAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const modifiedFiles = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': '8'.repeat(40),
        'git.branch': 'feature',
        'git.pull_request.base_branch': 'main',
      },
      gitRoot: '/repo',
      waitForGitHistoryRecovery: waitForGitHistoryRecoveryStub,
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.deepStrictEqual(modifiedFiles, { 'test/local-shallow.spec.js': [1] })
    sinon.assert.calledOnce(getMergeBaseAsyncStub)
    sinon.assert.calledOnceWithExactly(hasShallowBoundaryInRangeAsyncStub, 'main', 'feature', '/repo')
    sinon.assert.notCalled(checkAndFetchBranchesAsyncStub)
    sinon.assert.notCalled(waitForGitHistoryRecoveryStub)
  })

  it('keeps pre-recovery shallow discovery local-only and retries even if unshallow finishes during pass 1',
    async () => {
      const events = []
      let resolveHistoryRecovery
      const historyRecoveryPromise = new Promise(resolve => {
        resolveHistoryRecovery = () => {
          events.push('history-recovery-done')
          resolve()
        }
      })

      const isShallowRepositoryAsyncStub = sinon.stub()
      isShallowRepositoryAsyncStub.onCall(0).resolves(true)
      // Simulate concurrent unshallowing completing before the post-pass check.
      isShallowRepositoryAsyncStub.onCall(1).resolves(false)

      const checkAndFetchBranchesAsyncStub = sinon.stub().callsFake(async () => {
        events.push('fetch-branches')
      })
      const getGitDiffAsyncStub = sinon.stub().callsFake(async () => {
        events.push('diff')
        return 'test/shallow.spec.js\n'
      })
      const getMergeBaseAsyncStub = sinon.stub()
      getMergeBaseAsyncStub.onCall(0).callsFake(async () => {
        events.push('merge-base-pass1')
        return '6'.repeat(40)
      })
      getMergeBaseAsyncStub.onCall(1).callsFake(async () => {
        events.push('merge-base-pass2')
        return '7'.repeat(40)
      })

      const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
        './git': {
          isShallowRepositoryAsync: isShallowRepositoryAsyncStub,
          getGitRemoteNameAsync: sinon.stub().resolves('origin'),
          getSourceBranchAsync: sinon.stub().resolves('feature'),
          getDefaultRemoteBranchAsync: sinon.stub().resolves('main'),
          getLocalBranchesAsync: sinon.stub().resolves(['origin/main']),
          checkAndFetchBranchesAsync: checkAndFetchBranchesAsyncStub,
          getMergeBaseAsync: getMergeBaseAsyncStub,
          getCountsAsync: sinon.stub().resolves({ ahead: 1, behind: 0 }),
          getRevParseAsync: sinon.stub().resolves('8'.repeat(40)),
          hasShallowBoundaryInRangeAsync: sinon.stub().resolves(false),
          hasLocalGitObjectAsync: sinon.stub().resolves(true),
          getGitDiffAsync: getGitDiffAsyncStub,
        },
        '../../ci-visibility/requests/fs-cache': {
          isCacheEnabled: () => false,
        },
      })

      const pending = getModifiedFilesForCheckout({
        testEnvironmentMetadata: {
          'git.commit.sha': '8'.repeat(40),
          'git.branch': 'feature',
        },
        gitRoot: '/repo',
        waitForGitHistoryRecovery: () => historyRecoveryPromise,
        getUserProvidedGitMetadata: () => ({}),
      })

      await new Promise(resolve => setImmediate(resolve))
      // Pass 1 must not call checkAndFetchBranchesAsync while upload recovery is still pending.
      sinon.assert.notCalled(checkAndFetchBranchesAsyncStub)

      resolveHistoryRecovery()
      const modifiedFiles = await pending
      assert.deepStrictEqual(modifiedFiles, { 'test/shallow.spec.js': [1] })
      sinon.assert.calledOnce(checkAndFetchBranchesAsyncStub)
      assert.deepStrictEqual(events, [
        'merge-base-pass1',
        'history-recovery-done',
        'fetch-branches',
        'merge-base-pass2',
        'diff',
      ])
    })

  it('rejects a shallow merge base when a shallow boundary lies in range and recomputes after recovery', async () => {
    const events = []
    let historyRecovered = false
    let resolveHistoryRecovery
    const historyRecoveryPromise = new Promise(resolve => {
      resolveHistoryRecovery = () => {
        historyRecovered = true
        events.push('history-recovery-done')
        resolve()
      }
    })

    const hasShallowBoundaryInRangeAsyncStub = sinon.stub().callsFake(async () => {
      events.push('boundary-check')
      return !historyRecovered
    })
    const getMergeBaseAsyncStub = sinon.stub().callsFake(async () => {
      events.push(historyRecovered ? 'true-merge-base' : 'stale-merge-base')
      return historyRecovered ? '2'.repeat(40) : '1'.repeat(40)
    })
    const getGitDiffAsyncStub = sinon.stub().callsFake(async baseSha => {
      events.push(`diff:${baseSha}`)
      return 'test/real.spec.js\n'
    })

    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        isShallowRepositoryAsync: sinon.stub().resolves(true),
        getGitRemoteNameAsync: sinon.stub().resolves('origin'),
        getSourceBranchAsync: sinon.stub().resolves('feature'),
        hasLocalGitObjectAsync: sinon.stub().resolves(true),
        getMergeBaseAsync: getMergeBaseAsyncStub,
        hasShallowBoundaryInRangeAsync: hasShallowBoundaryInRangeAsyncStub,
        getGitDiffAsync: getGitDiffAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const pending = getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': '8'.repeat(40),
        'git.branch': 'feature',
        'git.pull_request.base_branch': 'main',
      },
      gitRoot: '/repo',
      waitForGitHistoryRecovery: () => historyRecoveryPromise,
      getUserProvidedGitMetadata: () => ({}),
    })

    await new Promise(resolve => setImmediate(resolve))
    // Boundary check must run BEFORE getMergeBaseAsync so concurrent recovery cannot hide a stale base.
    assert.deepStrictEqual(events, ['boundary-check'])

    resolveHistoryRecovery()
    const modifiedFiles = await pending
    assert.deepStrictEqual(modifiedFiles, { 'test/real.spec.js': [1] })
    assert.deepStrictEqual(events, [
      'boundary-check',
      'history-recovery-done',
      'true-merge-base',
      `diff:${'2'.repeat(40)}`,
    ])
  })

  it('defers multi-candidate selection when another local candidate has a shallow boundary', async () => {
    const events = []
    let historyRecovered = false
    let resolveHistoryRecovery
    const historyRecoveryPromise = new Promise(resolve => {
      resolveHistoryRecovery = () => {
        historyRecovered = true
        resolve()
      }
    })
    const getMergeBaseAsyncStub = sinon.stub().callsFake(async candidate => {
      events.push(`merge-base:${candidate}:${historyRecovered ? 'after' : 'before'}`)
      if (candidate === 'origin/main') {
        return '1'.repeat(40)
      }
      if (candidate === 'origin/release/1.0') {
        return historyRecovered ? '2'.repeat(40) : '3'.repeat(40)
      }
      return '4'.repeat(40)
    })
    const getCountsAsyncStub = sinon.stub().callsFake(async (_source, candidate) => {
      if (candidate === 'origin/main') {
        return { ahead: 5, behind: 0 }
      }
      if (candidate === 'origin/release/1.0') {
        return { ahead: historyRecovered ? 1 : 9, behind: 0 }
      }
      return { ahead: 10, behind: 0 }
    })
    const hasShallowBoundaryInRangeAsyncStub = sinon.stub().callsFake(async candidate => {
      events.push(`boundary:${candidate}`)
      return candidate === 'origin/release/1.0'
    })
    const getGitDiffAsyncStub = sinon.stub().callsFake(async baseSha => {
      return baseSha === '2'.repeat(40) ? 'test/release.spec.js\n' : 'test/main.spec.js\n'
    })

    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        isShallowRepositoryAsync: sinon.stub().resolves(true),
        getGitRemoteNameAsync: sinon.stub().resolves('origin'),
        getSourceBranchAsync: sinon.stub().resolves('feature'),
        getDefaultRemoteBranchAsync: sinon.stub().resolves('main'),
        getLocalBranchesAsync: sinon.stub().resolves([
          'origin/main', 'origin/release/1.0', 'origin/master', 'origin/preprod',
          'origin/prod', 'origin/dev', 'origin/development', 'origin/trunk',
        ]),
        checkAndFetchBranchesAsync: sinon.stub().resolves(),
        getMergeBaseAsync: getMergeBaseAsyncStub,
        getCountsAsync: getCountsAsyncStub,
        hasShallowBoundaryInRangeAsync: hasShallowBoundaryInRangeAsyncStub,
        getRevParseAsync: sinon.stub().resolves('9'.repeat(40)),
        hasLocalGitObjectAsync: sinon.stub().resolves(true),
        getGitDiffAsync: getGitDiffAsyncStub,
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    const pending = getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': '8'.repeat(40),
        'git.branch': 'feature',
      },
      gitRoot: '/repo',
      waitForGitHistoryRecovery: () => historyRecoveryPromise,
      getUserProvidedGitMetadata: () => ({}),
    })

    await new Promise(resolve => setImmediate(resolve))
    sinon.assert.notCalled(getGitDiffAsyncStub)
    // Boundary validation must happen before merge-base evaluation for every candidate.
    assert.ok(events.includes('boundary:origin/release/1.0'))
    assert.ok(!events.includes('merge-base:origin/release/1.0:before'))
    assert.ok(events.indexOf('boundary:origin/main') < events.indexOf('merge-base:origin/main:before'))

    resolveHistoryRecovery()
    const modifiedFiles = await pending
    assert.deepStrictEqual(modifiedFiles, { 'test/release.spec.js': [1] })
    sinon.assert.calledWithExactly(hasShallowBoundaryInRangeAsyncStub, 'origin/release/1.0', 'feature', '/repo')
    sinon.assert.calledOnceWithExactly(getGitDiffAsyncStub, '2'.repeat(40), undefined, '/repo', {
      nameOnly: true,
      remoteName: 'origin',
      skipFetchCheck: false,
      throwOnError: true,
    })
  })

  it('does not wait for pending git history recovery on non-shallow checkouts', async () => {
    const waitForGitHistoryRecoveryStub = sinon.stub().returns(new Promise(() => {}))
    const getMergeBaseAsyncStub = sinon.stub().resolves('')
    const { getModifiedFilesForCheckout } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        isShallowRepositoryAsync: sinon.stub().resolves(false),
        getGitRemoteNameAsync: sinon.stub().resolves('origin'),
        getSourceBranchAsync: sinon.stub().resolves('feature'),
        getDefaultRemoteBranchAsync: sinon.stub().resolves('main'),
        getLocalBranchesAsync: sinon.stub().resolves(['origin/main']),
        checkAndFetchBranchesAsync: sinon.stub().resolves(),
        getMergeBaseAsync: getMergeBaseAsyncStub,
        getCountsAsync: sinon.stub().resolves({ ahead: 1, behind: 0 }),
        getRevParseAsync: sinon.stub().resolves('8'.repeat(40)),
        hasLocalGitObjectAsync: sinon.stub().resolves(true),
        getGitDiffAsync: sinon.stub().resolves('test/non-shallow.spec.js\n'),
      },
      '../../ci-visibility/requests/fs-cache': {
        isCacheEnabled: () => false,
      },
    })

    await assert.rejects(
      getModifiedFilesForCheckout({
        testEnvironmentMetadata: {
          'git.commit.sha': '8'.repeat(40),
          'git.branch': 'feature',
        },
        gitRoot: '/repo',
        testFramework: 'vitest',
        waitForGitHistoryRecovery: waitForGitHistoryRecoveryStub,
        getUserProvidedGitMetadata: () => ({}),
      }),
      /No modified tests could have been retrieved/
    )

    sinon.assert.calledOnce(getMergeBaseAsyncStub)
    sinon.assert.notCalled(waitForGitHistoryRecoveryStub)
  })
})

describe('checkShaDiscrepancies', () => {
  const incrementCountMetricStub = sinon.stub()

  it('return true if the CI/Git Client repository URL is different from the user provided repository URL', () => {
    const ciMetadata = {
      [GIT_COMMIT_SHA]: '1234af',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
    }
    const userProvidedGitMetadata = {
      [GIT_COMMIT_SHA]: '1234af',
      [GIT_REPOSITORY_URL]: 'Bad URL',
    }
    const getGitInformationDiscrepancyStub = sinon.stub()
    getGitInformationDiscrepancyStub.returns({
      gitRepositoryUrl: 'Bad URL 2',
      gitCommitSHA: '1234af',
    })
    const { checkShaDiscrepancies } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitInformationDiscrepancy: getGitInformationDiscrepancyStub,
      },
      '../../ci-visibility/telemetry': {
        incrementCountMetric: incrementCountMetricStub,
      },
    })

    checkShaDiscrepancies(ciMetadata, userProvidedGitMetadata)

    const expectedCalls = [
      { type: 'repository_discrepancy', expectedProvider: 'user_supplied', discrepantProvider: 'git_client' },
      { type: 'repository_discrepancy', expectedProvider: 'user_supplied', discrepantProvider: 'ci_provider' },
      { type: 'repository_discrepancy', expectedProvider: 'git_client', discrepantProvider: 'ci_provider' },
    ]

    expectedCalls.forEach(({ type, expectedProvider, discrepantProvider }) => {
      sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_COMMIT_SHA_DISCREPANCY, {
        type,
        expected_provider: expectedProvider,
        discrepant_provider: discrepantProvider,
      })
    })
    sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_SHA_MATCH, { matched: false })
  })

  it('return true if the CI/Git Client commit SHA is different from the user provided commit SHA', () => {
    incrementCountMetricStub.resetHistory()
    const ciMetadata = {
      [GIT_COMMIT_SHA]: 'abcd',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
    }
    const userProvidedGitMetadata = {
      [GIT_COMMIT_SHA]: 'efgh',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
    }
    const getGitInformationDiscrepancyStub = sinon.stub()
    getGitInformationDiscrepancyStub.returns({
      gitRepositoryUrl: 'https://github.com/datadog/dd-trace-js.git',
      gitCommitSHA: 'ijkl',
    })
    const { checkShaDiscrepancies } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitInformationDiscrepancy: getGitInformationDiscrepancyStub,
      },
      '../../ci-visibility/telemetry': {
        incrementCountMetric: incrementCountMetricStub,
      },
    })

    checkShaDiscrepancies(ciMetadata, userProvidedGitMetadata)

    const expectedCalls = [
      { type: 'commit_discrepancy', expectedProvider: 'user_supplied', discrepantProvider: 'git_client' },
      { type: 'commit_discrepancy', expectedProvider: 'user_supplied', discrepantProvider: 'ci_provider' },
      { type: 'commit_discrepancy', expectedProvider: 'git_client', discrepantProvider: 'ci_provider' },
    ]

    expectedCalls.forEach(({ type, expectedProvider, discrepantProvider }) => {
      sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_COMMIT_SHA_DISCREPANCY, {
        type,
        expected_provider: expectedProvider,
        discrepant_provider: discrepantProvider,
      })
    })
    sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_SHA_MATCH, { matched: false })
  })

  it('increment TELEMETRY_GIT_SHA_MATCH with match: true when all values match', () => {
    incrementCountMetricStub.resetHistory()
    const ciMetadata = {
      [GIT_COMMIT_SHA]: '1234af',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
    }
    const userProvidedGitMetadata = {
      [GIT_COMMIT_SHA]: '1234af',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
    }
    const getGitInformationDiscrepancyStub = sinon.stub()
    getGitInformationDiscrepancyStub.returns({
      gitRepositoryUrl: 'https://github.com/datadog/dd-trace-js.git',
      gitCommitSHA: '1234af',
    })
    const { checkShaDiscrepancies } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitInformationDiscrepancy: getGitInformationDiscrepancyStub,
      },
      '../../ci-visibility/telemetry': {
        incrementCountMetric: incrementCountMetricStub,
      },
    })

    checkShaDiscrepancies(ciMetadata, userProvidedGitMetadata)

    sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_SHA_MATCH, { matched: true })
  })

  it('accepts pre-extracted git metadata without invoking getGitInformationDiscrepancy', () => {
    incrementCountMetricStub.resetHistory()
    const getGitInformationDiscrepancyStub = sinon.stub()
    const { checkShaDiscrepancies } = proxyquire('../../../src/plugins/util/test', {
      './git': {
        getGitInformationDiscrepancy: getGitInformationDiscrepancyStub,
      },
      '../../ci-visibility/telemetry': {
        incrementCountMetric: incrementCountMetricStub,
      },
    })

    checkShaDiscrepancies(
      {
        [GIT_COMMIT_SHA]: 'abcd',
        [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
      },
      {},
      {
        gitCommitSHA: 'efgh',
        gitRepositoryUrl: 'https://github.com/datadog/dd-trace-js.git',
      }
    )

    sinon.assert.notCalled(getGitInformationDiscrepancyStub)
    sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_COMMIT_SHA_DISCREPANCY, {
      type: 'commit_discrepancy',
      expected_provider: 'git_client',
      discrepant_provider: 'ci_provider',
    })
    sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_SHA_MATCH, { matched: false })
  })

  it('reuses getGitMetadata in getTestEnvironmentMetadata without calling getGitInformationDiscrepancy', () => {
    incrementCountMetricStub.resetHistory()
    const getGitInformationDiscrepancyStub = sinon.stub()
    const getGitMetadataStub = sinon.stub().returns({
      [GIT_COMMIT_SHA]: '1111111111111111111111111111111111111111',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
    })
    const { getTestEnvironmentMetadata } = proxyquire('../../../src/plugins/util/test', {
      './ci': {
        getCIMetadata: sinon.stub().returns({
          [GIT_COMMIT_SHA]: '2222222222222222222222222222222222222222',
          [GIT_REPOSITORY_URL]: 'https://github.com/datadog/dd-trace-js.git',
        }),
      },
      './user-provided-git': {
        getUserProviderGitMetadata: sinon.stub().returns({}),
      },
      './git': {
        getGitMetadata: getGitMetadataStub,
        getGitInformationDiscrepancy: getGitInformationDiscrepancyStub,
      },
      '../../ci-visibility/telemetry': {
        incrementCountMetric: incrementCountMetricStub,
      },
    })

    getTestEnvironmentMetadata('jest', {}, false)

    sinon.assert.calledOnce(getGitMetadataStub)
    sinon.assert.notCalled(getGitInformationDiscrepancyStub)
    sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_COMMIT_SHA_DISCREPANCY, {
      type: 'commit_discrepancy',
      expected_provider: 'git_client',
      discrepant_provider: 'ci_provider',
    })
    sinon.assert.calledWith(incrementCountMetricStub, TELEMETRY_GIT_SHA_MATCH, { matched: false })
  })
})

describe('getTestLocation', () => {
  it('returns the line of the first frame matching the suite path', () => {
    const error = {
      stack: [
        'Error: boom',
        '    at assert (/repo/node_modules/chai/lib.js:100:7)',
        '    at Context.<anonymous> (/repo/test/foo.spec.js:42:13)',
      ].join('\n'),
    }
    assert.deepStrictEqual(getTestLocation(error, '/repo/test/foo.spec.js'), {
      file: '/repo/test/foo.spec.js', line: 42, column: 13,
    })
  })

  it('ignores parentheses in the function name', () => {
    const error = { stack: 'Error\n    at foo(bar) (/repo/test/foo.spec.js:42:13)' }
    assert.strictEqual(getTestLocation(error, '/repo/test/foo.spec.js').line, 42)
  })

  it('parses frames without a parenthesized function name', () => {
    const error = { stack: 'Error\n    at /repo/test/bar.spec.js:7:2' }
    assert.strictEqual(getTestLocation(error, '/repo/test/bar.spec.js').line, 7)
  })

  it('parses a frame without a column number', () => {
    const error = { stack: 'Error\n    at /repo/test/bar.spec.js:7' }
    assert.deepStrictEqual(getTestLocation(error, '/repo/test/bar.spec.js'), {
      file: '/repo/test/bar.spec.js', line: 7,
    })
  })

  it('uses the source location from an eval frame', () => {
    const error = {
      stack: 'Error\n    at eval (eval at run (/repo/test/foo.spec.js:42:13), <anonymous>:1:3)',
    }
    assert.strictEqual(getTestLocation(error, '/repo/test/foo.spec.js').line, 42)
  })

  it('uses the source location from a nested eval frame', () => {
    const error = {
      stack: 'Error\n    at eval (eval at outer (eval at run (/repo/test/foo.spec.js:42:13)), <anonymous>:1:3)',
    }
    assert.strictEqual(getTestLocation(error, '/repo/test/foo.spec.js').line, 42)
  })

  it('returns undefined without a stack or matching frame', () => {
    assert.strictEqual(getTestLocation({}, '/repo/test/foo.spec.js'), undefined)
    assert.strictEqual(getTestLocation({ stack: 'Error\n    at fn (/repo/x.js:1:1)' }, '/repo/miss.js'), undefined)
    assert.strictEqual(
      getTestLocation({ stack: 'Error\n    at /repo/test/foo.spec.js' }, '/repo/test/foo.spec.js'),
      undefined
    )
  })

  it('stays linear on an attacker-shaped newline-free frame', () => {
    const suite = '/repo/test/evil.spec.js'
    const error = { stack: `at ${'('.repeat(200_000)}${suite}:5:1` }
    assert.strictEqual(getTestLocation(error, suite).line, 5)
  })
})

describe('getFileAndLineNumberFromError', () => {
  it('returns the file, line, and index of the first non-dependency frame under the repo root', () => {
    const error = {
      stack: [
        'Error: boom',
        '    at dep (/repo/node_modules/x/index.js:9:9)',
        '    at handler (/repo/src/server.js:128:20)',
      ].join('\n'),
    }
    assert.deepStrictEqual(getFileAndLineNumberFromError(error, '/repo'), ['/repo/src/server.js', 128, 1])
  })

  it('parses frames without a parenthesized function name', () => {
    const error = { stack: 'Error\n    at /repo/src/run.js:3:7' }
    assert.deepStrictEqual(getFileAndLineNumberFromError(error, '/repo'), ['/repo/src/run.js', 3, 0])
  })

  it('preserves parentheses in wrapped and unwrapped file paths', () => {
    const wrappedError = { stack: 'Error\n    at handler (/repo/src/a(b).js:12:3)' }
    const unwrappedError = { stack: 'Error\n    at /repo/src/a(b).js:12:3' }

    assert.deepStrictEqual(getFileAndLineNumberFromError(wrappedError, '/repo'), ['/repo/src/a(b).js', 12, 0])
    assert.deepStrictEqual(getFileAndLineNumberFromError(unwrappedError, '/repo'), ['/repo/src/a(b).js', 12, 0])
  })

  it('preserves a repeated repository root in wrapped and unwrapped file paths', () => {
    const wrappedError = { stack: 'Error\n    at handler (/app/packages/app/index.js:12:3)' }
    const unwrappedError = { stack: 'Error\n    at /app/packages/app/index.js:12:3' }

    assert.deepStrictEqual(
      getFileAndLineNumberFromError(wrappedError, '/app'),
      ['/app/packages/app/index.js', 12, 0]
    )
    assert.deepStrictEqual(
      getFileAndLineNumberFromError(unwrappedError, '/app'),
      ['/app/packages/app/index.js', 12, 0]
    )
  })

  it('does not parse a repository root from the function name', () => {
    const error = { stack: 'Error\n    at /app (/app/src/index.js:12:3)' }
    const fileUrlError = { stack: 'Error\n    at /app (file:///app/packages/app/index.js:12:3)' }

    assert.deepStrictEqual(getFileAndLineNumberFromError(error, '/app'), ['/app/src/index.js', 12, 0])
    assert.deepStrictEqual(
      getFileAndLineNumberFromError(fileUrlError, '/app'),
      ['/app/packages/app/index.js', 12, 0]
    )
  })

  it('ignores parentheses in the function name', () => {
    const error = { stack: 'Error\n    at foo(bar) (/repo/src/run.js:12:3)' }
    assert.deepStrictEqual(getFileAndLineNumberFromError(error, '/repo'), ['/repo/src/run.js', 12, 0])
  })

  it('uses the source location from an eval frame', () => {
    const error = { stack: 'Error\n    at eval (eval at run (/repo/src/run.js:42:13), <anonymous>:1:3)' }
    assert.deepStrictEqual(getFileAndLineNumberFromError(error, '/repo'), ['/repo/src/run.js', 42, 0])
  })

  it('uses the source location from a nested eval frame', () => {
    const error = {
      stack: 'Error\n    at eval (eval at outer (eval at run (/repo/src/run.js:42:13)), <anonymous>:1:3)',
    }
    assert.deepStrictEqual(getFileAndLineNumberFromError(error, '/repo'), ['/repo/src/run.js', 42, 0])
  })

  it('decodes the file paths of file URLs, but not of plain file paths', () => {
    // ESM frames show file URLs, which percent-encode characters such as spaces and brackets
    const fileUrlError = { stack: 'Error\n    at file:///repo/test%20dir/%5Bid%5D.spec.mjs:3:7' }
    const fileUrlWithoutColumnError = { stack: 'Error\n    at handler (file:///repo/test%20dir/a.spec.mjs:3)' }
    const evalError = { stack: 'Error\n    at eval (eval at run (file:///repo/test%20dir/a.mjs:42:13), <anonymous>:1:3)' }
    const filePathError = { stack: 'Error\n    at /repo/test%20dir/a.spec.js:3:7' }
    const queryError = { stack: 'Error\n    at file:///repo/test%20dir/a.spec.mjs?variant=%61#%78:3:7' }
    // On Windows, the repository root starts with the drive letter
    const windowsFileUrlError = { stack: 'Error\n    at file:///C:/repo/test%20dir/a.spec.mjs:3:7' }

    assert.deepStrictEqual(
      getFileAndLineNumberFromError(fileUrlError, '/repo'),
      ['/repo/test dir/[id].spec.mjs', 3, 0]
    )
    assert.deepStrictEqual(
      getFileAndLineNumberFromError(fileUrlWithoutColumnError, '/repo'),
      ['/repo/test dir/a.spec.mjs', 3, 0]
    )
    assert.deepStrictEqual(getFileAndLineNumberFromError(evalError, '/repo'), ['/repo/test dir/a.mjs', 42, 0])
    assert.deepStrictEqual(getFileAndLineNumberFromError(filePathError, '/repo'), ['/repo/test%20dir/a.spec.js', 3, 0])
    // Only the path of a file URL is decoded, as each query loads a distinct ES module
    assert.deepStrictEqual(
      getFileAndLineNumberFromError(queryError, '/repo'),
      ['/repo/test dir/a.spec.mjs?variant=%61#%78', 3, 0]
    )
    assert.deepStrictEqual(
      getFileAndLineNumberFromError(windowsFileUrlError, 'C:/repo'),
      ['C:/repo/test dir/a.spec.mjs', 3, 0]
    )
  })

  it('returns an empty array when only dependency frames match', () => {
    const error = { stack: 'Error\n    at dep (/repo/node_modules/x.js:1:1)' }
    assert.deepStrictEqual(getFileAndLineNumberFromError(error, '/repo'), [])
  })

  it('stays linear on an attacker-shaped newline-free frame', () => {
    const error = { stack: `at (${'a'.repeat(200_000)} /repo/src/x.js:5:1)` }
    assert.strictEqual(getFileAndLineNumberFromError(error, '/repo')[1], 5)
  })
})

describe('getNonDependencyStackFramesFromError', () => {
  it('returns non-dependency frames under the repo root', () => {
    const error = {
      stack: [
        'Error: boom',
        '    at dep (/repo/node_modules/x/index.js:9:9)',
        '    at handler (/repo/src/server.js:128:20)',
        '    at test (/repo/test/server.spec.js:7:5)',
      ].join('\n'),
    }

    assert.deepStrictEqual(getNonDependencyStackFramesFromError(error, '/repo'), [
      { file: '/repo/src/server.js', line: 128 },
      { file: '/repo/test/server.spec.js', line: 7 },
    ])
  })

  it('decodes the file paths of file URLs', () => {
    const error = { stack: 'Error: boom\n    at handler (file:///repo/src%20dir/server.mjs:128:20)' }

    assert.deepStrictEqual(getNonDependencyStackFramesFromError(error, '/repo'), [
      { file: '/repo/src dir/server.mjs', line: 128 },
    ])
  })

  it('returns an empty list when the error has no stack', () => {
    assert.deepStrictEqual(getNonDependencyStackFramesFromError({}, '/repo'), [])
  })
})
