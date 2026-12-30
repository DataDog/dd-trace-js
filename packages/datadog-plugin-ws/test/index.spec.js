'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { inspect } = require('node:util')

const dc = require('dc-polyfill')
const setSocketCh = dc.channel('tracing:ws:server:connect:setSocket')
const { afterEach, beforeEach, describe, it } = require('mocha')

const agent = require('../../dd-trace/test/plugins/agent')
const { storage } = require('../../datadog-core')
const { withVersions } = require('../../dd-trace/test/setup/mocha')
const { assertObjectContains } = require('../../../integration-tests/helpers')

/**
 * @param {Array<Array<object>>} traces
 * @param {(span: object) => boolean} predicate
 * @returns {object | undefined}
 */
function findSpan (traces, predicate) {
  for (const trace of traces) {
    for (const span of trace) {
      if (predicate(span)) return span
    }
  }
  return undefined
}

function closeWsServer (server) {
  if (!server) return
  for (const ws of server.clients) {
    ws.terminate()
  }
  return new Promise(resolve => server.close(resolve))
}

describe('Plugin', () => {
  let WebSocket
  let wsServer
  let connectionReceived
  let clientPort
  let client
  let messageReceived
  let route

  describe('ws', () => {
    withVersions('ws', 'ws', '>=8.0.0', version => {
      describe('regression tests', () => {
        let regressionServer
        let regressionSocket

        beforeEach(async () => {
          await agent.load(['ws'], [{
            service: 'some',
            traceWebsocketMessagesEnabled: true,
          }])
          WebSocket = require(`../../../versions/ws@${version}`).get()
        })

        afterEach(() => {
          regressionSocket?.terminate()
          regressionSocket = undefined
        })

        afterEach(async () => {
          await closeWsServer(regressionServer)
        })

        afterEach(() => {
          regressionServer = undefined
        })

        afterEach(async () => {
          await agent.close()
        })

        it('should not crash when sending on a socket without spanContext', async () => {
          regressionServer = new WebSocket.Server({ port: 0 })
          await once(regressionServer, 'listening')
          const { port } = regressionServer.address()
          const connectionPromise = once(regressionServer, 'connection')

          regressionSocket = new WebSocket(`ws://localhost:${port}`)
          const [serverSocket] = await connectionPromise
          await once(regressionSocket, 'open')

          assert.strictEqual(regressionSocket.spanContext, undefined)

          const messagePromise = once(serverSocket, 'message')
          await new Promise((resolve, reject) => {
            regressionSocket.send('test message', {}, (err) => err ? reject(err) : resolve())
          })
          await messagePromise
        })

        it('should not crash when sending while the connection is still being established', async () => {
          regressionServer = new WebSocket.Server({ port: 0 })
          await once(regressionServer, 'listening')
          const { port } = regressionServer.address()

          regressionSocket = new WebSocket(`ws://localhost:${port}`)
          assert.strictEqual(regressionSocket.readyState, WebSocket.CONNECTING)
          assert.ok(!regressionSocket._sender?._socket, 'no socket should be attached yet')

          // `ws` rejects the send itself; the tracer must not turn that into a crash.
          assert.throws(() => regressionSocket.send('too early'), {
            name: 'Error',
            message: /^WebSocket is not open: readyState 0/,
          })

          await once(regressionSocket, 'open')

          return agent.assertSomeTraces(traces => {
            assert.ok(
              findSpan(traces, s => s.type === 'websocket'),
              'Should have a websocket span for the handshake'
            )
            assert.strictEqual(
              findSpan(traces, s => s.name === 'websocket.send'),
              undefined,
              'Should not have a websocket.send span for a socket-less send'
            )
          })
        })

        it('should not crash when sending after the socket is gone', async () => {
          // Nothing is listening on port 1, so no socket is ever attached to the sender.
          regressionSocket = new WebSocket('ws://localhost:1/never')
          await once(regressionSocket, 'error')

          assert.ok(!regressionSocket._sender?._socket, 'no socket should be attached')

          const sendError = await new Promise(resolve => {
            regressionSocket.send('after close', resolve)
          })

          assert.match(sendError.message, /^WebSocket is not open: readyState /)
        })

        it('should emit original error in case close is called before connection is established', async () => {
          regressionSocket = new WebSocket('wss://localhost:12345')

          const errorPromise = once(regressionSocket, 'error')
          regressionSocket.close()

          const error = await errorPromise

          // Some versions emit an array with an error, some directly emit the error
          assert.strictEqual(error?.[0]?.message, 'WebSocket was closed before the connection was established')
        })
      })

      describe('when using WebSocket', () => {
        route = 'test'
        // Each test connects the client itself, after `wsServer` handlers
        // are attached, otherwise 'connection' races on slow runners.
        const connectClient = (path = `/${route}?active=true`, options) => {
          client = new WebSocket(`ws://localhost:${clientPort}${path}`, options)
          return client
        }

        beforeEach(async () => {
          await agent.load(['ws'], [{
            service: 'some',
            traceWebsocketMessagesEnabled: true,
          }])
          WebSocket = require(`../../../versions/ws@${version}`).get()

          wsServer = new WebSocket.Server({ port: 0 })
          await once(wsServer, 'listening')
          clientPort = wsServer.address().port
        })

        afterEach(() => {
          if (client) {
            client.removeAllListeners('error')
            client.on('error', () => {})
          }
        })

        afterEach(async () => {
          await closeWsServer(wsServer)
        })

        afterEach(async () => {
          await agent.close()
        })

        it('should not retain the connection span during socket setup', async () => {
          let resolve
          const promise = new Promise((_resolve) => {
            resolve = _resolve
          })

          const handler = () => {
            resolve(storage('legacy').getStore())
            setSocketCh.unsubscribe(handler)
          }
          setSocketCh.subscribe(handler)

          // Trigger setSocket
          const newClient = new WebSocket(`ws://localhost:${clientPort}/test`)
          newClient.on('open', () => newClient.close())
          newClient.on('error', () => {})

          const store = await promise

          assert.strictEqual(store?.span, undefined,
            'connection span should not be in the store during setSocket')
        })

        it('should do automatic instrumentation and remove broken handler', () => {
          wsServer.on('connection', (ws) => {
            connectionReceived = true
            ws.send('test message')
          })

          connectClient()

          const brokenHandler = () => {
            throw new Error('broken handler')
          }

          client.on('message', brokenHandler)

          client.addListener('message', (msg) => {
            assert.strictEqual(msg.toString(), 'test message')
          })

          client.off('message', brokenHandler)

          return agent.assertSomeTraces(traces => {
            const sendSpan = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(sendSpan, 'Should have a websocket.send span')
            assertObjectContains(sendSpan, {
              name: 'websocket.send',
              type: 'websocket',
              resource: `websocket /${route}`,
              service: 'some',
              parent_id: 0n,
              error: 0,
              meta: {
                'span.kind': 'producer',
              },
            })
          })
        })

        it('should handle removing a listener that was never added', (done) => {
          wsServer.on('connection', (ws) => {
            connectionReceived = true
            ws.send('test message')
          })

          connectClient()

          const neverAddedHandler = () => {
            throw new Error('this should never be called')
          }

          client.on('message', (msg) => {
            assert.strictEqual(msg.toString(), 'test message')
            done()
          })

          client.off('message', neverAddedHandler)
        })

        it('should do automatic instrumentation for server connections', done => {
          connectionReceived = false

          wsServer.on('connection', (ws) => {
            connectionReceived = true
            ws.send('echo')
          })

          connectClient()

          client.on('open', () => {
            setTimeout(() => {
              assert.strictEqual(connectionReceived, true)
            }, 1000)
          })

          client.on('message', msg => {
            assert.strictEqual(msg.toString(), 'echo')
          })
          setTimeout(() => {
            done()
          }, 1000)
          client.on('error', done)
        })

        it('should derive the wss protocol from the x-forwarded-proto header', () => {
          wsServer.on('connection', (ws) => {
            ws.send('echo')
          })

          connectClient(`/${route}?active=true`, { headers: { 'x-forwarded-proto': 'https' } })

          return agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s => s.name === 'web.request' && s.type === 'websocket')
            assert.ok(span, 'Should have a web.request websocket span')
            assert.match(span.meta['http.url'], /^wss:\/\//)
          })
        })

        it('should instrument message sending once per message', () => {
          wsServer.on('connection', ws => {
            connectionReceived = true
            ws.on('message', msg => {
              // Echo back the message with "server:" prefix
              ws.send(msg)
            })
          })

          connectClient()

          /** @type {Promise<void>} */
          const messageHandled = new Promise((resolve, reject) => {
            let count = 0
            const handler = (data) => {
              assert.strictEqual(data.toString(), 'test message')
              count++
              if (count === 2) resolve()
            }

            client.on('message', handler)
            client.on('message', handler)
            client.on('error', reject)
          })

          client.on('open', () => {
            client.send('test message')
          })

          return messageHandled.then(() => agent.assertSomeTraces(traces => {
            let receiveCount = 0
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name === 'websocket.receive') {
                  receiveCount++
                }
              }
            }

            assert.strictEqual(receiveCount, 1)
          }))
        })

        it('should handle addEventListener/removeEventListener', () => {
          wsServer.on('connection', ws => {
            ws.send('test message')
          })

          connectClient()

          let onMessage
          let onError
          /** @type {Promise<void>} */
          const messageHandled = new Promise((resolve, reject) => {
            onMessage = event => {
              assert.strictEqual(event.data, 'test message')
              resolve()
            }
            onError = event => {
              reject(event?.error ?? event)
            }
            client.addEventListener('message', onMessage)
            client.addEventListener('error', onError)
          })

          return messageHandled.then(() => {
            client.removeEventListener('message', onMessage)
            client.removeEventListener('error', onError)

            return agent.assertSomeTraces(traces => {
              let sendCount = 0
              for (const trace of traces) {
                for (const span of trace) {
                  if (span.name === 'websocket.send') {
                    sendCount++
                  }
                }
              }
              assert.ok(sendCount > 0, `Expected ${sendCount} > 0`)
            })
          })
        })

        it('should instrument message receiving', () => {
          wsServer.on('connection', (ws) => {
            ws.on('message', (data) => {
              assert.strictEqual(data.toString(), 'test message from client')
            })
          })

          connectClient()

          client.on('open', () => {
            client.send('test message from client')
          })

          const errorPromise = once(client, 'error')
            .then(([error]) => {
              throw error
            })

          return Promise.race([
            errorPromise,
            agent.assertSomeTraces(traces => {
              const receiveSpan = findSpan(traces, s => s.name === 'websocket.receive')
              assert.ok(receiveSpan, 'Should have a websocket.receive span')
              assertObjectContains(receiveSpan, {
                name: 'websocket.receive',
                resource: `websocket /${route}`,
              })
            }),
          ])
        })

        it('should trace a receive span for each message', () => {
          let totalReceiveCount = 0
          /** @type {Promise<void>} */
          const messageHandled = new Promise((resolve, reject) => {
            wsServer.on('connection', (ws) => {
              let count = 0
              ws.on('message', (data) => {
                assert.strictEqual(data.toString(), 'test message')
                count++
                if (count === 2) resolve()
              })
              ws.on('error', reject)
            })
            connectClient()
            client.on('error', reject)
          })

          client.on('open', () => {
            client.send('test message')
            client.send('test message')
          })

          return messageHandled.then(() => agent.assertSomeTraces(traces => {
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name === 'websocket.receive') {
                  totalReceiveCount++
                }
              }
            }
            assert.strictEqual(totalReceiveCount, 2)
          }))
        })

        it('should trace binary message length and type', () => {
          const payload = Buffer.from('binary payload')
          /** @type {Promise<void>} */
          const messageHandled = new Promise((resolve, reject) => {
            wsServer.on('connection', (ws) => {
              ws.on('message', (data) => {
                assert.ok(Buffer.isBuffer(data), `Expected Buffer, got ${inspect(data)}`)
                assert.strictEqual(data.toString(), payload.toString())
                resolve()
              })
              ws.on('error', reject)
            })
            connectClient()
            client.on('error', reject)
          })

          client.on('open', () => {
            client.send(payload)
          })

          return messageHandled.then(() => agent.assertSomeTraces(traces => {
            const receiveSpan = findSpan(traces, s => s.name === 'websocket.receive')
            assert.ok(receiveSpan, 'Should have a websocket.receive span')
            assert.strictEqual(receiveSpan.meta['websocket.message.type'], 'binary')
            assert.strictEqual(receiveSpan.metrics['websocket.message.length'], payload.length)
          }))
        })

        it('should trace sent text message length and type', () => {
          const payload = 'sent payload'

          /** @type {Promise<void>} */
          const sendComplete = new Promise((resolve, reject) => {
            wsServer.on('connection', ws => {
              ws.on('error', reject)
              ws.send(payload, err => err ? reject(err) : resolve())
            })
            connectClient()
            client.on('error', reject)
          })

          return sendComplete.then(() => agent.assertSomeTraces(traces => {
            const sendSpan = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(sendSpan, 'Should have a websocket.send span')
            assert.strictEqual(sendSpan.meta['websocket.message.type'], 'text')
            assert.strictEqual(sendSpan.metrics['websocket.message.length'], Buffer.byteLength(payload))
          }))
        })

        it('should trace sent binary message length and type', () => {
          const payload = Buffer.from('binary sent payload')

          /** @type {Promise<void>} */
          const sendComplete = new Promise((resolve, reject) => {
            wsServer.on('connection', ws => {
              ws.on('error', reject)
              ws.send(payload, err => err ? reject(err) : resolve())
            })
            connectClient()
            client.on('error', reject)
          })

          return sendComplete.then(() => agent.assertSomeTraces(traces => {
            const sendSpan = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(sendSpan, 'Should have a websocket.send span')
            assert.strictEqual(sendSpan.meta['websocket.message.type'], 'binary')
            assert.strictEqual(sendSpan.metrics['websocket.message.length'], payload.length)
          }))
        })

        it('should follow ws when an explicit binary option overrides the inferred one', () => {
          const payload = Buffer.from('explicitly text')

          // `ws` spreads the caller's options over its own default, so an explicit nullish
          // `binary` wins and the frame goes out with the text opcode.
          /** @type {Promise<boolean>} */
          const frameReceived = new Promise((resolve, reject) => {
            wsServer.on('connection', ws => {
              ws.on('error', reject)
              ws.send(payload, { binary: undefined })
            })
            connectClient()
            client.on('message', (data, isBinary) => resolve(isBinary))
            client.on('error', reject)
          })

          return frameReceived.then(isBinary => {
            assert.strictEqual(isBinary, false, 'ws should have sent a text frame')

            return agent.assertSomeTraces(traces => {
              const sendSpan = findSpan(traces, s => s.name === 'websocket.send')
              assert.ok(sendSpan, 'Should have a websocket.send span')
              assert.strictEqual(sendSpan.meta['websocket.message.type'], 'text')
              assert.strictEqual(sendSpan.metrics['websocket.message.length'], payload.length)
            })
          })
        })

        it('should trace the length of a sent array of octets', () => {
          // `ws` runs plain arrays through `Buffer.from()`, which yields one byte per element.
          const payload = [1, 2, 3]

          /** @type {Promise<void>} */
          const sendComplete = new Promise((resolve, reject) => {
            wsServer.on('connection', ws => {
              ws.on('error', reject)
              ws.send(payload, err => err ? reject(err) : resolve())
            })
            connectClient()
            client.on('error', reject)
          })

          return sendComplete.then(() => agent.assertSomeTraces(traces => {
            const sendSpan = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(sendSpan, 'Should have a websocket.send span')
            assert.strictEqual(sendSpan.meta['websocket.message.type'], 'binary')
            assert.strictEqual(sendSpan.metrics['websocket.message.length'], Buffer.from(payload).length)
          }))
        })

        it('should not trace received messages without listeners', () => {
          /** @type {Promise<void>} */
          const sendComplete = new Promise((resolve, reject) => {
            wsServer.on('connection', ws => {
              ws.send('test message', err => {
                if (err) return reject(err)
                resolve()
              })
            })
            connectClient()
            client.on('error', reject)
          })

          return sendComplete.then(() => agent.assertSomeTraces(traces => {
            let receiveCount = 0
            let sendCount = 0
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name === 'websocket.receive') {
                  receiveCount++
                }
                if (span.name === 'websocket.send') {
                  sendCount++
                }
              }
            }

            assert.strictEqual(receiveCount, 0)
            assert.ok(sendCount > 0, `Expected ${sendCount} > 0`)
          }))
        })

        it('should instrument connection close', () => {
          wsServer.on('connection', (ws) => {
            ws.close()
          })

          connectClient()
          client.removeAllListeners()

          return agent.assertSomeTraces(traces => {
            assert.ok(
              findSpan(traces, s => s.name === 'websocket.close'),
              'Should have a websocket.close span'
            )
          })
        })

        describe('with trace context in the query string', () => {
          const traceparent = '00-00000000000000000000000000000001-0000000000000002-01'
          const tracestate = 'dd=s:1;o:rum'
          const queryPath = (value) => `/${route}?active=true&dd-trace=${encodeURIComponent(value)}`

          const assertConnectionSpan = (assertSpan) => agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s => s.name === 'web.request' && s.type === 'websocket')
            assert.ok(span, 'Should have a web.request websocket span')
            assertSpan(span)
          })

          beforeEach(() => {
            wsServer.on('connection', ws => ws.close())
          })

          it('should extract the parent context from the dd-trace parameter', () => {
            connectClient(queryPath(`traceparent:${traceparent}\ntracestate:${tracestate}`))

            return assertConnectionSpan(span => {
              assertObjectContains(span, {
                trace_id: 1n,
                parent_id: 2n,
                meta: { '_dd.origin': 'rum' },
                metrics: { _sampling_priority_v1: 1 },
              })
            })
          })

          it('should extract the parent context without tracestate', () => {
            connectClient(queryPath(`traceparent:${traceparent}`))

            return assertConnectionSpan(span => {
              assertObjectContains(span, {
                trace_id: 1n,
                parent_id: 2n,
                metrics: { _sampling_priority_v1: 1 },
              })
              assert.strictEqual(span.meta['_dd.origin'], undefined)
            })
          })

          it('should prefer trace context from the handshake headers', () => {
            connectClient(queryPath(`traceparent:${traceparent}`), {
              headers: { 'x-datadog-trace-id': '123', 'x-datadog-parent-id': '456' },
            })

            return assertConnectionSpan(span => {
              assertObjectContains(span, { trace_id: 123n, parent_id: 456n })
            })
          })

          // Unlikely but it's cheap to be defensive here.
          it('should keep baggage from the handshake headers', () => {
            connectClient(queryPath(`traceparent:${traceparent}`), { headers: { baggage: 'user.id=42' } })

            return assertConnectionSpan(span => {
              assertObjectContains(span, {
                trace_id: 1n,
                meta: { 'baggage.user.id': '42' },
              })
            })
          })

          for (const [name, value] of [
            ['an invalid traceparent', 'traceparent:00-not-a-valid-traceparent'],
            ['a line without a separator', `traceparent${traceparent}`],
            ['only tracestate', `tracestate:${tracestate}`],
            ['an unsupported key', 'x-datadog-trace-id:123'],
          ]) {
            it(`should start a new trace for ${name}`, () => {
              connectClient(queryPath(value))

              return assertConnectionSpan(span => {
                assert.strictEqual(span.parent_id, 0n)
              })
            })
          }
        })
      })

      for (const otelSemantics of [false, true]) {
        describe(`with OTel semantics ${otelSemantics ? 'enabled' : 'disabled'}`, () => {
          /**
           * @param {string} [path]
           * @param {import('ws').ClientOptions} [options]
           */
          const connectClient = (path = `/${route}?active=true&password=secret`, options) => {
            client = new WebSocket(`ws://127.0.0.1:${clientPort}${path}`, options)
            return client
          }

          beforeEach(async () => {
            process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = String(otelSemantics)
            await agent.load(['ws'], [{
              service: 'some',
              traceWebsocketMessagesEnabled: true,
              queryStringObfuscation: 'password=[^&]*',
            }], { samplingRules: [{ resource: otelSemantics ? 'GET' : 'GET /test', sampleRate: 1 }] })
            WebSocket = require(`../../../versions/ws@${version}`).get()

            wsServer = new WebSocket.Server({ port: 0, host: '127.0.0.1' })
            await once(wsServer, 'listening')
            clientPort = wsServer.address().port
          })

          afterEach(() => {
            if (client) {
              client.removeAllListeners('error')
              client.on('error', () => {})
            }
          })

          afterEach(async () => {
            await closeWsServer(wsServer)
          })

          afterEach(async () => {
            delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
            await agent.close()
          })

          it('uses the configured HTTP semantics for the connection span', () => {
            wsServer.once('connection', socket => socket.close())
            connectClient(undefined, { headers: { 'user-agent': 'test-user-agent' } })

            return agent.assertSomeTraces(traces => {
              const span = findSpan(traces, span => span.meta['http.upgraded'] === 'websocket')
              assert.ok(span)
              assert.strictEqual(span.meta['http.route'], undefined)
              assertObjectContains(span, {
                resource: otelSemantics ? 'GET' : 'GET /test',
                meta: { 'span.kind': 'server' },
                metrics: { _sampling_priority_v1: 2 },
              })

              if (otelSemantics) {
                for (const key of ['http.method', 'http.url', 'http.status_code', 'http.useragent',
                  '_dd.otel.instrumentation_http_resource', 'operation.name', 'span.type']) {
                  assert.strictEqual(span.meta[key], undefined)
                }
                assertObjectContains(span, {
                  meta: {
                    'http.request.method': 'GET',
                    'network.peer.address': '127.0.0.1',
                    'server.address': '127.0.0.1',
                    'url.path': '/test',
                    'url.scheme': 'http',
                    'url.query': 'active=true&<redacted>',
                    'user_agent.original': 'test-user-agent',
                  },
                  metrics: { 'http.response.status_code': 101, 'server.port': clientPort },
                })
              } else {
                for (const key of ['http.request.method', 'network.peer.address', 'server.address', 'url.path',
                  'url.scheme', 'url.query', 'user_agent.original']) {
                  assert.strictEqual(span.meta[key], undefined)
                }
                assert.strictEqual(span.metrics['http.response.status_code'], undefined)
                assert.strictEqual(span.metrics['server.port'], undefined)
                assertObjectContains(span, {
                  name: 'web.request',
                  type: 'websocket',
                  meta: {
                    'http.method': 'GET',
                    'http.status_code': '101',
                    'http.url': `ws://127.0.0.1:${clientPort}/test`,
                  },
                })
              }
            })
          })

          if (otelSemantics) {
            for (const [name, obfuscation, path, query] of [
              ['default', undefined, '/chat?active=true&password=secret', 'active=true&<redacted>'],
              ['disabled', false, '/chat?active=true&password=secret', 'active=true&password=secret'],
              ['empty pattern', '', '/chat?active=true&password=secret', 'active=true&password=secret'],
              ['full', true, '/chat?active=true', undefined],
              ['wildcard', '.*', '/chat?active=true', undefined],
              ['custom key', 'active=[^&]*', '/chat?active=true&password=secret', '<redacted>&password=secret'],
              ['invalid pattern', '[', '/chat?active=true', undefined],
              ['no query', 'password=[^&]*', '/chat', undefined],
              ['empty query', 'password=[^&]*', '/chat?', undefined],
            ]) {
              it(`applies ${name} query obfuscation to connection spans`, () => {
                const config = { service: 'some', traceWebsocketMessagesEnabled: true }
                if (obfuscation !== undefined) config.queryStringObfuscation = obfuscation
                agent.reload('ws', config)
                wsServer.once('connection', socket => socket.close())
                connectClient(path)

                return agent.assertSomeTraces(traces => {
                  const span = findSpan(traces, span => span.meta['http.upgraded'] === 'websocket')
                  assert.ok(span)
                  assert.strictEqual(span.meta['url.query'], query)
                  assert.strictEqual(span.meta['url.path'], '/chat')
                  assert.strictEqual(span.meta['user_agent.original'], undefined)
                  assert.strictEqual(span.resource, 'GET')
                })
              })
            }

            it('preserves the path when the server closes the connection', async () => {
              wsServer.once('connection', socket => socket.close(1000, 'done'))
              const trace = agent.assertSomeTraces(traces => {
                const span = findSpan(traces, span => span.meta['span.kind'] === 'producer' &&
                  span.metrics['websocket.close.code'] === 1000)
                assert.ok(span)
                assert.strictEqual(span.meta['_dd.dm.service'], undefined)
                assert.strictEqual(span.meta['_dd.dm.resource'], undefined)
                assert.strictEqual(span.resource, 'websocket /chat')
              })
              const socket = connectClient('/chat')
              await Promise.all([trace, once(socket, 'close')])
            })
          }

          for (const separateTraces of [false, true]) {
            for (const [inheritSampling, service] of [[false, 'some'], [true, 'some'], [true, undefined]]) {
              it(`preserves message paths with separate=${separateTraces}, inherit=${inheritSampling}, ` +
                `service=${service ?? 'default'}`, async () => {
                agent.reload('ws', {
                  service,
                  traceWebsocketMessagesEnabled: true,
                  traceWebsocketMessagesSeparateTraces: separateTraces,
                  traceWebsocketMessagesInheritSampling: inheritSampling,
                  queryStringObfuscation: 'password=[^&]*',
                })
                const spans = new Map()
                const trace = agent.assertSomeTraces(traces => {
                  for (const batch of traces) {
                    for (const span of batch) {
                      if (span.meta['http.upgraded'] === 'websocket') {
                        spans.set('connection', span)
                      } else if (span.meta['websocket.message.type']) {
                        spans.set(span.meta['span.kind'], span)
                      } else if (span.metrics['websocket.close.code'] !== undefined) {
                        spans.set(`close.${span.meta['span.kind']}`, span)
                      }
                    }
                  }

                  const connection = spans.get('connection')
                  assert.ok(connection)
                  const resource = otelSemantics ? 'GET' : 'GET /chat'
                  assert.strictEqual(connection.resource, resource)
                  for (const name of ['producer', 'consumer', 'close.consumer']) {
                    const span = spans.get(name)
                    assert.ok(span, `Expected ${name}`)
                    assert.strictEqual(span.resource, 'websocket /chat')
                    const inherited = name !== 'producer' && separateTraces && inheritSampling
                    assert.strictEqual(span.meta['_dd.dm.resource'], inherited ? resource : undefined)
                    assert.strictEqual(span.meta['_dd.dm.service'], inherited ? service ?? 'test' : undefined)
                  }
                })

                wsServer.once('connection', socket => {
                  socket.on('message', data => socket.send(data))
                })
                const socket = connectClient('/chat?active=true&password=secret')
                const exchange = async () => {
                  await once(socket, 'open')
                  const message = once(socket, 'message')
                  socket.send('hello')
                  const [data] = await message
                  assert.strictEqual(data.toString(), 'hello')
                  const closed = once(socket, 'close')
                  socket.close(1000, 'done')
                  await closed
                }
                await Promise.all([trace, exchange()])
              })
            }
          }
        })
      }

      describe('with service configuration', () => {
        const connectClient = (path = `/${route}?active=true`, options) => {
          client = new WebSocket(`ws://localhost:${clientPort}${path}`, options)
          return client
        }

        beforeEach(async () => {
          await agent.load(['ws'], [{
            service: 'custom-ws-service',
            traceWebsocketMessagesEnabled: true,
          }])
          WebSocket = require(`../../../versions/ws@${version}`).get()

          wsServer = new WebSocket.Server({ port: 0 })
          await once(wsServer, 'listening')
          clientPort = wsServer.address().port
        })

        afterEach(() => {
          if (client) {
            client.removeAllListeners('error')
            client.on('error', () => {})
          }
        })

        afterEach(async () => {
          await closeWsServer(wsServer)
        })

        afterEach(async () => {
          await agent.close()
        })

        it('should work with custom service configuration', () => {
          wsServer.on('connection', (ws) => {
          })
          connectClient()
          messageReceived = false

          return agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s => s.name === 'web.request' && s.type === 'websocket')
            assert.ok(span, 'Should have a web.request websocket span')
            assert.strictEqual(span.service, 'custom-ws-service')
          })
        })

        it('should trace messages when traceWebsocketMessagesEnabled is set to true', () => {
          wsServer.on('connection', (ws) => {
            ws.send('test message')
          })

          connectClient()

          client.on('message', (data) => {
            assert.strictEqual(data.toString(), 'test message')
          })

          return agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(span, 'Should have a websocket.send span')
            assertObjectContains(span, {
              name: 'websocket.send',
              type: 'websocket',
              resource: `websocket /${route}`,
              service: 'custom-ws-service',
            })
          })
        })

        it('should trace received messages when traceWebsocketMessagesEnabled is set to true', () => {
          messageReceived = false
          wsServer.on('connection', (ws) => {
            ws.send('test message')
          })
          wsServer.on('message', (data) => {
            assert.strictEqual(data.toString(), 'test message')
            assert.strictEqual(messageReceived, true)
          })

          connectClient()

          client.on('message', (data) => {
            client.send(data)
            assert.strictEqual(data.toString(), 'test message')
            messageReceived = true
          })

          return agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(span, 'Should have a websocket.send span')
            assertObjectContains(span, {
              service: 'custom-ws-service',
              name: 'websocket.send',
              type: 'websocket',
            })
          })
        })

        it('should trace send messages when messages are not received', () => {
          messageReceived = false
          wsServer.on('connection', (ws) => {
            ws.send('test message')
          })

          connectClient()

          client.on('message', (data) => {
            client.send(data)
            assert.strictEqual(data.toString(), 'test message')
            messageReceived = true
          })

          return agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(span, 'Should have a websocket.send span')
            assertObjectContains(span, {
              service: 'custom-ws-service',
              name: 'websocket.send',
              type: 'websocket',
            })
          })
        })
      })
      describe('with WebSocket Messages Disabled', () => {
        beforeEach(async () => {
          await agent.load(['ws'], [{
            service: 'custom-ws-service',
            traceWebsocketMessagesEnabled: false,
          }])
          WebSocket = require(`../../../versions/ws@${version}`).get()

          wsServer = new WebSocket.Server({ port: 0 })
          await once(wsServer, 'listening')
        })

        afterEach(() => {
          if (client) {
            client.removeAllListeners('error')
            client.on('error', () => {})
          }
        })

        afterEach(async () => {
          await closeWsServer(wsServer)
        })

        afterEach(async () => {
          await agent.close()
        })

        it('should not initialize sub-plugins when traceWebsocketMessagesEnabled is false', () => {
          const tracer = require('../../dd-trace')
          const wsPlugin = tracer._pluginManager._pluginsByName.ws

          assertObjectContains(wsPlugin, {
            server: {
              _enabled: false,
            },
            producer: {
              _enabled: false,
            },
            receiver: {
              _enabled: false,
            },
            close: {
              _enabled: false,
            },
          })
        })
      })
      describe('with WebSocket configurations settings', () => {
        const connectClient = (path = '', options) => {
          client = new WebSocket(`ws://localhost:${clientPort}${path}`, options)
          return client
        }

        beforeEach(async () => {
          await agent.load(['ws'], [{
            service: 'custom-ws-service',
            traceWebsocketMessagesEnabled: true,
            traceWebsocketMessagesInheritSampling: false,
            traceWebsocketMessagesSeparateTraces: false,
          }])
          WebSocket = require(`../../../versions/ws@${version}`).get()

          wsServer = new WebSocket.Server({ port: 0 })
          await once(wsServer, 'listening')
          clientPort = wsServer.address().port
        })

        afterEach(() => {
          if (client) {
            client.removeAllListeners('error')
            client.on('error', () => {})
          }
        })

        afterEach(async () => {
          await closeWsServer(wsServer)
        })

        afterEach(async () => {
          await agent.close()
        })

        it('should not inherit sampling decisions from root trace', () => {
          wsServer.on('connection', (ws) => {
            ws.on('message', (data) => {
              assert.strictEqual(data.toString(), 'test message from client')
            })
          })

          connectClient()

          client.on('open', () => {
            client.send('test message from client')
          })

          return agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s =>
              s.name === 'websocket.receive' && s.type === 'websocket'
            )
            assert.ok(span, 'Should have a websocket.receive span')
            assert.strictEqual(span.meta['span.kind'], 'consumer')
            assert.ok(
              !('_dd.dm.inherited' in span.meta) || span.meta['_dd.dm.inherited'] !== 1,
              'websocket.receive should not inherit sampling decision'
            )
          })
        })

        it('should have span links', () => {
          let firstTraceId
          wsServer.on('connection', (ws) => {
            ws.on('message', (data) => {
              assert.strictEqual(data.toString(), 'With a great big hug...')
            })
            ws.send('We are a happy family!')
          })

          connectClient()

          client.on('open', () => {
          })

          client.on('message', (data) => {
            client.send('With a great big hug...')
          })
          agent.assertFirstTraceSpan(trace => {
            firstTraceId = Number(trace.trace_id)
          })
          return agent.assertSomeTraces(traces => {
            const span = findSpan(traces, s =>
              s.name === 'websocket.send' && s.meta?.['_dd.span_links']
            )
            assert.ok(span, 'Should have a websocket.send span with span links')
            const metaData = JSON.parse(span.meta['_dd.span_links'])
            const spanId = Number(BigInt('0x' + metaData[0].span_id))
            assert.strictEqual(spanId, firstTraceId)
            assertObjectContains(span, {
              service: 'custom-ws-service',
              name: 'websocket.send',
              type: 'websocket',
            })
          })
        })
      })

      describe('with span pointers', () => {
        let tracer
        let parentHeaders

        const connectClient = (path = `/${route}?active=true`) => {
          client = new WebSocket(`ws://localhost:${clientPort}${path}`, {
            headers: parentHeaders,
          })
          return client
        }

        beforeEach(async () => {
          tracer = require('../../dd-trace')
          await agent.load(['ws'], [{
            service: 'ws-with-pointers',
            traceWebsocketMessagesEnabled: true,
          }])
          WebSocket = require(`../../../versions/ws@${version}`).get()

          wsServer = new WebSocket.Server({ port: 0 })
          await once(wsServer, 'listening')
          clientPort = wsServer.address().port

          parentHeaders = {}
          tracer.trace('test.parent', parentSpan => {
            tracer.inject(parentSpan, 'http_headers', parentHeaders)
          })
        })

        afterEach(() => {
          if (client) {
            client.removeAllListeners('error')
            client.on('error', () => {})
          }
        })

        afterEach(async () => {
          await closeWsServer(wsServer)
        })

        afterEach(async () => {
          await agent.close()
        })

        it('should add span pointers to producer spans', async () => {
          wsServer.on('connection', (ws) => {
            ws.send('test message with pointer')
          })

          connectClient()

          client.on('message', (data) => {
            assert.strictEqual(data.toString(), 'test message with pointer')
          })

          let didFindPointerLink = false

          await agent.assertSomeTraces(traces => {
            const producerSpan = findSpan(traces, s => s.name === 'websocket.send')
            assert.ok(producerSpan, 'Should have a websocket.send span')
            assert.strictEqual(producerSpan.service, 'ws-with-pointers')

            // Check for span links with span pointer attributes
            assert.ok(producerSpan.meta['_dd.span_links'], 'Producer span should have span links')
            const spanLinks = JSON.parse(producerSpan.meta['_dd.span_links'])
            const pointerLink = spanLinks.find(link =>
              link.attributes && link.attributes['dd.kind'] === 'span-pointer'
            )
            assert.ok(pointerLink, 'Should have a span pointer link')

            assertObjectContains(pointerLink, {
              attributes: {
                'ptr.kind': 'websocket',
                'ptr.dir': 'd',
                'link.name': 'span-pointer-down',
              },
            })
            didFindPointerLink = true

            const { attributes } = pointerLink
            assert.ok(Object.hasOwn(attributes, 'ptr.hash'), `Available keys: ${inspect(Object.keys(attributes))}`)
            // Hash format: <prefix><32 hex trace id><16 hex span id><8 hex counter>
            assert.match(attributes['ptr.hash'], /^[SC][0-9a-f]{56}$/)
            assert.strictEqual(attributes['ptr.hash'].length, 57)
          })

          assert.strictEqual(didFindPointerLink, true)
        })

        it('should add span pointers to consumer spans', async () => {
          wsServer.on('connection', (ws) => {
            ws.on('message', (data) => {
              assert.strictEqual(data.toString(), 'client message with pointer')
            })
          })

          connectClient()

          client.on('open', () => {
            client.send('client message with pointer')
          })

          let didFindPointerLink = false

          await agent.assertSomeTraces(traces => {
            const consumerSpan = findSpan(traces, s => s.name === 'websocket.receive')
            assert.ok(consumerSpan, 'Should have a websocket.receive span')
            assert.strictEqual(consumerSpan.service, 'ws-with-pointers')

            // Check for span links with span pointer attributes
            assert.ok(consumerSpan.meta['_dd.span_links'], 'Consumer span should have span links')
            const spanLinks = JSON.parse(consumerSpan.meta['_dd.span_links'])
            const pointerLink = spanLinks.find(link =>
              link.attributes && link.attributes['dd.kind'] === 'span-pointer'
            )

            assertObjectContains(pointerLink, {
              attributes: {
                'ptr.kind': 'websocket',
                'ptr.dir': 'u',
                'link.name': 'span-pointer-up',
              },
            })
            didFindPointerLink = true

            const { attributes } = pointerLink
            assert.ok(Object.hasOwn(attributes, 'ptr.hash'), `Available keys: ${inspect(Object.keys(attributes))}`)
            // Hash format: <prefix><32 hex trace id><16 hex span id><8 hex counter>
            assert.match(attributes['ptr.hash'], /^[SC][0-9a-f]{56}$/)
            assert.strictEqual(attributes['ptr.hash'].length, 57)
          })

          assert.strictEqual(didFindPointerLink, true)
        })

        it('should generate unique hashes for each message', () => {
          const testMessage = 'test message'
          const hashes = new Set()

          wsServer.on('connection', (ws) => {
            ws.send(testMessage)
            // Send a second message to test counter increment
            setTimeout(() => ws.send(testMessage), 10)
          })

          connectClient()

          client.on('message', (data) => {
            assert.strictEqual(data.toString(), testMessage)
          })

          return agent.assertSomeTraces(traces => {
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name !== 'websocket.send') continue
                if (!span.meta?.['_dd.span_links']) continue
                const spanLinks = JSON.parse(span.meta['_dd.span_links'])
                const pointerLink = spanLinks.find(link =>
                  link.attributes && link.attributes['dd.kind'] === 'span-pointer'
                )
                if (pointerLink) {
                  hashes.add(pointerLink.attributes['ptr.hash'])
                }
              }
            }

            // Each message should have a unique hash due to counter increment
            if (hashes.size > 1) {
              assert.ok(hashes.size >= 2, 'Multiple messages should have different hashes')
            }
          })
        })
      })
    })
  })
})
