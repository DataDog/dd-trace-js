'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const { channel } = require('dc-polyfill')

require('./setup/core')
const { TOP_LEVEL_KEY } = require('../src/constants')

const load = proxyquire.noPreserveCache()
const identityRefreshChannel = channel('datadog:identity:refresh')

const config = {
  stats: { DD_TRACE_STATS_COMPUTATION_ENABLED: true, interval: 10 },
  hostname: '127.0.0.1',
  port: 8126,
  url: new URL('http://127.0.0.1:8126'),
  env: 'test',
  tags: { 'runtime-id': 'test-id' },
  version: '1.0.0',
}

/**
 * @param {string} name
 * @returns {object}
 */
function topLevelSpan (name) {
  return {
    start: 12_345 * 1e9,
    duration: 1234,
    error: 0,
    name,
    service: 'test-service',
    resource: name,
    type: 'web',
    meta: {},
    metrics: { [TOP_LEVEL_KEY]: 1 },
  }
}

describe('SpanStatsProcessor on a MicroVM identity refresh', () => {
  let clock
  let SpanStatsProcessor
  let statsExporter

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    statsExporter = { export: sinon.stub() }
    SpanStatsProcessor = load('../src/span_stats', {
      './exporters/span-stats': { SpanStatsExporter: sinon.stub().returns(statsExporter) },
    }).SpanStatsProcessor
  })

  afterEach(() => {
    clock.restore()
  })

  describe('with the agent stats exporter', () => {
    /**
     * @returns {string[]} Span names aggregated in the last export
     */
    function exportedNames () {
      return statsExporter.export.lastCall.args[0].Stats.flatMap(bucket => bucket.Stats.map(stats => stats.Name))
    }

    it('does not export stats aggregated before the refresh', () => {
      const processor = new SpanStatsProcessor(config)
      processor.onSpanFinished(topLevelSpan('before-refresh'))

      identityRefreshChannel.publish(config)
      clock.tick(10_000)

      sinon.assert.calledOnce(statsExporter.export)
      assert.deepStrictEqual(exportedNames(), [])
    })

    it('exports the stats aggregated after the refresh', () => {
      const processor = new SpanStatsProcessor(config)
      processor.onSpanFinished(topLevelSpan('before-refresh'))

      identityRefreshChannel.publish(config)
      processor.onSpanFinished(topLevelSpan('after-refresh'))
      clock.tick(10_000)

      assert.deepStrictEqual(exportedNames(), ['after-refresh'])
    })

    it('exports every aggregated span without a refresh', () => {
      const processor = new SpanStatsProcessor(config)
      processor.onSpanFinished(topLevelSpan('first'))
      processor.onSpanFinished(topLevelSpan('second'))
      clock.tick(10_000)

      assert.deepStrictEqual(exportedNames().sort(), ['first', 'second'])
    })
  })

  describe('with an OTLP stats exporter', () => {
    let otlpExporter

    beforeEach(() => {
      otlpExporter = { export: sinon.stub() }
    })

    /**
     * @returns {string[]} Span names in the last OTLP export
     */
    function exportedNames () {
      return otlpExporter.export.lastCall.args[0]
        .flatMap(({ bucket }) => [...bucket.values()].flatMap(stats => stats.toJSON().map(json => json.Name)))
    }

    it('does not export stats aggregated before the refresh', () => {
      const processor = new SpanStatsProcessor(config, otlpExporter)
      processor.onSpanFinished(topLevelSpan('before-refresh'))

      identityRefreshChannel.publish(config)
      processor.forceFlush()

      sinon.assert.notCalled(otlpExporter.export)
    })

    it('exports the stats aggregated after the refresh', () => {
      const processor = new SpanStatsProcessor(config, otlpExporter)
      processor.onSpanFinished(topLevelSpan('before-refresh'))

      identityRefreshChannel.publish(config)
      processor.onSpanFinished(topLevelSpan('after-refresh'))
      processor.forceFlush()

      assert.deepStrictEqual(exportedNames(), ['after-refresh'])
    })
  })
})
