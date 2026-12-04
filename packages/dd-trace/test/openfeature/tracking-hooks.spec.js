'use strict'

const assert = require('node:assert/strict')

const { OpenFeature } = require('@openfeature/server-sdk')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../setup/core')
const { configurationFromString, DatadogCoreProvider } = require('../../../../openfeature/rules-based')
const fixture = require('./fixtures/rules-wire.json')

describe('explicit OpenFeature tracking', () => {
  let factories
  let config
  let getConfig
  let writers
  let evaluations
  let selectRoute
  let controllers

  beforeEach(() => {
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
      './writers/exposures': sinon.stub().callsFake(() => {
        const writer = { append: sinon.spy(), setEnabled: sinon.spy(), destroy: sinon.spy() }
        writers.push(writer)
        return writer
      }),
      './writers/flag-eval-evp-hook': sinon.stub().callsFake(() => {
        const hook = { finally: sinon.spy(), destroy: sinon.spy() }
        evaluations.push(hook)
        return hook
      }),
      './writers/util': { setEventDeliveryStrategy: selectRoute },
    })
  })

  afterEach(async () => {
    await OpenFeature.clearProviders()
    for (const controller of controllers) controller.shutdown()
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

  it('cleans up earlier controllers on initialization failure and continues shutdown after a failure', () => {
    const first = { hooks: [], providerOptions: {}, initialize: sinon.spy(), shutdown: sinon.stub().throws() }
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
  })

  it('cleans up a writer when route initialization fails', () => {
    selectRoute.throws(new Error('route failure'))
    const tracking = create('createDatadogExposureLoggingHook')
    assert.throws(() => tracking.initialize(), /could not initialize/)
    sinon.assert.calledOnce(writers[0].destroy)
    tracking.shutdown()
    sinon.assert.calledOnce(writers[0].destroy)
  })
})
