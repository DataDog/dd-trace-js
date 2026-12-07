'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const { hostname } = require('os')

const { channel } = require('dc-polyfill')
const { beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('./setup/core')

const { LogCollapsingLowestDenseDDSketch } = require('../../../vendor/dist/@datadog/sketches-js')
const { version } = require('../src/pkg')
const pkg = require('../../../package.json')
const { ORIGIN_KEY, TOP_LEVEL_KEY, SVC_SRC_KEY } = require('../src/constants')
const sharedAgents = require('../src/exporters/common/agents')

const {
  MEASURED,
  HTTP_STATUS_CODE,
  HTTP_ENDPOINT,
  HTTP_ROUTE,
  HTTP_METHOD,
  SPAN_KIND,
  GRPC_STATUS_CODE,
} = require('../../../ext/tags')
const {
  DEFAULT_SPAN_NAME,
  DEFAULT_SERVICE_NAME,
} = require('../src/encode/tags-processors')
const processTags = require('../src/process-tags')
const Tracer = require('../src/tracer')
const { getConfigFresh } = require('./helpers/config')

// Mock spans use the post-format field name `start` (nanoseconds), matching
// what `SpanProcessor.process` hands to `onSpanFinished` via the formatted
// span. The formatter never emits `startTime`, so reading that field bucketed
// every span under a single NaN time key.
const basicSpan = {
  start: 12345 * 1e9,
  duration: 1234,
  error: 0,
  name: 'basic-span',
  service: 'service-name',
  resource: 'resource-name',
  type: 'span-type',
  meta: {
    [HTTP_STATUS_CODE]: 200,
    [SVC_SRC_KEY]: 'integration',
  },
  metrics: {},
}

const topLevelSpan = {
  ...basicSpan,
  name: 'top-level-span',
  metrics: {
    ...basicSpan.metrics,
    [TOP_LEVEL_KEY]: 1,
  },
}

const errorSpan = {
  ...basicSpan,
  name: 'error-span',
  error: 1,
  meta: {
    ...basicSpan.meta,
    [HTTP_STATUS_CODE]: 500,
  },
  metrics: {
    ...basicSpan.metrics,
    [MEASURED]: 1,
  },
}

const syntheticSpan = {
  ...basicSpan,
  name: 'synthetic-span',
  meta: {
    ...basicSpan.meta,
    [ORIGIN_KEY]: 'synthetics',
  },
}

const exporter = {
  export: sinon.stub(),
  flush: sinon.stub(),
}

const SpanStatsExporter = sinon.stub().returns(exporter)

const otlpExporter = {
  export: sinon.stub(),
  flush: sinon.stub(),
}

const fetchAgentInfo = sinon.stub()

const {
  SpanAggStats,
  SpanAggKey,
  SpanBuckets,
  TimeBuckets,
  SpanStatsProcessor,
} = proxyquire('../src/span_stats', {
  './agent/info': { fetchAgentInfo },
  './exporters/span-stats': {
    SpanStatsExporter,
  },
})

describe('SpanAggKey', () => {
  it('should make aggregation key for a basic span', () => {
    const key = new SpanAggKey(basicSpan)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,,,integration,,')
  })

  it('should make aggregation key for a synthetic span', () => {
    const key = new SpanAggKey(syntheticSpan)
    assert.strictEqual(
      key.toString(), 'synthetic-span,service-name,resource-name,span-type,200,true,,,integration,,')
  })

  it('should make aggregation key for an error span', () => {
    const key = new SpanAggKey(errorSpan)
    assert.strictEqual(
      key.toString(), 'error-span,service-name,resource-name,span-type,500,false,,,integration,,')
  })

  it('should use sensible defaults', () => {
    const key = new SpanAggKey({ meta: {}, metrics: {} })
    assert.strictEqual(key.toString(), `${DEFAULT_SPAN_NAME},${DEFAULT_SERVICE_NAME},,,0,false,,,,,`)
    assert.strictEqual(key.isTraceRoot, undefined)
  })

  it('should include HTTP method and route in aggregation key', () => {
    const span = {
      ...basicSpan,
      meta: {
        ...basicSpan.meta,
        [HTTP_METHOD]: 'GET',
        [HTTP_ROUTE]: '/users/:id',
      },
    }
    const key = new SpanAggKey(span)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,GET,/users/:id,integration,,')
  })

  it('should retrieve HTTP method and status from OTel attributes', () => {
    const span = {
      ...basicSpan,
      meta: {
        'http.request.method': 'PATCH',
        [HTTP_ROUTE]: '/users/:id',
      },
      metrics: {
        'http.response.status_code': 204,
      },
    }
    const key = new SpanAggKey(span)

    assert.strictEqual(key.method, 'PATCH')
    assert.strictEqual(key.statusCode, 204)
    assert.strictEqual(key.endpoint, '/users/:id')
  })

  it('should skip a malformed Datadog HTTP status and use the OTel attribute', () => {
    const span = {
      ...basicSpan,
      meta: {
        [HTTP_STATUS_CODE]: '',
        'http.response.status_code': '500',
      },
      metrics: {},
    }

    const key = new SpanAggKey(span)

    assert.strictEqual(key.statusCode, 500)
  })

  for (const source of ['meta', 'metrics']) {
    it(`should preserve non-negative int32 OTel statuses from ${source}`, () => {
      for (const status of [0, 200, 0x7fffffff]) {
        for (const value of [status, String(status)]) {
          const span = { ...basicSpan, meta: {}, metrics: {}, [source]: { 'http.response.status_code': value } }

          assert.strictEqual(new SpanAggKey(span).statusCode, status)
        }
      }
    })

    it(`should reject invalid OTel statuses from ${source}`, () => {
      const statuses = [
        '1e2', '0x10', ' 200 ', '1.5', '0200', '+1', '-0', '',
        -1, 1.5, 0x80000000, 0xffffffff, 0x100000000, 0x1000000c8,
        NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1,
        undefined, null, true, {}, [], Symbol('status'), 200n,
      ]
      for (const status of statuses) {
        for (const value of typeof status === 'number' ? [status, String(status)] : [status]) {
          const span = { ...basicSpan, meta: {}, metrics: {}, [source]: { 'http.response.status_code': value } }

          assert.strictEqual(new SpanAggKey(span).statusCode, 0, `status ${String(value)} must not be aggregated`)
        }
      }
    })
  }

  it('should use the metric fallback when the OTel meta status is outside the wire range', () => {
    const span = {
      ...basicSpan,
      meta: { 'http.response.status_code': '-1' },
      metrics: { 'http.response.status_code': 204 },
    }

    assert.strictEqual(new SpanAggKey(span).statusCode, 204)
  })

  it('should preserve Datadog-first HTTP status precedence', () => {
    const span = {
      ...basicSpan,
      meta: {
        [HTTP_STATUS_CODE]: '201',
        'http.response.status_code': '202',
      },
      metrics: {
        'http.response.status_code': 203,
      },
    }

    assert.strictEqual(new SpanAggKey(span).statusCode, '201')
  })

  it('should prefer OTel meta status over the metric fallback', () => {
    const span = {
      ...basicSpan,
      meta: {
        'http.response.status_code': '202',
      },
      metrics: {
        'http.response.status_code': 203,
      },
    }

    assert.strictEqual(new SpanAggKey(span).statusCode, 202)
  })

  it('should include HTTP method and endpoint in aggregation key', () => {
    const span = {
      ...basicSpan,
      meta: {
        ...basicSpan.meta,
        [HTTP_METHOD]: 'POST',
        [HTTP_ENDPOINT]: '/users/{param:int}',
      },
    }
    const key = new SpanAggKey(span)
    assert.strictEqual(
      key.toString(),
      'basic-span,service-name,resource-name,span-type,200,false,POST,/users/{param:int},integration,,')
  })

  it('should prioritize http.route over http.endpoint', () => {
    const span = {
      ...basicSpan,
      meta: {
        ...basicSpan.meta,
        [HTTP_METHOD]: 'GET',
        [HTTP_ROUTE]: '/users/:id',
        [HTTP_ENDPOINT]: '/users/{param:int}',
      },
    }
    const key = new SpanAggKey(span)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,GET,/users/:id,integration,,')
  })

  it('should include service source in aggregation key', () => {
    const span = {
      ...basicSpan,
      meta: {
        ...basicSpan.meta,
        [SVC_SRC_KEY]: 'opt.plugin',
      },
    }
    const key = new SpanAggKey(span)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,,,opt.plugin,,')
  })

  it('should include span kind in aggregation key', () => {
    const span = { ...basicSpan, meta: { ...basicSpan.meta, [SPAN_KIND]: 'server' } }
    const key = new SpanAggKey(span)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,,,integration,server,')
  })

  it('should normalize gRPC status name to numeric string in aggregation key', () => {
    const span = { ...basicSpan, meta: { ...basicSpan.meta, [GRPC_STATUS_CODE]: 'NOT_FOUND' } }
    const key = new SpanAggKey(span)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,,,integration,,5')
  })

  it('should keep numeric gRPC status code as numeric string in aggregation key', () => {
    const span = { ...basicSpan, meta: {}, metrics: { [GRPC_STATUS_CODE]: 14 } }
    const key = new SpanAggKey(span)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,0,false,,,,,14')
  })

  it('should defer trace-root detection until bucketing requests it', () => {
    const equals = sinon.stub().returns(false)
    const span = { ...basicSpan, parent_id: { equals } }
    const key = new SpanAggKey(span)
    sinon.assert.notCalled(equals)
    assert.strictEqual(key.isTraceRoot, undefined)
    assert.strictEqual(
      key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,,,integration,,')
  })

  it('should use rpc.grpc.status_code OTel alias when grpc.status.code is absent', () => {
    const span = { ...basicSpan, meta: { ...basicSpan.meta, 'rpc.grpc.status_code': '2' }, metrics: {} }
    const key = new SpanAggKey(span)
    assert.strictEqual(key.rpcStatusCode, '2')
  })

  it('should use rpc.response.status_code OTel alias as last resort', () => {
    const meta = { ...basicSpan.meta, 'rpc.response.status_code': 'INVALID_ARGUMENT' }
    const span = { ...basicSpan, meta, metrics: {} }
    const key = new SpanAggKey(span)
    assert.strictEqual(key.rpcStatusCode, '3')
  })

  describe('peer tags', () => {
    const peerTagKeys = ['db.instance', 'out.host', 'peer.service']

    /**
     * @param {Record<string, string>} meta
     */
    function spanWith (meta) {
      return { ...basicSpan, meta: { ...basicSpan.meta, ...meta } }
    }

    for (const spanKind of ['client', 'producer', 'consumer', 'CLIENT']) {
      it(`should aggregate ${spanKind} spans on the sorted configured peer tags`, () => {
        const key = new SpanAggKey(spanWith({
          [SPAN_KIND]: spanKind,
          'peer.service': 'billing',
          'out.host': 'db.local',
          'db.system': 'postgres',
        }), peerTagKeys)

        assert.deepStrictEqual(key.peerTags, ['out.host:db.local', 'peer.service:billing'])
        assert.strictEqual(
          key.toString(),
          `basic-span,service-name,resource-name,span-type,200,false,,,integration,${spanKind},,` +
            'out.host:db.local\0peer.service:billing'
        )
      })
    }

    it('should split aggregations by peer tag values', () => {
      const first = new SpanAggKey(spanWith({ [SPAN_KIND]: 'client', 'out.host': 'a' }), peerTagKeys)
      const second = new SpanAggKey(spanWith({ [SPAN_KIND]: 'client', 'out.host': 'b' }), peerTagKeys)

      assert.notStrictEqual(first.toString(), second.toString())
    })

    it('should quantize IP addresses in peer tag values', () => {
      const key = new SpanAggKey(spanWith({
        [SPAN_KIND]: 'client',
        'out.host': '10.0.0.1:5432,10.0.0.2:5432,db.local',
      }), peerTagKeys)

      assert.deepStrictEqual(key.peerTags, ['out.host:blocked-ip-address:5432,db.local'])
    })

    it('should skip empty peer tag values', () => {
      const key = new SpanAggKey(spanWith({ [SPAN_KIND]: 'client', 'out.host': '' }), peerTagKeys)

      assert.deepStrictEqual(key.peerTags, [])
    })

    it('should not aggregate server spans on peer tags', () => {
      const key = new SpanAggKey(spanWith({ [SPAN_KIND]: 'server', 'out.host': 'db.local' }), peerTagKeys)

      assert.deepStrictEqual(key.peerTags, [])
      assert.strictEqual(
        key.toString(), 'basic-span,service-name,resource-name,span-type,200,false,,,integration,server,')
    })

    for (const spanKind of [undefined, 'internal']) {
      it(`should only aggregate ${spanKind ?? 'kindless'} spans of a service override on the base service`, () => {
        const meta = { '_dd.base_service': 'web', 'out.host': 'db.local' }
        if (spanKind) meta[SPAN_KIND] = spanKind

        assert.deepStrictEqual(new SpanAggKey(spanWith(meta), peerTagKeys).peerTags, ['_dd.base_service:web'])
        assert.deepStrictEqual(new SpanAggKey(spanWith({ ...meta, '_dd.base_service': '' }), peerTagKeys).peerTags, [])
      })
    }

    it('should skip peer tag keys that resolve to inherited properties of the span tags', () => {
      const key = new SpanAggKey(
        spanWith({ [SPAN_KIND]: 'client', 'peer.service': 'billing' }),
        ['constructor', '__proto__', 'hasOwnProperty', 'peer.service', 'toString']
      )

      assert.deepStrictEqual(key.peerTags, ['peer.service:billing'])
    })

    it('should not aggregate on peer tags without configured keys', () => {
      const key = new SpanAggKey(spanWith({ [SPAN_KIND]: 'client', 'out.host': 'db.local' }))

      assert.deepStrictEqual(key.peerTags, [])
      assert.deepStrictEqual(
        new SpanAggKey(spanWith({ '_dd.base_service': 'web' })).peerTags,
        []
      )
    })
  })
})

describe('SpanAggStats', () => {
  it('should record a basic span', () => {
    const aggKey = new SpanAggKey(basicSpan)
    const aggStats = new SpanAggStats(aggKey)
    aggStats.record(basicSpan)

    const okDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    const errorDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    okDistribution.accept(basicSpan.duration)

    assert.deepStrictEqual(aggStats.toJSON(), [{
      Name: aggKey.name,
      Type: aggKey.type,
      Resource: aggKey.resource,
      Service: aggKey.service,
      HTTPStatusCode: aggKey.statusCode,
      Synthetics: aggKey.synthetics,
      HTTPMethod: aggKey.method,
      HTTPEndpoint: aggKey.endpoint,
      srv_src: aggKey.srvSrc,
      SpanKind: aggKey.spanKind,

      GRPCStatusCode: aggKey.rpcStatusCode,
      PeerTags: aggKey.peerTags,
      Hits: 1,
      TopLevelHits: 0,
      Errors: 0,
      Duration: basicSpan.duration,
      OkSummary: okDistribution.toProto(),
      ErrorSummary: errorDistribution.toProto(),
    }])
  })

  it('should record a top-level span', () => {
    const aggKey = new SpanAggKey(topLevelSpan)
    const aggStats = new SpanAggStats(aggKey)
    aggStats.record(topLevelSpan)

    const okDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    const errorDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    okDistribution.accept(topLevelSpan.duration)

    assert.deepStrictEqual(aggStats.toJSON(), [{
      Name: aggKey.name,
      Type: aggKey.type,
      Resource: aggKey.resource,
      Service: aggKey.service,
      HTTPStatusCode: aggKey.statusCode,
      Synthetics: aggKey.synthetics,
      HTTPMethod: aggKey.method,
      HTTPEndpoint: aggKey.endpoint,
      srv_src: aggKey.srvSrc,
      SpanKind: aggKey.spanKind,

      GRPCStatusCode: aggKey.rpcStatusCode,
      PeerTags: aggKey.peerTags,
      Hits: 1,
      TopLevelHits: 1,
      Errors: 0,
      Duration: topLevelSpan.duration,
      OkSummary: okDistribution.toProto(),
      ErrorSummary: errorDistribution.toProto(),
    }])
  })

  it('should record an error span', () => {
    const aggKey = new SpanAggKey(errorSpan)
    const aggStats = new SpanAggStats(aggKey)
    aggStats.record(errorSpan)

    const okDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    const errorDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    errorDistribution.accept(errorSpan.duration)

    assert.deepStrictEqual(aggStats.toJSON(), [{
      Name: aggKey.name,
      Type: aggKey.type,
      Resource: aggKey.resource,
      Service: aggKey.service,
      HTTPStatusCode: aggKey.statusCode,
      Synthetics: aggKey.synthetics,
      HTTPMethod: aggKey.method,
      HTTPEndpoint: aggKey.endpoint,
      srv_src: aggKey.srvSrc,
      SpanKind: aggKey.spanKind,

      GRPCStatusCode: aggKey.rpcStatusCode,
      PeerTags: aggKey.peerTags,
      Hits: 1,
      TopLevelHits: 0,
      Errors: 1,
      Duration: errorSpan.duration,
      OkSummary: okDistribution.toProto(),
      ErrorSummary: errorDistribution.toProto(),
    }])
  })

  it('should not allocate sketches or emit rows before any span is recorded', () => {
    const aggStats = new SpanAggStats(new SpanAggKey(basicSpan))

    assert.strictEqual(aggStats.topLevelOkDistribution, undefined)
    assert.strictEqual(aggStats.topLevelErrorDistribution, undefined)
    assert.strictEqual(aggStats.nonTopLevelOkDistribution, undefined)
    assert.strictEqual(aggStats.nonTopLevelErrorDistribution, undefined)
    assert.deepStrictEqual(aggStats.toJSON(), [])
  })

  it('should lazily allocate only the active sketch for each span category and match empty proto bytes', () => {
    const emptyProto = new LogCollapsingLowestDenseDDSketch().toProto()
    const topLevelErrorSpan = {
      ...topLevelSpan,
      error: 1,
      duration: 5678,
    }
    const cases = [
      { span: topLevelSpan, active: 'topLevelOkDistribution', topLevel: true, error: false },
      { span: topLevelErrorSpan, active: 'topLevelErrorDistribution', topLevel: true, error: true },
      { span: basicSpan, active: 'nonTopLevelOkDistribution', topLevel: false, error: false },
      { span: errorSpan, active: 'nonTopLevelErrorDistribution', topLevel: false, error: true },
    ]
    const allFields = [
      'topLevelOkDistribution',
      'topLevelErrorDistribution',
      'nonTopLevelOkDistribution',
      'nonTopLevelErrorDistribution',
    ]

    for (const { span, active, topLevel, error } of cases) {
      const aggStats = new SpanAggStats(new SpanAggKey(span))
      aggStats.record(span)

      for (const field of allFields) {
        if (field === active) {
          assert.ok(aggStats[field] instanceof LogCollapsingLowestDenseDDSketch)
        } else {
          assert.strictEqual(aggStats[field], undefined)
        }
      }

      const expectedPopulated = new LogCollapsingLowestDenseDDSketch()
      expectedPopulated.accept(span.duration)
      const [row] = aggStats.toJSON()

      assert.strictEqual(row.Hits, 1)
      assert.strictEqual(row.TopLevelHits, topLevel ? 1 : 0)
      assert.strictEqual(row.Errors, error ? 1 : 0)
      assert.strictEqual(row.Duration, span.duration)
      assert.strictEqual(
        Buffer.compare(row.OkSummary, error ? emptyProto : expectedPopulated.toProto()),
        0
      )
      assert.strictEqual(
        Buffer.compare(row.ErrorSummary, error ? expectedPopulated.toProto() : emptyProto),
        0
      )
    }
  })

  it('should serialize mixed top-level and non-top-level ok and error spans with byte-for-byte parity', () => {
    const aggKey = new SpanAggKey(basicSpan)
    const aggStats = new SpanAggStats(aggKey)

    const tlOk = { ...basicSpan, duration: 1000, error: 0, metrics: { [TOP_LEVEL_KEY]: 1 } }
    const tlErr = { ...basicSpan, duration: 2500, error: 1, metrics: { [TOP_LEVEL_KEY]: 1 } }
    const nonTlOk = { ...basicSpan, duration: 4000, error: 0, metrics: { [MEASURED]: 1 } }
    const nonTlErr = { ...basicSpan, duration: 7500, error: 1, metrics: { [MEASURED]: 1 } }

    aggStats.record(tlOk)
    aggStats.record(tlErr)
    aggStats.record(nonTlOk)
    aggStats.record(nonTlErr)

    const expectedTlOk = new LogCollapsingLowestDenseDDSketch()
    expectedTlOk.accept(tlOk.duration)
    const expectedTlErr = new LogCollapsingLowestDenseDDSketch()
    expectedTlErr.accept(tlErr.duration)
    const expectedNonTlOk = new LogCollapsingLowestDenseDDSketch()
    expectedNonTlOk.accept(nonTlOk.duration)
    const expectedNonTlErr = new LogCollapsingLowestDenseDDSketch()
    expectedNonTlErr.accept(nonTlErr.duration)

    const rows = aggStats.toJSON()
    assert.strictEqual(rows.length, 2)

    assert.strictEqual(rows[0].Hits, 2)
    assert.strictEqual(rows[0].TopLevelHits, 2)
    assert.strictEqual(rows[0].Errors, 1)
    assert.strictEqual(rows[0].Duration, tlOk.duration + tlErr.duration)
    assert.deepStrictEqual(rows[0].OkSummary, expectedTlOk.toProto())
    assert.deepStrictEqual(rows[0].ErrorSummary, expectedTlErr.toProto())

    assert.strictEqual(rows[1].Hits, 2)
    assert.strictEqual(rows[1].TopLevelHits, 0)
    assert.strictEqual(rows[1].Errors, 1)
    assert.strictEqual(rows[1].Duration, nonTlOk.duration + nonTlErr.duration)
    assert.deepStrictEqual(rows[1].OkSummary, expectedNonTlOk.toProto())
    assert.deepStrictEqual(rows[1].ErrorSummary, expectedNonTlErr.toProto())
  })

  it('should reuse cached empty proto bytes when absent across top-level and non-top-level rows', () => {
    const aggStats = new SpanAggStats(new SpanAggKey(basicSpan))
    const tlOk = { ...basicSpan, duration: 1500, error: 0, metrics: { [TOP_LEVEL_KEY]: 1 } }
    const nonTlErr = { ...basicSpan, duration: 3500, error: 1, metrics: { [MEASURED]: 1 } }

    aggStats.record(tlOk)
    aggStats.record(nonTlErr)

    const emptyProto = new LogCollapsingLowestDenseDDSketch().toProto()
    const [topLevelRow, nonTopLevelRow] = aggStats.toJSON()

    assert.strictEqual(topLevelRow.ErrorSummary, nonTopLevelRow.OkSummary)
    assert.deepStrictEqual(topLevelRow.ErrorSummary, emptyProto)
    assert.deepStrictEqual(nonTopLevelRow.OkSummary, emptyProto)
  })
})

describe('SpanBuckets', () => {
  const buckets = new SpanBuckets()

  it('should start empty', () => {
    assert.strictEqual(buckets.size, 0)
  })

  it('should add a new entry when no matching span agg key is found', () => {
    const bucket = buckets.forSpan(basicSpan)
    assert.ok(bucket instanceof SpanAggStats)
    assert.strictEqual(buckets.size, 1)
    const [key, value] = Array.from(buckets.entries())[0]
    assert.strictEqual(key, (new SpanAggKey(basicSpan)).toString())
    assert.ok(value instanceof SpanAggStats)
  })

  it('should not add a new entry if matching span agg key is found', () => {
    buckets.forSpan(basicSpan)
    assert.strictEqual(buckets.size, 1)
  })

  it('should keep top-level and non-top-level distributions separate within one aggregation bucket', () => {
    const localBuckets = new SpanBuckets()
    const topLevelBasicSpan = {
      ...basicSpan,
      metrics: { ...basicSpan.metrics, [TOP_LEVEL_KEY]: 1 },
    }

    localBuckets.forSpan(basicSpan).record(basicSpan)
    localBuckets.forSpan(topLevelBasicSpan).record(topLevelBasicSpan)

    assert.strictEqual(localBuckets.size, 1)
    const stats = localBuckets.values().next().value
    assert.strictEqual(stats.nonTopLevelOkDistribution.count, 1)
    assert.strictEqual(stats.topLevelOkDistribution.count, 1)
  })

  it('should add a new entry when new span does not match existing agg keys', () => {
    buckets.forSpan(errorSpan)
    assert.strictEqual(buckets.size, 2)
  })

  it('should split trace roots only when requested by the OTLP exporter', () => {
    const rootIdEquals = sinon.stub().returns(true)
    const childIdEquals = sinon.stub().returns(false)
    const rootSpan = { ...basicSpan, parent_id: { equals: rootIdEquals } }
    const childSpan = { ...basicSpan, parent_id: { equals: childIdEquals } }
    const legacyBuckets = new SpanBuckets()
    const otlpBuckets = new SpanBuckets(true)

    legacyBuckets.forSpan(rootSpan)
    legacyBuckets.forSpan(childSpan)
    sinon.assert.notCalled(rootIdEquals)
    sinon.assert.notCalled(childIdEquals)

    otlpBuckets.forSpan(rootSpan)
    otlpBuckets.forSpan(childSpan)

    assert.strictEqual(legacyBuckets.size, 1)
    assert.strictEqual(legacyBuckets.values().next().value.aggKey.isTraceRoot, undefined)
    assert.strictEqual(otlpBuckets.size, 2)
    assert.deepStrictEqual([...otlpBuckets.values()].map(({ aggKey }) => aggKey.isTraceRoot), [true, false])
    sinon.assert.calledOnce(rootIdEquals)
    sinon.assert.calledOnce(childIdEquals)
  })

  it('should leave trace-root unknown when parent_id is missing or null', () => {
    for (const parentId of [undefined, null]) {
      const otlpBuckets = new SpanBuckets(true)

      otlpBuckets.forSpan({ ...basicSpan, parent_id: parentId })

      assert.strictEqual(otlpBuckets.values().next().value.aggKey.isTraceRoot, undefined)
    }
  })

  it('should produce identical bucket keys and SpanAggKey fields for 0, 1, 2, and 3 peer tags', () => {
    const peerTagKeys = ['peer.service', 'out.host', 'db.instance']
    const spans = [
      { ...basicSpan, meta: { ...basicSpan.meta, [SPAN_KIND]: 'client' } },
      { ...basicSpan, meta: { ...basicSpan.meta, [SPAN_KIND]: 'client', 'peer.service': 'billing' } },
      {
        ...basicSpan,
        meta: { ...basicSpan.meta, [SPAN_KIND]: 'client', 'peer.service': 'billing', 'out.host': 'db.local' },
      },
      {
        ...basicSpan,
        meta: {
          ...basicSpan.meta,
          [SPAN_KIND]: 'client',
          'peer.service': 'billing',
          'out.host': 'db.local',
          'db.instance': 'orders',
        },
      },
    ]

    const localBuckets = new SpanBuckets(false, 512)
    for (const span of spans) {
      const first = localBuckets.forSpan(span, peerTagKeys)
      const second = localBuckets.forSpan(span, peerTagKeys)
      assert.strictEqual(first, second)
      assert.ok(first.aggKey instanceof SpanAggKey)

      const expectedKey = new SpanAggKey(span, peerTagKeys)
      assert.deepStrictEqual(first.aggKey.peerTags, expectedKey.peerTags)
      assert.strictEqual(first.aggKey.peerTagsKey, expectedKey.peerTagsKey)
      assert.strictEqual(first.aggKey.toString(), expectedKey.toString())
      assert.strictEqual(localBuckets.get(expectedKey.toString()), first)
    }
    assert.strictEqual(localBuckets.size, spans.length)
  })
})

describe('SpanBuckets peer tags cardinality limit', () => {
  const peerTagKeys = ['peer.service']

  /**
   * @param {string} [peerService]
   */
  function clientSpan (peerService) {
    const meta = { ...basicSpan.meta, [SPAN_KIND]: 'client' }
    if (peerService !== undefined) meta['peer.service'] = peerService
    return { ...basicSpan, meta }
  }

  /**
   * @param {SpanBuckets} buckets
   */
  function peerTagsOf (buckets) {
    return [...buckets.values()].map(stats => stats.aggKey.peerTags)
  }

  it('should keep the first combinations up to the limit and collapse the rest', () => {
    const buckets = new SpanBuckets(false, 2)

    for (const peerService of ['a', 'b', 'c', 'a', 'd', 'b']) {
      buckets.forSpan(clientSpan(peerService), peerTagKeys).record(clientSpan(peerService))
    }

    assert.deepStrictEqual(peerTagsOf(buckets), [
      ['peer.service:a'],
      ['peer.service:b'],
      ['tracer_blocked_value'],
    ])
    const hits = [...buckets.values()].map(stats => stats.hits)
    assert.deepStrictEqual(hits, [2, 2, 2])
  })

  it('should not count spans without peer tags', () => {
    const buckets = new SpanBuckets(false, 1)

    buckets.forSpan(clientSpan(), peerTagKeys)
    buckets.forSpan({ ...basicSpan, meta: { ...basicSpan.meta, [SPAN_KIND]: 'server' } }, peerTagKeys)
    buckets.forSpan(clientSpan('a'), peerTagKeys)
    buckets.forSpan(clientSpan('b'), peerTagKeys)

    assert.deepStrictEqual(peerTagsOf(buckets), [[], [], ['peer.service:a'], ['tracer_blocked_value']])
  })

  it('should keep every combination without a limit', () => {
    const buckets = new SpanBuckets()

    buckets.forSpan(clientSpan('a'), peerTagKeys)
    buckets.forSpan(clientSpan('b'), peerTagKeys)

    assert.deepStrictEqual(peerTagsOf(buckets), [['peer.service:a'], ['peer.service:b']])
  })

  it('should apply the limit per time bucket', () => {
    const buckets = new TimeBuckets(false, 1)

    buckets.forTime(0).forSpan(clientSpan('a'), peerTagKeys)
    buckets.forTime(0).forSpan(clientSpan('b'), peerTagKeys)
    buckets.forTime(1).forSpan(clientSpan('b'), peerTagKeys)

    assert.deepStrictEqual(peerTagsOf(buckets.forTime(0)), [['peer.service:a'], ['tracer_blocked_value']])
    assert.deepStrictEqual(peerTagsOf(buckets.forTime(1)), [['peer.service:b']])
  })

  it('should collapse blocked peer tags separately per trace-root flag when includeTraceRoot is enabled', () => {
    const buckets = new SpanBuckets(true, 1)
    const rootId = { equals: () => true }
    const childId = { equals: () => false }

    buckets.forSpan({ ...clientSpan('a'), parent_id: rootId }, peerTagKeys)
    const blockedRoot1 = buckets.forSpan({ ...clientSpan('b'), parent_id: rootId }, peerTagKeys)
    const blockedRoot2 = buckets.forSpan({ ...clientSpan('c'), parent_id: rootId }, peerTagKeys)
    const blockedChild = buckets.forSpan({ ...clientSpan('d'), parent_id: childId }, peerTagKeys)

    assert.strictEqual(blockedRoot1, blockedRoot2)
    assert.notStrictEqual(blockedRoot1, blockedChild)
    assert.strictEqual(blockedRoot1.aggKey.isTraceRoot, true)
    assert.strictEqual(blockedChild.aggKey.isTraceRoot, false)
    assert.deepStrictEqual(peerTagsOf(buckets), [
      ['peer.service:a'],
      ['tracer_blocked_value'],
      ['tracer_blocked_value'],
    ])
  })
})

describe('TimeBuckets', () => {
  it('should acquire a span agg bucket for the given time', () => {
    const buckets = new TimeBuckets()
    assert.strictEqual(buckets.size, 0)
    const bucket = buckets.forTime(12345)
    assert.strictEqual(buckets.size, 1)
    assert.ok(bucket instanceof SpanBuckets)
  })
})

describe('SpanStatsProcessor', () => {
  let errorDistribution
  let okDistribution
  let processor
  const n = 100

  const config = {
    stats: {
      DD_TRACE_STATS_COMPUTATION_ENABLED: true,
      interval: 10,
    },
    hostname: '127.0.0.1',
    port: 8126,
    url: new URL('http://127.0.0.1:8126'),
    env: 'test',
    tags: { tag: 'some tag' },
    version: '1.0.0',
  }

  it('should construct', () => {
    processor = new SpanStatsProcessor(config)
    clearTimeout(processor.timer)

    assert.deepStrictEqual(SpanStatsExporter.lastCall.args[0], {
      hostname: config.hostname,
      port: config.port,
      url: config.url,
      tags: config.tags,
    })
    assert.strictEqual(processor.interval, config.stats.interval)
    assert.ok(processor.buckets instanceof TimeBuckets)
    assert.strictEqual(processor.hostname, '')
    assert.strictEqual(processor.enabled, config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED)
    assert.strictEqual(processor.env, config.env)
    assert.strictEqual(processor.version, config.version)
  })

  it('should construct a disabled instance', () => {
    const disabledConfig = { ...config, stats: { DD_TRACE_STATS_COMPUTATION_ENABLED: false, interval: 10 } }
    const processor = new SpanStatsProcessor(disabledConfig)

    assert.strictEqual(processor.enabled, false)
    assert.strictEqual(processor.timer, undefined)
  })

  it('should track span stats', () => {
    assert.strictEqual(processor.buckets.size, 0)
    for (let i = 0; i < n; i++) {
      processor.onSpanFinished(topLevelSpan)
    }
    assert.strictEqual(processor.buckets.size, 1)

    const timeBucket = processor.buckets.values().next().value
    assert.ok(timeBucket instanceof SpanBuckets)
    assert.strictEqual(timeBucket.size, 1)

    const spanBucket = timeBucket.forSpan(topLevelSpan)
    assert.strictEqual(timeBucket.size, 1)
    assert.ok(spanBucket instanceof SpanAggStats)

    okDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    errorDistribution = new LogCollapsingLowestDenseDDSketch(0.00775)
    for (let i = 0; i < n; i++) {
      okDistribution.accept(topLevelSpan.duration)
    }

    assert.deepStrictEqual(spanBucket.toJSON(), [{
      Name: 'top-level-span',
      Service: 'service-name',
      Resource: 'resource-name',
      Type: 'span-type',
      HTTPStatusCode: 200,
      Synthetics: false,
      HTTPMethod: '',
      HTTPEndpoint: '',
      srv_src: 'integration',
      SpanKind: '',
      GRPCStatusCode: '',
      PeerTags: [],
      Hits: n,
      TopLevelHits: n,
      Errors: 0,
      Duration: (topLevelSpan.duration) * n,
      OkSummary: okDistribution.toProto(),
      ErrorSummary: errorDistribution.toProto(),
    }])
  })

  it('should bucket by the formatted span start, not the missing startTime field', () => {
    const localProcessor = new SpanStatsProcessor(config)
    clearTimeout(localProcessor.timer)

    localProcessor.onSpanFinished(topLevelSpan)

    const bucketTime = localProcessor.buckets.keys().next().value
    assert.ok(Number.isFinite(bucketTime), `bucket time should be finite, got ${bucketTime}`)
    assert.strictEqual(bucketTime, 12340000000000)
  })

  it('should bucket spans by their containing interval boundary', () => {
    const localProcessor = new SpanStatsProcessor(config)
    clearTimeout(localProcessor.timer)

    const bucketSizeNs = config.stats.interval * 1e9
    // Last nanosecond of the first bucket and first nanosecond of the second.
    const lastInFirstBucket = { ...topLevelSpan, start: bucketSizeNs - topLevelSpan.duration - 1 }
    const firstInSecondBucket = { ...topLevelSpan, start: bucketSizeNs }

    localProcessor.onSpanFinished(lastInFirstBucket)
    localProcessor.onSpanFinished(firstInSecondBucket)

    const bucketTimes = [...localProcessor.buckets.keys()]
    assert.deepStrictEqual(bucketTimes, [0, bucketSizeNs])
  })

  it('should export on interval', () => {
    processor.onInterval()

    assert.deepStrictEqual(exporter.export.lastCall.args[0], {
      Hostname: '',
      Env: config.env,
      Version: config.version,
      Stats: [{
        Start: 12340000000000,
        Duration: 10000000000,
        Stats: [{
          Name: 'top-level-span',
          Service: 'service-name',
          Resource: 'resource-name',
          Type: 'span-type',
          HTTPStatusCode: 200,
          Synthetics: false,
          HTTPMethod: '',
          HTTPEndpoint: '',
          srv_src: 'integration',
          SpanKind: '',
          GRPCStatusCode: '',
          PeerTags: [],
          Hits: n,
          TopLevelHits: n,
          Errors: 0,
          Duration: (topLevelSpan.duration) * n,
          OkSummary: okDistribution.toProto(),
          ErrorSummary: errorDistribution.toProto(),
        }],
      }],
      Lang: 'javascript',
      TracerVersion: pkg.version,
      RuntimeID: config.tags['runtime-id'],
      Sequence: processor.sequence,
      ProcessTags: processTags.serialized,
    })
  })

  it('should export the current runtime ID after remote config replaces tags', () => {
    const config = getConfigFresh({ stats: true })
    const processor = new SpanStatsProcessor(config)
    clearTimeout(processor.timer)
    const originalTags = config.tags
    const originalRuntimeId = originalTags['runtime-id']

    processor.onInterval()
    assert.strictEqual(exporter.export.lastCall.args[0].RuntimeID, originalRuntimeId)

    config.setRemoteConfig({ DD_TAGS: 'team:backend' })
    assert.notStrictEqual(config.tags, originalTags)
    channel('datadog:identity:update').publish(config)
    processor.onInterval()

    assert.notStrictEqual(config.tags['runtime-id'], originalRuntimeId)
    assert.strictEqual(exporter.export.lastCall.args[0].RuntimeID, config.tags['runtime-id'])
  })

  it('should export on interval with default version', () => {
    const versionlessConfig = { ...config }
    delete versionlessConfig.version
    const processor = new SpanStatsProcessor(versionlessConfig)
    processor.onInterval()

    assert.deepStrictEqual(exporter.export.lastCall.args[0], {
      Hostname: '',
      Env: config.env,
      Version: version,
      Stats: [],
      Lang: 'javascript',
      TracerVersion: pkg.version,
      RuntimeID: versionlessConfig.tags['runtime-id'],
      Sequence: processor.sequence,
      ProcessTags: processTags.serialized,
    })
  })

  it('should export an empty hostname when reportHostname is disabled', () => {
    const config = getConfigFresh({ stats: true })
    assert.strictEqual(config.reportHostname, false)
    const processor = new SpanStatsProcessor(config)
    clearTimeout(processor.timer)
    processor.onInterval()

    assert.strictEqual(exporter.export.lastCall.args[0].Hostname, '')
  })

  it('should export the system hostname when reportHostname is enabled', () => {
    const processor = new SpanStatsProcessor(getConfigFresh({ stats: true, reportHostname: true }))
    clearTimeout(processor.timer)
    processor.onInterval()

    assert.strictEqual(exporter.export.lastCall.args[0].Hostname, hostname())
  })

  it('should clear buckets after each interval flush', () => {
    const p = new SpanStatsProcessor(config)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)

    assert.strictEqual(p.buckets.size, 1)
    p.onInterval()
    assert.strictEqual(p.buckets.size, 0)
  })

  it('creates and stores the injected otlp exporter', () => {
    const p = new SpanStatsProcessor(config, otlpExporter)
    clearTimeout(p.timer)
    assert.strictEqual(p.otlpExporter, otlpExporter)
  })

  it('should call OTLP exporter on interval when traceMetrics enabled', () => {
    otlpExporter.export.resetHistory()
    const p = new SpanStatsProcessor(config, otlpExporter)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)
    p.onInterval()

    assert.ok(otlpExporter.export.calledOnce)
    const [drained, bucketSizeNs] = otlpExporter.export.firstCall.args
    assert.strictEqual(drained.length, 1)
    assert.strictEqual(bucketSizeNs, p.bucketSizeNs)
  })

  it('should split OTLP trace roots when their attribute is exported', () => {
    const childSpan = { ...topLevelSpan, parent_id: { equals: () => false } }
    const processor = new SpanStatsProcessor(config, otlpExporter)
    clearTimeout(processor.timer)

    processor.onSpanFinished(topLevelSpan)
    processor.onSpanFinished(childSpan)

    assert.strictEqual(processor.buckets.values().next().value.size, 2)
  })

  it('should not call OTLP exporter on interval when drained is empty', () => {
    otlpExporter.export.resetHistory()
    const p = new SpanStatsProcessor(config, otlpExporter)
    clearTimeout(p.timer)
    p.onInterval()

    assert.ok(otlpExporter.export.notCalled)
  })

  it('should not call the legacy /v0.6/stats exporter when OTLP is enabled (mutual exclusion)', () => {
    exporter.export.resetHistory()
    otlpExporter.export.resetHistory()
    const p = new SpanStatsProcessor(config, otlpExporter)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)
    p.onInterval()

    assert.ok(exporter.export.notCalled)
    assert.ok(otlpExporter.export.calledOnce)
  })

  it('force flushes pending OTLP span statistics', () => {
    const exporter = {
      export: sinon.stub().callsFake((_drained, _bucketSizeNs, done) => done()),
      flush: sinon.stub().callsFake(done => done()),
    }
    const p = new SpanStatsProcessor(config, exporter)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)

    let flushed = false
    p.forceFlush(() => { flushed = true })

    assert.ok(exporter.export.calledOnce)
    assert.ok(exporter.flush.calledOnce)
    assert.ok(flushed)
    assert.strictEqual(p.buckets.size, 0)
  })

  it('snapshots prior OTLP exports before starting the boundary export', () => {
    let priorDone
    let exportDone
    const exporter = {
      flush: sinon.stub().callsFake(done => { priorDone = done }),
      export: sinon.stub().callsFake((_drained, _bucketSizeNs, done) => { exportDone = done }),
    }
    const p = new SpanStatsProcessor(config, exporter)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)
    const done = sinon.spy()

    p.forceFlush(done)

    sinon.assert.callOrder(exporter.flush, exporter.export)
    exportDone()
    sinon.assert.notCalled(done)
    priorDone()
    sinon.assert.calledOnce(done)
  })

  it('waits for a prior OTLP export when the boundary export throws', () => {
    let priorDone
    const exporter = {
      flush: sinon.stub().callsFake(done => { priorDone = done }),
      export: sinon.stub().throws(new Error('encode failed')),
    }
    const p = new SpanStatsProcessor(config, exporter)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)
    const done = sinon.spy()

    p.forceFlush(done)

    sinon.assert.notCalled(done)
    priorDone()
    sinon.assert.calledOnce(done)
  })

  it('force flushes pending agent span statistics', () => {
    exporter.export.resetHistory()
    exporter.flush.resetHistory()
    exporter.export.callsFake((_payload, done) => done())
    const p = new SpanStatsProcessor(config)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)

    let flushed = false
    p.forceFlush(() => { flushed = true })

    assert.ok(exporter.export.calledOnce)
    assert.ok(exporter.flush.notCalled)
    assert.ok(flushed)
    assert.strictEqual(p.buckets.size, 0)
    exporter.export.resetBehavior()
  })

  it('joins an in-flight agent span statistics export during force flush', () => {
    exporter.export.resetHistory()
    exporter.flush.resetHistory()
    const p = new SpanStatsProcessor(config)
    clearTimeout(p.timer)
    p.onSpanFinished(topLevelSpan)

    let flushDone
    exporter.export.callsFake((_payload, done) => { flushDone = done })
    let flushed = false
    p.forceFlush(() => { flushed = true })

    assert.ok(exporter.export.calledOnce)
    assert.ok(exporter.flush.notCalled)
    assert.strictEqual(flushed, false)
    flushDone()
    assert.strictEqual(flushed, true)
    exporter.export.resetBehavior()
  })

  it('should record spans when only OTLP is enabled', () => {
    otlpExporter.export.resetHistory()
    const p = new SpanStatsProcessor({
      stats: { DD_TRACE_STATS_COMPUTATION_ENABLED: false, interval: 10 },
      hostname: '127.0.0.1',
      port: 8126,
      url: new URL('http://127.0.0.1:8126'),
      env: 'test',
      tags: {},
    }, otlpExporter)
    clearTimeout(p.timer)

    p.onSpanFinished(topLevelSpan)
    assert.strictEqual(p.buckets.size, 1)
  })

  it('should respect measured: false on child spans with a span kind', () => {
    const tracerConfig = getConfigFresh({ service: 'service' })
    tracerConfig.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
    tracerConfig.url = undefined
    const tracer = new Tracer(tracerConfig)
    const stats = tracer._processor._stats
    clearInterval(stats.timer)
    sinon.stub(tracer._exporter, 'export')
    const exportStats = sinon.stub(stats.exporter, 'export')
    const kinds = ['client', 'consumer', 'producer', 'server']

    tracer.trace('root', {}, () => {
      for (const kind of kinds) {
        const tags = { [SPAN_KIND]: kind }
        tracer.trace(kind, { tags }, () => {})
        tracer.trace(`${kind}-unmeasured`, { tags, measured: false }, () => {})
      }
    })

    stats.onInterval()

    sinon.assert.calledOnce(exportStats)
    const { Stats: buckets } = exportStats.firstCall.args[0]
    const names = buckets.flatMap(bucket => bucket.Stats.map(stat => stat.Name)).sort()
    assert.deepStrictEqual(names, ['client', 'consumer', 'producer', 'root', 'server'])
  })

  it('should not record internal spans that are neither top-level nor measured', () => {
    const p = new SpanStatsProcessor(config)
    clearTimeout(p.timer)

    p.onSpanFinished({ ...basicSpan, meta: { ...basicSpan.meta, [SPAN_KIND]: 'internal' } })
    p.onSpanFinished(basicSpan)

    assert.strictEqual(p.buckets.size, 0)
  })

  describe('peer tags', () => {
    const clientSpan = {
      ...basicSpan,
      meta: { ...basicSpan.meta, [SPAN_KIND]: 'client', 'peer.service': 'billing' },
      metrics: { [MEASURED]: 1 },
    }

    beforeEach(() => {
      fetchAgentInfo.reset()
    })

    /**
     * @param {SpanStatsProcessor} p
     */
    function exportedPeerTags (p) {
      p.onInterval()
      return exporter.export.lastCall.args[0].Stats[0].Stats.map(stat => stat.PeerTags)
    }

    it('should read the peer tag keys from the Agent /info', () => {
      fetchAgentInfo.callsFake((url, callback) => callback(null, { peer_tags: ['peer.service'] }))

      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      sinon.assert.calledOnceWithExactly(fetchAgentInfo, config.url, sinon.match.func, {
        agent: sinon.match.instanceOf(http.Agent),
        retry: false,
      })

      p.onSpanFinished(clientSpan)
      assert.deepStrictEqual(exportedPeerTags(p), [['peer.service:billing']])
    })

    it('should aggregate without peer tags until the Agent /info answered', () => {
      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      p.onSpanFinished(clientSpan)
      fetchAgentInfo.lastCall.args[1](null, { peer_tags: ['peer.service'] })
      p.onSpanFinished(clientSpan)

      assert.deepStrictEqual(exportedPeerTags(p), [[], ['peer.service:billing']])
    })

    it('should start one /info request at a time', () => {
      fetchAgentInfo.callsFake(() => {})

      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      p.onInterval()
      p.onInterval()

      sinon.assert.calledOnce(fetchAgentInfo)
    })

    it('should retry reading /info on the next interval after a failure', () => {
      fetchAgentInfo.onFirstCall().callsFake((url, callback) => callback(new Error('unreachable')))
      fetchAgentInfo.onSecondCall().callsFake((url, callback) => callback(null, { peer_tags: ['peer.service'] }))

      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      p.onSpanFinished(clientSpan)

      assert.deepStrictEqual(exportedPeerTags(p), [[]])
      sinon.assert.calledTwice(fetchAgentInfo)

      p.onSpanFinished(clientSpan)
      assert.deepStrictEqual(exportedPeerTags(p), [['peer.service:billing']])
    })

    it('should ignore a malformed peer_tags field', () => {
      fetchAgentInfo.callsFake((url, callback) => callback(null, { peer_tags: 'peer.service' }))

      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      p.onSpanFinished(clientSpan)

      assert.deepStrictEqual(exportedPeerTags(p), [[]])
    })

    it('should read /info over its own connection, not the one shared by the exporters', () => {
      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)

      const { agent } = fetchAgentInfo.lastCall.args[2]
      assert.notStrictEqual(agent, sharedAgents.httpAgent)
      assert.notStrictEqual(agent, sharedAgents.httpsAgent)
      assert.strictEqual(agent.maxSockets, 1)
    })

    it('should not let the /info connection keep the process alive', () => {
      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      const { agent } = fetchAgentInfo.lastCall.args[2]

      const socket = { unref: sinon.spy() }
      const createConnection = sinon.stub(http.Agent.prototype, 'createConnection').returns(socket)
      const reuseSocket = sinon.stub(http.Agent.prototype, 'reuseSocket')
      try {
        assert.strictEqual(agent.createConnection({}), socket)
        agent.reuseSocket(socket, {})
      } finally {
        createConnection.restore()
        reuseSocket.restore()
      }

      sinon.assert.calledTwice(socket.unref)
    })

    it('should skip peer tag keys such as constructor that the span does not carry', () => {
      fetchAgentInfo.callsFake((url, callback) => callback(null, { peer_tags: ['constructor', 'peer.service'] }))

      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      p.onSpanFinished(clientSpan)

      assert.deepStrictEqual(exportedPeerTags(p), [['peer.service:billing']])
    })

    it('should collapse peer tags beyond 512 combinations per bucket', () => {
      fetchAgentInfo.callsFake((url, callback) => callback(null, { peer_tags: ['peer.service'] }))

      const p = new SpanStatsProcessor(config)
      clearTimeout(p.timer)
      for (let i = 0; i < 513; i++) {
        p.onSpanFinished({ ...clientSpan, meta: { ...clientSpan.meta, 'peer.service': `peer-${i}` } })
      }

      const peerTags = exportedPeerTags(p)
      assert.strictEqual(peerTags.length, 513)
      assert.deepStrictEqual(peerTags.filter(tags => tags[0] === 'tracer_blocked_value'), [['tracer_blocked_value']])
    })

    it('should not read /info without an Agent URL', () => {
      const p = new SpanStatsProcessor({ ...config, url: undefined })
      clearTimeout(p.timer)
      p.onInterval()
      p.onSpanFinished(clientSpan)

      sinon.assert.notCalled(fetchAgentInfo)
      assert.deepStrictEqual(exportedPeerTags(p), [[]])
    })

    it('should not read /info when agent stats are disabled', () => {
      const disabled = new SpanStatsProcessor({
        ...config,
        stats: { DD_TRACE_STATS_COMPUTATION_ENABLED: false, interval: 10 },
      })
      const otlp = new SpanStatsProcessor(config, otlpExporter)
      clearTimeout(otlp.timer)
      otlp.onInterval()

      assert.strictEqual(disabled.timer, undefined)
      sinon.assert.notCalled(fetchAgentInfo)
    })
  })
})
