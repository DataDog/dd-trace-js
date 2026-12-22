'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const { describe, it, before, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')
const { channel } = require('dc-polyfill')

require('../../setup/core')

const { OtlpStatsExporter } = require('../../../src/opentelemetry/metrics/otlp_span_stats_exporter')
const { buildResourceAttributes, createOtlpSpanStatsExporter } = require('../../../src/opentelemetry/metrics')
const { SpanBuckets } = require('../../../src/span_stats')
const { HTTP_STATUS_CODE } = require('../../../../../ext/tags')
const processTags = require('../../../src/process-tags')

const identityRefreshChannel = channel('datadog:identity:refresh')

const RESOURCE_ATTRS = { 'service.name': 'svc' }
const BUCKET_SIZE_NS = 10 * 1e9

function getVercelOtlpStatsExporter () {
  process.env.VERCEL = '1'
  const loadServerless = proxyquire.noPreserveCache()
  const serverless = loadServerless('../../../src/serverless', {})
  const loadOtlpHttpExporterBase = proxyquire.noPreserveCache()
  const OtlpHttpExporterBase = loadOtlpHttpExporterBase(
    '../../../src/opentelemetry/otlp/otlp_http_exporter_base',
    { '../../serverless': serverless }
  )
  const loadOtlpStatsExporter = proxyquire.noPreserveCache()
  return loadOtlpStatsExporter('../../../src/opentelemetry/metrics/otlp_span_stats_exporter', {
    '../otlp/otlp_http_exporter_base': OtlpHttpExporterBase,
  }).OtlpStatsExporter
}

function getMicroVmOtlpStatsExporter () {
  const loadBase = proxyquire.noPreserveCache()
  const serverless = { ...require('../../../src/serverless'), IS_AWS_LAMBDA_MICROVM: true }
  const OtlpHttpExporterBase = loadBase('../../../src/opentelemetry/otlp/otlp_http_exporter_base', {
    '../../serverless': serverless,
  })
  const loadExporter = proxyquire.noPreserveCache()
  return loadExporter('../../../src/opentelemetry/metrics/otlp_span_stats_exporter', {
    '../otlp/otlp_http_exporter_base': OtlpHttpExporterBase,
  }).OtlpStatsExporter
}

before(() => processTags.initialize())

function makeSpan (overrides = {}) {
  return {
    startTime: 12345 * 1e9,
    duration: 1000,
    error: 0,
    name: 'op',
    service: 'svc',
    resource: 'res',
    type: 'web',
    meta: { [HTTP_STATUS_CODE]: 200 },
    metrics: {},
    ...overrides,
  }
}

function makeDrained (spans) {
  const bucket = new SpanBuckets()
  for (const span of spans) {
    bucket.forSpan(span).record(span, false)
  }
  return [{ timeNs: 12340000000000, bucket }]
}

describe('buildResourceAttributes', () => {
  it('includes sdk identity and maps service/env/version to OTel attributes', () => {
    const attrs = buildResourceAttributes({}, { service: 'my-svc', env: 'prod', serviceVersion: '1.0.0' })

    assert.strictEqual(attrs['telemetry.sdk.name'], 'datadog')
    assert.strictEqual(attrs['telemetry.sdk.language'], 'nodejs')
    assert.strictEqual(typeof attrs['telemetry.sdk.version'], 'string')
    assert.strictEqual(attrs['service.name'], 'my-svc')
    assert.strictEqual(attrs['deployment.environment.name'], 'prod')
    assert.strictEqual(attrs['service.version'], '1.0.0')
  })

  it('includes datadog.runtime_id from tags', () => {
    const attrs = buildResourceAttributes({ 'runtime-id': 'abc-123' })
    assert.strictEqual(attrs['datadog.runtime_id'], 'abc-123')
  })

  it('includes supported non-reserved tracer tags as a single array attribute', () => {
    const attrs = buildResourceAttributes({
      team: 'apm',
      region: 'us-east-1',
      retries: 3,
      enabled: false,
      service: 'ignored',
      env: 'ignored',
      version: 'ignored',
      runtime_id: 'ignored',
      'runtime-id': 'abc-123',
    })

    assert.deepStrictEqual(attrs['datadog.tracer_tags'], [
      'team:apm',
      'region:us-east-1',
      'retries:3',
      'enabled:false',
    ])
  })

  it('omits nullish, non-finite, and non-scalar tracer tags', () => {
    const attrs = buildResourceAttributes({
      missing: undefined,
      nullable: null,
      infinite: Infinity,
      notANumber: NaN,
      nested: { team: 'apm' },
      list: ['apm'],
    })

    assert.ok(!('datadog.tracer_tags' in attrs))
  })

  it('includes datadog.process_tags as a single array attribute', () => {
    const attrs = buildResourceAttributes({})
    assert.ok(Array.isArray(attrs['datadog.process_tags']))
    assert.ok(!('datadog.entrypoint.type' in attrs))
  })
})

describe('createOtlpSpanStatsExporter', () => {
  let httpStub

  beforeEach(() => {
    httpStub = sinon.stub(http, 'request').returns({
      write: sinon.stub(), end: sinon.stub(), on: sinon.stub(), once: sinon.stub(),
    })
  })

  afterEach(() => httpStub.restore())

  it('returns an OtlpStatsExporter configured from config', () => {
    const exporter = createOtlpSpanStatsExporter({
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost:4318/v1/metrics',
      resource: {
        DD_SERVICE: 'svc',
        DD_TAGS: {},
      },
      tracing: {},
    })
    assert.ok(exporter instanceof OtlpStatsExporter)
  })

  it('exports resource attributes rebuilt after identity refresh', () => {
    const config = {
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost:4318/v1/metrics',
      resource: {
        DD_SERVICE: 'svc',
        DD_VERSION: '1.0.0',
        DD_ENV: 'prod',
        DD_TAGS: { 'runtime-id': 'initial-id' },
      },
      tracing: {},
    }
    const exporter = createOtlpSpanStatsExporter(config)

    config.resource.DD_TAGS['runtime-id'] = 'refreshed-id'
    identityRefreshChannel.publish(config)
    exporter.export(makeDrained([makeSpan()]), BUCKET_SIZE_NS)

    const request = httpStub.firstCall.returnValue
    const payload = JSON.parse(request.write.firstCall.args[0].toString())
    const resourceAttributes = Object.fromEntries(
      payload.resourceMetrics[0].resource.attributes.map(attribute => [attribute.key, attribute.value.stringValue])
    )
    assert.strictEqual(resourceAttributes['telemetry.sdk.name'], 'datadog')
    assert.strictEqual(resourceAttributes['telemetry.sdk.language'], 'nodejs')
    assert.strictEqual(typeof resourceAttributes['telemetry.sdk.version'], 'string')
    assert.strictEqual(resourceAttributes['service.name'], 'svc')
    assert.strictEqual(resourceAttributes['service.version'], '1.0.0')
    assert.strictEqual(resourceAttributes['deployment.environment.name'], 'prod')
    assert.strictEqual(resourceAttributes['datadog.runtime_id'], 'refreshed-id')
  })
})

describe('OtlpStatsExporter', () => {
  let exporter
  let httpStub
  let mockReq
  let originalVercel

  beforeEach(() => {
    originalVercel = process.env.VERCEL
    mockReq = {
      write: sinon.stub(),
      end: sinon.stub(),
      on: sinon.stub(),
      once: sinon.stub(),
    }

    httpStub = sinon.stub(http, 'request').callsFake((options, callback) => {
      const mockRes = {
        statusCode: 200,
        on: sinon.stub(),
        once: (event, handler) => {
          if (event === 'end') handler()
          return mockRes
        },
      }
      if (callback) callback(mockRes)
      return mockReq
    })

    exporter = new OtlpStatsExporter('http://localhost:4318/v1/metrics', 'http/json', RESOURCE_ATTRS)
  })

  afterEach(() => {
    httpStub.restore()
    if (originalVercel === undefined) delete process.env.VERCEL
    else process.env.VERCEL = originalVercel
  })

  it('cancels an in-flight export on MicroVM identity refresh', () => {
    const MicroVmOtlpStatsExporter = getMicroVmOtlpStatsExporter()
    const request = {
      write: sinon.stub(),
      end: sinon.stub(),
      on: sinon.stub().returnsThis(),
      once: sinon.stub().returnsThis(),
      setTimeout: sinon.stub().returnsThis(),
      destroy: sinon.spy(),
    }
    httpStub.callsFake(() => request)

    const microVmExporter = new MicroVmOtlpStatsExporter(
      'http://localhost:4318/v1/metrics',
      'http/json',
      RESOURCE_ATTRS,
    )
    const done = sinon.spy()

    microVmExporter.export(makeDrained([makeSpan()]), BUCKET_SIZE_NS, done)
    microVmExporter.resetPendingState()

    sinon.assert.calledOnce(request.destroy)
    sinon.assert.calledOnce(done)
  })

  it('sends a POST to /v1/metrics', () => {
    const drained = makeDrained([makeSpan()])
    exporter.export(drained, BUCKET_SIZE_NS)

    assert.ok(httpStub.calledOnce)
    const options = httpStub.firstCall.args[0]
    assert.strictEqual(options.method, 'POST')
    assert.strictEqual(options.path, '/v1/metrics')
  })

  it('sends a JSON payload containing the single duration histogram metric', () => {
    const drained = makeDrained([makeSpan()])
    exporter.export(drained, BUCKET_SIZE_NS)

    const payload = JSON.parse(mockReq.write.firstCall.args[0].toString())
    const { metrics } = payload.resourceMetrics[0].scopeMetrics[0]
    assert.strictEqual(metrics.length, 1)
    assert.strictEqual(metrics[0].name, 'traces.span.sdk.metrics.duration')
  })

  it('returns early when drained is empty', () => {
    exporter.export([], BUCKET_SIZE_NS)
    assert.ok(httpStub.notCalled)
  })

  it('uses http/json Content-Type', () => {
    const drained = makeDrained([makeSpan()])
    exporter.export(drained, BUCKET_SIZE_NS)

    const options = httpStub.firstCall.args[0]
    assert.strictEqual(options.headers['Content-Type'], 'application/json')
  })

  it('uses http/protobuf Content-Type when protocol is http/protobuf', () => {
    const protoExporter = new OtlpStatsExporter('http://localhost:4318/v1/metrics', 'http/protobuf', RESOURCE_ATTRS)
    const drained = makeDrained([makeSpan()])
    protoExporter.export(drained, BUCKET_SIZE_NS)

    const options = httpStub.firstCall.args[0]
    assert.strictEqual(options.headers['Content-Type'], 'application/x-protobuf')
  })

  it('logs an error on non-2xx HTTP response', () => {
    httpStub.callsFake((options, callback) => {
      const mockRes = {
        statusCode: 500,
        on: (event, handler) => { if (event === 'data') handler('err body') },
        once: (event, handler) => { if (event === 'end') handler() },
      }
      if (callback) callback(mockRes)
      return mockReq
    })

    const drained = makeDrained([makeSpan()])
    exporter.export(drained, BUCKET_SIZE_NS)
    assert.ok(httpStub.calledOnce)
  })

  it('handles request error without throwing', () => {
    mockReq.on = (event, handler) => { if (event === 'error') handler(new Error('connection refused')) }

    const drained = makeDrained([makeSpan()])
    exporter.export(drained, BUCKET_SIZE_NS)
    assert.ok(httpStub.calledOnce)
  })

  it('flushes after an in-flight HTTP export completes', () => {
    let onEnd
    httpStub.callsFake((options, callback) => {
      const mockRes = {
        statusCode: 200,
        on: sinon.stub(),
        once: (event, handler) => {
          if (event === 'end') onEnd = handler
          return mockRes
        },
      }
      callback(mockRes)
      return mockReq
    })
    const VercelOtlpStatsExporter = getVercelOtlpStatsExporter()
    const serverlessExporter = new VercelOtlpStatsExporter(
      'http://localhost:4318/v1/metrics',
      'http/json',
      RESOURCE_ATTRS
    )
    const flushed = sinon.spy()

    serverlessExporter.export(makeDrained([makeSpan()]), BUCKET_SIZE_NS)
    serverlessExporter.flush(flushed)

    sinon.assert.notCalled(flushed)
    onEnd()
    sinon.assert.calledOnce(flushed)
  })

  it('does not wait for exports started after the flush boundary', () => {
    const onEnd = []
    httpStub.callsFake((options, callback) => {
      const mockRes = {
        statusCode: 200,
        on: sinon.stub(),
        once: (event, handler) => {
          if (event === 'end') onEnd.push(handler)
          return mockRes
        },
      }
      callback(mockRes)
      return mockReq
    })
    const VercelOtlpStatsExporter = getVercelOtlpStatsExporter()
    const serverlessExporter = new VercelOtlpStatsExporter(
      'http://localhost:4318/v1/metrics',
      'http/json',
      RESOURCE_ATTRS
    )
    const flushed = sinon.spy()

    serverlessExporter.export(makeDrained([makeSpan()]), BUCKET_SIZE_NS)
    serverlessExporter.flush(flushed)
    serverlessExporter.export(makeDrained([makeSpan()]), BUCKET_SIZE_NS)

    onEnd[0]()
    sinon.assert.calledOnce(flushed)
    onEnd[1]()
    sinon.assert.calledOnce(flushed)
  })
})
