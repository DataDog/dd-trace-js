'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const { once } = require('node:events')
const os = require('node:os')
const path = require('node:path')

const dc = require('dc-polyfill')
const { describe, it, beforeEach, afterEach, before, after } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire').noPreserveCache()

const { assertObjectContains } = require('../../../../integration-tests/helpers')
require('../setup/core')
const { storage } = require('../../../datadog-core')
const tracerVersion = require('../../../../package.json').version
const processTags = require('../../src/process-tags')
const logCollector = require('../../src/telemetry/logs/log-collector')
const telemetryLogs = require('../../src/telemetry/logs')
const { ddBasePath } = require('../../src/util')

const DEFAULT_HEARTBEAT_INTERVAL = 60000
const DEFAULT_EXTENDED_HEARTBEAT_INTERVAL = 86400000

let traceAgent
let traceAgentSeqBase

describe('telemetry (proxy)', () => {
  let telemetry
  let proxy

  before(() => {
    require('../../src/process-tags').initialize()
  })

  beforeEach(() => {
    telemetry = sinon.spy({
      start () {},
      updateIntegrations () {},
      updateConfig () {},
      updateProfilerEnabled () {},
      appClosing () {},
      flush () {},
    })

    proxy = proxyquire('../../src/telemetry', {
      './telemetry': telemetry,
    })
  })

  it('does not flush before telemetry is started', () => {
    const onDone = sinon.spy()
    proxy.flush()
    proxy.flush(onDone)
    sinon.assert.notCalled(telemetry.flush)
    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('should proxy when enabled', () => {
    const config = { resource: {}, telemetry: { DD_INSTRUMENTATION_TELEMETRY_ENABLED: true } }
    const onDone = sinon.spy()

    proxy.start(config)
    proxy.updateIntegrations()
    proxy.updateConfig([], config)
    proxy.appClosing()
    proxy.flush()
    proxy.flush(onDone)

    sinon.assert.calledWith(telemetry.start, config)
    sinon.assert.called(telemetry.updateIntegrations)
    sinon.assert.called(telemetry.updateConfig)
    sinon.assert.called(telemetry.appClosing)
    sinon.assert.calledTwice(telemetry.flush)
    sinon.assert.calledWithExactly(telemetry.flush.firstCall)
    sinon.assert.calledWithExactly(telemetry.flush.secondCall, onDone)
  })

  it('does not report the profiler state before telemetry is loaded', () => {
    proxy.updateProfilerEnabled(true)
    sinon.assert.notCalled(telemetry.updateProfilerEnabled)
  })

  it('should proxy the profiler state once telemetry is started', () => {
    const config = { resource: {}, telemetry: { DD_INSTRUMENTATION_TELEMETRY_ENABLED: true } }

    proxy.start(config)
    proxy.updateProfilerEnabled(true)

    sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, true)
  })

  it('should proxy when enabled from updateConfig', () => {
    const config = { resource: {}, telemetry: { DD_INSTRUMENTATION_TELEMETRY_ENABLED: true } }

    proxy.updateConfig([], config)
    proxy.updateIntegrations()
    proxy.appClosing()
    proxy.flush()

    sinon.assert.called(telemetry.updateIntegrations)
    sinon.assert.calledWith(telemetry.updateConfig, [], config)
    sinon.assert.called(telemetry.appClosing)
    sinon.assert.called(telemetry.flush)
  })
})

describe('telemetry', () => {
  let telemetry
  let pluginsByName

  before(done => {
    // I'm not sure how, but some other test in some other file keeps context
    // alive after it's done, meaning this test here runs in its async context.
    // If we don't no-op the server inside it, it will trace it, which will
    // screw up this test file entirely. -- bengl

    storage('legacy').run({ noop: true }, () => {
      traceAgent = http.createServer(async (req, res) => {
        const chunks = []
        for await (const chunk of req) {
          chunks.push(chunk)
        }
        req.body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        traceAgent.reqs.push(req)
        traceAgent.emit('handled-req')
        res.end()
      }).listen(0, done)
    })

    logCollector.reset()
    traceAgent.reqs = []
    traceAgentSeqBase = undefined

    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
    })

    pluginsByName = {
      foo2: { _enabled: true },
      bar2: { _enabled: false },
    }
    /**
     * @typedef {{
     *   field: string,
     *   child: { field: string, parent: CircularObject | null },
     * }} CircularObject
     */

    /** @type {CircularObject} */
    const circularObject = {
      child: { parent: null, field: 'child_value' },
      field: 'parent_value',
    }
    circularObject.child.parent = circularObject

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_LOG_COLLECTION_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: DEFAULT_HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      tracing: {
        DD_TRACE_EXPERIMENTAL_EXPORTER: '',
        DD_TRACE_PEER_SERVICE_MAPPING: {
          service_1: 'remapped_service_1',
          service_2: 'remapped_service_2',
        },
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: traceAgent.address().port,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: { 'runtime-id': '1a2b3c' },
      },
      circularObject,
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: 'true' },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: true },
      DD_INSTRUMENTATION_INSTALL_ID: '68e75c48-57ca-4a12-adfc-575c4b05fcbe',
      DD_INSTRUMENTATION_INSTALL_TYPE: 'k8s_single_step',
      DD_INSTRUMENTATION_INSTALL_TIME: '1703188212',
    }, {
      _pluginsByName: pluginsByName,
    }, {
      tags: 'component:example',
    })
  })

  after(() => {
    telemetryLogs.stop()
    logCollector.reset()
    traceAgent.close()
  })

  it('should send app-started', () => {
    return testSeq(1, 'app-started', payload => {
      assert.deepStrictEqual(payload.products, {
        appsec: { enabled: true },
        profiler: { version: tracerVersion, enabled: true },
        dynamic_instrumentation: { enabled: true },
      })
      assert.deepStrictEqual(payload.install_signature, {
        install_id: '68e75c48-57ca-4a12-adfc-575c4b05fcbe',
        install_type: 'k8s_single_step',
        install_time: '1703188212',
      })
    })
  })

  it('should include process_tags in telemetry application object', async () => {
    // Wait for the app-started request
    while (traceAgent.reqs.length < 1) {
      await once(traceAgent, 'handled-req')
    }
    const req = traceAgent.reqs[0]

    // Verify process_tags exists in application object
    assert.ok(req.body.application, 'application object should exist')
    assert.ok(req.body.application.process_tags, 'process_tags should exist in application object')
    assert.strictEqual(typeof req.body.application.process_tags, 'object', 'process_tags should be an object')

    // Verify specific process tag fields by name
    const processTags = req.body.application.process_tags
    assert.ok(Object.hasOwn(processTags, 'entrypoint.type'), 'should have entrypoint.type field')
    assert.strictEqual(processTags['entrypoint.type'], 'script', 'entrypoint.type should be "script"')

    assert.ok(Object.hasOwn(processTags, 'entrypoint.workdir'), 'should have entrypoint.workdir field')
    assert.strictEqual(typeof processTags['entrypoint.workdir'], 'string', 'entrypoint.workdir should be a string')

    assert.ok(Object.hasOwn(processTags, 'entrypoint.name'), 'should have entrypoint.name field')
    assert.strictEqual(typeof processTags['entrypoint.name'], 'string', 'entrypoint.name should be a string')

    assert.ok(Object.hasOwn(processTags, 'entrypoint.basedir'), 'should have entrypoint.basedir field')
    assert.strictEqual(typeof processTags['entrypoint.basedir'], 'string', 'entrypoint.basedir should be a string')

    // package.json.name should exist
    assert.ok(Object.hasOwn(processTags, 'package.json.name'), 'should have package.json.name field')
    assert.strictEqual(typeof processTags['package.json.name'], 'string', 'package.json.name should be a string')

    // Verify no undefined values in process_tags
    Object.entries(processTags).forEach(([key, value]) => {
      assert.notStrictEqual(value, undefined, `process_tags.${key} should not be undefined`)
    })
  })

  it('should send app-integrations', () => {
    return testSeq(2, 'app-integrations-change', payload => {
      assert.deepStrictEqual(payload, {
        integrations: [
          { name: 'foo2', enabled: true, auto_enabled: true, process_tags: processTags.tagsObject },
          { name: 'bar2', enabled: false, auto_enabled: true, process_tags: processTags.tagsObject },
        ],
      })
    })
  })

  it('should send app-integrations-change', () => {
    pluginsByName.baz2 = { _enabled: true }
    telemetry.updateIntegrations()

    return testSeq(3, 'app-integrations-change', payload => {
      assert.deepStrictEqual(payload, {
        integrations: [
          { name: 'baz2', enabled: true, auto_enabled: true, process_tags: processTags.tagsObject },
        ],
      })
    })
  })

  it('should send app-integrations-change', () => {
    pluginsByName.boo2 = { _enabled: true }
    telemetry.updateIntegrations()

    return testSeq(4, 'app-integrations-change', payload => {
      assert.deepStrictEqual(payload, {
        integrations: [
          { name: 'boo2', enabled: true, auto_enabled: true, process_tags: processTags.tagsObject },
        ],
      })
    })
  })

  // TODO: test it's called on beforeExit instead of calling directly
  it('should send app-closing', () => {
    telemetry.appClosing()
    return testSeq(5, 'app-closing', payload => {
      assert.deepStrictEqual(payload, {})
    })
  })

  it('should flush logs with startup metadata after app-closing', async () => {
    telemetry.appClosing()
    logCollector.reset()
    dc.channel('datadog:telemetry:log').publish(Object.freeze({
      message: 'Product diagnostic', level: 'WARN', tags: 'log_type:diagnostic',
    }))
    const cause = new TypeError('customer-secret')
    cause.stack = `TypeError: customer-secret\n    at request (${ddBasePath}request.js:1:2)`
    dc.channel('datadog:log:error:record').publish({
      message: 'Shared request failed', cause, sendViaTelemetry: true,
    })

    telemetry.flush()

    let request
    while (!request) {
      request = traceAgent.reqs.find(({ body }) => body.request_type === 'logs' &&
        body.payload.logs.some(entry => entry.message === 'Shared request failed'))
      if (!request) await once(traceAgent, 'handled-req')
    }
    assert.deepStrictEqual(request.body.payload.logs, [
      { message: 'Product diagnostic', level: 'WARN', tags: 'log_type:diagnostic,component:example' },
      {
        message: 'Shared request failed',
        level: 'ERROR',
        count: 1,
        stack_trace: 'TypeError: redacted\n    at request (request.js:1:2)',
        tags: 'component:example',
      },
    ])
  })

  it('should do nothing when not enabled', (done) => {
    const server = http.createServer(() => {
      assert.fail('server should not be called')
    }).listen(0, () => {
      telemetry.start({
        telemetry: {
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: false,
          DD_TELEMETRY_HEARTBEAT_INTERVAL: 60000,
          DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
        },
        agent: {
          DD_AGENT_HOST: 'localhost',
          DD_TRACE_AGENT_PORT: (/** @type {import('net').AddressInfo} */ (server.address())).port,
        },
        appsec: { DD_APPSEC_SCA_ENABLED: false },
      })

      setTimeout(() => {
        server.close()
        done()
      }, 10)
    })
  })

  it('should not send app-closing or flush if telemetry is not enabled', () => {
    const sendDataStub = sinon.stub()
    const notEnabledTelemetry = proxyquire('../../src/telemetry/telemetry', {
      './send-data': {
        sendData: sendDataStub,
      },
    })
    notEnabledTelemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: false,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: DEFAULT_HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      appsec: { DD_APPSEC_ENABLED: false, DD_APPSEC_SCA_ENABLED: undefined },
      profiling: { DD_PROFILING_ENABLED: false },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, {
      _pluginsByName: pluginsByName,
    })
    notEnabledTelemetry.appClosing()
    const onDone = sinon.spy()
    notEnabledTelemetry.flush()
    notEnabledTelemetry.flush(onDone)
    assert.strictEqual(sendDataStub.called, false)
    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('should wait for both earlier appClosing sends and new flush sends before completing flush callback', () => {
    const requestCallbacks = []
    const requestStub = sinon.stub().callsFake((data, _options, cb) => {
      requestCallbacks.push({ data: JSON.parse(data), cb })
    })
    const sendDataModule = proxyquire('../../src/telemetry/send-data', {
      '../exporters/common/request': requestStub,
    })
    const metricsSend = sinon.stub().callsFake((cfg, app, hostObj) => {
      sendDataModule.sendData(cfg, app, hostObj, 'generate-metrics', { namespace: 'civisibility', series: [] })
    })
    const logsSend = sinon.stub().callsFake((cfg, app, hostObj) => {
      sendDataModule.sendData(cfg, app, hostObj, 'logs', { logs: [] })
    })
    const flushTelemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': { id () { return 'test docker id' } },
      './send-data': sendDataModule,
      './metrics': {
        manager: {
          send: metricsSend,
        },
      },
      './logs': {
        start: sinon.stub(),
        send: logsSend,
      },
    })

    flushTelemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: DEFAULT_HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: { DD_AGENT_HOST: 'localhost', DD_TRACE_AGENT_PORT: 0 },
      resource: { DD_SERVICE: 'test service', DD_TAGS: { 'runtime-id': '1a2b3c' } },
      tracing: { DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v0' },
      appsec: { DD_APPSEC_ENABLED: false, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: 'false' },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, { _pluginsByName: {} })

    // Complete startup sends first.
    for (const entry of requestCallbacks.splice(0)) {
      entry.cb(null)
    }

    // Earlier fire-and-forget appClosing() (as in Jest/Playwright before exporter.flush).
    flushTelemetry.appClosing()
    const earlierRequests = requestCallbacks.splice(0)
    assert.ok(earlierRequests.some(({ data }) => data.request_type === 'app-closing'))
    assert.ok(earlierRequests.some(({ data }) => data.request_type === 'generate-metrics'))
    assert.ok(earlierRequests.some(({ data }) => data.request_type === 'logs'))

    const onDone = sinon.spy()
    flushTelemetry.flush(onDone)
    const laterRequests = requestCallbacks.splice(0)
    assert.strictEqual(laterRequests.length, 2)
    sinon.assert.notCalled(onDone)

    // Even if the later flush requests finish first, onDone waits for earlier appClosing requests.
    for (const entry of laterRequests) {
      entry.cb(null)
    }
    sinon.assert.notCalled(onDone)

    for (let i = 0; i < earlierRequests.length - 1; i++) {
      earlierRequests[i].cb(null)
      sinon.assert.notCalled(onDone)
    }

    earlierRequests.at(-1).cb(null)
    sinon.assert.calledOnceWithExactly(onDone)
  })
})

describe('telemetry app-heartbeat', () => {
  const HEARTBEAT_INTERVAL = 60000
  let telemetry
  let pluginsByName
  let clock

  before(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
  })

  after(() => {
    clock.restore()
    traceAgent.close()
  })

  it('should send heartbeat in uniform intervals', (done) => {
    let beats = 0 // to keep track of the amount of times extendedHeartbeat is called
    const sendDataRequest = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        if (reqType === 'app-heartbeat') {
          beats++
        }
      },
    }
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataRequest,
    })
    pluginsByName = {}

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, { _pluginsByName: pluginsByName })
    clock.tick(HEARTBEAT_INTERVAL)
    assert.strictEqual(beats, 1)
    clock.tick(HEARTBEAT_INTERVAL)
    assert.strictEqual(beats, 2)
    done()
  })
})

describe('Telemetry profiler product', () => {
  let clock
  let requests
  let failNextRequest
  let holdNextRequest
  /** @type {Array<(error?: Error) => void>} */
  let heldCallbacks
  let telemetry

  beforeEach(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    requests = []
    failNextRequest = false
    holdNextRequest = false
    heldCallbacks = []
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': {
        sendData (config, application, host, reqType, payload, cb) {
          requests.push({ reqType, payload })
          if (holdNextRequest) {
            // Completes later, when the test calls the held callback.
            holdNextRequest = false
            heldCallbacks.push(error => cb?.(error, { reqType, payload }))
            return
          }
          const error = failNextRequest ? new Error('agent unavailable') : undefined
          failNextRequest = false
          cb?.(error, { reqType, payload })
        },
      },
    })
  })

  afterEach(() => {
    clock.restore()
  })

  /**
   * @param {string} profilingEnabled - DD_PROFILING_ENABLED
   * @param {boolean} [telemetryEnabled]
   */
  function start (profilingEnabled, telemetryEnabled = true) {
    const config = {
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: telemetryEnabled,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: DEFAULT_HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: { 'runtime-id': '1a2b3c' },
      },
      appsec: { DD_APPSEC_ENABLED: false, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: profilingEnabled },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }
    telemetry.start(config, { _pluginsByName: {} })
    return config
  }

  /**
   * @param {string} reqType
   */
  function sent (reqType) {
    return requests.filter(request => request.reqType === reqType).map(request => request.payload)
  }

  /**
   * @param {boolean} enabled
   */
  function productChange (enabled) {
    return { products: { profiler: { version: tracerVersion, enabled } } }
  }

  /** @type {Array<[string, boolean]>} */
  const appStartedCases = [['true', true], ['auto', false], ['false', false]]
  for (const [profilingEnabled, expected] of appStartedCases) {
    it(`reports DD_PROFILING_ENABLED=${profilingEnabled} as enabled: ${expected} in app-started`, () => {
      start(profilingEnabled)

      assert.strictEqual(sent('app-started')[0].products.profiler.enabled, expected)
    })
  }

  it('sends app-product-change when the profiler state changes after app-started', () => {
    start('auto')

    telemetry.updateProfilerEnabled(true)
    telemetry.updateProfilerEnabled(true)
    telemetry.updateProfilerEnabled(false)

    assert.deepStrictEqual(sent('app-product-change'), [productChange(true), productChange(false)])
  })

  it('does not send app-product-change for the state that app-started reported', () => {
    start('true')

    telemetry.updateProfilerEnabled(true)

    assert.deepStrictEqual(sent('app-product-change'), [])
  })

  it('reports a state received before app-started in app-started', () => {
    telemetry.updateProfilerEnabled(true)
    start('auto')

    assert.strictEqual(sent('app-started')[0].products.profiler.enabled, true)
    assert.deepStrictEqual(sent('app-product-change'), [])
  })

  it('reports the current profiler state in the extended heartbeat', () => {
    start('auto')
    telemetry.updateProfilerEnabled(true)

    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)

    assert.strictEqual(sent('app-extended-heartbeat')[0].products.profiler.enabled, true)
  })

  it('sends a profiler change in place of a pending retry of an outdated one', () => {
    start('auto')
    failNextRequest = true
    telemetry.updateProfilerEnabled(true)

    telemetry.updateProfilerEnabled(false)

    assert.deepStrictEqual(requests.at(-1), { reqType: 'app-product-change', payload: productChange(false) })
  })

  it('retries a profiler change that failed to send', () => {
    start('auto')
    failNextRequest = true
    telemetry.updateProfilerEnabled(true)

    clock.tick(DEFAULT_HEARTBEAT_INTERVAL)

    assert.deepStrictEqual(requests.at(-1), {
      reqType: 'message-batch',
      payload: [
        { request_type: 'app-heartbeat', payload: {} },
        { request_type: 'app-product-change', payload: productChange(true) },
      ],
    })
  })

  it('does not retry a profiler change that fails after a later one was sent', () => {
    start('auto')
    holdNextRequest = true
    telemetry.updateProfilerEnabled(true)
    telemetry.updateProfilerEnabled(false)

    heldCallbacks[0](new Error('agent unavailable'))
    clock.tick(DEFAULT_HEARTBEAT_INTERVAL)

    assert.deepStrictEqual(requests.at(-1), { reqType: 'app-heartbeat', payload: {} })
  })

  it('keeps a pending retry of another request when an outdated profiler change fails', () => {
    const config = start('auto')
    holdNextRequest = true
    telemetry.updateProfilerEnabled(true)
    telemetry.updateProfilerEnabled(false)
    const configuration = [{ name: 'DD_TRACE_SAMPLE_RATE', value: 0.5, origin: 'remote_config', seq_id: 1 }]
    // The first update only records the configuration; the second one sends it, and fails.
    telemetry.updateConfig(configuration, config)
    failNextRequest = true
    telemetry.updateConfig(configuration, config)

    heldCallbacks[0](new Error('agent unavailable'))
    clock.tick(DEFAULT_HEARTBEAT_INTERVAL)

    assert.deepStrictEqual(requests.at(-1), {
      reqType: 'message-batch',
      payload: [
        { request_type: 'app-heartbeat', payload: {} },
        { request_type: 'app-client-configuration-change', payload: { configuration } },
      ],
    })
  })

  it('still batches a pending retry of another request with a profiler change', () => {
    const config = start('auto')
    const configuration = [{ name: 'DD_TRACE_SAMPLE_RATE', value: 0.5, origin: 'remote_config', seq_id: 1 }]
    telemetry.updateConfig(configuration, config)
    failNextRequest = true
    telemetry.updateConfig(configuration, config)

    telemetry.updateProfilerEnabled(true)

    assert.deepStrictEqual(requests.at(-1), {
      reqType: 'message-batch',
      payload: [
        { request_type: 'app-product-change', payload: productChange(true) },
        { request_type: 'app-client-configuration-change', payload: { configuration } },
      ],
    })
  })

  it('does not send app-product-change when telemetry is disabled', () => {
    start('auto', false)

    telemetry.updateProfilerEnabled(true)

    assert.deepStrictEqual(requests, [])
  })
})

describe('Telemetry extended heartbeat', () => {
  const HEARTBEAT_INTERVAL = 43200000
  const pluginManager = { _pluginsByName: {} }
  let telemetry
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
  })

  afterEach(() => {
    clock.restore()
    traceAgent?.close()
  })

  it('should be sent every 24 hours', (done) => {
    let extendedHeartbeatRequest
    let beats = 0 // to keep track of the amount of times extendedHeartbeat is called
    const sendDataRequest = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        if (reqType === 'app-started') {
          cb()
          return
        }

        if (reqType === 'app-extended-heartbeat') {
          beats++
          extendedHeartbeatRequest = reqType
        }
      },

    }
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataRequest,
    })

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, pluginManager)
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.strictEqual(extendedHeartbeatRequest, 'app-extended-heartbeat')
    assert.strictEqual(beats, 1)
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.strictEqual(beats, 2)
    done()
  })

  it('be sent with up-to-date configuration values', (done) => {
    let configuration

    const sendDataRequest = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        if (reqType === 'app-extended-heartbeat') {
          configuration = payload.configuration
        }
      },
    }

    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataRequest,
    })

    const config = {
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }

    telemetry.start(config, pluginManager)

    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, [])

    const changes = [
      { name: 'test', value: true, origin: 'code', seq_id: 0 },
    ]
    telemetry.updateConfig(changes, config)
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, changes)

    const change = { name: 'test', value: false, origin: 'code', seq_id: 1 }
    const updatedChanges = [change]
    telemetry.updateConfig(updatedChanges, config)
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, updatedChanges)

    const changeNeedingNameRemapping = [
      { name: 'sampleRate', value: 0, origin: 'code', seq_id: 2 },
    ]
    /** @type {{ name: string, value: unknown, origin: string, seq_id: number }[]} */
    const expectedConfigList = [
      ...changeNeedingNameRemapping,
    ]
    telemetry.updateConfig(changeNeedingNameRemapping, config)
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, expectedConfigList)

    const samplingRule = [
      {
        name: 'sampler.rules',
        value: JSON.stringify([
          { service: '*', sampling_rate: 1 },
          {
            service: 'svc*',
            resource: '*abc',
            name: 'op-??',
            tags: { 'tag-a': 'ta-v*', 'tag-b': 'tb-v?', 'tag-c': 'tc-v' },
            sample_rate: 0.5,
          },
        ]),
        origin: 'code',
        seq_id: 3,
      },
    ]
    /** @type {{ name: string, value: unknown, origin: string, seq_id: number }[]} */
    const expectedConfigListWithSamplingRules = samplingRule
    telemetry.updateConfig(samplingRule, config)
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, expectedConfigListWithSamplingRules)

    /** @type {{ name: string, value: unknown, origin: string, seq_id: number }[]} */
    const chainedChanges = [
      { name: 'test', value: true, origin: 'env', seq_id: 4 },
      { name: 'test', value: false, origin: 'remote_config', seq_id: 5 },
    ]
    const samplingRule2 = [
      { name: 'test', value: true, origin: 'env', seq_id: 4 },
      { name: 'test', value: false, origin: 'remote_config', seq_id: 5 },
    ]

    telemetry.updateConfig(samplingRule2, config)
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, chainedChanges)

    done()
  })

  it('should serialize URL, object, and function config values for extended heartbeat', (done) => {
    let configuration

    const sendDataRequest = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        if (reqType === 'app-extended-heartbeat') {
          configuration = payload.configuration
        }
      },
    }

    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataRequest,
    })

    const config = {
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }

    telemetry.start(config, pluginManager)

    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, [])

    const objectValue = {
      foo: 'bar',
      nested: { answer: 42 },
    }

    const changes = [
      { name: 'url', value: 'http://example.test:4318/v1/traces', origin: 'code', seq_id: 0 },
      { name: 'payload', value: JSON.stringify(objectValue), origin: 'code', seq_id: 1 },
      { name: 'callback', value: 'telemetryCallback', origin: 'code', seq_id: 2 },
    ]

    telemetry.updateConfig(changes, config)

    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.deepStrictEqual(configuration, changes)

    done()
  })
})

// deleted this test for now since the global interval is now used for app-extended heartbeat
// which is not supposed to be configurable
// TODO: Ask Bryan why being able to change the interval is important after he is back from parental leave
describe('Telemetry retry', () => {
  let telemetry
  let capturedRequestType
  let capturedPayload
  let count = 0
  let pluginsByName
  let clock
  const HEARTBEAT_INTERVAL = 60000

  beforeEach(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    pluginsByName = {
      foo2: { _enabled: true },
      bar2: { _enabled: false },
    }
  })

  afterEach(() => {
    clock.restore()
  })

  it('should retry data on next app change', () => {
    const sendDataError = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        capturedRequestType = reqType
        capturedPayload = payload

        if (count < 2) {
          count += 1
          return
        }
        // Simulate an HTTP error by calling the callback with an error
        cb(new Error('HTTP request error'), {
          payload,
          reqType: 'app-integrations-change',
        })
      },

    }
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataError,
    })

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, {
      _pluginsByName: pluginsByName,
    })

    pluginsByName.boo3 = { _enabled: true }
    telemetry.updateIntegrations()
    assert.strictEqual(capturedRequestType, 'app-integrations-change')
    assert.deepStrictEqual(capturedPayload, {
      integrations: [{
        name: 'boo3',
        enabled: true,
        auto_enabled: true,
        process_tags: processTags.tagsObject,
      }],
    })

    pluginsByName.boo5 = { _enabled: true }
    telemetry.updateIntegrations()
    assert.strictEqual(capturedRequestType, 'message-batch')
    assert.deepStrictEqual(capturedPayload, [{
      request_type: 'app-integrations-change',
      payload: {
        integrations: [{
          name: 'boo5',
          enabled: true,
          auto_enabled: true,
          process_tags: processTags.tagsObject,
        }],
      },

    }, {
      request_type: 'app-integrations-change',
      payload: {
        integrations: [{
          name: 'boo3',
          enabled: true,
          auto_enabled: true,
          process_tags: processTags.tagsObject,
        }],
      },

    }]
    )
  })

  it('should retry data on next heartbeat', () => {
    const sendDataError = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        // skipping startup command
        if (reqType === 'app-started') {
          cb()
          return
        }
        // skipping startup command
        if (reqType === 'message-batch') {
          capturedRequestType = reqType
          capturedPayload = payload
          cb()
          return
        }
        // Simulate an HTTP error by calling the callback with an error
        cb(new Error('HTTP request error'), {
          payload,
          reqType,
        })
      },

    }
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataError,
    })

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, {
      _pluginsByName: pluginsByName,
    })
    // jump to next heartbeat request
    clock.tick(HEARTBEAT_INTERVAL)
    assert.strictEqual(capturedRequestType, 'message-batch')
    assert.deepStrictEqual(capturedPayload, [{
      request_type: 'app-heartbeat',
      payload: {},
    }, {
      request_type: 'app-integrations-change',
      payload: {
        integrations: [{
          name: 'foo2',
          enabled: true,
          auto_enabled: true,
          process_tags: processTags.tagsObject,
        },
        {
          name: 'bar2',
          enabled: false,
          auto_enabled: true,
          process_tags: processTags.tagsObject,
        }],
      },

    }]
    )
  })

  it('should send regular request after completed batch request ', () => {
    const sendDataError = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        capturedRequestType = reqType
        capturedPayload = payload

        // skipping startup command
        if (reqType === 'app-started' || reqType === 'message-batch') {
          cb()
          return
        }

        // Simulate an HTTP error by calling the callback with an error
        cb(new Error('HTTP request error'), {
          payload,
          reqType: 'app-integrations-change',
        })
      },

    }
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataError,
    })

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, {
      _pluginsByName: pluginsByName,
    })
    pluginsByName.foo1 = { _enabled: true }
    telemetry.updateIntegrations() // This sends an batch message and succeeds

    pluginsByName.zoo1 = { _enabled: true }
    telemetry.updateIntegrations()
    assert.strictEqual(capturedRequestType, 'app-integrations-change')

    assert.deepStrictEqual(capturedPayload, {
      integrations: [{
        name: 'zoo1',
        enabled: true,
        auto_enabled: true,
        process_tags: processTags.tagsObject,
      }],
    })
  })

  it('should updated batch request after previous fail', () => {
    const sendDataError = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        capturedRequestType = reqType
        capturedPayload = payload

        // skipping startup command
        if (reqType === 'app-started') {
          cb()
          return
        }

        // Simulate an HTTP error by calling the callback with an error
        cb(new Error('HTTP request error'), {
          payload,
          reqType,
        })
      },

    }
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataError,
    })

    // Start function sends 2 messages app-started & app-integrations-change
    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, {
      _pluginsByName: pluginsByName,
    })

    pluginsByName.foo1 = { _enabled: true }
    telemetry.updateIntegrations() // This sends an batch message and fails

    pluginsByName.zoo1 = { _enabled: true }
    telemetry.updateIntegrations()

    assert.strictEqual(capturedRequestType, 'message-batch')
    assert.deepStrictEqual(capturedPayload, [{
      request_type: 'app-integrations-change',
      payload: {
        integrations: [{
          name: 'zoo1',
          enabled: true,
          auto_enabled: true,
          process_tags: processTags.tagsObject,
        }],
      },

    }, {
      request_type: 'app-integrations-change',
      payload: {
        integrations: [{
          name: 'foo1',
          enabled: true,
          auto_enabled: true,
          process_tags: processTags.tagsObject,
        }],
      },

    }]
    )
  })

  it('should set extended heartbeat payload', async () => {
    let extendedHeartbeatRequest
    let extendedHeartbeatPayload
    const sendDataError = {
      sendData: (config, application, host, reqType, payload, cb = () => {}) => {
        // skipping startup command
        if (reqType === 'app-started') {
          cb()
          return
        }

        if (reqType === 'app-extended-heartbeat') {
          extendedHeartbeatRequest = reqType
          extendedHeartbeatPayload = payload
          return
        }

        // Simulate an HTTP error by calling the callback with an error
        cb(new Error('HTTP request error'), {
          payload,
          reqType,
        })
      },

    }
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': sendDataError,
    })

    // Start function sends 2 messages app-started & app-integrations-change
    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: {
          'runtime-id': '1a2b3c',
        },
      },
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    },
    {
      _pluginsByName: pluginsByName,
    })
    pluginsByName.foo1 = { _enabled: true }
    telemetry.updateIntegrations() // This sends an batch message and fails
    // Skip forward a day
    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
    assert.strictEqual(extendedHeartbeatRequest, 'app-extended-heartbeat')
    assertObjectContains(extendedHeartbeatPayload, {
      integrations: [{
        integrations: [
          {
            name: 'foo2',
            enabled: true,
            auto_enabled: true,
            process_tags: processTags.tagsObject,
          },
          {
            name: 'bar2',
            enabled: false,
            auto_enabled: true,
            process_tags: processTags.tagsObject,
          },
        ],
      }],
    })
  })
})

describe('Telemetry dependency metadata', () => {
  const HEARTBEAT_INTERVAL = 60000
  // A private channel keeps the dependencies instance shared with other suites out of these tests.
  const moduleLoadStartChannel = dc.channel('test:telemetry:dependency-metadata:moduleLoadStart')
  const basepathWithoutNodeModules = process.cwd().replace(/node_modules/g, 'nop')
  const registered = { type: 'reachability', value: '{"id":"GHSA-35jh-r3h4-6jhm","reached":[]}' }
  const reached = {
    type: 'reachability',
    value: '{"id":"GHSA-35jh-r3h4-6jhm","reached":[{"path":"app.js","symbol":"render","line":3}]}',
  }
  let telemetry
  let dependencies
  let requirePackageJson
  let requests
  let failRequests
  let clock

  function nextImmediate () {
    return new Promise(resolve => setImmediate(resolve))
  }

  function loadModule (request) {
    const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
    moduleLoadStartChannel.publish({ request, filename })
  }

  beforeEach(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    requests = []
    failRequests = false
    const sendDataStub = {
      sendData (config, application, host, reqType, payload, cb = () => {}) {
        requests.push({ reqType, payload })
        if (failRequests) {
          cb(new Error('HTTP request error'), { payload, reqType })
        } else {
          cb()
        }
      },
    }
    requirePackageJson = sinon.stub().throws(new Error('no package.json'))
    dependencies = proxyquire('../../src/telemetry/dependencies', {
      'dc-polyfill': { channel: () => moduleLoadStartChannel },
      './send-data': sendDataStub,
      '../require-package-json': requirePackageJson,
    })
    telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './dependencies': dependencies,
      './send-data': sendDataStub,
    })

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_DEPENDENCY_COLLECTION_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      hostname: 'localhost',
      port: 0,
      resource: { DD_SERVICE: 'test service' },
      version: '1.2.3-beta4',
      appsec: { DD_APPSEC_ENABLED: true, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: true },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
      env: 'preprod',
      tags: {
        'runtime-id': '1a2b3c',
      },
    }, {
      _pluginsByName: {},
    })

    // force first publish to load cached requires
    moduleLoadStartChannel.publish({})
    requirePackageJson.returns({ version: '1.0.0' })
    dependencies.enableMetadata()
  })

  afterEach(() => {
    dependencies.stop()
    clock.restore()
  })

  it('should retry a failed dependency payload with the current metadata', async () => {
    failRequests = true
    dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
    await nextImmediate()

    failRequests = false
    dependencies.setDependencyMetadata('custom-module', '1.0.0', [reached])
    await nextImmediate()

    const current = { dependencies: [{ name: 'custom-module', version: '1.0.0', metadata: [reached] }] }
    assert.deepStrictEqual(requests.at(-1), {
      reqType: 'message-batch',
      payload: [
        { request_type: 'app-dependencies-loaded', payload: current },
        { request_type: 'app-dependencies-loaded', payload: current },
      ],
    })
  })

  it('should retry a failed dependency payload with the current metadata on the next heartbeat', async () => {
    failRequests = true
    dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
    await nextImmediate()

    failRequests = false
    dependencies.setDependencyMetadata('custom-module', '1.0.0', [reached])
    clock.tick(HEARTBEAT_INTERVAL)

    assert.deepStrictEqual(requests.at(-1), {
      reqType: 'message-batch',
      payload: [
        { request_type: 'app-heartbeat', payload: {} },
        {
          request_type: 'app-dependencies-loaded',
          payload: { dependencies: [{ name: 'custom-module', version: '1.0.0', metadata: [reached] }] },
        },
      ],
    })
  })

  it('should send failed dependencies and every dependency with metadata in the extended heartbeat', async () => {
    failRequests = true
    loadModule('plain-module')
    await nextImmediate()
    // Moves the failed retry of plain-module to the extended heartbeat.
    dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
    await nextImmediate()
    // Moves the failed retry of custom-module, with its metadata at that time, to the extended heartbeat.
    loadModule('another-module')
    await nextImmediate()

    failRequests = false
    dependencies.setDependencyMetadata('custom-module', '1.0.0', [reached])
    await nextImmediate()
    dependencies.setDependencyMetadata('other-module', '2.0.0', [registered])
    await nextImmediate()

    clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)

    const extendedHeartbeat = requests.find(({ reqType }) => reqType === 'app-extended-heartbeat')
    assert.deepStrictEqual(extendedHeartbeat.payload.dependencies, [
      { name: 'plain-module', version: '1.0.0', metadata: [] },
      { name: 'custom-module', version: '1.0.0', metadata: [reached] },
      { name: 'other-module', version: '2.0.0', metadata: [registered] },
    ])
  })

  it('should send pending dependencies before app-closing', async () => {
    dependencies.setDependencyMetadata('custom-module', '1.0.0', [reached])
    telemetry.appClosing()
    await nextImmediate()

    assert.deepStrictEqual(requests.slice(1), [
      {
        reqType: 'app-dependencies-loaded',
        payload: { dependencies: [{ name: 'custom-module', version: '1.0.0', metadata: [reached] }] },
      },
      { reqType: 'app-closing', payload: {} },
    ])
  })
})

describe('AVM OSS', () => {
  describe('SCA configuration in telemetry messages', () => {
    let telemetry
    let telemetryConfig
    let clock

    const HEARTBEAT_INTERVAL = 86410000

    const suite = [
      {
        scaValue: true,
        scaValueOrigin: 'env_var',
        testDescription: 'should send when env var is true',
      },
      {
        scaValue: false,
        scaValueOrigin: 'env_var',
        testDescription: 'should send when env var is false',
      },
      {
        scaValue: null,
        scaValueOrigin: 'default',
        testDescription: 'should send null (default) when no env var is set',
      },
    ]

    suite.forEach(({ scaValue, scaValueOrigin, testDescription }) => {
      describe(testDescription, () => {
        before((done) => {
          clock = sinon.useFakeTimers({
            toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
          })

          storage('legacy').run({ noop: true }, () => {
            traceAgent = http.createServer(async (req, res) => {
              const chunks = []
              for await (const chunk of req) {
                chunks.push(chunk)
              }
              req.body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              traceAgent.reqs.push(req)
              traceAgent.emit('handled-req')
              res.end()
            }).listen(0, done)
          })

          traceAgent.reqs = []
          traceAgentSeqBase = undefined

          delete require.cache[require.resolve('../../src/telemetry/send-data')]
          delete require.cache[require.resolve('../../src/telemetry/telemetry')]
          telemetry = require('../../src/telemetry/telemetry')

          telemetryConfig = {
            telemetry: {
              DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
              DD_TELEMETRY_HEARTBEAT_INTERVAL: HEARTBEAT_INTERVAL,
              DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
            },
            tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: '' },
            agent: {
              DD_AGENT_HOST: 'localhost',
              DD_TRACE_AGENT_PORT: traceAgent.address().port,
            },
            resource: {
              DD_SERVICE: 'test service',
              DD_VERSION: '1.2.3-beta4',
              DD_ENV: 'preprod',
              DD_TAGS: { 'runtime-id': '1a2b3c' },
            },
            appsec: { DD_APPSEC_ENABLED: false, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
            profiling: { DD_PROFILING_ENABLED: false },
            dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
          }
        })

        before(() => {
          telemetry.updateConfig(
            [{ name: 'appsec.sca.enabled', value: scaValue, origin: scaValueOrigin }],
            telemetryConfig
          )
          telemetry.start(telemetryConfig, { _pluginsByName: {} })
        })

        after((done) => {
          clock.restore()
          traceAgent.close(done)
        })

        it('in app-started message', () => {
          return testSeq(1, 'app-started', payload => {
            assert.deepStrictEqual(payload.configuration, [
              { name: 'appsec.sca.enabled', value: scaValue, origin: scaValueOrigin },
            ])
          })
        })

        it('in app-extended-heartbeat message', () => {
          // Skip a full day
          clock.tick(DEFAULT_EXTENDED_HEARTBEAT_INTERVAL)
          return testSeq(2, 'app-extended-heartbeat', payload => {
            assert.deepStrictEqual(payload.configuration, [
              { name: 'appsec.sca.enabled', value: scaValue, origin: scaValueOrigin },
            ])
          })
        })
      })
    })
  })

  describe('Telemetry and SCA misconfiguration', () => {
    let telemetry

    const logSpy = {
      warn: sinon.spy(),
    }

    before(() => {
      telemetry = proxyquire('../../src/telemetry/telemetry', {
        '../log': logSpy,
      })
    })

    after(() => {
      sinon.restore()
    })

    it('should log a warning when sca is enabled and telemetry no', () => {
      telemetry.start(
        {
          telemetry: { DD_INSTRUMENTATION_TELEMETRY_ENABLED: false },
          appsec: { DD_APPSEC_SCA_ENABLED: true },
        }
      )

      sinon.assert.calledOnceWithExactly(logSpy.warn, 'DD_APPSEC_SCA_ENABLED requires enabling telemetry to work.')
    })
  })
})

describe('Telemetry runtime detection', () => {
  let clock
  let versionsStub

  beforeEach(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
  })

  afterEach(() => {
    versionsStub?.restore()
    versionsStub = undefined
    clock.restore()
  })

  function captureApplication () {
    let capturedApplication
    const telemetry = proxyquire('../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './send-data': {
        sendData (config, application, host, reqType) {
          if (reqType === 'app-started') {
            capturedApplication = application
          }
        },
      },
    })

    telemetry.start({
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: DEFAULT_HEARTBEAT_INTERVAL,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: DEFAULT_EXTENDED_HEARTBEAT_INTERVAL,
      },
      agent: {
        DD_AGENT_HOST: 'localhost',
        DD_TRACE_AGENT_PORT: 0,
      },
      resource: {
        DD_SERVICE: 'test service',
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: { 'runtime-id': '1a2b3c' },
      },
      appsec: { DD_APPSEC_ENABLED: false, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: 'false' },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, { _pluginsByName: {} })

    return capturedApplication
  }

  it('reports nodejs runtime by default', () => {
    const application = captureApplication()

    assert.strictEqual(application.language_name, 'nodejs')
    assert.strictEqual(application.language_version, process.versions.node)
    assert.strictEqual(application.runtime_name, 'nodejs')
    assert.strictEqual(application.runtime_version, process.versions.node)
  })

  it('reports bun runtime when process.versions.bun is set', () => {
    versionsStub = sinon.stub(process, 'versions').value({ ...process.versions, bun: '1.4.4' })

    const application = captureApplication()

    assert.strictEqual(application.language_name, 'nodejs')
    assert.strictEqual(application.language_version, process.versions.node)
    assert.strictEqual(application.runtime_name, 'bun')
    assert.strictEqual(application.runtime_version, '1.4.4')
  })
})

async function testSeq (seqId, reqType, validatePayload) {
  while (traceAgent.reqs.length < seqId) {
    await once(traceAgent, 'handled-req')
  }
  const req = traceAgent.reqs[seqId - 1]
  traceAgentSeqBase ??= req.body.seq_id - (seqId - 1)

  assert.strictEqual(req.method, 'POST')
  assert.strictEqual(req.url, '/telemetry/proxy/api/v2/apmtelemetry')
  assertObjectContains(req.headers, {
    'content-type': 'application/json',
    'dd-telemetry-api-version': 'v2',
    'dd-telemetry-request-type': reqType,
  })
  const osName = os.type()
  let host = {
    hostname: os.hostname(),
    os: osName,
  }
  if (osName === 'Linux' || osName === 'Darwin') {
    host = {
      hostname: os.hostname(),
      os: osName,
      architecture: os.arch(),
      kernel_version: os.version(),
      kernel_release: os.release(),
      kernel_name: osName,
    }
  } else if (osName === 'Windows_NT') {
    host = {
      hostname: os.hostname(),
      os: osName,
      os_version: os.version(),
      architecture: os.arch(),
    }
  }
  assertObjectContains(req.body, {
    api_version: 'v2',
    naming_schema_version: '',
    request_type: reqType,
    runtime_id: '1a2b3c',
    seq_id: traceAgentSeqBase + seqId - 1,
    application: {
      service_name: 'test service',
      env: 'preprod',
      service_version: '1.2.3-beta4',
      tracer_version: tracerVersion,
      language_name: 'nodejs',
      language_version: process.versions.node,
      runtime_name: 'nodejs',
      runtime_version: process.versions.node,
    },
    host,
  })
  assertObjectContains([1, 0, -1], [Math.floor(Date.now() / 1000) - req.body.tracer_time])

  validatePayload(req.body.payload)
}
