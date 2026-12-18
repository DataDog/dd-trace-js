'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const {
  VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE,
} = require('../../../dd-trace/src/plugins/util/test')

describe('vitest worker EFD suite admission IPC', () => {
  let originalSend
  let originalGlobalSetTimeout
  let originalGlobalClearTimeout
  let initialMessageListeners
  let clock

  beforeEach(() => {
    originalSend = process.send
    originalGlobalSetTimeout = globalThis.setTimeout
    originalGlobalClearTimeout = globalThis.clearTimeout
    initialMessageListeners = new Set(process.listeners('message'))
  })

  afterEach(() => {
    clock?.restore()
    clock = undefined
    globalThis.setTimeout = originalGlobalSetTimeout
    globalThis.clearTimeout = originalGlobalClearTimeout
    if (originalSend === undefined) {
      delete process.send
    } else {
      process.send = originalSend
    }
    for (const listener of process.listeners('message')) {
      if (!initialMessageListeners.has(listener)) {
        process.off('message', listener)
      }
    }
  })

  function createRunner () {
    const hooks = []
    const realInstrument = require('../../src/helpers/instrument')
    const realVitestUtil = require('../../src/vitest-util')

    proxyquire('../../src/vitest-worker', {
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { hooks.push({ target, hook }) },
      },
      './vitest-util': {
        ...realVitestUtil,
        getProvidedContext: () => ({
          isEarlyFlakeDetectionEnabled: true,
          isKnownTestsEnabled: true,
          isEfdSuiteAdmissionEnabled: true,
          earlyFlakeDetectionRetryPolicy: {
            durationRetryCounts: [{ durationLimitMs: 5000, retryCount: 2 }],
            schedulingRetryCount: 2,
          },
          testPropertiesByFilepath: {
            '/repo/new.test.js': { knownTests: [] },
          },
        }),
      },
    })

    class VitestTestRunner {
      async onBeforeRunTask () {}
      onAfterRunTask () {}
      async onBeforeTryTask () {}
      async onAfterTryTask () {}
    }

    const hook = hooks.find(({ target }) => target.file === 'dist/runners.js').hook
    hook({ VitestTestRunner }, '3.2.0')
    return new VitestTestRunner()
  }

  function createTask (name = 'new test') {
    const file = {
      filepath: '/repo/new.test.js',
      tasks: [],
    }
    const task = {
      type: 'test',
      name,
      mode: 'run',
      file,
      meta: {},
    }
    file.tasks.push(task)
    return task
  }

  it('uses captured timers even when global timers are replaced after load', async () => {
    clock = sinon.useFakeTimers()
    const sent = []
    process.send = (message) => { sent.push(message) }

    const runner = createRunner()
    globalThis.setTimeout = () => {
      throw new Error('Must not use globalThis.setTimeout')
    }
    globalThis.clearTimeout = () => {
      throw new Error('Must not use globalThis.clearTimeout')
    }

    const task = createTask()
    const pending = runner.onBeforeRunTask(task)

    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0][0], VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE)
    assert.strictEqual(clock.countTimers(), 1)

    clock.tick(5000)
    await pending

    assert.strictEqual(clock.countTimers(), 0)
    assert.strictEqual(task.repeats, undefined)
  })

  it('settles immediately and clears its timeout on async process.send error', async () => {
    clock = sinon.useFakeTimers()
    process.send = (_message, callback) => {
      callback(new Error('EPIPE'))
    }

    const runner = createRunner()
    const task = createTask('async fail')
    await runner.onBeforeRunTask(task)

    assert.strictEqual(clock.countTimers(), 0)
    assert.strictEqual(task.repeats, undefined)
  })
})

describe('vitest worker TIA code coverage', () => {
  let originalVitestWorker
  let cleanups

  beforeEach(() => {
    originalVitestWorker = globalThis.__vitest_worker__
    cleanups = []
  })

  afterEach(() => {
    for (const cleanup of cleanups.reverse()) {
      cleanup()
    }
    if (originalVitestWorker === undefined) {
      delete globalThis.__vitest_worker__
    } else {
      globalThis.__vitest_worker__ = originalVitestWorker
    }
  })

  function coveredScript (url, count = 1) {
    return {
      url,
      functions: [{ ranges: [{ count }] }],
    }
  }

  function createEvaluatedModules (nodes) {
    const fileToModulesMap = new Map()
    const idToModuleMap = new Map()
    const urlToIdModuleMap = new Map()

    for (const node of nodes) {
      if (node.id) idToModuleMap.set(node.id, node)
      if (node.url) urlToIdModuleMap.set(node.url, node)
      const fileKey = node.file ?? node.meta?.file
      if (typeof fileKey === 'string') {
        if (!fileToModulesMap.has(fileKey)) {
          fileToModulesMap.set(fileKey, new Set())
        }
        fileToModulesMap.get(fileKey).add(node)
      }
    }

    return {
      fileToModulesMap,
      idToModuleMap,
      urlToIdModuleMap,
      getModulesByFile: file => fileToModulesMap.get(file),
      getModuleById: id => idToModuleMap.get(id),
      getModuleByUrl: url => urlToIdModuleMap.get(url),
    }
  }

  function createHarness ({
    repositoryRoot = '/repo',
    takeCoverage,
    failTakeCoverage = false,
    startTestsImpl,
    logWarn,
  } = {}) {
    const hooks = []
    const finishPayloads = []
    const realInstrument = require('../../src/helpers/instrument')
    const realVitestUtil = require('../../src/vitest-util')
    const realLog = require('../../../dd-trace/src/log')

    class FakeInspectorSession {
      connect () {}
      disconnect () {}
      post (method, _params, callback) {
        if (method === 'Profiler.takePreciseCoverage') {
          if (failTakeCoverage) {
            callback(new Error('take failed'))
            return
          }
          const result = typeof takeCoverage === 'function' ? takeCoverage() : takeCoverage
          callback(null, { result: result || [] })
          return
        }
        callback(null, {})
      }
    }

    proxyquire('../../src/vitest-worker', {
      'node:inspector': {
        Session: FakeInspectorSession,
      },
      '../../dd-trace/src/log': logWarn ? { ...realLog, warn: logWarn } : realLog,
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { hooks.push({ target, hook }) },
      },
      './vitest-util': {
        ...realVitestUtil,
        getProvidedContext: () => ({
          isCodeCoverageEnabled: true,
          repositoryRoot,
          testPropertiesByFilepath: {},
        }),
      },
    })

    const onSuiteFinish = (payload) => {
      finishPayloads.push(payload)
      payload.onDone()
    }
    realVitestUtil.testSuiteFinishCh.subscribe(onSuiteFinish)
    cleanups.push(() => realVitestUtil.testSuiteFinishCh.unsubscribe(onSuiteFinish))

    const runnerPkg = {
      async startTests (testPaths, runner) {
        if (startTestsImpl) {
          await startTestsImpl(testPaths, runner)
        }
        const filepath = testPaths[0]?.filepath || testPaths[0]
        return [{
          filepath,
          tasks: [],
          result: { state: 'pass' },
        }]
      },
    }

    const startTestsHook = hooks
      .filter(({ target }) => target.name === '@vitest/runner')
      .find(({ hook }) => hook.name === 'wrapStartTests').hook
    startTestsHook(runnerPkg, '4.0.0')

    return {
      startTests: runnerPkg.startTests,
      finishPayloads,
    }
  }

  it('deduplicates V8 script URLs, strips query/hash and /@fs/, resolves symlinks, and filters noise', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-vitest-worker-dedup-'))
    const workspacePkgDir = path.join(tmpRoot, 'packages/ws')
    const workspaceFile = path.join(workspacePkgDir, 'index.mjs')
    const symlinkDir = path.join(tmpRoot, 'node_modules/ws')
    const symlinkFile = path.join(symlinkDir, 'index.mjs')
    const regularNodeModulesFile = path.join(tmpRoot, 'node_modules/ext/index.mjs')
    const srcFile = path.join(tmpRoot, 'src/app.mjs')
    const suiteFile = path.join(tmpRoot, 'test/app.test.mjs')

    fs.mkdirSync(workspacePkgDir, { recursive: true })
    fs.mkdirSync(path.join(tmpRoot, 'node_modules/ext'), { recursive: true })
    fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true })
    fs.mkdirSync(path.join(tmpRoot, 'test'), { recursive: true })
    fs.writeFileSync(workspaceFile, 'export const ws = 1\n')
    fs.writeFileSync(regularNodeModulesFile, 'export const ext = 1\n')
    fs.writeFileSync(srcFile, 'export const app = 1\n')
    fs.writeFileSync(suiteFile, 'export const suite = 1\n')
    fs.symlinkSync(workspacePkgDir, symlinkDir, 'dir')
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))

    const realTmpRoot = fs.realpathSync(tmpRoot)
    const realSrcFile = fs.realpathSync(srcFile)
    const realWorkspaceFile = fs.realpathSync(workspaceFile)

    globalThis.__vitest_worker__ = { config: { isolate: true } }

    const { startTests, finishPayloads } = createHarness({
      repositoryRoot: realTmpRoot,
      takeCoverage: () => [
        coveredScript(pathToFileURL(srcFile).href),
        coveredScript(pathToFileURL(srcFile).href),
        coveredScript(srcFile),
        coveredScript(`${srcFile}?v=1#frag`),
        coveredScript(`/@fs${srcFile}?import`),
        coveredScript(`${pathToFileURL(srcFile).href}?import`),
        coveredScript(symlinkFile),
        coveredScript(workspaceFile),
        coveredScript(path.join(tmpRoot, 'src/uncovered.mjs'), 0),
        coveredScript(regularNodeModulesFile),
        coveredScript('/outside/repo/file.mjs'),
        coveredScript('\0virtual:test'),
        coveredScript('virtual:module'),
        coveredScript('/@vite/client'),
        coveredScript('/@id/something'),
        coveredScript('data:text/javascript,export default 1'),
        coveredScript('node:fs'),
      ],
    })

    await startTests([{ filepath: suiteFile }], {})

    assert.deepStrictEqual(
      finishPayloads[0].coverageFiles.sort(),
      [realWorkspaceFile, realSrcFile].sort()
    )
  })

  for (const location of ['worker', 'moduleRunner']) {
    it(`scopes non-isolated coverage via ${location}.evaluatedModules without cross-suite bleed`, async () => {
      const evaluatedModules = createEvaluatedModules([
        {
          id: '/repo/test/a.test.mjs',
          file: '/repo/test/a.test.mjs',
          evaluated: true,
          imports: new Set(['/repo/src/a-only.mjs', '/repo/src/shared.mjs', '/repo/src/mocked.mjs']),
        },
        {
          id: '/repo/test/b.test.mjs',
          file: '/repo/test/b.test.mjs',
          evaluated: true,
          imports: new Set(['/repo/src/b-only.mjs', '/repo/src/shared.mjs']),
        },
        {
          id: '/repo/src/a-only.mjs',
          file: '/repo/src/a-only.mjs',
          evaluated: true,
          imports: new Set(),
        },
        {
          id: '/repo/src/b-only.mjs',
          file: '/repo/src/b-only.mjs',
          evaluated: true,
          imports: new Set(['/repo/node_modules/pkg/index.mjs', '/outside/lib.mjs', '\0virtual:dep']),
        },
        {
          id: '/repo/src/shared.mjs',
          file: '/repo/src/shared.mjs',
          evaluated: true,
          imports: new Set(['/repo/src/shared-dep.mjs']),
        },
        {
          id: '/repo/src/shared-dep.mjs',
          file: '/repo/src/shared-dep.mjs',
          evaluated: true,
          imports: new Set(['/repo/src/shared.mjs', '/repo/src/shared-dep.mjs']),
        },
        {
          id: '/repo/src/mocked.mjs',
          file: '/repo/src/mocked.mjs',
          evaluated: true,
          meta: { mockedModule: { type: 'manual' } },
          imports: new Set(['/repo/src/mocked-only-dep.mjs']),
        },
        {
          id: '/repo/src/mocked-only-dep.mjs',
          file: '/repo/src/mocked-only-dep.mjs',
          evaluated: true,
          imports: new Set(),
        },
        {
          id: '/repo/src/unevaluated.mjs',
          file: '/repo/src/unevaluated.mjs',
          evaluated: false,
          imports: new Set(['/repo/src/unevaluated-dep.mjs']),
        },
        {
          id: '/repo/test/setup.mjs',
          file: '/repo/test/setup.mjs',
          evaluated: true,
          imports: new Set(['/repo/test/setup-dep.mjs', '/repo/src/unevaluated.mjs']),
        },
        {
          id: '/repo/test/setup-dep.mjs',
          file: '/repo/test/setup-dep.mjs',
          evaluated: true,
          imports: new Set(),
        },
      ])

      globalThis.__vitest_worker__ = {
        config: {
          isolate: false,
          root: '/repo/test',
          setupFiles: './setup.mjs',
        },
        ...(location === 'worker' ? { evaluatedModules } : { moduleRunner: { evaluatedModules } }),
      }

      const v8Runs = [
        [
          coveredScript('/repo/test/a.test.mjs'),
          coveredScript('/repo/src/a-only.mjs'),
          coveredScript('/repo/src/shared.mjs'),
          coveredScript('/repo/src/shared-dep.mjs'),
          coveredScript('/repo/test/setup.mjs'),
          coveredScript('/repo/test/setup-dep.mjs'),
        ],
        [
          coveredScript('/repo/test/b.test.mjs'),
          coveredScript('/repo/src/b-only.mjs'),
        ],
      ]
      let runIndex = 0

      const { startTests, finishPayloads } = createHarness({
        repositoryRoot: '/repo',
        takeCoverage: () => v8Runs[runIndex++],
      })

      await startTests([{ filepath: '/repo/test/a.test.mjs' }], {})
      await startTests([{ filepath: '/repo/test/b.test.mjs' }], {})

      assert.deepStrictEqual(
        finishPayloads[0].coverageFiles.sort(),
        [
          '/repo/src/a-only.mjs',
          '/repo/src/shared-dep.mjs',
          '/repo/src/shared.mjs',
          '/repo/test/a.test.mjs',
          '/repo/test/setup-dep.mjs',
          '/repo/test/setup.mjs',
        ]
      )
      assert.deepStrictEqual(
        finishPayloads[1].coverageFiles.sort(),
        [
          '/repo/src/b-only.mjs',
          '/repo/src/shared-dep.mjs',
          '/repo/src/shared.mjs',
          '/repo/test/b.test.mjs',
          '/repo/test/setup-dep.mjs',
          '/repo/test/setup.mjs',
        ]
      )
    })
  }

  it('tracks per-suite moduleRunner.import cache hits without bleeding across suites or leaking on error', async () => {
    const evaluatedModules = createEvaluatedModules([
      {
        id: '/repo/test/a.test.mjs',
        file: '/repo/test/a.test.mjs',
        evaluated: true,
        imports: new Set(),
      },
      {
        id: '/repo/test/b.test.mjs',
        file: '/repo/test/b.test.mjs',
        evaluated: true,
        imports: new Set(),
      },
      {
        id: '/repo/src/cached-actual.mjs',
        url: '/src/cached-actual.mjs',
        file: '/repo/src/cached-actual.mjs',
        evaluated: true,
        imports: new Set(['/repo/src/cached-actual-dep.mjs']),
      },
      {
        id: '/repo/src/cached-actual-dep.mjs',
        file: '/repo/src/cached-actual-dep.mjs',
        evaluated: true,
        imports: new Set(),
      },
      {
        id: '/repo/src/mocked.mjs',
        url: '/src/mocked.mjs',
        file: '/repo/src/mocked.mjs',
        evaluated: true,
        meta: { mockedModule: { type: 'manual' } },
        imports: new Set(),
      },
    ])

    const moduleRunner = {
      evaluatedModules,
      async import (url) {
        return { url }
      },
    }

    globalThis.__vitest_worker__ = {
      config: {
        isolate: false,
        setupFiles: ['/repo/test/setup-a.mjs'],
      },
      moduleRunner,
    }

    let step = 0
    const { startTests, finishPayloads } = createHarness({
      repositoryRoot: '/repo',
      takeCoverage: () => [coveredScript(step === 1 ? '/repo/test/a.test.mjs' : '/repo/test/b.test.mjs')],
      startTestsImpl: async () => {
        step++
        if (step === 1) {
          await moduleRunner.import('/src/cached-actual.mjs')
          await moduleRunner.import('/src/mocked.mjs')
        } else if (step === 2) {
          await moduleRunner.import('/src/cached-actual.mjs')
          throw new Error('suite failed mid-run')
        }
      },
    })

    await startTests([{ filepath: '/repo/test/a.test.mjs' }], {})
    await assert.rejects(() => startTests([{ filepath: '/repo/test/a.test.mjs' }], {}), {
      message: 'suite failed mid-run',
    })
    await moduleRunner.import('/src/cached-actual.mjs')
    await startTests([{ filepath: '/repo/test/b.test.mjs' }], {})

    assert.deepStrictEqual(
      finishPayloads[0].coverageFiles.sort(),
      [
        '/repo/src/cached-actual-dep.mjs',
        '/repo/src/cached-actual.mjs',
        '/repo/test/a.test.mjs',
      ]
    )
    assert.deepStrictEqual(
      finishPayloads[1].coverageFiles.sort(),
      ['/repo/test/b.test.mjs']
    )
  })

  it('traverses vite-node moduleCache without mutating on cache misses and handles cycles and stubs', async () => {
    let mutatingGetCalls = 0
    class MutatingModuleCacheMap extends Map {
      normalizePath (fsPath) {
        return fsPath.replace(/^\/@fs/, '').split('?')[0]
      }

      get (fsPath) {
        mutatingGetCalls++
        const normalized = this.normalizePath(fsPath)
        if (!super.has(normalized)) {
          super.set(normalized, {})
        }
        return super.get(normalized)
      }
    }

    const moduleCache = new MutatingModuleCacheMap([
      ['/repo/test/a.test.mjs', {
        evaluated: true,
        imports: new Set(['/@fs/repo/src/shared.mjs?v=1', '/repo/src/a-only.mjs', '/repo/src/missing.mjs']),
      }],
      ['/repo/test/b.test.mjs', {
        evaluated: true,
        imports: new Set([
          '/repo/src/shared.mjs',
          '/repo/src/b-only.mjs',
          '/repo/src/empty-stub.mjs',
          'mock:/repo/src/mocked.mjs',
        ]),
      }],
      ['/repo/src/a-only.mjs', { evaluated: true, imports: new Set() }],
      ['/repo/src/b-only.mjs', { evaluated: true, imports: new Set() }],
      ['/repo/src/shared.mjs', {
        evaluated: true,
        imports: new Set(['/repo/src/cycle.mjs']),
      }],
      ['/repo/src/cycle.mjs', {
        evaluated: true,
        imports: new Set(['/repo/src/shared.mjs', '/repo/src/cycle.mjs']),
      }],
      ['/repo/src/empty-stub.mjs', {}],
      ['mock:/repo/src/mocked.mjs', {
        evaluated: true,
        imports: new Set(['/repo/src/mocked-dep.mjs']),
      }],
      ['/repo/src/mocked-dep.mjs', { evaluated: true, imports: new Set() }],
      ['/repo/test/setup.mjs', {
        evaluated: true,
        imports: new Set(['/repo/test/setup-dep.mjs']),
      }],
      ['/repo/test/setup-dep.mjs', {
        evaluated: true,
        externalize: 'file:///repo/test/setup-dep.mjs',
        imports: new Set(),
      }],
    ])

    const initialSize = moduleCache.size
    globalThis.__vitest_worker__ = {
      config: {
        pool: 'forks',
        poolOptions: { forks: { isolate: false } },
        setupFiles: ['/repo/test/setup.mjs'],
      },
      moduleCache,
    }

    const v8Runs = [
      [coveredScript('/repo/test/a.test.mjs'), coveredScript('/repo/src/a-only.mjs')],
      [coveredScript('/repo/test/b.test.mjs'), coveredScript('/repo/src/b-only.mjs')],
    ]
    let runIndex = 0

    const { startTests, finishPayloads } = createHarness({
      repositoryRoot: '/repo',
      takeCoverage: () => v8Runs[runIndex++],
    })

    await startTests(['/repo/test/a.test.mjs'], {})
    await startTests(['/repo/test/b.test.mjs'], {})

    assert.strictEqual(mutatingGetCalls, 0)
    assert.strictEqual(moduleCache.size, initialSize)
    assert.strictEqual(moduleCache.has('/repo/src/missing.mjs'), false)
    assert.deepStrictEqual(
      finishPayloads[0].coverageFiles.sort(),
      [
        '/repo/src/a-only.mjs',
        '/repo/src/cycle.mjs',
        '/repo/src/shared.mjs',
        '/repo/test/a.test.mjs',
        '/repo/test/setup-dep.mjs',
        '/repo/test/setup.mjs',
      ]
    )
    assert.deepStrictEqual(
      finishPayloads[1].coverageFiles.sort(),
      [
        '/repo/src/b-only.mjs',
        '/repo/src/cycle.mjs',
        '/repo/src/shared.mjs',
        '/repo/test/b.test.mjs',
        '/repo/test/setup-dep.mjs',
        '/repo/test/setup.mjs',
      ]
    )
  })

  it('falls back safely when worker state or module graph is missing, malformed, or throws', async () => {
    const warnings = []
    const { startTests, finishPayloads } = createHarness({
      repositoryRoot: '/repo',
      takeCoverage: () => [coveredScript('/repo/src/a.mjs')],
      logWarn: (...args) => warnings.push(args),
    })

    delete globalThis.__vitest_worker__
    await startTests([{ filepath: '/repo/test/a.test.mjs' }], {})

    globalThis.__vitest_worker__ = {
      config: { isolate: false },
      evaluatedModules: {
        getModulesByFile () {
          throw new Error('corrupted graph')
        },
      },
    }
    await startTests([{ filepath: '/repo/test/a.test.mjs' }], {})

    globalThis.__vitest_worker__ = {
      config: { isolate: false },
      evaluatedModules: createEvaluatedModules([]),
    }
    await startTests([{ filepath: '/repo/test/missing.test.mjs' }], {})

    assert.deepStrictEqual(finishPayloads[0].coverageFiles, ['/repo/src/a.mjs'])
    assert.deepStrictEqual(finishPayloads[1].coverageFiles, ['/repo/src/a.mjs'])
    assert.deepStrictEqual(finishPayloads[2].coverageFiles, ['/repo/src/a.mjs'])
    assert.strictEqual(warnings.length, 1)
    assert.strictEqual(warnings[0][1], 'corrupted graph')
  })

  it('does not traverse module graph when isolate is true or synthesize coverage when inspector fails', async () => {
    let lookupCalls = 0
    globalThis.__vitest_worker__ = {
      config: { isolate: true },
      evaluatedModules: {
        getModulesByFile () {
          lookupCalls++
          return new Set()
        },
      },
    }

    const isolatedHarness = createHarness({
      repositoryRoot: '/repo',
      takeCoverage: () => [coveredScript('/repo/src/a.mjs'), coveredScript('/repo/src/a.mjs')],
    })
    await isolatedHarness.startTests([{ filepath: '/repo/test/a.test.mjs' }], {})

    assert.strictEqual(lookupCalls, 0)
    assert.deepStrictEqual(isolatedHarness.finishPayloads[0].coverageFiles, ['/repo/src/a.mjs'])

    globalThis.__vitest_worker__ = {
      config: { isolate: false },
      evaluatedModules: createEvaluatedModules([
        { id: '/repo/test/a.test.mjs', file: '/repo/test/a.test.mjs', evaluated: true, imports: new Set() },
      ]),
    }

    const failingHarness = createHarness({
      repositoryRoot: '/repo',
      failTakeCoverage: true,
    })
    await failingHarness.startTests([{ filepath: '/repo/test/a.test.mjs' }], {})

    assert.strictEqual(failingHarness.finishPayloads[0].coverageFiles, undefined)
  })
})
