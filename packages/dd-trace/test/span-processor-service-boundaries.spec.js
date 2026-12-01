'use strict'

const assert = require('node:assert/strict')

const { afterEach, before, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

require('./setup/core')

const { MEASURED } = require('../../../ext/tags')
const { TOP_LEVEL_KEY } = require('../src/constants')
const Tracer = require('../src/opentracing/tracer')
const { getConfigFresh } = require('./helpers/config')

for (const semanticsEnabled of [false, true]) {
  describe(`OTLP service-entry metrics with OTel semantics=${semanticsEnabled}`, () => {
    let tracer
    let stats
    let sendPayload

    before(() => require('../src/process-tags').initialize())

    beforeEach(() => {
      const config = getConfigFresh({ service: 'web', flushMinSpans: 1 })
      config.OTEL_TRACES_SPAN_METRICS_ENABLED = true
      config.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = 'http/json'
      config.DD_TRACE_OTEL_SEMANTICS_ENABLED = semanticsEnabled
      config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
      tracer = new Tracer(config)
      sinon.stub(tracer._exporter, 'export')
      stats = tracer._processor._stats
      clearTimeout(stats.timer)
      sendPayload = sinon.stub(stats.otlpExporter, 'sendPayload').callsFake((payload, done) => done({ code: 0 }))
    })

    afterEach(() => clearTimeout(stats.timer))

    function exportedPoints () {
      stats.forceFlush()
      return sendPayload.args.flatMap(([payload]) => {
        const { resourceMetrics } = JSON.parse(payload)
        const metrics = resourceMetrics.flatMap(resource => resource.scopeMetrics.flatMap(scope => scope.metrics))
        return metrics.flatMap(({ histogram }) => histogram.dataPoints.map(point => ({
          count: Number(point.count),
          attributes: Object.fromEntries(point.attributes.map(({ key, value }) => [key, Object.values(value)[0]])),
        })))
      })
    }

    function attributesFor (points, name) {
      const matching = points.filter(point => point.attributes['datadog.operation.name'] === name)
      assert.strictEqual(matching.length, 1, `expected one metric point for ${name}`)
      assert.strictEqual(matching[0].count, 1)
      return matching[0].attributes
    }

    it('counts service entries and measured children, filtering unmeasured same-service children', () => {
      const root = tracer.startSpan('root')
      tracer.startSpan('same', { childOf: root }).finish()
      tracer.startSpan('measured', { childOf: root, tags: { [MEASURED]: 1 } }).finish()
      tracer.startSpan('database', { childOf: root, tags: { service: 'postgres' } }).finish()
      root.finish()

      const points = exportedPoints()
      assert.strictEqual(points.length, 3)
      assert.strictEqual(attributesFor(points, 'root')['datadog.span.top_level'], true)
      assert.strictEqual(attributesFor(points, 'root')['datadog.is_trace_root'], true)
      assert.strictEqual(attributesFor(points, 'measured')['datadog.span.top_level'], false)
      const database = attributesFor(points, 'database')
      assert.strictEqual(database['datadog.span.top_level'], true)
      assert.strictEqual(database['datadog.is_trace_root'], false)
      assert.strictEqual(database['service.name'], 'postgres')
    })

    it('counts an unmeasured span with a remote parent as a service entry', () => {
      const remote = tracer.extract('http_headers', {
        'x-datadog-trace-id': '1234',
        'x-datadog-parent-id': '5678',
        'x-datadog-sampling-priority': '1',
      })
      assert.ok(remote)
      tracer.startSpan('remote-entry', { childOf: remote }).finish()

      const points = exportedPoints()
      assert.strictEqual(points.length, 1)
      const attributes = attributesFor(points, 'remote-entry')
      assert.strictEqual(attributes['datadog.span.top_level'], true)
      assert.strictEqual(attributes['datadog.is_trace_root'], false)
    })

    it('retains parent services for children finishing after a partial flush', () => {
      const root = tracer.startSpan('root')
      const same = tracer.startSpan('same', { childOf: root })
      const different = tracer.startSpan('different', { childOf: root, tags: { service: 'postgres' } })
      root.finish()
      same.finish()
      different.finish()

      const points = exportedPoints()
      assert.strictEqual(points.length, 2)
      assert.strictEqual(attributesFor(points, 'different')['datadog.span.top_level'], true)
    })

    it('retains parent services for children created after a partial flush', () => {
      const root = tracer.startSpan('root')
      const active = tracer.startSpan('active', { childOf: root })
      root.finish()
      tracer.startSpan('late-same', { childOf: root }).finish()
      tracer.startSpan('late-different', { childOf: root, tags: { service: 'postgres' } }).finish()
      active.finish()

      const points = exportedPoints()
      assert.strictEqual(points.length, 2)
      assert.strictEqual(attributesFor(points, 'late-different')['datadog.span.top_level'], true)
    })

    it('uses the final service of an active child after another span triggers a partial flush', () => {
      const root = tracer.startSpan('root')
      const child = tracer.startSpan('child', { childOf: root, tags: { service: 'postgres' } })
      tracer.startSpan('trigger', { childOf: root, tags: { [MEASURED]: 1 } }).finish()
      child.setTag('service.name', 'web')
      child.finish()
      root.finish()

      const points = exportedPoints()
      assert.strictEqual(points.length, 2)
      attributesFor(points, 'root')
      attributesFor(points, 'trigger')
    })

    it('does not tag active span contexts during a partial flush', () => {
      const root = tracer.startSpan('root')
      const child = tracer.startSpan('child', { childOf: root, tags: { service: 'postgres' } })
      tracer.startSpan('trigger', { childOf: root, tags: { [MEASURED]: 1 } }).finish()

      assert.strictEqual(child.context().getTag(TOP_LEVEL_KEY), undefined)
      child.finish()
      root.finish()
      assert.strictEqual(attributesFor(exportedPoints(), 'child')['datadog.span.top_level'], true)
    })

    it('preserves explicit top-level markers on same-service children', () => {
      const root = tracer.startSpan('root')
      tracer.startSpan('explicit', { childOf: root, tags: { [TOP_LEVEL_KEY]: 1 } }).finish()
      root.finish()

      const points = exportedPoints()
      assert.strictEqual(points.length, 2)
      assert.strictEqual(attributesFor(points, 'explicit')['datadog.span.top_level'], true)
    })

    for (const standalone of [false, true]) {
      it(`skips service tracking when span stats are inactive with standalone=${standalone}`, () => {
        const config = getConfigFresh({ service: 'web' })
        config.OTEL_TRACES_SPAN_METRICS_ENABLED = true
        config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = standalone
        config.appsec.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = standalone
        const inactiveTracer = new Tracer(config)
        const exportTrace = sinon.stub(inactiveTracer._exporter, 'export')
        const root = inactiveTracer.startSpan('root')
        const child = inactiveTracer.startSpan('database', { childOf: root, tags: { service: 'postgres' } })
        child.finish()
        root.finish()

        assert.strictEqual(inactiveTracer._processor._stats, undefined)
        sinon.assert.calledOnce(exportTrace)
        const database = exportTrace.firstCall.args[0].find(span => span.name === 'database')
        assert.ok(database)
        assert.strictEqual(database.metrics[TOP_LEVEL_KEY], undefined)
        assert.strictEqual(child.context().getTag(TOP_LEVEL_KEY), undefined)
      })
    }

    it('leaves the native-stats path unchanged when OTLP span metrics are disabled', () => {
      const config = getConfigFresh({ service: 'web' })
      config.OTEL_TRACES_SPAN_METRICS_ENABLED = false
      config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
      const nativeTracer = new Tracer(config)
      const nativeStats = nativeTracer._processor._stats
      clearTimeout(nativeStats.timer)
      sinon.stub(nativeTracer._exporter, 'export')
      const exportStats = sinon.stub(nativeStats.exporter, 'export')
      const root = nativeTracer.startSpan('root')
      nativeTracer.startSpan('database', { childOf: root, tags: { service: 'postgres' } }).finish()
      root.finish()
      nativeStats.forceFlush()

      sinon.assert.calledOnce(exportStats)
      const { Stats: buckets } = exportStats.firstCall.args[0]
      assert.deepStrictEqual(buckets.flatMap(bucket => bucket.Stats.map(stat => stat.Name)), ['root'])
    })
  })
}
