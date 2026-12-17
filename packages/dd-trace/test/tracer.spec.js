'use strict'

const assert = require('node:assert/strict')
const { ServerResponse } = require('node:http')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const { assertObjectContains } = require('../../../integration-tests/helpers')
require('./setup/core')
const Tracer = require('../src/tracer')
const Span = require('../src/opentracing/span')
const TraceSourcePrioritySampler = require('../src/standalone/tracesource_priority_sampler')
const getConfig = require('../src/config')
const { AUTO_KEEP, AUTO_REJECT } = require('../../../ext/priority')
const tags = require('../../../ext/tags')
const {
  ERROR_MESSAGE,
  ERROR_TYPE,
  ERROR_STACK,
  ERROR_FULL_SERIALIZED,
  SAMPLING_PRIORITY_KEY,
} = require('../../dd-trace/src/constants')
const { getConfigFresh } = require('./helpers/config')

const SPAN_TYPE = tags.SPAN_TYPE
const RESOURCE_NAME = tags.RESOURCE_NAME
const SERVICE_NAME = tags.SERVICE_NAME
const EXPORT_SERVICE_NAME = 'service'
const BASE_SERVICE = tags.BASE_SERVICE

describe('Tracer', () => {
  let tracer
  let config

  beforeEach(() => {
    config = getConfig({ service: 'service' })

    tracer = new Tracer(config)
    tracer._exporter.setUrl = sinon.stub()
    tracer._exporter.export = sinon.stub()
    tracer._prioritySampler.configure = sinon.stub()
  })

  describe('configure', () => {
    it('should pass the sampling options to the priority sampler', () => {
      const env = 'test'
      const sampling = { DD_TRACE_SAMPLE_RATE: 0.5 }
      const options = { resource: { DD_ENV: env }, sampling, dataStreams: config.dataStreams }
      tracer.configure(options)
      sinon.assert.calledOnceWithExactly(tracer._prioritySampler.configure, env, sampling, options)
    })

    it('should use Agent sampling rates for the configured environment', () => {
      const config = getConfigFresh({ service: 'service', env: 'test' })
      const tracer = new Tracer(config)
      const exportSpans = sinon.stub(tracer._exporter, 'export')
      tracer._prioritySampler.update({ 'service:,env:': 1, 'service:service,env:test': 0 })
      tracer.startSpan('before reconfiguration').finish()
      tracer.configure(config)
      tracer.startSpan('after reconfiguration').finish()
      const priorities = exportSpans.args.map(([spans]) => spans[0].metrics[SAMPLING_PRIORITY_KEY])
      assert.deepStrictEqual(priorities, [AUTO_REJECT, AUTO_REJECT])
    })

    for (const [appsec, iast, firstPriority] of [
      [true, false, AUTO_KEEP],
      [false, true, AUTO_KEEP],
      [false, false, AUTO_REJECT],
    ]) {
      it(`should preserve standalone sampling with AppSec=${appsec} and IAST=${iast}`, () => {
        const clock = sinon.useFakeTimers()
        try {
          const options = {
            ...config,
            tracing: { ...config.tracing, DD_APM_TRACING_ENABLED: false },
            appsec: { DD_APPSEC_ENABLED: appsec },
            iast: { DD_IAST_ENABLED: iast },
          }
          const standaloneTracer = new Tracer(options, new TraceSourcePrioritySampler(options.resource.DD_ENV))
          const exportSpans = sinon.stub(standaloneTracer._exporter, 'export')
          standaloneTracer.configure(options)
          standaloneTracer.startSpan('first').finish()
          standaloneTracer.startSpan('second').finish()

          const priorities = exportSpans.args.map(([spans]) => spans[0].metrics[SAMPLING_PRIORITY_KEY])
          assert.deepStrictEqual(priorities, [firstPriority, AUTO_REJECT])
        } finally {
          clock.restore()
        }
      })
    }
  })

  describe('setUrl', () => {
    it('should pass the setUrl call to the exporter', () => {
      tracer.setUrl('http://example.com')
      sinon.assert.calledWith(tracer._exporter.setUrl, 'http://example.com')
    })
  })

  describe('flushAll', () => {
    let originalVercel
    let flushServerlessTelemetry
    let registerTelemetryFlusher

    beforeEach(() => {
      originalVercel = process.env.VERCEL
      process.env.VERCEL = '1'
      const serverless = proxyquire('../src/serverless', {})
      const flush = proxyquire('../src/flush', { './serverless': serverless })
      const VercelTracer = proxyquire('../src/tracer', {
        './flush': flush,
        './serverless': serverless,
      })
      tracer = new VercelTracer(config)
      tracer._exporter.setUrl = sinon.stub()
      tracer._exporter.export = sinon.stub()
      tracer._prioritySampler.configure = sinon.stub()
      flushServerlessTelemetry = flush.flushServerlessTelemetry
      registerTelemetryFlusher = flush.registerTelemetryFlusher
    })

    afterEach(() => {
      if (originalVercel === undefined) delete process.env.VERCEL
      else process.env.VERCEL = originalVercel
    })

    it('flushes registered telemetry pipelines with the configured trace exporter', () => {
      tracer._exporter.flush = sinon.stub().callsFake(done => done())
      const telemetryFlusher = sinon.stub().callsFake(done => done())
      const unregister = registerTelemetryFlusher(telemetryFlusher)
      let completed = false

      tracer.flushAll(() => { completed = true })

      sinon.assert.calledOnce(tracer._exporter.flush)
      sinon.assert.calledOnce(telemetryFlusher)
      assert.strictEqual(completed, true)
      unregister()
    })

    it('flushes post-trace telemetry after the trace exporter completes', () => {
      let traceDone
      tracer._exporter.flush = sinon.stub().callsFake(done => { traceDone = done })
      const runtimeMetricsFlusher = sinon.stub().callsFake(done => done())
      const unregister = registerTelemetryFlusher(runtimeMetricsFlusher, { afterTrace: true })
      const done = sinon.spy()

      tracer.flushAll(done)

      sinon.assert.notCalled(runtimeMetricsFlusher)
      traceDone()
      sinon.assert.calledOnce(runtimeMetricsFlusher)
      sinon.assert.calledOnce(done)
      unregister()
    })

    it('flushes registered telemetry pipelines without a trace exporter', () => {
      const telemetryFlusher = sinon.stub().callsFake(done => done())
      const unregister = registerTelemetryFlusher(telemetryFlusher)
      const done = sinon.spy()

      flushServerlessTelemetry(done)

      sinon.assert.calledOnce(telemetryFlusher)
      sinon.assert.calledOnce(done)
      unregister()
    })

    it('waits for callback flushers that return a synchronous status', () => {
      let flushDone
      const telemetryFlusher = sinon.stub().callsFake(done => {
        flushDone = done
        return false
      })
      const unregister = registerTelemetryFlusher(telemetryFlusher)
      const done = sinon.spy()

      try {
        flushServerlessTelemetry(done)

        sinon.assert.notCalled(done)
        flushDone()
        sinon.assert.calledOnce(done)
      } finally {
        unregister()
      }
    })

    it('bounds configured telemetry flushing', () => {
      const timeout = sinon.stub(global, 'setTimeout')
      const clearTimeout = sinon.stub(global, 'clearTimeout')
      const done = sinon.spy()
      const unregister = registerTelemetryFlusher(() => {})

      try {
        flushServerlessTelemetry(done, { timeout: 2_000 })

        sinon.assert.calledWith(timeout, sinon.match.func, 2_000)
        timeout.firstCall.args[0]()
        sinon.assert.calledOnce(done)
        sinon.assert.called(clearTimeout)
      } finally {
        unregister()
        timeout.restore()
        clearTimeout.restore()
      }
    })

    it('does not retain telemetry flushers outside a supported platform', () => {
      delete process.env.VERCEL
      const serverless = proxyquire('../src/serverless', {})
      const flush = proxyquire('../src/flush', { './serverless': serverless })
      const telemetryFlusher = sinon.stub()
      const unregister = flush.registerTelemetryFlusher(telemetryFlusher)

      flush.flushServerlessTelemetry(sinon.spy())

      sinon.assert.notCalled(telemetryFlusher)
      unregister()
    })
  })

  describe('trace', () => {
    it('should run the callback with a new span', () => {
      tracer.trace('name', {}, span => {
        assert.ok(span instanceof Span)
        assert.strictEqual(span.context()._name, 'name')
      })
    })

    it('should accept options', () => {
      const options = {
        service: 'service',
        resource: 'resource',
        type: 'type',
        tags: {
          foo: 'bar',
        },
      }

      tracer.trace('name', options, span => {
        assert.ok(span instanceof Span)
        assertObjectContains(span.context().getTags(), options.tags)
        assertObjectContains(span.context().getTags(), {
          [SERVICE_NAME]: 'service',
          [RESOURCE_NAME]: 'resource',
          [SPAN_TYPE]: 'type',
        })
      })
    })

    describe('_dd.base_service', () => {
      it('should be set when tracer.trace service mismatches configured service', () => {
        tracer.trace('name', { service: 'custom' }, () => {})
        const trace = tracer._exporter.export.getCall(0).args[0][0]
        assert.strictEqual(trace[EXPORT_SERVICE_NAME], 'custom')
        assert.strictEqual(trace.meta[BASE_SERVICE], 'service')
      })

      it('should not be set when tracer.trace service is not supplied', () => {
        tracer.trace('name', {}, () => {})
        const trace = tracer._exporter.export.getCall(0).args[0][0]
        assert.strictEqual(trace[EXPORT_SERVICE_NAME], 'service')
        assert.ok(!(BASE_SERVICE in trace.meta))
      })

      it('should not be set when tracer.trace service matched configured service', () => {
        tracer.trace('name', { service: 'service' }, () => {})
        const trace = tracer._exporter.export.getCall(0).args[0][0]
        assert.strictEqual(trace[EXPORT_SERVICE_NAME], 'service')
        assert.ok(!(BASE_SERVICE in trace.meta))
      })
    })

    it('should activate the span', () => {
      tracer.trace('name', {}, span => {
        assert.strictEqual(tracer.scope().active(), span)
      })
    })

    it('should start the span as a child of the active span', () => {
      const childOf = tracer.startSpan('parent')

      tracer.scope().activate(childOf, () => {
        tracer.trace('name', {}, span => {
          assert.strictEqual(span.context()._parentId.toString(10), childOf.context().toSpanId())
        })
      })
    })

    it('should allow overriding the parent span', () => {
      const root = tracer.startSpan('root')
      const childOf = tracer.startSpan('parent')

      tracer.scope().activate(root, () => {
        tracer.trace('name', { childOf }, span => {
          assert.strictEqual(span.context()._parentId.toString(10), childOf.context().toSpanId())
        })
      })
    })

    it('should return the value from the callback', () => {
      const result = tracer.trace('name', {}, span => 'test')

      assert.strictEqual(result, 'test')
    })

    it('should finish the span', () => {
      let span

      tracer.trace('name', {}, (_span) => {
        span = _span
        sinon.spy(span, 'finish')
      })

      sinon.assert.called(span.finish)
    })

    it('should handle exceptions', () => {
      let span
      let tags

      try {
        tracer.trace('name', {}, _span => {
          span = _span
          tags = span.context().getTags()
          sinon.spy(span, 'finish')
          throw new Error('boom')
        })
      } catch (e) {
        sinon.assert.called(span.finish)
        assertObjectContains(tags, {
          [ERROR_TYPE]: e.name,
          [ERROR_MESSAGE]: e.message,
          [ERROR_STACK]: e.stack,
        })
      }
    })

    it('should tag the class name of an error subclass without its own name', () => {
      class FooError extends Error {}
      let tags

      assert.throws(() => {
        tracer.trace('name', {}, span => {
          tags = span.context().getTags()
          throw new FooError('boom')
        })
      }, FooError)
      assert.strictEqual(tags[ERROR_TYPE], 'FooError')
    })

    it('should rethrow an error whose serialization throws and finish the span', () => {
      class UninspectableError extends Error {
        [inspect.custom] () {
          throw new Error('inspect failed')
        }
      }
      const error = new UninspectableError('boom')
      let span

      assert.throws(() => {
        tracer.trace('name', {}, _span => {
          span = _span
          sinon.spy(span, 'finish')
          throw error
        })
      }, error)

      sinon.assert.calledOnce(span.finish)
      const tags = span.context().getTags()
      assert.strictEqual(tags[ERROR_TYPE], 'UninspectableError')
      assert.strictEqual(tags[ERROR_MESSAGE], 'boom')
      assert.ok(!(ERROR_FULL_SERIALIZED in tags))
    })

    it('should skip error properties without a value', () => {
      const error = new Error('')
      error.name = null
      error.stack = undefined
      let span

      assert.throws(() => {
        tracer.trace('name', {}, _span => {
          span = _span
          throw error
        })
      }, error)

      const tags = span.context().getTags()
      assert.ok(!(ERROR_MESSAGE in tags))
      assert.ok(!(ERROR_TYPE in tags))
      assert.ok(!(ERROR_STACK in tags))
      assert.strictEqual(typeof tags[ERROR_FULL_SERIALIZED], 'string')
    })

    it('should rethrow a thrown non-error value and finish the span', () => {
      let span

      const reason = 'boom'

      assert.throws(() => {
        tracer.trace('name', {}, _span => {
          span = _span
          sinon.spy(span, 'finish')
          throw reason
        })
      }, error => error === reason)

      sinon.assert.calledOnce(span.finish)
      assert.strictEqual(span.context().getTag(ERROR_FULL_SERIALIZED), "'boom'")
    })

    describe('with a callback taking a callback', () => {
      for (const rejected of [false, true]) {
        it(`should preserve ${rejected ? 'rejected' : 'fulfilled'} thenables with explicit completion`, async () => {
          const error = new Error('boom')
          const promise = rejected ? Promise.reject(error) : Promise.resolve('value')
          const thenable = { then: promise.then.bind(promise) }
          const result = tracer.trace('name', {}, (_span, done) => {
            thenable.then(() => done(), error => done(error))
            return thenable
          })

          assert.strictEqual(result, thenable)
          if (rejected) {
            await assert.rejects(async () => result, error)
          } else {
            assert.strictEqual(await result, 'value')
          }
          sinon.assert.calledOnce(tracer._exporter.export)
          assert.strictEqual(tracer._exporter.export.firstCall.args[0][0].error, Number(rejected))
        })
      }

      it('should preserve the return value and wait for explicit completion after a promise settles', async () => {
        const promise = Promise.resolve('value')
        let complete

        const result = tracer.trace('name', {}, (_span, done) => {
          complete = done
          return promise
        })

        assert.strictEqual(result, promise)
        assert.strictEqual(await result, 'value')
        sinon.assert.notCalled(tracer._exporter.export)

        complete()

        sinon.assert.calledOnce(tracer._exporter.export)
      })

      it('should wait for the callback to be called before finishing the span', () => {
        let span
        let done

        tracer.trace('name', {}, (_span, _done) => {
          span = _span
          sinon.spy(span, 'finish')
          done = _done
        })

        sinon.assert.notCalled(span.finish)

        done()

        sinon.assert.called(span.finish)
      })

      it('should handle errors', () => {
        const error = new Error('boom')
        let span
        let tags
        let done

        tracer.trace('name', {}, (_span, _done) => {
          span = _span
          tags = span.context().getTags()
          sinon.spy(span, 'finish')
          done = _done
        })

        done(error)

        sinon.assert.called(span.finish)
        assertObjectContains(tags, {
          [ERROR_TYPE]: error.name,
          [ERROR_MESSAGE]: error.message,
          [ERROR_STACK]: error.stack,
        })
      })

      it('should finish the span when called with a non-error value', () => {
        let span
        let done

        tracer.trace('name', {}, (_span, _done) => {
          span = _span
          sinon.spy(span, 'finish')
          done = _done
        })

        done('boom')

        sinon.assert.calledOnce(span.finish)
        assert.strictEqual(span.context().getTag(ERROR_FULL_SERIALIZED), "'boom'")
      })
    })

    describe('with a callback returning a promise', () => {
      it('should wait for the promise to resolve before finishing the span', done => {
        const deferred = {}
        const promise = new Promise(resolve => {
          deferred.resolve = resolve
        })

        let span

        tracer
          .trace('name', {}, _span => {
            span = _span
            sinon.spy(span, 'finish')
            return promise
          })
          .then(() => {
            sinon.assert.called(span.finish)
            done()
          })
          .catch(done)

        sinon.assert.notCalled(span.finish)

        deferred.resolve()
      })

      it('should handle rejected promises', done => {
        let span
        let tags

        tracer
          .trace('name', {}, _span => {
            span = _span
            tags = span.context().getTags()
            sinon.spy(span, 'finish')
            return Promise.reject(new Error('boom'))
          })
          .catch(e => {
            sinon.assert.called(span.finish)
            assertObjectContains(tags, {
              [ERROR_TYPE]: e.name,
              [ERROR_MESSAGE]: e.message,
              [ERROR_STACK]: e.stack,
            })
            done()
          })
          .catch(done)
      })

      it('should reject with a non-error value and finish the span', async () => {
        const reason = 42
        let span

        await assert.rejects(tracer.trace('name', {}, _span => {
          span = _span
          sinon.spy(span, 'finish')
          return Promise.reject(reason)
        }), error => error === reason)

        sinon.assert.calledOnce(span.finish)
        assert.strictEqual(span.context().getTag(ERROR_FULL_SERIALIZED), '42')
      })

      it('should not serialize a rejection without a value', async () => {
        const noValue = () => {}
        let span

        await assert.rejects(tracer.trace('name', {}, _span => {
          span = _span
          sinon.spy(span, 'finish')
          return Promise.reject(noValue())
        }), error => error === undefined)

        sinon.assert.calledOnce(span.finish)
        assert.ok(!(ERROR_FULL_SERIALIZED in span.context().getTags()))
      })

      it('should preserve a false error tag on rejected promises', async () => {
        const error = new Error('boom')

        await assert.rejects(
          () => tracer.trace('name', {}, span => {
            span.setTag('error', false)
            return Promise.reject(error)
          }),
          { message: error.message }
        )

        const trace = tracer._exporter.export.getCall(0).args[0][0]
        assert.strictEqual(trace.error, 0)
        assert.strictEqual(trace.meta[ERROR_TYPE], error.name)
        assert.strictEqual(trace.meta[ERROR_MESSAGE], error.message)
        assert.strictEqual(trace.meta[ERROR_STACK], error.stack)
      })

      it('should not treat rejections as handled', done => {
        const err = new Error('boom')

        tracer
          .trace('name', {}, () => {
            return Promise.reject(err)
          })

        process.once('unhandledRejection', (received) => {
          assert.strictEqual(received, err)
          done()
        })
      })
    })
  })

  describe('getRumData', () => {
    beforeEach(() => {
      const now = Date.now()
      sinon.stub(Date, 'now').returns(now)
    })

    afterEach(() => {
      Date.now.restore()
    })

    it('should return an empty string when disabled', () => {
      tracer.trace('getRumData', {}, () => {
        assert.strictEqual(tracer.getRumData(), '')
      })
    })

    describe('when enabled', () => {
      let previousEnableGetRumData

      beforeEach(() => {
        previousEnableGetRumData = config.rum.DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED
        config.rum.DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED = true
        tracer = new Tracer(config)
        tracer._exporter.export = sinon.stub()
      })

      afterEach(() => {
        config.rum.DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED = previousEnableGetRumData
      })

      it('should return an empty string without an active span', () => {
        assert.strictEqual(tracer.getRumData(), '')
      })

      it('should return the active trace data', () => {
        tracer.trace('getRumData', {}, () => {
          const traceId = tracer.scope().active().context().toTraceId()
          const expected = `\
<meta name="dd-trace-id" content="${traceId}" />\
<meta name="dd-trace-time" content="${Date.now()}" />`

          assert.strictEqual(tracer.getRumData(), expected)
        })
      })

      it('should return an empty string after restoring the previous context', () => {
        tracer.trace('getRumData', {}, () => {})

        assert.strictEqual(tracer.scope().active(), null)
        assert.strictEqual(tracer.getRumData(), '')
      })
    })
  })

  describe('wrap', () => {
    it('should leave HTTP response completion to the caller', () => {
      const response = new ServerResponse({ method: 'GET' })
      let complete
      const callback = sinon.spy()
      const fn = tracer.wrap('name', {}, function (_error, _request, response, next) {
        complete = next
        response.end('value')
      })

      fn(undefined, {}, response, callback)

      sinon.assert.notCalled(tracer._exporter.export)
      assert.strictEqual(response.listenerCount('finish'), 0)
      assert.strictEqual(response.listenerCount('close'), 0)

      complete()

      sinon.assert.calledOnce(tracer._exporter.export)
      sinon.assert.calledOnce(callback)
    })

    it('should trace a synchronous terminal HTTP handler through an explicit adapter', () => {
      const response = new ServerResponse({ method: 'GET' })

      function handler (error, request, response, next) {
        return tracer.trace('name', {}, () => response.end(error.message))
      }

      const result = handler(new Error('boom'), {}, response, () => {})

      assert.strictEqual(result, response)
      assert.strictEqual(response.writableEnded, true)
      sinon.assert.calledOnce(tracer._exporter.export)
    })

    it('should preserve function-valued data through a trace adapter', async () => {
      class Value {}
      const receiver = { value: 'value' }

      async function original (Constructor) {
        assert.strictEqual(Constructor, Value)
        assert.strictEqual(this, receiver)
        return new Constructor()
      }

      function adapted (...args) {
        return tracer.trace('name', {}, () => original.apply(this, args))
      }

      assert.ok(await adapted.call(receiver, Value) instanceof Value)
      sinon.assert.calledOnce(tracer._exporter.export)
    })

    it('should wait for the final callback even after a returned promise settles', async () => {
      const promise = Promise.resolve('value')
      let complete
      const callback = sinon.spy()
      const fn = tracer.wrap('name', {}, done => {
        complete = done
        return promise
      })

      const result = fn(callback)

      assert.strictEqual(result, promise)
      assert.strictEqual(await result, 'value')
      sinon.assert.notCalled(tracer._exporter.export)

      complete()

      sinon.assert.calledOnce(tracer._exporter.export)
      sinon.assert.calledOnce(callback)
    })

    it('should return a new function that automatically calls tracer.trace()', () => {
      const it = {}
      const callback = sinon.spy(function (foo) {
        assert.notStrictEqual(tracer.scope().active(), null)
        assert.strictEqual(this, it)
        assert.strictEqual(foo, 'foo')

        return 'test'
      })
      const fn = tracer.wrap('name', {}, callback)

      sinon.spy(tracer, 'trace')

      const result = fn.call(it, 'foo')

      sinon.assert.called(callback)
      sinon.assert.calledWith(tracer.trace, 'name', {})
      assert.strictEqual(result, 'test')
    })

    it('should preserve the original function shape', () => {
      const property = Symbol('property')
      const descriptor = {
        configurable: false,
        enumerable: false,
        value: 'value',
        writable: false,
      }

      function callback (error, request, response, next) {
        return [error, request, response, next]
      }

      callback.custom = 'custom'
      Object.defineProperty(callback, property, descriptor)

      const fn = tracer.wrap('name', {}, callback)

      assert.strictEqual(fn.length, callback.length)
      assert.strictEqual(fn.name, callback.name)
      assert.strictEqual(fn.prototype, callback.prototype)
      assert.strictEqual(fn.custom, callback.custom)
      assert.deepStrictEqual(Object.getOwnPropertyDescriptor(fn, property), descriptor)
    })

    it('should wrap a frozen function', () => {
      const Callback = Object.freeze(function Callback (value) { return value })

      const WrappedCallback = tracer.wrap('name', {}, Callback)

      assert.strictEqual(WrappedCallback('value'), 'value')
      assert.strictEqual(WrappedCallback.length, Callback.length)
      assert.strictEqual(WrappedCallback.name, Callback.name)
      assert.strictEqual(WrappedCallback.prototype, Callback.prototype)
      assert.ok(new WrappedCallback() instanceof Callback)
    })

    it('should wrap a bound generator function', () => {
      const it = {}
      const callback = function * (value) {
        assert.strictEqual(this, it)
        yield value
      }.bind(it)

      const fn = tracer.wrap('name', {}, callback)

      assert.deepStrictEqual([...fn('value')], ['value'])
    })

    it('should reject a frozen class constructor', () => {
      const Callback = Object.freeze(class Callback {})

      assert.throws(() => tracer.wrap('name', {}, Callback), {
        name: 'TypeError',
        message: 'Target is a native class constructor and cannot be wrapped.',
      })
    })

    it('should preserve constructor behavior', () => {
      function Value (value) {
        this.value = value
      }

      const WrappedValue = tracer.wrap('name', {}, Value)
      const value = new WrappedValue('value')

      assert.ok(value instanceof Value)
      assert.ok(value instanceof WrappedValue)
      assert.strictEqual(value.value, 'value')
    })

    it('should wait for the callback to be called before finishing the span', done => {
      const fn = tracer.wrap('name', {}, sinon.spy(function (cb) {
        const span = tracer.scope().active()

        sinon.spy(span, 'finish')

        setImmediate(() => {
          sinon.assert.notCalled(span.finish)
        })

        setImmediate(() => cb())

        setImmediate(() => {
          sinon.assert.called(span.finish)
          done()
        })
      }))

      sinon.spy(tracer, 'trace')

      fn(() => {})
    })

    it('should handle rejected promises', done => {
      const fn = tracer.wrap('name', {}, (cb) => cb())
      const catchHandler = sinon.spy(({ message }) => assert.strictEqual(message, 'boom'))

      fn(() => Promise.reject(new Error('boom')))
        .catch(catchHandler)
        .then(() => sinon.assert.called(catchHandler))
        .then(() => done())
    })

    it('should preserve promise return values', async () => {
      const fn = tracer.wrap('name', {}, () => Promise.resolve('test'))

      assert.strictEqual(await fn(), 'test')
    })

    it('should preserve thrown errors', () => {
      const error = new Error('boom')
      const fn = tracer.wrap('name', {}, () => { throw error })

      assert.throws(() => fn(), value => value === error)
    })

    it('should accept an options object', () => {
      const options = { tags: { sometag: 'somevalue' } }

      const fn = tracer.wrap('name', options, function () {})

      sinon.spy(tracer, 'trace')

      fn('hello', 'goodbye')

      sinon.assert.calledWith(tracer.trace, 'name', {
        tags: { sometag: 'somevalue' },
      })
    })

    it('should accept an options function, invoked on every invocation of the wrapped function', () => {
      const it = {}

      let invocations = 0

      function options (foo, bar) {
        invocations++
        assert.strictEqual(this, it)
        assert.strictEqual(foo, 'hello')
        assert.strictEqual(bar, 'goodbye')
        return { tags: { sometag: 'somevalue', invocations } }
      }

      const fn = tracer.wrap('name', options, function () {})

      sinon.spy(tracer, 'trace')

      fn.call(it, 'hello', 'goodbye')

      sinon.assert.calledWith(tracer.trace, 'name', {
        tags: { sometag: 'somevalue', invocations: 1 },
      })

      fn.call(it, 'hello', 'goodbye')

      sinon.assert.calledWith(tracer.trace, 'name', {
        tags: { sometag: 'somevalue', invocations: 2 },
      })
    })
  })

  describe('service discovery warning', () => {
    const WARNING = 'Could not store tracer configuration for service discovery'
    const log = require('../src/log')
    let warnSpy
    let originalLogLevel
    let originalDebug

    beforeEach(() => {
      warnSpy = sinon.spy(console, 'warn')
      originalLogLevel = process.env.DD_TRACE_LOG_LEVEL
      originalDebug = process.env.DD_TRACE_DEBUG
      process.env.DD_TRACE_DEBUG = 'true'
    })

    afterEach(() => {
      warnSpy.restore()
      if (originalLogLevel === undefined) delete process.env.DD_TRACE_LOG_LEVEL
      else process.env.DD_TRACE_LOG_LEVEL = originalLogLevel
      if (originalDebug === undefined) delete process.env.DD_TRACE_DEBUG
      else process.env.DD_TRACE_DEBUG = originalDebug
      log.configure({})
    })

    function countWarningsAtLevel (level) {
      process.env.DD_TRACE_LOG_LEVEL = level
      log.configure({})
      const PatchedTracer = proxyquire('../src/tracer', {
        './tracer_metadata': () => undefined,
      })
      // eslint-disable-next-line no-new
      new PatchedTracer(getConfig({ service: 'service' }))
      return warnSpy.getCalls().filter(c => c.firstArg.includes(WARNING)).length
    }

    it('should not log the service discovery warning when log level is error', () => {
      assert.strictEqual(countWarningsAtLevel('error'), 0,
        'expected service discovery warning to be suppressed at log level error')
    })

    it('should log the service discovery warning when log level allows warnings', () => {
      assert.ok(countWarningsAtLevel('warn') >= 1,
        'expected service discovery warning to be emitted at log level warn')
    })
  })

  describe('MicroVM service discovery metadata', () => {
    it('should defer storing metadata while a MicroVM image is being built', () => {
      const storeConfig = sinon.stub()
      const PatchedTracer = proxyquire('../src/tracer', {
        './serverless': {
          IS_SERVERLESS: true,
        },
        './tracer_metadata': storeConfig,
      })

      // eslint-disable-next-line no-new
      new PatchedTracer(getConfig({ service: 'service' }))

      sinon.assert.notCalled(storeConfig)
    })
  })

  describe('Test Optimization service discovery metadata', () => {
    let originalOtelCtx

    beforeEach(() => {
      originalOtelCtx = process.env.DD_TRACE_OTEL_CTX_ENABLED
      delete process.env.DD_TRACE_OTEL_CTX_ENABLED
    })

    afterEach(() => {
      if (originalOtelCtx === undefined) delete process.env.DD_TRACE_OTEL_CTX_ENABLED
      else process.env.DD_TRACE_OTEL_CTX_ENABLED = originalOtelCtx
    })

    it('should skip storing service discovery metadata when Test Optimization is enabled', () => {
      process.env.DD_TRACE_OTEL_CTX_ENABLED = 'false'

      const storeConfig = sinon.stub()
      const freshGetConfig = proxyquire('../src/config', {})
      const PatchedTracer = proxyquire('../src/tracer', {
        './tracer_metadata': storeConfig,
      })

      // eslint-disable-next-line no-new
      new PatchedTracer(freshGetConfig({
        isCiVisibility: true,
        experimental: { exporter: 'playwright_worker' },
      }))

      sinon.assert.notCalled(storeConfig)
    })

    it('should store service discovery metadata when thread context is enabled under Test Optimization', () => {
      const storeConfig = sinon.stub().returns({})
      const freshGetConfig = proxyquire('../src/config', {})
      const PatchedTracer = proxyquire('../src/tracer', {
        './tracer_metadata': storeConfig,
      })

      process.env.DD_TRACE_OTEL_CTX_ENABLED = 'true'

      // eslint-disable-next-line no-new
      new PatchedTracer(freshGetConfig({
        isCiVisibility: true,
        experimental: { exporter: 'playwright_worker' },
      }))

      sinon.assert.calledOnce(storeConfig)
    })

    it('should store service discovery metadata for Agent-backed Test Optimization coordinators', () => {
      const storeConfig = sinon.stub().returns({})
      const freshGetConfig = proxyquire('../src/config', {})
      const PatchedTracer = proxyquire('../src/tracer', {
        './tracer_metadata': storeConfig,
      })

      // eslint-disable-next-line no-new
      new PatchedTracer(freshGetConfig({
        isCiVisibility: true,
        experimental: { exporter: 'agent_proxy' },
      }))

      sinon.assert.calledOnce(storeConfig)
    })

    it('should store service discovery metadata for regular APM tracer instances', () => {
      const storeConfig = sinon.stub().returns({})
      const freshGetConfig = proxyquire('../src/config', {})
      const PatchedTracer = proxyquire('../src/tracer', {
        './tracer_metadata': storeConfig,
      })

      // eslint-disable-next-line no-new
      new PatchedTracer(freshGetConfig({ service: 'service' }))

      sinon.assert.calledOnce(storeConfig)
    })
  })
})
