'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')

const { execInProcessGroup: exec, getCiVisEvpProxyConfig, sandboxCwd, stopProc, useSandbox } = require('../helpers')
const { FakeCiVisIntake } = require('../ci-visibility-intake')

const JEST_COMMAND = 'node ./node_modules/jest/bin/jest --config ./ci-visibility/msw-test-optimization/config-jest.js'

describe('Test Optimization with MSW', () => {
  let cwd
  let receiver
  let childProcess

  useSandbox(['jest', 'msw@2.7.3', 'winston'], true)

  before(() => {
    cwd = sandboxCwd()
  })

  beforeEach(async () => {
    receiver = await new FakeCiVisIntake().start()
  })

  afterEach(async () => {
    try {
      await stopProc(childProcess)
    } finally {
      childProcess = undefined
      await receiver.stop()
    }
  })

  // In band, the main process runs the tests and their mocks and sends the telemetry; in workers, each worker
  // submits its logs while its mocks are active.
  for (const [mode, flags] of [['in test workers', ''], ['in band', ' --runInBand']]) {
    it(`sends test events, telemetry and logs past MSW handlers that fail every request ${mode}`, async () => {
      let output = ''

      const isLogs = ({ url }) => url.startsWith('/api/v2/logs')
      const logsPromise = receiver.gatherPayloadsMaxTimeout(isLogs, payloads => {
        const messages = payloads.flatMap(({ logMessage }) => logMessage).map(({ message }) => message).sort()
        assert.deepStrictEqual(messages, ['first test log', 'second test log'])
      })
      const isTelemetry = ({ url }) => url.endsWith('/apmtelemetry')
      const telemetryPromise = receiver.gatherPayloadsMaxTimeout(isTelemetry, payloads => {
        assert.ok(payloads.length > 0)
      })
      const isTestCycle = ({ url }) => url.endsWith('/api/v2/citestcycle')
      const eventsPromise = receiver.gatherPayloadsMaxTimeout(isTestCycle, payloads => {
        const tests = payloads.flatMap(({ payload }) => payload.events).filter(event => event.type === 'test')
        assert.strictEqual(tests.length, 2)
      })

      childProcess = exec(`${JEST_COMMAND}${flags}`, {
        cwd,
        env: {
          ...getCiVisEvpProxyConfig(receiver.port),
          DD_AGENTLESS_LOG_SUBMISSION_ENABLED: '1',
          DD_AGENTLESS_LOG_SUBMISSION_URL: `http://127.0.0.1:${receiver.port}`,
          DD_API_KEY: '1',
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'true',
          DD_SERVICE: 'msw-test-service',
          TEST_LOGGER: 'winston',
        },
      })
      childProcess.stdout?.on('data', chunk => { output += chunk })
      childProcess.stderr?.on('data', chunk => { output += chunk })

      /**
       * @param {Promise<unknown>} promise
       */
      const withOutput = promise => promise.catch(error => {
        error.message += `\n${output}`
        throw error
      })
      const [[exitCode]] = await Promise.all([
        once(childProcess, 'exit'),
        once(childProcess.stdout, 'end'),
        once(childProcess.stderr, 'end'),
        withOutput(logsPromise),
        withOutput(telemetryPromise),
        withOutput(eventsPromise),
      ])

      assert.strictEqual(exitCode, 0, output)
      assert.doesNotMatch(output, /\[MSW\]/)
    })
  }
})
