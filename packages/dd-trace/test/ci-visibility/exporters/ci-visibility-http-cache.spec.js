'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const nock = require('nock')
const proxyquire = require('proxyquire').noPreserveCache()

require('../../setup/core')

const getConfig = require('../../../src/config')
const CiVisibilityExporterBase = require('../../../src/ci-visibility/exporters/ci-visibility-exporter')
const {
  defaults: { 'agent.DD_AGENT_HOST': hostname, 'agent.DD_TRACE_AGENT_PORT': port },
} = require('../../../src/config/defaults')

const ALL_FEATURE_GATES_ENABLED = {
  DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED: true,
  DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: true,
  DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: true,
  DD_CIVISIBILITY_ITR_ENABLED: true,
  DD_TEST_FAILED_TEST_REPLAY_ENABLED: true,
  DD_TEST_MANAGEMENT_ENABLED: true,
}

const ITR_FEATURE_GATE_ENABLED = {
  DD_CIVISIBILITY_ITR_ENABLED: true,
}

const TEST_MANAGEMENT_FEATURE_GATE_ENABLED = {
  DD_TEST_MANAGEMENT_ENABLED: true,
}

function withTestOptimizationDefaults (Exporter) {
  return class CiVisibilityExporter extends Exporter {
    constructor (config = {}) {
      const { url, ...options } = config
      super({ agent: { DD_TRACE_AGENT_URL: url }, resource: {}, testOptimization: {}, ...options })
    }
  }
}

const CiVisibilityExporter = withTestOptimizationDefaults(CiVisibilityExporterBase)

const SETTINGS_RESPONSE = {
  data: {
    attributes: {
      code_coverage: true,
      tests_skipping: true,
      itr_enabled: true,
      require_git: true,
      early_flake_detection: {
        enabled: true,
        slow_test_retries: {
          '5s': 4,
        },
        faulty_session_threshold: 12,
      },
      flaky_test_retries_enabled: true,
      di_enabled: true,
      known_tests_enabled: true,
      test_management: {
        enabled: true,
        attempt_to_fix_retries: 8,
      },
      impacted_tests_enabled: true,
      coverage_report_upload_enabled: true,
    },
  },
}

const KNOWN_TESTS_RESPONSE = {
  data: {
    attributes: {
      tests: {
        jest: {
          'suite1.spec.js': ['test1'],
        },
      },
    },
  },
}

const SKIPPABLE_RESPONSE = {
  meta: {
    correlation_id: 'corr-123',
    coverage: {
      'src/file.js': 'gA==',
    },
  },
  data: [
    { type: 'suite', attributes: { suite: 'suite1.spec.js' } },
  ],
}

const TEST_MANAGEMENT_RESPONSE = {
  data: {
    attributes: {
      modules: {
        jest: {
          suites: {
            'suite1.spec.js': {
              tests: {
                test1: { properties: { disabled: true } },
              },
            },
          },
        },
      },
    },
  },
}

function writeCacheLayout (root, options = {}) {
  const {
    settings = SETTINGS_RESPONSE,
    knownTests = KNOWN_TESTS_RESPONSE,
    skippableTests = SKIPPABLE_RESPONSE,
    testManagement = TEST_MANAGEMENT_RESPONSE,
  } = options
  const httpCachePath = path.join(root, '.testoptimization', 'cache', 'http')
  fs.mkdirSync(httpCachePath, { recursive: true })
  fs.writeFileSync(path.join(root, '.testoptimization', 'manifest.txt'), '1\n')
  if (settings !== undefined) {
    fs.writeFileSync(path.join(httpCachePath, 'settings.json'), JSON.stringify(settings))
  }
  if (knownTests !== undefined) {
    fs.writeFileSync(path.join(httpCachePath, 'known_tests.json'), JSON.stringify(knownTests))
  }
  if (skippableTests !== undefined) {
    fs.writeFileSync(path.join(httpCachePath, 'skippable_tests.json'), JSON.stringify(skippableTests))
  }
  if (testManagement !== undefined) {
    fs.writeFileSync(path.join(httpCachePath, 'test_management.json'), JSON.stringify(testManagement))
  }
}

function loadCiVisibilityExporterWithGitUpload (sendGitMetadata) {
  const Exporter = proxyquire('../../../src/ci-visibility/exporters/ci-visibility-exporter', {
    './git/git_metadata': {
      sendGitMetadata,
    },
  })
  return withTestOptimizationDefaults(Exporter)
}

describe('CI Visibility Exporter Test Optimization HTTP cache', () => {
  const url = new URL(`http://${hostname}:${port}`)

  let previousCwd
  let previousSettingsCachePath
  let tmpRoot

  beforeEach(() => {
    previousCwd = process.cwd()
    previousSettingsCachePath = process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-exporter-http-cache-'))
    writeCacheLayout(tmpRoot)
    process.chdir(tmpRoot)
    delete process.env.DD_API_KEY
    delete process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
    getConfig().DD_API_KEY = undefined
    nock.cleanAll()
  })

  afterEach(() => {
    process.chdir(previousCwd)
    fs.rmSync(tmpRoot, { recursive: true, force: true })
    process.env.DD_API_KEY = '1'
    if (previousSettingsCachePath === undefined) {
      delete process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
    } else {
      process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = previousSettingsCachePath
    }
    getConfig().DD_API_KEY = '1'
    nock.cleanAll()
  })

  it('uses cached settings without an API key or settings HTTP request', (done) => {
    const settingsScope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, {})

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: ALL_FEATURE_GATES_ENABLED,
    })

    ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
      assert.strictEqual(err, null)
      assert.strictEqual(libraryConfig.requireGit, true)
      assert.strictEqual(libraryConfig.isCodeCoverageEnabled, true)
      assert.strictEqual(libraryConfig.isSuitesSkippingEnabled, true)
      assert.strictEqual(libraryConfig.isEarlyFlakeDetectionEnabled, true)
      assert.strictEqual(libraryConfig.isTestManagementEnabled, true)
      assert.strictEqual(libraryConfig.isImpactedTestsEnabled, true)
      assert.strictEqual(libraryConfig.isCoverageReportUploadEnabled, true)
      assert.strictEqual(settingsScope.isDone(), false)
      done()
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('writes cached settings to the nyc settings handoff cache', (done) => {
    const settingsCachePath = path.join(tmpRoot, 'nyc-settings.json')
    process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = settingsCachePath

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: ALL_FEATURE_GATES_ENABLED,
    })

    ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
      try {
        assert.strictEqual(err, null)
        assert.strictEqual(libraryConfig.isCoverageReportUploadEnabled, true)

        const cachedSettings = JSON.parse(fs.readFileSync(settingsCachePath, 'utf8'))
        assert.strictEqual(cachedSettings.isCoverageReportUploadEnabled, true)
        assert.strictEqual(cachedSettings.isCodeCoverageEnabled, true)
        assert.strictEqual(cachedSettings.requireGit, true)
        done()
      } catch (err) {
        done(err)
      }
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('falls back to live settings when cached settings are missing', (done) => {
    fs.rmSync(path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'settings.json'))
    const liveSettingsResponse = JSON.parse(JSON.stringify(SETTINGS_RESPONSE))
    liveSettingsResponse.data.attributes.require_git = false
    getConfig().DD_API_KEY = '1'

    const settingsScope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(liveSettingsResponse))

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: ALL_FEATURE_GATES_ENABLED,
    })

    ciVisibilityExporter.getLibraryConfiguration({
      repositoryUrl: 'https://github.com/example/repo',
    }, (err, libraryConfig) => {
      assert.strictEqual(err, null)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(libraryConfig.isCodeCoverageEnabled, true)
      assert.strictEqual(libraryConfig.isSuitesSkippingEnabled, true)
      assert.strictEqual(libraryConfig.isEarlyFlakeDetectionEnabled, true)
      assert.strictEqual(libraryConfig.isKnownTestsEnabled, true)
      assert.strictEqual(libraryConfig.isTestManagementEnabled, true)
      assert.strictEqual(libraryConfig.isImpactedTestsEnabled, true)
      assert.strictEqual(libraryConfig.isCoverageReportUploadEnabled, true)
      assert.strictEqual(settingsScope.isDone(), true)
      done()
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('falls back to live settings when cached settings are missing required attributes', (done) => {
    fs.writeFileSync(
      path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'settings.json'),
      JSON.stringify({ data: { attributes: { itr_enabled: true } } })
    )
    const liveSettingsResponse = JSON.parse(JSON.stringify(SETTINGS_RESPONSE))
    liveSettingsResponse.data.attributes.require_git = false
    getConfig().DD_API_KEY = '1'

    const settingsScope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(liveSettingsResponse))

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: ALL_FEATURE_GATES_ENABLED,
    })

    ciVisibilityExporter.getLibraryConfiguration({
      repositoryUrl: 'https://github.com/example/repo',
    }, (err, libraryConfig) => {
      assert.strictEqual(err, null)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(libraryConfig.isCodeCoverageEnabled, true)
      assert.strictEqual(libraryConfig.isSuitesSkippingEnabled, true)
      assert.strictEqual(libraryConfig.isEarlyFlakeDetectionEnabled, true)
      assert.strictEqual(libraryConfig.isKnownTestsEnabled, true)
      assert.strictEqual(libraryConfig.isTestManagementEnabled, true)
      assert.strictEqual(libraryConfig.isImpactedTestsEnabled, true)
      assert.strictEqual(libraryConfig.isCoverageReportUploadEnabled, true)
      assert.strictEqual(settingsScope.isDone(), true)
      done()
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('skips git metadata upload after cached settings are read', (done) => {
    const gitScope = nock(url)
      .post('/api/v2/git/repository/search_commits')
      .reply(200, { data: [] })

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: {
        DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
        DD_CIVISIBILITY_ITR_ENABLED: true,
      },
    })

    ciVisibilityExporter.getLibraryConfiguration({}, (err, libraryConfig) => {
      assert.strictEqual(err, null)
      assert.strictEqual(libraryConfig.requireGit, true)
      ciVisibilityExporter._gitUploadPromise.then((gitUploadError) => {
        assert.strictEqual(gitUploadError, undefined)
        assert.strictEqual(gitScope.isDone(), false)
        done()
      })
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('uploads git metadata before retrying live settings when cached settings are malformed', (done) => {
    fs.writeFileSync(path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'settings.json'), '{invalid json')
    getConfig().DD_API_KEY = '1'

    const firstLiveSettingsResponse = JSON.parse(JSON.stringify(SETTINGS_RESPONSE))
    firstLiveSettingsResponse.data.attributes.require_git = true
    const finalLiveSettingsResponse = JSON.parse(JSON.stringify(SETTINGS_RESPONSE))
    finalLiveSettingsResponse.data.attributes.require_git = false

    let gitUploadCalls = 0
    let hasUploadedGit = false
    let uploadedRepositoryUrl
    let secondSettingsRequestSawGitUploaded = false
    const GitUploadingCiVisibilityExporter = loadCiVisibilityExporterWithGitUpload(
      (_url, _options, repositoryUrl, callback) => {
        gitUploadCalls++
        uploadedRepositoryUrl = repositoryUrl
        setImmediate(() => {
          hasUploadedGit = true
          callback()
        })
      })

    const settingsScope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(firstLiveSettingsResponse))
      .post('/api/v2/libraries/tests/services/setting', () => {
        secondSettingsRequestSawGitUploaded = hasUploadedGit
        return true
      })
      .reply(200, JSON.stringify(finalLiveSettingsResponse))

    const ciVisibilityExporter = new GitUploadingCiVisibilityExporter({
      url,
      testOptimization: {
        ...ALL_FEATURE_GATES_ENABLED,
        DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
      },
    })

    ciVisibilityExporter.getLibraryConfiguration({
      repositoryUrl: 'https://github.com/example/repo',
    }, (err, libraryConfig) => {
      assert.strictEqual(err, null)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(gitUploadCalls, 1)
      assert.strictEqual(uploadedRepositoryUrl, 'https://github.com/example/repo')
      assert.strictEqual(secondSettingsRequestSawGitUploaded, true)
      assert.strictEqual(settingsScope.isDone(), true)
      done()
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('uses cached known tests without an API key or known-tests HTTP request', (done) => {
    const knownTestsScope = nock(url)
      .post('/api/v2/ci/libraries/tests')
      .reply(200, {})

    const ciVisibilityExporter = new CiVisibilityExporter({ url })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }

    ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(knownTests, KNOWN_TESTS_RESPONSE.data.attributes.tests)
      assert.strictEqual(knownTestsScope.isDone(), false)
      done()
    })
  })

  it('falls back to live known tests when cached known tests are missing', (done) => {
    fs.rmSync(path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'known_tests.json'))
    getConfig().DD_API_KEY = '1'
    const knownTestsScope = nock(url)
      .post('/api/v2/ci/libraries/tests')
      .reply(200, JSON.stringify(KNOWN_TESTS_RESPONSE))

    const ciVisibilityExporter = new CiVisibilityExporter({ url })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }

    ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(knownTests, KNOWN_TESTS_RESPONSE.data.attributes.tests)
      assert.strictEqual(knownTestsScope.isDone(), true)
      done()
    })
  })

  it('falls back to live known tests when cached known tests are malformed', (done) => {
    fs.writeFileSync(
      path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'known_tests.json'),
      JSON.stringify({ data: { attributes: {} } })
    )
    getConfig().DD_API_KEY = '1'
    const knownTestsScope = nock(url)
      .post('/api/v2/ci/libraries/tests')
      .reply(200, JSON.stringify(KNOWN_TESTS_RESPONSE))

    const ciVisibilityExporter = new CiVisibilityExporter({ url })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isKnownTestsEnabled: true }

    ciVisibilityExporter.getKnownTests({}, (err, knownTests) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(knownTests, KNOWN_TESTS_RESPONSE.data.attributes.tests)
      assert.strictEqual(knownTestsScope.isDone(), true)
      done()
    })
  })

  it('uses cached skippable tests without waiting on git upload', (done) => {
    const skippableScope = nock(url)
      .post('/api/v2/ci/tests/skippable')
      .reply(200, {})

    const ciVisibilityExporter = new CiVisibilityExporter({ url, testOptimization: ITR_FEATURE_GATE_ENABLED })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isSuitesSkippingEnabled: true }

    ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites, correlationId, coverage) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(skippableSuites, ['suite1.spec.js'])
      assert.strictEqual(correlationId, 'corr-123')
      assert.deepStrictEqual(coverage, { 'src/file.js': 'gA==' })
      assert.strictEqual(skippableScope.isDone(), false)
      done()
    })
  })

  it('keeps cached skippable tests with missing line coverage when line coverage is unsupported', (done) => {
    writeCacheLayout(tmpRoot, {
      skippableTests: {
        ...SKIPPABLE_RESPONSE,
        data: [{
          type: 'suite',
          attributes: {
            suite: 'suite1.spec.js',
            _is_missing_line_code_coverage: true,
          },
        }],
      },
    })
    const ciVisibilityExporter = new CiVisibilityExporter({ url, testOptimization: ITR_FEATURE_GATE_ENABLED })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isSuitesSkippingEnabled: true }

    ciVisibilityExporter.getSkippableSuites({
      isCoverageReportUploadEnabled: true,
      isLineCoverageSupported: false,
    }, (err, skippableSuites) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(skippableSuites, ['suite1.spec.js'])
      done()
    })
  })

  it('falls back to live skippable tests when cached skippable tests are missing', (done) => {
    fs.rmSync(path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'skippable_tests.json'))
    getConfig().DD_API_KEY = '1'
    let gitUploadCalls = 0
    let hasUploadedGit = false
    let uploadedRepositoryUrl
    let skippableRequestSawGitUploaded = false
    const GitUploadingCiVisibilityExporter = loadCiVisibilityExporterWithGitUpload(
      (_url, _options, repositoryUrl, callback) => {
        gitUploadCalls++
        uploadedRepositoryUrl = repositoryUrl
        setImmediate(() => {
          hasUploadedGit = true
          callback()
        })
      })
    const skippableScope = nock(url)
      .post('/api/v2/ci/tests/skippable', () => {
        skippableRequestSawGitUploaded = hasUploadedGit
        return true
      })
      .reply(200, JSON.stringify(SKIPPABLE_RESPONSE))

    const ciVisibilityExporter = new GitUploadingCiVisibilityExporter({
      url,
      testOptimization: {
        DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
        DD_CIVISIBILITY_ITR_ENABLED: true,
      },
    })
    ciVisibilityExporter.getLibraryConfiguration({
      repositoryUrl: 'https://github.com/example/repo',
    }, (settingsErr) => {
      assert.strictEqual(settingsErr, null)
      ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites, correlationId, coverage) => {
        assert.strictEqual(err, null)
        assert.deepStrictEqual(skippableSuites, ['suite1.spec.js'])
        assert.strictEqual(correlationId, 'corr-123')
        assert.deepStrictEqual(coverage, { 'src/file.js': 'gA==' })
        assert.strictEqual(gitUploadCalls, 1)
        assert.strictEqual(uploadedRepositoryUrl, 'https://github.com/example/repo')
        assert.strictEqual(skippableRequestSawGitUploaded, true)
        assert.strictEqual(skippableScope.isDone(), true)
        done()
      })
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('falls back to live skippable tests when cached skippable tests are malformed', (done) => {
    fs.writeFileSync(
      path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'skippable_tests.json'),
      JSON.stringify({ data: [{ type: 'suite', attributes: {} }] })
    )
    getConfig().DD_API_KEY = '1'
    let gitUploadCalls = 0
    let hasUploadedGit = false
    let uploadedRepositoryUrl
    let skippableRequestSawGitUploaded = false
    const GitUploadingCiVisibilityExporter = loadCiVisibilityExporterWithGitUpload(
      (_url, _options, repositoryUrl, callback) => {
        gitUploadCalls++
        uploadedRepositoryUrl = repositoryUrl
        setImmediate(() => {
          hasUploadedGit = true
          callback()
        })
      })
    const skippableScope = nock(url)
      .post('/api/v2/ci/tests/skippable', () => {
        skippableRequestSawGitUploaded = hasUploadedGit
        return true
      })
      .reply(200, JSON.stringify(SKIPPABLE_RESPONSE))

    const ciVisibilityExporter = new GitUploadingCiVisibilityExporter({
      url,
      testOptimization: {
        DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
        DD_CIVISIBILITY_ITR_ENABLED: true,
      },
    })
    ciVisibilityExporter.getLibraryConfiguration({
      repositoryUrl: 'https://github.com/example/repo',
    }, (settingsErr) => {
      assert.strictEqual(settingsErr, null)
      ciVisibilityExporter.getSkippableSuites({}, (err, skippableSuites, correlationId, coverage) => {
        assert.strictEqual(err, null)
        assert.deepStrictEqual(skippableSuites, ['suite1.spec.js'])
        assert.strictEqual(correlationId, 'corr-123')
        assert.deepStrictEqual(coverage, { 'src/file.js': 'gA==' })
        assert.strictEqual(gitUploadCalls, 1)
        assert.strictEqual(uploadedRepositoryUrl, 'https://github.com/example/repo')
        assert.strictEqual(skippableRequestSawGitUploaded, true)
        assert.strictEqual(skippableScope.isDone(), true)
        done()
      })
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
  })

  it('uses cached test management tests without an API key or test-management HTTP request', (done) => {
    const testManagementScope = nock(url)
      .post('/api/v2/test/libraries/test-management/tests')
      .reply(200, {})

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: TEST_MANAGEMENT_FEATURE_GATE_ENABLED,
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isTestManagementEnabled: true }

    ciVisibilityExporter.getTestManagementTests({}, (err, tests) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(tests, TEST_MANAGEMENT_RESPONSE.data.attributes.modules)
      assert.strictEqual(testManagementScope.isDone(), false)
      done()
    })
  })

  it('falls back to live test management tests when cached test management tests are malformed', (done) => {
    fs.writeFileSync(
      path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'test_management.json'),
      JSON.stringify({ data: { attributes: {} } })
    )
    getConfig().DD_API_KEY = '1'
    const testManagementScope = nock(url)
      .post('/api/v2/test/libraries/test-management/tests')
      .reply(200, JSON.stringify(TEST_MANAGEMENT_RESPONSE))

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: TEST_MANAGEMENT_FEATURE_GATE_ENABLED,
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isTestManagementEnabled: true }

    ciVisibilityExporter.getTestManagementTests({}, (err, tests) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(tests, TEST_MANAGEMENT_RESPONSE.data.attributes.modules)
      assert.strictEqual(testManagementScope.isDone(), true)
      done()
    })
  })

  it('falls back to live test management tests when cached test management tests are missing', (done) => {
    fs.rmSync(path.join(tmpRoot, '.testoptimization', 'cache', 'http', 'test_management.json'))
    getConfig().DD_API_KEY = '1'
    const testManagementScope = nock(url)
      .post('/api/v2/test/libraries/test-management/tests')
      .reply(200, JSON.stringify(TEST_MANAGEMENT_RESPONSE))

    const ciVisibilityExporter = new CiVisibilityExporter({
      url,
      testOptimization: TEST_MANAGEMENT_FEATURE_GATE_ENABLED,
    })
    ciVisibilityExporter._resolveCanUseCiVisProtocol(true)
    ciVisibilityExporter._libraryConfig = { isTestManagementEnabled: true }

    ciVisibilityExporter.getTestManagementTests({}, (err, tests) => {
      assert.strictEqual(err, null)
      assert.deepStrictEqual(tests, TEST_MANAGEMENT_RESPONSE.data.attributes.modules)
      assert.strictEqual(testManagementScope.isDone(), true)
      done()
    })
  })

  it('scopes HTTP cache reads to the requested checkout and fetches live data for a different checkout', async () => {
    getConfig().DD_API_KEY = '1'
    const otherSettingsResponse = {
      data: {
        attributes: {
          code_coverage: false,
          tests_skipping: true,
          itr_enabled: true,
          require_git: false,
          early_flake_detection: { enabled: false },
          flaky_test_retries_enabled: false,
          di_enabled: false,
          known_tests_enabled: true,
          test_management: { enabled: true, attempt_to_fix_retries: 0 },
          impacted_tests_enabled: false,
          coverage_report_upload_enabled: false,
        },
      },
    }
    const otherSkippableResponse = {
      meta: { correlation_id: 'corr-other' },
      data: [{ type: 'suite', attributes: { suite: 'other-suite.spec.js' } }],
    }
    const otherKnownTestsResponse = {
      data: { attributes: { tests: { rstest: { 'other-suite.spec.js': ['otherTest'] } } } },
    }
    const otherTmResponse = {
      data: {
        attributes: {
          modules: {
            rstest: {
              suites: {
                'other-suite.spec.js': {
                  tests: { otherTest: { properties: { quarantined: true } } },
                },
              },
            },
          },
        },
      },
    }

    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(otherSettingsResponse))
      .post('/api/v2/ci/tests/skippable')
      .reply(200, JSON.stringify(otherSkippableResponse))
      .post('/api/v2/ci/libraries/tests')
      .reply(200, JSON.stringify(otherKnownTestsResponse))
      .post('/api/v2/test/libraries/test-management/tests')
      .reply(200, JSON.stringify(otherTmResponse))

    const GitUploadingExporter = loadCiVisibilityExporterWithGitUpload((_url, _opts, _repo, cb) => cb())
    const exporter = new GitUploadingExporter({
      url,
      testOptimization: {
        ...ALL_FEATURE_GATES_ENABLED,
        DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
      },
    })
    exporter._resolveCanUseCiVisProtocol(true)

    const hostConfig = {
      repositoryUrl: 'https://github.com/example/host-repo.git',
      sha: 'a'.repeat(40),
      gitRoot: tmpRoot,
    }
    const hostSettings = await new Promise((resolve, reject) => {
      exporter.getLibraryConfiguration(hostConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
    })
    assert.strictEqual(hostSettings.isCodeCoverageEnabled, true)

    const otherConfig = {
      repositoryUrl: 'https://github.com/example/other-repo.git',
      sha: 'b'.repeat(40),
      gitRoot: path.join(os.tmpdir(), 'dd-other-checkout'),
      isAlternateCheckout: true,
    }
    const otherSettings = await new Promise((resolve, reject) => {
      exporter.getLibraryConfiguration(otherConfig, (err, cfg) => err ? reject(err) : resolve(cfg))
    })
    assert.strictEqual(otherSettings.isCodeCoverageEnabled, false)

    const { skippableSuites, correlationId } = await new Promise((resolve, reject) => {
      exporter.getSkippableSuites(otherConfig, (err, suites, corr) => {
        if (err) reject(err)
        else resolve({ skippableSuites: suites, correlationId: corr })
      })
    })
    assert.deepStrictEqual(skippableSuites, ['other-suite.spec.js'])
    assert.strictEqual(correlationId, 'corr-other')

    const knownTests = await new Promise((resolve, reject) => {
      exporter.getKnownTests(otherConfig, (err, res) => err ? reject(err) : resolve(res))
    })
    assert.deepStrictEqual(knownTests, { rstest: { 'other-suite.spec.js': ['otherTest'] } })

    const tmTests = await new Promise((resolve, reject) => {
      exporter.getTestManagementTests(otherConfig, (err, res) => err ? reject(err) : resolve(res))
    })
    assert.deepStrictEqual(tmTests, otherTmResponse.data.attributes.modules)
    assert.strictEqual(scope.isDone(), true)
  })

  it('matches symlinked gitRoot paths against the canonicalized HTTP cache cwd', async () => {
    const symlinkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-exporter-http-cache-link-'))
    const symlinkRoot = path.join(symlinkParent, 'repo-link')
    try {
      try {
        fs.symlinkSync(tmpRoot, symlinkRoot, 'dir')
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES')) return
        throw err
      }

      const settingsScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(500, {})

      const exporter = new CiVisibilityExporter({
        url,
        testOptimization: ALL_FEATURE_GATES_ENABLED,
      })
      exporter._resolveCanUseCiVisProtocol(true)

      const resolved = await new Promise((resolve, reject) => {
        exporter.getLibraryConfiguration({
          repositoryUrl: 'https://github.com/example/host-repo.git',
          sha: 'a'.repeat(40),
          gitRoot: symlinkRoot,
        }, (err, cfg) => err ? reject(err) : resolve(cfg))
      })
      assert.strictEqual(resolved.isCodeCoverageEnabled, true)
      assert.strictEqual(settingsScope.isDone(), false)
    } finally {
      fs.rmSync(symlinkParent, { recursive: true, force: true })
    }
  })
})
