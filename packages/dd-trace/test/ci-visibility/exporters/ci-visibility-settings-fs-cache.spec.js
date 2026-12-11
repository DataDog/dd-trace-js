'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const { describe, it, beforeEach, afterEach } = require('mocha')
const nock = require('nock')
const sinon = require('sinon')

require('../../../../dd-trace/test/setup/core')
const getConfig = require('../../../src/config')
const { defaults: { hostname, port } } = require('../../../src/config/defaults')
const { parseLibraryConfigurationResponse } =
  require('../../../src/ci-visibility/requests/get-library-configuration')
const { buildCacheKey, getCacheDir, getCachePath, getLockPath, withCache } =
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
  const dir = getCacheDir()
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(`dd-${key}.`) && (name.endsWith('.json') || name.endsWith('.lock'))) {
        try { fs.unlinkSync(path.join(dir, name)) } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

function makeExporter (testOptimization, exporterUrl = url) {
  return new CiVisibilityExporter({
    agent: { DD_TRACE_AGENT_URL: exporterUrl },
    env: 'test',
    service: 'dd-trace-js',
    testOptimization,
  })
}

function requestLibraryConfiguration (exporter, testConfiguration = TEST_CONFIGURATION) {
  return new Promise((resolve, reject) => {
    exporter.getLibraryConfiguration(testConfiguration, (err, libraryConfig) => {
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
    const linkSync = fs.linkSync
    const linkStub = sinon.stub(fs, 'linkSync').callsFake((existingPath, newPath) => {
      if (newPath === lockPath) {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      }
      return linkSync(existingPath, newPath)
    })
    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      const libraryConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(scope.isDone(), true, 'an unavailable lock should bypass the cache')
    } finally {
      linkStub.restore()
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

    const key = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    const lockPath = getLockPath(key)
    fs.writeFileSync(lockPath, '0', 'utf8')
    const linkSync = fs.linkSync
    let lockLinkCount = 0
    const linkStub = sinon.stub(fs, 'linkSync').callsFake((existingPath, newPath) => {
      if (path.basename(newPath).startsWith(`dd-${key}.`) && newPath.endsWith('.lock') && ++lockLinkCount === 2) {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      }
      return linkSync(existingPath, newPath)
    })
    const scope = nock(url)
      .post('/api/v2/libraries/tests/services/setting')
      .reply(200, JSON.stringify(SETTINGS_NO_GIT))

    try {
      const libraryConfig = await requestLibraryConfiguration(exporter)
      assert.strictEqual(libraryConfig.requireGit, false)
      assert.strictEqual(scope.isDone(), true, 'a failed stale-lock takeover should bypass the cache')
    } finally {
      linkStub.restore()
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
    const linkSync = fs.linkSync
    let lockLinkCount = 0
    const linkStub = sinon.stub(fs, 'linkSync').callsFake((existingPath, newPath) => {
      if (path.basename(newPath).startsWith(`dd-${key}.`) && newPath.endsWith('.lock') && ++lockLinkCount === 2) {
        fs.writeFileSync(newPath, '0', 'utf8')
        const err = new Error('lock replaced by another process')
        err.code = 'EEXIST'
        throw err
      }
      return linkSync(existingPath, newPath)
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
      linkStub.restore()
      clock.restore()
      try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
      try { fs.unlinkSync(lockPath) } catch { /* ignore */ }
    }
  })

  it('closes the lock file descriptor and cleans up when writeSync throws on open fallback', () => {
    const key = buildCacheKey('settings-lock-write-error', [process.pid])
    const lockPath = getLockPath(key)
    try { fs.unlinkSync(getCachePath(key)) } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath) } catch { /* ignore */ }

    const linkSync = fs.linkSync
    const openSync = fs.openSync
    const writeSync = fs.writeSync
    const closeSync = fs.closeSync
    const openFallbackLockFds = new Set()
    let fallbackOpenCount = 0
    let fallbackWriteErrorCount = 0
    let fallbackCloseCount = 0

    const linkStub = sinon.stub(fs, 'linkSync').callsFake((existingPath, newPath) => {
      if (newPath === lockPath) {
        throw Object.assign(new Error('hardlinks unsupported'), { code: 'ENOTSUP' })
      }
      return linkSync(existingPath, newPath)
    })
    const openStub = sinon.stub(fs, 'openSync').callsFake((filePath, flags, ...rest) => {
      const fd = openSync(filePath, flags, ...rest)
      if (filePath === lockPath && typeof flags === 'number' && (flags & fs.constants.O_CREAT) !== 0) {
        openFallbackLockFds.add(fd)
        fallbackOpenCount++
      }
      return fd
    })
    const closeStub = sinon.stub(fs, 'closeSync').callsFake((fd) => {
      if (openFallbackLockFds.delete(fd)) {
        fallbackCloseCount++
      }
      return closeSync(fd)
    })
    const writeStub = sinon.stub(fs, 'writeSync').callsFake((fd, ...args) => {
      if (openFallbackLockFds.has(fd)) {
        fallbackWriteErrorCount++
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return writeSync(fd, ...args)
    })
    const fetchFn = sinon.spy((activeCacheKey, done) => {
      assert.strictEqual(activeCacheKey, null)
      done(null, 'bypassed')
    })
    const doneSpy = sinon.spy()

    try {
      withCache(key, fetchFn, doneSpy)
      assert.ok(fallbackOpenCount >= 1)
      assert.strictEqual(fallbackWriteErrorCount, fallbackOpenCount)
      assert.strictEqual(fallbackCloseCount, fallbackOpenCount)
      assert.strictEqual(openFallbackLockFds.size, 0)
      sinon.assert.calledOnce(fetchFn)
      sinon.assert.calledOnceWithExactly(doneSpy, null, 'bypassed')
      assert.strictEqual(fs.existsSync(lockPath), false)
    } finally {
      writeStub.restore()
      closeStub.restore()
      openStub.restore()
      linkStub.restore()
      for (const fd of openFallbackLockFds) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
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
      env: 'test',
      service: 'dd-trace-js',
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
      env: 'test',
      service: 'dd-trace-js',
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
      env: 'test',
      service: 'dd-trace-js',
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
        env: 'test',
        service: 'dd-trace-js',
        testOptimization: {
          DD_CIVISIBILITY_ITR_ENABLED: true,
          DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
        },
      })
      const exporter3 = new MockedExporter({
        agent: { DD_TRACE_AGENT_URL: url },
        env: 'test',
        service: 'dd-trace-js',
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

  it('skips redundant git upload when skippable suites are fs-cached and retains the snapshot', async () => {
    const {
      buildSkippableSuitesCacheKey,
    } = require('../../../src/ci-visibility/intelligent-test-runner/get-skippable-suites')
    const exporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const settingsKey = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    const cachedSettings = parseLibraryConfigurationResponse(SETTINGS_NO_GIT)
    fs.writeFileSync(
      getCachePath(settingsKey),
      JSON.stringify({ timestamp: Date.now(), data: cachedSettings }),
      'utf8'
    )

    const requestConfiguration = exporter.getRequestConfiguration(TEST_CONFIGURATION)
    const skippableKey = buildSkippableSuitesCacheKey(requestConfiguration)
    fs.writeFileSync(
      getCachePath(skippableKey),
      JSON.stringify({
        timestamp: Date.now(),
        data: {
          skippableSuites: ['cached.spec.js'],
          correlationId: 'corr-cached',
        },
      }),
      'utf8'
    )

    let gitUploadStarted = false
    exporter.sendGitMetadata = function () {
      gitUploadStarted = true
    }

    try {
      await requestLibraryConfiguration(exporter)
      assert.strictEqual(gitUploadStarted, false, 'should not start redundant git upload when skippable is cached')

      // Even if the filesystem entry expires or disappears before getSkippableSuites runs,
      // the validated snapshot prefetched while applying settings is still served without a live request.
      fs.unlinkSync(getCachePath(skippableKey))

      const skippableResult = await new Promise((resolve, reject) => {
        exporter.getSkippableSuites(TEST_CONFIGURATION, (err, suites, correlationId) => {
          if (err) return reject(err)
          resolve({ suites, correlationId })
        })
      })
      assert.strictEqual(gitUploadStarted, false)
      assert.deepStrictEqual(skippableResult, {
        suites: ['cached.spec.js'],
        correlationId: 'corr-cached',
      })
    } finally {
      cleanup(exporter, TEST_CONFIGURATION)
      try { fs.unlinkSync(getCachePath(skippableKey)) } catch { /* ignore */ }
    }
  })

  it('starts deferred git upload and preserves git gate when getSkippableSuites misses cache', async () => {
    const {
      buildSkippableSuitesCacheKey,
    } = require('../../../src/ci-visibility/intelligent-test-runner/get-skippable-suites')
    const exporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    exporter._resolveCanUseCiVisProtocol(true)
    cleanup(exporter, TEST_CONFIGURATION)

    const settingsKey = cacheKeyForConfiguration(exporter, TEST_CONFIGURATION)
    const cachedSettings = parseLibraryConfigurationResponse(SETTINGS_NO_GIT)
    fs.writeFileSync(
      getCachePath(settingsKey),
      JSON.stringify({ timestamp: Date.now(), data: cachedSettings }),
      'utf8'
    )

    // Only the default testLevel ('suite') entry is present when settings are applied.
    const suiteRequestConfig = exporter.getRequestConfiguration(TEST_CONFIGURATION)
    const suiteSkippableKey = buildSkippableSuitesCacheKey(suiteRequestConfig)
    fs.writeFileSync(
      getCachePath(suiteSkippableKey),
      JSON.stringify({
        timestamp: Date.now(),
        data: {
          skippableSuites: ['cached.spec.js'],
          correlationId: 'corr-cached',
        },
      }),
      'utf8'
    )

    const testLevelConfig = { ...TEST_CONFIGURATION, testLevel: 'test' }
    const testSkippableKey = buildSkippableSuitesCacheKey(exporter.getRequestConfiguration(testLevelConfig))

    let gitUploadCalls = 0
    let finishGitUpload
    exporter.sendGitMetadata = function () {
      gitUploadCalls++
      finishGitUpload = (err) => this._resolveGit(err)
    }

    const skippableScope = nock(`http://${hostname}:${port}`)
      .post('/api/v2/ci/tests/skippable')
      .reply(200, {
        meta: { correlation_id: 'corr-live' },
        data: [{ type: 'test', attributes: { suite: 'live.spec.js', name: 'runs live' } }],
      })

    try {
      await requestLibraryConfiguration(exporter)
      assert.strictEqual(gitUploadCalls, 0)

      let settled = false
      const liveRequest = new Promise((resolve, reject) => {
        exporter.getSkippableSuites(testLevelConfig, (err, suites, correlationId) => {
          settled = true
          if (err) return reject(err)
          resolve({ suites, correlationId })
        })
      })

      // Requesting an uncached variant must trigger the deferred git upload and wait for it before calling the API.
      assert.strictEqual(gitUploadCalls, 1)
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(settled, false)
      assert.strictEqual(skippableScope.isDone(), false)

      finishGitUpload(null)
      const result = await liveRequest
      assert.strictEqual(skippableScope.isDone(), true)
      assert.deepStrictEqual(result, {
        suites: [{ suite: 'live.spec.js', name: 'runs live' }],
        correlationId: 'corr-live',
      })
    } finally {
      cleanup(exporter, TEST_CONFIGURATION)
      try { fs.unlinkSync(getCachePath(suiteSkippableKey)) } catch { /* ignore */ }
      try { fs.unlinkSync(getCachePath(testSkippableKey)) } catch { /* ignore */ }
      try { fs.unlinkSync(getLockPath(testSkippableKey)) } catch { /* ignore */ }
    }
  })

  it('defers git upload when one coverage variant is fs-cached and triggers it on variant miss', async () => {
    const {
      buildSkippableSuitesCacheKey,
    } = require('../../../src/ci-visibility/intelligent-test-runner/get-skippable-suites')
    const coverageSettings = parseLibraryConfigurationResponse({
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
    })

    const hitExporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    hitExporter._resolveCanUseCiVisProtocol(true)

    const missExporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    missExporter._resolveCanUseCiVisProtocol(true)

    const settingsKey = cacheKeyForConfiguration(hitExporter, TEST_CONFIGURATION)
    const lineCovConfig = {
      ...TEST_CONFIGURATION,
      isCoverageReportUploadEnabled: true,
      isLineCoverageSupported: true,
    }
    const noLineCovConfig = {
      ...TEST_CONFIGURATION,
      isCoverageReportUploadEnabled: true,
      isLineCoverageSupported: false,
    }
    const lineCovKey = buildSkippableSuitesCacheKey(hitExporter.getRequestConfiguration(lineCovConfig))
    const noLineCovKey = buildSkippableSuitesCacheKey(missExporter.getRequestConfiguration(noLineCovConfig))

    try {
      fs.writeFileSync(
        getCachePath(settingsKey),
        JSON.stringify({ timestamp: Date.now(), data: coverageSettings }),
        'utf8'
      )
      // Only the line-coverage-supported variant is cached (e.g. from Jest/Mocha), not the unsupported variant
      fs.writeFileSync(
        getCachePath(lineCovKey),
        JSON.stringify({
          timestamp: Date.now(),
          data: {
            skippableSuites: ['covered.spec.js'],
            correlationId: 'corr-line-cov',
            coverage: { 'covered.spec.js': 'AQ==' },
          },
        }),
        'utf8'
      )

      let hitGitUploadCalls = 0
      hitExporter.sendGitMetadata = function () {
        hitGitUploadCalls++
        this._resolveGit()
      }

      await requestLibraryConfiguration(hitExporter)
      assert.strictEqual(hitGitUploadCalls, 0, 'should defer git upload when one coverage variant is cached')

      const hitResult = await new Promise((resolve, reject) => {
        hitExporter.getSkippableSuites(lineCovConfig, (err, suites, correlationId) => {
          if (err) return reject(err)
          resolve({ suites, correlationId })
        })
      })
      assert.strictEqual(hitGitUploadCalls, 0)
      assert.deepStrictEqual(hitResult, {
        suites: ['covered.spec.js'],
        correlationId: 'corr-line-cov',
      })

      // Requesting the uncached variant must start the deferred git upload and gate the live API call
      let missGitUploadCalls = 0
      let finishMissGitUpload
      missExporter.sendGitMetadata = function () {
        missGitUploadCalls++
        finishMissGitUpload = (err) => this._resolveGit(err)
      }

      const skippableScope = nock(`http://${hostname}:${port}`)
        .post('/api/v2/ci/tests/skippable')
        .reply(200, {
          meta: { correlation_id: 'corr-vitest' },
          data: [{ type: 'suite', attributes: { suite: 'vitest.spec.js' } }],
        })

      await requestLibraryConfiguration(missExporter)
      assert.strictEqual(missGitUploadCalls, 0)

      const missRequest = new Promise((resolve, reject) => {
        missExporter.getSkippableSuites(noLineCovConfig, (err, suites, correlationId) => {
          if (err) return reject(err)
          resolve({ suites, correlationId })
        })
      })
      assert.strictEqual(missGitUploadCalls, 1)
      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(skippableScope.isDone(), false)

      finishMissGitUpload(null)
      const missResult = await missRequest
      assert.strictEqual(skippableScope.isDone(), true)
      assert.deepStrictEqual(missResult, {
        suites: ['vitest.spec.js'],
        correlationId: 'corr-vitest',
      })
    } finally {
      cleanup(hitExporter, TEST_CONFIGURATION)
      try { fs.unlinkSync(getCachePath(lineCovKey)) } catch { /* ignore */ }
      try { fs.unlinkSync(getCachePath(noLineCovKey)) } catch { /* ignore */ }
      try { fs.unlinkSync(getLockPath(noLineCovKey)) } catch { /* ignore */ }
    }
  })

  it('honors required git uploads before serving fs-cached skippable suites', async () => {
    const {
      buildSkippableSuitesCacheKey,
    } = require('../../../src/ci-visibility/intelligent-test-runner/get-skippable-suites')
    const requireGitSettings = parseLibraryConfigurationResponse(SETTINGS_REQUIRE_GIT)

    const failingExporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    failingExporter._resolveCanUseCiVisProtocol(true)

    const succeedingExporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
    })
    succeedingExporter._resolveCanUseCiVisProtocol(true)

    const settingsKey = cacheKeyForConfiguration(failingExporter, TEST_CONFIGURATION)
    const skippableKey = buildSkippableSuitesCacheKey(failingExporter.getRequestConfiguration(TEST_CONFIGURATION))

    try {
      fs.writeFileSync(
        getCachePath(settingsKey),
        JSON.stringify({ timestamp: Date.now(), data: requireGitSettings }),
        'utf8'
      )
      fs.writeFileSync(
        getCachePath(skippableKey),
        JSON.stringify({
          timestamp: Date.now(),
          data: { skippableSuites: ['cached.spec.js'], correlationId: 'corr-cached' },
        }),
        'utf8'
      )

      const uploadError = new Error('git upload failed')
      failingExporter.sendGitMetadata = function () {
        setImmediate(() => this._resolveGit(uploadError))
      }

      await requestLibraryConfiguration(failingExporter)
      const failedResult = await new Promise((resolve) => {
        failingExporter.getSkippableSuites(TEST_CONFIGURATION, (err, suites) => {
          resolve({ err, suites })
        })
      })
      assert.strictEqual(failedResult.err, uploadError)
      assert.deepStrictEqual(failedResult.suites, [])

      // Once the required git upload succeeds, the cached skippable entry is served without hitting the API
      let finishGitUpload
      succeedingExporter.sendGitMetadata = function () {
        finishGitUpload = () => this._resolveGit(null)
      }

      await requestLibraryConfiguration(succeedingExporter)
      let settled = false
      const gatedRequest = new Promise((resolve, reject) => {
        succeedingExporter.getSkippableSuites(TEST_CONFIGURATION, (err, suites, correlationId) => {
          settled = true
          if (err) return reject(err)
          resolve({ suites, correlationId })
        })
      })

      await new Promise(resolve => setImmediate(resolve))
      assert.strictEqual(settled, false, 'must wait for required git upload before serving fs-cached skippable suites')

      finishGitUpload()
      assert.deepStrictEqual(await gatedRequest, {
        suites: ['cached.spec.js'],
        correlationId: 'corr-cached',
      })
    } finally {
      cleanup(failingExporter, TEST_CONFIGURATION)
      try { fs.unlinkSync(getCachePath(skippableKey)) } catch { /* ignore */ }
    }
  })

  it('preserves shallow-history recovery for impacted tests when settings and skippable are fs-cached', async () => {
    const {
      buildSkippableSuitesCacheKey,
    } = require('../../../src/ci-visibility/intelligent-test-runner/get-skippable-suites')

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-shallow-impacted-'))
    const originDir = path.join(tempDir, 'origin')
    const shallowDir = path.join(tempDir, 'shallow')
    const fullDir = path.join(tempDir, 'full')
    fs.mkdirSync(originDir)

    const emptyGitConfig = path.join(tempDir, 'empty.gitconfig')
    fs.writeFileSync(emptyGitConfig, '')
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyGitConfig }
    const gitArgs = ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com']
    execFileSync('git', ['init', '-b', 'main'], { cwd: originDir, env: gitEnv, stdio: 'pipe' })
    fs.writeFileSync(path.join(originDir, 'a.txt'), 'one\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: originDir, env: gitEnv, stdio: 'pipe' })
    execFileSync('git', [...gitArgs, 'commit', '--no-verify', '-m', 'first'], {
      cwd: originDir,
      env: gitEnv,
      stdio: 'pipe',
    })
    fs.writeFileSync(path.join(originDir, 'a.txt'), 'two\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: originDir, env: gitEnv, stdio: 'pipe' })
    execFileSync('git', [...gitArgs, 'commit', '--no-verify', '-m', 'second'], {
      cwd: originDir,
      env: gitEnv,
      stdio: 'pipe',
    })
    const originUrl = pathToFileURL(originDir).href
    execFileSync('git', ['clone', '--depth=1', originUrl, shallowDir], { env: gitEnv, stdio: 'pipe' })
    execFileSync('git', ['clone', originUrl, fullDir], { env: gitEnv, stdio: 'pipe' })

    const impactedSettings = parseLibraryConfigurationResponse({
      data: {
        attributes: {
          itr_enabled: true,
          require_git: false,
          code_coverage: true,
          tests_skipping: true,
          known_tests_enabled: false,
          impacted_tests_enabled: true,
        },
      },
    })

    const shallowConfig = { ...TEST_CONFIGURATION, gitRoot: shallowDir }
    const fullConfig = { ...TEST_CONFIGURATION, gitRoot: fullDir }

    const shallowExporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
      DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED: true,
      DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: true,
    })
    shallowExporter._resolveCanUseCiVisProtocol(true)

    const fullExporter = makeExporter({
      DD_CIVISIBILITY_ITR_ENABLED: true,
      DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
      DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED: true,
      DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: true,
    })
    fullExporter._resolveCanUseCiVisProtocol(true)

    const settingsKey = cacheKeyForConfiguration(shallowExporter, shallowConfig)
    const skippableKey = buildSkippableSuitesCacheKey(shallowExporter.getRequestConfiguration(shallowConfig))

    try {
      fs.writeFileSync(
        getCachePath(settingsKey),
        JSON.stringify({ timestamp: Date.now(), data: impactedSettings }),
        'utf8'
      )
      fs.writeFileSync(
        getCachePath(skippableKey),
        JSON.stringify({
          timestamp: Date.now(),
          data: { skippableSuites: ['cached.spec.js'], correlationId: 'corr-cached' },
        }),
        'utf8'
      )

      let shallowGitUploadCalls = 0
      shallowExporter.sendGitMetadata = function () {
        shallowGitUploadCalls++
        this._resolveGit()
      }

      await requestLibraryConfiguration(shallowExporter, shallowConfig)
      assert.strictEqual(
        shallowGitUploadCalls,
        1,
        'shallow checkout with impacted tests enabled must still start git upload for shallow-history recovery'
      )

      // Non-shallow checkout with impacted tests enabled should still skip redundant git upload
      let fullGitUploadCalls = 0
      fullExporter.sendGitMetadata = function () {
        fullGitUploadCalls++
        this._resolveGit()
      }

      await requestLibraryConfiguration(fullExporter, fullConfig)
      assert.strictEqual(
        fullGitUploadCalls,
        0,
        'non-shallow checkout with cached skippable suites should still skip redundant git upload'
      )

      // Complete HTTP cache manifest on a shallow checkout must still bypass git upload even when
      // require_git, impacted_tests_enabled, git upload, and unshallowing are all enabled.
      const httpCachePath = path.join(shallowDir, '.testoptimization', 'cache', 'http')
      fs.mkdirSync(httpCachePath, { recursive: true })
      fs.writeFileSync(path.join(shallowDir, '.testoptimization', 'manifest.txt'), '1\n')
      fs.writeFileSync(path.join(httpCachePath, 'settings.json'), JSON.stringify({
        data: {
          attributes: {
            itr_enabled: true,
            require_git: true,
            code_coverage: true,
            tests_skipping: true,
            known_tests_enabled: false,
            early_flake_detection: { enabled: false },
            flaky_test_retries_enabled: false,
            di_enabled: false,
            test_management: { enabled: false },
            impacted_tests_enabled: true,
            coverage_report_upload_enabled: false,
          },
        },
      }))
      fs.writeFileSync(path.join(httpCachePath, 'skippable_tests.json'), JSON.stringify({
        meta: { correlation_id: 'corr-http-manifest' },
        data: [{ type: 'suite', attributes: { suite: 'manifest.spec.js' } }],
      }))

      const previousCwd = process.cwd()
      const previousFsCacheFlag = getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
      try {
        process.chdir(shallowDir)
        getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = false
        const httpManifestExporter = makeExporter({
          DD_CIVISIBILITY_ITR_ENABLED: true,
          DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED: true,
          DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: true,
        })
        httpManifestExporter._resolveCanUseCiVisProtocol(true)

        let httpManifestGitUploadCalls = 0
        httpManifestExporter.sendGitMetadata = function () {
          httpManifestGitUploadCalls++
          this._resolveGit()
        }

        await requestLibraryConfiguration(httpManifestExporter, shallowConfig)
        assert.strictEqual(
          httpManifestGitUploadCalls,
          0,
          'complete HTTP cache manifest on a shallow checkout must preserve the git upload bypass'
        )
        assert.strictEqual(await httpManifestExporter._gitUploadPromise, undefined)
      } finally {
        process.chdir(previousCwd)
        getConfig().DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = previousFsCacheFlag
      }
    } finally {
      cleanup(shallowExporter, shallowConfig)
      try { fs.unlinkSync(getCachePath(skippableKey)) } catch { /* ignore */ }
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
