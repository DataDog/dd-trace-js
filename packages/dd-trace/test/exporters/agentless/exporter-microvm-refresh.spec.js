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

describe('AgentlessExporter on a MicroVM identity refresh', () => {
  let clock
  let exporter
  let sendV04

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    sendV04 = sinon.stub().callsArg(1)
    const Writer = load('../../../src/exporters/agentless/writer', {
      '@datadog/libdatadog': { createAgentlessExporter: () => ({ sendV04, close () {} }) },
      '../../config': () => ({ DD_API_KEY: 'test-api-key', service: 'test-service' }),
      '../common/proxy': { getHttpsProxyAgent () {} },
    })
    const Exporter = load('../../../src/exporters/agentless/index', { './writer': Writer })
    exporter = new Exporter({ site: 'datadoghq.com', flushInterval: 1000, tags: { 'runtime-id': 'test-id' } })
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
   * @returns {string[][]} Span names of each intake payload, one array per payload
   */
  function sentSpanNames () {
    return sendV04.args.map(([data]) => {
      const traces = msgpack.decode(data, { useBigInt64: true })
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
