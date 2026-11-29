'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const { logs } = require('@opentelemetry/api-logs')
const { channel } = require('dc-polyfill')

require('../setup/core')
const { protoLogsService } = require('../../src/opentelemetry/otlp/protobuf_loader').getProtobufTypes()
const { getConfigFresh } = require('../helpers/config')

const identityRefreshChannel = channel('datadog:identity:refresh')

describe('OpenTelemetry Logs on a MicroVM identity refresh', () => {
  let clock
  let config
  let exportedBatches
  let originalEnv

  beforeEach(() => {
    originalEnv = { ...process.env }
    process.env.DD_LOGS_OTEL_ENABLED = 'true'
    process.env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE = '10'
    process.env.OTEL_BSP_SCHEDULE_DELAY = '1000'

    exportedBatches = []
    sinon.stub(http, 'request').callsFake((options, onResponse) => {
      const chunks = []
      const response = { statusCode: 200, on () {}, once () {}, setTimeout () {} }
      onResponse(response)
      return {
        write: data => chunks.push(data),
        end () {
          if (!options.path?.includes('/v1/logs')) return
          const decoded = protoLogsService.decode(Buffer.concat(chunks))
          exportedBatches.push(decoded.resourceLogs.flatMap(resource => resource.scopeLogs
            .flatMap(scope => scope.logRecords.map(record => record.body.stringValue))))
        },
        on () {},
        once () {},
        setTimeout () {},
      }
    })

    logs.disable()
    config = getConfigFresh()
    const load = proxyquire.noPreserveCache()
    load('../../src/opentelemetry/logs', {}).initializeOpenTelemetryLogs(config)
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    clock.restore()
    logs.getLoggerProvider().shutdown?.()
    logs.disable()
    sinon.restore()
    process.env = originalEnv
  })

  /**
   * @param {string} body
   */
  function emit (body) {
    logs.getLogger('test-logger').emit({ body })
  }

  it('does not export records queued before the refresh', () => {
    emit('before-refresh')

    identityRefreshChannel.publish(config)
    logs.getLoggerProvider().forceFlush()

    assert.deepStrictEqual(exportedBatches, [])
  })

  it('exports only the records emitted after the refresh', () => {
    emit('before-refresh')

    identityRefreshChannel.publish(config)
    emit('after-refresh')
    logs.getLoggerProvider().forceFlush()

    assert.deepStrictEqual(exportedBatches, [['after-refresh']])
  })

  it('exports every queued record without a refresh', () => {
    emit('first')
    emit('second')
    logs.getLoggerProvider().forceFlush()

    assert.deepStrictEqual(exportedBatches, [['first', 'second']])
  })

  it('times the next batch from the first record after the refresh, not from the dropped one', () => {
    emit('before-refresh')
    clock.tick(500)

    identityRefreshChannel.publish(config)
    emit('after-refresh')
    clock.tick(500)

    assert.deepStrictEqual(exportedBatches, [])

    clock.tick(500)

    assert.deepStrictEqual(exportedBatches, [['after-refresh']])
  })
})
