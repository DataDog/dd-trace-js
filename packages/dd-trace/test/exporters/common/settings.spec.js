'use strict'

const assert = require('node:assert/strict')

const { describe, it, afterEach } = require('mocha')

require('../../setup/core')

const { defaults } = require('../../../src/config/defaults')
const { configure, settings } = require('../../../src/exporters/common/settings')

describe('exporter settings', () => {
  const initial = { ...settings }

  afterEach(() => {
    Object.assign(settings, initial)
  })

  // Requests sent before tracer.init(), or from worker threads without a tracer config, use these.
  it('defaults to the registered configuration defaults', () => {
    assert.deepStrictEqual({ ...settings }, {
      connectTimeoutMs: defaults['exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS'],
      timeoutMs: defaults['exporter.DD_TRACE_AGENT_TIMEOUT_MS'],
      maxBufferBytes: defaults['exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES'],
    })
  })

  it('takes the values from the tracer configuration', () => {
    configure({
      exporter: {
        DD_TRACE_AGENT_CONNECT_TIMEOUT_MS: 250,
        DD_TRACE_AGENT_TIMEOUT_MS: 5000,
        DD_TRACE_AGENT_MAX_BUFFER_BYTES: 1024,
      },
    })

    assert.deepStrictEqual({ ...settings }, {
      connectTimeoutMs: 250,
      timeoutMs: 5000,
      maxBufferBytes: 1024,
    })
  })
})
