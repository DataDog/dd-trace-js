'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const { format, inspect } = require('node:util')

const msgpack = require('@msgpack/msgpack')
const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const { channel } = require('dc-polyfill')

require('../setup/core')
const { assertObjectContains } = require('../../../../integration-tests/helpers')
const { HTTP_STATUS_CODE } = require('../../../../ext/tags')
const { getConfigFresh } = require('../helpers/config')
const { AgentEncoder } = require('../../src/encode/0.4')
const id = require('../../src/id')
const log = require('../../src/log')
const { MAX_SIZE, MsgpackChunk, OverflowError } = require('../../src/msgpack')
const { createOtlpSpanStatsExporter } = require('../../src/opentelemetry/metrics')
const { getProtobufTypes } = require('../../src/opentelemetry/otlp/protobuf_loader')
const OtlpHttpTraceExporter = require('../../src/opentelemetry/trace/otlp_http_trace_exporter')
const { createOtlpTraceExporter } = require('../../src/opentelemetry/trace')
const { HTTP_STATUS_ERROR, applyHttpOtelSemantics } = require('../../src/plugins/util/http-otel-semantics')
const processTags = require('../../src/process-tags')
const { SpanBuckets } = require('../../src/span_stats')

const identityRefreshChannel = channel('datadog:identity:refresh')
const { protoTraceService } = getProtobufTypes()

/**
 * Decodes an OTLP protobuf trace payload into a plain object. Longs become numbers so
 * nanosecond timestamps compare equal to the DD span numbers they were encoded from,
 * and bytes fields stay Buffers.
 *
 * @param {Buffer} payload - The protobuf-encoded ExportTraceServiceRequest
 * @returns {object} Decoded request
 */
function decodeProtobufPayload (payload) {
  return protoTraceService.toObject(protoTraceService.decode(payload), { longs: Number })
}

const OTEL_ENV_KEYS = [
  'OTEL_TRACES_EXPORTER',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  'OTEL_EXPORTER_OTLP_TIMEOUT',
  'OTEL_EXPORTER_OTLP_TRACES_TIMEOUT',
]

describe('OpenTelemetry Traces', () => {
  let originalEnv

  /**
   * Creates a mock DD-formatted span (as produced by span_format.js).
   *
   * @param {object} [overrides] - Optional field overrides
   * @returns {object} A mock DD-formatted span
   */
  function createMockSpan (overrides = {}) {
    return {
      trace_id: id('1234567890abcdef1234567890abcdef'),
      span_id: id('abcdef1234567890'),
      parent_id: id('1111111111111111'),
      name: 'test.operation',
      resource: '/api/test',
      service: 'test-service',
      type: 'web',
      error: 0,
      meta: {
        'span.kind': 'server',
        'http.method': 'GET',
        'http.url': 'http://localhost/api/test',
      },
      metrics: {
        'http.status_code': 200,
      },
      start: 1700000000000000000, // nanoseconds
      duration: 50000000, // 50ms in nanoseconds
      ...overrides,
    }
  }

  function createSpanStatsDrain () {
    const span = {
      startTime: 12345 * 1e9,
      duration: 1000,
      error: 0,
      name: 'op',
      service: 'svc',
      resource: 'res',
      type: 'web',
      meta: { [HTTP_STATUS_CODE]: 200 },
      metrics: {},
    }
    const bucket = new SpanBuckets()
    bucket.forSpan(span).record(span, false)
    return [{ timeNs: 12340000000000, bucket }]
  }

  function mockOtlpExport (validator) {
    let capturedPayload, capturedHeaders
    let validatorCalled = false

    sinon.stub(http, 'request').callsFake((options, onResponse) => {
      if (options.path && options.path.includes('/v1/traces')) {
        capturedHeaders = options.headers
        const mockReq = {
          write: (data) => { capturedPayload = data },
          end: () => {
            const decoded = capturedHeaders['Content-Type'] === 'application/x-protobuf'
              ? decodeProtobufPayload(capturedPayload)
              : JSON.parse(capturedPayload.toString())
            validator(decoded, capturedHeaders)
            validatorCalled = true
          },
          on: () => {},
          once: () => {},
          setTimeout: () => {},
        }
        onResponse({ statusCode: 200, on: () => {}, once: () => {}, setTimeout: () => {} })
        return mockReq
      }
      const mockReq = {
        write: () => {},
        end: () => {},
        on: () => {},
        once: () => {},
        setTimeout: () => {},
      }
      onResponse({ statusCode: 200, on: () => {}, once: () => {}, setTimeout: () => {} })
      return mockReq
    })

    return () => {
      if (!validatorCalled) {
        throw new Error('OTLP export validator was never called')
      }
    }
  }

  /**
   * Builds an OtlpHttpTraceExporter from a fresh config derived from the current
   * process.env. Does NOT initialize the full tracer — this avoids leaking
   * process-level listeners across tests.
   *
   * @param {object} [extraEnv] - Extra environment variables for this one build
   * @returns {OtlpHttpTraceExporter}
   */
  function buildExporter (extraEnv) {
    if (extraEnv) Object.assign(process.env, extraEnv)
    return createOtlpTraceExporter(getConfigFresh())
  }

  /**
   * Exports one span through an exporter built from `env` and returns the captured request.
   * Assertions run on the result rather than inside the request stub, where the exporter
   * would swallow their errors.
   *
   * @param {Record<string, string>} env - Extra environment variables
   */
  function exportAndCapture (env) {
    let request
    const verify = mockOtlpExport((decoded, headers) => { request = { decoded, headers } })
    const exporter = buildExporter({ OTEL_TRACES_EXPORTER: 'otlp', ...env })
    exporter.export([createMockSpan()])
    verify()
    return { exporter, ...request, otlpSpan: request.decoded.resourceSpans[0].scopeSpans[0].spans[0] }
  }

  beforeEach(() => {
    originalEnv = { ...process.env }
    // Clear OTEL env vars that may be set by the host environment to prevent test pollution.
    for (const key of OTEL_ENV_KEYS) delete process.env[key]
  })

  afterEach(() => {
    process.env = originalEnv
    sinon.restore()
  })

  describe('Transformer', () => {
    const OtlpTraceTransformer = require('../../src/opentelemetry/trace/otlp_transformer')
    const { protoSpanKind } = getProtobufTypes()
    const {
      SPAN_KIND_UNSPECIFIED,
      SPAN_KIND_INTERNAL,
      SPAN_KIND_SERVER,
      SPAN_KIND_CLIENT,
      SPAN_KIND_PRODUCER,
      SPAN_KIND_CONSUMER,
    } = protoSpanKind.values

    /**
     * Helper to decode the JSON payload from the transformer.
     *
     * @param {Buffer} payload - The JSON-encoded payload
     * @returns {object} Decoded JSON object
     */
    function decodePayload (payload) {
      return JSON.parse(payload.toString())
    }

    /**
     * Helper to extract attribute values from an OTLP attributes array.
     *
     * @param {object[]} attributes - Array of OTLP KeyValue objects
     * @returns {Record<string, string|number>} Flat key-value map
     */
    function extractAttrs (attributes) {
      const attrs = {}
      for (const attr of attributes) {
        if (attr.value.stringValue !== undefined) {
          attrs[attr.key] = attr.value.stringValue
        } else if (attr.value.intValue !== undefined) {
          attrs[attr.key] = attr.value.intValue
        } else if (attr.value.doubleValue !== undefined) {
          attrs[attr.key] = attr.value.doubleValue
        }
      }
      return attrs
    }

    it('transforms a basic span to OTLP JSON format', () => {
      const transformer = new OtlpTraceTransformer({ 'service.name': 'test-service' }, 'http/json')
      const span = createMockSpan()

      const decoded = decodePayload(transformer.transformSpans([span]))

      assert.strictEqual(decoded.resourceSpans.length, 1)

      const { resource, scopeSpans } = decoded.resourceSpans[0]

      const resourceAttrs = extractAttrs(resource.attributes)
      assert.strictEqual(resourceAttrs['service.name'], 'test-service')

      assert.strictEqual(scopeSpans.length, 1)
      assert.strictEqual(scopeSpans[0].scope.name, 'dd-trace-js')

      const otlpSpan = scopeSpans[0].spans[0]
      assert.deepStrictEqual({
        name: otlpSpan.name,
        kind: otlpSpan.kind,
        startTimeUnixNano: otlpSpan.startTimeUnixNano,
        endTimeUnixNano: otlpSpan.endTimeUnixNano,
      }, {
        name: '/api/test',
        kind: 2,
        startTimeUnixNano: 1700000000000000000,
        endTimeUnixNano: 1700000000050000000,
      })

      // trace-id and span-id must be hex-encoded strings per the OTLP http/json spec
      assert.strictEqual(typeof otlpSpan.traceId, 'string', 'traceId must be a string')
      assert.strictEqual(otlpSpan.traceId.length, 32, 'traceId must be 32 hex chars (16 bytes)')
      assert.match(otlpSpan.traceId, /^[0-9a-f]+$/, 'traceId must be lowercase hex')
      assert.strictEqual(typeof otlpSpan.spanId, 'string', 'spanId must be a string')
      assert.strictEqual(otlpSpan.spanId.length, 16, 'spanId must be 16 hex chars (8 bytes)')
      assert.match(otlpSpan.spanId, /^[0-9a-f]+$/, 'spanId must be lowercase hex')
      assert.strictEqual(typeof otlpSpan.parentSpanId, 'string', 'parentSpanId must be a string')
      assert.strictEqual(otlpSpan.parentSpanId.length, 16, 'parentSpanId must be 16 hex chars (8 bytes)')
    })

    it('exports W3C tracestate and the sampled flag as first-class OTLP fields', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const traceState = 'dd=s:1,ot=rv:ef284ace7a91e1;th:e6666666666668'
      const span = createMockSpan({
        trace_state: traceState,
        metrics: { _sampling_priority_v1: 1 },
      })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

      assert.strictEqual(otlpSpan.traceState, traceState)
      assert.strictEqual(otlpSpan.flags, 1)
    })

    for (const priority of [-1, 0, 1, 2, undefined]) {
      it(`exports the sampled flag for priority ${priority}`, () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json')
        const span = createMockSpan({ metrics: { _sampling_priority_v1: priority } })
        const decoded = decodePayload(transformer.transformSpans([span]))
        const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

        assert.strictEqual(otlpSpan.flags, priority === undefined ? undefined : Number(priority > 0))
        assert.strictEqual(otlpSpan.traceState, undefined)
      })
    }

    it('maps span kind correctly', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')

      const kinds = ['internal', 'server', 'client', 'producer', 'consumer']
      const expected = [SPAN_KIND_INTERNAL, SPAN_KIND_SERVER, SPAN_KIND_CLIENT, SPAN_KIND_PRODUCER, SPAN_KIND_CONSUMER]

      for (let i = 0; i < kinds.length; i++) {
        const span = createMockSpan({ meta: { 'span.kind': kinds[i] } })
        const decoded = decodePayload(transformer.transformSpans([span]))
        assert.strictEqual(decoded.resourceSpans[0].scopeSpans[0].spans[0].kind, expected[i])
      }
    })

    it('defaults to SPAN_KIND_UNSPECIFIED when no span.kind', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const span = createMockSpan({ meta: {} })

      const decoded = decodePayload(transformer.transformSpans([span]))
      assert.strictEqual(decoded.resourceSpans[0].scopeSpans[0].spans[0].kind, SPAN_KIND_UNSPECIFIED)
    })

    it('maps error status correctly', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')

      const okSpan = createMockSpan({ error: 0 })
      const okDecoded = decodePayload(transformer.transformSpans([okSpan]))
      assert.strictEqual(okDecoded.resourceSpans[0].scopeSpans[0].spans[0].status.code, 0)

      const errSpan = createMockSpan({ error: 1, meta: { 'error.message': 'something broke' } })
      const errDecoded = decodePayload(transformer.transformSpans([errSpan]))
      assert.deepStrictEqual(errDecoded.resourceSpans[0].scopeSpans[0].spans[0].status, {
        code: 2,
        message: 'something broke',
      })
    })

    it('combines error.type and error.message in status message', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')

      const span = createMockSpan({
        error: 1,
        meta: { 'error.type': 'TypeError', 'error.message': 'cannot read properties' },
      })
      const decoded = decodePayload(transformer.transformSpans([span]))
      assert.deepStrictEqual(decoded.resourceSpans[0].scopeSpans[0].spans[0].status, {
        code: 2,
        message: 'TypeError: cannot read properties',
      })
    })

    it('falls back to error.type when no error.message is present', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')

      const span = createMockSpan({ error: 1, meta: { 'error.type': 'TypeError' } })
      const decoded = decodePayload(transformer.transformSpans([span]))
      assert.deepStrictEqual(decoded.resourceSpans[0].scopeSpans[0].spans[0].status, {
        code: 2,
        message: 'TypeError',
      })
    })

    it('omits parentSpanId for root spans (zero parent ID)', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const span = createMockSpan({ parent_id: id('0') })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

      assert(!otlpSpan.parentSpanId, 'parentSpanId should not be set for root span')
    })

    it('includes meta and metrics as attributes', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const span = createMockSpan({
        meta: {
          'http.method': 'POST',
          'http.url': 'http://example.com',
        },
        metrics: {
          'http.status_code': 404,
        },
      })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const attrs = extractAttrs(decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes)

      assert.deepStrictEqual({
        'http.method': attrs['http.method'],
        'http.url': attrs['http.url'],
        'http.status_code': attrs['http.status_code'],
      }, {
        'http.method': 'POST',
        'http.url': 'http://example.com',
        'http.status_code': 404,
      })
    })

    it('encodes meta_struct entries as base64 MessagePack bytes', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const span = createMockSpan({
        meta_struct: {
          '_dd.stack': { nodejs: [{ id: 1, text: 'fn', file: 'a.js', line: 10 }] },
          'http.request.body': { key: 'value' },
        },
      })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const attrs = decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes

      for (const [key, expected] of Object.entries(span.meta_struct)) {
        const attr = attrs.find(a => a.key === key)
        assert.equal(typeof attr?.value.bytesValue, 'string', key)
        assert.deepStrictEqual(msgpack.decode(Buffer.from(attr.value.bytesValue, 'base64')), expected)
      }
    })

    it('matches the v0.4 agent encoder for meta_struct edge cases', () => {
      const metaStruct = {
        '_dd.stack': {
          exploit: [{
            id: 'stack-1',
            language: 'nodejs',
            frames: [{
              id: 0,
              file: 'app.js',
              line: 42,
              function: null,
              class_name: undefined,
              isNative: false,
            }],
          }],
        },
        'http.request.body': {
          maxInt64Plus: 2 ** 63,
          uint64Overflow: 2 ** 64,
          hugePositive: 1e20,
          minInt64Minus: -(2 ** 63) - 2048,
          hugeNegative: -1e20,
          notANumber: Number.NaN,
          items: [1, null, undefined, 'two', 1, 'two'],
        },
        droppedNull: null,
        droppedUndefined: undefined,
      }

      const span = createMockSpan({ meta_struct: metaStruct })

      const agentEncoder = new AgentEncoder({ flush: () => {} })
      agentEncoder.encode([span])
      const agentSpan = msgpack.decode(agentEncoder.makePayload())[0][0]

      const jsonTransformer = new OtlpTraceTransformer({}, 'http/json')
      const protoTransformer = new OtlpTraceTransformer({}, 'http/protobuf')
      const jsonAttrs = decodePayload(jsonTransformer.transformSpans([span]))
        .resourceSpans[0].scopeSpans[0].spans[0].attributes
      const protoAttrs = decodeProtobufPayload(protoTransformer.transformSpans([span]))
        .resourceSpans[0].scopeSpans[0].spans[0].attributes

      for (const attrs of [jsonAttrs, protoAttrs]) {
        assert.strictEqual(attrs.find(a => a.key === 'droppedNull'), undefined)
        assert.strictEqual(attrs.find(a => a.key === 'droppedUndefined'), undefined)
      }

      for (const key of ['_dd.stack', 'http.request.body']) {
        const expectedBytes = Buffer.from(agentSpan.meta_struct[key])
        const jsonBytes = Buffer.from(jsonAttrs.find(a => a.key === key).value.bytesValue, 'base64')
        const protoBytes = Buffer.from(protoAttrs.find(a => a.key === key).value.bytesValue)

        assert.deepStrictEqual(jsonBytes, expectedBytes, `http/json byte parity for ${key}`)
        assert.deepStrictEqual(protoBytes, expectedBytes, `http/protobuf byte parity for ${key}`)
      }

      const decodedBody = msgpack.decode(protoAttrs.find(a => a.key === 'http.request.body').value.bytesValue)
      assert.strictEqual(decodedBody.maxInt64Plus, 2 ** 63)
      assert.strictEqual(decodedBody.uint64Overflow, 2 ** 64)
      assert.strictEqual(decodedBody.hugePositive, 1e20)
      assert.strictEqual(decodedBody.minInt64Minus, -(2 ** 63) - 2048)
      assert.strictEqual(decodedBody.hugeNegative, -1e20)
      assert.ok(Number.isNaN(decodedBody.notANumber))
      assert.deepStrictEqual(decodedBody.items, [1, 'two', 1, 'two'])

      const decodedStack = msgpack.decode(protoAttrs.find(a => a.key === '_dd.stack').value.bytesValue)
      assert.deepStrictEqual(decodedStack.exploit[0].frames[0], {
        id: 0,
        file: 'app.js',
        line: 42,
        isNative: false,
      })
    })

    it('preserves shared non-cyclic object and array references in meta_struct', () => {
      const sharedTools = { fetch: 'fetch_url' }
      const sharedList = ['a', 'b']
      const mcpServers = structuredClone([
        { id: 'mcp_1', tools: sharedTools, tags: sharedList },
        { id: 'mcp_2', tools: sharedTools, tags: sharedList },
      ])
      const span = createMockSpan({
        meta_struct: {
          ai_guard: {
            mcp_servers: mcpServers,
            shared: { first: sharedTools, second: sharedTools },
            lists: [sharedList, sharedList],
          },
        },
      })

      const agentEncoder = new AgentEncoder({ flush: () => {} })
      agentEncoder.encode([span])
      const agentBytes = Buffer.from(msgpack.decode(agentEncoder.makePayload())[0][0].meta_struct.ai_guard)

      const jsonTransformer = new OtlpTraceTransformer({}, 'http/json')
      const protoTransformer = new OtlpTraceTransformer({}, 'http/protobuf')
      const jsonAttrs = decodePayload(jsonTransformer.transformSpans([span]))
        .resourceSpans[0].scopeSpans[0].spans[0].attributes
      const protoAttrs = decodeProtobufPayload(protoTransformer.transformSpans([span]))
        .resourceSpans[0].scopeSpans[0].spans[0].attributes

      const jsonBytes = Buffer.from(jsonAttrs.find(a => a.key === 'ai_guard').value.bytesValue, 'base64')
      const protoBytes = Buffer.from(protoAttrs.find(a => a.key === 'ai_guard').value.bytesValue)

      assert.deepStrictEqual(jsonBytes, agentBytes)
      assert.deepStrictEqual(protoBytes, agentBytes)
      assert.deepStrictEqual(msgpack.decode(protoBytes), {
        mcp_servers: [
          { id: 'mcp_1', tools: { fetch: 'fetch_url' }, tags: ['a', 'b'] },
          { id: 'mcp_2', tools: { fetch: 'fetch_url' }, tags: ['a', 'b'] },
        ],
        shared: { first: { fetch: 'fetch_url' }, second: { fetch: 'fetch_url' } },
        lists: [['a', 'b'], ['a', 'b']],
      })
    })

    it('ignores array meta_struct like the v0.4 agent encoder', () => {
      const span = createMockSpan({ meta_struct: ['ignored'] })
      const protoTransformer = new OtlpTraceTransformer({}, 'http/protobuf')
      const protoAttrs = decodeProtobufPayload(protoTransformer.transformSpans([span]))
        .resourceSpans[0].scopeSpans[0].spans[0].attributes

      assert.strictEqual(protoAttrs.find(a => a.key === '0'), undefined)
    })

    it('drops oversized meta_struct entries on ERR_MSGPACK_CHUNK_OVERFLOW and logs an error', () => {
      const logError = sinon.stub(log, 'error')
      const originalReserve = MsgpackChunk.prototype.reserve
      let triggered = false
      sinon.stub(MsgpackChunk.prototype, 'reserve').callsFake(function (size) {
        if (!triggered) {
          triggered = true
          throw new OverflowError(MAX_SIZE + 1)
        }
        return originalReserve.call(this, size)
      })

      const span = createMockSpan({
        meta_struct: {
          oversized: { data: 'too big' },
          '_dd.stack': { nodejs: [{ id: 1, file: 'a.js', line: 10 }] },
        },
      })

      const protoTransformer = new OtlpTraceTransformer({}, 'http/protobuf')
      const attrs = decodeProtobufPayload(protoTransformer.transformSpans([span]))
        .resourceSpans[0].scopeSpans[0].spans[0].attributes

      assert.strictEqual(attrs.find(a => a.key === 'oversized'), undefined)
      const stackAttr = attrs.find(a => a.key === '_dd.stack')
      assert.ok(stackAttr, 'remaining meta_struct entries should still be encoded')
      assert.deepStrictEqual(msgpack.decode(stackAttr.value.bytesValue), span.meta_struct['_dd.stack'])

      sinon.assert.calledOnce(logError)
      assert.match(logError.firstCall.args[0], /chunk cap/)
      assert.strictEqual(logError.firstCall.args[1], 'oversized')
      assert.strictEqual(logError.firstCall.args[2], MAX_SIZE)
    })

    it('rethrows non-overflow errors when encoding meta_struct', () => {
      sinon.stub(MsgpackChunk.prototype, 'reserve').throws(new Error('unexpected failure'))

      const span = createMockSpan({ meta_struct: { '_dd.stack': { nodejs: [] } } })
      const protoTransformer = new OtlpTraceTransformer({}, 'http/protobuf')

      assert.throws(() => protoTransformer.transformSpans([span]), { message: 'unexpected failure' })
    })

    it('excludes _dd.span_links and span.kind from attributes', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const span = createMockSpan({
        meta: {
          'span.kind': 'client',
          '_dd.span_links': '[]',
          'keep.this': 'value',
        },
      })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const keys = decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes.map(a => a.key)

      assert(!keys.includes('span.kind'), 'span.kind should be excluded from attributes')
      assert(!keys.includes('_dd.span_links'), '_dd.span_links should be excluded from attributes')
      assert(keys.includes('keep.this'), 'Other meta keys should be present')
    })

    it('includes resource, service, type, and operation name as attributes', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const span = createMockSpan()

      const decoded = decodePayload(transformer.transformSpans([span]))
      const attrs = extractAttrs(decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes)

      assert.deepStrictEqual(
        {
          'resource.name': attrs['resource.name'],
          'service.name': attrs['service.name'],
          'span.type': attrs['span.type'],
          'operation.name': attrs['operation.name'],
        },
        {
          'resource.name': '/api/test',
          'service.name': 'test-service',
          'span.type': 'web',
          'operation.name': 'test.operation',
        }
      )
    })

    it('transforms span events', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      // Raw events carry startTime; the transformer derives timeUnixNano = round(startTime * 1e6).
      const span = createMockSpan({
        span_events: [{
          name: 'exception',
          startTime: 1700000000010,
          attributes: {
            'exception.message': 'test error',
            'exception.type': 'Error',
          },
        }],
      })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

      assert.strictEqual(otlpSpan.events.length, 1)
      assert.strictEqual(otlpSpan.events[0].name, 'exception')
      assert.strictEqual(Number(otlpSpan.events[0].timeUnixNano), 1700000000010000000)

      const eventAttrs = extractAttrs(otlpSpan.events[0].attributes)
      assert.deepStrictEqual(
        { 'exception.message': eventAttrs['exception.message'], 'exception.type': eventAttrs['exception.type'] },
        { 'exception.message': 'test error', 'exception.type': 'Error' }
      )
    })

    it('transforms span links from _dd.span_links JSON', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const links = JSON.stringify([{
        trace_id: 'aabbccddaabbccddaabbccddaabbccdd',
        span_id: '1122334455667788',
        attributes: { 'link.reason': 'follows-from' },
        tracestate: 'dd=s:1',
      }])

      const span = createMockSpan({
        meta: {
          '_dd.span_links': links,
        },
      })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

      assert.strictEqual(otlpSpan.links.length, 1)
      const link = otlpSpan.links[0]
      assert.deepStrictEqual(
        { traceId: link.traceId, spanId: link.spanId, traceState: link.traceState },
        { traceId: 'aabbccddaabbccddaabbccddaabbccdd', spanId: '1122334455667788', traceState: 'dd=s:1' }
      )
      assert.strictEqual(extractAttrs(link.attributes)['link.reason'], 'follows-from')
    })

    it('maps timestamps correctly', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const beforeNs = Date.now() * 1e6
      const durationNs = 50000000 // 50ms
      const span = createMockSpan({
        start: beforeNs,
        duration: durationNs,
      })

      const decoded = decodePayload(transformer.transformSpans([span]))
      const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

      assert.ok(otlpSpan.startTimeUnixNano >= beforeNs,
        `startTimeUnixNano (${otlpSpan.startTimeUnixNano}) should be >= recorded time (${beforeNs})`)
      assert.ok(otlpSpan.endTimeUnixNano >= otlpSpan.startTimeUnixNano,
        `endTimeUnixNano (${otlpSpan.endTimeUnixNano}) should be >= startTimeUnixNano (${otlpSpan.startTimeUnixNano})`)
    })

    it('handles empty span array', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const decoded = decodePayload(transformer.transformSpans([]))

      assert.strictEqual(decoded.resourceSpans.length, 1)
      assert.strictEqual(decoded.resourceSpans[0].scopeSpans[0].spans.length, 0)
    })

    it('handles multiple spans', () => {
      const transformer = new OtlpTraceTransformer({}, 'http/json')
      const spans = [
        createMockSpan({ resource: '/api/first' }),
        createMockSpan({ resource: '/api/second', span_id: id('bbbbbbbbbbbbbbbb') }),
      ]

      const decoded = decodePayload(transformer.transformSpans(spans))
      const otlpSpans = decoded.resourceSpans[0].scopeSpans[0].spans

      assert.strictEqual(otlpSpans.length, 2)
      assert.deepStrictEqual(
        [otlpSpans[0].name, otlpSpans[1].name],
        ['/api/first', '/api/second']
      )
    })

    describe('resource attribute deduplication', () => {
      it('omits span tags the resource carries with the same value', () => {
        const transformer = new OtlpTraceTransformer({ team: 'core', region: 'us1' }, 'http/json')
        const span = createMockSpan({
          meta: { 'span.kind': 'server', 'http.method': 'GET', team: 'core', region: 'us1' },
        })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const { resource, scopeSpans } = decoded.resourceSpans[0]
        const spanAttrs = extractAttrs(scopeSpans[0].spans[0].attributes)

        assertObjectContains(extractAttrs(resource.attributes), { team: 'core', region: 'us1' })
        assert.strictEqual(spanAttrs['http.method'], 'GET')
        assert.ok(!('team' in spanAttrs))
        assert.ok(!('region' in spanAttrs))
      })

      it('keeps span tags whose value differs from the resource', () => {
        const transformer = new OtlpTraceTransformer({ team: 'core', region: 'us1' }, 'http/json')
        const span = createMockSpan({ meta: { team: 'core', region: 'eu1' } })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const spanAttrs = extractAttrs(decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes)

        assert.strictEqual(spanAttrs.region, 'eu1')
        assert.ok(!('team' in spanAttrs))
      })

      it('keeps env and version span tags, which the resource carries under OTel keys', () => {
        const transformer = new OtlpTraceTransformer({
          'deployment.environment.name': 'prod',
          'service.version': '1.0.0',
        }, 'http/json')
        const span = createMockSpan({ meta: { env: 'prod', version: '1.0.0' } })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const spanAttrs = extractAttrs(decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes)

        assertObjectContains(spanAttrs, { env: 'prod', version: '1.0.0' })
      })

      it('compares against the resource attributes after an update', () => {
        const transformer = new OtlpTraceTransformer({ 'runtime-id': 'initial-id' }, 'http/json')
        transformer.updateResourceAttributes({ 'runtime-id': 'refreshed-id' })

        const spans = [
          createMockSpan({ meta: { 'runtime-id': 'refreshed-id' } }),
          createMockSpan({ meta: { 'runtime-id': 'initial-id' }, span_id: id('bbbbbbbbbbbbbbbb') }),
        ]

        const decoded = decodePayload(transformer.transformSpans(spans))
        const [refreshedAttrs, staleAttrs] = decoded.resourceSpans[0].scopeSpans[0].spans
          .map(span => extractAttrs(span.attributes))

        assert.ok(!('runtime-id' in refreshedAttrs))
        assert.strictEqual(staleAttrs['runtime-id'], 'initial-id')
      })
    })

    describe('128-bit trace ID handling', () => {
      // DD splits 128-bit trace IDs: low 64 bits live on the span Identifier,
      // upper 64 bits live in trace-level tags as `_dd.p.tid` (16 hex chars).
      // span_format.js#extractChunkTags only copies trace-level tags onto the
      // first-in-chunk span, so the transformer has to look across the batch
      // to find `_dd.p.tid` and then apply it to every span.

      it('reconstructs the full 128-bit traceId for every span in a batch from _dd.p.tid', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json')
        const lowHex = 'abcdef0123456789'
        const tidHigh = '1234567890abcdef'
        const traceIdLow = id(lowHex)

        const firstSpan = createMockSpan({
          trace_id: traceIdLow,
          meta: { 'span.kind': 'internal', '_dd.p.tid': tidHigh },
        })
        const secondSpan = createMockSpan({
          trace_id: traceIdLow,
          span_id: id('bbbbbbbbbbbbbbbb'),
          meta: { 'span.kind': 'internal' },
        })
        const thirdSpan = createMockSpan({
          trace_id: traceIdLow,
          span_id: id('cccccccccccccccc'),
          meta: { 'span.kind': 'internal' },
        })

        const decoded = decodePayload(transformer.transformSpans([firstSpan, secondSpan, thirdSpan]))
        const otlpSpans = decoded.resourceSpans[0].scopeSpans[0].spans

        const expectedTraceId = tidHigh + lowHex
        for (const otlpSpan of otlpSpans) {
          assert.strictEqual(otlpSpan.traceId, expectedTraceId)
        }
      })

      it('drops _dd.p.tid from OTLP attributes once consumed into traceId', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json')
        const span = createMockSpan({
          trace_id: id('abcdef0123456789'),
          meta: { 'span.kind': 'internal', '_dd.p.tid': '1234567890abcdef' },
        })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const attrs = extractAttrs(decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes)

        assert.strictEqual(attrs['_dd.p.tid'], undefined)
      })

      it('zero-pads traceId to 32 hex chars when no _dd.p.tid is present', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json')
        const span = createMockSpan({
          trace_id: id('abcdef0123456789'),
          meta: { 'span.kind': 'internal' },
        })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

        assert.strictEqual(otlpSpan.traceId, '0000000000000000abcdef0123456789')
      })

      it('lowercases an uppercase _dd.p.tid so the OTLP traceId is canonical lowercase hex', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json')
        const lowHex = 'abcdef0123456789'
        const span = createMockSpan({
          trace_id: id(lowHex),
          meta: { 'span.kind': 'internal', '_dd.p.tid': '1234567890ABCDEF' },
        })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

        assert.strictEqual(otlpSpan.traceId, '1234567890abcdef' + lowHex)
      })

      it('uses a full 16-byte trace_id buffer directly without consulting _dd.p.tid', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json')
        const unusedTidHigh = '1000000000000000'
        const span = createMockSpan({
          trace_id: id('1234567890abcdef1234567890abcdef'),
          meta: { 'span.kind': 'internal', '_dd.p.tid': unusedTidHigh },
        })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

        assert.strictEqual(otlpSpan.traceId, '1234567890abcdef1234567890abcdef')
      })
    })

    describe('otelTraceSemanticsEnabled', () => {
      for (const [kind, statusCode] of [['server', 500], ['server', 599], ['client', 400], ['client', 500]]) {
        it(`leaves the status description empty for an HTTP ${kind} ${statusCode} error`, () => {
          const transformer = new OtlpTraceTransformer({}, 'http/json', true)
          const span = createMockSpan({
            error: 1,
            meta: {
              'span.kind': kind,
              'http.method': 'GET',
              'http.status_code': String(statusCode),
              [HTTP_STATUS_ERROR]: String(statusCode),
            },
            metrics: {},
          })
          applyHttpOtelSemantics(span)

          const decoded = decodePayload(transformer.transformSpans([span]))
          const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]
          const attrs = extractAttrs(otlpSpan.attributes)

          assert.strictEqual(attrs['error.type'], String(statusCode))
          assert.strictEqual(attrs['http.response.status_code'], statusCode)
          assert.deepStrictEqual(otlpSpan.status, { code: 2, message: '' })
        })
      }

      for (const { description, meta, metrics, semantics = true, error = 1, message } of [
        {
          description: 'OTel semantics are disabled',
          meta: { 'span.kind': 'server', 'error.type': '500' },
          metrics: { 'http.response.status_code': 500 },
          semantics: false,
          message: '500',
        },
        {
          description: 'the error type comes from an exception',
          meta: { 'span.kind': 'server', 'error.type': 'TypeError', 'error.message': 'request failed' },
          metrics: { 'http.response.status_code': 500 },
          message: 'TypeError: request failed',
        },
        {
          description: 'the matching error type has an exception message',
          meta: { 'span.kind': 'server', 'error.type': '500', 'error.message': 'request failed' },
          metrics: { 'http.response.status_code': 500 },
          message: '500: request failed',
        },
        {
          description: 'the matching error type has an exception stack',
          meta: { 'span.kind': 'server', 'error.type': '500', 'error.stack': '500\n    at handler (app.js:1:1)' },
          metrics: { 'http.response.status_code': 500 },
          message: '500',
        },
        {
          description: 'the error type differs from the response status',
          meta: { 'span.kind': 'server', 'error.type': '503' },
          metrics: { 'http.response.status_code': 500 },
          message: '503',
        },
        {
          description: 'the response status is absent',
          meta: { 'span.kind': 'server', 'error.type': '500' },
          metrics: {},
          message: '500',
        },
        {
          description: 'the span is not an HTTP client or server',
          meta: { 'span.kind': 'internal', 'error.type': '500' },
          metrics: { 'http.response.status_code': 500 },
          message: '500',
        },
        {
          description: 'the span is not marked as an error',
          meta: { 'span.kind': 'server', 'error.type': '500' },
          metrics: { 'http.response.status_code': 500 },
          error: 0,
          message: '',
        },
      ]) {
        it(`preserves the status when ${description}`, () => {
          const transformer = new OtlpTraceTransformer({}, 'http/json', semantics)
          const span = createMockSpan({ error, meta, metrics })

          const decoded = decodePayload(transformer.transformSpans([span]))
          const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]

          assert.deepStrictEqual(otlpSpan.status, { code: error ? 2 : 0, message })
          assert.strictEqual(extractAttrs(otlpSpan.attributes)['error.type'], meta['error.type'])
        })
      }

      it('omits service.name, operation.name, resource.name, span.type, and span.kind from attributes', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json', true)
        const span = createMockSpan({ type: 'web', meta: { 'span.kind': 'server' } })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]
        const attrs = extractAttrs(otlpSpan.attributes)

        assert.strictEqual(attrs['service.name'], undefined)
        assert.strictEqual(attrs['operation.name'], undefined)
        assert.strictEqual(attrs['resource.name'], undefined)
        assert.strictEqual(attrs['span.type'], undefined)
        assert.strictEqual(attrs['span.kind'], undefined)

        assert.strictEqual(otlpSpan.kind, 2) // SPAN_KIND_SERVER — kind field still set
      })

      it('still emits non-DD meta tags and metrics as attributes', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json', true)
        const span = createMockSpan({
          meta: { 'span.kind': 'server', 'http.method': 'GET', 'http.url': 'http://localhost/api' },
          metrics: { 'http.status_code': 200 },
        })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const attrs = extractAttrs(decoded.resourceSpans[0].scopeSpans[0].spans[0].attributes)

        assert.strictEqual(attrs['http.method'], 'GET')
        assert.strictEqual(attrs['http.url'], 'http://localhost/api')
        assert.strictEqual(attrs['http.status_code'], 200)
      })

      it('excludes error.message from attributes but still populates OTLP status', () => {
        const transformer = new OtlpTraceTransformer({}, 'http/json', true)
        const span = createMockSpan({
          error: 1,
          meta: {
            'error.message': 'cannot read properties',
            'http.method': 'GET',
          },
        })

        const decoded = decodePayload(transformer.transformSpans([span]))
        const otlpSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0]
        const attrs = extractAttrs(otlpSpan.attributes)

        assert.strictEqual(attrs['error.message'], undefined, 'error.message must not appear as an attribute')
        assert.strictEqual(attrs['http.method'], 'GET', 'non-error meta should still be present')

        assert.deepStrictEqual(otlpSpan.status, {
          code: 2,
          message: 'cannot read properties',
        }, 'OTLP status must still be populated from error.message')
      })
    })

    describe('int64 range', () => {
      // Doubles adjacent to the signed 64-bit bounds: the last accepted values and the first rejected ones.
      const INT64_VALUES = { min: -(2 ** 63), max: 2 ** 63 - 1024 }
      const OUT_OF_RANGE_VALUES = { below_min: -(2 ** 63) - 2048, above_max: 2 ** 63, huge: 1e20 }
      const values = { ...INT64_VALUES, ...OUT_OF_RANGE_VALUES }
      const expected = Object.entries(values).map(([key, value]) => ({
        key,
        value: key in INT64_VALUES ? { intValue: value } : { doubleValue: value },
      }))

      /** @param {object[]} attributes */
      function pickValueAttributes (attributes) {
        return attributes
          .filter(({ key }) => key in values)
          .map(({ key, value }) => ({ key, value }))
      }

      for (const protocol of ['http/json', 'http/protobuf']) {
        it(`exports integers outside the int64 range as doubles with ${protocol}`, () => {
          const transformer = new OtlpTraceTransformer(values, protocol)
          const span = createMockSpan({
            metrics: values,
            span_events: [{ name: 'event', startTime: 1700000000010, attributes: values }],
          })

          const payload = transformer.transformSpans([span])
          const decoded = protocol === 'http/json' ? decodePayload(payload) : decodeProtobufPayload(payload)
          const { resource, scopeSpans } = decoded.resourceSpans[0]
          const otlpSpan = scopeSpans[0].spans[0]

          assert.deepStrictEqual(pickValueAttributes(otlpSpan.attributes), expected)
          assert.deepStrictEqual(pickValueAttributes(resource.attributes), expected)
          assert.deepStrictEqual(pickValueAttributes(otlpSpan.events[0].attributes), expected)
        })
      }
    })

    describe('http/protobuf', () => {
      /**
       * @param {object[]} spans - DD-formatted spans
       * @param {import('@opentelemetry/api').Attributes} [resourceAttributes]
       * @returns {object} Decoded ExportTraceServiceRequest
       */
      function transformToProtobuf (spans, resourceAttributes = {}) {
        const transformer = new OtlpTraceTransformer(resourceAttributes, 'http/protobuf')
        return decodeProtobufPayload(transformer.transformSpans(spans))
      }

      /** @param {Uint8Array} bytes */
      function toHex (bytes) {
        return Buffer.from(bytes).toString('hex')
      }

      it('encodes span fields as an OTLP protobuf ExportTraceServiceRequest', () => {
        const span = createMockSpan({
          error: 1,
          trace_state: 'dd=s:1',
          meta: {
            'span.kind': 'client',
            'http.method': 'GET',
            'error.type': 'TypeError',
            'error.message': 'cannot read properties',
          },
          metrics: { _sampling_priority_v1: 1, 'http.status_code': 200, ratio: 0.5 },
          span_events: [{ name: 'exception', startTime: 1700000000010, attributes: { 'exception.escaped': true } }],
        })

        const decoded = transformToProtobuf([span], { 'service.name': 'test-service' })
        const { resource, scopeSpans } = decoded.resourceSpans[0]
        const otlpSpan = scopeSpans[0].spans[0]

        assert.strictEqual(extractAttrs(resource.attributes)['service.name'], 'test-service')
        assert.strictEqual(scopeSpans[0].scope.name, 'dd-trace-js')
        assertObjectContains(otlpSpan, {
          name: '/api/test',
          kind: SPAN_KIND_CLIENT,
          startTimeUnixNano: 1700000000000000000,
          endTimeUnixNano: 1700000000050000000,
          traceState: 'dd=s:1',
          flags: 1,
          status: { code: 2, message: 'TypeError: cannot read properties' },
        })
        assertObjectContains(extractAttrs(otlpSpan.attributes), {
          'service.name': 'test-service',
          'operation.name': 'test.operation',
          'http.method': 'GET',
          'http.status_code': 200,
          ratio: 0.5,
        })
        assert.strictEqual(otlpSpan.events.length, 1)
        assertObjectContains(otlpSpan.events[0], { name: 'exception', timeUnixNano: 1700000000010000000 })
        assert.deepStrictEqual(otlpSpan.events[0].attributes, [
          { key: 'exception.escaped', value: { boolValue: true } },
        ])
      })

      it('encodes trace, span, and parent IDs as raw bytes', () => {
        const span = createMockSpan()

        const otlpSpan = transformToProtobuf([span]).resourceSpans[0].scopeSpans[0].spans[0]

        assert.strictEqual(toHex(otlpSpan.traceId), '1234567890abcdef1234567890abcdef')
        assert.strictEqual(toHex(otlpSpan.spanId), 'abcdef1234567890')
        assert.strictEqual(toHex(otlpSpan.parentSpanId), '1111111111111111')
      })

      it('omits parentSpanId for root spans', () => {
        const span = createMockSpan({ parent_id: id('0') })

        const otlpSpan = transformToProtobuf([span]).resourceSpans[0].scopeSpans[0].spans[0]

        assert.strictEqual(otlpSpan.parentSpanId, undefined)
      })

      it('encodes 16-byte trace IDs from _dd.p.tid and zero-pads 64-bit trace IDs', () => {
        const lowHex = 'abcdef0123456789'
        const spans = [
          createMockSpan({ trace_id: id(lowHex), meta: { '_dd.p.tid': '1234567890ABCDEF' } }),
          createMockSpan({ trace_id: id(lowHex), span_id: id('bbbbbbbbbbbbbbbb'), meta: {} }),
          createMockSpan({ trace_id: id('0123456789abcdef'), span_id: id('cccccccccccccccc'), meta: {} }),
        ]

        const otlpSpans = transformToProtobuf(spans).resourceSpans[0].scopeSpans[0].spans

        assert.deepStrictEqual(otlpSpans.map(otlpSpan => toHex(otlpSpan.traceId)), [
          '1234567890abcdef' + lowHex,
          '1234567890abcdef' + lowHex,
          '00000000000000000123456789abcdef',
        ])
      })

      it('encodes span link IDs as raw bytes', () => {
        const span = createMockSpan({
          meta: {
            '_dd.span_links': JSON.stringify([
              { trace_id: 'aabbccddaabbccddaabbccddaabbccdd', span_id: '1122334455667788', tracestate: 'dd=s:1' },
              { trace_id: '0x1', span_id: '2' },
            ]),
          },
        })

        const { links } = transformToProtobuf([span]).resourceSpans[0].scopeSpans[0].spans[0]
        const hexLinks = links.map(link => ({ ...link, traceId: toHex(link.traceId), spanId: toHex(link.spanId) }))

        assert.deepStrictEqual(hexLinks, [
          { traceId: 'aabbccddaabbccddaabbccddaabbccdd', spanId: '1122334455667788', traceState: 'dd=s:1' },
          { traceId: '00000000000000000000000000000001', spanId: '0000000000000002' },
        ])
      })

      it('encodes meta_struct entries as raw MessagePack bytes', () => {
        const stack = { nodejs: [{ id: 1, text: 'fn', file: 'a.js', line: 10 }] }
        const span = createMockSpan({ meta_struct: { '_dd.stack': stack } })

        const { attributes } = transformToProtobuf([span]).resourceSpans[0].scopeSpans[0].spans[0]
        const stackAttr = attributes.find(attribute => attribute.key === '_dd.stack')

        assert.ok(stackAttr, '_dd.stack attribute should be present')
        assert.deepStrictEqual(msgpack.decode(stackAttr.value.bytesValue), stack)
      })
    })
  })

  describe('Exporter', () => {
    for (const env of [
      {},
      { OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf' },
      { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf' },
      { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf' },
    ]) {
      it(`exports protobuf-encoded spans with ${JSON.stringify(env)}`, () => {
        const warn = sinon.spy(log, 'warn')
        const { exporter, headers, otlpSpan } = exportAndCapture(env)

        assert.strictEqual(headers['Content-Type'], 'application/x-protobuf')
        assert.strictEqual(otlpSpan.name, '/api/test')
        assert.strictEqual(Buffer.from(otlpSpan.spanId).toString('hex'), 'abcdef1234567890')
        assert.strictEqual(exporter.protocol, 'http/protobuf')
        assert.ok(exporter.telemetryTags.includes('encoding:protobuf'))
        sinon.assert.notCalled(warn)
      })
    }

    for (const env of [
      { OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json' },
      { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json' },
      { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf', OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json' },
    ]) {
      it(`exports JSON-encoded spans with ${JSON.stringify(env)}`, () => {
        const { exporter, headers, otlpSpan } = exportAndCapture(env)

        assert.strictEqual(headers['Content-Type'], 'application/json')
        assert.strictEqual(otlpSpan.name, '/api/test')
        assert.strictEqual(otlpSpan.spanId, 'abcdef1234567890')
        assert.strictEqual(exporter.protocol, 'http/json')
        assert.ok(exporter.telemetryTags.includes('encoding:json'))
      })
    }

    for (const env of [
      { OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc' },
      { OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' },
      { OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc' },
    ]) {
      it(`warns and falls back to protobuf-encoded spans with ${JSON.stringify(env)}`, () => {
        const warn = sinon.spy(log, 'warn')
        const { exporter, headers, otlpSpan } = exportAndCapture(env)

        assert.strictEqual(headers['Content-Type'], 'application/x-protobuf')
        assert.strictEqual(Buffer.from(otlpSpan.spanId).toString('hex'), 'abcdef1234567890')
        assert.strictEqual(exporter.protocol, 'http/protobuf')
        const expected = 'OTLP gRPC protocol is not supported for traces. ' +
          'Defaulting to http/protobuf. gRPC protobuf support may be added in a future release.'
        const messages = warn.getCalls().map(call => format(...call.args))
        assert.ok(messages.includes(expected), inspect(messages))
      })
    }

    it('includes custom headers from OTEL_EXPORTER_OTLP_TRACES_HEADERS', () => {
      const { headers } = exportAndCapture({ OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-api-key=secret123' })

      assert.strictEqual(headers['x-api-key'], 'secret123')
    })

    it('includes multiple comma-separated custom headers from OTEL_EXPORTER_OTLP_TRACES_HEADERS', () => {
      const { headers } = exportAndCapture({
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-api-key=secret123,other-config-value=value',
      })

      assert.strictEqual(headers['x-api-key'], 'secret123')
      assert.strictEqual(headers['other-config-value'], 'value')
    })

    it('includes custom headers from OTEL_EXPORTER_OTLP_HEADERS when traces-specific header is not set', () => {
      const { headers } = exportAndCapture({ OTEL_EXPORTER_OTLP_HEADERS: 'x-generic-key=generic-value' })

      assert.strictEqual(headers['x-generic-key'], 'generic-value')
    })

    it('uses OTEL_EXPORTER_OTLP_TRACES_HEADERS over OTEL_EXPORTER_OTLP_HEADERS when both are set', () => {
      const { headers } = exportAndCapture({
        OTEL_EXPORTER_OTLP_HEADERS: 'x-generic-key=generic-value',
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-traces-key=traces-value',
      })

      assert.strictEqual(headers['x-traces-key'], 'traces-value')
      assert.strictEqual(headers['x-generic-key'], undefined)
    })

    it('does not export empty span arrays', () => {
      let exportCalled = false
      sinon.stub(http, 'request').callsFake(() => {
        exportCalled = true
        return { write: () => {}, end: () => {}, on: () => {}, once: () => {}, setTimeout: () => {} }
      })

      const exporter = new OtlpHttpTraceExporter('http://localhost:4318/v1/traces', {}, 1000, 'http/json', {})

      exporter.export([])
      assert(!exportCalled, 'No HTTP request should be made for empty span arrays')
    })

    it('does not export spans with rejected sampling priority (0)', () => {
      let exportCalled = false
      sinon.stub(http, 'request').callsFake(() => {
        exportCalled = true
        return { write: () => {}, end: () => {}, on: () => {}, once: () => {}, setTimeout: () => {} }
      })

      const exporter = new OtlpHttpTraceExporter('http://localhost:4318/v1/traces', {}, 1000, 'http/json', {})

      exporter.export([createMockSpan({ metrics: { _sampling_priority_v1: 0 } })])
      assert(!exportCalled, 'No HTTP request should be made for rejected traces')
    })

    it('does not export spans with user-rejected sampling priority (-1)', () => {
      let exportCalled = false
      sinon.stub(http, 'request').callsFake(() => {
        exportCalled = true
        return { write: () => {}, end: () => {}, on: () => {}, once: () => {}, setTimeout: () => {} }
      })

      const exporter = new OtlpHttpTraceExporter('http://localhost:4318/v1/traces', {}, 1000, 'http/json', {})

      exporter.export([createMockSpan({ metrics: { _sampling_priority_v1: -1 } })])
      assert(!exportCalled, 'No HTTP request should be made for user-rejected traces')
    })

    it('DatadogTracer uses the OTLP exporter when OTEL_TRACES_EXPORTER=otlp', () => {
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      const loadTracer = proxyquire.noPreserveCache()
      const DatadogTracer = loadTracer('../../src/opentracing/tracer', {})
      const tracer = new DatadogTracer(getConfigFresh())
      assert(tracer._exporter instanceof OtlpHttpTraceExporter,
        'Exporter should be the OTLP exporter when OTEL_TRACES_EXPORTER=otlp')
    })

    it('DatadogTracer does not use the OTLP exporter when OTEL_TRACES_EXPORTER is not otlp', () => {
      delete process.env.OTEL_TRACES_EXPORTER
      const loadTracer = proxyquire.noPreserveCache()
      const DatadogTracer = loadTracer('../../src/opentracing/tracer', {})
      const tracer = new DatadogTracer(getConfigFresh())
      assert(!(tracer._exporter instanceof OtlpHttpTraceExporter),
        'Exporter should not be the OTLP exporter when OTEL_TRACES_EXPORTER is not otlp')
    })

    for (const protocol of ['http/json', 'http/protobuf']) {
      it(`exports Buffer and URL tags as OTLP string attributes with ${protocol}`, () => {
        process.env.OTEL_TRACES_EXPORTER = 'otlp'
        process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = protocol
        const DatadogTracer = require('../../src/opentracing/tracer')
        const tracer = new DatadogTracer(getConfigFresh({ flushMinSpans: 1, sampleRate: 1 }))
        const sendPayload = sinon.stub(tracer._exporter, 'sendPayload')
        const endpoint = new URL('https://example.com/tags')
        const span = tracer.startSpan('tags', { tags: { payload: Buffer.from('hello'), endpoint } })
        span.addTags({ nested: { payload: Buffer.from('world'), endpoint } })
        span.finish()

        sinon.assert.calledOnce(sendPayload)
        const [body] = sendPayload.firstCall.args
        const payload = protocol === 'http/protobuf' ? decodeProtobufPayload(body) : JSON.parse(body.toString())
        const attributes = payload.resourceSpans[0].scopeSpans[0].spans[0].attributes
        for (const [key, value] of Object.entries({
          payload: 'hello',
          endpoint: endpoint.toString(),
          'nested.payload': 'world',
          'nested.endpoint': endpoint.toString(),
        })) {
          const attribute = attributes.find(attribute => attribute.key === key)
          assert.deepStrictEqual(attribute?.value, { stringValue: value })
        }
      })
    }

    it('exports HTTP spans over OTLP when only OTel semantics is enabled', () => {
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      const DatadogTracer = require('../../src/opentracing/tracer')
      const tracer = new DatadogTracer(getConfigFresh({ flushMinSpans: 1, sampleRate: 1 }))
      assert.ok(tracer._exporter instanceof OtlpHttpTraceExporter)
      const sendPayload = sinon.stub(tracer._exporter, 'sendPayload')

      tracer.startSpan('http.request', {
        tags: {
          'resource.name': 'GET /wire',
          'span.kind': 'server',
          'http.method': 'GET',
          'http.status_code': 200,
        },
      }).finish()

      sinon.assert.calledOnce(sendPayload)
      const payload = decodeProtobufPayload(sendPayload.firstCall.args[0])
      const [span] = payload.resourceSpans[0].scopeSpans[0].spans
      assert.strictEqual(span.name, 'GET /wire')
      assert.deepStrictEqual(span.attributes.find(attribute => attribute.key === 'http.request.method').value,
        { stringValue: 'GET' })
      assert.deepStrictEqual(span.attributes.find(attribute => attribute.key === 'http.response.status_code').value,
        { intValue: 200 })
      assert.ok(!span.attributes.some(attribute => attribute.key === '_dd.sdk.otlp_export'))
    })

    it('marks agentless spans as native when agentless overrides OTLP and OTel semantics', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      sinon.stub(globalThis[Symbol.for('dd-trace')].beforeExitHandlers, 'add')
      const DatadogTracer = require('../../src/opentracing/tracer')
      const AgentlessExporter = require('../../src/exporters/agentless')
      const tracer = new DatadogTracer(getConfigFresh({ flushMinSpans: 1, sampleRate: 1 }))
      assert.ok(tracer._exporter instanceof AgentlessExporter)
      const exportSpans = sinon.stub(tracer._exporter, 'export')

      tracer.startSpan('native.request').finish()

      sinon.assert.calledOnce(exportSpans)
      const [span] = exportSpans.firstCall.args[0]
      assert.strictEqual(span.meta['_dd.sdk.otlp_export'], 'false')
    })

    it('DatadogTracer prefers the Electron exporter over OTLP when OTEL_TRACES_EXPORTER=otlp', () => {
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      const loadTracer = proxyquire.noPreserveCache()
      const DatadogTracer = loadTracer('../../src/opentracing/tracer', {})
      const ElectronExporter = require('../../src/exporters/electron')
      const config = getConfigFresh({ experimental: { exporter: 'electron' } })
      const tracer = new DatadogTracer(config)
      assert(tracer._exporter instanceof ElectronExporter,
        'Exporter should be the Electron exporter even when OTEL_TRACES_EXPORTER=otlp')
    })
  })

  describe('Configurations', () => {
    it('uses default http/protobuf protocol', () => {
      const config = getConfigFresh()
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL, 'http/protobuf')
    })

    it('uses port 4318 for default OTLP HTTP endpoint', () => {
      const config = getConfigFresh()
      const endpoint = config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
      assert(endpoint.includes(':4318'), `expected port 4318 in URL, got: ${endpoint}`)
    })

    it('respects explicit traces-specific endpoint as-is', () => {
      process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'http://custom-collector:9999'

      const config = getConfigFresh()
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://custom-collector:9999')
    })

    it('appends /v1/traces to the generic OTEL_EXPORTER_OTLP_ENDPOINT base URL', () => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4318/custom'

      const config = getConfigFresh()
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://collector:4318/custom/v1/traces')
    })

    it('traces-specific endpoint takes precedence over generic endpoint', () => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://generic:4318'
      process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'http://traces-specific:9999'

      const config = getConfigFresh()
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://traces-specific:9999')
    })

    it('exporter setUrl preserves a bare URL as-is without adding a signal path', () => {
      const exporter = new OtlpHttpTraceExporter('http://collector:4318', {}, 1000, 'http/json', {})
      assert.strictEqual(exporter.options.path, '/')
    })

    it('exporter setUrl preserves an explicit signal-specific path as-is', () => {
      const exporter = new OtlpHttpTraceExporter('http://collector:4318/custom', {}, 1000, 'http/json', {})
      assert.strictEqual(exporter.options.path, '/custom')
    })

    it('exporter setUrl preserves a trailing-slash signal-specific path', () => {
      const exporter = new OtlpHttpTraceExporter('http://collector:4318/v1/traces/', {}, 1000, 'http/json', {})
      assert.strictEqual(exporter.options.path, '/v1/traces/')
    })

    it('exporter setUrl keeps /v1/traces when already present', () => {
      const exporter = new OtlpHttpTraceExporter('http://collector:4318/v1/traces', {}, 1000, 'http/json', {})
      assert.strictEqual(exporter.options.path, '/v1/traces')
    })

    it('exports resource with service, version, env, and hostname', () => {
      process.env.DD_SERVICE = 'my-trace-service'
      process.env.DD_VERSION = 'v2.0.0'
      process.env.DD_ENV = 'staging'
      process.env.DD_TRACE_REPORT_HOSTNAME = 'true'

      const { decoded } = exportAndCapture({})
      const resource = decoded.resourceSpans[0].resource
      const resourceAttrs = {}
      resource.attributes.forEach(attr => {
        resourceAttrs[attr.key] = attr.value.stringValue
      })

      assert.deepStrictEqual(
        {
          'service.name': resourceAttrs['service.name'],
          'service.version': resourceAttrs['service.version'],
          'deployment.environment.name': resourceAttrs['deployment.environment.name'],
          'telemetry.sdk.name': resourceAttrs['telemetry.sdk.name'],
          'telemetry.sdk.language': resourceAttrs['telemetry.sdk.language'],
        },
        {
          'service.name': 'my-trace-service',
          'service.version': 'v2.0.0',
          'deployment.environment.name': 'staging',
          'telemetry.sdk.name': 'datadog',
          'telemetry.sdk.language': 'nodejs',
        }
      )
      assert.ok(resourceAttrs['telemetry.sdk.version'], 'telemetry.sdk.version should be set')
    })

    describe('SDK adoption markers', () => {
      /**
       * @param {object} extraEnv
       * @returns {{ resource: Record<string, string> }}
       */
      function exportAndCapture (extraEnv) {
        let captured
        const verify = mockOtlpExport((decoded) => {
          const { resource } = decoded.resourceSpans[0]
          captured = {
            resource: Object.fromEntries(resource.attributes.map(attr => [attr.key, attr.value.stringValue])),
          }
        })

        buildExporter({ OTEL_TRACES_EXPORTER: 'otlp', ...extraEnv }).export([createMockSpan()])
        verify()

        return captured
      }

      it('declares OTLP export and Datadog semantics on the resource by default', () => {
        const { resource } = exportAndCapture({})

        assert.strictEqual(resource['_dd.sdk.otlp_export'], 'true')
        assert.strictEqual(resource['datadog.sdk.semantics'], 'datadog')
      })

      it('declares OTel semantics on the resource when DD_TRACE_OTEL_SEMANTICS_ENABLED is set', () => {
        const { resource } = exportAndCapture({ DD_TRACE_OTEL_SEMANTICS_ENABLED: 'true' })

        assert.strictEqual(resource['_dd.sdk.otlp_export'], 'true')
        assert.strictEqual(resource['datadog.sdk.semantics'], 'otel')
      })

      it('does not let global tags with the same keys override the resource', () => {
        const { resource } = exportAndCapture({
          DD_TAGS: '_dd.sdk.otlp_export:false,datadog.sdk.semantics:otel',
        })

        assert.strictEqual(resource['_dd.sdk.otlp_export'], 'true')
        assert.strictEqual(resource['datadog.sdk.semantics'], 'datadog')
      })
    })
  })

  describe('Telemetry Metrics', () => {
    it('sets protocol:http tag for http:// endpoint', () => {
      const exporter = new OtlpHttpTraceExporter('http://collector.example/v1/traces', {}, 1000, 'http/json', {})

      assert.ok(exporter.telemetryTags.includes('protocol:http'))
    })

    it('sets protocol:https tag for https:// endpoint', () => {
      const exporter = new OtlpHttpTraceExporter('https://collector.example/v1/traces', {}, 1000, 'http/json', {})

      assert.ok(exporter.telemetryTags.includes('protocol:https'))
    })

    it('tracks telemetry metrics for exported traces', () => {
      const telemetryMetrics = {
        manager: { namespace: sinon.stub().returns({ count: sinon.stub().returns({ inc: sinon.spy() }) }) },
      }
      const MockedExporter = proxyquire('../../src/opentelemetry/trace/otlp_http_trace_exporter', {
        '../otlp/otlp_http_exporter_base': proxyquire('../../src/opentelemetry/otlp/otlp_http_exporter_base', {
          '../../telemetry/metrics': telemetryMetrics,
        }),
      })

      const exporter = new MockedExporter('http://localhost:4318/v1/traces', {}, 1000, 'http/json', {})
      exporter.export([createMockSpan()])

      assert(telemetryMetrics.manager.namespace().count().inc.calledWith(1))
    })
  })

  describe('setUrl', () => {
    it('retargets hostname and port and preserves an explicit custom path as-is', () => {
      const exporter = new OtlpHttpTraceExporter('http://localhost:4318/v1/traces', {}, 1000, 'http/json', {})

      exporter.setUrl('http://otel-collector:9999/custom/path')

      assert.strictEqual(exporter.options.hostname, 'otel-collector')
      assert.strictEqual(exporter.options.port, '9999')
      assert.strictEqual(exporter.options.path, '/custom/path')
    })

    it('uses a bare URL as-is without adding a signal path', () => {
      const exporter = new OtlpHttpTraceExporter('http://localhost:4318/v1/traces', {}, 1000, 'http/json', {})

      exporter.setUrl('http://otel-collector:9999')

      assert.strictEqual(exporter.options.path, '/')
    })

    it('keeps /v1/traces when already present and preserves the query string', () => {
      const exporter = new OtlpHttpTraceExporter('http://localhost:4318/v1/traces', {}, 1000, 'http/json', {})

      exporter.setUrl('http://otel-collector:9999/v1/traces?token=abc')

      assert.strictEqual(exporter.options.path, '/v1/traces?token=abc')
    })

    it('selects http transport for http:// URLs', () => {
      const exporter = new OtlpHttpTraceExporter('http://collector.example/v1/traces', {}, 1000, 'http/json', {})
      const mockReq = { write: () => {}, end: () => {}, on: () => mockReq, once: () => mockReq }
      const httpStub = sinon.stub(http, 'request').returns(mockReq)
      sinon.stub(https, 'request').returns(mockReq)

      exporter.sendPayload(Buffer.from('{}'), () => {})

      assert.ok(httpStub.calledOnce, 'http.request should have been called')
    })

    it('selects https transport for https:// URLs', () => {
      const exporter = new OtlpHttpTraceExporter('https://collector.example/v1/traces', {}, 1000, 'http/json', {})
      const mockReq = { write: () => {}, end: () => {}, on: () => mockReq, once: () => mockReq }
      sinon.stub(http, 'request').returns(mockReq)
      const httpsStub = sinon.stub(https, 'request').returns(mockReq)

      exporter.sendPayload(Buffer.from('{}'), () => {})

      assert.ok(httpsStub.calledOnce, 'https.request should have been called')
    })

    it('switches transport when setUrl is called with a different scheme', () => {
      const exporter = new OtlpHttpTraceExporter('http://collector.example/v1/traces', {}, 1000, 'http/json', {})
      const mockReq = { write: () => {}, end: () => {}, on: () => mockReq, once: () => mockReq }
      sinon.stub(http, 'request').returns(mockReq)
      const httpsStub = sinon.stub(https, 'request').returns(mockReq)

      exporter.setUrl('https://secure-collector.example/v1/traces')
      exporter.sendPayload(Buffer.from('{}'), () => {})

      assert.ok(httpsStub.calledOnce, 'https.request should have been called after switching to https')
    })
  })

  describe('Identity refresh', () => {
    it('exports resource attributes rebuilt after identity refresh', () => {
      const validator = mockOtlpExport((decoded) => {
        const runtimeId = decoded.resourceSpans[0].resource.attributes.find(
          attribute => attribute.key === 'runtime-id'
        )
        assert.strictEqual(runtimeId.value.stringValue, 'refreshed-id')
      })
      const config = getConfigFresh()
      const exporter = createOtlpTraceExporter(config)
      const initialRuntimeId = config.resource.DD_TAGS['runtime-id']
      const startupResource = exporter.getStartupResourceAttributes()

      config.resource.DD_TAGS['runtime-id'] = 'refreshed-id'
      identityRefreshChannel.publish(config)
      exporter.export([createMockSpan()])

      assert.strictEqual(startupResource['runtime-id'], initialRuntimeId)
      assert.strictEqual(exporter.getStartupResourceAttributes(), startupResource)
      validator()
    })

    it('updates only the active exporter after identity refresh', () => {
      const runtimeIds = []
      const validator = mockOtlpExport((decoded) => {
        const runtimeId = decoded.resourceSpans[0].resource.attributes.find(
          attribute => attribute.key === 'runtime-id'
        )
        runtimeIds.push(runtimeId.value.stringValue)
      })
      const firstConfig = getConfigFresh()
      firstConfig.resource.DD_TAGS['runtime-id'] = 'first-initial-id'
      const firstExporter = createOtlpTraceExporter(firstConfig)

      const secondConfig = getConfigFresh()
      secondConfig.resource.DD_TAGS['runtime-id'] = 'second-initial-id'
      const secondExporter = createOtlpTraceExporter(secondConfig)

      firstConfig.resource.DD_TAGS['runtime-id'] = 'stale-first-id'
      secondConfig.resource.DD_TAGS['runtime-id'] = 'second-refreshed-id'
      identityRefreshChannel.publish(secondConfig)
      firstExporter.export([createMockSpan()])
      secondExporter.export([createMockSpan()])

      assert.deepStrictEqual(runtimeIds, ['first-initial-id', 'second-refreshed-id'])
      validator()
    })

    it('refreshes every active signal exporter', () => {
      const payloads = new Map()
      sinon.stub(http, 'request').callsFake((options, callback) => {
        const response = {
          statusCode: 200,
          on: () => response,
          once: () => response,
        }
        const request = {
          write: data => payloads.set(options.path, options.headers['Content-Type'] === 'application/x-protobuf'
            ? decodeProtobufPayload(data)
            : JSON.parse(data.toString())),
          end: () => {},
          on: () => request,
          once: () => request,
        }
        callback(response)
        return request
      })

      const traceConfig = getConfigFresh()
      traceConfig.resource.DD_TAGS['runtime-id'] = 'initial-trace-id'
      const traceExporter = createOtlpTraceExporter(traceConfig)
      const statsConfig = {
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost:4318/v1/metrics',
        resource: {
          DD_SERVICE: 'svc',
          DD_TAGS: { 'runtime-id': 'initial-stats-id' },
        },
        tracing: {},
      }
      processTags.initialize(statsConfig)
      const statsExporter = createOtlpSpanStatsExporter(statsConfig)

      traceConfig.resource.DD_TAGS['runtime-id'] = 'refreshed-trace-id'
      statsConfig.resource.DD_TAGS['runtime-id'] = 'refreshed-stats-id'
      identityRefreshChannel.publish(traceConfig)
      traceExporter.export([createMockSpan()])
      statsExporter.export(createSpanStatsDrain(), 10 * 1e9)

      const traceRuntimeId = payloads.get('/v1/traces').resourceSpans[0].resource.attributes.find(
        attribute => attribute.key === 'runtime-id'
      )
      const statsRuntimeId = payloads.get('/v1/metrics').resourceMetrics[0].resource.attributes.find(
        attribute => attribute.key === 'datadog.runtime_id'
      )
      assert.strictEqual(traceRuntimeId.value.stringValue, 'refreshed-trace-id')
      assert.strictEqual(statsRuntimeId.value.stringValue, 'refreshed-stats-id')
    })
  })
})
