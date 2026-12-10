'use strict'

const { describe, it, before } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const dc = require('dc-polyfill')

const telemetryLog = dc.channel('datadog:telemetry:log')

describe('Telemetry logs', () => {
  let telemetry
  let clock
  let start, send

  before(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
  })

  it('should be started and send logs when log received via the datadog:telemetry:log channel', () => {
    start = sinon.stub()
    send = sinon.spy()

    telemetry = proxyquire('../../../../src/telemetry/telemetry', {
      '../exporters/common/docker': {
        id () {
          return 'test docker id'
        },
      },
      './logs': {
        start,
        send,
      },
    })

    const config = {
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: 3000,
        DD_TELEMETRY_LOG_COLLECTION_ENABLED: true,
      },
      tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: '' },
      serviceIdentity: {
        DD_VERSION: '1.2.3-beta4',
        DD_ENV: 'preprod',
        DD_TAGS: { 'runtime-id': '1a2b3c' },
      },
      agent: {},
      appsec: { enabled: false, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: false },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }

    telemetry.start(config, {
      _pluginsByName: {},
    })

    telemetryLog.publish({ message: 'This is an Error', level: 'ERROR' })

    clock.tick(3000)

    sinon.assert.calledOnceWithExactly(start, config, undefined)
    sinon.assert.calledOnceWithMatch(send, config)
  })
})
