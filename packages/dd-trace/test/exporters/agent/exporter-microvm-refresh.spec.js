'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const msgpack = require('@msgpack/msgpack')
const { channel } = require('dc-polyfill')

require('../../setup/core')
const id = require('../../../src/id')

const load = proxyquire.noPreserveCache()
const identityRefreshChannel = channel('datadog:identity:refresh')

describe('AgentExporter on a MicroVM identity refresh', () => {
  let clock
  let exporter
  let request

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    request = sinon.stub().yields(null, '{}', 200)
    const Writer = load('../../../src/exporters/agent/writer', { '../common/request': request })
    const Exporter = load('../../../src/exporters/agent/index', { './writer': Writer })
    exporter = new Exporter({
      url: new URL('http://127.0.0.1:8126'),
      protocolVersion: '0.4',
      flushInterval: 1000,
    }, { update: sinon.spy() })
  })

  afterEach(() => {
    clock.restore()
  })

  /**
   * @param {string} name
   * @returns {object[]}
   */
  function trace (name) {
    return [{
      trace_id: id(),
      span_id: id(),
      parent_id: id('0'),
      name,
      resource: name,
      service: 'test-service',
      error: 0,
      meta: {},
      metrics: {},
      start: 1,
      duration: 1,
      links: [],
    }]
  }

  /**
   * @returns {string[][]} Span names of each request, one array per request
   */
  function sentSpanNames () {
    return request.args.map(([data]) => {
      const traces = msgpack.decode(Buffer.isBuffer(data) ? data : Buffer.concat(data), { useBigInt64: true })
      return traces.flatMap(spans => spans.map(span => span.name))
    })
  }

  it('does not send spans exported before the refresh', () => {
    exporter.export(trace('before-refresh'))

    identityRefreshChannel.publish({ tags: {} })
    exporter.flush()

    assert.deepStrictEqual(sentSpanNames(), [])
  })

  it('sends only the spans exported after the refresh on the next timer flush', () => {
    exporter.export(trace('before-refresh'))

    identityRefreshChannel.publish({ tags: {} })
    exporter.export(trace('after-refresh'))
    clock.tick(1000)

    assert.deepStrictEqual(sentSpanNames(), [['after-refresh']])
  })

  it('sends every exported span without a refresh', () => {
    exporter.export(trace('first'))
    exporter.export(trace('second'))
    clock.tick(1000)

    assert.deepStrictEqual(sentSpanNames(), [['first', 'second']])
  })
})
