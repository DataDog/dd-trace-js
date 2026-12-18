'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const { DDSketch } = require('../../../../vendor/dist/@datadog/sketches-js')

require('../setup/core')

describe('metrics', () => {
  let metrics
  let sendData
  let now

  beforeEach(() => {
    now = Date.now()
    sinon.stub(Date, 'now').returns(now)

    sendData = sinon.stub()
    metrics = proxyquire('../../src/telemetry/metrics', {
      './send-data': {
        sendData,
      },
    })
  })

  afterEach(() => {
    Date.now.restore()
  })

  describe('NamespaceManager', () => {
    it('should export singleton manager', () => {
      assert.ok(metrics.manager instanceof metrics.NamespaceManager)
    })

    it('should defer loading sketch encoder until a distribution is used', () => {
      const Sketch = sinon.stub().returns({ accept: sinon.stub() })
      const loadSketchConstructor = sinon.stub().returns(Sketch)
      const sketchModule = {
        '@noCallThru': true,
      }
      Object.defineProperty(sketchModule, 'LogCollapsingLowestDenseDDSketch', {
        get: loadSketchConstructor,
      })

      const loadMetrics = proxyquire.noPreserveCache()
      const localMetrics = loadMetrics('../../src/telemetry/metrics', {
        './send-data': {
          sendData,
        },
        '../../../../vendor/dist/@datadog/sketches-js': sketchModule,
      })
      proxyquire.preserveCache()

      sinon.assert.notCalled(loadSketchConstructor)

      localMetrics.manager.namespace('test').count('metric').inc()
      sinon.assert.notCalled(loadSketchConstructor)

      localMetrics.manager.namespace('test').distribution('duration')
      sinon.assert.notCalled(loadSketchConstructor)

      localMetrics.manager.namespace('test').distribution('duration').track(42)
      sinon.assert.calledOnce(loadSketchConstructor)
      sinon.assert.calledOnce(Sketch)

      localMetrics.manager.namespace('test').distribution('other.duration').track(1)
      sinon.assert.calledOnce(loadSketchConstructor)
      sinon.assert.calledTwice(Sketch)
      sinon.assert.alwaysCalledWithExactly(Sketch, { relativeAccuracy: 1 / 129 })
    })

    it('should make namespaces', () => {
      const manager = new metrics.NamespaceManager()
      const ns = manager.namespace('test')
      assert.ok(ns instanceof metrics.Namespace)
      assert.strictEqual(ns.metrics.namespace, 'test')
    })

    it('should reuse namespace instances with the same name', () => {
      const manager = new metrics.NamespaceManager()
      const ns = manager.namespace('test')
      assert.strictEqual(manager.namespace('test'), ns)
    })

    it('should convert to json', () => {
      const manager = new metrics.NamespaceManager()

      const test1 = manager.namespace('test1')
      const test2 = manager.namespace('test2')

      test1.count('metric1', { bar: 'baz' }).inc()
      test2.count('metric2', { bux: 'bax' }).inc()

      assert.deepStrictEqual(manager.toJSON(), [
        {
          metrics: {
            namespace: 'test1',
            series: [
              {
                metric: 'metric1',
                points: [[now / 1e3, 1]],
                interval: undefined,
                type: 'count',
                tags: [
                  'bar:baz',
                ],
                common: true,
              },
            ],
          },
          sketches: undefined,
        },
        {
          metrics: {
            namespace: 'test2',
            series: [
              {
                metric: 'metric2',
                points: [[now / 1e3, 1]],
                interval: undefined,
                type: 'count',
                tags: [
                  'bux:bax',
                ],
                common: true,
              },
            ],
          },
          sketches: undefined,
        },
      ])
    })

    it('should send data', () => {
      const manager = new metrics.NamespaceManager()

      const test1 = manager.namespace('test1')
      const test2 = manager.namespace('test2')

      test1.count('metric1', { bar: 'baz' }).inc()
      test2.count('metric2', { bux: 'bax' }).inc()

      const config = {
        hostname: 'localhost',
        port: 12345,
        tags: {
          'runtime-id': 'abc123',
        },
      }
      const application = {
        language_name: 'nodejs',
        tracer_version: '1.2.3',
      }
      const host = {}

      manager.send(config, application, host)

      sinon.assert.calledWith(sendData, config, application, host, 'generate-metrics', {
        namespace: 'test1',
        series: [
          {
            metric: 'metric1',
            points: [[now / 1e3, 1]],
            interval: undefined,
            type: 'count',
            tags: [
              'bar:baz',
            ],
            common: true,
          },
        ],
      })
      sinon.assert.calledWith(sendData, config, application, host, 'generate-metrics', {
        namespace: 'test2',
        series: [
          {
            metric: 'metric2',
            points: [[now / 1e3, 1]],
            interval: undefined,
            type: 'count',
            tags: [
              'bux:bax',
            ],
            common: true,
          },
        ],
      })
    })

    it('should send sketches', () => {
      const manager = new metrics.NamespaceManager()

      manager.namespace('test').distribution('duration', { foo: 'bar' }).track(42)

      const config = {
        hostname: 'localhost',
        port: 12345,
        tags: {
          'runtime-id': 'abc123',
        },
      }
      const application = {
        language_name: 'nodejs',
        tracer_version: '1.2.3',
      }
      const host = {}

      manager.send(config, application, host)

      sinon.assert.calledOnce(sendData)
      assert.strictEqual(sendData.firstCall.args[3], 'sketches')

      const payload = sendData.firstCall.args[4]
      assert.strictEqual(payload.namespace, 'test')
      assert.strictEqual(payload.series.length, 1)

      const [series] = payload.series
      assert.strictEqual(series.metric, 'duration')
      assert.strictEqual(series.common, true)
      assert.deepStrictEqual(series.tags, ['foo:bar'])
      assert.strictEqual(typeof series.sketch_b64, 'string')

      const sketch = DDSketch.fromProto(Buffer.from(series.sketch_b64, 'base64'))
      assert.strictEqual(sketch.count, 1)
    })

    it('should not send empty metrics', () => {
      const manager = new metrics.NamespaceManager()

      const ns = manager.namespace('test')

      const metric = ns.count('metric', { bar: 'baz' })
      metric.inc()
      metric.reset()

      const config = {
        hostname: 'localhost',
        port: 12345,
        tags: {
          'runtime-id': 'abc123',
        },
      }
      const application = {
        language_name: 'nodejs',
        tracer_version: '1.2.3',
      }
      const host = {}

      manager.send(config, application, host)

      sinon.assert.notCalled(sendData)
    })

    it('should invoke the completion callback immediately when there are no metrics to send', () => {
      const manager = new metrics.NamespaceManager()
      const onDone = sinon.spy()

      manager.send({}, {}, {}, onDone)

      sinon.assert.notCalled(sendData)
      sinon.assert.calledOnceWithExactly(onDone)
    })

    it('should wait for all metric and sketch requests before invoking the completion callback', () => {
      const manager = new metrics.NamespaceManager()
      const ns = manager.namespace('civisibility')
      ns.count('test_session').inc()
      ns.distribution('endpoint_payload.requests_ms').track(42)

      const callbacks = []
      sendData.callsFake((_config, _application, _host, _reqType, _payload, cb) => {
        callbacks.push(cb)
      })
      const onDone = sinon.spy()

      manager.send({}, {}, {}, onDone)

      assert.strictEqual(callbacks.length, 2)
      sinon.assert.notCalled(onDone)

      callbacks[0](null, {})
      sinon.assert.notCalled(onDone)

      callbacks[1](null, {})
      sinon.assert.calledOnceWithExactly(onDone)
    })

    it('should invoke the completion callback once when requests complete synchronously', () => {
      const manager = new metrics.NamespaceManager()
      const ns = manager.namespace('civisibility')
      ns.count('test_session').inc()
      ns.distribution('endpoint_payload.requests_ms').track(42)

      sendData.callsFake((_config, _application, _host, _reqType, _payload, cb) => cb(null, {}))
      const onDone = sinon.spy()

      manager.send({}, {}, {}, onDone)

      sinon.assert.calledTwice(sendData)
      sinon.assert.calledOnceWithExactly(onDone)
    })
  })

  describe('Namespace', () => {
    it('should pass namespace name through to collections', () => {
      const ns = new metrics.Namespace('name')
      assert.strictEqual(ns.metrics.namespace, 'name')
      assert.strictEqual(ns.distributions.namespace, 'name')
    })

    it('should get count metric', () => {
      const ns = new metrics.Namespace('name')
      assert.ok(ns.count('name') instanceof metrics.CountMetric)
    })

    it('should get distribution metric', () => {
      const ns = new metrics.Namespace('name')
      assert.ok(ns.distribution('name') instanceof metrics.DistributionMetric)
    })

    it('should get gauge metric', () => {
      const ns = new metrics.Namespace('name')
      assert.ok(ns.gauge('name') instanceof metrics.GaugeMetric)
    })

    it('should get rate metric', () => {
      const ns = new metrics.Namespace('name')
      assert.ok(ns.rate('name') instanceof metrics.RateMetric)
    })

    it('should have unique metrics per unique tag set', () => {
      const ns = new metrics.Namespace('test')
      ns.count('foo', { bar: 'baz' }).inc()
      ns.count('foo', { bar: 'baz' }).inc() // not unique
      ns.count('foo', { bux: 'bax' }).inc()
      assert.strictEqual(ns.metrics.size, 2)
      assert.strictEqual(ns.distributions.size, 0)
      ns.distribution('foo', { bux: 'bax' }).track()
      assert.strictEqual(ns.distributions.size, 1)
    })

    it('should reset metrics', () => {
      const ns = new metrics.Namespace('test')
      const metric = ns.count('foo', { bar: 'baz' })
      metric.inc()

      metric.reset = sinon.spy(metric.reset)

      assert.strictEqual(metric.points.length, 1)
      ns.reset()
      assert.strictEqual(metric.points.length, 0)

      sinon.assert.called(metric.reset)
    })

    it('should convert to json', () => {
      const ns = new metrics.Namespace('test')
      ns.count('foo', { bar: 'baz' }).inc()
      ns.count('foo', { bux: 'bax' }).inc()

      assert.deepStrictEqual(ns.toJSON(), {
        metrics: {
          namespace: 'test',
          series: [
            {
              metric: 'foo',
              points: [[now / 1e3, 1]],
              interval: undefined,
              type: 'count',
              tags: [
                'bar:baz',
              ],
              common: true,
            },
            {
              metric: 'foo',
              points: [[now / 1e3, 1]],
              interval: undefined,
              type: 'count',
              tags: [
                'bux:bax',
              ],
              common: true,
            },
          ],
        },
        sketches: undefined,
      })
    })

    it('should skip empty metrics', () => {
      const ns = new metrics.Namespace('test')
      const metric = ns.count('foo', { bar: 'baz' })
      metric.inc()
      metric.reset()

      assert.deepStrictEqual(ns.toJSON(), {
        metrics: undefined,
        sketches: undefined,
      })
    })
  })

  describe('CountMetric', () => {
    it('should expose input data', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.count('name', {
        foo: 'bar',
        baz: 'buz',
      })

      assert.strictEqual(metric.type, 'count')
      const expected = {
        namespace: 'tracers',
        metric: 'name',
        tags: [
          'foo:bar',
          'baz:buz',
        ],
        common: true,
        points: [],
      }
      Object.setPrototypeOf(expected, Object.getPrototypeOf(metric))
      assert.deepStrictEqual(metric, expected)
    })

    it('should increment', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.count('name')

      metric.track = sinon.spy(metric.track)

      metric.inc()

      sinon.assert.called(metric.track)

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 1],
      ])

      metric.inc()

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 2],
      ])
    })

    it('should decrement', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.count('name')

      metric.inc()
      metric.inc()

      metric.track = sinon.spy(metric.track)

      metric.dec()

      sinon.assert.calledWith(metric.track, -1)

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 1],
      ])
    })

    it('should decrement with explicit arg', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.count('name')

      metric.inc(3)

      metric.track = sinon.spy(metric.track)

      metric.dec(2)

      sinon.assert.calledWith(metric.track, -2)

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 1],
      ])
    })

    it('should retain timestamp of first change', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.count('name')

      metric.inc()

      Date.now.restore()
      const newNow = Date.now()
      sinon.stub(Date, 'now').returns(newNow)

      metric.inc()

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 2],
      ])
    })

    it('should reset state', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.count('name')

      metric.inc()
      metric.reset()

      assert.deepStrictEqual(metric.points, [])
    })

    it('should convert to json', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.count('name', {
        foo: 'bar',
        baz: 'buz',
      })

      metric.inc()

      assert.deepStrictEqual(metric.toJSON(), {
        metric: 'name',
        points: [[now / 1e3, 1]],
        interval: undefined,
        type: 'count',
        tags: [
          'foo:bar',
          'baz:buz',
        ],
        common: true,
      })
    })
  })

  describe('DistributionMetric', () => {
    it('should expose input data', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.distribution('name', {
        foo: 'bar',
        baz: 'buz',
      })

      assert.strictEqual(metric.type, 'distribution')
      assert.strictEqual(metric.namespace, 'tracers')
      assert.strictEqual(metric.metric, 'name')
      assert.deepStrictEqual(metric.tags, [
        'foo:bar',
        'baz:buz',
      ])
      assert.strictEqual(metric.common, true)
      assert.deepStrictEqual(metric.points, [])
      assert.strictEqual(metric.pointCount, 0)
      assert.strictEqual(metric.hasPoints(), false)
    })

    it('should track', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.distribution('name')

      metric.track(100)
      metric.track(50)
      metric.track(300)

      assert.strictEqual(metric.pointCount, 3)
      assert.strictEqual(metric.hasPoints(), true)
      assert.strictEqual(metric.sketch.count, 3)
    })

    it('should track a value observed several times', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.distribution('name')

      metric.track(100, 4)
      metric.track(300)

      assert.strictEqual(metric.pointCount, 5)
      assert.strictEqual(metric.sketch.count, 5)
      assert.ok(Math.abs(metric.sketch.getValueAtQuantile(0.75) - 100) <= 1)
      assert.ok(Math.abs(metric.sketch.getValueAtQuantile(1) - 300) <= 3)
    })

    it('should ignore invalid values', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.distribution('name')

      metric.track('100')
      metric.track(Number.NaN)
      metric.track(Number.POSITIVE_INFINITY)

      assert.strictEqual(metric.pointCount, 0)
      assert.strictEqual(metric.hasPoints(), false)
      assert.strictEqual(metric.sketch, undefined)
    })

    it('should reset state without rebuilding the sketch', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.distribution('name')

      metric.track(1)
      metric.reset()

      assert.strictEqual(metric.pointCount, 0)
      assert.strictEqual(metric.hasPoints(), false)
      assert.strictEqual(metric.sketch, undefined)
    })

    it('should recreate the sketch lazily after reset', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.distribution('name')

      metric.track(1)
      const sketch = metric.sketch
      metric.reset()
      metric.track(2)

      assert.notStrictEqual(metric.sketch, sketch)
      assert.strictEqual(metric.sketch.count, 1)
      assert.strictEqual(metric.pointCount, 1)
      assert.strictEqual(metric.hasPoints(), true)
    })

    it('should convert to json', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.distribution('name', {
        foo: 'bar',
        baz: 'buz',
      })

      metric.track(123)
      metric.track(456)

      const json = metric.toJSON()
      const sketch = DDSketch.fromProto(Buffer.from(json.sketch_b64, 'base64'))

      assert.strictEqual(json.metric, 'name')
      assert.strictEqual(typeof json.sketch_b64, 'string')
      assert.strictEqual(json.common, true)
      assert.deepStrictEqual(json.tags, [
        'foo:bar',
        'baz:buz',
      ])
      assert.strictEqual(sketch.count, 2)
      assert.strictEqual(sketch.mapping.gamma, 1.015625)
    })
  })

  describe('GaugeMetric', () => {
    it('should expose input data', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.gauge('name', {
        foo: 'bar',
        baz: 'buz',
      })

      assert.strictEqual(metric.type, 'gauge')
      const expected = {
        namespace: 'tracers',
        metric: 'name',
        tags: [
          'foo:bar',
          'baz:buz',
        ],
        common: true,
        points: [],
      }
      Object.setPrototypeOf(expected, Object.getPrototypeOf(metric))
      assert.deepStrictEqual(metric, expected)
    })

    it('should mark', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.gauge('name')

      metric.track = sinon.spy(metric.track)

      metric.mark(1)

      sinon.assert.called(metric.track)

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 1],
      ])

      Date.now.restore()
      const newNow = Date.now()
      sinon.stub(Date, 'now').returns(newNow)

      metric.mark(2)

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 1],
        [newNow / 1e3, 2],
      ])
    })

    it('should reset state', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.gauge('name')

      metric.mark(1)
      metric.reset()

      assert.deepStrictEqual(metric.points, [])
    })

    it('should convert to json', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.gauge('name', {
        foo: 'bar',
        baz: 'buz',
      })

      metric.mark(1)

      Date.now.restore()
      const newNow = Date.now()
      sinon.stub(Date, 'now').returns(newNow)

      metric.mark(2)

      assert.deepStrictEqual(metric.toJSON(), {
        metric: 'name',
        points: [
          [now / 1e3, 1],
          [newNow / 1e3, 2],
        ],
        interval: undefined,
        type: 'gauge',
        tags: [
          'foo:bar',
          'baz:buz',
        ],
        common: true,
      })
    })
  })

  describe('RateMetric', () => {
    it('should expose input data', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.rate('name', 1000, {
        foo: 'bar',
        baz: 'buz',
      })

      assert.strictEqual(metric.type, 'rate')
      const expected = {
        namespace: 'tracers',
        metric: 'name',
        tags: [
          'foo:bar',
          'baz:buz',
        ],
        common: true,
        points: [],
        interval: 1000,
        rate: 0,
      }
      Object.setPrototypeOf(expected, Object.getPrototypeOf(metric))
      assert.deepStrictEqual(metric, expected)
    })

    it('should track', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.rate('name', 1000)

      metric.track(100)

      assert.deepStrictEqual(metric.points, [
        [now / 1e3, 0.1],
      ])
    })

    it('should reset state', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.rate('name', 1000)

      metric.track(1)
      metric.reset()

      assert.deepStrictEqual(metric.points, [])
    })

    it('should convert to json', () => {
      const ns = new metrics.Namespace('tracers')
      const metric = ns.rate('name', 1000, {
        foo: 'bar',
        baz: 'buz',
      })

      metric.track(123)

      assert.deepStrictEqual(metric.toJSON(), {
        metric: 'name',
        points: [
          [now / 1e3, 0.123],
        ],
        interval: 1000,
        type: 'rate',
        tags: [
          'foo:bar',
          'baz:buz',
        ],
        common: true,
      })
    })
  })
})
