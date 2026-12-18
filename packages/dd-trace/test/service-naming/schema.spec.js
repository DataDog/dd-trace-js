'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')

require('../setup/core')
const { getConfigFresh } = require('../helpers/config')
const SchemaDefinition = require('../../src/service-naming/schemas/definition')
const { httpPluginClientService } = require('../../src/service-naming/schemas/util')
const v0 = require('../../src/service-naming/schemas/v0')
const v1 = require('../../src/service-naming/schemas/v1')

describe('Service naming', () => {
  let singleton

  describe('Bun SQL', () => {
    for (const system of ['postgres', 'mysql', 'sqlite']) {
      it(`names ${system} queries using the selected schema`, () => {
        const opts = { tracerService: 'app', pluginConfig: {}, system }
        assert.equal(v0.getOpName('storage', 'client', 'bun-sql', opts), 'bun-sql.query')
        assert.equal(v0.getServiceName('storage', 'client', 'bun-sql', opts).name, `app-${system}`)
        assert.equal(v1.getOpName('storage', 'client', 'bun-sql', opts),
          `${system === 'postgres' ? 'postgresql' : system}.query`)
        assert.equal(v1.getServiceName('storage', 'client', 'bun-sql', opts).name, 'app')
        opts.pluginConfig.service = 'custom-db'
        assert.equal(v0.getServiceName('storage', 'client', 'bun-sql', opts).name, 'custom-db')
        assert.equal(v1.getServiceName('storage', 'client', 'bun-sql', opts).name, 'custom-db')
      })
    }
  })

  describe('Version selection', () => {
    beforeEach(() => {
      singleton = require('../../src/service-naming')
    })

    afterEach(() => {
      delete require.cache[require.resolve('../../src/service-naming')]
    })

    it('Should default to v0 when required', () => {
      assert.strictEqual(singleton.version, 'v0')
    })

    it('Should grab the version given by DD_TRACE_SPAN_ATTRIBUTE_SCHEMA', () => {
      singleton.configure({ tracing: { DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'MyShinyNewVersion' } })
      assert.strictEqual(singleton.version, 'MyShinyNewVersion')
    })

    it('uses the configured operation naming when integration service names are disabled', () => {
      const options = { awsService: 's3', operation: 'getObject', pluginConfig: {}, params: {} }
      for (const [spanAttributeSchema, operation] of [['v0', 'aws.request'], ['v1', 'aws.s3.request']]) {
        singleton.configure(getConfigFresh({
          service: 'test-service',
          spanAttributeSchema,
          spanRemoveIntegrationFromService: true,
        }))
        assert.strictEqual(singleton.opName('web', 'client', 'aws', options), operation)
        assert.strictEqual(singleton.serviceName('web', 'client', 'aws', options).name, 'test-service')
      }
    })

    describe('Name resolution proxy', () => {
      let singleton
      let versions
      const extra = { my: { extra: 'args' } }

      beforeEach(() => {
        versions = { v0: { getOpName: sinon.spy(), getServiceName: sinon.spy() } }
        singleton = require('../../src/service-naming')
        singleton.configure({
          tracing: { DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v0' },
          resource: { DD_SERVICE: 'test-service' },
        })
        singleton.schemas = versions
      })

      it('should forward additional args to opName', () => {
        singleton.opName('messaging', 'producer', 'redis', extra)
        sinon.assert.calledWith(versions.v0.getOpName, 'messaging', 'producer', 'redis', extra)
      })

      it('should forward additional args to serviceName and add configured service', () => {
        singleton.serviceName('messaging', 'producer', 'redis', extra)
        sinon.assert.calledWith(versions.v0.getServiceName,
          'messaging',
          'producer',
          'redis',
          {
            tracerService: 'test-service',
            ...extra,
          }
        )
      })
    })
  })

  describe('Naming schema definition', () => {
    const dummySchema = {
      messaging: {
        inbound: {
          kafka: {
            opName: sinon.spy(),
            serviceName: sinon.stub().returns('kafka-service'),
            serviceSource: sinon.stub().returns('kafka'),
          },
        },
      },
    }

    const resolver = new SchemaDefinition(dummySchema)
    const extra = { my: { extra: 'args' } }

    describe('Operation name getter', () => {
      it('should passthrough operation name arguments', () => {
        resolver.getOpName('messaging', 'inbound', 'kafka', extra)
        sinon.assert.calledWith(dummySchema.messaging.inbound.kafka.opName, extra)
      })
    })

    describe('Service name getter', () => {
      it('should add service name and passthrough service name arguments', () => {
        const opts = { tracerService: 'test-service', ...extra }
        const result = resolver.getServiceName('messaging', 'inbound', 'kafka', opts)
        sinon.assert.calledWith(dummySchema.messaging.inbound.kafka.serviceName, opts)
        sinon.assert.calledWith(dummySchema.messaging.inbound.kafka.serviceSource, opts)
        assert.deepStrictEqual(result, { name: 'kafka-service', source: 'kafka' })
      })
    })
  })

  describe('HTTP client service resolution', () => {
    it('should use the host when the port is missing', () => {
      assert.strictEqual(httpPluginClientService({
        tracerService: 'test-service',
        pluginConfig: { splitByDomain: true },
        sessionDetails: { host: 'example.com' },
      }), 'example.com')
    })
  })

  describe('AWS service resolution', () => {
    const awsName = (schema, pluginConfig, params) =>
      schema.getServiceName('web', 'client', 'aws', {
        tracerService: 'test',
        awsService: 's3',
        pluginConfig,
        params,
      })

    describe('v0', () => {
      it('appends the aws service to the default name', () => {
        assert.deepStrictEqual(awsName(v0, {}, {}), { name: 'test-aws-s3', source: 's3' })
      })

      it('lets a string service override every span', () => {
        assert.deepStrictEqual(awsName(v0, { service: 'custom' }, {}), { name: 'custom', source: 'opt.plugin' })
      })

      it('derives the name from a function service', () => {
        const service = params => (params.Bucket ? `s3-${params.Bucket}` : undefined)
        assert.deepStrictEqual(
          awsName(v0, { service }, { Bucket: 'b' }),
          { name: 's3-b', source: 'opt.plugin' }
        )
      })

      it('falls back to the default name on a nullish or non-string function result', () => {
        const nullish = awsName(v0, { service: () => undefined }, {})
        const nonString = awsName(v0, { service: () => 42 }, {})
        assert.strictEqual(nullish.name, 'test-aws-s3')
        assert.strictEqual(nonString.name, 'test-aws-s3')
      })
    })

    describe('v1', () => {
      it('uses the tracer service as the default name', () => {
        assert.deepStrictEqual(awsName(v1, {}, {}), { name: 'test', source: undefined })
      })

      it('lets a string service override every span', () => {
        assert.deepStrictEqual(awsName(v1, { service: 'custom' }, {}), { name: 'custom', source: 'opt.plugin' })
      })

      it('derives the name from a function service', () => {
        const service = params => (params.Bucket ? `s3-${params.Bucket}` : undefined)
        assert.deepStrictEqual(
          awsName(v1, { service }, { Bucket: 'b' }),
          { name: 's3-b', source: 'opt.plugin' }
        )
      })

      it('falls back to the tracer service on a nullish or non-string function result', () => {
        const nullish = awsName(v1, { service: () => undefined }, {})
        const nonString = awsName(v1, { service: () => 42 }, {})
        assert.strictEqual(nullish.name, 'test')
        assert.strictEqual(nonString.name, 'test')
      })
    })
  })
})
