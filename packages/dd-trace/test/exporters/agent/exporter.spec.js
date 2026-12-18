'use strict'

const assert = require('node:assert/strict')
const URL = require('url').URL

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../../setup/core')
const TelemetryDeliveryTracker = require('../../../src/serverless/telemetry-delivery-tracker')

describe('Exporter', () => {
  let url
  let agent
  let flushInterval
  let flush
  let Exporter
  let exporter
  let Writer
  let writer
  let prioritySampler
  let span
  let writerOptions
  let createServerlessDeliveryTracker

  beforeEach(() => {
    url = 'http://www.example.com:8126'
    agent = {
      DD_TRACE_AGENT_PROTOCOL_VERSION: '0.4',
      DD_TRACE_AGENT_URL: url,
    }
    flushInterval = 1000
    flush = { DD_TRACE_FLUSH_INTERVAL: flushInterval }
    span = {}
    writer = {
      append: sinon.spy(),
      flush: sinon.spy(),
      setUrl: sinon.spy(),
    }
    prioritySampler = {}
    Writer = sinon.stub().callsFake(options => {
      writerOptions = options
      return writer
    })
    createServerlessDeliveryTracker = sinon.stub()

    Exporter = proxyquire('../../../src/exporters/agent', {
      './writer': Writer,
      '../../serverless': { createServerlessDeliveryTracker },
    })
  })

  it('should pass computed stats header through to writer', () => {
    const stats = { DD_TRACE_STATS_COMPUTATION_ENABLED: true }
    exporter = new Exporter({ agent, tracing: {}, flush, stats }, prioritySampler)
    sinon.assert.calledWithMatch(Writer, {
      headers: {
        'Datadog-Client-Computed-Stats': 'yes',
      },
    })
  })

  it('should pass computed stats header through to writer if APM Tracing is disabled', () => {
    const stats = { DD_TRACE_STATS_COMPUTATION_ENABLED: false }
    const apmTracingEnabled = false
    exporter = new Exporter({
      agent: { DD_TRACE_AGENT_URL: url },
      flush,
      stats,
      tracing: { DD_APM_TRACING_ENABLED: apmTracingEnabled },
    }, prioritySampler)

    sinon.assert.calledWithMatch(Writer, {
      headers: {
        'Datadog-Client-Computed-Stats': 'yes',
      },
    })
  })

  it('should forward an IPv6 agent URL to the writer', () => {
    const stats = { DD_TRACE_STATS_COMPUTATION_ENABLED: true }
    const url = new URL('http://[::1]:8126/')
    exporter = new Exporter({
      agent: { ...agent, DD_TRACE_AGENT_URL: url }, tracing: {}, flush, stats,
    }, prioritySampler)
    sinon.assert.calledWithMatch(Writer, { url })
  })

  describe('when interval is set to a positive number', () => {
    beforeEach(() => {
      exporter = new Exporter({ agent, tracing: {}, flush }, prioritySampler)
    })

    it('should pass the interval to the writer', () => {
      assert.strictEqual(writerOptions.flushInterval, flushInterval)
    })

    it('should not flush if export has not been called', (done) => {
      exporter = new Exporter({ agent, tracing: {}, flush }, prioritySampler)
      setTimeout(() => {
        sinon.assert.notCalled(writer.flush)
        done()
      }, flushInterval + 100)
    })

    it('should flush after the configured interval if a payload has been exported', (done) => {
      exporter = new Exporter({ agent, tracing: {}, flush }, prioritySampler)
      exporter.export([{}])
      setTimeout(() => {
        sinon.assert.called(writer.flush)
        done()
      }, flushInterval + 100)
    })

    describe('export', () => {
      beforeEach(() => {
        span = {}
      })

      it('should export a span', () => {
        writer.length = 0
        exporter.export([span])

        sinon.assert.calledWith(writer.append, [span])
      })
    })
  })

  describe('when interval is set to 0', () => {
    beforeEach(() => {
      exporter = new Exporter({ agent, tracing: {}, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } })
    })

    it('should pass the interval to the writer', () => {
      assert.strictEqual(writerOptions.flushInterval, 0)
    })

    it('should flush right away when interval is set to 0', () => {
      exporter.export([span])
      sinon.assert.called(writer.flush)
    })
  })

  describe('flush', () => {
    beforeEach(() => {
      createServerlessDeliveryTracker.returns(new TelemetryDeliveryTracker())
    })

    it('waits for trace exports already in flight', () => {
      const callbacks = []
      writer.flush = sinon.spy(done => {
        writerOptions.deliveryTracker.track(callback => callbacks.push(callback), done)
      })
      exporter = new Exporter({ agent, tracing: {}, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } }, prioritySampler)
      const flushed = sinon.spy()

      exporter.export([span])
      exporter.flush(flushed)

      callbacks[1]()
      sinon.assert.notCalled(flushed)
      callbacks[0]()
      sinon.assert.calledOnce(flushed)
    })

    it('waits for an encoder-triggered writer flush already in flight', () => {
      const callbacks = []
      const flushDirect = sinon.spy(done => callbacks.push(done))
      writer.flushDirect = flushDirect
      writer.flush = sinon.spy(done => writerOptions.deliveryTracker.track(flushDirect, done))
      exporter = new Exporter({ agent, tracing: {}, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } }, prioritySampler)
      const flushed = sinon.spy()

      // This is the path the encoder uses when it crosses its soft limit.
      exporter._writer.flush()
      exporter.flush(flushed)

      callbacks[1]()
      sinon.assert.notCalled(flushed)
      callbacks[0]()
      sinon.assert.calledOnce(flushed)
    })

    it('does not retain a failed writer flush', () => {
      writer.flush = sinon.stub()
      writer.flush.onFirstCall().throws(new Error('encode failed'))
      writer.flush.onSecondCall().callsFake(done => done())
      exporter = new Exporter({ agent, tracing: {}, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } }, prioritySampler)
      const flushed = sinon.spy()

      assert.throws(() => exporter.export([span]), /encode failed/)
      exporter.flush(flushed)

      sinon.assert.calledOnce(flushed)
    })

    it('waits for an earlier export when the boundary flush fails', () => {
      let inFlightDone
      writer.flush = sinon.stub()
      writer.flush.onFirstCall().callsFake(done => {
        writerOptions.deliveryTracker.track(callback => { inFlightDone = callback }, done)
      })
      writer.flush.onSecondCall().throws(new Error('encode failed'))
      exporter = new Exporter({ agent, tracing: {}, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } }, prioritySampler)
      const flushed = sinon.spy()

      exporter.export([span])
      exporter.flush(flushed)

      sinon.assert.notCalled(flushed)
      inFlightDone()
      sinon.assert.calledOnce(flushed)
    })

    it('waits for the boundary export without serverless retention', () => {
      createServerlessDeliveryTracker.resetBehavior()
      let complete
      writer.flush = sinon.stub().callsFake(done => { complete = done })
      exporter = new Exporter({ agent, tracing: {}, flush: { DD_TRACE_FLUSH_INTERVAL: 0 } }, prioritySampler)
      const flushed = sinon.spy()

      exporter.flush(flushed)

      sinon.assert.notCalled(flushed)
      complete()
      sinon.assert.calledOnce(flushed)
    })
  })

  describe('setUrl', () => {
    beforeEach(() => {
      exporter = new Exporter({ agent, tracing: {}, flush })
    })

    it('should set the URL on self and writer', () => {
      exporter.setUrl('http://example2.com')
      const url = new URL('http://example2.com')
      assert.deepStrictEqual(exporter._url, url)
      sinon.assert.calledWith(writer.setUrl, url)
    })
  })
})
