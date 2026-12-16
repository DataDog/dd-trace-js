'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const os = require('node:os')

const { describe, it, before, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')

require('./setup/core')
const SamplingRule = require('../src/sampling_rule')
const tracerVersion = require('../../../package.json').version
const { getConfigFresh } = require('./helpers/config')

const configWithStartupLogs = {
  enabled: true,
  scope: 'async_hooks',
  agent: { DD_TRACE_AGENT_URL: new URL('http://example.com:4321/') },
  debug: true,
  startupLogs: true,
  logging: { DD_TRACE_STARTUP_LOGS_OUTPUT: 'stderr' },
  sampling: {
    DD_TRACE_SAMPLE_RATE: 1,
  },
  resource: {
    DD_ENV: 'production',
    DD_SERVICE: 'test',
    DD_TAGS: { version: '1.2.3', invalid_but_listed_due_to_mocking: 42n },
  },
  tracing: { DD_LOGS_INJECTION: true },
  runtimeMetrics: true,
  appsec: { DD_APPSEC_ENABLED: true },
  profiling: { DD_PROFILING_ENABLED: false },
  dataStreams: { DD_DATA_STREAMS_ENABLED: true },
}

const testSamplingRules = [
  new SamplingRule({ name: 'rule1', sampleRate: 0.4 }),
  'rule2',
  new SamplingRule({ name: 'rule3', sampleRate: 1.4 }),
]

describe('startup logging', () => {
  let warnStub
  let tracerInfoMethod

  before(() => {
    warnStub = sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const {
      setStartupLogConfig,
      setStartupLogPluginManager,
      setSamplingRules,
      startupLog,
      logIntegrations,
      logAgentError,
      tracerInfo,
    } = require('../src/startup-log')
    tracerInfoMethod = tracerInfo
    setStartupLogPluginManager({
      _pluginsByName: {
        http: { _enabled: true },
        fs: { _enabled: true },
        semver: { _enabled: true },
      },
    })
    setStartupLogConfig(configWithStartupLogs)
    setSamplingRules(testSamplingRules)
    startupLog()
    logIntegrations()
    logAgentError({ status: 500, message: 'Error: fake error' })
  })

  after(() => warnStub.restore())

  it('startupLog should output config without integrations_loaded', () => {
    const logLine = warnStub.firstCall.args[0]
    assert.strictEqual(logLine.startsWith('DATADOG TRACER CONFIGURATION - '), true)
    const logObj = JSON.parse(logLine.replace('DATADOG TRACER CONFIGURATION - ', ''))
    assert.strictEqual('integrations_loaded' in logObj, false)
    assert.strictEqual(logObj.env, 'production')
    assert.strictEqual(logObj.enabled, true)
    assert.strictEqual(logObj.service, 'test')
    assert.strictEqual(logObj.debug, true)
    assert.strictEqual(logObj.appsec_enabled, true)
    assert.strictEqual(logObj.data_streams_enabled, true)
    assert.strictEqual('OTEL_TRACES_EXPORTER' in logObj, true)
    assert.strictEqual('OTEL_METRICS_EXPORTER' in logObj, true)
    assert.strictEqual('OTEL_LOGS_EXPORTER' in logObj, true)
  })

  it('logIntegrations should output loaded integrations', () => {
    const logLine = warnStub.secondCall.args[0]
    assert.strictEqual(logLine, 'DATADOG TRACER INTEGRATIONS LOADED - ["http","fs","semver"]')
  })

  it('logAgentError should output diagnostic message', () => {
    const logLine = warnStub.thirdCall.args[0]
    assert.strictEqual(logLine, 'DATADOG TRACER DIAGNOSTIC - Agent Error: Error: fake error')
  })

  it('tracerInfo should include integrations_loaded', () => {
    const info = JSON.parse(String(tracerInfoMethod()))
    assert.deepStrictEqual(info, {
      date: info.date,
      os_name: os.type(),
      os_version: os.release(),
      architecture: os.arch(),
      version: tracerVersion,
      lang: 'nodejs',
      lang_version: process.versions.node,
      env: 'production',
      enabled: true,
      service: 'test',
      agent_url: 'http://example.com:4321/',
      debug: true,
      sample_rate: 1,
      sampling_rules: [
        { matchers: [{ pattern: 'rule1' }], _sampler: { _rate: 0.4 }, discard: false },
        'rule2',
        { matchers: [{ pattern: 'rule3' }], _sampler: { _rate: 1 }, discard: false },
      ],
      tags: { version: '1.2.3', invalid_but_listed_due_to_mocking: '42' },
      dd_version: '1.2.3',
      log_injection_enabled: true,
      runtime_metrics_enabled: true,
      profiling_enabled: false,
      integrations_loaded: ['http', 'fs', 'semver'],
      appsec_enabled: true,
      data_streams_enabled: true,
      OTEL_TRACES_EXPORTER: 'none',
      OTEL_METRICS_EXPORTER: 'none',
      DD_TRACE_OTEL_ENABLED: false,
      DD_TRACE_OTEL_SEMANTICS_ENABLED: false,
      DD_METRICS_OTEL_ENABLED: false,
      DD_LOGS_OTEL_ENABLED: false,
      OTEL_LOG_LEVEL: 'none',
      OTEL_RESOURCE_ATTRIBUTES: {},
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_TRACES_SPAN_METRICS_ENABLED: false,
    })
  })
})

describe('startupLog should not include integrations_loaded (regression #7470)', () => {
  it('should not include integrations_loaded when pluginManager is not yet set', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const {
      setStartupLogConfig,
      startupLog,
    } = require('../src/startup-log')
    // Simulate the #7470 scenario: startupLog fires at init before pluginManager is set
    setStartupLogConfig(configWithStartupLogs)
    startupLog()
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    const logObj = JSON.parse(warnStub.firstCall.args[0].replace('DATADOG TRACER CONFIGURATION - ', ''))
    warnStub.restore()
    assert.strictEqual('integrations_loaded' in logObj, false)
  })

  it('should not include integrations_loaded even when pluginManager is set', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const {
      setStartupLogConfig,
      setStartupLogPluginManager,
      startupLog,
    } = require('../src/startup-log')
    // Even with pluginManager available, config log should not include integrations
    setStartupLogPluginManager({ _pluginsByName: { http: {}, fs: {} } })
    setStartupLogConfig(configWithStartupLogs)
    startupLog()
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    const logObj = JSON.parse(warnStub.firstCall.args[0].replace('DATADOG TRACER CONFIGURATION - ', ''))
    warnStub.restore()
    assert.strictEqual('integrations_loaded' in logObj, false)
  })
})

describe('startup log guards', () => {
  it('startupLog should only run once', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const { setStartupLogConfig, startupLog } = require('../src/startup-log')
    setStartupLogConfig(configWithStartupLogs)
    startupLog()
    startupLog()
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    assert.strictEqual(warnStub.callCount, 1)
    warnStub.restore()
  })

  it('logIntegrations should only run once', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const { setStartupLogConfig, setStartupLogPluginManager, logIntegrations } = require('../src/startup-log')
    setStartupLogConfig(configWithStartupLogs)
    setStartupLogPluginManager({ _pluginsByName: { http: {} } })
    logIntegrations()
    logIntegrations()
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    assert.strictEqual(warnStub.callCount, 1)
    warnStub.restore()
  })

  it('logAgentError should only run once', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const { setStartupLogConfig, logAgentError } = require('../src/startup-log')
    setStartupLogConfig(configWithStartupLogs)
    logAgentError({ status: 500, message: 'err1' })
    logAgentError({ status: 503, message: 'err2' })
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    assert.strictEqual(warnStub.callCount, 1)
    assert.strictEqual(warnStub.firstCall.args[0], 'DATADOG TRACER DIAGNOSTIC - Agent Error: err1')
    warnStub.restore()
  })

  it('should not log when startupLogs is false', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const {
      setStartupLogConfig,
      setStartupLogPluginManager,
      startupLog,
      logIntegrations,
      logAgentError,
      logGenericError,
    } = require('../src/startup-log')
    setStartupLogConfig({
      ...configWithStartupLogs,
      logging: { ...configWithStartupLogs.logging },
      startupLogs: false,
    })
    setStartupLogPluginManager({ _pluginsByName: { http: {} } })
    startupLog()
    logIntegrations()
    logAgentError({ status: 500, message: 'err' })
    logGenericError('generic error')
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    assert.strictEqual(warnStub.callCount, 0)
    warnStub.restore()
  })
})

describe('startup log output', () => {
  let warnStub
  let infoStub
  let startup
  const writer = require('../src/log/writer')

  beforeEach(() => {
    warnStub = sinon.stub(console, 'warn')
    infoStub = sinon.stub(console, 'info')
    writer.configure(false)
    delete require.cache[require.resolve('../src/startup-log')]
    startup = require('../src/startup-log')
    const pluginManager = /** @type {Partial<import('../src/plugin_manager')>} */ ({ _pluginsByName: { http: {} } })
    startup.setStartupLogPluginManager(/** @type {import('../src/plugin_manager')} */ (pluginManager))
  })

  afterEach(() => {
    writer.configure(false)
    warnStub.restore()
    infoStub.restore()
  })

  for (const output of ['stderr', 'stdout', 'stderr-json']) {
    it(`writes summaries to ${output} once and keeps diagnostics at warning level`, () => {
      startup.setStartupLogConfig(getConfigFresh({ startupLogs: true, startupLogsOutput: output }))
      startup.startupLog()
      startup.startupLog()
      startup.logIntegrations()
      startup.logIntegrations()

      const summaryStub = output === 'stdout' ? infoStub : warnStub
      const otherStub = output === 'stdout' ? warnStub : infoStub
      sinon.assert.notCalled(otherStub)
      assert.strictEqual(summaryStub.callCount, 2)
      let configuration = summaryStub.firstCall.args[0]
      let integrations = summaryStub.secondCall.args[0]
      if (output === 'stderr-json') {
        const configurationRecord = JSON.parse(configuration)
        const integrationsRecord = JSON.parse(integrations)
        assert.strictEqual(configurationRecord.status, 'info')
        assert.strictEqual(integrationsRecord.status, 'info')
        configuration = configurationRecord.message
        integrations = integrationsRecord.message
      }
      assert.match(configuration, /^DATADOG TRACER CONFIGURATION - /)
      assert.strictEqual(integrations, 'DATADOG TRACER INTEGRATIONS LOADED - ["http"]')

      warnStub.resetHistory()
      infoStub.resetHistory()
      startup.logAgentError({ status: 500, message: 'unavailable' })
      startup.logGenericError('preloaded module')
      sinon.assert.notCalled(infoStub)
      assert.strictEqual(warnStub.callCount, 2)
      assert.strictEqual(warnStub.firstCall.args[0], 'DATADOG TRACER DIAGNOSTIC - Agent Error: unavailable')
      assert.strictEqual(warnStub.secondCall.args[0], 'DATADOG TRACER DIAGNOSTIC - Generic Error: preloaded module')
    })

    it(`respects startupLogs: false with ${output}`, () => {
      startup.setStartupLogConfig(getConfigFresh({ startupLogs: false, startupLogsOutput: output }))
      startup.startupLog()
      startup.logIntegrations()
      startup.logAgentError({ status: 500, message: 'unavailable' })
      startup.logGenericError('preloaded module')
      sinon.assert.notCalled(warnStub)
      sinon.assert.notCalled(infoStub)
    })

    it(`uses the custom logger with ${output} even when debug logging is disabled`, () => {
      const logger = { debug: sinon.spy(), info: sinon.spy(), warn: sinon.spy(), error: sinon.spy() }
      startup.setStartupLogConfig(getConfigFresh({ startupLogs: true, startupLogsOutput: output }))
      writer.configure(false, 'error', logger)
      startup.startupLog()
      startup.logIntegrations()
      sinon.assert.notCalled(warnStub)
      sinon.assert.notCalled(infoStub)
      const messages = logger[output === 'stderr' ? 'warn' : 'info']
      assert.strictEqual(messages.callCount, 2)
      assert.match(messages.firstCall.args[0], /^DATADOG TRACER CONFIGURATION - /)
      assert.strictEqual(messages.secondCall.args[0], 'DATADOG TRACER INTEGRATIONS LOADED - ["http"]')
      sinon.assert.notCalled(logger[output === 'stderr' ? 'info' : 'warn'])
    })
  }

  for (const output of ['stdout', 'stderr-json']) {
    it(`falls back to custom logger.debug when info is unavailable with ${output}`, () => {
      const logger = { debug: sinon.spy(), error: sinon.spy() }
      startup.setStartupLogConfig(getConfigFresh({ startupLogs: true, startupLogsOutput: output }))
      writer.configure(false, 'error', logger)
      startup.startupLog()
      startup.logIntegrations()
      sinon.assert.notCalled(warnStub)
      sinon.assert.notCalled(infoStub)
      assert.strictEqual(logger.debug.callCount, 2)
    })

    it(`contains custom logger failures with ${output}`, () => {
      const logger = { debug () {}, info: sinon.stub().throws(new Error('logger failed')), error () {} }
      startup.setStartupLogConfig(getConfigFresh({ startupLogs: true, startupLogsOutput: output }))
      writer.configure(false, 'error', logger)
      startup.startupLog()
      startup.logIntegrations()
      assert.strictEqual(logger.info.callCount, 2)
    })
  }

  for (const { output, options, stream } of [
    { stream: 'stderr' },
    { output: 'stderr', stream: 'stderr' },
    { output: 'stdout', stream: 'stdout' },
    { output: 'stderr-json', stream: 'stderr' },
    { output: 'stderr-json', options: { tags: { custom: 'check"out\nnext' } }, stream: 'stderr' },
    { output: 'stdout', options: { startupLogsOutput: 'stderr-json' }, stream: 'stderr' },
    { output: 'stderr', options: { startupLogsOutput: 'stdout' }, stream: 'stdout' },
    { options: { startupLogs: false } },
    { output: 'stdout', options: { startupLogs: false } },
    { output: 'stderr-json', options: { startupLogs: false } },
  ]) {
    it(`routes public init output: ${JSON.stringify({ output, options, stream })}`, () => {
      const script = `
        require(${JSON.stringify(require.resolve('../../../'))}).init(JSON.parse(process.argv[1]))
        process.stdout.write('application output\\n')
        process.exit(0)
      `
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DD_|_DD_|OTEL_)/.test(name)))
      const result = spawnSync(process.execPath, ['-e', script, JSON.stringify({
        appsec: false,
        iast: false,
        plugins: false,
        remoteConfig: { enabled: false },
        runtimeMetrics: false,
        ...options,
      })], {
        encoding: 'utf8',
        env: { ...env, DD_TRACE_STARTUP_LOGS: 'true', DD_TRACE_STARTUP_LOGS_OUTPUT: output },
        timeout: 15000,
      })

      assert.ifError(result.error)
      assert.strictEqual(result.status, 0, result.stderr)
      for (const destination of ['stdout', 'stderr']) {
        assert.strictEqual(result[destination].includes('DATADOG TRACER CONFIGURATION - '), destination === stream)
      }
      assert.match(result.stdout, /application output\n$/)
      if ((options?.startupLogsOutput ?? output ?? 'stderr-json') === 'stderr-json' && stream) {
        assert.strictEqual(result.stdout, 'application output\n')
        const record = JSON.parse(result.stderr)
        assert.strictEqual(record.status, 'info')
        assert.match(record.message, /^DATADOG TRACER CONFIGURATION - /)
        const configuration = JSON.parse(record.message.slice('DATADOG TRACER CONFIGURATION - '.length))
        assert.strictEqual(configuration.lang, 'nodejs')
        if (options?.tags) assert.strictEqual(configuration.tags.custom, options.tags.custom)
      }
    })
  }
})

describe('data_streams_enabled', () => {
  afterEach(() => {
    delete process.env.DD_DATA_STREAMS_ENABLED
  })

  it('should be true when env var is true and config is unset', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const {
      setStartupLogConfig,
      startupLog,
    } = require('../src/startup-log')
    process.env.DD_DATA_STREAMS_ENABLED = 'true'
    process.env.DD_TRACE_STARTUP_LOGS = 'true'
    setStartupLogConfig(getConfigFresh())
    startupLog()
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    const { message } = JSON.parse(warnStub.firstCall.args[0])
    const logObj = JSON.parse(message.replace('DATADOG TRACER CONFIGURATION - ', ''))
    warnStub.restore()
    assert.strictEqual(logObj.data_streams_enabled, true)
  })

  it('should be true when env var is not set and config is true', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const {
      setStartupLogConfig,
      startupLog,
    } = require('../src/startup-log')
    delete process.env.DD_DATA_STREAMS_ENABLED
    process.env.DD_TRACE_STARTUP_LOGS = 'true'
    setStartupLogConfig(getConfigFresh({ dsmEnabled: true }))
    startupLog()
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    const { message } = JSON.parse(warnStub.firstCall.args[0])
    const logObj = JSON.parse(message.replace('DATADOG TRACER CONFIGURATION - ', ''))
    warnStub.restore()
    assert.strictEqual(logObj.data_streams_enabled, true)
  })

  it('should be false when env var is true but config is false', () => {
    sinon.stub(console, 'warn')
    delete require.cache[require.resolve('../src/startup-log')]
    const {
      setStartupLogConfig,
      startupLog,
    } = require('../src/startup-log')
    process.env.DD_DATA_STREAMS_ENABLED = 'true'
    process.env.DD_TRACE_STARTUP_LOGS = 'true'
    setStartupLogConfig(getConfigFresh({ dsmEnabled: false }))
    startupLog()
    /* eslint-disable-next-line no-console */
    const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
    const { message } = JSON.parse(warnStub.firstCall.args[0])
    const logObj = JSON.parse(message.replace('DATADOG TRACER CONFIGURATION - ', ''))
    warnStub.restore()
    assert.strictEqual(logObj.data_streams_enabled, false)
  })
})

describe('profiling_enabled', () => {
  it('should be correctly logged', () => {
    [
      ['undefined', false],
      ['false', false],
      ['FileNotFound', false],
      ['auto', true],
      ['true', true],
    ].forEach(([envVar, expected]) => {
      sinon.stub(console, 'warn')
      delete require.cache[require.resolve('../src/startup-log')]
      const {
        setStartupLogConfig,
        startupLog,
      } = require('../src/startup-log')
      process.env.DD_PROFILING_ENABLED = envVar
      process.env.DD_TRACE_STARTUP_LOGS = 'true'
      setStartupLogConfig(getConfigFresh())
      startupLog()
      /* eslint-disable-next-line no-console */
      const warnStub = /** @type {sinon.SinonStub} */ (console.warn)
      const { message } = JSON.parse(warnStub.firstCall.args[0])
      const logObj = JSON.parse(message.replace('DATADOG TRACER CONFIGURATION - ', ''))
      warnStub.restore()
      assert.strictEqual(logObj.profiling_enabled, expected)
    })
  })
})

describe('OTel exporters', () => {
  function clearOtlpEnv () {
    delete process.env.DD_TRACE_ENABLED
    delete process.env.OTEL_TRACES_EXPORTER
    delete process.env.OTEL_METRICS_EXPORTER
    delete process.env.OTEL_LOGS_EXPORTER
    delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
    delete process.env.DD_METRICS_OTEL_ENABLED
    delete process.env.DD_LOGS_OTEL_ENABLED
  }

  // Datadog-instrumented dev shells export the OTEL_*_EXPORTER selectors: a leaked
  // OTEL_TRACES_EXPORTER=otlp corrupts the default-state assertion, and OTEL_METRICS_EXPORTER=none
  // makes config force DD_METRICS_OTEL_ENABLED back to false, breaking the metrics positive case.
  beforeEach(clearOtlpEnv)
  afterEach(clearOtlpEnv)

  function startupLogObj (configOptions) {
    return require('./helpers/config').runStartup(process.env, configOptions).configuration
  }

  it('should default to none when no OTLP env vars are set', () => {
    const logObj = startupLogObj()
    assert.strictEqual(logObj.OTEL_TRACES_EXPORTER, 'none')
    assert.strictEqual(logObj.OTEL_METRICS_EXPORTER, 'none')
    assert.strictEqual(logObj.OTEL_LOGS_EXPORTER, 'none')
  })

  it('OTEL_TRACES_EXPORTER should be otlp when OTEL_TRACES_EXPORTER is otlp', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    assert.strictEqual(startupLogObj().OTEL_TRACES_EXPORTER, 'otlp')
  })

  it('OTEL_TRACES_EXPORTER should be none when OTEL_TRACES_EXPORTER is none', () => {
    process.env.DD_TRACE_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'none'
    assert.strictEqual(startupLogObj().OTEL_TRACES_EXPORTER, 'none')
  })

  it('OTEL_TRACES_EXPORTER should be none when Test Optimization disables OTel semantics', () => {
    // Test Optimization keeps test spans on the citestcycle endpoint, so neither OTel semantics nor an explicit
    // OTEL_TRACES_EXPORTER=otlp changes its effective trace exporter.
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    assert.strictEqual(startupLogObj({ isCiVisibility: true }).OTEL_TRACES_EXPORTER, 'none')
  })

  it('OTEL_TRACES_EXPORTER should be none with the Electron exporter', () => {
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    assert.strictEqual(
      startupLogObj({ experimental: { exporter: 'electron' } }).OTEL_TRACES_EXPORTER,
      'none'
    )
  })

  it('OTEL_TRACES_EXPORTER should be otlp when Lambda explicitly requests OTLP without an endpoint', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-func'
    process.env.OTEL_TRACES_EXPORTER = 'otlp'
    process.env.OTEL_STARTUP_LAMBDA_EXTENSION = 'false'

    try {
      assert.strictEqual(startupLogObj().OTEL_TRACES_EXPORTER, 'otlp')
    } finally {
      delete process.env.OTEL_STARTUP_LAMBDA_EXTENSION
      delete process.env.AWS_LAMBDA_FUNCTION_NAME
    }
  })

  it('OTEL_TRACES_EXPORTER should be otlp when Lambda semantics uses the default endpoint', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-func'
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_STARTUP_LAMBDA_EXTENSION = 'true'

    try {
      assert.strictEqual(startupLogObj().OTEL_TRACES_EXPORTER, 'otlp')
    } finally {
      delete process.env.OTEL_STARTUP_LAMBDA_EXTENSION
      delete process.env.AWS_LAMBDA_FUNCTION_NAME
      delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
    }
  })

  it('OTEL_TRACES_EXPORTER should be otlp when Lambda semantics has an explicit endpoint', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'my-func'
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://collector:4318'
    process.env.OTEL_STARTUP_LAMBDA_EXTENSION = 'false'

    try {
      assert.strictEqual(startupLogObj().OTEL_TRACES_EXPORTER, 'otlp')
    } finally {
      delete process.env.OTEL_STARTUP_LAMBDA_EXTENSION
      delete process.env.AWS_LAMBDA_FUNCTION_NAME
      delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    }
  })

  it('OTEL_METRICS_EXPORTER should be otlp when DD_METRICS_OTEL_ENABLED is true', () => {
    process.env.DD_METRICS_OTEL_ENABLED = 'true'
    assert.strictEqual(startupLogObj().OTEL_METRICS_EXPORTER, 'otlp')
  })

  it('OTEL_LOGS_EXPORTER should be otlp when DD_LOGS_OTEL_ENABLED is true', () => {
    process.env.DD_LOGS_OTEL_ENABLED = 'true'
    assert.strictEqual(startupLogObj().OTEL_LOGS_EXPORTER, 'otlp')
  })
})
