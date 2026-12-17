'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const nock = require('nock')
const sinon = require('sinon')

require('../../../../dd-trace/test/setup/core')
const getConfig = require('../../../src/config')
const {
  defaults: { 'agent.DD_AGENT_HOST': hostname, 'agent.DD_TRACE_AGENT_PORT': port },
} = require('../../../src/config/defaults')
const { parseLibraryConfigurationResponse } =
  require('../../../src/ci-visibility/requests/get-library-configuration')
const { buildCacheKey, getCachePath, getLockPath, withCache } =
  require('../../../src/ci-visibility/requests/fs-cache')
const CiVisibilityExporter =
  require('../../../src/ci-visibility/exporters/ci-visibility-exporter')
const buildSettingsCacheKey = require('../../../src/ci-visibility/exporters/settings-cache-key')

const url = new URL(`http://${hostname}:${port}`)
const SETTINGS_CACHE_TTL_MS = 5 * 60 * 1000

const TEST_CONFIGURATION = {
  repositoryUrl: 'git@github.com:Datadog/dd-trace-js.git',
  sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
  branch: 'main',
  testLevel: 'suite',
  osPlatform: 'darwin',
  osVersion: '22.0',
  osArchitecture: 'arm64',
  runtimeName: 'nodejs',
  runtimeVersion: '18.0.0',
}

const SETTINGS_NO_GIT = {
  data: {
    attributes: {
      itr_enabled: true,
      require_git: false,
      code_coverage: true,
      tests_skipping: true,
      known_tests_enabled: false,
    },
  },
}

const SETTINGS_REQUIRE_GIT = {
  data: {
    attributes: {
      itr_enabled: true,
      require_git: true,
      code_coverage: true,
      tests_skipping: true,
      known_tests_enabled: false,
      // Phase 1 disables coverage report upload; phase 2 enables it. nyc reads
      // this field off the settings handoff file, so the final file must hold
      // the phase-2 value, never the transient phase-1 value.
      coverage_report_upload_enabled: false,
    },
  },
}

const SETTINGS_FINAL_AFTER_GIT = {
  data: {
    attributes: {
      itr_enabled: true,
      require_git: false,
      code_coverage: true,
      tests_skipping: true,
      known_tests_enabled: false,
      coverage_report_upload_enabled: true,
    },
  },
}

const SETTINGS_NO_SKIPPING = {
  data: {
    attributes: {
      itr_enabled: true,
      require_git: false,
      code_coverage: false,
      tests_skipping: false,
      known_tests_enabled: false,
    },
  },
}

function cacheKeyForConfiguration (exporter, testConfiguration) {
  const configuration = exporter.getRequestConfiguration(testConfiguration)
  return buildSettingsCacheKey(configuration)
}

function cleanup (exporter, testConfiguration) {
  const key = cacheKeyForConfiguration(exporter, testConfiguration)
  try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
  try { fs.unlinkSync(getLockPath(key)) } catch { /* ignore */ }
}

function makeExporter (testOptimization, exporterUrl = url) {
  return new CiVisibilityExporter({
    agent: { DD_TRACE_AGENT_URL: exporterUrl },
    resource: { DD_ENV: 'test', DD_SERVICE: 'dd-trace-js' },
    testOptimization,
  })
}

function requestLibraryConfiguration (exporter) {
  return new Promise((resolve, reject) => {
    exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, libraryConfig) => {
      if (err) return reject(err)
      resolve(libraryConfig)
    })
  })
}

describe('ci-visibility settings filesystem cache', () => {
  let originalApiKey
  let originalEnvApiKey
  let originalEnvFsCache
  let originalFsCache
  let originalSettingsCachePath
  let originalForceCoverage
  let originalForceTestSkipping
  let originalCoverageReportUpload
  let settingsCacheDir
  let settingsCachePath

  beforeEach(() => {
    originalApiKey = getConfig().DD_API_KEY
    originalEnvApiKey = process.env.DD_API_KEY
    originalEnvFsCache = process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
    originalFsCache = getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
    originalSettingsCachePath = process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
    originalForceCoverage = getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE
    originalForceTestSkipping = getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_TEST_SKIPPING
    originalCoverageReportUpload =
      getConfig().testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED
    getConfig().DD_API_KEY = '1'
    getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE = false
    getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_TEST_SKIPPING = false
    getConfig().testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED = true

    process.env.DD_API_KEY = '1'

    process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = 'true'
    getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = true
    settingsCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-js-settings-handoff-'))
    settingsCachePath = path.join(settingsCacheDir, 'nyc-settings.json')
    process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = settingsCachePath
    nock.cleanAll()
  })

  afterEach(() => {
    getConfig().DD_API_KEY = originalApiKey
    getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = originalFsCache
    getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE = originalForceCoverage
    getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_TEST_SKIPPING = originalForceTestSkipping
    getConfig().testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED =
      originalCoverageReportUpload
    if (originalSettingsCachePath === undefined) {
      delete process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
    } else {
      process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = originalSettingsCachePath
    }

    if (originalEnvApiKey === undefined) {
      delete process.env.DD_API_KEY
    } else {
      process.env.DD_API_KEY = originalEnvApiKey
    }
    if (originalEnvFsCache === undefined) {
      delete process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
    } else {
      process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = originalEnvFsCache
    }
    if (settingsCacheDir) {
      fs.rmSync(settingsCacheDir, { recursive: true, force: true })
    }
    nock.cleanAll()
  })

  it('serves a second call from the filesystem cache without hitting the API', (done) => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const firstScope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, firstConfig) => {
      assert.strictEqual(err, null)
      assert.strictEqual(firstScope.isDone(), true)
      assert.strictEqual(firstConfig.requireGit, false)

      const secondScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))

      exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, secondConfig) => {
        assert.strictEqual(err, null)
        assert.strictEqual(secondScope.isDone(), false, 'API should NOT be called on a cache hit')
        assert.strictEqual(secondConfig.requireGit, false)
        cleanup(exporter, TEST_CONFIGURATION)
        done()
      })
    })
  })

  it('writes the final configuration to the cache file on a cache miss', (done) => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err) => {
      assert.strictEqual(err, null)

      const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
      assert.ok(fs.existsSync(getCachePath(key)), 'cache file should exist')
      assert.strictEqual(fs.existsSync(getLockPath(key)), false, 'lock should be cleaned up')

      const cached = JSON.parse(fs.readFileSync(getCachePath(key), 'utf8'))
      assert.strictEqual(cached.data.requireGit, false)
      cleanup(exporter, TEST_CONFIGURATION)
      done()
    })
  })

  for (const { description, age, shouldFetch } of [
    {
      description: 'accepts settings at the five-minute cache TTL boundary',
      age: SETTINGS_CACHE_TTL_MS,
      shouldFetch: false,
    },
    {
      description: 'refreshes settings immediately after the five-minute cache TTL boundary',
      age: SETTINGS_CACHE_TTL_MS + 1,
      shouldFetch: true,
    },
  ]) {
    it(description, async () => {
      const clock = sinon.useFakeTimers({
        now: SETTINGS_CACHE_TTL_MS * 2,
        toFake: ['Date'],
      })
      const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
      exporter._resolveCanUseCiVisProtocol(true)
      cleanup(exporter, TEST_CONFIGURATION)

      const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
      const cachedSettings = parseLibraryConfigurationResponse(SETTINGS_NO_SKIPPING)
      fs.writeFileSync(
        getCachePath(key),
        JSON.stringify({ timestamp: Date.now() - age, data: cachedSettings }),
        'utf8'
      )
      const scope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))

      try {
        const libraryConfig = await requestLibraryConfiguration(exporter)
        assert.strictEqual(scope.isDone(), shouldFetch)
        assert.strictEqual(libraryConfig.isSuitesSkippingEnabled, shouldFetch)
      } finally {
        clock.restore()
        cleanup(exporter, TEST_CONFIGURATION)
      }
    })
  }

  it('isolates filesystem settings by backend origin', async () => {
    const otherUrl = new URL(`http://localhost:${port}`)
    const firstExporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    const secondExporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true }, otherUrl)
    firstExporter._resolveCanUseCiVisProtocol(true)
    secondExporter._resolveCanUseCiVisProtocol(true)
    cleanup(firstExporter, TEST_CONFIGURATION)
    cleanup(secondExporter, TEST_CONFIGURATION)

    try {
      nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))
      await requestLibraryConfiguration(firstExporter)

      const secondScope = nock(otherUrl)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_SKIPPING))

      const secondConfig = await requestLibraryConfiguration(secondExporter)
      assert.strictEqual(secondScope.isDone(), true, 'the second backend should fetch its own settings')
      assert.strictEqual(secondConfig.isSuitesSkippingEnabled, false)
    } finally {
      cleanup(firstExporter, TEST_CONFIGURATION)
      cleanup(secondExporter, TEST_CONFIGURATION)
    }
  })

  it('isolates Unix agent endpoints by socket path', () => {
    const firstExporter = makeExporter(
      { DD_CIVISIBILITY_ITR_ENABLED: true },
      new URL('unix:///tmp/dd-agent-one.sock')
    )
    const secondExporter = makeExporter(
      { DD_CIVISIBILITY_ITR_ENABLED: true },
      new URL('unix:///tmp/dd-agent-two.sock')
    )

    const firstConfiguration = firstExporter.getRequestConfiguration(TEST_CONFIGURATION)
    const secondConfiguration = secondExporter.getRequestConfiguration(TEST_CONFIGURATION)
    assert.strictEqual(firstConfiguration.url.origin, 'null')
    assert.strictEqual(secondConfiguration.url.origin, 'null')
    assert.notStrictEqual(
      cacheKeyForConfiguration(firstExporter, TEST_CONFIGURATION),
      cacheKeyForConfiguration(secondExporter, TEST_CONFIGURATION)
    )

    firstExporter._resolveCanUseCiVisProtocol(false)
    secondExporter._resolveCanUseCiVisProtocol(false)
  })

  it('isolates parsed settings by local override flags', async () => {
    const firstExporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    const secondExporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    firstExporter._resolveCanUseCiVisProtocol(true)
    secondExporter._resolveCanUseCiVisProtocol(true)

    try {
      getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE = true
      cleanup(firstExporter, TEST_CONFIGURATION)
      nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_SKIPPING))

      const firstConfig = await requestLibraryConfiguration(firstExporter)
      assert.strictEqual(firstConfig.isCodeCoverageEnabled, true)

      getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE = false
      cleanup(secondExporter, TEST_CONFIGURATION)
      const secondScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_SKIPPING))

      const secondConfig = await requestLibraryConfiguration(secondExporter)
      assert.strictEqual(secondScope.isDone(), true, 'the second local configuration should fetch its own settings')
      assert.strictEqual(secondConfig.isCodeCoverageEnabled, false)
    } finally {
      getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE = false
      cleanup(secondExporter, TEST_CONFIGURATION)
      getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE = true
      cleanup(firstExporter, TEST_CONFIGURATION)
      getConfig().testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE = false
    }
  })

  it('only caches the final (post-git-upload) configuration when require_git is true', (done) => {
    const exporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    // Avoid a real git upload; we resolve the upload promise ourselves below.
    exporter.sendGitMetadata = function () {}
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_REQUIRE_GIT))
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, firstConfig) => {
      assert.strictEqual(err, null)
      assert.strictEqual(scope.isDone(), true, 'both phases should have hit the API')
      assert.strictEqual(firstConfig.requireGit, false, 'final config should have require_git false')

      const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
      const cached = JSON.parse(fs.readFileSync(getCachePath(key), 'utf8'))
      assert.strictEqual(cached.data.requireGit, false, 'cache must hold the final config only')

      // A second call must be served from cache and must not see the phase-1 require_git:true.
      const secondScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))

      exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, secondConfig) => {
        assert.strictEqual(err, null)
        assert.strictEqual(secondScope.isDone(), false, 'API should NOT be called on a cache hit')
        assert.strictEqual(secondConfig.requireGit, false)
        cleanup(exporter, TEST_CONFIGURATION)
        done()
      })
    })
    // Simulate the git upload finishing so the phase-2 request can proceed.
    setImmediate(() => exporter._resolveGit())
  })

  // Regression: nyc runs in a separate process and reads the library
  // configuration from the file pointed at by DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
  // (see datadog-plugin-nyc readLibraryConfiguration). The settings request has a
  // two-phase shape (require_git -> upload git metadata -> re-request), and the
  // handoff file must end up holding the final (phase-2) configuration, never the
  // transient phase-1 state, so nyc sees the correct coverage-report-upload flag.
  it('writes only the final config to the nyc settings handoff file across the require_git flow', (done) => {
    const exporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    // Avoid a real git upload; we resolve the upload promise ourselves below.
    exporter.sendGitMetadata = function () {}
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_REQUIRE_GIT))
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_FINAL_AFTER_GIT))

    exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, finalConfig) => {
      try {
        assert.strictEqual(err, null)
        assert.strictEqual(scope.isDone(), true, 'both phases should have hit the API')
        assert.strictEqual(finalConfig.requireGit, false, 'final config should have require_git false')
        assert.strictEqual(
          finalConfig.isCoverageReportUploadEnabled,
          true,
          'final config should enable coverage report upload'
        )

        assert.ok(fs.existsSync(settingsCachePath), 'nyc settings handoff file should exist')
        const handoff = JSON.parse(fs.readFileSync(settingsCachePath, 'utf8'))
        // The handoff file must reflect the final (phase-2) configuration, not the
        // transient phase-1 state where coverage report upload was disabled.
        assert.strictEqual(handoff.requireGit, false, 'handoff must not retain phase-1 require_git')
        assert.strictEqual(
          handoff.isCoverageReportUploadEnabled,
          true,
          'handoff must hold the phase-2 coverage report upload flag for nyc'
        )
        cleanup(exporter, TEST_CONFIGURATION)
        done()
      } catch (err) {
        cleanup(exporter, TEST_CONFIGURATION)
        done(err)
      }
    })
    // Simulate the git upload finishing so the phase-2 request can proceed.
    setImmediate(() => exporter._resolveGit())
  })

  it('preserves the git upload gate for settings filesystem cache consumers', async () => {
    const exporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    const cachedSettings = parseLibraryConfigurationResponse(SETTINGS_NO_GIT)
    fs.writeFileSync(
      getCachePath(key),
      JSON.stringify({ timestamp: Date.now(), data: cachedSettings }),
      'utf8'
    )

    let gitUploadStarted = false
    exporter.sendGitMetadata = function () {
      gitUploadStarted = true
    }

    try {
      const gitUploadResult = exporter._gitUploadPromise.then(error => ({ settled: true, error }))
      const libraryConfig = await requestLibraryConfiguration(exporter)
      const pendingResult = await Promise.race([
        gitUploadResult,
        Promise.resolve({ settled: false }),
      ])

      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(gitUploadStarted, true, 'a cache consumer must start its own git upload')
      assert.strictEqual(pendingResult.settled, false, 'the cache hit must not release the git gate')

      exporter._resolveGit()
      const { error } = await gitUploadResult
      assert.strictEqual(error, undefined)
    } finally {
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  it('does not consume the git upload timeout while waiting for the settings cache', async () => {
    const clock = sinon.useFakeTimers()
    const exporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: false,
    })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    fs.writeFileSync(getLockPath(key), String(Date.now()), 'utf8')

    try {
      const settingsRequest = requestLibraryConfiguration(exporter)
      await clock.tickAsync(60_000)

      const cachedSettings = parseLibraryConfigurationResponse(SETTINGS_NO_GIT)
      fs.writeFileSync(
        getCachePath(key),
        JSON.stringify({ timestamp: Date.now(), data: cachedSettings }),
        'utf8'
      )
      await clock.tickAsync(500)

      const libraryConfig = await settingsRequest
      const gitUploadError = await exporter._gitUploadPromise
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(gitUploadError, undefined)
    } finally {
      clock.restore()
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  const validCachedSettings = parseLibraryConfigurationResponse(SETTINGS_NO_GIT)
  for (const [description, data] of [
    ['null', null],
    ['an array', []],
    ['an incomplete object', {}],
    ['failed test replay without flaky test retries', {
      ...validCachedSettings,
      isDiEnabled: true,
      isFlakyTestRetriesEnabled: false,
    }],
    ['early flake detection without known tests', {
      ...validCachedSettings,
      isEarlyFlakeDetectionEnabled: true,
      isKnownTestsEnabled: false,
    }],
    ['an incomplete EFD retry policy', {
      ...validCachedSettings,
      isEarlyFlakeDetectionEnabled: true,
      earlyFlakeDetectionRetryPolicy: { schedulingRetryCount: 1 },
    }],
    ['a null EFD retry policy', {
      ...validCachedSettings,
      earlyFlakeDetectionRetryPolicy: null,
    }],
    ['an invalid EFD scheduling retry count', {
      ...validCachedSettings,
      earlyFlakeDetectionRetryPolicy: {
        ...validCachedSettings.earlyFlakeDetectionRetryPolicy,
        schedulingRetryCount: -1,
      },
    }],
    ['an inconsistent EFD scheduling retry count', {
      ...validCachedSettings,
      earlyFlakeDetectionRetryPolicy: {
        ...validCachedSettings.earlyFlakeDetectionRetryPolicy,
        schedulingRetryCount: 1,
      },
    }],
    ['an invalid EFD duration retry entry', {
      ...validCachedSettings,
      earlyFlakeDetectionRetryPolicy: {
        ...validCachedSettings.earlyFlakeDetectionRetryPolicy,
        durationRetryCounts: [
          null,
          ...validCachedSettings.earlyFlakeDetectionRetryPolicy.durationRetryCounts.slice(1),
        ],
      },
    }],
    ['an excessive EFD duration retry count', {
      ...validCachedSettings,
      earlyFlakeDetectionRetryPolicy: {
        schedulingRetryCount: 101,
        durationRetryCounts: [
          {
            ...validCachedSettings.earlyFlakeDetectionRetryPolicy.durationRetryCounts[0],
            retryCount: 101,
          },
          ...validCachedSettings.earlyFlakeDetectionRetryPolicy.durationRetryCounts.slice(1),
        ],
      },
    }],
    ['an invalid EFD faulty threshold', {
      ...validCachedSettings,
      earlyFlakeDetectionFaultyThreshold: 101,
    }],
    ['an excessive test management retry count', {
      ...validCachedSettings,
      testManagementAttemptToFixRetries: 101,
    }],
  ]) {
    it(`treats malformed cache data (${description}) as a miss and falls back to the API`, (done) => {
      const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
      exporter._resolveCanUseCiVisProtocol(true)
      cleanup(exporter, TEST_CONFIGURATION)

      const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
      fs.writeFileSync(
        getCachePath(key),
        JSON.stringify({ timestamp: Date.now(), data }),
        'utf8'
      )

      const scope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))

      exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, libraryConfig) => {
        try {
          assert.strictEqual(err, null, 'malformed cache must not surface an error')
          assert.ok(libraryConfig, 'malformed cache must fall back to a real config')
          assert.strictEqual(libraryConfig.requireGit, false)
          assert.strictEqual(scope.isDone(), true, 'malformed cache should fall back to the API')
          cleanup(exporter, TEST_CONFIGURATION)
          done()
        } catch (err) {
          cleanup(exporter, TEST_CONFIGURATION)
          done(err)
        }
      })
    })
  }

  for (const [description, getTimestamp] of [
    ['a missing timestamp', () => undefined],
    ['a nonnumeric timestamp', () => 'not-a-number'],
    ['a future timestamp', () => Date.now() + 60_000],
  ]) {
    it(`treats cache data with ${description} as a miss and falls back to the API`, (done) => {
      const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
      exporter._resolveCanUseCiVisProtocol(true)
      cleanup(exporter, TEST_CONFIGURATION)

      const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
      fs.writeFileSync(
        getCachePath(key),
        JSON.stringify({ timestamp: getTimestamp(), data: validCachedSettings }),
        'utf8'
      )

      const scope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))

      exporter.getLibraryConfiguration(TEST_CONFIGURATION, (err, libraryConfig) => {
        try {
          assert.strictEqual(err, null, 'invalid timestamp must not surface an error')
          assert.strictEqual(libraryConfig.requireGit, false)
          assert.strictEqual(scope.isDone(), true, 'invalid timestamp should fall back to the API')
          cleanup(exporter, TEST_CONFIGURATION)
          done()
        } catch (err) {
          cleanup(exporter, TEST_CONFIGURATION)
          done(err)
        }
      })
    })
  }

  it('bypasses an invalid cache entry that cannot be deleted', async () => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    const cachePath = getCachePath(key)
    fs.writeFileSync(cachePath, JSON.stringify({ timestamp: Date.now(), data: null }), 'utf8')

    const unlinkSync = fs.unlinkSync
    const unlinkStub = sinon.stub(fs, 'unlinkSync').callsFake(path => {
      if (path === cachePath) {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      }
      return unlinkSync(path)
    })
    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      const libraryConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(scope.isDone(), true, 'an undeletable invalid entry should be bypassed')
    } finally {
      unlinkStub.restore()
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  it('bypasses the filesystem cache when its lock cannot be created', async () => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const lockPath = getLockPath(cacheKeyForConfiguration(exporter, TEST_CONFIGURATION))
    const openSync = fs.openSync
    const openStub = sinon.stub(fs, 'openSync').callsFake((filePath, ...args) => {
      if (filePath === lockPath) {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      }
      return openSync(filePath, ...args)
    })
    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      const libraryConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(scope.isDone(), true, 'an unavailable lock should bypass the cache')
    } finally {
      openStub.restore()
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  it('bypasses the filesystem cache when a stale lock cannot be deleted', async () => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const lockPath = getLockPath(cacheKeyForConfiguration(exporter, TEST_CONFIGURATION))
    fs.writeFileSync(lockPath, '0', 'utf8')
    const unlinkSync = fs.unlinkSync
    const unlinkStub = sinon.stub(fs, 'unlinkSync').callsFake(filePath => {
      if (filePath === lockPath) {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      }
      return unlinkSync(filePath)
    })
    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      const libraryConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(scope.isDone(), true, 'an undeletable stale lock should bypass the cache')
    } finally {
      unlinkStub.restore()
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  it('takes over a stale filesystem cache lock', async () => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    fs.writeFileSync(getLockPath(key), '0', 'utf8')
    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      const libraryConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(scope.isDone(), true, 'the stale lock owner should fetch settings')
      assert.strictEqual(fs.existsSync(getCachePath(key)), true, 'the stale lock owner should populate the cache')
      assert.strictEqual(fs.existsSync(getLockPath(key)), false, 'the replacement lock should be released')
    } finally {
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  for (const [description, getTimestamp] of [
    ['a nonnumeric timestamp', () => 'not-a-number'],
    ['a future timestamp', () => String(Date.now() + 60_000)],
  ]) {
    it(`takes over a filesystem cache lock with ${description}`, async () => {
      const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
      exporter._resolveCanUseCiVisProtocol(true)
      cleanup(exporter, TEST_CONFIGURATION)

      const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
      fs.writeFileSync(getLockPath(key), getTimestamp(), 'utf8')
      const scope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))

      try {
        const libraryConfig = await requestLibraryConfiguration(exporter)
        assert.strictEqual(libraryConfig.requireGit, false)
        assert.strictEqual(scope.isDone(), true, 'the replacement lock owner should fetch settings')
        assert.strictEqual(fs.existsSync(getCachePath(key)), true, 'the replacement lock owner should cache settings')
        assert.strictEqual(fs.existsSync(getLockPath(key)), false, 'the replacement lock should be released')
      } finally {
        cleanup(exporter, TEST_CONFIGURATION)
      }
    })
  }

  it('bypasses the cache when a stale lock cannot be replaced', async () => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const lockPath = getLockPath(cacheKeyForConfiguration(exporter, TEST_CONFIGURATION))
    fs.writeFileSync(lockPath, '0', 'utf8')
    const openSync = fs.openSync
    let lockOpenCount = 0
    const openStub = sinon.stub(fs, 'openSync').callsFake((filePath, ...args) => {
      if (filePath === lockPath && ++lockOpenCount === 2) {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      }
      return openSync(filePath, ...args)
    })
    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      const libraryConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(scope.isDone(), true, 'a failed stale-lock takeover should bypass the cache')
    } finally {
      openStub.restore()
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  it('retries when another process replaces a stale lock first', async () => {
    const clock = sinon.useFakeTimers({ now: 1_000_000 })
    const key = buildCacheKey('settings-lock-race', [process.pid])
    const lockPath = getLockPath(key)
    try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
    fs.writeFileSync(lockPath, '0', 'utf8')
    const openSync = fs.openSync
    let lockOpenCount = 0
    const openStub = sinon.stub(fs, 'openSync').callsFake((filePath, ...args) => {
      if (filePath === lockPath && ++lockOpenCount === 2) {
        const fd = openSync(filePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY)
        fs.writeSync(fd, '0')
        fs.closeSync(fd)
        const err = new Error('lock replaced by another process')
        err.code = 'EEXIST'
        throw err
      }
      return openSync(filePath, ...args)
    })

    try {
      const cacheResult = new Promise((resolve, reject) => {
        withCache(key, (activeCacheKey, done) => {
          assert.strictEqual(activeCacheKey, key)
          done(null, 'fetched')
        }, (err, result) => {
          if (err) return reject(err)
          resolve(result)
        })
      })
      await clock.tickAsync(500)
      assert.strictEqual(await cacheResult, 'fetched')
    } finally {
      openStub.restore()
      clock.restore()
      try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
      try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
    }
  })

  it('closes the lock file descriptor and cleans up when writeSync throws during lock acquisition', () => {
    const key = buildCacheKey('settings-lock-write-error', [process.pid])
    const lockPath = getLockPath(key)
    try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath) } catch { /* ignore */ }

    const closeSpy = sinon.spy(fs, 'closeSync')
    const writeStub = sinon.stub(fs, 'writeSync').throws(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
    const fetchFn = sinon.spy((activeCacheKey, done) => {
      assert.strictEqual(activeCacheKey, null)
      done(null, 'bypassed')
    })
    const doneSpy = sinon.spy()

    try {
      withCache(key, fetchFn, doneSpy)
      sinon.assert.calledOnce(closeSpy)
      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(doneSpy, null, 'bypassed')
      assert.strictEqual(fs.existsSync(lockPath), false)
    } finally {
      writeStub.restore()
      closeSpy.restore()
      try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
      try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
    }
  })

  it('uses unique temporary filenames when writing to the filesystem cache', () => {
    const { writeToCache } = require('../../../src/ci-visibility/requests/fs-cache')
    const key = buildCacheKey('settings-unique-tmp', [process.pid])
    const cachePath = getCachePath(key)
    const tmpPaths = []
    const originalWriteFileSync = fs.writeFileSync
    const writeFileStub = sinon.stub(fs, 'writeFileSync').callsFake((filePath, ...args) => {
      if (typeof filePath === 'string' && filePath.startsWith(`${cachePath}.tmp.`)) {
        tmpPaths.push(filePath)
      }
      return originalWriteFileSync(filePath, ...args)
    })

    try {
      writeToCache(key, { first: true })
      writeToCache(key, { second: true })
      assert.strictEqual(tmpPaths.length, 2)
      assert.notStrictEqual(tmpPaths[0], tmpPaths[1])
    } finally {
      writeFileStub.restore()
      try { fs.unlinkSync(cachePath) } catch { /* ignore */ }
    }
  })

  it('falls back to a live fetch when waiting on a refreshed lock exceeds the wait timeout', async () => {
    const clock = sinon.useFakeTimers({ now: 1_000_000 })
    const key = buildCacheKey('settings-wait-timeout', [process.pid])
    const lockPath = getLockPath(key)
    try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
    fs.writeFileSync(lockPath, String(Date.now()), 'utf8')

    // Simulate a stalled lock holder whose heartbeat keeps refreshing the lock timestamp.
    const heartbeat = setInterval(() => {
      fs.writeFileSync(lockPath, String(Date.now()), 'utf8')
    }, 30_000)

    try {
      let fetchedKey
      const resultPromise = new Promise((resolve, reject) => {
        withCache(key, (activeCacheKey, done) => {
          fetchedKey = activeCacheKey
          done(null, 'live-fallback')
        }, (err, result) => {
          if (err) return reject(err)
          resolve(result)
        })
      })

      await clock.tickAsync(120_000)
      assert.strictEqual(await resultPromise, 'live-fallback')
      assert.strictEqual(fetchedKey, null)
    } finally {
      clearInterval(heartbeat)
      clock.restore()
      try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
      try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
    }
  })

  it('passes settings validator to withCache and falls back directly if cache returns invalid settings', async () => {
    const proxyquire = require('proxyquire')
    let withCacheCalls = 0
    let receivedValidator
    const MockedExporter = proxyquire('../../../src/ci-visibility/exporters/ci-visibility-exporter', {
      '../requests/fs-cache': {
        writeToCache: sinon.stub(),
        withCache: (key, fetchFn, done, ttlMs, validate) => {
          withCacheCalls++
          receivedValidator = validate
          done(null, { invalid: true })
        },
      },
    })
    const exporter = new MockedExporter({
      agent: { DD_TRACE_AGENT_URL: url },
      resource: { DD_ENV: 'test', DD_SERVICE: 'dd-trace-js' },
      testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
    })
    exporter._resolveCanUseCiVisProtocol(true)

    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    const libraryConfig = await requestLibraryConfiguration(exporter)
    assert.strictEqual(libraryConfig.requireGit, false)
    assert.strictEqual(typeof receivedValidator, 'function')
    assert.strictEqual(receivedValidator({ invalid: true }), false)
    assert.strictEqual(withCacheCalls, 1)
    assert.strictEqual(scope.isDone(), true)
  })

  it('isolates filesystem settings by API key and does not serve cache when API key is missing', async () => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const firstKey = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    let secondKey
    try {
      nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))
      const firstConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(firstConfig.isSuitesSkippingEnabled, true)

      getConfig().DD_API_KEY = '2'
      secondKey = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
      assert.notStrictEqual(secondKey, firstKey)

      const secondScope = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_SKIPPING))
      const secondConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(secondScope.isDone(), true)
      assert.strictEqual(secondConfig.isSuitesSkippingEnabled, false)

      getConfig().DD_API_KEY = undefined
      await assert.rejects(
        requestLibraryConfiguration(exporter),
        /Request to settings endpoint was not done because Datadog API key is not defined\./
      )
    } finally {
      try { fs.unlinkSync(getCachePath(firstKey)) } catch { /* ignore */ }
      if (secondKey) try { fs.unlinkSync(getCachePath(secondKey)) } catch { /* ignore */ }
    }
  })

  it('emits settings response telemetry on filesystem cache hits', async () => {
    const proxyquire = require('proxyquire')
    const incrementCountMetric = sinon.spy()
    const MockedExporter = proxyquire('../../../src/ci-visibility/exporters/ci-visibility-exporter', {
      '../telemetry': {
        incrementCountMetric,
        recordDynamicAtrRetries: sinon.stub(),
        TELEMETRY_ENDPOINT_PAYLOAD_DROPPED: 'endpoint_payload.dropped',
        TELEMETRY_GIT_REQUESTS_SETTINGS_RESPONSE: 'git_requests.settings_response',
      },
    })
    const exporter = new MockedExporter({
      agent: { DD_TRACE_AGENT_URL: url },
      resource: { DD_ENV: 'test', DD_SERVICE: 'dd-trace-js' },
      testOptimization: { DD_CIVISIBILITY_ITR_ENABLED: true },
    })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    const cachedSettings = parseLibraryConfigurationResponse(SETTINGS_NO_GIT)
    fs.writeFileSync(
      getCachePath(key),
      JSON.stringify({ timestamp: Date.now(), data: cachedSettings }),
      'utf8'
    )

    try {
      await requestLibraryConfiguration(exporter)
      sinon.assert.calledOnce(incrementCountMetric)
      assert.deepStrictEqual(
        incrementCountMetric.firstCall.args,
        ['git_requests.settings_response', JSON.parse(JSON.stringify(cachedSettings))]
      )
    } finally {
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  it('does not fail settings startup when cached settings telemetry formatting throws', async () => {
    const exporter = makeExporter({ DD_CIVISIBILITY_ITR_ENABLED: true })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    const cachedSettings = {
      ...parseLibraryConfigurationResponse(SETTINGS_NO_GIT),
      // Valid JSON object whose string coercion throws TypeError in telemetry tag formatting
      extraUnformattable: { toString: null },
    }
    fs.writeFileSync(
      getCachePath(key),
      JSON.stringify({ timestamp: Date.now(), data: cachedSettings }),
      'utf8'
    )

    try {
      const resolved = await requestLibraryConfiguration(exporter)
      assert.strictEqual(resolved.isCodeCoverageEnabled, true)
      assert.strictEqual(resolved.isSuitesSkippingEnabled, true)
      assert.strictEqual(resolved.isItrEnabled, true)
    } finally {
      cleanup(exporter, TEST_CONFIGURATION)
    }
  })

  it('does not treat coalesced live settings fetches as filesystem cache hits', async () => {
    const proxyquire = require('proxyquire')
    const incrementCountMetric = sinon.spy()
    const MockedExporter = proxyquire('../../../src/ci-visibility/exporters/ci-visibility-exporter', {
      '../telemetry': {
        incrementCountMetric,
        recordDynamicAtrRetries: sinon.stub(),
        TELEMETRY_ENDPOINT_PAYLOAD_DROPPED: 'endpoint_payload.dropped',
        TELEMETRY_GIT_REQUESTS_SETTINGS_RESPONSE: 'git_requests.settings_response',
      },
    })

    const exporter1 = new MockedExporter({
      agent: { DD_TRACE_AGENT_URL: url },
      resource: { DD_ENV: 'test', DD_SERVICE: 'dd-trace-js' },
      testOptimization: {
        DD_CIVISIBILITY_ITR_ENABLED: true,
        DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
      },
    })
    exporter1._resolveCanUseCiVisProtocol(true)
    cleanup(exporter1, TEST_CONFIGURATION)

    let gitUploadCalls1 = 0
    let finishGitUpload1
    exporter1.sendGitMetadata = function () {
      gitUploadCalls1++
      finishGitUpload1 = () => this._resolveGit()
    }

    const scope1 = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      // Two concurrent calls on the same exporter coalesce onto a single live fetch
      const [config1, config2] = await Promise.all([
        requestLibraryConfiguration(exporter1),
        requestLibraryConfiguration(exporter1),
      ])

      assert.strictEqual(scope1.isDone(), true)
      assert.strictEqual(config1.isSuitesSkippingEnabled, true)
      assert.strictEqual(config2.isSuitesSkippingEnabled, true)
      assert.strictEqual(gitUploadCalls1, 1, 'coalesced same-exporter call must not start a second git upload')
      sinon.assert.notCalled(incrementCountMetric)

      // Coalesced call must not prematurely resolve `_gitUploadPromise` while the live upload is in flight
      let gitSettled = false
      exporter1._gitUploadPromise.then(() => { gitSettled = true })
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(gitSettled, false)
      finishGitUpload1()
      await exporter1._gitUploadPromise
      assert.strictEqual(gitSettled, true)

      // Cross-exporter coalescing onto another exporter's live fetch must not emit duplicate telemetry
      cleanup(exporter1, TEST_CONFIGURATION)
      const exporter2 = new MockedExporter({
        agent: { DD_TRACE_AGENT_URL: url },
        resource: { DD_ENV: 'test', DD_SERVICE: 'dd-trace-js' },
        testOptimization: {
          DD_CIVISIBILITY_ITR_ENABLED: true,
          DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
        },
      })
      const exporter3 = new MockedExporter({
        agent: { DD_TRACE_AGENT_URL: url },
        resource: { DD_ENV: 'test', DD_SERVICE: 'dd-trace-js' },
        testOptimization: {
          DD_CIVISIBILITY_ITR_ENABLED: true,
          DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
        },
      })
      exporter2._resolveCanUseCiVisProtocol(true)
      exporter3._resolveCanUseCiVisProtocol(true)

      exporter2.sendGitMetadata = function () { this._resolveGit() }
      exporter3.sendGitMetadata = function () { this._resolveGit() }

      const scope2 = nock(url)
        .post('/api/v2/libraries/tests/services/setting')
        .reply(200, JSON.stringify(SETTINGS_NO_GIT))

      const [crossConfig2, crossConfig3] = await Promise.all([
        requestLibraryConfiguration(exporter2),
        requestLibraryConfiguration(exporter3),
      ])

      assert.strictEqual(scope2.isDone(), true)
      assert.strictEqual(crossConfig2.isSuitesSkippingEnabled, true)
      assert.strictEqual(crossConfig3.isSuitesSkippingEnabled, true)
      sinon.assert.notCalled(incrementCountMetric)
      assert.strictEqual(await exporter2._gitUploadPromise, undefined)
      assert.strictEqual(await exporter3._gitUploadPromise, undefined)
    } finally {
      cleanup(exporter1, TEST_CONFIGURATION)
    }
  })

  it('lets another exporter recover when a coalesced require_git fetch fails git upload', async () => {
    const exporter1 = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    const exporter2 = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    exporter1._resolveCanUseCiVisProtocol(true)
    exporter2._resolveCanUseCiVisProtocol(true)
    cleanup(exporter1, TEST_CONFIGURATION)

    const gitError = new Error('missing commit in exporter1 checkout')
    let gitCalls1 = 0
    let gitCalls2 = 0
    exporter1.sendGitMetadata = function () {
      gitCalls1++
      this._resolveGit(gitError)
    }
    exporter2.sendGitMetadata = function () {
      gitCalls2++
      this._resolveGit()
    }

    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_REQUIRE_GIT))
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_REQUIRE_GIT))
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_FINAL_AFTER_GIT))

    try {
      // Two calls on exporter1 (failing checkout) plus two calls on exporter2 (healthy checkout):
      // exporter2 must coalesce its recovery into a single backend fetch and single git upload.
      const [result1a, result1b, result2a, result2b] = await Promise.allSettled([
        requestLibraryConfiguration(exporter1),
        requestLibraryConfiguration(exporter1),
        requestLibraryConfiguration(exporter2),
        requestLibraryConfiguration(exporter2),
      ])

      assert.strictEqual(scope.isDone(), true)
      assert.strictEqual(result1a.status, 'rejected')
      assert.strictEqual(result1a.reason, gitError)
      assert.strictEqual(result1b.status, 'rejected')
      assert.strictEqual(result1b.reason, gitError)
      assert.strictEqual(result2a.status, 'fulfilled')
      assert.strictEqual(result2a.value.requireGit, false)
      assert.strictEqual(result2a.value.isCoverageReportUploadEnabled, true)
      assert.strictEqual(result2b.status, 'fulfilled')
      assert.strictEqual(result2b.value.requireGit, false)
      assert.strictEqual(result2b.value.isCoverageReportUploadEnabled, true)
      assert.strictEqual(gitCalls1, 1)
      assert.strictEqual(gitCalls2, 1)
    } finally {
      cleanup(exporter1, TEST_CONFIGURATION)
    }
  })
})
