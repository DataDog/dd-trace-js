'use strict'

const assert = require('node:assert/strict')
const { MessageChannel } = require('node:worker_threads')

const proxyquire = require('proxyquire')
const sinon = require('sinon')

const getConfig = require('../../src/config')

require('../setup/mocha')
const { assertObjectContains } = require('../../../../integration-tests/helpers')

const COMMIT_SHA = 'b7b5dfa992008c77ab3f8a10eb8711e0092445b0'
const REPOSITORY_URL = 'git@github.com:DataDog/dd-trace-js.git'

const getDebuggerConfig = proxyquire('../../src/debugger/config', {
  '../git_metadata': () => ({ commitSHA: COMMIT_SHA, repositoryUrl: REPOSITORY_URL }),
})

describe('getDebuggerConfig', function () {
  it('should only contain the allowed properties', function () {
    const tracerConfig = getConfig({
      url: 'http://example.com:1234',
    })
    const config = getDebuggerConfig(tracerConfig)
    assert.deepStrictEqual(Object.keys(config), [
      'agentless',
      'apiKey',
      'commitSHA',
      'debug',
      'dynamicInstrumentation',
      'env',
      'hostname',
      'logLevel',
      'port',
      'propagateProcessTags',
      'repositoryUrl',
      'runtimeId',
      'service',
      'url',
      'version',
      'inputPath',
    ])
    assertObjectContains(config, {
      agentless: false,
      commitSHA: COMMIT_SHA,
      debug: tracerConfig.debug,
      dynamicInstrumentation: tracerConfig.dynamicInstrumentation,
      env: tracerConfig.serviceIdentity.DD_ENV,
      hostname: tracerConfig.agent.DD_AGENT_HOST,
      logLevel: tracerConfig.logging.DD_TRACE_LOG_LEVEL,
      port: tracerConfig.agent.DD_TRACE_AGENT_PORT,
      repositoryUrl: REPOSITORY_URL,
      runtimeId: tracerConfig.serviceIdentity.DD_TAGS['runtime-id'],
      service: tracerConfig.serviceIdentity.DD_SERVICE,
      url: tracerConfig.agent.DD_TRACE_AGENT_URL.toString(),
      version: tracerConfig.serviceIdentity.DD_VERSION,
    })
  })

  it('should be able to send the config over a MessageChannel', function () {
    const config = getDebuggerConfig(getConfig())
    const channel = new MessageChannel()
    channel.port1.on('message', (message) => {
      assert.deepStrictEqual(message, config)
    })
    channel.port2.postMessage(config)
  })
})

describe('Debugger worker config', () => {
  it('converts the capture and evaluation timeouts to nanoseconds on initialization and update', () => {
    /**
     * @typedef {{
     *   url: string,
     *   dynamicInstrumentation: {
     *     DD_DYNAMIC_INSTRUMENTATION_CAPTURE_TIMEOUT_MS: number,
     *     DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: number,
     *   },
     * }} ConfigUpdate
     */
    /** @type {((config: ConfigUpdate) => void) | undefined} */
    let onMessage
    const configPort = {
      on: sinon.spy((event, listener) => {
        if (event === 'message') onMessage = listener
      }),
    }
    const processTags = {
      initialize: sinon.spy(),
      '@noCallThru': true,
    }
    const config = proxyquire('../../src/debugger/devtools_client/config', {
      'node:worker_threads': {
        workerData: {
          config: {
            url: 'http://localhost:8126',
            dynamicInstrumentation: {
              DD_DYNAMIC_INSTRUMENTATION_CAPTURE_TIMEOUT_MS: 15,
              DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: 50,
            },
          },
          parentThreadId: 42,
          configPort,
        },
      },
      '../../process-tags': processTags,
      './log': {
        error: sinon.spy(),
        '@noCallThru': true,
      },
    })

    assert.strictEqual(config.dynamicInstrumentation.captureTimeoutNs, 15_000_000n)
    assert.strictEqual(config.dynamicInstrumentation.evaluationTimeoutNs, 50_000_000n)
    assert.ok(onMessage)
    onMessage({
      url: 'http://localhost:8126',
      dynamicInstrumentation: {
        DD_DYNAMIC_INSTRUMENTATION_CAPTURE_TIMEOUT_MS: 30,
        DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: 20,
      },
    })
    assert.strictEqual(config.dynamicInstrumentation.captureTimeoutNs, 30_000_000n)
    assert.strictEqual(config.dynamicInstrumentation.evaluationTimeoutNs, 20_000_000n)
    sinon.assert.calledOnce(processTags.initialize)
  })
})
