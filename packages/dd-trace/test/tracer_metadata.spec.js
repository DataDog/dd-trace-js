'use strict'

const assert = require('node:assert/strict')
const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

describe('tracer_metadata', () => {
  let storeConfig
  let storeMetadataStub
  let TracerMetadataStub
  let processDiscoveryStub
  let libdatadogExtrasStub
  let dockerStub
  let processTagsStub
  let otelThreadCtxStub

  const baseConfig = {
    agent: { DD_AGENT_HOST: 'test-host' },
    serviceIdentity: {
      DD_TAGS: { 'runtime-id': 'test-runtime-id' },
      DD_SERVICE: 'test-service',
      DD_ENV: 'test-env',
      DD_VERSION: '1.0.0',
    },
    DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED: false,
    DD_TRACE_OTEL_CTX_ENABLED: false,
  }

  beforeEach(() => {
    storeMetadataStub = sinon.stub().returns({ handle: 'mock-handle' })
    TracerMetadataStub = sinon.stub()

    processDiscoveryStub = {
      TracerMetadata: TracerMetadataStub,
      storeMetadata: storeMetadataStub,
    }

    libdatadogExtrasStub = {
      maybeLoad: sinon.stub().withArgs('process-discovery').returns(processDiscoveryStub),
    }

    dockerStub = { containerId: undefined }
    processTagsStub = { serialized: 'tag1:val1,tag2:val2' }
    otelThreadCtxStub = {
      getThreadLocalMetadata: sinon.stub().returns({
        attributeKeys: ['datadog.thread_name'],
        schemaVersion: 'nodejs_v1_dev',
        extraAttributes: [
          { key: 'threadlocal.wrapped_object_offset', intValue: 24 },
        ],
      }),
    }

    storeConfig = proxyquire('../src/tracer_metadata', {
      '@datadog/libdatadog-extras': libdatadogExtrasStub,
      './exporters/common/docker': dockerStub,
      './process-tags': processTagsStub,
      './otel-thread-ctx': otelThreadCtxStub,
    })
  })

  afterEach(() => {
    sinon.restore()
  })

  it('calls storeMetadata with correct base fields', () => {
    storeConfig(baseConfig)

    sinon.assert.calledOnce(TracerMetadataStub)
    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[0], 'test-runtime-id')
    assert.strictEqual(args[2], 'test-host')
    assert.strictEqual(args[3], 'test-service')
    assert.strictEqual(args[4], 'test-env')
    assert.strictEqual(args[5], '1.0.0')

    sinon.assert.calledOnce(storeMetadataStub)
  })

  it('passes null when the service version is unavailable', () => {
    storeConfig({
      ...baseConfig,
      serviceIdentity: {
        ...baseConfig.serviceIdentity,
        DD_VERSION: undefined,
      },
    })

    assert.strictEqual(TracerMetadataStub.firstCall.args[5], null)
  })

  it('passes null for process_tags when propagateProcessTags is disabled', () => {
    storeConfig({ ...baseConfig, DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED: false })

    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[6], null)
  })

  it('passes serialized process tags when propagateProcessTags is enabled', () => {
    storeConfig({ ...baseConfig, DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED: true })

    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[6], 'tag1:val1,tag2:val2')
  })

  it('passes container_id when available', () => {
    dockerStub.containerId = 'abc123container'

    storeConfig(baseConfig)

    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[7], 'abc123container')
  })

  it('passes null for container_id when not in a container', () => {
    dockerStub.containerId = undefined

    storeConfig(baseConfig)

    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[7], null)
  })

  it('passes undefined for threadlocal_metadata when DD_TRACE_OTEL_CTX_ENABLED is false', () => {
    storeConfig(baseConfig)
    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[8], undefined)
    sinon.assert.notCalled(otelThreadCtxStub.getThreadLocalMetadata)
  })

  it('passes the OTEP-4947 process-context snapshot when DD_TRACE_OTEL_CTX_ENABLED is true', () => {
    storeConfig({ ...baseConfig, DD_TRACE_OTEL_CTX_ENABLED: true })
    const args = TracerMetadataStub.firstCall.args
    sinon.assert.calledOnce(otelThreadCtxStub.getThreadLocalMetadata)
    assert.deepStrictEqual(args[8], {
      attributeKeys: ['datadog.thread_name'],
      schemaVersion: 'nodejs_v1_dev',
      extraAttributes: [
        { key: 'threadlocal.wrapped_object_offset', intValue: 24 },
      ],
    })
  })

  it('passes undefined when getThreadLocalMetadata is unavailable (e.g. no pprof)', () => {
    otelThreadCtxStub.getThreadLocalMetadata.returns(undefined)
    storeConfig({ ...baseConfig, DD_TRACE_OTEL_CTX_ENABLED: true })
    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[8], undefined)
  })

  it('passes null for service when DD_SERVICE is falsy', () => {
    storeConfig({
      ...baseConfig,
      serviceIdentity: { ...baseConfig.serviceIdentity, DD_SERVICE: undefined },
    })

    const args = TracerMetadataStub.firstCall.args
    assert.strictEqual(args[3], null)
  })

  it('returns undefined and does not throw when process-discovery is unavailable', () => {
    libdatadogExtrasStub.maybeLoad.returns(undefined)

    const result = storeConfig(baseConfig)
    assert.strictEqual(result, undefined)
  })

  it('returns undefined and does not throw when libdatadog throws', () => {
    const storeConfigWithThrow = proxyquire('../src/tracer_metadata', {
      '@datadog/libdatadog-extras': { maybeLoad: () => { throw new Error('load error') } },
      './exporters/common/docker': dockerStub,
      './process-tags': processTagsStub,
    })

    const result = storeConfigWithThrow(baseConfig)
    assert.strictEqual(result, undefined)
  })
})
