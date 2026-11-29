'use strict'

const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const { channel } = require('dc-polyfill')

require('./setup/core')

const identityRefreshChannel = channel('datadog:identity:refresh')

describe('dogstatsd on a MicroVM identity refresh', () => {
  let clock
  let config
  let CustomMetrics
  let now
  let udp4

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    now = sinon.stub(performance, 'now').returns(0)
    udp4 = { send: sinon.stub().callsArgWith(5, null), on () {}, unref () {} }
    const udp6 = { send: sinon.stub(), on () {}, unref () {} }
    const dgram = { createSocket: type => (type === 'udp4' ? udp4 : udp6) }

    const load = proxyquire.noPreserveCache().noCallThru()
    CustomMetrics = load('../src/dogstatsd', {
      dgram,
      './flush': { registerTelemetryFlusher () {} },
      './serverless': { createServerlessDeliveryTracker () {} },
      './log': { debug () {}, error () {} },
    }).CustomMetrics

    config = {
      dogstatsd: { hostname: '127.0.0.1', port: 8125 },
      runtimeMetricsRuntimeId: true,
      tags: { 'runtime-id': 'same-id' },
    }
  })

  afterEach(() => {
    now.restore()
    clock.restore()
  })

  /**
   * @returns {string[]} Every line sent over UDP so far
   */
  function sentLines () {
    return udp4.send.args.flatMap(([buffer]) => buffer.toString().split('\n').filter(Boolean))
  }

  /**
   * @param {string[]} lines
   * @returns {Record<string, number>} Client telemetry values keyed by metric name and metrics_type tag
   */
  function telemetryValues (lines) {
    const values = {}
    for (const line of lines) {
      const match = /^datadog\.dogstatsd\.client\.([a-z_]+):(\d+)\|c\|#(.*)$/.exec(line)
      if (!match) continue
      const type = /(?:^|,)metrics_type:([a-z]+)/.exec(match[3])?.[1]
      values[type ? `${match[1]}:${type}` : match[1]] = Number(match[2])
    }
    return values
  }

  /**
   * @param {InstanceType<typeof CustomMetrics>} metrics
   * @param {string} prefix
   */
  function recordEveryType (metrics, prefix) {
    metrics.increment(`${prefix}.count`)
    metrics.gauge(`${prefix}.gauge`, 1)
    metrics.histogram(`${prefix}.histogram`, 1)
    metrics.distribution(`${prefix}.distribution`, 1)
  }

  describe('aggregated metrics', () => {
    it('does not send counters, gauges and histograms aggregated before the refresh', () => {
      const metrics = new CustomMetrics(config)
      metrics.increment('before.count')
      metrics.gauge('before.gauge', 1)
      metrics.histogram('before.histogram', 1)

      identityRefreshChannel.publish(config)
      metrics.increment('after.count')
      metrics.gauge('after.gauge', 2)
      metrics.flush()

      const names = sentLines().map(line => line.split(':')[0])
      assert.deepStrictEqual(names.sort(), ['after.count', 'after.gauge'])
    })

    it('sends every aggregated metric without a refresh', () => {
      const metrics = new CustomMetrics(config)
      metrics.increment('first.count')
      metrics.gauge('first.gauge', 1)
      metrics.histogram('first.histogram', 1)
      metrics.flush()

      const names = new Set(sentLines().map(line => line.split(':')[0].split('.').slice(0, 2).join('.')))
      assert.deepStrictEqual([...names].sort(), ['first.count', 'first.gauge', 'first.histogram'])
    })
  })

  describe('client telemetry', () => {
    /**
     * @param {boolean} refresh
     * @returns {Record<string, number>}
     */
    function telemetryAfterSentMetrics (refresh) {
      const metrics = new CustomMetrics(config)
      recordEveryType(metrics, 'before')
      metrics.flush()

      if (refresh) identityRefreshChannel.publish(config)

      const sent = udp4.send.callCount
      now.returns(10_000)
      metrics.flush()

      return telemetryValues(sentLines().slice(sent))
    }

    it('reports nothing sent, aggregated or counted before a refresh that keeps the tags', () => {
      const telemetry = telemetryAfterSentMetrics(true)

      assert.deepStrictEqual(telemetry, {
        metrics: 0,
        aggregated_context: 0,
        'metrics_by_type:count': 0,
        'metrics_by_type:gauge': 0,
        'metrics_by_type:distribution': 0,
        'metrics_by_type:histogram': 0,
        'aggregated_context_by_type:count': 0,
        'aggregated_context_by_type:gauge': 0,
        'aggregated_context_by_type:distribution': 0,
        'aggregated_context_by_type:histogram': 0,
        bytes_sent: 0,
        bytes_dropped: 0,
        packets_sent: 0,
        packets_dropped: 0,
      })
    })

    it('reports the metrics sent before the telemetry interval without a refresh', () => {
      const telemetry = telemetryAfterSentMetrics(false)

      assert.ok(telemetry.metrics > 0, `metrics: ${telemetry.metrics}`)
      assert.ok(telemetry.aggregated_context > 0, `aggregated_context: ${telemetry.aggregated_context}`)
      assert.ok(telemetry['metrics_by_type:distribution'] > 0)
      assert.ok(telemetry['aggregated_context_by_type:gauge'] > 0)
      assert.ok(telemetry.bytes_sent > 0, `bytes_sent: ${telemetry.bytes_sent}`)
      assert.ok(telemetry.packets_sent > 0, `packets_sent: ${telemetry.packets_sent}`)
    })

    /**
     * @param {boolean} refresh
     * @returns {Record<string, number>}
     */
    function telemetryAfterDroppedMetrics (refresh) {
      udp4.send.callsArgWith(5, new Error('send failed'))
      const metrics = new CustomMetrics(config)
      recordEveryType(metrics, 'before')
      metrics.flush()

      if (refresh) identityRefreshChannel.publish(config)

      const sent = udp4.send.callCount
      now.returns(10_000)
      metrics.flush()

      return telemetryValues(sentLines().slice(sent))
    }

    it('reports nothing dropped before a refresh that keeps the tags', () => {
      const telemetry = telemetryAfterDroppedMetrics(true)

      assert.strictEqual(telemetry.bytes_dropped, 0)
      assert.strictEqual(telemetry.packets_dropped, 0)
    })

    it('reports the metrics dropped before the telemetry interval without a refresh', () => {
      const telemetry = telemetryAfterDroppedMetrics(false)

      assert.ok(telemetry.bytes_dropped > 0, `bytes_dropped: ${telemetry.bytes_dropped}`)
      assert.ok(telemetry.packets_dropped > 0, `packets_dropped: ${telemetry.packets_dropped}`)
    })
  })
})
