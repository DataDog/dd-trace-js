'use strict'

const assert = require('node:assert/strict')
const net = require('node:net')
const { inspect } = require('node:util')
const { gunzipSync } = require('node:zlib')

const msgpack = require('@msgpack/msgpack')
const { describe, it, beforeEach, afterEach } = require('mocha')
const context = describe
const sinon = require('sinon')
const nock = require('nock')
const proxyquire = require('proxyquire')

const { assertObjectContains } = require('../../../../../../integration-tests/helpers')
require('../../../../../dd-trace/test/setup/core')
const AgentProxyCiVisibilityExporterBase = require('../../../../src/ci-visibility/exporters/agent-proxy')
const { FINAL_FLUSH_TIMEOUT } = require('../../../../src/ci-visibility/final-flush')
const AgentlessWriter = require('../../../../src/ci-visibility/exporters/agentless/writer')
const DynamicInstrumentationLogsWriter = require('../../../../src/ci-visibility/exporters/agentless/di-logs-writer')
const CoverageWriter = require('../../../../src/ci-visibility/exporters/agentless/coverage-writer')
const AgentWriter = require('../../../../src/exporters/agent/writer')
const { clearCache } = require('../../../../src/agent/info')
const id = require('../../../../src/id')
const { defaults } = require('../../../../src/config/defaults')
const log = require('../../../../src/log')

const { hostname, port } = defaults
const defaultFlushInterval = defaults['flush.DD_TRACE_FLUSH_INTERVAL']

// The real tracer Config always carries a `testOptimization` namespace object.
// Default it here so the partial config stand-ins below mirror that guarantee.
class AgentProxyCiVisibilityExporter extends AgentProxyCiVisibilityExporterBase {
  constructor (config, prioritySampler) {
    super({
      testOptimization: {},
      flush: { DD_TRACE_FLUSH_INTERVAL: defaultFlushInterval },
      ...config,
    }, prioritySampler)
  }
}

describe('AgentProxyCiVisibilityExporter', () => {
  beforeEach(() => {
    nock.abortPendingRequests()
    nock.cleanAll()
    clearCache()
  })

  const flushInterval = 50
  const url = new URL(`http://${hostname}:${port}`)
  const queryDelay = 50
  const agentInfoTimeoutMs = 5000
  const lateAgentInfoTimeoutMs = 60_000
  const tags = {}

  function createControlledExporter (exporterUrl = url) {
    const writers = []
    const incrementCountMetric = sinon.spy()
    const warn = sinon.spy()
    let finishAgentInfo
    let requestOptions

    class Writer {
      constructor () {
        this.append = sinon.spy()
        this.flush = sinon.spy(done => done?.())
        this.addMetadataTags = sinon.spy()
        writers.push(this)
      }
    }

    const ControlledExporterBase = proxyquire('../../../../src/ci-visibility/exporters/agent-proxy', {
      '../../../agent/info': {
        fetchAgentInfo (agentUrl, callback, options) {
          finishAgentInfo = callback
          requestOptions = options
        },
      },
      '../../../exporters/agent/writer': Writer,
      '../agentless/writer': Writer,
      '../agentless/coverage-writer': Writer,
      '../../telemetry': { incrementCountMetric },
      '../../../log': { warn },
    })
    class ControlledExporter extends ControlledExporterBase {
      constructor (config) {
        super({ testOptimization: {}, flush: { DD_TRACE_FLUSH_INTERVAL: defaultFlushInterval }, ...config })
      }
    }

    const exporter = new ControlledExporter({ url: exporterUrl, tags })
    return {
      exporter,
      finishAgentInfo (...args) {
        finishAgentInfo(...args)
      },
      getRequestOptions () {
        return requestOptions
      },
      incrementCountMetric,
      warn,
      writers,
    }
  }

  describe('when the Agent is late or unavailable', () => {
    const sessionTrace = [{ type: 'test' }, { type: 'test_suite_end' }, { type: 'test_session_end' }]
    const connectionRefused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8126'), {
      code: 'ECONNREFUSED',
    })
    let clock

    beforeEach(() => {
      clock = sinon.useFakeTimers()
    })

    afterEach(() => {
      clock.restore()
    })

    function assertDiscoveryResult (controlled, result) {
      sinon.assert.calledOnceWithExactly(controlled.incrementCountMetric, 'agent_discovery', { result })
    }

    /**
     * Fails the first discovery attempt, which gives up on library settings and starts looking for a late Agent.
     *
     * @param {ReturnType<typeof createControlledExporter>} controlled
     * @param {Error} [error] how the first attempt failed
     */
    function missAgentForSettings (controlled, error = connectionRefused()) {
      const { signal } = controlled.getRequestOptions()
      clock.tick(agentInfoTimeoutMs)
      controlled.finishAgentInfo(error)
      const lateOptions = controlled.getRequestOptions()
      assert.strictEqual(lateOptions.signal, signal)
      assert.strictEqual(lateOptions.deadline, lateAgentInfoTimeoutMs)
      assert.strictEqual(lateOptions.keepProcessAlive, undefined)
      assert.strictEqual(typeof lateOptions.transport, 'function')
    }

    it('reports through EVP without warnings when the Agent answers in time for settings', async () => {
      const controlled = createControlledExporter()

      controlled.finishAgentInfo(null, { endpoints: ['/evp_proxy/v4/'] })

      assert.strictEqual(await controlled.exporter._canUseCiVisProtocolPromise, true)
      sinon.assert.notCalled(controlled.warn)
      assertDiscoveryResult(controlled, 'evp')
    })

    it('disables settings but keeps buffering when the Agent misses the settings deadline', async () => {
      const controlled = createControlledExporter()
      controlled.exporter.export(sessionTrace)

      missAgentForSettings(controlled)

      assert.strictEqual(await controlled.exporter._canUseCiVisProtocolPromise, false)
      assert.strictEqual(controlled.writers.length, 0)
      assert.deepStrictEqual(controlled.exporter.getUncodedTraces(), [sessionTrace])
      sinon.assert.calledOnce(controlled.warn)
      assert.match(controlled.warn.firstCall.args[0], /not reachable .*Test Optimization features are disabled/)
      sinon.assert.notCalled(controlled.incrementCountMetric)
    })

    it('reports session, module and suite events through EVP when the Agent answers late', () => {
      const controlled = createControlledExporter()
      controlled.exporter.export(sessionTrace)

      missAgentForSettings(controlled)
      controlled.finishAgentInfo(null, { endpoints: ['/evp_proxy/v4/'] })

      assert.strictEqual(controlled.exporter._isUsingEvpProxy, true)
      assert.strictEqual(controlled.exporter.canReportSessionTraces(), true)
      sinon.assert.calledOnceWithExactly(controlled.writers[0].append, sessionTrace)
      sinon.assert.calledOnce(controlled.warn)
      assertDiscoveryResult(controlled, 'evp_late')
    })

    it('warns that sessions are lost when the Agent never answers', () => {
      const controlled = createControlledExporter()
      controlled.exporter.export(sessionTrace)
      const error = connectionRefused()

      missAgentForSettings(controlled)
      controlled.finishAgentInfo(error)

      assert.strictEqual(controlled.exporter.canReportSessionTraces(), false)
      sinon.assert.calledOnceWithExactly(controlled.writers[0].append, [{ type: 'test' }])
      sinon.assert.calledTwice(controlled.warn)
      assert.match(controlled.warn.secondCall.args[0], /unreachable .*no test sessions, modules or suites/)
      assert.strictEqual(controlled.warn.secondCall.args[2], 'ECONNREFUSED')
      assertDiscoveryResult(controlled, 'legacy_unreachable')
    })

    it('falls back at once when the Agent answers with an error', () => {
      const controlled = createControlledExporter()
      const error = Object.assign(new Error('Error from http://127.0.0.1:8126/info: 503'), { status: 503 })

      controlled.finishAgentInfo(error)

      assert.strictEqual(controlled.writers.length, 1)
      assert.strictEqual(controlled.exporter.canReportSessionTraces(), false)
      sinon.assert.calledOnce(controlled.warn)
      assertDiscoveryResult(controlled, 'legacy_unreachable')
    })

    it('keeps metadata tags added while waiting for a late Agent for the first payload', async () => {
      const controlled = createControlledExporter()
      const metadataTags = { test_session: { 'test.command': 'vitest run' } }
      missAgentForSettings(controlled)

      controlled.exporter.addMetadataTags(metadataTags)
      controlled.exporter.export(sessionTrace)
      await Promise.resolve()
      controlled.finishAgentInfo(null, { endpoints: ['/evp_proxy/v4/'] })

      const [writer] = controlled.writers
      sinon.assert.calledOnceWithExactly(writer.addMetadataTags, metadataTags)
      sinon.assert.callOrder(writer.addMetadataTags, writer.append)
    })

    it('waits for a late Agent when the first attempt timed out on a connected Agent', () => {
      const controlled = createControlledExporter()
      controlled.exporter.export(sessionTrace)

      missAgentForSettings(controlled, Object.assign(new Error('timed out'), {
        code: 'ERR_DD_TEST_OPTIMIZATION_REQUEST_TIMEOUT',
      }))
      controlled.finishAgentInfo(null, { endpoints: ['/evp_proxy/v4/'] })

      sinon.assert.calledOnceWithExactly(controlled.writers[0].append, sessionTrace)
      assertDiscoveryResult(controlled, 'evp_late')
    })

    it('does not log Agent URL credentials, path or query', () => {
      const controlled = createControlledExporter(new URL('http://user:secret@agent:8126/base?token=secret'))

      missAgentForSettings(controlled)
      controlled.finishAgentInfo(connectionRefused())

      sinon.assert.calledTwice(controlled.warn)
      for (const { args } of controlled.warn.getCalls()) {
        assert.strictEqual(args[1], 'http://agent:8126')
        assert.ok(!args.join(' ').includes('secret'))
      }
    })

    it('warns that sessions are lost when the Agent has no EVP proxy', () => {
      const controlled = createControlledExporter()

      controlled.finishAgentInfo(null, { endpoints: ['/v0.4/traces'] })

      sinon.assert.calledOnce(controlled.warn)
      assert.match(controlled.warn.firstCall.args[0], /has no EVP proxy: no test sessions/)
      assertDiscoveryResult(controlled, 'legacy_no_evp')
    })

    it('waits in the final flush for a late Agent and reports sessions through EVP', async () => {
      const controlled = createControlledExporter()
      const done = sinon.spy()
      controlled.exporter.export(sessionTrace)
      missAgentForSettings(controlled)

      controlled.exporter.flush(done)
      clock.tick(20_000)
      sinon.assert.notCalled(done)

      controlled.finishAgentInfo(null, { endpoints: ['/evp_proxy/v4/'] })
      await Promise.resolve()

      sinon.assert.calledOnceWithExactly(controlled.writers[0].append, sessionTrace)
      sinon.assert.calledOnce(controlled.writers[0].flush)
      sinon.assert.calledOnceWithExactly(done, undefined)
      assertDiscoveryResult(controlled, 'evp_late')
    })

    it('flushes with the fallback writer when the Agent never answers during the final flush', async () => {
      const controlled = createControlledExporter()
      const done = sinon.spy()
      const trace = [{ type: 'test' }]
      controlled.exporter.export(trace)
      missAgentForSettings(controlled)

      controlled.exporter.flush(done)
      clock.tick(lateAgentInfoTimeoutMs - agentInfoTimeoutMs)
      controlled.finishAgentInfo(connectionRefused())
      await Promise.resolve()

      sinon.assert.calledOnceWithExactly(controlled.writers[0].append, trace)
      sinon.assert.calledOnceWithExactly(done, undefined)
      assertDiscoveryResult(controlled, 'legacy_unreachable')
    })
  })

  it('ends late Agent discovery on an HTTP error but keeps retrying while the Agent is not listening', async () => {
    const controlled = createControlledExporter()
    controlled.finishAgentInfo(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    const { transport } = controlled.getRequestOptions()
    nock(url)
      .get('/info').reply(503)
      .get('/info').replyWithError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    const send = () => new Promise(resolve => {
      transport('', { url, path: '/info', method: 'GET', retry: false }, error => resolve(error))
    })

    const httpError = await send()
    const networkError = await send()

    assert.strictEqual(httpError.status, 503)
    assert.strictEqual(httpError.retryable, false)
    assert.strictEqual(networkError.code, 'ECONNREFUSED')
    assert.strictEqual(networkError.retryable, undefined)
  })

  it('does not let late Agent discovery sockets keep the process alive', () => {
    const controlled = createControlledExporter()
    controlled.finishAgentInfo(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    const { agent } = controlled.getRequestOptions()
    const unref = sinon.spy(net.Socket.prototype, 'unref')

    try {
      const socket = agent.createConnection({ host: '127.0.0.1', port: 1 })
      socket.on('error', () => {})
      socket.destroy()

      sinon.assert.calledOn(unref, socket)
    } finally {
      unref.restore()
    }
  })

  it('should query /info right when it is instantiated', async () => {
    const scope = nock(url)
      .get('/info')
      .reply(200, JSON.stringify({
        endpoints: ['/evp_proxy/v2'],
      }))

    const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })

    assert.notStrictEqual(agentProxyCiVisibilityExporter, null)
    await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
    assert.strictEqual(scope.isDone(), true)
  })

  it('bounds agent info initialization independently of the final flush timeout', () => {
    const clock = sinon.useFakeTimers()
    try {
      const controlled = createControlledExporter()

      assert.strictEqual(controlled.getRequestOptions().deadline, Date.now() + agentInfoTimeoutMs)
      assert.strictEqual(controlled.getRequestOptions().timeoutFromCreation, undefined)
    } finally {
      clock.restore()
    }
  })

  it('aborts pending agent info initialization when an empty final flush completes', () => {
    const controlled = createControlledExporter()
    const done = sinon.spy()
    const { signal } = controlled.getRequestOptions()

    controlled.exporter.flush(done)

    assert.strictEqual(signal.aborted, true)
    sinon.assert.calledOnceWithExactly(done)
  })

  it('exports buffered data and flushes it when initialization finishes within the final deadline', async () => {
    const clock = sinon.useFakeTimers()
    try {
      const controlled = createControlledExporter()
      const trace = [{ type: 'test' }]
      const done = sinon.spy()

      controlled.exporter.export(trace)
      controlled.exporter.flush(done)

      const requestOptions = controlled.getRequestOptions()
      assert.strictEqual(requestOptions.keepProcessAlive, true)
      assert.strictEqual(requestOptions.signal.aborted, false)
      assert.strictEqual(requestOptions.deadline, Date.now() + agentInfoTimeoutMs)

      controlled.finishAgentInfo(null, { endpoints: ['/evp_proxy/v2'] })
      await Promise.resolve()

      assert.strictEqual(controlled.writers.length, 2)
      sinon.assert.calledOnceWithExactly(controlled.writers[0].append, trace)
      for (const writer of controlled.writers) {
        sinon.assert.calledOnce(writer.flush)
        assert.strictEqual(writer.flush.firstCall.args[1].deadline, Date.now() + FINAL_FLUSH_TIMEOUT)
      }
      sinon.assert.calledOnceWithExactly(done, undefined)
    } finally {
      clock.restore()
    }
  })

  it('exports suite events before buffered module and session events after initialization', async () => {
    const controlled = createControlledExporter()
    const suiteEvent = { type: 'test_suite_end', span_id: '1' }
    const moduleAndSessionEvents = [
      { type: 'test_module_end' },
      { type: 'test_session_end' },
    ]
    const done = sinon.spy()

    controlled.exporter.export([suiteEvent])
    controlled.exporter.export(moduleAndSessionEvents)
    controlled.exporter.flush(done)

    controlled.finishAgentInfo(null, { endpoints: ['/evp_proxy/v2'] })
    await Promise.resolve()

    sinon.assert.calledWithExactly(controlled.writers[0].append.firstCall, [suiteEvent])
    sinon.assert.calledWithExactly(controlled.writers[0].append.secondCall, moduleAndSessionEvents)
    sinon.assert.calledOnceWithExactly(done, undefined)
  })

  it('aborts initialization and uses the fallback writer for later sessions', async () => {
    const clock = sinon.useFakeTimers()
    try {
      const controlled = createControlledExporter()
      const firstDone = sinon.spy()
      const firstTrace = [{ type: 'test' }]
      const firstCoverage = { traceId: '1', spanId: '1', files: [] }

      controlled.exporter.export(firstTrace)
      controlled.exporter.exportCoverage(firstCoverage)
      controlled.exporter.flush(firstDone)
      const { signal } = controlled.getRequestOptions()

      clock.tick(FINAL_FLUSH_TIMEOUT)

      assert.strictEqual(signal.aborted, true)
      assert.strictEqual(signal.reason.code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')
      sinon.assert.calledOnceWithExactly(firstDone, signal.reason)

      controlled.finishAgentInfo(signal.reason)
      await Promise.resolve()
      clock.tick(100)

      sinon.assert.calledOnce(firstDone)
      assert.strictEqual(controlled.writers.length, 1)
      sinon.assert.notCalled(controlled.writers[0].append)
      assert.deepStrictEqual(controlled.exporter.getUncodedTraces(), [])
      assert.deepStrictEqual(controlled.exporter._coverageBuffer, [])

      const secondDone = sinon.spy()
      const secondTrace = [{ type: 'test' }]
      controlled.exporter.export(secondTrace)
      controlled.exporter.flush(secondDone)

      sinon.assert.calledOnceWithExactly(controlled.writers[0].append, secondTrace)
      sinon.assert.calledOnce(controlled.writers[0].flush)
      sinon.assert.calledOnceWithExactly(secondDone, undefined)
    } finally {
      clock.restore()
    }
  })

  it('keeps overlapping initialization owned by the latest final flush', async () => {
    const clock = sinon.useFakeTimers()
    try {
      const controlled = createControlledExporter()
      const firstDone = sinon.spy()
      const firstTrace = [{ type: 'test', name: 'first session' }]
      const overlapDelay = FINAL_FLUSH_TIMEOUT / 2

      controlled.exporter.export(firstTrace)
      controlled.exporter.flush(firstDone)
      const requestOptions = controlled.getRequestOptions()

      clock.tick(overlapDelay)

      const secondDone = sinon.spy()
      const secondTrace = [{ type: 'test', name: 'second session' }]
      controlled.exporter.export(secondTrace)
      controlled.exporter.flush(secondDone)

      assert.strictEqual(requestOptions.deadline, agentInfoTimeoutMs)

      clock.tick(overlapDelay)

      assert.strictEqual(requestOptions.signal.aborted, false)
      sinon.assert.calledOnce(firstDone)
      assert.strictEqual(firstDone.firstCall.args[0].code, 'ERR_DD_TEST_OPTIMIZATION_FLUSH_TIMEOUT')
      sinon.assert.notCalled(secondDone)

      controlled.finishAgentInfo(new Error('agent info unavailable'))
      await Promise.resolve()

      assert.strictEqual(controlled.writers.length, 1)
      sinon.assert.calledWithExactly(controlled.writers[0].append.firstCall, firstTrace)
      sinon.assert.calledWithExactly(controlled.writers[0].append.secondCall, secondTrace)
      sinon.assert.calledOnce(controlled.writers[0].flush)
      sinon.assert.calledOnceWithExactly(secondDone, undefined)

      clock.tick(20_000)
      sinon.assert.calledOnce(firstDone)
      sinon.assert.calledOnce(secondDone)
    } finally {
      clock.restore()
    }
  })

  it('should store traces and coverages as is until the query to /info is resolved', async () => {
    nock(url)
      .get('/info')
      .delay(queryDelay)
      .reply(200, JSON.stringify({
        endpoints: ['/evp_proxy/v2/'],
      }))
    const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })

    const trace = [{ span_id: '1234' }]
    const coverage = {
      traceId: '1',
      spanId: '2',
      files: ['example.js'],
    }
    agentProxyCiVisibilityExporter.export(trace)
    agentProxyCiVisibilityExporter.exportCoverage(coverage)

    assertObjectContains(agentProxyCiVisibilityExporter.getUncodedTraces(), [trace])
    assertObjectContains(agentProxyCiVisibilityExporter._coverageBuffer, [coverage])

    agentProxyCiVisibilityExporter.export = sinon.spy()
    agentProxyCiVisibilityExporter.exportCoverage = sinon.spy()

    await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

    const uncodedTraces = agentProxyCiVisibilityExporter.getUncodedTraces()
    assert.ok(!uncodedTraces.includes(trace), `Got: ${inspect(uncodedTraces)}`)
    assert.ok(
      !(agentProxyCiVisibilityExporter._coverageBuffer).includes(coverage),
      `Got: ${inspect(agentProxyCiVisibilityExporter._coverageBuffer)}`
    )
    // old traces and coverages are exported at once
    sinon.assert.calledWith(agentProxyCiVisibilityExporter.export, trace)
    sinon.assert.calledWith(agentProxyCiVisibilityExporter.exportCoverage, coverage)
  })

  describe('agent is evp compatible', () => {
    beforeEach(() => {
      nock(url)
        .get('/info')
        .delay(queryDelay)
        .reply(200, JSON.stringify({
          endpoints: [
            '/evp_proxy/v2/',
            '/debugger/v1/input',
          ],
        }))
    })

    it('should initialise AgentlessWriter and CoverageWriter', async () => {
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
      assert.ok(agentProxyCiVisibilityExporter._writer instanceof AgentlessWriter)
      assert.ok(agentProxyCiVisibilityExporter._coverageWriter instanceof CoverageWriter)
    })

    it('should process test suite level visibility spans', async () => {
      const mockWriter = {
        append: sinon.spy(),
        flush: sinon.spy(),
      }
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
      agentProxyCiVisibilityExporter._writer = mockWriter
      const testSuiteTrace = [{ type: 'test_suite_end' }]
      const testSessionTrace = [{ type: 'test_session_end' }]
      agentProxyCiVisibilityExporter.export(testSuiteTrace)
      agentProxyCiVisibilityExporter.export(testSessionTrace)
      sinon.assert.calledWith(mockWriter.append, testSuiteTrace)
      sinon.assert.calledWith(mockWriter.append, testSessionTrace)
    })

    it('should process coverages', async () => {
      const mockWriter = {
        append: sinon.spy(),
        flush: sinon.spy(),
      }
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
      agentProxyCiVisibilityExporter._coverageWriter = mockWriter
      const coverage = {
        traceId: '1',
        spanId: '1',
        files: [],
      }
      agentProxyCiVisibilityExporter._libraryConfig = { isCodeCoverageEnabled: true }
      agentProxyCiVisibilityExporter.exportCoverage(coverage)
      sinon.assert.calledWith(mockWriter.append, { spanId: '1', traceId: '1', files: [] })
    })

    context('if isTestDynamicInstrumentationEnabled is set', () => {
      it('should initialise DynamicInstrumentationLogsWriter', async () => {
        const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({
          url,
          tags,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
        assert.ok(agentProxyCiVisibilityExporter._logsWriter instanceof DynamicInstrumentationLogsWriter)
      })

      it('should process logs', async () => {
        const mockWriter = {
          append: sinon.spy(),
          flush: sinon.spy(),
        }
        const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({
          url,
          tags,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
        agentProxyCiVisibilityExporter._logsWriter = mockWriter
        const log = { message: 'hello' }
        agentProxyCiVisibilityExporter.exportDiLogs({}, log)
        sinon.assert.calledWith(mockWriter.append, sinon.match(log))
      })
    })
  })

  describe('agent is not evp compatible', () => {
    beforeEach(() => {
      nock(url)
        .get('/info')
        .delay(queryDelay)
        .reply(200, JSON.stringify({
          endpoints: ['/v0.4/traces'],
        }))
    })

    it('should initialise AgentWriter', async () => {
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
      assert.ok(agentProxyCiVisibilityExporter._writer instanceof AgentWriter)
      assert.strictEqual(agentProxyCiVisibilityExporter._coverageWriter, undefined)
    })

    it('should forward prioritySampler to AgentWriter and update rates on flush', async () => {
      const rateByService = { 'service:test,env:ci': 0.5 }
      const tracesScope = nock(url)
        .put('/v0.4/traces')
        .reply(200, JSON.stringify({ rate_by_service: rateByService }))
      const prioritySampler = { update: sinon.spy() }
      const logErrorSpy = sinon.spy(log, 'error')

      try {
        const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter(
          { url, tags, protocolVersion: '0.4' },
          prioritySampler
        )
        await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

        agentProxyCiVisibilityExporter.export([{
          trace_id: id('1234abcd1234abcd'),
          span_id: id('1234abcd1234abcd'),
          parent_id: id('1234abcd1234abcd'),
          name: 'test',
          resource: 'test-r',
          service: 'test-s',
          type: 'test',
          error: 0,
          meta: {},
          metrics: {},
          start: 123,
          duration: 456,
          links: [],
        }])

        await new Promise((resolve, reject) => {
          agentProxyCiVisibilityExporter.flush(err => (err ? reject(err) : resolve()))
        })

        assert.strictEqual(tracesScope.isDone(), true)
        sinon.assert.calledOnceWithExactly(prioritySampler.update, rateByService)
        sinon.assert.notCalled(logErrorSpy)
      } finally {
        logErrorSpy.restore()
      }
    })

    it('should not process test suite level visibility spans', async () => {
      const mockWriter = {
        append: sinon.spy(),
        flush: sinon.spy(),
      }
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
      agentProxyCiVisibilityExporter._writer = mockWriter
      const testSuiteTrace = [{ type: 'test_suite_end' }]
      const testSessionTrace = [{ type: 'test_session_end' }]
      agentProxyCiVisibilityExporter.export(testSuiteTrace)
      agentProxyCiVisibilityExporter.export(testSessionTrace)
      sinon.assert.notCalled(mockWriter.append)
    })

    it('should not process coverages', async () => {
      const mockWriter = {
        append: sinon.spy(),
        flush: sinon.spy(),
      }
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
      agentProxyCiVisibilityExporter._writer = mockWriter
      agentProxyCiVisibilityExporter._coverageWriter = mockWriter
      const testSuiteTrace = [{ type: 'test_suite_end' }]
      const testSessionTrace = [{ type: 'test_session_end' }]
      agentProxyCiVisibilityExporter.export(testSuiteTrace)
      agentProxyCiVisibilityExporter.export(testSessionTrace)
      agentProxyCiVisibilityExporter.exportCoverage({
        traceId: '1',
        spanId: '1',
        files: [],
      })
      sinon.assert.notCalled(mockWriter.append)
    })

    context('if isTestDynamicInstrumentationEnabled is set', () => {
      it('should not initialise DynamicInstrumentationLogsWriter', async () => {
        const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({
          url,
          tags,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
        assert.strictEqual(agentProxyCiVisibilityExporter._logsWriter, undefined)
      })

      it('should not process logs', async () => {
        const mockWriter = {
          append: sinon.spy(),
          flush: sinon.spy(),
        }
        const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({
          url,
          tags,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })
        await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
        agentProxyCiVisibilityExporter._logsWriter = mockWriter
        const log = { message: 'hello' }
        agentProxyCiVisibilityExporter.exportDiLogs({}, log)
        sinon.assert.notCalled(mockWriter.append)
      })
    })
  })

  describe('export', () => {
    it('should flush after the flush interval if a trace has been exported', async () => {
      const mockWriter = {
        append: sinon.spy(),
        flush: sinon.spy(),
      }

      nock(url)
        .get('/info')
        .delay(queryDelay)
        .reply(200, JSON.stringify({
          endpoints: ['/evp_proxy/v2/'],
        }))
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({
        url,
        flush: { DD_TRACE_FLUSH_INTERVAL: flushInterval },
        tags,
      })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

      agentProxyCiVisibilityExporter._writer = mockWriter
      agentProxyCiVisibilityExporter._coverageWriter = mockWriter
      const trace = [{ span_id: '1234' }]
      agentProxyCiVisibilityExporter.export(trace)
      sinon.assert.calledWith(mockWriter.append, trace)
      await new Promise(resolve => setTimeout(resolve, flushInterval))
      sinon.assert.called(mockWriter.flush)
    })

    it('should flush after the flush interval if a coverage has been exported', async () => {
      const mockWriter = {
        append: sinon.spy(),
        flush: sinon.spy(),
      }

      nock(url)
        .get('/info')
        .delay(queryDelay)
        .reply(200, JSON.stringify({
          endpoints: ['/evp_proxy/v2/'],
        }))

      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({
        url,
        flush: { DD_TRACE_FLUSH_INTERVAL: flushInterval },
        tags,
      })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

      agentProxyCiVisibilityExporter._writer = mockWriter
      agentProxyCiVisibilityExporter._coverageWriter = mockWriter

      const coverage = {
        traceId: '1',
        spanId: '1',
        files: [],
      }
      agentProxyCiVisibilityExporter._libraryConfig = { isCodeCoverageEnabled: true }
      agentProxyCiVisibilityExporter.exportCoverage(coverage)
      sinon.assert.calledWith(mockWriter.append, { traceId: '1', spanId: '1', files: [] })
      await new Promise(resolve => setTimeout(resolve, flushInterval))
      sinon.assert.called(mockWriter.flush)
    })
  })

  describe('setUrl', () => {
    it('should set the URL on self and writers', async () => {
      const mockWriter = {
        setUrl: sinon.spy(),
      }
      const mockCoverageWriter = {
        setUrl: sinon.spy(),
      }
      nock(url)
        .get('/info')
        .reply(200, JSON.stringify({
          endpoints: ['/evp_proxy/v2/'],
        }))
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise
      agentProxyCiVisibilityExporter._writer = mockWriter
      agentProxyCiVisibilityExporter._coverageWriter = mockCoverageWriter

      const newUrl = 'http://example2.com'
      const newCoverageUrl = 'http://example3.com'
      agentProxyCiVisibilityExporter.setUrl(newUrl, newCoverageUrl)
      const urlObj = new URL(newUrl)
      const coverageUrlObj = new URL(newCoverageUrl)

      assert.deepStrictEqual(agentProxyCiVisibilityExporter._url, urlObj)
      assert.deepStrictEqual(agentProxyCiVisibilityExporter._coverageUrl, coverageUrlObj)
      sinon.assert.calledWith(mockWriter.setUrl, urlObj)
      sinon.assert.calledWith(mockCoverageWriter.setUrl, coverageUrlObj)
    })
  })

  describe('_isGzipCompatible', () => {
    it('should set _isGzipCompatible to true if the newest version is v4 or newer', async () => {
      const scope = nock(url)
        .get('/info')
        .reply(200, JSON.stringify({
          endpoints: ['/evp_proxy/v2', '/evp_proxy/v3', '/evp_proxy/v4/', '/evp_proxy/v5'],
        }))

      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })

      assert.notStrictEqual(agentProxyCiVisibilityExporter, null)

      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

      assert.strictEqual(agentProxyCiVisibilityExporter._isGzipCompatible, true)
      assert.strictEqual(scope.isDone(), true)
    })

    it('should set _isGzipCompatible to false if the newest version is v3 or older', async () => {
      const scope = nock(url)
        .get('/info')
        .reply(200, JSON.stringify({
          endpoints: ['/evp_proxy/v2', '/evp_proxy/v3'],
        }))

      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })

      assert.notStrictEqual(agentProxyCiVisibilityExporter, null)

      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

      assert.strictEqual(agentProxyCiVisibilityExporter._isGzipCompatible, false)
      assert.strictEqual(scope.isDone(), true)
    })

    // Long enough for the test-cycle payload to pass the gzip size threshold.
    const testName = 'test name '.repeat(200)

    /**
     * Sends one test event through the test-cycle writer that the exporter creates for the advertised endpoints.
     *
     * @param {string[]} endpoints
     * @param {string} evpProxyPrefix
     * @returns {Promise<{ body: string, headers: import('node:http').IncomingHttpHeaders }>}
     */
    async function sendTestCyclePayload (endpoints, evpProxyPrefix) {
      let intakeRequest
      const scope = nock(url)
        .get('/info')
        .reply(200, JSON.stringify({ endpoints }))
        .post(`${evpProxyPrefix}/api/v2/citestcycle`)
        .reply(function (_, body) {
          intakeRequest = { body, headers: this.req.headers }
          return [202, '{}']
        })
      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })
      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

      const writer = agentProxyCiVisibilityExporter._writer
      writer.append([{
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('0'),
        name: 'test',
        resource: 'test-r',
        service: 'test-s',
        type: 'test',
        error: 0,
        meta: { 'test.name': testName },
        metrics: {},
        start: 123,
        duration: 456,
      }])
      await new Promise((resolve, reject) => writer.flush(error => error ? reject(error) : resolve()))

      assert.strictEqual(scope.isDone(), true)
      return intakeRequest
    }

    it('gzips test-cycle payloads sent through EVP proxy v4', async () => {
      const { body, headers } = await sendTestCyclePayload(
        ['/evp_proxy/v2', '/evp_proxy/v3', '/evp_proxy/v4/'],
        '/evp_proxy/v4'
      )

      assert.strictEqual(headers['content-encoding'], 'gzip')
      // Nock passes a binary request body as hex.
      const payload = msgpack.decode(gunzipSync(Buffer.from(body, 'hex')), { useBigInt64: true })
      assert.strictEqual(payload.events[0].content.meta['test.name'], testName)
    })

    it('sends uncompressed test-cycle payloads through EVP proxy versions before v4', async () => {
      const { headers } = await sendTestCyclePayload(['/evp_proxy/v2', '/evp_proxy/v3'], '/evp_proxy/v2')

      assert.strictEqual(headers['content-encoding'], undefined)
    })
  })

  describe('evpProxyPrefix', () => {
    it('should set evpProxyPrefix to v2 if the newest version is v3', async () => {
      const scope = nock(url)
        .get('/info')
        .reply(200, JSON.stringify({
          endpoints: ['/evp_proxy/v2', '/evp_proxy/v3'],
        }))

      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })

      assert.notStrictEqual(agentProxyCiVisibilityExporter, null)

      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

      assert.strictEqual(agentProxyCiVisibilityExporter.evpProxyPrefix, '/evp_proxy/v2')
      assert.strictEqual(scope.isDone(), true)
    })

    it('should set evpProxyPrefix to v4 if the newest version is v4', async () => {
      const scope = nock(url)
        .get('/info')
        .reply(200, JSON.stringify({
          endpoints: ['/evp_proxy/v2', '/evp_proxy/v3', '/evp_proxy/v4/'],
        }))

      const agentProxyCiVisibilityExporter = new AgentProxyCiVisibilityExporter({ url, tags })

      assert.notStrictEqual(agentProxyCiVisibilityExporter, null)

      await agentProxyCiVisibilityExporter._canUseCiVisProtocolPromise

      assert.strictEqual(agentProxyCiVisibilityExporter.evpProxyPrefix, '/evp_proxy/v4')
      assert.strictEqual(scope.isDone(), true)
    })

    for (const [label, body] of [
      ['an empty object', JSON.stringify({})],
      ['null', JSON.stringify(null)],
      ['non-array endpoints', JSON.stringify({ endpoints: null })],
    ]) {
      it(`falls back to AgentWriter without throwing when /info returns ${label}`, async () => {
        const scope = nock(url)
          .get('/info')
          .reply(200, body)

        const exporter = new AgentProxyCiVisibilityExporter({
          url,
          tags,
          testOptimization: { DD_TEST_FAILED_TEST_REPLAY_ENABLED: true },
        })

        const canUseCiVisProtocol = await exporter._canUseCiVisProtocolPromise

        assert.strictEqual(canUseCiVisProtocol, false)
        assert.ok(exporter._writer instanceof AgentWriter)
        assert.strictEqual(exporter._logsWriter, undefined)
        assert.strictEqual(scope.isDone(), true)
      })
    }

    it('ignores non-string entries in /info endpoints', async () => {
      const scope = nock(url)
        .get('/info')
        .reply(200, JSON.stringify({
          endpoints: [null, 42, {}, '/evp_proxy/v2'],
        }))

      const exporter = new AgentProxyCiVisibilityExporter({ url, tags })

      const canUseCiVisProtocol = await exporter._canUseCiVisProtocolPromise

      assert.strictEqual(canUseCiVisProtocol, true)
      assert.strictEqual(exporter.evpProxyPrefix, '/evp_proxy/v2')
      assert.strictEqual(scope.isDone(), true)
    })
  })
})
