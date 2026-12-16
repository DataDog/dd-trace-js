'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const {
  DatadogNodeServerProvider,
  DependencyTelemetrySidecar,
} = require('../../../../vendor/dist/@datadog/openfeature-node-server')

require('../setup/core')

const RAW_EVALUATION_DATA_WARNING = 'Feature Flags: debug logging is enabled, so feature flag logs include raw ' +
  'evaluation data (targeting keys, evaluation context attributes, flag values, and default values) that may ' +
  'contain personal or sensitive information. Unset DD_TRACE_DEBUG when you no longer need it.'

describe('FlaggingProvider', () => {
  let FlaggingProvider
  let mockTracer
  let mockConfig
  let mockChannel
  let log
  let channelStub
  let configurationSource
  let mockEvalMetricsHook
  let mockEvalMetricsHookClass
  let mockDebugLoggingHook
  let mockDebugLoggingHookClass
  let mockSpanEnrichmentHook
  let mockSpanEnrichmentHookClass
  let debugChannel
  let mockDatadogTelemetryHook
  let mockDatadogTelemetryHookClass
  let dependencyTelemetrySidecarArguments

  beforeEach(() => {
    mockTracer = {
      _config: { service: 'test-service' },
    }

    mockConfig = {
      resource: { DD_SERVICE: 'test-service', DD_VERSION: '1.0.0', DD_ENV: 'test' },
      agent: { DD_TRACE_AGENT_URL: new URL('http://localhost:8126') },
      debug: true,
      DD_METRICS_OTEL_ENABLED: true,
      featureFlags: {
        DD_FLAGGING_EVALUATION_COUNTS_ENABLED: true,
        DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED: true,
        DD_EXPERIMENTAL_FLAGGING_PROVIDER_INITIALIZATION_TIMEOUT_MS: 30_000,
        DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED: true,
      },
    }

    mockChannel = {
      publish: sinon.spy(),
    }

    channelStub = sinon.stub().returns(mockChannel)
    configurationSource = {
      create: sinon.stub(),
    }

    log = {
      debug: sinon.spy(),
      info: sinon.spy(),
      error: sinon.spy(),
      warn: sinon.spy(),
    }

    mockEvalMetricsHook = {
      record: sinon.spy(),
    }
    mockEvalMetricsHookClass = sinon.stub().returns(mockEvalMetricsHook)

    mockDebugLoggingHook = {
      finally: sinon.spy(),
    }
    mockDebugLoggingHookClass = sinon.stub().returns(mockDebugLoggingHook)

    mockSpanEnrichmentHook = {
      destroy: sinon.spy(),
    }
    mockSpanEnrichmentHookClass = sinon.stub().returns(mockSpanEnrichmentHook)
    mockDatadogTelemetryHook = { destroy: sinon.spy() }
    mockDatadogTelemetryHookClass = sinon.stub().returns(mockDatadogTelemetryHook)
    dependencyTelemetrySidecarArguments = []
    class MockDependencyTelemetrySidecar extends DependencyTelemetrySidecar {
      constructor (...args) {
        super(...args)
        dependencyTelemetrySidecarArguments.push(args)
      }
    }
    debugChannel = { hasSubscribers: true }

    FlaggingProvider = proxyquire('../../src/openfeature/flagging_provider', {
      'dc-polyfill': {
        channel: channelStub,
      },
      '../log': log,
      '../log/channels': { debugChannel },
      './configuration_source': configurationSource,
      './eval-metrics-hook': mockEvalMetricsHookClass,
      './debug-logging-hook': mockDebugLoggingHookClass,
      './span-enrichment-hook': mockSpanEnrichmentHookClass,
      './writers/datadog-telemetry-hook': mockDatadogTelemetryHookClass,
      '../../../../vendor/dist/@datadog/openfeature-node-server': {
        DatadogNodeServerProvider,
        DependencyTelemetrySidecar: MockDependencyTelemetrySidecar,
      },
    })
  })

  describe('constructor', () => {
    it('should create exposure channel', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      assert.ok(provider)
      sinon.assert.calledWith(channelStub, 'ffe:exposure:submit')
    })

    it('should log debug message on creation', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      assert.ok(provider)
      sinon.assert.calledWith(log.debug,
        'Feature Flags: %s created (configuration source %s, sdk env=%s, initialization timeout %dms)',
        'FlaggingProvider', undefined, 'test', 30000)
    })

    it('logs the configuration source and an unset SDK environment', () => {
      mockConfig.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'
      delete mockConfig.resource.DD_ENV

      // eslint-disable-next-line no-new
      new FlaggingProvider(mockTracer, mockConfig)

      sinon.assert.calledWith(log.debug,
        'Feature Flags: %s created (configuration source %s, sdk env=%s, initialization timeout %dms)',
        'FlaggingProvider', 'remote_config', 'unset', 30000)
    })

    it('gives the debug hook access to the configuration used for evaluations', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)
      const configuration = { flags: {} }
      provider.setConfiguration(configuration)

      const [getConfiguration] = mockDebugLoggingHookClass.firstCall.args
      assert.strictEqual(getConfiguration(), configuration)
    })

    it('logs when the provider is closed', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      provider.onClose()

      sinon.assert.calledWith(log.debug, 'Feature Flags: provider closed')
    })
  })

  describe('hooks', () => {
    const assertTracerHooks = (provider, expected) => {
      assert.strictEqual(provider.hooks[0].constructor.name, 'ExposureLoggingHook')
      const tracerHooks = new Set([
        mockEvalMetricsHook,
        mockDebugLoggingHook,
        mockSpanEnrichmentHook,
        mockDatadogTelemetryHook,
      ])

      assert.deepStrictEqual(provider.hooks.filter(hook => tracerHooks.has(hook)), expected)
    }

    it('creates the Datadog telemetry hook when EVP or OTel evaluation counts are enabled', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)
      sinon.assert.calledOnce(mockDatadogTelemetryHookClass)
      assert.strictEqual(mockDatadogTelemetryHookClass.firstCall.args[0], mockConfig)
      assert.strictEqual(typeof mockDatadogTelemetryHookClass.firstCall.args[1].takeDependencyEvaluations, 'function')
      assert.strictEqual(mockDatadogTelemetryHookClass.firstCall.args[2], mockEvalMetricsHook)
      assert.deepStrictEqual(dependencyTelemetrySidecarArguments, [[true]])
      assert.ok(provider.hooks.includes(mockDatadogTelemetryHook))
      provider.onClose()
      provider.onClose()
      sinon.assert.calledOnce(mockDatadogTelemetryHook.destroy)

      mockDatadogTelemetryHookClass.resetHistory()
      mockConfig.featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED = false
      const disabled = new FlaggingProvider(mockTracer, mockConfig)
      assertTracerHooks(disabled, [
        mockEvalMetricsHook,
        mockDebugLoggingHook,
        mockSpanEnrichmentHook,
        mockDatadogTelemetryHook,
      ])
      sinon.assert.calledOnce(mockDatadogTelemetryHookClass)
      assert.strictEqual(mockDatadogTelemetryHookClass.firstCall.args[2], mockEvalMetricsHook)
      assert.deepStrictEqual(dependencyTelemetrySidecarArguments, [[true], [true]])
      disabled.onClose()
    })

    it('creates exactly one EvalMetricsHook when OTel metrics are enabled', () => {
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.calledOnceWithExactly(mockEvalMetricsHookClass, mockConfig)
      assert.strictEqual(mockDatadogTelemetryHookClass.firstCall.args[2], mockEvalMetricsHook)
    })

    it('keeps EvalMetricsHook independent of per-subject telemetry opt-out', () => {
      mockConfig.featureFlags.DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED = true

      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.calledOnceWithExactly(mockEvalMetricsHookClass, mockConfig)
      assert.strictEqual(mockDatadogTelemetryHookClass.firstCall.args[2], mockEvalMetricsHook)
    })

    it('does not create or register EvalMetricsHook unless OTel metrics are strictly enabled', () => {
      for (const enabled of [false, undefined, 'true', 1]) {
        mockConfig.DD_METRICS_OTEL_ENABLED = enabled
        const provider = new FlaggingProvider(mockTracer, mockConfig)

        assert.ok(!provider.hooks.includes(mockEvalMetricsHook))
        assert.strictEqual(mockDatadogTelemetryHookClass.lastCall.args[2], undefined)
      }

      sinon.assert.notCalled(mockEvalMetricsHookClass)
    })

    it('logs when evaluation metrics are disabled', () => {
      mockConfig.DD_METRICS_OTEL_ENABLED = false
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.calledWith(
        log.debug,
        'Feature Flags: evaluation metrics disabled; set %s=true to enable',
        'DD_METRICS_OTEL_ENABLED'
      )
    })

    it('keeps independently enabled span and Datadog telemetry hooks when OTel metrics are disabled', () => {
      mockConfig.DD_METRICS_OTEL_ENABLED = false
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      assertTracerHooks(provider, [mockDebugLoggingHook, mockSpanEnrichmentHook, mockDatadogTelemetryHook])
      sinon.assert.calledOnceWithExactly(mockSpanEnrichmentHookClass, mockTracer)
      sinon.assert.calledOnce(mockDatadogTelemetryHookClass)
      assert.strictEqual(mockDatadogTelemetryHookClass.firstCall.args[0], mockConfig)
      assert.strictEqual(typeof mockDatadogTelemetryHookClass.firstCall.args[1].takeDependencyEvaluations, 'function')
    })

    it('should create SpanEnrichmentHook with tracer when span enrichment is enabled', () => {
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.calledOnceWithExactly(mockSpanEnrichmentHookClass, mockTracer)
    })

    it('should not create SpanEnrichmentHook when span enrichment is disabled', () => {
      mockConfig.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED = false
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.notCalled(mockSpanEnrichmentHookClass)
    })

    it('should not create SpanEnrichmentHook when spanEnrichment config is missing', () => {
      delete mockConfig.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.notCalled(mockSpanEnrichmentHookClass)
    })

    it('registers the metrics, debug, span enrichment, and Datadog telemetry hooks when enabled', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      assertTracerHooks(provider, [
        mockEvalMetricsHook,
        mockDebugLoggingHook,
        mockSpanEnrichmentHook,
        mockDatadogTelemetryHook,
      ])
    })

    it('should register EvalMetricsHook and DebugLoggingHook when span enrichment is disabled', () => {
      mockConfig.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED = false
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      assertTracerHooks(provider, [mockEvalMetricsHook, mockDebugLoggingHook, mockDatadogTelemetryHook])
    })

    it('should register DebugLoggingHook when debug logging is enabled', () => {
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.calledOnceWithExactly(mockDebugLoggingHookClass, sinon.match.func)
    })

    it('should not register DebugLoggingHook when debug logging is disabled', () => {
      mockConfig.debug = false
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      sinon.assert.notCalled(mockDebugLoggingHookClass)
      assertTracerHooks(provider, [mockEvalMetricsHook, mockSpanEnrichmentHook, mockDatadogTelemetryHook])
    })

    it('should not register DebugLoggingHook when the debug channel has no subscribers', () => {
      debugChannel.hasSubscribers = false
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      sinon.assert.notCalled(mockDebugLoggingHookClass)
      assertTracerHooks(provider, [mockEvalMetricsHook, mockSpanEnrichmentHook, mockDatadogTelemetryHook])
    })

    it('warns once that debug logs include raw evaluation data when the DebugLoggingHook is registered', async () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)
      await provider.resolveBooleanEvaluation('flag', false, { targetingKey: 'user' })

      sinon.assert.calledOnceWithExactly(log.warn, RAW_EVALUATION_DATA_WARNING)
    })

    it('does not warn about raw evaluation data when the DebugLoggingHook is not registered', () => {
      mockConfig.debug = false
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      mockConfig.debug = true
      debugChannel.hasSubscribers = false
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.notCalled(log.warn)
    })

    it('should log info message when span enrichment is enabled', () => {
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.calledWith(log.info, '%s span enrichment enabled', 'FlaggingProvider')
    })

    it('should log info message when span enrichment is disabled', () => {
      mockConfig.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED = false
      new FlaggingProvider(mockTracer, mockConfig) // eslint-disable-line no-new

      sinon.assert.calledWith(log.info, '%s span enrichment disabled', 'FlaggingProvider')
    })
  })

  describe('onClose', () => {
    it('should call destroy on SpanEnrichmentHook when enabled', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      provider.onClose()

      sinon.assert.calledOnce(mockSpanEnrichmentHook.destroy)
    })

    it('should not throw when span enrichment is disabled', () => {
      mockConfig.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED = false
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      provider.onClose()

      sinon.assert.notCalled(mockSpanEnrichmentHook.destroy)
    })

    it('stops the attached configuration source', () => {
      const source = { start: sinon.spy(), stop: sinon.spy() }
      configurationSource.create.returns(source)
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      provider.onClose()

      sinon.assert.calledOnce(source.start)
      sinon.assert.calledOnce(source.stop)
    })

    it('applies source configurations through the provider boundary', () => {
      const source = { start: sinon.spy(), stop: sinon.spy() }
      configurationSource.create.returns(source)
      const provider = new FlaggingProvider(mockTracer, mockConfig)
      const ufc = { flags: {} }
      const applyConfiguration = configurationSource.create.firstCall.args[1]

      applyConfiguration(ufc)

      assert.strictEqual(provider.getConfiguration(), ufc)
    })

    it('closes owned resources only once', () => {
      const source = { start: sinon.spy(), stop: sinon.spy() }
      configurationSource.create.returns(source)
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      provider.onClose()
      provider.onClose()

      sinon.assert.calledOnce(source.stop)
      sinon.assert.calledOnce(mockSpanEnrichmentHook.destroy)
    })
  })

  describe('inheritance', () => {
    it('should extend DatadogNodeServerProvider', () => {
      const provider = new FlaggingProvider(mockTracer, mockConfig)

      assert.ok(provider instanceof DatadogNodeServerProvider)
    })
  })
})
