'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { describe, it, beforeEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('./setup/core')
const id = require('../src/id')
const Span = require('../src/noop/span')

describe('NoopTracer', () => {
  let NoopTracer
  let tracer

  for (const [name, setup] of [
    ['a Jest worker', 'globalThis.jest = {}'],
    ['DD_TRACE_ENABLED=false', "process.env.DD_TRACE_ENABLED = 'false'"],
    ['OTEL_TRACES_EXPORTER=none', "process.env.OTEL_TRACES_EXPORTER = 'none'"],
    ['OTEL_SDK_DISABLED=true', "process.env.OTEL_SDK_DISABLED = 'true'"],
  ]) {
    it(`should not initialize shared tracing state with ${name}`, () => {
      const script = `
        const assert = require('node:assert/strict')
        const { channel } = require('dc-polyfill')
        delete process.env.DD_TRACE_ENABLED
        delete process.env.DD_AGENTLESS_ENABLED
        delete process.env._DD_APM_TRACING_AGENTLESS_ENABLED
        delete process.env.OTEL_TRACES_EXPORTER
        delete process.env.OTEL_SDK_DISABLED
        ${setup}
        const storagePath = ${JSON.stringify(require.resolve('../../datadog-core/src/storage'))}
        const identity = channel('datadog:identity:update')
        assert.strictEqual(identity.hasSubscribers, false)
        const tracer = require(${JSON.stringify(require.resolve('../../..'))})
        assert.strictEqual(Object.hasOwn(require.cache, storagePath), false, 'import loaded async storage')
        assert.strictEqual(identity.hasSubscribers, false)
        tracer.init()
        tracer.trace('test', span => {
          assert.match(span.context().toTraceId(), /^\\d+$/)
          span.finish()
        })
        assert.strictEqual(Object.hasOwn(require.cache, storagePath), false, 'no-op trace loaded async storage')
        assert.strictEqual(identity.hasSubscribers, false)
      `
      const result = spawnSync(process.execPath, ['--eval', script], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, NODE_OPTIONS: '' },
      })

      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, result.stderr)
    })
  }

  beforeEach(() => {
    NoopTracer = require('../src/noop/tracer')
    tracer = new NoopTracer()
  })

  describe('trace', () => {
    it('should provide a span and done function', () => {
      tracer.trace('test', {}, (span, done) => {
        assert.ok(span instanceof Span)
        assert.strictEqual(typeof done, 'function')
        done()
      })
    })

    it('should return the return value of the function', () => {
      const result = tracer.trace('test', {}, () => 'test')

      assert.strictEqual(result, 'test')
    })

    it('should provide recordException as a no-op', () => {
      tracer.trace('test', {}, span => {
        assert.strictEqual(typeof span.recordException, 'function')
        span.recordException(new Error('test'))
      })
    })
  })

  describe('wrap', () => {
    it('should return the function', () => {
      const fn = () => {}

      assert.strictEqual(tracer.wrap('test', {}, fn), fn)
    })
  })

  describe('startSpan', () => {
    it('should return a span with a valid context', () => {
      const span = tracer.startSpan()

      assert.strictEqual(typeof span.context().toTraceId, 'function')
      assert.match(span.context().toTraceId(), /^\d+$/)
      assert.strictEqual(typeof span.context().toSpanId, 'function')
      assert.match(span.context().toSpanId(), /^\d+$/)
    })

    it('should generate no ID before a context is used', () => {
      const generateId = sinon.spy(id)
      const Span = proxyquire('../src/noop/span', { '../id': generateId })
      const parent = tracer.startSpan().context()
      const span = new Span(tracer, parent)
      sinon.assert.notCalled(generateId)

      const context = span.context()

      sinon.assert.calledOnce(generateId)
      assert.strictEqual(context.toTraceId(), parent.toTraceId())
      assert.strictEqual(context._parentId, parent._spanId)
      assert.strictEqual(span.context(), context)
    })
  })
})
