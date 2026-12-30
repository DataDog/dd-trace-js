'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const { describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

function assertNoopTracerInterface (exported) {
  assert.strictEqual(exported.then, undefined)
  assert.strictEqual(exported.init(), exported)
  assert.strictEqual(exported.use('fs', false), exported)
  assert.strictEqual(exported.trace('op', () => 'ok'), 'ok')
  const wrapped = exported.wrap('op', () => 'wrapped')
  assert.strictEqual(wrapped(), 'wrapped')
  const span = exported.startSpan('op')
  span.setTag('key', 'value')
  span.finish()
  assert.strictEqual(exported.scope().active(), null)
  exported.dogstatsd.increment('test.counter')
  exported.dogstatsd.decrement('test.counter')
  exported.dogstatsd.gauge('test.gauge', 1)
  exported.dogstatsd.distribution('test.distribution', 1)
  exported.dogstatsd.histogram('test.histogram', 1)
  exported.dogstatsd.flush()
  assert.strictEqual(exported.tracer, exported)
  assert.strictEqual(exported.default, exported)
  assert.strictEqual('trace' in exported, true)
  assert.ok(Object.keys(exported).includes('dogstatsd'))
  exported._customProp = 'x'
  assert.strictEqual(exported._customProp, 'x')
  delete exported._customProp
  assert.strictEqual(exported._customProp, undefined)
  Object.defineProperty(exported, '_definedProp', { value: 'y', configurable: true })
  assert.strictEqual(exported._definedProp, 'y')
  delete exported._definedProp
  Object.defineProperty(exported, '_nonConfigurableMarker', { value: 1 })
  assert.deepStrictEqual(Object.getOwnPropertyDescriptor(exported, '_nonConfigurableMarker'), {
    value: 1,
    writable: false,
    enumerable: false,
    configurable: false,
  })
  assert.ok(Object.keys(exported).includes('dogstatsd'))
  assert.ok(Reflect.ownKeys(exported).includes('_nonConfigurableMarker'))
  const proto = Object.getPrototypeOf(exported)
  assert.strictEqual(typeof proto.trace, 'function')
  assert.strictEqual(Object.isExtensible(exported), true)
  Object.setPrototypeOf(exported, proto)
  Object.preventExtensions(exported)
  assert.strictEqual(Object.isExtensible(exported), false)
}

describe('Test Optimization initialization', () => {
  it('selects the agentless exporter when global agentless mode is enabled', () => {
    const tracer = {
      init: sinon.stub(),
      use: sinon.stub(),
    }
    const values = {
      DD_AGENTLESS_ENABLED: true,
      DD_API_KEY: 'api-key',
    }

    proxyquire('../../../../ci/init', {
      '../packages/dd-trace': tracer,
      '../packages/dd-trace/src/config/helper': {
        getEnvironmentVariable: name => values[name],
        getValueFromEnvSources: (name, skipDefault) => values[name] ?? skipDefault,
      },
      '../packages/dd-trace/src/log': { debug: sinon.stub() },
    })

    sinon.assert.calledOnceWithExactly(tracer.init, {
      startupLogs: false,
      isCiVisibility: true,
      flushInterval: 10_000,
      experimental: { exporter: 'datadog' },
    })
  })

  for (const configurationName of ['DD_AGENTLESS_ENABLED', 'DD_CIVISIBILITY_AGENTLESS_ENABLED']) {
    it(`does not initialize agentless mode without an API key for ${configurationName}`, () => {
      const tracer = {
        init: sinon.stub(),
        use: sinon.stub(),
      }
      const values = { [configurationName]: true }
      const consoleError = sinon.stub(console, 'error')

      try {
        const exported = proxyquire('../../../../ci/init', {
          '../packages/dd-trace': tracer,
          '../packages/dd-trace/src/config/helper': {
            getEnvironmentVariable: name => values[name],
            getValueFromEnvSources: (name, skipDefault) => values[name] ?? skipDefault,
          },
          '../packages/dd-trace/src/log': { debug: sinon.stub() },
        })

        sinon.assert.notCalled(tracer.init)
        sinon.assert.calledOnce(consoleError)
        assert.match(consoleError.firstCall.args[0], new RegExp(configurationName))
        assert.notStrictEqual(exported, tracer)
        assertNoopTracerInterface(exported)
      } finally {
        consoleError.restore()
      }
    })
  }

  it('selects the agent-proxy exporter by default', () => {
    const tracer = {
      init: sinon.stub(),
      use: sinon.stub(),
    }

    proxyquire('../../../../ci/init', {
      '../packages/dd-trace': tracer,
      '../packages/dd-trace/src/config/helper': {
        getEnvironmentVariable: () => undefined,
        getValueFromEnvSources: (name, skipDefault) => skipDefault,
      },
      '../packages/dd-trace/src/log': { debug: sinon.stub() },
    })

    sinon.assert.calledOnceWithExactly(tracer.init, {
      startupLogs: false,
      isCiVisibility: true,
      flushInterval: 10_000,
      experimental: { exporter: 'agent_proxy' },
    })
  })

  it('preserves an explicit CI instruction to disable Test Optimization', () => {
    const tracer = {
      init: sinon.stub(),
      use: sinon.stub(),
    }

    const exported = proxyquire('../../../../ci/init', {
      '../packages/dd-trace': tracer,
      '../packages/dd-trace/src/config/helper': {
        getEnvironmentVariable: () => undefined,
        getValueFromEnvSources: name => name === 'DD_CIVISIBILITY_ENABLED' ? false : undefined,
      },
      '../packages/dd-trace/src/log': { debug: sinon.stub() },
    })

    sinon.assert.notCalled(tracer.init)
    assert.notStrictEqual(exported, tracer)
    assertNoopTracerInterface(exported)
  })

  it('disables fs and child_process plugins before calling tracer.init', () => {
    const tracer = {
      init: sinon.stub(),
      use: sinon.stub(),
    }

    proxyquire('../../../../ci/init', {
      '../packages/dd-trace': tracer,
      '../packages/dd-trace/src/config/helper': {
        getEnvironmentVariable: () => undefined,
        getValueFromEnvSources: (name, skipDefault) => skipDefault,
      },
      '../packages/dd-trace/src/log': { debug: sinon.stub() },
    })

    sinon.assert.calledWithExactly(tracer.use.firstCall, 'fs', false)
    sinon.assert.calledWithExactly(tracer.use.secondCall, 'child_process', false)
    sinon.assert.callOrder(tracer.use, tracer.init)
  })

  for (const argv1 of [
    '/usr/local/bin/npm',
    './node_modules/.bin/yarn',
    '/opt/node/pnpm/bin/pnpm.mjs',
    String.raw`C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js`,
    String.raw`C:\repo\node_modules\.bin\yarn`,
    String.raw`C:\repo\node_modules\pnpm\bin\pnpm.cjs`,
  ]) {
    it(`skips loading dd-trace and logger in package manager process: ${argv1}`, () => {
      const originalArgv1 = process.argv[1]
      const tracer = { init: sinon.stub(), use: sinon.stub() }
      const logDebug = sinon.stub()
      process.argv[1] = argv1

      try {
        const exported = proxyquire('../../../../ci/init', {
          '../packages/dd-trace': tracer,
          '../packages/dd-trace/src/config/helper': {
            getEnvironmentVariable: () => undefined,
            getValueFromEnvSources: (name, skipDefault) => skipDefault,
          },
          '../packages/dd-trace/src/log': { debug: logDebug },
        })

        sinon.assert.notCalled(tracer.init)
        sinon.assert.notCalled(logDebug)
        assert.notStrictEqual(exported, tracer)
      } finally {
        process.argv[1] = originalArgv1
      }
    })
  }

  it('logs debug message when skipping package manager with DD_TRACE_DEBUG enabled', () => {
    const originalArgv1 = process.argv[1]
    const tracer = { init: sinon.stub(), use: sinon.stub() }
    const logDebug = sinon.stub()
    process.argv[1] = String.raw`C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js`

    try {
      const exported = proxyquire('../../../../ci/init', {
        '../packages/dd-trace': tracer,
        '../packages/dd-trace/src/config/helper': {
          getEnvironmentVariable: () => undefined,
          getValueFromEnvSources: (name, skipDefault) => name === 'DD_TRACE_DEBUG' ? true : skipDefault,
        },
        '../packages/dd-trace/src/log': { debug: logDebug },
      })

      sinon.assert.notCalled(tracer.init)
      sinon.assert.calledOnceWithExactly(logDebug, 'dd-trace is not initialized in a package manager.')
      assert.notStrictEqual(exported, tracer)
    } finally {
      process.argv[1] = originalArgv1
    }
  })

  it('does not skip initialization in a test worker even when argv matches a package manager path', () => {
    const originalArgv1 = process.argv[1]
    const tracer = { init: sinon.stub(), use: sinon.stub() }
    process.argv[1] = '/usr/local/bin/npm'

    try {
      const exported = proxyquire('../../../../ci/init', {
        '../packages/dd-trace': tracer,
        '../packages/dd-trace/src/config/helper': {
          getEnvironmentVariable: name => name === 'JEST_WORKER_ID' ? '1' : undefined,
          getValueFromEnvSources: (name, skipDefault) => skipDefault,
        },
        '../packages/dd-trace/src/log': { debug: sinon.stub() },
      })

      assert.strictEqual(exported, tracer)
      sinon.assert.calledOnce(tracer.init)
    } finally {
      process.argv[1] = originalArgv1
    }
  })

  it('loads the noop tracer lazily on disabled paths without loading the full tracer', () => {
    const entrypoint = path.resolve(__dirname, '../../../../ci/init')
    const fullProxyPath = require.resolve('../../src/proxy')
    const noopProxyPath = require.resolve('../../src/noop/proxy')
    const script = `
      const assert = require('node:assert/strict')
      const tracer = require(${JSON.stringify(entrypoint)})
      assert.strictEqual(require.cache[${JSON.stringify(fullProxyPath)}], undefined)
      assert.strictEqual(require.cache[${JSON.stringify(noopProxyPath)}], undefined)
      Promise.resolve(tracer).then((resolved) => {
        assert.strictEqual(resolved, tracer)
        assert.strictEqual(require.cache[${JSON.stringify(noopProxyPath)}], undefined)
        assert.strictEqual(tracer.trace('disabled.op', () => 42), 42)
        const span = tracer.startSpan('disabled.span')
        span.finish()
        tracer.dogstatsd.increment('disabled.metric')
        assert.strictEqual(tracer.use('fs', false), tracer)
        assert.strictEqual(tracer.init(), tracer)
        assert.strictEqual('trace' in tracer, true)
        assert.ok(Object.keys(tracer).includes('dogstatsd'))
        tracer._customProp = 'x'
        assert.strictEqual(tracer._customProp, 'x')
        delete tracer._customProp
        assert.strictEqual(tracer._customProp, undefined)
        Object.defineProperty(tracer, 'marker', { value: 1 })
        assert.deepStrictEqual(Object.getOwnPropertyDescriptor(tracer, 'marker'), {
          value: 1,
          writable: false,
          enumerable: false,
          configurable: false,
        })
        assert.ok(Object.keys(tracer).includes('dogstatsd'))
        assert.strictEqual(Object.getPrototypeOf(tracer), require(${JSON.stringify(noopProxyPath)}).prototype)
        assert.strictEqual(require.cache[${JSON.stringify(fullProxyPath)}], undefined)
        assert.notStrictEqual(require.cache[${JSON.stringify(noopProxyPath)}], undefined)
      })
    `

    for (const extraEnv of [
      { DD_CIVISIBILITY_ENABLED: 'false' },
      { DD_AGENTLESS_ENABLED: 'true', DD_API_KEY: '', DATADOG_API_KEY: '' },
    ]) {
      const result = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          ...extraEnv,
        },
      })

      assert.strictEqual(result.status, 0, result.stderr)
    }

    const rstestWorkerScript = `
      process.argv[1] = '/repo/node_modules/@rstest/core/dist/worker.js'
      ${script}
    `
    const rstestWorkerResult = spawnSync(process.execPath, ['-e', rstestWorkerScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        DD_RSTEST_WORKER: '1',
      },
    })
    assert.strictEqual(rstestWorkerResult.status, 0, rstestWorkerResult.stderr)
  })

  it('skips initialization only in Rstest workers without registering DD_RSTEST_WORKER in supported configs', () => {
    const originalRstestWorker = process.env.DD_RSTEST_WORKER
    const originalArgv1 = process.argv[1]
    process.env.DD_RSTEST_WORKER = '1'

    const loadInit = (argv1) => {
      const tracer = { init: sinon.stub(), use: sinon.stub() }
      process.argv[1] = argv1
      const exported = proxyquire('../../../../ci/init', {
        '../packages/dd-trace': tracer,
        '../packages/dd-trace/src/config/helper': {
          getEnvironmentVariable: () => undefined,
          getValueFromEnvSources: (name, skipDefault) => {
            if (name === 'DD_RSTEST_WORKER') {
              throw new Error('DD_RSTEST_WORKER should be read as an internal env var')
            }
            return skipDefault
          },
        },
        '../packages/dd-trace/src/log': { debug: sinon.stub() },
      })
      return { exported, tracer }
    }

    try {
      // Actual Rstest worker entrypoint (POSIX and Windows separators) skips initialization.
      for (const workerEntry of [
        '/repo/node_modules/@rstest/core/dist/worker.js',
        'C:\\repo\\node_modules\\@rstest\\core\\dist\\worker.mjs',
      ]) {
        const { exported, tracer } = loadInit(workerEntry)
        sinon.assert.notCalled(tracer.init)
        assert.notStrictEqual(exported, tracer)
        assertNoopTracerInterface(exported)
      }

      // Non-worker subprocesses inheriting DD_RSTEST_WORKER=1 (e.g. nested Rstest CLI or child script)
      // must still initialize dd-trace/ci/init.
      for (const nonWorkerEntry of [
        undefined,
        '/repo/node_modules/@rstest/core/bin/rstest.js',
        '/repo/scripts/nested-subprocess.js',
      ]) {
        const { exported, tracer } = loadInit(nonWorkerEntry)
        sinon.assert.calledOnce(tracer.init)
        assert.strictEqual(exported, tracer)
      }
    } finally {
      process.argv[1] = originalArgv1
      if (originalRstestWorker === undefined) {
        delete process.env.DD_RSTEST_WORKER
      } else {
        process.env.DD_RSTEST_WORKER = originalRstestWorker
      }
    }
  })
})
