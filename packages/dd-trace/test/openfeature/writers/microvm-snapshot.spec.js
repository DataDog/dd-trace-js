'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const { channel } = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')
const { createFrozenError } = require('../../../src/microvm-lifecycle')
const { createWorkerState } = require('../../../src/openfeature/writers/flag-evaluation-telemetry')
const telemetryMetrics = require('../../../src/telemetry/metrics')

const writers = '../../../src/openfeature/writers/'
const ddTrace = Symbol.for('dd-trace')
const freezeCh = channel('datadog:microvm:freeze')
const thawCh = channel('datadog:microvm:thaw')
const identityRefreshCh = channel('datadog:identity:refresh')

describe('OpenFeature writers across a MicroVM snapshot', () => {
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers()
  })

  afterEach(() => {
    clock.restore()
    telemetryMetrics.manager.namespace('general').reset()
  })

  describe('base writer', () => {
    let log
    let request
    let writer

    beforeEach(() => {
      log = { debug: sinon.spy(), error: sinon.spy(), warn: sinon.spy() }
      request = sinon.stub().yieldsAsync(null, 'OK', 202)
      const BaseFFEWriter = proxyquire(writers + 'base', {
        '../../exporters/common/request': request,
        '../../log': log,
      })
      writer = new BaseFFEWriter({ config: { url: new URL('http://localhost:8126') }, endpoint: '/exposures' })
    })

    afterEach(() => {
      writer.destroy()
    })

    for (const hasFallback of [true, false]) {
      it(`keeps the route after a send refused by the freeze (fallback=${hasFallback})`, async () => {
        const localUrl = new URL('http://localhost:8126')
        const onFallback = sinon.spy()
        const onUnavailable = sinon.spy()
        request.onFirstCall().yieldsAsync(createFrozenError())
        writer._setRoutes({
          url: localUrl,
          endpoint: '/evp_proxy/v4/exposures',
          headers: {},
          onFallback,
          onUnavailable,
        }, hasFallback
          ? { url: new URL('https://event-platform-intake.datadoghq.com'), endpoint: '/exposures', headers: {} }
          : undefined)

        const onComplete = sinon.spy()
        writer._sendPayload('{"frozen":true}', 1, onComplete)
        await clock.tickAsync(0)

        sinon.assert.calledOnceWithExactly(onComplete, false)
        sinon.assert.notCalled(onFallback)
        sinon.assert.notCalled(onUnavailable)
        sinon.assert.notCalled(log.error)

        writer._sendPayload('{"next":true}', 1)
        await clock.tickAsync(0)

        sinon.assert.calledTwice(request)
        assert.strictEqual(request.secondCall.args[1].url, localUrl)
      })
    }

    it('drops the events buffered before the identity refresh', async () => {
      writer.append({ before: 'snapshot' })
      identityRefreshCh.publish()
      writer.flush()
      sinon.assert.notCalled(request)

      writer.append({ after: 'run' })
      writer.flush()
      await clock.tickAsync(0)

      sinon.assert.calledOnce(request)
      assert.deepStrictEqual(JSON.parse(request.firstCall.args[0]), [{ after: 'run' }])
    })

    it('stops listening for identity refreshes once destroyed', () => {
      writer.destroy()
      writer.append({ after: 'destroy' })
      identityRefreshCh.publish()
      assert.strictEqual(writer._buffer.length, 1)
    })
  })

  describe('exposures writer', () => {
    let request
    let writer

    beforeEach(() => {
      request = sinon.stub().yieldsAsync(null, 'OK', 202)
      const ExposuresWriter = proxyquire(writers + 'exposures', {
        './base': proxyquire(writers + 'base', { '../../exporters/common/request': request }),
      })
      writer = new ExposuresWriter({ url: new URL('http://localhost:8126'), service: 'test' })
    })

    afterEach(() => {
      writer.destroy()
    })

    /** @param {string} key */
    function exposure (key) {
      return { timestamp: 1, flag: { key }, allocation: { key: 'a' }, variant: { key: 'v' }, subject: { id: 's' } }
    }

    /** @returns {string[]} */
    function sentFlags () {
      return request.args.flatMap(([payload]) => JSON.parse(payload).exposures.map(item => item.flag.key))
    }

    it('drops the exposures held while delivery was disabled before the identity refresh', async () => {
      writer.append(exposure('before'))
      identityRefreshCh.publish()
      writer.setEnabled(true)
      writer.append(exposure('after'))
      writer.flush()
      await clock.tickAsync(10)

      assert.deepStrictEqual(sentFlags(), ['after'])
    })

    it('drops the batches queued for delivery before the identity refresh', async () => {
      // The first batch stays in flight, so the next one waits in the delivery queue.
      request.onFirstCall().callsFake(() => {})
      writer.setEnabled(true)
      writer.append(exposure('in-flight'))
      writer.flush()
      writer.append(exposure('queued'))
      writer.flush()
      identityRefreshCh.publish()
      request.firstCall.args[2](null, 'OK', 202)
      writer.append(exposure('after'))
      writer.flush()
      await clock.tickAsync(10)

      assert.deepStrictEqual(sentFlags(), ['in-flight', 'after'])
    })
  })

  describe('route discovery', () => {
    const cases = [
      { source: 'remote_config', direct: false },
      { source: 'agentless', direct: false },
      { source: 'agentless', direct: true },
    ]

    for (const { source, direct } of cases) {
      describe(`${source} source (direct route=${direct})`, () => {
        let config
        let discoverEVPProxy
        let notify
        let setEventDeliveryStrategy

        beforeEach(() => {
          config = { url: new URL('http://localhost:8126'), featureFlags: { DD_FEATURE_FLAGS_CONFIGURATION_SOURCE: source } }
          discoverEVPProxy = sinon.stub()
          discoverEVPProxy.onFirstCall().yields(createFrozenError())
          discoverEVPProxy.onSecondCall().yields(null, { url: config.url, basePath: '/evp_proxy/v2' })
          notify = sinon.spy()
          ;({ setEventDeliveryStrategy } = proxyquire(writers + 'util', {
            '../../evp_proxy/direct': {
              createDirectEVPRoute: () => direct
                ? { url: new URL('https://event-platform-intake.datadoghq.com'), basePath: '' }
                : undefined,
            },
            '../../evp_proxy/discovery': { discoverEVPProxy },
          }))
        })

        it('keeps the route undecided after a discovery refused by the freeze, then rediscovers on thaw', () => {
          const stop = setEventDeliveryStrategy(config, notify)
          sinon.assert.calledOnce(discoverEVPProxy)
          sinon.assert.notCalled(notify)

          thawCh.publish()
          thawCh.publish()

          sinon.assert.calledTwice(discoverEVPProxy)
          sinon.assert.calledOnce(notify)
          assert.strictEqual(notify.firstCall.args[0], true)
          assert.strictEqual(notify.firstCall.args[1].basePath, '/evp_proxy/v2')
          stop()
        })

        it('does not rediscover once stopped', () => {
          const stop = setEventDeliveryStrategy(config, notify)
          stop()
          thawCh.publish()
          sinon.assert.calledOnce(discoverEVPProxy)
          sinon.assert.notCalled(notify)
        })
      })
    }
  })

  describe('flag evaluation producer', () => {
    let frozen
    let workers
    let writer

    beforeEach(() => {
      frozen = false
      workers = []
      class Worker extends EventEmitter {
        constructor () {
          super()
          this.messages = []
          workers.push(this)
        }

        postMessage (message) {
          this.messages.push(structuredClone(message))
        }

        unref () {}
        ref () {}
        terminate () { this.emit('exit', 1) }
      }
      const Writer = proxyquire(writers + 'flag-evaluations', {
        'node:worker_threads': { Worker },
        '../../microvm-lifecycle': { isFrozen: () => frozen },
      })
      writer = new Writer({ url: new URL('http://localhost:8126'), service: 'test' })
      writer.setEnabled(true)
    })

    afterEach(() => {
      writer.destroy()
      clock.runAll()
    })

    function enqueue () {
      assert.strictEqual(writer.enqueue({ flagKey: 'flag', timestamp: 100, observeFullEvaluationData: false }), true)
    }

    /** @param {string} type */
    function messages (type) {
      return workers[0].messages.filter(message => message.type === type)
    }

    it('relays the freeze and the thaw to the worker', () => {
      enqueue()
      writer.flush()
      freezeCh.publish()
      thawCh.publish()
      assert.deepStrictEqual(workers[0].messages.slice(-2), [{ type: 'freeze' }, { type: 'thaw' }])
    })

    it('freezes a worker started while the MicroVM is frozen', () => {
      frozen = true
      enqueue()
      writer.flush()
      assert.deepStrictEqual(workers[0].messages[0], { type: 'freeze' })
    })

    it('drops the unsent batch and resets the worker on the identity refresh', () => {
      enqueue()
      writer.flush()
      enqueue()
      identityRefreshCh.publish()
      clock.tick(100)

      assert.strictEqual(messages('batch').length, 1)
      assert.deepStrictEqual(workers[0].messages.at(-1), { type: 'reset' })
      assert.ok(writer.hasCapacity())
    })

    it('stops relaying once destroyed', () => {
      enqueue()
      writer.flush()
      writer.destroy()
      const count = workers[0].messages.length
      freezeCh.publish()
      identityRefreshCh.publish()
      thawCh.publish()
      assert.strictEqual(workers[0].messages.length, count)
    })
  })

  describe('flag evaluation worker', () => {
    let descriptor
    let lifecycle
    let port
    let requests
    let state

    beforeEach(() => {
      requests = []
      lifecycle = { freeze: sinon.spy(), thaw: sinon.spy() }
      descriptor = Object.getOwnPropertyDescriptor(globalThis, ddTrace)
      Object.defineProperty(globalThis, ddTrace, { ...descriptor, writable: true })
      port = Object.assign(new EventEmitter(), { close: sinon.spy(), postMessage: sinon.spy() })
      state = createWorkerState()
      const telemetry = proxyquire(writers + 'flag-evaluation-telemetry', {})
      const Base = proxyquire(writers + 'base', {
        '../../exporters/common/request': (payload, options, callback) => {
          requests.push({ payload, options, callback })
        },
      })
      const Consumer = proxyquire(writers + 'flag-evaluation-consumer', {
        './base': Base,
        './flag-evaluation-telemetry': telemetry,
        './flag-evaluation-aggregation': proxyquire(writers + 'flag-evaluation-aggregation', {
          './flag-evaluation-telemetry': telemetry,
        }),
        './flag-evaluation-payload': proxyquire(writers + 'flag-evaluation-payload', {
          './flag-evaluation-telemetry': telemetry,
        }),
      })
      Consumer['@noCallThru'] = true
      proxyquire(writers + 'flag-evaluation-worker', {
        'node:worker_threads': {
          parentPort: port,
          workerData: {
            route: { url: 'http://localhost:8126/', basePath: '', id: 1, onUnavailable: true },
            context: { service: 'test' },
            state: state.buffer,
          },
        },
        './flag-evaluation-telemetry': telemetry,
        './flag-evaluation-consumer': Consumer,
        '../../microvm-lifecycle': lifecycle,
        '../../log/writer': { configure () {}, '@noCallThru': true },
      })
    })

    afterEach(() => {
      port.emit('message', { type: 'close' })
      Object.defineProperty(globalThis, ddTrace, descriptor)
    })

    function post () {
      Atomics.add(state, 0, 1)
      Atomics.add(state, 1, 1)
      port.emit('message', { type: 'batch', events: [{ flagKey: 'flag', timestamp: 100 }] })
    }

    it('applies the freeze and the thaw to its own lifecycle', () => {
      port.emit('message', { type: 'freeze' })
      sinon.assert.calledOnce(lifecycle.freeze)
      port.emit('message', { type: 'thaw' })
      sinon.assert.calledOnce(lifecycle.thaw)
    })

    it('drops the evaluations queued and aggregated before the reset', () => {
      post()
      clock.tick(0)
      post()
      port.emit('message', { type: 'reset' })
      port.emit('message', { type: 'flush' })

      assert.strictEqual(requests.length, 0)
      assert.deepStrictEqual([Atomics.load(state, 0), Atomics.load(state, 1)], [0, 0])

      post()
      port.emit('message', { type: 'flush' })
      assert.strictEqual(requests.length, 1)
      assert.strictEqual(JSON.parse(requests[0].payload).flagEvaluations[0].evaluation_count, 1)
      requests[0].callback(null, '', 202)
    })
  })
})
