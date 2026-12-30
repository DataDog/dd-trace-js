'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { runInNewContext } = require('node:vm')

const { describe, it, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const realInstrument = require('../../../datadog-instrumentations/src/helpers/instrument')
const { channel } = realInstrument
const {
  GIT_COMMIT_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_TAG,
} = require('../../src/plugins/util/tags')
const {
  TEST_CODE_OWNERS,
  TEST_IS_NEW,
  TEST_IS_RUM_ACTIVE,
  TEST_NAME,
  TEST_SOURCE_END,
  TEST_SOURCE_FILE,
  TEST_SOURCE_START,
  TEST_SUITE,
} = require('../../src/plugins/util/test')
const {
  TELEMETRY_EVENT_CREATED,
  TELEMETRY_EVENT_FINISHED,
} = require('../../src/ci-visibility/telemetry')

require('../setup/core')

function createSpanStub (tags = {}, traceId = '100', spanId = '200') {
  const spanTags = { ...tags }
  return {
    _tags: spanTags,
    addTags (extraTags) {
      Object.assign(spanTags, extraTags)
    },
    setTag (key, value) {
      spanTags[key] = value
    },
    finish: sinon.spy(),
    context () {
      return {
        _traceId: traceId,
        _spanId: spanId,
        _trace: { startTime: 0, ticks: 0, finished: [], started: [] },
        getTag (key) {
          return spanTags[key]
        },
        getTags () {
          return spanTags
        },
        toTraceId () {
          return traceId
        },
        toSpanId () {
          return spanId
        },
      }
    },
  }
}

function createTracerStub (overrides = {}) {
  const startedSpans = []
  return {
    startedSpans,
    _config: { testOptimization: {}, ...(overrides._config || {}) },
    _exporter: {
      addMetadataTags: sinon.spy(),
      export: sinon.spy(),
      flush: sinon.stub().callsArg(0),
      ...(overrides._exporter || {}),
    },
    extract: sinon.stub().returns({}),
    startSpan (name, options = {}) {
      const span = createSpanStub(options.tags || {})
      span._name = name
      span._options = options
      startedSpans.push(span)
      return span
    },
  }
}

describe('Test Optimization worker startup handoff', () => {
  afterEach(() => {
    sinon.restore()
  })

  it('hands off repositoryRoot and codeOwnersEntries from Jest coordinator to Jest worker', () => {
    const getRepositoryRoot = sinon.stub()
    const getCodeOwnersFileEntries = sinon.stub()
    const CiPlugin = proxyquire('../../src/plugins/ci_plugin', {
      './util/git': { getRepositoryRoot },
      './util/test': {
        ...require('../../src/plugins/util/test'),
        getCodeOwnersFileEntries,
      },
    })
    const JestPlugin = proxyquire('../../../datadog-plugin-jest/src', {
      '../../dd-trace/src/plugins/ci_plugin': CiPlugin,
    })

    const codeOwnersEntries = [{ pattern: 'subproject/*.spec.js', owners: ['@team-jest'] }]
    const coordinatorTracer = createTracerStub()
    const coordinator = new JestPlugin(coordinatorTracer, coordinatorTracer._config)
    coordinator.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'agent_proxy' } }, false)
    coordinator.repositoryRoot = '/repo'
    coordinator.codeOwnersEntries = codeOwnersEntries
    coordinator.testSessionSpan = createSpanStub()
    coordinator.testModuleSpan = createSpanStub()

    const projectOptions = [{}]
    try {
      channel('ci:jest:session:configuration').publish(projectOptions)
    } finally {
      coordinator.configure({ enabled: false, tracing: {} }, false)
    }
    assert.strictEqual(projectOptions[0]._ddRepositoryRoot, '/repo')
    assert.strictEqual(projectOptions[0]._ddCodeOwnersEntries, codeOwnersEntries)

    getRepositoryRoot.resetHistory()
    getCodeOwnersFileEntries.resetHistory()

    const workerTracer = createTracerStub()
    const worker = new JestPlugin(workerTracer, workerTracer._config)
    worker.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'jest_worker' } }, false)

    try {
      channel('ci:jest:test-suite:start').publish({
        testSuite: 'example.spec.js',
        testSourceFile: 'subproject/example.spec.js',
        testEnvironmentOptions: projectOptions[0],
        frameworkVersion: '29.7.0',
        testSuiteAbsolutePath: '/repo/subproject/example.spec.js',
      })

      assert.strictEqual(worker.repositoryRoot, '/repo')
      assert.strictEqual(worker.codeOwnersEntries, codeOwnersEntries)
      sinon.assert.notCalled(getRepositoryRoot)
      sinon.assert.notCalled(getCodeOwnersFileEntries)

      const workerSuiteSpan = workerTracer.startedSpans.find(span => span._name === 'jest.test_suite')
      assert.strictEqual(workerSuiteSpan.context().getTag(TEST_CODE_OWNERS), JSON.stringify(['@team-jest']))
    } finally {
      worker.configure({ enabled: false, tracing: {} }, false)
    }
  })

  it('syncs git metadata, CODEOWNERS, and test telemetry in Playwright coordinator worker reports', () => {
    const incrementCountMetric = sinon.stub()
    const CiPlugin = proxyquire('../../src/plugins/ci_plugin', {
      '../ci-visibility/telemetry': {
        ...require('../../src/ci-visibility/telemetry'),
        incrementCountMetric,
      },
    })
    const PlaywrightPlugin = proxyquire('../../../datadog-plugin-playwright/src', {
      '../../dd-trace/src/plugins/ci_plugin': CiPlugin,
    })

    const workerTracer = createTracerStub({
      _config: { DD_PLAYWRIGHT_WORKER: '1', testOptimization: {} },
    })
    const worker = new PlaywrightPlugin(workerTracer, workerTracer._config)
    worker.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'playwright_worker' } }, false)

    try {
      const workerSpan = worker.startTestSpan(
        'renders page',
        '/repo/subproject/tests/app.spec.js',
        'tests/app.spec.js',
        'tests/app.spec.js',
        12,
        'chromium',
        '/repo/subproject/tests/app.spec.js'
      )
      channel('ci:playwright:test:finish').publish({
        span: workerSpan,
        testStatus: 'pass',
        steps: [],
        isNew: true,
        finalStatus: 'pass',
      })
      sinon.assert.notCalled(incrementCountMetric)
    } finally {
      worker.configure({ enabled: false, tracing: {} }, false)
    }

    const coordinatorTracer = createTracerStub()
    const coordinator = new PlaywrightPlugin(coordinatorTracer, coordinatorTracer._config)
    coordinator.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'agent_proxy' } }, false)
    coordinator.rootDir = '/repo/subproject'
    coordinator.repositoryRoot = '/repo'
    coordinator.codeOwnersEntries = [{ pattern: 'subproject/tests/*.spec.js', owners: ['@team-pw'] }]
    coordinator.frameworkVersion = '1.50.0'
    coordinator.testSessionSpan = createSpanStub()
    coordinator.testModuleSpan = createSpanStub()
    coordinator.testEnvironmentMetadata = {
      ...coordinator.testEnvironmentMetadata,
      [GIT_COMMIT_SHA]: 'coordinator-sha',
    }
    delete coordinator.testEnvironmentMetadata[GIT_TAG]

    try {
      const testSpan = {
        name: 'playwright.test',
        span_id: '10',
        trace_id: '20',
        parent_id: '0',
        meta: {
          [TEST_NAME]: 'renders page',
          [TEST_IS_NEW]: 'true',
          [TEST_IS_RUM_ACTIVE]: 'true',
          [GIT_COMMIT_SHA]: 'stale-worker-sha',
          [GIT_TAG]: 'stale-worker-tag',
          [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
          test_suite_absolute_path: '/repo/subproject/tests/app.spec.js',
          test_source_absolute_path: '/repo/subproject/tests/app.spec.js',
        },
      }
      const stepSpan = {
        name: 'playwright.step',
        span_id: '11',
        trace_id: '20',
        parent_id: '10',
        meta: { 'playwright.step': 'click' },
      }

      channel('ci:playwright:worker:report').publish({
        traces: [[testSpan, stepSpan]],
      })

      sinon.assert.calledOnce(coordinatorTracer._exporter.export)
      const [exportedTestSpan, exportedStepSpan] = coordinatorTracer._exporter.export.firstCall.args[0]
      assert.strictEqual(exportedTestSpan.meta[GIT_COMMIT_SHA], 'coordinator-sha')
      assert.strictEqual(exportedTestSpan.meta[GIT_TAG], undefined)
      assert.strictEqual(exportedTestSpan.meta[GIT_PULL_REQUEST_BASE_BRANCH], 'main')
      assert.strictEqual(exportedTestSpan.meta[TEST_SUITE], 'tests/app.spec.js')
      assert.strictEqual(exportedTestSpan.meta[TEST_SOURCE_FILE], 'subproject/tests/app.spec.js')
      assert.strictEqual(exportedTestSpan.meta[TEST_CODE_OWNERS], JSON.stringify(['@team-pw']))
      assert.strictEqual(exportedStepSpan.meta[GIT_COMMIT_SHA], undefined)

      sinon.assert.calledWithMatch(incrementCountMetric, TELEMETRY_EVENT_CREATED, {
        testLevel: 'test',
        testFramework: 'playwright',
        hasCodeOwners: true,
      })
      sinon.assert.calledWithMatch(incrementCountMetric, TELEMETRY_EVENT_FINISHED, {
        testLevel: 'test',
        testFramework: 'playwright',
        hasCodeOwners: true,
        isNew: true,
        isRum: true,
        browserDriver: 'playwright',
      })
    } finally {
      coordinator.configure({ enabled: false, tracing: {} }, false)
    }
  })

  it('applies coordinator repositoryRoot and codeOwnersEntries in Mocha workers without wiping libraryConfig', () => {
    const getRepositoryRoot = sinon.stub()
    const getCodeOwnersFileEntries = sinon.stub()
    const CiPlugin = proxyquire('../../src/plugins/ci_plugin', {
      './util/git': { getRepositoryRoot },
      './util/test': {
        ...require('../../src/plugins/util/test'),
        getCodeOwnersFileEntries,
      },
    })
    const MochaPlugin = proxyquire('../../../datadog-plugin-mocha/src', {
      '../../dd-trace/src/plugins/ci_plugin': CiPlugin,
    })

    const codeOwnersEntries = [{ pattern: 'specs/*.js', owners: ['@team-mocha'] }]
    const workerTracer = createTracerStub()
    const worker = new MochaPlugin(workerTracer, workerTracer._config)
    worker.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'mocha_worker' } }, false)
    worker.libraryConfig = { isKnownTestsEnabled: true }
    worker.testFramework = 'mocha'

    try {
      channel('ci:mocha:worker:configuration').publish({
        repositoryRoot: '/repo',
        codeOwnersEntries,
      })

      assert.strictEqual(worker.repositoryRoot, '/repo')
      assert.strictEqual(worker.codeOwnersEntries, codeOwnersEntries)
      assert.deepStrictEqual(worker.libraryConfig, { isKnownTestsEnabled: true })
      assert.strictEqual(worker.testFramework, 'mocha')
      sinon.assert.notCalled(getRepositoryRoot)
      sinon.assert.notCalled(getCodeOwnersFileEntries)
      assert.strictEqual(
        worker.getCodeOwners({ [TEST_SOURCE_FILE]: 'specs/example.js' }),
        JSON.stringify(['@team-mocha'])
      )
    } finally {
      worker.configure({ enabled: false, tracing: {} }, false)
    }
  })

  it('matches WebdriverIO Jasmine declarations to spec starts by id, even in reverse order', () => {
    const MochaPlugin = require('../../../datadog-plugin-mocha/src')
    const tracer = createTracerStub()
    const worker = new MochaPlugin(tracer, tracer._config)
    const file = require.resolve('../../../../integration-tests/webdriverio/fixtures/jasmine-statuses.e2e.js')
    const specs = []
    worker.configure({ enabled: true, tracing: {} }, false)
    try {
      runInNewContext(readFileSync(file, 'utf8'), {
        require: name => name === 'dd-trace' ? tracer : require(name),
        describe: (name, declare) => declare(),
        it (name, fn) {
          const result = { id: `spec${specs.length}`, description: name }
          specs.push(result)
          channel('tracing:orchestrion:@wdio/utils:runSpec:end').publish({ arguments: [name, fn], result })
        },
        xit () {},
      }, { filename: file })
      channel('ci:mocha:worker:configuration').publish({
        libraryConfig: {},
        repositoryRoot: process.cwd(),
        specs: [file],
        testFramework: 'webdriverio',
        testFrameworkAdapter: 'jasmine',
      })
      for (const result of specs.reverse()) {
        channel('tracing:orchestrion:@wdio/jasmine-framework:JasmineReporter_specStarted:end').publish({
          arguments: [result],
          self: { _specs: [file] },
        })
      }
      assert.deepStrictEqual(tracer.startedSpans.map(span => [
        span.context().getTag(TEST_SOURCE_START), span.context().getTag(TEST_SOURCE_END),
      ]), [[15, 17], [8, 13]])
    } finally {
      worker.configure({ enabled: false, tracing: {} }, false)
    }
  })

  it('applies coordinator repositoryRoot and codeOwnersEntries in Cucumber workers', () => {
    const getRepositoryRoot = sinon.stub()
    const getCodeOwnersFileEntries = sinon.stub()
    const CiPlugin = proxyquire('../../src/plugins/ci_plugin', {
      './util/git': { getRepositoryRoot },
      './util/test': {
        ...require('../../src/plugins/util/test'),
        getCodeOwnersFileEntries,
      },
    })
    const CucumberPlugin = proxyquire('../../../datadog-plugin-cucumber/src', {
      '../../dd-trace/src/plugins/ci_plugin': CiPlugin,
    })

    const codeOwnersEntries = [{ pattern: 'subproject/features/*.feature', owners: ['@team-cucumber'] }]
    const workerTracer = createTracerStub()
    const worker = new CucumberPlugin(workerTracer, workerTracer._config)
    worker.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'cucumber_worker' } }, false)
    worker.sourceRoot = path.join('/repo', 'subproject')

    try {
      channel('ci:cucumber:worker:configuration').publish({
        repositoryRoot: '/repo',
        codeOwnersEntries,
      })

      assert.strictEqual(worker.repositoryRoot, '/repo')
      assert.strictEqual(worker.codeOwnersEntries, codeOwnersEntries)
      sinon.assert.notCalled(getRepositoryRoot)
      sinon.assert.notCalled(getCodeOwnersFileEntries)

      const scenario = {
        id: 'scenario',
        location: { line: 3 },
        steps: [{ location: { line: 4 }, docString: { location: { line: 5 }, content: 'a\nb' } }],
      }
      const outline = {
        id: 'outline',
        location: { line: 10 },
        steps: [{ location: { line: 11 } }],
        examples: [{ location: { line: 12 }, tableBody: [{ location: { line: 14 } }, { location: { line: 15 } }] }],
      }
      const ctx = {
        testName: 'runs scenario',
        testFileAbsolutePath: path.join('/repo', 'subproject', 'features', 'app.feature'),
        feature: {
          location: { line: 1 },
          children: [{ rule: { children: [{ scenario }, { scenario: outline }] } }],
        },
        scenarioId: 'scenario',
        isParallel: true,
      }
      channel('ci:cucumber:test:start').runStores(ctx, () => {})

      const span = workerTracer.startedSpans.find(startedSpan => startedSpan._name === 'cucumber.test')
      assert.strictEqual(span.context().getTag(TEST_SOURCE_FILE), 'subproject/features/app.feature')
      assert.strictEqual(span.context().getTag(TEST_SOURCE_START), 3)
      assert.strictEqual(span.context().getTag(TEST_SOURCE_END), 8)
      assert.strictEqual(span.context().getTag(TEST_CODE_OWNERS), JSON.stringify(['@team-cucumber']))
      channel('ci:cucumber:test:start').runStores({ ...ctx, scenarioId: 'outline', testName: 'outline' }, () => {})
      const outlineSpan = workerTracer.startedSpans.at(-1)
      assert.strictEqual(outlineSpan.context().getTag(TEST_SOURCE_START), 10)
      assert.strictEqual(outlineSpan.context().getTag(TEST_SOURCE_END), 15)
    } finally {
      worker.configure({ enabled: false, tracing: {} }, false)
    }
  })

  it('forwards repositoryRoot and codeOwnersEntries from Mocha main to parallel worker', async () => {
    const mainHooks = []
    const workerHooks = []
    const mainCommon = proxyquire('../../../datadog-instrumentations/src/mocha/common', {
      '../helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { mainHooks.push({ target, hook }) },
      },
    })
    const workerCommon = proxyquire('../../../datadog-instrumentations/src/mocha/common', {
      '../helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { workerHooks.push({ target, hook }) },
      },
    })

    proxyquire('../../../datadog-instrumentations/src/mocha/main', {
      './common': mainCommon,
      '../helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { mainHooks.push({ target, hook }) },
      },
    })
    proxyquire('../../../datadog-instrumentations/src/mocha/worker', {
      './common': workerCommon,
      '../helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { workerHooks.push({ target, hook }) },
      },
    })

    const codeOwnersEntries = [{ pattern: 'specs/*.js', owners: ['@team-mocha'] }]
    const libraryConfigCh = channel('ci:mocha:library-configuration')
    const testFinishCh = channel('ci:mocha:test:finish')
    const sessionStartCh = channel('ci:mocha:session:start')
    const workerConfigCh = channel('ci:mocha:worker:configuration')

    const onLibraryConfig = ({ onDone }) => {
      onDone({
        err: new Error('offline'),
        repositoryRoot: '/repo',
        codeOwnersEntries,
      })
    }
    const noop = () => {}
    const receivedWorkerConfigs = []
    const onWorkerConfig = payload => receivedWorkerConfigs.push(payload)

    libraryConfigCh.subscribe(onLibraryConfig)
    testFinishCh.subscribe(noop)
    sessionStartCh.subscribe(noop)
    workerConfigCh.subscribe(onWorkerConfig)

    try {
      const parallelRunnerHook = mainHooks.find(({ target }) =>
        target.filePattern && String(target.filePattern).includes('parallel-buffered-runner')
      )
      const poolHook = mainHooks.find(({ target }) =>
        target.filePattern && String(target.filePattern).includes('buffered-worker-pool')
      )
      const workerRunHook = workerHooks.find(({ target }) =>
        target.filePattern && String(target.filePattern).includes('lib/mocha')
      )

      let resolveMainRun
      class FakeParallelBufferedRunner {
        prependOnceListener () {}

        run () {
          resolveMainRun?.()
          return this
        }
      }
      parallelRunnerHook.hook(FakeParallelBufferedRunner, '10.8.0')

      const mainRunDone = new Promise(resolve => { resolveMainRun = resolve })
      new FakeParallelBufferedRunner().run(() => {}, { files: [], options: {} })
      await mainRunDone

      let forwardedWorkerArgs
      class FakeBufferedWorkerPool {
        async run (testSuiteAbsolutePath, workerArgs) {
          forwardedWorkerArgs = workerArgs
          return { events: [] }
        }
      }
      poolHook.hook({ BufferedWorkerPool: FakeBufferedWorkerPool }, '10.8.0')

      const pool = new FakeBufferedWorkerPool()
      await pool.run('/repo/specs/a.spec.js', { timeout: 2000 })

      assert.strictEqual(forwardedWorkerArgs._ddRepositoryRoot, '/repo')
      assert.strictEqual(forwardedWorkerArgs._ddCodeOwnersEntries, codeOwnersEntries)

      class FakeWorkerMocha {
        constructor (options) {
          this.options = options
        }

        ui () {}

        run () {
          return {}
        }
      }
      workerRunHook.hook(FakeWorkerMocha, '10.8.0')

      const firstWorkerMocha = new FakeWorkerMocha({ ...forwardedWorkerArgs })
      firstWorkerMocha.run()
      assert.strictEqual('_ddRepositoryRoot' in firstWorkerMocha.options, false)
      assert.strictEqual('_ddCodeOwnersEntries' in firstWorkerMocha.options, false)

      const secondWorkerMocha = new FakeWorkerMocha({ ...forwardedWorkerArgs })
      secondWorkerMocha.run()
      assert.strictEqual('_ddRepositoryRoot' in secondWorkerMocha.options, false)
      assert.strictEqual('_ddCodeOwnersEntries' in secondWorkerMocha.options, false)

      assert.deepStrictEqual(receivedWorkerConfigs, [
        { repositoryRoot: '/repo', codeOwnersEntries },
      ])
    } finally {
      libraryConfigCh.unsubscribe(onLibraryConfig)
      testFinishCh.unsubscribe(noop)
      sessionStartCh.unsubscribe(noop)
      workerConfigCh.unsubscribe(onWorkerConfig)
    }
  })

  it('forwards repositoryRoot and codeOwnersEntries through Cucumber parallel worldParameters', async () => {
    const hooks = []
    proxyquire('../../../datadog-instrumentations/src/cucumber', {
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { hooks.push({ target, hook }) },
      },
    })

    const codeOwnersEntries = [{ pattern: 'features/*.feature', owners: ['@team-cucumber'] }]
    const libraryConfigCh = channel('ci:cucumber:library-configuration')
    const sessionFinishCh = channel('ci:cucumber:session:finish')
    const workerConfigCh = channel('ci:cucumber:worker:configuration')

    const onLibraryConfig = ({ onDone }) => {
      onDone({
        libraryConfig: {},
        repositoryRoot: '/repo',
        codeOwnersEntries,
      })
    }
    const onSessionFinish = ({ onDone }) => onDone()
    const receivedWorkerConfigs = []
    const onWorkerConfig = payload => receivedWorkerConfigs.push(payload)

    libraryConfigCh.subscribe(onLibraryConfig)
    sessionFinishCh.subscribe(onSessionFinish)
    workerConfigCh.subscribe(onWorkerConfig)

    try {
      const coordinatorHook = hooks.find(({ target }) => target.file === 'lib/runtime/coordinator.js')
      const eventDataCollectorHook = hooks.find(({ target }) =>
        target.file === 'lib/formatter/helpers/event_data_collector.js'
      )
      const adapterHook = hooks.find(({ target }) =>
        target.file === 'lib/runtime/parallel/adapter.js' && target.versions.includes('>=11.0.0 <13.0.0')
      )
      const workerHook = hooks.find(({ target }) => target.file === 'lib/runtime/parallel/worker.js')

      class FakeEventDataCollector {
        parseEnvelope () {}
        getTestCaseAttempts () { return [] }
      }
      eventDataCollectorHook.hook({ default: FakeEventDataCollector }, '11.2.0')
      new FakeEventDataCollector().parseEnvelope({})

      class FakeCoordinator {
        constructor () {
          this.options = { retry: 0 }
          this.sourcedPickles = []
        }

        async run () {
          return true
        }
      }
      coordinatorHook.hook({ Coordinator: FakeCoordinator }, '11.2.0')
      await new FakeCoordinator().run()

      class FakeChildProcessAdapter {
        constructor () {
          this.options = {}
        }

        startWorker () {}
        parseWorkerMessage () {}
      }
      adapterHook.hook({ ChildProcessAdapter: FakeChildProcessAdapter }, '11.2.0')

      const adapter = new FakeChildProcessAdapter()
      adapter.startWorker()
      assert.strictEqual(adapter.options.worldParameters._ddRepositoryRoot, '/repo')
      assert.strictEqual(adapter.options.worldParameters._ddCodeOwnersEntries, codeOwnersEntries)

      class FakeChildProcessWorker {
        constructor (options) {
          this.options = options
        }

        async initialize () {}
      }
      workerHook.hook({ ChildProcessWorker: FakeChildProcessWorker }, '11.2.0')

      const worker = new FakeChildProcessWorker({ worldParameters: adapter.options.worldParameters })
      await worker.initialize()
      await worker.initialize()

      assert.deepStrictEqual(receivedWorkerConfigs, [
        { repositoryRoot: '/repo', codeOwnersEntries },
      ])
    } finally {
      libraryConfigCh.unsubscribe(onLibraryConfig)
      sessionFinishCh.unsubscribe(onSessionFinish)
      workerConfigCh.unsubscribe(onWorkerConfig)
    }
  })

  it('hides _ddCodeOwnersEntries from Jest createScriptTransformer config hashing', () => {
    const hooks = []
    proxyquire('../../../datadog-instrumentations/src/jest', {
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { hooks.push({ target, hook }) },
      },
    })

    const transformHook = hooks.find(({ target }) => target.name === '@jest/transform')
    let seenOptions
    const transformPkg = {
      createScriptTransformer (config) {
        seenOptions = { ...config.testEnvironmentOptions }
        return 'transformer'
      },
    }
    transformHook.hook(transformPkg, '29.7.0')

    const codeOwnersEntries = [{ pattern: '*.spec.js', owners: ['@team-jest'] }]
    const testEnvironmentOptions = {
      _ddRepositoryRoot: '/repo',
      _ddCodeOwnersEntries: codeOwnersEntries,
      customOption: 'keep',
    }
    const result = transformPkg.createScriptTransformer({ testEnvironmentOptions })

    assert.strictEqual(result, 'transformer')
    assert.deepStrictEqual(seenOptions, { customOption: 'keep' })
    assert.strictEqual(testEnvironmentOptions._ddRepositoryRoot, '/repo')
    assert.strictEqual(testEnvironmentOptions._ddCodeOwnersEntries, codeOwnersEntries)
  })
})
