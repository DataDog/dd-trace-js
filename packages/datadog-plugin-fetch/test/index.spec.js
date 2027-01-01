'use strict'

const assert = require('node:assert/strict')
const { channel } = require('node:diagnostics_channel')

const { afterEach, beforeEach, describe, it } = require('mocha')

const tags = require('../../../ext/tags')
const { storage } = require('../../datadog-core')
const { ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')
const agent = require('../../dd-trace/test/plugins/agent')
const { withNamingSchema } = require('../../dd-trace/test/setup/mocha')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const { rawExpectedSchema } = require('./naming')
const HTTP_REQUEST_HEADERS = tags.HTTP_REQUEST_HEADERS
const HTTP_RESPONSE_HEADERS = tags.HTTP_RESPONSE_HEADERS

const SERVICE_NAME = 'test'
const undiciMajor = Number.parseInt(process.versions.undici ?? '0', 10)

describe('Plugin', function () {
  this.timeout(0)

  let express
  let fetch
  let appListener

  describe('fetch', () => {
    function server (app, listener) {
      const server = require('http').createServer(app)
      server.listen(0, 'localhost', () => listener((/** @type {import('net').AddressInfo} */ (server.address())).port))
      return server
    }

    beforeEach(() => {
      appListener = null
    })

    afterEach(() => {
      if (appListener) {
        appListener.close()
      }
      return agent.close()
    })

    describe('with OTel semantics enabled', () => {
      beforeEach(() => {
        process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
        return agent.load('fetch')
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      afterEach(() => {
        delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
      })

      // fetch passes a URL object, whose query lives in `search` (not `path`);
      // url.full must still retain the (obfuscated) query under OTel semantics.
      it('retains the query string in url.full', done => {
        const app = express()
        app.get('/user', (req, res) => {
          res.status(200).send()
        })
        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            meta: {
              'span.kind': 'client',
              'http.request.method': 'GET',
              'url.full': `http://localhost:${port}/user?foo=bar`,
            },
            metrics: {
              'http.response.status_code': 200,
            },
          })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user?foo=bar`)
        })
      })
    })

    describe('without configuration', () => {
      beforeEach(() => {
        return agent.load('fetch')
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      withNamingSchema(
        () => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            fetch(`http://localhost:${port}/user`)
          })
        },
        rawExpectedSchema.client
      )

      it('should do automatic instrumentation', done => {
        const app = express()
        app.get('/user', (req, res) => {
          res.status(200).send()
        })
        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            service: SERVICE_NAME,
            type: 'http',
            resource: 'GET',
            meta: {
              'span.kind': 'client',
              'http.url': `http://localhost:${port}/user`,
              'http.method': 'GET',
              'http.status_code': '200',
              component: 'fetch',
              '_dd.integration': 'fetch',
              'out.host': 'localhost',
            },
          })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`)
        })
      })

      it('should support URL input', done => {
        const app = express()
        app.post('/user', (req, res) => {
          res.status(200).send()
        })
        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            service: SERVICE_NAME,
            type: 'http',
            resource: 'POST',
            meta: {
              'span.kind': 'client',
              'http.url': `http://localhost:${port}/user`,
              'http.method': 'POST',
              'http.status_code': '200',
              component: 'fetch',
              'out.host': 'localhost',
            },
          })
            .then(done)
            .catch(done)

          fetch(new URL(`http://localhost:${port}/user`), { method: 'POST' })
        })
      })

      it('should support Request input', done => {
        const app = express()
        app.get('/user', (req, res) => {
          res.status(200).send()
        })
        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            service: SERVICE_NAME,
            type: 'http',
            resource: 'GET',
            meta: {
              'span.kind': 'client',
              'http.url': `http://localhost:${port}/user`,
              'http.method': 'GET',
              'http.status_code': '200',
              component: 'fetch',
              'out.host': 'localhost',
            },
          })
            .then(done)
            .catch(done)

          fetch(new globalThis.Request(`http://localhost:${port}/user`))
        })
      })

      it('should return the response', done => {
        const app = express()
        app.get('/user', (req, res) => {
          res.status(200).send()
        })
        appListener = server(app, port => {
          fetch(new globalThis.Request(`http://localhost:${port}/user`))
            .then(res => {
              assert.strictEqual(res.status, 200)
              done()
            })
            .catch(done)
        })
      })

      it('should remove the query string from the URL', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            meta: {
              'http.status_code': '200',
              'http.url': `http://localhost:${port}/user`,
            },
          })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user?foo=bar`)
        })
      })

      it('should inject its parent span in the headers', done => {
        const app = express()

        app.get('/user', (req, res) => {
          assert.strictEqual(typeof req.get('x-datadog-trace-id'), 'string')
          assert.strictEqual(typeof req.get('x-datadog-parent-id'), 'string')

          res.status(200).send()
        })

        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            meta: {
              'http.status_code': '200',
            },
          })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user?foo=bar`)
        })
      })

      it('should inject its parent span in the existing headers', done => {
        const app = express()

        app.get('/user', (req, res) => {
          assert.strictEqual(typeof req.get('foo'), 'string')
          assert.strictEqual(typeof req.get('x-datadog-trace-id'), 'string')
          assert.strictEqual(typeof req.get('x-datadog-parent-id'), 'string')

          res.status(200).send()
        })

        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            meta: {
              'http.status_code': '200',
            },
          })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user?foo=bar`, { headers: { foo: 'bar' } })
        })
      })

      it('should handle connection errors', done => {
        let error

        agent
          .assertSomeTraces(traces => {
            assertObjectContains(traces[0][0].meta, {
              [ERROR_TYPE]: error.name,
              [ERROR_MESSAGE]: error.message || error.code,
              [ERROR_STACK]: error.stack,
              component: 'fetch',
            })
          })
          .then(done)
          .catch(done)

        fetch('http://localhost:7357/user').catch(err => {
          error = err
        })
      })

      it('should not record HTTP 5XX responses as errors by default', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(500).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 0)
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`)
        })
      })

      it('should record HTTP 4XX responses as errors by default', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(400).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 1)
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`)
        })
      })

      it('should not record aborted requests as errors', done => {
        const app = express()

        app.get('/user', (req, res) => {})

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 0)
              assert.ok(!('http.status_code' in traces[0][0].meta))
            })
            .then(done)
            .catch(done)

          const controller = new AbortController()

          fetch(`http://localhost:${port}/user`, {
            signal: controller.signal,
          }).catch(e => {})

          controller.abort()
        })
      })

      for (const [label, reason] of [
        ['a string reason', 'not needed'],
        ['an error reason', new Error('not needed')],
        ['a falsy reason', false],
      ]) {
        it(`should not record requests aborted with ${label} as errors`, async function () {
          // Undici 5 replaces string abort reasons with TypeError, so fetch itself loses the reason.
          if (undiciMajor < 6 && typeof reason === 'string') this.skip()
          // Undici 5 rejects with AbortError (not the falsy reason itself) for controller.abort(false).
          if (undiciMajor < 6 && reason === false) this.skip()

          const app = express()

          app.get('/user', (req, res) => {})

          const port = await new Promise(resolve => {
            appListener = server(app, resolve)
          })

          const controller = new AbortController()
          const traceReceived = agent.assertFirstTraceSpan(span => {
            assert.strictEqual(span.error, 0)
            assert.ok(!('http.status_code' in span.meta))
          })
          const request = fetch(`http://localhost:${port}/user`, {
            signal: controller.signal,
          }).then(() => {
            throw new Error('expected fetch to reject')
          }, (error) => error)

          controller.abort(reason)

          const [error] = await Promise.all([request, traceReceived])
          assert.strictEqual(error, reason)
        })
      }

      it('should record a deadline timeout as an error, not a cancellation', async () => {
        const app = express()

        app.get('/user', (req, res) => {
          // Never respond so the deadline expires before headers arrive.
        })

        const port = await new Promise(resolve => {
          appListener = server(app, resolve)
        })

        const traceReceived = agent.assertFirstTraceSpan(span => {
          assert.strictEqual(span.error, 1)
          assert.ok(span.meta[ERROR_TYPE], 'should tag the error type')
          assert.ok(span.meta[ERROR_MESSAGE], 'should tag the error message')
        })
        const request = fetch(`http://localhost:${port}/user`, {
          signal: AbortSignal.timeout(100),
        }).then(() => {
          throw new Error('expected fetch to reject')
        }, (error) => error)

        const [error] = await Promise.all([request, traceReceived])
        assert.strictEqual(error.name, 'TimeoutError')
      })

      it('should record when the request was aborted', done => {
        const app = express()

        app.get('/abort', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].service, SERVICE_NAME)
            })
            .then(done)
            .catch(done)

          const controller = new AbortController()

          fetch(`http://localhost:${port}/user`, {
            signal: controller.signal,
          }).catch(e => {})

          controller.abort()
        })
      })

      it('should abort an in-flight response body after garbage collection', async function () {
        if (typeof globalThis.gc !== 'function') this.skip()

        // Without the fix the read never settles, so fail fast instead of hanging.
        this.timeout(5000)

        const app = express()

        app.get('/stream', (req, res) => {
          res.write('chunk')
        })

        const port = await new Promise(resolve => {
          appListener = server(app, resolve)
        })

        const controller = new AbortController()
        const res = await fetch(`http://localhost:${port}/stream`, { signal: controller.signal })
        const reader = res.body.getReader()

        await reader.read()

        // The signal of the intermediate request must not be collected while the user's signal can still abort.
        for (let i = 0; i < 5; i++) {
          globalThis.gc()
          await new Promise(resolve => setImmediate(resolve))
        }

        const read = assert.rejects(reader.read(), { name: 'AbortError' })

        controller.abort()

        await read
      })

      for (const initType of ['object', 'Request', 'function']) {
        it(`should preserve body, headers and referrer policy with a signal in ${initType} init`, async () => {
          const app = express()
          const received = {}

          app.post('/echo', express.text(), (req, res) => {
            received.body = req.body
            received.traceparent = req.headers.traceparent
            received.referrer = req.headers.referer
            received.contentType = req.headers['content-type']
            res.status(200).send()
          })

          const port = await new Promise(resolve => {
            appListener = server(app, resolve)
          })

          const controller = new AbortController()
          const origin = `http://localhost:${port}/`
          const referrer = `${origin}source?foo=bar`
          const url = `${origin}echo`
          const options = {
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'payload',
            signal: controller.signal,
            referrer,
            referrerPolicy: 'origin',
          }
          const init = initType === 'Request'
            ? new globalThis.Request(url, options)
            : initType === 'function' ? Object.assign(() => {}, options) : options
          Object.freeze(init)

          const [res] = await Promise.all([
            fetch(url, init),
            agent.assertFirstTraceSpan({
              resource: 'POST',
              meta: { component: 'fetch', 'http.status_code': '200' },
            }),
          ])

          assert.strictEqual(received.referrer, origin)
          assert.strictEqual(res.status, 200)
          assert.strictEqual(received.body, 'payload')
          assert.strictEqual(received.contentType, 'text/plain')
          assert.match(received.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/)
        })
      }

      it('should preserve validation of primitive init', async () => {
        await assert.rejects(fetch('http://localhost/', 1), { name: 'TypeError' })
      })

      it('should reject with AbortError when the signal is already aborted', async () => {
        const app = express()

        app.get('/user', (req, res) => res.status(200).send())

        const port = await new Promise(resolve => {
          appListener = server(app, resolve)
        })

        await assert.rejects(
          fetch(`http://localhost:${port}/user`, { signal: AbortSignal.abort() }),
          { name: 'AbortError' }
        )
      })

      it('should skip requests marked as noop', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertNoTraces(() => {
              throw new Error('Noop request was traced.')
            }, { timeoutMs: 100 })
            .then(done, done)

          const store = storage('legacy').getStore()

          storage('legacy').enterWith({ noop: true })

          fetch(`http://localhost:${port}/user`).catch(() => {})

          storage('legacy').enterWith(store)
        })
      })
    })

    describe('with service configuration', () => {
      let config

      beforeEach(() => {
        config = {
          service: 'custom',
        }

        return agent.load('fetch', config)
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      it('should be configured with the correct values', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].service, 'custom')
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`).catch(() => {})
        })
      })
    })

    describe('with validateStatus configuration', () => {
      let config

      beforeEach(() => {
        config = {
          validateStatus: status => status < 500,
        }

        return agent.load('fetch', config)
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      it('should use the supplied function to decide if a response is an error', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(500).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 1)
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`).catch(() => {})
        })
      })
    })

    describe('with splitByDomain configuration', () => {
      let config

      beforeEach(() => {
        config = {
          splitByDomain: true,
        }

        return agent.load('fetch', config)
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      it('should use the remote endpoint as the service name', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].service, `localhost:${port}`)
              assert.strictEqual(traces[0][0].meta['_dd.svc_src'], 'opt.split_by_domain')
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`).catch(() => {})
        })
      })
    })

    describe('with headers configuration', () => {
      let config

      beforeEach(() => {
        config = {
          // `Headers.get()` throws for the last two names, which are not HTTP tokens.
          headers: ['x-baz', 'x-foo', 'set-cookie', 'bad header', ':empty.name'],
        }

        return agent.load('fetch', config)
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      it('should add tags for the configured headers', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.setHeader('x-foo', 'bar')
          res.setHeader('set-cookie', ['a=1', 'b=2'])
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              const meta = traces[0][0].meta

              assert.strictEqual(meta[`${HTTP_REQUEST_HEADERS}.x-baz`], 'qux')
              assert.strictEqual(meta[`${HTTP_RESPONSE_HEADERS}.x-foo`], 'bar')
              assert.strictEqual(meta[`${HTTP_RESPONSE_HEADERS}.set-cookie`], 'a=1,b=2')
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`, {
            headers: {
              'x-baz': 'qux',
            },
          }).catch(() => {})
        })
      })

      it('should keep tracing requests when configured header names are not HTTP tokens', async () => {
        const app = express()

        app.get('/user', (req, res) => {
          res.setHeader('x-foo', 'bar')
          res.status(200).send()
        })

        const port = await new Promise(resolve => {
          appListener = server(app, resolve)
        })

        // A throw while tagging would leave the first span open and disable the plugin for the second request.
        for (let i = 0; i < 2; i++) {
          await Promise.all([
            fetch(`http://localhost:${port}/user`),
            agent.assertFirstTraceSpan({
              meta: {
                component: 'fetch',
                [`${HTTP_RESPONSE_HEADERS}.x-foo`]: 'bar',
              },
            }),
          ])
        }
      })
    })

    describe('with hooks configuration', () => {
      let config

      beforeEach(() => {
        config = {
          hooks: {
            request: (span, req, res) => {
              span.setTag('foo', '/foo')
              span.setTag('service.name', 'override')
            },
          },
        }

        return agent.load('fetch', config)
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      it('should run the request hook before the span is finished', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta.foo, '/foo')
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`).catch(() => {})
        })
      })

      it('should have manual stamp when doing an override through config hook', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['_dd.svc_src'], 'm')
            })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`).catch(() => {})
        })
      })
    })

    describe('response body lifecycle', () => {
      let finished
      let finishResponse
      let onFinish

      beforeEach(() => {
        finished = false
        finishResponse = undefined
        onFinish = undefined

        return agent.load('fetch', {
          hooks: {
            /**
             * @param {import('../../..').Span} span
             * @param {import('node:http').IncomingMessage} req
             * @param {import('node:http').ServerResponse} res
             */
            request (span, req, res) {
              finished = true
              finishResponse = res
              onFinish?.()
            },
          },
        })
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      async function listen (app) {
        const port = await new Promise(resolve => {
          appListener = server(app, resolve)
        })

        return `http://localhost:${port}`
      }

      function waitForFinish () {
        return new Promise(resolve => { onFinish = resolve })
      }

      async function forceGarbageCollection () {
        // WeakRef.deref() keeps its target alive for the rest of the current job, so collect without dereferencing
        // and yield between collections.
        for (let i = 0; i < 5; i++) {
          globalThis.gc()
          await new Promise(resolve => setImmediate(resolve))
        }
      }

      async function startStream (app) {
        const url = await listen(app)
        let request
        const requestCreate = channel('undici:request:create')
        const captureRequest = (event) => {
          if (event.request.method !== 'CONNECT') {
            request = event.request
          }
        }

        requestCreate.subscribe(captureRequest)
        try {
          const res = await fetch(`${url}/stream`)
          return { request, res }
        } finally {
          requestCreate.unsubscribe(captureRequest)
        }
      }

      it('should keep the span open until the response body completes', async () => {
        let endResponse
        const app = express()

        app.get('/stream', (req, res) => {
          endResponse = () => res.end('last')
          res.write('first')
        })

        const url = await listen(app)
        const res = await fetch(`${url}/stream`)

        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const traceReceived = agent.assertFirstTraceSpan({
          error: 0,
          meta: {
            component: 'fetch',
            'http.status_code': '200',
          },
        })
        const spanFinished = waitForFinish()
        const body = res.text()

        endResponse()

        const [text] = await Promise.all([body, spanFinished, traceReceived])
        assert.strictEqual(text, 'firstlast')
      })

      it('should record an error when the response body fails', async () => {
        let breakResponse
        const app = express()

        app.get('/stream', (req, res) => {
          breakResponse = () => res.destroy()
          res.write('first')
        })

        const url = await listen(app)
        const res = await fetch(`${url}/stream`)

        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const traceReceived = agent.assertFirstTraceSpan(span => {
          assert.strictEqual(span.error, 1)
          assert.strictEqual(span.meta['http.status_code'], '200')
          assert.ok(span.meta[ERROR_TYPE], 'should tag the error type')
          assert.ok(span.meta[ERROR_MESSAGE], 'should tag the error message')
          assert.ok(span.meta[ERROR_STACK], 'should tag the error stack')
        })
        const spanFinished = waitForFinish()
        const body = res.text()

        breakResponse()

        await Promise.all([
          assert.rejects(body, { name: 'TypeError' }),
          spanFinished,
          traceReceived,
        ])
      })

      it('should finish the span without an error when the response is released but the reader is cancelled',
        async function () {
          if (typeof globalThis.gc !== 'function') this.skip()
          this.timeout(5000)

          const app = express()

          app.get('/stream', (req, res) => {
            res.write('first')
          })

          const url = await listen(app)
          let response = await fetch(`${url}/stream`)

          assert.strictEqual(finished, false, 'should keep the span open after headers')

          const traceReceived = agent.assertFirstTraceSpan({
            error: 0,
            meta: {
              component: 'fetch',
              'http.status_code': '200',
            },
          })
          const spanFinished = waitForFinish()
          const reader = response.body.getReader()
          await reader.read()

          // Release the public Response so its WeakRef clears, then cancel the retained reader.
          // eslint-disable-next-line no-useless-assignment -- releasing the reference allows GC
          response = null
          await forceGarbageCollection()

          await Promise.all([reader.cancel('not needed'), spanFinished, traceReceived])
        })

      for (const [label, createReason] of /** @type {Array<[string, () => unknown]>} */ ([
        ['without a reason', () => undefined],
        ['with a string reason', () => 'not needed'],
        ['with an error reason', () => new Error('not needed')],
      ])) {
        it(`should finish the span without an error when the response body is cancelled ${label}`, async () => {
          const app = express()

          app.get('/stream', (req, res) => {
            res.write('first')
          })

          const url = await listen(app)
          const res = await fetch(`${url}/stream`)

          assert.strictEqual(finished, false, 'should keep the span open after headers')

          const traceReceived = agent.assertFirstTraceSpan({
            error: 0,
            meta: {
              component: 'fetch',
              'http.status_code': '200',
            },
          })
          const spanFinished = waitForFinish()

          await Promise.all([res.body.cancel(createReason()), spanFinished, traceReceived])
        })
      }

      it('should finish the span without an error when a reader cancels with a custom reason', async () => {
        const app = express()

        app.get('/stream', (req, res) => {
          res.write('first')
        })

        const url = await listen(app)
        const res = await fetch(`${url}/stream`)

        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const reader = res.body.getReader()
        await reader.read()

        const traceReceived = agent.assertFirstTraceSpan({
          error: 0,
          meta: {
            component: 'fetch',
            'http.status_code': '200',
          },
        })
        const spanFinished = waitForFinish()

        await Promise.all([reader.cancel('not needed'), spanFinished, traceReceived])
      })

      it('should finish the span without an error when an in-flight body read is aborted', async () => {
        const app = express()

        app.get('/stream', (req, res) => {
          res.write('first')
        })

        const url = await listen(app)
        const controller = new AbortController()
        const res = await fetch(`${url}/stream`, { signal: controller.signal })

        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const reader = res.body.getReader()
        await reader.read()

        const traceReceived = agent.assertFirstTraceSpan({
          error: 0,
          meta: {
            component: 'fetch',
            'http.status_code': '200',
          },
        })
        const spanFinished = waitForFinish()
        const read = reader.read()
        controller.abort()

        await Promise.all([assert.rejects(read, { name: 'AbortError' }), spanFinished, traceReceived])
      })

      for (const [label, reason] of [
        ['a string reason', 'not needed'],
        ['an error reason', new Error('not needed')],
      ]) {
        it(`should finish the span without an error when aborted with ${label}`, async () => {
          const app = express()

          app.get('/stream', (req, res) => {
            res.write('first')
          })

          const url = await listen(app)
          const controller = new AbortController()
          const res = await fetch(`${url}/stream`, { signal: controller.signal })

          assert.strictEqual(finished, false, 'should keep the span open after headers')

          const reader = res.body.getReader()
          await reader.read()

          const traceReceived = agent.assertFirstTraceSpan({
            error: 0,
            meta: {
              component: 'fetch',
              'http.status_code': '200',
            },
          })
          const spanFinished = waitForFinish()
          const read = reader.read()
          controller.abort(reason)

          const [error] = await Promise.all([
            read.then(() => {
              throw new Error('expected the body read to reject')
            }, (error) => error),
            spanFinished,
            traceReceived,
          ])
          assert.strictEqual(error, reason)
        })
      }

      it('should wait for the final response body when following a redirect', async () => {
        let endResponse
        const app = express()

        app.get('/redirect', (req, res) => {
          res.redirect('/stream')
        })
        app.get('/stream', (req, res) => {
          endResponse = () => res.end('last')
          res.write('first')
        })

        const url = await listen(app)
        const res = await fetch(`${url}/redirect`)

        assert.strictEqual(res.status, 200)
        assert.strictEqual(finished, false, 'should ignore the redirect response body completion')

        const traceReceived = agent.assertFirstTraceSpan({
          error: 0,
          meta: {
            component: 'fetch',
            'http.status_code': '200',
          },
        })
        const spanFinished = waitForFinish()
        const body = res.text()

        endResponse()

        const [text] = await Promise.all([body, spanFinished, traceReceived])
        assert.strictEqual(text, 'firstlast')
      })

      it('should ignore proxy CONNECT requests while waiting for the response body', async () => {
        let endResponse
        const app = express()

        app.get('/stream', (req, res) => {
          endResponse = () => res.end('last')
          res.write('first')
        })

        const url = await listen(app)
        const requestCreate = channel('undici:request:create')
        let proxyConnects = 0
        // Undici also publishes its auxiliary proxy CONNECT tunnel on the same channel and store.
        const publishProxyConnect = ({ request }) => {
          if (request.method === 'CONNECT') {
            proxyConnects++
          } else {
            queueMicrotask(() => requestCreate.publish({ request: { method: 'CONNECT' } }))
          }
        }

        requestCreate.subscribe(publishProxyConnect)
        let res
        try {
          res = await fetch(`${url}/stream`)
        } finally {
          requestCreate.unsubscribe(publishProxyConnect)
        }

        assert.strictEqual(proxyConnects, 1)
        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const traceReceived = agent.assertFirstTraceSpan({
          error: 0,
          meta: {
            component: 'fetch',
            'http.status_code': '200',
          },
        })
        try {
          const body = res.text()

          endResponse()

          const [text] = await Promise.all([body, traceReceived])
          assert.strictEqual(text, 'firstlast')
          assert.strictEqual(finished, true, 'should finish the span when the response body completes')
        } finally {
          traceReceived.cancel()
        }
      })

      it('should release an abandoned response and finish its span', async function () {
        // Undici 5 does not register response streams for finalization, so Node 18 cannot collect them.
        if (typeof globalThis.gc !== 'function' || undiciMajor < 6) this.skip()
        this.timeout(5000)

        let resolveSocketClosed
        const socketClosed = new Promise(resolve => { resolveSocketClosed = resolve })

        const app = express()

        app.get('/stream', (req, res) => {
          req.socket.once('close', resolveSocketClosed)
          res.setHeader('x-stream', 'abandoned')
          res.write('first')
        })

        const url = await listen(app)

        const responseRef = await (async () => {
          const res = await fetch(`${url}/stream`)
          return new WeakRef(res)
        })()

        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const traceReceived = agent.assertFirstTraceSpan({
          error: 0,
          meta: {
            component: 'fetch',
            'http.status_code': '200',
          },
        })
        const spanFinished = waitForFinish()
        const collected = forceGarbageCollection().then(() => {
          assert.strictEqual(responseRef.deref(), undefined, 'should not retain the abandoned response')
        })
        try {
          await Promise.all([collected, socketClosed, spanFinished, traceReceived])
          assert.strictEqual(finished, true, 'should finish the span when the response is collected')
          assert.strictEqual(finishResponse.status, 200)
          assert.strictEqual(finishResponse.headers.get('x-stream'), 'abandoned')
        } finally {
          traceReceived.cancel()
        }
      })

      it('should process terminal diagnostics published under a noop store', async () => {
        const app = express()

        app.get('/stream', (req, res) => {
          res.write('first')
        })

        const { request, res } = await startStream(app)

        assert.ok(request, 'should capture the undici request')
        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const traceReceived = agent.assertFirstTraceSpan({
          error: 0,
          meta: {
            component: 'fetch',
            'http.status_code': '200',
          },
        })
        try {
          // A reused keep-alive socket publishes terminal events under the store of the fetch that opened it,
          // which is a noop store when that fetch was skipped.
          storage('legacy').run({ noop: true }, () => {
            channel('undici:request:trailers').publish({ request })
          })

          assert.strictEqual(finished, true, 'should finish the span when the response body completes')
          await traceReceived
        } finally {
          traceReceived.cancel()
          await res.body.cancel().catch(() => {})
        }
      })

      it('should process terminal errors published under a noop store', async () => {
        const app = express()

        app.get('/stream', (req, res) => {
          res.write('first')
        })

        const { request, res } = await startStream(app)

        assert.ok(request, 'should capture the undici request')
        assert.strictEqual(finished, false, 'should keep the span open after headers')

        const traceReceived = agent.assertFirstTraceSpan(span => {
          assert.strictEqual(span.error, 1)
          assert.strictEqual(span.meta['http.status_code'], '200')
        })
        try {
          storage('legacy').run({ noop: true }, () => {
            channel('undici:request:error').publish({ request, error: new Error('stream failed') })
          })

          assert.strictEqual(finished, true, 'should finish the span when the response body fails')
          await traceReceived
        } finally {
          traceReceived.cancel()
          await res.body.cancel().catch(() => {})
        }
      })
    })

    describe('with propagationBlocklist configuration', () => {
      let config

      beforeEach(() => {
        config = {
          propagationBlocklist: [/\/users/],
        }

        return agent.load('fetch', config)
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      it('should skip injecting if the url matches an item in the propagationBlacklist', done => {
        const app = express()

        app.get('/users', (req, res) => {
          try {
            assert.strictEqual(req.get('x-datadog-trace-id'), undefined)
            assert.strictEqual(req.get('x-datadog-parent-id'), undefined)

            res.status(200).send()

            done()
          } catch (e) {
            done(e)
          }
        })

        appListener = server(app, port => {
          fetch(`http://localhost:${port}/users`).catch(() => {})
        })
      })
    })

    describe('with blocklist configuration', () => {
      let config

      beforeEach(() => {
        config = {
          blocklist: [/\/user/],
        }

        return agent.load('fetch', config)
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      it('should skip recording if the url matches an item in the blocklist', done => {
        const app = express()

        app.get('/user', (req, res) => {
          res.status(200).send()
        })

        appListener = server(app, port => {
          agent
            .assertNoTraces(() => {
              throw new Error('Blocklisted requests should not be recorded.')
            }, { timeoutMs: 100 })
            .then(done, done)

          fetch(`http://localhost:${port}/users`).catch(() => {})
        })
      })
    })

    describe('in serverless', () => {
      beforeEach(() => {
        process.env.DD_TRACE_EXPERIMENTAL_EXPORTER = 'agent'
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'test'
      })

      beforeEach(() => {
        return agent.load('fetch')
          .then(() => {
            express = require('express')
            fetch = globalThis.fetch
          })
      })

      beforeEach(() => {
        delete process.env.DD_TRACE_EXPERIMENTAL_EXPORTER
        delete process.env.AWS_LAMBDA_FUNCTION_NAME
      })

      withNamingSchema(
        () => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            fetch(`http://localhost:${port}/user`)
          })
        },
        rawExpectedSchema.client
      )

      it('should do automatic instrumentation', done => {
        const app = express()
        app.get('/user', (req, res) => {
          res.status(200).send()
        })
        appListener = server(app, port => {
          agent.assertFirstTraceSpan({
            service: SERVICE_NAME,
            type: 'http',
            resource: 'GET',
            meta: {
              'span.kind': 'client',
              'http.url': `http://localhost:${port}/user`,
              'http.method': 'GET',
              'http.status_code': '200',
              component: 'fetch',
              'out.host': 'localhost',
            },
          })
            .then(done)
            .catch(done)

          fetch(`http://localhost:${port}/user`)
        })
      })
    })
  })
})
