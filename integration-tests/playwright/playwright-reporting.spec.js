'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const path = require('node:path')
const { inspect } = require('node:util')

const { Channel, tracingChannel } = require('dc-polyfill')
const proxyquire = require('proxyquire').noPreserveCache()
const satisfies = require('semifies')
const sinon = require('sinon')

const {
  sandboxCwd,
  useSandbox,
  installPlaywrightChromium,
  getCiVisAgentlessConfig,
  getCiVisEvpProxyConfig,
  assertObjectContains,
  createParallelIt,
} = require('../helpers')
const { createWebAppServer } = require('../ci-visibility/web-app-server')
const {
  TEST_STATUS,
  TEST_FINAL_STATUS,
  TEST_SOURCE_START,
  TEST_SOURCE_END,
  TEST_TYPE,
  TEST_SOURCE_FILE,
  TEST_PARAMETERS,
  TEST_BROWSER_NAME,
  TEST_FRAMEWORK_VERSION,
  TEST_SUITE,
  TEST_CODE_OWNERS,
  TEST_SESSION_NAME,
  TEST_COMMAND,
  DD_TEST_IS_USER_PROVIDED_SERVICE,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_FAILED_TEST_REPLAY,
  TEST_NAME,
  TEST_SESSION_EMPTY_REASON,
  TEST_SKIP_REASON,
  DD_CAPABILITIES_IMPACTED_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS,
  TEST_FAILURE_SCREENSHOT_UPLOADED,
  TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR,
  TEST_FAILURE_VIDEO_UPLOADED,
  TEST_FAILURE_VIDEO_UPLOAD_ERROR,
  TEST_FAILURE_VIDEO_SCOPE,
} = require('../../packages/dd-trace/src/plugins/util/test')
const { DD_HOST_CPU_COUNT } = require('../../packages/dd-trace/src/plugins/util/env')
const { ERROR_MESSAGE } = require('../../packages/dd-trace/src/constants')

const { PLAYWRIGHT_VERSION, TEST_OPTIMIZATION_NODE_SHARD } = process.env

const { getLatestPlaywrightSpecifier, latest: latestPlaywrightVersion, oldest } = require('./versions')
const latest = getLatestPlaywrightSpecifier()
const latestResolvedVersion = latest === 'latest' ? latestPlaywrightVersion : latest
const versions = [oldest, latest]
const REQUEST_ERROR_TAG_TEST_DIR = './ci-visibility/playwright-tests-request-error-tag'
const SCREENSHOT_CAPTURE_DISABLED_WARNING =
  'DD_TEST_FAILURE_SCREENSHOTS_ENABLED is true, but Playwright screenshot capture is disabled.'
const SCREENSHOT_UPLOAD_UNSUPPORTED_WARNING =
  'DD_TEST_FAILURE_SCREENSHOTS_ENABLED is true, but Playwright screenshot upload is not supported'
const VIDEO_CAPTURE_DISABLED_WARNING =
  'DD_TEST_FAILURE_VIDEOS_ENABLED is true, but Playwright video capture is disabled.'
const VIDEO_UPLOAD_UNSUPPORTED_VERSION_WARNING =
  'DD_TEST_FAILURE_VIDEOS_ENABLED is true, but Playwright video upload requires Playwright 1.38.0 or later.'
const EMPTY_SHARD_SKIP_REASON = 'No tests were assigned to this shard'
const UNBOUND_RUNNER_EXPORT_VERSION = '1.59.0'
const nodeShardIndex = ['oldest', 'latest'].indexOf(TEST_OPTIMIZATION_NODE_SHARD)
const nodeShard = nodeShardIndex === -1 ? undefined : { index: nodeShardIndex, count: 2 }

function createPlaywrightIt () {
  return createParallelIt(global.it, { withReceiver: true, shard: nodeShard })
}

function assertRequestErrorTag (events, tag) {
  const eventTypes = ['test_session_end', 'test_module_end', 'test_suite_end', 'test']
  for (const eventType of eventTypes) {
    const event = events.find(event => event.type === eventType)
    assert.ok(event, `should have ${eventType} event`)
    assert.strictEqual(event.content.meta[tag], 'true', `${eventType} should have ${tag} tag`)
  }
}

describe('Playwright failure media configuration', () => {
  afterEach(() => sinon.restore())

  const cases = []
  for (const screenshot of [undefined, false, true]) {
    for (const video of [undefined, false, true]) {
      cases.push({ screenshot, video, pluginEnabled: true })
    }
  }
  cases.push({ screenshot: true, video: true, pluginEnabled: false })

  for (const { screenshot, video, pluginEnabled } of cases) {
    const flags = `screenshots=${screenshot}, videos=${video}, plugin=${pluginEnabled}`
    it(`only enables capture for explicit flags (${flags})`, () => {
      const env = { ...process.env }
      delete env.DD_TEST_FAILURE_SCREENSHOTS_ENABLED
      delete env.DD_TEST_FAILURE_VIDEOS_ENABLED
      if (screenshot !== undefined) env.DD_TEST_FAILURE_SCREENSHOTS_ENABLED = String(screenshot)
      if (video !== undefined) env.DD_TEST_FAILURE_VIDEOS_ENABLED = String(video)
      sinon.stub(process, 'env').value(env)

      // Isolate the instrumentation's subscriptions without registering hooks in the test runner.
      const channels = new Map()
      const tracingChannels = new Map()
      proxyquire('../../packages/datadog-instrumentations/src/playwright', {
        './helpers/instrument': {
          '@noCallThru': true,
          addHook () {},
          /** @param {string} name */
          channel (name) {
            if (!channels.has(name)) channels.set(name, new Channel(name))
            return channels.get(name)
          },
          /** @param {string} name */
          tracingChannel (name) {
            if (!tracingChannels.has(name)) {
              const events = {}
              for (const event of ['start', 'end', 'asyncStart', 'asyncEnd', 'error']) {
                events[event] = new Channel(`${name}:${event}`)
              }
              tracingChannels.set(name, tracingChannel(events))
            }
            return tracingChannels.get(name)
          },
        },
      })
      if (pluginEnabled) channels.get('ci:playwright:library-configuration').subscribe(() => {})

      const screenshotEnabled = screenshot === true && pluginEnabled
      const videoEnabled = video === true && pluginEnabled
      const projects = [
        [{}, {
          ...(screenshotEnabled && { screenshot: 'only-on-failure' }),
          ...(videoEnabled && { video: 'retain-on-failure' }),
        }],
        [{ screenshot: 'off', video: 'off' }, {
          screenshot: screenshotEnabled ? 'only-on-failure' : 'off',
          video: videoEnabled ? 'retain-on-failure' : 'off',
        }],
        [{
          screenshot: { mode: 'off', fullPage: true },
          video: { mode: 'on-first-retry', size: { width: 320, height: 240 } },
        }, {
          screenshot: { mode: screenshotEnabled ? 'only-on-failure' : 'off', fullPage: true },
          video: {
            mode: videoEnabled ? 'retain-on-failure' : 'on-first-retry', size: { width: 320, height: 240 },
          },
        }],
        [{ screenshot: 'on', video: 'on' }, { screenshot: 'on', video: 'on' }],
        [{
          screenshot: { mode: 'on', fullPage: true },
          video: { mode: 'on', size: { width: 320, height: 240 } },
        }, {
          screenshot: { mode: 'on', fullPage: true },
          video: { mode: 'on', size: { width: 320, height: 240 } },
        }],
      ]
      for (const [use, expected] of projects) {
        const project = { use }
        tracingChannels.get('orchestrion:playwright:FullProjectInternal').end.publish({ self: { project } })
        assert.deepStrictEqual(project.use, expected)
      }
    })
  }
})

const unboundRunnerExportContext = !PLAYWRIGHT_VERSION || PLAYWRIGHT_VERSION === 'latest'
  ? context
  : context.skip

unboundRunnerExportContext(`playwright@${UNBOUND_RUNNER_EXPORT_VERSION} unbound runner export`, function () {
  const it = createPlaywrightIt()
  let cwd

  this.timeout(80000)

  useSandbox([`@playwright/test@${UNBOUND_RUNNER_EXPORT_VERSION}`], true)

  before(() => {
    cwd = sandboxCwd()
  })

  it('uses the explicit config when runAllTestsWithConfig is called unbound', async (receiver, run) => {
    let testOutput = ''
    const proc = run(
      'node ./ci-visibility/playwright-unbound-runner.js',
      {
        cwd,
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          NODE_OPTIONS: '',
          TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
        },
      }
    )
    proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
    proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })
    const [exitCode] = await once(proc, 'exit')
    assert.strictEqual(exitCode, 0, testOutput)
  })
})

const legacyListingVersions = ['1.30.0', '1.31.0', '1.32.0', '1.33.0']
for (const version of [oldest, ...legacyListingVersions, '1.55.1', '1.60.0', latest]) {
  if (PLAYWRIGHT_VERSION === 'oldest' && version !== oldest) continue
  // Run intermediate-version regressions in the latest CI job.
  if (PLAYWRIGHT_VERSION === 'latest' && version === oldest) continue

  // Playwright versions below the release line's minimum are not instrumented.
  const listingContext = version === latest || satisfies(version, `>=${oldest}`) ? describe : describe.skip
  listingContext(`playwright@${version} test listing`, function () {
    const it = createPlaywrightIt()

    this.timeout(60000)
    useSandbox([`@playwright/test@${version}`])

    const listingCases = [
      ['lists matching tests', '--list --reporter=json --grep-invert @excluded', 0],
      ['preserves listing errors', '--list --reporter=line --grep nonexistent-test-name', 1],
    ]
    // Keep execution controls on the existing matrix; extra legacy versions cover discovery flag layouts.
    if (!legacyListingVersions.includes(version)) {
      listingCases.push(['runs tests with the list reporter', '--reporter=list', 0])
    }
    for (const [name, args, exitCode] of listingCases) {
      it(name, async (receiver, run) => {
        let stdout = ''
        let stderr = ''
        const events = []
        receiver.on('message', ({ url, payload }) => {
          if (url.endsWith('/api/v2/citestcycle')) events.push(...payload.events)
        })
        const proc = run(`./node_modules/.bin/playwright test -c playwright.config.js ${args}`, {
          cwd: sandboxCwd(),
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        })
        proc.stdout?.on('data', chunk => { stdout += chunk.toString() })
        proc.stderr?.on('data', chunk => { stderr += chunk.toString() })
        const [actualExitCode] = await once(proc, 'close')
        const output = stdout + stderr
        const isListing = args.startsWith('--list')
        const isSuccessfulListing = isListing && exitCode === 0
        const expectedTypes = isListing
          ? ['test_module_end', 'test_session_end']
          : ['test', 'test_module_end', 'test_session_end', 'test_suite_end']
        assert.deepStrictEqual(
          events.filter(event => event.type.startsWith('test')).map(event => ({
            type: event.type,
            status: event.content.meta[TEST_STATUS],
            skipReason: event.content.meta[TEST_SKIP_REASON],
            emptyReason: event.content.meta[TEST_SESSION_EMPTY_REASON],
          })).sort((a, b) => a.type.localeCompare(b.type)),
          expectedTypes.map(type => ({
            type,
            status: exitCode !== 0 ? 'fail' : (isListing ? 'skip' : 'pass'),
            skipReason: isSuccessfulListing ? 'Test discovery only (--list)' : undefined,
            emptyReason: isSuccessfulListing ? 'test_discovery' : undefined,
          }))
        )
        assert.strictEqual(actualExitCode, exitCode, output)
        if (args.startsWith('--list')) {
          if (exitCode === 0) {
            const report = JSON.parse(stdout)
            assert.strictEqual(report.suites[0].specs[0].title, 'should report request error tags')
            assert.deepStrictEqual(report.suites[0].specs[0].tests[0].results, [])
          } else if (version === '1.18.0') {
            // Playwright 1.18 returns before finalizing its list-mode reporter when no tests match.
            assert.strictEqual(stdout, '')
          } else if (version === '1.30.0') {
            assert.match(output, /no tests found\./)
          } else {
            assert.match(output, /No tests found/)
          }
        } else {
          assert.match(output, /1 passed/)
        }
      })
    }
  })
}

// --last-failed requires Playwright 1.44 or newer.
const retryHistoryContext = PLAYWRIGHT_VERSION === 'oldest' ? describe.skip : describe

retryHistoryContext(`playwright@${latest} SDK retry history`, function () {
  const it = createPlaywrightIt()
  this.timeout(60000)
  useSandbox([`@playwright/test@${latest}`])

  for (const feature of ['efd', 'attempt-to-fix']) {
    it(`can select a test whose ${feature} repetition failed`, async (receiver, run) => {
      // EFD also covers preserving distinct IDs for native repetitions.
      const nativeRepeats = feature === 'efd' ? 2 : 1
      const cwd = sandboxCwd()
      const outputDir = `./test-results-retry-history-${feature}`
      const historyFile = path.join(cwd, outputDir, '.last-run.json')
      receiver.setSettings({
        early_flake_detection: {
          enabled: feature !== 'attempt-to-fix',
          slow_test_retries: { '5s': 1 },
          faulty_session_threshold: 100,
        },
        known_tests_enabled: feature !== 'attempt-to-fix',
        test_management: { enabled: feature === 'attempt-to-fix', attempt_to_fix_retries: 1 },
      })
      receiver.setKnownTests({ playwright: {} })
      receiver.setTestManagementTests({
        playwright: {
          suites: {
            'retry-history-test.js': {
              tests: { 'fails only SDK repetitions': { properties: { attempt_to_fix: true } } },
            },
          },
        },
      })
      const command = './node_modules/.bin/playwright test ' +
        `-c playwright.config.js --workers=${nativeRepeats} --retries=0 --repeat-each=${nativeRepeats} --reporter=json`
      const execute = async (args, traced) => {
        let stdout = ''
        let stderr = ''
        const proc = run(`${command} ${args}`, {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            NODE_OPTIONS: traced ? '-r dd-trace/ci/init' : '',
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: 'false',
            TEST_DIR: './ci-visibility/playwright-retry-history',
            PLAYWRIGHT_OUTPUT_DIR: outputDir,
            NATIVE_REPEAT_EACH: String(nativeRepeats),
          },
        })
        proc.stdout?.on('data', data => { stdout += data.toString() })
        proc.stderr?.on('data', data => { stderr += data.toString() })
        let events = []
        const eventsPromise = traced
          ? receiver.gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
            events = payloads.flatMap(({ payload }) => payload.events)
          })
          : undefined
        const [[exitCode]] = await Promise.all([once(proc, 'close'), eventsPromise])
        assert.ok(stdout.trim(), `Playwright exited with code ${exitCode} without a JSON report: ${stderr}`)
        return { exitCode, report: JSON.parse(stdout), events }
      }
      const seed = await execute('', true)
      const history = JSON.parse(await fs.readFile(historyFile, 'utf8'))
      assert.strictEqual(seed.events.filter(event => event.type === 'test').length, 2 * nativeRepeats)
      assert.strictEqual(seed.report.stats.expected, nativeRepeats)
      assert.strictEqual(seed.report.stats.unexpected, nativeRepeats)
      assert.strictEqual(new Set(history.failedTests).size, nativeRepeats)

      // Exercise native history filtering without starting another set of workers.
      const result = await execute('--last-failed --list', false)
      assert.strictEqual(result.exitCode, 0, JSON.stringify(result.report.errors))
      const specs = result.report.suites[0].specs
      const selectedTests = specs.flatMap(({ tests }) => tests)
      const listedSpecIds = new Set(specs.map(({ id }) => id))
      const failedTestIds = new Set(history.failedTests)

      if (satisfies(latestResolvedVersion, '>=1.65.0') && nativeRepeats > 1) {
        for (const specId of listedSpecIds) {
          assert.ok(failedTestIds.has(specId), `${specId} should be one of the failed test ids`)
        }
        assert.strictEqual(selectedTests.length, failedTestIds.size)
      } else {
        assert.deepStrictEqual(listedSpecIds, failedTestIds)
      }
      assert.deepStrictEqual(
        selectedTests.map(({ results }) => results),
        Array.from({ length: nativeRepeats }, () => [])
      )
    })
  }
})

versions.forEach((version) => {
  if (PLAYWRIGHT_VERSION === 'oldest' && version !== oldest) return
  if (PLAYWRIGHT_VERSION === 'latest' && version !== latest) return

  describe(`playwright@${version} worker traces`, function () {
    const it = createPlaywrightIt()
    const workerTraceIt = version === 'latest' || satisfies(version, '>=1.38.0') ? it : global.it.skip
    useSandbox([`@playwright/test@${version}`])

    it('reports source ranges for executed and statically skipped declarations', async (receiver, run) => {
      const proc = run('./node_modules/.bin/playwright test -c playwright.config.js /attempt-to-fix-test.js', {
        cwd: sandboxCwd(),
        env: {
          ...getCiVisAgentlessConfig(receiver.port),
          TEST_DIR: './ci-visibility/playwright-tests-test-management',
          SHOULD_ALWAYS_PASS: 'true',
          SHOULD_INCLUDE_SKIPPED_TEST: 'true',
        },
      })
      const events = receiver.gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle',
        payloads => {
          const ranges = payloads.flatMap(({ payload }) => payload.events)
            .filter(event => event.type === 'test')
            .map(({ content: { metrics } }) => [metrics[TEST_SOURCE_START], metrics[TEST_SOURCE_END]])
            .sort(([a], [b]) => a - b)
          assert.deepStrictEqual(ranges, [[7, 23], [25, 27], [41, 43]])
        })
      const [[exitCode]] = await Promise.all([once(proc, 'close'), events])
      assert.strictEqual(exitCode, 0)
    })

    workerTraceIt('round-trips trace, span, and parent IDs from parallel workers', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js --repeat-each=2 --workers=2',
        {
          cwd: sandboxCwd(),
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            DD_TRACE_PROPAGATION_STYLE_EXTRACT: 'datadog,tracecontext',
            DD_INJECT_FORCE: 'true',
            TEST_DIR: './ci-visibility/playwright-worker-ids',
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url === '/api/v2/citestcycle',
        payloads => {
          const spans = payloads.flatMap(({ payload }) => payload.events)
            .filter(({ type, content }) => type === 'span' && content.name === 'playwright.worker.ids')
            .map(({ content }) => content)
          assert.strictEqual(spans.length, 2)
          assert.notStrictEqual(spans[0].meta['ipc.worker'], spans[1].meta['ipc.worker'])
          for (const span of spans) {
            assert.strictEqual(span.meta['ipc.transport'], 'fork')
            assert.strictEqual(span.meta['_dd.p.tid'], '1234567890abcdef')
            assert.strictEqual(span.trace_id, 0xfedcba9876543210n)
            assert.strictEqual(span.parent_id, 0xabcdef0123456789n)
            assert.strictEqual(span.span_id, BigInt(span.meta['ipc.span_id']))
          }
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'close'), eventsPromise])
      assert.strictEqual(exitCode, 0)
    })
  })

  describe(`playwright@${version} global errors`, function () {
    const it = createPlaywrightIt()
    this.timeout(60000)
    useSandbox([`@playwright/test@${version}`])

    for (const mode of ['collection', 'global-setup', 'web-server', 'global-teardown']) {
      it(`preserves ${mode} errors on the session and module`, async (receiver, run) => {
        const cwd = sandboxCwd()
        let output = ''
        const proc = run(
          './node_modules/.bin/playwright test ' +
          '-c ./ci-visibility/playwright-tests-global-error/playwright.config.js --project=chromium --shard=2/5',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: 'false',
              PLAYWRIGHT_GLOBAL_ERROR_MODE: mode,
            },
          }
        )
        proc.stdout?.on('data', chunk => { output += chunk.toString() })
        proc.stderr?.on('data', chunk => { output += chunk.toString() })
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          payloads => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const tests = events.filter(({ type }) => type === 'test')
            assert.strictEqual(tests.length, mode === 'global-teardown' ? 1 : 0)
            for (const test of tests) assert.strictEqual(test.content.meta[TEST_STATUS], 'pass')
            const expectedError = mode === 'web-server'
              ? /Process from config.webServer was not able to start/
              : new RegExp(`Synthetic ${mode} failure${mode === 'collection' ? ' 0' : ''}`)
            for (const type of ['test_session_end', 'test_module_end']) {
              const matching = events.filter(event => event.type === type)
              assert.strictEqual(matching.length, 1, `expected one ${type}`)
              const { content } = matching[0]
              assert.strictEqual(content.meta[TEST_STATUS], 'fail')
              assert.strictEqual(content.meta[TEST_SESSION_EMPTY_REASON], undefined)
              assert.match(content.meta[ERROR_MESSAGE], expectedError)
              assert.strictEqual(content.error, 1)
              if (mode !== 'web-server') assert.match(content.meta['error.stack'], expectedError)
            }
          }
        )
        const [[exitCode]] = await Promise.all([once(proc, 'close'), eventsPromise])
        assert.strictEqual(exitCode, 1, output)
      })
    }
  })
})

versions.forEach((version) => {
  if (PLAYWRIGHT_VERSION === 'oldest' && version !== oldest) return
  if (PLAYWRIGHT_VERSION === 'latest' && version !== latest) return

  // TODO: Remove this once we drop suppport for v5
  const contextNewVersions = satisfies(version, '>=1.38.0') || version === 'latest' ? context : context.skip
  const contextOldVersions = version !== 'latest' && satisfies(version, '<1.38.0') ? context : context.skip

  describe(`playwright@${version}`, function () {
    const it = createPlaywrightIt()
    const deferredFailureScreenshotTest = satisfies(version, '>=1.60.0') || version === 'latest'
      ? it
      : global.it.skip
    const emptyShardTest = satisfies(version, '>=1.38.0') || version === 'latest'
      ? it
      : global.it.skip

    let cwd, webAppPort, webAppServer

    this.timeout(80000)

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

    context('with Test Optimization disabled', () => {
      for (const [reason, configuration] of [
        ['missing API key', { DD_API_KEY: undefined }],
        ['Test Optimization disabled', { DD_CIVISIBILITY_ENABLED: 'false' }],
        ['tracing disabled', { DD_TRACE_ENABLED: 'false' }],
      ]) {
        for (const shouldFail of [false, true]) {
          it(`runs a ${shouldFail ? 'failing' : 'passing'} test with ${reason}`, async (receiver, run) => {
            let output = ''
            const proc = run('./node_modules/.bin/playwright test -c playwright.config.js', {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                TEST_DIR: './ci-visibility/playwright-tests-disabled',
                TEST_SHOULD_FAIL: String(shouldFail),
                // Keep configuration errors visible when initialization is skipped.
                DD_TRACE_DEBUG: 'true',
                ...configuration,
              },
            })
            proc.stdout?.on('data', chunk => { output += chunk.toString() })
            proc.stderr?.on('data', chunk => { output += chunk.toString() })

            const [exitCode] = await once(proc, 'close')

            assert.strictEqual(exitCode, shouldFail ? 1 : 0, output)
            assert.match(output, /PLAYWRIGHT_TEST_EXECUTED/)
            assert.match(output, shouldFail ? /1 failed/ : /1 passed/)
            assert.doesNotMatch(output, /Playwright session start error/)
          })
        }
      }
    })

    async function runRequestErrorTagTest (receiver, run, envVars, tag) {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...envVars,
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            DD_TEST_SESSION_NAME: 'my-test-session',
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        }
      )
      const eventsPromise = receiver
        .gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          assertRequestErrorTag(events, tag)
        })
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.strictEqual(exitCode, 0)
    }

    // Isolate parallel runs and retries so Playwright cleanup cannot remove another run's artifacts.
    let emptySessionRunId = 0

    for (const mode of ['skip-tests', 'skip-suite', 'mixed', 'error']) {
      it(`reports zero-execution sessions: ${mode}`, async (receiver, run) => {
        receiver.setSettings({ itr_enabled: false, tests_skipping: false, code_coverage: false })
        const proc = run('./node_modules/.bin/playwright test -c playwright.config.js', {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-tests-empty-session',
            EMPTY_SESSION_MODE: mode,
            PLAYWRIGHT_OUTPUT_DIR: `./test-results-empty-session-${++emptySessionRunId}`,
          },
        })
        const reason = mode.startsWith('skip-') ? 'all_tests_skipped' : undefined
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          payloads => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            for (const type of ['test_session_end', 'test_module_end']) {
              const event = events.find(event => event.type === type)?.content
              assert.ok(event, `expected ${type}`)
              assert.strictEqual(event.meta[TEST_STATUS], mode === 'error' ? 'fail' : reason ? 'skip' : 'pass')
              assert.strictEqual(event.meta[TEST_SESSION_EMPTY_REASON], reason)
              assert.strictEqual(event.meta[TEST_SKIP_REASON], reason ? 'All tests were skipped' : undefined)
            }
          }
        )
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, mode === 'error' ? 1 : 0)
      })
    }

    emptyShardTest('reports successful zero-test shards as skipped', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js --shard=2/2',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-tests-empty-shard',
            PLAYWRIGHT_OUTPUT_DIR: `./test-results-empty-session-${++emptySessionRunId}`,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          assert.ok(!events.some(({ type }) => type === 'test'))
          assert.ok(!events.some(({ type }) => type === 'test_suite_end'))

          for (const eventType of ['test_session_end', 'test_module_end']) {
            const event = events.find(({ type }) => type === eventType)
            assert.ok(event, `expected ${eventType} event`)
            assert.strictEqual(event.content.meta[TEST_STATUS], 'skip')
            assert.strictEqual(event.content.meta[TEST_SKIP_REASON], EMPTY_SHARD_SKIP_REASON)
            assert.strictEqual(event.content.meta[TEST_SESSION_EMPTY_REASON], 'zero_test_shard')
          }
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.strictEqual(exitCode, 0)
    })

    emptyShardTest('reports a non-empty shard with skipped tests as all skipped', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js --shard=1/2',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-tests-empty-shard',
            PLAYWRIGHT_OUTPUT_DIR: `./test-results-empty-session-${++emptySessionRunId}`,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          assert.ok(events.some(({ type }) => type === 'test'))
          assert.ok(events.some(({ type }) => type === 'test_suite_end'))

          for (const eventType of ['test_session_end', 'test_module_end']) {
            const event = events.find(({ type }) => type === eventType)
            assert.ok(event, `expected ${eventType} event`)
            assert.strictEqual(event.content.meta[TEST_STATUS], 'skip')
            assert.strictEqual(event.content.meta[TEST_SKIP_REASON], 'All tests were skipped')
            assert.strictEqual(event.content.meta[TEST_SESSION_EMPTY_REASON], 'all_tests_skipped')
          }
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.strictEqual(exitCode, 0)
    })

    emptyShardTest('reports empty discovery separately from an empty shard', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js --shard=2/2 ' +
        '--grep=does-not-exist --pass-with-no-tests',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-tests-empty-shard',
            PLAYWRIGHT_OUTPUT_DIR: `./test-results-empty-session-${++emptySessionRunId}`,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          assert.ok(!events.some(({ type }) => type === 'test'))
          assert.ok(!events.some(({ type }) => type === 'test_suite_end'))

          for (const eventType of ['test_session_end', 'test_module_end']) {
            const event = events.find(({ type }) => type === eventType)
            assert.ok(event, `expected ${eventType} event`)
            assert.strictEqual(event.content.meta[TEST_STATUS], 'skip')
            assert.strictEqual(event.content.meta[TEST_SKIP_REASON], 'No tests were detected')
            assert.strictEqual(event.content.meta[TEST_SESSION_EMPTY_REASON], 'zero_tests')
          }
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.strictEqual(exitCode, 0)
    })

    emptyShardTest('does not classify failed zero-test shards as expected empty', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js --shard=2/2',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PLAYWRIGHT_THROWING_REPORTER: '1',
            TEST_DIR: './ci-visibility/playwright-tests-empty-shard',
            PLAYWRIGHT_OUTPUT_DIR: `./test-results-empty-session-${++emptySessionRunId}`,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)

          for (const eventType of ['test_session_end', 'test_module_end']) {
            const event = events.find(({ type }) => type === eventType)
            assert.ok(event, `expected ${eventType} event`)
            assert.strictEqual(event.content.meta[TEST_STATUS], 'fail')
            assert.strictEqual(event.content.meta[TEST_SKIP_REASON], undefined)
            assert.strictEqual(event.content.meta[TEST_SESSION_EMPTY_REASON], undefined)
          }
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.notStrictEqual(exitCode, 0)
    })

    contextOldVersions('failure videos', () => {
      it('warns that video uploads require Playwright 1.38.0 or later', async (receiver, run) => {
        let testOutput = ''
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
              PLAYWRIGHT_FAILURE_VIDEO_MODE: 'retain-on-failure',
              DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
              DD_TRACE_DEBUG: 'true',
              DD_TRACE_LOG_LEVEL: 'warn',
            },
          }
        )
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const [exitCode] = await once(proc, 'exit')

        assert.strictEqual(exitCode, 0)
        const warningCount = testOutput.split(VIDEO_UPLOAD_UNSUPPORTED_VERSION_WARNING).length - 1
        assert.strictEqual(warningCount, 1, testOutput)
        assert.ok(!testOutput.includes(VIDEO_CAPTURE_DISABLED_WARNING), testOutput)
      })
    })

    it('reports the session when a custom reporter throws', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            PLAYWRIGHT_THROWING_REPORTER: '1',
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          assert.strictEqual(events.filter(event => event.type === 'test_suite_end').length, 1)
          for (const eventType of ['test_session_end', 'test_module_end', 'test_suite_end']) {
            const event = events.find(event => event.type === eventType)
            assert.ok(event, `expected ${eventType} event`)
            assert.strictEqual(event.content.meta[TEST_STATUS], 'fail', `${eventType} should fail`)
            assert.strictEqual(event.content.error, 1)
            assert.match(event.content.meta[ERROR_MESSAGE], /custom Playwright reporter failed/)
          }
          const testEvent = events.find(event => event.type === 'test')
          assert.ok(testEvent, 'expected completed test event')
          assert.strictEqual(testEvent.content.meta[TEST_STATUS], 'pass')
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.notStrictEqual(exitCode, 0)
    })

    it('reports the session when a custom reporter throws undefined', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            PLAYWRIGHT_THROWING_REPORTER: '1',
            PLAYWRIGHT_REPORTER_THROWS_UNDEFINED: '1',
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          for (const eventType of ['test_session_end', 'test_module_end', 'test_suite_end']) {
            const event = events.find(event => event.type === eventType)
            assert.ok(event, `expected ${eventType} event`)
            assert.strictEqual(event.content.meta[TEST_STATUS], 'fail')
            assert.strictEqual(event.content.error, 1)
            assert.match(event.content.meta[ERROR_MESSAGE], /undefined/)
          }
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.notStrictEqual(exitCode, 0)
    })

    it('reports the session when a custom reporter throws null', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            PLAYWRIGHT_THROWING_REPORTER: '1',
            PLAYWRIGHT_REPORTER_THROWS_NULL: '1',
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const session = events.find(event => event.type === 'test_session_end')
          assert.ok(session, 'expected test_session_end event')
          assert.strictEqual(session.content.meta[TEST_STATUS], 'fail')
          assert.match(session.content.meta[ERROR_MESSAGE], /null/)
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.notStrictEqual(exitCode, 0)
    })

    it('does not replace a hostile reporter error with a property access error', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            PLAYWRIGHT_THROWING_REPORTER: '1',
            PLAYWRIGHT_REPORTER_THROWS_HOSTILE_OBJECT: '1',
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const session = events.find(event => event.type === 'test_session_end')
          assert.ok(session, 'expected test_session_end event')
          assert.strictEqual(session.content.meta[TEST_STATUS], 'fail')
          assert.doesNotMatch(session.content.meta[ERROR_MESSAGE], /reporter property access failed/)
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.notStrictEqual(exitCode, 0)
    })

    contextNewVersions('reporter onExit', () => {
      it('reports the session when a custom reporter throws during onExit', async (receiver, run) => {
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              PLAYWRIGHT_THROWING_REPORTER: '1',
              PLAYWRIGHT_REPORTER_THROWS_ON_EXIT: '1',
              TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
            },
          }
        )
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            for (const eventType of ['test_session_end', 'test_module_end', 'test_suite_end']) {
              const event = events.find(event => event.type === eventType)
              assert.ok(event, `expected ${eventType} event`)
              assert.strictEqual(event.content.meta[TEST_STATUS], 'fail')
              assert.match(event.content.meta[ERROR_MESSAGE], /custom Playwright reporter onExit failed/)
            }
          }
        )
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.notStrictEqual(exitCode, 0)
      })
    })

    it('does not replace reporter errors with a custom stack formatter', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            PLAYWRIGHT_THROWING_REPORTER: '1',
            PLAYWRIGHT_REPORTER_CUSTOM_STACK: '1',
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const session = events.find(event => event.type === 'test_session_end')
          assert.ok(session, 'expected test_session_end event')
          assert.strictEqual(session.content.meta[TEST_STATUS], 'fail')
          assert.match(session.content.meta[ERROR_MESSAGE], /custom Playwright reporter failed/)
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.notStrictEqual(exitCode, 0)
    })

    contextNewVersions('immutable reporters', () => {
      it('does not abort when a reporter instance is frozen', async (receiver, run) => {
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              PLAYWRIGHT_FROZEN_REPORTER: '1',
              TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
            },
          }
        )
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            assert.ok(events.find(event => event.type === 'test'))
            const testSession = events.find(event => event.type === 'test_session_end')
            assert.strictEqual(testSession.content.meta[TEST_STATUS], 'pass')
          }
        )
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 0)
      })
    })

    {
      const immutableConsoleErrorTest = satisfies(version, '>=1.60.0') || version === 'latest' ? it : global.it.skip
      const immutableConsoleErrorTitle = 'does not abort when console.error is immutable during reporter finalization'

      immutableConsoleErrorTest(immutableConsoleErrorTitle, async (receiver, run) => {
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              PLAYWRIGHT_THROWING_REPORTER: '1',
              PLAYWRIGHT_REPORTER_IMMUTABLE_CONSOLE_ERROR: '1',
              TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
            },
          }
        )
        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            assert.ok(events.find(event => event.type === 'test'))
            const testSession = events.find(event => event.type === 'test_session_end')
            assert.ok(testSession, 'expected test_session_end event')
            assert.strictEqual(testSession.content.meta[TEST_STATUS], 'pass')
          }
        )
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 0)
      })

      const programmaticRerunsContext = satisfies(version, '>=1.60.0') || version === 'latest' ? context : context.skip

      programmaticRerunsContext('programmatic reruns', () => {
        // Parallel scenarios share the sandbox. Isolate output dirs so Playwright cleanup
        // cannot delete another run's worker artifacts or .last-run.json.
        let programmaticRerunId = 0

        context('automatic test retries', () => {
          it('resets dynamic ATR statuses between runs', async (receiver, run) => {
            receiver.setSettings({ flaky_test_retries_enabled: true })
            const proc = run('node ./ci-visibility/playwright-rerun-console.js', {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                PLAYWRIGHT_OUTPUT_DIR: `./test-results-programmatic-rerun-${++programmaticRerunId}`,
                TEST_DIR: './ci-visibility/playwright-tests-disabled',
                TEST_SHOULD_FAIL: 'true',
                DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
                DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '2,2,2,2,2',
              },
            })
            const eventsPromise = receiver.gatherPayloadsUntilChildExit(
              proc, ({ url }) => url === '/api/v2/citestcycle',
              payloads => {
                const tests = payloads.flatMap(({ payload }) => payload.events)
                  .filter(event => event.type === 'test').map(event => event.content)
                assert.strictEqual(tests.length, 6)
                assert.ok(tests.every(test => test.meta[TEST_STATUS] === 'fail'))
                const finalTests = tests.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined)
                assert.strictEqual(finalTests.length, 2)
                assert.ok(finalTests.every(test => test.meta[TEST_FINAL_STATUS] === 'fail'))
              }, { hardTimeout: 70_000 })
            const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
            assert.strictEqual(exitCode, 0)
          })

          it('finalizes serial ATR separately on repeated runs', async (receiver, run) => {
            receiver.setSettings({ flaky_test_retries_enabled: true })
            const proc = run('node ./ci-visibility/playwright-rerun-console.js', {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                PLAYWRIGHT_OUTPUT_DIR: `./test-results-programmatic-rerun-${++programmaticRerunId}`,
                TEST_DIR: './ci-visibility/playwright-dynamic-atr-serial',
                DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
                DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '1,3,3,3,3',
                PLAYWRIGHT_SERIAL_SCENARIO: 'later-recovers',
              },
            })
            const eventsPromise = receiver.gatherPayloadsUntilChildExit(
              proc, ({ url }) => url === '/api/v2/citestcycle',
              payloads => {
                const tests = payloads.flatMap(({ payload }) => payload.events)
                  .filter(event => event.type === 'test').map(event => event.content)
                assert.strictEqual(tests.length, 8)
                for (const name of ['earlier short test', 'later slow test']) {
                  const executions = tests.filter(test => test.meta[TEST_NAME] === `different budgets ${name}`)
                  assert.strictEqual(executions.length, 4)
                  const finalExecutions = executions.filter(test => test.meta[TEST_FINAL_STATUS] !== undefined)
                  assert.strictEqual(finalExecutions.length, 2)
                  assert.ok(finalExecutions.every(test => test.meta[TEST_FINAL_STATUS] === 'pass'))
                }
              }, { hardTimeout: 70_000 })
            const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
            assert.strictEqual(exitCode, 0)
          })

          it('clears dynamic ATR after a settings request fails between runs', async (receiver, run) => {
            receiver.setSettings({ flaky_test_retries_enabled: true })
            receiver.setSettingsResponseStatusCodes([200, 404])
            const proc = run('node ./ci-visibility/playwright-rerun-console.js', {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                PLAYWRIGHT_OUTPUT_DIR: `./test-results-programmatic-rerun-${++programmaticRerunId}`,
                TEST_DIR: './ci-visibility/playwright-tests-disabled',
                TEST_SHOULD_FAIL: 'true',
                DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED: 'true',
                DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS: '2,2,2,2,2',
              },
            })
            const eventsPromise = receiver.gatherPayloadsUntilChildExit(
              proc, ({ url }) => url === '/api/v2/citestcycle',
              payloads => {
                const tests = payloads.flatMap(({ payload }) => payload.events)
                  .filter(event => event.type === 'test').map(event => event.content)
                assert.strictEqual(tests.length, 4, 'three attempts on the first run, one on the second')
                const secondRun = tests.filter(test => test.meta[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS] === 'true')
                assert.strictEqual(secondRun.length, 1)
                assert.strictEqual(secondRun[0].meta[TEST_FINAL_STATUS], 'fail')
              }, { hardTimeout: 70_000 })
            const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
            assert.strictEqual(exitCode, 0)
          })

          for (const retries of [0, 1]) {
            it(`preserves ${retries} configured retries after disabling the plugin`, async (receiver, run) => {
              receiver.setSettings({ flaky_test_retries_enabled: true })

              let output = ''
              const proc = run('node ./ci-visibility/playwright-rerun-console.js', {
                cwd,
                env: {
                  ...getCiVisAgentlessConfig(receiver.port),
                  PLAYWRIGHT_OUTPUT_DIR: `./test-results-programmatic-rerun-${++programmaticRerunId}`,
                  NODE_OPTIONS: '',
                  TEST_DIR: './ci-visibility/playwright-tests-disabled',
                  TEST_SHOULD_FAIL: 'true',
                  PLAYWRIGHT_RETRIES: String(retries),
                  DD_CIVISIBILITY_FLAKY_RETRY_COUNT: '2',
                  PLAYWRIGHT_DISABLE_PLUGIN_BETWEEN_RUNS: '1',
                },
              })
              proc.stdout?.on('data', chunk => { output += chunk.toString() })
              proc.stderr?.on('data', chunk => { output += chunk.toString() })

              const [exitCode] = await once(proc, 'close')
              const [firstRun, secondRun] = output.split('PLAYWRIGHT_PLUGIN_DISABLED\n')

              assert.ok(secondRun, output)
              const firstRunCount = firstRun.split('PLAYWRIGHT_TEST_EXECUTED\n').length - 1
              const secondRunCount = secondRun.split('PLAYWRIGHT_TEST_EXECUTED\n').length - 1
              assert.strictEqual(firstRunCount, (retries || 2) + 1, output)
              assert.strictEqual(secondRunCount, retries + 1, output)
              assert.strictEqual(exitCode, 0, output)
            })
          }
        })

        for (const [feature, settings, firstRunCount] of [
          ['reporter', {}, 1],
          ['test management', { test_management: { enabled: true } }, 0],
          ['early flake detection', {
            known_tests_enabled: true,
            early_flake_detection: {
              enabled: true,
              faulty_session_threshold: 100,
              slow_test_retries: { '5s': 2 },
            },
          }, 3],
        ]) {
          it(`disables ${feature} effects on the next run with the same config`, async (receiver, run) => {
            receiver.setSettings(settings)
            receiver.setKnownTests({ playwright: { 'disabled-test.js': [] } })
            receiver.setTestManagementTests({
              playwright: {
                suites: {
                  'disabled-test.js': {
                    tests: { 'executes the test body': { properties: { disabled: true } } },
                  },
                },
              },
            })

            let output = ''
            const proc = run('node ./ci-visibility/playwright-rerun-console.js', {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                PLAYWRIGHT_OUTPUT_DIR: `./test-results-programmatic-rerun-${++programmaticRerunId}`,
                NODE_OPTIONS: '',
                TEST_DIR: './ci-visibility/playwright-tests-disabled',
                TEST_SHOULD_FAIL: 'false',
                PLAYWRIGHT_DISABLE_PLUGIN_BETWEEN_RUNS: '1',
              },
            })
            proc.stdout?.on('data', chunk => { output += chunk.toString() })
            proc.stderr?.on('data', chunk => { output += chunk.toString() })

            const [exitCode] = await once(proc, 'close')
            const [firstRun, secondRun] = output.split('PLAYWRIGHT_PLUGIN_DISABLED\n')

            assert.ok(secondRun, output)
            assert.strictEqual(firstRun.split('PLAYWRIGHT_TEST_EXECUTED').length - 1, firstRunCount, output)
            assert.strictEqual(secondRun.split('PLAYWRIGHT_TEST_EXECUTED').length - 1, 1, output)
            assert.strictEqual(exitCode, 0, output)
          })
        }

        it('restores console.error after every run with the same config', async (receiver, run) => {
          let testOutput = ''
          const proc = run(
            'node ./ci-visibility/playwright-rerun-console.js',
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                PLAYWRIGHT_OUTPUT_DIR: `./test-results-programmatic-rerun-${++programmaticRerunId}`,
                NODE_OPTIONS: '',
                PW_BASE_URL: `http://localhost:${webAppPort}`,
                TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
              },
            }
          )
          proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
          proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })
          const [[exitCode]] = await Promise.all([once(proc, 'exit')])
          assert.strictEqual(exitCode, 0, testOutput)
        })
      })
    }

    it('does not treat matching user console output as a reporter failure', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            PLAYWRIGHT_LOGGING_REPORTER: '1',
            TEST_DIR: REQUEST_ERROR_TAG_TEST_DIR,
          },
        }
      )
      const eventsPromise = receiver.gatherPayloadsUntilChildExit(
        proc,
        ({ url }) => url.endsWith('/api/v2/citestcycle'),
        (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          for (const eventType of ['test_session_end', 'test_module_end', 'test_suite_end']) {
            const event = events.find(event => event.type === eventType)
            assert.ok(event, `expected ${eventType} event`)
            assert.strictEqual(event.content.meta[TEST_STATUS], 'pass')
            assert.strictEqual(event.content.error, 0)
          }
        }
      )
      const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
      assert.strictEqual(exitCode, 0)
    })

    contextNewVersions('failure screenshots', () => {
      it('bounds reporter error finalization while a screenshot upload is pending', async (receiver, run) => {
        receiver.setMediaResponsesPending()
        let testOutput = ''
        const startedAt = Date.now()
        const proc = run(
          'node ./ci-visibility/playwright-pending-upload-finalization.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              DD_TEST_FAILURE_SCREENSHOTS_ENABLED: 'true',
            },
          }
        )
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            for (const eventType of ['test_session_end', 'test_module_end', 'test_suite_end', 'test']) {
              const event = events.find(event => event.type === eventType)
              assert.ok(event, `expected ${eventType} event\n${testOutput}`)
              assert.strictEqual(event.content.meta[TEST_STATUS], 'fail')
            }
            for (const eventType of ['test_session_end', 'test_module_end']) {
              const event = events.find(event => event.type === eventType)
              assert.match(event.content.meta[ERROR_MESSAGE], /custom Playwright reporter failed/)
            }
            const test = events.find(event => event.type === 'test')
            assert.strictEqual(test.content.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], 'true')
          },
          { hardTimeout: 15_000 }
        ).catch((error) => {
          error.message += `\nPlaywright output:\n${testOutput}`
          throw error
        })

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.notStrictEqual(exitCode, 0)
        assert.match(testOutput, /custom Playwright reporter failed/)
        assert.ok(Date.now() - startedAt < 15_000, `Playwright finalization exceeded its deadline\n${testOutput}`)
      })
    })

    contextNewVersions('failure videos', () => {
      it('starts the final flush before a pending video upload finishes', async (receiver, run) => {
        let testOutput = ''
        const proc = run(
          'node ./ci-visibility/playwright-pending-upload-finalization.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
              PLAYWRIGHT_PENDING_VIDEO: 'true',
            },
          }
        )
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const eventsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            for (const eventType of ['test_session_end', 'test_module_end', 'test_suite_end', 'test']) {
              assert.ok(events.some(event => event.type === eventType), `expected ${eventType}\n${testOutput}`)
            }
          },
          { hardTimeout: 15_000 }
        )

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), eventsPromise])
        assert.strictEqual(exitCode, 0, testOutput)
        assert.match(testOutput, /PLAYWRIGHT_FINAL_FLUSH_STARTED_1/)
        assert.match(testOutput, /PLAYWRIGHT_FINAL_FLUSH_STARTED_2/)
        assert.ok(
          testOutput.indexOf('PLAYWRIGHT_FINAL_FLUSH_STARTED_1') <
            testOutput.indexOf('PLAYWRIGHT_VIDEO_UPLOAD_FINISHED') &&
            testOutput.indexOf('PLAYWRIGHT_VIDEO_UPLOAD_FINISHED') <
              testOutput.indexOf('PLAYWRIGHT_FINAL_FLUSH_STARTED_2'),
          testOutput
        )
      })
    })

    const reportMethods = ['agentless', 'evp proxy']

    reportMethods.forEach((reportMethod) => {
      context(`reporting via ${reportMethod}`, () => {
        context('error tags', () => {
          it(
            'tags session and children with _dd.ci.library_configuration_error.settings when settings fail 4xx',
            async (receiver, run) => {
              const envVars = reportMethod === 'agentless'
                ? getCiVisAgentlessConfig(receiver.port)
                : getCiVisEvpProxyConfig(receiver.port)
              receiver.setSettingsResponseCode(404)
              await runRequestErrorTagTest(
                receiver,
                run,
                envVars,
                DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS
              )
            })

          // No skippable_tests test: playwright does not request skippable suites (TIA unsupported).

          contextNewVersions('new version requests', () => {
            it(
              'tags session and children with _dd.ci.library_configuration_error.known_tests ' +
              'when request fails 4xx',
              async (receiver, run) => {
                const envVars = reportMethod === 'agentless'
                  ? getCiVisAgentlessConfig(receiver.port)
                  : getCiVisEvpProxyConfig(receiver.port)
                receiver.setSettings({ known_tests_enabled: true })
                receiver.setKnownTestsResponseCode(404)
                await runRequestErrorTagTest(
                  receiver,
                  run,
                  envVars,
                  DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS
                )
              })

            it(
              'tags session and children with _dd.ci.library_configuration_error.test_management_tests ' +
              'when request fail',
              async (receiver, run) => {
                const envVars = reportMethod === 'agentless'
                  ? getCiVisAgentlessConfig(receiver.port)
                  : getCiVisEvpProxyConfig(receiver.port)
                receiver.setSettings({ test_management: { enabled: true } })
                receiver.setTestManagementTestsResponseCode(404)
                await runRequestErrorTagTest(
                  receiver,
                  run,
                  envVars,
                  DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS
                )
              })
          })
        })

        it('can run and report tests', async (receiver, run) => {
          const envVars = reportMethod === 'agentless'
            ? getCiVisAgentlessConfig(receiver.port)
            : getCiVisEvpProxyConfig(receiver.port)
          const reportUrl = reportMethod === 'agentless'
            ? '/api/v2/citestcycle'
            : '/evp_proxy/v2/api/v2/citestcycle'

          const proc = run(
            './node_modules/.bin/playwright test -c playwright.config.js',
            {
              cwd,
              env: {
                ...envVars,
                PW_BASE_URL: `http://localhost:${webAppPort}`,
                DD_TAGS: 'test.customtag:customvalue,test.customtag2:customvalue2',
                DD_TEST_SESSION_NAME: 'my-test-session',
                DD_SERVICE: undefined,
              },
            }
          )
          const eventsPromise = receiver
            .gatherPayloadsUntilChildExit(proc, ({ url }) => url === reportUrl, payloads => {
              const metadataDicts = payloads.flatMap(({ payload }) => payload.metadata)

              metadataDicts.forEach(metadata => {
                assert.strictEqual(metadata.test_levels[TEST_SESSION_NAME], 'my-test-session')
              })

              const events = payloads.flatMap(({ payload }) => payload.events)

              const testSessionEvent = events.find(event => event.type === 'test_session_end')
              const testModuleEvent = events.find(event => event.type === 'test_module_end')
              const testSuiteEvents = events.filter(event => event.type === 'test_suite_end')
              const testEvents = events.filter(event => event.type === 'test')
              const stepEvents = events.filter(event => event.type === 'span')

              assert.ok(
                testSessionEvent.content.resource.includes('test_session.playwright test'),
                `Got: ${inspect(testSessionEvent.content.resource)}`
              )
              assert.strictEqual(testSessionEvent.content.meta[TEST_STATUS], 'fail')
              assert.ok(
                testModuleEvent.content.resource.includes('test_module.playwright test'),
                `Got: ${inspect(testModuleEvent.content.resource)}`
              )
              assert.strictEqual(testModuleEvent.content.meta[TEST_STATUS], 'fail')
              assert.strictEqual(testSessionEvent.content.meta[TEST_TYPE], 'browser')
              assert.strictEqual(testModuleEvent.content.meta[TEST_TYPE], 'browser')

              assert.strictEqual(typeof testSessionEvent.content.meta[ERROR_MESSAGE], 'string')
              assert.strictEqual(typeof testModuleEvent.content.meta[ERROR_MESSAGE], 'string')

              assert.deepStrictEqual(testSuiteEvents.map(suite => suite.content.resource).sort(), [
                'test_suite.landing-page-test.js',
                'test_suite.skipped-suite-test.js',
                'test_suite.todo-list-page-test.js',
              ])

              assert.deepStrictEqual(testSuiteEvents.map(suite => suite.content.meta[TEST_STATUS]).sort(), [
                'fail',
                'pass',
                'skip',
              ])

              testSuiteEvents.forEach(testSuiteEvent => {
                if (testSuiteEvent.content.meta[TEST_STATUS] === 'fail') {
                  assert.ok(testSuiteEvent.content.meta[ERROR_MESSAGE])
                }
                assert.match(testSuiteEvent.content.meta[TEST_SOURCE_FILE], /-test\.js$/)
                assert.strictEqual(testSuiteEvent.content.metrics[TEST_SOURCE_START], 1)
                assert.ok(testSuiteEvent.content.metrics[DD_HOST_CPU_COUNT])
              })

              assert.deepStrictEqual(testEvents.map(test => test.content.resource).sort(), [
                'landing-page-test.js.highest-level-describe' +
                '  leading and trailing spaces    should work with annotated tests',
                'landing-page-test.js.highest-level-describe' +
                '  leading and trailing spaces    should work with fixme',
                'landing-page-test.js.highest-level-describe' +
                '  leading and trailing spaces    should work with passing tests',
                'landing-page-test.js.highest-level-describe' +
                '  leading and trailing spaces    should work with skipped tests',
                'skipped-suite-test.js.should work with fixme root',
                'todo-list-page-test.js.playwright should work with failing tests',
                'todo-list-page-test.js.should work with fixme root',
              ])

              assertObjectContains(testEvents.map(test => test.content.meta[TEST_STATUS]), [
                'pass',
                'fail',
                'skip',
              ])

              testEvents.forEach(testEvent => {
                assert.ok(testEvent.content.metrics[TEST_SOURCE_START])
                assert.strictEqual(
                  testEvent.content.meta[TEST_SOURCE_FILE].startsWith('ci-visibility/playwright-tests/'),
                  true
                )
                assert.strictEqual(testEvent.content.meta[DD_TEST_IS_USER_PROVIDED_SERVICE], 'false')
                assert.ok(testEvent.content.meta[TEST_FRAMEWORK_VERSION])
                // Can read DD_TAGS
                assertObjectContains(testEvent.content.meta, {
                  'test.customtag': 'customvalue',
                  'test.customtag2': 'customvalue2',
                  // Adds the browser used
                  [TEST_BROWSER_NAME]: 'chromium',
                  [TEST_PARAMETERS]: JSON.stringify({ arguments: { browser: 'chromium' }, metadata: {} }),
                })
                assert.ok(testEvent.content.metrics[DD_HOST_CPU_COUNT])
                if (version === 'latest' || satisfies(version, '>=1.38.0')) {
                  if (testEvent.content.meta[TEST_STATUS] !== 'skip' &&
                    testEvent.content.meta[TEST_SUITE].includes('landing-page-test.js')) {
                    assertObjectContains(testEvent.content.meta, {
                      'custom_tag.beforeEach': 'hello beforeEach',
                      'custom_tag.afterEach': 'hello afterEach',
                    })
                  }
                  if (testEvent.content.meta[TEST_NAME].includes('should work with passing tests')) {
                    assertObjectContains(testEvent.content.meta, {
                      'custom_tag.it': 'hello it',
                    })
                  }
                }
              })

              stepEvents.forEach(stepEvent => {
                assert.strictEqual(stepEvent.content.name, 'playwright.step')
                assert.ok(
                  Object.hasOwn(stepEvent.content.meta, 'playwright.step'),
                  `Available keys: ${inspect(Object.keys(stepEvent.content.meta))}`
                )
              })

              const annotatedTest = testEvents.find(test =>
                test.content.resource.endsWith('should work with annotated tests')
              )
              assertObjectContains(annotatedTest.content, {
                meta: {
                  'test.memory.usage': 'low',
                },
                metrics: {
                  'test.memory.allocations': 16,
                },
              })
              assert.ok(!('test.invalid' in annotatedTest.content.meta))
            }, { hardTimeout: 60000 })

          await eventsPromise
        })
      })
    })

    contextNewVersions('failure screenshots', () => {
      const screenshotModes = ['on', 'only-on-failure']
      if (version === latest || satisfies(version, '>=1.49.0')) {
        screenshotModes.push('on-first-failure')
      }
      let screenshotRunId = 0

      function runWithFailureScreenshots (
        receiver,
        run,
        screenshotMode = 'only-on-failure',
        isScreenshotUploadEnabled,
        testOptimizationConfig = getCiVisAgentlessConfig(receiver.port),
        additionalEnvironment = {}
      ) {
        let testOutput = ''
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...testOptimizationConfig,
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-screenshot',
              PLAYWRIGHT_FAILURE_SCREENSHOT_MODE: screenshotMode,
              PLAYWRIGHT_OUTPUT_DIR: `./test-results-failure-screenshots-${++screenshotRunId}`,
              DD_TEST_FAILURE_SCREENSHOTS_ENABLED: isScreenshotUploadEnabled?.toString(),
              DD_TRACE_DEBUG: 'true',
              DD_TRACE_LOG_LEVEL: 'warn',
              ...additionalEnvironment,
            },
          }
        )
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })
        return { proc, getTestOutput: () => testOutput }
      }

      for (const screenshotMode of screenshotModes) {
        it(`uploads failure screenshots by default with screenshot: '${screenshotMode}'`, async (receiver, run) => {
          const { proc, getTestOutput } = runWithFailureScreenshots(
            receiver, run, screenshotMode, undefined, getCiVisAgentlessConfig(receiver.port), {
              // Also verify that disabling videos does not suppress default screenshot uploads.
              PLAYWRIGHT_FAILURE_VIDEO_MODE: screenshotMode === 'on' ? 'retain-on-failure' : 'off',
              DD_TEST_FAILURE_VIDEOS_ENABLED: 'false',
            }
          )
          const payloadsPromise = receiver
            .gatherPayloadsUntilChildExit(
              proc,
              ({ url }) => url.startsWith('/api/v2/ci/test-runs/') || url.endsWith('/api/v2/citestcycle'),
              (payloads) => {
                const testOutput = getTestOutput()
                const mediaPayloads = payloads.filter(({ url }) => url.startsWith('/api/v2/ci/test-runs/'))
                const failedTest = payloads
                  .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
                  .flatMap(({ payload }) => payload.events)
                  .filter(event => event.type === 'test')
                  .find(event => event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')

                assert.ok(failedTest, `failed test event should be reported\n${testOutput}`)
                assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOADED], 'true')
                assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
                assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOADED], undefined)
                assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOAD_ERROR], undefined)
                assert.strictEqual(
                  mediaPayloads.length,
                  1,
                  `only the automatic screenshot should upload\n${testOutput}`
                )

                const [screenshotPayload] = mediaPayloads
                const expectedTraceId = failedTest.content.trace_id.toString()
                assert.strictEqual(screenshotPayload.media.traceId, expectedTraceId)
                assert.strictEqual(screenshotPayload.media.contentType, 'image/png')
                assert.strictEqual(screenshotPayload.headers['dd-api-key'], '1')
                assert.strictEqual(
                  screenshotPayload.url.split('?')[0],
                  `/api/v2/ci/test-runs/${expectedTraceId}/media`
                )

                const [idempotencyTraceId, encodedFilename] = screenshotPayload.media.idempotencyKey.split(':')
                assert.strictEqual(idempotencyTraceId, expectedTraceId)
                assert.match(Buffer.from(encodedFilename, 'hex').toString('utf8'), /^test-failed-\d+\.png$/)

                const capturedAt = Number(screenshotPayload.media.capturedAt)
                assert.ok(Number.isInteger(capturedAt) && capturedAt > 0)
                assert.deepStrictEqual(
                  [...screenshotPayload.media.content.subarray(0, 8)],
                  [137, 80, 78, 71, 13, 10, 26, 10]
                )
              },
              { hardTimeout: 60000 }
            )
            .catch((error) => {
              error.message += `\nPlaywright output:\n${getTestOutput()}`
              throw error
            })

          const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
          assert.strictEqual(exitCode, 1)
          assert.ok(!getTestOutput().includes(SCREENSHOT_CAPTURE_DISABLED_WARNING))
        })
      }

      it('uploads a failed Playwright test video by default to the test-run media endpoint', async (receiver, run) => {
        let testOutput = ''
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-screenshot',
              PLAYWRIGHT_FAILURE_SCREENSHOT_MODE: 'only-on-failure',
              DD_TEST_FAILURE_SCREENSHOTS_ENABLED: 'false',
              PLAYWRIGHT_FAILURE_VIDEO_MODE: 'retain-on-failure',
              PLAYWRIGHT_OUTPUT_DIR: `./test-results-failure-videos-${++screenshotRunId}`,
              PLAYWRIGHT_AUTO_NAMED_MANUAL_VIDEO: 'true',
              DD_TEST_FAILURE_VIDEOS_ENABLED: undefined,
            },
          }
        )
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.startsWith('/api/v2/ci/test-runs/') || url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const failedTest = payloads
              .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test')
              .find(event => event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')
            assert.ok(failedTest, `failed test event should be reported\n${testOutput}`)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOADED], 'true')
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOAD_ERROR], undefined)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_SCOPE], undefined)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOADED], undefined)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
            assert.strictEqual(payloads.filter(({ media }) => media?.contentType === 'image/png').length, 0)

            const videoPayloads = payloads.filter(({ media }) => media?.contentType === 'video/webm')
            assert.strictEqual(videoPayloads.length, 1, `one test video should upload\n${testOutput}`)
            const [videoPayload] = videoPayloads
            const expectedTraceId = failedTest.content.trace_id.toString()
            assert.strictEqual(videoPayload.media.traceId, expectedTraceId)
            assert.strictEqual(
              videoPayload.url.split('?')[0],
              `/api/v2/ci/test-runs/${expectedTraceId}/media`
            )
            assert.deepStrictEqual([...videoPayload.media.content.subarray(0, 4)], [26, 69, 223, 163])
          },
          { hardTimeout: 60000 }
        ).catch((error) => {
          error.message += `\nPlaywright output:\n${testOutput}`
          throw error
        })

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
        assert.strictEqual(exitCode, 1)
      })

      it('does not upload captured failure media when explicitly disabled', async (receiver, run) => {
        const { proc, getTestOutput } = runWithFailureScreenshots(
          receiver,
          run,
          'only-on-failure',
          false,
          getCiVisAgentlessConfig(receiver.port),
          {
            PLAYWRIGHT_FAILURE_VIDEO_MODE: 'retain-on-failure',
            DD_TEST_FAILURE_VIDEOS_ENABLED: 'false',
            PLAYWRIGHT_LOG_MEDIA_CONFIG: 'true',
          }
        )
        const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.startsWith('/api/v2/ci/test-runs/') || url.endsWith('/api/v2/citestcycle'),
          payloads => {
            const failedTest = payloads
              .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
              .flatMap(({ payload }) => payload.events)
              .find(event => event.type === 'test' && event.content.meta[TEST_STATUS] === 'fail')
            assert.ok(failedTest, `failed test event should be reported\n${getTestOutput()}`)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOADED], undefined)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOADED], undefined)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOAD_ERROR], undefined)
            assert.strictEqual(payloads.filter(({ media }) => media).length, 0)
          },
          { hardTimeout: 60000 }
        )

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
        assert.strictEqual(exitCode, 1)
        const expectedConfig = { screenshot: 'only-on-failure', video: 'retain-on-failure' }
        assert.ok(getTestOutput().includes(`FAILURE_MEDIA_CONFIG=${JSON.stringify(expectedConfig)}`), getTestOutput())
        assert.ok(!getTestOutput().includes(SCREENSHOT_CAPTURE_DISABLED_WARNING), getTestOutput())
      })

      it('tags a failed Playwright test when its video upload fails', async (receiver, run) => {
        receiver.setMediaResponseStatusCode(500)
        let testOutput = ''
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-screenshot',
              PLAYWRIGHT_FAILURE_VIDEO_MODE: 'retain-on-failure',
              PLAYWRIGHT_OUTPUT_DIR: `./test-results-failure-videos-${++screenshotRunId}`,
              PLAYWRIGHT_AUTO_NAMED_MANUAL_VIDEO: 'true',
              DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
            },
          }
        )
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const failedTest = payloads
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test')
              .find(event => event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')

            assert.ok(failedTest, `failed test event should be reported\n${testOutput}`)
            assert.strictEqual(failedTest.content.meta[TEST_STATUS], 'fail')
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOAD_ERROR], 'true')
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_UPLOADED], undefined)
            assert.strictEqual(failedTest.content.meta[TEST_FAILURE_VIDEO_SCOPE], undefined)
          },
          { hardTimeout: 60000 }
        ).catch((error) => {
          error.message += `\nPlaywright output:\n${testOutput}`
          throw error
        })

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
        assert.strictEqual(exitCode, 1)
      })

      it('warns when Playwright only records video for the first retry', async (receiver, run) => {
        let testOutput = ''
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-screenshot',
              PLAYWRIGHT_FAILURE_VIDEO_MODE: 'on-first-retry',
              DD_TEST_FAILURE_SCREENSHOTS_ENABLED: 'false',
              DD_TEST_FAILURE_VIDEOS_ENABLED: undefined,
              DD_TRACE_DEBUG: 'true',
              DD_TRACE_LOG_LEVEL: 'warn',
            },
          }
        )
        proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
        proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

        const [exitCode] = await once(proc, 'exit')

        assert.strictEqual(exitCode, 1)
        const warningCount = testOutput.split(VIDEO_CAPTURE_DISABLED_WARNING).length - 1
        assert.strictEqual(warningCount, 1, testOutput)
        assert.ok(!testOutput.includes(SCREENSHOT_CAPTURE_DISABLED_WARNING), testOutput)
      })

      it('does not upload a user attachment named like a recorder video when video capture is off',
        async (receiver, run) => {
          let testOutput = ''
          const proc = run(
            './node_modules/.bin/playwright test -c playwright.config.js',
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                PW_BASE_URL: `http://localhost:${webAppPort}`,
                TEST_DIR: './ci-visibility/playwright-tests-screenshot',
                PLAYWRIGHT_OUTPUT_DIR: `./test-results-manual-video-${++screenshotRunId}`,
                PLAYWRIGHT_AUTO_NAMED_MANUAL_VIDEO: 'true',
                DD_TEST_FAILURE_VIDEOS_ENABLED: undefined,
                DD_TRACE_DEBUG: 'true',
                DD_TRACE_LOG_LEVEL: 'warn',
              },
            }
          )
          proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
          proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })

          const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
            proc,
            ({ url }) => url.startsWith('/api/v2/ci/test-runs/') || url.endsWith('/api/v2/citestcycle'),
            payloads => {
              const failedTest = payloads
                .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
                .flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test')
                .find(event => event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')
              assert.ok(failedTest, `failed test event should be reported\n${testOutput}`)
              const videos = payloads.filter(({ media }) => media?.contentType === 'video/webm')
              assert.strictEqual(videos.length, 0, `user-provided video should not upload\n${testOutput}`)
            },
            { hardTimeout: 60000 }
          )

          const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
          assert.strictEqual(exitCode, 1)
          assert.strictEqual(testOutput.split(SCREENSHOT_CAPTURE_DISABLED_WARNING).length - 1, 1, testOutput)
        })

      it('uploads failure media when a child-only batch precedes its test span', async (receiver, run) => {
        const { proc, getTestOutput } = runWithFailureScreenshots(
          receiver,
          run,
          'only-on-failure',
          true,
          getCiVisAgentlessConfig(receiver.port),
          {
            DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: '1',
            PLAYWRIGHT_SPLIT_TEST_TRACES: 'true',
            PLAYWRIGHT_FAILURE_VIDEO_MODE: 'retain-on-failure',
            DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
          }
        )
        const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.startsWith('/api/v2/ci/test-runs/') || url.endsWith('/api/v2/citestcycle'),
          payloads => {
            const events = payloads.filter(({ payload }) => payload?.events).flatMap(({ payload }) => payload.events)
            const failedTest = events.find(event => event.type === 'test' &&
              event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')
            assert.ok(failedTest, getTestOutput())
            const { meta, trace_id: traceId } = failedTest.content
            assert.strictEqual(meta[TEST_STATUS], 'fail', getTestOutput())
            assert.strictEqual(meta[TEST_FAILURE_SCREENSHOT_UPLOADED], 'true', getTestOutput())
            assert.strictEqual(meta[TEST_FAILURE_VIDEO_UPLOADED], 'true', getTestOutput())
            assert.strictEqual(meta['_dd.playwright.media_attempt_id'], undefined)
            assert.strictEqual(meta['worker_payload.159']?.length, 4800)

            const children = events.filter(event => event.content.name?.startsWith('worker-batch-child-'))
            assert.deepStrictEqual(children.map(event => event.content.name).sort(), [
              'worker-batch-child-first',
              'worker-batch-child-second',
            ])
            for (const { content } of children) {
              assert.strictEqual(content.trace_id.toString(), traceId.toString())
              assert.strictEqual(content.meta['worker_payload.159']?.length, 4800)
            }
            const uploads = payloads.filter(({ media }) => media).map(({ media }) => media)
            assert.deepStrictEqual(uploads.map(({ contentType }) => contentType).sort(), ['image/png', 'video/webm'])
            for (const upload of uploads) {
              assert.strictEqual(upload.traceId, traceId.toString())
            }
          }
        )
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
        assert.strictEqual(exitCode, 1)
      })

      // This race relies on Playwright 1.60 keeping the matching worker trace pending after testEnd.
      deferredFailureScreenshotTest(
        'uploads a failure screenshot deferred by test code',
        async (receiver, run) => {
          const { proc, getTestOutput } = runWithFailureScreenshots(
            receiver,
            run,
            'only-on-failure',
            true,
            getCiVisAgentlessConfig(receiver.port),
            { PLAYWRIGHT_DEFER_FAILURE_SCREENSHOT_ATTACHMENT: 'true' }
          )
          const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
            proc,
            ({ url }) => url.startsWith('/api/v2/ci/test-runs/') || url.endsWith('/api/v2/citestcycle'),
            (payloads) => {
              const mediaPayloads = payloads.filter(({ url }) => url.startsWith('/api/v2/ci/test-runs/'))
              const failedTest = payloads
                .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
                .flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test')
                .find(event => event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')

              assert.ok(failedTest, `failed test event should be reported\n${getTestOutput()}`)
              assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOADED], 'true')
              assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
              assert.strictEqual(mediaPayloads.length, 1, `automatic screenshot should upload\n${getTestOutput()}`)
            },
            { hardTimeout: 60000 }
          )

          const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
          assert.strictEqual(exitCode, 1)
        }
      )

      it('enables both captures when explicitly true', async (receiver, run) => {
        const { proc, getTestOutput } = runWithFailureScreenshots(
          receiver,
          run,
          'off',
          true,
          getCiVisAgentlessConfig(receiver.port),
          { DD_TEST_FAILURE_VIDEOS_ENABLED: 'true', PLAYWRIGHT_LOG_MEDIA_CONFIG: 'true' }
        )
        const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.includes('/media') || url.endsWith('/api/v2/citestcycle'),
          payloads => {
            const failedTests = payloads
              .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test' && event.content.meta[TEST_STATUS] === 'fail')
            assert.strictEqual(failedTests.length, 1, getTestOutput())
            const { meta } = failedTests[0].content
            assert.strictEqual(meta[TEST_FAILURE_SCREENSHOT_UPLOADED], 'true')
            assert.strictEqual(meta[TEST_FAILURE_VIDEO_UPLOADED], 'true')
            assert.strictEqual(meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
            assert.strictEqual(meta[TEST_FAILURE_VIDEO_UPLOAD_ERROR], undefined)
            assert.strictEqual(payloads.filter(({ media }) => media?.contentType === 'image/png').length, 1)
            assert.strictEqual(payloads.filter(({ media }) => media?.contentType === 'video/webm').length, 1)
          },
          { hardTimeout: 60000 }
        )

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
        assert.strictEqual(exitCode, 1)
        const expectedConfig = { screenshot: 'only-on-failure', video: 'retain-on-failure' }
        assert.ok(getTestOutput().includes(`FAILURE_MEDIA_CONFIG=${JSON.stringify(expectedConfig)}`), getTestOutput())
      })

      // The flag matrix is covered above without child processes; verify the real config hook in two runs.
      for (const pluginEnabled of [true, false]) {
        const name = `resolves capture configuration (plugin=${pluginEnabled})`
        it(name, async (receiver, run) => {
          let output = ''
          const payloads = []
          receiver.on('message', payload => { payloads.push(payload) })
          const proc = run('./node_modules/.bin/playwright test -c playwright-failure-media.config.js --list', {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-tests-screenshot',
              DD_TEST_FAILURE_SCREENSHOTS_ENABLED: 'true',
              DD_TEST_FAILURE_VIDEOS_ENABLED: 'true',
              DD_TRACE_PLAYWRIGHT_ENABLED: pluginEnabled.toString(),
            },
          })
          proc.stdout?.on('data', chunk => { output += chunk.toString() })
          proc.stderr?.on('data', chunk => { output += chunk.toString() })
          const [exitCode] = await once(proc, 'close')
          assert.strictEqual(exitCode, 0, output)
          const configLine = output.split('\n').find(line => line.startsWith('FAILURE_MEDIA_CONFIG='))
          assert.ok(configLine, output)
          const projects = JSON.parse(configLine.slice('FAILURE_MEDIA_CONFIG='.length))
          const capturesScreenshot = pluginEnabled
          const capturesVideo = pluginEnabled
          assert.deepStrictEqual(projects, [
            {
              name: 'unset',
              ...(capturesScreenshot && { screenshot: 'only-on-failure' }),
              ...(capturesVideo && { video: 'retain-on-failure' }),
            },
            {
              name: 'off',
              screenshot: capturesScreenshot ? 'only-on-failure' : 'off',
              video: capturesVideo ? 'retain-on-failure' : 'off',
            },
            {
              name: 'options',
              screenshot: { mode: capturesScreenshot ? 'only-on-failure' : 'off', fullPage: true },
              video: {
                mode: capturesVideo ? 'retain-on-failure' : 'on-first-retry', size: { width: 320, height: 240 },
              },
            },
            { name: 'on', screenshot: 'on', video: 'on' },
            {
              name: 'enabled-options',
              screenshot: { mode: 'on', fullPage: true },
              video: { mode: 'on', size: { width: 320, height: 240 } },
            },
          ])
          assert.strictEqual(payloads.filter(({ media }) => media).length, 0)
          if (!pluginEnabled) {
            assert.strictEqual(payloads.filter(({ url }) => url.endsWith('/api/v2/citestcycle')).length, 0)
          }
        })
      }

      it('warns when the active transport cannot upload screenshots', async (receiver, run) => {
        receiver.setInfoResponse({ endpoints: [] })
        const { proc, getTestOutput } = runWithFailureScreenshots(
          receiver,
          run,
          'only-on-failure',
          true,
          getCiVisEvpProxyConfig(receiver.port)
        )

        const [exitCode] = await once(proc, 'exit')
        assert.strictEqual(exitCode, 1)
        const warningCount = getTestOutput().split(SCREENSHOT_UPLOAD_UNSUPPORTED_WARNING).length - 1
        assert.strictEqual(warningCount, 1, getTestOutput())
        assert.ok(!getTestOutput().includes(SCREENSHOT_CAPTURE_DISABLED_WARNING))
      })

      it('does not warn when the active transport can upload screenshots', async (receiver, run) => {
        receiver.setInfoResponse({ endpoints: ['/evp_proxy/v4'] })
        const { proc, getTestOutput } = runWithFailureScreenshots(
          receiver,
          run,
          'only-on-failure',
          true,
          getCiVisEvpProxyConfig(receiver.port)
        )

        const [exitCode] = await once(proc, 'exit')
        assert.strictEqual(exitCode, 1)
        assert.ok(!getTestOutput().includes(SCREENSHOT_UPLOAD_UNSUPPORTED_WARNING), getTestOutput())
        assert.ok(!getTestOutput().includes(SCREENSHOT_CAPTURE_DISABLED_WARNING), getTestOutput())
      })

      it('excludes screenshot upload time from the failed test duration', async (receiver, run) => {
        receiver.setMediaResponseDelay(500)
        const { proc, getTestOutput } = runWithFailureScreenshots(receiver, run)
        const payloadsPromise = receiver.gatherPayloadsUntilChildExit(
          proc,
          ({ url }) => url.startsWith('/api/v2/ci/test-runs/') || url.endsWith('/api/v2/citestcycle'),
          (payloads) => {
            const mediaPayloads = payloads.filter(({ url }) => url.startsWith('/api/v2/ci/test-runs/'))
            const failedTest = payloads
              .filter(({ url }) => url.endsWith('/api/v2/citestcycle'))
              .flatMap(({ payload }) => payload.events)
              .filter(event => event.type === 'test')
              .find(event => event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')

            assert.ok(failedTest, `failed test event should be reported\n${getTestOutput()}`)
            assert.strictEqual(mediaPayloads.length, 1)
            const [screenshotPayload] = mediaPayloads
            const testEndTimeMs = (Number(failedTest.content.start) + Number(failedTest.content.duration)) / 1e6
            assert.ok(
              testEndTimeMs <= screenshotPayload.media.receivedAtMs + 100,
              `test span should finish before the screenshot upload starts\n${getTestOutput()}`
            )
          },
          { hardTimeout: 60000 }
        )

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
        assert.strictEqual(exitCode, 1)
      })

      it('reports upload errors without changing the Playwright result', async (receiver, run) => {
        receiver.setMediaResponseStatusCode(500)
        const { proc, getTestOutput } = runWithFailureScreenshots(receiver, run)
        const payloadsPromise = receiver
          .gatherPayloadsUntilChildExit(
            proc,
            ({ url }) => url.endsWith('/api/v2/citestcycle'),
            (payloads) => {
              const failedTest = payloads
                .flatMap(({ payload }) => payload.events)
                .filter(event => event.type === 'test')
                .find(event => event.content.meta[TEST_NAME] === 'uploads only the automatic failure screenshot')

              assert.ok(failedTest, `failed test event should be reported\n${getTestOutput()}`)
              assert.strictEqual(failedTest.content.meta[TEST_STATUS], 'fail')
              assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], 'true')
              assert.strictEqual(failedTest.content.meta[TEST_FAILURE_SCREENSHOT_UPLOADED], undefined)
            },
            { hardTimeout: 60000 }
          )
          .catch((error) => {
            error.message += `\nPlaywright output:\n${getTestOutput()}`
            throw error
          })

        const [[exitCode]] = await Promise.all([once(proc, 'exit'), payloadsPromise])
        assert.strictEqual(exitCode, 1)
      })
    })

    it('works when tests are compiled to a different location', async (receiver, run) => {
      let testOutput = ''
      const proc = run(
        'node ./node_modules/typescript/bin/tsc' +
          '&& ./node_modules/.bin/playwright test -c ci-visibility/playwright-tests-ts-out',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            PW_RUNNER_DEBUG: '1',
          },
        }
      )
      const receiverPromise = receiver
        .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const testEvents = events.filter(event => event.type === 'test')
          const expectedResources = [
            'playwright-tests-ts/one-test.js.playwright should work with passing tests',
            'playwright-tests-ts/one-test.js.playwright should work with skipped tests',
          ]
          const actualResources = testEvents.map(test => test.content.resource).sort()
          for (const expectedResource of expectedResources) {
            assert.ok(
              actualResources.includes(expectedResource),
                `expected ${expectedResource}, got events: ${JSON.stringify(events.map(event => ({
                  type: event.type,
                  resource: event.content.resource,
                  sourceFile: event.content.meta?.[TEST_SOURCE_FILE],
                  sourceStart: event.content.metrics?.[TEST_SOURCE_START],
                  status: event.content.meta?.[TEST_STATUS],
                  error: event.content.meta?.[ERROR_MESSAGE],
                })), null, 2)}\nPlaywright output:\n${testOutput}`
            )
          }
          assert.deepStrictEqual(
            testEvents
              .map(test => ({
                resource: test.content.resource,
                sourceFile: test.content.meta[TEST_SOURCE_FILE],
                sourceStart: test.content.metrics[TEST_SOURCE_START],
              }))
              .sort((left, right) => left.resource.localeCompare(right.resource)),
            [
              {
                resource: 'playwright-tests-ts/one-test.js.playwright should work with passing tests',
                sourceFile: 'ci-visibility/playwright-tests-ts/one-test.ts',
                sourceStart: 9,
              },
              {
                resource: 'playwright-tests-ts/one-test.js.playwright should work with skipped tests',
                sourceFile: 'ci-visibility/playwright-tests-ts/one-test.ts',
                sourceStart: 14,
              },
            ]
          )
          assert.match(testOutput, /1 passed/)
          assert.match(testOutput, /1 skipped/)
          assert.doesNotMatch(testOutput, /TypeError/)
        }, { hardTimeout: 70_000 })
      proc.stdout?.on('data', chunk => { testOutput += chunk.toString() })
      proc.stderr?.on('data', chunk => { testOutput += chunk.toString() })
      await Promise.all([receiverPromise, once(proc, 'exit')])
    }, { retries: 1 })

    for (const hookFailure of ['times out', 'throws']) {
      it(`works when before all ${hookFailure} and step durations are negative`, async (receiver, run) => {
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-error',
              TEST_TIMEOUT: '3000',
              PLAYWRIGHT_BEFORE_ALL_ERROR: hookFailure === 'throws' ? 'throw' : '',
            },
          }
        )
        const receiverPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            assert.strictEqual(events.filter(event => event.type === 'test').length, 1)
            const testSuiteEvents = events.filter(event => event.type === 'test_suite_end')
            assert.strictEqual(testSuiteEvents.length, 1)
            const testSuiteEvent = testSuiteEvents[0].content
            const testSessionEvent = events.find(event => event.type === 'test_session_end').content
            assertObjectContains(testSuiteEvent.meta, {
              [TEST_STATUS]: 'fail',
            })
            assertObjectContains(testSessionEvent.meta, {
              [TEST_STATUS]: 'fail',
            })
            assert.ok(testSuiteEvent.meta[ERROR_MESSAGE])
            assert.match(testSessionEvent.meta[ERROR_MESSAGE], /Test suites failed: 1/)
          }, { hardTimeout: 70_000 })
        await Promise.all([receiverPromise, once(proc, 'exit')])
      })
    }

    it('reports multiple test suite errors', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            TEST_DIR: './ci-visibility/playwright-tests-multiple-suite-errors',
          },
        }
      )
      const receiverPromise = receiver
        .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const testSuiteEvent = events.find(event => event.type === 'test_suite_end').content

          assert.match(
            testSuiteEvent.meta[ERROR_MESSAGE],
            /2 errors in this test suite:\n(?:Error: )?first failure\n------\n'second failure'/
          )
        }, { hardTimeout: 70_000 })

      await Promise.all([receiverPromise, once(proc, 'exit')])
    })

    it('does not crash when maxFailures=1 and there is an error', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            MAX_FAILURES: '1',
            TEST_DIR: './ci-visibility/playwright-tests-max-failures',
          },
        }
      )
      const receiverPromise = receiver
        .gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('citestcycle'), payloads => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const testEvents = events.filter(event => event.type === 'test')
          assertObjectContains(testEvents.map(test => test.content.resource), [
            'failing-test-and-another-test.js.should work with failing tests',
            'failing-test-and-another-test.js.does not crash afterwards',
          ])
        }, { hardTimeout: 70_000 })
      await Promise.all([receiverPromise, once(proc, 'exit')])
    })

    it(
      'correctly calculates test code owners when working directory is not repository root',
      async (receiver, run) => {
        const proc = run(
          '../../node_modules/.bin/playwright test',
          {
            cwd: `${cwd}/ci-visibility/subproject`,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              PW_RUNNER_DEBUG: '1',
              TEST_DIR: '.',
            },
          }
        )
        const eventsPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const test = events.find(event => event.type === 'test').content
            const testSuite = events.find(event => event.type === 'test_suite_end').content
            // The test is in a subproject
            assert.notStrictEqual(test.meta[TEST_SOURCE_FILE], test.meta[TEST_SUITE])
            assert.strictEqual(test.meta[TEST_CODE_OWNERS], JSON.stringify(['@datadog-dd-trace-js']))
            assert.strictEqual(testSuite.meta[TEST_CODE_OWNERS], JSON.stringify(['@datadog-dd-trace-js']))
          }, { hardTimeout: 70_000 })
        await Promise.all([eventsPromise, once(proc, 'exit')])
      }
    )

    it('sets _dd.test.is_user_provided_service to true if DD_SERVICE is used', async (receiver, run) => {
      const proc = run(
        './node_modules/.bin/playwright test -c playwright.config.js',
        {
          cwd,
          env: {
            ...getCiVisAgentlessConfig(receiver.port),
            PW_BASE_URL: `http://localhost:${webAppPort}`,
            DD_SERVICE: 'my-service',
          },
        }
      )
      const receiverPromise = receiver
        .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', (payloads) => {
          const events = payloads.flatMap(({ payload }) => payload.events)
          const tests = events.filter(event => event.type === 'test').map(event => event.content)
          tests.forEach(test => {
            assert.strictEqual(test.meta[DD_TEST_IS_USER_PROVIDED_SERVICE], 'true')
          })
        }, { hardTimeout: 70_000 })
      await Promise.all([receiverPromise, once(proc, 'exit')])
    })

    context('libraries capabilities', () => {
      it('adds capabilities to tests', async (receiver, run) => {
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-test-capabilities',
              DD_TEST_SESSION_NAME: 'my-test-session-name',
            },
          }
        )
        const eventsPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url.endsWith('/api/v2/citestcycle'), payloads => {
            const metadataDicts = payloads.flatMap(({ payload }) => payload.metadata)

            assert.ok(metadataDicts.length > 0, `Expected ${metadataDicts.length} > 0`)
            metadataDicts.forEach(metadata => {
              assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS], undefined)
              assert.strictEqual(metadata.test[DD_CAPABILITIES_AUTO_TEST_RETRIES], '1')
              if (satisfies(version, '>=1.38.0') || version === 'latest') {
                assert.strictEqual(metadata.test[DD_CAPABILITIES_EARLY_FLAKE_DETECTION], '1')
                assert.strictEqual(metadata.test[DD_CAPABILITIES_IMPACTED_TESTS], '1')
                assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE], '1')
                assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE], '1')
                assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX], '5')
                assert.strictEqual(metadata.test[DD_CAPABILITIES_FAILED_TEST_REPLAY], '1')
              } else {
                assert.strictEqual(metadata.test[DD_CAPABILITIES_EARLY_FLAKE_DETECTION], undefined)
                assert.strictEqual(metadata.test[DD_CAPABILITIES_IMPACTED_TESTS], undefined)
                assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE], undefined)
                assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE], undefined)
                assert.strictEqual(metadata.test[DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX], undefined)
                assert.strictEqual(metadata.test[DD_CAPABILITIES_FAILED_TEST_REPLAY], undefined)
              }
              // capabilities logic does not overwrite test session name
              assert.strictEqual(metadata.test_levels[TEST_SESSION_NAME], 'my-test-session-name')
              assert.strictEqual(metadata.test_levels[TEST_COMMAND], 'playwright test -c playwright.config.js')
            })
          }, { hardTimeout: 70_000 })
        await Promise.all([eventsPromise, once(proc, 'exit')])
      })
    })

    context('run session status', () => {
      it('session status is not changed if it fails before running any test', async (receiver, run) => {
        receiver.setSettings({ test_management: { enabled: true } })
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js exit-code-test.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              PW_BASE_URL: `http://localhost:${webAppPort}`,
              TEST_DIR: './ci-visibility/playwright-tests-exit-code',
            },
          }
        )
        const receiverPromise = receiver
          .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', (payloads) => {
            const events = payloads.flatMap(({ payload }) => payload.events)
            const testSession = events.find(event => event.type === 'test_session_end').content
            assert.strictEqual(testSession.meta[TEST_STATUS], 'fail')
          }, { hardTimeout: 70_000 })
        const [[exitCode]] = await Promise.all([once(proc, 'exit'), receiverPromise])
        assert.strictEqual(exitCode, 1)
      })
    })

    if (version === latest) {
      it('finishes if the plugin is re-enabled after test start', async (receiver, run) => {
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-plugin-lifecycle',
            },
          }
        )

        const [exitCode] = await once(proc, 'exit')
        assert.strictEqual(exitCode, 0)
      })

      it('finishes if worker trace flushing throws synchronously', async (receiver, run) => {
        const proc = run(
          './node_modules/.bin/playwright test -c playwright.config.js',
          {
            cwd,
            timeout: 30000,
            env: {
              ...getCiVisAgentlessConfig(receiver.port),
              TEST_DIR: './ci-visibility/playwright-flush-error',
            },
          }
        )

        const [exitCode] = await once(proc, 'exit')
        assert.strictEqual(exitCode, 0)
      })
    }

    const fullyParallelConfigValue = [true, false]

    fullyParallelConfigValue.forEach((parallelism) => {
      context(`with fullyParallel=${parallelism}`, () => {
        /**
         * Due to a bug in the playwright plugin, durations of test suites that included skipped tests
         * were not reported correctly, as they dragged out until the end of the test session.
         * This test checks that a long suite, which makes the test session longer,
         * does not affect the duration of a short suite, which is expected to finish earlier.
         * This only happened with tests that included skipped tests.
         */
        it('should report the correct test suite duration when there are skipped tests', async (receiver, run) => {
          const proc = run(
            './node_modules/.bin/playwright test -c playwright.config.js',
            {
              cwd,
              env: {
                ...getCiVisAgentlessConfig(receiver.port),
                PW_BASE_URL: `http://localhost:${webAppPort}`,
                TEST_DIR: './ci-visibility/playwright-test-duration',
                FULLY_PARALLEL: String(parallelism),
                PLAYWRIGHT_WORKERS: '2',
              },
            }
          )
          const receiverPromise = receiver
            .gatherPayloadsUntilChildExit(proc, ({ url }) => url === '/api/v2/citestcycle', (payloads) => {
              const events = payloads.flatMap(({ payload }) => payload.events)

              const testSuites = events
                .filter(event => event.type === 'test_suite_end')
                .map(event => event.content)
              assert.strictEqual(testSuites.length, 2)
              const tests = events.filter(event => event.type === 'test').map(event => event.content)
              assert.strictEqual(tests.length, 3)

              const skippedTest = tests.find(test => test.meta[TEST_STATUS] === 'skip')
              assertObjectContains(
                skippedTest.meta,
                {
                  [TEST_NAME]: 'short suite should skip and not mess up the duration of the test suite',
                },
              )
              const shortSuite = testSuites.find(suite => suite.meta[TEST_SUITE].endsWith('short-suite-test.js'))
              const longSuite = testSuites.find(suite => suite.meta[TEST_SUITE].endsWith('long-suite-test.js'))
              // The values are not deterministic, so we can only assert that they're distant enough
              // This checks that the long suite takes at least twice longer than the short suite
              assert.ok(
                Number(longSuite.duration) > Number(shortSuite.duration) * 2,
                'The long test suite should take at least twice as long as the short suite, ' +
                'but their durations are: \n' +
                `- Long suite: ${Number(longSuite.duration) / 1e6}ms \n` +
                `- Short suite: ${Number(shortSuite.duration) / 1e6}ms`
              )
            }, { hardTimeout: 70_000 })
          await Promise.all([receiverPromise, once(proc, 'exit')])
        })
      })
    })
  })
})
