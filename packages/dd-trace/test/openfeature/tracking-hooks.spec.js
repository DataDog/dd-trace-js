'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { OpenFeature } = require('@openfeature/server-sdk')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../setup/core')
const { configurationFromString, DatadogCoreProvider } = require('../../../../openfeature/rules-based')
const { ExposureHook } = require('../../../../openfeature/exposure-hook')
const NoopProxy = require('../../src/noop/proxy')
const fixture = require('./fixtures/rules-wire.json')

describe('explicit OpenFeature tracking', () => {
  let factories
  let config
  let getConfig
  let writers
  let evaluations
  let selectRoute
  let controllers
  let tracer
  let log
  let logWriter
  let getValueFromEnvSources

  beforeEach(() => {
    tracer = global._ddtrace
    global._ddtrace = { _initialized: true }
    log = { debug: sinon.spy(), warn: sinon.spy(), error: sinon.spy() }
    logWriter = { warn: sinon.spy() }
    getValueFromEnvSources = sinon.stub().returns(undefined)
    config = { featureFlags: {} }
    getConfig = sinon.stub().returns(config)
    writers = []
    evaluations = []
    controllers = []
    selectRoute = sinon.stub().callsFake((config, notify) => {
      notify(true, { basePath: '/evp_proxy/v2' })
      return sinon.spy()
    })
    factories = proxyquire('../../src/openfeature/tracking-hooks', {
      '../config': getConfig,
      '../config/helper': { getValueFromEnvSources },
      '../log/writer': logWriter,
      '../log': log,
      './writers/exposures': sinon.stub().callsFake(() => {
        const writer = { append: sinon.spy(), setEnabled: sinon.spy(), destroy: sinon.spy() }
        writers.push(writer)
        return writer
      }),
      './writers/flag-eval-evp-hook': sinon.stub().callsFake(() => {
        const hook = { error: sinon.spy(), finally: sinon.spy(), destroy: sinon.spy() }
        evaluations.push(hook)
        return hook
      }),
      './writers/util': { setEventDeliveryStrategy: selectRoute },
    })
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
    for (const controller of controllers) controller.shutdown()
    if (tracer === undefined) delete global._ddtrace
    else global._ddtrace = tracer
    sinon.restore()
  })

  function create (name) {
    const controller = factories[name]()
    controllers.push(controller)
    return controller
  }

  function register (tracking, name = 'offline-tracking') {
    const provider = new DatadogCoreProvider({
      configuration: configurationFromString(JSON.stringify(fixture)), ...tracking.providerOptions,
    })
    provider.hooks.push(...tracking.hooks)
    OpenFeature.setProvider(name, provider)
    return { provider, client: OpenFeature.getClient(name) }
  }

  for (const name of ['createDatadogExposureLoggingHook', 'createDatadogEvaluationLoggingHook']) {
    for (const loaded of [false, true]) {
      it(`leaves ${name} inactive before tracer initialization (loaded: ${loaded})`, () => {
        global._ddtrace = loaded ? { _initialized: false } : undefined
        const tracking = create(name)
        tracking.initialize()
        sinon.assert.notCalled(getConfig)
        sinon.assert.calledOnceWithExactly(log.warn, 'Feature Flags: initialize the tracer before starting tracking')
        assert.deepStrictEqual(writers, [])
        assert.deepStrictEqual(evaluations, [])
        global._ddtrace = { _initialized: true }
        tracking.initialize()
        sinon.assert.calledOnce(getConfig)
        assert.strictEqual(writers.length + evaluations.length, 1)
      })
    }

    it(`writes one visible diagnostic when ${name} initializes before the tracer`, () => {
      global._ddtrace = { _initialized: false }
      const tracking = create(name)
      tracking.initialize()
      tracking.initialize()
      create(name).initialize()
      sinon.assert.calledOnceWithExactly(logWriter.warn, 'DATADOG TRACER DIAGNOSTIC - Feature Flags: initialize the ' +
        'tracer before starting tracking. Call initialize() again after tracer.init().')
    })

    it(`keeps the early ${name} diagnostic hidden when startup logs are disabled`, () => {
      global._ddtrace = { _initialized: false }
      getValueFromEnvSources.withArgs('DD_TRACE_STARTUP_LOGS', true).returns(false)
      create(name).initialize()
      sinon.assert.notCalled(logWriter.warn)
      sinon.assert.calledOnce(log.warn)
    })

    it(`leaves ${name} inactive with a no-op tracer without reading configuration`, () => {
      global._ddtrace = new NoopProxy()
      create(name).initialize()
      sinon.assert.notCalled(getConfig)
      sinon.assert.notCalled(log.warn)
      sinon.assert.notCalled(logWriter.warn)
      sinon.assert.calledOnceWithExactly(log.debug,
        'Feature Flags: tracking is disabled because the tracer is disabled')
      assert.deepStrictEqual(writers, [])
      assert.deepStrictEqual(evaluations, [])
      sinon.assert.notCalled(selectRoute)
    })

    it(`leaves ${name} inactive when tracer configuration disables tracing`, () => {
      config.DD_TRACE_ENABLED = false
      create(name).initialize()
      sinon.assert.calledOnceWithExactly(log.debug,
        'Feature Flags: tracking is disabled because the tracer is disabled')
      assert.deepStrictEqual(writers, [])
      assert.deepStrictEqual(evaluations, [])
      sinon.assert.notCalled(selectRoute)
    })
  }

  it('does not consume later tracer.init options when tracking is initialized too early', () => {
    const result = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict')
      const rules = require('./openfeature/rules-based')
      const tracking = rules.composeDatadogTrackingHooks(
        rules.createDatadogExposureLoggingHook(), rules.createDatadogEvaluationLoggingHook()
      )
      tracking.initialize()
      require('.').init({ service: 'from-init-options', startupLogs: false, apmTracingEnabled: false })
      const config = require('./packages/dd-trace/src/config')()
      assert.strictEqual(config.resource.DD_SERVICE, 'from-init-options')
      tracking.initialize()
      tracking.shutdown()
    `], {
      cwd: require('node:path').resolve(__dirname, '../../../..'),
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        DD_TRACE_ENABLED: 'true',
        DD_SERVICE: 'from-env',
        DD_INJECT_FORCE: 'true',
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
        DD_TRACE_STARTUP_LOGS: 'true',
        DD_REMOTE_CONFIGURATION_ENABLED: 'false',
        DD_TRACE_AGENT_URL: 'http://127.0.0.1:1',
        DD_AGENTLESS_ENABLED: 'false',
        DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED: 'false',
        DD_FLAGGING_EVALUATION_COUNTS_ENABLED: 'false',
      },
    })
    assert.ifError(result.error)
    assert.strictEqual(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /DATADOG TRACER CONFIGURATION/)
    assert.doesNotMatch(result.stderr, /DATADOG TRACER CONFIGURATION/)
    assert.match(result.stderr, /DATADOG TRACER DIAGNOSTIC - Feature Flags: initialize the tracer before starting tracking/)
  })

  it('does no setup or tracking until explicitly initialized, and clears deduplication when restarted', async () => {
    const tracking = create('createDatadogExposureLoggingHook')
    const { provider, client } = register(tracking)
    sinon.assert.notCalled(getConfig)
    await client.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    assert.strictEqual(writers.length, 0)
    tracking.initialize()
    tracking.initialize()
    assert.strictEqual(writers.length, 1)
    for (let index = 0; index < 2; index++) {
      await client.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    }
    sinon.assert.calledOnce(writers[0].append)
    assert.ok(Number.isSafeInteger(writers[0].append.firstCall.args[0].timestamp))
    await provider.onClose()
    sinon.assert.notCalled(writers[0].destroy)
    tracking.shutdown()
    tracking.shutdown()
    sinon.assert.calledOnce(writers[0].destroy)
    selectRoute.firstCall.args[1](true, {})
    sinon.assert.calledOnce(writers[0].setEnabled)
    await client.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    sinon.assert.calledOnce(writers[0].append)
    tracking.initialize()
    await client.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    sinon.assert.calledOnce(writers[1].append)
  })

  it('keeps provider instances and their writer ownership independent', async () => {
    const first = create('createDatadogExposureLoggingHook')
    const second = create('createDatadogExposureLoggingHook')
    first.initialize()
    second.initialize()
    const a = register(first, 'first').client
    const b = register(second, 'second').client
    await a.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    await b.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    sinon.assert.calledOnce(writers[0].append)
    sinon.assert.calledOnce(writers[1].append)
    first.shutdown()
    await b.getBooleanValue('test-flag', false, { targetingKey: 'another', country: 'US' })
    sinon.assert.calledTwice(writers[1].append)
    sinon.assert.notCalled(writers[1].destroy)
  })

  it('does not admit an in-flight evaluation from an earlier initialization generation', () => {
    const tracking = create('createDatadogEvaluationLoggingHook')
    const hook = tracking.hooks[0]
    const context = { flagKey: 'test-flag', context: {} }
    tracking.initialize()
    hook.before(context)
    tracking.shutdown()
    tracking.initialize()
    hook.finally(context, { value: true })
    sinon.assert.notCalled(evaluations[0].finally)
    sinon.assert.notCalled(evaluations[1].finally)
    const next = { ...context }
    hook.before(next)
    hook.finally(next, { value: true })
    sinon.assert.calledOnce(evaluations[1].finally)
  })

  it('forwards errors when an earlier hook fails before this controller enters before', () => {
    const tracking = create('createDatadogEvaluationLoggingHook')
    tracking.initialize()
    const context = { flagKey: 'test-flag', context: {} }
    const error = new Error('earlier hook failed')
    const hints = {}
    tracking.hooks[0].error(context, error, hints)
    sinon.assert.calledOnceWithExactly(evaluations[0].error, context, error, hints)
    tracking.hooks[0].finally(context, { value: false }, hints)
    sinon.assert.calledOnce(evaluations[0].finally)
  })

  it('rolls back exposure deduplication when a later application hook fails', async () => {
    const tracking = create('createDatadogExposureLoggingHook')
    tracking.initialize()
    const { client } = register(tracking)
    client.addHooks({ after () { throw new Error('application hook failed') } })
    await client.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    sinon.assert.notCalled(writers[0].append)
    client.clearHooks()
    await client.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
    sinon.assert.calledOnce(writers[0].append)
  })

  for (const perSubject of [false, true]) {
    it(`preserves the existing per-subject evaluation opt-out gate (${perSubject})`, async () => {
      config.featureFlags.DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED = perSubject
      const tracking = create('createDatadogEvaluationLoggingHook')
      tracking.initialize()
      const { client } = register(tracking)
      await client.getBooleanValue('test-flag', false, {
        targetingKey: 'subject', country: 'US', dd_evaluation_telemetry_opt_out: true,
      })
      assert.strictEqual(evaluations[0].finally.callCount, perSubject ? 0 : 1)
      await client.getBooleanValue('test-flag', false, { targetingKey: 'subject', country: 'US' })
      assert.strictEqual(evaluations[0].finally.callCount, perSubject ? 1 : 2)
    })
  }

  it('honors global tracking opt-outs without constructing writers', () => {
    config.featureFlags.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED = false
    config.featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED = false
    create('createDatadogExposureLoggingHook').initialize()
    create('createDatadogEvaluationLoggingHook').initialize()
    assert.deepStrictEqual(writers, [])
    assert.deepStrictEqual(evaluations, [])
    sinon.assert.notCalled(selectRoute)
    sinon.assert.calledWithExactly(log.debug, 'Feature Flags: exposure delivery disabled by %s',
      'DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED')
    sinon.assert.calledWithExactly(log.debug, 'Feature Flags: evaluation logging disabled by %s',
      'DD_FLAGGING_EVALUATION_COUNTS_ENABLED')
  })

  it('keeps exposure decisions deduplicated when Datadog delivery is disabled', async () => {
    config.featureFlags.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED = false
    const tracking = create('createDatadogExposureLoggingHook')
    tracking.initialize()
    tracking.initialize()
    const { client } = register(tracking)
    const decisions = []
    client.addHooks(new ExposureHook(exposure => decisions.push(exposure.shouldSend())))
    const context = { targetingKey: 'subject', country: 'US' }
    for (let index = 0; index < 2; index++) await client.getBooleanValue('test-flag', false, context)
    assert.deepStrictEqual(decisions, [true, false])
    tracking.shutdown()
    tracking.initialize()
    await client.getBooleanValue('test-flag', false, context)
    assert.deepStrictEqual(decisions, [true, false, true])
    assert.deepStrictEqual(writers, [])
    sinon.assert.notCalled(selectRoute)
  })

  it('can initialize a group after an earlier call before tracer initialization', () => {
    global._ddtrace = undefined
    const group = factories.composeDatadogTrackingHooks(
      create('createDatadogExposureLoggingHook'), create('createDatadogEvaluationLoggingHook')
    )
    group.initialize()
    sinon.assert.notCalled(getConfig)
    global._ddtrace = { _initialized: true }
    group.initialize()
    assert.strictEqual(writers.length, 1)
    assert.strictEqual(evaluations.length, 1)
    group.shutdown()
  })

  it('composes independent hooks, owns shutdown, and rejects conflicting exposure state', () => {
    const exposure = create('createDatadogExposureLoggingHook')
    const evaluation = create('createDatadogEvaluationLoggingHook')
    const group = factories.composeDatadogTrackingHooks(exposure, evaluation)
    assert.strictEqual(group.hooks.length, 2)
    assert.strictEqual(group.providerOptions, exposure.providerOptions)
    group.initialize()
    group.initialize()
    assert.strictEqual(writers.length, 1)
    assert.strictEqual(evaluations.length, 1)
    group.shutdown()
    sinon.assert.calledOnce(writers[0].destroy)
    sinon.assert.calledOnce(evaluations[0].destroy)
    assert.throws(() => factories.composeDatadogTrackingHooks(exposure, exposure), TypeError)
    assert.throws(() => factories.composeDatadogTrackingHooks(exposure,
      create('createDatadogExposureLoggingHook')), TypeError)
  })

  it('rejects repeated controllers and repeated hooks inside nested groups', () => {
    const exposure = create('createDatadogExposureLoggingHook')
    const evaluation = create('createDatadogEvaluationLoggingHook')
    const distinct = { name: 'TypeError', message: 'Tracking controllers must be distinct' }
    for (const controller of [exposure, evaluation]) {
      assert.throws(() => factories.composeDatadogTrackingHooks(controller, controller), distinct)
      assert.throws(() => factories.composeDatadogTrackingHooks(
        factories.composeDatadogTrackingHooks(controller), controller
      ), distinct)
    }
    assert.throws(() => factories.composeDatadogTrackingHooks(exposure, create('createDatadogExposureLoggingHook')),
      { name: 'TypeError', message: 'Use one exposure controller per tracking group' })
    const independent = factories.composeDatadogTrackingHooks(evaluation, create('createDatadogEvaluationLoggingHook'))
    assert.strictEqual(independent.hooks.length, 2)
  })

  it('cleans up earlier controllers on initialization failure and continues shutdown after a failure', () => {
    const error = new Error('shutdown failed')
    const first = { hooks: [], providerOptions: {}, initialize: sinon.spy(), shutdown: sinon.stub().throws(error) }
    const second = {
      hooks: [],
      providerOptions: {},
      initialize: sinon.stub().throws(new Error('failed')),
      shutdown: sinon.spy(),
    }
    const group = factories.composeDatadogTrackingHooks(first, second)
    assert.throws(() => group.initialize(), /failed/)
    sinon.assert.calledOnce(first.shutdown)
    group.shutdown()
    sinon.assert.calledOnce(second.shutdown)
    sinon.assert.calledTwice(first.shutdown)
    sinon.assert.alwaysCalledWithExactly(log.error, 'Feature Flags: tracking shutdown failed', error)
  })

  it('rolls back started members in reverse order and can retry initialization', () => {
    const calls = []
    let fail = true
    const member = name => ({
      hooks: [],
      providerOptions: {},
      initialize () {
        if (name === 'c' && fail) throw new Error('c failed')
        calls.push('+' + name)
      },
      shutdown () { calls.push('-' + name) },
    })
    const group = factories.composeDatadogTrackingHooks(member('a'), member('b'), member('c'))
    assert.throws(() => group.initialize(), { message: 'c failed' })
    fail = false
    group.initialize()
    group.shutdown()
    assert.deepStrictEqual(calls, ['+a', '+b', '-b', '-a', '+a', '+b', '+c', '-c', '-b', '-a'])
  })

  it('logs the shutdown error and releases the active controller', () => {
    const tracking = create('createDatadogEvaluationLoggingHook')
    tracking.initialize()
    const error = new Error('writer failed')
    evaluations[0].destroy = sinon.stub().throws(error)
    tracking.shutdown()
    sinon.assert.calledOnceWithExactly(log.error, 'Feature Flags: tracking shutdown failed', error)
    tracking.initialize()
    assert.strictEqual(evaluations.length, 2)
  })

  it('cleans up a writer when route initialization fails', () => {
    const cause = new Error('route failure')
    selectRoute.throws(cause)
    const tracking = create('createDatadogExposureLoggingHook')
    assert.throws(() => tracking.initialize(), {
      message: 'Feature Flags: exposure tracking could not initialize', cause,
    })
    sinon.assert.calledOnce(writers[0].destroy)
    tracking.shutdown()
    sinon.assert.calledOnce(writers[0].destroy)
  })
})
