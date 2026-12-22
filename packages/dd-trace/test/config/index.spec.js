'use strict'

const { readFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const dns = require('node:dns')
const { once } = require('node:events')
const path = require('node:path')
const os = require('node:os')
const { inspect } = require('node:util')

const dc = require('dc-polyfill')
const sinon = require('sinon')
const { it, describe, beforeEach, afterEach } = require('mocha')
const context = describe
const proxyquire = require('proxyquire')
const { channel } = require('dc-polyfill')

require('../setup/core')
const exporters = require('../../../../ext/exporters')
const { defaults } = require('../../src/config/defaults')
const { getEnvironmentVariable, getEnvironmentVariables } = require('../../src/config/helper')
const { assertObjectContains } = require('../../../../integration-tests/helpers')
const applyConfigOverrides = require('../../../../scripts/release/apply-config-overrides')
const { DD_MAJOR } = require('../../../../version')
const StableConfig = require('../../src/config/stable')
const telemetryMetrics = require('../../src/telemetry/metrics')
const { getDynamicAtrBuckets } = require('../../src/ci-visibility/dynamic-atr-retries')

const baseConfigSchemaPath = process.env.DD_TEST_BASE_CONFIG_SCHEMA ?? '../../src/config/supported-configurations.json'

const GRPC_CLIENT_ERROR_STATUSES = defaults.DD_GRPC_CLIENT_ERROR_STATUSES
const GRPC_SERVER_ERROR_STATUSES = defaults.DD_GRPC_SERVER_ERROR_STATUSES

describe('Config', () => {
  let log
  let logWriter
  let pkg
  let env
  let fs
  let existsSyncParam
  let existsSyncReturn
  let updateConfig
  const isWindows = process.platform === 'win32'

  const RECOMMENDED_JSON_PATH = require.resolve('../../src/appsec/recommended.json')
  const RULES_JSON_PATH = require.resolve('../fixtures/config/appsec-rules.json')
  const BLOCKED_TEMPLATE_HTML_PATH = require.resolve('../fixtures/config/appsec-blocked-template.html')
  const BLOCKED_TEMPLATE_HTML = readFileSync(BLOCKED_TEMPLATE_HTML_PATH, { encoding: 'utf8' })
  const BLOCKED_TEMPLATE_JSON_PATH = require.resolve('../fixtures/config/appsec-blocked-template.json')
  const BLOCKED_TEMPLATE_JSON = readFileSync(BLOCKED_TEMPLATE_JSON_PATH, { encoding: 'utf8' })
  const BLOCKED_TEMPLATE_GRAPHQL_PATH = require.resolve('../fixtures/config/appsec-blocked-graphql-template.json')
  const BLOCKED_TEMPLATE_GRAPHQL = readFileSync(BLOCKED_TEMPLATE_GRAPHQL_PATH, { encoding: 'utf8' })

  const comparator = (a, b) => a.name.localeCompare(b.name) || a.origin.localeCompare(b.origin)

  function assertConfigUpdateContains (actual, expected) {
    for (const entry of expected) {
      const match = actual.find(actualEntry => actualEntry.name === entry.name && actualEntry.origin === entry.origin)

      assert.ok(match, `Expected update for ${entry.name} (${entry.origin})`)
      assertObjectContains(match, entry)
    }
  }

  /**
   * Telemetry keeps an entry per origin, and the entry with the highest `seq_id` is the reported value.
   *
   * @param {string} name
   */
  function getLatestConfigUpdate (name) {
    return updateConfig.lastCall.args[0]
      .filter(entry => entry.name === name)
      .reduce((latest, entry) => entry.seq_id > latest.seq_id ? entry : latest)
  }

  // Reload the config module with each call to getConfig to ensure we get a new instance of the config.
  const getConfig = (options, overrides = {}) => {
    const {
      ddMajor = DD_MAJOR,
    } = overrides

    log = proxyquire('../../src/log', {})
    sinon.spy(log, 'info')
    sinon.spy(log, 'warn')
    sinon.spy(log, 'error')
    logWriter = { warn: sinon.stub() }
    const loadParsers = proxyquire.noPreserveCache()
    const parsers = loadParsers('../../src/config/parsers', {})
    const loadSupportedConfigurations = proxyquire.noPreserveCache()
    const supportedConfigurations = loadSupportedConfigurations(baseConfigSchemaPath, {})
    applyConfigOverrides(supportedConfigurations.supportedConfigurations, ddMajor)
    const loadDefaults = proxyquire.noPreserveCache()
    const configDefaults = loadDefaults('../../src/config/defaults', {
      './supported-configurations.json': supportedConfigurations,
      '../log': log,
      './parsers': parsers,
    })
    const loadHelper = proxyquire.noPreserveCache()
    const configHelper = loadHelper('../../src/config/helper', {
      './supported-configurations.json': supportedConfigurations,
    })
    const loadServerless = proxyquire.noPreserveCache()
    const serverless = loadServerless('../../src/serverless', {})
    const loadConfig = proxyquire.noPreserveCache()
    const createConfig = loadConfig('../../src/config', {
      './defaults': configDefaults,
      '../log': log,
      '../log/writer': logWriter,
      '../telemetry': { updateConfig },
      '../serverless': serverless,
      'node:fs': fs,
      './helper': configHelper,
      '../pkg': pkg,
      '../../../../version': { DD_MAJOR: ddMajor },
    })
    return createConfig(options)
  }

  beforeEach(() => {
    pkg = {
      name: '',
      version: '',
    }

    updateConfig = sinon.stub()

    env = process.env
    process.env = {}
    fs = {
      existsSync: (param) => {
        existsSyncParam = param
        return existsSyncReturn
      },
      rmSync,
      mkdtempSync,
      writeFileSync,
    }
  })

  afterEach(() => {
    updateConfig.reset()
    process.env = env
    existsSyncParam = undefined
  })

  describe('config-helper', () => {
    for (const ddMajor of [5, 6, 7]) {
      it(`uses the v${ddMajor} Electron default`, () => {
        const config = getConfig({}, { ddMajor })

        assert.strictEqual(config.DD_TRACE_ELECTRON_ENABLED, ddMajor < 7)
        assertConfigUpdateContains(updateConfig.lastCall.args[0], [
          { name: 'DD_TRACE_ELECTRON_ENABLED', value: ddMajor < 7, origin: 'default' },
        ])
      })
    }

    it('enables tRPC tracing by default', () => {
      assert.strictEqual(getConfig().DD_TRACE_TRPC_ENABLED, true)
    })

    for (const value of ['false', '0', 'true', '1']) {
      it(`reads DD_TRACE_TRPC_ENABLED=${value}`, () => {
        process.env.DD_TRACE_TRPC_ENABLED = value

        assert.strictEqual(getConfig().DD_TRACE_TRPC_ENABLED, value === 'true' || value === '1')
      })
    }

    it('should throw when accessing unknown configuration', () => {
      assert.throws(
        () => getEnvironmentVariable('DD_UNKNOWN_CONFIG'),
        /Missing DD_UNKNOWN_CONFIG env\/configuration in "supported-configurations.json" file./
      )
    })

    it('leaves the private parallelization runtime parameters unset by default', () => {
      const config = getConfig()

      assert.strictEqual(config._DD_TEST_PARALLELIZATION_METADATA_FILE, undefined)
      assert.strictEqual(getEnvironmentVariable('_DD_TEST_PARALLELIZATION_METADATA_FILE'), undefined)
      assert.strictEqual(config._DD_TEST_PARALLELIZATION_ENABLED, undefined)
      assert.strictEqual(getEnvironmentVariable('_DD_TEST_PARALLELIZATION_ENABLED'), undefined)
    })

    it('reads the internal parallelization runtime parameters', () => {
      process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
      process.env._DD_TEST_PARALLELIZATION_METADATA_FILE = '/tmp/plan-metadata.json'
      assert.strictEqual(getEnvironmentVariable('_DD_TEST_PARALLELIZATION_METADATA_FILE'), '/tmp/plan-metadata.json')
      assert.strictEqual(getEnvironmentVariable('_DD_TEST_PARALLELIZATION_ENABLED'), 'true')
    })

    it('should return aliased value', () => {
      process.env.DATADOG_API_KEY = '12345'
      assert.strictEqual(getEnvironmentVariable('DATADOG_API_KEY'), '12345')
      assert.strictEqual(getEnvironmentVariable('DD_API_KEY'), '12345')
      const { DD_API_KEY, DATADOG_API_KEY } = getEnvironmentVariables()
      assert.strictEqual(DATADOG_API_KEY, undefined)
      assert.strictEqual(DD_API_KEY, getEnvironmentVariable('DD_API_KEY'))
      delete process.env.DATADOG_API_KEY
    })

    const itLegacyAlias = DD_MAJOR < 6 ? it : it.skip
    const itV6Filter = DD_MAJOR >= 6 ? it : it.skip

    itLegacyAlias('should log deprecation warning for deprecated configurations', async () => {
      process.env.DD_PROFILING_EXPERIMENTAL_ENDPOINT_COLLECTION_ENABLED = 'true'
      getEnvironmentVariables()
      const [warning] = await once(process, 'warning')
      assert.strictEqual(warning.name, 'DeprecationWarning')
      assert.match(
        warning.message,
        /variable DD_PROFILING_EXPERIMENTAL_ENDPOINT_COLLECTION_ENABLED .+ DD_PROFILING_ENDPOINT_COLLECTION_ENABLED instead/
      )
      assert.strictEqual(warning.code, 'DATADOG_DD_PROFILING_EXPERIMENTAL_ENDPOINT_COLLECTION_ENABLED')
    })

    itLegacyAlias(
      'should set new runtimeMetricsRuntimeId from deprecated DD_TRACE_EXPERIMENTAL_RUNTIME_ID_ENABLED',
      async () => {
        process.env.DD_TRACE_EXPERIMENTAL_RUNTIME_ID_ENABLED = 'true'
        assert.strictEqual(process.env.DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED, undefined)
        const config = getConfig()
        assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED, true)
        assert.strictEqual(getEnvironmentVariable('DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED'), 'true')
        delete process.env.DD_TRACE_EXPERIMENTAL_RUNTIME_ID_ENABLED

        const [warning] = await once(process, 'warning')
        assert.strictEqual(warning.name, 'DeprecationWarning')
        assert.match(
          warning.message,
          /variable DD_TRACE_EXPERIMENTAL_RUNTIME_ID_ENABLED .+ DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED instead/
        )
      })

    const loadFreshHelper = () => {
      const loadSupportedConfigurations = proxyquire.noPreserveCache()
      const fresh = loadSupportedConfigurations('../../src/config/supported-configurations.json', {})
      const loadHelper = proxyquire.noPreserveCache()
      return loadHelper('../../src/config/helper', {
        './supported-configurations.json': fresh,
      })
    }

    itV6Filter('drops the deprecated DD_PROFILING_EXPERIMENTAL_* aliases without rewriting them', () => {
      const helper = loadFreshHelper()
      const envs = helper.getEnvironmentVariables({
        DD_PROFILING_EXPERIMENTAL_CODEHOTSPOTS_ENABLED: 'true',
        DD_PROFILING_EXPERIMENTAL_CPU_ENABLED: 'true',
        DD_PROFILING_EXPERIMENTAL_ENDPOINT_COLLECTION_ENABLED: 'true',
        DD_PROFILING_EXPERIMENTAL_TIMELINE_ENABLED: 'true',
      })
      for (const canonical of [
        'DD_PROFILING_CODEHOTSPOTS_ENABLED',
        'DD_PROFILING_CPU_ENABLED',
        'DD_PROFILING_ENDPOINT_COLLECTION_ENABLED',
        'DD_PROFILING_TIMELINE_ENABLED',
      ]) {
        assert.strictEqual(envs[canonical], undefined, `${canonical} should not be populated from a dropped alias`)
      }
    })

    itV6Filter('drops the deprecated DD_TRACE_EXPERIMENTAL_RUNTIME_ID_ENABLED alias', () => {
      const helper = loadFreshHelper()
      const envs = helper.getEnvironmentVariables({ DD_TRACE_EXPERIMENTAL_RUNTIME_ID_ENABLED: 'true' })
      assert.strictEqual(envs.DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED, undefined)
    })

    itV6Filter('rejects access to the dropped DD_PROFILING_EXPERIMENTAL_CPU_ENABLED key', () => {
      const helper = loadFreshHelper()
      assert.throws(
        () => helper.getEnvironmentVariable('DD_PROFILING_EXPERIMENTAL_CPU_ENABLED'),
        /Missing DD_PROFILING_EXPERIMENTAL_CPU_ENABLED env\/configuration in "supported-configurations.json" file./
      )
    })

    it('does not retain any internalPropertyName entries in supported-configurations.json', () => {
      const { supportedConfigurations } = require('../../src/config/supported-configurations.json')
      const offenders = []
      for (const [canonicalName, entries] of Object.entries(supportedConfigurations)) {
        for (const entry of entries) {
          if (entry.internalPropertyName !== undefined) {
            offenders.push(`${canonicalName} -> ${entry.internalPropertyName}`)
          }
        }
      }
      assert.deepStrictEqual(offenders, [], 'internalPropertyName is replaced by namespace or the canonical name')
    })

    it('loads v5 config repeatedly after security controls are restored', () => {
      const firstConfig = getConfig(undefined, { ddMajor: 5 })
      const secondConfig = getConfig(undefined, { ddMajor: 5 })

      assert.strictEqual(firstConfig.iast.DD_IAST_SECURITY_CONTROLS_CONFIGURATION, undefined)
      assert.strictEqual(secondConfig.iast.DD_IAST_SECURITY_CONTROLS_CONFIGURATION, undefined)
    })

    it('should pass through random envs', async () => {
      process.env.FOOBAR = 'true'
      const { FOOBAR } = getEnvironmentVariables()
      assert.strictEqual(FOOBAR, 'true')
      assert.strictEqual(getEnvironmentVariable('FOOBAR'), FOOBAR)
      delete process.env.FOOBAR
    })
  })

  describe('property surface', () => {
    // Mirror of the runtime-only fields in `ConfigProperties` (config-types.d.ts).
    const INTERNAL_RUNTIME_PROPERTIES = [
      'debug',
      'isServiceNameInferred',
      'sampler',
      'stableConfig',
    ]

    it('does not expose own properties beyond supported-configurations.json and index.d.ts', () => {
      // Top-level segment only: nested defaults (e.g. `foo.bar`) live as `foo` on the instance.
      const known = new Set(Object.keys(defaults).map(name => name.split('.', 1)[0]))
      for (const name of INTERNAL_RUNTIME_PROPERTIES) {
        known.add(name)
      }

      const config = getConfig()
      const unknownConfigurations = Object.keys(config).filter(name => !known.has(name))

      assert.deepStrictEqual(unknownConfigurations, [], 'Unknown Config properties detected.\n' +
        'Add it to supported-configurations.json (or index.d.ts), if it truly is a Config property.\n' +
        'Otherwise, remove / handle elsewhere. This reports telemetry about unrecognized properties.')
    })
  })

  it('should initialize its own logging config based off the loggers config', () => {
    process.env.DD_TRACE_DEBUG = 'true'
    process.env.DD_TRACE_LOG_LEVEL = 'error'

    const config = getConfig()

    assertObjectContains(config, {
      debug: true,
      logger: undefined,
      logging: {
        DD_TRACE_LOG_LEVEL: 'error',
      },
    })
  })

  describe('DD_MCP_ENRICHMENT_ENABLED', () => {
    it('defaults to true', () => {
      assert.strictEqual(getConfig().mcp.DD_MCP_ENRICHMENT_ENABLED, true)
    })

    it('can be disabled with the environment variable', () => {
      process.env.DD_MCP_ENRICHMENT_ENABLED = 'false'

      assert.strictEqual(getConfig().mcp.DD_MCP_ENRICHMENT_ENABLED, false)
    })
  })

  describe('DD_MCP_CAPTURE_INTENT', () => {
    it('has no default, so MCP enrichment decides', () => {
      assert.strictEqual(getConfig().mcp.DD_MCP_CAPTURE_INTENT, undefined)
    })

    it('can be set with the environment variable', () => {
      process.env.DD_MCP_CAPTURE_INTENT = 'false'

      assert.strictEqual(getConfig().mcp.DD_MCP_CAPTURE_INTENT, false)
    })
  })

  describe('DD_TRACE_REACT_ROUTER_ENABLED', () => {
    it('defaults to true', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_REACT_ROUTER_ENABLED, true)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_TRACE_REACT_ROUTER_ENABLED', value: true, origin: 'default' },
      ])
    })
  })

  describe('DD_DATA_STREAMS_HTTP_ENABLED', () => {
    it('defaults to true', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_DATA_STREAMS_HTTP_ENABLED, true)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_DATA_STREAMS_HTTP_ENABLED', value: true, origin: 'default' },
      ])
    })

    it('can be disabled from the environment', () => {
      process.env.DD_DATA_STREAMS_HTTP_ENABLED = 'false'

      const config = getConfig()

      assert.strictEqual(config.DD_DATA_STREAMS_HTTP_ENABLED, false)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_DATA_STREAMS_HTTP_ENABLED', value: false, origin: 'env_var' },
      ])
    })
  })

  describe('DD_TRACE_GOOGLE_CLOUD_PUBSUB_PROPAGATION_ENABLED', () => {
    it('defaults to true', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_GOOGLE_CLOUD_PUBSUB_PROPAGATION_ENABLED, true)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_TRACE_GOOGLE_CLOUD_PUBSUB_PROPAGATION_ENABLED', value: true, origin: 'default' },
      ])
    })

    it('can be disabled from the environment', () => {
      process.env.DD_TRACE_GOOGLE_CLOUD_PUBSUB_PROPAGATION_ENABLED = 'false'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_GOOGLE_CLOUD_PUBSUB_PROPAGATION_ENABLED, false)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_TRACE_GOOGLE_CLOUD_PUBSUB_PROPAGATION_ENABLED', value: false, origin: 'env_var' },
      ])
    })
  })

  it('should accept a circular logger instance without overflowing the stack (issue #8122)', () => {
    // Shape mirrors winston: log methods, transports with a parent back-reference,
    // and stream-state self-references (Transform's _readableState.pipes).
    const logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      transports: [],
    }
    logger.transports.push({ name: 'console', log: () => {}, parent: logger })
    logger._readableState = { pipes: logger }
    logger._writableState = { pipes: logger }

    // Previously this threw `RangeError: Maximum call stack size exceeded`
    // from the rfdc baseline-clone in setAndTrack.
    const config = getConfig({ logger, logInjection: true })

    assert.strictEqual(config.logger, logger)
    assert.strictEqual(config.tracing.DD_LOGS_INJECTION, true)
  })

  it('should hold a custom lookup function by reference', () => {
    const lookup = (_h, _o, cb) => cb(null, '127.0.0.1', 4)
    const config = getConfig({ lookup })
    assert.strictEqual(config.lookup, lookup)
  })

  it('should preserve RegExp sampling rules in the programmatic configuration snapshot', () => {
    const name = /^health/
    const service = /^web/
    const resource = /^GET/
    const tag = /^2/
    const samplingRules = [{ name, service, resource, tags: { status: tag }, sampleRate: 0 }]
    const config = getConfig({ samplingRules })

    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].name instanceof RegExp)
    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].service instanceof RegExp)
    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].resource instanceof RegExp)
    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].tags.status instanceof RegExp)
    assert.notStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES[0].name, name)
    assert.notStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES[0].service, service)
    assert.notStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES[0].resource, resource)
    assert.notStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES[0].tags.status, tag)

    const activeName = config.sampling.DD_TRACE_SAMPLING_RULES[0].name
    activeName.lastIndex = 2

    config.setRemoteConfig({ DD_TRACE_SAMPLING_RULES: '[{"name":"remote","sample_rate":1}]' })
    config.setRemoteConfig(null)

    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].name instanceof RegExp)
    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].service instanceof RegExp)
    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].resource instanceof RegExp)
    assert.ok(config.sampling.DD_TRACE_SAMPLING_RULES[0].tags.status instanceof RegExp)
    assert.notStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES[0].name, activeName)
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLING_RULES[0].name.lastIndex, 0)
    assert.strictEqual(samplingRules[0].name, name)
    assert.strictEqual(samplingRules[0].service, service)
    assert.strictEqual(samplingRules[0].resource, resource)
    assert.strictEqual(samplingRules[0].tags.status, tag)
  })

  it('should initialize from environment variables with DD env vars taking precedence OTEL env vars', () => {
    process.env.DD_SERVICE = 'service'
    process.env.OTEL_SERVICE_NAME = 'otel_service'
    process.env.DD_TRACE_LOG_LEVEL = 'error'
    process.env.DD_TRACE_DEBUG = 'false'
    process.env.OTEL_LOG_LEVEL = 'debug'
    process.env.DD_TRACE_SAMPLE_RATE = '0.5'
    process.env.OTEL_TRACES_SAMPLER = 'traceidratio'
    process.env.OTEL_TRACES_SAMPLER_ARG = '0.1'
    process.env.DD_TRACE_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'
    process.env.DD_RUNTIME_METRICS_ENABLED = 'true'
    process.env.OTEL_METRICS_EXPORTER = 'none'
    process.env.DD_TAGS = 'foo:bar,baz:qux'
    process.env.OTEL_RESOURCE_ATTRIBUTES = 'foo=bar1,baz=qux1'
    process.env.DD_TRACE_PROPAGATION_STYLE_INJECT = 'b3,tracecontext'
    process.env.DD_TRACE_PROPAGATION_STYLE_EXTRACT = 'b3,tracecontext'
    process.env.OTEL_PROPAGATORS = 'datadog,tracecontext'

    const config = getConfig()

    assertObjectContains(config, {
      debug: false,
      resource: {
        DD_SERVICE: 'service',
        DD_TAGS: {
          foo: 'bar',
          baz: 'qux',
        },
      },
      logging: {
        DD_TRACE_LOG_LEVEL: 'error',
      },
      sampling: { DD_TRACE_SAMPLE_RATE: 0.5 },
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: true,
      },
      propagation: {
        DD_TRACE_PROPAGATION_STYLE_INJECT: ['b3', 'tracecontext'],
        DD_TRACE_PROPAGATION_STYLE_EXTRACT: ['b3', 'tracecontext'],
      },
    })

    const indexFile = require('../../src/index')
    const proxy = require('../../src/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  describe('AWS Lambda configuration', () => {
    it('owns the datadog-lambda-js defaults in the Config singleton', () => {
      const config = getConfig()

      assert.deepStrictEqual(config.lambda, {
        DD_API_KEY_SECRET_ARN: undefined,
        DD_CAPTURE_LAMBDA_PAYLOAD: false,
        DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH: 10,
        DD_COLD_START_TRACE_SKIP_LIB: './opentracing/tracer',
        DD_COLD_START_TRACING: true,
        DD_DECODE_AUTHORIZER_CONTEXT: true,
        DD_ENCODE_AUTHORIZER_CONTEXT: true,
        DD_ENHANCED_METRICS: true,
        DD_FLUSH_TO_LOG: false,
        DD_KMS_API_KEY: undefined,
        DD_LAMBDA_FIPS_MODE: false,
        DD_MERGE_XRAY_TRACES: false,
        DD_MIN_COLD_START_DURATION: 3,
        DD_TRACE_AWS_LAMBDA_ENABLED: true,
        DD_TRACE_AWS_SERVICE_REPRESENTATION_ENABLED: true,
        DD_TRACE_MANAGED_SERVICES: true,
      })
    })

    it('parses Lambda environment variables into one namespace and tracks their origins', () => {
      Object.assign(process.env, {
        DD_API_KEY_SECRET_ARN: 'secret-arn',
        DD_CAPTURE_LAMBDA_PAYLOAD: 'true',
        DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH: '4',
        DD_COLD_START_TRACING: 'false',
        DD_COLD_START_TRACE_SKIP_LIB: 'aws-sdk,express',
        DD_DECODE_AUTHORIZER_CONTEXT: 'false',
        DD_ENCODE_AUTHORIZER_CONTEXT: 'false',
        DD_ENHANCED_METRICS: 'false',
        DD_FLUSH_TO_LOG: 'true',
        DD_KMS_API_KEY: 'kms-ciphertext',
        DD_LAMBDA_FIPS_MODE: 'true',
        DD_MERGE_XRAY_TRACES: 'true',
        DD_MIN_COLD_START_DURATION: '7',
        DD_TRACE_AWS_LAMBDA_ENABLED: 'false',
        DD_TRACE_AWS_SERVICE_REPRESENTATION_ENABLED: 'false',
        DD_TRACE_MANAGED_SERVICES: 'false',
      })

      const config = getConfig()

      assert.deepStrictEqual(config.lambda, {
        DD_API_KEY_SECRET_ARN: 'secret-arn',
        DD_CAPTURE_LAMBDA_PAYLOAD: true,
        DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH: 4,
        DD_COLD_START_TRACE_SKIP_LIB: 'aws-sdk,express',
        DD_COLD_START_TRACING: false,
        DD_DECODE_AUTHORIZER_CONTEXT: false,
        DD_ENCODE_AUTHORIZER_CONTEXT: false,
        DD_ENHANCED_METRICS: false,
        DD_FLUSH_TO_LOG: true,
        DD_KMS_API_KEY: 'kms-ciphertext',
        DD_LAMBDA_FIPS_MODE: true,
        DD_MERGE_XRAY_TRACES: true,
        DD_MIN_COLD_START_DURATION: 7,
        DD_TRACE_AWS_LAMBDA_ENABLED: false,
        DD_TRACE_AWS_SERVICE_REPRESENTATION_ENABLED: false,
        DD_TRACE_MANAGED_SERVICES: false,
      })
      assert.strictEqual(config.getOrigin('lambda.DD_API_KEY_SECRET_ARN'), 'env_var')
      assert.strictEqual(config.getOrigin('lambda.DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH'), 'env_var')
      assert.strictEqual(config.getOrigin('lambda.DD_LAMBDA_FIPS_MODE'), 'env_var')
    })

    for (const ddMajor of [5, 6, 7]) {
      it(`ignores programmatic Lambda configuration on v${ddMajor}`, () => {
        process.env.DD_ENHANCED_METRICS = 'false'
        const expected = getConfig(undefined, { ddMajor }).lambda
        const config = getConfig({
          lambda: {
            apiKeyKms: 'programmatic-kms',
            apiKeySecretArn: 'programmatic-secret',
            captureLambdaPayload: true,
            captureLambdaPayloadMaxDepth: 1,
            coldStartTraceSkipLib: 'programmatic-module',
            coldStartTracing: false,
            createInferredSpan: false,
            decodeAuthorizerContext: false,
            encodeAuthorizerContext: false,
            enhancedMetrics: true,
            fipsMode: true,
            logForwarding: true,
            mergeXrayTraces: true,
            minColdStartTraceDurationMs: 1,
            serviceRepresentationEnabled: false,
            DD_ENHANCED_METRICS: true,
          },
        }, { ddMajor })

        assert.deepStrictEqual(config.lambda, expected)
        assert.strictEqual(config.lambda.DD_ENHANCED_METRICS, false)
        assert.strictEqual(config.getOrigin('lambda.DD_ENHANCED_METRICS'), 'env_var')
        assert.ok(!updateConfig.lastCall.args[0].some(entry =>
          entry.origin === 'code' && (entry.name.startsWith('lambda.') || entry.name === 'DD_ENHANCED_METRICS')
        ))
      })
    }

    for (const ddMajor of [5, 6, 7]) {
      for (const value of ['true', '1']) {
        it(`ignores retired localTesting options on v${ddMajor} with DD_LOCAL_TESTING=${value}`, () => {
          process.env.DD_LOCAL_TESTING = value
          const config = getConfig({ lambda: { localTesting: true } }, { ddMajor })

          assert.ok(!Object.hasOwn(config.lambda, 'localTesting'))
          assert.ok(!updateConfig.firstCall.args[0].some(entry =>
            entry.name === 'DD_LOCAL_TESTING' || entry.name === 'lambda.localTesting'
          ))
          // An existing shim may still read this flag; dd-trace must leave it alone.
          assert.strictEqual(process.env.DD_LOCAL_TESTING, value)
        })
      }
    }

    it('calculates FIPS mode for GovCloud unless the user explicitly overrides it', () => {
      process.env.AWS_REGION = 'us-gov-west-1'
      let config = getConfig()

      assert.strictEqual(config.lambda.DD_LAMBDA_FIPS_MODE, true)
      assert.strictEqual(config.getOrigin('lambda.DD_LAMBDA_FIPS_MODE'), 'calculated')

      process.env.DD_LAMBDA_FIPS_MODE = 'false'
      config = getConfig()

      assert.strictEqual(config.lambda.DD_LAMBDA_FIPS_MODE, false)
      assert.strictEqual(config.getOrigin('lambda.DD_LAMBDA_FIPS_MODE'), 'env_var')
    })

    it('reuses the global log-injection setting instead of creating a Lambda alias', () => {
      process.env.DD_LOGS_INJECTION = 'false'
      const config = getConfig()

      assert.strictEqual(config.tracing.DD_LOGS_INJECTION, false)
      assert.ok(!Object.hasOwn(config.lambda, 'injectLogContext'))
    })
  })

  it('should initialize with OTEL environment variables when DD env vars are not set', () => {
    process.env.OTEL_SERVICE_NAME = 'otel_service'
    process.env.OTEL_LOG_LEVEL = 'debug'
    process.env.OTEL_TRACES_SAMPLER = 'traceidratio'
    process.env.OTEL_TRACES_SAMPLER_ARG = '0.1'
    process.env.OTEL_TRACES_EXPORTER = 'none'
    process.env.OTEL_METRICS_EXPORTER = 'none'
    process.env.OTEL_RESOURCE_ATTRIBUTES = 'foo=bar1,baz=qux1'
    process.env.OTEL_PROPAGATORS = 'b3,datadog'

    const config = getConfig()

    assertObjectContains(config, {
      debug: true,
      resource: {
        DD_SERVICE: 'otel_service',
        DD_TAGS: {
          foo: 'bar1',
          baz: 'qux1',
        },
      },
      logging: {
        DD_TRACE_LOG_LEVEL: 'debug',
      },
      sampling: { DD_TRACE_SAMPLE_RATE: 0.1 },
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: false,
      },
      propagation: {
        DD_TRACE_PROPAGATION_STYLE_INJECT: ['b3', 'datadog'],
        DD_TRACE_PROPAGATION_STYLE_EXTRACT: ['b3', 'datadog'],
      },
    })

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const noop = require('../../src/noop/proxy')
    assert.strictEqual(indexFile, noop)
  })

  it('should keep the real proxy when OTEL_TRACES_EXPORTER combines none with another exporter', () => {
    process.env.OTEL_TRACES_EXPORTER = 'none,console'

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const proxy = require('../../src/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  it('should keep the no-op proxy when OTel semantics and OTEL_TRACES_EXPORTER=none are set', () => {
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const proxy = require('../../src/noop/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  for (const semanticsEnabled of ['true', 'false']) {
    for (const enabled of [undefined, 'true', 'false']) {
      it(`should honor Electron trace disablement with semantics=${semanticsEnabled} and enabled=${enabled}`, () => {
        const env = {
          DD_INJECT_FORCE: 'true',
          DD_TRACE_EXPERIMENTAL_EXPORTER: 'electron',
          DD_TRACE_OTEL_SEMANTICS_ENABLED: semanticsEnabled,
          OTEL_TRACES_EXPORTER: 'none',
        }
        if (enabled !== undefined) env.DD_TRACE_ENABLED = enabled
        const expectedProxy = enabled === 'true' ? '../../src/proxy' : '../../src/noop/proxy'
        execFileSync(process.execPath, ['-e', `
          const assert = require('node:assert/strict')
          const tracer = require(${JSON.stringify(require.resolve('../../../..'))})
          assert.ok(tracer.constructor === require(${JSON.stringify(require.resolve(expectedProxy))}))
        `], { env, timeout: 10000, stdio: 'pipe' })
      })
    }
  }

  it('should keep the no-op proxy when Lambda disables OTel semantics without an explicit OTLP endpoint', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-func'
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const noop = require('../../src/noop/proxy')
    assert.strictEqual(indexFile, noop)
  })

  it('should keep the no-op proxy when Lambda OTel semantics has only empty OTLP endpoints', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-func'
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = ''
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = ''

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const noop = require('../../src/noop/proxy')
    assert.strictEqual(indexFile, noop)
  })

  it('should keep the no-op proxy when Lambda OTel semantics has an explicit OTLP endpoint', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-func'
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'

    for (const key of ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']) {
      process.env[key] = 'http://collector:4318'
      delete require.cache[require.resolve('../../src/index')]
      const indexFile = require('../../src/index')
      const proxy = require('../../src/noop/proxy')
      assert.strictEqual(indexFile, proxy, key)
      delete process.env[key]
    }
  })

  it('should keep the real proxy when agentless mode disables the OTel trace exporter', () => {
    process.env.DD_AGENTLESS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const proxy = require('../../src/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  it('should keep the real proxy when tracing-only agentless mode disables the OTel trace exporter', () => {
    process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const proxy = require('../../src/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  it('should keep the no-op proxy when tracing is explicitly disabled in agentless mode', () => {
    process.env.DD_AGENTLESS_ENABLED = 'true'
    process.env.DD_TRACE_ENABLED = 'false'
    process.env.OTEL_TRACES_EXPORTER = 'none'

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const noop = require('../../src/noop/proxy')
    assert.strictEqual(indexFile, noop)
  })

  describe('OTEL_SDK_DISABLED', () => {
    function loadEntryPoint () {
      delete require.cache[require.resolve('../../src/index')]
      return require('../../src/index')
    }

    for (const value of ['true', 'TRUE', '1']) {
      it(`should select the no-op proxy with OTEL_SDK_DISABLED=${value}`, () => {
        process.env.OTEL_SDK_DISABLED = value

        assert.strictEqual(loadEntryPoint(), require('../../src/noop/proxy'))
      })
    }

    for (const value of [undefined, '', 'false', '0', 'foo']) {
      it(`should select the real proxy with OTEL_SDK_DISABLED=${JSON.stringify(value)}`, () => {
        if (value !== undefined) process.env.OTEL_SDK_DISABLED = value

        assert.strictEqual(loadEntryPoint(), require('../../src/proxy'))
      })
    }

    it('should let an explicit DD_TRACE_ENABLED take precedence', () => {
      process.env.OTEL_SDK_DISABLED = 'true'
      process.env.DD_TRACE_ENABLED = 'true'

      assert.strictEqual(loadEntryPoint(), require('../../src/proxy'))
    })

    it('should take precedence over OTEL_TRACES_EXPORTER=otlp', () => {
      process.env.OTEL_SDK_DISABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'otlp'

      assert.strictEqual(loadEntryPoint(), require('../../src/noop/proxy'))
    })

    it('should still honor OTEL_TRACES_EXPORTER=none when set to false', () => {
      process.env.OTEL_SDK_DISABLED = 'false'
      process.env.OTEL_TRACES_EXPORTER = 'none'

      assert.strictEqual(loadEntryPoint(), require('../../src/noop/proxy'))
    })

    for (const name of ['DD_AGENTLESS_ENABLED', '_DD_APM_TRACING_AGENTLESS_ENABLED']) {
      it(`should select the no-op proxy when ${name} is set`, () => {
        process.env.OTEL_SDK_DISABLED = 'true'
        process.env[name] = 'true'

        assert.strictEqual(loadEntryPoint(), require('../../src/noop/proxy'))
      })
    }

    it('should be unset by default', () => {
      assert.strictEqual(getConfig().OTEL_SDK_DISABLED, undefined)
    })

    /**
     * @param {string} name
     */
    function sdkDisabledDiagnostic (name) {
      return `DATADOG TRACER DIAGNOSTIC - ${name} is disabled, because OTEL_SDK_DISABLED=true disables the ` +
        'OpenTelemetry SDK.'
    }

    for (const ddTraceEnabled of [undefined, 'true']) {
      it(`should disable explicitly enabled OTel metrics and logs with DD_TRACE_ENABLED=${ddTraceEnabled}`, () => {
        // Startup logs are disabled by default in v5
        process.env.DD_TRACE_STARTUP_LOGS = 'true'
        process.env.OTEL_SDK_DISABLED = 'true'
        process.env.DD_METRICS_OTEL_ENABLED = 'true'
        process.env.DD_LOGS_OTEL_ENABLED = 'true'
        if (ddTraceEnabled !== undefined) process.env.DD_TRACE_ENABLED = ddTraceEnabled

        const config = getConfig()

        assert.strictEqual(config.DD_METRICS_OTEL_ENABLED, false)
        assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, false)
        assert.strictEqual(config.getOrigin('DD_METRICS_OTEL_ENABLED'), 'calculated')
        assert.strictEqual(config.getOrigin('DD_LOGS_OTEL_ENABLED'), 'calculated')
        // Disabled OTel logs no longer displace Datadog log injection.
        assert.strictEqual(config.tracing.DD_LOGS_INJECTION, true)
        sinon.assert.calledTwice(logWriter.warn)
        sinon.assert.calledWithExactly(logWriter.warn, sdkDisabledDiagnostic('DD_METRICS_OTEL_ENABLED'))
        sinon.assert.calledWithExactly(logWriter.warn, sdkDisabledDiagnostic('DD_LOGS_OTEL_ENABLED'))
      })
    }

    it('should disable explicitly enabled profiling with OTLP export', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.OTEL_SDK_DISABLED = 'true'
      process.env.DD_TRACE_ENABLED = 'true'
      process.env.DD_PROFILING_ENABLED = 'true'
      process.env.OTEL_PROFILES_EXPORTER = 'otlp'

      const config = getConfig()

      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'false')
      assert.strictEqual(config.getOrigin('profiling.DD_PROFILING_ENABLED'), 'calculated')
      sinon.assert.calledOnceWithExactly(
        logWriter.warn,
        'DATADOG TRACER DIAGNOSTIC - Profiling is disabled, because OTEL_SDK_DISABLED=true disables the ' +
          'OpenTelemetry SDK, which exports profiles with OTEL_PROFILES_EXPORTER=otlp.'
      )
    })

    it('should keep profiling without OTLP export', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.OTEL_SDK_DISABLED = 'true'
      process.env.DD_TRACE_ENABLED = 'true'
      process.env.DD_PROFILING_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'true')
      sinon.assert.notCalled(logWriter.warn)
    })

    it('should not explain anything when OTel metrics and logs are not enabled', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.OTEL_SDK_DISABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_METRICS_OTEL_ENABLED, false)
      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, false)
      sinon.assert.notCalled(logWriter.warn)
    })

    it('should explain only once why OTel logs are disabled', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.OTEL_SDK_DISABLED = 'true'
      process.env.DD_TRACE_ENABLED = 'true'
      process.env.DD_LOGS_OTEL_ENABLED = 'true'

      const config = getConfig()
      // Recalculates the config, starting from the environment variable again
      config.setRemoteConfig({ DD_TRACE_SAMPLE_RATE: '0.5' })
      config.setRemoteConfig(null)

      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, false)
      sinon.assert.calledOnceWithExactly(logWriter.warn, sdkDisabledDiagnostic('DD_LOGS_OTEL_ENABLED'))
    })

    it('should not explain why OTel logs are disabled without startup logs', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'false'
      process.env.OTEL_SDK_DISABLED = 'true'
      process.env.DD_LOGS_OTEL_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, false)
      sinon.assert.notCalled(logWriter.warn)
    })

    it('should disable explicitly enabled OTLP span metrics while DD_TRACE_ENABLED=true keeps tracing', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.OTEL_SDK_DISABLED = 'true'
      process.env.DD_TRACE_ENABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      process.env.OTEL_TRACES_SPAN_METRICS_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_ENABLED, true)
      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, false)
      assert.strictEqual(config.getOrigin('OTEL_TRACES_SPAN_METRICS_ENABLED'), 'calculated')
      // Span metrics no longer force stats computation for OTLP traces.
      assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, false)
      sinon.assert.calledOnceWithExactly(logWriter.warn, sdkDisabledDiagnostic('OTEL_TRACES_SPAN_METRICS_ENABLED'))
    })

    for (const value of [undefined, '', 'false']) {
      it(`should keep explicitly enabled OTel metrics and logs with OTEL_SDK_DISABLED=${JSON.stringify(value)}`, () => {
        if (value !== undefined) process.env.OTEL_SDK_DISABLED = value
        process.env.DD_METRICS_OTEL_ENABLED = 'true'
        process.env.DD_LOGS_OTEL_ENABLED = 'true'
        process.env.OTEL_TRACES_SPAN_METRICS_ENABLED = 'true'

        const config = getConfig()

        assert.strictEqual(config.DD_METRICS_OTEL_ENABLED, true)
        assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, true)
        assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, true)
      })
    }
  })

  describe('OpenTelemetry environment telemetry', () => {
    const CONFLICT_MESSAGE = 'Conflicting %s and %s environment variables are set for %s'
    const tracerMetrics = telemetryMetrics.manager.namespace('tracers')

    /**
     * Series keep their creation order across tests, so sort them to keep assertions independent of test order.
     *
     * @param {string} metric
     */
    function series (metric) {
      return (tracerMetrics.toJSON().metrics?.series ?? [])
        .filter(entry => entry.metric === metric)
        .map(({ tags, points }) => ({ tags, value: points[0][1] }))
        .sort((a, b) => a.tags.join().localeCompare(b.tags.join()))
    }

    beforeEach(() => {
      tracerMetrics.reset()
    })

    it('should report a conflict with each Datadog equivalent that is set', () => {
      process.env.OTEL_SDK_DISABLED = 'false'
      process.env.DD_TRACE_OTEL_ENABLED = 'true'
      process.env.DD_TRACE_ENABLED = 'true'

      getConfig()

      assert.deepStrictEqual(series('otel.env.hiding'), [
        { tags: ['config_datadog:dd_trace_enabled', 'config_opentelemetry:otel_sdk_disabled'], value: 1 },
        { tags: ['config_datadog:dd_trace_otel_enabled', 'config_opentelemetry:otel_sdk_disabled'], value: 1 },
      ])
      assert.deepStrictEqual(series('otel.env.invalid'), [])
      sinon.assert.calledWith(log.warn, CONFLICT_MESSAGE, 'DD_TRACE_OTEL_ENABLED', 'OTEL_SDK_DISABLED', 'env_var')
      sinon.assert.calledWith(log.warn, CONFLICT_MESSAGE, 'DD_TRACE_ENABLED', 'OTEL_SDK_DISABLED', 'env_var')
    })

    it('should only report a conflict with the Datadog equivalents that are set', () => {
      process.env.OTEL_SDK_DISABLED = 'false'
      process.env.DD_TRACE_ENABLED = 'true'

      getConfig()

      assert.deepStrictEqual(series('otel.env.hiding'), [
        { tags: ['config_datadog:dd_trace_enabled', 'config_opentelemetry:otel_sdk_disabled'], value: 1 },
      ])
      sinon.assert.neverCalledWith(log.warn, CONFLICT_MESSAGE, 'DD_TRACE_OTEL_ENABLED')
    })

    it('should report an invalid value once, tagged with the first Datadog equivalent', () => {
      process.env.OTEL_SDK_DISABLED = 'foo'

      getConfig()

      assert.deepStrictEqual(series('otel.env.invalid'), [
        { tags: ['config_datadog:dd_trace_otel_enabled', 'config_opentelemetry:otel_sdk_disabled'], value: 1 },
      ])
      assert.deepStrictEqual(series('otel.env.hiding'), [])
    })

    it('should report an invalid value without a Datadog equivalent', () => {
      process.env.OTEL_LOGS_EXPORTER = 'foo'

      getConfig()

      assert.deepStrictEqual(series('otel.env.invalid'), [
        { tags: ['config_opentelemetry:otel_logs_exporter'], value: 1 },
      ])
    })

    it('should report an invalid OTEL_PROPAGATORS hidden by DD_TRACE_PROPAGATION_STYLE', () => {
      process.env.OTEL_PROPAGATORS = 'not-a-propagator'
      process.env.DD_TRACE_PROPAGATION_STYLE = 'datadog'

      getConfig()

      const tags = ['config_datadog:dd_trace_propagation_style', 'config_opentelemetry:otel_propagators']
      assert.deepStrictEqual(series('otel.env.hiding'), [{ tags, value: 1 }])
      assert.deepStrictEqual(series('otel.env.invalid'), [{ tags, value: 1 }])
    })

    it('should report a conflict with a single Datadog equivalent', () => {
      process.env.OTEL_SERVICE_NAME = 'otel-service'
      process.env.DD_SERVICE = 'dd-service'

      getConfig()

      assert.deepStrictEqual(series('otel.env.hiding'), [
        { tags: ['config_datadog:dd_service', 'config_opentelemetry:otel_service_name'], value: 1 },
      ])
    })

    it('should not report anything without OpenTelemetry variables', () => {
      process.env.DD_TRACE_ENABLED = 'true'
      process.env.DD_SERVICE = 'dd-service'

      getConfig()

      assert.deepStrictEqual(series('otel.env.hiding'), [])
      assert.deepStrictEqual(series('otel.env.invalid'), [])
    })
  })

  it('should keep the real proxy when dynamic instrumentation is enabled with DD_APM_TRACING_ENABLED=false', () => {
    process.env.DD_APM_TRACING_ENABLED = 'false'
    process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, false)
    assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, true)

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const proxy = require('../../src/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  it('should keep the real proxy when dynamic instrumentation is enabled with DD_TRACING_ENABLED=false', () => {
    process.env.DD_TRACING_ENABLED = 'false'
    process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, false)
    assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, true)

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const proxy = require('../../src/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  it('should keep the real proxy when appsec is enabled with DD_APM_TRACING_ENABLED=false', () => {
    process.env.DD_APM_TRACING_ENABLED = 'false'
    process.env.DD_APPSEC_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, false)
    assert.strictEqual(config.appsec.DD_APPSEC_ENABLED, true)

    delete require.cache[require.resolve('../../src/index')]
    const indexFile = require('../../src/index')
    const proxy = require('../../src/proxy')
    assert.strictEqual(indexFile, proxy)
  })

  it('should prefer DD_APM_TRACING_ENABLED over DD_TRACING_ENABLED alias', () => {
    process.env.DD_APM_TRACING_ENABLED = 'true'
    process.env.DD_TRACING_ENABLED = 'false'

    const config = getConfig()

    assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, true)
  })

  it('should prefer DD propagation style over OTEL propagators', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE = 'tracecontext'
    process.env.OTEL_PROPAGATORS = 'b3,datadog'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['tracecontext'])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['tracecontext'])
  })

  it('should treat an empty OTEL_PROPAGATORS as unset', () => {
    process.env.OTEL_PROPAGATORS = ''

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['datadog', 'tracecontext', 'baggage'])
    assert.deepStrictEqual(
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['datadog', 'tracecontext', 'baggage']
    )
    assert.strictEqual(config.getOrigin('propagation.DD_TRACE_PROPAGATION_STYLE_INJECT'), 'default')
    assert.strictEqual(config.getOrigin('propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT'), 'default')
    sinon.assert.notCalled(log.warn)
  })

  it('should disable propagation with OTEL_PROPAGATORS=none', () => {
    process.env.OTEL_PROPAGATORS = 'none'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['none'])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['none'])
    sinon.assert.notCalled(log.warn)
  })

  it('should disable propagation and warn when OTEL_PROPAGATORS combines none with other propagators', () => {
    process.env.OTEL_PROPAGATORS = 'tracecontext,None'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['none'])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['none'])
    sinon.assert.calledWith(log.warn,
      "'none' cannot be combined with other propagators: 'tracecontext,none' for OTEL_PROPAGATORS " +
      '(source: env_var), disabled propagation'
    )
  })

  it('should keep other propagators when DD_TRACE_PROPAGATION_STYLE combines none with them', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE = 'none,tracecontext'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['none', 'tracecontext'])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['none', 'tracecontext'])
  })

  it('should prefer an invalid DD_TRACE_PROPAGATION_STYLE over OTEL_PROPAGATORS', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE = 'not-a-propagator'
    process.env.OTEL_PROPAGATORS = 'tracecontext'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['datadog', 'tracecontext', 'baggage'])
    assert.deepStrictEqual(
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['datadog', 'tracecontext', 'baggage']
    )
    assert.strictEqual(config.getOrigin('DD_TRACE_PROPAGATION_STYLE'), 'default')
  })

  it('should disable propagation with an empty DD_TRACE_PROPAGATION_STYLE', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE = ''

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, [])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, [])
  })

  it('should prefer an empty DD_TRACE_PROPAGATION_STYLE over OTEL_PROPAGATORS', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE = ''
    process.env.OTEL_PROPAGATORS = 'tracecontext'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, [])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, [])
  })

  it('should use generic OTLP exporter config for logs and metrics when specific config is not set', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4318'
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'x-test=value'
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'HTTP/PROTOBUF'
    process.env.OTEL_EXPORTER_OTLP_TIMEOUT = '1234'

    const config = getConfig()

    assertObjectContains(config, {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/v1/traces',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://collector:4318/v1/logs',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://collector:4318/v1/metrics',
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: { 'x-test': 'value' },
      OTEL_EXPORTER_OTLP_HEADERS: { 'x-test': 'value' },
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: { 'x-test': 'value' },
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: { 'x-test': 'value' },
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_TIMEOUT: 1234,
      OTEL_EXPORTER_OTLP_LOGS_TIMEOUT: 1234,
      OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: 1234,
    })
  })

  it('should percent-decode OTLP exporter header keys and values', () => {
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Basic%20dXNlcjpwYXNz%3D%3D,x%2Dtenant=a%2Cb'

    const config = getConfig()

    assertObjectContains(config, {
      OTEL_EXPORTER_OTLP_HEADERS: { Authorization: 'Basic dXNlcjpwYXNz==', 'x-tenant': 'a,b' },
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: { Authorization: 'Basic dXNlcjpwYXNz==', 'x-tenant': 'a,b' },
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: { Authorization: 'Basic dXNlcjpwYXNz==', 'x-tenant': 'a,b' },
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: { Authorization: 'Basic dXNlcjpwYXNz==', 'x-tenant': 'a,b' },
    })
  })

  for (const name of [
    'OTEL_EXPORTER_OTLP_HEADERS',
    'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
    'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
    'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  ]) {
    it(`should preserve decoded entry order in ${name}`, () => {
      process.env[name] = 'x-tenant=first,x%2Dtenant=second,x-tenant=last,x-percent=100%25,x-plus=a+b'

      const config = getConfig()

      assert.deepStrictEqual(config[name], { 'x-tenant': 'last', 'x-percent': '100%', 'x-plus': 'a+b' })
    })

    for (const invalid of ['x-invalid=%ZZ,x-invalid=ok', 'x%ZZ=invalid']) {
      it(`should reject the whole ${name} for ${invalid}`, () => {
        process.env[name] = `Authorization=Bearer%20secret,${invalid}`

        const config = getConfig()

        assert.strictEqual(config[name], undefined)
        assert.ok(log.warn.calledWith(
          `Invalid MAP input: '<redacted>' for ${name} (source: env_var), picked default`
        ))
        assert.ok(log.warn.getCalls().every(call => !call.args[0].includes('secret')))
      })
    }
  }

  for (const signal of ['LOGS', 'METRICS', 'TRACES']) {
    it(`should use generic OTLP headers when ${signal} headers fail to percent-decode`, () => {
      process.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer%20global'
      process.env[`OTEL_EXPORTER_OTLP_${signal}_HEADERS`] = 'Authorization=Bearer%20signal,x-invalid=%'

      const config = getConfig()

      assert.deepStrictEqual(config[`OTEL_EXPORTER_OTLP_${signal}_HEADERS`], { Authorization: 'Bearer global' })
      assert.ok(log.warn.calledWith(
        `Invalid MAP input: '<redacted>' for OTEL_EXPORTER_OTLP_${signal}_HEADERS (source: env_var), picked default`
      ))
    })
  }

  it('should retain agentless API-key injection when OTLP headers fail to percent-decode', () => {
    process.env.DD_AGENTLESS_ENABLED = 'true'
    process.env.DD_API_KEY = 'test-api-key'
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'Authorization=Bearer%20secret,x-invalid=%'

    const config = getConfig()

    assert.strictEqual(config.OTEL_EXPORTER_OTLP_HEADERS, undefined)
    for (const signal of ['LOGS', 'METRICS', 'TRACES']) {
      assert.deepStrictEqual(config[`OTEL_EXPORTER_OTLP_${signal}_HEADERS`], { 'dd-api-key': 'test-api-key' })
    }
  })

  it('should discard OTLP exporter headers that fail to percent-decode', () => {
    process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS = 'x-valid=ok,x-invalid=%E0%A4%A'

    const config = getConfig()

    assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_HEADERS, undefined)
  })

  it('should reject malformed and unsupported OTLP HTTP endpoints', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'ftp://collector:4318'
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'not a URL'
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = 'file:///tmp/logs'
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = 'grpc://collector:4317'

    const config = getConfig()

    assert.strictEqual(config.OTEL_EXPORTER_OTLP_ENDPOINT, undefined)
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://127.0.0.1:4318/v1/traces')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://127.0.0.1:4318/v1/logs')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, 'http://127.0.0.1:4318/v1/metrics')
  })

  it('should use a valid generic OTLP endpoint when a signal endpoint is invalid', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://collector:4318/base/'
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = 'ftp://collector:4318/v1/traces'

    const config = getConfig()

    assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'https://collector:4318/base/v1/traces')
  })

  it('should normalize site from environment and programmatic configuration', () => {
    process.env.DD_SITE = 'US3.DATADOGHQ.COM'

    assert.strictEqual(getConfig().agent.DD_SITE, 'us3.datadoghq.com')
    assert.strictEqual(getConfig({ site: 'DATADOGHQ.EU' }).agent.DD_SITE, 'datadoghq.eu')
  })

  it('should read the Azure subscription and resource group from the environment', () => {
    let config = getConfig()

    assert.strictEqual(config.DD_AZURE_SUBSCRIPTION_ID, undefined)
    assert.strictEqual(config.DD_AZURE_RESOURCE_GROUP, undefined)

    process.env.DD_AZURE_SUBSCRIPTION_ID = 'subscription'
    process.env.DD_AZURE_RESOURCE_GROUP = 'group'
    config = getConfig()

    assert.strictEqual(config.DD_AZURE_SUBSCRIPTION_ID, 'subscription')
    assert.strictEqual(config.DD_AZURE_RESOURCE_GROUP, 'group')
  })

  it('should keep standard gRPC protocols inert when OTLP exporters are inactive', () => {
    process.env.OTEL_TRACES_EXPORTER = 'none'
    process.env.OTEL_LOGS_EXPORTER = 'none'
    process.env.OTEL_METRICS_EXPORTER = 'none'
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'grpc'
    process.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL = 'grpc'
    process.env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = 'grpc'

    const config = getConfig()

    assert.strictEqual(config.OTEL_EXPORTER_OTLP_PROTOCOL, 'grpc')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL, 'grpc')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL, 'grpc')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL, 'grpc')
    sinon.assert.notCalled(log.warn)
  })

  describe('sensitive configurations excluded from telemetry', () => {
    const SENTINELS = {
      DD_API_KEY: 'SENTINEL_DD_API_KEY',
      DD_APP_KEY: 'SENTINEL_DD_APP_KEY',
      DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL:
        'https://SENTINEL_FEATURE_FLAGS_BASE_URL.example',
      OTEL_EXPORTER_OTLP_HEADERS: 'dd-api-key=SENTINEL_OTLP_BASE',
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'dd-api-key=SENTINEL_OTLP_TRACES',
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'dd-api-key=SENTINEL_OTLP_METRICS',
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'dd-api-key=SENTINEL_OTLP_LOGS',
    }

    function telemetryEntries () {
      sinon.assert.calledOnce(updateConfig)
      return updateConfig.getCall(0).args[0]
    }

    it('should not report any sensitive value in the telemetry configuration array', () => {
      Object.assign(process.env, SENTINELS)

      getConfig()

      const entries = telemetryEntries()
      const sentinelValues = Object.values(SENTINELS).map(value => value.split('=').pop())
      for (const entry of entries) {
        const value = typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value)
        if (value == null) continue
        for (const sentinel of sentinelValues) {
          assert.ok(
            !value.includes(sentinel),
            `Expected telemetry entry ${entry.name} (${entry.origin}) not to contain ${sentinel}, got ${value}`
          )
        }
      }
    })

    it('should omit sensitive configuration names entirely from telemetry', () => {
      Object.assign(process.env, SENTINELS)

      getConfig()

      const reportedNames = new Set(telemetryEntries().map(entry => entry.name))
      for (const name of Object.keys(SENTINELS)) {
        assert.ok(!reportedNames.has(name), `Expected ${name} to be omitted from telemetry`)
      }
    })

    it('should still report non-sensitive exporter configurations', () => {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4318'
      process.env.OTEL_EXPORTER_OTLP_HEADERS = SENTINELS.OTEL_EXPORTER_OTLP_HEADERS
      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'grpc'
      process.env.OTEL_EXPORTER_OTLP_TIMEOUT = '1234'

      getConfig()

      assertConfigUpdateContains(telemetryEntries(), [
        { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://collector:4318', origin: 'env_var' },
        { name: 'OTEL_EXPORTER_OTLP_TIMEOUT', value: 1234, origin: 'env_var' },
        { name: 'OTEL_EXPORTER_OTLP_LOGS_TIMEOUT', value: 1234, origin: 'calculated' },
        { name: 'OTEL_EXPORTER_OTLP_METRICS_TIMEOUT', value: 1234, origin: 'calculated' },
      ])
    })

    it('should omit OTLP header values inherited via the OTEL_EXPORTER_OTLP_HEADERS fallback', () => {
      process.env.OTEL_EXPORTER_OTLP_HEADERS = 'dd-api-key=SENTINEL_FALLBACK'

      getConfig()

      const reportedNames = new Set(telemetryEntries().map(entry => entry.name))
      const inheritedNames = [
        'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
        'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
        'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
      ]
      for (const name of inheritedNames) {
        assert.ok(!reportedNames.has(name), `Expected ${name} to be omitted from telemetry`)
      }

      for (const entry of telemetryEntries()) {
        const value = typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value)
        assert.ok(
          value == null || !value.includes('SENTINEL_FALLBACK'),
          `Expected inherited value to be excluded from telemetry, got ${entry.name}=${value}`
        )
      }
    })

    it('should not report DD_API_KEY supplied via the DATADOG_API_KEY alias', () => {
      process.env.DATADOG_API_KEY = 'SENTINEL_DATADOG_API_KEY'

      const config = getConfig()

      assert.strictEqual(config.DD_API_KEY, 'SENTINEL_DATADOG_API_KEY')
      for (const entry of telemetryEntries()) {
        const value = typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value)
        assert.ok(
          value == null || !value.includes('SENTINEL_DATADOG_API_KEY'),
          `Expected alias value to be excluded from telemetry, got ${entry.name}=${value}`
        )
      }
    })
  })

  describe('DD_AI_GUARD_DISABLED_INTEGRATIONS', () => {
    it('defaults to no disabled integrations and reports default telemetry', () => {
      const config = getConfig()

      assert.strictEqual(config.aiguard.DD_AI_GUARD_DISABLED_INTEGRATIONS, undefined)
      assertConfigUpdateContains(updateConfig.lastCall.args[0], [
        { name: 'DD_AI_GUARD_DISABLED_INTEGRATIONS', value: null, origin: 'default' },
      ])
    })

    for (const [value, expected] of [
      ['', []],
      [' , , ', []],
      ['anthropic', ['anthropic']],
      ['anthropic,openai', ['anthropic', 'openai']],
      [' anthropic, , openai, ai, ', ['anthropic', 'openai', 'ai']],
      ['openai,openai,unknown,OpenAI', ['openai', 'openai', 'unknown', 'OpenAI']],
    ]) {
      it(`parses ${JSON.stringify(value)} and reports environment telemetry`, () => {
        process.env.DD_AI_GUARD_DISABLED_INTEGRATIONS = value

        const config = getConfig()

        assert.deepStrictEqual(config.aiguard.DD_AI_GUARD_DISABLED_INTEGRATIONS, expected)
        assertConfigUpdateContains(updateConfig.lastCall.args[0], [
          { name: 'DD_AI_GUARD_DISABLED_INTEGRATIONS', value, origin: 'env_var' },
        ])
      })
    }

    for (const enabled of [false, true]) {
      it(`preserves the global AI Guard setting (${enabled})`, () => {
        process.env.DD_AI_GUARD_ENABLED = String(enabled)
        process.env.DD_AI_GUARD_DISABLED_INTEGRATIONS = 'anthropic,openai,ai'

        const config = getConfig()

        assert.strictEqual(config.aiguard.DD_AI_GUARD_ENABLED, enabled)
        assert.deepStrictEqual(config.aiguard.DD_AI_GUARD_DISABLED_INTEGRATIONS, ['anthropic', 'openai', 'ai'])
      })
    }
  })

  for (const name of ['DD_IAST_WEAK_HASH_ALGORITHMS', 'DD_IAST_WEAK_CIPHER_ALGORITHMS']) {
    describe(name, () => {
      it('defaults to undefined and reports default telemetry', () => {
        const config = getConfig()

        assert.strictEqual(config.iast[name], undefined)
        assertConfigUpdateContains(updateConfig.lastCall.args[0], [
          { name, value: null, origin: 'default' },
        ])
      })

      for (const [value, expected] of [
        ['', []],
        [' , , ', []],
        ['md5', ['md5']],
        [' SHA256, ,Des-CBC ', ['sha256', 'des-cbc']],
      ]) {
        it(`parses ${JSON.stringify(value)} and reports environment telemetry`, () => {
          process.env[name] = value

          const config = getConfig()

          assert.deepStrictEqual(config.iast[name], expected)
          assertConfigUpdateContains(updateConfig.lastCall.args[0], [
            { name, value, origin: 'env_var' },
          ])
        })
      }
    })
  }

  describe('DD_APPSEC_AGENTIC_ONBOARDING', () => {
    // RFC-1113: reported verbatim in configuration telemetry, always emitted
    // (empty value with origin=default when unset). No effect on tracer behavior.
    it('should default to an empty string and report it with origin=default when unset', () => {
      const config = getConfig()

      assert.strictEqual(config.appsec.DD_APPSEC_AGENTIC_ONBOARDING, '')
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_APPSEC_AGENTIC_ONBOARDING', value: '', origin: 'default' },
      ])
    })

    it('should report the value verbatim with origin=env_var when set to true', () => {
      process.env.DD_APPSEC_AGENTIC_ONBOARDING = 'true'

      const config = getConfig()

      assert.strictEqual(config.appsec.DD_APPSEC_AGENTIC_ONBOARDING, 'true')
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_APPSEC_AGENTIC_ONBOARDING', value: 'true', origin: 'env_var' },
      ])
    })

    it('should report an arbitrary value verbatim rather than collapsing to a boolean', () => {
      process.env.DD_APPSEC_AGENTIC_ONBOARDING = 'false'

      const config = getConfig()

      assert.strictEqual(config.appsec.DD_APPSEC_AGENTIC_ONBOARDING, 'false')
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_APPSEC_AGENTIC_ONBOARDING', value: 'false', origin: 'env_var' },
      ])
    })
  })

  describe('DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED', () => {
    it('defaults to enabled independently of Realtime tracing', () => {
      const config = getConfig()
      assert.strictEqual(defaults['openai.DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED'], true)
      assert.strictEqual(config.openai.DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED, true)
      assert.strictEqual(config.openai.DD_OPENAI_REALTIME_ENABLED, true)
      assertConfigUpdateContains(updateConfig.lastCall.args[0], [
        { name: 'DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED', value: true, origin: 'default' },
      ])
    })

    for (const enabled of [false, true]) {
      it('accepts ' + enabled + ' from the environment without disabling Realtime tracing', () => {
        process.env.DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED = String(enabled)
        const config = getConfig()
        assert.strictEqual(config.openai.DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED, enabled)
        assert.strictEqual(config.openai.DD_OPENAI_REALTIME_ENABLED, true)
        assertConfigUpdateContains(updateConfig.lastCall.args[0], [
          { name: 'DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED', value: enabled, origin: 'env_var' },
        ])
      })
    }
  })

  describe('DD_BUNDLER_INJECT_GIT_METADATA', () => {
    it('should default to true', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_BUNDLER_INJECT_GIT_METADATA, true)
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_BUNDLER_INJECT_GIT_METADATA', value: true, origin: 'default' },
      ])
    })

    it('should initialize from the environment', () => {
      process.env.DD_BUNDLER_INJECT_GIT_METADATA = 'false'

      const config = getConfig()

      assert.strictEqual(config.DD_BUNDLER_INJECT_GIT_METADATA, false)
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_BUNDLER_INJECT_GIT_METADATA', value: false, origin: 'env_var' },
      ])
    })
  })

  describe('OTEL_RESOURCE_ATTRIBUTES mapping', () => {
    it('maps deployment.environment as a fallback', () => {
      process.env.OTEL_RESOURCE_ATTRIBUTES =
        'deployment.environment=legacy,service.name=test2,service.version=5,foo=bar1,baz=qux1'

      const config = getConfig()

      assertObjectContains(config, {
        resource: {
          DD_ENV: 'legacy',
          DD_SERVICE: 'test2',
          DD_VERSION: '5',
          DD_TAGS: {
            foo: 'bar1',
            baz: 'qux1',
          },
        },
      })
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment'))
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment.name'))
    })

    it('maps deployment.environment.name', () => {
      process.env.OTEL_RESOURCE_ATTRIBUTES =
        'deployment.environment.name=stable,service.name=test2,service.version=5,foo=bar1,baz=qux1'

      const config = getConfig()

      assertObjectContains(config, {
        resource: {
          DD_ENV: 'stable',
          DD_SERVICE: 'test2',
          DD_VERSION: '5',
          DD_TAGS: {
            foo: 'bar1',
            baz: 'qux1',
          },
        },
      })
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment'))
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment.name'))
    })

    it('prefers deployment.environment.name when it precedes deployment.environment', () => {
      process.env.OTEL_RESOURCE_ATTRIBUTES =
        'deployment.environment.name=stable,deployment.environment=legacy,' +
        'service.name=test2,service.version=5,foo=bar1,baz=qux1'

      const config = getConfig()

      assertObjectContains(config, {
        resource: {
          DD_ENV: 'stable',
          DD_SERVICE: 'test2',
          DD_VERSION: '5',
          DD_TAGS: {
            foo: 'bar1',
            baz: 'qux1',
          },
        },
      })
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment'))
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment.name'))
    })

    it('prefers deployment.environment.name when it follows deployment.environment', () => {
      process.env.OTEL_RESOURCE_ATTRIBUTES =
        'deployment.environment=legacy,deployment.environment.name=stable,' +
        'service.name=test2,service.version=5,foo=bar1,baz=qux1'

      const config = getConfig()

      assertObjectContains(config, {
        resource: {
          DD_ENV: 'stable',
          DD_SERVICE: 'test2',
          DD_VERSION: '5',
          DD_TAGS: {
            foo: 'bar1',
            baz: 'qux1',
          },
        },
      })
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment'))
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment.name'))
    })

    it('percent-decodes resource attribute keys and values', () => {
      process.env.OTEL_RESOURCE_ATTRIBUTES = 'service.name=my%20service,team%2Ename=a%3Db%2Cc,emoji=%F0%9F%9A%80'

      const config = getConfig()

      assertObjectContains(config, {
        resource: {
          DD_SERVICE: 'my service',
          DD_TAGS: {
            'team.name': 'a=b,c',
            emoji: '\u{1F680}',
          },
        },
      })
    })

    it('preserves decoded resource attribute order', () => {
      process.env.OTEL_RESOURCE_ATTRIBUTES = 'team.name=first,team%2Ename=second,team.name=last,value=a%252Cb'

      const config = getConfig()

      assert.strictEqual(config.resource.DD_TAGS['team.name'], 'last')
      assert.strictEqual(config.resource.DD_TAGS.value, 'a%2Cb')
    })

    it('rejects resource attributes when a malformed entry is overwritten', () => {
      process.env.OTEL_RESOURCE_ATTRIBUTES = 'service.name=otel-service,team=%ZZ,team=valid'

      const config = getConfig()

      assert.strictEqual(config.resource.DD_TAGS.team, undefined)
      assert.notStrictEqual(config.resource.DD_SERVICE, 'otel-service')
      assert.ok(log.warn.calledWithMatch('Invalid MAP input:'))
    })

    it('keeps percent-encoded Datadog tags literal', () => {
      process.env.DD_TAGS = 'team:100%,value:a%2Cb'

      const config = getConfig()

      assert.strictEqual(config.resource.DD_TAGS.team, '100%')
      assert.strictEqual(config.resource.DD_TAGS.value, 'a%2Cb')
    })

    it('keeps DD_ENV precedence over deployment environment resource attributes', () => {
      process.env.DD_ENV = 'datadog'
      process.env.OTEL_RESOURCE_ATTRIBUTES =
        'deployment.environment=legacy,deployment.environment.name=stable,foo=bar1'

      const config = getConfig()

      assertObjectContains(config, {
        resource: {
          DD_ENV: 'datadog',
          DD_TAGS: {
            foo: 'bar1',
          },
        },
      })
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment'))
      assert.ok(!Object.hasOwn(config.resource.DD_TAGS, 'deployment.environment.name'))
    })
  })

  // TODO: update default when adding grpc support
  it('should default OTLP endpoints to the DD agent host with the signal subpath', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT
    delete process.env.DD_AGENT_HOST
    const config = getConfig()
    // Host follows the DD agent (default 127.0.0.1); the signal subpath is baked into the default
    // so telemetry reports the full URL users will hit.
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://127.0.0.1:4318/v1/traces')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, 'http://127.0.0.1:4318/v1/metrics')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://127.0.0.1:4318/v1/logs')
    // Only profiles exported over OTLP get an endpoint
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT, undefined)
  })

  it('should default the OTLP profiles endpoint with OTEL_PROFILES_EXPORTER=otlp', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT
    delete process.env.DD_AGENT_HOST
    process.env.OTEL_PROFILES_EXPORTER = 'otlp'
    const config = getConfig()
    // Profiles are an OTLP signal in development, with its own path
    assert.strictEqual(
      config.OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT,
      'http://127.0.0.1:4318/v1development/profiles'
    )
  })

  it('should disable profiling with OTEL_PROFILES_EXPORTER=none unless DD_PROFILING_ENABLED is set', () => {
    process.env.OTEL_PROFILES_EXPORTER = 'none'
    assert.strictEqual(getConfig().profiling.DD_PROFILING_ENABLED, 'false')

    process.env.DD_PROFILING_ENABLED = 'true'
    assert.strictEqual(getConfig().profiling.DD_PROFILING_ENABLED, 'true')
  })

  it('should accept DD_PROFILING_ENABLED=ready in any case', () => {
    process.env.DD_PROFILING_ENABLED = 'ready'
    assert.strictEqual(getConfig().profiling.DD_PROFILING_ENABLED, 'ready')

    process.env.DD_PROFILING_ENABLED = 'READY'
    assert.strictEqual(getConfig().profiling.DD_PROFILING_ENABLED, 'ready')
  })

  it('should treat an empty generic OTLP endpoint as unset', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = ''
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
    delete process.env.DD_AGENT_HOST

    const config = getConfig()

    assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://127.0.0.1:4318/v1/traces')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, 'http://127.0.0.1:4318/v1/metrics')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://127.0.0.1:4318/v1/logs')
  })

  it('should default OTLP endpoints to the agent host when DD_AGENT_HOST is set', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
    process.env.DD_AGENT_HOST = 'myHostName'
    const config = getConfig()
    // In the unified-agent model, OTLP lives on the same host as the DD agent (different port),
    // so DD_AGENT_HOST drives the default OTLP host too.
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://myHostName:4318/v1/traces')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, 'http://myHostName:4318/v1/metrics')
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://myHostName:4318/v1/logs')
  })

  it('should correctly map OTEL_TRACES_SAMPLER and OTEL_TRACES_SAMPLER_ARG', () => {
    process.env.OTEL_TRACES_SAMPLER = 'always_on'
    process.env.OTEL_TRACES_SAMPLER_ARG = '0.1'
    let config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 1.0)

    process.env.OTEL_TRACES_SAMPLER = 'always_off'
    config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.0)

    process.env.OTEL_TRACES_SAMPLER = 'traceidratio'
    config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.1)

    process.env.OTEL_TRACES_SAMPLER = 'parentbased_always_on'
    config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 1.0)

    process.env.OTEL_TRACES_SAMPLER = 'parentbased_always_off'
    config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.0)

    process.env.OTEL_TRACES_SAMPLER = 'parentbased_traceidratio'
    config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.1)
  })

  it('should log when a non-parentbased sampler is upgraded to its parentbased equivalent', () => {
    for (const [sampler, parentBased] of [
      ['always_on', 'parentbased_always_on'],
      ['always_off', 'parentbased_always_off'],
      ['traceidratio', 'parentbased_traceidratio'],
    ]) {
      log.info.resetHistory()
      process.env.OTEL_TRACES_SAMPLER = sampler
      process.env.OTEL_TRACES_SAMPLER_ARG = '0.5'
      getConfig()
      sinon.assert.calledWith(
        log.info,
        'OTEL_TRACES_SAMPLER=%s does not respect upstream sampling decisions; using parent-based equivalent %s instead',
        sampler,
        parentBased
      )
    }
  })

  it('should not log a sampler upgrade for parentbased samplers', () => {
    for (const sampler of ['parentbased_always_on', 'parentbased_always_off', 'parentbased_traceidratio']) {
      log.info.resetHistory()
      process.env.OTEL_TRACES_SAMPLER = sampler
      process.env.OTEL_TRACES_SAMPLER_ARG = '0.5'
      getConfig()
      const upgradeCall = log.info.getCalls().find(
        (call) => call.args[0]?.includes?.('does not respect upstream sampling decisions')
      )
      assert.strictEqual(upgradeCall, undefined)
    }
  })

  it('should default OTEL_TRACES_SAMPLER to parentbased_always_on when OTEL_TRACES_EXPORTER is otlp', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    const config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 1.0)
  })

  it('should not default OTEL_TRACES_SAMPLER when OTEL_TRACES_EXPORTER is not otlp', () => {
    const config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
  })

  it('should not default OTEL_TRACES_SAMPLER when OTEL_TRACES_EXPORTER is otlp but the exporter is electron', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    const config = getConfig({ experimental: { exporter: 'electron' } })
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
  })

  it('should still respect an explicit OTEL_TRACES_SAMPLER when the exporter is electron', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.OTEL_TRACES_SAMPLER = 'always_off'
    const config = getConfig({ experimental: { exporter: 'electron' } })
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0)
  })

  for (const [name, options] of [
    ['electron', { experimental: { exporter: 'electron' } }],
    ['agentless', { experimental: { exporter: 'agentless' } }],
    ['Test Optimization', { isCiVisibility: true }],
  ]) {
    it(`should not infer OTel sampling or span metrics for ${name}`, () => {
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      process.env.DD_METRICS_OTEL_ENABLED = 'true'
      const config = getConfig(options)

      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
      assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, false)
    })

    it(`should preserve explicit OTel sampling and span metrics for ${name}`, () => {
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      process.env.OTEL_TRACES_SAMPLER = 'always_off'
      process.env.OTEL_TRACES_SPAN_METRICS_ENABLED = 'true'
      const config = getConfig(options)

      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0)
      assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, true)
    })
  }

  it('should keep OTEL_TRACES_EXPORTER=otlp', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
  })

  it('should default OTEL_TRACES_EXPORTER to undefined when not set (opt-in)', () => {
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, undefined)
  })

  describe('OTEL_TRACES_EXPORTER list', () => {
    it('should select otlp when it is listed next to an unsupported exporter', () => {
      process.env.OTEL_TRACES_EXPORTER = 'console,otlp'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      sinon.assert.calledWithExactly(
        log.warn,
        "Unsupported exporters ignored: 'console' for OTEL_TRACES_EXPORTER (source: env_var)"
      )
    })

    it('should pick the default when none is combined with otlp', () => {
      process.env.OTEL_TRACES_EXPORTER = 'none,otlp'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, undefined)
      sinon.assert.calledWithExactly(
        log.warn,
        "'none' cannot be combined with other exporters: 'none,otlp' for OTEL_TRACES_EXPORTER (source: env_var), " +
          'picked default'
      )
    })

    it('should pick the default when none is combined with an unsupported exporter', () => {
      process.env.OTEL_TRACES_EXPORTER = 'none,console'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, undefined)
      sinon.assert.calledWithExactly(
        log.warn,
        "'none' cannot be combined with other exporters: 'none,console' for OTEL_TRACES_EXPORTER (source: env_var), " +
          'picked default'
      )
    })

    it('should select none when it is the only listed exporter', () => {
      process.env.OTEL_TRACES_EXPORTER = ' NONE , ,none'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
      sinon.assert.notCalled(log.warn)
    })

    it('should trim entries, ignore case and skip blank entries', () => {
      process.env.OTEL_TRACES_EXPORTER = ' OTLP , ,'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      sinon.assert.notCalled(log.warn)
    })

    it('should pick the default when no supported exporter is listed', () => {
      process.env.OTEL_TRACES_EXPORTER = 'console,zipkin'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, undefined)
      sinon.assert.calledWithExactly(
        log.warn,
        "Unsupported exporters ignored: 'console,zipkin' for OTEL_TRACES_EXPORTER (source: env_var), picked default"
      )
    })
  })

  it('should disable OTel semantics when the trace exporter is explicitly none', () => {
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'

    const config = getConfig()

    assert.strictEqual(config.DD_TRACE_OTEL_SEMANTICS_ENABLED, false)
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
    sinon.assert.calledWithExactly(
      log.warn,
      'DD_TRACE_OTEL_SEMANTICS_ENABLED is deactivated due to OTEL_TRACES_EXPORTER set to "none"'
    )
  })

  for (const exporter of [undefined, 'otlp']) {
    it(`should respect the Datadog agent protocol with OTel semantics and exporter=${exporter}`, () => {
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      process.env.DD_TRACE_AGENT_PROTOCOL_VERSION = '0.5'
      if (exporter) process.env.OTEL_TRACES_EXPORTER = exporter

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_OTEL_SEMANTICS_ENABLED, false)
      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
    })
  }

  for (const [key, value] of [
    ['DD_AGENTLESS_ENABLED', 'true'],
    ['_DD_APM_TRACING_AGENTLESS_ENABLED', 'true'],
    ['DD_TRACE_EXPERIMENTAL_EXPORTER', 'agentless'],
  ]) {
    it(`should disable OTel semantics when ${key} selects Datadog intake`, () => {
      process.env[key] = value
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'none'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_OTEL_SEMANTICS_ENABLED, false)
      assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'agentless')
      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
      sinon.assert.calledWith(log.warn,
        'Agentless tracing is incompatible with DD_TRACE_OTEL_SEMANTICS_ENABLED. ' +
        'DD_TRACE_OTEL_SEMANTICS_ENABLED deactivated')
    })
  }

  it('should disable OTel semantics without overriding Test Optimization settings', () => {
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'
    process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'v1'
    process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'true'

    const config = getConfig({
      isCiVisibility: true,
      experimental: { exporter: 'jest_worker' },
    })

    assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'jest_worker')
    assert.strictEqual(config.DD_TRACE_OTEL_SEMANTICS_ENABLED, false)
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
    assert.strictEqual(config.tracing.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA, 'v1')
    assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, true)
    sinon.assert.calledOnceWithExactly(
      log.warn,
      'Test Optimization is incompatible with DD_TRACE_OTEL_SEMANTICS_ENABLED. ' +
      'Deactivating DD_TRACE_OTEL_SEMANTICS_ENABLED'
    )
    assertConfigUpdateContains(updateConfig.firstCall.args[0], [
      { name: 'DD_TRACE_OTEL_SEMANTICS_ENABLED', value: false, origin: 'calculated' },
    ])
  })

  it('should disable OTel semantics without overriding Electron exporter settings', () => {
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.DD_TRACE_EXPERIMENTAL_EXPORTER = 'electron'
    process.env.OTEL_TRACES_EXPORTER = 'none'
    process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'v1'
    process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'electron')
    assert.strictEqual(config.DD_TRACE_OTEL_SEMANTICS_ENABLED, false)
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
    assert.strictEqual(config.tracing.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA, 'v1')
    assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, true)
    sinon.assert.calledOnceWithExactly(
      log.warn,
      'DD_TRACE_EXPERIMENTAL_EXPORTER=electron is incompatible with DD_TRACE_OTEL_SEMANTICS_ENABLED. ' +
      'DD_TRACE_OTEL_SEMANTICS_ENABLED deactivated'
    )
    assertConfigUpdateContains(updateConfig.firstCall.args[0], [
      { name: 'DD_TRACE_OTEL_SEMANTICS_ENABLED', value: false, origin: 'calculated' },
    ])
  })

  for (const endpoint of [undefined, '', 'http://collector:4318']) {
    it(`should use OTLP in Lambda with endpoint=${endpoint}`, () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-func'
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      if (endpoint !== undefined) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_OTEL_SEMANTICS_ENABLED, true)
      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
        `${endpoint || 'http://127.0.0.1:4318'}/v1/traces`)
    })
  }

  it('should disable OTLP traces export when DD_TRACE_AGENT_PROTOCOL_VERSION is set', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.DD_TRACE_AGENT_PROTOCOL_VERSION = '0.5'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
  })

  it('should not disable OTLP traces export when DD_TRACE_AGENT_PROTOCOL_VERSION is unset', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    delete process.env.DD_TRACE_AGENT_PROTOCOL_VERSION
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
  })

  it('should disable OTLP traces export when DD_TRACE_AGENT_PROTOCOL_VERSION is set', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.DD_TRACE_AGENT_PROTOCOL_VERSION = '0.4'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'none')
  })

  it('should fall back to http/protobuf when OTEL_EXPORTER_OTLP_TRACES_PROTOCOL is unsupported', () => {
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = 'http/xml'
    const config = getConfig()
    const warnCall = log.warn.getCalls().find(
      (call) => call.args[0]?.includes?.("'http/xml' for OTEL_EXPORTER_OTLP_TRACES_PROTOCOL")
    )
    assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL, 'http/protobuf')
    assert.ok(warnCall)
  })

  for (const protocol of ['grpc', 'http/json', 'http/protobuf']) {
    it(`should normalize supported OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ${protocol} casing without warning`, () => {
      process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = protocol.toUpperCase()
      const config = getConfig()
      const warnCall = log.warn.getCalls().find(
        (call) => call.args[0]?.includes?.('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL')
      )
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL, protocol)
      assert.strictEqual(warnCall, undefined)
    })
  }

  it('should use DD_TRACE_SAMPLE_RATE over the parentbased_always_on default when OTEL_TRACES_EXPORTER is otlp', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.DD_TRACE_SAMPLE_RATE = '0.5'
    const config = getConfig()
    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)
  })

  it('should leave span metrics disabled when OTLP traces and OTel metrics are enabled', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.DD_METRICS_OTEL_ENABLED = 'true'
    process.env.DD_TRACE_STATS_COMPUTATION_ENABLED = 'true'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, false)
    assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, false)
    assert.strictEqual(config.getOrigin('stats.DD_TRACE_STATS_COMPUTATION_ENABLED'), 'calculated')
    assertObjectContains(getLatestConfigUpdate('DD_TRACE_STATS_COMPUTATION_ENABLED'), {
      value: false,
      origin: 'calculated',
    })
  })

  it('should not auto-enable OTEL_TRACES_SPAN_METRICS_ENABLED when OTEL_TRACES_EXPORTER is not otlp', () => {
    process.env.DD_METRICS_OTEL_ENABLED = 'true'
    process.env.DD_TRACE_STATS_COMPUTATION_ENABLED = 'true'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, false)
    assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, true)
    assert.strictEqual(config.getOrigin('stats.DD_TRACE_STATS_COMPUTATION_ENABLED'), 'env_var')
    assertObjectContains(getLatestConfigUpdate('DD_TRACE_STATS_COMPUTATION_ENABLED'), {
      value: true,
      origin: 'env_var',
    })
  })

  it('should not auto-enable OTEL_TRACES_SPAN_METRICS_ENABLED when DD_METRICS_OTEL_ENABLED is false', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, false)
    assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, false)
  })

  it('should respect explicit OTEL_TRACES_SPAN_METRICS_ENABLED=false', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.DD_METRICS_OTEL_ENABLED = 'true'
    process.env.DD_TRACE_STATS_COMPUTATION_ENABLED = 'true'
    process.env.OTEL_TRACES_SPAN_METRICS_ENABLED = 'false'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, false)
    assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, false)
    assert.strictEqual(config.getOrigin('stats.DD_TRACE_STATS_COMPUTATION_ENABLED'), 'calculated')
    assertObjectContains(getLatestConfigUpdate('DD_TRACE_STATS_COMPUTATION_ENABLED'), {
      value: false,
      origin: 'calculated',
    })
  })

  it('should enable stats computation when OTLP span metrics are explicitly enabled', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.DD_METRICS_OTEL_ENABLED = 'false'
    process.env.DD_TRACE_STATS_COMPUTATION_ENABLED = 'false'
    process.env.OTEL_TRACES_SPAN_METRICS_ENABLED = 'true'
    const config = getConfig()
    assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, true)
    assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, true)
    assert.strictEqual(config.getOrigin('stats.DD_TRACE_STATS_COMPUTATION_ENABLED'), 'calculated')
    assertObjectContains(getLatestConfigUpdate('DD_TRACE_STATS_COMPUTATION_ENABLED'), {
      value: true,
      origin: 'calculated',
    })
  })

  describe('HTTP server error statuses', () => {
    it('should default to 500-599', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_SERVER_ERROR_STATUSES, '500-599')
    })

    it('should initialize from DD_TRACE_HTTP_SERVER_ERROR_STATUSES', () => {
      process.env.DD_TRACE_HTTP_SERVER_ERROR_STATUSES = '400-499'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_SERVER_ERROR_STATUSES, '400-499')
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_TRACE_HTTP_SERVER_ERROR_STATUSES', value: '400-499', origin: 'env_var' },
      ])
    })

    it('should fall back to DD_HTTP_SERVER_ERROR_STATUSES', () => {
      process.env.DD_HTTP_SERVER_ERROR_STATUSES = '400-499'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_SERVER_ERROR_STATUSES, '400-499')
    })

    it('should prefer DD_TRACE_HTTP_SERVER_ERROR_STATUSES over DD_HTTP_SERVER_ERROR_STATUSES', () => {
      process.env.DD_HTTP_SERVER_ERROR_STATUSES = '400-499'
      process.env.DD_TRACE_HTTP_SERVER_ERROR_STATUSES = '500-599'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_SERVER_ERROR_STATUSES, '500-599')
    })
  })

  describe('HTTP client error statuses', () => {
    it('should leave the default to the HTTP status validator', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES, undefined)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_TRACE_HTTP_CLIENT_ERROR_STATUSES', value: null, origin: 'default' },
      ])
    })

    it('should initialize from DD_TRACE_HTTP_CLIENT_ERROR_STATUSES', () => {
      process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES = '500-599'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES, '500-599')
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_TRACE_HTTP_CLIENT_ERROR_STATUSES', value: '500-599', origin: 'env_var' },
      ])
    })
  })

  describe('HTTP client resource name quantization', () => {
    it('should default to false', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE, false)
    })

    it('should initialize from DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE', () => {
      process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE, true)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE', value: true, origin: 'env_var' },
      ])
    })
  })

  it('should initialize with the correct defaults', () => {
    const config = getConfig()

    assertObjectContains(config, {
      DD_APP_KEY: undefined,
      appsec: {
        DD_API_SECURITY_ENABLED: true,
        DD_API_SECURITY_SAMPLE_DELAY: 30,
        DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: true,
        DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT: 300,
        DD_API_SECURITY_DOWNSTREAM_BODY_ANALYSIS_SAMPLE_RATE: 0.5,
        DD_API_SECURITY_MAX_DOWNSTREAM_REQUEST_BODY_ANALYSIS: 1,
        DD_API_SECURITY_MAX_DOWNSTREAM_BODY_BYTES: 10485760,
        DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML: undefined,
        DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON: undefined,
        DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON: undefined,
        DD_APPSEC_ENABLED: undefined,
        DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE: 'identification',
        DD_APPSEC_COLLECT_ALL_HEADERS: false,
        DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED: true,
        DD_APPSEC_MAX_COLLECTED_HEADERS: 50,
        DD_APPSEC_RASP_COLLECT_REQUEST_BODY: false,
        DD_APPSEC_RULES: undefined,
        DD_APPSEC_RASP_ENABLED: true,
        DD_APPSEC_TRACE_RATE_LIMIT: 100,
        DD_APPSEC_SCA_ENABLED: undefined,
        DD_APPSEC_STACK_TRACE_ENABLED: true,
        DD_APPSEC_MAX_STACK_TRACE_DEPTH: 32,
        DD_APPSEC_MAX_STACK_TRACES: 2,
        DD_APPSEC_WAF_TIMEOUT: 5e3,
      },
      DD_CRASHTRACKING_ENABLED: true,
      debug: false,
      dogstatsd: {
        DD_DOGSTATSD_HOST: '127.0.0.1',
        DD_DOGSTATSD_PORT: 8125,
      },
      dynamicInstrumentation: {
        DD_DYNAMIC_INSTRUMENTATION_ENABLED: false,
        DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: 50,
        DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE: undefined,
        DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS: 1,
      },
      resource: {
        DD_ENV: undefined,
        DD_TAGS: {
          service: 'node',
        },
        DD_SERVICE: 'node',
      },
      aiguard: {
        DD_AI_GUARD_BLOCK: true,
        DD_AI_GUARD_ENABLED: false,
        DD_AI_GUARD_ENDPOINT: undefined,
        DD_AI_GUARD_MAX_MESSAGES_LENGTH: 16,
        DD_AI_GUARD_MCP_ENABLED: true,
        DD_AI_GUARD_REDACTION_ENABLED: true,
        DD_AI_GUARD_TIMEOUT: 10_000,
        DD_AI_GUARD_MAX_CONTENT_SIZE: 512 * 1024,
      },
      rum: { DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED: false },
      tracing: {
        DD_CODE_ORIGIN_FOR_SPANS_ENABLED: true,
        DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED: false,
        DD_TRACE_CLIENT_IP_ENABLED: false,
        DD_TRACE_CLIENT_IP_HEADER: undefined,
        DD_APM_TRACING_ENABLED: true,
        DD_TRACE_REPORT_HOSTNAME: false,
        DD_TRACE_EXPERIMENTAL_EXPORTER: '',
        DD_TRACE_MIDDLEWARE_TRACING_ENABLED: true,
        DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v0',
        DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED: false,
        DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED: false,
      },
      flush: {
        DD_TRACE_FLUSH_INTERVAL: 2000,
        DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 1000,
      },
      DD_HEAP_SNAPSHOT_COUNT: 0,
      DD_HEAP_SNAPSHOT_DESTINATION: '',
      DD_HEAP_SNAPSHOT_INTERVAL: 3600,
      iast: {
        DD_IAST_ENABLED: false,
        DD_IAST_REDACTION_ENABLED: true,
        DD_IAST_REDACTION_NAME_PATTERN: defaults['iast.DD_IAST_REDACTION_NAME_PATTERN'],
        DD_IAST_REDACTION_VALUE_PATTERN: defaults['iast.DD_IAST_REDACTION_VALUE_PATTERN'],
        DD_IAST_STACK_TRACE_ENABLED: true,
        DD_IAST_TELEMETRY_VERBOSITY: 'INFORMATION',
      },
      DD_INJECT_FORCE: false,
      DD_INSTRUMENTATION_INSTALL_ID: undefined,
      DD_INSTRUMENTATION_INSTALL_TIME: undefined,
      DD_INSTRUMENTATION_INSTALL_TYPE: undefined,
      instrumentationSource: 'manual',
      DD_INSTRUMENTATION_CONFIG_ID: undefined,
      DD_LLMOBS_PROMPTS_CACHE_DIR: undefined,
      DD_LLMOBS_PROMPTS_CACHE_TTL: 60,
      DD_LLMOBS_PROMPTS_FILE_CACHE_ENABLED: false,
      DD_LLMOBS_PROMPTS_TIMEOUT: 5,
      llmobs: {
        DD_LLMOBS_AGENTLESS_ENABLED: undefined,
        DD_LLMOBS_ENABLED: false,
        DD_LLMOBS_ML_APP: undefined,
        DD_LLMOBS_PROJECT_NAME: undefined,
        DD_LLMOBS_SAMPLE_RATE: 1,
      },
      logging: {
        DD_TRACE_LOG_LEVEL: 'debug',
      },
      plugins: true,
      agent: {
        DD_TRACE_AGENT_PROTOCOL_VERSION: '0.4',
      },
      DD_TRACE_ENABLED: true,
      remoteConfig: {
        DD_REMOTE_CONFIGURATION_ENABLED: true,
        DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS: 5,
      },
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: false,
        DD_RUNTIME_METRICS_EVENT_LOOP_ENABLED: true,
        DD_RUNTIME_METRICS_GC_ENABLED: true,
        DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED: false,
      },
      sampling: { DD_TRACE_SAMPLE_RATE: undefined },
      DD_TRACE_SCOPE: undefined,
      traceId: {
        DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED: true,
        DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED: true,
      },
      DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT: 'continue',
    })
    assert.deepStrictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS, [])
    assert.deepStrictEqual(
      config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS,
      []
    )
    assert.deepStrictEqual(config.DD_GRPC_CLIENT_ERROR_STATUSES, GRPC_CLIENT_ERROR_STATUSES)
    assert.deepStrictEqual(config.DD_GRPC_SERVER_ERROR_STATUSES, GRPC_SERVER_ERROR_STATUSES)
    assert.deepStrictEqual(config.DD_INJECTION_ENABLED, undefined)
    assert.deepStrictEqual(config.tracing.DD_SERVICE_MAPPING, {})
    assert.deepStrictEqual(
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT,
      ['datadog', 'tracecontext', 'baggage']
    )
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['datadog', 'tracecontext', 'baggage'])
    assert.strictEqual(config.DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP.length, 837)
    assert.strictEqual(config.appsec.DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP.length, 190)
    assert.strictEqual(config.appsec.DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP.length, 578)

    sinon.assert.calledOnce(updateConfig)

    assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
      { name: 'DD_APM_TRACING_ENABLED', value: true, origin: 'default' },
      { name: 'DD_API_SECURITY_ENABLED', value: true, origin: 'default' },
      { name: 'DD_API_SECURITY_SAMPLE_DELAY', value: 30, origin: 'default' },
      { name: 'DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT', value: 300, origin: 'default' },
      { name: 'DD_API_SECURITY_DOWNSTREAM_BODY_ANALYSIS_SAMPLE_RATE', value: 0.5, origin: 'default' },
      { name: 'DD_API_SECURITY_MAX_DOWNSTREAM_REQUEST_BODY_ANALYSIS', value: 1, origin: 'default' },
      { name: 'DD_API_SECURITY_MAX_DOWNSTREAM_BODY_BYTES', value: 10485760, origin: 'default' },
      { name: 'DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML', value: null, origin: 'default' },
      { name: 'DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON', value: null, origin: 'default' },
      { name: 'DD_APPSEC_ENABLED', value: null, origin: 'default' },
      { name: 'DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE', value: 'identification', origin: 'default' },
      { name: 'DD_APPSEC_COLLECT_ALL_HEADERS', value: false, origin: 'default' },
      { name: 'DD_APPSEC_MAX_COLLECTED_HEADERS', value: 50, origin: 'default' },
      { name: 'DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED', value: true, origin: 'default' },
      {
        name: 'DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP',
        // eslint-disable-next-line @stylistic/max-len
        value: '(?i)pass|pw(?:or)?d|secret|(?:api|private|public|access)[_-]?key|token|consumer[_-]?(?:id|key|secret)|sign(?:ed|ature)|bearer|authorization|jsessionid|phpsessid|asp\\.net[_-]sessionid|sid|jwt',
        origin: 'default',
      },
      {
        name: 'DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP',
        // eslint-disable-next-line @stylistic/max-len
        value: '(?i)(?:p(?:ass)?w(?:or)?d|pass(?:[_-]?phrase)?|secret(?:[_-]?key)?|(?:(?:api|private|public|access)[_-]?)key(?:[_-]?id)?|(?:(?:auth|access|id|refresh)[_-]?)?token|consumer[_-]?(?:id|key|secret)|sign(?:ed|ature)?|auth(?:entication|orization)?|jsessionid|phpsessid|asp\\.net(?:[_-]|-)sessionid|sid|jwt)(?:\\s*=([^;&]+)|"\\s*:\\s*("[^"]+"|\\d+))|bearer\\s+([a-z0-9\\._\\-]+)|token\\s*:\\s*([a-z0-9]{13})|gh[opsu]_([0-9a-zA-Z]{36})|ey[I-L][\\w=-]+\\.(ey[I-L][\\w=-]+(?:\\.[\\w.+\\/=-]+)?)|[\\-]{5}BEGIN[a-z\\s]+PRIVATE\\sKEY[\\-]{5}([^\\-]+)[\\-]{5}END[a-z\\s]+PRIVATE\\sKEY|ssh-rsa\\s*([a-z0-9\\/\\.+]{100,})',
        origin: 'default',
      },
      { name: 'DD_APPSEC_RASP_COLLECT_REQUEST_BODY', value: false, origin: 'default' },
      { name: 'DD_APPSEC_RASP_ENABLED', value: true, origin: 'default' },
      { name: 'DD_APPSEC_TRACE_RATE_LIMIT', value: 100, origin: 'default' },
      { name: 'DD_APPSEC_RULES', value: null, origin: 'default' },
      { name: 'DD_APPSEC_SCA_ENABLED', value: null, origin: 'default' },
      { name: 'DD_APPSEC_STACK_TRACE_ENABLED', value: true, origin: 'default' },
      { name: 'DD_APPSEC_MAX_STACK_TRACE_DEPTH', value: 32, origin: 'default' },
      { name: 'DD_APPSEC_MAX_STACK_TRACES', value: 2, origin: 'default' },
      { name: 'DD_APPSEC_WAF_TIMEOUT', value: 5e3, origin: 'default' },
      { name: 'DD_AGENTLESS_LOG_SUBMISSION_ENABLED', value: false, origin: 'default' },
      { name: 'DD_BUNDLER_INJECT_GIT_METADATA', value: true, origin: 'default' },
      { name: 'DD_TEST_SESSION_NAME', value: null, origin: 'default' },
      { name: 'DD_CODE_COVERAGE_FLAGS', value: null, origin: 'default' },
      { name: 'DD_TRACE_CLIENT_IP_ENABLED', value: false, origin: 'default' },
      { name: 'DD_TRACE_CLIENT_IP_HEADER', value: null, origin: 'default' },
      { name: 'DD_CODE_ORIGIN_FOR_SPANS_ENABLED', value: true, origin: 'default' },
      { name: 'DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED', value: false, origin: 'default' },
      { name: 'DD_DBM_PROPAGATION_MODE', value: 'disabled', origin: 'default' },
      { name: 'DD_DOGSTATSD_HOST', value: 'localhost', origin: 'default' },
      { name: 'DD_DOGSTATSD_PORT', value: 8125, origin: 'default' },
      { name: 'DD_DATA_STREAMS_ENABLED', value: false, origin: 'default' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_ENABLED', value: false, origin: 'default' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS', value: 50, origin: 'default' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE', value: null, origin: 'default' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS', value: '', origin: 'default' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS', value: '', origin: 'default' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS', value: 1, origin: 'default' },
      { name: 'DD_ENV', value: null, origin: 'default' },
      { name: 'DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED', value: false, origin: 'default' },
      { name: 'DD_AI_GUARD_ENABLED', value: false, origin: 'default' },
      { name: 'DD_AI_GUARD_BLOCK', value: true, origin: 'default' },
      { name: 'DD_AI_GUARD_ENDPOINT', value: null, origin: 'default' },
      { name: 'DD_AI_GUARD_MAX_CONTENT_SIZE', value: 512 * 1024, origin: 'default' },
      { name: 'DD_AI_GUARD_MAX_MESSAGES_LENGTH', value: 16, origin: 'default' },
      { name: 'DD_AI_GUARD_MCP_ENABLED', value: true, origin: 'default' },
      { name: 'DD_AI_GUARD_REDACTION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_AI_GUARD_TIMEOUT', value: 10_000, origin: 'default' },
      { name: 'DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED', value: false, origin: 'default' },
      { name: 'DD_TRACE_EXPERIMENTAL_EXPORTER', value: '', origin: 'default' },
      { name: 'DD_CIVISIBILITY_FLAKY_RETRY_COUNT', value: 5, origin: 'default' },
      { name: 'DD_TRACE_FLUSH_INTERVAL', value: 2000, origin: 'default' },
      { name: 'DD_TRACE_PARTIAL_FLUSH_MIN_SPANS', value: 1000, origin: 'default' },
      { name: 'DD_TRACE_GIT_METADATA_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_HEADER_TAGS', value: '', origin: 'default' },
      { name: 'DD_AGENT_HOST', value: '127.0.0.1', origin: 'default' },
      { name: 'DD_IAST_DB_ROWS_TO_TAINT', value: 1, origin: 'default' },
      { name: 'DD_IAST_DEDUPLICATION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_IAST_ENABLED', value: false, origin: 'default' },
      { name: 'DD_IAST_MAX_CONCURRENT_REQUESTS', value: 2, origin: 'default' },
      { name: 'DD_IAST_MAX_CONTEXT_OPERATIONS', value: 2, origin: 'default' },
      { name: 'DD_IAST_REDACTION_ENABLED', value: true, origin: 'default' },
      {
        name: 'DD_IAST_REDACTION_NAME_PATTERN',
        value: defaults['iast.DD_IAST_REDACTION_NAME_PATTERN'],
        origin: 'default',
      },
      {
        name: 'DD_IAST_REDACTION_VALUE_PATTERN',
        value: defaults['iast.DD_IAST_REDACTION_VALUE_PATTERN'],
        origin: 'default',
      },
      { name: 'DD_IAST_REQUEST_SAMPLING', value: 30, origin: 'default' },
      { name: 'DD_IAST_SECURITY_CONTROLS_CONFIGURATION', value: null, origin: 'default' },
      { name: 'DD_IAST_STACK_TRACE_ENABLED', value: true, origin: 'default' },
      { name: 'DD_IAST_TELEMETRY_VERBOSITY', value: 'INFORMATION', origin: 'default' },
      { name: 'DD_INJECT_FORCE', value: false, origin: 'default' },
      { name: 'DD_INJECTION_ENABLED', value: null, origin: 'default' },
      { name: 'instrumentationSource', value: 'manual', origin: 'default' },
      { name: 'isCiVisibility', value: false, origin: 'default' },
      { name: 'DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT', value: null, origin: 'default' },
      { name: 'DD_CIVISIBILITY_FLAKY_RETRY_ENABLED', value: true, origin: 'default' },
      { name: 'DD_CIVISIBILITY_GIT_UPLOAD_ENABLED', value: true, origin: 'default' },
      { name: 'DD_CIVISIBILITY_ITR_ENABLED', value: true, origin: 'default' },
      { name: 'DD_CIVISIBILITY_MANUAL_API_ENABLED', value: true, origin: 'default' },
      { name: 'DD_LANGCHAIN_SPAN_CHAR_LIMIT', value: 128, origin: 'default' },
      { name: 'DD_LANGCHAIN_SPAN_PROMPT_COMPLETION_SAMPLE_RATE', value: 1.0, origin: 'default' },
      { name: 'DD_LLMOBS_AGENTLESS_ENABLED', value: null, origin: 'default' },
      { name: 'DD_LLMOBS_ML_APP', value: null, origin: 'default' },
      { name: 'DD_LLMOBS_PROMPTS_CACHE_DIR', value: null, origin: 'default' },
      { name: 'DD_LLMOBS_PROMPTS_CACHE_TTL', value: 60, origin: 'default' },
      { name: 'DD_LLMOBS_PROMPTS_FILE_CACHE_ENABLED', value: false, origin: 'default' },
      { name: 'DD_LLMOBS_PROMPTS_TIMEOUT', value: 5, origin: 'default' },
      { name: 'DD_TEST_FAILED_TEST_REPLAY_ENABLED', value: true, origin: 'default' },
      { name: 'DD_LOGS_INJECTION', value: true, origin: 'default' },
      { name: 'lookup', value: dns.lookup, origin: 'default' },
      { name: 'DD_TRACE_MIDDLEWARE_TRACING_ENABLED', value: true, origin: 'default' },
      { name: 'DD_OPENAI_SPAN_CHAR_LIMIT', value: 128, origin: 'default' },
      { name: 'DD_OPENAI_LOGS_ENABLED', value: false, origin: 'default' },
      { name: 'DD_OPENAI_REALTIME_SIDEBAND_AUDIO_RETRIEVAL_ENABLED', value: true, origin: 'default' },
      { name: 'DD_OPENAI_REALTIME_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_PEER_SERVICE_MAPPING', value: '', origin: 'default' },
      { name: 'plugins', value: true, origin: 'default' },
      { name: 'DD_TRACE_AGENT_PORT', value: 8126, origin: 'default' },
      { name: 'DD_PROFILING_ENABLED', value: 'false', origin: 'default' },
      { name: 'DD_PROFILING_ALLOCATION_ENABLED', value: false, origin: 'default' },
      { name: 'DD_PROFILING_EXPORTERS', value: 'agent', origin: 'default' },
      { name: 'DD_PROFILING_SOURCE_MAP', value: true, origin: 'default' },
      { name: 'DD_TRACE_AGENT_PROTOCOL_VERSION', value: '0.4', origin: 'default' },
      {
        name: 'DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP',
        value: config.DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP,
        origin: 'default',
      },
      { name: 'DD_REMOTE_CONFIGURATION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS', value: 5, origin: 'default' },
      { name: 'DD_TRACE_REPORT_HOSTNAME', value: false, origin: 'default' },
      { name: 'DD_RUNTIME_METRICS_ENABLED', value: false, origin: 'default' },
      { name: 'DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED', value: false, origin: 'default' },
      { name: 'DD_TRACE_SAMPLE_RATE', value: null, origin: 'default' },
      { name: 'DD_TRACE_RATE_LIMIT', value: 100, origin: 'default' },
      { name: 'DD_TRACE_SAMPLING_RULES', value: '[]', origin: 'default' },
      { name: 'DD_TRACE_SCOPE', value: null, origin: 'default' },
      { name: 'DD_SERVICE', value: null, origin: 'default' },
      { name: 'DD_SITE', value: 'datadoghq.com', origin: 'default' },
      { name: 'DD_TRACE_SPAN_ATTRIBUTE_SCHEMA', value: 'v0', origin: 'default' },
      { name: 'DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED', value: false, origin: 'default' },
      { name: 'DD_TRACE_LEGACY_BAGGAGE_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_STARTUP_LOGS', value: DD_MAJOR >= 6, origin: 'default' },
      { name: 'DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH', value: 512, origin: 'default' },
      { name: 'DD_TELEMETRY_DEBUG', value: false, origin: 'default' },
      { name: 'DD_TELEMETRY_DEPENDENCY_COLLECTION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_INSTRUMENTATION_TELEMETRY_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TELEMETRY_HEARTBEAT_INTERVAL', value: 60, origin: 'default' },
      { name: 'DD_TELEMETRY_LOG_COLLECTION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TELEMETRY_METRICS_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_ENABLED', value: true, origin: 'default' },
      { name: 'DD_TRACE_AGENT_URL', value: '', origin: 'default' },
      { name: 'DD_VERSION', value: null, origin: 'default' },
      { name: 'DD_VERTEXAI_SPAN_CHAR_LIMIT', value: 128, origin: 'default' },
      { name: 'DD_VERTEXAI_SPAN_PROMPT_COMPLETION_SAMPLE_RATE', value: 1.0, origin: 'default' },
      { name: 'DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED', value: false, origin: 'default' },
      { name: 'DD_TRACE_STATS_COMPUTATION_ENABLED', value: false, origin: 'default' },
    ].sort(comparator))
  })

  it('should support logging', () => {
    process.env.DD_TRACE_DEBUG = 'true'
    const logger = {
      debug: sinon.spy(),
      error: sinon.spy(),
    }
    getConfig({ logger })

    log.debug('debug')
    log.error('error')

    sinon.assert.calledOnceWithExactly(logger.debug, 'debug')
    sinon.assert.calledOnce(logger.error)
    assert.ok(logger.error.firstCall.args[0] instanceof Error)
    assert.strictEqual(logger.error.firstCall.args[0].message, 'error')
  })

  it('should not warn on undefined DD_TRACE_SPAN_ATTRIBUTE_SCHEMA', () => {
    const config = getConfig({
      logger: {},
    })
    sinon.assert.notCalled(log.warn)
    assert.strictEqual(config.tracing.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA, 'v0')
  })

  it('should initialize from the default service', () => {
    pkg.name = 'test'

    const config = getConfig()

    assert.strictEqual(config.resource.DD_SERVICE, 'test')
    assert.strictEqual(config.resource.DD_TAGS.service, 'test')
  })

  it('should normalize the inferred service name from package.json', () => {
    pkg.name = '@Scope/My-Service'

    const config = getConfig()

    assert.strictEqual(config.resource.DD_SERVICE, 'scope/my-service')
    assert.strictEqual(config.resource.DD_TAGS.service, 'scope/my-service')
  })

  it('should fall back to "node" when the inferred service name normalizes to empty', () => {
    pkg.name = '@@@'

    const config = getConfig()

    assert.strictEqual(config.resource.DD_SERVICE, 'node')
    assert.strictEqual(config.resource.DD_TAGS.service, 'node')
  })

  it('should initialize from the default version', () => {
    pkg.version = '1.2.3'

    const config = getConfig()

    assert.strictEqual(config.resource.DD_VERSION, '1.2.3')
    assert.strictEqual(config.resource.DD_TAGS.version, '1.2.3')
  })

  it('should initialize from environment variables', () => {
    process.env.DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED = 'true'
    process.env.DD_AI_GUARD_BLOCK = 'true'
    process.env.DD_AI_GUARD_ENABLED = 'true'
    process.env.DD_AI_GUARD_ENDPOINT = 'https://dd.datad0g.com/api/unstable/ai-guard'
    process.env.DD_AI_GUARD_MAX_CONTENT_SIZE = String(1024 * 1024)
    process.env.DD_AI_GUARD_MAX_MESSAGES_LENGTH = '32'
    process.env.DD_AI_GUARD_MCP_ENABLED = 'false'
    process.env.DD_AI_GUARD_REDACTION_ENABLED = 'false'
    process.env.DD_AI_GUARD_TIMEOUT = '2000'
    process.env.DD_API_SECURITY_ENABLED = 'true'
    process.env.DD_API_SECURITY_SAMPLE_DELAY = '25'
    process.env.DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED = 'false'
    process.env.DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT = '500'
    process.env.DD_API_SECURITY_DOWNSTREAM_BODY_ANALYSIS_SAMPLE_RATE = '0.75'
    process.env.DD_API_SECURITY_MAX_DOWNSTREAM_REQUEST_BODY_ANALYSIS = '2'
    process.env.DD_API_SECURITY_MAX_DOWNSTREAM_BODY_BYTES = '2048'
    process.env.DD_APM_TRACING_ENABLED = 'false'
    process.env.DD_APP_KEY = 'myAppKey'
    process.env.DD_APPSEC_AUTOMATED_USER_EVENTS_TRACKING = 'extended'
    process.env.DD_APPSEC_COLLECT_ALL_HEADERS = 'true'
    process.env.DD_APPSEC_ENABLED = 'true'
    process.env.DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON = BLOCKED_TEMPLATE_GRAPHQL_PATH
    process.env.DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED = 'false'
    process.env.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML = BLOCKED_TEMPLATE_HTML_PATH
    process.env.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON = BLOCKED_TEMPLATE_JSON_PATH
    process.env.DD_APPSEC_MAX_COLLECTED_HEADERS = '42'
    process.env.DD_APPSEC_MAX_STACK_TRACE_DEPTH = '42'
    process.env.DD_APPSEC_MAX_STACK_TRACES = '5'
    process.env.DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP = '.*'
    process.env.DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP = '.*'
    process.env.DD_APPSEC_RASP_COLLECT_REQUEST_BODY = 'true'
    process.env.DD_APPSEC_RASP_ENABLED = 'false'
    process.env.DD_APPSEC_RULES = RULES_JSON_PATH
    process.env.DD_APPSEC_SCA_ENABLED = 'true'
    process.env.DD_APPSEC_STACK_TRACE_ENABLED = 'false'
    process.env.DD_APPSEC_TRACE_RATE_LIMIT = '42'
    process.env.DD_APPSEC_WAF_TIMEOUT = '42'
    process.env.DD_CODE_ORIGIN_FOR_SPANS_ENABLED = 'false'
    process.env.DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED = 'true'
    process.env.DD_CRASHTRACKING_ENABLED = 'false'
    process.env.DD_DOGSTATSD_HOSTNAME = 'dsd-agent'
    process.env.DD_DOGSTATSD_PORT = '5218'
    process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'
    process.env.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS = '20'
    process.env.DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE = 'probes.json'
    process.env.DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS = 'foo,bar'
    process.env.DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS = 'a,b,c'
    process.env.DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS = '0.1'
    process.env.DD_ENV = 'test'
    process.env.DD_GRPC_CLIENT_ERROR_STATUSES = '3,13,400-403'
    process.env.DD_GRPC_SERVER_ERROR_STATUSES = '3,13,400-403'
    process.env.DD_HEAP_SNAPSHOT_COUNT = '1'
    process.env.DD_HEAP_SNAPSHOT_DESTINATION = '/tmp'
    process.env.DD_HEAP_SNAPSHOT_INTERVAL = '1800'
    process.env.DD_IAST_DB_ROWS_TO_TAINT = '2'
    process.env.DD_IAST_DEDUPLICATION_ENABLED = 'false'
    process.env.DD_IAST_ENABLED = 'true'
    process.env.DD_IAST_MAX_CONCURRENT_REQUESTS = '3'
    process.env.DD_IAST_MAX_CONTEXT_OPERATIONS = '4'
    process.env.DD_IAST_REDACTION_ENABLED = 'false'
    process.env.DD_IAST_REDACTION_NAME_PATTERN = 'REDACTION_NAME_PATTERN'
    process.env.DD_IAST_REDACTION_VALUE_PATTERN = 'REDACTION_VALUE_PATTERN'
    process.env.DD_IAST_REQUEST_SAMPLING = '40'
    process.env.DD_IAST_SECURITY_CONTROLS_CONFIGURATION = 'SANITIZER:CODE_INJECTION:sanitizer.js:method'
    process.env.DD_IAST_STACK_TRACE_ENABLED = 'false'
    process.env.DD_IAST_TELEMETRY_VERBOSITY = 'DEBUG'
    process.env.DD_INJECT_FORCE = 'false'
    process.env.DD_INJECTION_ENABLED = 'tracer'
    process.env.DD_INSTRUMENTATION_CONFIG_ID = 'abcdef123'
    process.env.DD_INSTRUMENTATION_INSTALL_ID = '68e75c48-57ca-4a12-adfc-575c4b05fcbe'
    process.env.DD_INSTRUMENTATION_INSTALL_TIME = '1703188212'
    process.env.DD_INSTRUMENTATION_INSTALL_TYPE = 'k8s_single_step'
    process.env.DD_LANGCHAIN_SPAN_CHAR_LIMIT = '50'
    process.env.DD_LANGCHAIN_SPAN_PROMPT_COMPLETION_SAMPLE_RATE = '0.5'
    process.env.DD_LLMOBS_AGENTLESS_ENABLED = 'true'
    process.env.DD_LLMOBS_ML_APP = 'myMlApp'
    process.env.DD_PROFILING_ENABLED = 'true'
    process.env.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS = '42'
    process.env.DD_REMOTE_CONFIGURATION_ENABLED = 'false'
    process.env.DD_RUNTIME_METRICS_ENABLED = 'true'
    process.env.DD_RUNTIME_METRICS_EVENT_LOOP_ENABLED = 'false'
    process.env.DD_RUNTIME_METRICS_GC_ENABLED = 'false'
    process.env.DD_RUNTIME_METRICS_NATIVE = 'false'
    process.env.DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED = 'true'
    process.env.DD_SERVICE = 'service'
    process.env.DD_SERVICE_MAPPING = 'a:aa, b:bb'
    process.env.DD_SPAN_SAMPLING_RULES = `[
      {"service":"mysql","name":"mysql.query","sample_rate":0.0,"max_per_second":1},
      {"service":"mysql","sample_rate":0.5},
      {"service":"mysql","sample_rate":1.0},
      {"sample_rate":0.1}
    ]`
    process.env.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED = 'true'
    process.env.DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED = 'true'
    process.env.DD_TRACE_AGENT_HOSTNAME = 'agent'
    process.env.DD_TRACE_AGENT_PORT = '6218'
    process.env.DD_TRACE_AGENT_PROTOCOL_VERSION = '0.5'
    process.env.DD_TRACE_CLIENT_IP_ENABLED = 'true'
    process.env.DD_TRACE_CLIENT_IP_HEADER = 'x-true-client-ip'
    process.env.DD_TRACE_DEBUG = 'true'
    process.env.DD_TRACE_ENABLED = 'true'
    process.env.DD_TRACE_EXPERIMENTAL_EXPORTER = 'log'
    process.env.DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED = 'true'
    process.env.DD_TRACE_EXPERIMENTAL_INTERNAL_ERRORS_ENABLED = 'true'
    process.env.DD_TRACE_GLOBAL_TAGS = 'foo:bar,baz:qux'
    process.env.DD_TRACE_MIDDLEWARE_TRACING_ENABLED = 'false'
    process.env.DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP = '.*'
    process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'true'
    process.env.DD_TRACE_PEER_SERVICE_MAPPING = 'c:cc, d:dd'
    process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'restart'
    process.env.DD_TRACE_PROPAGATION_STYLE_EXTRACT = 'b3,tracecontext'
    process.env.DD_TRACE_PROPAGATION_STYLE_INJECT = 'b3,tracecontext'
    process.env.DD_TRACE_RATE_LIMIT = '-1'
    process.env.DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED = 'true'
    process.env.DD_TRACE_REPORT_HOSTNAME = 'true'
    process.env.DD_TRACE_SAMPLE_RATE = '0.5'
    process.env.DD_TRACE_SAMPLING_RULES = `[
      {"service":"usersvc","name":"healthcheck","sample_rate":0.0,"discard":true },
      {"service":"usersvc","sample_rate":0.5},
      {"service":"authsvc","sample_rate":1.0},
      {"sample_rate":0.1}
    ]`
    process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'v1'
    process.env.DD_TRACING_ENABLED = 'false'
    process.env.DD_VERSION = '1.0.0'
    process.env.DD_VERTEXAI_SPAN_CHAR_LIMIT = '50'
    process.env.DD_VERTEXAI_SPAN_PROMPT_COMPLETION_SAMPLE_RATE = '0.5'

    const config = getConfig()

    assertObjectContains(config, {
      DD_APP_KEY: 'myAppKey',
      appsec: {
        DD_API_SECURITY_ENABLED: true,
        DD_API_SECURITY_SAMPLE_DELAY: 25,
        DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false,
        DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT: 500,
        DD_API_SECURITY_DOWNSTREAM_BODY_ANALYSIS_SAMPLE_RATE: 0.75,
        DD_API_SECURITY_MAX_DOWNSTREAM_REQUEST_BODY_ANALYSIS: 2,
        DD_API_SECURITY_MAX_DOWNSTREAM_BODY_BYTES: 2048,
        DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON: BLOCKED_TEMPLATE_GRAPHQL,
        DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML: BLOCKED_TEMPLATE_HTML,
        DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON: BLOCKED_TEMPLATE_JSON,
        DD_APPSEC_ENABLED: true,
        DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE: 'extended',
        DD_APPSEC_COLLECT_ALL_HEADERS: true,
        DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED: false,
        DD_APPSEC_MAX_COLLECTED_HEADERS: 42,
        DD_APPSEC_RASP_COLLECT_REQUEST_BODY: true,
        DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP: '.*',
        DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP: '.*',
        DD_APPSEC_RASP_ENABLED: false,
        DD_APPSEC_TRACE_RATE_LIMIT: 42,
        DD_APPSEC_RULES: RULES_JSON_PATH,
        DD_APPSEC_SCA_ENABLED: true,
        DD_APPSEC_STACK_TRACE_ENABLED: false,
        DD_APPSEC_MAX_STACK_TRACE_DEPTH: 42,
        DD_APPSEC_MAX_STACK_TRACES: 5,
        DD_APPSEC_WAF_TIMEOUT: 42,
      },
      DD_CRASHTRACKING_ENABLED: false,
      debug: true,
      dogstatsd: {
        DD_DOGSTATSD_HOST: 'dsd-agent',
        DD_DOGSTATSD_PORT: 5218,
      },
      dynamicInstrumentation: {
        DD_DYNAMIC_INSTRUMENTATION_ENABLED: true,
        DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: 20,
        DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE: 'probes.json',
        DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS: ['foo', 'bar'],
        DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS: ['a', 'b', 'c'],
        DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS: 0.1,
      },
      resource: {
        DD_ENV: 'test',
        DD_SERVICE: 'service',
        DD_TAGS: {
          foo: 'bar',
          baz: 'qux',
          service: 'service',
          version: '1.0.0',
          env: 'test',
        },
        DD_VERSION: '1.0.0',
      },
      aiguard: {
        DD_AI_GUARD_BLOCK: true,
        DD_AI_GUARD_ENABLED: true,
        DD_AI_GUARD_ENDPOINT: 'https://dd.datad0g.com/api/unstable/ai-guard',
        DD_AI_GUARD_MAX_CONTENT_SIZE: 1024 * 1024,
        DD_AI_GUARD_MAX_MESSAGES_LENGTH: 32,
        DD_AI_GUARD_MCP_ENABLED: false,
        DD_AI_GUARD_REDACTION_ENABLED: false,
        DD_AI_GUARD_TIMEOUT: 2000,
      },
      rum: { DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED: true },
      tracing: {
        DD_CODE_ORIGIN_FOR_SPANS_ENABLED: false,
        DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED: true,
        DD_TRACE_CLIENT_IP_ENABLED: true,
        DD_TRACE_CLIENT_IP_HEADER: 'x-true-client-ip',
        DD_APM_TRACING_ENABLED: false,
        DD_TRACE_REPORT_HOSTNAME: true,
        DD_TRACE_EXPERIMENTAL_EXPORTER: 'log',
        DD_TRACE_MIDDLEWARE_TRACING_ENABLED: false,
        DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v1',
        DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED: true,
        DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED: true,
      },
      agent: {
        DD_AGENT_HOST: 'agent',
        DD_TRACE_AGENT_PROTOCOL_VERSION: '0.4',
      },
      DD_HEAP_SNAPSHOT_COUNT: 1,
      DD_HEAP_SNAPSHOT_DESTINATION: '/tmp',
      DD_HEAP_SNAPSHOT_INTERVAL: 1800,
      iast: {
        DD_IAST_DB_ROWS_TO_TAINT: 2,
        DD_IAST_DEDUPLICATION_ENABLED: false,
        DD_IAST_ENABLED: true,
        DD_IAST_MAX_CONCURRENT_REQUESTS: 3,
        DD_IAST_MAX_CONTEXT_OPERATIONS: 4,
        DD_IAST_REDACTION_ENABLED: false,
        DD_IAST_REDACTION_NAME_PATTERN: 'REDACTION_NAME_PATTERN',
        DD_IAST_REDACTION_VALUE_PATTERN: 'REDACTION_VALUE_PATTERN',
        DD_IAST_REQUEST_SAMPLING: 40,
        DD_IAST_SECURITY_CONTROLS_CONFIGURATION: 'SANITIZER:CODE_INJECTION:sanitizer.js:method',
        DD_IAST_STACK_TRACE_ENABLED: false,
        DD_IAST_TELEMETRY_VERBOSITY: 'DEBUG',
      },
      DD_INSTRUMENTATION_CONFIG_ID: 'abcdef123',
      llmobs: {
        DD_LLMOBS_AGENTLESS_ENABLED: true,
        DD_LLMOBS_ML_APP: 'myMlApp',
      },
      DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP: '.*',
      remoteConfig: {
        DD_REMOTE_CONFIGURATION_ENABLED: false,
        DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS: 42,
      },
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: true,
        DD_RUNTIME_METRICS_EVENT_LOOP_ENABLED: false,
        DD_RUNTIME_METRICS_GC_ENABLED: false,
        DD_RUNTIME_METRICS_NATIVE: false,
        DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED: true,
      },
      sampling: { DD_TRACE_SAMPLE_RATE: 0.5 },
      traceId: {
        DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED: true,
        DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED: true,
      },
      DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT: 'restart',
      DD_TRACE_ENABLED: true,
    })
    assert.deepStrictEqual(config.DD_GRPC_CLIENT_ERROR_STATUSES, [3, 13, 400, 401, 402, 403])
    assert.deepStrictEqual(config.DD_GRPC_SERVER_ERROR_STATUSES, [3, 13, 400, 401, 402, 403])
    assert.strictEqual(config.DD_INSTRUMENTATION_INSTALL_ID, '68e75c48-57ca-4a12-adfc-575c4b05fcbe')
    assert.strictEqual(config.DD_INSTRUMENTATION_INSTALL_TYPE, 'k8s_single_step')
    assert.strictEqual(config.DD_INSTRUMENTATION_INSTALL_TIME, '1703188212')
    assert.deepStrictEqual(config.tracing.DD_TRACE_PEER_SERVICE_MAPPING, { c: 'cc', d: 'dd' })
    assert.strictEqual(Object.hasOwn(config, 'sampler'), false)
    assert.deepStrictEqual(config.sampling, {
      DD_TRACE_SAMPLE_RATE: 0.5,
      DD_TRACE_RATE_LIMIT: -1,
      DD_TRACE_SAMPLING_RULES: [
        { service: 'usersvc', name: 'healthcheck', sampleRate: 0.0, discard: true },
        { service: 'usersvc', sampleRate: 0.5 },
        { service: 'authsvc', sampleRate: 1.0 },
        { sampleRate: 0.1 },
      ],
      DD_SPAN_SAMPLING_RULES: [
        { service: 'mysql', name: 'mysql.query', sampleRate: 0.0, maxPerSecond: 1 },
        { service: 'mysql', sampleRate: 0.5 },
        { service: 'mysql', sampleRate: 1.0 },
        { sampleRate: 0.1 },
      ],
    })
    assert.deepStrictEqual(config.tracing.DD_SERVICE_MAPPING, { a: 'aa', b: 'bb' })
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['b3', 'tracecontext'])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['b3', 'tracecontext'])

    sinon.assert.calledOnce(updateConfig)

    assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
      { name: 'DD_APM_TRACING_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_API_SECURITY_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_API_SECURITY_SAMPLE_DELAY', value: 25, origin: 'env_var' },
      { name: 'DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT', value: 500, origin: 'env_var' },
      { name: 'DD_API_SECURITY_DOWNSTREAM_BODY_ANALYSIS_SAMPLE_RATE', value: 0.75, origin: 'env_var' },
      { name: 'DD_API_SECURITY_MAX_DOWNSTREAM_REQUEST_BODY_ANALYSIS', value: 2, origin: 'env_var' },
      { name: 'DD_API_SECURITY_MAX_DOWNSTREAM_BODY_BYTES', value: 2048, origin: 'env_var' },
      { name: 'DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML', value: BLOCKED_TEMPLATE_HTML_PATH, origin: 'env_var' },
      { name: 'DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON', value: BLOCKED_TEMPLATE_JSON_PATH, origin: 'env_var' },
      { name: 'DD_APPSEC_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE', value: 'extended', origin: 'env_var' },
      { name: 'DD_APPSEC_COLLECT_ALL_HEADERS', value: true, origin: 'env_var' },
      { name: 'DD_APPSEC_MAX_COLLECTED_HEADERS', value: 42, origin: 'env_var' },
      { name: 'DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP', value: '.*', origin: 'env_var' },
      { name: 'DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP', value: '.*', origin: 'env_var' },
      { name: 'DD_APPSEC_RASP_COLLECT_REQUEST_BODY', value: true, origin: 'env_var' },
      { name: 'DD_APPSEC_RASP_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_APPSEC_TRACE_RATE_LIMIT', value: 42, origin: 'env_var' },
      { name: 'DD_APPSEC_RULES', value: RULES_JSON_PATH, origin: 'env_var' },
      { name: 'DD_APPSEC_SCA_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_APPSEC_STACK_TRACE_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_APPSEC_MAX_STACK_TRACE_DEPTH', value: 42, origin: 'env_var' },
      { name: 'DD_APPSEC_MAX_STACK_TRACES', value: 5, origin: 'env_var' },
      { name: 'DD_APPSEC_WAF_TIMEOUT', value: 42, origin: 'env_var' },
      { name: 'DD_TRACE_CLIENT_IP_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_TRACE_CLIENT_IP_HEADER', value: 'x-true-client-ip', origin: 'env_var' },
      { name: 'DD_CODE_ORIGIN_FOR_SPANS_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_CRASHTRACKING_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_DOGSTATSD_HOST', value: 'dsd-agent', origin: 'env_var' },
      { name: 'DD_DOGSTATSD_PORT', value: 5218, origin: 'env_var' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS', value: 20, origin: 'env_var' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE', value: 'probes.json', origin: 'env_var' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS', value: 'foo,bar', origin: 'env_var' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS', value: 'a,b,c', origin: 'env_var' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS', value: 0.1, origin: 'env_var' },
      { name: 'DD_ENV', value: 'test', origin: 'env_var' },
      { name: 'DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED', value: false, origin: 'default' },
      { name: 'DD_AI_GUARD_ENABLED', value: false, origin: 'default' },
      { name: 'DD_AI_GUARD_BLOCK', value: true, origin: 'default' },
      { name: 'DD_AI_GUARD_ENDPOINT', value: null, origin: 'default' },
      { name: 'DD_AI_GUARD_MAX_CONTENT_SIZE', value: 512 * 1024, origin: 'default' },
      { name: 'DD_AI_GUARD_MAX_MESSAGES_LENGTH', value: 16, origin: 'default' },
      { name: 'DD_AI_GUARD_MCP_ENABLED', value: true, origin: 'default' },
      { name: 'DD_AI_GUARD_REDACTION_ENABLED', value: true, origin: 'default' },
      { name: 'DD_AI_GUARD_TIMEOUT', value: 10_000, origin: 'default' },
      { name: 'DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_AI_GUARD_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_AI_GUARD_BLOCK', value: true, origin: 'env_var' },
      { name: 'DD_AI_GUARD_ENDPOINT', value: 'https://dd.datad0g.com/api/unstable/ai-guard', origin: 'env_var' },
      { name: 'DD_AI_GUARD_TIMEOUT', value: 2000, origin: 'env_var' },
      { name: 'DD_AI_GUARD_MAX_CONTENT_SIZE', value: 1024 * 1024, origin: 'env_var' },
      { name: 'DD_AI_GUARD_MAX_MESSAGES_LENGTH', value: 32, origin: 'env_var' },
      { name: 'DD_AI_GUARD_MCP_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_AI_GUARD_REDACTION_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_TRACE_EXPERIMENTAL_EXPORTER', value: 'log', origin: 'env_var' },
      { name: 'DD_AGENT_HOST', value: 'agent', origin: 'env_var' },
      { name: 'DD_IAST_DB_ROWS_TO_TAINT', value: 2, origin: 'env_var' },
      { name: 'DD_IAST_DEDUPLICATION_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_IAST_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_IAST_MAX_CONCURRENT_REQUESTS', value: 3, origin: 'env_var' },
      { name: 'DD_IAST_MAX_CONTEXT_OPERATIONS', value: 4, origin: 'env_var' },
      { name: 'DD_IAST_REDACTION_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_IAST_REDACTION_NAME_PATTERN', value: 'REDACTION_NAME_PATTERN', origin: 'env_var' },
      { name: 'DD_IAST_REDACTION_VALUE_PATTERN', value: 'REDACTION_VALUE_PATTERN', origin: 'env_var' },
      { name: 'DD_IAST_REQUEST_SAMPLING', value: 40, origin: 'env_var' },
      {
        name: 'DD_IAST_SECURITY_CONTROLS_CONFIGURATION',
        value: 'SANITIZER:CODE_INJECTION:sanitizer.js:method',
        origin: 'env_var',
      },
      { name: 'DD_IAST_STACK_TRACE_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_IAST_TELEMETRY_VERBOSITY', value: 'DEBUG', origin: 'env_var' },
      { name: 'DD_INJECT_FORCE', value: false, origin: 'env_var' },
      { name: 'DD_INJECTION_ENABLED', value: 'tracer', origin: 'env_var' },
      { name: 'DD_INSTRUMENTATION_CONFIG_ID', value: 'abcdef123', origin: 'env_var' },
      { name: 'DD_LANGCHAIN_SPAN_CHAR_LIMIT', value: 50, origin: 'env_var' },
      { name: 'DD_LANGCHAIN_SPAN_PROMPT_COMPLETION_SAMPLE_RATE', value: 0.5, origin: 'env_var' },
      { name: 'DD_LLMOBS_AGENTLESS_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_LLMOBS_ML_APP', value: 'myMlApp', origin: 'env_var' },
      { name: 'DD_TRACE_MIDDLEWARE_TRACING_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_TRACE_PEER_SERVICE_MAPPING', value: 'c:cc, d:dd', origin: 'env_var' },
      { name: 'DD_TRACE_AGENT_PORT', value: 6218, origin: 'env_var' },
      { name: 'DD_PROFILING_ENABLED', value: 'true', origin: 'env_var' },
      { name: 'DD_TRACE_AGENT_PROTOCOL_VERSION', value: '0.5', origin: 'env_var' },
      { name: 'DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP', value: '.*', origin: 'env_var' },
      { name: 'DD_REMOTE_CONFIGURATION_ENABLED', value: false, origin: 'env_var' },
      { name: 'DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS', value: 42, origin: 'env_var' },
      { name: 'DD_TRACE_REPORT_HOSTNAME', value: true, origin: 'env_var' },
      { name: 'DD_RUNTIME_METRICS_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_TRACE_RATE_LIMIT', value: -1, origin: 'env_var' },
      { name: 'DD_TRACE_SAMPLING_RULES', value: process.env.DD_TRACE_SAMPLING_RULES, origin: 'env_var' },
      { name: 'DD_TRACE_SAMPLE_RATE', value: 0.5, origin: 'env_var' },
      { name: 'DD_SERVICE', value: 'service', origin: 'env_var' },
      { name: 'DD_TRACE_SPAN_ATTRIBUTE_SCHEMA', value: 'v1', origin: 'env_var' },
      { name: 'DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_TRACE_ENABLED', value: true, origin: 'env_var' },
      { name: 'DD_VERSION', value: '1.0.0', origin: 'env_var' },
      { name: 'DD_VERTEXAI_SPAN_CHAR_LIMIT', value: 50, origin: 'env_var' },
      { name: 'DD_VERTEXAI_SPAN_PROMPT_COMPLETION_SAMPLE_RATE', value: 0.5, origin: 'env_var' },
      { name: 'instrumentationSource', value: 'ssi', origin: 'calculated' },
    ].sort(comparator))
  })

  it('should ignore empty strings', () => {
    process.env.DD_TAGS = 'service:,env:,version:'

    let config = getConfig()

    assertObjectContains(config, {
      resource: {
        DD_SERVICE: 'node',
        DD_ENV: '',
        DD_VERSION: '',
      },
    })

    process.env.DD_TAGS = 'service: env: version:'

    config = getConfig()

    assertObjectContains(config, {
      resource: {
        DD_SERVICE: 'node',
        DD_ENV: '',
        DD_VERSION: '',
      },
    })
  })

  it('should support space separated tags when experimental mode enabled', () => {
    process.env.DD_TAGS = 'key1:value1 key2:value2'

    let config = getConfig()

    assertObjectContains(config.resource.DD_TAGS, { key1: 'value1', key2: 'value2' })

    process.env.DD_TAGS = 'env:test aKey:aVal bKey:bVal cKey:'

    config = getConfig()

    assertObjectContains(config.resource.DD_TAGS, {
      env: 'test',
      aKey: 'aVal',
      bKey: 'bVal',
      cKey: '',
    })

    process.env.DD_TAGS = 'env:test,aKey:aVal bKey:bVal cKey:'

    config = getConfig()

    assertObjectContains(config.resource.DD_TAGS, {
      env: 'test',
      aKey: 'aVal bKey:bVal cKey:',
    })

    process.env.DD_TAGS = 'a:b:c:d'

    config = getConfig()

    assert.strictEqual(config.resource.DD_TAGS.a, 'b:c:d')

    process.env.DD_TAGS = 'a,1'

    config = getConfig()

    assertObjectContains(config.resource.DD_TAGS, {
      a: '',
      1: '',
    })
  })

  it('should read case-insensitive booleans from environment variables', () => {
    process.env.DD_TRACING_ENABLED = 'False'
    process.env.DD_TRACE_PROPAGATION_EXTRACT_FIRST = 'TRUE'
    process.env.DD_RUNTIME_METRICS_ENABLED = '0'

    const config = getConfig()

    assertObjectContains(config, {
      DD_TRACE_PROPAGATION_EXTRACT_FIRST: true,
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: false,
      },
      tracing: {
        DD_APM_TRACING_ENABLED: false,
      },
    })
  })

  it('should use canonical Runtime Metrics names internally', () => {
    const config = getConfig({
      runtimeMetrics: {
        enabled: true,
        eventLoop: false,
        gc: false,
        native: false,
      },
      runtimeMetricsRuntimeId: true,
    })

    assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED, true)
    assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_EVENT_LOOP_ENABLED, false)
    assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_GC_ENABLED, false)
    assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_NATIVE, false)
    assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED, true)
    assert.strictEqual(Object.hasOwn(config.runtimeMetrics, 'enabled'), false)
    assert.strictEqual(Object.hasOwn(config.runtimeMetrics, 'eventLoop'), false)
    assert.strictEqual(Object.hasOwn(config.runtimeMetrics, 'gc'), false)
    assert.strictEqual(Object.hasOwn(config.runtimeMetrics, 'native'), false)
    assert.strictEqual(Object.hasOwn(config, 'runtimeMetricsRuntimeId'), false)
  })

  it('should accept numeric and automatic OOM heap limit extension sizes', () => {
    process.env.DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE = '1000000'

    let config = getConfig()

    assert.strictEqual(config.DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE, 1000000)

    process.env.DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE = 'auto'
    config = getConfig()

    assert.strictEqual(config.DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE, 'auto')
  })

  it('should reject invalid OOM heap limit extension sizes', () => {
    process.env.DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE = 'automatic'

    const config = getConfig()

    sinon.assert.calledWithExactly(
      log.warn,
      'Heap limit extension size must be an integer or "auto": \'automatic\' for ' +
        'DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE (source: env_var), picked default'
    )
    assert.strictEqual(config.DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE, 'auto')
    assert.strictEqual(config.getOrigin('DD_PROFILING_EXPERIMENTAL_OOM_HEAP_LIMIT_EXTENSION_SIZE'), 'default')
  })

  context('exporter connection settings', () => {
    it('should default to the built-in exporter behavior', () => {
      const config = getConfig()

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 0)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 2000)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES, 64 * 1024 * 1024)
    })

    it('should read the settings from the environment', () => {
      process.env.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = '250'
      process.env.DD_TRACE_AGENT_TIMEOUT_MS = '5000'
      process.env.DD_TRACE_AGENT_MAX_BUFFER_BYTES = '33554432'

      const config = getConfig()

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 250)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 5000)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES, 33554432)
      assert.strictEqual(config.getOrigin('exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS'), 'env_var')
    })

    it('should read the settings from programmatic options over the environment', () => {
      process.env.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = '250'

      const config = getConfig({
        exporter: {
          connectTimeoutMs: 500,
          timeoutMs: 3000,
          maxBufferBytes: 1048576,
        },
      })

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 500)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 3000)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES, 1048576)
      assert.strictEqual(config.getOrigin('exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS'), 'code')
    })

    it('should accept 0 to disable the connect timeout', () => {
      process.env.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = '0'

      const config = getConfig()

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 0)
      assert.strictEqual(config.getOrigin('exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS'), 'env_var')
      sinon.assert.notCalled(log.warn)
    })

    it('should fall back to the default for a negative connect timeout', () => {
      process.env.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = '-1'

      const config = getConfig()

      sinon.assert.calledWithExactly(
        log.warn,
        'Value must be an integer from 0 to 2147483647: -1 for DD_TRACE_AGENT_CONNECT_TIMEOUT_MS (source: env_var), ' +
          'picked default'
      )
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 0)
      assert.strictEqual(config.getOrigin('exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS'), 'default')
    })

    // A zero request timeout or buffer cap would silently stop every payload, so it is rejected too.
    for (const value of ['0', '-1']) {
      it(`should fall back to the defaults for a request timeout and buffer cap of ${value}`, () => {
        process.env.DD_TRACE_AGENT_TIMEOUT_MS = value
        process.env.DD_TRACE_AGENT_MAX_BUFFER_BYTES = value

        const config = getConfig()

        sinon.assert.calledWithExactly(
          log.warn,
          `Value must be an integer from 1 to 2147483647: ${value} for DD_TRACE_AGENT_TIMEOUT_MS (source: env_var), ` +
            'picked default'
        )
        sinon.assert.calledWithExactly(
          log.warn,
          `Value must be an integer from 1 to 9007199254740991: ${value} for DD_TRACE_AGENT_MAX_BUFFER_BYTES ` +
            '(source: env_var), picked default'
        )
        assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 2000)
        assert.strictEqual(config.exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES, 64 * 1024 * 1024)
      })
    }

    it('should accept the boundary values', () => {
      process.env.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = '2147483647'
      process.env.DD_TRACE_AGENT_TIMEOUT_MS = '1'
      process.env.DD_TRACE_AGENT_MAX_BUFFER_BYTES = '1'

      let config = getConfig()

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 2147483647)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 1)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES, 1)

      process.env.DD_TRACE_AGENT_TIMEOUT_MS = '2147483647'
      config = getConfig()

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 2147483647)
      sinon.assert.notCalled(log.warn)
    })

    // Like every int setting, a decimal is truncated rather than rejected.
    it('should truncate decimal values', () => {
      process.env.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = '250.9'

      const config = getConfig()

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 250)
    })

    it('should keep the defaults for values that are not numbers', () => {
      process.env.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS = 'abc'
      process.env.DD_TRACE_AGENT_TIMEOUT_MS = 'abc'
      process.env.DD_TRACE_AGENT_MAX_BUFFER_BYTES = 'abc'

      const config = getConfig()

      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 0)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 2000)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES, 64 * 1024 * 1024)
    })

    it('should fall back to the defaults for invalid programmatic options', () => {
      const config = getConfig({
        exporter: {
          // Node.js fires a timer longer than 2^31 - 1 ms after 1 ms, which would destroy every socket.
          connectTimeoutMs: 2 ** 31,
          timeoutMs: Infinity,
          maxBufferBytes: -1,
        },
      })

      sinon.assert.calledWithExactly(
        log.warn,
        'Value must be an integer from 0 to 2147483647: 2147483648 for exporter.connectTimeoutMs (source: code), ' +
          'picked default'
      )
      sinon.assert.calledWithExactly(
        log.warn,
        'Value must be an integer from 1 to 2147483647: Infinity for exporter.timeoutMs (source: code), picked default'
      )
      sinon.assert.calledWithExactly(
        log.warn,
        'Value must be an integer from 1 to 9007199254740991: -1 for exporter.maxBufferBytes (source: code), ' +
          'picked default'
      )
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS, 0)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_TIMEOUT_MS, 2000)
      assert.strictEqual(config.exporter.DD_TRACE_AGENT_MAX_BUFFER_BYTES, 64 * 1024 * 1024)
    })
  })

  it('should use the canonical OpenAI logs name internally', () => {
    const config = getConfig({ openAiLogsEnabled: true })

    assert.strictEqual(config.openai.DD_OPENAI_LOGS_ENABLED, true)
    assert.strictEqual(Object.hasOwn(config, 'openAiLogsEnabled'), false)
    assert.strictEqual(config.getOrigin('openai.DD_OPENAI_LOGS_ENABLED'), 'code')
    assertConfigUpdateContains(updateConfig.firstCall.args[0], [
      { name: 'DD_OPENAI_LOGS_ENABLED', value: true, origin: 'code' },
    ])
  })

  it('should use the canonical Data Streams name internally', () => {
    const config = getConfig({ dsmEnabled: true })

    assert.strictEqual(config.dataStreams.DD_DATA_STREAMS_ENABLED, true)
    assert.strictEqual(Object.hasOwn(config, 'dsmEnabled'), false)
    assert.strictEqual(config.getOrigin('dataStreams.DD_DATA_STREAMS_ENABLED'), 'code')
    assertConfigUpdateContains(updateConfig.firstCall.args[0], [
      { name: 'DD_DATA_STREAMS_ENABLED', value: true, origin: 'code' },
    ])
  })

  it('should use canonical baggage names internally', () => {
    const config = getConfig({
      baggageMaxBytes: 1024,
      baggageMaxItems: 8,
      baggageTagKeys: ['user.id'],
      legacyBaggageEnabled: false,
    })

    assertObjectContains(config.baggage, {
      DD_TRACE_BAGGAGE_MAX_BYTES: 1024,
      DD_TRACE_BAGGAGE_MAX_ITEMS: 8,
      DD_TRACE_BAGGAGE_TAG_KEYS: ['user.id'],
      DD_TRACE_LEGACY_BAGGAGE_ENABLED: false,
    })
    assertConfigUpdateContains(updateConfig.firstCall.args[0], [
      { name: 'DD_TRACE_BAGGAGE_MAX_BYTES', value: 1024, origin: 'code' },
      { name: 'DD_TRACE_BAGGAGE_MAX_ITEMS', value: 8, origin: 'code' },
      { name: 'DD_TRACE_BAGGAGE_TAG_KEYS', value: 'user.id', origin: 'code' },
      { name: 'DD_TRACE_LEGACY_BAGGAGE_ENABLED', value: false, origin: 'code' },
    ])
  })

  it('should use canonical propagation names internally', () => {
    process.env.DD_TRACE_EXPERIMENTAL_B3_ENABLED = 'true'
    const config = getConfig({ tracePropagationStyle: ['datadog'] }, { ddMajor: 5 })

    const styles = ['datadog', 'b3', 'b3 single header']
    assert.strictEqual(config.propagation.DD_TRACE_EXPERIMENTAL_B3_ENABLED, true)
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, styles)
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, styles)
  })

  it('should use canonical startup logging with the v5 schema', () => {
    const config = getConfig({ startupLogs: true }, { ddMajor: 5 })
    assert.strictEqual(config.logging.DD_TRACE_STARTUP_LOGS, true)
    assert.strictEqual(config.getOrigin('logging.DD_TRACE_STARTUP_LOGS'), 'code')
  })

  it('should transform safe programmatic option types', () => {
    const config = getConfig({
      startupLogs: 'False',
      flushInterval: '1234.9',
      remoteConfig: {
        pollInterval: '2.5',
      },
      profiling: true,
      service: 1234,
      baggageTagKeys: ['valid', 1, true],
    })

    assert.strictEqual(config.logging.DD_TRACE_STARTUP_LOGS, false)
    assert.strictEqual(config.flush.DD_TRACE_FLUSH_INTERVAL, 1234)
    assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS, 2.5)
    assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'true')
    assert.strictEqual(config.resource.DD_SERVICE, '1234')
    assert.deepStrictEqual(config.baggage.DD_TRACE_BAGGAGE_TAG_KEYS, ['valid', 1, true])
  })

  it('should accept infinite numeric programmatic option values', () => {
    const config = getConfig({
      flushInterval: Infinity,
      remoteConfig: {
        pollInterval: '-Infinity',
      },
    })

    assert.strictEqual(config.flush.DD_TRACE_FLUSH_INTERVAL, Infinity)
    assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS, -Infinity)
  })

  it('should reject non-finite dynamic instrumentation evaluation timeouts', () => {
    process.env.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS = 'Infinity'

    const config = getConfig({
      dynamicInstrumentation: {
        evaluationTimeoutMs: -Infinity,
      },
    })

    assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS, 50)
    sinon.assert.calledWithExactly(
      log.warn,
      'Invalid value: Infinity for DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS (source: env_var), picked default'
    )
    sinon.assert.calledWithExactly(
      log.warn,
      'Invalid value: -Infinity for dynamicInstrumentation.evaluationTimeoutMs (source: code), picked default'
    )
  })

  it('should accept a zero dynamic instrumentation evaluation timeout and reject a negative one', () => {
    process.env.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS = '0'

    assert.strictEqual(getConfig().dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS, 0)
    sinon.assert.notCalled(log.warn)

    process.env.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS = '-1'

    assert.strictEqual(getConfig().dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS, 50)
    sinon.assert.calledOnceWithExactly(
      log.warn,
      'Invalid value: -1 for DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS (source: env_var), picked default'
    )
  })

  it('should ignore undefined programmatic option values', () => {
    const config = getConfig({ startupLogs: undefined })

    assert.strictEqual(config.logging.DD_TRACE_STARTUP_LOGS, defaults['logging.DD_TRACE_STARTUP_LOGS'])
    sinon.assert.notCalled(log.warn)
  })

  it('should preserve environment tags when the programmatic tags type is invalid', () => {
    process.env.DD_TRACE_GLOBAL_TAGS = 'team:checkout,tier:backend'

    const config = getConfig({ tags: process.env.DD_TRACE_GLOBAL_TAGS })

    assertObjectContains(config.resource.DD_TAGS, { team: 'checkout', tier: 'backend' })
    sinon.assert.calledWithExactly(
      log.warn,
      "Invalid MAP input: 'team:checkout,tier:backend' for tags (source: code), picked default",
    )
  })

  it('should ignore invalid programmatic option types and report them to telemetry', () => {
    const samplingRules = JSON.stringify([{ service: 'web', sample_rate: 1 }])
    const config = getConfig({
      startupLogs: 'yes',
      flushInterval: {},
      remoteConfig: {
        pollInterval: [],
      },
      service: {},
      baggageTagKeys: [null],
      headerTags: 'valid:value',
      serviceMapping: 'mysql:database',
      samplingRules,
    })

    assert.strictEqual(config.logging.DD_TRACE_STARTUP_LOGS, defaults['logging.DD_TRACE_STARTUP_LOGS'])
    assert.strictEqual(config.flush.DD_TRACE_FLUSH_INTERVAL, defaults['flush.DD_TRACE_FLUSH_INTERVAL'])
    assert.strictEqual(
      config.remoteConfig.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS,
      defaults['remoteConfig.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS']
    )
    assert.strictEqual(config.resource.DD_SERVICE, 'node')
    assert.deepStrictEqual(
      config.baggage.DD_TRACE_BAGGAGE_TAG_KEYS,
      defaults['baggage.DD_TRACE_BAGGAGE_TAG_KEYS']
    )
    assert.deepStrictEqual(config.tracing.DD_TRACE_HEADER_TAGS, defaults['tracing.DD_TRACE_HEADER_TAGS'])
    assert.deepStrictEqual(config.tracing.DD_SERVICE_MAPPING, defaults['tracing.DD_SERVICE_MAPPING'])
    assert.deepStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES, defaults['sampling.DD_TRACE_SAMPLING_RULES'])
    sinon.assert.calledWithExactly(
      log.warn,
      "Invalid BOOLEAN input: 'yes' for startupLogs (source: code), picked default",
    )
    assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
      name: 'DD_TRACE_STARTUP_LOGS',
      value: 'yes',
      origin: 'code',
      error: {
        code: null,
        message: "Invalid BOOLEAN input: 'yes' for startupLogs (source: code), picked default",
      },
    }])
  })

  it('should ignore invalid primitive programmatic option values', () => {
    const config = getConfig({
      startupLogs: 1,
      flushInterval: ' ',
      remoteConfig: {
        pollInterval: NaN,
      },
      service: null,
    })

    assert.strictEqual(config.logging.DD_TRACE_STARTUP_LOGS, defaults['logging.DD_TRACE_STARTUP_LOGS'])
    assert.strictEqual(config.flush.DD_TRACE_FLUSH_INTERVAL, defaults['flush.DD_TRACE_FLUSH_INTERVAL'])
    assert.strictEqual(
      config.remoteConfig.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS,
      defaults['remoteConfig.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS']
    )
    assert.strictEqual(config.resource.DD_SERVICE, 'node')
  })

  it('should initialize from environment variables with url taking precedence', () => {
    process.env.DD_TRACE_AGENT_URL = 'https://agent2:7777'
    process.env.DD_SITE = 'datadoghq.eu'
    process.env.DD_TRACE_AGENT_HOSTNAME = 'agent'
    process.env.DD_TRACE_AGENT_PORT = '6218'
    process.env.DD_TRACE_ENABLED = 'false'
    process.env.DD_SERVICE = 'service'
    process.env.DD_ENV = 'test'

    const config = getConfig()

    assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'https://agent2:7777/')

    assertObjectContains(config, {
      DD_TRACE_ENABLED: false,
      dogstatsd: {
        DD_DOGSTATSD_HOST: 'agent',
      },
      agent: {
        DD_SITE: 'datadoghq.eu',
      },
      resource: {
        DD_SERVICE: 'service',
        DD_ENV: 'test',
      },
    })
  })

  it('uses the configured Agent URL host for DogStatsD when no hostname is set', () => {
    const config = getConfig({ hostname: '', url: 'http://custom-agent.example:8126' })

    assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.hostname, 'custom-agent.example')
    assert.strictEqual(config.dogstatsd.DD_DOGSTATSD_HOST, 'custom-agent.example')
  })

  it('should initialize from environment variables with inject/extract taking precedence', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE = 'datadog'
    process.env.DD_TRACE_PROPAGATION_STYLE_INJECT = 'tracecontext'
    process.env.DD_TRACE_PROPAGATION_STYLE_EXTRACT = 'tracecontext'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['tracecontext'])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['tracecontext'])

    sinon.assert.calledOnce(updateConfig)

    assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
      { name: 'DD_TRACE_PROPAGATION_STYLE', value: 'datadog', origin: 'env_var' },
      { name: 'DD_TRACE_PROPAGATION_STYLE_INJECT', value: 'tracecontext', origin: 'env_var' },
      { name: 'DD_TRACE_PROPAGATION_STYLE_EXTRACT', value: 'tracecontext', origin: 'env_var' },
    ].sort(comparator))
  })

  it('should enable crash tracking for SSI by default', () => {
    process.env.DD_INJECTION_ENABLED = 'tracer'

    const config = getConfig()

    assert.strictEqual(config.DD_CRASHTRACKING_ENABLED, true)
  })

  it('should disable crash tracking for SSI when configured', () => {
    process.env.DD_CRASHTRACKING_ENABLED = 'false'
    process.env.DD_INJECTION_ENABLED = 'tracer'

    const config = getConfig()

    assert.strictEqual(config.DD_CRASHTRACKING_ENABLED, false)
  })

  it('should prioritize DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE over DD_APPSEC_AUTOMATED_USER_EVENTS_TRACKING', () => {
    process.env.DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE = 'anonymous'
    process.env.DD_APPSEC_AUTOMATED_USER_EVENTS_TRACKING = 'extended'

    const config = getConfig()

    assert.strictEqual(config.appsec.DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE, 'anonymous')
  })

  it('should initialize from the options', () => {
    const logger = {
      warn: sinon.spy(),
    }
    const tags = {
      foo: 'bar',
    }
    const logLevel = 'error'
    const samplingRules = [
      { service: 'usersvc', name: 'healthcheck', sampleRate: 0.0 },
      { service: 'usersvc', sampleRate: 0.5 },
      { service: 'authsvc', sampleRate: 1.0 },
      { sampleRate: 0.1 },
    ]
    const samplingRulesString = '[{"service":"usersvc","name":"healthcheck","sampleRate":0},' +
      '{"service":"usersvc","sampleRate":0.5},' +
      '{"service":"authsvc","sampleRate":1},' +
      '{"sampleRate":0.1}]'

    const config = getConfig({
      appsec: false,
      clientIpEnabled: true,
      clientIpHeader: 'x-true-client-ip',
      codeOriginForSpans: {
        enabled: false,
        experimental: {
          exit_spans: {
            enabled: true,
          },
        },
      },
      dogstatsd: {
        hostname: 'agent-dsd',
        port: '5218',
      },
      dynamicInstrumentation: {
        enabled: true,
        evaluationTimeoutMs: 30,
        probeFile: 'probes.json',
        redactedIdentifiers: ['foo', 'bar'],
        redactionExcludedIdentifiers: ['a', 'b', 'c'],
        uploadIntervalSeconds: 0.1,
      },
      // 'enabled' does not exist as property. This is added to test for the
      // warning that is logged when a non-existent property is set.
      enabled: false,
      env: 'test',
      experimental: {
        b3: true,
        aiguard: {
          block: true,
          enabled: true,
          endpoint: 'https://dd.datad0g.com/api/unstable/ai-guard',
          maxContentSize: 1024 * 1024,
          maxMessagesLength: 32,
          mcpEnabled: false,
          redactionEnabled: true,
          timeout: 2000,
        },
        exporter: 'log',
        enableGetRumData: true,
      },
      iast: {
        dbRowsToTaint: 2,
        deduplicationEnabled: false,
        enabled: true,
        maxConcurrentRequests: 4,
        maxContextOperations: 5,
        redactionEnabled: false,
        redactionNamePattern: 'REDACTION_NAME_PATTERN',
        redactionValuePattern: 'REDACTION_VALUE_PATTERN',
        requestSampling: 50,
        securityControlsConfiguration: 'SANITIZER:CODE_INJECTION:sanitizer.js:method',
        stackTrace: {
          enabled: false,
        },
        telemetryVerbosity: 'DEBUG',
      },
      flushInterval: 5000,
      flushMinSpans: 500,
      hostname: 'agent',
      llmobs: {
        mlApp: 'myMlApp',
        agentlessEnabled: true,
      },
      logger,
      logLevel,
      middlewareTracingEnabled: false,
      peerServiceMapping: {
        d: 'dd',
      },
      plugins: false,
      port: 6218,
      protocolVersion: '0.4',
      rateLimit: 1000,
      remoteConfig: {
        pollInterval: 42,
      },
      reportHostname: true,
      runtimeMetrics: {
        enabled: true,
        eventLoop: false,
        gc: false,
      },
      runtimeMetricsRuntimeId: true,
      sampleRate: 0.5,
      samplingRules,
      service: 'service',
      serviceMapping: {
        a: 'aa',
        b: 'bb',
      },
      site: 'datadoghq.eu',
      spanAttributeSchema: 'v1',
      spanComputePeerService: true,
      spanRemoveIntegrationFromService: true,
      spanSamplingRules: [
        { service: 'mysql', name: 'mysql.query', sampleRate: 0.0, maxPerSecond: 1 },
        { service: 'mysql', sampleRate: 0.5 },
        { service: 'mysql', sampleRate: 1.0 },
        { sampleRate: 0.1 },
      ],
      tags,
      traceId128BitGenerationEnabled: true,
      traceId128BitLoggingEnabled: true,
      tracePropagationStyle: {
        inject: ['datadog'],
        extract: ['datadog'],
      },
      version: '0.1.0',
    })

    assertObjectContains(config, {
      appsec: {
        DD_APPSEC_ENABLED: false,
      },
      dogstatsd: {
        DD_DOGSTATSD_HOST: 'agent-dsd',
        DD_DOGSTATSD_PORT: 5218,
      },
      dynamicInstrumentation: {
        DD_DYNAMIC_INSTRUMENTATION_ENABLED: true,
        DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: 30,
        DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE: 'probes.json',
        DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS: 0.1,
      },
      resource: {
        DD_ENV: 'test',
        DD_SERVICE: 'service',
        DD_TAGS: {
          env: 'test',
          foo: 'bar',
          service: 'service',
          version: '0.1.0',
        },
        DD_VERSION: '0.1.0',
      },
      aiguard: {
        DD_AI_GUARD_BLOCK: true,
        DD_AI_GUARD_ENABLED: true,
        DD_AI_GUARD_ENDPOINT: 'https://dd.datad0g.com/api/unstable/ai-guard',
        DD_AI_GUARD_MAX_CONTENT_SIZE: 1024 * 1024,
        DD_AI_GUARD_MAX_MESSAGES_LENGTH: 32,
        DD_AI_GUARD_MCP_ENABLED: false,
        DD_AI_GUARD_REDACTION_ENABLED: true,
        DD_AI_GUARD_TIMEOUT: 2000,
      },
      rum: { DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED: true },
      tracing: {
        DD_CODE_ORIGIN_FOR_SPANS_ENABLED: false,
        DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED: true,
        DD_TRACE_CLIENT_IP_ENABLED: true,
        DD_TRACE_CLIENT_IP_HEADER: 'x-true-client-ip',
        DD_TRACE_REPORT_HOSTNAME: true,
        DD_TRACE_EXPERIMENTAL_EXPORTER: 'log',
        DD_TRACE_MIDDLEWARE_TRACING_ENABLED: false,
        DD_TRACE_PEER_SERVICE_MAPPING: { d: 'dd' },
        DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED: true,
        DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED: true,
      },
      flush: {
        DD_TRACE_FLUSH_INTERVAL: 5000,
        DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 500,
      },
      agent: {
        DD_AGENT_HOST: 'agent',
        DD_TRACE_AGENT_PORT: 6218,
        DD_TRACE_AGENT_PROTOCOL_VERSION: '0.4',
        DD_SITE: 'datadoghq.eu',
      },
      iast: {
        DD_IAST_DB_ROWS_TO_TAINT: 2,
        DD_IAST_DEDUPLICATION_ENABLED: false,
        DD_IAST_ENABLED: true,
        DD_IAST_MAX_CONCURRENT_REQUESTS: 4,
        DD_IAST_MAX_CONTEXT_OPERATIONS: 5,
        DD_IAST_REDACTION_ENABLED: false,
        DD_IAST_REDACTION_NAME_PATTERN: 'REDACTION_NAME_PATTERN',
        DD_IAST_REDACTION_VALUE_PATTERN: 'REDACTION_VALUE_PATTERN',
        DD_IAST_REQUEST_SAMPLING: 50,
        DD_IAST_STACK_TRACE_ENABLED: false,
        DD_IAST_TELEMETRY_VERBOSITY: 'DEBUG',
      },
      llmobs: {
        DD_LLMOBS_AGENTLESS_ENABLED: true,
        DD_LLMOBS_ML_APP: 'myMlApp',
      },
      logging: {
        DD_TRACE_LOG_LEVEL: logLevel,
      },
      logger,
      plugins: false,
      remoteConfig: {
        DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS: 42,
      },
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: true,
        DD_RUNTIME_METRICS_EVENT_LOOP_ENABLED: false,
        DD_RUNTIME_METRICS_GC_ENABLED: false,
        DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED: true,
      },
      sampling: { DD_TRACE_SAMPLE_RATE: 0.5 },
      traceId: {
        DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED: true,
        DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED: true,
      },
    })
    assert.deepStrictEqual(
      config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS,
      ['foo', 'bar']
    )
    assert.deepStrictEqual(
      config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS,
      ['a', 'b', 'c']
    )
    assert.strictEqual(config.appsec.enabled, undefined)
    assert.strictEqual(config.appsec.extendedHeadersCollection, undefined)
    assert.strictEqual(config.appsec.rasp, undefined)
    assert.strictEqual(config.appsec.stackTrace, undefined)
    assert.strictEqual(config.experimental?.aiguard, undefined)
    if (DD_MAJOR < 6) {
      assert.strictEqual(
        config.iast.DD_IAST_SECURITY_CONTROLS_CONFIGURATION,
        'SANITIZER:CODE_INJECTION:sanitizer.js:method'
      )
    } else {
      assert.ok(!('iast.securityControlsConfiguration' in config))
    }
    assert.deepStrictEqual(config.sampling, {
      DD_TRACE_RATE_LIMIT: 1000,
      DD_TRACE_SAMPLING_RULES: [
        { service: 'usersvc', name: 'healthcheck', sampleRate: 0.0 },
        { service: 'usersvc', sampleRate: 0.5 },
        { service: 'authsvc', sampleRate: 1.0 },
        { sampleRate: 0.1 },
      ],
      DD_TRACE_SAMPLE_RATE: 0.5,
      DD_SPAN_SAMPLING_RULES: [
        { service: 'mysql', name: 'mysql.query', sampleRate: 0.0, maxPerSecond: 1 },
        { service: 'mysql', sampleRate: 0.5 },
        { service: 'mysql', sampleRate: 1.0 },
        { sampleRate: 0.1 },
      ],
    })
    assert.deepStrictEqual(config.tracing.DD_SERVICE_MAPPING, { a: 'aa', b: 'bb' })
    assert.ok(
      Object.hasOwn(config.resource.DD_TAGS, 'runtime-id'),
      `Available keys: ${inspect(Object.keys(config.resource.DD_TAGS))}`
    )
    assert.match(config.resource.DD_TAGS['runtime-id'], /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    if (DD_MAJOR < 6) {
      assert.deepStrictEqual(
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT,
        ['datadog', 'b3', 'b3 single header']
      )
      assert.deepStrictEqual(
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT,
        ['datadog', 'b3', 'b3 single header']
      )
      sinon.assert.calledOnce(log.warn)
    } else {
      // In v6 `experimental.b3` is no longer parsed, so the calculated push doesn't fire and the
      // propagation styles stay at the explicit input (`tracePropagationStyle: { inject: ['datadog'], ... }`).
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['datadog'])
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['datadog'])
      sinon.assert.calledThrice(log.warn)
      sinon.assert.calledWithExactly(
        log.warn,
        'Unknown option %s with value %o',
        'iast.securityControlsConfiguration',
        'SANITIZER:CODE_INJECTION:sanitizer.js:method',
      )
      sinon.assert.calledWithExactly(log.warn, 'Unknown option %s with value %o', 'experimental.b3', true)
    }
    sinon.assert.calledWithExactly(log.warn, 'Unknown option %s with value %o', 'enabled', false)

    sinon.assert.calledOnce(updateConfig)

    const internalDetails = new Map([
      ['isServiceNameInferred', null],
      ['DD_TRACE_STATS_COMPUTATION_ENABLED', 'calculated'],
    ])

    for (const entry of updateConfig.getCall(0).args[0]) {
      const origin = internalDetails.get(entry.name)
      if (origin !== undefined) {
        if (origin === null) {
          assert.fail(`Expected ${entry.name} to have origin ${origin} but got ${entry.origin}`)
        } else {
          assert.notStrictEqual(origin, entry.origin)
        }
      }
    }

    assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
      { name: 'DD_APPSEC_ENABLED', value: false, origin: 'code' },
      { name: 'DD_TRACE_CLIENT_IP_ENABLED', value: true, origin: 'code' },
      { name: 'DD_TRACE_CLIENT_IP_HEADER', value: 'x-true-client-ip', origin: 'code' },
      { name: 'DD_CODE_ORIGIN_FOR_SPANS_ENABLED', value: false, origin: 'code' },
      { name: 'DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED', value: true, origin: 'code' },
      { name: 'DD_DOGSTATSD_HOST', value: 'agent-dsd', origin: 'code' },
      { name: 'DD_DOGSTATSD_PORT', value: '5218', origin: 'code' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_ENABLED', value: true, origin: 'code' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS', value: 30, origin: 'code' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE', value: 'probes.json', origin: 'code' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS', value: 'foo,bar', origin: 'code' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS', value: 'a,b,c', origin: 'code' },
      { name: 'DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS', value: 0.1, origin: 'code' },
      { name: 'DD_ENV', value: 'test', origin: 'code' },
      { name: 'DD_AI_GUARD_ENABLED', value: true, origin: 'code' },
      { name: 'DD_AI_GUARD_BLOCK', value: true, origin: 'code' },
      { name: 'DD_AI_GUARD_ENDPOINT', value: 'https://dd.datad0g.com/api/unstable/ai-guard', origin: 'code' },
      { name: 'DD_AI_GUARD_MAX_CONTENT_SIZE', value: 1024 * 1024, origin: 'code' },
      { name: 'DD_AI_GUARD_MAX_MESSAGES_LENGTH', value: 32, origin: 'code' },
      { name: 'DD_AI_GUARD_MCP_ENABLED', value: false, origin: 'code' },
      { name: 'DD_AI_GUARD_REDACTION_ENABLED', value: true, origin: 'code' },
      { name: 'DD_AI_GUARD_TIMEOUT', value: 2_000, origin: 'code' },
      { name: 'DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED', value: true, origin: 'code' },
      { name: 'DD_TRACE_EXPERIMENTAL_EXPORTER', value: 'log', origin: 'code' },
      { name: 'DD_TRACE_FLUSH_INTERVAL', value: 5000, origin: 'code' },
      { name: 'DD_TRACE_PARTIAL_FLUSH_MIN_SPANS', value: 500, origin: 'code' },
      { name: 'DD_AGENT_HOST', value: 'agent', origin: 'code' },
      { name: 'DD_IAST_DB_ROWS_TO_TAINT', value: 2, origin: 'code' },
      { name: 'DD_IAST_DEDUPLICATION_ENABLED', value: false, origin: 'code' },
      { name: 'DD_IAST_ENABLED', value: true, origin: 'code' },
      { name: 'DD_IAST_MAX_CONCURRENT_REQUESTS', value: 4, origin: 'code' },
      { name: 'DD_IAST_MAX_CONTEXT_OPERATIONS', value: 5, origin: 'code' },
      { name: 'DD_IAST_REDACTION_ENABLED', value: false, origin: 'code' },
      { name: 'DD_IAST_REDACTION_NAME_PATTERN', value: 'REDACTION_NAME_PATTERN', origin: 'code' },
      { name: 'DD_IAST_REDACTION_VALUE_PATTERN', value: 'REDACTION_VALUE_PATTERN', origin: 'code' },
      { name: 'DD_IAST_REQUEST_SAMPLING', value: 50, origin: 'code' },
      DD_MAJOR < 6 && {
        name: 'DD_IAST_SECURITY_CONTROLS_CONFIGURATION',
        value: 'SANITIZER:CODE_INJECTION:sanitizer.js:method',
        origin: 'code',
      },
      { name: 'DD_IAST_STACK_TRACE_ENABLED', value: false, origin: 'code' },
      { name: 'DD_IAST_TELEMETRY_VERBOSITY', value: 'DEBUG', origin: 'code' },
      { name: 'DD_LLMOBS_AGENTLESS_ENABLED', value: true, origin: 'code' },
      { name: 'DD_LLMOBS_ML_APP', value: 'myMlApp', origin: 'code' },
      { name: 'DD_TRACE_MIDDLEWARE_TRACING_ENABLED', value: false, origin: 'code' },
      { name: 'DD_TRACE_PEER_SERVICE_MAPPING', value: 'd:dd', origin: 'code' },
      { name: 'plugins', value: false, origin: 'code' },
      { name: 'DD_TRACE_AGENT_PORT', value: 6218, origin: 'code' },
      { name: 'DD_TRACE_AGENT_PROTOCOL_VERSION', value: '0.4', origin: 'code' },
      { name: 'DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS', value: 42, origin: 'code' },
      { name: 'DD_TRACE_REPORT_HOSTNAME', value: true, origin: 'code' },
      { name: 'DD_RUNTIME_METRICS_ENABLED', value: true, origin: 'code' },
      { name: 'DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED', value: true, origin: 'code' },
      { name: 'DD_TRACE_RATE_LIMIT', value: 1000, origin: 'code' },
      { name: 'DD_TRACE_SAMPLING_RULES', value: samplingRulesString, origin: 'code' },
      { name: 'DD_TRACE_SAMPLE_RATE', value: 0.5, origin: 'code' },
      { name: 'DD_SERVICE', value: 'service', origin: 'code' },
      { name: 'DD_SITE', value: 'datadoghq.eu', origin: 'code' },
      { name: 'DD_TRACE_SPAN_ATTRIBUTE_SCHEMA', value: 'v1', origin: 'code' },
      { name: 'DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED', value: true, origin: 'code' },
      { name: 'DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED', value: true, origin: 'code' },
      { name: 'DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED', value: true, origin: 'code' },
      { name: 'DD_VERSION', value: '0.1.0', origin: 'code' },
      { name: 'DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED', value: true, origin: 'code' },
    ].filter(v => v).sort(comparator))
  })

  it('should initialize from the options with url taking precedence', () => {
    const logger = {
      warn: sinon.spy(),
      error: sinon.spy(),
      info: sinon.spy(),
      debug: sinon.spy(),
    }
    const tags = { foo: 'bar' }
    const config = getConfig({
      hostname: 'agent',
      url: 'https://agent2:7777',
      site: 'datadoghq.eu',
      port: 6218,
      service: 'service',
      env: 'test',
      sampleRate: 0.5,
      logger,
      tags,
      flushInterval: 5000,
      flushMinSpans: 500,
      plugins: false,
    })

    assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'https://agent2:7777/')

    assertObjectContains(config, {
      agent: {
        DD_SITE: 'datadoghq.eu',
      },
      resource: {
        DD_SERVICE: 'service',
        DD_ENV: 'test',
      },
      sampling: { DD_TRACE_SAMPLE_RATE: 0.5 },
    })
    assert.strictEqual(config.logger, logger)
    assert.strictEqual(config.resource.DD_TAGS.foo, 'bar')
    assertObjectContains(config, {
      flush: {
        DD_TRACE_FLUSH_INTERVAL: 5000,
        DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 500,
      },
      plugins: false,
    })
  })

  it('should accept legacy "b3 single header" propagation style', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE = 'B3 single header'

    const config = getConfig()

    if (DD_MAJOR < 6) {
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['b3 single header'])
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['b3 single header'])
    } else {
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['b3'])
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['b3'])
    }
  })

  it('should prioritize specific propagation style over shared propagation style env vars', () => {
    process.env.DD_TRACE_PROPAGATION_STYLE_EXTRACT = 'datadog,tracecontext'
    process.env.DD_TRACE_PROPAGATION_STYLE = 'datadog'

    const config = getConfig()

    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['datadog', 'tracecontext'])
    assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['datadog'])

    sinon.assert.calledOnce(updateConfig)

    assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
      { name: 'DD_TRACE_PROPAGATION_STYLE', value: 'datadog', origin: 'env_var' },
      { name: 'DD_TRACE_PROPAGATION_STYLE_EXTRACT', value: 'datadog,tracecontext', origin: 'env_var' },
      { name: 'DD_TRACE_PROPAGATION_STYLE_INJECT', value: 'datadog', origin: 'calculated' },
    ].sort(comparator))

    const configEntries = updateConfig.getCall(0).args[0]
    assert.ok(
      !configEntries.some(entry => {
        return entry.name === 'DD_TRACE_PROPAGATION_STYLE_EXTRACT' && entry.origin === 'calculated'
      }),
      `Got: ${inspect(configEntries)}`
    )
  })

  it('should warn if defaulting to v0 span attribute schema', () => {
    process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'foo'

    const config = getConfig()

    sinon.assert.calledWithExactly(
      log.warn,
      "Invalid value: 'foo' for DD_TRACE_SPAN_ATTRIBUTE_SCHEMA (source: env_var), picked default",
    )
    assert.strictEqual(config.tracing.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA, 'v0')
  })

  it('should reject an empty API key', () => {
    process.env.DD_API_KEY = ''

    const config = getConfig()

    assert.strictEqual(config.DD_API_KEY, undefined)
    sinon.assert.calledWithExactly(
      log.warn,
      "Invalid value: '<redacted>' for DD_API_KEY (source: env_var), picked default",
    )
  })

  it('should reject an empty app key', () => {
    process.env.DD_APP_KEY = ''

    const config = getConfig()

    assert.strictEqual(config.DD_APP_KEY, undefined)
    sinon.assert.calledWithExactly(
      log.warn,
      "Invalid value: '<redacted>' for DD_APP_KEY (source: env_var), picked default",
    )
  })

  it('should redact an invalid API key', () => {
    process.env.DD_API_KEY = 'api-key\n'

    const config = getConfig()
    const message = log.warn.firstCall.args[0]

    assert.doesNotMatch(message, /api-key/)
    assert.strictEqual(message, "Invalid value: '<redacted>' for DD_API_KEY (source: env_var), picked default")
    assert.strictEqual(config.DD_API_KEY, undefined)
  })

  it('should accept valid port boundaries', () => {
    process.env.DD_DOGSTATSD_PORT = '1'
    process.env.DD_TRACE_AGENT_PORT = '1'

    let config = getConfig()

    assert.strictEqual(config.dogstatsd.DD_DOGSTATSD_PORT, 1)
    assert.strictEqual(config.agent.DD_TRACE_AGENT_PORT, 1)

    process.env.DD_DOGSTATSD_PORT = '65535'
    process.env.DD_TRACE_AGENT_PORT = '65535'

    config = getConfig()

    assert.strictEqual(config.dogstatsd.DD_DOGSTATSD_PORT, 65535)
    assert.strictEqual(config.agent.DD_TRACE_AGENT_PORT, 65535)
  })

  it('should reject invalid port boundaries', () => {
    process.env.DD_DOGSTATSD_PORT = '0'
    process.env.DD_TRACE_AGENT_PORT = '0'

    let config = getConfig()

    sinon.assert.calledWithExactly(
      log.warn,
      'Invalid value: 0 for DD_DOGSTATSD_PORT (source: env_var), picked default',
    )
    sinon.assert.calledWithExactly(
      log.warn,
      'Invalid value: 0 for DD_TRACE_AGENT_PORT (source: env_var), picked default',
    )
    assert.strictEqual(config.dogstatsd.DD_DOGSTATSD_PORT, 8125)
    assert.strictEqual(config.agent.DD_TRACE_AGENT_PORT, 8126)

    process.env.DD_DOGSTATSD_PORT = '65536'
    process.env.DD_TRACE_AGENT_PORT = '65536'

    config = getConfig()

    sinon.assert.calledWithExactly(
      log.warn,
      'Invalid value: 65536 for DD_DOGSTATSD_PORT (source: env_var), picked default',
    )
    sinon.assert.calledWithExactly(
      log.warn,
      'Invalid value: 65536 for DD_TRACE_AGENT_PORT (source: env_var), picked default',
    )
    assert.strictEqual(config.dogstatsd.DD_DOGSTATSD_PORT, 8125)
    assert.strictEqual(config.agent.DD_TRACE_AGENT_PORT, 8126)
  })

  it('should parse integer range sets', () => {
    process.env.DD_GRPC_CLIENT_ERROR_STATUSES = '3,13,400-403'
    process.env.DD_GRPC_SERVER_ERROR_STATUSES = '3,13,400-403'

    let config = getConfig()

    assert.deepStrictEqual(config.DD_GRPC_CLIENT_ERROR_STATUSES, [3, 13, 400, 401, 402, 403])
    assert.deepStrictEqual(config.DD_GRPC_SERVER_ERROR_STATUSES, [3, 13, 400, 401, 402, 403])

    process.env.DD_GRPC_CLIENT_ERROR_STATUSES = '1'
    process.env.DD_GRPC_SERVER_ERROR_STATUSES = '1'

    config = getConfig()

    assert.deepStrictEqual(config.DD_GRPC_CLIENT_ERROR_STATUSES, [1])
    assert.deepStrictEqual(config.DD_GRPC_SERVER_ERROR_STATUSES, [1])

    process.env.DD_GRPC_CLIENT_ERROR_STATUSES = '2,10,13-15'
    process.env.DD_GRPC_SERVER_ERROR_STATUSES = '2,10,13-15'

    config = getConfig()

    assert.deepStrictEqual(config.DD_GRPC_CLIENT_ERROR_STATUSES, [2, 10, 13, 14, 15])
    assert.deepStrictEqual(config.DD_GRPC_SERVER_ERROR_STATUSES, [2, 10, 13, 14, 15])
  })

  context('peer service tagging', () => {
    it('should activate peer service only if explicitly true in v0', () => {
      process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'v0'
      process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'true'
      let config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, true)

      process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'foo'
      config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, false)

      process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'false'
      config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, false)

      delete process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED
      config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, false)
    })

    it('should activate peer service in v1 unless explicitly false', () => {
      process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'v1'
      process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'false'
      let config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, false)

      process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'foo'
      config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, true)

      process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'true'
      config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, true)

      delete process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED
      config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, true)
    })

    it('should disable peer service when OTel HTTP semantics are enabled', () => {
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
      process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'v1'
      process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.tracing.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA, 'v0')
      assert.strictEqual(config.tracing.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED, false)
      assert(log.warn.calledWith(
        'DD_TRACE_OTEL_SEMANTICS_ENABLED requires DD_TRACE_SPAN_ATTRIBUTE_SCHEMA to be "v0". Resetting'
      ))
      assert(log.warn.calledWith(
        'DD_TRACE_OTEL_SEMANTICS_ENABLED requires DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED to be false. Resetting'
      ))
    })
  })

  it('should give priority to the common agent environment variable', () => {
    process.env.DD_TRACE_AGENT_HOSTNAME = 'trace-agent'
    process.env.DD_AGENT_HOST = 'agent'
    process.env.DD_TRACE_GLOBAL_TAGS = 'foo:foo'
    process.env.DD_TAGS = 'foo:bar,baz:qux'

    const config = getConfig()

    assert.strictEqual(config.agent.DD_AGENT_HOST, 'agent')
    assertObjectContains(config.resource.DD_TAGS, { foo: 'foo', baz: 'qux' })
  })

  it('should give priority to the options', () => {
    process.env.DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED = 'false'
    process.env.DD_AI_GUARD_BLOCK = 'false'
    process.env.DD_AI_GUARD_ENABLED = 'false'
    process.env.DD_AI_GUARD_ENDPOINT = 'https://dd.datadog.com/api/unstable/ai-guard'
    process.env.DD_AI_GUARD_MAX_CONTENT_SIZE = String(512 * 1024)
    process.env.DD_AI_GUARD_MAX_MESSAGES_LENGTH = '16'
    process.env.DD_AI_GUARD_MCP_ENABLED = 'true'
    process.env.DD_AI_GUARD_REDACTION_ENABLED = 'false'
    process.env.DD_AI_GUARD_TIMEOUT = '1000'
    process.env.DD_API_KEY = '123'
    process.env.DD_API_SECURITY_ENABLED = 'false'
    process.env.DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED = 'false'
    process.env.DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT = '42'
    process.env.DD_APM_TRACING_ENABLED = 'false'
    process.env.DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE = 'disabled'
    process.env.DD_APPSEC_AUTOMATED_USER_EVENTS_TRACKING = 'disabled'
    process.env.DD_APPSEC_COLLECT_ALL_HEADERS = 'false'
    process.env.DD_APPSEC_ENABLED = 'false'
    process.env.DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON = BLOCKED_TEMPLATE_JSON_PATH // json and html here
    process.env.DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED = 'false'
    process.env.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML = BLOCKED_TEMPLATE_JSON_PATH // note the inversion between
    process.env.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON = BLOCKED_TEMPLATE_HTML_PATH // json and html here
    process.env.DD_APPSEC_MAX_COLLECTED_HEADERS = '11'
    process.env.DD_APPSEC_MAX_STACK_TRACE_DEPTH = '11'
    process.env.DD_APPSEC_MAX_STACK_TRACES = '11'
    process.env.DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP = '^$'
    process.env.DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP = '^$'
    process.env.DD_APPSEC_RASP_COLLECT_REQUEST_BODY = 'false'
    process.env.DD_APPSEC_RASP_ENABLED = 'true'
    process.env.DD_APPSEC_RULES = RECOMMENDED_JSON_PATH
    process.env.DD_APPSEC_STACK_TRACE_ENABLED = 'true'
    process.env.DD_APPSEC_TRACE_RATE_LIMIT = '11'
    process.env.DD_APPSEC_WAF_TIMEOUT = '11'
    process.env.DD_CODE_ORIGIN_FOR_SPANS_ENABLED = 'false'
    process.env.DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED = 'true'
    process.env.DD_DOGSTATSD_PORT = '5218'
    process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'
    process.env.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS = '20'
    process.env.DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE = 'probes.json'
    process.env.DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS = 'foo,bar'
    process.env.DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS = 'a,b,c'
    process.env.DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS = '0.1'
    process.env.DD_ENV = 'test'
    process.env.DD_IAST_DB_ROWS_TO_TAINT = '2'
    process.env.DD_IAST_ENABLED = 'false'
    process.env.DD_IAST_REDACTION_NAME_PATTERN = 'name_pattern_to_be_overriden_by_options'
    process.env.DD_IAST_REDACTION_VALUE_PATTERN = 'value_pattern_to_be_overriden_by_options'
    process.env.DD_IAST_SECURITY_CONTROLS_CONFIGURATION = 'SANITIZER:CODE_INJECTION:sanitizer.js:method1'
    process.env.DD_IAST_STACK_TRACE_ENABLED = 'true'
    process.env.DD_LLMOBS_AGENTLESS_ENABLED = 'true'
    process.env.DD_LLMOBS_ML_APP = 'myMlApp'
    process.env.DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS = '11'
    process.env.DD_RUNTIME_METRICS_ENABLED = 'true'
    process.env.DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED = 'true'
    process.env.DD_SERVICE = 'service'
    process.env.DD_SERVICE_MAPPING = 'a:aa'
    process.env.DD_SITE = 'datadoghq.eu'
    process.env.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED = 'true'
    process.env.DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED = 'true'
    process.env.DD_TRACE_AGENT_HOSTNAME = 'agent'
    process.env.DD_TRACE_AGENT_PORT = '6218'
    process.env.DD_TRACE_AGENT_PROTOCOL_VERSION = '0.4'
    process.env.DD_TRACE_AGENT_URL = 'https://agent2:6218'
    process.env.DD_TRACE_CLIENT_IP_ENABLED = 'false'
    process.env.DD_TRACE_CLIENT_IP_HEADER = 'foo-bar-header'
    process.env.DD_TRACE_EXPERIMENTAL_B3_ENABLED = 'true'
    process.env.DD_TRACE_EXPERIMENTAL_EXPORTER = 'log'
    process.env.DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED = 'true'
    process.env.DD_TRACE_GLOBAL_TAGS = 'foo:bar,baz:qux'
    process.env.DD_TRACE_MIDDLEWARE_TRACING_ENABLED = 'false'
    process.env.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = '2000'
    process.env.DD_TRACE_FLUSH_INTERVAL = '2000'
    process.env.DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED = 'false'
    process.env.DD_TRACE_PEER_SERVICE_MAPPING = 'c:cc'
    process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'restart'
    process.env.DD_TRACE_PROPAGATION_STYLE_EXTRACT = 'datadog'
    process.env.DD_TRACE_PROPAGATION_STYLE_INJECT = 'datadog'
    process.env.DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED = 'false'
    process.env.DD_TRACE_REPORT_HOSTNAME = 'true'
    process.env.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA = 'v0'
    process.env.DD_VERSION = '0.0.0'

    const config = getConfig({
      apmTracingEnabled: true,
      appsec: {
        apiSecurity: {
          enabled: true,
          endpointCollectionEnabled: true,
          endpointCollectionMessageLimit: 150,
        },
        blockedTemplateGraphql: BLOCKED_TEMPLATE_GRAPHQL_PATH,
        blockedTemplateHtml: BLOCKED_TEMPLATE_HTML_PATH,
        blockedTemplateJson: BLOCKED_TEMPLATE_JSON_PATH,
        enabled: true,
        eventTracking: {
          mode: 'anonymous',
        },
        extendedHeadersCollection: {
          enabled: true,
          redaction: true,
          maxHeaders: 42,
        },
        obfuscatorKeyRegex: '.*',
        obfuscatorValueRegex: '.*',
        rasp: {
          enabled: false,
          bodyCollection: true,
        },
        rateLimit: 42,
        stackTrace: {
          enabled: false,
          maxDepth: 42,
          maxStackTraces: 5,
        },
        rules: RULES_JSON_PATH,
        wafTimeout: 42,
      },
      clientIpEnabled: true,
      clientIpHeader: 'x-true-client-ip',
      codeOriginForSpans: {
        enabled: true,
        experimental: {
          exit_spans: {
            enabled: false,
          },
        },
      },
      dogstatsd: {
        port: 8888,
      },
      dynamicInstrumentation: {
        enabled: false,
        evaluationTimeoutMs: 30,
        probeFile: 'probes2.json',
        redactedIdentifiers: ['foo2', 'bar2'],
        redactionExcludedIdentifiers: ['a2', 'b2'],
        uploadIntervalSeconds: 0.2,
      },
      env: 'development',
      experimental: {
        aiguard: {
          block: true,
          enabled: true,
          endpoint: 'https://dd.datad0g.com/api/unstable/ai-guard',
          maxContentSize: 1024 * 1024,
          maxMessagesLength: 32,
          mcpEnabled: false,
          redactionEnabled: true,
          timeout: 2000,
        },
        b3: false,
        exporter: 'agent',
        enableGetRumData: false,
      },
      flushMinSpans: 500,
      flushInterval: 500,
      hostname: 'server',
      iast: {
        dbRowsToTaint: 3,
        enabled: true,
        redactionNamePattern: 'REDACTION_NAME_PATTERN',
        redactionValuePattern: 'REDACTION_VALUE_PATTERN',
        ...DD_MAJOR < 6 && { securityControlsConfiguration: 'SANITIZER:CODE_INJECTION:sanitizer.js:method2' },
        stackTrace: {
          enabled: false,
        },
      },
      llmobs: {
        agentlessEnabled: false,
        mlApp: 'myOtherMlApp',
      },
      middlewareTracingEnabled: true,
      peerServiceMapping: {
        d: 'dd',
      },
      port: 7777,
      protocolVersion: '0.4',
      remoteConfig: {
        pollInterval: 42,
      },
      reportHostname: false,
      runtimeMetrics: false,
      runtimeMetricsRuntimeId: false,
      service: 'test',
      serviceMapping: {
        b: 'bb',
      },
      site: 'datadoghq.com',
      spanAttributeSchema: 'v1',
      spanComputePeerService: true,
      spanRemoveIntegrationFromService: true,
      tags: {
        foo: 'foo',
      },
      traceId128BitGenerationEnabled: false,
      traceId128BitLoggingEnabled: false,
      tracePropagationStyle: ['abc'],
      version: '1.0.0',
    })

    assertObjectContains(config, {
      appsec: {
        DD_API_SECURITY_ENABLED: true,
        DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: true,
        DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT: 150,
        DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON: BLOCKED_TEMPLATE_GRAPHQL,
        DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML: BLOCKED_TEMPLATE_HTML,
        DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON: BLOCKED_TEMPLATE_JSON,
        DD_APPSEC_RULES: RULES_JSON_PATH,
        DD_APPSEC_ENABLED: true,
        DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE: 'anonymous',
        DD_APPSEC_COLLECT_ALL_HEADERS: true,
        DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED: true,
        DD_APPSEC_MAX_COLLECTED_HEADERS: 42,
        DD_APPSEC_RASP_COLLECT_REQUEST_BODY: true,
        DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP: '.*',
        DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP: '.*',
        DD_APPSEC_RASP_ENABLED: false,
        DD_APPSEC_TRACE_RATE_LIMIT: 42,
        DD_APPSEC_STACK_TRACE_ENABLED: false,
        DD_APPSEC_MAX_STACK_TRACE_DEPTH: 42,
        DD_APPSEC_MAX_STACK_TRACES: 5,
        DD_APPSEC_WAF_TIMEOUT: 42,
      },
      dogstatsd: {
        DD_DOGSTATSD_HOST: 'server',
        DD_DOGSTATSD_PORT: 8888,
      },
      dynamicInstrumentation: {
        DD_DYNAMIC_INSTRUMENTATION_ENABLED: false,
        DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: 30,
        DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE: 'probes2.json',
        DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS: ['foo2', 'bar2'],
        DD_DYNAMIC_INSTRUMENTATION_REDACTION_EXCLUDED_IDENTIFIERS: ['a2', 'b2'],
        DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS: 0.2,
      },
      resource: {
        DD_ENV: 'development',
        DD_SERVICE: 'test',
        DD_VERSION: '1.0.0',
        DD_TAGS: {
          foo: 'foo',
          service: 'test',
          version: '1.0.0',
          env: 'development',
        },
      },
      aiguard: {
        DD_AI_GUARD_BLOCK: true,
        DD_AI_GUARD_ENABLED: true,
        DD_AI_GUARD_ENDPOINT: 'https://dd.datad0g.com/api/unstable/ai-guard',
        DD_AI_GUARD_MAX_CONTENT_SIZE: 1024 * 1024,
        DD_AI_GUARD_MAX_MESSAGES_LENGTH: 32,
        DD_AI_GUARD_MCP_ENABLED: false,
        DD_AI_GUARD_REDACTION_ENABLED: true,
        DD_AI_GUARD_TIMEOUT: 2000,
      },
      rum: { DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED: false },
      tracing: {
        DD_CODE_ORIGIN_FOR_SPANS_ENABLED: true,
        DD_CODE_ORIGIN_FOR_SPANS_EXPERIMENTAL_EXIT_SPANS_ENABLED: false,
        DD_TRACE_CLIENT_IP_ENABLED: true,
        DD_TRACE_CLIENT_IP_HEADER: 'x-true-client-ip',
        DD_APM_TRACING_ENABLED: true,
        DD_TRACE_REPORT_HOSTNAME: false,
        DD_TRACE_EXPERIMENTAL_EXPORTER: 'agent',
        DD_TRACE_MIDDLEWARE_TRACING_ENABLED: true,
        DD_TRACE_PEER_SERVICE_MAPPING: { d: 'dd' },
        DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v1',
        DD_TRACE_PEER_SERVICE_DEFAULTS_ENABLED: true,
        DD_TRACE_REMOVE_INTEGRATION_SERVICE_NAMES_ENABLED: true,
        DD_SERVICE_MAPPING: { b: 'bb' },
      },
      flush: {
        DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 500,
        DD_TRACE_FLUSH_INTERVAL: 500,
      },
      iast: {
        DD_IAST_DB_ROWS_TO_TAINT: 3,
        DD_IAST_DEDUPLICATION_ENABLED: true,
        DD_IAST_ENABLED: true,
        DD_IAST_MAX_CONCURRENT_REQUESTS: 2,
        DD_IAST_MAX_CONTEXT_OPERATIONS: 2,
        DD_IAST_REDACTION_ENABLED: true,
        DD_IAST_REDACTION_NAME_PATTERN: 'REDACTION_NAME_PATTERN',
        DD_IAST_REDACTION_VALUE_PATTERN: 'REDACTION_VALUE_PATTERN',
        DD_IAST_REQUEST_SAMPLING: 30,
        DD_IAST_SECURITY_CONTROLS_CONFIGURATION:
          'SANITIZER:CODE_INJECTION:sanitizer.js:method' + (DD_MAJOR < 6 ? '2' : '1'),
        DD_IAST_STACK_TRACE_ENABLED: false,
      },
      llmobs: {
        DD_LLMOBS_AGENTLESS_ENABLED: false,
        DD_LLMOBS_ML_APP: 'myOtherMlApp',
      },
      agent: {
        DD_TRACE_AGENT_PROTOCOL_VERSION: '0.4',
        DD_SITE: 'datadoghq.com',
      },
      remoteConfig: {
        DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS: 42,
      },
      runtimeMetrics: {
        DD_RUNTIME_METRICS_ENABLED: false,
        DD_RUNTIME_METRICS_RUNTIME_ID_ENABLED: false,
      },
      traceId: {
        DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED: false,
        DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED: false,
      },
      propagation: {
        DD_TRACE_PROPAGATION_STYLE_EXTRACT: ['abc'],
        DD_TRACE_PROPAGATION_STYLE_INJECT: ['abc'],
      },
    })
    assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'https://agent2:6218/')
  })

  ;(DD_MAJOR < 6 ? it : it.skip)('should give priority to non-experimental options', () => {
    const config = getConfig({
      appsec: {
        apiSecurity: {
          enabled: true,
          endpointCollectionEnabled: true,
          endpointCollectionMessageLimit: 500,
        },
        blockedTemplateGraphql: undefined,
        blockedTemplateHtml: undefined,
        blockedTemplateJson: undefined,
        enabled: true,
        eventTracking: {
          mode: 'disabled',
        },
        extendedHeadersCollection: {
          enabled: true,
          redaction: true,
          maxHeaders: 42,
        },
        obfuscatorKeyRegex: '.*',
        obfuscatorValueRegex: '.*',
        rasp: {
          enabled: false,
          bodyCollection: true,
        },
        rateLimit: 42,
        rules: undefined,
        wafTimeout: 42,
      },
      iast: {
        dbRowsToTaint: 3,
        deduplicationEnabled: false,
        enabled: true,
        maxConcurrentRequests: 3,
        maxContextOperations: 4,
        redactionEnabled: false,
        redactionNamePattern: 'REDACTION_NAME_PATTERN',
        redactionValuePattern: 'REDACTION_VALUE_PATTERN',
        requestSampling: 15,
        stackTrace: {
          enabled: false,
        },
        telemetryVerbosity: 'DEBUG',
      },
      experimental: {
        appsec: {
          apiSecurity: {
            enabled: false,
            endpointCollectionEnabled: false,
            endpointCollectionMessageLimit: 42,
          },
          blockedTemplateGraphql: BLOCKED_TEMPLATE_GRAPHQL_PATH,
          blockedTemplateHtml: BLOCKED_TEMPLATE_HTML_PATH,
          blockedTemplateJson: BLOCKED_TEMPLATE_JSON_PATH,
          enabled: false,
          eventTracking: {
            mode: 'anonymous',
          },
          extendedHeadersCollection: {
            enabled: false,
            redaction: false,
            maxHeaders: 0,
          },
          obfuscatorKeyRegex: '^$',
          obfuscatorValueRegex: '^$',
          rasp: {
            enabled: true,
            bodyCollection: false,
          },
          rateLimit: 11,
          rules: RULES_JSON_PATH,
          wafTimeout: 11,
        },
        iast: {
          dbRowsToTaint: 2,
          deduplicationEnabled: true,
          enabled: false,
          maxConcurrentRequests: 6,
          maxContextOperations: 7,
          redactionEnabled: true,
          redactionNamePattern: 'IGNORED_REDACTION_NAME_PATTERN',
          redactionValuePattern: 'IGNORED_REDACTION_VALUE_PATTERN',
          requestSampling: 25,
          stackTrace: {
            enabled: true,
          },
          telemetryVerbosity: 'OFF',
        },
      },
    })

    assert.deepStrictEqual(config.appsec, {
      DD_API_SECURITY_ENABLED: true,
      DD_API_SECURITY_SAMPLE_DELAY: 30,
      DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: true,
      DD_API_SECURITY_ENDPOINT_COLLECTION_MESSAGE_LIMIT: 500,
      DD_API_SECURITY_DOWNSTREAM_BODY_ANALYSIS_SAMPLE_RATE: 0.5,
      DD_API_SECURITY_MAX_DOWNSTREAM_REQUEST_BODY_ANALYSIS: 1,
      DD_API_SECURITY_MAX_DOWNSTREAM_BODY_BYTES: 10485760,
      DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON: BLOCKED_TEMPLATE_GRAPHQL,
      DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML: BLOCKED_TEMPLATE_HTML,
      DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON: BLOCKED_TEMPLATE_JSON,
      DD_APPSEC_ENABLED: true,
      DD_APPSEC_AUTO_USER_INSTRUMENTATION_MODE: 'disabled',
      DD_APPSEC_COLLECT_ALL_HEADERS: true,
      DD_APPSEC_HEADER_COLLECTION_REDACTION_ENABLED: true,
      DD_APPSEC_MAX_COLLECTED_HEADERS: 42,
      DD_APPSEC_RASP_COLLECT_REQUEST_BODY: true,
      DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP: '.*',
      DD_APPSEC_OBFUSCATION_PARAMETER_VALUE_REGEXP: '.*',
      DD_APPSEC_RASP_ENABLED: false,
      DD_APPSEC_TRACE_RATE_LIMIT: 42,
      DD_APPSEC_RULES: RULES_JSON_PATH,
      DD_APPSEC_AGENTIC_ONBOARDING: '',
      DD_APPSEC_SCA_ENABLED: undefined,
      DD_APPSEC_STACK_TRACE_ENABLED: true,
      DD_APPSEC_MAX_STACK_TRACES: 2,
      DD_APPSEC_MAX_STACK_TRACE_DEPTH: 32,
      DD_APPSEC_WAF_TIMEOUT: 42,
      DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED: false,
    })

    assert.deepStrictEqual(config.iast, {
      DD_IAST_DB_ROWS_TO_TAINT: 3,
      DD_IAST_DEDUPLICATION_ENABLED: false,
      DD_IAST_ENABLED: true,
      DD_IAST_MAX_CONCURRENT_REQUESTS: 3,
      DD_IAST_MAX_CONTEXT_OPERATIONS: 4,
      DD_IAST_REDACTION_ENABLED: false,
      DD_IAST_REDACTION_NAME_PATTERN: 'REDACTION_NAME_PATTERN',
      DD_IAST_REDACTION_VALUE_PATTERN: 'REDACTION_VALUE_PATTERN',
      DD_IAST_REQUEST_SAMPLING: 15,
      DD_IAST_SECURITY_CONTROLS_CONFIGURATION: undefined,
      DD_IAST_STACK_TRACE_ENABLED: false,
      DD_IAST_TELEMETRY_VERBOSITY: 'DEBUG',
      DD_IAST_WEAK_CIPHER_ALGORITHMS: undefined,
      DD_IAST_WEAK_HASH_ALGORITHMS: undefined,
    })
  })

  ;(DD_MAJOR < 6 ? it.skip : it)(
    'should drop the experimental.appsec programmatic shape in v6 (bare and nested)',
    () => {
      const config = getConfig({
        experimental: {
          appsec: {
            enabled: true,
            rateLimit: 42,
            rules: 'some-rules.json',
            standalone: { enabled: true },
          },
        },
      })

      assert.strictEqual(config.appsec.DD_APPSEC_ENABLED, undefined)
      assert.strictEqual(config.appsec.DD_APPSEC_TRACE_RATE_LIMIT, 100)
      assert.strictEqual(config.appsec.DD_APPSEC_RULES, undefined)
      assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, true)

      sinon.assert.calledWith(
        log.warn,
        'Unknown option %s with value %o',
        'experimental.appsec',
        sinon.match({ enabled: true, rateLimit: 42 })
      )
    }
  )

  ;(DD_MAJOR < 6 ? it.skip : it)('should drop the bare experimental.appsec boolean alias in v6', () => {
    const config = getConfig({
      experimental: { appsec: true },
    })

    assert.strictEqual(config.appsec.DD_APPSEC_ENABLED, undefined)
    sinon.assert.calledWith(log.warn, 'Unknown option %s with value %o', 'experimental.appsec', true)
  })

  ;(DD_MAJOR < 6 ? it.skip : it)('should drop the ingestion programmatic shape in v6', () => {
    const config = getConfig({
      ingestion: {
        sampleRate: 0.5,
        rateLimit: 500,
      },
    })

    assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
    assert.strictEqual(config.sampling.DD_TRACE_RATE_LIMIT, 100)
    sinon.assert.calledWith(
      log.warn,
      'Unknown option %s with value %o',
      'ingestion',
      sinon.match({ sampleRate: 0.5, rateLimit: 500 })
    )
  })

  it('should give priority to the options especially url', () => {
    process.env.DD_TRACE_AGENT_URL = 'http://agent2:6218'
    process.env.DD_TRACE_AGENT_HOSTNAME = 'agent'
    process.env.DD_TRACE_AGENT_PORT = '6218'
    process.env.DD_SERVICE_NAME = 'service'
    process.env.DD_ENV = 'test'

    const config = getConfig({
      url: 'https://agent3:7778',
      hostname: 'server',
      port: 7777,
      service: 'test',
      env: 'development',
    })

    assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'https://agent3:7778/')

    assertObjectContains(config, {
      resource: {
        DD_SERVICE: 'test',
        DD_ENV: 'development',
      },
    })
  })

  it('should give priority to individual options over tags', () => {
    process.env.DD_SERVICE = 'test'
    process.env.DD_ENV = 'dev'
    process.env.DD_VERSION = '1.0.0'
    // TODO: Is that correct? Did we support equal signs in DD_TAGS before?
    process.env.DD_TAGS = 'service:foo,env:bar,version:0.0.0'

    const config = getConfig()

    assertObjectContains(config.resource.DD_TAGS, {
      service: 'test',
      env: 'dev',
      version: '1.0.0',
    })
  })

  it('should sanitize the sample rate to be between 0 and 1', () => {
    assert.strictEqual(getConfig({ sampleRate: -1 }).sampling.DD_TRACE_SAMPLE_RATE, 0)
    assert.strictEqual(getConfig({ sampleRate: 2 }).sampling.DD_TRACE_SAMPLE_RATE, 1)
    assert.strictEqual(getConfig({ sampleRate: NaN }).sampling.DD_TRACE_SAMPLE_RATE, undefined)
  })

  it('should ignore empty service names', () => {
    process.env.DD_SERVICE = ''

    const config = getConfig()

    assertObjectContains(config.resource.DD_TAGS, {
      service: 'node',
    })
  })

  it('should support tags for setting primary fields', () => {
    const config = getConfig({
      tags: {
        service: 'service',
        env: 'test',
        version: '0.1.0',
      },
    })

    assertObjectContains(config, {
      resource: {
        DD_SERVICE: 'service',
        DD_VERSION: '0.1.0',
        DD_ENV: 'test',
      },
    })
  })

  it('should trim whitespace characters around keys', () => {
    process.env.DD_TAGS = 'foo:bar, baz:qux'

    const config = getConfig()

    assertObjectContains(config.resource.DD_TAGS, { foo: 'bar', baz: 'qux' })
  })

  it('should not transform the lookup parameter', () => {
    const lookup = () => 'test'
    const config = getConfig({ lookup })

    assert.strictEqual(config.lookup, lookup)
  })

  it('should not set DD_INSTRUMENTATION_TELEMETRY_ENABLED if AWS_LAMBDA_FUNCTION_NAME is present', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-great-lambda-function'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, false)
  })

  it('should not set DD_INSTRUMENTATION_TELEMETRY_ENABLED if FUNCTION_NAME and GCP_PROJECT are present', () => {
    // FUNCTION_NAME and GCP_PROJECT env vars indicate a gcp function with a deprecated runtime
    process.env.FUNCTION_NAME = 'function_name'
    process.env.GCP_PROJECT = 'project_name'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, false)
  })

  it('should not set DD_INSTRUMENTATION_TELEMETRY_ENABLED if K_SERVICE and FUNCTION_TARGET are present', () => {
    // K_SERVICE and FUNCTION_TARGET env vars indicate a gcp function with a newer runtime
    process.env.K_SERVICE = 'function_name'
    process.env.FUNCTION_TARGET = 'function_target'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, false)
  })

  it('should not set DD_INSTRUMENTATION_TELEMETRY_ENABLED if Azure Consumption Plan Function', () => {
    // AzureWebJobsScriptRoot and FUNCTIONS_EXTENSION_VERSION env vars indicate an azure function
    process.env.FUNCTIONS_WORKER_RUNTIME = 'node'
    process.env.FUNCTIONS_EXTENSION_VERSION = '4'
    process.env.WEBSITE_SKU = 'Dynamic'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, false)
  })

  it('should preserve AI Guard outside Test Optimization', () => {
    process.env.DD_AI_GUARD_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.aiguard.DD_AI_GUARD_ENABLED, true)
  })

  it('should set telemetry default values', () => {
    const config = getConfig()

    assertObjectContains(config, {
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: 60000,
        DD_TELEMETRY_LOG_COLLECTION_ENABLED: true,
        DD_TELEMETRY_DEBUG: false,
        DD_TELEMETRY_METRICS_ENABLED: true,
      },
    })
  })

  for (const exporter of [
    exporters.AGENT_PROXY,
    exporters.DATADOG,
    exporters.CUCUMBER_WORKER,
    exporters.JEST_WORKER,
    exporters.MOCHA_WORKER,
    exporters.PLAYWRIGHT_WORKER,
    exporters.VITEST_WORKER,
  ]) {
    it(`should disable security and LLMObs products for the ${exporter} Test Optimization exporter`, () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      process.env.DD_IAST_ENABLED = 'true'
      process.env.DD_LLMOBS_ENABLED = 'true'
      process.env.DD_AI_GUARD_ENABLED = 'true'

      const config = getConfig({
        isCiVisibility: true,
        experimental: { exporter },
      })

      assert.strictEqual(config.appsec.DD_APPSEC_ENABLED, false)
      assert.strictEqual(config.iast.DD_IAST_ENABLED, false)
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, false)
      assert.strictEqual(config.aiguard.DD_AI_GUARD_ENABLED, false)
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, false)
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    for (const profiling of ['true', 'auto']) {
      it(`should preserve profiling=${profiling} and DSM for the ${exporter} Test Optimization exporter`, () => {
        process.env.DD_PROFILING_ENABLED = profiling
        process.env.DD_DATA_STREAMS_ENABLED = 'true'

        const config = getConfig({ isCiVisibility: true, experimental: { exporter } })

        assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, profiling)
        assert.strictEqual(config.dataStreams.DD_DATA_STREAMS_ENABLED, true)
      })
    }

    it(`should prevent implicit LLMObs enablement for the ${exporter} Test Optimization exporter`, () => {
      process.env.DD_LLMOBS_ML_APP = 'test-app'

      const config = getConfig({
        isCiVisibility: true,
        experimental: { exporter },
      })

      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, false)
    })

    it(`should disable DogStatsD and runtime metrics for the ${exporter} Test Optimization exporter`, () => {
      process.env.DD_RUNTIME_METRICS_ENABLED = 'true'

      const config = getConfig({
        isCiVisibility: true,
        dogstatsd: { hostname: 'metrics.example', port: 8125 },
        runtimeMetrics: true,
        experimental: { exporter },
      })

      assert.strictEqual(config.dogstatsd, undefined)
      assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED, false)
    })
  }

  for (const exporter of [
    exporters.CUCUMBER_WORKER,
    exporters.JEST_WORKER,
    exporters.MOCHA_WORKER,
    exporters.PLAYWRIGHT_WORKER,
    exporters.VITEST_WORKER,
  ]) {
    it(`should disable telemetry and crashtracking by default for the ${exporter} Test Optimization worker`, () => {
      const config = getConfig({
        isCiVisibility: true,
        experimental: { exporter },
      })

      assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, false)
      assert.strictEqual(config.DD_CRASHTRACKING_ENABLED, false)
    })

    it(`should ignore explicit telemetry and keep explicit crashtracking in ${exporter} workers`, () => {
      process.env.DD_INSTRUMENTATION_TELEMETRY_ENABLED = 'true'
      process.env.DD_CRASHTRACKING_ENABLED = 'true'

      const config = getConfig({
        isCiVisibility: true,
        experimental: { exporter },
      })

      assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, false)
      assert.strictEqual(config.DD_CRASHTRACKING_ENABLED, true)
    })
  }

  for (const exporter of [exporters.DATADOG, exporters.AGENT_PROXY]) {
    it(`should preserve default crashtracking for the ${exporter} Test Optimization coordinator exporter`, () => {
      const config = getConfig({
        isCiVisibility: true,
        experimental: { exporter },
      })

      assert.strictEqual(config.DD_CRASHTRACKING_ENABLED, true)
    })
  }

  it('should set DD_TELEMETRY_HEARTBEAT_INTERVAL', () => {
    const origTelemetryHeartbeatIntervalValue = process.env.DD_TELEMETRY_HEARTBEAT_INTERVAL
    process.env.DD_TELEMETRY_HEARTBEAT_INTERVAL = '42'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_TELEMETRY_HEARTBEAT_INTERVAL, 42000)

    process.env.DD_TELEMETRY_HEARTBEAT_INTERVAL = origTelemetryHeartbeatIntervalValue
  })

  it('should not set DD_INSTRUMENTATION_TELEMETRY_ENABLED', () => {
    const origTraceTelemetryValue = process.env.DD_INSTRUMENTATION_TELEMETRY_ENABLED
    process.env.DD_INSTRUMENTATION_TELEMETRY_ENABLED = 'false'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, false)

    process.env.DD_INSTRUMENTATION_TELEMETRY_ENABLED = origTraceTelemetryValue
  })

  it('should not set DD_TELEMETRY_METRICS_ENABLED', () => {
    const origTelemetryMetricsEnabledValue = process.env.DD_TELEMETRY_METRICS_ENABLED
    process.env.DD_TELEMETRY_METRICS_ENABLED = 'false'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_TELEMETRY_METRICS_ENABLED, false)

    process.env.DD_TELEMETRY_METRICS_ENABLED = origTelemetryMetricsEnabledValue
  })

  it('should disable log collection if DD_TELEMETRY_LOG_COLLECTION_ENABLED is false', () => {
    const origLogsValue = process.env.DD_TELEMETRY_LOG_COLLECTION_ENABLED
    process.env.DD_TELEMETRY_LOG_COLLECTION_ENABLED = 'false'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_TELEMETRY_LOG_COLLECTION_ENABLED, false)

    process.env.DD_TELEMETRY_LOG_COLLECTION_ENABLED = origLogsValue
  })

  it('should set DD_TELEMETRY_DEBUG', () => {
    const origTelemetryDebugValue = process.env.DD_TELEMETRY_DEBUG
    process.env.DD_TELEMETRY_DEBUG = 'true'

    const config = getConfig()

    assert.strictEqual(config.telemetry.DD_TELEMETRY_DEBUG, true)

    process.env.DD_TELEMETRY_DEBUG = origTelemetryDebugValue
  })

  it('should not set DD_REMOTE_CONFIGURATION_ENABLED if AWS_LAMBDA_FUNCTION_NAME is present', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-great-lambda-function'

    const config = getConfig()

    assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED, false)
  })

  it('should keep remote configuration disabled in AWS Lambda MicroVM agentless mode', () => {
    process.env.AWS_LAMBDA_MICROVM_IMAGE_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:test'
    process.env.DD_AGENTLESS_ENABLED = 'true'
    process.env.DD_API_KEY = 'api-key'
    process.env.DD_REMOTE_CONFIGURATION_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED, false)
  })

  describe('graphql plugin config env vars', () => {
    it('parses the defaults onto the config object', () => {
      const config = getConfig()

      assert.strictEqual(config.DD_TRACE_GRAPHQL_COLLAPSE, true)
      assert.strictEqual(config.DD_TRACE_GRAPHQL_DEPTH, -1)
      assert.deepStrictEqual(config.DD_TRACE_GRAPHQL_VARIABLES, [])
      assert.deepStrictEqual(config.DD_TRACE_GRAPHQL_ERROR_EXTENSIONS, [])
    })

    it('parses DD_TRACE_GRAPHQL_COLLAPSE as a boolean', () => {
      process.env.DD_TRACE_GRAPHQL_COLLAPSE = 'false'

      assert.strictEqual(getConfig().DD_TRACE_GRAPHQL_COLLAPSE, false)
    })

    it('parses DD_TRACE_GRAPHQL_DEPTH as an integer', () => {
      process.env.DD_TRACE_GRAPHQL_DEPTH = '2'

      assert.strictEqual(getConfig().DD_TRACE_GRAPHQL_DEPTH, 2)
    })

    it('accepts the depth=0 boundary', () => {
      process.env.DD_TRACE_GRAPHQL_DEPTH = '0'

      assert.strictEqual(getConfig().DD_TRACE_GRAPHQL_DEPTH, 0)
    })

    it('rejects a non-integer depth and falls back to the default', () => {
      process.env.DD_TRACE_GRAPHQL_DEPTH = 'foo'

      assert.strictEqual(getConfig().DD_TRACE_GRAPHQL_DEPTH, -1)
    })

    it('rejects an out-of-contract negative depth and falls back to the default', () => {
      process.env.DD_TRACE_GRAPHQL_DEPTH = '-5'

      assert.strictEqual(getConfig().DD_TRACE_GRAPHQL_DEPTH, -1)
    })

    it('parses DD_TRACE_GRAPHQL_VARIABLES as an array', () => {
      process.env.DD_TRACE_GRAPHQL_VARIABLES = 'foo,bar'

      assert.deepStrictEqual(getConfig().DD_TRACE_GRAPHQL_VARIABLES, ['foo', 'bar'])
    })
  })

  describe('flushInterval in Lambda', () => {
    afterEach(() => {
      existsSyncReturn = undefined
    })

    it('should set flushInterval to 0 in standard Lambda environment', () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-great-lambda-function'

      const config = getConfig()

      assert.strictEqual(config.flush.DD_TRACE_FLUSH_INTERVAL, 0)
    })

    it('should not set flushInterval to 0 in Lambda environment with mini agent', () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-great-lambda-function'
      existsSyncReturn = true

      const config = getConfig()

      assert.strictEqual(config.flush.DD_TRACE_FLUSH_INTERVAL, 2000)
    })
  })

  it('should not set DD_REMOTE_CONFIGURATION_ENABLED if FUNCTION_NAME and GCP_PROJECT are present', () => {
    process.env.FUNCTION_NAME = 'function_name'
    process.env.GCP_PROJECT = 'project_name'

    const config = getConfig()

    assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED, false)
  })

  it('should not set DD_REMOTE_CONFIGURATION_ENABLED if K_SERVICE and FUNCTION_TARGET are present', () => {
    process.env.K_SERVICE = 'function_name'
    process.env.FUNCTION_TARGET = 'function_target'

    const config = getConfig()

    assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED, false)
  })

  it('should not set DD_REMOTE_CONFIGURATION_ENABLED if Azure Functions env vars are present', () => {
    process.env.FUNCTIONS_WORKER_RUNTIME = 'node'
    process.env.FUNCTIONS_EXTENSION_VERSION = '4'
    process.env.WEBSITE_SKU = 'Dynamic'

    const config = getConfig()

    assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED, false)
  })

  it('should send empty array when remote config is called on empty options', () => {
    const config = getConfig()

    sinon.assert.calledOnce(updateConfig)

    const length = updateConfig.getCall(0).args[0].length

    updateConfig.resetHistory()

    config.setRemoteConfig({})

    for (const entry of updateConfig.getCall(0).args[0].slice(length)) {
      assert.notStrictEqual(entry.origin, 'remote_config')
    }

    sinon.assert.calledOnce(updateConfig)
  })

  it('should send remote config changes to telemetry', () => {
    const config = getConfig()

    // Reset the changes array. This would normally be done by updateConfig.
    updateConfig.getCall(0).args[0].length = 0
    updateConfig.resetHistory()

    config.setRemoteConfig({
      DD_TRACE_SAMPLE_RATE: '0',
    })

    assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
      { name: 'DD_TRACE_SAMPLE_RATE', value: 0, origin: 'remote_config' },
    ])
  })

  it('should ignore invalid iast.requestSampling', () => {
    const config = getConfig({
      iast: {
        requestSampling: 105,
      },
    })
    assert.strictEqual(config.iast.DD_IAST_REQUEST_SAMPLING, 30)
  })

  it('should use canonical IAST names internally', () => {
    const config = getConfig()

    assert.strictEqual(config.iast.DD_IAST_DB_ROWS_TO_TAINT, 1)
    assert.strictEqual(config.iast.DD_IAST_DEDUPLICATION_ENABLED, true)
    assert.strictEqual(config.iast.DD_IAST_ENABLED, false)
    assert.strictEqual(config.iast.DD_IAST_MAX_CONCURRENT_REQUESTS, 2)
    assert.strictEqual(config.iast.DD_IAST_MAX_CONTEXT_OPERATIONS, 2)
    assert.strictEqual(config.iast.DD_IAST_REDACTION_ENABLED, true)
    assert.strictEqual(
      config.iast.DD_IAST_REDACTION_NAME_PATTERN,
      defaults['iast.DD_IAST_REDACTION_NAME_PATTERN']
    )
    assert.strictEqual(
      config.iast.DD_IAST_REDACTION_VALUE_PATTERN,
      defaults['iast.DD_IAST_REDACTION_VALUE_PATTERN']
    )
    assert.strictEqual(config.iast.DD_IAST_REQUEST_SAMPLING, 30)
    assert.strictEqual(config.iast.DD_IAST_SECURITY_CONTROLS_CONFIGURATION, undefined)
    assert.strictEqual(config.iast.DD_IAST_STACK_TRACE_ENABLED, true)
    assert.strictEqual(config.iast.DD_IAST_TELEMETRY_VERBOSITY, 'INFORMATION')

    for (const name of [
      'dbRowsToTaint',
      'deduplicationEnabled',
      'enabled',
      'maxConcurrentRequests',
      'maxContextOperations',
      'redactionEnabled',
      'redactionNamePattern',
      'redactionValuePattern',
      'requestSampling',
      'stackTrace',
      'telemetryVerbosity',
    ]) {
      assert.strictEqual(Object.hasOwn(config.iast, name), false)
    }
  })

  describe('experimental.iast alias gate', () => {
    // v5 keeps the `experimental.iast.*` aliases for backports; v6 strips both
    // bare and nested forms so user-supplied objects do not leak into
    // `iast.DD_IAST_ENABLED` via the bare alias.
    for (const { name, iast, v5Field, v5Value } of [
      { name: 'bare alias as boolean', iast: true, v5Field: 'DD_IAST_ENABLED', v5Value: true },
      { name: '.enabled nested key', iast: { enabled: false }, v5Field: 'DD_IAST_ENABLED', v5Value: false },
      {
        name: '.requestSampling nested key',
        iast: { requestSampling: 50 },
        v5Field: 'DD_IAST_REQUEST_SAMPLING',
        v5Value: 50,
      },
    ]) {
      it(`v5 keeps experimental.iast (${name})`, () => {
        const config = getConfig({ experimental: { iast } }, { ddMajor: 5 })
        assert.strictEqual(config.iast[v5Field], v5Value)
        sinon.assert.notCalled(log.warn)
      })

      it(`v6 rejects experimental.iast (${name}) as Unknown option`, () => {
        const config = getConfig({ experimental: { iast } }, { ddMajor: 6 })
        assert.strictEqual(config.iast.DD_IAST_ENABLED, false)
        assert.strictEqual(config.iast.DD_IAST_REQUEST_SAMPLING, 30)
        sinon.assert.calledOnce(log.warn)
        sinon.assert.calledWithExactly(
          log.warn,
          'Unknown option %s with value %o',
          'experimental.iast',
          iast,
        )
      })
    }
  })

  it('should load span sampling rules from json file', () => {
    const path = '../fixtures/config/span-sampling-rules.json'
    process.env.DD_SPAN_SAMPLING_RULES_FILE = require.resolve(path)

    const config = getConfig()

    assert.deepStrictEqual(config.sampling?.DD_SPAN_SAMPLING_RULES, [
      { service: 'mysql', name: 'mysql.query', sampleRate: 0.0, maxPerSecond: 1 },
      { service: 'mysql', sampleRate: 0.5 },
      { service: 'mysql', sampleRate: 1.0 },
      { sampleRate: 0.1 },
    ])
  })

  it('should warn when span sampling rules file contains invalid JSON', function () {
    if (isWindows) {
      this.skip()
      return
    }
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dd-trace-span-sampling-rules-'))
    const rulesPath = path.join(tempDir, 'span-sampling-rules.json')
    writeFileSync(rulesPath, '{"sample_rate":')

    process.env.DD_SPAN_SAMPLING_RULES_FILE = rulesPath

    try {
      const config = getConfig()

      assert.strictEqual(config.sampling?.DD_SPAN_SAMPLING_RULES, undefined)
      sinon.assert.calledWithMatch(
        log.warn,
        'Error reading span sampling rules file %s; %o',
        '{"sample_rate":',
        sinon.match.instanceOf(SyntaxError)
      )
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('should skip appsec config files if they do not exist', () => {
    const config = getConfig({
      appsec: {
        enabled: true,
        rules: 'path/to/rules.json',
        blockedTemplateHtml: 'DOES_NOT_EXIST.html',
        blockedTemplateJson: 'DOES_NOT_EXIST.json',
        blockedTemplateGraphql: 'DOES_NOT_EXIST.json',
      },
    })

    sinon.assert.callCount(log.error, 3)
    const assertMissingAppsecTemplateError = (message, optionName, fileName) => {
      const escapedFileName = fileName.replaceAll('.', '\\.')
      const escapedOptionName = optionName.replaceAll('.', '\\.')
      const escapedPathSuffix = `[\\\\/]${escapedFileName}`

      assert.match(
        message,
        new RegExp(
          '^Error reading path: \'' + escapedFileName + '\' for ' + escapedOptionName +
          ' \\(source: code\\), picked default\\n\\n' +
          '\\[Error: ENOENT: no such file or directory, open \'(?:.*' +
          escapedPathSuffix + '|' + escapedFileName + ')\'\\]'
        )
      )
      assert.match(message, /errno: -(2|4058)/)
      assert.match(message, /code: 'ENOENT'/)
      assert.match(message, /syscall: 'open'/)
      assert.match(message, new RegExp(`path: '(?:.*${escapedPathSuffix}|${escapedFileName})'`))
    }

    assertMissingAppsecTemplateError(
      log.error.firstCall.args[0],
      'appsec.blockedTemplateHtml',
      'DOES_NOT_EXIST.html'
    )
    assertMissingAppsecTemplateError(
      log.error.secondCall.args[0],
      'appsec.blockedTemplateJson',
      'DOES_NOT_EXIST.json'
    )
    assertMissingAppsecTemplateError(
      log.error.thirdCall.args[0],
      'appsec.blockedTemplateGraphql',
      'DOES_NOT_EXIST.json'
    )

    assertObjectContains(config, {
      appsec: {
        DD_APPSEC_ENABLED: true,
        DD_APPSEC_RULES: 'path/to/rules.json',
      },
    })
    assert.strictEqual(config.appsec.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_HTML, undefined)
    assert.strictEqual(config.appsec.DD_APPSEC_HTTP_BLOCKED_TEMPLATE_JSON, undefined)
    assert.strictEqual(config.appsec.DD_APPSEC_GRAPHQL_BLOCKED_TEMPLATE_JSON, undefined)
  })

  it('should enable api security with DD_EXPERIMENTAL_API_SECURITY_ENABLED', () => {
    process.env.DD_EXPERIMENTAL_API_SECURITY_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.appsec.DD_API_SECURITY_ENABLED, true)
  })

  it('should disable api security with DD_EXPERIMENTAL_API_SECURITY_ENABLED', () => {
    process.env.DD_EXPERIMENTAL_API_SECURITY_ENABLED = 'false'

    const config = getConfig()

    assert.strictEqual(config.appsec.DD_API_SECURITY_ENABLED, false)
  })

  it('should ignore DD_EXPERIMENTAL_API_SECURITY_ENABLED with DD_API_SECURITY_ENABLED=true', () => {
    process.env.DD_EXPERIMENTAL_API_SECURITY_ENABLED = 'false'
    process.env.DD_API_SECURITY_ENABLED = 'true'

    const config = getConfig()

    assert.strictEqual(config.appsec.DD_API_SECURITY_ENABLED, true)
  })

  it('should prioritize DD_DOGSTATSD_HOST over DD_DOGSTATSD_HOSTNAME', () => {
    process.env.DD_DOGSTATSD_HOSTNAME = 'dsd-agent'
    process.env.DD_DOGSTATSD_HOST = 'localhost'

    const config = getConfig()

    assert.strictEqual(config.dogstatsd.DD_DOGSTATSD_HOST, 'localhost')
    assert.strictEqual(Object.hasOwn(config.dogstatsd, 'hostname'), false)
    assert.strictEqual(Object.hasOwn(config.dogstatsd, 'port'), false)
  })

  it('should use domain namespaces for experimental controls internally', () => {
    const config = getConfig()

    assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, '')
    assert.strictEqual(config.rum.DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED, false)
    assert.strictEqual(Object.hasOwn(config, 'DD_TRACE_EXPERIMENTAL_EXPORTER'), false)
    assert.strictEqual(Object.hasOwn(config, 'DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED'), false)
    assert.strictEqual(Object.hasOwn(config.experimental ?? {}, 'exporter'), false)
    assert.strictEqual(Object.hasOwn(config.experimental ?? {}, 'enableGetRumData'), false)
  })

  context('auto configuration w/ unix domain sockets', () => {
    context('socket does not exist', () => {
      it('should fall back to an HTTP URL built from hostname and port', () => {
        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://127.0.0.1:8126/')
      })

      it('should bracket an IPv6 hostname when building the HTTP URL', () => {
        const config = getConfig({ hostname: '::1' })

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://[::1]:8126/')
        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.hostname, '[::1]')
      })

      it('should build an HTTP URL in CI Visibility agentless mode', () => {
        process.env.DD_CIVISIBILITY_AGENTLESS_ENABLED = 'true'

        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://127.0.0.1:8126/')
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_AGENTLESS_URL, undefined)
      })

      it('should resolve url to the agent and expose DD_CIVISIBILITY_AGENTLESS_URL as the intake override', () => {
        process.env.DD_CIVISIBILITY_AGENTLESS_ENABLED = 'true'
        process.env.DD_CIVISIBILITY_AGENTLESS_URL = 'https://my-intake.example:443'

        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://127.0.0.1:8126/')
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_AGENTLESS_URL.toString(), 'https://my-intake.example/')
      })
    })

    context('socket exists', () => {
      beforeEach(() => {
        existsSyncReturn = true
      })

      it('should be used when no options and no env vars', () => {
        const config = getConfig()

        if (os.type() === 'Windows_NT') {
          assert.strictEqual(existsSyncParam, undefined)
          assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://127.0.0.1:8126/')
        } else {
          assert.strictEqual(existsSyncParam, '/var/run/datadog/apm.socket')
          assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'unix:///var/run/datadog/apm.socket')
        }
      })

      it('should not be used when DD_TRACE_AGENT_URL provided', () => {
        process.env.DD_TRACE_AGENT_URL = 'https://example.com/'

        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'https://example.com/')
      })

      it('should not be used when DD_TRACE_URL provided', () => {
        process.env.DD_TRACE_URL = 'https://example.com/'

        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'https://example.com/')
      })

      it('should not be used when options.url provided', () => {
        const config = getConfig({ url: 'https://example.com/' })

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'https://example.com/')
      })

      it('should not be used when DD_TRACE_AGENT_PORT provided', () => {
        process.env.DD_TRACE_AGENT_PORT = '12345'

        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://127.0.0.1:12345/')
      })

      it('should not be used when options.port provided', () => {
        const config = getConfig({ port: 12345 })

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://127.0.0.1:12345/')
      })

      it('should not be used when DD_TRACE_AGENT_HOSTNAME provided', () => {
        process.env.DD_TRACE_AGENT_HOSTNAME = 'example.com'

        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://example.com:8126/')
      })

      it('should not be used when DD_AGENT_HOST provided', () => {
        process.env.DD_AGENT_HOST = 'example.com'

        const config = getConfig()

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://example.com:8126/')
      })

      it('should not be used when options.hostname provided', () => {
        const config = getConfig({ hostname: 'example.com' })

        assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://example.com:8126/')
      })

      it('should resolve to the agent socket in CI Visibility agentless mode', () => {
        process.env.DD_CIVISIBILITY_AGENTLESS_ENABLED = 'true'

        const config = getConfig()

        if (os.type() === 'Windows_NT') {
          assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'http://127.0.0.1:8126/')
        } else {
          assert.strictEqual(config.agent.DD_TRACE_AGENT_URL.toString(), 'unix:///var/run/datadog/apm.socket')
        }
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_AGENTLESS_URL, undefined)
      })
    })
  })

  context('ci visibility config', () => {
    let options = {}
    beforeEach(() => {
      delete process.env.DD_CIVISIBILITY_CODE_COVERAGE_ENABLED
      delete process.env.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED
      delete process.env.DD_CODE_COVERAGE_FLAGS
      delete process.env.DD_CIVISIBILITY_ITR_ENABLED
      delete process.env.DD_CIVISIBILITY_GIT_UPLOAD_ENABLED
      delete process.env.DD_CIVISIBILITY_MANUAL_API_ENABLED
      delete process.env.DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED
      delete process.env.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT
      delete process.env.DD_CIVISIBILITY_FLAKY_RETRY_ENABLED
      delete process.env.DD_CIVISIBILITY_FLAKY_RETRY_COUNT
      delete process.env.DD_TEST_FAILURE_SCREENSHOTS_ENABLED
      delete process.env.DD_TEST_FAILURE_VIDEOS_ENABLED
      delete process.env.DD_TEST_MANAGEMENT_REPORT_ENABLED
      delete process.env.DD_TEST_SESSION_NAME
      delete process.env.JEST_WORKER_ID
      delete process.env.DD_TEST_FAILED_TEST_REPLAY_ENABLED
      delete process.env.DD_AGENTLESS_LOG_SUBMISSION_ENABLED
      options = {}
    })
    context('ci visibility mode is enabled', () => {
      beforeEach(() => {
        options = { isCiVisibility: true }
      })
      it('should activate git upload by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_GIT_UPLOAD_ENABLED, true)
      })
      it('should disable git upload if the DD_CIVISIBILITY_GIT_UPLOAD_ENABLED is set to false', () => {
        process.env.DD_CIVISIBILITY_GIT_UPLOAD_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_GIT_UPLOAD_ENABLED, false)
      })
      it('should allow Test Impact Analysis code coverage by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_ENABLED, true)
      })
      it('should disallow Test Impact Analysis code coverage from the environment', () => {
        process.env.DD_CIVISIBILITY_CODE_COVERAGE_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_ENABLED, false)
      })
      it('should enable code coverage report upload by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED, true)
      })
      it('should disable code coverage report upload from the environment', () => {
        process.env.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED, false)
      })
      it('should leave code coverage flags unset by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CODE_COVERAGE_FLAGS, undefined)
      })
      it('should parse code coverage flags from the environment as an array', () => {
        process.env.DD_CODE_COVERAGE_FLAGS = ' type:unit-tests, ,jvm-21,type:unit-tests, '
        const config = getConfig(options)
        assert.deepStrictEqual(
          config.testOptimization.DD_CODE_COVERAGE_FLAGS,
          ['type:unit-tests', 'jvm-21', 'type:unit-tests']
        )
      })
      it('should activate ITR by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_ITR_ENABLED, true)
      })
      it('should disable ITR if DD_CIVISIBILITY_ITR_ENABLED is set to false', () => {
        process.env.DD_CIVISIBILITY_ITR_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_ITR_ENABLED, false)
      })
      it('should enable manual testing API by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_MANUAL_API_ENABLED, true)
      })
      it('should disable manual testing API if DD_CIVISIBILITY_MANUAL_API_ENABLED is set to false', () => {
        process.env.DD_CIVISIBILITY_MANUAL_API_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_MANUAL_API_ENABLED, false)
      })
      it('should disable memcached command tagging by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.DD_TRACE_MEMCACHED_COMMAND_ENABLED, false)
      })
      it('should enable memcached command tagging if DD_TRACE_MEMCACHED_COMMAND_ENABLED is enabled', () => {
        process.env.DD_TRACE_MEMCACHED_COMMAND_ENABLED = 'true'
        const config = getConfig(options)
        assert.strictEqual(config.DD_TRACE_MEMCACHED_COMMAND_ENABLED, true)
      })
      it('should enable telemetry', () => {
        const config = getConfig(options)
        assert.strictEqual(config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED, true)
      })
      it('should enable early flake detection by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED, true)
      })
      it('should disable early flake detection if DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED is false', () => {
        process.env.DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED, false)
      })
      it('should leave DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT unset by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT, undefined)
      })
      it('should read DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT if present', () => {
        process.env.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT = '2'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT, 2)
      })
      it('should allow zero DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT retries', () => {
        process.env.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT = '0'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT, 0)
      })
      it('should round DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT down to an integer', () => {
        process.env.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT = '2.9'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT, 2)
      })
      it('should reject a negative DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT', () => {
        process.env.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT = '-1'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT, undefined)
      })
      it('should default dynamic ATR configuration in the testOptimization namespace', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED, false)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS, undefined)
        assert.strictEqual(Object.hasOwn(config, 'DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED'), false)
        assert.strictEqual(Object.hasOwn(config, 'DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS'), false)
      })
      for (const [value, expected] of [['true', true], ['false', false], ['invalid', false]]) {
        it(`should parse DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED=${value}`, () => {
          process.env.DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED = value
          const config = getConfig(options)
          assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED, expected)
        })
      }
      for (const [value, parsed, expected] of [
        ['1, 2,3,4,20', ['1', '2', '3', '4', '20'], [1, 2, 3, 4, 20]],
        ['', [], null],
        ['1,invalid,3', ['1', 'invalid', '3'], null],
      ]) {
        it(`should parse DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS=${JSON.stringify(value)}`, () => {
          process.env.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS = value
          const config = getConfig(options)
          // Preserve positions until ATR validates the complete list.
          assert.deepStrictEqual(config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS, parsed)
          assert.deepStrictEqual(
            getDynamicAtrBuckets(config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS), expected
          )
        })
      }
      for (const [value, parsed] of [
        ['1,2,,3,4,5', ['1', '2', '', '3', '4', '5']],
        [',1,2,3,4,5', ['', '1', '2', '3', '4', '5']],
        ['1,2,3,4,5,', ['1', '2', '3', '4', '5', '']],
        ['1,2, ,3,4,5', ['1', '2', '', '3', '4', '5']],
        [',,,,,', ['', '', '', '', '', '']],
      ]) {
        it(`should reject empty dynamic ATR bucket entries in ${JSON.stringify(value)}`, () => {
          process.env.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS = value
          const config = getConfig(options)
          assert.deepStrictEqual(config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS, parsed)
          assert.strictEqual(getDynamicAtrBuckets(config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS), null)
        })
      }
      it('should enable flaky test retries by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_FLAKY_RETRY_ENABLED, true)
      })
      it('should disable flaky test retries if DD_CIVISIBILITY_FLAKY_RETRY_ENABLED is false', () => {
        process.env.DD_CIVISIBILITY_FLAKY_RETRY_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_FLAKY_RETRY_ENABLED, false)
      })
      it('should enable test failure screenshots by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_FAILURE_SCREENSHOTS_ENABLED, true)
      })
      it('should enable test failure screenshots if DD_TEST_FAILURE_SCREENSHOTS_ENABLED is true', () => {
        process.env.DD_TEST_FAILURE_SCREENSHOTS_ENABLED = 'true'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_FAILURE_SCREENSHOTS_ENABLED, true)
      })
      it('should disable test failure screenshots if DD_TEST_FAILURE_SCREENSHOTS_ENABLED is false', () => {
        process.env.DD_TEST_FAILURE_SCREENSHOTS_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_FAILURE_SCREENSHOTS_ENABLED, false)
      })
      it('should enable test failure videos by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_FAILURE_VIDEOS_ENABLED, true)
      })
      it('should enable test failure videos if DD_TEST_FAILURE_VIDEOS_ENABLED is true', () => {
        process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = 'true'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_FAILURE_VIDEOS_ENABLED, true)
      })
      it('should disable test failure videos if DD_TEST_FAILURE_VIDEOS_ENABLED is false', () => {
        process.env.DD_TEST_FAILURE_VIDEOS_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_FAILURE_VIDEOS_ENABLED, false)
      })
      it('should leave the Test Management report setting unset by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_MANAGEMENT_REPORT_ENABLED, undefined)
      })
      it('should disable the Test Management report from the environment', () => {
        process.env.DD_TEST_MANAGEMENT_REPORT_ENABLED = 'false'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_MANAGEMENT_REPORT_ENABLED, false)
      })
      it('should read DD_CIVISIBILITY_FLAKY_RETRY_COUNT if present', () => {
        process.env.DD_CIVISIBILITY_FLAKY_RETRY_COUNT = '4'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_FLAKY_RETRY_COUNT, 4)
      })
      it('should default DD_CIVISIBILITY_FLAKY_RETRY_COUNT to 5', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_FLAKY_RETRY_COUNT, 5)
      })
      it('should round non integer values of DD_CIVISIBILITY_FLAKY_RETRY_COUNT', () => {
        process.env.DD_CIVISIBILITY_FLAKY_RETRY_COUNT = '4.1'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_FLAKY_RETRY_COUNT, 4)
      })
      it('should set the default to DD_CIVISIBILITY_FLAKY_RETRY_COUNT if it is not a number', () => {
        process.env.DD_CIVISIBILITY_FLAKY_RETRY_COUNT = 'a'
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_FLAKY_RETRY_COUNT, 5)
      })
      it('should set the session name if DD_TEST_SESSION_NAME is set', () => {
        process.env.DD_TEST_SESSION_NAME = 'my-test-session'
        const config = getConfig(options)
        assert.strictEqual(config.DD_TEST_SESSION_NAME, 'my-test-session')
      })
      it('should not enable agentless log submission by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, false)
      })
      it('should enable agentless log submission if DD_AGENTLESS_LOG_SUBMISSION_ENABLED is true', () => {
        process.env.DD_AGENTLESS_LOG_SUBMISSION_ENABLED = 'true'
        const config = getConfig(options)
        assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, true)
      })
      it('should set DD_TEST_FAILED_TEST_REPLAY_ENABLED by default', () => {
        const config = getConfig(options)
        assert.strictEqual(config.testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED, true)
      })
      it('should set DD_TEST_FAILED_TEST_REPLAY_ENABLED to false if DD_TEST_FAILED_TEST_REPLAY_ENABLED is false',
        () => {
          process.env.DD_TEST_FAILED_TEST_REPLAY_ENABLED = 'false'
          const config = getConfig(options)
          assert.strictEqual(config.testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED, false)
        })
    })
    context('ci visibility mode is not enabled', () => {
      it('should not activate intelligent test runner or git metadata upload', () => {
        process.env.DD_CIVISIBILITY_ITR_ENABLED = 'true'
        process.env.DD_CIVISIBILITY_GIT_UPLOAD_ENABLED = 'true'
        const config = getConfig(options)
        assertObjectContains(config, {
          isCiVisibility: false,
          testOptimization: {
            DD_CIVISIBILITY_ITR_ENABLED: true,
            DD_CIVISIBILITY_GIT_UPLOAD_ENABLED: true,
          },
        })
      })
    })

    it('should accept all values for DD_CIVISIBILITY_AUTO_INSTRUMENTATION_PROVIDER', () => {
      for (const provider of ['github', 'gitlab', 'circleci', 'jenkins']) {
        process.env.DD_CIVISIBILITY_AUTO_INSTRUMENTATION_PROVIDER = provider
        assert.strictEqual(getConfig(options).testOptimization.DD_CIVISIBILITY_AUTO_INSTRUMENTATION_PROVIDER, provider)
      }
    })
  })

  context('LLMObs prompts', () => {
    it('parses prompt cache and timeout environment values in seconds', () => {
      process.env.DD_LLMOBS_PROMPTS_CACHE_TTL_SECONDS = '12.5'
      process.env.DD_LLMOBS_PROMPTS_FILE_CACHE_ENABLED = 'true'
      process.env.DD_LLMOBS_PROMPTS_CACHE_DIR = '/tmp/prompts'
      process.env.DD_LLMOBS_PROMPTS_TIMEOUT_SECONDS = '2.5'

      const config = getConfig()

      assert.strictEqual(config.DD_LLMOBS_PROMPTS_CACHE_TTL, 12.5)
      assert.strictEqual(config.DD_LLMOBS_PROMPTS_FILE_CACHE_ENABLED, true)
      assert.strictEqual(config.DD_LLMOBS_PROMPTS_CACHE_DIR, '/tmp/prompts')
      assert.strictEqual(config.DD_LLMOBS_PROMPTS_TIMEOUT, 2.5)
    })

    it('uses the default for invalid prompt timeout values', () => {
      for (const value of ['-1', 'Infinity']) {
        process.env.DD_LLMOBS_PROMPTS_TIMEOUT_SECONDS = value
        assert.strictEqual(getConfig().DD_LLMOBS_PROMPTS_TIMEOUT, 5)
      }
    })
  })

  context('MCP distributed tracing', () => {
    it('enables propagation by default and reports its origin', () => {
      const config = getConfig()

      assert.strictEqual(config.mcp.DD_MCP_DISTRIBUTED_TRACING, true)
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [{
        name: 'DD_MCP_DISTRIBUTED_TRACING', value: true, origin: 'default',
      }])
    })

    for (const { value, expected } of [
      { value: 'true', expected: true },
      { value: '1', expected: true },
      { value: 'false', expected: false },
      { value: '0', expected: false },
    ]) {
      it(`parses DD_MCP_DISTRIBUTED_TRACING=${value} and reports the environment origin`, () => {
        process.env.DD_MCP_DISTRIBUTED_TRACING = value

        const config = getConfig()

        assert.strictEqual(config.mcp.DD_MCP_DISTRIBUTED_TRACING, expected)
        assertConfigUpdateContains(updateConfig.firstCall.args[0], [{
          name: 'DD_MCP_DISTRIBUTED_TRACING', value: expected, origin: 'env_var',
        }])
      })
    }
  })

  context('llmobs config', () => {
    it('should use canonical LLMObs names internally', () => {
      const config = getConfig({
        llmobs: {
          agentlessEnabled: true,
          mlApp: 'test-app',
          projectName: 'test-project',
          sampleRate: 0.5,
        },
      })

      assert.strictEqual(config.llmobs.DD_LLMOBS_AGENTLESS_ENABLED, true)
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, true)
      assert.strictEqual(config.llmobs.DD_LLMOBS_ML_APP, 'test-app')
      assert.strictEqual(config.llmobs.DD_LLMOBS_PROJECT_NAME, 'test-project')
      assert.strictEqual(config.llmobs.DD_LLMOBS_SAMPLE_RATE, 0.5)
      assert.strictEqual(Object.hasOwn(config.llmobs, 'agentlessEnabled'), false)
      assert.strictEqual(Object.hasOwn(config.llmobs, 'mlApp'), false)
      assert.strictEqual(Object.hasOwn(config.llmobs, 'projectName'), false)
      assert.strictEqual(Object.hasOwn(config.llmobs, 'sampleRate'), false)
    })

    it('should disable llmobs by default', () => {
      const config = getConfig()
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, false)

      // check origin computation
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
        name: 'DD_LLMOBS_ENABLED', value: false, origin: 'default',
      }])
    })

    it('should enable llmobs if DD_LLMOBS_ENABLED is set to true', () => {
      process.env.DD_LLMOBS_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, true)

      // check origin computation
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
        name: 'DD_LLMOBS_ENABLED', value: true, origin: 'env_var',
      }])
    })

    it('should disable llmobs if DD_LLMOBS_ENABLED is set to false', () => {
      process.env.DD_LLMOBS_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, false)

      // check origin computation
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
        name: 'DD_LLMOBS_ENABLED', value: false, origin: 'env_var',
      }])
    })

    it('should enable llmobs with options and DD_LLMOBS_ENABLED is not set', () => {
      const config = getConfig({ llmobs: { agentlessEnabled: true } })
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, true)

      // check origin computation
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
        name: 'DD_LLMOBS_ENABLED', value: true, origin: 'calculated',
      }])
    })

    it('should enable llmobs with an ML app and DD_LLMOBS_ENABLED is not set', () => {
      const config = getConfig({ llmobs: { mlApp: 'test-app' } })
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, true)

      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
        name: 'DD_LLMOBS_ENABLED', value: true, origin: 'calculated',
      }])
    })

    it('should configure the experiments project name from options and enable llmobs', () => {
      const config = getConfig({ llmobs: { projectName: 'experiments-project' } })
      assert.strictEqual(config.llmobs.DD_LLMOBS_PROJECT_NAME, 'experiments-project')
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, true)
    })

    context('DD_LLMOBS_PROJECT_NAME', () => {
      let savedEnv

      beforeEach(() => {
        savedEnv = process.env
        process.env.DD_LLMOBS_PROJECT_NAME = 'env-project'
      })

      afterEach(() => {
        process.env = savedEnv
      })

      it('should configure the experiments project name from the environment', () => {
        const config = getConfig()
        assert.strictEqual(config.llmobs.DD_LLMOBS_PROJECT_NAME, 'env-project')
        assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, true)

        assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
          name: 'DD_LLMOBS_PROJECT_NAME', value: 'env-project', origin: 'env_var',
        }])
      })
    })

    it('should have DD_LLMOBS_ENABLED take priority over options', () => {
      process.env.DD_LLMOBS_ENABLED = 'false'
      const config = getConfig({ llmobs: { agentlessEnabled: true } })
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, false)

      // check origin computation
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [{
        name: 'DD_LLMOBS_ENABLED', value: false, origin: 'env_var',
      }])
    })
  })

  context('DBM configuration', () => {
    afterEach(() => {
      delete process.env.DD_DBM_INJECT_SQL_BASEHASH
      delete process.env.DD_DBM_PROPAGATION_MODE
    })

    it('uses canonical internal names', () => {
      const { dbm } = getConfig()

      assert.deepStrictEqual(dbm, {
        DD_DBM_INJECT_SQL_BASEHASH: false,
        DD_DBM_PROPAGATION_MODE: 'disabled',
      })
      assert.strictEqual(Object.hasOwn(dbm, 'injectSqlBaseHash'), false)
    })

    it('maps environment variables to canonical internal names', () => {
      process.env.DD_DBM_INJECT_SQL_BASEHASH = 'true'
      process.env.DD_DBM_PROPAGATION_MODE = 'service'

      const config = getConfig()

      assert.deepStrictEqual(config.dbm, {
        DD_DBM_INJECT_SQL_BASEHASH: true,
        DD_DBM_PROPAGATION_MODE: 'service',
      })
      assert.strictEqual(config.getOrigin('dbm.DD_DBM_INJECT_SQL_BASEHASH'), 'env_var')
      assert.strictEqual(config.getOrigin('dbm.DD_DBM_PROPAGATION_MODE'), 'env_var')
    })

    it('keeps programmatic names as public aliases', () => {
      const config = getConfig({
        dbm: { injectSqlBaseHash: true },
        dbmPropagationMode: 'full',
      })

      assert.deepStrictEqual(config.dbm, {
        DD_DBM_INJECT_SQL_BASEHASH: true,
        DD_DBM_PROPAGATION_MODE: 'full',
      })
      assert.strictEqual(Object.hasOwn(config, 'dbmPropagationMode'), false)
    })
  })

  context('payload tagging', () => {
    let env

    const staticConfig = require('../../src/payload-tagging/config/aws.json')

    beforeEach(() => {
      env = process.env
    })

    afterEach(() => {
      process.env = env
    })

    it('defaults', () => {
      const taggingConfig = getConfig().cloudPayloadTagging
      assertObjectContains(taggingConfig, {
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: undefined,
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: undefined,
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 10,
      })
    })

    it('enabling requests with no additional filter', () => {
      process.env.DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING = 'all'
      const taggingConfig = getConfig().cloudPayloadTagging
      assertObjectContains(taggingConfig, {
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: [],
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: undefined,
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 10,
        rules: { aws: { dynamodb: { request: [], response: [], expand: [] } } },
      })
      const awsRules = taggingConfig.rules.aws
      for (const [serviceName, service] of Object.entries(awsRules)) {
        assert.deepStrictEqual(service.request, staticConfig[serviceName].request)
      }
    })

    it('enabling requests with an additional filter', () => {
      process.env.DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING = '$.foo.bar'
      const taggingConfig = getConfig().cloudPayloadTagging
      assertObjectContains(taggingConfig, {
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: ['$.foo.bar'],
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: undefined,
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 10,
      })
      const awsRules = taggingConfig.rules.aws
      for (const [, service] of Object.entries(awsRules)) {
        assertObjectContains(service, {
          request: ['$.foo.bar'],
        })
      }
    })

    it('enabling responses with no additional filter', () => {
      process.env.DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING = 'all'
      const taggingConfig = getConfig().cloudPayloadTagging
      assertObjectContains(taggingConfig, {
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: undefined,
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: [],
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 10,
        rules: { aws: { dynamodb: { request: [], response: [], expand: [] } } },
      })
      const awsRules = taggingConfig.rules.aws
      for (const [serviceName, service] of Object.entries(awsRules)) {
        assert.deepStrictEqual(service.response, staticConfig[serviceName].response)
      }
    })

    it('enabling responses with an additional filter', () => {
      process.env.DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING = '$.foo.bar'
      const taggingConfig = getConfig().cloudPayloadTagging
      assertObjectContains(taggingConfig, {
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: undefined,
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: ['$.foo.bar'],
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 10,
        rules: { aws: { dynamodb: { request: [], response: [], expand: [] } } },
      })
      const awsRules = taggingConfig.rules.aws
      for (const [, service] of Object.entries(awsRules)) {
        assertObjectContains(service, {
          response: ['$.foo.bar'],
        })
      }
    })

    it('overriding max depth', () => {
      process.env.DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING = 'all'
      process.env.DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING = 'all'
      process.env.DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH = '7'

      let { cloudPayloadTagging } = getConfig()
      assertObjectContains(cloudPayloadTagging, {
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 7,
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: [],
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: [],
        rules: { aws: { dynamodb: { request: [], response: [], expand: [] } } },
      })

      delete process.env.DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH

      ; ({ cloudPayloadTagging } = getConfig({ cloudPayloadTagging: { maxDepth: 7 } }))
      assertObjectContains(cloudPayloadTagging, {
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 7,
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: [],
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: [],
        rules: { aws: { dynamodb: { request: [], response: [], expand: [] } } },
      })
    })

    it('use default max depth if max depth is not a number', () => {
      process.env.DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH = 'abc'

      let { cloudPayloadTagging } = getConfig()
      assertObjectContains(cloudPayloadTagging, {
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 10,
      })

      delete process.env.DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH

      ; ({ cloudPayloadTagging } = getConfig({ cloudPayloadTagging: { maxDepth: NaN } }))
      assertObjectContains(cloudPayloadTagging, {
        DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 10,
        DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: undefined,
        DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: undefined,
      })
      assert.ok(
        !(Object.hasOwn(cloudPayloadTagging, 'rules')),
        `Available keys: ${inspect(Object.keys(cloudPayloadTagging))}`
      )
    })
  })

  context('standalone', () => {
    const itV6Standalone = DD_MAJOR < 6 ? it.skip : it

    it('should disable apm tracing with legacy DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED', () => {
      process.env.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = '1'

      const config = getConfig(undefined, { ddMajor: 5 })
      assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, false)
    })

    it('should disable apm tracing with legacy experimental.appsec.standalone.enabled option', () => {
      process.env.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = '0'

      const config = getConfig(
        { experimental: { appsec: { standalone: { enabled: true } } } },
        { ddMajor: 5 }
      )
      assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, false)
    })

    itV6Standalone('should ignore legacy DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED in v6', () => {
      process.env.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = '1'

      const config = getConfig()
      assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, true)
    })

    itV6Standalone('should ignore legacy experimental.appsec.standalone.enabled programmatic option in v6', () => {
      const config = getConfig({ experimental: { appsec: { standalone: { enabled: true } } } })
      assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, true)
    })

    it('should win DD_APM_TRACING_ENABLED', () => {
      process.env.DD_APM_TRACING_ENABLED = '1'
      process.env.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = 'true'

      const config = getConfig()
      assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, true)
    })

    it('should win apmTracingEnabled option', () => {
      process.env.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = 'true'

      const config = getConfig({
        apmTracingEnabled: false,
        ...DD_MAJOR < 6 && { experimental: { appsec: { standalone: { enabled: true } } } },
      })
      assert.strictEqual(config.tracing.DD_APM_TRACING_ENABLED, false)
    })

    it('should not affect stats', () => {
      process.env.DD_TRACE_STATS_COMPUTATION_ENABLED = 'true'

      const config = getConfig()
      assertObjectContains(config, {
        stats: {
          DD_TRACE_STATS_COMPUTATION_ENABLED: true,
        },
        tracing: {
          DD_APM_TRACING_ENABLED: true,
        },
      })

      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_TRACE_STATS_COMPUTATION_ENABLED', value: false, origin: 'default' },
        { name: 'DD_TRACE_STATS_COMPUTATION_ENABLED', value: true, origin: 'env_var' },
      ])
    })

    it('should disable stats', () => {
      process.env.DD_APM_TRACING_ENABLED = 'false'
      process.env.DD_TRACE_STATS_COMPUTATION_ENABLED = 'true'

      const config = getConfig()
      assertObjectContains(config, {
        stats: {
          DD_TRACE_STATS_COMPUTATION_ENABLED: false,
        },
        tracing: {
          DD_APM_TRACING_ENABLED: false,
        },
      })

      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_TRACE_STATS_COMPUTATION_ENABLED', value: false, origin: 'default' },
        { name: 'DD_TRACE_STATS_COMPUTATION_ENABLED', value: true, origin: 'env_var' },
        { name: 'DD_TRACE_STATS_COMPUTATION_ENABLED', value: false, origin: 'calculated' },
      ])
    })

    it('should disable stats if config property is used', () => {
      const config = getConfig({
        apmTracingEnabled: false,
      })
      assertObjectContains(config, {
        stats: {
          DD_TRACE_STATS_COMPUTATION_ENABLED: false,
        },
        tracing: {
          DD_APM_TRACING_ENABLED: false,
        },
      })
    })
  })

  context('library config', () => {
    // os.tmpdir() could return a falsy value on Windows, if process.env.TEMP or process.env.TMP are malformed.
    const baseTempDir = os.tmpdir() || 'C:\\Windows\\Temp'
    let env
    let tempDir
    let localConfigPath
    let fleetConfigPath

    beforeEach(() => {
      env = process.env
      tempDir = fs.mkdtempSync(path.join(baseTempDir, 'config-test-'))
      localConfigPath = path.join(tempDir, 'local.yaml')
      fleetConfigPath = path.join(tempDir, 'fleet.yaml')
      process.env.DD_TEST_LOCAL_CONFIG_PATH = localConfigPath
      process.env.DD_TEST_FLEET_CONFIG_PATH = fleetConfigPath
      getConfig()
    })

    afterEach(() => {
      process.env = env
      fs.rmSync(tempDir, { recursive: true })
    })

    it('should apply host wide config', () => {
      fs.writeFileSync(
        localConfigPath,
        `
apm_configuration_default:
  DD_RUNTIME_METRICS_ENABLED: 'true'
`)
      const config = getConfig()
      assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED, true)
    })

    it('should normalize stable site and OTLP protocol configuration', () => {
      fs.writeFileSync(
        localConfigPath,
        `
apm_configuration_default:
  DD_SITE: US3.DATADOGHQ.COM
  OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: HTTP/JSON
`)
      const config = getConfig()
      assert.strictEqual(config.agent.DD_SITE, 'us3.datadoghq.com')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL, 'http/json')
    })

    it('should apply service specific config', () => {
      fs.writeFileSync(
        localConfigPath,
        `
rules:
  - selectors:
    - origin: language
      matches:
        - nodejs
      operator: equals
    configuration:
      DD_SERVICE: my-service
`)
      const config = getConfig()
      assert.strictEqual(config.resource.DD_SERVICE, 'my-service')
    })

    it('should respect the priority sources', () => {
      // 1. Default
      const config1 = getConfig()
      assert.strictEqual(config1.resource.DD_SERVICE, 'node')

      // 2. Local stable > Default
      fs.writeFileSync(
        localConfigPath,
        `
rules:
  - selectors:
    - origin: language
      matches:
        - nodejs
      operator: equals
    configuration:
      DD_SERVICE: service_local_stable
`)
      const config2 = getConfig()
      assert.strictEqual(config2.resource.DD_SERVICE, 'service_local_stable')

      // 3. Env > Local stable > Default
      process.env.DD_SERVICE = 'service_env'
      const config3 = getConfig()
      assert.strictEqual(config3.resource.DD_SERVICE, 'service_env')

      // 4. Fleet Stable > Env > Local stable > Default
      fs.writeFileSync(
        fleetConfigPath,
        `
rules:
  - selectors:
    - origin: language
      matches:
        - nodejs
      operator: equals
    configuration:
      DD_SERVICE: service_fleet_stable
`)
      const config4 = getConfig()
      assert.strictEqual(config4.resource.DD_SERVICE, 'service_fleet_stable')

      // 5. Code > Fleet Stable > Env > Local stable > Default
      const config5 = getConfig({ service: 'service_code' })
      assert.strictEqual(config5.resource.DD_SERVICE, 'service_code')
    })

    it('should ignore unknown keys', () => {
      fs.writeFileSync(
        localConfigPath,
        `
apm_configuration_default:
  DD_RUNTIME_METRICS_ENABLED: 'true'
  DD_FOOBAR_ENABLED: baz
`)
      const stableConfig = new StableConfig()
      assert.strictEqual(stableConfig.warnings.length, 0)

      const config = getConfig()
      assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED, true)
    })

    it('should log a warning if the YAML files are malformed', () => {
      fs.writeFileSync(
        localConfigPath,
        `
    apm_configuration_default:
DD_RUNTIME_METRICS_ENABLED true
`)
      const stableConfig = new StableConfig()
      assert.strictEqual(stableConfig.warnings.length, 1)
    })

    it('should only load the WASM module if the stable config files exist', () => {
      const stableConfig1 = new StableConfig()
      assert.strictEqual(stableConfig1.wasm_loaded, false)

      fs.writeFileSync(
        localConfigPath,
        `
apm_configuration_default:
  DD_RUNTIME_METRICS_ENABLED: 'true'
`)
      const stableConfig2 = new StableConfig()
      assert.strictEqual(stableConfig2.wasm_loaded, true)
    })

    it('should not load the WASM module in a serverless environment', () => {
      fs.writeFileSync(
        localConfigPath,
        `
apm_configuration_default:
  DD_RUNTIME_METRICS_ENABLED: 'true'
`)

      process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-great-lambda-function'
      const stableConfig = getConfig()
      assert.deepStrictEqual(stableConfig.stableConfig, {
        fleetEntries: {},
        localEntries: {},
        warnings: undefined,
      })
    })

    it('should support all extended configs across product areas', () => {
      fs.writeFileSync(
        localConfigPath,
        `
apm_configuration_default:
  DD_TRACE_PROPAGATION_STYLE: "tracecontext"
  DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED: true

  DD_APPSEC_TRACE_RATE_LIMIT: '100'
  DD_APPSEC_MAX_STACK_TRACES: '2'
  DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP: "password|token"

  DD_IAST_REQUEST_SAMPLING: '50'
  DD_IAST_MAX_CONCURRENT_REQUESTS: '10'

  DD_TELEMETRY_HEARTBEAT_INTERVAL: '42'
  DD_TELEMETRY_METRICS_ENABLED: 'false'

  DD_LLMOBS_ML_APP: "my-llm-app"

  DD_PROFILING_EXPORTERS: "agent"

  DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE: "/tmp/probes"
`)
      const config = getConfig()

      // Tracing
      assert.strictEqual(config.traceId.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED, true)
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['tracecontext'])
      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT, ['tracecontext'])

      // Appsec
      assertObjectContains(config, {
        appsec: {
          DD_APPSEC_TRACE_RATE_LIMIT: 100,
          DD_APPSEC_MAX_STACK_TRACES: 2,
          DD_APPSEC_OBFUSCATION_PARAMETER_KEY_REGEXP: 'password|token',
        },
        iast: {
          DD_IAST_REQUEST_SAMPLING: 50,
          DD_IAST_MAX_CONCURRENT_REQUESTS: 10,
        },
        telemetry: {
          DD_TELEMETRY_HEARTBEAT_INTERVAL: 42000,
          DD_TELEMETRY_METRICS_ENABLED: false,
        },
        llmobs: {
          DD_LLMOBS_ML_APP: 'my-llm-app',
        },
        DD_PROFILING_EXPORTERS: ['agent'],
        profiling: {},
        dynamicInstrumentation: {
          DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE: '/tmp/probes',
        },
      })
    })

    // Regression test for fields that were previously set directly from environment variables
    // before they were supported by stable config as well.
    it('should support legacy direct-set fields through all stable config and env var sources', () => {
      // Test 1: Local stable config should work
      fs.writeFileSync(
        localConfigPath,
        `
apm_configuration_default:
  DD_API_KEY: "local-api-key"
  DD_APP_KEY: "local-app-key"
  DD_INSTRUMENTATION_INSTALL_ID: "local-install-id"
  DD_INSTRUMENTATION_INSTALL_TIME: "1234567890"
  DD_INSTRUMENTATION_INSTALL_TYPE: "local_install"
  DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: "all"
  DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: '5'
`)
      let config = getConfig()
      assertObjectContains(config, {
        DD_API_KEY: 'local-api-key',
        DD_APP_KEY: 'local-app-key',
        DD_INSTRUMENTATION_INSTALL_ID: 'local-install-id',
        DD_INSTRUMENTATION_INSTALL_TIME: '1234567890',
        DD_INSTRUMENTATION_INSTALL_TYPE: 'local_install',
        cloudPayloadTagging: {
          DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: [],
          DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 5,
        },
      })

      // Test 2: Env vars should take precedence over local stable config
      process.env.DD_API_KEY = 'env-api-key'
      process.env.DD_APP_KEY = 'env-app-key'
      process.env.DD_INSTRUMENTATION_INSTALL_ID = 'env-install-id'
      process.env.DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH = '7'
      config = getConfig()
      assertObjectContains(config, {
        DD_API_KEY: 'env-api-key',
        DD_APP_KEY: 'env-app-key',
        DD_INSTRUMENTATION_INSTALL_ID: 'env-install-id',
        cloudPayloadTagging: {
          DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 7,
        },
      })

      // Test 3: Fleet stable config should take precedence over env vars
      fs.writeFileSync(
        fleetConfigPath,
        `
rules:
  - selectors:
    - origin: language
      matches:
        - nodejs
      operator: equals
    configuration:
      DD_API_KEY: "fleet-api-key"
      DD_APP_KEY: "fleet-app-key"
      DD_INSTRUMENTATION_INSTALL_ID: "fleet-install-id"
      DD_INSTRUMENTATION_INSTALL_TIME: "9999999999"
      DD_INSTRUMENTATION_INSTALL_TYPE: "fleet_install"
      DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: ""
      DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: "all"
      DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: '15'
`)
      config = getConfig()
      assertObjectContains(config, {
        DD_API_KEY: 'fleet-api-key',
        DD_APP_KEY: 'fleet-app-key',
        DD_INSTRUMENTATION_INSTALL_ID: 'fleet-install-id',
        DD_INSTRUMENTATION_INSTALL_TIME: '9999999999',
        DD_INSTRUMENTATION_INSTALL_TYPE: 'fleet_install',
        cloudPayloadTagging: {
          DD_TRACE_CLOUD_REQUEST_PAYLOAD_TAGGING: undefined,
          DD_TRACE_CLOUD_RESPONSE_PAYLOAD_TAGGING: [],
          DD_TRACE_CLOUD_PAYLOAD_TAGGING_MAX_DEPTH: 15,
        },
      })
    })
  })

  context('resourceRenamingEnabled', () => {
    let originalResourceRenamingEnabled
    let originalAppsecEnabled

    beforeEach(() => {
      originalResourceRenamingEnabled = process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED
      originalAppsecEnabled = process.env.DD_APPSEC_ENABLED
      delete process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED
      delete process.env.DD_APPSEC_ENABLED
    })

    afterEach(() => {
      if (originalResourceRenamingEnabled !== undefined) {
        process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = originalResourceRenamingEnabled
      } else {
        delete process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED
      }
      if (originalAppsecEnabled !== undefined) {
        process.env.DD_APPSEC_ENABLED = originalAppsecEnabled
      } else {
        delete process.env.DD_APPSEC_ENABLED
      }
    })

    it('should be false by default', () => {
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should be enabled when DD_TRACE_RESOURCE_RENAMING_ENABLED is true', () => {
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should be disabled when DD_TRACE_RESOURCE_RENAMING_ENABLED is false', () => {
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should be enabled when appsec is enabled via env var', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should be enabled when appsec is enabled via options', () => {
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should prioritize DD_TRACE_RESOURCE_RENAMING_ENABLED over appsec setting', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should prioritize DD_TRACE_RESOURCE_RENAMING_ENABLED over appsec option', () => {
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'false'
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should enable when appsec is enabled via both env and options', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should remain false when appsec is disabled', () => {
      process.env.DD_APPSEC_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should remain false when appsec is disabled via options', () => {
      const config = getConfig({ appsec: { enabled: false } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })
  })

  context('DD_TRACE_OTEL_CTX_ENABLED', () => {
    let originalOtelCtxEnabled
    let originalAppsecEnabled

    beforeEach(() => {
      originalOtelCtxEnabled = process.env.DD_TRACE_OTEL_CTX_ENABLED
      originalAppsecEnabled = process.env.DD_APPSEC_ENABLED
      delete process.env.DD_TRACE_OTEL_CTX_ENABLED
      delete process.env.DD_APPSEC_ENABLED
    })

    afterEach(() => {
      if (originalOtelCtxEnabled !== undefined) {
        process.env.DD_TRACE_OTEL_CTX_ENABLED = originalOtelCtxEnabled
      } else {
        delete process.env.DD_TRACE_OTEL_CTX_ENABLED
      }
      if (originalAppsecEnabled !== undefined) {
        process.env.DD_APPSEC_ENABLED = originalAppsecEnabled
      } else {
        delete process.env.DD_APPSEC_ENABLED
      }
    })

    it('should be false by default', () => {
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, false)
      assert.strictEqual(config.getOrigin('DD_TRACE_OTEL_CTX_ENABLED'), 'default')
    })

    it('should be enabled when appsec is enabled via env var', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, true)
      assert.strictEqual(config.getOrigin('DD_TRACE_OTEL_CTX_ENABLED'), 'calculated')
    })

    it('should be enabled when appsec is enabled via options', () => {
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, true)
      assert.strictEqual(config.getOrigin('DD_TRACE_OTEL_CTX_ENABLED'), 'calculated')
    })

    it('should remain false when appsec is disabled', () => {
      process.env.DD_APPSEC_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, false)
    })

    it('should be enabled when DD_TRACE_OTEL_CTX_ENABLED is true without appsec', () => {
      process.env.DD_TRACE_OTEL_CTX_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, true)
      assert.strictEqual(config.getOrigin('DD_TRACE_OTEL_CTX_ENABLED'), 'env_var')
    })

    it('should prioritize DD_TRACE_OTEL_CTX_ENABLED=false over appsec setting', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      process.env.DD_TRACE_OTEL_CTX_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, false)
      assert.strictEqual(config.getOrigin('DD_TRACE_OTEL_CTX_ENABLED'), 'env_var')
    })

    it('should prioritize DD_TRACE_OTEL_CTX_ENABLED=false over appsec option', () => {
      process.env.DD_TRACE_OTEL_CTX_ENABLED = 'false'
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, false)
    })

    it('should remain false when appsec is enabled in a serverless function', () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-great-lambda-function'
      process.env.DD_APPSEC_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, false)
    })

    it('should be enabled in a serverless function when DD_TRACE_OTEL_CTX_ENABLED is true', () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-great-lambda-function'
      process.env.DD_TRACE_OTEL_CTX_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, true)
      assert.strictEqual(config.getOrigin('DD_TRACE_OTEL_CTX_ENABLED'), 'env_var')
    })

    it('should remain false when appsec is enabled on Vercel', () => {
      process.env.VERCEL = '1'
      process.env.VERCEL_PROJECT_ID = 'project-id'
      process.env.DD_APPSEC_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, false)
      assert.strictEqual(config.resource.DD_TAGS['vercel.project_id'], 'project-id')
    })

    it('should be enabled on Vercel when DD_TRACE_OTEL_CTX_ENABLED is true', () => {
      process.env.VERCEL = '1'
      process.env.DD_TRACE_OTEL_CTX_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_OTEL_CTX_ENABLED, true)
      assert.strictEqual(config.getOrigin('DD_TRACE_OTEL_CTX_ENABLED'), 'env_var')
    })
  })

  context('NX auto-detection', () => {
    it('should use NX_TASK_TARGET_PROJECT when DD_ENABLE_NX_SERVICE_NAME is true or 1', () => {
      process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'

      for (const ddIsNx of ['true', '1']) {
        process.env.DD_ENABLE_NX_SERVICE_NAME = ddIsNx

        const config = getConfig()

        assert.strictEqual(config.resource.DD_SERVICE, 'my-nx-project')
      }
    })

    it('should give DD_SERVICE precedence over NX_TASK_TARGET_PROJECT', () => {
      process.env.DD_ENABLE_NX_SERVICE_NAME = 'true'
      process.env.DD_SERVICE = 'explicit-service'
      process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'

      const config = getConfig()

      assert.strictEqual(config.resource.DD_SERVICE, 'explicit-service')
    })

    it('should use NX_TASK_TARGET_PROJECT by default in v6', () => {
      const cases = ['false', '0', undefined]

      for (const ddIsNx of cases) {
        if (ddIsNx === undefined) {
          delete process.env.DD_ENABLE_NX_SERVICE_NAME
        } else {
          process.env.DD_ENABLE_NX_SERVICE_NAME = ddIsNx
        }

        process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'
        pkg.name = 'default-service'

        const config = getConfig(undefined, { ddMajor: 6 })

        assert.strictEqual(config.resource.DD_SERVICE, 'my-nx-project')
      }
    })

    it('should not use NX_TASK_TARGET_PROJECT when DD_ENABLE_NX_SERVICE_NAME is falsy in v5', () => {
      const cases = ['false', '0', undefined]

      for (const ddIsNx of cases) {
        if (ddIsNx === undefined) {
          delete process.env.DD_ENABLE_NX_SERVICE_NAME
        } else {
          process.env.DD_ENABLE_NX_SERVICE_NAME = ddIsNx
        }

        process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'
        pkg.name = 'default-service'

        const config = getConfig(undefined, { ddMajor: 5 })

        assert.strictEqual(config.resource.DD_SERVICE, 'default-service')
        assert.notStrictEqual(config.resource.DD_SERVICE, 'my-nx-project')
      }
    })

    it('should fallback to default when NX_TASK_TARGET_PROJECT is empty or not set', () => {
      const cases = ['', undefined]

      for (const nxTaskTargetProject of cases) {
        process.env.DD_ENABLE_NX_SERVICE_NAME = 'true'

        if (nxTaskTargetProject === undefined) {
          delete process.env.NX_TASK_TARGET_PROJECT
        } else {
          process.env.NX_TASK_TARGET_PROJECT = nxTaskTargetProject
        }

        pkg.name = 'default-service'

        const config = getConfig()

        assert.strictEqual(config.resource.DD_SERVICE, 'default-service')
      }
    })

    it('should fall back to "node" when NX_TASK_TARGET_PROJECT normalizes to empty', () => {
      process.env.DD_ENABLE_NX_SERVICE_NAME = 'true'
      process.env.NX_TASK_TARGET_PROJECT = '@@@'
      pkg.name = 'default-service'

      const config = getConfig()

      assert.strictEqual(config.resource.DD_SERVICE, 'node')
    })

    it('should warn about v6 behavior change in v5 when NX_TASK_TARGET_PROJECT is set without explicit config', () => {
      process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'
      delete process.env.DD_ENABLE_NX_SERVICE_NAME
      delete process.env.DD_SERVICE
      pkg.name = 'default-service'

      getConfig(undefined, { ddMajor: 5 })

      assert.strictEqual(log.warn.called, true)
      const warningMessage = log.warn.args[0][0]
      assert.match(warningMessage, /NX_TASK_TARGET_PROJECT is set but no service name was configured/)
      assert.match(warningMessage, /In v6, NX_TASK_TARGET_PROJECT will be used as the default service name/)
      assert.match(warningMessage, /Set DD_ENABLE_NX_SERVICE_NAME=true to opt-in/)
    })

    it('should not warn in v6 when NX_TASK_TARGET_PROJECT is set without explicit config', () => {
      process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'
      delete process.env.DD_ENABLE_NX_SERVICE_NAME
      delete process.env.DD_SERVICE
      pkg.name = 'default-service'

      const config = getConfig(undefined, { ddMajor: 6 })

      assert.strictEqual(config.resource.DD_SERVICE, 'my-nx-project')
      assert.strictEqual(log.warn.called, false)
    })

    it('should not warn when DD_ENABLE_NX_SERVICE_NAME is explicitly set', () => {
      process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'
      process.env.DD_ENABLE_NX_SERVICE_NAME = 'true'
      delete process.env.DD_SERVICE
      pkg.name = 'default-service'

      getConfig()

      assert.strictEqual(log.warn.called, false)
    })

    it('should not warn when a service name is explicitly configured', () => {
      process.env.NX_TASK_TARGET_PROJECT = 'my-nx-project'
      process.env.DD_SERVICE = 'explicit-service'
      delete process.env.DD_ENABLE_NX_SERVICE_NAME

      getConfig()

      assert.strictEqual(log.warn.called, false)
    })
  })

  context('resourceRenamingEnabled', () => {
    let originalResourceRenamingEnabled
    let originalAppsecEnabled

    beforeEach(() => {
      originalResourceRenamingEnabled = process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED
      originalAppsecEnabled = process.env.DD_APPSEC_ENABLED
      delete process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED
      delete process.env.DD_APPSEC_ENABLED
    })

    afterEach(() => {
      if (originalResourceRenamingEnabled !== undefined) {
        process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = originalResourceRenamingEnabled
      } else {
        delete process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED
      }
      if (originalAppsecEnabled !== undefined) {
        process.env.DD_APPSEC_ENABLED = originalAppsecEnabled
      } else {
        delete process.env.DD_APPSEC_ENABLED
      }
    })

    it('should be false by default', () => {
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should be enabled when DD_TRACE_RESOURCE_RENAMING_ENABLED is true', () => {
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should be disabled when DD_TRACE_RESOURCE_RENAMING_ENABLED is false', () => {
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should be enabled when appsec is enabled via env var', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should be enabled when appsec is enabled via options', () => {
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should prioritize DD_TRACE_RESOURCE_RENAMING_ENABLED over appsec setting', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should prioritize DD_TRACE_RESOURCE_RENAMING_ENABLED over appsec option', () => {
      process.env.DD_TRACE_RESOURCE_RENAMING_ENABLED = 'false'
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should enable when appsec is enabled via both env and options', () => {
      process.env.DD_APPSEC_ENABLED = 'true'
      const config = getConfig({ appsec: { enabled: true } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, true)
    })

    it('should remain false when appsec is disabled', () => {
      process.env.DD_APPSEC_ENABLED = 'false'
      const config = getConfig()
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })

    it('should remain false when appsec is disabled via options', () => {
      const config = getConfig({ appsec: { enabled: false } })
      assert.strictEqual(config.DD_TRACE_RESOURCE_RENAMING_ENABLED, false)
    })
  })

  context('getOrigin', () => {
    let originalAppsecEnabled

    beforeEach(() => {
      originalAppsecEnabled = process.env.DD_APPSEC_ENABLED
    })

    afterEach(() => {
      process.env.DD_APPSEC_ENABLED = originalAppsecEnabled
    })

    it('should return default value', () => {
      const config = getConfig()

      assert.strictEqual(config.getOrigin('appsec.DD_APPSEC_ENABLED'), 'default')
    })

    it('should return env_var', () => {
      process.env.DD_APPSEC_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.getOrigin('appsec.DD_APPSEC_ENABLED'), 'env_var')
    })

    it('should return code', () => {
      const config = getConfig({
        appsec: true,
      })

      assert.strictEqual(config.getOrigin('appsec.DD_APPSEC_ENABLED'), 'code')
    })
  })

  describe('setRemoteConfig', () => {
    it('should preserve remote configuration that overrides a calculated fallback', () => {
      process.env.OTEL_PROPAGATORS = 'b3'
      const config = getConfig(undefined, { ddMajor: 5 })

      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['b3'])
      assert.strictEqual(config.getOrigin('propagation.DD_TRACE_PROPAGATION_STYLE_INJECT'), 'calculated')

      config.setRemoteConfig({ DD_TRACE_PROPAGATION_STYLE_INJECT: 'b3' })

      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['b3'])
      assert.strictEqual(config.getOrigin('propagation.DD_TRACE_PROPAGATION_STYLE_INJECT'), 'remote_config')

      config.setRemoteConfig(null)

      assert.deepStrictEqual(config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT, ['b3'])
      assert.strictEqual(config.getOrigin('propagation.DD_TRACE_PROPAGATION_STYLE_INJECT'), 'calculated')
    })

    it('should resolve deprecated AppSec env configs to canonical Remote Config fields', () => {
      const config = getConfig()

      updateConfig.resetHistory()
      config.setRemoteConfig({ DD_APPSEC_COLLECT_ALL_HEADERS: 'true' })

      assert.strictEqual(config.appsec.DD_APPSEC_COLLECT_ALL_HEADERS, true)
      assert.strictEqual(config.getOrigin('appsec.DD_APPSEC_COLLECT_ALL_HEADERS'), 'remote_config')
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_APPSEC_COLLECT_ALL_HEADERS', value: true, origin: 'remote_config' },
      ])

      updateConfig.resetHistory()
      config.setRemoteConfig({ DD_APPSEC_COLLECT_ALL_HEADERS: 'false' })

      assert.strictEqual(config.appsec.DD_APPSEC_COLLECT_ALL_HEADERS, false)
      assert.strictEqual(config.getOrigin('appsec.DD_APPSEC_COLLECT_ALL_HEADERS'), 'remote_config')

      config.setRemoteConfig({ DD_APPSEC_COLLECT_ALL_HEADERS: 'true' })
      updateConfig.resetHistory()
      config.setRemoteConfig(null)

      assert.strictEqual(config.appsec.DD_APPSEC_COLLECT_ALL_HEADERS, false)
      assert.strictEqual(config.getOrigin('appsec.DD_APPSEC_COLLECT_ALL_HEADERS'), 'default')
      assertConfigUpdateContains(updateConfig.firstCall.args[0], [
        { name: 'DD_APPSEC_COLLECT_ALL_HEADERS', value: false, origin: 'default' },
      ])
    })

    describe('DD_DATA_STREAMS_ENABLED', () => {
      const envValues = [undefined, 'true', 'false']
      const rcValues = [undefined, 'true', 'false']

      for (const envValue of envValues) {
        for (const rcValue of rcValues) {
          const expected = rcValue === undefined ? envValue === 'true' : rcValue === 'true'

          it(`should resolve dsmEnabled to ${expected} with env ${envValue} and remote config ${rcValue}`, () => {
            if (envValue !== undefined) process.env.DD_DATA_STREAMS_ENABLED = envValue
            const config = getConfig()

            config.setRemoteConfig(rcValue === undefined ? {} : { DD_DATA_STREAMS_ENABLED: rcValue })

            assert.strictEqual(config.dataStreams.DD_DATA_STREAMS_ENABLED, expected)
            assert.strictEqual(
              config.getOrigin('dataStreams.DD_DATA_STREAMS_ENABLED'),
              rcValue === undefined ? (envValue === undefined ? 'default' : 'env_var') : 'remote_config'
            )
          })

          it(`should fall back to env ${envValue} when remote config ${rcValue} is removed`, () => {
            if (envValue !== undefined) process.env.DD_DATA_STREAMS_ENABLED = envValue
            const config = getConfig()

            if (rcValue !== undefined) config.setRemoteConfig({ DD_DATA_STREAMS_ENABLED: rcValue })
            config.setRemoteConfig(null)

            assert.strictEqual(config.dataStreams.DD_DATA_STREAMS_ENABLED, envValue === 'true')
          })
        }
      }

      it('should keep dsmEnabled false in agentless mode even when remote config enables it', () => {
        process.env.DD_AGENTLESS_ENABLED = 'true'
        process.env.DD_API_KEY = 'api-key'
        const config = getConfig()

        config.setRemoteConfig({ DD_DATA_STREAMS_ENABLED: 'true' })

        assert.strictEqual(config.dataStreams.DD_DATA_STREAMS_ENABLED, false)
      })
    })

    it('should resolve env-var-keyed configs via configurationsTable', () => {
      const config = getConfig()
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
      config.setRemoteConfig({ DD_TRACE_SAMPLE_RATE: '0.5' })
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)
    })

    it('should resolve a boolean env-var-keyed config', () => {
      const config = getConfig({ tracing: true })
      assert.strictEqual(config.DD_TRACE_ENABLED, true)
      config.setRemoteConfig({ DD_TRACE_ENABLED: 'false' })
      assert.strictEqual(config.DD_TRACE_ENABLED, false)
    })

    it('should resolve a structured (JSON) env-var-keyed config', () => {
      const config = getConfig()
      assert.deepStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES, [])
      config.setRemoteConfig({ DD_TRACE_SAMPLING_RULES: '[{"sample_rate":0.5}]' })
      assert.deepStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES, [{ sampleRate: 0.5 }])
    })

    it('should silently ignore keys this tracer version does not recognize', () => {
      const config = getConfig()
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
      config.setRemoteConfig({
        DD_TRACE_SAMPLE_RATE: '0.5',
        DD_SOME_FUTURE_UNRECOGNIZED_SETTING: 'value',
      })
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)
    })

    it('should clamp a sample rate outside the 0-1 range', () => {
      const config = getConfig()
      config.setRemoteConfig({ DD_TRACE_SAMPLE_RATE: '1.5' })
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 1)
    })

    it('should ignore an invalid sample rate and fall back to the previous source', () => {
      const config = getConfig({ sampleRate: 0.5 })
      config.setRemoteConfig({ DD_TRACE_SAMPLE_RATE: 'not-a-number' })
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)
      assert.strictEqual(config.getOrigin('sampling.DD_TRACE_SAMPLE_RATE'), 'code')
    })

    it('should resolve dynamic instrumentation enablement to a nested property', () => {
      const config = getConfig()
      assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
      config.setRemoteConfig({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' })
      assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, true)
    })

    it('should resolve code origin for spans enablement to a nested property', () => {
      const config = getConfig()
      assert.strictEqual(config.tracing.DD_CODE_ORIGIN_FOR_SPANS_ENABLED, true)
      config.setRemoteConfig({ DD_CODE_ORIGIN_FOR_SPANS_ENABLED: 'false' })
      assert.strictEqual(config.tracing.DD_CODE_ORIGIN_FOR_SPANS_ENABLED, false)
    })

    it('should resolve logs injection enablement', () => {
      const config = getConfig()
      assert.strictEqual(config.tracing.DD_LOGS_INJECTION, true)
      config.setRemoteConfig({ DD_LOGS_INJECTION: 'false' })
      assert.strictEqual(config.tracing.DD_LOGS_INJECTION, false)
    })

    it('should resolve a comma-separated array env-var-keyed config, stripping colon whitespace', () => {
      const config = getConfig({ headerTags: ['foo:bar'] })
      config.setRemoteConfig({ DD_TRACE_HEADER_TAGS: 'x-custom-header : custom.tag,x-other-header' })
      assert.deepStrictEqual(config.tracing.DD_TRACE_HEADER_TAGS, [
        // TODO: There's an unrelated bug in the tracer resulting in headerTags not being merged.
        // 'foo:bar',
        'x-custom-header:custom.tag',
        'x-other-header',
      ])
    })

    it('should resolve a map env-var-keyed config', () => {
      const config = getConfig({ tags: { foo: 'bar' } })
      config.setRemoteConfig({ DD_TAGS: 'team:backend,region:us' })
      assertObjectContains(config.resource.DD_TAGS, {
        // TODO: There's an unrelated bug in the tracer resulting in tags not being merged.
        // foo: 'bar',
        team: 'backend',
        region: 'us',
      })
    })

    it('should keep runtime-id stable after remote configuration updates tags', () => {
      const config = getConfig()
      const runtimeId = config.resource.DD_TAGS['runtime-id']
      config.setRemoteConfig({ DD_TAGS: 'team:backend' })
      assert.strictEqual(config.resource.DD_TAGS['runtime-id'], runtimeId)
    })

    it('should clear RC fields when called with null', () => {
      const config = getConfig({ logInjection: true, sampleRate: 0.5 })

      assertObjectContains(config, {
        DD_TRACE_ENABLED: true,
        tracing: { DD_LOGS_INJECTION: true },
        sampling: { DD_TRACE_SAMPLE_RATE: 0.5 },
      })

      config.setRemoteConfig({ DD_TRACE_ENABLED: 'false' })

      assertObjectContains(config, {
        DD_TRACE_ENABLED: false,
        tracing: { DD_LOGS_INJECTION: true },
        sampling: { DD_TRACE_SAMPLE_RATE: 0.5 },
      })

      config.setRemoteConfig(null)

      assertObjectContains(config, {
        DD_TRACE_ENABLED: true,
        tracing: { DD_LOGS_INJECTION: true },
        sampling: { DD_TRACE_SAMPLE_RATE: 0.5 },
      })
    })
  })

  describe('config update channel', () => {
    let subscriber
    let configUpdateChannel

    beforeEach(() => {
      configUpdateChannel = dc.channel('datadog:config:update')
      subscriber = sinon.spy()
      configUpdateChannel.subscribe(subscriber)
    })

    afterEach(() => {
      configUpdateChannel.unsubscribe(subscriber)
    })

    it('publishes the config on setRemoteConfig', () => {
      const config = getConfig()
      config.setRemoteConfig({ DD_TRACE_SAMPLE_RATE: '0.5' })
      sinon.assert.calledOnce(subscriber)
      assert.strictEqual(subscriber.firstCall.args[0], config)
    })
  })

  describe('remote config application', () => {
    it('should restore tracked origins when an individual RC option falls back to code', () => {
      const config = getConfig({ sampleRate: 0.5, logInjection: true })

      updateConfig.resetHistory()

      config.setRemoteConfig({
        DD_TRACE_SAMPLE_RATE: '0.8',
        DD_LOGS_INJECTION: 'false',
      })

      assert.strictEqual(config.getOrigin('sampling.DD_TRACE_SAMPLE_RATE'), 'remote_config')
      assert.strictEqual(config.getOrigin('tracing.DD_LOGS_INJECTION'), 'remote_config')

      config.setRemoteConfig({
        DD_LOGS_INJECTION: 'false',
      })

      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)
      assert.strictEqual(config.getOrigin('sampling.DD_TRACE_SAMPLE_RATE'), 'code')
      assert.strictEqual(config.getOrigin('tracing.DD_LOGS_INJECTION'), 'remote_config')
    })

    it('should update telemetry when an individual RC option falls back to a previous source', () => {
      const config = getConfig({ sampleRate: 0.5, logInjection: true })

      updateConfig.resetHistory()

      config.setRemoteConfig({
        DD_TRACE_SAMPLE_RATE: '0.8',
        DD_LOGS_INJECTION: 'false',
      })
      config.setRemoteConfig({
        DD_LOGS_INJECTION: 'false',
      })

      sinon.assert.calledTwice(updateConfig)

      const telemetry = updateConfig.getCall(1).args[0]

      assertObjectContains(telemetry.sort((a, b) => a.seq_id - b.seq_id), [
        { name: 'DD_TRACE_SAMPLE_RATE', value: 0.8, origin: 'remote_config' },
        { name: 'DD_TRACE_SAMPLE_RATE', value: 0.5, origin: 'code' },
        { name: 'DD_LOGS_INJECTION', value: true, origin: 'code' },
        { name: 'DD_LOGS_INJECTION', value: false, origin: 'remote_config' },
      ])
    })

    it('should restore default origins when an individual RC option falls back to defaults', () => {
      const config = getConfig()

      updateConfig.resetHistory()

      config.setRemoteConfig({
        DD_TRACE_ENABLED: 'false',
        DD_TRACE_SAMPLE_RATE: '0.8',
      })

      assert.strictEqual(config.getOrigin('DD_TRACE_ENABLED'), 'remote_config')
      assert.strictEqual(config.getOrigin('sampling.DD_TRACE_SAMPLE_RATE'), 'remote_config')

      config.setRemoteConfig({
        DD_TRACE_SAMPLE_RATE: '0.8',
      })

      assert.strictEqual(config.DD_TRACE_ENABLED, true)
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.8)
      assert.strictEqual(config.getOrigin('DD_TRACE_ENABLED'), 'default')
      assert.strictEqual(config.getOrigin('sampling.DD_TRACE_SAMPLE_RATE'), 'remote_config')
    })

    it('should update telemetry when an individual RC option falls back to defaults', () => {
      const config = getConfig()

      updateConfig.resetHistory()

      config.setRemoteConfig({
        DD_TRACE_ENABLED: 'false',
        DD_TRACE_SAMPLE_RATE: '0.1',
      })
      config.setRemoteConfig({
        DD_TRACE_SAMPLE_RATE: '0.8',
      })

      sinon.assert.calledTwice(updateConfig)

      const telemetry = updateConfig.getCall(1).args[0]

      assertObjectContains(telemetry.sort((a, b) => a.seq_id - b.seq_id), [
        { name: 'DD_TRACE_ENABLED', value: false, origin: 'remote_config' },
        { name: 'DD_TRACE_ENABLED', value: true, origin: 'default' },
        { name: 'DD_TRACE_SAMPLE_RATE', value: null, origin: 'default' },
        { name: 'DD_TRACE_SAMPLE_RATE', value: 0.8, origin: 'remote_config' },
      ])
    })

    it('should replace all RC fields with each update', () => {
      const config = getConfig()

      assertObjectContains(config, {
        DD_TRACE_ENABLED: true,
        tracing: { DD_LOGS_INJECTION: true },
      })

      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)

      config.setRemoteConfig({
        DD_TRACE_ENABLED: 'true',
        DD_LOGS_INJECTION: 'false',
        DD_TRACE_SAMPLE_RATE: '0.8',
      })

      assertObjectContains(config, {
        DD_TRACE_ENABLED: true,
        tracing: { DD_LOGS_INJECTION: false },
        sampling: { DD_TRACE_SAMPLE_RATE: 0.8 },
      })

      config.setRemoteConfig({
        DD_TRACE_ENABLED: 'false',
      })

      assertObjectContains(config, {
        DD_TRACE_ENABLED: false,
        tracing: { DD_LOGS_INJECTION: true },
      })
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
    })
  })

  context('agentless mode', () => {
    it('should not enable agentless exporter by default', () => {
      const config = getConfig()
      assert.notStrictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'agentless')
    })

    it('should preserve the exporter configuration without enabling global agentless mode', () => {
      process.env.DD_LLMOBS_ENABLED = 'true'
      process.env.DD_LLMOBS_AGENTLESS_ENABLED = 'true'
      process.env.DD_API_KEY = 'api-key'

      const config = getConfig()

      assert.strictEqual(config.DD_AGENTLESS_ENABLED, false)
      assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, '')
      assert.strictEqual(config.agent.DD_TRACE_AGENT_PROTOCOL_VERSION, '0.4')
    })

    it('should preserve the default exporter configuration when LLMObs is enabled', () => {
      process.env.DD_LLMOBS_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, '')
    })

    for (const name of ['DD_AGENTLESS_ENABLED', '_DD_APM_TRACING_AGENTLESS_ENABLED']) {
      it(`should retain the agentless exporter selected by ${name} with LLMObs enabled`, () => {
        process.env[name] = 'true'
        process.env.DD_LLMOBS_ENABLED = 'true'
        process.env.DD_API_KEY = 'api-key'

        const config = getConfig()

        assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'agentless')
      })
    }

    for (const exporter of ['agent', 'agentless', 'electron', 'log']) {
      it(`should preserve an explicitly configured ${exporter} exporter when LLMObs is enabled`, () => {
        process.env.DD_LLMOBS_ENABLED = 'true'

        const config = getConfig({ experimental: { exporter } })

        assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, exporter)
      })
    }

    it('should preserve the OTLP trace exporter when LLMObs is enabled', () => {
      process.env.DD_LLMOBS_ENABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'otlp'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      assert.notStrictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'llmobs')
    })

    it('should not enable agentless APM when LLMObs is explicitly disabled', () => {
      process.env.DD_LLMOBS_ENABLED = 'false'
      process.env.DD_LLMOBS_AGENTLESS_ENABLED = 'true'

      const config = getConfig()

      assert.notStrictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'agentless')
    })

    it('should use protocol v0.4 for LLMObs meta_struct delivery', () => {
      process.env.DD_LLMOBS_ENABLED = 'true'
      process.env.DD_TRACE_AGENT_PROTOCOL_VERSION = '0.5'

      const config = getConfig()

      assert.strictEqual(config.agent.DD_TRACE_AGENT_PROTOCOL_VERSION, '0.4')
    })

    it('should configure all supported features for agentless mode', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_API_KEY = 'api-key'
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'
      process.env.DD_REMOTE_CONFIGURATION_ENABLED = 'true'
      process.env.DD_RUNTIME_METRICS_ENABLED = 'true'
      process.env.DD_DATA_STREAMS_ENABLED = 'true'
      process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'
      process.env.DD_CRASHTRACKING_ENABLED = 'true'
      process.env.DD_PROFILING_ENABLED = 'true'
      process.env.DD_PROFILING_EXPORTERS = 'agent'
      process.env.DD_LOGS_OTEL_ENABLED = 'true'
      process.env.DD_METRICS_OTEL_ENABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      process.env.OTEL_TRACES_SPAN_METRICS_ENABLED = 'true'
      const config = getConfig()

      assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'agentless')
      assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, false)
      assert.strictEqual(config.testOptimization.DD_CIVISIBILITY_AGENTLESS_ENABLED, true)
      assert.strictEqual(config.llmobs.DD_LLMOBS_AGENTLESS_ENABLED, true)
      assert.strictEqual(config.llmobs.DD_LLMOBS_ENABLED, false)
      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE, 'agentless')
      assert.strictEqual(config.remoteConfig.DD_REMOTE_CONFIGURATION_ENABLED, true)
      assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_ENABLED, false)
      assert.strictEqual(config.dataStreams.DD_DATA_STREAMS_ENABLED, false)
      assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, true)
      assert.strictEqual(config.DD_CRASHTRACKING_ENABLED, true)
      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, true)
      assert.strictEqual(config.DD_METRICS_OTEL_ENABLED, true)
      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, true)
      assert.strictEqual(config.tracing.DD_LOGS_INJECTION, true)
      assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, true)
      assert.deepStrictEqual(config.DD_PROFILING_EXPORTERS, [])
      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'false')
    })

    it('should keep profiling enabled in agentless mode when profiles are sent as OTLP', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_API_KEY = 'agentless-api-key'
      process.env.DD_PROFILING_ENABLED = 'true'
      process.env.DD_PROFILING_EXPORTERS = 'agent'
      process.env.OTEL_PROFILES_EXPORTER = 'otlp'
      const config = getConfig()

      // The agent destination becomes the agentless OTLP profiles endpoint
      assert.deepStrictEqual(config.DD_PROFILING_EXPORTERS, ['agent'])
      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'true')
    })

    it('should explain why it disables explicitly enabled profiling without another destination', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_API_KEY = 'agentless-api-key'
      process.env.DD_PROFILING_ENABLED = 'true'
      const config = getConfig()

      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'false')
      sinon.assert.calledOnceWithExactly(
        logWriter.warn,
        'DATADOG TRACER DIAGNOSTIC - Profiling is disabled, because agentless mode has no agent to send profiles ' +
          'to, and DD_PROFILING_EXPORTERS lists no other destination.'
      )
    })

    it('should keep profiling enabled in agentless mode with the file destination', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_API_KEY = 'agentless-api-key'
      process.env.DD_PROFILING_ENABLED = 'true'
      process.env.DD_PROFILING_EXPORTERS = 'agent,file'
      const config = getConfig()

      assert.deepStrictEqual(config.DD_PROFILING_EXPORTERS, ['file'])
      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'true')
    })

    it('should preserve an explicit trace sample rate', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_TRACE_SAMPLE_RATE = '0.5'

      const config = getConfig()

      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)
    })

    it('should preserve an explicit OTel trace sampler', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'otlp'
      process.env.OTEL_TRACES_SAMPLER = 'traceidratio'
      process.env.OTEL_TRACES_SAMPLER_ARG = '0.25'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.25)
    })

    it('should retain native sampling when agentless overrides the OTLP trace exporter', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.OTEL_TRACES_EXPORTER = 'otlp'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, undefined)
    })

    it('should preserve explicit OTel span metrics', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.OTEL_TRACES_SPAN_METRICS_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.OTEL_TRACES_SPAN_METRICS_ENABLED, true)
      assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, true)
    })

    it('should enable direct log submission when no log transport is configured', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, true)
      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, false)
    })

    it('should preserve explicit OTel logs instead of enabling direct log submission', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_LOGS_OTEL_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, false)
      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, true)
    })

    it('should prefer explicit direct log submission when both log transports are enabled', () => {
      process.env.DD_AGENTLESS_LOG_SUBMISSION_ENABLED = 'true'
      process.env.DD_LOGS_OTEL_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, true)
      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, false)
    })

    it('should preserve explicitly disabled direct log submission', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_AGENTLESS_LOG_SUBMISSION_ENABLED = 'false'

      const config = getConfig()

      assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, false)
      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, false)
    })

    it('should keep log injection when tracing-only agentless mode keeps OTEL logs enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      process.env.DD_LOGS_OTEL_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.DD_LOGS_OTEL_ENABLED, true)
      assert.strictEqual(config.tracing.DD_LOGS_INJECTION, true)
    })

    it('should disable Dynamic Instrumentation without an API key', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'
      const config = getConfig()

      assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
    })

    it('should preserve profiling when it does not use the Agent', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_PROFILING_ENABLED = 'true'
      process.env.DD_PROFILING_EXPORTERS = 'file'
      const config = getConfig()

      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'true')
      assert.deepStrictEqual(config.DD_PROFILING_EXPORTERS, ['file'])
    })

    it('should retain DD_API_KEY for direct HTTPS products when the Agent uses remote HTTP', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'
      process.env.DD_API_KEY = 'test-api-key'
      process.env.DD_TRACE_AGENT_URL = 'http://agent.example:8126'

      const config = getConfig()

      assert.strictEqual(config.DD_API_KEY, 'test-api-key')
    })

    for (const exporter of ['datadog', 'jest_worker']) {
      it(`should preserve the Test Optimization ${exporter} exporter and the OTLP traces exporter`, () => {
        process.env.DD_AGENTLESS_ENABLED = 'true'
        process.env.OTEL_TRACES_EXPORTER = 'otlp'
        const config = getConfig({
          isCiVisibility: true,
          experimental: { exporter },
        })

        assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, exporter)
        assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, true)
        assert.strictEqual(config.OTEL_TRACES_EXPORTER, 'otlp')
      })
    }

    it('should not enable Dynamic Instrumentation unless configured by the customer', () => {
      process.env.DD_AGENTLESS_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
    })

    it('should enable agentless exporter when _DD_APM_TRACING_AGENTLESS_ENABLED is true', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'agentless')
      assert.strictEqual(config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED, false)
    })

    it('should disable rate limiting when agentless is enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.sampling.DD_TRACE_RATE_LIMIT, -1)
      assert.strictEqual(config.getOrigin('sampling.DD_TRACE_RATE_LIMIT'), 'calculated')
    })

    it('should disable stats computation when agentless is enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      process.env.DD_TRACE_STATS_COMPUTATION_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED, false)
    })

    it('should enable hostname reporting when agentless is enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.tracing.DD_TRACE_REPORT_HOSTNAME, true)
    })

    it('should preserve the trace sample rate and clear sampling rules when agentless is enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      process.env.DD_TRACE_SAMPLE_RATE = '0.5'
      process.env.DD_TRACE_SAMPLING_RULES = '[{"sample_rate":1}]'
      const config = getConfig()
      assert.deepStrictEqual(config.sampling.DD_TRACE_SAMPLING_RULES, [])
      assert.strictEqual(config.getOrigin('sampling.DD_TRACE_SAMPLING_RULES'), 'calculated')
      assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)
    })

    it('should disable 128-bit trace ID generation when agentless is enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      const config = getConfig()
      assert.strictEqual(config.traceId.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED, false)
    })

    it('should allow env var to override agentless 128-bit disable', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      process.env.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED = 'true'
      const config = getConfig()
      // Env var has higher priority than calculated; encoder truncation is the safety net
      assert.strictEqual(config.traceId.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED, true)
    })

    it('should not affect other config when agentless is disabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'false'
      const config = getConfig()
      assert.notStrictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, 'agentless')
      assert.notStrictEqual(config.sampling.DD_TRACE_RATE_LIMIT, -1)
    })

    it('should default OTLP logs/metrics endpoints to the per-site intake and add the API key ' +
      'header when agentless is enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      process.env.DD_API_KEY = 'agentless-api-key'
      process.env.DD_SITE = 'datadoghq.eu'
      process.env.OTEL_PROFILES_EXPORTER = 'otlp'
      const config = getConfig()
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'https://otlp.datadoghq.eu/v1/logs')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, 'https://otlp.datadoghq.eu/v1/metrics')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'https://otlp.datadoghq.eu/v1/traces')
      assert.strictEqual(
        config.OTEL_EXPORTER_OTLP_PROFILES_ENDPOINT,
        'https://otlp.datadoghq.eu/v1development/profiles'
      )
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_PROFILES_HEADERS['dd-api-key'], 'agentless-api-key')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_HEADERS['dd-api-key'], 'agentless-api-key')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_HEADERS['dd-api-key'], 'agentless-api-key')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_HEADERS['dd-api-key'], 'agentless-api-key')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_HEADERS, undefined)
    })

    it('should preserve an explicit OTLP endpoint when agentless is enabled', () => {
      process.env._DD_APM_TRACING_AGENTLESS_ENABLED = 'true'
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://custom-collector:4318'
      const config = getConfig()
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://custom-collector:4318/v1/logs')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, 'http://custom-collector:4318/v1/metrics')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, 'http://custom-collector:4318/v1/traces')
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_LOGS_HEADERS, undefined)
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_METRICS_HEADERS, undefined)
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_TRACES_HEADERS, undefined)
      assert.strictEqual(config.OTEL_EXPORTER_OTLP_HEADERS, undefined)
    })
  })

  context('profiling destinations', () => {
    for (const agentless of [false, true]) {
      for (const otlp of [false, true]) {
        const mode = `${agentless ? 'agentless' : 'agent'} mode with ${otlp ? 'OTLP' : 'pprof'} profiles`

        it(`should disable profiling without any destination in ${mode}`, () => {
          process.env.DD_TRACE_STARTUP_LOGS = 'true'
          process.env.DD_PROFILING_ENABLED = 'true'
          process.env.DD_PROFILING_EXPORTERS = ''
          if (agentless) {
            process.env.DD_AGENTLESS_ENABLED = 'true'
            process.env.DD_API_KEY = 'agentless-api-key'
          }
          if (otlp) process.env.OTEL_PROFILES_EXPORTER = 'otlp'

          const config = getConfig()

          assert.deepStrictEqual(config.DD_PROFILING_EXPORTERS, [])
          assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'false')
          assert.strictEqual(config.getOrigin('profiling.DD_PROFILING_ENABLED'), 'calculated')
          sinon.assert.calledOnceWithExactly(
            logWriter.warn,
            agentless && !otlp
              ? 'DATADOG TRACER DIAGNOSTIC - Profiling is disabled, because agentless mode has no agent to send ' +
                'profiles to, and DD_PROFILING_EXPORTERS lists no other destination.'
              : 'DATADOG TRACER DIAGNOSTIC - Profiling is disabled, because DD_PROFILING_EXPORTERS lists no ' +
                'destination for profiles.'
          )
        })
      }
    }

    it('should keep profiling enabled with the default destination', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.DD_PROFILING_ENABLED = 'true'

      const config = getConfig()

      assert.deepStrictEqual(config.DD_PROFILING_EXPORTERS, ['agent'])
      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'true')
      sinon.assert.notCalled(logWriter.warn)
    })

    it('should not explain anything when profiling is not enabled explicitly', () => {
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      process.env.DD_PROFILING_EXPORTERS = ''

      const config = getConfig()

      assert.strictEqual(config.profiling.DD_PROFILING_ENABLED, 'false')
      sinon.assert.notCalled(logWriter.warn)
    })
  })

  for (const [runtime, versions] of [
    ['Bun', { bun: '1.4.3' }],
    ['Deno', { deno: '2.9.6' }],
  ]) {
    context(`on ${runtime}`, () => {
      const debuggerDiagnostic = 'DATADOG TRACER DIAGNOSTIC - Live Debugger/Dynamic Instrumentation is disabled, ' +
        `because it is not supported on ${runtime}.`
      const failedTestReplayDiagnostic = 'DATADOG TRACER DIAGNOSTIC - Failed Test Replay is disabled, ' +
        `because Live Debugger/Dynamic Instrumentation is not supported on ${runtime}.`

      let versionsStub

      beforeEach(() => {
        versionsStub = sinon.stub(process, 'versions').value({ ...process.versions, ...versions })
        // Startup logs are disabled by default in v5
        process.env.DD_TRACE_STARTUP_LOGS = 'true'
      })

      afterEach(() => {
        versionsStub.restore()
      })

      if (runtime === 'Deno') {
        for (const value of [undefined, 'true', 'false']) {
          it(`should preserve metrics, heap and IAST configuration with enabled=${value}`, () => {
            if (value !== undefined) {
              process.env.DD_RUNTIME_METRICS_NATIVE = value
              process.env.DD_PROFILING_HEAP_ENABLED = value
              process.env.DD_IAST_ENABLED = value
            }

            const config = getConfig()
            const origin = value === undefined ? 'default' : 'env_var'

            for (const [name, configPath] of [
              ['DD_RUNTIME_METRICS_NATIVE', 'runtimeMetrics.DD_RUNTIME_METRICS_NATIVE'],
              ['DD_PROFILING_HEAP_ENABLED', 'DD_PROFILING_HEAP_ENABLED'],
              ['DD_IAST_ENABLED', 'iast.DD_IAST_ENABLED'],
            ]) {
              assert.strictEqual(config.getOrigin(configPath), origin)
              assertObjectContains(getLatestConfigUpdate(name), {
                value: value === undefined ? defaults[configPath] ?? null : value === 'true',
                origin,
              })
            }
            assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_NATIVE, value === undefined || value === 'true')
            assert.strictEqual(config.DD_PROFILING_HEAP_ENABLED, value === undefined ? undefined : value === 'true')
            assert.strictEqual(config.iast.DD_IAST_ENABLED, value === 'true')
            sinon.assert.notCalled(logWriter.warn)
          })
        }
      }

      it('should disable Live Debugger/Dynamic Instrumentation enabled by an environment variable', () => {
        process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'

        const config = getConfig()

        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
        assert.strictEqual(config.getOrigin('dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED'), 'calculated')
        assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
          { name: 'DD_DYNAMIC_INSTRUMENTATION_ENABLED', value: false, origin: 'calculated' },
        ])
        sinon.assert.calledOnceWithExactly(logWriter.warn, debuggerDiagnostic)
      })

      it('should disable Live Debugger/Dynamic Instrumentation enabled programmatically', () => {
        const config = getConfig({ dynamicInstrumentation: { enabled: true } })

        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
        sinon.assert.calledOnceWithExactly(logWriter.warn, debuggerDiagnostic)
      })

      it('should disable Live Debugger/Dynamic Instrumentation enabled by Remote Config', () => {
        const config = getConfig()

        config.setRemoteConfig({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' })
        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)

        // The rest of a later update still applies
        config.setRemoteConfig({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true', DD_TRACE_SAMPLE_RATE: '0.5' })
        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
        assert.strictEqual(config.sampling.DD_TRACE_SAMPLE_RATE, 0.5)

        config.setRemoteConfig(null)
        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)

        config.setRemoteConfig({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' })
        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)

        sinon.assert.calledOnceWithExactly(logWriter.warn, debuggerDiagnostic)
      })

      it('should keep reporting Live Debugger/Dynamic Instrumentation as calculated on Remote Config updates', () => {
        const config = getConfig()

        config.setRemoteConfig({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' })
        config.setRemoteConfig({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' })

        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
        assert.strictEqual(config.getOrigin('dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED'), 'calculated')
        assertObjectContains(getLatestConfigUpdate('DD_DYNAMIC_INSTRUMENTATION_ENABLED'), {
          value: false,
          origin: 'calculated',
        })
      })

      it('should explain only once why Live Debugger/Dynamic Instrumentation is disabled', () => {
        process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'

        const config = getConfig()
        // Recalculates the config, starting from the environment variable again
        config.setRemoteConfig({ DD_TRACE_SAMPLE_RATE: '0.5' })

        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
        sinon.assert.calledOnceWithExactly(logWriter.warn, debuggerDiagnostic)
      })

      it('should not explain why Live Debugger/Dynamic Instrumentation is disabled without startup logs', () => {
        process.env.DD_TRACE_STARTUP_LOGS = 'false'
        process.env.DD_DYNAMIC_INSTRUMENTATION_ENABLED = 'true'

        const config = getConfig()

        assert.strictEqual(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED, false)
        sinon.assert.notCalled(logWriter.warn)
      })

      it('should disable Failed Test Replay without explaining why when it is enabled by default', () => {
        const config = getConfig()

        assert.strictEqual(config.testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED, false)
        sinon.assert.notCalled(logWriter.warn)
      })

      it('should disable Failed Test Replay enabled by an environment variable', () => {
        process.env.DD_TEST_FAILED_TEST_REPLAY_ENABLED = 'true'

        const config = getConfig()

        assert.strictEqual(config.testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED, false)
        sinon.assert.calledOnceWithExactly(logWriter.warn, failedTestReplayDiagnostic)
      })

      it('should disable Failed Test Replay enabled by Remote Config', () => {
        const config = getConfig()

        config.setRemoteConfig({ DD_TEST_FAILED_TEST_REPLAY_ENABLED: 'true' })

        assert.strictEqual(config.testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED, false)
        assert.strictEqual(config.getOrigin('testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED'), 'calculated')
        sinon.assert.calledOnceWithExactly(logWriter.warn, failedTestReplayDiagnostic)
      })
    })
  }

  context('Bun', () => {
    const diagnostic = 'DATADOG TRACER DIAGNOSTIC - IAST is disabled, because it does not work on Bun.'
    let versionsStub

    beforeEach(() => {
      versionsStub = sinon.stub(process, 'versions').value({ ...process.versions, bun: '1.4.4' })
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
    })

    afterEach(() => {
      versionsStub.restore()
    })

    for (const value of [undefined, 'true', 'false', '', 'invalid']) {
      it(`should disable native runtime metrics with DD_RUNTIME_METRICS_NATIVE=${value}`, () => {
        if (value !== undefined) process.env.DD_RUNTIME_METRICS_NATIVE = value

        const config = getConfig()

        assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_NATIVE, false)
        assertObjectContains(getLatestConfigUpdate('DD_RUNTIME_METRICS_NATIVE'), {
          value: false,
          origin: value === 'false' ? 'env_var' : 'calculated',
        })
      })
    }

    it('should disable native runtime metrics enabled programmatically and explain why', () => {
      const config = getConfig({ runtimeMetrics: { native: true } })

      assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_NATIVE, false)
      assert.strictEqual(config.getOrigin('runtimeMetrics.DD_RUNTIME_METRICS_NATIVE'), 'calculated')
      sinon.assert.calledOnceWithExactly(logWriter.warn,
        'DATADOG TRACER DIAGNOSTIC - Native runtime metrics are disabled, because they do not work on Bun.')
    })

    for (const heapEnv of [
      {},
      { DD_PROFILING_HEAP_ENABLED: 'true' },
      { DD_PROFILING_HEAP_ENABLED: 'false' },
      { DD_PROFILING_HEAP_ENABLED: '' },
      { DD_PROFILING_HEAP_ENABLED: 'invalid' },
      { DD_PROFILING_PROFILERS: 'space,wall' },
      { DD_PROFILING_HEAP_ENABLED: 'true', DD_PROFILING_PROFILERS: 'wall' },
      { DD_PROFILING_HEAP_ENABLED: 'true', DD_PROFILING_PROFILERS: 'space,wall' },
      { DD_PROFILING_HEAP_ENABLED: 'false', DD_PROFILING_PROFILERS: 'space,wall' },
    ]) {
      it(`should report heap profiling disabled with ${JSON.stringify(heapEnv)}`, () => {
        Object.assign(process.env, heapEnv)

        const config = getConfig()

        assert.strictEqual(config.DD_PROFILING_HEAP_ENABLED, false)
        assertObjectContains(getLatestConfigUpdate('DD_PROFILING_HEAP_ENABLED'), {
          value: false,
          origin: heapEnv.DD_PROFILING_HEAP_ENABLED === 'false' ? 'env_var' : 'calculated',
        })
        if (heapEnv.DD_PROFILING_HEAP_ENABLED === 'true') {
          sinon.assert.calledOnceWithExactly(logWriter.warn,
            'DATADOG TRACER DIAGNOSTIC - Heap profiling is disabled, because it does not work on Bun.')
        }
      })
    }

    it('should retain the default heap origin when no space profiler is selected', () => {
      process.env.DD_PROFILING_PROFILERS = 'wall'
      const config = getConfig()

      for (const remoteConfig of [{ DD_TRACE_SAMPLE_RATE: '0.5' }, null]) {
        config.setRemoteConfig(remoteConfig)

        assert.strictEqual(config.DD_PROFILING_HEAP_ENABLED, undefined)
        assert.strictEqual(config.getOrigin('DD_PROFILING_HEAP_ENABLED'), 'default')
        assertObjectContains(getLatestConfigUpdate('DD_PROFILING_HEAP_ENABLED'), {
          value: null,
          origin: 'default',
        })
      }
      sinon.assert.notCalled(logWriter.warn)
    })

    it('should retain the effective metrics and heap configuration across updates and explain only once', () => {
      process.env.DD_RUNTIME_METRICS_NATIVE = 'true'
      process.env.DD_PROFILING_HEAP_ENABLED = 'true'
      const config = getConfig()

      for (const remoteConfig of [{ DD_TRACE_SAMPLE_RATE: '0.5' }, null]) {
        config.setRemoteConfig(remoteConfig)

        assert.strictEqual(config.runtimeMetrics.DD_RUNTIME_METRICS_NATIVE, false)
        assert.strictEqual(config.DD_PROFILING_HEAP_ENABLED, false)
        for (const name of ['DD_RUNTIME_METRICS_NATIVE', 'DD_PROFILING_HEAP_ENABLED']) {
          assertObjectContains(getLatestConfigUpdate(name), { value: false, origin: 'calculated' })
        }
      }
      sinon.assert.calledTwice(logWriter.warn)
    })

    it('should disable IAST enabled by an environment variable and report the effective configuration', () => {
      process.env.DD_IAST_ENABLED = 'true'

      const config = getConfig()

      assert.strictEqual(config.iast.DD_IAST_ENABLED, false)
      assert.strictEqual(config.getOrigin('iast.DD_IAST_ENABLED'), 'calculated')
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_IAST_ENABLED', value: false, origin: 'calculated' },
      ])
      sinon.assert.calledOnceWithExactly(logWriter.warn, diagnostic)
    })

    it('should disable IAST enabled programmatically', () => {
      const config = getConfig({ iast: { enabled: true } })

      assert.strictEqual(config.iast.DD_IAST_ENABLED, false)
      sinon.assert.calledOnceWithExactly(logWriter.warn, diagnostic)
    })

    it('should keep IAST disabled and explain only once across configuration updates', () => {
      process.env.DD_IAST_ENABLED = 'true'
      const config = getConfig()

      config.setRemoteConfig({ DD_TRACE_SAMPLE_RATE: '0.5' })
      config.setRemoteConfig(null)

      assert.strictEqual(config.iast.DD_IAST_ENABLED, false)
      sinon.assert.calledOnceWithExactly(logWriter.warn, diagnostic)
    })

    it('should disable IAST without a diagnostic when startup logs are disabled', () => {
      process.env.DD_IAST_ENABLED = 'true'
      process.env.DD_TRACE_STARTUP_LOGS = 'false'

      assert.strictEqual(getConfig().iast.DD_IAST_ENABLED, false)
      sinon.assert.notCalled(logWriter.warn)
    })

    it('should not warn when IAST is disabled', () => {
      process.env.DD_IAST_ENABLED = 'false'

      assert.strictEqual(getConfig().iast.DD_IAST_ENABLED, false)
      sinon.assert.notCalled(logWriter.warn)
    })
  })

  context('Feature Flagging configuration source', () => {
    it('enables Datadog exposure logging by default', () => {
      assert.strictEqual(defaults['featureFlags.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED'], true)
      assert.strictEqual(getConfig().featureFlags.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED, true)
    })

    for (const enabled of [false, true]) {
      it(`sets Datadog exposure logging to ${enabled} independently of evaluation and counts`, () => {
        process.env.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED = String(enabled)
        const config = getConfig()
        assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED, enabled)
        assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_ENABLED, true)
        assert.strictEqual(config.featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED, true)
        assert.strictEqual(
          config.getOrigin('featureFlags.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED'), 'env_var'
        )
      })
    }

    it('enables evaluation counts by default', () => {
      assert.strictEqual(defaults['featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED'], true)
      assert.strictEqual(getConfig().featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED, true)
    })

    for (const enabled of [false, true]) {
      it(`sets evaluation counts to ${enabled} from the environment independently of Feature Flagging`, () => {
        process.env.DD_FLAGGING_EVALUATION_COUNTS_ENABLED = String(enabled)
        const config = getConfig()
        assert.strictEqual(config.featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED, enabled)
        assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_ENABLED, true)
        assert.strictEqual(config.getOrigin('featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED'), 'env_var')
      })
    }

    it('uses agentless as the source default', () => {
      assert.strictEqual(defaults['featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE'], 'agentless')
      assert.strictEqual(getConfig().featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE, 'agentless')
    })

    for (const {
      name,
      stableEnabled,
      source,
      legacyEnabled,
      legacyOption,
      expected,
    } of [
        {
          name: 'defaults to lazy agentless delivery',
          expected: { enabled: true, source: 'agentless' },
        },
        {
          name: 'keeps the agentless default when the stable setting is explicitly enabled',
          stableEnabled: 'true',
          expected: { enabled: true, source: 'agentless' },
        },
        {
          name: 'lets the stable kill switch override explicit and legacy settings',
          stableEnabled: 'false',
          source: 'remote_config',
          legacyEnabled: 'true',
          expected: { enabled: false },
        },
        {
          name: 'grandfathers legacy environment enablement onto Remote Config',
          legacyEnabled: 'true',
          expected: { enabled: true, source: 'remote_config' },
        },
        {
          name: 'preserves legacy environment disablement',
          legacyEnabled: 'false',
          expected: { enabled: false },
        },
        {
          name: 'grandfathers legacy programmatic enablement onto Remote Config',
          legacyOption: true,
          expected: { enabled: true, source: 'remote_config' },
        },
        {
          name: 'preserves legacy programmatic disablement',
          legacyOption: false,
          expected: { enabled: false },
        },
        {
          name: 'treats an empty source as absent before applying legacy enablement',
          source: '',
          legacyEnabled: 'true',
          expected: { enabled: true, source: 'remote_config' },
        },
        {
          name: 'treats a whitespace source as absent before applying legacy disablement',
          source: '   ',
          legacyEnabled: 'false',
          expected: { enabled: false },
        },
        {
          name: 'defaults a blank source to agentless without a legacy setting',
          source: '   ',
          expected: { enabled: true, source: 'agentless' },
        },
        {
          name: 'lets an explicit agentless source override legacy enablement',
          source: 'AgEnTlEsS',
          legacyEnabled: 'true',
          expected: { enabled: true, source: 'agentless' },
        },
        {
          name: 'lets an explicit Remote Config source override legacy disablement',
          source: 'REMOTE_CONFIG',
          legacyEnabled: 'false',
          expected: { enabled: true, source: 'remote_config' },
        },
        {
          name: 'disables the provider for an invalid source',
          source: 'other',
          expected: { enabled: false },
        },
        {
          name: 'disables the provider for the reserved offline source',
          source: 'offline',
          expected: { enabled: false },
        },
        {
          name: 'disables the provider for an invalid source despite legacy enablement',
          source: 'other',
          legacyEnabled: 'true',
          expected: { enabled: false },
        },
        {
          name: 'disables the provider for the reserved offline source despite legacy enablement',
          source: 'offline',
          legacyEnabled: 'true',
          expected: { enabled: false },
        },
      ]) {
      it(name, () => {
        if (stableEnabled !== undefined) {
          process.env.DD_FEATURE_FLAGS_ENABLED = stableEnabled
        }
        if (source !== undefined) {
          process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = source
        }
        if (legacyEnabled !== undefined) {
          process.env.DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED = legacyEnabled
        }
        const options = legacyOption === undefined
          ? undefined
          : { experimental: { flaggingProvider: { enabled: legacyOption } } }

        const config = getConfig(options)
        const actual = config.featureFlags.DD_FEATURE_FLAGS_ENABLED
          ? { enabled: true, source: config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE }
          : { enabled: false }

        assert.deepStrictEqual(actual, expected)
      })
    }

    it('disables an explicit unsupported source while preserving diagnostic context', () => {
      process.env.DD_FEATURE_FLAGS_ENABLED = 'true'
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'offline'
      process.env.DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED = 'true'

      const config = getConfig()
      const warning = 'Unsupported Feature Flagging configuration source: ' +
        "'offline' for DD_FEATURE_FLAGS_CONFIGURATION_SOURCE (source: env_var), provider disabled"

      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_ENABLED, false)
      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE, 'offline')
      assert.strictEqual(config.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED, true)
      assert.strictEqual(config.getOrigin('featureFlags.DD_FEATURE_FLAGS_ENABLED'), 'calculated')
      assert.strictEqual(config.getOrigin('featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE'), 'env_var')
      assert.strictEqual(config.getOrigin('featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED'), 'env_var')
      assert.strictEqual(Object.hasOwn(config.experimental ?? {}, 'flaggingProvider'), false)
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name: 'DD_FEATURE_FLAGS_ENABLED', value: false, origin: 'calculated' },
        {
          name: 'DD_FEATURE_FLAGS_CONFIGURATION_SOURCE',
          value: 'offline',
          origin: 'env_var',
          error: { code: null, message: warning },
        },
        { name: 'DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED', value: true, origin: 'env_var' },
      ])
      sinon.assert.calledOnceWithExactly(log.warn, warning)

      config.setRemoteConfig({})

      sinon.assert.calledOnce(log.warn)
      sinon.assert.notCalled(log.error)
    })

    it('does not warn for an unsupported source when the stable kill switch disables the provider', () => {
      process.env.DD_FEATURE_FLAGS_ENABLED = 'false'
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'offline'

      const config = getConfig()

      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_ENABLED, false)
      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE, 'offline')
      sinon.assert.notCalled(log.warn)
      sinon.assert.notCalled(log.error)
    })

    it('defaults agentless delivery timings', () => {
      const config = getConfig()

      assertObjectContains(config, {
        featureFlags: {
          DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED: false,
          DD_EXPERIMENTAL_FLAGGING_PROVIDER_INITIALIZATION_TIMEOUT_MS: 30_000,
          DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED: false,
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE: 'agentless',
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL: undefined,
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_POLL_INTERVAL_SECONDS: 30,
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_REQUEST_TIMEOUT_SECONDS: 5,
        },
      })
      assert.strictEqual(Object.hasOwn(config.experimental ?? {}, 'flaggingProvider'), false)
    })

    it('disables evaluation telemetry opt-out by default and accepts the provider option', () => {
      const name = 'DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED'
      assert.strictEqual(getConfig().featureFlags[name], false)
      process.env[name] = 'true'
      assert.strictEqual(getConfig().featureFlags[name], true)
      const config = getConfig({
        featureFlags: { enableEvaluationTelemetryOptOutParameter: false },
      })
      assert.strictEqual(config.featureFlags[name], false)
      assert.strictEqual(config.getOrigin('featureFlags.' + name), 'code')
      delete process.env[name]
      assert.strictEqual(getConfig({
        featureFlags: { enableEvaluationTelemetryOptOutParameter: true },
      }).featureFlags[name], true)
    })

    it('reports the stable evaluation telemetry opt-out environment variable', () => {
      const name = 'DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED'
      process.env[name] = 'true'

      const config = getConfig()

      assert.strictEqual(config.featureFlags[name], true)
      assert.strictEqual(config.getOrigin('featureFlags.' + name), 'env_var')
      assertConfigUpdateContains(updateConfig.getCall(0).args[0], [
        { name, value: true, origin: 'env_var' },
      ])
    })

    it('accepts false for the stable evaluation telemetry opt-out environment variable', () => {
      const name = 'DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED'
      process.env[name] = 'false'

      const config = getConfig()

      assert.strictEqual(config.featureFlags[name], false)
      assert.strictEqual(config.getOrigin('featureFlags.' + name), 'env_var')
    })

    describe('flag selection', () => {
      const SENTINEL = /SENTINEL_FLAG_SELECTION/

      function assertNotReported () {
        const entries = updateConfig.getCall(0).args[0]
        assert.ok(
          !entries.some(entry => entry.name === 'featureFlags.flagSelection'),
          'Expected featureFlags.flagSelection to be omitted from telemetry'
        )
        assert.doesNotMatch(inspect(entries, { depth: null }), SENTINEL)
        for (const method of [log.info, log.warn, log.error]) {
          assert.doesNotMatch(inspect(method.args, { depth: null }), SENTINEL)
        }
      }

      it('has no flag selection by default', () => {
        assert.strictEqual(getConfig().featureFlags.flagSelection, undefined)
      })

      for (const [name, flagSelection] of Object.entries({
        'a valid selection': { tags: ['SENTINEL_FLAG_SELECTION'], keyPatterns: ['SENTINEL_FLAG_SELECTION.*'] },
        'a wrong-shape selection': [{ tags: ['SENTINEL_FLAG_SELECTION'] }],
        'a string selection': 'SENTINEL_FLAG_SELECTION',
      })) {
        it(`passes ${name} through unchanged and keeps it out of logs and telemetry`, () => {
          const config = getConfig({ featureFlags: { flagSelection } })

          assert.strictEqual(config.featureFlags.flagSelection, flagSelection)
          assert.strictEqual(config.getOrigin('featureFlags.flagSelection'), 'code')
          assertNotReported()
        })
      }

      it('keeps the selection when the legacy provider switch selects Remote Config delivery', () => {
        process.env.DD_EXPERIMENTAL_FLAGGING_PROVIDER_ENABLED = 'true'
        const sourceLog = { debug: sinon.spy(), error: sinon.spy(), warn: sinon.spy() }
        const configurationSource = proxyquire('../../src/openfeature/configuration_source', {
          '../log': sourceLog,
          './flag-selection': proxyquire('../../src/openfeature/flag-selection', { '../log': sourceLog }),
        })

        const config = getConfig({ featureFlags: { flagSelection: { tags: ['mobile'] } } })
        const source = configurationSource.create(config, sinon.spy())

        assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE, 'remote_config')
        assert.strictEqual(source, undefined)
        sinon.assert.calledOnceWithExactly(
          sourceLog.warn,
          'featureFlags.flagSelection is not supported when flags are delivered through Remote Config. ' +
          'Loading the full flag configuration.'
        )
        sinon.assert.notCalled(sourceLog.error)
      })

      it('accepts the selection next to other Feature Flags options', () => {
        const flagSelection = { tags: ['mobile'] }

        const config = getConfig({
          featureFlags: { enableEvaluationTelemetryOptOutParameter: true, flagSelection },
        })

        assert.strictEqual(config.featureFlags.flagSelection, flagSelection)
        assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED, true)
        sinon.assert.notCalled(log.warn)
      })
    })

    it('reads the configuration source environment variable', () => {
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'

      const config = getConfig()

      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE, 'remote_config')
    })

    it('reads the canonical agentless environment variables', () => {
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL = 'https://example.com/ufc'
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_POLL_INTERVAL_SECONDS = '20'
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_REQUEST_TIMEOUT_SECONDS = '5'

      const config = getConfig()

      assertObjectContains(config, {
        featureFlags: {
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE: 'agentless',
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL: 'https://example.com/ufc',
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_POLL_INTERVAL_SECONDS: 20,
          DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_REQUEST_TIMEOUT_SECONDS: 5,
        },
      })
    })

    it('uses registry defaults for non-positive agentless timings', () => {
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_POLL_INTERVAL_SECONDS = '0'
      process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_REQUEST_TIMEOUT_SECONDS = '-1'

      const config = getConfig()

      assert.strictEqual(
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_POLL_INTERVAL_SECONDS,
        30
      )
      assert.strictEqual(
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_REQUEST_TIMEOUT_SECONDS,
        5
      )
      sinon.assert.calledTwice(log.warn)
    })

    it('does not accept programmatic configuration-source options', () => {
      const config = getConfig({
        experimental: {
          flaggingProvider: {
            enabled: false,
            configurationSource: 'remote_config',
            agentlessBaseUrl: 'https://example.com/programmatic',
            agentlessPollIntervalSeconds: 20,
            agentlessRequestTimeoutSeconds: 5,
          },
        },
      })

      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE, 'agentless')
      assert.strictEqual(config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL, undefined)
      assert.strictEqual(
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_POLL_INTERVAL_SECONDS,
        30
      )
      assert.strictEqual(
        config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_REQUEST_TIMEOUT_SECONDS,
        5
      )
      for (const name of [
        'configurationSource',
        'agentlessBaseUrl',
        'agentlessPollIntervalSeconds',
        'agentlessRequestTimeoutSeconds',
      ]) {
        sinon.assert.calledWithExactly(
          log.warn,
          'Unknown option %s with value %o',
          `experimental.flaggingProvider.${name}`,
          sinon.match.defined
        )
      }
    })
  })

  describe('should detect when service name is inferred', () => {
    it('should set isServiceNameInferred to false when DD_SERVICE is defined ', () => {
      process.env.DD_SERVICE = 'test-service'
      const config = getConfig()
      assert.strictEqual(config.isServiceNameInferred, false)
      assert.strictEqual(config.resource.DD_SERVICE, 'test-service')
    })

    it('should set isServiceNameInferred to false when options.service is defined', () => {
      const config = getConfig({ service: 'test-service-option' })
      assert.strictEqual(config.isServiceNameInferred, false)
      assert.strictEqual(config.resource.DD_SERVICE, 'test-service-option')
    })

    it('should set isServiceNameInferred to false when OTEL_SERVICE_NAME is defined', () => {
      process.env.OTEL_SERVICE_NAME = 'test-service-otel'
      const config = getConfig()
      assert.strictEqual(config.isServiceNameInferred, false)
      assert.strictEqual(config.resource.DD_SERVICE, 'test-service-otel')
    })

    it('should set isServiceNameInferred to false when tags.service is defined', () => {
      const config = getConfig({ tags: { service: 'test-service-tags' } })
      assert.strictEqual(config.isServiceNameInferred, false)
      assert.strictEqual(config.resource.DD_SERVICE, 'test-service-tags')
    })

    it('should set isServiceNameInfered to true when no name is given', () => {
      const config = getConfig()
      assert.strictEqual(config.isServiceNameInferred, true)
      assert.strictEqual(config.resource.DD_SERVICE, 'node')
    })
  })

  describe('refreshRuntimeId', () => {
    const loadConfigModule = (overrides = {}) => {
      const uuid = overrides.uuid || require('../../../../vendor/dist/crypto-randomuuid')
      const loadParsers = proxyquire.noPreserveCache()
      const parsers = loadParsers('../../src/config/parsers', {})
      const loadSupportedConfigurations = proxyquire.noPreserveCache()
      const supportedConfigurations = loadSupportedConfigurations('../../src/config/supported-configurations.json', {})
      const loadDefaults = proxyquire.noPreserveCache()
      const configDefaults = loadDefaults('../../src/config/defaults', {
        './supported-configurations.json': supportedConfigurations,
        '../log': log,
        './parsers': parsers,
      })
      const loadHelper = proxyquire.noPreserveCache()
      const configHelper = loadHelper('../../src/config/helper', {
        './supported-configurations.json': supportedConfigurations,
      })
      const loadServerless = proxyquire.noPreserveCache()
      const serverless = loadServerless('../../src/serverless', {})
      const loadConfig = proxyquire.noPreserveCache()
      return loadConfig('../../src/config', {
        './defaults': configDefaults,
        '../log': log,
        '../telemetry': { updateConfig },
        '../serverless': serverless,
        'node:fs': fs,
        './helper': configHelper,
        '../pkg': pkg,
        '../../../../version': { DD_MAJOR },
        '../../../../vendor/dist/crypto-randomuuid': uuid,
      })
    }

    beforeEach(() => {
      log = proxyquire('../../src/log', {})
      sinon.spy(log, 'info')
      sinon.spy(log, 'warn')
      sinon.spy(log, 'error')
    })

    it('should not generate a runtime id until a Config is constructed', () => {
      const uuid = sinon.stub().returns('11111111-2222-4333-8444-555555555555')
      const configModule = loadConfigModule({ uuid })

      sinon.assert.notCalled(uuid)

      configModule()

      sinon.assert.calledOnce(uuid)
    })

    it('should update config.resource.DD_TAGS[runtime-id] to a new UUID', () => {
      const configModule = loadConfigModule()
      const config = configModule()
      const originalId = config.resource.DD_TAGS['runtime-id']

      channel('datadog:identity:update').publish(config)

      assert.ok(config.resource.DD_TAGS['runtime-id'])
      assert.strictEqual(typeof config.resource.DD_TAGS['runtime-id'], 'string')
      // runtime-id should have been set
      assert.notStrictEqual(config.resource.DD_TAGS['runtime-id'], originalId)
    })

    it('should call uuid again to regenerate the runtime id', () => {
      const uuid = sinon.stub().returns('11111111-2222-4333-8444-555555555555')
      const configModule = loadConfigModule({ uuid })
      const config = configModule()

      channel('datadog:identity:update').publish(config)

      // once at module load for the initial runtimeId, once on refresh
      sinon.assert.calledTwice(uuid)
      // the buffered pool is drained by the publisher, so the refresh must not opt out of it
      assert.deepStrictEqual(uuid.secondCall.args, [])
    })

    it('should store new value that differs from original runtimeId', () => {
      const uuid = sinon.stub()
      uuid.onFirstCall().returns('00000000-0000-4000-8000-000000000001')
      uuid.onSecondCall().returns('00000000-0000-4000-8000-000000000002')
      const configModule = loadConfigModule({ uuid })
      const config = configModule()

      channel('datadog:identity:update').publish(config)
      const firstRefresh = config.resource.DD_TAGS['runtime-id']

      channel('datadog:identity:update').publish(config)
      const secondRefresh = config.resource.DD_TAGS['runtime-id']

      assert.notStrictEqual(firstRefresh, secondRefresh)
    })
  })
})
