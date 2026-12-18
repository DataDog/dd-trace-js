'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { once } = require('node:events')
const http = require('node:http')
const { join } = require('node:path')

const { satisfies } = require('semver')

const {
  createParallelIt,
  getCiVisAgentlessConfig,
  sandboxCwd,
  useSandbox,
  withReceiver,
} = require('../helpers')
const {
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_FAILED_TEST_REPLAY,
  DD_CAPABILITIES_IMPACTED_TESTS,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
  MOCHA_IS_PARALLEL,
  TEST_CODE_COVERAGE_ENABLED,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_FAILURE_SCREENSHOT_UPLOADED,
  TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR,
  TEST_FRAMEWORK,
  TEST_FRAMEWORK_ADAPTER,
  TEST_FRAMEWORK_VERSION,
  TEST_IS_RETRY,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MODULE,
  TEST_STATUS,
  TEST_SESSION_EMPTY_REASON,
  TEST_SKIP_REASON,
  TEST_SUITE,
  TEST_TYPE,
} = require('../../packages/dd-trace/src/plugins/util/test')
const {
  getWebdriverioVersions,
  oldest: OLDEST_WEBDRIVERIO_VERSION,
  resolveWebdriverioVersion,
} = require('./versions')
const requestedVersion = process.env.WEBDRIVERIO_VERSION
const versions = getWebdriverioVersions(requestedVersion)
const mochaArgs = [...process.argv, ...(process.env.MOCHA_OPTIONS?.split(/\s+/) || [])]
const hasMochaFilter = mochaArgs.some(arg =>
  ['--grep', '--fgrep', '-g', '-f'].includes(arg) || /^(?:--f?grep=|-[gf].+)/.test(arg)
)

const PNG_SCREENSHOT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
  'base64'
)

const disabledSettings = {
  code_coverage: false,
  tests_skipping: false,
  itr_enabled: false,
  require_git: false,
  early_flake_detection: {
    enabled: false,
  },
  flaky_test_retries_enabled: false,
  di_enabled: false,
  known_tests_enabled: false,
  test_management: {
    enabled: false,
  },
  impacted_tests_enabled: false,
  coverage_report_upload_enabled: false,
}

const scenarioContext = new AsyncLocalStorage()

const advancedRequestPaths = [
  '/api/v2/ci/libraries/tests',
  '/api/v2/ci/tests/skippable',
  '/api/v2/test/libraries/test-management/tests',
]

/**
 * Starts the minimal W3C WebDriver endpoint required by WebdriverIO workers.
 *
 * @returns {Promise<{port: number, server: import('node:http').Server, getSessionCount: () => number}>}
 */
function startWebDriverServer () {
  let sessionCount = 0
  let screenshotCount = 0
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.once('end', () => {
      const isNewSession = request.method === 'POST' && request.url === '/session'
      let value = null

      if (isNewSession) {
        sessionCount++
        value = {
          sessionId: `webdriverio-${sessionCount}`,
          capabilities: {
            browserName: 'chrome',
            browserVersion: 'test',
            platformName: process.platform,
            unhandledPromptBehavior: JSON.parse(body).capabilities.alwaysMatch.unhandledPromptBehavior ??
              'dismiss and notify',
          },
        }
      } else if (request.method === 'GET' && request.url === '/status') {
        value = { ready: true, message: '' }
      } else if (request.method === 'GET' && /^\/session\/[^/]+\/screenshot$/.test(request.url)) {
        screenshotCount++
        value = PNG_SCREENSHOT.toString('base64')
      }

      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ value }))
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      const address = server.address()

      if (!address || typeof address === 'string') {
        reject(new Error('WebDriver server did not bind to a TCP port'))
        return
      }

      resolve({
        port: address.port,
        server,
        getSessionCount: () => sessionCount,
        getScreenshotCount: () => screenshotCount,
      })
    })
  })
}

/**
 * Stops an HTTP server if it is listening.
 *
 * @param {import('node:http').Server|undefined} server
 * @returns {Promise<void>}
 */
function stopServer (server) {
  if (!server?.listening) {
    return Promise.resolve()
  }
  return new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections?.()
  })
}

/**
 * Runs WebdriverIO scenarios with isolated intake and WebDriver servers.
 *
 * @param {import('mocha').TestFunction} mochaIt
 * @param {number} concurrency
 * @returns {import('mocha').TestFunction}
 */
function createScenarioIt (mochaIt, concurrency) {
  const register = concurrency === 1
    ? (name, fn) => mochaIt(name, withReceiver(fn))
    : createParallelIt(mochaIt, { concurrency, withReceiver: true })

  const scenarioIt = (name, fn) => register(name, async (receiver, run) => {
    receiver.setSettings(disabledSettings)
    const webDriver = await startWebDriverServer()
    run.onCleanup(() => stopServer(webDriver.server))

    await scenarioContext.run({ receiver, run, webDriver }, fn)
  })
  scenarioIt.skip = mochaIt.skip.bind(mochaIt)

  return scenarioIt
}

function getScenarioReceiver () {
  return scenarioContext.getStore().receiver
}

/**
 * Asserts every child event belongs to the coordinator-owned session and module.
 *
 * @param {object} session
 * @param {object} module
 * @param {object[]} suites
 * @param {object[]} tests
 */
function assertEventHierarchy (session, module, suites, tests) {
  const sessionId = session.test_session_id.toString(10)
  const moduleId = module.test_module_id.toString(10)

  assert.strictEqual(module.test_session_id.toString(10), sessionId)

  for (const event of [...suites, ...tests]) {
    assert.strictEqual(event.test_session_id.toString(10), sessionId)
    assert.strictEqual(event.test_module_id.toString(10), moduleId)
  }

  const suiteIds = new Set(suites.map(suite => suite.test_suite_id.toString(10)))
  for (const test of tests) {
    assert.ok(suiteIds.has(test.test_suite_id.toString(10)))
  }
}

/**
 * Asserts each repeated suite execution owns exactly one test event.
 *
 * @param {object[]} suites
 * @param {object[]} tests
 */
function assertOneTestPerSuiteExecution (suites, tests) {
  assert.deepStrictEqual(
    tests.map(test => test.test_suite_id.toString(10)).sort(),
    suites.map(suite => suite.test_suite_id.toString(10)).sort()
  )
}

/**
 * Asserts one failed test's screenshot media and success tags.
 *
 * @param {object} failedTest
 * @param {object[]} media
 */
function assertFailureScreenshotUploaded (failedTest, media) {
  assert.strictEqual(failedTest.meta[TEST_FAILURE_SCREENSHOT_UPLOADED], 'true')
  assert.strictEqual(failedTest.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
  assert.strictEqual(media.length, 1)
  assert.strictEqual(media[0].media.traceId, failedTest.trace_id.toString())
  assert.strictEqual(media[0].media.contentType, 'image/png')
  assert.deepStrictEqual(media[0].media.content, PNG_SCREENSHOT)
}

/**
 * Extracts events and verifies the WebdriverIO run kept TIA disabled.
 *
 * @param {object[]} payloads
 * @param {string} requestedVersion
 * @param {string} frameworkAdapter
 * @returns {{session: object, module: object, suites: object[], tests: object[]}}
 */
function getReportingEvents (payloads, requestedVersion, frameworkAdapter) {
  const settingsRequests = payloads.filter(({ url }) =>
    url.endsWith('/api/v2/libraries/tests/services/setting'))
  const advancedRequests = payloads.filter(({ url }) =>
    advancedRequestPaths.some(path => url.endsWith(path)))
  const cyclePayloads = payloads.filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
  const events = cyclePayloads.flatMap(({ payload }) => payload.events)
  const sessions = events.filter(event => event.type === 'test_session_end').map(event => event.content)
  const modules = events.filter(event => event.type === 'test_module_end').map(event => event.content)
  const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
  const tests = events.filter(event => event.type === 'test').map(event => event.content)

  assert.strictEqual(settingsRequests.length, 1)
  assert.strictEqual(advancedRequests.length, 0, JSON.stringify(advancedRequests.map(({ url }) => url)))
  assert.strictEqual(sessions.length, 1, JSON.stringify({
    events: events.map(event => ({
      name: event.content?.name,
      spanType: event.content?.meta?.['span.type'],
      type: event.type,
    })),
    urls: payloads.map(({ url }) => url),
  }))
  assert.strictEqual(modules.length, 1)
  assert.strictEqual(sessions[0].meta[TEST_ITR_SKIPPING_ENABLED], 'false')
  assert.strictEqual(sessions[0].meta[TEST_CODE_COVERAGE_ENABLED], 'false')
  assert.strictEqual(sessions[0].meta[TEST_EARLY_FLAKE_ENABLED], undefined)
  assert.strictEqual(sessions[0].meta[TEST_MANAGEMENT_ENABLED], undefined)

  const metadata = cyclePayloads.flatMap(({ payload }) => payload.metadata || [])
  assert.ok(metadata.length > 0)
  for (const metadataEntry of metadata) {
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS], undefined)
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_EARLY_FLAKE_DETECTION], '1')
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_AUTO_TEST_RETRIES], '1')
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_IMPACTED_TESTS], '1')
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE], '1')
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE], '1')
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX], '5')
    assert.strictEqual(metadataEntry.test[DD_CAPABILITIES_FAILED_TEST_REPLAY], '1')
  }

  for (const event of [sessions[0], modules[0], ...suites, ...tests]) {
    assert.strictEqual(event.meta[TEST_FRAMEWORK], 'webdriverio')
    assert.strictEqual(event.meta[TEST_MODULE], 'webdriverio')
    assert.strictEqual(event.meta[TEST_TYPE], 'browser')
    assert.ok(event.meta[TEST_FRAMEWORK_VERSION])
    if (requestedVersion !== 'latest') {
      assert.strictEqual(event.meta[TEST_FRAMEWORK_VERSION], requestedVersion)
    }
  }
  for (const event of [...suites, ...tests]) {
    assert.strictEqual(event.meta[TEST_FRAMEWORK_ADAPTER], frameworkAdapter)
  }
  assertEventHierarchy(sessions[0], modules[0], suites, tests)

  return {
    media: payloads.filter(({ media }) => media),
    telemetry: payloads.filter(({ url }) => url.endsWith('/api/v2/apmtelemetry')),
    session: sessions[0],
    module: modules[0],
    suites,
    tests,
  }
}

for (const version of versions) {
  describe(`webdriverio@${version}`, function () {
    this.timeout(60_000)

    let cwd
    const concurrency = version === OLDEST_WEBDRIVERIO_VERSION && !hasMochaFilter ? 2 : 1
    const resolvedWebdriverioVersion = resolveWebdriverioVersion(version)
    const jasmineAfterAllFailureExitCode = satisfies(resolvedWebdriverioVersion, '>=10.2.0') ? 1 : 0
    const it = createScenarioIt(global.it, concurrency)

    useSandbox([
      `@wdio/cli@${version}`,
      `@wdio/jasmine-framework@${version}`,
      `@wdio/local-runner@${version}`,
      `@wdio/mocha-framework@${version}`,
      '@sinonjs/fake-timers@15.4.0',
    ], true, ['./integration-tests/webdriverio/fixtures/*'])

    before(function () {
      cwd = sandboxCwd()
    })

    /**
     * Runs one WebdriverIO configuration scenario.
     *
     * @param {string} scenario
     * @param {number} expectedWebDriverSessions
     * @param {(events: ReturnType<typeof getReportingEvents>) => void} assertEvents
     * @param {number} [expectedExitCode]
     * @param {object} [options]
     * @param {object} [options.env]
     * @param {number} [options.expectedScreenshots]
     * @param {string} [options.framework]
     * @returns {Promise<void>}
     */
    async function runScenario (scenario, expectedWebDriverSessions, assertEvents, expectedExitCode = 0, options = {}) {
      const { receiver, run, webDriver } = scenarioContext.getStore()
      const { env, expectedScreenshots, framework = 'mocha' } = options
      let testOutput = ''
      const initialWebDriverSessionCount = webDriver.getSessionCount()
      const initialScreenshotCount = webDriver.getScreenshotCount()
      const childProcess = run('./node_modules/.bin/wdio run ./wdio.conf.js', {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          NODE_OPTIONS: '-r dd-trace/ci/init --import dd-trace/register.js',
          DD_TEST_SESSION_NAME: 'webdriverio-integration-test',
          WEBDRIVERIO_FRAMEWORK: framework,
          WEBDRIVERIO_RETRY_MARKER: join(cwd, `.webdriverio-spec-file-retry-${webDriver.port}`),
          WEBDRIVERIO_SCENARIO: scenario,
          WEBDRIVER_PORT: String(webDriver.port),
          ...env,
        },
      })
      const childClosed = once(childProcess, 'close')
      childProcess.stdout?.on('data', chunk => {
        testOutput += chunk.toString()
      })
      childProcess.stderr?.on('data', chunk => {
        testOutput += chunk.toString()
      })

      const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
        childProcess,
        undefined,
        payloads => assertEvents(getReportingEvents(payloads, version, framework)),
        // WebdriverIO coordinator shutdown waits for the final Test Optimization export.
        { gracePeriod: 0, hardTimeout: 45_000 }
      )

      let exitCode
      try {
        [[exitCode]] = await Promise.all([
          childClosed,
          payloadsPromise,
        ])
      } catch (error) {
        if (childProcess.exitCode !== null || childProcess.signalCode != null) {
          await childClosed.catch(() => {})
        }
        error.message += `\n${testOutput}`
        throw error
      }

      assert.strictEqual(exitCode, expectedExitCode, testOutput)
      assert.doesNotMatch(testOutput, /dd:test-optimization:webdriverio:/)
      assert.doesNotMatch(testOutput, /\bundefined undefined undefined\b/)
      assert.strictEqual(
        webDriver.getSessionCount() - initialWebDriverSessionCount,
        expectedWebDriverSessions
      )
      if (expectedScreenshots !== undefined) {
        assert.strictEqual(webDriver.getScreenshotCount() - initialScreenshotCount, expectedScreenshots)
      }
    }

    it('reports parallel workers as one session', async () => {
      await runScenario('parallel', 2, ({ session, suites, tests }) => {
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], 'true')
        assert.strictEqual(session.meta[TEST_STATUS], 'pass')
        assert.deepStrictEqual(
          suites.map(suite => suite.meta[TEST_SUITE]).sort(),
          ['first.e2e.js', 'second.e2e.js']
        )
        assert.deepStrictEqual(
          tests.map(test => test.meta['test.webdriverio.worker']).sort(),
          ['first', 'second']
        )
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 2)
      })
    })

    for (const framework of ['mocha', 'jasmine']) {
      it(`reports successful zero-test ${framework} workers as skipped with an explanation`, async () => {
        await runScenario('empty', 0, ({ session, module, suites, tests }) => {
          assert.strictEqual(tests.length, 0)
          assert.strictEqual(suites.length, 1)
          assert.strictEqual(suites[0].meta[TEST_STATUS], 'skip')

          for (const event of [session, module]) {
            assert.strictEqual(event.meta[TEST_STATUS], 'skip')
            assert.strictEqual(event.meta[TEST_SKIP_REASON], 'No tests were detected')
            assert.strictEqual(event.meta[TEST_SESSION_EMPTY_REASON], 'zero_tests')
          }
        }, 0, { framework })
      })
    }

    for (const framework of ['mocha', 'jasmine']) {
      for (const [scenario, sessions, reason, exitCode] of [
        ['allSkipped', 1, 'all_tests_skipped', 0],
        ['emptyShard', 0, 'zero_test_shard', 0],
        ['noWorkers', 0, undefined, 1],
        ['noWorkersSharded', 0, undefined, 0],
      ]) {
        it(`reports zero-execution sessions: ${framework} ${scenario}`, async () => {
          await runScenario(scenario, sessions, ({ session, module, tests }) => {
            assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'skip'))
            for (const event of [session, module]) {
              assert.strictEqual(event.meta[TEST_STATUS], reason ? 'skip' : 'fail')
              assert.strictEqual(event.meta[TEST_SESSION_EMPTY_REASON], reason)
              assert.strictEqual(event.meta[TEST_SKIP_REASON], reason === 'all_tests_skipped'
                ? 'All tests were skipped'
                : reason === 'zero_test_shard'
                  ? 'No tests were assigned to this shard'
                  : reason === 'zero_tests' ? 'No tests were detected' : undefined)
            }
          }, exitCode, { framework })
        })
      }
    }

    it('reports parallel Jasmine workers as one session', async () => {
      await runScenario('parallel', 2, ({ session, suites, tests }) => {
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], 'true')
        assert.strictEqual(session.meta[TEST_STATUS], 'pass')
        assert.deepStrictEqual(
          suites.map(suite => suite.meta[TEST_SUITE]).sort(),
          ['first.e2e.js', 'second.e2e.js']
        )
        assert.deepStrictEqual(
          tests.map(test => test.meta['test.webdriverio.worker']).sort(),
          ['first', 'second']
        )
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 2)
      }, 0, { framework: 'jasmine' })
    })

    it('reports Jasmine statuses and a failure screenshot by default without global injection', async () => {
      await runScenario('jasmineStatuses', 1, ({ media, session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(suites[0].meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites[0].meta[TEST_SUITE], 'jasmine-statuses.e2e.js')
        assert.strictEqual(tests.length, 3)
        assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]).sort(), ['fail', 'pass', 'skip'])
        assert.strictEqual(
          tests.find(test => test.meta[TEST_STATUS] === 'pass').meta['test.webdriverio.worker'],
          'jasmine'
        )
        const failedTest = tests.find(test => test.meta[TEST_STATUS] === 'fail')
        assert.match(failedTest.meta['error.message'], /expected WebdriverIO/)
        assertFailureScreenshotUploaded(failedTest, media)
      }, 1, {
        env: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: undefined },
        expectedScreenshots: 1,
        framework: 'jasmine',
      })
    })

    it('reports failures before Jasmine loads', async () => {
      await runScenario('preFrameworkFailure', 0, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 0)
        assert.strictEqual(tests.length, 0)
      }, 1, { framework: 'jasmine' })
    })

    it('reports Jasmine specs that fail while loading', async () => {
      await runScenario('loadFailure', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(suites[0].meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites[0].meta[TEST_SUITE], 'load-fail.e2e.js')
        assert.strictEqual(tests.length, 0)
      }, 1, { framework: 'jasmine' })
    })

    it('reports sequential Jasmine workers as one session', async () => {
      await runScenario('serial', 2, ({ session, suites, tests }) => {
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], undefined)
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 2)
      }, 0, { framework: 'jasmine' })
    })

    it('reports grouped passing Jasmine behaviors from one worker', async () => {
      await runScenario('jasminePassing', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'pass')
        assert.strictEqual(suites.length, 5)
        assert.deepStrictEqual(
          suites.map(suite => [suite.meta[TEST_SUITE], suite.meta[TEST_STATUS]]).sort(),
          [
            ['empty.e2e.js', 'skip'],
            ['first.e2e.js', 'pass'],
            ['jasmine-hooks.e2e.js', 'pass'],
            ['runner-env.e2e.js', 'pass'],
            ['second.e2e.js', 'pass'],
          ]
        )
        assert.strictEqual(tests.length, 4)
        assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'pass'))
        const nonEmptySuites = suites.filter(suite => suite.meta[TEST_STATUS] !== 'skip')
        assertOneTestPerSuiteExecution(nonEmptySuites, tests)
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 1)
        assert.deepStrictEqual(
          tests.map(test => test.meta['test.webdriverio.worker']).filter(Boolean).sort(),
          ['first', 'runner-env-node-options', 'second']
        )
        const hookTest = tests.find(test => test.meta[TEST_SUITE] === 'jasmine-hooks.e2e.js')
        assert.strictEqual(hookTest.meta['test.webdriverio.jasmine.before-each'], 'active')
        assert.strictEqual(hookTest.meta['test.webdriverio.jasmine.after-each'], 'active')
      }, 0, { framework: 'jasmine' })
    })

    it('attributes a Jasmine hook-only failure to its grouped spec', async () => {
      await runScenario('hookFailure', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 2)
        assert.deepStrictEqual(
          suites.map(suite => [suite.meta[TEST_SUITE], suite.meta[TEST_STATUS]]).sort(),
          [
            ['first.e2e.js', 'pass'],
            ['hook-fail.e2e.js', 'fail'],
          ]
        )
        assertOneTestPerSuiteExecution(suites, tests)
      }, 1, { framework: 'jasmine' })
    })

    it('reports a Jasmine afterAll failure on its suite', async () => {
      await runScenario('jasmineAfterAllFailure', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(suites[0].meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites[0].meta[TEST_SUITE], 'jasmine-after-all-fail.e2e.js')
        assert.match(suites[0].meta['error.message'], /expected WebdriverIO Jasmine afterAll failure/)
        assert.strictEqual(tests.length, 1)
        assert.strictEqual(tests[0].meta[TEST_STATUS], 'pass')
      }, jasmineAfterAllFailureExitCode, { framework: 'jasmine' })
    })

    it('reports a Jasmine global afterAll failure on its suite', async () => {
      await runScenario('jasmineGlobalAfterAllFailure', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 2)
        assert.deepStrictEqual(
          suites.map(suite => [suite.meta[TEST_SUITE], suite.meta[TEST_STATUS]]).sort(),
          [
            ['first.e2e.js', 'pass'],
            ['jasmine-global-after-all-fail.e2e.js', 'fail'],
          ]
        )
        const failedSuite = suites.find(suite => suite.meta[TEST_STATUS] === 'fail')
        assert.match(failedSuite.meta['error.message'], /expected WebdriverIO Jasmine global afterAll failure/)
        assert.strictEqual(tests.length, 2)
        assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]), ['pass', 'pass'])
      }, jasmineAfterAllFailureExitCode, { framework: 'jasmine' })
    })

    it('starts Jasmine parent spans before tests when settings are delayed', async () => {
      getScenarioReceiver().setSettingsResponseDelay(1_000)

      await runScenario('jasmineDelayedSettings', 1, ({ session, module, suites, tests }) => {
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(tests.length, 1)
        const test = tests[0]
        const testEnd = test.start + BigInt(test.duration)

        for (const parent of [session, module, suites[0]]) {
          assert.ok(parent.start <= test.start)
          assert.ok(parent.start + BigInt(parent.duration) >= testEnd)
        }
      }, 0, { framework: 'jasmine' })
    })

    it('reports Jasmine whole-spec retries in one session', async () => {
      await runScenario('specFileRetries', 2, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'pass')
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], undefined)
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]).sort(), ['fail', 'pass'])
        assertOneTestPerSuiteExecution(suites, tests)

        const suiteStatusById = new Map(suites.map(suite => [
          suite.test_suite_id.toString(10),
          suite.meta[TEST_STATUS],
        ]))
        for (const test of tests) {
          assert.strictEqual(
            test.meta[TEST_STATUS],
            suiteStatusById.get(test.test_suite_id.toString(10))
          )
        }
      }, 0, { framework: 'jasmine' })
    })

    it('reports multiple Jasmine capabilities in one session', async () => {
      await runScenario('multipleCapabilities', 2, ({ session, suites, tests }) => {
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], 'true')
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 2)
        assertOneTestPerSuiteExecution(suites, tests)
      }, 0, { framework: 'jasmine' })
    })

    it('reports failures before Mocha loads', async () => {
      await runScenario('preFrameworkFailure', 0, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 0)
        assert.strictEqual(tests.length, 0)
      }, 1)
    })

    it('reports specs that fail while loading', async () => {
      await runScenario('loadFailure', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(suites[0].meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites[0].meta[TEST_SUITE], 'load-fail.e2e.js')
        assert.strictEqual(tests.length, 0)
      }, 1)
    })

    it('reports sequential workers as one session', async () => {
      await runScenario('serial', 2, ({ session, suites, tests }) => {
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], undefined)
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 2)
      })
    })

    it('reports grouped passing Mocha behaviors from one worker', async () => {
      await runScenario('mochaPassing', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'pass')
        assert.strictEqual(suites.length, 4)
        assert.strictEqual(tests.length, 4)
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 1)
        assertOneTestPerSuiteExecution(suites, tests)
        assert.deepStrictEqual(
          tests.map(test => test.meta['test.webdriverio.worker']).sort(),
          ['delay', 'first', 'runner-env-node-options', 'second']
        )
      })
    })

    it('attributes a hook-only failure to its grouped spec', async () => {
      await runScenario('hookFailure', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 1)
        assert.deepStrictEqual(
          suites.map(suite => [suite.meta[TEST_SUITE], suite.meta[TEST_STATUS]]).sort(),
          [
            ['first.e2e.js', 'pass'],
            ['hook-fail.e2e.js', 'fail'],
          ]
        )
      }, 1)
    })

    it('marks a spec filtered by mochaOpts.grep as skipped', async () => {
      await runScenario('grep', 1, ({ suites, tests }) => {
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 1)
        assert.deepStrictEqual(
          suites.map(suite => [suite.meta[TEST_SUITE], suite.meta[TEST_STATUS]]).sort(),
          [
            ['first.e2e.js', 'pass'],
            ['second.e2e.js', 'skip'],
          ]
        )
      })
    })

    it('reports mochaOpts.bail without leaving grouped suites open', async () => {
      await runScenario('bail', 1, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'fail')
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 1)
        assert.deepStrictEqual(
          suites.map(suite => [suite.meta[TEST_SUITE], suite.meta[TEST_STATUS]]).sort(),
          [
            ['fail.e2e.js', 'fail'],
            ['second.e2e.js', 'skip'],
          ]
        )
      }, 1)
    })

    it('reports native Mocha retries and captures only the failed attempt by default', async () => {
      await runScenario('retries', 1, ({ media, session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'pass')
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(suites[0].meta[TEST_STATUS], 'pass')
        assert.strictEqual(tests.length, 2)
        assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]).sort(), ['fail', 'pass'])
        assert.strictEqual(tests.filter(test => test.meta[TEST_IS_RETRY] === 'true').length, 1)
        assertFailureScreenshotUploaded(tests.find(test => test.meta[TEST_STATUS] === 'fail'), media)
      }, 0, {
        env: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: undefined },
        expectedScreenshots: 1,
      })
    })

    for (const framework of ['mocha', 'jasmine']) {
      it(`does not capture or upload ${framework} failure screenshots when explicitly disabled`, async () => {
        await runScenario(framework === 'mocha' ? 'retries' : 'jasmineStatuses', 1, ({ media, tests }) => {
          const failedTest = tests.find(test => test.meta[TEST_STATUS] === 'fail')
          assert.ok(failedTest)
          assert.strictEqual(failedTest.meta[TEST_FAILURE_SCREENSHOT_UPLOADED], undefined)
          assert.strictEqual(failedTest.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
          assert.strictEqual(media.length, 0)
        }, framework === 'mocha' ? 0 : 1, {
          env: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: 'false' },
          expectedScreenshots: 0,
          framework,
        })
      })
    }

    it('supports the Mocha TDD interface', async () => {
      await runScenario('tdd', 1, ({ suites, tests }) => {
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(tests.length, 1)
        assert.strictEqual(tests[0].meta['test.webdriverio.worker'], 'tdd')
      })
    })

    it('reports whole-spec retries in one session', async () => {
      await runScenario('specFileRetries', 2, ({ session, suites, tests }) => {
        assert.strictEqual(session.meta[TEST_STATUS], 'pass')
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], undefined)
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]).sort(), ['fail', 'pass'])
        assertOneTestPerSuiteExecution(suites, tests)

        const suiteStatusById = new Map(suites.map(suite => [
          suite.test_suite_id.toString(10),
          suite.meta[TEST_STATUS],
        ]))
        for (const test of tests) {
          assert.strictEqual(
            test.meta[TEST_STATUS],
            suiteStatusById.get(test.test_suite_id.toString(10))
          )
        }
      })
    })

    it('reports multiple capabilities in one session', async () => {
      await runScenario('multipleCapabilities', 2, ({ session, suites, tests }) => {
        assert.strictEqual(suites.length, 2)
        assert.strictEqual(tests.length, 2)
        assert.strictEqual(session.meta[MOCHA_IS_PARALLEL], 'true')
        assert.strictEqual(new Set(tests.map(test => test.metrics.process_id)).size, 2)
        assertOneTestPerSuiteExecution(suites, tests)
      })
    })

    it('flushes telemetry metrics before WebdriverIO exits', async () => {
      await runScenario('tdd', 1, ({ suites, telemetry, tests }) => {
        assert.strictEqual(suites.length, 1)
        assert.strictEqual(tests.length, 1)

        const metrics = telemetry
          .filter(({ payload }) => payload.request_type === 'generate-metrics')
          .flatMap(({ payload }) => payload.payload.series)
        const sketches = telemetry
          .filter(({ payload }) => payload.request_type === 'sketches')
          .flatMap(({ payload }) => payload.payload.series)

        assert.ok(
          metrics.some(({ metric }) => metric === 'test_session'),
          `expected test_session telemetry metric, got: ${JSON.stringify(metrics)}`
        )
        assert.ok(
          metrics.some(({ metric, tags }) =>
            metric === 'event_finished' &&
            tags.includes('event_type:test') &&
            tags.includes('test_framework:webdriverio')
          ),
          `expected worker test event_finished telemetry metric, got: ${JSON.stringify(metrics)}`
        )
        assert.ok(
          metrics.some(({ metric, tags }) =>
            metric === 'endpoint_payload.requests' &&
            tags.includes('endpoint:test_cycle')
          ),
          `expected test_cycle endpoint_payload.requests telemetry metric, got: ${JSON.stringify(metrics)}`
        )
        assert.ok(
          sketches.some(({ metric, tags }) =>
            metric === 'endpoint_payload.requests_ms' &&
            tags.includes('endpoint:test_cycle')
          ),
          `expected test_cycle endpoint_payload.requests_ms telemetry sketch, got: ${JSON.stringify(sketches)}`
        )
      }, 0, {
        env: { DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'true' },
      })
    })
  })
}
