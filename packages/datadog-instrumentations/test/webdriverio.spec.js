'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { promisify } = require('node:util')

const { Context: MochaContext, Runner: MochaRunner, Suite: MochaSuite } = require('mocha')
const MochaTest = require('mocha/lib/test')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const MochaPlugin = require('../../datadog-plugin-mocha/src')
const { storage } = require('../../datadog-core')
const log = require('../../dd-trace/src/log')
const { channel, tracingChannel } = require('../src/helpers/instrument')
const rewriter = require('../src/helpers/rewriter')
const { getActivationSetup } = require('../src/helpers/rewriter/instrumentation-registry')
const { createEfdRetryPolicy } = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const { preventFailureSuppression, noAutoRetry } = require('../../../ci/test-annotations')
const { RUM_TEST_EXECUTION_ID_COOKIE_NAME } = require('../../dd-trace/src/ci-visibility/rum')
const { detectRum, stopRumSession, stopRumSessionAndReportActivity } = require('../src/rum-browser-scripts')
const {
  adjustRunnerFailuresForTestOptimization,
  efdTests,
  getOnFailHandler,
  getOnTestHandler,
  getOnTestEndHandler,
  getOnTestRetryHandler,
  getTestProperties,
  patchFailedTestReplayHookUp,
  resetRunState,
  runnableWrapper,
  wrapFailedTestReplayHookUpCallback,
} = require('../src/mocha/utils')
const {
  MOCHA_WORKER_LOGS_PAYLOAD_CODE,
  MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE,
  MOCHA_WORKER_TRACE_PAYLOAD_CODE,
  TEST_FAILURE_SCREENSHOT_UPLOADED,
  TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR,
  TEST_FAILURE_VIDEO_UPLOADED,
  TEST_FAILURE_VIDEO_UPLOAD_ERROR,
  TEST_HAS_DYNAMIC_NAME,
  TEST_BROWSER_NAME,
  TEST_BROWSER_VERSION,
  TEST_IS_RUM_ACTIVE,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_NAME,
  TEST_STATUS,
  TEST_SUITE,
  TEST_SUITE_EXECUTION_ID,
} = require('../../dd-trace/src/plugins/util/test')
const {
  CONFIGURATION_REQUEST,
  CONFIGURATION_RESPONSE,
  requestWebdriverioScreenshotUpload,
  VIDEO_UPLOAD,
  VIDEO_UPLOAD_FLUSH,
  VIDEO_UPLOAD_RESPONSE,
  VIDEO_UPLOAD_TIMEOUT_MS,
  SCREENSHOT_UPLOAD_RESPONSE,
  SCREENSHOT_UPLOAD_TIMEOUT_MS,
  SUITE_FINISH,
  WEBDRIVERIO_WORKER_ENV,
  WORKER_READY,
} = require('../src/mocha/webdriverio-protocol')
const { FINAL_FLUSH_TIMEOUT } = require('../../dd-trace/src/ci-visibility/final-flush')

const fixturePath = path.join(__dirname, 'fixtures', 'webdriverio-local-runner.mjs')
const delayedWorkerFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-delayed-worker.js')
const disconnectedWorkerFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-disconnected-worker.js')
const regularMochaWorkerFixturePath = path.join(__dirname, 'fixtures', 'mocha-regular-worker.js')
const fixtureModulePath = path.join(
  __dirname,
  'fixtures',
  'node_modules',
  '@wdio',
  'local-runner',
  'build',
  'index.js'
)
const runnerFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-runner.mjs')
const runnerFixtureModulePath = path.join(
  __dirname,
  'fixtures',
  'node_modules',
  '@wdio',
  'runner',
  'build',
  'index.js'
)
const jasmineFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-jasmine-framework.mjs')
const jasmineFixtureModulePath = path.join(
  __dirname,
  'fixtures',
  'node_modules',
  '@wdio',
  'jasmine-framework',
  'build',
  'index.js'
)
const jasmineCoreFixturePath = path.join(__dirname, 'fixtures', 'jasmine-core.js')
const jasmineCoreFixtureModulePath = path.join(
  __dirname,
  'fixtures',
  'node_modules',
  'jasmine-core',
  'lib',
  'jasmine-core',
  'jasmine.js'
)
const launcherFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-launcher.mjs')
const launcherFixtureModulePath = path.join(
  __dirname,
  'fixtures',
  'node_modules',
  '@wdio',
  'cli',
  'build',
  'index.js'
)
const utilsFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-utils.mjs')
const modernRetryUtilsFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-utils-modern-retry.mjs')
const utilsFixtureModulePath = path.join(
  __dirname,
  'fixtures',
  'node_modules',
  '@wdio',
  'utils',
  'build',
  'index.js'
)
const modernRetryUtilsFixtureModulePath = path.join(
  __dirname,
  'fixtures',
  'node_modules',
  '@wdio',
  'utils-v10',
  'build',
  'index.js'
)
const modernRetryUtilsFixtureTarget = { moduleName: '@wdio/utils', filePath: 'build/index.js' }
const browserFixturePath = path.join(__dirname, 'fixtures', 'webdriverio-browser.mjs')
const browserFixtureModulePaths = ['index.js', 'node.js'].map(file => path.join(
  __dirname,
  'fixtures',
  'node_modules',
  'webdriverio',
  'build',
  file
))
const webdriverFixturePath = path.join(__dirname, 'fixtures', 'webdriver.mjs')
const webdriverFixtureModulePaths = ['index.js', 'node.js'].map(file => path.join(
  __dirname,
  'fixtures',
  'node_modules',
  'webdriver',
  'build',
  file
))
const execFileAsync = promisify(execFile)
const PNG_SCREENSHOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='

/**
 * Waits for a rewriter completion callback in unit tests.
 *
 * @param {(onDone: () => void) => void} callback
 * @returns {Promise<void>}
 */
function runCallback (callback) {
  return new Promise(callback)
}

/**
 * Cleans retained browser state through the same lifecycle used at worker exit.
 *
 * @returns {Promise<void>}
 */
async function cleanupRumState () {
  const context = {}
  tracingChannel('orchestrion:@wdio/runner:BaseReporter_waitForSync').asyncEnd.publish(context)
  if (context.resolveCallback) await runCallback(context.resolveCallback)
}

/**
 * Advances the test-function lifecycle to the next non-afterEach hook.
 *
 * @returns {Promise<void>}
 */
async function cleanupPendingRumTest () {
  const context = {
    arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterAll'],
  }
  tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper').start.publish(context)
  assert.strictEqual(typeof context.rumCleanupCallback, 'function')
  await context.rumCleanupCallback()
}

// Port 1 is reserved and never bound, so intake requests fail immediately instead of reaching a backend.
const UNREACHABLE_INTAKE_URL = 'http://127.0.0.1:1'

describe('webdriverio instrumentation', () => {
  it('suppresses tests only below the suite with a failing suite hook', () => {
    const testStartCh = channel('ci:mocha:test:start')
    const starts = []
    const onTestStart = ctx => starts.push(ctx)
    const failedSuite = { parent: null }
    const childSuite = { parent: failedSuite }
    const siblingSuite = { parent: null }
    const failingHook = {
      file: path.join(process.cwd(), 'suite-hook.spec.js'),
      parent: failedSuite,
      type: 'hook',
    }
    const skippedTest = {
      file: failingHook.file,
      parent: childSuite,
    }
    const siblingTest = {
      file: failingHook.file,
      fn () {},
      fullTitle: () => 'sibling test',
      parent: siblingSuite,
      title: 'sibling test',
    }

    testStartCh.subscribe(onTestStart)
    try {
      resetRunState({ tests: [], suites: [] })
      const onFail = getOnFailHandler(false, {})
      const onTest = getOnTestHandler(false)
      onFail(failingHook, new Error('suite hook failed'))
      onTest(skippedTest)
      onTest(siblingTest)

      assert.strictEqual(skippedTest._ddTestFinishPublished, true)
      assert.strictEqual(siblingTest._ddTestFinishPublished, undefined)
      assert.strictEqual(starts.length, 1)
      assert.strictEqual(starts[0].testName, 'sibling test')
    } finally {
      testStartCh.unsubscribe(onTestStart)
      resetRunState({ tests: [], suites: [] })
    }
  })

  it('waits for failed test replay setup before running a retried Mocha runnable', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const onTestFinish = () => {}
    const runOrder = []
    let resolveReplay
    class Runnable {
      retries (count) {
        if (arguments.length) this._retries = count
        return this._retries
      }

      run () {
        runOrder.push('run')
        return 'done'
      }
    }
    const replayPromise = new Promise(resolve => {
      resolveReplay = resolve
    })
    const retriedTest = { _ddFailedTestReplayPromise: replayPromise }
    const runnable = new Runnable()
    runnable.type = 'test'
    runnable.parent = { _beforeEach: [], _afterEach: [] }
    runnable.fn = () => {}
    runnable._retriedTest = retriedTest

    testFinishCh.subscribe(onTestFinish)
    try {
      runnableWrapper(Runnable, {})
      const resultPromise = runnable.run()

      assert.deepStrictEqual(runOrder, [])
      assert.strictEqual(retriedTest._ddFailedTestReplayPromise, undefined)

      resolveReplay()
      assert.strictEqual(await resultPromise, 'done')
      assert.deepStrictEqual(runOrder, ['run'])
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
    }
  })

  for (const videos of [false, true]) {
    it(`suppresses Mocha hook-affected test lifecycles with videos=${videos}`, async () => {
      const testStartCh = channel('ci:mocha:test:start')
      const testFinishCh = channel('ci:mocha:test:finish')
      const errorCh = channel('ci:mocha:test:error')
      const starts = []
      const finishes = []
      const errors = []
      const onTestStart = ctx => starts.push(ctx)
      const onTestFinish = ctx => finishes.push(ctx)
      const onTestError = ctx => errors.push(ctx)
      const suite = {
        parent: null,
        _beforeEach: [],
        _afterEach: [],
      }
      const testFn = () => {}
      const createTest = () => ({
        file: path.join(process.cwd(), 'hook-affected.spec.js'),
        fn: testFn,
        fullTitle: () => 'hook affected test',
        isFailed () {
          return this.state === 'failed'
        },
        isPending: () => false,
        parent: suite,
        retries: () => 0,
        title: 'hook affected test',
        _currentRetry: 0,
        _ddIsNew: true,
        _retries: 0,
      })
      const test = createTest()
      const hookAffectedTest = createTest()
      const beforeEachHook = {
        ctx: { currentTest: test },
        file: test.file,
        fullTitle: () => '"before each" hook for "hook affected test"',
        parent: suite,
        type: 'hook',
      }
      suite._beforeEach.push(beforeEachHook)

      testStartCh.subscribe(onTestStart)
      testFinishCh.subscribe(onTestFinish)
      errorCh.subscribe(onTestError)
      try {
        resetRunState({ tests: [], suites: [] })
        const config = {
          isTestFailureVideosEnabled: videos,
          earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy(),
        }
        const onTest = getOnTestHandler(false)
        const onFail = getOnFailHandler(false, config)
        const onTestEnd = getOnTestEndHandler(config)

        onTest(test)
        onFail(beforeEachHook, new Error('beforeEach failed'))

        test.state = 'failed'
        onTest(test)
        onFail(test, new Error('synthetic hook affected failure'))
        await onTestEnd(test)

        hookAffectedTest.state = 'failed'
        onTest(hookAffectedTest)
        onFail(hookAffectedTest, new Error('synthetic remaining hook affected failure'))
        await onTestEnd(hookAffectedTest)

        assert.strictEqual(finishes.length, videos ? 0 : 1)
        const finishTeardown = wrapFailedTestReplayHookUpCallback(() => {}, test, undefined)
        finishTeardown()

        assert.strictEqual(starts.length, 1)
        assert.strictEqual(errors.length, 1)
        assert.strictEqual(finishes.length, 1)
        assert.strictEqual(finishes[0].status, 'fail')
        assert.strictEqual(Object.values(efdTests)[0].length, 2)
      } finally {
        testStartCh.unsubscribe(onTestStart)
        testFinishCh.unsubscribe(onTestFinish)
        errorCh.unsubscribe(onTestError)
        resetRunState({ tests: [], suites: [] })
      }
    })
  }

  /** @type {Array<[string, string, string, boolean]>} */
  const activationTargets = [
    ['@wdio/cli', launcherFixturePath, 'build/index.js', true],
    ['@wdio/jasmine-framework', jasmineFixturePath, 'build/index.js', true],
    ['@wdio/local-runner', fixturePath, 'build/index.js', true],
    ['@wdio/utils', utilsFixturePath, 'build/index.js', true],
    ['webdriverio', browserFixturePath, 'build/index.js', true],
    ['webdriverio', browserFixturePath, 'build/node.js', true],
    ['@wdio/config', path.join(__dirname, 'fixtures', 'webdriverio-config.mjs'), 'build/node/index.js', false],
    ['@wdio/runner', runnerFixturePath, 'build/index.js', false],
    ['webdriver', webdriverFixturePath, 'build/index.js', false],
    ['webdriver', webdriverFixturePath, 'build/node.js', false],
    ['jasmine-core', jasmineCoreFixturePath, 'lib/jasmine-core/jasmine.js', false],
  ]

  for (const mode of ['regular', 'test-optimization']) {
    for (const [moduleName, sourcePath, filePath, activate] of activationTargets) {
      const behavior = activate ? 'activates runtime setup' : 'rewrites without activating runtime setup'
      it(`${behavior} for ${moduleName}/${filePath} in ${mode} mode`, async () => {
        await execFileAsync(process.execPath, [
          '--import', path.join(__dirname, '../../../register.js'),
          path.join(__dirname, 'fixtures', 'webdriverio-activation.js'),
          moduleName, sourcePath, filePath, mode, String(activate),
        ], {
          env: {
            ...process.env,
            NODE_OPTIONS: '',
            DD_INJECT_FORCE: 'true',
            DD_CIVISIBILITY_ENABLED: 'true',
            // These assertions only read channel subscriptions, so the child needs no backend. Agentless
            // mode pointed at a closed port keeps it off the network: agent mode would instead hold the
            // process alive for the full 5s agent-info discovery wherever no agent is listening.
            DD_CIVISIBILITY_AGENTLESS_ENABLED: '1',
            DD_CIVISIBILITY_AGENTLESS_URL: UNREACHABLE_INTAKE_URL,
            DD_API_KEY: '1',
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: 'false',
            DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
            DD_REMOTE_CONFIGURATION_ENABLED: 'false',
          },
        })
      })
    }
  }

  it('detects RUM before its initialization configuration is available', () => {
    const previousWindow = global.window
    global.window = {
      DD_RUM: {
        getInitConfiguration: () => undefined,
        getInternalContext: () => undefined,
      },
    }

    try {
      assert.deepStrictEqual(detectRum(), {
        isRumActive: false,
        isRumInstrumented: true,
        rumSamplingRate: null,
      })
    } finally {
      if (previousWindow === undefined) {
        delete global.window
      } else {
        global.window = previousWindow
      }
    }
  })

  it('keeps cleanup separate from RUM activity when stopping a session', () => {
    const previousWindow = global.window
    const getInternalContext = sinon.stub()
      .onFirstCall().returns(undefined)
      .onSecondCall().returns({ application_id: 'rum-app' })
    const stopSession = sinon.stub()
    global.window = {
      DD_RUM: {
        getInternalContext,
        stopSession,
      },
    }

    try {
      assert.strictEqual(stopRumSession(), true)
      assert.strictEqual(stopRumSessionAndReportActivity(), false)
      assert.strictEqual(stopRumSessionAndReportActivity(), true)
      assert.strictEqual(stopSession.callCount, 3)
    } finally {
      if (previousWindow === undefined) {
        delete global.window
      } else {
        global.window = previousWindow
      }
    }
  })

  it('rewrites the ESM launcher scheduler', () => {
    const source = fs.readFileSync(launcherFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, launcherFixtureModulePath, 'module')

    assert.notStrictEqual(rewrittenSource, source)
    assert.match(rewrittenSource, /orchestrion:@wdio\/cli:Launcher_startInstance/)
  })

  it('rewrites the ESM local runner and waits for coordinator shutdown', () => {
    const source = fs.readFileSync(fixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, fixtureModulePath, 'module')

    assert.notStrictEqual(rewrittenSource, source)
    assert.match(rewrittenSource, /orchestrion:@wdio\/local-runner:LocalRunner_run/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/local-runner:LocalRunner_shutdown/)
    assert.match(rewrittenSource, /__apm\$ctx\.resolveCallback/)
    assert.match(rewrittenSource, /__apm\$ctx\.rejectCallback/)
  })

  it('rewrites the ESM worker runner and waits before worker exit', () => {
    const source = fs.readFileSync(runnerFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, runnerFixtureModulePath, 'module')

    assert.notStrictEqual(rewrittenSource, source)
    assert.match(rewrittenSource, /orchestrion:@wdio\/runner:Runner_run/)
    assert.match(rewrittenSource, /__apm\$ctx\.rumCleanupCallback/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/runner:BaseReporter_waitForSync/)
    assert.match(rewrittenSource, /__apm\$ctx\.resolveCallback/)
    assert.match(rewrittenSource, /__apm\$ctx\.rejectCallback/)
  })

  it('rewrites the ESM Jasmine adapter and reporter', () => {
    const source = fs.readFileSync(jasmineFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, jasmineFixtureModulePath, 'module')

    assert.notStrictEqual(rewrittenSource, source)
    assert.match(rewrittenSource, /orchestrion:@wdio\/jasmine-framework:JasmineAdapter_init/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/jasmine-framework:JasmineAdapter_run/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/jasmine-framework:JasmineReporter_specDone/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/jasmine-framework:JasmineReporter_specStarted/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/jasmine-framework:JasmineReporter_suiteDone/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/jasmine-framework:JasmineReporter_suiteStarted/)
    assert.match(rewrittenSource, /__apm\$ctx\.resolveCallback/)
    assert.match(rewrittenSource, /__apm\$ctx\.rejectCallback/)
  })

  it('waits for coordinator configuration before completing Mocha adapter initialization', async () => {
    const source = fs.readFileSync(jasmineFixturePath, 'utf8').replaceAll('JasmineAdapter', 'MochaAdapter')
    const modulePath = jasmineFixtureModulePath.replace('jasmine-framework', 'mocha-framework')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-mocha-init-'))
    const outputPath = path.join(directory, 'index.mjs')
    fs.writeFileSync(outputPath, rewriter.rewrite(source, modulePath, 'module'))
    const initCh = tracingChannel('orchestrion:@wdio/mocha-framework:MochaAdapter_init')
    let release
    const onInit = context => { context.resolveCallback = onDone => { release = onDone } }
    initCh.asyncEnd.subscribe(onInit)
    try {
      const { MochaAdapter } = await import(pathToFileURL(outputPath))
      const adapter = new MochaAdapter([])
      const completed = sinon.spy()
      const initialized = adapter.init().then(completed)
      await new Promise(setImmediate)
      assert.strictEqual(typeof release, 'function')
      sinon.assert.notCalled(completed)
      release()
      await initialized
      sinon.assert.calledOnceWithExactly(completed, adapter)
    } finally {
      initCh.asyncEnd.unsubscribe(onInit)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  for (const framework of ['mocha', 'jasmine', 'cucumber']) {
    for (const enabled of [undefined, 'false', 'true']) {
      it(`defaults video prompt handling for ${framework} with videos=${enabled}`, async () => {
        require('../src/webdriverio')
        const previous = process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
        if (enabled === undefined) delete process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
        else process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = enabled
        const onFinish = () => {}
        const finishCh = channel('ci:mocha:test:finish')
        finishCh.subscribe(onFinish)
        const capabilitiesCh = channel('ci:webdriverio:video:capabilities')
        const onCapabilities = ctx => { ctx.enabled = true }
        capabilitiesCh.subscribe(onCapabilities)
        const source = fs.readFileSync(runnerFixturePath, 'utf8')
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-prompt-policy-'))
        const outputPath = path.join(directory, 'index.mjs')
        fs.writeFileSync(outputPath, rewriter.rewrite(source, runnerFixtureModulePath, 'module'))
        const expected = enabled === 'true' && framework !== 'cucumber' ? 'ignore' : undefined
        try {
          const { Runner } = await import(pathToFileURL(outputPath))
          const runner = new Runner()
          const config = { framework }
          const caps = await runner._startSession(config, { browserName: 'chrome' })
          assert.strictEqual(caps.unhandledPromptBehavior, expected)
          for (const policy of ['dismiss and notify', 'accept', 'ignore', { default: 'ignore', prompt: 'accept' }]) {
            const explicit = await runner._startSession(config, { unhandledPromptBehavior: policy })
            assert.strictEqual(explicit.unhandledPromptBehavior, policy)
          }
          for (const extra of [{ sessionId: 'existing' }, { automationProtocol: './protocol-stub.js' }]) {
            assert.deepStrictEqual(await runner._startSession({ ...config, ...extra }, {}), {})
          }
          const frozen = Object.freeze({})
          const frozenResult = await runner._startSession(config, frozen)
          assert.strictEqual(frozenResult.unhandledPromptBehavior, expected)
          assert.deepStrictEqual(frozen, {})
          for (const flag of ['_isMultiremote', '_isMultiRemote']) {
            runner[flag] = true
            const multi = await runner._startSession(config, {
              first: { capabilities: { browserName: 'chrome' } },
              second: { capabilities: { browserName: 'firefox', unhandledPromptBehavior: 'dismiss' } },
            })
            assert.strictEqual(multi.first.capabilities.unhandledPromptBehavior, expected)
            assert.strictEqual(multi.second.capabilities.unhandledPromptBehavior, 'dismiss')
            delete runner[flag]
          }
        } finally {
          if (previous === undefined) delete process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
          else process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = previous
          finishCh.unsubscribe(onFinish)
          capabilitiesCh.unsubscribe(onCapabilities)
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })
    }
  }

  for (const kind of ['frozen', 'sealed', 'non-writable', 'inherited getter', 'throwing getter']) {
    for (const immutableFirst of [false, true]) {
      it(`defaults multiremote prompts atomically with ${kind} capabilities first=${immutableFirst}`, async () => {
        require('../src/webdriverio')
        const previous = process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
        process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = 'true'
        const finishCh = channel('ci:mocha:test:finish')
        const capabilitiesCh = channel('ci:webdriverio:video:capabilities')
        const onFinish = () => {}
        const onCapabilities = ctx => { ctx.enabled = true }
        finishCh.subscribe(onFinish)
        capabilitiesCh.subscribe(onCapabilities)
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-prompt-atomic-'))
        const outputPath = path.join(directory, 'index.mjs')
        const source = fs.readFileSync(runnerFixturePath, 'utf8')
        const rewrittenSource = /** @type {string} */ (rewriter.rewrite(source, runnerFixtureModulePath, 'module'))
        fs.writeFileSync(outputPath, rewrittenSource)
        try {
          const { Runner } = await import(pathToFileURL(outputPath).href)
          const runner = new Runner()
          runner._isMultiremote = true
          const immutable = { browserName: 'firefox' }
          if (kind === 'frozen') Object.freeze(immutable)
          if (kind === 'sealed') Object.seal(immutable)
          if (kind === 'non-writable') Object.defineProperty(immutable, 'unhandledPromptBehavior', { value: undefined })
          if (kind === 'inherited getter') {
            Object.setPrototypeOf(immutable, { get unhandledPromptBehavior () { return undefined } })
          }
          if (kind === 'throwing getter') {
            Object.defineProperty(immutable, 'unhandledPromptBehavior', {
              get: () => { throw new Error('getter failed') },
            })
          }
          const mutable = { browserName: 'chrome' }
          const explicit = { browserName: 'chrome', unhandledPromptBehavior: 'accept' }
          const input = Object.freeze({
            first: Object.freeze({ capabilities: immutableFirst ? immutable : mutable, port: 4444 }),
            second: Object.freeze({ capabilities: immutableFirst ? mutable : immutable, port: 4445 }),
            explicit: Object.freeze({ capabilities: explicit, port: 4446 }),
          })
          const descriptors = Object.getOwnPropertyDescriptors(immutable)
          const result = await runner._startSession({ framework: 'mocha' }, input)
          assert.deepStrictEqual(mutable, { browserName: 'chrome' })
          assert.deepStrictEqual(Object.getOwnPropertyDescriptors(immutable), descriptors)
          assert.strictEqual(explicit.unhandledPromptBehavior, 'accept')
          if (kind === 'throwing getter') {
            assert.strictEqual(result, input)
          } else {
            assert.strictEqual(result.first.capabilities.unhandledPromptBehavior, 'ignore')
            assert.strictEqual(result.second.capabilities.unhandledPromptBehavior, 'ignore')
            assert.strictEqual(result.explicit.capabilities.unhandledPromptBehavior, 'accept')
            assert.deepStrictEqual(Object.values(result).map(options => options.port), [4444, 4445, 4446])
          }
        } finally {
          if (previous === undefined) delete process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
          else process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = previous
          finishCh.unsubscribe(onFinish)
          capabilitiesCh.unsubscribe(onCapabilities)
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })
    }
  }

  for (const error of [null, undefined, 'capability failure']) {
    it(`preserves capabilities when prompt handling throws ${error}`, async () => {
      require('../src/webdriverio')
      const previous = process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
      process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = 'true'
      const finishCh = channel('ci:mocha:test:finish')
      const capabilitiesCh = channel('ci:webdriverio:video:capabilities')
      const onFinish = () => {}
      const onCapabilities = ctx => { ctx.enabled = true }
      finishCh.subscribe(onFinish)
      capabilitiesCh.subscribe(onCapabilities)
      const logError = sinon.stub(log, 'error')
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-prompt-error-'))
      const outputPath = path.join(directory, 'index.mjs')
      const source = fs.readFileSync(runnerFixturePath, 'utf8')
      fs.writeFileSync(outputPath, rewriter.rewrite(source, runnerFixtureModulePath, 'module'))
      try {
        const { Runner } = await import(pathToFileURL(outputPath))
        const getter = Object.defineProperty({}, 'unhandledPromptBehavior', { get () { throw error } })
        const proxy = new Proxy({}, { ownKeys () { throw error } })
        for (const caps of [getter, proxy]) {
          for (const flag of [undefined, '_isMultiremote', '_isMultiRemote']) {
            const runner = new Runner()
            const mutable = { browserName: 'chrome' }
            const input = flag ? { first: { capabilities: mutable }, second: { capabilities: caps } } : caps
            if (flag) runner[flag] = true
            logError.resetHistory()
            assert.strictEqual(await runner._startSession({ framework: 'mocha' }, input), input)
            assert.deepStrictEqual(mutable, { browserName: 'chrome' })
            sinon.assert.calledOnceWithExactly(logError,
              'Error configuring WebdriverIO video prompt handling: %s', String(error))
          }
        }
      } finally {
        if (previous === undefined) delete process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
        else process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = previous
        finishCh.unsubscribe(onFinish)
        capabilitiesCh.unsubscribe(onCapabilities)
        logError.restore()
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  }

  for (const canUpload of [undefined, false, true]) {
    for (const hasFfmpeg of [false, true, 'without libvpx']) {
      it(`gates video prompt handling on upload=${canUpload} and FFmpeg=${hasFfmpeg}`, async () => {
        require('../src/webdriverio')
        const previous = process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
        process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = 'true'
        const probe = sinon.stub().returns({
          status: hasFfmpeg ? 0 : 1,
          stdout: hasFfmpeg === true ? ' V....D libvpx libvpx VP8\n' : ' V....D libvpx-vp9 libvpx VP9\n',
        })
        const createVideo = proxyquire('../../datadog-plugin-mocha/src/webdriverio-video', {
          'node:child_process': { spawnSync: probe },
        })
        const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
          './webdriverio-video': createVideo,
          '../../dd-trace/src/config/helper': {
            getValueFromEnvSources: () => true,
            getEnvironmentVariable: name => name === WEBDRIVERIO_WORKER_ENV ? 'true' : undefined,
          },
        })
        const { plugin } = createJasminePlugin({ isTestFailureVideosEnabled: canUpload }, {
          Plugin,
          testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
        })
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-video-availability-'))
        const outputPath = path.join(directory, 'index.mjs')
        const source = fs.readFileSync(runnerFixturePath, 'utf8')
        fs.writeFileSync(outputPath, rewriter.rewrite(source, runnerFixtureModulePath, 'module'))
        try {
          const { Runner } = await import(pathToFileURL(outputPath))
          const runner = new Runner()
          const expected = canUpload && hasFfmpeg === true ? 'ignore' : undefined
          const caps = await runner._startSession({ framework: 'mocha' }, {})
          assert.strictEqual(caps.unhandledPromptBehavior, expected)
          runner._isMultiremote = true
          const multi = await runner._startSession({ framework: 'jasmine' }, {
            first: { capabilities: {} },
            second: { capabilities: { unhandledPromptBehavior: 'accept' } },
          })
          assert.strictEqual(multi.first.capabilities.unhandledPromptBehavior, expected)
          assert.strictEqual(multi.second.capabilities.unhandledPromptBehavior, 'accept')
          if (canUpload) sinon.assert.calledOnce(probe)
          else sinon.assert.notCalled(probe)
        } finally {
          plugin.configure(false)
          if (previous === undefined) delete process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
          else process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = previous
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })
    }
  }

  it('checks only upload support in the coordinator without probing the worker encoder', () => {
    const probe = sinon.stub()
    const createVideo = proxyquire('../../datadog-plugin-mocha/src/webdriverio-video', {
      'node:child_process': { spawnSync: probe },
    })
    const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
      './webdriverio-video': createVideo,
      '../../dd-trace/src/config/helper': {
        getValueFromEnvSources: () => true,
        getEnvironmentVariable: () => undefined,
      },
    })
    const plugin = new Plugin({ _exporter: { canUploadTestVideos: () => true } }, {
      testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
    })
    plugin.configure({ enabled: true, tracing: {} })
    try {
      const capabilities = {}
      channel('ci:webdriverio:video:capabilities').publish(capabilities)
      assert.strictEqual(capabilities.enabled, true)
      sinon.assert.notCalled(probe)
    } finally {
      plugin.configure(false)
    }
  })

  it('rewrites the ESM WebdriverIO test-function wrapper', () => {
    const source = fs.readFileSync(utilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')

    assert.notStrictEqual(rewrittenSource, source)
    assert.match(rewrittenSource, /orchestrion:@wdio\/utils:executeAsync/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/utils:testFrameworkFnWrapper/)
    assert.match(rewrittenSource, /orchestrion:@wdio\/utils:runSpec/)
    assert.match(rewrittenSource, /__apm\$ctx\.resolveCallback/)
    assert.match(rewrittenSource, /__apm\$ctx\.rejectCallback/)
    assert.match(rewrittenSource, /__apm\$ctx\.rumCleanupCallback/)
    assert.strictEqual(rewrittenSource.match(/__apm\$ctx\.rumStartCallback/g)?.length, 1)
    assert.match(rewrittenSource, /__apm\$ctx\.retryCallback/)
  })

  for (const pending of [false, true]) {
    for (const [mustFail, noAutoRetryEnabled] of [[false, false], [true, false], [false, true], [true, true]]) {
      const description = `pending=${pending}, protected=${mustFail}, excluded=${noAutoRetryEnabled}`
      it(`preserves Mocha declaration policy (${description})`, async () => {
        const source = fs.readFileSync(utilsFixturePath, 'utf8')
        const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-wdio-mocha-annotations-'))
        const output = path.join(directory, 'index.mjs')
        fs.writeFileSync(output, rewrittenSource)
        const plugin = new MochaPlugin({ _exporter: {} }, { testOptimization: {} })
        plugin.configure({ enabled: true, tracing: {} })
        const suite = new MochaSuite('annotations')
        const file = path.join(process.cwd(), 'annotations.spec.js')
        const original = sinon.spy()
        let callback = original
        if (mustFail) callback = preventFailureSuppression(callback)
        if (noAutoRetryEnabled) callback = noAutoRetry(callback)
        /**
         * @param {string} title
         * @param {import('mocha').Func} fn
         */
        const declare = (title, fn) => {
          const test = new MochaTest(title, pending ? undefined : fn)
          test.file = file
          suite.addTest(test)
          return test
        }
        try {
          const { runSpec } = await import(pathToFileURL(output))
          const test = runSpec('protected', callback, declare)
          const assignments = {
            mocha: {
              suites: {
                'annotations.spec.js': {
                  tests: {
                    'annotations protected': {
                      properties: {
                        disabled: true, quarantined: true, attempt_to_fix: true,
                      },
                    },
                  },
                },
              },
            },
          }
          // Policy selection sees the native runnable before any user callback executes.
          for (const runnable of pending ? [test] : [test, test.clone()]) {
            assert.deepStrictEqual(getTestProperties(runnable, assignments), {
              isDisabled: !mustFail, isQuarantined: !mustFail, isAttemptToFix: !noAutoRetryEnabled,
            })
          }
          sinon.assert.notCalled(original)
          assert.strictEqual(Boolean(test.isPending()), pending)
          if (!pending) {
            const receiver = {}
            test.fn.call(receiver, 'argument')
            sinon.assert.calledOnceWithExactly(original, 'argument')
            sinon.assert.calledOn(original, receiver)
          }
        } finally {
          plugin.configure(false)
          fs.rmSync(directory, { recursive: true, force: true })
        }
      })
    }
  }

  it('captures Jasmine automation exclusions before the wrapped callback can execute', async () => {
    const source = fs.readFileSync(utilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-jasmine-annotations-'))
    const output = path.join(directory, 'index.mjs')
    fs.writeFileSync(output, rewrittenSource)
    const { plugin } = createJasminePlugin({
      isFlakyTestRetriesEnabled: true,
      isTestManagementTestsEnabled: true,
      testManagementTests: {
        mocha: {
          suites: {
            'annotations.spec.js': {
              tests: {
                protected: { properties: { disabled: true, quarantined: true, attempt_to_fix: true } },
              },
            },
          },
        },
      },
    })
    const file = path.join(process.cwd(), 'annotations.spec.js')
    const original = sinon.spy()
    try {
      const { runSpec } = await import(pathToFileURL(output))
      const result = createJasmineResult('protected', file, 'failed')
      runSpec('protected', preventFailureSuppression(noAutoRetry(original)), () => ({ id: result.id }))
      reportJasmineSpecStarted(result, file)
      const test = plugin._webdriverioJasmineState.tests.get(result.id)
      sinon.assert.notCalled(original)
      assert.strictEqual(test.testAnnotations.mustFail, true)
      assert.strictEqual(test.testAnnotations.noAutoRetry, true)
      assert.strictEqual(test.isDisabled, false)
      assert.strictEqual(test.isQuarantined, false)
      assert.strictEqual(test.isAttemptToFix, false)
      assert.strictEqual(test.isAtr, false)
      assert.deepStrictEqual(test.assignedProperties, { disabled: true, quarantined: true, attempt_to_fix: true })
      const controlResult = createJasmineResult('control', file, 'passed')
      runSpec('control', original, () => ({ id: controlResult.id }))
      reportJasmineSpecStarted(controlResult, file)
      const control = plugin._webdriverioJasmineState.tests.get(controlResult.id)
      assert.strictEqual(control.testAnnotations.mustFail, false)
      assert.strictEqual(control.testAnnotations.noAutoRetry, false)
      assert.strictEqual(control.isAtr, true)
    } finally {
      plugin.configure(false)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('rewrites the WebdriverIO 10.1 executeAsync retry branch', () => {
    const source = fs.readFileSync(modernRetryUtilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(
      source,
      modernRetryUtilsFixtureModulePath,
      'module',
      modernRetryUtilsFixtureTarget
    )

    assert.notStrictEqual(rewrittenSource, source)
    assert.match(rewrittenSource, /__apm\$ctx\.rumStartCallback/)
    assert.match(rewrittenSource, /__apm\$ctx\.retryCallback/)
  })

  it('rewrites WebdriverIO URL navigation and waits for RUM correlation', () => {
    const source = fs.readFileSync(browserFixturePath, 'utf8')
    for (const modulePath of browserFixtureModulePaths) {
      const rewrittenSource = rewriter.rewrite(source, modulePath, 'module')

      assert.notStrictEqual(rewrittenSource, source)
      assert.match(rewrittenSource, /orchestrion:webdriverio:newWindow/)
      assert.match(rewrittenSource, /orchestrion:webdriverio:url/)
      assert.match(rewrittenSource, /__apm\$ctx\.resolveCallback/)
      assert.match(rewrittenSource, /__apm\$ctx\.rejectCallback/)
    }

    const webdriverSource = fs.readFileSync(webdriverFixturePath, 'utf8')
    for (const modulePath of webdriverFixtureModulePaths) {
      const rewrittenSource = rewriter.rewrite(webdriverSource, modulePath, 'module')

      assert.notStrictEqual(rewrittenSource, webdriverSource)
      assert.match(rewrittenSource, /orchestrion:webdriver:command/)
    }
  })

  it('installs BiDi RUM correlation before a non-blocking navigation', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(browserFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, browserFixtureModulePaths[0], 'module')
    const webdriverSource = fs.readFileSync(webdriverFixturePath, 'utf8')
    const rewrittenWebdriverSource = rewriter.rewrite(webdriverSource, webdriverFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-browser-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const webdriverOutputPath = path.join(outputDirectory, 'webdriver.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const calls = []
    const rumStates = []
    const browser = {
      scriptAddPreloadScript: sinon.stub().callsFake(() => {
        calls.push('add-preload')
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().callsFake(() => {
        calls.push('remove-preload')
        return Promise.resolve()
      }),
      capabilities: {},
      deleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete')
        return Promise.resolve()
      }),
      execute: sinon.stub()
        .onFirstCall().callsFake(() => {
          calls.push('detect')
          return Promise.resolve({
            isRumActive: false,
            isRumInstrumented: false,
            rumSamplingRate: null,
          })
        })
        .onSecondCall().callsFake(() => {
          calls.push('detect-at-test-end')
          return Promise.resolve({
            isRumActive: true,
            isRumInstrumented: true,
            rumSamplingRate: 100,
          })
        })
        .onThirdCall().callsFake(() => {
          calls.push('detect-after-each')
          return Promise.resolve(false)
        }),
      getWindowHandle: sinon.stub().callsFake(() => {
        calls.push('handle')
        return Promise.resolve('window-a')
      }),
      getWindowHandles: sinon.stub().callsFake(() => {
        calls.push('handles')
        return Promise.resolve(['window-a'])
      }),
      isBidi: true,
      calls,
      storageDeleteCookies: sinon.stub().resolves(),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        calls.push(`switch:${windowHandle}`)
        return Promise.resolve()
      }),
    }
    const correlate = context => {
      rumStates.push(context.isRumActive)
      context.testExecutionId = '1234'
    }
    correlationCh.subscribe(correlate)

    try {
      fs.writeFileSync(outputPath, rewrittenSource)
      fs.writeFileSync(webdriverOutputPath, rewrittenWebdriverSource)
      const { url3 } = await import(pathToFileURL(outputPath))
      const { navigateTo } = await import(pathToFileURL(webdriverOutputPath))
      browser.navigateTo = (...args) => navigateTo.call(browser, ...args)
      await url3.call(browser, 'https://example.test', { wait: 'none' })

      assert.deepStrictEqual(calls, [
        'handle',
        'add-preload',
        'navigateTo',
        'detect',
      ])

      const testContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(testContext)
      await runCallback(testContext.resolveCallback)

      assert.deepStrictEqual(calls.slice(4), [
        'handle',
        'handles',
        'detect-at-test-end',
      ])
      assert.deepStrictEqual(rumStates, [undefined, false, true])

      const afterEachContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.asyncEnd.publish(afterEachContext)
      await runCallback(afterEachContext.resolveCallback)
      await cleanupPendingRumTest()

      assert.deepStrictEqual(calls.slice(7), [
        'handle',
        'handles',
        'detect-after-each',
        'remove-preload',
        'handle',
        'handles',
        'delete',
      ])
    } finally {
      correlationCh.unsubscribe(correlate)
    }
  })

  it('preloads RUM correlation for a direct navigateTo command', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(webdriverFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, webdriverFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriver-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const calls = []
    const browser = {
      calls,
      capabilities: {},
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().callsFake(() => {
        calls.push('add-preload')
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      fs.writeFileSync(outputPath, rewrittenSource)
      const { getTitle, navigateTo } = await import(pathToFileURL(outputPath))
      await getTitle.call(browser)
      await navigateTo.call(browser, 'https://example.test')

      assert.deepStrictEqual(calls, ['getTitle', 'add-preload', 'navigateTo'])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('publishes browser metadata for a direct classic navigateTo command', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(webdriverFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, webdriverFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriver-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const correlationContexts = []
    const browser = {
      calls: [],
      capabilities: {
        browserName: 'chrome',
        browserVersion: '123',
      },
    }
    const correlate = context => {
      correlationContexts.push({
        browserName: context.browserName,
        browserVersion: context.browserVersion,
        isRumActive: context.isRumActive,
      })
    }
    correlationCh.subscribe(correlate)

    try {
      fs.writeFileSync(outputPath, rewrittenSource)
      const { navigateTo } = await import(pathToFileURL(outputPath))
      await navigateTo.call(browser, 'https://example.test')

      assert.deepStrictEqual(browser.calls, ['navigateTo'])
      assert.deepStrictEqual(correlationContexts, [{
        browserName: 'chrome',
        browserVersion: '123',
        isRumActive: undefined,
      }])
    } finally {
      correlationCh.unsubscribe(correlate)
    }
  })

  it('preloads RUM correlation for a direct browsingContextNavigate command', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(webdriverFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, webdriverFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriver-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const calls = []
    const browser = {
      calls,
      capabilities: {},
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().callsFake(() => {
        calls.push('add-preload')
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      fs.writeFileSync(outputPath, rewrittenSource)
      const { initiateBidi } = await import(pathToFileURL(outputPath))
      Object.defineProperties(browser, initiateBidi())
      await browser.browsingContextNavigate({ context: 'window-a', url: 'https://example.test' })

      assert.deepStrictEqual(calls, ['add-preload', 'browsingContextNavigate'])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('installs BiDi RUM correlation before newWindow loads its first document', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(browserFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, browserFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-browser-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const calls = []
    const browser = {
      browsingContextCreate: sinon.stub().callsFake(() => {
        calls.push('create-window')
        return Promise.resolve({ context: 'window-b' })
      }),
      browsingContextNavigate: sinon.stub().callsFake(() => {
        calls.push('navigate-window')
        return Promise.resolve()
      }),
      capabilities: {},
      execute: sinon.stub().callsFake((script) => {
        calls.push(script.name === 'detectRum' ? 'detect' : 'stop')
        return Promise.resolve(script.name === 'detectRum'
          ? { isRumActive: true, isRumInstrumented: true, rumSamplingRate: 100 }
          : false)
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().callsFake(() => {
        calls.push('add-preload')
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().callsFake(() => {
        calls.push('set-cookie')
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().resolves(),
      switchToWindow: sinon.stub().callsFake(() => {
        calls.push('switch-window')
        return Promise.resolve()
      }),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      fs.writeFileSync(outputPath, rewrittenSource)
      const { newWindow3 } = await import(pathToFileURL(outputPath))
      await newWindow3.call(browser, 'https://example.test')

      assert.deepStrictEqual(calls, [
        'add-preload',
        'create-window',
        'navigate-window',
        'switch-window',
        'detect',
        'set-cookie',
      ])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('does not correlate classic WebDriver sessions', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const browser = {
      capabilities: {
        browserName: 'chrome',
        browserVersion: '123',
      },
      execute: sinon.stub().resolves({
        isRumActive: false,
        isRumInstrumented: true,
        rumSamplingRate: null,
      }),
      sendCommand: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
    }
    const correlationContexts = []
    const correlate = context => {
      correlationContexts.push({
        browserName: context.browserName,
        browserVersion: context.browserVersion,
        isRumActive: context.isRumActive,
      })
      context.testExecutionId = '1234'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      const executeAsyncContext = {}
      channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores(executeAsyncContext, () => {})
      await executeAsyncContext.rumStartCallback()

      assert.deepStrictEqual(correlationContexts, [{
        browserName: 'chrome',
        browserVersion: '123',
        isRumActive: false,
      }])
      assert.strictEqual(browser.execute.callCount, 0)
      assert.strictEqual(browser.setCookies.callCount, 0)
    } finally {
      correlationCh.unsubscribe(correlate)
    }
  })

  it('does not retain standalone WebdriverIO clients in regular Mocha tests', async () => {
    require('../src/webdriverio')
    await cleanupRumState()

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().resolves(),
      execute: sinon.stub().resolves({
        isRumActive: true,
        isRumInstrumented: true,
        rumSamplingRate: 100,
      }),
      setCookies: sinon.stub().resolves(),
    }
    const ignoreCorrelation = () => {}
    correlationCh.subscribe(ignoreCorrelation)

    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      const workerExitContext = {}
      tracingChannel('orchestrion:@wdio/runner:BaseReporter_waitForSync').asyncEnd.publish(workerExitContext)

      assert.strictEqual(browser.execute.callCount, 0)
      assert.strictEqual(browser.setCookies.callCount, 0)
      assert.strictEqual(workerExitContext.resolveCallback, undefined)
    } finally {
      correlationCh.unsubscribe(ignoreCorrelation)
    }
  })

  it('correlates a page left behind by a rejected URL command', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(browserFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, browserFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-browser-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const navigationError = new Error('page load timed out')
    const calls = []
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().callsFake((name) => {
        calls.push(`delete:${name}`)
        return Promise.resolve()
      }),
      execute: sinon.stub()
        .onFirstCall().resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        })
        .onSecondCall().resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        })
        .onThirdCall().resolves(false),
      navigateTo: sinon.stub().callsFake(() => {
        calls.push('navigate')
        return Promise.reject(navigationError)
      }),
      getWindowHandle: sinon.stub().resolves('window-a'),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().callsFake(() => {
        calls.push('set')
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => {
      context.testExecutionId = '1234'
    }
    correlationCh.subscribe(correlate)

    try {
      fs.writeFileSync(outputPath, rewrittenSource)
      const { url3 } = await import(pathToFileURL(outputPath))
      await assert.rejects(url3.call(browser, 'https://example.test'), error => error === navigationError)

      const testContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(testContext)
      await runCallback(testContext.resolveCallback)

      const afterEachContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.asyncEnd.publish(afterEachContext)
      await runCallback(afterEachContext.resolveCallback)
      await cleanupPendingRumTest()

      assert.deepStrictEqual(calls, [
        'navigate',
        'set',
        `delete:${RUM_TEST_EXECUTION_ID_COOKIE_NAME}`,
      ])
      assert.strictEqual(browser.execute.callCount, 3)
    } finally {
      correlationCh.unsubscribe(correlate)
    }
  })

  it('preserves a suite-hook page while RUM initialization is pending', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(utilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-utils-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    let hasTestSpan = false
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete')
        return Promise.resolve()
      }),
      execute: sinon.stub()
        .onFirstCall().resolves({
          isRumActive: false,
          isRumInstrumented: true,
          rumSamplingRate: null,
        })
        .onSecondCall().resolves({
          isRumActive: false,
          isRumInstrumented: true,
          rumSamplingRate: null,
        })
        .onThirdCall().resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        })
        .onCall(3).resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().callsFake(() => {
        calls.push('set')
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => {
      context.isTestOptimizationRunner = true
      if (hasTestSpan) context.testExecutionId = 'suite-test-id'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      hasTestSpan = true
      fs.writeFileSync(outputPath, rewrittenSource)
      const { executeAsync } = await import(pathToFileURL(outputPath))
      await executeAsync(() => {
        calls.push('test')
      }, { attempts: 0, limit: 0 })

      const testContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(testContext)
      await runCallback(testContext.resolveCallback)

      const afterEachContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.asyncEnd.publish(afterEachContext)
      await runCallback(afterEachContext.resolveCallback)
      await cleanupPendingRumTest()

      assert.deepStrictEqual(calls, ['set', 'test', 'delete'])
      assert.strictEqual(browser.execute.callCount, 4)
      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 1)
      assert.deepStrictEqual(browser.setCookies.firstCall.args, [{
        name: RUM_TEST_EXECUTION_ID_COOKIE_NAME,
        value: 'suite-test-id',
      }])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('retains a suite-hook browser when post-navigation RUM detection fails', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const executeAsyncCh = tracingChannel('orchestrion:@wdio/utils:executeAsync')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    let hasTestSpan = false
    const browser = {
      capabilities: {},
      execute: sinon.stub()
        .onFirstCall().rejects(new Error('unexpected alert open'))
        .onSecondCall().resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => {
      context.isTestOptimizationRunner = true
      if (hasTestSpan) context.testExecutionId = 'test-id'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      hasTestSpan = true
      const testContext = {}
      executeAsyncCh.start.publish(testContext)
      await testContext.rumStartCallback()

      assert.strictEqual(browser.execute.callCount, 2)
      assert.strictEqual(browser.setCookies.callCount, 1)
      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 1)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('keeps an inactive retained page correlated in case RUM is restarted', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const executeAsyncCh = tracingChannel('orchestrion:@wdio/utils:executeAsync')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().resolves(),
      execute: sinon.stub().callsFake((script) => Promise.resolve(script.name === 'detectRum'
        ? { isRumActive: false, isRumInstrumented: true, rumSamplingRate: 50 }
        : false)),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)

      const firstTestContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(firstTestContext)
      await runCallback(firstTestContext.resolveCallback)
      await cleanupPendingRumTest()
      browser.execute.resetHistory()

      const secondTestContext = {}
      executeAsyncCh.start.runStores(secondTestContext, () => {})
      await secondTestContext.rumStartCallback()

      assert.strictEqual(browser.execute.callCount, 1)
      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 2)
      assert.strictEqual(browser.setCookies.callCount, 1)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('re-correlates an initializing background page when the current page is sampled out', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const executeAsyncCh = tracingChannel('orchestrion:@wdio/utils:executeAsync')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    let currentWindowHandle = 'window-a'
    let testExecutionId = 'first-test-id'
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().resolves(),
      execute: sinon.stub().callsFake((script) => Promise.resolve(script.name === 'detectRum'
        ? {
            isRumActive: false,
            isRumInstrumented: true,
            rumSamplingRate: currentWindowHandle === 'window-a' ? 50 : null,
          }
        : false)),
      getWindowHandle: sinon.stub().callsFake(() => Promise.resolve(currentWindowHandle)),
      getWindowHandles: sinon.stub().resolves(['window-a', 'window-b']),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        currentWindowHandle = windowHandle
        return Promise.resolve()
      }),
    }
    const correlate = context => { context.testExecutionId = testExecutionId }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)

      const firstTestContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(firstTestContext)
      await runCallback(firstTestContext.resolveCallback)
      await cleanupPendingRumTest()

      testExecutionId = 'second-test-id'
      browser.execute.resetHistory()
      browser.scriptAddPreloadScript.resetHistory()
      browser.setCookies.resetHistory()
      browser.switchToWindow.resetHistory()

      const secondTestContext = {}
      executeAsyncCh.start.runStores(secondTestContext, () => {})
      await secondTestContext.rumStartCallback()

      assert.strictEqual(browser.execute.callCount, 2)
      assert.deepStrictEqual(browser.switchToWindow.args.map(([windowHandle]) => windowHandle), [
        'window-b',
        'window-a',
        'window-b',
        'window-a',
      ])
      assert.deepStrictEqual(browser.setCookies.args, [
        [{ name: RUM_TEST_EXECUTION_ID_COOKIE_NAME, value: 'second-test-id' }],
        [{ name: RUM_TEST_EXECUTION_ID_COOKIE_NAME, value: 'second-test-id' }],
      ])
      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 1)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('rewrites legacy and modern Jasmine spec lifecycles', () => {
    const source = fs.readFileSync(jasmineCoreFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, jasmineCoreFixtureModulePath)

    assert.notStrictEqual(rewrittenSource, source)
    assert.match(rewrittenSource, /orchestrion:jasmine-core:Spec_execute/)
    assert.match(rewrittenSource, /orchestrion:jasmine-core:Spec_attemptDone/)
  })

  it('exposes the legacy Jasmine spec when its execution starts', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-jasmine-core-'))
    const outputPath = path.join(directory, 'jasmine.js')
    const source = fs.readFileSync(jasmineCoreFixturePath, 'utf8')
    fs.writeFileSync(outputPath, rewriter.rewrite(source, jasmineCoreFixtureModulePath))
    const executeCh = tracingChannel('orchestrion:jasmine-core:Spec_execute')
    let startSelf
    const onStart = context => { startSelf = context.self }
    executeCh.start.subscribe(onStart)
    try {
      const { Spec } = require(outputPath)
      const spec = new Spec()
      spec.execute(onComplete => onComplete(), () => {})
      // The WebdriverIO Jasmine lifecycle reads the spec here to install retries and test management.
      assert.strictEqual(startSelf, spec)
    } finally {
      executeCh.start.unsubscribe(onStart)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  for (const [version, fixturePath, modulePath, target] of [
    ['9.0', utilsFixturePath, utilsFixtureModulePath],
    ['10.1', modernRetryUtilsFixturePath, modernRetryUtilsFixtureModulePath, modernRetryUtilsFixtureTarget],
  ]) {
    describe(`WebdriverIO ${version} retries`, () => {
      let executeAsync
      let outputDirectory
      let subscriber
      const executeAsyncCh = tracingChannel('orchestrion:@wdio/utils:executeAsync')

      beforeEach(async () => {
        const source = fs.readFileSync(fixturePath, 'utf8')
        const rewrittenSource = rewriter.rewrite(source, modulePath, 'module', target)
        outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-utils-rewriter-'))
        const outputPath = path.join(outputDirectory, 'index.mjs')
        fs.writeFileSync(outputPath, rewrittenSource)
        ;({ executeAsync } = await import(pathToFileURL(outputPath)))
      })

      afterEach(() => {
        if (subscriber) executeAsyncCh.unsubscribe(subscriber)
        subscriber = undefined
        fs.rmSync(outputDirectory, { recursive: true, force: true })
      })

      it('awaits RUM setup and the retry callback before each attempt', async () => {
        const calls = []
        const retries = { attempts: 0, limit: 2 }
        subscriber = {
          start (ctx) {
            ctx.rumStartCallback = async () => {
              await new Promise(resolve => setImmediate(resolve))
              calls.push('rum start')
            }
            ctx.retryCallback = async error => {
              calls.push(error.message)
              await new Promise(resolve => setImmediate(resolve))
              calls.push('retry ready')
            }
          },
        }
        let attempts = 0

        executeAsyncCh.subscribe(subscriber)
        const result = await executeAsync.call({}, () => {
          calls.push(`attempt ${++attempts}`)
          if (attempts === 1) throw new Error('failed attempt')
          return attempts
        }, retries)

        assert.strictEqual(result, 2)
        assert.strictEqual(retries.attempts, 1)
        assert.deepStrictEqual(calls, [
          'rum start', 'attempt 1', 'failed attempt', 'retry ready', 'rum start', 'attempt 2',
        ])
      })

      it('honors retry limits changed by the callback', async () => {
        const retries = { attempts: 0, limit: 1 }
        subscriber = {
          start (ctx) {
            ctx.retryCallback = async () => {
              await new Promise(resolve => setImmediate(resolve))
              retries.limit = 0
            }
          },
        }
        let attempts = 0

        executeAsyncCh.subscribe(subscriber)
        await assert.rejects(executeAsync.call({}, () => {
          attempts++
          throw new Error('failed attempt')
        }, retries), /failed attempt/)

        assert.strictEqual(attempts, 1)
        assert.strictEqual(retries.attempts, 0)
      })

      it('preserves retries when the retry callback rejects', async () => {
        const retries = { attempts: 0, limit: 1 }
        subscriber = {
          start (ctx) {
            ctx.retryCallback = () => Promise.reject(new Error('observability callback failed'))
          },
        }
        let attempts = 0

        executeAsyncCh.subscribe(subscriber)
        const result = await executeAsync.call({}, () => {
          attempts++
          if (attempts === 1) throw new Error('test failed')
          return 'passed'
        }, retries)

        assert.strictEqual(result, 'passed')
        assert.strictEqual(attempts, 2)
        assert.strictEqual(retries.attempts, 1)
      })

      for (const limit of [0, 1]) {
        it(`preserves the test error after exhausting ${limit} retries`, async () => {
          const retries = { attempts: 0, limit }
          const error = new Error('Timeout')
          const retryCallback = sinon.spy()
          subscriber = { start (ctx) { ctx.retryCallback = retryCallback } }
          let attempts = 0

          executeAsyncCh.subscribe(subscriber)
          await assert.rejects(executeAsync.call({}, () => {
            attempts++
            throw error
          }, retries), actual => actual === error)

          assert.strictEqual(attempts, limit + 1)
          assert.strictEqual(retries.attempts, limit)
          assert.strictEqual(retryCallback.callCount, limit)
        })
      }

      if (version === '10.1') {
        it('does not retry a Mocha framework timeout', async () => {
          const clock = sinon.useFakeTimers()
          const retries = { attempts: 0, limit: 1 }
          const error = new Error('Mocha framework timeout')
          const context = { _runnable: { _timeoutError: () => error } }
          const retryCallback = sinon.spy()
          subscriber = { start (ctx) { ctx.retryCallback = retryCallback } }
          let attempts = 0

          executeAsyncCh.subscribe(subscriber)
          try {
            const result = assert.rejects(executeAsync.call(context, () => {
              attempts++
              return new Promise(() => {})
            }, retries, [], 100), actual => actual === error)

            await clock.tickAsync(100)
            await result

            assert.strictEqual(attempts, 1)
            assert.strictEqual(retries.attempts, 0)
            assert.strictEqual(retryCallback.callCount, 0)
          } finally {
            clock.restore()
          }
        })
      }
    })
  }

  it('keeps RUM correlated after a failed beforeEach hook', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(utilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-utils-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    const rumStates = []
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().callsFake((name) => {
        calls.push(`delete:${name}`)
        return Promise.resolve()
      }),
      execute: sinon.stub().resolves({
        isRumActive: true,
        isRumInstrumented: true,
        rumSamplingRate: 100,
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().callsFake(() => {
        calls.push('set')
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => {
      rumStates.push(context.isRumActive)
      context.testExecutionId = '1234'
    }
    const beforeEachError = new Error('beforeEach failed')

    correlationCh.subscribe(correlate)
    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      fs.writeFileSync(outputPath, rewrittenSource)
      const { testFrameworkFnWrapper } = await import(pathToFileURL(outputPath))
      await assert.rejects(testFrameworkFnWrapper(
        {},
        'Hook',
        { specFn: () => { throw beforeEachError } },
        undefined,
        undefined,
        '0-0',
        0,
        'beforeEach'
      ), error => error === beforeEachError)

      assert.deepStrictEqual(calls, [
        'set',
      ])
      assert.strictEqual(browser.execute.callCount, 3)
      assert.strictEqual(rumStates.at(-1), true)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('keeps RUM correlated through every afterEach hook', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const calls = []
    const rumStates = []
    const browser = {
      scriptAddPreloadScript: sinon.stub().callsFake(() => {
        calls.push('add-preload')
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().callsFake(() => {
        calls.push('remove-preload')
        return Promise.resolve()
      }),
      capabilities: {
        browserName: 'chrome',
        browserVersion: '123',
      },
      deleteCookies: sinon.stub().callsFake((name) => {
        calls.push(`delete:${name}`)
        return Promise.resolve()
      }),
      execute: sinon.stub()
        .onFirstCall().resolves({
          isRumActive: false,
          isRumInstrumented: false,
          rumSamplingRate: null,
        })
        .onSecondCall().resolves({
          isRumActive: false,
          isRumInstrumented: false,
          rumSamplingRate: null,
        })
        .onThirdCall().resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        })
        .onCall(3).resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        }),
      isBidi: true,
      setCookies: sinon.stub().callsFake((cookie) => {
        calls.push(`set:${cookie.value}`)
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => {
      assert.strictEqual(context.browserName, 'chrome')
      assert.strictEqual(context.browserVersion, '123')
      rumStates.push(context.isRumActive)
      context.testExecutionId = '1234'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      assert.strictEqual(browser.execute.callCount, 1)
      assert.strictEqual(browser.execute.firstCall.args.length, 1)
      assert.deepStrictEqual(calls, [
        'add-preload',
      ])
      assert.deepStrictEqual(rumStates, [undefined, false])

      calls.push('user-after-test')
      const testContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(testContext)
      await runCallback(testContext.resolveCallback)

      assert.deepStrictEqual(calls, [
        'add-preload',
        'user-after-test',
      ])
      assert.strictEqual(browser.execute.callCount, 2)
      assert.deepStrictEqual(rumStates, [undefined, false])

      calls.push('user-after-each:1')

      const firstAfterEachContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.asyncEnd.publish(firstAfterEachContext)
      await runCallback(firstAfterEachContext.resolveCallback)

      assert.deepStrictEqual(calls, [
        'add-preload',
        'user-after-test',
        'user-after-each:1',
      ])
      assert.strictEqual(browser.execute.callCount, 3)
      assert.deepStrictEqual(rumStates, [undefined, false, true])

      const secondAfterEachStartContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.start.publish(secondAfterEachStartContext)
      assert.strictEqual(secondAfterEachStartContext.rumCleanupCallback, undefined)

      calls.push('user-after-each:2')
      const secondAfterEachErrorContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.error.publish(secondAfterEachErrorContext)
      await runCallback(secondAfterEachErrorContext.rejectCallback)

      assert.deepStrictEqual(calls, [
        'add-preload',
        'user-after-test',
        'user-after-each:1',
        'user-after-each:2',
      ])
      assert.strictEqual(browser.execute.callCount, 4)
      assert.deepStrictEqual(rumStates, [undefined, false, true, true])

      await cleanupPendingRumTest()

      assert.deepStrictEqual(calls, [
        'add-preload',
        'user-after-test',
        'user-after-each:1',
        'user-after-each:2',
        'remove-preload',
        `delete:${RUM_TEST_EXECUTION_ID_COOKIE_NAME}`,
      ])
      assert.strictEqual(browser.execute.callCount, 4)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('re-correlates a reused RUM page before failing WebdriverIO test and hook callbacks', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(utilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-utils-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete')
        return Promise.resolve()
      }),
      execute: sinon.stub().callsFake((script) => {
        if (script.name === 'detectRum') {
          calls.push('detect')
          return Promise.resolve({
            isRumActive: true,
            isRumInstrumented: true,
            rumSamplingRate: 100,
          })
        }
        calls.push('stop')
        return Promise.resolve(true)
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().callsFake(({ value }) => {
        calls.push(`set:${value}`)
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    let testExecutionId
    const correlate = context => {
      context.isTestOptimizationRunner = true
      context.testExecutionId = testExecutionId
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      fs.writeFileSync(outputPath, rewrittenSource)
      const { testFrameworkFnWrapper } = await import(pathToFileURL(outputPath))
      testExecutionId = 'first-test-id'
      const firstTestError = new Error('first test failed')
      await assert.rejects(testFrameworkFnWrapper({}, 'Test', {
        specFn () {
          calls.push('first-test')
          throw firstTestError
        },
      }, {
        beforeFn () {
          calls.push('before-first-test')
        },
      }), error => error === firstTestError)
      testExecutionId = 'second-test-id'
      const beforeTestError = new Error('before test failed')
      await assert.rejects(testFrameworkFnWrapper({}, 'Test', {
        specFn () {
          calls.push('second-test')
        },
      }, {
        beforeFn () {
          calls.push('before-test')
          throw beforeTestError
        },
      }), error => error === beforeTestError)

      testExecutionId = 'third-test-id'
      const beforeHookError = new Error('before hook failed')
      await assert.rejects(testFrameworkFnWrapper(
        {},
        'Hook',
        {
          specFn () {
            calls.push('before-each')
          },
        },
        {
          beforeFn () {
            calls.push('before-hook')
            throw beforeHookError
          },
        },
        undefined,
        '0-0',
        0,
        'beforeEach'
      ), error => error === beforeHookError)

      assert.deepStrictEqual(calls, [
        'detect',
        'detect',
        'set:first-test-id',
        'before-first-test',
        'first-test',
        'detect',
        'delete',
        'detect',
        'set:second-test-id',
        'before-test',
        'detect',
        'delete',
        'detect',
        'set:third-test-id',
        'before-hook',
        'detect',
      ])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('reinstalls a cached BiDi preload after the browser session changes', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const browser = {
      capabilities: {},
      execute: sinon.stub().resolves(false),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().callsFake(() => Promise.resolve({
        script: `rum-preload-${browser.sessionId}`,
      })),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      sessionId: 'session-a',
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    const prepareNavigation = async () => {
      const context = { self: browser }
      urlCh.start.runStores(context, () => {})
      await context.rumPreloadCallback.call(browser)
    }
    correlationCh.subscribe(correlate)

    try {
      await prepareNavigation()
      await prepareNavigation()
      browser.sessionId = 'session-b'
      await prepareNavigation()

      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 2)
      assert.strictEqual(browser.scriptRemovePreloadScript.callCount, 0)
      assert.deepStrictEqual(browser.scriptAddPreloadScript.args.map(([options]) => options.arguments), [
        [{ type: 'string', value: `${RUM_TEST_EXECUTION_ID_COOKIE_NAME}=test-id; path=/` }],
        [{ type: 'string', value: `${RUM_TEST_EXECUTION_ID_COOKIE_NAME}=test-id; path=/` }],
      ])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('does not install a second BiDi preload when removing the previous one fails', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    let testExecutionId = 'first-test-id'
    const browser = {
      capabilities: {},
      execute: sinon.stub().resolves(false),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub()
        .onFirstCall().resolves({ script: 'first-preload' })
        .onSecondCall().resolves({ script: 'second-preload' }),
      scriptRemovePreloadScript: sinon.stub()
        .onFirstCall().rejects(new Error('temporary BiDi failure'))
        .onSecondCall().resolves(),
      sessionId: 'session-a',
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => { context.testExecutionId = testExecutionId }
    const prepareNavigation = (browser) => {
      const context = { self: browser }
      urlCh.start.runStores(context, () => {})
      return context.rumPreloadCallback.call(browser)
    }
    correlationCh.subscribe(correlate)

    try {
      await prepareNavigation(browser)
      testExecutionId = 'second-test-id'
      await prepareNavigation(browser)

      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 1)

      await prepareNavigation(browser)

      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 2)
      assert.deepStrictEqual(browser.scriptRemovePreloadScript.args, [
        [{ script: 'first-preload' }],
        [{ script: 'first-preload' }],
      ])
      assert.deepStrictEqual(browser.scriptAddPreloadScript.secondCall.args[0].arguments, [{
        type: 'string',
        value: `${RUM_TEST_EXECUTION_ID_COOKIE_NAME}=second-test-id; path=/`,
      }])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('flushes RUM before a WebDriver session is deleted and then forgets the browser', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(utilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')
    const webdriverSource = fs.readFileSync(webdriverFixturePath, 'utf8')
    const rewrittenWebdriverSource = rewriter.rewrite(webdriverSource, webdriverFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-utils-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const webdriverOutputPath = path.join(outputDirectory, 'webdriver.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    const browser = Object.assign(new EventEmitter(), {
      calls,
      capabilities: {},
      execute: sinon.stub().callsFake(() => {
        calls.push('stop-rum')
        return Promise.resolve(true)
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().callsFake(() => {
        calls.push('remove-preload')
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete-cookies')
        return Promise.resolve()
      }),
    })
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)

      fs.writeFileSync(webdriverOutputPath, rewrittenWebdriverSource)
      const { deleteSession } = await import(pathToFileURL(webdriverOutputPath))
      await deleteSession.call(browser)
      assert.deepStrictEqual(calls, [
        'remove-preload',
        'stop-rum',
        'delete-cookies',
        'deleteSession',
      ])

      browser.execute.resetHistory()

      fs.writeFileSync(outputPath, rewrittenSource)
      const { executeAsync } = await import(pathToFileURL(outputPath))
      await executeAsync(() => {}, { attempts: 0, limit: 0 })

      assert.strictEqual(browser.execute.callCount, 0)
      assert.strictEqual(browser.listenerCount('result'), 0)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('flushes RUM only when closeWindow terminates the final WebDriver session', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(webdriverFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, webdriverFixtureModulePaths[0], 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriver-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const executeAsyncCh = tracingChannel('orchestrion:@wdio/utils:executeAsync')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    const browser = Object.assign(new EventEmitter(), {
      calls,
      capabilities: {},
      execute: sinon.stub().callsFake(() => {
        calls.push('stop-rum')
        return Promise.resolve(true)
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().callsFake(() => {
        calls.push('add-preload')
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().callsFake(() => {
        calls.push('remove-preload')
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete-cookies')
        return Promise.resolve()
      }),
      windowHandles: ['window-a', 'window-b'],
    })
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      fs.writeFileSync(outputPath, rewrittenSource)
      const { closeWindow, getWindowHandles } = await import(pathToFileURL(outputPath))
      browser.getWindowHandles = getWindowHandles

      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)
      await closeWindow.call(browser)
      assert.deepStrictEqual(calls, [
        'add-preload',
        'getWindowHandles',
        'closeWindow',
      ])

      await closeWindow.call(browser)

      assert.deepStrictEqual(calls, [
        'add-preload',
        'getWindowHandles',
        'closeWindow',
        'getWindowHandles',
        'remove-preload',
        'stop-rum',
        'delete-cookies',
        'closeWindow',
      ])

      browser.execute.resetHistory()
      const nextTestContext = {}
      executeAsyncCh.start.runStores(nextTestContext, () => {})
      await nextTestContext.rumStartCallback()
      assert.strictEqual(browser.execute.callCount, 0)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('preloads RUM correlation in current and future browsing contexts', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const calls = []
    let frameSelected = true
    let preloadScript
    const browser = {
      scriptAddPreloadScript: sinon.stub().callsFake((options) => {
        calls.push('add-preload')
        preloadScript = options.functionDeclaration
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().callsFake(() => {
        calls.push('remove-preload')
        return Promise.resolve()
      }),
      capabilities: {},
      deleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete-current')
        return Promise.resolve()
      }),
      execute: sinon.stub().callsFake((script) => Promise.resolve(script.name === 'detectRum'
        ? { isRumActive: true, isRumInstrumented: true, rumSamplingRate: 100 }
        : false)),
      getWindowHandle: sinon.stub().resolves('window-a'),
      getWindowHandles: sinon.stub().resolves(['window-a']),
      isBidi: true,
      setCookies: sinon.stub().callsFake(() => {
        calls.push('set-current')
        return Promise.resolve()
      }),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        frameSelected = false
        calls.push(`switch:${windowHandle}`)
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete-all')
        return Promise.resolve()
      }),
    }
    const correlate = context => {
      context.testExecutionId = '1234'
    }
    correlationCh.subscribe(correlate)

    try {
      const firstNavigationContext = { self: browser }
      urlCh.asyncEnd.publish(firstNavigationContext)
      await runCallback(firstNavigationContext.resolveCallback)

      assert.strictEqual(
        preloadScript,
        'cookie => { globalThis.document.cookie = cookie }'
      )

      const testContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(testContext)
      await runCallback(testContext.resolveCallback)

      const afterEachContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.asyncEnd.publish(afterEachContext)
      await runCallback(afterEachContext.resolveCallback)
      await cleanupPendingRumTest()

      assert.deepStrictEqual(calls, [
        'set-current',
        'add-preload',
        'remove-preload',
        'delete-current',
        'delete-all',
      ])
      assert.strictEqual(frameSelected, true)
      assert.deepStrictEqual(browser.storageDeleteCookies.firstCall.args, [{
        filter: { name: RUM_TEST_EXECUTION_ID_COOKIE_NAME },
      }])
      assert.deepStrictEqual(browser.scriptAddPreloadScript.firstCall.args, [{
        arguments: [{
          type: 'string',
          value: `${RUM_TEST_EXECUTION_ID_COOKIE_NAME}=1234; path=/`,
        }],
        functionDeclaration: preloadScript,
      }])
      assert.deepStrictEqual(browser.scriptRemovePreloadScript.firstCall.args, [{ script: 'rum-preload' }])
      assert.strictEqual(browser.execute.callCount, 3)
    } finally {
      correlationCh.unsubscribe(correlate)
    }
  })

  it('detects active RUM in a background window before re-correlating every window', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    let currentWindowHandle = 'window-a'
    let currentContext = 'frame-a'
    const browser = {
      capabilities: {
        browserName: 'chrome',
        browserVersion: '123',
      },
      deleteCookies: sinon.stub().resolves(),
      execute: sinon.stub().callsFake((script) => {
        if (script.name === 'getCurrentRumContext') return Promise.resolve({ context: currentContext })
        return Promise.resolve(script.name === 'detectRum'
          ? {
              isRumActive: currentWindowHandle === 'window-b',
              isRumInstrumented: currentWindowHandle === 'window-b',
              rumSamplingRate: currentWindowHandle === 'window-b' ? 100 : null,
            }
          : false)
      }),
      getWindowHandle: sinon.stub().callsFake(() => Promise.resolve(currentWindowHandle)),
      getWindowHandles: sinon.stub().resolves(['window-a', 'window-b']),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        currentWindowHandle = windowHandle
        currentContext = windowHandle
        return Promise.resolve()
      }),
      switchFrame: sinon.stub().callsFake((context) => {
        currentContext = context
        return Promise.resolve()
      }),
    }
    const correlate = context => { context.testExecutionId = 'initial-execution-id' }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)

      const executeAsyncContext = {}
      channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores(executeAsyncContext, () => {})
      browser.setCookies.resetHistory()
      browser.switchToWindow.resetHistory()

      const rumCorrelation = await executeAsyncContext.rumRetryCallback()
      await executeAsyncContext.rumRetryCallback('retry-execution-id')

      assert.deepStrictEqual(browser.switchToWindow.args.map(([windowHandle]) => windowHandle), [
        'window-a',
        'window-b',
        'window-a',
        'window-a',
        'window-b',
        'window-a',
      ])
      assert.deepStrictEqual(browser.switchFrame.args, [['frame-a'], ['frame-a']])
      assert.strictEqual(currentContext, 'frame-a')
      assert.deepStrictEqual(browser.setCookies.args, [
        [{ name: RUM_TEST_EXECUTION_ID_COOKIE_NAME, value: 'retry-execution-id' }],
        [{ name: RUM_TEST_EXECUTION_ID_COOKIE_NAME, value: 'retry-execution-id' }],
      ])
      assert.strictEqual(browser.scriptAddPreloadScript.callCount, 2)
      assert.deepStrictEqual(browser.scriptAddPreloadScript.secondCall.args, [{
        arguments: [{
          type: 'string',
          value: `${RUM_TEST_EXECUTION_ID_COOKIE_NAME}=retry-execution-id; path=/`,
        }],
        functionDeclaration: 'cookie => { globalThis.document.cookie = cookie }',
      }])
      assert.deepStrictEqual(browser.scriptRemovePreloadScript.firstCall.args, [{ script: 'rum-preload' }])
      assert.strictEqual(browser.execute.callCount, 4)
      assert.deepStrictEqual(rumCorrelation, {
        browserName: 'chrome',
        browserVersion: '123',
        isRumActive: true,
      })
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('uses the active browser metadata for Mocha and Jasmine retries', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const correlationContexts = []
    const createBrowser = (browserName, browserVersion, isRumActive) => ({
      capabilities: { browserName, browserVersion },
      execute: sinon.stub().resolves({
        isRumActive,
        isRumInstrumented: true,
        rumSamplingRate: isRumActive ? 100 : 50,
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: `rum-preload-${browserName}` }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
    })
    const inactiveBrowser = createBrowser('firefox', '122', false)
    const activeBrowser = createBrowser('chrome', '123', true)
    const correlate = context => {
      correlationContexts.push({
        browserName: context.browserName,
        browserVersion: context.browserVersion,
        isRumActive: context.isRumActive,
      })
      context.testExecutionId = 'retry-execution-id'
    }
    correlationCh.subscribe(correlate)

    try {
      for (const browser of [inactiveBrowser, activeBrowser]) {
        const navigationContext = { self: browser }
        urlCh.start.runStores(navigationContext, () => {})
        await navigationContext.rumPreloadCallback.call(browser)
      }
      correlationContexts.length = 0

      const executeAsyncContext = {}
      channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores(executeAsyncContext, () => {})

      assert.deepStrictEqual(await executeAsyncContext.rumRetryCallback(), {
        browserName: 'chrome',
        browserVersion: '123',
        isRumActive: true,
      })

      await executeAsyncContext.retryCallback()
      assert.deepStrictEqual(correlationContexts, [{
        browserName: 'chrome',
        browserVersion: '123',
        isRumActive: true,
      }])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('checks RUM before marking a Mocha retry as RUM-active', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const rumStates = []
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().resolves(),
      execute: sinon.stub().resolves({
        isRumActive: false,
        isRumInstrumented: false,
        rumSamplingRate: null,
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => {
      rumStates.push(context.isRumActive)
      context.testExecutionId = 'retry-execution-id'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)
      rumStates.length = 0

      const executeAsyncContext = {}
      channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores(executeAsyncContext, () => {})
      await executeAsyncContext.retryCallback()

      assert.deepStrictEqual(rumStates, [false])
      assert.strictEqual(browser.execute.callCount, 1)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('preserves Mocha RUM correlation across a native WebdriverIO retry', async () => {
    require('../src/webdriverio')

    const source = fs.readFileSync(utilsFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, utilsFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-utils-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const calls = []
    let attempts = 0
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete')
        return Promise.resolve()
      }),
      execute: sinon.stub().callsFake((script) => Promise.resolve(script.name === 'detectRum'
        ? { isRumActive: true, isRumInstrumented: true, rumSamplingRate: 100 }
        : false)),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().callsFake(() => {
        calls.push('set')
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().resolves(),
    }
    const correlate = context => {
      context.testExecutionId = 'mocha-attempt-id'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      fs.writeFileSync(outputPath, rewrittenSource)
      const { executeAsync } = await import(pathToFileURL(outputPath))
      const result = await executeAsync(() => {
        attempts++
        calls.push(`attempt:${attempts}`)
        if (attempts === 1) throw new Error('retry me')
        return 'passed'
      }, { attempts: 0, limit: 1 })

      assert.strictEqual(result, 'passed')
      assert.deepStrictEqual(calls, [
        'set',
        'attempt:1',
        'set',
        'attempt:2',
      ])

      const afterEachContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.asyncEnd.publish(afterEachContext)
      await runCallback(afterEachContext.resolveCallback)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('cleans RUM in every open browser window and restores the original window', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const calls = []
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete')
        return Promise.resolve()
      }),
      execute: sinon.stub()
        .onFirstCall().resolves({
          isRumActive: true,
          isRumInstrumented: true,
          rumSamplingRate: 100,
        })
        .onSecondCall().resolves(false)
        .onThirdCall().resolves(false),
      getWindowHandle: sinon.stub().resolves('window-a'),
      getWindowHandles: sinon.stub().resolves(['window-a', 'window-b']),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      setCookies: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        calls.push(`switch:${windowHandle}`)
        return Promise.resolve()
      }),
    }
    const correlate = context => {
      context.testExecutionId = '1234'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.asyncEnd.publish(navigationContext)
      await runCallback(navigationContext.resolveCallback)

      const testContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(testContext)
      await runCallback(testContext.resolveCallback)

      const afterEachContext = {
        arguments: [undefined, 'Hook', undefined, undefined, undefined, undefined, undefined, 'afterEach'],
      }
      testFunctionCh.asyncEnd.publish(afterEachContext)
      await runCallback(afterEachContext.resolveCallback)
      await cleanupPendingRumTest()

      assert.deepStrictEqual(calls, [
        'switch:window-b',
        'switch:window-a',
        'switch:window-b',
        'switch:window-a',
        'switch:window-b',
        'switch:window-a',
        'delete',
        'switch:window-b',
        'delete',
        'switch:window-a',
      ])
      assert.deepStrictEqual(browser.deleteCookies.firstCall.args, [[RUM_TEST_EXECUTION_ID_COOKIE_NAME]])
    } finally {
      correlationCh.unsubscribe(correlate)
    }
  })

  it('stops every RUM window before one browser-wide flush and cookie cleanup', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    let currentWindowHandle = 'window-a'
    const browser = {
      capabilities: {},
      deleteCookies: sinon.stub(),
      execute: sinon.stub().callsFake(() => {
        calls.push(`stop:${currentWindowHandle}`)
        return Promise.resolve(true)
      }),
      getWindowHandle: sinon.stub().callsFake(() => {
        calls.push('handle')
        return Promise.resolve(currentWindowHandle)
      }),
      getWindowHandles: sinon.stub().callsFake(() => {
        calls.push('handles')
        return Promise.resolve(['window-a', 'window-b'])
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().callsFake(() => {
        calls.push('add-preload')
        return Promise.resolve({ script: 'rum-preload' })
      }),
      scriptRemovePreloadScript: sinon.stub().callsFake(() => {
        calls.push('remove-preload')
        return Promise.resolve()
      }),
      sessionId: 'session-a',
      storageDeleteCookies: sinon.stub().callsFake(() => {
        calls.push('delete-all')
        return Promise.resolve()
      }),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        currentWindowHandle = windowHandle
        calls.push(`switch:${windowHandle}`)
        return Promise.resolve()
      }),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)
      await cleanupRumState()

      assert.deepStrictEqual(calls, [
        'add-preload',
        'remove-preload',
        'handle',
        'handles',
        'stop:window-a',
        'switch:window-b',
        'stop:window-b',
        'switch:window-a',
        'delete-all',
      ])
      assert.strictEqual(browser.execute.callCount, 2)
      assert.strictEqual(browser.deleteCookies.callCount, 0)
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('visits every window when the saved current window is last', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    let currentWindowHandle = 'window-b'
    const browser = {
      capabilities: {},
      execute: sinon.stub().callsFake(() => {
        calls.push(`stop:${currentWindowHandle}`)
        return Promise.resolve(true)
      }),
      getWindowHandle: sinon.stub().resolves(currentWindowHandle),
      getWindowHandles: sinon.stub().resolves(['window-a', 'window-b']),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        currentWindowHandle = windowHandle
        calls.push(`switch:${windowHandle}`)
        return Promise.resolve()
      }),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)
      await cleanupRumState()

      assert.deepStrictEqual(calls, [
        'switch:window-a',
        'stop:window-a',
        'switch:window-b',
        'stop:window-b',
      ])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('visits every child frame before restoring a selected frame', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    let currentContext = 'frame-a'
    const browser = {
      browsingContextGetTree: sinon.stub().resolves({
        contexts: [{
          context: 'window-a',
          children: [{
            context: 'frame-a',
            children: [{ context: 'frame-b', children: [] }],
          }],
        }],
      }),
      capabilities: {},
      execute: sinon.stub().callsFake((script) => {
        if (script.name === 'getCurrentRumContext') return Promise.resolve({ context: currentContext })
        calls.push(`stop:${currentContext}`)
        return Promise.resolve(true)
      }),
      getWindowHandle: sinon.stub().resolves('window-a'),
      getWindowHandles: sinon.stub().resolves(['window-a']),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
      switchFrame: sinon.stub().callsFake((context) => {
        currentContext = context
        calls.push(`frame:${context}`)
        return Promise.resolve()
      }),
      switchToWindow: sinon.stub().callsFake((windowHandle) => {
        currentContext = windowHandle
        calls.push(`switch:${windowHandle}`)
        return Promise.resolve()
      }),
    }
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)
      await cleanupRumState()

      assert.deepStrictEqual(calls, [
        'switch:window-a',
        'stop:window-a',
        'switch:window-a',
        'frame:frame-a',
        'stop:frame-a',
        'switch:window-a',
        'frame:frame-b',
        'stop:frame-b',
        'switch:window-a',
        'frame:frame-a',
      ])
      assert.deepStrictEqual(browser.switchFrame.args, [['frame-a'], ['frame-b'], ['frame-a']])
      assert.strictEqual(currentContext, 'frame-a')
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('detects active RUM inside a child frame at test completion', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const testFunctionCh = tracingChannel('orchestrion:@wdio/utils:testFrameworkFnWrapper')
    const rumStates = []
    let currentContext = 'window-a'
    const browser = {
      browsingContextGetTree: sinon.stub().resolves({
        contexts: [{
          context: 'window-a',
          children: [{ context: 'rum-frame', children: [] }],
        }],
      }),
      capabilities: {},
      execute: sinon.stub().callsFake((script) => {
        if (script.name === 'getCurrentRumContext') return Promise.resolve({ context: currentContext })
        if (script.name === 'detectRum') {
          const isRumActive = currentContext === 'rum-frame'
          return Promise.resolve({ isRumActive, isRumInstrumented: isRumActive, rumSamplingRate: 100 })
        }
        return Promise.resolve(false)
      }),
      getWindowHandle: sinon.stub().resolves('window-a'),
      getWindowHandles: sinon.stub().resolves(['window-a']),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: 'rum-preload' }),
      scriptRemovePreloadScript: sinon.stub().resolves(),
      storageDeleteCookies: sinon.stub().resolves(),
      switchFrame: sinon.stub().callsFake((context) => {
        currentContext = context
        return Promise.resolve()
      }),
      switchToWindow: sinon.stub().callsFake((context) => {
        currentContext = context
        return Promise.resolve()
      }),
    }
    const correlate = context => {
      rumStates.push(context.isRumActive)
      context.testExecutionId = 'test-id'
    }
    correlationCh.subscribe(correlate)

    try {
      const navigationContext = { self: browser }
      urlCh.start.runStores(navigationContext, () => {})
      await navigationContext.rumPreloadCallback.call(browser)

      const testContext = { arguments: [undefined, 'Test'] }
      testFunctionCh.asyncEnd.publish(testContext)
      await runCallback(testContext.resolveCallback)

      assert.deepStrictEqual(rumStates, [undefined, true])
      assert.strictEqual(currentContext, 'window-a')
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('stops every retained browser before the shared RUM flush and cookie cleanup', async () => {
    require('../src/webdriverio')

    const correlationCh = channel('ci:webdriverio:rum:page-navigate')
    const urlCh = tracingChannel('orchestrion:webdriverio:url')
    const calls = []
    const createBrowser = (name) => ({
      capabilities: {},
      execute: sinon.stub().callsFake(() => {
        calls.push(`stop:${name}`)
        return Promise.resolve(true)
      }),
      isBidi: true,
      scriptAddPreloadScript: sinon.stub().resolves({ script: `rum-preload-${name}` }),
      scriptRemovePreloadScript: sinon.stub().callsFake(() => {
        calls.push(`remove:${name}`)
        return Promise.resolve()
      }),
      storageDeleteCookies: sinon.stub().callsFake(() => {
        calls.push(`delete:${name}`)
        return Promise.resolve()
      }),
    })
    const browsers = [createBrowser('a'), createBrowser('b')]
    const correlate = context => { context.testExecutionId = 'test-id' }
    correlationCh.subscribe(correlate)

    try {
      for (const browser of browsers) {
        const navigationContext = { self: browser }
        urlCh.start.runStores(navigationContext, () => {})
        await navigationContext.rumPreloadCallback.call(browser)
      }

      await cleanupRumState()

      assert.deepStrictEqual(calls, [
        'remove:a',
        'stop:a',
        'remove:b',
        'stop:b',
        'delete:a',
        'delete:b',
      ])
    } finally {
      correlationCh.unsubscribe(correlate)
      await cleanupRumState()
    }
  })

  it('waits for coordinator shutdown before preserving a LocalRunner.shutdown rejection', async () => {
    const source = fs.readFileSync(fixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, fixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const shutdownCh = tracingChannel('orchestrion:@wdio/local-runner:LocalRunner_shutdown')
    const shutdownError = new Error('shutdown failed')
    const steps = []
    const subscriber = {
      asyncEnd (context) {
        steps.push('asyncEnd')
        context.rejectCallback = onDone => {
          setImmediate(() => {
            steps.push('coordinator')
            onDone()
          })
        }
      },
    }

    fs.writeFileSync(outputPath, rewrittenSource)
    shutdownCh.subscribe(subscriber)

    try {
      const { LocalRunner } = await import(pathToFileURL(outputPath))
      const resultPromise = new LocalRunner().shutdown(shutdownError)

      await Promise.resolve()

      assert.deepStrictEqual(steps, ['asyncEnd'])
      await assert.rejects(resultPromise, error => {
        steps.push('rejected')
        return error === shutdownError
      })
      assert.deepStrictEqual(steps, ['asyncEnd', 'coordinator', 'rejected'])
    } finally {
      shutdownCh.unsubscribe(subscriber)
    }
  })

  it('waits for worker completion before Runner._shutdown emits exit', async () => {
    const source = fs.readFileSync(runnerFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, runnerFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-runner-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const reporterWaitForSyncCh = tracingChannel('orchestrion:@wdio/runner:BaseReporter_waitForSync')
    const steps = []
    const subscriber = {
      asyncEnd (context) {
        steps.push('asyncEnd')
        context.resolveCallback = onDone => {
          setImmediate(() => {
            steps.push('logs')
            onDone()
          })
        }
      },
    }

    fs.writeFileSync(outputPath, rewrittenSource)
    reporterWaitForSyncCh.subscribe(subscriber)

    try {
      const { Runner } = await import(pathToFileURL(outputPath))
      const runner = new Runner()
      runner.onEvent = (event, code) => steps.push(`${event}:${code}`)
      const resultPromise = runner._shutdown(0)

      await Promise.resolve()

      assert.deepStrictEqual(steps, ['asyncEnd'])
      assert.strictEqual(await resultPromise, 0)
      assert.deepStrictEqual(steps, ['asyncEnd', 'logs', 'exit:0'])
    } finally {
      reporterWaitForSyncCh.unsubscribe(subscriber)
    }
  })

  it('cleans RUM before the SIGINT path ends the browser session', async () => {
    const source = fs.readFileSync(runnerFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, runnerFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-runner-rum-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const runCh = tracingChannel('orchestrion:@wdio/runner:Runner_run')
    const steps = []
    const subscriber = {
      start (context) {
        context.rumCleanupCallback = async function () {
          steps.push('cleanup:start')
          await new Promise(resolve => setImmediate(resolve))
          steps.push('cleanup:end')
        }
      },
    }

    fs.writeFileSync(outputPath, rewrittenSource)
    runCh.subscribe(subscriber)

    try {
      const { Runner } = await import(pathToFileURL(outputPath))
      const runner = new Runner()
      runner._sigintWasCalled = true
      runner.onEvent = event => steps.push(event)

      assert.strictEqual(await runner.run({ watch: false }), 0)
      assert.deepStrictEqual(steps, ['cleanup:start', 'cleanup:end', 'sigint', 'session:end'])
    } finally {
      runCh.unsubscribe(subscriber)
    }
  })

  it('waits for coordinator readiness before resolving JasmineAdapter.init', async () => {
    const source = fs.readFileSync(jasmineFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, jasmineFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-jasmine-init-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const initCh = tracingChannel('orchestrion:@wdio/jasmine-framework:JasmineAdapter_init')
    const steps = []
    const subscriber = {
      asyncEnd (context) {
        steps.push('asyncEnd')
        context.resolveCallback = onDone => {
          setImmediate(() => {
            steps.push('coordinator')
            onDone()
          })
        }
      },
    }

    fs.writeFileSync(outputPath, rewrittenSource)
    initCh.subscribe(subscriber)

    try {
      const { JasmineAdapter } = await import(pathToFileURL(outputPath))
      const adapter = new JasmineAdapter([])
      const resultPromise = adapter.init()

      await Promise.resolve()

      assert.deepStrictEqual(steps, ['asyncEnd'])
      assert.strictEqual(await resultPromise, adapter)
      assert.deepStrictEqual(steps, ['asyncEnd', 'coordinator'])
    } finally {
      initCh.unsubscribe(subscriber)
    }
  })

  it('waits for Jasmine worker reporting before preserving a JasmineAdapter.run rejection', async () => {
    const source = fs.readFileSync(jasmineFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, jasmineFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-jasmine-rewriter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const runCh = tracingChannel('orchestrion:@wdio/jasmine-framework:JasmineAdapter_run')
    const runError = new Error('Jasmine run failed')
    const steps = []
    const subscriber = {
      asyncEnd (context) {
        steps.push('asyncEnd')
        context.rejectCallback = onDone => {
          setImmediate(() => {
            steps.push('worker')
            onDone()
          })
        }
      },
    }

    fs.writeFileSync(outputPath, rewrittenSource)
    runCh.subscribe(subscriber)

    try {
      const { JasmineAdapter } = await import(pathToFileURL(outputPath))
      const resultPromise = new JasmineAdapter([]).run(runError)

      await Promise.resolve()

      assert.deepStrictEqual(steps, ['asyncEnd'])
      await assert.rejects(resultPromise, error => {
        steps.push('rejected')
        return error === runError
      })
      assert.deepStrictEqual(steps, ['asyncEnd', 'worker', 'rejected'])
    } finally {
      runCh.unsubscribe(subscriber)
    }
  })

  it('propagates complete launcher NODE_OPTIONS to worker environments', () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const originalNodeOptions = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = '--require dd-trace/ci/init'

    function onTestFinish () {}

    testFinishCh.subscribe(onTestFinish)

    try {
      require('../src/webdriverio')

      const cases = [
        {
          runnerEnv: undefined,
          expectedNodeOptions: '--require dd-trace/ci/init',
        },
        {
          runnerEnv: { NODE_OPTIONS: '--require dd-trace/ci/init-custom' },
          expectedNodeOptions: '--require dd-trace/ci/init --require dd-trace/ci/init-custom',
        },
        {
          runnerEnv: { NODE_OPTIONS: '--no-warnings --require dd-trace/ci/init' },
          expectedNodeOptions: '--no-warnings --require dd-trace/ci/init',
        },
      ]

      for (const { runnerEnv, expectedNodeOptions } of cases) {
        const localRunner = {
          config: {
            framework: 'mocha',
            runnerEnv,
          },
        }
        const runContext = {
          self: localRunner,
          arguments: [{ specs: [] }],
        }

        tracingChannel('orchestrion:@wdio/local-runner:LocalRunner_run').start.publish(runContext)

        assert.deepStrictEqual(localRunner.config.runnerEnv, {
          NODE_OPTIONS: expectedNodeOptions,
          MOCHA_WORKER_ID: 'webdriverio',
          [WEBDRIVERIO_WORKER_ENV]: 'true',
        })
      }
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      if (originalNodeOptions === undefined) {
        delete process.env.NODE_OPTIONS
      } else {
        process.env.NODE_OPTIONS = originalNodeOptions
      }
    }
  })

  it('does not send Mocha worker messages over disconnected IPC', async () => {
    await execFileAsync(process.execPath, [disconnectedWorkerFixturePath])
  })

  it('waits for worker payloads before completing Mocha', async () => {
    await execFileAsync(process.execPath, [delayedWorkerFixturePath])
  })

  it('does not track WebdriverIO hook failures in regular Mocha workers', async () => {
    await execFileAsync(process.execPath, [regularMochaWorkerFixturePath])
  })

  it('configures the Mocha worker plugin with the WebdriverIO framework', () => {
    const plugin = new MochaPlugin({ _exporter: {} }, { testOptimization: {} })
    const logError = sinon.stub(log, 'error')
    plugin.configure({ enabled: true, tracing: {} })

    try {
      channel('ci:mocha:worker:configuration').publish({
        libraryConfig: {},
        repositoryRoot: process.cwd(),
        testFramework: 'webdriverio',
        testFrameworkAdapter: 'mocha',
      })

      assert.strictEqual(plugin.testFramework, 'webdriverio')
      assert.strictEqual(plugin.testFrameworkAdapter, 'mocha')

      const correlationContext = {}
      channel('ci:webdriverio:rum:page-navigate').publish(correlationContext)
      assert.strictEqual(correlationContext.isTestOptimizationRunner, true)
      assert.strictEqual(logError.calledWith('ci:webdriverio:rum:page-navigate: test span not found'), false)
    } finally {
      plugin.configure(false)
      logError.restore()
    }
  })

  for (const uploadError of [undefined, new Error('video upload failed')]) {
    it(`finishes and tags Jasmine video attempts after upload ${uploadError ? 'failure' : 'success'}`, () => {
      const clock = sinon.useFakeTimers({ now: 1_700_000_000_000 })
      const originalBrowser = globalThis.browser
      globalThis.browser = { takeScreenshot: () => PNG_SCREENSHOT }
      const recorder = { capture: sinon.spy(), finish: sinon.spy(), waitForCapture: callback => callback() }
      const createVideo = sinon.stub().returns(recorder)
      const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
        './webdriverio-video': createVideo,
        '../../dd-trace/src/config/helper': { getValueFromEnvSources: () => true },
      })
      const exporter = {
        canUploadTestVideos: () => true,
        canUploadTestScreenshots: () => true,
        uploadTestVideo: sinon.spy(),
        uploadTestScreenshot: sinon.spy(),
        flush: sinon.spy(),
      }
      const { plugin, spans } = createJasminePlugin({ isTestFailureVideosEnabled: true }, {
        Plugin,
        exporter,
        testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true, DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
      })
      const originalNow = Date.now
      Date.now = () => 0
      const file = path.join(process.cwd(), 'video.spec.js')
      const result = {
        ...createJasmineResult('video', file, 'failed'),
        failedExpectations: [{ message: 'failed' }],
      }
      try {
        reportJasmineSpecStarted(result, file)
        channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
          arguments: [result],
          self: { _specs: [file] },
        })
        sinon.assert.calledOnce(createVideo)
        sinon.assert.calledOnce(recorder.finish)
        assert.strictEqual(spans[0].context()._isFinished, false)
        channel('ci:mocha:worker:finish').publish({ onDone: () => {} })
        sinon.assert.notCalled(exporter.flush)
        const [failed, upload, complete] = recorder.finish.firstCall.args
        assert.strictEqual(failed, true)
        upload('/tmp/attempt.webm', 0, () => {})
        const options = exporter.uploadTestVideo.firstCall.args[0]
        assert.strictEqual(options.traceId, spans[0].context().toTraceId())
        assert.strictEqual(options.idempotencyKey, '1:webdriverio-failure-0.webm')
        assert.strictEqual(options.capturedAtMs, 1_700_000_000_000)
        complete(uploadError ? 'error' : 'uploaded')
        assert.strictEqual(spans[0].context()._isFinished, false)
        sinon.assert.notCalled(exporter.flush)
        const screenshotComplete = exporter.uploadTestScreenshot.firstCall.args[1]
        assert.strictEqual(exporter.uploadTestScreenshot.firstCall.args[0].capturedAtMs, 1_700_000_000_000)
        screenshotComplete(uploadError ? undefined : new Error('screenshot upload failed'))
        assert.strictEqual(spans[0].context()._isFinished, true)
        const tags = spans[0].context().getTags()
        assert.strictEqual(tags[TEST_FAILURE_VIDEO_UPLOADED], uploadError ? undefined : 'true')
        assert.strictEqual(tags[TEST_FAILURE_VIDEO_UPLOAD_ERROR], uploadError ? 'true' : undefined)
        assert.strictEqual(tags[TEST_FAILURE_SCREENSHOT_UPLOADED], uploadError ? 'true' : undefined)
        assert.strictEqual(tags[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], uploadError ? undefined : 'true')
        clock.tick(FINAL_FLUSH_TIMEOUT)
        sinon.assert.calledOnce(exporter.flush)
      } finally {
        // @ts-expect-error CiPlugin's type omits the base plugin's supported boolean configuration.
        plugin.configure(false)
        if (originalBrowser === undefined) delete globalThis.browser
        else globalThis.browser = originalBrowser
        Date.now = originalNow
        clock.restore()
      }
    })
  }

  for (const boundary of [
    'next test', 'retry', 'retry with replay', 'Mocha afterEach', 'Mocha afterEach with replay',
  ]) {
    it(`waits for the final video capture before ${boundary}, without waiting for upload`, async () => {
      const recorder = { capture: sinon.spy(), finish: sinon.spy(), waitForCapture: sinon.spy() }
      const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
        './webdriverio-video': () => recorder,
        '../../dd-trace/src/config/helper': { getValueFromEnvSources: () => true },
      })
      const { plugin, spans } = createJasminePlugin({ isTestFailureVideosEnabled: true }, {
        Plugin,
        exporter: { canUploadTestVideos: () => true },
        testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
      })
      const file = path.join(process.cwd(), 'video-capture-boundary.spec.js')
      const result = {
        ...createJasmineResult('first attempt', file, 'failed'),
        failedExpectations: [{ message: 'failed' }],
      }
      /** @type {(() => void)|undefined} */
      let finishReplay
      /** @type {Promise<void>} */
      const replayFinished = new Promise(resolve => { finishReplay = resolve })
      try {
        reportJasmineSpecStarted(result, file)
        let finishPromise
        if (boundary.startsWith('Mocha afterEach')) {
          class Runner extends MochaRunner {}
          patchFailedTestReplayHookUp(Runner)
          const runner = new Runner(new MochaSuite('video capture'))
          const test = new MochaTest('attempt', () => {})
          runner.test = test
          // @ts-expect-error Mocha omits its hook scheduler from its public types.
          const immediately = sinon.stub(MochaRunner, 'immediately').callsFake(callback => callback())
          try {
            const publishTestFinish = () => {
              channel('ci:mocha:test:finish').publish({ span: spans[0], status: 'fail' })
            }
            if (boundary === 'Mocha afterEach with replay') {
              Object.assign(test, {
                _ddDeferredHookEnd: { publishTestFinish, waitForHitProbePromise: replayFinished },
              })
            } else {
              publishTestFinish()
            }
            // @ts-expect-error The continuation hook we instrument is protected in Mocha's types.
            finishPromise = new Promise(resolve => runner.hookUp('afterEach', resolve))
          } finally {
            immediately.restore()
          }
        } else if (boundary === 'next test') {
          const context = { arguments: [result], self: { _specs: [file] }, result: undefined }
          channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish(context)
          finishPromise = context.result
        } else {
          const promises = { finishTestPromise: boundary === 'retry with replay' ? replayFinished : undefined }
          channel('ci:mocha:test:retry').publish({ span: spans[0], isFirstAttempt: true, promises })
          finishPromise = promises.finishTestPromise
        }
        assert.ok(finishPromise)
        const nextAttempt = finishPromise.then(() => {
          reportJasmineSpecStarted(createJasmineResult('next attempt', file, 'passed'), file)
        })
        await Promise.resolve()
        assert.strictEqual(spans.length, 1)
        if (boundary === 'Mocha afterEach with replay') {
          sinon.assert.notCalled(recorder.waitForCapture)
          assert.ok(finishReplay)
          finishReplay()
          await replayFinished
          await Promise.resolve()
        }
        sinon.assert.calledOnce(recorder.waitForCapture)
        recorder.waitForCapture.firstCall.args[0]()
        if (boundary === 'retry with replay') {
          await Promise.resolve()
          assert.strictEqual(spans.length, 1)
          assert.ok(finishReplay)
          finishReplay()
        }
        await nextAttempt
        assert.strictEqual(spans.length, 2)
        assert.strictEqual(spans[0].context()._isFinished, false)
        recorder.finish.firstCall.args[2]('uploaded')
        assert.strictEqual(spans[0].context()._isFinished, true)
      } finally {
        // @ts-expect-error CiPlugin's type omits the base plugin's supported boolean configuration.
        plugin.configure(false)
      }
    })
  }

  it('bounds queued video encoders and pending uploads at worker shutdown with replaced global timers', async () => {
    const clock = sinon.useFakeTimers()
    const originalBrowser = globalThis.browser
    globalThis.browser = Object.assign(new EventEmitter(), {
      capabilities: { unhandledPromptBehavior: 'ignore' },
      takeScreenshot: sinon.stub().resolves(PNG_SCREENSHOT),
    })
    const encoders = []
    const directories = []
    const spawn = sinon.spy(() => {
      const encoder = Object.assign(new EventEmitter(), {
        kill: sinon.stub().returns(true),
        unref: sinon.spy(),
      })
      encoders.push(encoder)
      return encoder
    })
    const createVideo = proxyquire('../../datadog-plugin-mocha/src/webdriverio-video', {
      'node:child_process': { spawn, spawnSync: () => ({ status: 0, stdout: ' V....D libvpx libvpx VP8\n' }) },
      'node:fs': {
        mkdtempSync: prefix => {
          const directory = fs.mkdtempSync(prefix)
          directories.push(directory)
          return directory
        },
      },
    })
    const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
      './webdriverio-video': createVideo,
      '../../dd-trace/src/config/helper': { getValueFromEnvSources: () => true },
    })
    const exporter = {
      canUploadTestVideos: () => true,
      uploadTestVideo: sinon.spy(),
      flush: sinon.spy(onDone => onDone()),
    }
    const { plugin, spans } = createJasminePlugin({ isTestFailureVideosEnabled: true }, {
      Plugin,
      exporter,
      testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
    })
    const onDone = sinon.spy()
    const fakeTimeout = sinon.stub(globalThis, 'setTimeout').throws(new Error('test replaced the global clock'))
    try {
      const file = path.join(process.cwd(), 'video-shutdown.spec.js')
      for (let attempt = 0; attempt < 5; attempt++) {
        const result = {
          ...createJasmineResult(`video-${attempt}`, file, 'failed'),
          failedExpectations: [{ message: 'failed' }],
        }
        reportJasmineSpecStarted(result, file)
        channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
          arguments: [result],
          self: { _specs: [file] },
        })
        await clock.tickAsync(0)
      }
      await clock.tickAsync(0)
      encoders[0].emit('close', 0)
      await clock.tickAsync(0)
      sinon.assert.calledOnce(exporter.uploadTestVideo)
      // Time spent running tests must not consume the final-flush deadline.
      await clock.tickAsync(10_000)
      channel('ci:mocha:worker:finish').publish({ onDone })
      await clock.tickAsync(FINAL_FLUSH_TIMEOUT - 1)
      sinon.assert.notCalled(exporter.flush)
      encoders[1].emit('close', 1)
      await clock.tickAsync(0)
      sinon.assert.calledThrice(spawn)
      await clock.tickAsync(1)
      sinon.assert.calledOnce(encoders[2].kill)
      sinon.assert.calledOnce(encoders[2].unref)
      sinon.assert.calledOnce(exporter.flush)
      sinon.assert.calledOnce(onDone)
      assert.ok(directories.every(directory => !fs.existsSync(directory)))
      assert.ok(spans.every(span => span.context()._isFinished))
      assert.ok(spans.every(span => span.context().getTags()[TEST_FAILURE_VIDEO_UPLOAD_ERROR] === 'true'))
      encoders[2].emit('close', 0)
      exporter.uploadTestVideo.firstCall.args[1]()
      await clock.tickAsync(FINAL_FLUSH_TIMEOUT)
      sinon.assert.calledThrice(spawn)
      sinon.assert.calledOnce(exporter.uploadTestVideo)
      sinon.assert.calledOnce(onDone)
      sinon.assert.notCalled(fakeTimeout)
    } finally {
      // @ts-expect-error CiPlugin's type omits the base plugin's supported boolean configuration.
      plugin.configure(false)
      if (originalBrowser === undefined) delete globalThis.browser
      else globalThis.browser = originalBrowser
      fakeTimeout.restore()
      clock.restore()
      for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('reports completed video flushes to the coordinator before releasing a reused worker', () => {
    const recorder = { capture: sinon.spy(), finish: sinon.spy(), waitForCapture: callback => callback() }
    const send = sinon.spy()
    const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
      './webdriverio-video': () => recorder,
      '../../datadog-instrumentations/src/mocha/webdriverio-protocol': { sendWebdriverioWorkerMessage: send },
      '../../dd-trace/src/config/helper': {
        getValueFromEnvSources: () => true,
        getEnvironmentVariable: name => name === WEBDRIVERIO_WORKER_ENV ? 'true' : undefined,
      },
    })
    const { plugin } = createJasminePlugin({ isTestFailureVideosEnabled: true }, {
      Plugin,
      exporter: { canUploadTestVideos: () => true, flush: callback => callback() },
      testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'video-flush.spec.js')
    const result = {
      ...createJasmineResult('failure', file, 'failed'),
      failedExpectations: [{ message: 'failed' }],
    }
    const onDone = sinon.spy()
    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result], self: { _specs: [file] },
      })
      channel('ci:mocha:worker:finish').publish({ onDone })
      sinon.assert.calledOnceWithExactly(send, { name: VIDEO_UPLOAD_FLUSH })
      sinon.assert.notCalled(onDone)
      recorder.finish.firstCall.args[2]('uploaded')
      sinon.assert.calledTwice(send)
      assert.deepStrictEqual(send.secondCall.args, [{ name: VIDEO_UPLOAD_FLUSH, content: { complete: true } }])
      sinon.assert.calledOnce(onDone)
      sinon.assert.callOrder(send, onDone)
    } finally {
      // @ts-expect-error CiPlugin's type omits the base plugin's supported boolean configuration.
      plugin.configure(false)
    }
  })

  it('shares the response dispatcher for screenshots and videos and releases it on disconnect', () => {
    const clock = sinon.useFakeTimers()
    const { requestWebdriverioScreenshotUpload, requestWebdriverioVideoUpload } = proxyquire(
      '../src/mocha/webdriverio-protocol', {}
    )
    const fakeTimeout = sinon.stub(globalThis, 'setTimeout').throws(new Error('test replaced the global clock'))
    const originalConnected = process.connected
    const originalSend = process.send
    const initialMessageListeners = process.listenerCount('message')
    const messages = []
    const screenshotDone = sinon.spy()
    const videoDone = sinon.spy()
    process.connected = true
    process.send = (message, onDone) => { messages.push(message); onDone(); return true }
    try {
      requestWebdriverioScreenshotUpload({}, screenshotDone)
      requestWebdriverioVideoUpload({}, videoDone)
      assert.strictEqual(process.listenerCount('message'), initialMessageListeners + 1)
      process.emit('message', { name: VIDEO_UPLOAD_RESPONSE, content: messages[1].args.content }, undefined)
      sinon.assert.calledOnceWithExactly(videoDone, undefined)
      sinon.assert.notCalled(screenshotDone)
      process.emit('disconnect')
      sinon.assert.calledOnce(screenshotDone)
      assert.match(screenshotDone.firstCall.args[0].message, /disconnected/)
      assert.strictEqual(process.listenerCount('message'), initialMessageListeners)
      requestWebdriverioVideoUpload({}, videoDone)
      clock.tick(VIDEO_UPLOAD_TIMEOUT_MS - 1)
      sinon.assert.calledOnce(videoDone)
      clock.tick(1)
      sinon.assert.calledTwice(videoDone)
      assert.match(videoDone.secondCall.args[0].message, /video upload timed out/)
      assert.strictEqual(process.listenerCount('message'), initialMessageListeners)
      sinon.assert.notCalled(fakeTimeout)
    } finally {
      process.emit('disconnect')
      if (originalConnected === undefined) Reflect.deleteProperty(process, 'connected')
      else process.connected = originalConnected
      if (originalSend === undefined) delete process.send
      else process.send = originalSend
      fakeTimeout.restore()
      clock.restore()
    }
  })

  it('catches synchronous process.send errors in sendWebdriverioWorkerMessage', () => {
    const { sendWebdriverioWorkerMessage } = proxyquire('../src/mocha/webdriverio-protocol', {})
    const originalConnected = process.connected
    const originalSend = process.send
    const ipcError = Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' })
    const onError = sinon.spy()
    const onDone = sinon.spy()

    process.connected = true
    process.send = sinon.stub().throws(ipcError)
    try {
      sendWebdriverioWorkerMessage({ origin: 'datadog', name: 'test' }, onError, onDone)
      sinon.assert.calledOnceWithExactly(onError, ipcError)
      sinon.assert.calledOnce(onDone)
    } finally {
      if (originalConnected === undefined) Reflect.deleteProperty(process, 'connected')
      else process.connected = originalConnected
      if (originalSend === undefined) delete process.send
      else process.send = originalSend
    }
  })

  it('bounds final video uploads per worker without aborting a running sibling', () => {
    const clock = sinon.useFakeTimers()
    const testFinishCh = channel('ci:mocha:test:finish')
    const videoUploadCh = channel('ci:webdriverio:video:upload')
    const uploads = []
    const onTestFinish = () => {}
    const onUpload = request => uploads.push(request)
    testFinishCh.subscribe(onTestFinish)
    videoUploadCh.subscribe(onUpload)
    try {
      require('../src/webdriverio')
      const runner = { config: { framework: 'mocha', rootDir: process.cwd() } }
      const first = createWorker()
      const second = createWorker()
      registerWorker(runner, first, 'first.spec.js')
      registerWorker(runner, second, 'second.spec.js')
      first.emit('message', { name: VIDEO_UPLOAD, content: { requestId: 'first' } })
      second.emit('message', { name: VIDEO_UPLOAD, content: { requestId: 'second' } })
      assert.strictEqual(uploads.length, 2)
      first.emit('message', { name: VIDEO_UPLOAD_FLUSH })
      clock.tick(FINAL_FLUSH_TIMEOUT - 1)
      assert.strictEqual(uploads[0].signal.aborted, false)
      clock.tick(1)
      assert.strictEqual(uploads[0].signal.aborted, true)
      assert.strictEqual(uploads[1].signal.aborted, false)
      assert.strictEqual(uploads[0].signal.reason.code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')
      first.emit('message', { name: VIDEO_UPLOAD, content: { requestId: 'late-encoder' } })
      assert.strictEqual(uploads[2].signal.aborted, true)
      second.emit('exit', { exitCode: 1 })
      assert.strictEqual(uploads[1].signal.aborted, true)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      videoUploadCh.unsubscribe(onUpload)
      clock.restore()
    }
  })

  it('allows the WebdriverIO screenshot IPC response to outlive the exporter upload deadline', () => {
    assert.strictEqual(SCREENSHOT_UPLOAD_TIMEOUT_MS, FINAL_FLUSH_TIMEOUT + 5000)
  })

  for (const boundary of [WORKER_READY, CONFIGURATION_REQUEST]) {
    for (const expires of [false, true]) {
      it(`resets video flush state across ${boundary} after expiry=${expires}`, () => {
        const clock = sinon.useFakeTimers()
        const finishCh = channel('ci:mocha:test:finish')
        const uploadCh = channel('ci:webdriverio:video:upload')
        const uploads = []
        const onFinish = () => {}
        const onUpload = request => uploads.push(request)
        finishCh.subscribe(onFinish)
        uploadCh.subscribe(onUpload)
        try {
          require('../src/webdriverio')
          const runner = { config: { framework: 'mocha', rootDir: process.cwd() } }
          const worker = createWorker()
          registerWorker(runner, worker, 'watch.spec.js')
          worker.emit('message', { name: VIDEO_UPLOAD, content: { requestId: 'first' } })
          worker.emit('message', { name: VIDEO_UPLOAD_FLUSH })
          if (expires) clock.tick(FINAL_FLUSH_TIMEOUT)
          else uploads[0].onDone()
          worker.emit('message', { name: VIDEO_UPLOAD_FLUSH, content: { complete: true } })
          assert.strictEqual(clock.countTimers(), 0)
          clock.tick(FINAL_FLUSH_TIMEOUT)
          assert.strictEqual(uploads[0].signal.aborted, true)
          worker.emit('message', { name: VIDEO_UPLOAD, content: { requestId: 'late-first' } })
          assert.strictEqual(uploads.at(-1).signal.aborted, true)
          worker.emit('message', { name: boundary, content: { requestId: 'next-run' } })
          assert.strictEqual(uploads[0].signal.aborted, true)
          worker.emit('message', { name: VIDEO_UPLOAD, content: { requestId: 'second' } })
          const second = uploads.at(-1)
          assert.notStrictEqual(second.signal, uploads[0].signal)
          assert.strictEqual(second.signal.aborted, false)
          worker.emit('message', { name: VIDEO_UPLOAD_FLUSH })
          // Finishing an old request must not cancel or clear the new run's deadline.
          if (expires) uploads[0].onDone()
          clock.tick(FINAL_FLUSH_TIMEOUT - 1)
          assert.strictEqual(second.signal.aborted, false)
          clock.tick(1)
          assert.strictEqual(second.signal.aborted, true)
          assert.strictEqual(second.signal.reason.code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')
          worker.emit('exit', { exitCode: 1 })
        } finally {
          finishCh.unsubscribe(onFinish)
          uploadCh.unsubscribe(onUpload)
          clock.restore()
        }
      })
    }
  }

  it('shares one response dispatcher across concurrent screenshot upload requests', () => {
    const originalConnected = process.connected
    const originalSend = process.send
    const initialDisconnectListeners = process.listenerCount('disconnect')
    const initialMessageListeners = process.listenerCount('message')
    const sentMessages = []
    const uploadCallbacks = Array.from({ length: 11 }, () => sinon.spy())
    process.connected = true
    process.send = (message, onDone) => {
      sentMessages.push(message)
      onDone()
    }

    try {
      for (const uploadCallback of uploadCallbacks) {
        requestWebdriverioScreenshotUpload({ screenshot: PNG_SCREENSHOT }, uploadCallback)
      }

      assert.strictEqual(process.listenerCount('message'), initialMessageListeners + 1)
      assert.strictEqual(process.listenerCount('disconnect'), initialDisconnectListeners + 1)
      assert.strictEqual(sentMessages.length, 11)

      for (const message of sentMessages) {
        process.emit('message', {
          name: SCREENSHOT_UPLOAD_RESPONSE,
          content: { requestId: message.args.content.requestId },
        })
      }

      for (const uploadCallback of uploadCallbacks) {
        sinon.assert.calledOnceWithExactly(uploadCallback, undefined)
      }
      assert.strictEqual(process.listenerCount('message'), initialMessageListeners)
      assert.strictEqual(process.listenerCount('disconnect'), initialDisconnectListeners)
    } finally {
      for (const message of sentMessages) {
        process.emit('message', {
          name: SCREENSHOT_UPLOAD_RESPONSE,
          content: { requestId: message.args.content.requestId },
        })
      }
      if (originalConnected === undefined) {
        delete process.connected
      } else {
        process.connected = originalConnected
      }
      if (originalSend === undefined) {
        delete process.send
      } else {
        process.send = originalSend
      }
    }
  })

  it('rejects malformed coordinator screenshot payloads before upload', () => {
    const exporter = {
      canUploadTestScreenshots: () => true,
      uploadTestScreenshot: sinon.spy(),
    }
    const plugin = new MochaPlugin({ _exporter: exporter }, { testOptimization: {} })
    const errors = []
    plugin.configure({ enabled: true, tracing: {} })

    try {
      for (const screenshot of [
        `${PNG_SCREENSHOT}!!!`,
        Buffer.from('not a PNG').toString('base64'),
      ]) {
        channel('ci:webdriverio:screenshot:upload').publish({
          capturedAtMs: Date.now(),
          idempotencyKey: '123:webdriverio-failure-0.png',
          onDone: error => errors.push(error),
          screenshot,
          traceId: '123',
        })
      }

      sinon.assert.notCalled(exporter.uploadTestScreenshot)
      assert.strictEqual(errors.length, 2)
      assert.match(errors[0].message, /invalid Base64 screenshot data/)
      assert.match(errors[1].message, /invalid PNG screenshot data/)
    } finally {
      plugin.configure(false)
    }
  })

  it('releases failed tests and worker shutdown when screenshot capture times out', () => {
    const originalBrowser = globalThis.browser
    const clock = sinon.useFakeTimers()
    const workerFinished = sinon.spy()
    const exporter = {
      canUploadTestScreenshots: () => true,
      flush: sinon.spy(callback => callback()),
      uploadTestScreenshot: sinon.spy(),
    }
    globalThis.browser = {
      takeScreenshot: sinon.stub().returns({ then () {} }),
    }
    const { plugin, spans } = createJasminePlugin({ isTestFailureScreenshotsEnabled: true }, {
      Plugin: proxyquire('../../datadog-plugin-mocha/src', {}),
      exporter,
      testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'failure-screenshot-timeout.spec.js')
    const result = {
      ...createJasmineResult('failure screenshot timeout', file, 'failed'),
      failedExpectations: [{ message: 'expected failure' }],
    }

    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish({
        result: 'failed',
        self: { id: result.id },
      })
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })
      channel('ci:mocha:worker:finish').publish({ onDone: workerFinished })

      clock.tick(29_999)
      assert.strictEqual(spans[0].context()._isFinished, false)
      sinon.assert.notCalled(exporter.flush)
      sinon.assert.notCalled(workerFinished)

      clock.tick(1)
      assert.strictEqual(spans[0].context()._isFinished, true)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOADED], undefined)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], 'true')
      sinon.assert.notCalled(exporter.uploadTestScreenshot)
      sinon.assert.calledOnce(exporter.flush)
      sinon.assert.calledOnce(workerFinished)
    } finally {
      plugin.configure(false)
      clock.restore()
      if (originalBrowser === undefined) {
        delete globalThis.browser
      } else {
        globalThis.browser = originalBrowser
      }
    }
  })

  it('waits for every WebdriverIO screenshot upload before finishing a failed Jasmine test', async () => {
    const originalBrowser = globalThis.browser
    const screenshot = PNG_SCREENSHOT
    const uploadCallbacks = []
    const exporter = {
      canUploadTestScreenshots: () => true,
      flush: sinon.spy(callback => callback()),
      uploadTestScreenshot: sinon.spy((options, callback) => uploadCallbacks.push(callback)),
    }
    globalThis.browser = {
      takeScreenshot: sinon.stub().resolves([screenshot, screenshot]),
    }
    const { plugin, spans } = createJasminePlugin({ isTestFailureScreenshotsEnabled: true }, {
      exporter,
      testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'failure-screenshot.spec.js')
    const result = {
      ...createJasmineResult('failure screenshot', file, 'failed'),
      failedExpectations: [{ message: 'expected failure' }],
    }

    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish({
        result: 'failed',
        self: { id: result.id },
      })
      const finishContext = {
        arguments: [result],
        self: { _specs: [file] },
      }
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish(finishContext)
      await Promise.resolve()
      await Promise.resolve()

      assert.strictEqual(finishContext.result, undefined)
      sinon.assert.calledOnce(globalThis.browser.takeScreenshot)
      sinon.assert.calledTwice(exporter.uploadTestScreenshot)
      assert.strictEqual(spans[0].context()._isFinished, false)
      for (const call of exporter.uploadTestScreenshot.getCalls()) {
        assert.deepStrictEqual(call.args[0].content, Buffer.from(PNG_SCREENSHOT, 'base64'))
        assert.strictEqual(call.args[0].traceId, spans[0].context().toTraceId())
      }

      const workerFinished = sinon.spy()
      channel('ci:mocha:worker:finish').publish({ onDone: workerFinished })
      sinon.assert.notCalled(exporter.flush)
      sinon.assert.notCalled(workerFinished)

      uploadCallbacks[0](null)
      assert.strictEqual(spans[0].context()._isFinished, false)
      uploadCallbacks[1](null)

      assert.strictEqual(spans[0].context()._isFinished, true)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOADED], 'true')
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], undefined)
      sinon.assert.calledOnce(exporter.flush)
      sinon.assert.calledOnce(workerFinished)
    } finally {
      plugin.configure(false)
      if (originalBrowser === undefined) {
        delete globalThis.browser
      } else {
        globalThis.browser = originalBrowser
      }
    }
  })

  it('prefers the registered WebdriverIO browser when global injection is disabled', async () => {
    const originalBrowser = globalThis.browser
    const originalWdioGlobals = globalThis._wdioGlobals
    const screenshot = PNG_SCREENSHOT
    const browser = {
      takeScreenshot: sinon.stub().resolves(screenshot),
    }
    const exporter = {
      canUploadTestScreenshots: () => true,
      uploadTestScreenshot: sinon.spy((_options, callback) => callback()),
    }
    globalThis.browser = {
      takeScreenshot: sinon.stub().rejects(new Error('not the WebdriverIO browser')),
    }
    globalThis._wdioGlobals = new Map([['browser', browser]])
    const { plugin, spans } = createJasminePlugin({ isTestFailureScreenshotsEnabled: true }, {
      exporter,
      testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'failure-screenshot-no-globals.spec.js')
    const result = {
      ...createJasmineResult('failure screenshot without globals', file, 'failed'),
      failedExpectations: [{ message: 'expected failure' }],
    }

    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish({
        result: 'failed',
        self: { id: result.id },
      })
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })
      await Promise.resolve()
      await Promise.resolve()

      sinon.assert.calledOnce(browser.takeScreenshot)
      sinon.assert.notCalled(globalThis.browser.takeScreenshot)
      sinon.assert.calledOnce(exporter.uploadTestScreenshot)
      assert.strictEqual(spans[0].context()._isFinished, true)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOADED], 'true')
    } finally {
      plugin.configure(false)
      globalThis._wdioGlobals = originalWdioGlobals
      if (originalBrowser === undefined) {
        delete globalThis.browser
      } else {
        globalThis.browser = originalBrowser
      }
    }
  })

  it('cleans up Failed Test Replay before a screenshot upload can overlap the next test', async () => {
    const originalBrowser = globalThis.browser
    const uploadCallbacks = []
    globalThis.browser = {
      takeScreenshot: sinon.stub().resolves(PNG_SCREENSHOT),
    }
    const exporter = {
      canUploadTestScreenshots: () => true,
      uploadTestScreenshot: (_options, callback) => uploadCallbacks.push(callback),
    }
    const { plugin } = createJasminePlugin({
      isDiEnabled: true,
      isTestFailureScreenshotsEnabled: true,
    }, {
      exporter,
      testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'failure-screenshot-replay-cleanup.spec.js')
    const result = {
      ...createJasmineResult('failure screenshot replay cleanup', file, 'failed'),
      failedExpectations: [{ message: 'expected failure' }],
    }
    const firstProbe = { file, line: 1 }
    const secondProbe = { file, line: 2 }
    plugin.di = {}
    plugin.runningTestProbe = firstProbe
    const cancelDiBreakpointHitWait = sinon.stub(plugin, 'cancelDiBreakpointHitWait')
    const removeDiProbe = sinon.stub(plugin, 'removeDiProbe')

    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish({
        result: 'failed',
        self: { id: result.id },
      })
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })

      sinon.assert.calledOnce(cancelDiBreakpointHitWait)
      sinon.assert.calledOnceWithExactly(removeDiProbe, firstProbe)
      assert.strictEqual(plugin.runningTestProbe, null)

      plugin.runningTestProbe = secondProbe
      await Promise.resolve()
      uploadCallbacks[0]()

      sinon.assert.calledOnce(cancelDiBreakpointHitWait)
      sinon.assert.calledOnce(removeDiProbe)
      assert.strictEqual(plugin.runningTestProbe, secondProbe)
    } finally {
      plugin.configure(false)
      if (originalBrowser === undefined) {
        delete globalThis.browser
      } else {
        globalThis.browser = originalBrowser
      }
    }
  })

  it('tags a failed Jasmine test when its WebdriverIO screenshot upload fails', async () => {
    const originalBrowser = globalThis.browser
    const exporter = {
      canUploadTestScreenshots: () => true,
      uploadTestScreenshot: sinon.spy((_options, callback) => callback(new Error('upload failed'))),
    }
    globalThis.browser = {
      takeScreenshot: sinon.stub().resolves(PNG_SCREENSHOT),
    }
    const { plugin, spans } = createJasminePlugin({ isTestFailureScreenshotsEnabled: true }, {
      exporter,
      testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'failure-screenshot-error.spec.js')
    const result = {
      ...createJasmineResult('failure screenshot error', file, 'failed'),
      failedExpectations: [{ message: 'expected failure' }],
    }

    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish({
        result: 'failed',
        self: { id: result.id },
      })
      const finishContext = {
        arguments: [result],
        self: { _specs: [file] },
      }
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish(finishContext)
      await finishContext.result

      sinon.assert.calledOnce(exporter.uploadTestScreenshot)
      assert.strictEqual(spans[0].context()._isFinished, true)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOADED], undefined)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], 'true')
    } finally {
      plugin.configure(false)
      if (originalBrowser === undefined) {
        delete globalThis.browser
      } else {
        globalThis.browser = originalBrowser
      }
    }
  })

  it('tags malformed WebdriverIO screenshot data as an upload error', async () => {
    const originalBrowser = globalThis.browser
    const exporter = {
      canUploadTestScreenshots: () => true,
      uploadTestScreenshot: sinon.spy(),
    }
    globalThis.browser = {
      takeScreenshot: sinon.stub().resolves(`${PNG_SCREENSHOT}!!!`),
    }
    const { plugin, spans } = createJasminePlugin({ isTestFailureScreenshotsEnabled: true }, {
      exporter,
      testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'failure-screenshot-invalid-data.spec.js')
    const result = {
      ...createJasmineResult('failure screenshot invalid data', file, 'failed'),
      failedExpectations: [{ message: 'expected failure' }],
    }

    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish({
        result: 'failed',
        self: { id: result.id },
      })
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })
      await Promise.resolve()
      await Promise.resolve()

      sinon.assert.notCalled(exporter.uploadTestScreenshot)
      assert.strictEqual(spans[0].context()._isFinished, true)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOADED], undefined)
      assert.strictEqual(spans[0].context().getTags()[TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR], 'true')
    } finally {
      plugin.configure(false)
      if (originalBrowser === undefined) {
        delete globalThis.browser
      } else {
        globalThis.browser = originalBrowser
      }
    }
  })

  it('falls back to ATR when the Jasmine EFD retry policy has no retries', () => {
    const { plugin } = createJasminePlugin({
      earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy(),
      flakyTestRetriesCount: 1,
      isEarlyFlakeDetectionEnabled: true,
      isFlakyTestRetriesEnabled: true,
      isKnownTestsEnabled: true,
      knownTests: { mocha: {} },
    })
    const file = path.join(process.cwd(), 'zero-efd-retries.spec.js')
    const result = createJasmineResult('zero EFD retries', file, 'failed')

    try {
      reportJasmineSpecStarted(result, file)

      const test = plugin._webdriverioJasmineState.tests.get(result.id)
      assert.strictEqual(test.isEarlyFlakeDetection, false)
      assert.strictEqual(test.isAtr, true)
      assert.strictEqual(test.retryCount, 1)
    } finally {
      plugin.configure(false)
    }
  })

  it('uses repository-relative paths for impacted Jasmine tests', () => {
    const sourceRoot = path.join(process.cwd(), 'packages', 'browser-tests')
    const file = path.join(sourceRoot, 'impacted.spec.js')
    const { plugin } = createJasminePlugin({
      isImpactedTestsEnabled: true,
      modifiedFiles: {
        'packages/browser-tests/impacted.spec.js': [1],
      },
    })
    const result = createJasmineResult('impacted test', file, 'passed')

    try {
      plugin.sourceRoot = sourceRoot
      reportJasmineSpecStarted(result, file)

      const test = plugin._webdriverioJasmineState.tests.get(result.id)
      assert.strictEqual(test.isModified, true)
    } finally {
      plugin.configure(false)
    }
  })

  it('starts managed Jasmine retry spans after retry setup settles', async () => {
    const retryCh = channel('ci:mocha:test:retry')
    const { plugin, spans } = createJasminePlugin({
      flakyTestRetriesCount: 1,
      isFlakyTestRetriesEnabled: true,
    })
    const file = path.join(process.cwd(), 'managed-retry.spec.js')
    const result = createJasmineResult('managed-retry', file, 'failed')
    let finishRetrySetup
    const retrySetup = new Promise(resolve => {
      finishRetrySetup = resolve
    })
    const onRetry = ({ promises }) => {
      promises.setProbePromise = retrySetup
    }
    const onComplete = sinon.spy()
    const spec = {
      execute: sinon.spy(),
      id: result.id,
      queueableFn: { fn () {} },
      reset: sinon.spy(),
    }
    const executeContext = {
      arguments: [() => {}, onComplete, true, {}],
      self: spec,
    }

    retryCh.subscribe(onRetry)
    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_execute:start').runStores(executeContext, () => {})

      const attemptContext = { result: 'failed', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)
      assert.strictEqual(attemptContext.result, 'passed')

      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [{
          ...result,
          failedExpectations: [{ message: 'managed retry failure' }],
        }],
        self: { _specs: [file] },
      })
      executeContext.arguments[1]()

      assert.strictEqual(spans.length, 1)
      assert.strictEqual(spec.execute.callCount, 0)

      finishRetrySetup()
      await retrySetup
      await Promise.resolve()

      assert.strictEqual(spans.length, 2)
      assert.strictEqual(spec.execute.callCount, 1)
      assert.strictEqual(onComplete.callCount, 0)
    } finally {
      retryCh.unsubscribe(onRetry)
      plugin.configure(false)
    }
  })

  it('starts managed Jasmine retries while screenshot uploads are pending', async () => {
    const originalBrowser = globalThis.browser
    const uploadCallbacks = []
    globalThis.browser = {
      takeScreenshot: sinon.stub().resolves(PNG_SCREENSHOT),
    }
    const exporter = {
      canUploadTestScreenshots: () => true,
      uploadTestScreenshot: (_options, callback) => uploadCallbacks.push(callback),
    }
    const { plugin, spans } = createJasminePlugin({
      flakyTestRetriesCount: 1,
      isFlakyTestRetriesEnabled: true,
      isTestFailureScreenshotsEnabled: true,
    }, {
      exporter,
      testOptimization: { DD_TEST_FAILURE_SCREENSHOTS_ENABLED: true },
    })
    const file = path.join(process.cwd(), 'retry-with-screenshot-upload.spec.js')
    const result = createJasmineResult('retry with screenshot upload', file, 'failed')
    const onComplete = sinon.spy()
    const spec = {
      execute: sinon.spy(),
      id: result.id,
      queueableFn: { fn () {} },
      reset: sinon.spy(),
    }
    const executeContext = {
      arguments: [() => {}, onComplete, true, {}],
      self: spec,
    }

    try {
      reportJasmineSpecStarted(result, file)
      channel('tracing:orchestrion:jasmine-core:Spec_execute:start').runStores(executeContext, () => {})

      const attemptContext = { result: 'failed', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [{
          ...result,
          failedExpectations: [{ message: 'managed retry failure' }],
        }],
        self: { _specs: [file] },
      })
      await Promise.resolve()
      executeContext.arguments[1]()

      assert.strictEqual(uploadCallbacks.length, 1)
      assert.strictEqual(spans.length, 2)
      assert.strictEqual(spec.execute.callCount, 1)
      assert.strictEqual(spans[0].context()._isFinished, false)

      uploadCallbacks[0]()

      assert.strictEqual(spans[0].context()._isFinished, true)
      assert.strictEqual(plugin.activeTestSpan, spans[1])
      sinon.assert.notCalled(onComplete)
    } finally {
      plugin.configure(false)
      if (originalBrowser === undefined) {
        delete globalThis.browser
      } else {
        globalThis.browser = originalBrowser
      }
    }
  })

  it('finishes Failed Test Replay before the next Jasmine spec starts', async () => {
    const source = fs.readFileSync(jasmineFixturePath, 'utf8')
    const rewrittenSource = rewriter.rewrite(source, jasmineFixtureModulePath, 'module')
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-jasmine-reporter-'))
    const outputPath = path.join(outputDirectory, 'index.mjs')
    const { plugin, spans } = createJasminePlugin({})
    const file = path.join(process.cwd(), 'failed-test-replay.spec.js')
    const firstResult = createJasmineResult('captures a replay', file, 'failed')
    const secondResult = createJasmineResult('runs after the replay', file, 'passed')
    let finishReplay
    const replayFinished = new Promise(resolve => {
      finishReplay = resolve
    })

    sinon.stub(plugin, 'waitForDiBreakpointHits').returns(replayFinished)
    fs.writeFileSync(outputPath, rewrittenSource)

    try {
      const { JasmineReporter } = await import(pathToFileURL(outputPath))
      const reporter = new JasmineReporter([file])
      reportJasmineSpecStarted(firstResult, file)
      plugin._webdriverioJasmineState.tests.get(firstResult.id)._ddShouldWaitForHitProbe = true

      const reportFirstSpec = Promise.resolve(reporter.specDone(firstResult)).then(() => {
        reportJasmineSpecStarted(secondResult, file)
      })
      await Promise.resolve()

      assert.strictEqual(spans.length, 1)

      finishReplay()
      await reportFirstSpec

      assert.strictEqual(spans.length, 2)
      assert.strictEqual(plugin.activeTestSpan, spans[1])
    } finally {
      plugin.configure(false)
    }
  })

  for (const scenario of [
    { name: 'beforeEach', before: true },
    { name: 'beforeEach without teardown', before: true, noTeardown: true },
    { name: 'inner afterEach', inner: true },
    { name: 'cascading hook failures', before: true, inner: true, outer: true, root: true },
    { name: 'root afterEach', root: true },
    { name: 'cancelled native retry', retry: true, inner: true },
  ]) {
    for (const videos of scenario.retry ? [true] : [false, true]) {
      it(`finishes ${scenario.name} after remaining teardown when videos=${videos}`, async () => {
        const { stdout } = await execFileAsync(process.execPath, [
          path.join(__dirname, 'fixtures', 'webdriverio-mocha-hook-failure.js'),
          JSON.stringify(scenario),
          String(videos),
        ])
        const { events, failures, finishes } = JSON.parse(stdout)
        assert.strictEqual(failures, scenario.name === 'cascading hook failures' ? 4 : 1)
        assert.strictEqual(finishes.length, 1)
        assert.strictEqual(finishes[0].status, 'fail')
        assert.strictEqual(finishes[0].finalStatus, 'fail')
        const expected = ['setup', ...(!scenario.before ? ['body'] : []),
          ...(!scenario.noTeardown ? ['inner', 'outer', 'root'] : [])]
        const finishIndex = videos
          ? expected.length
          : expected.indexOf(scenario.before ? 'setup' : scenario.inner ? 'inner' : 'root') + 1
        expected.splice(finishIndex, 0, 'finish')
        if (videos) expected.push('capture', 'captured')
        assert.deepStrictEqual(events, expected)
      })
    }
  }

  for (const videos of [false, true]) {
    it(`publishes native retries after teardown when videos=${videos}`, async () => {
      const events = []
      class Runner extends MochaRunner {}
      patchFailedTestReplayHookUp(Runner)
      const suite = new MochaSuite('native video retry', new MochaContext())
      suite.retries(1)
      const test = new MochaTest('attempt', function () {
        events.push(`test ${this.test.currentRetry()}`)
        if (this.test.currentRetry() === 0) throw new Error('retry me')
      })
      test.file = __filename
      suite.addTest(test)
      suite.afterEach('teardown', async function () {
        events.push('teardown start')
        await Promise.resolve()
        events.push('teardown end')
      })
      const runner = new Runner(suite)
      runner.on('test', getOnTestHandler(false))
      runner.on('retry', getOnTestRetryHandler({ isTestFailureVideosEnabled: videos }))
      const retryCh = channel('ci:mocha:test:retry')
      const onRetry = () => events.push('publish retry')
      retryCh.subscribe(onRetry)
      try {
        const failures = await new Promise(resolve => runner.run(resolve))
        assert.strictEqual(failures, 0)
        assert.deepStrictEqual(events, videos
          ? ['test 0', 'teardown start', 'teardown end', 'publish retry', 'test 1', 'teardown start', 'teardown end']
          : ['test 0', 'publish retry', 'teardown start', 'teardown end', 'test 1', 'teardown start', 'teardown end'])
      } finally {
        retryCh.unsubscribe(onRetry)
      }
    })
  }

  for (const boundary of ['shutdown', 'the next test']) {
    for (const status of ['fail', 'pass']) {
      for (const replay of ['success', 'rejection', 'timeout']) {
        it(`finishes a terminal Mocha retry video before ${boundary} (${status}, replay=${replay})`, async () => {
          const clock = sinon.useFakeTimers()
          const recorders = []
          const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
            './webdriverio-video': () => {
              const recorder = {
                capture: sinon.spy(),
                finish: sinon.spy((failed, upload, done) => done(failed ? 'uploaded' : undefined)),
                waitForCapture: callback => callback(),
              }
              recorders.push(recorder)
              return recorder
            },
            '../../dd-trace/src/config/helper': { getValueFromEnvSources: () => true },
          })
          const config = { isTestFailureVideosEnabled: true, earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy() }
          const exporter = { canUploadTestVideos: () => true, flush: sinon.spy(onDone => onDone()) }
          const { plugin, spans } = createJasminePlugin(config, {
            Plugin, exporter, testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
          })
          let resolveReplay
          let rejectReplay
          /** @type {Promise<void>} */
          const replayPromise = new Promise((resolve, reject) => {
            resolveReplay = resolve
            rejectReplay = reject
          })
          const diWaitCh = channel('ci:mocha:test:di:wait')
          const onDiWait = ({ promises }) => {
            promises.hitBreakpointPromise = replayPromise
          }
          const retryCh = channel('ci:mocha:test:retry')
          const onRetry = ({ test }) => { test._ddShouldWaitForHitProbe = true }
          class Runner extends MochaRunner {}
          patchFailedTestReplayHookUp(Runner)
          const suite = new MochaSuite('terminal video retry', new MochaContext())
          suite.retries(1)
          const test = new MochaTest('attempt', function () {
            if (this.test.currentRetry() === 0 || status === 'fail') throw new Error('retry me')
          })
          test.file = __filename
          suite.addTest(test)
          if (boundary === 'the next test') {
            const next = new MochaTest('next test', () => {})
            next.file = __filename
            suite.addTest(next)
          }
          const runner = new Runner(suite)
          runner.on('test', getOnTestHandler(false))
          runner.on('test end', getOnTestEndHandler(config))
          runner.on('fail', getOnFailHandler(false, config))
          runner.on('retry', getOnTestRetryHandler(config))
          const completed = sinon.spy()
          // Drive the real runner synchronously so shutdown deterministically races the blocked DI wait.
          // @ts-expect-error Mocha omits its hook scheduler from its public types.
          const immediately = sinon.stub(MochaRunner, 'immediately').callsFake(callback => callback())
          diWaitCh.subscribe(onDiWait)
          retryCh.subscribe(onRetry)
          try {
            runner.run(() => channel('ci:mocha:worker:finish').publish({ onDone: completed }))
            await clock.tickAsync(0)
            assert.strictEqual(recorders.length, 2)
            sinon.assert.notCalled(recorders[1].finish)
            sinon.assert.notCalled(completed)
            if (replay === 'rejection') rejectReplay(new Error('DI unavailable'))
            else if (replay === 'timeout') {
              setTimeout(resolveReplay, 2000)
              await clock.tickAsync(1999)
              sinon.assert.notCalled(completed)
              await clock.tickAsync(1)
            } else resolveReplay()
            await clock.tickAsync(0)
            sinon.assert.calledOnce(recorders[1].finish)
            assert.strictEqual(recorders[1].finish.firstCall.args[0], status === 'fail')
            assert.strictEqual(spans[1].context().getTags()[TEST_STATUS], status)
            assert.strictEqual(spans[1].context()._isFinished, true)
            assert.strictEqual(recorders.length, boundary === 'the next test' ? 3 : 2)
            sinon.assert.calledOnce(completed)
          } finally {
            resolveReplay()
            await clock.tickAsync(0)
            immediately.restore()
            runner.dispose()
            diWaitCh.unsubscribe(onDiWait)
            retryCh.unsubscribe(onRetry)
            plugin.configure(false)
            clock.restore()
          }
        })
      }
    }
  }

  for (const capturePending of [false, true]) {
    for (const completion of ['capture', 'capture timeout', 'replay rejection']) {
      it(`waits for Jasmine video after replay with capture pending=${capturePending} (${completion})`, async () => {
        const clock = sinon.useFakeTimers()
        const originalBrowser = globalThis.browser
        const browser = Object.assign(new EventEmitter(), {
          capabilities: { unhandledPromptBehavior: 'ignore' },
          takeScreenshot: sinon.stub().resolves(PNG_SCREENSHOT),
        })
        globalThis.browser = browser
        const directories = []
        const recorders = []
        const createVideo = proxyquire('../../datadog-plugin-mocha/src/webdriverio-video', {
          'node:child_process': {
            spawnSync: () => ({ status: 0, stdout: ' V....D libvpx libvpx VP8\n' }),
            spawn: () => {
              const encoder = new EventEmitter()
              queueMicrotask(() => encoder.emit('close', 0))
              return encoder
            },
          },
          'node:fs': {
            mkdtempSync: prefix => {
              const directory = fs.mkdtempSync(prefix)
              directories.push(directory)
              return directory
            },
          },
        })
        const Plugin = proxyquire('../../datadog-plugin-mocha/src', {
          './webdriverio-video': browser => {
            const recorder = createVideo(browser)
            recorders.push(recorder)
            return recorder
          },
          '../../dd-trace/src/config/helper': { getValueFromEnvSources: () => true },
        })
        const exporter = { canUploadTestVideos: () => true, uploadTestVideo: sinon.spy() }
        const { plugin, spans } = createJasminePlugin({ isTestFailureVideosEnabled: true }, {
          Plugin,
          exporter,
          testOptimization: { DD_TEST_FAILURE_VIDEOS_ENABLED: true },
        })
        const source = fs.readFileSync(jasmineFixturePath, 'utf8')
        const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-webdriverio-jasmine-video-replay-'))
        const outputPath = path.join(outputDirectory, 'index.mjs')
        fs.writeFileSync(outputPath, rewriter.rewrite(source, jasmineFixtureModulePath, 'module'))
        const file = path.join(process.cwd(), 'video-replay.spec.js')
        const result = createJasmineResult('captures a replay and video', file, 'failed')
        let finishReplay
        const replayFinished = new Promise((resolve, reject) => {
          finishReplay = completion === 'replay rejection' ? () => reject(new Error('replay failed')) : resolve
        })
        sinon.stub(plugin, 'waitForDiBreakpointHits').returns(replayFinished)
        let finishCapture
        const captureFinished = new Promise(resolve => { finishCapture = () => resolve(PNG_SCREENSHOT) })
        try {
          const { JasmineReporter } = await import(pathToFileURL(outputPath))
          const reporter = new JasmineReporter([file])
          reportJasmineSpecStarted(result, file)
          await clock.tickAsync(0)
          browser.takeScreenshot.returns(captureFinished)
          if (capturePending) browser.emit('result', { command: 'elementClick' })
          plugin._webdriverioJasmineState.tests.get(result.id)._ddShouldWaitForHitProbe = true
          const nextTest = sinon.spy(reportedResult => {
            assert.strictEqual(reportedResult, result)
            reportJasmineSpecStarted(createJasmineResult('next test', file, 'passed'), file)
          })
          const reported = reporter.specDone(result).then(nextTest)
          await clock.tickAsync(0)
          sinon.assert.notCalled(nextTest)

          finishReplay()
          await clock.tickAsync(0)
          sinon.assert.notCalled(nextTest)
          sinon.assert.calledTwice(browser.takeScreenshot)
          if (completion === 'capture timeout') {
            await clock.tickAsync(4999)
            sinon.assert.notCalled(nextTest)
            await clock.tickAsync(1)
          } else {
            finishCapture()
            await clock.tickAsync(0)
          }
          sinon.assert.calledOnce(nextTest)
          await reported
          sinon.assert.calledOnce(exporter.uploadTestVideo)
          const frames = fs.readdirSync(directories[0]).filter(file => file.endsWith('.png'))
          assert.strictEqual(frames.length, completion === 'capture timeout' ? 1 : capturePending ? 3 : 2)
          assert.strictEqual(spans.length, 2)
          assert.strictEqual(spans[0].context()._isFinished, false)
          exporter.uploadTestVideo.firstCall.args[1]()
          assert.strictEqual(spans[0].context()._isFinished, true)
        } finally {
          for (const recorder of recorders) {
            recorder.finish(false, () => {}, () => {})
            recorder.cancel()
          }
          // @ts-expect-error CiPlugin's type omits the base plugin's supported boolean configuration.
          plugin.configure(false)
          if (originalBrowser === undefined) delete globalThis.browser
          else globalThis.browser = originalBrowser
          clock.restore()
          for (const directory of [...directories, outputDirectory]) {
            fs.rmSync(directory, { recursive: true, force: true })
          }
        }
      })
    }
  }

  it('installs Failed Test Replay on the first Jasmine failure after a passing attempt', () => {
    const { plugin } = createJasminePlugin({
      earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy({ '5s': 2 }),
      isDiEnabled: true,
      isEarlyFlakeDetectionEnabled: true,
      isKnownTestsEnabled: true,
      knownTests: { mocha: {} },
    })
    const file = path.join(process.cwd(), 'delayed-failure.spec.js')
    const result = createJasmineResult('delayed failure', file, 'failed')
    result.failedExpectations = [{ message: 'delayed failure' }]
    const addDiProbe = sinon.stub(plugin, 'addDiProbe').returns({
      file,
      line: 1,
      setProbePromise: Promise.resolve(),
      stackIndex: 0,
    })
    sinon.stub(plugin, 'prepareDiBreakpointHitWait')
    plugin.di = {}

    try {
      reportJasmineSpecStarted(result, file)
      const test = plugin._webdriverioJasmineState.tests.get(result.id)
      test.attempt = 1
      test.statuses.push('pass')
      test.willRetry = true

      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })

      assert.strictEqual(addDiProbe.callCount, 1)
      assert.strictEqual(test.hasFailedAttempt, true)
    } finally {
      plugin.configure(false)
    }
  })

  it('preserves active RUM browser metadata when an inactive browser reports later', () => {
    const { plugin, spans } = createJasminePlugin({})
    const file = path.join(process.cwd(), 'multiple-browsers.spec.js')
    const result = createJasmineResult('multiple browsers', file, 'passed')
    const correlationCh = channel('ci:webdriverio:rum:page-navigate')

    try {
      reportJasmineSpecStarted(result, file)
      storage('legacy').run({ span: spans[0] }, () => {
        correlationCh.publish({
          browserName: 'chrome',
          browserVersion: '123',
          isRumActive: true,
        })
        correlationCh.publish({
          browserName: 'firefox',
          browserVersion: '122',
          isRumActive: false,
        })
      })

      assert.strictEqual(spans[0].context().getTag(TEST_IS_RUM_ACTIVE), 'true')
      assert.strictEqual(spans[0].context().getTag(TEST_BROWSER_NAME), 'chrome')
      assert.strictEqual(spans[0].context().getTag(TEST_BROWSER_VERSION), '123')
    } finally {
      plugin.configure(false)
    }
  })

  it('starts native WebdriverIO retry spans without stopping the active RUM session', async () => {
    const retryCh = channel('ci:mocha:test:retry')
    const { plugin, spans } = createJasminePlugin({})
    const file = path.join(process.cwd(), 'native-retry.spec.js')
    const result = createJasmineResult('native-retry', file, 'failed')
    const retries = { attempts: 0, limit: 1 }
    const correlations = []
    const rumTagsAtRetry = []
    let finishRetrySetup
    const retrySetup = new Promise(resolve => {
      finishRetrySetup = resolve
    })
    const onRetry = ({ promises, test }) => {
      rumTagsAtRetry.push(test.span.context().getTag(TEST_IS_RUM_ACTIVE))
      promises.setProbePromise = retrySetup
    }

    retryCh.subscribe(onRetry)
    try {
      reportJasmineSpecStarted(result, file)
      const wrapperContext = {
        arguments: [undefined, 'Test', { specFn () {} }, undefined, undefined, undefined, 1],
      }
      const executeAsyncContext = { arguments: [undefined, retries] }
      channel('tracing:orchestrion:@wdio/utils:testFrameworkFnWrapper:start').runStores(wrapperContext, () => {
        channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores(executeAsyncContext, () => {})
      })
      executeAsyncContext.rumRetryCallback = async function (testExecutionId) {
        correlations.push({ spanCount: spans.length, testExecutionId })
        await Promise.resolve()
        return {
          browserName: 'chrome',
          browserVersion: '123',
          isRumActive: true,
        }
      }

      const retryPromise = executeAsyncContext.retryCallback(new Error('native retry failure'))
      assert.strictEqual(spans.length, 1)

      finishRetrySetup()
      await retryPromise

      assert.strictEqual(spans.length, 2)
      assert.deepStrictEqual(correlations, [
        { spanCount: 1, testExecutionId: undefined },
        { spanCount: 2, testExecutionId: '2' },
      ])
      assert.deepStrictEqual(rumTagsAtRetry, ['true'])
      assert.strictEqual(spans[0].context().getTag(TEST_IS_RUM_ACTIVE), 'true')
      assert.strictEqual(spans[1].context().getTag(TEST_IS_RUM_ACTIVE), 'true')
      assert.strictEqual(spans[1].context().getTag(TEST_BROWSER_NAME), 'chrome')
      assert.strictEqual(spans[1].context().getTag(TEST_BROWSER_VERSION), '123')

      retryCh.unsubscribe(onRetry)
      await executeAsyncContext.retryCallback(new Error('immediate native retry failure'))
      assert.strictEqual(spans.length, 3)
      assert.deepStrictEqual(correlations.slice(2), [
        { spanCount: 2, testExecutionId: undefined },
        { spanCount: 3, testExecutionId: '3' },
      ])
      assert.strictEqual(spans[2].context().getTag(TEST_IS_RUM_ACTIVE), 'true')
      assert.strictEqual(spans[2].context().getTag(TEST_BROWSER_NAME), 'chrome')
      assert.strictEqual(spans[2].context().getTag(TEST_BROWSER_VERSION), '123')
    } finally {
      retryCh.unsubscribe(onRetry)
      plugin.configure(false)
    }
  })

  it('does not mark a native WebdriverIO retry RUM-active without an active RUM browser', async () => {
    const { plugin, spans } = createJasminePlugin({})
    const file = path.join(process.cwd(), 'native-retry-without-rum.spec.js')
    const result = createJasmineResult('native-retry-without-rum', file, 'failed')
    const retries = { attempts: 0, limit: 1 }

    try {
      reportJasmineSpecStarted(result, file)
      const wrapperContext = {
        arguments: [undefined, 'Test', { specFn () {} }, undefined, undefined, undefined, 1],
      }
      const executeAsyncContext = { arguments: [undefined, retries] }
      channel('tracing:orchestrion:@wdio/utils:testFrameworkFnWrapper:start').runStores(wrapperContext, () => {
        channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores(executeAsyncContext, () => {})
      })
      const retryRumBrowsers = sinon.stub().resolves({ isRumActive: false })
      executeAsyncContext.rumRetryCallback = retryRumBrowsers

      await executeAsyncContext.retryCallback(new Error('native retry without RUM'))

      assert.strictEqual(spans.length, 2)
      assert.deepStrictEqual(retryRumBrowsers.args, [[], ['2']])
      assert.strictEqual(spans[1].context().getTag(TEST_IS_RUM_ACTIVE), undefined)
    } finally {
      plugin.configure(false)
    }
  })

  it('does not apply ATR to Jasmine hook failures', () => {
    const { plugin, spans } = createJasminePlugin({
      flakyTestRetriesCount: 1,
      isFlakyTestRetriesEnabled: true,
    })
    const file = path.join(process.cwd(), 'hook-failure.spec.js')
    const result = createJasmineResult('hook-failure', file, 'failed')
    const spec = { id: result.id }

    try {
      reportJasmineSpecStarted(result, file)
      const wrapperContext = {
        arguments: [undefined, 'Hook', { specFn () {} }, undefined, undefined, undefined, 1],
      }
      channel('tracing:orchestrion:@wdio/utils:testFrameworkFnWrapper:start').runStores(wrapperContext, () => {
        channel('tracing:orchestrion:@wdio/utils:executeAsync:error').publish({})
      })

      const attemptContext = { result: 'failed', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })

      assert.strictEqual(attemptContext.result, 'failed')
      assert.strictEqual(spans.length, 1)
      assert.strictEqual(plugin._webdriverioJasmineState.tests.size, 0)
    } finally {
      plugin.configure(false)
    }
  })

  it('does not apply ATR to expectation-based Jasmine hook failures', () => {
    const { plugin, spans } = createJasminePlugin({
      flakyTestRetriesCount: 1,
      isFlakyTestRetriesEnabled: true,
    })
    const file = path.join(process.cwd(), 'expectation-hook-failure.spec.js')
    const result = createJasmineResult('expectation-hook-failure', file, 'failed')
    result.failedExpectations = []
    const spec = { id: result.id }

    try {
      reportJasmineSpecStarted(result, file)
      const wrapperContext = {
        arguments: [undefined, 'Hook', { specFn () {} }, undefined, undefined, undefined, 1],
      }
      channel('tracing:orchestrion:@wdio/utils:testFrameworkFnWrapper:start').runStores(wrapperContext, () => {
        channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores({
          arguments: [undefined, { attempts: 0, limit: 0 }],
        }, () => {
          result.failedExpectations.push({ message: 'hook expectation failed' })
          channel('tracing:orchestrion:@wdio/utils:executeAsync:asyncEnd').publish({})
        })
      })

      const attemptContext = { result: 'failed', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })

      assert.strictEqual(attemptContext.result, 'failed')
      assert.strictEqual(spans.length, 1)
      assert.strictEqual(plugin._webdriverioJasmineState.tests.size, 0)
    } finally {
      plugin.configure(false)
    }
  })

  it('does not mistake test-body expectations for Jasmine hook failures', () => {
    const { plugin } = createJasminePlugin({
      flakyTestRetriesCount: 1,
      isFlakyTestRetriesEnabled: true,
    })
    const file = path.join(process.cwd(), 'test-expectation-failure.spec.js')
    const result = createJasmineResult('test-expectation-failure', file, 'failed')
    result.failedExpectations = []
    const spec = { id: result.id }

    try {
      reportJasmineSpecStarted(result, file)
      result.failedExpectations.push({ message: 'test expectation failed' })
      const wrapperContext = {
        arguments: [undefined, 'Hook', { specFn () {} }, undefined, undefined, undefined, 1],
      }
      channel('tracing:orchestrion:@wdio/utils:testFrameworkFnWrapper:start').runStores(wrapperContext, () => {
        channel('tracing:orchestrion:@wdio/utils:executeAsync:start').runStores({
          arguments: [undefined, { attempts: 0, limit: 0 }],
        }, () => {
          channel('tracing:orchestrion:@wdio/utils:executeAsync:asyncEnd').publish({})
        })
      })

      const attemptContext = { result: 'failed', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)

      assert.strictEqual(attemptContext.result, 'passed')
      assert.strictEqual(plugin._webdriverioJasmineState.tests.get(result.id).hasFinalHookFailure, false)
    } finally {
      plugin.configure(false)
    }
  })

  it('releases completed Jasmine test records while preserving their terminal status', () => {
    const { plugin, spans } = createJasminePlugin({})
    const file = path.join(process.cwd(), 'completed.spec.js')
    const result = createJasmineResult('completed', file, 'passed')
    const spec = { id: result.id }

    try {
      reportJasmineSpecStarted(result, file)

      const attemptContext = { result: 'passed', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })

      assert.strictEqual(plugin._webdriverioJasmineState.tests.size, 0)
      assert.deepStrictEqual([...plugin._webdriverioJasmineState.completedTestStatuses], [[result.id, 'passed']])

      const lateAttemptContext = { result: 'failed', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(lateAttemptContext)
      reportJasmineSpecStarted(result, file)

      assert.strictEqual(lateAttemptContext.result, 'passed')
      assert.strictEqual(spans.length, 1)
    } finally {
      plugin.configure(false)
    }
  })

  it('keeps skipped Jasmine EFD tests skipped', () => {
    const { plugin, spans } = createJasminePlugin({
      earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy({ '5s': 2 }),
      isEarlyFlakeDetectionEnabled: true,
      isKnownTestsEnabled: true,
      knownTests: { mocha: {} },
    })
    const file = path.join(process.cwd(), 'skipped-efd.spec.js')
    const result = createJasmineResult('skipped-efd', file, 'excluded')
    const spec = { id: result.id }

    try {
      reportJasmineSpecStarted(result, file)

      const attemptContext = { result: 'excluded', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })

      assert.strictEqual(attemptContext.result, 'excluded')
      assert.strictEqual(spans.length, 1)
      assert.strictEqual(plugin._webdriverioJasmineState.suiteStatuses.get(file), 'skip')
    } finally {
      plugin.configure(false)
    }
  })

  it('keeps skipped Jasmine attempt-to-fix tests skipped', () => {
    const file = path.join(process.cwd(), 'skipped-attempt-to-fix.spec.js')
    const testName = 'skipped attempt to fix'
    const testFinishes = []
    const testFinishCh = channel('ci:mocha:test:finish')
    const { plugin, spans } = createJasminePlugin({
      isTestManagementTestsEnabled: true,
      testManagementAttemptToFixRetries: 2,
      testManagementTests: {
        mocha: {
          suites: {
            'skipped-attempt-to-fix.spec.js': {
              tests: {
                [testName]: { properties: { attempt_to_fix: true } },
              },
            },
          },
        },
      },
    })
    const result = createJasmineResult(testName, file, 'excluded')
    const spec = { id: result.id }
    const onTestFinish = context => testFinishes.push(context)

    testFinishCh.subscribe(onTestFinish)
    try {
      reportJasmineSpecStarted(result, file)

      const attemptContext = { result: 'excluded', self: spec }
      channel('tracing:orchestrion:jasmine-core:Spec_attemptDone:end').publish(attemptContext)
      channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specDone:end').publish({
        arguments: [result],
        self: { _specs: [file] },
      })

      assert.strictEqual(attemptContext.result, 'excluded')
      assert.strictEqual(spans.length, 1)
      assert.strictEqual(plugin._webdriverioJasmineState.suiteStatuses.get(file), 'skip')
      assert.strictEqual(testFinishes.length, 1)
      assert.strictEqual(testFinishes[0].status, 'skip')
      assert.strictEqual(testFinishes[0].finalStatus, 'skip')
      assert.strictEqual(testFinishes[0].attemptToFixPassed, false)
      assert.strictEqual(testFinishes[0].attemptToFixFailed, false)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      plugin.configure(false)
    }
  })

  it('marks disabled Jasmine specs pending before their hooks are queued', () => {
    const file = path.join(process.cwd(), 'disabled-hook.spec.js')
    const testName = 'disabled hook'
    const { plugin } = createJasminePlugin({
      isTestManagementTestsEnabled: true,
      testManagementTests: {
        mocha: {
          suites: {
            'disabled-hook.spec.js': {
              tests: {
                [testName]: { properties: { disabled: true } },
              },
            },
          },
        },
      },
    })
    const result = createJasmineResult(testName, file, 'pending')
    const spec = {
      id: result.id,
      pend: sinon.spy(),
      queueableFn: { fn () {} },
      result,
    }
    const executeContext = {
      arguments: [() => {}, () => {}, false, {}],
      self: spec,
    }

    try {
      channel('tracing:orchestrion:jasmine-core:Spec_execute:start').runStores(executeContext, () => {})

      assert.strictEqual(spec.pend.callCount, 1)
      assert.strictEqual(spec.pend.firstCall.args[0], 'Skipped by Datadog Test Management')
    } finally {
      plugin.configure(false)
    }
  })

  it('starts disabled modern Jasmine specs from startedEvent results', () => {
    const file = path.join(process.cwd(), 'modern-started-event.spec.js')
    const testName = 'modern started event'
    const { plugin } = createJasminePlugin({
      isTestManagementTestsEnabled: true,
      testManagementTests: {
        mocha: {
          suites: {
            'modern-started-event.spec.js': {
              tests: {
                [testName]: { properties: { disabled: true } },
              },
            },
          },
        },
      },
    })
    const spec = {
      id: testName,
      pend: sinon.spy(),
      queueableFn: { fn () {} },
      startedEvent: () => ({
        description: testName,
        filename: pathToFileURL(file).href,
        fullName: testName,
        id: testName,
      }),
    }
    const executeContext = {
      arguments: [spec, () => {}],
      self: {},
    }

    try {
      channel('tracing:orchestrion:jasmine-core:Spec_execute:start').runStores(executeContext, () => {})

      assert.strictEqual(spec.pend.callCount, 1)
      assert.strictEqual(spec.pend.firstCall.args[0], 'Skipped by Datadog Test Management')
      assert.strictEqual(plugin._webdriverioJasmineState.tests.get(testName).testSuiteAbsolutePath, file)
    } finally {
      plugin.configure(false)
    }
  })

  it('starts disabled modern Jasmine specs from spec metadata without a result', () => {
    const file = path.join(process.cwd(), 'modern-metadata.spec.js')
    const testName = 'modern metadata'
    const { plugin } = createJasminePlugin({
      isTestManagementTestsEnabled: true,
      testManagementTests: {
        mocha: {
          suites: {
            'modern-metadata.spec.js': {
              tests: {
                [testName]: { properties: { disabled: true } },
              },
            },
          },
        },
      },
    })
    const spec = {
      description: 'unused description',
      filename: pathToFileURL(file).href,
      getFullName: () => testName,
      id: testName,
      parentSuiteId: 'suite-1',
      pend: sinon.spy(),
      queueableFn: { fn () {} },
    }
    const executeContext = {
      arguments: [spec, () => {}],
      self: {},
    }

    try {
      channel('tracing:orchestrion:jasmine-core:Spec_execute:start').runStores(executeContext, () => {})

      assert.strictEqual(spec.pend.callCount, 1)
      assert.strictEqual(spec.pend.firstCall.args[0], 'Skipped by Datadog Test Management')
      assert.strictEqual(plugin._webdriverioJasmineState.tests.get(testName).testName, testName)
      assert.strictEqual(plugin._webdriverioJasmineState.tests.get(testName).testSuiteAbsolutePath, file)
    } finally {
      plugin.configure(false)
    }
  })

  it('keeps Jasmine suite results reported before configuration completes', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const knownTestsCh = channel('ci:mocha:known-tests')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const modifiedFilesCh = channel('ci:mocha:modified-files')
    const testManagementTestsCh = channel('ci:mocha:test-management-tests')
    const testSessionStartCh = channel('ci:mocha:session:start')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const testSuiteErrorCh = channel('ci:mocha:test-suite:error')
    const testSuiteStartCh = channel('ci:mocha:test-suite:start')
    const testSuiteFinishCh = channel('ci:mocha:test-suite:finish')
    const sessionStarts = []
    const sessionFinishes = []
    const suiteErrors = []
    const suiteStarts = []
    const suiteFinishes = []
    let advancedFeatureRequests = 0
    let configurationRequests = 0
    let finishConfiguration

    function onTestFinish () {}
    function onAdvancedFeatureRequest () {
      advancedFeatureRequests++
    }
    function onLibraryConfiguration (request) {
      configurationRequests++
      assert.strictEqual(request.basicReportingOnly, undefined)
      assert.strictEqual(request.disableTestImpactAnalysis, true)
      assert.strictEqual(request.testFramework, 'webdriverio')
      finishConfiguration = () => request.onDone({
        libraryConfig: {},
        repositoryRoot: process.cwd(),
      })
    }
    function onSessionStart (event) {
      sessionStarts.push(event)
    }
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }
    function onSuiteError (event) {
      suiteErrors.push(event.error)
    }
    function onSuiteStart (event) {
      suiteStarts.push(event)
    }
    function onSuiteFinish (event) {
      suiteFinishes.push(event)
    }

    testFinishCh.subscribe(onTestFinish)
    knownTestsCh.subscribe(onAdvancedFeatureRequest)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    modifiedFilesCh.subscribe(onAdvancedFeatureRequest)
    testManagementTestsCh.subscribe(onAdvancedFeatureRequest)
    testSessionStartCh.subscribe(onSessionStart)
    testSessionFinishCh.subscribe(onSessionFinish)
    testSuiteErrorCh.subscribe(onSuiteError)
    testSuiteStartCh.subscribe(onSuiteStart)
    testSuiteFinishCh.subscribe(onSuiteFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'jasmine',
          rootDir: process.cwd(),
        },
      }
      const failedFile = path.join(process.cwd(), 'jasmine-failed.spec.js')
      const passedFile = path.join(process.cwd(), 'jasmine-passed.spec.js')
      const worker = createWorker()

      registerWorker(localRunner, worker, [failedFile, passedFile])
      worker.emit('message', {
        name: WORKER_READY,
        content: { testFrameworkAdapter: 'jasmine' },
      })

      reportSuiteFinish(worker, failedFile, 'fail', {
        message: 'expected Jasmine suite failure',
        stack: 'Error: expected Jasmine suite failure',
      })
      reportSuiteFinish(worker, passedFile)
      assert.ok(finishConfiguration)
      finishConfiguration()
      await new Promise(setImmediate)

      worker.emit('exit', { exitCode: 1, retries: 0 })
      await finishLocalRunner(localRunner)

      assert.strictEqual(configurationRequests, 1)
      assert.strictEqual(advancedFeatureRequests, 0)
      assert.strictEqual(sessionStarts.length, 1)
      assert.strictEqual(sessionStarts[0].testFramework, 'webdriverio')
      assert.strictEqual(sessionStarts[0].testFrameworkAdapter, 'jasmine')
      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'fail')
      assert.strictEqual(suiteErrors.length, 1)
      assert.strictEqual(suiteErrors[0].message, 'expected Jasmine suite failure')
      assert.strictEqual(suiteErrors[0].stack, 'Error: expected Jasmine suite failure')
      assert.deepStrictEqual(suiteStarts.map(event => event.testSuiteAbsolutePath), [failedFile, passedFile])
      assert.deepStrictEqual(suiteFinishes.map(event => event.status), ['fail', 'pass'])
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      knownTestsCh.unsubscribe(onAdvancedFeatureRequest)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      modifiedFilesCh.unsubscribe(onAdvancedFeatureRequest)
      testManagementTestsCh.unsubscribe(onAdvancedFeatureRequest)
      testSessionStartCh.unsubscribe(onSessionStart)
      testSessionFinishCh.unsubscribe(onSessionFinish)
      testSuiteErrorCh.unsubscribe(onSuiteError)
      testSuiteStartCh.unsubscribe(onSuiteStart)
      testSuiteFinishCh.unsubscribe(onSuiteFinish)
    }
  })

  it('keeps failures when all executed EFD attempts fail and unused attempts are pending', () => {
    const testName = 'mocha.test-suite.test-name'
    const firstFailure = new MochaTest('first failure', () => {})
    const secondFailure = new MochaTest('second failure', () => {})
    const unusedRetry = new MochaTest('unused retry', () => {})
    firstFailure.state = 'failed'
    secondFailure.state = 'failed'
    unusedRetry.pending = true
    unusedRetry.state = 'pending'
    efdTests[testName] = [firstFailure, secondFailure, unusedRetry]
    const runner = {
      failures: 2,
      stats: { failures: 2 },
    }

    try {
      adjustRunnerFailuresForTestOptimization(runner, { isEarlyFlakeDetectionEnabled: true })
    } finally {
      delete efdTests[testName]
    }

    assert.strictEqual(runner.failures, 2)
    assert.strictEqual(runner.stats.failures, 2)
  })

  it('coordinates two Mocha workers under one session', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const knownTestsCh = channel('ci:mocha:known-tests')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const modifiedFilesCh = channel('ci:mocha:modified-files')
    const skippableSuitesCh = channel('ci:mocha:test-suite:skippable')
    const testSessionStartCh = channel('ci:mocha:session:start')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const testSuiteStartCh = channel('ci:mocha:test-suite:start')
    const testSuiteFinishCh = channel('ci:mocha:test-suite:finish')
    const testManagementTestsCh = channel('ci:mocha:test-management-tests')
    const workerReportLogsCh = channel('ci:mocha:worker-report:logs')
    const workerReportTelemetryCh = channel('ci:mocha:worker-report:telemetry')
    const workerReportTraceCh = channel('ci:mocha:worker-report:trace')

    const sessionStarts = []
    const sessionFinishes = []
    const suiteStarts = []
    const suiteFinishes = []
    const workerLogPayloads = []
    const workerTelemetryPayloads = []
    const workerTracePayloads = []
    let advancedFeatureRequests = 0
    let configurationRequests = 0
    let skippableSuiteRequests = 0
    const consoleWarn = sinon.stub(console, 'warn')
    const originalNodeOptions = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = '--require dd-trace/ci/init'

    function onTestFinish () {}
    function onKnownTestsRequest (request) {
      advancedFeatureRequests++
      request.onDone({
        knownTests: {
          webdriverio: {
            'first.spec.js': ['first test'],
          },
        },
      })
    }
    function onModifiedFilesRequest (request) {
      advancedFeatureRequests++
      assert.deepStrictEqual(request.candidateFiles, ['first.spec.js', 'second.spec.js'])
      request.onDone({
        modifiedFiles: {
          'first.spec.js': [1],
        },
      })
    }
    function onSkippableSuitesRequest (request) {
      skippableSuiteRequests++
      request.onDone({})
    }
    function onTestManagementTestsRequest (request) {
      advancedFeatureRequests++
      request.onDone({
        testManagementTests: {
          webdriverio: {
            suites: {
              'second.spec.js': {
                tests: {},
              },
            },
          },
        },
      })
    }
    function onLibraryConfiguration (request) {
      configurationRequests++
      assert.strictEqual(request.testFramework, 'webdriverio')
      assert.strictEqual(request.disableTestImpactAnalysis, true)
      request.onDone({
        codeOwnersEntries: [{ pattern: '*.spec.js', owners: ['@datadog-dd-trace-js'] }],
        isTestDynamicInstrumentationEnabled: true,
        libraryConfig: {
          dynamicAtrBuckets: [1, 2, 3, 4, 5],
          earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy({ '5s': 5 }),
          earlyFlakeDetectionFaultyThreshold: 30,
          flakyTestRetriesCount: 5,
          isCodeCoverageEnabled: true,
          isCoverageReportUploadEnabled: true,
          isDiEnabled: true,
          isDynamicAtrEnabled: true,
          isEarlyFlakeDetectionEnabled: true,
          isFlakyTestRetriesEnabled: true,
          isImpactedTestsEnabled: true,
          isItrEnabled: true,
          isKnownTestsEnabled: true,
          isSuitesSkippingEnabled: true,
          isTestManagementEnabled: true,
          testManagementAttemptToFixRetries: 5,
        },
        repositoryRoot: process.cwd(),
      })
    }
    function onSessionStart (event) {
      sessionStarts.push(event)
    }
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }
    function onSuiteStart (event) {
      suiteStarts.push(event)
    }
    function onSuiteFinish (event) {
      suiteFinishes.push(event)
    }
    function onWorkerTrace (event) {
      workerTracePayloads.push(event)
    }
    function onWorkerLogs (event) {
      workerLogPayloads.push(event)
    }
    function onWorkerTelemetry (event) {
      workerTelemetryPayloads.push(event)
    }

    testFinishCh.subscribe(onTestFinish)
    knownTestsCh.subscribe(onKnownTestsRequest)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    modifiedFilesCh.subscribe(onModifiedFilesRequest)
    skippableSuitesCh.subscribe(onSkippableSuitesRequest)
    testSessionStartCh.subscribe(onSessionStart)
    testSessionFinishCh.subscribe(onSessionFinish)
    testSuiteStartCh.subscribe(onSuiteStart)
    testSuiteFinishCh.subscribe(onSuiteFinish)
    testManagementTestsCh.subscribe(onTestManagementTestsRequest)
    workerReportLogsCh.subscribe(onWorkerLogs)
    workerReportTelemetryCh.subscribe(onWorkerTelemetry)
    workerReportTraceCh.subscribe(onWorkerTrace)

    try {
      require('../src/webdriverio')

      const localRunner = {
        _config: {
          framework: 'mocha',
          rootDir: process.cwd(),
          runnerEnv: {
            NODE_OPTIONS: '--no-warnings',
            USER_ENV: 'preserved',
          },
        },
      }
      const firstFile = path.join(process.cwd(), 'first.spec.js')
      const secondFile = path.join(process.cwd(), 'second.spec.js')
      const firstWorker = createWorker()
      const secondWorker = createWorker()

      registerWorker(localRunner, firstWorker, firstFile)
      registerWorker(localRunner, secondWorker, secondFile)

      assert.deepStrictEqual(localRunner._config.runnerEnv, {
        USER_ENV: 'preserved',
        NODE_OPTIONS: '--require dd-trace/ci/init --no-warnings',
        MOCHA_WORKER_ID: 'webdriverio',
        [WEBDRIVERIO_WORKER_ENV]: 'true',
      })

      firstWorker.emit('message', {
        origin: 'datadog',
        name: 'workerEvent',
        args: {
          name: WORKER_READY,
          content: { frameworkVersion: '10.8.2' },
        },
      })
      secondWorker.emit('message', {
        origin: 'datadog',
        name: 'workerEvent',
        args: {
          name: WORKER_READY,
          content: { frameworkVersion: '10.8.2' },
        },
      })
      await new Promise(setImmediate)

      requestConfiguration(firstWorker, firstFile, 'first-request')
      requestConfiguration(secondWorker, secondFile, 'second-request')
      await new Promise(setImmediate)

      const firstTrace = [[{
        meta: {
          [TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX]: 'true',
          [TEST_NAME]: 'first test',
          [TEST_STATUS]: 'fail',
          [TEST_SUITE]: 'first.spec.js',
        },
      }]]
      const secondTrace = [[{
        meta: {
          [TEST_HAS_DYNAMIC_NAME]: 'true',
          [TEST_NAME]: 'dynamic 12345678',
          [TEST_SUITE]: 'second.spec.js',
        },
      }]]
      firstWorker.emit('message', {
        origin: 'datadog',
        name: 'workerEvent',
        args: [MOCHA_WORKER_TRACE_PAYLOAD_CODE, firstTrace],
      })
      secondWorker.emit('message', {
        origin: 'datadog',
        name: 'workerEvent',
        args: [MOCHA_WORKER_TRACE_PAYLOAD_CODE, secondTrace],
      })
      const firstLogs = [{ message: 'first log' }]
      const firstTelemetry = [{ type: 'count', name: 'event_finished', value: 2 }]
      firstWorker.emit('message', {
        origin: 'datadog',
        name: 'workerEvent',
        args: [MOCHA_WORKER_LOGS_PAYLOAD_CODE, firstLogs],
      })
      firstWorker.emit('message', {
        origin: 'datadog',
        name: 'workerEvent',
        args: [MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE, firstTelemetry],
      })

      assert.strictEqual(firstWorker.sentMessages[0].name, CONFIGURATION_RESPONSE)
      assert.strictEqual(firstWorker.sentMessages[0].content.requestId, 'first-request')
      assert.strictEqual(secondWorker.sentMessages[0].name, CONFIGURATION_RESPONSE)
      assert.strictEqual(secondWorker.sentMessages[0].content.requestId, 'second-request')
      assert.strictEqual(secondWorker.sentMessages[0].content.configuration.isDynamicAtrEnabled, true)
      assert.deepStrictEqual(secondWorker.sentMessages[0].content.configuration.dynamicAtrBuckets, [1, 2, 3, 4, 5])
      assert.deepStrictEqual(firstWorker.sentMessages[0].content.configuration, {
        codeOwnersEntries: [{ pattern: '*.spec.js', owners: ['@datadog-dd-trace-js'] }],
        dynamicAtrBuckets: [1, 2, 3, 4, 5],
        earlyFlakeDetectionFaultyThreshold: 30,
        earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy({ '5s': 5 }),
        flakyTestRetriesCount: 5,
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        isDiEnabled: true,
        isDynamicAtrEnabled: true,
        isEarlyFlakeDetectionEnabled: true,
        isFlakyTestRetriesEnabled: true,
        isImpactedTestsEnabled: true,
        isItrEnabled: false,
        isKnownTestsEnabled: true,
        isSuitesSkippingEnabled: false,
        isTestDynamicInstrumentationEnabled: true,
        isTestFailureScreenshotsEnabled: false,
        isTestFailureVideosEnabled: false,
        isTestManagementTestsEnabled: true,
        knownTests: {
          mocha: {
            'first.spec.js': ['first test'],
          },
        },
        modifiedFiles: {
          'first.spec.js': [1],
        },
        repositoryRoot: process.cwd(),
        testFramework: 'webdriverio',
        testManagementAttemptToFixRetries: 5,
        testManagementTests: {
          mocha: {
            suites: {
              'second.spec.js': {
                tests: {},
              },
            },
          },
        },
      })

      reportSuiteFinish(firstWorker, firstFile, 'fail')
      reportSuiteFinish(secondWorker, secondFile)
      firstWorker.emit('exit', { exitCode: 1, retries: 1 })
      secondWorker.emit('exit', { exitCode: 0, retries: 0 })

      await finishLocalRunner(localRunner)

      assert.strictEqual(configurationRequests, 1)
      assert.strictEqual(advancedFeatureRequests, 3)
      assert.strictEqual(skippableSuiteRequests, 0)
      assert.strictEqual(sessionStarts.length, 1)
      assert.strictEqual(sessionStarts[0].testFramework, 'webdriverio')
      assert.strictEqual(sessionStarts[0].testFrameworkAdapter, 'mocha')
      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'pass')
      assert.strictEqual(sessionFinishes[0].isParallel, true)
      assert.strictEqual(sessionFinishes[0].isEarlyFlakeDetectionEnabled, true)
      assert.strictEqual(sessionFinishes[0].isTestManagementEnabled, true)
      assert.strictEqual(sessionFinishes[0].isSuitesSkipped, false)
      assert.deepStrictEqual(suiteStarts.map(({ testSuiteAbsolutePath }) => testSuiteAbsolutePath), [
        firstFile,
        secondFile,
      ])
      assert.strictEqual(new Set(suiteStarts.map(({ testSuiteExecutionId }) => testSuiteExecutionId)).size, 2)
      assert.deepStrictEqual(workerTracePayloads, [
        {
          traces: firstTrace,
          [TEST_SUITE_EXECUTION_ID]: suiteStarts[0].testSuiteExecutionId,
        },
        {
          traces: secondTrace,
          [TEST_SUITE_EXECUTION_ID]: suiteStarts[1].testSuiteExecutionId,
        },
      ])
      assert.deepStrictEqual(workerLogPayloads, [firstLogs])
      assert.deepStrictEqual(workerTelemetryPayloads, [firstTelemetry])
      assert.deepStrictEqual(suiteFinishes.map(({ status }) => status), ['fail', 'pass'])
      assert.strictEqual(consoleWarn.callCount, 1)
      assert.match(consoleWarn.firstCall.args[0], /Attempt to fix failed/)
      assert.match(consoleWarn.firstCall.args[0], /second\.spec\.js › dynamic 12345678/)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      knownTestsCh.unsubscribe(onKnownTestsRequest)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      modifiedFilesCh.unsubscribe(onModifiedFilesRequest)
      skippableSuitesCh.unsubscribe(onSkippableSuitesRequest)
      testSessionStartCh.unsubscribe(onSessionStart)
      testSessionFinishCh.unsubscribe(onSessionFinish)
      testSuiteStartCh.unsubscribe(onSuiteStart)
      testSuiteFinishCh.unsubscribe(onSuiteFinish)
      testManagementTestsCh.unsubscribe(onTestManagementTestsRequest)
      workerReportLogsCh.unsubscribe(onWorkerLogs)
      workerReportTelemetryCh.unsubscribe(onWorkerTelemetry)
      workerReportTraceCh.unsubscribe(onWorkerTrace)
      consoleWarn.restore()
      if (originalNodeOptions === undefined) {
        delete process.env.NODE_OPTIONS
      } else {
        process.env.NODE_OPTIONS = originalNodeOptions
      }
    }
  })

  it('scopes test management summaries to each coordinator', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const consoleWarn = sinon.stub(console, 'warn')
    const runs = [
      {
        file: path.join(process.cwd(), 'first.spec.js'),
        localRunner: { config: { framework: 'mocha', rootDir: process.cwd() } },
        testName: 'first test',
        worker: createWorker(),
      },
      {
        file: path.join(process.cwd(), 'second.spec.js'),
        localRunner: { config: { framework: 'mocha', rootDir: process.cwd() } },
        testName: 'second test',
        worker: createWorker(),
      },
    ]

    function onTestFinish () {}

    testFinishCh.subscribe(onTestFinish)

    try {
      require('../src/webdriverio')

      for (let index = 0; index < runs.length; index++) {
        const { file, localRunner, worker } = runs[index]
        registerWorker(localRunner, worker, file)
        requestConfiguration(worker, file, `request-${index}`)
      }
      await new Promise(setImmediate)

      for (const { file, testName, worker } of runs) {
        worker.emit('message', [
          MOCHA_WORKER_TRACE_PAYLOAD_CODE,
          [[{
            meta: {
              [TEST_MANAGEMENT_IS_QUARANTINED]: 'true',
              [TEST_NAME]: testName,
              [TEST_STATUS]: 'fail',
              [TEST_SUITE]: path.basename(file),
            },
          }]],
        ])
        worker.emit('exit', { exitCode: 0, retries: 0 })
      }

      await finishLocalRunner(runs[0].localRunner)

      assert.strictEqual(consoleWarn.callCount, 1)
      assert.match(consoleWarn.firstCall.args[0], /first\.spec\.js › first test/)
      assert.doesNotMatch(consoleWarn.firstCall.args[0], /second\.spec\.js › second test/)

      await finishLocalRunner(runs[1].localRunner)

      assert.strictEqual(consoleWarn.callCount, 2)
      assert.match(consoleWarn.secondCall.args[0], /second\.spec\.js › second test/)
      assert.doesNotMatch(consoleWarn.secondCall.args[0], /first\.spec\.js › first test/)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      consoleWarn.restore()
    }
  })

  it('uses the resolved launcher schedule before configuring the first lazy worker', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const knownTestsCh = channel('ci:mocha:known-tests')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const knownFile = path.join(process.cwd(), 'root-known.spec.js')
    const currentNewFile = path.join(process.cwd(), 'current-new.spec.js')
    const futureNewFile = path.join(process.cwd(), 'future-new.spec.js')

    function onTestFinish () {}
    function onKnownTestsRequest (request) {
      request.onDone({
        knownTests: {
          webdriverio: {
            'root-known.spec.js': ['known test'],
          },
        },
      })
    }
    function onLibraryConfiguration (request) {
      request.onDone({
        libraryConfig: {
          earlyFlakeDetectionFaultyThreshold: 1,
          isEarlyFlakeDetectionEnabled: true,
          isKnownTestsEnabled: true,
        },
        repositoryRoot: process.cwd(),
      })
    }
    function onSessionFinish (event) {
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    knownTestsCh.subscribe(onKnownTestsRequest)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const launcher = {
        runner: localRunner,
        _schedule: [{
          specs: [{ files: [futureNewFile] }],
        }],
      }
      tracingChannel('orchestrion:@wdio/cli:Launcher_startInstance').start.publish({
        self: launcher,
        arguments: [[knownFile, currentNewFile]],
      })

      const worker = createWorker()
      registerWorker(localRunner, worker, [knownFile, currentNewFile])
      requestConfiguration(worker, [knownFile, currentNewFile], 'first-request')
      await new Promise(setImmediate)

      const { configuration } = worker.sentMessages[0].content
      assert.strictEqual(configuration.isEarlyFlakeDetectionEnabled, false)
      assert.strictEqual(configuration.isEarlyFlakeDetectionFaulty, true)
      assert.strictEqual(configuration.isKnownTestsEnabled, false)

      worker.emit('exit', { exitCode: 0, retries: 0 })
      await finishLocalRunner(localRunner)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      knownTestsCh.unsubscribe(onKnownTestsRequest)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('marks missing framework known-tests data as faulty independently of the threshold', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const knownTestsCh = channel('ci:mocha:known-tests')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const testSessionFinishCh = channel('ci:mocha:session:finish')

    function onTestFinish () {}
    function onKnownTestsRequest (request) {
      request.onDone({ knownTests: { 'not-webdriverio': {} } })
    }
    function onLibraryConfiguration (request) {
      request.onDone({
        libraryConfig: {
          earlyFlakeDetectionFaultyThreshold: 100,
          isEarlyFlakeDetectionEnabled: true,
          isKnownTestsEnabled: true,
        },
        repositoryRoot: process.cwd(),
      })
    }
    function onSessionFinish (event) {
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    knownTestsCh.subscribe(onKnownTestsRequest)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'jasmine',
          rootDir: process.cwd(),
        },
      }
      const worker = createWorker()
      const file = path.join(process.cwd(), 'new.spec.js')

      registerWorker(localRunner, worker, file)
      requestConfiguration(worker, file, 'missing-framework')
      await new Promise(setImmediate)

      const { configuration } = worker.sentMessages[0].content
      assert.strictEqual(configuration.isEarlyFlakeDetectionEnabled, false)
      assert.strictEqual(configuration.isEarlyFlakeDetectionFaulty, true)
      assert.strictEqual(configuration.isKnownTestsEnabled, false)

      worker.emit('exit', { exitCode: 0, retries: 0 })
      await finishLocalRunner(localRunner)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      knownTestsCh.unsubscribe(onKnownTestsRequest)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('uses the worker suite-name root when evaluating EFD faultiness', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const knownTestsCh = channel('ci:mocha:known-tests')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const knownFile = path.join(process.cwd(), 'known.spec.js')

    function onTestFinish () {}
    function onKnownTestsRequest (request) {
      request.onDone({
        knownTests: {
          webdriverio: {
            'known.spec.js': ['known test'],
          },
        },
      })
    }
    function onLibraryConfiguration (request) {
      request.onDone({
        libraryConfig: {
          earlyFlakeDetectionFaultyThreshold: 0,
          isEarlyFlakeDetectionEnabled: true,
          isKnownTestsEnabled: true,
        },
        repositoryRoot: path.dirname(process.cwd()),
      })
    }
    function onSessionFinish (event) {
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    knownTestsCh.subscribe(onKnownTestsRequest)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const worker = createWorker()

      registerWorker(localRunner, worker, knownFile)
      requestConfiguration(worker, knownFile, 'first-request')
      await new Promise(setImmediate)

      const { configuration } = worker.sentMessages[0].content
      assert.strictEqual(configuration.isEarlyFlakeDetectionEnabled, true)
      assert.strictEqual(configuration.isEarlyFlakeDetectionFaulty, undefined)
      assert.strictEqual(configuration.isKnownTestsEnabled, true)

      worker.emit('exit', { exitCode: 0, retries: 0 })
      await finishLocalRunner(localRunner)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      knownTestsCh.unsubscribe(onKnownTestsRequest)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('fails a terminal worker exit without marking sequential workers as parallel', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const sessionFinishes = []

    function onTestFinish () {}
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const firstFile = path.join(process.cwd(), 'first.spec.js')
      const secondFile = path.join(process.cwd(), 'second.spec.js')
      const firstWorker = createWorker()
      const secondWorker = createWorker()

      registerWorker(localRunner, firstWorker, firstFile)
      requestConfiguration(firstWorker, firstFile, 'first-request')
      reportSuiteFinish(firstWorker, firstFile)
      firstWorker.emit('exit', { exitCode: 0, retries: 0 })

      registerWorker(localRunner, secondWorker, secondFile)
      requestConfiguration(secondWorker, secondFile, 'second-request')
      reportSuiteFinish(secondWorker, secondFile)
      secondWorker.emit('exit', { exitCode: 1, retries: 0 })

      await finishLocalRunner(localRunner)

      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'fail')
      assert.strictEqual(sessionFinishes[0].isParallel, false)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('does not mark an empty worker failure as expected empty', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const sessionFinishes = []

    function onTestFinish () {}
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const file = path.join(process.cwd(), 'empty.spec.js')
      const worker = createWorker()

      registerWorker(localRunner, worker, file)
      requestConfiguration(worker, file, 'empty-request')
      await new Promise(setImmediate)

      worker.emit('message', {
        name: 'testFrameworkInit',
        content: { hasTests: false },
      })
      worker.emit('exit', { exitCode: 1, retries: 0 })

      await finishLocalRunner(localRunner)

      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'fail')
      assert.strictEqual(sessionFinishes[0].testSessionEmptyReason, undefined)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('reports a worker failure before Mocha loads', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const testSessionStartCh = channel('ci:mocha:session:start')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const sessionStarts = []
    const sessionFinishes = []
    let configurationRequests = 0

    function onTestFinish () {}
    function onLibraryConfiguration (request) {
      configurationRequests++
      setImmediate(() => request.onDone({ repositoryRoot: process.cwd() }))
    }
    function onSessionStart (event) {
      sessionStarts.push(event)
    }
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    testSessionStartCh.subscribe(onSessionStart)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      const setup = getActivationSetup('@wdio/utils')
      setup({ moduleName: '@wdio/utils', version: '9.32.0' })

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const worker = createWorker()

      registerWorker(localRunner, worker, path.join(process.cwd(), 'first.spec.js'))
      worker.emit('exit', { exitCode: 1, retries: 0 })

      await finishLocalRunner(localRunner)

      assert.strictEqual(configurationRequests, 1)
      assert.strictEqual(sessionStarts.length, 1)
      assert.strictEqual(sessionStarts[0].frameworkVersion, undefined)
      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'fail')
      assert.strictEqual(sessionFinishes[0].isParallel, false)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      testSessionStartCh.unsubscribe(onSessionStart)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('records the local-runner version after another package activates and reports empty workers', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const testSessionStartCh = channel('ci:mocha:session:start')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const testSuiteStartCh = channel('ci:mocha:test-suite:start')
    const testSuiteFinishCh = channel('ci:mocha:test-suite:finish')
    const configurationRequests = []
    const sessionStarts = []
    const suiteStarts = []
    const suiteFinishes = []
    const onTestFinish = () => {}
    const onLibraryConfiguration = request => {
      configurationRequests.push(request)
      request.onDone({ libraryConfig: {}, repositoryRoot: process.cwd() })
    }
    const onSessionStart = event => sessionStarts.push(event)
    const onSessionFinish = event => event.onDone()
    const onSuiteStart = event => suiteStarts.push(event)
    const onSuiteFinish = event => suiteFinishes.push(event)

    testFinishCh.subscribe(onTestFinish)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    testSessionStartCh.subscribe(onSessionStart)
    testSessionFinishCh.subscribe(onSessionFinish)
    testSuiteStartCh.subscribe(onSuiteStart)
    testSuiteFinishCh.subscribe(onSuiteFinish)

    try {
      const setup = getActivationSetup('@wdio/cli')
      assert.strictEqual(setup, getActivationSetup('@wdio/local-runner'))
      assert.strictEqual(setup, getActivationSetup('@wdio/utils'))
      setup({ moduleName: '@wdio/cli', version: '9.31.0' })
      setup({ moduleName: '@wdio/local-runner', version: '9.30.0' })
      setup({ moduleName: '@wdio/utils', version: '9.32.0' })

      const localRunner = { config: { framework: 'mocha', rootDir: process.cwd() } }
      const worker = createWorker()
      const file = path.join(process.cwd(), 'empty.spec.js')
      registerWorker(localRunner, worker, file)
      worker.emit('message', { name: 'testFrameworkInit', content: { hasTests: false } })

      assert.strictEqual(configurationRequests.length, 1)
      assert.strictEqual(configurationRequests[0].frameworkVersion, '9.30.0')
      assert.strictEqual(sessionStarts.length, 1)
      assert.strictEqual(sessionStarts[0].frameworkVersion, '9.30.0')
      assert.strictEqual(suiteStarts.length, 1)
      assert.strictEqual(suiteStarts[0].testSuiteAbsolutePath, file)
      assert.strictEqual(suiteFinishes.length, 1)
      assert.strictEqual(suiteFinishes[0].status, 'skip')

      worker.emit('exit', { exitCode: 0, retries: 0 })
      await finishLocalRunner(localRunner)
    } finally {
      require('../src/webdriverio').recordLocalRunnerVersion({ moduleName: '@wdio/local-runner' })
      testFinishCh.unsubscribe(onTestFinish)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      testSessionStartCh.unsubscribe(onSessionStart)
      testSessionFinishCh.unsubscribe(onSessionFinish)
      testSuiteStartCh.unsubscribe(onSuiteStart)
      testSuiteFinishCh.unsubscribe(onSuiteFinish)
    }
  })

  it('reports a suite that fails after Mocha loads but before requesting configuration', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const testSuiteStartCh = channel('ci:mocha:test-suite:start')
    const testSuiteFinishCh = channel('ci:mocha:test-suite:finish')
    const sessionFinishes = []
    const suiteStarts = []
    const suiteFinishes = []

    function onTestFinish () {}
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }
    function onSuiteStart (event) {
      suiteStarts.push(event)
    }
    function onSuiteFinish (event) {
      suiteFinishes.push(event)
    }

    testFinishCh.subscribe(onTestFinish)
    testSessionFinishCh.subscribe(onSessionFinish)
    testSuiteStartCh.subscribe(onSuiteStart)
    testSuiteFinishCh.subscribe(onSuiteFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const file = path.join(process.cwd(), 'load-fail.spec.js')
      const worker = createWorker()

      registerWorker(localRunner, worker, file)
      worker.emit('message', {
        name: WORKER_READY,
        content: { frameworkVersion: '10.8.2' },
      })
      worker.emit('exit', { exitCode: 1, retries: 0 })

      await finishLocalRunner(localRunner)

      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'fail')
      assert.deepStrictEqual(suiteStarts.map(event => event.testSuiteAbsolutePath), [file])
      assert.deepStrictEqual(suiteFinishes.map(event => event.status), ['fail'])
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      testSessionFinishCh.unsubscribe(onSessionFinish)
      testSuiteStartCh.unsubscribe(onSuiteStart)
      testSuiteFinishCh.unsubscribe(onSuiteFinish)
    }
  })

  it('reports LocalRunner.run rejections before a worker exists', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const sessionFinishes = []
    const runError = new Error('worker spawn failed')

    function onTestFinish () {}
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const runContext = {
        self: localRunner,
        arguments: [{ specs: [path.join(process.cwd(), 'first.spec.js')] }],
      }
      const runCh = tracingChannel('orchestrion:@wdio/local-runner:LocalRunner_run')

      runCh.start.publish(runContext)
      runContext.error = runError
      runCh.asyncEnd.publish(runContext)

      await finishLocalRunner(localRunner)

      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'fail')
      assert.strictEqual(sessionFinishes[0].error, runError)
      assert.strictEqual(sessionFinishes[0].isParallel, false)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('reports LocalRunner.shutdown rejections after coordinator completion', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const sessionFinishes = []
    const shutdownError = new Error('shutdown failed')

    function onTestFinish () {}
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const runContext = {
        self: localRunner,
        arguments: [{ specs: [] }],
      }

      tracingChannel('orchestrion:@wdio/local-runner:LocalRunner_run').start.publish(runContext)
      await finishLocalRunner(localRunner, shutdownError)

      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'fail')
      assert.strictEqual(sessionFinishes[0].error, shutdownError)
      assert.strictEqual(sessionFinishes[0].isParallel, false)
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })

  it('waits for in-flight coordinator initialization during shutdown', async () => {
    const testFinishCh = channel('ci:mocha:test:finish')
    const libraryConfigurationCh = channel('ci:mocha:library-configuration')
    const testSessionFinishCh = channel('ci:mocha:session:finish')
    const sessionFinishes = []
    let completeConfiguration

    function onTestFinish () {}
    function onLibraryConfiguration (request) {
      completeConfiguration = request.onDone
    }
    function onSessionFinish (event) {
      sessionFinishes.push(event)
      event.onDone()
    }

    testFinishCh.subscribe(onTestFinish)
    libraryConfigurationCh.subscribe(onLibraryConfiguration)
    testSessionFinishCh.subscribe(onSessionFinish)

    try {
      require('../src/webdriverio')

      const localRunner = {
        config: {
          framework: 'mocha',
          rootDir: process.cwd(),
        },
      }
      const worker = createWorker()

      registerWorker(localRunner, worker, path.join(process.cwd(), 'first.spec.js'))
      worker.emit('message', { name: WORKER_READY })

      const shutdownPromise = finishLocalRunner(localRunner)

      assert.strictEqual(sessionFinishes.length, 0)
      completeConfiguration({ repositoryRoot: process.cwd() })
      await shutdownPromise

      assert.strictEqual(sessionFinishes.length, 1)
      assert.strictEqual(sessionFinishes[0].status, 'skip')
    } finally {
      testFinishCh.unsubscribe(onTestFinish)
      libraryConfigurationCh.unsubscribe(onLibraryConfiguration)
      testSessionFinishCh.unsubscribe(onSessionFinish)
    }
  })
})

/**
 * Creates a fake WebdriverIO worker instance.
 *
 * @returns {EventEmitter & {childProcess: object, sentMessages: object[]}}
 */
function createWorker () {
  const worker = new EventEmitter()
  worker.sentMessages = []
  worker.childProcess = {
    connected: true,
    send (message, onDone) {
      worker.sentMessages.push(message)
      onDone?.()
    },
  }
  return worker
}

/**
 * Creates a configured Jasmine worker plugin with observable test spans.
 *
 * @param {object} libraryConfig
 * @param {object} [options]
 * @param {object} [options.exporter]
 * @param {object} [options.testOptimization]
 * @param {typeof MochaPlugin} [options.Plugin]
 * @returns {{plugin: MochaPlugin, spans: object[]}}
 */
function createJasminePlugin (libraryConfig, options = {}) {
  const { exporter = {}, testOptimization = {}, Plugin = MochaPlugin } = options
  const plugin = new Plugin({ _exporter: exporter }, { testOptimization })
  const spans = []
  sinon.stub(plugin, 'startTestSpan').callsFake(() => {
    const tags = { 'span.type': 'test' }
    const traceId = String(spans.length + 1)
    const context = {
      _isFinished: false,
      _trace: { started: [] },
      getTag: name => tags[name],
      getTags: () => tags,
      toTraceId: () => traceId,
    }
    const span = {
      context: () => context,
      _getTime: () => Date.now(),
      finish: () => {
        context._isFinished = true
      },
      setTag: (name, value) => {
        tags[name] = value
      },
    }
    context._trace.started.push(span)
    spans.push(span)
    return span
  })
  plugin.configure({ enabled: true, tracing: {} })
  channel('ci:mocha:worker:configuration').publish({
    libraryConfig,
    repositoryRoot: process.cwd(),
    specs: [],
    testFramework: 'webdriverio',
    testFrameworkAdapter: 'jasmine',
  })
  return { plugin, spans }
}

/**
 * Creates a Jasmine reporter result.
 *
 * @param {string} id
 * @param {string} file
 * @param {string} status
 * @returns {object}
 */
function createJasmineResult (id, file, status) {
  return {
    description: id,
    file,
    fullName: id,
    id,
    status,
  }
}

/**
 * Reports the start of a Jasmine spec.
 *
 * @param {object} result
 * @param {string} file
 */
function reportJasmineSpecStarted (result, file) {
  channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specStarted:end').publish({
    arguments: [result],
    self: { _specs: [file] },
  })
}

/**
 * Publishes the LocalRunner.run lifecycle for one worker.
 *
 * @param {object} localRunner
 * @param {object} worker
 * @param {string|string[]} file
 */
function registerWorker (localRunner, worker, file) {
  const specs = Array.isArray(file) ? file : [file]
  const context = {
    self: localRunner,
    arguments: [{ specs }],
  }
  const runCh = tracingChannel('orchestrion:@wdio/local-runner:LocalRunner_run')
  runCh.start.publish(context)
  context.result = worker
  runCh.asyncEnd.publish(context)
}

/**
 * Publishes LocalRunner.shutdown completion and waits for the coordinator callback.
 *
 * @param {object} localRunner
 * @param {unknown} [error]
 * @returns {Promise<void>}
 */
function finishLocalRunner (localRunner, error) {
  const context = { self: localRunner, error }
  tracingChannel('orchestrion:@wdio/local-runner:LocalRunner_shutdown').asyncEnd.publish(context)
  const callback = error ? context.rejectCallback : context.resolveCallback
  return new Promise(callback)
}

/**
 * Requests execution configuration from the coordinator.
 *
 * @param {EventEmitter} worker
 * @param {string|string[]} file
 * @param {string} requestId
 */
function requestConfiguration (worker, file, requestId) {
  const files = Array.isArray(file) ? file : [file]
  worker.emit('message', {
    origin: 'datadog',
    name: 'workerEvent',
    args: {
      name: CONFIGURATION_REQUEST,
      content: {
        files,
        frameworkVersion: '10.8.2',
        requestId,
      },
    },
  })
}

/**
 * Reports a suite result to the coordinator.
 *
 * @param {EventEmitter} worker
 * @param {string} file
 * @param {string} [status]
 * @param {{message?: string, stack?: string}} [error]
 */
function reportSuiteFinish (worker, file, status = 'pass', error) {
  worker.emit('message', {
    origin: 'datadog',
    name: 'workerEvent',
    args: {
      name: SUITE_FINISH,
      content: {
        results: [{ error, file, status }],
      },
    },
  })
}
