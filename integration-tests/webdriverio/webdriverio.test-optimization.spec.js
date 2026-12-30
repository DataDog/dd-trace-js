'use strict'

const assert = require('node:assert/strict')
const { exec, execFileSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const { satisfies } = require('semver')

const {
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
  sandboxCwd,
  useSandbox,
} = require('../helpers')
const { FakeCiVisIntake } = require('../ci-visibility-intake')
const {
  DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS,
  DI_DEBUG_ERROR_PREFIX,
  DI_ERROR_DEBUG_INFO_CAPTURED,
  TEST_BROWSER_NAME,
  TEST_BROWSER_VERSION,
  TEST_CODE_COVERAGE_ENABLED,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_FINAL_STATUS,
  TEST_FAILURE_VIDEO_UPLOADED,
  TEST_FAILURE_VIDEO_UPLOAD_ERROR,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_IS_MODIFIED,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_IS_RUM_ACTIVE,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION,
  TEST_NAME,
  TEST_RETRY_REASON,
  TEST_RETRY_REASON_TYPES,
  TEST_SOURCE_END,
  TEST_SOURCE_FILE,
  TEST_SOURCE_START,
  TEST_STATUS,
  TEST_SUITE,
} = require('../../packages/dd-trace/src/plugins/util/test')
const { getWebdriverioVersions, resolveWebdriverioVersion } = require('./versions')
const requestedVersion = process.env.WEBDRIVERIO_VERSION
const versions = getWebdriverioVersions(requestedVersion)
// CI runs each adapter in its own job; together they exceed the CI time budget.
const frameworks = process.env.WEBDRIVERIO_ADAPTER ? [process.env.WEBDRIVERIO_ADAPTER] : ['mocha', 'jasmine']

const SETTINGS_PATH = '/api/v2/libraries/tests/services/setting'
const KNOWN_TESTS_PATH = '/api/v2/ci/libraries/tests'
const SKIPPABLE_TESTS_PATH = '/api/v2/ci/tests/skippable'
const TEST_MANAGEMENT_PATH = '/api/v2/test/libraries/test-management/tests'

/**
 * Starts the minimal W3C WebDriver endpoint required by WebdriverIO workers.
 *
 * @returns {Promise<{
 *   port: number,
 *   server: import('node:http').Server,
 *   getSessionCount: () => number,
 *   getRequests: () => Array<{
 *     body: {cookie?: {value: string}}|undefined,
 *     method: string|undefined,
 *     pageUrl: string|undefined,
 *     url: string|undefined
 *   }>
 * }>}
 */
function startWebDriverServer () {
  let sessionCount = 0
  let currentWindowHandle
  let windowHandles
  const windowUrls = new Map()
  const requests = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.once('end', () => {
      const isNewSession = request.method === 'POST' && request.url === '/session'
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
      const pageUrl = windowUrls.get(currentWindowHandle)
      let value = null

      if (isNewSession) {
        sessionCount++
        currentWindowHandle = 'window-a'
        windowHandles = ['window-a']
        windowUrls.clear()
        windowUrls.set(currentWindowHandle, 'about:blank')
        value = {
          sessionId: `webdriverio-${sessionCount}`,
          capabilities: {
            browserName: 'chrome',
            browserVersion: 'test',
            'goog:chromeOptions': {},
            platformName: process.platform,
            unhandledPromptBehavior: body.capabilities.alwaysMatch.unhandledPromptBehavior ??
              'dismiss and notify',
          },
        }
      } else if (request.method === 'GET' && request.url?.endsWith('/screenshot')) {
        value = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='
      } else if (request.method === 'GET' && request.url === '/status') {
        value = { ready: true, message: '' }
      } else if (request.method === 'GET' && request.url?.endsWith('/window')) {
        value = currentWindowHandle
      } else if (request.method === 'GET' && request.url?.endsWith('/window/handles')) {
        value = windowHandles
      } else if (request.method === 'POST' && request.url?.endsWith('/window')) {
        currentWindowHandle = body.handle
      } else if (request.method === 'DELETE' && request.url?.endsWith('/window')) {
        windowHandles = windowHandles.filter(windowHandle => windowHandle !== currentWindowHandle)
        windowUrls.delete(currentWindowHandle)
        currentWindowHandle = windowHandles[0]
        value = windowHandles
      } else if (request.method === 'GET' && request.url?.endsWith('/url')) {
        value = windowUrls.get(currentWindowHandle)
      } else if (request.method === 'POST' && request.url?.endsWith('/url')) {
        windowUrls.set(currentWindowHandle, body.url)
      } else if (request.method === 'POST' && request.url?.endsWith('/execute/sync')) {
        if (body.script.includes('getInternalContext')) {
          value = { isRumActive: true, isRumInstrumented: true, rumSamplingRate: 100 }
        } else {
          value = true
        }
      }

      requests.push({
        body,
        method: request.method,
        pageUrl,
        url: request.url,
      })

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
        getRequests: () => requests,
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
  return new Promise(resolve => server.close(resolve))
}

/**
 * Gets all test events from intake payloads.
 *
 * @param {object[]} payloads
 * @returns {object[]}
 */
function getEvents (payloads) {
  return payloads
    .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
    .flatMap(({ payload }) => payload.events)
    // Screenshot uploads can reorder exports; trace clocks can also overlap for very short attempts.
    // Use retry/final-status tags to keep initial and final attempts at the ends of each test's sequence.
    .sort(({ content: a }, { content: b }) => {
      const retryOrder = Number(a.meta[TEST_IS_RETRY] === 'true') - Number(b.meta[TEST_IS_RETRY] === 'true')
      const finalOrder = Number(TEST_FINAL_STATUS in a.meta) - Number(TEST_FINAL_STATUS in b.meta)
      return retryOrder || finalOrder || (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)
    })
}

/**
 * Counts intake requests for one endpoint.
 *
 * @param {object[]} payloads
 * @param {string} requestPath
 */
function countRequests (payloads, requestPath) {
  return payloads.filter(({ url }) => url.endsWith(requestPath)).length
}

/**
 * Gets automatic log-submission requests from intake payloads.
 *
 * @param {object[]} payloads
 * @returns {object[]}
 */
function getLogRequests (payloads) {
  return payloads.filter(({ url }) => url.startsWith('/api/v2/logs?'))
}

/** @param {object[]} payloads - Events and media received from a managed retry run */
function assertFailureVideos (payloads) {
  const videos = payloads.filter(({ media }) => media?.contentType === 'video/webm')
  const tests = getEvents(payloads).filter(event => event.type === 'test').map(event => event.content)
  const failedTests = tests.filter(test => test.meta[TEST_STATUS] === 'fail')
  assert.ok(failedTests.length > 0)
  assert.strictEqual(videos.length, failedTests.length)
  for (const test of tests) {
    const failed = test.meta[TEST_STATUS] === 'fail'
    assert.strictEqual(test.meta[TEST_FAILURE_VIDEO_UPLOADED], failed ? 'true' : undefined)
    assert.strictEqual(test.meta[TEST_FAILURE_VIDEO_UPLOAD_ERROR], undefined)
    assert.strictEqual(videos.filter(({ media }) => media.traceId === test.trace_id.toString()).length, failed ? 1 : 0)
  }
}

for (const version of versions) {
  describe(`webdriverio@${version} Test Optimization`, function () {
    this.timeout(90_000)

    let childProcess
    let cwd
    let receiver
    let testOutput = ''
    let webDriver

    const resolvedWebdriverioVersion = resolveWebdriverioVersion(version)
    const jasmineSuiteHookFailureExitCode = satisfies(resolvedWebdriverioVersion, '>=10.2.0') ? 1 : 0

    const dependencies = [
      `@wdio/cli@${version}`,
      `@wdio/jasmine-framework@${version}`,
      `@wdio/local-runner@${version}`,
      `@wdio/mocha-framework@${version}`,
    ]
    if (version === 'latest') {
      dependencies.push('bunyan', 'pino', 'winston')
    }

    useSandbox(dependencies, true, [
      './integration-tests/webdriverio/fixtures/*',
      './integration-tests/ci-visibility/dynamic-instrumentation/dependency.js',
    ])

    before(async function () {
      cwd = sandboxCwd()
      webDriver = await startWebDriverServer()

      execFileSync('git', ['switch', '-c', 'feature-branch'], { cwd })
      fs.appendFileSync(path.join(cwd, 'impacted.e2e.js'), '\n// modified by the integration test\n')
      fs.appendFileSync(
        path.join(cwd, 'subdirectory', 'nested-impacted.e2e.js'),
        '\n// modified by the integration test\n'
      )
      const file = path.join(cwd, 'impacted-retries.e2e.mjs')
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('1 + 2, 3', '1 + 3, 4'))
      const transformed = path.join(cwd, 'transformed.e2e.js')
      fs.writeFileSync(transformed, fs.readFileSync(transformed, 'utf8').replaceAll('1 + 2', '2 + 1'))
      execFileSync('git', [
        'add', 'impacted.e2e.js', 'subdirectory/nested-impacted.e2e.js',
        'impacted-retries.e2e.mjs', 'transformed.e2e.js',
      ], { cwd })
      execFileSync('git', ['commit', '-m', 'modify impacted test'], { cwd })
    })

    after(async function () {
      await stopServer(webDriver?.server)
    })

    beforeEach(async function () {
      receiver = await new FakeCiVisIntake().start()
    })

    afterEach(async function () {
      childProcess?.kill()
      testOutput = ''
      await receiver.stop()
    })

    /**
     * Runs one WebdriverIO Test Optimization scenario.
     *
     * @param {'mocha'|'jasmine'} framework
     * @param {string} scenario
     * @param {number} expectedWebDriverSessions
     * @param {(payloads: object[], requests: object[]) => void} assertPayloads
     * @param {object} [extraEnvironment]
     * @param {number} [expectedExitCode]
     * @param {string} [workingDirectory]
     * @returns {Promise<void>}
     */
    async function runFrameworkScenario (
      framework,
      scenario,
      expectedWebDriverSessions,
      assertPayloads,
      extraEnvironment = {},
      expectedExitCode = 0,
      workingDirectory = cwd
    ) {
      const exclusionLedger = path.join(cwd, 'exclusion-executions.jsonl')
      if (scenario.startsWith('exclusions')) fs.rmSync(exclusionLedger, { force: true })
      const initialWebDriverSessionCount = webDriver.getSessionCount()
      const initialWebDriverRequestCount = webDriver.getRequests().length
      const executable = path.join(cwd, 'node_modules', '.bin', 'wdio')
      childProcess = exec(`"${executable}" run ./wdio.conf.js`, {
        cwd: workingDirectory,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE: 'false',
          NODE_OPTIONS: '-r dd-trace/ci/init --import dd-trace/register.js',
          DD_TEST_SESSION_NAME: 'webdriverio-test-optimization',
          GITHUB_BASE_REF: '',
          WEBDRIVERIO_FRAMEWORK: framework,
          WEBDRIVERIO_SCENARIO: scenario,
          ...(scenario.startsWith('exclusions') && { WEBDRIVERIO_EXCLUSIONS_LEDGER: exclusionLedger }),
          WEBDRIVER_PORT: String(webDriver.port),
          ...extraEnvironment,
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
        payloads => assertPayloads(
          payloads,
          webDriver.getRequests().slice(initialWebDriverRequestCount)
        ),
        // WebdriverIO worker and coordinator shutdown wait for pending exports.
        { gracePeriod: 0, hardTimeout: 60_000 }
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
      assert.doesNotMatch(testOutput, /WebdriverIO Test Optimization .* error/)
      assert.strictEqual(
        webDriver.getSessionCount() - initialWebDriverSessionCount,
        expectedWebDriverSessions
      )
    }

    for (const framework of frameworks) {
      describe(`${framework} adapter`, function () {
        /**
         * Runs one optimization scenario for this adapter.
         *
         * @param {string} scenario
         * @param {number} expectedWebDriverSessions
         * @param {(payloads: object[], requests: object[]) => void} assertPayloads
         * @param {object} [extraEnvironment]
         * @param {number} [expectedExitCode]
         * @param {string} [workingDirectory]
         * @returns {Promise<void>}
         */
        function runScenario (
          scenario,
          expectedWebDriverSessions,
          assertPayloads,
          extraEnvironment,
          expectedExitCode,
          workingDirectory
        ) {
          return runFrameworkScenario(
            framework,
            scenario,
            expectedWebDriverSessions,
            assertPayloads,
            extraEnvironment,
            expectedExitCode,
            workingDirectory
          )
        }

        it('round-trips trace, span, and parent IDs from a parallel worker', async () => {
          await runScenario('workerIds', 2, payloads => {
            const spans = getEvents(payloads)
              .filter(({ type, content }) => type === 'span' && content.name === 'webdriverio.worker.ids')
            assert.strictEqual(spans.length, 1)
            const { content: span } = spans[0]
            assert.strictEqual(span.meta['ipc.transport'], 'fork')
            assert.strictEqual(span.meta['_dd.p.tid'], '1234567890abcdef')
            assert.strictEqual(span.trace_id, 0xfedcba9876543210n)
            assert.strictEqual(span.parent_id, 0xabcdef0123456789n)
            assert.strictEqual(span.span_id, BigInt(span.meta['ipc.span_id']))
          }, {
            DD_TRACE_PROPAGATION_STYLE_EXTRACT: 'datadog,tracecontext',
            DD_INJECT_FORCE: 'true',
          })
        })

        describe('automation exclusions', () => {
          const protectedFile = 'test-exclusions-protected.e2e.js'
          const protectedName = 'WebdriverIO protected exclusion critical check'
          const passingFile = 'test-exclusions-passing.e2e.js'
          const passingNames = ['WebdriverIO passing exclusions excluded', 'WebdriverIO passing exclusions control']

          /** @param {object[]} payloads */
          function getTests (payloads) {
            const tests = getEvents(payloads).filter(event => event.type === 'test').map(event => event.content)
            const ledgerFile = path.join(cwd, 'exclusion-executions.jsonl')
            const ledger = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8').trim().split('\n') : []
            const expected = {}
            for (const test of tests) {
              if (test.meta[TEST_STATUS] !== 'skip') {
                expected[test.meta[TEST_NAME]] = (expected[test.meta[TEST_NAME]] || 0) + 1
              }
            }
            const actual = {}
            for (const name of ledger) actual[name] = (actual[name] || 0) + 1
            assert.deepStrictEqual(actual, expected,
              'native callback ledger must match the separately asserted events')
            return tests
          }

          /** @param {Record<string, Record<string, {properties: object}>>} suites */
          function setProperties (suites) {
            receiver.setTestManagementTests({
              webdriverio: {
                suites: Object.fromEntries(Object.entries(suites).map(([file, tests]) => [file, { tests }])),
              },
            })
          }

          it('preserves assignments, skips and generated cases with combined exclusions', async () => {
            const file = 'test-exclusions.e2e.js'
            const names = [
              'protected failure', 'excluded failure', 'retry control', 'disabled control', 'quarantined control',
              'developer skipped', 'pending suite inherited skip', 'parameter case 1', 'parameter case 2',
            ]
            const protectedNames = ['protected failure', 'parameter case 1', 'parameter case 2']
            receiver.setSettings({
              flaky_test_retries_enabled: true,
              known_tests_enabled: true,
              test_management: { enabled: true, attempt_to_fix_retries: 2 },
            })
            receiver.setKnownTests({ webdriverio: { [file]: names.map(name => `WebdriverIO exclusions ${name}`) } })
            setProperties({
              [file]: Object.fromEntries([
                ...protectedNames.map(name => [`WebdriverIO exclusions ${name}`, {
                  properties: { disabled: true, quarantined: true, attempt_to_fix: true },
                }]),
                ['WebdriverIO exclusions disabled control', { properties: { disabled: true, attempt_to_fix: true } }],
                ['WebdriverIO exclusions quarantined control', {
                  properties: { quarantined: true, attempt_to_fix: true },
                }],
              ]),
            })
            await runScenario('exclusions', 1, payloads => {
              const tests = getTests(payloads)
              assert.strictEqual(tests.length, 11)
              for (const name of names) {
                const runs = tests.filter(test => test.meta[TEST_NAME] === `WebdriverIO exclusions ${name}`)
                assert.strictEqual(runs.length, name === 'retry control' ? 3 : 1, name)
                for (const run of runs) {
                  const protectedTest = protectedNames.includes(name) ||
                    ['developer skipped', 'pending suite inherited skip'].includes(name)
                  assert.strictEqual(run.meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION],
                    protectedTest ? 'true' : undefined, name)
                  assert.strictEqual(run.meta[TEST_MANAGEMENT_NO_AUTO_RETRY],
                    name === 'retry control' ? undefined : 'true', name)
                  if (name !== 'retry control') {
                    assert.strictEqual(run.meta[TEST_IS_RETRY], undefined, name)
                    assert.strictEqual(run.meta[TEST_RETRY_REASON], undefined, name)
                    assert.strictEqual(run.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], undefined, name)
                  }
                  const skipped = ['disabled control', 'developer skipped', 'pending suite inherited skip']
                    .includes(name)
                  assert.strictEqual(run.meta[TEST_STATUS], skipped ? 'skip' : 'fail', name)
                  if (protectedNames.includes(name)) {
                    for (const tag of [TEST_MANAGEMENT_IS_DISABLED, TEST_MANAGEMENT_IS_QUARANTINED,
                      TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX]) assert.strictEqual(run.meta[tag], 'true', name)
                  }
                }
              }
              const quarantined = tests.find(test => test.meta[TEST_NAME].endsWith('quarantined control'))
              assert.strictEqual(quarantined.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
              assert.strictEqual(quarantined.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
              assert.strictEqual(quarantined.meta[TEST_FINAL_STATUS], 'skip')
            }, { DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2' }, 1)
          })

          it('keeps new-test discovery while excluding EFD', async () => {
            receiver.setSettings({
              early_flake_detection: { enabled: true, faulty_session_threshold: 100, slow_test_retries: { '5s': 2 } },
              known_tests_enabled: true,
            })
            receiver.setKnownTests({ webdriverio: { [passingFile]: ['unrelated known test'] } })
            await runScenario('exclusionsPassing', 1, payloads => {
              const tests = getTests(payloads)
              const excluded = tests.filter(test => test.meta[TEST_NAME] === passingNames[0])
              const control = tests.filter(test => test.meta[TEST_NAME] === passingNames[1])
              assert.strictEqual(excluded.length, 1)
              assert.strictEqual(control.length, 3)
              assert.strictEqual(excluded[0].meta[TEST_IS_NEW], 'true')
              assert.strictEqual(excluded[0].meta[TEST_MANAGEMENT_NO_AUTO_RETRY], 'true')
              assert.strictEqual(excluded[0].meta[TEST_IS_RETRY], undefined)
              assert.ok(control.slice(1).every(test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd))
            })
          })

          it('excludes Attempt to Fix while preserving its assignment', async () => {
            receiver.setSettings({
              known_tests_enabled: true,
              test_management: { enabled: true, attempt_to_fix_retries: 2 },
            })
            receiver.setKnownTests({ webdriverio: { [passingFile]: passingNames } })
            setProperties({
              [passingFile]: Object.fromEntries(passingNames.map(name => [name, {
                properties: { attempt_to_fix: true },
              }])),
            })
            await runScenario('exclusionsPassing', 1, payloads => {
              const tests = getTests(payloads)
              const [excluded] = tests.filter(test => test.meta[TEST_NAME] === passingNames[0])
              assert.strictEqual(tests.length, 4)
              assert.ok(excluded)
              assert.strictEqual(excluded.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
              assert.strictEqual(excluded.meta[TEST_MANAGEMENT_NO_AUTO_RETRY], 'true')
              assert.strictEqual(excluded.meta[TEST_IS_RETRY], undefined)
              assert.strictEqual(excluded.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], undefined)
              const control = tests.filter(test => test.meta[TEST_NAME] === passingNames[1])
              assert.strictEqual(control.length, 3)
              assert.ok(control.slice(1).every(test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atf))
            })
          })

          it('preserves native retries without attributing them to Datadog', async () => {
            receiver.setSettings({ flaky_test_retries_enabled: true })
            await runScenario('exclusionsNative', 1, payloads => {
              const tests = getTests(payloads)
              assert.strictEqual(tests.length, 2)
              assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]), ['fail', 'pass'])
              assert.ok(tests.every(test => test.meta[TEST_MANAGEMENT_NO_AUTO_RETRY] === 'true'))
              assert.strictEqual(tests[0].meta[TEST_RETRY_REASON], undefined)
              assert.strictEqual(tests[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.ext)
            })
          })

          for (const [passing, retryExcluded] of [[false, false], [true, false], [false, true], [true, true]]) {
            const outcome = passing ? 'passing' : 'failing'
            it(`protects a sole ${outcome} test (retryExcluded=${retryExcluded})`, async () => {
              receiver.setSettings({ known_tests_enabled: true, test_management: { enabled: true } })
              receiver.setKnownTests({ webdriverio: { [protectedFile]: [protectedName] } })
              setProperties({
                [protectedFile]: {
                  [protectedName]: {
                    properties: { disabled: true, quarantined: true },
                  },
                },
              })
              await runScenario('exclusionsProtected', 1, payloads => {
                const tests = getTests(payloads)
                assert.strictEqual(tests.length, 1)
                const [test] = tests
                assert.strictEqual(test.meta[TEST_STATUS], passing ? 'pass' : 'fail')
                assert.strictEqual(test.meta[TEST_FINAL_STATUS], passing ? 'pass' : 'fail')
                assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
                assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
                assert.strictEqual(test.meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION], 'true')
                assert.strictEqual(test.meta[TEST_MANAGEMENT_NO_AUTO_RETRY], retryExcluded ? 'true' : undefined)
              }, {
                WEBDRIVERIO_EXCLUSIONS_PASS: String(passing),
                WEBDRIVERIO_EXCLUSIONS_ALLOW_RETRIES: String(!retryExcluded),
              }, passing ? 0 : 1)
            })
          }

          it('lets failure protection recover through ATR', async () => {
            receiver.setSettings({
              flaky_test_retries_enabled: true,
              known_tests_enabled: true,
              test_management: { enabled: true },
            })
            receiver.setKnownTests({ webdriverio: { [protectedFile]: [protectedName] } })
            setProperties({
              [protectedFile]: {
                [protectedName]: {
                  properties: { disabled: true, quarantined: true },
                },
              },
            })
            await runScenario('exclusionsProtected', 1, payloads => {
              const tests = getTests(payloads)
              assert.strictEqual(tests.length, 2)
              assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]), ['fail', 'pass'])
              assert.ok(tests.every(test => test.meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] === 'true'))
              assert.ok(tests.every(test => test.meta[TEST_MANAGEMENT_NO_AUTO_RETRY] === undefined))
              assert.strictEqual(tests[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
            }, { WEBDRIVERIO_EXCLUSIONS_ALLOW_RETRIES: 'true', WEBDRIVERIO_EXCLUSIONS_RECOVER: 'true' })
          })

          it('restores quarantine and ATR eligibility after annotations are removed', async () => {
            receiver.setSettings({
              flaky_test_retries_enabled: true,
              known_tests_enabled: true,
              test_management: { enabled: true },
            })
            receiver.setKnownTests({ webdriverio: { [protectedFile]: [protectedName] } })
            setProperties({ [protectedFile]: { [protectedName]: { properties: { quarantined: true } } } })
            for (const annotated of [true, false]) {
              await runScenario('exclusionsProtected', 1, payloads => {
                const tests = getTests(payloads)
                assert.strictEqual(tests.length, annotated ? 1 : 3)
                for (const test of tests) {
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION],
                    annotated ? 'true' : undefined)
                  assert.strictEqual(test.meta[TEST_MANAGEMENT_NO_AUTO_RETRY], annotated ? 'true' : undefined)
                }
              }, { DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2', WEBDRIVERIO_EXCLUSIONS_APPLY: String(annotated) },
              annotated ? 1 : 0)
            }
          })
        })

        if (version === 'latest') {
          describe('automatic log submission', () => {
            const loggers = {
              bunyan: { level: 30, messageKey: 'msg' },
              pino: { level: 30, messageKey: 'msg' },
              winston: { level: 'info', messageKey: 'message' },
            }
            const loggerNames = Object.keys(loggers)

            /**
             * @param {boolean} [includesTraceIds]
             */
            function assertLoggerOutput (includesTraceIds = false) {
              const lines = testOutput.split('\n')
              for (const loggerName of loggerNames) {
                const line = lines.find(line => line.includes(`Hello from WebdriverIO ${loggerName}!`))
                assert.ok(line)
                if (includesTraceIds) {
                  assert.match(line, /span_id/)
                }
              }
            }

            it('submits correlated logs from supported loggers and the global console', async () => {
              await runScenario('automaticLogSubmission', 1, payloads => {
                const logRequests = getLogRequests(payloads)
                const tests = getEvents(payloads).filter(event => event.type === 'test').map(event => event.content)
                assert.strictEqual(tests.length, 2)
                const test = tests.find(test => test.meta[TEST_SUITE] === 'automatic-log-submission.e2e.js')
                const expectedUrls = new Set(loggerNames.map(loggerName =>
                  `/api/v2/logs?ddsource=${loggerName}&service=my-service`))
                expectedUrls.add('/api/v2/logs?ddsource=nodejs&service=my-service')

                assert.ok(logRequests.length > 0)
                for (const logRequest of logRequests) {
                  assert.ok(expectedUrls.has(logRequest.url))
                  assert.strictEqual(logRequest.headers['dd-api-key'], '1')
                  assert.strictEqual(logRequest.headers['content-type'], 'application/json')
                }
                for (const [loggerName, { level: expectedLevel, messageKey }] of Object.entries(loggers)) {
                  const loggerRequests = logRequests.filter(({ url }) =>
                    url === `/api/v2/logs?ddsource=${loggerName}&service=my-service`)

                  assert.ok(loggerRequests.length > 0)
                  const logMessages = loggerRequests.flatMap(({ logMessage }) => logMessage)
                  assert.strictEqual(logMessages.length, 2)

                  const logMessage = logMessages.find(
                    logMessage => logMessage[messageKey] === `Hello from WebdriverIO ${loggerName}!`
                  )
                  const afterHookLogMessage = logMessages.find(
                    logMessage => logMessage[messageKey] === `Hello from WebdriverIO ${loggerName} after hook!`
                  )

                  assert.ok(logMessage)
                  assert.strictEqual(logMessage.level, expectedLevel)
                  assert.deepStrictEqual(Object.keys(logMessage.dd).sort(), ['service', 'span_id', 'trace_id'])
                  assert.strictEqual(logMessage.dd.service, 'my-service')
                  assert.strictEqual(logMessage.dd.span_id, test.span_id.toString())
                  assert.strictEqual(logMessage.dd.trace_id, test.trace_id.toString())
                  assert.ok(afterHookLogMessage)
                  assert.strictEqual(afterHookLogMessage.level, expectedLevel)
                }

                const consoleLogRequests = logRequests.filter(({ url }) =>
                  url === '/api/v2/logs?ddsource=nodejs&service=my-service')
                const messages = consoleLogRequests.flatMap(({ logMessage }) => logMessage)
                const message = messages.find(({ message }) =>
                  message === 'WebdriverIO console warning: details')
                const consoleTest = tests.find(test =>
                  test.meta[TEST_SUITE] === 'automatic-console-log-submission.e2e.js')

                assert.ok(message)
                assert.strictEqual(message.status, 'warn')
                assert.deepStrictEqual(Object.keys(message.dd).sort(), ['service', 'span_id', 'trace_id'])
                assert.strictEqual(message.dd.service, 'my-service')
                assert.strictEqual(message.dd.span_id, consoleTest.span_id.toString())
                assert.strictEqual(message.dd.trace_id, consoleTest.trace_id.toString())
              }, {
                DD_AGENTLESS_LOG_SUBMISSION_ENABLED: '1',
                DD_AGENTLESS_LOG_SUBMISSION_URL: `http://127.0.0.1:${receiver.port}`,
                DD_SERVICE: 'my-service',
              })

              assertLoggerOutput()
            })

            it('does not submit logs when automatic submission is disabled', async () => {
              await runScenario('automaticLogSubmission', 1, payloads => {
                assert.strictEqual(getLogRequests(payloads).length, 0)
              }, {
                DD_AGENTLESS_LOG_SUBMISSION_URL: `http://127.0.0.1:${receiver.port}`,
                DD_SERVICE: 'my-service',
              })

              assertLoggerOutput(true)
            })

            it('does not submit logs when the API key is missing', async () => {
              await runScenario('automaticLogSubmission', 1, payloads => {
                assert.strictEqual(getLogRequests(payloads).length, 0)
              }, {
                ...getCiVisEvpProxyConfig(receiver.port),
                DD_AGENTLESS_LOG_SUBMISSION_ENABLED: '1',
                DD_AGENTLESS_LOG_SUBMISSION_URL: `http://127.0.0.1:${receiver.port}`,
                DD_API_KEY: '',
                DD_SERVICE: 'my-service',
                NODE_OPTIONS: '-r dd-trace/ci/init --import dd-trace/register.js',
              })

              assertLoggerOutput(true)
            })
          })
        }

        it('does not correlate classic WebDriver tests with RUM sessions', async () => {
          const scenario = framework === 'jasmine' ? 'jasmineRumAndRetry' : 'rum'
          await runScenario(scenario, 1, (payloads, requests) => {
            const tests = getEvents(payloads)
              .filter(event => event.type === 'test')
              .map(event => event.content)
            const rumTests = tests.filter(test => test.meta[TEST_SUITE].startsWith('rum'))
            const navigatedTest = rumTests.find(test =>
              test.meta[TEST_NAME].endsWith('correlates the RUM session with the test execution'))

            assert.strictEqual(rumTests.length, 3)
            assert.ok(rumTests.every(test => test.meta[TEST_IS_RUM_ACTIVE] === undefined))
            assert.strictEqual(navigatedTest.meta[TEST_BROWSER_NAME], 'chrome')
            assert.strictEqual(navigatedTest.meta[TEST_BROWSER_VERSION], 'test')
            assert.ok(requests.some(({ url }) => url?.endsWith('/refresh')))
            assert.strictEqual(requests.some(({ url }) => url?.includes('/cookie')), false)
            assert.strictEqual(requests.some(({ url }) => url?.endsWith('/chromium/send_command')), false)

            if (framework === 'jasmine') {
              const retryTests = tests.filter(test => test.meta[TEST_SUITE] === 'jasmine-retry.e2e.js')
              assert.strictEqual(retryTests.length, 2)
              assert.deepStrictEqual(retryTests.map(test => test.meta[TEST_STATUS]), ['fail', 'pass'])
              assert.strictEqual(retryTests[0].meta[TEST_IS_RETRY], undefined)
              assert.strictEqual(retryTests[1].meta[TEST_IS_RETRY], 'true')
              assert.strictEqual(retryTests[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.ext)
            }
          })
        })

        it('requests enabled data once and keeps TIA disabled across parallel workers', async () => {
          receiver.setSettings({
            code_coverage: true,
            coverage_report_upload_enabled: true,
            impacted_tests_enabled: true,
            itr_enabled: true,
            known_tests_enabled: true,
            test_management: { enabled: true },
            tests_skipping: true,
          })
          receiver.setKnownTests({ webdriverio: {} })
          receiver.setTestManagementTests({ webdriverio: { suites: {} } })

          await runScenario('parallel', 2, payloads => {
            assert.strictEqual(countRequests(payloads, SETTINGS_PATH), 1)
            assert.strictEqual(countRequests(payloads, KNOWN_TESTS_PATH), 1)
            assert.deepStrictEqual(receiver.getTestManagementRequestModules(), [undefined])
            assert.strictEqual(countRequests(payloads, SKIPPABLE_TESTS_PATH), 0)
            assert.strictEqual(countRequests(payloads, '/api/v2/citestcov'), 0)

            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const tests = events.filter(event => event.type === 'test')

            assert.strictEqual(tests.length, 2)
            assert.strictEqual(session.meta[TEST_ITR_SKIPPING_ENABLED], 'false')
            assert.strictEqual(session.meta[TEST_CODE_COVERAGE_ENABLED], 'false')
            assert.strictEqual(session.meta[TEST_MANAGEMENT_ENABLED], 'true')
          })
        })

        it('retries new tests and reports passing EFD statuses', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
            known_tests_enabled: true,
          })
          receiver.setKnownTests({ webdriverio: {} })

          const scenario = framework === 'jasmine' ? 'jasmineEfdPassing' : 'efd'
          await runScenario(scenario, 1, payloads => {
            assertFailureVideos(payloads)
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const efdSuite = suites.find(suite => suite.meta[TEST_SUITE] === 'efd.e2e.js')
            const efdTests = tests.filter(test => test.meta[TEST_NAME].endsWith('retries a new test'))

            assert.strictEqual(countRequests(payloads, KNOWN_TESTS_PATH), 1)
            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], 'true')
            assert.strictEqual(
              session.meta[TEST_STATUS],
              'pass',
              JSON.stringify(efdTests.map(test => test.meta))
            )
            assert.strictEqual(efdSuite.meta[TEST_STATUS], 'pass')
            assert.strictEqual(efdTests.length, 3)
            assert.deepStrictEqual(efdTests.map(test => test.meta[TEST_STATUS]), ['fail', 'pass', 'fail'])
            assert.strictEqual(efdTests.filter(test => test.meta[TEST_IS_RETRY] === 'true').length, 2)
            for (const test of efdTests) {
              assert.strictEqual(test.meta[TEST_IS_NEW], 'true')
            }
            for (const test of efdTests.slice(1)) {
              assert.strictEqual(test.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
            }
            if (framework === 'jasmine') {
              const passingTests = tests.filter(test => test.meta[TEST_NAME].endsWith('passes'))
              const skippedTests = tests.filter(test => test.meta[TEST_NAME].endsWith('stays skipped'))
              const selectedTests = tests.filter(test => test.meta[TEST_NAME].endsWith('runs selected test'))
              const filteredTests = tests.filter(test => test.meta[TEST_NAME].endsWith('stays filtered'))

              assert.strictEqual(suites.length, 3)
              assert.ok(suites.every(suite => suite.meta[TEST_STATUS] === 'pass'))
              assert.strictEqual(passingTests.length, 3)
              assert.ok(passingTests.every(test => test.meta[TEST_STATUS] === 'pass'))
              assert.strictEqual(
                passingTests.filter(test => test.meta[TEST_FINAL_STATUS] === 'pass').length,
                1
              )
              assert.strictEqual(skippedTests.length, 1)
              assert.strictEqual(skippedTests[0].meta[TEST_STATUS], 'skip')
              assert.strictEqual(skippedTests[0].meta[TEST_FINAL_STATUS], 'skip')
              assert.strictEqual(skippedTests[0].meta[TEST_IS_NEW], 'true')
              assert.strictEqual(skippedTests[0].meta[TEST_IS_RETRY], undefined)
              assert.strictEqual(skippedTests[0].meta[TEST_HAS_FAILED_ALL_RETRIES], undefined)
              assert.strictEqual(selectedTests.length, 3)
              assert.ok(selectedTests.every(test => test.meta[TEST_STATUS] === 'pass'))
              assert.strictEqual(filteredTests.length, 1)
              assert.strictEqual(filteredTests[0].meta[TEST_STATUS], 'skip')
              assert.strictEqual(filteredTests[0].meta[TEST_FINAL_STATUS], 'skip')
              assert.strictEqual(filteredTests[0].meta[TEST_IS_RETRY], undefined)
            }
          }, { DD_TEST_FAILURE_VIDEOS_ENABLED: 'true' })
        })

        it('uses the first attempt duration to select the EFD retry count', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: {
                '5s': 0,
                '10s': 2,
              },
            },
            known_tests_enabled: true,
          })
          receiver.setKnownTests({ webdriverio: {} })

          await runScenario('efd', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], 'true')
            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests[0].meta[TEST_STATUS], 'fail')
            assert.strictEqual(tests[0].meta[TEST_EARLY_FLAKE_ABORT_REASON], 'slow')
            assert.strictEqual(tests[0].meta[TEST_HAS_FAILED_ALL_RETRIES], undefined)
            assert.strictEqual(tests[0].meta[TEST_IS_RETRY], undefined)
          }, {}, 1)
        })

        it('does not apply locally disabled EFD, ATR or Test Management policies', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
            flaky_test_retries_count: 2,
            flaky_test_retries_enabled: true,
            known_tests_enabled: true,
            test_management: {
              attempt_to_fix_retries: 2,
              enabled: true,
            },
          })
          receiver.setKnownTests({ webdriverio: {} })
          receiver.setTestManagementTests({
            webdriverio: {
              suites: {
                'test-management.e2e.js': {
                  tests: {
                    'WebdriverIO Test Management is disabled': {
                      properties: { disabled: true },
                    },
                    'WebdriverIO Test Management is quarantined': {
                      properties: { quarantined: true },
                    },
                    'WebdriverIO Test Management passes every attempt to fix': {
                      properties: { attempt_to_fix: true },
                    },
                  },
                },
              },
            },
          })

          await runScenario('locallyDisabledFailures', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const atrTests = tests.filter(test => test.meta[TEST_SUITE] === 'atr-always-fail.e2e.js')
            const efdTests = tests.filter(test => test.meta[TEST_SUITE] === 'efd.e2e.js')
            const managedTests = tests.filter(test => test.meta[TEST_SUITE] === 'test-management.e2e.js')

            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], undefined)
            assert.strictEqual(session.meta[TEST_MANAGEMENT_ENABLED], undefined)
            assert.strictEqual(countRequests(payloads, TEST_MANAGEMENT_PATH), 0)
            assert.strictEqual(atrTests.length, 1)
            assert.strictEqual(atrTests[0].meta[TEST_STATUS], 'fail')
            assert.strictEqual(atrTests[0].meta[TEST_IS_RETRY], undefined)
            assert.strictEqual(atrTests[0].meta[TEST_HAS_FAILED_ALL_RETRIES], undefined)
            assert.strictEqual(efdTests.length, 1)
            assert.strictEqual(efdTests[0].meta[TEST_IS_NEW], 'true')
            assert.strictEqual(efdTests[0].meta[TEST_IS_RETRY], undefined)
            assert.strictEqual(managedTests.length, 5)
            for (const test of managedTests) {
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], undefined)
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_DISABLED], undefined)
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_QUARANTINED], undefined)
              assert.strictEqual(test.meta[TEST_IS_RETRY], undefined)
            }
          }, {
            DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED: 'false',
            DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: 'false',
            DD_TEST_MANAGEMENT_ENABLED: '0',
          }, 1)
        })

        it('does not retry disabled modified or new tests with EFD', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
            impacted_tests_enabled: true,
            known_tests_enabled: true,
            test_management: { enabled: true },
          })
          receiver.setKnownTests({
            webdriverio: {
              'first.e2e.js': ['WebdriverIO first worker runs with an active Test Optimization span'],
              'impacted.e2e.js': ['WebdriverIO impacted tests marks a modified test'],
            },
          })
          receiver.setTestManagementTests({
            webdriverio: {
              suites: {
                'disabled-efd.e2e.js': {
                  tests: {
                    'WebdriverIO disabled EFD is new': {
                      properties: { disabled: true },
                    },
                  },
                },
                'impacted.e2e.js': {
                  tests: {
                    'WebdriverIO impacted tests marks a modified test': {
                      properties: { disabled: true },
                    },
                  },
                },
              },
            },
          })

          await runScenario('disabledEfd', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const disabledTests = tests.filter(test => test.meta[TEST_MANAGEMENT_IS_DISABLED] === 'true')
            const modified = disabledTests.find(test => test.meta[TEST_SUITE] === 'impacted.e2e.js')
            const newTest = disabledTests.find(test => test.meta[TEST_SUITE] === 'disabled-efd.e2e.js')

            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], 'true')
            assert.strictEqual(session.meta[TEST_MANAGEMENT_ENABLED], 'true')
            assert.deepStrictEqual(
              tests.map(test => test.meta[TEST_SUITE]).sort(),
              ['disabled-efd.e2e.js', 'first.e2e.js', 'impacted.e2e.js']
            )
            assert.strictEqual(disabledTests.length, 2)
            for (const test of disabledTests) {
              assert.strictEqual(test.meta[TEST_STATUS], 'skip')
              assert.strictEqual(test.meta[TEST_FINAL_STATUS], 'skip')
              assert.strictEqual(test.meta[TEST_IS_RETRY], undefined)
            }
            assert.strictEqual(modified.meta[TEST_IS_MODIFIED], 'true')
            assert.strictEqual(modified.meta[TEST_IS_NEW], undefined)
            assert.strictEqual(newTest.meta[TEST_IS_MODIFIED], undefined)
            assert.strictEqual(newTest.meta[TEST_IS_NEW], 'true')
          })
        })

        it('stops EFD when the run exceeds the faulty-session threshold', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 0,
              slow_test_retries: { '5s': 2 },
            },
            known_tests_enabled: true,
          })
          receiver.setKnownTests({ webdriverio: {} })

          await runScenario('efd', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], undefined)
            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ABORT_REASON], 'faulty')
            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests[0].meta[TEST_IS_NEW], undefined)
            assert.strictEqual(tests[0].meta[TEST_IS_RETRY], undefined)
          }, {}, 1)
        })

        it('treats known-tests data missing both supported framework keys as faulty', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
            known_tests_enabled: true,
          })
          receiver.setKnownTests({ 'not-webdriverio': {} })

          await runScenario('efd', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], undefined)
            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ABORT_REASON], 'faulty')
            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests[0].meta[TEST_IS_NEW], undefined)
            assert.strictEqual(tests[0].meta[TEST_IS_RETRY], undefined)
          }, {}, 1)
        })

        it('evaluates EFD faultiness from specs that have not started yet', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 1,
              slow_test_retries: { '5s': 2 },
            },
            known_tests_enabled: true,
          })
          receiver.setKnownTests({
            webdriverio: {
              'first.e2e.js': ['WebdriverIO first worker runs with an active Test Optimization span'],
            },
          })

          await runScenario('efdFaultySchedule', 2, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const efdTests = events
              .filter(event => event.type === 'test')
              .map(event => event.content)
              .filter(test => test.meta[TEST_NAME].endsWith('retries a new test'))

            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], undefined)
            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ABORT_REASON], 'faulty')
            assert.strictEqual(efdTests.length, 1)
            assert.strictEqual(efdTests[0].meta[TEST_IS_NEW], undefined)
            assert.strictEqual(efdTests[0].meta[TEST_IS_RETRY], undefined)
          }, {}, 1)
        })

        it('retries recoverable and exhausted ATR failures', async () => {
          receiver.setSettings({
            flaky_test_retries_count: 2,
            flaky_test_retries_enabled: true,
          })

          await runScenario('atrBoth', 1, payloads => {
            assertFailureVideos(payloads)
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const recoveredTests = tests.filter(test => test.meta[TEST_SUITE] === 'atr.e2e.js')
            const exhaustedTests = tests.filter(test => test.meta[TEST_SUITE] === 'atr-always-fail.e2e.js')

            assert.strictEqual(recoveredTests.length, 2)
            assert.deepStrictEqual(recoveredTests.map(test => test.meta[TEST_STATUS]).sort(), ['fail', 'pass'])
            const retry = recoveredTests.find(test => test.meta[TEST_IS_RETRY] === 'true')
            assert.ok(retry)
            assert.strictEqual(retry.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
            assert.strictEqual(session.meta[TEST_STATUS], 'fail')
            assert.strictEqual(suites.find(suite =>
              suite.meta[TEST_SUITE] === 'atr-always-fail.e2e.js').meta[TEST_STATUS], 'fail')
            assert.strictEqual(exhaustedTests.length, 3)
            assert.ok(exhaustedTests.every(test => test.meta[TEST_STATUS] === 'fail'))
            assert.strictEqual(exhaustedTests.filter(test => test.meta[TEST_IS_RETRY] === 'true').length, 2)
            for (const test of exhaustedTests.slice(1)) {
              assert.strictEqual(test.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
            }
            const finalAttempt = exhaustedTests.find(test => TEST_FINAL_STATUS in test.meta)
            assert.ok(finalAttempt)
            assert.strictEqual(finalAttempt.meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(finalAttempt.meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
          }, {
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
            DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
          }, 1)
        })

        for (const enabled of [true, false]) {
          it(`uses the worker retry budget with dynamic ATR enabled=${enabled}`, async () => {
            receiver.setSettings({
              early_flake_detection: {
                enabled: false,
                slow_test_retries: { '5s': 3, '10s': 3, '30s': 3, '5m': 3 },
              },
              flaky_test_retries_enabled: true,
            })

            await runScenario('atrAlwaysFails', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suite = events.find(event => event.type === 'test_suite_end').content
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              const retries = tests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
              const retryCount = enabled ? 1 : 5

              assert.strictEqual(countRequests(payloads, SETTINGS_PATH), 1)
              assert.strictEqual(tests.length, retryCount + 1)
              assert.strictEqual(retries.length, retryCount)
              assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.ok(retries.every(test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr))
              assert.strictEqual(session.meta[TEST_STATUS], 'fail')
              assert.strictEqual(suite.meta[TEST_STATUS], 'fail')
              assert.strictEqual(tests.at(-1).meta[TEST_FINAL_STATUS], 'fail')
              assert.strictEqual(tests.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
              assert.ok(tests.slice(0, -1).every(test => test.meta[TEST_FINAL_STATUS] === undefined))
            }, {
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: String(enabled),
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,1,1,1,1',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '5',
            }, 1)
          })
        }

        {
          const jasmineTest = framework === 'jasmine' ? it : it.skip
          jasmineTest('falls back to ATR when the EFD retry policy has no retries', async () => {
            receiver.setSettings({
              early_flake_detection: {
                enabled: true,
                faulty_session_threshold: 100,
                slow_test_retries: { '5s': 0 },
              },
              flaky_test_retries_count: 1,
              flaky_test_retries_enabled: true,
              known_tests_enabled: true,
            })
            receiver.setKnownTests({ webdriverio: {} })

            await runScenario('atr', 1, payloads => {
              const tests = getEvents(payloads)
                .filter(event => event.type === 'test')
                .map(event => event.content)

              assert.strictEqual(tests.length, 2)
              assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]), ['fail', 'pass'])
              assert.ok(tests.every(test => test.meta[TEST_IS_NEW] === 'true'))
              assert.ok(tests.every(test => test.meta[TEST_EARLY_FLAKE_ABORT_REASON] === undefined))
              const retry = tests.find(test => test.meta[TEST_IS_RETRY] === 'true')
              assert.ok(retry)
              assert.strictEqual(retry.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
            })
          })
        }

        {
          const jasmineTest = framework === 'jasmine' ? it : it.skip
          jasmineTest('does not retry tests with ATR when their hooks fail', async () => {
            receiver.setSettings({
              flaky_test_retries_count: 1,
              flaky_test_retries_enabled: true,
            })

            await runScenario('atrHookFailures', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suite = events.find(event => event.type === 'test_suite_end').content
              const tests = events.filter(event => event.type === 'test').map(event => event.content)

              assert.strictEqual(session.meta[TEST_STATUS], 'fail')
              assert.strictEqual(suite.meta[TEST_STATUS], 'fail')
              assert.strictEqual(tests.length, 2)
              assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.ok(tests.every(test => test.meta[TEST_IS_RETRY] === undefined))
              assert.ok(tests.every(test => test.meta[TEST_HAS_FAILED_ALL_RETRIES] === undefined))
            }, {}, 1)
          })
        }

        {
          const jasmineTest = framework === 'jasmine' ? it : it.skip
          jasmineTest('applies ATR before WebdriverIO retries the spec file', async () => {
            receiver.setSettings({
              flaky_test_retries_count: 1,
              flaky_test_retries_enabled: true,
            })

            await runScenario('specFileRetries', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
              const tests = events.filter(event => event.type === 'test').map(event => event.content)

              assert.strictEqual(countRequests(payloads, SETTINGS_PATH), 1)
              assert.strictEqual(session.meta[TEST_STATUS], 'pass')
              assert.strictEqual(suites.length, 1)
              assert.strictEqual(suites[0].meta[TEST_STATUS], 'pass')
              assert.strictEqual(tests.length, 2)
              assert.deepStrictEqual(tests.map(test => test.meta[TEST_STATUS]), ['fail', 'pass'])
              assert.strictEqual(tests[1].meta[TEST_IS_RETRY], 'true')
              assert.strictEqual(tests[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
            }, {
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
            })
          })
        }

        {
          const jasmineTest = framework === 'jasmine' ? it : it.skip
          jasmineTest('applies ATR to failures caused by jasmineOpts.failSpecWithNoExpectations', async () => {
            receiver.setSettings({
              flaky_test_retries_count: 1,
              flaky_test_retries_enabled: true,
            })

            await runScenario('jasmineNoExpectations', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suite = events.find(event => event.type === 'test_suite_end').content
              const tests = events.filter(event => event.type === 'test').map(event => event.content)

              assert.strictEqual(session.meta[TEST_STATUS], 'fail')
              assert.strictEqual(suite.meta[TEST_STATUS], 'fail')
              assert.strictEqual(tests.length, 2)
              assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.strictEqual(tests[1].meta[TEST_IS_RETRY], 'true')
              assert.strictEqual(tests[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
              assert.strictEqual(tests[1].meta[TEST_FINAL_STATUS], 'fail')
            }, {
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
            }, 1)
          })
        }

        it('uses legacy Mocha policies from a single Test Management request', async () => {
          receiver.setSettings({ test_management: { enabled: true } })
          receiver.setTestManagementTests({
            mocha: {
              suites: {
                'test-management.e2e.js': {
                  tests: {
                    'WebdriverIO Test Management is disabled': { properties: { disabled: true } },
                  },
                },
              },
            },
          })

          await runScenario('testManagement', 1, payloads => {
            const disabled = getEvents(payloads).find(event =>
              event.type === 'test' && event.content.meta[TEST_NAME].endsWith('is disabled')
            )
            assert.deepStrictEqual(receiver.getTestManagementRequestModules(), [undefined])
            assert.strictEqual(disabled.content.meta[TEST_STATUS], 'skip')
            assert.strictEqual(disabled.content.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
          }, {}, 1)
        })

        it('applies disabled, quarantined, and attempt-to-fix policies', async () => {
          receiver.setSettings({
            test_management: {
              attempt_to_fix_retries: 2,
              enabled: true,
            },
          })
          receiver.setTestManagementTests({
            mocha: {
              suites: {
                'test-management.e2e.js': {
                  tests: {
                    'WebdriverIO Test Management is disabled': { properties: { quarantined: true } },
                  },
                },
              },
            },
            webdriverio: {
              suites: {
                'test-management.e2e.js': {
                  tests: {
                    'WebdriverIO Test Management fails every attempt to fix': {
                      properties: { attempt_to_fix: true, disabled: true },
                    },
                    'WebdriverIO Test Management has mixed attempt to fix results': {
                      properties: { attempt_to_fix: true },
                    },
                    'WebdriverIO Test Management passes every attempt to fix': {
                      properties: { attempt_to_fix: true },
                    },
                    'WebdriverIO Test Management is disabled': {
                      properties: { disabled: true },
                    },
                    'WebdriverIO Test Management is quarantined': {
                      properties: { quarantined: true },
                    },
                  },
                },
              },
            },
          })

          await runScenario('testManagement', 1, payloads => {
            assertFailureVideos(payloads)
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const disabled = tests.find(test => test.meta[TEST_NAME].endsWith('is disabled'))
            const quarantined = tests.find(test => test.meta[TEST_NAME].endsWith('is quarantined'))
            const allPassed = tests.filter(test => test.meta[TEST_NAME].endsWith('passes every attempt to fix'))
            const allFailed = tests.filter(test => test.meta[TEST_NAME].endsWith('fails every attempt to fix'))
            const mixed = tests.filter(test => test.meta[TEST_NAME].endsWith('has mixed attempt to fix results'))

            assert.deepStrictEqual(receiver.getTestManagementRequestModules(), [undefined])
            assert.strictEqual(session.meta[TEST_MANAGEMENT_ENABLED], 'true')
            assert.strictEqual(disabled.meta[TEST_STATUS], 'skip')
            assert.strictEqual(disabled.meta[TEST_FINAL_STATUS], 'skip')
            assert.strictEqual(disabled.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
            assert.strictEqual(quarantined.meta[TEST_STATUS], 'fail')
            assert.strictEqual(quarantined.meta[TEST_FINAL_STATUS], 'skip')
            assert.strictEqual(quarantined.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            assert.strictEqual(allPassed.length, 3)
            assert.strictEqual(allFailed.length, 1)
            assert.strictEqual(mixed.length, 2)
            assert.deepStrictEqual(mixed.map(test => test.meta[TEST_STATUS]), ['pass', 'fail'])
            for (const test of [...allPassed, ...allFailed, ...mixed]) {
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
            }
            for (const attempts of [allPassed, allFailed, mixed]) {
              for (const test of attempts.slice(1)) {
                assert.strictEqual(test.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atf)
              }
            }

            const finalPassed = allPassed.find(test => TEST_FINAL_STATUS in test.meta)
            const finalFailed = allFailed.find(test => TEST_FINAL_STATUS in test.meta)
            const finalMixed = mixed.find(test => TEST_FINAL_STATUS in test.meta)
            assert.strictEqual(finalPassed.meta[TEST_FINAL_STATUS], 'pass')
            assert.strictEqual(finalPassed.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'true')
            assert.strictEqual(finalFailed.meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(finalFailed.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
            assert.strictEqual(finalFailed.meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
            assert.strictEqual(finalMixed.meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(finalMixed.meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], 'false')
            assert.strictEqual(finalMixed.meta[TEST_HAS_FAILED_ALL_RETRIES], undefined)
          }, { DD_TEST_FAILURE_VIDEOS_ENABLED: 'true' }, 1)
        })

        {
          const jasmineTest = framework === 'jasmine' ? it : it.skip
          jasmineTest('keeps skipped attempt-to-fix tests skipped', async () => {
            receiver.setSettings({
              test_management: {
                attempt_to_fix_retries: 2,
                enabled: true,
              },
            })
            receiver.setTestManagementTests({
              webdriverio: {
                suites: {
                  'jasmine-attempt-to-fix-skipped.e2e.js': {
                    tests: {
                      'WebdriverIO Jasmine skipped attempt to fix stays skipped': {
                        properties: { attempt_to_fix: true },
                      },
                    },
                  },
                },
              },
            })

            await runScenario('jasmineAttemptToFixSkipped', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suite = events.find(event => event.type === 'test_suite_end').content
              const tests = events.filter(event => event.type === 'test').map(event => event.content)

              assert.strictEqual(session.meta[TEST_STATUS], 'skip')
              assert.strictEqual(suite.meta[TEST_STATUS], 'skip')
              assert.strictEqual(tests.length, 1)
              assert.strictEqual(tests[0].meta[TEST_STATUS], 'skip')
              assert.strictEqual(tests[0].meta[TEST_FINAL_STATUS], 'skip')
              assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX], 'true')
              assert.strictEqual(tests[0].meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED], undefined)
              assert.strictEqual(tests[0].meta[TEST_IS_RETRY], undefined)
              assert.strictEqual(tests[0].meta[TEST_HAS_FAILED_ALL_RETRIES], undefined)
            })
          })

          jasmineTest('does not run hooks for disabled tests', async () => {
            receiver.setSettings({
              test_management: { enabled: true },
            })
            receiver.setTestManagementTests({
              webdriverio: {
                suites: {
                  'test-management-disabled-hook.e2e.js': {
                    tests: {
                      'WebdriverIO disabled hook is disabled': {
                        properties: { disabled: true },
                      },
                    },
                  },
                },
              },
            })

            await runScenario('testManagementDisabledHook', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suite = events.find(event => event.type === 'test_suite_end').content
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              const disabled = tests.find(test => test.meta[TEST_NAME].endsWith('is disabled'))
              const passing = tests.find(test => test.meta[TEST_NAME].endsWith('passes'))

              assert.strictEqual(session.meta[TEST_STATUS], 'pass')
              assert.strictEqual(suite.meta[TEST_STATUS], 'pass')
              assert.strictEqual(disabled.meta[TEST_STATUS], 'skip')
              assert.strictEqual(disabled.meta[TEST_FINAL_STATUS], 'skip')
              assert.strictEqual(disabled.meta[TEST_MANAGEMENT_IS_DISABLED], 'true')
              assert.strictEqual(passing.meta[TEST_STATUS], 'pass')
            }, {}, 0)
          })
        }

        it('preserves quarantine metadata and suppresses recovered EFD hook failures', async () => {
          const numRetries = 2
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': numRetries },
            },
            known_tests_enabled: true,
            test_management: { enabled: true },
          })
          receiver.setKnownTests({
            webdriverio: {
              'managed-hook-fail.e2e.js': ['WebdriverIO quarantined hook failure is quarantined'],
            },
          })
          receiver.setTestManagementTests({
            webdriverio: {
              suites: {
                'atr-always-fail.e2e.js': {
                  tests: {
                    'WebdriverIO ATR fails every retry': {
                      properties: { quarantined: true },
                    },
                    'WebdriverIO ATR always fails fails every retry': {
                      properties: { quarantined: true },
                    },
                  },
                },
                'managed-hook-fail.e2e.js': {
                  tests: {
                    'WebdriverIO quarantined hook failure is quarantined': {
                      properties: { quarantined: true },
                    },
                  },
                },
              },
            },
          })

          await runScenario('managedEfdPassing', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const quarantined = tests.find(test => test.meta[TEST_NAME].endsWith('is quarantined'))
            const newQuarantinedTests = tests.filter(test => test.meta[TEST_NAME].endsWith('fails every retry'))
            const earlyFlakeDetectionTests = tests.filter(test =>
              test.meta[TEST_NAME].endsWith('passes an EFD retry'))

            assert.strictEqual(session.meta[TEST_STATUS], 'pass')
            assert.strictEqual(suites.length, 2)
            assert.ok(suites.every(suite => suite.meta[TEST_STATUS] === 'pass'))
            assert.strictEqual(newQuarantinedTests.length, numRetries + 1)
            for (const test of newQuarantinedTests) {
              assert.strictEqual(test.meta[TEST_STATUS], 'fail')
              assert.strictEqual(test.meta[TEST_IS_NEW], 'true')
              assert.strictEqual(test.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            }
            const retries = newQuarantinedTests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
            assert.strictEqual(retries.length, numRetries)
            assert.ok(retries.every(test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.efd))
            const finalAttempt = newQuarantinedTests.find(test => TEST_FINAL_STATUS in test.meta)
            assert.ok(finalAttempt)
            assert.strictEqual(finalAttempt.meta[TEST_FINAL_STATUS], 'skip')
            assert.strictEqual(finalAttempt.meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
            assert.strictEqual(quarantined.meta[TEST_STATUS], 'fail')
            assert.strictEqual(quarantined.meta[TEST_FINAL_STATUS], 'skip')
            assert.strictEqual(quarantined.meta[TEST_MANAGEMENT_IS_QUARANTINED], 'true')
            const expectedStatuses = framework === 'jasmine' ? ['fail', 'pass', 'pass'] : ['fail', 'pass']
            assert.strictEqual(earlyFlakeDetectionTests.length, expectedStatuses.length)
            assert.deepStrictEqual(
              earlyFlakeDetectionTests.map(test => test.meta[TEST_STATUS]).sort(),
              expectedStatuses
            )
          })
        })

        it('fails the run when every EFD attempt has a failing afterEach hook', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
            known_tests_enabled: true,
          })
          receiver.setKnownTests({ webdriverio: {} })

          await runScenario('efdAfterEachFailure', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const suite = events.find(event => event.type === 'test_suite_end').content
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(session.meta[TEST_STATUS], 'fail')
            assert.strictEqual(suite.meta[TEST_STATUS], 'fail')
            assert.strictEqual(tests.length, framework === 'jasmine' ? 3 : 1)
            assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
          }, {}, 1)
        })

        {
          const jasmineTest = framework === 'jasmine' ? it : it.skip
          jasmineTest('does not retry or suppress expectation-based hook failures', async () => {
            receiver.setSettings({
              early_flake_detection: {
                enabled: true,
                faulty_session_threshold: 100,
                slow_test_retries: { '5s': 2 },
              },
              flaky_test_retries_count: 1,
              flaky_test_retries_enabled: true,
              known_tests_enabled: true,
            })
            receiver.setKnownTests({
              webdriverio: {
                'jasmine-expectation-hook-fail.e2e.js': [
                  'WebdriverIO Jasmine expectation hook failures beforeEach does not retry with ATR',
                ],
              },
            })

            await runScenario('jasmineExpectationHookFailures', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suite = events.find(event => event.type === 'test_suite_end').content
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              const beforeEachTests = tests.filter(test => test.meta[TEST_NAME].endsWith('does not retry with ATR'))
              const afterEachTests = tests.filter(test => test.meta[TEST_NAME].endsWith('keeps the final EFD failure'))

              assert.strictEqual(session.meta[TEST_STATUS], 'fail')
              assert.strictEqual(suite.meta[TEST_STATUS], 'fail')
              assert.strictEqual(beforeEachTests.length, 1)
              assert.strictEqual(beforeEachTests[0].meta[TEST_STATUS], 'fail')
              assert.strictEqual(beforeEachTests[0].meta[TEST_IS_RETRY], undefined)
              assert.deepStrictEqual(afterEachTests.map(test => test.meta[TEST_STATUS]), ['pass', 'pass', 'fail'])
              assert.strictEqual(afterEachTests[2].meta[TEST_FINAL_STATUS], 'fail')
            }, {}, 1)
          })
        }

        for (const hookType of ['beforeAll', 'afterAll']) {
          it(`does not suppress a quarantined test's ${hookType} failure`, async () => {
            receiver.setSettings({
              test_management: { enabled: true },
            })
            receiver.setTestManagementTests({
              webdriverio: {
                suites: {
                  'suite-hook-fail.e2e.js': {
                    tests: {
                      'WebdriverIO suite hook failure is quarantined': {
                        properties: { quarantined: true },
                      },
                    },
                  },
                },
              },
            })

            let expectedExitCode = 1
            if (framework === 'jasmine') {
              expectedExitCode = jasmineSuiteHookFailureExitCode
            }

            await runScenario('suiteHookFailure', 1, payloads => {
              const events = getEvents(payloads)
              const session = events.find(event => event.type === 'test_session_end').content
              const suite = events.find(event => event.type === 'test_suite_end').content

              assert.strictEqual(session.meta[TEST_STATUS], 'fail')
              assert.strictEqual(suite.meta[TEST_STATUS], 'fail')
            }, {
              WEBDRIVERIO_SUITE_HOOK: hookType,
            }, expectedExitCode)
          })
        }

        it('does not suppress an afterAll failure after passing EFD attempts', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
            known_tests_enabled: true,
          })
          receiver.setKnownTests({ webdriverio: {} })

          await runScenario('suiteHookFailure', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const suite = events.find(event => event.type === 'test_suite_end').content

            assert.strictEqual(session.meta[TEST_STATUS], 'fail')
            assert.strictEqual(suite.meta[TEST_STATUS], 'fail')
          }, {
            WEBDRIVERIO_SUITE_HOOK: 'afterAll',
          }, framework === 'jasmine' ? jasmineSuiteHookFailureExitCode : 1)
        })

        it('resolves transformed declarations before reporting ranges and scheduling retries', async () => {
          const variants = ['default', 'Preact', 'React']
          const declarations = [['selected option', 6, 9], ['changed option', 10, 13]]
          const names = variants.flatMap(variant => declarations.map(([title]) => `${variant} ${title}`))
          const siblings = ['first sibling', 'second sibling', 'unrelated declaration'].map(name => `mouse use ${name}`)
          receiver.setKnownTests({ webdriverio: { 'transformed.e2e.js': [...names, ...siblings] } })
          receiver.setSettings({
            early_flake_detection: { enabled: true, faulty_session_threshold: 100, slow_test_retries: { '5s': 2 } },
            impacted_tests_enabled: true,
            known_tests_enabled: true,
          })
          await runScenario('transformed', 1, payloads => {
            const tests = getEvents(payloads).filter(event => event.type === 'test').map(event => event.content)
            for (const variant of variants) {
              for (const [title, start, end] of declarations) {
                const name = `${variant} ${title}`
                const attempts = tests.filter(test => test.meta[TEST_NAME] === name)
                assert.ok(attempts.length, name)
                for (const { metrics, meta } of attempts) {
                  assert.deepStrictEqual([metrics[TEST_SOURCE_START], metrics[TEST_SOURCE_END]], [start, end], name)
                  assert.strictEqual(meta[TEST_IS_MODIFIED], 'true', name)
                  assert.strictEqual(meta[TEST_IS_NEW], undefined, name)
                }
                assert.strictEqual(attempts.length, 3, name)
              }
            }
            for (const name of siblings) {
              const attempts = tests.filter(test => test.meta[TEST_NAME] === name)
              assert.strictEqual(attempts.length, 1, name)
              assert.strictEqual(attempts[0].meta[TEST_IS_MODIFIED], undefined, name)
            }
          })
        })

        it('retries only the changed known test in a modified file', async () => {
          const changed = 'WebdriverIO impacted tests changes'
          const unchanged = 'WebdriverIO impacted tests stays unchanged'
          receiver.setKnownTests({ webdriverio: { 'impacted-retries.e2e.mjs': [changed, unchanged] } })
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
            impacted_tests_enabled: true,
            known_tests_enabled: true,
          })

          await runScenario('impactedRetries', 1, payloads => {
            const tests = getEvents(payloads).filter(event => event.type === 'test').map(event => event.content.meta)
            assert.strictEqual(tests.length, 4)
            assert.ok(tests.every(meta => !meta[TEST_IS_NEW]))
            const attempts = tests.filter(meta => meta[TEST_NAME] === changed)
            assert.strictEqual(attempts.length, 3)
            assert.ok(attempts.every(meta => meta[TEST_IS_MODIFIED] === 'true'))
            assert.strictEqual(attempts[0][TEST_IS_RETRY], undefined)
            for (const retry of attempts.slice(1)) {
              assert.strictEqual(retry[TEST_IS_RETRY], 'true')
              assert.strictEqual(retry[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
            }
            const sibling = tests.find(meta => meta[TEST_NAME] === unchanged)
            assert.strictEqual(sibling[TEST_STATUS], 'pass')
            assert.strictEqual(sibling[TEST_IS_MODIFIED], undefined)
            assert.strictEqual(sibling[TEST_IS_RETRY], undefined)
          })
        })

        {
          const jasmineTest = framework === 'jasmine' ? it : it.skip
          jasmineTest('marks tests as impacted when WebdriverIO runs below the repository root', async () => {
            receiver.setSettings({ impacted_tests_enabled: true })

            await runScenario('impacted', 1, payloads => {
              const tests = getEvents(payloads)
                .filter(event => event.type === 'test')
                .map(event => event.content)
              const impacted = tests.find(test => test.meta[TEST_SUITE] === 'nested-impacted.e2e.js')
              const unmodified = tests.find(test => test.meta[TEST_SUITE] === 'nested-first.e2e.js')

              assert.strictEqual(tests.length, 2)
              assert.strictEqual(impacted.meta[TEST_SOURCE_FILE], 'subdirectory/nested-impacted.e2e.js')
              assert.strictEqual(impacted.meta[TEST_IS_MODIFIED], 'true')
              assert.strictEqual(unmodified.meta[TEST_IS_MODIFIED], undefined)
            }, {}, 0, path.join(cwd, 'subdirectory'))
          })
        }

        it('does not apply locally disabled impacted detection or Failed Test Replay', async () => {
          receiver.setSettings({
            di_enabled: true,
            flaky_test_retries_count: 1,
            flaky_test_retries_enabled: true,
            impacted_tests_enabled: true,
          })

          await runScenario('locallyDisabledPassing', 1, payloads => {
            const tests = getEvents(payloads)
              .filter(event => event.type === 'test')
              .map(event => event.content)
            const impactedTests = tests.filter(test =>
              test.meta[TEST_SUITE] === 'impacted.e2e.js' || test.meta[TEST_SUITE] === 'first.e2e.js')
            const retriedTest = tests.find(test =>
              test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr)
            const logPayload = payloads.find(({ url }) => url.endsWith('/api/v2/logs'))

            assert.strictEqual(impactedTests.length, 2)
            assert.ok(impactedTests.every(test => test.meta[TEST_IS_MODIFIED] === undefined))
            assert.ok(retriedTest)
            assert.strictEqual(retriedTest.meta[DI_ERROR_DEBUG_INFO_CAPTURED], undefined)
            assert.ok(!Object.keys(retriedTest.meta).some(tag => tag.startsWith(DI_DEBUG_ERROR_PREFIX)))
            assert.strictEqual(logPayload, undefined)
          }, {
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
            DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: '0',
            DD_TEST_FAILED_TEST_REPLAY_ENABLED: 'false',
          })
        })

        it('captures Failed Test Replay snapshots on ATR and EFD retries', async () => {
          receiver.setSettings({
            di_enabled: true,
            ...(framework === 'jasmine' && {
              early_flake_detection: {
                enabled: true,
                faulty_session_threshold: 100,
                slow_test_retries: { '5s': 2 },
              },
              known_tests_enabled: true,
            }),
            flaky_test_retries_count: 1,
            flaky_test_retries_enabled: true,
            impacted_tests_enabled: true,
          })
          if (framework === 'jasmine') {
            receiver.setKnownTests({
              webdriverio: {
                'failed-test-replay.e2e.js': [
                  'WebdriverIO Failed Test Replay captures the failure on retry',
                ],
                'first.e2e.js': ['WebdriverIO first worker runs with an active Test Optimization span'],
                'impacted.e2e.js': ['WebdriverIO impacted tests marks a modified test'],
              },
            })
          }

          const scenario = framework === 'jasmine' ? 'failedTestReplayBothAndImpacted' : 'failedTestReplayAndImpacted'
          await runScenario(scenario, 1, payloads => {
            assertFailureVideos(payloads)
            const tests = getEvents(payloads)
              .filter(event => event.type === 'test')
              .map(event => event.content)
            const retriedTest = tests.find(test =>
              test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr)
            const impactedTests = tests.filter(test =>
              test.meta[TEST_SUITE] === 'impacted.e2e.js' || test.meta[TEST_SUITE] === 'first.e2e.js')
            const impacted = impactedTests.filter(test => test.meta[TEST_SUITE] === 'impacted.e2e.js')
            const unmodified = impactedTests.filter(test => test.meta[TEST_SUITE] === 'first.e2e.js')
            const logPayloads = payloads.filter(({ url }) => url.endsWith('/api/v2/logs'))

            assert.ok(retriedTest)
            assert.strictEqual(retriedTest.meta[DI_ERROR_DEBUG_INFO_CAPTURED], 'true')
            assert.ok(Object.keys(retriedTest.meta).some(tag => tag.startsWith(DI_DEBUG_ERROR_PREFIX)))
            assert.strictEqual(impacted.length, framework === 'jasmine' ? 3 : 1)
            assert.ok(impacted.every(test => test.meta[TEST_IS_MODIFIED] === 'true'))
            assert.strictEqual(unmodified.length, 1)
            assert.strictEqual(unmodified[0].meta[TEST_IS_MODIFIED], undefined)
            assert.ok(logPayloads.length > 0)
            assert.ok(logPayloads.every(payload => payload.logMessage[0].ddsource === 'dd_debugger'))
            if (framework === 'jasmine') {
              const efdTests = tests.filter(test => test.meta[TEST_SUITE] === 'efd-failed-test-replay.e2e.js')
              const finalRetry = efdTests[2]

              assert.deepStrictEqual(efdTests.map(test => test.meta[TEST_STATUS]), ['pass', 'fail', 'pass'])
              assert.strictEqual(finalRetry.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.efd)
              assert.strictEqual(
                finalRetry.meta[DI_ERROR_DEBUG_INFO_CAPTURED],
                'true',
                JSON.stringify(efdTests.map(test => test.meta))
              )
              assert.ok(Object.keys(finalRetry.meta).some(tag => tag.startsWith(DI_DEBUG_ERROR_PREFIX)))
            }
          }, {
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
            DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
            _DD_TRACE_INTEGRATION_COVERAGE_DISABLE: '1',
          })
        })

        it('uploads the terminal failure video with Failed Test Replay and no teardown hooks', async () => {
          receiver.setSettings({
            di_enabled: true,
            flaky_test_retries_count: 1,
            flaky_test_retries_enabled: true,
          })
          await runScenario('atrAlwaysFails', 1, payloads => {
            assertFailureVideos(payloads)
            const tests = getEvents(payloads).filter(event => event.type === 'test').map(event => event.content)
            assert.strictEqual(tests.length, 2)
            assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
            const finalRetry = tests.find(test => test.meta[TEST_IS_RETRY] === 'true')
            assert.strictEqual(finalRetry.meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(finalRetry.meta[DI_ERROR_DEBUG_INFO_CAPTURED], 'true')
          }, {
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
            DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
            _DD_TRACE_INTEGRATION_COVERAGE_DISABLE: '1',
          }, 1)
        })

        it('falls back safely when policy requests fail', async () => {
          receiver.setSettings({
            early_flake_detection: {
              enabled: true,
              slow_test_retries: { '5s': 2 },
            },
            known_tests_enabled: true,
            test_management: { enabled: true },
          })
          receiver.setKnownTestsResponseCode(500)
          receiver.setTestManagementTestsResponseCode(500)

          await runScenario('efd', 1, payloads => {
            const events = getEvents(payloads)
            const session = events.find(event => event.type === 'test_session_end').content
            const suites = events.filter(event => event.type === 'test_suite_end').map(event => event.content)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(tests.length, 1)
            assert.strictEqual(session.meta[TEST_EARLY_FLAKE_ENABLED], undefined)
            assert.strictEqual(session.meta[TEST_MANAGEMENT_ENABLED], undefined)
            for (const event of [session, ...suites, ...tests]) {
              assert.strictEqual(event.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS], 'true')
              assert.strictEqual(event.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS], 'true')
            }
          }, {
            WEBDRIVERIO_RUNNER_INSTANCE: `policy-failures-${framework}`,
          }, 1)
        })
      })
    }
  })
}
