'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const { describe, it, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const { channel } = require('../../../datadog-instrumentations/src/helpers/instrument')
const {
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
  TEST_CODE_OWNERS,
  TEST_MODULE_ID,
  TEST_NAME,
  TEST_SESSION_ID,
  TEST_SOURCE_FILE,
  TEST_STATUS,
  TEST_SUITE,
  TEST_SUITE_ID,
} = require('../../src/plugins/util/test')

require('../setup/core')

describe('Test Optimization framework plugin safety guards', () => {
  afterEach(() => {
    sinon.restore()
  })

  describe('JestPlugin', () => {
    let originalJestWorkerId

    afterEach(() => {
      if (originalJestWorkerId === undefined) delete process.env.JEST_WORKER_ID
      else process.env.JEST_WORKER_ID = originalJestWorkerId
    })

    it('ignores non-array IPC messages in Jest workers and missing testSuiteSpan on code coverage', () => {
      originalJestWorkerId = process.env.JEST_WORKER_ID
      process.env.JEST_WORKER_ID = '1'
      const initialListeners = process.listenerCount('message')

      const JestPlugin = proxyquire('../../../datadog-plugin-jest/src', {})
      const exportCoverage = sinon.spy()
      const flush = sinon.spy()
      const plugin = new JestPlugin({
        _exporter: { exportCoverage, flush },
        _config: { testOptimization: {} },
      })
      plugin.configure({ enabled: true, tracing: {} }, false)

      try {
        process.emit('message', null)
        process.emit('message', undefined)
        process.emit('message', 'not-an-array')
        process.emit('message', { type: 'custom' })
        sinon.assert.notCalled(flush)

        channel('ci:jest:test-suite:code-coverage').publish({
          coverageFiles: ['file.js'],
          testSuite: 'suite.spec.js',
          mockedFiles: [],
        })
        sinon.assert.notCalled(exportCoverage)
      } finally {
        // Trigger worker end message so the message listener cleans itself up.
        process.emit('message', [2])
        plugin.configure({ enabled: false, tracing: {} }, false)
        assert.strictEqual(process.listenerCount('message'), initialListeners)
      }
    })
  })

  describe('MochaPlugin', () => {
    it('handles null-prototype errors in ci:mocha:test:error and missing testSuiteSpan on code coverage', () => {
      const MochaPlugin = proxyquire('../../../datadog-plugin-mocha/src', {})
      const exportCoverage = sinon.spy()
      const plugin = new MochaPlugin({
        _exporter: { exportCoverage },
        _config: { testOptimization: {} },
      })
      plugin.configure({ enabled: true, tracing: {} }, false)
      plugin.libraryConfig = { isCodeCoverageEnabled: true }
      plugin.sourceRoot = '/repo'
      plugin.repositoryRoot = '/repo'

      try {
        const span = { setTag: sinon.spy() }
        const nullProtoError = Object.assign(Object.create(null), { message: 'boom' })
        const ctx = {
          err: nullProtoError,
          currentStore: { span },
        }

        channel('ci:mocha:test:error').runStores(ctx, () => {})
        sinon.assert.calledWithExactly(span.setTag, TEST_STATUS, 'fail')
        sinon.assert.calledWithExactly(span.setTag, 'error', nullProtoError)

        channel('ci:mocha:test-suite:code-coverage').publish({
          coverageFiles: ['/repo/a.js'],
          suiteFile: '/repo/missing.spec.js',
        })
        sinon.assert.notCalled(exportCoverage)
      } finally {
        plugin.configure({ enabled: false, tracing: {} }, false)
      }
    })
  })

  describe('CucumberPlugin', () => {
    it('handles missing testSuiteSpan and missing currentStore without throwing', () => {
      const CucumberPlugin = proxyquire('../../../datadog-plugin-cucumber/src', {})
      const exportCoverage = sinon.spy()
      const plugin = new CucumberPlugin({
        _exporter: { exportCoverage },
        _config: { testOptimization: {} },
      })
      plugin.configure({ enabled: true, tracing: {} }, false)
      plugin.libraryConfig = { isCodeCoverageEnabled: true }
      plugin.repositoryRoot = '/repo'

      try {
        channel('ci:cucumber:test-suite:finish').publish({
          status: 'pass',
          testSuitePath: 'missing.feature',
        })
        channel('ci:cucumber:test-suite:code-coverage').publish({
          coverageFiles: ['/repo/a.js'],
          suiteFile: '/repo/missing.feature',
          testSuitePath: 'missing.feature',
        })
        channel('ci:cucumber:error').runStores({ err: new Error('hook boom') }, () => {})
        sinon.assert.notCalled(exportCoverage)
      } finally {
        plugin.configure({ enabled: false, tracing: {} }, false)
      }
    })
  })

  describe('NycPlugin', () => {
    it('invokes onDone if coverage report handling throws synchronously', () => {
      const NycPlugin = proxyquire('../../../datadog-plugin-nyc/src', {})
      const plugin = new NycPlugin({
        _exporter: {},
        _config: { testOptimization: {} },
      })
      plugin.configure({ enabled: true, tracing: {} }, false)
      sinon.stub(plugin, 'readLibraryConfiguration').returns({ isCoverageReportUploadEnabled: true })
      sinon.stub(plugin, 'uploadCoverageReports').throws(new Error('upload exploded'))

      const onDone = sinon.spy()
      try {
        channel('ci:nyc:report').publish({ rootDir: '/repo', onDone })
        sinon.assert.calledOnce(onDone)
      } finally {
        plugin.configure({ enabled: false, tracing: {} }, false)
      }
    })
  })

  describe('CypressPlugin', () => {
    it('closes the run and flushes appClosing telemetry only after pending video uploads complete', async () => {
      const appClosing = sinon.spy()
      const CypressPlugin = proxyquire('../../../datadog-plugin-cypress/src/cypress-plugin', {
        '../../dd-trace/src/telemetry': { appClosing },
      })

      let completeVideoUpload
      const flushCalls = []
      const exporter = {
        canUploadTestVideos: () => true,
        uploadTestSuiteVideo: sinon.stub().callsFake((opts, cb) => {
          completeVideoUpload = () => cb(null)
        }),
        flush: sinon.stub().callsFake((cb) => {
          cb()
          flushCalls.push({ isInit: CypressPlugin._isInit, appClosingCalled: appClosing.called })
        }),
      }

      const testSuiteSpan = { setTag: sinon.spy(), finish: sinon.spy() }
      const testSpan = { setTag: sinon.spy(), finish: sinon.spy() }
      CypressPlugin._isInit = true
      CypressPlugin.tracer = { _tracer: { _exporter: exporter } }
      CypressPlugin.testSessionSpan = null
      CypressPlugin.testModuleSpan = null
      CypressPlugin.uploadedVideoPaths = new Set()
      CypressPlugin.pendingVideoUploads = [{
        filePath: '/videos/spec.mp4',
        testSessionId: '1',
        testSuiteId: '2',
        testSpanFinishes: [{ testSpan, finishTime: 100 }],
        testSuiteSpan,
        testSuiteFinishTime: 100,
      }]

      const afterRunPromise = CypressPlugin.afterRun()
      // First flush (from #finalizeRun) runs while video upload is still in flight:
      // the run must remain open and appClosing telemetry must NOT have fired yet.
      await Promise.resolve()
      assert.strictEqual(CypressPlugin._isInit, true)
      sinon.assert.notCalled(appClosing)

      completeVideoUpload()
      await afterRunPromise

      sinon.assert.calledOnce(testSpan.finish)
      sinon.assert.calledOnce(testSuiteSpan.finish)
      assert.strictEqual(CypressPlugin._isInit, false)
      sinon.assert.calledOnce(appClosing)
      assert.deepStrictEqual(flushCalls, [
        { isInit: true, appClosingCalled: false },
        { isInit: false, appClosingCalled: true },
      ])
    })
  })

  describe('PlaywrightPlugin', () => {
    it('checks imported test declarations without losing changes to their loading suite', () => {
      const PlaywrightPlugin = proxyquire('../../../datadog-plugin-playwright/src', {})
      const plugin = new PlaywrightPlugin({ _exporter: {}, _config: { testOptimization: {} } })
      plugin.configure({ enabled: true, tracing: {} }, false)
      const root = path.resolve(__dirname, '../../../../integration-tests/ci-visibility',
        'playwright-tests-impacted-tests')
      plugin.repositoryRoot = root
      const filePath = path.join(root, 'impacted-test.js')
      const file = path.join(root, 'impacted-cases.js')
      const onDone = sinon.spy()
      const modifiedFiles = { 'impacted-cases.js': [7] }
      const check = channel('ci:playwright:test:is-modified')
      try {
        check.publish({ filePath, location: { file, line: 6 }, modifiedFiles, onDone })
        check.publish({ filePath, location: { file, line: 10 }, modifiedFiles, onDone })
        modifiedFiles['impacted-test.js'] = [4]
        check.publish({ filePath, location: { file, line: 10 }, modifiedFiles, onDone })
        check.publish({ filePath, modifiedFiles, onDone })
        assert.deepStrictEqual(onDone.args, [[true], [false], [true], [true]])
      } finally {
        plugin.configure({ enabled: false, tracing: {} }, false)
      }
    })

    it('enriches worker reports, caches relative paths per root, and clears path caches when roots change', () => {
      const PlaywrightPlugin = proxyquire('../../../datadog-plugin-playwright/src', {})
      const exportedTraces = []
      const exportTelemetry = sinon.spy()
      const plugin = new PlaywrightPlugin({
        _exporter: {
          export: trace => exportedTraces.push(trace),
          exportTelemetry,
        },
        _config: { testOptimization: {} },
      })
      plugin.configure({ enabled: true, tracing: {} }, false)
      plugin.testEnvironmentMetadata = { 'git.commit.sha': 'abc123' }
      plugin.frameworkVersion = '1.50.0'
      plugin.rootDir = '/repo'
      plugin.repositoryRoot = '/repo'
      plugin.codeOwnersEntries = [{ pattern: 'tests/**', owners: ['@qa'] }]
      plugin.testSessionSpan = {
        context: () => ({
          toTraceId: () => 'session-1',
          getTags: () => ({ [DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS]: 'true' }),
        }),
      }
      plugin.testModuleSpan = {
        context: () => ({ toSpanId: () => 'module-1' }),
      }
      plugin._testSuiteSpansByTestSuiteAbsolutePath.set('/repo/tests/auth.spec.ts', {
        context: () => ({ toSpanId: () => 'suite-1' }),
      })

      try {
        channel('ci:playwright:worker:report').publish({
          traces: [
            [{
              name: 'playwright.test',
              span_id: '10',
              trace_id: '20',
              parent_id: '0',
              meta: {
                [TEST_NAME]: 'first test',
                test_suite_absolute_path: '/repo/tests/auth.spec.ts',
              },
            }],
            [{
              name: 'playwright.test',
              span_id: '11',
              trace_id: '21',
              parent_id: '0',
              meta: {
                [TEST_NAME]: 'second test',
                test_suite_absolute_path: '/repo/tests/auth.spec.ts',
                test_source_absolute_path: '/repo/tests/shared/helper.ts',
              },
            }],
          ],
          takeFailureMedia: () => undefined,
        })

        assert.strictEqual(exportedTraces.length, 2)
        const firstSpan = exportedTraces[0][0]
        assert.strictEqual(firstSpan.meta[TEST_SESSION_ID], 'session-1')
        assert.strictEqual(firstSpan.meta[TEST_MODULE_ID], 'module-1')
        assert.strictEqual(firstSpan.meta[TEST_SUITE_ID], 'suite-1')
        assert.strictEqual(firstSpan.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS], 'true')
        assert.strictEqual(firstSpan.meta[TEST_SUITE], 'tests/auth.spec.ts')
        assert.strictEqual(firstSpan.meta[TEST_SOURCE_FILE], 'tests/auth.spec.ts')
        assert.strictEqual(firstSpan.meta[TEST_CODE_OWNERS], '["@qa"]')
        assert.strictEqual(firstSpan.resource, 'tests/auth.spec.ts.first test')
        assert.strictEqual(Object.hasOwn(firstSpan.meta, 'test_suite_absolute_path'), false)
        assert.strictEqual(Object.hasOwn(firstSpan.meta, 'test_source_absolute_path'), false)

        const secondSpan = exportedTraces[1][0]
        assert.strictEqual(secondSpan.meta[TEST_SUITE], 'tests/auth.spec.ts')
        assert.strictEqual(secondSpan.meta[TEST_SOURCE_FILE], 'tests/shared/helper.ts')
        assert.strictEqual(Object.hasOwn(secondSpan.meta, 'test_source_absolute_path'), false)

        // Changing roots invalidates cached relative paths.
        plugin.rootDir = '/repo/tests'
        plugin.repositoryRoot = '/repo'
        channel('ci:playwright:worker:report').publish({
          traces: [[{
            name: 'playwright.test',
            span_id: '12',
            trace_id: '22',
            parent_id: '0',
            meta: {
              [TEST_NAME]: 're-rooted test',
              test_suite_absolute_path: '/repo/tests/auth.spec.ts',
            },
          }]],
          takeFailureMedia: () => undefined,
        })

        const rerootedSpan = exportedTraces[2][0]
        assert.strictEqual(rerootedSpan.meta[TEST_SUITE], 'auth.spec.ts')
        assert.strictEqual(rerootedSpan.meta[TEST_SOURCE_FILE], 'tests/auth.spec.ts')
      } finally {
        plugin.configure({ enabled: false, tracing: {} }, false)
      }
    })
  })
})
