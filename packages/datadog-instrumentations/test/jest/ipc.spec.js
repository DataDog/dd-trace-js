'use strict'

const assert = require('node:assert/strict')

const proxyquire = require('proxyquire').noPreserveCache()

const { JEST_WORKER_QUARANTINE_PAYLOAD_CODE } = require('../../../dd-trace/src/plugins/util/test')

describe('Jest IPC guards', () => {
  let originalSend
  let originalConnectedDescriptor

  beforeEach(() => {
    originalSend = process.send
    originalConnectedDescriptor = Object.getOwnPropertyDescriptor(process, 'connected')
  })

  afterEach(() => {
    if (originalSend === undefined) {
      delete process.send
    } else {
      process.send = originalSend
    }
    if (originalConnectedDescriptor) {
      Object.defineProperty(process, 'connected', originalConnectedDescriptor)
    } else {
      delete process.connected
    }
  })

  function setProcessConnected (value) {
    Object.defineProperty(process, 'connected', {
      configurable: true,
      writable: true,
      value,
    })
  }

  function loadJestHooks (channelOverrides = {}) {
    const hooks = []
    const realInstrument = require('../../src/helpers/instrument')

    proxyquire('../../src/jest', {
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { hooks.push({ target, hook }) },
      },
      './helpers/channel': {
        getChannelPromise (channel) {
          if (channelOverrides[channel.name]) {
            return Promise.resolve(channelOverrides[channel.name])
          }
          return Promise.resolve({})
        },
      },
    })

    return hooks
  }

  async function runQuarantinedFailure (hooks) {
    class BaseEnvironment {
      constructor (config) {
        this.global = globalThis
        this.testEnvironmentOptions = config?.projectConfig?.testEnvironmentOptions || {}
      }
    }

    const envHook = hooks.find(({ target }) => target.name === 'jest-environment-node' && !target.file).hook
    const DatadogEnvironment = envHook(BaseEnvironment, '29.7.0')

    const env = new DatadogEnvironment({
      globalConfig: { rootDir: '/repo' },
      projectConfig: {
        rootDir: '/repo',
        testEnvironmentOptions: {
          _ddIsTestManagementTestsEnabled: true,
          _ddTestManagementTests: {
            'quarantined test': {
              properties: { quarantined: true, disabled: false, attempt_to_fix: false },
            },
          },
        },
      },
    }, { testPath: '/repo/suite.test.js' })

    const rootDescribeBlock = {
      type: 'describeBlock',
      name: 'ROOT_DESCRIBE_BLOCK',
      children: [],
      tests: [],
      hooks: [],
    }
    const test = {
      type: 'test',
      name: 'quarantined test',
      parent: rootDescribeBlock,
      errors: [new Error('flaky failure')],
      asyncError: new Error('test location'),
      invocations: 1,
      fn () {},
    }
    rootDescribeBlock.children.push(test)
    const state = { rootDescribeBlock }

    await env.handleTestEvent({ name: 'test_start', test }, state)
    await env.handleTestEvent({ name: 'test_done', test }, state)
    await env.handleTestEvent({ name: 'run_finish' }, state)
  }

  it('sends suppressed quarantine info when IPC is connected', async () => {
    const sent = []
    process.send = (payload, callback) => {
      sent.push(payload)
      callback?.()
    }
    setProcessConnected(true)

    const hooks = loadJestHooks()
    await runQuarantinedFailure(hooks)

    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0][0], JEST_WORKER_QUARANTINE_PAYLOAD_CODE)
    assert.deepStrictEqual(JSON.parse(sent[0][1]), ['suite.test.js › quarantined test'])
  })

  it('skips process.send without throwing when process.connected is false', async () => {
    const sent = []
    process.send = (payload) => { sent.push(payload) }
    setProcessConnected(false)

    const hooks = loadJestHooks()
    await assert.doesNotReject(() => runQuarantinedFailure(hooks))
    assert.strictEqual(sent.length, 0)
  })

  it('handles synchronous throws and async errors from process.send without throwing', async () => {
    setProcessConnected(true)

    let syncAttempts = 0
    process.send = () => {
      syncAttempts++
      const error = new Error('Channel closed')
      error.code = 'ERR_IPC_CHANNEL_CLOSED'
      throw error
    }
    await assert.doesNotReject(() => runQuarantinedFailure(loadJestHooks()))
    assert.strictEqual(syncAttempts, 1)

    let asyncAttempts = 0
    process.send = (_payload, callback) => {
      asyncAttempts++
      callback(new Error('EPIPE'))
    }
    await assert.doesNotReject(() => runQuarantinedFailure(loadJestHooks()))
    assert.strictEqual(asyncAttempts, 1)
  })

  it('forwards non-array and malformed requests through jest-worker sendWrapper without throwing', async () => {
    const hooks = loadJestHooks({
      'ci:jest:library:configuration': {
        libraryConfig: { isKnownTestsEnabled: true },
      },
      'ci:jest:known-tests': {
        knownTests: { jest: {} },
      },
    })

    const cliHook = hooks.find(({ target }) =>
      target.name === '@jest/core' && target.file === 'build/cli/index.js'
    ).hook
    const { channel } = require('dc-polyfill')
    const libraryConfigCh = channel('ci:jest:library:configuration')
    const noopSubscriber = () => {}
    libraryConfigCh.subscribe(noopSubscriber)

    try {
      const cli = {
        SearchSource: class {},
        async runCLI () {
          // Inspect sendWrapper while runCLI is active (before resetLibraryConfiguration runs in finally).
          const workerHook = hooks.find(({ target }) =>
            target.name === 'jest-worker' && target.file === 'build/workers/ChildProcessWorker.js'
          ).hook
          const received = []
          class ChildProcessWorker {
            send (request) {
              received.push(request)
              return request
            }
          }
          workerHook({ default: ChildProcessWorker }, '29.7.0')

          const worker = new ChildProcessWorker()
          const inputs = [null, undefined, 'raw', { custom: true }, [1, true, 'method', 'not-an-array']]
          for (const input of inputs) {
            worker.send(input)
          }
          assert.deepStrictEqual(received, inputs)
        },
      }

      cliHook(cli, '29.7.0')
      await cli.runCLI({}, ['/repo'])
    } finally {
      libraryConfigCh.unsubscribe(noopSubscriber)
    }
  })
})
