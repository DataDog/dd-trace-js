'use strict'

const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const { hostname: getHostname } = require('node:os')
const zlib = require('node:zlib')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const context = describe
const sinon = require('sinon')
const nock = require('nock')
const proxyquire = require('proxyquire')

const { assertObjectContains } = require('../../../../../integration-tests/helpers')
const { version: tracerVersion } = require('../../../../../package.json')
require('../../../../dd-trace/test/setup/core')
const { getDynamicAtrRetryCount } = require('../../../src/ci-visibility/dynamic-atr-retries')
const { createEfdRetryPolicy } = require('../../../src/ci-visibility/efd-retry-policy')
const {
  FINAL_FLUSH_FALLBACK_DELAY,
  FINAL_FLUSH_TIMEOUT,
  TELEMETRY_FLUSH_TIMEOUT,
} = require('../../../src/ci-visibility/final-flush')
const getConfig = require('../../../src/config')
const { getHttpClient } = require('../../../src/exporters/common/http-clients')
const { defaults } = require('../../../src/config/defaults')
const ciVisibilityLog = require('../../../src/log')
const telemetry = require('../../../src/telemetry')
const telemetryRequest = require('../../../src/ci-visibility/exporters/telemetry-request')
const { incrementCountMetric: actualIncrementCountMetric } = require('../../../src/ci-visibility/telemetry')
const { sendGitMetadata: actualSendGitMetadataRequest } =
  require('../../../src/ci-visibility/exporters/git/git_metadata')
const { uploadCoverageReport: actualUploadCoverageReportRequest } =
  require('../../../src/ci-visibility/requests/upload-coverage-report')
const {
  uploadTestScreenshot: actualUploadTestScreenshotRequest,
  uploadTestSuiteVideo: actualUploadTestSuiteVideoRequest,
  uploadTestVideo: actualUploadTestVideoRequest,
} = require('../../../src/ci-visibility/requests/upload-test-screenshot')

const sketchesJsPath = require.resolve('../../../../../vendor/dist/@datadog/sketches-js')
const DEFAULT_AGENT_URL = new URL(
  `http://${defaults['agent.DD_AGENT_HOST']}:${defaults['agent.DD_TRACE_AGENT_PORT']}`
)

let sendGitMetadataRequest = actualSendGitMetadataRequest
let uploadCoverageReportRequest = actualUploadCoverageReportRequest
let uploadTestScreenshotRequest = actualUploadTestScreenshotRequest
let uploadTestSuiteVideoRequest = actualUploadTestSuiteVideoRequest
let uploadTestVideoRequest = actualUploadTestVideoRequest
let incrementCountMetric = actualIncrementCountMetric
let recordDynamicAtrRetries = () => {}
const CiVisibilityExporterBase = proxyquire('../../../src/ci-visibility/exporters/ci-visibility-exporter', {
  './git/git_metadata': {
    sendGitMetadata (...args) {
      return sendGitMetadataRequest(...args)
    },
  },
  '../telemetry': {
    incrementCountMetric (...args) {
      return incrementCountMetric(...args)
    },
    recordDynamicAtrRetries (...args) {
      return recordDynamicAtrRetries(...args)
    },
  },
  '../requests/upload-coverage-report': {
    uploadCoverageReport (...args) {
      return uploadCoverageReportRequest(...args)
    },
  },
  '../requests/upload-test-screenshot': {
    uploadTestScreenshot (...args) {
      return uploadTestScreenshotRequest(...args)
    },
    uploadTestSuiteVideo (...args) {
      return uploadTestSuiteVideoRequest(...args)
    },
    uploadTestVideo (...args) {
      return uploadTestVideoRequest(...args)
    },
  },
})

// The real tracer Config always carries a `testOptimization` namespace object.
// Default it here so the partial config stand-ins below mirror that guarantee.
class CiVisibilityExporter extends CiVisibilityExporterBase {
  /** @param {object} config */
  constructor (config) {
    const { url = DEFAULT_AGENT_URL, ...tracerConfig } = config
    super({
      agent: { DD_TRACE_AGENT_URL: url },
      resource: { DD_TAGS: {} },
      testOptimization: {},
      flush: { DD_TRACE_FLUSH_INTERVAL: defaults['flush.DD_TRACE_FLUSH_INTERVAL'] },
      ...tracerConfig,
    })
  }
}

describe('CI Visibility Exporter', () => {
  const url = DEFAULT_AGENT_URL
  let originalApiKey

  beforeEach(() => {
    // to make sure `isShallowRepository` in `git.js` returns false
    const gitCommand = sinon.stub(cp, 'execFileSync').returns('false')
    gitCommand.withArgs('git', ['remote']).returns('origin')
    gitCommand.withArgs('git', ['remote', 'get-url', 'origin']).returns('https://example.com/repository.git')
    gitCommand.withArgs('git', sinon.match.array.startsWith(['log'])).returns('a'.repeat(40))
    const readFileSync = fs.readFileSync
    sinon.stub(fs, 'readFileSync').callsFake((filename, ...args) => {
      if (filename === sketchesJsPath) {
        return readFileSync.call(fs, filename, ...args)
      }
      return ''
    })
    const config = getConfig()
    originalApiKey = config.DD_API_KEY
    config.DD_API_KEY = '1'
    nock.cleanAll()
    sendGitMetadataRequest = actualSendGitMetadataRequest
    uploadCoverageReportRequest = actualUploadCoverageReportRequest
    uploadTestScreenshotRequest = actualUploadTestScreenshotRequest
    uploadTestSuiteVideoRequest = actualUploadTestSuiteVideoRequest
    uploadTestVideoRequest = actualUploadTestVideoRequest
    incrementCountMetric = actualIncrementCountMetric
    recordDynamicAtrRetries = () => {}
  })

  afterEach(() => {
    getConfig().DD_API_KEY = originalApiKey
    sinon.restore()
  })

  describe('HTTP mocks', () => {
    it('captures the HTTP clients for its requests when it starts', () => {
      assert.ok(new CiVisibilityExporter({ url }))

      assert.notStrictEqual(getHttpClient('http:'), http)
      assert.notStrictEqual(getHttpClient('https:'), https)
    })
  })

  describe('filterConfiguration', () => {
    const testOptimization = {
      DD_CIVISIBILITY_CODE_COVERAGE_ENABLED: true,
      DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED: true,
      DD_CIVISIBILITY_FLAKY_RETRY_COUNT: 5,
      DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: true,
      DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: true,
      DD_TEST_FAILED_TEST_REPLAY_ENABLED: true,
      DD_TEST_MANAGEMENT_ATTEMPT_TO_FIX_RETRIES: 20,
      DD_TEST_MANAGEMENT_ENABLED: true,
    }
    const ZERO_RETRY_POLICY = {
      durationRetryCounts: [
        { durationLimitMs: 5000, retryCount: 0 },
        { durationLimitMs: 10_000, retryCount: 0 },
        { durationLimitMs: 30_000, retryCount: 0 },
        { durationLimitMs: 300_000, retryCount: 0 },
      ],
      schedulingRetryCount: 0,
    }

    it('creates a complete frozen policy from remote and local settings', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({ testOptimization })
      const policy = ciVisibilityExporter.filterConfiguration({
        isCodeCoverageEnabled: true,
        isSuitesSkippingEnabled: true,
        isItrEnabled: true,
        requireGit: true,
        isEarlyFlakeDetectionEnabled: true,
        earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy({ '5s': 0 }),
        earlyFlakeDetectionFaultyThreshold: 0,
        isFlakyTestRetriesEnabled: true,
        isDiEnabled: true,
        isKnownTestsEnabled: true,
        isTestManagementEnabled: true,
        testManagementAttemptToFixRetries: 0,
        isImpactedTestsEnabled: true,
        isCoverageReportUploadEnabled: true,
      })

      assert.deepStrictEqual(policy, {
        isCodeCoverageEnabled: true,
        isSuitesSkippingEnabled: true,
        isItrEnabled: true,
        requireGit: true,
        isEarlyFlakeDetectionEnabled: true,
        earlyFlakeDetectionRetryPolicy: ZERO_RETRY_POLICY,
        earlyFlakeDetectionFaultyThreshold: 0,
        isFlakyTestRetriesEnabled: true,
        flakyTestRetriesCount: 5,
        isDynamicAtrEnabled: false,
        dynamicAtrBuckets: undefined,
        isDiEnabled: true,
        isKnownTestsEnabled: true,
        isTestManagementEnabled: true,
        testManagementAttemptToFixRetries: 0,
        isImpactedTestsEnabled: true,
        isCoverageReportUploadEnabled: true,
      })
      assert.strictEqual(Object.isFrozen(policy), true)
      assert.strictEqual(Object.isFrozen(policy.earlyFlakeDetectionRetryPolicy), true)
    })

    it('disables code coverage, but not test skipping or report upload, when the local setting is false', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({
        testOptimization: { ...testOptimization, DD_CIVISIBILITY_CODE_COVERAGE_ENABLED: false },
      })
      const policy = ciVisibilityExporter.filterConfiguration({
        isCodeCoverageEnabled: true,
        isSuitesSkippingEnabled: true,
        isItrEnabled: true,
        isCoverageReportUploadEnabled: true,
      })

      assertObjectContains(policy, {
        isCodeCoverageEnabled: false,
        isSuitesSkippingEnabled: true,
        isItrEnabled: true,
        isCoverageReportUploadEnabled: true,
      })
    })

    it('keeps code coverage disabled when the backend disables it and the local setting is true', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({ testOptimization })

      const policy = ciVisibilityExporter.filterConfiguration({ isCodeCoverageEnabled: false, isItrEnabled: true })

      assert.strictEqual(policy.isCodeCoverageEnabled, false)
    })

    it('enables dynamic ATR only when backend ATR is enabled and caches accepted buckets', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({
        testOptimization: {
          ...testOptimization,
          DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: true,
          DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: ['1', '2', '3', '4', '5'],
        },
      })

      const disabled = ciVisibilityExporter.filterConfiguration({ isFlakyTestRetriesEnabled: false })
      const enabled = ciVisibilityExporter.filterConfiguration({ isFlakyTestRetriesEnabled: true })

      assert.strictEqual(disabled.isDynamicAtrEnabled, false)
      assert.strictEqual(disabled.dynamicAtrBuckets, undefined)
      assert.strictEqual(enabled.isDynamicAtrEnabled, true)
      assert.deepStrictEqual(enabled.dynamicAtrBuckets, [1, 2, 3, 4, 5])
    })

    it('creates a complete disabled policy when remote settings are unavailable', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({ testOptimization })

      assert.deepStrictEqual(ciVisibilityExporter.filterConfiguration(), {
        isCodeCoverageEnabled: false,
        isSuitesSkippingEnabled: false,
        isItrEnabled: false,
        requireGit: false,
        isEarlyFlakeDetectionEnabled: false,
        earlyFlakeDetectionRetryPolicy: ZERO_RETRY_POLICY,
        earlyFlakeDetectionFaultyThreshold: 30,
        isFlakyTestRetriesEnabled: false,
        flakyTestRetriesCount: 5,
        isDynamicAtrEnabled: false,
        dynamicAtrBuckets: undefined,
        isDiEnabled: false,
        isKnownTestsEnabled: false,
        isTestManagementEnabled: false,
        testManagementAttemptToFixRetries: 20,
        isImpactedTestsEnabled: false,
        isCoverageReportUploadEnabled: false,
      })
    })
  })

  describe('dynamic ATR backend budgets', () => {
    for (const [retryMap, expected] of [
      [{ '5s': 3 }, [3, 1, 1, 1, 1]],
      [{ '5s': 0, '10s': 0, '30s': 0, '5m': 0 }, [1, 1, 1, 1, 1]],
      [{}, [1, 1, 1, 1, 1]],
      [undefined, [10, 5, 3, 2, 1]],
      [{ '5s': -1 }, [10, 5, 3, 2, 1]],
    ]) {
      it(`retains backend budgets with EFD disabled: ${JSON.stringify(retryMap)}`, async () => {
        const exporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: true,
            DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: true,
            DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED: true,
            DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT: 17,
          },
        })
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, {
            data: {
              attributes: {
                known_tests_enabled: true,
                flaky_test_retries_enabled: true,
                early_flake_detection: { enabled: false, slow_test_retries: retryMap },
              },
            },
          })
        exporter._resolveCanUseCiVisProtocol(true)
        const config = await new Promise((resolve, reject) => {
          exporter.getLibraryConfiguration({}, (err, config) => err ? reject(err) : resolve(config))
        })
        assert.strictEqual(scope.isDone(), true)
        assert.strictEqual(config.isEarlyFlakeDetectionEnabled, false)
        assert.deepStrictEqual(config.dynamicAtrBuckets, expected)
        assert.strictEqual(config.earlyFlakeDetectionRetryPolicy.schedulingRetryCount, 17)
      })
    }

    for (const localRetryCount of [undefined, 0, 17]) {
      for (const buckets of [undefined, ['invalid'], ['1', '2', '3', '4', '5']]) {
        it(`keeps backend budgets separate from EFD override ${localRetryCount}, buckets ${buckets}`, () => {
          const exporter = new CiVisibilityExporter({
            testOptimization: {
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: true,
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: buckets,
              DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: true,
              DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT: localRetryCount,
            },
          })
          const remotePolicy = createEfdRetryPolicy({ '5s': 10, '10s': 5, '30s': 3, '5m': 0 })
          const config = exporter.filterConfiguration({
            isFlakyTestRetriesEnabled: true,
            earlyFlakeDetectionRetryPolicy: remotePolicy,
          })
          const expected = buckets?.length === 5 ? [1, 2, 3, 4, 5] : [10, 5, 3, 1, 1]
          assert.deepStrictEqual(config.dynamicAtrBuckets, expected)
          assert.strictEqual(Object.isFrozen(config.dynamicAtrBuckets), true)
          for (const [index, duration] of [5000, 10000, 30000, 300000, 300001].entries()) {
            assert.strictEqual(
              getDynamicAtrRetryCount(duration, config.earlyFlakeDetectionRetryPolicy, config.dynamicAtrBuckets),
              expected[index]
            )
          }
          assert.strictEqual(config.earlyFlakeDetectionRetryPolicy.schedulingRetryCount, localRetryCount ?? 10)
        })
      }
    }
  })

  describe('dynamic ATR telemetry', () => {
    for (const [localEnabled, remoteEnabled] of [[true, true], [false, true], [true, false]]) {
      it(`handles single-phase settings with local=${localEnabled}, backend=${remoteEnabled}`, async () => {
        const exporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: localEnabled,
            DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: true,
          },
        })
        recordDynamicAtrRetries = sinon.spy()
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, { data: { attributes: { require_git: false, flaky_test_retries_enabled: remoteEnabled } } })
        exporter._resolveCanUseCiVisProtocol(true)
        await new Promise((resolve, reject) => {
          exporter.getLibraryConfiguration({}, err => err ? reject(err) : resolve())
        })
        assert.strictEqual(scope.isDone(), true)
        if (localEnabled && remoteEnabled) {
          sinon.assert.calledOnceWithExactly(recordDynamicAtrRetries, false)
        } else {
          sinon.assert.notCalled(recordDynamicAtrRetries)
        }
      })
    }

    for (const customBuckets of [undefined, ['invalid'], ['1', '2', '3', '4', '5']]) {
      for (const outcome of ['enabled', 'disabled', 'settings error', 'git error']) {
        it(`records only final enabled settings: ${outcome}, buckets ${customBuckets}`, async () => {
          const exporter = new CiVisibilityExporter({
            url,
            testOptimization: {
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: true,
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: customBuckets,
              DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: true,
            },
          })
          recordDynamicAtrRetries = sinon.spy()
          const uploadError = new Error('git upload failed')
          sinon.stub(exporter, 'sendGitMetadata')
          const scope = nock(url)
            .post('/api/v2/libraries/tests/services/setting')
            .reply(200, () => {
              exporter._resolveGit(outcome === 'git error' ? uploadError : undefined)
              return { data: { attributes: { require_git: true, flaky_test_retries_enabled: true } } }
            })
          if (outcome !== 'git error') {
            scope.post('/api/v2/libraries/tests/services/setting')
              .reply(outcome === 'settings error' ? 400 : 200, () => {
                sinon.assert.notCalled(recordDynamicAtrRetries)
                return {
                  data: {
                    attributes: {
                      require_git: false,
                      flaky_test_retries_enabled: outcome === 'enabled',
                    },
                  },
                }
              })
          }
          exporter._resolveCanUseCiVisProtocol(true)
          const { err, config } = await new Promise(resolve => {
            exporter.getLibraryConfiguration({}, (err, config) => resolve({ err, config }))
          })
          assert.strictEqual(scope.isDone(), true)
          if (outcome.endsWith('error')) {
            assert.ok(err)
          } else {
            assert.strictEqual(err, null)
            assert.strictEqual(config.isDynamicAtrEnabled, outcome === 'enabled')
          }
          if (outcome === 'enabled') {
            sinon.stub(exporter._testOptimizationHttpCache, 'readSettings').returns({
              isFlakyTestRetriesEnabled: true,
            })
            const cachedConfig = await new Promise((resolve, reject) => {
              exporter.getLibraryConfiguration({}, (err, config) => err ? reject(err) : resolve(config))
            })
            assert.strictEqual(cachedConfig.isDynamicAtrEnabled, true)
            sinon.assert.calledOnceWithExactly(recordDynamicAtrRetries, customBuckets?.length === 5)
          } else {
            sinon.assert.notCalled(recordDynamicAtrRetries)
          }
        })
      }
    }
  })

  describe('sendGitMetadata', () => {
    it('should resolve git upload readiness immediately when git upload is disabled', async () => {
      const clock = sinon.useFakeTimers()
      const scope = nock(url)
        .post('/api/v2/git/repository/search_commits')
        .reply(200)
        .post('/api/v2/git/repository/packfile')
        .reply(202)
      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: false },
      })
      const onGitUploadReady = sinon.spy()

      ciVisibilityExporter._gitUploadPromise.then(onGitUploadReady)
      ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      ciVisibilityExporter.sendGitMetadata()
      await Promise.resolve()

      sinon.assert.calledOnceWithExactly(onGitUploadReady, undefined)
      assert.strictEqual(clock.now, 0)
      assert.strictEqual(scope.isDone(), false)
    })

    it('should start the git upload timeout when an upload is requested', async () => {
      const clock = sinon.useFakeTimers()
      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })

      try {
        ciVisibilityExporter.sendGitMetadata()
        await clock.tickAsync(60_000)

        const err = await ciVisibilityExporter._gitUploadPromise
        assert.match(err.message, /Timeout while uploading git metadata/)
      } finally {
        clock.restore()
      }
    })

    it('should resolve _gitUploadPromise when git metadata is fetched', (done) => {
      const scope = nock(url)
        .post('/api/v2/git/repository/search_commits')
        .reply(200, JSON.stringify({
          data: [],
        }))
        .post('/api/v2/git/repository/packfile')
        .reply(202, '')

      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })

      ciVisibilityExporter._gitUploadPromise.then((err) => {
        assert.ok(err == null, `Expected ${err} == null`)
        assert.strictEqual(scope.isDone(), true)
        done()
      })
      ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      ciVisibilityExporter.sendGitMetadata()
    })

    it('should resolve _gitUploadPromise with an error when git metadata request fails', (done) => {
      const scope = nock(url)
        .post('/api/v2/git/repository/search_commits')
        .reply(404)

      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })

      ciVisibilityExporter._gitUploadPromise.then((err) => {
        assert.match(err.message, /Error fetching commits to exclude/)
        assert.strictEqual(scope.isDone(), true)
        done()
      })
      ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      ciVisibilityExporter.sendGitMetadata()
    })

    it('should use the input repository URL', (done) => {
      nock(url)
        .post('/api/v2/git/repository/search_commits')
        .reply(200, function () {
          const { meta: { repository_url: repositoryUrl } } = JSON.parse(this.req.requestBodyBuffers.toString())
          assert.strictEqual(repositoryUrl, 'https://datadog.com')
          done()
        })
        .post('/api/v2/git/repository/packfile')
        .reply(202, '')

      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })

      ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      ciVisibilityExporter.sendGitMetadata('https://custom-git@datadog.com')
    })
  })

  describe('getLibraryConfiguration', () => {
    it('should upload git metadata when getLibraryConfiguration is called, regardless of ITR config', (done) => {
      const scope = nock(url)
        .post('/api/v2/git/repository/search_commits')
        .reply(200, JSON.stringify({
          data: [],
        }))
        .post('/api/v2/git/repository/packfile')
        .reply(202, '')

      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })
      ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      ciVisibilityExporter.getLibraryConfiguration({}, () => {})
      ciVisibilityExporter._gitUploadPromise.then(() => {
        assert.strictEqual(scope.isDone(), true)
        done()
      })
    })
    context('if ITR is enabled', () => {
      it('should add custom configurations', (done) => {
        let customConfig
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting', function (body) {
            customConfig = body.data.attributes.configurations.custom
            return true
          })
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                itr_enabled: true,
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
          resource: {
            DD_TAGS: {
              'test.configuration.my_custom_config': 'my_custom_config_value',
            },
          },
        })

        ciVisibilityExporter.getLibraryConfiguration({}, () => {
          assert.strictEqual(scope.isDone(), true)
          assert.deepStrictEqual(customConfig, {
            my_custom_config: 'my_custom_config_value',
          })
          done()
        })
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      })
      it('should handle git metadata with tag but no branch', (done) => {
        let requestBody
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting', function (body) {
            requestBody = body
            return true
          })
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                itr_enabled: true,
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))
        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
        })
        const testConfiguration = {
          tag: 'v1.0.0',
        }
        ciVisibilityExporter.getLibraryConfiguration(testConfiguration, (err, libraryConfig) => {
          assert.strictEqual(err, null)
          assertObjectContains(libraryConfig, {
            requireGit: false,
            isCodeCoverageEnabled: true,
            isItrEnabled: true,
            isSuitesSkippingEnabled: true,
          })
          assert.strictEqual(scope.isDone(), true)
          assert.strictEqual(requestBody.data.attributes.branch, 'v1.0.0')
          done()
        })
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      })
      it('should request the API after EVP proxy is resolved', (done) => {
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                itr_enabled: true,
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
                known_tests_enabled: false,
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
        })

        ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
          assertObjectContains(libraryConfig, {
            requireGit: false,
            isCodeCoverageEnabled: true,
            isItrEnabled: true,
            isSuitesSkippingEnabled: true,
            isEarlyFlakeDetectionEnabled: false,
          })
          assert.ok(err == null, `Expected ${err} == null`)
          assert.strictEqual(scope.isDone(), true)
          done()
        })
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      })
      it('should update shouldRequestSkippableSuites if test skipping is enabled', (done) => {
        nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                itr_enabled: true,
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
        })
        assert.strictEqual(ciVisibilityExporter.shouldRequestSkippableSuites(), false)

        ciVisibilityExporter.getLibraryConfiguration({}, () => {
          assert.strictEqual(ciVisibilityExporter.shouldRequestSkippableSuites(), true)
          done()
        })
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      })
      it('should keep test skipping but disable code coverage when the local setting is false', (done) => {
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                itr_enabled: true,
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true, DD_CIVISIBILITY_CODE_COVERAGE_ENABLED: false },
        })

        ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
          assert.strictEqual(err, null)
          assertObjectContains(libraryConfig, {
            isCodeCoverageEnabled: false,
            isItrEnabled: true,
            isSuitesSkippingEnabled: true,
          })
          assert.strictEqual(ciVisibilityExporter.shouldRequestSkippableSuites(), true)
          assert.strictEqual(scope.isDone(), true)
          done()
        })
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
      })
      for (const repositoryRoot of ['', '/checkout']) {
        const checkoutDescription = repositoryRoot ? 'unreadable checkout' : 'missing checkout'
        for (const requireGit of [false, true]) {
          it(`handles ${checkoutDescription} when require_git is ${requireGit}`, async () => {
            const configuration = { sha: 'c'.repeat(40), repositoryUrl: 'https://example.com/provider.git' }
            cp.execFileSync.withArgs('git', sinon.match.array.startsWith(['log'])).returns('')
            cp.execFileSync.withArgs('git', ['rev-parse', '--show-toplevel']).returns(repositoryRoot)
            cp.execFileSync.withArgs('git', ['rev-parse', 'HEAD']).returns('')
            nock(url)
              .post('/api/v2/libraries/tests/services/setting')
              .reply(200, {
                data: { attributes: { itr_enabled: true, require_git: requireGit, tests_skipping: true } },
              })
            const skippableScope = nock(url)
              .post('/api/v2/ci/tests/skippable', body => body.data.attributes.sha === configuration.sha)
              .reply(200, { data: [] })
            const exporter = new CiVisibilityExporter({
              url,
              testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true, DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
            })
            exporter._resolveCanUseCiVisProtocol(true)

            const settingsErr = await new Promise(resolve => exporter.getLibraryConfiguration(configuration, resolve))
            assert.strictEqual(settingsErr?.code, requireGit ? 'ERR_GIT_COMMIT_UNAVAILABLE' : undefined)
            const [skippableErr, suites] = await new Promise(resolve => {
              exporter.getSkippableSuites(configuration, (...args) => resolve(args))
            })
            assert.strictEqual(skippableErr?.code, requireGit ? 'ERR_GIT_COMMIT_UNAVAILABLE' : undefined)
            assert.deepStrictEqual(suites, [])
            assert.strictEqual(skippableScope.isDone(), !requireGit)
          })
        }
      }
      for (const requireGit of [false, true]) {
        it(`handles an unavailable selected commit when require_git is ${requireGit}`, async () => {
          const sha = 'c'.repeat(40)
          const configuration = { sha, repositoryUrl: 'https://example.com/repository.git' }
          cp.execFileSync.withArgs('git', sinon.match.array.startsWith(['log'])).returns('')
          cp.execFileSync.withArgs('git', ['rev-parse', 'HEAD']).returns('a'.repeat(40))
          nock(url)
            .post('/api/v2/libraries/tests/services/setting')
            .reply(200, { data: { attributes: { itr_enabled: true, require_git: requireGit, tests_skipping: true } } })
          const skippableScope = nock(url)
            .post('/api/v2/ci/tests/skippable', body => body.data.attributes.sha === sha)
            .reply(200, { data: [] })
          const exporter = new CiVisibilityExporter({
            url,
            testOptimization: {
              DD_CIVISIBILITY_ITR_ENABLED: true,
              DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
            },
          })
          exporter._resolveCanUseCiVisProtocol(true)
          const settingsErr = await new Promise(resolve => {
            exporter.getLibraryConfiguration(configuration, resolve)
          })
          assert.strictEqual(!!settingsErr, requireGit)
          const [skippableErr, suites] = await new Promise(resolve => {
            exporter.getSkippableSuites(configuration, (...args) => resolve(args))
          })
          assert.strictEqual(!!skippableErr, requireGit)
          assert.deepStrictEqual(suites, [])
          assert.strictEqual(skippableScope.isDone(), !requireGit)
        })
      }
      it('does not request skippable suites when git metadata upload fails with require_git false', (done) => {
        // Regression: the live settings path starts `sendGitMetadata` even when the
        // backend returns `require_git: false`. `getSkippableSuites` awaits
        // `_gitUploadPromise`, so a failed upload must resolve that promise with the
        // error and suppress the skippable request. The settings fs-cache apply path
        // must NOT call `_resolveGit()` on the live path, or it races the in-flight
        // upload and masks its error.
        nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                itr_enabled: true,
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))

        const skippableScope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200, JSON.stringify({ data: [] }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
        })
        // Simulate a failed git metadata upload: resolve the git promise with an error,
        // as the real `sendGitMetadata` would on a non-2xx response.
        ciVisibilityExporter.sendGitMetadata = function () {
          setImmediate(() => this._resolveGit(new Error('git metadata upload failed')))
        }
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)

        ciVisibilityExporter.getLibraryConfiguration({}, (settingsErr) => {
          assert.strictEqual(settingsErr, null)
          assert.strictEqual(ciVisibilityExporter.shouldRequestSkippableSuites(), true)
          ciVisibilityExporter.getSkippableSuites({}, (skippableErr, skippableSuites) => {
            assert.ok(skippableErr instanceof Error, 'skippable should surface the git upload error')
            assert.deepStrictEqual(skippableSuites, [])
            assert.strictEqual(skippableScope.isDone(), false, 'should NOT request skippable when git upload fails')
            done()
          })
        })
      })
      it('will retry ITR configuration request if require_git is true', (done) => {
        const TIME_TO_UPLOAD_GIT = 50
        let hasUploadedGit = false
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                require_git: true,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_ITR_ENABLED: true,
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          },
        })
        sinon.stub(ciVisibilityExporter, 'sendGitMetadata')
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
          assert.strictEqual(scope.isDone(), true)
          assert.strictEqual(err, null)
          // the second request returns require_git: false
          assert.strictEqual(libraryConfig.requireGit, false)
          assert.strictEqual(hasUploadedGit, true)
          done()
        })
        // Git upload finishes after a bit
        setTimeout(() => {
          ciVisibilityExporter._resolveGit()
          hasUploadedGit = true
        }, TIME_TO_UPLOAD_GIT)
      })
      it('will retry ITR configuration request immediately if git upload is already finished', (done) => {
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                require_git: true,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                require_git: false,
                code_coverage: true,
                tests_skipping: true,
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url, testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
        })
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
          assert.strictEqual(scope.isDone(), true)
          assert.strictEqual(err, null)
          // the second request returns require_git: false
          assert.strictEqual(libraryConfig.requireGit, false)
          done()
        })
        ciVisibilityExporter._resolveGit()
      })
      it('clears phase-one settings when the post-upload settings request fails', (done) => {
        // Regression: when the backend returns require_git:true and the second (post-upload)
        // settings request fails, _libraryConfig must be reset to empty settings so stale
        // phase-one feature flags don't stay installed (shouldRequestSkippableSuites etc.).
        const scope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                require_git: true,
                code_coverage: true,
                tests_skipping: true,
                itr_enabled: true,
              },
            },
          }))
          .post('/api/v2/libraries/tests/services/setting')
          .reply(400, JSON.stringify({ errors: [{ detail: 'backend error' }] }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_ITR_ENABLED: true,
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          },
        })
        sinon.stub(ciVisibilityExporter, 'sendGitMetadata')
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
          assert.strictEqual(scope.isDone(), true, 'both phases should have hit the API')
          assert.ok(err, 'should surface the second-request error')
          // Phase-1 had tests_skipping:true and itr_enabled:true; after the failure these
          // must NOT remain installed on _libraryConfig.
          assert.strictEqual(
            ciVisibilityExporter.shouldRequestSkippableSuites(),
            false,
            'stale phase-1 flags must not enable skippable after a failed negotiation'
          )
          done()
        })
        // Simulate the git upload finishing so the phase-2 request can proceed.
        setImmediate(() => ciVisibilityExporter._resolveGit())
      })
    })
  })

  describe('filterConfiguration', () => {
    const remoteConfiguration = {
      isEarlyFlakeDetectionEnabled: true,
      earlyFlakeDetectionRetryPolicy: {
        durationRetryCounts: [
          { durationLimitMs: 5000, retryCount: 10 },
          { durationLimitMs: 10_000, retryCount: 5 },
          { durationLimitMs: 30_000, retryCount: 3 },
          { durationLimitMs: 300_000, retryCount: 2 },
        ],
        schedulingRetryCount: 10,
      },
    }

    it('preserves the backend EFD retry configuration when the local retry count is unset', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({ url })

      const configuration = ciVisibilityExporter.filterConfiguration(remoteConfiguration)

      assert.deepStrictEqual(
        configuration.earlyFlakeDetectionRetryPolicy,
        remoteConfiguration.earlyFlakeDetectionRetryPolicy
      )
    })

    it('replaces the backend EFD duration policy when the local retry count is set', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT: 2 },
      })

      const configuration = ciVisibilityExporter.filterConfiguration(remoteConfiguration)

      assert.deepStrictEqual(configuration.earlyFlakeDetectionRetryPolicy, {
        durationRetryCounts: [
          { durationLimitMs: 5000, retryCount: 2 },
          { durationLimitMs: 10_000, retryCount: 2 },
          { durationLimitMs: 30_000, retryCount: 2 },
          { durationLimitMs: 300_000, retryCount: 2 },
        ],
        schedulingRetryCount: 2,
      })
    })

    it('replaces the backend EFD duration policy with zero retries', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT: 0 },
      })

      const configuration = ciVisibilityExporter.filterConfiguration(remoteConfiguration)

      assert.deepStrictEqual(configuration.earlyFlakeDetectionRetryPolicy, {
        durationRetryCounts: [
          { durationLimitMs: 5000, retryCount: 0 },
          { durationLimitMs: 10_000, retryCount: 0 },
          { durationLimitMs: 30_000, retryCount: 0 },
          { durationLimitMs: 300_000, retryCount: 0 },
        ],
        schedulingRetryCount: 0,
      })
    })
  })

  describe('getSkippableSuites', () => {
    context('if ITR is not enabled', () => {
      it('should resolve immediately with an empty array', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200)

        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(skippableSuites, [])
          assert.notStrictEqual(scope.isDone(), true)
          done()
        })
      })
    })
    context('if ITR is enabled but the tracer can not use CI Vis protocol', () => {
      it('should resolve immediately with an empty array', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200)

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
        })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(false)
        ciVisibilityExporter._resolveGit()

        ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(skippableSuites, [])
          assert.notStrictEqual(scope.isDone(), true)
          done()
        })
      })
    })
    context('if ITR is enabled and the tracer can use CI Vis Protocol', () => {
      it('should add custom configurations', (done) => {
        let customConfig

        nock(url)
          .post('/api/v2/git/repository/search_commits')
          .reply(200, JSON.stringify({
            data: [],
          }))
          .post('/api/v2/git/repository/packfile')
          .reply(202, '')

        const scope = nock(url)
          .post('/api/v2/ci/tests/skippable', function (body) {
            customConfig = body.data.attributes.configurations.custom
            return true
          })
          .reply(200, JSON.stringify({
            data: [{
              type: 'suite',
              attributes: {
                suite: 'ci-visibility/test/ci-visibility-test.js',
              },
            }],
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_ITR_ENABLED: true,
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          },
          resource: {
            DD_TAGS: {
              'test.configuration.my_custom_config_2': 'my_custom_config_value_2',
            },
          },
        })

        ciVisibilityExporter._libraryConfig = { isSuitesSkippingEnabled: true }
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)

        ciVisibilityExporter.getSkippableSuites({}, () => {
          assert.strictEqual(scope.isDone(), true)
          assert.deepStrictEqual(customConfig, {
            my_custom_config_2: 'my_custom_config_value_2',
          })
          done()
        })
        ciVisibilityExporter.sendGitMetadata()
      })
      it('should request the API after git upload promise is resolved', (done) => {
        nock(url)
          .post('/api/v2/git/repository/search_commits')
          .reply(200, JSON.stringify({
            data: [],
          }))
          .post('/api/v2/git/repository/packfile')
          .reply(202, '')

        const scope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200, JSON.stringify({
            meta: {
              correlation_id: '1234',
            },
            data: [{
              type: 'suite',
              attributes: {
                suite: 'ci-visibility/test/ci-visibility-test.js',
              },
            }],
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_ITR_ENABLED: true,
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          },
        })

        ciVisibilityExporter._libraryConfig = { isSuitesSkippingEnabled: true }
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)

        ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(skippableSuites, ['ci-visibility/test/ci-visibility-test.js'])
          assert.strictEqual(scope.isDone(), true)
          done()
        })
        ciVisibilityExporter.sendGitMetadata()
      })
    })
    context('if ITR is enabled and the tracer can use CI Vis Protocol but git upload fails', () => {
      it('should not request the API and resolve with an empty array', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200)

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
        })

        ciVisibilityExporter._libraryConfig = { isSuitesSkippingEnabled: true }
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)

        ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites) => {
          assertObjectContains(err.message, 'could not upload git metadata')
          assert.deepStrictEqual(skippableSuites, [])
          assert.notStrictEqual(scope.isDone(), true)
          done()
        })
        ciVisibilityExporter._resolveGit(new Error('could not upload git metadata'))
      })
    })
    context('if ITR is enabled and the exporter can use gzip', () => {
      it('should request the API with gzip', (done) => {
        nock(url)
          .post('/api/v2/git/repository/search_commits')
          .reply(200, JSON.stringify({
            data: [],
          }))
          .post('/api/v2/git/repository/packfile')
          .reply(202, '')

        let requestHeaders = {}
        const scope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200, function () {
            requestHeaders = this.req.headers

            return zlib.gzipSync(
              JSON.stringify({
                meta: {
                  correlation_id: '1234',
                },
                data: [{
                  type: 'suite',
                  attributes: {
                    suite: 'ci-visibility/test/ci-visibility-test.js',
                  },
                }],
              })
            )
          }, {
            'content-encoding': 'gzip',
          })
        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_ITR_ENABLED: true,
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          },
        })
        ciVisibilityExporter._libraryConfig = { isSuitesSkippingEnabled: true }
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._isGzipCompatible = true

        ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(skippableSuites, ['ci-visibility/test/ci-visibility-test.js'])
          assert.strictEqual(scope.isDone(), true)
          assert.strictEqual(requestHeaders['accept-encoding'], 'gzip')
          done()
        })
        ciVisibilityExporter.sendGitMetadata()
      })
    })
    context('if ITR is enabled and the exporter can not use gzip', () => {
      it('should request the API without gzip', (done) => {
        nock(url)
          .post('/api/v2/git/repository/search_commits')
          .reply(200, JSON.stringify({
            data: [],
          }))
          .post('/api/v2/git/repository/packfile')
          .reply(202, '')

        let requestHeaders = {}
        const scope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200, function () {
            requestHeaders = this.req.headers

            return JSON.stringify({
              meta: {
                correlation_id: '1234',
              },
              data: [{
                type: 'suite',
                attributes: {
                  suite: 'ci-visibility/test/ci-visibility-test.js',
                },
              }],
            })
          })
        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: {
            DD_CIVISIBILITY_ITR_ENABLED: true,
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          },
        })
        ciVisibilityExporter._libraryConfig = { isSuitesSkippingEnabled: true }
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._isGzipCompatible = false

        ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(skippableSuites, ['ci-visibility/test/ci-visibility-test.js'])
          assert.strictEqual(scope.isDone(), true)
          assert.notStrictEqual(requestHeaders['accept-encoding'], 'gzip')
          done()
        })
        ciVisibilityExporter.sendGitMetadata()
      })
    })
  })

  describe('export', () => {
    context('is not initialized', () => {
      it('should store traces in a buffer', () => {
        const trace = []
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter.export(trace)
        ciVisibilityExporter._export = sinon.spy()
        assertObjectContains(ciVisibilityExporter._traceBuffer, trace)
        sinon.assert.notCalled(ciVisibilityExporter._export)
      })
    })
    context('is initialized', () => {
      it('should export traces', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const trace = []
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._writer = writer
        ciVisibilityExporter.export(trace)
        assert.ok(
          !ciVisibilityExporter._traceBuffer.includes(trace),
          `Got: ${inspect(ciVisibilityExporter._traceBuffer)}`
        )
        sinon.assert.called(ciVisibilityExporter._writer.append)
      })
    })
    context('is initialized and can not use CI Vis protocol', () => {
      it('should not export session traces', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const trace = [{
          type: 'test_session_end',
        }]
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._writer = writer
        ciVisibilityExporter.export(trace)
        assert.ok(
          !ciVisibilityExporter._traceBuffer.includes(trace),
          `Got: ${inspect(ciVisibilityExporter._traceBuffer)}`
        )
        sinon.assert.notCalled(ciVisibilityExporter._writer.append)
      })

      for (const sessionEventType of ['test_suite_end', 'test_module_end', 'test_session_end']) {
        it(`should export test events from a trace containing ${sessionEventType}`, () => {
          const writer = {
            append: sinon.spy(),
            flush: sinon.spy(),
            setUrl: sinon.spy(),
          }
          const testEvent = { type: 'test' }
          const ciVisibilityExporter = new CiVisibilityExporter({ url })
          ciVisibilityExporter._isInitialized = true
          ciVisibilityExporter._writer = writer

          ciVisibilityExporter.export([testEvent, { type: sessionEventType }])

          sinon.assert.calledOnceWithExactly(writer.append, [testEvent])
        })
      }
    })
    context('is initialized and can use CI Vis protocol', () => {
      it('should export session traces', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const trace = [{
          type: 'test_session_end',
        }]
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._writer = writer
        ciVisibilityExporter._canUseCiVisProtocol = true
        ciVisibilityExporter.export(trace)
        assert.ok(
          !ciVisibilityExporter._traceBuffer.includes(trace),
          `Got: ${inspect(ciVisibilityExporter._traceBuffer)}`
        )
        sinon.assert.called(ciVisibilityExporter._writer.append)
      })

      it('defers an immediate session flush until the bounded final flush', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy((done) => done?.()),
          setUrl: sinon.spy(),
        }
        const ciVisibilityExporter = new CiVisibilityExporter({ url, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._writer = writer
        ciVisibilityExporter._canUseCiVisProtocol = true

        ciVisibilityExporter.export([{ type: 'test_session_end' }])

        sinon.assert.notCalled(writer.flush)
        ciVisibilityExporter.flush(() => {})
        sinon.assert.calledOnce(writer.flush)
        assert.strictEqual(typeof writer.flush.firstCall.args[1].deadline, 'number')
      })

      it('exports a suite trace without retaining it', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(done => done?.()),
          setUrl: sinon.spy(),
        }
        const ciVisibilityExporter = new CiVisibilityExporter({ url, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._writer = writer
        ciVisibilityExporter._canUseCiVisProtocol = true
        const testEvent = { type: 'test' }
        const suiteEvent = {
          type: 'test_suite_end',
          span_id: 'suite-span-id',
          error: 0,
          meta: { 'test.status': 'pass' },
          metrics: {},
        }

        ciVisibilityExporter.export([testEvent, suiteEvent])

        sinon.assert.calledOnceWithExactly(writer.append, [testEvent, suiteEvent])
      })
    })
  })

  describe('flush', () => {
    it('completes immediately when initialization is pending without buffered data', () => {
      const clock = sinon.useFakeTimers()
      try {
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        const timersBeforeFlush = clock.countTimers()
        const done = sinon.spy()

        ciVisibilityExporter.flush(done)

        sinon.assert.calledOnceWithExactly(done)
        assert.strictEqual(clock.countTimers(), timersBeforeFlush)
      } finally {
        clock.restore()
      }
    })

    for (const [payloadType, writerProperty, exportPayload] of [
      ['trace', '_writer', exporter => exporter.export([{ type: 'test' }])],
      ['coverage', '_coverageWriter', exporter => exporter.exportCoverage({})],
    ]) {
      it(`waits for exporter initialization with buffered ${payloadType}`, async () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy((done) => done()),
          setUrl: sinon.spy(),
        }
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        const done = sinon.spy()

        exportPayload(ciVisibilityExporter)
        ciVisibilityExporter.flush(done)
        sinon.assert.notCalled(done)

        ciVisibilityExporter[writerProperty] = writer
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        await Promise.resolve()

        sinon.assert.calledOnce(writer.flush)
        sinon.assert.calledOnceWithExactly(done, undefined)
        assert.strictEqual(typeof writer.flush.firstCall.args[1].deadline, 'number')
      })
    }

    it('starts a new final flush after more test data is exported', () => {
      const writer = {
        append: sinon.spy(),
        flush: sinon.spy((done) => done?.()),
        setUrl: sinon.spy(),
      }
      const ciVisibilityExporter = new CiVisibilityExporter({ url, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } })
      ciVisibilityExporter._isInitialized = true
      ciVisibilityExporter._canUseCiVisProtocol = true
      ciVisibilityExporter._writer = writer

      ciVisibilityExporter.flush(() => {})
      ciVisibilityExporter.export([{ type: 'test_session_end' }])
      ciVisibilityExporter.flush(() => {})

      sinon.assert.calledTwice(writer.flush)
    })

    it('does not coalesce new test data into an active final flush', () => {
      const flushCallbacks = []
      const writer = {
        append: sinon.spy(),
        flush: sinon.spy(done => flushCallbacks.push(done)),
        setUrl: sinon.spy(),
      }
      const ciVisibilityExporter = new CiVisibilityExporter({ url, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } })
      ciVisibilityExporter._isInitialized = true
      ciVisibilityExporter._canUseCiVisProtocol = true
      ciVisibilityExporter._writer = writer
      const firstDone = sinon.spy()
      const secondDone = sinon.spy()

      ciVisibilityExporter.flush(firstDone)
      ciVisibilityExporter.export([{ type: 'test_session_end' }])
      ciVisibilityExporter.flush(secondDone)

      sinon.assert.calledTwice(writer.flush)
      flushCallbacks[0]()
      sinon.assert.calledOnceWithExactly(firstDone, undefined)
      sinon.assert.notCalled(secondDone)
      flushCallbacks[1]()
      sinon.assert.calledOnceWithExactly(secondDone, undefined)
    })

    it('completes every coalesced final flush when a callback throws', () => {
      let flushWriter
      const callbackError = new Error('framework callback error')
      const logError = sinon.stub(ciVisibilityLog, 'error')
      const writer = {
        append: sinon.spy(),
        flush: sinon.spy(done => { flushWriter = done }),
        setUrl: sinon.spy(),
      }
      const ciVisibilityExporter = new CiVisibilityExporter({ url, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } })
      ciVisibilityExporter._isInitialized = true
      ciVisibilityExporter._canUseCiVisProtocol = true
      ciVisibilityExporter._writer = writer
      const firstDone = sinon.spy(() => { throw callbackError })
      const secondDone = sinon.spy()

      ciVisibilityExporter.flush(firstDone)
      ciVisibilityExporter.flush(secondDone)

      sinon.assert.calledOnce(writer.flush)
      flushWriter()
      sinon.assert.calledOnceWithExactly(firstDone, undefined)
      sinon.assert.calledOnceWithExactly(secondDone, undefined)
      sinon.assert.calledOnceWithExactly(
        logError,
        'Error completing Test Optimization flush callback',
        callbackError
      )
    })

    for (const trigger of ['final flush', 'beforeExit']) {
      for (const outcome of ['success', 'error', 'timeout']) {
        it(`flushes telemetry after ${trigger} data flush completes with ${outcome}`, () => {
          const clock = sinon.useFakeTimers()
          let completeTelemetry
          const flushTelemetry = sinon.stub(telemetry, 'flush')
          const waitForTelemetry = sinon.stub(telemetryRequest, 'waitForPendingRequests').callsFake(cb => {
            completeTelemetry = cb
          })
          const logError = sinon.stub(ciVisibilityLog, 'error')
          const beforeExitHandlers = globalThis[Symbol.for('dd-trace')].beforeExitHandlers
          let beforeExitHandler
          try {
            const exporter = new CiVisibilityExporter({ url })
            beforeExitHandler = [...beforeExitHandlers].at(-1)
            let completeWriter
            exporter._isInitialized = true
            exporter._writer = { flush: done => { completeWriter = done } }

            const onDone = sinon.spy()
            if (trigger === 'beforeExit') beforeExitHandler()
            else exporter.flush(onDone)
            sinon.assert.notCalled(flushTelemetry)
            sinon.assert.notCalled(waitForTelemetry)

            const error = outcome === 'error' ? new Error('Upload failed') : undefined
            if (outcome === 'timeout') clock.tick(FINAL_FLUSH_TIMEOUT + FINAL_FLUSH_FALLBACK_DELAY)
            else completeWriter(error)

            sinon.assert.calledOnceWithExactly(flushTelemetry)
            sinon.assert.calledOnce(waitForTelemetry)
            sinon.assert.callOrder(flushTelemetry, waitForTelemetry)
            assert.strictEqual(typeof completeTelemetry, 'function')
            if (trigger === 'final flush') sinon.assert.notCalled(onDone)

            completeTelemetry()
            if (trigger === 'final flush') {
              sinon.assert.calledOnce(onDone)
              if (outcome === 'success') assert.strictEqual(onDone.firstCall.args[0], undefined)
              else if (outcome === 'error') assert.strictEqual(onDone.firstCall.args[0], error)
              else assert.strictEqual(onDone.firstCall.args[0].code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')
            }

            if (outcome === 'success') {
              sinon.assert.notCalled(logError)
            } else {
              sinon.assert.calledOnce(logError)
              sinon.assert.callOrder(logError, flushTelemetry, waitForTelemetry)
              if (outcome === 'error') assert.strictEqual(logError.firstCall.args[1], error)
              else assert.strictEqual(logError.firstCall.args[1].code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')
            }
          } finally {
            beforeExitHandlers.delete(beforeExitHandler)
            clock.restore()
          }
        })
      }
    }

    it('bounds waiting for telemetry flush so a stalled telemetry endpoint cannot hang shutdown', () => {
      const clock = sinon.useFakeTimers()
      const flushTelemetry = sinon.stub(telemetry, 'flush')
      const waitForTelemetry = sinon.stub(telemetryRequest, 'waitForPendingRequests')
      try {
        const exporter = new CiVisibilityExporter({ url })
        exporter._isInitialized = true
        exporter._writer = { flush: done => done() }
        const onDone = sinon.spy()

        exporter.flush(onDone)
        sinon.assert.calledOnceWithExactly(flushTelemetry)
        sinon.assert.calledOnce(waitForTelemetry)
        sinon.assert.notCalled(onDone)

        clock.tick(TELEMETRY_FLUSH_TIMEOUT - 1)
        sinon.assert.notCalled(onDone)

        clock.tick(1)
        sinon.assert.calledOnceWithExactly(onDone, undefined)
      } finally {
        clock.restore()
      }
    })

    it('completes final flush if telemetry flush throws synchronously', () => {
      const telemetryError = new Error('Telemetry flush failed')
      const flushTelemetry = sinon.stub(telemetry, 'flush').throws(telemetryError)
      const waitForTelemetry = sinon.stub(telemetryRequest, 'waitForPendingRequests')
      const logError = sinon.stub(ciVisibilityLog, 'error')
      const exporter = new CiVisibilityExporter({ url })
      exporter._isInitialized = true
      exporter._writer = { flush: done => done() }
      const onDone = sinon.spy()

      exporter.flush(onDone)

      sinon.assert.calledOnce(flushTelemetry)
      sinon.assert.notCalled(waitForTelemetry)
      sinon.assert.calledOnceWithExactly(logError, 'Error flushing Test Optimization telemetry', telemetryError)
      sinon.assert.calledOnceWithExactly(onDone, undefined)
    })

    it('does not flush telemetry on non-final flushes without a callback', () => {
      const flushTelemetry = sinon.stub(telemetry, 'flush')
      const waitForTelemetry = sinon.stub(telemetryRequest, 'waitForPendingRequests')
      const exporter = new CiVisibilityExporter({ url })
      exporter._isInitialized = true
      exporter._writer = { flush: done => done() }

      exporter.flush()

      sinon.assert.notCalled(flushTelemetry)
      sinon.assert.notCalled(waitForTelemetry)
    })

    it('reuses an expired final flush when exporter initialization never completes', () => {
      const clock = sinon.useFakeTimers()
      const logError = sinon.stub(ciVisibilityLog, 'error')
      const beforeExitHandlers = globalThis[Symbol.for('dd-trace')].beforeExitHandlers
      let beforeExitHandler
      try {
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        beforeExitHandler = [...beforeExitHandlers].at(-1)
        const done = sinon.spy()

        ciVisibilityExporter.export([{ type: 'test' }])
        ciVisibilityExporter.flush(done)
        clock.tick(FINAL_FLUSH_TIMEOUT + FINAL_FLUSH_FALLBACK_DELAY)

        sinon.assert.calledOnce(done)
        const timeoutError = done.firstCall.args[0]
        assert.strictEqual(timeoutError.code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')

        const repeatedDone = sinon.spy()
        ciVisibilityExporter.flush(repeatedDone)
        sinon.assert.calledOnceWithExactly(repeatedDone, timeoutError)

        const timersBeforeExit = clock.countTimers()
        beforeExitHandler()
        assert.strictEqual(clock.countTimers(), timersBeforeExit)
        sinon.assert.calledOnce(logError)
      } finally {
        beforeExitHandlers.delete(beforeExitHandler)
        clock.restore()
      }
    })
  })

  describe('exportCoverage', () => {
    context('is not initialized', () => {
      it('should store coverages in a buffer', () => {
        const coverage = {}
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter.exportCoverage(coverage)
        ciVisibilityExporter._export = sinon.spy()
        assertObjectContains(ciVisibilityExporter._coverageBuffer, [coverage])
        sinon.assert.notCalled(ciVisibilityExporter._export)
      })
    })
    context('is initialized but can not use CI Vis protocol', () => {
      it('should not export coverages', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const coverage = {}
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._coverageWriter = writer
        ciVisibilityExporter.exportCoverage(coverage)
        assert.ok(
          !ciVisibilityExporter._coverageBuffer.includes(coverage),
          `Got: ${inspect(ciVisibilityExporter._coverageBuffer)}`
        )
        sinon.assert.notCalled(ciVisibilityExporter._coverageWriter.append)
      })
    })
    context('is initialized and can use CI Vis protocol', () => {
      it('should export coverages', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const coverage = {
          traceId: '1',
          spanId: '2',
          files: ['example.js'],
        }
        const ciVisibilityExporter = new CiVisibilityExporter({ url })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._coverageWriter = writer
        ciVisibilityExporter._canUseCiVisProtocol = true

        ciVisibilityExporter.exportCoverage(coverage)
        assert.ok(
          !ciVisibilityExporter._coverageBuffer.includes(coverage),
          `Got: ${inspect(ciVisibilityExporter._coverageBuffer)}`
        )
        sinon.assert.called(ciVisibilityExporter._coverageWriter.append)
      })
    })
  })

  describe('getKnownTests', () => {
    context('if known tests is disabled', () => {
      it('should resolve to undefined', (done) => {
        const knownTestsScope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200)

        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
        })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: false }

        ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(knownTests, undefined)
          assert.notStrictEqual(knownTestsScope.isDone(), true)
          done()
        })
      })
    })

    context('if known tests is enabled but can not use CI Visibility protocol', () => {
      it('should not request known tests', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200)

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(false)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }

        ciVisibilityExporter.getKnownTests({}, (err) => {
          assert.strictEqual(err, null)
          assert.notStrictEqual(scope.isDone(), true)
          done()
        })
      })
    })

    context('if known tests is enabled and can use CI Vis Protocol', () => {
      it('should request known tests', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                tests: {
                  jest: {
                    suite1: ['test1'],
                    suite2: ['test2'],
                  },
                },
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(knownTests, {
            jest: {
              suite1: ['test1'],
              suite2: ['test2'],
            },
          })
          assert.strictEqual(scope.isDone(), true)
          done()
        })
      })

      it('should return an error if the request fails', (done) => {
        // A 5xx triggers one jittered 5–7.5 s retry in the request helper, so the endpoint is
        // hit twice and the retry delay must collapse to 0 ms to stay under the mocha timeout.
        const realSetTimeout = setTimeout
        sinon.stub(global, 'setTimeout').callsFake((fn, delay, ...args) =>
          realSetTimeout(fn, delay > 100 ? 0 : delay, ...args))
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(500)
          .post('/api/v2/ci/libraries/tests')
          .reply(500)
        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter.getKnownTests({}, (err) => {
          assert.notStrictEqual(err, null)
          assert.strictEqual(scope.isDone(), true)
          done()
        })
      })

      it('should accept gzip if the exporter is gzip compatible', (done) => {
        let requestHeaders = {}
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200, function () {
            requestHeaders = this.req.headers

            return zlib.gzipSync(JSON.stringify({
              data: {
                attributes: {
                  tests: {
                    jest: {
                      suite1: ['test1'],
                      suite2: ['test2'],
                    },
                  },
                },
              },
            }))
          }, {
            'content-encoding': 'gzip',
          })

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter._isGzipCompatible = true
        ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(knownTests, {
            jest: {
              suite1: ['test1'],
              suite2: ['test2'],
            },
          })
          assert.strictEqual(scope.isDone(), true)
          assert.strictEqual(requestHeaders['accept-encoding'], 'gzip')
          done()
        })
      })

      it('should not accept gzip if the exporter is gzip incompatible', (done) => {
        let requestHeaders = {}
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200, function () {
            requestHeaders = this.req.headers

            return JSON.stringify({
              data: {
                attributes: {
                  tests: {
                    jest: {
                      suite1: ['test1'],
                      suite2: ['test2'],
                    },
                  },
                },
              },
            })
          })

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter._isGzipCompatible = false

        ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(knownTests, {
            jest: {
              suite1: ['test1'],
              suite2: ['test2'],
            },
          })
          assert.strictEqual(scope.isDone(), true)
          assert.notStrictEqual(requestHeaders['accept-encoding'], 'gzip')
          done()
        })
      })

      it('should handle paginated responses and merge tests across pages', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                tests: {
                  jest: {
                    suite1: ['test1'],
                  },
                },
                page_info: {
                  cursor: 'cursor_page2',
                  has_next: true,
                  size: 1,
                },
              },
            },
          }))
          .post('/api/v2/ci/libraries/tests')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                tests: {
                  jest: {
                    suite1: ['test2'],
                    suite2: ['test3'],
                  },
                },
                page_info: {
                  cursor: '',
                  has_next: false,
                  size: 2,
                },
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(knownTests, {
            jest: {
              suite1: ['test1', 'test2'],
              suite2: ['test3'],
            },
          })
          assert.strictEqual(scope.isDone(), true)
          done()
        })
      })

      it('should handle backward-compatible response without page_info', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                tests: {
                  jest: {
                    suite1: ['test1'],
                  },
                },
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
          assert.strictEqual(err, null)
          assert.deepStrictEqual(knownTests, {
            jest: {
              suite1: ['test1'],
            },
          })
          assert.strictEqual(scope.isDone(), true)
          done()
        })
      })

      it('should send page_info in request payload', (done) => {
        let firstRequestBody
        let secondRequestBody
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests', (body) => {
            firstRequestBody = body
            return true
          })
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                tests: { jest: { suite1: ['test1'] } },
                page_info: { cursor: 'abc123', has_next: true, size: 1 },
              },
            },
          }))
          .post('/api/v2/ci/libraries/tests', (body) => {
            secondRequestBody = body
            return true
          })
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                tests: { jest: { suite2: ['test2'] } },
                page_info: { cursor: '', has_next: false, size: 1 },
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter.getKnownTests({}, (err) => {
          assert.strictEqual(err, null)
          assert.strictEqual(scope.isDone(), true)
          // First request should have empty page_info
          assert.deepStrictEqual(firstRequestBody.data.attributes.page_info, {})
          // Second request should have page_state from cursor
          assert.deepStrictEqual(secondRequestBody.data.attributes.page_info, { page_state: 'abc123' })
          done()
        })
      })

      it('should return error when has_next is true but cursor is missing', (done) => {
        const scope = nock(url)
          .post('/api/v2/ci/libraries/tests')
          .reply(200, JSON.stringify({
            data: {
              attributes: {
                tests: { jest: { suite1: ['test1'] } },
                page_info: { has_next: true, size: 1 },
              },
            },
          }))

        const ciVisibilityExporter = new CiVisibilityExporter({ url })

        ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
        ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }
        ciVisibilityExporter.getKnownTests({}, (err) => {
          assert.notStrictEqual(err, null)
          assert.match(err.message, /has_next=true but no cursor/)
          assert.strictEqual(scope.isDone(), true)
          done()
        })
      })
    })
  })

  describe('exportDiLogs', () => {
    context('is not initialized', () => {
      it('should do nothing', () => {
        const log = { message: 'log' }
        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        ciVisibilityExporter.exportDiLogs(log)
        ciVisibilityExporter._export = sinon.spy()
        sinon.assert.notCalled(ciVisibilityExporter._export)
      })
    })

    context('is initialized but can not forward logs', () => {
      it('should do nothing', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const log = { message: 'log' }
        const ciVisibilityExporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._logsWriter = writer
        ciVisibilityExporter._canForwardLogs = false
        ciVisibilityExporter.exportDiLogs(log)
        sinon.assert.notCalled(ciVisibilityExporter._logsWriter.append)
      })
    })

    context('is initialized and can forward logs', () => {
      it('should export formatted logs', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const diLog = {
          message: 'log',
          ddtags: ['custom:value'],
          debugger: {
            snapshot: {
              id: '1234',
              timestamp: 1234567890,
              probe: {
                id: '54321',
                version: '1',
                location: {
                  file: 'example.js',
                  lines: ['1'],
                },
              },
              stack: [
                {
                  fileName: 'example.js',
                  function: 'sum',
                  lineNumber: 1,
                },
              ],
              language: 'javascript',
            },
          },
          dd: {
            trace_id: '12345',
            span_id: '67890',
          },
        }
        const ciVisibilityExporter = new CiVisibilityExporter({
          resource: {
            DD_ENV: 'ci',
            DD_VERSION: '1.0.0',
            DD_SERVICE: 'my-service',
          },
          url,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._logsWriter = writer
        ciVisibilityExporter._canForwardLogs = true
        ciVisibilityExporter.exportDiLogs(
          {
            'git.repository_url': 'https://github.com/datadog/dd-trace-js.git',
            'git.commit.sha': '1234',
          },
          diLog
        )
        sinon.assert.calledWith(ciVisibilityExporter._logsWriter.append, sinon.match({
          ...diLog,
          ddtags: [
            'custom:value',
            'env:ci',
            'version:1.0.0',
            `debugger_version:${tracerVersion}`,
            `host_name:${getHostname()}`,
            'git.commit.sha:1234',
            'git.repository_url:https://github.com/datadog/dd-trace-js.git',
          ].join(','),
          level: 'error',
          ddsource: 'dd_debugger',
          service: 'my-service',
          hostname: getHostname(),
          dd: {
            trace_id: '12345',
            span_id: '67890',
            service: 'my-service',
            env: 'ci',
            version: '1.0.0',
          },
        }))
      })

      it('preserves string log tags and starts generated tags without a separator', () => {
        const writer = {
          append: sinon.spy(),
          flush: sinon.spy(),
          setUrl: sinon.spy(),
        }
        const ciVisibilityExporter = new CiVisibilityExporter({
          resource: {},
          url,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._logsWriter = writer
        ciVisibilityExporter._canForwardLogs = true

        ciVisibilityExporter.exportDiLogs({}, { message: 'with tags', ddtags: 'custom:value' })
        ciVisibilityExporter.exportDiLogs({}, { message: 'without tags' })

        assert.strictEqual(
          writer.append.firstCall.args[0].ddtags,
          `custom:value,debugger_version:${tracerVersion},host_name:${getHostname()}`
        )
        assert.strictEqual(
          writer.append.secondCall.args[0].ddtags,
          `debugger_version:${tracerVersion},host_name:${getHostname()}`
        )
      })

      it('reports logs rejected by the encoder limit as dropped', () => {
        incrementCountMetric = sinon.spy()
        const writer = {
          append: sinon.stub().returns(false),
          flush: sinon.spy(),
        }
        const ciVisibilityExporter = new CiVisibilityExporter({
          flush: { DD_TRACE_FLUSH_INTERVAL: 0 },
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        ciVisibilityExporter._isInitialized = true
        ciVisibilityExporter._logsWriter = writer
        ciVisibilityExporter._canForwardLogs = true

        ciVisibilityExporter.exportDiLogs({}, { message: 'rejected log' })

        sinon.assert.calledOnceWithExactly(
          incrementCountMetric,
          'endpoint_payload.dropped',
          { endpoint: 'di_logs', statusCode: undefined, errorType: 'encoder_limit' }
        )
      })
    })
  })

  describe('uploadCoverageReport', () => {
    let warn

    beforeEach(() => {
      uploadCoverageReportRequest = sinon.stub().callsFake((_options, callback) => callback(null))
      warn = sinon.stub(ciVisibilityLog, 'warn')
    })

    function createExporter (flags) {
      const exporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_CODE_COVERAGE_FLAGS: flags },
      })
      exporter._codeCoverageReportUrl = url
      return exporter
    }

    /**
     * @param {CiVisibilityExporter} exporter
     * @param {(error: Error|null) => void} [callback]
     */
    function upload (exporter, callback = () => {}) {
      exporter.uploadCoverageReport({
        filePath: '/tmp/coverage.xml',
        fileDevice: 1n,
        fileInode: 9_007_199_254_740_993n,
        format: 'cobertura',
        testEnvironmentMetadata: { 'git.commit.sha': 'abc123' },
      }, callback)
    }

    it('forwards the discovered coverage report identity', () => {
      const exporter = createExporter()

      upload(exporter)

      assert.strictEqual(uploadCoverageReportRequest.firstCall.args[0].fileDevice, 1n)
      assert.strictEqual(uploadCoverageReportRequest.firstCall.args[0].fileInode, 9_007_199_254_740_993n)
    })

    it('reuses exactly 32 coverage report flags for every upload', () => {
      const flags = Array.from({ length: 32 }, (_, index) => `flag-${index}`)
      const exporter = createExporter(flags)
      const callback = sinon.spy()

      upload(exporter, callback)
      upload(exporter, callback)

      sinon.assert.calledTwice(uploadCoverageReportRequest)
      assert.deepStrictEqual(uploadCoverageReportRequest.firstCall.args[0].flags, flags)
      assert.strictEqual(
        uploadCoverageReportRequest.firstCall.args[0].flags,
        uploadCoverageReportRequest.secondCall.args[0].flags
      )
      sinon.assert.calledTwice(callback)
      sinon.assert.alwaysCalledWithExactly(callback, null)
      sinon.assert.notCalled(warn)
    })

    it('warns once, omits 33 coverage report flags, and continues every upload', () => {
      const flags = Array.from({ length: 33 }, (_, index) => `flag-${index}`)
      const exporter = createExporter(flags)
      const callback = sinon.spy()

      upload(exporter, callback)
      upload(exporter, callback)

      sinon.assert.calledOnceWithExactly(
        warn,
        'Maximum of %d coverage report flags allowed, but %d flags were provided. Omitting coverage report flags.',
        32,
        33
      )
      sinon.assert.calledTwice(uploadCoverageReportRequest)
      assert.strictEqual(uploadCoverageReportRequest.firstCall.args[0].flags, undefined)
      assert.strictEqual(uploadCoverageReportRequest.secondCall.args[0].flags, undefined)
      sinon.assert.calledTwice(callback)
      sinon.assert.alwaysCalledWithExactly(callback, null)
    })

    it('omits an empty coverage report flags array without warning', () => {
      const exporter = createExporter([])

      upload(exporter)

      sinon.assert.calledOnce(uploadCoverageReportRequest)
      assert.strictEqual(uploadCoverageReportRequest.firstCall.args[0].flags, undefined)
      sinon.assert.notCalled(warn)
    })
  })

  it('uses the parsed tracer config to gate media uploads', () => {
    const config = getConfig()
    const { testOptimization } = config
    const exporter = new CiVisibilityExporterBase(config)
    exporter._testScreenshotUploadUrl = url

    assert.strictEqual(exporter.canUploadTestScreenshots(), testOptimization.DD_TEST_FAILURE_SCREENSHOTS_ENABLED)
    assert.strictEqual(exporter.canUploadTestVideos(), testOptimization.DD_TEST_FAILURE_VIDEOS_ENABLED)
  })

  describe('canUploadTestScreenshots', () => {
    it('should return false when there is no upload URL', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
      })
      assert.strictEqual(ciVisibilityExporter.canUploadTestScreenshots(), false)
    })

    it('should return false when the URL is set but screenshots are disabled', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: false },
      })
      ciVisibilityExporter._testScreenshotUploadUrl = url
      assert.strictEqual(ciVisibilityExporter.canUploadTestScreenshots(), false)
    })

    it('should return true when the URL is set and screenshots are enabled', () => {
      const ciVisibilityExporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
      })
      ciVisibilityExporter._testScreenshotUploadUrl = url
      assert.strictEqual(ciVisibilityExporter.canUploadTestScreenshots(), true)
    })
  })

  describe('canUploadTestVideos', () => {
    it('can be disabled independently from screenshots', () => {
      const exporter = new CiVisibilityExporter({
        url,
        testOptimization: {
          DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true,
          DD_TEST_FAILURE_VIDEOS_ENABLED: false,
        },
      })
      exporter._testScreenshotUploadUrl = url

      assert.strictEqual(exporter.canUploadTestScreenshots(), true)
      assert.strictEqual(exporter.canUploadTestVideos(), false)
    })

    it('returns true when the upload URL is set and videos are enabled', () => {
      const exporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
      })
      exporter._testScreenshotUploadUrl = url

      assert.strictEqual(exporter.canUploadTestVideos(), true)
    })

    it('returns true when videos are sent through the Agent EVP proxy', () => {
      const exporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
      })
      exporter._testScreenshotUploadUrl = url
      exporter._isUsingEvpProxy = true

      assert.strictEqual(exporter.canUploadTestVideos(), true)
    })
  })

  describe('uploadTestSuiteVideo', () => {
    it('forwards the suite identity to the media request', () => {
      uploadTestSuiteVideoRequest = sinon.stub().yields(null)
      const exporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
      })
      exporter._testScreenshotUploadUrl = url
      const callback = sinon.spy()

      exporter.uploadTestSuiteVideo({
        filePath: '/tmp/spec.mp4',
        testSessionId: '123',
        testSuiteId: '456',
        idempotencyKey: '123:456:spec.mp4',
        capturedAtMs: 1,
      }, callback)

      const options = uploadTestSuiteVideoRequest.firstCall.args[0]
      assert.strictEqual(options.testSessionId, '123')
      assert.strictEqual(options.testSuiteId, '456')
      assert.strictEqual(options.url, url)
      sinon.assert.calledOnceWithExactly(callback, null)
    })

    it('allows a background video upload beyond the final flush timeout', () => {
      const clock = sinon.useFakeTimers()
      try {
        uploadTestSuiteVideoRequest = sinon.stub().callsFake((options, callback) => {
          options.signal.addEventListener('abort', () => callback(options.signal.reason), { once: true })
        })
        const exporter = new CiVisibilityExporter({
          url,
          testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
        })
        exporter._testScreenshotUploadUrl = url
        const callback = sinon.spy()
        const startedAt = Date.now()

        exporter.uploadTestSuiteVideo({
          filePath: '/tmp/spec.mp4',
          testSessionId: '123',
          testSuiteId: '456',
          idempotencyKey: '123:456:spec.mp4',
          capturedAtMs: 1,
        }, callback)

        const requestOptions = uploadTestSuiteVideoRequest.firstCall.args[0]
        assert.strictEqual(requestOptions.deadline, startedAt + (5 * FINAL_FLUSH_TIMEOUT))
        clock.tick(FINAL_FLUSH_TIMEOUT)
        assert.strictEqual(requestOptions.signal.aborted, false)
        sinon.assert.notCalled(callback)

        clock.tick(4 * FINAL_FLUSH_TIMEOUT)
        assert.strictEqual(requestOptions.signal.aborted, true)
        sinon.assert.calledOnce(callback)
      } finally {
        clock.restore()
      }
    })
  })

  describe('uploadTestScreenshot', () => {
    const screenshotOptions = {
      filePath: '/tmp/test-failed-1.png',
      traceId: '1',
      idempotencyKey: '1:test-failed-1.png',
      capturedAtMs: 1,
    }

    function createScreenshotExporter () {
      const exporter = new CiVisibilityExporter({
        url,
        testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
      })
      exporter._testScreenshotUploadUrl = url
      exporter._isInitialized = true
      exporter._canUseCiVisProtocol = true
      exporter._writer = { append: sinon.stub(), flush: sinon.stub().yields() }
      return exporter
    }

    it('bounds a pending media upload from its start', () => {
      const clock = sinon.useFakeTimers()
      try {
        uploadTestScreenshotRequest = sinon.stub().callsFake((options, callback) => {
          options.signal.addEventListener('abort', () => callback(options.signal.reason), { once: true })
        })
        const exporter = createScreenshotExporter()
        const screenshotCallback = sinon.spy()
        const startedAt = Date.now()

        exporter.uploadTestScreenshot(screenshotOptions, screenshotCallback)
        const requestOptions = uploadTestScreenshotRequest.firstCall.args[0]
        assert.strictEqual(requestOptions.deadline, startedAt + FINAL_FLUSH_TIMEOUT)
        assert.strictEqual(requestOptions.signal.aborted, false)
        clock.tick(FINAL_FLUSH_TIMEOUT - 1)
        sinon.assert.notCalled(screenshotCallback)

        clock.tick(1)
        assert.strictEqual(requestOptions.signal.aborted, true)
        sinon.assert.calledOnce(screenshotCallback)
        assert.strictEqual(screenshotCallback.firstCall.args[0].code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')
        sinon.assert.notCalled(exporter._writer.flush)

        uploadTestScreenshotRequest.firstCall.args[1]()
        sinon.assert.calledOnce(screenshotCallback)
      } finally {
        clock.restore()
      }
    })

    it('flushes writers while waiting for screenshot completion work', async () => {
      uploadTestScreenshotRequest = sinon.stub()
      const exporter = createScreenshotExporter()
      const completed = []
      const screenshotCallback = () => queueMicrotask(() => completed.push('screenshot'))
      const flushCallback = sinon.spy()

      exporter.flush(sinon.spy())
      exporter._writer.flush.resetHistory()
      exporter.uploadTestScreenshot(screenshotOptions, screenshotCallback)
      exporter.flush(flushCallback)

      sinon.assert.calledOnce(exporter._writer.flush)
      sinon.assert.notCalled(flushCallback)

      uploadTestScreenshotRequest.firstCall.args[1](null)
      await new Promise(resolve => queueMicrotask(resolve))

      assert.deepStrictEqual(completed, ['screenshot'])
      sinon.assert.calledOnceWithExactly(flushCallback, undefined)
    })

    it('forwards in-memory screenshot content', () => {
      uploadTestScreenshotRequest = sinon.stub()
      const exporter = createScreenshotExporter()
      const content = Buffer.from('webdriverio screenshot')

      exporter.uploadTestScreenshot({ ...screenshotOptions, filePath: undefined, content }, sinon.spy())

      assert.strictEqual(uploadTestScreenshotRequest.firstCall.args[0].content, content)
      assert.strictEqual(uploadTestScreenshotRequest.firstCall.args[0].filePath, undefined)
    })

    it('forwards caller cancellation and completes once', () => {
      uploadTestScreenshotRequest = sinon.stub()
      const exporter = createScreenshotExporter()
      const controller = new AbortController()
      const callback = sinon.spy()
      const error = new Error('framework stopped')

      exporter.uploadTestScreenshot({ ...screenshotOptions, signal: controller.signal }, callback)
      const requestSignal = uploadTestScreenshotRequest.firstCall.args[0].signal
      controller.abort(error)

      assert.strictEqual(requestSignal.aborted, true)
      sinon.assert.calledOnceWithExactly(callback, error)
      uploadTestScreenshotRequest.firstCall.args[1](error)
      sinon.assert.calledOnce(callback)
    })

    it('does not start an upload when the caller signal is already aborted', () => {
      uploadTestScreenshotRequest = sinon.stub()
      const exporter = createScreenshotExporter()
      const controller = new AbortController()
      const callback = sinon.spy()
      const error = new Error('framework stopped')
      controller.abort(error)

      exporter.uploadTestScreenshot({ ...screenshotOptions, signal: controller.signal }, callback)

      sinon.assert.notCalled(uploadTestScreenshotRequest)
      sinon.assert.calledOnceWithExactly(callback, error)
    })
  })

  describe('waitForGitHistoryRecovery', () => {
    it('resolves immediately when no git upload has been started', async () => {
      const exporter = new CiVisibilityExporter({ url, env: 'test' })
      await exporter.waitForGitHistoryRecovery()
    })

    it('resolves once history recovery settles without waiting for packfile upload', async () => {
      let finishUpload
      let triggerHistoryReady
      sendGitMetadataRequest = (_url, _evp, _repo, cb, _sha, _gitRoot, onHistoryReady) => {
        triggerHistoryReady = onHistoryReady
        finishUpload = cb
      }
      const exporter = new CiVisibilityExporter({
        url,
        env: 'test',
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })
      exporter._resolveCanUseCiVisProtocol(true)
      exporter.sendGitMetadata('https://github.com/example/repo.git', 'a'.repeat(40))

      let historySettled = false
      let uploadSettled = false
      const pendingHistory = exporter.waitForGitHistoryRecovery().then(() => {
        historySettled = true
      })
      const pendingUpload = exporter._gitUploadPromise.then(() => {
        uploadSettled = true
      })

      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(historySettled, false)

      triggerHistoryReady()
      await pendingHistory
      assert.strictEqual(historySettled, true)
      assert.strictEqual(uploadSettled, false)

      finishUpload(null)
      await pendingUpload
      assert.strictEqual(uploadSettled, true)
    })

    it('resolves when CI Visibility protocol is unavailable or upload settles with error', async () => {
      const exporter = new CiVisibilityExporter({
        url,
        env: 'test',
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })
      exporter.sendGitMetadata('https://github.com/example/repo.git', 'a'.repeat(40))
      exporter._resolveCanUseCiVisProtocol(false)
      await exporter.waitForGitHistoryRecovery()

      const failingExporter = new CiVisibilityExporter({
        url,
        env: 'test',
        testOptimization: { DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true },
      })
      failingExporter.sendGitMetadata('https://github.com/example/repo.git', 'a'.repeat(40))
      const pending = failingExporter.waitForGitHistoryRecovery()
      failingExporter._resolveGit(new Error('upload failed'))
      await pending
    })

    it('tracks Git upload readiness independently per checkout for require_git retries', async () => {
      const uploads = []
      sendGitMetadataRequest = (_url, _evp, repositoryUrl, cb, sha, gitRoot, onHistoryReady) => {
        uploads.push({ repositoryUrl, sha, gitRoot, cb, onHistoryReady })
      }
      const exporter = new CiVisibilityExporter({
        url,
        env: 'test',
        testOptimization: {
          DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          DD_CIVISIBILITY_ITR_ENABLED: true,
        },
      })
      exporter._resolveCanUseCiVisProtocol(true)

      const repoAConfig = {
        repositoryUrl: 'https://github.com/example/repo-a.git',
        sha: 'a'.repeat(40),
        gitRoot: '/tmp/repo-a',
      }
      const repoBConfig = {
        repositoryUrl: 'https://github.com/example/repo-b.git',
        sha: 'b'.repeat(40),
        gitRoot: '/tmp/repo-b',
        isAlternateCheckout: true,
      }

      const scopeA = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, { data: { attributes: { require_git: false, tests_skipping: true } } })

      const runAPromise = new Promise((resolve, reject) => {
        exporter.getLibraryConfiguration(repoAConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
      })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(uploads.length, 1)
      assert.strictEqual(uploads[0].repositoryUrl, repoAConfig.repositoryUrl)
      uploads[0].onHistoryReady()
      uploads[0].cb(null)
      await runAPromise
      assert.strictEqual(scopeA.isDone(), true)

      let repoBRetriedAfterUpload = false
      let repoBUploadDone = false
      const scopeB = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, { data: { attributes: { require_git: true, tests_skipping: false } } })
        .post('/api/v2/libraries/tests/services/setting', () => {
          repoBRetriedAfterUpload = repoBUploadDone
          return true
        })
        .reply(200, { data: { attributes: { require_git: false, tests_skipping: true } } })

      const runBPromise = new Promise((resolve, reject) => {
        exporter.getLibraryConfiguration(repoBConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
      })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(uploads.length, 2)
      assert.strictEqual(uploads[1].repositoryUrl, repoBConfig.repositoryUrl)
      assert.strictEqual(uploads[1].sha, repoBConfig.sha)
      assert.strictEqual(uploads[1].gitRoot, repoBConfig.gitRoot)

      let historyBSettled = false
      const historyBPromise = exporter.waitForGitHistoryRecovery(repoBConfig).then(() => {
        historyBSettled = true
      })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(historyBSettled, false)
      assert.strictEqual(repoBRetriedAfterUpload, false)

      uploads[1].onHistoryReady()
      await historyBPromise
      assert.strictEqual(historyBSettled, true)

      repoBUploadDone = true
      uploads[1].cb(null)
      const configB = await runBPromise
      assert.strictEqual(configB.isSuitesSkippingEnabled, true)
      assert.strictEqual(repoBRetriedAfterUpload, true)
      assert.strictEqual(scopeB.isDone(), true)
    })

    it('settles Git readiness for a second clone coalesced onto the same settings fetch', async () => {
      const getConfig = require('../../../src/config')
      const originalFsCache = getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
      getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = true
      try {
        const uploads = []
        sendGitMetadataRequest = (_url, _evp, repositoryUrl, cb, sha, gitRoot, onHistoryReady) => {
          uploads.push({ repositoryUrl, sha, gitRoot, cb, onHistoryReady })
        }
        const exporter = new CiVisibilityExporter({
          url,
          env: 'test',
          testOptimization: {
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
            DD_CIVISIBILITY_ITR_ENABLED: true,
          },
        })
        exporter._resolveCanUseCiVisProtocol(true)

        const sharedRepo = `https://github.com/example/shared-repo-${Date.now()}.git`
        const sharedSha = 'c'.repeat(40)
        const cloneAConfig = {
          repositoryUrl: sharedRepo,
          sha: sharedSha,
          branch: 'main',
          gitRoot: '/tmp/shared-clone-a',
        }
        const cloneBConfig = {
          repositoryUrl: sharedRepo,
          sha: sharedSha,
          branch: 'main',
          gitRoot: '/tmp/shared-clone-b',
          isAlternateCheckout: true,
        }

        const settingsScope = nock(url)
          .post('/api/v2/libraries/tests/services/setting')
          .delay(25)
          .reply(200, { data: { attributes: { require_git: false, tests_skipping: true } } })
        const skippableScope = nock(url)
          .post('/api/v2/ci/tests/skippable')
          .reply(200, {
            meta: { correlation_id: 'corr-shared' },
            data: [{ type: 'suite', attributes: { suite: 'shared-suite.test.js' } }],
          })

        const cfgAPromise = new Promise((resolve, reject) => {
          exporter.getLibraryConfiguration(cloneAConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
        })
        const cfgBPromise = new Promise((resolve, reject) => {
          exporter.getLibraryConfiguration(cloneBConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
        })

        const [cfgA, cfgB] = await Promise.all([cfgAPromise, cfgBPromise])
        assert.strictEqual(cfgA.isSuitesSkippingEnabled, true)
        assert.strictEqual(cfgB.isSuitesSkippingEnabled, true)
        assert.strictEqual(settingsScope.isDone(), true)
        // Both clones must have had Git upload started so neither hangs getSkippableSuites.
        assert.strictEqual(uploads.length, 2)
        assert.deepStrictEqual(
          uploads.map(u => u.gitRoot).sort(),
          ['/tmp/shared-clone-a', '/tmp/shared-clone-b']
        )

        const skipAPromise = new Promise((resolve, reject) => {
          exporter.getSkippableSuites(cloneAConfig, (err, suites) => err ? reject(err) : resolve(suites))
        })
        const skipBPromise = new Promise((resolve, reject) => {
          exporter.getSkippableSuites(cloneBConfig, (err, suites) => err ? reject(err) : resolve(suites))
        })

        for (const upload of uploads) {
          upload.onHistoryReady()
          upload.cb(null)
        }

        const [suitesA, suitesB] = await Promise.all([skipAPromise, skipBPromise])
        assert.deepStrictEqual(suitesA, ['shared-suite.test.js'])
        assert.deepStrictEqual(suitesB, ['shared-suite.test.js'])
        assert.strictEqual(skippableScope.isDone(), true)
      } finally {
        getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = originalFsCache
      }
    })

    it('retries failed Git uploads on a later settings fetch while sharing an in-flight upload', async () => {
      const uploads = []
      sendGitMetadataRequest = (_url, _evp, repositoryUrl, cb, sha, gitRoot, onHistoryReady) => {
        uploads.push({ repositoryUrl, sha, gitRoot, cb, onHistoryReady })
      }
      const exporter = new CiVisibilityExporter({
        url,
        env: 'test',
        testOptimization: {
          DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          DD_CIVISIBILITY_ITR_ENABLED: true,
        },
      })
      exporter._resolveCanUseCiVisProtocol(true)

      const checkoutConfig = {
        repositoryUrl: `https://github.com/example/retry-git-${Date.now()}.git`,
        sha: 'd'.repeat(40),
        branch: 'main',
        gitRoot: '/tmp/retry-git-checkout',
      }

      // First run: backend returns require_git and Git upload fails.
      const firstScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, { data: { attributes: { require_git: true, tests_skipping: false } } })

      const firstPromise = new Promise((resolve) => {
        exporter.getLibraryConfiguration(checkoutConfig, (err, cfg) => resolve({ err, cfg }))
      })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(uploads.length, 1)
      // Calling sendGitMetadata again while the upload is in flight must share the in-flight upload.
      exporter.sendGitMetadata(checkoutConfig.repositoryUrl, checkoutConfig.sha, checkoutConfig.gitRoot)
      assert.strictEqual(uploads.length, 1)

      const uploadErr = new Error('temporary git upload failure')
      uploads[0].onHistoryReady()
      uploads[0].cb(uploadErr)

      const firstResult = await firstPromise
      assert.strictEqual(firstResult.err, uploadErr)
      assert.strictEqual(firstScope.isDone(), true)

      // Second run on the same checkout/exporter after recovery: must retry the failed Git upload.
      const secondScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, { data: { attributes: { require_git: true, tests_skipping: false } } })
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, { data: { attributes: { require_git: false, tests_skipping: true } } })

      const secondPromise = new Promise((resolve, reject) => {
        exporter.getLibraryConfiguration(checkoutConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
      })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(uploads.length, 2)
      uploads[1].onHistoryReady()
      uploads[1].cb(null)

      const recoveredConfig = await secondPromise
      assert.strictEqual(recoveredConfig.requireGit, false)
      assert.strictEqual(recoveredConfig.isSuitesSkippingEnabled, true)
      assert.strictEqual(secondScope.isDone(), true)
    })

    it('does not restart a failed ERR_GIT_COMMIT_UNAVAILABLE upload within the same settings fetch', async () => {
      const uploads = []
      sendGitMetadataRequest = (_url, _evp, repositoryUrl, cb, sha, gitRoot, onHistoryReady) => {
        uploads.push({ repositoryUrl, sha, gitRoot, cb, onHistoryReady })
      }
      const exporter = new CiVisibilityExporter({
        url,
        env: 'test',
        testOptimization: {
          DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          DD_CIVISIBILITY_ITR_ENABLED: true,
        },
      })
      exporter._resolveCanUseCiVisProtocol(true)

      const checkoutConfig = {
        repositoryUrl: `https://github.com/example/single-upload-${Date.now()}.git`,
        sha: 'e'.repeat(40),
        branch: 'main',
        gitRoot: '/tmp/single-upload-checkout',
      }

      const settingsScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .delay(25)
        .reply(200, { data: { attributes: { require_git: false, tests_skipping: true } } })
      const skippableScope = nock(url)
        .post('/api/v2/ci/tests/skippable')
        .reply(200, {
          meta: { correlation_id: 'corr-unavailable' },
          data: [{ type: 'suite', attributes: { suite: 'fast-suite.test.js' } }],
        })

      const cfgPromise = new Promise((resolve, reject) => {
        exporter.getLibraryConfiguration(checkoutConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
      })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(uploads.length, 1)

      // Fail the upload with ERR_GIT_COMMIT_UNAVAILABLE before settings returns require_git: false.
      const unavailableErr = Object.assign(new Error('commit unavailable'), { code: 'ERR_GIT_COMMIT_UNAVAILABLE' })
      uploads[0].onHistoryReady()
      uploads[0].cb(unavailableErr)

      const cfg = await cfgPromise
      assert.strictEqual(cfg.requireGit, false)
      assert.strictEqual(cfg.isSuitesSkippingEnabled, true)
      assert.strictEqual(settingsScope.isDone(), true)
      // Must NOT have started a second Git upload during the same settings fetch.
      assert.strictEqual(uploads.length, 1)

      // Skippable suites must proceed immediately using the settled ERR_GIT_COMMIT_UNAVAILABLE state.
      const suites = await new Promise((resolve, reject) => {
        exporter.getSkippableSuites(checkoutConfig, (err, res) => err ? reject(err) : resolve(res))
      })
      assert.deepStrictEqual(suites, ['fast-suite.test.js'])
      assert.strictEqual(skippableScope.isDone(), true)
      assert.strictEqual(uploads.length, 1)

      // A subsequent settings fetch still retries the previously failed Git upload.
      const retryScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, { data: { attributes: { require_git: false, tests_skipping: true } } })
      const nextCfgPromise = new Promise((resolve, reject) => {
        exporter.getLibraryConfiguration(checkoutConfig, (err, nextCfg) => err ? reject(err) : resolve(nextCfg))
      })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(uploads.length, 2)
      uploads[1].onHistoryReady()
      uploads[1].cb(null)
      await nextCfgPromise
      assert.strictEqual(retryScope.isDone(), true)
    })
  })
})
