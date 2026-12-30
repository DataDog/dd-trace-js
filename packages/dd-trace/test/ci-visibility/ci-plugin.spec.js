'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dc = require('dc-polyfill')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../setup/core')

const {
  OS_ARCHITECTURE,
  OS_PLATFORM,
  OS_VERSION,
  RUNTIME_NAME,
  RUNTIME_VERSION,
} = require('../../src/plugins/util/env')
const {
  CI_PROVIDER_NAME,
  CI_WORKSPACE_PATH,
  GIT_BRANCH,
  GIT_COMMIT_HEAD_MESSAGE,
  GIT_COMMIT_HEAD_SHA,
  GIT_COMMIT_MESSAGE,
  GIT_COMMIT_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_REPOSITORY_URL,
  GIT_TAG,
} = require('../../src/plugins/util/tags')
const {
  CI_APP_ORIGIN,
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_FAILED_TEST_REPLAY,
  DD_CAPABILITIES_IMPACTED_TESTS,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS,
  DI_DEBUG_ERROR_PREFIX,
  DI_DEBUG_ERROR_SNAPSHOT_ID_SUFFIX,
  DI_ERROR_DEBUG_INFO_CAPTURED,
  TEST_CODE_OWNERS,
  TEST_COMMAND,
  TEST_FRAMEWORK,
  TEST_FRAMEWORK_ADAPTER,
  TEST_FRAMEWORK_VERSION,
  TEST_IS_TEST_FRAMEWORK_WORKER,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_MODULE,
  TEST_MODULE_ID,
  TEST_NAME,
  TEST_SESSION_ID,
  TEST_SOURCE_FILE,
  TEST_SUITE,
  TEST_SUITE_ID,
  TEST_TYPE,
} = require('../../src/plugins/util/test')

describe('CiPlugin', () => {
  let CiPlugin
  let distributionMetric
  let getCodeOwnersFileEntries
  let getLocalCheckoutIdentity
  let getRecordedCheckoutIdentity
  let getRepositoryRoot
  let getTestEnvironmentMetadata
  let getUserProviderGitMetadata
  let incrementCountMetric
  let logError

  beforeEach(() => {
    distributionMetric = sinon.stub()
    getCodeOwnersFileEntries = sinon.stub()
    getLocalCheckoutIdentity = sinon.stub()
    getRecordedCheckoutIdentity = sinon.stub()
    getRepositoryRoot = sinon.stub()
    getTestEnvironmentMetadata = sinon.stub().returns(getTestEnvironmentMetadataPayload())
    getUserProviderGitMetadata = sinon.stub().returns({})
    incrementCountMetric = sinon.stub()
    logError = sinon.spy()

    CiPlugin = proxyquire('../../src/plugins/ci_plugin', {
      '../log': { error: logError },
      '../ci-visibility/telemetry': {
        ...require('../../src/ci-visibility/telemetry'),
        distributionMetric,
        incrementCountMetric,
      },
      './util/git': {
        getLocalCheckoutIdentity,
        getRecordedCheckoutIdentity,
        getRepositoryRoot,
      },
      './util/user-provided-git': { getUserProviderGitMetadata },
      './util/test': {
        ...require('../../src/plugins/util/test'),
        getCodeOwnersFileEntries,
        getTestEnvironmentMetadata,
      },
    })
  })

  afterEach(() => {
    sinon.restore()
  })

  for (const [exporter, framework] of [
    ['vitest_worker', 'vitest'],
    ['jest_worker', 'jest'],
    ['mocha_worker', 'mocha'],
    ['cucumber_worker', 'cucumber'],
    ['playwright_worker', 'playwright'],
  ]) {
    it(`defers git, repository root, and CODEOWNERS discovery in ${framework} workers`, () => {
      const cwd = sinon.stub(process, 'cwd').returns('/worker-cwd')
      const plugin = createPlugin(exporter)

      assert.strictEqual(plugin.repositoryRoot, '/worker-cwd')
      assert.strictEqual(plugin.codeOwnersEntries, null)
      assert.strictEqual(plugin.shouldSkipGitMetadataExtraction, true)
      sinon.assert.calledWith(getTestEnvironmentMetadata, 'vitest', sinon.match.object, true)
      sinon.assert.notCalled(getRepositoryRoot)
      sinon.assert.notCalled(getCodeOwnersFileEntries)
      sinon.assert.called(cwd)
    })
  }

  it('reuses repository root and CODEOWNERS entries received from the coordinator', () => {
    const codeOwnersEntries = [{ pattern: '*.js', owners: ['@datadog-dd-trace-js'] }]
    const plugin = createPlugin('vitest_worker')

    plugin._setRepositoryRoot('/repo-root', codeOwnersEntries)

    assert.strictEqual(plugin.repositoryRoot, '/repo-root')
    assert.strictEqual(plugin.codeOwnersEntries, codeOwnersEntries)
    sinon.assert.notCalled(getRepositoryRoot)
    sinon.assert.notCalled(getCodeOwnersFileEntries)
  })

  it('discovers repository root and CODEOWNERS in coordinators and returns them in library config', () => {
    const codeOwnersEntries = [{ pattern: '*.js', owners: ['@datadog-dd-trace-js'] }]
    const getLibraryConfiguration = sinon.stub().callsArgWith(1, null, {})
    const onDone = sinon.stub()
    getRepositoryRoot.returns('/repo-root')
    getCodeOwnersFileEntries.returns(codeOwnersEntries)

    const plugin = createPlugin('agent_proxy', true)
    plugin.tracer._exporter.addMetadataTags = sinon.spy()
    plugin.tracer._exporter.getLibraryConfiguration = getLibraryConfiguration

    try {
      assert.strictEqual(plugin.repositoryRoot, '/repo-root')
      assert.strictEqual(plugin.codeOwnersEntries, codeOwnersEntries)
      assert.strictEqual(plugin.shouldSkipGitMetadataExtraction, undefined)
      sinon.assert.calledOnce(getRepositoryRoot)
      sinon.assert.calledOnceWithExactly(getCodeOwnersFileEntries, '/repo-root')

      dc.channel('ci:vitest:library-configuration').publish({
        frameworkVersion: '1.0.0',
        onDone,
      })

      sinon.assert.calledOnce(onDone)
      assert.strictEqual(onDone.firstCall.args[0].repositoryRoot, '/repo-root')
      assert.strictEqual(onDone.firstCall.args[0].codeOwnersEntries, codeOwnersEntries)
    } finally {
      plugin.configure(false)
    }
  })

  it('uses the selected checkout root for CODEOWNERS instead of the CI workspace', () => {
    getTestEnvironmentMetadata.returns({
      ...getTestEnvironmentMetadataPayload(),
      'git.checkout.root': '/workspace/tools',
      'git.checkout.is_custom': 'true',
      [CI_WORKSPACE_PATH]: '/workspace',
    })
    const plugin = createPlugin('agent_proxy')

    assert.strictEqual(plugin.repositoryRoot, '/workspace/tools')
    sinon.assert.calledOnceWithExactly(getCodeOwnersFileEntries, '/workspace/tools')
    assert.strictEqual(plugin.testEnvironmentMetadata[CI_WORKSPACE_PATH], '/workspace')
    sinon.assert.notCalled(getRepositoryRoot)
  })

  it('does not use a CI workspace as a repository root when local discovery fails', () => {
    getTestEnvironmentMetadata.returns({ ...getTestEnvironmentMetadataPayload(), [CI_WORKSPACE_PATH]: '/workspace' })
    const plugin = createPlugin('agent_proxy')

    assert.strictEqual(plugin.repositoryRoot, process.cwd())
    sinon.assert.calledOnceWithExactly(getCodeOwnersFileEntries, process.cwd())
  })

  for (const custom of [false, true]) {
    it(`scopes Test Management PR-head overrides to the CI checkout (custom=${custom})`, () => {
      getTestEnvironmentMetadata.returns({
        ...getTestEnvironmentMetadataPayload(),
        'git.checkout.root': '/workspace/tools',
        'git.checkout.is_custom': custom ? 'true' : undefined,
        [GIT_COMMIT_HEAD_SHA]: 'outer-pr-head',
        [GIT_COMMIT_HEAD_MESSAGE]: 'outer PR message',
      })
      const plugin = createPlugin('jest_worker')

      assert.strictEqual(plugin.testConfiguration.commitHeadSha, custom ? undefined : 'outer-pr-head')
      assert.strictEqual(plugin.testConfiguration.commitHeadMessage, custom ? undefined : 'outer PR message')
      assert.strictEqual(plugin.testEnvironmentMetadata[GIT_COMMIT_HEAD_SHA], 'outer-pr-head')
      assert.strictEqual(plugin.testEnvironmentMetadata[GIT_COMMIT_HEAD_MESSAGE], 'outer PR message')
    })
  }

  for (const [sha, requestSha] of [['a'.repeat(40), 'a'.repeat(40)], ['invalid', undefined]]) {
    it(`uses only a valid commit SHA in backend requests (${sha})`, () => {
      getTestEnvironmentMetadata.returns({ ...getTestEnvironmentMetadataPayload(), [GIT_COMMIT_SHA]: sha })
      const plugin = createPlugin('jest_worker')

      assert.strictEqual(plugin.testConfiguration.sha, requestSha)
      assert.strictEqual(plugin.testEnvironmentMetadata[GIT_COMMIT_SHA], sha)
    })
  }

  it('preserves an explicit PR-head SHA and commit message in custom checkout requests', () => {
    const head = 'b'.repeat(40)
    getUserProviderGitMetadata.returns({ [GIT_COMMIT_HEAD_SHA]: head })
    getTestEnvironmentMetadata.returns({
      ...getTestEnvironmentMetadataPayload(),
      'git.checkout.root': '/workspace/tools',
      'git.checkout.is_custom': 'true',
      [GIT_COMMIT_HEAD_SHA]: head,
      [GIT_COMMIT_HEAD_MESSAGE]: 'outer PR message',
      [GIT_COMMIT_MESSAGE]: 'explicit commit message',
    })
    const plugin = createPlugin('jest_worker')

    assert.strictEqual(plugin.testConfiguration.commitHeadSha, head)
    assert.strictEqual(plugin.testConfiguration.commitHeadMessage, undefined)
    assert.strictEqual(plugin.testConfiguration.commitMessage, 'explicit commit message')
  })

  it('skips full Git metadata extraction for an unchanged worktree and drops stale PR head on HEAD change', () => {
    const initialSha = '1'.repeat(40)
    const nextSha = '2'.repeat(40)
    const prHeadSha = '3'.repeat(40)
    const initialMeta = {
      ...getTestEnvironmentMetadataPayload(),
      'git.checkout.root': '/workspace',
      [CI_WORKSPACE_PATH]: '/workspace',
      [GIT_COMMIT_SHA]: initialSha,
      [GIT_BRANCH]: 'feature',
      [GIT_COMMIT_HEAD_SHA]: prHeadSha,
      [GIT_COMMIT_HEAD_MESSAGE]: 'outer PR message',
    }
    const nextMeta = {
      ...initialMeta,
      [GIT_COMMIT_SHA]: nextSha,
      [GIT_BRANCH]: 'other',
    }
    getTestEnvironmentMetadata.onFirstCall().returns(initialMeta)
    getTestEnvironmentMetadata.onSecondCall().returns(nextMeta)
    getRepositoryRoot.returns('/workspace')
    getRecordedCheckoutIdentity.withArgs(initialMeta).returns({ sha: initialSha, branch: '' })
    getLocalCheckoutIdentity.onFirstCall().returns({ sha: initialSha, branch: '' })
    getLocalCheckoutIdentity.onSecondCall().returns({ sha: nextSha, branch: 'other' })

    const plugin = createPlugin('agent_proxy')
    sinon.assert.calledOnce(getTestEnvironmentMetadata)

    const unchanged = plugin._resolveCheckoutContext('/workspace')
    assert.strictEqual(unchanged.testEnvironmentMetadata, initialMeta)
    assert.strictEqual(unchanged.isAlternateCheckout, undefined)
    sinon.assert.calledOnce(getTestEnvironmentMetadata)

    const refreshed = plugin._resolveCheckoutContext('/workspace')
    sinon.assert.calledTwice(getTestEnvironmentMetadata)
    assert.strictEqual(refreshed.isAlternateCheckout, true)
    assert.strictEqual(refreshed.testConfiguration.sha, nextSha)
    assert.strictEqual(refreshed.testConfiguration.branch, 'other')
    assert.strictEqual(refreshed.testConfiguration.commitHeadSha, undefined)
    assert.strictEqual(refreshed.testConfiguration.commitHeadMessage, undefined)
  })

  it('clears ITR state when library configuration fails', () => {
    const getLibraryConfiguration = sinon.stub().callsArgWith(1, new Error('settings failed'))
    const addMetadataTags = sinon.stub()
    const onDone = sinon.stub()
    const plugin = createPlugin('jest_worker')
    plugin.tracer._exporter = {
      addMetadataTags,
      getLibraryConfiguration,
    }
    plugin.libraryConfig = { isSuitesSkippingEnabled: true }
    plugin.itrCorrelationId = 'correlation-id'
    plugin.skippableSuitesCoverage = { 'suite.js': 'coverage' }
    plugin.configure({
      enabled: true,
      tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'jest_worker' },
    })

    dc.channel('ci:vitest:library-configuration').publish({
      frameworkVersion: '1.0.0',
      onDone,
    })
    plugin.configure(false)

    assert.strictEqual(plugin.libraryConfig, undefined)
    assert.strictEqual(plugin.itrCorrelationId, undefined)
    assert.strictEqual(plugin.skippableSuitesCoverage, undefined)
    sinon.assert.calledOnce(getLibraryConfiguration)
    sinon.assert.calledOnce(onDone)
  })

  for (const [method, channel, message] of [
    ['getLibraryConfiguration', 'library-configuration', 'Library configuration could not be fetched'],
    ['getSkippableSuites', 'test-suite:skippable', 'Skippable suites could not be fetched'],
    ['getKnownTests', 'known-tests', 'Known tests could not be fetched'],
    ['getTestManagementTests', 'test-management-tests', 'Test management tests could not be fetched'],
  ]) {
    it(`retains the original cause when ${method} fails`, () => {
      const error = new Error('Request failed')
      const plugin = createPlugin('vitest_worker', true)
      plugin.tracer._exporter[method] = sinon.stub().callsArgWith(1, error)
      plugin.tracer._exporter.addMetadataTags = sinon.stub()
      const onDone = sinon.spy()

      try {
        dc.channel(`ci:vitest:${channel}`).publish({ onDone })

        sinon.assert.calledOnceWithExactly(logError, message, error)
        sinon.assert.calledOnceWithMatch(onDone, { err: error })
      } finally {
        plugin.configure(false)
      }
    })
  }

  it('does not consider line coverage for Vitest skippable suites', () => {
    const getSkippableSuites = sinon.stub().callsArgWith(1, null, [])
    const onDone = sinon.stub()
    const plugin = createPlugin('vitest_worker', true)
    plugin.tracer._exporter.getSkippableSuites = getSkippableSuites
    plugin.libraryConfig = { isCoverageReportUploadEnabled: true }

    dc.channel('ci:vitest:test-suite:skippable').publish({ onDone })
    plugin.configure(false)

    sinon.assert.calledOnce(getSkippableSuites)
    assert.strictEqual(getSkippableSuites.firstCall.args[0].isCoverageReportUploadEnabled, true)
    assert.strictEqual(getSkippableSuites.firstCall.args[0].isLineCoverageSupported, false)
    sinon.assert.calledOnce(onDone)
  })

  it('replaces frozen policy snapshots when dependent requests fail', () => {
    const plugin = createPlugin('vitest_worker', true)
    plugin.libraryConfig = Object.freeze({
      isEarlyFlakeDetectionEnabled: true,
      isKnownTestsEnabled: true,
      isTestManagementEnabled: true,
    })
    plugin.tracer._exporter.getKnownTests = (configuration, done) => {
      done(new Error('known tests failed'))
    }
    plugin.tracer._exporter.getTestManagementTests = (configuration, done) => {
      done(new Error('test management failed'))
    }

    try {
      dc.channel('ci:vitest:known-tests').publish({ onDone: () => {} })

      assert.strictEqual(plugin.libraryConfig.isEarlyFlakeDetectionEnabled, false)
      assert.strictEqual(plugin.libraryConfig.isKnownTestsEnabled, false)
      assert.strictEqual(plugin.libraryConfig.isTestManagementEnabled, true)
      assert.strictEqual(Object.isFrozen(plugin.libraryConfig), true)

      dc.channel('ci:vitest:test-management-tests').publish({ onDone: () => {} })

      assert.strictEqual(plugin.libraryConfig.isTestManagementEnabled, false)
      assert.strictEqual(Object.isFrozen(plugin.libraryConfig), true)
    } finally {
      plugin.configure(false)
    }
  })

  it('disables advanced features for basic-reporting library configuration requests', () => {
    const libraryConfig = {
      isEarlyFlakeDetectionEnabled: true,
      isFlakyTestRetriesEnabled: true,
      isSuitesSkippingEnabled: true,
      isTestManagementEnabled: true,
    }
    const getLibraryConfiguration = sinon.stub().callsArgWith(1, null, libraryConfig)
    const addMetadataTags = sinon.stub()
    const onDone = sinon.stub()
    const plugin = createPlugin('jest_worker')
    plugin.tracer._exporter = {
      addMetadataTags,
      getLibraryConfiguration,
    }
    plugin.configure({
      enabled: true,
      tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'jest_worker' },
    })

    dc.channel('ci:vitest:library-configuration').publish({
      basicReportingOnly: true,
      frameworkVersion: '1.0.0',
      onDone,
    })
    plugin.configure(false)

    assert.deepStrictEqual(plugin.libraryConfig, {})
    assert.deepStrictEqual(plugin.getLibraryCapabilitiesTags('1.0.0', { basicReportingOnly: true }), {})
    assert.deepStrictEqual(onDone.firstCall.args[0].libraryConfig, {})
    assert.deepStrictEqual(addMetadataTags.firstCall.args[0], { test: {} })
    sinon.assert.calledOnce(getLibraryConfiguration)
    sinon.assert.calledOnce(onDone)
  })

  it('disables only TIA for WebdriverIO library configuration requests', () => {
    const libraryConfig = {
      isCodeCoverageEnabled: true,
      isCoverageReportUploadEnabled: true,
      isEarlyFlakeDetectionEnabled: true,
      isFlakyTestRetriesEnabled: true,
      isImpactedTestsEnabled: true,
      isItrEnabled: true,
      isKnownTestsEnabled: true,
      isSuitesSkippingEnabled: true,
      isTestManagementEnabled: true,
    }
    const getLibraryConfiguration = sinon.stub().callsArgWith(1, null, libraryConfig)
    const addMetadataTags = sinon.stub()
    const onDone = sinon.stub()
    const plugin = createPlugin('mocha')
    plugin.tracer._exporter = {
      addMetadataTags,
      getLibraryConfiguration,
    }
    plugin.configure({
      enabled: true,
      tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'mocha' },
    })

    dc.channel('ci:vitest:library-configuration').publish({
      disableTestImpactAnalysis: true,
      frameworkVersion: '9.0.0',
      onDone,
      testFramework: 'webdriverio',
    })
    plugin.configure(false)

    assert.deepStrictEqual(plugin.libraryConfig, {
      ...libraryConfig,
      isCodeCoverageEnabled: false,
      isItrEnabled: false,
      isSuitesSkippingEnabled: false,
    })
    assert.deepStrictEqual(onDone.firstCall.args[0].libraryConfig, plugin.libraryConfig)
    assert.deepStrictEqual(addMetadataTags.firstCall.args[0], {
      test: {
        [DD_CAPABILITIES_TEST_IMPACT_ANALYSIS]: undefined,
        [DD_CAPABILITIES_EARLY_FLAKE_DETECTION]: '1',
        [DD_CAPABILITIES_AUTO_TEST_RETRIES]: '1',
        [DD_CAPABILITIES_IMPACTED_TESTS]: '1',
        [DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE]: '1',
        [DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE]: '1',
        [DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX]: '5',
        [DD_CAPABILITIES_FAILED_TEST_REPLAY]: '1',
      },
    })
    sinon.assert.calledOnce(getLibraryConfiguration)
    sinon.assert.calledOnce(onDone)
  })

  it('tags telemetry with the effective test framework', () => {
    const exportTelemetry = sinon.stub()
    const plugin = createPlugin('mocha')
    plugin.tracer._exporter.exportTelemetry = exportTelemetry

    plugin.telemetry.ciVisEvent('event_created', 'session')
    plugin.testFramework = 'webdriverio'
    plugin.telemetry.ciVisEvent('event_finished', 'session')

    assert.strictEqual(exportTelemetry.firstCall.args[0].testFramework, 'vitest')
    assert.strictEqual(exportTelemetry.secondCall.args[0].testFramework, 'webdriverio')
  })

  it('caches the telemetry facade and invalidates on framework, exporter, or CI provider changes', () => {
    const firstExport = sinon.stub()
    const secondExport = sinon.stub()
    const plugin = createPlugin('mocha')
    plugin.tracer._exporter.exportTelemetry = firstExport

    const cached = plugin.telemetry
    assert.strictEqual(plugin.telemetry, cached)

    plugin.testFramework = 'webdriverio'
    const afterFrameworkChange = plugin.telemetry
    assert.notStrictEqual(afterFrameworkChange, cached)
    assert.strictEqual(plugin.telemetry, afterFrameworkChange)
    afterFrameworkChange.ciVisEvent('event_created', 'test')
    assert.strictEqual(firstExport.lastCall.args[0].testFramework, 'webdriverio')
    assert.strictEqual(firstExport.lastCall.args[0].isUnsupportedCIProvider, false)

    plugin.ciProviderName = undefined
    const afterCiChange = plugin.telemetry
    assert.notStrictEqual(afterCiChange, afterFrameworkChange)
    afterCiChange.ciVisEvent('event_finished', 'test')
    assert.strictEqual(firstExport.lastCall.args[0].isUnsupportedCIProvider, true)

    plugin.tracer._exporter = { exportTelemetry: secondExport }
    const afterExporterSwap = plugin.telemetry
    assert.notStrictEqual(afterExporterSwap, afterCiChange)
    afterExporterSwap.count('itr_unskippable', { testLevel: 'suite' }, 2)
    sinon.assert.calledOnceWithExactly(secondExport, {
      type: 'count',
      name: 'itr_unskippable',
      tags: { testLevel: 'suite' },
      value: 2,
    })

    delete plugin.tracer._exporter.exportTelemetry
    const mainFacade = plugin.telemetry
    assert.notStrictEqual(mainFacade, afterExporterSwap)
    assert.strictEqual(plugin.telemetry, mainFacade)
    mainFacade.ciVisEvent('event_created', 'test', { hasCodeOwners: true })
    sinon.assert.calledWithExactly(incrementCountMetric, 'event_created', {
      testLevel: 'test',
      testFramework: 'webdriverio',
      isUnsupportedCIProvider: true,
      hasCodeOwners: true,
    })

    plugin.tracer._exporter.exportTelemetry = secondExport
    const restoredWorkerFacade = plugin.telemetry
    assert.notStrictEqual(restoredWorkerFacade, mainFacade)
    restoredWorkerFacade.distribution('code_coverage.files', {}, 3)
    sinon.assert.calledWithExactly(secondExport, {
      type: 'distribution',
      name: 'code_coverage.files',
      tags: {},
      measure: 3,
    })
  })

  it('consumes worker telemetry for every test framework', () => {
    const plugin = createPlugin('vitest_worker', true)

    dc.channel('ci:vitest:worker-report:telemetry').publish([
      {
        type: 'ciVisEvent',
        name: 'code_coverage_started',
        testLevel: 'suite',
        testFramework: 'vitest',
        isUnsupportedCIProvider: false,
        tags: { library: 'v8' },
      },
      {
        type: 'count',
        name: 'itr_unskippable',
        tags: { testLevel: 'suite' },
        value: 2,
      },
      {
        type: 'distribution',
        name: 'code_coverage.files',
        tags: {},
        measure: 3,
      },
    ])
    plugin.configure(false)

    sinon.assert.calledWith(incrementCountMetric, 'code_coverage_started', {
      testLevel: 'suite',
      testFramework: 'vitest',
      isUnsupportedCIProvider: false,
      library: 'v8',
    })
    sinon.assert.calledWith(incrementCountMetric, 'itr_unskippable', { testLevel: 'suite' }, 2)
    sinon.assert.calledWith(distributionMetric, 'code_coverage.files', {}, 3)
  })

  it('forwards worker log objects using coordinator metadata', () => {
    const plugin = createPlugin('agent_proxy', true)
    const exportDiLogs = sinon.spy()
    plugin.tracer._exporter.exportDiLogs = exportDiLogs
    const logMessage = { message: '', debugger: { snapshot: { id: 'snapshot-1' } } }

    dc.channel('ci:vitest:worker-report:logs').publish([logMessage])
    plugin.configure(false)

    sinon.assert.calledOnceWithExactly(exportDiLogs, plugin.testEnvironmentMetadata, logMessage)
  })

  it('replaces stale worker Git fields while preserving PR relationships and other tags', () => {
    const plugin = createPlugin('jest_worker')
    delete plugin.testEnvironmentMetadata[GIT_TAG]
    const span = {
      name: 'vitest.test',
      span_id: '1',
      trace_id: '2',
      parent_id: '3',
      meta: {
        [GIT_COMMIT_SHA]: 'provider-sha',
        [GIT_TAG]: 'provider-tag',
        'git.commit.author.name': 'provider-author',
        [GIT_COMMIT_HEAD_SHA]: 'pr-head',
        'git.pull_request.base_branch': 'main',
        'test.custom': 'retained',
        'git.custom': 'retained',
      },
    }
    plugin._prepareWorkerTrace([span])
    assert.strictEqual(span.meta[GIT_COMMIT_SHA], plugin.testEnvironmentMetadata[GIT_COMMIT_SHA])
    assert.strictEqual(span.meta[GIT_TAG], undefined)
    assert.strictEqual(span.meta['git.commit.author.name'], undefined)
    assert.strictEqual(span.meta['git.pull_request.base_branch'], 'main')
    assert.strictEqual(span.meta['test.custom'], 'retained')
    assert.strictEqual(span.meta['git.custom'], 'retained')
  })

  it('propagates checkout, provider merge, and CI job context to every worker test level', () => {
    const expected = {
      'git.checkout.root': '/workspace/tools',
      'git.checkout.is_custom': 'true',
      'ci.workspace_path': '/workspace',
      'ci.git.merge_commit_sha': 'a'.repeat(40),
      'ci.job.id': '9876543210',
      'ci.job.url': 'https://github.com/org/repo/actions/runs/42/job/9876543210',
    }
    getTestEnvironmentMetadata.returns({ ...getTestEnvironmentMetadataPayload(), ...expected })
    const plugin = createPlugin('jest_worker')
    for (const level of ['test_session', 'test_module', 'test_suite', 'test']) {
      const span = {
        name: `vitest.${level}`,
        span_id: '1',
        trace_id: '2',
        parent_id: '3',
        meta: Object.fromEntries(Object.keys(expected).map(key => [key, 'stale'])),
      }
      plugin._prepareWorkerTrace([span])
      for (const [key, value] of Object.entries(expected)) assert.strictEqual(span.meta[key], value, `${level}: ${key}`)
      delete plugin.testEnvironmentMetadata['git.checkout.is_custom']
      delete plugin.testEnvironmentMetadata['ci.git.merge_commit_sha']
      const next = { ...span, span_id: '1', trace_id: '2', parent_id: '3' }
      plugin._prepareWorkerTrace([next])
      assert.strictEqual(next.meta['git.checkout.is_custom'], undefined)
      assert.strictEqual(next.meta['ci.git.merge_commit_sha'], undefined)
      Object.assign(plugin.testEnvironmentMetadata, expected)
    }
  })

  it('exports worker trace arrays received on the reporting channel', () => {
    const plugin = createPlugin('vitest_worker', true)
    const exportTrace = sinon.spy()
    const span = { type: 'test_suite_end', span_id: '1', trace_id: '2', parent_id: '3', meta: {} }
    const trace = [span]
    plugin.tracer._exporter = { export: exportTrace }

    dc.channel('ci:vitest:worker-report:trace').publish({ traces: [trace] })
    plugin.configure(false)

    sinon.assert.calledOnceWithExactly(exportTrace, trace)
    assert.strictEqual(span.span_id.toBigInt(), 1n)
    assert.strictEqual(span.trace_id.toBigInt(), 2n)
    assert.strictEqual(span.parent_id.toBigInt(), 3n)
  })

  it('propagates session ITR and request error tags in _prepareWorkerTrace for framework spans only', () => {
    const plugin = createPlugin('vitest_worker')
    plugin.testSessionSpan = {
      context: () => ({
        getTags: () => ({
          [TEST_ITR_SKIPPING_ENABLED]: 'true',
          [DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS]: 'true',
          [DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS]: 'true',
          [DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS]: 'false',
        }),
      }),
    }

    const testSpan = { name: 'vitest.test', span_id: '1', trace_id: '2', parent_id: '0', meta: {} }
    const suiteSpan = { name: 'vitest.test_suite', span_id: '3', trace_id: '2', parent_id: '0', meta: {} }
    const moduleSpan = { name: 'vitest.test_module', span_id: '4', trace_id: '2', parent_id: '0', meta: {} }
    const httpSpan = { name: 'http.request', span_id: '5', trace_id: '2', parent_id: '1', meta: { 'http.url': '/ok' } }

    plugin._prepareWorkerTrace([testSpan, suiteSpan, moduleSpan, httpSpan])

    for (const span of [testSpan, suiteSpan]) {
      assert.strictEqual(span.meta[TEST_IS_TEST_FRAMEWORK_WORKER], 'true')
      assert.strictEqual(span.meta[TEST_ITR_SKIPPING_ENABLED], 'true')
      assert.strictEqual(span.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS], 'true')
      assert.strictEqual(span.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS], 'true')
      assert.strictEqual(span.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS], undefined)
      assert.strictEqual(span.meta[GIT_COMMIT_SHA], plugin.testEnvironmentMetadata[GIT_COMMIT_SHA])
    }

    assert.strictEqual(moduleSpan.meta[TEST_IS_TEST_FRAMEWORK_WORKER], 'true')
    assert.strictEqual(moduleSpan.meta[TEST_ITR_SKIPPING_ENABLED], undefined)
    assert.strictEqual(moduleSpan.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS], undefined)
    assert.strictEqual(moduleSpan.meta[GIT_COMMIT_SHA], plugin.testEnvironmentMetadata[GIT_COMMIT_SHA])

    assert.deepStrictEqual(httpSpan.meta, { 'http.url': '/ok' })
    assert.strictEqual(httpSpan.span_id.toBigInt(), 5n)
  })

  it('adds suite and request error tags to worker traces in place in _addSuiteTagsToWorkerTrace', () => {
    const plugin = createPlugin('mocha_worker')
    plugin.testFramework = 'webdriverio'
    plugin.frameworkVersion = '9.0.0'
    plugin.testFrameworkAdapter = 'mocha'
    plugin.testSessionSpan = {
      context: () => ({
        getTag: key => (key === TEST_TYPE ? 'browser' : undefined),
        getTags: () => ({
          [DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS]: 'true',
        }),
      }),
    }
    const suiteSpan = {
      context: () => ({
        toSpanId: () => 'suite-1',
        toTraceId: () => 'session-1',
        _parentId: { toString: () => 'module-1' },
      }),
    }
    plugin._testSuiteSpansByTestSuite.set('tests/login.spec.js', suiteSpan)

    const meta = { [TEST_SUITE]: 'tests/login.spec.js', 'test.name': 'logs in' }
    const trace = [{ name: 'mocha.test', meta }]
    plugin._workerTraceExecutionIds.set(trace, undefined)

    const missing = plugin._addSuiteTagsToWorkerTrace(trace)

    assert.strictEqual(missing, undefined)
    assert.strictEqual(trace[0].meta, meta)
    assert.strictEqual(meta[TEST_FRAMEWORK], 'webdriverio')
    assert.strictEqual(meta[TEST_MODULE], 'webdriverio')
    assert.strictEqual(meta[TEST_TYPE], 'browser')
    assert.strictEqual(meta[TEST_FRAMEWORK_VERSION], '9.0.0')
    assert.strictEqual(meta[TEST_FRAMEWORK_ADAPTER], 'mocha')
    assert.strictEqual(meta[TEST_SUITE_ID], 'suite-1')
    assert.strictEqual(meta[TEST_SESSION_ID], 'session-1')
    assert.strictEqual(meta[TEST_MODULE_ID], 'module-1')
    assert.strictEqual(meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS], 'true')
    assert.strictEqual(plugin._workerTraceExecutionIds.has(trace), false)
  })

  it('assembles test span tags, timing, origin, and telemetry in startTestSpan', () => {
    const childContext = { _trace: { startTime: 0, ticks: 0 } }
    const createdSpanContext = { _trace: { origin: undefined } }
    const createdSpan = { context: () => createdSpanContext }
    const exportTelemetry = sinon.stub()
    const startSpan = sinon.stub().returns(createdSpan)
    const extract = sinon.stub().returns(childContext)

    class TestPlugin extends CiPlugin {
      static id = 'vitest'
    }

    const plugin = new TestPlugin({ _exporter: { exportTelemetry }, extract, startSpan })
    plugin.configure({ enabled: false, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'vitest_worker' } })
    plugin.frameworkVersion = '3.1.0'
    plugin.testFrameworkAdapter = 'custom-adapter'
    plugin.codeOwnersEntries = [{ pattern: 'tests/**', owners: ['@team-qa'] }]
    plugin.testSessionSpan = {
      context: () => ({
        getTags: () => ({
          [TEST_ITR_SKIPPING_ENABLED]: 'true',
          [DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS]: 'true',
        }),
      }),
    }

    const suiteSpan = {
      context: () => ({
        _trace: { startTime: 1234, ticks: 5678 },
        _parentId: { toString: () => 'module-9' },
        toSpanId: () => 'suite-7',
        toTraceId: () => 'session-5',
        getTag: key => (key === TEST_COMMAND ? 'vitest run' : undefined),
      }),
    }

    const result = plugin.startTestSpan(
      'runs fast',
      'tests/perf.spec.js',
      suiteSpan,
      {
        [TEST_SOURCE_FILE]: 'tests/perf.spec.js',
        [GIT_BRANCH]: 'override-branch',
        [TEST_FRAMEWORK_ADAPTER]: 'extra-adapter',
      },
      'exec-42',
      9999
    )

    assert.strictEqual(result, createdSpan)
    assert.strictEqual(createdSpanContext._trace.origin, CI_APP_ORIGIN)
    assert.strictEqual(childContext._trace.startTime, 1234)
    assert.strictEqual(childContext._trace.ticks, 5678)

    sinon.assert.calledOnce(startSpan)
    const [spanName, options] = startSpan.firstCall.args
    assert.strictEqual(spanName, 'vitest.test')
    assert.strictEqual(options.childOf, childContext)
    assert.strictEqual(options.startTime, 9999)
    assert.strictEqual(options.integrationName, 'vitest')
    assert.strictEqual(options.tags[GIT_COMMIT_SHA], plugin.testEnvironmentMetadata[GIT_COMMIT_SHA])
    assert.strictEqual(options.tags[GIT_BRANCH], 'override-branch')
    assert.strictEqual(options.tags[TEST_NAME], 'runs fast')
    assert.strictEqual(options.tags[TEST_SUITE], 'tests/perf.spec.js')
    assert.strictEqual(options.tags[TEST_FRAMEWORK], 'vitest')
    assert.strictEqual(options.tags[TEST_FRAMEWORK_VERSION], '3.1.0')
    assert.strictEqual(options.tags[TEST_FRAMEWORK_ADAPTER], 'custom-adapter')
    assert.strictEqual(options.tags[TEST_CODE_OWNERS], '["@team-qa"]')
    assert.strictEqual(options.tags[TEST_SUITE_ID], 'suite-7')
    assert.strictEqual(options.tags[TEST_SESSION_ID], 'session-5')
    assert.strictEqual(options.tags[TEST_MODULE_ID], 'module-9')
    assert.strictEqual(options.tags[TEST_MODULE], 'vitest')
    assert.strictEqual(options.tags[TEST_COMMAND], 'vitest run')
    assert.strictEqual(options.tags[TEST_ITR_SKIPPING_ENABLED], 'true')
    assert.strictEqual(options.tags[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS], 'true')

    sinon.assert.calledOnceWithExactly(exportTelemetry, {
      type: 'ciVisEvent',
      name: 'event_created',
      testLevel: 'test',
      testFramework: 'vitest',
      isUnsupportedCIProvider: false,
      tags: { hasCodeOwners: true },
    })

    plugin.testSessionSpan = undefined
    plugin.codeOwnersEntries = []
    plugin.startTestSpan('standalone test', 'tests/standalone.spec.js')
    const [, standaloneOptions] = startSpan.secondCall.args
    assert.strictEqual(standaloneOptions.tags[TEST_SUITE_ID], undefined)
    assert.strictEqual(standaloneOptions.tags[TEST_ITR_SKIPPING_ENABLED], undefined)
    assert.strictEqual(standaloneOptions.tags[TEST_CODE_OWNERS], undefined)
    sinon.assert.calledWithExactly(exportTelemetry.secondCall, {
      type: 'ciVisEvent',
      name: 'event_created',
      testLevel: 'test',
      testFramework: 'vitest',
      isUnsupportedCIProvider: false,
      tags: { hasCodeOwners: false },
    })

    plugin.startTestSpan('silent test', 'tests/silent.spec.js', undefined, undefined, undefined, undefined, {
      skipCreatedTelemetry: true,
    })
    sinon.assert.calledTwice(exportTelemetry)
  })

  it('uploads regular coverage reports from canonical paths', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
    const coverageDir = path.join(rootDir, 'coverage')
    const nestedReportPath = path.join(coverageDir, 'lcov.info')
    const rootReportPath = path.join(rootDir, 'lcov.info')

    fs.mkdirSync(coverageDir)
    fs.writeFileSync(nestedReportPath, 'nested coverage')
    fs.writeFileSync(rootReportPath, 'root coverage')

    try {
      const plugin = createPlugin('jest_worker')
      const uploadCoverageReport = sinon.stub().yields()
      plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport
      const nestedReportStats = fs.lstatSync(nestedReportPath, { bigint: true })
      const rootReportStats = fs.lstatSync(rootReportPath, { bigint: true })

      plugin.uploadCoverageReports({ rootDir: path.relative(process.cwd(), rootDir) })

      sinon.assert.calledTwice(uploadCoverageReport)
      assert.deepStrictEqual(uploadCoverageReport.firstCall.args[0], {
        filePath: fs.realpathSync(nestedReportPath),
        fileDevice: nestedReportStats.dev,
        fileInode: nestedReportStats.ino,
        format: 'lcov',
        testEnvironmentMetadata: plugin.testEnvironmentMetadata,
      })
      assert.deepStrictEqual(uploadCoverageReport.secondCall.args[0], {
        filePath: fs.realpathSync(rootReportPath),
        fileDevice: rootReportStats.dev,
        fileInode: rootReportStats.ino,
        format: 'lcov',
        testEnvironmentMetadata: plugin.testEnvironmentMetadata,
      })
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true })
    }
  })

  it('uploads coverage reports through a symlinked root ancestor from canonical paths', () => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
    const workspaceDir = path.join(fixtureDir, 'workspace')
    const rootDir = path.join(workspaceDir, 'root')
    const linkedWorkspaceDir = path.join(fixtureDir, 'linked-workspace')
    const linkedRootDir = path.join(linkedWorkspaceDir, 'root')
    const reportPath = path.join(rootDir, 'lcov.info')
    const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

    fs.mkdirSync(rootDir, { recursive: true })
    fs.writeFileSync(reportPath, 'regular coverage')
    fs.symlinkSync(workspaceDir, linkedWorkspaceDir, directoryLinkType)

    try {
      const plugin = createPlugin('jest_worker')
      const uploadCoverageReport = sinon.stub().yields()
      plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport
      const reportStats = fs.lstatSync(reportPath, { bigint: true })

      plugin.uploadCoverageReports({ rootDir: linkedRootDir })

      sinon.assert.calledOnce(uploadCoverageReport)
      assert.deepStrictEqual(uploadCoverageReport.firstCall.args[0], {
        filePath: fs.realpathSync(reportPath),
        fileDevice: reportStats.dev,
        fileInode: reportStats.ino,
        format: 'lcov',
        testEnvironmentMetadata: plugin.testEnvironmentMetadata,
      })
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    }
  })

  it('ignores invalid coverage report roots', () => {
    const invalidRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
    fs.rmSync(invalidRoot, { recursive: true })

    const plugin = createPlugin('jest_worker')
    const uploadCoverageReport = sinon.stub().yields()
    plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport

    try {
      plugin.uploadCoverageReports({ rootDir: invalidRoot })
      fs.writeFileSync(invalidRoot, 'not a directory')
      plugin.uploadCoverageReports({ rootDir: invalidRoot })
      plugin.uploadCoverageReports({ rootDir: Symbol('invalid-root') })

      sinon.assert.notCalled(uploadCoverageReport)
    } finally {
      fs.rmSync(invalidRoot, { force: true })
    }
  })

  it('ignores roots that change while their canonical path is resolved', () => {
    const lstatSync = sinon.stub()
    lstatSync.onCall(0).returns({
      dev: 1,
      ino: 1,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    })
    lstatSync.onCall(1).returns({ dev: 1, ino: 2 })
    lstatSync.onCall(2).returns({ isSymbolicLink: () => false })
    lstatSync.onCall(3).returns({
      dev: 1,
      ino: 3,
      isFile: () => true,
      isSymbolicLink: () => false,
    })
    const { discoverCoverageReports } = proxyquire(
      '../../src/ci-visibility/coverage-report-discovery',
      {
        'node:fs': {
          lstatSync,
          realpathSync: sinon.stub().returns('/resolved-root'),
        },
      }
    )

    assert.deepStrictEqual(discoverCoverageReports('/root'), [])
  })

  it('ignores coverage report paths with non-directory components', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
    fs.writeFileSync(path.join(rootDir, 'coverage'), 'not a directory')

    try {
      const plugin = createPlugin('jest_worker')
      const uploadCoverageReport = sinon.stub().yields()
      plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport

      plugin.uploadCoverageReports({ rootDir })

      sinon.assert.notCalled(uploadCoverageReport)
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true })
    }
  })

  it('excludes coverage reports reached through linked directories', () => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
    const rootDir = path.join(fixtureDir, 'root')
    const outsideDir = path.join(fixtureDir, 'outside')
    const linkedRootDir = path.join(fixtureDir, 'linked-root')
    const outsideReportPath = path.join(outsideDir, 'lcov.info')
    const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

    fs.mkdirSync(rootDir)
    fs.mkdirSync(outsideDir)
    fs.writeFileSync(outsideReportPath, 'outside coverage')
    fs.symlinkSync(outsideDir, path.join(rootDir, 'coverage'), directoryLinkType)
    fs.symlinkSync(outsideDir, linkedRootDir, directoryLinkType)

    try {
      const plugin = createPlugin('jest_worker')
      const uploadCoverageReport = sinon.stub().yields()
      plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport

      plugin.uploadCoverageReports({ rootDir })
      plugin.uploadCoverageReports({ rootDir: linkedRootDir })

      sinon.assert.notCalled(uploadCoverageReport)
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    }
  })

  for (const directoryName of ['root', 'nested']) {
    it(`excludes coverage reports when the ${directoryName} directory becomes a symlink during discovery`, () => {
      const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
      const rootDir = path.join(fixtureDir, 'root')
      const coverageDir = path.join(rootDir, 'coverage')
      const outsideDir = path.join(fixtureDir, 'root-outside')
      const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

      fs.mkdirSync(coverageDir, { recursive: true })
      fs.mkdirSync(path.join(outsideDir, 'coverage'), { recursive: true })
      fs.writeFileSync(path.join(coverageDir, 'lcov.info'), 'regular coverage')
      fs.writeFileSync(path.join(outsideDir, 'lcov.info'), 'outside coverage')
      fs.writeFileSync(path.join(outsideDir, 'coverage', 'lcov.info'), 'outside coverage')

      const canonicalRootDir = fs.realpathSync(rootDir)
      const swapPath = directoryName === 'root' ? canonicalRootDir : path.join(canonicalRootDir, 'coverage')
      const swapOnCall = directoryName === 'root' && canonicalRootDir === path.resolve(rootDir) ? 2 : 1
      const displacedPath = `${swapPath}-displaced`
      const originalLstatSync = fs.lstatSync
      let matchingCalls = 0
      let swapped = false
      const lstatSync = sinon.stub(fs, 'lstatSync').callsFake(
        /**
         * @param {import('node:fs').PathLike} checkedPath
         * @param {import('node:fs').StatSyncOptions} [options]
         */
        (checkedPath, options) => {
          const stats = originalLstatSync(checkedPath, options)
          if (checkedPath === swapPath && ++matchingCalls === swapOnCall) {
            fs.renameSync(swapPath, displacedPath)
            fs.symlinkSync(outsideDir, swapPath, directoryLinkType)
            swapped = true
          }
          return stats
        }
      )

      try {
        const plugin = createPlugin('jest_worker')
        const uploadCoverageReport = sinon.stub().yields()
        plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport

        plugin.uploadCoverageReports({ rootDir })

        assert.strictEqual(swapped, true)
        sinon.assert.notCalled(uploadCoverageReport)
      } finally {
        lstatSync.restore()
        fs.rmSync(fixtureDir, { recursive: true, force: true })
      }
    })
  }

  it('excludes symlinked coverage report files', function () {
    if (process.platform === 'win32') {
      // Windows does not expose the symbolic-link behavior exercised here.
      this.skip()
    }

    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
    const rootDir = path.join(fixtureDir, 'root')
    const outsideReportPath = path.join(fixtureDir, 'outside.info')

    fs.mkdirSync(rootDir)
    fs.writeFileSync(outsideReportPath, 'outside coverage')
    fs.symlinkSync(outsideReportPath, path.join(rootDir, 'lcov.info'))

    try {
      const plugin = createPlugin('jest_worker')
      const uploadCoverageReport = sinon.stub().yields()
      plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport

      plugin.uploadCoverageReports({ rootDir })

      sinon.assert.notCalled(uploadCoverageReport)
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    }
  })

  it('excludes hard-linked coverage report files', () => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-coverage-reports-'))
    const rootDir = path.join(fixtureDir, 'root')
    const outsideReportPath = path.join(fixtureDir, 'outside.info')

    fs.mkdirSync(rootDir)
    fs.writeFileSync(outsideReportPath, 'outside coverage')
    fs.linkSync(outsideReportPath, path.join(rootDir, 'lcov.info'))

    try {
      const plugin = createPlugin('jest_worker')
      const uploadCoverageReport = sinon.stub().yields()
      plugin.tracer._exporter.uploadCoverageReport = uploadCoverageReport

      plugin.uploadCoverageReports({ rootDir })

      sinon.assert.notCalled(uploadCoverageReport)
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    }
  })

  it('starts the DI breakpoint-hit timeout when waiting, not when preparing', async () => {
    const plugin = createPlugin('jest_worker')
    const waitForDiOperation = sinon.stub(plugin, 'waitForDiOperation').resolves()
    plugin.di = {
      waitForInFlightBreakpointHits: sinon.stub().resolves(),
    }

    plugin.prepareDiBreakpointHitWait()

    sinon.assert.notCalled(waitForDiOperation)

    const preparedPromise = plugin.diBreakpointHitPromise
    await plugin.waitForDiBreakpointHits()

    sinon.assert.calledOnceWithExactly(waitForDiOperation, preparedPromise)

    plugin.cancelDiBreakpointHitWait()
    await preparedPromise

    assert.strictEqual(plugin.diBreakpointHitPromise, undefined)
    assert.deepStrictEqual(plugin.diBreakpointHitResolvers, [])
  })

  it('cancels a prepared DI breakpoint-hit wait after waiting for it', async () => {
    const plugin = createPlugin('jest_worker')
    const waitForDiOperation = sinon.stub(plugin, 'waitForDiOperation').resolves()
    plugin.di = {}

    const preparedPromise = plugin.prepareDiBreakpointHitWait()

    await plugin.waitForPreparedDiBreakpointHit()
    await preparedPromise

    sinon.assert.calledOnceWithExactly(waitForDiOperation, preparedPromise)
    assert.strictEqual(plugin.diBreakpointHitPromise, undefined)
    assert.deepStrictEqual(plugin.diBreakpointHitResolvers, [])
  })

  it('adds a DI probe using the full path when the repository root repeats', () => {
    const plugin = createPlugin('jest_worker')
    const addLineProbe = sinon.stub().returns(['probe-1', Promise.resolve()])
    const file = '/app/packages/app/index.js'
    const line = 23
    const error = { stack: `Error: test failed\n    at test (${file}:${line}:5)` }
    plugin.di = { addLineProbe }
    plugin._setRepositoryRoot('/app', [])

    plugin.addDiProbe(error)

    assert.deepStrictEqual(addLineProbe.firstCall.args[0], { file, line })
  })

  it('adds a new DI probe after removing one from the same location', async () => {
    const plugin = createPlugin('jest_worker')
    const setProbePromise = Promise.resolve()
    const addLineProbe = sinon.stub()
      .onFirstCall().returns(['probe-1', setProbePromise])
      .onSecondCall().returns(['probe-2', setProbePromise])
    const removeProbe = sinon.stub().resolves()
    const file = `${plugin.repositoryRoot}/test.js`
    const line = 23
    const error = { stack: `Error: test failed\n    at test (${file}:${line}:5)` }
    plugin.di = { addLineProbe, removeProbe }

    const firstProbe = plugin.addDiProbe(error)
    await plugin.removeDiProbe({ file, line })
    const secondProbe = plugin.addDiProbe(error)

    assert.strictEqual(firstProbe.probeId, 'probe-1')
    assert.strictEqual(secondProbe.probeId, 'probe-2')
    sinon.assert.calledTwice(addLineProbe)
    sinon.assert.calledOnceWithExactly(removeProbe, 'probe-1')
  })

  it('removes all DI probes with Windows-style file paths', async () => {
    const plugin = createPlugin('jest_worker')
    const setProbePromise = Promise.resolve()
    const addLineProbe = sinon.stub()
      .onCall(0).returns(['probe-1', setProbePromise])
      .onCall(1).returns(['probe-2', setProbePromise])
      .onCall(2).returns(['probe-3', setProbePromise])
      .onCall(3).returns(['probe-4', setProbePromise])
    const removeProbe = sinon.stub().resolves()
    const firstFile = 'C:\\repo\\first.spec.js'
    const secondFile = 'C:\\repo\\second.spec.js'
    const firstError = { stack: `Error: first failure\n    at first (${firstFile}:23:5)` }
    const secondError = { stack: `Error: second failure\n    at second (${secondFile}:42:5)` }
    plugin.di = { addLineProbe, removeProbe }
    plugin._setRepositoryRoot('C:\\repo', [])

    plugin.addDiProbe(firstError)
    plugin.addDiProbe(secondError)
    await plugin.removeAllDiProbes()

    assert.deepStrictEqual(removeProbe.args, [['probe-1'], ['probe-2']])

    plugin.addDiProbe(firstError)
    plugin.addDiProbe(secondError)

    sinon.assert.callCount(addLineProbe, 4)
  })

  it('exports DI breakpoint hits with the debugger log envelope', () => {
    const plugin = createPlugin('vitest_worker')
    const exportDiLogs = sinon.spy()
    const snapshot = {
      id: 'snapshot-id',
      probe: {
        location: {
          file: 'test.js',
          lines: ['23'],
        },
      },
      stack: [{ function: 'test function' }],
    }

    plugin.tracer._exporter.exportDiLogs = exportDiLogs
    plugin.activeTestSpan = {
      context: () => ({
        _isFinished: false,
        getTag: sinon.stub().returns(undefined),
        toTraceId: () => 'trace-id',
        toSpanId: () => 'span-id',
      }),
      setTag: sinon.spy(),
    }
    plugin.testErrorStackIndex = 0

    plugin.onDiBreakpointHit({ snapshot })

    sinon.assert.calledOnce(exportDiLogs)
    assert.strictEqual(exportDiLogs.firstCall.args[0], plugin.testEnvironmentMetadata)
    const logMessage = exportDiLogs.firstCall.args[1]
    assert.strictEqual(logMessage.message, '')
    assert.deepStrictEqual(logMessage.debugger, { snapshot })
    assert.deepStrictEqual(logMessage.dd, {
      trace_id: 'trace-id',
      span_id: 'span-id',
    })
    assert.strictEqual(logMessage.logger.name, 'test.js')
    assert.strictEqual(logMessage.logger.method, 'test function')
    assert.strictEqual(typeof logMessage.logger.version, 'string')
    assert.match(logMessage.logger.thread_id, /^pid:\d+/)
    assert.match(logMessage.logger.thread_name, /^(MainThread|WorkerThread:\d+)$/)
  })

  it('exports mismatched DI breakpoint hits when stack filtering is disabled', () => {
    const plugin = createPlugin('mocha')
    const { exportDiLogs, testSpan } = configureDiBreakpointHitTest(plugin)

    plugin.onDiBreakpointHit({
      snapshot: createDiSnapshot({
        file: '/repo/other.spec.js',
        line: 23,
        callerFile: '/repo/helper.js',
        callerLine: 45,
      }),
    })

    sinon.assert.calledOnce(exportDiLogs)
    sinon.assert.calledWith(testSpan.setTag, DI_ERROR_DEBUG_INFO_CAPTURED, 'true')
  })

  it('keeps the DI breakpoint wait and target pending until a matching snapshot arrives', async () => {
    const plugin = createPlugin('vitest_worker')
    const { exportDiLogs, testSpan } = configureDiBreakpointHitTest(plugin)
    plugin.filterDiBreakpointHitByStack = true
    plugin.di = {}
    plugin.queueDiBreakpointHitSpan(testSpan)
    const resolved = sinon.spy()
    const wait = plugin.prepareDiBreakpointHitWait().then(resolved)

    plugin.onDiBreakpointHit({
      snapshot: createDiSnapshot({
        file: '/repo/failing.spec.js',
        line: 23,
        callerFile: '/repo/other.js',
        callerLine: 45,
      }),
    })

    sinon.assert.notCalled(exportDiLogs)
    sinon.assert.notCalled(testSpan.setTag)
    sinon.assert.notCalled(resolved)
    assert.strictEqual(plugin.diBreakpointHitResolvers.length, 1)
    assert.deepStrictEqual(plugin.diBreakpointHitSpans, [testSpan])

    plugin.onDiBreakpointHit({
      snapshot: createDiSnapshot({
        file: '/repo/failing.spec.js',
        line: 23,
        callerFile: '/repo/helper.js',
        callerLine: 45,
      }),
    })

    await wait
    sinon.assert.calledOnce(resolved)
    sinon.assert.calledOnce(exportDiLogs)
    sinon.assert.calledWith(testSpan.setTag, DI_ERROR_DEBUG_INFO_CAPTURED, 'true')
  })

  it('attaches DI breakpoint hits to the next live retry span', () => {
    const plugin = createPlugin('vitest_worker')
    const { exportDiLogs, testSpan } = configureDiBreakpointHitTest(plugin)
    const finishedSpan = createDiTestSpan(true)
    plugin.queueDiBreakpointHitSpan(finishedSpan)
    plugin.queueDiBreakpointHitSpan(testSpan)
    plugin.activeTestSpan = undefined

    plugin.onDiBreakpointHit({
      snapshot: createDiSnapshot({
        file: '/repo/failing.spec.js',
        line: 23,
        callerFile: '/repo/helper.js',
        callerLine: 45,
      }),
    })

    sinon.assert.notCalled(finishedSpan.setTag)
    sinon.assert.calledOnce(exportDiLogs)
    sinon.assert.calledWith(testSpan.setTag, DI_ERROR_DEBUG_INFO_CAPTURED, 'true')
  })

  it('links the latest matching DI snapshot when the same call site hits the probe twice', () => {
    const plugin = createPlugin('vitest_worker')
    const { exportDiLogs, testSpan } = configureDiBreakpointHitTest(plugin)
    plugin.filterDiBreakpointHitByStack = true
    plugin.queueDiBreakpointHitSpan(testSpan)
    const snapshot = createDiSnapshot({
      file: '/repo/failing.spec.js',
      line: 23,
      callerFile: '/repo/helper.js',
      callerLine: 45,
    })
    const snapshotTag = `${DI_DEBUG_ERROR_PREFIX}.0.${DI_DEBUG_ERROR_SNAPSHOT_ID_SUFFIX}`

    plugin.onDiBreakpointHit({ snapshot: { ...snapshot, id: 'successful-call' } })
    plugin.onDiBreakpointHit({ snapshot: { ...snapshot, id: 'failing-call' } })

    sinon.assert.calledTwice(exportDiLogs)
    assert.deepStrictEqual(testSpan.setTag.withArgs(snapshotTag).lastCall.args, [snapshotTag, 'failing-call'])
  })

  function createPlugin (exporter, enabled = false) {
    class TestPlugin extends CiPlugin {
      static id = 'vitest'
    }

    const plugin = new TestPlugin({ _exporter: {} })
    plugin.configure({
      enabled,
      tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: exporter },
    })
    return plugin
  }

  function configureDiBreakpointHitTest (plugin) {
    const exportDiLogs = sinon.spy()
    const testSpan = createDiTestSpan()

    plugin.tracer._exporter.exportDiLogs = exportDiLogs
    plugin.activeTestSpan = testSpan
    plugin.testErrorStackIndex = 0
    plugin.testErrorStackFrames = [
      { file: '/repo/failing.spec.js', line: 23 },
      { file: '/repo/helper.js', line: 45 },
    ]
    plugin._setRepositoryRoot('/repo', [])

    return { exportDiLogs, testSpan }
  }

  function createDiTestSpan (finished = false) {
    const tags = new Map()
    return {
      context: () => ({
        _isFinished: finished,
        getTag: key => tags.get(key),
        toTraceId: () => 'trace-id',
        toSpanId: () => 'span-id',
      }),
      setTag: sinon.spy((key, value) => tags.set(key, value)),
    }
  }

  function createDiSnapshot ({
    file,
    line,
    callerFile,
    callerLine,
  }) {
    return {
      id: 'snapshot-id',
      probe: {
        location: {
          file,
          lines: [String(line)],
        },
      },
      stack: [
        { function: 'test function', fileName: file, lineNumber: line },
        { function: 'caller', fileName: callerFile, lineNumber: callerLine },
      ],
    }
  }
})

function getTestEnvironmentMetadataPayload () {
  return {
    [GIT_REPOSITORY_URL]: 'git@github.com:DataDog/dd-trace-js.git',
    [GIT_COMMIT_SHA]: 'abc123',
    [OS_VERSION]: 'test-os-version',
    [OS_PLATFORM]: 'test-os-platform',
    [OS_ARCHITECTURE]: 'test-os-architecture',
    [RUNTIME_NAME]: 'node',
    [RUNTIME_VERSION]: process.version,
    [GIT_BRANCH]: 'test-branch',
    [CI_PROVIDER_NAME]: 'github',
    [CI_WORKSPACE_PATH]: undefined,
    [GIT_COMMIT_MESSAGE]: 'test commit',
    [GIT_TAG]: undefined,
    [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: undefined,
    [GIT_COMMIT_HEAD_SHA]: undefined,
    [GIT_COMMIT_HEAD_MESSAGE]: undefined,
  }
}
