'use strict'

const assert = require('node:assert')
const { once } = require('node:events')
const satisfies = require('semifies')

const {
  sandboxCwd,
  useSandbox,
  installPlaywrightChromium,
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
  createParallelIt,
} = require('../helpers')
const { createWebAppServer } = require('../ci-visibility/web-app-server')
const {
  TEST_STATUS,
  TEST_FINAL_STATUS,
  TEST_BROWSER_NAME,
  TEST_FAILURE_SCREENSHOT_UPLOADED,
  TEST_NAME,
  TEST_IS_NEW,
  TEST_HAS_DYNAMIC_NAME,
  TEST_IS_RETRY,
  TEST_RETRY_REASON,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_RETRY_REASON_TYPES,
} = require('../../packages/dd-trace/src/plugins/util/test')

const { PLAYWRIGHT_VERSION, TEST_OPTIMIZATION_NODE_SHARD } = process.env

const { getLatestPlaywrightSpecifier, latest: latestPlaywrightVersion, oldest } = require('./versions')
const latest = getLatestPlaywrightSpecifier()
const versions = [oldest, latest]

let outputDirId = 0

// Concurrent runs share the sandbox. Playwright removes its output dir on startup and worker artifacts on exit.
function getUniqueOutputDir () {
  return `./test-results-atr-${++outputDirId}`
}

const nodeShardIndex = ['oldest', 'latest'].indexOf(TEST_OPTIMIZATION_NODE_SHARD)
const nodeShard = nodeShardIndex === -1 ? undefined : { index: nodeShardIndex, count: 2 }

function createPlaywrightIt () {
  return createParallelIt(global.it, { withReceiver: true, shard: nodeShard })
}

versions.forEach((version) => {
  if (PLAYWRIGHT_VERSION === 'oldest' && version !== oldest) return
  if (PLAYWRIGHT_VERSION === 'latest' && version !== latest) return

  describe(`playwright@${version} native project retry attribution`, function () {
    this.timeout(60000)
    // Leave time for post-exit drain and process/intake cleanup before Mocha starts a retry.
    const collectionOptions = { hardTimeout: this.timeout() - 10_000 }
    const it = createPlaywrightIt()
    useSandbox([`@playwright/test@${version}`])

    it('keeps explicit project retries external when ATR is enabled', async (receiver, run) => {
      receiver.setSettings({ flaky_test_retries_enabled: true })
      const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=1 --retries=2', {
        cwd: sandboxCwd(),
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          TEST_DIR: './ci-visibility/playwright-native-retries',
          DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
          PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
        },
      })
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
          const tests = payloads.flatMap(({ payload }) => payload.events)
            .filter(event => event.type === 'test').map(event => event.content)
          assert.strictEqual(tests.length, 3)
          const retries = tests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
          assert.strictEqual(retries.length, 2)
          assert.ok(retries.every(test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.ext))
        }, collectionOptions)
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.strictEqual(exitCode, 1)
    })
  })

  // The v5 legacy framework does not support suite-level retry overrides.
  const contextRetryLimits = satisfies(version, '>=1.38.0') || version === 'latest' ? describe : describe.skip

  contextRetryLimits(`playwright@${version} retry exhaustion metadata`, function () {
    this.timeout(60000)
    // Leave time for post-exit drain and process/intake cleanup before Mocha starts a retry.
    const collectionOptions = { hardTimeout: this.timeout() - 10_000 }
    const it = createPlaywrightIt()
    useSandbox([`@playwright/test@${version}`])

    for (const dynamic of [false, true]) {
      it(`only marks exhausted retries after multiple executions (dynamic=${dynamic})`, async (receiver, run) => {
        receiver.setSettings({ flaky_test_retries_enabled: true })
        const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=1', {
          cwd: sandboxCwd(),
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-retry-limits',
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: 'false',
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
            DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: String(dynamic),
            DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '2,2,2,2,2',
            PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
          },
        })
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            assert.strictEqual(tests.length, 6)
            for (const [name, count] of [
              ['default retries @smoke', 3],
              ['suite retries 0 always fails @smoke', 1],
              ['suite retries 1 always fails @smoke', 2],
            ]) {
              const attempts = tests.filter(test => test.meta[TEST_NAME] === name)
              assert.strictEqual(attempts.length, count)
              assert.ok(attempts.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.strictEqual(attempts[0].meta[TEST_IS_RETRY], undefined)
              assert.ok(attempts.slice(1).every(test => test.meta[TEST_IS_RETRY] === 'true'))
              const reason = name === 'default retries @smoke'
                ? TEST_RETRY_REASON_TYPES.atr
                : TEST_RETRY_REASON_TYPES.ext
              assert.ok(attempts.slice(1).every(test => test.meta[TEST_RETRY_REASON] === reason))
              assert.strictEqual(attempts.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES], count > 1 ? 'true' : undefined)
              assert.ok(attempts.slice(0, -1).every(test => test.meta[TEST_HAS_FAILED_ALL_RETRIES] === undefined))
              assert.strictEqual(attempts.at(-1).meta[TEST_FINAL_STATUS], 'fail')
            }
            const sessions = events.filter(event => event.type === 'test_session_end')
            assert.strictEqual(sessions.length, 1)
            assert.strictEqual(sessions[0].content.meta[TEST_STATUS], 'fail')
            assert.ok(tests.every(test => test.test_session_id === sessions[0].content.test_session_id))
          }, collectionOptions)
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 1)
      })

      it(`attributes explicit native retries correctly (dynamic=${dynamic})`, async (receiver, run) => {
        receiver.setSettings({
          itr_enabled: false, tests_skipping: false, code_coverage: false, flaky_test_retries_enabled: true,
        })
        const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=1 --retries=2', {
          cwd: sandboxCwd(),
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-retry-limits',
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
            DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: String(dynamic),
            DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,1,1,1,1',
            PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
          },
        })
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
            const tests = payloads.flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test').map(event => event.content)
            assert.strictEqual(tests.length, 6)
            const retries = tests.filter(test => test.meta[TEST_IS_RETRY] === 'true')
            assert.strictEqual(retries.length, 3)
            assert.ok(retries.every(test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.ext))
          }, collectionOptions)
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 1)
      })

      it(`ignores skipped serial results when counting executions (dynamic=${dynamic})`, async (receiver, run) => {
        receiver.setSettings({ flaky_test_retries_enabled: true })
        const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=1', {
          cwd: sandboxCwd(),
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-serial-retry-limits',
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: 'false',
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
            DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: String(dynamic),
            DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '2,2,2,2,2',
            PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
          },
        })
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            for (const firstAttempt of [1, 2]) {
              const attempts = tests.filter(test =>
                test.meta[TEST_NAME] === `starts on retry ${firstAttempt} later failure`)
              assert.strictEqual(attempts.length, 3 - firstAttempt)
              assert.ok(attempts.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.strictEqual(attempts.at(-1).meta[TEST_FINAL_STATUS], 'fail')
              assert.strictEqual(attempts.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES],
                firstAttempt === 1 ? 'true' : undefined)
              assert.ok(attempts.slice(0, -1).every(test => test.meta[TEST_HAS_FAILED_ALL_RETRIES] === undefined))
            }
            const sessions = events.filter(event => event.type === 'test_session_end')
            assert.strictEqual(sessions.length, 1)
            assert.strictEqual(sessions[0].content.meta[TEST_STATUS], 'fail')
            assert.ok(tests.every(test => test.test_session_id === sessions[0].content.test_session_id))
          }, collectionOptions)
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 1)
      })
    }
  })
})

versions.forEach((version) => {
  if (PLAYWRIGHT_VERSION === 'oldest' && version !== oldest) return
  if (PLAYWRIGHT_VERSION === 'latest' && version !== latest) return

  // TODO: Remove this once we drop suppport for v5
  const contextNewVersions = satisfies(version, '>=1.38.0') || version === 'latest' ? context : context.skip

  describe(`playwright@${version}`, function () {
    const it = createPlaywrightIt()
    // Worker trace finalization and these fixtures require the Playwright 1.38+ integration.
    const modernRetryTest = satisfies(version, '>=1.38.0') || version === 'latest' ? it : global.it.skip

    let cwd, webAppPort, webAppServer

    this.timeout(80000)
    // Leave time for post-exit drain and process/intake cleanup before Mocha starts a retry.
    const collectionOptions = { hardTimeout: this.timeout() - 10_000 }

    useSandbox([`@playwright/test@${version}`, '@types/node', 'typescript'], true)

    before(function (done) {
      // Increase timeout for this hook specifically to account for slow chromium installation in CI
      this.timeout(120000)

      cwd = sandboxCwd()
      installPlaywrightChromium(cwd)

      // Create fresh server instance to avoid issues with retries
      webAppServer = createWebAppServer()

      webAppServer.listen(0, (err) => {
        if (err) {
          return done(err)
        }
        webAppPort = webAppServer.address().port
        done()
      })
    })

    after(async () => {
      await new Promise(resolve => webAppServer.close(resolve))
    })

    context('flaky test retries', () => {
      it('can automatically retry flaky tests', async (receiver, run) => {
        receiver.setSettings({
          itr_enabled: false,
          code_coverage: false,
          tests_skipping: false,
          flaky_test_retries_enabled: true,
          early_flake_detection: {
            enabled: false,
          },
        })

        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-automatic-retry',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          }
        )

        const receiverPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(tests.length, 3)

            const failedTests = tests.filter(test => test.meta[TEST_STATUS] === 'fail')
            assert.strictEqual(failedTests.length, 2)

            const failedRetryTests = failedTests.filter(
              test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr
            )
            assert.strictEqual(failedRetryTests.length, 1) // the first one is not a retry

            const passedTests = tests.filter(test => test.meta[TEST_STATUS] === 'pass')
            assert.strictEqual(passedTests.length, 1)
            assert.strictEqual(passedTests[0].meta[TEST_IS_RETRY], 'true')
            assert.strictEqual(passedTests[0].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
          }, collectionOptions)

        await Promise.all([once(proc, 'exit'), receiverPromise])
      })

      it('uses the cached dynamic budget instead of a conflicting flat count', async (receiver, run) => {
        receiver.setSettings({
          itr_enabled: false,
          code_coverage: false,
          tests_skipping: false,
          flaky_test_retries_enabled: true,
          flaky_test_retries_count: 0,
          early_flake_detection: { enabled: false },
        })

        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-dynamic-atr',
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,2,3,4,5',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '5',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          }
        )

        const receiverPromise = receiver.gatherPayloadsUntilChildExit(
          proc, ({ url }) => url === '/api/v2/citestcycle',
          (payloads) => {
            const tests = payloads.flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test').map(event => event.content)
            assert.strictEqual(tests.length, 2, 'one initial execution plus the first dynamic bucket')
            assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
            assert.strictEqual(tests[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
            assert.strictEqual(tests[1].meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
          }, collectionOptions)

        await Promise.all([once(proc, 'exit'), receiverPromise])
      })

      for (const outcome of ['fails', 'passes', 'times-out']) {
        it(`finalizes dynamic ATR when an expected failure ${outcome}`, async (receiver, run) => {
          receiver.setSettings({ flaky_test_retries_enabled: true, flaky_test_retries_count: 0 })
          const proc = run('./node_modules/.bin/playwright test -c playwright.config.js', {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-dynamic-atr',
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '2,2,2,2,2',
              PLAYWRIGHT_EXPECTED_FAILURE: outcome,
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          })
          const eventsPromise = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url === '/api/v2/citestcycle',
            payloads => {
              const tests = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test').map(event => event.content)
              const status = outcome === 'passes' ? 'pass' : 'fail'
              assert.strictEqual(tests.length, outcome === 'fails' ? 1 : 3)
              assert.ok(tests.every(test => test.meta[TEST_STATUS] === status))
              assert.strictEqual(tests.at(-1).meta[TEST_FINAL_STATUS], status)
              assert.ok(tests.slice(0, -1).every(test => test.meta[TEST_FINAL_STATUS] === undefined))
              if (outcome === 'fails') {
                assert.strictEqual(tests[0].meta[TEST_HAS_FAILED_ALL_RETRIES], undefined)
              }
            }, collectionOptions)
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
          assert.strictEqual(exitCode, outcome === 'fails' ? 0 : 1)
        })
      }

      for (const retryMode of ['disabled', 'suite-zero', 'flat-zero', 'skipped-sibling']) {
        modernRetryTest(`exports serial tests before session end with ${retryMode} retries`, async (receiver, run) => {
          receiver.setSettings({ flaky_test_retries_enabled: retryMode !== 'disabled' })
          receiver.setInfoResponse({ traceReceived: false })
          const traceReceived = receiver.payloadReceived(({ url, payload }) =>
            url === '/api/v2/citestcycle' && payload.events.some(event =>
              event.type === 'test' && event.content.meta[TEST_NAME] === 'exports completed test'),
          30000).then(() => receiver.setInfoResponse({ traceReceived: true }))
          const proc = run('./node_modules/.bin/playwright test -c playwright.config.js', {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-serial-no-retries',
              TRACE_RECEIVED_URL: `http://localhost:${receiver.port}/info`,
              PLAYWRIGHT_SUITE_RETRIES: retryMode === 'suite-zero' || retryMode === 'skipped-sibling' ? '0' : '',
              PLAYWRIGHT_SKIPPED_SIBLING_RETRIES: retryMode === 'skipped-sibling' ? '1' : '',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: retryMode === 'flat-zero' ? '0' : '1',
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: String(retryMode !== 'flat-zero'),
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,1,1,1,1',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          })
          const eventsPromise = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
              const tests = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test').map(event => event.content)
              const executedTests = tests.filter(test => test.meta[TEST_STATUS] !== 'skip')
              assert.strictEqual(executedTests.length, 2)
              assert.ok(executedTests.every(test => test.meta[TEST_FINAL_STATUS] === 'pass'))
              if (retryMode === 'skipped-sibling') {
                const skippedTests = tests.filter(test => test.meta[TEST_STATUS] === 'skip')
                assert.strictEqual(skippedTests.length, 1)
              }
            }, collectionOptions)
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise, traceReceived])
          assert.strictEqual(exitCode, 0)
        })
      }

      const resolvedSerialVersion = version === 'latest' ? latestPlaywrightVersion : version
      const serial166Test = satisfies(resolvedSerialVersion, '>=1.66.0') ? modernRetryTest : global.it.skip

      serial166Test('exports serial tests before session end once dynamic ATR is exhausted', async (receiver, run) => {
        receiver.setSettings({ flaky_test_retries_enabled: true })
        receiver.setInfoResponse({ traceReceived: false })
        const traceReceived = receiver.payloadReceived(({ url, payload }) =>
          url === '/api/v2/citestcycle' && payload.events.some(event =>
            event.type === 'test' &&
            event.content.meta[TEST_NAME] === 'exhausted serial exhausted serial test' &&
            event.content.meta[TEST_FINAL_STATUS] === 'fail'),
        30000).then(() => receiver.setInfoResponse({ traceReceived: true }))
        const proc = run('./node_modules/.bin/playwright test -c playwright.config.js --workers=1', {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-serial-exhausted-export',
            TRACE_RECEIVED_URL: `http://localhost:${receiver.port}/info`,
            DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
            DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,3,3,3,3',
            PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
          },
        })
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
            const tests = payloads.flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test').map(event => event.content)
            const serialAttempts = tests.filter(
              test => test.meta[TEST_NAME] === 'exhausted serial exhausted serial test'
            )
            assert.strictEqual(serialAttempts.length, 2)
            assert.strictEqual(serialAttempts.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined).length, 1)
            assert.strictEqual(serialAttempts.at(-1).meta[TEST_FINAL_STATUS], 'fail')
          }, collectionOptions)
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise, traceReceived])
        assert.strictEqual(exitCode, 1)
      })

      serial166Test('avoids conflicting final statuses when a deferred teardown retry is canceled',
        async (receiver, run) => {
          receiver.setSettings({ flaky_test_retries_enabled: true })
          const config = 'ci-visibility/playwright-serial-canceled-teardown/deferred.config.js'
          const proc = run(
            `./node_modules/.bin/playwright test -c ${config}`,
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'false',
                DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
                PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
              },
            }
          )
          const eventsPromise = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
              const tests = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test').map(event => event.content)
              const teardownAttempts = tests.filter(
                test => test.meta[TEST_NAME] === 'canceled teardown teardown owner'
              )
              const finalTeardown = teardownAttempts.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined)
              assert.strictEqual(teardownAttempts.length, 1)
              assert.strictEqual(finalTeardown.length, 1)
              assert.strictEqual(finalTeardown[0].meta[TEST_STATUS], 'fail')
              assert.strictEqual(finalTeardown[0].meta[TEST_FINAL_STATUS], 'fail')
            }, collectionOptions)
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
          assert.strictEqual(exitCode, 1)
        })

      for (const dynamic of [false, true]) {
        for (const maxFailures of [0, 1, 2]) {
          const outcome = maxFailures ? 'canceled' : 'completed'
          it(`finalizes non-serial ${outcome} retries (dynamic=${dynamic}, maxFailures=${maxFailures})`,
            async (receiver, run) => {
              receiver.setSettings({ flaky_test_retries_enabled: dynamic })
              const args = dynamic ? '' : '--retries=3'
              const proc = run(
                `./node_modules/.bin/playwright test -c playwright.config.js --max-failures=${maxFailures} ${args}`, {
                  cwd,
                  env: {
                    ...getCiVisAgentlessConfig(receiver.port),
                    TEST_DIR: './ci-visibility/playwright-dynamic-atr',
                    DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
                    DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '3,3,3,3,3',
                    PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
                  },
                })
              const eventsPromise = receiver.gatherPayloadsUntilChildExit(
                proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
                  const tests = payloads.flatMap(({ payload }) => payload.events)
                    .filter(event => event.type === 'test').map(event => event.content)
                  assert.strictEqual(tests.length, version === oldest && maxFailures ? maxFailures : 4)
                  assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
                  assert.ok(tests.every(test => test.meta['_dd.playwright.retry_test_id'] === undefined))
                  assert.ok(tests.every(test => test.meta['_dd.playwright.defer_final_status'] === undefined))
                  assert.strictEqual(tests.at(-1).meta[TEST_FINAL_STATUS], 'fail')
                  assert.ok(tests.slice(0, -1).every(test => test.meta[TEST_FINAL_STATUS] === undefined))
                }, collectionOptions)
              const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
              assert.strictEqual(exitCode, 1)
            })
        }
      }

      const resolvedVersion = version === 'latest' ? latestPlaywrightVersion : version
      // Playwright 1.66+ syncs every test in a failing serial suite to the failing test's retry limit.
      const syncsSerialRetries = satisfies(resolvedVersion, '>=1.66.0')
      const serialScenarios = [
        ['different-budgets', syncsSerialRetries ? [4, 4] : [2, 4], ['pass', 'fail'], ''],
        ['earlier-fails-on-retry', syncsSerialRetries ? [2, 1] : [2, 3], ['fail', 'fail'], ''],
        ['later-recovers', [2, 2], ['pass', 'pass'], ''],
        ['all-pass', [1, 1], ['pass', 'pass'], ''],
        // Playwright 1.38 counts failed attempts before retries when enforcing maxFailures.
        [
          'fail-fast',
          version === oldest ? [1, 1] : syncsSerialRetries ? [4, 4] : [2, 4],
          ['pass', 'fail'],
          '--max-failures=1',
        ],
        ['native-retries', [2, 2], ['pass', 'fail'], '--retries=1'],
        ['two-projects', syncsSerialRetries ? [4, 4] : [2, 4], ['pass', 'fail'], ''],
        ['screenshots', syncsSerialRetries ? [4, 4] : [2, 4], ['pass', 'fail'], ''],
      ]
      if (syncsSerialRetries) {
        serialScenarios.push(['zero-earlier-budget', [3, 3], ['pass', 'fail'], ''])
        serialScenarios.push(['earlier-recovers-later-extends', [3, 2], ['pass', 'fail'], ''])
        serialScenarios.push(['nested-zero-prerequisite', [2, 2], ['pass', 'fail'], ''])
        serialScenarios.push(['skipped-prerequisite', [2, 2], ['skip', 'fail'], ''])
        serialScenarios.push(['skipped-teardown-owner', [2, 1], ['pass', 'skip'], ''])
      }
      for (const [scenario, counts, finalStatuses, args] of serialScenarios) {
        modernRetryTest(`finalizes serial ATR executions once for ${scenario}`, async (receiver, run) => {
          if (scenario === 'screenshots') receiver.setMediaResponseDelay(1500)
          receiver.setSettings({
            flaky_test_retries_enabled: scenario !== 'skipped-teardown-owner',
            ...(scenario === 'zero-earlier-budget' && {
              early_flake_detection: {
                enabled: false,
                slow_test_retries: { '5s': 0, '10s': 2, '30s': 2, '5m': 2 },
              },
            }),
          })
          let output = ''
          const proc = run(`./node_modules/.bin/playwright test -c playwright.config.js ${args}`, {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-dynamic-atr-serial',
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
              ...(scenario !== 'zero-earlier-budget' && {
                DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS:
                  scenario === 'earlier-recovers-later-extends' ||
                  scenario === 'nested-zero-prerequisite' ||
                  scenario === 'skipped-prerequisite'
                    ? '1,1,1,1,1'
                    : '1,3,3,3,3',
              }),
              PLAYWRIGHT_SERIAL_SCENARIO: scenario,
              PLAYWRIGHT_OUTPUT_DIR: `./test-results-serial-atr-${scenario}`,
              ADD_DUPLICATE_PLAYWRIGHT_PROJECT: scenario === 'two-projects' ? '1' : '',
              DD_TEST_FAILURE_SCREENSHOTS_ENABLED: String(scenario === 'screenshots'),
              PLAYWRIGHT_FAILURE_SCREENSHOT_MODE: scenario === 'screenshots' ? 'only-on-failure' : 'off',
            },
          })
          const eventsPromise = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url === '/api/v2/citestcycle',
            payloads => {
              const tests = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test').map(event => event.content)
              const projects = scenario === 'two-projects' ? ['chromium', 'second-chromium'] : ['chromium']
              assert.ok(tests.every(test => test.meta['_dd.playwright.retry_test_id'] === undefined))
              assert.ok(tests.every(test => test.meta['_dd.playwright.defer_final_status'] === undefined))
              for (const project of projects) {
                for (const [index, name] of ['earlier short test', 'later slow test'].entries()) {
                  let testName = `different budgets ${name}`
                  if (index === 0 && (scenario === 'nested-zero-prerequisite' ||
                    scenario === 'skipped-prerequisite' ||
                    scenario === 'skipped-teardown-owner')) {
                    testName = `different budgets explicit zero retries ${name}`
                  } else if (index === 1 && scenario === 'skipped-teardown-owner') {
                    testName = `different budgets retryable skipped teardown ${name}`
                  }
                  const attempts = tests.filter(test => test.meta[TEST_NAME] === testName &&
                    test.meta[TEST_BROWSER_NAME] === project)
                  const isSkippedExpected = finalStatuses[index] === 'skip'
                  const executions = isSkippedExpected
                    ? attempts
                    : attempts.filter(test => test.meta[TEST_STATUS] !== 'skip')
                  assert.strictEqual(executions.length, counts[index], name)
                  const finalExecutions = attempts.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined)
                  assert.strictEqual(finalExecutions.length, 1, name)
                  assert.strictEqual(executions.at(-1).meta[TEST_FINAL_STATUS], finalStatuses[index], name)
                  if (scenario === 'screenshots' && index === 1) {
                    assert.ok(executions.every(test => test.meta[TEST_FAILURE_SCREENSHOT_UPLOADED] === 'true'))
                  }
                }
              }
            }, collectionOptions).catch(error => {
            error.message += `\nPlaywright output:\n${output}`
            throw error
          })
          proc.stdout?.on('data', chunk => { output += chunk.toString() })
          proc.stderr?.on('data', chunk => { output += chunk.toString() })
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
          // Playwright 1.38 classifies a failure with a skipped retry as flaky, so this run succeeds.
          const isOldSerialFlaky = version === oldest && scenario === 'earlier-fails-on-retry'
          const expectedExitCode =
            (finalStatuses.includes('fail') || scenario === 'skipped-teardown-owner') && !isOldSerialFlaky ? 1 : 0
          assert.strictEqual(exitCode, expectedExitCode, output)
        })
      }

      for (const name of ['', 'same-name']) {
        for (const nativeFirst of [false, true]) {
          const label = `${name || 'unnamed'}, nativeFirst=${nativeFirst}`
          it(`isolates dynamic ATR for colliding project names (${label})`, async (receiver, run) => {
            receiver.setSettings({ flaky_test_retries_enabled: true })
            const proc = run(
              './node_modules/.bin/playwright test -c ci-visibility/playwright-dynamic-atr-projects.config.js', {
                cwd,
                env: {
                  ...getCiVisAgentlessConfig(receiver.port),
                  DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
                  DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,1,1,1,1',
                  PLAYWRIGHT_PROJECT_NAME: name,
                  PLAYWRIGHT_NATIVE_PROJECT_FIRST: nativeFirst ? '1' : '',
                  PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
                },
              })
            const eventsPromise = receiver.gatherPayloadsUntilChildExit(
              proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
                const tests = payloads.flatMap(({ payload }) => payload.events)
                  .filter(event => event.type === 'test').map(event => event.content)
                assert.strictEqual(tests.length, 6)
                for (const [source, count] of [['automatic', 2], ['native', 4]]) {
                  const attempts = tests.filter(test => test.meta['test.retry_source'] === source)
                  assert.strictEqual(attempts.length, count, source)
                  assert.ok(attempts.every(test => test.meta[TEST_STATUS] === 'fail'))
                  assert.ok(attempts.slice(0, -1).every(test => test.meta[TEST_FINAL_STATUS] === undefined))
                  assert.strictEqual(attempts.at(-1).meta[TEST_FINAL_STATUS], 'fail')
                  assert.strictEqual(attempts.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
                }
              }, collectionOptions)
            const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
            assert.strictEqual(exitCode, 1)
          })
        }
      }

      const dynamicCases = [
        {
          name: 'elapsed duration',
          buckets: '3,1,1,1,1',
          attempts: 2,
          env: { PLAYWRIGHT_SLOW_INITIAL_ATTEMPT: '1' },
        },
        {
          name: 'serial retry offset',
          requiresModernPlaywright: true,
          buckets: '1,1,1,1,1',
          attempts: 2,
          env: { PLAYWRIGHT_SERIAL_RETRY: '1' },
        },
      ]
      for (const scope of ['CLI', 'suite']) {
        for (const retries of [0, 1, 3]) {
          if (scope === 'CLI' && retries === 0) continue // Zero project retries enables ATR.
          dynamicCases.push({
            name: `${scope} retries=${retries}`,
            requiresModernPlaywright: scope === 'suite',
            buckets: retries === 1 ? '3,3,3,3,3' : '1,1,1,1,1',
            attempts: retries + 1,
            args: scope === 'CLI' ? `--retries=${retries}` : '',
            env: scope === 'suite' ? { PLAYWRIGHT_SUITE_RETRIES: String(retries) } : {},
          })
        }
      }
      for (const scenario of dynamicCases) {
        const runTest = scenario.requiresModernPlaywright ? modernRetryTest : it
        runTest(`respects dynamic ATR ${scenario.name}`, async (receiver, run) => {
          receiver.setSettings({ flaky_test_retries_enabled: true })
          const proc = run(`./node_modules/.bin/playwright test -c playwright.config.js ${scenario.args || ''}`, {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-dynamic-atr',
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
              DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: scenario.buckets,
              ...scenario.env,
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          })
          const eventsPromise = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url === '/api/v2/citestcycle',
            payloads => {
              const tests = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test').map(event => event.content)
                .filter(test => test.meta[TEST_NAME] === 'always fails' && test.meta[TEST_STATUS] !== 'skip')
              assert.strictEqual(tests.length, scenario.attempts)
              assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.strictEqual(tests.at(-1).meta[TEST_FINAL_STATUS], 'fail')
              if (scenario.attempts > 1) {
                assert.strictEqual(tests.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
              }
              assert.ok(tests.slice(0, -1).every(test => test.meta[TEST_FINAL_STATUS] === undefined))
            }, collectionOptions)
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
          assert.strictEqual(exitCode, 1)
        })
      }

      it('is disabled if DD_CIVISIBILITY_FLAKY_RETRY_ENABLED is false', async (receiver, run) => {
        receiver.setSettings({
          itr_enabled: false,
          code_coverage: false,
          tests_skipping: false,
          flaky_test_retries_enabled: true,
          early_flake_detection: {
            enabled: false,
          },
        })

        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: 'false',
              TEST_DIR: './ci-visibility/playwright-tests-automatic-retry',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          }
        )

        const receiverPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(tests.length, 1)
            assert.strictEqual(tests.filter(
              (test) => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr
            ).length, 0)
          }, collectionOptions)

        await Promise.all([once(proc, 'exit'), receiverPromise])
      })

      it('retries DD_CIVISIBILITY_FLAKY_RETRY_COUNT times', async (receiver, run) => {
        receiver.setSettings({
          itr_enabled: false,
          code_coverage: false,
          tests_skipping: false,
          flaky_test_retries_enabled: true,
          early_flake_detection: {
            enabled: false,
          },
        })

        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-automatic-retry',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          }
        )

        const receiverPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            assert.strictEqual(tests.length, 2)

            const failedTests = tests.filter(test => test.meta[TEST_STATUS] === 'fail')
            assert.strictEqual(failedTests.length, 2)

            const failedRetryTests = failedTests.filter(
              test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr
            )
            assert.strictEqual(failedRetryTests.length, 1)
          }, collectionOptions)

        await Promise.all([once(proc, 'exit'), receiverPromise])
      })

      it('sets TEST_HAS_FAILED_ALL_RETRIES when all ATR attempts fail', async (receiver, run) => {
        receiver.setSettings({
          itr_enabled: false,
          code_coverage: false,
          tests_skipping: false,
          flaky_test_retries_enabled: true,
          flaky_test_retries_count: 1,
          early_flake_detection: {
            enabled: false,
          },
        })

        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-automatic-retry',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '1',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          }
        )

        const receiverPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)

            const failedTests = tests.filter(test => test.meta[TEST_STATUS] === 'fail')
            assert.strictEqual(failedTests.length, 2, 'initial + 1 ATR retry, both fail')
            const lastFailed = failedTests[failedTests.length - 1]
            assert.strictEqual(lastFailed.meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
            assert.strictEqual(lastFailed.meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.atr)
          }, collectionOptions)

        await Promise.all([once(proc, 'exit'), receiverPromise])
      })
    })

    context('retry outcome metadata', () => {
      for (const outcome of ['fails', 'passes', 'times-out']) {
        it(`identifies expected failures only when the test ${outcome}`, async (receiver, run) => {
          receiver.setSettings({ flaky_test_retries_enabled: true })
          const proc = run('./node_modules/.bin/playwright test -c playwright.config.js', {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-dynamic-atr',
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'false',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
              PLAYWRIGHT_EXPECTED_FAILURE: outcome,
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          })
          const eventsPromise = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
              const tests = payloads.flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test').map(event => event.content)
              assert.strictEqual(tests.length, outcome === 'fails' ? 1 : 3)
              assert.ok(tests.every(test => test.meta[TEST_STATUS] === (outcome === 'passes' ? 'pass' : 'fail')))
              assert.ok(tests.every(test => test.meta['test.result'] === (outcome === 'fails' ? 'xfail' : undefined)))
              assert.ok(tests.every(test => test.meta['test.playwright.has_non_retriable_error'] === undefined))
              assert.strictEqual(tests.filter(test =>
                test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr).length, outcome === 'fails' ? 0 : 2)
            })
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
          assert.strictEqual(exitCode, outcome === 'fails' ? 0 : 1)
        })
      }

      // Playwright added conditional retry entries in 1.66.
      const resolvedRetryVersion = version === 'latest' ? latestPlaywrightVersion : version
      const conditionalRetryTest = satisfies(resolvedRetryVersion, '>=1.66.0') ? it : global.it.skip
      conditionalRetryTest('respects conditional suite retries without ATR interference', async (receiver, run) => {
        receiver.setSettings({ flaky_test_retries_enabled: true })
        const proc = run('./node_modules/.bin/playwright test -c playwright.config.js', {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-conditional-retries',
            DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
            PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
          },
        })
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
            const tests = payloads.flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test').map(event => event.content)
            const matching = tests.filter(test => test.meta[TEST_NAME] === 'conditional retries retries matching error')
            const nonMatching = tests.filter(
              test => test.meta[TEST_NAME] === 'conditional retries does not retry non-matching error'
            )
            const stickyMatching = tests.filter(
              test => test.meta[TEST_NAME] === 'sticky conditional retries retries sticky matching error'
            )

            assert.strictEqual(matching.length, 3)
            assert.strictEqual(matching[0].meta[TEST_RETRY_REASON], undefined)
            assert.ok(matching.slice(1).every(test => test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.ext))
            assert.strictEqual(matching.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined).length, 1)
            assert.strictEqual(matching.at(-1).meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(matching.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')

            assert.strictEqual(nonMatching.length, 1)
            assert.strictEqual(nonMatching[0].meta[TEST_RETRY_REASON], undefined)
            assert.strictEqual(nonMatching[0].meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(nonMatching[0].meta[TEST_HAS_FAILED_ALL_RETRIES], undefined)

            // A sticky regex matches on attempt 0 (advancing lastIndex inside Playwright) and fails on attempt 1.
            assert.strictEqual(stickyMatching.length, 2)
            assert.strictEqual(stickyMatching[0].meta[TEST_RETRY_REASON], undefined)
            assert.strictEqual(stickyMatching[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.ext)
            assert.strictEqual(stickyMatching.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined).length, 1)
            assert.strictEqual(stickyMatching.at(-1).meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(stickyMatching.at(-1).meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
          }, collectionOptions)
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 1)
      })

      conditionalRetryTest('preserves shared sticky regex state across project retry rules', async (receiver, run) => {
        receiver.setSettings({ flaky_test_retries_enabled: true })
        const proc = run(
          './node_modules/.bin/playwright test -c ci-visibility/playwright-conditional-retries/shared-sticky.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          }
        )
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
            const tests = payloads.flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test').map(event => event.content)

            // The first rule matches and advances the shared sticky regex, so the second rule does not match.
            assert.strictEqual(tests.length, 2)
            assert.strictEqual(tests[0].meta[TEST_RETRY_REASON], undefined)
            assert.strictEqual(tests[1].meta[TEST_RETRY_REASON], TEST_RETRY_REASON_TYPES.ext)
            assert.strictEqual(tests.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined).length, 1)
            assert.strictEqual(tests[1].meta[TEST_FINAL_STATUS], 'fail')
            assert.strictEqual(tests[1].meta[TEST_HAS_FAILED_ALL_RETRIES], 'true')
          }, collectionOptions)
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 1)
      })

      // Playwright added the non-retriable snapshot marker in 1.43.
      const snapshotTest = satisfies(version, '>=1.43.0') || version === 'latest' ? it : global.it.skip
      for (const snapshot of ['missing', 'missing-no-update', 'mismatch']) {
        snapshotTest(`reports snapshot retryability for ${snapshot}`, async (receiver, run) => {
          receiver.setSettings({ flaky_test_retries_enabled: true })
          const config = './ci-visibility/playwright-snapshot-retryability/config.js'
          const proc = run(`./node_modules/.bin/playwright test -c ${config}`, {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PLAYWRIGHT_SNAPSHOT_CASE: snapshot,
              DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'false',
              DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          })
          const eventsPromise = receiver.gatherPayloadsUntilChildExit(
            proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
              const events = payloads.flatMap(({ payload }) => payload.events)
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              const nonRetriable = snapshot === 'missing'
              assert.strictEqual(tests.length, nonRetriable ? 1 : 3)
              assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
              assert.ok(tests.every(test => test.meta['test.result'] === undefined))
              assert.ok(tests.every(test =>
                test.meta['test.playwright.has_non_retriable_error'] === (nonRetriable ? 'true' : undefined)))
              assert.strictEqual(tests.filter(test =>
                test.meta[TEST_RETRY_REASON] === TEST_RETRY_REASON_TYPES.atr).length, nonRetriable ? 0 : 2)
              const session = events.find(event => event.type === 'test_session_end').content
              assert.strictEqual(session.meta[TEST_STATUS], 'fail')
              assert.strictEqual(session.meta['test.playwright.has_non_retriable_error'], undefined)
              assert.strictEqual(session.meta['test.result'], undefined)
            })
          const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
          assert.strictEqual(exitCode, 1)
        })
      }
    })

    contextNewVersions('dynamic name detection', () => {
      it('tags new tests with dynamic names and logs a warning', async (receiver, run) => {
        receiver.setSettings({
          early_flake_detection: {
            enabled: true,
            slow_test_retries: { '5s': 1 },
            faulty_session_threshold: 100,
          },
          known_tests_enabled: true,
        })
        receiver.setKnownTests({ playwright: {} })

        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisEvpProxyConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-tests-dynamic',
              PLAYWRIGHT_OUTPUT_DIR: getUniqueOutputDir(),
            },
          }
        )

        const eventsPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(event => event.type === 'test').map(event => event.content)
            const uniqueTests = new Map(tests.map(test => [test.meta[TEST_NAME], test]))

            assert.strictEqual(uniqueTests.size, 8)
            for (const test of uniqueTests.values()) {
              assert.strictEqual(test.meta[TEST_IS_NEW], 'true')
              assert.strictEqual(test.meta[TEST_HAS_DYNAMIC_NAME], 'true')
            }
          }, collectionOptions)

        let testOutput = ''
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 0, testOutput)
        assert.match(testOutput, /detected as new but their names contain dynamic data/)
      })
    })
  })
})
