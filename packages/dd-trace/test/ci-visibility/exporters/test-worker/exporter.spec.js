'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const context = describe
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../../../../dd-trace/test/setup/core')
const TestWorkerCiVisibilityExporter = proxyquire('../../../../src/ci-visibility/exporters/test-worker', {
  '../../../config': () => {
    const loadConfig = proxyquire.noPreserveCache()
    const createConfig = loadConfig('../../../../src/config', {})
    return createConfig()
  },
})

const {
  JEST_WORKER_TRACE_PAYLOAD_CODE,
  JEST_WORKER_COVERAGE_PAYLOAD_CODE,
  CUCUMBER_WORKER_TRACE_PAYLOAD_CODE,
  CUCUMBER_WORKER_TELEMETRY_PAYLOAD_CODE,
  MOCHA_WORKER_LOGS_PAYLOAD_CODE,
  MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE,
  MOCHA_WORKER_TRACE_PAYLOAD_CODE,
  PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE,
  PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE,
  VITEST_WORKER_TRACE_PAYLOAD_CODE,
  VITEST_WORKER_COVERAGE_PAYLOAD_CODE,
  VITEST_WORKER_TELEMETRY_PAYLOAD_CODE,
} = require('../../../../src/plugins/util/test')

describe('CI Visibility Test Worker Exporter', () => {
  let send, originalSend

  beforeEach(() => {
    send = sinon.spy()
    originalSend = process.send
    process.send = send
  })

  afterEach(() => {
    process.send = originalSend
  })

  context('when the process is a jest worker', () => {
    beforeEach(() => {
      process.env.JEST_WORKER_ID = '1'
    })
    afterEach(() => {
      delete process.env.JEST_WORKER_ID
    })

    it('can export traces', () => {
      const trace = [{ type: 'test' }]
      const traceSecond = [{ type: 'test', name: 'other' }]
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      jestWorkerExporter.export(trace)
      jestWorkerExporter.export(traceSecond)
      jestWorkerExporter.flush()
      sinon.assert.calledWith(send, [JEST_WORKER_TRACE_PAYLOAD_CODE, JSON.stringify([trace, traceSecond])])
    })

    it('can export coverages', () => {
      const coverage = { sessionId: '1', suiteId: '1', files: ['test.js'] }
      const coverageSecond = { sessionId: '2', suiteId: '2', files: ['test2.js'] }
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      jestWorkerExporter.exportCoverage(coverage)
      jestWorkerExporter.exportCoverage(coverageSecond)
      jestWorkerExporter.flush()
      sinon.assert.calledWith(send,
        [JEST_WORKER_COVERAGE_PAYLOAD_CODE, JSON.stringify([coverage, coverageSecond])]
      )
    })

    it('sends line bitmaps as base64', () => {
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      jestWorkerExporter.exportCoverage({
        sessionId: '1',
        testId: '2',
        files: [
          { filename: 'a.js', bitmap: Buffer.from([0, 0, 0, 0x40, 0x01, 0x60]) },
          { filename: 'b.js', bitmap: new Uint8Array([0xff, 0x80, 0x01]).subarray(1) },
          { filename: 'c.js' },
        ],
      })
      jestWorkerExporter.flush()
      sinon.assert.calledWith(send, [JEST_WORKER_COVERAGE_PAYLOAD_CODE, JSON.stringify([{
        sessionId: '1',
        testId: '2',
        files: [{ filename: 'a.js', bitmap: 'AAAAQAFg' }, { filename: 'b.js', bitmap: 'gAE=' }, { filename: 'c.js' }],
      }])])
    })

    it('sends an entry already in the payload as its number', () => {
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      jestWorkerExporter.exportCoverage({
        sessionId: '1',
        testId: '2',
        files: [
          { filename: 'a.js', bitmap: Buffer.from([0x80]) },
          { filename: 'b.js', bitmap: Buffer.from([0x01]) },
        ],
      })
      jestWorkerExporter.exportCoverage({
        sessionId: '1',
        testId: '3',
        files: [
          { filename: 'a.js', bitmap: Buffer.from([0x80]) },
          { filename: 'b.js', bitmap: Buffer.from([0x02]) },
          { filename: 'c.js', bitmap: Buffer.from([0x80]) },
          { filename: 'd.js' },
          'e.js',
        ],
      })
      jestWorkerExporter.exportCoverage({
        sessionId: '1',
        shared: 'init',
        files: [{ filename: 'b.js', bitmap: Buffer.from([0x01]) }, { filename: 'b.js', bitmap: 'Ag==' }],
      })
      jestWorkerExporter.flush()

      sinon.assert.calledOnce(send)
      sinon.assert.calledWith(send, [JEST_WORKER_COVERAGE_PAYLOAD_CODE, JSON.stringify([
        {
          sessionId: '1',
          testId: '2',
          files: [{ filename: 'a.js', bitmap: 'gA==' }, { filename: 'b.js', bitmap: 'AQ==' }],
        },
        {
          sessionId: '1',
          testId: '3',
          files: [
            0,
            { filename: 'b.js', bitmap: 'Ag==' },
            { filename: 'c.js', bitmap: 'gA==' },
            { filename: 'd.js' },
            'e.js',
          ],
        },
        { sessionId: '1', shared: 'init', files: [1, 2] },
      ])])
    })

    it('numbers the entries of each payload from zero', () => {
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      const exportCoverage = () => jestWorkerExporter.exportCoverage({
        sessionId: '1',
        testId: '2',
        files: [{ filename: 'a.js', bitmap: Buffer.from([0x80]) }],
      })
      const payload = [JEST_WORKER_COVERAGE_PAYLOAD_CODE, JSON.stringify([{
        sessionId: '1',
        testId: '2',
        files: [{ filename: 'a.js', bitmap: 'gA==' }],
      }])]

      exportCoverage()
      jestWorkerExporter.flush()
      exportCoverage()
      jestWorkerExporter.flush(() => {})
      exportCoverage()
      jestWorkerExporter.flush()

      sinon.assert.calledThrice(send)
      for (const call of send.getCalls()) {
        assert.deepStrictEqual(call.args[0], payload)
      }
    })

    it('signals completion after all queued payloads flush', () => {
      const callbacks = []
      send = sinon.stub().callsFake((payload, callback) => {
        callbacks.push(callback)
      })
      process.send = send
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      const onDone = sinon.spy()

      jestWorkerExporter.export([{ type: 'test' }])
      jestWorkerExporter.exportCoverage({ sessionId: '1', suiteId: '1', files: ['test.js'] })
      jestWorkerExporter.exportDiLogs({ testSessionId: '1' }, { message: 'test log' })
      jestWorkerExporter.exportTelemetry({ type: 'ciVisEvent', name: 'test_event' })
      jestWorkerExporter.flush(onDone)

      assert.strictEqual(callbacks.length, 4)
      callbacks[0]()
      sinon.assert.notCalled(onDone)
      callbacks[1]()
      sinon.assert.notCalled(onDone)
      callbacks[2]()
      sinon.assert.notCalled(onDone)
      callbacks[3]()
      sinon.assert.calledOnce(onDone)
    })

    it('signals completion when only coverage is queued', () => {
      const callbacks = []
      send = sinon.stub().callsFake((payload, callback) => {
        callbacks.push(callback)
      })
      process.send = send
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      const onDone = sinon.spy()

      jestWorkerExporter.exportCoverage({ sessionId: '1', suiteId: '1', files: ['test.js'] })
      jestWorkerExporter.flush(onDone)

      assert.strictEqual(callbacks.length, 1)
      callbacks[0]()
      sinon.assert.calledOnce(onDone)
    })

    it('reports an IPC send error after all writers settle', () => {
      const error = new Error('IPC channel closed')
      process.send = sinon.stub().callsFake((payload, callback) => callback(error))
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      const onDone = sinon.spy()

      jestWorkerExporter.export([{ type: 'test' }])
      jestWorkerExporter.flush(onDone)

      sinon.assert.calledOnceWithExactly(onDone, error)
    })

    it('does not break if process.send is undefined', () => {
      delete process.send
      const trace = [{ type: 'test' }]
      const jestWorkerExporter = new TestWorkerCiVisibilityExporter()
      jestWorkerExporter.export(trace)
      jestWorkerExporter.flush()
      sinon.assert.notCalled(send)
    })
  })

  context('when the process is a cucumber worker', () => {
    beforeEach(() => {
      process.env.CUCUMBER_WORKER_ID = '1'
    })
    afterEach(() => {
      delete process.env.CUCUMBER_WORKER_ID
    })

    it('can export traces', () => {
      const trace = [{ type: 'test' }]
      const traceSecond = [{ type: 'test', name: 'other' }]
      const cucumberWorkerExporter = new TestWorkerCiVisibilityExporter()
      cucumberWorkerExporter.export(trace)
      cucumberWorkerExporter.export(traceSecond)
      cucumberWorkerExporter.flush()
      sinon.assert.calledWith(send, [CUCUMBER_WORKER_TRACE_PAYLOAD_CODE, JSON.stringify([trace, traceSecond])])
    })

    it('can export telemetry', () => {
      const telemetry = { type: 'ciVisEvent', name: 'test_event' }
      const cucumberWorkerExporter = new TestWorkerCiVisibilityExporter()
      cucumberWorkerExporter.exportTelemetry(telemetry)
      cucumberWorkerExporter.flush()
      sinon.assert.calledWith(
        send,
        [CUCUMBER_WORKER_TELEMETRY_PAYLOAD_CODE, JSON.stringify([telemetry])]
      )
    })

    it('signals completion after traces flush', () => {
      const callbacks = []
      send = sinon.stub().callsFake((payload, callback) => {
        callbacks.push(callback)
      })
      process.send = send
      const cucumberWorkerExporter = new TestWorkerCiVisibilityExporter()
      const onDone = sinon.spy()

      cucumberWorkerExporter.export([{ type: 'test' }])
      cucumberWorkerExporter.flush(onDone)

      assert.strictEqual(callbacks.length, 1)
      callbacks[0]()
      sinon.assert.calledOnce(onDone)
    })

    it('does not break if process.send is undefined', () => {
      delete process.send
      const trace = [{ type: 'test' }]
      const cucumberWorkerExporter = new TestWorkerCiVisibilityExporter()
      cucumberWorkerExporter.export(trace)
      cucumberWorkerExporter.flush()
      sinon.assert.notCalled(send)
    })
  })

  context('when the process is a mocha worker', () => {
    beforeEach(() => {
      process.env.MOCHA_WORKER_ID = '1'
    })
    afterEach(() => {
      delete process.env.MOCHA_WORKER_ID
    })

    it('can export traces', () => {
      const trace = [{ type: 'test' }]
      const traceSecond = [{ type: 'test', name: 'other' }]
      const mochaWorkerExporter = new TestWorkerCiVisibilityExporter()
      mochaWorkerExporter.export(trace)
      mochaWorkerExporter.export(traceSecond)
      mochaWorkerExporter.flush()
      sinon.assert.calledWith(send, [MOCHA_WORKER_TRACE_PAYLOAD_CODE, JSON.stringify([trace, traceSecond])])
    })

    it('can export telemetry', () => {
      const telemetry = { type: 'ciVisEvent', name: 'test_event' }
      const mochaWorkerExporter = new TestWorkerCiVisibilityExporter()
      mochaWorkerExporter.exportTelemetry(telemetry)
      mochaWorkerExporter.flush()
      sinon.assert.calledWith(send, [MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE, JSON.stringify([telemetry])])
    })

    it('can export DI logs', () => {
      process.env.MOCHA_WORKER_ID = 'webdriverio'
      const testEnvironmentMetadata = { testFramework: 'webdriverio' }
      const logMessage = { message: 'test log' }
      const mochaWorkerExporter = new TestWorkerCiVisibilityExporter()

      mochaWorkerExporter.exportDiLogs(testEnvironmentMetadata, logMessage)
      mochaWorkerExporter.flush()

      sinon.assert.calledWith(send, [
        MOCHA_WORKER_LOGS_PAYLOAD_CODE,
        JSON.stringify([{ testEnvironmentMetadata, logMessage }]),
      ])
    })

    it('does not break if process.send is undefined', () => {
      delete process.send
      const trace = [{ type: 'test' }]
      const mochaWorkerExporter = new TestWorkerCiVisibilityExporter()
      mochaWorkerExporter.export(trace)
      mochaWorkerExporter.flush()
      sinon.assert.notCalled(send)
    })
  })

  context('when writing from a WebdriverIO worker', () => {
    it('wraps traces in a filtered WebdriverIO worker event', () => {
      const trace = [{ type: 'test' }]
      const WebdriverioWriter = proxyquire('../../../../src/ci-visibility/exporters/test-worker/writer', {
        '../../../config/helper': {
          getEnvironmentVariable: name =>
            name === '_DD_TEST_OPTIMIZATION_WEBDRIVERIO_WORKER' ? 'true' : undefined,
        },
      })
      const writer = new WebdriverioWriter(MOCHA_WORKER_TRACE_PAYLOAD_CODE)
      writer.append(trace)
      writer.flush()

      sinon.assert.calledWith(send, {
        origin: 'datadog',
        name: 'workerEvent',
        args: [MOCHA_WORKER_TRACE_PAYLOAD_CODE, JSON.stringify([trace])],
      })
    })
  })

  context('when the process is a playwright worker', () => {
    beforeEach(() => {
      process.env.DD_PLAYWRIGHT_WORKER = '1'
    })
    afterEach(() => {
      delete process.env.DD_PLAYWRIGHT_WORKER
    })

    it('can export traces', () => {
      const trace = [{ type: 'test' }]
      const traceSecond = [{ type: 'test', name: 'other' }]
      const playwrightWorkerExporter = new TestWorkerCiVisibilityExporter()
      playwrightWorkerExporter.export(trace)
      playwrightWorkerExporter.export(traceSecond)
      playwrightWorkerExporter.flush()
      sinon.assert.calledWith(send, [PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE, JSON.stringify([trace, traceSecond])])
    })

    it('can export telemetry', () => {
      const telemetry = { type: 'ciVisEvent', name: 'test_event' }
      const playwrightWorkerExporter = new TestWorkerCiVisibilityExporter()
      playwrightWorkerExporter.exportTelemetry(telemetry)
      playwrightWorkerExporter.flush()
      sinon.assert.calledWith(send, [PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE, JSON.stringify([telemetry])])
    })

    it('does not break if process.send is undefined', () => {
      delete process.send
      const trace = [{ type: 'test' }]
      const playwrightWorkerExporter = new TestWorkerCiVisibilityExporter()
      playwrightWorkerExporter.export(trace)
      playwrightWorkerExporter.flush()
      sinon.assert.notCalled(send)
    })
  })

  context('when the process is a vitest worker', () => {
    afterEach(() => {
      delete process.env.DD_VITEST_WORKER
      delete process.env.TINYPOOL_WORKER_ID
      delete globalThis.__vitest_worker__
    })

    it('can export traces (vitest >=4)', () => {
      process.env.DD_VITEST_WORKER = '1'
      const trace = [{ type: 'test' }]
      const traceSecond = [{ type: 'test', name: 'other' }]
      const vitestWorkerExporter = new TestWorkerCiVisibilityExporter()
      vitestWorkerExporter.export(trace)
      vitestWorkerExporter.export(traceSecond)
      vitestWorkerExporter.flush()
      sinon.assert.calledWith(send, [VITEST_WORKER_TRACE_PAYLOAD_CODE, JSON.stringify([trace, traceSecond])])
    })

    it('can export coverages', () => {
      process.env.DD_VITEST_WORKER = '1'
      const coverage = { sessionId: '1', suiteId: '1', files: ['test.js'] }
      const coverageSecond = { sessionId: '2', suiteId: '2', files: ['test2.js'] }
      const vitestWorkerExporter = new TestWorkerCiVisibilityExporter()
      vitestWorkerExporter.exportCoverage(coverage)
      vitestWorkerExporter.exportCoverage(coverageSecond)
      vitestWorkerExporter.flush()
      sinon.assert.calledWith(send,
        [VITEST_WORKER_COVERAGE_PAYLOAD_CODE, JSON.stringify([coverage, coverageSecond])]
      )
    })

    it('can export telemetry', () => {
      process.env.DD_VITEST_WORKER = '1'
      const telemetry = { type: 'ciVisEvent', name: 'code_coverage_started' }
      const vitestWorkerExporter = new TestWorkerCiVisibilityExporter()
      vitestWorkerExporter.exportTelemetry(telemetry)
      vitestWorkerExporter.flush()
      sinon.assert.calledWith(
        send,
        [VITEST_WORKER_TELEMETRY_PAYLOAD_CODE, JSON.stringify([telemetry])]
      )
    })

    it('wraps the payload for legacy tinypool workers (vitest <4)', () => {
      process.env.TINYPOOL_WORKER_ID = '1'
      const trace = [{ type: 'test' }]
      const vitestWorkerExporter = new TestWorkerCiVisibilityExporter()
      vitestWorkerExporter.export(trace)
      vitestWorkerExporter.flush()
      sinon.assert.calledWith(send, {
        __tinypool_worker_message__: true,
        interprocessCode: VITEST_WORKER_TRACE_PAYLOAD_CODE,
        data: JSON.stringify([trace]),
      })
    })

    it('can export traces through the worker port in legacy thread workers (vitest <4)', () => {
      process.env.DD_VITEST_WORKER = '1'
      delete process.send
      const postMessage = sinon.spy()
      const trace = [{ type: 'test' }]
      globalThis.__vitest_worker__ = {
        ctx: {
          port: {
            postMessage,
          },
        },
      }
      const vitestWorkerExporter = new TestWorkerCiVisibilityExporter()
      vitestWorkerExporter.export(trace)
      vitestWorkerExporter.flush()
      sinon.assert.calledWith(postMessage, [VITEST_WORKER_TRACE_PAYLOAD_CODE, JSON.stringify([trace])])
      sinon.assert.notCalled(send)
    })

    it('does not break if process.send is undefined', () => {
      process.env.DD_VITEST_WORKER = '1'
      delete process.send
      const trace = [{ type: 'test' }]
      const vitestWorkerExporter = new TestWorkerCiVisibilityExporter()
      vitestWorkerExporter.export(trace)
      vitestWorkerExporter.flush()
      sinon.assert.notCalled(send)
    })
  })
})
