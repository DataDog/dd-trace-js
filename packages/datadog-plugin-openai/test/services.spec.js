'use strict'

const assert = require('node:assert/strict')

const sinon = require('sinon')
const proxyquire = require('proxyquire')

const { NoopExternalLogger } = require('../../dd-trace/src/external-logger/src')
const NoopDogStatsDClient = require('../../dd-trace/src/noop/dogstatsd')
const { getConfigFresh } = require('../../dd-trace/test/helpers/config')
const services = require('../src/services')

describe('Plugin', () => {
  describe('openai services', () => {
    afterEach(() => {
      services.shutdown()
      sinon.restore()
    })

    it('should initialize DogStatsDClient and ExternalLogger with explicit config values', () => {
      const flush = sinon.stub()
      const DogStatsDClient = sinon.stub().returns({
        flush,
      })
      const ExternalLogger = sinon.stub().returns({
        log: sinon.stub(),
      })
      const NoopDogStatsDClient = sinon.stub()
      const NoopExternalLogger = sinon.stub()
      const proxiedServices = proxyquire('../src/services', {
        '../../dd-trace/src/dogstatsd': { DogStatsDClient },
        '../../dd-trace/src/noop/dogstatsd': NoopDogStatsDClient,
        '../../dd-trace/src/external-logger/src': {
          ExternalLogger,
          NoopExternalLogger,
        },
      })
      const config = getConfigFresh({
        env: 'prod',
        hostname: 'foo',
        service: 'bar',
        version: '1.2.3',
      })

      proxiedServices.init({ ...config, DD_API_KEY: 'api-key' })

      sinon.assert.calledOnceWithExactly(DogStatsDClient, {
        host: config.dogstatsd.DD_DOGSTATSD_HOST,
        lookup: config.lookup,
        port: config.dogstatsd.DD_DOGSTATSD_PORT,
        tags: [
          'service:bar',
          'env:prod',
          'version:1.2.3',
        ],
      })
      sinon.assert.notCalled(NoopDogStatsDClient)
      sinon.assert.calledOnceWithExactly(ExternalLogger, {
        apiKey: 'api-key',
        ddsource: 'openai',
        hostname: 'foo',
        interval: 10_000,
        service: 'bar',
      })
      sinon.assert.notCalled(NoopExternalLogger)

      proxiedServices.shutdown()
    })

    it('should neither send anything nor start timers on Cloudflare Workers', () => {
      const clock = sinon.useFakeTimers()
      const workersServices = proxyquire('../src/services', {
        '../../datadog-core/src/cloudflare-workers': { IS_CLOUDFLARE_WORKERS: true },
      })

      const { logger, metrics } = workersServices.init({ ...getConfigFresh(), DD_API_KEY: 'api-key' })

      assert.ok(logger instanceof NoopExternalLogger)
      assert.ok(metrics instanceof NoopDogStatsDClient)
      assert.strictEqual(clock.countTimers(), 0)
    })

    describe('when unconfigured', () => {
      it('dogstatsd does not throw when missing .dogstatsd', () => {
        const service = services.init(getConfigFresh({
          hostname: 'foo',
          service: 'bar',
          apiKey: 'my api key',
          interval: 1000,
        }))

        service.metrics.increment('mykey')
        service.logger.log('hello')
      })

      it('logger does not throw', () => {
        const service = services.init(getConfigFresh({
          hostname: 'foo',
          service: 'bar',
          interval: 1000,
        }))

        service.logger.log('hello')
      })

      it('logger does not throw when passing in null', () => {
        const service = services.init(null)

        service.metrics.increment('mykey')
        service.logger.log('hello')
      })
    })
  })
})
