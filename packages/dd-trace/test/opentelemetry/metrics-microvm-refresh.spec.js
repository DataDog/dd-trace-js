'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const http = require('node:http')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const { metrics } = require('@opentelemetry/api')
const { channel } = require('dc-polyfill')

require('../setup/core')
const { getConfigFresh } = require('../helpers/config')

const identityRefreshChannel = channel('datadog:identity:refresh')

describe('OpenTelemetry metrics on a MicroVM identity refresh', () => {
  let originalEnv
  let clock
  let requests

  beforeEach(() => {
    originalEnv = { ...process.env }
    clock = sinon.useFakeTimers()
    requests = []
    sinon.stub(http, 'request').callsFake((options, onResponse) => {
      const request = new EventEmitter()
      request.write = payload => requests.push(JSON.parse(payload))
      request.end = () => {
        const response = Object.assign(new EventEmitter(), { statusCode: 200 })
        onResponse(response)
        response.emit('end')
      }
      return request
    })
  })

  afterEach(() => {
    metrics.getMeterProvider().reader?.shutdown()
    metrics.disable()
    process.env = originalEnv
    sinon.restore()
  })

  function startMetrics () {
    process.env.DD_METRICS_OTEL_ENABLED = 'true'
    process.env.OTEL_METRIC_EXPORT_INTERVAL = '100'
    process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = 'http/json'

    const load = proxyquire.noPreserveCache()
    const { initializeOpenTelemetryMetrics } = load('../../src/opentelemetry/metrics', {})
    const config = getConfigFresh()
    initializeOpenTelemetryMetrics(config)
    return { config, meter: metrics.getMeter('app') }
  }

  /**
   * @param {string} name - Metric name
   * @returns {object[]} The metric as it appears in each export that carries it
   */
  function exportsOf (name) {
    return requests
      .flatMap(request => request.resourceMetrics)
      .flatMap(resource => resource.scopeMetrics)
      .flatMap(scope => scope.metrics)
      .filter(metric => metric.name === name)
  }

  /**
   * @param {string} name - Metric name
   * @returns {number[]} The first data point value in each export that carries it
   */
  function valuesOf (name) {
    return exportsOf(name).map(metric => metric.sum.dataPoints[0].asInt)
  }

  it('drops measurements queued before the refresh', () => {
    const { config, meter } = startMetrics()
    const counter = meter.createCounter('requests')
    counter.add(5)
    meter.createHistogram('duration').record(50)

    identityRefreshChannel.publish(config)
    counter.add(7)
    clock.tick(100)

    assert.deepEqual(valuesOf('requests'), [7])
    assert.deepEqual(exportsOf('duration'), [])
  })

  it('starts the clone Histogram from empty, not from what the snapshot exported', () => {
    const { config, meter } = startMetrics()
    const duration = meter.createHistogram('duration')
    duration.record(1000)
    clock.tick(100)

    identityRefreshChannel.publish(config)
    duration.record(50)
    clock.tick(100)

    const { max, count } = exportsOf('duration')[1].histogram.dataPoints[0]
    assert.deepEqual({ max, count: Number(count) }, { max: 50, count: 1 })
  })

  it('restarts a cumulative Counter in the clone', () => {
    process.env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE = 'cumulative'
    const { config, meter } = startMetrics()
    const requests = meter.createCounter('requests')
    requests.add(7)
    clock.tick(100)

    identityRefreshChannel.publish(config)
    requests.add(1)
    clock.tick(100)

    assert.deepEqual(valuesOf('requests'), [7, 1])
  })

  it('keeps the level of an UpDownCounter changed before the refresh', () => {
    const { config, meter } = startMetrics()
    const inFlight = meter.createUpDownCounter('in_flight')
    inFlight.add(5)

    identityRefreshChannel.publish(config)
    inFlight.add(-1)
    clock.tick(100)

    assert.deepEqual(valuesOf('in_flight'), [4])
  })
})
