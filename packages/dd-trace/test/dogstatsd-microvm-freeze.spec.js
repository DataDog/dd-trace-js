'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('./setup/core')

const load = proxyquire.noPreserveCache().noCallThru()

describe('DogStatsDClient while the MicroVM is frozen', () => {
  let DogStatsDClient
  let lifecycle
  let log
  let request
  let udp4

  beforeEach(() => {
    udp4 = {
      send: sinon.stub().callsFake((_buffer, _offset, _length, _port, _host, done) => done?.()),
      on: sinon.stub(),
      unref: sinon.stub(),
    }
    const udp6 = { send: sinon.stub(), on: sinon.stub(), unref: sinon.stub() }
    const dgram = { createSocket: type => (type === 'udp6' ? udp6 : udp4) }
    log = { debug: sinon.stub(), error: sinon.stub() }
    request = sinon.stub().callsFake((_buffer, _options, callback) => callback(null, 'OK', 200))

    lifecycle = load('../src/microvm-lifecycle', {})
    DogStatsDClient = load('../src/dogstatsd', {
      dgram,
      './exporters/common/docker': {},
      './exporters/common/request': request,
      './flush': { registerTelemetryFlusher: sinon.stub() },
      './log': log,
      './microvm-lifecycle': lifecycle,
      './serverless': { createServerlessDeliveryTracker: () => undefined },
    }).DogStatsDClient
  })

  afterEach(() => {
    sinon.restore()
  })

  /**
   * @param {object} [options]
   */
  function createClient (options) {
    return new DogStatsDClient({
      host: '127.0.0.1',
      lookup: sinon.stub().callsFake((_host, callback) => callback(null, '127.0.0.1', 4)),
      port: 8125,
      tags: [],
      ...options,
    })
  }

  /**
   * @param {InstanceType<DogStatsDClient>} client
   */
  function flush (client) {
    return new Promise(resolve => client.flush(resolve))
  }

  it('sends nothing over UDP while frozen and drops the queue', async () => {
    const client = createClient()
    client.gauge('frozen.metric', 1)
    lifecycle.freeze()

    await flush(client)

    sinon.assert.notCalled(udp4.send)

    lifecycle.thaw()
    client.gauge('thawed.metric', 2)
    await flush(client)

    sinon.assert.calledOnce(udp4.send)
    assert.strictEqual(udp4.send.firstCall.args[0].toString(), 'thawed.metric:2|g\n')
  })

  it('sends nothing over UDP when a host lookup started before the freeze completes after it', async () => {
    let resolveLookup
    const client = createClient({
      host: 'agent.local',
      lookup: (_host, callback) => { resolveLookup = () => callback(null, '127.0.0.1', 4) },
    })
    client.gauge('pending.metric', 1)
    const flushed = flush(client)

    lifecycle.freeze()
    resolveLookup()
    await flushed

    sinon.assert.notCalled(udp4.send)
  })

  it('sends nothing over UDP when a host lookup started before the freeze completes after the thaw', async () => {
    let resolveLookup
    const client = createClient({
      host: 'agent.local',
      lookup: (_host, callback) => { resolveLookup = () => callback(null, '127.0.0.1', 4) },
    })
    client.gauge('pending.metric', 1)
    const flushed = flush(client)

    lifecycle.freeze()
    lifecycle.thaw()
    resolveLookup()
    await flushed

    sinon.assert.notCalled(udp4.send)
  })

  it('sends nothing over HTTP while frozen and drops the queue', async () => {
    const client = createClient({ metricsProxyUrl: 'http://127.0.0.1:8126' })
    client.gauge('frozen.metric', 1)
    lifecycle.freeze()

    await flush(client)

    sinon.assert.notCalled(request)
    sinon.assert.notCalled(udp4.send)

    lifecycle.thaw()
    client.gauge('thawed.metric', 2)
    await flush(client)

    sinon.assert.calledOnce(request)
    assert.strictEqual(request.firstCall.args[0].toString(), 'thawed.metric:2|g\n')
  })

  it('does not fall back to UDP or log when an HTTP send is cancelled by the freeze', async () => {
    request.callsFake((_buffer, _options, callback) => callback(lifecycle.createFrozenError()))
    const client = createClient({ metricsProxyUrl: 'http://127.0.0.1:8126' })
    client.gauge('cancelled.metric', 1)

    await flush(client)

    sinon.assert.calledOnce(request)
    sinon.assert.notCalled(udp4.send)
    sinon.assert.notCalled(log.error)
  })
})
