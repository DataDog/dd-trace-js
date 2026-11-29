'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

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
        proxyquire('../../../../ci/init', {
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
    assert.strictEqual(typeof exported.init, 'function')
    assert.strictEqual(typeof exported.use, 'function')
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
})
