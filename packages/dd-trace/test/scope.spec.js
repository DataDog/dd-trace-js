'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')

const { Span } = require('opentracing')
require('./setup/core')
const { isACFActive } = require('../../datadog-core/src/storage')
const Scope = require('../src/scope')

const execFileAsync = promisify(execFile)

describe('Scope', () => {
  let scope
  let span

  beforeEach(() => {
    scope = new Scope()
    span = new Span()
  })

  describe('active()', () => {
    it('should return null by default', () => {
      assert.strictEqual(scope.active(), null)
    })
  })

  describe('activate()', () => {
    it('should return the value returned by the callback', () => {
      assert.strictEqual(scope.activate(span, () => 'test'), 'test')
    })

    it('should preserve the surrounding scope', () => {
      assert.strictEqual(scope.active(), null)

      scope.activate(span, () => {})

      assert.strictEqual(scope.active(), null)
    })

    it('restores the span when an older resource disables an independent store', () => {
      const independent = new AsyncLocalStorage()
      independent.run('outer', () => {
        const older = new AsyncResource('before activation')
        scope.activate(span, () => older.runInAsyncScope(() => independent.disable()))
        older.emitDestroy()

        assert.strictEqual(scope.active(), null)
        assert.strictEqual(independent.getStore(), isACFActive ? 'outer' : undefined)
      })
    })

    it('should support an invalid callback', () => {
      scope.activate(span, 'invalid')
    })

    it('should activate the span on the current scope', () => {
      assert.strictEqual(scope.active(), null)

      scope.activate(span, () => {
        assert.strictEqual(scope.active(), span)
      })

      assert.strictEqual(scope.active(), null)
    })

    it('should persist through setTimeout', done => {
      scope.activate(span, () => {
        setTimeout(() => {
          assert.strictEqual(scope.active(), span)
          done()
        }, 0)
      })
    })

    it('should persist through setImmediate', done => {
      scope.activate(span, () => {
        setImmediate(() => {
          assert.strictEqual(scope.active(), span)
          done()
        }, 0)
      })
    })

    it('should persist through setInterval', done => {
      scope.activate(span, () => {
        let shouldReturn = false

        const timer = setInterval(() => {
          assert.strictEqual(scope.active(), span)

          if (shouldReturn) {
            clearInterval(timer)
            return done()
          }

          shouldReturn = true
        }, 0)
      })
    })

    it('should persist through process.nextTick', done => {
      scope.activate(span, () => {
        process.nextTick(() => {
          assert.strictEqual(scope.active(), span)
          done()
        }, 0)
      })
    })

    it('should persist through promises', () => {
      const promise = Promise.resolve()

      return scope.activate(span, () => {
        return promise.then(() => {
          assert.strictEqual(scope.active(), span)
        })
      })
    })

    it('should handle concurrency', done => {
      scope.activate(span, () => {
        setImmediate(() => {
          assert.strictEqual(scope.active(), span)
          done()
        })
      })

      scope.activate(span, () => {})
    })

    it('should handle errors', () => {
      const error = new Error('boom')

      sinon.spy(span, 'setTag')

      try {
        scope.activate(span, () => {
          throw error
        })
      } catch (e) {
        sinon.assert.calledWith(span.setTag, 'error', e)
      }
    })
  })

  describe('bind()', () => {
    describe('with a function', () => {
      it('should bind the function to the active span', () => {
        let fn = () => {
          assert.strictEqual(scope.active(), span)
        }

        scope.activate(span, () => {
          fn = scope.bind(fn)
        })

        fn()
      })

      it('should bind the function to the provided span', () => {
        let fn = () => {
          assert.strictEqual(scope.active(), span)
        }

        fn = scope.bind(fn, span)

        fn()
      })

      it('should keep the return value', () => {
        let fn = () => 'test'

        fn = scope.bind(fn)

        assert.strictEqual(fn(), 'test')
      })
    })

    describe('with an unsupported target', () => {
      it('should return the target', () => {
        assert.strictEqual(scope.bind('test', span), 'test')
      })
    })
  })
})

describe('scope retention', () => {
  const scenarios = {
    middleware: 'releases middleware ancestors while a retained resource can re-enter the leaf span',
    'plugin-enter': 'releases ancestors of directly entered plugin spans',
    'plugin-bind': 'releases ancestors of context-bound plugin spans',
    native: 'releases finished spans in a timer chain',
    root: 'releases finished spans in a timer chain with explicit roots',
    metadata: 'releases finished spans when their scopes carry metadata',
    rebind: 'releases finished spans when Data Streams replaces scope metadata',
    otel: 'releases finished OpenTelemetry spans in a timer chain',
    fetch: 'releases earlier fetch spans when a request carries its context into the next fetch',
    http: 'releases finished spans in an HTTP polling chain',
    'http-metadata': 'releases finished spans when an HTTP polling chain carries metadata',
    http2: 'releases finished spans in an HTTP/2 polling chain',
    'http2-metadata': 'releases finished spans when an HTTP/2 polling chain carries metadata',
    capture: 'preserves missing and empty creation scopes',
    live: 'preserves live metadata across scope reactivation',
    transitions: 'publishes scope entry and restoration for callbacks and errors',
    mixed: 'restores a native scope with Data Streams metadata after an OpenTelemetry callback',
  }

  for (const [scenario, description] of Object.entries(scenarios)) {
    it(description, async () => {
      const backendFlags = process.execArgv.filter(flag => flag.includes('async-context-frame'))
      await execFileAsync(process.execPath, [
        ...backendFlags, '--expose-gc', require.resolve('./fixtures/scope-retention'), scenario,
      ], {
        env: {
          ...process.env,
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
          DD_REMOTE_CONFIGURATION_ENABLED: 'false',
          DD_DATA_STREAMS_HTTP_ENABLED: 'false',
        },
      })
    })
  }
})
